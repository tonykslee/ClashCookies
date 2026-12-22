import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRole } from "../src/commands/CommandRole";
import { prisma } from "../src/prisma";
import { COMMAND_PERMISSION_TARGETS, CommandPermissionService } from "../src/services/CommandPermissionService";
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
    await runPermission(OTHER, "remove", "war", ROLE_A);
    await runPermission(OTHER, "add", "war", ROLE_B);
    await runPermission(OTHER, "remove", "notify", ROLE_A);
    await runPermission(OTHER, "add", "help", ROLE_A);
    await runPermission(OTHER, "add", "sync:time:post", ROLE_B);

    const after = await rows();
    const unprefixed = Object.fromEntries(Object.entries(after).filter(([key]) => !key.startsWith("guild:")));
    expect(unprefixed).toEqual(LEGACY_ROWS);
    const written = Object.keys(after).filter((key) => key.startsWith("guild:"));
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((key) => key.startsWith(`guild:${OTHER}:`))).toBe(true);
    await expect(can(OWNER, "war", ROLE_A)).resolves.toBe(true);
    await expect(can(OWNER, "war", ROLE_B)).resolves.toBe(false);
    await expect(can(OWNER, "sync:time:post", ROLE_B)).resolves.toBe(false);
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
    await service.addRoleAccess("sync:time:post", ROLE_B, OTHER);

    const other = await runPermission(OTHER, "list", "sync:time:post");
    expect(other).toContain(ROLE_B);
    expect(other).not.toContain(ROLE_A);
    const owner = await runPermission(OWNER, "list", "sync:time:post");
    expect(owner).toContain(ROLE_A);
    expect(owner).not.toContain(ROLE_B);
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
});
