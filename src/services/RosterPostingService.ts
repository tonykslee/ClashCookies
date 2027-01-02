import type { Client } from "discord.js";
import { randomUUID } from "node:crypto";
import { findOwnMessage, findOwnMessages } from "../helper/discordOwnMessages";
import { formatError } from "../helper/formatError";
import { packDiscordEmbeds } from "../helper/discordMessagePacker";
import { reconcilePersistentDiscordMessagePages, withPersistentDiscordMessageLock } from "./DiscordPersistentMessagePages";
import { CoCService } from "./CoCService";
import { refreshSeasonIndexForRoster } from "./CwlSeasonIndex";
import { syncRosterRoleAssignments } from "./RosterRoleSyncService";
import { buildRosterPostActionButtonCustomId, rosterService } from "./RosterService";

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;
const ROSTER_POST_NONCE_PREFIX = "_ccr";

function rosterPostNonce(operationId: string, pageIndex: number): string {
  return `${ROSTER_POST_NONCE_PREFIX}${operationId}-${String(pageIndex).padStart(4, "0")}`;
}

function parseRosterPostNonce(value: unknown): { root: string; pageIndex: number } | null {
  const match = String(value ?? "").match(/^(_ccr[0-9a-f]{16}-)(\d{4})$/);
  return match ? { root: match[1]!, pageIndex: Number(match[2]) } : null;
}

export type RosterPostingInput = {
  client: Client;
  rosterId: string;
  /** Where a new message is sent. An already recorded message stays where it is. */
  channel: unknown;
  postedByDiscordUserId: string;
  cocService?: CoCService | null;
  discordDisplayNamesByUserId?: Map<string, string | null>;
};

export type RosterPostingResult = {
  outcome: "posted" | "refreshed" | "no_payload" | "no_channel" | "failed";
  postedMessageUrl: string | null;
};

export type RosterPublishResult = {
  outcome:
    | "posted"
    | "adopted"
    | "already_posted"
    | "roster_not_found"
    | "no_payload"
    | "no_channel"
    | "history_unavailable"
    | "not_identifiable"
    | "failed";
  postedMessageUrl: string | null;
};

type RosterView = NonNullable<Awaited<ReturnType<typeof rosterService.getRosterView>>>;
type SignupPayload = NonNullable<Awaited<ReturnType<typeof rosterService.buildRosterSignupPayload>>>;

/** Purpose: assign the roster role to signed-up members (add only); failures never fail the caller. */
export async function syncRosterRolesForRoster(client: Client, rosterId: string): Promise<void> {
  await syncRosterRoleAssignments(client, rosterId).catch((error) => {
    console.error(`[roster] role_sync_failed rosterId=${rosterId} error=${formatError(error)}`);
  });
}

function buildPayload(input: RosterPostingInput): Promise<SignupPayload | null> {
  return rosterService.buildRosterSignupPayload(input.rosterId, input.cocService ?? null, {
    discordDisplayNamesByUserId: input.discordDisplayNamesByUserId,
    emojiClient: input.client,
  });
}

function canSend(channel: unknown): channel is { send: (payload: unknown) => Promise<any> } {
  const candidate = channel as { isTextBased?: () => boolean } | null | undefined;
  return Boolean(candidate?.isTextBased?.() && "send" in (candidate as object));
}

async function recordPost(input: RosterPostingInput, message: any, continuationMessageIds: string[] = [], postedAt?: Date): Promise<void> {
  await rosterService.recordRosterPostedMessage({
    rosterId: input.rosterId,
    channelId: message.channelId,
    messageId: message.id,
    continuationMessageIds,
    messageUrl: message.url,
    postedByDiscordUserId: input.postedByDiscordUserId,
    postedAt,
  });
  await syncRosterRolesForRoster(input.client, input.rosterId);
}

async function sendAndRecord(
  input: RosterPostingInput,
  channel: { send: (payload: unknown) => Promise<any> },
  payload: SignupPayload,
): Promise<any | null> {
  const packed = packDiscordEmbeds(payload.embeds ?? [payload.embed]);
  if (!packed.ok) {
    console.error(`[roster] post_payload_overflow reason=${packed.reason}`);
    return null;
  }
  const sent: any[] = [];
  const operationId = randomUUID().replace(/-/g, "").slice(0, 16);
  for (let index = 0; index < packed.messages.length; index += 1) {
    const page = packed.messages[index]!;
    const message = await channel.send({
      ...(page.content ? { content: page.content } : {}),
      embeds: page.embeds,
      ...(index === 0 ? { components: payload.components } : {}),
      allowedMentions: { parse: [] },
      nonce: rosterPostNonce(operationId, index),
      enforceNonce: true,
    }).catch((err) => {
      console.error(`[roster] post_failed error=${formatError(err)}`);
      return null;
    });
    if (!message) {
      await Promise.all(sent.map((posted) => posted.delete?.().catch(() => undefined)));
      return null;
    }
    sent.push(message);
  }
  const primary = sent[0];
  if (primary) {
    try {
      await recordPost(input, primary, sent.slice(1).map((posted) => String(posted.id)));
    } catch (err) {
      // Keep the nonce-marked set intact so a retry can adopt it even when the database
      // write failed ambiguously. Deleting only some pages could leave unowned continuations.
      console.error(`[roster] event=post_record_failed_recoverable error=${formatError(err)}`);
      return null;
    }
  }
  return primary ?? null;
}

