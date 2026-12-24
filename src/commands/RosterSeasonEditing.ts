/**
 * The season settings, preset and one-clan rules screens of `/roster season`. They render a service view and
 * turn what was entered into a service change; CwlSeasonService validates and saves it.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  escapeMarkdown,
  ModalBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { ROSTER_DISPLAY_COLUMN_ORDER, ROSTER_SORT_BY } from "../services/RosterService";
import {
  BLANK_PRESET,
  LEAGUE_KEY_LABELS,
  presetKey,
  presetLabel,
  SEASON_CLAN_TYPES,
  SEASON_LEAGUE_KEYS,
  SEED_TARGETS,
  type RosterPreset,
  type SeasonClanType,
  type SeasonLeagueKey,
} from "../services/CwlSeasonPlan";
import { formatVisitorLead, type RulesInput } from "../services/CwlSeasonEdits";
import {
  CwlSeasonError,
  type SeasonDraftChange,
  type SeasonDraftView,
  type SeasonRulesScope,
} from "../services/CwlSeasonService";
import { buttonRow, customId, describeRules, pageButton, weight } from "./RosterSeasonControls";

export type FormName = "dates" | "timezone" | "thresholds" | "minimums" | "limits" | "weights";

type Row = ActionRowBuilder<
  ButtonBuilder | StringSelectMenuBuilder | RoleSelectMenuBuilder | ChannelSelectMenuBuilder
>;

/** Preset slots as they travel in custom ids and menu values, such as `M1.LAZY`. */
const PRESET_VALUES = SEASON_LEAGUE_KEYS.flatMap((league) =>
  SEASON_CLAN_TYPES.map((clanType) => `${league}.${clanType}`),
);

/** Purpose: a clan tag names one clan's override; anything else names a preset. */
export function readScope(value: string): SeasonRulesScope {
  if (value.startsWith("#")) return { kind: "clan", clanTag: value };
  const [league, clanType] = value.split(".");
  return { kind: "preset", league: league as SeasonLeagueKey, clanType: clanType as SeasonClanType };
}

/** Purpose: what one scope's screens edit, with the clan when it names one. */
function rulesFor(view: SeasonDraftView, value: string) {
  const scope = readScope(value);
  if (scope.kind === "preset") {
    const key = presetKey(scope.league, scope.clanType);
    const rules: RosterPreset = { ...BLANK_PRESET, ...view.presets[key] };
    return { rules, clan: null, title: `${presetLabel(key)} preset` };
  }
  const clan = view.clans.find((entry) => entry.tag === scope.clanTag);
  if (!clan) throw new CwlSeasonError("That clan is no longer in this draft.");
  return { rules: clan.rules, clan, title: clan.name ?? clan.tag };
}

function panel(view: SeasonDraftView, title: string, description: string, components: Row[]) {
  return {
    embeds: [
      new EmbedBuilder()
        .setTitle(`CWL season ${view.season} · ${title}`)
        .setDescription(description.slice(0, 4096))
        .setFooter({ text: "Nothing is published" }),
    ],
    components,
    allowedMentions: { parse: [] },
  };
}

function backToClans(view: SeasonDraftView, clanTag?: string): ButtonBuilder {
  return pageButton("Back to clans", customId("list", view.draftId, 0, ...(clanTag ? [clanTag] : [])));
}

/** Purpose: dates, timezone, channel and seed thresholds. */
export function renderSettings(view: SeasonDraftView) {
  const settings = view.settings;
  const lead = settings.visitorSignupLeadMinutes;
  const lines = [
    `**Signups open:** day ${settings.publishDay} at ${settings.openTime} of the month before`,
    `**Signups close:** day ${settings.closeDay} at ${settings.closeTime} of the CWL month`,
    `**Visitors:** ${lead ? `${Math.round(lead / 6) / 10}h before close` : "no delayed opening"}`,
    `**Timezone:** ${settings.timezone}`,
    `**Signup channel:** ${settings.channelId ? `<#${settings.channelId}>` : "the channel you publish from"}`,
    "",
    `**Seed thresholds** (${settings.accountsPerSeed} accounts per seed; not signup limits)`,
    ...SEED_TARGETS.map((target) => {
      const threshold = settings.seedThresholds[target];
      return `${LEAGUE_KEY_LABELS[target]}: ${weight(threshold.weight)}+ (${threshold.status})`;
    }),
    "",
    "**New seed signup minimums** (preset weights never apply to new seeds)",
    ...SEED_TARGETS.map((target) => {
      const minimum = settings.seedSignupMinimums[target];
      return `${LEAGUE_KEY_LABELS[target]}: ${minimum === null ? "none" : `${weight(minimum)}+`}`;
    }),
    "",
    "These carry to next month.",
  ];
  return panel(view, "settings", lines.join("\n"), [
    buttonRow(
      pageButton("Dates & times", customId("form", view.draftId, "dates")),
      pageButton("Timezone", customId("form", view.draftId, "timezone")),
      pageButton("Seed thresholds", customId("form", view.draftId, "thresholds")),
      pageButton("Seed signup minimums", customId("form", view.draftId, "minimums")),
    ),
    new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
      new ChannelSelectMenuBuilder()
        .setCustomId(customId("channel", view.draftId))
        .setPlaceholder("Signup channel")
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
    ),
    buttonRow(
      pageButton("Use publishing channel", customId("nochannel", view.draftId), !settings.channelId),
      backToClans(view),
    ),
  ]);
}

