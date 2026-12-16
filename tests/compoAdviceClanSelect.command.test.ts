import { ActionRowBuilder, StringSelectMenuBuilder } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import {
  handleCompoAdviceClanSelectMenuInteraction,
  parseCompoRefreshCustomIdForTest,
} from "../src/commands/Compo";
import { CompoAdviceService } from "../src/services/CompoAdviceService";
import { readyAdvice } from "./helpers/compoAdviceResultFixture";

function makeMessageComponents() {
  const select = new StringSelectMenuBuilder()
    .setCustomId("compo-refresh:advice-clan:user-1:actual:AAA111:custom:3:1")
    .setPlaceholder("Viewing: Alpha Clan (#AAA111)")
    .addOptions([
      { label: "Alpha Clan (#AAA111)", value: "AAA111", default: true },
      { label: "Beta Clan (#BBB222)", value: "BBB222" },
    ]);
  return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)];
}

function makeInteraction(input?: { userId?: string; selected?: string }) {
  const update = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);
  const followUp = vi.fn().mockResolvedValue(undefined);
  const reply = vi.fn().mockResolvedValue(undefined);
  return {
    customId: "compo-refresh:advice-clan:user-1:actual:AAA111:custom:3:1",
    user: { id: input?.userId ?? "user-1" },
    guildId: "guild-1",
    values: [input?.selected ?? "BBB222"],
    message: {
      components: makeMessageComponents(),
    },
    update,
    editReply,
    followUp,
    reply,
    replied: false,
    deferred: false,
  } as any;
}

describe("handleCompoAdviceClanSelectMenuInteraction", () => {
  it("switches clans from a message that still carries old view state", async () => {
    const refreshAdviceSpy = vi.spyOn(CompoAdviceService.prototype, "refreshAdvice").mockResolvedValue(
      readyAdvice({
        trackedClanTags: ["#AAA111", "#BBB222"],
        trackedClanChoices: [
          { tag: "#AAA111", name: "Alpha Clan" },
          { tag: "#BBB222", name: "Beta Clan" },
        ],
        clanTag: "#BBB222",
        clanName: "Beta Clan",
      }),
    );
    const interaction = makeInteraction();

    await handleCompoAdviceClanSelectMenuInteraction(interaction);

    expect(refreshAdviceSpy).toHaveBeenCalledWith({
      guildId: "guild-1",
      targetTag: "BBB222",
      mode: "actual",
    });
    expect(interaction.update).toHaveBeenCalled();
    const payload = interaction.editReply.mock.calls[0]?.[0];
    const customIds = JSON.stringify(payload?.components ?? []);
    expect(customIds).toContain("compo-refresh:advice-clan:user-1:actual:BBB222:auto:0:0");
    expect(customIds).not.toContain("advice-band");
  });

  it.each([
    ["private", 64],
    ["public", 0],
  ])("keeps player names out of the default view after a clan switch on a %s message", async (_label, flags) => {
    vi.spyOn(CompoAdviceService.prototype, "refreshAdvice").mockResolvedValue(
      readyAdvice({
        reference: {
          status: "ELIGIBLE",
          ageDays: 2,
          rosterCount: 120,
          totalWeightRange: null,
          dataDateIso: "2026-12-10T00:00:00.000Z",
          publishedAtIso: null,
          bands: [],
        },
        completion: {
          status: "UNKNOWN",
          reason: "unknown_weight",
          current: null,
          facts: { unknownWeightPlayerTags: ["#P1"], fallbackWeightPlayerTags: [] },
        } as never,
        playerNames: { "#P1": "Demo Member" },
      }),
    );
    const interaction = makeInteraction();
    interaction.message.flags = flags;

    await handleCompoAdviceClanSelectMenuInteraction(interaction);

    const embed = JSON.stringify(interaction.editReply.mock.calls[0]?.[0]?.embeds);
    // The default view names no one, whatever the visibility.
    expect(embed).not.toContain("Demo Member");
    expect(embed).toContain("Advice withheld");
  });

  it("rejects clan switching when the requester does not match", async () => {
    const interaction = makeInteraction({ userId: "user-2" });

    await handleCompoAdviceClanSelectMenuInteraction(interaction);

    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Only the command requester can use this clan selector.",
    });
  });
});

describe("compo advice clan select custom id", () => {
  it("parses the clan-switch payload", () => {
    expect(
      parseCompoRefreshCustomIdForTest(
        "compo-refresh:advice-clan:user-1:actual:AAA111:custom:3:1",
      ),
    ).toMatchObject({
      kind: "advice-clan",
      userId: "user-1",
      mode: "actual",
      targetTag: "AAA111",
      adviceView: "custom",
      customBandCount: 3,
      customBandIndex: 1,
    });
  });
});
