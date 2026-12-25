import { platformGuildAccess } from "../PlatformGuildAccess";
/**
 * Purpose: sole owner of recruitment onboarding state inside a ticket: which linked accounts the
 * applicant intends to join with, their claimed weights and base screenshots, rep decisions, the one
 * review panel, and cleanup of the temporary screenshot copies. Applicant claims never reach
 * effective weight; only a rep's approval does, as one atomic unit with the claim's own decision.
 *
 * Concurrency: every mutation runs in a transaction that first takes the ticket row's lock with a
 * conditional write on `status = OPEN`. Closing writes the same row, so a mutation either commits
 * before a close begins or sees the ticket as not open; decisions are further conditional on the
 * submission revision and (for bases) the screenshot they were shown.
 */
import axios from "axios";
import type { Prisma, Ticket, TicketRecruitment, TicketRecruitmentAccount, TicketType } from "@prisma/client";
import { EmbedBuilder, PermissionFlagsBits, type Guild, type Message, type TextChannel } from "discord.js";
import { dozzleLog } from "../../helper/dozzleLogger";
import { prisma } from "../../prisma";
import type { CoCService } from "../CoCService";
import { getPlayerLinksForDiscordUserWithTrust, isPlayerLinkVerifiedForAutorole } from "../PlayerLinkService";
import {
  commitApprovedWeight,
  describeCommitError,
  describeDecisionError,
  describeWeightConflict,
  evaluateDecision,
  loadEffectiveWeight,
  parseClaimedWeight,
  snapshotAndRequireConfirmation,
  type ClaimComponent,
  type WeightConflict,
} from "../WeightClaimReview";
import { parseBlacklistType, type BlacklistType } from "../ClanRecruitmentProfileService";
import { isTicketOpeningEnabled } from "./ticketAvailability";
import { describeTicketError } from "./ticketErrorLog";
import {
  APPLICANT_CHECKLIST_FIELD,
  MAX_RECRUITMENT_ACCOUNTS,
  PANEL_SETTLE_MS,
  buildApplicantChecklist,
  buildReviewPanel,
  evidenceLabel,
  isEvidenceLabel,
  needsReview,
  reviewFooter,
} from "./ticketRecruitmentView";
import { TicketConfigError } from "./ticketValidation";
import { openingEmbedsFitDiscord } from "./ticketChannel";

export type RecruitmentDb = Pick<
  typeof prisma,
  "ticket" | "ticketType" | "ticketRecruitment" | "ticketRecruitmentAccount" | "ticketRecruitmentWelcome" | "$transaction"
>;
type Tables = Pick<Prisma.TransactionClient, "ticket" | "ticketType" | "ticketRecruitment" | "ticketRecruitmentAccount" | "ticketRecruitmentWelcome" | "playerLink">;

type LinkLite = { playerTag: string; playerName: string | null; verified: boolean; revoked: boolean };
type ApplicantBlacklistPreference = BlacklistType | "NONE";

export type RecruitmentDeps = {
  listLinks(discordUserId: string): Promise<LinkLite[]>;
  /** Whether the account is linked to the user, read inside the caller's transaction. */
  isLinked(tx: Tables, playerTag: string, discordUserId: string): Promise<boolean>;
  loadEffectiveWeight: typeof loadEffectiveWeight;
  /** Reads the weight entries a commit will replace and refuses an unconfirmed conflict. */
  snapshotWeight: typeof snapshotAndRequireConfirmation;
  commitWeight: typeof commitApprovedWeight;
  now: () => Date;
};

/**
 * How long an upload may hold the in-flight fence. The download has a 15 s timeout and the Discord
 * send uses the client's REST timeout (`DISCORD_REST_TIMEOUT_MS`, per attempt, with discord.js
 * retrying up to 3 times and queueing behind rate limits), so the lease is a bound on normal
 * operation, not a guarantee: recording is refused once it has elapsed (see recordBase).
 */
export const UPLOAD_LEASE_MS = 2 * 60 * 1000;

/** Purpose: closing must wait because a screenshot upload may still be posting its copy; not a failure. */
export class EvidenceUploadPendingError extends TicketConfigError {
  constructor() {
    super("A screenshot is still being uploaded, so closing is waiting for it and will be retried.");
  }
}

/**
 * Purpose: the post may or may not have reached Discord. The upload fence is deliberately NOT released
 * for it, so closing waits out the lease and then sweeps by label instead of racing a late post.
 */
export class EvidenceSendAmbiguousError extends TicketConfigError {
  constructor() {
    super("The screenshot could not be confirmed as posted. Wait a moment, then upload it again.");
  }
}

const defaultDeps: RecruitmentDeps = {
  listLinks: async (discordUserId) =>
    (await getPlayerLinksForDiscordUserWithTrust({ discordUserId })).map((link) => ({
      playerTag: link.playerTag,
      playerName: link.playerName,
      verified: isPlayerLinkVerifiedForAutorole(link),
      revoked: link.verificationStatus === "REVOKED",
    })),
  isLinked: async (tx, playerTag, discordUserId) =>
    Boolean(
      await tx.playerLink.findFirst({
        where: { playerTag, discordUserId, verificationStatus: { not: "REVOKED" } },
        select: { playerTag: true },
      }),
    ),
  loadEffectiveWeight,
  snapshotWeight: snapshotAndRequireConfirmation,
  commitWeight: commitApprovedWeight,
  now: () => new Date(),
};

const STALE_BUTTON_TEXT = "This control is no longer valid for this ticket.";
const NOT_OPEN_TEXT = "This ticket is not open.";
const HISTORY_PAGE = 100;
/** Pages of channel history one scan may read before it must report that it is incomplete. */
const HISTORY_PAGES = 100;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const DISCORD_UNKNOWN_CHANNEL = 10003;
const DISCORD_UNKNOWN_MESSAGE = 10008;

export type RecruitmentContext = { ticket: Ticket; type: TicketType };

export type EvidenceAttachment = {
  url: string;
  name: string | null;
  contentType: string | null;
  size: number;
};

type EvidenceRef = { channelId: string; messageId: string };

/** Purpose: read a Discord REST error code from an unknown failure. */
function discordErrorCode(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
}

/** Purpose: whether Discord definitively refused a request, so nothing was created. */
function wasRefused(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return discordErrorCode(error) !== null && typeof status === "number" && status >= 400 && status < 500;
}

/** Purpose: accept only Discord-hosted image attachments of a sane size. */
export function validateEvidenceAttachment(attachment: EvidenceAttachment): void {
  let host = "";
  try {
    const url = new URL(attachment.url);
    host = url.protocol === "https:" ? url.hostname : "";
  } catch {
    host = "";
  }
  if (host !== "cdn.discordapp.com" && host !== "media.discordapp.net") {
    throw new TicketConfigError("That file did not come from Discord. Upload the screenshot in the form.");
  }
  const type = String(attachment.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_IMAGE_TYPES.has(type)) {
    throw new TicketConfigError("The base screenshot must be a PNG, JPEG, WebP or GIF image.");
  }
  if (!Number.isFinite(attachment.size) || attachment.size <= 0 || attachment.size > MAX_IMAGE_BYTES) {
    throw new TicketConfigError("The base screenshot must be smaller than 8 MB.");
  }
}

