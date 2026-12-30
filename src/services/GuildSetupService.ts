import { Prisma } from "@prisma/client";
import { formatError } from "../helper/formatError";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { prisma } from "../prisma";
import { isPublicGuild, joinedGuildIds } from "./GuildCollectionAccess";
import { guildClanService, type GuildClanSummary } from "./GuildClanService";
import { platformGuildAccess } from "./PlatformGuildAccess";

/** Most distinct active clans that public servers (not `GUILD_ID`, not pilot) may have collected together. */
export const PUBLIC_ACTIVE_CLAN_LIMIT = 100;

/** `ann` belongs to the whole server; the others can also be turned off for one clan. `points` is FWA only. */
export const GUILD_FEATURES = ["reports", "cwl", "raids", "ann", "points"] as const;
export type GuildFeature = (typeof GUILD_FEATURES)[number];
export const CLAN_FEATURES: readonly GuildFeature[] = ["reports", "cwl", "raids", "points"];

export const SETUP_STEPS = ["clans", "features", "channels", "review"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export type SetupStatus = "off" | "waitlisted" | "on";
export type TurnOnResult = "on" | "already_on" | "waitlisted" | "invalid_guild";

export type GuildSetupClan = GuildClanSummary & { features: GuildFeature[] };
export type GuildSetupState = {
  guildId: string;
  status: SetupStatus;
  step: SetupStep | null;
  activatedAt: Date | null;
  waitlistedAt: Date | null;
  /** False while the features are still the defaults from the clan types. */
  customized: boolean;
  /** The server's features, chosen or default. `points` appears only with an FWA clan. */
  features: GuildFeature[];
  clans: GuildSetupClan[];
  leaderRoleId: string | null;
  welcome: { channelId: string; messageId: string } | null;
  introPostedAt: Date | null;
};

/** What command handlers need; cached briefly. */
export type GuildAccessSnapshot = {
  turnedOn: boolean;
  /** Setup is finished, whether the server is on or on the waiting list. */
  setupDone: boolean;
  features: ReadonlySet<GuildFeature>;
  clanFeatures: ReadonlyMap<string, ReadonlySet<GuildFeature>>;
  leaderRoleId: string | null;
};

type Db = Prisma.TransactionClient;
const GUILD_ID = /^[1-9]\d{16,19}$/;
const ACCESS_TTL_MS = 30_000;

const isPrimary = (guildId: string) => guildId === String(process.env.GUILD_ID ?? "").trim();

/**
 * Turn the clans the migration marked as listed before setup existed into turned-on servers. One statement, so it is
 * safe to run repeatedly and concurrently; it must run before such a clan can be removed.
 */
async function adoptEarlierServers(db: Db): Promise<void> {
  await db.$executeRaw`
    WITH adopted AS (UPDATE "GuildClan" SET "preSetup" = false WHERE "preSetup" RETURNING "guildId", "createdAt")
    INSERT INTO "GuildSetup" ("guildId", "activatedAt", "updatedAt")
    SELECT "guildId", min("createdAt"), (now() AT TIME ZONE 'UTC') FROM adopted GROUP BY "guildId"
    ON CONFLICT ("guildId") DO UPDATE SET
      "activatedAt" = COALESCE("GuildSetup"."activatedAt", EXCLUDED."activatedAt"),
      "waitlistedAt" = NULL, "updatedAt" = EXCLUDED."updatedAt"`;
}

/** Every turn-on and clan add takes this first, so the shared limit holds across servers and processes. */
async function lockCapacity(tx: Db): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('guild-setup:clan-capacity'))`;
}

/** Whether a server's clans are being collected, or would be if it waits. Unknown counts as yes. */
function presenceFilter(): (guildId: string) => boolean {
  const joined = joinedGuildIds();
  const policy = platformGuildAccess.guildFilter().guildId;
  const denied = new Set(policy && "notIn" in policy ? policy.notIn : []);
  return (guildId) => (!joined || joined.has(guildId)) && !denied.has(guildId);
}

/** Distinct clans that turned-on public servers have collected now. */
async function activePublicClanTags(tx: Db, except?: string): Promise<Set<string>> {
  const present = presenceFilter();
  const rows = await tx.guildSetup.findMany({ where: { activatedAt: { not: null } }, select: { guildId: true } });
  const guildIds = rows.map((row) => row.guildId).filter((guildId) => guildId !== except && isPublicGuild(guildId) && present(guildId));
  const clans = await tx.guildClan.findMany({ where: { guildId: { in: guildIds } }, select: { clanTag: true } });
  return new Set(clans.map((clan) => clan.clanTag));
}

async function clanTagsOf(tx: Db, guildId: string): Promise<string[]> {
  return (await tx.guildClan.findMany({ where: { guildId }, select: { clanTag: true } })).map((clan) => clan.clanTag);
}

async function activate(tx: Db, guildId: string): Promise<void> {
  await tx.guildSetup.update({ where: { guildId }, data: { activatedAt: new Date(), waitlistedAt: null, step: null } });
}

/** Turn on waiting servers oldest first, stopping at the first that does not fit so none is passed over. */
async function promote(tx: Db): Promise<string[]> {
  const present = presenceFilter();
  const waiting = await tx.guildSetup.findMany({
    where: { activatedAt: null, waitlistedAt: { not: null } },
    orderBy: [{ waitlistedAt: "asc" }, { guildId: "asc" }],
    select: { guildId: true },
  });
  if (!waiting.length) return [];
  const active = await activePublicClanTags(tx);
  const promoted: string[] = [];
  for (const { guildId } of waiting) {
    if (!present(guildId)) continue;
    if (isPublicGuild(guildId)) {
      const added = (await clanTagsOf(tx, guildId)).filter((tag) => !active.has(tag));
      if (added.length && active.size + added.length > PUBLIC_ACTIVE_CLAN_LIMIT) break;
      added.forEach((tag) => active.add(tag));
    }
    await activate(tx, guildId);
    promoted.push(guildId);
  }
  return promoted;
}

/**
 * For `GuildClanService.add`, inside its transaction and before it writes: take the capacity lock and say whether
 * this server may start having one more clan collected.
 */
export async function reserveClanCapacity(tx: Db, guildId: string, clanTag: string): Promise<boolean> {
  await lockCapacity(tx);
  await adoptEarlierServers(tx);
  if (!isPublicGuild(guildId)) return true;
  const setup = await tx.guildSetup.findUnique({ where: { guildId }, select: { activatedAt: true } });
  if (!setup?.activatedAt) return true;
  const active = await activePublicClanTags(tx);
  return active.has(clanTag) || active.size < PUBLIC_ACTIVE_CLAN_LIMIT;
}

/** For `GuildClanService.remove`, before it deletes: keep an earlier server turned on even with no clan left. */
export async function keepEarlierServersTurnedOn(): Promise<void> {
  await adoptEarlierServers(prisma);
}

const transaction = <T>(work: (tx: Db) => Promise<T>) => prisma.$transaction(work, { maxWait: 10_000, timeout: 20_000 });

const storedChoices = (value: unknown): Partial<Record<GuildFeature, boolean>> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Partial<Record<GuildFeature, boolean>>) : {};

/**
 * Sole owner of `GuildSetup`: one server's setup progress and choices, whether it is turned on, and the waiting list.
 * Clans themselves stay with `GuildClanService`. `GUILD_ID` needs no setup: it is always on, with every feature.
 */
export class GuildSetupService {
  private readonly cache = new Map<string, { expires: number; value: Promise<GuildAccessSnapshot> }>();

  /** Drop cached answers for one server, or all. */
  forget(guildId?: string): void {
    if (guildId) this.cache.delete(guildId);
    else this.cache.clear();
  }

  async read(guildId: string): Promise<GuildSetupState> {
    await adoptEarlierServers(prisma);
    const [row, listed, overrides] = await Promise.all([
      prisma.guildSetup.findUnique({ where: { guildId } }),
      guildClanService.list(guildId),
      prisma.guildClan.findMany({ where: { guildId }, select: { clanTag: true, disabledFeatures: true } }),
    ]);
    const choices = storedChoices(row?.features);
    const hasFwa = listed.some((clan) => clan.type === "FWA");
    const features = GUILD_FEATURES.filter((feature) => (feature !== "points" || hasFwa) && choices[feature] !== false);
    const disabled = new Map(overrides.map((clan) => [clan.clanTag, clan.disabledFeatures]));
    const step = SETUP_STEPS.find((candidate) => candidate === row?.step) ?? null;
    return {
      guildId,
      status: isPrimary(guildId) || row?.activatedAt ? "on" : row?.waitlistedAt ? "waitlisted" : "off",
      step,
      activatedAt: row?.activatedAt ?? null,
      waitlistedAt: row?.waitlistedAt ?? null,
      customized: row?.features != null,
      features,
      clans: listed.map((clan) => {
        const off = disabled.get(clan.clanTag);
        return {
          ...clan,
          features: features.filter(
            (feature) =>
              CLAN_FEATURES.includes(feature) &&
              (feature !== "points" || clan.type === "FWA") &&
              !(Array.isArray(off) && off.includes(feature)),
          ),
        };
      }),
      leaderRoleId: row?.leaderRoleId ?? null,
      welcome: row?.welcomeChannelId && row.welcomeMessageId
        ? { channelId: row.welcomeChannelId, messageId: row.welcomeMessageId }
        : null,
      introPostedAt: row?.introPostedAt ?? null,
    };
  }

  private async write(guildId: string, data: Omit<Prisma.GuildSetupUncheckedCreateInput, "guildId">): Promise<void> {
    if (!GUILD_ID.test(guildId)) throw new RangeError("Invalid server id");
    await prisma.guildSetup.upsert({ where: { guildId }, create: { guildId, ...data }, update: data });
    this.forget(guildId);
  }

  /** Where the administrator stopped, so anyone with access can carry on. */
  async saveStep(guildId: string, step: SetupStep | null): Promise<void> {
    await this.write(guildId, { step });
  }

  /** The server's chosen features; null returns to the defaults from the clan types. */
  async saveFeatures(guildId: string, features: readonly GuildFeature[] | null): Promise<void> {
    if (!features) return this.write(guildId, { features: Prisma.DbNull });
    const [row, listed] = await Promise.all([
      prisma.guildSetup.findUnique({ where: { guildId }, select: { features: true } }),
      guildClanService.list(guildId),
    ]);
    const choices = { ...storedChoices(row?.features) };
    const hasFwa = listed.some((clan) => clan.type === "FWA");
    // A choice not on offer (points without an FWA clan) keeps its default for when it appears.
    for (const feature of GUILD_FEATURES) {
      if (feature !== "points" || hasFwa) choices[feature] = features.includes(feature);
    }
    await this.write(guildId, { features: choices });
  }

  /**
   * The features one clan keeps out of those `offered` to it; the other offered ones are turned off for it. A feature
   * not offered keeps the choice already stored.
   */
  async saveClanFeatures(
    guildId: string,
    clanTag: string,
    features: readonly GuildFeature[],
    offered: readonly GuildFeature[] = CLAN_FEATURES,
  ): Promise<"saved" | "not_found"> {
    const tag = normalizeClashTagWithHash(clanTag);
    if (!tag) return "not_found";
    const stored = (
      await prisma.guildClan.findFirst({ where: { guildId, clanTag: tag }, select: { disabledFeatures: true } })
    )?.disabledFeatures;
    const off = CLAN_FEATURES.filter((feature) =>
      offered.includes(feature) ? !features.includes(feature) : Array.isArray(stored) && stored.includes(feature),
    );
    const { count } = await prisma.guildClan.updateMany({
      where: { guildId, clanTag: tag },
      data: { disabledFeatures: off.length ? off : Prisma.DbNull },
    });
    this.forget(guildId);
    return count ? "saved" : "not_found";
  }

  /** The optional role that may view clan reports and manage rosters; null clears it. */
  async saveLeaderRole(guildId: string, roleId: string | null): Promise<void> {
    // The server's own id is @everyone, which would hand the role's access to all members.
    if (roleId !== null && (!GUILD_ID.test(roleId) || roleId === guildId)) throw new RangeError("Invalid leader role");
    await this.write(guildId, { leaderRoleId: roleId });
  }

  /** Remember the one welcome message. False when one is already recorded, which is left as it is. */
  async recordWelcome(guildId: string, message: { channelId: string; messageId: string }): Promise<boolean> {
    if (!GUILD_ID.test(guildId)) return false;
    await prisma.guildSetup.createMany({ data: [{ guildId }], skipDuplicates: true });
    const { count } = await prisma.guildSetup.updateMany({
      where: { guildId, welcomeMessageId: null },
      data: { welcomeChannelId: message.channelId, welcomeMessageId: message.messageId },
    });
    return count > 0;
  }

  async recordIntroPosted(guildId: string, at = new Date()): Promise<void> {
    await this.write(guildId, { introPostedAt: at });
  }

  /**
   * Start collection for a server. Idempotent and safe under concurrent calls. A public server whose clans do not fit
   * under the shared limit, or that would pass an earlier waiting server, joins the waiting list instead.
   */
  async turnOn(guildId: string): Promise<TurnOnResult> {
    if (!GUILD_ID.test(guildId)) return "invalid_guild";
    if (isPrimary(guildId)) return "already_on";
    const result = await transaction(async (tx): Promise<TurnOnResult> => {
      await lockCapacity(tx);
      await adoptEarlierServers(tx);
      const row = await tx.guildSetup.upsert({ where: { guildId }, create: { guildId }, update: {} });
      if (row.activatedAt) return "already_on";
      if (isPublicGuild(guildId)) {
        const active = await activePublicClanTags(tx);
        // A server that adds nothing to collect never needs to wait.
        if ((await clanTagsOf(tx, guildId)).some((tag) => !active.has(tag))) {
          if (!row.waitlistedAt) {
            await tx.guildSetup.update({ where: { guildId }, data: { waitlistedAt: new Date(), step: null } });
          }
          return (await promote(tx)).includes(guildId) ? "on" : "waitlisted";
        }
      }
      await activate(tx, guildId);
      return "on";
    });
    this.forget();
    return result;
  }

  /** Turn on whoever now fits, oldest first. Does nothing while the joined servers are unknown. */
  async promoteWaitlisted(): Promise<string[]> {
    if (!joinedGuildIds()) return [];
    const promoted = await transaction(async (tx) => {
      await lockCapacity(tx);
      await adoptEarlierServers(tx);
      return promote(tx);
    });
    promoted.forEach((guildId) => this.forget(guildId));
    return promoted;
  }

  /**
   * For a server Dusk was added to again. While it was away its clans did not count, so a turned-on public server is
   * checked against the shared limit again, and joins the back of the waiting list when it no longer fits.
   */
  async recheckCapacity(guildId: string): Promise<SetupStatus> {
    const result = await transaction(async (tx): Promise<SetupStatus> => {
      await lockCapacity(tx);
      await adoptEarlierServers(tx);
      const row = await tx.guildSetup.findUnique({ where: { guildId } });
      if (isPrimary(guildId)) return "on";
      if (!row?.activatedAt) return row?.waitlistedAt ? "waitlisted" : "off";
      if (!isPublicGuild(guildId)) return "on";
      const active = await activePublicClanTags(tx, guildId);
      const added = (await clanTagsOf(tx, guildId)).filter((tag) => !active.has(tag));
      if (!added.length || active.size + added.length <= PUBLIC_ACTIVE_CLAN_LIMIT) return "on";
      await tx.guildSetup.update({ where: { guildId }, data: { activatedAt: null, waitlistedAt: new Date(), step: null } });
      return "waitlisted";
    });
    this.forget(guildId);
    return result;
  }

  /** Every turned-on server, read fresh. For `collectionGuildIds`, which adds the membership and platform checks. */
  async turnedOnGuildIds(): Promise<Set<string>> {
    await adoptEarlierServers(prisma);
    const rows = await prisma.guildSetup.findMany({ where: { activatedAt: { not: null } }, select: { guildId: true } });
    return new Set(rows.map((row) => row.guildId));
  }

  /**
   * Cached answer for command handlers and autocomplete, at most 30 seconds old. Writes in this process drop it.
   * An unreadable state reads as off and is not cached. Not for `GUILD_ID`: use `isTurnedOn` and `isFeatureOn`.
   */
  access(guildId: string): Promise<GuildAccessSnapshot> {
    const cached = this.cache.get(guildId);
    if (cached && cached.expires > Date.now()) return cached.value;
    const value = this.read(guildId).then(
      (state): GuildAccessSnapshot => ({
        turnedOn: state.status === "on",
        setupDone: state.status !== "off",
        features: new Set(state.features),
        clanFeatures: new Map(state.clans.map((clan) => [clan.clanTag, new Set(clan.features)])),
        leaderRoleId: state.leaderRoleId,
      }),
      (error): GuildAccessSnapshot => {
        console.warn(`[guild-setup] event=access_unreadable guild=${guildId} error=${formatError(error)}`);
        this.forget(guildId);
        return { turnedOn: false, setupDone: false, features: new Set(), clanFeatures: new Map(), leaderRoleId: null };
      },
    );
    this.cache.set(guildId, { expires: Date.now() + ACCESS_TTL_MS, value });
    return value;
  }

  async isTurnedOn(guildId: string): Promise<boolean> {
    return isPrimary(guildId) || (await this.access(guildId)).turnedOn;
  }

  /** Turned on and the feature chosen; with `clanTag`, also a listed clan that keeps it. */
  async isFeatureOn(guildId: string, feature: GuildFeature, clanTag?: string): Promise<boolean> {
    if (isPrimary(guildId)) return true;
    const access = await this.access(guildId);
    if (!access.turnedOn) return false;
    if (clanTag === undefined) return access.features.has(feature);
    const clan = access.clanFeatures.get(normalizeClashTagWithHash(clanTag) ?? "");
    // `ann` is not a per-clan feature.
    return CLAN_FEATURES.includes(feature) ? !!clan?.has(feature) : access.features.has(feature);
  }
}

export const guildSetupService = new GuildSetupService();
