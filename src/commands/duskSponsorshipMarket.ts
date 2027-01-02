/**
 * Purpose: the clan-wide +1 screen inside `/duskit` -> Market. `/duskit` has already bound the session to one
 * member; every click rechecks terms, evidence and the confirmed revision and count.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  Guild,
  MessageComponentInteraction,
  StringSelectMenuBuilder,
} from "discord.js";
import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { createDiscordRoleGateway, DuskRoleGateway } from "../services/DuskEntitlementService";
import type { DuskMarketViewHandler } from "../services/duskRewards/contracts";
import {
  DuskSponsorshipPreview,
  DuskSponsorshipPurchase,
  DuskSponsorshipService,
  duskSponsorshipService,
  DuskSponsorshipSummary,
} from "../services/duskRewards/sponsorshipService";
import { DUSK_SPONSORSHIP_NAME, readDuskSponsorshipSale } from "../services/duskRewards/sponsorshipTerms";

type Rows = Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>>;

const describeOrder = (order: DuskSponsorshipSummary): string => {
  const when = `<t:${Math.floor(order.createdAt.getTime() / 1000)}:d>`;
  const head = `${when} · \`${order.clanTag}\` · ${order.delivered}/${order.total} entries`;
  if (order.state === "SETTLED") return `${head} · ${order.priceDuskits} Duskits spent`;
  if (order.state === "RELEASED") return `${head} · not delivered, nothing charged`;
  const detail = order.pending > 0 ? `${order.pending} still being confirmed` : `${order.failed} could not be delivered; ask an administrator`;
  return `${head} · ${order.priceDuskits} Duskits held (${detail})`;
};

function describePurchase(result: DuskSponsorshipPurchase): string {
  if (result.status === "refused") return result.reason;
  if (result.status === "insufficient") return "You do not have enough available Duskits. Nothing was charged.";
  if (result.status === "count_changed") return `The eligible count is now ${result.count}. Nothing was charged; review and confirm again.`;
  return describeOrder(result.order);
}

function describePreview(preview: DuskSponsorshipPreview): string {
  if (preview.status === "refused") return preview.reason;
  if (preview.status === "choose_clan") return "Choose which of your clans to sponsor.";
  const { skipped } = preview;
  return [
    `**${preview.clan.name}**: ${preview.recipients.length} eligible members would each get one entry.`,
    `Clan: ${preview.roster.accounts} accounts, ${preview.roster.members} linked members.`,
    `Price: **${preview.terms.priceDuskits} Duskits**, spent only after every entry is confirmed.`,
    `Left out: ${skipped.ineligible} not eligible, ${skipped.unknown} not confirmed, ${skipped.alreadyHeld} already have an entry, ${skipped.unlinkedAccounts} unlinked accounts.`,
  ].join("\n");
}

export function createDuskSponsorshipMarketView(options: {
  service?: DuskSponsorshipService;
  rolesFor?: (guild: Guild) => DuskRoleGateway;
  env?: NodeJS.ProcessEnv;
  saleOpen?: boolean;
} = {}): DuskMarketViewHandler {
  const service = options.service ?? duskSponsorshipService;
  const rolesFor = options.rolesFor ?? ((guild: Guild) => createDiscordRoleGateway(guild));

  return async (component: MessageComponentInteraction, scope) => {
    const { prefix, guildId, discordUserId } = scope;
    if (component.guildId !== guildId || component.user.id !== discordUserId || !component.guild) return;
    const [action, ...args] = component.customId.slice(prefix.length + 1).split(":");
    // Acknowledge first: evidence and Discord reads can outlast the three-second window.
    await component.deferUpdate();
    const back = new ButtonBuilder().setCustomId(`${prefix}:market`).setLabel("Back to Market").setStyle(ButtonStyle.Secondary);
    const show = async (text: string, rows: Rows = [], buttons: ButtonBuilder[] = []) => {
      const orders = await service.listOrders({ guildId, discordUserId });
      const embed = new EmbedBuilder().setTitle(DUSK_SPONSORSHIP_NAME).setDescription(text.slice(0, 4000));
      if (orders.length > 0) embed.addFields({ name: "Your sponsorships", value: orders.map(describeOrder).join("\n").slice(0, 1024) });
      await component.editReply({
        embeds: [embed],
        components: [...rows, new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons, back)],
        allowedMentions: { parse: [] },
      });
    };

    try {
      const sale = await readDuskSponsorshipSale(guildId, options);
      const roles = rolesFor(component.guild);
      if (action === "spon-buy") {
        const [tag, revision, count, nonce] = args;
        if (!tag || !nonce) return;
        // Not gated on `sale`: a repeated click must still report the order it already made.
        const result = await service.purchase({
          guildId,
          discordUserId,
          clanTag: `#${tag}`,
          requestId: `spon:${nonce}`,
          expectedRevision: Number(revision),
          expectedCount: Number(count),
          roles,
        });
        await show(describePurchase(result));
        return;
      }
      if (sale.status !== "on_sale") {
        await show(sale.reason);
        return;
      }
      const chosen = action === "spon-clan" && component.isStringSelectMenu() ? component.values[0] : null;
      const preview = await service.preview({ guildId, discordUserId, clanTag: chosen, roles });
      const rows: Rows = [];
      const clans = preview.status === "refused" ? [] : preview.clans;
      if (clans.length > 1) {
        rows.push(
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(`${prefix}:spon-clan`)
              .setPlaceholder("Choose a clan")
              .addOptions(clans.slice(0, 25).map((clan) => ({
                label: clan.name.slice(0, 100),
                value: clan.clanTag,
                default: preview.status === "ready" && clan.clanTag === preview.clan.clanTag,
              }))),
          ),
        );
      }
      const confirm =
        preview.status === "ready"
          ? [
              new ButtonBuilder()
                .setCustomId(
                  `${prefix}:spon-buy:${preview.clan.clanTag.slice(1)}:${preview.terms.configRevision}:${preview.recipients.length}:${component.id}`,
                )
                .setLabel(`Sponsor ${preview.recipients.length} members`)
                .setStyle(ButtonStyle.Success),
            ]
          : [];
      await show(describePreview(preview), rows, confirm);
    } catch (error) {
      dozzleLog.error(`[dusk-rewards] event=sponsorship_view_failed guild=${guildId} error=${formatError(error)}`);
      await component
        .followUp({ content: "That could not be confirmed. Open this screen again to see your sponsorships.", ephemeral: true })
        .catch(() => undefined);
    }
  };
}

export const handleDuskSponsorshipMarket: DuskMarketViewHandler = createDuskSponsorshipMarketView();
