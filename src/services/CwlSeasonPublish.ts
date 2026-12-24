/**
 * Publishing a season draft: registry rows, rosters, signup posts, the index and closing earlier rosters.
 *
 * Nothing can be made twice, because every step looks for what it made before:
 * - one publisher per draft holds a lease stored on the draft row;
 * - `Roster.seasonPublishKey` is unique per guild, season and clan;
 * - the channel is stored before posting, so an unrecorded message is found there and adopted;
 * - registry rows and finished clans are marked on the draft and left alone afterwards;
 * - the season index keeps its own lease and message ids (see CwlSeasonIndex).
 */
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { Client } from "discord.js";
import { resolvePostingChannel } from "../helper/discordOwnMessages";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { CwlSeasonError } from "./CwlSeasonEdits";
import { publishSeasonIndex } from "./CwlSeasonIndex";
import { seasonOf, type ClanRoles, type PlannedRoster } from "./CwlSeasonPlan";
import { mayHoldRosterPost, publishRosterSignupMessage, type RosterPublishResult } from "./RosterPostingService";
import { ROSTER_LIFECYCLE_STATE, rosterService } from "./RosterService";

const LEASE_MS = 2 * 60 * 1000;
const OPEN_STATES = [ROSTER_LIFECYCLE_STATE.OPEN, ROSTER_LIFECYCLE_STATE.ACTIVE];

export type PublishProgress = {
  /** The target month's registry reflects this clan's decision. */
  registered?: boolean;
  imported?: boolean;
  channelId?: string;
  /** The roles publishing gave the roster; next season they are not mistaken for hand-set ones. */
  roles?: ClanRoles;
  /** Created and posted; never touched again. */
  done?: boolean;
};

export type PublicationItem = {
  roster: PlannedRoster;
  /** `hand_made` is a roster for this clan and month that the panel did not make. */
  status: "pending" | "published" | "hand_made";
  /** A hand-made roster that already has a signup message. */
  posted: boolean;
};

export type Publication = {
  items: PublicationItem[];
  /** Earlier rosters still open; `keep` is the organiser's choice to leave one open. */
  earlier: Array<{ id: string; title: string; keep: boolean }>;
  /** The earlier rosters that close once every planned roster is out. */
  closing: Array<{ id: string; title: string }>;
  /** Pending rosters that want current members, which can only be imported during their own month. */
  notImported: string[];
  /** Clans whose listing in an already published month still has to be updated. */
  registryChanges: number;
  /** A published season whose index is missing or may be out of date. */
  indexPending: boolean;
  /** Null posts in the channel publishing is confirmed in. */
  channelId: string | null;
  /** Why nothing may be published now. */
  blocker: string | null;
  /** Changes whenever what a confirmation would do changes. */
  fingerprint: string;
};

export type PublishedClan = {
  clanTag: string;
  title: string;
  outcome: "published" | "already" | "hand_made" | "failed";
  detail: string | null;
};

export type PublishResult = {
  season: string;
  clans: PublishedClan[];
  closed: string[];
  /** Why the season index is missing or out of date, or null. */
  indexProblem: string | null;
  /** Every planned roster exists and is posted, and the index is current. */
  complete: boolean;
};

export type PublishProgressUpdate = { finished: number; total: number; title: string; failed: boolean };

export type PublishInput = {
  guildId: string;
  draftId: string;
  userId: string;
  /** Where the confirmation was made; used when no signup channel is configured. */
  channelId: string;
  fingerprint: string;
  client: Client;
  discordDisplayNamesByUserId?: Map<string, string | null>;
  onProgress?: (update: PublishProgressUpdate) => Promise<void> | void;
};

export type DraftRow = Prisma.CwlSeasonDraftGetPayload<{ include: { clans: true } }>;

/** The saved plan publishing works from; reread under the lease. */
export type PublishPlan = {
  draft: DraftRow;
  rosters: PlannedRoster[];
  /** Clans left out of the target month. */
  retired: Set<string>;
  channelId: string | null;
};

