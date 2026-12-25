import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  MessageComponentInteraction,
} from "discord.js";
import { DuskLedgerEntry, DuskLedgerTransactionType } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { logDozzle } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import { getDuskQuestProgress } from "../services/DuskEarningService";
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
  isDuskMarketPurchasingEnabled,
  resolveDuskMarketRoleId,
} from "../services/DuskMarketService";
import { getDuskMarketPurchaseControl, isDuskMarketPurchaseOpen } from "../services/DuskMarketPurchaseControl";
import { readTransferScope, transferHubService } from "../services/TransferHubService";
import { transferSwapService, type TransferSwapRefusal } from "../services/TransferSwapService";
import { readTransferHold } from "../services/TransferHold";
import { isTransferAcceptEnabled } from "../services/TransferSwapState";
import { isCurrentAdditionalGuildCommandAllowed } from "../services/AdditionalGuildCommandRegistration";
import { buildTransferOffersView, buildTransferPanelView } from "./DuskTransfers";

const RECENT_ENTRY_LIMIT = 5;
const HISTORY_PAGE_SIZE = 8;
const HISTORY_MAX_PAGES = 50;
const HISTORY_TIMEOUT_MS = 10 * 60 * 1000;

function formatAmount(amount: number): string {
  return amount > 0 ? `+${amount}` : String(amount);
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

function formatEntry(entry: DuskLedgerEntry): string {
  const timestamp = Math.floor(entry.createdAt.getTime() / 1000);
  const reason = truncate(entry.reason.replaceAll(/\s+/g, " ").trim(), 90);
  return `<t:${timestamp}:d> · **${transactionLabel(entry.transactionType)} ${formatAmount(entry.amount)}** · ${reason}`;
}

function questText(progress: NonNullable<Awaited<ReturnType<typeof getDuskQuestProgress>>>): string {
  if (!progress.quest) return "Verify an account with `/link verify` to take part.";
  const { quest, completed, reward } = progress;
  // Raid results are only known once the weekend closes, so there is no running count to show.
  const status = quest.source === "raid" ? "checked after the raid weekend" : `**${completed}/${quest.target}**`;
  return `${quest.title} — ${status} · +${reward} Duskits`;
}

function buildWalletEmbed(input: {
  balance: DuskBalanceSummary;
  lifetimeEarned: number;
  recentEntries: DuskLedgerEntry[];
  quest: Awaited<ReturnType<typeof getDuskQuestProgress>>;
}): EmbedBuilder {
  const recentTransactions = input.recentEntries.length
    ? input.recentEntries.map(formatEntry).join("\n")
    : "No transactions yet.";
  const embed = new EmbedBuilder()
    .setTitle("Duskits Wallet")
    .setDescription("Duskits — alliance reward currency.")
    .addFields(
      { name: "Available balance", value: `${input.balance.available} Duskits`, inline: true },
      ...(input.balance.reserved > 0
        ? [{ name: "Held for a purchase", value: `${input.balance.reserved} Duskits`, inline: true }]
        : []),
      { name: "Lifetime earned", value: `${input.lifetimeEarned} Duskits`, inline: true },
      { name: "Recent transactions", value: truncate(recentTransactions, 1024) },
    );
  if (input.quest) embed.addFields({ name: "Weekly quest", value: questText(input.quest) });
  return embed;
}

/** Purpose: the whole wallet view read together, so a refresh never mixes new balances with old totals. */
async function loadWalletEmbed(guildId: string, discordUserId: string): Promise<EmbedBuilder> {
  const [balance, lifetimeEarned, recentEntries, quest] = await Promise.all([
    duskLedgerService.getBalanceSummary(guildId, discordUserId),
    duskLedgerService.getLifetimeEarned(guildId, discordUserId),
    duskLedgerService.listEntries(guildId, discordUserId, RECENT_ENTRY_LIMIT),
    // The quest line is extra; its failure must not hide the wallet.
    getDuskQuestProgress({ guildId, discordUserId }).catch(() => null),
  ]);
  return buildWalletEmbed({ balance, lifetimeEarned, recentEntries, quest });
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
      return `Confirm to buy for ${DUSK_MARKET_ITEM.priceDuskits} Duskits. Duskits are spent only after the role is verified. No voluntary refunds.`;
    case "buy":
      return "Open.";
    case "none":
      return "Open, but you cannot buy this right now.";
  }
}

