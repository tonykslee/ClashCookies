import { PermissionFlagsBits } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const roleSync = vi.hoisted(() => vi.fn());
vi.mock("../src/services/RosterRoleSyncService", () => ({ syncRosterRoleAssignments: roleSync }));

import { rosterService } from "../src/services/RosterService";
import { postRosterSignupMessage, publishRosterSignupMessage } from "../src/services/RosterPostingService";

const BOT_ID = "bot-1";
const CREATED_AT = new Date("2026-01-23T12:00:00.000Z");

function roster(overrides: Record<string, unknown> = {}) {
  return {
    id: "roster-1",
    createdAt: CREATED_AT,
    postedChannelId: null,
    postedMessageId: null,
    postedMessageUrl: null,
    ...overrides,
  };
}

function payloadFor(rosterId: string) {
  return {
    embed: { title: "Signup" },
    components: [{ components: [{ data: { custom_id: `roster-post-action:refresh:${rosterId}` } }] }],
  };
}

/** A message as Discord returns it: received components expose `customId`. */
function message(
  id: string,
  input: { authorId?: string; rosterId?: string; createdAt?: Date } = {},
) {
  return {
    id,
    channelId: "channel-1",
    url: `https://discord.com/channels/guild-1/channel-1/${id}`,
    author: { id: input.authorId ?? BOT_ID },
    createdAt: input.createdAt ?? new Date("2026-01-23T12:05:00.000Z"),
    createdTimestamp: (input.createdAt ?? new Date("2026-01-23T12:05:00.000Z")).getTime(),
    delete: vi.fn().mockResolvedValue(undefined),
    components: input.rosterId
      ? [{ components: [{ customId: `roster-post-action:signup:${input.rosterId}` }] }]
      : [],
  };
}

function makeChannel(
  input: { history?: ReturnType<typeof message>[]; canReadHistory?: boolean } = {},
) {
  const history = [...(input.history ?? [])].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
  return {
    isTextBased: () => true,
    send: vi.fn().mockResolvedValue(message("sent-1", { rosterId: "roster-1" })),
    permissionsFor: vi.fn(() => ({
      has: (flag: bigint) =>
        flag === PermissionFlagsBits.ReadMessageHistory ? (input.canReadHistory ?? true) : true,
    })),
    messages: {
      fetch: vi.fn(async (query: { limit: number; before?: string }) => {
        const start = query.before ? history.findIndex((m) => m.id === query.before) + 1 : 0;
        return new Map(history.slice(start, start + query.limit).map((m) => [m.id, m]));
      }),
    },
  };
}

function makeClient(fetchChannel: (id: string) => Promise<unknown> = async () => null) {
  return { user: { id: BOT_ID }, channels: { fetch: vi.fn(fetchChannel) } } as any;
}

function publish(channel: unknown, client = makeClient()) {
  return publishRosterSignupMessage({
    client,
    rosterId: "roster-1",
    channel,
    postedByDiscordUserId: "user-1",
  });
}

