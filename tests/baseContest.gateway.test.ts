import { ChannelFlags, ChannelFlagsBitField, ChannelType, DiscordAPIError, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_ARCHIVED_PAGES,
  MAX_RESULT_SEARCH_PAGES,
  createDiscordBaseContestGateway,
  createDiscordBaseContestResultsGateway,
} from "../src/services/BaseContestDiscordGateway";
import { ResultsNotSentError } from "../src/services/BaseContestResultsService";

const BOT = "bot";
const thread = (id: string, name: string, content: string, author = BOT) => ({
  id,
  name,
  fetchStarterMessage: async () => ({ id, content, author: { id: author } }),
});
const map = (items: any[]) => new Map(items.map((t) => [t.id, t]));

function client(forum: any, extra: any = {}) {
  return {
    user: { id: BOT },
    channels: { fetch: vi.fn(async () => forum) },
    ...extra,
  } as any;
}
const forumWith = (active: any[], pages: Array<{ threads: any[]; hasMore: boolean }>) => {
  const fetchArchived = vi.fn(async () => {
    const page = pages.shift() ?? { threads: [], hasMore: false };
    return { threads: map(page.threads), hasMore: page.hasMore };
  });
  return {
    forum: { type: ChannelType.GuildForum, guildId: "g1", threads: { fetchActive: async () => ({ threads: map(active) }), fetchArchived } },
    fetchArchived,
  };
};
const input = { forumChannelId: "f", sequence: 4, entryId: "ent-4" };

describe("contest thread recovery", () => {
  it("finds an active thread", async () => {
    const { forum } = forumWith([thread("t1", "#4 TH14 - x", "Entry ID: ent-4")], []);
    expect(await createDiscordBaseContestGateway(client(forum)).findEntryThread(input)).toEqual({ threadId: "t1", starterMessageId: "t1" });
  });
  it("finds an archived thread on a later page", async () => {
    const { forum } = forumWith([], [
      { threads: [thread("a1", "#9 TH14 - x", "Entry ID: other")], hasMore: true },
      { threads: [thread("a2", "#4 TH14 - x", "Entry ID: ent-4")], hasMore: false },
    ]);
    expect(await createDiscordBaseContestGateway(client(forum)).findEntryThread(input)).toEqual({ threadId: "a2", starterMessageId: "a2" });
  });
  it("ignores look-alike threads: same number but another entry id or author", async () => {
    const { forum } = forumWith(
      [thread("t1", "#4 TH14 - x", "Entry ID: someone-else"), thread("t2", "#4 TH14 - x", "Entry ID: ent-4", "intruder")],
      [{ threads: [], hasMore: false }],
    );
    expect(await createDiscordBaseContestGateway(client(forum)).findEntryThread(input)).toBeNull();
  });
  it("fails safely, not with null, when the archived search is incomplete", async () => {
    const pages = Array.from({ length: MAX_ARCHIVED_PAGES + 2 }, (_, i) => ({ threads: [thread(`a${i}`, `#1${i} TH - x`, "x")], hasMore: true }));
    const { forum, fetchArchived } = forumWith([], pages);
    await expect(createDiscordBaseContestGateway(client(forum)).findEntryThread(input)).rejects.toThrow("incomplete");
    expect(fetchArchived).toHaveBeenCalledTimes(MAX_ARCHIVED_PAGES);
  });
  it("fails safely when the archived listing errors", async () => {
    const { forum, fetchArchived } = forumWith([], []);
    fetchArchived.mockRejectedValueOnce(new Error("rate limited"));
    await expect(createDiscordBaseContestGateway(client(forum)).findEntryThread(input)).rejects.toThrow();
  });
  it("unarchives an archived thread before editing it", async () => {
    const calls: string[] = [];
    const t = {
      archived: true, name: "old", isThread: () => true,
      setArchived: async () => { calls.push("unarchive"); },
      setName: async () => { calls.push("name"); },
      messages: { fetch: async () => ({ edit: async () => { calls.push("edit"); } }) },
    };
    await createDiscordBaseContestGateway(client(t)).updateEntryThread({ ref: { threadId: "t", starterMessageId: "t" }, render: { name: "new", content: "c" } });
    expect(calls).toEqual(["unarchive", "name", "edit"]);
  });
});

