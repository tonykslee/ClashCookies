/**
 * The only writer of the platform feature policy and its history; it also reads what the bot recorded. Works from any process that reaches the database:
 * no polling mode, no Discord client. State, history and version commit together under one advisory lock.
 */
import { Prisma, type PlatformPolicyChange, type PlatformPolicyGuild, type PlatformPolicyRuntime } from "@prisma/client";
import { prisma } from "../../prisma";
import { findFeature, STAGES, withinCeiling, type FeatureCeiling, type FeatureId, type Stage } from "./featureCatalog";
import {
  clanDecisionKey,
  clanHeld,
  DISCORD_ID,
  initialDocument,
  MAX_CLAN_DECISIONS,
  MAX_LISTED,
  parseClanDecisionKey,
  parseDocument,
  type ClanDecision,
  type PolicyDocument,
} from "./policyDocument";

export type PolicyChange =
  | { kind: "set-stage"; feature: string; stage: Stage }
  | { kind: "set-test-server"; guildId: string; on: boolean }
  | { kind: "set-tester"; userId: string; on: boolean }
  | { kind: "set-auto-hold"; on: boolean }
  | { kind: "set-clan-decision"; guildId: string; clanTag: string; value: ClanDecision | "auto" };

type Request = {
  actorId: string;
  /** `DUSK_PLATFORM_OWNER_ID` as the caller verified it; unset refuses everyone. */
  ownerId: string | undefined;
  /** New for each intent, repeated on retry. */
  requestId: string;
  /** The version the actor was looking at; 0 before the first save. */
  expectedVersion: number;
  reason: string;
  now?: Date;
};
export type PolicyChangeRequest = Request & { change: PolicyChange };
export type PolicyUndoRequest = Request & { version: number };

export type PolicyOutcome =
  | { outcome: "saved"; version: number }
  | { outcome: "unchanged"; version: number }
  | { outcome: "conflict"; version: number }
  | { outcome: "duplicate"; original: PlatformPolicyChange }
  | { outcome: "superseded"; version: number }
  | { outcome: "above_ceiling"; ceiling: FeatureCeiling }
  | { outcome: "not_owner" }
  | { outcome: "invalid"; problem: string };

/** One history row's worth of a change. */
type Edit = { kind: string; target: string; value: unknown };
type Refusal = Extract<PolicyOutcome, { outcome: "invalid" | "above_ceiling" }>;

const invalid = (problem: string): Refusal => ({ outcome: "invalid", problem });

function toEdit(change: PolicyChange): Edit {
  switch (change?.kind) {
    case "set-stage": return { kind: change.kind, target: change.feature, value: change.stage };
    case "set-test-server": return { kind: change.kind, target: change.guildId, value: change.on };
    case "set-tester": return { kind: change.kind, target: change.userId, value: change.on };
    case "set-auto-hold": return { kind: change.kind, target: "automatic", value: change.on };
    case "set-clan-decision":
      return { kind: change.kind, target: clanDecisionKey(change.guildId, change.clanTag), value: change.value };
    default: return { kind: "", target: "", value: null };
  }
}

/** The same rules for a new change and for an undo. */
function check({ kind, target, value }: Edit): Refusal | null {
  if (kind === "set-stage") {
    const feature = findFeature(target);
    if (!feature) return invalid("unknown_feature");
    if (!STAGES.includes(value as Stage)) return invalid("unknown_stage");
    if (feature.core && value !== "on") return invalid("core_feature");
    return withinCeiling(feature, value as Stage) ? null : { outcome: "above_ceiling", ceiling: feature.ceiling };
  }
  if (kind === "set-auto-hold") return typeof value === "boolean" ? null : invalid("bad_value");
  if (kind === "set-clan-decision") {
    if (!parseClanDecisionKey(target)) return invalid("bad_id");
    return value === "allow" || value === "hold" || value === "auto" ? null : invalid("unknown_decision");
  }
  if (kind !== "set-test-server" && kind !== "set-tester") return invalid("unknown_change");
  return DISCORD_ID.test(target) && typeof value === "boolean" ? null : invalid("bad_id");
}

type Value = Stage | boolean | ClanDecision | "auto";

