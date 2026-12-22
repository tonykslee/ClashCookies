import { createHash, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import type { BaseContestEntry, BaseContestEvent } from "@prisma/client";
import { escapeMarkdown } from "discord.js";
import {
  BASE_CONTEST_CLAIM_TTL_MS,
  BaseContestError,
  BaseContestGateway,
  BaseContestService,
  findUnresolvedEntries,
  lockContestEvent,
} from "./BaseContestService";
import { votingPhase } from "./BaseContestVotingService";
import { rankContestEntries, RankedEntry } from "./BaseContestRanking";

export const BASE_CONTEST_DEFAULT_RESULT_PLACES = 3;
export const BASE_CONTEST_MAX_RESULT_PLACES = 10;
/** One export page stays within a Discord upload: at most this many files and, unless one file is larger, bytes. */
export const EXPORT_PAGE_FILES = 9;
export const EXPORT_PAGE_BYTES = 8 * 1024 * 1024;

/** The message was definitely not delivered, so the attempt can be discarded and tried again. */
export class ResultsNotSentError extends Error {}

export interface BaseContestResultsGateway {
  /** A missing-capability reason, or null when the bot can post and later re-read results in this channel. */
  checkResultsChannel(guildId: string, channelId: string): Promise<string | null>;
  /** Throws ResultsNotSentError when Discord refused the message; any other error means delivery is unknown. */
  sendResults(input: { channelId: string; content: string; nonce: string }): Promise<{ messageId: string }>;
  /**
   * Finds a bot message with exactly this content sent since the given time. It must throw, never return null,
   * when it could not search completely. Null means definitely none (including a deleted channel).
   */
  findResults(input: { channelId: string; content: string; since: Date }): Promise<{ messageId: string } | null>;
  deleteResults(input: { channelId: string; messageId: string }): Promise<void>;
  /** The current bytes of an entry's forum screenshot, or null when the post or attachment no longer exists. */
  readScreenshot(input: { threadId: string; starterMessageId: string }): Promise<Buffer | null>;
}

export type ResultsPreview =
  | { state: "published"; event: BaseContestEvent }
  | { state: "ties"; event: BaseContestEvent; ties: Array<{ votes: number; sequences: number[] }> }
  | {
    state: "ready" | "pending";
    event: BaseContestEvent;
    content: string;
    digest: string;
    /** Entries whose forum post lags the accepted content; titles in the results come from the accepted content. */
    unsynced: number[];
  };

export type ExportedEntry = {
  sequence: number;
  ownerDiscordUserId: string;
  title: string;
  townHall: number;
  layoutLink: string;
  threadId: string | null;
  expectedSha256: string;
  /** `changed`: the file differs from the accepted upload; `unavailable`: the post or attachment is gone. */
  screenshot: "ok" | "changed" | "unavailable";
  filename: string | null;
};

export type ContestExport = {
  event: BaseContestEvent;
  page: number;
  pages: number;
  totalEntries: number;
  entries: ExportedEntry[];
  files: Array<{ name: string; data: Buffer }>;
};

export type BaseContestResultsServiceOptions = {
  prisma: PrismaClient;
  gateway: BaseContestResultsGateway;
  now?: () => Date;
  claimTtlMs?: number;
};

type ResultEntry = Pick<
  BaseContestEntry,
  "id" | "sequence" | "title" | "townHall" | "threadId" | "ownerDiscordUserId" | "tiebreakOrder" | "version" | "syncedVersion"
> & { votes: number };

const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 20);
const resultsDigest = (channelId: string, content: string): string => shortHash(`${channelId}\n${content}`);

/** Purpose: the exact public message; it must fit one Discord message with the longest titles and most places. */
export function renderPublicResults(
  event: Pick<BaseContestEvent, "name">,
  winners: ReadonlyArray<RankedEntry<ResultEntry>>,
): string {
  return [
    `🏆 **${escapeMarkdown(event.name)}** · final results`,
    "",
    ...winners.map((entry) => {
      const chars = [...entry.title];
      const title = chars.length > 40 ? `${chars.slice(0, 39).join("")}…` : entry.title;
      const link = entry.threadId ? ` · <#${entry.threadId}>` : "";
      return `**${entry.rank}.** ${escapeMarkdown(title)} (#${entry.sequence}, TH${entry.townHall}) by <@${entry.ownerDiscordUserId}> · ${entry.votes} ${entry.votes === 1 ? "vote" : "votes"}${link}`;
    }),
  ].join("\n");
}

