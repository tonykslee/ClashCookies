import { readFileSync } from "node:fs";

import {
  buildDuskAffordabilityReport,
  formatDuskAffordabilityReport,
  type DuskAffordabilityInput,
} from "../services/DuskAffordabilityReport";
import type { HistoricalRepWorkEventRow } from "../services/duskHistoricalEarningsSimulation";

type JsonRecord = Record<string, unknown>;

function toDate(value: unknown, label: string): Date {
  const result = new Date(String(value ?? ""));
  if (!Number.isFinite(result.getTime())) throw new Error(`${label} must be an ISO-8601 date.`);
  return result;
}

function optionalDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value, "event date");
}

/** Purpose: turn explicitly supplied JSON evidence into report input; it never reads a database. */
export function parseDuskAffordabilityInput(raw: string): DuskAffordabilityInput {
  const data = JSON.parse(raw) as JsonRecord;
  const scope = data.scope as JsonRecord | undefined;
  const policy = data.policy as JsonRecord | undefined;
  if (!scope || !policy || !Array.isArray(data.events) || !Array.isArray(data.members)) {
    throw new Error("Input requires scope, policy, events[] and members[].");
  }
  const events = (data.events as JsonRecord[]).map((row): HistoricalRepWorkEventRow => {
    const eventAt = toDate(row.eventAt, "eventAt");
    return {
      id: row.id === undefined ? undefined : String(row.id),
      guildId: String(row.guildId ?? scope.guildId),
      activityType: String(row.activityType ?? ""),
      discordUserId: String(row.discordUserId ?? ""),
      clanTag: String(row.clanTag ?? ""),
      syncMessageId: row.syncMessageId == null ? null : String(row.syncMessageId),
      sourceMessageId: String(row.sourceMessageId ?? ""),
      sourceTrackedMessageId: row.sourceTrackedMessageId == null ? null : String(row.sourceTrackedMessageId),
      warId: row.warId == null ? null : String(row.warId),
      warStartTime: optionalDate(row.warStartTime),
      opponentTag: row.opponentTag == null ? null : String(row.opponentTag),
      eventAt,
      dedupeKey: String(row.dedupeKey ?? ""),
      metadata: row.metadata ?? null,
      createdAt: optionalDate(row.createdAt) ?? eventAt,
      updatedAt: optionalDate(row.updatedAt) ?? eventAt,
    };
  });
  return {
    scope: {
      guildId: String(scope.guildId ?? ""),
      from: toDate(scope.from, "scope.from"),
      to: toDate(scope.to, "scope.to"),
      snapshotAt: toDate(scope.snapshotAt ?? scope.to, "scope.snapshotAt"),
    },
    policy: {
      rateDuskits: Number(policy.rateDuskits),
      weeklyCapDuskits: policy.weeklyCapDuskits === null || policy.weeklyCapDuskits === undefined ? null : Number(policy.weeklyCapDuskits),
      targetDuskits: Number(policy.targetDuskits ?? 100),
    },
    events,
    members: (data.members as JsonRecord[]).map((member) => ({
      discordUserId: String(member.discordUserId ?? ""),
      accountTags: Array.isArray(member.accountTags) ? member.accountTags.map(String) : [],
    })),
    unavailableEvidence: Array.isArray(data.unavailableEvidence)
      ? (data.unavailableEvidence as JsonRecord[]).map((gap) => ({
          weekStart: toDate(gap.weekStart, "unavailableEvidence.weekStart"),
          discordUserId: gap.discordUserId === undefined ? undefined : String(gap.discordUserId),
        }))
      : [],
  };
}

function run(argv: string[]): void {
  const inputIndex = argv.indexOf("--input");
  const file = inputIndex >= 0 ? argv[inputIndex + 1] : undefined;
  if (!file || file.startsWith("--")) {
    throw new Error("Usage: npm run diagnose:dusk-affordability -- --input <evidence.json> [--json]");
  }
  const report = buildDuskAffordabilityReport(parseDuskAffordabilityInput(readFileSync(file, "utf8")));
  process.stdout.write(`${argv.includes("--json") ? JSON.stringify(report, null, 2) : formatDuskAffordabilityReport(report)}\n`);
}

if (require.main === module) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`Duskit affordability report refused: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
