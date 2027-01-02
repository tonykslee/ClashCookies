import { listGuildShopItems } from "../services/GuildShopService";
import { isDuskRewardSaleApproved } from "../services/duskRewards/saleGate";
import { buildDuskMarketRewards, hasDuskMarketRewards } from "./duskMarketRewards";
import { handleDuskNicknameMarket } from "./duskNicknameMarket";
import { handleDuskSponsorshipMarket } from "./duskSponsorshipMarket";
import {
  ApplicationCommandOptionType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ContainerBuilder,
  EmbedBuilder,
  ModalBuilder,
  MessageFlags,
  MessageComponentInteraction,
  PermissionFlagsBits,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { DuskLedgerEntry, DuskLedgerTransactionType } from "@prisma/client";
import { prisma } from "../prisma";
import { randomUUID } from "node:crypto";
import { logDozzle } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import { getDuskQuestProgress } from "../services/DuskEarningService";
import { duskitsConfigured, readDuskitsEnabled } from "../services/DuskitsAvailability";
import {
  DuskLedgerEntryCursor,
  DuskBalanceSummary,
  DuskLedgerEntryPage,
  duskLedgerService,
} from "../services/DuskLedgerService";
import {
  createDiscordRoleGateway,
  duskEntitlementService,
  DuskPurchaseResult,
} from "../services/DuskEntitlementService";
import {
  DUSK_MARKET_ITEM,
  DuskMarketPreview,
  duskMarketService,
  canStartDuskMarketPurchase,
  getDuskMarketGuildConfig,
  DuskMarketGuildConfig,
  isDuskMarketActiveRuntime,
} from "../services/DuskMarketService";
import { getDuskMarketPurchaseControl, isDuskMarketPurchaseOpen } from "../services/DuskMarketPurchaseControl";
import { readEffectiveTransferScope, transferHubService } from "../services/TransferHubService";
import { transferSwapService, type TransferSwapRefusal } from "../services/TransferSwapService";
import { readTransferHold } from "../services/TransferHold";
import { isTransferAcceptEnabledEffective } from "../services/TransferSwapState";
import { readDuskEarningControlStatus } from "../services/DuskEarningRuntimeControl";
import {
  guildDuskitsOpen,
  isCurrentAdditionalGuildCommandAllowed,
  resyncAdditionalGuildCommands,
} from "../services/AdditionalGuildCommandRegistration";
import { DUSKIT_EMOJI_COMPONENT, formatDuskits, getDuskitsEmoji } from "../helper/duskitsDisplay";
import { getGuildRewards } from "../services/GuildWarRewardService";
import { GUILD_REWARD_FIELDS } from "../services/guildRewardFields";
import { TRANSFER_REWARD_POLICY } from "../services/TransferSwapState";
import { runDuskAdminHub } from "./DuskAdminHub";
import { registerGuildSetupHooks, runGuildSetup } from "./GuildSetup";
import { buildTransferOffersView, buildTransferPanelView } from "./DuskTransfers";
import {
  ELIGIBILITY_RULE_TEXT,
  buildDuskSetupPanelV2,
  duskSetupSettingValue,
  isDuskSetupSetting,
  isDuskNicknameSellable,
  validateDuskSetupPanelAction,
  type DuskSetupPanelBinding,
  type DuskSetupPanelV2Input,
  type DuskSetupPanelV2Page,
} from "./DuskSetupPanelV2";
import {
  DuskGuildEconomyStaleRevisionError,
  duskEligibilityRuleSetting,
  DUSK_ELIGIBILITY_MAX_DAYS,
  DUSK_ELIGIBILITY_RULE_IDS,
  getDuskGuildEconomyAuthority,
  isDuskEligibilityRuleId,
  updateDuskGuildEconomySettings,
  DUSK_EARNING_RULE_IDS,
  DUSK_EARNING_RULE_DEFAULTS,
  duskEarningRuleSetting,
  isDuskEarningRuleId,
  type DuskGuildEconomyConfig,
  duskCleanNicknameSetting,
} from "../services/DuskGuildEconomySettings";
import { enrollDuskMember, findDuskEnrollment } from "../services/DuskGuildEnrollmentService";

const RECENT_ENTRY_LIMIT = 5;
const HISTORY_PAGE_SIZE = 8;
const HISTORY_MAX_PAGES = 50;
const HISTORY_TIMEOUT_MS = 10 * 60 * 1000;

function formatAmount(amount: number): string {
  return amount > 0 ? `+${amount}` : String(amount);
}

const SURVEY_REASON_GROUPS: Array<{ title: string; reasons: Record<string, string> }> = [
  { title: "Clan readiness", reasons: { clan_not_ready: "clan not confirmed/full/weighted", unknown_weight: "account weight unknown", not_in_scope_clan: "not in a selected clan" } },
  { title: "Account role", reasons: { leadership_account: "leadership or rep account", filler: "registered filler" } },
  { title: "Movement", reasons: { home_transfer_pending: "Home transfer pending", recently_moved: "not resident for two boundaries", residence_unproven: "two recent residence boundaries unavailable" } },
  { title: "Account link", reasons: { account_link_unavailable: "account link unavailable", ownership_unverified: "token ownership unverified" } },
  { title: "Holds and limits", reasons: { swap_in_progress: "swap already in progress", recently_rewarded: "30-day reward cooldown", clan_paused: "clan paused", account_locked: "account locked" } },
];
const SURVEY_PAIR_REASONS: Record<string, string> = {
  clan_not_ready: "clan not confirmed/full/weighted",
  composition_unscorable: "composition could not be scored",
  composition_regressed: "score or similar-roster count would fall",
  no_similar_roster_gain: "no similar-roster count would rise",
};

/** Purpose: a readable setup survey with aggregate counts and no player identities. Stays within one message. */
function transferSurveyDiagnosticsText(survey: Awaited<ReturnType<typeof transferHubService.surveyQualifyingPairs>>): string {
  const { diagnostics } = survey;
  const counted = (value: number) => (value >= 5 ? "5+" : String(value));
  const excluded = SURVEY_REASON_GROUPS.flatMap((group) => {
    const parts = Object.entries(group.reasons).flatMap(([reason, label]) =>
      survey.excluded[reason] ? [`${label} ${survey.excluded[reason]}`] : []);
    return parts.length ? [`• ${group.title}: ${parts.join(", ")}`] : [];
  });
  const pairReasons = Object.entries(diagnostics.pairRejections)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${SURVEY_PAIR_REASONS[reason] ?? reason.replaceAll("_", " ")} ${count}`);
  const scoring = diagnostics.candidatePairCount > 0
    ? `${diagnostics.candidatePairCount} cross-member, cross-clan pair(s) scored${pairReasons.length ? `; rejected: ${pairReasons.join(", ")}` : ""}`
    : `No cross-member, cross-clan pair to score (${diagnostics.sameMemberPairCount} same-member and ${diagnostics.sameClanPairCount} same-clan combinations)`;
  const stamp = (value: number) => `<t:${Math.floor(value / 1000)}:R>`;
  const capture = survey.sourceSyncedAt ? stamp(survey.sourceSyncedAt.getTime()) : "unavailable";
  const reference = survey.referenceLastSuccessAt
    ? `built ${stamp(Date.parse(survey.referenceLastSuccessAt))}`
    : `unavailable${survey.referenceUnavailableReason ? ` (${survey.referenceUnavailableReason.replaceAll("_", " ")})` : ""}`;
  return [
    "**Transfer survey** (planning assumes every linked account is enrolled and opted in)",
    `**Potential pairs:** ${counted(diagnostics.qualifyingPairCount)} · **Can be offered today:** ${counted(survey.actionable.pairs)}`,
    `**Accounts:** ${diagnostics.eligibleAccountCount}/${diagnostics.linkedAccountCount} linked accounts pass eligibility; ${survey.actionable.accounts} of them have opted in`,
    `**Not joined yet:** ${survey.participation.notEnrolled} not enrolled, ${survey.participation.notOptedIn} not opted in`,
    ...(excluded.length ? ["**Excluded** (an account can count more than once)", ...excluded] : []),
    `**Clans:** ${diagnostics.selectedClanCount} selected, ${diagnostics.observedClanCount} with evidence, ${diagnostics.clanReadiness.confirmed} confirmed, ${diagnostics.clanReadiness.completeRoster} full (50), ${diagnostics.clanReadiness.fullyWeighted} fully weighted`,
    `**Pair scoring:** ${scoring}`,
    `**Evidence:** roster capture ${capture} · approved reference ${reference}`,
  ].join("\n");
}

function transactionLabel(transactionType: DuskLedgerTransactionType): string {
  switch (transactionType) {
    case DuskLedgerTransactionType.EARNING:
      return "Earned";
    case DuskLedgerTransactionType.SPEND:
      return "Spent";
    case DuskLedgerTransactionType.CORRECTION:
      return "Correction";
    case DuskLedgerTransactionType.REVERSAL:
      return "Reversal";
    default:
      return "Transaction";
  }
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function formatEntry(entry: DuskLedgerEntry, currencyEmoji: string | null): string {
  const timestamp = Math.floor(entry.createdAt.getTime() / 1000);
  const reason = truncate(entry.reason.replaceAll(/\s+/g, " ").trim(), 90);
  return `<t:${timestamp}:d> · **${transactionLabel(entry.transactionType)} ${formatDuskits(formatAmount(entry.amount), currencyEmoji)}** · ${reason}`;
}

function questText(progress: NonNullable<Awaited<ReturnType<typeof getDuskQuestProgress>>>, currencyEmoji: string | null): string {
  if (!progress.quest) return progress.reason === "NOT_ENROLLED"
    ? "Open `/duskit` to enroll in this server's Duskits economy."
    : "Link a Clash account with `/link create` to take part. Verification is optional unless this server requires it.";
  const { quest, completed, reward } = progress;
  // Raid results are only known once the weekend closes, so there is no running count to show.
  const status = quest.source === "raid" ? "checked after the raid weekend" : `**${completed}/${quest.target}**`;
  return `${quest.title} — ${status} · ${formatDuskits(`+${reward}`, currencyEmoji)}`;
}

function buildWalletEmbed(input: {
  balance: DuskBalanceSummary;
  lifetimeEarned: number;
  recentEntries: DuskLedgerEntry[];
  quest: Awaited<ReturnType<typeof getDuskQuestProgress>>;
  currencyEmoji: string | null;
}): EmbedBuilder {
  const recentTransactions = input.recentEntries.length
    ? input.recentEntries.map((entry) => formatEntry(entry, input.currencyEmoji)).join("\n")
    : "No transactions yet.";
  const embed = new EmbedBuilder()
    .setTitle("Duskits Wallet")
    .setDescription("Duskits — alliance reward currency.")
    .addFields(
      { name: "Available balance", value: formatDuskits(input.balance.available, input.currencyEmoji), inline: true },
      ...(input.balance.reserved > 0
        ? [{ name: "Held for a purchase", value: formatDuskits(input.balance.reserved, input.currencyEmoji), inline: true }]
        : []),
      { name: "Lifetime earned", value: formatDuskits(input.lifetimeEarned, input.currencyEmoji), inline: true },
      { name: "Recent transactions", value: truncate(recentTransactions, 1024) },
    );
  if (input.quest) embed.addFields({ name: "Weekly quest", value: questText(input.quest, input.currencyEmoji) });
  return embed;
}

/** Purpose: the whole wallet view read together, so a refresh never mixes new balances with old totals. */
async function loadWalletEmbed(guildId: string, discordUserId: string, currencyEmoji: string | null): Promise<EmbedBuilder> {
  const [balance, lifetimeEarned, recentEntries, quest] = await Promise.all([
    duskLedgerService.getBalanceSummary(guildId, discordUserId),
    duskLedgerService.getLifetimeEarned(guildId, discordUserId),
    duskLedgerService.listEntries(guildId, discordUserId, RECENT_ENTRY_LIMIT),
    // The quest line is extra; its failure must not hide the wallet.
    getDuskQuestProgress({ guildId, discordUserId }).catch(() => null),
  ]);
  return buildWalletEmbed({ balance, lifetimeEarned, recentEntries, quest, currencyEmoji });
}

function safeReason(reason: string): string {
  return truncate(reason.replaceAll("@", "@\u200b").replaceAll(/\s+/g, " ").trim(), 300);
}

function marketEligibilityText(preview: DuskMarketPreview): string {
  const { eligibility } = preview;
  if (eligibility.status === "eligible") return "Eligible";
  const reason = safeReason(eligibility.reason);
  return eligibility.status === "ineligible" ? `Not eligible — ${reason}` : `Unavailable — ${reason}`;
}

type MarketPurchaseState = "closed" | "held" | "none" | "buy" | "confirm" | "pending" | "active";

function purchaseText(state: MarketPurchaseState): string {
  switch (state) {
    case "closed":
      return "Not open yet. This preview cannot buy anything or change your balance.";
    case "active":
      return "You already hold this entry. You can buy it again after it has been used.";
    case "held":
      return "Purchases are temporarily paused by an operator. Existing entries and pending delivery checks remain available.";
    case "pending":
      return "Delivery is not confirmed yet. Your Duskits are held, not spent.";
    case "confirm":
      return "Duskits are spent only after the role is verified. No voluntary refunds.";
    case "buy":
      return "Open.";
    case "none":
      return "Open, but you cannot buy this right now.";
  }
}

function buildMarketEmbed(preview: DuskMarketPreview, state: MarketPurchaseState, currencyEmoji: string | null): EmbedBuilder {
  const { item } = preview;
  const embed = new EmbedBuilder()
    .setTitle("Dusk Market — preview")
    .setDescription("Duskits — alliance reward currency.")
    .addFields(
      {
        name: item.name,
        value:
          `**${formatDuskits(item.priceDuskits, currencyEmoji)}** · a dedicated +1 giveaway role. ` +
          "One at a time per member; it stacks with your other +1 roles.",
      },
      { name: "Your available balance", value: formatDuskits(preview.balance.available, currencyEmoji), inline: true },
      { name: "Eligibility", value: truncate(marketEligibilityText(preview), 1024), inline: true },
      { name: "Purchasing", value: purchaseText(state) },
    );
  return embed;
}

function isDuskMarketEnabled(guildId: string): boolean {
  return (process.env.DUSK_MARKET_TEST_GUILD_IDS ?? "")
    .split(",")
    .some((allowedGuildId) => allowedGuildId.trim() === guildId);
}

async function buildWalletRow(customIdPrefix: string, guildId: string, discordUserId: string): Promise<ActionRowBuilder<ButtonBuilder>> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:history`)
      .setLabel("View History")
      .setStyle(ButtonStyle.Primary),
  );
  const market = await getDuskMarketGuildConfig(guildId);
  if (showsPersonalItem(market, guildId) || await hasDuskMarketRewards({ guildId, discordUserId })) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${customIdPrefix}:market`)
        .setLabel("Dusk Market")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  if (await readEffectiveTransferScope(guildId)) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${customIdPrefix}:transfers`)
        .setLabel("Clan Transfers")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return row;
}

