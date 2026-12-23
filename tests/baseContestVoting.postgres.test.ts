import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { PermissionFlagsBits } from "discord.js";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import {
  BaseContestError,
  BaseContestGateway,
  BaseContestService,
  ContestImage,
  ContestThreadRef,
  ContestThreadRender,
} from "../src/services/BaseContestService";
import { BaseContestVotingService } from "../src/services/BaseContestVotingService";
import { BaseContestAuditService } from "../src/services/BaseContestAuditService";
import {
  BaseContestResultsGateway,
  BaseContestResultsService,
  EXPORT_PAGE_FILES,
  ResultsNotSentError,
} from "../src/services/BaseContestResultsService";
import { handleResultsPublishButton, runResultsSubcommand } from "../src/commands/BaseContestResults";

/** Real-PostgreSQL voting scenarios with synthetic data; skipped unless BASE_CONTEST_VOTING_PG_TEST_URL is set. */
const databaseUrl = process.env.BASE_CONTEST_VOTING_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "base_contest_test");
  process.env.DATABASE_URL = databaseUrl;
}
const clientA = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const clientB = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const GUILD = "9000000000000001";
const OTHER_GUILD = "9000000000000009";
const SUBMIT_END = new Date("2030-03-10T00:00:00Z");
const CLOSE = new Date("2030-03-17T00:00:00Z");
let clock = new Date("2030-03-01T00:00:00Z");
let roleProblem: string | null = null;

const make = (client: PrismaClient = clientA) =>
  new BaseContestVotingService({
    prisma: client,
    gateway: { checkEligibleRole: async () => roleProblem },
    now: () => clock,
  });
const expectCode = async (promise: Promise<unknown>, code: string) => {
  const error = await promise.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(BaseContestError);
  expect((error as BaseContestError).code).toBe(code);
};

let eventId = "";
/** Entry ids by number; entry n is owned by "owner<n>". */
let ids: string[] = [];

async function seedContest(guildId: string, name: string, entries: number) {
  const event = await clientA.baseContestEvent.create({
    data: { guildId, name, forumChannelId: "f", submissionDeadline: SUBMIT_END, createdByDiscordUserId: "org", entryCounter: entries },
  });
  const made: string[] = [];
  for (let n = 1; n <= entries; n += 1) {
    const entry = await clientA.baseContestEntry.create({
      data: {
        eventId: event.id, sequence: n, ownerDiscordUserId: `owner${n}`, title: `Base ${n}`, layoutLink: "https://l",
        layoutId: `L${n}`, townHall: 14, imageFilename: "a.png", imageBytes: 1, imageSha256: "x",
        status: "PUBLISHED", threadId: `${name}-${guildId}-${n}`, starterMessageId: "m", syncedVersion: 1, syncedImageSha256: "x",
      },
    });
    made.push(entry.id);
  }
  return { id: event.id, entries: made };
}

const voter = (voterUserId: string, memberRoleIds: string[] = []) => ({ guildId: GUILD, eventId, voterUserId, memberRoleIds });
const ballot = (user: string, selected: number[], offered = [1, 2, 3, 4, 5], client = clientA) =>
  make(client).setVotes({
    ...voter(user),
    offeredEntryIds: offered.map((n) => ids[n - 1]),
    selectedEntryIds: selected.map((n) => ids[n - 1]),
  });
const votesBy = (user: string) => clientA.baseContestVote.count({ where: { eventId, voterDiscordUserId: user } });
const open = async (extra: Partial<Parameters<BaseContestVotingService["configureVoting"]>[0]> = {}) => {
  await make().configureVoting({ guildId: GUILD, closesAt: CLOSE, ...extra });
  clock = SUBMIT_END;
};

