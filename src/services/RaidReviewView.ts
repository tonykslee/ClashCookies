import { EmbedBuilder } from "discord.js";
import {
  RAID_CAPITAL_PEAK_ATTACK_ALLOWANCE,
  RAID_LOOT_AVERAGE_WEEKEND_WINDOW,
  RAID_NORMAL_DISTRICT_ATTACK_ALLOWANCE,
  type RaidDistrictAttacker,
  type RaidDistrictEvidenceIssue,
  type RaidDistrictOverrun,
  type RaidDistrictState,
  type RaidHistoryHitRow,
  type RaidLootAverage,
  type RaidUnfinishedDistrict,
} from "./RaidReviewAnalysis";
import type { RaidMemberHistory, RaidWeekendReview } from "./RaidReviewService";

export const RAID_HISTORY_PAGE_SIZE = 10;
const DESCRIPTION_LIMIT = 3800;

export function formatRaidWeekendLabel(start: Date): string {
  return start.toISOString().slice(0, 10);
}

function who(attacker: RaidDistrictAttacker | null): string {
  if (!attacker) return "unknown";
  return `${attacker.name ?? `#${attacker.tag}`}`;
}

function percent(value: number | null): string {
  return value === null ? "?%" : `${value}%`;
}

function districtLabel(state: RaidDistrictState): string {
  const defender = state.defenderName ?? `#${state.defenderTag}`;
  return `**${state.districtName}** vs ${defender}`;
}

function describeIssues(issues: RaidDistrictEvidenceIssue[]): string {
  const parts: string[] = [];
  if (issues.includes("order_unproven")) parts.push("attack order not proven");
  if (issues.includes("attack_count_mismatch")) parts.push("stored hits do not match the district's attack count");
  if (issues.includes("destruction_not_monotonic")) parts.push("hit results do not form a consistent sequence");
  return parts.join("; ");
}

function formatCapturedAt(date: Date): string {
  return `<t:${Math.floor(date.getTime() / 1000)}:R>`;
}

function firstSeenText(date: Date | null | undefined): string {
  return date ? `First seen: <t:${Math.floor(date.getTime() / 1000)}:f>` : "First seen: Not recorded";
}

function openerAllowanceText(row: RaidUnfinishedDistrict): string {
  const allowance = row.openerAttackAllowance;
  if (!allowance.known) return "opener's attack count unknown";
  // Weekend totals do not say what was available when the district changed hands.
  const when =
    allowance.asOf === "weekend_end"
      ? "at weekend end"
      : `as of capture ${formatCapturedAt(allowance.capturedAt)}`;
  return `opener's weekend attacks ${allowance.used}/${allowance.limit} ${when}; availability at handoff unknown`;
}

export function formatUnfinishedDistrictLine(row: RaidUnfinishedDistrict): string {
  const hits = `${row.opener.attacks} hit${row.opener.attacks === 1 ? "" : "s"}`;
  const opener = `${who(row.opener)} opened (${hits}, last ${percent(row.opener.lastDestructionPercent)}; ${openerAllowanceText(row)}; ${firstSeenText(row.state.attacks[0]?.firstSeenAt)})`;
  const takers = row.takers.map((taker) => `${who(taker)} (${percent(taker.lastDestructionPercent)})`).join(", ");
  switch (row.status) {
    case "left_unfinished":
      return `• ${districtLabel(row.state)} — ${opener}. **Left unfinished** (final evidence), no one attacked after.`;
    case "outcome_unknown":
      return `• ${districtLabel(row.state)} — ${opener}. Last observed at ${percent(row.state.attacks[row.state.attacks.length - 1]?.destructionPercent ?? null)} ${formatCapturedAt(row.state.lastObservedAt)}; **final outcome unknown**${row.takers.length > 0 ? `; later hits by ${takers}` : ""}.`;
    case "taken_over_cleared":
      return `• ${districtLabel(row.state)} — ${opener}. Taken over by ${takers}; district cleared. Handoff, not a violation by itself.`;
    case "taken_over_not_cleared":
      return `• ${districtLabel(row.state)} — ${opener}. Taken over by ${takers}; **not cleared** (final evidence).`;
  }
}

