import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";
import { BaseContest, runBaseContestCommand } from "../src/commands/BaseContest";
import {
  handleBaseContestComponent,
  isBaseContestEnabled,
  renderBallot,
  renderProgress,
} from "../src/commands/BaseContestVoting";
import { BASE_CONTEST_MAX_RESULT_PLACES, renderPublicResults } from "../src/services/BaseContestResultsService";
import { BaseContestError } from "../src/services/BaseContestService";
import { CommandPermissionService } from "../src/services/CommandPermissionService";

const GUILD = "123456789012345678";
const SECOND = "223456789012345678";
const OUTSIDE = "987654321098765432";

const event = {
  id: "ckevent1", name: "Winter", maxVotesPerMember: 3, voterRoleId: null,
  votingOpensAt: new Date("2030-03-10T00:00:00Z"), votingClosesAt: new Date("2030-03-17T00:00:00Z"),
} as any;
const entry = (n: number) => ({ id: `e${n}`, sequence: n, townHall: 15, title: `Base ${n}`, threadId: `${900 + n}` });
const ballot = (count: number, voted: string[] = []) =>
  ({ event, entries: Array.from({ length: count }, (_, i) => entry(i + 1)), votedEntryIds: voted, ownEntryCount: 0 });
const json = (payload: any) => JSON.parse(JSON.stringify(payload));
const controls = (payload: any) => json(payload).components.flatMap((row: any) => row.components);

function component(customId: string, extra: Record<string, unknown> = {}, admin = false) {
  return {
    customId,
    guildId: GUILD,
    user: { id: "v1" },
    member: { roles: ["r1"] },
    client: {},
    memberPermissions: { has: (f: bigint) => admin && f === PermissionFlagsBits.Administrator },
    reply: vi.fn(async () => undefined),
    deferUpdate: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
    ...extra,
  } as any;
}
const select = (values: string[], offered: string[]) =>
  component(`base-contest:vs:${event.id}:0`, { values, component: { options: offered.map((value) => ({ value })) } });
const service = () => ({
  getBallot: vi.fn(async () => ballot(3, ["e1"])),
  setVotes: vi.fn(async () => ({ added: 1, removed: 0, used: 1, limit: 3 })),
  getProgress: vi.fn(),
});
const allow = async () => true;

