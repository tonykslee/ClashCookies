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
  input: { authorId?: string; rosterId?: string; createdAt?: Date; embeds?: any[] } = {},
) {
  return {
    id,
    channelId: "channel-1",
    url: `https://discord.com/channels/guild-1/channel-1/${id}`,
    author: { id: input.authorId ?? BOT_ID },
    createdAt: input.createdAt ?? new Date("2026-01-23T12:05:00.000Z"),
    createdTimestamp: (input.createdAt ?? new Date("2026-01-23T12:05:00.000Z")).getTime(),
    nonce: null,
    embeds: input.embeds ?? [],
    delete: vi.fn().mockResolvedValue(undefined),
    edit: vi.fn().mockResolvedValue(undefined),
    components: input.rosterId
      ? [{ components: [{ customId: `roster-post-action:signup:${input.rosterId}` }] }]
      : [],
  };
}

function makeChannel(
  input: { history?: ReturnType<typeof message>[]; canReadHistory?: boolean } = {},
) {
  const history = [...(input.history ?? [])].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
  let nextSentMessage = 1;
  const channel = {
    history,
    isTextBased: () => true,
    send: vi.fn(async (payload: any) => {
      const sent = message(`sent-${nextSentMessage++}`, { rosterId: "roster-1", embeds: payload.embeds ?? [] });
      history.unshift(sent);
      return sent;
    }),
    permissionsFor: vi.fn(() => ({
      has: (flag: bigint) =>
        flag === PermissionFlagsBits.ReadMessageHistory ? (input.canReadHistory ?? true) : true,
    })),
    messages: {
      fetch: vi.fn(async (query: string | { message?: string; limit?: number; before?: string; force?: boolean }) => {
        if (typeof query === "string" || query.message) {
          const id = typeof query === "string" ? query : query.message;
          const found = history.find((item) => item.id === id);
          if (found) return found;
          throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        }
        const start = query.before ? history.findIndex((m) => m.id === query.before) + 1 : 0;
        return new Map(history.slice(start, start + (query.limit ?? 100)).map((m) => [m.id, m]));
      }),
    },
  };
  return channel;
}