export function publishKey(guildId: string, season: string, clanTag: string): string {
  return `${guildId}:${season}:${clanTag}`;
}

export function readProgress(stored: unknown): PublishProgress {
  return (stored ?? {}) as PublishProgress;
}

/** Purpose: the guild's live rosters for one month, however they were made. */
export function loadSeasonRosters(guildId: string, season: string) {
  return prisma.roster.findMany({
    where: {
      guildId,
      rosterType: "CWL",
      rosterCategory: "signup",
      lifecycleState: { not: ROSTER_LIFECYCLE_STATE.ARCHIVED },
      title: { contains: season },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, clanTag: true, title: true, postedMessageId: true, seasonPublishKey: true },
  });
}

/** Purpose: true while some publisher holds the draft. */
export function isPublishing(draft: { publishLeaseExpiresAt: Date | null }, now: Date): boolean {
  return Boolean(draft.publishLeaseExpiresAt && draft.publishLeaseExpiresAt.getTime() > now.getTime());
}

/** Purpose: rosters of earlier months still taking signups. A title naming no month counts by its age. */
async function findClosingRosters(draft: DraftRow) {
  if (draft.state === "PUBLISHED") return [];
  const open = await prisma.roster.findMany({
    where: { guildId: draft.guildId, rosterType: "CWL", lifecycleState: { in: OPEN_STATES } },
    orderBy: [{ title: "asc" }, { id: "asc" }],
    select: { id: true, title: true, createdAt: true },
  });
  return open
    .filter((roster) => {
      const months = roster.title.match(/\b\d{4}-(0[1-9]|1[0-2])\b/g);
      return months ? months.every((month) => month < draft.season) : roster.createdAt < draft.createdAt;
    })
    .map(({ id, title }) => ({ id, title }));
}

/** Purpose: clans only report their current members, so only the current month's rosters may import them. */
function canImport(draft: DraftRow, now: Date): boolean {
  return draft.season === seasonOf(now);
}

/** Purpose: what confirming would do right now. */
export async function describePublication(plan: PublishPlan, now: Date): Promise<Publication> {
  const { draft } = plan;
  const existing = await loadSeasonRosters(draft.guildId, draft.season);
  const items = plan.rosters.map((roster): PublicationItem => {
    const row = draft.clans.find((clan) => clan.clanTag === roster.clanTag);
    const key = publishKey(draft.guildId, draft.season, roster.clanTag);
    if (readProgress(row?.publishProgress).done) return { roster, status: "published", posted: true };
    const own = existing.filter((entry) => entry.clanTag === roster.clanTag);
    if (own.length === 0 || own.some((entry) => entry.seasonPublishKey === key)) {
      return { roster, status: "pending", posted: false };
    }
    return { roster, status: "hand_made", posted: own.some((entry) => Boolean(entry.postedMessageId)) };
  });
  const earlier = (await findClosingRosters(draft)).map((roster) => ({
    ...roster,
    keep: draft.keepOpenRosterIds.includes(roster.id),
  }));
  const closing = earlier.filter((roster) => !roster.keep).map(({ id, title }) => ({ id, title }));
  const unlisted =
    draft.state === "PUBLISHED" ? draft.clans.filter((row) => !readProgress(row.publishProgress).registered) : [];
  const pending = items.filter((item) => item.status === "pending").map((item) => item.roster);

  // An expired lease is a redraw that stopped part way.
  const abandoned = draft.indexLeaseExpiresAt !== null && draft.indexLeaseExpiresAt <= now;
  const indexPending = draft.state === "PUBLISHED" && (!draft.indexRefs || draft.indexStale || abandoned);

  let blocker: string | null = null;
  if (items.length === 0 && unlisted.length === 0 && !indexPending) blocker = "No rosters are planned.";
  else if (pending.some((roster) => roster.closesAt.getTime() <= now.getTime())) {
    blocker = "Signups would already be closed. Change the close day or time under Season settings.";
  }
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        pending,
        closing: closing.map((roster) => roster.id),
        channel: plan.channelId,
        listing: unlisted.map((row) => [row.clanTag, plan.retired.has(row.clanTag)]),
        index: indexPending,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  const notImported = canImport(draft, now)
    ? []
    : pending.filter((roster) => roster.settings.importMembers).map((roster) => roster.title);
  return {
    items,
    earlier,
    closing,
    notImported,
    registryChanges: unlisted.length,
    indexPending,
    channelId: plan.channelId,
    blocker,
    fingerprint,
  };
}

