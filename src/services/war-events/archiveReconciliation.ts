import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { ClanWarLogResult, CoCService } from "../CoCService";
import type { WarEventHistoryService } from "./history";

const ARCHIVE_MISSING_EVENT = "war_archive_missing";
const ARCHIVE_OBLIGATION_EVENT = "war_archive_obligation";
const RECONCILIATION_GRACE_MS = 15 * 60_000;
const MAX_STAGED_WARS = 50;
const WAR_END_TOLERANCE_MS = 120_000;

type WarArchiveDb = Pick<PrismaClient, "$queryRaw" | "warEvent">;
type WarArchiveHistory = Pick<
  WarEventHistoryService,
  "resolveExactCanonicalWarEndedHistoryRow" | "isWarEndArchiveComplete"
>;

export type WarArchiveAlert = {
  guildId: string;
  warId: number;
  clanTag: string;
  opponentTag: string;
  warStartTime: Date;
  warEndTime: Date | null;
  evidence: "CORROBORATED" | "UNKNOWN";
  nonce: string;
};

export type WarArchiveAlertSendOutcome = "SENT" | "NOT_ATTEMPTED" | "UNKNOWN";

export type WarArchiveReconciliationResult = {
  examined: number;
  archived: number;
  alerted: number;
  unknown: number;
};

type StagedWarIdentity = {
  warId: number;
  guildId: string;
  clanTag: string;
  opponentTag: string;
  warStartTime: Date;
  warEndTime: Date | null;
  expectedTeamSize: number | null;
  hasObligation?: boolean;
};

type RawWarIdentity = {
  warId: number;
  guildId: string;
  hasObligation: boolean;
  clanTag: string;
  opponentTag: string;
  warStartTime: Date | string;
  warEndTime: Date | string | null;
  expectedTeamSize: number | string | null;
  lastReconciledAt: string | null;
};

function normalizeTag(value: unknown): string {
  const bare = String(value ?? "").trim().toUpperCase().replace(/^#/, "");
  return bare ? `#${bare}` : "";
}

function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function parseCocTime(value: unknown): Date | null {
  const text = String(value ?? "").trim();
  const match = text.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.(\d{3})Z$/);
  if (match) {
    const [, year, month, day, hour, minute, second, millisecond] = match;
    const parsed = new Date(
      `${year}-${month}-${day}T${hour}:${minute}:${second}.${millisecond}Z`,
    );
    return validDate(parsed) ? parsed : null;
  }
  const parsed = new Date(text);
  return validDate(parsed) ? parsed : null;
}

function identityKey(identity: StagedWarIdentity): string {
  return [
    identity.warId,
    identity.clanTag,
    identity.opponentTag,
    identity.warStartTime.toISOString(),
    identity.warEndTime?.toISOString() ?? "unknown",
  ].join("|");
}

function buildNonce(identity: StagedWarIdentity): string {
  return createHash("sha256").update(identityKey(identity)).digest("hex").slice(0, 24);
}

function eventWhere(identity: StagedWarIdentity) {
  return {
    warId_clanTag_eventType: {
      warId: identity.warId,
      clanTag: identity.clanTag,
      eventType: ARCHIVE_MISSING_EVENT,
    },
  };
}

function matchingWarLogEvidence(
  result: ClanWarLogResult,
  identity: StagedWarIdentity,
): "CORROBORATED" | "UNKNOWN" {
  const warEndTime = identity.warEndTime;
  if (result.status !== "available" || !warEndTime) return "UNKNOWN";
  const match = result.entries.some((entry) => {
    const opponentTag = normalizeTag((entry as any)?.opponent?.tag);
    const endTime = parseCocTime((entry as any)?.endTime);
    return (
      opponentTag === identity.opponentTag &&
      endTime !== null &&
      Math.abs(endTime.getTime() - warEndTime.getTime()) <=
        WAR_END_TOLERANCE_MS
    );
  });
  // The endpoint is bounded to recent wars and has no exact start-time key.
  // A successful response without a match is therefore UNKNOWN, never absence.
  return match ? "CORROBORATED" : "UNKNOWN";
}

