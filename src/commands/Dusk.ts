import {
  ApplicationCommandOptionType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  ModalBuilder,
  MessageComponentInteraction,
  PermissionFlagsBits,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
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
import { findEffectiveDuskEarningProgram } from "../services/DuskEarningPolicy";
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
  isDuskMarketActiveRuntime,
} from "../services/DuskMarketService";
import { getDuskMarketPurchaseControl, isDuskMarketPurchaseOpen } from "../services/DuskMarketPurchaseControl";
import { readEffectiveTransferScope, transferHubService } from "../services/TransferHubService";
import { transferSwapService, type TransferSwapRefusal } from "../services/TransferSwapService";
import { readTransferHold } from "../services/TransferHold";
import { isTransferAcceptEnabledEffective } from "../services/TransferSwapState";
import { readDuskEarningControlStatus } from "../services/DuskEarningRuntimeControl";
import { isCurrentAdditionalGuildCommandAllowed } from "../services/AdditionalGuildCommandRegistration";
import { DUSKIT_EMOJI_COMPONENT, formatDuskits, getDuskitsEmoji } from "../helper/duskitsDisplay";
import { buildTransferOffersView, buildTransferPanelView } from "./DuskTransfers";
import {
  DuskGuildEconomyStaleRevisionError,
  getDuskGuildEconomyAuthority,
  updateDuskGuildEconomySettings,
} from "../services/DuskGuildEconomySettings";
import { enrollDuskMember, findDuskEnrollment } from "../services/DuskGuildEnrollmentService";

const RECENT_ENTRY_LIMIT = 5;
const HISTORY_PAGE_SIZE = 8;
const HISTORY_MAX_PAGES = 50;
const HISTORY_TIMEOUT_MS = 10 * 60 * 1000;

function formatAmount(amount: number): string {
  return amount > 0 ? `+${amount}` : String(amount);
}

