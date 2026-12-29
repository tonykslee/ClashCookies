/**
 * Purpose: hold and resume earning at transaction admission boundaries for the explicitly selected primary guild.
 * The environment allowlist is the deployment authorization; the database row is the default-off runtime state.
 */
import { Prisma } from "@prisma/client";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import { findDuskEarningProgram, isDuskEarningRuntime } from "./DuskEarningPolicy";
import { getDuskGuildEconomyAuthority, getDuskGuildEconomyAuthorityLocked } from "./DuskGuildEconomySettings";

export const DUSK_EARNING_RUNTIME_CONTROL_ENV = "DUSK_EARNING_RUNTIME_CONTROL_GUILDS";
const CONTROL_KEY_PREFIX = "dusk_earning_runtime_control:";
const CONTROL_LOCK_PREFIX = "dusk-earning-runtime-control:";
const AUDIT_LIMIT = 100;

export type DuskEarningControlAction = "activated" | "held" | "resumed";
export type DuskEarningControlAuditEntry = {
  action: DuskEarningControlAction;
  actor: string;
  reason: string;
  at: string;
  effectiveStartsAt: string;
};
export type DuskEarningControlState = {
  version: 1;
  enabled: boolean;
  effectiveStartsAt: string;
  updatedAt: string;
  actor: string;
  reason: string;
  audit: DuskEarningControlAuditEntry[];
};
export type DuskEarningControlStatus = {
  controlled: boolean;
  enabled: boolean;
  reason: "legacy_env" | "missing_state" | "held" | "before_effective_start" | "state_unreadable" | "not_active_production_runtime" | null;
  effectiveStartsAt: string | null;
  auditCount: number;
};

export class DuskEarningControlClosedError extends Error {
  constructor() {
    super("Dusk earning runtime control is held or not yet effective.");
    this.name = "DuskEarningControlClosedError";
  }
}

const keyOf = (guildId: string) => `${CONTROL_KEY_PREFIX}${guildId}`;
const lockOf = (guildId: string) => `${CONTROL_LOCK_PREFIX}${guildId}`;

/** Purpose: runtime control applies only to an explicitly listed primary guild; other guilds keep legacy env behavior. */
export function isDuskEarningRuntimeControlled(guildId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!guildId || env.GUILD_ID !== guildId) return false;
  return String(env[DUSK_EARNING_RUNTIME_CONTROL_ENV] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .includes(guildId);
}

function parseState(value: string): DuskEarningControlState {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("earning control state is not an object");
  const state = parsed as Partial<DuskEarningControlState>;
  if (
    state.version !== 1 ||
    typeof state.enabled !== "boolean" ||
    typeof state.effectiveStartsAt !== "string" || !Number.isFinite(Date.parse(state.effectiveStartsAt)) ||
    typeof state.updatedAt !== "string" || !Number.isFinite(Date.parse(state.updatedAt)) ||
    typeof state.actor !== "string" || !state.actor || typeof state.reason !== "string" || !state.reason ||
    !Array.isArray(state.audit) || state.audit.length > AUDIT_LIMIT
  ) throw new Error("earning control state is malformed");
  for (const entry of state.audit) {
    if (
      !entry || !["activated", "held", "resumed"].includes(entry.action) ||
      typeof entry.actor !== "string" || !entry.actor || typeof entry.reason !== "string" || !entry.reason ||
      typeof entry.at !== "string" || !Number.isFinite(Date.parse(entry.at)) ||
      typeof entry.effectiveStartsAt !== "string" || !Number.isFinite(Date.parse(entry.effectiveStartsAt))
    ) throw new Error("earning control audit is malformed");
  }
  return state as DuskEarningControlState;
}

/** Purpose: read the durable state; a missing row means default-off in controlled mode. */
export async function readDuskEarningControlState(
  guildId: string,
  db: Pick<typeof prisma, "botSetting"> = prisma,
): Promise<DuskEarningControlState | null> {
  const row = await db.botSetting.findUnique({ where: { key: keyOf(guildId) } });
  return row ? parseState(row.value) : null;
}

