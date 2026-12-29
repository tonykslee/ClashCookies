import { createHash } from "node:crypto";

import { isActivePollingMode, resolveRuntimeEnvironment } from "./PollingModeService";
import { getDuskGuildEconomyAuthority, listDuskGuildEconomyConfiguredGuildIds } from "./DuskGuildEconomySettings";

/**
 * Owner-approved earning rates (issue #2606). Changing any value needs a new `version`, because the
 * version is stored on every ledger entry as its rate provenance.
 */
export const DUSK_EARNING_POLICY = {
  version: "earning-v1",
  policyKey: "dusk-earning",
  definition: {
    schemaVersion: 1,
    rates: { fwaWar: 4, proactiveSwap: 8, reactiveSwap: 2, repAction: 2, weeklyQuest: 8 },
    weeklyCaps: { routine: 30, repWork: 20 },
  },
} as const;

export const DUSK_EARNING_GUILDS_ENV = "DUSK_EARNING_GUILDS";
/** Separate, additional gate for the proactive base-swap reward and its evidence capture. */
export const DUSK_PROACTIVE_SWAP_GUILDS_ENV = "DUSK_PROACTIVE_SWAP_GUILDS";

/** A war is credited only once this old, so its evaluation and the rest of its sync can land. */
export const DUSK_EARNING_SETTLE_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
export const DUSK_EARNING_WEEK_MS = 7 * DAY_MS;

export type DuskEarningBucket = "routine" | "repWork";

export type DuskEarningProgram = {
  guildId: string;
  /** Activity before this instant is never credited, so enabling cannot create back-pay. */
  startsAt: Date;
};

/** Purpose: parse `guildId=ISO-start[,…]`; an entry without a valid explicit start stays disabled. */
export function resolveDuskEarningPrograms(
  env: NodeJS.ProcessEnv = process.env,
  variable: string = DUSK_EARNING_GUILDS_ENV,
): DuskEarningProgram[] {
  const programs = new Map<string, DuskEarningProgram>();
  for (const item of String(env[variable] ?? "").split(",")) {
    const [guildId, startText, ...rest] = item.split("=").map((part) => part.trim());
    if (!guildId || !startText || rest.length > 0) continue;
    // A zone is required: a bare date-time would move the back-pay boundary with the host's timezone.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(startText)) continue;
    const startsAt = new Date(startText);
    if (!Number.isFinite(startsAt.getTime())) continue;
    programs.set(guildId, { guildId, startsAt });
  }
  return [...programs.values()];
}

export function findDuskEarningProgram(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): DuskEarningProgram | null {
  return resolveDuskEarningPrograms(env).find((program) => program.guildId === guildId) ?? null;
}

/** Purpose: the guild's proactive-swap gate, which does nothing unless earning is also enabled. */
export function findDuskProactiveSwapGate(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): DuskEarningProgram | null {
  return (
    resolveDuskEarningPrograms(env, DUSK_PROACTIVE_SWAP_GUILDS_ENV).find((gate) => gate.guildId === guildId) ?? null
  );
}

export async function findEffectiveDuskEarningProgram(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskEarningProgram | null> {
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source === "unavailable") return null;
  if (authority.source === "database") {
    const earning = authority.config.earning;
    if (!earning.enabled || !earning.effectiveStartsAt) return null;
    return { guildId, startsAt: new Date(earning.effectiveStartsAt) };
  }
  return findDuskEarningProgram(guildId, env);
}

export async function findEffectiveDuskProactiveSwapGate(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskEarningProgram | null> {
  const authority = await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority.source === "unavailable") return null;
  if (authority.source === "database") {
    const { earning, proactiveSwap } = authority.config;
    if (!earning.enabled || !earning.effectiveStartsAt || !proactiveSwap.enabled || !proactiveSwap.effectiveStartsAt) return null;
    return { guildId, startsAt: new Date(Math.max(Date.parse(earning.effectiveStartsAt), Date.parse(proactiveSwap.effectiveStartsAt))) };
  }
  return findDuskProactiveSwapGate(guildId, env);
}

export async function listEffectiveDuskEarningPrograms(env: NodeJS.ProcessEnv = process.env): Promise<DuskEarningProgram[]> {
  let configuredGuildIds: string[];
  try {
    configuredGuildIds = await listDuskGuildEconomyConfiguredGuildIds();
  } catch {
    // A database outage is fail-closed. Do not break process startup or fall back to legacy guild enables.
    return [];
  }
  const guildIds = new Set([
    ...resolveDuskEarningPrograms(env).map((program) => program.guildId),
    ...configuredGuildIds,
  ]);
  const programs = await Promise.all([...guildIds].map((guildId) => findEffectiveDuskEarningProgram(guildId, env)));
  return programs.filter((program): program is DuskEarningProgram => program !== null);
}

/** Purpose: only active production credits value or captures the evidence for it. */
export function isDuskEarningRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return isActivePollingMode(env) && resolveRuntimeEnvironment(env) === "prod";
}

/** Purpose: Monday 00:00 UTC of the week that owns an activity, its cap and its quest. */
export function duskEarningWeekStart(at: Date): Date {
  const day = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  return new Date(day - ((at.getUTCDay() + 6) % 7) * DAY_MS);
}

/** Purpose: idempotency-key prefix that groups one week's earnings for one cap. */
export function duskEarningBucketPrefix(bucket: DuskEarningBucket, weekStart: Date): string {
  return `dusk-earn:${bucket}:${weekStart.toISOString().slice(0, 10)}:`;
}

/** Purpose: stable opaque key part, so ledger source ids never carry Discord ids or player tags. */
export function duskEarningDigest(...parts: string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}
