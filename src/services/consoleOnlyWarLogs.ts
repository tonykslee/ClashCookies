/**
 * War logs read only so the owner console can show a linked clan (`LinkedClanHealthService`). Anything that draws
 * on other clans' war logs leaves these out, so linking a clan changes nothing for anyone else.
 */
import { prisma } from "../prisma";

export type ConsoleOnlyWarLogDb = {
  linkedClanHealth?: { findMany(args: any): Promise<Array<{ clanTag: string }>> };
  trackedClan?: { findMany(args: any): Promise<unknown[]> };
};

/** A clan Dusk tracks itself is never left out. */
export async function consoleOnlyWarLogTags(db: ConsoleOnlyWarLogDb = prisma): Promise<Set<string>> {
  // Readers built around a few tables have no such rows to leave out.
  const rows = (await db.linkedClanHealth?.findMany({ where: { warLogConsoleOnly: true }, select: { clanTag: true } })) ?? [];
  if (!rows.length) return new Set();
  const tags = rows.map((row) => row.clanTag);
  const tracked = ((await db.trackedClan?.findMany({ where: { tag: { in: tags } }, select: { tag: true } })) ?? []) as Array<{ tag: string }>;
  const own = new Set(tracked.map((row) => row.tag));
  return new Set(tags.filter((tag) => !own.has(tag)));
}
