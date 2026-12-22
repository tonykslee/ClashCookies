import { Prisma, PrismaClient } from "@prisma/client";
import type { BaseContestEntry, BaseContestEvent } from "@prisma/client";
import {
  BaseContestError,
  BaseContestGateway,
  BaseContestService,
  findUnresolvedEntries,
  lockContestEvent,
} from "./BaseContestService";
import { auditedErrors, rankContestEntries, RankedEntry } from "./BaseContestRanking";

export const BASE_CONTEST_DEFAULT_VOTES_PER_MEMBER = 3;
export const BASE_CONTEST_MAX_CONFIGURABLE_VOTES = 25;

export type VotingPhase = "unconfigured" | "upcoming" | "open" | "closed";

/** Purpose: one definition of the voting window: opening is inclusive, closing is exclusive. */
export function votingPhase(
  event: Pick<BaseContestEvent, "votingOpensAt" | "votingClosesAt">,
  nowMs: number,
): VotingPhase {
  if (!event.votingOpensAt || !event.votingClosesAt) return "unconfigured";
  if (nowMs < event.votingOpensAt.getTime()) return "upcoming";
  return nowMs < event.votingClosesAt.getTime() ? "open" : "closed";
}

export type BallotEntry = Pick<BaseContestEntry, "id" | "sequence" | "title" | "townHall" | "threadId">;

export type Ballot = {
  event: BaseContestEvent;
  /** Every published entry the voter may vote for (their own are excluded), by entry number. */
  entries: BallotEntry[];
  votedEntryIds: string[];
  ownEntryCount: number;
};

export type ContestProgress = {
  event: BaseContestEvent;
  phase: VotingPhase;
  publishedEntries: number;
  voters: number;
  votesCast: number;
  /** Entries that hold voting back until the entrant or an organizer resolves them. */
  unresolved: Array<Pick<BaseContestEntry, "sequence" | "ownerDiscordUserId" | "status">>;
  /** Null until voting has closed; per-entry totals are never read before then. */
  results: Array<RankedEntry<BallotEntry & { ownerDiscordUserId: string; votes: number; errors: number | null; tiebreakOrder: number | null }>> | null;
};

type Voter = { guildId: string; eventId: string; voterUserId: string; memberRoleIds: readonly string[] };

export type BaseContestVotingServiceOptions = {
  prisma: PrismaClient;
  gateway: Pick<BaseContestGateway, "checkEligibleRole">;
  now?: () => Date;
};

const BALLOT_ENTRY_SELECT = { id: true, sequence: true, title: true, townHall: true, threadId: true } as const;

/** Purpose: own the voting window, private ballots and post-close results for base-building contests. */
export class BaseContestVotingService {
  private readonly prisma: PrismaClient;
  private readonly gateway: Pick<BaseContestGateway, "checkEligibleRole">;
  private readonly now: () => Date;
  private readonly contests: BaseContestService;

  constructor(options: BaseContestVotingServiceOptions) {
    this.prisma = options.prisma;
    this.gateway = options.gateway;
    this.now = options.now ?? (() => new Date());
    // Only event resolution is borrowed; it never touches the gateway.
    this.contests = new BaseContestService({ prisma: options.prisma, gateway: options.gateway as BaseContestGateway, now: this.now });
  }

  /** Purpose: without a name, prefer the single contest whose voting is open. */
  async resolveVotingEvent(guildId: string, name?: string | null): Promise<BaseContestEvent> {
    return this.contests.resolveEvent(guildId, name, (event, nowMs) => votingPhase(event, nowMs) === "open");
  }