describe.skipIf(!databaseUrl)("base-contest voting on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(clientA, databaseUrl!, ["BaseContestVote", "BaseContestEntry", "BaseContestEvent"], "base_contest_test");
    clock = new Date("2030-03-01T00:00:00Z");
    roleProblem = null;
    ({ id: eventId, entries: ids } = await seedContest(GUILD, "Winter", 5));
  });

  it("is closed until an organizer configures a window, and defaults to 3 votes from the submission deadline", async () => {
    clock = SUBMIT_END;
    await expectCode(ballot("v1", [1]), "VOTING_NOT_CONFIGURED");
    await expectCode(make().getBallot(voter("v1")), "VOTING_NOT_CONFIGURED");
    clock = new Date("2030-03-01T00:00:00Z");
    const event = await make().configureVoting({ guildId: GUILD, closesAt: CLOSE });
    expect(event).toMatchObject({ maxVotesPerMember: 3, voterRoleId: null });
    expect(event.votingOpensAt).toEqual(SUBMIT_END);
    await expectCode(ballot("v1", [1]), "VOTING_NOT_OPEN");
  });

  it("opens inclusively and closes exclusively, to the millisecond", async () => {
    await make().configureVoting({ guildId: GUILD, closesAt: CLOSE });
    clock = new Date(SUBMIT_END.getTime() - 1);
    await expectCode(ballot("v1", [1]), "VOTING_NOT_OPEN");
    clock = SUBMIT_END;
    await ballot("v1", [1]);
    clock = new Date(CLOSE.getTime() - 1);
    await ballot("v1", [1, 2]);
    clock = CLOSE;
    await expectCode(ballot("v1", []), "VOTING_CLOSED");
    await expectCode(ballot("v2", [1]), "VOTING_CLOSED");
    await expectCode(make().getBallot(voter("v1")), "VOTING_CLOSED");
    expect(await votesBy("v1")).toBe(2);
  });

  it("rejects windows that overlap submissions, are inverted or are already past", async () => {
    for (const input of [
      { opensAt: new Date(SUBMIT_END.getTime() - 1), closesAt: CLOSE },
      { closesAt: SUBMIT_END },
      { opensAt: CLOSE, closesAt: CLOSE },
    ]) {
      await expectCode(make().configureVoting({ guildId: GUILD, ...input }), "INVALID_VOTING_WINDOW");
    }
    clock = new Date("2030-04-01T00:00:00Z");
    await expectCode(make().configureVoting({ guildId: GUILD, closesAt: CLOSE }), "INVALID_VOTING_WINDOW");
    for (const bad of [0, 26, 1.5]) {
      await expectCode(make().configureVoting({ guildId: GUILD, closesAt: CLOSE, maxVotesPerMember: bad }), "INVALID_LIMIT");
    }
  });

  it("locks rules as voting proceeds and everything once it closes", async () => {
    await open({ maxVotesPerMember: 2 });
    await expectCode(make().configureVoting({ guildId: GUILD, closesAt: CLOSE, opensAt: new Date("2030-03-11T00:00:00Z") }), "INVALID_VOTING_WINDOW");
    await ballot("v1", [1, 2]);
    await expectCode(make().configureVoting({ guildId: GUILD, closesAt: CLOSE, maxVotesPerMember: 1 }), "EVENT_LOCKED");
    await expectCode(make().configureVoting({ guildId: GUILD, closesAt: CLOSE, voterRoleId: "new-role" }), "EVENT_LOCKED");
    const raised = await make().configureVoting({ guildId: GUILD, closesAt: CLOSE, maxVotesPerMember: 4 });
    expect(raised.maxVotesPerMember).toBe(4);
    await ballot("v1", [1, 2, 3]);
    clock = CLOSE;
    await expectCode(make().configureVoting({ guildId: GUILD, closesAt: new Date("2030-05-01T00:00:00Z") }), "VOTING_CLOSED");
  });

  it("keeps one vote per entry per voter across repeats and concurrent deliveries", async () => {
    await open();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => ballot("v1", [1], [1, 2], i % 2 ? clientA : clientB)));
    expect(results.reduce((sum, r) => sum + r.added, 0)).toBe(1);
    expect(await votesBy("v1")).toBe(1);
    await ballot("v1", [1, 1]);
    expect(await votesBy("v1")).toBe(1);
    await expect(clientA.baseContestVote.create({ data: { eventId, entryId: ids[0], voterDiscordUserId: "v1" } })).rejects.toThrow();
  });

  it("holds the vote limit when one voter votes on separate pages concurrently", async () => {
    await open({ maxVotesPerMember: 2 });
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((n) => ballot("v1", [n], [n], n % 2 ? clientA : clientB)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    for (const r of results) if (r.status === "rejected") expect((r.reason as BaseContestError).code).toBe("VOTE_LIMIT_REACHED");
    expect(await votesBy("v1")).toBe(2);
  });

  it("gives every concurrent voter their own limit", async () => {
    await open();
    await Promise.all(Array.from({ length: 10 }, (_, i) => ballot(`v${i}`, [1, 2, 3], [1, 2, 3, 4, 5], i % 2 ? clientA : clientB)));
    expect(await clientA.baseContestVote.count({ where: { eventId } })).toBe(30);
  });

  it("lets a voter move and remove votes, leaving votes it was not shown alone", async () => {
    await open();
    await ballot("v1", [1, 2, 3]);
    await expectCode(ballot("v1", [4], [4, 5]), "VOTE_LIMIT_REACHED");
    expect(await ballot("v1", [4], [3, 4])).toMatchObject({ added: 1, removed: 1, used: 3 });
    expect(await ballot("v1", [], [1, 2])).toMatchObject({ removed: 2, used: 1 });
    expect((await make().getBallot(voter("v1"))).votedEntryIds).toEqual([ids[3]]);
  });

  it("refuses self-votes atomically and never offers the voter their own entry", async () => {
    await open();
    const view = await make().getBallot(voter("owner1"));
    expect(view.entries.map((e) => e.sequence)).toEqual([2, 3, 4, 5]);
    expect(view.ownEntryCount).toBe(1);
    await expectCode(ballot("owner1", [2, 1]), "SELF_VOTE");
    expect(await votesBy("owner1")).toBe(0);
  });

  it("refuses entries that were not offered, are withdrawn or belong to another contest", async () => {
    await open();
    const other = await seedContest(GUILD, "Spring", 1);
    await clientA.baseContestEntry.update({ where: { id: ids[4] }, data: { status: "WITHDRAWN" } });
    await expectCode(ballot("v1", [1], [2]), "ENTRY_NOT_FOUND");
    await expectCode(ballot("v1", [5]), "ENTRY_NOT_FOUND");
    await expectCode(make().setVotes({ ...voter("v1"), offeredEntryIds: other.entries, selectedEntryIds: other.entries }), "ENTRY_NOT_FOUND");
    await expect(clientA.baseContestVote.create({ data: { eventId, entryId: other.entries[0], voterDiscordUserId: "v1" } })).rejects.toThrow();
  });

  it("enforces the voter role on reading and writing, and @everyone removes it", async () => {
    await make().configureVoting({ guildId: GUILD, closesAt: CLOSE, voterRoleId: "role-v" });
    clock = SUBMIT_END;
    await expectCode(ballot("v1", [1]), "NOT_ELIGIBLE");
    await expectCode(make().getBallot(voter("v1", ["other"])), "NOT_ELIGIBLE");
    await make().setVotes({ ...voter("v1", ["role-v"]), offeredEntryIds: [ids[0]], selectedEntryIds: [ids[0]] });
    const event = await make().configureVoting({ guildId: GUILD, closesAt: CLOSE, voterRoleId: GUILD });
    expect(event.voterRoleId).toBeNull();
    await ballot("v2", [1]);
    roleProblem = "That role does not belong to this server.";
    await expectCode(make().configureVoting({ guildId: GUILD, closesAt: CLOSE, voterRoleId: "foreign" }), "ROLE_UNAVAILABLE");
  });

  it("isolates guilds: a contest id from another guild reads and writes nothing", async () => {
    await open();
    const foreign = { ...voter("v1"), guildId: OTHER_GUILD };
    await expectCode(make().getBallot(foreign), "EVENT_NOT_FOUND");
    await expectCode(make().setVotes({ ...foreign, offeredEntryIds: ids, selectedEntryIds: [ids[0]] }), "EVENT_NOT_FOUND");
    await expectCode(make().getProgress({ guildId: OTHER_GUILD, eventId }), "EVENT_NOT_FOUND");
    await expectCode(make().configureVoting({ guildId: OTHER_GUILD, contestName: "Winter", closesAt: CLOSE }), "EVENT_NOT_FOUND");
    expect(await clientA.baseContestVote.count()).toBe(0);
  });

  it("hides per-entry totals until the close, then ranks them with ties", async () => {
    await open();
    await ballot("v1", [1, 2, 3]);
    await ballot("v2", [2, 3]);
    await ballot("v3", [4]);
    const during = await make().getProgress({ guildId: GUILD, eventId });
    expect(during).toMatchObject({ phase: "open", voters: 3, votesCast: 6, publishedEntries: 5, results: null });
    clock = CLOSE;
    const after = await make().getProgress({ guildId: GUILD, eventId });
    expect(after.phase).toBe("closed");
    expect(after.results!.map((r) => [r.sequence, r.votes, r.rank, r.tied])).toEqual([
      [2, 2, 1, true], [3, 2, 1, true], [1, 1, 3, true], [4, 1, 3, true], [5, 0, 5, false],
    ]);
  });

  it("moves the submission deadline only while it stays at or before the voting window", async () => {
    await make().configureVoting({ guildId: GUILD, closesAt: CLOSE });
    const contests = new BaseContestService({
      prisma: clientA,
      gateway: { checkForum: async () => null } as never,
      now: () => clock,
    });
    const configure = (deadline: Date) =>
      contests.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: "f", deadline, actorUserId: "org" });
    await expectCode(configure(new Date("2030-03-11T00:00:00Z")), "INVALID_DEADLINE");
    await configure(new Date("2030-03-09T00:00:00Z"));
  });
});

/** A forum whose calls can be held open, so delayed publications and edits are reproducible. */
class GatedForum implements BaseContestGateway {
  threads = new Map<string, { entryId: string; name: string; content: string; image: string }>();
  failUpdate = false;
  private gates: Partial<Record<"create" | "update", { wait: Promise<void>; entered: () => void }>> = {};
  private made = 0;

  /** The next call of this kind blocks until `release`; `entered` resolves once it is blocked. */
  hold(kind: "create" | "update") {
    let release!: () => void;
    let entered!: () => void;
    const wait = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { entered = r; });
    this.gates[kind] = { wait, entered };
    return { entered: reached, release };
  }
  private async pass(kind: "create" | "update") {
    const gate = this.gates[kind];
    if (!gate) return;
    delete this.gates[kind];
    gate.entered();
    await gate.wait;
  }
  async checkForum() { return null; }
  async checkEligibleRole() { return null; }
  async findEntryThread({ entryId }: { entryId: string }): Promise<ContestThreadRef | null> {
    for (const [id, thread] of this.threads) if (thread.entryId === entryId) return { threadId: id, starterMessageId: id };
    return null;
  }
  async createEntryThread({ render, image }: { render: ContestThreadRender; image: ContestImage }) {
    await this.pass("create");
    const id = `t${(this.made += 1)}`;
    this.threads.set(id, { ...render, entryId: /Entry ID: (\S+)/.exec(render.content)![1], image: image.data.toString() });
    return { threadId: id, starterMessageId: id };
  }
  async updateEntryThread({ ref, render, image }: { ref: ContestThreadRef; render: ContestThreadRender; image?: ContestImage }) {
    await this.pass("update");
    if (this.failUpdate) throw new Error("boom");
    this.threads.set(ref.threadId, { ...this.threads.get(ref.threadId)!, ...render, ...(image ? { image: image.data.toString() } : {}) });
  }
  async deleteThread(threadId: string) { this.threads.delete(threadId); }
}

