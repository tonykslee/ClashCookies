/** Purpose: the private `/duskit` transfer views (#2605). Rendering only. */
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
import { formatDuskits } from "../helper/duskitsDisplay";

/** A proposal or accepted swap of the viewing member. */
export type TransferSwapView = Readonly<{
  id: string;
  status: string;
  proposerDiscordUserId: string;
  counterpartDiscordUserId: string;
  closedReason?: string | null;
  legs: ReadonlyArray<{
    playerTag: string;
    toClanTag: string;
    discordUserId?: string;
    moveReward?: string;
    retention?: string;
  }>;
}>;

/** Present only where swaps are open; without it the views stay preview-only. */
export type TransferSwapContext = Readonly<{
  discordUserId: string;
  swaps: readonly TransferSwapView[];
  /** An operator hold on payout: earned rewards wait for review. */
  rewardsPaused?: boolean;
}>;

const BLOCKER_TEXT: Record<TransferBlocker, string> = {
  ownership_unverified: "this player tag needs token-verified ownership in this server; use `/link verify` with the API token from in-game settings",
  account_link_unavailable: "this account link is no longer active; link an account you currently own",
  not_enrolled: "open `/duskit` once to enroll in this server's Duskits economy",
  not_in_scope_clan: "not in a transfer clan right now",
  leadership_account: "leader and rep accounts are not moved",
  filler: "registered as a filler",
  home_transfer_pending: "a Home transfer is already under review",
  recently_moved: "stay in this clan for two syncs first",
  unknown_weight: "current weight is unknown",
  clan_not_ready: "this clan needs 50 members with known weights",
  clan_paused: "a leader paused transfers for this clan",
  account_locked: "a leader locked this account",
  swap_in_progress: "a swap already involves this account or clan",
  recently_rewarded: "one rewarded swap per 30 days",
};

const CLOSED_REASON_TEXT: Record<string, string> = {
  not_moved_by_second_sync: "not both moved by the second sync",
  no_second_sync: "no second sync within 14 days",
  ownership_changed: "account ownership changed",
  home_changed: "a Home was changed first",
};

/** Purpose: show the approved transfer reward amounts using the available guild currency marker. */
function swapTerms(): string {
  return `A swap is a permanent Home move for both members. Both move within the next two syncs; each then gets 20 Duskits where rewards are on, and 10 Duskits more after staying 14 days.`;
}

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
      : "time in clan is not yet proven; offers need two recent syncs";
  const home = account.homeClanTag ? ` · Home: ${clanName(panel, account.homeClanTag)}` : "";
  return `${account.optedIn ? "✅" : "▫️"} **${safe(account.playerName)}** (${safe(account.playerTag)}) · ${clanName(panel, account.clanTag)}${home}\n└ ${state}`;
}