/** Purpose: explain a closed setup survey with aggregate reasons and no player identities. */
function transferSurveyDiagnosticsText(survey: Awaited<ReturnType<typeof transferHubService.surveyQualifyingPairs>>): string {
  const reasonLabels: Record<string, string> = {
    ownership_unverified: "token ownership unverified",
    account_link_unavailable: "account link unavailable",
    not_in_scope_clan: "not in a selected clan",
    leadership_account: "leadership or rep account",
    filler: "registered filler",
    home_transfer_pending: "Home transfer pending",
    recently_moved: "not resident for two boundaries",
    residence_unproven: "two recent unambiguous residence boundaries unavailable",
    unknown_weight: "account weight unknown",
    clan_not_ready: "clan not confirmed/full/weighted",
    swap_in_progress: "swap already in progress",
    recently_rewarded: "30-day reward cooldown",
    clan_paused: "clan paused",
    account_locked: "account locked",
    composition_unscorable: "composition could not be scored",
    composition_regressed: "score or similar-roster count would fall",
    no_similar_roster_gain: "no similar-roster count would rise",
  };
  const reasons = Object.entries(survey.excluded)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => `${reasonLabels[reason] ?? reason.replaceAll("_", " ")} ${count}`);
  const pairReasons = Object.entries(survey.diagnostics.pairRejections)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reasonLabels[reason] ?? reason.replaceAll("_", " ")} ${count}`);
  const pairShape = survey.diagnostics.candidatePairCount > 0
    ? `${survey.diagnostics.candidatePairCount} cross-member, cross-clan pair(s) scored; ${survey.diagnostics.qualifyingPairCount} qualify${pairReasons.length ? ` (${pairReasons.join(", ")})` : ""}.`
    : `No cross-member, cross-clan pair to score (${survey.diagnostics.sameMemberPairCount} same-member and ${survey.diagnostics.sameClanPairCount} same-clan combinations).`;
  const freshness = survey.sourceSyncedAt ? ` Latest roster capture: <t:${Math.floor(survey.sourceSyncedAt.getTime() / 1000)}:R>.` : " Latest roster capture: unavailable.";
  const reference = survey.referenceLastSuccessAt
    ? ` Approved reference last succeeded <t:${Math.floor(Date.parse(survey.referenceLastSuccessAt) / 1000)}:R>.`
    : " Approved reference timestamp: unavailable.";
  return `Setup survey: ${survey.diagnostics.eligibleAccountCount}/${survey.diagnostics.linkedAccountCount} linked accounts pass eligibility across ${survey.diagnostics.selectedClanCount} selected clans; evidence covers ${survey.diagnostics.observedClanCount}. Clan readiness: ${survey.diagnostics.clanReadiness.confirmed} confirmed, ${survey.diagnostics.clanReadiness.completeRoster} full rosters, ${survey.diagnostics.clanReadiness.fullyWeighted} fully weighted (full means 50 members). ${pairShape}${reasons.length ? ` Account exclusions can overlap: ${reasons.join(", ")}.` : ""} This setup survey treats linked accounts as hypothetical volunteers; saved opt-ins do not gate it. Residence proof needs two unambiguous sync boundaries in the last seven days.${freshness}${reference}`;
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

async function buildWalletRow(customIdPrefix: string, guildId: string): Promise<ActionRowBuilder<ButtonBuilder>> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:history`)
      .setLabel("View History")
      .setStyle(ButtonStyle.Primary),
  );
  const market = await getDuskMarketGuildConfig(guildId);
  if (market.itemEnabled || (market.source === "legacy" && isDuskMarketEnabled(guildId))) {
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
  if (component.guildId !== guildId || !(await readEffectiveTransferScope(guildId))) {
    await component.reply({ content: "Clan transfers are not enabled here.", ephemeral: true });
    return;
  }
  await component.deferUpdate();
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

type GuildSetupState = { config: import("../services/DuskGuildEconomySettings").DuskGuildEconomyConfig; revision: number };

function buildDuskSetupView(input: {
  state: GuildSetupState;
  customId: string;
  trackedClanOptions: Array<{ tag: string; name: string }>;
  marketHold: string;
  transferHold: Awaited<ReturnType<typeof readTransferHold>>;
  transferConfirmationPending: boolean;
  earningRuntimeReady: boolean;
  marketRuntimeReady: boolean;
  marketRoleStatus: string;
  currencyEmoji: string | null;
}): { embeds: EmbedBuilder[]; components: ActionRowBuilder<any>[] } {
  const { config } = input.state;
  const componentId = (action: string) => `${input.customId}:rev:${config.revision}:${action}`;
  const embed = new EmbedBuilder()
    .setTitle("Dusk economy setup")
    .setDescription(`Guild-only settings · revision ${config.revision} · changes are audited. Platform safety holds remain in force.`)
    .addFields(
      { name: "Earning", value: `${config.earning.enabled ? input.earningRuntimeReady ? "On" : "On · runtime blocked" : "Off"}${config.earning.effectiveStartsAt ? ` · from <t:${Math.floor(Date.parse(config.earning.effectiveStartsAt) / 1000)}:f>` : ""}`, inline: true },
      { name: "Proactive +8", value: `${config.proactiveSwap.enabled ? input.earningRuntimeReady ? "On" : "On · runtime blocked" : "Off"}${config.proactiveSwap.effectiveStartsAt ? ` · from <t:${Math.floor(Date.parse(config.proactiveSwap.effectiveStartsAt) / 1000)}:f>` : ""}`, inline: true },
      { name: "Transfer Hub", value: `${config.transfer.mode} · selected: ${config.transfer.clanTags.join(", ") || "none"} · paid ${config.transfer.paidEnabled ? `on from <t:${Math.floor(Date.parse(config.transfer.paidEffectiveStartsAt!) / 1000)}:f>` : "off"}\nOperator holds: offers ${input.transferHold.offers ? "held" : "clear"}, acceptance ${input.transferHold.acceptance ? "held" : "clear"}, payout ${input.transferHold.payout ? "held" : "clear"}`, inline: false },
      { name: "Market · personal +1", value: `${config.market.mode} · item ${config.market.personalPlusOne.enabled ? "enabled" : "disabled"} · ${formatDuskits(config.market.personalPlusOne.priceDuskits, input.currencyEmoji)} · role ${config.market.personalPlusOne.roleId ? `<@&${config.market.personalPlusOne.roleId}>` : "not set"}\nPlatform purchase gate: ${input.marketHold}`, inline: false },
      { name: "Market prerequisites", value: `Runtime: ${input.marketRuntimeReady ? "active production" : "blocked outside active production"} · award role: ${input.marketRoleStatus}. Opening the item confirms giveaway counting and delivery are ready; Dusk still checks eligibility and verifies the role before settling funds.` },
      { name: "Account eligibility", value: config.accountEligibility.requireVerifiedAccounts ? "Verified account required" : "Any current linked account · verification optional" },
    );

  const rows: ActionRowBuilder<any>[] = [];
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(componentId("earning")).setLabel(config.earning.enabled ? "Hold earning" : "Enable earning").setStyle(config.earning.enabled ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder().setCustomId(componentId("proactive")).setLabel(config.proactiveSwap.enabled ? "Hold +8" : "Enable +8").setStyle(config.proactiveSwap.enabled ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder().setCustomId(componentId("transfer-clans")).setLabel("Choose transfer clans").setStyle(ButtonStyle.Secondary).setDisabled(input.trackedClanOptions.length < 2),
  ));
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(componentId(config.transfer.mode === "on" ? "transfer-open" : input.transferConfirmationPending ? "transfer-confirm" : "transfer-open")).setLabel(config.transfer.mode === "on" ? "Hold transfers" : input.transferConfirmationPending ? "Confirm transfers" : "Preview transfer pair").setStyle(config.transfer.mode === "on" ? ButtonStyle.Secondary : ButtonStyle.Success).setDisabled(config.transfer.clanTags.length < 2),
    new ButtonBuilder().setCustomId(componentId("transfer-paid")).setLabel(config.transfer.paidEnabled ? "Hold paid transfers" : "Allow paid transfers").setStyle(config.transfer.paidEnabled ? ButtonStyle.Secondary : ButtonStyle.Success).setDisabled(config.transfer.mode !== "on"),
    new ButtonBuilder().setCustomId(componentId("market-role")).setLabel("Choose +1 award role").setStyle(ButtonStyle.Secondary),
  ));
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(componentId("market-price")).setLabel("Set +1 price").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(componentId("market-open")).setLabel(config.market.mode === "open" ? "Hold Market" : "Open Market").setStyle(config.market.mode === "open" ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder().setCustomId(componentId("account-policy")).setLabel(config.accountEligibility.requireVerifiedAccounts ? "Allow linked accounts" : "Require verified accounts").setStyle(ButtonStyle.Secondary),
  ));
  if (input.trackedClanOptions.length >= 2) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(componentId("clans"))
      .setPlaceholder("Select 2 to 12 guild-tracked clans")
      .setMinValues(2)
      .setMaxValues(Math.min(12, input.trackedClanOptions.length))
      .addOptions(input.trackedClanOptions.slice(0, 25).map(({ tag, name }) => ({ label: name.slice(0, 100), value: tag, description: tag, default: config.transfer.clanTags.includes(tag) })));
    rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu));
  }
  rows.push(new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
    new RoleSelectMenuBuilder().setCustomId(componentId("role")).setPlaceholder("Select a guild-local +1 award role").setMinValues(1).setMaxValues(1),
  ));
  return { embeds: [embed], components: rows };
}

