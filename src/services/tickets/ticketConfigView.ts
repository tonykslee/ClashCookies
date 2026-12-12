/**
 * Purpose: pure, read-only rendering of ticket configuration for administrators. Every value says
 * whether it is unset, an explicit override, or inherited from a guild-wide default, and the output
 * is always kept within one Discord message.
 */
import { escapeMarkdown } from "discord.js";
import type { TicketGuildConfig, TicketPanel, TicketType } from "@prisma/client";
import { effectiveTranscriptRouting } from "./ticketTranscriptRouting";

/** Discord allows 2000 characters; a margin is kept for the truncation note. */
export const VIEW_CHARACTER_LIMIT = 1900;
const DEFAULT_NAME_TEMPLATE = "{number}-{type}-{username}";
const UNSET = "_unset_";

type ViewType = TicketType & { panel?: TicketPanel | null };
type GuildDefaults = Pick<TicketGuildConfig, "transcriptChannelId" | "transcriptViewerRoleIds" | "defaultEmbedColor" | "nextNumber">;

/** Purpose: keep a message within Discord's limit, saying so when something was cut. */
export function fitMessage(lines: string[], limit = VIEW_CHARACTER_LIMIT): string {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > limit) {
      kept.push(`…${lines.length - kept.length} more line(s) not shown.`);
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return kept.join("\n");
}

/** Purpose: shorten a free-text value so one field cannot fill the message. */
function clip(text: string, max: number): string {
  const flat = escapeMarkdown(text.replace(/\s+/g, " ").trim());
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Purpose: list roles as mentions, or say none. */
function roles(ids: string[] | null | undefined): string {
  return ids && ids.length > 0 ? ids.map((id) => `<@&${id}>`).join(" ") : UNSET;
}

/** Purpose: a message link to a published panel, or null. */
export function panelMessageLink(guildId: string, panel: Pick<TicketPanel, "messageChannelId" | "messageId">): string | null {
  return panel.messageChannelId && panel.messageId
    ? `https://discord.com/channels/${guildId}/${panel.messageChannelId}/${panel.messageId}`
    : null;
}

/** Purpose: describe one type's emoji, flagging a custom one for the reader. */
function emojiText(emoji: string | null): string {
  if (!emoji) return UNSET;
  const custom = /^<(a?):(\w+):(\d+)>$/.exec(emoji);
  return custom ? `${emoji} (${custom[1] ? "animated" : "static"} custom \`${custom[2]}\`)` : emoji;
}

/** Purpose: the full saved configuration of one type. */
export function formatTypeView(
  type: ViewType,
  input: { defaults: GuildDefaults | null; introEmbedCount: number },
): string {
  const { defaults } = input;
  const routing = defaults ? effectiveTranscriptRouting(defaults, type) : null;
  const source = (own: "type" | "guild") => (own === "type" ? "explicit override" : "inherited default");
  const lines = [
    `**\`${type.key}\` — ${clip(type.label, 80)}** (${type.enabled ? "enabled" : "disabled"})`,
    `Emoji: ${emojiText(type.emoji)}`,
    `Description: ${type.description ? clip(type.description, 100) : UNSET}`,
    `Panel: ${type.panel ? `\`${type.panel.key}\`` : "none"} · menu order ${type.sortOrder}`,
    `Category: <#${type.categoryId}>`,
    `Channel name: \`${type.nameTemplate}\`${type.nameTemplate === DEFAULT_NAME_TEMPLATE ? " (default)" : " (explicit)"}`,
    `Staff roles: ${roles(type.staffRoleIds)}`,
    `Opening pings: roles ${roles(type.mentionRoleIds)} · opener ${type.mentionOpener ? "yes" : "no"} · @here ${type.mentionHere ? "yes" : "no"}`,
    `Claim button: ${type.claimEnabled ? "on" : "off"} · recruitment onboarding: ${type.recruitmentEnabled ? "on" : "off"}`,
    `Intro: ${input.introEmbedCount > 0 ? `${input.introEmbedCount} embed(s)` : type.openingBody ? "legacy opening message" : "none yet"}${type.openingImageUrl ? " · opening image set" : ""}`,
    routing
      ? `Transcript channel: <#${routing.channelId}> (${source(routing.channelSource)})`
      : `Transcript channel: ${UNSET} (run \`/ticket setup\`)`,
    routing
      ? `Transcript readers: ${roles(routing.viewerRoleIds)} (${source(routing.rolesSource)})`
      : `Transcript readers: ${UNSET} (run \`/ticket setup\`)`,
  ];
  return fitMessage(lines);
}

