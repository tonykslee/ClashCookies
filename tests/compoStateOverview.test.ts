import { describe, expect, it } from "vitest";
import { buildCompoStateOverviewLines } from "../src/helper/compoStateOverview";
import { buildCompoStatePayloadFromRowsForTest } from "../src/commands/Compo";

const at = (iso: string) => new Date(iso);

describe("compo state overview", () => {
  const clans = [
    { name: "Alpha", memberCount: 50, totalWeight: 8_100_000, unknownWeights: 0, dataAsOf: at("2026-12-01T10:00:00Z") },
    { name: "Bravo", memberCount: 47, totalWeight: 7_420_000, unknownWeights: 2, dataAsOf: at("2026-12-01T12:00:00Z") },
    { name: "Charlie", memberCount: 44, totalWeight: 7_000_000, unknownWeights: 0, dataAsOf: at("2026-12-01T11:00:00Z") },
    { name: "Delta", memberCount: null, totalWeight: 6_000_000, unknownWeights: 1, dataAsOf: null, evidenceNote: "roster stale" },
  ];

  it("summarises vacancies, weight, unknown weights and data age from factual inputs only", () => {
    const [summary, warning, ...rows] = buildCompoStateOverviewLines(clans);
    expect(summary).toContain("4 clans · 141 members · 9 open slots in 2 clans");
    expect(summary).toContain("28.52M+ resolved weight");
    expect(summary).toContain("3 unknown weights");
    expect(summary).toContain(`<t:${Math.floor(at("2026-12-01T12:00:00Z").getTime() / 1000)}:R> (oldest`);
    expect(warning).toContain("1 clan without proven roster evidence is left out of member and vacancy totals: Delta");
    expect(rows).toHaveLength(4);
  });

  it("orders clans by open slots, then unknown weights, and puts unproven rosters last", () => {
    const rows = buildCompoStateOverviewLines(clans).slice(2);
    expect(rows.map((row) => row.match(/\*\*(\w+)\*\*/)![1])).toEqual(["Charlie", "Bravo", "Alpha", "Delta"]);
    expect(rows[0]).toContain("44/50 (6 open) · 7.00M");
    expect(rows[1]).toContain("47/50 (3 open) · 7.42M+ · 2 unknown weights");
    expect(rows[2]).toContain("50/50 · 8.10M");
    expect(rows[2]).not.toContain("open");
  });

  it("never turns unproven roster evidence into vacancies", () => {
    const delta = buildCompoStateOverviewLines(clans).at(-1)!;
    expect(delta).toContain("?/50 (roster stale)");
    expect(delta).not.toMatch(/\d+ open/);
    expect(delta).toContain("data time unknown");
  });

  it("uses an alliance-level time when rows carry none, and omits per-row times", () => {
    const lines = buildCompoStateOverviewLines(
      [{ name: "War", memberCount: 50, totalWeight: 1_000_000, unknownWeights: 0 }],
      { allianceDataAsOf: at("2026-12-01T09:00:00Z") },
    );
    expect(lines[0]).toContain("<t:");
    expect(lines[1]).not.toContain("<t:");
    expect(buildCompoStateOverviewLines([])).toEqual([]);
  });

  it("keeps the header and overview in the message when notes overflow, attaching the full text", () => {
    const long = "x".repeat(900);
    const lines = ["ACTUAL · header", "**Overview** · 1 clan", "• **Alpha** 50/50", long, long, long];
    const payload = buildCompoStatePayloadFromRowsForTest({
      mode: "actual",
      stateRows: [["Clan"], ["Alpha"]],
      contentLines: lines,
    });
    expect(payload.content).toContain("ACTUAL · header");
    expect(payload.content).toContain("• **Alpha** 50/50");
    expect(payload.content).toContain("remaining state notes are attached");
    expect(String(payload.content).length).toBeLessThanOrEqual(2000);
    expect(payload.files?.some((file) => String(file.name).endsWith("-notes.txt"))).toBe(true);
  });
});