export class TicketRecruitmentService {
  /** Purpose: initialize with injectable storage, environment and collaborators. */
  constructor(
    private readonly db: RecruitmentDb = prisma,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly deps: RecruitmentDeps = defaultDeps,
    private readonly fetchImage: (url: string) => Promise<Buffer> = downloadImage,
    private readonly historyPages: number = HISTORY_PAGES,
  ) {}

  // ---- identity and authorization -------------------------------------------------------------

  /**
   * Purpose: confirm the click is on this ticket's own recruitment controls, by its opener, while it
   * is open and its type still opts in. Every applicant interaction starts here.
   */
  async requireApplicant(input: {
    guild: Guild;
    ticketId: string;
    userId: string;
    channelId: string;
    messageId?: string;
  }): Promise<RecruitmentContext> {
    const { ticket, type } = await this.loadOpenTicket(input);
    if (ticket.openerUserId !== input.userId) throw new TicketConfigError("Only the applicant can use these buttons.");
    if (input.messageId !== undefined && ticket.openingMessageId !== input.messageId) {
      throw new TicketConfigError(STALE_BUTTON_TEXT);
    }
    return { ticket, type };
  }

  /** Purpose: confirm a member is this ticket's staff or an administrator, from freshly read roles. */
  async requireStaff(input: {
    guild: Guild;
    ticketId: string;
    userId: string;
    channelId: string;
  }): Promise<RecruitmentContext> {
    const context = await this.loadOpenTicket(input);
    const member = await input.guild.members.fetch({ user: input.userId, force: true }).catch(() => null);
    if (!member) throw new TicketConfigError("Could not verify your roles. Try again.");
    const authorized =
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      context.ticket.staffRoleIds.some((roleId) => member.roles.cache.has(roleId));
    if (!authorized) throw new TicketConfigError("Only this ticket's staff can review it.");
    return context;
  }

  private async loadOpenTicket(input: { guild: Guild; ticketId: string; channelId: string }): Promise<RecruitmentContext> {
    if (!isTicketOpeningEnabled(this.env)) throw new TicketConfigError("Recruitment tickets are not available yet.");
    const ticket = await this.db.ticket.findFirst({ where: { id: input.ticketId, guildId: input.guild.id } });
    if (!ticket || ticket.channelId !== input.channelId) throw new TicketConfigError(STALE_BUTTON_TEXT);
    if (ticket.status !== "OPEN") throw new TicketConfigError(NOT_OPEN_TEXT);
    const type = await this.db.ticketType.findFirst({ where: { id: ticket.typeId, guildId: input.guild.id } });
    if (!type?.recruitmentEnabled) throw new TicketConfigError("Recruitment is not enabled for this ticket type.");
    return { ticket, type };
  }

