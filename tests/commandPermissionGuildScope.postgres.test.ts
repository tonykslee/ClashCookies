import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRole } from "../src/commands/CommandRole";
import { prisma } from "../src/prisma";
import {
  COMMAND_PERMISSION_TARGETS,
  CommandPermissionService,
  getPermissionTargetsForGuild,
} from "../src/services/CommandPermissionService";
import { findRoleOwnershipConflicts } from "../src/services/TrackedClanRepRoleSyncService";

/**
 * Real PostgreSQL proof that one server can neither read nor change another's `/permission` policy.
 * Skipped unless COMMAND_PERMISSION_SCOPE_PG_TEST_URL names a disposable loopback database with the
 * Prisma schema (see scripts/verify-postgres-suites.sh).
 */
const databaseUrl = process.env.COMMAND_PERMISSION_SCOPE_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const OWNER = "100000000000000001";
const OTHER = "200000000000000002";
const THIRD = "300000000000000003";
const ROLE_A = "111111111111111111";
const ROLE_B = "222222222222222222";
const ROLE_X = "999999999999999999";

/** The owner server's policy exactly as earlier releases stored it. */
const LEGACY_ROWS: Record<string, string> = {
  "command_roles:war": ROLE_A,
  "command_roles_additions:sync:time:post": ROLE_A,
  "command_roles_exclusions:help": ROLE_A,
  "command_roles_restrictive:notify": "1",
  [`fwa_leader_role:${OWNER}`]: ROLE_A,
};

const service = new CommandPermissionService();

async function rows(): Promise<Record<string, string>> {
  const all = await prisma.botSetting.findMany({ orderBy: { key: "asc" } });
  return Object.fromEntries(all.map((row) => [row.key, row.value]));
}

function actor(guildId: string, roleIds: string[]) {
  return { userId: "1", guildId, isAdministrator: false, roleIds };
}

/** What a member's slash invocation of `/permission add` resolves to in the dispatcher's gate. */
const canManage = (guildId: string, roleIds: string[], isAdministrator = false) =>
  service.canActorUseAnyTarget(["permission:add", "permission"], { ...actor(guildId, roleIds), isAdministrator });

async function autocomplete(guildId: string, query: string): Promise<string[]> {
  let choices: Array<{ value: string }> = [];
  await CommandRole.autocomplete!({
    guildId,
    options: { getFocused: () => ({ name: "command", value: query }) },
    respond: vi.fn(async (value: Array<{ value: string }>) => void (choices = value)),
  } as any);
  return choices.map((choice) => choice.value);
}

const can = (guildId: string, target: string, roleId: string) =>
  service.canActorUseAnyTarget([target], actor(guildId, [roleId]));

/** A `/permission` invocation from one server's administrator. */
async function runPermission(guildId: string, subcommand: string, command: string, roleId?: string) {
  const replies: string[] = [];
  const reply = vi.fn(async (input: any) => void replies.push(String(input?.content ?? "")));
  const role = roleId ? { id: roleId } : null;
  await CommandRole.run(
    {} as any,
    {
      guildId,
      user: { id: "1" },
      inGuild: () => true,
      deferReply: vi.fn(async () => undefined),
      editReply: reply,
      reply,
      followUp: reply,
      deferred: true,
      replied: false,
      options: {
        getSubcommand: () => subcommand,
        getString: () => command,
        getRole: (name: string) => (name === "role" ? role : null),
      },
    } as any,
    {} as any,
  );
  return replies.join("\n");
}

