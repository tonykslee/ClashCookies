/**
 * Purpose: the words and buttons of the member introduction. Kept apart from the button handlers so the setup
 * panel can preview and post it without pulling those commands into everything that imports `/dusk`.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  TextDisplayBuilder,
} from "discord.js";
import { isCurrentAdditionalGuildCommandAllowed } from "../services/AdditionalGuildCommandRegistration";
import type { GuildSetupState } from "../services/GuildSetupService";

export const LINK_BUTTON = "dusk-intro:link";
export const TODO_BUTTON = "dusk-intro:todo";

export const isGuildIntroCustomId = (customId: string) => customId.startsWith("dusk-intro:");

/** A button is offered only where its command works. */
export function guildIntroActions(guildId: string): { link: boolean; todo: boolean } {
  return {
    link: isCurrentAdditionalGuildCommandAllowed(guildId, "link"),
    todo: isCurrentAdditionalGuildCommandAllowed(guildId, "todo"),
  };
}

/** Lists only what is turned on for this server. */
export function guildIntroText(guildId: string, state: GuildSetupState): string {
  const { todo, link } = guildIntroActions(guildId);
  const many = state.clans.length !== 1;
  const hasClans = state.clans.length > 0;
  const lines = [
    ...(todo ? ["⚔️ See your war, raid and Clan Games progress with `/todo`", "⏰ Get a private reminder before time runs out with `/remindme`"] : []),
    ...(hasClans && state.features.includes("reports") ? ["📊 War and activity reports for leaders"] : []),
    ...(hasClans && state.features.includes("cwl") ? ["🏆 CWL results and roster sign-ups"] : []),
    ...(hasClans && state.features.includes("raids") ? ["🏰 Raid weekend reports"] : []),
    ...(state.features.includes("ann") ? ["📣 Event times shown in your own time zone"] : []),
  ];
  return [
    `## Dusk is here\n${hasClans ? `It keeps track of ${many ? "our clans" : "our clan"}, so nobody has to ask what's left to do.` : "It helps everyone keep track of their own accounts."}`,
    ...lines,
    ...(link ? ["Link your account once to start."] : []),
  ].join("\n");
}

export function guildIntroMessage(guildId: string, state: GuildSetupState) {
  const actions = guildIntroActions(guildId);
  const box = new ContainerBuilder()
    .setAccentColor(0xffb457)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(guildIntroText(guildId, state)));
  const row = [
    ...(actions.link ? [new ButtonBuilder().setCustomId(LINK_BUTTON).setLabel("Link my account").setStyle(ButtonStyle.Primary)] : []),
    ...(actions.todo ? [new ButtonBuilder().setCustomId(TODO_BUTTON).setLabel("My to-do list").setStyle(ButtonStyle.Secondary)] : []),
  ];
  if (row.length) box.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(row));
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [box],
    allowedMentions: { parse: [] as [] },
  };
}
