/**
 * Rendering for the `/roster edit` settings panel: one Components V2 message with a tab per group and one
 * button per setting, plus the modal each button opens. No reads or writes happen here.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  escapeMarkdown,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  RoleSelectMenuBuilder,
  SectionBuilder,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { ROSTER_SORT_BY, type RosterRecord } from "../services/RosterService";

export const HUB_PREFIX = "roster-hub";

export const HUB_TABS = ["general", "signups", "schedule", "roles", "display"] as const;
export type HubTab = (typeof HUB_TABS)[number];
const TAB_LABELS: Record<HubTab, string> = {
  general: "General",
  signups: "Signups",
  schedule: "Schedule",
  roles: "Roles",
  display: "Display",
};

/** Each editable row, and the tab it lives on. */
export const HUB_FIELDS = {
  name: "general",
  category: "general",
  clan: "general",
  capacity: "signups",
  townhall: "signups",
  minweight: "signups",
  maxweight: "signups",
  start: "schedule",
  end: "schedule",
  timezone: "schedule",
  displaytz: "schedule",
  visitor: "schedule",
  reqrole: "roles",
  limit: "roles",
  rosterrole: "roles",
  sort: "display",
  topweight: "display",
} as const satisfies Record<string, HubTab>;
export type HubField = keyof typeof HUB_FIELDS;

export type HubView = {
  userId: string;
  roster: RosterRecord;
  clanName: string | null;
  signupCount: number;
  /** Importing members is only offered in the home server. */
  canImport: boolean;
};

export type HubNotice = { tone: "saved" | "warning" | "error"; text: string };

const COLORS = { default: 0xf0b35a, saved: 0x23a55a, warning: 0xf0b232, error: 0xda373c };
const STATE_LABELS: Record<string, string> = { OPEN: "Open", ACTIVE: "Active", CLOSED: "Closed", ARCHIVED: "Archived" };
const SORT_CHOICES: Array<[value: string, label: string]> = [
  [ROSTER_SORT_BY.SIGNED_UP_AT, "Signed up at"],
  [ROSTER_SORT_BY.PLAYER_NAME, "Player name"],
  [ROSTER_SORT_BY.PLAYER_TAG, "Player tag"],
  [ROSTER_SORT_BY.DISCORD_USER, "Discord user"],
  [ROSTER_SORT_BY.TOWNHALL, "Town hall"],
];

export function hubCustomId(action: string, view: { userId: string; roster: { id: string } }, ...rest: string[]): string {
  return [HUB_PREFIX, action, view.userId, view.roster.id, ...rest].join(":");
}

export function isRosterEditHubCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${HUB_PREFIX}:`);
}

/** Purpose: recognise the panel payload, so shared reply decoration leaves it alone. */
export function isRosterEditHubPayload(payload: unknown): boolean {
  const components = (payload as { components?: unknown } | null | undefined)?.components;
  return Array.isArray(components) && JSON.stringify(components).includes(`"custom_id":"${HUB_PREFIX}:`);
}

export function formatWeight(value: number): string {
  return value % 1000 === 0 ? `${value / 1000}k` : value.toLocaleString("en-US");
}

/** Purpose: the `YYYY-MM-DD HH:mm` wall time the date forms accept, in the roster's storage timezone. */
export function formatWallTime(at: Date | null, timeZone: string): string {
  if (!at) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}`;
}

function timestamp(at: Date | null, none: string): string {
  return at ? `<t:${Math.floor(at.getTime() / 1000)}:f>` : none;
}

function range(min: string | null, max: string | null): string {
  return `${min ?? "No minimum"} to ${max ?? "No maximum"}`;
}

function sortLabel(sortBy: string | null): string {
  const value = sortBy ?? ROSTER_SORT_BY.SIGNED_UP_AT;
  return SORT_CHOICES.find(([key]) => key === value)?.[1] ?? value.replace(/_/g, " ");
}

const text = (content: string) => new TextDisplayBuilder().setContent(content);
const button = (label: string, customId: string, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);

function row(label: string, value: string, accessory: ButtonBuilder): SectionBuilder {
  return new SectionBuilder().addTextDisplayComponents(text(`**${label}**\n${value}`)).setButtonAccessory(accessory);
}

function header(view: HubView): string {
  const { roster } = view;
  const max = roster.maxMembers ? ` of ${roster.maxMembers}` : "";
  const parts = [
    roster.rosterType,
    roster.clanTag ? `${view.clanName ? `${escapeMarkdown(view.clanName)} ` : ""}${roster.clanTag}` : "No linked clan",
    STATE_LABELS[roster.lifecycleState] ?? roster.lifecycleState,
    `${view.signupCount}${max} signed up`,
    roster.postedChannelId && roster.postedMessageId ? `<#${roster.postedChannelId}>` : "Not posted",
  ];
  return `## ${escapeMarkdown(roster.title).slice(0, 200)}\n-# ${parts.join(" · ")}`;
}

