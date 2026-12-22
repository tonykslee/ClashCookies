import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Guild,
  MessageComponentInteraction,
} from "discord.js";
import { dozzleLog } from "../helper/dozzleLogger";
import { createDiscordRoleGateway, duskEntitlementService } from "../services/DuskEntitlementService";
import { duskLedgerService } from "../services/DuskLedgerService";

/** `/dusk-admin reconcile` and `consume-win`. The caller has already proven Administrator permission. */

const CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;
const MESSAGE_LINK = /^<?https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)>?$/;

export type DuskEntitlementSubcommand = "reconcile" | "consume-win";

type Guards = {
  runtimeAllowed: () => boolean;
  componentAllowed: (component: MessageComponentInteraction) => boolean;
};

const text = (content: string) => ({ content, components: [], allowedMentions: { parse: [] } });
const clean = (value: string) => value.replaceAll("@", "@\u200b").replaceAll(/\s+/g, " ").trim().slice(0, 300);

/**
 * Purpose: a verified win is a message in this server, posted after the entry was bought, that mentions the
 * winner. A missing role alone is never proof of a win.
 */
async function verifyWinMessage(
  guild: Guild,
  input: { link: string; winnerUserId: string; activatedAt: Date },
): Promise<string | null> {
  const [, guildId, channelId, messageId] = MESSAGE_LINK.exec(input.link.trim()) ?? [];
  if (!messageId || guildId !== guild.id) return "Give a message link from this server.";
  try {
    const channel = await guild.channels.fetch(channelId);
    if (!channel || !channel.isTextBased()) return "That win message could not be read.";
    const message = await channel.messages.fetch({ message: messageId, force: true });
    if (message.guildId !== guild.id) return "Give a message link from this server.";
    if (!message.mentions.users.has(input.winnerUserId)) return "That message does not mention this member.";
    if (message.createdTimestamp <= input.activatedAt.getTime()) {
      return "That message is older than the member's current entry.";
    }
    return null;
  } catch {
    return "That win message could not be read.";
  }
}