function buttonRow(prefix: string, offersDisabled: boolean): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${prefix}:xfer-offers`).setLabel("Find offers").setStyle(ButtonStyle.Primary).setDisabled(offersDisabled),
    new ButtonBuilder().setCustomId(`${prefix}:transfers`).setLabel("My accounts").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`${prefix}:wallet`).setLabel("Wallet").setStyle(ButtonStyle.Secondary),
  );
}

function swapMoves(panel: TransferPanel, swap: TransferSwapView): string {
  const name = (playerTag: string) =>
    safe(panel.accounts.find((account) => account.playerTag === playerTag)?.playerName ?? playerTag);
  return swap.legs.map((leg) => `${name(leg.playerTag)} → ${clanName(panel, leg.toClanTag)}`).join(", ");
}

/** The viewer's own rewards for a verified swap; pending never promises that rewards are on. */
function rewardText(swap: TransferSwapView, discordUserId: string, paused: boolean, currencyEmoji: string | null): string {
  const leg = swap.legs.find((row) => row.discordUserId === discordUserId);
  if (paused && leg?.moveReward === "PENDING") return "rewards are paused for review";
  if (paused && leg?.moveReward === "PAID" && leg.retention === "PENDING") return `${formatDuskits(20, currencyEmoji)} paid; bonus paused for review`;
  if (leg?.moveReward === "SKIPPED") return "no Duskits: one rewarded swap per 30 days";
  if (leg?.moveReward !== "PAID") return "no Duskits paid yet";
  if (leg.retention === "PAID") return `${formatDuskits(30, currencyEmoji)} paid`;
  if (leg.retention === "FAILED") return `${formatDuskits(20, currencyEmoji)} paid; 14-day bonus not met`;
  return `${formatDuskits(20, currencyEmoji)} paid; ${formatDuskits(10, currencyEmoji)} more after 14 days`;
}

function swapLine(panel: TransferPanel, swap: TransferSwapView, discordUserId: string, paused: boolean, currencyEmoji: string | null): string {
  if (swap.status === "VERIFIED") {
    return `**Verified — Home moved** (${rewardText(swap, discordUserId, paused, currencyEmoji)}): ${swapMoves(panel, swap)}`;
  }
  if (swap.status === "EXPIRED" || swap.status === "FAILED") {
    const reason = CLOSED_REASON_TEXT[swap.closedReason ?? ""] ?? "closed";
    return `**Ended — ${reason}:** ${swapMoves(panel, swap)}`;
  }
  const state =
    swap.status === "ACCEPTED"
      ? "Accepted — move before the second sync"
      : swap.proposerDiscordUserId === discordUserId
        ? "Waiting for the other member"
        : "Waiting for you";
  return `**${state}:** ${swapMoves(panel, swap)}`;
}

function swapRow(
  prefix: string,
  panel: TransferPanel,
  context: TransferSwapContext,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const options = context.swaps
    .filter((swap) => swap.status === "PROPOSED")
    .flatMap((swap) => {
      const moves = swap.legs.map((leg) => `${leg.playerTag} → ${clanName(panel, leg.toClanTag)}`).join(", ");
      const decline = { label: "Decline this swap", value: `decline:${swap.id}`, description: truncate(moves, 100) };
      return swap.counterpartDiscordUserId === context.discordUserId
        ? [{ label: "Accept this swap", value: `accept:${swap.id}`, description: truncate(moves, 100) }, decline]
        : [{ ...decline, label: "Withdraw my proposal" }];
    })
    .slice(0, 25);
  if (!options.length) return null;
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`${prefix}:xfer-swap`)
      .setPlaceholder("Answer a proposed swap")
      .addOptions(options),
  );
}

export function buildTransferPanelView(
  prefix: string,
  panel: TransferPanel,
  context?: TransferSwapContext,
  notice?: string,
  currencyEmoji: string | null = null,
): DuskTransferView {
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
        (context ? swapTerms() : NO_COMMITMENT),
    });
  if (context?.swaps.length) {
    // Open swaps first, so a long history can never truncate one that needs the member.
    const open = (swap: TransferSwapView) => Number(swap.status === "PROPOSED" || swap.status === "ACCEPTED");
    const lines = [...context.swaps].sort((a, b) => open(b) - open(a)).map((swap) => swapLine(panel, swap, context.discordUserId, context.rewardsPaused ?? false, currencyEmoji)).join("\n");
    embed.addFields({ name: "Your swaps", value: truncate(lines, 1024) });
  }
  if (notice) embed.addFields({ name: "Result", value: truncate(notice, 1024) });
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
  const answers = context ? swapRow(prefix, panel, context) : null;
  if (answers) components.push(answers);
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

export function buildTransferOffersView(
  prefix: string,
  preview: TransferPreview,
  canPropose = false,
): DuskTransferView {
  const notReady = preview.clans.filter((clan) => !clan.ready).map((clan) => safe(clan.clanName));
  const summary =
    preview.status === "paused"
      ? "Transfer offers are paused for now. Nothing you already agreed to is cancelled."
      : preview.status === "reference_unavailable"
      ? "Composition scoring is unavailable right now, so no offers can be judged."
      : preview.status === "no_eligible_pair"
        ? "No eligible opted-in pair is available right now. Check your account readiness above and try again later."
      : preview.offers.length
        ? "Swaps that help without lowering either clan's composition score."
        : "No beneficial swap right now. It needs your eligible opted-in account and another member's, in two full clans.";
  const embed = new EmbedBuilder()
    .setTitle("Clan transfer offers — preview")
    .setDescription(summary)
    .addFields(preview.offers.map((_, index) => offerText(preview, index)))
    .setFooter({
      text: truncate(canPropose ? swapTerms() : `${NO_COMMITMENT} A real swap would be a permanent Home move.`, 2048),
    });
  if (notReady.length) {
    embed.addFields({ name: "Clans not ready for scoring", value: truncate(notReady.join(", "), 1024) });
  }
  const components: Row[] = [];
  if (canPropose && preview.offers.length) {
    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`${prefix}:xfer-propose`)
          .setPlaceholder("Propose a swap (permanent Home move)")
          .addOptions(
            preview.offers.map((offer, index) => ({
              label: `Propose swap ${index + 1}`,
              value: offer.moves.map((move) => move.playerTag).join("|"),
            })),
          ),
      ),
    );
  }
  components.push(buttonRow(prefix, false));
  return { embeds: [embed], components };
}
