import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";

const prismaMock = vi.hoisted(() => ({
  trackedClan: { findMany: vi.fn(), findUnique: vi.fn() },
  trackedClanRep: { findMany: vi.fn() },
  playerLink: { findMany: vi.fn() },
  autoRoleGuildConfig: { findFirst: vi.fn() },
  autoRoleRule: { findFirst: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));
vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  assessRepRoleSafety,
  findRepRoleConflict,
  reconcileRepRoles,
  reconcileRepRolesForUser,
  releaseRepRole,
  snapshotRepRoleForRelease,
  formatRepRoleReconcileSummary,
} from "../src/services/TrackedClanRepRoleSyncService";
import { notifyPlayerLinkChanged, onPlayerLinkChanged } from "../src/services/playerLinkChangeNotifier";

const GUILD_ID = "guild-1";

type FakeMember = ReturnType<typeof makeMember>;

function makeMember(id: string, roleIds: string[] = [], opts: { addFails?: boolean } = {}) {
  const roles = new Set(roleIds);
  return {
    id,
    user: { bot: false },
    roles: {
      cache: { has: (r: string) => roles.has(r) },
      add: vi.fn(async (r: string) => {
        if (opts.addFails) throw new Error("Missing Permissions");
        roles.add(r);
      }),
      remove: vi.fn(async (r: string) => {
        roles.delete(r);
      }),
    },
  };
}

function makeClient(input: {
  members: FakeMember[];
  roles?: Record<string, Partial<{ managed: boolean; editable: boolean; privileged: boolean }>>;
  memberCount?: number;
  fullFetchFails?: boolean;
  cachedIds?: string[];
}) {
  const byId = new Map(input.members.map((m) => [m.id, m]));
  const cached = new Map(
    (input.cachedIds ? input.members.filter((m) => input.cachedIds!.includes(m.id)) : input.members).map((m) => [m.id, m]),
  );
  const roleMap = new Map<string, unknown>();
  for (const [roleId, flags] of Object.entries(input.roles ?? { "rep-a": {}, "rep-b": {} })) {
    roleMap.set(roleId, {
      id: roleId,
      guild: { id: GUILD_ID },
      managed: flags.managed ?? false,
      editable: flags.editable ?? true,
      permissions: { has: () => flags.privileged ?? false },
    });
  }
  const guild = {
    id: GUILD_ID,
    memberCount: input.memberCount ?? input.members.length,
    roles: { cache: roleMap },
    members: {
      cache: cached,
      fetch: vi.fn(async (id?: string) => {
        if (id === undefined) {
          if (input.fullFetchFails) throw new Error("gateway timeout");
          return new Map(byId);
        }
        const m = byId.get(id);
        if (!m) throw Object.assign(new Error("Unknown Member"), { code: 10007 });
        return m;
      }),
    },
  };
  return { guilds: { cache: new Map([[GUILD_ID, guild]]) }, guild } as any;
}

function link(playerTag: string, discordUserId: string, trusted = true) {
  return {
    playerTag,
    discordUserId,
    linkSource: trusted ? "ADMIN_CREATE" : "SELF_SERVICE",
    verificationStatus: "UNVERIFIED",
    verificationMethod: null,
  };
}

function seed(opts: {
  bindings: Array<{ tag: string; repRoleId: string }>;
  reps: Array<{ clanTag: string; playerTag: string }>;
  links: ReturnType<typeof link>[];
}) {
  prismaMock.trackedClan.findMany.mockResolvedValue(opts.bindings);
  prismaMock.trackedClanRep.findMany.mockImplementation(async (args: any) => {
    const tags: string[] = args.where.clanTag.in;
    return opts.reps.filter((r) => tags.includes(r.clanTag));
  });
  prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
    const tags: string[] = args.where.playerTag.in;
    return opts.links.filter((l) => tags.includes(l.playerTag));
  });
}

