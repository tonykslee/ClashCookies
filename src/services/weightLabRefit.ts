import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { resolveStoredWeight, villageUpgradePoints, WEIGHT_CHECK_MODEL, type WeightLabMeasurementMode } from "./weightLabCheck";

/**
 * Refits the verified-weight line on saved Weight Lab history. Nothing is stored: every run reads the history rows as
 * they are, so deleted history is never used again. The result is a proposal that a person reviews and copies into
 * `WEIGHT_CHECK_MODEL`; nothing here changes the live check.
 */

/** One measurement. `account` only tells accounts apart inside a run; it is not a tag or a Discord ID. */
export type RefitPair = { account: number; townHall: number; points: number; weight: number };
export type RefitModel = { slope: number; starts: Readonly<Record<number, number>> };

const MIN_ACCOUNTS = 3;
const MIN_SHARE_WITHIN = 0.95;
/** Wider than any honest miss seen so far (6,600, at a Town Hall the line fits badly). */
const OUTLIER = 8_000;
const PAIRS_PER_ACCOUNT = 3;
const ACCOUNTS_PER_MEMBER = 30;

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const byTownHall = (pairs: RefitPair[]) => {
  const groups = new Map<number, RefitPair[]>();
  for (const pair of pairs) groups.set(pair.townHall, [...(groups.get(pair.townHall) ?? []), pair]);
  return groups;
};

/** Purpose: one shared slope and a start per Town Hall, by least squares; null when the data cannot fix a slope. */
function fit(pairs: RefitPair[]): RefitModel | null {
  let xy = 0, xx = 0;
  const centres = [...byTownHall(pairs)].map(([townHall, group]) => {
    const points = mean(group.map((p) => p.points)), weight = mean(group.map((p) => p.weight));
    for (const p of group) { xy += (p.points - points) * (p.weight - weight); xx += (p.points - points) ** 2; }
    return { townHall, points, weight };
  });
  if (!xx) return null;
  const slope = xy / xx;
  return { slope, starts: Object.fromEntries(centres.map((c) => [c.townHall, c.weight - slope * c.points])) };
}

const miss = (model: RefitModel | null, pair: RefitPair) => {
  const start = model?.starts[pair.townHall];
  return start === undefined ? Number.POSITIVE_INFINITY : Math.abs(pair.weight - (start + model!.slope * pair.points));
};

/** Purpose: how far off each pair is when its whole account is left out of the fit. */
function missesLeftOut(pairs: RefitPair[]): Map<RefitPair, number> {
  const misses = new Map<RefitPair, number>();
  for (const account of new Set(pairs.map((p) => p.account))) {
    const model = fit(pairs.filter((p) => p.account !== account));
    for (const pair of pairs) if (pair.account === account) misses.set(pair, miss(model, pair));
  }
  return misses;
}

const summary = (misses: number[]) => ({
  meanMiss: Math.round(mean(misses)),
  maxMiss: Math.round(Math.max(...misses)),
  shareWithin: misses.filter((value) => value <= WEIGHT_CHECK_MODEL.tolerance).length / misses.length,
});

/**
 * Purpose: propose a new line and say whether it may replace the current one. It must keep every Town Hall the
 * current line supports and, on accounts left out of the fit, miss by less on average without putting fewer weights
 * within tolerance.
 */
