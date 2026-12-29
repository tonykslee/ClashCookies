import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformFeaturePolicy } from "../src/services/platformPolicy/PlatformFeaturePolicy";
import { FEATURES } from "../src/services/platformPolicy/featureCatalog";

const OWNER = "100000000000000001";
const TESTER = "100000000000000002";
const MEMBER = "100000000000000003";
const PRIMARY = "200000000000000001";
const TEST_SERVER = "200000000000000002";
const OTHER = "200000000000000003";

type Row = { version: number; document: unknown };
type RuntimeWrite = { appliedVersion: number; appliedAt: Date | null; heartbeatAt: Date; refusal: string | null };

/** Stands in for the two Prisma delegates the reader uses. */
function fakeDb() {
  const state = { row: null as Row | null, fail: false, documentReads: 0, runtime: [] as RuntimeWrite[] };
  const db = {
    platformPolicyState: {
      async findUnique(args: { select?: { document?: boolean } }) {
        if (state.fail) throw new Error("database down");
        if (args.select?.document) state.documentReads += 1;
        return state.row && structuredClone(state.row);
      },
    },
    platformPolicyRuntime: {
      async upsert(args: { create: RuntimeWrite & { id: number } }) {
        const { id: _id, ...write } = args.create;
        state.runtime.push(write);
      },
    },
  };
  return { state, db: db as never };
}

const document = (stages: Record<string, string> = {}) => ({
  stages: { ...Object.fromEntries(Object.entries(FEATURES).map(([id, f]) => [id, f.initialStage])), ...stages },
  testServers: [TEST_SERVER],
  testers: [TESTER],
});

const primary = { guildId: PRIMARY, userId: MEMBER, isPrimary: true };
const testServer = { guildId: TEST_SERVER, userId: MEMBER, isPrimary: false };
const other = { guildId: OTHER, userId: MEMBER, isPrimary: false };

let clock: number;
let fake: ReturnType<typeof fakeDb>;
let policy: PlatformFeaturePolicy;
const save = (version: number, stages: Record<string, string> = {}) => {
  fake.state.row = { version, document: document(stages) };
};