async function statusFromDb(
  guildId: string,
  env: NodeJS.ProcessEnv,
  at: Date,
  db: Pick<typeof prisma, "botSetting">,
): Promise<DuskEarningControlStatus> {
  const authority = await getDuskGuildEconomyAuthority(guildId, db, env);
  if (authority.source === "unavailable") {
    return { controlled: true, enabled: false, reason: "state_unreadable", effectiveStartsAt: null, auditCount: 0 };
  }
  if (authority.source === "database") {
    if (!isDuskEarningRuntime(env)) {
      return { controlled: true, enabled: false, reason: "not_active_production_runtime", effectiveStartsAt: authority.config.earning.effectiveStartsAt, auditCount: 0 };
    }
    const earning = authority.config.earning;
    if (!earning.enabled || !earning.effectiveStartsAt) {
      return { controlled: true, enabled: false, reason: "held", effectiveStartsAt: earning.effectiveStartsAt, auditCount: 0 };
    }
    let state: DuskEarningControlState | null;
    try {
      state = await readDuskEarningControlState(guildId, db);
    } catch (error) {
      dozzleLog.error(`[dusk-earning-control] event=read_failed guild=${guildId} error=${formatError(error)}`);
      return { controlled: true, enabled: false, reason: "state_unreadable", effectiveStartsAt: null, auditCount: 0 };
    }
    if (state && !state.enabled) return { controlled: true, enabled: false, reason: "held", effectiveStartsAt: state.effectiveStartsAt, auditCount: state.audit.length };
    const effectiveStartsAt = new Date(Math.max(Date.parse(earning.effectiveStartsAt), state ? Date.parse(state.effectiveStartsAt) : 0)).toISOString();
    if (at.getTime() < Date.parse(effectiveStartsAt)) return { controlled: true, enabled: false, reason: "before_effective_start", effectiveStartsAt, auditCount: state?.audit.length ?? 0 };
    return { controlled: true, enabled: true, reason: null, effectiveStartsAt, auditCount: state?.audit.length ?? 0 };
  }
  if (!isDuskEarningRuntimeControlled(guildId, env)) {
    return { controlled: false, enabled: true, reason: "legacy_env", effectiveStartsAt: null, auditCount: 0 };
  }
  const program = findDuskEarningProgram(guildId, env);
  if (!isDuskEarningRuntime(env)) {
    return { controlled: true, enabled: false, reason: "not_active_production_runtime", effectiveStartsAt: null, auditCount: 0 };
  }
  if (!program) return { controlled: true, enabled: false, reason: "missing_state", effectiveStartsAt: null, auditCount: 0 };
  let state: DuskEarningControlState | null;
  try {
    state = await readDuskEarningControlState(guildId, db);
  } catch (error) {
    dozzleLog.error(`[dusk-earning-control] event=read_failed guild=${guildId} error=${formatError(error)}`);
    return { controlled: true, enabled: false, reason: "state_unreadable", effectiveStartsAt: null, auditCount: 0 };
  }
  if (!state) return { controlled: true, enabled: false, reason: "missing_state", effectiveStartsAt: null, auditCount: 0 };
  const configuredStart = program.startsAt.getTime();
  const effectiveStart = Date.parse(state.effectiveStartsAt);
  if (!state.enabled) {
    return { controlled: true, enabled: false, reason: "held", effectiveStartsAt: state.effectiveStartsAt, auditCount: state.audit.length };
  }
  if (effectiveStart < configuredStart || at.getTime() < effectiveStart) {
    return {
      controlled: true,
      enabled: false,
      reason: "before_effective_start",
      effectiveStartsAt: state.effectiveStartsAt,
      auditCount: state.audit.length,
    };
  }
  return { controlled: true, enabled: true, reason: null, effectiveStartsAt: state.effectiveStartsAt, auditCount: state.audit.length };
}

/** Purpose: evaluate the effective gate without caching; malformed or missing controlled state remains closed. */
export async function readDuskEarningControlStatus(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
  at = new Date(),
  db: Pick<typeof prisma, "botSetting"> = prisma,
): Promise<DuskEarningControlStatus> {
  return statusFromDb(guildId, env, at, db);
}

