/**
 * The season index: one message (more past Discord's limit) linking every roster of a published month in league
 * order, with signup counts and seed readiness. It is redrawn when publishing and when a roster post is redrawn;
 * nothing polls for changes.
 *
 * It is never sent twice: one writer holds a lease on the draft, message ids are stored, and a send is noted
 * before it happens, so a message whose id was not recorded is found in channel history and adopted.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { escapeMarkdown, type Client } from "discord.js";
import { findOwnMessage, resolvePostingChannel } from "../helper/discordOwnMessages";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import {
  DEFAULT_SEASON_SETTINGS,
  DEFAULT_SEED_TARGET,
  evaluateSeedReadiness,
  leagueKeyFromRosterTitle,
  SEASON_CLAN_TYPES,
  SEASON_LEAGUE_KEYS,
  type SeasonClanType,
  type SeasonSettings,
  type SeedTarget,
} from "./CwlSeasonPlan";
import { resolveRosterCurrentWeightRecords } from "./RosterWeightService";

const LEASE_MS = 2 * 60 * 1000;
const DESCRIPTION_LIMIT = 4096;
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;
const FAILED = "The signup index could not be updated. Publish again.";
const UNREADABLE =
  "Discord could not be checked for the signup index, so nothing was sent. Publish again later, or choose another signup channel under Season settings.";

type IndexRefs = {
  channelId: string;
  /** One message per page, in page order. */
  messageIds: Array<string | null>;
  /** What each message shows, so an unchanged page costs no Discord call. */
  hashes: string[];
  /** A send that was started and not recorded yet. */
  pending: { page: number; at: string } | null;
};

type Draft = Prisma.CwlSeasonDraftGetPayload<{ include: { clans: true } }>;

type Target = {
  client: Client;
  draftId: string;
  /** Where publishing posts; a redraw without it only edits an index that already exists. */
  channelId?: string;
  now: () => Date;
};

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** Purpose: tells one draft's index pages apart in channel history. */
function marker(draftId: string, page: number): string {
  return `CWL season index · ${draftId} · ${page + 1}`;
}

/** Purpose: the month's rosters in league order, normal before lazy, as index lines. */
async function renderBlocks(draft: Draft): Promise<string[]> {
  const rosters = await prisma.roster.findMany({
    where: {
      guildId: draft.guildId,
      rosterType: "CWL",
      rosterCategory: "signup",
      lifecycleState: { not: "ARCHIVED" },
      title: { contains: draft.season },
      // Rosters that were never posted are not public yet.
      postedMessageUrl: { not: null },
    },
    select: {
      id: true,
      clanTag: true,
      title: true,
      postedMessageUrl: true,
      signups: { select: { playerTag: true } },
    },
  });
  const settings = { ...DEFAULT_SEASON_SETTINGS, ...(draft.settings as Partial<SeasonSettings>) };
  const clans = new Map(draft.clans.map((row) => [row.clanTag, row]));
  const rank = (roster: (typeof rosters)[number]) => {
    const league = leagueKeyFromRosterTitle(roster.title);
    const type = clans.get(roster.clanTag ?? "")?.clanType as SeasonClanType | undefined;
    return [
      league ? SEASON_LEAGUE_KEYS.indexOf(league) : SEASON_LEAGUE_KEYS.length,
      type ? SEASON_CLAN_TYPES.indexOf(type) : SEASON_CLAN_TYPES.length,
    ];
  };
  rosters.sort((a, b) => {
    const [first, second] = [rank(a), rank(b)];
    return first[0] - second[0] || first[1] - second[1] || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
  });

  const targetOf = (clanTag: string | null) => {
    const row = clans.get(clanTag ?? "");
    return row?.isNewSeed ? ((row.seedTarget as SeedTarget | null) ?? DEFAULT_SEED_TARGET) : null;
  };
  const seedRosters = rosters.filter((roster) => targetOf(roster.clanTag));
  // Resolved per clan, as the roster boards do, so clan-scoped weights agree with them.
  const seeds = await Promise.all(
    [...new Set(seedRosters.map((roster) => roster.clanTag!))].map(async (clanTag) => {
      const tags = seedRosters
        .filter((roster) => roster.clanTag === clanTag)
        .flatMap((roster) => roster.signups.map((signup) => signup.playerTag));
      const weights =
        tags.length > 0
          ? await resolveRosterCurrentWeightRecords({ playerTags: tags, guildId: draft.guildId, clanTag })
          : new Map<string, { weight: number | null }>();
      return {
        clanTag,
        weight: settings.seedThresholds[targetOf(clanTag)!].weight,
        signups: tags.map((playerTag) => ({ playerTag, weight: weights.get(playerTag)?.weight ?? null })),
      };
    }),
  );
  const readiness = evaluateSeedReadiness({ accountsPerSeed: settings.accountsPerSeed, seeds });

  return rosters.map((roster) => {
    // Square brackets would end the link text early.
    const title = escapeMarkdown(roster.title).replace(/[[\]]/g, "\\$&");
    const name = `[${title}](${roster.postedMessageUrl})`;
    const count = roster.signups.length;
    const lines = [`${name} · ${count} signup${count === 1 ? "" : "s"}`];
    const target = targetOf(roster.clanTag);
    if (target) {
      const threshold = settings.seedThresholds[target];
      const { qualifying, unknown } = readiness.get(roster.clanTag!)!;
      lines.push(
        [
          `└ Seed: ${qualifying}/${settings.accountsPerSeed} at ${threshold.weight.toLocaleString("en-US")}+`,
          threshold.status !== "required" && ` (${threshold.status})`,
          unknown > 0 && ` · ${unknown} unknown weight`,
        ]
          .filter(Boolean)
          .join(""),
      );
    }
    return lines.join("\n");
  });
}

