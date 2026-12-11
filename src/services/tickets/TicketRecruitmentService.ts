/**
 * Purpose: sole owner of recruitment onboarding state inside a ticket: which linked accounts the
 * applicant intends to join with, their claimed weights and base screenshots, rep decisions, the one
 * review panel, and cleanup of the temporary screenshot copies. Applicant claims never reach
 * effective weight; only a rep's approval, through `commitApprovedWeight`, does.
 */
import axios from "axios";
import type { Ticket, TicketRecruitment, TicketRecruitmentAccount, TicketType } from "@prisma/client";
import { PermissionFlagsBits, type Guild, type Message, type TextChannel } from "discord.js";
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
  type ClaimComponent,
  type WeightConflict,
} from "../WeightClaimReview";
import { isTicketOpeningEnabled } from "./ticketAvailability";
import { describeTicketError } from "./ticketErrorLog";
import {
  MAX_RECRUITMENT_ACCOUNTS,
  buildReviewPanel,
  evidenceLabel,
  isEvidenceLabel,
  needsReview,
  reviewFooter,
} from "./ticketRecruitmentView";
import { TicketConfigError } from "./ticketValidation";

export type RecruitmentDb = Pick<
  typeof prisma,
  "ticket" | "ticketType" | "ticketRecruitment" | "ticketRecruitmentAccount" | "$transaction"
>;

type LinkLite = { playerTag: string; playerName: string | null; verified: boolean; revoked: boolean };

export type RecruitmentDeps = {
  listLinks(discordUserId: string): Promise<LinkLite[]>;
  loadEffectiveWeight: typeof loadEffectiveWeight;
  commitWeight: typeof commitApprovedWeight;
  now: () => Date;
};

const defaultDeps: RecruitmentDeps = {
  listLinks: async (discordUserId) =>
    (await getPlayerLinksForDiscordUserWithTrust({ discordUserId })).map((link) => ({
      playerTag: link.playerTag,
      playerName: link.playerName,
      verified: isPlayerLinkVerifiedForAutorole(link),
      revoked: link.verificationStatus === "REVOKED",
    })),
  loadEffectiveWeight,
  commitWeight: commitApprovedWeight,
  now: () => new Date(),
};

const STALE_BUTTON_TEXT = "This control is no longer valid for this ticket.";
const NOT_OPEN_TEXT = "This ticket is not open.";
const POST_SETTLE_MS = 60_000;
const HISTORY_PAGE = 100;
const HISTORY_PAGES = 5;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const DISCORD_UNKNOWN_MESSAGE = 10008;

export type RecruitmentContext = { ticket: Ticket; type: TicketType };

export type EvidenceAttachment = {
  url: string;
  name: string | null;
  contentType: string | null;
  size: number;
};