  /**
   * Purpose: run a mutation only while the ticket is open, serialized with closing. The conditional
   * write takes the ticket row's lock and is re-evaluated after any competing close commits.
   */
  private async withOpenTicket<T>(ticketId: string, work: (tx: Tables) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (tx) => {
      const locked = await tx.ticket.updateMany({
        where: { id: ticketId, status: "OPEN" },
        data: { updatedAt: this.deps.now() },
      });
      if (locked.count === 0) throw new TicketConfigError(NOT_OPEN_TEXT);
      return work(tx);
    });
  }

  /** Purpose: mark the review panel as needing a refresh, in the same transaction as the change. */
  private async touchPanel(tx: Tables, ticketId: string): Promise<void> {
    await this.touchApplicantChecklist(tx, ticketId);
    await tx.ticketRecruitment.updateMany({
      where: { ticketId, readyAt: { not: null } },
      data: { reviewDirtyAt: this.deps.now() },
    });
  }

  /** Purpose: mark the opening-message checklist stale in the same transaction as applicant or review changes. */
  private async touchApplicantChecklist(tx: Tables, ticketId: string): Promise<void> {
    await tx.ticketRecruitment.updateMany({ where: { ticketId }, data: { checklistDirtyAt: this.deps.now() } });
  }

  // ---- state ------------------------------------------------------------------------------------

  /** Purpose: the ticket's recruitment row and selected accounts, in a stable order. */
  async getState(ticketId: string): Promise<{ recruitment: TicketRecruitment | null; accounts: TicketRecruitmentAccount[] }> {
    const recruitment = await this.db.ticketRecruitment.findUnique({ where: { ticketId } });
    const accounts = recruitment
      ? await this.db.ticketRecruitmentAccount.findMany({
          where: { ticketId },
          orderBy: [{ createdAt: "asc" }, { playerTag: "asc" }],
        })
      : [];
    return { recruitment, accounts };
  }

  /** Purpose: the applicant's currently linked, unrevoked accounts, read fresh. */
  async listApplicantLinks(openerUserId: string): Promise<LinkLite[]> {
    return (await this.deps.listLinks(openerUserId)).filter((link) => !link.revoked);
  }

  // ---- applicant actions ------------------------------------------------------------------------

  /**
   * Purpose: record exactly which linked accounts the applicant intends to join with. Every tag must
   * still be linked to the applicant. The screenshot copy of a dropped account is deleted first and
   * the change is refused if it cannot be, so a reference is never discarded while its image exists.
   */
  async selectAccounts(
    ctx: RecruitmentContext,
    tags: string[],
    guild: Guild,
  ): Promise<{ selected: TicketRecruitmentAccount[] }> {
    const wanted = [...new Set(tags)];
    if (wanted.length === 0) throw new TicketConfigError("Choose at least one account.");
    if (wanted.length > MAX_RECRUITMENT_ACCOUNTS) {
      throw new TicketConfigError(`Choose at most ${MAX_RECRUITMENT_ACCOUNTS} accounts.`);
    }
    const links = await this.listApplicantLinks(ctx.ticket.openerUserId);
    const linkByTag = new Map(links.map((link) => [link.playerTag, link]));
    const missing = wanted.filter((tag) => !linkByTag.has(tag));
    if (missing.length > 0) {
      throw new TicketConfigError(`${missing.join(", ")} is not linked to you. Use Link Account first.`);
    }
    // The selection is a replacement. What to remove is decided from the rows read INSIDE the ticket
    // lock; screenshot copies are deleted outside it (no network call in a transaction), so a read
    // made here is only a plan. If the locked read needs a deletion the plan did not cover, the
    // request is stale and nothing changes.
    const planned = await this.db.ticketRecruitmentAccount.findMany({ where: { ticketId: ctx.ticket.id } });
    const deleted = new Set<string>();
    for (const account of planned) {
      if (wanted.includes(account.playerTag)) continue;
      if (account.baseEvidenceChannelId && account.baseEvidenceMessageId) {
        await this.deleteEvidenceCopy(guild, {
          channelId: account.baseEvidenceChannelId,
          messageId: account.baseEvidenceMessageId,
        });
        deleted.add(`${account.id}:${account.baseEvidenceMessageId}`);
      }
    }
    await this.withOpenTicket(ctx.ticket.id, async (tx) => {
      await tx.ticketRecruitment.upsert({
        where: { ticketId: ctx.ticket.id },
        create: { ticketId: ctx.ticket.id, guildId: ctx.ticket.guildId },
        update: {},
      });
      for (const tag of wanted) {
        if (!(await this.deps.isLinked(tx, tag, ctx.ticket.openerUserId))) {
          throw new TicketConfigError(`${tag} is no longer linked to you. Use Link Account first.`);
        }
      }
      const existing = await tx.ticketRecruitmentAccount.findMany({ where: { ticketId: ctx.ticket.id } });
      const removed = existing.filter((account) => !wanted.includes(account.playerTag));
      for (const account of removed) {
        if (account.baseEvidenceMessageId && !deleted.has(`${account.id}:${account.baseEvidenceMessageId}`)) {
          throw new TicketConfigError("That application changed while you were editing it. Try again.");
        }
      }
      for (const account of removed) {
        const gone = await tx.ticketRecruitmentAccount.deleteMany({
          where: { id: account.id, baseEvidenceMessageId: account.baseEvidenceMessageId },
        });
        if (gone.count === 0) {
          throw new TicketConfigError("That application changed while you were editing it. Try again.");
        }
      }
      const kept = new Set(existing.map((account) => account.playerTag));
      for (const tag of wanted) {
        if (kept.has(tag)) continue;
        try {
          await tx.ticketRecruitmentAccount.create({
            data: { ticketId: ctx.ticket.id, playerTag: tag, playerName: linkByTag.get(tag)?.playerName ?? null },
          });
        } catch (error) {
          // A concurrent identical selection already added it.
          if ((error as { code?: unknown } | null)?.code !== "P2002") throw error;
        }
      }
      // The cap is enforced on what the locked state will hold, not on the request alone.
      const total = await tx.ticketRecruitmentAccount.count({ where: { ticketId: ctx.ticket.id } });
      if (total > MAX_RECRUITMENT_ACCOUNTS) {
        throw new TicketConfigError(`Choose at most ${MAX_RECRUITMENT_ACCOUNTS} accounts.`);
      }
      await this.touchPanel(tx, ctx.ticket.id);
    });
    const { accounts } = await this.getState(ctx.ticket.id);
    return { selected: accounts };
  }

  /**
   * Purpose: save the applicant's clan preferences on the application. Only the supplied fields
   * change, and only the preference columns are written: account rows, their weight/base statuses and
   * revisions, and the ready state are untouched, so no decision is reset. Runs under the open-ticket
   * lock like every mutation, so a closed ticket refuses it. The review panel is marked for an
   * in-place refresh when it already exists.
   */
  async savePreferences(
    ctx: RecruitmentContext,
    patch: { preferredType?: unknown; familyFriendlyRequired?: boolean },
  ): Promise<{ preferredType: ApplicantBlacklistPreference | null; familyFriendlyRequired: boolean | null }> {
    const data: { preferredType?: ApplicantBlacklistPreference; familyFriendlyRequired?: boolean } = {};
    if (patch.preferredType !== undefined) {
      const value = String(patch.preferredType ?? "").trim().toUpperCase();
      const parsed = value === "NONE" ? "NONE" : parseBlacklistType(value);
      if (!parsed) throw new TicketConfigError("Choose type A, B, C or No preference.");
      data.preferredType = parsed;
    }
    if (patch.familyFriendlyRequired !== undefined) {
      if (typeof patch.familyFriendlyRequired !== "boolean") throw new TicketConfigError("Choose an option.");
      data.familyFriendlyRequired = patch.familyFriendlyRequired;
    }
    if (Object.keys(data).length === 0) throw new TicketConfigError("Choose an option.");
    return this.withOpenTicket(ctx.ticket.id, async (tx) => {
      const stamp = { ...data, preferencesUpdatedAt: this.deps.now() };
      const row = await tx.ticketRecruitment.upsert({
        where: { ticketId: ctx.ticket.id },
        create: { ticketId: ctx.ticket.id, guildId: ctx.ticket.guildId, ...stamp },
        update: stamp,
      });
      await this.touchPanel(tx, ctx.ticket.id);
      return {
        preferredType: row.preferredType === "NONE" ? "NONE" : parseBlacklistType(row.preferredType),
        familyFriendlyRequired: row.familyFriendlyRequired ?? null,
      };
    });
  }

  /** Purpose: require one of the applicant's selected accounts that is still linked to them. */
  private async requireSelected(ctx: RecruitmentContext, playerTag: string): Promise<TicketRecruitmentAccount> {
    const account = await this.db.ticketRecruitmentAccount.findFirst({
      where: { ticketId: ctx.ticket.id, playerTag },
    });
    if (!account) throw new TicketConfigError("Select that account first with the Accounts button.");
    const links = await this.listApplicantLinks(ctx.ticket.openerUserId);
    if (!links.some((link) => link.playerTag === playerTag)) {
      throw new TicketConfigError(`${playerTag} is no longer linked to you.`);
    }
    return account;
  }

  /** Purpose: store a claimed weight as a new pending revision; effective weight is untouched. */
  async submitWeight(ctx: RecruitmentContext, playerTag: string, input: string): Promise<TicketRecruitmentAccount> {
    const parsed = parseClaimedWeight(input);
    if (!parsed.ok) throw new TicketConfigError(parsed.error);
    const account = await this.requireSelected(ctx, playerTag);
    await this.withOpenTicket(ctx.ticket.id, async (tx) => {
      if (!(await this.deps.isLinked(tx, playerTag, ctx.ticket.openerUserId))) {
        throw new TicketConfigError(`${playerTag} is no longer linked to you.`);
      }
      const saved = await tx.ticketRecruitmentAccount.updateMany({
        where: { id: account.id },
        data: {
          claimedWeight: parsed.weight,
          weightRevision: { increment: 1 },
          weightStatus: "PENDING",
          weightReasons: [],
          weightNote: null,
          weightDecidedByUserId: null,
          weightDecidedAt: null,
        },
      });
      if (saved.count === 0) throw new TicketConfigError("That account was removed from your application.");
      await this.touchPanel(tx, ctx.ticket.id);
    });
    return this.requireAccount(account.id);
  }

  /**
   * Purpose: record a new base screenshot revision from an already relayed copy. The previous copy is
   * deleted first and the submission refused if that fails, so no reference is dropped while its image
   * exists. The caller deletes the new copy when this throws.
   */
  async recordBase(
    ctx: RecruitmentContext,
    guild: Guild,
    playerTag: string,
    evidence: EvidenceRef,
    uploadToken?: string,
  ): Promise<TicketRecruitmentAccount> {
    const account = await this.requireSelected(ctx, playerTag);
    const previous =
      account.baseEvidenceChannelId && account.baseEvidenceMessageId
        ? { channelId: account.baseEvidenceChannelId, messageId: account.baseEvidenceMessageId }
        : null;
    if (previous) await this.deleteEvidenceCopy(guild, previous);
    await this.withOpenTicket(ctx.ticket.id, async (tx) => {
      if (uploadToken !== undefined) {
        // Only the upload that still holds the fence may record; one that outlived its lease may
        // already have been swept, so its copy is removed by the caller instead.
        const released = await tx.ticketRecruitment.updateMany({
          where: {
            ticketId: ctx.ticket.id,
            uploadToken,
            // Ownership alone is not enough: an upload past its lease may already have been swept past.
            uploadStartedAt: { gt: new Date(this.deps.now().getTime() - UPLOAD_LEASE_MS) },
          },
          data: { uploadToken: null, uploadStartedAt: null },
        });
        if (released.count === 0) throw new TicketConfigError("That upload took too long and was dropped. Upload it again.");
      }
      if (!(await this.deps.isLinked(tx, playerTag, ctx.ticket.openerUserId))) {
        throw new TicketConfigError(`${playerTag} is no longer linked to you.`);
      }
      const saved = await tx.ticketRecruitmentAccount.updateMany({
        where: { id: account.id, baseEvidenceMessageId: previous?.messageId ?? null },
        data: {
          baseRevision: { increment: 1 },
          baseStatus: "PENDING",
          baseReasons: [],
          baseNote: null,
          baseDecidedByUserId: null,
          baseDecidedAt: null,
          baseEvidenceChannelId: evidence.channelId,
          baseEvidenceMessageId: evidence.messageId,
        },
      });
      if (saved.count === 0) throw new TicketConfigError("That submission changed while it was uploading. Try again.");
      await this.touchPanel(tx, ctx.ticket.id);
    });
    return this.requireAccount(account.id);
  }

  /**
   * Purpose: take the durable in-flight fence for one screenshot upload, before anything is downloaded
   * or posted. While it is held (and fresh) closing waits instead of sweeping, and a second upload for
   * the ticket is refused. Returns the token the upload must present when it records or abandons.
   */
  async beginUpload(ctx: RecruitmentContext): Promise<string> {
    const token = `${ctx.ticket.id}:${this.deps.now().getTime()}:${Math.random().toString(36).slice(2, 10)}`;
    await this.withOpenTicket(ctx.ticket.id, async (tx) => {
      const row = await tx.ticketRecruitment.upsert({
        where: { ticketId: ctx.ticket.id },
        create: { ticketId: ctx.ticket.id, guildId: ctx.ticket.guildId },
        update: {},
      });
      const held = row.uploadToken && row.uploadStartedAt && this.fenceIsFresh(row.uploadStartedAt);
      if (held) throw new TicketConfigError("A screenshot is already uploading. Try again in a moment.");
      await tx.ticketRecruitment.updateMany({
        where: { ticketId: ctx.ticket.id },
        data: { uploadToken: token, uploadStartedAt: this.deps.now() },
      });
    });
    return token;
  }

  /** Purpose: release the fence without recording; safe to repeat and safe after it was recorded. */
  async endUpload(ticketId: string, token: string): Promise<void> {
    await this.db.ticketRecruitment.updateMany({
      where: { ticketId, uploadToken: token },
      data: { uploadToken: null, uploadStartedAt: null },
    });
  }

  private fenceIsFresh(startedAt: Date): boolean {
    return this.deps.now().getTime() - startedAt.getTime() < UPLOAD_LEASE_MS;
  }

  /** Purpose: the revision a base screenshot will have once recorded, used to label its copy. */
  async nextBaseRevision(ctx: RecruitmentContext, playerTag: string): Promise<number> {
    return (await this.requireSelected(ctx, playerTag)).baseRevision + 1;
  }

  /**
   * Purpose: the applicant says they are finished. Every selected account needs a weight and a base
   * that are pending or approved. Returns whether this is the first time.
   */
  async markReady(ctx: RecruitmentContext): Promise<{ firstTime: boolean }> {
    return this.withOpenTicket(ctx.ticket.id, async (tx) => {
      const recruitment = await tx.ticketRecruitment.findUnique({ where: { ticketId: ctx.ticket.id } });
      const accounts = await tx.ticketRecruitmentAccount.findMany({ where: { ticketId: ctx.ticket.id } });
      if (accounts.length === 0) throw new TicketConfigError("Choose the accounts you are joining with first.");
      const incomplete: string[] = [];
      const preference = recruitment?.preferredType;
      const hasValidBlacklistPreference = Boolean(parseBlacklistType(preference)) || preference === "NONE";
      if (!recruitment?.readyAt && !hasValidBlacklistPreference) {
        incomplete.push("BL preference: choose type A, B or C, or choose No preference in Preferences");
      }
      for (const account of accounts) {
        if (!(await this.deps.isLinked(tx, account.playerTag, ctx.ticket.openerUserId))) {
          incomplete.push(`${account.playerTag}: no longer linked to you`);
          continue;
        }
        const missing = [
          ["NONE", "REJECTED"].includes(account.weightStatus) ? "weight" : null,
          ["NONE", "REJECTED"].includes(account.baseStatus) ? "base screenshot" : null,
        ].filter(Boolean);
        if (missing.length > 0) incomplete.push(`${account.playerTag}: needs ${missing.join(" and ")}`);
      }
      if (incomplete.length > 0) {
        throw new TicketConfigError(`Not ready yet:\n${incomplete.map((line) => `• ${line}`).join("\n")}`);
      }
      const first = await tx.ticketRecruitment.updateMany({
        where: { ticketId: ctx.ticket.id, readyAt: null },
        data: { readyAt: this.deps.now() },
      });
      await this.touchPanel(tx, ctx.ticket.id);
      return { firstTime: first.count > 0 };
    });
  }

  // ---- rep decisions ----------------------------------------------------------------------------

  /** Purpose: load one account for a rep, checked against the ticket and the revision they were shown. */
  async loadForDecision(ctx: RecruitmentContext, accountId: string): Promise<TicketRecruitmentAccount> {
    const account = await this.db.ticketRecruitmentAccount.findFirst({ where: { id: accountId, ticketId: ctx.ticket.id } });
    if (!account) throw new TicketConfigError("That account was removed from this application.");
    const recruitment = await this.db.ticketRecruitment.findUnique({ where: { ticketId: ctx.ticket.id } });
    if (!recruitment?.readyAt) throw new TicketConfigError("The applicant has not marked this application ready.");
    return account;
  }

  /** Purpose: how the claim relates to what existing precedence resolves, for the reviewing rep. */
  async conflictFor(guildId: string, account: TicketRecruitmentAccount): Promise<WeightConflict | null> {
    if (account.claimedWeight === null) return null;
    const effective = await this.deps.loadEffectiveWeight({ guildId, playerTag: account.playerTag });
    return describeWeightConflict({ claimedWeight: account.claimedWeight, ...effective });
  }

  /**
   * Purpose: apply one rep decision to the exact submission the rep was shown. Authorization, linkage
   * and the screenshot are re-checked now, not trusted from the click. A weight approval is one atomic
   * unit with the weight write: the claim is marked approved inside the same transaction as the
   * deferment and fallback weight, so a failed write leaves the claim pending and the weight
   * unchanged, and a duplicate or stale approval writes nothing. A weight that crosses an existing
   * entry needs `acknowledgedToken` matching the entries as they are now.
   */
  async decide(input: {
    ctx: RecruitmentContext;
    guild: Guild;
    actorId: string;
    accountId: string;
    component: ClaimComponent;
    revision: number;
    decision: "APPROVE" | "REJECT";
    reasons?: string[];
    note?: string | null;
    channelId: string | null;
    /** Required to approve a weight. */
    cocService?: Pick<CoCService, "getPlayerRaw">;
    acknowledgedToken?: string | null;
  }): Promise<TicketRecruitmentAccount> {
    const { component } = input;
    // Fresh: the ticket must still be open and the actor still staff.
    const ctx = await this.requireStaff({
      guild: input.guild,
      ticketId: input.ctx.ticket.id,
      userId: input.actorId,
      channelId: input.ctx.ticket.channelId ?? "",
    });
    const account = await this.loadForDecision(ctx, input.accountId);
    const current =
      component === "weight"
        ? { status: account.weightStatus, revision: account.weightRevision }
        : { status: account.baseStatus, revision: account.baseRevision };
    const verdict = evaluateDecision(current, {
      component,
      expectedRevision: input.revision,
      decision: input.decision,
      reasons: input.reasons,
      note: input.note,
    });
    if (!verdict.ok) throw new TicketConfigError(describeDecisionError(verdict.error));

    const now = this.deps.now();
    const decided = (kind: "weight" | "base") =>
      kind === "weight"
        ? { weightStatus: verdict.status, weightReasons: verdict.reasons, weightNote: verdict.note, weightDecidedByUserId: input.actorId, weightDecidedAt: now }
        : { baseStatus: verdict.status, baseReasons: verdict.reasons, baseNote: verdict.note, baseDecidedByUserId: input.actorId, baseDecidedAt: now };

    if (component === "weight" && verdict.status === "APPROVED") {
      return this.approveWeight(input, ctx, account, decided("weight"));
    }

    let evidence: { messageId: string } | null = null;
    if (component === "base" && verdict.status === "APPROVED") {
      if (!account.baseEvidenceChannelId || !account.baseEvidenceMessageId) {
        throw new TicketConfigError("There is no screenshot to approve. Ask the applicant to upload it again.");
      }
      const message = await this.readEvidenceCopy(input.guild, {
        channelId: account.baseEvidenceChannelId,
        messageId: account.baseEvidenceMessageId,
      });
      if (!message) {
        throw new TicketConfigError("The screenshot is no longer in the ticket. Ask the applicant to upload it again.");
      }
      evidence = { messageId: account.baseEvidenceMessageId };
    }
    await this.withOpenTicket(ctx.ticket.id, async (tx) => {
      if (verdict.status === "APPROVED" && !(await this.deps.isLinked(tx, account.playerTag, ctx.ticket.openerUserId))) {
        throw new TicketConfigError(`${account.playerTag} is no longer linked to the applicant, so nothing was approved.`);
      }
      const changed = await tx.ticketRecruitmentAccount.updateMany({
        where:
          component === "weight"
            ? { id: account.id, weightRevision: input.revision, weightStatus: "PENDING" }
            : {
                id: account.id,
                baseRevision: input.revision,
                baseStatus: "PENDING",
                ...(evidence ? { baseEvidenceMessageId: evidence.messageId } : {}),
              },
        data: decided(component),
      });
      if (changed.count === 0) throw new TicketConfigError(describeDecisionError("stale"));
      await this.touchPanel(tx, ctx.ticket.id);
    });
    dozzleLog.info(
      `[ticket-recruitment] event=${component}_${verdict.status.toLowerCase()} ticket=${ctx.ticket.id} actor=${input.actorId}`,
    );
    return this.requireAccount(account.id);
  }

  /** Purpose: record only a confirmed, authorized welcome send for an opted-in recruitment ticket. */
  async recordWelcome(input: {
    ticketId: string;
    guildId: string;
    channelId: string;
    clanId: number;
    clanTag: string;
    abbreviation: string;
    messageId: string;
    actorId: string;
    sentAt: Date;
  }): Promise<boolean> {
    if (!input.messageId || !input.clanTag || !input.abbreviation.trim()) return false;
    // Ordinary ticket welcomes are not recruitment events and must not take the ticket write lock.
    const initialTicket = await this.db.ticket.findFirst({
      where: { id: input.ticketId, guildId: input.guildId, channelId: input.channelId, status: "OPEN" },
      select: { typeId: true },
    });
    if (!initialTicket) return false;
    if (await this.db.ticketRecruitmentWelcome.findUnique({ where: { messageId: input.messageId } })) return false;
    const initialType = await this.db.ticketType.findFirst({ where: { id: initialTicket.typeId, guildId: input.guildId } });
    if (!initialType?.recruitmentEnabled) return false;
    return this.withOpenTicket(input.ticketId, async (tx) => {
      const ticket = await tx.ticket.findFirst({
        where: { id: input.ticketId, guildId: input.guildId },
        select: { typeId: true, channelId: true },
      });
      if (!ticket || ticket.channelId !== input.channelId) return false;
      const type = await tx.ticketType.findFirst({ where: { id: ticket.typeId, guildId: input.guildId } });
      if (!type?.recruitmentEnabled) return false;
      await tx.ticketRecruitment.upsert({
        where: { ticketId: input.ticketId },
        create: { ticketId: input.ticketId, guildId: input.guildId },
        update: {},
      });
      if (await tx.ticketRecruitmentWelcome.findUnique({ where: { messageId: input.messageId } })) return false;
      try {
        await tx.ticketRecruitmentWelcome.create({
          data: {
            ticketId: input.ticketId,
            guildId: input.guildId,
            clanId: input.clanId,
            clanTag: input.clanTag,
            abbreviation: input.abbreviation.trim().toUpperCase(),
            messageId: input.messageId,
            actorDiscordUserId: input.actorId,
            sentAt: input.sentAt,
          },
        });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === "P2002") return false;
        throw error;
      }
      await this.touchPanel(tx, input.ticketId);
      return true;
    });
  }

  /** Purpose: approve a weight claim and write the weight as one unit (see `decide`). */
  private async approveWeight(
    input: Parameters<TicketRecruitmentService["decide"]>[0],
    ctx: RecruitmentContext,
    account: TicketRecruitmentAccount,
    approved: Prisma.TicketRecruitmentAccountUpdateManyMutationInput,
  ): Promise<TicketRecruitmentAccount> {
    if (account.claimedWeight === null) throw new TicketConfigError("There is no claimed weight to approve.");
    if (!input.cocService) throw new TicketConfigError("Weights cannot be approved right now.");
    const links = await this.listApplicantLinks(ctx.ticket.openerUserId);
    if (!links.some((link) => link.playerTag === account.playerTag)) {
      throw new TicketConfigError(`${account.playerTag} is no longer linked to the applicant, so nothing was approved.`);
    }
    // Throws WeightConflictUnconfirmedError until the rep has confirmed the entry they were shown.
    const snapshot = await this.deps.snapshotWeight({
      guildId: ctx.ticket.guildId,
      channelId: input.channelId,
      playerTag: account.playerTag,
      claimedWeight: account.claimedWeight,
      acknowledgedToken: input.acknowledgedToken,
    });
    const result = await this.deps.commitWeight({
      guildId: ctx.ticket.guildId,
      channelId: input.channelId,
      playerTag: account.playerTag,
      weight: account.claimedWeight,
      cocService: input.cocService,
      expected: snapshot.version,
      guard: async (tx) => {
        const open = await tx.ticket.updateMany({
          where: { id: ctx.ticket.id, status: "OPEN" },
          data: { updatedAt: this.deps.now() },
        });
        if (open.count === 0) return "ticket_not_open";
        if (!(await this.deps.isLinked(tx, account.playerTag, ctx.ticket.openerUserId))) return "not_linked";
        const claimed = await tx.ticketRecruitmentAccount.updateMany({
          where: {
            id: account.id,
            weightRevision: input.revision,
            weightStatus: "PENDING",
            claimedWeight: account.claimedWeight,
          },
          data: approved,
        });
        if (claimed.count === 0) return "stale";
        await this.touchPanel(tx, ctx.ticket.id);
        return null;
      },
    });
    if (!result.ok) {
      if (result.error === "declined") {
        throw new TicketConfigError(
          result.reason === "stale"
            ? describeDecisionError("stale")
            : result.reason === "not_linked"
              ? `${account.playerTag} is no longer linked to the applicant, so nothing was approved.`
              : result.reason === "ticket_not_open"
                ? NOT_OPEN_TEXT
                : describeCommitError("declined"),
        );
      }
      throw new TicketConfigError(describeCommitError(result.error));
    }
    dozzleLog.info(`[ticket-recruitment] event=weight_approved ticket=${ctx.ticket.id} actor=${input.actorId}`);
    return this.requireAccount(account.id);
  }

  private async requireAccount(id: string): Promise<TicketRecruitmentAccount> {
    const account = await this.db.ticketRecruitmentAccount.findFirst({ where: { id } });
    if (!account) throw new TicketConfigError("That account was removed from this application.");
    return account;
  }

  // ---- the review panel -------------------------------------------------------------------------

  /** Purpose: edit only the checklist embed on the opening message and re-render if state changed mid-edit. */
  async syncApplicantChecklist(guild: Guild, ticketId: string): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      const rendered = await this.renderApplicantChecklist(guild, ticketId);
      if (!rendered) return;
      const { ticket, channel, checklist, recruitment, fingerprint } = rendered;
      let opening: Message;
      try {
        opening = await channel.messages.fetch(ticket.openingMessageId!);
      } catch (error) {
        if (discordErrorCode(error) === DISCORD_UNKNOWN_MESSAGE) return;
        throw error;
      }
      if (opening.author?.id !== channel.client?.user?.id) return;
      const embeds = opening.embeds.map((embed) =>
        EmbedBuilder.from(typeof (embed as { toJSON?: unknown }).toJSON === "function" ? embed.toJSON() : (embed as any)),
      );
      const checklistIndex = embeds.findIndex((embed) => embed.toJSON().title === APPLICANT_CHECKLIST_FIELD);
      if (checklistIndex >= 0) embeds[checklistIndex] = checklist;
      else embeds.push(checklist);
      // Remove the legacy field-based version introduced in the initial rollout without changing other intro fields.
      for (const embed of embeds) {
        const fields = embed.toJSON().fields ?? [];
        if (fields.some((field) => field.name === APPLICANT_CHECKLIST_FIELD)) {
          embed.setFields(fields.filter((field) => field.name !== APPLICANT_CHECKLIST_FIELD));
        }
      }
      if (!openingEmbedsFitDiscord(embeds)) {
        throw new TicketConfigError(
          "This recruitment ticket's custom intro leaves too little room for its checklist. An administrator must shorten the intro embeds before applicants can open this type.",
        );
      }
      try {
        await opening.edit({ embeds, allowedMentions: { parse: [] } });
      } catch (error) {
        await this.db.ticketRecruitment.updateMany({ where: { ticketId }, data: { checklistDirtyAt: this.deps.now() } });
        throw error;
      }
      await this.db.ticketRecruitment.updateMany({
        where: { ticketId, checklistDirtyAt: recruitment?.checklistDirtyAt ?? null },
        data: { checklistDirtyAt: null },
      });
      const after = await this.renderApplicantChecklist(guild, ticketId);
      if (!after || after.fingerprint === fingerprint) return;
      // A later concurrent renderer may have cleared the marker after reading the same stale view.
      // Preserve a durable retry signal even when this bounded loop reaches its final round.
      await this.db.ticketRecruitment.updateMany({ where: { ticketId }, data: { checklistDirtyAt: this.deps.now() } });
    }
  }

  private async renderApplicantChecklist(guild: Guild, ticketId: string) {
    const ticket = await this.db.ticket.findFirst({ where: { id: ticketId, guildId: guild.id } });
    if (!ticket || ticket.status !== "OPEN" || !ticket.channelId || !ticket.openingMessageId) return;
    const { recruitment, accounts } = await this.getState(ticketId);
    const welcomes = recruitment
      ? await this.db.ticketRecruitmentWelcome.findMany({
          where: { ticketId, guildId: guild.id },
          orderBy: [{ sentAt: "asc" }, { messageId: "asc" }],
          select: { abbreviation: true },
        })
      : [];
    const channel = (await guild.channels.fetch(ticket.channelId).catch(() => null)) as TextChannel | null;
    if (!channel || channel.guildId !== guild.id) return;
    const checklist = buildApplicantChecklist({
      ticket: { number: ticket.number },
      recruitment: recruitment ?? { readyAt: null, preferredType: null, familyFriendlyRequired: null },
      accounts,
      welcomes,
    });
    return { ticket, channel, checklist, recruitment, fingerprint: JSON.stringify(checklist.toJSON()) };
  }

  /** Purpose: keep a display failure from undoing the already committed applicant or review change. */
  async syncApplicantChecklistSafely(guild: Guild, ticketId: string): Promise<void> {
    try {
      await this.syncApplicantChecklist(guild, ticketId);
    } catch (error) {
      dozzleLog.warn(`[ticket-recruitment] event=checklist_sync_failed ticket=${ticketId} ${describeTicketError(error)}`);
    }
  }

  /** Purpose: open tickets whose applicant checklist could not be refreshed before a restart. */
  async checklistsNeedingSync(limit: number): Promise<Array<{ ticketId: string; guildId: string }>> {
    const rows = await this.db.ticketRecruitment.findMany({
      where: {
        ...platformGuildAccess.guildFilter(),
        checklistDirtyAt: { not: null },
        settledAt: null,
        ticket: { is: { status: "OPEN" } },
      },
      take: limit,
    });
    return rows.map((row) => ({ ticketId: row.ticketId, guildId: row.guildId }));
  }

  /**
   * Purpose: keep the single review panel current. It is posted once, when the applicant first
   * finishes, and edited in place afterwards. Safe to call repeatedly, concurrently and after a
   * restart: posting is claimed with a pending marker, an unrecorded send is found by its footer
   * before another is made, and a change made while rendering triggers another render.
   */
  async syncReviewPanel(guild: Guild, ticketId: string): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      const rendered = await this.renderReviewPanel(guild, ticketId);
      if (!rendered) return;
      const { channel, payload, ticket, recruitment, fingerprint } = rendered;
      if (recruitment.reviewMessageId) {
        let existing: Message | null = null;
        try {
          existing = await channel.messages.fetch(recruitment.reviewMessageId);
        } catch (error) {
          if (discordErrorCode(error) !== DISCORD_UNKNOWN_MESSAGE) throw error;
        }
        if (!existing) {
          // Deleted: forget it and post a fresh one (without another ping) on the next round.
          await this.db.ticketRecruitment.updateMany({
            where: { ticketId, reviewMessageId: recruitment.reviewMessageId },
            data: { reviewMessageId: null, reviewChannelId: null },
          });
          continue;
        }
        await existing.edit(payload);
      } else if (!(await this.postReviewPanel(guild, channel, ticket, recruitment, payload))) {
        return;
      }
      // Delivered: clear the dirty mark unless something changed after it was read.
      await this.db.ticketRecruitment.updateMany({
        where: { ticketId, reviewDirtyAt: recruitment.reviewDirtyAt },
        data: { reviewDirtyAt: null },
      });
      const after = await this.renderReviewPanel(guild, ticketId);
      if (!after || after.fingerprint === fingerprint) return;
    }
  }

  private async renderReviewPanel(guild: Guild, ticketId: string) {
    const ticket = await this.db.ticket.findFirst({ where: { id: ticketId, guildId: guild.id } });
    if (!ticket || ticket.status !== "OPEN" || !ticket.channelId) return null;
    const { recruitment, accounts } = await this.getState(ticketId);
    if (!recruitment?.readyAt) return null;
    const channel = (await guild.channels.fetch(ticket.channelId).catch(() => null)) as TextChannel | null;
    if (!channel) return null;
    const links = await this.listApplicantLinks(ticket.openerUserId);
    const conflicts = new Map<string, WeightConflict | null>();
    for (const account of accounts) {
      if (needsReview(account.weightStatus) && account.claimedWeight !== null) {
        conflicts.set(account.playerTag, await this.conflictFor(ticket.guildId, account).catch(() => null));
      }
    }
    const evidenceLinks = new Map(
      accounts.map((account) => [
        account.playerTag,
        account.baseEvidenceChannelId && account.baseEvidenceMessageId
          ? `https://discord.com/channels/${guild.id}/${account.baseEvidenceChannelId}/${account.baseEvidenceMessageId}`
          : null,
      ]),
    );
    const type = await this.db.ticketType.findFirst({ where: { id: ticket.typeId } });
    const payload = buildReviewPanel({
      ticket: { id: ticket.id, number: ticket.number, openerUserId: ticket.openerUserId, typeLabel: type?.label ?? "Ticket" },
      recruitment,
      accounts,
      evidenceLinks,
      conflicts,
      verified: new Map(links.map((link) => [link.playerTag, link.verified])),
    });
    const fingerprint = JSON.stringify([
      payload.embeds.map((embed) => embed.toJSON()),
      payload.components.map((row) => row.toJSON()),
    ]);
    return { channel, payload, ticket, recruitment, fingerprint };
  }

  /**
   * Purpose: post the panel once. The attempt is claimed first (and the one allowed ping recorded
   * with it), an unconfirmed earlier attempt is searched for before anything is sent, and nothing is
   * posted while that search cannot cover the whole channel. Returns whether the panel now exists.
   */
  private async postReviewPanel(
    guild: Guild,
    channel: TextChannel,
    ticket: Ticket,
    recruitment: TicketRecruitment,
    payload: ReturnType<typeof buildReviewPanel>,
  ): Promise<boolean> {
    const now = this.deps.now();
    const stale = new Date(now.getTime() - PANEL_SETTLE_MS);
    const claimed = await this.db.ticketRecruitment.updateMany({
      where: {
        ticketId: ticket.id,
        reviewMessageId: null,
        OR: [{ reviewRequestedAt: null }, { reviewRequestedAt: { lt: stale } }],
      },
      data: { reviewRequestedAt: now, reviewNotifiedAt: recruitment.reviewNotifiedAt ?? now },
    });
    if (claimed.count === 0) return false;

    if (recruitment.reviewRequestedAt) {
      const found = await this.findReviewPanel(channel, ticket.number);
      if (found) {
        await this.db.ticketRecruitment.updateMany({
          where: { ticketId: ticket.id },
          data: { reviewMessageId: found.id, reviewChannelId: channel.id, reviewRequestedAt: null },
        });
        await found.edit(payload);
        return true;
      }
    }
    // Only the very first post may ping, and only the roles the type already configures.
    const ping = recruitment.reviewNotifiedAt === null;
    const type = await this.db.ticketType.findFirst({ where: { id: ticket.typeId } });
    const roles = ping ? await guild.roles.fetch() : null;
    const mentionRoleIds = ping ? (type?.mentionRoleIds ?? []).filter((roleId) => roles?.has(roleId)) : [];
    let message: Message;
    try {
      message = await channel.send({
        ...payload,
        content: mentionRoleIds.length > 0 ? mentionRoleIds.map((id) => `<@&${id}>`).join(" ") : undefined,
        allowedMentions: { parse: [], roles: mentionRoleIds },
      });
    } catch (error) {
      if (wasRefused(error)) {
        // Nothing was posted, so the attempt (and its ping) did not happen.
        await this.db.ticketRecruitment.updateMany({
          where: { ticketId: ticket.id, reviewMessageId: null },
          data: { reviewRequestedAt: null, reviewNotifiedAt: recruitment.reviewNotifiedAt },
        });
      }
      throw error;
    }
    await this.db.ticketRecruitment.updateMany({
      where: { ticketId: ticket.id },
      data: { reviewMessageId: message.id, reviewChannelId: channel.id, reviewRequestedAt: null },
    });
    return true;
  }

  /** Purpose: find the bot's panel for a ticket anywhere in the channel's history. */
  private async findReviewPanel(channel: TextChannel, number: number): Promise<Message | null> {
    const botId = channel.client?.user?.id;
    let found: Message | null = null;
    const scan = await this.scanHistory(channel, (message) => {
      if (!found && message.author?.id === botId && message.embeds?.some((embed) => embed.footer?.text === reviewFooter(number))) {
        found = message;
      }
    });
    if (!found && !scan.complete) {
      throw new TicketConfigError("The review panel could not be searched for in this long ticket. It will be retried.");
    }
    return found;
  }

  /** Purpose: refresh the panel without letting a Discord failure undo a saved change. */
  async syncReviewPanelSafely(guild: Guild, ticketId: string): Promise<void> {
    try {
      await this.syncReviewPanel(guild, ticketId);
    } catch (error) {
      dozzleLog.warn(`[ticket-recruitment] event=panel_sync_failed ticket=${ticketId} ${describeTicketError(error)}`);
    }
  }

  /**
   * Purpose: tickets whose panel was never delivered or is behind (for example after a restart
   * mid-post or mid-edit). Recovery refreshes them.
   */
  async panelsNeedingSync(limit: number): Promise<Array<{ ticketId: string; guildId: string }>> {
    const rows = await this.db.ticketRecruitment.findMany({
      where: {
        ...platformGuildAccess.guildFilter(),
        readyAt: { not: null },
        settledAt: null,
        // A soft-closed ticket takes no applicant changes; its panel is refreshed again once reopened.
        ticket: { is: { status: "OPEN" } },
        OR: [{ reviewMessageId: null }, { reviewDirtyAt: { not: null } }],
      },
      take: limit,
    });
    return rows.map((row) => ({ ticketId: row.ticketId, guildId: row.guildId }));
  }

  // ---- temporary screenshot copies ----------------------------------------------------------------

  /**
   * Purpose: copy an uploaded screenshot into the ticket channel as the bot's own message, so it can
   * be deleted when the ticket closes. The bytes pass through memory only; nothing is stored by Dusk.
   * Refused once the ticket is no longer open, so nothing is posted during closure.
   */
  async relayEvidence(
    channel: TextChannel,
    attachment: EvidenceAttachment,
    label: { number: number; playerTag: string; revision: number; ticketId?: string; uploadToken?: string },
  ): Promise<Message> {
    validateEvidenceAttachment(attachment);
    if (label.ticketId) {
      const open = await this.db.ticket.findFirst({ where: { id: label.ticketId, status: "OPEN" } });
      if (!open) throw new TicketConfigError(NOT_OPEN_TEXT);
    }
    const data = await this.fetchImage(attachment.url);
    if (data.length === 0 || data.length > MAX_IMAGE_BYTES) {
      throw new TicketConfigError("The base screenshot must be smaller than 8 MB.");
    }
    if (label.ticketId && label.uploadToken) {
      // Last check before posting: the fence must still be ours and fresh, or closing may have moved on.
      const row = await this.db.ticketRecruitment.findUnique({ where: { ticketId: label.ticketId } });
      if (!row || row.uploadToken !== label.uploadToken || !row.uploadStartedAt || !this.fenceIsFresh(row.uploadStartedAt)) {
        throw new TicketConfigError("That upload took too long and was dropped. Upload it again.");
      }
    }
    const extension = String(attachment.contentType).split("/")[1]?.split(";")[0]?.replace("jpeg", "jpg") || "png";
    try {
      return await channel.send({
        content: evidenceLabel(label.number, label.playerTag, label.revision),
        files: [{ attachment: data, name: `base-${label.revision}.${extension}` }],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      dozzleLog.warn(`[ticket-recruitment] event=evidence_send_ambiguous ${describeTicketError(error)}`);
      throw new EvidenceSendAmbiguousError();
    }
  }

  /**
   * Purpose: read one recorded copy. Returns null only when Discord says the channel or message does
   * not exist; any other failure is thrown, so an API error is never taken for a deletion.
   */
  async readEvidenceCopy(guild: Guild, ref: EvidenceRef): Promise<Message | null> {
    let channel: TextChannel | null;
    try {
      channel = (await guild.channels.fetch(ref.channelId)) as TextChannel | null;
    } catch (error) {
      if (discordErrorCode(error) === DISCORD_UNKNOWN_CHANNEL) return null;
      throw error;
    }
    if (!channel) return null;
    if (!channel.messages?.fetch) throw new TicketConfigError("The screenshot's channel could not be checked.");
    try {
      return await channel.messages.fetch(ref.messageId);
    } catch (error) {
      if (discordErrorCode(error) === DISCORD_UNKNOWN_MESSAGE) return null;
      throw error;
    }
  }

  /** Purpose: delete one recorded copy; one that is genuinely gone counts as deleted, an API error does not. */
  async deleteEvidenceCopy(guild: Guild, ref: EvidenceRef): Promise<void> {
    const message = await this.readEvidenceCopy(guild, ref);
    if (!message) return;
    try {
      await message.delete();
    } catch (error) {
      if (discordErrorCode(error) !== DISCORD_UNKNOWN_MESSAGE) throw error;
    }
  }

  /** Purpose: read a channel's history newest first, reporting whether it was read to the beginning. */
  private async scanHistory(
    channel: TextChannel,
    visit: (message: Message) => Promise<void> | void,
  ): Promise<{ complete: boolean }> {
    let before: string | undefined;
    for (let page = 0; page < this.historyPages; page += 1) {
      const batch = await channel.messages.fetch({ limit: HISTORY_PAGE, ...(before ? { before } : {}) });
      if (batch.size === 0) return { complete: true };
      let oldest: bigint | null = null;
      for (const message of [...batch.values()]) {
        await visit(message);
        const id = BigInt(message.id);
        if (oldest === null || id < oldest) oldest = id;
      }
      if (batch.size < HISTORY_PAGE) return { complete: true };
      before = String(oldest);
    }
    return { complete: false };
  }

  /**
   * Purpose: delete every temporary screenshot copy in a ticket before it is archived and deleted:
   * the recorded ones, then any unrecorded one found by its label. A reference is cleared only after
   * its copy is confirmed gone. Throws, leaving the rest in place to retry, on any deletion error or
   * if the history scan could not reach the start of the channel, so closing is never reported
   * complete over a screenshot that may remain.
   */
  async cleanupEvidence(guild: Guild, ticket: Ticket, channel: TextChannel): Promise<number> {
    const { recruitment, accounts } = await this.getState(ticket.id);
    if (!recruitment) return 0;
    if (recruitment.uploadToken) {
      // An upload that began before closing may still post its copy; wait for it or its lease. Once
      // the lease passed it is abandoned (its record step is then refused) and the sweep finds the copy.
      if (recruitment.uploadStartedAt && this.fenceIsFresh(recruitment.uploadStartedAt)) {
        throw new EvidenceUploadPendingError();
      }
      await this.db.ticketRecruitment.updateMany({
        where: { ticketId: ticket.id, uploadToken: recruitment.uploadToken },
        data: { uploadToken: null, uploadStartedAt: null },
      });
    }
    let deleted = 0;
    for (const account of accounts) {
      if (!account.baseEvidenceChannelId || !account.baseEvidenceMessageId) continue;
      await this.deleteEvidenceCopy(guild, {
        channelId: account.baseEvidenceChannelId,
        messageId: account.baseEvidenceMessageId,
      });
      await this.db.ticketRecruitmentAccount.updateMany({
        where: { id: account.id, baseEvidenceMessageId: account.baseEvidenceMessageId },
        data: { baseEvidenceChannelId: null, baseEvidenceMessageId: null },
      });
      deleted += 1;
    }
    // A copy posted but never recorded, for example across a crash, is found by its label.
    const botId = channel.client?.user?.id;
    const scan = await this.scanHistory(channel, async (message) => {
      if (message.author?.id === botId && isEvidenceLabel(message.content, ticket.number)) {
        try {
          await message.delete();
        } catch (error) {
          if (discordErrorCode(error) !== DISCORD_UNKNOWN_MESSAGE) throw error;
        }
        deleted += 1;
      }
    });
    if (!scan.complete) {
      dozzleLog.warn(`[ticket-recruitment] event=evidence_scan_incomplete ticket=${ticket.id}`);
      throw new TicketConfigError(
        "Screenshot cleanup could not check this ticket's whole history, so it was kept and will be retried.",
      );
    }
    dozzleLog.info(`[ticket-recruitment] event=evidence_cleanup ticket=${ticket.id} deleted=${deleted}`);
    return deleted;
  }

  /** Purpose: terminal tickets whose recruitment state was never settled, so recovery can finish it. */
  async unsettledTerminal(limit: number): Promise<string[]> {
    const rows = await this.db.ticket.findMany({
      where: { status: { in: ["CLOSED", "FAILED"] }, recruitment: { is: { settledAt: null } } },
      take: limit,
    });
    return rows.map((row) => row.id);
  }

  /**
   * Purpose: the ticket reached a terminal state and its channel is gone. Forget screenshot references
   * and stop recovery from touching its panel.
   */
  async settle(ticketId: string): Promise<void> {
    await this.db.ticketRecruitmentAccount.updateMany({
      where: { ticketId },
      data: { baseEvidenceChannelId: null, baseEvidenceMessageId: null },
    });
    await this.db.ticketRecruitment.updateMany({
      where: { ticketId },
      data: { settledAt: this.deps.now(), reviewDirtyAt: null, reviewRequestedAt: null, uploadToken: null, uploadStartedAt: null },
    });
  }
}

/** Purpose: read an image from Discord's CDN into memory, bounded in size and without redirects. */
async function downloadImage(url: string): Promise<Buffer> {
  try {
    const response = await axios.get<ArrayBuffer>(url, {
      responseType: "arraybuffer",
      maxRedirects: 0,
      maxContentLength: MAX_IMAGE_BYTES,
      timeout: 15_000,
    });
    return Buffer.from(response.data);
  } catch {
    throw new TicketConfigError("The screenshot could not be read from Discord. Upload it again.");
  }
}

export const ticketRecruitmentService = new TicketRecruitmentService();
