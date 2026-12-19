import { resolveDbcPlayerWeight, type DbcWeightResolution } from "../helper/effectiveWeightResolution";
import { prisma } from "../prisma";
import { toPositiveCompoWeight } from "../helper/compoActualWeight";
import { normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import { listOpenDeferredWeightRowsByClanAndPlayerTags, listRetiredDeferredWeightsByGuildAndPlayerTags } from "./WeightInputDefermentService";

type FwaClanMemberCurrentRow = {
  clanTag: string;
  playerTag: string;
  weight: number | null;
  sourceSyncedAt: Date;
};

type FwaPlayerCatalogRow = {
  playerTag: string;
  latestKnownWeight: number | null;
};

type PlayerCurrentRow = {
  playerTag: string;
  currentWeight: number | null;
  currentWeightSource?: string | null;
  currentWeightMeasuredAt?: Date | null;
};

/** Purpose: resolve the display weight for link-list rows using persisted weight precedence. */
export async function resolveLinkListDisplayWeightsByPlayerTags(input: {
  playerTagsInOrder: string[];
  guildId?: string | null;
  clanTag?: string | null;
}): Promise<Map<string, DbcWeightResolution>> {
  const normalizedOrdered = input.playerTagsInOrder
    .map((tag) => normalizePlayerTag(tag))
    .filter(Boolean);
  const result = new Map<string, DbcWeightResolution>();
  for (const playerTag of normalizedOrdered) {
    result.set(playerTag, { weight: null, source: null, observedAt: null, recordedAt: null, sourceContext: null, provenance: null, status: "unknown" });
  }
  if (normalizedOrdered.length === 0) {
    return result;
  }

  const uniqueOrdered = [...new Set(normalizedOrdered)];
  const [memberRows, catalogRows, playerCurrentRows, externalRows, retiredDeferredByPlayerTag] = await Promise.all([
    prisma.fwaClanMemberCurrent.findMany({
      where: { playerTag: { in: uniqueOrdered } },
      orderBy: [{ playerTag: "asc" }, { sourceSyncedAt: "desc" }, { clanTag: "asc" }],
      select: {
        clanTag: true,
        playerTag: true,
        weight: true,
        sourceSyncedAt: true,
      },
    }),
    prisma.fwaPlayerCatalog.findMany({
      where: { playerTag: { in: uniqueOrdered } },
      select: {
        playerTag: true,
        latestKnownWeight: true,
      },
    }),
    prisma.playerCurrent.findMany({
      where: { playerTag: { in: uniqueOrdered } },
      select: {
        playerTag: true,
        currentWeight: true,
        currentWeightSource: true,
        currentWeightMeasuredAt: true,
      },
    }),
    prisma.externalPlayerWeightCurrent.findMany({
      where: { playerTag: { in: uniqueOrdered } },
      select: { playerTag: true, weight: true, source: true, measuredAt: true },
    }),
    listRetiredDeferredWeightsByGuildAndPlayerTags({ guildId: input.guildId, playerTags: uniqueOrdered }),
  ]);
  let deferredByPlayerTag = new Map<string, { deferredWeight: number; createdAt: Date; scopeKey: string }>();
  if (input.guildId) {
    const normalizedClanTag = normalizeClanTag(input.clanTag ?? "") || null;
    const rowsByClan = await listOpenDeferredWeightRowsByClanAndPlayerTags({
      guildId: input.guildId,
      clanPlayerTags: [
        {
          clanTag: normalizedClanTag,
          playerTags: uniqueOrdered,
        },
      ],
    });
    deferredByPlayerTag = rowsByClan.get(normalizedClanTag ?? "") ?? new Map();
  }

  const memberRowsByTag = new Map<string, FwaClanMemberCurrentRow[]>();
  for (const row of memberRows as FwaClanMemberCurrentRow[]) {
    const playerTag = normalizePlayerTag(row.playerTag);
    if (!playerTag) continue;
    const rows = memberRowsByTag.get(playerTag) ?? [];
    rows.push(row);
    memberRowsByTag.set(playerTag, rows);
  }

  const catalogWeightByTag = new Map<string, number | null>();
  for (const row of catalogRows as FwaPlayerCatalogRow[]) {
    const playerTag = normalizePlayerTag(row.playerTag);
    if (!playerTag || catalogWeightByTag.has(playerTag)) continue;
    catalogWeightByTag.set(playerTag, toPositiveCompoWeight(row.latestKnownWeight));
  }

  const currentWeightByTag = new Map<string, PlayerCurrentRow>();
  for (const row of playerCurrentRows as PlayerCurrentRow[]) {
    const playerTag = normalizePlayerTag(row.playerTag);
    if (!playerTag || currentWeightByTag.has(playerTag)) continue;
    currentWeightByTag.set(playerTag, row);
  }
  const externalByTag = new Map<string, { weight: number; source: string; measuredAt: Date }>();
  for (const row of externalRows ?? []) {
    const playerTag = normalizePlayerTag(row.playerTag);
    const weight = toPositiveCompoWeight(row.weight);
    if (playerTag && weight !== null) externalByTag.set(playerTag, { weight, source: row.source, measuredAt: row.measuredAt });
  }

  for (const playerTag of normalizedOrdered) {
    const memberRowsForTag = memberRowsByTag.get(playerTag) ?? [];
    const requestedClan = normalizeClanTag(input.clanTag ?? "");
    const selectedMember = (requestedClan ? memberRowsForTag.find((row) => normalizeClanTag(row.clanTag) === requestedClan) : null) ?? memberRowsForTag[0] ?? null;
    const memberCandidates = selectedMember ? [{
      source: "FwaClanMemberCurrent" as const,
      weight: selectedMember.weight,
      recordedAt: selectedMember.sourceSyncedAt,
      sourceContext: selectedMember.clanTag,
      provenance: "unknown" as const,
    }] : [];
    const deferRow = deferredByPlayerTag.get(playerTag) ?? null;
    const resolved = resolveDbcPlayerWeight({
      guildId: input.guildId,
      clanTag: input.clanTag,
      fwaCandidates: [...memberCandidates, { source: "FwaPlayerCatalog", weight: catalogWeightByTag.get(playerTag) ?? null, provenance: "unknown" }],
      deferments: deferRow ? [{ source: "WeightInputDeferment", weight: deferRow.deferredWeight, observedAt: deferRow.createdAt, provenance: "unknown", scopeKey: deferRow.scopeKey }] : [],
      external: externalByTag.has(playerTag) ? { source: "ExternalPlayerWeightCurrent", weight: externalByTag.get(playerTag)!.weight, observedAt: externalByTag.get(playerTag)!.measuredAt, sourceContext: externalByTag.get(playerTag)!.source, provenance: "recorded" } : null,
      playerCurrent: currentWeightByTag.has(playerTag) ? { source: "PlayerCurrent", weight: currentWeightByTag.get(playerTag)?.currentWeight, observedAt: currentWeightByTag.get(playerTag)?.currentWeightMeasuredAt, sourceContext: currentWeightByTag.get(playerTag)?.currentWeightSource ?? null, provenance: currentWeightByTag.get(playerTag)?.currentWeightSource ? "recorded" : "unknown" } : null,
      legacyDeferWeights: retiredDeferredByPlayerTag.get(playerTag) ?? [],
    });
    result.set(playerTag, resolved);
  }

  return result;
}
