/**
 * Purpose: guild-local opt-in and offer preview of the composition transfer hub (#2605). The only writes are the
 * member's own preferences. Nothing is assigned, moved or credited, and membership evidence (sync boundaries, Home,
 * fillers) is read for the asking server only.
 */
import { Prisma } from "@prisma/client";
import { COMPO_ROSTER_SIZE } from "../helper/compoRosterScoring";
import { buildCompoActualCompletionInput } from "../helper/compoActualCompletionInput";
import { normalizeCompoClanDisplayName } from "../helper/compoDisplay";
import { isStaffPlacementCandidateRole } from "../helper/compoPlaceShortlist";
import {
  createTransferEvaluatorWithRejection,
  findReciprocalOffers,
  type TransferAccount,
  type TransferClan,
  type TransferEvaluationRejectionReason,
  type TransferOffer,
} from "../helper/transferOffers";
import { prisma } from "../prisma";
import { clanHomeMembershipService } from "./ClanHomeMembershipService";
import { loadCompoActualStateContext, type CompoActualStateContext } from "./CompoActualStateService";
import { CompoOperationalReferenceService } from "./CompoOperationalReferenceService";
import { listFillerAccountTagsForGuild } from "./FillerAccountService";
import { isTokenOwnershipProof } from "./PlayerLinkOwnershipService";
import { findDuskEnrollment } from "./DuskGuildEnrollmentService";
import { getDuskGuildEconomyAuthority } from "./DuskGuildEconomySettings";
import {
  getPlayerLinksForDiscordUserWithTrust,
  normalizeClanTag,
  normalizePlayerTag,
} from "./PlayerLinkService";
import { isTransferAcceptEnabledEffective, readTransferReservations } from "./TransferSwapState";
import { readTransferHold } from "./TransferHold";
import { readTransferBlocks } from "./TransferControls";

export const TRANSFER_SCOPE_ENV = "DUSK_TRANSFER_GUILD_CLANS";
const MAX_SCOPE_CLANS = 12;
export const MAX_TRANSFER_ACCOUNTS = 25;
const MAX_GUILD_PREFERENCES = 500;
const OFFER_LIMIT = 5;
const RESIDENCE_BOUNDARIES = 2;
/** Older sync boundaries say nothing about where an account has been staying. */
const RESIDENCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Purpose: the clans a server may use for transfers, from `guildId=#TAG,#TAG;guildId=#TAG,#TAG`. A server that is
 * not listed with at least two clans has the feature off. Membership evidence is never borrowed from another server.
 */
export function readTransferScope(guildId: string, raw = process.env[TRANSFER_SCOPE_ENV]): string[] | null {
  for (const entry of String(raw ?? "").split(";")) {
    const [id, tags] = entry.split("=");
    if (id?.trim() !== guildId) continue;
    const clans = [...new Set(String(tags ?? "").split(",").map((tag) => normalizeClanTag(tag)).filter(Boolean))];
    return clans.length >= 2 && clans.length <= MAX_SCOPE_CLANS ? clans : null;
  }
  return null;
}

/** Database-backed guild selection; absent authority keeps the exact pre-migration env behavior. */
export async function readEffectiveTransferScope(
  guildId: string,
  // Command registration must tell "no scope" from "could not read" so it never deletes on an outage.
  options: { throwOnReadError?: boolean } = {},
): Promise<string[] | null> {
  const authority = await getDuskGuildEconomyAuthority(guildId);
  if (authority.source === "unavailable") return null;
  if (authority.source === "database") {
    if (authority.config.transfer.mode === "off") return null;
    const configured = authority.config.transfer.clanTags;
    if (configured.length < 2) return null;
    const tracked = await prisma.trackedClanGuildConfig.findMany({
      where: { guildId, clanTag: { in: configured } },
      select: { clanTag: true },
    }).catch((error) => {
      if (options.throwOnReadError) throw error;
      return null;
    });
    if (!tracked || tracked.length !== configured.length) return null;
    const trackedTags = new Set(tracked.map((row) => row.clanTag));
    return configured.every((tag) => trackedTags.has(tag)) ? configured : null;
  }
  return readTransferScope(guildId);
}

