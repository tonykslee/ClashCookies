import { createHash, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import type { BaseContestEntry, BaseContestEvent } from "@prisma/client";
import { InvalidClashLayoutLinkError, parseClashLayoutLink } from "./ClashLayoutLinkService";

/** Contest rules owned by this slice. The deadline is organizer data, never a constant. */
export const BASE_CONTEST_DEFAULT_ENTRIES_PER_MEMBER = 3;
export const BASE_CONTEST_MAX_CONFIGURABLE_ENTRIES = 10;
export const BASE_CONTEST_MIN_TOWN_HALL = 11;
export const BASE_CONTEST_MAX_TITLE_LENGTH = 80;
/** A publication claim older than this may be taken over; the thread marker lookup prevents a second thread. */
export const BASE_CONTEST_CLAIM_TTL_MS = 90_000;

export type BaseContestErrorCode =
  | "EVENT_NOT_FOUND"
  | "EVENT_AMBIGUOUS"
  | "EVENT_LOCKED"
  | "DEADLINE_PASSED"
  | "INVALID_DEADLINE"
  | "INVALID_TITLE"
  | "INVALID_LINK"
  | "TOWN_HALL_TOO_LOW"
  | "LIMIT_REACHED"
  | "INVALID_LIMIT"
  | "NOT_ELIGIBLE"
  | "ROLE_UNAVAILABLE"
  | "DUPLICATE_LAYOUT"
  | "ENTRY_NOT_FOUND"
  | "NOT_OWNER"
  | "ENTRY_PENDING"
  | "NO_CHANGES"
  | "FORUM_UNAVAILABLE"
  | "DISCORD_FAILED"
  | "SYNC_FAILED"
  | "VOTING_NOT_CONFIGURED"
  | "VOTING_NOT_OPEN"
  | "VOTING_CLOSED"
  | "INVALID_VOTING_WINDOW"
  | "SELF_VOTE"
  | "VOTE_LIMIT_REACHED";

/** Purpose: carry a user-presentable failure reason without leaking storage or Discord internals. */
export class BaseContestError extends Error {
  constructor(readonly code: BaseContestErrorCode, message: string) {
    super(message);
    this.name = "BaseContestError";
  }
}

export type ContestImage = { data: Buffer; filename: string; contentType: string | null };

/** What a forum thread must show for one entry; rendered only from persisted state. */
export type ContestThreadRender = {
  name: string;
  content: string;
};

export type ContestThreadRef = { threadId: string; starterMessageId: string };

/** Discord operations the contest needs. The real implementation lives beside the command. */
export interface BaseContestGateway {
  /** Resolves a missing-capability reason, or null when the forum accepts posts from the bot. */
  checkForum(guildId: string, forumChannelId: string): Promise<string | null>;
  /** Resolves a problem if the role is not a role of this guild, or null when it is. */
  checkEligibleRole(guildId: string, roleId: string): Promise<string | null>;
  /**
   * Finds a thread this entry already created (crash/timeout recovery), active or archived. It must throw, never
   * return null, when it could not search completely, so recovery fails safely instead of creating a duplicate.
   * Null means definitely none. */
  findEntryThread(input: { forumChannelId: string; sequence: number; entryId: string }): Promise<ContestThreadRef | null>;
  createEntryThread(input: { forumChannelId: string; render: ContestThreadRender; image: ContestImage }): Promise<ContestThreadRef>;
  updateEntryThread(input: { ref: ContestThreadRef; render: ContestThreadRender; image?: ContestImage }): Promise<void>;
  deleteThread(threadId: string): Promise<void>;
}

export type BaseContestServiceOptions = {
  prisma: PrismaClient;
  gateway: BaseContestGateway;
  now?: () => Date;
  claimTtlMs?: number;
};

export type SubmitResult = {
  entry: BaseContestEntry;
  event: BaseContestEvent;
  /** created: a new reservation; resumed: an interrupted publication was completed; existing: idempotent retry. */
  outcome: "created" | "resumed" | "existing";
};

export type EditResult = { entry: BaseContestEntry; event: BaseContestEvent; resynced: boolean };

/** Purpose: normalize a contest or entry title into one safe line. */
export function normalizeContestTitle(input: string): string {
  const title = [...input].map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch)).join("")
    .replace(/\s+/g, " ").trim();
  if (!title) throw new BaseContestError("INVALID_TITLE", "A title is required.");
  if (title.length > BASE_CONTEST_MAX_TITLE_LENGTH) {
    throw new BaseContestError("INVALID_TITLE", `Titles can be at most ${BASE_CONTEST_MAX_TITLE_LENGTH} characters.`);
  }
  return title;
}