/** Raised for a failure that ends the whole publication rather than one clan. */
class PublishAborted extends Error {}

type Lease = { renew: () => Promise<void>; release: () => Promise<void> };

/** Purpose: hold the draft for one publisher, keeping it alive while a long step runs. */
async function acquireLease(draftId: string, now: () => Date): Promise<Lease> {
  const token = randomUUID();
  const expiry = () => new Date(now().getTime() + LEASE_MS);
  const taken = await prisma.cwlSeasonDraft.updateMany({
    where: { id: draftId, OR: [{ publishLeaseToken: null }, { publishLeaseExpiresAt: { lte: now() } }] },
    data: { publishLeaseToken: token, publishLeaseExpiresAt: expiry() },
  });
  if (taken.count === 0) {
    throw new CwlSeasonError("This season is already being published. Wait for it to finish, then open the preview.");
  }
  const extend = () =>
    prisma.cwlSeasonDraft.updateMany({
      where: { id: draftId, publishLeaseToken: token },
      data: { publishLeaseExpiresAt: expiry() },
    });
  const heartbeat = setInterval(() => {
    extend().catch((error) => console.error(`[cwl-season] stage=lease_renew_failed error=${formatError(error)}`));
  }, LEASE_MS / 4);
  heartbeat.unref?.();
  return {
    renew: async () => {
      if ((await extend()).count === 0) throw new PublishAborted("Another publisher took over this season.");
    },
    release: async () => {
      clearInterval(heartbeat);
      await prisma.cwlSeasonDraft.updateMany({
        where: { id: draftId, publishLeaseToken: token },
        data: { publishLeaseToken: null, publishLeaseExpiresAt: null },
      });
    },
  };
}

/** Purpose: merge one clan's progress; only the lease holder calls this. */
async function saveProgress(
  tx: Prisma.TransactionClient,
  rowId: string,
  change: PublishProgress,
  rosterId?: string,
): Promise<void> {
  const row = await tx.cwlSeasonDraftClan.findUniqueOrThrow({ where: { id: rowId } });
  await tx.cwlSeasonDraftClan.update({
    where: { id: rowId },
    data: { publishProgress: { ...readProgress(row.publishProgress), ...change }, rosterId },
  });
}

/**
 * Purpose: make the target month's registry match the draft, once per clan: carried, new and skipped clans are
 * listed, retired ones are not. Only the listing is touched; mappings and history stay.
 */
async function writeRegistry(draft: DraftRow, retired: Set<string>, now: Date): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const rows = draft.clans.filter((row) => !readProgress(row.publishProgress).registered);
    const listed = rows.filter((row) => !retired.has(row.clanTag));
    await tx.cwlTrackedClan.createMany({
      data: listed.map((row, index) => ({
        season: draft.season,
        tag: row.clanTag,
        name: row.name,
        leagueLabel: row.leagueName,
        createdAt: new Date(now.getTime() + index),
      })),
      skipDuplicates: true,
    });
    await tx.cwlTrackedClan.deleteMany({
      where: { season: draft.season, tag: { in: rows.map((row) => row.clanTag).filter((tag) => retired.has(tag)) } },
    });
    for (const row of rows) await saveProgress(tx, row.id, { registered: true });
  });
}

