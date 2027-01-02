import {
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  PermissionFlagsBits,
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
import { listShopRolesAwaitingRemoval, revokeShopRoleGrant } from "../services/duskRewards/shopRoleDelivery";
import { createShopRoleGateway, isSellableRole, shopRoleListingProblem } from "../services/duskRewards/shopRoleSafety";
import { guildDuskitsOpen } from "../services/AdditionalGuildCommandRegistration";
import { DUSK_TIMED_ROLE_DAYS } from "../services/duskRewards/contracts";
import { policyDecision } from "../services/platformPolicy/activePolicy";

export { isSellableRole };

/** Each of these needs a fresh Administrator check, beyond what the interaction carried. */
const MONEY_SUBCOMMANDS = new Set(["deliver", "refund", "end"]);

const ADMIN_SUBCOMMANDS = new Set(["add", "remove", "orders", "deliver", "refund", "end"]);

async function run(_client: Client, interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const reply = (content: string) => interaction.editReply({ content, allowedMentions: { parse: [] } });
  const guildId = interaction.guildId;
  if (!guildId || !interaction.guild) return void (await reply("Use this command in a server."));
  const subcommand = interaction.options.getSubcommand(true);
  if (ADMIN_SUBCOMMANDS.has(subcommand) && !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return void (await reply("Only a server administrator can manage the shop."));
  }

  if (MONEY_SUBCOMMANDS.has(subcommand)) {
    const actor = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    if (!actor.permissions.has(PermissionFlagsBits.Administrator)) {
      return void (await reply("Only a server administrator can manage the shop."));
    }
  }

  if (subcommand === "list") {
    const items = await listGuildShopItems(guildId);
    if (!items.length) return void (await reply("The shop is empty. An administrator can add items with `/shop add`."));
    return void (await reply(
      items
        .map((item) => `- **${item.name}** · ${item.price} Duskits${item.roleId
          ? ` · gives <@&${item.roleId}> ${item.durationDays ? `for ${item.durationDays} days` : "permanently"}`
          : ""}`)
        .join("\n"),
    ));
  }

  if (subcommand === "add") {
    const picked = interaction.options.getRole("role");
    const role = picked ? await interaction.guild.roles.fetch(picked.id) : null;
    if (picked) {
      const problem = role && isSellableRole(role)
        ? await shopRoleListingProblem(interaction.guild, role.id)
        : "Pick one below the bot's highest role with no moderation or management permissions.";
      if (problem) return void (await reply(`That role can't be sold. ${problem}`));
    }
    // Selling must not hand out a role the administrator could not give out directly.
    if (role && guildId !== process.env.GUILD_ID && interaction.guild.ownerId !== interaction.user.id) {
      const seller = await interaction.guild.members.fetch(interaction.user.id);
      if (role.comparePositionTo(seller.roles.highest) >= 0) {
        return void (await reply("That role can't be sold. Pick one below your highest role."));
      }
    }
    const days = interaction.options.getInteger("days");
    const duration = interaction.options.getString("duration") ?? (days ? "timed" : "permanent");
    if (duration === "permanent" && days) return void (await reply("A permanent item has no `days`. Leave one of them out."));
    const result = await addGuildShopItem({
      guildId,
      name: interaction.options.getString("name", true),
      price: interaction.options.getInteger("price", true),
      roleId: role?.id,
      durationDays: duration === "timed" ? days ?? DUSK_TIMED_ROLE_DAYS : null,
      createdBy: interaction.user.id,
    });
    const messages = {
      added: "Item added.",
      invalid: `Use a name up to ${GUILD_SHOP_NAME_MAX} characters and a price from 1 to ${GUILD_SHOP_PRICE_MAX}.`,
      duration_needs_role: "Only a role item can be timed. Pick a role too.",
      limit_reached: `The shop already has ${GUILD_SHOP_ITEM_LIMIT} items. Remove one first.`,
      duplicate: "An item with that name is already in the shop.",
    };
    return void (await reply(messages[result]));
  }

  if (subcommand === "remove") {
    const removed = await removeGuildShopItem(guildId, interaction.options.getString("item", true), interaction.user.id);
    return void (await reply(removed ? "Item removed. Earlier purchases are unchanged." : "That item is not in the shop."));
  }

  if (subcommand === "orders") {
    const [orders, overdue] = await Promise.all([listPendingGuildShopPurchases(guildId), listShopRolesAwaitingRemoval(guildId)]);
    // Each section is cut by whole lines so a long order list never hides the overdue roles.
    const section = (title: string, lines: string[]) => {
      const shown: string[] = [];
      for (const line of lines) {
        if ([title, ...shown, line].join("\n").length > 900) break;
        shown.push(line);
      }
      if (shown.length < lines.length) shown.push(`and ${lines.length - shown.length} more`);
      return lines.length ? [title, ...shown].join("\n") : "";
    };
    const sections = [
      section("Waiting for `/shop deliver` or `/shop refund`:", orders.map((order) =>
        `- ${order.itemName} for <@${order.discordUserId}> · ${order.price} Duskits${
          order.roleId ? ` · role <@&${order.roleId}> not confirmed` : ""}`)),
      section("Timed roles Dusk has not removed:", overdue.map((grant) =>
        `- <@&${grant.roleId}> on <@${grant.discordUserId}> · ${grant.lastProblem?.slice(0, 120)}`)),
    ].filter(Boolean);
    return void (await reply(sections.join("\n\n").slice(0, 2000) || "No orders are waiting."));
  }

  if (subcommand === "deliver" || subcommand === "refund") {
    const result = await resolveGuildShopPurchase({
      guildId,
      purchaseId: interaction.options.getString("order", true),
      outcome: subcommand === "deliver" ? "DELIVERED" : "REFUNDED",
      actorDiscordUserId: interaction.user.id,
      roles: createShopRoleGateway(interaction.guild),
    });
    const messages = {
      role_missing: "Dusk does not see that role on the member. Give them the role, then run `/shop deliver` again.",
      may_arrive: "The role may still arrive, so the Duskits stay held. If it should count, give the role and run `/shop deliver`.",
      done: subcommand === "deliver" ? "Marked delivered." : "Refunded.",
      already_resolved: "That order was already delivered or refunded.",
      not_found: "That order was not found.",
    };
    return void (await reply(messages[result]));
  }

  if (subcommand === "end") {
    if (interaction.options.getBoolean("confirm", true) !== true) {
      return void (await reply("Nothing changed. Set `confirm` to True to end the purchase."));
    }
    const member = interaction.options.getUser("member", true);
    const role = interaction.options.getRole("role", true);
    const result = await revokeShopRoleGrant({
      guildId,
      discordUserId: member.id,
      roleId: role.id,
      actorDiscordUserId: interaction.user.id,
      roles: createShopRoleGateway(interaction.guild),
    });
    const messages = {
      ended: "Ended. The member can buy that role again. No Duskits were returned.",
      not_found: "That member has no active shop purchase of that role.",
      pending: "That order is still being delivered. Use `/shop deliver` or `/shop refund`.",
      role_present: "The member still has that role. Remove it first.",
      unverified: "The member's roles could not be checked. Nothing changed.",
    };
    return void (await reply(messages[result]));
  }

  // buy
  // Turned off by the platform: the same answer as a server without Duskits, before any balance is touched.
  const duskitsRefused = policyDecision("duskit", { guildId, userId: interaction.user.id }) === "refused";
  if (duskitsRefused) return void (await reply("Duskits are not open in this server yet."));
  // A server without Duskits is not sent to `/duskit`.
  const notEnrolled = !guildDuskitsOpen(guildId)
    ? "Duskits are not open in this server yet."
    : "Open `/duskit` first to enroll in this server's Duskits economy.";
  if (!(await findDuskEnrollment(guildId, interaction.user.id))) return void (await reply(notEnrolled));

  const bought = await buyGuildShopItem({
    guildId,
    discordUserId: interaction.user.id,
    itemId: interaction.options.getString("item", true),
    requestKey: interaction.id,
    roles: createShopRoleGateway(interaction.guild),
  });
  switch (bought.status) {
    case "bought":
      return void (await reply(
        `Ordered **${bought.itemName}** for ${bought.price} Duskits. They are held until an administrator delivers or refunds it.`,
      ));
    case "delivered": {
      const until = bought.expiresAt ? ` until <t:${Math.floor(bought.expiresAt.getTime() / 1000)}:f>` : "";
      return void (await reply(
        `You bought **${bought.itemName}** for ${bought.price} Duskits and now have <@&${bought.roleId}>${until}.`,
      ));
    }
    case "pending":
      return void (await reply(
        `Your ${bought.price} Duskits for **${bought.itemName}** are held: Discord has not shown the role yet. Dusk keeps checking, and an administrator can also finish it with \`/shop deliver\`.`,
      ));
    case "not_delivered":
      return void (await reply("The role could not be given, so you were not charged."));
    case "role_unavailable":
      return void (await reply(`That item's role can't be given out right now. ${bought.reason}`));
    case "not_enrolled":
      return void (await reply(notEnrolled));
    default: {
      const messages = {
        unavailable: "That item is not in the shop.",
        held: "Purchases are paused right now.",
        closed: "That item can't be bought here right now.",
        insufficient: "You don't have enough available Duskits.",
        already_held: "You already have that role.",
        already_active: "You already bought that role and it is still active.",
        order_open: "An order for that role is still being checked.",
      };
      return void (await reply(messages[bought.status]));
    }
  }
}

async function autocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const guildId = interaction.guildId;
  const focused = interaction.options.getFocused(true);
  const query = String(focused.value ?? "").toLowerCase();
  if (!guildId) return void (await interaction.respond([]));
  let choices: Array<{ name: string; value: string }> = [];
  if (focused.name === "item") {
    choices = (await listGuildShopItems(guildId)).map((item) => ({
      name: `${item.name} (${item.price}${item.durationDays ? `, ${item.durationDays} days` : ""})`,
      value: item.id,
    }));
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
      {
        name: "duration",
        description: "Whether the role is kept or removed later (permanent if not chosen)",
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [{ name: "Permanent", value: "permanent" }, { name: "Timed", value: "timed" }],
      },
      { name: "days", description: "Days a timed role lasts (30 if not chosen)", type: ApplicationCommandOptionType.Integer, required: false, min_value: 1, max_value: 365 },
    ]),
    subcommand("remove", "Stop selling an item (Administrator only)", [choice("item", "Item to remove")]),
    subcommand("orders", "See orders waiting for delivery (Administrator only)"),
    subcommand("deliver", "Mark an order delivered (Administrator only)", [choice("order", "Order")]),
    subcommand("refund", "Refund an order (Administrator only)", [choice("order", "Order")]),
    subcommand("end", "End a role purchase after the role is gone (Administrator only)", [
      { name: "member", description: "Who bought it", type: ApplicationCommandOptionType.User, required: true },
      { name: "role", description: "The purchased role", type: ApplicationCommandOptionType.Role, required: true },
      { name: "confirm", description: "Set to True to end it", type: ApplicationCommandOptionType.Boolean, required: true },
    ]),
  ] as Command["options"],
  run,
  autocomplete,
};
