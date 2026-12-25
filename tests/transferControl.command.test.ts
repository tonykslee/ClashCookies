import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  trackedClan: { findMany: vi.fn() },
  fwaClanMemberCurrent: { findFirst: vi.fn(), findMany: vi.fn() },
}));
const controls = vi.hoisted(() => ({ set: vi.fn(), list: vi.fn() }));
vi.mock("../src/prisma", () => ({ prisma: db }));
vi.mock("../src/services/TransferControls", () => ({
  setTransferControl: controls.set,
  listTransferControls: controls.list,
  readTransferBlocks: vi.fn(),
}));

import { TransferControl } from "../src/commands/TransferControl";

function interaction(input: {
  action: string;
  roles?: string[];
  admin?: boolean;
  clan?: string;
  player?: string;
}) {
  const editReply = vi.fn();
  return {
    editReply,
    value: {
      guildId: "guild-1",
      user: { id: "leader-1" },
      member: { roles: input.roles ?? [] },
      memberPermissions: new PermissionsBitField(input.admin ? PermissionFlagsBits.Administrator : 0n),
      deferReply: vi.fn(),
      editReply,
      options: {
        getSubcommand: () => input.action,
        getString: (name: string) =>
          name === "clan" ? (input.clan ?? null) : name === "player" ? (input.player ?? null) : "war week",
      },
    } as any,
  };
}

const run = async (input: Parameters<typeof interaction>[0]) => {
  const call = interaction(input);
  await TransferControl.run({} as any, call.value, {} as any);
  return call.editReply.mock.calls[0]![0].content as string;
};

describe("/transfer-control", () => {
  beforeEach(() => {
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "guild-1=#2PPP,#2QQQ");
    db.trackedClan.findMany.mockResolvedValue([
      { tag: "#2PPP", name: "Alpha", leadRoleId: "lead-a" },
      { tag: "#2QQQ", name: "Bravo", leadRoleId: "lead-b" },
    ]);
    db.fwaClanMemberCurrent.findFirst.mockReset().mockResolvedValue(null);
    db.fwaClanMemberCurrent.findMany.mockReset().mockResolvedValue([]);
    controls.set.mockReset();
    controls.list.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("lets a lead role pause its own clan", async () => {
    expect(await run({ action: "pause", roles: ["lead-a"], clan: "#2PPP" })).toContain("paused for Alpha");
    expect(controls.set).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "clan", tag: "#2PPP", on: true, actorDiscordUserId: "leader-1" }),
    );
  });

  it.each([
    ["another clan's leader", { action: "pause", roles: ["lead-b"], clan: "#2PPP" }],
    ["a member with no lead role", { action: "pause", roles: ["member"], clan: "#2PPP" }],
    ["a leader locking an account outside their clan", { action: "lock", roles: ["lead-a"], player: "#PYLQ" }],
  ])("refuses %s", async (_name, input) => {
    await run(input);
    expect(controls.set).not.toHaveBeenCalled();
  });

  it("lets a leader lock an account in their clan, and an Administrator lock any", async () => {
    db.fwaClanMemberCurrent.findFirst.mockResolvedValue({ clanTag: "#2PPP" });
    await run({ action: "lock", roles: ["lead-a"], player: "#PYLQ" });
    db.fwaClanMemberCurrent.findFirst.mockResolvedValue(null);
    await run({ action: "lock", admin: true, player: "#QGRJ" });

    expect(controls.set.mock.calls.map(([call]) => call.tag)).toEqual(["#PYLQ", "#QGRJ"]);
  });

  it("limits a leader's status to pauses and locked accounts in clans they lead", async () => {
    controls.list.mockResolvedValue({
      clans: {
        "#2PPP": { actor: "leader-a", reason: "local pause", at: "now" },
        "#2QQQ": { actor: "leader-b", reason: "private pause", at: "now" },
      },
      accounts: {
        "#PYLQ": { actor: "leader-a", reason: "local lock", at: "now" },
        "#QGRJ": { actor: "leader-b", reason: "private lock", at: "now" },
      },
    });
    db.fwaClanMemberCurrent.findMany.mockResolvedValue([{ playerTag: "#PYLQ" }]);

    const result = await run({ action: "status", roles: ["lead-a"] });

    expect(result).toContain("Paused: Alpha");
    expect(result).toContain("Locked: #PYLQ");
    expect(result).not.toContain("Bravo");
    expect(result).not.toContain("#QGRJ");
  });

  it("keeps the full transfer status visible to an Administrator", async () => {
    controls.list.mockResolvedValue({
      clans: { "#2PPP": { actor: "leader-a", reason: "local pause", at: "now" } },
      accounts: { "#QGRJ": { actor: "leader-b", reason: "admin-only lock", at: "now" } },
    });

    expect(await run({ action: "status", admin: true })).toContain("Locked: #QGRJ");
    expect(db.fwaClanMemberCurrent.findMany).not.toHaveBeenCalled();
  });
});
