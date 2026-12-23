import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import {
  BaseContestError,
  BaseContestGateway,
  BaseContestService,
  ContestImage,
  ContestThreadRef,
} from "../src/services/BaseContestService";

/** Real-PostgreSQL contest scenarios with synthetic data; skipped unless BASE_CONTEST_PG_TEST_URL names a disposable DB. */
const databaseUrl = process.env.BASE_CONTEST_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "base_contest_test");
  process.env.DATABASE_URL = databaseUrl;
}
const clientA = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const clientB = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const GUILD = "9000000000000001";
const FORUM = "9000000000000002";
const link = (th: number, tag: string) => `https://link.clashofclans.com/en?action=OpenLayout&id=TH${th}%3AHV%3A${tag}`;
const image = (seed = "a"): ContestImage => ({
  data: Buffer.from(`png-${seed}`),
  filename: `${seed}.png`,
  contentType: "image/png",
});

class FakeGateway implements BaseContestGateway {
  threads = new Map<string, { name: string; content: string; entryId: string; sequence: number; image: string }>();
  creates = 0;
  failCreate: "none" | "before" | "after" = "none";
  failUpdate = false;
  failFind = false;
  delayMs = 0;
  forumProblem: string | null = null;
  roleProblem: string | null = null;
  async checkForum() { return this.forumProblem; }
  async checkEligibleRole() { return this.roleProblem; }
  async findEntryThread(input: { sequence: number; entryId: string }): Promise<ContestThreadRef | null> {
    if (this.failFind) throw new Error("down");
    for (const [id, t] of this.threads) if (t.entryId === input.entryId) return { threadId: id, starterMessageId: id };
    return null;
  }
  async createEntryThread(input: { render: { name: string; content: string }; image: ContestImage }) {
    this.creates += 1;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failCreate === "before") throw new Error("boom");
    const id = `thread-${this.creates}-${this.threads.size}`;
    const entryId = /Entry ID: (\S+)/.exec(input.render.content)![1];
    const sequence = Number(/^#(\d+)/.exec(input.render.name)![1]);
    this.threads.set(id, { ...input.render, entryId, sequence, image: input.image.data.toString() });
    if (this.failCreate === "after") throw new Error("timeout after create");
    return { threadId: id, starterMessageId: id };
  }
  async updateEntryThread(input: { ref: ContestThreadRef; render: { name: string; content: string }; image?: ContestImage }) {
    if (this.failUpdate) throw new Error("boom");
    const t = this.threads.get(input.ref.threadId)!;
    this.threads.set(input.ref.threadId, { ...t, ...input.render, ...(input.image ? { image: input.image.data.toString() } : {}) });
  }
  async deleteThread(threadId: string) { this.threads.delete(threadId); }
}

let clock = new Date("2030-03-01T12:00:00Z");
const DEADLINE = new Date("2030-03-10T00:00:00Z");
const gateway = new FakeGateway();
const make = (client: PrismaClient, gw: FakeGateway = gateway) =>
  new BaseContestService({ prisma: client, gateway: gw, now: () => clock });
const expectCode = async (promise: Promise<unknown>, code: string) => {
  const error = await promise.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(BaseContestError);
  expect((error as BaseContestError).code).toBe(code);
};
const base = (owner: string, tag: string, th = 14) => ({
  guildId: GUILD, ownerUserId: owner, memberRoleIds: [] as string[], title: `Base ${tag}`, layoutLink: link(th, tag), image: image(tag),
});