async function freshlyVerifiedAdministrator(interaction: { guild: any; user: { id: string } }): Promise<boolean> {
  if (!interaction.guild) return false;
  const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true }).catch(() => null);
  return Boolean(member?.permissions.has(PermissionFlagsBits.Administrator));
}

async function runDuskSetupPanel(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guildId || !interaction.guild || !(await freshlyVerifiedAdministrator(interaction))) {
    await interaction.reply({ content: "A freshly verified Discord Administrator in this guild is required.", ephemeral: true, allowedMentions: { parse: [] } });
    return;
  }
  const guild = interaction.guild;
  await interaction.deferReply({ ephemeral: true });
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
    await interaction.editReply({ content: "Guild economy settings are unavailable. No setting was changed.", embeds: [], components: [] });
    return;
  }
  if (authority.source === "legacy") {
    await interaction.editReply({ content: "Durable guild settings are not enabled yet. An operator must complete the reviewed one-time compatibility import before this panel can change economy settings.", embeds: [], components: [] });
    return;
  }
  let state: GuildSetupState = {
    config: authority.config,
    revision: authority.config.revision,
  };
  let pendingTransferConfirmation: { revision: number; expiresAt: number } | null = null;
  const render = async () => {
    const marketControl = await getDuskMarketPurchaseControl(guildId);
    const roleId = state.config.market.personalPlusOne.roleId;
    const roleProblem = roleId ? await createDiscordRoleGateway(guild).grantProblem(roleId) : "not set";
    const earningRuntimeReady = (await readDuskEarningControlStatus(guildId)).enabled;
    const view = buildDuskSetupView({
      state,
      customId: prefix,
      trackedClanOptions,
      marketHold: marketControl,
      transferHold: await readTransferHold(),
      transferConfirmationPending: Boolean(pendingTransferConfirmation && pendingTransferConfirmation.revision === state.revision && pendingTransferConfirmation.expiresAt > Date.now()),
      earningRuntimeReady,
      marketRuntimeReady: isDuskMarketActiveRuntime(),
      marketRoleStatus: roleProblem ?? "ready",
      currencyEmoji: getDuskitsEmoji(guild),
    });
    await interaction.editReply({ ...view, allowedMentions: { parse: [] } });
  };
  await render();
  const message = await interaction.fetchReply();
  if (!("createMessageComponentCollector" in message)) return;
  const collector = message.createMessageComponentCollector({
    time: HISTORY_TIMEOUT_MS,
    filter: (component: MessageComponentInteraction) => component.customId.startsWith(`${prefix}:`),
  });
  collector.on("collect", async (component: MessageComponentInteraction) => {
    try {
      if (component.guildId !== guildId || component.user.id !== interaction.user.id || !(await freshlyVerifiedAdministrator(component))) {
        await component.reply({ content: "Only the verified administrator who opened this private panel may change these settings.", ephemeral: true });
        return;
      }
      const parsedAction = component.customId.slice(prefix.length + 1).match(/^rev:(\d+):([a-z-]+)$/);
      if (!parsedAction) {
        await component.reply({ content: "This setup control is invalid. Reopen the panel and try again.", ephemeral: true });
        return;
      }
      const componentRevision = Number(parsedAction[1]);
      const action = parsedAction[2]!;
      if (componentRevision !== state.revision) {
        await component.reply({ content: "Settings changed since this control was shown. Reopen the panel before making another change.", ephemeral: true });
        return;
      }
      const save = async (patch: import("../services/DuskGuildEconomySettings").DuskGuildEconomyPatch, reason: string, expectedRevision = state.revision) => {
        state.config = await updateDuskGuildEconomySettings({ guildId, expectedRevision, actor: component.user.id, reason, patch });
        state.revision = state.config.revision;
        pendingTransferConfirmation = null;
      };
      if (action === "market-price" && component.isButton()) {
        const modalRevision = state.revision;
        const modal = new ModalBuilder().setCustomId(`${prefix}:price:${modalRevision}`).setTitle("Set personal +1 price");
        const price = new TextInputBuilder().setCustomId("price").setLabel("Price in Duskits (whole, max 1000000)").setStyle(TextInputStyle.Short).setValue(String(state.config.market.personalPlusOne.priceDuskits)).setRequired(true).setMaxLength(7);
        modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(price));
        await component.showModal(modal);
        const submitted = await component.awaitModalSubmit({ time: 120_000, filter: (modalInteraction) => modalInteraction.customId === `${prefix}:price:${modalRevision}` && modalInteraction.user.id === interaction.user.id }).catch(() => null);
        if (!submitted) return;
        if (submitted.guildId !== guildId || !(await freshlyVerifiedAdministrator(submitted))) {
          await submitted.reply({ content: "Administrator permission could not be verified. No setting was changed.", ephemeral: true });
          return;
        }
        const parsedPrice = Number(submitted.fields.getTextInputValue("price").trim());
        if (!Number.isSafeInteger(parsedPrice) || parsedPrice < 1 || parsedPrice > 1_000_000) {
          await submitted.reply({ content: "Enter a whole number from 1 to 1000000. No setting was changed.", ephemeral: true });
          return;
        }
        try {
          await save({ market: { personalPlusOne: { priceDuskits: parsedPrice } } }, "Guild administrator confirmed the personal +1 price", modalRevision);
          await submitted.reply({ content: "Price saved. Existing reservations retain their original price.", ephemeral: true });
          await render();
        } catch (error) {
          await submitted.reply({ content: error instanceof DuskGuildEconomyStaleRevisionError ? "Settings changed while this form was open. Refresh the panel and try again." : "Price could not be saved. No setting was changed.", ephemeral: true });
        }
        return;
      }
      await component.deferUpdate();
      if (action === "earning") {
        const enabled = !state.config.earning.enabled;
        await save({ earning: { enabled, ...(enabled ? { effectiveStartsAt: new Date().toISOString() } : {}) } }, enabled ? "Guild administrator enabled earning" : "Guild administrator held earning");
      } else if (action === "proactive") {
        const enabled = !state.config.proactiveSwap.enabled;
        await save({ proactiveSwap: { enabled, ...(enabled ? { effectiveStartsAt: new Date().toISOString() } : {}) } }, enabled ? "Guild administrator enabled proactive swap earning" : "Guild administrator held proactive swap earning");
      } else if (action === "market-role" && component.isButton()) {
        await component.followUp({ content: "Choose the guild-local +1 award role from the role selector at the bottom of this panel.", ephemeral: true });
        return;
      } else if (action === "role" && component.isRoleSelectMenu()) {
        const roleId = component.values[0];
        const problem = await createDiscordRoleGateway(guild).grantProblem(roleId);
        if (problem) {
          await component.followUp({ content: problem, ephemeral: true });
          return;
        }
        await save({ market: { personalPlusOne: { roleId } } }, "Guild administrator selected the personal +1 award role");
      } else if (action === "clans" && component.isStringSelectMenu()) {
        const currentTracked = await prisma.trackedClanGuildConfig.findMany({
          where: { guildId },
          select: { clanTag: true },
        });
        const allowed = new Set(currentTracked.map((row) => row.clanTag));
        if (component.values.some((tag) => !allowed.has(tag)) || component.values.length < 2 || component.values.length > 12) {
          await component.followUp({ content: "Select 2 to 12 clans tracked in this guild. No setting was changed.", ephemeral: true });
          return;
        }
        await save({ transfer: { clanTags: component.values, mode: "preview", paidEnabled: false, effectiveStartsAt: state.config.transfer.effectiveStartsAt ?? new Date().toISOString() } }, "Guild administrator selected transfer clans for preview");
      } else if (action === "transfer-open") {
        if (state.config.transfer.mode === "on") {
          await save({ transfer: { mode: "off", paidEnabled: false } }, "Guild administrator held Transfer Hub");
        } else {
          const survey = await transferHubService.surveyQualifyingPairs(guildId, state.config.transfer.clanTags);
          if (survey.status !== "ok" || survey.pairs.length === 0) {
            const message = survey.status === "reference_unavailable"
              ? "The approved composition reference is unavailable; Transfer Hub remains closed."
              : `No qualifying pair is ready in the selected clans; Transfer Hub remains closed.\n${transferSurveyDiagnosticsText(survey)}`;
            await component.followUp({ content: message, ephemeral: true });
            return;
          }
          const holds = await readTransferHold();
          if (holds.offers || holds.acceptance) {
            await component.followUp({ content: "A platform transfer hold is active. Transfer Hub remains closed.", ephemeral: true });
            return;
          }
          pendingTransferConfirmation = { revision: state.revision, expiresAt: Date.now() + 120_000 };
          const sample = survey.pairs[0]!.moves.map((move) => `${move.playerTag}: ${move.fromClanTag} → ${move.toClanTag}`).join("\n");
          const capture = survey.sourceSyncedAt ? `<t:${Math.floor(survey.sourceSyncedAt.getTime() / 1000)}:R>` : "unknown / not available";
          const reference = survey.referenceLastSuccessAt ? `<t:${Math.floor(Date.parse(survey.referenceLastSuccessAt) / 1000)}:R>` : "unknown / not available";
          await component.followUp({ content: `Fresh transfer preview (${survey.pairs.length} qualifying pair(s)).\nRoster capture: ${capture} · approved reference: ${reference}\nSample pair:\n${sample}\nClick **Confirm transfers** within two minutes to enable new admissions. The pair and platform holds will be checked again.`, ephemeral: true, allowedMentions: { parse: [] } });
        }
      } else if (action === "transfer-confirm") {
        if (!pendingTransferConfirmation || pendingTransferConfirmation.revision !== state.revision || pendingTransferConfirmation.expiresAt <= Date.now()) {
          pendingTransferConfirmation = null;
          await component.followUp({ content: "The transfer preview expired or settings changed. Preview the pair again before opening Transfer Hub.", ephemeral: true });
          return;
        }
        const survey = await transferHubService.surveyQualifyingPairs(guildId, state.config.transfer.clanTags);
        const holds = await readTransferHold();
        if (survey.status !== "ok" || survey.pairs.length === 0 || holds.offers || holds.acceptance) {
          pendingTransferConfirmation = null;
          const message = survey.status !== "ok"
            ? "The approved composition reference is unavailable; Transfer Hub remains closed."
            : survey.pairs.length === 0
              ? `No qualifying pair is ready now; Transfer Hub remains closed.\n${transferSurveyDiagnosticsText(survey)}`
              : "A platform transfer hold is active. Transfer Hub remains closed.";
          await component.followUp({ content: message, ephemeral: true });
          return;
        }
        await save({ transfer: { mode: "on" } }, "Guild administrator confirmed Transfer Hub activation after pair preview");
      } else if (action === "transfer-paid") {
        await save({ transfer: { paidEnabled: !state.config.transfer.paidEnabled } }, state.config.transfer.paidEnabled ? "Guild administrator held paid transfers" : "Guild administrator enabled paid transfers");
      } else if (action === "account-policy") {
        const requireVerifiedAccounts = !state.config.accountEligibility.requireVerifiedAccounts;
        await save({ accountEligibility: { requireVerifiedAccounts } }, requireVerifiedAccounts ? "Guild administrator required verified accounts for account rewards" : "Guild administrator allowed current linked accounts for account rewards");
      } else if (action === "market-open") {
        if (state.config.market.mode === "open") {
          await save({ market: { mode: "held" } }, "Guild administrator held new Market purchases");
        } else {
          const market = await canStartDuskMarketPurchase(guildId);
          if (market.source === "unavailable" || !market.roleId) {
            await component.followUp({ content: "Choose and validate a guild-local award role first. Market remains closed.", ephemeral: true });
            return;
          }
          await save({ market: { mode: "open", personalPlusOne: { enabled: true } } }, "Guild administrator confirmed +1 role delivery and giveaway counting are ready");
        }
      }
      await render();
    } catch (error) {
      const messageText = error instanceof DuskGuildEconomyStaleRevisionError
        ? "Settings changed while this panel was open. Refresh and try again."
        : "The setting could not be saved. No change was confirmed.";
      if (!component.replied && !component.deferred) await component.reply({ content: messageText, ephemeral: true }).catch(() => undefined);
      else await component.followUp({ content: messageText, ephemeral: true }).catch(() => undefined);
    }
  });
  collector.on("end", async () => interaction.editReply({ components: [] }).catch(() => undefined));
}

