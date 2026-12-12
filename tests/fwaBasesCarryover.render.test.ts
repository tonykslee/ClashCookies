import { describe, expect, it, vi } from "vitest";

vi.mock("../src/prisma", () => ({ prisma: {} }));

import {
  applyFwaMatchChecklistBasesCompletionToRow,
  type FwaMatchChecklistTrackedRow,
} from "../src/services/TrackedMessageService";

const row = (compactCopyLine: string, basesStatus: FwaMatchChecklistTrackedRow["basesStatus"]): FwaMatchChecklistTrackedRow => ({
  clanTag: "#2PYLQ",
  compactCopyLine,
  badgeEmojiId: null,
  badgeEmojiName: null,
  badgeEmojiInline: "",
  basesStatus,
});

describe("applyFwaMatchChecklistBasesCompletionToRow carryover wording", () => {
  it("a human confirmation on a delta row replaces the delta text with the canonical all-good text", () => {
    const next = applyFwaMatchChecklistBasesCompletionToRow(
      row("Alpha | 🟢 | ❌ Bases not checked · Check new: #2 Newbie, #4 Zed ⚠️", "not_checked"),
      true,
    );
    expect(next.basesStatus).toBe("all_good");
    expect(next.compactCopyLine).toBe("Alpha | 🟢 | ✅ Bases checked and all good ⚠️");
  });

  it("a human confirmation on a carried row becomes a fresh confirmation", () => {
    const next = applyFwaMatchChecklistBasesCompletionToRow(
      row("Alpha | 🟢 | Base check not required (carried forward)", "carried_forward"),
      true,
    );
    expect(next).toMatchObject({ basesStatus: "all_good", compactCopyLine: "Alpha | 🟢 | ✅ Bases checked and all good" });
  });

  it("an uncheck on a carried row falls back to the normal full check", () => {
    const next = applyFwaMatchChecklistBasesCompletionToRow(
      row("Alpha | 🟢 | Base check not required (carried forward)", "carried_forward"),
      false,
    );
    expect(next).toMatchObject({ basesStatus: "not_checked", compactCopyLine: "Alpha | 🟢 | ❌ Bases not checked" });
  });
});

describe("TrackedMessageService carryover guards", () => {
  it("detects an explicit uncheck only for the exact war identity", async () => {
    const { prisma } = await import("../src/prisma");
    const { TrackedMessageService } = await import("../src/services/TrackedMessageService");
    const service = new TrackedMessageService();
    const findUnique = vi.fn();
    (prisma as any).trackedMessage = { findUnique, findMany: vi.fn() };
    const id = {
      guildId: "g1",
      clanTag: "#2PYLQ",
      warId: 5,
      warStartTime: new Date("2026-12-01T00:00:00Z"),
      opponentTag: "#VVV0",
    };
    findUnique.mockResolvedValueOnce({
      guildId: "g1",
      status: "REPLACED",
      metadata: {
        kind: "bases_completion",
        createdByUserId: "u",
        createdAtIso: "x",
        clanTag: "#2PYLQ",
        clanName: null,
        checked: false,
        warId: "5",
        opponentTag: "#VVV0",
        warStartTimeIso: id.warStartTime.toISOString(),
      },
    });
    expect(await service.hasExplicitFwaMatchChecklistBasesUncheck(id)).toBe(true);
    findUnique.mockResolvedValueOnce({ guildId: "other", status: "REPLACED", metadata: {} });
    expect(await service.hasExplicitFwaMatchChecklistBasesUncheck(id)).toBe(false);
    findUnique.mockResolvedValueOnce(null);
    expect(await service.hasExplicitFwaMatchChecklistBasesUncheck(id)).toBe(false);
    expect(await service.hasExplicitFwaMatchChecklistBasesUncheck({ ...id, warId: "" as any })).toBe(false);
  });
});
