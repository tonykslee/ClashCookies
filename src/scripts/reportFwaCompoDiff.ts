import { readFile, stat } from "node:fs/promises";
import { buildFwaCompoDiffReport, formatFwaCompoDiffReport, type FwaCompoDiffEvidence } from "../services/fwa-feeds/FwaCompoDiffReport";
import { normalizeFwaTag } from "../services/fwa-feeds/normalize";

const MAX_FIXTURE_BYTES = 32 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a fixture object");
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("expected a fixture array");
  return value;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("expected non-empty fixture text");
  return value;
}
function number(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw new Error("expected an integer fixture value");
  return value as number;
}
function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("expected a fixture boolean");
  return value;
}
function date(value: unknown): Date {
  const str = text(value);
  if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(str)) throw new Error("fixture dates need an explicit timezone");
  const result = new Date(str);
  if (!Number.isFinite(result.getTime())) throw new Error("invalid fixture date");
  return result;
}
function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value);
}

function rosterMember(value: unknown) {
  const row = record(value);
  return { playerTag: text(row.playerTag), weight: nullable(row.weight, number) };
}

/** A fixture adapter only. This CLI has no database, endpoint, or default data source. */
export function parseFwaCompoDiffFixture(value: unknown): FwaCompoDiffEvidence {
  const fixture = record(value);
  if (fixture.fixtureType !== "synthetic-fwa-compo-diff-v1") throw new Error("expected a synthetic-fwa-compo-diff-v1 fixture");
  const through = date(fixture.through);
  const from = date(fixture.from);
  const swap = record(fixture.swap);
  const shared = fixture.sharedTarget == null ? null : record(fixture.sharedTarget);
  if (shared !== null && shared.provenance !== "synthetic_fixture") throw new Error("only a fixed synthetic shared target is accepted");
  const ref = record(fixture.reference);
  const p = record(ref.provenance);
  const registryNow = new Map(array(fixture.registryNow).map((value) => {
    const row = record(value);
    return [normalizeFwaTag(text(row.clanTag)), { active: flag(row.active), firstSeenAt: date(row.firstSeenAt) }] as const;
  }));
  return {
    clanTag: text(fixture.clanTag),
    current: array(fixture.current).map(rosterMember),
    swap: { removePlayerTag: text(swap.removePlayerTag), add: rosterMember(swap.add) },
    from, through, registryNow,
    sharedTarget: shared ? { provenance: "synthetic_fixture", weights: array(shared.weights).map(number) } : null,
    reference: {
      schemeFingerprint: text(ref.schemeFingerprint),
      provenance: {
        generationId: text(p.generationId), fenceToken: text(p.fenceToken), contentFingerprint: text(p.contentFingerprint),
        profileVersion: text(p.profileVersion), generationPolicyVersion: text(p.generationPolicyVersion),
        evaluationAtIso: date(p.evaluationAtIso).toISOString(), publishedAtIso: date(p.publishedAtIso).toISOString(),
        expired: flag(p.expired),
      },
      bands: array(ref.bands).map((value) => {
        const row = record(value);
        return {
          weightMinInclusive: number(row.weightMinInclusive), weightMaxInclusive: number(row.weightMaxInclusive),
          estimated: flag(row.estimated),
          targets: Object.fromEntries(Object.entries(record(row.targets)).map(([key, count]) => [key, nullable(count, number)])),
        };
      }),
      rosters: array(ref.rosters).map((value) => {
        const row = record(value);
        return { clanTag: text(row.clanTag), weights: array(row.weights).map(number) };
      }),
    },
    sightings: array(fixture.sightings).map((value) => {
      const row = record(value);
      const firstSeenAt = date(row.firstSeenAt);
      const lastSeenAt = date(row.lastSeenAt);
      const sealedAt = nullable(row.sealedAt, date);
      const previousFetchAt = nullable(row.previousFetchAt, date);
      if (lastSeenAt < firstSeenAt || lastSeenAt > through || (sealedAt !== null && (sealedAt < lastSeenAt || sealedAt > through))
        || (previousFetchAt !== null && previousFetchAt > firstSeenAt)) throw new Error("sighting chronology exceeds its fixture window or is contradictory");
      return {
        id: text(row.id), clanTag: text(row.clanTag), opponentTag: text(row.opponentTag), observationId: text(row.observationId),
        firstSeenAt, lastSeenAt, sealedAt, previousFetchAt, fetchCount: number(row.fetchCount), maxGapSeconds: number(row.maxGapSeconds),
        sealReason: nullable(row.sealReason, text), clanInCatalog: flag(row.clanInCatalog),
        clanCatalogWeightSubmitDate: nullable(row.clanCatalogWeightSubmitDate, date),
        opponentInCatalog: flag(row.opponentInCatalog), opponentCatalogWeightSubmitDate: nullable(row.opponentCatalogWeightSubmitDate, date),
        opponentRegistryStatus: text(row.opponentRegistryStatus), opponentRegistryFirstSeenAt: nullable(row.opponentRegistryFirstSeenAt, date),
      };
    }),
    observations: array(fixture.observations).map((value) => {
      const row = record(value);
      return {
        id: text(row.id), clanTag: text(row.clanTag),
        members: array(row.members).map((value) => {
          const member = record(value);
          return {
            observationId: text(member.observationId), playerTag: text(member.playerTag),
            position: nullable(member.position, number), townHall: nullable(member.townHall, number),
            rawWeight: nullable(member.rawWeight, number),
          };
        }),
      };
    }),
    wars: array(fixture.wars).map((value) => {
      const row = record(value);
      return {
        clanTag: text(row.clanTag), opponentTag: text(row.opponentTag), matchType: nullable(row.matchType, text),
        warStartTime: date(row.warStartTime), warEndTime: nullable(row.warEndTime, date),
      };
    }),
  };
}

export async function runFwaCompoDiffCli(argv: readonly string[], write = console.log): Promise<void> {
  const [flag, path, ...rest] = argv;
  if (flag !== "--fixture" || !path || (rest.length > 0 && (rest.length !== 1 || rest[0] !== "--json"))) {
    throw new Error("usage: npm run report:fwa-compo-diff -- --fixture <synthetic-file.json> [--json]");
  }
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_FIXTURE_BYTES) throw new Error("supply a synthetic fixture file no larger than 32 MiB");
  const contents = await readFile(path, "utf8");
  const report = buildFwaCompoDiffReport(parseFwaCompoDiffFixture(JSON.parse(contents)));
  write(rest[0] === "--json" ? JSON.stringify(report, null, 2) : formatFwaCompoDiffReport(report));
}

if (require.main === module) {
  void runFwaCompoDiffCli(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error && !("code" in error) && !(error instanceof SyntaxError)
      ? error.message : "unable to read or parse the synthetic fixture";
    console.error(`FWA composition diff unavailable: ${message}`);
    process.exitCode = 1;
  });
}
