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
import {
  auditedErrors,
  BASE_CONTEST_DISQUALIFYING_ERRORS,
  formatScore,
  rankContestEntries,
  RankedEntry,
} from "./BaseContestRanking";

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
  /** True only for a bot message in this channel with exactly this content; throws when it cannot be read. */
  verifyResults(input: { channelId: string; messageId: string; content: string }): Promise<boolean>;
  deleteResults(input: { channelId: string; messageId: string }): Promise<void>;
  /** The current bytes of an entry's forum screenshot, or null when the post or attachment no longer exists. */
  readScreenshot(input: { threadId: string; starterMessageId: string }): Promise<Buffer | null>;
}

export type ResultsPreview =
  | { state: "published"; event: BaseContestEvent }
  | { state: "blocked"; event: BaseContestEvent; unsynced: number[]; unaudited: number[] }
  | { state: "ties"; event: BaseContestEvent; ties: Array<{ quarters: number; errors: number; sequences: number[] }> }
  | {
    state: "ready" | "pending";
    event: BaseContestEvent;
    content: string;
    digest: string;
    /** Private to organizers: raw votes, errors and adjusted score of every entry. */
    standings: string;
    /** Posts from discarded attempts that did reach Discord. */
    late: Array<{ channelId: string; messageId: string }>;
  };

export type ExportedEntry = {
  sequence: number;
  ownerDiscordUserId: string;
  title: string;
  townHall: number;
  layoutLink: string;
  threadId: string | null;
  /** The entry's edit number; a later export with a higher one holds a newer submission. */
  revision: number;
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
  takenAt: Date;
  /** False while entrants can still submit or edit, so the copy is not final. */
  submissionsLocked: boolean;
  /** Every exportable entry number across all pages, to check that no page is missing. */
  publishedSequences: number[];
  notExported: Array<{ sequence: number; reason: "not posted" | "withdrawn" }>;
  /** Entries whose forum post does not show the latest revision yet. */
  outOfSync: number[];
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
  "id" | "sequence" | "title" | "townHall" | "threadId" | "ownerDiscordUserId" | "tiebreakOrder"
> & { votes: number; errors: number | null };

/** The exact thing one sender committed: a response is accepted only while all of it is still current. */
type Attempt = { id: string; eventId: string; channelId: string; content: string };

/** One embed description; a longer table is cut and says how many lines are missing. */
const STANDINGS_LIMIT = 3500;

const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 20);
const resultsDigest = (channelId: string, content: string, standings: string): string =>
  shortHash(`${channelId}\n${content}\n${standings}`);