/** Purpose: accept only unambiguous deadlines: ISO-8601 with an explicit offset, a Discord timestamp or epoch seconds. */
export function parseContestDeadline(input: string): Date {
  const text = input.trim();
  const epoch = /^<t:(\d{9,11})(?::[a-zA-Z])?>$/.exec(text)?.[1] ?? (/^\d{9,11}$/.test(text) ? text : null);
  let date: Date;
  if (epoch) {
    date = new Date(Number(epoch) * 1000);
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) {
    date = new Date(text);
  } else {
    throw new BaseContestError(
      "INVALID_DEADLINE",
      "Use an ISO time with an explicit offset (for example `2027-01-31T23:59:00Z`) or a Discord timestamp such as `<t:1798761540>`.",
    );
  }
  if (Number.isNaN(date.getTime())) throw new BaseContestError("INVALID_DEADLINE", "That deadline is not a valid time.");
  return date;
}

/** Purpose: render the forum thread from persisted entry state so retries and edits converge on one result. */
export function renderContestThread(
  entry: Pick<BaseContestEntry, "id" | "sequence" | "title" | "townHall" | "ownerDiscordUserId" | "layoutLink">,
  event: Pick<BaseContestEvent, "name">,
): ContestThreadRender {
  const name = `#${entry.sequence} TH${entry.townHall} - ${entry.title}`.slice(0, 100);
  const content = [
    `**${entry.title}**`,
    `${event.name} · Entry #${entry.sequence} · Town Hall ${entry.townHall} · by <@${entry.ownerDiscordUserId}>`,
    `Layout: <${entry.layoutLink}>`,
    `Entry ID: ${entry.id}`,
  ].join("\n");
  return { name, content };
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(new Uint8Array(data)).digest("hex");
}

function parseEntryLink(layoutLink: string): { layoutLink: string; layoutId: string; townHall: number } {
  let parsed;
  try {
    parsed = parseClashLayoutLink(layoutLink);
  } catch (error) {
    if (error instanceof InvalidClashLayoutLinkError) {
      throw new BaseContestError("INVALID_LINK", "That is not a valid Clash layout link.");
    }
    throw error;
  }
  if (parsed.townHall < BASE_CONTEST_MIN_TOWN_HALL) {
    throw new BaseContestError("TOWN_HALL_TOO_LOW", `Entries must be Town Hall ${BASE_CONTEST_MIN_TOWN_HALL} or higher.`);
  }
  return { layoutLink: parsed.layoutLink, layoutId: parsed.layoutId, townHall: parsed.townHall };
}

