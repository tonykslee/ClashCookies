/**
 * Purpose: a leader's clan pause and account lock on new transfers (#2685), per server. They block new offers,
 * proposals and acceptances only; an accepted swap still verifies and pays. A state that cannot be read blocks all.
 */
import { Prisma } from "@prisma/client";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";

export type TransferControlEntry = { actor: string; reason: string; at: string };
export type TransferControlKind = "clan" | "account";
export type TransferControlState = {
  clans: Record<string, TransferControlEntry>;
  accounts: Record<string, TransferControlEntry>;
};

type ControlReader = Pick<typeof prisma, "botSetting">;

const keyOf = (guildId: string) => `dusk_transfer_controls:${guildId}`;

/** Purpose: what is paused and locked in one server. Throws when the stored state cannot be read. */
export async function listTransferControls(guildId: string, db: ControlReader = prisma): Promise<TransferControlState> {
  const row = await db.botSetting.findUnique({ where: { key: keyOf(guildId) } });
  if (!row) return { clans: {}, accounts: {} };
  const state = JSON.parse(row.value) as TransferControlState;
  const isMap = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
  if (!isMap(state?.clans) || !isMap(state?.accounts)) throw new Error("transfer controls are malformed");
  return state;
}

export type TransferBlocks = {
  clanPaused: (clanTag: string) => boolean;
  accountLocked: (playerTag: string) => boolean;
};

export async function readTransferBlocks(guildId: string, db: ControlReader = prisma): Promise<TransferBlocks> {
  try {
    const state = await listTransferControls(guildId, db);
    return {
      clanPaused: (clanTag) => Object.hasOwn(state.clans, clanTag),
      accountLocked: (playerTag) => Object.hasOwn(state.accounts, playerTag),
    };
  } catch (error) {
    dozzleLog.error(`[transfer-control] event=read_failed guild=${guildId} error=${formatError(error)}`);
    return { clanPaused: () => true, accountLocked: () => true };
  }
}

/** Purpose: set or lift one pause or lock, serialized with every swap state change of the server. */
export async function setTransferControl(input: {
  guildId: string;
  kind: TransferControlKind;
  tag: string;
  on: boolean;
  actorDiscordUserId: string;
  reason: string;
}): Promise<void> {
  const { guildId, kind, tag, on } = input;
  const key = keyOf(guildId);
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`dusk-transfer:${guildId}`}))`;
    const state = await listTransferControls(guildId, tx);
    const map = kind === "clan" ? state.clans : state.accounts;
    if (on) {
      map[tag] = { actor: input.actorDiscordUserId, reason: input.reason.slice(0, 200), at: new Date().toISOString() };
    } else delete map[tag];
    const value = JSON.stringify(state);
    await tx.botSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  });
  dozzleLog.info(
    `[transfer-control] event=${on ? "set" : "lifted"} guild=${guildId} kind=${kind} tag=${tag} actor=${input.actorDiscordUserId} reason=${JSON.stringify(input.reason)}`,
  );
}