export function proposeRefit(pairs: RefitPair[], current: RefitModel = WEIGHT_CHECK_MODEL) {
  // Drop weights far from what others with the same Town Hall and village report: typos and made-up numbers.
  const typical = new Map([...byTownHall(pairs)].map(([townHall, group]) => [townHall, median(group.map((p) => p.weight - current.slope * p.points))]));
  const kept = pairs.filter((p) => Math.abs(p.weight - current.slope * p.points - typical.get(p.townHall)!) <= OUTLIER);

  let townHalls = [...byTownHall(kept)].filter(([, group]) => new Set(group.map((p) => p.account)).size >= MIN_ACCOUNTS).map(([townHall]) => townHall);
  let used: RefitPair[] = [];
  let misses = new Map<RefitPair, number>();
  // Remove the worst Town Hall and refit until all that remain hold up, so a bad one cannot bend the shared slope.
  while (townHalls.length) {
    used = kept.filter((p) => townHalls.includes(p.townHall));
    misses = missesLeftOut(used);
    const shares = [...byTownHall(used)].map(([townHall, group]) => ({ townHall, ...summary(group.map((p) => misses.get(p)!)) }));
    const worst = shares.filter((s) => s.shareWithin < MIN_SHARE_WITHIN).sort((a, b) => a.shareWithin - b.shareWithin)[0];
    if (!worst) break;
    townHalls = townHalls.filter((townHall) => townHall !== worst.townHall);
  }

  const model = townHalls.length ? fit(used) : null;
  const lost = Object.keys(current.starts).map(Number).filter((townHall) => !townHalls.includes(townHall));
  const comparable = used.filter((p) => current.starts[p.townHall] !== undefined);
  const before = comparable.length ? summary(comparable.map((p) => miss(current, p))) : null;
  const after = comparable.length ? summary(comparable.map((p) => misses.get(p)!)) : null;
  const rejected = lost.length || !model ? "would_drop_town_hall"
    : !before || !after || after.meanMiss >= before.meanMiss || after.shareWithin < before.shareWithin ? "not_better"
      : null;
  return {
    accepted: rejected === null,
    rejected,
    model,
    dropped: pairs.length - kept.length,
    lostTownHalls: lost,
    current: before,
    candidate: after,
    townHalls: [...byTownHall(used)].map(([townHall, group]) => ({
      townHall, pairs: group.length, accounts: new Set(group.map((p) => p.account)).size, ...summary(group.map((p) => misses.get(p)!)),
    })),
  };
}

/**
 * Purpose: saved history as anonymous pairs. Only tags the member still holds count, excluded members are left out,
 * and no account or member can supply more than a few.
 */
export async function loadRefitPairs(excludedDiscordUserIds: string[] = [], db: Prisma.TransactionClient = prisma): Promise<RefitPair[]> {
  const rows = await db.weightLabAnalysis.findMany({
    where: { discordUserId: { notIn: excludedDiscordUserIds } },
    orderBy: [{ exportCapturedAt: "desc" }, { createdAt: "desc" }],
    select: { discordUserId: true, playerTag: true, townHall: true, village: true, measuredWeight: true, measurementMode: true },
  });
  const links = await db.playerLink.findMany({
    where: { playerTag: { in: [...new Set(rows.map((r) => r.playerTag))] } }, select: { playerTag: true, discordUserId: true },
  });
  const holder = new Map(links.map((l) => [l.playerTag, l.discordUserId]));
  const accounts = new Map<string, { id: number; pairs: number }>();
  const perMember = new Map<string, number>();
  const pairs: RefitPair[] = [];
  for (const row of rows) {
    if (holder.get(row.playerTag) !== row.discordUserId) continue;
    const resolved = resolveStoredWeight(row.measuredWeight, row.townHall, row.measurementMode as WeightLabMeasurementMode | null);
    // Legacy low values cannot distinguish an intentional total from one storage; keep them out of calibration.
    if (resolved.ambiguousLegacy) continue;
    const points = villageUpgradePoints(row.village);
    if (!points) continue;
    let account = accounts.get(row.playerTag);
    if (!account) {
      const count = perMember.get(row.discordUserId) ?? 0;
      if (count >= ACCOUNTS_PER_MEMBER) continue;
      perMember.set(row.discordUserId, count + 1);
      account = { id: accounts.size, pairs: 0 };
      accounts.set(row.playerTag, account);
    }
    if (account.pairs++ >= PAIRS_PER_ACCOUNT) continue;
    pairs.push({ account: account.id, townHall: row.townHall, points, weight: resolved.total });
  }
  return pairs;
}