function storedIdentityMatches(
  payload: unknown,
  identity: StagedWarIdentity,
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const row = payload as Record<string, unknown>;
  return (
    Number(row.warId) === identity.warId &&
    String(row.guildId ?? "").trim() === identity.guildId &&
    normalizeTag(row.clanTag) === identity.clanTag &&
    normalizeTag(row.opponentTag) === identity.opponentTag &&
    row.warStartTime === identity.warStartTime.toISOString() &&
    (
      row.warEndTime === null || identity.warEndTime === null ||
      row.warEndTime === identity.warEndTime.toISOString()
    )
  );
}

/**
 * Reconciles durable ended-war staging rows independently of CurrentWar. A
 * missing archive is recorded in the existing WarEvent ledger before delivery;
 * Discord nonce enforcement makes retries safe across process restarts.
 */
export class WarArchiveReconciliationService {
  constructor(
    private readonly deps: {
      db: WarArchiveDb;
      history: WarArchiveHistory;
      coc: Pick<CoCService, "getClanWarLogResult">;
      sendAlert: (
        alert: WarArchiveAlert,
        claimBeforeSend: () => Promise<void>,
      ) => Promise<WarArchiveAlertSendOutcome>;
      now?: () => Date;
      warn?: (message: string) => void;
    },
  ) {}

  /** Persist the exact war identity as soon as an ended war is observed. */
  async recordObservedWar(input: {
    guildId: string;
    warId: number | null;
    clanTag: string;
    opponentTag: string;
    warStartTime: Date | null;
    warEndTime: Date | null;
    expectedTeamSize?: number | null;
  }): Promise<number> {
    let warId = Number(input.warId);
    const guildId = String(input.guildId ?? "").trim();
    const clanTag = normalizeTag(input.clanTag);
    const opponentTag = normalizeTag(input.opponentTag);
    if (!guildId || !clanTag || !opponentTag || !validDate(input.warStartTime)) {
      throw new Error("exact war identity unavailable for durable archive obligation");
    }
    if (!Number.isInteger(warId) || warId <= 0) {
      // Prisma persists DateTime here as a timezone-free UTC timestamp.
      const staged = await this.deps.db.$queryRaw<Array<{ warId: number }>>(Prisma.sql`
        SELECT DISTINCT "warId"
        FROM "WarAttacks"
        WHERE "clanTag" = ${clanTag}
          AND "opponentClanTag" = ${opponentTag}
          AND "warStartTime" = (${input.warStartTime} AT TIME ZONE 'UTC')
        ORDER BY "warId"
        LIMIT 2
      `);
      const stagedWarId = Number(staged[0]?.warId);
      if (staged.length !== 1 || !Number.isInteger(stagedWarId) || stagedWarId <= 0) {
        this.warn(`durable archive obligation unavailable reason=war_id_unresolved clan=${clanTag} opponent=${opponentTag} war_start=${input.warStartTime.toISOString()}`);
        throw new Error("war ID unresolved; archive evidence remains pending");
      }
      warId = Math.trunc(stagedWarId);
    }
    const where = {
      warId_clanTag_eventType: {
        warId,
        clanTag,
        eventType: ARCHIVE_OBLIGATION_EVENT,
      },
    };
    const payload = {
      kind: ARCHIVE_OBLIGATION_EVENT,
      status: "observed",
      guildId,
      warId,
      clanTag,
      opponentTag,
      warStartTime: input.warStartTime.toISOString(),
      warEndTime: validDate(input.warEndTime) ? input.warEndTime.toISOString() : null,
      expectedTeamSize: Number.isInteger(Number(input.expectedTeamSize)) && Number(input.expectedTeamSize) > 0
        ? Math.trunc(Number(input.expectedTeamSize))
        : null,
      observedAt: (this.deps.now?.() ?? new Date()).toISOString(),
    };
    try {
      await this.deps.db.warEvent.create({
        data: { warId, clanTag, eventType: ARCHIVE_OBLIGATION_EVENT, payload },
      });
    } catch (error) {
      if (this.errorCode(error) !== "P2002") throw error;
      const existing = await this.deps.db.warEvent.findUnique({ where });
      if (!existing || !storedIdentityMatches(existing.payload, {
        warId, guildId: payload.guildId, clanTag, opponentTag, warStartTime: input.warStartTime,
        warEndTime: validDate(input.warEndTime) ? input.warEndTime : null,
        expectedTeamSize: payload.expectedTeamSize,
      })) {
        throw new Error("conflicting durable war archive obligation");
      }
      const existingPayload = existing.payload as Record<string, unknown>;
      if (String(existingPayload.guildId ?? "").trim() !== payload.guildId) {
        throw new Error("durable war archive obligation belongs to another guild");
      }
    }
    return warId;
  }

