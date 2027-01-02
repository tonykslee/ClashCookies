import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";

const prismaMock = vi.hoisted(() => ({
  trackedClan: { findMany: vi.fn(), findUnique: vi.fn() },
  trackedClanGuildConfig: { findMany: vi.fn(), findUnique: vi.fn() },
  trackedClanRep: { findMany: vi.fn() },
  playerLink: { findMany: vi.fn() },
  autoRoleGuildConfig: { findMany: vi.fn() },
  autoRoleRule: { findMany: vi.fn() },
  autoRoleRoleExclusion: { findMany: vi.fn() },
  roster: { findMany: vi.fn() },
  clanNotifyConfig: { findMany: vi.fn() },
  ticketGuildConfig: { findMany: vi.fn() },
  ticketType: { findMany: vi.fn() },
  ticketCommand: { findMany: vi.fn() },
  scheduledSyncPost: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));
vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  assessRepRoleSafety,
  resolveRepRoleNotificationTarget,
  findRepRoleConflict,
  formatRepRoleReleaseSummary,
  noteRepRoleStateChanged,
  runRepRoleTransition,
  reconcileRepRoles,
  reconcileRepRolesForUser,
  releaseRepRole,
  snapshotRepRoleForRelease,
  formatRepRoleReconcileSummary,
  getTrackedClanRepRoleSyncRuntime,
} from "../src/services/TrackedClanRepRoleSyncService";
import { notifyPlayerLinkChanged, onPlayerLinkChanged } from "../src/services/playerLinkChangeNotifier";
import { FwaWeightAlertDeliveryService } from "../src/services/FwaWeightAlertDeliveryService";

const GUILD_ID = "guild-1";
const OTHER_GUILD_ID = "guild-2";
const U1 = "100000000000000001";
const U2 = "100000000000000002";
const STALE = "100000000000000003";
const KEEP = "100000000000000004";
const BYSTANDER = "100000000000000005";
const DENIED = "100000000000000006";
const GONE = "100000000000000007";
const REP = "100000000000000009";
const CLAN_A = "#2QG2C08UP";
const CLAN_B = "#PYLQ0289";
const P1 = "#2RVGJYLC0";
const P2 = "#8PPQ0Y";
const P3 = "#9UUL";

type Gate = { promise: Promise<void>; open: () => void };
function makeGate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function makeMember(
  id: string,
  roleIds: string[] = [],
  opts: { addFails?: boolean; removeFailsTimes?: number; addGate?: Gate } = {},
) {
  const roles = new Set(roleIds);
  let removeFailures = opts.removeFailsTimes ?? 0;
  return {
    id,
    user: { bot: false },
    guild: { id: GUILD_ID },
    roles: {
      cache: { has: (r: string) => roles.has(r) },
      add: vi.fn(async (r: string) => {
        if (opts.addGate) await opts.addGate.promise;
        if (opts.addFails) throw new Error("Missing Permissions");
        roles.add(r);
      }),
      remove: vi.fn(async (r: string) => {
        if (removeFailures > 0) {
          removeFailures -= 1;
          throw new Error("Missing Permissions");
        }
        roles.delete(r);
      }),
    },
  };
}
type FakeMember = ReturnType<typeof makeMember>;

type RoleFlags = Partial<{ managed: boolean; editable: boolean; privileged: boolean; overwrite: boolean; mentionable: boolean }>;

function makeGuild(id: string, input: {
  members: FakeMember[];
  roles: Record<string, RoleFlags>;
  memberCount?: number;
  fullFetchFails?: boolean;
  cachedIds?: string[];
}) {
  const byId = new Map(input.members.map((m) => [m.id, m]));
  const cached = new Map(
    (input.cachedIds ? input.members.filter((m) => input.cachedIds!.includes(m.id)) : input.members).map((m) => [m.id, m]),
  );
  const roleMap = new Map<string, unknown>();
  const channels = new Map<string, unknown>();
  const guild: any = {
    id,
    memberCount: input.memberCount ?? input.members.length,
    roles: { cache: roleMap },
    channels: { cache: channels },
    members: {
      cache: cached,
      fetch: vi.fn(async (userId?: string) => {
        if (userId === undefined) {
          if (input.fullFetchFails) throw new Error("gateway timeout");
          return new Map(byId);
        }
        const m = byId.get(userId);
        if (!m) throw Object.assign(new Error("Unknown Member"), { code: 10007 });
        return m;
      }),
    },
  };
  for (const [roleId, flags] of Object.entries(input.roles)) {
    roleMap.set(roleId, {
      id: roleId,
      guild: { id, channels: guild.channels },
      managed: flags.managed ?? false,
      mentionable: flags.mentionable ?? true,
      editable: flags.editable ?? true,
      permissions: { has: () => flags.privileged ?? false },
    });
    if (flags.overwrite) {
      channels.set(`chan-${roleId}`, { permissionOverwrites: { cache: new Map([[roleId, {}]]) } });
    }
  }
  return guild;
}

function makeClient(input: {
  members: FakeMember[];
  roles?: Record<string, RoleFlags>;
  memberCount?: number;
  fullFetchFails?: boolean;
  cachedIds?: string[];
  /** A second server that also exists in the cache (must never be touched). */
  otherGuild?: { members: FakeMember[]; roles: Record<string, RoleFlags> };
}) {
  const guild = makeGuild(GUILD_ID, { ...input, roles: input.roles ?? { "rep-a": {}, "rep-b": {} } });
  const guilds = new Map<string, unknown>([[GUILD_ID, guild]]);
  let other: any = null;
  if (input.otherGuild) {
    other = makeGuild(OTHER_GUILD_ID, input.otherGuild);
    guilds.set(OTHER_GUILD_ID, other);
  }
  return { guilds: { cache: guilds }, guild, other } as any;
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

/** Configure the mocked DB. `conflictClans` feed the other-purpose (clan/lead/notify role) conflict query. */
function seed(opts: {
  bindings: Array<{ tag: string; repRoleId: string }>;
  reps: Array<{ clanTag: string; playerTag: string }>;
  links: ReturnType<typeof link>[];
  conflictClans?: Array<{ tag: string; clanRoleId?: string | null; leadRoleId?: string | null; notifyRole?: string | null }>;
  autoroleRuleRoleIds?: string[];
}) {
  prismaMock.trackedClan.findMany.mockImplementation(async (args: any) => {
    if (args.where?.OR) return opts.conflictClans ?? [];
    const where = args.where?.repRoleId;
    if (typeof where === "string") return opts.bindings.filter((b) => b.repRoleId === where);
    return opts.bindings;
  });
  prismaMock.trackedClanRep.findMany.mockImplementation(async (args: any) => {
    const tags: string[] = args.where.clanTag.in;
    return opts.reps.filter((r) => tags.includes(r.clanTag));
  });
  prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
    const tags: string[] = args.where.playerTag.in;
    return opts.links.filter((l) => tags.includes(l.playerTag));
  });
  prismaMock.autoRoleRule.findMany.mockResolvedValue((opts.autoroleRuleRoleIds ?? []).map((id) => ({ discordRoleId: id })));
}