async function replyToUnauthorizedButton(button: MessageComponentInteraction): Promise<void> {
  await button.reply({
    content: "This wallet history belongs to another user.",
    ephemeral: true,
  });
}

export const Dusk: Command = {
  name: "dusk",
  description: "Configure this guild's Dusk economy",
  options: [{
    name: "setup",
    description: "Open this guild's private Dusk economy setup panel (Administrator only)",
    type: ApplicationCommandOptionType.Subcommand,
    options: [],
  }],
  suppressVisibilityOption: true,
  enforcedAudience: { audience: "administrator" },
  run: async (
    _client: Client,
    interaction: ChatInputCommandInteraction,
    _cocService: CoCService,
  ) => {
    let subcommand: string | null = null;
    try {
      subcommand = interaction.options.getSubcommand(false);
    } catch {
      // Discord may deliver an interaction created from a stale Boolean registration.
    }
    if (subcommand === "setup") {
      await runDuskSetupPanel(interaction);
      return;
    }
    if (interaction.commandName !== "duskit") {
      await interaction.reply({
        content: "The private wallet is now opened with `/duskit`. Use `/dusk setup` to configure this guild.",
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
        const authority = await getDuskGuildEconomyAuthority(guildId);
        const configured = authority.source === "database" && (
          authority.config.earning.enabled || authority.config.proactiveSwap.enabled ||
          authority.config.transfer.mode !== "off" || authority.config.market.mode !== "closed"
        );
        const legacyEnabled = authority.source === "legacy" && Boolean(
          await findEffectiveDuskEarningProgram(guildId) ||
          (await getDuskMarketGuildConfig(guildId)).itemEnabled ||
          (await readEffectiveTransferScope(guildId))
        );
        if (authority.source === "unavailable" || (!configured && !legacyEnabled)) {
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
          await buildWalletRow(customIdPrefix, guildId),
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

          if (button.customId === `${customIdPrefix}:history`) {
            const page = await duskLedgerService.listEntryPage(
              guildId,
              discordUserId,
              null,
              HISTORY_PAGE_SIZE,
            );
            historyPages.splice(0, historyPages.length, buildHistoryState(page, null));
            await button.update({
              embeds: [buildHistoryEmbed(page, 1, getDuskitsEmoji(button.guild))],
              components: [buildHistoryRow(customIdPrefix, 1, page)],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:market`) {
            const marketConfig = await getDuskMarketGuildConfig(guildId);
            if (button.guildId !== guildId || marketConfig.source === "unavailable" || !marketConfig.itemEnabled || (marketConfig.source === "legacy" && !isDuskMarketEnabled(guildId))) {
              await button.reply({ content: "Dusk Market preview is not enabled here.", ephemeral: true });
              return;
            }
            const preview = await duskMarketService.getPreview({ guildId, discordUserId });
            const state = await resolvePurchaseState(preview, { guildId, discordUserId });
            purchaseRequestId = randomUUID();
            purchaseConfigRevision = preview.configRevision;
            await button.update({
              embeds: [buildMarketEmbed(preview, state, getDuskitsEmoji(button.guild))],
              components: [buildMarketRow(customIdPrefix, state, preview.item.priceDuskits, getDuskitsEmoji(button.guild))],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:buy` || button.customId === `${customIdPrefix}:confirm`) {
            const purchaseConfig = await canStartDuskMarketPurchase(guildId);
            if (button.guildId !== guildId || !button.guild || purchaseConfig.source === "unavailable" || !purchaseConfig.enabled) {
              await button.reply({ content: "Purchasing is not open here.", ephemeral: true });
              return;
            }
            if (button.customId === `${customIdPrefix}:buy`) {
              if (!(await isDuskMarketPurchaseOpen(guildId))) {
                await button.reply({ content: "Purchases are temporarily paused. Nothing was charged.", ephemeral: true });
                return;
              }
              const preview = await duskMarketService.getPreview({ guildId, discordUserId });
              purchaseConfigRevision = preview.configRevision;
              await button.update({
                embeds: [buildMarketEmbed(preview, "confirm", getDuskitsEmoji(button.guild))],
                components: [buildMarketRow(customIdPrefix, "confirm", preview.item.priceDuskits, getDuskitsEmoji(button.guild))],
                allowedMentions: { parse: [] },
              });
              return;
            }
            await button.deferUpdate();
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
            // Quest evidence can take longer than Discord's reply window.
            await button.deferUpdate();
            await button.editReply({
              content: "",
              embeds: [await loadWalletEmbed(guildId, discordUserId, getDuskitsEmoji(button.guild))],
              components: [
                await buildWalletRow(customIdPrefix, guildId),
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
          await button.update({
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
        await interaction.editReply({ content: "Open `/duskit` first to enroll in this server's Duskits economy.", embeds: [], components: [] });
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
        await handleTransferComponent(component, prefix, guildId, discordUserId);
      });
      collector.on("end", async () => interaction.editReply({ components: [] }).catch(() => undefined));
    } catch {
      await interaction.editReply({ content: "The Transfer Hub is temporarily unavailable. No transfer was started.", embeds: [], components: [], allowedMentions: { parse: [] } });
    }
  },
};
