import { ChannelType } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { MAX_ARCHIVED_PAGES, createDiscordBaseContestGateway } from "../src/services/BaseContestDiscordGateway";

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