  /** Purpose: set or adjust a contest's voting window and rules. Organizer-only (caller checks). */
  async configureVoting(input: {
    guildId: string;
    contestName?: string | null;
    closesAt: Date;
    /** Omitted: the submission deadline on first setup, unchanged afterwards. */
    opensAt?: Date | null;
    /** Omitted: unchanged (3 for a contest that never set it). */
    maxVotesPerMember?: number | null;
    /** Omitted: unchanged. The @everyone role id (the guild id) removes the restriction. */
    voterRoleId?: string | null;
  }): Promise<BaseContestEvent> {
    const cap = input.maxVotesPerMember ?? null;
    if (cap !== null && (!Number.isInteger(cap) || cap < 1 || cap > BASE_CONTEST_MAX_CONFIGURABLE_VOTES)) {
      throw new BaseContestError(
        "INVALID_LIMIT",
        `The per-member vote limit must be a whole number from 1 to ${BASE_CONTEST_MAX_CONFIGURABLE_VOTES}.`,
      );
    }
    const roleGiven = Boolean(input.voterRoleId);
    const roleId = input.voterRoleId && input.voterRoleId !== input.guildId ? input.voterRoleId : null;
    if (roleId) {
      const problem = await this.gateway.checkEligibleRole(input.guildId, roleId);
      if (problem) throw new BaseContestError("ROLE_UNAVAILABLE", problem);
    }
    const event = await this.contests.resolveEvent(input.guildId, input.contestName);

    return this.prisma.$transaction(async (tx) => {
      const locked = await lockContestEvent(tx, event.id);
      const nowMs = this.now().getTime();
      const phase = votingPhase(locked, nowMs);
      const hasVotes = Boolean(await tx.baseContestVote.findFirst({ where: { eventId: locked.id }, select: { id: true } }));
      // A window nobody could or did vote in may be moved; once a vote exists the schedule's past is fixed.
      if (phase === "closed" && hasVotes) {
        throw new BaseContestError("VOTING_CLOSED", "Voting has closed; its configuration and results are final.");
      }
      const opensAt = input.opensAt ?? locked.votingOpensAt ?? locked.submissionDeadline;
      const started = phase === "open" && (hasVotes || (await findUnresolvedEntries(tx, locked.id)).length === 0);
      if (started && opensAt.getTime() !== locked.votingOpensAt!.getTime()) {
        throw new BaseContestError("INVALID_VOTING_WINDOW", "Voting is already open; its opening time cannot change.");
      }
      if (opensAt.getTime() < locked.submissionDeadline.getTime()) {
        throw new BaseContestError("INVALID_VOTING_WINDOW", "Voting cannot open before submissions lock.");
      }
      if (input.closesAt.getTime() <= opensAt.getTime() || input.closesAt.getTime() <= nowMs) {
        throw new BaseContestError("INVALID_VOTING_WINDOW", "Voting must close in the future and after it opens.");
      }
      if (hasVotes) {
        if (cap !== null && cap < locked.maxVotesPerMember) {
          throw new BaseContestError("EVENT_LOCKED", "The vote limit cannot be lowered after votes exist.");
        }
        if (roleGiven && roleId !== null && roleId !== locked.voterRoleId) {
          throw new BaseContestError("EVENT_LOCKED", "The voter role cannot be narrowed or changed after votes exist.");
        }
      }
      return tx.baseContestEvent.update({
        where: { id: locked.id },
        data: {
          votingOpensAt: opensAt,
          votingClosesAt: input.closesAt,
          ...(cap !== null ? { maxVotesPerMember: cap } : {}),
          ...(roleGiven ? { voterRoleId: roleId } : {}),
        },
      });
    });
  }

  /** Purpose: read what one eligible member may vote for, while voting is open. */
  async getBallot(input: Voter): Promise<Ballot> {
    const event = await this.prisma.baseContestEvent.findUnique({ where: { id: input.eventId } });
    this.assertMayVote(event, input);
    await this.assertBallotReady(this.prisma, event.id);
    const [published, votes] = await Promise.all([
      this.prisma.baseContestEntry.findMany({
        where: { eventId: event.id, status: "PUBLISHED" },
        orderBy: { sequence: "asc" },
        select: { ...BALLOT_ENTRY_SELECT, ownerDiscordUserId: true },
      }),
      this.prisma.baseContestVote.findMany({
        where: { eventId: event.id, voterDiscordUserId: input.voterUserId },
        select: { entryId: true },
      }),
    ]);
    const entries = published
      .filter((entry) => entry.ownerDiscordUserId !== input.voterUserId)
      .map(({ ownerDiscordUserId: _owner, ...entry }) => entry);
    return { event, entries, votedEntryIds: votes.map((vote) => vote.entryId), ownEntryCount: published.length - entries.length };
  }

