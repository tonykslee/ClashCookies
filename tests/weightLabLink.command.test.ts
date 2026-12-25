import { describe, expect, it, vi } from "vitest";
import { createWeightLabLinkCommand } from "../src/commands/WeightLabLink";
import { Commands } from "../src/Commands";

describe("Weight Lab Discord command", () => {
  it("registers the three required opaque link inputs for the site flow", () => {
    const command = createWeightLabLinkCommand({} as never);
    expect(command.options).toEqual([
      expect.objectContaining({ name: "receipt-id", required: true }),
      expect.objectContaining({ name: "evidence-id", required: true }),
      expect.objectContaining({ name: "player-tag", required: true }),
    ]);
    expect(command.options).toHaveLength(3);
    expect(command.options!.length).toBeLessThanOrEqual(25);
    expect(Commands.find(({ name }) => name === "weight-lab-link")?.options).toEqual(command.options);
  });

  it("requires all three private link inputs together", async () => {
    const reply = vi.fn();
    const command = createWeightLabLinkCommand({ isLinkageAvailable: async () => true } as never);
    await command.run({} as never, {
      guildId: "guild",
      options: { getString: (name: string) => name === "receipt-id" ? "opaque-receipt" : null },
      reply,
    } as never, {} as never);
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, allowedMentions: { parse: [] } }));
    expect(String(reply.mock.calls[0]?.[0]?.content)).toContain("Provide receipt-id, evidence-id, and player-tag together");
  });

  it("never tells the second user that another user’s batch grant was theirs", async () => {
    const processPendingClaims = vi.fn()
      .mockResolvedValueOnce({ checked: 1, granted: 0, pending: 1, unavailable: 0 })
      .mockResolvedValueOnce({ checked: 1, granted: 1, pending: 0, unavailable: 0 });
    let nonce = 0;
    const rewards = {
      isLinkageAvailable: async () => true,
      issueNonce: async () => ({ nonce: `challenge-${++nonce}`, expiresAt: new Date(Date.now() + 60_000) }),
      confirmReceiptLink: async () => "LINKED",
      processPendingClaims,
    };
    const command = createWeightLabLinkCommand(rewards as never);
    const invoke = async (discordUserId: string, receiptId: string) => {
      let customId = "";
      const reply = async (payload: { components?: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> }) => {
        customId = payload.components?.[0]?.toJSON().components[0]?.custom_id ?? "";
        return {
          awaitMessageComponent: async ({ filter }: { filter: (button: { user: { id: string }; customId: string }) => boolean }) => {
            const button = { user: { id: discordUserId }, customId };
            expect(filter(button)).toBe(true);
            return { customId, deferUpdate: vi.fn() };
          },
        };
      };
      const editReply = vi.fn();
      await command.run({} as never, {
        guildId: "guild",
        user: { id: discordUserId },
        options: { getString: (name: string) => ({ "receipt-id": receiptId, "evidence-id": `evidence-${receiptId}`, "player-tag": "#2Y" }[name] ?? null) },
        reply,
        editReply,
      } as never, {} as never);
      return editReply.mock.calls[0]?.[0]?.content as string;
    };

    await invoke("user-one", "receipt-one");
    const secondUserReply = await invoke("user-two", "receipt-two");

    expect(processPendingClaims).not.toHaveBeenCalled();
    expect(secondUserReply).toContain("The private link is saved");
    expect(secondUserReply).not.toContain("+1 Duskit was granted");
  });
});
