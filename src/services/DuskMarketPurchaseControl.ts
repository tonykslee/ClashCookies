/**
 * Purpose: a durable, owner-operated hold on new personal +1 purchases. Existing entitlements and their
 * reconciliation are independent of this control; missing or unreadable state is closed for opted-in guilds.
 */
import type { Prisma } from "@prisma/client";
import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { getDuskGuildEconomyAuthority } from "./DuskGuildEconomySettings";

export type DuskMarketPurchaseMode = "open" | "held";
export type DuskMarketPurchaseControl = "uncontrolled" | "closed" | DuskMarketPurchaseMode | "unavailable";
export type DuskMarketPurchaseControlEntry = { mode: DuskMarketPurchaseMode; actor: string; reason: string; at: string };
type ControlReader = Pick<typeof prisma, "botSetting">;
type ControlWriter = Pick<typeof prisma, "$transaction">;

const keyOf = (guildId: string) => `dusk_market_purchase_control:${guildId}`;

/** Purpose: identify a closed transactional purchase gate without masking unrelated ledger failures. */
export class DuskMarketPurchaseClosedError extends Error {
  constructor() {
    super("Dusk Market purchases are held for this guild.");
    this.name = "DuskMarketPurchaseClosedError";
  }
}

/** Purpose: only guilds explicitly listed for runtime control take the new durable state gate. */
export function isDuskMarketRuntimeControlled(guildId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS ?? "").split(",").some((id) => id.trim() === guildId);
}

function parse(value: string): DuskMarketPurchaseControlEntry {
  const entry: unknown = JSON.parse(value);
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("purchase control is malformed");
  const candidate = entry as Partial<DuskMarketPurchaseControlEntry>;
  if (
    (candidate.mode !== "open" && candidate.mode !== "held") ||
    typeof candidate.actor !== "string" || !candidate.actor.trim() ||
    typeof candidate.reason !== "string" || !candidate.reason.trim() ||
    typeof candidate.at !== "string" || !candidate.at.trim()
  ) throw new Error("purchase control is malformed");
  return candidate as DuskMarketPurchaseControlEntry;
}

/** Purpose: resolve the durable mode while preserving legacy env-only behavior for other guilds. */
export async function getDuskMarketPurchaseControl(
  guildId: string,
  db: ControlReader = prisma,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskMarketPurchaseControl> {
  const envControlled = isDuskMarketRuntimeControlled(guildId, env);
  const authority = envControlled ? null : await getDuskGuildEconomyAuthority(guildId, db, env);
  if (authority?.source === "unavailable") return "unavailable";
  if (!envControlled && authority?.source !== "database") return "uncontrolled";
  try {
    const row = await db.botSetting.findUnique({ where: { key: keyOf(guildId) } });
    return row ? parse(row.value).mode : envControlled ? "closed" : "uncontrolled";
  } catch (error) {
    dozzleLog.error(`[dusk-market-control] event=read_failed guild=${guildId} error=${formatError(error)}`);
    return "unavailable";
  }
}

/** Purpose: report whether this guild may start a new purchase under its durable control. */
export async function isDuskMarketPurchaseOpen(
  guildId: string,
  db: ControlReader = prisma,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const state = await getDuskMarketPurchaseControl(guildId, db, env);
  return state === "uncontrolled" || state === "open";
}

/** Purpose: take a shared state-row lock and check mode through reservation commit. */
export async function assertDuskMarketPurchaseOpenForReservation(
  guildId: string,
  tx: Prisma.TransactionClient,
  env: NodeJS.ProcessEnv = process.env,
  databaseConfigured = false,
): Promise<void> {
  const envControlled = isDuskMarketRuntimeControlled(guildId, env);
  if (!envControlled && !databaseConfigured) return;
  try {
    const rows = await tx.$queryRaw<Array<{ value: string }>>`
      SELECT "value" FROM "BotSetting" WHERE "key" = ${keyOf(guildId)} FOR SHARE
    `;
    if (rows.length === 0 && databaseConfigured && !envControlled) return;
    if (rows.length !== 1 || parse(rows[0]!.value).mode !== "open") throw new DuskMarketPurchaseClosedError();
  } catch (error) {
    if (error instanceof DuskMarketPurchaseClosedError) throw error;
    dozzleLog.error(`[dusk-market-control] event=reservation_gate_read_failed guild=${guildId} error=${formatError(error)}`);
    throw new DuskMarketPurchaseClosedError();
  }
}

/** Purpose: persist an auditable operator decision for one pre-authorized runtime-control guild. */
export async function setDuskMarketPurchaseControl(
  guildId: string,
  mode: DuskMarketPurchaseMode,
  change: { actor: string; reason: string },
  db: ControlWriter = prisma,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const envControlled = isDuskMarketRuntimeControlled(guildId, env);
  const authority = envControlled ? null : await getDuskGuildEconomyAuthority(guildId, undefined, env);
  if (authority?.source === "unavailable" || (!envControlled && authority?.source !== "database")) {
    throw new Error("guild is not available for runtime purchase control");
  }
  const actor = change.actor.trim();
  const reason = change.reason.trim();
  if (!actor || !reason) throw new Error("an actor and reason are required");
  const entry: DuskMarketPurchaseControlEntry = {
    mode,
    actor: actor.slice(0, 64),
    reason: reason.slice(0, 200),
    at: new Date().toISOString(),
  };
  const value = JSON.stringify(entry);
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${"dusk_guild_economy_authority"}))`;
    await tx.botSetting.upsert({
      where: { key: keyOf(guildId) },
      create: { key: keyOf(guildId), value },
      update: { value },
    });
  });
  dozzleLog.info(`[dusk-market-control] event=${mode} guild=${guildId} actor=${JSON.stringify(entry.actor)} reason=${JSON.stringify(entry.reason)}`);
}
