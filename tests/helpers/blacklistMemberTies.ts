/** Fake CoC, Discord, clock and tables for the blacklist member tie tests. */
import type { MemberTieCheckDeps } from "../../src/services/BlacklistMemberTieService";

export const CLAN = "#2PYLQ";
export const CLAN_B = "#8GRJC";
export const SERVER = "200000000000000001";
export const SERVER_B = "200000000000000002";
export const user = (index: number) => `3000000000000000${String(index).padStart(2, "0")}`;

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (condition && typeof condition === "object" && !(condition instanceof Date)) {
      if ("in" in condition) return condition.in.includes(row[key]);
      if ("notIn" in condition) return !condition.notIn.includes(row[key]);
      if ("not" in condition) return row[key] !== condition.not;
      return matches(row, condition);
    }
    return row[key] === condition;
  });
}

/** Only the Prisma calls the two modules make; the PostgreSQL suite covers the real client. */
export function fakeTieDb() {
  const tables: Record<string, Row[]> = {
    blacklistClan: [],
    playerLink: [],
    blacklistMemberTie: [],
    blacklistMemberTieCoverage: [],
    blacklistMemberTieCheck: [],
  };
  const delegate = (name: string) => ({
    findMany: async (args: Row = {}) => tables[name].filter((row) => matches(row, args.where)).map((row) => ({ ...row })),
    createMany: async ({ data }: Row) => void tables[name].push(...data.map((row: Row) => ({ ...row }))),
    deleteMany: async ({ where }: Row) => {
      tables[name] = tables[name].filter((row) => !matches(row, where));
    },
    upsert: async ({ where, create, update }: Row) => {
      const row = tables[name].find((candidate) => matches(candidate, where));
      if (row) Object.assign(row, update);
      else tables[name].push({ lastSucceededAt: null, lastFailedAt: null, lastFailureCategory: null, ...create });
    },
  });
  const db: any = { tables };
  for (const name of Object.keys(tables)) db[name] = delegate(name);
  db.listBlacklistClans = async (input?: { active?: boolean }) =>
    tables.blacklistClan.filter((row) => input?.active === undefined || row.active === input.active).map((row) => ({ ...row }));
  db.$transaction = async (work: (tx: unknown) => Promise<unknown>) => work(db);
  return db;
}

export function tieWorld(db: ReturnType<typeof fakeTieDb>, start: Date) {
  let now = start;
  let stopped = false;
  let known = true;
  let onLookup = () => {};
  const clans = new Map<string, Array<{ tag: string; role: string; name: string }>>();
  const errors = new Map<string, unknown>();
  const truncated = new Set<string>();
  const servers = new Map<string, Set<string>>();
  const brokenServers = new Set<string>();
  const requests: string[] = [];
  const lookups: Array<[string, string[]]> = [];
  const playerTags: string[] = [];
  const tagFor = (index: number) => "#P" + String(index).padStart(3, "0").replace(/[0-9]/g, (d) => "0289PYLQGR"[+d]);

  const deps: MemberTieCheckDeps = {
    coc: {
      getClan: async (tag: string) => {
        requests.push(tag);
        if (errors.has(tag)) throw errors.get(tag);
        const members = clans.get(tag)!;
        return {
          memberListPresent: true,
          declaredMemberCount: members.length + (truncated.has(tag) ? 1 : 0),
          members,
        };
      },
    },
    findMembers: async (guildId, userIds) => {
      lookups.push([guildId, [...userIds]]);
      onLookup();
      if (brokenServers.has(guildId)) throw new Error(`no members for ${userIds.join()}`);
      return new Set(userIds.filter((id) => servers.get(guildId)!.has(id)));
    },
    joinedGuildIds: () => (known ? new Set(servers.keys()) : null),
    now: () => now,
    blacklist: db,
    isStopping: () => stopped,
    pause: async () => {},
  };

  return {
    deps,
    requests,
    lookups,
    playerTags,
    now: () => now,
    setNow: (at: Date) => (now = at),
    stop: () => (stopped = true),
    forgetServers: () => (known = false),
    onLookup: (callback: () => void) => (onLookup = callback),
    join: (guildId: string, userIds: string[]) => servers.set(guildId, new Set(userIds)),
    leave: (guildId: string) => servers.delete(guildId),
    failClan: (tag: string, error: unknown) => errors.set(tag, error),
    healClan: (tag: string) => errors.delete(tag),
    truncate: (tag: string) => truncated.add(tag),
    failLookup: (guildId: string) => brokenServers.add(guildId),
    healLookup: (guildId: string) => brokenServers.delete(guildId),
    /** Replaces one blacklisted clan's members; `owner` is the linked user, omitted for an unlinked account. */
    clan(clanTag: string, members: Array<{ role: string; owner?: number }>) {
      if (!db.tables.blacklistClan.some((row: Row) => row.clanTag === clanTag)) {
        db.tables.blacklistClan.push({ clanTag, active: true, lastSeenAt: start });
      }
      clans.set(
        clanTag,
        members.map(({ role, owner }, index) => {
          const tag = tagFor((clanTag === CLAN ? 0 : 100) + index);
          playerTags.push(tag);
          db.tables.playerLink = db.tables.playerLink.filter((row: Row) => row.playerTag !== tag);
          if (owner !== undefined) db.tables.playerLink.push({ playerTag: tag, discordUserId: user(owner) });
          return { tag, role, name: "Secret Name" };
        }),
      );
    },
  };
}