/** Purpose: group export pages by file count and stored size, identically on every call. */
function exportPages<T extends { imageBytes: number }>(entries: T[]): T[][] {
  const pages: T[][] = [];
  let bytes = 0;
  for (const entry of entries) {
    const page = pages.at(-1);
    if (!page || page.length >= EXPORT_PAGE_FILES || bytes + entry.imageBytes > EXPORT_PAGE_BYTES) {
      pages.push([entry]);
      bytes = entry.imageBytes;
    } else {
      page.push(entry);
      bytes += entry.imageBytes;
    }
  }
  return pages;
}

/**
 * Purpose: own the organizer's finish of a contest: manual tie order, the preview, the single public results message
 * and the screenshot export. It awards nothing.
 */
export class BaseContestResultsService {
  private readonly prisma: PrismaClient;
  private readonly gateway: BaseContestResultsGateway;
  private readonly now: () => Date;
  private readonly claimTtlMs: number;
  private readonly contests: BaseContestService;

  constructor(options: BaseContestResultsServiceOptions) {
    this.prisma = options.prisma;
    this.gateway = options.gateway;
    this.now = options.now ?? (() => new Date());
    this.claimTtlMs = options.claimTtlMs ?? BASE_CONTEST_CLAIM_TTL_MS;
    // Only event resolution is borrowed; it never touches the forum gateway.
    this.contests = new BaseContestService({ prisma: options.prisma, gateway: {} as BaseContestGateway, now: this.now });
  }

  /** Purpose: without a name, prefer the single contest that has finished voting and is not yet published. */
  async resolveResultsEvent(guildId: string, name?: string | null): Promise<BaseContestEvent> {
    return this.contests.resolveEvent(
      guildId,
      name,
      (event, nowMs) => votingPhase(event, nowMs) === "closed" && !event.resultsPublishedAt,
    );
  }

  /** Purpose: record the organizer's order, best first, for one complete group of equally voted entries. */
  async setTiebreak(input: { guildId: string; contestName?: string | null; sequences: readonly number[] }): Promise<{
    event: BaseContestEvent;
    places: Array<{ sequence: number; rank: number }>;
  }> {
    const event = await this.resolveResultsEvent(input.guildId, input.contestName);
    return this.prisma.$transaction(async (tx) => {
      const locked = await this.lockClosed(tx, input.guildId, event.id);
      if (locked.resultsContent) {
        throw new BaseContestError("RESULTS_LOCKED", "Results are published or being published; the order is final.");
      }
      const entries = await this.readEntries(tx, locked.id);
      const chosen = input.sequences.map((sequence) => entries.find((entry) => entry.sequence === sequence));
      const votes = chosen[0]?.votes;
      const group = entries.filter((entry) => entry.votes === votes);
      if (
        group.length < 2
        || chosen.length !== group.length
        || new Set(input.sequences).size !== group.length
        || chosen.some((entry) => !entry || entry.votes !== votes)
      ) {
        throw new BaseContestError(
          "INVALID_TIEBREAK",
          "List every entry of one tie, best first, and nothing else. `/base-contest results` shows the ties.",
        );
      }
      for (const [index, entry] of chosen.entries()) {
        await tx.baseContestEntry.update({ where: { id: entry!.id }, data: { tiebreakOrder: index + 1 } });
      }
      const rank = 1 + entries.filter((entry) => entry.votes > votes!).length;
      return { event: locked, places: input.sequences.map((sequence, index) => ({ sequence, rank: rank + index })) };
    });
  }

  /** Purpose: show exactly what would be posted and where; optionally store the results channel and place count. */
  async preview(input: {
    guildId: string;
    contestName?: string | null;
    eventId?: string;
    channelId?: string | null;
    places?: number | null;
  }): Promise<ResultsPreview> {
    const channelId = input.channelId ?? null;
    const places = input.places ?? null;
    if (places !== null && (!Number.isInteger(places) || places < 1 || places > BASE_CONTEST_MAX_RESULT_PLACES)) {
      throw new BaseContestError("INVALID_LIMIT", `Places must be a whole number from 1 to ${BASE_CONTEST_MAX_RESULT_PLACES}.`);
    }
    if (channelId) {
      const problem = await this.gateway.checkResultsChannel(input.guildId, channelId);
      if (problem) throw new BaseContestError("RESULTS_CHANNEL", problem);
    }
    const eventId = input.eventId ?? (await this.resolveResultsEvent(input.guildId, input.contestName)).id;
    return this.prisma.$transaction(async (tx) => {
      let event = await this.lockClosed(tx, input.guildId, eventId);
      const changes = (channelId !== null && channelId !== event.resultsChannelId)
        || (places !== null && places !== event.resultsPlaces);
      if (event.resultsContent && changes) {
        throw new BaseContestError("RESULTS_LOCKED", "Results are published or being published; they can no longer change.");
      }
      if (event.resultsPublishedAt) return { state: "published" as const, event };
      if (changes) {
        event = await tx.baseContestEvent.update({
          where: { id: event.id },
          data: {
            ...(channelId !== null ? { resultsChannelId: channelId } : {}),
            ...(places !== null ? { resultsPlaces: places } : {}),
          },
        });
      }
      return this.describe(tx, event);
    });
  }

