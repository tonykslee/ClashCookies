import type { Prisma } from "@prisma/client";
import { isActivePollingMode } from "../PollingModeService";
import { normalizeFwaTag } from "./normalize";
import type { FwaWarMembersSourceEvidence } from "./FwaWarMembersSourceEvidence";
import type { FwaWarMembersObservationCaptureResult } from "./FwaWarMembersObservationService";

/** Purpose: version the persisted sighting envelope independently from the roster observation contract. */
export const FWA_MATCHUP_SIGHTING_SCHEMA_VERSION = "matchup-sighting-v1";

/** Purpose: name why a run was closed or could not be proven continuous; stored verbatim in `sealReason`. */
export type FwaMatchupSealReason =
  | "OPPONENT_CHANGED"
  | "ROSTER_CHANGED"
  | "NO_OPPONENT"
  | "OPPONENT_CONFLICT"
  | "UNSOUND_ROSTER"
  | "UNCAPTURED_FETCH";

export type FwaMatchupRegistryStatus = "ACTIVE" | "INACTIVE" | "NONE";

type SightingDbClient = Pick<
  Prisma.TransactionClient,
  | "fwaMatchupSighting"
  | "fwaClanCatalog"
  | "blacklistClan"
  | "$executeRaw"
>;

type SightingTransactionRunner = {
  $transaction: <T>(callback: (tx: SightingDbClient) => Promise<T>) => Promise<T>;
};

/** Purpose: the part of a stored run the capture decision needs. */
export type LatestSighting = {
  id: string;
  opponentTag: string;
  observationId: string;
  lastSeenAt: Date;
  maxGapSeconds: number;
  sealedAt: Date | null;
};

export type SightingCandidate =
  | { kind: "USABLE"; opponentTag: string; observationId: string }
  | { kind: "UNUSABLE"; reason: Extract<FwaMatchupSealReason, "NO_OPPONENT" | "OPPONENT_CONFLICT" | "UNSOUND_ROSTER"> };

export type SightingDecision =
  | { action: "NOOP"; reason: "NOT_NEWER" | "NO_OPEN_RUN" }
  | { action: "SEAL"; sealReason: FwaMatchupSealReason }
  | { action: "EXTEND"; gapSeconds: number }
  | { action: "INSERT"; sealPrevious: FwaMatchupSealReason | null };

export type FwaMatchupCaptureOutcome =
  | { status: "SKIPPED"; reason: "DISABLED" | "MIRROR_MODE" | "NOT_RECORDABLE" }
  | { status: "NOOP"; reason: "NOT_NEWER" | "NO_OPEN_RUN" }
  | { status: "SEALED"; sealReason: FwaMatchupSealReason }
  | { status: "EXTENDED"; gapSeconds: number }
  | { status: "INSERTED"; sealedPrevious: FwaMatchupSealReason | null };

/** Purpose: capture is opt-in; only the literal enabled spellings turn it on. */
export function isFwaMatchupCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.FWA_MATCHUP_CAPTURE_ENABLED ?? "").trim().toLowerCase();
  return raw === "true" || raw === "1";
}

/** Purpose: turn one fetch into a recordable candidate, or say exactly why it cannot start or extend a run. */
export function deriveSightingCandidate(input: {
  clanTag: string;
  evidence: Pick<FwaWarMembersSourceEvidence, "observedOpponentTags" | "structuralStatus">;
  observation: Pick<
    FwaWarMembersObservationCaptureResult,
    "observationId" | "memberRowCount" | "rosterCompletenessStatus"
  >;
}): SightingCandidate {
  const clanTag = normalizeFwaTag(input.clanTag);
  const opponents = [
    ...new Set(input.evidence.observedOpponentTags.map((tag) => normalizeFwaTag(tag)).filter(Boolean)),
  ];
  if (input.observation.memberRowCount === 0 || opponents.length === 0) {
    return { kind: "UNUSABLE", reason: "NO_OPPONENT" };
  }
  if (opponents.length > 1 || opponents[0] === clanTag) {
    return { kind: "UNUSABLE", reason: "OPPONENT_CONFLICT" };
  }
  if (
    input.evidence.structuralStatus === "CONFLICTING" ||
    input.observation.rosterCompletenessStatus === "CONFLICTING"
  ) {
    return { kind: "UNUSABLE", reason: "UNSOUND_ROSTER" };
  }
  return { kind: "USABLE", opponentTag: opponents[0], observationId: input.observation.observationId };
}

