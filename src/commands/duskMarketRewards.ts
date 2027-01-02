/**
 * Purpose: the part of `/duskit` -> Market beyond the personal +1: built-in rewards, this server's `/shop`
 * items and the member's own rewards. Read-only; each purchase stays with its own screen or command.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown } from "discord.js";
import type { DuskRewardGrant } from "@prisma/client";
import { duskCleanNicknameSetting, getDuskGuildEconomyAuthority } from "../services/DuskGuildEconomySettings";
import { listGuildShopItems, listMemberPendingGuildShopPurchases } from "../services/GuildShopService";
import type { DuskCatalogEntry } from "../services/duskRewards/contracts";
import { listOpenDuskGrants } from "../services/duskRewards/grantStore";
import { getDuskNicknameCatalogEntry } from "../services/duskRewards/nicknameCatalog";
import { getDuskSponsorshipCatalogEntry } from "../services/duskRewards/sponsorshipCatalog";
import { duskSponsorshipService } from "../services/duskRewards/sponsorshipService";
import { formatDuskits } from "../helper/duskitsDisplay";

type Scope = { guildId: string; discordUserId: string };

/** Whether this server or member has anything here worth a Market button when the personal +1 is off. */
export async function hasDuskMarketRewards(scope: Scope): Promise<boolean> {
  try {
    const authority = await getDuskGuildEconomyAuthority(scope.guildId);
    if (authority.source === "database" && duskCleanNicknameSetting(authority.config).enabled) return true;
    if ((await listGuildShopItems(scope.guildId)).length > 0) return true;
    return (await listOpenDuskGrants(scope.guildId, scope.discordUserId, 1)).length > 0;
  } catch {
    return false;
  }
}

const builtInLine = (entry: DuskCatalogEntry, currencyEmoji: string | null): string =>
  entry.availability.status === "on_sale" && entry.priceDuskits !== null
    ? `**${entry.name}** · ${formatDuskits(entry.priceDuskits, currencyEmoji)} · ${entry.detail}`
    : `**${entry.name}** · not on sale: ${entry.availability.status === "off_sale" ? entry.availability.reason : "no price"}`;

const unix = (date: Date): number => Math.floor(date.getTime() / 1000);

function grantLine(grant: DuskRewardGrant): string {
  const name = grant.sourceType === "nickname"
    ? "Clean nickname"
    : grant.sourceType === "sponsorship" ? "Sponsored clan +1 entry" : `<@&${grant.roleId}>`;
  if (grant.state === "PENDING") return `${name} · waiting for Discord to confirm`;
  if (grant.expiresAt) {
    return grant.expiresAt.getTime() > Date.now() ? `${name} · ends <t:${unix(grant.expiresAt)}:R>` : `${name} · ended, being removed`;
  }
  return grant.sourceType === "sponsorship" ? `${name} · kept until you win` : `${name} · permanent`;
}

export async function buildDuskMarketRewards(input: Scope & { prefix: string; currencyEmoji: string | null }): Promise<{
  embed: EmbedBuilder;
  row: ActionRowBuilder<ButtonBuilder> | null;
}> {
  const { guildId, discordUserId, prefix, currencyEmoji } = input;
  const [nickname, sponsorship, items, grants, orders, sponsorships] = await Promise.all([
    getDuskNicknameCatalogEntry(guildId),
    getDuskSponsorshipCatalogEntry(guildId),
    listGuildShopItems(guildId),
    listOpenDuskGrants(guildId, discordUserId, 10),
    listMemberPendingGuildShopPurchases(guildId, discordUserId),
    duskSponsorshipService.listOrders({ guildId, discordUserId }),
  ]);
  const shopLines = items.slice(0, 10).map((item) =>
    `**${escapeMarkdown(item.name)}** · ${formatDuskits(item.price, currencyEmoji)}${item.roleId
      ? ` · <@&${item.roleId}> ${item.durationDays ? `for ${item.durationDays} days` : "permanently"}`
      : " · delivered by an administrator"}`);
  if (items.length > 10) shopLines.push(`and ${items.length - 10} more in \`/shop list\``);
  const owned = [
    ...grants.map(grantLine),
    // A role order is already listed by its grant.
    ...orders.filter((order) => !order.roleId).map((order) =>
      `**${escapeMarkdown(order.itemName)}** · ${formatDuskits(order.price, currencyEmoji)} held until delivered`),
  ];
  const embed = new EmbedBuilder()
    .setTitle("More rewards")
    .addFields(
      { name: "Dusk rewards", value: [nickname, sponsorship].map((entry) => builtInLine(entry, currencyEmoji)).join("\n").slice(0, 1024) },
      { name: "This server's shop — buy with /shop buy", value: (shopLines.join("\n") || "Nothing yet.").slice(0, 1024) },
      { name: "Your rewards", value: (owned.join("\n") || "None.").slice(0, 1024) },
    );

  const buttons: ButtonBuilder[] = [];
  const button = (action: string, label: string) =>
    new ButtonBuilder().setCustomId(`${prefix}:${action}`).setLabel(label).setStyle(ButtonStyle.Secondary);
  if (nickname.availability.status === "on_sale" || grants.some((grant) => grant.sourceType === "nickname")) {
    buttons.push(button("nick", "Clean nickname"));
  }
  if (sponsorship.availability.status === "on_sale" || sponsorships.length > 0) buttons.push(button("spon", "Clan sponsorship"));
  return { embed, row: buttons.length ? new ActionRowBuilder<ButtonBuilder>().addComponents(buttons) : null };
}