beforeEach(() => {
  clock = Date.parse("2026-12-29T00:00:00Z");
  fake = fakeDb();
  policy = new PlatformFeaturePolicy({ db: fake.db, now: () => clock, ownerId: () => OWNER, isActive: () => true });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("feature decisions", () => {
  it("is unmanaged for every feature while no policy was ever saved", async () => {
    await policy.refresh();
    for (const id of [...Object.keys(FEATURES), "unknown"]) expect(policy.decide(id, other)).toBe("unmanaged");
  });

  it("refuses an off feature everywhere, the primary server included", async () => {
    save(1, { todo: "off" });
    await policy.refresh();
    for (const where of [primary, testServer, other]) expect(policy.decide("todo", where)).toBe("refused");
  });

  it("opens a testing feature only to the primary and listed test servers", async () => {
    save(1, { duskit: "test" });
    await policy.refresh();
    expect(policy.decide("duskit", primary)).toBe("allowed");
    expect(policy.decide("duskit", testServer)).toBe("allowed");
    expect(policy.decide("duskit", other)).toBe("refused");
    expect(policy.decide("duskit", { userId: TESTER, isPrimary: false })).toBe("refused");
  });

  it("keeps a primary-only feature in the primary server", async () => {
    save(1);
    await policy.refresh();
    for (const id of ["ticket", "farm-war", "compo"]) {
      expect(policy.decide(id, primary)).toBe("allowed");
      expect(policy.decide(id, testServer)).toBe("refused");
    }
  });

  it("opens a released feature to every server", async () => {
    save(1);
    await policy.refresh();
    expect(policy.decide("todo", other)).toBe("allowed");
  });

  it("opens a testing personal feature to listed testers and the owner only", async () => {
    save(1);
    await policy.refresh();
    const use = (userId: string) => policy.decide("personal-todo", { userId, isPrimary: false });
    expect(use(TESTER)).toBe("allowed");
    expect(use(OWNER)).toBe("allowed");
    expect(use(MEMBER)).toBe("refused");
    expect(policy.decide("personal-todo", primary)).toBe("refused");
    expect(policy.decide("personal-account", { userId: MEMBER, isPrimary: false })).toBe("allowed");
  });

  it("lists the shop everywhere while Duskits are testing: buying is gated by Duskits themselves", async () => {
    save(1);
    await policy.refresh();
    expect(policy.decide("shop", other)).toBe("allowed");
    expect(policy.decide("duskit", other)).toBe("refused");
  });

  it("refuses an unknown feature once a policy is managing", async () => {
    save(1);
    await policy.refresh();
    expect(policy.decide("unknown", primary)).toBe("refused");
  });

  it("uses the initial stage for a feature the saved document predates", async () => {
    const saved = document();
    delete (saved.stages as Record<string, unknown>).duskit;
    fake.state.row = { version: 1, document: saved };
    await policy.refresh();
    expect(policy.decide("duskit", testServer)).toBe("allowed");
    expect(policy.decide("duskit", other)).toBe("refused");
  });
});

describe("picking up saves", () => {
  it("loads the document only when the version changed", async () => {
    save(1);
    await policy.refresh();
    await policy.refresh();
    expect(fake.state.documentReads).toBe(1);
    save(2, { todo: "off" });
    await policy.refresh();
    expect(policy.decide("todo", other)).toBe("refused");
    expect(fake.state.documentReads).toBe(2);
  });

  it("refreshes every 5 seconds until stopped", async () => {
    vi.useFakeTimers();
    try {
      save(1);
      const stop = policy.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(policy.decide("todo", other)).toBe("allowed");
      save(2, { todo: "off" });
      await vi.advanceTimersByTimeAsync(5000);
      expect(policy.decide("todo", other)).toBe("refused");
      stop();
      save(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(policy.decide("todo", other)).toBe("refused");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a policy that cannot be applied", () => {
  const bad: Array<[string, unknown]> = [
    ["an unknown stage", document({ todo: "beta" })],
    ["a malformed list", { ...document(), testers: ["not-an-id"] }],
    ["a malformed document", "nonsense"],
  ];

  it.each(bad)("keeps the previous confirmed policy for %s", async (_name, rejected) => {
    save(1, { todo: "off" });
    await policy.refresh();
    fake.state.row = { version: 2, document: rejected };
    await policy.refresh();
    await policy.refresh();
    expect(policy.decide("todo", other)).toBe("refused");
    expect(policy.decide("ticket", testServer)).toBe("refused");
    expect(policy.decide("announce", other)).toBe("allowed");
    expect(fake.state.runtime.at(-1)).toMatchObject({ appliedVersion: 1, refusal: expect.stringContaining("version 2") });
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("refuses everything but core when the first policy seen is rejected", async () => {
    fake.state.row = { version: 1, document: "nonsense" };
    await policy.refresh();
    expect(policy.decide("announce", primary)).toBe("refused");
    expect(policy.decide("help", other)).toBe("unmanaged");
  });

  it("lowers only the feature that is past its code limit and keeps saying so", async () => {
    fake.state.row = { version: 1, document: document({ ticket: "on", help: "off", todo: "off" }) };
    await policy.refresh();
    await policy.refresh();
    expect(policy.decide("ticket", primary)).toBe("allowed");
    expect(policy.decide("ticket", testServer)).toBe("refused");
    expect(policy.decide("help", other)).toBe("allowed");
    expect(policy.decide("todo", other)).toBe("refused");
    expect(policy.decide("announce", other)).toBe("allowed");
    const { refusal, appliedVersion } = fake.state.runtime.at(-1)!;
    expect(appliedVersion).toBe(1);
    expect(refusal).toContain("ticket is above its code limit");
    expect(refusal).toContain("help cannot be turned off");
    expect(fake.state.runtime).toHaveLength(1);
    save(2);
    await policy.refresh();
    expect(fake.state.runtime.at(-1)).toMatchObject({ appliedVersion: 2, refusal: null });
  });

  it("clears the refusal when a valid policy is saved", async () => {
    fake.state.row = { version: 1, document: "nonsense" };
    await policy.refresh();
    save(2);
    await policy.refresh();
    expect(policy.decide("announce", other)).toBe("allowed");
    expect(fake.state.runtime.at(-1)).toMatchObject({ appliedVersion: 2, refusal: null });
  });
});

describe("a database that cannot be read", () => {
  it("keeps the confirmed policy for 15 minutes, then refuses what is still testing", async () => {
    save(1, { announce: "off" });
    await policy.refresh();
    fake.state.fail = true;
    clock += 15 * 60_000;
    await policy.refresh();
    expect(policy.decide("duskit", testServer)).toBe("allowed");
    clock += 1;
    expect(policy.decide("duskit", testServer)).toBe("refused");
    expect(policy.decide("duskit", primary)).toBe("refused");
    expect(policy.decide("todo", other)).toBe("allowed");
    expect(policy.decide("announce", other)).toBe("refused");

    fake.state.fail = false;
    await policy.refresh();
    expect(policy.decide("duskit", testServer)).toBe("allowed");
    expect(fake.state.documentReads).toBe(1);
  });

  it("stays unmanaged through an outage when no policy was ever saved", async () => {
    await policy.refresh();
    fake.state.fail = true;
    clock += 60 * 60_000;
    await policy.refresh();
    expect(policy.decide("duskit", other)).toBe("unmanaged");
  });

  it("treats a vanished policy row as unreadable, never as unmanaged", async () => {
    save(1, { todo: "off" });
    await policy.refresh();
    fake.state.row = null;
    await policy.refresh();
    expect(policy.decide("todo", other)).toBe("refused");
  });

  it("does not become unmanaged when a rejected row vanishes", async () => {
    fake.state.row = { version: 1, document: "nonsense" };
    await policy.refresh();
    fake.state.row = null;
    await policy.refresh();
    expect(policy.decide("announce", other)).toBe("refused");
  });

  // Anything may have been turned off in the unread policy, so only what can never be off is left alone.
  it("refuses everything but core until the first successful read", async () => {
    for (const fail of [false, true]) {
      if (fail) {
        fake.state.fail = true;
        await policy.refresh();
      }
      for (const id of Object.keys(FEATURES)) {
        expect(policy.decide(id, primary)).toBe(id === "help" ? "unmanaged" : "refused");
      }
      expect(policy.decide("unknown", primary)).toBe("refused");
    }
  });
});

describe("what the runtime records", () => {
  it("records the applied version and a heartbeat at most every 30 seconds", async () => {
    save(1);
    await policy.refresh();
    const appliedAt = new Date(clock);
    clock += 29_000;
    await policy.refresh();
    expect(fake.state.runtime).toEqual([{ appliedVersion: 1, appliedAt, heartbeatAt: appliedAt, refusal: null }]);
    clock += 1_000;
    await policy.refresh();
    expect(fake.state.runtime.at(-1)).toEqual({ appliedVersion: 1, appliedAt, heartbeatAt: new Date(clock), refusal: null });
    save(2);
    clock += 5_000;
    await policy.refresh();
    expect(fake.state.runtime.at(-1)).toMatchObject({ appliedVersion: 2, appliedAt: new Date(clock) });
  });

  it("records nothing from a mirror runtime", async () => {
    save(1);
    const mirror = new PlatformFeaturePolicy({ db: fake.db, now: () => clock, isActive: () => false });
    await mirror.refresh();
    expect(mirror.decide("todo", other)).toBe("allowed");
    expect(fake.state.runtime).toEqual([]);
  });
});