  /**
   * Purpose: make the voter's choice among the offered entries exactly the selected ones, atomically.
   * It states a desired end state, so a repeated or concurrent delivery cannot add a second vote or flip one back.
   * Votes for entries that were not offered are untouched but still count toward the limit.
   */
  async setVotes(input: Voter & { offeredEntryIds: readonly string[]; selectedEntryIds: readonly string[] }): Promise<{
    added: number;
    removed: number;
    used: number;
    limit: number;
  }> {
    const offered = [...new Set(input.offeredEntryIds)];
    const selected = [...new Set(input.selectedEntryIds)];
    return this.prisma.$transaction(async (tx) => {
      // The window, rules and existing votes are all read under the contest row lock.
      const event = await lockContestEvent(tx, input.eventId);
      this.assertMayVote(event, input);
      await this.assertBallotReady(tx, event.id);
      const entries = await tx.baseContestEntry.findMany({
        where: { eventId: event.id, status: "PUBLISHED", id: { in: offered } },
        select: { id: true, ownerDiscordUserId: true },
      });
      const owners = new Map(entries.map((entry) => [entry.id, entry.ownerDiscordUserId]));
      if (selected.some((id) => !offered.includes(id) || !owners.has(id))) {
        throw new BaseContestError("ENTRY_NOT_FOUND", "That entry is not on this contest's ballot.");
      }
      if (selected.some((id) => owners.get(id) === input.voterUserId)) {
        throw new BaseContestError("SELF_VOTE", "You cannot vote for your own entry.");
      }
      const current = new Set((await tx.baseContestVote.findMany({
        where: { eventId: event.id, voterDiscordUserId: input.voterUserId },
        select: { entryId: true },
      })).map((vote) => vote.entryId));
      const add = selected.filter((id) => !current.has(id));
      const remove = offered.filter((id) => current.has(id) && !selected.includes(id));
      const used = current.size + add.length - remove.length;
      if (add.length > 0 && used > event.maxVotesPerMember) {
        throw new BaseContestError(
          "VOTE_LIMIT_REACHED",
          `You can vote for at most ${event.maxVotesPerMember} ${event.maxVotesPerMember === 1 ? "entry" : "entries"}. Remove a vote first.`,
        );
      }
      if (remove.length) {
        await tx.baseContestVote.deleteMany({
          where: { eventId: event.id, voterDiscordUserId: input.voterUserId, entryId: { in: remove } },
        });
      }
      if (add.length) {
        await tx.baseContestVote.createMany({
          data: add.map((entryId) => ({ eventId: event.id, entryId, voterDiscordUserId: input.voterUserId })),
        });
      }
      return { added: add.length, removed: remove.length, used, limit: event.maxVotesPerMember };
    });
  }

  /** Purpose: participation counts at any time; ranked per-entry totals only after voting has closed. */
  async getProgress(input: { guildId: string; eventId: string }): Promise<ContestProgress> {
    return this.prisma.$transaction(async (tx) => {
      // Locking orders this read after any ballot accepted just before the close.
      const event = await lockContestEvent(tx, input.eventId);
      if (event.guildId !== input.guildId) {
        throw new BaseContestError("EVENT_NOT_FOUND", "That contest no longer exists.");
      }
      const phase = votingPhase(event, this.now().getTime());
      const publishedEntries = await tx.baseContestEntry.count({ where: { eventId: event.id, status: "PUBLISHED" } });
      const voters = await tx.baseContestVote.groupBy({
        by: ["voterDiscordUserId"],
        where: { eventId: event.id },
        _count: { _all: true },
      });
      const unresolved = (await findUnresolvedEntries(tx, event.id))
        .map(({ sequence, ownerDiscordUserId, status }) => ({ sequence, ownerDiscordUserId, status }));
      const base = {
        unresolved,
        event,
        phase,
        publishedEntries,
        voters: voters.length,
        votesCast: voters.reduce((sum, voter) => sum + voter._count._all, 0),
      };
      if (phase !== "closed") return { ...base, results: null };

      const entries = await tx.baseContestEntry.findMany({
        where: { eventId: event.id, status: "PUBLISHED" },
        select: {
          ...BALLOT_ENTRY_SELECT, ownerDiscordUserId: true, tiebreakOrder: true,
          version: true, auditedVersion: true, auditedErrorCount: true, _count: { select: { votes: true } },
        },
        orderBy: { sequence: "asc" },
      });
      // Ties are shown as ties until an organizer orders them.
      const results = rankContestEntries(entries.map(({ _count, version, auditedVersion, auditedErrorCount, ...entry }) => ({
        ...entry,
        votes: _count.votes,
        errors: auditedErrors({ version, auditedVersion, auditedErrorCount }),
      })));
      return { ...base, results };
    });
  }

  private async assertBallotReady(db: Prisma.TransactionClient | PrismaClient, eventId: string): Promise<void> {
    if ((await findUnresolvedEntries(db, eventId)).length > 0) {
      throw new BaseContestError("VOTING_ON_HOLD", "Voting is on hold while some entries are being finished. Try again later.");
    }
  }

  private assertMayVote(event: BaseContestEvent | null, voter: Voter): asserts event is BaseContestEvent {
    // A contest of another guild is indistinguishable from a missing one.
    if (!event || event.guildId !== voter.guildId) {
      throw new BaseContestError("EVENT_NOT_FOUND", "That contest no longer exists.");
    }
    const phase = votingPhase(event, this.now().getTime());
    if (phase === "unconfigured") {
      throw new BaseContestError("VOTING_NOT_CONFIGURED", "Voting has not been set up for this contest.");
    }
    if (phase === "upcoming") {
      throw new BaseContestError(
        "VOTING_NOT_OPEN",
        `Voting opens <t:${Math.floor(event.votingOpensAt!.getTime() / 1000)}:F>.`,
      );
    }
    if (phase === "closed") throw new BaseContestError("VOTING_CLOSED", "Voting has closed.");
    if (event.voterRoleId && !voter.memberRoleIds.includes(event.voterRoleId)) {
      throw new BaseContestError("NOT_ELIGIBLE", "You are not eligible to vote in this contest.");
    }
  }
}