function markedMessage(id: string, pageIndex: number, description: string, operationId = "0123456789abcdef0123456789abcdef") {
  const encodedRosterId = Buffer.from("roster-1", "utf8").toString("base64url");
  return message(id, {
    rosterId: pageIndex === 0 ? "roster-1" : undefined,
    embeds: [{ description, footer: { text: `[[_ccr1.${encodedRosterId}.${operationId}.${String(pageIndex).padStart(4, "0")}]]` } }],
  });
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

  it("keeps a footer-marked page set recoverable when recording its IDs fails", async () => {
    const channel = makeChannel();
    let primary: ReturnType<typeof message>;
    let continuation: ReturnType<typeof message>;
    channel.send.mockImplementation(async (payload: any) => {
      if (!primary) {
        primary = message("primary-1", { rosterId: "roster-1", embeds: payload.embeds });
        return primary;
      }
      continuation = message("continuation-1", { embeds: payload.embeds });
      return continuation;
    });
    (rosterService.buildRosterSignupPayload as any).mockResolvedValue({
      embed: { title: "Primary" },
      embeds: [{ description: "p".repeat(4000) }, { description: "c".repeat(2001) }],
      components: [{ components: [{ customId: "roster-post-action:signup:roster-1" }] }],
    });
    record.mockRejectedValueOnce(new Error("record unavailable"));

    const result = await publish(channel);

    expect(result.outcome).toBe("failed");
    expect(channel.send.mock.calls[0]?.[0]?.embeds?.[0]?.footer?.text).toMatch(/^\[\[_ccr1\./);
    expect(channel.send.mock.calls[1]?.[0]?.embeds?.[0]?.footer?.text).toMatch(/\.0001\]\]$/);
    expect(primary!.delete).not.toHaveBeenCalled();
    expect(continuation!.delete).not.toHaveBeenCalled();
    expect(roleSync).not.toHaveBeenCalled();

    const sent = [primary!, continuation!];
    channel.messages.fetch.mockImplementation(async (query: any) => {
      if (typeof query === "string" || query.message) {
        const id = typeof query === "string" ? query : query.message;
        const found = sent.find((item) => item.id === id);
        if (found) return found;
        throw Object.assign(new Error("Unknown Message"), { code: 10008 });
      }
      return new Map(sent.map((item) => [item.id, item]));
    });
    expect((await publish(channel)).outcome).toBe("adopted");
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: "primary-1",
      continuationMessageIds: ["continuation-1"],
    }));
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
      expect.objectContaining({
        messageId: "lost-1",
        postedByDiscordUserId: "user-1",
        continuationMessageIds: [],
        postedAt: new Date("2026-01-23T12:05:00.000Z"),
      }),
    );
    expect(roleSync).toHaveBeenCalledTimes(1);
  });

  it("adopts footer-marked pages after a restart when REST messages have no nonce", async () => {
    const primary = markedMessage("lost-primary", 0, "a".repeat(4000));
    const continuation = markedMessage("lost-continuation", 1, "b".repeat(2001));
    const channel = makeChannel({ history: [primary, continuation] });
    (rosterService.buildRosterSignupPayload as any).mockResolvedValue({
      embed: { title: "Primary" },
      embeds: [{ description: "a".repeat(4000) }, { description: "b".repeat(2001) }],
      components: [{ components: [{ data: { custom_id: "roster-post-action:signup:roster-1" } }] }],
    });

    expect(primary.nonce).toBeNull();
    expect((await publish(channel)).outcome).toBe("adopted");
    expect(channel.send).not.toHaveBeenCalled();
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: "lost-primary",
      continuationMessageIds: ["lost-continuation"],
    }));
  });

  it("recovers a crash-interrupted marked continuation tail and records every page", async () => {
    const primary = markedMessage("lost-primary", 0, "old primary");
    const channel = makeChannel({ history: [primary] });
    (rosterService.buildRosterSignupPayload as any).mockResolvedValue({
      embed: { title: "Primary" },
      embeds: [{ description: "a".repeat(4000) }, { description: "b".repeat(2001) }],
      components: [{ components: [{ data: { custom_id: "roster-post-action:signup:roster-1" } }] }],
    });
    const result = await publish(channel);
    expect(result.outcome).toBe("adopted");
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.send.mock.calls[0]?.[0]?.embeds?.[0]?.footer?.text).toMatch(/\.0001\]\]$/);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: "lost-primary",
      continuationMessageIds: ["sent-1"],
    }));
  });

  it("fails closed when marked crash-recovery pages have a gap", async () => {
    const channel = makeChannel({ history: [
      markedMessage("lost-primary", 0, "old primary"),
      markedMessage("lost-page-3", 2, "old page"),
    ] });
    (rosterService.buildRosterSignupPayload as any).mockResolvedValue({
      embed: { title: "Primary" },
      embeds: [{ description: "a".repeat(4000) }, { description: "b".repeat(2001) }],
      components: [{ components: [{ data: { custom_id: "roster-post-action:signup:roster-1" } }] }],
    });
    expect((await publish(channel)).outcome).toBe("history_unavailable");
    expect(channel.send).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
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

  it("still posts for a person when the channel is too busy to search", async () => {
    const chatter = Array.from({ length: 1100 }, (_, i) => message(`chat-${i}`, { authorId: "someone" }));
    const channel = makeChannel({ history: chatter });

    const result = await postRosterSignupMessage({
      client: makeClient(),
      rosterId: "roster-1",
      channel: channel as any,
      postedByDiscordUserId: "user-1",
      refreshExistingPost: async () => false,
    });

    expect(result.outcome).toBe("posted");
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the whole post", [0, 1]],
    ["only a later page", [1]],
  ])("handles an unrecorded post in a busy channel when the search sees %s", async (_label, visible) => {
    vi.spyOn(rosterService, "buildRosterSignupPayload").mockResolvedValue({
      embed: { title: "page 1" },
      embeds: [{ title: "page 1", description: "a".repeat(4000) }, { title: "page 2", description: "b".repeat(2000) }],
      components: payloadFor("roster-1").components,
    } as any);
    const at = (minutes: number) => new Date(CREATED_AT.getTime() + minutes * 60_000);
    const pages = visible.map((pageIndex) => {
      const page = markedMessage(`page-${pageIndex}`, pageIndex, "old");
      page.createdTimestamp = at(2000 + pageIndex).getTime();
      return page;
    });
    const chatter = Array.from({ length: 1100 }, (_, i) => message(`chat-${i}`, { authorId: "someone", createdAt: at(i + 1) }));
    const channel = makeChannel({ history: [...chatter, ...pages] });

    const result = await postRosterSignupMessage({
      client: makeClient(),
      rosterId: "roster-1",
      channel: channel as any,
      postedByDiscordUserId: "user-1",
      refreshExistingPost: async () => false,
    });

    // A complete page set is adopted; a remnant without its first page does not block a new post.
    expect(result.outcome).toBe(visible.includes(0) ? "refreshed" : "posted");
    expect(channel.send).toHaveBeenCalledTimes(visible.includes(0) ? 0 : 2);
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
      const fetch = vi.fn(async () => message("message-1"));
      const client = makeClient(async () => ({
        isTextBased: () => true,
        messages: { fetch },
      }));

      expect(await publish(target, client)).toEqual({
        outcome: "already_posted",
        postedMessageUrl: recorded.postedMessageUrl,
      });
      expect(target.send).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledWith({ message: "message-1", force: true });
      expect(record).not.toHaveBeenCalled();
      expect(roleSync).toHaveBeenCalledTimes(1);
    });

    it("repairs a recorded continuation list interrupted after its primary write", async () => {
      const primary = markedMessage("message-1", 0, "a".repeat(4000));
      const continuation = markedMessage("continuation-1", 1, "b".repeat(2001));
      const channel = makeChannel({ history: [primary, continuation] });
      const historyFetch = channel.messages.fetch.getMockImplementation()!;
      channel.messages.fetch.mockImplementation(async (query: any) => {
        if (query?.message === "message-1") return primary;
        if (typeof query === "string") {
          if (query === primary.id) return primary;
          if (query === continuation.id) return continuation;
          throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        }
        return historyFetch(query as any) as any;
      });
      const client = makeClient(async () => channel);
      (rosterService.getRosterView as any).mockResolvedValue({ roster: roster({
        ...recorded,
        postedContinuationMessageIds: [],
      }) });
      (rosterService.buildRosterSignupPayload as any).mockResolvedValue({
        embed: { title: "Primary" },
        embeds: [{ description: "a".repeat(4000) }, { description: "b".repeat(2001) }],
        components: [{ components: [{ data: { custom_id: "roster-post-action:refresh:roster-1" } }] }],
      });

      expect((await publish(makeChannel(), client)).outcome).toBe("already_posted");
      expect(channel.messages.fetch).toHaveBeenCalledWith({ message: "message-1", force: true });
      expect(channel.messages.fetch).toHaveBeenCalledWith({ message: "continuation-1", force: true });
      expect(record).toHaveBeenLastCalledWith(expect.objectContaining({
        messageId: "message-1",
        continuationMessageIds: ["continuation-1"],
      }));
      expect(continuation.edit).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["message", 10008],
      ["channel", 10003],
    ])("posts again when Discord says the recorded %s is gone", async (_what, code) => {
      const gone = Object.assign(new Error("Unknown"), { code });
      const oldContinuation = message("old-continuation");
      const oldChannel = makeChannel({ history: [oldContinuation] });
      oldChannel.messages.fetch.mockImplementation(async (query: any) => {
        if (query?.message === "message-1") throw gone;
        if (query?.message === "old-continuation") return oldContinuation;
        if (query?.limit) return new Map([[oldContinuation.id, oldContinuation]]);
        throw gone;
      });
      const client = makeClient(async () => oldChannel);
      (rosterService.getRosterView as any).mockResolvedValueOnce({ roster: roster({
        postedChannelId: "channel-1",
        postedMessageId: "message-1",
        postedContinuationMessageIds: ["old-continuation"],
      }) });

      const result = await publish(makeChannel(), client);
      expect(result.outcome).toBe("posted");
      expect(oldContinuation.delete).toHaveBeenCalledTimes(1);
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
    roleSync.mockReset().mockResolvedValue(undefined);
    vi.spyOn(rosterService, "getRosterView").mockResolvedValue({ roster: roster({
      postedChannelId: "channel-1",
      postedMessageId: "primary-1",
      postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/primary-1",
    }) } as any);
    vi.spyOn(rosterService, "buildRosterSignupPayload").mockResolvedValue(payloadFor("roster-1") as any);
    vi.spyOn(rosterService, "recordRosterPostedMessage").mockResolvedValue(undefined);
  });

  it("does not send a replacement when refresh of the persisted post fails ambiguously", async () => {
    const channel = makeChannel({ history: [message("primary-1", { rosterId: "roster-1" })] });
    const refreshExistingPost = vi.fn().mockResolvedValue(false);
    const client = makeClient(async () => channel);
    const result = await postRosterSignupMessage({
      client, rosterId: "roster-1", channel,
      postedByDiscordUserId: "user-1", refreshExistingPost,
    });
    expect(result).toEqual({
      outcome: "failed",
      postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/primary-1",
    });
    expect(refreshExistingPost).toHaveBeenCalledTimes(1);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("recovers a normal /roster post retry after its first record write fails ambiguously", async () => {
    (rosterService.getRosterView as any).mockResolvedValue({ roster: roster() });
    (rosterService.buildRosterSignupPayload as any).mockResolvedValue({
      embed: { title: "Primary" },
      embeds: [{ description: "a".repeat(4000) }, { description: "b".repeat(2001) }],
      components: [{ components: [{ data: { custom_id: "roster-post-action:signup:roster-1" } }] }],
    });
    const channel = makeChannel();
    (rosterService.recordRosterPostedMessage as any).mockRejectedValueOnce(new Error("write outcome unknown"));
    const input = {
      client: makeClient(), rosterId: "roster-1", channel,
      postedByDiscordUserId: "user-1", refreshExistingPost: vi.fn().mockResolvedValue(false),
    };

    expect((await postRosterSignupMessage(input)).outcome).toBe("failed");
    expect(channel.send).toHaveBeenCalledTimes(2);
    const refetched = channel.send.mock.calls.map(([payload], index) => Object.assign(
      message(`sent-${index + 1}`, index === 0 ? { rosterId: "roster-1" } : {}),
      { embeds: payload.embeds },
    ));
    expect(refetched[0]?.nonce).toBeNull();
    channel.messages.fetch.mockImplementation(async (query: any) => {
      if (typeof query === "string" || query.message) {
        const id = typeof query === "string" ? query : query.message;
        const found = refetched.find((item) => item.id === id);
        if (found) return found;
        throw Object.assign(new Error("Unknown Message"), { code: 10008 });
      }
      return new Map(refetched.map((item) => [item.id, item]));
    });

    expect((await postRosterSignupMessage(input)).outcome).toBe("refreshed");
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(rosterService.recordRosterPostedMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: "sent-1",
      continuationMessageIds: ["sent-2"],
    }));
  });

  it("reposts an ordinary roster when refresh confirms its primary is gone and cleans tracked continuations", async () => {
    const oldContinuation = message("old-continuation");
    const oldChannel = makeChannel({ history: [oldContinuation] });
    const client = makeClient(async () => oldChannel);
    const channel = makeChannel();
    (rosterService.getRosterView as any).mockResolvedValue({ roster: roster({
      postedChannelId: "old-channel",
      postedMessageId: "missing-primary",
      postedMessageUrl: "https://discord.com/channels/guild-1/old-channel/missing-primary",
      postedContinuationMessageIds: ["old-continuation"],
    }) } as any);
    const result = await postRosterSignupMessage({
      client, rosterId: "roster-1", channel,
      postedByDiscordUserId: "user-1",
      refreshExistingPost: vi.fn().mockResolvedValue("primary_missing"),
    });
    expect(result.outcome).toBe("posted");
    expect(oldContinuation.delete).toHaveBeenCalledTimes(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(rosterService.recordRosterPostedMessage).toHaveBeenCalledWith(expect.objectContaining({
      messageId: "sent-1",
      continuationMessageIds: [],
    }));
  });

  it("cleans only a footer-marked orphan continuation after the recorded primary is gone", async () => {
    const orphan = markedMessage("orphan-page", 1, "orphan");
    const oldChannel = makeChannel({ history: [orphan] });
    orphan.delete.mockImplementation(async () => {
      const index = oldChannel.history.indexOf(orphan);
      if (index >= 0) oldChannel.history.splice(index, 1);
      return undefined;
    });
    const client = makeClient(async () => oldChannel);
    const result = await postRosterSignupMessage({
      client, rosterId: "roster-1", channel: oldChannel,
      postedByDiscordUserId: "user-1", refreshExistingPost: vi.fn().mockResolvedValue("primary_missing"),
    });
    expect(result.outcome).toBe("posted");
    expect(orphan.delete).toHaveBeenCalledTimes(1);
    expect(oldChannel.send).toHaveBeenCalledTimes(1);
  });
});