export type TransferBlocker =
  | "ownership_unverified"
  | "account_link_unavailable"
  | "not_enrolled"
  | "not_in_scope_clan"
  | "leadership_account"
  | "filler"
  | "home_transfer_pending"
  | "recently_moved"
  | "unknown_weight"
  | "clan_not_ready"
  | "swap_in_progress"
  | "recently_rewarded"
  | "clan_paused"
  | "account_locked";

export type TransferAccountView = {
  playerTag: string;
  playerName: string;
  optedIn: boolean;
  clanTag: string | null;
  homeClanTag: string | null;
  blockers: TransferBlocker[];
  /**
   * False unless each of the server's two latest recent sync boundaries places the account in at most one clan
   * and both exist, so staying in the clan can be judged.
   */
  residenceProven: boolean;
};

export type TransferClanView = { clanTag: string; clanName: string; ready: boolean };

export type TransferPanel = {
  clans: TransferClanView[];
  accounts: TransferAccountView[];
  /** The member's acceptable destinations; empty means any. */
  destinationClanTags: string[];
};

export type TransferPreview = TransferPanel & {
  status: "ok" | "no_eligible_pair" | "reference_unavailable" | "paused";
  offers: TransferOffer[];
  names: Record<string, string>;
};

export type TransferPairSurvey = {
  status: "ok" | "reference_unavailable";
  clans: TransferClanView[];
  eligibleAccounts: number;
  sourceSyncedAt: Date | null;
  referenceLastSuccessAt: string | null;
  /** Why the reference that scores pairs cannot be used; null when it can. */
  referenceUnavailableReason: string | null;
  /**
   * How many linked accounts each rule excludes; one account can count under several. Enrollment and opt-in are
   * assumed for planning, so they never appear here.
   */
  excluded: Record<string, number>;
  /** Linked accounts that planning counted although their members have not joined in yet. */
  participation: { notEnrolled: number; notOptedIn: number };
  /** The same rules applied only to accounts whose members enrolled and opted in: what could be offered today. */
  actionable: { accounts: number; pairs: number };
  /** Aggregate setup diagnostics only; no player tags or member identities are included. */
  diagnostics: {
    selectedClanCount: number;
    observedClanCount: number;
    linkedAccountCount: number;
    eligibleAccountCount: number;
    candidatePairCount: number;
    qualifyingPairCount: number;
    sameMemberPairCount: number;
    sameClanPairCount: number;
    clanReadiness: { confirmed: number; completeRoster: number; fullyWeighted: number };
    pairRejections: Record<TransferEvaluationRejectionReason, number>;
  };
  /** Up to five potential swaps; server membership is checked only when a swap is proposed. */
  pairs: TransferOffer[];
};

/** One specific swap, rechecked from current evidence for an acceptance. */
export type TransferSwapEvaluation = {
  offer: TransferOffer;
  counterpartDiscordUserId: string;
  referenceGenerationId: string;
};

type Preference = { playerTag: string; discordUserId: string; destinationClanTags: string[] };

type Evidence = {
  context: CompoActualStateContext;
  clans: TransferClan[];
  preferences: Preference[];
  accounts: Map<string, TransferAccountView & { discordUserId: string; destinationClanTags: string[] }>;
};