/** Purpose: the index as one embed per message, each within Discord's limit. */
async function renderPages(draft: Draft) {
  const pages: string[] = [];
  for (const block of await renderBlocks(draft)) {
    const last = pages.at(-1);
    if (last !== undefined && last.length + block.length + 2 <= DESCRIPTION_LIMIT) {
      pages[pages.length - 1] = `${last}\n\n${block}`;
    } else pages.push(block.slice(0, DESCRIPTION_LIMIT));
  }
  if (pages.length === 0) pages.push("No rosters.");
  return pages.map((description, page) => {
    const embed = {
      title: `CWL ${draft.season} signups${pages.length > 1 ? ` (${page + 1}/${pages.length})` : ""}`,
      description,
      footer: { text: marker(draft.id, page) },
    };
    return {
      payload: { embeds: [embed], allowedMentions: { parse: [] } },
      hash: createHash("sha256").update(JSON.stringify(embed)).digest("hex").slice(0, 16),
    };
  });
}

/** Purpose: one recorded message, null when Discord says it is gone; anything else throws. */
async function fetchRecorded(channel: any, messageId: string): Promise<any | null> {
  try {
    return await channel.messages.fetch({ message: messageId, force: true });
  } catch (error) {
    if (errorCode(error) === UNKNOWN_MESSAGE) return null;
    throw error;
  }
}

/** Purpose: the message a started send delivered, null when it delivered none. */
function findPending(client: Client, channel: any, draftId: string, pending: NonNullable<IndexRefs["pending"]>) {
  const text = marker(draftId, pending.page);
  return findOwnMessage(client, channel, new Date(pending.at), (message) =>
    (message.embeds ?? []).some((embed: any) => (embed.footer?.text ?? embed.data?.footer?.text) === text),
  );
}

/** Purpose: whether an index that has no recorded message may still move away from the channel it aimed at. */
async function canAbandon(client: Client, draftId: string, refs: IndexRefs): Promise<boolean> {
  try {
    const channel = await client.channels.fetch(refs.channelId);
    if (refs.messageIds.some(Boolean)) return false;
    if (!refs.pending) return true;
    // Unreadable history also lets go: a chosen channel must not stay blocked, and a stray index is harmless.
    const found = await findPending(client, channel, draftId, refs.pending);
    return found === null || found === "UNKNOWN";
  } catch (error) {
    return errorCode(error) === UNKNOWN_CHANNEL;
  }
}

/** Purpose: bring the stored messages up to date; returns why they are not, or null. */
async function drawIndex(target: Target, token: string): Promise<string | null> {
  const { client, draftId } = target;
  const draft = await prisma.cwlSeasonDraft.findUniqueOrThrow({ where: { id: draftId }, include: { clans: true } });
  let refs = draft.indexRefs as IndexRefs | null;
  if (!refs || (target.channelId && target.channelId !== refs.channelId && (await canAbandon(client, draftId, refs)))) {
    if (!target.channelId) return null;
    refs = { channelId: target.channelId, messageIds: [], hashes: [], pending: null };
  }
  const current = refs;
  // Saving renews the lease; a writer that lost it stops instead of overwriting its successor.
  const save = async () => {
    const saved = await prisma.cwlSeasonDraft.updateMany({
      where: { id: draftId, indexLeaseToken: token },
      data: {
        indexRefs: current as unknown as Prisma.InputJsonValue,
        indexLeaseExpiresAt: new Date(target.now().getTime() + LEASE_MS),
      },
    });
    if (saved.count === 0) throw new Error("index lease lost");
  };

  const pages = await renderPages(draft);
  // Publishing checks every message; a redraw only touches pages whose content changed.
  const unchanged = (page: number) =>
    !target.channelId && Boolean(current.messageIds[page]) && current.hashes[page] === pages[page].hash;
  if (!current.pending && current.messageIds.length === pages.length && pages.every((_, page) => unchanged(page))) {
    return null;
  }
  const resolved = await resolvePostingChannel(client, current.channelId);
  if ("problem" in resolved) return `Signup index: ${resolved.problem}`;
  const { channel } = resolved;

  // A send that was never recorded is settled first, so a later one cannot make it forgotten.
  if (current.pending) {
    const found = await findPending(client, channel, draftId, current.pending);
    if (found === "UNKNOWN") return UNREADABLE;
    if (found) current.messageIds[current.pending.page] = found.id;
    current.pending = null;
    await save();
  }
  for (const [page, { payload, hash }] of pages.entries()) {
    if (unchanged(page)) continue;
    const id = current.messageIds[page];
    let message = id ? await fetchRecorded(channel, id) : null;
    if (message) {
      await message.edit(payload);
    } else {
      current.pending = { page, at: target.now().toISOString() };
      current.messageIds[page] = null;
      await save();
      message = await channel.send(payload);
    }
    current.messageIds[page] = message.id;
    current.hashes[page] = hash;
    current.pending = null;
    await save();
  }

  // Pages that are no longer needed.
  for (let page = current.messageIds.length - 1; page >= pages.length; page -= 1) {
    const id = current.messageIds[page];
    if (id) await (await fetchRecorded(channel, id))?.delete();
    current.messageIds.length = page;
    current.hashes.length = page;
    await save();
  }
  return null;
}

