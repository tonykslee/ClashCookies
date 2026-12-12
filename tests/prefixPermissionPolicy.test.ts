import { describe, expect, it, vi } from "vitest";
import { PREFIX_COMMAND_PERMISSION_TARGETS, CommandPermissionService } from "../src/services/CommandPermissionService";

const GUILD = "100000000000000001"; // the @everyone role id equals the guild id
const FWA_REP = "200000000000000001";
const OTHER = "200000000000000002";
const LEGACY = "200000000000000003";

function store(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => void values.set(key, value)),
    delete: vi.fn(async (key: string) => void values.delete(key)),
  } as any;
}

const member = (roleIds: string[], isAdministrator = false) => ({ userId: "900000000000000001", guildId: GUILD, isAdministrator, roleIds: [GUILD, ...roleIds] });
const REP = member([FWA_REP]);
const MIXED = member([FWA_REP, OTHER]);
const UNRELATED = member([OTHER]);
const PLAIN = member([]);

/** Purpose: every family, evaluated exactly as the runtime does. */
const can = (service: CommandPermissionService, target: string, actor: ReturnType<typeof member>) =>
  service.canActorUseAnyTarget([target], actor, { exclusionsWin: true });

const PUBLIC_BY_DEFAULT = ["prefix:welcome", "prefix:help", "prefix:ticket"];
const ADMIN_BY_DEFAULT = ["prefix:layout", "prefix:clan"];