describe.skipIf(!databaseUrl)("base-contest ballot freeze on PostgreSQL", () => {
  const LATE = new Date(SUBMIT_END.getTime() + 60_000);
  const picture = (seed: string): ContestImage => ({ data: Buffer.from(`png-${seed}`), filename: `${seed}.png`, contentType: "image/png" });
  const entrant = (owner: string, tag: string) => ({
    guildId: GUILD, ownerUserId: owner, memberRoleIds: [] as string[], title: `Base ${tag}`,
    layoutLink: `https://link.clashofclans.com/en?action=OpenLayout&id=TH14%3AHV%3A${tag}`, image: picture(tag),
  });
  let forum = new GatedForum();
  const contests = (client: PrismaClient = clientA) => new BaseContestService({ prisma: client, gateway: forum, now: () => clock });
  const editOne = (change: { title?: string; image?: ContestImage }, client: PrismaClient = clientA) =>
    contests(client).edit({ guildId: GUILD, ownerUserId: "a", memberRoleIds: [], sequence: 1, ...change });
  const allEntries = () => clientA.baseContestEntry.findMany({ where: { eventId }, orderBy: { sequence: "asc" } });
  const voteFor = async (user: string, client: PrismaClient = clientA) => {
    const view = await make(client).getBallot(voter(user));
    const offeredEntryIds = view.entries.map((entry) => entry.id);
    await make(client).setVotes({ ...voter(user), offeredEntryIds, selectedEntryIds: offeredEntryIds.slice(0, 1) });
    return view.entries.map((entry) => entry.sequence);
  };
  /** A submission whose Discord post never completed: the reservation stays PENDING. */
  const interrupted = async (owner: string, tag: string) => {
    const gate = forum.hold("create");
    const running = contests().submit(entrant(owner, tag));
    running.catch(() => undefined);
    await gate.entered;
    return { running, release: gate.release };
  };
  const progress = () => make().getProgress({ guildId: GUILD, eventId });

  beforeEach(async () => {
    await resetDisposableDatabase(clientA, databaseUrl!, ["BaseContestVote", "BaseContestEntry", "BaseContestEvent"], "base_contest_test");
    clock = new Date("2030-03-01T00:00:00Z");
    forum = new GatedForum();
    ({ event: { id: eventId } } = await contests().configureEvent({
      guildId: GUILD, name: "Winter", forumChannelId: "f", deadline: SUBMIT_END, actorUserId: "org",
    }));
    await contests().submit(entrant("a", "A"));
    await make().configureVoting({ guildId: GUILD, closesAt: CLOSE });
  });

  it("holds the ballot for an unfinished publication and only finishes it with the accepted content", async () => {
    const first = await interrupted("b", "B");
    clock = LATE;
    await expectCode(make().getBallot(voter("v1")), "VOTING_ON_HOLD");
    await expectCode(make().setVotes({ ...voter("v1"), offeredEntryIds: [], selectedEntryIds: [] }), "VOTING_ON_HOLD");
    expect((await progress()).unresolved).toEqual([{ sequence: 2, ownerDiscordUserId: "b", status: "PENDING" }]);
    await expectCode(contests().submit({ ...entrant("b", "B"), title: "Changed" }), "DEADLINE_PASSED");
    await expectCode(contests().submit({ ...entrant("b", "B"), image: picture("other") }), "DEADLINE_PASSED");
    // The first attempt's claim goes stale; the identical resubmission takes over.
    const resumed = await contests(clientB).submit(entrant("b", "B"));
    expect(resumed).toMatchObject({ outcome: "resumed", entry: { status: "PUBLISHED", title: "Base B" } });
    expect(await voteFor("v1")).toEqual([1, 2]);
    first.release();
    await first.running;
    expect([...forum.threads.values()].map((t) => t.name)).toEqual(["#1 TH14 - Base A", "#2 TH14 - Base B"]);
    await expectCode(editOne({ title: "Too late" }), "DEADLINE_PASSED");
    await expectCode(contests().submit(entrant("c", "C")), "DEADLINE_PASSED");
    expect((await allEntries()).map((e) => e.title)).toEqual(["Base A", "Base B"]);
  });

  it("refuses votes while a publication is in flight, then shows every voter the same roster", async () => {
    const pending = await interrupted("b", "B");
    clock = SUBMIT_END;
    const early = await Promise.allSettled([voteFor("v1"), voteFor("v2", clientB)]);
    for (const result of early) expect(result).toMatchObject({ status: "rejected", reason: { code: "VOTING_ON_HOLD" } });
    const racing = Promise.allSettled(Array.from({ length: 6 }, (_, i) => voteFor(`r${i}`, i % 2 ? clientA : clientB)));
    pending.release();
    await pending.running;
    for (const result of await racing) {
      if (result.status === "fulfilled") expect(result.value).toEqual([1, 2]);
      else expect(result.reason).toMatchObject({ code: "VOTING_ON_HOLD" });
    }
    expect(await voteFor("v3")).toEqual([1, 2]);
  });

  it("rewrites an adopted thread that still shows replaced content", async () => {
    const stale = entrant("b", "B");
    const reserved = await interrupted("b", "B");
    const row = (await allEntries())[1];
    forum.threads.set("orphan", { entryId: row.id, name: "#2 old", content: "old", image: "png-old" });
    clock = new Date(clock.getTime() + 120_000);
    await contests(clientB).submit({ ...stale, title: "Newer" });
    expect(forum.threads.get("orphan")).toMatchObject({ name: "#2 TH14 - Newer", image: "png-B" });
    reserved.release();
    await reserved.running;
    expect([...forum.threads.keys()].sort()).toEqual(["orphan", "t1"]);
  });

  it("keeps an unsynced edit off the ballot until the thread shows the accepted screenshot", async () => {
    forum.failUpdate = true;
    await expectCode(editOne({ title: "Final", image: picture("new") }), "SYNC_FAILED");
    forum.failUpdate = false;
    clock = SUBMIT_END;
    await expectCode(voteFor("v1"), "VOTING_ON_HOLD");
    await expectCode(editOne({}), "SYNC_FAILED");
    await expectCode(editOne({ image: picture("sneaky") }), "DEADLINE_PASSED");
    await expectCode(contests().resolveEntry({ guildId: GUILD, sequence: 1, action: "retry" }), "SYNC_FAILED");
    await expectCode(voteFor("v1"), "VOTING_ON_HOLD");
    await editOne({ image: picture("new") });
    expect(forum.threads.get("t1")).toMatchObject({ name: "#1 TH14 - Final", image: "png-new" });
    expect(await voteFor("v1")).toEqual([1]);
  });

  it("lets an organizer retry a text sync, and refuses to touch a healthy entry", async () => {
    forum.failUpdate = true;
    await expectCode(editOne({ title: "Final" }), "SYNC_FAILED");
    forum.failUpdate = false;
    await expectCode(contests().resolveEntry({ guildId: GUILD, sequence: 1, action: "retry" }), "EVENT_LOCKED");
    clock = SUBMIT_END;
    await contests().resolveEntry({ guildId: GUILD, sequence: 1, action: "retry" });
    expect(forum.threads.get("t1")!.name).toBe("#1 TH14 - Final");
    expect(await voteFor("v1")).toEqual([1]);
    for (const action of ["retry", "withdraw"] as const) {
      await expectCode(contests().resolveEntry({ guildId: GUILD, sequence: 1, action }), "ENTRY_RESOLVED");
    }
  });

  it("serializes thread writes, so a delayed edit cannot overwrite a newer one", async () => {
    const gate = forum.hold("update");
    const slow = editOne({ title: "Older" });
    await gate.entered;
    await expectCode(editOne({ title: "Newer" }, clientB), "SYNC_FAILED");
    gate.release();
    await slow;
    clock = SUBMIT_END;
    await expectCode(voteFor("v1"), "VOTING_ON_HOLD");
    await editOne({});
    expect(forum.threads.get("t1")!.name).toBe("#1 TH14 - Newer");
    expect(await voteFor("v1")).toEqual([1]);
  });

  it("flags a write that outlived its claim and may have replaced newer content", async () => {
    const gate = forum.hold("update");
    const slow = editOne({ title: "Older" });
    slow.catch(() => undefined);
    await gate.entered;
    clock = new Date(clock.getTime() + 120_000);
    await editOne({ title: "Newer" }, clientB);
    gate.release();
    await expectCode(slow, "SYNC_FAILED");
    expect(forum.threads.get("t1")!.name).toBe("#1 TH14 - Older");
    clock = SUBMIT_END;
    await expectCode(voteFor("v1"), "VOTING_ON_HOLD");
    await editOne({});
    expect(forum.threads.get("t1")!.name).toBe("#1 TH14 - Newer");
    expect(await voteFor("v1")).toEqual([1]);
  });

  it("withdraws an unfinished entry, and a publication that arrives later stays off the ballot", async () => {
    const pending = await interrupted("b", "B");
    clock = LATE;
    await expectCode(contests().resolveEntry({ guildId: OTHER_GUILD, contestName: "Winter", sequence: 2, action: "withdraw" }), "EVENT_NOT_FOUND");
    await expectCode(contests().resolveEntry({ guildId: GUILD, sequence: 2, action: "retry" }), "ENTRY_PENDING");
    await contests(clientB).resolveEntry({ guildId: GUILD, sequence: 2, action: "withdraw" });
    expect(await voteFor("v1")).toEqual([1]);
    pending.release();
    await expectCode(pending.running, "ENTRY_WITHDRAWN");
    expect([...forum.threads.keys()]).toEqual(["t1"]);
    await expectCode(contests().submit(entrant("b", "B")), "ENTRY_WITHDRAWN");
    expect(await voteFor("v2")).toEqual([1]);
  });

  it("never withdraws an entry once votes exist, even if its thread needs another sync", async () => {
    clock = SUBMIT_END;
    await voteFor("v1");
    await clientA.baseContestEntry.updateMany({ where: { eventId, sequence: 1 }, data: { syncedVersion: 0 } });
    await expectCode(contests().resolveEntry({ guildId: GUILD, sequence: 1, action: "withdraw" }), "EVENT_LOCKED");
    await contests().resolveEntry({ guildId: GUILD, sequence: 1, action: "retry" });
    expect(await voteFor("v2")).toEqual([1]);
  });

  it("lets organizers move a window that passed on hold, but not one that has votes", async () => {
    forum.failUpdate = true;
    await expectCode(editOne({ title: "Final" }), "SYNC_FAILED");
    forum.failUpdate = false;
    clock = new Date(CLOSE.getTime() + 1000);
    const opensAt = new Date("2030-03-20T00:00:00Z");
    const closesAt = new Date("2030-03-27T00:00:00Z");
    const moved = await make().configureVoting({ guildId: GUILD, opensAt, closesAt });
    expect(moved).toMatchObject({ votingOpensAt: opensAt, votingClosesAt: closesAt });
    await editOne({});
    clock = opensAt;
    await voteFor("v1");
    clock = closesAt;
    await expectCode(make().configureVoting({ guildId: GUILD, closesAt: new Date("2030-05-01T00:00:00Z") }), "VOTING_CLOSED");
  });
});