/** Purpose: read a Discord REST error code from an unknown failure. */
function discordErrorCode(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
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

  private async ensureRecruitment(ticket: Ticket): Promise<void> {
    await this.db.ticketRecruitment.upsert({
      where: { ticketId: ticket.id },
      create: { ticketId: ticket.id, guildId: ticket.guildId },
      update: {},
    });
  }

  // ---- applicant actions ------------------------------------------------------------------------

  /**
   * Purpose: record exactly which linked accounts the applicant intends to join with. Every tag must
   * still be linked to the applicant. Accounts dropped from the selection are returned so their
   * screenshot copies can be deleted.
   */
  async selectAccounts(
    ctx: RecruitmentContext,
    tags: string[],
  ): Promise<{ removed: TicketRecruitmentAccount[]; selected: TicketRecruitmentAccount[] }> {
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
    await this.ensureRecruitment(ctx.ticket);
    const existing = await this.db.ticketRecruitmentAccount.findMany({ where: { ticketId: ctx.ticket.id } });
    const removed = existing.filter((account) => !wanted.includes(account.playerTag));
    for (const tag of wanted) {
      if (existing.some((account) => account.playerTag === tag)) continue;
      await this.db.ticketRecruitmentAccount.create({
        data: { ticketId: ctx.ticket.id, playerTag: tag, playerName: linkByTag.get(tag)?.playerName ?? null },
      });
    }
    for (const account of removed) {
      await this.db.ticketRecruitmentAccount.deleteMany({ where: { id: account.id } });
    }
    const { accounts } = await this.getState(ctx.ticket.id);
    return { removed, selected: accounts };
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
    const saved = await this.db.ticketRecruitmentAccount.updateMany({
      // An approval being written is never replaced underneath itself.
      where: { id: account.id, weightStatus: { not: "COMMITTING" } },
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
    if (saved.count === 0) throw new TicketConfigError("That weight is being approved right now. Try again in a moment.");
    return this.requireAccount(account.id);
  }

  /**
   * Purpose: record a new base screenshot revision from an already relayed copy. The previous copy is
   * returned so the caller can delete it; the weight claim is not touched.
   */
  async submitBase(
    ctx: RecruitmentContext,
    playerTag: string,
    evidence: { channelId: string; messageId: string },
  ): Promise<{ account: TicketRecruitmentAccount; previous: { channelId: string; messageId: string } | null }> {
    const account = await this.requireSelected(ctx, playerTag);
    const previous =
      account.baseEvidenceChannelId && account.baseEvidenceMessageId
        ? { channelId: account.baseEvidenceChannelId, messageId: account.baseEvidenceMessageId }
        : null;
    await this.db.ticketRecruitmentAccount.updateMany({
      where: { id: account.id },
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
    return { account: await this.requireAccount(account.id), previous };
  }

  /** Purpose: the revision a base screenshot will have once recorded, used to label its copy. */
  async nextBaseRevision(ctx: RecruitmentContext, playerTag: string): Promise<number> {
    return (await this.requireSelected(ctx, playerTag)).baseRevision + 1;
  }

  /**
   * Purpose: the applicant says they are finished. Every selected account needs a weight and a base
   * that are pending or approved. Returns whether this is the first time, which posts the panel.
   */
  async markReady(ctx: RecruitmentContext): Promise<{ firstTime: boolean }> {
    const { accounts } = await this.getState(ctx.ticket.id);
    if (accounts.length === 0) throw new TicketConfigError("Choose the accounts you are joining with first.");
    const links = await this.listApplicantLinks(ctx.ticket.openerUserId);
    const incomplete: string[] = [];
    for (const account of accounts) {
      if (!links.some((link) => link.playerTag === account.playerTag)) {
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
    const first = await this.db.ticketRecruitment.updateMany({
      where: { ticketId: ctx.ticket.id, readyAt: null },
      data: { readyAt: this.deps.now() },
    });
    return { firstTime: first.count > 0 };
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
   * Purpose: apply one rep decision to the exact revision they were shown. An approved weight is
   * written through the deferment owner first and only then marked approved; a failed write leaves it
   * pending and is reported as a failure.
   */
  async decide(input: {
    ctx: RecruitmentContext;
    actorId: string;
    accountId: string;
    component: ClaimComponent;
    revision: number;
    decision: "APPROVE" | "REJECT";
    reasons?: string[];
    note?: string | null;
    channelId: string | null;
    /** Required to approve a weight; unused for rejections. */
    cocService?: Pick<CoCService, "getPlayerRaw">;
  }): Promise<TicketRecruitmentAccount> {
    const { ctx, component } = input;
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
    const keys = component === "weight" ? WEIGHT_KEYS : BASE_KEYS;
    const where = { id: account.id, [keys.revision]: input.revision };
    const decided = {
      [keys.reasons]: verdict.reasons,
      [keys.note]: verdict.note,
      [keys.by]: input.actorId,
      [keys.at]: now,
    };

    if (component === "weight" && verdict.status === "APPROVED") {
      // The applicant must still own the account at decision time.
      const links = await this.listApplicantLinks(ctx.ticket.openerUserId);
      if (!links.some((link) => link.playerTag === account.playerTag)) {
        throw new TicketConfigError(`${account.playerTag} is no longer linked to the applicant, so nothing was approved.`);
      }
      if (!input.cocService) throw new TicketConfigError("Weights cannot be approved right now.");
      const claimed = await this.db.ticketRecruitmentAccount.updateMany({
        where: { ...where, weightStatus: { in: ["PENDING", "COMMITTING"] } },
        data: { weightStatus: "COMMITTING", weightDecidedByUserId: input.actorId },
      });
      if (claimed.count === 0) throw new TicketConfigError(describeDecisionError("stale"));
      const written = await this.deps.commitWeight({
        guildId: ctx.ticket.guildId,
        channelId: input.channelId,
        playerTag: account.playerTag,
        weight: account.claimedWeight ?? 0,
        cocService: input.cocService,
      });
      if (!written.ok) {
        await this.db.ticketRecruitmentAccount.updateMany({
          where: { ...where, weightStatus: "COMMITTING" },
          data: { weightStatus: "PENDING", weightDecidedByUserId: null },
        });
        throw new TicketConfigError(describeCommitError(written.error));
      }
      const final = await this.db.ticketRecruitmentAccount.updateMany({
        where: { ...where, weightStatus: "COMMITTING" },
        data: { weightStatus: "APPROVED", ...decided },
      });
      if (final.count === 0) throw new TicketConfigError(describeDecisionError("stale"));
      dozzleLog.info(`[ticket-recruitment] event=weight_approved ticket=${ctx.ticket.id} actor=${input.actorId}`);
      return this.requireAccount(account.id);
    }

    const changed = await this.db.ticketRecruitmentAccount.updateMany({
      where: { ...where, [keys.status]: "PENDING" },
      data: { [keys.status]: verdict.status, ...decided },
    });
    if (changed.count === 0) throw new TicketConfigError(describeDecisionError("stale"));
    dozzleLog.info(
      `[ticket-recruitment] event=${component}_${verdict.status.toLowerCase()} ticket=${ctx.ticket.id} actor=${input.actorId}`,
    );
    return this.requireAccount(account.id);
  }

  private async requireAccount(id: string): Promise<TicketRecruitmentAccount> {
    const account = await this.db.ticketRecruitmentAccount.findFirst({ where: { id } });
    if (!account) throw new TicketConfigError("That account was removed from this application.");
    return account;
  }

  // ---- the review panel -------------------------------------------------------------------------

  /**
   * Purpose: keep the single review panel current. It is posted once, when the applicant first
   * finishes, and edited in place afterwards. Safe to call repeatedly and after a restart: an
   * unrecorded post is found by its footer before another is made.
   */
  async syncReviewPanel(guild: Guild, ticketId: string): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      const rendered = await this.renderReviewPanel(guild, ticketId);
      if (!rendered) return;
      const { channel, payload, ticket, recruitment, fingerprint } = rendered;
      if (recruitment.reviewMessageId) {
        const existing = await channel.messages.fetch(recruitment.reviewMessageId).catch((error: unknown) => {
          if (discordErrorCode(error) === DISCORD_UNKNOWN_MESSAGE) return null;
          throw error;
        });
        if (existing) {
          await existing.edit(payload);
        } else {
          await this.db.ticketRecruitment.updateMany({
            where: { ticketId, reviewMessageId: recruitment.reviewMessageId },
            data: { reviewMessageId: null, reviewChannelId: null },
          });
          continue;
        }
      } else if (!(await this.postReviewPanel(guild, channel, ticket, recruitment, payload))) {
        return;
      }
      // If anything changed while rendering and editing, render again so the panel is not stale.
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

  /** Purpose: post the panel once, reconciling an unrecorded earlier attempt. Returns whether it exists now. */
  private async postReviewPanel(
    guild: Guild,
    channel: TextChannel,
    ticket: Ticket,
    recruitment: TicketRecruitment,
    payload: ReturnType<typeof buildReviewPanel>,
  ): Promise<boolean> {
    const now = this.deps.now();
    const stale = new Date(now.getTime() - POST_SETTLE_MS);
    const claimed = await this.db.ticketRecruitment.updateMany({
      where: {
        ticketId: ticket.id,
        reviewMessageId: null,
        OR: [{ reviewRequestedAt: null }, { reviewRequestedAt: { lt: stale } }],
      },
      data: { reviewRequestedAt: now },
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
    const roles = await guild.roles.fetch();
    const type = await this.db.ticketType.findFirst({ where: { id: ticket.typeId } });
    const mentionRoleIds = (type?.mentionRoleIds ?? []).filter((roleId) => roles.has(roleId));
    // Only this first post may ping, and only the roles the type already configures.
    const message = await channel.send({
      ...payload,
      content: mentionRoleIds.length > 0 ? mentionRoleIds.map((id) => `<@&${id}>`).join(" ") : undefined,
      allowedMentions: { parse: [], roles: mentionRoleIds },
    });
    await this.db.ticketRecruitment.updateMany({
      where: { ticketId: ticket.id },
      data: { reviewMessageId: message.id, reviewChannelId: channel.id, reviewRequestedAt: null },
    });
    return true;
  }

  private async findReviewPanel(channel: TextChannel, number: number): Promise<Message | null> {
    const botId = channel.client?.user?.id;
    const messages = await channel.messages.fetch({ limit: HISTORY_PAGE });
    for (const message of messages.values()) {
      if (message.author?.id === botId && message.embeds?.some((embed) => embed.footer?.text === reviewFooter(number))) {
        return message;
      }
    }
    return null;
  }

  /** Purpose: refresh the panel without letting a Discord failure undo a saved change. */
  async syncReviewPanelSafely(guild: Guild, ticketId: string): Promise<void> {
    try {
      await this.syncReviewPanel(guild, ticketId);
    } catch (error) {
      dozzleLog.warn(`[ticket-recruitment] event=panel_sync_failed ticket=${ticketId} ${describeTicketError(error)}`);
    }
  }

  // ---- temporary screenshot copies ----------------------------------------------------------------

  /**
   * Purpose: copy an uploaded screenshot into the ticket channel as the bot's own message, so it can
   * be deleted when the ticket closes. The bytes pass through memory only; nothing is stored by Dusk.
   */
  async relayEvidence(
    channel: TextChannel,
    attachment: EvidenceAttachment,
    label: { number: number; playerTag: string; revision: number },
  ): Promise<Message> {
    validateEvidenceAttachment(attachment);
    const data = await this.fetchImage(attachment.url);
    if (data.length === 0 || data.length > MAX_IMAGE_BYTES) {
      throw new TicketConfigError("The base screenshot must be smaller than 8 MB.");
    }
    const extension = String(attachment.contentType).split("/")[1]?.split(";")[0]?.replace("jpeg", "jpg") || "png";
    return channel.send({
      content: evidenceLabel(label.number, label.playerTag, label.revision),
      files: [{ attachment: data, name: `base-${label.revision}.${extension}` }],
      allowedMentions: { parse: [] },
    });
  }

  /** Purpose: delete one recorded copy; a copy that is already gone counts as deleted. */
  async deleteEvidenceCopy(guild: Guild, ref: { channelId: string; messageId: string }): Promise<void> {
    const channel = (await guild.channels.fetch(ref.channelId).catch(() => null)) as TextChannel | null;
    if (!channel) return;
    const message = await channel.messages.fetch(ref.messageId).catch((error: unknown) => {
      if (discordErrorCode(error) === DISCORD_UNKNOWN_MESSAGE) return null;
      throw error;
    });
    if (message) await message.delete().catch((error: unknown) => {
      if (discordErrorCode(error) !== DISCORD_UNKNOWN_MESSAGE) throw error;
    });
  }

  /**
   * Purpose: delete every temporary screenshot copy in a ticket before it is archived and deleted:
   * the recorded ones, then any unrecorded one found by its label. Throws if any deletion fails so
   * closing retries instead of proceeding.
   */
  async cleanupEvidence(guild: Guild, ticket: Ticket, channel: TextChannel): Promise<number> {
    let deleted = 0;
    const { recruitment, accounts } = await this.getState(ticket.id);
    if (!recruitment) return 0;
    for (const account of accounts) {
      if (account.baseEvidenceChannelId && account.baseEvidenceMessageId) {
        await this.deleteEvidenceCopy(guild, {
          channelId: account.baseEvidenceChannelId,
          messageId: account.baseEvidenceMessageId,
        });
        deleted += 1;
      }
    }
    // A copy posted but never recorded, for example across a crash, is found by its label.
    const botId = channel.client?.user?.id;
    let before: string | undefined;
    for (let page = 0; page < HISTORY_PAGES; page += 1) {
      const messages = await channel.messages.fetch({ limit: HISTORY_PAGE, ...(before ? { before } : {}) });
      if (messages.size === 0) break;
      for (const message of messages.values()) {
        if (message.author?.id === botId && isEvidenceLabel(message.content, ticket.number)) {
          await message.delete().catch((error: unknown) => {
            if (discordErrorCode(error) !== DISCORD_UNKNOWN_MESSAGE) throw error;
          });
          deleted += 1;
        }
        before = message.id;
      }
      if (messages.size < HISTORY_PAGE) break;
    }
    await this.clearEvidenceReferences(ticket.id);
    dozzleLog.info(`[ticket-recruitment] event=evidence_cleanup ticket=${ticket.id} deleted=${deleted}`);
    return deleted;
  }

  /** Purpose: forget every screenshot reference, once the copies are deleted or the channel is gone. */
  async clearEvidenceReferences(ticketId: string): Promise<void> {
    await this.db.ticketRecruitmentAccount.updateMany({
      where: { ticketId },
      data: { baseEvidenceChannelId: null, baseEvidenceMessageId: null },
    });
  }
}

const WEIGHT_KEYS = {
  revision: "weightRevision",
  status: "weightStatus",
  reasons: "weightReasons",
  note: "weightNote",
  by: "weightDecidedByUserId",
  at: "weightDecidedAt",
} as const;

const BASE_KEYS = {
  revision: "baseRevision",
  status: "baseStatus",
  reasons: "baseReasons",
  note: "baseNote",
  by: "baseDecidedByUserId",
  at: "baseDecidedAt",
} as const;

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