function apply(document: PolicyDocument, { kind, target, value }: Edit): { before: Value; full?: true } {
  if (kind === "set-stage") {
    const before = document.stages[target as FeatureId];
    document.stages[target as FeatureId] = value as Stage;
    return { before };
  }
  if (kind === "set-auto-hold") {
    const before = document.autoHold;
    document.autoHold = value as boolean;
    return { before };
  }
  if (kind === "set-clan-decision") {
    const before = document.clanDecisions[target] ?? "auto";
    if (value === "auto") {
      delete document.clanDecisions[target];
    } else {
      const added = !(target in document.clanDecisions);
      if (added && Object.keys(document.clanDecisions).length >= MAX_CLAN_DECISIONS) return { before, full: true };
      document.clanDecisions[target] = value as ClanDecision;
    }
    return { before };
  }
  const list = kind === "set-test-server" ? document.testServers : document.testers;
  const at = list.indexOf(target);
  if (value && at < 0) {
    if (list.length >= MAX_LISTED) return { before: false, full: true };
    list.push(target);
  }
  if (!value && at >= 0) list.splice(at, 1);
  return { before: at >= 0 };
}

async function commit(
  input: Request,
  intended: (tx: Prisma.TransactionClient) => Promise<{ edit: Edit; undoesVersion: number | null } | Refusal | PolicyOutcome>,
  replays: (original: PlatformPolicyChange) => boolean,
): Promise<PolicyOutcome> {
  if (!input.ownerId || !DISCORD_ID.test(input.actorId) || input.actorId !== input.ownerId) return { outcome: "not_owner" };
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason || reason.length > 250) return invalid("reason");
  if (!input.requestId || input.requestId.length > 100) return invalid("request_id");

  return prisma.$transaction(async (tx): Promise<PolicyOutcome> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(721598433)`;
    const original = await tx.platformPolicyChange.findUnique({ where: { requestId: input.requestId } });
    if (original) {
      return original.actorId === input.actorId && original.reason === reason && replays(original)
        ? { outcome: "duplicate", original }
        : invalid("request_reused");
    }
    const state = await tx.platformPolicyState.findUnique({ where: { id: 1 } });
    const current = state?.version ?? 0;
    if (input.expectedVersion !== current) return { outcome: "conflict", version: current };

    const next = await intended(tx);
    if ("outcome" in next) return next;
    const refusal = check(next.edit);
    if (refusal) return refusal;
    // A decision is only for a clan that server lists; going back to automatic is always allowed.
    if (next.edit.kind === "set-clan-decision" && next.edit.value !== "auto") {
      const listed = await tx.guildClan.findUnique({
        where: { guildId_clanTag: parseClanDecisionKey(next.edit.target)! },
        select: { guildId: true },
      });
      if (!listed) return invalid("clan_not_linked");
    }
    const document = state ? parseDocument(state.document) : initialDocument();
    if (!document) return invalid("stored_policy_unreadable");
    const { before, full } = apply(document, next.edit);
    if (full) return invalid("list_full");
    if (before === next.edit.value) return { outcome: "unchanged", version: current };

    const version = current + 1;
    const at = input.now ?? new Date();
    const saved = { version, document, updatedAt: at };
    await tx.platformPolicyState.upsert({ where: { id: 1 }, create: { id: 1, ...saved }, update: saved });
    await tx.platformPolicyChange.create({
      data: {
        version,
        requestId: input.requestId,
        actorId: input.actorId,
        kind: next.edit.kind,
        target: next.edit.target,
        before,
        after: next.edit.value as Value,
        reason,
        undoesVersion: next.undoesVersion,
        createdAt: at,
      },
    });
    return { outcome: "saved", version };
  });
}

export function savePolicyChange(input: PolicyChangeRequest): Promise<PolicyOutcome> {
  const edit = toEdit(input.change);
  return commit(
    input,
    async () => ({ edit, undoesVersion: null }),
    (original) => original.undoesVersion === null && original.kind === edit.kind &&
      original.target === edit.target && original.after === edit.value,
  );
}

/** A new change that restores what `version` replaced. Refused once anything newer changed the same thing. */
export function undoPolicyChange(input: PolicyUndoRequest): Promise<PolicyOutcome> {
  return commit(
    input,
    async (tx) => {
      const undone = await tx.platformPolicyChange.findUnique({ where: { version: input.version } });
      if (!undone) return invalid("no_such_change");
      const newer = await tx.platformPolicyChange.findFirst({
        where: { kind: undone.kind, target: undone.target, version: { gt: undone.version } },
        select: { version: true },
      });
      if (newer) return { outcome: "superseded", version: newer.version };
      return { edit: { kind: undone.kind, target: undone.target, value: undone.before }, undoesVersion: undone.version };
    },
    (original) => original.undoesVersion === input.version,
  );
}

/** Null until the first save. */
export async function readPolicy(): Promise<{ version: number; document: PolicyDocument; updatedAt: Date } | null> {
  const state = await prisma.platformPolicyState.findUnique({ where: { id: 1 } });
  if (!state) return null;
  const document = parseDocument(state.document);
  if (!document) throw new Error("The stored platform policy is unreadable");
  return { version: state.version, document, updatedAt: state.updatedAt };
}

/** One server's listed clan that is held, allowed or on the blacklist. */
export type LinkedClanHold = {
  guildId: string;
  clanTag: string;
  name: string | null;
  type: string;
  decision: ClanDecision | "auto";
  /** Null while the blacklist cannot be read. */
  blacklisted: boolean | null;
  /** Null when only the unread blacklist could say. */
  held: boolean | null;
};

const HOLD_ROWS = 500;

/**
 * Linked clans with a hold, a decision or a blacklist entry, at most 500, leaving out the home server (never held).
 * Nothing is held before the first save. Throws when the server clan list cannot be read.
 */
export async function listClanHolds(
  document: PolicyDocument | null,
): Promise<{ blacklistKnown: boolean; truncated: boolean; clans: LinkedClanHold[] }> {
  const [blacklist, home] = await Promise.all([
    Promise.resolve()
      .then(() => prisma.blacklistClan.findMany({ where: { active: true }, select: { clanTag: true } }))
      .then((rows) => new Set(rows.map((row) => row.clanTag)), () => null),
    Promise.resolve()
      .then(() => prisma.platformPolicyGuild.findFirst({ where: { isPrimary: true }, select: { guildId: true } }))
      .catch(() => null),
  ]);
  const decisions = document?.clanDecisions ?? {};
  const wanted = [
    ...(blacklist?.size ? [{ clanTag: { in: [...blacklist] } }] : []),
    ...Object.keys(decisions).flatMap((key) => parseClanDecisionKey(key) ?? []),
  ];
  const rows = wanted.length
    ? await prisma.guildClan.findMany({
        where: { OR: wanted, ...(home ? { guildId: { not: home.guildId } } : {}) },
        select: { guildId: true, clanTag: true, name: true, type: true },
        orderBy: [{ guildId: "asc" }, { clanTag: "asc" }],
        take: HOLD_ROWS + 1,
      })
    : [];
  return {
    blacklistKnown: blacklist !== null,
    truncated: rows.length > HOLD_ROWS,
    clans: rows.slice(0, HOLD_ROWS).map(({ guildId, clanTag, name, type }) => {
      const key = clanDecisionKey(guildId, clanTag);
      const blacklisted = blacklist ? blacklist.has(clanTag) : null;
      return {
        guildId,
        clanTag,
        name,
        type,
        decision: decisions[key] ?? "auto",
        blacklisted,
        held: document ? clanHeld(document, blacklisted, key) : false,
      };
    }),
  };
}

/** What the active runtime last said it applied; null when it has never said. */
export function readPolicyRuntime(): Promise<PlatformPolicyRuntime | null> {
  return prisma.platformPolicyRuntime.findUnique({ where: { id: 1 } });
}

/** Servers the active runtime has recorded: home first, then those Dusk is still in, by name. At most 500. */
export function listPolicyGuilds(): Promise<PlatformPolicyGuild[]> {
  return prisma.platformPolicyGuild.findMany({
    orderBy: [{ isPrimary: "desc" }, { joined: "desc" }, { name: "asc" }, { guildId: "asc" }],
    take: 500,
  });
}

/** Newest first. Pass the last version seen as `before` for the next page; at most 100 rows. */
export function listPolicyChanges({ before, limit = 50 }: { before?: number; limit?: number } = {}): Promise<PlatformPolicyChange[]> {
  return prisma.platformPolicyChange.findMany({
    where: before === undefined ? {} : { version: { lt: before } },
    orderBy: { version: "desc" },
    take: Math.min(Math.max(Math.trunc(limit) || 1, 1), 100),
  });
}
