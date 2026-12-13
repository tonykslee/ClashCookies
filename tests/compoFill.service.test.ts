import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CompoFillService,
  buildInGameClanProfileUrlForTest,
  buildInGamePlayerProfileUrlForTest,
  estimateFillEmbedTextLengthForTest,
  formatDiscordMarkdownLinkForTest,
  formatMoveLineForTest,
  formatShortWeightForTest,
  normalizeLinkTagForTest,
} from "../src/services/CompoFillService";
import * as actualStateService from "../src/services/CompoActualStateService";
import * as returnerService from "../src/services/CompoCwlReturnerService";
import * as fillerAccountService from "../src/services/FillerAccountService";
import type { CompoOperationalReference } from "../src/services/CompoOperationalReferenceService";
import { FwaClanMembersSyncService } from "../src/services/fwa-feeds/FwaClanMembersSyncService";
import { playerCurrentService } from "../src/services/PlayerCurrentService";
import { prisma } from "../src/prisma";
import { fixtureClan, fixtureContext, fixtureTag, LADDER, ladderReference } from "./helpers/compoPlacementFixture";

const without = (...weights: number[]) => LADDER.filter((weight) => !weights.includes(weight));

const fillerRow = (tag: string, weight: number | null, overrides: Record<string, unknown> = {}) => ({
  tag,
  name: tag.slice(1),
  weight,
  weightSource: weight === null ? null : "FwaPlayerCatalog",
  clanTag: null,
  clanName: null,
  clanState: "no_clan",
  discordUserId: null,
  discordUsername: null,
  linkedName: null,
  isFiller: true,
  ...overrides,
});

function setup(input: {
  clans: ReturnType<typeof fixtureClan>[];
  fillers?: ReturnType<typeof fillerRow>[];
  reference?: CompoOperationalReference;
}) {
  vi.spyOn(actualStateService, "loadCompoActualStateContext").mockResolvedValue(fixtureContext(input.clans));
  vi.spyOn(fillerAccountService, "listFillerAccountsForGuild").mockResolvedValue((input.fillers ?? []) as any);
  const load = vi.fn().mockResolvedValue(input.reference ?? ladderReference());
  return { service: new CompoFillService({ load }), load };
}

const embedOf = (result: { embeds: any[] }) => result.embeds[0]!.toJSON();
const textOf = (result: { embeds: any[] }) => {
  const embed = embedOf(result);
  return [embed.description, ...(embed.fields ?? []).map((field: any) => `${field.name}\n${field.value}`)].join("\n");
};

async function allPages(service: CompoFillService) {
  const first = await service.readFill("guild-1", { userId: "user-1" });
  const pages = [first];
  for (let index = 1; index < first.pageCount; index += 1) {
    pages.push(await service.readFill("guild-1", { userId: "user-1", pageIndex: index }));
  }
  return pages;
}