/** Purpose: pick which league and type preset to edit. */
export function renderPresetList(view: SeasonDraftView) {
  const lines = PRESET_VALUES.flatMap((value) => {
    const rules = view.presets[value.replace(".", ":")];
    return rules ? [`**${presetLabel(value.replace(".", ":"))}:** ${describeRules(rules)}`] : [];
  });
  return panel(view, "presets", lines.join("\n") || "No presets are saved yet.", [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(customId("preset", view.draftId))
        .setPlaceholder("Edit a preset")
        .addOptions(PRESET_VALUES.map((value) => ({ label: presetLabel(value.replace(".", ":")), value }))),
    ),
    buttonRow(backToClans(view)),
  ]);
}

function rulesText(view: SeasonDraftView, value: string): string {
  const { rules, clan } = rulesFor(view, value);
  const lines = [describeRules(rules)];
  if (rules.timezone) lines.push(`Timezone ${rules.timezone}`);
  if (rules.visitorSignupLeadMinutes === 0) lines.push("No delayed visitor opening");
  if (clan) {
    const borrowed = clan.overrides?.presetKey;
    lines.push(
      "",
      `Uses the ${borrowed ? presetLabel(borrowed) : "own league"} preset.`,
      "Changes here apply to this month only, except roles, which stay with the clan.",
    );
  } else {
    lines.push("", "Blank means no limit. Clans keep their own roles over these.");
  }
  return lines.join("\n");
}

/** Purpose: the numbers, switches and preset choice of one preset or clan. */
export function renderRules(view: SeasonDraftView, value: string) {
  const { rules, clan, title } = rulesFor(view, value);
  const toggle = (label: string, field: "allowMultiSignup" | "importMembers") =>
    pageButton(
      `${label}: ${rules[field] ? "yes" : "no"}`,
      customId("toggle", view.draftId, value, field, rules[field] ? "0" : "1"),
    );
  const rows: Row[] = [
    buttonRow(
      pageButton("Limits", customId("form", view.draftId, "limits", value)),
      pageButton("Weights & timing", customId("form", view.draftId, "weights", value)),
      toggle("Several accounts", "allowMultiSignup"),
      toggle("Import members", "importMembers"),
      pageButton("Roles & display", customId("display", view.draftId, value), false, ButtonStyle.Primary),
    ),
  ];
  if (clan) {
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(customId("source", view.draftId, value))
          .setPlaceholder("Use another preset")
          .addOptions([
            { label: "Its own league preset", value: "own" },
            ...PRESET_VALUES.map((entry) => ({ label: presetLabel(entry.replace(".", ":")), value: entry })),
          ]),
      ),
      buttonRow(
        pageButton(
          "Use preset values",
          customId("reset", view.draftId, value),
          !clan.overrides && Object.keys(clan.clanRoles ?? {}).length === 0,
        ),
        backToClans(view, clan.tag),
      ),
    );
  } else {
    rows.push(buttonRow(pageButton("Back", customId("presets", view.draftId))));
  }
  return panel(view, escapeMarkdown(title), rulesText(view, value), rows);
}

const DEFAULT_CHOICE = "default";

function words(key: string): string {
  return key.replace(/_/g, " ");
}

/** Purpose: roles, sort order and columns of one preset or clan. */
export function renderDisplayRules(view: SeasonDraftView, value: string) {
  const { rules, title } = rulesFor(view, value);
  const id = (field: string) => customId("rule", view.draftId, value, field);
  const role = (field: string, placeholder: string) =>
    new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
      new RoleSelectMenuBuilder().setCustomId(id(field)).setPlaceholder(placeholder),
    );
  const sort = new StringSelectMenuBuilder()
    .setCustomId(id("sortBy"))
    .setPlaceholder("Sort signups by")
    .addOptions(
      Object.values(ROSTER_SORT_BY).map((key) => ({
        label: words(key),
        value: key,
        default: (rules.sortBy ?? ROSTER_SORT_BY.SIGNED_UP_AT) === key,
      })),
    );
  const columns = new StringSelectMenuBuilder()
    .setCustomId(id("displayColumns"))
    .setPlaceholder("Columns")
    .setMinValues(1)
    .setMaxValues(ROSTER_DISPLAY_COLUMN_ORDER.length)
    .addOptions([
      { label: "Server default columns", value: DEFAULT_CHOICE, default: !rules.displayColumns },
      ...ROSTER_DISPLAY_COLUMN_ORDER.map((key) => ({
        label: words(key),
        value: key,
        default: rules.displayColumns?.includes(key) ?? false,
      })),
    ]);
  return panel(view, `${escapeMarkdown(title)} · roles and display`, rulesText(view, value), [
    role("requiredSignupRoleId", "Role required to sign up"),
    role("rosterRoleId", "Roster role"),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(sort),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(columns),
    buttonRow(
      pageButton("Back", customId("rules", view.draftId, value)),
      pageButton(
        "No signup role",
        customId("rule", view.draftId, value, "requiredSignupRoleId"),
        !rules.requiredSignupRoleId,
      ),
      pageButton("No roster role", customId("rule", view.draftId, value, "rosterRoleId"), !rules.rosterRoleId),
    ),
  ]);
}