  async markArchiveComplete(input: {
    obligationWarId: number; archiveWarId: number; guildId: string;
    clanTag: string; opponentTag: string; warStartTime: Date; warEndTime: Date | null;
  }): Promise<boolean> {
    const identity: StagedWarIdentity = {
      warId: input.obligationWarId,
      guildId: input.guildId,
      clanTag: normalizeTag(input.clanTag),
      opponentTag: normalizeTag(input.opponentTag),
      warStartTime: input.warStartTime,
      warEndTime: input.warEndTime,
      expectedTeamSize: null,
    };
    const where = {
      warId_clanTag_eventType: {
        warId: input.obligationWarId, clanTag: normalizeTag(input.clanTag),
        eventType: ARCHIVE_OBLIGATION_EVENT,
      },
    };
    const event = await this.deps.db.warEvent.findUnique({ where });
    if (
      !event ||
      !storedIdentityMatches(event.payload, identity) ||
      String((event.payload as Record<string, unknown>)?.guildId ?? "").trim() !== input.guildId
    ) return false;
    const payload = event.payload as Record<string, unknown>;
    if (payload.status === "archived") return true;
    const updated = await this.deps.db.warEvent.updateMany({
      where: {
        warId: input.obligationWarId, clanTag: normalizeTag(input.clanTag),
        eventType: ARCHIVE_OBLIGATION_EVENT,
        payload: { path: ["status"], equals: "observed" },
      },
      data: { payload: { ...payload, status: "archived", canonicalArchiveWarId: input.archiveWarId, archivedAt: (this.deps.now?.() ?? new Date()).toISOString() } },
    });
    return updated.count === 1;
  }

