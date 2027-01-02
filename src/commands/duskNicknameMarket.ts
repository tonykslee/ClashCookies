/**
 * Purpose: the member's private clean nickname screen inside `/duskit`. It redraws the caller's own ephemeral
 * panel; every press re-reads the offer, and a confirmation is bound to the revision and nickname shown.
 */
import { randomUUID } from "node:crypto";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown } from "discord.js";
import { duskLedgerService } from "../services/DuskLedgerService";
import { DUSK_CLEAN_NICKNAME_DAYS, type DuskMarketViewHandler, type DuskNicknameGateway } from "../services/duskRewards/contracts";
import { createDiscordNicknameGateway } from "../services/duskRewards/nicknameGateway";
import {
  finishDuskNickname,
  purchaseDuskNickname,
  quoteDuskNickname,
  type DuskNicknamePurchaseResult,
} from "../services/duskRewards/nicknameService";

type Scope = { guildId: string; discordUserId: string };

const RESULT_TEXT: Record<Exclude<DuskNicknamePurchaseResult["status"], "unavailable">, string> = {
  applied: "Your clean nickname is on and the Duskits have been spent.",
  already_active: "Your clean nickname is already on. Nothing more was charged.",
  pending: "Discord has not confirmed the change. Your Duskits are held, not spent.",
  not_applied: "The nickname was not changed and nothing was charged.",
  insufficient: "You do not have enough Duskits.",
};

function button(customId: string, label: string, style: ButtonStyle): ButtonBuilder {
  return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
}

async function buildView(prefix: string, scope: Scope, gateway: DuskNicknameGateway, notice?: string) {
  const quote = await quoteDuskNickname({ ...scope, gateway });
  const lines: string[] = notice ? [notice, ""] : [];
  const buttons = [button(`${prefix}:market`, "Back", ButtonStyle.Secondary)];
  if (quote.status === "unavailable") {
    lines.push(quote.reason);
  } else if (quote.status === "open" && quote.grant.state === "ACTIVE") {
    const until = Math.floor(quote.grant.expiresAt!.getTime() / 1000);
    const ended = quote.grant.expiresAt!.getTime() <= Date.now();
    lines.push(
      ended
        ? `Ended <t:${until}:R>. Dusk is still restoring your earlier nickname.${quote.grant.lastProblem ? ` Waiting: ${quote.grant.lastProblem}` : ""}`
        : `Active until <t:${until}:f> (<t:${until}:R>).`,
      `Paid: ${quote.grant.priceDuskits} Duskits.`,
      "Dusk then restores your earlier nickname, unless you have changed it yourself.",
    );
  } else if (quote.status === "open") {
    lines.push(`Waiting for Discord to confirm the change. ${quote.grant.priceDuskits} Duskits are held, not spent.`);
    buttons.push(button(`${prefix}:nick-check`, "Check delivery", ButtonStyle.Primary));
  } else {
    const balance = await duskLedgerService.getBalanceSummary(scope.guildId, scope.discordUserId);
    lines.push(
      `Now: **${escapeMarkdown(quote.current)}**`,
      `For ${DUSK_CLEAN_NICKNAME_DAYS} days: **${escapeMarkdown(quote.proposed)}**`,
      `Price: ${quote.priceDuskits} Duskits. You have ${balance.available} available.`,
      "Afterwards Dusk restores your earlier nickname, unless you have changed it yourself.",
    );
    if (balance.available >= quote.priceDuskits) {
      buttons.push(button(`${prefix}:nick-confirm:${quote.revision}:${quote.key}`, "Confirm purchase", ButtonStyle.Success));
    }
  }
  return {
    embeds: [new EmbedBuilder().setTitle("Clean nickname").setDescription(lines.join("\n"))],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)],
    allowedMentions: { parse: [] },
  };
}

export const handleDuskNicknameMarket: DuskMarketViewHandler = async (component, { prefix, guildId, discordUserId }) => {
  const guild = component.guild;
  if (!guild || component.guildId !== guildId || component.user.id !== discordUserId) {
    await component.reply({ content: "This panel is not yours to use. Run `/duskit` yourself.", ephemeral: true });
    return;
  }
  if (!component.deferred && !component.replied) await component.deferUpdate();
  const scope = { guildId, discordUserId };
  const gateway = createDiscordNicknameGateway(guild);
  const [action, revision, key] = component.customId.slice(prefix.length + 1).split(":");

  let result: DuskNicknamePurchaseResult | undefined;
  if (action === "nick-confirm" && key) {
    // A fresh ID per press is safe: the database allows one open nickname per member.
    result = await purchaseDuskNickname({ ...scope, gateway, requestId: randomUUID(), revision: Number(revision), key });
  } else if (action === "nick-check") {
    result = await finishDuskNickname({ ...scope, gateway });
  }
  const notice = !result ? undefined : result.status === "unavailable" ? result.reason : RESULT_TEXT[result.status];
  await component.editReply(await buildView(prefix, scope, gateway, notice));
};