/** Purpose: a planned roster as roster creation settings. */
function rosterInput(plan: PublishPlan, roster: PlannedRoster, userId: string, now: Date) {
  const rules = roster.settings;
  const lead = rules.visitorSignupLeadMinutes;
  return {
    guildId: plan.draft.guildId,
    rosterType: "CWL",
    rosterCategory: "signup",
    name: roster.title,
    clanTag: roster.clanTag,
    startsAt: roster.opensAt,
    endsAt: roster.closesAt,
    visitorSignupOpensAt: lead ? new Date(roster.closesAt.getTime() - lead * 60_000) : null,
    timezone: rules.timezone,
    displayTimezone: rules.timezone,
    maxMembers: rules.maxMembers,
    maxAccountsPerUser: rules.maxAccountsPerUser,
    minTownhall: rules.minTownhall,
    maxTownhall: rules.maxTownhall,
    minimumWeight: rules.minimumWeight,
    maximumWeight: rules.maximumWeight,
    requiredSignupRoleId: rules.requiredSignupRoleId,
    noRoleSignupLimit: rules.noRoleSignupLimit,
    rosterRoleId: rules.rosterRoleId,
    allowMultiSignup: rules.allowMultiSignup,
    sortBy: rules.sortBy,
    displayColumns: rules.displayColumns,
    importMembers: rules.importMembers && canImport(plan.draft, now),
    lifecycleState: ROSTER_LIFECYCLE_STATE.OPEN,
    createdByDiscordUserId: userId,
    updatedByDiscordUserId: userId,
    seasonPublishKey: publishKey(plan.draft.guildId, plan.draft.season, roster.clanTag),
    // Roster creation would otherwise write the current month's registry.
    cocService: null,
  };
}

/** Purpose: the clan's one roster for this month, created if missing, with its members imported if asked. */
async function ensureRoster(
  plan: PublishPlan,
  roster: PlannedRoster,
  rowId: string,
  userId: string,
  now: Date,
): Promise<string> {
  const seasonPublishKey = publishKey(plan.draft.guildId, plan.draft.season, roster.clanTag);
  const find = () => prisma.roster.findUnique({ where: { seasonPublishKey }, select: { id: true } });
  let found = await find();
  let imported = false;
  if (!found) {
    try {
      found = await rosterService.createRoster(rosterInput(plan, roster, userId, now));
      imported = true;
    } catch (error) {
      // Created already, by a racing publisher or before a failed member import.
      found = await find();
      if (!found) throw error;
    }
  }
  const row = await prisma.cwlSeasonDraftClan.findUniqueOrThrow({ where: { id: rowId } });
  const progress = readProgress(row.publishProgress);
  if (roster.settings.importMembers && !imported && !progress.imported && canImport(plan.draft, now)) {
    await rosterService.importRosterMembers({ rosterId: found.id });
  }
  const roles =
    progress.roles ??
    (await prisma.roster.findUniqueOrThrow({
      where: { id: found.id },
      select: { rosterRoleId: true, requiredSignupRoleId: true },
    }));
  // An import skipped because the month had not started stays owed to a later retry.
  const imports = !roster.settings.importMembers || canImport(plan.draft, now);
  await saveProgress(prisma, rowId, { imported: imports, roles }, found.id);
  return found.id;
}

/**
 * Purpose: make a roster that has no signup message yet ready to post with the planned dates. One that was closed
 * and already has signups is left alone and reported, so it is never posted closed.
 */
async function prepareUnposted(
  plan: PublishPlan,
  roster: PlannedRoster,
  rosterId: string,
  userId: string,
  now: Date,
): Promise<string | null> {
  const stored = await prisma.roster.findUniqueOrThrow({
    where: { id: rosterId },
    select: {
      lifecycleState: true,
      endsAt: true,
      postedMessageId: true,
      _count: { select: { signups: true } },
    },
  });
  if (stored.postedMessageId) return null;
  const open = OPEN_STATES.some((state) => state === stored.lifecycleState);
  if (stored.lifecycleState === ROSTER_LIFECYCLE_STATE.ARCHIVED) {
    return "Its roster was archived before it was posted. Reopen it with /roster edit, then publish again.";
  }
  if (stored._count.signups === 0) {
    const { startsAt, endsAt, visitorSignupOpensAt } = rosterInput(plan, roster, userId, now);
    await prisma.roster.updateMany({
      where: { id: rosterId, postedMessageId: null, signups: { none: {} } },
      data: { startsAt, endsAt, visitorSignupOpensAt, lifecycleState: ROSTER_LIFECYCLE_STATE.OPEN },
    });
    return null;
  }
  if (open && (!stored.endsAt || stored.endsAt.getTime() > now.getTime())) return null;
  return "Its roster closed before it was posted and already has signups. Reopen it with /roster edit, then publish again.";
}