function rows(view: HubView, tab: HubTab): SectionBuilder[] {
  const { roster } = view;
  const edit = (field: HubField) => button("Edit", hubCustomId("edit", view, field));
  const role = (roleId: string | null, none: string) => (roleId ? `<@&${roleId}>` : none);
  switch (tab) {
    case "general":
      return [
        row("Name", escapeMarkdown(roster.title).slice(0, 200), edit("name")),
        row("Category", roster.rosterType, edit("category")),
        row(
          "Linked clan",
          roster.clanTag ? `${view.clanName ? `${escapeMarkdown(view.clanName)} ` : ""}${roster.clanTag}` : "No linked clan",
          edit("clan"),
        ),
      ];
    case "signups":
      return [
        row(
          "Capacity",
          [
            roster.maxMembers ? `${roster.maxMembers} members` : "No member limit",
            roster.maxAccountsPerUser ? `${roster.maxAccountsPerUser} per user` : "No account limit",
            roster.allowMultiSignup ? "multiple allowed" : "one account only",
          ].join(" · "),
          edit("capacity"),
        ),
        row(
          "Town hall",
          range(roster.minTownhall ? `TH${roster.minTownhall}` : null, roster.maxTownhall ? `TH${roster.maxTownhall}` : null),
          edit("townhall"),
        ),
        row(
          "Minimum war weight",
          roster.minimumWeight ? `${formatWeight(roster.minimumWeight)} (inclusive)` : "No minimum",
          edit("minweight"),
        ),
        row(
          "Maximum war weight",
          roster.maximumWeight ? `${formatWeight(roster.maximumWeight)} (inclusive)` : "No maximum",
          edit("maxweight"),
        ),
      ];
    case "schedule":
      return [
        row("Start", timestamp(roster.startsAt, "No start"), edit("start")),
        row("End (signups close)", timestamp(roster.endsAt, "No end"), edit("end")),
        row("Timezone", `${roster.timezone} · times are entered in this`, edit("timezone")),
        row("Display timezone", roster.displayTimezone ?? roster.timezone, edit("displaytz")),
        row("Visitor signups open", timestamp(roster.visitorSignupOpensAt, "Not delayed"), edit("visitor")),
      ];
    case "roles": {
      const required = roster.requiredSignupRoleId;
      return [
        row("Required signup role", role(required, "No required role"), edit("reqrole")),
        row(
          required ? `Signups allowed without <@&${required}>` : "Signups allowed without the required role",
          required
            ? `${roster.noRoleSignupLimit} account(s) in total, shared by everyone without it`
            : "Applies once a required role is set",
          edit("limit"),
        ),
        row("Attached roster role", role(roster.rosterRoleId, "No roster role"), edit("rosterrole")),
      ];
    }
    case "display": {
      const list = [
        row("Sort order", sortLabel(roster.sortBy), edit("sort")),
        row(
          "Top war weight average",
          roster.topWarWeightSize ? `Top ${roster.topWarWeightSize}` : "Off",
          edit("topweight"),
        ),
      ];
      if (view.canImport && roster.clanTag) {
        list.push(
          row(
            "Clan members",
            `Add current members of ${escapeMarkdown(view.clanName ?? roster.clanTag)}`,
            button("Import…", hubCustomId("import", view)),
          ),
        );
      }
      if (roster.postedChannelId && roster.postedMessageId) {
        list.push(row("Posted roster", `<#${roster.postedChannelId}>`, button("Refresh", hubCustomId("refresh", view))));
      }
      return list;
    }
  }
}

