import type { Client } from "discord.js";
import { findOwnMessage } from "../helper/discordOwnMessages";
import { formatError } from "../helper/formatError";
import { packDiscordEmbeds } from "../helper/discordMessagePacker";
import { withPersistentDiscordMessageLock } from "./DiscordPersistentMessagePages";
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
  for (let index = 0; index < packed.messages.length; index += 1) {
    const page = packed.messages[index]!;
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
      await Promise.all(sent.map((posted) => posted.delete?.().catch(() => undefined)));
      console.error(`[roster] event=post_record_failed error=${formatError(err)}`);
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
  input: RosterPostingInput & { refreshExistingPost: () => Promise<boolean> },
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
  if (rosterView.roster.postedChannelId && rosterView.roster.postedMessageId) {
    if (await input.refreshExistingPost()) {
      return { outcome: "refreshed", postedMessageUrl };
    }
    // An existing persisted post may have hit a transient Discord/DB failure. Do not create
    // another primary and orphan its continuations unless the caller can prove it is gone.
    return { outcome: "failed", postedMessageUrl };
  }
  if (!canSend(input.channel)) {
    return { outcome: "no_channel", postedMessageUrl };
  }

  const message = await withPersistentDiscordMessageLock(`roster:${input.rosterId}`, async () => {
    const latest = await rosterService.getRosterView(input.rosterId);
    if (!latest || (latest.roster.postedChannelId && latest.roster.postedMessageId)) return null;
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
): Promise<"PRESENT" | "GONE" | "UNKNOWN"> {
  try {
    const channel = (await client.channels.fetch(roster.postedChannelId!)) as any;
    if (!channel?.messages) return "UNKNOWN";
    await channel.messages.fetch({ message: roster.postedMessageId!, force: true });
    return "PRESENT";
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code === UNKNOWN_MESSAGE || code === UNKNOWN_CHANNEL ? "GONE" : "UNKNOWN";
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

  if (roster.postedChannelId && roster.postedMessageId) {
    const recorded = await checkRecordedPost(input.client, roster);
    if (recorded === "UNKNOWN") {
      return { outcome: "history_unavailable", postedMessageUrl };
    }
    if (recorded === "PRESENT") {
      await syncRosterRolesForRoster(input.client, roster.id);
      return { outcome: "already_posted", postedMessageUrl };
    }
  }

  const channel = input.channel;
  if (!canSend(channel)) {
    return { outcome: "no_channel", postedMessageUrl };
  }
  const payload = await buildPayload(input);
  if (!payload) {
    return { outcome: "no_payload", postedMessageUrl };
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
    await recordPost(input, existing, existing.createdAt);
    return { outcome: "adopted", postedMessageUrl: existing.url };
  }

  const message = await sendAndRecord(input, channel, payload);
  return message
    ? { outcome: "posted", postedMessageUrl: message.url }
    : { outcome: "failed", postedMessageUrl };
}