const POST_PROBLEMS: Partial<Record<RosterPublishResult["outcome"], string>> = {
  history_unavailable: "Discord history could not be checked, so nothing was sent. Publish again, or check the channel and use /roster post.",
  failed: "Discord refused the signup message. Publish again.",
};

export type PublishPorts = {
  now: () => Date;
  /** Called after each durable step; a throw stops publication there, as a crash would. */
  afterStep?: (step: "registry" | "created" | "channel" | "posted" | "done" | "index" | "closed") => void;
};

/** Purpose: create and post every missing planned roster and the index, then close earlier ones; safe to repeat. */
export async function publishSeason(
  input: PublishInput,
  ports: PublishPorts,
  loadPlan: () => Promise<PublishPlan>,
): Promise<PublishResult> {
  const step = (name: Parameters<NonNullable<PublishPorts["afterStep"]>>[0]) => {
    try {
      ports.afterStep?.(name);
    } catch (error) {
      throw new PublishAborted(formatError(error));
    }
  };
  const lease = await acquireLease(input.draftId, ports.now);
  try {
    const plan = await loadPlan();
    const { draft } = plan;
    const publication = await describePublication(plan, ports.now());
    const result: PublishResult = {
      season: draft.season,
      clans: [],
      closed: [],
      indexProblem: null,
      complete: false,
    };
    const outcomeOf = (item: PublicationItem, outcome: PublishedClan["outcome"], detail: string | null = null) => ({
      clanTag: item.roster.clanTag,
      title: item.roster.title,
      outcome,
      detail,
    });
    if (input.fingerprint !== publication.fingerprint) {
      const nothingLeft =
        publication.closing.length === 0 &&
        !publication.indexPending &&
        publication.registryChanges === 0 && publication.items.every((item) => item.status === "published");
      if (!nothingLeft) {
        throw new CwlSeasonError("The season changed after this preview. Check the preview and confirm again.");
      }
    }
    if (publication.blocker) throw new CwlSeasonError(publication.blocker);

    const defaultChannelId = plan.channelId ?? input.channelId;
    await prisma.cwlSeasonDraft.update({
      where: { id: draft.id },
      data: {
        state: draft.state === "DRAFT" ? "PUBLISHING" : draft.state,
        publishChannelId: draft.publishChannelId ?? input.channelId,
        updatedByDiscordUserId: input.userId,
      },
    });
    await writeRegistry(draft, plan.retired, ports.now());
    step("registry");

    const total = publication.items.filter((item) => item.status === "pending").length;
    let finished = 0;
    for (const item of publication.items) {
      if (item.status === "published") {
        result.clans.push(outcomeOf(item, "already"));
        continue;
      }
      if (item.status === "hand_made") {
        const detail = item.posted
          ? "A roster made by hand already exists; none was added."
          : "A roster made by hand exists but is not posted. Post it with /roster post, then publish again.";
        result.clans.push(outcomeOf(item, "hand_made", detail));
        continue;
      }
      await lease.renew();
      let problem: string | null;
      try {
        problem = await publishRoster(input, plan, item.roster, defaultChannelId, lease, step, ports.now());
      } catch (error) {
        if (error instanceof PublishAborted) throw error;
        console.error(`[cwl-season] stage=publish_failed tag=${item.roster.clanTag} error=${formatError(error)}`);
        problem = "Something went wrong. Publish again.";
      }
      const skippedImport = publication.notImported.includes(item.roster.title)
        ? `Current members were not imported: that is only possible during ${draft.season}.`
        : null;
      result.clans.push(outcomeOf(item, problem ? "failed" : "published", problem ?? skippedImport));
      finished += 1;
      await Promise.resolve(
        input.onProgress?.({ finished, total, title: item.roster.title, failed: Boolean(problem) }),
      ).catch((error) => console.warn(`[cwl-season] stage=progress_failed error=${formatError(error)}`));
    }

    result.complete = result.clans.every(
      (clan, index) => clan.outcome === "published" || clan.outcome === "already" || publication.items[index].posted,
    );
    // A season that already has an index keeps it current even when some clan still failed.
    if (result.complete || draft.indexRefs) {
      await lease.renew();
      result.indexProblem = await publishSeasonIndex({
        client: input.client,
        draftId: draft.id,
        channelId: defaultChannelId,
        now: ports.now,
      });
      if (result.indexProblem) result.complete = false;
      else step("index");
    }
    if (result.complete && draft.state !== "PUBLISHED") {
      // Everything a new season needs must be out before anything earlier closes.
      await lease.renew();
      result.closed = await closeRosters(input, publication.closing);
      step("closed");
      await prisma.cwlSeasonDraft.update({ where: { id: draft.id }, data: { state: "PUBLISHED" } });
    }
    return result;
  } finally {
    await lease.release();
  }
}