export function renderStandings(ranked: ReadonlyArray<RankedEntry<ResultEntry>>): string {
  const lines = ranked.map((entry) =>
    `${entry.disqualified ? "DQ" : `${entry.rank}.`} #${entry.sequence} · votes ${entry.votes} · errors ${entry.errors ?? "?"} · adjusted ${entry.disqualified ? "disqualified" : formatScore(entry.quarters)}`);
  let text = "";
  for (const [index, line] of lines.entries()) {
    if (text.length + line.length > STANDINGS_LIMIT) return `${text}\n…and ${lines.length - index} more.`;
    text += `${index ? "\n" : ""}${line}`;
  }
  return text;
}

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
      const score = formatScore(entry.quarters);
      return `**${entry.rank}.** ${escapeMarkdown(title)} (#${entry.sequence}, TH${entry.townHall}) by <@${entry.ownerDiscordUserId}> · ${score} ${score === "1" ? "point" : "points"}${link}`;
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
      if (entries.some((entry) => entry.errors === null)) {
        throw new BaseContestError("AUDIT_INCOMPLETE", "Finish every audit first; audits decide which entries are tied.");
      }
      const ranked = rankContestEntries(entries);
      const chosen = input.sequences.map((sequence) => ranked.find((entry) => entry.sequence === sequence));
      const first = chosen[0];
      const same = (entry: RankedEntry<ResultEntry>) =>
        !entry.disqualified && entry.quarters === first?.quarters && entry.errors === first?.errors;
      const group = ranked.filter(same);
      if (
        group.length < 2
        || chosen.length !== group.length
        || new Set(input.sequences).size !== group.length
        || chosen.some((entry) => !entry || !same(entry))
      ) {
        throw new BaseContestError(
          "INVALID_TIEBREAK",
          "List every entry of one tie, best first, and nothing else. `/base-contest results` shows the ties.",
        );
      }
      for (const [index, entry] of chosen.entries()) {
        await tx.baseContestEntry.update({ where: { id: entry!.id }, data: { tiebreakOrder: index + 1 } });
      }
      // Where the group starts, whatever order it had before.
      const rank = rankContestEntries(entries.map((entry) => ({ ...entry, tiebreakOrder: null })))
        .find((entry) => entry.sequence === first!.sequence)!.rank;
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
   * Purpose: post the previewed message once. The content is committed before the only send. An attempt that was not
   * confirmed is never sent again from here: an existing message is adopted, otherwise the organizer reconciles.
   */
  async publish(input: { guildId: string; eventId: string; digest: string; actorUserId: string }): Promise<{
    event: BaseContestEvent;
    outcome: "published" | "already-published";
  }> {
    const token = randomUUID();
    const claim = await this.prisma.$transaction(async (tx) => {
      const event = await this.lockClosed(tx, input.guildId, input.eventId);
      if (event.resultsPublishedAt) return { event, step: "done" as const };
      const preview = await this.describe(tx, event);
      if ((preview.state !== "ready" && preview.state !== "pending") || preview.digest !== input.digest) {
        throw new BaseContestError("RESULTS_CHANGED", "The results changed since that preview. Run the preview again.");
      }
      if (preview.state === "pending") {
        this.assertNotInFlight(event);
        return { event, step: "find" as const };
      }
      await tx.baseContestResultsAttempt.create({
        data: {
          id: token,
          eventId: event.id,
          channelId: event.resultsChannelId!,
          content: preview.content,
          startedAt: this.now(),
          startedByDiscordUserId: input.actorUserId,
        },
      });
      const claimed = await tx.baseContestEvent.update({
        where: { id: event.id },
        data: {
          resultsContent: preview.content,
          resultsClaimToken: token,
          resultsClaimedAt: this.now(),
          resultsAttemptedAt: this.now(),
          resultsPublishedByDiscordUserId: input.actorUserId,
        },
      });
      return { event: claimed, step: "send" as const };
    });
    if (claim.step === "done") return { event: claim.event, outcome: "already-published" };

    const { event } = claim;
    const channelId = event.resultsChannelId!;
    const content = event.resultsContent!;
    // Set together with the content; a resumed search speaks only for this attempt.
    const attempt: Attempt = { id: event.resultsClaimToken!, eventId: event.id, channelId, content };
    const search = () => this.gateway.findResults({ channelId, content, since: event.resultsAttemptedAt! });
    const unconfirmed = () => new BaseContestError(
      "RESULTS_UNCONFIRMED",
      `The post is unconfirmed and will not be sent again automatically. Check <#${channelId}>. If the message is there, run \`/base-contest reconcile action:adopt message:<link>\`; if it is not, run \`/base-contest reconcile action:discard\`.`,
    );
    if (claim.step === "find") {
      const found = await search().catch(() => null);
      if (!found) throw unconfirmed();
      return this.recordPublished(attempt, found.messageId);
    }
    const problem = await this.gateway.checkResultsChannel(input.guildId, channelId);
    if (problem) {
      await this.releaseRefused(event.id, token);
      throw new BaseContestError("RESULTS_CHANNEL", problem);
    }
    // An organizer may have discarded this attempt while it stalled; then it must not send at all.
    const current = await this.prisma.baseContestEvent.findUniqueOrThrow({ where: { id: event.id } });
    if (current.resultsClaimToken !== attempt.id) {
      throw new BaseContestError("RESULTS_CHANGED", "That publish attempt was discarded. Run the preview again.");
    }
    let sent: { messageId: string };
    try {
      sent = await this.gateway.sendResults({ channelId, content, nonce: `bc-${shortHash(`${event.id}\n${content}`)}` });
    } catch (error) {
      if (error instanceof ResultsNotSentError) {
        await this.releaseRefused(event.id, token);
        throw new BaseContestError("RESULTS_CHANNEL", "Discord refused the results post. Check the channel permissions and preview again.");
      }
      const found = await search().catch(() => null);
      if (!found) throw unconfirmed();
      sent = found;
    }
    return this.recordPublished(attempt, sent.messageId);
  }

  /**
   * Purpose: the organizer's decision on an unconfirmed attempt. `adopt` records a verified existing message.
   * `discard` needs `confirm`, because not finding a post is never proof that none will appear. Neither sends.
   */
  async reconcile(input: {
    guildId: string;
    contestName?: string | null;
    action: "adopt" | "discard";
    /** For `adopt`: the message id or link. */
    message?: string | null;
    /** For `discard`: the organizer checked the channel and states that there is no post. */
    confirm?: boolean;
    actorUserId: string;
  }): Promise<
    | { event: BaseContestEvent; outcome: "published" | "already-published" | "discarded" }
    | { event: BaseContestEvent; outcome: "needs-confirmation"; search: "none" | "incomplete" }
  > {
    const { id } = await this.resolveResultsEvent(input.guildId, input.contestName);
    const { event, attempt } = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockClosed(tx, input.guildId, id);
      if (locked.resultsPublishedAt) return { event: locked, attempt: null };
      if (locked.resultsContent) {
        this.assertNotInFlight(locked);
        return {
          event: locked,
          attempt: {
            id: locked.resultsClaimToken!, eventId: locked.id,
            channelId: locked.resultsChannelId!, content: locked.resultsContent,
          } satisfies Attempt,
        };
      }
      return { event: locked, attempt: null };
    });
    if (event.resultsPublishedAt) return { event, outcome: "already-published" };
    if (input.action === "adopt") return this.adopt(event, attempt, input.message);
    if (!attempt) throw new BaseContestError("RESULTS_CHANGED", "There is no unconfirmed publish to discard.");

    let search: "none" | "incomplete" = "none";
    try {
      const found = await this.gateway.findResults({
        channelId: attempt.channelId, content: attempt.content, since: event.resultsAttemptedAt!,
      });
      if (found) return this.recordPublished(attempt, found.messageId);
    } catch {
      search = "incomplete";
    }
    if (!input.confirm) return { event, outcome: "needs-confirmation", search };
    const discarded = await this.clearAttempt(attempt.eventId, attempt.id, {
      status: "DISCARDED",
      discardedAt: this.now(),
      discardedByDiscordUserId: input.actorUserId,
      discardSearch: search,
    });
    if (discarded) return { event, outcome: "discarded" };
    // Another organizer settled this attempt first.
    const current = await this.prisma.baseContestEvent.findUniqueOrThrow({ where: { id: event.id } });
    if (current.resultsPublishedAt) return { event: current, outcome: "already-published" };
    throw new BaseContestError("RESULTS_CHANGED", "That attempt was already settled. Run the preview again.");
  }

  /**
   * Purpose: record a message the organizer names. It belongs to the pending attempt or, after a discard, to an
   * attempt whose content and channel are exactly what would be published now.
   */
  private async adopt(event: BaseContestEvent, pending: Attempt | null, message: string | null | undefined): Promise<{
    event: BaseContestEvent;
    outcome: "published" | "already-published";
  }> {
    let attempt = pending;
    let reviveFrom: Date | null = null;
    if (!attempt) {
      const preview = await this.prisma.$transaction(async (tx) =>
        this.describe(tx, await this.lockClosed(tx, event.guildId, event.id)));
      const discarded = preview.state === "ready"
        ? await this.prisma.baseContestResultsAttempt.findFirst({
          where: { eventId: event.id, status: "DISCARDED", content: preview.content, channelId: event.resultsChannelId! },
          orderBy: { startedAt: "desc" },
        })
        : null;
      if (!discarded) {
        throw new BaseContestError(
          "RESULTS_CHANGED",
          "No publish attempt matches the current results and channel. A post of an older attempt is out of date; delete it.",
        );
      }
      attempt = discarded;
      reviveFrom = discarded.startedAt;
    }
    const messageId = this.parseMessage(message, event.guildId, attempt.channelId);
    let verified: boolean;
    try {
      verified = await this.gateway.verifyResults({ channelId: attempt.channelId, messageId, content: attempt.content });
    } catch {
      throw new BaseContestError("RESULTS_UNCONFIRMED", "That message could not be read. Check the bot's access and try again.");
    }
    if (!verified) {
      throw new BaseContestError("RESULTS_UNCONFIRMED", "That is not this contest's results message from this bot.");
    }
    if (reviveFrom) await this.reviveAttempt(event.guildId, attempt, reviveFrom);
    return this.recordPublished(attempt, messageId);
  }

  /** Purpose: make a discarded attempt current again, only while it still says exactly what would be published. */
  private async reviveAttempt(guildId: string, attempt: Attempt, startedAt: Date): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockClosed(tx, guildId, attempt.eventId);
      const preview = locked.resultsContent || locked.resultsPublishedAt ? null : await this.describe(tx, locked);
      if (preview?.state !== "ready" || preview.content !== attempt.content || locked.resultsChannelId !== attempt.channelId) {
        throw new BaseContestError("RESULTS_CHANGED", "The results changed while reconciling. Run the preview again.");
      }
      await tx.baseContestEvent.update({
        where: { id: locked.id },
        data: { resultsContent: attempt.content, resultsClaimToken: attempt.id, resultsAttemptedAt: startedAt },
      });
    });
  }

  /** Purpose: while the sending claim is fresh, the send may still be running. */
  private assertNotInFlight(event: BaseContestEvent): void {
    if (event.resultsClaimedAt && event.resultsClaimedAt.getTime() >= this.now().getTime() - this.claimTtlMs) {
      throw new BaseContestError("RESULTS_PENDING", "The results are being posted. Try again in two minutes.");
    }
  }

  private parseMessage(input: string | null | undefined, guildId: string, channelId: string): string {
    const text = input?.trim() ?? "";
    const link = /^https:\/\/(?:\w+\.)?discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/.exec(text);
    if (link && link[1] === guildId && link[2] === channelId) return link[3];
    if (/^\d{17,20}$/.test(text)) return text;
    throw new BaseContestError("RESULTS_UNCONFIRMED", "Pass `message` as the id or link of the post in the results channel.");
  }

  /** Purpose: hand the organizer a private copy of entries and screenshots; it keeps and changes nothing. */
  async exportEntries(input: { guildId: string; contestName?: string | null; page: number }): Promise<ContestExport> {
    const event = await this.contests.resolveEvent(input.guildId, input.contestName);
    const takenAt = this.now();
    const all = await this.prisma.baseContestEntry.findMany({
      where: { eventId: event.id },
      orderBy: { sequence: "asc" },
    });
    const entries = all.filter((entry) => entry.status === "PUBLISHED");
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
        revision: entry.version,
        expectedSha256: entry.imageSha256,
        screenshot: !data
          ? "unavailable"
          : createHash("sha256").update(new Uint8Array(data)).digest("hex") === entry.imageSha256 ? "ok" : "changed",
        filename,
      });
    }
    return {
      event,
      page,
      pages: Math.max(1, pages.length),
      totalEntries: entries.length,
      takenAt,
      submissionsLocked: takenAt.getTime() >= event.submissionDeadline.getTime(),
      publishedSequences: entries.map((entry) => entry.sequence),
      notExported: all
        .filter((entry) => entry.status !== "PUBLISHED")
        .map((entry) => ({ sequence: entry.sequence, reason: entry.status === "WITHDRAWN" ? "withdrawn" : "not posted" })),
      outOfSync: entries.filter((entry) => entry.syncedVersion < entry.version).map((entry) => entry.sequence),
      entries: exported,
      files,
    };
  }

  /**
   * Purpose: give the organizer what they need to feature one entry through `/fwa layout`. It reads only: the layout
   * catalog is shared by every server, so its own command and permission stay the only way to write it.
   */
  async featureHandoff(input: { guildId: string; contestName?: string | null; sequence: number }): Promise<{
    event: BaseContestEvent;
    entry: Pick<BaseContestEntry, "sequence" | "title" | "townHall" | "layoutLink" | "threadId" | "ownerDiscordUserId">;
  }> {
    const event = await this.contests.resolveEvent(
      input.guildId,
      input.contestName,
      (candidate) => Boolean(candidate.resultsPublishedAt),
    );
    if (!event.resultsPublishedAt) {
      throw new BaseContestError("RESULTS_NOT_PUBLISHED", "Publish this contest's results before featuring an entry.");
    }
    const entry = await this.prisma.baseContestEntry.findUnique({
      where: { eventId_sequence: { eventId: event.id, sequence: input.sequence } },
    });
    if (!entry) throw new BaseContestError("ENTRY_NOT_FOUND", "No entry has that number in this contest.");
    if (entry.status !== "PUBLISHED") {
      throw new BaseContestError("ENTRY_WITHDRAWN", "That entry was not part of the results.");
    }
    const errors = auditedErrors(entry);
    if (errors === null) throw new BaseContestError("AUDIT_INCOMPLETE", "That entry has no finished audit.");
    if (errors >= BASE_CONTEST_DISQUALIFYING_ERRORS) {
      throw new BaseContestError("ENTRY_DISQUALIFIED", "That entry was disqualified and cannot be featured.");
    }
    return { event, entry };
  }

  /**
   * Purpose: the only writer of a published result. The response must belong to the current attempt with its exact
   * content and channel; anything else is remembered as a stray and changes nothing about the result.
   */
  private async recordPublished(attempt: Attempt, messageId: string): Promise<{
    event: BaseContestEvent;
    outcome: "published" | "already-published";
  }> {
    const { event, result } = await this.prisma.$transaction(async (tx) => {
      const locked = await lockContestEvent(tx, attempt.eventId);
      if (locked.resultsMessageId === messageId) return { event: locked, result: "same" as const };
      const current = !locked.resultsMessageId
        && locked.resultsClaimToken === attempt.id
        && locked.resultsContent === attempt.content
        && locked.resultsChannelId === attempt.channelId;
      await tx.baseContestResultsAttempt.update({
        where: { id: attempt.id },
        data: { messageId, ...(current ? { status: "PUBLISHED" } : {}) },
      });
      if (!current) return { event: locked, result: locked.resultsMessageId ? "duplicate" as const : "stale" as const };
      const published = await tx.baseContestEvent.update({
        where: { id: locked.id },
        data: {
          resultsMessageId: messageId,
          resultsPublishedAt: this.now(),
          resultsClaimToken: null,
          resultsClaimedAt: null,
        },
      });
      return { event: published, result: "recorded" as const };
    });
    if (result === "stale") {
      // Nothing is published yet, so the post is left for the organizer to delete or adopt.
      throw new BaseContestError(
        "RESULTS_CHANGED",
        `A discarded attempt was posted late: https://discord.com/channels/${event.guildId}/${attempt.channelId}/${messageId} . It was not recorded. Delete it, or adopt it if it is still current.`,
      );
    }
    // Once a result is published, every other post of this contest is a duplicate and is removed.
    if (result === "recorded" || result === "duplicate") await this.removeStrays(event);
    return { event, outcome: result === "recorded" ? "published" : "already-published" };
  }

  private async removeStrays(event: BaseContestEvent): Promise<void> {
    for (const stray of await this.readStrays(this.prisma, event)) {
      await this.gateway.deleteResults(stray).catch(() => undefined);
    }
  }

  /** Purpose: messages known to exist from attempts that did not publish. */
  private async readStrays(
    db: Prisma.TransactionClient | PrismaClient,
    event: BaseContestEvent,
  ): Promise<Array<{ channelId: string; messageId: string }>> {
    const rows = await db.baseContestResultsAttempt.findMany({
      where: { eventId: event.id, messageId: { not: null }, status: { not: "PUBLISHED" } },
      orderBy: { startedAt: "asc" },
    });
    return rows
      .filter((row) => row.messageId !== event.resultsMessageId)
      .map((row) => ({ channelId: row.channelId, messageId: row.messageId! }));
  }

  private async releaseRefused(eventId: string, token: string): Promise<void> {
    await this.clearAttempt(eventId, token, { status: "REFUSED" });
  }

  /** Purpose: end one attempt, and only that one; false when it is no longer the pending attempt. */
  private async clearAttempt(
    eventId: string,
    token: string,
    record: Prisma.BaseContestResultsAttemptUpdateInput,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockContestEvent(tx, eventId);
      const cleared = await tx.baseContestEvent.updateMany({
        where: { id: eventId, resultsClaimToken: token, resultsMessageId: null },
        data: { resultsContent: null, resultsClaimToken: null, resultsClaimedAt: null, resultsAttemptedAt: null },
      });
      if (cleared.count === 0) return false;
      await tx.baseContestResultsAttempt.update({ where: { id: token }, data: record });
      return true;
    });
  }

  private async describe(tx: Prisma.TransactionClient, event: BaseContestEvent): Promise<ResultsPreview> {
    if (!event.resultsChannelId) {
      throw new BaseContestError("RESULTS_CHANNEL", "Choose where results go: `/base-contest publish channel:<channel>`.");
    }
    const entries = await this.readEntries(tx, event.id);
    const ranked = rankContestEntries(entries);
    const standings = renderStandings(ranked);
    const late = await this.readStrays(tx, event);
    const ready = (state: "ready" | "pending", content: string): ResultsPreview =>
      ({ state, event, content, standings, late, digest: resultsDigest(event.resultsChannelId!, content, standings) });
    // A committed message is already frozen; a later thread problem cannot change what it says.
    if (event.resultsContent) return ready("pending", event.resultsContent);

    const unsynced = (await findUnresolvedEntries(tx, event.id)).map((entry) => entry.sequence);
    const unaudited = entries.filter((entry) => entry.errors === null).map((entry) => entry.sequence);
    if (unsynced.length || unaudited.length) return { state: "blocked", event, unsynced, unaudited };

    // Entries nobody voted for are never announced, so their ties need no decision.
    const winners = ranked.filter((entry) => !entry.disqualified && entry.votes > 0 && entry.rank <= event.resultsPlaces);
    if (winners.length === 0) throw new BaseContestError("NO_VOTES", "No eligible entry received a vote, so there is nothing to publish.");
    const open = winners.filter((entry) => entry.tied);
    if (open.length) {
      const groups = new Map(open.map((entry) => [`${entry.quarters}:${entry.errors}`, entry]));
      return {
        state: "ties",
        event,
        ties: [...groups.values()].map(({ quarters, errors }) => ({
          quarters,
          errors: errors!,
          sequences: ranked
            .filter((entry) => !entry.disqualified && entry.quarters === quarters && entry.errors === errors)
            .map((entry) => entry.sequence),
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
    return entries.map(({ _count, ...entry }) => ({ ...entry, votes: _count.votes, errors: auditedErrors(entry) }));
  }
}