/**
 * Purpose: `/roster post`. Refreshes the recorded post when possible, otherwise sends a new message
 * to the given channel.
 */
export async function postRosterSignupMessage(
  input: RosterPostingInput & { refreshExistingPost: () => Promise<boolean | "primary_missing"> },
): Promise<RosterPostingResult> {
  const rosterView = await rosterService.getRosterView(input.rosterId);
  if (!rosterView) {
    return { outcome: "failed", postedMessageUrl: null };
  }
  const postedMessageUrl = rosterView.roster.postedMessageUrl ?? null;

  const payload = await buildPayload(input);
  if (!payload) {
    return { outcome: "no_payload", postedMessageUrl };
  }
  const replacingMissingPrimary = Boolean(rosterView.roster.postedChannelId && rosterView.roster.postedMessageId);
  if (replacingMissingPrimary) {
    const refreshOutcome = await input.refreshExistingPost();
    if (refreshOutcome === true) {
      return { outcome: "refreshed", postedMessageUrl };
    }
    if (refreshOutcome !== "primary_missing") {
      // An existing persisted post may have hit a transient Discord/DB failure. Do not create
      // another primary and orphan its continuations unless the caller can prove it is gone.
      return { outcome: "failed", postedMessageUrl };
    }
  }
  if (!canSend(input.channel)) {
    return { outcome: "no_channel", postedMessageUrl };
  }

  const message = await withPersistentDiscordMessageLock(`roster:${input.rosterId}`, async () => {
    const latest = await rosterService.getRosterView(input.rosterId);
    if (!latest) return null;
    if (replacingMissingPrimary) {
      if (latest.roster.postedChannelId !== rosterView.roster.postedChannelId ||
        latest.roster.postedMessageId !== rosterView.roster.postedMessageId) return null;
      if (!(await removeTrackedContinuations(input.client, latest.roster))) return null;
    } else if (latest.roster.postedChannelId && latest.roster.postedMessageId) {
      return null;
    }
    return sendAndRecord(input, input.channel as { send: (payload: unknown) => Promise<any> }, payload);
  });
  // A new message has a new link.
  if (message) void refreshSeasonIndexForRoster(input.client, rosterView.roster);
  return message
    ? { outcome: "posted", postedMessageUrl: message.url }
    : { outcome: "failed", postedMessageUrl };
}

/** UNKNOWN means Discord could not be asked, so nothing may be sent. */
async function checkRecordedPost(
  client: Client,
  roster: RosterView["roster"],
  expectedContinuationCount: number,
): Promise<"PRESENT" | "INCOMPLETE" | "GONE" | "UNKNOWN"> {
  let channel: any;
  try {
    channel = (await client.channels.fetch(roster.postedChannelId!)) as any;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === UNKNOWN_MESSAGE || code === UNKNOWN_CHANNEL ? "GONE" : "UNKNOWN";
  }
  if (!channel?.messages) return "UNKNOWN";
  try {
    await channel.messages.fetch({ messageId: roster.postedMessageId!, force: true });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === UNKNOWN_MESSAGE || code === UNKNOWN_CHANNEL ? "GONE" : "UNKNOWN";
  }
  const continuationIds = roster.postedContinuationMessageIds ?? [];
  if (continuationIds.length !== expectedContinuationCount) return "INCOMPLETE";
  try {
    for (const id of continuationIds) await channel.messages.fetch(id);
    return "PRESENT";
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === UNKNOWN_MESSAGE || code === UNKNOWN_CHANNEL ? "INCOMPLETE" : "UNKNOWN";
  }
}

function customIdsOf(components: readonly any[]): string[] {
  return components.flatMap((row) =>
    (row?.components ?? []).map((item: any) => String(item?.customId ?? item?.data?.custom_id ?? "")),
  );
}

function rosterButtonIds(rosterId: string): Set<string> {
  return new Set(
    (["refresh", "signup", "optout", "settings"] as const).map((action) =>
      buildRosterPostActionButtonCustomId(action, rosterId),
    ),
  );
}

