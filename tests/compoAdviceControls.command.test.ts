/** Purpose: ownership, privacy and state of the More Details button and the target-band select. */
import { ActionRowBuilder, MessageFlags, StringSelectMenuBuilder } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleCompoAdviceClanSelectMenuInteraction,
  handleCompoRefreshButton,
  isCompoAdviceClanSelectMenuCustomId,
  parseCompoRefreshCustomIdForTest,
} from "../src/commands/Compo";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { CompoAdviceService } from "../src/services/CompoAdviceService";
import { readyAdvice } from "./helpers/compoAdviceResultFixture";
import { referencePopulation, syntheticRosters } from "./helpers/compoCompletionFixture";

const bands = referencePopulation(syntheticRosters(60, 7)).bands!;
const advice = readyAdvice({
  reference: {
    status: "ELIGIBLE",
    ageDays: 3,
    rosterCount: 60,
    totalWeightRange: null,
    dataDateIso: "2026-12-10T00:00:00.000Z",
    publishedAtIso: null,
    bands,
  },
});
const chosen = bands[0]!.weightMaxInclusive;

function targetSelect() {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId("compo-refresh:advice-target:user-1:AAA111")
      .addOptions([{ label: "Automatic best fit", value: "auto" }, { label: "band", value: String(chosen) }]),
  );
}

function interaction(customId: string, values: string[] = [], userId = "user-1") {
  return {
    customId,
    values,
    guildId: "guild-1",
    user: { id: userId },
    client: {},
    message: { flags: 64, components: [targetSelect()] },
    replied: false,
    deferred: false,
    reply: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  } as any;
}

const sent = (target: any) => JSON.stringify(target.editReply.mock.calls.at(-1)?.[0]?.components ?? []);

let permission: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.restoreAllMocks();
  permission = vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
});