function makeWeightAlertDb(repRoleId: string | null) {
  const deliveryRows: any[] = [];
  const submittedAt = new Date("2026-01-01T00:00:00.000Z");
  const db: any = {
    fwaWeightAlertConfig: { findMany: vi.fn(async () => [{ clanTag: CLAN_A, thresholdDays: 1 }]) },
    fwaClanCatalog: { findMany: vi.fn(async () => [{ clanTag: CLAN_A, name: "Alpha", weightSubmitDate: submittedAt }]) },
    trackedClan: { findMany: vi.fn(async () => [{ tag: CLAN_A, name: "Alpha", leaderChannelId: "channel-1", repRoleId }]) },
    trackedClanGuildConfig: { findMany: vi.fn(async () => []) },
    fwaWeightAlertDelivery: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: "delivery-1", ...data };
        deliveryRows.push(row);
        return row;
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    $transaction: vi.fn(async (callback: (tx: any) => Promise<unknown>) => callback(db)),
  };
  return { db, submittedAt, deliveryRows };
}

describe("TrackedClanRepRoleSyncService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.POLLING_MODE;
    process.env.GUILD_ID = GUILD_ID;
    for (const model of [
      prismaMock.autoRoleGuildConfig,
      prismaMock.autoRoleRoleExclusion,
      prismaMock.roster,
      prismaMock.clanNotifyConfig,
      prismaMock.ticketGuildConfig,
      prismaMock.ticketType,
      prismaMock.ticketCommand,
      prismaMock.scheduledSyncPost,
    ]) {
      model.findMany.mockResolvedValue([]);
    }
    prismaMock.autoRoleRule.findMany.mockResolvedValue([]);
    prismaMock.trackedClanGuildConfig.findMany.mockResolvedValue([]);
    prismaMock.trackedClanGuildConfig.findUnique.mockResolvedValue(null);
    prismaMock.$queryRaw.mockResolvedValue([]);
  });
  afterEach(() => {
    delete process.env.POLLING_MODE;
    delete process.env.GUILD_ID;
  });

  describe("reconcileRepRoles", () => {
    it("backfills existing assignments and dedupes users with multiple rep accounts", async () => {
      const u1 = makeMember(U1);
      const client = makeClient({ members: [u1, makeMember(U2)] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [
          { clanTag: CLAN_A, playerTag: P1 },
          { clanTag: CLAN_A, playerTag: P2 },
          { clanTag: CLAN_A, playerTag: P3 },
        ],
        links: [link(P1, U1), link(P2, U1), link(P3, U2)],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });

      expect(result?.status).toBe("synced");
      expect(result?.added.sort()).toEqual([U1, U2]);
      expect(u1.roles.add).toHaveBeenCalledTimes(1);
      expect(result?.expectedUserCount).toBe(2);
    });

    it("ignores untrusted links and unlinked reps and reports them", async () => {
      const client = makeClient({ members: [makeMember(U1), makeMember(U2)] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [
          { clanTag: CLAN_A, playerTag: P1 },
          { clanTag: CLAN_A, playerTag: P2 },
          { clanTag: CLAN_A, playerTag: P3 },
        ],
        links: [link(P1, U1), link(P2, U2, false)],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });

      expect(result?.added).toEqual([U1]);
      expect(result?.unlinkedRepTagCount).toBe(2);
      expect(formatRepRoleReconcileSummary(result!)).toContain("2 rep account(s) without a trusted Discord link");
    });

    it("removes the role from non-reps, keeps it for others, and never touches unrelated roles", async () => {
      const stale = makeMember(STALE, ["rep-a", "other-role"]);
      const keep = makeMember(KEEP, ["rep-a"]);
      const client = makeClient({ members: [stale, keep, makeMember(BYSTANDER, ["other-role"])] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, KEEP)],
      });

      const [result] = await reconcileRepRoles(client, {});

      expect(result?.removed).toEqual([STALE]);
      expect(stale.roles.remove).toHaveBeenCalledWith("rep-a", expect.any(String));
      expect(stale.roles.remove).toHaveBeenCalledTimes(1);
      expect(keep.roles.remove).not.toHaveBeenCalled();
      expect(result?.alreadyCorrect).toBe(1);
    });

    it("supports a user representing multiple clans with separate roles", async () => {
      const u1 = makeMember(U1, ["rep-b"]);
      const client = makeClient({ members: [u1] });
      seed({
        bindings: [
          { tag: CLAN_A, repRoleId: "rep-a" },
          { tag: CLAN_B, repRoleId: "rep-b" },
        ],
        reps: [
          { clanTag: CLAN_A, playerTag: P1 },
          { clanTag: CLAN_B, playerTag: P2 },
        ],
        links: [link(P1, U1), link(P2, U1)],
      });

      const results = await reconcileRepRoles(client);

      expect(results.map((r) => r.clanTag).sort()).toEqual([CLAN_A, CLAN_B].sort());
      expect(u1.roles.add).toHaveBeenCalledWith("rep-a", expect.any(String));
      expect(u1.roles.remove).not.toHaveBeenCalled();
    });

    it("does not remove anything when the member list is incomplete, but still adds", async () => {
      const stale = makeMember(STALE, ["rep-a"]);
      const u1 = makeMember(U1);
      const client = makeClient({ members: [stale, u1], memberCount: 5, fullFetchFails: true, cachedIds: [STALE] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });

      expect(result?.removalsSkipped).toBe(true);
      expect(stale.roles.remove).not.toHaveBeenCalled();
      expect(u1.roles.add).toHaveBeenCalled();
    });

    it("does not remove anything when the source read fails", async () => {
      const stale = makeMember(STALE, ["rep-a"]);
      const client = makeClient({ members: [stale] });
      prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: CLAN_A, repRoleId: "rep-a" }]);
      prismaMock.trackedClanRep.findMany.mockRejectedValue(new Error("db down"));

      const results = await reconcileRepRoles(client, { clanTags: [CLAN_A] });

      expect(results[0]?.status).toBe("error");
      expect(stale.roles.remove).not.toHaveBeenCalled();
      expect(stale.roles.add).not.toHaveBeenCalled();
    });

    it("reports failed adds as retryable and absent users without guessing", async () => {
      const denied = makeMember(DENIED, [], { addFails: true });
      const client = makeClient({ members: [denied] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [
          { clanTag: CLAN_A, playerTag: P1 },
          { clanTag: CLAN_A, playerTag: P2 },
        ],
        links: [link(P1, DENIED), link(P2, GONE)],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });

      expect(result?.failedUserIds).toEqual([DENIED]);
      expect(result?.absentUserIds).toEqual([GONE]);
      expect(result?.added).toEqual([]);
    });

    it("performs no writes for unmanageable, privileged, managed, overwrite-referenced or missing roles", async () => {
      const m = makeMember(U1, ["rep-a"]);
      for (const flags of [{ editable: false }, { privileged: true }, { managed: true }, { overwrite: true }]) {
        const client = makeClient({ members: [m], roles: { "rep-a": flags } });
        seed({ bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }], reps: [], links: [] });
        const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });
        expect(result?.status).toBe("role_unsafe");
      }
      const missing = makeClient({ members: [m], roles: {} });
      seed({ bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }], reps: [], links: [] });
      expect((await reconcileRepRoles(missing, { clanTags: [CLAN_A] }))[0]?.status).toBe("role_not_found");
      expect(m.roles.remove).not.toHaveBeenCalled();
    });

    it("is a no-op in mirror polling mode", async () => {
      process.env.POLLING_MODE = "mirror";
      const client = makeClient({ members: [makeMember(U1)] });
      seed({ bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }], reps: [], links: [] });
      const results = await reconcileRepRoles(client, { clanTags: [CLAN_A] });
      expect(results[0]?.status).toBe("skipped_mirror");
      expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    });

    it("reports no_role_configured for a clan without a rep role", async () => {
      const client = makeClient({ members: [], roles: { "scoped-rep": {}, "legacy-rep": {} } });
      seed({ bindings: [], reps: [], links: [] });
      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });
      expect(result?.status).toBe("no_role_configured");
    });
  });

  describe("configured-server isolation", () => {
    it("never writes when GUILD_ID is unset", async () => {
      delete process.env.GUILD_ID;
      const stale = makeMember(STALE, ["rep-a"]);
      const client = makeClient({ members: [stale, makeMember(U1)] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
      });
      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });
      expect(result?.status).toBe("guild_not_configured");
      expect(stale.roles.remove).not.toHaveBeenCalled();
      expect(await reconcileRepRolesForUser(client, { discordUserId: U1 })).toEqual({
        added: [],
        removed: [],
        failed: [],
        skipped: [],
      });
    });

    it("looks the role up only in the configured server, never in another cached server", async () => {
      const foreignHolder = makeMember(STALE, ["rep-a"]);
      const foreignRep = makeMember(U1);
      // Configured guild lacks the role; a different cached guild has it.
      const client = makeClient({
        members: [],
        roles: {},
        otherGuild: { members: [foreignHolder, foreignRep], roles: { "rep-a": {} } },
      });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });
      const user = await reconcileRepRolesForUser(client, { discordUserId: U1 });
      const released = await releaseRepRole(client, { roleId: "rep-a", clanTag: CLAN_A, userIds: [STALE] });

      expect(result?.status).toBe("role_not_found");
      expect(user).toEqual({ added: [], removed: [], failed: [], skipped: ["rep-a"] });
      expect(released.status).toBe("role_not_found");
      for (const m of [foreignHolder, foreignRep]) {
        expect(m.roles.add).not.toHaveBeenCalled();
        expect(m.roles.remove).not.toHaveBeenCalled();
      }
      expect(client.other.members.fetch).not.toHaveBeenCalled();
    });

    it("ignores members joining a server other than the configured one", async () => {
      const client = makeClient({ members: [makeMember(U1)] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
      });
      const runtime = getTrackedClanRepRoleSyncRuntime(client);
      runtime.onMemberJoin({ id: U1, user: { bot: false }, guild: { id: OTHER_GUILD_ID } } as any);
      await new Promise((r) => setTimeout(r, 20));
      expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    });
  });

  describe("role ownership conflicts at reconcile time", () => {
    it("skips the whole role (no adds, no removals) when it later became another clan's lead role", async () => {
      const holder = makeMember(STALE, ["rep-a"]);
      const u1 = makeMember(U1);
      const client = makeClient({ members: [holder, u1] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
        conflictClans: [{ tag: CLAN_B, leadRoleId: "rep-a" }],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });

      expect(result?.status).toBe("role_conflict");
      expect(result?.detail).toContain("lead role for");
      expect(holder.roles.remove).not.toHaveBeenCalled();
      expect(u1.roles.add).not.toHaveBeenCalled();
      expect(formatRepRoleReconcileSummary(result!)).toContain("no roles changed");
    });

    it("skips roles later taken by autorole and by user-scoped reconcile", async () => {
      const holder = makeMember(STALE, ["rep-a"]);
      const client = makeClient({ members: [holder, makeMember(U1)] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [],
        links: [],
        autoroleRuleRoleIds: ["rep-a"],
      });
      expect((await reconcileRepRoles(client, { clanTags: [CLAN_A] }))[0]?.status).toBe("role_conflict");
      const user = await reconcileRepRolesForUser(client, { discordUserId: STALE });
      expect(user.skipped).toEqual(["rep-a"]);
      expect(holder.roles.remove).not.toHaveBeenCalled();
    });

    it("treats a role bound to two clans as conflicted even when only one clan is requested, preserving the other clan's members", async () => {
      const otherClansRep = makeMember(U2, ["rep-a"]);
      const client = makeClient({ members: [otherClansRep, makeMember(U1)] });
      seed({
        bindings: [
          { tag: CLAN_A, repRoleId: "rep-a" },
          { tag: CLAN_B, repRoleId: "rep-a" },
        ],
        reps: [
          { clanTag: CLAN_A, playerTag: P1 },
          { clanTag: CLAN_B, playerTag: P2 },
        ],
        links: [link(P1, U1), link(P2, U2)],
      });

      const [result] = await reconcileRepRoles(client, { clanTags: [CLAN_A] });

      expect(result?.status).toBe("role_conflict");
      expect(result?.detail).toContain("more than one clan");
      expect(otherClansRep.roles.remove).not.toHaveBeenCalled();
      expect(client.guild.members.cache.get(U1).roles.add).not.toHaveBeenCalled();
    });

    it("checks every current config owner for the role", async () => {
      const client = makeClient({ members: [makeMember(U1, ["rep-a"])] });
      const owners: Array<[string, () => void]> = [
        ["roster", () => prismaMock.roster.findMany.mockResolvedValueOnce([{ rosterRoleId: "rep-a" }])],
        ["notify", () => prismaMock.clanNotifyConfig.findMany.mockResolvedValueOnce([{ roleId: "rep-a" }])],
        ["ticket", () => prismaMock.ticketType.findMany.mockResolvedValueOnce([{ staffRoleIds: ["rep-a"], mentionRoleIds: [], transcriptViewerRoleIds: [] }])],
        ["command", () => prismaMock.$queryRaw.mockResolvedValueOnce([{ key: "command_roles:clan", value: "x,rep-a" }])],
      ];
      for (const [, arm] of owners) {
        seed({ bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }], reps: [], links: [] });
        arm();
        expect((await reconcileRepRoles(client, { clanTags: [CLAN_A] }))[0]?.status).toBe("role_conflict");
      }
      expect(client.guild.members.cache.get(U1).roles.remove).not.toHaveBeenCalled();
    });
  });

  describe("coordination of overlapping operations", () => {
    it("serializes passes and stops a stale in-flight pass once newer state is committed", async () => {
      const gate = makeGate();
      const first = makeMember(U1, [], { addGate: gate });
      const second = makeMember(U2);
      const client = makeClient({ members: [first, second] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [
          { clanTag: CLAN_A, playerTag: P1 },
          { clanTag: CLAN_A, playerTag: P2 },
        ],
        links: [link(P1, U1), link(P2, U2)],
      });

      const stalePass = reconcileRepRoles(client, { clanTags: [CLAN_A] });
      await vi.waitFor(() => expect(first.roles.add).toHaveBeenCalledTimes(1));

      // A configure/link/rep change commits while the old pass is mid-write, then queues its own follow-up.
      noteRepRoleStateChanged();
      let followUpStarted = false;
      prismaMock.trackedClanRep.findMany.mockClear();
      const followUp = reconcileRepRoles(client, { clanTags: [CLAN_A] }).then((r) => {
        followUpStarted = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 20));
      // Follow-up has not read anything yet: it waits behind the in-flight pass.
      expect(prismaMock.trackedClanRep.findMany).not.toHaveBeenCalled();
      expect(followUpStarted).toBe(false);

      gate.open();
      const [staleResult] = await stalePass;
      expect(staleResult?.status).toBe("superseded");
      expect(second.roles.add).not.toHaveBeenCalled();

      const [followResult] = await followUp;
      expect(followResult?.status).toBe("synced");
      expect(second.roles.add).toHaveBeenCalledTimes(1);
    });

    it("never applies a stale removal: a pass superseded before its removal phase leaves holders alone", async () => {
      const gate = makeGate();
      const u1 = makeMember(U1, [], { addGate: gate });
      const stale = makeMember(STALE, ["rep-a"]);
      const client = makeClient({ members: [u1, stale] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
      });
      const pass = reconcileRepRoles(client, { clanTags: [CLAN_A] });
      await vi.waitFor(() => expect(u1.roles.add).toHaveBeenCalled());
      noteRepRoleStateChanged();
      gate.open();
      await pass;
      expect(stale.roles.remove).not.toHaveBeenCalled();
    });
  });

  describe("reconcileRepRolesForUser", () => {
    it("adds on join/link and removes only roles of clans the user no longer represents", async () => {
      const u1 = makeMember(U1, ["rep-b"]);
      const client = makeClient({ members: [u1] });
      seed({
        bindings: [
          { tag: CLAN_A, repRoleId: "rep-a" },
          { tag: CLAN_B, repRoleId: "rep-b" },
        ],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
      });

      const outcome = await reconcileRepRolesForUser(client, { discordUserId: U1 });

      expect(outcome.added).toEqual(["rep-a"]);
      expect(outcome.removed).toEqual(["rep-b"]);
    });

    it("retains the role when another linked account still qualifies", async () => {
      const u1 = makeMember(U1, ["rep-a"]);
      const client = makeClient({ members: [u1] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P2 }],
        links: [link(P1, U1), link(P2, U1)],
      });

      const outcome = await reconcileRepRolesForUser(client, { discordUserId: U1 });

      expect(outcome).toEqual({ added: [], removed: [], failed: [], skipped: [] });
      expect(u1.roles.remove).not.toHaveBeenCalled();
    });

    it("ignores users who are not in the guild", async () => {
      const client = makeClient({ members: [] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, GONE)],
      });
      expect(await reconcileRepRolesForUser(client, { discordUserId: GONE })).toEqual({
        added: [],
        removed: [],
        failed: [],
        skipped: [],
      });
    });

    it("rejects without writing when the DB read fails", async () => {
      const u1 = makeMember(U1, ["rep-a"]);
      const client = makeClient({ members: [u1] });
      prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: CLAN_A, repRoleId: "rep-a" }]);
      prismaMock.trackedClanRep.findMany.mockRejectedValue(new Error("db down"));
      await expect(reconcileRepRolesForUser(client, { discordUserId: U1 })).rejects.toThrow("db down");
      expect(u1.roles.remove).not.toHaveBeenCalled();
    });

    it("keeps working after a failed operation (queue is not poisoned)", async () => {
      const u1 = makeMember(U1);
      const client = makeClient({ members: [u1] });
      prismaMock.trackedClan.findMany.mockRejectedValueOnce(new Error("blip"));
      await expect(reconcileRepRolesForUser(client, { discordUserId: U1 })).rejects.toThrow("blip");
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
      });
      expect((await reconcileRepRolesForUser(client, { discordUserId: U1 })).added).toEqual(["rep-a"]);
    });
  });

  describe("releaseRepRole / snapshotRepRoleForRelease", () => {
    it("releases the old role only from the previous reps captured as evidence", async () => {
      const former = makeMember(REP, ["rep-a"]);
      const bystander = makeMember(BYSTANDER, ["rep-a"]);
      const client = makeClient({ members: [former, bystander] });
      // Current (post-change) reps are different people; evidence must win.
      seed({ bindings: [], reps: [{ clanTag: CLAN_A, playerTag: P1 }], links: [link(P1, BYSTANDER)] });

      const result = await releaseRepRole(client, { roleId: "rep-a", clanTag: CLAN_A, userIds: [REP] });

      expect(result.status).toBe("synced");
      expect(result.removed).toEqual([REP]);
      expect(bystander.roles.remove).not.toHaveBeenCalled();
      expect(formatRepRoleReleaseSummary(result)).toContain("released");
      expect(formatRepRoleReleaseSummary(result)).not.toContain("OPERATOR");
    });

    it("retries a failed removal once and succeeds", async () => {
      const former = makeMember(REP, ["rep-a"], { removeFailsTimes: 1 });
      const client = makeClient({ members: [former] });
      seed({ bindings: [], reps: [], links: [] });
      const result = await releaseRepRole(client, { roleId: "rep-a", clanTag: CLAN_A, userIds: [REP] });
      expect(former.roles.remove).toHaveBeenCalledTimes(2);
      expect(result.removed).toEqual([REP]);
      expect(result.failedUserIds).toEqual([]);
    });

    it("reports persistent failures as requiring operator action instead of claiming success", async () => {
      const former = makeMember(REP, ["rep-a"], { removeFailsTimes: 5 });
      const client = makeClient({ members: [former] });
      seed({ bindings: [], reps: [], links: [] });
      const result = await releaseRepRole(client, { roleId: "rep-a", clanTag: CLAN_A, userIds: [REP] });
      expect(result.failedUserIds).toEqual([REP]);
      const text = formatRepRoleReleaseSummary(result);
      expect(text).toContain("OPERATOR ACTION REQUIRED");
      expect(text).toContain(`<@${REP}>`);
    });

    it("refuses to release a role still bound to a clan or now owned by another purpose", async () => {
      const former = makeMember(REP, ["rep-a"]);
      const client = makeClient({ members: [former] });
      seed({ bindings: [{ tag: CLAN_B, repRoleId: "rep-a" }], reps: [], links: [] });
      const bound = await releaseRepRole(client, { roleId: "rep-a", clanTag: CLAN_A, userIds: [REP] });
      expect(bound.status).toBe("role_conflict");
      expect(formatRepRoleReleaseSummary(bound)).not.toContain("OPERATOR ACTION REQUIRED");
      expect(formatRepRoleReleaseSummary(bound)).toContain("must not be removed manually");

      seed({ bindings: [], reps: [], links: [], conflictClans: [{ tag: CLAN_B, clanRoleId: "rep-a" }] });
      const owned = await releaseRepRole(client, { roleId: "rep-a", clanTag: CLAN_A, userIds: [REP] });
      expect(owned.status).toBe("role_conflict");
      expect(former.roles.remove).not.toHaveBeenCalled();
    });

    it("snapshots role and qualifying users before the change, and throws when evidence cannot be read", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValue({ repRoleId: "rep-a" });
      seed({ bindings: [], reps: [{ clanTag: CLAN_A, playerTag: P1 }], links: [link(P1, U1)] });
      expect(await snapshotRepRoleForRelease(CLAN_A)).toEqual({ roleId: "rep-a", userIds: [U1] });
      prismaMock.trackedClan.findUnique.mockResolvedValue({ repRoleId: null });
      expect(await snapshotRepRoleForRelease(CLAN_A)).toBeNull();
      prismaMock.trackedClan.findUnique.mockRejectedValue(new Error("db down"));
      await expect(snapshotRepRoleForRelease(CLAN_A)).rejects.toThrow("db down");
    });
  });

  describe("binding transitions are coordinated with reconciles and releases", () => {
    /** Mutable in-memory binding for CLAN_A so snapshot/release read real "current" state. */
    function bindingStore(initial: string | null) {
      const state = { role: initial as string | null, reps: [{ clanTag: CLAN_A, playerTag: P1 }] };
      prismaMock.trackedClan.findUnique.mockImplementation(async () => ({ repRoleId: state.role }));
      prismaMock.trackedClan.findMany.mockImplementation(async (args: any) => {
        if (args.where?.OR) return [];
        return state.role ? [{ tag: CLAN_A, repRoleId: state.role }] : [];
      });
      prismaMock.trackedClanRep.findMany.mockImplementation(async () => state.reps);
      prismaMock.playerLink.findMany.mockResolvedValue([link(P1, U1)]);
      return state;
    }

    it("runs a transition only after an in-flight reconcile and before later operations", async () => {
      const gate = makeGate();
      const m = makeMember(U1, [], { addGate: gate });
      const client = makeClient({ members: [m] });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [{ clanTag: CLAN_A, playerTag: P1 }],
        links: [link(P1, U1)],
      });
      const order: string[] = [];
      const reconcile = reconcileRepRoles(client, { clanTags: [CLAN_A] }).then(() => order.push("reconcile"));
      await vi.waitFor(() => expect(m.roles.add).toHaveBeenCalled());
      const transition = runRepRoleTransition(async () => {
        order.push("transition");
      });
      const later = reconcileRepRolesForUser(client, { discordUserId: U1 }).then(() => order.push("later"));
      await new Promise((r) => setTimeout(r, 20));
      expect(order).toEqual([]);
      gate.open();
      await Promise.all([reconcile, transition, later]);
      expect(order).toEqual(["reconcile", "transition", "later"]);
    });

    it("overlapping replacements X->Y and Y->Z read each other's result, so no intermediate role is stranded", async () => {
      const holder = makeMember(U1, ["rep-x", "rep-y", "rep-z"]);
      const client = makeClient({ members: [holder], roles: { "rep-x": {}, "rep-y": {}, "rep-z": {} } });
      const state = bindingStore("rep-x");
      const gate = makeGate();
      const evidence: Record<string, { roleId: string; userIds: string[] } | null> = {};

      const replace = (label: string, next: string, hold?: Gate) =>
        runRepRoleTransition(async () => {
          evidence[label] = await snapshotRepRoleForRelease(CLAN_A);
          if (hold) await hold.promise;
          state.role = next;
          noteRepRoleStateChanged();
        });
      const a = replace("A", "rep-y", gate);
      const b = replace("B", "rep-z");
      await new Promise((r) => setTimeout(r, 20));
      expect(evidence.B).toBeUndefined(); // B has not read anything while A holds the queue
      gate.open();
      await Promise.all([a, b]);

      expect(evidence.A?.roleId).toBe("rep-x");
      expect(evidence.B?.roleId).toBe("rep-y");
      const releases = await Promise.all([
        releaseRepRole(client, { roleId: evidence.A!.roleId, clanTag: CLAN_A, userIds: evidence.A!.userIds }),
        releaseRepRole(client, { roleId: evidence.B!.roleId, clanTag: CLAN_A, userIds: evidence.B!.userIds }),
      ]);
      expect(releases.map((r) => r.status)).toEqual(["synced", "synced"]);
      expect(holder.roles.cache.has("rep-x")).toBe(false);
      expect(holder.roles.cache.has("rep-y")).toBe(false);
      expect(holder.roles.cache.has("rep-z")).toBe(true); // the current role is never stripped
    });

    it("does not strip a role that was rebound before its queued release ran", async () => {
      const holder = makeMember(U1, ["rep-x"]);
      const client = makeClient({ members: [holder], roles: { "rep-x": {}, "rep-y": {} } });
      const state = bindingStore("rep-x");
      let evidence: { roleId: string; userIds: string[] } | null = null;
      await runRepRoleTransition(async () => {
        evidence = await snapshotRepRoleForRelease(CLAN_A);
        state.role = "rep-y"; // X -> Y; release of X is queued by the caller...
      });
      await runRepRoleTransition(async () => {
        state.role = "rep-x"; // ...but another configure rebinds X first.
      });
      const result = await releaseRepRole(client, { roleId: evidence!.roleId, clanTag: CLAN_A, userIds: evidence!.userIds });
      expect(result.status).toBe("role_conflict");
      expect(holder.roles.remove).not.toHaveBeenCalled();
      expect(formatRepRoleReleaseSummary(result)).not.toContain("OPERATOR ACTION REQUIRED");
    });

    it("stops releasing the moment the role is rebound mid-release", async () => {
      const state = bindingStore(null);
      const first = makeMember(U1, ["rep-x"]);
      const second = makeMember(U2, ["rep-x"]);
      first.roles.remove.mockImplementation(async () => {
        state.role = "rep-x"; // a configure re-binds the role right after the first removal
      });
      const client = makeClient({ members: [first, second], roles: { "rep-x": {} } });
      const result = await releaseRepRole(client, { roleId: "rep-x", clanTag: CLAN_A, userIds: [U1, U2] });
      expect(first.roles.remove).toHaveBeenCalledTimes(1);
      expect(second.roles.remove).not.toHaveBeenCalled();
      expect(result.status).toBe("role_conflict");
      expect(result.failedUserIds).toEqual([U2]);
      const text = formatRepRoleReleaseSummary(result);
      expect(text).toContain("must not be removed manually");
      expect(text).not.toContain("OPERATOR ACTION REQUIRED");
    });

    it("stops releasing when another purpose takes the role mid-release", async () => {
      bindingStore(null);
      const first = makeMember(U1, ["rep-x"]);
      const second = makeMember(U2, ["rep-x"]);
      first.roles.remove.mockImplementation(async () => {
        prismaMock.autoRoleRule.findMany.mockResolvedValue([{ discordRoleId: "rep-x" }]);
      });
      const client = makeClient({ members: [first, second], roles: { "rep-x": {} } });
      const result = await releaseRepRole(client, { roleId: "rep-x", clanTag: CLAN_A, userIds: [U1, U2] });
      expect(second.roles.remove).not.toHaveBeenCalled();
      expect(result.status).toBe("role_conflict");
      expect(result.detail).toContain("autorole");
    });

    it("only recommends manual cleanup for verified-unmanaged roles", () => {
      const base = { clanTag: CLAN_A, roleId: "rep-x", expectedUserCount: 1, unlinkedRepTagCount: 0, added: [], removed: [], alreadyCorrect: 0, absentUserIds: [], removalsSkipped: false } as const;
      const failedWrites = formatRepRoleReleaseSummary({ ...base, status: "synced", failedUserIds: [U1] } as any);
      expect(failedWrites).toContain("OPERATOR ACTION REQUIRED");
      expect(failedWrites).toContain("may be removed manually");
      const unsafe = formatRepRoleReleaseSummary({ ...base, status: "role_unsafe", detail: "cannot manage", failedUserIds: [U1] } as any);
      expect(unsafe).toContain("may be removed manually");
      for (const status of ["role_conflict", "error", "role_not_found", "guild_not_configured"]) {
        const text = formatRepRoleReleaseSummary({ ...base, status, detail: "x", failedUserIds: [U1] } as any);
        expect(text).not.toContain("OPERATOR ACTION REQUIRED");
        expect(text).not.toMatch(/may be removed manually|remove it manually/);
        expect(text).toMatch(/NOT released/);
      }
    });
  });

  describe("validation", () => {
    const base = {
      id: "r1",
      guild: { id: GUILD_ID, channels: { cache: new Map() } },
      managed: false,
      editable: true,
      permissions: { has: () => false },
    } as any;

    it("accepts a plain manageable role and rejects unsafe ones, including channel-overwrite roles", () => {
      expect(assessRepRoleSafety(base, GUILD_ID)).toBeNull();
      expect(assessRepRoleSafety({ ...base, guild: { id: "x" } }, GUILD_ID)).toBe("role_not_in_guild");
      expect(assessRepRoleSafety({ ...base, id: GUILD_ID }, GUILD_ID)).toBe("everyone_role");
      expect(assessRepRoleSafety({ ...base, managed: true }, GUILD_ID)).toBe("managed_role");
      expect(assessRepRoleSafety({ ...base, editable: false }, GUILD_ID)).toBe("bot_cannot_manage_role");
      const admin = { ...base, permissions: { has: (f: bigint) => f === PermissionFlagsBits.Administrator } };
      expect(assessRepRoleSafety(admin, GUILD_ID)).toBe("privileged_role");
      const overwritten = {
        ...base,
        guild: {
          id: GUILD_ID,
          channels: { cache: new Map([["c1", { permissionOverwrites: { cache: new Map([["r1", {}]]) } }]]) },
        },
      };
      expect(assessRepRoleSafety(overwritten, GUILD_ID)).toBe("channel_overwrite_role");
    });

    it("detects roles owned by another clan or purpose, but allows the same clan's own rep role", async () => {
      seed({ bindings: [], reps: [], links: [], conflictClans: [{ tag: CLAN_B, leadRoleId: "r1" }] });
      expect(await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: CLAN_A })).toContain("lead role");

      seed({ bindings: [{ tag: CLAN_B, repRoleId: "r1" }], reps: [], links: [] });
      expect(await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: CLAN_A })).toContain("rep role for");

      seed({ bindings: [{ tag: CLAN_A, repRoleId: "r1" }], reps: [], links: [] });
      expect(await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: CLAN_A })).toBeNull();

      seed({ bindings: [], reps: [], links: [], autoroleRuleRoleIds: ["r1"] });
      expect(await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: CLAN_A })).toContain("autorole");

      seed({ bindings: [], reps: [], links: [] });
      expect(
        await findRepRoleConflict({ roleId: "r1", guildId: GUILD_ID, clanTag: CLAN_A, pendingOtherRoleIds: ["r1"] }),
      ).toContain("same command");
    });
  });

  describe("resolveRepRoleNotificationTarget", () => {
    const bound = () => seed({ bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }], reps: [], links: [] });

    it("accepts the clan's own configured, safe, mentionable rep role", async () => {
      const client = makeClient({ members: [] });
      bound();
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a" })).toEqual({
        ok: true,
        roleId: "rep-a",
      });
    });

    it("uses a scoped rep role and treats a scoped cleared role as authoritative over legacy", async () => {
      const client = makeClient({ members: [], roles: { "scoped-rep": {}, "legacy-rep": {} } });
      seed({ bindings: [{ tag: CLAN_A, repRoleId: "legacy-rep" }], reps: [], links: [] });
      const scopedRepRows = [{ clanTag: CLAN_A, repRoleId: "scoped-rep" as string | null }];
      prismaMock.trackedClanGuildConfig.findMany.mockImplementation(async (args: any) =>
        args.select?.clanRoleId
          ? []
          : scopedRepRows.filter((row) => args.where?.repRoleId?.not !== null || row.repRoleId !== null));
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "scoped-rep" }))
        .toEqual({ ok: true, roleId: "scoped-rep" });
      scopedRepRows[0].clanTag = CLAN_B;
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "scoped-rep" }))
        .toMatchObject({ ok: false, reason: "role_conflict" });
      scopedRepRows[0].clanTag = CLAN_A;
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "legacy-rep" }))
        .toMatchObject({ ok: false, reason: "binding_changed" });

      scopedRepRows[0].repRoleId = null;
      prismaMock.trackedClanGuildConfig.findMany.mockImplementation(async (args: any) =>
        args.select?.clanRoleId
          ? []
          : scopedRepRows.filter((row) => args.where?.repRoleId?.not !== null || row.repRoleId !== null));
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "legacy-rep" }))
        .toMatchObject({ ok: false, reason: "binding_changed" });
    });

    it("rejects a rep role owned by a scoped clan, lead, or notify role", async () => {
      const client = makeClient({ members: [] });
      seed({ bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }], reps: [], links: [] });
      for (const ownerField of ["clanRoleId", "leadRoleId", "notifyRole"]) {
        prismaMock.trackedClanGuildConfig.findMany.mockImplementation(async (args: any) =>
          args.select?.clanRoleId
            ? [{ clanTag: CLAN_B, [ownerField]: "rep-a" }]
            : []);
        expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a" }))
          .toMatchObject({ ok: false, reason: "role_conflict" });
      }
    });

    it("reports not configured, unset server, other-server and deleted roles without a target", async () => {
      const client = makeClient({ members: [], otherGuild: { members: [], roles: { "foreign-role": {} } } });
      bound();
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: null })).toMatchObject({
        ok: false,
        reason: "rep_role_not_configured",
      });
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "foreign-role" })).toMatchObject({
        ok: false,
        reason: "role_not_found",
      });
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "deleted" })).toMatchObject({
        ok: false,
        reason: "role_not_found",
      });
      delete process.env.GUILD_ID;
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a" })).toMatchObject({
        ok: false,
        reason: "guild_not_configured",
      });
    });

    it("rejects roles no longer bound to the clan, bound to another clan, or owned by another purpose", async () => {
      const client = makeClient({ members: [] });
      seed({ bindings: [], reps: [], links: [] });
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a" })).toMatchObject({
        ok: false,
        reason: "binding_changed",
      });
      seed({ bindings: [{ tag: CLAN_B, repRoleId: "rep-a" }], reps: [], links: [] });
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a" })).toMatchObject({
        ok: false,
        reason: "role_conflict",
      });
      seed({
        bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }],
        reps: [],
        links: [],
        conflictClans: [{ tag: CLAN_B, clanRoleId: "rep-a" }],
      });
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a" })).toMatchObject({
        ok: false,
        reason: "role_conflict",
      });
    });

    it("evaluates mention rights in the destination channel and rejects foreign guilds/channels", async () => {
      bound();
      const client = makeClient({ members: [], roles: { "rep-a": { mentionable: false } } });
      client.guild.members.me = { permissions: { has: () => true } };
      const denied = { guildId: GUILD_ID, permissionsFor: () => ({ has: () => false }) };
      const allowed = { guildId: GUILD_ID, permissionsFor: (m: unknown) => (m === client.guild.members.me ? { has: () => true } : null) };
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a", channel: denied })).toMatchObject({
        ok: false,
        reason: "role_not_mentionable",
      });
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a", channel: allowed })).toEqual({
        ok: true,
        roleId: "rep-a",
      });
      expect(
        await resolveRepRoleNotificationTarget(client, {
          clanTag: CLAN_A,
          repRoleId: "rep-a",
          channel: { guildId: OTHER_GUILD_ID, permissionsFor: () => ({ has: () => true }) },
        }),
      ).toMatchObject({ ok: false, reason: "destination_guild_mismatch" });
      expect(
        await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a", guildId: OTHER_GUILD_ID, channel: allowed }),
      ).toMatchObject({ ok: false, reason: "destination_guild_mismatch" });
    });

    it("rejects unsafe and non-mentionable roles, and fails closed on read errors", async () => {
      bound();
      const unsafe = makeClient({ members: [], roles: { "rep-a": { privileged: true } } });
      const r = await resolveRepRoleNotificationTarget(unsafe, { clanTag: CLAN_A, repRoleId: "rep-a" });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason.startsWith("role_unsafe")).toBe(true);

      const quiet = makeClient({ members: [], roles: { "rep-a": { mentionable: false } } });
      expect(await resolveRepRoleNotificationTarget(quiet, { clanTag: CLAN_A, repRoleId: "rep-a" })).toMatchObject({
        ok: false,
        reason: "role_not_mentionable",
      });
      quiet.guild.members.me = { permissions: { has: () => true } };
      expect(await resolveRepRoleNotificationTarget(quiet, { clanTag: CLAN_A, repRoleId: "rep-a" })).toEqual({
        ok: true,
        roleId: "rep-a",
      });

      const client = makeClient({ members: [] });
      prismaMock.trackedClan.findMany.mockRejectedValue(new Error("db down"));
      expect(await resolveRepRoleNotificationTarget(client, { clanTag: CLAN_A, repRoleId: "rep-a" })).toMatchObject({
        ok: false,
        reason: "validation_read_failed",
      });
    });
  });

  describe("weight alert delivery with the real rep-role resolver", () => {
    async function deliver(params: {
      guildId?: string;
      roleFlags?: RoleFlags;
      roleMissing?: boolean;
      throwValidationRead?: boolean;
      scopedRoute?: { clanTag: string; leaderChannelId: string | null; repRoleId: string | null };
    }) {
      seed({ bindings: [{ tag: CLAN_A, repRoleId: "rep-a" }], reps: [], links: [] });
      if (params.throwValidationRead) {
        prismaMock.trackedClan.findMany.mockRejectedValueOnce(new Error("validation database unavailable"));
      }
      const { db, submittedAt } = makeWeightAlertDb(params.scopedRoute ? "legacy-rep" : "rep-a");
      db.trackedClanGuildConfig.findMany.mockResolvedValue(params.scopedRoute ? [params.scopedRoute] : []);
      const send = vi.fn(async () => ({ id: "alert-message" }));
      const targetRoleId = params.scopedRoute?.repRoleId ?? "rep-a";
      const client = makeClient({ members: [], roles: params.roleMissing ? {} : { [targetRoleId]: params.roleFlags ?? {} } });
      const channel = {
        guildId: params.guildId ?? GUILD_ID,
        isTextBased: () => true,
        permissionsFor: () => ({ has: () => false }),
        send,
      };
      client.channels = { fetch: vi.fn(async (channelId: string) => channelId === (params.scopedRoute?.leaderChannelId ?? "channel-1") ? channel : null) };
      const result = await new FwaWeightAlertDeliveryService({ db, randomUUID: () => "claim-1" } as any)
        .evaluateAndDeliver({ client, now: new Date(submittedAt.getTime() + 24 * 60 * 60 * 1000) });
      return { result, send };
    }

    it("uses the real resolver and allows only the safe rep role in the outgoing payload", async () => {
      const { result, send } = await deliver({});
      expect(result.counts.sentCount).toBe(1);
      expect(send).toHaveBeenCalledWith({
        content: expect.stringContaining("<@&rep-a>"),
        allowedMentions: { parse: [], roles: ["rep-a"] },
      });
    });

    it("routes through the scoped channel and validates/mentions its scoped rep role", async () => {
      const scopedRoute = { clanTag: CLAN_A, leaderChannelId: "scoped-channel", repRoleId: "scoped-rep" };
      prismaMock.trackedClanGuildConfig.findMany.mockImplementation(async (args: any) =>
        args.select?.clanRoleId
          ? []
          : [{ clanTag: CLAN_A, repRoleId: "scoped-rep" }]);
      const { result, send } = await deliver({ scopedRoute });
      expect(result.counts.sentCount).toBe(1);
      expect(send).toHaveBeenCalledWith({
        content: expect.stringContaining("<@&scoped-rep>"),
        allowedMentions: { parse: [], roles: ["scoped-rep"] },
      });
    });

    it("does not deliver into a destination in another guild", async () => {
      const { result, send } = await deliver({ guildId: OTHER_GUILD_ID });
      expect(result.counts.failedCount).toBe(1);
      expect(send).not.toHaveBeenCalled();
    });

    it.each([
      ["missing role", { roleFlags: undefined, roleMissing: true }],
      ["privileged role", { roleFlags: { privileged: true } }],
      ["unmentionable role", { roleFlags: { mentionable: false } }],
      ["resolver validation read throws", { throwValidationRead: true }],
    ] as const)("sends without a role ping for %s", async (_label, scenario) => {
      const { result, send } = await deliver(scenario as any);
      expect(result.counts.sentCount).toBe(1);
      expect(send).toHaveBeenCalledWith({
        content: expect.not.stringMatching(/<@&/),
        allowedMentions: { parse: [], roles: [] },
      });
    });
  });

  it("playerLinkChangeNotifier fans out and isolates listener failures", () => {
    const good = vi.fn();
    const offBad = onPlayerLinkChanged(() => {
      throw new Error("boom");
    });
    const offGood = onPlayerLinkChanged(good);
    notifyPlayerLinkChanged({ discordUserIds: [U1] });
    expect(good).toHaveBeenCalledWith({ discordUserIds: [U1] });
    offBad();
    offGood();
    notifyPlayerLinkChanged({ discordUserIds: [U2] });
    expect(good).toHaveBeenCalledTimes(1);
  });
});
