/**
 * Purpose: the operator's emergency hold on transfers (#2684): offers, acceptance and payout, separately, without a
 * release or restart and independent of `/compo` advice. Accepted swaps stay recorded and keep verifying. A state
 * that cannot be read holds every step.
 */
import { Prisma } from "@prisma/client";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";

export const TRANSFER_HOLD_STEPS = ["offers", "acceptance", "payout"] as const;
export type TransferHoldStep = (typeof TRANSFER_HOLD_STEPS)[number];
export type TransferHold = Record<TransferHoldStep, boolean>;
export type TransferHoldEntry = { actor: string; reason: string; at: string };
export type TransferHoldState = Partial<Record<TransferHoldStep, TransferHoldEntry>>;

const KEY = "dusk_transfer_hold";
const LOCK = "dusk-transfer-hold";

type HoldReader = Pick<typeof prisma, "botSetting">;

function parse(value: string): TransferHoldState {
  const state: unknown = JSON.parse(value);
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("transfer hold is not an object");
  for (const [step, entry] of Object.entries(state)) {
    const valid =
      (TRANSFER_HOLD_STEPS as readonly string[]).includes(step) &&
      !!entry &&
      typeof (entry as TransferHoldEntry).actor === "string" &&
      typeof (entry as TransferHoldEntry).reason === "string" &&
      typeof (entry as TransferHoldEntry).at === "string";
    if (!valid) throw new Error("transfer hold has an unknown entry");
  }
  return state as TransferHoldState;
}

/** Purpose: who set which hold, for the operator. Throws when the stored state cannot be read. */
export async function readTransferHoldState(db: HoldReader = prisma): Promise<TransferHoldState> {
  const row = await db.botSetting.findUnique({ where: { key: KEY } });
  return row ? parse(row.value) : {};
}

/** Purpose: which steps are held right now. Unreadable means held. */
export async function readTransferHold(db: HoldReader = prisma): Promise<TransferHold> {
  try {
    const state = await readTransferHoldState(db);
    return { offers: !!state.offers, acceptance: !!state.acceptance, payout: !!state.payout };
  } catch (error) {
    dozzleLog.error(`[transfer-hold] event=read_failed error=${formatError(error)}`);
    return { offers: true, acceptance: true, payout: true };
  }
}

/** For a writing transaction: once a hold is reported set, no transaction that missed it can still commit. */
export async function readTransferHoldLocked(tx: Prisma.TransactionClient): Promise<TransferHold> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${LOCK}))`;
  return readTransferHold(tx);
}

async function write(step: TransferHoldStep, entry: TransferHoldEntry | null): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
    // An unreadable state is replaced with every other step still held, so a repair never opens anything by itself.
    let state: TransferHoldState;
    try {
      state = await readTransferHoldState(tx);
    } catch {
      const repair = { actor: "system", reason: "stored state was unreadable", at: new Date().toISOString() };
      state = { offers: repair, acceptance: repair, payout: repair };
    }
    if (entry) state[step] = entry;
    else delete state[step];
    const value = JSON.stringify(state);
    await tx.botSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  });
}

type HoldChange = { actor: string; reason: string };

function entryOf(change: HoldChange): TransferHoldEntry {
  const actor = change.actor.trim();
  const reason = change.reason.trim();
  if (!actor || !reason) throw new Error("a transfer hold change needs an actor and a reason");
  return { actor: actor.slice(0, 64), reason: reason.slice(0, 200), at: new Date().toISOString() };
}

export async function setTransferHold(step: TransferHoldStep, change: HoldChange): Promise<void> {
  const entry = entryOf(change);
  await write(step, entry);
  dozzleLog.info(`[transfer-hold] event=set step=${step} actor=${JSON.stringify(entry.actor)} reason=${JSON.stringify(entry.reason)}`);
}

export async function releaseTransferHold(step: TransferHoldStep, change: HoldChange): Promise<void> {
  const entry = entryOf(change);
  await write(step, null);
  dozzleLog.info(`[transfer-hold] event=released step=${step} actor=${JSON.stringify(entry.actor)} reason=${JSON.stringify(entry.reason)}`);
}
