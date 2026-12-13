/**
 * Synthetic `/compo fill` rendering scenarios behind docs/feature-showcase/compo-fill/README.md. Run with
 * `COMPO_FILL_PRINT=1` to print the real renderer's output for every page.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompoFillService } from "../src/services/CompoFillService";
import * as actualStateService from "../src/services/CompoActualStateService";
import * as returnerService from "../src/services/CompoCwlReturnerService";
import * as fillerAccountService from "../src/services/FillerAccountService";
import type { CompoOperationalReference } from "../src/services/CompoOperationalReferenceService";
import { prisma } from "../src/prisma";
import { fixtureClan, fixtureContext, fixtureTag, LADDER, ladderReference } from "./helpers/compoPlacementFixture";

const without = (...weights: number[]) => LADDER.filter((weight) => !weights.includes(weight));
const named = (prefix: string, weights: readonly number[]) =>
  weights.map((weight, index) => ({ weight, playerTag: `#${prefix}${index}` }));

const row = (tag: string, name: string, weight: number, overrides: Record<string, unknown> = {}) => ({
  tag,
  name,
  weight,
  weightSource: "FwaPlayerCatalog",
  clanTag: null,
  clanName: null,
  clanState: "no_clan",
  discordUserId: null,
  ...overrides,
});

const CLANS = [
  fixtureClan("#ALPHA", "Alpha", named("A", without(175_000)), { shortName: "AL" }),
  fixtureClan("#BRAVO", "Bravo", named("B", without(160_000, 150_000, 140_000)), { shortName: "BR" }),
  fixtureClan("#CHARLIE", "Charlie", [...without(145_000), 175_000], { shortName: "CH" }),
  fixtureClan("#DELTA", "Delta", named("D", without(165_000)), { shortName: "DL", coverage: "stale" }),
];

const FILLERS = [
  row(fixtureTag(5), "Synthetic Tracked", 175_000, { clanState: "known", clanTag: "#CHARLIE", clanName: "Charlie" }),
  row("#FILL1", "Synthetic One", 145_000),
  row("#FILL2", "Synthetic Two", 160_000),
  row("#FILL3", "Synthetic Three", 150_000),
  row("#FILL5", "Synthetic Five", 140_000),
  row("#FILL4", "Synthetic Unknown", 150_000, { clanState: "unknown" }),
];

async function render(reference: CompoOperationalReference) {
  vi.spyOn(actualStateService, "loadCompoActualStateContext").mockResolvedValue(fixtureContext(CLANS));
  vi.spyOn(fillerAccountService, "listFillerAccountsForGuild").mockResolvedValue(FILLERS as any);
  const service = new CompoFillService({ load: async () => reference });
  const first = await service.readFill("guild-1", { userId: "user-1" });
  const pages = [first];
  for (let index = 1; index < first.pageCount; index += 1) {
    pages.push(await service.readFill("guild-1", { userId: "user-1", pageIndex: index }));
  }
  const text = pages
    .map((page) => {
      const embed = page.embeds[0]!.toJSON();
      return [embed.description, ...(embed.fields ?? []).map((field) => `${field.name}\n${field.value}`)].join("\n\n");
    })
    .join("\n\n");
  if (process.env.COMPO_FILL_PRINT) process.stdout.write(`\n${text}\n`);
  return text;
}

describe("/compo fill rendering scenarios (synthetic)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(prisma.trackedClan, "findMany").mockResolvedValue([] as any);
    vi.spyOn(returnerService, "loadCompoCwlReturnersByClan").mockResolvedValue(new Map());
  });

  it("plans fills, one coordinated pair, and leaves the unproven clan alone", async () => {
    const text = await render(ladderReference());
    expect(text).toContain("Recommended moves: 5");
    // Alpha needs exactly the tracked 175k, so the transfer goes there and Bravo keeps the outside fillers.
    expect(text).toContain("↔ Pair #4 step 1, opens a slot, then: Synthetic One → CH");
    expect(text).toContain("step 2, backfills: Synthetic Tracked → AL");
    expect(text).toContain("member list not proven current");
    expect(text).toContain("clan membership unknown");
  });

  it("shows facts only while recommendations are disabled", async () => {
    const text = await render({ status: "UNAVAILABLE", reason: "not_activated", ageDays: null });
    expect(text).toContain("Recommended moves: 0");
    expect(text).toContain("have not been enabled by an operator");
  });
});
