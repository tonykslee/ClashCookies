import { LayoutAlertMode } from "@prisma/client";
import {
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  LabelBuilder,
  MentionableSelectMenuBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type { BotLogChannelService } from "../services/BotLogChannelService";
import {
  LayoutAdminError,
  LayoutAdminService,
  type LayoutAdminActor,
  type LayoutAdminCollection,
  type LayoutAdminEntry,
  type LayoutAlertChoice,
  type LayoutAlertDraft,
  type LayoutCollectionAlerts,
} from "../services/LayoutAdminService";
import { isSupportedLayoutAlertChannel } from "../services/LayoutAlertConfigService";
import { buildLayoutAlertMessage } from "../services/LayoutAlertDeliveryService";
import {
  LAYOUT_ALERT_DEFAULT_DAYS,
  LAYOUT_ALERT_MAX_DAYS,
  LAYOUT_ALERT_MAX_PINGS,
  LAYOUT_ALERT_MIN_DAYS,
  type EffectiveLayoutAlert,
  type LayoutAlertSettings,
} from "../services/LayoutAlertPolicy";
import { button, clean, date, menu, row, section, text } from "./layoutAdminUi";

/** The alert pages of /layout-admin: what applies, the form, and the check before saving. */

/** An alert filled in but not saved. `key` is null for a collection default. */
export type PendingAlert = { collectionId: string; key: string | null; choice: LayoutAlertChoice };

type BotLogChannels = Pick<BotLogChannelService, "getChannelIdForType">;

const DAY_MS = 24 * 60 * 60 * 1000;

const mentions = (settings: Pick<LayoutAlertSettings, "userIds" | "roleIds" | "pingPoster">) =>
  [
    ...(settings.pingPoster ? ["the poster"] : []),
    ...settings.userIds.map((id) => `<@${id}>`),
    ...settings.roleIds.map((id) => `<@&${id}>`),
  ].join(" ");

async function place(
  botLogChannels: BotLogChannels,
  guildId: string,
  settings: Pick<LayoutAlertSettings, "mode" | "customChannelId">,
): Promise<string> {
  if (settings.mode === LayoutAlertMode.DM) return "DM to the poster";
  const channelId =
    settings.mode === LayoutAlertMode.CUSTOM_CHANNEL
      ? settings.customChannelId
      : await botLogChannels.getChannelIdForType(guildId, "layout-alerts");
  const channel = channelId ? `<#${channelId}>` : "no default alert channel set";
  return settings.mode === LayoutAlertMode.BOTH ? `DM to the poster and ${channel}` : channel;
}

/** "21 days, in #bases, pings @Maren" */
export async function describeAlert(
  botLogChannels: BotLogChannels,
  guildId: string,
  settings: LayoutAlertSettings,
): Promise<string> {
  const where = await place(botLogChannels, guildId, settings);
  const who = settings.mode === LayoutAlertMode.DM ? "" : mentions(settings);
  return `${settings.days} days, ${where}${who ? `, pings ${who}` : ""}`;
}

/** The alert block on a layout's page. */
export async function layoutAlertText(input: {
  botLogChannels: BotLogChannels;
  alert: EffectiveLayoutAlert;
  entry: LayoutAdminEntry;
  guildId: string;
  now: Date;
}): Promise<string> {
  const { alert, entry } = input;
  if (alert.source === "off") return "**Alert: turned off here**\nNo collection default applies to this layout.";
  if (alert.source === "none") return "**No alert**\nNobody is told when this link gets old.";
  // Another server's channel and pings are not shown here.
  if (alert.guildId !== input.guildId) return "**Alert**\nSet by another server.";
  const title =
    alert.source === "own" ? "own settings" : `${clean(alert.collectionName ?? "collection")} default`;
  const anchor = entry.freshness.anchorAt;
  const due = anchor ? new Date(anchor.getTime() + alert.settings.days * DAY_MS) : null;
  const next = entry.brokenAt
    ? "Paused while marked not working"
    : !due
      ? "Waits for a first confirmation"
      : due <= input.now
        ? "Now due"
        : `Next alert ${date(due)}`;
  return `**Alert: ${title}**\n${await describeAlert(input.botLogChannels, alert.guildId, alert.settings)}\n-# ${next}`;
}

/** Purpose: a collection's default, who follows it and who does not. */
export async function buildAlertsPage(input: {
  container: ContainerBuilder;
  alerts: LayoutCollectionAlerts;
  botLogChannels: BotLogChannels;
  guildId: string;
  state: { menuPages: Record<string, number> };
  label: (entry: LayoutAdminEntry) => string;
  id: (action: string) => string;
}): Promise<void> {
  const { container, alerts, id } = input;
  const { collection } = alerts;
  container.addTextDisplayComponents(text(`## Alerts for ${clean(collection.name)}`));
  if (collection.shared && !collection.canEdit) {
    container.addTextDisplayComponents(text("Alerts for the shared FWA layouts are set from the home server."));
    container.addSeparatorComponents(new SeparatorBuilder());
    return;
  }
  const heading = `**Default for the whole collection**\n${
    alerts.default ? await describeAlert(input.botLogChannels, input.guildId, alerts.default) : "Off."
  }`;
  if (collection.canEdit) {
    container.addSectionComponents(
      section(heading, button(id("alert-default"), alerts.default ? "Edit default" : "Set up")),
    );
  } else {
    container.addTextDisplayComponents(text(heading));
  }

  const names = (rows: LayoutCollectionAlerts["layouts"]) =>
    rows.map((item) => clean(input.label(item.entry))).join(", ");
  const groups: string[] = [];
  const add = (title: string, rows: LayoutCollectionAlerts["layouts"], body = names(rows)) => {
    if (rows.length) groups.push(`**${title} (${rows.length})**\n${body}`.slice(0, 900));
  };
  const mine = (alert: EffectiveLayoutAlert) => alert.source === "default" && alert.collectionName === collection.name;
  add("Follow the default", alerts.layouts.filter(({ alert }) => mine(alert)));
  add("Follow another collection's default", alerts.layouts.filter(({ alert }) => alert.source === "default" && !mine(alert)));
  const own = alerts.layouts.filter(({ alert }) => alert.source === "own");
  const described = await Promise.all(
    own.slice(0, 8).map(async ({ entry, alert }) =>
      alert.source === "own"
        ? `${clean(input.label(entry))}: ${await describeAlert(input.botLogChannels, alert.guildId, alert.settings)}`
        : "",
    ),
  );
  add("Own settings", own, [...described, ...(own.length > 8 ? ["and others"] : [])].join("\n"));
  add("Turned off", alerts.layouts.filter(({ alert }) => alert.source === "off"));
  add("No alert", alerts.layouts.filter(({ alert }) => alert.source === "none"));
  container.addTextDisplayComponents(text(groups.join("\n") || "This collection has no layouts yet."));
  container.addSeparatorComponents(new SeparatorBuilder());

  const editable = alerts.layouts.filter((item) => item.entry.layoutId);
  if (collection.canEdit && editable.length) {
    container.addActionRowComponents(
      menu(
        input.state,
        "alert-pick",
        id("alert-pick"),
        "Give one layout its own alert",
        editable.map((item) => ({ label: input.label(item.entry), value: item.entry.key })),
      ),
    );
  }
}

/** Purpose: the native form for a layout's alert or a collection's default. */
export function buildAlertForm(input: {
  customId: string;
  title: string;
  forDefault: boolean;
  /** What to prefill: the unsaved draft, else what applies now. */
  mode: LayoutAlertChoice["kind"];
  draft: LayoutAlertDraft | null;
}): ModalBuilder {
  const { draft, forDefault } = input;
  const kinds: [LayoutAlertChoice["kind"], string][] = forDefault
    ? [["own", "On"], ["off", "Off"]]
    : [["default", "Follow the collection default"], ["own", "Use its own settings"], ["off", "Turn off for this layout"]];
  const sendTo: [LayoutAlertMode, string][] = [
    [LayoutAlertMode.CUSTOM_CHANNEL, "The channel picked below"],
    [LayoutAlertMode.DEFAULT_CHANNEL, "The default alert channel"],
    [LayoutAlertMode.DM, "DM to the poster"],
    [LayoutAlertMode.BOTH, "DM and the default alert channel"],
  ];
  const channel = new ChannelSelectMenuBuilder()
    .setCustomId("channel")
    .setRequired(false)
    .setMinValues(0)
    .setMaxValues(1)
    .setChannelTypes(
      ChannelType.GuildText,
      ChannelType.GuildAnnouncement,
      ChannelType.PublicThread,
      ChannelType.PrivateThread,
    );
  if (draft?.customChannelId) channel.setDefaultChannels(draft.customChannelId);
  const ping = new MentionableSelectMenuBuilder()
    .setCustomId("ping")
    .setRequired(false)
    .setMinValues(0)
    .setMaxValues(LAYOUT_ALERT_MAX_PINGS);
  const chosen = [
    ...(draft?.userIds ?? []).map((id) => ({ id, type: "user" as const })),
    ...(draft?.roleIds ?? []).map((id) => ({ id, type: "role" as const })),
  ].slice(0, LAYOUT_ALERT_MAX_PINGS);
  if (chosen.length) ping.setDefaultValues(...(chosen as any[]));
  return new ModalBuilder()
    .setCustomId(input.customId)
    .setTitle(input.title.slice(0, 45))
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("Alert")
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder().setCustomId("kind").addOptions(
            kinds.map(([value, label]) => ({ value, label, default: value === input.mode })),
          ),
        ),
      new LabelBuilder()
        .setLabel("Days since confirmed or added")
        .setDescription(`Between ${LAYOUT_ALERT_MIN_DAYS} and ${LAYOUT_ALERT_MAX_DAYS}. Links are expected to last 28.`)
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId("days")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setMaxLength(2)
            .setValue(String(draft?.days ?? LAYOUT_ALERT_DEFAULT_DAYS)),
        ),
      new LabelBuilder()
        .setLabel("Send to")
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder().setCustomId("send").addOptions(
            sendTo.map(([value, label]) => ({
              value,
              label,
              default: value === (draft?.mode ?? LayoutAlertMode.CUSTOM_CHANNEL),
            })),
          ),
        ),
      new LabelBuilder().setLabel("Channel").setChannelSelectMenuComponent(channel),
      new LabelBuilder()
        .setLabel("Ping")
        .setDescription("Up to 5 people or roles. Leave empty for no ping.")
        .setMentionableSelectMenuComponent(ping),
    );
}

