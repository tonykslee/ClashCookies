import type { Client, Message, TextBasedChannel } from "discord.js";
import { findOwnMessages } from "../helper/discordOwnMessages";
import { formatError } from "../helper/formatError";
import {
  createRosterMessageOperationId,
  findRosterOperationPages,
  orderRosterOperationPages,
  packRosterMessagePages,
  rosterPageMarkersFromMessage,
} from "../helper/rosterMessageMarker";
import { reconcilePersistentDiscordMessagePages, withPersistentDiscordMessageLock } from "./DiscordPersistentMessagePages";
import { CoCService } from "./CoCService";
import { refreshSeasonIndexForRoster } from "./CwlSeasonIndex";
import { syncRosterRoleAssignments } from "./RosterRoleSyncService";
import { buildRosterPostActionButtonCustomId, rosterService } from "./RosterService";

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;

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

async function fetchExactMessage(channel: TextBasedChannel, messageId: string): Promise<Message> {
  return channel.messages.fetch({ message: messageId, force: true });
}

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
  const operationId = createRosterMessageOperationId();
  const packed = packRosterMessagePages(payload.embeds ?? [payload.embed], input.rosterId, operationId);
  if (!packed.ok) {
    console.error("[roster] post_payload_overflow reason=marker_budget");
    return null;
  }
  const sent: any[] = [];
  for (let index = 0; index < packed.pages.length; index += 1) {
    const page = packed.pages[index]!;
    const message = await channel.send({
      ...(page.content ? { content: page.content } : {}),
      embeds: page.embeds,
      ...(index === 0 ? { components: payload.components } : {}),
      allowedMentions: { parse: [] },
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
      // Keep the footer-marked set intact so a retry can adopt it even when the database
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
  const publishAndMap = async (primaryMissingRetry = false): Promise<RosterPostingResult> => {
    // A person asked for this post. A channel too busy to search must not stop it from being sent.
    const result = await publishRosterSignupMessage(input, { sendWhenChannelTooBusy: true });
    if (result.outcome === "already_posted") {
      const refreshed = await input.refreshExistingPost();
      if (refreshed === true) return { outcome: "refreshed", postedMessageUrl: result.postedMessageUrl };
      if (refreshed === "primary_missing") {
        if (primaryMissingRetry) return { outcome: "failed", postedMessageUrl: result.postedMessageUrl };
        return publishAndMap(true);
      }
      return { outcome: "failed", postedMessageUrl: result.postedMessageUrl };
    }
    if (result.outcome === "posted" || result.outcome === "adopted") {
      const current = await rosterService.getRosterView(input.rosterId);
      if (current) void refreshSeasonIndexForRoster(input.client, current.roster);
      return {
        outcome: result.outcome === "posted" ? "posted" : "refreshed",
        postedMessageUrl: result.postedMessageUrl,
      };
    }
    return {
      outcome: result.outcome === "no_channel" || result.outcome === "no_payload" ? result.outcome : "failed",
      postedMessageUrl: result.postedMessageUrl,
    };
  };
  return publishAndMap();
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
    await fetchExactMessage(channel as TextBasedChannel, roster.postedMessageId!);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === UNKNOWN_MESSAGE || code === UNKNOWN_CHANNEL ? "GONE" : "UNKNOWN";
  }
  const continuationIds = roster.postedContinuationMessageIds ?? [];
  if (continuationIds.length !== expectedContinuationCount) return "INCOMPLETE";
  try {
    for (const id of continuationIds) await fetchExactMessage(channel as TextBasedChannel, id);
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
async function findUnrecordedPost(
  client: Client,
  channel: any,
  roster: RosterView["roster"],
): Promise<any | null | "UNKNOWN" | "TOO_BUSY"> {
  const ids = rosterButtonIds(roster.id);
  const candidates = await findOwnMessages(client, channel, roster.createdAt, (message) =>
    customIdsOf(message.components ?? []).some((id) => ids.has(id)) ||
    rosterPageMarkersFromMessage(message).some((marker) => marker.rosterId === roster.id),
  { keepPartial: true });
  if (candidates === "UNKNOWN" || candidates === "TOO_BUSY") return candidates;
  const roots = candidates.filter((message) =>
    customIdsOf(message.components ?? []).some((id) => ids.has(id)) ||
    rosterPageMarkersFromMessage(message).some((marker) => marker.rosterId === roster.id && marker.pageIndex === 0),
  );
  if (roots.length === 1) return roots[0]!;
  if (roots.length === 0 && candidates.length === 0) return null;
  // Later pages alone, in a search cut short, say nothing about whether their first page survives.
  return roots.length === 0 && candidates.truncated ? "TOO_BUSY" : "UNKNOWN";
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
      continuation = await fetchExactMessage(channel as TextBasedChannel, id);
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

/** Purpose: clear only footer-marked continuation pages whose primary is confirmed absent. */
async function removeOrphanedMarkedContinuations(
  client: Client,
  channel: any,
  roster: RosterView["roster"],
): Promise<boolean> {
  const owned = await findOwnMessages(client, channel, roster.createdAt, (message) =>
    rosterPageMarkersFromMessage(message).some((marker) => marker.rosterId === roster.id),
  );
  // Best effort: the recorded continuations are already gone, and a busy channel must not block reposting.
  if (owned === "TOO_BUSY") return true;
  if (owned === "UNKNOWN") return false;
  const byOperation = new Map<string, Array<{ message: any; pageIndex: number }>>();
  for (const message of owned) {
    const markers = rosterPageMarkersFromMessage(message);
    if (markers.length !== 1 || markers[0]?.rosterId !== roster.id) return false;
    const marker = markers[0]!;
    const pages = byOperation.get(marker.operationId) ?? [];
    pages.push({ message, pageIndex: marker.pageIndex });
    byOperation.set(marker.operationId, pages);
  }
  for (const pages of byOperation.values()) {
    if (pages.some((page) => page.pageIndex === 0)) continue;
    for (const page of pages) {
      try {
        await page.message.delete();
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code !== UNKNOWN_MESSAGE && code !== UNKNOWN_CHANNEL) return false;
      }
    }
  }
  return true;
}

/** Purpose: resolve the old recorded channel before cleaning marked continuations of a missing primary. */
async function cleanMissingRecordedPostContinuations(client: Client, roster: RosterView["roster"]): Promise<boolean> {
  if (!(await removeTrackedContinuations(client, roster))) return false;
  if (!roster.postedChannelId) return true;
  let channel: any;
  try {
    channel = await client.channels.fetch(roster.postedChannelId);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === UNKNOWN_CHANNEL || code === UNKNOWN_MESSAGE;
  }
  return await removeOrphanedMarkedContinuations(client, channel, roster);
}

/** Purpose: recover only a contiguous bot-owned footer-marked page set for this roster. */
async function recoverMarkedContinuationIds(input: {
  client: Client;
  channel: any;
  roster: RosterView["roster"];
  primary: any;
}): Promise<{ operationId: string; continuationIds: string[] } | "UNKNOWN" | "TOO_BUSY"> {
  const primaryMarkers = rosterPageMarkersFromMessage(input.primary);
  if (primaryMarkers.length !== 1 || primaryMarkers[0]?.rosterId !== input.roster.id || primaryMarkers[0]?.pageIndex !== 0) return "UNKNOWN";
  const primaryMarker = primaryMarkers[0]!;
  const owned = await findRosterOperationPages({
    client: input.client,
    channel: input.channel,
    since: input.roster.createdAt,
    rosterId: primaryMarker.rosterId,
    operationId: primaryMarker.operationId,
    keepPartial: true,
  });
  if (owned === "UNKNOWN" || owned === "TOO_BUSY") return owned;
  // Pages are sent after their first one, so a search that reached it saw them all.
  if (!owned.some((message) => message.id === input.primary.id)) return "TOO_BUSY";
  const continuationIds = orderRosterOperationPages({
    messages: owned,
    rosterId: primaryMarker.rosterId,
    operationId: primaryMarker.operationId,
    primaryMessageId: input.primary.id,
  });
  if (!continuationIds) return "UNKNOWN";
  return {
    operationId: primaryMarker.operationId,
    continuationIds,
  };
}

/** Purpose: finish/reconcile a marked post interrupted before its first complete ownership write. */
async function reconcileMarkedUnrecordedPost(input: {
  posting: RosterPostingInput;
  channel: any;
  roster: RosterView["roster"];
  primary: any;
  payload: SignupPayload;
  operationId: string;
  continuationIds: string[];
}): Promise<boolean> {
  const packed = packRosterMessagePages(input.payload.embeds ?? [input.payload.embed], input.posting.rosterId, input.operationId);
  if (!packed.ok) return false;
  const pages = packed.pages.map((page, index) => ({
    ...(page.content ? { content: page.content } : {}),
    embeds: page.embeds,
    ...(index === 0 ? { components: input.payload.components } : { components: [] }),
    allowedMentions: { parse: [] as [] },
  }));
  const result = await reconcilePersistentDiscordMessagePages({
    primaryId: input.primary.id,
    continuationIds: input.continuationIds,
    pages,
    fetch: (id) => fetchExactMessage(input.channel as TextBasedChannel, id),
    edit: async (message, page) => { await message.edit(page); },
    send: async (page) => input.channel.send(page),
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

/** Purpose: repair only a recorded post whose durable continuation list is incomplete. */
async function repairRecordedMarkedPost(input: {
  posting: RosterPostingInput;
  roster: RosterView["roster"];
  payload: SignupPayload;
}): Promise<boolean> {
  try {
    const channel = await input.posting.client.channels.fetch(input.roster.postedChannelId!) as any;
    if (!channel?.isTextBased?.() || !channel.messages) return false;
    const primary = await fetchExactMessage(channel as TextBasedChannel, input.roster.postedMessageId!);
    const markers = rosterPageMarkersFromMessage(primary);
    const marked = markers.length > 0
      ? await recoverMarkedContinuationIds({
          client: input.posting.client,
          channel,
          roster: input.roster,
          primary,
        })
      : { operationId: createRosterMessageOperationId(), continuationIds: [...(input.roster.postedContinuationMessageIds ?? [])] };
    if (marked === "UNKNOWN") return false;
    // Too much history to scan: the recorded IDs still name the pages this post owns.
    const known = marked !== "TOO_BUSY" ? marked
      : markers.length === 1 && markers[0]!.rosterId === input.roster.id && markers[0]!.pageIndex === 0
        ? { operationId: markers[0]!.operationId, continuationIds: [...(input.roster.postedContinuationMessageIds ?? [])] }
        : null;
    if (!known) return false;
    return await reconcileMarkedUnrecordedPost({
      posting: input.posting,
      channel,
      roster: input.roster,
      primary,
      payload: input.payload,
      operationId: known.operationId,
      continuationIds: known.continuationIds,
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

type PublishOptions = { sendWhenChannelTooBusy?: boolean };

/**
 * Purpose: post one roster's signup message so that repeating the call never posts it twice,
 * including after a crash between sending and recording. Callers must not run it concurrently for
 * the same roster.
 */
export async function publishRosterSignupMessage(
  input: RosterPostingInput,
  options: PublishOptions = {},
): Promise<RosterPublishResult> {
  return withPersistentDiscordMessageLock(`roster:${input.rosterId}`, () => publishRosterSignupMessageUnlocked(input, options));
}

/** Purpose: perform duplicate detection and posting while the per-roster operation lock is held. */
async function publishRosterSignupMessageUnlocked(
  input: RosterPostingInput,
  options: PublishOptions,
): Promise<RosterPublishResult> {
  const rosterView = await rosterService.getRosterView(input.rosterId);
  if (!rosterView) {
    return { outcome: "roster_not_found", postedMessageUrl: null };
  }
  const { roster } = rosterView;
  const postedMessageUrl = roster.postedMessageUrl ?? null;

  const payload = await buildPayload(input);
  if (!payload) return { outcome: "no_payload", postedMessageUrl };
  const packed = packRosterMessagePages(payload.embeds ?? [payload.embed], roster.id, "0".repeat(32));
  if (!packed.ok) return { outcome: "no_payload", postedMessageUrl };

  if (roster.postedChannelId && roster.postedMessageId) {
    const recorded = await checkRecordedPost(input.client, roster, packed.pages.length - 1);
    if (recorded === "UNKNOWN") {
      return { outcome: "history_unavailable", postedMessageUrl };
    }
    if (recorded === "PRESENT") {
      await syncRosterRolesForRoster(input.client, roster.id);
      return { outcome: "already_posted", postedMessageUrl };
    }
    if (recorded === "INCOMPLETE") {
      const repaired = await repairRecordedMarkedPost({ posting: input, roster, payload });
      if (!repaired) return { outcome: "history_unavailable", postedMessageUrl };
      await syncRosterRolesForRoster(input.client, roster.id);
      return { outcome: "already_posted", postedMessageUrl };
    }
    if (!(await cleanMissingRecordedPostContinuations(input.client, roster))) {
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
  if (existing === "UNKNOWN" || (existing === "TOO_BUSY" && !options.sendWhenChannelTooBusy)) {
    return { outcome: "history_unavailable", postedMessageUrl };
  }
  if (existing && existing !== "TOO_BUSY") {
    const markers = rosterPageMarkersFromMessage(existing);
    if (markers.length > 1 || (markers.length === 1 && (markers[0]?.rosterId !== roster.id || markers[0]?.pageIndex !== 0))) {
      return { outcome: "history_unavailable", postedMessageUrl };
    }
    const marked = markers.length === 1
      ? await recoverMarkedContinuationIds({ client: input.client, channel, roster, primary: existing })
      : { operationId: createRosterMessageOperationId(), continuationIds: [] };
    if (marked === "UNKNOWN" || marked === "TOO_BUSY") return { outcome: "history_unavailable", postedMessageUrl };
    const reconciled = await reconcileMarkedUnrecordedPost({
      posting: input,
      channel,
      roster,
      primary: existing,
      payload,
      operationId: marked.operationId,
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