function buildMarketEmbed(preview: DuskMarketPreview, state: MarketPurchaseState): EmbedBuilder {
  const { item } = preview;
  const embed = new EmbedBuilder()
    .setTitle("Dusk Market — preview")
    .setDescription("Duskits — alliance reward currency.")
    .addFields(
      {
        name: item.name,
        value:
          `**${item.priceDuskits} Duskits** · a dedicated +1 giveaway role. ` +
          "One at a time per member; it stacks with your other +1 roles.",
      },
      { name: "Your available balance", value: `${preview.balance.available} Duskits`, inline: true },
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

function buildWalletRow(customIdPrefix: string, guildId: string): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:history`)
      .setLabel("View History")
      .setStyle(ButtonStyle.Primary),
  );
  if (isDuskMarketEnabled(guildId)) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${customIdPrefix}:market`)
        .setLabel("Dusk Market")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  if (readTransferScope(guildId)) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${customIdPrefix}:transfers`)
        .setLabel("Clan Transfers")
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return row;
}

const PURCHASE_BUTTONS: Partial<Record<MarketPurchaseState, { action: string; label: string }>> = {
  buy: { action: "buy", label: `Buy for ${DUSK_MARKET_ITEM.priceDuskits} Duskits` },
  confirm: { action: "confirm", label: "Confirm purchase" },
  pending: { action: "confirm", label: "Check delivery" },
};

function buildMarketRow(customIdPrefix: string, state: MarketPurchaseState): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:wallet`)
      .setLabel("Wallet")
      .setStyle(ButtonStyle.Primary),
  );
  const purchase = PURCHASE_BUTTONS[state];
  if (purchase) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${customIdPrefix}:${purchase.action}`)
        .setLabel(purchase.label)
        .setStyle(ButtonStyle.Success),
    );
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
        ? `A clan swap is waiting for your answer in ${place}. Run \`/dusk\` there and open Transfers.`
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
  if (component.guildId !== guildId || !readTransferScope(guildId)) {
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
  const swapsOpen = isTransferAcceptEnabled(guildId);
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
        );
  await component.editReply({ ...view, allowedMentions: { parse: [] } });
}

async function resolvePurchaseState(
  preview: DuskMarketPreview,
  scope: { guildId: string; discordUserId: string },
): Promise<MarketPurchaseState> {
  if (!isDuskMarketPurchasingEnabled(scope.guildId)) return "closed";
  const open = await duskEntitlementService.findOpen(scope);
  if (open) return open.state === "ACTIVE" ? "active" : "pending";
  const purchaseControl = await getDuskMarketPurchaseControl(scope.guildId);
  if (purchaseControl === "closed" || purchaseControl === "held" || purchaseControl === "unavailable") return "held";
  return resolveDuskMarketRoleId(scope.guildId) &&
    preview.eligibility.status === "eligible" &&
    preview.balance.available >= preview.item.priceDuskits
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

function buildHistoryEmbed(page: DuskLedgerEntryPage, pageNumber: number): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle("Duskits history")
    .setDescription(
      page.entries.length
        ? page.entries.map(formatEntry).join("\n")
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

async function replyToUnauthorizedButton(button: MessageComponentInteraction): Promise<void> {
  await button.reply({
    content: "This wallet history belongs to another user.",
    ephemeral: true,
  });
}

export const Dusk: Command = {
  name: "dusk",
  description: "View your private Duskits wallet and transaction history",
  suppressVisibilityOption: true,
  run: async (
    _client: Client,
    interaction: ChatInputCommandInteraction,
    _cocService: CoCService,
  ) => {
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
      const walletEmbed = await loadWalletEmbed(guildId, discordUserId);
      const customIdPrefix = `dusk:${interaction.id}`;

      await interaction.editReply({
        embeds: [walletEmbed],
        components: [
          buildWalletRow(customIdPrefix, guildId),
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
              embeds: [buildHistoryEmbed(page, 1)],
              components: [buildHistoryRow(customIdPrefix, 1, page)],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:market`) {
            if (button.guildId !== guildId || !isDuskMarketEnabled(guildId)) {
              await button.reply({ content: "Dusk Market preview is not enabled here.", ephemeral: true });
              return;
            }
            const preview = await duskMarketService.getPreview({ guildId, discordUserId });
            const state = await resolvePurchaseState(preview, { guildId, discordUserId });
            purchaseRequestId = randomUUID();
            await button.update({
              embeds: [buildMarketEmbed(preview, state)],
              components: [buildMarketRow(customIdPrefix, state)],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:buy` || button.customId === `${customIdPrefix}:confirm`) {
            if (button.guildId !== guildId || !button.guild || !isDuskMarketPurchasingEnabled(guildId)) {
              await button.reply({ content: "Purchasing is not open here.", ephemeral: true });
              return;
            }
            if (button.customId === `${customIdPrefix}:buy`) {
              if (!(await isDuskMarketPurchaseOpen(guildId))) {
                await button.reply({ content: "Purchases are temporarily paused. Nothing was charged.", ephemeral: true });
                return;
              }
              const preview = await duskMarketService.getPreview({ guildId, discordUserId });
              await button.update({
                embeds: [buildMarketEmbed(preview, "confirm")],
                components: [buildMarketRow(customIdPrefix, "confirm")],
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
              components: [buildMarketRow(customIdPrefix, "none")],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:wallet`) {
            // Quest evidence can take longer than Discord's reply window.
            await button.deferUpdate();
            await button.editReply({
              content: "",
              embeds: [await loadWalletEmbed(guildId, discordUserId)],
              components: [
                buildWalletRow(customIdPrefix, guildId),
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
            embeds: [buildHistoryEmbed(current.page, historyPages.length)],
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