describe("More Details", () => {
  it("answers only the requester, privately, from saved data", async () => {
    const read = vi.spyOn(CompoAdviceService.prototype, "readAdvice").mockResolvedValue(advice);
    const refresh = vi.spyOn(CompoAdviceService.prototype, "refreshAdvice");

    const stranger = interaction("compo-refresh:advice-details:user-1:actual:AAA111:0", [], "user-2");
    await handleCompoRefreshButton(stranger, {} as never);
    expect(stranger.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(read).not.toHaveBeenCalled();

    const owner = interaction(`compo-refresh:advice-details:user-1:actual:AAA111:${chosen}`);
    await handleCompoRefreshButton(owner, {} as never);
    expect(owner.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(owner.update).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith({ guildId: "guild-1", targetTag: "AAA111", mode: "actual", targetBandMax: chosen });
    expect(refresh).not.toHaveBeenCalled();
    expect(owner.editReply.mock.calls[0][0].embeds[0].data.title).toContain("- Details");
    // No components, so no button can repost a reply that names players.
    expect(owner.editReply.mock.calls[0][0].components).toBeUndefined();
  });

  it("checks command access again before naming anyone", async () => {
    permission.mockResolvedValue(false);
    const read = vi.spyOn(CompoAdviceService.prototype, "readAdvice");
    const owner = interaction("compo-refresh:advice-details:user-1:actual:AAA111:0");

    await handleCompoRefreshButton(owner, {} as never);

    expect(permission).toHaveBeenCalledWith(["compo:advice", "compo"], owner);
    expect(owner.editReply).toHaveBeenCalledWith({ content: "You do not have permission to use /compo advice." });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("a failed selection", () => {
  it.each([
    ["clan", "compo-refresh:advice-clan:user-1:actual:AAA111:auto:0:0", "BBB222", "refreshAdvice"],
    ["target band", "compo-refresh:advice-target:user-1:AAA111", String(chosen), "readAdvice"],
  ] as const)("keeps the shown results and their controls: %s", async (_label, customId, value, method) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(CompoAdviceService.prototype, method).mockRejectedValue(new Error("offline"));
    const owner = interaction(customId, [value]);
    const original = owner.message.components.map((row: any) => row.toJSON());

    await handleCompoAdviceClanSelectMenuInteraction(owner);

    expect(owner.editReply).toHaveBeenCalledTimes(1);
    expect(owner.editReply).toHaveBeenCalledWith({ components: original });
    expect(owner.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
  });
});

describe("target band select", () => {
  const id = "compo-refresh:advice-target:user-1:AAA111";

  it("is routed with the advice selects and rejects anyone but the requester", async () => {
    expect(isCompoAdviceClanSelectMenuCustomId(id)).toBe(true);
    const read = vi.spyOn(CompoAdviceService.prototype, "readAdvice");
    const stranger = interaction(id, [String(chosen)], "user-2");
    await handleCompoAdviceClanSelectMenuInteraction(stranger);
    expect(stranger.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Only the command requester can use this target band selector.",
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("re-plans the same clan from saved data and carries the band on Refresh and Details", async () => {
    const read = vi.spyOn(CompoAdviceService.prototype, "readAdvice").mockResolvedValue(advice);
    const refresh = vi.spyOn(CompoAdviceService.prototype, "refreshAdvice");
    const owner = interaction(id, [String(chosen)]);

    await handleCompoAdviceClanSelectMenuInteraction(owner);

    expect(read).toHaveBeenCalledWith({ guildId: "guild-1", targetTag: "AAA111", mode: "actual", targetBandMax: chosen });
    expect(refresh).not.toHaveBeenCalled();
    expect(sent(owner)).toContain(`compo-refresh:advice:user-1:actual:auto:AAA111:0:0:${chosen}`);
    expect(sent(owner)).toContain(`compo-refresh:advice-details:user-1:actual:AAA111:${chosen}`);
    expect(sent(owner)).toContain("Automatic best fit");
  });

  it("lets a band that lost its support be replaced by Automatic", async () => {
    vi.spyOn(CompoAdviceService.prototype, "readAdvice").mockResolvedValue({
      ...advice,
      target: { bandMax: 100_000, band: null, plan: null },
    });
    const owner = interaction(id, ["100000"]);

    await handleCompoAdviceClanSelectMenuInteraction(owner);

    const menu = owner.editReply.mock.calls.at(-1)[0].components.at(-1).toJSON().components[0];
    expect(menu.placeholder).toBe("Target band: no longer supported");
    expect(menu.options.some((option: { default?: boolean }) => option.default)).toBe(false);
  });

  it("returns to automatic planning", async () => {
    const read = vi.spyOn(CompoAdviceService.prototype, "readAdvice").mockResolvedValue(advice);
    const owner = interaction(id, ["auto"]);
    await handleCompoAdviceClanSelectMenuInteraction(owner);
    expect(read).toHaveBeenCalledWith({ guildId: "guild-1", targetTag: "AAA111", mode: "actual" });
    expect(sent(owner)).toContain('"compo-refresh:advice:user-1:actual:auto:AAA111:0:0"');
  });

  it("keeps the chosen band through a data refresh", async () => {
    const refresh = vi.spyOn(CompoAdviceService.prototype, "refreshAdvice").mockResolvedValue(advice);
    const owner = interaction(`compo-refresh:advice:user-1:actual:auto:AAA111:0:0:${chosen}`);
    await handleCompoRefreshButton(owner, {} as never);
    expect(refresh).toHaveBeenCalledWith({ guildId: "guild-1", targetTag: "AAA111", mode: "actual", targetBandMax: chosen });
    // Refresh and Details, clan selector, target band: one row below Discord's limit once Post to Channel is added.
    expect(owner.editReply.mock.calls.at(-1)?.[0]?.components).toHaveLength(3);
  });

  it("rejects malformed custom ids", () => {
    for (const customId of [
      "compo-refresh:advice:user-1:actual:auto:AAA111:0:0:abc",
      "compo-refresh:advice-details:user-1:actual:AAA111:-1",
      "compo-refresh:advice-details:user-1:other:AAA111:0",
      "compo-refresh:advice-target:user-1",
    ]) {
      expect(parseCompoRefreshCustomIdForTest(customId)).toBeNull();
    }
  });
});