/** The personal +1 is listed only where it is enabled; other rewards do not depend on it. */
function showsPersonalItem(market: DuskMarketGuildConfig, guildId: string): boolean {
  // Before the settings import, the test-guild list alone also shows the read-only preview.
  if (market.source === "legacy") return isDuskMarketEnabled(guildId);
  return market.itemEnabled;
}

export function buildMarketRow(customIdPrefix: string, state: MarketPurchaseState, priceDuskits: number, currencyEmoji: string | null): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:wallet`)
      .setLabel("Wallet")
      .setStyle(ButtonStyle.Primary),
  );
  const purchase = state === "buy"
    ? { action: "buy", label: `Buy for ${currencyEmoji ? priceDuskits : `${priceDuskits} Duskits`}` }
    : state === "confirm"
      ? { action: "confirm", label: "Confirm purchase" }
      : state === "pending"
        ? { action: "confirm", label: "Check delivery" }
        : undefined;
  if (purchase) {
    const purchaseButton = new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:${purchase.action}`)
      .setLabel(purchase.label)
      .setStyle(ButtonStyle.Success);
    if (currencyEmoji) purchaseButton.setEmoji(DUSKIT_EMOJI_COMPONENT);
    row.addComponents(purchaseButton);
  }
  return row;
}

const SWAP_REFUSAL_TEXT: Record<TransferSwapRefusal, string> = {
  disabled: "Swaps are not open here.",
  leader_blocked: "A leader has paused one of these clans or locked one of these accounts.",
  paused: "That step is paused for now. Nothing you already agreed to is cancelled.",
  not_available: "That proposal is no longer open.",
  not_eligible: "That swap no longer qualifies. Check both accounts and find offers again.",
  not_server_member: "The other member is no longer in this server.",
  recently_rewarded: "One of you had a rewarded swap in the last 30 days.",
  already_in_swap: "Another swap already involves one of these accounts or clans.",
  proposal_pending: "You already have a proposal waiting. Withdraw it first.",
  ownership_unverified: "Ownership could not be verified for both accounts.",
};