export class TransferHubService {
  constructor(
    private readonly references: Pick<CompoOperationalReferenceService, "load"> = new CompoOperationalReferenceService(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async getPanel(guildId: string, discordUserId: string): Promise<TransferPanel> {
    const scope = await this.requireScope(guildId);
    const evidence = await this.loadEvidence(guildId, discordUserId, scope, "own");
    return this.toPanel(discordUserId, evidence);
  }

  async getPreview(guildId: string, discordUserId: string): Promise<TransferPreview> {
    const scope = await this.requireScope(guildId);
    const evidence = await this.loadEvidence(guildId, discordUserId, scope, "guild");
    const panel = this.toPanel(discordUserId, evidence);
    const names = Object.fromEntries(
      evidence.context.clans.flatMap((clan) => clan.members.map((member) => [normalizePlayerTag(member.playerTag), member.playerName])),
    );
    if ((await readTransferHold()).offers) return { ...panel, status: "paused", offers: [], names };
    const eligible: TransferAccount[] = [...evidence.accounts.values()]
      .filter((account) => account.optedIn && account.residenceProven && account.blockers.length === 0 && account.clanTag)
      .map((account) => ({
        playerTag: account.playerTag,
        discordUserId: account.discordUserId,
        clanTag: account.clanTag!,
        destinationClanTags: account.destinationClanTags,
      }));
    const mine = eligible.some((account) => account.discordUserId === discordUserId);
    const theirs = eligible.some((account) => account.discordUserId !== discordUserId);
    if (!mine || !theirs) return { ...panel, status: "no_eligible_pair", offers: [], names };

    const reference = await this.references.load();
    if (reference.status !== "ELIGIBLE") return { ...panel, status: "reference_unavailable", offers: [], names };
    const offers = await findReciprocalOffers({
      requesterDiscordUserId: discordUserId,
      accounts: eligible,
      clans: evidence.clans,
      population: reference.population,
      limit: OFFER_LIMIT,
    });
    return { ...panel, status: "ok", offers, names };
  }

  /**
   * Purpose: before activation (#2686), which real pairs could qualify in these clans if every linked account's
   * member enrolled and opted in, beside how many can be offered today. Reads only: it stores nothing, enrolls
   * nobody and messages nobody.
   */
  async surveyQualifyingPairs(guildId: string, clanTags: readonly string[]): Promise<TransferPairSurvey> {
    const scope = [...new Set(clanTags.map((tag) => normalizeClanTag(tag)).filter(Boolean))];
    if (scope.length < 2 || scope.length > MAX_SCOPE_CLANS) throw new Error("a pair check needs 2 to 12 clans");
    const evidence = await this.loadEvidence(guildId, "", scope, "survey");
    const excluded: Record<string, number> = {};
    const eligible: TransferAccount[] = [];
    const volunteering: TransferAccount[] = [];
    const participation = { notEnrolled: 0, notOptedIn: 0 };
    for (const account of evidence.accounts.values()) {
      const enrolled = !account.blockers.includes("not_enrolled");
      if (!enrolled) participation.notEnrolled += 1;
      else if (!account.optedIn) participation.notOptedIn += 1;
      const reasons: string[] = account.blockers.filter((blocker) => blocker !== "not_enrolled");
      if (!account.residenceProven) reasons.push("residence_unproven");
      for (const reason of reasons) excluded[reason] = (excluded[reason] ?? 0) + 1;
      if (reasons.length || !account.clanTag) continue;
      eligible.push({
        playerTag: account.playerTag,
        discordUserId: account.discordUserId,
        clanTag: account.clanTag,
        destinationClanTags: [],
      });
      if (enrolled && account.optedIn) {
        volunteering.push({
          playerTag: account.playerTag,
          discordUserId: account.discordUserId,
          clanTag: account.clanTag,
          destinationClanTags: account.destinationClanTags,
        });
      }
    }
    const clanReadiness = {
      confirmed: evidence.clans.filter((clan) => clan.confirmed).length,
      completeRoster: evidence.clans.filter((clan) => clan.members.length === COMPO_ROSTER_SIZE).length,
      fullyWeighted: evidence.clans.filter((clan) => clan.members.length === COMPO_ROSTER_SIZE && clan.members.every((member) => member.weight !== null)).length,
    };
    const diagnostics: TransferPairSurvey["diagnostics"] = {
      selectedClanCount: scope.length,
      observedClanCount: evidence.clans.length,
      linkedAccountCount: evidence.accounts.size,
      eligibleAccountCount: eligible.length,
      candidatePairCount: 0,
      qualifyingPairCount: 0,
      sameMemberPairCount: 0,
      sameClanPairCount: 0,
      clanReadiness,
      pairRejections: {
        clan_not_ready: 0,
        composition_unscorable: 0,
        composition_regressed: 0,
        no_similar_roster_gain: 0,
      },
    };
    const survey: TransferPairSurvey = {
      status: "ok",
      clans: this.toPanel("", evidence).clans,
      eligibleAccounts: eligible.length,
      sourceSyncedAt: evidence.context.latestSourceSyncedAt,
      referenceLastSuccessAt: null,
      referenceUnavailableReason: null,
      excluded,
      participation,
      actionable: { accounts: volunteering.length, pairs: 0 },
      diagnostics,
      pairs: [],
    };
    const reference = await this.references.load();
    if (reference.status !== "ELIGIBLE") {
      return { ...survey, status: "reference_unavailable", referenceUnavailableReason: reference.reason };
    }
    // Report the reference that actually scores pairs, not the roster view's legacy rebuild status.
    survey.referenceLastSuccessAt = reference.population.provenance.evaluationAtIso;
    const pairs = new Map<string, TransferOffer>();
    const evaluate = createTransferEvaluatorWithRejection(evidence.clans, reference.population);
    let reachedOfferLimit = false;
    for (let leftIndex = 0; leftIndex < eligible.length; leftIndex += 1) {
      if (reachedOfferLimit) break;
      const left = eligible[leftIndex]!;
      for (let rightIndex = leftIndex + 1; rightIndex < eligible.length; rightIndex += 1) {
        const right = eligible[rightIndex]!;
        if (left.discordUserId === right.discordUserId) {
          diagnostics.sameMemberPairCount += 1;
          continue;
        }
        if (left.clanTag === right.clanTag) {
          diagnostics.sameClanPairCount += 1;
          continue;
        }
        diagnostics.candidatePairCount += 1;
        if (diagnostics.candidatePairCount % 200 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        const result = evaluate([
          { playerTag: left.playerTag, fromClanTag: left.clanTag, toClanTag: right.clanTag },
          { playerTag: right.playerTag, fromClanTag: right.clanTag, toClanTag: left.clanTag },
        ]);
        if (result.rejectionReason) {
          diagnostics.pairRejections[result.rejectionReason] += 1;
          continue;
        }
        const offer = result.offer!;
        pairs.set(offer.moves.map((move) => move.playerTag).sort().join("|"), offer);
        if (pairs.size >= OFFER_LIMIT) {
          reachedOfferLimit = true;
          break;
        }
      }
    }
    const sortedPairs = [...pairs.values()].sort((left, right) => {
      const gainOrder = right.gain - left.gain;
      if (gainOrder) return gainOrder;
      return left.moves.map((move) => move.playerTag).sort().join("|").localeCompare(right.moves.map((move) => move.playerTag).sort().join("|"));
    });
    diagnostics.qualifyingPairCount = sortedPairs.length;
    const wanted = (from: TransferAccount, to: TransferAccount) =>
      from.destinationClanTags.length === 0 || from.destinationClanTags.includes(to.clanTag);
    for (let leftIndex = 0; leftIndex < volunteering.length && survey.actionable.pairs < OFFER_LIMIT; leftIndex += 1) {
      const left = volunteering[leftIndex]!;
      for (let rightIndex = leftIndex + 1; rightIndex < volunteering.length && survey.actionable.pairs < OFFER_LIMIT; rightIndex += 1) {
        const right = volunteering[rightIndex]!;
        if (left.discordUserId === right.discordUserId || left.clanTag === right.clanTag) continue;
        if (!wanted(left, right) || !wanted(right, left)) continue;
        const result = evaluate([
          { playerTag: left.playerTag, fromClanTag: left.clanTag, toClanTag: right.clanTag },
          { playerTag: right.playerTag, fromClanTag: right.clanTag, toClanTag: left.clanTag },
        ]);
        if (!result.rejectionReason) survey.actionable.pairs += 1;
      }
    }
    return { ...survey, pairs: sortedPairs.slice(0, OFFER_LIMIT) };
  }

  /**
   * Purpose: whether two named accounts may be swapped right now, under the same rules as an offer plus proof that
   * both have stayed in their clan. Null means no, for any reason.
   */
  async evaluateSwap(
    guildId: string,
    discordUserId: string,
    playerTag: string,
    counterpartPlayerTag: string,
  ): Promise<TransferSwapEvaluation | null> {
    const scope = await this.requireScope(guildId);
    const evidence = await this.loadEvidence(guildId, discordUserId, scope, "guild");
    const own = evidence.accounts.get(playerTag);
    const other = evidence.accounts.get(counterpartPlayerTag);
    const ready = (account: typeof own) =>
      account?.optedIn && account.residenceProven && account.blockers.length === 0 && account.clanTag
        ? {
            playerTag: account.playerTag,
            discordUserId: account.discordUserId,
            clanTag: account.clanTag,
            destinationClanTags: account.destinationClanTags,
          }
        : null;
    const mine = ready(own);
    const theirs = ready(other);
    if (!mine || !theirs || mine.discordUserId !== discordUserId || theirs.discordUserId === discordUserId) return null;
    const reference = await this.references.load();
    if (reference.status !== "ELIGIBLE") return null;
    const [offer] = await findReciprocalOffers({
      requesterDiscordUserId: discordUserId,
      accounts: [mine, theirs],
      clans: evidence.clans,
      population: reference.population,
      limit: 1,
    });
    return offer
      ? {
          offer,
          counterpartDiscordUserId: theirs.discordUserId,
          referenceGenerationId: reference.population.provenance.generationId,
        }
      : null;
  }

  /**
   * Purpose: replace which of the member's own linked accounts are opted in on this server. Ownership is read
   * under a row lock in the writing transaction, so a relink or unlink either finishes first and excludes the
   * account, or waits until this write has committed.
   */
  async setOptedInAccounts(guildId: string, discordUserId: string, playerTags: readonly string[]): Promise<void> {
    await this.requireScope(guildId);
    if (!(await findDuskEnrollment(guildId, discordUserId))) throw new Error("duskit_enrollment_required");
    const authority = await getDuskGuildEconomyAuthority(guildId);
    if (authority.source === "unavailable") throw new Error("dusk_account_policy_unavailable");
    const requireVerified = authority.source === "database" && authority.config.accountEligibility.requireVerifiedAccounts;
    const requested = [...new Set(playerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
    await prisma.$transaction(async (tx) => {
      const owned = requested.length
        ? await tx.$queryRaw<Array<{
            playerTag: string;
            discordUserId: string;
            verificationStatus: "UNVERIFIED" | "VERIFIED" | "REVOKED";
            verificationMethod: "PLAYER_API_TOKEN" | "ADMIN_OVERRIDE" | null;
            verifiedByDiscordUserId: string | null;
            verifiedAt: Date | null;
          }>>`
            SELECT "playerTag", "discordUserId", "verificationStatus", "verificationMethod", "verifiedByDiscordUserId", "verifiedAt" FROM "PlayerLink"
            WHERE "discordUserId" = ${discordUserId} AND "playerTag" IN (${Prisma.join(requested)}) AND "verificationStatus" <> 'REVOKED'
            ORDER BY "playerTag"
            FOR SHARE`
        : [];
      const selected = owned.filter((link) => !requireVerified || isTokenOwnershipProof(link)).map((link) => link.playerTag).slice(0, MAX_TRANSFER_ACCOUNTS);
      const current = await tx.transferPreference.findMany({ where: { guildId, discordUserId } });
      const destinationClanTags = current[0]?.destinationClanTags ?? [];
      await tx.transferPreference.deleteMany({ where: { guildId, discordUserId, playerTag: { notIn: selected } } });
      for (const playerTag of selected) {
        // An account relinked from another member starts over with this member's choices.
        await tx.transferPreference.upsert({
          where: { guildId_playerTag: { guildId, playerTag } },
          create: { guildId, playerTag, discordUserId, destinationClanTags },
          update: { discordUserId, destinationClanTags },
        });
      }
    });
  }

  /** Purpose: set the destinations the member accepts for every opted-in account; none selected means any. */
  async setDestinations(guildId: string, discordUserId: string, clanTags: readonly string[]): Promise<void> {
    const scope = new Set(await this.requireScope(guildId));
    const destinationClanTags = [...new Set(clanTags.map((tag) => normalizeClanTag(tag)))].filter((tag) => scope.has(tag));
    await prisma.transferPreference.updateMany({ where: { guildId, discordUserId }, data: { destinationClanTags } });
  }

  private async requireScope(guildId: string): Promise<string[]> {
    const scope = await readEffectiveTransferScope(guildId);
    if (!scope) throw new Error("transfer_hub_disabled");
    return scope;
  }

  private toPanel(discordUserId: string, evidence: Evidence): TransferPanel {
    const accounts = [...evidence.accounts.values()]
      .filter((account) => account.discordUserId === discordUserId)
      .slice(0, MAX_TRANSFER_ACCOUNTS)
      .map(({ discordUserId: _owner, destinationClanTags: _destinations, ...view }) => view);
    return {
      clans: evidence.clans.map((clan) => ({
        clanTag: clan.clanTag,
        clanName: clan.clanName,
        ready: clan.confirmed && clan.members.length === COMPO_ROSTER_SIZE && clan.members.every((member) => member.weight !== null),
      })),
      accounts,
      destinationClanTags:
        evidence.preferences.find((preference) => preference.discordUserId === discordUserId)?.destinationClanTags ?? [],
    };
  }

  /** Purpose: eligibility of the member's linked accounts, plus every opted-in account when offers are searched. */
  private async loadEvidence(
    guildId: string,
    discordUserId: string,
    scope: string[],
    mode: "own" | "guild" | "survey",
  ): Promise<Evidence> {
    const [context, stored, ownLinks] = await Promise.all([
      loadCompoActualStateContext(guildId, scope),
      prisma.transferPreference.findMany({
        where: mode === "own" ? { guildId, discordUserId } : { guildId },
        orderBy: [{ updatedAt: "desc" }, { playerTag: "asc" }],
        take: MAX_GUILD_PREFERENCES,
        select: { playerTag: true, discordUserId: true, destinationClanTags: true },
      }),
      mode === "survey" ? [] : getPlayerLinksForDiscordUserWithTrust({ discordUserId }),
    ]);
    // A survey looks at every linked account in the clans, and remembers which ones really opted in.
    let preferences = stored;
    let realOptIns: Set<string> | null = null;
    if (mode === "survey") {
      const playerTags = context.clans.flatMap((clan) => clan.members.map((member) => normalizePlayerTag(member.playerTag)));
      const linked = await prisma.playerLink.findMany({
        where: { playerTag: { in: playerTags }, discordUserId: { not: null } },
        select: { playerTag: true, discordUserId: true },
      });
      const storedByTag = new Map(stored.map((row) => [row.playerTag, row]));
      realOptIns = new Set();
      preferences = linked.map((link) => {
        const own = storedByTag.get(link.playerTag);
        const optedIn = own?.discordUserId === link.discordUserId;
        if (optedIn) realOptIns!.add(normalizePlayerTag(link.playerTag));
        return {
          playerTag: link.playerTag,
          discordUserId: link.discordUserId!,
          destinationClanTags: optedIn ? own.destinationClanTags : [],
        };
      });
    }

    const clans: TransferClan[] = context.clans.map((clan) => {
      const completion = buildCompoActualCompletionInput(clan);
      return {
        clanTag: normalizeClanTag(clan.clanTag),
        clanName: normalizeCompoClanDisplayName(clan.clanName).trim().replace(/-war$/, "").trim(),
        confirmed: completion.membership === "confirmed",
        members: completion.members.map((member) => ({
          playerTag: normalizePlayerTag(member.playerTag),
          weight: member.weight,
        })),
      };
    });
    const clanByTag = new Map(clans.map((clan) => [clan.clanTag, clan]));
    const placed = new Map(
      context.clans.flatMap((clan) =>
        clan.members.map(
          (member) => [normalizePlayerTag(member.playerTag), { clanTag: normalizeClanTag(clan.clanTag), member }] as const,
        ),
      ),
    );

    const ownTags = ownLinks.map((link) => normalizePlayerTag(link.playerTag)).slice(0, MAX_TRANSFER_ACCOUNTS);
    const tags = [...new Set([...ownTags, ...preferences.map((preference) => preference.playerTag)])];
    const [links, fillers, reps, homes, pending, boundaries] = await Promise.all([
      prisma.playerLink.findMany({
        where: { playerTag: { in: tags } },
        select: {
          playerTag: true,
          playerName: true,
          discordUserId: true,
          verificationStatus: true,
          verificationMethod: true,
          verifiedByDiscordUserId: true,
          verifiedAt: true,
        },
      }),
      listFillerAccountTagsForGuild({ guildId }),
      prisma.trackedClanRep.findMany({ where: { playerTag: { in: tags } }, select: { playerTag: true } }),
      clanHomeMembershipService.getActiveHomeMembershipsForPlayers({ guildId, playerTags: tags }),
      clanHomeMembershipService.getPendingTransferCandidates({ guildId, playerTags: tags }),
      prisma.syncClanMemberSnapshot.groupBy({
        by: ["syncTime"],
        where: { guildId, syncTime: { gte: new Date(this.clock().getTime() - RESIDENCE_MAX_AGE_MS) } },
        orderBy: { syncTime: "desc" },
        take: RESIDENCE_BOUNDARIES,
      }),
    ]);
    // Read only where swaps are open, so the preview alone behaves as before.
    const blocks = await readTransferBlocks(guildId);
    const reservations = (await isTransferAcceptEnabledEffective(guildId)) ? await readTransferReservations(guildId, this.clock()) : null;
    const enoughBoundaries = boundaries.length === RESIDENCE_BOUNDARIES;
    const stays = enoughBoundaries
      ? await prisma.syncClanMemberSnapshot.findMany({
          where: { guildId, playerTag: { in: tags }, syncTime: { in: boundaries.map((row) => row.syncTime) } },
          select: { playerTag: true, clanTag: true, syncTime: true },
        })
      : [];
    const clansAtBoundary = new Map<string, Set<string>>();
    for (const row of stays) {
      const key = `${normalizePlayerTag(row.playerTag)}|${row.syncTime.getTime()}`;
      clansAtBoundary.set(key, (clansAtBoundary.get(key) ?? new Set()).add(normalizeClanTag(row.clanTag)));
    }

      const linkByTag = new Map(links.map((link) => [normalizePlayerTag(link.playerTag), link]));
    const accountAuthority = await getDuskGuildEconomyAuthority(guildId);
    const requireVerified = accountAuthority.source === "database" && accountAuthority.config.accountEligibility.requireVerifiedAccounts;
    const knownDiscordIds = [...new Set(links.flatMap((link) => link.discordUserId ? [link.discordUserId] : []))];
    const identityBindings = knownDiscordIds.length ? await prisma.duskIdentityBinding.findMany({
      where: { discordUserId: { in: knownDiscordIds } }, select: { discordUserId: true, identityId: true },
    }) : [];
    const identityByDiscord = new Map(identityBindings.map((binding) => [binding.identityId, binding.discordUserId]));
    const enrolledRows = identityBindings.length ? await prisma.duskGuildEnrollment.findMany({
      where: { guildId, identityId: { in: identityBindings.map((binding) => binding.identityId) } },
      select: { identityId: true },
    }) : [];
    const enrolledDiscordIds = new Set(enrolledRows.flatMap((row) => {
      const discordId = identityByDiscord.get(row.identityId);
      return discordId ? [discordId] : [];
    }));
    const fillerTags = new Set(fillers.map((tag) => normalizePlayerTag(tag)));
    const repTags = new Set(reps.map((rep) => normalizePlayerTag(rep.playerTag)));
    const homeByTag = new Map(homes.map((home) => [normalizePlayerTag(home.playerTag), normalizeClanTag(home.clanTag)]));
    const pendingTags = new Set(pending.map((candidate) => normalizePlayerTag(candidate.playerTag)));
    const preferenceByTag = new Map(preferences.map((preference) => [preference.playerTag, preference]));

    const accounts: Evidence["accounts"] = new Map();
    for (const playerTag of tags) {
      const link = linkByTag.get(playerTag);
      // A preference left behind by an earlier owner does not count.
      if (!link?.discordUserId) continue;
      const stored = preferenceByTag.get(playerTag);
      const preference = stored?.discordUserId === link.discordUserId ? stored : undefined;
      const current = placed.get(playerTag);
      const clan = current ? clanByTag.get(current.clanTag) : undefined;
      const blockers: TransferBlocker[] = [];
      if (!enrolledDiscordIds.has(link.discordUserId)) blockers.push("not_enrolled");
      // A boundary listing the account in more than one clan says nothing about where it was.
      const sightings = enoughBoundaries
        ? boundaries.map((row) => clansAtBoundary.get(`${playerTag}|${row.syncTime.getTime()}`) ?? new Set<string>())
        : [];
      const residenceProven = enoughBoundaries && sightings.every((clanTags) => clanTags.size <= 1);
      if (accountAuthority.source === "unavailable" || link.verificationStatus === "REVOKED") blockers.push("account_link_unavailable");
      else if (requireVerified && !isTokenOwnershipProof(link)) blockers.push("ownership_unverified");
      if (!current || !clan) blockers.push("not_in_scope_clan");
      else {
        if (repTags.has(playerTag) || !isStaffPlacementCandidateRole(current.member.role)) blockers.push("leadership_account");
        const seenElsewhere = sightings.some((clanTags) => clanTags.size === 1 && !clanTags.has(current.clanTag));
        const seenHere = sightings.filter((clanTags) => clanTags.size === 1 && clanTags.has(current.clanTag)).length;
        if (seenElsewhere || (residenceProven && seenHere < RESIDENCE_BOUNDARIES)) {
          blockers.push("recently_moved");
        }
        if (clan.members.find((member) => member.playerTag === playerTag)?.weight == null) blockers.push("unknown_weight");
        else if (!clan.confirmed || clan.members.length !== COMPO_ROSTER_SIZE || clan.members.some((m) => m.weight === null)) {
          blockers.push("clan_not_ready");
        }
      }
      if (current && blocks.clanPaused(current.clanTag)) blockers.push("clan_paused");
      if (blocks.accountLocked(playerTag)) blockers.push("account_locked");
      if (fillerTags.has(playerTag)) blockers.push("filler");
      if (pendingTags.has(playerTag)) blockers.push("home_transfer_pending");
      if (reservations?.playerTags.has(playerTag) || (current && reservations?.clanTags.has(current.clanTag))) {
        blockers.push("swap_in_progress");
      }
      if (reservations?.cooldownUserIds.has(link.discordUserId)) blockers.push("recently_rewarded");
      accounts.set(playerTag, {
        playerTag,
        playerName: current?.member.playerName || link.playerName || playerTag,
        discordUserId: link.discordUserId,
        optedIn: realOptIns ? realOptIns.has(playerTag) : Boolean(preference),
        destinationClanTags: preference?.destinationClanTags ?? [],
        clanTag: current?.clanTag ?? null,
        homeClanTag: homeByTag.get(playerTag) ?? null,
        blockers,
        residenceProven,
      });
    }
    return { context, clans, preferences, accounts };
  }
}

export const transferHubService = new TransferHubService();
