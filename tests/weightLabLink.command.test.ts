import { describe, expect, it, vi } from "vitest";
import { createWeightLabLinkCommand } from "../src/commands/WeightLabLink";

describe("Weight Lab Discord command", () => {
  it("registers only the three optional opaque link inputs", () => {
    const command = createWeightLabLinkCommand({} as never);
    expect(command.options).toEqual([
      expect.objectContaining({ name: "receipt-id", required: false }),
      expect.objectContaining({ name: "evidence-id", required: false }),
      expect.objectContaining({ name: "player-tag", required: false }),
    ]);
    expect(command.options).toHaveLength(3);
    expect(command.options!.length).toBeLessThanOrEqual(25);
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
});
