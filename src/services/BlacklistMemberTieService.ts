import type { Client } from "discord.js";
import { prisma } from "../prisma";
import { blacklistClanService } from "./BlacklistClanService";
import type { BlacklistSource } from "./BlacklistMemberTieReader";
import { normalizeClanLeadershipRole } from "./ClanLeadershipRole";
import type { CoCService } from "./CoCService";
import { runWithCoCQueueContext } from "./CoCQueueContext";
import { joinedGuildIds } from "./GuildCollectionAccess";
import { normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import { isActivePollingMode } from "./PollingModeService";
import { runtimeLifecycle } from "./RuntimeLifecycle";

export const BLACKLIST_TIE_TICK_MS = 10 * 60 * 1000;
/** A full pass is aimed at half a day, leaving room for retries and downtime. */
export const BLACKLIST_TIE_TICKS_PER_PASS = 72;
export const BLACKLIST_TIE_MAX_CLANS_PER_TICK = 25;
/** getClan requests one clan may cost in one UTC day; one unless a check fails. */
export const BLACKLIST_TIE_MAX_ATTEMPTS_PER_DAY = 3;
export const BLACKLIST_TIE_RETRY_AFTER_MS = 60 * 60 * 1000;
/** Discord answers at most this many user ids in one member request. */
const DISCORD_MEMBER_BATCH = 100;
/** Member requests are gateway commands, which share a limit of 120 a minute. */
const DISCORD_LOOKUP_PAUSE_MS = 1_000;

type FailureCategory = "coc_error" | "coc_incomplete" | "discord_lookup" | "storage";

export type MemberTieCheckDeps = {
  coc: Pick<CoCService, "getClan">;
  /** Which of these users are members of this server; throws when Discord cannot say. */
  findMembers: (guildId: string, userIds: string[]) => Promise<ReadonlySet<string>>;
  joinedGuildIds?: () => ReadonlySet<string> | null;
  blacklist?: BlacklistSource;
  now?: () => Date;
  isStopping?: () => boolean;
  pause?: (ms: number) => Promise<unknown>;
};

type LinkedAccount = { userId: string; leads: boolean };
type ServerCounts = { memberCount: number; leaderMemberCount: number; accountCount: number };

/** The runtime is stopping: keep nothing from the check in hand. */
class Interrupted extends Error {}

class CheckFailed extends Error {
  /** Purpose: carry only a safe category, never the provider's own error. */
  constructor(readonly category: FailureCategory) {
    super(category);
  }
}

/**
 * Purpose: the daily blacklist member-tie check. Sole writer of `BlacklistMemberTie*`. Stores counts per server
 * and blacklisted clan; user ids, player tags and names are used in memory only and never stored or logged.
 */
export class BlacklistMemberTieChecker {
  private running = false;
  private readonly deps: Required<MemberTieCheckDeps>;

  /** Purpose: fill the runtime defaults that tests replace. */
  constructor(deps: MemberTieCheckDeps, private readonly db: typeof prisma = prisma) {
    this.deps = {
      joinedGuildIds,
      blacklist: blacklistClanService,
      now: () => new Date(),
      isStopping: () => runtimeLifecycle.isShuttingDown(),
      pause: (ms) => new Promise((done) => setTimeout(done, ms)),
      ...deps,
    };
  }

  /** Purpose: check a bounded batch of due clans. A tick that overlaps a running one does nothing. */
  async runTick(): Promise<void> {
    if (this.running || this.deps.isStopping()) return;
    this.running = true;
    try {
      const joined = this.deps.joinedGuildIds();
      if (!joined) return;
      const clanTags = (await this.deps.blacklist.listBlacklistClans({ active: true })).map((clan) => clan.clanTag);
      await this.forget(clanTags, [...joined]);
      const due = await this.dueClans(clanTags);
      let failed = 0;
      let checked = 0;
      for (const { clanTag, attempts } of due) {
        if (this.deps.isStopping()) break;
        const category = await this.checkClan(clanTag, attempts, [...joined]);
        if (category === "interrupted") break;
        checked += 1;
        if (category) failed += 1;
      }
      if (checked) console.info(`[blacklist-ties] event=tick checked=${checked} failed=${failed}`);
    } finally {
      this.running = false;
    }
  }

  /** Purpose: deactivated clans stop counting, and a server Dusk has left is unobserved if it comes back. */
  private async forget(clanTags: string[], guildIds: string[]): Promise<void> {
    const inactive = { clanTag: { notIn: clanTags } };
    await this.db.blacklistMemberTie.deleteMany({ where: inactive });
    await this.db.blacklistMemberTieCoverage.deleteMany({ where: inactive });
    await this.db.blacklistMemberTieCoverage.deleteMany({ where: { guildId: { notIn: guildIds } } });
  }

  /** Purpose: clans not yet observed today and with attempts left, longest waiting first. */
  private async dueClans(clanTags: string[]): Promise<Array<{ clanTag: string; attempts: number }>> {
    const now = this.deps.now();
    const today = utcDay(now);
    const checks = new Map(
      (await this.db.blacklistMemberTieCheck.findMany({ where: { clanTag: { in: clanTags } } }))
        .map((check) => [check.clanTag, check]),
    );
    return clanTags
      .flatMap((clanTag) => {
        const check = checks.get(clanTag);
        const waitingSince = check?.lastAttemptedAt.getTime() ?? 0;
        if (!check || check.attemptDay !== today) return [{ clanTag, attempts: 0, waitingSince }];
        const done = check.lastSucceededAt !== null && utcDay(check.lastSucceededAt) >= today;
        const spent = check.attempts >= BLACKLIST_TIE_MAX_ATTEMPTS_PER_DAY;
        if (done || spent || now.getTime() - waitingSince < BLACKLIST_TIE_RETRY_AFTER_MS) return [];
        return [{ clanTag, attempts: check.attempts, waitingSince }];
      })
      .sort((left, right) => left.waitingSince - right.waitingSince || left.clanTag.localeCompare(right.clanTag))
      .slice(0, Math.min(BLACKLIST_TIE_MAX_CLANS_PER_TICK, Math.ceil(clanTags.length / BLACKLIST_TIE_TICKS_PER_PASS)));
  }

  /** Purpose: observe one clan and record the outcome; returns the failure category, if any. */
  private async checkClan(
    clanTag: string,
    attempts: number,
    guildIds: string[],
  ): Promise<FailureCategory | "interrupted" | null> {
    let category: FailureCategory | null = null;
    try {
      // Counted before the request, so a restart or crash cannot buy extra requests.
      await this.saveCheck(clanTag, { attemptDay: utcDay(this.deps.now()), attempts: attempts + 1, lastAttemptedAt: this.deps.now() });
      const accounts = await this.linkedAccounts(clanTag);
      const observedAt = this.deps.now();
      const found = new Map<string, ServerCounts>();
      const covered: string[] = [];
      for (const guildId of guildIds) {
        try {
          const counts = await this.countServer(guildId, accounts);
          covered.push(guildId);
          if (counts) found.set(guildId, counts);
        } catch (error) {
          if (error instanceof Interrupted) throw error;
          category = "discord_lookup"; // This server keeps what it had; the others are still observed.
        }
      }
      if (this.deps.isStopping()) throw new Interrupted();
      await this.saveObservation(clanTag, observedAt, covered, found);
      if (!category) await this.saveCheck(clanTag, { lastSucceededAt: observedAt });
    } catch (error) {
      if (error instanceof Interrupted) return "interrupted";
      // Errors are not logged: a database or Discord error can quote the ids it was given.
      category = error instanceof CheckFailed ? error.category : "storage";
    }
    if (category) {
      console.warn(`[blacklist-ties] event=check_failed clan=${clanTag} category=${category}`);
      await this.saveCheck(clanTag, {
        lastFailedAt: this.deps.now(),
        lastFailureCategory: category,
      }).catch(() => console.warn(`[blacklist-ties] event=failure_not_recorded clan=${clanTag}`));
    }
    return category;
  }

  /** Purpose: one getClan request, then the members' links in one query (a clan holds at most 50). */
  private async linkedAccounts(clanTag: string): Promise<LinkedAccount[]> {
    let clan: Awaited<ReturnType<CoCService["getClan"]>>;
    try {
      clan = await runWithCoCQueueContext(
        { priority: "background", source: "blacklist_member_ties" },
        () => this.deps.coc.getClan(normalizeClanTag(clanTag)),
      );
    } catch (error) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      // The game says the clan is gone, so nobody can be in it. Unknown here would keep every server unknown.
      if (status === 404) return [];
      throw new CheckFailed("coc_error");
    }
    const declared = clan.declaredMemberCount;
    if (!clan.memberListPresent || (typeof declared === "number" && declared !== clan.members.length)) {
      throw new CheckFailed("coc_incomplete");
    }
    const leaders = new Map<string, boolean>(
      clan.members.map((member: { tag: string; role?: string }) =>
        [normalizePlayerTag(member.tag), normalizeClanLeadershipRole(member.role) !== null]),
    );
    const links = await this.db.playerLink.findMany({
      where: { playerTag: { in: [...leaders.keys()] }, discordUserId: { not: null } },
      select: { playerTag: true, discordUserId: true },
    });
    return links.map((link) => ({ userId: link.discordUserId!, leads: leaders.get(link.playerTag) === true }));
  }

  /** Purpose: counts for one server, or null when none of its members holds one of the accounts. */
  private async countServer(guildId: string, accounts: LinkedAccount[]): Promise<ServerCounts | null> {
    const userIds = [...new Set(accounts.map((account) => account.userId))];
    const present = new Set<string>();
    for (let start = 0; start < userIds.length; start += DISCORD_MEMBER_BATCH) {
      if (this.deps.isStopping()) throw new Interrupted();
      await this.deps.pause(DISCORD_LOOKUP_PAUSE_MS);
      const members = await this.deps.findMembers(guildId, userIds.slice(start, start + DISCORD_MEMBER_BATCH));
      for (const userId of members) present.add(userId);
    }
    const held = accounts.filter((account) => present.has(account.userId));
    if (!held.length) return null;
    return {
      memberCount: present.size,
      leaderMemberCount: new Set(held.filter((account) => account.leads).map((account) => account.userId)).size,
      accountCount: held.length,
    };
  }

  /** Purpose: replace the findings of the observed servers only. */
  private async saveObservation(
    clanTag: string,
    observedAt: Date,
    covered: string[],
    found: Map<string, ServerCounts>,
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const observed = { clanTag, guildId: { in: covered } };
      await tx.blacklistMemberTieCoverage.deleteMany({ where: observed });
      await tx.blacklistMemberTieCoverage.createMany({
        data: covered.map((guildId) => ({ guildId, clanTag, observedAt })),
      });
      await tx.blacklistMemberTie.deleteMany({
        where: { clanTag, guildId: { in: covered.filter((guildId) => !found.has(guildId)) } },
      });
      for (const [guildId, counts] of found) {
        await tx.blacklistMemberTie.upsert({
          where: { guildId_clanTag: { guildId, clanTag } },
          create: { guildId, clanTag, ...counts, firstFoundAt: observedAt, lastConfirmedAt: observedAt },
          update: { ...counts, lastConfirmedAt: observedAt },
        });
      }
    });
  }

  /** Purpose: update one clan's request budget and last outcome. */
  private async saveCheck(
    clanTag: string,
    data: {
      attemptDay?: string;
      attempts?: number;
      lastAttemptedAt?: Date;
      lastSucceededAt?: Date;
      lastFailedAt?: Date;
      lastFailureCategory?: FailureCategory;
    },
  ): Promise<void> {
    await this.db.blacklistMemberTieCheck.upsert({
      where: { clanTag },
      create: { clanTag, attemptDay: utcDay(this.deps.now()), attempts: 0, lastAttemptedAt: this.deps.now(), ...data },
      update: data,
    });
  }
}

/** Purpose: the UTC day a request budget belongs to. */
function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Purpose: ask Discord for these users only; a server in an outage cannot answer. */
export async function findGuildMemberIds(client: Client, guildId: string, userIds: string[]): Promise<Set<string>> {
  const guild = client.guilds.cache.get(guildId);
  if (!guild || guild.available === false) throw new Error("server unavailable");
  const members = await guild.members.fetch({ user: userIds, time: 15_000 });
  return new Set(members.keys());
}

/** Purpose: start the check loop on an active runtime. The first tick waits one interval, so startup adds nothing. */
export function startBlacklistMemberTieScheduler(
  client: Client,
  coc: Pick<CoCService, "getClan">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isActivePollingMode(env)) return false;
  const checker = new BlacklistMemberTieChecker({
    coc,
    findMembers: (guildId, userIds) => findGuildMemberIds(client, guildId, userIds),
  });
  runtimeLifecycle.setInterval(() => {
    runtimeLifecycle.run(() => checker.runTick()).catch(() => console.error("[blacklist-ties] event=tick_failed"));
  }, BLACKLIST_TIE_TICK_MS);
  return true;
}
