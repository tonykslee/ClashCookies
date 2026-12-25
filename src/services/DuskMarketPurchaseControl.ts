/**
 * Purpose: a durable, owner-operated hold on new personal +1 purchases. Existing entitlements and their
 * reconciliation are independent of this control; missing or unreadable state is closed for opted-in guilds.
 */
import { Prisma } from "@prisma/client";
import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";

export type DuskMarketPurchaseMode = "open" | "held";
export type DuskMarketPurchaseControl = "uncontrolled" | "closed" | DuskMarketPurchaseMode | "unavailable";
export type DuskMarketPurchaseControlEntry = { mode: DuskMarketPurchaseMode; actor: string; reason: string; at: string };
type ControlReader = Pick<typeof prisma, "botSetting">;
type ControlWriter = Pick<typeof prisma, "$transaction">;

const keyOf = (guildId: string) => `dusk_market_purchase_control:${guildId}`;
const lockKeyOf = (guildId: string) => `dusk-market-purchase:${guildId}`;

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
  if (!isDuskMarketRuntimeControlled(guildId, env)) return "uncontrolled";
  try {
    const row = await db.botSetting.findUnique({ where: { key: keyOf(guildId) } });
    return row ? parse(row.value).mode : "closed";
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

/** Purpose: serialize a new purchase's final gate check with the operator hold through reservation commit. */
export async function assertDuskMarketPurchaseOpenForReservation(
  guildId: string,
  tx: Prisma.TransactionClient,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!isDuskMarketRuntimeControlled(guildId, env)) return;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lockKeyOf(guildId)}, 0))`;
  if (!(await isDuskMarketPurchaseOpen(guildId, tx, env))) throw new DuskMarketPurchaseClosedError();
}

/** Purpose: persist an auditable operator decision for one pre-authorized runtime-control guild. */
export async function setDuskMarketPurchaseControl(
  guildId: string,
  mode: DuskMarketPurchaseMode,
  change: { actor: string; reason: string },
  db: ControlWriter = prisma,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!isDuskMarketRuntimeControlled(guildId, env)) throw new Error("guild is not allowlisted for runtime purchase control");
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
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKeyOf(guildId)}, 0))`;
    await tx.botSetting.upsert({
      where: { key: keyOf(guildId) },
      create: { key: keyOf(guildId), value },
      update: { value },
    });
  });
  dozzleLog.info(`[dusk-market-control] event=${mode} guild=${guildId} actor=${JSON.stringify(entry.actor)} reason=${JSON.stringify(entry.reason)}`);
}
