import { describe, expect, it } from "vitest";
import {
  applyCwlPreviewCorrection,
  buildCwlPreviewComponents,
  buildCwlPreviewCustomId,
  buildCwlPreviewEntries,
  isCwlPreviewCustomId,
  parseCwlPreviewCustomId,
  reconcileCwlPreviewWithRoster,
  removeCwlPreviewEntry,
  renderCwlPreviewContent,
  toConfirmedAnnouncementEntries,
  type CwlPreviewCandidate,
  type CwlPreviewSession,
} from "../src/commands/fwa/baseSwapCwlPreview";

function candidates(count: number): CwlPreviewCandidate[] {
  return Array.from({ length: count }, (_, i) => ({
    playerTag: `#T${i + 1}`,
    playerName: `Player${i + 1}`,
    townhallLevel: 16,
    discordUserId: String(5000 + i + 1),
    position: i + 1,
  }));
}

function session(entryCount: number, rosterSize = 30): CwlPreviewSession {
  const roster = candidates(rosterSize);
  return {
    key: "k1",
    userId: "u1",
    guildId: "g1",
    channelId: "c1",
    clanTag: "2QG2C08UP",
    clanName: "Test Clan",
    commandText: "/fwa base-swap",
    swapReminder: false,
    lineupKey: {
      season: "2026-12",
      roundDay: 2,
      source: "preparation_snapshot",
      roundState: "preparation",
      opponentTag: "#OPP",
      startTimeMs: 1,
    },
    candidates: roster,
    entries: buildCwlPreviewEntries(
      roster.slice(0, entryCount).map((c) => ({
        position: c.position!,
        playerTag: c.playerTag,
        playerName: c.playerName,
        discordUserId: c.discordUserId,
        townhallLevel: c.townhallLevel,
        section: "war_bases" as const,
        acknowledged: false,
      })),
    ),
    selectedIndex: null,
    entryPage: 0,
    playerPage: 0,
    notice: null,
    status: "editing",
    expiresAtMs: Date.now() + 60_000,
  };
}

describe("CWL base-swap preview helpers", () => {
  it("round-trips and rejects malformed custom ids", () => {
    const id = buildCwlPreviewCustomId({ userId: "u1", key: "k1", action: "confirm" });
    expect(isCwlPreviewCustomId(id)).toBe(true);
    expect(parseCwlPreviewCustomId(id)).toEqual({
      userId: "u1",
      key: "k1",
      action: "confirm",
      arg: "-",
    });
    expect(parseCwlPreviewCustomId("fwa-base-swap-cwl:u1:k1:explode:-")).toBeNull();
    expect(parseCwlPreviewCustomId("fwa-base-swap-cwl:u1:k1")).toBeNull();
    expect(parseCwlPreviewCustomId("other:u1:k1:confirm:-")).toBeNull();
  });

  it("keeps the selected position when correcting and strips preview-only fields before publishing", () => {
    const s = session(3);
    expect(applyCwlPreviewCorrection(s, 1, "#T9")).toEqual({ ok: true });
    expect(s.entries[1]).toMatchObject({ position: 2, playerTag: "#T9", originalPlayerTag: "#T2" });
    const confirmed = toConfirmedAnnouncementEntries(s.entries);
    expect(confirmed[1]).toEqual({
      position: 2,
      playerTag: "#T9",
      playerName: "Player9",
      discordUserId: "5009",
      townhallLevel: 16,
      section: "war_bases",
      acknowledged: false,
      baseErrorNote: null,
    });
  });

  it("rejects duplicates and unknown players and leaves the entry unchanged", () => {
    const s = session(3);
    expect(applyCwlPreviewCorrection(s, 0, "#T3").ok).toBe(false);
    expect(applyCwlPreviewCorrection(s, 0, "#NOPE").ok).toBe(false);
    expect(applyCwlPreviewCorrection(s, 7, "#T9").ok).toBe(false);
    expect(s.entries[0]!.playerTag).toBe("#T1");
  });

  it("removes only the chosen entry", () => {
    const s = session(3);
    expect(removeCwlPreviewEntry(s, 1)).toBe(true);
    expect(s.entries.map((e) => e.playerTag)).toEqual(["#T1", "#T3"]);
    expect(removeCwlPreviewEntry(s, 9)).toBe(false);
  });

  it("stays within Discord component and content limits for large lineups", () => {
    const s = session(30, 30);
    s.selectedIndex = 0;
    const rows = buildCwlPreviewComponents(s);
    expect(rows.length).toBeLessThanOrEqual(5);
    for (const row of rows) {
      for (const component of row.components) {
        const json = component.toJSON() as { options?: unknown[] };
        if (json.options) expect(json.options.length).toBeLessThanOrEqual(25);
      }
      expect(row.components.length).toBeLessThanOrEqual(5);
    }
    expect(renderCwlPreviewContent(s).length).toBeLessThanOrEqual(2000);
  });

  it("disables confirm when no entries remain", () => {
    const s = session(1);
    removeCwlPreviewEntry(s, 0);
    const rows = buildCwlPreviewComponents(s);
    const confirm = rows
      .flatMap((row) => row.components)
      .map((c) => c.toJSON() as { label?: string; disabled?: boolean })
      .find((c) => c.label === "Confirm & Send");
    expect(confirm?.disabled).toBe(true);
  });

  it("reports no change when the fresh lineup matches the reviewed preview", () => {
    const s = session(3);
    const roster = candidates(30);
    const result = reconcileCwlPreviewWithRoster(s, {
      rosterMembers: roster.map((c) => ({
        position: c.position!,
        playerTag: c.playerTag,
        playerName: c.playerName,
        townhallLevel: c.townhallLevel,
        discordUserId: c.discordUserId,
      })),
      unpositionedMembers: [],
      cwlLineup: {
        season: "2026-12",
        roundDay: 2,
        roundState: "preparation",
        source: "preparation_snapshot",
        opponentTag: "#OPP",
        startTime: new Date(1),
        sourceUpdatedAt: null,
      },
    });
    expect(result).toEqual({ changed: false, reasons: [], missingEntryCount: 0 });
  });

  it("flags a reviewed player whose lineup position moved", () => {
    const s = session(2);
    const roster = candidates(30);
    roster[0] = { ...roster[0]!, position: 12 };
    const result = reconcileCwlPreviewWithRoster(s, {
      rosterMembers: roster.map((c) => ({
        position: c.position!,
        playerTag: c.playerTag,
        playerName: c.playerName,
        townhallLevel: c.townhallLevel,
        discordUserId: c.discordUserId,
      })),
      unpositionedMembers: [],
      cwlLineup: {
        season: "2026-12",
        roundDay: 2,
        roundState: "preparation",
        source: "preparation_snapshot",
        opponentTag: "#OPP",
        startTime: new Date(1),
        sourceUpdatedAt: null,
      },
    });
    expect(result.changed).toBe(true);
    expect(result.reasons[0]).toContain("moved from #1 to #12");
    // Identity is preserved (not remapped); only the reviewed position is refreshed.
    expect(s.entries[0]!.playerTag).toBe("#T1");
  });
});
