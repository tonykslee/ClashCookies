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
      { ...row("Alpha | 🟢 | ❌ Bases not checked · Check new: #2 Newbie, #4 Zed ⚠️", "not_checked"), detailLines: ["#2 Newbie (#PPPP)"] },
      true,
    );
    expect(next.detailLines).toBeNull();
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

describe("applyFwaMatchChecklistBasesCompletionToRow count-style delta", () => {
  it("also replaces the 'see New players' wording", () => {
    const next = applyFwaMatchChecklistBasesCompletionToRow(
      row("Alpha | 🟢 | ❌ Bases not checked · Check 20 new players (see New players)", "not_checked"),
      true,
    );
    expect(next.compactCopyLine).toBe("Alpha | 🟢 | ✅ Bases checked and all good");
  });
});