/** Purpose: the roster's signup message if the bot sent one, recorded or not. */
function findUnrecordedPost(
  client: Client,
  channel: any,
  roster: RosterView["roster"],
): Promise<any | null | "UNKNOWN"> {
  const ids = rosterButtonIds(roster.id);
  return findOwnMessage(client, channel, roster.createdAt, (message) =>
    customIdsOf(message.components ?? []).some((id) => ids.has(id)),
  );
}

/** Purpose: remove only tracked continuation messages before replacing an explicitly missing primary. */
async function removeTrackedContinuations(client: Client, roster: RosterView["roster"]): Promise<boolean> {
  if (!roster.postedChannelId || (roster.postedContinuationMessageIds ?? []).length === 0) return true;
  let channel: any;
  try {
    channel = await client.channels.fetch(roster.postedChannelId);
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === UNKNOWN_CHANNEL;
  }
  if (!channel?.messages) return false;
  for (const id of roster.postedContinuationMessageIds ?? []) {
    let continuation: any;
    try {
      continuation = await channel.messages.fetch(id);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === UNKNOWN_MESSAGE || code === UNKNOWN_CHANNEL) continue;
      return false;
    }
    try {
      await continuation.delete();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== UNKNOWN_MESSAGE && code !== UNKNOWN_CHANNEL) return false;
    }
  }
  return true;
}

/** Purpose: recover only a contiguous bot-owned page set carrying one unique operation nonce. */
async function recoverMarkedContinuationIds(input: {
  client: Client;
  channel: any;
  roster: RosterView["roster"];
  primary: any;
}): Promise<{ root: string; continuationIds: string[] } | "UNKNOWN"> {
  const primaryMarker = parseRosterPostNonce(input.primary.nonce);
  if (!primaryMarker || primaryMarker.pageIndex !== 0) return "UNKNOWN";
  const owned = await findOwnMessages(input.client, input.channel, input.roster.createdAt, (message) =>
    parseRosterPostNonce(message.nonce)?.root === primaryMarker.root,
  );
  if (owned === "UNKNOWN") return "UNKNOWN";
  const byIndex = new Map<number, any>();
  for (const message of owned) {
    const marker = parseRosterPostNonce(message.nonce);
    if (!marker || marker.root !== primaryMarker.root || byIndex.has(marker.pageIndex)) return "UNKNOWN";
    byIndex.set(marker.pageIndex, message);
  }
  if (byIndex.get(0)?.id !== input.primary.id) return "UNKNOWN";
  const indexes = [...byIndex.keys()].sort((left, right) => left - right);
  if (indexes.some((index, position) => index !== position)) return "UNKNOWN";
  return {
    root: primaryMarker.root,
    continuationIds: indexes.slice(1).map((index) => String(byIndex.get(index)!.id)),
  };
}

/** Purpose: finish/reconcile a marked post interrupted before its first complete ownership write. */
async function reconcileMarkedUnrecordedPost(input: {
  posting: RosterPostingInput;
  channel: any;
  roster: RosterView["roster"];
  primary: any;
  payload: SignupPayload;
  packed: Extract<ReturnType<typeof packDiscordEmbeds>, { ok: true }>;
  root: string;
  continuationIds: string[];
}): Promise<boolean> {
  let nextPageIndex = input.continuationIds.length + 1;
  const pages = input.packed.messages.map((page, index) => ({
    ...page,
    ...(index === 0 ? { components: input.payload.components } : { components: [] }),
    allowedMentions: { parse: [] as [] },
  }));
  const operationId = input.root.slice(ROSTER_POST_NONCE_PREFIX.length, -1);
  const result = await reconcilePersistentDiscordMessagePages({
    primaryId: input.primary.id,
    continuationIds: input.continuationIds,
    pages,
    fetch: (id) => input.channel.messages.fetch(id),
    edit: async (message, page) => { await message.edit(page); },
    send: async (page) => input.channel.send({
      ...page,
      nonce: rosterPostNonce(operationId, nextPageIndex++),
      enforceNonce: true,
    }),
    remove: async (message) => { await message.delete(); },
    persistContinuationIds: (continuationMessageIds) => rosterService.recordRosterPostedMessage({
      rosterId: input.posting.rosterId,
      channelId: input.primary.channelId,
      messageId: input.primary.id,
      continuationMessageIds,
      messageUrl: input.primary.url,
      postedByDiscordUserId: input.posting.postedByDiscordUserId,
      postedAt: input.primary.createdAt,
    }),
  });
  if (!result.ok) return false;
  await recordPost(input.posting, input.primary, result.continuationIds, input.primary.createdAt);
  return true;
}