  /**
   * Purpose: post the previewed message once. The content is committed before sending, an unconfirmed send is looked
   * for in the channel before anything is sent again, and a published contest is never posted a second time.
   */
  async publish(input: { guildId: string; eventId: string; digest: string; actorUserId: string }): Promise<{
    event: BaseContestEvent;
    outcome: "published" | "already-published";
  }> {
    const token = randomUUID();
    const claim = await this.prisma.$transaction(async (tx) => {
      const event = await this.lockClosed(tx, input.guildId, input.eventId);
      if (event.resultsPublishedAt) return { event, done: true as const };
      const preview = await this.describe(tx, event);
      if ((preview.state !== "ready" && preview.state !== "pending") || preview.digest !== input.digest) {
        throw new BaseContestError("RESULTS_CHANGED", "The results changed since that preview. Run the preview again.");
      }
      const resumed = preview.state === "pending";
      if (resumed && event.resultsClaimToken && event.resultsClaimedAt!.getTime() >= this.now().getTime() - this.claimTtlMs) {
        throw new BaseContestError("RESULTS_PENDING", "The results are being posted. Try again in two minutes.");
      }
      const claimed = await tx.baseContestEvent.update({
        where: { id: event.id },
        data: {
          resultsContent: preview.content,
          resultsClaimToken: token,
          resultsClaimedAt: this.now(),
          resultsAttemptedAt: event.resultsAttemptedAt ?? this.now(),
          resultsPublishedByDiscordUserId: input.actorUserId,
        },
      });
      return { event: claimed, done: false as const, resumed };
    });
    if (claim.done) return { event: claim.event, outcome: "already-published" };

    const { event, resumed } = claim;
    const channelId = event.resultsChannelId!;
    const content = event.resultsContent!;
    const search = () => this.gateway.findResults({ channelId, content, since: event.resultsAttemptedAt! });
    const unknown = () => new BaseContestError(
      "RESULTS_PENDING",
      `Discord did not confirm the post. Check <#${channelId}>, then preview and publish again in two minutes; it will not be posted twice.`,
    );
    if (resumed) {
      let found: { messageId: string } | null;
      try {
        found = await search();
      } catch {
        throw unknown();
      }
      if (found) return this.recordPublished(event, content, found.messageId);
    }
    const problem = await this.gateway.checkResultsChannel(input.guildId, channelId);
    if (problem) {
      // Either nothing was ever sent or the search above proved it absent, so the attempt can be discarded.
      await this.discardAttempt(event.id, token);
      throw new BaseContestError("RESULTS_CHANNEL", problem);
    }
    let sent: { messageId: string };
    try {
      sent = await this.gateway.sendResults({ channelId, content, nonce: `bc-${shortHash(`${event.id}\n${content}`)}` });
    } catch (error) {
      if (error instanceof ResultsNotSentError) {
        await this.discardAttempt(event.id, token);
        throw new BaseContestError("RESULTS_CHANNEL", "Discord refused the results post. Check the channel permissions and preview again.");
      }
      const found = await search().catch(() => null);
      // The claim is kept: a request still in flight must have time to land before anyone sends again.
      if (!found) throw unknown();
      sent = found;
    }
    return this.recordPublished(event, content, sent.messageId);
  }

  /** Purpose: hand the organizer a private copy of entries and screenshots; it keeps and changes nothing. */
  async exportEntries(input: { guildId: string; contestName?: string | null; page: number }): Promise<ContestExport> {
    const event = await this.contests.resolveEvent(input.guildId, input.contestName);
    const entries = await this.prisma.baseContestEntry.findMany({
      where: { eventId: event.id, status: "PUBLISHED" },
      orderBy: { sequence: "asc" },
    });
    const pages = exportPages(entries);
    const page = Math.min(Math.max(1, input.page), Math.max(1, pages.length));
    const files: ContestExport["files"] = [];
    const exported: ExportedEntry[] = [];
    // One at a time: a page is small and this keeps memory and Discord traffic bounded.
    for (const entry of pages[page - 1] ?? []) {
      // A read failure (not a proven deletion) throws, so an outage is never reported as a lost screenshot.
      const data = entry.threadId && entry.starterMessageId
        ? await this.gateway.readScreenshot({ threadId: entry.threadId, starterMessageId: entry.starterMessageId })
        : null;
      const extension = /\.[a-z0-9]{2,5}$/i.exec(entry.imageFilename)?.[0] ?? "";
      const filename = data ? `entry-${entry.sequence}${extension}` : null;
      if (data) files.push({ name: filename!, data });
      exported.push({
        sequence: entry.sequence,
        ownerDiscordUserId: entry.ownerDiscordUserId,
        title: entry.title,
        townHall: entry.townHall,
        layoutLink: entry.layoutLink,
        threadId: entry.threadId,
        expectedSha256: entry.imageSha256,
        screenshot: !data
          ? "unavailable"
          : createHash("sha256").update(new Uint8Array(data)).digest("hex") === entry.imageSha256 ? "ok" : "changed",
        filename,
      });
    }
    return { event, page, pages: Math.max(1, pages.length), totalEntries: entries.length, entries: exported, files };
  }