describe("contest forum readiness", () => {
  /** A forum where the bot holds the named permissions, using discord.js's own flag bitfields. */
  const readiness = (options: { flags?: ChannelFlags[]; missing?: bigint[] } = {}) => {
    const granted = [
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.SendMessagesInThreads,
      PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ReadMessageHistory,
    ].filter((flag) => !options.missing?.includes(flag));
    const forum = {
      type: ChannelType.GuildForum, guildId: "g1", guild: { members: { me: {} } },
      flags: new ChannelFlagsBitField(options.flags ?? []),
      permissionsFor: () => new PermissionsBitField(granted),
    };
    return createDiscordBaseContestGateway(client(forum)).checkForum("g1", "f");
  };

  it("accepts a forum the bot can fully use", async () => {
    expect(await readiness()).toBeNull();
  });
  it("names Send Messages in Posts, which reopening an archived entry needs", async () => {
    expect(await readiness({ missing: [PermissionFlagsBits.SendMessagesInThreads] })).toMatch(/Send Messages in Posts/);
  });
  it("tells the organizer to turn off required tags, because entries are posted without one", async () => {
    expect(await readiness({ flags: [ChannelFlags.RequireTag] })).toMatch(/Require people to select tags.*turn it off/i);
  });
});

describe("contest destinations and roles are same-guild", () => {
  it("rejects a forum from another guild", async () => {
    const { forum } = forumWith([], []);
    expect(await createDiscordBaseContestGateway(client(forum)).checkForum("other-guild", "f")).toMatch(/missing or is not a forum/);
  });
  it("rejects a role that is not in the guild", async () => {
    const guild = { roles: { fetch: async () => null } };
    const c = client(null, { guilds: { fetch: async () => guild } });
    expect(await createDiscordBaseContestGateway(c).checkEligibleRole("g1", "r")).toMatch(/does not belong/);
    const other = { roles: { fetch: async () => ({ guild: { id: "g2" } }) } };
    expect(await createDiscordBaseContestGateway(client(null, { guilds: { fetch: async () => other } })).checkEligibleRole("g1", "r")).toMatch(/does not belong/);
    const ok = { roles: { fetch: async () => ({ guild: { id: "g1" } }) } };
    expect(await createDiscordBaseContestGateway(client(null, { guilds: { fetch: async () => ok } })).checkEligibleRole("g1", "r")).toBeNull();
  });
});

const apiError = (code: number, status: number) =>
  new DiscordAPIError({ code, message: "x" }, code, status, "POST", "url", { files: [], body: undefined });
const textChannel = (extra: Record<string, unknown>, readable = true) => ({
  type: ChannelType.GuildText, guildId: "g1", guild: { members: { me: {} } }, permissionsFor: () => ({ has: () => readable }), ...extra,
});
const message = (id: string, content: string, author = BOT) => ({ id, content, author: { id: author } });
const search = { channelId: "c", content: "final", since: new Date("2030-03-17T00:00:00Z") };