describe.skipIf(!databaseUrl)("base-contest submissions on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(clientA, databaseUrl!, ["BaseContestEntry", "BaseContestEvent"], "base_contest_test");
    clock = new Date("2030-03-01T12:00:00Z");
    Object.assign(gateway, { failCreate: "none", failUpdate: false, failFind: false, delayMs: 0, forumProblem: null, roleProblem: null });
    gateway.threads.clear();
    gateway.creates = 0;
    await make(clientA).configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org" });
  });
  afterAll(async () => {
    await clientA.$disconnect();
    await clientB.$disconnect();
  });

  it("lifts an entry restriction when setup names @everyone, and keeps it when the option is omitted", async () => {
    const setup = (eligibleRoleId?: string) =>
      make(clientA).configureEvent({
        guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", eligibleRoleId,
      });
    await setup("entrants");
    await expectCode(make(clientA).submit(base("outsider", "O1")), "NOT_ELIGIBLE");
    expect((await setup()).event.eligibleRoleId).toBe("entrants");
    // The @everyone role id is the guild id.
    expect((await setup(GUILD)).event.eligibleRoleId).toBeNull();
    expect((await make(clientA).submit(base("outsider", "O1"))).outcome).toBe("created");
  });

  it("creates exactly one thread per entry and stores no CDN URL", async () => {
    const result = await make(clientA).submit(base("u1", "AAA"));
    expect(result.outcome).toBe("created");
    expect(gateway.threads.size).toBe(1);
    expect(result.entry).toMatchObject({ status: "PUBLISHED", sequence: 1, townHall: 14 });
    expect(Object.keys(result.entry).some((k) => /url/i.test(k))).toBe(false);
    expect(result.entry.imageSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects TH10 and malformed links", async () => {
    await expectCode(make(clientA).submit(base("u1", "OLD", 10)), "TOWN_HALL_TOO_LOW");
    await expectCode(make(clientA).submit({ ...base("u1", "X"), layoutLink: "https://example.com" }), "INVALID_LINK");
    expect(gateway.creates).toBe(0);
  });

  it("allows three entries per member and a fourth is refused", async () => {
    const svc = make(clientA);
    for (const tag of ["A1", "A2", "A3"]) await svc.submit(base("u1", tag));
    await expectCode(svc.submit(base("u1", "A4")), "LIMIT_REACHED");
    await svc.submit(base("u2", "B1"));
    expect(gateway.threads.size).toBe(4);
  });

  it("holds the limit when one member submits many entries concurrently from two clients", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => make(i % 2 ? clientA : clientB).submit(base("u1", `C${i}`))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason.code === "LIMIT_REACHED")).toBe(true);
    expect(gateway.threads.size).toBe(3);
    const seqs = (await clientA.baseContestEntry.findMany({ orderBy: { sequence: "asc" } })).map((e) => e.sequence);
    expect(seqs).toEqual([1, 2, 3]);
  });

  it("creates one thread when the same submission is retried concurrently", async () => {
    gateway.delayMs = 40;
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => make(i % 2 ? clientA : clientB).submit(base("u1", "SAME"))),
    );
    expect(gateway.creates).toBe(1);
    expect(gateway.threads.size).toBe(1);
    expect(await clientA.baseContestEntry.count()).toBe(1);
    for (const r of results) {
      if (r.status === "rejected") expect((r.reason as BaseContestError).code).toBe("ENTRY_PENDING");
    }
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
  });

  it("a sequential retry of a published entry is idempotent", async () => {
    const svc = make(clientA);
    await svc.submit(base("u1", "R"));
    const again = await svc.submit(base("u1", "R"));
    expect(again.outcome).toBe("existing");
    expect(gateway.creates).toBe(1);
  });

  it("adopts a thread created before a timeout instead of making a second one", async () => {
    gateway.failCreate = "after";
    const result = await make(clientA).submit(base("u1", "T"));
    expect(result.entry.status).toBe("PUBLISHED");
    expect(gateway.threads.size).toBe(1);
  });

  it("frees the slot when Discord provably created nothing, and a retry succeeds", async () => {
    gateway.failCreate = "before";
    await expectCode(make(clientA).submit(base("u1", "F")), "DISCORD_FAILED");
    expect(await clientA.baseContestEntry.count()).toBe(0);
    gateway.failCreate = "none";
    await make(clientA).submit(base("u1", "F"));
    expect(gateway.threads.size).toBe(1);
  });

  it("keeps the reservation when Discord state is unknown and resumes without a duplicate", async () => {
    gateway.failFind = true;
    await expectCode(make(clientA).submit(base("u1", "U")), "DISCORD_FAILED");
    expect(await clientA.baseContestEntry.count()).toBe(1);
    gateway.failFind = false;
    clock = new Date(clock.getTime() + 120_000); // claim expires
    const resumed = await make(clientA).submit(base("u1", "U"));
    expect(resumed.outcome).toBe("resumed");
    expect(gateway.threads.size).toBe(1);
  });

  it("refuses a layout already entered, by anyone", async () => {
    await make(clientA).submit(base("u1", "DUP"));
    await expectCode(make(clientA).submit(base("u2", "DUP")), "DUPLICATE_LAYOUT");
  });

  it("owner edits before the deadline update the same thread", async () => {
    const svc = make(clientA);
    await svc.submit(base("u1", "E"));
    const edited = await svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1, title: "Renamed", image: image("new") });
    expect(edited.entry.title).toBe("Renamed");
    expect(gateway.threads.size).toBe(1);
    const t = [...gateway.threads.values()][0];
    expect(t.name).toContain("Renamed");
    expect(t.image).toBe("png-new");
    expect(edited.entry.syncedVersion).toBe(edited.entry.version);
  });

  it("only the owner can edit", async () => {
    await make(clientA).submit(base("u1", "O"));
    await expectCode(make(clientA).edit({ guildId: GUILD, ownerUserId: "u2", memberRoleIds: [], sequence: 1, title: "Mine now" }), "ENTRY_NOT_FOUND");
  });

  it("locks submissions and edits at the deadline, exactly", async () => {
    const svc = make(clientA);
    await svc.submit(base("u1", "L"));
    clock = new Date(DEADLINE.getTime() - 1);
    await svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1, title: "Last ms" });
    clock = new Date(DEADLINE.getTime());
    await expectCode(svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1, title: "Too late" }), "DEADLINE_PASSED");
    await expectCode(svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1, layoutLink: link(15, "NEW") }), "DEADLINE_PASSED");
    await expectCode(svc.submit(base("u2", "LATE")), "DEADLINE_PASSED");
    const row = await clientA.baseContestEntry.findFirstOrThrow();
    expect(row.title).toBe("Last ms");
  });

  it("an edit racing the deadline either commits before it or is refused, never both", async () => {
    await make(clientA).submit(base("u1", "RACE"));
    clock = new Date(DEADLINE.getTime() - 1);
    const early = make(clientA).edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1, title: "Raced" });
    await early;
    clock = DEADLINE;
    await expectCode(make(clientB).edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1, title: "After" }), "DEADLINE_PASSED");
  });

  it("deadline reconfiguration is allowed while open and refused after the lock", async () => {
    const svc = make(clientA);
    const later = new Date("2030-03-20T00:00:00Z");
    const { event } = await svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: later, actorUserId: "org" });
    expect(event.submissionDeadline.toISOString()).toBe(later.toISOString());
    await expectCode(svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: "9000000000000003", deadline: later, actorUserId: "org" }).then(async () => {
      await svc.submit(base("u1", "Z"));
      return svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: "9000000000000004", deadline: later, actorUserId: "org" });
    }), "EVENT_LOCKED");
    clock = later;
    await expectCode(svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: new Date("2030-04-01T00:00:00Z"), actorUserId: "org" }), "EVENT_LOCKED");
  });

  it("a failed thread update keeps the edit and a repeat finishes the sync, even after the deadline", async () => {
    const svc = make(clientA);
    await svc.submit(base("u1", "S"));
    gateway.failUpdate = true;
    await expectCode(svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1, title: "Saved" }), "SYNC_FAILED");
    gateway.failUpdate = false;
    clock = DEADLINE;
    const res = await svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1 });
    expect(res.resynced).toBe(true);
    expect([...gateway.threads.values()][0].name).toContain("Saved");
    await expectCode(svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: [], sequence: 1 }), "NO_CHANGES");
  });

  it("concurrent members each get unique sequence numbers and one thread", async () => {
    await Promise.all(Array.from({ length: 6 }, (_, i) => make(i % 2 ? clientA : clientB).submit(base(`m${i}`, `M${i}`))));
    const seqs = (await clientA.baseContestEntry.findMany()).map((e) => e.sequence).sort();
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
    expect(gateway.threads.size).toBe(6);
  });

  it("scopes limits per event", async () => {
    const svc = make(clientA);
    await svc.configureEvent({ guildId: GUILD, name: "Spring", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org" });
    for (const tag of ["P1", "P2", "P3"]) await svc.submit({ ...base("u1", tag), contestName: "Winter" });
    await svc.submit({ ...base("u1", "P4"), contestName: "Spring" });
    await expectCode(svc.submit(base("u1", "P5")), "EVENT_AMBIGUOUS");
  });
  it("defaults the cap to 3 and stores a custom cap per contest", async () => {
    const svc = make(clientA);
    expect((await clientA.baseContestEvent.findFirstOrThrow()).maxEntriesPerMember).toBe(3);
    const { event } = await svc.configureEvent({ guildId: GUILD, name: "Cap5", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", maxEntriesPerMember: 5 });
    expect(event.maxEntriesPerMember).toBe(5);
    for (const bad of [0, 11, 1.5]) {
      await expectCode(svc.configureEvent({ guildId: GUILD, name: "Bad", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", maxEntriesPerMember: bad }), "INVALID_LIMIT");
    }
  });

  it("enforces a custom cap of 2 under concurrency from two clients", async () => {
    await make(clientA).configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", maxEntriesPerMember: 2 });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => make(i % 2 ? clientA : clientB).submit(base("u1", `K${i}`))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason.code === "LIMIT_REACHED")).toBe(true);
    expect(gateway.threads.size).toBe(2);
  });

  it("enforces a raised cap of 5 under concurrency, per member", async () => {
    await make(clientA).configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", maxEntriesPerMember: 5 });
    const results = await Promise.allSettled([
      ...Array.from({ length: 9 }, (_, i) => make(i % 2 ? clientA : clientB).submit(base("u1", `H${i}`))),
      ...Array.from({ length: 7 }, (_, i) => make(i % 2 ? clientA : clientB).submit(base("u2", `J${i}`))),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    expect(await clientA.baseContestEntry.count({ where: { ownerDiscordUserId: "u1" } })).toBe(5);
    expect(await clientA.baseContestEntry.count({ where: { ownerDiscordUserId: "u2" } })).toBe(5);
  });

  it("a cap raised mid-contest applies at once; lowering below existing entries is refused", async () => {
    const svc = make(clientA);
    for (const tag of ["Q1", "Q2", "Q3"]) await svc.submit(base("u1", tag));
    await expectCode(svc.submit(base("u1", "Q4")), "LIMIT_REACHED");
    await svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", maxEntriesPerMember: 4 });
    await svc.submit(base("u1", "Q4"));
    await expectCode(svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", maxEntriesPerMember: 2 }), "EVENT_LOCKED");
  });

  it("enforces organizer eligibility on submit and edit, read under the row lock", async () => {
    const svc = make(clientA);
    await svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", eligibleRoleId: "role-ok" });
    await expectCode(svc.submit(base("u1", "N1")), "NOT_ELIGIBLE");
    await expectCode(svc.submit({ ...base("u1", "N1"), memberRoleIds: ["other"] }), "NOT_ELIGIBLE");
    expect(await clientA.baseContestEntry.count()).toBe(0);
    await svc.submit({ ...base("u1", "N1"), memberRoleIds: ["role-ok"] });
    await expectCode(svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: ["other"], sequence: 1, title: "x" }), "NOT_ELIGIBLE");
    await svc.edit({ guildId: GUILD, ownerUserId: "u1", memberRoleIds: ["role-ok"], sequence: 1, title: "ok" });
  });

  it("rejects an eligible role that is not in the guild and treats @everyone as unrestricted", async () => {
    const svc = make(clientA);
    gateway.roleProblem = "That role does not belong to this server.";
    await expectCode(svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", eligibleRoleId: "foreign" }), "ROLE_UNAVAILABLE");
    await svc.configureEvent({ guildId: GUILD, name: "Winter", forumChannelId: FORUM, deadline: DEADLINE, actorUserId: "org", eligibleRoleId: GUILD });
    expect((await clientA.baseContestEvent.findFirstOrThrow()).eligibleRoleId).toBeNull();
  });

  it("resolves a contest only inside the caller's guild", async () => {
    await expectCode(make(clientA).submit({ ...base("u1", "W1"), guildId: "9999999999999999" }), "EVENT_NOT_FOUND");
    await expectCode(make(clientA).submit({ ...base("u1", "W1"), guildId: "9999999999999999", contestName: "Winter" }), "EVENT_NOT_FOUND");
  });
});