describe("prefix family permissions: @everyone is the public-default switch", () => {
  it.each(PUBLIC_BY_DEFAULT)("%s: remove @everyone, add FWA Rep, list, execute, then remove the last grant", async (target) => {
    const service = new CommandPermissionService(store());
    expect(await can(service, target, UNRELATED)).toBe(true);

    expect((await service.removeRoleAccess(target, GUILD, GUILD)).outcome).toBe("excluded");
    expect(await can(service, target, PLAIN)).toBe(false);
    expect(await can(service, target, REP)).toBe(false);
    expect(await service.getEffectiveAllowedRoleSummary(target, GUILD)).toEqual({ everyone: false, roleIds: [], excludedRoleIds: [] });
    expect(await service.getPolicySummary(target, GUILD)).toContain("Administrator only");

    expect((await service.addRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("added");
    expect(await can(service, target, REP)).toBe(true);
    expect(await can(service, target, MIXED)).toBe(true); // @everyone + FWA Rep + unrelated
    expect(await can(service, target, UNRELATED)).toBe(false);
    expect(await can(service, target, PLAIN)).toBe(false);
    expect(await can(service, target, member([], true))).toBe(true);
    expect(await service.getEffectiveAllowedRoleSummary(target, GUILD)).toEqual({ everyone: false, roleIds: [FWA_REP], excludedRoleIds: [] });
    const summary = await service.getPolicySummary(target, GUILD);
    expect(summary).toContain(`<@&${FWA_REP}>`);
    expect(summary).toContain("Administrator only");

    expect((await service.removeRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("removed");
    expect(await can(service, target, REP)).toBe(false);
    expect(await can(service, target, member([], true))).toBe(true);
    expect(await service.getEffectiveAllowedRoleSummary(target, GUILD)).toEqual({ everyone: false, roleIds: [], excludedRoleIds: [] });
  });

  it.each(PUBLIC_BY_DEFAULT)("%s: restoring @everyone reopens the family without clearing named exclusions", async (target) => {
    const service = new CommandPermissionService(store());
    await service.removeRoleAccess(target, OTHER, GUILD); // named exclusion while public
    await service.removeRoleAccess(target, GUILD, GUILD);
    await service.addRoleAccess(target, FWA_REP, GUILD);

    expect((await service.addRoleAccess(target, GUILD, GUILD)).outcome).toBe("restored");
    expect(await can(service, target, PLAIN)).toBe(true);
    expect(await can(service, target, REP)).toBe(true);
    expect(await can(service, target, UNRELATED)).toBe(false); // still excluded
    expect(await can(service, target, MIXED)).toBe(false); // exclusion beats FWA Rep
    expect(await service.getEffectiveAllowedRoleSummary(target, GUILD)).toEqual({ everyone: true, roleIds: [], excludedRoleIds: [OTHER] });
  });

  it.each(PUBLIC_BY_DEFAULT)("%s: a named exclusion still wins over an explicit grant and over @everyone", async (target) => {
    const service = new CommandPermissionService(store());
    await service.removeRoleAccess(target, FWA_REP, GUILD);
    expect(await can(service, target, REP)).toBe(false);
    expect(await can(service, target, MIXED)).toBe(false);
    expect(await can(service, target, UNRELATED)).toBe(true);
    // Re-adding clears the exclusion; the role is allowed again through the public default.
    expect((await service.addRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("restored");
    expect(await can(service, target, REP)).toBe(true);
  });

  it.each(PUBLIC_BY_DEFAULT)("%s: a role removed while public and re-added after @everyone is removed is explicitly granted", async (target) => {
    const service = new CommandPermissionService(store());
    await service.removeRoleAccess(target, FWA_REP, GUILD);
    await service.removeRoleAccess(target, GUILD, GUILD);
    expect((await service.addRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("restored");
    expect(await can(service, target, REP)).toBe(true);
    expect(await can(service, target, PLAIN)).toBe(false);
    expect(await service.getEffectiveAllowedRoleSummary(target, GUILD)).toMatchObject({ everyone: false, roleIds: [FWA_REP] });
  });

  it.each(PUBLIC_BY_DEFAULT)("%s: repeated operations are idempotent", async (target) => {
    const settings = store();
    const service = new CommandPermissionService(settings);
    expect((await service.addRoleAccess(target, GUILD, GUILD)).outcome).toBe("already_allowed");
    expect((await service.removeRoleAccess(target, GUILD, GUILD)).outcome).toBe("excluded");
    expect((await service.removeRoleAccess(target, GUILD, GUILD)).outcome).toBe("already_excluded");
    expect((await service.addRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("added");
    const snapshot = JSON.stringify([...settings.values]);
    expect((await service.addRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("already_allowed");
    expect(JSON.stringify([...settings.values])).toBe(snapshot);
    expect((await service.removeRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("removed");
    expect((await service.removeRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("no_op");
    expect((await service.addRoleAccess(target, GUILD, GUILD)).outcome).toBe("restored");
    expect((await service.addRoleAccess(target, GUILD, GUILD)).outcome).toBe("already_allowed");
    expect(await can(service, target, PLAIN)).toBe(true);
  });

  it.each(ADMIN_BY_DEFAULT)("%s: stays administrator-only until granted; @everyone can be granted and revoked", async (target) => {
    const service = new CommandPermissionService(store());
    expect(await can(service, target, REP)).toBe(false);
    expect((await service.removeRoleAccess(target, GUILD, GUILD)).outcome).toBe("no_op");
    expect((await service.addRoleAccess(target, FWA_REP, GUILD)).outcome).toBe("added");
    expect(await can(service, target, MIXED)).toBe(true);
    expect(await can(service, target, UNRELATED)).toBe(false);
    expect((await service.addRoleAccess(target, GUILD, GUILD)).outcome).toBe("added");
    expect(await can(service, target, PLAIN)).toBe(true);
    expect(await service.getEffectiveAllowedRoleSummary(target, GUILD)).toMatchObject({ everyone: true });
    await service.removeRoleAccess(target, OTHER, GUILD); // named exclusion on a public family
    expect(await can(service, target, UNRELATED)).toBe(false);
    expect(await can(service, target, REP)).toBe(true);
    expect((await service.removeRoleAccess(target, GUILD, GUILD)).outcome).toBe("removed");
    expect(await can(service, target, PLAIN)).toBe(false);
    expect(await can(service, target, REP)).toBe(true); // explicit grant remains
    expect(await can(service, target, member([OTHER], true))).toBe(true);
  });

  it("covers all five families and keeps administrator and owner bypass", async () => {
    expect([...PREFIX_COMMAND_PERMISSION_TARGETS].sort()).toEqual([...PUBLIC_BY_DEFAULT, ...ADMIN_BY_DEFAULT].sort());
    vi.stubEnv("OWNER_DISCORD_USER_IDS", "900000000000000001");
    try {
      const service = new CommandPermissionService(store());
      for (const target of PREFIX_COMMAND_PERMISSION_TARGETS) {
        await service.removeRoleAccess(target, GUILD, GUILD);
        expect(await can(service, target, PLAIN)).toBe(true); // owner
      }
    } finally {
      vi.unstubAllEnvs();
    }
    const service = new CommandPermissionService(store());
    for (const target of PREFIX_COMMAND_PERMISSION_TARGETS) {
      await service.removeRoleAccess(target, GUILD, GUILD);
      expect(await can(service, target, member([], true))).toBe(true);
    }
  });

  it("preserves previously saved configuration", async () => {
    const service = new CommandPermissionService(
      store({
        "command_roles_additions:prefix:help": FWA_REP,
        "command_roles_exclusions:prefix:help": OTHER,
        "command_roles:prefix:ticket": LEGACY,
      }),
    );
    expect(await can(service, "prefix:help", PLAIN)).toBe(true);
    expect(await can(service, "prefix:help", UNRELATED)).toBe(false);
    expect(await can(service, "prefix:ticket", member([LEGACY]))).toBe(true);
    expect(await can(service, "prefix:ticket", MIXED)).toBe(false); // legacy whitelist stays restrictive
    expect(await can(service, "prefix:ticket", PLAIN)).toBe(false);
  });

  it("does not change unrelated slash-command semantics", async () => {
    const service = new CommandPermissionService(store());
    // A slash target keeps the per-role rule: @everyone exclusion does not become a switch.
    await service.removeRoleAccess("help", GUILD, GUILD);
    expect((await service.addRoleAccess("help", FWA_REP, GUILD)).outcome).toBe("already_allowed");
    expect(await service.getPolicySummary("help", GUILD)).toContain("Everyone can use this command");
    expect(await service.getEffectiveAllowedRoleSummary("help", GUILD)).toMatchObject({ everyone: true });
  });
});