  private async markReconciled(identity: Pick<StagedWarIdentity, "warId" | "guildId" | "clanTag">, now: Date): Promise<boolean> {
    const where = {
      warId_clanTag_eventType: {
        warId: identity.warId,
        clanTag: identity.clanTag,
        eventType: ARCHIVE_OBLIGATION_EVENT,
      },
    };
    const event = await this.deps.db.warEvent.findUnique({ where });
    if (!event || !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return false;
    const payload = event.payload as Record<string, unknown>;
    if (payload.status !== "observed" || String(payload.guildId ?? "").trim() !== identity.guildId) return false;
    const previous = parseCocTime(payload.lastReconciledAt);
    const reconciledAt = new Date(Math.max(now.getTime(), (previous?.getTime() ?? 0) + 1));
    const update = await this.deps.db.warEvent.updateMany({
      where: {
        warId: identity.warId,
        clanTag: identity.clanTag,
        eventType: ARCHIVE_OBLIGATION_EVENT,
        payload: { path: ["status"], equals: "observed" },
      },
      data: { payload: { ...payload, lastReconciledAt: reconciledAt.toISOString() } },
    });
    return update.count === 1;
  }

  async reconcile(input: {
    guildId: string;
    clanTag: string;
  }): Promise<WarArchiveReconciliationResult> {
    const guildId = String(input.guildId ?? "").trim();
    const clanTag = normalizeTag(input.clanTag);
    if (!guildId || !clanTag) {
      return { examined: 0, archived: 0, alerted: 0, unknown: 0 };
    }

    const now = this.deps.now?.() ?? new Date();
    const cutoff = new Date(now.getTime() - RECONCILIATION_GRACE_MS);
    const rawWars = await this.deps.db.$queryRaw<RawWarIdentity[]>(Prisma.sql`
      WITH observed_wars AS (
        SELECT
          obligation."warId" AS "warId",
          obligation."payload"->>'guildId' AS "guildId",
          TRUE AS "hasObligation",
          obligation."clanTag" AS "clanTag",
          obligation."payload"->>'opponentTag' AS "opponentTag",
          obligation."payload"->>'warStartTime' AS "warStartTime",
          NULLIF(obligation."payload"->>'warEndTime', '') AS "warEndTime",
          obligation."payload"->>'expectedTeamSize' AS "expectedTeamSize",
          obligation."payload"->>'lastReconciledAt' AS "lastReconciledAt",
          obligation."createdAt" AS "observedAt"
        FROM "WarEvent" obligation
        WHERE obligation."clanTag" = ${clanTag}
          AND obligation."eventType" = ${ARCHIVE_OBLIGATION_EVENT}
          AND obligation."payload"->>'status' = 'observed'
          AND obligation."payload"->>'guildId' = ${guildId}
          AND obligation."createdAt" <= ${cutoff}
        UNION ALL
        SELECT
          wa."warId" AS "warId",
          ${guildId}::text AS "guildId",
          FALSE AS "hasObligation",
          wa."clanTag" AS "clanTag",
          wa."opponentClanTag" AS "opponentTag",
          to_char(wa."warStartTime", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "warStartTime",
          CASE WHEN wa."warEndTime" IS NULL THEN NULL
            ELSE to_char(wa."warEndTime", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          END AS "warEndTime",
          COUNT(DISTINCT CASE WHEN wa."attackOrder" = 0 THEN wa."playerTag" END)::text AS "expectedTeamSize",
          NULL::text AS "lastReconciledAt",
          MIN(wa."createdAt") AS "observedAt"
        FROM "WarAttacks" wa
        WHERE wa."clanTag" = ${clanTag}
          AND wa."warState" = 'warEnded'
          AND wa."opponentClanTag" IS NOT NULL
          AND wa."warEndTime" <= ${cutoff}
          AND NOT EXISTS (
            SELECT 1 FROM "WarEvent" obligation
            WHERE obligation."warId" = wa."warId"
              AND obligation."clanTag" = wa."clanTag"
              AND obligation."eventType" = ${ARCHIVE_OBLIGATION_EVENT}
          )
        GROUP BY wa."warId", wa."clanTag", wa."opponentClanTag", wa."warStartTime", wa."warEndTime"
      )
      SELECT observed_wars."warId", observed_wars."clanTag", observed_wars."opponentTag",
             observed_wars."guildId", observed_wars."hasObligation", observed_wars."warStartTime", observed_wars."warEndTime",
             observed_wars."expectedTeamSize", observed_wars."lastReconciledAt"
      FROM observed_wars
      ORDER BY
        CASE WHEN observed_wars."lastReconciledAt" IS NULL THEN 0 ELSE 1 END,
        observed_wars."lastReconciledAt" ASC,
        observed_wars."observedAt" ASC,
        observed_wars."warId" ASC
      LIMIT ${MAX_STAGED_WARS}
    `);
    const wars: StagedWarIdentity[] = rawWars.map((row) => ({
      ...row,
      warStartTime: row.warStartTime instanceof Date ? row.warStartTime : parseCocTime(row.warStartTime) ?? new Date(NaN),
      warEndTime: row.warEndTime === null ? null : row.warEndTime instanceof Date ? row.warEndTime : parseCocTime(row.warEndTime),
      expectedTeamSize: Number.isInteger(Number(row.expectedTeamSize)) && Number(row.expectedTeamSize) > 0
        ? Math.trunc(Number(row.expectedTeamSize))
        : null,
    }));
    const result: WarArchiveReconciliationResult = {
      examined: wars.length,
      archived: 0,
      alerted: 0,
      unknown: 0,
    };
    let warLogResult: ClanWarLogResult | null = null;

    for (const [candidateIndex, identity] of wars.entries()) {
      identity.warId = Math.trunc(Number(identity.warId));
      identity.clanTag = normalizeTag(identity.clanTag);
      identity.opponentTag = normalizeTag(identity.opponentTag);
      if (
        !Number.isInteger(identity.warId) || identity.warId <= 0 ||
        identity.clanTag !== clanTag || identity.guildId !== guildId
      ) {
        result.unknown += 1;
        continue;
      }
      if (!identity.hasObligation) {
        try {
          await this.recordObservedWar({
            guildId,
            warId: identity.warId,
            clanTag: identity.clanTag,
            opponentTag: identity.opponentTag,
            warStartTime: identity.warStartTime,
            warEndTime: identity.warEndTime,
            expectedTeamSize: identity.expectedTeamSize,
          });
        } catch (error) {
          this.warn(`legacy archive obligation unavailable clan=${clanTag} war_id=${identity.warId} code=${this.errorCode(error)}`);
          result.unknown += 1;
          continue;
        }
        identity.hasObligation = true;
      }
      // Give each claim a stable position in this bounded batch. If the clock
      // is fixed or has coarse precision, equal timestamps would keep the same
      // lowest war IDs at the head of every LIMIT query.
      const progressTime = new Date(now.getTime() + candidateIndex);
      if (!(await this.markReconciled(identity, progressTime))) {
        this.warn(`archive obligation ownership or progress conflict clan=${clanTag} war_id=${identity.warId}`);
        result.unknown += 1;
        continue;
      }
      if (
        !normalizeTag(identity.opponentTag) ||
        !validDate(identity.warStartTime) ||
        (identity.warEndTime !== null && !validDate(identity.warEndTime))
      ) {
        result.unknown += 1;
        continue;
      }
      let canonical: { warId: number } | null = null;
      try {
        canonical = await this.deps.history.resolveExactCanonicalWarEndedHistoryRow({
          clanTag: identity.clanTag,
          opponentTag: identity.opponentTag,
          warStartTime: identity.warStartTime,
        });
      } catch (error) {
        this.warn(`archive lookup unavailable clan=${clanTag} war_start=${identity.warStartTime.toISOString()} code=${this.errorCode(error)}`);
        result.unknown += 1;
        continue;
      }

      if (canonical) {
        let complete = false;
        try {
          complete = await this.deps.history.isWarEndArchiveComplete({
            guildId,
            clanTag: identity.clanTag,
            opponentTag: identity.opponentTag,
            warStartTime: identity.warStartTime,
            warId: canonical.warId,
            expectedTeamSize:
              Number(identity.expectedTeamSize) > 0
                ? Math.trunc(Number(identity.expectedTeamSize))
                : null,
          });
        } catch (error) {
          this.warn(`archive completeness unavailable clan=${clanTag} war_start=${identity.warStartTime.toISOString()} code=${this.errorCode(error)}`);
          result.unknown += 1;
          continue;
        }
        if (complete) {
          const marked = await this.markArchiveComplete({
            obligationWarId: identity.warId,
            archiveWarId: canonical.warId,
            guildId: identity.guildId,
            clanTag: identity.clanTag,
            opponentTag: identity.opponentTag,
            warStartTime: identity.warStartTime,
            warEndTime: identity.warEndTime,
          });
          if (marked) result.archived += 1;
          else result.unknown += 1;
          continue;
        }
      }

      const where = eventWhere(identity);
      let event = await this.deps.db.warEvent.findUnique({ where });
      if (event && !storedIdentityMatches(event.payload, identity)) {
        this.warn(`archive identity conflict clan=${clanTag} war_id=${identity.warId} war_start=${identity.warStartTime.toISOString()}`);
        result.unknown += 1;
        continue;
      }
      if (event && String((event.payload as Record<string, unknown>)?.guildId ?? "").trim() !== identity.guildId) {
        this.warn(`archive alert guild conflict clan=${clanTag} war_id=${identity.warId}`);
        result.unknown += 1;
        continue;
      }
      if (event?.payload && typeof event.payload === "object") {
        const payload = event.payload as Record<string, unknown>;
        if (payload.status === "sending") {
          await this.deps.db.warEvent.updateMany({
            where: {
              warId: identity.warId,
              clanTag: identity.clanTag,
              eventType: ARCHIVE_MISSING_EVENT,
              payload: { path: ["status"], equals: "sending" },
            },
            data: { payload: { ...payload, status: "delivery_unknown", deliveryNote: "send outcome not durably observed after restart" } },
          });
          this.warn(`archive alert delivery outcome unknown clan=${clanTag} war_id=${identity.warId} war_start=${identity.warStartTime.toISOString()}`);
          continue;
        }
        if (payload.status === "alerted" || payload.status === "delivery_unknown") {
          continue;
        }
        if (payload.status !== "observed") {
          this.warn(`archive alert state conflict clan=${clanTag} war_id=${identity.warId} status=${String(payload.status)}`);
          result.unknown += 1;
          continue;
        }
      }
      if (!event) {
        const observedAt = now.toISOString();
        try {
          event = await this.deps.db.warEvent.create({
            data: {
              warId: identity.warId,
              clanTag: identity.clanTag,
              eventType: ARCHIVE_MISSING_EVENT,
              payload: {
                kind: ARCHIVE_MISSING_EVENT,
                status: "observed",
                guildId: identity.guildId,
                warId: identity.warId,
                clanTag: identity.clanTag,
                opponentTag: identity.opponentTag,
                warStartTime: identity.warStartTime.toISOString(),
                warEndTime: identity.warEndTime?.toISOString() ?? null,
                observedAt,
              },
            },
          });
        } catch (error) {
          if (this.errorCode(error) !== "P2002") throw error;
          event = await this.deps.db.warEvent.findUnique({ where });
          if (!event || !storedIdentityMatches(event.payload, identity)) {
            result.unknown += 1;
            continue;
          }
        }
      }

      if (!warLogResult) {
        warLogResult = await this.deps.coc
          .getClanWarLogResult(clanTag, 10)
          .catch(() => ({ status: "unavailable" as const, statusCode: null }));
      }
      const evidence = matchingWarLogEvidence(warLogResult, identity);
      const alert: WarArchiveAlert = {
        guildId: identity.guildId,
        warId: identity.warId,
        clanTag: identity.clanTag,
        opponentTag: identity.opponentTag,
        warStartTime: identity.warStartTime,
        warEndTime: identity.warEndTime,
        evidence,
        nonce: buildNonce(identity),
      };
      try {
        const claimBeforeSend = async () => {
          const current = await this.deps.db.warEvent.findUnique({ where });
          if (!current || !storedIdentityMatches(current.payload, identity)) {
            throw new Error("archive alert claim unavailable");
          }
          const currentPayload = current.payload as Record<string, unknown>;
          if (currentPayload.status !== "observed") {
            throw new Error("archive alert claim already owned");
          }
          const claim = await this.deps.db.warEvent.updateMany({
            where: {
              warId: identity.warId,
              clanTag: identity.clanTag,
              eventType: ARCHIVE_MISSING_EVENT,
              payload: { path: ["status"], equals: "observed" },
            },
            data: {
              payload: {
                ...currentPayload,
                status: "sending",
                nonce: alert.nonce,
                attemptAt: now.toISOString(),
                warLogEvidence: evidence,
              },
            },
          });
          if (claim.count !== 1) {
            throw new Error("archive alert claim already owned");
          }
        };
        const outcome = await this.deps.sendAlert(alert, claimBeforeSend);
        if (outcome === "SENT") {
          await this.deps.db.warEvent.update({
            where,
            data: {
              payload: {
                kind: ARCHIVE_MISSING_EVENT,
                status: "alerted",
                guildId: identity.guildId,
                warId: identity.warId,
                clanTag: identity.clanTag,
                opponentTag: identity.opponentTag,
                warStartTime: identity.warStartTime.toISOString(),
                warEndTime: identity.warEndTime?.toISOString() ?? null,
                observedAt:
                  (event.payload as Record<string, unknown>)?.observedAt ?? now.toISOString(),
                warLogEvidence: evidence,
              },
            },
          });
          result.alerted += 1;
        } else if (outcome === "UNKNOWN") {
          await this.deps.db.warEvent.update({
            where,
            data: {
              payload: {
                ...(event.payload as Record<string, unknown>),
                status: "delivery_unknown",
                nonce: alert.nonce,
                attemptAt: now.toISOString(),
                warLogEvidence: evidence,
              },
            },
          });
          result.unknown += 1;
        } else {
          await this.deps.db.warEvent.update({
            where,
            data: {
              payload: {
                ...(event.payload as Record<string, unknown>),
                status: "observed",
                lastAttemptAt: now.toISOString(),
                lastAttemptOutcome: "not_attempted",
                warLogEvidence: evidence,
              },
            },
          });
        }
      } catch (error) {
        this.warn(`archive alert delivery unavailable clan=${clanTag} war_id=${identity.warId} code=${this.errorCode(error)}`);
        await this.deps.db.warEvent.update({
          where,
          data: {
            payload: {
              ...(event.payload as Record<string, unknown>),
              status: "delivery_unknown",
              nonce: alert.nonce,
              attemptAt: now.toISOString(),
              warLogEvidence: evidence,
            },
          },
        }).catch(() => undefined);
        result.unknown += 1;
      }
    }
    return result;
  }

  private errorCode(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" || typeof code === "number" ? String(code) : "unknown";
  }

  private warn(message: string): void {
    (this.deps.warn ?? console.warn)(`[war-archive-reconcile] ${message}`);
  }
}

export const warArchiveReconciliationBounds = {
  graceMs: RECONCILIATION_GRACE_MS,
  maxStagedWars: MAX_STAGED_WARS,
};
