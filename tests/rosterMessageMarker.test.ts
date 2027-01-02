import { describe, expect, it } from "vitest";
import { discordEmbedTextLength } from "../src/helper/discordMessagePacker";
import { createRosterMessageOperationId, packRosterMessagePages, rosterPageMarkersFromMessage } from "../src/helper/rosterMessageMarker";

describe("durable roster message markers", () => {
  it("keeps user content and footer text while reserving the marker in the aggregate budget", () => {
    const input = [
      { title: "Roster", description: "a".repeat(3000), footer: { text: "user footer" } },
      { description: "b".repeat(2999) },
    ];
    const packed = packRosterMessagePages(input, "roster-1", createRosterMessageOperationId());

    expect(packed.ok).toBe(true);
    if (!packed.ok) return;
    expect(packed.pages).toHaveLength(2);
    expect(packed.pages.every((page) => page.embeds.reduce((sum, embed) => sum + discordEmbedTextLength(embed), 0) <= 6000)).toBe(true);
    expect(packed.pages[0]?.embeds[0]?.footer?.text).toMatch(/^user footer\n\[\[_ccr1\./);
    expect(packed.pages[0]?.embeds[0]?.description).toBe("a".repeat(3000));
    expect(packed.pages[1]?.embeds[0]?.description).toBe("b".repeat(2999));
    expect(rosterPageMarkersFromMessage({ embeds: packed.pages[0]?.embeds })).toEqual([
      { rosterId: "roster-1", operationId: packed.pages[0]?.marker.operationId, pageIndex: 0 },
    ]);
    expect(rosterPageMarkersFromMessage({ embeds: packed.pages[1]?.embeds })[0]?.pageIndex).toBe(1);
    expect(input[0]?.footer?.text).toBe("user footer");
  });

  it("rejects a valid Discord embed that has no room for an ownership marker", () => {
    const embed = {
      title: "t".repeat(256),
      description: "d".repeat(4096),
      author: { name: "a".repeat(256) },
      footer: { text: "f".repeat(1392) },
    };
    expect(packRosterMessagePages([embed], "roster-1", createRosterMessageOperationId()).ok).toBe(false);
    expect(embed.footer.text).toHaveLength(1392);
  });
});