/** Purpose: propose, accept or withdraw a swap, telling the other member by direct message when they can receive one. */
async function applySwapChoice(
  component: MessageComponentInteraction,
  guildId: string,
  discordUserId: string,
  action: string,
  value: string,
): Promise<string> {
  const guild = component.guild;
  // Anything but a confirmed member of this server counts as gone.
  const isServerMember = async (userId: string) =>
    Boolean(await guild?.members.fetch({ user: userId, force: true }).catch(() => null));
  const [first = "", second = ""] = value.split(action === "xfer-propose" ? "|" : ":");
  if (action === "xfer-swap" && first === "decline") {
    const declined = await transferSwapService.decline({ guildId, discordUserId, swapId: second });
    return declined ? "The proposal was withdrawn." : SWAP_REFUSAL_TEXT.not_available;
  }
  const result =
    action === "xfer-propose"
      ? await transferSwapService.propose({
          guildId,
          discordUserId,
          playerTag: first,
          counterpartPlayerTag: second,
          isServerMember,
        })
      : await transferSwapService.accept({ guildId, discordUserId, swapId: second, isServerMember });
  if (!result.ok) return SWAP_REFUSAL_TEXT[result.reason];
  const proposed = action === "xfer-propose";
  const otherId = proposed ? result.counterpartDiscordUserId : result.proposerDiscordUserId;
  const place = guild?.name ?? "your server";
  const delivered = await component.client.users
    .send(otherId, {
      content: proposed
        ? `A clan swap is waiting for your answer in ${place}. Run \`/duskit\` there and open Transfers.`
        : `Your clan swap in ${place} was accepted. Both of you need to move before the second sync.`,
      allowedMentions: { parse: [] },
    })
    .then(() => true)
    .catch(() => false);
  const outcome = proposed
    ? "Proposed. It stays open for 48 hours."
    : "Accepted. Both of you need to move before the second sync.";
  return delivered ? outcome : `${outcome} The other member could not be messaged, so tell them directly.`;
}

/** Purpose: apply one transfer control for the invoking member and redraw; scoring may outlast the click window. */
async function handleTransferComponent(
  component: MessageComponentInteraction,
  prefix: string,
  guildId: string,
  discordUserId: string,
): Promise<void> {
  if (component.guildId !== guildId) {
    await component.reply({ content: "Clan transfers are not enabled here.", ephemeral: true });
    return;
  }
  await component.deferUpdate();
  if (!(await readEffectiveTransferScope(guildId))) {
    await component.followUp({ content: "Clan transfers are not enabled here.", ephemeral: true });
    return;
  }
  const action = component.customId.slice(prefix.length + 1);
  let notice: string | undefined;
  if (component.isStringSelectMenu()) {
    if (action === "xfer-accounts") {
      await transferHubService.setOptedInAccounts(guildId, discordUserId, component.values);
    } else if (action === "xfer-dest") {
      await transferHubService.setDestinations(guildId, discordUserId, component.values);
    } else if (action === "xfer-propose" || action === "xfer-swap") {
      notice = await applySwapChoice(component, guildId, discordUserId, action, component.values[0] ?? "");
    }
  }
  const swapsOpen = await isTransferAcceptEnabledEffective(guildId);
  const currencyEmoji = getDuskitsEmoji(component.guild);
  const view =
    action === "xfer-offers"
      ? buildTransferOffersView(prefix, await transferHubService.getPreview(guildId, discordUserId), swapsOpen)
      : buildTransferPanelView(
          prefix,
          await transferHubService.getPanel(guildId, discordUserId),
          swapsOpen
            ? {
                discordUserId,
                swaps: await transferSwapService.listForMember(guildId, discordUserId),
                rewardsPaused: (await readTransferHold()).payout,
              }
            : undefined,
          notice,
          currencyEmoji,
        );
  await component.editReply({ ...view, allowedMentions: { parse: [] } });
}

async function resolvePurchaseState(
  preview: DuskMarketPreview,
  scope: { guildId: string; discordUserId: string },
): Promise<MarketPurchaseState> {
  if (!isDuskMarketActiveRuntime()) return "closed";
  const open = await duskEntitlementService.findOpen(scope);
  if (open) return open.state === "ACTIVE" ? "active" : "pending";
  const guildConfig = await canStartDuskMarketPurchase(scope.guildId);
  if (guildConfig.source === "unavailable" || !guildConfig.enabled) return "closed";
  const purchaseControl = await getDuskMarketPurchaseControl(scope.guildId);
  if (purchaseControl === "closed" || purchaseControl === "held" || purchaseControl === "unavailable") return "held";
  return guildConfig.roleId &&
    preview.eligibility.status === "eligible" &&
    preview.balance.available >= guildConfig.item.priceDuskits
    ? "buy"
    : "none";
}

function purchaseResultText(result: DuskPurchaseResult): string {
  switch (result.status) {
    case "delivered":
      return "Your +1 giveaway role is on your account and the Duskits have been spent.";
    case "already_active":
      return "You already hold this entry. Nothing was charged.";
    case "role_already_held":
      return "You already have this role. Nothing was charged; ask an administrator to check it.";
    case "pending":
      return "Delivery is not confirmed yet. Your Duskits are held, not spent. Open Dusk Market to check again, or ask an administrator.";
    case "not_delivered":
      return "The role was not delivered and nothing was spent.";
    case "insufficient":
      return "You do not have enough available Duskits. Nothing was charged.";
    case "disabled":
      return "Purchasing is not open here. Nothing was charged.";
    case "ineligible":
    case "unavailable":
      return `You cannot buy this right now. ${safeReason(result.reason)} Nothing was charged.`;
  }
}

function buildHistoryEmbed(page: DuskLedgerEntryPage, pageNumber: number, currencyEmoji: string | null): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle("Duskits history")
    .setDescription(
      page.entries.length
        ? page.entries.map((entry) => formatEntry(entry, currencyEmoji)).join("\n")
        : "No transactions yet.",
    )
    .setFooter({ text: `Page ${pageNumber}` });
}

function buildHistoryRow(
  customIdPrefix: string,
  pageNumber: number,
  page: DuskLedgerEntryPage,
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:newer`)
      .setLabel("Newer")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(pageNumber <= 1),
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:older`)
      .setLabel("Older")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!page.hasMore || pageNumber >= HISTORY_MAX_PAGES),
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:wallet`)
      .setLabel("Wallet")
      .setStyle(ButtonStyle.Primary),
  );
}

function buildHistoryState(page: DuskLedgerEntryPage, before: DuskLedgerEntryCursor | null) {
  return { page, before };
}

/** Purpose: keep setup precondition failures valid in an already deferred Components V2 reply. */
function buildDuskSetupErrorView(message: string): {
  flags: MessageFlags.IsComponentsV2;
  components: ContainerBuilder[];
  allowedMentions: { parse: [] };
} {
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(`## Dusk setup\n${message}`))],
    allowedMentions: { parse: [] as [] },
  };
}

type GuildSetupState = { config: import("../services/DuskGuildEconomySettings").DuskGuildEconomyConfig; revision: number };

/** Purpose: collect only component IDs generated by this server-rendered panel for binding validation. */
function collectPanelCustomIds(value: unknown, ids: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectPanelCustomIds(item, ids);
    return ids;
  }
  if (!value || typeof value !== "object") return ids;
  const record = value as Record<string, unknown>;
  if (typeof record.custom_id === "string") ids.push(record.custom_id);
  for (const child of Object.values(record)) collectPanelCustomIds(child, ids);
  return ids;
}

/** Purpose: validate a setup route against the available page names before navigation. */
function isDuskSetupPanelPage(value: string): value is DuskSetupPanelV2Page {
  return [
    "overview", "earning", "earning-review", "earning-rules", "earning-rule-edit", "proactive-review", "eligibility", "eligibility-rules",
    "eligibility-rule", "eligibility-rule-edit", "eligibility-rule-review",
    "account-policy-review", "market",
    "market-item", "market-item-status", "market-price-review", "market-nickname", "market-nickname-status", "market-nickname-price", "market-review", "transfer", "transfer-review", "transfer-paid-review", "admin",
  ].includes(value);
}

function earningRuleViews(config: DuskGuildEconomyConfig): NonNullable<DuskSetupPanelV2Input["earningRules"]> {
  return DUSK_EARNING_RULE_IDS.map((id) => ({ id, ...duskEarningRuleSetting(config, id) }));
}

/** Rules owned elsewhere or not payable, shown so the list is complete without editing them twice. */
async function otherEarningLines(guildId: string): Promise<string[]> {
  const amounts = await getGuildRewards(guildId).catch(() => null);
  const clanRewards = amounts
    ? GUILD_REWARD_FIELDS.map((field) => `${field.label} ${amounts[field.key] ? `+${amounts[field.key]}` : "off"}`).join("; ")
    : "unavailable just now";
  const transfer = TRANSFER_REWARD_POLICY.definition;
  return [
    `**All clan types, edit with \`/clan rewards\`:** ${clanRewards}`,
    `**Transfer Hub:** verified move +${transfer.moveReward}, retention +${transfer.retentionBonus}; switched by Paid transfers`,
    "**Weight Lab:** verified evidence +1, independent of these settings",
    "**Not payable:** reactive swap and Blacklist triples have no evidence path yet",
  ];
}