describe.skipIf(!databaseUrl)("command permission server isolation (PostgreSQL)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    vi.stubEnv("GUILD_ID", OWNER);
    vi.stubEnv("OWNER_DISCORD_USER_IDS", "");
    vi.stubEnv("OWNER_DISCORD_USER_ID", "");
    // `/base-contest` targets are offered only to an approved server.
    vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", OTHER);
    await prisma.botSetting.deleteMany();
    await prisma.botSetting.createMany({
      data: Object.entries(LEGACY_ROWS).map(([key, value]) => ({ key, value })),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await prisma.botSetting.deleteMany();
    await prisma.$disconnect();
  });

  it("keeps the configured server's stored policy effective without rewriting it", async () => {
    await expect(can(OWNER, "war", ROLE_A)).resolves.toBe(true);
    await expect(can(OWNER, "war", ROLE_B)).resolves.toBe(false);
    await expect(can(OWNER, "help", ROLE_A)).resolves.toBe(false);
    await expect(can(OWNER, "notify", ROLE_A)).resolves.toBe(false);
    await expect(can(OWNER, "sync:time:post", ROLE_A)).resolves.toBe(true);
    await expect(rows()).resolves.toEqual(LEGACY_ROWS);
  });

  it("never shows or applies the configured server's policy in another server", async () => {
    for (const target of COMMAND_PERMISSION_TARGETS) {
      await expect(service.getPolicySummary(target, OTHER), target).resolves.not.toContain(ROLE_A);
      const policy = await service.getPermissionPolicy(target, OTHER, { includeKnownParents: true });
      expect(policy.hasCustomPolicy, target).toBe(false);
    }
    await expect(service.getAllowedRoleIds("war", OTHER)).resolves.toEqual([]);
    // Built-in defaults apply instead of the owner's whitelist, exclusion and restrictive marker.
    await expect(can(OTHER, "war", ROLE_B)).resolves.toBe(true);
    await expect(can(OTHER, "help", ROLE_A)).resolves.toBe(true);
    await expect(can(OTHER, "notify", ROLE_A)).resolves.toBe(true);
    await expect(can(OTHER, "sync:time:post", ROLE_A)).resolves.toBe(false);
  });

  it("cannot change the configured server's rows through /permission from another server", async () => {
    // Only commands registered in the other server are reachable through /permission there.
    await runPermission(OTHER, "remove", "help", ROLE_A);
    await runPermission(OTHER, "add", "help", ROLE_B);
    await runPermission(OTHER, "add", "announce:template", ROLE_A);
    await runPermission(OTHER, "remove", "base-contest:setup", ROLE_A);
    await runPermission(OTHER, "add", "permission:add", ROLE_B);

    const after = await rows();
    const unprefixed = Object.fromEntries(Object.entries(after).filter(([key]) => !key.startsWith("guild:")));
    expect(unprefixed).toEqual(LEGACY_ROWS);
    const written = Object.keys(after).filter((key) => key.startsWith("guild:"));
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((key) => key.startsWith(`guild:${OTHER}:`))).toBe(true);
    await expect(can(OWNER, "war", ROLE_A)).resolves.toBe(true);
    await expect(can(OWNER, "war", ROLE_B)).resolves.toBe(false);
    await expect(can(OWNER, "sync:time:post", ROLE_B)).resolves.toBe(false);
    await expect(can(OWNER, "help", ROLE_B)).resolves.toBe(true);
    await expect(can(OWNER, "help", ROLE_A)).resolves.toBe(false);
  });

  it("keeps two other servers, and the configured server's later changes, apart", async () => {
    await service.addRoleAccess("sync:time:post", ROLE_B, OTHER);
    await service.removeRoleAccess("help", ROLE_X, THIRD);
    const scoped = async (guildId: string) =>
      Object.fromEntries(Object.entries(await rows()).filter(([key]) => key.startsWith(`guild:${guildId}:`)));
    const [other, third] = [await scoped(OTHER), await scoped(THIRD)];

    await service.addRoleAccess("war", ROLE_X, OWNER);
    await service.removeRoleAccess("sync:time:post", ROLE_B, OWNER);

    await expect(scoped(OTHER)).resolves.toEqual(other);
    await expect(scoped(THIRD)).resolves.toEqual(third);
    await expect(can(OTHER, "sync:time:post", ROLE_B)).resolves.toBe(true);
    await expect(can(THIRD, "sync:time:post", ROLE_B)).resolves.toBe(false);
    await expect(can(THIRD, "help", ROLE_X)).resolves.toBe(false);
    await expect(can(OTHER, "help", ROLE_X)).resolves.toBe(true);
    await expect(service.getPolicySummary("sync:time:post", THIRD)).resolves.not.toContain(ROLE_B);
    // The configured server still writes the original key names.
    await expect(rows()).resolves.toMatchObject({ "command_roles:war": `${ROLE_A},${ROLE_X}` });
  });

  it("answers /permission list with the asking server's policy only", async () => {
    await service.addRoleAccess("base-contest:setup", ROLE_B, OTHER);
    await service.addRoleAccess("sync:time:post", ROLE_B, OTHER);

    const other = await runPermission(OTHER, "list", "base-contest:setup");
    expect(other).toContain(ROLE_B);
    expect(other).not.toContain(ROLE_A);
    const owner = await runPermission(OWNER, "list", "sync:time:post");
    expect(owner).toContain(ROLE_A);
    expect(owner).not.toContain(ROLE_B);
    await expect(runPermission(OWNER, "list", "base-contest:setup")).resolves.not.toContain(ROLE_B);
  });

  it("limits rep-role conflict checks to the server's own permission settings", async () => {
    await service.addRoleAccess("sync:time:post", ROLE_B, OTHER);
    const conflicts = async (guildId: string) =>
      [...(await findRoleOwnershipConflicts([ROLE_A, ROLE_B], guildId)).keys()].sort();

    await expect(conflicts(OWNER)).resolves.toEqual([ROLE_A]);
    await expect(conflicts(OTHER)).resolves.toEqual([ROLE_B]);
    await expect(conflicts(THIRD)).resolves.toEqual([]);
  });

  it("reads no server's policy when the caller names no server", async () => {
    const policy = await service.getPermissionPolicy("war");
    expect(policy).toMatchObject({ hasCustomPolicy: false, legacyRoleIds: [], addedRoleIds: [] });
  });

  it("offers another server only the targets of commands registered there", async () => {
    const other = getPermissionTargetsForGuild(OTHER) as readonly string[];
    expect(other).toEqual(expect.arrayContaining(["help", "announce:template", "dusk", "transfer-hub", "base-contest:setup", "permission:add", "shop", "developer", "level"]));
    for (const target of other) {
      // `/duskit` is pilot-only.
      expect(["help", "announce", "dusk", "transfer-hub", "base-contest", "permission", "link", "accounts", "shop", "todo", "remindme", "developer", "roster", "level"], target).toContain(target.split(":")[0]);
    }
    // Only the parts of /link and /accounts that other servers get.
    expect(other.filter((target) => ["link", "accounts"].includes(target.split(":")[0])).sort()).toEqual(
      ["accounts", "link", "link:create", "link:delete", "link:status", "link:verify"],
    );
    expect(getPermissionTargetsForGuild(OWNER)).toBe(COMMAND_PERMISSION_TARGETS);
    expect(getPermissionTargetsForGuild(undefined)).not.toContain("fwa:match");

    await expect(autocomplete(OTHER, "fwa")).resolves.toEqual([]);
    await expect(autocomplete(OTHER, "prefix")).resolves.toEqual([]);
    await expect(autocomplete(OTHER, "perm")).resolves.toContain("permission:add");
    await expect(autocomplete(OWNER, "fwa:match")).resolves.toContain("fwa:match");
    await expect(autocomplete(OWNER, "prefix")).resolves.toContain("prefix:layout");
  });

  it("refuses targets that are not registered in the asking server without writing anything", async () => {
    for (const target of ["fwa:match", "raids:review", "prefix:layout", "dusk-admin:audit", "war"]) {
      await expect(runPermission(OTHER, "add", target, ROLE_B), target).resolves.toContain("Unknown command target");
      await expect(runPermission(OTHER, "remove", target, ROLE_B), target).resolves.toContain("Unknown command target");
      await expect(runPermission(OTHER, "list", target), target).resolves.toContain("Unknown command target");
    }
    await expect(rows()).resolves.toEqual(LEGACY_ROWS);
    // The configured server may still manage those targets.
    await expect(runPermission(OWNER, "list", "fwa:match")).resolves.not.toContain("Unknown command target");
  });

  it("lets one server manage its own safe-command policy without touching any other server", async () => {
    await runPermission(OTHER, "add", "base-contest:setup", ROLE_B);
    await runPermission(OTHER, "remove", "help", ROLE_X);
    const written = Object.keys(await rows()).filter((key) => !(key in LEGACY_ROWS));
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((key) => key.startsWith(`guild:${OTHER}:`))).toBe(true);

    await expect(can(OTHER, "base-contest:setup", ROLE_B)).resolves.toBe(true);
    await expect(can(THIRD, "base-contest:setup", ROLE_B)).resolves.toBe(false);
    await expect(can(OWNER, "base-contest:setup", ROLE_B)).resolves.toBe(false);
    await expect(can(OTHER, "help", ROLE_X)).resolves.toBe(false);
    await expect(can(THIRD, "help", ROLE_X)).resolves.toBe(true);
    await expect(runPermission(OTHER, "list", "base-contest:setup")).resolves.toContain(ROLE_B);
    await expect(runPermission(THIRD, "list", "base-contest:setup")).resolves.not.toContain(ROLE_B);
  });

  it("enforces /permission itself per server: Administrator only until that server grants a role", async () => {
    await expect(canManage(OTHER, [ROLE_B])).resolves.toBe(false);
    await expect(canManage(OTHER, [], true)).resolves.toBe(true);

    await service.addRoleAccess("permission:add", ROLE_B, OTHER);
    await expect(canManage(OTHER, [ROLE_B])).resolves.toBe(true);
    await expect(canManage(THIRD, [ROLE_B])).resolves.toBe(false);
    await expect(canManage(OWNER, [ROLE_B])).resolves.toBe(false);

    // The configured server's own grants never carry into another server.
    await service.addRoleAccess("permission:add", ROLE_A, OWNER);
    await expect(canManage(OWNER, [ROLE_A])).resolves.toBe(true);
    await expect(canManage(OTHER, [ROLE_A])).resolves.toBe(false);
  });
});
