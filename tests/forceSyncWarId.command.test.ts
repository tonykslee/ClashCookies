import { ApplicationCommandOptionType } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { Force } from "../src/commands/Force";

type WarIdOptions = {
  scenario: string;
  table: string | null;
  confirm: boolean | null;
  setWarId?: number | null;
  filterWarId?: number | null;
  overwrite?: boolean | null;
};

function makeInteraction(options: WarIdOptions) {
  return {
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    options: {
      getSubcommandGroup: vi.fn().mockReturnValue("sync"),
      getSubcommand: vi.fn().mockReturnValue("warid"),
      getString: vi.fn((name: string) =>
        name === "table" ? options.table : null,
      ),
      getBoolean: vi.fn((name: string) =>
        name === "confirm"
          ? options.confirm
          : name === "overwrite"
            ? (options.overwrite ?? null)
            : null,
      ),
      getInteger: vi.fn((name: string) =>
        name === "set_war_id"
          ? (options.setWarId ?? null)
          : name === "filter_war_id"
            ? (options.filterWarId ?? null)
            : null,
      ),
    },
  } as any;
}

describe("Force /force sync warid", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the deprecated subcommand available with an explicit disabled description", () => {
    const syncGroup = Force.options?.find(
      (option) =>
        option.type === ApplicationCommandOptionType.SubcommandGroup &&
        option.name === "sync",
    );
    const warIdSubcommand = syncGroup?.options?.find(
      (option: { name: string }) => option.name === "warid",
    );

    expect(warIdSubcommand?.description).toContain("Disabled");
  });

  it.each([
    {
      scenario: "wrong-target CurrentWar overwrite",
      table: "currentwar",
      confirm: true,
      setWarId: 99,
      filterWarId: 12,
      overwrite: true,
    },
    {
      scenario: "ClanWarHistory target that may collide",
      table: "clanwarhistory",
      confirm: true,
      setWarId: 12,
      filterWarId: 99,
      overwrite: true,
    },
    {
      scenario: "stale confirmation with possible linked identity obligations",
      table: "currentwar",
      confirm: true,
      setWarId: 99,
      overwrite: true,
    },
    {
      scenario: "legacy no-table confirmation",
      table: null,
      confirm: true,
      setWarId: 99,
      overwrite: true,
    },
    { scenario: "preview", table: "currentwar", confirm: false },
  ])(
    "refuses $scenario and performs no identity writes",
    async (options) => {
      const interaction = makeInteraction(options);

      await Force.run({} as any, interaction, {} as any);

      expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.stringContaining("is disabled"),
      );
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.stringContaining("No database changes were made"),
      );
      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    },
  );
});