/** Purpose: acquire the shared transaction fence and inspect state in the same transaction as a gated write. */
export async function readDuskEarningControlLocked(
  tx: Prisma.TransactionClient,
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
  at = new Date(),
): Promise<DuskEarningControlStatus> {
  const authority = await getDuskGuildEconomyAuthorityLocked(guildId, tx, env);
  if (authority.source === "legacy" && !isDuskEarningRuntimeControlled(guildId, env)) {
    return { controlled: false, enabled: true, reason: "legacy_env", effectiveStartsAt: null, auditCount: 0 };
  }
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${lockOf(guildId)}))`;
  return statusFromDb(guildId, env, at, tx);
}

/** Purpose: run one evidence-capture write under the per-guild shared hold fence when runtime control is configured. */
export async function withDuskEarningCaptureAdmission<T>(input: {
  guildId: string;
  env?: NodeJS.ProcessEnv;
  at?: Date;
  write: (db: Prisma.TransactionClient, status: DuskEarningControlStatus) => Promise<T>;
}): Promise<{ admitted: boolean; value?: T }> {
  const env = input.env ?? process.env;
  const authority = await getDuskGuildEconomyAuthority(input.guildId, undefined, env);
  if (authority.source === "unavailable") return { admitted: false };
  if (authority.source === "legacy" && !isDuskEarningRuntimeControlled(input.guildId, env)) {
    return {
      admitted: true,
      value: await input.write(prisma as unknown as Prisma.TransactionClient, {
        controlled: false, enabled: true, reason: "legacy_env", effectiveStartsAt: null, auditCount: 0,
      }),
    };
  }
  if (!isDuskEarningRuntime(env)) return { admitted: false };
  return prisma.$transaction(async (tx) => {
    const status = await readDuskEarningControlLocked(tx, input.guildId, env, input.at);
    if (!status.enabled) return { admitted: false };
    return { admitted: true, value: await input.write(tx, status) };
  });
}

/** Purpose: make a confirmed operator transition durable and idempotent under the same fence used by admitted writes. */
export async function changeDuskEarningControl(input: {
  action: "activate" | "hold" | "resume";
  guildId: string;
  actor: string;
  reason: string;
  env?: NodeJS.ProcessEnv;
  at?: Date;
}): Promise<DuskEarningControlStatus> {
  const env = input.env ?? process.env;
  const actor = input.actor.trim().slice(0, 64);
  const reason = input.reason.trim().slice(0, 200);
  if (!actor || !reason) throw new Error("an earning control change needs an operator and reason");
  if (!isDuskEarningRuntime(env)) throw new Error("earning runtime control can change only on the active production runtime");
  const authority = await getDuskGuildEconomyAuthority(input.guildId, undefined, env);
  const program = findDuskEarningProgram(input.guildId, env);
  const configured = authority.source === "database";
  if (authority.source === "unavailable" || (!configured && (!isDuskEarningRuntimeControlled(input.guildId, env) || !program || env.GUILD_ID !== input.guildId))) {
    throw new Error("guild is not pre-authorized for Dusk earning runtime control");
  }
  if (configured && (!authority.config.earning.enabled || !authority.config.earning.effectiveStartsAt)) {
    throw new Error("guild earning must be enabled in the guild setup panel before operator runtime control changes");
  }
  const at = input.at ?? new Date();
  if (!Number.isFinite(at.getTime())) throw new Error("earning control time must be valid");
  const requestedEnabled = input.action !== "hold";
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${"dusk_guild_economy_authority"}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${`dusk_guild_economy:${input.guildId}`}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockOf(input.guildId)}))`;
    let current: DuskEarningControlState | null;
    try {
      current = await readDuskEarningControlState(input.guildId, tx);
    } catch (error) {
      throw new Error(`stored earning control is unreadable; no change made: ${formatError(error)}`);
    }
    if (current?.enabled === requestedEnabled) {
      return statusFromDb(input.guildId, env, at, tx);
    }
    const configuredStart = configured ? Date.parse(authority.config.earning.effectiveStartsAt!) : program!.startsAt.getTime();
    const effectiveStartsAt = requestedEnabled
      ? new Date(Math.max(configuredStart, at.getTime())).toISOString()
      : current?.effectiveStartsAt ?? new Date(configuredStart).toISOString();
    const entry: DuskEarningControlAuditEntry = {
      action: input.action === "activate" ? "activated" : input.action === "hold" ? "held" : "resumed",
      actor,
      reason,
      at: at.toISOString(),
      effectiveStartsAt,
    };
    const state: DuskEarningControlState = {
      version: 1,
      enabled: requestedEnabled,
      effectiveStartsAt,
      updatedAt: at.toISOString(),
      actor,
      reason,
      audit: [...(current?.audit ?? []), entry].slice(-AUDIT_LIMIT),
    };
    await tx.botSetting.upsert({
      where: { key: keyOf(input.guildId) },
      create: { key: keyOf(input.guildId), value: JSON.stringify(state) },
      update: { value: JSON.stringify(state) },
    });
    dozzleLog.info(`[dusk-earning-control] event=${entry.action} guild=${input.guildId} actor=${JSON.stringify(actor)} reason=${JSON.stringify(reason)} effective_start=${effectiveStartsAt}`);
    return statusFromDb(input.guildId, env, at, tx);
  });
}