describe("publishRosterSignupMessage", () => {
  let record: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    roleSync.mockReset().mockResolvedValue(undefined);
    vi.spyOn(rosterService, "getRosterView").mockResolvedValue({ roster: roster() } as any);
    vi.spyOn(rosterService, "buildRosterSignupPayload").mockResolvedValue(payloadFor("roster-1") as any);
    record = vi.spyOn(rosterService, "recordRosterPostedMessage").mockResolvedValue(undefined);
  });

  it("posts, records and syncs roles when the channel holds no earlier post", async () => {
    const channel = makeChannel({ history: [message("chat-1", { authorId: "someone" })] });

    const result = await publish(channel);

    expect(result).toEqual({
      outcome: "posted",
      postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/sent-1",
    });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ rosterId: "roster-1", messageId: "sent-1", channelId: "channel-1" }),
    );
    expect(roleSync).toHaveBeenCalledTimes(1);
  });

  it("sends ordered roster continuation embeds and records their IDs", async () => {
    const channel = makeChannel();
    const sentIds = ["primary-1", "continuation-1"];
    channel.send.mockImplementation(async () => message(sentIds.shift()!, { rosterId: "roster-1" }));
    (rosterService.buildRosterSignupPayload as any).mockResolvedValue({
      embed: { title: "Primary" },
      embeds: [
        { title: "Primary", description: "a".repeat(4000) },
        { title: "More", description: "b".repeat(2000) },
        { title: "Continued", description: "c" },
      ],
      components: [{ components: [{ data: { custom_id: "roster-post-action:refresh:roster-1" } }] }],
    });

    const result = await publish(channel);

    expect(result.outcome).toBe("posted");
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(channel.send.mock.calls[0]?.[0]).toMatchObject({ components: expect.any(Array), allowedMentions: { parse: [] } });
    expect(channel.send.mock.calls[1]?.[0]).not.toHaveProperty("components");
    expect(channel.send.mock.calls[1]?.[0]).toMatchObject({ allowedMentions: { parse: [] } });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      messageId: "primary-1",
      continuationMessageIds: ["continuation-1"],
    }));
  });

  it("removes all newly sent roster pages when recording their IDs fails", async () => {
    const channel = makeChannel();
    const primary = message("primary-1", { rosterId: "roster-1" });
    const continuation = message("continuation-1", { rosterId: "roster-1" });
    channel.send.mockResolvedValueOnce(primary).mockResolvedValueOnce(continuation);
    (rosterService.buildRosterSignupPayload as any).mockResolvedValue({
      embed: { title: "Primary" },
      embeds: [{ description: "p".repeat(4000) }, { description: "c".repeat(2001) }],
      components: [{ components: [{ customId: "roster-post-action:signup:roster-1" }] }],
    });
    record.mockRejectedValueOnce(new Error("record unavailable"));

    const result = await publish(channel);

    expect(result.outcome).toBe("failed");
    expect(primary.delete).toHaveBeenCalledTimes(1);
    expect(continuation.delete).toHaveBeenCalledTimes(1);
    expect(roleSync).not.toHaveBeenCalled();
  });

  it("adopts the bot's unrecorded message instead of posting again", async () => {
    const channel = makeChannel({
      history: [
        message("chat-1", { authorId: "someone", createdAt: new Date("2026-01-23T13:00:00.000Z") }),
        message("lost-1", { rosterId: "roster-1" }),
      ],
    });

    const result = await publish(channel);

    expect(result).toEqual({
      outcome: "adopted",
      postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/lost-1",
    });
    expect(channel.send).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "lost-1", postedByDiscordUserId: "user-1" }),
    );
    expect(roleSync).toHaveBeenCalledTimes(1);
  });

  it("ignores other authors' messages and other rosters' posts", async () => {
    const channel = makeChannel({
      history: [
        message("copy-1", { authorId: "someone", rosterId: "roster-1" }),
        message("other-1", { rosterId: "roster-10" }),
      ],
    });

    expect((await publish(channel)).outcome).toBe("posted");
  });

  it("finds an earlier post beyond the first page of history", async () => {
    const chatter = Array.from({ length: 150 }, (_, i) =>
      message(`chat-${i}`, { authorId: "someone", createdAt: new Date(CREATED_AT.getTime() + 3_600_000 + i) }),
    );
    const channel = makeChannel({ history: [...chatter, message("lost-1", { rosterId: "roster-1" })] });

    expect((await publish(channel)).outcome).toBe("adopted");
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("stops scanning once history predates the roster", async () => {
    const older = Array.from({ length: 300 }, (_, i) =>
      message(`old-${i}`, { createdAt: new Date(CREATED_AT.getTime() - 86_400_000 - i) }),
    );
    const channel = makeChannel({ history: older });

    expect((await publish(channel)).outcome).toBe("posted");
    expect(channel.messages.fetch).toHaveBeenCalledTimes(1);
  });

  it("does not post when the scan limit is reached without proving absence", async () => {
    const chatter = Array.from({ length: 1200 }, (_, i) =>
      message(`chat-${i}`, { authorId: "someone", createdAt: new Date(CREATED_AT.getTime() + 3_600_000 + i) }),
    );
    const channel = makeChannel({ history: chatter });

    expect((await publish(channel)).outcome).toBe("history_unavailable");
    expect(channel.send).not.toHaveBeenCalled();
    expect(channel.messages.fetch).toHaveBeenCalledTimes(10);
  });

  it("does not post without Read Message History, which Discord reports as an empty history", async () => {
    const channel = makeChannel({ canReadHistory: false });

    expect((await publish(channel)).outcome).toBe("history_unavailable");
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("does not post when fetching history fails", async () => {
    const channel = makeChannel();
    channel.messages.fetch.mockRejectedValue(new Error("Missing Access"));

    expect((await publish(channel)).outcome).toBe("history_unavailable");
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("does not post a board that carries no roster buttons to recognise it by", async () => {
    (rosterService.buildRosterSignupPayload as any).mockResolvedValue({ embed: {}, components: [] });
    const channel = makeChannel();

    expect((await publish(channel)).outcome).toBe("not_identifiable");
    expect(channel.send).not.toHaveBeenCalled();
  });

  describe("when a post is already recorded", () => {
    const recorded = {
      postedChannelId: "channel-1",
      postedMessageId: "message-1",
      postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/message-1",
    };

    beforeEach(() => {
      (rosterService.getRosterView as any).mockResolvedValue({ roster: roster(recorded) });
    });

    it("leaves it in place and repairs role assignments", async () => {
      const target = makeChannel();
      const client = makeClient(async () => ({
        isTextBased: () => true,
        messages: { fetch: async () => message("message-1") },
      }));

      expect(await publish(target, client)).toEqual({
        outcome: "already_posted",
        postedMessageUrl: recorded.postedMessageUrl,
      });
      expect(target.send).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(roleSync).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["message", 10008],
      ["channel", 10003],
    ])("posts again when Discord says the recorded %s is gone", async (_what, code) => {
      const gone = Object.assign(new Error("Unknown"), { code });
      const client = makeClient(async () => ({
        isTextBased: () => true,
        messages: { fetch: async () => Promise.reject(gone) },
      }));

      expect((await publish(makeChannel(), client)).outcome).toBe("posted");
    });

    it("does not post when the recorded message cannot be checked", async () => {
      const target = makeChannel();
      const client = makeClient(async () => Promise.reject(new Error("503")));

      expect((await publish(target, client)).outcome).toBe("history_unavailable");
      expect(target.send).not.toHaveBeenCalled();
    });
  });

  it("reports a failed send without recording it", async () => {
    const channel = makeChannel();
    channel.send.mockRejectedValue(new Error("Missing Permissions"));

    expect((await publish(channel)).outcome).toBe("failed");
    expect(record).not.toHaveBeenCalled();
  });

  it("reports a missing roster and an unusable channel", async () => {
    expect((await publish(null)).outcome).toBe("no_channel");
    (rosterService.getRosterView as any).mockResolvedValue(null);
    expect((await publish(makeChannel())).outcome).toBe("roster_not_found");
  });
});

describe("postRosterSignupMessage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(rosterService, "getRosterView").mockResolvedValue({ roster: roster({
      postedChannelId: "channel-1",
      postedMessageId: "primary-1",
      postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/primary-1",
    }) } as any);
    vi.spyOn(rosterService, "buildRosterSignupPayload").mockResolvedValue(payloadFor("roster-1") as any);
    vi.spyOn(rosterService, "recordRosterPostedMessage").mockResolvedValue(undefined);
  });

  it("does not send a replacement when refresh of the persisted post fails ambiguously", async () => {
    const channel = makeChannel();
    const refreshExistingPost = vi.fn().mockResolvedValue(false);
    const result = await postRosterSignupMessage({
      client: makeClient(), rosterId: "roster-1", channel,
      postedByDiscordUserId: "user-1", refreshExistingPost,
    });
    expect(result).toEqual({
      outcome: "failed",
      postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/primary-1",
    });
    expect(refreshExistingPost).toHaveBeenCalledTimes(1);
    expect(channel.send).not.toHaveBeenCalled();
  });
});
