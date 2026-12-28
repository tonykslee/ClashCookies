/**
 * Purpose: bounded usage accounting. Requests only touch memory; totals are written once a minute, so a
 * crash loses at most a minute of counts and never an audit event.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { dozzleLog } from "../../helper/dozzleLogger";
import { plainText } from "./apiScopes";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_BUFFERED = 5_000;
const ALERT_REPEAT_MS = 6 * HOUR_MS;

export type ApiUsageEvent = {
  applicationId: string;
  credentialId?: string;
  operation: string;
  scope: string;
  /** Servers whose data was in scope. */
  guildIds?: readonly string[];
  status: number;
  durationMs: number;
  requestId: string;
  at: Date;
};

type Bucket = {
  bucketStart: Date; applicationId: string; operation: string; scope: string; guildId: string; status: number;
  count: number; totalDurationMs: number; maxDurationMs: number;
};
type Seen = { applicationId: string; at: Date; requestId: string };

export type ApiAlert = { applicationId: string; kind: string; text: string };

const hourStart = (at: Date) => new Date(Math.floor(at.getTime() / HOUR_MS) * HOUR_MS);
const dayStart = (at: Date) => new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);

export class ApiUsage {
  private buckets = new Map<string, Bucket>();
  private seen = new Map<string, Seen>();
  private readonly alerted = new Map<string, number>();

  constructor(private readonly db: PrismaClient) {}

  record(event: ApiUsageEvent): void {
    // One total row, plus one per server whose data was in scope.
    for (const guildId of ["", ...(event.guildIds ?? [])]) {
      const row = {
        bucketStart: hourStart(event.at), applicationId: event.applicationId, operation: event.operation,
        scope: event.scope, guildId, status: event.status,
      };
      this.add({ ...row, count: 1, totalDurationMs: event.durationMs, maxDurationMs: event.durationMs });
    }
    if (event.credentialId) {
      this.seen.set(event.credentialId, { applicationId: event.applicationId, at: event.at, requestId: event.requestId });
    }
  }

  private add(row: Bucket): void {
    const key = [row.bucketStart.getTime(), row.applicationId, row.operation, row.scope, row.guildId, row.status].join("|");
    const current = this.buckets.get(key);
    if (current) {
      current.count += row.count;
      current.totalDurationMs += row.totalDurationMs;
      current.maxDurationMs = Math.max(current.maxDurationMs, row.maxDurationMs);
    } else if (this.buckets.size < MAX_BUFFERED) this.buckets.set(key, { ...row });
  }

  /** Write buffered totals and return the alerts they raise. */
  async flush(now: Date): Promise<ApiAlert[]> {
    const rows = [...this.buckets.values()];
    const seen = [...this.seen.entries()];
    this.buckets = new Map();
    this.seen = new Map();
    if (!rows.length && !seen.length) return [];
    const applicationIds = [...new Set(rows.map((row) => row.applicationId))];
    const previouslySeen = new Map(
      (await this.db.apiApplication.findMany({ where: { id: { in: applicationIds } }, select: { id: true, lastSeenAt: true } })
        .catch(() => [])).map((row) => [row.id, row.lastSeenAt]),
    );
    try {
      await this.db.$transaction(async (tx) => {
        for (const row of rows) {
          await tx.$executeRaw`
            INSERT INTO "ApiUsageRollup" ("bucketStart","granularity","applicationId","operation","scope","guildId","status","count","totalDurationMs","maxDurationMs")
            VALUES (${row.bucketStart}, 'HOUR', ${row.applicationId}, ${row.operation}, ${row.scope}, ${row.guildId}, ${row.status}, ${row.count}, ${row.totalDurationMs}, ${row.maxDurationMs})
            ON CONFLICT ("applicationId","bucketStart","granularity","operation","scope","guildId","status") DO UPDATE SET
              "count" = "ApiUsageRollup"."count" + EXCLUDED."count",
              "totalDurationMs" = "ApiUsageRollup"."totalDurationMs" + EXCLUDED."totalDurationMs",
              "maxDurationMs" = GREATEST("ApiUsageRollup"."maxDurationMs", EXCLUDED."maxDurationMs")`;
        }
        for (const [credentialId, last] of seen) {
          await tx.apiCredential.updateMany({ where: { id: credentialId }, data: { lastUsedAt: last.at, lastRequestId: last.requestId } });
          await tx.apiApplication.updateMany({ where: { id: last.applicationId }, data: { lastSeenAt: last.at } });
        }
      });
    } catch (error) {
      for (const row of rows) this.add(row);
      for (const [credentialId, last] of seen) if (!this.seen.has(credentialId)) this.seen.set(credentialId, last);
      dozzleLog.warn(`[dusk-api] event=usage_flush_failed error=${(error as { code?: string })?.code ?? "unknown"}`);
      return [];
    }
    return this.evaluate(applicationIds, previouslySeen, now).catch(() => []);
  }

