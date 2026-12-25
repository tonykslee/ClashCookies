/**
 * Purpose: `/transfer-control` (#2685): a clan's lead role or an Administrator pauses transfers for a clan or locks
 * one account. Every reply is private. This command checks its own audience, whatever `/permission` allows.
 */
import {
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  escapeMarkdown,
  PermissionFlagsBits,
} from "discord.js";
import { Command } from "../Command";
import { prisma } from "../prisma";
import { normalizeClanTag, normalizePlayerTag } from "../services/PlayerLinkService";
import { isMirrorPollingMode } from "../services/PollingModeService";
import { listTransferControls, setTransferControl } from "../services/TransferControls";
import { readEffectiveTransferScope } from "../services/TransferHubService";

type ScopeClan = { tag: string; name: string; leadRoleId: string | null };

async function readScopeClans(scope: string[]): Promise<ScopeClan[]> {
  const rows = await prisma.trackedClan.findMany({
    where: { tag: { in: scope } },
    select: { tag: true, name: true, leadRoleId: true },
  });
  return scope.map((tag) => {
    const row = rows.find((clan) => normalizeClanTag(clan.tag) === tag);
    return { tag, name: row?.name?.trim() || tag, leadRoleId: row?.leadRoleId ?? null };
  });
}

/** Purpose: the transfer clans this member may control: all for an Administrator, else the ones they lead. */
function controllable(
  interaction: ChatInputCommandInteraction | AutocompleteInteraction,
  clans: ScopeClan[],
): ScopeClan[] {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return clans;
  const roles = interaction.member?.roles;
  if (!roles) return [];
  const held = new Set(Array.isArray(roles) ? roles : [...roles.cache.keys()]);
  return clans.filter((clan) => clan.leadRoleId && held.has(clan.leadRoleId));
}

const clanOption = {
  name: "clan",
  description: "A transfer clan you lead",
  type: ApplicationCommandOptionType.String,
  required: true,
  autocomplete: true,
};
const playerOption = {
  name: "player",
  description: "Player tag of the account",
  type: ApplicationCommandOptionType.String,
  required: true,
};
const reasonOption = {
  name: "reason",
  description: "Why, kept in the record",
  type: ApplicationCommandOptionType.String,
  required: true,
  max_length: 200,
};
const subcommand = (name: string, description: string, options: unknown[] = []) => ({
  name,
  description,
  type: ApplicationCommandOptionType.Subcommand,
  options,
});

export const TransferControl: Command = {
  name: "transfer-control",
  description: "Pause clan transfers or lock an account from new transfers",
  suppressVisibilityOption: true,
  options: [
    subcommand("pause", "Stop new transfers for a clan", [clanOption, reasonOption]),
    subcommand("resume", "Allow new transfers for a clan again", [clanOption]),
    subcommand("lock", "Stop new transfers of one account", [playerOption, reasonOption]),
    subcommand("unlock", "Allow new transfers of an account again", [playerOption]),
    subcommand("status", "Show paused clans and locked accounts"),
  ],
  run: async (_client: Client, interaction: ChatInputCommandInteraction) => {
    await interaction.deferReply({ ephemeral: true });
    const reply = (content: string) => interaction.editReply({ content, allowedMentions: { parse: [] } });
    const guildId = interaction.guildId;
    const scope = guildId ? await readEffectiveTransferScope(guildId) : null;
    if (!guildId || !scope) return void (await reply("Clan transfers are not enabled here."));
    const clans = await readScopeClans(scope);
    const mine = controllable(interaction, clans);
    if (!mine.length) return void (await reply("Only a transfer clan's lead role or an Administrator can use this."));

    const action = interaction.options.getSubcommand(true);
    const clanName = (tag: string) => escapeMarkdown(clans.find((clan) => clan.tag === tag)?.name ?? tag);
    if (action === "status") {
      const state = await listTransferControls(guildId);
      const administrator = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
      const visibleClans = administrator
        ? Object.entries(state.clans)
        : Object.entries(state.clans).filter(([tag]) => mine.some((clan) => clan.tag === tag));
      const lockedTags = Object.keys(state.accounts);
      const visibleAccountTags = administrator
        ? new Set(lockedTags)
        : new Set(
            lockedTags.length
              ? (
                  await prisma.fwaClanMemberCurrent.findMany({
                    where: { playerTag: { in: lockedTags }, clanTag: { in: mine.map((clan) => clan.tag) } },
                    select: { playerTag: true },
                  })
                ).map((row) => row.playerTag)
              : [],
          );
      const lines = [
        ...visibleClans.map(([tag, entry]) => `Paused: ${clanName(tag)} by <@${entry.actor}> — ${escapeMarkdown(entry.reason)}`),
        ...Object.entries(state.accounts)
          .filter(([tag]) => visibleAccountTags.has(tag))
          .map(([tag, entry]) => `Locked: ${tag} by <@${entry.actor}> — ${escapeMarkdown(entry.reason)}`),
      ];
      return void (await reply((lines.join("\n") || "No pause or lock applies to transfer clans you control.").slice(0, 2000)));
    }
    if (isMirrorPollingMode(process.env)) return void (await reply("Transfer controls cannot be changed here."));

    const on = action === "pause" || action === "lock";
    const reason = interaction.options.getString("reason") ?? "lifted";
    const change = { guildId, on, reason, actorDiscordUserId: interaction.user.id };
    if (action === "pause" || action === "resume") {
      const tag = normalizeClanTag(interaction.options.getString("clan", true));
      if (!mine.some((clan) => clan.tag === tag)) return void (await reply("You can only control a transfer clan you lead."));
      await setTransferControl({ ...change, kind: "clan", tag });
      return void (await reply(
        on
          ? `New transfers are paused for ${clanName(tag)}. Accepted swaps still complete.`
          : `New transfers are open again for ${clanName(tag)}.`,
      ));
    }
    const tag = normalizePlayerTag(interaction.options.getString("player", true));
    if (!tag) return void (await reply("That is not a player tag."));
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      const member = await prisma.fwaClanMemberCurrent.findFirst({
        where: { playerTag: tag, clanTag: { in: mine.map((clan) => clan.tag) } },
        select: { clanTag: true },
      });
      if (!member) return void (await reply("That account is not in a transfer clan you lead."));
    }
    await setTransferControl({ ...change, kind: "account", tag });
    await reply(on ? `${tag} is locked from new transfers. Accepted swaps still complete.` : `${tag} is unlocked.`);
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const scope = interaction.guildId ? await readEffectiveTransferScope(interaction.guildId) : null;
    const typed = String(interaction.options.getFocused() ?? "").toLowerCase();
    const clans = scope ? controllable(interaction, await readScopeClans(scope)) : [];
    await interaction.respond(
      clans
        .filter((clan) => `${clan.name} ${clan.tag}`.toLowerCase().includes(typed))
        .slice(0, 25)
        .map((clan) => ({ name: `${clan.name} (${clan.tag})`.slice(0, 100), value: clan.tag })),
    );
  },
};