/** Purpose: the rule one menu or clear button sets; a button sends no values and so clears a role. */
export function pickedRule(field: string, values: string[]): RulesInput {
  if (field === "displayColumns") {
    const columns = values.filter((entry) => entry !== DEFAULT_CHOICE);
    // Picking the default alone, or nothing else, returns to the server's columns.
    return { displayColumns: columns.length > 0 ? columns : null };
  }
  if (field === "sortBy") {
    return { sortBy: values[0] === ROSTER_SORT_BY.SIGNED_UP_AT ? null : (values[0] ?? null) };
  }
  return { [field]: values[0] ?? null };
}

/** The settings and rule fields each form asks for; Discord allows five inputs. */
const FORM_FIELDS: Record<FormName, Array<[id: string, label: string]>> = {
  dates: [
    ["publishDay", "Signups open: day of the month before"],
    ["openTime", "Signups open: time (HH:MM)"],
    ["closeDay", "Signups close: day of the CWL month"],
    ["closeTime", "Signups close: time (HH:MM)"],
    ["visitorHours", "Visitor hours, or 90m (blank=off)"],
  ],
  timezone: [["timezone", "Timezone, for example America/New_York"]],
  thresholds: SEED_TARGETS.map((target) => [target, `${LEAGUE_KEY_LABELS[target]} seed weight`]),
  minimums: SEED_TARGETS.map((target) => [target, `${LEAGUE_KEY_LABELS[target]} seed signup min (blank=none)`]),
  limits: [
    ["maxMembers", "Max members (blank = no limit)"],
    ["maxAccountsPerUser", "Max accounts per user (blank = no limit)"],
    ["minTownhall", "Min town hall (blank = no limit)"],
    ["maxTownhall", "Max town hall (blank = no limit)"],
    ["noRoleSignupLimit", "Signups allowed without required role"],
  ],
  weights: [
    ["minimumWeight", "Min signup weight (blank = no limit)"],
    ["maximumWeight", "Max signup weight (blank = no limit)"],
    ["visitorHours", "Visitor hours/90m (blank=season, 0=off)"],
    ["timezone", "Timezone (blank = season's)"],
  ],
};

/** Purpose: a form prefilled with what is saved now. */
export function buildForm(view: SeasonDraftView, form: FormName, scope?: string): ModalBuilder {
  const settings = view.settings;
  const rules = scope ? rulesFor(view, scope).rules : null;
  const lead = rules ? rules.visitorSignupLeadMinutes : settings.visitorSignupLeadMinutes;
  const current = (field: string): string => {
    if (field === "visitorHours") return lead === null ? "" : formatVisitorLead(lead);
    if (form === "minimums") return String(settings.seedSignupMinimums[field as "CH1"] ?? "");
    if (form === "thresholds") return String(settings.seedThresholds[field as "CH1"].weight);
    const source = (rules ?? settings) as unknown as Record<string, unknown>;
    return String(source[field] ?? "");
  };
  return new ModalBuilder()
    .setCustomId(customId("formm", view.draftId, form, ...(scope ? [scope] : [])))
    .setTitle(scope ? "Roster rules" : "Season settings")
    .addComponents(
      FORM_FIELDS[form].map(([id, label]) => {
        const input = new TextInputBuilder()
          .setCustomId(id)
          .setLabel(label)
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setMaxLength(64);
        const value = current(id);
        if (value) input.setValue(value);
        return new ActionRowBuilder<TextInputBuilder>().addComponents(input);
      }),
    );
}

/** Purpose: the change one submitted form asks for. */
export function readForm(form: FormName, scope: string | undefined, read: (id: string) => string): SeasonDraftChange {
  const values = Object.fromEntries(FORM_FIELDS[form].map(([id]) => [id, read(id)]));
  if (scope) return { kind: "setRules", scope: readScope(scope), rules: values };
  if (form === "thresholds") return { kind: "setSettings", values: { thresholds: values } };
  if (form === "minimums") return { kind: "setSettings", values: { seedMinimums: values } };
  return { kind: "setSettings", values };
}