/** Purpose: read the submitted form; the service validates the values. */
export function readAlertForm(submitted: any): LayoutAlertChoice {
  const kind = submitted.fields.getStringSelectValues("kind")[0] as LayoutAlertChoice["kind"];
  if (kind !== "own") return { kind };
  const days = String(submitted.fields.getTextInputValue("days") ?? "").trim();
  const mode = submitted.fields.getStringSelectValues("send")[0] as LayoutAlertMode;
  const picked = submitted.fields.getSelectedMentionables("ping", false);
  const channel = submitted.fields.getSelectedChannels("channel", false)?.first();
  return {
    kind,
    alert: {
      mode,
      customChannelId: mode === LayoutAlertMode.CUSTOM_CHANNEL ? (channel?.id ?? null) : null,
      days: /^\d+$/.test(days) ? Number(days) : Number.NaN,
      userIds: [...(picked?.users?.keys() ?? [])] as string[],
      roleIds: [...(picked?.roles?.keys() ?? [])] as string[],
    },
  };
}

/**
 * Purpose: refuse a channel or mention that the administrator or Dusk cannot use. It runs when the form is
 * submitted and again on save; delivery repeats the bot's own checks.
 */
export async function checkAlertAccess(input: {
  interaction: any;
  botLogChannels: BotLogChannels;
  alert: LayoutAlertDraft;
}): Promise<void> {
  const { interaction, alert } = input;
  const guild = interaction.guild;
  if (!guild) throw new LayoutAdminError("Discord could not check that. Try again.");
  const actor = interaction.member;
  const bot = guild.members.me ?? (await guild.members.fetchMe());
  let channel: any = null;
  if (alert.mode !== LayoutAlertMode.DM) {
    const custom = alert.mode === LayoutAlertMode.CUSTOM_CHANNEL;
    const channelId = custom
      ? alert.customChannelId
      : await input.botLogChannels.getChannelIdForType(guild.id, "layout-alerts");
    if (!channelId) {
      throw new LayoutAdminError(
        custom
          ? "Choose the channel to send to."
          : "No default alert channel is set. Set one with `/bot-logs type:layout-alerts`, or choose a channel.",
      );
    }
    channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || channel.guildId !== guild.id || !isSupportedLayoutAlertChannel(channel.type)) {
      throw new LayoutAdminError("Choose a text, announcement or thread channel in this server.");
    }
    const send = channel.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
    const needed = [PermissionFlagsBits.ViewChannel, send];
    if (!channel.permissionsFor(bot)?.has(needed)) {
      throw new LayoutAdminError(`Dusk cannot post in <#${channelId}>.`);
    }
    if (custom && !channel.permissionsFor(actor)?.has(needed)) {
      throw new LayoutAdminError(`You cannot post in <#${channelId}>.`);
    }
  }
  const mayMentionAll = (member: any) =>
    Boolean((channel?.permissionsFor(member) ?? member?.permissions)?.has(PermissionFlagsBits.MentionEveryone));
  for (const roleId of alert.roleIds) {
    if (roleId === guild.id) throw new LayoutAdminError("Alerts cannot ping @everyone.");
    const role = await guild.roles.fetch(roleId).catch(() => null);
    if (!role) throw new LayoutAdminError("One of those roles no longer exists.");
    if (!role.mentionable && !(mayMentionAll(actor) && mayMentionAll(bot))) {
      throw new LayoutAdminError(`<@&${roleId}> cannot be mentioned by you and Dusk. Make it mentionable or pick another.`);
    }
  }
  for (const userId of alert.userIds) {
    if (!(await guild.members.fetch(userId).catch(() => null))) {
      throw new LayoutAdminError("One of those people is not in this server.");
    }
  }
}