/**
 * Purpose: decide, without I/O, how one fetch changes a clan's most recent run.
 * Continuity is only claimed when this clan has had no successful fetch since the run's last capture
 * (`previousFetchAt` is the sync state's last success before this fetch). Time gaps are recorded, never judged here.
 */
export function decideSightingAction(input: {
  latest: LatestSighting | null;
  candidate: SightingCandidate;
  now: Date;
  previousFetchAt: Date | null;
}): SightingDecision {
  const { latest, candidate, now, previousFetchAt } = input;
  if (latest) {
    // Replayed or out-of-order sync clock: never move a run backwards, count the same fetch twice, or act before a
    // seal that already records a later fetch (a seal can be newer than lastSeenAt).
    const newestKnownMs = Math.max(latest.lastSeenAt.getTime(), latest.sealedAt?.getTime() ?? 0);
    if (now.getTime() <= newestKnownMs) return { action: "NOOP", reason: "NOT_NEWER" };
  }
  const openRun = latest && !latest.sealedAt ? latest : null;
  if (candidate.kind === "UNUSABLE") {
    return openRun
      ? { action: "SEAL", sealReason: candidate.reason }
      : { action: "NOOP", reason: "NO_OPEN_RUN" };
  }
  if (!openRun) return { action: "INSERT", sealPrevious: null };
  const uncapturedFetchSince =
    previousFetchAt !== null && previousFetchAt.getTime() > openRun.lastSeenAt.getTime();
  if (uncapturedFetchSince) return { action: "INSERT", sealPrevious: "UNCAPTURED_FETCH" };
  if (openRun.opponentTag !== candidate.opponentTag) {
    return { action: "INSERT", sealPrevious: "OPPONENT_CHANGED" };
  }
  if (openRun.observationId !== candidate.observationId) {
    return { action: "INSERT", sealPrevious: "ROSTER_CHANGED" };
  }
  return {
    action: "EXTEND",
    gapSeconds: Math.max(0, Math.round((now.getTime() - openRun.lastSeenAt.getTime()) / 1000)),
  };
}