/** A results channel and the forum screenshots, with the Discord failures that matter for publishing once. */
class FakeResultsDiscord implements BaseContestResultsGateway {
  messages: Array<{ id: string; channelId: string; content: string; nonce: string }> = [];
  screenshots = new Map<string, Buffer>();
  problem: string | null = null;
  /** `lost`: delivered but unconfirmed; `dropped`: unconfirmed and not delivered; `refused`: definitely not sent. */
  next: "lost" | "dropped" | "refused" | null = null;
  searchFails = false;
  channelDeleted = false;
  readFails = false;
  private made = 0;

  private gate: { wait: Promise<void>; entered: () => void } | null = null;

  /** The next send blocks until `release`; `entered` resolves once it is blocked. */
  holdSend() {
    let release!: () => void;
    let entered!: () => void;
    const wait = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { entered = r; });
    this.gate = { wait, entered };
    return { entered: reached, release };
  }
  private checkGate: { wait: Promise<void>; entered: () => void } | null = null;
  private verifyGate: { wait: Promise<void>; entered: () => void } | null = null;
  private static gate() {
    let release!: () => void;
    let entered!: () => void;
    const wait = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { entered = r; });
    return { held: { wait, entered }, control: { entered: reached, release } };
  }
  /** Stall the next channel check, which happens between claiming an attempt and sending it. */
  holdCheck() { const g = FakeResultsDiscord.gate(); this.checkGate = g.held; return g.control; }
  holdVerify() { const g = FakeResultsDiscord.gate(); this.verifyGate = g.held; return g.control; }
  private async stall(key: "checkGate" | "verifyGate") {
    const gate = this[key];
    this[key] = null;
    if (gate) {
      gate.entered();
      await gate.wait;
    }
  }
  async checkResultsChannel() { await this.stall("checkGate"); return this.channelDeleted ? "The results channel is missing." : this.problem; }
  async sendResults({ channelId, content, nonce }: { channelId: string; content: string; nonce: string }) {
    const mode = this.next;
    this.next = null;
    const gate = this.gate;
    this.gate = null;
    if (gate) {
      gate.entered();
      await gate.wait;
    }
    if (mode === "refused") throw new ResultsNotSentError("missing permissions");
    if (mode === "dropped") throw new Error("timeout");
    const id = String(200_000_000_000_000_000n + BigInt((this.made += 1)));
    this.messages.push({ id, channelId, content, nonce });
    if (mode === "lost") throw new Error("timeout");
    return { messageId: id };
  }
  async findResults({ channelId, content }: { channelId: string; content: string; since: Date }) {
    if (this.channelDeleted) return null;
    if (this.searchFails) throw new Error("search incomplete");
    const found = this.messages.find((m) => m.channelId === channelId && m.content === content);
    return found ? { messageId: found.id } : null;
  }
  async verifyResults({ channelId, messageId, content }: { channelId: string; messageId: string; content: string }) {
    await this.stall("verifyGate");
    if (this.readFails) throw new Error("outage");
    return this.messages.some((m) => m.id === messageId && m.channelId === channelId && m.content === content);
  }
  async deleteResults({ messageId }: { messageId: string }) {
    this.messages = this.messages.filter((m) => m.id !== messageId);
  }
  async readScreenshot({ threadId }: { threadId: string }) {
    if (this.readFails) throw new Error("outage");
    return this.screenshots.get(threadId) ?? null;
  }
}

