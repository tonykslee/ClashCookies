import { buildCompoStateMobileTable } from "../src/helper/compoStateMobileTable";
import { describe, expect, it } from "vitest";
import {
  buildActualStateOverviewLines,
  buildWarStateOverviewLines,
  type CompoActualOverviewClan,
  type CompoWarOverviewClan,
} from "../src/helper/compoStateOverview";
import { buildCompoStatePayloadFromRowsForTest } from "../src/commands/Compo";

const at = (iso: string) => new Date(iso);
const ts = (iso: string) => Math.floor(at(iso).getTime() / 1000);

const actual = (over: Partial<CompoActualOverviewClan> & { name: string }): CompoActualOverviewClan => ({
  provenMemberCount: 50,
  coverageNote: null,
  persistedRowCount: over.provenMemberCount ?? 50,
  knownWeight: 8_000_000,
  unresolvedWeights: 0,
  fallbackWeights: 0,
  unclassifiedWeights: 0,
  rosterObservedAt: at("2026-12-01T10:00:00Z"),
  ...over,
});

describe("ACTUAL state overview", () => {
  const clans = [
    actual({ name: "Alpha" }),
    actual({ name: "Bravo", provenMemberCount: 47, knownWeight: 7_420_000, unresolvedWeights: 2, fallbackWeights: 1, rosterObservedAt: at("2026-12-01T12:00:00Z") }),
    actual({ name: "Charlie", provenMemberCount: 44, knownWeight: 7_000_000, unclassifiedWeights: 1 }),
    actual({ name: "Delta", provenMemberCount: null, coverageNote: "stale", persistedRowCount: 12, knownWeight: 2_000_000, rosterObservedAt: null }),
  ];

  it("accounts for every tracked clan and totals only proven rosters, labelled as such", () => {
    const [summary, warning, , ...rows] = buildActualStateOverviewLines(clans);
    expect(summary).toContain("4 tracked clans");
    expect(summary).toContain("141 members · 9 open slots in 2 clans (proven rosters only: 3 of 4 clans)");
    expect(summary).toContain("22.42M known weight · 2 unresolved weights · 1 fallback weight · 1 unclassified");
    expect(summary).toContain("roster observed");
    expect(warning).toContain("1 clan without proven roster evidence is excluded from member, vacancy and weight totals");
    expect(warning).toContain("Delta");
    expect(rows).toHaveLength(4);
  });

  it("separates unresolved, fallback and unclassified weights per clan", () => {
    const rows = buildActualStateOverviewLines(clans).slice(3);
    const bravo = rows.find((row) => row.includes("**Bravo**"))!;
    expect(bravo).toContain("47/50 (3 open) · 7.42M known (incomplete) · 2 unresolved weights · 1 fallback weight (lower confidence)");
    expect(bravo).toContain(`roster observed <t:${ts("2026-12-01T12:00:00Z")}:R>`);
    expect(bravo).not.toContain("unknown");
    const charlie = rows.find((row) => row.includes("**Charlie**"))!;
    expect(charlie).toContain("7.00M known (incomplete) · 1 unclassified");
    const alpha = rows.find((row) => row.includes("**Alpha**"))!;
    expect(alpha).not.toMatch(/unresolved|fallback|unclassified|incomplete|open/);
  });

  it("a resolved fallback weight is a fallback, not an unknown weight", () => {
    const [summary] = buildActualStateOverviewLines([actual({ name: "Echo", fallbackWeights: 3 })]);
    expect(summary).toContain("0 unresolved weights · 3 fallback weights");
  });

  it("orders by open slots, then unresolved weights, with unproven rosters last", () => {
    const rows = buildActualStateOverviewLines(clans).slice(3);
    expect(rows.map((row) => row.match(/\*\*(\w+)\*\*/)![1])).toEqual(["Charlie", "Bravo", "Alpha", "Delta"]);
  });

  it("never turns an unproven roster into vacancies or zero gaps, and labels its known weight as partial", () => {
    const delta = buildActualStateOverviewLines(clans).at(-1)!;
    expect(delta).toContain("?/50 (roster stale; 12 persisted rows)");
    expect(delta).toContain("partial known weight 2.00M");
    expect(delta).toContain("weight gaps ?");
    expect(delta).toContain("roster observation time unknown");
    expect(delta).not.toMatch(/\d+ open/);
  });

  it("all-unproven alliances read as unknown, not zero", () => {
    const [summary, warning] = buildActualStateOverviewLines([
      actual({ name: "One", provenMemberCount: null, coverageNote: "unavailable", persistedRowCount: 0, knownWeight: 0 }),
      actual({ name: "Two", provenMemberCount: null, coverageNote: "partial" }),
    ]);
    expect(summary).toContain("members ? · open slots ? (no clan has proven roster evidence)");
    expect(summary).toContain("weights ? · unresolved weights ?");
    expect(summary).not.toMatch(/\b0 (members|open slots|unresolved)/);
    expect(warning).toContain("2 clans without proven roster evidence are excluded");
  });

  it("keeps the header, overview and coverage warning in the message when notes overflow", () => {
    const lines = [
      "ACTUAL · header",
      ...buildActualStateOverviewLines([actual({ name: "Zed", provenMemberCount: null, coverageNote: "stale" })]),
      "x".repeat(1500),
      "x".repeat(1500),
    ];
    const payload = buildCompoStatePayloadFromRowsForTest({ mode: "actual", stateRows: [["Clan"], ["Zed"]], contentLines: lines });
    expect(payload.content).toContain("ACTUAL · header");
    expect(payload.content).toContain("without proven roster evidence");
    expect(payload.content).toContain("remaining state notes are attached");
    expect(String(payload.content).length).toBeLessThanOrEqual(2000);
    expect(payload.files?.some((file) => String(file.name).endsWith("-notes.txt"))).toBe(true);
  });
});