function tagVariants(tag: string): string[] {
  const normalized = normalizeFwaTag(tag);
  return normalized ? [normalized, normalized.replace(/^#/, "")] : [];
}

/** Purpose: read both sides' current catalog weight facts and the opponent's registry state for a first sighting. */
async function readFirstSightingProvenance(
  db: Pick<SightingDbClient, "fwaClanCatalog" | "blacklistClan">,
  clanTag: string,
  opponentTag: string,
) {
  const [catalogRows, registryRows] = await Promise.all([
    db.fwaClanCatalog.findMany({
      where: { clanTag: { in: [...tagVariants(clanTag), ...tagVariants(opponentTag)] } },
      select: { clanTag: true, estimatedWeight: true, weightSubmitDate: true },
    }),
    db.blacklistClan.findMany({
      where: { clanTag: { in: tagVariants(opponentTag) } },
      select: { clanTag: true, active: true, sourceLabel: true, firstSeenAt: true },
    }),
  ]);
  const catalogFor = (tag: string) =>
    catalogRows.find((row) => normalizeFwaTag(row.clanTag) === normalizeFwaTag(tag)) ?? null;
  const clanCatalog = catalogFor(clanTag);
  const opponentCatalog = catalogFor(opponentTag);
  const registry =
    registryRows.find((row) => row.active) ?? registryRows[0] ?? null;
  return {
    clanInCatalog: clanCatalog !== null,
    clanCatalogWeightSubmitDate: clanCatalog?.weightSubmitDate ?? null,
    clanCatalogEstimatedWeight: clanCatalog?.estimatedWeight ?? null,
    opponentInCatalog: opponentCatalog !== null,
    opponentCatalogWeightSubmitDate: opponentCatalog?.weightSubmitDate ?? null,
    opponentCatalogEstimatedWeight: opponentCatalog?.estimatedWeight ?? null,
    opponentRegistryStatus: (registry ? (registry.active ? "ACTIVE" : "INACTIVE") : "NONE") as FwaMatchupRegistryStatus,
    opponentRegistrySource: registry?.sourceLabel ?? null,
    opponentRegistryFirstSeenAt: registry?.firstSeenAt ?? null,
  };
}

/**
 * Purpose: record what one successful WarMembers fetch showed about a clan's opponent, using only data the sweep already fetched.
 * Writes nothing unless explicitly enabled and running on the active polling runtime. Callers must treat failures as non-fatal.
 */
export async function captureFwaMatchupSighting(
  runner: SightingTransactionRunner,
  input: {
    clanTag: string;
    now: Date;
    previousFetchAt: Date | null;
    evidence: FwaWarMembersSourceEvidence;
    observation: FwaWarMembersObservationCaptureResult;
  },
  options: { env?: NodeJS.ProcessEnv; isActiveRuntime?: () => boolean } = {},
): Promise<FwaMatchupCaptureOutcome> {
  const env = options.env ?? process.env;
  if (!isFwaMatchupCaptureEnabled(env)) return { status: "SKIPPED", reason: "DISABLED" };
  const isActive = options.isActiveRuntime ?? (() => isActivePollingMode(env));
  if (!isActive()) return { status: "SKIPPED", reason: "MIRROR_MODE" };

  const clanTag = normalizeFwaTag(input.clanTag);
  if (!clanTag) return { status: "SKIPPED", reason: "NOT_RECORDABLE" };
  const candidate = deriveSightingCandidate({
    clanTag,
    evidence: input.evidence,
    observation: input.observation,
  });

  return runner.$transaction(async (tx) => {
    // Serialize concurrent syncs of one clan (sweep plus tracked watch) so a run is never split or double counted.
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`fwa-matchup-sighting:${clanTag}`}, 0))
    `;
    const latest = await tx.fwaMatchupSighting.findFirst({
      where: { clanTag },
      orderBy: [{ firstSeenAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        opponentTag: true,
        observationId: true,
        lastSeenAt: true,
        maxGapSeconds: true,
        sealedAt: true,
      },
    });
    const decision = decideSightingAction({
      latest,
      candidate,
      now: input.now,
      previousFetchAt: input.previousFetchAt,
    });

    if (decision.action === "NOOP") return { status: "NOOP", reason: decision.reason } as const;
    if (decision.action === "SEAL" && latest) {
      await tx.fwaMatchupSighting.update({
        where: { id: latest.id },
        data: { sealedAt: input.now, sealReason: decision.sealReason },
      });
      return { status: "SEALED", sealReason: decision.sealReason } as const;
    }
    if (decision.action === "EXTEND" && latest) {
      await tx.fwaMatchupSighting.update({
        where: { id: latest.id },
        data: {
          lastSeenAt: input.now,
          fetchCount: { increment: 1 },
          maxGapSeconds: Math.max(latest.maxGapSeconds, decision.gapSeconds),
        },
      });
      return { status: "EXTENDED", gapSeconds: decision.gapSeconds } as const;
    }
    if (decision.action === "INSERT" && candidate.kind === "USABLE") {
      if (decision.sealPrevious && latest) {
        await tx.fwaMatchupSighting.update({
          where: { id: latest.id },
          data: { sealedAt: input.now, sealReason: decision.sealPrevious },
        });
      }
      const provenance = await readFirstSightingProvenance(tx, clanTag, candidate.opponentTag);
      await tx.fwaMatchupSighting.create({
        data: {
          clanTag,
          opponentTag: candidate.opponentTag,
          observationId: candidate.observationId,
          captureSchemaVersion: FWA_MATCHUP_SIGHTING_SCHEMA_VERSION,
          sourceContractVersion: input.evidence.contractVersion,
          exactWarBindingStatus: input.evidence.exactWarBindingStatus,
          previousFetchAt: input.previousFetchAt,
          firstSeenAt: input.now,
          lastSeenAt: input.now,
          fetchCount: 1,
          maxGapSeconds: 0,
          ...provenance,
        },
      });
      return { status: "INSERTED", sealedPrevious: decision.sealPrevious } as const;
    }
    return { status: "NOOP", reason: "NO_OPEN_RUN" } as const;
  });
}