describe("/compo fill service", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(prisma.trackedClan, "findMany").mockResolvedValue([] as any);
    vi.spyOn(returnerService, "loadCompoCwlReturnersByClan").mockResolvedValue(new Map());
  });

  it("loads the reference once and renders moves, vacancies and filler reasons", async () => {
    const { service, load } = setup({
      clans: [
        fixtureClan("#AAA111", "Alpha-war", without(175_000, 165_000)),
        fixtureClan("#BBB222", "Bravo", LADDER.map((weight, index) => ({ weight, playerTag: `#B${index}` }))),
      ],
      fillers: [
        fillerRow("#P1", 175_000, { discordUserId: "111111111111111111" }),
        fillerRow("#P2", 145_000, { clanState: "unknown" }),
        fillerRow("#P3", null),
      ],
    });
    const result = await service.readFill("guild-1", { userId: "user-1" });
    const text = textOf(result);

    expect(load).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ destinationClanCount: 1, plannedMoveCount: 1, availableFillerCount: 1 });
    expect(embedOf(result).description).toBe(
      "Clans under 50: 1 | Open slots: 2 | Available fillers: 1 | Recommended moves: 1 | Left open after moves: 1",
    );
    expect(text).toContain("Alpha]");
    expect(text).toContain("`#AAA111` 48/50");
    expect(text).toContain("→ 49/50 after moves · best projected score 1.000 → 1.000");
    expect(text).toContain("<@111111111111111111> |");
    expect(text).toContain("175k | ⚜️ outside tracked clans");
    expect(text).toMatch(/1 open slot \| 49\/50 after moves \| still needs 1 × TH\d+-weight/);
    expect(text).toContain("Unavailable Fillers: 1\n• 1 × clan membership unknown");
    expect(text).toContain("Excluded Fillers: 1\n• 1 × no weight");
    expect(text).toContain("Nothing is moved automatically");
    expect(result.components[0]?.toJSON?.()).toMatchObject({
      components: [expect.objectContaining({ custom_id: "compo-refresh:fill:user-1", label: "Refresh Data" })],
    });
  });

  it.each([
    ["not_activated", "have not been enabled by an operator"],
    ["reference_expired", "days old"],
    ["native_head_unavailable", "No reference is currently published"],
    ["native_generation_withdrawn", "failed verification"],
  ])("keeps facts and plans no move when the reference is unavailable (%s)", async (reason, wording) => {
    const { service } = setup({
      clans: [fixtureClan("#AAA111", "Alpha", without(175_000))],
      fillers: [fillerRow("#P1", 175_000)],
      reference: { status: "UNAVAILABLE", reason, ageDays: reason === "reference_expired" ? 20 : null },
    });
    const result = await service.readFill("guild-1", { userId: "user-1" });
    const text = textOf(result);
    expect(result.plannedMoveCount).toBe(0);
    expect(text).toContain("Recommendations unavailable");
    expect(text).toContain(wording);
    expect(text).toContain("`#AAA111` 49/50 | 1 open slot");
    expect(text).toContain("Unused Available Fillers: 1");
    expect(text).not.toContain("Recommended Moves");
  });

  it("reloads the reference each request, so a rollback stops the next plan", async () => {
    const { service, load } = setup({
      clans: [fixtureClan("#AAA111", "Alpha", without(175_000))],
      fillers: [fillerRow("#P1", 175_000)],
    });
    expect((await service.readFill("guild-1")).plannedMoveCount).toBe(1);
    load.mockResolvedValue({ status: "UNAVAILABLE", reason: "native_head_unavailable", ageDays: null });
    expect((await service.readFill("guild-1")).plannedMoveCount).toBe(0);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not count vacancies or load a reference for an unproven member list", async () => {
    const { service, load } = setup({
      clans: [fixtureClan("#AAA111", "Alpha", without(175_000), { coverage: "stale" })],
      fillers: [fillerRow("#P1", 175_000)],
    });
    const result = await service.readFill("guild-1", { userId: "user-1" });
    expect(load).not.toHaveBeenCalled();
    expect(embedOf(result).description).toContain("Open slots: 0");
    expect(embedOf(result).description).toContain("Member list unproven: 1 clan(s)");
    expect(textOf(result)).toContain("member total UNKNOWN | member list not proven current");
  });

  it("orders a coordinated pair and names each partner", async () => {
    const source = fixtureClan("#SRC", "Source", [...without(145_000), 175_000], { shortName: "SR" });
    const { service } = setup({
      clans: [source, fixtureClan("#DST", "Dest", without(175_000).map((weight, index) => ({ weight, playerTag: `#D${index}` })), { shortName: "DS" })],
      fillers: [
        fillerRow(fixtureTag(5), 175_000, { clanState: "known", clanTag: "#SRC", clanName: "Source" }),
        fillerRow("#BACK", 145_000),
      ],
    });
    const text = textOf(await service.readFill("guild-1", { userId: "user-1" }));
    expect(text).toContain("↔ Pair #1 step 1, opens a slot, then: BACK → SR");
    expect(text).toContain(`↔ Pair #1 step 2, backfills: ${fixtureTag(5).slice(1)} → DS`);
  });

  it("reports CWL returners as hypothetical", async () => {
    vi.spyOn(returnerService, "loadCompoCwlReturnersByClan").mockResolvedValue(
      new Map([["#AAA111", { returners: [{ playerTag: "#AWAY", weight: null }], fallbackWeights: {}, playerNames: {}, unverifiedCount: 1 }]]),
    );
    const { service } = setup({ clans: [fixtureClan("#AAA111", "Alpha", without(175_000, 165_000))] });
    const text = textOf(await service.readFill("guild-1", { userId: "user-1" }));
    expect(text).toContain("1 CWL returner(s) may come back (hypothetical), leaving 1 slot(s)");
    expect(text).toContain("1 absent home member(s) with unknown whereabouts");
  });

  it("keeps return and whereabouts warnings when recommended fills reach 50", async () => {
    vi.spyOn(returnerService, "loadCompoCwlReturnersByClan").mockResolvedValue(
      new Map([["#AAA111", { returners: [{ playerTag: "#AWAY", weight: null }], fallbackWeights: {}, playerNames: {}, unverifiedCount: 2 }]]),
    );
    const { service } = setup({
      clans: [fixtureClan("#AAA111", "Alpha", without(175_000))],
      fillers: [fillerRow("#P1", 175_000)],
    });
    const text = textOf(await service.readFill("guild-1", { userId: "user-1" }));
    expect(text).toContain("→ 50/50 after moves");
    expect(text).toContain("⚠️ 1 CWL returner(s) may come back (hypothetical), 1 more than the plan leaves room for");
    expect(text).toContain("⚠️ 2 absent home member(s) with unknown whereabouts");
    expect(text).not.toContain("Remaining Open Slots");
  });

  it("lists fallback-weight fills apart from evidence-backed recommendations", async () => {
    const { service } = setup({
      clans: [fixtureClan("#AAA111", "Alpha", without(175_000, 165_000))],
      fillers: [fillerRow("#SURE", 175_000), fillerRow("#MAYBE", 165_000, { weightSource: "PlayerCurrent" })],
    });
    const result = await service.readFill("guild-1", { userId: "user-1" });
    const fields = embedOf(result).fields as Array<{ name: string; value: string }>;
    const valueOf = (name: string) => fields.filter((field) => field.name.startsWith(name)).map((f) => f.value).join("\n");
    expect(embedOf(result).description).toContain("Recommended moves: 1 | Conditional fills: 1");
    expect(valueOf("Recommended Moves")).toContain("(`#SURE`)");
    expect(valueOf("Recommended Moves")).not.toContain("(`#MAYBE`)");
    expect(valueOf("Conditional Fills")).toContain("(`#MAYBE`)");
    expect(valueOf("Conditional Fills")).toContain("conditional (fallback weight)");
    expect(result.plannedMoveCount).toBe(2);
  });

  it("paginates large output within Discord budgets and keeps every move", async () => {
    const clans = Array.from({ length: 12 }, (_, clanIndex) =>
      fixtureClan(
        `#C${clanIndex}`,
        `Clan number ${clanIndex} with a long name`,
        LADDER.slice(8).map((weight, index) => ({ weight, playerTag: `#C${clanIndex}M${index}` })),
      ),
    );
    const fillers = Array.from({ length: 96 }, (_, index) =>
      fillerRow(`#F${index}`, LADDER[index % 8]!, { name: `Filler account ${index}`, discordUserId: "111111111111111111" }),
    );
    const { service } = setup({ clans, fillers });
    const pages = await allPages(service);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      const embed = embedOf(page);
      expect(estimateFillEmbedTextLengthForTest(embed as any)).toBeLessThanOrEqual(6000);
      expect((embed.fields ?? []).length).toBeLessThanOrEqual(25);
      for (const field of embed.fields ?? []) expect(field.value.length).toBeLessThanOrEqual(1024);
    }
    const text = pages.map(textOf).join("\n");
    for (let index = 0; index < 96; index += 1) expect(text).toContain(`(\`#F${index}\`)`);
    expect(pages[0]!.components[0]?.toJSON?.().components.map((button: any) => button.label)).toEqual([
      "Prev",
      "Next",
      "Refresh Data",
    ]);
  }, 60_000);

  it("refreshes tracked clans and filler current-state data before rerendering with a warning", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { service } = setup({
      clans: [fixtureClan("#AAA111", "Alpha", without(175_000))],
      fillers: [fillerRow("#P1", 175_000), fillerRow("#P2", 145_000)],
    });
    const clanRefreshSpy = vi
      .spyOn(FwaClanMembersSyncService.prototype, "refreshCurrentClanMembersForClanTags")
      .mockResolvedValue({ clanCount: 1, rowCount: 49, changedRowCount: 1, failedClans: ["#AAA111"] });
    const playerRefreshSpy = vi
      .spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags")
      .mockResolvedValue({ playerCount: 2, successCount: 1, failedPlayerTags: ["#P2"] });

    const result = await service.refreshFill("guild-1", { userId: "user-1", cocService: {} as any });

    expect(clanRefreshSpy).toHaveBeenCalledWith(["#AAA111"], expect.any(Object));
    expect(playerRefreshSpy).toHaveBeenCalledWith(expect.objectContaining({ playerTags: ["#P1", "#P2"] }));
    expect(result.warningText).toBe("Refresh warning: 1 tracked clan and 1 filler failed to update.");
    expect(result.plannedMoveCount).toBe(1);
  });

  it("builds profile URLs and compact display helpers", () => {
    expect(buildInGamePlayerProfileUrlForTest("#ABC")).toBe(
      "https://link.clashofclans.com/en/?action=OpenPlayerProfile&tag=ABC",
    );
    expect(buildInGameClanProfileUrlForTest("#ABC")).toBe(
      "https://link.clashofclans.com/en/?action=OpenClanProfile&tag=ABC",
    );
    expect(formatDiscordMarkdownLinkForTest("a", "b")).toBe("[a](<b>)");
    expect(formatShortWeightForTest(145_400)).toBe("145k");
    expect(normalizeLinkTagForTest("##ABC")).toBe("ABC");
  });

  it("leaves a plain move line without pair text and labels a fallback weight", () => {
    const line = formatMoveLineForTest({
      linkedDiscordUserId: null,
      sourceClanName: null,
      move: {
        sequence: 1,
        playerTag: "#P1",
        playerName: "Alice",
        weight: 145_000,
        weightBasis: "fallback",
        destinationClanTag: "#A",
        sourceClanTag: null,
        coordination: null,
      },
    });
    expect(line).toContain("conditional (fallback weight)");
    expect(line).not.toContain("Pair");
  });
});