function payload(container: ContainerBuilder) {
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [container],
    allowedMentions: { parse: [] as never[] },
  };
}

function tabRow(view: HubView, selected: HubTab) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    HUB_TABS.map((tab) =>
      button(TAB_LABELS[tab], hubCustomId("tab", view, tab), tab === selected ? ButtonStyle.Primary : ButtonStyle.Secondary),
    ),
  );
}

export function renderHub(view: HubView, tab: HubTab, notice?: HubNotice) {
  const container = new ContainerBuilder()
    .setAccentColor(COLORS[notice?.tone ?? "default"])
    .addTextDisplayComponents(text(header(view)))
    .addActionRowComponents(tabRow(view, tab));
  const lines = [notice?.text];
  const state = view.roster.lifecycleState;
  if (state === "CLOSED" || state === "ARCHIVED") {
    lines.push(`🔒 This roster is ${state.toLowerCase()}. Settings can be edited, but saving does not reopen it.`);
  }
  const banner = lines.filter(Boolean).join("\n");
  if (banner) container.addTextDisplayComponents(text(banner));
  container.addSeparatorComponents(new SeparatorBuilder()).addSectionComponents(rows(view, tab));
  if (tab === "general") {
    container.addTextDisplayComponents(
      text(
        `**Status:** ${STATE_LABELS[state] ?? state} · ${view.signupCount} signed up\n-# Open or close it from the posted roster’s Settings menu.`,
      ),
    );
  }
  return payload(container);
}

export function renderImportConfirmation(view: HubView) {
  return payload(
    new ContainerBuilder()
      .setAccentColor(COLORS.warning)
      .addTextDisplayComponents(
        text(header(view)),
        text(
          `### Import current clan members?\nAdds linked accounts from **${escapeMarkdown(view.clanName ?? view.roster.clanTag ?? "the clan")}** to the roster’s first group. Accounts already signed up or not eligible are skipped. No signups are removed or moved.`,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          button("Import members", hubCustomId("importok", view), ButtonStyle.Success),
          button("Cancel", hubCustomId("tab", view, "display")),
        ),
      ),
  );
}

/** Purpose: the panel when it can no longer be used. */
export function renderClosedHub(message: string) {
  return payload(new ContainerBuilder().setAccentColor(COLORS.error).addTextDisplayComponents(text(message)));
}

type TextInput = { id: string; label: string; value: string; hint: string };

function textLabel(input: TextInput): LabelBuilder {
  const field = new TextInputBuilder()
    .setCustomId(input.id)
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(100);
  if (input.value) field.setValue(input.value);
  return new LabelBuilder()
    .setLabel(input.label)
    .setDescription(input.hint.slice(0, 100))
    .setTextInputComponent(field);
}

function selectLabel(
  label: string,
  hint: string,
  options: Array<[value: string, label: string]>,
  current: string | null,
): LabelBuilder {
  return new LabelBuilder()
    .setLabel(label)
    .setDescription(hint.slice(0, 100))
    .setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId("value").addOptions(
        options.map(([value, optionLabel]) => ({
          value,
          label: optionLabel.slice(0, 100),
          default: value === current,
        })),
      ),
    );
}

function roleLabel(label: string, hint: string, current: string | null): LabelBuilder {
  const select = new RoleSelectMenuBuilder().setCustomId("value").setRequired(false).setMinValues(0).setMaxValues(1);
  if (current) select.setDefaultRoles(current);
  return new LabelBuilder().setLabel(label).setDescription(hint.slice(0, 100)).setRoleSelectMenuComponent(select);
}