function eligibilityRuleViews(config: DuskGuildEconomyConfig): NonNullable<DuskSetupPanelV2Input["eligibilityRules"]> {
  return DUSK_ELIGIBILITY_RULE_IDS.map((id) => {
    const setting = duskEligibilityRuleSetting(config, id);
    const { label, description, audience } = ELIGIBILITY_RULE_TEXT[id];
    return {
      id,
      label,
      description,
      status: setting.enabled ? "required" : "disabled",
      applicability: { status: "known", label: audience },
      durationDays: { status: "known", days: setting.days },
      revision: String(config.revision),
    };
  });
}

const liveSetupPanels = new Set<string>();

/** Purpose: a setup control with no live collector would otherwise go unanswered (timeout or restart). */
export function isDeadDuskSetupControl(customId: string): boolean {
  if (!customId.startsWith("dusk-setup:")) return false;
  return !liveSetupPanels.has(customId.split(":").slice(0, 2).join(":"));
}

async function freshlyVerifiedAdministrator(interaction: { guild: any; user: { id: string } }): Promise<boolean> {
  if (!interaction.guild) return false;
  const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true }).catch(() => null);
  return Boolean(member?.permissions.has(PermissionFlagsBits.Administrator));
}

export async function runDuskSetupPanel(interaction: ChatInputCommandInteraction): Promise<void> {
  const denied = "A freshly verified Discord Administrator in this guild is required.";
  if (!interaction.guildId || !interaction.guild) {
    await interaction.reply({ content: denied, ephemeral: true, allowedMentions: { parse: [] } });
    return;
  }
  const guild = interaction.guild;
  // Acknowledge first: every lookup below can outlast Discord's three-second window.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  if (!(await freshlyVerifiedAdministrator(interaction))) {
    await interaction.editReply(buildDuskSetupErrorView(denied));
    return;
  }
  const guildId = interaction.guildId;
  const prefix = `dusk-setup:${interaction.id}`;
  const tracked = await prisma.trackedClanGuildConfig.findMany({
    where: { guildId },
    select: { clanTag: true, clan: { select: { name: true } } },
    take: 25,
    orderBy: { clanTag: "asc" },
  });
  const trackedClanOptions = tracked.map((row) => ({ tag: row.clanTag, name: row.clan.name ?? row.clanTag }));
  const authority = await getDuskGuildEconomyAuthority(guildId);
  if (authority.source === "unavailable") {
    await interaction.editReply(buildDuskSetupErrorView("Guild economy settings are unavailable. No setting was changed."));
    return;
  }
  if (authority.source === "legacy") {
    await interaction.editReply(buildDuskSetupErrorView("Durable guild settings are not enabled yet. An operator must complete the reviewed one-time compatibility import before this panel can change economy settings."));
    return;
  }
  let state: GuildSetupState = { config: authority.config, revision: authority.config.revision };
  let page: DuskSetupPanelV2Page = "overview";
  let panelStateRevision = 0;
  let pendingPrice: number | null = null;
  let pendingNicknamePrice: number | null = null;
  let pendingChoice: DuskSetupPanelV2Input["pendingChoice"] = null;
  let ruleDraft: DuskSetupPanelV2Input["pendingEligibilityRuleEdit"] = null;
  let earningDraft: DuskSetupPanelV2Input["earningRuleDraft"] = null;
  let pendingTransferConfirmation: { revision: number; expiresAt: number; clanTags: string[] } | null = null;
  let active = true;
  let handlingInteraction = false;
  const panelExpiresAt = Date.now() + HISTORY_TIMEOUT_MS;
  const displayedBindings = new Map<string, DuskSetupPanelBinding>();

  /** Rule controls are bound to the rule being edited and the settings revision it was read at. */
  const ruleBinding = (action: string) => {
    const bound = /^(navigate-)?eligibility-rule-(confirm|status|duration|edit|review)$/.test(action);
    return { ruleId: bound ? ruleDraft?.ruleId ?? null : null, policyRevision: bound && ruleDraft ? String(state.revision) : null };
  };

  const makeBinding = (action: string): DuskSetupPanelBinding => ({
    configRevision: state.revision,
    panelStateRevision,
    action,
    memberId: null,
    ...ruleBinding(action),
    evidenceRevision: null,
  });

  const render = async () => {
    const marketControl = await getDuskMarketPurchaseControl(guildId);
    const roleId = state.config.market.personalPlusOne.roleId;
    const roleProblem = roleId ? await createDiscordRoleGateway(guild).grantProblem(roleId) : "not set";
    const input: DuskSetupPanelV2Input = {
      guildName: guild.name ?? "This guild",
      customIdPrefix: prefix,
      panelStateRevision,
      page,
      config: state.config,
      trackedClanOptions,
      earningRuntimeReady: (await readDuskEarningControlStatus(guildId)).enabled,
      marketRuntimeReady: isDuskMarketActiveRuntime(),
      marketHold: marketControl,
      transferHold: await readTransferHold(),
      marketRoleStatus: roleProblem ?? "ready",
      guildShopItems: page === "market" ? await listGuildShopItems(guildId).catch(() => []) : [],
      transferConfirmationPending: Boolean(pendingTransferConfirmation && pendingTransferConfirmation.revision === state.revision && pendingTransferConfirmation.expiresAt > Date.now()),
      eligibilityRules: page.startsWith("eligibility-rule") ? eligibilityRuleViews(state.config) : null,
      eligibilityRulesPage: 0,
      eligibilityRulesHasPreviousPage: false,
      eligibilityRulesHasNextPage: false,
      selectedEligibilityRuleId: ruleDraft?.ruleId ?? null,
      pendingEligibilityRuleEdit: ruleDraft,
      earningRules: earningRuleViews(state.config),
      earningRuleDraft: earningDraft,
      otherEarningLines: page.startsWith("earning-rule") ? await otherEarningLines(guildId) : [],
      pendingMarketPriceDuskits: pendingPrice,
      pendingNicknamePriceDuskits: pendingNicknamePrice,
      nicknameSaleApproved: isDuskRewardSaleApproved("clean-nickname"),
      pendingChoice,
    };
    const view = buildDuskSetupPanelV2(input);
    displayedBindings.clear();
    for (const customId of view.components.flatMap((component) => collectPanelCustomIds(component.toJSON()))) {
      const match = customId.slice(prefix.length + 1).match(/^state:(\d+):rev:(\d+):([a-z-]+)$/);
      if (match) displayedBindings.set(customId, makeBinding(match[3]!));
    }
    await interaction.editReply({ ...view, allowedMentions: { parse: [] } });
  };

  const save = async (
    actorId: string,
    patch: import("../services/DuskGuildEconomySettings").DuskGuildEconomyPatch,
    reason: string,
    expectedRevision = state.revision,
  ) => {
    const before = state.config;
    state.config = await updateDuskGuildEconomySettings({ guildId, expectedRevision, actor: actorId, reason, patch });
    // `/duskit` and `/transfer-hub` follow these settings. The save stands whether or not Discord accepts the sync.
    if (duskitsConfigured(before) !== duskitsConfigured(state.config) || before.transfer.mode !== state.config.transfer.mode) {
      void resyncAdditionalGuildCommands(guild).catch((error) => {
        logDozzle("warn", `[dusk] event=command_resync_failed error=${formatError(error)}`);
      });
    }
    state.revision = state.config.revision;
    pendingTransferConfirmation = null;
    pendingPrice = null;
    pendingNicknamePrice = null;
    pendingChoice = null;
    ruleDraft = null;
    earningDraft = null;
  };

  /** A number form must be the first response; its submission is re-checked before it is used. */
  const askNumber = async (component: any, form: { name: string; title: string; label: string; value: string; required: boolean }) => {
    panelStateRevision += 1;
    const modalRevision = state.revision;
    const modalPanelStateRevision = panelStateRevision;
    const customId = `${prefix}:${form.name}:state:${modalPanelStateRevision}:rev:${modalRevision}`;
    const input = new TextInputBuilder()
      .setCustomId(form.name)
      .setLabel(form.label)
      .setStyle(TextInputStyle.Short)
      .setRequired(form.required)
      .setMaxLength(7);
    if (form.value) input.setValue(form.value);
    await component.showModal(new ModalBuilder().setCustomId(customId).setTitle(form.title)
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)));
    await render();
    const waitMs = Math.max(0, Math.min(120_000, panelExpiresAt - Date.now()));
    handlingInteraction = false;
    const submitted = await component.awaitModalSubmit({
      time: waitMs,
      filter: (modalInteraction: any) => modalInteraction.customId === customId && modalInteraction.user.id === interaction.user.id,
    }).catch(() => null);
    if (!submitted) return null;
    await submitted.deferReply({ ephemeral: true });
    const answer = (content: string) => submitted.editReply({ content });
    if (!active || Date.now() >= panelExpiresAt || panelStateRevision !== modalPanelStateRevision || state.revision !== modalRevision) {
      await answer(`Settings changed while this ${form.name} form was open or the panel expired. Reopen the page and try again.`);
      return null;
    }
    if (submitted.guildId !== guildId || !(await freshlyVerifiedAdministrator(submitted))) {
      await answer("Administrator permission could not be verified. No setting was changed.");
      return null;
    }
    const latest = await getDuskGuildEconomyAuthority(guildId);
    if (latest.source !== "database" || latest.config.revision !== modalRevision) {
      await answer(`Settings changed while this ${form.name} form was open. Reopen the page and try again.`);
      return null;
    }
    return { value: String(submitted.fields.getTextInputValue(form.name)).trim(), answer };
  };

  await render();
  const message = await interaction.fetchReply();
  if (!("createMessageComponentCollector" in message)) return;
  const collector = message.createMessageComponentCollector({
    time: HISTORY_TIMEOUT_MS,
    filter: (component: MessageComponentInteraction) => component.customId.startsWith(`${prefix}:`),
  });
  liveSetupPanels.add(prefix);
  collector.on("collect", async (component: MessageComponentInteraction) => {
    if (handlingInteraction) {
      await component.reply({ content: "Another setup action is still being checked. Try this control again in a moment.", ephemeral: true }).catch(() => undefined);
      return;
    }
    handlingInteraction = true;
    try {
        if (!active || Date.now() >= panelExpiresAt) {
          await component.reply({ content: "This setup panel expired. Reopen `/dusk setup` to continue.", ephemeral: true });
          return;
        }
        const denial = "Only the verified administrator who opened this private panel may change these settings.";
        if (component.guildId !== guildId || component.user.id !== interaction.user.id) {
          await component.reply({ content: denial, ephemeral: true });
          return;
        }
        const control = displayedBindings.get(component.customId);
        const parsed = component.customId.slice(prefix.length + 1).match(/^state:(\d+):rev:(\d+):([a-z-]+)$/);
        if (!control || !parsed) {
          await component.reply({ content: "This setup control is invalid or stale. Reopen the panel and try again.", ephemeral: true });
          return;
        }
        const controlStateRevision = Number(parsed[1]);
        const controlConfigRevision = Number(parsed[2]);
        const action = parsed[3]!;
        const stale = "This setup control is stale. Refresh the panel before trying again.";
        if (controlStateRevision !== panelStateRevision || controlConfigRevision !== state.revision) {
          await component.reply({ content: stale, ephemeral: true });
          return;
        }

        // A modal must be the first response, so it is shown from panel state alone.
        if (action === "market-nickname-price-enter" && component.isButton()) {
          const saved = duskCleanNicknameSetting(state.config).priceDuskits;
          const reply = await askNumber(component, {
            name: "nickname-price",
            title: "Set clean nickname price",
            label: "Price in Duskits (whole, max 1000000)",
            value: String(pendingNicknamePrice ?? saved ?? ""),
            required: true,
          });
          if (!reply) return;
          const parsedPrice = Number(reply.value);
          if (!Number.isSafeInteger(parsedPrice) || parsedPrice < 1 || parsedPrice > 1_000_000) {
            await reply.answer("Enter a whole number from 1 to 1000000. No setting was changed.");
            return;
          }
          pendingNicknamePrice = parsedPrice;
          page = "market-nickname-price";
          panelStateRevision += 1;
          await render();
          await reply.answer("Review the proposed price in the setup panel. It has not been saved yet.");
          return;
        }
        if (action === "market-price-enter" && component.isButton()) {
          const reply = await askNumber(component, {
            name: "price",
            title: "Set personal +1 price",
            label: "Price in Duskits (whole, max 1000000)",
            value: String(pendingPrice ?? state.config.market.personalPlusOne.priceDuskits),
            required: true,
          });
          if (!reply) return;
          const parsedPrice = Number(reply.value);
          if (!Number.isSafeInteger(parsedPrice) || parsedPrice < 1 || parsedPrice > 1_000_000) {
            await reply.answer("Enter a whole number from 1 to 1000000. No setting was changed.");
            return;
          }
          pendingPrice = parsedPrice;
          page = "market-price-review";
          panelStateRevision += 1;
          await render();
          await reply.answer("Review the proposed price in the setup panel. It has not been saved yet.");
          return;
        }
        if (action === "earning-rule-amount" && component.isButton() && earningDraft) {
          const draft = earningDraft;
          const max = DUSK_EARNING_RULE_DEFAULTS[draft.id].max;
          const reply = await askNumber(component, {
            name: "amount",
            title: "Set earning rate",
            label: `Duskits per activity (1 to ${max})`,
            value: String(draft.amount),
            required: true,
          });
          if (!reply) return;
          const amount = Number(reply.value);
          if (!Number.isSafeInteger(amount) || amount < 1 || amount > max) {
            await reply.answer(`Enter a whole number from 1 to ${max}. No setting was changed.`);
            return;
          }
          earningDraft = { ...draft, amount };
          page = "earning-rule-edit";
          panelStateRevision += 1;
          await render();
          await reply.answer("Review the new rate in the setup panel. It has not been saved yet.");
          return;
        }
        if (action === "eligibility-rule-duration" && component.isButton() && ruleDraft) {
          const draft = ruleDraft;
          const reply = await askNumber(component, {
            name: "days",
            title: "Set lookback days",
            label: `Days (1-${DUSK_ELIGIBILITY_MAX_DAYS}, blank for default)`,
            value: draft.durationDays === null ? "" : String(draft.durationDays),
            required: false,
          });
          if (!reply) return;
          const days = reply.value === "" ? null : Number(reply.value);
          if (days !== null && (!Number.isSafeInteger(days) || days < 1 || days > DUSK_ELIGIBILITY_MAX_DAYS)) {
            await reply.answer(`Enter a whole number from 1 to ${DUSK_ELIGIBILITY_MAX_DAYS}, or leave it blank. No setting was changed.`);
            return;
          }
          ruleDraft = { ...draft, durationDays: days };
          panelStateRevision += 1;
          await render();
          await reply.answer("Review the change in the setup panel. It has not been saved yet.");
          return;
        }

        await component.deferUpdate();
        const notify = (content: string) => component.followUp({ content, ephemeral: true, allowedMentions: { parse: [] } });
        if (!(await freshlyVerifiedAdministrator(component))) {
          await notify(denial);
          return;
        }
        const latestAuthority = await getDuskGuildEconomyAuthority(guildId);
        const latestRevision = latestAuthority.source === "database" ? latestAuthority.config.revision : -1;
        if (latestRevision !== state.revision) {
          await notify(stale);
          return;
        }
        const authorization = validateDuskSetupPanelAction({
          panelGuildId: guildId,
          interactionGuildId: component.guildId,
          panelOwnerId: interaction.user.id,
          actorId: component.user.id,
          isFreshAdministrator: true,
          control,
          current: {
            configRevision: latestRevision,
            panelStateRevision,
            action,
            memberId: null,
            ...ruleBinding(action),
            evidenceRevision: null,
          },
        });
        if (!authorization.allowed) {
          await notify("This setup control is stale or no longer authorized. Reopen the panel and try again.");
          return;
        }

        // Advance the panel revision before asynchronous work so concurrent or replayed controls become stale.
        panelStateRevision += 1;
        if (action.startsWith("navigate")) pendingChoice = null;
        if (action === "navigate" && component.isStringSelectMenu()) {
          const selectedPage = component.values[0];
          if (selectedPage && isDuskSetupPanelPage(selectedPage)) page = selectedPage;
        } else if (action.startsWith("navigate-") && component.isButton()) {
          const selectedPage = action.slice("navigate-".length);
          if (isDuskSetupPanelPage(selectedPage)) page = selectedPage;
        } else if (action === "earning-rule-select" && component.isStringSelectMenu()) {
          const ruleId = component.values[0] ?? "";
          if (isDuskEarningRuleId(ruleId)) {
            earningDraft = earningRuleViews(state.config).find((rule) => rule.id === ruleId) ?? null;
            page = "earning-rule-edit";
          }
        } else if (action === "earning-rule-status" && component.isStringSelectMenu() && earningDraft) {
          const status = component.values[0];
          if (status === "on" || status === "off") earningDraft = { ...earningDraft, enabled: status === "on" };
        } else if (action === "earning-rule-confirm" && earningDraft) {
          const { id, enabled, amount } = earningDraft;
          await save(component.user.id, { earning: { rules: { [id]: { enabled, amount } } } },
            `Guild administrator set earning rule ${id} to +${amount} ${enabled ? "on" : "off"}`);
          page = "earning-rules";
        } else if (action === "eligibility-rule-select" && component.isStringSelectMenu()) {
          const ruleId = component.values[0] ?? "";
          if (isDuskEligibilityRuleId(ruleId)) {
            const setting = duskEligibilityRuleSetting(state.config, ruleId);
            ruleDraft = { ruleId, status: setting.enabled ? "required" : "disabled", durationDays: setting.days };
            page = "eligibility-rule-edit";
          }
        } else if (action === "eligibility-rule-status" && component.isStringSelectMenu() && ruleDraft) {
          const status = component.values[0];
          if (status === "required" || status === "disabled") ruleDraft = { ...ruleDraft, status };
        } else if (action === "eligibility-rule-confirm" && ruleDraft && isDuskEligibilityRuleId(ruleDraft.ruleId) && ruleDraft.status) {
          const enabled = ruleDraft.status === "required";
          await save(component.user.id, { market: { eligibility: { [ruleDraft.ruleId]: { enabled, days: ruleDraft.durationDays } } } },
            `Guild administrator ${enabled ? "required" : "disabled"} eligibility rule ${ruleDraft.ruleId}`);
          page = "eligibility-rules";
        } else if (action.endsWith("-choice") && component.isStringSelectMenu()) {
          const setting = action.slice(0, -"-choice".length);
          const value = component.values[0];
          pendingChoice = isDuskSetupSetting(setting) && value ? { setting, value } : null;
        } else if (action.endsWith("-save")) {
          const setting = action.slice(0, -"-save".length);
          const choice = pendingChoice?.setting === setting ? pendingChoice.value : null;
          if (!isDuskSetupSetting(setting) || !choice || choice === duskSetupSettingValue(state.config, setting)) {
            await notify("Choose a different value before saving. No setting was changed.");
          } else if (setting === "earning") {
            await save(component.user.id, { earning: choice === "on" ? { enabled: true, effectiveStartsAt: new Date().toISOString() } : { enabled: false } },
              choice === "on" ? "Guild administrator enabled earning" : "Guild administrator held earning");
            page = "earning";
          } else if (setting === "proactive") {
            await save(component.user.id, { proactiveSwap: choice === "on" ? { enabled: true, effectiveStartsAt: new Date().toISOString() } : { enabled: false } },
              choice === "on" ? "Guild administrator enabled proactive swap earning" : "Guild administrator held proactive swap earning");
            page = "earning";
          } else if (setting === "account-policy") {
            const requireVerifiedAccounts = choice === "verified";
            await save(component.user.id, { accountEligibility: { requireVerifiedAccounts } }, requireVerifiedAccounts
              ? "Guild administrator required verified accounts for account rewards"
              : "Guild administrator allowed current linked accounts for account rewards");
            page = "eligibility";
          } else if (setting === "paid") {
            if (choice === "on" && state.config.transfer.mode !== "on") {
              await notify("Open Transfer Hub before enabling paid transfers. No setting was changed.");
            } else {
              await save(component.user.id, { transfer: choice === "on" ? { paidEnabled: true, paidEffectiveStartsAt: new Date().toISOString() } : { paidEnabled: false } },
                choice === "on" ? "Guild administrator enabled paid transfers" : "Guild administrator held paid transfers");
            }
            page = "transfer";
          } else if (setting === "nickname-item") {
            if (choice === "on" && duskCleanNicknameSetting(state.config).priceDuskits === null) {
              await notify("Set a price first. The item stays off.");
            } else {
              await save(component.user.id, { market: { cleanNickname: { enabled: choice === "on" } } },
                `Guild administrator turned the clean nickname ${choice === "on" ? "on" : "off"}`);
            }
            page = "market-nickname";
          } else if (setting === "market-item") {
            const market = choice === "on" && state.config.market.mode === "open" ? await canStartDuskMarketPurchase(guildId) : null;
            if (market && (market.source === "unavailable" || !market.roleId)) {
              await notify("Choose and validate a guild-local award role first. The item stays off.");
            } else {
              await save(component.user.id, { market: { personalPlusOne: { enabled: choice === "on" } } },
                `Guild administrator turned personal +1 ${choice === "on" ? "on" : "off"}`);
            }
            page = "market-item";
          } else if (choice === "held") {
            await save(component.user.id, { market: { mode: "held" } }, "Guild administrator held new Market purchases");
            page = "market";
          } else {
            const market = await canStartDuskMarketPurchase(guildId);
            const nicknameOnly = market.source !== "unavailable" &&
              isDuskNicknameSellable(state.config, isDuskRewardSaleApproved("clean-nickname")) &&
              (!market.roleId || Boolean(await createDiscordRoleGateway(guild).grantProblem(market.roleId)));
            if (nicknameOnly) {
              await save(component.user.id, { market: { mode: "open", personalPlusOne: { enabled: false } } },
                "Guild administrator opened the Market for the clean nickname only");
            } else if (market.source === "unavailable" || !market.roleId) {
              await notify("Choose and validate a guild-local award role first. Market remains closed.");
            } else {
              await save(component.user.id, { market: { mode: "open", personalPlusOne: { enabled: true } } }, "Guild administrator confirmed +1 role delivery and giveaway counting are ready");
            }
            page = "market";
          }
        } else if (action === "market-item-select" && component.isStringSelectMenu()) {
          if (component.values[0] === "personal-plus-one") page = "market-item";
          else if (component.values[0] === "clean-nickname") page = "market-nickname";
        } else if (action === "market-role" && component.isRoleSelectMenu()) {
          const roleId = component.values[0];
          const problem = await createDiscordRoleGateway(guild).grantProblem(roleId);
          if (problem) {
            await component.followUp({ content: problem, ephemeral: true });
            await render();
            return;
          }
          await save(component.user.id, { market: { personalPlusOne: { roleId } } }, "Guild administrator selected the personal +1 award role");
          page = "market-item";
        } else if (action === "transfer-clans" && component.isStringSelectMenu()) {
          const currentTracked = await prisma.trackedClanGuildConfig.findMany({ where: { guildId }, select: { clanTag: true } });
          const allowed = new Set(currentTracked.map((row) => row.clanTag));
          if (component.values.some((tag) => !allowed.has(tag)) || component.values.length < 2 || component.values.length > 12) {
            await component.followUp({ content: "Select 2 to 12 clans tracked in this guild. No setting was changed.", ephemeral: true });
            await render();
            return;
          }
          await save(component.user.id, {
            transfer: {
              clanTags: component.values,
              mode: "preview",
              paidEnabled: false,
              effectiveStartsAt: state.config.transfer.effectiveStartsAt ?? new Date().toISOString(),
            },
          }, "Guild administrator selected transfer clans for preview");
          page = "transfer";
        } else if (action === "transfer-hold") {
          await save(component.user.id, { transfer: { mode: "off", paidEnabled: false } }, "Guild administrator held Transfer Hub");
          page = "transfer";
        } else if (action === "transfer-preview") {
          const survey = await transferHubService.surveyQualifyingPairs(guildId, state.config.transfer.clanTags);
          if (survey.status !== "ok" || survey.pairs.length === 0) {
            const reason = survey.status === "reference_unavailable"
              ? `The approved composition reference is unavailable; Transfer Hub remains closed.\n${transferSurveyDiagnosticsText(survey)}`
              : `No potential pair exists in the selected clans; Transfer Hub remains closed.\n${transferSurveyDiagnosticsText(survey)}`;
            await component.followUp({ content: reason, ephemeral: true, allowedMentions: { parse: [] } });
            page = "transfer";
          } else {
            const holds = await readTransferHold();
            if (holds.offers || holds.acceptance) {
              await component.followUp({ content: "A platform transfer hold is active. Transfer Hub remains closed.", ephemeral: true });
              page = "transfer";
            } else {
              pendingTransferConfirmation = { revision: state.revision, expiresAt: Date.now() + 120_000, clanTags: [...state.config.transfer.clanTags] };
              const sample = survey.pairs[0]!.moves.map((move) => `${move.playerTag}: ${move.fromClanTag} → ${move.toClanTag}`).join("\n");
              const capture = survey.sourceSyncedAt ? `<t:${Math.floor(survey.sourceSyncedAt.getTime() / 1000)}:R>` : "unknown / not available";
              const reference = survey.referenceLastSuccessAt ? `<t:${Math.floor(Date.parse(survey.referenceLastSuccessAt) / 1000)}:R>` : "unknown / not available";
              await component.followUp({ content: `Fresh transfer preview (${survey.pairs.length} potential pair(s); ${survey.actionable.pairs} can be offered today).\nRoster capture: ${capture} · approved reference: ${reference}\nSample potential pair:\n${sample}\nClick **Confirm transfers** within two minutes to enable new admissions. The pair and platform holds will be checked again.`, ephemeral: true, allowedMentions: { parse: [] } });
              page = "transfer-review";
            }
          }
        } else if (action === "transfer-confirm") {
          if (!pendingTransferConfirmation || pendingTransferConfirmation.revision !== state.revision || pendingTransferConfirmation.expiresAt <= Date.now() || pendingTransferConfirmation.clanTags.join("\n") !== state.config.transfer.clanTags.join("\n")) {
            pendingTransferConfirmation = null;
            await component.followUp({ content: "The transfer preview expired or settings changed. Preview the pair again before opening Transfer Hub.", ephemeral: true });
            page = "transfer";
          } else {
            const survey = await transferHubService.surveyQualifyingPairs(guildId, state.config.transfer.clanTags);
            const holds = await readTransferHold();
            if (survey.status !== "ok" || survey.pairs.length === 0 || holds.offers || holds.acceptance) {
              pendingTransferConfirmation = null;
              const reason = survey.status !== "ok"
                ? "The approved composition reference is unavailable; Transfer Hub remains closed."
                : survey.pairs.length === 0
                  ? `No potential pair exists now; Transfer Hub remains closed.\n${transferSurveyDiagnosticsText(survey)}`
                  : "A platform transfer hold is active. Transfer Hub remains closed.";
              await component.followUp({ content: reason, ephemeral: true, allowedMentions: { parse: [] } });
              page = "transfer";
            } else {
              await save(component.user.id, { transfer: { mode: "on" } }, "Guild administrator confirmed Transfer Hub activation after pair preview");
              page = "transfer";
            }
          }
        } else if (action === "market-nickname-price-confirm") {
          if (pendingNicknamePrice === null) {
            await component.followUp({ content: "Enter a valid price before confirming. No setting was changed.", ephemeral: true });
          } else {
            await save(component.user.id, { market: { cleanNickname: { priceDuskits: pendingNicknamePrice } } }, "Guild administrator confirmed the clean nickname price");
            page = "market-nickname";
          }
        } else if (action === "market-price-confirm") {
          if (pendingPrice === null || !Number.isSafeInteger(pendingPrice) || pendingPrice < 1 || pendingPrice > 1_000_000) {
            await component.followUp({ content: "Enter a valid price before confirming. No setting was changed.", ephemeral: true });
          } else {
            await save(component.user.id, { market: { personalPlusOne: { priceDuskits: pendingPrice } } }, "Guild administrator confirmed the personal +1 price");
            page = "market-item";
          }
        } else {
          await component.followUp({ content: "This action is unavailable from the current service. No setting was changed.", ephemeral: true });
          await render();
          return;
        }
        await render();
      } catch (error) {
        logDozzle("warn", `[dusk] event=setup_component_failed error=${formatError(error)}`);
        const messageText = error instanceof DuskGuildEconomyStaleRevisionError
          ? "Settings changed while this panel was open. Refresh and try again."
          : "Dusk could not complete that. Nothing was changed. Try again, or reopen `/dusk setup`.";
        if (!component.replied && !component.deferred) await component.reply({ content: messageText, ephemeral: true }).catch(() => undefined);
        else await component.followUp({ content: messageText, ephemeral: true }).catch(() => undefined);
        await render().catch(() => undefined);
      }
    finally {
      handlingInteraction = false;
    }
  });
  collector.on("end", async () => {
    active = false;
    liveSetupPanels.delete(prefix);
    // A Components V2 message cannot be emptied, so the controls are replaced with a notice.
    await interaction.editReply(buildDuskSetupErrorView("This setup panel expired. Run `/dusk setup` again.")).catch(() => undefined);
  });
}

