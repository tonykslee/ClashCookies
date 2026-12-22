import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ allowed: new Set<string>(), upserts: [] as any[] }));

vi.mock("../src/services/CommandPermissionService", () => ({
  CommandPermissionService: class {
    async canUseAnyTarget(targets: string[]) {
      return targets.some((target) => state.allowed.has(target));
    }
  },
}));

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  raidTrackedClan: {
    findMany: vi.fn(async () => [{ clanTag: "2QG2C08UP", name: "Alpha" }]),
    findFirst: vi.fn(async () => ({ clanTag: "2QG2C08UP" })),
  },
  raidDistrictHitHistory: { findMany: vi.fn(async () => []) },
  raidMemberWeekendRecord: {
    findMany: vi.fn(async () => []),
    upsert: vi.fn(async (args: any) => {
      state.upserts.push(args);
      return {};
    }),
  },
  playerLink: { findMany: vi.fn(async () => []) },
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { handleRaidsHistorySubcommand, handleRaidsReviewButton, handleRaidsReviewSubcommand, isRaidsHistoryButtonCustomId, isRaidsReviewButtonCustomId } from "../src/commands/RaidsReview";
import { persistRaidMemberWeekendRecords } from "../src/services/RaidMemberWeekendRecordService";

function chat(options: { user?: { id: string; username: string } | null; clan?: string }) {
  const replies: any[] = [];
  const interaction: any = {
    guildId: "guild-1",
    user: { id: "viewer", username: "viewer" },
    options: {
      getUser: () => options.user ?? null,
      getString: () => options.clan ?? "2QG2C08UP",
    },
    deferReply: vi.fn(async () => undefined),
    editReply: vi.fn(async (payload: any) => replies.push(payload)),
    reply: vi.fn(async (payload: any) => replies.push(payload)),
    deferred: true,
    replied: false,
  };
  return { interaction, replies };
}

describe("/raids review and /raids history permissions", () => {
  beforeEach(() => {
    vi.stubEnv("GUILD_ID", "guild-1");
    state.allowed = new Set();
    state.upserts = [];
    vi.clearAllMocks();
  });

  it("denies /raids review without the staff target", async () => {
    const { interaction } = chat({});
    await handleRaidsReviewSubcommand(interaction);
    expect(prismaMock.raidDistrictHitHistory.findMany).not.toHaveBeenCalled();
    expect(JSON.stringify(interaction.editReply.mock.calls)).toContain("do not have permission");
  });

  it("runs /raids review for staff", async () => {
    state.allowed.add("raids:review");
    const { interaction, replies } = chat({});
    await handleRaidsReviewSubcommand(interaction);
    expect(replies[0].embeds[0].data.description).toContain("No persisted raid district evidence");
    expect((prismaMock.raidDistrictHitHistory.findMany.mock.calls[0] as any)[0].where.guildId).toBe("guild-1");
  });

  it("lets a member see their own history but not another member's without staff access", async () => {
    const own = chat({});
    await handleRaidsHistorySubcommand(own.interaction);
    expect(own.replies[0].embeds[0].data.description).toContain("No linked accounts");

    const other = chat({ user: { id: "someone-else", username: "other" } });
    await handleRaidsHistorySubcommand(other.interaction);
    expect(JSON.stringify(other.interaction.editReply.mock.calls)).toContain("only view your own");
  });

  it("allows staff to view another member's history", async () => {
    state.allowed.add("raids:history:other-user");
    const other = chat({ user: { id: "someone-else", username: "other" } });
    await handleRaidsHistorySubcommand(other.interaction);
    expect(other.replies[0].embeds[0].data.title).toContain("other");
  });

  it("rejects review pagination buttons from a different user", async () => {
    state.allowed.add("raids:review");
    const reply = vi.fn();
    await handleRaidsReviewButton({
      customId: "raids-review:older:owner:2QG2C08UP:1",
      user: { id: "intruder" },
      guildId: "guild-1",
      reply,
    } as any);
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Only the person") }));
  });

  it("recognises only well-formed custom ids", () => {
    expect(isRaidsReviewButtonCustomId("raids-review:older:1:2QG2C08UP:5")).toBe(true);
    expect(isRaidsReviewButtonCustomId("raids-review:other:1:2QG2C08UP:5")).toBe(false);
    expect(isRaidsHistoryButtonCustomId("raids-hist:next:1:2:3")).toBe(true);
    expect(isRaidsHistoryButtonCustomId("raids-hist:next:1:2")).toBe(false);
  });
});

describe("persistRaidMemberWeekendRecords", () => {
  beforeEach(() => {
    vi.stubEnv("GUILD_ID", "guild-1");
    state.upserts = [];
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (work) => work(prismaMock));
    prismaMock.$executeRaw.mockResolvedValue(0);
  });

  it("upserts per member idempotently and keeps missing loot null rather than zero", async () => {
    const result = await persistRaidMemberWeekendRecords({
      guildId: "guild-1",
      sourceClanTag: "#2QG2C08UP",
      raidSeasonStartTime: new Date("2026-12-11T07:00:00Z"),
      raidSeasonEndTime: new Date("2026-12-14T07:00:00Z"),
      season: {
        members: [
          { tag: "#PYPYQ0R2", name: "Main", attacks: 6, attackLimit: 5, bonusAttackLimit: 1, capitalResourcesLooted: 0 },
          { tag: "#2YL8R0QP", attacks: 2 },
          { tag: "", attacks: 1 },
        ],
      },
    });
    expect(result).toEqual({ upsertedCount: 2, skippedCount: 1 });
    const [zero, missing] = state.upserts.map((call) => call.create);
    expect(zero.capitalResourcesLooted).toBe(0);
    expect(missing.capitalResourcesLooted).toBeNull();
    expect(zero.guildId).toBe("guild-1");
    expect(zero.playerTag).toBe("PYPYQ0R2");
    expect(state.upserts[0].where.guildId_sourceClanTag_raidSeasonStartTime_playerTag.guildId).toBe("guild-1");
  });

  it("does nothing without a guild", async () => {
    const result = await persistRaidMemberWeekendRecords({
      guildId: null,
      sourceClanTag: "2QG2C08UP",
      raidSeasonStartTime: new Date(),
      season: { members: [{ tag: "PYPYQ0R2" }] },
    });
    expect(result.upsertedCount).toBe(0);
    expect(prismaMock.raidMemberWeekendRecord.upsert).not.toHaveBeenCalled();
  });
});