export function formatOverrunLine(row: RaidDistrictOverrun): string {
  const allowance = row.state.allowance;
  const attackers = row.state.attackers
    .map((attacker) => `${who(attacker)} ×${attacker.attacks} (last ${percent(attacker.lastDestructionPercent)})`)
    .join(", ");
  const outcome = row.cleared
    ? `cleared on attack ${row.state.clearedOnAttack}`
    : `not cleared after ${row.state.attacks.length} attacks${row.state.final ? "" : " (as of capture)"}`;
  const crossingHit = row.state.attacks.find((hit) => hit.order === allowance + 1);
  const timing = crossingHit ? ` Hit ${allowance + 1} ${firstSeenText(crossingHit.firstSeenAt)}.` : "";
  const base = `• ${districtLabel(row.state)} — ${outcome} (allowance ${allowance}). Attackers: ${attackers}.${timing}`;
  if (row.kind === "solo") {
    return `${base} **Solo overrun** by ${who(row.responsible)}.`;
  }
  const crossed = row.crossedBy ? `Past allowance: ${who(row.crossedBy)}.` : "";
  const finished = row.finishedBy ? ` Finished by ${who(row.finishedBy)}.` : "";
  return `${base} **Shared district** — not attributed to one player. ${crossed}${finished}`.trim();
}