async function replyToUnauthorizedButton(button: MessageComponentInteraction): Promise<void> {
  await button.reply({
    content: "This wallet history belongs to another user.",
    ephemeral: true,
  });
}

registerGuildSetupHooks({ openEconomyPanel: runDuskSetupPanel });

export const Dusk: Command = {
  name: "dusk",
  description: "Configure this guild's Dusk economy",
  options: [{
    name: "setup",
    description: "Set up Dusk in this server (Administrator only)",
    type: ApplicationCommandOptionType.Subcommand,
    options: [],
  }, {
    name: "admin",
    description: "Manage a member's eligibility, Duskits, history and audit (Administrator only)",
    type: ApplicationCommandOptionType.Subcommand,
    options: [],
  }],
  suppressVisibilityOption: true,
  enforcedAudience: { audience: "administrator" },
  run: async (
    _client: Client,
    interaction: ChatInputCommandInteraction,
    cocService: CoCService,
  ) => {
    let subcommand: string | null = null;
    try {
      subcommand = interaction.options.getSubcommand(false);
    } catch {
      // Discord may deliver an interaction created from a stale Boolean registration.
    }
    if (subcommand === "setup") {
      // Other servers get onboarding and the hub; the primary server keeps its economy panel.
      const primaryId = String(process.env.GUILD_ID ?? "").trim();
      if (primaryId && interaction.guildId && interaction.guildId !== primaryId) {
        await runGuildSetup(interaction, cocService);
        return;
      }
      await runDuskSetupPanel(interaction);
      return;
    }
    if (subcommand === "admin") {
      await runDuskAdminHub(interaction);
      return;
    }
    if (interaction.commandName !== "duskit") {
      await interaction.reply({
        // A server without Duskits is not sent to `/duskit`.
        content: interaction.guildId && !guildDuskitsOpen(interaction.guildId)
          ? "Use `/dusk setup` to configure this server."
          : "The private wallet is now opened with `/duskit`. Use `/dusk setup` to configure this guild.",
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const discordUserId = interaction.user.id;
    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({
        content: "Duskits wallets are scoped to a server. Run this command in a server.",
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
      return;
    }
    await interaction.deferReply({ ephemeral: true });

    try {
      if (interaction.commandName === "duskit") {
        if (!(await readDuskitsEnabled(guildId))) {
          await interaction.editReply({ content: "Duskits are not enabled in this server yet.", embeds: [], components: [] });
          return;
        }
        await enrollDuskMember({ guildId, discordUserId });
        await duskLedgerService.ensureWallet(guildId, discordUserId);
      }
      const currencyEmoji = getDuskitsEmoji(interaction.guild);
      const walletEmbed = await loadWalletEmbed(guildId, discordUserId, currencyEmoji);
      const customIdPrefix = `dusk:${interaction.id}`;

      await interaction.editReply({
        embeds: [walletEmbed],
        components: [
          await buildWalletRow(customIdPrefix, guildId, discordUserId),
        ],
        allowedMentions: { parse: [] },
      });

      const message = await interaction.fetchReply();
      if (!("createMessageComponentCollector" in message)) return;

      const collector = message.createMessageComponentCollector({
        time: HISTORY_TIMEOUT_MS,
        filter: (button) => button.customId.startsWith(customIdPrefix),
      });
      const historyPages: Array<ReturnType<typeof buildHistoryState>> = [];
      // One ID per rendered offer, so repeated clicks on it are the same purchase.
      let purchaseRequestId = randomUUID();
      let purchaseConfigRevision: number | null = null;

      collector.on("collect", async (button: MessageComponentInteraction) => {
        try {
          // Collectors are independent EventEmitter listeners; the central listener's
          // return does not stop this callback. Silently drop revoked/stale controls.
          if (!isCurrentAdditionalGuildCommandAllowed(guildId, "dusk")) return;
          if (button.user.id !== discordUserId) {
            await replyToUnauthorizedButton(button);
            return;
          }

          const action = button.customId.slice(customIdPrefix.length + 1);
          if (action === "transfers" || action.startsWith("xfer-")) {
            await handleTransferComponent(button, customIdPrefix, guildId, discordUserId);
            return;
          }

          // Each reward screen acknowledges and rechecks itself.
          if (action === "nick" || action.startsWith("nick-")) {
            await handleDuskNicknameMarket(button, { prefix: customIdPrefix, guildId, discordUserId });
            return;
          }
          if (action === "spon" || action.startsWith("spon-")) {
            await handleDuskSponsorshipMarket(button, { prefix: customIdPrefix, guildId, discordUserId });
            return;
          }

          if (!["history", "market", "buy", "confirm", "wallet", "older", "newer"].includes(action)) return;
          // Acknowledge first: every read below can outlast Discord's three-second window.
          await button.deferUpdate();
          const notify = (content: string) => button.followUp({ content, ephemeral: true });

          if (button.customId === `${customIdPrefix}:history`) {
            const page = await duskLedgerService.listEntryPage(
              guildId,
              discordUserId,
              null,
              HISTORY_PAGE_SIZE,
            );
            historyPages.splice(0, historyPages.length, buildHistoryState(page, null));
            await button.editReply({
              embeds: [buildHistoryEmbed(page, 1, getDuskitsEmoji(button.guild))],
              components: [buildHistoryRow(customIdPrefix, 1, page)],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:market`) {
            const marketConfig = await getDuskMarketGuildConfig(guildId);
            const personal = marketConfig.source !== "unavailable" && showsPersonalItem(marketConfig, guildId);
            if (button.guildId !== guildId || (!personal && !(await hasDuskMarketRewards({ guildId, discordUserId })))) {
              await notify("Dusk Market preview is not enabled here.");
              return;
            }
            const currencyEmoji = getDuskitsEmoji(button.guild);
            const rewards = await buildDuskMarketRewards({ guildId, discordUserId, prefix: customIdPrefix, currencyEmoji })
              .catch(() => null);
            const embeds: EmbedBuilder[] = [];
            let state: MarketPurchaseState = "closed";
            let price: number = DUSK_MARKET_ITEM.priceDuskits;
            if (personal) {
              const preview = await duskMarketService.getPreview({ guildId, discordUserId });
              state = await resolvePurchaseState(preview, { guildId, discordUserId });
              price = preview.item.priceDuskits;
              purchaseRequestId = randomUUID();
              purchaseConfigRevision = preview.configRevision;
              embeds.push(buildMarketEmbed(preview, state, currencyEmoji));
            }
            if (rewards) embeds.push(rewards.embed);
            if (!embeds.length) {
              await notify("Dusk Market could not be read. Try again.");
              return;
            }
            await button.editReply({
              content: "",
              embeds,
              components: [buildMarketRow(customIdPrefix, state, price, currencyEmoji), ...(rewards?.row ? [rewards.row] : [])],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:buy` || button.customId === `${customIdPrefix}:confirm`) {
            const purchaseConfig = await canStartDuskMarketPurchase(guildId);
            if (button.guildId !== guildId || !button.guild || purchaseConfig.source === "unavailable" || !purchaseConfig.enabled) {
              await notify("Purchasing is not open here.");
              return;
            }
            if (button.customId === `${customIdPrefix}:buy`) {
              if (!(await isDuskMarketPurchaseOpen(guildId))) {
                await notify("Purchases are temporarily paused. Nothing was charged.");
                return;
              }
              const preview = await duskMarketService.getPreview({ guildId, discordUserId });
              purchaseConfigRevision = preview.configRevision;
              await button.editReply({
                embeds: [buildMarketEmbed(preview, "confirm", getDuskitsEmoji(button.guild))],
                components: [buildMarketRow(customIdPrefix, "confirm", preview.item.priceDuskits, getDuskitsEmoji(button.guild))],
                allowedMentions: { parse: [] },
              });
              return;
            }
            const content = await duskEntitlementService
              .purchase({
                guildId,
                discordUserId,
                requestId: purchaseRequestId,
                expectedConfigRevision: purchaseConfigRevision,
                roles: createDiscordRoleGateway(button.guild),
              })
              .then(purchaseResultText)
              .catch(
                () =>
                  "Dusk could not confirm the purchase. Duskits are only spent after the role is verified; open Dusk Market to check.",
              );
            await button.editReply({
              content,
              embeds: [],
              components: [buildMarketRow(customIdPrefix, "none", DUSK_MARKET_ITEM.priceDuskits, getDuskitsEmoji(button.guild))],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:wallet`) {
            await button.editReply({
              content: "",
              embeds: [await loadWalletEmbed(guildId, discordUserId, getDuskitsEmoji(button.guild))],
              components: [
                await buildWalletRow(customIdPrefix, guildId, discordUserId),
              ],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (!historyPages.length) return;
          if (button.customId === `${customIdPrefix}:older`) {
            const current = historyPages.at(-1)!;
            if (current.page.hasMore && current.page.nextCursor && historyPages.length < HISTORY_MAX_PAGES) {
              const page = await duskLedgerService.listEntryPage(
                guildId,
                discordUserId,
                current.page.nextCursor,
                HISTORY_PAGE_SIZE,
              );
              historyPages.push(buildHistoryState(page, current.page.nextCursor));
            }
          } else if (button.customId === `${customIdPrefix}:newer` && historyPages.length > 1) {
            historyPages.pop();
          } else {
            return;
          }

          const current = historyPages.at(-1)!;
          await button.editReply({
            embeds: [buildHistoryEmbed(current.page, historyPages.length, getDuskitsEmoji(button.guild))],
            components: [buildHistoryRow(customIdPrefix, historyPages.length, current.page)],
            allowedMentions: { parse: [] },
          });
        } catch (error) {
          logDozzle("warn", `[dusk] event=component_failed error=${formatError(error)}`);
          if (!button.replied && !button.deferred) {
            // An expired interaction rejects this too, and nothing above the collector would handle it.
            await button
              .reply({
                content: "Duskits wallet history is temporarily unavailable. Please try again later.",
                ephemeral: true,
              })
              .catch(() => undefined);
          } else if (button.customId === `${customIdPrefix}:wallet`) {
            await button
              .followUp({ content: "Duskits wallet is temporarily unavailable. Please try again later.", ephemeral: true })
              .catch(() => undefined);
          } else if (button.customId.startsWith(`${customIdPrefix}:xfer`) || button.customId === `${customIdPrefix}:transfers`) {
            await button
              .followUp({ content: "Clan transfers are temporarily unavailable. Please try again later.", ephemeral: true })
              .catch(() => undefined);
          } else {
            await button
              .followUp({ content: "Duskits are temporarily unavailable. Please try again later.", ephemeral: true })
              .catch(() => undefined);
          }
        }
      });

      collector.on("end", async () => {
        await interaction.editReply({ components: [] }).catch(() => undefined);
      });
    } catch {
      await interaction.editReply({
        content: "Duskits wallet is temporarily unavailable. Please try again later.",
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
    }
  },
};

/** Purpose: the permanent member-facing economy entry; `/dusk setup` remains the admin panel. */
export const Duskit: Command = {
  ...Dusk,
  name: "duskit",
  description: "Open your private Duskits economy portal",
  options: [],
  enforcedAudience: undefined,
};

/** Purpose: standalone private entry to the independently gated Transfer Hub. */
export const TransferHub: Command = {
  name: "transfer-hub",
  description: "Open your private, voluntary Clan Transfer Hub",
  options: [],
  suppressVisibilityOption: true,
  run: async (_client: Client, interaction: ChatInputCommandInteraction) => {
    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({ content: "Clan transfers are available only inside an enabled server.", ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    try {
      if (!(await findDuskEnrollment(guildId, interaction.user.id))) {
        const content = !guildDuskitsOpen(guildId)
          ? "Duskits are not open in this server yet."
          : "Open `/duskit` first to enroll in this server's Duskits economy.";
        await interaction.editReply({ content, embeds: [], components: [] });
        return;
      }
      if (!(await readEffectiveTransferScope(guildId))) {
        await interaction.editReply({ content: "Clan transfers are not enabled here.", embeds: [], components: [] });
        return;
      }
      const prefix = `dusk:${interaction.id}`;
      const discordUserId = interaction.user.id;
      const swapsOpen = await isTransferAcceptEnabledEffective(guildId);
      const view = buildTransferPanelView(
        prefix,
        await transferHubService.getPanel(guildId, discordUserId),
        swapsOpen ? { discordUserId, swaps: await transferSwapService.listForMember(guildId, discordUserId), rewardsPaused: (await readTransferHold()).payout } : undefined,
        undefined,
        getDuskitsEmoji(interaction.guild),
      );
      await interaction.editReply({ ...view, allowedMentions: { parse: [] } });
      const message = await interaction.fetchReply();
      if (!("createMessageComponentCollector" in message)) return;
      const collector = message.createMessageComponentCollector({
        time: HISTORY_TIMEOUT_MS,
        filter: (component) => component.customId.startsWith(prefix),
      });
      collector.on("collect", async (component: MessageComponentInteraction) => {
        if (!isCurrentAdditionalGuildCommandAllowed(guildId, "transfer-hub")) return;
        if (component.user.id !== discordUserId) return replyToUnauthorizedButton(component);
        try {
          await handleTransferComponent(component, prefix, guildId, discordUserId);
        } catch (error) {
          logDozzle("warn", `[dusk] event=transfer_component_failed error=${formatError(error)}`);
          const unavailable = { content: "Clan transfers are temporarily unavailable. Please try again later.", ephemeral: true };
          await (component.deferred || component.replied ? component.followUp(unavailable) : component.reply(unavailable)).catch(() => undefined);
        }
      });
      collector.on("end", async () => interaction.editReply({ components: [] }).catch(() => undefined));
    } catch {
      await interaction.editReply({ content: "The Transfer Hub is temporarily unavailable. No transfer was started.", embeds: [], components: [], allowedMentions: { parse: [] } });
    }
  },
};