/** Purpose: one panel's configuration, its assigned types and its dropdown order. */
export function formatPanelView(
  guildId: string,
  panel: TicketPanel,
  types: ViewType[],
  options: { menuEnabled: boolean; defaultEmbedColor: string | null },
): string {
  const link = panelMessageLink(guildId, panel);
  const assigned = types.filter((type) => type.panelId === panel.id);
  const dropdown = assigned.filter((type) => type.enabled);
  const typeLine = (type: ViewType, position: string) =>
    `${position} \`${type.key}\` ${type.emoji ? `${type.emoji} ` : ""}${clip(type.label, 40)} · order ${type.sortOrder} · ${type.enabled ? "enabled" : "disabled (not in dropdown)"}`;
  const lines = [
    `**Panel \`${panel.key}\`** — ${link ? `[published message](${link})` : "not published yet"}`,
    `Channel: <#${panel.channelId}>${panel.messageChannelId && panel.messageChannelId !== panel.channelId ? ` (published in <#${panel.messageChannelId}>; publish again to move it)` : ""}`,
    `Title: ${clip(panel.title, 100)}`,
    `Instructions: ${clip(panel.description, 150)}`,
    `Artwork: ${panel.imageUrl ? "set" : UNSET} · embed color: ${options.defaultEmbedColor ? `${options.defaultEmbedColor} (inherited default)` : "Discord default (no guild default set)"}`,
    `Menu: ${options.menuEnabled ? "enabled" : "disabled while ticket opening is unavailable"} · ${dropdown.length} of ${assigned.length} assigned type(s) in the dropdown`,
    assigned.length === 0 ? "Assigned types: none" : "Assigned types:",
    ...assigned.map((type) => typeLine(type, type.enabled ? `${dropdown.indexOf(type) + 1}.` : "–")),
  ];
  return fitMessage(lines);
}

/** Purpose: one line per configured panel. */
export function formatPanelList(guildId: string, panels: TicketPanel[], types: ViewType[]): string {
  if (panels.length === 0) return "No ticket panels yet. Create one with `/ticket panel create`.";
  return fitMessage(
    panels.map((panel) => {
      const assigned = types.filter((type) => type.panelId === panel.id);
      const link = panelMessageLink(guildId, panel);
      return `\`${panel.key}\` ${clip(panel.title, 40)} · <#${panel.channelId}> · ${assigned.filter((type) => type.enabled).length}/${assigned.length} types enabled · ${link ? `[published](${link})` : "not published"}`;
    }),
  );
}

/** Purpose: the guild-wide ticket settings and what they supply to types without their own. */
export function formatSettingsView(config: GuildDefaults | null): string {
  if (!config) return "Tickets are not set up yet. Run `/ticket setup` first.";
  return fitMessage([
    "**Ticket settings** (guild-wide defaults)",
    `Default embed color: ${config.defaultEmbedColor ?? "_unset_ (Discord's default appearance)"}`,
    `Transcript channel: <#${config.transcriptChannelId}> (used by every type without its own)`,
    `Transcript readers: ${roles(config.transcriptViewerRoleIds)} (used by every type without its own)`,
    `Next ticket number: ${config.nextNumber}`,
  ]);
}
