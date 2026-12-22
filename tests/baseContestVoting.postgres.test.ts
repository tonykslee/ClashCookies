import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { BaseContestError } from "../src/services/BaseContestService";
import { BaseContestVotingService } from "../src/services/BaseContestVotingService";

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
        status: "PUBLISHED", threadId: `${name}-${guildId}-${n}`, starterMessageId: "m",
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
  afterAll(async () => {
    await clientA.$disconnect();
    await clientB.$disconnect();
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

  it("refuses entries that were not offered, are unpublished or belong to another contest", async () => {
    await open();
    const other = await seedContest(GUILD, "Spring", 1);
    await clientA.baseContestEntry.update({ where: { id: ids[4] }, data: { status: "PENDING" } });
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
    const { BaseContestService } = await import("../src/services/BaseContestService");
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
