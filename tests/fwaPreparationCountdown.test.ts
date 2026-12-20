import { describe, expect, it } from "vitest";
import {
  renderFwaPreparationCountdown,
  resolveFwaPreparationCountdown,
  type FwaPreparationEndCandidate,
} from "../src/services/fwa/preparationCountdown";
import type { FwaMatchChecklistTrackedRow } from "../src/services/TrackedMessageService";

const NOW = Date.parse("2026-05-13T00:00:00.000Z");
const row = (clanTag: string, warId: number): FwaMatchChecklistTrackedRow => ({
  clanTag,
  compactCopyLine: "row",
  badgeEmojiId: null,
  badgeEmojiName: null,
  badgeEmojiInline: "",
  matchType: "FWA",
  warId,
  opponentTag: "#OPP",
  warStartTimeIso: "2026-05-14T00:00:00.000Z",
});
const candidate = (clanTag: string, warId: number, at: string): FwaPreparationEndCandidate => ({
  syncMessageId: "sync-1",
  clanTag,
  warId,
  opponentTag: "#OPP",
  warStartTimeIso: "2026-05-14T00:00:00.000Z",
  preparationEndAtIso: at,
});

describe("FWA preparation countdown", () => {
  it("chooses the earliest valid scoped end, including an outlier clan", () => {
    const result = resolveFwaPreparationCountdown({
      candidates: [
        candidate("#ONE", 1, "2026-05-15T00:00:00.000Z"),
        candidate("#TWO", 2, "2026-05-14T06:00:00.000Z"),
      ],
      rows: [row("#ONE", 1), row("#TWO", 2)],
      syncMessageId: "sync-1",
      nowMs: NOW,
    });
    expect(result).toEqual({ status: "available", at: new Date("2026-05-14T06:00:00.000Z"), clanTag: "TWO" });
    expect(renderFwaPreparationCountdown(result)).toContain("<t:1778738400:R>");
    expect(renderFwaPreparationCountdown(result)).toContain("<t:1778738400:F>");
  });

  it("excludes stale, missing, non-FWA and unrelated-sync identities", () => {
    const candidates = [
      candidate("#ONE", 999, "2026-05-14T01:00:00.000Z"),
      { ...candidate("#ONE", 1, "2026-05-14T03:00:00.000Z"), syncMessageId: "old-sync" },
    ];
    expect(resolveFwaPreparationCountdown({
      candidates,
      rows: [{ ...row("#ONE", 1), matchType: "BL" }, row("#TWO", 2)],
      syncMessageId: "sync-1",
      nowMs: NOW,
    })).toEqual({ status: "unavailable" });
  });

  it("reports expired explicitly and ignores invalid timestamps", () => {
    const result = resolveFwaPreparationCountdown({
      candidates: [
        candidate("#ONE", 1, "2026-05-12T23:00:00.000Z"),
        { ...candidate("#TWO", 2, "bad") },
      ],
      rows: [row("#ONE", 1), row("#TWO", 2)],
      syncMessageId: "sync-1",
      nowMs: NOW,
    });
    expect(result).toEqual({ status: "expired" });
    expect(renderFwaPreparationCountdown(result)).toBe("Preparation end time expired.");
    expect(renderFwaPreparationCountdown({ status: "unavailable" })).toBe("Preparation end time unavailable.");
  });

  it("does not replace a known expired earliest end with a later future end", () => {
    expect(resolveFwaPreparationCountdown({
      candidates: [
        candidate("#ONE", 1, "2026-05-12T23:00:00.000Z"),
        candidate("#TWO", 2, "2026-05-14T06:00:00.000Z"),
      ],
      rows: [row("#ONE", 1), row("#TWO", 2)],
      syncMessageId: "sync-1",
      nowMs: NOW,
    })).toEqual({ status: "expired" });
  });

  it("rejects missing war identity instead of matching null values", () => {
    const missingCandidate = { ...candidate("#ONE", 1, "2026-05-14T01:00:00.000Z"), warId: null, opponentTag: null, warStartTimeIso: null };
    const missingRow = { ...row("#ONE", 1), warId: null, opponentTag: null, warStartTimeIso: null };
    expect(resolveFwaPreparationCountdown({
      candidates: [missingCandidate], rows: [missingRow], syncMessageId: "sync-1", nowMs: NOW,
    })).toEqual({ status: "unavailable" });
  });
});