/** Purpose: one clan's roster and signup message; returns why it is not out, or null. */
async function publishRoster(
  input: PublishInput,
  plan: PublishPlan,
  roster: PlannedRoster,
  defaultChannelId: string,
  lease: Lease,
  step: (name: "created" | "channel" | "posted" | "done") => void,
  now: Date,
): Promise<string | null> {
  const row = plan.draft.clans.find((entry) => entry.clanTag === roster.clanTag)!;
  const rosterId = await ensureRoster(plan, roster, row.id, input.userId, now);
  step("created");
  const unready = await prepareUnposted(plan, roster, rosterId, input.userId, now);
  if (unready) return unready;

  // A message may already exist where an earlier attempt aimed; that channel is kept while it may hold one.
  const aimed = readProgress(row.publishProgress).channelId;
  const keepAim =
    aimed && aimed !== defaultChannelId && (await mayHoldRosterPost(input.client, aimed, rosterId));
  const channelId = keepAim ? aimed : defaultChannelId;
  const resolved = await resolvePostingChannel(input.client, channelId);
  if ("problem" in resolved) return resolved.problem;
  await saveProgress(prisma, row.id, { channelId });
  step("channel");

  await lease.renew();
  const posted = await publishRosterSignupMessage({
    client: input.client,
    rosterId,
    channel: resolved.channel,
    postedByDiscordUserId: input.userId,
    discordDisplayNamesByUserId: input.discordDisplayNamesByUserId,
  });
  if (!["posted", "adopted", "already_posted"].includes(posted.outcome)) {
    return POST_PROBLEMS[posted.outcome] ?? `The signup message was not posted (${posted.outcome}).`;
  }
  step("posted");
  await saveProgress(prisma, row.id, { done: true });
  step("done");
  return null;
}

/** Purpose: close the listed rosters that are still open and redraw their posts; nothing is removed. */
async function closeRosters(input: PublishInput, closing: Publication["closing"]): Promise<string[]> {
  const closed: string[] = [];
  for (const roster of closing) {
    const update = await prisma.roster.updateMany({
      where: { id: roster.id, lifecycleState: { in: OPEN_STATES } },
      data: { lifecycleState: ROSTER_LIFECYCLE_STATE.CLOSED, updatedByDiscordUserId: input.userId },
    });
    if (update.count === 0) continue;
    closed.push(roster.title);
    await rosterService
      .refreshPostedRoster({ rosterId: roster.id, client: input.client })
      .catch((error) =>
        console.warn(`[cwl-season] stage=close_refresh_failed rosterId=${roster.id} error=${formatError(error)}`),
      );
  }
  return closed;
}