/** Purpose: repair only a nonce-owned recorded post whose durable continuation list is incomplete. */
async function repairRecordedMarkedPost(input: {
  posting: RosterPostingInput;
  roster: RosterView["roster"];
  payload: SignupPayload;
  packed: Extract<ReturnType<typeof packDiscordEmbeds>, { ok: true }>;
}): Promise<boolean> {
  try {
    const channel = await input.posting.client.channels.fetch(input.roster.postedChannelId!) as any;
    const primary = await channel.messages.fetch({ messageId: input.roster.postedMessageId!, force: true });
    const marked = await recoverMarkedContinuationIds({
      client: input.posting.client,
      channel,
      roster: input.roster,
      primary,
    });
    if (marked === "UNKNOWN") return false;
    return await reconcileMarkedUnrecordedPost({
      posting: input.posting,
      channel,
      roster: input.roster,
      primary,
      payload: input.payload,
      packed: input.packed,
      root: marked.root,
      continuationIds: marked.continuationIds,
    });
  } catch {
    return false;
  }
}

/** Purpose: false only when the channel is gone or its history shows no signup message for the roster. */
export async function mayHoldRosterPost(client: Client, channelId: string, rosterId: string): Promise<boolean> {
  const rosterView = await rosterService.getRosterView(rosterId);
  if (!rosterView) return true;
  try {
    const channel = await client.channels.fetch(channelId);
    return (await findUnrecordedPost(client, channel, rosterView.roster)) !== null;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code !== UNKNOWN_CHANNEL;
  }
}

/**
 * Purpose: post one roster's signup message so that repeating the call never posts it twice,
 * including after a crash between sending and recording. Callers must not run it concurrently for
 * the same roster.
 */
export async function publishRosterSignupMessage(input: RosterPostingInput): Promise<RosterPublishResult> {
  return withPersistentDiscordMessageLock(`roster:${input.rosterId}`, () => publishRosterSignupMessageUnlocked(input));
}

/** Purpose: perform duplicate detection and posting while the per-roster operation lock is held. */
async function publishRosterSignupMessageUnlocked(input: RosterPostingInput): Promise<RosterPublishResult> {
  const rosterView = await rosterService.getRosterView(input.rosterId);
  if (!rosterView) {
    return { outcome: "roster_not_found", postedMessageUrl: null };
  }
  const { roster } = rosterView;
  const postedMessageUrl = roster.postedMessageUrl ?? null;

  const payload = await buildPayload(input);
  if (!payload) return { outcome: "no_payload", postedMessageUrl };
  const packed = packDiscordEmbeds(payload.embeds ?? [payload.embed]);
  if (!packed.ok) return { outcome: "no_payload", postedMessageUrl };

  if (roster.postedChannelId && roster.postedMessageId) {
    const recorded = await checkRecordedPost(input.client, roster, packed.messages.length - 1);
    if (recorded === "UNKNOWN") {
      return { outcome: "history_unavailable", postedMessageUrl };
    }
    if (recorded === "PRESENT") {
      await syncRosterRolesForRoster(input.client, roster.id);
      return { outcome: "already_posted", postedMessageUrl };
    }
    if (recorded === "INCOMPLETE") {
      const repaired = await repairRecordedMarkedPost({ posting: input, roster, payload, packed });
      if (!repaired) return { outcome: "history_unavailable", postedMessageUrl };
      await syncRosterRolesForRoster(input.client, roster.id);
      return { outcome: "already_posted", postedMessageUrl };
    }
    if (!(await removeTrackedContinuations(input.client, roster))) {
      return { outcome: "history_unavailable", postedMessageUrl };
    }
  }

  const channel = input.channel;
  if (!canSend(channel)) {
    return { outcome: "no_channel", postedMessageUrl };
  }
  const ids = rosterButtonIds(roster.id);
  if (!customIdsOf(payload.components as any[]).some((id) => ids.has(id))) {
    return { outcome: "not_identifiable", postedMessageUrl };
  }

  const existing = await findUnrecordedPost(input.client, channel, roster);
  if (existing === "UNKNOWN") {
    return { outcome: "history_unavailable", postedMessageUrl };
  }
  if (existing) {
    const marked = await recoverMarkedContinuationIds({
      client: input.client,
      channel,
      roster,
      primary: existing,
    });
    if (marked === "UNKNOWN") return { outcome: "history_unavailable", postedMessageUrl };
    const reconciled = await reconcileMarkedUnrecordedPost({
      posting: input,
      channel,
      roster,
      primary: existing,
      payload,
      packed,
      root: marked.root,
      continuationIds: marked.continuationIds,
    }).catch(() => false);
    if (!reconciled) return { outcome: "history_unavailable", postedMessageUrl };
    return { outcome: "adopted", postedMessageUrl: existing.url };
  }

  const message = await sendAndRecord(input, channel, payload);
  return message
    ? { outcome: "posted", postedMessageUrl: message.url }
    : { outcome: "failed", postedMessageUrl };
}