/** Purpose: show what saving would change, with the message itself, before anything is written. */
export async function buildAlertPreview(input: {
  container: ContainerBuilder;
  service: LayoutAdminService;
  botLogChannels: BotLogChannels;
  actor: LayoutAdminActor;
  collection: LayoutAdminCollection;
  pending: PendingAlert;
  label: (entry: LayoutAdminEntry) => string;
  now: Date;
  id: (action: string) => string;
}): Promise<void> {
  const { container, service, actor, collection, pending, botLogChannels } = input;
  const alerts = await service.getCollectionAlerts(actor, collection.id);
  const entry = pending.key ? collection.layouts.find((layout) => layout.key === pending.key) : undefined;
  const name = entry ? `${clean(collection.name)}, ${clean(input.label(entry))}` : clean(collection.name);
  const lines = [`## ${entry ? "Alert" : "Default alert"} for ${name}`, "**Not saved yet**"];
  let message = "";

  if (pending.choice.kind === "off") {
    lines.push(entry ? "Turned off for this layout, including any collection default." : "The collection default is turned off.");
  } else if (pending.choice.kind === "default") {
    lines.push("This layout follows its collection's default again.");
  } else {
    const settings: LayoutAlertSettings = { ...pending.choice.alert, pingPoster: false };
    const usual = alerts?.default ?? null;
    const compare = (value: string, other: string | null) => (entry && other && other !== value ? ` (default ${other})` : "");
    const where = await place(botLogChannels, actor.guildId, settings);
    const who = mentions(settings) || "nobody";
    lines.push(
      `**When** ${settings.days} days after the last confirmation or new link${compare(String(settings.days), usual ? String(usual.days) : null)}`,
      `**Where** ${where}${compare(where, usual ? await place(botLogChannels, actor.guildId, usual) : null)}`,
      `**Ping** ${settings.mode === LayoutAlertMode.DM ? "nobody" : who}${compare(who, usual ? mentions(usual) || "nobody" : null)}`,
    );
    const sample =
      entry ??
      alerts?.layouts.find(({ alert }) => alert.source === "default" || alert.source === "none")?.entry ??
      collection.layouts[0];
    if (entry) {
      const anchor = entry.freshness.anchorAt;
      const due = anchor ? new Date(anchor.getTime() + settings.days * DAY_MS) : null;
      lines.push(
        !due
          ? "The first alert waits for a first confirmation."
          : due <= input.now
            ? "⚠️ This layout is already past that, so the alert goes out within the hour, unless already sent."
            : `First alert ${date(due)} if nothing restarts the countdown before then.`,
      );
    } else {
      const impact = await service.previewCollectionAlert(actor, collection.id, settings.days);
      lines.push(
        `Applies to **${impact.followers} layout${impact.followers === 1 ? "" : "s"}**.${impact.own ? ` ${impact.own} with their own setting will not change.` : ""}`,
      );
      if (impact.dueNow) {
        lines.push(
          `⚠️ ${impact.dueNow} already past ${settings.days} days, so ${impact.dueNow === 1 ? "1 alert goes" : `${impact.dueNow} alerts go`} out within the hour, unless already sent.`,
        );
      }
    }
    if (sample) {
      const anchor = sample.freshness.anchorAt ?? input.now;
      message = buildLayoutAlertMessage({
        layout: { id: sample.layoutId ?? "", layoutLink: sample.layoutLink, title: sample.title, lastConfirmedAt: sample.lastConfirmedAt },
        collectionName: collection.name,
        days: settings.days,
        freshnessAnchor: anchor,
        mentions: settings.mode === LayoutAlertMode.DM ? [] : [...settings.userIds.map((id) => `<@${id}>`), ...settings.roleIds.map((id) => `<@&${id}>`)],
      }).content;
    }
  }
  container.addTextDisplayComponents(text(lines.join("\n")));
  if (message) {
    container.addTextDisplayComponents(
      text(`**What Dusk will post**, with an Open Layout button\n${message.split("\n").map((line) => `> ${line}`).join("\n")}`),
    );
  }
  container.addActionRowComponents(
    row(
      button(input.id("alert-save"), entry ? "Save alert" : "Save default", ButtonStyle.Success),
      button(input.id("alert-change"), "Change"),
      button(input.id("alert-discard"), "Discard"),
    ),
  );
}
