import {
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  PermissionFlagsBits,
  Role,
} from "discord.js";
import { Command } from "../Command";
import { findDuskEnrollment } from "../services/DuskGuildEnrollmentService";
import {
  addGuildShopItem,
  buyGuildShopItem,
  GUILD_SHOP_ITEM_LIMIT,
  GUILD_SHOP_NAME_MAX,
  GUILD_SHOP_PRICE_MAX,
  listGuildShopItems,
  listPendingGuildShopPurchases,
  removeGuildShopItem,
  resolveGuildShopPurchase,
} from "../services/GuildShopService";
import { guildDuskitsOpen } from "../services/AdditionalGuildCommandRegistration";
import { policyDecision } from "../services/platformPolicy/activePolicy";

/** A role carrying any of these is never sold, so buying can't give control over the server. */
const PRIVILEGED = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageThreads,
  PermissionFlagsBits.ManageNicknames,
  PermissionFlagsBits.ManageGuildExpressions,
  PermissionFlagsBits.ManageEvents,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.MentionEveryone,
  PermissionFlagsBits.ViewAuditLog,
];

export function isSellableRole(role: Pick<Role, "id" | "guild" | "managed" | "editable" | "permissions">): boolean {
  return role.id !== role.guild.id && !role.managed && role.editable && !PRIVILEGED.some((flag) => role.permissions.has(flag, false));
}

const ADMIN_SUBCOMMANDS = new Set(["add", "remove", "orders", "deliver", "refund"]);

async function run(_client: Client, interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const reply = (content: string) => interaction.editReply({ content, allowedMentions: { parse: [] } });
  const guildId = interaction.guildId;
  if (!guildId || !interaction.guild) return void (await reply("Use this command in a server."));
  const subcommand = interaction.options.getSubcommand(true);
  if (ADMIN_SUBCOMMANDS.has(subcommand) && !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return void (await reply("Only a server administrator can manage the shop."));
  }

  if (subcommand === "list") {
    const items = await listGuildShopItems(guildId);
    if (!items.length) return void (await reply("The shop is empty. An administrator can add items with `/shop add`."));
    return void (await reply(
      items
        .map((item) => `- **${item.name}** · ${item.price} Duskits${item.roleId ? ` · gives <@&${item.roleId}>` : ""}`)
        .join("\n"),
    ));
  }

  if (subcommand === "add") {
    const picked = interaction.options.getRole("role");
    const role = picked ? await interaction.guild.roles.fetch(picked.id) : null;
    if (picked && (!role || !isSellableRole(role))) {
      return void (await reply(
        "That role can't be sold. Pick one below the bot's highest role with no moderation or management permissions.",
      ));
    }
    // Selling must not hand out a role the administrator could not give out directly.
    if (role && guildId !== process.env.GUILD_ID && interaction.guild.ownerId !== interaction.user.id) {
      const seller = await interaction.guild.members.fetch(interaction.user.id);
      if (role.comparePositionTo(seller.roles.highest) >= 0) {
        return void (await reply("That role can't be sold. Pick one below your highest role."));
      }
    }
    const result = await addGuildShopItem({
      guildId,
      name: interaction.options.getString("name", true),
      price: interaction.options.getInteger("price", true),
      roleId: role?.id,
    });
    const messages = {
      added: "Item added.",
      invalid: `Use a name up to ${GUILD_SHOP_NAME_MAX} characters and a price from 1 to ${GUILD_SHOP_PRICE_MAX}.`,
      limit_reached: `The shop already has ${GUILD_SHOP_ITEM_LIMIT} items. Remove one first.`,
      duplicate: "An item with that name is already in the shop.",
    };
    return void (await reply(messages[result]));
  }

  if (subcommand === "remove") {
    const removed = await removeGuildShopItem(guildId, interaction.options.getString("item", true));
    return void (await reply(removed ? "Item removed. Earlier purchases are unchanged." : "That item is not in the shop."));
  }

  if (subcommand === "orders") {
    const orders = await listPendingGuildShopPurchases(guildId);
    if (!orders.length) return void (await reply("No orders are waiting."));
    return void (await reply(
      [
        "Waiting for `/shop deliver` or `/shop refund`:",
        ...orders.map((order) => `- ${order.itemName} for <@${order.discordUserId}> · ${order.price} Duskits`),
      ].join("\n"),
    ));
  }

  if (subcommand === "deliver" || subcommand === "refund") {
    const result = await resolveGuildShopPurchase({
      guildId,
      purchaseId: interaction.options.getString("order", true),
      outcome: subcommand === "deliver" ? "DELIVERED" : "REFUNDED",
      actorDiscordUserId: interaction.user.id,
    });
    const messages = {
      done: subcommand === "deliver" ? "Marked delivered." : "Refunded.",
      already_resolved: "That order was already delivered or refunded.",
      not_found: "That order was not found.",
    };
    return void (await reply(messages[result]));
  }

  // buy
  // Turned off by the platform: the same answer as a server without Duskits, before any balance is touched.
  const duskitsRefused = policyDecision("duskit", { guildId, userId: interaction.user.id }) === "refused";
  if (duskitsRefused) return void (await reply("Duskits are not open in this server yet."));
  if (!(await findDuskEnrollment(guildId, interaction.user.id))) {
    // A server without Duskits is not sent to `/duskit`.
    return void (await reply(!guildDuskitsOpen(guildId)
      ? "Duskits are not open in this server yet."
      : "Open `/duskit` first to enroll in this server's Duskits economy."));
  }
  const itemId = interaction.options.getString("item", true);
  const item = (await listGuildShopItems(guildId)).find((entry) => entry.id === itemId);
  if (!item) return void (await reply("That item is not in the shop."));
  const member = await interaction.guild.members.fetch(interaction.user.id);
  if (item.roleId) {
    // Checked before charging: the role may have changed since it was added.
    const role = await interaction.guild.roles.fetch(item.roleId);
    if (!role || !isSellableRole(role)) return void (await reply("That item's role can't be given out right now."));
    if (member.roles.cache.has(role.id)) return void (await reply("You already have that role."));
  }

  const bought = await buyGuildShopItem({ guildId, discordUserId: interaction.user.id, itemId, requestKey: interaction.id });
  if (bought.status !== "bought") {
    const messages = {
      unavailable: "That item is not in the shop.",
      held: "Purchases are paused right now.",
      insufficient: "You don't have enough available Duskits.",
    };
    return void (await reply(messages[bought.status]));
  }
  if (!bought.roleId) {
    return void (await reply(
      `Ordered **${bought.itemName}** for ${bought.price} Duskits. They are held until an administrator delivers or refunds it.`,
    ));
  }

  const resolve = (outcome: "DELIVERED" | "REFUNDED") =>
    resolveGuildShopPurchase({ guildId, purchaseId: bought.purchaseId, outcome, actorDiscordUserId: interaction.client.user.id });
  try {
    await member.roles.add(bought.roleId, "Duskits shop purchase");
  } catch (error) {
    console.warn(`[guild-shop] event=role_failed guild=${guildId} purchase=${bought.purchaseId} error=${String(error)}`);
    await resolve("REFUNDED");
    return void (await reply("The role could not be given, so you were not charged."));
  }
  await resolve("DELIVERED");
  return void (await reply(`You bought **${bought.itemName}** for ${bought.price} Duskits and now have <@&${bought.roleId}>.`));
}