describe("TrackedClanRepRoleSyncService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.POLLING_MODE;
  });
  afterEach(() => {
    delete process.env.POLLING_MODE;
  });

  describe("reconcileRepRoles", () => {
    it("backfills existing assignments and dedupes users with multiple rep accounts", async () => {
      const u1 = makeMember("100000000000000001");
      const client = makeClient({ members: [u1, makeMember("100000000000000002")] });
      seed({
        bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }],
        reps: [
          { clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" },
          { clanTag: "#2QG2C08UP", playerTag: "#8PPQ0Y" },
          { clanTag: "#2QG2C08UP", playerTag: "#9UUL" },
        ],
        links: [link("#2RVGJYLC0", "100000000000000001"), link("#8PPQ0Y", "100000000000000001"), link("#9UUL", "100000000000000002")],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: ["#2QG2C08UP"] });

      expect(result?.status).toBe("synced");
      expect(result?.added.sort()).toEqual(["100000000000000001", "100000000000000002"]);
      expect(u1.roles.add).toHaveBeenCalledTimes(1);
      expect(result?.expectedUserCount).toBe(2);
    });

    it("ignores untrusted links and unlinked reps and reports them", async () => {
      const client = makeClient({ members: [makeMember("100000000000000001"), makeMember("100000000000000002")] });
      seed({
        bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }],
        reps: [
          { clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" },
          { clanTag: "#2QG2C08UP", playerTag: "#8PPQ0Y" },
          { clanTag: "#2QG2C08UP", playerTag: "#9UUL" },
        ],
        links: [link("#2RVGJYLC0", "100000000000000001"), link("#8PPQ0Y", "100000000000000002", false)],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: ["#2QG2C08UP"] });

      expect(result?.added).toEqual(["100000000000000001"]);
      expect(result?.unlinkedRepTagCount).toBe(2);
      expect(formatRepRoleReconcileSummary(result!)).toContain("2 rep account(s) without a trusted Discord link");
    });

    it("removes the role from non-reps, keeps it for others, and never touches unrelated roles", async () => {
      const stale = makeMember("100000000000000003", ["rep-a", "other-role"]);
      const keep = makeMember("100000000000000004", ["rep-a"]);
      const client = makeClient({ members: [stale, keep, makeMember("100000000000000005", ["other-role"])] });
      seed({
        bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }],
        reps: [{ clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" }],
        links: [link("#2RVGJYLC0", "100000000000000004")],
      });

      const [result] = await reconcileRepRoles(client, {});

      expect(result?.removed).toEqual(["100000000000000003"]);
      expect(stale.roles.remove).toHaveBeenCalledWith("rep-a", expect.any(String));
      expect(stale.roles.remove).toHaveBeenCalledTimes(1);
      expect(keep.roles.remove).not.toHaveBeenCalled();
      expect(result?.alreadyCorrect).toBe(1);
    });

    it("supports a user representing multiple clans with separate roles", async () => {
      const u1 = makeMember("100000000000000001", ["rep-b"]);
      const client = makeClient({ members: [u1] });
      seed({
        bindings: [
          { tag: "#2QG2C08UP", repRoleId: "rep-a" },
          { tag: "#PYLQ0289", repRoleId: "rep-b" },
        ],
        reps: [
          { clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" },
          { clanTag: "#PYLQ0289", playerTag: "#8PPQ0Y" },
        ],
        links: [link("#2RVGJYLC0", "100000000000000001"), link("#8PPQ0Y", "100000000000000001")],
      });

      const results = await reconcileRepRoles(client);

      expect(results.map((r) => r.clanTag).sort()).toEqual(["#2QG2C08UP", "#PYLQ0289"]);
      expect(u1.roles.add).toHaveBeenCalledWith("rep-a", expect.any(String));
      expect(u1.roles.remove).not.toHaveBeenCalled();
    });

    it("does not remove anything when the member list is incomplete, but still adds", async () => {
      const stale = makeMember("100000000000000003", ["rep-a"]);
      const u1 = makeMember("100000000000000001");
      const client = makeClient({
        members: [stale, u1],
        memberCount: 5,
        fullFetchFails: true,
        cachedIds: ["100000000000000003"],
      });
      seed({
        bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }],
        reps: [{ clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" }],
        links: [link("#2RVGJYLC0", "100000000000000001")],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: ["#2QG2C08UP"] });

      expect(result?.removalsSkipped).toBe(true);
      expect(stale.roles.remove).not.toHaveBeenCalled();
      expect(u1.roles.add).toHaveBeenCalled();
    });

    it("does not remove anything when the source read fails", async () => {
      const stale = makeMember("100000000000000003", ["rep-a"]);
      const client = makeClient({ members: [stale] });
      prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP", repRoleId: "rep-a" }]);
      prismaMock.trackedClanRep.findMany.mockRejectedValue(new Error("db down"));

      const results = await reconcileRepRoles(client, { clanTags: ["#2QG2C08UP"] });

      expect(results[0]?.status).toBe("error");
      expect(stale.roles.remove).not.toHaveBeenCalled();
      expect(stale.roles.add).not.toHaveBeenCalled();
    });

    it("reports failed adds as retryable and absent users without guessing", async () => {
      const denied = makeMember("100000000000000006", [], { addFails: true });
      const client = makeClient({ members: [denied] });
      seed({
        bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }],
        reps: [
          { clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" },
          { clanTag: "#2QG2C08UP", playerTag: "#8PPQ0Y" },
        ],
        links: [link("#2RVGJYLC0", "100000000000000006"), link("#8PPQ0Y", "100000000000000007")],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: ["#2QG2C08UP"] });

      expect(result?.failedUserIds).toEqual(["100000000000000006"]);
      expect(result?.absentUserIds).toEqual(["100000000000000007"]);
      expect(result?.added).toEqual([]);
    });

    it("performs no writes for unmanageable, privileged, managed or missing roles", async () => {
      const m = makeMember("100000000000000001", ["rep-a"]);
      for (const flags of [{ editable: false }, { privileged: true }, { managed: true }]) {
        const client = makeClient({ members: [m], roles: { "rep-a": flags } });
        seed({
          bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }],
          reps: [],
          links: [],
        });
        const [result] = await reconcileRepRoles(client, { clanTags: ["#2QG2C08UP"] });
        expect(result?.status).toBe("role_unsafe");
      }
      const missing = makeClient({ members: [m], roles: {} });
      seed({ bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }], reps: [], links: [] });
      expect((await reconcileRepRoles(missing, { clanTags: ["#2QG2C08UP"] }))[0]?.status).toBe("role_not_found");
      expect(m.roles.remove).not.toHaveBeenCalled();
    });

    it("is a no-op in mirror polling mode", async () => {
      process.env.POLLING_MODE = "mirror";
      const client = makeClient({ members: [makeMember("100000000000000001")] });
      seed({ bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }], reps: [], links: [] });
      const results = await reconcileRepRoles(client, { clanTags: ["#2QG2C08UP"] });
      expect(results[0]?.status).toBe("skipped_mirror");
      expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    });

    it("reports no_role_configured for a clan without a rep role", async () => {
      const client = makeClient({ members: [] });
      seed({ bindings: [], reps: [], links: [] });
      const [result] = await reconcileRepRoles(client, { clanTags: ["#2QG2C08UP"] });
      expect(result?.status).toBe("no_role_configured");
    });
  });

  describe("reconcileRepRolesForUser", () => {
    it("adds on join/link and removes only roles of clans the user no longer represents", async () => {
      const u1 = makeMember("100000000000000001", ["rep-b"]);
      const client = makeClient({ members: [u1] });
      seed({
        bindings: [
          { tag: "#2QG2C08UP", repRoleId: "rep-a" },
          { tag: "#PYLQ0289", repRoleId: "rep-b" },
        ],
        reps: [{ clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" }],
        links: [link("#2RVGJYLC0", "100000000000000001")],
      });

      const outcome = await reconcileRepRolesForUser(client, { discordUserId: "100000000000000001", guildId: GUILD_ID });

      expect(outcome.added).toEqual(["rep-a"]);
      expect(outcome.removed).toEqual(["rep-b"]);
    });

    it("retains the role when another linked account still qualifies", async () => {
      const u1 = makeMember("100000000000000001", ["rep-a"]);
      const client = makeClient({ members: [u1] });
      seed({
        bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }],
        reps: [{ clanTag: "#2QG2C08UP", playerTag: "#8PPQ0Y" }],
        links: [link("#2RVGJYLC0", "100000000000000001"), link("#8PPQ0Y", "100000000000000001")],
      });

      const outcome = await reconcileRepRolesForUser(client, { discordUserId: "100000000000000001" });

      expect(outcome).toEqual({ added: [], removed: [], failed: [] });
      expect(u1.roles.remove).not.toHaveBeenCalled();
    });

    it("ignores users who are not in the guild and other guilds' roles", async () => {
      const client = makeClient({ members: [] });
      seed({
        bindings: [{ tag: "#2QG2C08UP", repRoleId: "rep-a" }],
        reps: [{ clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" }],
        links: [link("#2RVGJYLC0", "100000000000000008")],
      });
      expect(await reconcileRepRolesForUser(client, { discordUserId: "100000000000000008" })).toEqual({
        added: [],
        removed: [],
        failed: [],
      });
      expect(await reconcileRepRolesForUser(client, { discordUserId: "100000000000000008", guildId: "other" })).toEqual({
        added: [],
        removed: [],
        failed: [],
      });
    });

    it("throws without writing when the DB read fails", async () => {
      const u1 = makeMember("100000000000000001", ["rep-a"]);
      const client = makeClient({ members: [u1] });
      prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP", repRoleId: "rep-a" }]);
      prismaMock.trackedClanRep.findMany.mockRejectedValue(new Error("db down"));
      await expect(reconcileRepRolesForUser(client, { discordUserId: "100000000000000001" })).rejects.toThrow("db down");
      expect(u1.roles.remove).not.toHaveBeenCalled();
    });
  });

  describe("releaseRepRole / snapshotRepRoleForRelease", () => {
    it("removes the old role only from the clan's current reps", async () => {
      const rep = makeMember("100000000000000009", ["rep-a"]);
      const bystander = makeMember("100000000000000005", ["rep-a"]);
      const client = makeClient({ members: [rep, bystander] });
      seed({
        bindings: [],
        reps: [{ clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" }],
        links: [link("#2RVGJYLC0", "100000000000000009")],
      });

      const result = await releaseRepRole(client, { roleId: "rep-a", clanTag: "#2QG2C08UP" });

      expect(result.removed).toEqual(["100000000000000009"]);
      expect(bystander.roles.remove).not.toHaveBeenCalled();
    });

    it("refuses to release a role still bound to another clan", async () => {
      const rep = makeMember("100000000000000009", ["rep-a"]);
      const client = makeClient({ members: [rep] });
      seed({ bindings: [{ tag: "#PYLQ0289", repRoleId: "rep-a" }], reps: [], links: [] });
      const result = await releaseRepRole(client, { roleId: "rep-a", clanTag: "#2QG2C08UP" });
      expect(result.status).toBe("role_unsafe");
      expect(rep.roles.remove).not.toHaveBeenCalled();
    });

    it("snapshots role and qualifying users before clan deletion", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValue({ repRoleId: "rep-a" });
      seed({
        bindings: [],
        reps: [{ clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" }],
        links: [link("#2RVGJYLC0", "100000000000000001")],
      });
      expect(await snapshotRepRoleForRelease("#2QG2C08UP")).toEqual({ roleId: "rep-a", userIds: ["100000000000000001"] });
      prismaMock.trackedClan.findUnique.mockResolvedValue({ repRoleId: null });
      expect(await snapshotRepRoleForRelease("#2QG2C08UP")).toBeNull();
    });
  });

  describe("validation", () => {
    const base = {
      id: "r1",
      guild: { id: GUILD_ID },
      managed: false,
      editable: true,
      permissions: { has: () => false },
    } as any;

    it("accepts a plain manageable role and rejects unsafe ones", () => {
      expect(assessRepRoleSafety(base, GUILD_ID)).toBeNull();
      expect(assessRepRoleSafety({ ...base, guild: { id: "x" } }, GUILD_ID)).toBe("role_not_in_guild");
      expect(assessRepRoleSafety({ ...base, id: GUILD_ID }, GUILD_ID)).toBe("everyone_role");
      expect(assessRepRoleSafety({ ...base, managed: true }, GUILD_ID)).toBe("managed_role");
      expect(assessRepRoleSafety({ ...base, editable: false }, GUILD_ID)).toBe("bot_cannot_manage_role");
      const admin = { ...base, permissions: { has: (f: bigint) => f === PermissionFlagsBits.Administrator } };
      expect(assessRepRoleSafety(admin, GUILD_ID)).toBe("privileged_role");
    });

    it("detects roles owned by another clan, purpose, or autorole, but allows the same clan's own rep role", async () => {
      prismaMock.autoRoleGuildConfig.findFirst.mockResolvedValue(null);
      prismaMock.autoRoleRule.findFirst.mockResolvedValue(null);
      prismaMock.trackedClan.findMany.mockResolvedValue([
        { tag: "#PYLQ0289", clanRoleId: null, leadRoleId: "r1", notifyRole: null, repRoleId: null },
      ]);
      expect(await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: "#2QG2C08UP" })).toContain("lead role");

      prismaMock.trackedClan.findMany.mockResolvedValue([
        { tag: "#PYLQ0289", clanRoleId: null, leadRoleId: null, notifyRole: null, repRoleId: "r1" },
      ]);
      expect(await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: "#2QG2C08UP" })).toContain("rep role");

      prismaMock.trackedClan.findMany.mockResolvedValue([
        { tag: "#2QG2C08UP", clanRoleId: null, leadRoleId: null, notifyRole: null, repRoleId: "r1" },
      ]);
      expect(await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: "#2QG2C08UP" })).toBeNull();

      prismaMock.trackedClan.findMany.mockResolvedValue([]);
      prismaMock.autoRoleRule.findFirst.mockResolvedValue({ id: 1 });
      expect(await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: "#2QG2C08UP" })).toContain("autorole");

      prismaMock.autoRoleRule.findFirst.mockResolvedValue(null);
      expect(
        await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: "#2QG2C08UP", pendingOtherRoleIds: ["r1"] }),
      ).toContain("same command");
    });
  });

  it("playerLinkChangeNotifier fans out and isolates listener failures", () => {
    const good = vi.fn();
    const offBad = onPlayerLinkChanged(() => {
      throw new Error("boom");
    });
    const offGood = onPlayerLinkChanged(good);
    notifyPlayerLinkChanged({ discordUserIds: ["100000000000000001"] });
    expect(good).toHaveBeenCalledWith({ discordUserIds: ["100000000000000001"] });
    offBad();
    offGood();
    notifyPlayerLinkChanged({ discordUserIds: ["100000000000000002"] });
    expect(good).toHaveBeenCalledTimes(1);
  });
});