const war = (over: Partial<CompoWarOverviewClan> & { name: string }): CompoWarOverviewClan => ({
  hasSnapshot: true,
  warRosterPlayers: 50,
  persistedMemberRows: 50,
  rawWeights: 50,
  estimatedWeights: 0,
  unresolvedWeights: 0,
  totalEffectiveWeight: 8_000_000,
  snapshotAt: at("2026-12-01T10:00:00Z"),
  tableExclusion: null,
  ...over,
});

describe("WAR state overview", () => {
  const clans = [
    war({ name: "Alpha" }),
    war({ name: "Bravo", estimatedWeights: 4, rawWeights: 46 }),
    war({ name: "Charlie", warRosterPlayers: 30, persistedMemberRows: 30, tableExclusion: "roster size 30/50" }),
    war({ name: "Delta", unresolvedWeights: 2, totalEffectiveWeight: null, tableExclusion: "unresolved effective weights" }),
    war({ name: "Echo", hasSnapshot: false, warRosterPlayers: null, persistedMemberRows: 0, rawWeights: 0, totalEffectiveWeight: null, snapshotAt: null, tableExclusion: "no war roster snapshot" }),
  ];

  it("accounts for every tracked clan, separating snapshot coverage from table eligibility", () => {
    const [summary, notice, warning, ...rows] = buildWarStateOverviewLines(clans);
    expect(summary).toContain("4 of 5 tracked clans have a snapshot · 2 shown in the table");
    expect(notice).toContain("not physical clan members or open slots");
    expect(warning).toContain("1 clan without a war roster snapshot: Echo");
    expect(rows).toHaveLength(5);
    expect(rows[0]).toContain("**Echo** no war roster snapshot · not in the table");
  });

  it("labels estimated and unresolved weights distinctly and never reports vacancies", () => {
    const text = buildWarStateOverviewLines(clans).slice(3).join("\n");
    expect(text).toContain("**Bravo** war roster 50 players · 8.00M effective · 4 estimated (filled from lower block)");
    expect(text).toContain("**Delta** war roster 50 players · effective weight ? · 2 unresolved weights");
    expect(text).toContain("**Charlie** war roster 30 players");
    expect(text).toContain("not in table: roster size 30/50");
    expect(text).not.toMatch(/open slot|\/50 \(|vacanc/i);
    expect(text).not.toMatch(/\d+ members/);
  });

  it("says when every tracked clan lacks a snapshot", () => {
    const lines = buildWarStateOverviewLines([war({ name: "Solo", hasSnapshot: false, warRosterPlayers: null, snapshotAt: null })]);
    expect(lines[0]).toContain("0 of 1 tracked clan has a snapshot · 0 shown in the table");
    expect(lines[0]).toContain("snapshots time unknown");
  });
});

describe("ACTUAL Auto-Detect Band mobile table", () => {
  const rows = [
    ["Clan", "Resolved Total", "Planning Total", "Missing", "DF", "Players", "TH19", "TH18", "<=TH13"],
    ["Rocky Road", "6,883,724", "7,100,000", "2", "1", "48", "?", "3", "-2"],
    ["Alpha ExtremelyLongUnbrokenTitle ~", "7,111,122", "7,150,000", "0", "0", "50", "1", "-2", "5"],
    ["Bravo", "7,111,123", "7,190,000", "3", "2", "47", "?", "2", "-1"],
  ];
  const oldLines = ["Old view summary", "Long old clan-by-clan explanation"];
  const mobile = { refreshed: "refreshed <t:1:F>", imageKey: "? = unavailable / ~ = estimated reference" };
  const pngInfo = (data: Buffer) => ({ width: data.readUInt32BE(16), height: data.readUInt32BE(20) });

  it("transposes all clan headers, puts players above missing weights, and separates metadata from buckets", () => {
    expect(buildCompoStateMobileTable(rows)).toEqual([
      ["Metric", "RR", "AE~", "BRAV"],
      ["Plan Wt", "7.1m", "7.15m", "7.19m"],
      ["Players", "48", "50", "47"],
      ["Missing", "2", "0", "3"],
      ["Deferred", "1", "0", "2"],
      ["", "", "", ""],
      ["TH19", "?", "1", "?"],
      ["TH18", "3", "-2", "2"],
      ["<=TH13", "-2", "5", "-1"],
    ]);
  });

  it("uses configured clan abbreviations even when derived names conflict", () => {
    expect(buildCompoStateMobileTable(rows, [], ["ZG", "RD", null])[0]).toEqual([
      "Metric", "ZG", "RD~", "BRAV",
    ]);
  });

  it("uses collision-safe abbreviations without image assets and preserves WARN markers", () => {
    const names = ["Red Oaks", "Red Owls", "Red Oaks ~", "??", "Clan", "Déjà Vu"];
    const data = [rows[0]!, ...names.map((name) => [name, "-", "?", "?", "?", "?", "?", "?", "?"])];
    const result = buildCompoStateMobileTable(data);
    expect(result[0]).toEqual(["Metric", "RO", "RO2", "RO3~", "CLAN", "CLA2", "DV"]);
    expect(result[1]).toEqual(["Plan Wt", "?", "?", "?", "?", "?", "?"]);
    const uncertain = buildCompoStateMobileTable(rows, [false, true, false]);
    expect(uncertain.slice(1).filter((row) => row[0] !== "").every((row) => row[2] === "?")).toBe(true);
  });

  it("renders one image with only the timestamp outside; Raw and WAR keep their existing text", () => {
    const auto = buildCompoStatePayloadFromRowsForTest({ mode: "actual", actualView: "auto", stateRows: rows, contentLines: oldLines, mobile });
    const raw = buildCompoStatePayloadFromRowsForTest({ mode: "actual", actualView: "raw", stateRows: rows, contentLines: oldLines });
    const war = buildCompoStatePayloadFromRowsForTest({ mode: "war", stateRows: rows, contentLines: oldLines });
    expect(auto.content).toBe(mobile.refreshed);
    expect(auto.files?.map((file) => file.name)).toEqual(["compo-state-actual.png"]);
    expect(raw.content).toBe(oldLines.join("\n"));
    expect(war.content).toBe(oldLines.join("\n"));
    const size = pngInfo(auto.files![0]!.attachment);
    expect(pngInfo(raw.files![0]!.attachment).width).toBeGreaterThan(size.width);
    expect(pngInfo(war.files![0]!.attachment).width).toBeGreaterThan(size.width);
  });

  it("handles one or many clans without panel splits, duplicate headers or overflow files", () => {
    const makeRows = (n: number) => [rows[0]!, ...Array.from({ length: n }, (_, i) => [`Clan Name ${i + 1}`, ...rows[1]!.slice(1)])];
    const render = (data: string[][]) => buildCompoStatePayloadFromRowsForTest({
      mode: "actual", actualView: "auto", stateRows: data, contentLines: ["x".repeat(2100)], mobile,
    });
    const solo = render(makeRows(1));
    const larger = render(makeRows(59));
    expect(larger.content).toBe(mobile.refreshed);
    expect(larger.files).toHaveLength(1);
    expect(larger.files![0]!.attachment.length).toBeLessThan(8 * 1024 * 1024);
    const table = buildCompoStateMobileTable(makeRows(59));
    expect(table).toHaveLength(9);
    expect(table.every((row) => row.length === 60)).toBe(true);
    expect(new Set(table[0]).size).toBe(60);
    const size = pngInfo(larger.files![0]!.attachment);
    const small = pngInfo(solo.files![0]!.attachment);
    expect(size.width).toBeGreaterThan(small.width);
    expect(size.height).toBeLessThanOrEqual(small.height);
  });
});