/** Purpose: draw while holding the draft's index lease, again if something changed meanwhile. */
async function writeIndex(target: Target): Promise<string | null> {
  const { draftId, now } = target;
  const token = randomUUID();
  const markStale = () => prisma.cwlSeasonDraft.updateMany({ where: { id: draftId }, data: { indexStale: true } });
  for (;;) {
    const taken = await prisma.cwlSeasonDraft.updateMany({
      where: { id: draftId, OR: [{ indexLeaseToken: null }, { indexLeaseExpiresAt: { lte: now() } }] },
      data: { indexLeaseToken: token, indexLeaseExpiresAt: new Date(now().getTime() + LEASE_MS), indexStale: false },
    });
    if (taken.count === 0) {
      // Whoever holds it looks at this flag before finishing.
      await markStale();
      return "The signup index is already being updated. Publish again shortly.";
    }
    let problem: string | null;
    try {
      problem = await drawIndex(target, token);
    } catch (error) {
      console.error(`[cwl-season] stage=index_failed draftId=${draftId} error=${formatError(error)}`);
      problem = FAILED;
    }
    if (problem) await markStale();
    await prisma.cwlSeasonDraft.updateMany({
      where: { id: draftId, indexLeaseToken: token },
      data: { indexLeaseToken: null, indexLeaseExpiresAt: null },
    });
    if (problem) return problem;
    const after = await prisma.cwlSeasonDraft.findUnique({ where: { id: draftId }, select: { indexStale: true } });
    if (!after?.indexStale) return null;
  }
}

/** One writer per draft in this process; the lease covers other processes. */
const running = new Map<string, Promise<unknown>>();
const queued = new Map<string, Promise<string | null>>();

function enqueue(target: Target, onStart?: () => void): Promise<string | null> {
  const work = (running.get(target.draftId) ?? Promise.resolve()).then(() => {
    onStart?.();
    return writeIndex(target);
  });
  running.set(
    target.draftId,
    work.catch(() => undefined),
  );
  return work;
}

/** Purpose: post or update one draft's index; returns why it is not current, or null. */
export function publishSeasonIndex(target: Target): Promise<string | null> {
  return enqueue(target);
}

/** Purpose: redraw an existing index; requests arriving before the redraw starts share it. */
function redraw(client: Client, draftId: string): Promise<string | null> {
  let work = queued.get(draftId);
  if (!work) {
    work = enqueue({ client, draftId, now: () => new Date() }, () => queued.delete(draftId));
    queued.set(draftId, work);
  }
  return work;
}

export type IndexedRoster = { guildId: string | null; title: string; rosterType: string };

/**
 * Purpose: after a roster changed, redraw the index of each month its title names. Never throws and is not
 * awaited by callers, so a roster interaction cannot fail or wait on it.
 */
export async function refreshSeasonIndexForRoster(client: Client, roster: IndexedRoster | string): Promise<void> {
  try {
    const found =
      typeof roster === "string"
        ? await prisma.roster.findUnique({
            where: { id: roster },
            select: { guildId: true, title: true, rosterType: true },
          })
        : roster;
    if (!found?.guildId || found.rosterType !== "CWL") return;
    const seasons = found.title.match(/\b\d{4}-(0[1-9]|1[0-2])\b/g);
    if (!seasons) return;
    const drafts = await prisma.cwlSeasonDraft.findMany({
      where: { guildId: found.guildId, season: { in: seasons } },
      select: { id: true, indexRefs: true },
    });
    for (const draft of drafts) {
      if (draft.indexRefs) await redraw(client, draft.id);
    }
  } catch (error) {
    console.warn(`[cwl-season] stage=index_refresh_failed error=${formatError(error)}`);
  }
}
