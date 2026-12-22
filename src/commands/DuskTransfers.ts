/** Purpose: the private `/dusk` transfer views (#2605). Rendering only. */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  escapeMarkdown,
  StringSelectMenuBuilder,
} from "discord.js";
import type {
  TransferAccountView,
  TransferBlocker,
  TransferPanel,
  TransferPreview,
} from "../services/TransferHubService";

const BLOCKER_TEXT: Record<TransferBlocker, string> = {
  ownership_unverified: "verify ownership with `/link verify`",
  not_in_scope_clan: "not in a transfer clan right now",
  leadership_account: "leader and rep accounts are not moved",
  filler: "registered as a filler",
  home_transfer_pending: "a Home transfer is already under review",
  recently_moved: "stay in this clan for two syncs first",
  unknown_weight: "current weight is unknown",
  clan_not_ready: "this clan needs 50 members with known weights",
};

const NO_COMMITMENT = "Preview only: nothing moves, nothing is reserved and no Duskits are awarded.";

type Row = ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>;

export type DuskTransferView = { embeds: EmbedBuilder[]; components: Row[] };

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function safe(value: string): string {
  return escapeMarkdown(value.replaceAll("@", "@\u200b"));
}

function clanName(panel: TransferPanel, clanTag: string | null): string {
  if (!clanTag) return "—";
  return safe(panel.clans.find((clan) => clan.clanTag === clanTag)?.clanName ?? clanTag);
}

function accountLine(panel: TransferPanel, account: TransferAccountView): string {
  const state = account.blockers.length
    ? account.blockers.map((blocker) => BLOCKER_TEXT[blocker]).join("; ")
    : account.residenceProven
      ? "ready for offers"
      : "ready to preview; time in clan not yet proven";
  const home = account.homeClanTag ? ` · Home: ${clanName(panel, account.homeClanTag)}` : "";
  return `${account.optedIn ? "✅" : "▫️"} **${safe(account.playerName)}** · ${clanName(panel, account.clanTag)}${home}\n└ ${state}`;
}

function buttonRow(prefix: string, offersDisabled: boolean): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${prefix}:xfer-offers`).setLabel("Find offers").setStyle(ButtonStyle.Primary).setDisabled(offersDisabled),
    new ButtonBuilder().setCustomId(`${prefix}:transfers`).setLabel("My accounts").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`${prefix}:wallet`).setLabel("Wallet").setStyle(ButtonStyle.Secondary),
  );
}

export function buildTransferPanelView(prefix: string, panel: TransferPanel): DuskTransferView {
  const optedIn = panel.accounts.filter((account) => account.optedIn);
  const embed = new EmbedBuilder()
    .setTitle("Clan transfers")
    .setDescription(
      truncate(
        panel.accounts.length
          ? panel.accounts.map((account) => accountLine(panel, account)).join("\n")
          : "You have no linked accounts. Link one with `/link create` first.",
        4096,
      ),
    )
    .addFields({
      name: "How it works",
      value:
        "Choose the accounts you are willing to move and, optionally, where to. Opting in never moves you or commits you to anything. " +
        NO_COMMITMENT,
    });
  const components: Row[] = [];
  if (panel.accounts.length) {
    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`${prefix}:xfer-accounts`)
          .setPlaceholder("Accounts you are willing to move")
          .setMinValues(0)
          .setMaxValues(panel.accounts.length)
          .addOptions(
            panel.accounts.map((account) => ({
              label: truncate(account.playerName, 100),
              value: account.playerTag,
              description: account.playerTag,
              default: account.optedIn,
            })),
          ),
      ),
    );
  }
  if (optedIn.length && panel.clans.length) {
    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`${prefix}:xfer-dest`)
          .setPlaceholder("Acceptable destinations (none selected = any)")
          .setMinValues(0)
          .setMaxValues(panel.clans.length)
          .addOptions(
            panel.clans.map((clan) => ({
              label: truncate(clan.clanName, 100),
              value: clan.clanTag,
              default: panel.destinationClanTags.includes(clan.clanTag),
            })),
          ),
      ),
    );
  }
  components.push(buttonRow(prefix, optedIn.length === 0));
  return { embeds: [embed], components };
}

function offerText(preview: TransferPreview, index: number): { name: string; value: string } {
  const offer = preview.offers[index]!;
  const [own, other] = offer.moves;
  const name = (playerTag: string) => safe(preview.names[playerTag] ?? playerTag);
  const effects = offer.effects
    .map(
      (effect) =>
        `${safe(effect.clanName)}: similar rosters ${effect.similarCountBefore} → ${effect.similarCountAfter} of ${effect.referenceCount}`,
    )
    .join("\n");
  return {
    name: `Swap ${index + 1}`,
    value: truncate(
      `**${name(own!.playerTag)}** → ${clanName(preview, own!.toClanTag)}\n` +
        `**${name(other!.playerTag)}** → ${clanName(preview, other!.toClanTag)}\n${effects}`,
      1024,
    ),
  };
}

export function buildTransferOffersView(prefix: string, preview: TransferPreview): DuskTransferView {
  const notReady = preview.clans.filter((clan) => !clan.ready).map((clan) => safe(clan.clanName));
  const summary =
    preview.status === "reference_unavailable"
      ? "Composition scoring is unavailable right now, so no offers can be judged."
      : preview.offers.length
        ? "Swaps that help without lowering either clan's composition score."
        : "No beneficial swap right now. It needs your eligible opted-in account and another member's, in two full clans.";
  const embed = new EmbedBuilder()
    .setTitle("Clan transfer offers — preview")
    .setDescription(summary)
    .addFields(preview.offers.map((_, index) => offerText(preview, index)))
    .setFooter({ text: truncate(`${NO_COMMITMENT} A real swap would be a permanent Home move.`, 2048) });
  if (notReady.length) {
    embed.addFields({ name: "Clans not ready for scoring", value: truncate(notReady.join(", "), 1024) });
  }
  return { embeds: [embed], components: [buttonRow(prefix, false)] };
}
