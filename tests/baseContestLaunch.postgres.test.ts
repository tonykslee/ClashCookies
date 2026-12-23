import { PrismaClient } from "@prisma/client";
import { PermissionFlagsBits } from "discord.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import {
  createFakeContestDiscord,
  ENTRANT_ROLE,
  FORUM,
  GUILD,
  JUDGE_ROLE,
  Member,
  PRIMARY_GUILD,
  RESULTS_CHANNEL,
  VOTER_ROLE,
} from "./helpers/fakeContestDiscord";

/**
 * The whole contest through the real interaction listener, commands, services, Discord gateways and PostgreSQL, with
 * a synthetic Discord. Skipped unless BASE_CONTEST_LAUNCH_PG_TEST_URL names a disposable database.
 */
const databaseUrl = process.env.BASE_CONTEST_LAUNCH_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "base_contest_test");
  process.env.DATABASE_URL = databaseUrl;
}
const database = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const person = (name: string, n: number, roles: string[] = [], admin = false): Member =>
  ({ name, id: `90000000000000000${n}`, roles, admin });
const admin = person("admin", 1, [VOTER_ROLE], true);
const admin2 = person("admin2", 2, [], true);
const judge = person("judge", 3, [JUDGE_ROLE, VOTER_ROLE]);
const e1 = person("e1", 4, [ENTRANT_ROLE, VOTER_ROLE]);
const e2 = person("e2", 5, [ENTRANT_ROLE, VOTER_ROLE]);
const outsider = person("outsider", 6);

const layout = (tag: string, townHall = 15) =>
  `https://link.clashofclans.com/en?action=OpenLayout&id=TH${townHall}%3AHV%3A${tag}`;
const at = (time: string) => vi.setSystemTime(new Date(time));
const text = (i: any): string => i.replies.map((r: any) => r.content ?? "").join("\n");
const controls = (payload: any): any[] => JSON.parse(JSON.stringify(payload.components)).flatMap((row: any) => row.components);