async function autocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const guildId = interaction.guildId;
  const focused = interaction.options.getFocused(true);
  const query = String(focused.value ?? "").toLowerCase();
  if (!guildId) return void (await interaction.respond([]));
  let choices: Array<{ name: string; value: string }> = [];
  if (focused.name === "item") {
    choices = (await listGuildShopItems(guildId)).map((item) => ({ name: `${item.name} (${item.price})`, value: item.id }));
  } else if (focused.name === "order" && interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    const orders = await listPendingGuildShopPurchases(guildId);
    const names = await Promise.all(
      orders.map((order) =>
        interaction.guild?.members.fetch(order.discordUserId).then((member) => member.displayName).catch(() => "former member"),
      ),
    );
    choices = orders.map((order, index) => ({ name: `${order.itemName} for ${names[index]}`.slice(0, 100), value: order.id }));
  }
  await interaction.respond(choices.filter((choice) => choice.name.toLowerCase().includes(query)).slice(0, 25));
}

const choice = (name: string, description: string) => ({
  name,
  description,
  type: ApplicationCommandOptionType.String,
  required: true,
  autocomplete: true,
});
const subcommand = (name: string, description: string, options: unknown[] = []) => ({
  name,
  description,
  type: ApplicationCommandOptionType.Subcommand,
  options,
});

export const GuildShopCommand: Command = {
  name: "shop",
  description: "Spend Duskits on this server's items",
  options: [
    subcommand("list", "See what this server sells"),
    subcommand("buy", "Buy an item with your Duskits", [choice("item", "Item to buy")]),
    subcommand("add", "Add an item (Administrator only)", [
      { name: "name", description: "Item name", type: ApplicationCommandOptionType.String, required: true },
      { name: "price", description: "Price in Duskits", type: ApplicationCommandOptionType.Integer, required: true, min_value: 1, max_value: 100_000 },
      { name: "role", description: "Role given automatically on purchase", type: ApplicationCommandOptionType.Role, required: false },
    ]),
    subcommand("remove", "Stop selling an item (Administrator only)", [choice("item", "Item to remove")]),
    subcommand("orders", "See orders waiting for delivery (Administrator only)"),
    subcommand("deliver", "Mark an order delivered (Administrator only)", [choice("order", "Order")]),
    subcommand("refund", "Refund an order (Administrator only)", [choice("order", "Order")]),
  ] as Command["options"],
  run,
  autocomplete,
};
