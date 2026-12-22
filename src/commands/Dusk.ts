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
import { Command } from "../Command";
import { logDozzle } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { CoCService } from "../services/CoCService";
import {
  DuskLedgerEntryCursor,
  DuskLedgerEntryPage,
  duskLedgerService,
} from "../services/DuskLedgerService";
import { readTransferScope, transferHubService } from "../services/TransferHubService";
import { buildTransferOffersView, buildTransferPanelView } from "./DuskTransfers";
import { DuskMarketPreview, duskMarketService } from "../services/DuskMarketService";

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

function buildWalletEmbed(input: {
  balance: number;
  lifetimeEarned: number;
  recentEntries: DuskLedgerEntry[];
}): EmbedBuilder {
  const recentTransactions = input.recentEntries.length
    ? input.recentEntries.map(formatEntry).join("\n")
    : "No transactions yet.";
  return new EmbedBuilder()
    .setTitle("Duskits Wallet")
    .setDescription("Duskits — alliance reward currency.")
    .addFields(
      { name: "Available balance", value: `${input.balance} Duskits`, inline: true },
      { name: "Lifetime earned", value: `${input.lifetimeEarned} Duskits`, inline: true },
      { name: "Recent transactions", value: truncate(recentTransactions, 1024) },
    );
}

function marketEligibilityText(preview: DuskMarketPreview): string {
  const { eligibility } = preview;
  if (eligibility.status === "eligible") return "Eligible";
  const reason = truncate(eligibility.reason.replaceAll("@", "@\u200b").replaceAll(/\s+/g, " ").trim(), 300);
  return eligibility.status === "ineligible" ? `Not eligible — ${reason}` : `Unavailable — ${reason}`;
}

function buildMarketEmbed(preview: DuskMarketPreview): EmbedBuilder {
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
      { name: "Your balance", value: `${preview.balance} Duskits`, inline: true },
      { name: "Eligibility", value: truncate(marketEligibilityText(preview), 1024), inline: true },
      { name: "Purchasing", value: "Not open yet. This preview cannot buy anything or change your balance." },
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
  if (component.isStringSelectMenu()) {
    if (action === "xfer-accounts") {
      await transferHubService.setOptedInAccounts(guildId, discordUserId, component.values);
    } else if (action === "xfer-dest") {
      await transferHubService.setDestinations(guildId, discordUserId, component.values);
    }
  }
  const view =
    action === "xfer-offers"
      ? buildTransferOffersView(prefix, await transferHubService.getPreview(guildId, discordUserId))
      : buildTransferPanelView(prefix, await transferHubService.getPanel(guildId, discordUserId));
  await component.editReply({ ...view, allowedMentions: { parse: [] } });
}

function buildMarketRow(customIdPrefix: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${customIdPrefix}:wallet`)
      .setLabel("Wallet")
      .setStyle(ButtonStyle.Primary),
  );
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
      const [balance, lifetimeEarned, recentEntries] = await Promise.all([
        duskLedgerService.getBalance(guildId, discordUserId),
        duskLedgerService.getLifetimeEarned(guildId, discordUserId),
        duskLedgerService.listEntries(guildId, discordUserId, RECENT_ENTRY_LIMIT),
      ]);
      const walletEmbed = buildWalletEmbed({ balance, lifetimeEarned, recentEntries });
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

      collector.on("collect", async (button: MessageComponentInteraction) => {
        try {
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
            await button.update({
              embeds: [buildMarketEmbed(preview)],
              components: [buildMarketRow(customIdPrefix)],
              allowedMentions: { parse: [] },
            });
            return;
          }

          if (button.customId === `${customIdPrefix}:wallet`) {
            await button.update({
              embeds: [walletEmbed],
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
            await button.reply({
              content: "Duskits wallet history is temporarily unavailable. Please try again later.",
              ephemeral: true,
            });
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