describe.skipIf(!databaseUrl)("base-contest final results on PostgreSQL", () => {
  let discord = new FakeResultsDiscord();
  const results = (client: PrismaClient = clientA) => new BaseContestResultsService({ prisma: client, gateway: discord, now: () => clock });
  const preview = (extra: { channelId?: string; places?: number } = { channelId: "results" }) =>
    results().preview({ guildId: GUILD, ...extra });
  const order = (...sequences: number[]) => results().setTiebreak({ guildId: GUILD, sequences });
  const publish = (digest: string, client: PrismaClient = clientA) =>
    results(client).publish({ guildId: GUILD, eventId, digest, actorUserId: "org" });
  const stored = () => clientA.baseContestEvent.findUniqueOrThrow({ where: { id: eventId } });
  const later = () => { clock = new Date(clock.getTime() + 120_000); };
  const audits = (client: PrismaClient = clientA) => new BaseContestAuditService({ prisma: client, now: () => clock });
  const target = (sequence: number) => ({ guildId: GUILD, sequence, judgeUserId: "judge" });
  /** Record `errors` findings (none for a clean entry) and complete the review. */
  const audit = async (sequence: number, errors = 0) => {
    for (let n = 1; n <= errors; n += 1) await audits().addViolation({ ...target(sequence), rule: `R${n}`, explanation: "seen" });
    return audits().completeAudit({ ...target(sequence), errors });
  };
  const auditAll = async (errors: Record<number, number> = {}) => {
    for (const n of [1, 2, 3, 4, 5]) await audit(n, errors[n] ?? 0);
  };
  const reconcile = (action: "adopt" | "discard", message?: string, client: PrismaClient = clientA) =>
    results(client).reconcile({ guildId: GUILD, action, message, actorUserId: "org" });
  const discard = (client: PrismaClient = clientA) =>
    results(client).reconcile({ guildId: GUILD, action: "discard", confirm: true, actorUserId: "org" });
  const attempts = () => clientA.baseContestResultsAttempt.findMany({ orderBy: { startedAt: "asc" } });
  /** What a sender that died right after claiming leaves behind: the event claim and its attempt row. */
  const crashedAfterClaim = async (content: string) => {
    await clientA.baseContestResultsAttempt.create({
      data: { id: "crashed", eventId, channelId: "results", content, startedAt: clock, startedByDiscordUserId: "org" },
    });
    await clientA.baseContestEvent.update({
      where: { id: eventId },
      data: { resultsContent: content, resultsClaimToken: "crashed", resultsClaimedAt: clock, resultsAttemptedAt: clock },
    });
  };
  /** An attempt whose send is stalled past its claim, then discarded by an organizer. */
  const stalledThenDiscarded = async () => {
    const shown = await ready();
    const gate = discord.holdSend();
    const stalled = publish(shown.digest);
    stalled.catch(() => undefined);
    await gate.entered;
    later();
    await discard(clientB);
    return { shown, stalled, release: gate.release };
  };
  /** Votes: #2 and #3 get two, #1 and #4 one, #5 none; then voting closes. */
  const finishVoting = async () => {
    await open();
    await ballot("v1", [1, 2, 3]);
    await ballot("v2", [2, 3]);
    await ballot("v3", [4]);
    clock = CLOSE;
    await auditAll();
  };
  const ready = async () => {
    await finishVoting();
    await order(3, 2);
    await order(4, 1);
    const shown = await preview();
    if (shown.state !== "ready") throw new Error(`unexpected ${shown.state}`);
    return shown;
  };

  beforeEach(async () => {
    await resetDisposableDatabase(clientA, databaseUrl!, ["BaseContestResultsAttempt", "BaseContestViolation", "BaseContestVote", "BaseContestEntry", "BaseContestEvent"], "base_contest_test");
    clock = new Date("2030-03-01T00:00:00Z");
    discord = new FakeResultsDiscord();
    ({ id: eventId, entries: ids } = await seedContest(GUILD, "Winter", 5));
  });
  afterAll(async () => {
    await clientA.$disconnect();
    await clientB.$disconnect();
  });

  it("reveals nothing and accepts no order until voting closes", async () => {
    await open();
    await ballot("v1", [1]);
    clock = new Date(CLOSE.getTime() - 1);
    await expectCode(preview(), "VOTING_NOT_CLOSED");
    await expectCode(order(1, 2), "VOTING_NOT_CLOSED");
    await expectCode(publish("0".repeat(20)), "VOTING_NOT_CLOSED");
    expect((await stored()).resultsChannelId).toBeNull();
  });

  it("lists the ties that decide announced places, and accepts only one complete tie at a time", async () => {
    await finishVoting();
    expect(await preview()).toMatchObject({ state: "ties", ties: [{ quarters: 8, errors: 0, sequences: [2, 3] }, { quarters: 4, errors: 0, sequences: [1, 4] }] });
    for (const bad of [[2], [2, 1], [2, 3, 1], [2, 2], [2, 9]]) await expectCode(order(...bad), "INVALID_TIEBREAK");
    expect(await preview({ places: 2 })).toMatchObject({ state: "ties", ties: [{ quarters: 8 }] });
    expect((await order(3, 2)).places).toEqual([{ sequence: 3, rank: 1 }, { sequence: 2, rank: 2 }]);
    const shown = await preview({});
    expect(shown.state).toBe("ready");
    const progress = await make().getProgress({ guildId: GUILD, eventId });
    expect(progress.results!.map((r) => [r.sequence, r.rank, r.tied, r.tieBroken])).toEqual([
      [3, 1, false, true], [2, 2, false, true], [1, 3, true, false], [4, 3, true, false], [5, 5, false, false],
    ]);
  });

  it("previews the exact message in the organizer's order, omitting places and unvoted entries", async () => {
    const shown = await ready();
    const lines = shown.content.split("\n").slice(2);
    expect(lines.map((line) => /^\*\*(\d)\.\*\* Base (\d)/.exec(line)!.slice(1, 3).join(":"))).toEqual(["1:3", "2:2", "3:4"]);
    expect(discord.messages).toEqual([]);
    const all = await preview({ places: 10 });
    expect(all.state === "ready" && all.content).not.toContain("Base 5");
  });

  it("posts the previewed message once across concurrent clicks and later retries", async () => {
    const shown = await ready();
    const gate = discord.holdSend();
    const first = publish(shown.digest);
    await gate.entered;
    // A second organizer click while the first send is still in flight must not send.
    await expectCode(publish(shown.digest, clientB), "RESULTS_PENDING");
    gate.release();
    expect((await first).outcome).toBe("published");
    later();
    expect((await publish(shown.digest)).outcome).toBe("already-published");
    expect(discord.messages.map((m) => [m.channelId, m.content])).toEqual([["results", shown.content]]);
    discord.messages = [];
    await publish(shown.digest);
    expect(discord.messages).toEqual([]);
    expect(await preview({})).toMatchObject({ state: "published" });
    await expectCode(preview({ channelId: "elsewhere" }), "RESULTS_LOCKED");
    await expectCode(order(2, 3), "RESULTS_LOCKED");
    await expectCode(make().configureVoting({ guildId: GUILD, closesAt: new Date("2030-05-01T00:00:00Z") }), "VOTING_CLOSED");
  });

  it("refuses a preview that no longer matches", async () => {
    const shown = await ready();
    await order(2, 3);
    await expectCode(publish(shown.digest), "RESULTS_CHANGED");
    expect(discord.messages).toEqual([]);
  });

  it("adopts a delivered message whose confirmation was lost", async () => {
    const shown = await ready();
    discord.next = "lost";
    expect((await publish(shown.digest)).outcome).toBe("published");
    expect(discord.messages).toHaveLength(1);
    expect((await stored()).resultsMessageId).toBe("200000000000000001");
  });

  it("never resends an unconfirmed post, even after a complete search finds nothing", async () => {
    const shown = await ready();
    discord.next = "dropped";
    await expectCode(publish(shown.digest), "RESULTS_UNCONFIRMED");
    await expectCode(publish(shown.digest), "RESULTS_PENDING");
    await expectCode(reconcile("discard"), "RESULTS_PENDING");
    await expectCode(order(2, 3), "RESULTS_LOCKED");
    await expectCode(preview({ channelId: "elsewhere" }), "RESULTS_LOCKED");
    await expectCode(audits().addViolation({ ...target(1), rule: "late", explanation: "no" }), "RESULTS_LOCKED");
    expect(await preview({})).toMatchObject({ state: "pending", digest: shown.digest });
    later();
    for (const searchFails of [false, true]) {
      discord.searchFails = searchFails;
      await expectCode(publish(shown.digest), "RESULTS_UNCONFIRMED");
    }
    expect(discord.messages).toEqual([]);
    discord.searchFails = false;
    expect(await reconcile("discard")).toMatchObject({ outcome: "needs-confirmation", search: "none" });
    const outcomes = await Promise.allSettled([discard(), discard(clientB)]);
    expect(outcomes.some((o) => o.status === "fulfilled" && o.value.outcome === "discarded")).toBe(true);
    expect(discord.messages).toEqual([]);
    await publish(shown.digest);
    expect(discord.messages).toHaveLength(1);
  });

  it("recovers a post sent just before a crash without sending again", async () => {
    const shown = await ready();
    await crashedAfterClaim(shown.content);
    discord.messages.push({ id: "100000000000000001", channelId: "results", content: shown.content, nonce: "n" });
    later();
    await publish(shown.digest, clientB);
    expect(discord.messages).toHaveLength(1);
    expect((await stored()).resultsMessageId).toBe("100000000000000001");
  });

  it("does not send after a crash that happened before the send", async () => {
    const shown = await ready();
    await crashedAfterClaim(shown.content);
    later();
    await expectCode(publish(shown.digest), "RESULTS_UNCONFIRMED");
    expect(discord.messages).toEqual([]);
  });

  it("adopts only a verified message the organizer names", async () => {
    const shown = await ready();
    discord.next = "dropped";
    await expectCode(publish(shown.digest), "RESULTS_UNCONFIRMED");
    later();
    discord.searchFails = true;
    discord.messages.push(
      { id: "100000000000000002", channelId: "results", content: "something else", nonce: "n" },
      { id: "100000000000000003", channelId: "results", content: shown.content, nonce: "n" },
    );
    for (const bad of [undefined, "abc", "100000000000000002", `https://discord.com/channels/${OTHER_GUILD}/results/100000000000000003`]) {
      await expectCode(reconcile("adopt", bad), "RESULTS_UNCONFIRMED");
    }
    discord.readFails = true;
    await expectCode(reconcile("adopt", "100000000000000003"), "RESULTS_UNCONFIRMED");
    discord.readFails = false;
    expect((await reconcile("adopt", "100000000000000003")).outcome).toBe("published");
    expect((await discard()).outcome).toBe("already-published");
    expect((await stored()).resultsMessageId).toBe("100000000000000003");
  });

  it("removes a stalled sender's message after the organizer discarded and republished", async () => {
    const shown = await ready();
    const gate = discord.holdSend();
    const stalled = publish(shown.digest);
    await gate.entered;
    later();
    await discard(clientB);
    await publish(shown.digest, clientB);
    gate.release();
    expect((await stalled).outcome).toBe("already-published");
    expect(discord.messages.map((m) => m.id)).toEqual([(await stored()).resultsMessageId]);
  });

  it("releases the attempt when Discord definitely refused it", async () => {
    const shown = await ready();
    discord.next = "refused";
    await expectCode(publish(shown.digest), "RESULTS_CHANNEL");
    expect(await stored()).toMatchObject({ resultsContent: null, resultsAttemptedAt: null, resultsMessageId: null });
    discord.next = "dropped";
    await expectCode(publish(shown.digest), "RESULTS_UNCONFIRMED");
    later();
    discord.channelDeleted = true;
    await discard();
    discord.channelDeleted = false;
    const moved = await preview({ channelId: "new-results" });
    if (moved.state !== "ready") throw new Error(moved.state);
    await publish(moved.digest);
    expect(discord.messages.map((m) => m.channelId)).toEqual(["new-results"]);
  });

  it("audits only the locked revision, with an explicit zero for a clean entry", async () => {
    await open();
    clock = new Date(SUBMIT_END.getTime() - 1);
    await expectCode(audit(1), "AUDIT_NOT_OPEN");
    clock = SUBMIT_END;
    expect((await audits().getOverview({ guildId: GUILD })).unaudited).toEqual([1, 2, 3, 4, 5]);
    const added = await audits().addViolation({ ...target(1), rule: "No open centre", explanation: "North side" });
    expect(added).toMatchObject({ errors: null, violations: [{ number: 1, entryVersion: 1, judgeDiscordUserId: "judge" }] });
    await expectCode(audits().addViolation({ ...target(1), rule: "No open centre", explanation: "North side" }), "INVALID_AUDIT");
    await expectCode(audits().addViolation({ ...target(1), rule: " ", explanation: "x" }), "INVALID_AUDIT");
    await expectCode(audits().completeAudit({ ...target(1), errors: 0 }), "INVALID_AUDIT");
    expect((await audits().completeAudit({ ...target(1), errors: 1 })).errors).toBe(1);
    expect((await audits().removeViolation({ ...target(1), number: 1 })).errors).toBeNull();
    expect(await clientA.baseContestViolation.findMany()).toMatchObject([{ removedByDiscordUserId: "judge" }]);
    expect((await audits().completeAudit({ ...target(1), errors: 0 })).errors).toBe(0);

    const contests = new BaseContestService({ prisma: clientA, gateway: {} as never, now: () => clock });
    await expectCode(
      contests.edit({ guildId: GUILD, ownerUserId: "owner1", memberRoleIds: [], sequence: 1, title: "Changed" }),
      "DEADLINE_PASSED",
    );
    // An audit of any other revision does not count.
    await clientA.baseContestEntry.update({ where: { id: ids[0] }, data: { version: 2, syncedVersion: 2 } });
    expect((await audits().getEntryAudit({ guildId: GUILD, sequence: 1 })).errors).toBeNull();
  });

  it("keeps concurrent findings distinct and hides audits from other guilds", async () => {
    clock = SUBMIT_END;
    await Promise.all(Array.from({ length: 6 }, (_, i) =>
      audits(i % 2 ? clientA : clientB).addViolation({ ...target(1), rule: `R${i}`, explanation: "seen" })));
    expect((await audits().getEntryAudit({ guildId: GUILD, sequence: 1 })).violations.map((v) => v.number)).toEqual([1, 2, 3, 4, 5, 6]);
    await expectCode(audits().addViolation({ ...target(1), guildId: OTHER_GUILD, rule: "x", explanation: "y" }), "EVENT_NOT_FOUND");
    await expectCode(audits().getOverview({ guildId: OTHER_GUILD, contestName: "Winter" }), "EVENT_NOT_FOUND");
    await expectCode(results().reconcile({ guildId: OTHER_GUILD, contestName: "Winter", action: "discard", confirm: true, actorUserId: "x" }), "EVENT_NOT_FOUND");
  });

  it("blocks results until every eligible entry is audited and synchronized", async () => {
    await open();
    await ballot("v1", [1]);
    clock = CLOSE;
    await auditAll();
    await clientA.baseContestEntry.update({ where: { id: ids[1] }, data: { syncedVersion: 0 } });
    await expectCode(audits().addViolation({ ...target(2), rule: "x", explanation: "y" }), "AUDIT_NOT_OPEN");
    expect(await preview()).toMatchObject({ state: "blocked", unsynced: [2], unaudited: [] });
    await clientA.baseContestEntry.update({ where: { id: ids[1] }, data: { syncedVersion: 1 } });
    const shown = await preview({});
    if (shown.state !== "ready") throw new Error(shown.state);
    await audits().addViolation({ ...target(3), rule: "x", explanation: "y" });
    expect(await preview({})).toMatchObject({ state: "blocked", unaudited: [3] });
    await expectCode(publish(shown.digest), "RESULTS_CHANGED");
    await expectCode(order(1, 2), "AUDIT_INCOMPLETE");
    // A withdrawn entry is not eligible, so it needs no audit.
    await clientA.baseContestEntry.update({ where: { id: ids[2] }, data: { status: "WITHDRAWN" } });
    expect(await preview({})).toMatchObject({ state: "ready" });
    expect(discord.messages).toEqual([]);
  });

  it("ranks by adjusted score, then fewer errors, and disqualifies at four", async () => {
    await open();
    for (const user of ["v1", "v2", "v3"]) await ballot(user, [1, 3, 4]);
    await ballot("v4", [1, 3, 2]);
    await ballot("v5", [2, 5]);
    clock = CLOSE;
    await auditAll({ 1: 2, 3: 4, 4: 1, 5: 3 });
    const shown = await preview({ channelId: "results", places: 10 });
    if (shown.state !== "ready") throw new Error(shown.state);
    expect(shown.standings.split("\n")).toEqual([
      "1. #4 · votes 3 · errors 1 · adjusted 2.25",
      "2. #2 · votes 2 · errors 0 · adjusted 2",
      "3. #1 · votes 4 · errors 2 · adjusted 2",
      "4. #5 · votes 1 · errors 3 · adjusted 0.25",
      "DQ #3 · votes 4 · errors 4 · adjusted disqualified",
    ]);
    expect(shown.content).not.toContain("Base 3");
    expect(shown.content).toContain("2.25 points");
    const top = await preview({ places: 3 });
    expect(top.state === "ready" && top.content).not.toContain("Base 5");
  });

  it("asks for a manual order only for what adjusted score and errors leave tied, and drops it when an audit changes", async () => {
    await finishVoting();
    await audit(2, 2);
    await audit(3, 2);
    // #2 and #3: two votes, two errors = 1 point each, behind nobody but tied with each other after the clean 1-pointers.
    expect(await preview()).toMatchObject({
      state: "ties",
      ties: [{ quarters: 4, errors: 0, sequences: [1, 4] }, { quarters: 4, errors: 2, sequences: [2, 3] }],
    });
    await expectCode(order(1, 2), "INVALID_TIEBREAK");
    expect((await order(3, 2)).places).toEqual([{ sequence: 3, rank: 3 }, { sequence: 2, rank: 4 }]);
    expect((await order(2, 3)).places).toEqual([{ sequence: 2, rank: 3 }, { sequence: 3, rank: 4 }]);
    await audit(5, 1);
    expect(await clientA.baseContestEntry.count({ where: { eventId, tiebreakOrder: { not: null } } })).toBe(0);
  });

  it("requires confirmation to discard when the search was incomplete, and keeps the attempt", async () => {
    const shown = await ready();
    discord.next = "dropped";
    await expectCode(publish(shown.digest), "RESULTS_UNCONFIRMED");
    later();
    discord.searchFails = true;
    expect(await reconcile("discard")).toMatchObject({ outcome: "needs-confirmation", search: "incomplete" });
    expect((await stored()).resultsContent).toBe(shown.content);
    expect((await discard()).outcome).toBe("discarded");
    expect(await attempts()).toMatchObject([{
      status: "DISCARDED", content: shown.content, channelId: "results", discardedByDiscordUserId: "org", discardSearch: "incomplete",
    }]);
  });

  it("ignores a late response after a discard when an audit has since changed the result", async () => {
    const { shown, stalled, release } = await stalledThenDiscarded();
    await audit(3, 1);
    release();
    await expectCode(stalled, "RESULTS_CHANGED");
    expect(await stored()).toMatchObject({ resultsContent: null, resultsMessageId: null, resultsPublishedAt: null });
    await expectCode(reconcile("adopt", "200000000000000001"), "RESULTS_CHANGED");
    // Only the two clean one-point entries are still tied.
    await order(4, 1);
    const next = await preview({});
    if (next.state !== "ready") throw new Error(next.state);
    expect(next.content).not.toBe(shown.content);
    expect(next.late).toEqual([{ channelId: "results", messageId: "200000000000000001" }]);
    await publish(next.digest);
    expect(discord.messages.map((m) => m.content)).toEqual([next.content]);
  });

  it("ignores a late response after a discard when the channel has since changed", async () => {
    const { stalled, release } = await stalledThenDiscarded();
    const moved = await preview({ channelId: "new-results" });
    if (moved.state !== "ready") throw new Error(moved.state);
    release();
    await expectCode(stalled, "RESULTS_CHANGED");
    expect((await stored()).resultsMessageId).toBeNull();
    await publish(moved.digest);
    expect(discord.messages.map((m) => m.channelId)).toEqual(["new-results"]);
    expect((await stored()).resultsChannelId).toBe("new-results");
  });

  it("lets a newer pending attempt keep its own identity against an older late response", async () => {
    const { shown, stalled, release } = await stalledThenDiscarded();
    discord.next = "dropped";
    await expectCode(publish(shown.digest), "RESULTS_UNCONFIRMED");
    release();
    await expectCode(stalled, "RESULTS_CHANGED");
    expect(await stored()).toMatchObject({ resultsMessageId: null, resultsContent: shown.content });
    expect((await attempts()).map((a) => a.status)).toEqual(["DISCARDED", "SENDING"]);
  });

  it("can adopt a late post of a discarded attempt only while it is still exactly current", async () => {
    const { stalled, release } = await stalledThenDiscarded();
    release();
    await expectCode(stalled, "RESULTS_CHANGED");
    expect((await reconcile("adopt", "200000000000000001")).outcome).toBe("published");
    expect((await stored()).resultsMessageId).toBe("200000000000000001");
    expect(discord.messages).toHaveLength(1);
  });

  it("sends nothing for an attempt discarded before its send", async () => {
    const shown = await ready();
    const gate = discord.holdCheck();
    const stalled = publish(shown.digest);
    stalled.catch(() => undefined);
    await gate.entered;
    later();
    await discard(clientB);
    gate.release();
    await expectCode(stalled, "RESULTS_CHANGED");
    expect(discord.messages).toEqual([]);
  });

  /** A delivered but unrecorded post: the search fails, so only a named adopt can find it. */
  const unrecorded = async () => {
    const shown = await ready();
    discord.searchFails = true;
    discord.next = "lost";
    await expectCode(publish(shown.digest), "RESULTS_UNCONFIRMED");
    later();
    return { shown, messageId: discord.messages[0].id };
  };

  it("does not let an adopt that lost to a discard record anything", async () => {
    const { messageId } = await unrecorded();
    const gate = discord.holdVerify();
    const adopting = reconcile("adopt", messageId);
    adopting.catch(() => undefined);
    await gate.entered;
    expect((await discard(clientB)).outcome).toBe("discarded");
    gate.release();
    await expectCode(adopting, "RESULTS_CHANGED");
    expect(await stored()).toMatchObject({ resultsMessageId: null, resultsContent: null });
    expect((await attempts())[0]).toMatchObject({ status: "DISCARDED", messageId });
  });

  it("settles concurrent adopt and discard one way, with matching history", async () => {
    const { messageId } = await unrecorded();
    await Promise.allSettled([reconcile("adopt", messageId), discard(clientB), reconcile("adopt", messageId, clientB), discard()]);
    const event = await stored();
    const [attempt] = await attempts();
    if (event.resultsMessageId) {
      expect(event).toMatchObject({ resultsMessageId: messageId });
      expect(attempt.status).toBe("PUBLISHED");
    } else {
      expect(event.resultsContent).toBeNull();
      expect(attempt.status).toBe("DISCARDED");
    }
    expect(discord.messages).toHaveLength(1);
  });

  it("refuses a judge's own entry for add, remove and complete", async () => {
    await open();
    clock = SUBMIT_END;
    await audits().addViolation({ ...target(1), rule: "R", explanation: "seen" });
    const own = { ...target(1), judgeUserId: "owner1" };
    await expectCode(audits().addViolation({ ...own, rule: "Other", explanation: "x" }), "SELF_AUDIT");
    await expectCode(audits().removeViolation({ ...own, number: 1 }), "SELF_AUDIT");
    await expectCode(audits().completeAudit({ ...own, errors: 1 }), "SELF_AUDIT");
    const seen = await audits().getEntryAudit({ guildId: GUILD, sequence: 1 });
    expect(seen).toMatchObject({ errors: null, violations: [{ rule: "R" }] });
    // The same judge may still review someone else's entry.
    expect((await audits().completeAudit({ ...own, sequence: 2, errors: 0 })).errors).toBe(0);
    expect((await audits().completeAudit({ ...target(1), errors: 1 })).errors).toBe(1);
  });

  it("needs a channel and votes, and ignores other guilds", async () => {
    await open();
    clock = CLOSE;
    await expectCode(preview({}), "RESULTS_CHANNEL");
    expect(await preview()).toMatchObject({ state: "blocked", unaudited: [1, 2, 3, 4, 5] });
    await auditAll();
    await expectCode(preview(), "NO_VOTES");
    await expectCode(results().preview({ guildId: OTHER_GUILD, eventId, channelId: "results" }), "EVENT_NOT_FOUND");
    await expectCode(results().publish({ guildId: OTHER_GUILD, eventId, digest: "0".repeat(20), actorUserId: "x" }), "EVENT_NOT_FOUND");
  });

  it("publishes through the organizer command and button, for administrators only", async () => {
    await finishVoting();
    await order(3, 2);
    await order(4, 1);
    const options = { contest: null, places: null } as Record<string, unknown>;
    const command = {
      guildId: GUILD,
      options: { getString: (n: string) => options[n] ?? null, getInteger: () => null, getChannel: () => ({ id: "results" }) },
      editReply: vi.fn(async () => undefined),
    } as any;
    await runResultsSubcommand("publish", command, results());
    const reply = command.editReply.mock.calls[0][0];
    const customId = reply.components[0].toJSON().components[0].custom_id as string;
    expect(customId.length).toBeLessThanOrEqual(100);
    const click = (admin: boolean) => ({
      customId, guildId: GUILD, user: { id: "org" }, client: {},
      memberPermissions: { has: (f: bigint) => admin && f === PermissionFlagsBits.Administrator },
      reply: vi.fn(async () => undefined), deferUpdate: vi.fn(async () => undefined), editReply: vi.fn(async () => undefined),
    }) as any;
    await handleResultsPublishButton(click(false), results());
    expect(discord.messages).toEqual([]);
    const admin = click(true);
    await handleResultsPublishButton(admin, results());
    expect(discord.messages.map((m) => m.content)).toEqual([reply.embeds[0].description]);
    expect(admin.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Published:"), components: [] }));
  });

  it("says whether an export is final and which entries it leaves out", async () => {
    ({ id: eventId, entries: ids } = await seedContest(GUILD, "Spring", 4));
    await clientA.baseContestEntry.update({ where: { id: ids[1] }, data: { status: "PENDING", threadId: null, starterMessageId: null } });
    await clientA.baseContestEntry.update({ where: { id: ids[2] }, data: { version: 2 } });
    await clientA.baseContestEntry.update({ where: { id: ids[3] }, data: { status: "WITHDRAWN" } });
    clock = new Date(SUBMIT_END.getTime() - 1);
    const early = await results().exportEntries({ guildId: GUILD, contestName: "Spring", page: 1 });
    expect(early).toMatchObject({
      takenAt: clock,
      submissionsLocked: false,
      publishedSequences: [1, 3],
      notExported: [{ sequence: 2, reason: "not posted" }, { sequence: 4, reason: "withdrawn" }],
      outOfSync: [3],
    });
    expect(early.entries.map((entry) => entry.revision)).toEqual([1, 2]);
    clock = SUBMIT_END;
    expect((await results().exportEntries({ guildId: GUILD, contestName: "Spring", page: 1 })).submissionsLocked).toBe(true);
  });

  it("hands a published, eligible entry to the layout command and nothing earlier or disqualified", async () => {
    const handoff = (sequence: number, guildId = GUILD) => results().featureHandoff({ guildId, sequence });
    await expectCode(handoff(1), "RESULTS_NOT_PUBLISHED");
    const shown = await ready();
    await publish(shown.digest);
    expect(await handoff(1)).toMatchObject({ entry: { sequence: 1, title: "Base 1", townHall: 14, layoutLink: "https://l" } });
    await expectCode(handoff(99), "ENTRY_NOT_FOUND");
    await expectCode(handoff(1, OTHER_GUILD), "EVENT_NOT_FOUND");
    await clientA.baseContestEntry.updateMany({ where: { eventId, sequence: 1 }, data: { auditedErrorCount: 4 } });
    await expectCode(handoff(1), "ENTRY_DISQUALIFIED");
  });

  it("exports screenshots in bounded pages and reports missing or changed ones", async () => {
    const image = Buffer.from("real-png");
    const hash = createHash("sha256").update(new Uint8Array(image)).digest("hex");
    ({ id: eventId } = await seedContest(GUILD, "Spring", EXPORT_PAGE_FILES + 1));
    await clientA.baseContestEntry.updateMany({ where: { eventId }, data: { imageSha256: hash } });
    discord.screenshots.set(`Spring-${GUILD}-1`, image);
    discord.screenshots.set(`Spring-${GUILD}-2`, Buffer.from("edited"));
    const first = await results().exportEntries({ guildId: GUILD, contestName: "Spring", page: 1 });
    expect(first).toMatchObject({ page: 1, pages: 2, totalEntries: EXPORT_PAGE_FILES + 1 });
    expect(first.entries.slice(0, 3).map((e) => e.screenshot)).toEqual(["ok", "changed", "unavailable"]);
    expect(first.files.map((f) => f.name)).toEqual(["entry-1.png", "entry-2.png"]);
    expect(JSON.stringify(first.entries)).not.toContain("votes");
    expect((await results().exportEntries({ guildId: GUILD, contestName: "Spring", page: 99 })).entries).toHaveLength(1);
    discord.readFails = true;
    await expect(results().exportEntries({ guildId: GUILD, contestName: "Spring", page: 1 })).rejects.toThrow("outage");
  });
});
