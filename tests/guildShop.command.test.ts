import { beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";
import { GuildShopCommand } from "../src/commands/GuildShop";
import * as enrollment from "../src/services/DuskGuildEnrollmentService";
import * as shop from "../src/services/GuildShopService";
import { usePlatformPolicy } from "../src/services/platformPolicy/activePolicy";

const primaryId = "123456789012345678";
const pilotId = "223456789012345678";
const publicId = "323456789012345678";
const adminId = "423456789012345678";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv("GUILD_ID", primaryId);
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", pilotId);
});

async function run(sub: string, options: { guildId?: string; ownerId?: string; rolePosition?: number } = {}) {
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
      members: { fetch: async () => ({ roles: { highest: { position: 5 } } }) },
    },
    user: { id: adminId },
    memberPermissions: { has: (flag: bigint) => flag === PermissionFlagsBits.Administrator },
    options: {
      getSubcommand: () => sub,
      getRole: () => ({ id: role.id }),
      getString: () => "Item",
      getInteger: () => 10,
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
});
