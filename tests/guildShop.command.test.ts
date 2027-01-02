import { beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";
import { GuildShopCommand } from "../src/commands/GuildShop";
import * as enrollment from "../src/services/DuskGuildEnrollmentService";
import * as shop from "../src/services/GuildShopService";
import * as delivery from "../src/services/duskRewards/shopRoleDelivery";
import * as safety from "../src/services/duskRewards/shopRoleSafety";
import { usePlatformPolicy } from "../src/services/platformPolicy/activePolicy";

const primaryId = "123456789012345678";
const pilotId = "223456789012345678";
const publicId = "323456789012345678";
const adminId = "423456789012345678";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv("GUILD_ID", primaryId);
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", pilotId);
  // The sale check has its own tests; here the fresh read finds nothing wrong.
  vi.spyOn(safety, "createShopRoleGateway").mockReturnValue({} as never);
  vi.spyOn(safety, "shopRoleListingProblem").mockResolvedValue(null);
});

type RunOptions = { guildId?: string; ownerId?: string; rolePosition?: number; stillAdmin?: boolean; confirm?: boolean; duration?: string; days?: number };

async function run(sub: string, options: RunOptions = {}) {
  const role = {
    id: "role", managed: false, editable: true, permissions: { has: () => false },
    guild: { id: options.guildId ?? publicId },
    // The caller's highest role sits at position 5.
    comparePositionTo: (other: { position: number }) => (options.rolePosition ?? 1) - other.position,
  };
  const editReply = vi.fn();
  await GuildShopCommand.run({} as never, {
    id: "i1",
    guildId: options.guildId ?? publicId,
    guild: {
      ownerId: options.ownerId ?? "owner",
      roles: { fetch: async () => role },
      members: {
        fetch: async () => ({
          roles: { highest: { position: 5 } },
          permissions: { has: () => options.stillAdmin ?? true },
        }),
      },
    },
    user: { id: adminId },
    memberPermissions: { has: (flag: bigint) => flag === PermissionFlagsBits.Administrator },
    options: {
      getSubcommand: () => sub,
      getRole: () => ({ id: role.id }),
      getString: (name: string) => (name === "duration" ? options.duration ?? null : "Item"),
      getInteger: (name: string) => (name === "days" ? options.days ?? null : 10),
      getUser: () => ({ id: "buyer" }),
      getBoolean: () => options.confirm ?? true,
    },
    deferReply: vi.fn(),
    editReply,
  } as never, {} as never);
  return String(editReply.mock.calls.at(-1)?.[0]?.content);
}

describe("/shop outside the primary server", () => {
  it("never sells a role the administrator could not give out themselves", async () => {
    const add = vi.spyOn(shop, "addGuildShopItem").mockResolvedValue("added");
    for (const rolePosition of [5, 9]) {
      expect(await run("add", { rolePosition })).toContain("below your highest role");
    }
    expect(add).not.toHaveBeenCalled();
    expect(await run("add", { rolePosition: 4 })).toBe("Item added.");
    expect(await run("add", { rolePosition: 9, ownerId: adminId })).toBe("Item added.");
    expect(await run("add", { rolePosition: 9, guildId: primaryId })).toBe("Item added.");
  });

  it("does not send members of a public server to /duskit", async () => {
    vi.spyOn(enrollment, "findDuskEnrollment").mockResolvedValue(null);
    const reply = await run("buy");
    expect(reply).toContain("not open in this server yet");
    expect(reply).not.toContain("/duskit");
    for (const guildId of [primaryId, pilotId]) expect(await run("buy", { guildId })).toContain("/duskit");
  });

  it("says Duskits are not open where the platform turned them off, before any balance is touched", async () => {
    usePlatformPolicy({ decide: () => "refused", offers: () => false, current: () => null });
    const enrolled = vi.spyOn(enrollment, "findDuskEnrollment");
    const bought = vi.spyOn(shop, "buyGuildShopItem");
    try {
      for (const guildId of [primaryId, pilotId, publicId]) {
        expect(await run("buy", { guildId })).toBe("Duskits are not open in this server yet.");
      }
    } finally {
      usePlatformPolicy(null);
    }
    expect(enrolled).not.toHaveBeenCalled();
    expect(bought).not.toHaveBeenCalled();
  });

  it("adds a permanent item unless a duration or days says timed, defaulting to 30 days", async () => {
    const add = vi.spyOn(shop, "addGuildShopItem").mockResolvedValue("added");
    for (const [options, durationDays] of [
      [{}, null], [{ duration: "timed" }, 30], [{ days: 7 }, 7], [{ duration: "timed", days: 90 }, 90],
    ] as const) {
      await run("add", options);
      expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ roleId: "role", durationDays, createdBy: adminId }));
    }
    add.mockClear();
    expect(await run("add", { duration: "permanent", days: 7 })).toContain("permanent item has no");
    vi.mocked(safety.shopRoleListingProblem).mockResolvedValue("Dusk already uses that role.");
    expect(await run("add")).toContain("Dusk already uses that role.");
    expect(add).not.toHaveBeenCalled();
  });

  it("acts on an order or ends a purchase only for a current Administrator who confirms", async () => {
    const resolve = vi.spyOn(shop, "resolveGuildShopPurchase").mockResolvedValue("may_arrive");
    const revoke = vi.spyOn(delivery, "revokeShopRoleGrant").mockResolvedValue("ended");
    for (const sub of ["deliver", "refund", "end"]) {
      expect(await run(sub, { stillAdmin: false })).toContain("Only a server administrator");
    }
    expect(await run("end", { confirm: false })).toContain("Nothing changed");
    expect(resolve).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    expect(await run("refund")).toContain("may still arrive");
    expect(await run("end")).toContain("No Duskits were returned");
    expect(revoke).toHaveBeenCalledWith(expect.objectContaining({ discordUserId: "buyer", roleId: "role" }));
  });
});