beforeEach(() => vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", `${GUILD}, ${SECOND}`));
afterEach(() => vi.unstubAllEnvs());

describe("base-contest rollout gate", () => {
  it("is off by default and enables only exactly listed test guilds", () => {
    expect(isBaseContestEnabled(GUILD)).toBe(true);
    expect(isBaseContestEnabled(SECOND)).toBe(true);
    expect(isBaseContestEnabled(OUTSIDE)).toBe(false);
    for (const bad of [undefined, "", "*", `${GUILD},*`, `${GUILD},`, Array(6).fill(GUILD).join(",")]) {
      vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", bad);
      expect(isBaseContestEnabled(GUILD)).toBe(false);
    }
  });

  it.each([OUTSIDE, null])("blocks the publish button in guild %s even for an administrator", async (guildId) => {
    const publish = vi.fn();
    const i = component(`base-contest:pub:${event.id}:${"a".repeat(20)}`, {}, true);
    i.guildId = guildId;
    await handleBaseContestComponent(i, { results: { publish } });
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([OUTSIDE, null])("blocks components in guild %s before any service call", async (guildId) => {
    const s = service();
    const i = select(["e2"], ["e2"]);
    i.guildId = guildId;
    await handleBaseContestComponent(i, { service: s, canUse: allow });
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(s.setVotes).not.toHaveBeenCalled();
    expect(s.getBallot).not.toHaveBeenCalled();
  });
});

describe("ballot controls", () => {
  it("shows the voter's choices, paginates, and never shows totals", () => {
    const first = renderBallot(ballot(12, ["e2"]), 0);
    const [menu, previous, next] = controls(first);
    expect(menu.options).toHaveLength(10);
    expect(menu.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual(["e2"]);
    expect(menu).toMatchObject({ min_values: 0, max_values: 3 });
    expect(previous.disabled).toBe(true);
    expect(next.custom_id).toBe(`base-contest:vn:${event.id}:1`);
    expect(first.content).toContain("Votes used: **1/3**");
    expect(first.content.length).toBeLessThanOrEqual(2000);
    expect(first.content).not.toMatch(/\d+ votes?\b/);
    expect(first.allowedMentions).toEqual({ parse: [] });
    expect(controls(renderBallot(ballot(12), 99))[0].options).toHaveLength(2);
    expect(controls(renderBallot(ballot(0), 0))).toHaveLength(1);
  });

  it("stays within the message limit with the longest titles", () => {
    const long = ballot(10);
    long.entries = long.entries.map((e) => ({ ...e, title: "*".repeat(80), threadId: "1".repeat(19) }));
    long.event = { ...event, name: "*".repeat(80) };
    expect(renderBallot(long, 0, "x".repeat(150)).content.length).toBeLessThanOrEqual(2000);
    const results = long.entries.map((e, n) => ({ ...e, ownerDiscordUserId: "1".repeat(19), votes: 9999, errors: 3, quarters: 9999, disqualified: false, rank: n + 1, tied: true, tieBroken: false, tiebreakOrder: null }));
    const closed = renderProgress(
      { event: long.event, phase: "closed", publishedEntries: 9999, voters: 9999, votesCast: 99999, results,
        unresolved: Array.from({ length: 99 }, () => ({ sequence: 9999, ownerDiscordUserId: "1".repeat(19), status: "PUBLISHED" as const })) }, 0);
    expect(closed.content.length).toBeLessThanOrEqual(2000);
  });

  it("saves only what the bot's message offered, as the caller, with the caller's roles", async () => {
    const s = service();
    const i = select(["e2"], ["e1", "e2"]);
    await handleBaseContestComponent(i, { service: s, canUse: allow });
    expect(s.setVotes).toHaveBeenCalledWith({
      guildId: GUILD, eventId: event.id, voterUserId: "v1", memberRoleIds: ["r1"],
      offeredEntryIds: ["e1", "e2"], selectedEntryIds: ["e2"],
    });
    expect(i.deferUpdate).toHaveBeenCalled();
    expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Your votes are saved.") }));
  });

  it("explains a refused vote and re-renders the real state", async () => {
    const s = service();
    s.setVotes.mockRejectedValue(new BaseContestError("VOTE_LIMIT_REACHED", "Limit."));
    const i = select(["e2"], ["e2"]);
    await handleBaseContestComponent(i, { service: s, canUse: allow });
    expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Nothing changed. Limit.") }));
    expect(controls(i.editReply.mock.calls[0][0])[0].options[0].default).toBe(true);
  });

  it("removes the controls once voting is over", async () => {
    const s = service();
    s.setVotes.mockRejectedValue(new BaseContestError("VOTING_CLOSED", "Voting has closed."));
    s.getBallot.mockRejectedValue(new BaseContestError("VOTING_CLOSED", "Voting has closed."));
    const i = select(["e2"], ["e2"]);
    await handleBaseContestComponent(i, { service: s, canUse: allow });
    expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
  });

  it("refuses a member whose command permission was withdrawn", async () => {
    const s = service();
    const i = select(["e2"], ["e2"]);
    await handleBaseContestComponent(i, { service: s, canUse: async () => false });
    expect(s.setVotes).not.toHaveBeenCalled();
    expect(i.editReply).not.toHaveBeenCalled();
    expect(i.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
  });

  it("lets only administrators page results", async () => {
    const s = service();
    s.getProgress.mockResolvedValue({ event, phase: "open", publishedEntries: 2, voters: 1, votesCast: 2, results: null, unresolved: [] });
    const denied = component(`base-contest:rf:${event.id}:0`);
    await handleBaseContestComponent(denied, { service: s });
    expect(s.getProgress).not.toHaveBeenCalled();
    const admin = component(`base-contest:rf:${event.id}:0`, {}, true);
    await handleBaseContestComponent(admin, { service: s });
    expect(s.getProgress).toHaveBeenCalledWith({ guildId: GUILD, eventId: event.id });
    expect(admin.editReply).toHaveBeenCalled();
  });
});

describe("organizer view", () => {
  it("fits the longest public results into one message", () => {
    const winners = Array.from({ length: BASE_CONTEST_MAX_RESULT_PLACES }, (_, i) => ({
      id: `e${i}`, sequence: 9999, townHall: 18, title: "*".repeat(80), threadId: "1".repeat(20), ownerDiscordUserId: "1".repeat(20),
      votes: 999999, errors: 0, quarters: 3999999, disqualified: false, rank: 10, tied: false, tieBroken: true, tiebreakOrder: 1,
    }));
    expect(renderPublicResults({ name: "*".repeat(80) }, winners).length).toBeLessThanOrEqual(2000);
  });

  it("shows participation while open and ranked totals after close", () => {
    const base = { event, publishedEntries: 2, voters: 1, votesCast: 2, unresolved: [] };
    const open = renderProgress({ ...base, phase: "open", results: null }, 0);
    expect(open.content).toContain("voters: 1 · votes cast: 2");
    expect(open.content).toContain("hidden until voting closes");
    const closed = renderProgress({
      ...base, phase: "closed",
      results: [{ ...entry(1), ownerDiscordUserId: "7", votes: 2, errors: 1, quarters: 6, disqualified: false, rank: 1, tied: false, tieBroken: false, tiebreakOrder: null }],
    }, 0);
    expect(closed.content).toContain("1. #1 TH15 Base 1 · <@7> · votes 2 · errors 1 · **1.5**");
    expect(closed.allowedMentions).toEqual({ parse: [] });
  });
});

describe("/base-contest voting subcommands", () => {
  function command(sub: string, opts: Record<string, any> = {}, admin = false) {
    return {
      guildId: GUILD, user: { id: "v1" }, client: {}, member: { roles: ["r1"] }, deferred: false, replied: false,
      memberPermissions: { has: (f: bigint) => admin && f === PermissionFlagsBits.Administrator },
      options: {
        getSubcommand: () => sub,
        getString: (n: string) => opts[n] ?? null,
        getInteger: (n: string) => opts[n] ?? null,
        getRole: () => opts.role ?? null,
      },
      deferReply: vi.fn(async function (this: any) { this.deferred = true; }),
      reply: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
    } as any;
  }
  const voting = () => ({
    configureVoting: vi.fn(async () => event),
    resolveVotingEvent: vi.fn(async () => event),
    getBallot: vi.fn(async () => ballot(2)),
    getProgress: vi.fn(async () => ({ event, phase: "open", publishedEntries: 0, voters: 0, votesCast: 0, results: null, unresolved: [] })),
  }) as any;

  it.each(["voting", "results", "resolve", "tiebreak", "publish", "reconcile", "export", "feature"])("refuses %s to non-administrators", async (sub) => {
    const v = voting();
    const i = command(sub, { closes: "2031-01-01T00:00:00Z" });
    await runBaseContestCommand(i, { voting: v });
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining("administrators") }));
    for (const fn of Object.values(v)) expect(fn).not.toHaveBeenCalled();
  });

  it("lets only judges audit, and requires an explicit error count to complete", async () => {
    const completeAudit = vi.fn();
    const denied = command("audit", { action: "complete", entry: 1, errors: 0 });
    await runBaseContestCommand(denied, { audits: { completeAudit } as any, canAudit: async () => false });
    expect(denied.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Only contest judges") }));
    const missing = command("audit", { action: "complete", entry: 1 });
    await runBaseContestCommand(missing, { audits: { completeAudit } as any, canAudit: async () => true });
    expect(missing.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("0 for a clean entry") }));
    expect(completeAudit).not.toHaveBeenCalled();
  });

  it("passes the organizer's window, limit and role", async () => {
    const v = voting();
    await runBaseContestCommand(
      command("voting", { closes: "2031-01-02T00:00:00Z", "votes-per-member": 5, role: { id: "r9" } }, true),
      { voting: v },
    );
    expect(v.configureVoting).toHaveBeenCalledWith({
      guildId: GUILD, contestName: null, closesAt: new Date("2031-01-02T00:00:00Z"), opensAt: null,
      maxVotesPerMember: 5, voterRoleId: "r9",
    });
  });

  it("tells the organizer which unresolved entries hold voting back", async () => {
    const v = voting();
    v.getProgress.mockResolvedValue({
      event, phase: "upcoming", publishedEntries: 1, voters: 0, votesCast: 0, results: null,
      unresolved: [{ sequence: 2, ownerDiscordUserId: "7", status: "PENDING" }],
    });
    const configured = command("voting", { closes: "2031-01-02T00:00:00Z" }, true);
    await runBaseContestCommand(configured, { voting: v });
    expect(configured.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("1 unresolved entry holds voting back") }));
    const results = command("results", {}, true);
    await runBaseContestCommand(results, { voting: v });
    expect(results.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("#2 by <@7> - never posted") }));
  });

  it("passes an organizer's resolution to the contest service", async () => {
    const resolveEntry = vi.fn(async () => ({ entry: { sequence: 2, threadId: null }, event }));
    const i = command("resolve", { entry: 2, action: "withdraw" }, true);
    await runBaseContestCommand(i, { service: { resolveEntry } as any });
    expect(resolveEntry).toHaveBeenCalledWith({ guildId: GUILD, contestName: null, sequence: 2, action: "withdraw" });
    expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Withdrew entry #2") }));
  });

  it("opens a private ballot for any member", async () => {
    const v = voting();
    const i = command("vote");
    await runBaseContestCommand(i, { voting: v });
    expect(i.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(v.getBallot).toHaveBeenCalledWith({ guildId: GUILD, eventId: event.id, voterUserId: "v1", memberRoleIds: ["r1"] });
  });

  it("warns that an export taken early or with missing entries is not a full final copy", async () => {
    const exportEntries = vi.fn(async () => ({
      event: { ...event, name: "Spring" }, page: 1, pages: 1, totalEntries: 2,
      takenAt: new Date("2030-03-01T00:00:00Z"), submissionsLocked: false, publishedSequences: [1, 3],
      notExported: [{ sequence: 2, reason: "not posted" }, { sequence: 4, reason: "withdrawn" }],
      outOfSync: [3], entries: [], files: [],
    }));
    const i = command("export", {}, true);
    await runBaseContestCommand(i, { results: { exportEntries } as any });
    const { content, files } = i.editReply.mock.calls[0][0];
    expect(content).toContain("not a final copy");
    expect(content).toContain("Not included: #2 (not posted), #4 (withdrawn)");
    expect(content).toContain("Forum post out of date: #3");
    const manifest = JSON.parse(files.at(-1).attachment.toString());
    expect(manifest).toMatchObject({
      takenAt: "2030-03-01T00:00:00.000Z", submissionsLocked: false, publishedSequences: [1, 3], outOfSync: [3],
      notExported: [{ sequence: 2, reason: "not posted" }, { sequence: 4, reason: "withdrawn" }],
    });
  });

  const handoffResult = {
    event: { ...event, name: "Spring" },
    entry: {
      sequence: 3, title: "Ring `of`\nFire type:ICE", townHall: 16, threadId: "555", ownerDiscordUserId: "7",
      layoutLink: "https://link.clashofclans.com/en?action=OpenLayout&id=TH16%3AWB%3AAAAA",
    },
  };

  it("gives the organizer the layout command to run, warns what it replaces and writes nothing", async () => {
    const featureHandoff = vi.fn(async () => handoffResult);
    const findCanonical = vi.fn(async () => ({ layoutRecord: { title: "Old base" } }));
    const i = command("feature", { entry: 3, type: "BASIC" }, true);
    await runBaseContestCommand(i, { results: { featureHandoff } as any, layouts: { findCanonical } as any });
    expect(featureHandoff).toHaveBeenCalledWith({ guildId: GUILD, contestName: null, sequence: 3 });
    expect(findCanonical).toHaveBeenCalledWith({ townhall: 16, type: "BASIC" });
    const { content } = i.editReply.mock.calls[0][0];
    expect(content).toContain(
      "/fwa layout link:https://link.clashofclans.com/en?action=OpenLayout&id=TH16%3AWB%3AAAAA type:BASIC title:Ring of Fire type -ICE",
    );
    expect(content).toContain("replaces the current TH16 BASIC layout");
    expect(content).toContain("every server");
    expect(content).toContain("<#555>");
  });

  it("says so when the layout slot is empty", async () => {
    const i = command("feature", { entry: 3, type: "ICE" }, true);
    await runBaseContestCommand(i, {
      results: { featureHandoff: vi.fn(async () => handoffResult) } as any,
      layouts: { findCanonical: vi.fn(async () => null) } as any,
    });
    expect(i.editReply.mock.calls[0][0].content).toContain("TH16 ICE is empty");
  });

  it("declares the voting subcommands with administrator-default organizer targets", async () => {
    expect(BaseContest.options!.map((o: any) => o.name)).toEqual(expect.arrayContaining(["voting", "vote", "results", "resolve", "audit", "tiebreak", "publish", "reconcile", "export", "feature"]));
    const permissions = new CommandPermissionService({ get: vi.fn(async () => null) } as any);
    const actor = { inGuild: () => true, guildId: GUILD, user: { id: "u" }, member: { roles: [] }, memberPermissions: { has: () => false } } as any;
    for (const target of ["base-contest:voting", "base-contest:results", "base-contest:resolve", "base-contest:tiebreak", "base-contest:publish", "base-contest:export", "base-contest:audit", "base-contest:reconcile", "base-contest:feature"]) {
      expect(await permissions.canUseAnyTarget([target], actor)).toBe(false);
    }
  });
});