describe.skipIf(!databaseUrl)("base-contest launch flow on PostgreSQL", () => {
  let discord: ReturnType<typeof createFakeContestDiscord>;

  beforeEach(async () => {
    await resetDisposableDatabase(
      database, databaseUrl!, ["BaseContestEntry", "BaseContestEvent", "BotSetting"], "base_contest_test",
    );
    discord = createFakeContestDiscord();
    // The pilot shape: the contest server is an additional opted-in server, not the primary one.
    vi.stubEnv("GUILD_ID", PRIMARY_GUILD);
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", GUILD);
    vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", GUILD);
    vi.stubGlobal("fetch", discord.fetch);
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2030-03-01T00:00:00Z");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(async () => database.$disconnect());

  it("runs setup, submissions, voting, judging, one publish, export and recovery", async () => {
    const { platformGuildAccess } = await import("../src/services/PlatformGuildAccess");
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    const { Commands } = await import("../src/Commands");
    const { default: register } = await import("../src/listeners/interactionCreate");
    // Named so that CI selects this suite for contest changes; its import walk stops at the listener and registry.
    await import("../src/commands/BaseContest");
    await import("../src/commands/BaseContestVoting");
    register(discord.client, {} as never);
    const run = (member: Member, sub: string, values?: Record<string, unknown>, guildId?: string) =>
      discord.slash(member, Commands.find((c) => c.name === "base-contest")!, sub, values, guildId);
    const setup = (extra: Record<string, unknown> = {}) =>
      run(admin, "setup", { name: "Pilot", forum: { id: FORUM }, deadline: "2030-03-10T00:00:00Z", ...extra });

    // Gates and setup readiness.
    vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", "");
    expect(text(await setup())).toContain("not enabled");
    vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", GUILD);
    expect(text(await run(admin, "mine", {}, PRIMARY_GUILD))).toContain("not enabled");
    expect(text(await run(e1, "setup", { name: "x", forum: { id: FORUM }, deadline: "2030-03-10T00:00:00Z" })))
      .toContain("do not have permission");
    discord.requireTags(true);
    expect(text(await setup())).toContain("Require people to select tags");
    discord.requireTags(false);
    discord.botPermissions.remove(PermissionFlagsBits.SendMessagesInThreads);
    expect(text(await setup())).toContain("Send Messages in Posts");
    discord.botPermissions.add(PermissionFlagsBits.SendMessagesInThreads);
    // A refused setup stores nothing.
    expect(text(await run(e1, "mine"))).toContain("no base-building contest");
    expect(text(await setup({ "eligible-role": { id: ENTRANT_ROLE } }))).toContain(`eligible role <@&${ENTRANT_ROLE}>`);
    expect(text(await setup({ "eligible-role": { id: GUILD } }))).toContain("all members eligible");
    expect(text(await setup({ "eligible-role": { id: ENTRANT_ROLE } }))).toContain(`eligible role <@&${ENTRANT_ROLE}>`);
    await discord.slash(admin, Commands.find((c) => c.name === "permission")!, "add", {
      command: "base-contest:audit", role: { id: JUDGE_ROLE, name: "judge" },
    });

    // Submissions: three each, the cap, duplicates, eligibility and a failed forum post.
    const submit = (member: Member, tag: string, townHall?: number) =>
      run(member, "submit", { title: `Base ${tag}`, link: layout(tag, townHall), image: discord.upload(tag) });
    expect(text(await submit(outsider, "X"))).toContain("not eligible");
    expect(text(await submit(e1, "X", 10))).toContain("Town Hall 11");
    discord.faults.createThread = true;
    expect(text(await submit(e1, "A"))).toContain("Nothing was saved");
    discord.faults.createThread = false;
    for (const [member, tag] of [[e1, "A"], [e1, "B"], [e1, "C"], [e2, "D"], [e2, "E"], [e2, "F"]] as const) {
      expect(text(await submit(member, tag))).toContain("Entered as entry");
    }
    expect(text(await submit(e1, "G"))).toContain("already have 3 entries");
    expect(text(await submit(e1, "A"))).toContain("Already entered");
    expect(text(await submit(e2, "A"))).toContain("already entered");
    expect(discord.threads.size).toBe(6);
    const post = (tag: string) => [...discord.threads.values()].find((t) => t.name.includes(`Base ${tag}`));
    // The failed attempt used a number, so entry numbers are read from the posts, as a member sees them.
    const number = (tag: string) => Number(/^#(\d+)/.exec(post(tag).name)![1]);
    const [a, b, c, d, e, f] = ["A", "B", "C", "D", "E", "F"].map(number);

    const firstPost = post("A");
    firstPost.archived = true;
    expect(text(await run(e1, "edit", { entry: a, title: "Base A2", image: discord.upload("A2") }))).toContain("Updated");
    expect(firstPost).toMatchObject({ archived: false, name: `#${a} TH15 - Base A2` });
    expect(text(await run(e2, "edit", { entry: a, title: "steal" }))).toContain("no entry with that number");

    expect(text(await run(admin, "voting", {
      closes: "2030-03-17T00:00:00Z", "votes-per-member": 3, "voter-role": { id: VOTER_ROLE },
    }))).toContain("up to 3 per member");
    expect(text(await run(judge, "vote"))).toContain("Voting opens");
    expect(text(await run(admin, "audit", { action: "show" }))).toContain("after submissions lock");

    // The deadline freezes entries.
    at("2030-03-10T00:00:00Z");
    expect(text(await run(e1, "edit", { entry: a, title: "late" }))).toContain("deadline has passed");
    expect(text(await submit(e2, "LATE"))).toContain("closed");

    // Private voting through the command and its menu.
    expect(text(await run(outsider, "vote"))).toContain("not eligible");
    const vote = async (member: Member, picks: number[]) => {
      const shown = await run(member, "vote");
      expect(shown.ephemeral).toBe(true);
      expect(text(shown)).not.toMatch(/votes \d/);
      const menu = controls(shown.replies[0]).find((control) => control.options);
      const values = picks.map((n) => menu.options.find((o: any) => o.label.startsWith(`#${n} `)).value);
      const saved = await discord.component(member, menu, values);
      expect(text(saved)).toContain("saved");
      return saved;
    };
    await vote(judge, [a, d, b]);
    await vote(admin, [a, d, c]);
    await vote(e1, [d, e, f]);
    const last = await vote(e2, [a, b, c]);
    const refresh = controls(last.replies.at(-1)).find((control) => control.label === "Refresh");
    expect(text(await discord.component(e2, refresh))).toContain("Votes used: **3/3**");
    expect(text(await run(admin, "results"))).toContain("hidden until voting closes");
    expect(text(await run(admin, "publish", { channel: { id: RESULTS_CHANNEL } }))).toContain("not closed");

    // Judging: A and D clean, B one error, C four (disqualified), E two, F three.
    at("2030-03-17T00:00:00Z");
    expect(text(await run(outsider, "audit", { action: "show" }))).toContain("do not have permission");
    expect(text(await run(admin, "publish", { channel: { id: RESULTS_CHANNEL } }))).toContain("Not audited");
    for (const [entry, errors] of [[a, 0], [b, 1], [c, 4], [d, 0], [e, 2], [f, 3]]) {
      for (let k = 1; k <= errors; k += 1) {
        await run(judge, "audit", { action: "add", entry, rule: `rule ${k}`, explanation: "synthetic" });
      }
      expect(text(await run(judge, "audit", { action: "complete", entry, errors }))).toContain("Reviewed");
    }

    // Tie-break, then exactly one public message.
    expect(text(await run(admin, "publish"))).toContain(`#${a}, #${d}`);
    expect(text(await run(admin, "tiebreak", { order: `${d}` }))).toContain("best first");
    expect(text(await run(admin, "tiebreak", { order: `${d},${a}` }))).toContain(`1. #${d}`);
    const preview = await run(admin, "publish", { places: 3 });
    expect(preview.ephemeral).toBe(true);
    const publishButton = controls(preview.replies[0])[0];
    expect(text(await discord.component(judge, publishButton))).toContain("Only administrators");
    await Promise.all([admin, admin, admin2].map((member) => discord.component(member, publishButton)));
    expect(discord.messages).toHaveLength(1);
    expect(discord.messages[0].allowedMentions).toEqual({ parse: [] });
    expect(discord.messages[0].content.split("\n").slice(2)).toEqual([
      expect.stringContaining(`**1.** Base D (#${d}, TH15) by <@${e2.id}> · 3 points`),
      expect.stringContaining(`**2.** Base A2 (#${a}, TH15) by <@${e1.id}> · 3 points`),
      expect.stringContaining(`**3.** Base B (#${b}, TH15) by <@${e1.id}> · 1.5 points`),
    ]);
    expect(text(await run(admin, "publish"))).toContain("already published");
    expect(text(await run(judge, "audit", { action: "add", entry: b, rule: "r", explanation: "x" }))).toContain("final");

    // Export: every screenshot and a manifest without votes; a deleted post is reported.
    const exported = await run(admin, "export");
    const names = exported.replies[0].files.map((file: any) => file.name);
    expect(names).toHaveLength(7);
    expect(names).toContain("manifest-1.json");
    expect(exported.replies[0].files.at(-1).attachment.toString()).not.toContain("votes");
    post("F").archived = true;
    expect((await run(admin, "export")).replies[0].files).toHaveLength(7);
    expect(post("F").archived).toBe(true);
    discord.threads.delete(post("F").id);
    expect(text(await run(admin, "export"))).toContain(`#${f} screenshot unavailable`);

    // A second contest: a stuck forum post holds voting, and unconfirmed results are reconciled.
    at("2030-04-01T00:00:00Z");
    await run(admin, "setup", { name: "Recovery", forum: { id: FORUM }, deadline: "2030-04-10T00:00:00Z" });
    const contest = "Recovery";
    for (const [member, tag] of [[e1, "R1"], [e2, "R2"]] as const) {
      await run(member, "submit", { contest, title: `Base ${tag}`, link: layout(tag), image: discord.upload(tag) });
    }
    await run(admin, "voting", { contest, closes: "2030-04-17T00:00:00Z" });
    discord.faults.renameThread = true;
    expect(text(await run(e2, "edit", { contest, entry: 2, title: "Base R2b" }))).toContain("saved but");
    at("2030-04-10T00:00:00Z");
    expect(text(await run(judge, "vote", { contest }))).toContain("on hold");
    discord.faults.renameThread = false;
    expect(text(await run(admin, "resolve", { contest, entry: 2, action: "retry" }))).toContain("now matches");
    const ballot = await run(judge, "vote", { contest });
    const menu = controls(ballot.replies[0]).find((control) => control.options);
    await discord.component(judge, menu, [menu.options[0].value]);
    at("2030-04-17T00:00:00Z");
    for (const entry of [1, 2]) await run(judge, "audit", { contest, action: "complete", entry, errors: 0 });

    discord.faults.send = "lost";
    const lost = await run(admin, "publish", { contest, channel: { id: RESULTS_CHANNEL } });
    expect(text(await discord.component(admin, controls(lost.replies[0])[0]))).toContain("unconfirmed");
    expect(discord.messages).toHaveLength(1);
    discord.faults.send = "none";
    at("2030-04-17T00:03:00Z");
    expect(text(await run(admin, "reconcile", { contest, action: "discard" }))).toContain("Nothing changed");
    expect(text(await run(admin, "reconcile", { contest, action: "discard", confirm: true }))).toContain("Discarded");
    discord.faults.send = "delivered-unconfirmed";
    const again = await run(admin, "publish", { contest });
    expect(text(await discord.component(admin, controls(again.replies[0])[0]))).toContain("Published:");
    expect(discord.messages).toHaveLength(2);
  }, 60_000);
});