  /** Successful and failed requests counted against today's allowance, excluding throttled ones. */
  async usedToday(applicationId: string, now: Date): Promise<number> {
    const total = await this.db.apiUsageRollup.aggregate({
      where: { applicationId, guildId: "", bucketStart: { gte: dayStart(now) }, status: { notIn: [401, 429] } },
      _sum: { count: true },
    });
    return total._sum.count ?? 0;
  }

  private async evaluate(ids: string[], previouslySeen: Map<string, Date | null>, now: Date): Promise<ApiAlert[]> {
    const alerts: ApiAlert[] = [];
    for (const applicationId of ids) {
      const application = await this.db.apiApplication.findUnique({ where: { id: applicationId } });
      if (!application) continue;
      const rows = await this.db.apiUsageRollup.findMany({
        where: { applicationId, guildId: "", bucketStart: { gte: new Date(dayStart(now).getTime() - 7 * DAY_MS) } },
      });
      const sum = (list: typeof rows) => list.reduce((total, row) => total + row.count, 0);
      const hour = rows.filter((row) => row.bucketStart.getTime() === hourStart(now).getTime());
      const today = sum(rows.filter((row) => row.bucketStart >= dayStart(now)));
      const previous = Array.from({ length: 7 }, (_, index) => {
        const from = dayStart(now).getTime() - (index + 1) * DAY_MS;
        return sum(rows.filter((row) => row.bucketStart.getTime() >= from && row.bucketStart.getTime() < from + DAY_MS));
      }).sort((a, b) => a - b);
      const raise = (kind: string, text: string) => {
        const key = `${applicationId}|${kind}`;
        if (now.getTime() - (this.alerted.get(key) ?? 0) < ALERT_REPEAT_MS) return;
        this.alerted.set(key, now.getTime());
        alerts.push({ applicationId, kind, text: `API application "${plainText(application.name, 60)}": ${text}` });
      };
      const refused = sum(hour.filter((row) => row.status === 401 || row.status === 403));
      if (refused >= 20) raise("refused", `${refused} refused requests in the last hour.`);
      const failed = sum(hour.filter((row) => row.status >= 400));
      if (sum(hour) >= 20 && failed * 2 >= sum(hour)) raise("failing", `${failed} of ${sum(hour)} requests failed in the last hour.`);
      if (today > 500 && today > previous[3] * 3) raise("volume", `${today} requests today, over three times its usual day.`);
      if (today >= application.perDay * 0.8) raise("daily_limit", `${today} of ${application.perDay} daily requests used.`);
      const before = previouslySeen.get(applicationId);
      if (before && now.getTime() - before.getTime() >= 30 * DAY_MS) raise("woke", "active again after 30 quiet days.");
    }
    return alerts;
  }

  /** Retention: hourly totals for 30 days, daily for 13 months; old contact details are removed. */
  async maintain(now: Date): Promise<void> {
    const hourlyCutoff = dayStart(new Date(now.getTime() - 30 * DAY_MS));
    const dailyCutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 13, now.getUTCDate()));
    await this.db.$transaction([
      this.db.$executeRaw(Prisma.sql`
        INSERT INTO "ApiUsageRollup" ("bucketStart","granularity","applicationId","operation","scope","guildId","status","count","totalDurationMs","maxDurationMs")
        SELECT date_trunc('day', "bucketStart"), 'DAY', "applicationId", "operation", "scope", "guildId", "status",
          SUM("count")::int, SUM("totalDurationMs")::bigint, MAX("maxDurationMs")
        FROM "ApiUsageRollup" WHERE "granularity" = 'HOUR' AND "bucketStart" < ${hourlyCutoff}
        GROUP BY 1, 3, 4, 5, 6, 7
        ON CONFLICT ("applicationId","bucketStart","granularity","operation","scope","guildId","status") DO UPDATE SET
          "count" = "ApiUsageRollup"."count" + EXCLUDED."count",
          "totalDurationMs" = "ApiUsageRollup"."totalDurationMs" + EXCLUDED."totalDurationMs",
          "maxDurationMs" = GREATEST("ApiUsageRollup"."maxDurationMs", EXCLUDED."maxDurationMs")`),
      this.db.apiUsageRollup.deleteMany({ where: { granularity: "HOUR", bucketStart: { lt: hourlyCutoff } } }),
      this.db.apiUsageRollup.deleteMany({ where: { bucketStart: { lt: dailyCutoff } } }),
      this.db.apiApplication.updateMany({
        where: { status: { in: ["REJECTED", "WITHDRAWN"] }, contact: { not: null }, updatedAt: { lt: new Date(now.getTime() - 90 * DAY_MS) } },
        data: { contact: null },
      }),
    ]);
  }
}
