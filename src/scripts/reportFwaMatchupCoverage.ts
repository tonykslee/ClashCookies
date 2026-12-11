import { getPrismaClient } from "../prisma";
import { normalizeFwaTag } from "../services/fwa-feeds/normalize";
import {
  buildCoverageReport,
  formatCoverageReport,
} from "../services/fwa-feeds/FwaMatchupCoverageReport";
import {
  DEFAULT_ANALYSIS_OPTIONS,
  type AnalysisOptions,
  type ExactWarRecord,
  type SightingRecord,
} from "../services/fwa-feeds/FwaMatchupEvidenceAnalysis";

const PAGE_SIZE = 2000;
const DAY_MS = 86_400_000;

type Options = { days: number; json: boolean; analysis: AnalysisOptions };

/** Purpose: parse bounded operator options for the read-only coverage report. */
export function parseCoverageReportOptions(argv: readonly string[]): Options {
  let days = 14;
  let json = false;
  const analysis = { ...DEFAULT_ANALYSIS_OPTIONS };
  const intArg = (name: string, value: string | undefined, min: number, max: number): number => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(`${name} must be an integer from ${min} to ${max}`);
    }
    return parsed;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--days") days = intArg("--days", argv[++index], 1, 730);
    else if (argument === "--max-gap-hours") analysis.maxGapHours = intArg("--max-gap-hours", argv[++index], 1, 720);
    else if (argument === "--long-run-hours") analysis.longRunHours = intArg("--long-run-hours", argv[++index], 1, 2160);
    else if (argument === "--json") json = true;
    else throw new Error(`unknown option: ${argument ?? ""}`);
  }
  return { days, json, analysis };
}

async function main(): Promise<void> {
  const options = parseCoverageReportOptions(process.argv.slice(2));
  const prisma = getPrismaClient();
  const generatedAt = new Date();
  const windowStart = new Date(generatedAt.getTime() - options.days * DAY_MS);

  const sightings: SightingRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.fwaMatchupSighting.findMany({
      // Read a little before the window so an episode that began just before it is not cut in half.
      where: { firstSeenAt: { gte: new Date(windowStart.getTime() - 7 * DAY_MS) } },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    sightings.push(...page);
    if (page.length < PAGE_SIZE) break;
    cursor = page[page.length - 1].id;
  }

  const histories = await prisma.clanWarHistory.findMany({
    where: {
      opponentTag: { not: null },
      warStartTime: { gte: new Date(windowStart.getTime() - 10 * DAY_MS) },
    },
    select: { clanTag: true, opponentTag: true, matchType: true, warStartTime: true, warEndTime: true },
  });
  const wars: ExactWarRecord[] = histories.map((row) => ({
    clanTag: normalizeFwaTag(row.clanTag),
    opponentTag: normalizeFwaTag(row.opponentTag),
    matchType: row.matchType,
    warStartTime: row.warStartTime,
    warEndTime: row.warEndTime,
  }));

  const registryRows = await prisma.blacklistClan.findMany({
    select: { clanTag: true, active: true, firstSeenAt: true },
  });
  const registryNow = new Map(
    registryRows.map((row) => [normalizeFwaTag(row.clanTag), { active: row.active, firstSeenAt: row.firstSeenAt }]),
  );
  const catalogClanCount = await prisma.fwaClanCatalog.count();

  const report = buildCoverageReport({
    generatedAt,
    windowDays: options.days,
    sightings,
    wars,
    registryNow,
    catalogClanCount,
    options: options.analysis,
  });
  console.log(options.json ? JSON.stringify(report, null, 2) : formatCoverageReport(report));
}

if (require.main === module) {
  void main()
    .catch((error: unknown) => {
      console.error(`FWA matchup coverage report failed: ${String(error)}`);
      process.exitCode = 1;
    })
    .finally(() => getPrismaClient().$disconnect());
}