export async function runDuskAdminEntitlement(
  interaction: ChatInputCommandInteraction,
  subcommand: DuskEntitlementSubcommand,
  guards: Guards,
): Promise<void> {
  const refuse = (content: string) => interaction.editReply(text(content));
  await interaction.deferReply({ ephemeral: true });
  const { guild, guildId } = interaction;
  if (!guards.runtimeAllowed() || !guild || !guildId) {
    await refuse("Duskits wallet mutations are disabled outside the explicitly enabled active production runtime.");
    return;
  }

  try {
    const targetUser = interaction.options.getUser("user", true);
    const reason = clean(interaction.options.getString("reason", true));
    const member = await guild.members.fetch({ user: targetUser.id, force: true }).catch(() => null);
    if (!member || member.id !== targetUser.id) {
      await refuse("I could not verify that target as a current member of this guild.");
      return;
    }
    if (!reason) {
      await refuse("A reason is required.");
      return;
    }
    const scope = { guildId, discordUserId: targetUser.id };
    const entitlement = await duskEntitlementService.findOpen(scope);
    const consuming = subcommand === "consume-win";
    if (!entitlement || entitlement.state !== (consuming ? "ACTIVE" : "PENDING")) {
      await refuse(
        consuming
          ? entitlement
            ? "That entry is still awaiting delivery. Run `/dusk-admin reconcile` first."
            : "That member has no active Duskits entry."
          : "That member has no Duskits purchase awaiting delivery.",
      );
      return;
    }

    const link = consuming ? interaction.options.getString("win-message", true) : "";
    const winProblem = () =>
      consuming
        ? verifyWinMessage(guild, {
            link,
            winnerUserId: targetUser.id,
            activatedAt: entitlement.activatedAt!,
          })
        : Promise.resolve(null);
    const problem = await winProblem();
    if (problem) {
      await refuse(problem);
      return;
    }

    const prefix = `dusk-admin:entitlement:${interaction.id}`;
    await interaction.editReply({
      content: [
        consuming ? "**Confirm giveaway win**" : "**Confirm delivery check**",
        `Member: <@${targetUser.id}>`,
        `Entry: \`${entitlement.id}\` · bought <t:${Math.floor(entitlement.createdAt.getTime() / 1000)}:f>`,
        ...(consuming ? [`Win message: <${link.trim().replaceAll(/[<>]/g, "")}>`, "You attest that it announces this member's win."] : []),
        `Reason: ${reason}`,
        consuming
          ? "Remove the member's Duskits +1 role first. Confirming ends this entry with no refund and lets them buy again."
          : "A role that is present is charged. The hold returns only if delivery is proven not to have happened.",
      ].join("\n"),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`${prefix}:confirm`).setLabel("Confirm").setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`${prefix}:cancel`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
        ),
      ],
      allowedMentions: { parse: [] },
    });

    const message = await interaction.fetchReply();
    const collector = message.createMessageComponentCollector({
      time: CONFIRM_TIMEOUT_MS,
      filter: (component) => component.customId.startsWith(prefix),
    });
    collector.on("collect", async (component) => {
      try {
        if (!guards.componentAllowed(component)) {
          await component.reply({ content: "This session is not authorized.", ephemeral: true });
          return;
        }
        if (component.customId === `${prefix}:cancel`) {
          await component.update(text("Cancelled; nothing changed."));
          collector.stop("cancelled");
          return;
        }
        collector.stop("confirmed");
        await component.deferUpdate();
        const stale = guards.runtimeAllowed() ? await winProblem() : "Wallet mutations are no longer enabled.";
        if (stale) {
          await component.editReply(text(`${stale} Nothing changed.`));
          return;
        }
        const roles = createDiscordRoleGateway(guild);
        const request = { ...scope, entitlementId: entitlement.id, roles };
        let content: string;
        if (consuming) {
          const outcome = await duskEntitlementService.end({
            ...request,
            outcome: "CONSUMED",
            actorDiscordUserId: interaction.user.id,
            // The reason is shortened first so the recorded win link is never cut off.
            reason: `${reason.slice(0, Math.max(0, 493 - link.trim().length))} · win ${link.trim()}`,
          });
          content =
            outcome === "ended"
              ? "Entry consumed. The member can buy a new one."
              : "Nothing changed. Remove the member's Duskits +1 role, then run the command again.";
          dozzleLog.info(`[dusk-admin] consume_win outcome=${outcome} guild=${guildId}`);
        } else {
          const actorIdentityId = await duskLedgerService.ensureIdentity(interaction.user.id);
          const outcome = await duskEntitlementService.reconcile({
            ...request,
            reason: `admin ${actorIdentityId}: ${reason}`.slice(0, 500),
          });
          content = {
            delivered: "The role is present; the purchase is now charged and active.",
            released: "Delivery is proven not to have happened; the held Duskits are available again.",
            held: "Delivery is still uncertain, so the Duskits stay held. If the member should have the role, add it and run this again.",
            refused: "Nothing changed; this purchase was already resolved.",
          }[outcome];
          dozzleLog.info(`[dusk-admin] reconcile outcome=${outcome} guild=${guildId}`);
        }
        await component.editReply(text(content));
      } catch (error) {
        dozzleLog.error(
          `[dusk-admin] entitlement_failed guild=${guildId} error=${error instanceof Error ? error.name : "unknown"}`,
        );
        await interaction
          .editReply(text("The outcome could not be confirmed. Check `/dusk-admin audit` before trying again."))
          .catch(() => undefined);
      }
    });
    collector.on("end", async (_collected, endReason) => {
      if (endReason === "time") await interaction.editReply({ components: [] }).catch(() => undefined);
    });
  } catch {
    await refuse("The entry could not be checked; nothing changed.").catch(() => undefined);
  }
}