describe("contest results message", () => {
  it("sends without pings and with an enforced nonce", async () => {
    const send = vi.fn(async () => ({ id: "m1" }));
    const gateway = createDiscordBaseContestResultsGateway(client(textChannel({ send })));
    expect(await gateway.sendResults({ channelId: "c", content: "final", nonce: "bc-1" })).toEqual({ messageId: "m1" });
    expect(send).toHaveBeenCalledWith({ content: "final", allowedMentions: { parse: [] }, nonce: "bc-1", enforceNonce: true });
  });

  it.each([
    [apiError(50013, 403), true],
    [apiError(0, 500), false],
    [new Error("socket hang up"), false],
  ])("treats %o as definitely unsent: %s", async (failure, unsent) => {
    const gateway = createDiscordBaseContestResultsGateway(client(textChannel({ send: async () => { throw failure; } })));
    const error = await gateway.sendResults({ channelId: "c", content: "final", nonce: "n" }).catch((e) => e);
    expect(error instanceof ResultsNotSentError).toBe(unsent);
  });

  it("finds only the bot's identical message on a later page, after the attempt", async () => {
    const full = Array.from({ length: 100 }, (_, i) => message(String(10n ** 19n + BigInt(i)), "chatter"));
    const fetch = vi.fn()
      .mockResolvedValueOnce(map(full))
      .mockResolvedValueOnce(map([message("20000000000000000000", "final", "someone"), message("20000000000000000001", "final")]));
    const gateway = createDiscordBaseContestResultsGateway(client(textChannel({ messages: { fetch } })));
    expect(await gateway.findResults(search)).toEqual({ messageId: "20000000000000000001" });
    expect(fetch.mock.calls[1][0].after).toBe(full[99].id);
  });

  it("refuses to call a post absent when history cannot be read", async () => {
    const fetch = vi.fn(async () => map([]));
    const gateway = createDiscordBaseContestResultsGateway(client(textChannel({ messages: { fetch } }, false)));
    await expect(gateway.findResults(search)).rejects.toThrow("not readable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns null only after a complete search or for a deleted channel, and otherwise throws", async () => {
    const empty = createDiscordBaseContestResultsGateway(client(textChannel({ messages: { fetch: async () => map([]) } })));
    expect(await empty.findResults(search)).toBeNull();
    const busy = vi.fn(async () => map(Array.from({ length: 100 }, (_, i) => message(String(10n ** 19n + BigInt(i)), "x"))));
    await expect(createDiscordBaseContestResultsGateway(client(textChannel({ messages: { fetch: busy } }))).findResults(search))
      .rejects.toThrow("incomplete");
    expect(busy).toHaveBeenCalledTimes(MAX_RESULT_SEARCH_PAGES);
    const failing = (error: Error) => createDiscordBaseContestResultsGateway(
      { user: { id: BOT }, channels: { fetch: async () => { throw error; } } } as any);
    expect(await failing(apiError(10003, 404)).findResults(search)).toBeNull();
    await expect(failing(apiError(50001, 403)).findResults(search)).rejects.toThrow();
  });
});

describe("contest results verification", () => {
  const verify = (fetch: () => Promise<unknown>) =>
    createDiscordBaseContestResultsGateway(client(textChannel({ messages: { fetch } })))
      .verifyResults({ channelId: "c", messageId: "1", content: "final" });

  it("accepts only the bot's identical message", async () => {
    expect(await verify(async () => message("1", "final"))).toBe(true);
    expect(await verify(async () => message("1", "final", "someone"))).toBe(false);
    expect(await verify(async () => message("1", "edited"))).toBe(false);
    expect(await verify(async () => { throw apiError(10008, 404); })).toBe(false);
    await expect(verify(async () => { throw new Error("timeout"); })).rejects.toThrow("timeout");
  });
});

describe("contest screenshot export reads", () => {
  const archived = (fetch: () => Promise<unknown>) => ({ isThread: () => true, archived: true, setArchived: vi.fn(), messages: { fetch } });
  const ref = { threadId: "t", starterMessageId: "m" };

  it("reads an archived thread's current attachment without unarchiving it", async () => {
    const channel = archived(async () => ({ attachments: { first: () => ({ url: "https://cdn/x.png", size: 3 }) } }));
    const fetchBytes = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode("png").buffer as ArrayBuffer }));
    const gateway = createDiscordBaseContestResultsGateway(client(channel), fetchBytes);
    expect((await gateway.readScreenshot(ref))!.toString()).toBe("png");
    expect(channel.setArchived).not.toHaveBeenCalled();
  });

  it("reports a deleted post as gone but throws on an outage", async () => {
    const read = (error: Error) => createDiscordBaseContestResultsGateway(client(archived(async () => { throw error; }))).readScreenshot(ref);
    expect(await read(apiError(10008, 404))).toBeNull();
    await expect(read(new Error("timeout"))).rejects.toThrow("timeout");
  });
});
