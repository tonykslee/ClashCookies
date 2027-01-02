/**
 * What the owner console's Personal screen shows: how the commands a member can use through their own install have
 * been used, from the command totals the bot already stores. Totals only: no user or server ID is returned, and
 * nothing unread is reported as unused.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../../prisma";
import { dozzleLog } from "../../helper/dozzleLogger";

export type PersonalUseDb = Pick<typeof prisma, "platformPolicyGuild" | "$queryRaw">;

/** One command's use in one place, or in both. */
export type UseTotals = { people: number; uses: number; failed: number; lastUsedAt: Date | null };

export type PersonalUse = {
  /** The start of the period read. */
  since: Date;
  /** Null when it cannot be read, or use through servers that have Dusk cannot be left out. */
  use: {
    /** Each person once, whatever they used. */
    people: number;
    commands: Array<{ command: string; total: UseTotals; direct: UseTotals; server: UseTotals }>;
  } | null;
};

/** The commands `helper/personalUse.ts` and the user-installed app offer a member. */
const COMMANDS = ["todo", "potion", "account"];
const DAYS = 30;
/** Personal use did not exist before this, and servers Dusk had left by then are not recorded. */
const PERSONAL_USE_BEGAN = Date.parse("2026-12-28T00:00:00.000Z");
const NONE: UseTotals = { people: 0, uses: 0, failed: 0, lastUsedAt: null };

type Row = UseTotals & { command: string | null; place: "direct" | "server" | null };

/**
 * Purpose: the last 30 days of personal use. Personal means a direct message (stored as `global`), or a server Dusk
 * has never recorded being in; use in a server that has or had Dusk is left out.
 */
export async function readPersonalUse(db: PersonalUseDb = prisma, now: Date = new Date()): Promise<PersonalUse> {
  const since = new Date(Math.max(now.getTime() - DAYS * 24 * 60 * 60_000, PERSONAL_USE_BEGAN));
  try {
    // With no server recorded, every server would look like one without Dusk.
    const recorded = await db.platformPolicyGuild.findMany({ select: { guildId: true }, take: 1 });
    if (!recorded.length) return { since, use: null };
    const rows = await db.$queryRaw<Row[]>(Prisma.sql`
      SELECT "command", "place",
             COUNT(DISTINCT "userId")::int AS "people",
             COALESCE(SUM("count"), 0)::int AS "uses",
             COALESCE(SUM("failureCount"), 0)::int AS "failed",
             MAX("bucketStart") AS "lastUsedAt"
      FROM (
        SELECT u."commandName" AS "command",
               CASE WHEN u."guildId" = 'global' THEN 'direct' ELSE 'server' END AS "place",
               u."userId", u."count", u."failureCount", u."bucketStart"
        FROM "TelemetryUserCommandAggregate" u
        WHERE u."commandName" IN (${Prisma.join(COMMANDS)})
          AND u."bucketStart" >= (${since.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          AND NOT EXISTS (SELECT 1 FROM "PlatformPolicyGuild" g WHERE g."guildId" = u."guildId")
      ) AS personal
      GROUP BY GROUPING SETS (("command", "place"), ("command"), ())`);
    const totals = (command: string | null, place: Row["place"]): UseTotals => {
      const found = rows.find((row) => row.command === command && row.place === place);
      return found
        ? { people: found.people, uses: found.uses, failed: found.failed, lastUsedAt: found.lastUsedAt }
        : NONE;
    };
    return {
      since,
      use: {
        people: totals(null, null).people,
        commands: COMMANDS.map((command) => ({
          command,
          total: totals(command, null),
          direct: totals(command, "direct"),
          server: totals(command, "server"),
        })),
      },
    };
  } catch {
    dozzleLog.warn("[owner-console] event=personal_use_unreadable");
    return { since, use: null };
  }
}