/** Purpose: the modal for one row, prefilled with what is saved now. Submitting it applies the change. */
export function buildHubModal(
  customId: string,
  field: HubField,
  roster: RosterRecord,
  choices: { clans: Array<{ value: string; name: string }>; categories: string[] },
): ModalBuilder {
  const number = (value: number | null) => (value === null ? "" : String(value));
  const input = (id: string, label: string, value: string, hint: string) => textLabel({ id, label, value, hint });
  const date = (label: string, at: Date | null, hint: string) =>
    input("value", label, formatWallTime(at, roster.timezone), `YYYY-MM-DD HH:mm in ${roster.timezone}. ${hint}`);
  const forms: Record<HubField, () => [title: string, labels: LabelBuilder[]]> = {
    name: () => ["Roster name", [input("value", "Name", roster.title.slice(0, 100), "Submitting applies it.")]],
    category: () => [
      "Category",
      [selectLabel("Category", "Submitting applies it.", choices.categories.map((c) => [c, c]), roster.rosterType)],
    ],
    clan: () => [
      "Linked clan",
      [
        // A select holds 25 options; longer lists are entered as a tag instead.
        choices.clans.length > 0 && choices.clans.length <= 25
          ? selectLabel("Clan", "Submitting applies it.", choices.clans.map((c) => [c.value, c.name]), roster.clanTag)
          : input("value", "Clan tag", roster.clanTag ?? "", "Submitting applies it."),
      ],
    ],
    capacity: () => [
      "Capacity",
      [
        input("maxMembers", "Max members", number(roster.maxMembers), "Leave empty for no limit."),
        input("maxAccounts", "Max accounts per user", number(roster.maxAccountsPerUser), "Leave empty for no limit."),
        selectLabel(
          "Multiple accounts",
          "Whether one user may sign up more than one account.",
          [
            ["yes", "Allowed"],
            ["no", "One account only"],
          ],
          roster.allowMultiSignup ? "yes" : "no",
        ),
      ],
    ],
    townhall: () => [
      "Town hall",
      [
        input("min", "Minimum town hall", number(roster.minTownhall), "Leave empty for No minimum."),
        input("max", "Maximum town hall", number(roster.maxTownhall), "Leave empty for No maximum."),
      ],
    ],
    minweight: () => [
      "Minimum war weight",
      [input("value", "Minimum war weight (inclusive)", number(roster.minimumWeight), "Like 135000 or 135k. Empty for No minimum.")],
    ],
    maxweight: () => [
      "Maximum war weight",
      [input("value", "Maximum war weight (inclusive)", number(roster.maximumWeight), "Like 175000 or 175k. Empty for No maximum.")],
    ],
    start: () => ["Start", [date("Start", roster.startsAt, "Empty for none.")]],
    end: () => ["End (signups close)", [date("End", roster.endsAt, "Empty for none.")]],
    timezone: () => [
      "Timezone",
      [input("value", "Timezone", roster.timezone, "Like America/New_York. Also sets the display timezone.")],
    ],
    displaytz: () => [
      "Display timezone",
      [input("value", "Display timezone", roster.displayTimezone ?? "", "Empty to follow the roster timezone.")],
    ],
    visitor: () => ["Visitor signups", [date("Opening time", roster.visitorSignupOpensAt, "Empty to clear.")]],
    reqrole: () => [
      "Required signup role",
      [roleLabel("Role", "Empty for none. A new role resets the no-role limit to 0.", roster.requiredSignupRoleId)],
    ],
    limit: () => [
      "No-role signup limit",
      [input("value", "Accounts without the role", String(roster.noRoleSignupLimit), "Total for the roster. 0 means role holders only.")],
    ],
    rosterrole: () => [
      "Attached roster role",
      [roleLabel("Roster role", "Empty for none. Members keep a detached role.", roster.rosterRoleId)],
    ],
    sort: () => {
      const current = roster.sortBy ?? ROSTER_SORT_BY.SIGNED_UP_AT;
      const options = SORT_CHOICES.some(([value]) => value === current)
        ? SORT_CHOICES
        : [...SORT_CHOICES, [current, sortLabel(current)] as [string, string]];
      return ["Sort order", [selectLabel("Sort signups by", "Submitting applies it.", options, current)]];
    },
    topweight: () => [
      "Top war weight average",
      [
        selectLabel(
          "Show average for",
          "Uses each configured member's current recorded defensive war weight.",
          [["off", "Off"], ["15", "Top 15"], ["30", "Top 30"]],
          roster.topWarWeightSize ? String(roster.topWarWeightSize) : "off",
        ),
      ],
    ],
  };
  const [title, labels] = forms[field]();
  return new ModalBuilder().setCustomId(customId).setTitle(title).addLabelComponents(...labels);
}