function joinLimited(lines: string[], emptyText: string, budget: number): string {
  if (lines.length === 0) return emptyText;
  const kept: string[] = [];
  let used = 0;
  for (const [index, line] of lines.entries()) {
    if (used + line.length + 1 > budget) {
      kept.push(`…and ${lines.length - index} more not shown.`);
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return kept.join("\n");
}

export function buildRaidWeekendReviewEmbed(input: {
  review: RaidWeekendReview;
  clanLabel: string;
}): EmbedBuilder {
  const { review } = input;
  const embed = new EmbedBuilder().setTitle(`Raid review — ${input.clanLabel}`);
  if (!review.weekendStart || !review.review) {
    return embed.setDescription(
      review.availableWeekends.length === 0
        ? "No persisted raid district evidence for this clan in this server yet. Evidence is captured when the raid dashboard loads a weekend (`/raids overview`)."
        : "That weekend has no persisted evidence for this clan.",
    );
  }
  const data = review.review;
  const header = [
    `Weekend **${formatRaidWeekendLabel(review.weekendStart)}** (${review.weekendCompleted ? "ended by the clock" : "in progress"}) · ${data.districtsAnalyzed} districts with evidence · ${review.finalEvidence ? "final evidence captured" : "**final evidence not captured** — results are as of the last capture"}`,
    `Allowance: ${RAID_NORMAL_DISTRICT_ATTACK_ALLOWANCE} attacks, Capital Peak ${RAID_CAPITAL_PEAK_ATTACK_ALLOWANCE}. A clear on the last allowed attack passes.`,
    review.lastObservedAt ? `Evidence last captured ${formatCapturedAt(review.lastObservedAt)}.` : "",
  ].filter(Boolean);

  const unknownLines = data.unknown.map(
    (state) => `• ${districtLabel(state)} — ${describeIssues(state.issues) || "evidence incomplete"}; not judged.`,
  );
  const sections: Array<[string, string[], string]> = [
    ["Started but not finished by the opener", data.unfinished.map(formatUnfinishedDistrictLine), "None found."],
    ["Over the attack allowance", data.overruns.map(formatOverrunLine), "None found."],
    ["Unknown (evidence incomplete)", unknownLines, "None."],
  ];
  const perSection = Math.floor((DESCRIPTION_LIMIT - header.join("\n").length) / sections.length) - 40;
  const body = sections
    .map(([title, lines, emptyText]) => `**${title}** (${lines.length})\n${joinLimited(lines, emptyText, perSection)}`)
    .join("\n\n");
  return embed.setDescription(`${header.join("\n")}\n\n${body}`);
}

function stars(value: number | null): string {
  return value === null ? "?⭐" : `${value}⭐`;
}

export function formatRaidHistoryHitLine(
  row: RaidHistoryHitRow,
  labels: { clanName: (tag: string) => string; accountName: (tag: string, fallback: string | null) => string },
): string {
  const defender = row.defenderName ? ` vs ${row.defenderName}` : "";
  return `${labels.clanName(row.clanTag)} · ${labels.accountName(row.playerTag, row.playerName)} (#${row.playerTag}) · ${row.districtName}${defender} · hit ${row.attackOrder} · ${stars(row.stars)} ${percent(row.destructionPercent)} · ${firstSeenText(row.firstSeenAt)}`;
}

export function formatLootAverageLines(loot: RaidLootAverage): string[] {
  if (loot.windowSize === 0) {
    return ["Average weekly Capital Gold: no completed weekends with participation found."];
  }
  const lines: string[] = [];
  if (loot.average === null) {
    lines.push(`Average weekly Capital Gold: **unknown** — loot evidence missing for all ${loot.windowSize} recent weekend${loot.windowSize === 1 ? "" : "s"}.`);
  } else {
    const denominatorNote =
      loot.denominator < RAID_LOOT_AVERAGE_WEEKEND_WINDOW
        ? ` (${loot.denominator} of ${RAID_LOOT_AVERAGE_WEEKEND_WINDOW} weekends available)`
        : "";
    lines.push(`Average weekly Capital Gold: **${loot.average.toLocaleString("en-US")}** over ${loot.denominator} weekend${loot.denominator === 1 ? "" : "s"}${denominatorNote}.`);
  }
  for (const weekend of loot.weekends) {
    const value =
      weekend.status === "complete"
        ? `${(weekend.totalLooted ?? 0).toLocaleString("en-US")}`
        : weekend.status === "missing"
          ? "loot evidence missing (excluded)"
          : `${weekend.totalLooted?.toLocaleString("en-US") ?? "?"}+ — ${weekend.accountsWithLoot}/${weekend.accountsParticipating} accounts have loot evidence${weekend.final ? "" : ", not yet final"} (excluded)`;
    lines.push(`  ${formatRaidWeekendLabel(weekend.raidSeasonStartTime)}: ${value}`);
  }
  return lines;
}

export function paginateRaidHistory(hits: RaidHistoryHitRow[], page: number): {
  page: number;
  pageCount: number;
  rows: RaidHistoryHitRow[];
} {
  const pageCount = Math.max(1, Math.ceil(hits.length / RAID_HISTORY_PAGE_SIZE));
  const safePage = Math.min(Math.max(0, Math.trunc(page) || 0), pageCount - 1);
  return {
    page: safePage,
    pageCount,
    rows: hits.slice(safePage * RAID_HISTORY_PAGE_SIZE, (safePage + 1) * RAID_HISTORY_PAGE_SIZE),
  };
}

export function buildRaidMemberHistoryEmbed(input: {
  history: RaidMemberHistory;
  memberLabel: string;
  page: number;
  clanNames: Map<string, string>;
}): { embed: EmbedBuilder; page: number; pageCount: number } {
  const { history } = input;
  const accountNames = new Map(history.accounts.map((account) => [account.playerTag, account.playerName]));
  const labels = {
    clanName: (tag: string) => input.clanNames.get(tag) ?? `#${tag}`,
    accountName: (tag: string, fallback: string | null) => accountNames.get(tag) ?? fallback ?? "Unknown",
  };
  const paged = paginateRaidHistory(history.hits, input.page);
  const embed = new EmbedBuilder().setTitle(`Raid history — ${input.memberLabel}`);
  if (history.accounts.length === 0) {
    return { embed: embed.setDescription("No linked accounts found for this member."), page: 0, pageCount: 1 };
  }

  const accountLine = `Accounts (${history.accounts.length}): ${history.accounts.map((a) => `${a.playerName ?? "Unknown"} #${a.playerTag}`).join(", ")}`;
  const lines: string[] = [];
  let lastWeekend = "";
  for (const row of paged.rows) {
    const weekend = formatRaidWeekendLabel(row.raidSeasonStartTime);
    if (weekend !== lastWeekend) {
      lines.push(`**Weekend ${weekend}**`);
      lastWeekend = weekend;
    }
    lines.push(formatRaidHistoryHitLine(row, labels));
  }
  const hitsText = lines.length > 0 ? lines.join("\n") : "No persisted raid hits for these accounts in this server.";
  const description = [
    accountLine.length > 900 ? `${accountLine.slice(0, 897)}...` : accountLine,
    "",
    ...formatLootAverageLines(history.loot),
    "",
    `**Hits** (page ${paged.page + 1}/${paged.pageCount}, ${history.hits.length} total)`,
    hitsText,
  ].join("\n");
  return { embed: embed.setDescription(description.slice(0, 4000)), page: paged.page, pageCount: paged.pageCount };
}