/** Purpose: serialize every write for one event; the row lock is the single owner of limits and deadlines. */
export async function lockContestEvent(tx: Prisma.TransactionClient, eventId: string): Promise<BaseContestEvent> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "BaseContestEvent" WHERE "id" = ${eventId} FOR UPDATE`;
  if (rows.length === 0) throw new BaseContestError("EVENT_NOT_FOUND", "That contest no longer exists.");
  return tx.baseContestEvent.findUniqueOrThrow({ where: { id: eventId } });
}

/** Purpose: own contest configuration and the submission/edit lifecycle for one FWA base-building contest. */
export class BaseContestService {
  private readonly prisma: PrismaClient;
  private readonly gateway: BaseContestGateway;
  private readonly now: () => Date;
  private readonly claimTtlMs: number;

  constructor(options: BaseContestServiceOptions) {
    this.prisma = options.prisma;
    this.gateway = options.gateway;
    this.now = options.now ?? (() => new Date());
    this.claimTtlMs = options.claimTtlMs ?? BASE_CONTEST_CLAIM_TTL_MS;
  }

  /** Purpose: create an event, or move the deadline/forum of one that is still open. Organizer-only (caller checks). */
  async configureEvent(input: {
    guildId: string;
    name: string;
    forumChannelId: string;
    deadline: Date;
    actorUserId: string;
    /** Omitted: 3 for a new contest, unchanged for an existing one. */
    maxEntriesPerMember?: number | null;
    /** Omitted/null keeps the current restriction; a role id restricts entrants to that role. */
    eligibleRoleId?: string | null;
  }): Promise<{ event: BaseContestEvent; created: boolean }> {
    const name = normalizeContestTitle(input.name);
    if (input.deadline.getTime() <= this.now().getTime()) {
      throw new BaseContestError("INVALID_DEADLINE", "The deadline must be in the future.");
    }
    const cap = input.maxEntriesPerMember ?? null;
    if (cap !== null && (!Number.isInteger(cap) || cap < 1 || cap > BASE_CONTEST_MAX_CONFIGURABLE_ENTRIES)) {
      throw new BaseContestError(
        "INVALID_LIMIT",
        `The per-member cap must be a whole number from 1 to ${BASE_CONTEST_MAX_CONFIGURABLE_ENTRIES}.`,
      );
    }
    // The @everyone role id equals the guild id and means "any member".
    const roleId = input.eligibleRoleId && input.eligibleRoleId !== input.guildId ? input.eligibleRoleId : null;
    const forumProblem = await this.gateway.checkForum(input.guildId, input.forumChannelId);
    if (forumProblem) throw new BaseContestError("FORUM_UNAVAILABLE", forumProblem);
    if (roleId) {
      const roleProblem = await this.gateway.checkEligibleRole(input.guildId, roleId);
      if (roleProblem) throw new BaseContestError("ROLE_UNAVAILABLE", roleProblem);
    }

    return this.prisma.$transaction(async (tx) => {
      const inserted = await tx.baseContestEvent.createMany({
        data: [{
          guildId: input.guildId,
          name,
          forumChannelId: input.forumChannelId,
          submissionDeadline: input.deadline,
          createdByDiscordUserId: input.actorUserId,
          maxEntriesPerMember: cap ?? BASE_CONTEST_DEFAULT_ENTRIES_PER_MEMBER,
          eligibleRoleId: roleId,
        }],
        skipDuplicates: true,
      });
      const locked = await this.lockEventByName(tx, input.guildId, name);
      if (inserted.count === 1) return { event: locked, created: true };
      if (this.now().getTime() >= locked.submissionDeadline.getTime()) {
        throw new BaseContestError("EVENT_LOCKED", "This contest's deadline has passed; its configuration is locked.");
      }
      // Entries must be frozen before anyone votes on them.
      if (locked.votingOpensAt && input.deadline.getTime() > locked.votingOpensAt.getTime()) {
        throw new BaseContestError("INVALID_DEADLINE", "Voting opens before that deadline. Move the voting window first.");
      }
      if (locked.forumChannelId !== input.forumChannelId && locked.entryCounter > 0) {
        throw new BaseContestError("EVENT_LOCKED", "The forum cannot change after entries exist.");
      }
      if (cap !== null && cap < locked.maxEntriesPerMember && locked.entryCounter > 0) {
        throw new BaseContestError("EVENT_LOCKED", "The cap cannot be lowered after entries exist.");
      }
      const event = await tx.baseContestEvent.update({
        where: { id: locked.id },
        data: {
          forumChannelId: input.forumChannelId,
          submissionDeadline: input.deadline,
          ...(cap !== null ? { maxEntriesPerMember: cap } : {}),
          ...(roleId ? { eligibleRoleId: roleId } : {}),
        },
      });
      return { event, created: false };
    });
  }

  /** Purpose: pick the event a member means: by name, else the guild's only event, else its only open one. */
  async resolveEvent(
    guildId: string,
    name?: string | null,
    /** Which contests count as "open" when no name is given and the guild has several. */
    isOpen: (event: BaseContestEvent, nowMs: number) => boolean = (event, nowMs) => event.submissionDeadline.getTime() > nowMs,
  ): Promise<BaseContestEvent> {
    if (name?.trim()) {
      const event = await this.prisma.baseContestEvent.findUnique({
        where: { guildId_name: { guildId, name: normalizeContestTitle(name) } },
      });
      if (!event) throw new BaseContestError("EVENT_NOT_FOUND", "No contest has that name in this server.");
      return event;
    }
    const events = await this.prisma.baseContestEvent.findMany({ where: { guildId }, orderBy: { createdAt: "asc" }, take: 25 });
    if (events.length === 0) throw new BaseContestError("EVENT_NOT_FOUND", "This server has no base-building contest.");
    if (events.length === 1) return events[0];
    const nowMs = this.now().getTime();
    const open = events.filter((event) => isOpen(event, nowMs));
    if (open.length === 1) return open[0];
    throw new BaseContestError("EVENT_AMBIGUOUS", "Several contests exist; pass the `contest` name.");
  }

  /** Purpose: list one member's entries for an event. */
  async listEntries(eventId: string, ownerDiscordUserId: string): Promise<BaseContestEntry[]> {
    return this.prisma.baseContestEntry.findMany({
      where: { eventId, ownerDiscordUserId },
      orderBy: { sequence: "asc" },
    });
  }

  /** Purpose: accept one original entry and publish exactly one forum thread for it, safely under retries and races. */
  async submit(input: {
    guildId: string;
    contestName?: string | null;
    ownerUserId: string;
    /** The caller's role ids in this guild, as reported by the interaction. */
    memberRoleIds: readonly string[];
    title: string;
    layoutLink: string;
    image: ContestImage;
  }): Promise<SubmitResult> {
    const title = normalizeContestTitle(input.title);
    const link = parseEntryLink(input.layoutLink);
    const event = await this.resolveEvent(input.guildId, input.contestName);
    const imageHash = sha256(input.image.data);

    const reservation = await this.prisma.$transaction(async (tx) => {
      const locked = await lockContestEvent(tx, event.id);
      this.assertEligible(locked, input.memberRoleIds);
      const nowMs = this.now().getTime();
      const open = nowMs < locked.submissionDeadline.getTime();
      const existing = await tx.baseContestEntry.findUnique({
        where: { eventId_layoutId: { eventId: locked.id, layoutId: link.layoutId } },
      });
      if (existing) {
        if (existing.ownerDiscordUserId !== input.ownerUserId) {
          throw new BaseContestError("DUPLICATE_LAYOUT", "That layout is already entered in this contest.");
        }
        if (existing.status === "PUBLISHED") return { entry: existing, event: locked, kind: "existing" as const };
        // Completing an interrupted publication is not a new submission; after the deadline it is allowed only
        // for the identical accepted content.
        if (!open && existing.imageSha256 !== imageHash) {
          throw new BaseContestError("DEADLINE_PASSED", "Submissions are closed.");
        }
        const entry = existing.imageSha256 === imageHash && existing.title === title
          ? existing
          : await tx.baseContestEntry.update({
            where: { id: existing.id },
            data: {
              title,
              imageFilename: input.image.filename,
              imageContentType: input.image.contentType,
              imageBytes: input.image.data.byteLength,
              imageSha256: imageHash,
              version: { increment: 1 },
            },
          });
        return { entry, event: locked, kind: "resumed" as const };
      }
      if (!open) throw new BaseContestError("DEADLINE_PASSED", "Submissions are closed for this contest.");
      const owned = await tx.baseContestEntry.count({
        where: { eventId: locked.id, ownerDiscordUserId: input.ownerUserId },
      });
      if (owned >= locked.maxEntriesPerMember) {
        throw new BaseContestError(
          "LIMIT_REACHED",
          `You already have ${locked.maxEntriesPerMember} ${locked.maxEntriesPerMember === 1 ? "entry" : "entries"} in this contest.`,
        );
      }
      const bumped = await tx.baseContestEvent.update({
        where: { id: locked.id },
        data: { entryCounter: { increment: 1 } },
      });
      const entry = await tx.baseContestEntry.create({
        data: {
          eventId: locked.id,
          sequence: bumped.entryCounter,
          ownerDiscordUserId: input.ownerUserId,
          title,
          layoutLink: link.layoutLink,
          layoutId: link.layoutId,
          townHall: link.townHall,
          imageFilename: input.image.filename,
          imageContentType: input.image.contentType,
          imageBytes: input.image.data.byteLength,
          imageSha256: imageHash,
        },
      });
      return { entry, event: bumped, kind: "created" as const };
    });

    if (reservation.kind === "existing") {
      return { entry: reservation.entry, event: reservation.event, outcome: "existing" };
    }
    // The forum is checked after the reservation so a failure leaves a resumable, not a lost, slot.
    const forumProblem = await this.gateway.checkForum(input.guildId, reservation.event.forumChannelId);
    if (forumProblem) {
      if (reservation.kind === "created") await this.discardUnpublished(reservation.entry.id);
      throw new BaseContestError("FORUM_UNAVAILABLE", forumProblem);
    }
    const entry = await this.publishPending(reservation.entry, reservation.event, input.image, reservation.kind === "created");
    return { entry, event: reservation.event, outcome: reservation.kind };
  }

  /** Purpose: let the owner change title, link or screenshot until the deadline; nothing changes after it. */
  async edit(input: {
    guildId: string;
    contestName?: string | null;
    ownerUserId: string;
    memberRoleIds: readonly string[];
    sequence: number;
    title?: string | null;
    layoutLink?: string | null;
    image?: ContestImage | null;
  }): Promise<EditResult> {
    const title = input.title != null ? normalizeContestTitle(input.title) : null;
    const link = input.layoutLink != null ? parseEntryLink(input.layoutLink) : null;
    const event = await this.resolveEvent(input.guildId, input.contestName);
    const imageHash = input.image ? sha256(input.image.data) : null;

    const outcome = await this.prisma.$transaction(async (tx) => {
      const locked = await lockContestEvent(tx, event.id);
      this.assertEligible(locked, input.memberRoleIds);
      const open = this.now().getTime() < locked.submissionDeadline.getTime();
      const entry = await tx.baseContestEntry.findUnique({
        where: { eventId_sequence: { eventId: locked.id, sequence: input.sequence } },
      });
      // A missing entry and someone else's entry are indistinguishable to the caller.
      if (!entry || entry.ownerDiscordUserId !== input.ownerUserId) {
        throw new BaseContestError("ENTRY_NOT_FOUND", "You have no entry with that number in this contest.");
      }
      if (entry.status !== "PUBLISHED") {
        throw new BaseContestError("ENTRY_PENDING", "That entry's thread is still being created; submit it again to finish.");
      }
      const changes: Prisma.BaseContestEntryUpdateInput = {};
      if (title !== null && title !== entry.title) changes.title = title;
      if (link && link.layoutId !== entry.layoutId) {
        changes.layoutLink = link.layoutLink;
        changes.layoutId = link.layoutId;
        changes.townHall = link.townHall;
      } else if (link && link.layoutLink !== entry.layoutLink) {
        changes.layoutLink = link.layoutLink;
      }
      if (input.image && imageHash !== entry.imageSha256) {
        changes.imageFilename = input.image.filename;
        changes.imageContentType = input.image.contentType;
        changes.imageBytes = input.image.data.byteLength;
        changes.imageSha256 = imageHash!;
      }
      if (Object.keys(changes).length === 0) {
        // Re-running an unchanged edit may only finish copying already-committed state to the thread.
        if (entry.syncedVersion < entry.version) return { entry, event: locked, resync: true, imageChanged: false };
        throw new BaseContestError("NO_CHANGES", "Nothing to change.");
      }
      if (!open) {
        throw new BaseContestError("DEADLINE_PASSED", "The submission deadline has passed; entries are locked.");
      }
      if (link && link.layoutId !== entry.layoutId) {
        const clash = await tx.baseContestEntry.findUnique({
          where: { eventId_layoutId: { eventId: locked.id, layoutId: link.layoutId } },
        });
        if (clash) throw new BaseContestError("DUPLICATE_LAYOUT", "That layout is already entered in this contest.");
      }
      const updated = await tx.baseContestEntry.update({
        where: { id: entry.id },
        data: { ...changes, version: { increment: 1 } },
      });
      return { entry: updated, event: locked, resync: false, imageChanged: "imageSha256" in changes };
    });

    const imageForThread = outcome.imageChanged && input.image ? input.image : undefined;
    const entry = await this.syncThread(outcome.entry, outcome.event, imageForThread);
    return { entry, event: outcome.event, resynced: outcome.resync };
  }

  /** Purpose: copy committed entry state into its forum thread; a failure keeps the committed edit and says so. */
  private async syncThread(entry: BaseContestEntry, event: BaseContestEvent, image?: ContestImage): Promise<BaseContestEntry> {
    if (!entry.threadId || !entry.starterMessageId) {
      throw new BaseContestError("SYNC_FAILED", "The entry has no thread to update.");
    }
    try {
      await this.gateway.updateEntryThread({
        ref: { threadId: entry.threadId, starterMessageId: entry.starterMessageId },
        render: renderContestThread(entry, event),
        ...(image ? { image } : {}),
      });
    } catch {
      throw new BaseContestError(
        "SYNC_FAILED",
        "Your change is saved but the forum thread could not be updated yet. Run the same edit again to retry.",
      );
    }
    await this.prisma.baseContestEntry.updateMany({
      where: { id: entry.id, syncedVersion: { lt: entry.version } },
      data: { syncedVersion: entry.version },
    });
    return { ...entry, syncedVersion: Math.max(entry.syncedVersion, entry.version) };
  }

  /** Purpose: create the entry's single thread under a claim, adopting a thread an earlier attempt already made. */
  private async publishPending(
    entry: BaseContestEntry,
    event: BaseContestEvent,
    image: ContestImage,
    createdNow: boolean,
  ): Promise<BaseContestEntry> {
    const token = randomUUID();
    const staleBefore = new Date(this.now().getTime() - this.claimTtlMs);
    const claimed = await this.prisma.baseContestEntry.updateMany({
      where: {
        id: entry.id,
        status: "PENDING",
        threadId: null,
        OR: [{ claimToken: null }, { claimedAt: { lt: staleBefore } }],
      },
      data: { claimToken: token, claimedAt: this.now() },
    });
    if (claimed.count === 0) {
      const current = await this.prisma.baseContestEntry.findUniqueOrThrow({ where: { id: entry.id } });
      if (current.status === "PUBLISHED") return current;
      throw new BaseContestError("ENTRY_PENDING", "This entry is being published right now. Try again in a moment.");
    }

    let ref: ContestThreadRef | null;
    try {
      ref = await this.gateway.findEntryThread({
        forumChannelId: event.forumChannelId,
        sequence: entry.sequence,
        entryId: entry.id,
      });
    } catch {
      // Unknown whether a thread exists: keep the claim (it expires) rather than risk a duplicate.
      throw new BaseContestError("DISCORD_FAILED", "Discord could not be reached. Submit the same entry again shortly.");
    }
    if (!ref) {
      const render = renderContestThread(entry, event);
      try {
        ref = await this.gateway.createEntryThread({ forumChannelId: event.forumChannelId, render, image });
      } catch {
        let leftover: ContestThreadRef | null | undefined;
        try {
          leftover = await this.gateway.findEntryThread({
            forumChannelId: event.forumChannelId,
            sequence: entry.sequence,
            entryId: entry.id,
          });
        } catch {
          leftover = undefined;
        }
        if (leftover === undefined) {
          throw new BaseContestError("DISCORD_FAILED", "Discord did not confirm the post. Submit the same entry again shortly.");
        }
        if (leftover === null) {
          // Proven absent: release the claim, and free the slot when this call made the reservation.
          if (createdNow) await this.discardUnpublished(entry.id);
          else await this.releaseClaim(entry.id, token);
          throw new BaseContestError("DISCORD_FAILED", "The forum post could not be created. Nothing was saved; try again.");
        }
        ref = leftover;
      }
    }

    const persisted = await this.prisma.baseContestEntry.updateMany({
      where: { id: entry.id, claimToken: token, status: "PENDING" },
      data: {
        status: "PUBLISHED",
        threadId: ref.threadId,
        starterMessageId: ref.starterMessageId,
        claimToken: null,
        claimedAt: null,
        syncedVersion: entry.version,
      },
    });
    const current = await this.prisma.baseContestEntry.findUniqueOrThrow({ where: { id: entry.id } });
    if (persisted.count === 1) return current;
    // The claim was taken over while this attempt was creating; keep the winner's thread and drop ours.
    if (current.threadId && current.threadId !== ref.threadId) {
      await this.gateway.deleteThread(ref.threadId).catch(() => undefined);
    }
    if (current.status === "PUBLISHED") return current;
    throw new BaseContestError("ENTRY_PENDING", "This entry is being published right now. Try again in a moment.");
  }

  private async discardUnpublished(entryId: string): Promise<void> {
    await this.prisma.baseContestEntry.deleteMany({ where: { id: entryId, status: "PENDING", threadId: null } });
  }

  private async releaseClaim(entryId: string, token: string): Promise<void> {
    await this.prisma.baseContestEntry.updateMany({
      where: { id: entryId, claimToken: token },
      data: { claimToken: null, claimedAt: null },
    });
  }

  /** Purpose: enforce the organizer's eligibility rule against the event state read under the row lock. */
  private assertEligible(event: BaseContestEvent, memberRoleIds: readonly string[]): void {
    if (event.eligibleRoleId && !memberRoleIds.includes(event.eligibleRoleId)) {
      throw new BaseContestError("NOT_ELIGIBLE", "You are not eligible to enter this contest.");
    }
  }

  private async lockEventByName(tx: Prisma.TransactionClient, guildId: string, name: string): Promise<BaseContestEvent> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "BaseContestEvent" WHERE "guildId" = ${guildId} AND "name" = ${name} FOR UPDATE`;
    if (rows.length === 0) throw new BaseContestError("EVENT_NOT_FOUND", "That contest no longer exists.");
    return tx.baseContestEvent.findUniqueOrThrow({ where: { id: rows[0].id } });
  }
}