  /** Purpose: first confirmed message wins; a later duplicate from a stalled sender is removed. */
  private async recordPublished(event: BaseContestEvent, content: string, messageId: string): Promise<{
    event: BaseContestEvent;
    outcome: "published" | "already-published";
  }> {
    const recorded = await this.prisma.baseContestEvent.updateMany({
      where: { id: event.id, resultsMessageId: null },
      data: {
        resultsContent: content,
        resultsMessageId: messageId,
        resultsPublishedAt: this.now(),
        resultsClaimToken: null,
        resultsClaimedAt: null,
      },
    });
    const current = await this.prisma.baseContestEvent.findUniqueOrThrow({ where: { id: event.id } });
    if (recorded.count === 0 && current.resultsMessageId !== messageId) {
      await this.gateway.deleteResults({ channelId: event.resultsChannelId!, messageId }).catch(() => undefined);
      return { event: current, outcome: "already-published" };
    }
    return { event: current, outcome: "published" };
  }

  private async discardAttempt(eventId: string, token: string): Promise<void> {
    await this.prisma.baseContestEvent.updateMany({
      where: { id: eventId, resultsClaimToken: token, resultsMessageId: null },
      data: { resultsContent: null, resultsClaimToken: null, resultsClaimedAt: null, resultsAttemptedAt: null },
    });
  }

  private async describe(tx: Prisma.TransactionClient, event: BaseContestEvent): Promise<ResultsPreview> {
    if (!event.resultsChannelId) {
      throw new BaseContestError("RESULTS_CHANNEL", "Choose where results go: `/base-contest publish channel:<channel>`.");
    }
    const unsynced = (await findUnresolvedEntries(tx, event.id)).map((entry) => entry.sequence);
    const ready = (state: "ready" | "pending", content: string): ResultsPreview =>
      ({ state, event, content, digest: resultsDigest(event.resultsChannelId!, content), unsynced });
    if (event.resultsContent) return ready("pending", event.resultsContent);

    const ranked = rankContestEntries(await this.readEntries(tx, event.id));
    // Entries nobody voted for are never announced, so their ties need no decision.
    const winners = ranked.filter((entry) => entry.votes > 0 && entry.rank <= event.resultsPlaces);
    if (winners.length === 0) throw new BaseContestError("NO_VOTES", "No votes were cast, so there is nothing to publish.");
    const open = [...new Set(winners.filter((entry) => entry.tied).map((entry) => entry.votes))];
    if (open.length) {
      return {
        state: "ties",
        event,
        ties: open.map((votes) => ({
          votes,
          sequences: ranked.filter((entry) => entry.votes === votes).map((entry) => entry.sequence),
        })),
      };
    }
    return ready("ready", renderPublicResults(event, winners));
  }

  private async lockClosed(tx: Prisma.TransactionClient, guildId: string, eventId: string): Promise<BaseContestEvent> {
    const event = await lockContestEvent(tx, eventId);
    if (event.guildId !== guildId) throw new BaseContestError("EVENT_NOT_FOUND", "That contest no longer exists.");
    if (votingPhase(event, this.now().getTime()) !== "closed") {
      throw new BaseContestError("VOTING_NOT_CLOSED", "Voting has not closed yet; results stay hidden until it does.");
    }
    return event;
  }

  private async readEntries(tx: Prisma.TransactionClient, eventId: string): Promise<ResultEntry[]> {
    const entries = await tx.baseContestEntry.findMany({
      where: { eventId, status: "PUBLISHED" },
      include: { _count: { select: { votes: true } } },
      orderBy: { sequence: "asc" },
    });
    return entries.map(({ _count, ...entry }) => ({ ...entry, votes: _count.votes }));
  }
}
