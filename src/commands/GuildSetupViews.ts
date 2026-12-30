/**
 * Purpose: draw each setup and hub screen as one private Components V2 container. Presentation only; state and
 * writes stay with `GuildSetup` and the services it calls.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  RoleSelectMenuBuilder,
  SectionBuilder,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import type { ClanProfile } from "../services/GuildSetupClanLookupService";
import type { SetupCheck } from "../services/GuildSetupPermissionService";
import { HELD_CLAN_MESSAGE } from "../services/GuildClanHold";
import { GUILD_CLAN_LIMIT, type GuildClanType } from "../services/GuildClanService";
import {
  CLAN_FEATURES,
  GUILD_FEATURES,
  type GuildFeature,
  type GuildSetupState,
} from "../services/GuildSetupService";

/** Builds the custom id of one control on the screen being drawn. */
export type ControlId = (action: string) => string;

export const CLAN_TYPE_LABELS: Record<GuildClanType, string> = { COMPETITIVE: "War clan", FWA: "Farm war clan (FWA)" };

const MORE_COMMANDS = "**More commands**\nThe rest of Dusk's commands, such as `/clan`, are in your command list now. `/help` shows them all.";

/** `rosters` in every view is whether this server has `/roster`; without it, rosters are never mentioned. */
const featureText = (rosters: boolean): Record<GuildFeature, { label: string; description: string }> => ({
  reports: { label: "War and activity reports", description: "Missed attacks, donations and active days" },
  cwl: rosters
    ? { label: "CWL results and rosters", description: "Daily attacks, plus sign-up rosters" }
    : { label: "CWL results", description: "Daily attacks" },
  raids: { label: "Raid weekend reports", description: "Attacks used and capital gold per member" },
  ann: { label: "Announcements", description: "Event times shown in each member's time zone" },
  points: { label: "FWA points check", description: "Balance for your FWA clans and opponents" },
});

const reportsAnd = (rosters: boolean) => (rosters ? "Reports and rosters" : "Reports");
const leaderPowers = (rosters: boolean) => (rosters ? "see clan reports and manage rosters" : "see clan reports");
/** What a waiting server can use. `/announce` is left out when announcements are switched off. */
const worksToday = (announce: boolean) =>
  `**Works today:** \`/todo\`, \`/remindme\`, \`/accounts\`${announce ? ", `/announce`" : ""}`;

const BRAND = 0xffb457;
const GOOD = 0x3ba55d;
const BAD = 0xed4245;
const QUIET = 0x4e5058;

/** Names from the game and from Discord are shown as plain text: no markdown, links or mentions. */
export function plain(value: string, max = 100): string {
  return value.replace(/[`*_~|<>[\]\\#]/g, "").replaceAll("@", "@\u200b").replace(/\s+/g, " ").trim().slice(0, max);
}

const text = (content: string) => new TextDisplayBuilder().setContent(content.slice(0, 3000));

type ButtonSpec = [action: string, label: string, style?: ButtonStyle, disabled?: boolean];

const button = (id: ControlId, [action, label, style = ButtonStyle.Secondary, disabled = false]: ButtonSpec) =>
  new ButtonBuilder().setCustomId(id(action)).setLabel(label.slice(0, 80)).setStyle(style).setDisabled(disabled);

const buttons = (id: ControlId, ...specs: ButtonSpec[]) =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(specs.map((spec) => button(id, spec)));

function container(accent: number, notice?: string | null): ContainerBuilder {
  const box = new ContainerBuilder().setAccentColor(accent);
  if (notice) box.addTextDisplayComponents(text(`⚠️ ${notice}`));
  return box;
}

function selectRow(
  select: StringSelectMenuBuilder | RoleSelectMenuBuilder | ChannelSelectMenuBuilder,
): ActionRowBuilder<any> {
  return new ActionRowBuilder<any>().addComponents(select);
}

function stringSelect(
  id: ControlId,
  action: string,
  placeholder: string,
  options: Array<{ label: string; value: string; description?: string; default?: boolean }>,
  multi = false,
) {
  const select = new StringSelectMenuBuilder()
    .setCustomId(id(action))
    .setPlaceholder(placeholder.slice(0, 100))
    .addOptions(
      options.map((option) => ({
        ...option,
        label: option.label.slice(0, 100),
        ...(option.description ? { description: option.description.slice(0, 100) } : {}),
      })),
    );
  if (multi) select.setMinValues(0).setMaxValues(options.length);
  return selectRow(select);
}

/** A block of text with a clan badge beside it, or without one when none is known. */
function addClanBlock(box: ContainerBuilder, content: string, badgeUrl: string | null | undefined): void {
  if (!badgeUrl) {
    box.addTextDisplayComponents(text(content));
    return;
  }
  box.addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(text(content))
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(badgeUrl)),
  );
}

const STEPS = ["Clans", "Features", "Channels", "Review"] as const;
const progress = (step: (typeof STEPS)[number]) =>
  `-# ${STEPS.map((name) => (name === step ? `● **${name}**` : STEPS.indexOf(name) < STEPS.indexOf(step) ? `✓ ${name}` : `○ ${name}`)).join("  ")}`;

const clanCount = (count: number) => `${count} ${count === 1 ? "clan" : "clans"}`;

export function errorView(message: string, title = "Dusk setup"): ContainerBuilder {
  return container(QUIET).addTextDisplayComponents(text(`## ${title}\n${message}`));
}

export function startView(
  id: ControlId,
  input: { guildName: string; economy: boolean; rosters: boolean; notice?: string | null },
) {
  const box = container(BRAND, input.notice).addTextDisplayComponents(
    text(`# Set up Dusk for ${plain(input.guildName)}\nAll you need is a clan tag.`),
    text(`⚔️ See who missed war attacks\n🏆 Track CWL${input.rosters ? " and collect roster sign-ups" : ""}\n🏰 Follow raid weekends`),
    text("-# Every choice is saved as you go. You can stop and come back with `/dusk setup`."),
  );
  box.addActionRowComponents(
    buttons(id, ["add-clans", "Add your clans", ButtonStyle.Primary], ["no-clan", "Continue without a clan"]),
  );
  if (input.economy) box.addActionRowComponents(buttons(id, ["economy", "Current Duskits settings"]));
  return box;
}

export function noClanView(id: ControlId, input: { rosters: boolean; announce: boolean; notice?: string | null }) {
  return container(BRAND, input.notice)
    .addTextDisplayComponents(
      text(`## No clan yet\nMembers can still use \`/todo\`, \`/remindme\` and \`/accounts\` for their own accounts${input.announce ? ", and you can post event times with `/announce`" : ""}.`),
      text(`${reportsAnd(input.rosters)} need at least one clan.`),
    )
    .addActionRowComponents(
      buttons(id, ["add-clans", "Add your clans", ButtonStyle.Primary], ["finish-noclan", "Finish without a clan"]),
    );
}

export type PendingClan = ClanProfile & { type: GuildClanType | null };

export function previewView(
  id: ControlId,
  input: { pending: PendingClan[]; notFound: string[]; onboarding: boolean; notice?: string | null },
) {
  const many = input.pending.length > 1;
  const box = container(BRAND, null).addTextDisplayComponents(
    text(
      `${input.onboarding ? `${progress("Clans")}\n` : ""}## ${many ? "What type is each clan?\nPick one under each clan." : "What type of clan is this?\nPick one."} It decides which features Dusk offers.`,
    ),
  );
  input.pending.forEach((clan, index) => {
    const facts = [
      `\`${clan.tag}\`${clan.level === null ? "" : `, level ${clan.level}`}`,
      [clan.members === null ? null : `${clan.members} members`, clan.league && plain(clan.league)].filter(Boolean).join(", "),
      clan.warLogPublic === false ? "⚠️ War log is private" : clan.warLogPublic ? "War log is public" : "",
    ].filter(Boolean);
    addClanBlock(box, `### ${plain(clan.name)}\n${facts.join("\n")}`, clan.badgeUrl);
    box.addActionRowComponents(
      buttons(
        id,
        ...(["COMPETITIVE", "FWA"] as const).map((type): ButtonSpec => [
          `type:${type}:${index}`,
          `${clan.type === type ? "✓ " : ""}${CLAN_TYPE_LABELS[type]}`,
          clan.type === type ? ButtonStyle.Primary : ButtonStyle.Secondary,
        ]),
      ),
    );
  });
  const notes = [
    input.notice ? `⚠️ ${input.notice}` : null,
    input.notFound.length ? `⚠️ Not found: ${input.notFound.map((tag) => `\`${tag}\``).join(" ")}` : null,
    input.pending.some((clan) => clan.warLogPublic === false)
      ? "-# With a private war log, Dusk sees no wars. In the game, open the clan settings and make the war log public."
      : null,
  ].filter(Boolean);
  if (notes.length) box.addTextDisplayComponents(text(notes.join("\n")));
  return box.addActionRowComponents(
    buttons(
      id,
      ["add", many ? `Add ${input.pending.length} clans` : "Add clan", ButtonStyle.Success, input.pending.some((clan) => !clan.type)],
      ["add-clans", "Change tags"],
      ["cancel", "Cancel"],
    ),
  );
}

export function notFoundView(id: ControlId, input: { missing: string[]; listed: string[] }) {
  const codes = (tags: string[]) => tags.map((tag) => `\`${tag}\``).join(" ");
  return container(BAD)
    .addTextDisplayComponents(
      text(
        input.listed.length && !input.missing.length
          ? `## Already added\n${codes(input.listed)} is on this server's list.`
          : `## No clan found\nThe game has no clan with ${codes(input.missing)}. Copy the tag from the clan page in the game and try again.`,
      ),
    )
    .addActionRowComponents(buttons(id, ["add-clans", "Try again", ButtonStyle.Primary], ["cancel", "Back"]));
}

export function apiDownView(id: ControlId) {
  return container(BRAND)
    .addTextDisplayComponents(
      text("## Clash of Clans isn't answering\nThis usually means a game maintenance break. Your tags are kept while this panel is open (up to 15 minutes); after that you'll need to type them again."),
    )
    .addActionRowComponents(buttons(id, ["retry", "Try again", ButtonStyle.Primary], ["later", "Finish later"]));
}

export function capacityView(id: ControlId, input: { guildName: string; rosters: boolean; announce: boolean }) {
  return container(BRAND)
    .addTextDisplayComponents(
      text(`## Clan tracking is full right now\nDusk limits how many clans it follows, so that results stay on time. ${plain(input.guildName)} is on the waiting list, and your setup is saved.`),
      text(`${worksToday(input.announce)}\n**Starts when a place opens:** ${reportsAnd(input.rosters).toLowerCase()}`),
      text(MORE_COMMANDS),
    )
    .addActionRowComponents(buttons(id, ["hub", "Open settings", ButtonStyle.Primary]));
}

/** `held`: Dusk does no work for this clan here (`GuildClanHold`). */
export type ListedClan = GuildSetupState["clans"][number] & { profile: ClanProfile | null; held: boolean };

/** A held clan shows only the neutral message; otherwise a private war log is worth fixing. */
const clanWarning = (clan: ListedClan) =>
  clan.held ? `\n⚠️ ${HELD_CLAN_MESSAGE}` : clan.profile?.warLogPublic === false ? "\n⚠️ War log is private" : "";

export function clansView(id: ControlId, input: { clans: ListedClan[]; onboarding: boolean; notice?: string | null }) {
  const { clans } = input;
  const box = container(BRAND, input.notice).addTextDisplayComponents(
    text(input.onboarding ? `${progress("Clans")}\n## Your clans` : "## Clans"),
  );
  for (const clan of clans) {
    const members = clan.profile?.members;
    addClanBlock(
      box,
      `**${plain(clan.profile?.name ?? clan.name ?? "Unnamed clan")}** \`${clan.clanTag}\`\n${CLAN_TYPE_LABELS[clan.type]}${members == null ? "" : `, ${members} members`}${clanWarning(clan)}`,
      clan.profile?.badgeUrl,
    );
  }
  if (!clans.length) box.addTextDisplayComponents(text("No clans yet."));
  else {
    box.addActionRowComponents(
      stringSelect(
        id,
        "pick",
        "Change a clan: type, features or remove",
        clans.slice(0, 25).map((clan) => ({
          label: plain(clan.name ?? clan.clanTag) || clan.clanTag,
          value: clan.clanTag,
          description: CLAN_TYPE_LABELS[clan.type],
        })),
      ),
    );
  }
  box.addTextDisplayComponents(
    text(`-# ${clans.length} of ${GUILD_CLAN_LIMIT} clans. Only this server can see or change this list.`),
  );
  const add: ButtonSpec = ["add-clans", "Add clans", ButtonStyle.Secondary, clans.length >= GUILD_CLAN_LIMIT];
  return box.addActionRowComponents(
    input.onboarding
      ? buttons(id, ["continue", "Continue", ButtonStyle.Primary, !clans.length], add, ["later", "Finish later"])
      : buttons(id, add, ["hub", "Back to settings"]),
  );
}

export function clanView(
  id: ControlId,
  input: { clan: ListedClan; serverFeatures: GuildFeature[]; rosters: boolean; notice?: string | null },
) {
  const { clan } = input;
  const box = container(BRAND, input.notice);
  const members = clan.profile?.members;
  addClanBlock(
    box,
    `## ${plain(clan.profile?.name ?? clan.name ?? "Unnamed clan")}\n\`${clan.clanTag}\`${members == null ? "" : `, ${members} members`}${clan.held ? `\n⚠️ ${HELD_CLAN_MESSAGE}` : ""}`,
    clan.profile?.badgeUrl,
  );
  box.addTextDisplayComponents(text("**Type**")).addActionRowComponents(
    stringSelect(
      id,
      "clan-type",
      "Clan type",
      (["COMPETITIVE", "FWA"] as const).map((type) => ({ label: CLAN_TYPE_LABELS[type], value: type, default: clan.type === type })),
    ),
  );
  const offered = offeredClanFeatures(input.serverFeatures, clan.type);
  if (offered.length) {
    box.addTextDisplayComponents(text("**Features for this clan**")).addActionRowComponents(
      stringSelect(
        id,
        "clan-features",
        "All off for this clan",
        offered.map((feature) => ({
          label: featureText(input.rosters)[feature].label,
          value: feature,
          default: clan.features.includes(feature),
        })),
        true,
      ),
    );
  }
  return box.addActionRowComponents(
    buttons(id, ["back-clans", "Back to clans"], ["remove", "Remove clan", ButtonStyle.Danger]),
  );
}

/** The switches one clan can be offered: what the server has on, and the FWA check only for an FWA clan. */
export function offeredClanFeatures(serverFeatures: GuildFeature[], type: GuildClanType): GuildFeature[] {
  return serverFeatures.filter((feature) => CLAN_FEATURES.includes(feature) && (feature !== "points" || type === "FWA"));
}

export function removeClanView(id: ControlId, input: { name: string }) {
  return container(BAD)
    .addTextDisplayComponents(
      text(`## Remove ${plain(input.name)}?\nDusk stops tracking it for this server. Duskits that members already earned stay with them.`),
    )
    .addActionRowComponents(buttons(id, ["remove-yes", "Remove clan", ButtonStyle.Danger], ["remove-no", "Keep clan"]));
}

/** The features this server can be offered: the FWA check needs an FWA clan. */
export function offeredFeatures(state: GuildSetupState): GuildFeature[] {
  return GUILD_FEATURES.filter((feature) => feature !== "points" || state.clans.some((clan) => clan.type === "FWA"));
}

export function featuresView(
  id: ControlId,
  input: { state: GuildSetupState; onboarding: boolean; rosters: boolean; notice?: string | null },
) {
  const { state } = input;
  const features = featureText(input.rosters);
  const fwa = state.clans.some((clan) => clan.type === "FWA");
  const box = container(BRAND, input.notice).addTextDisplayComponents(
    text(input.onboarding ? `${progress("Features")}\n## What should Dusk do here?\nThe usual choices are already on.` : "## Features"),
    text(state.features.map((feature) => `✅ ${features[feature].label}`).join("\n") || "Nothing is on."),
  );
  box.addActionRowComponents(
    stringSelect(
      id,
      "features",
      "Choose features",
      offeredFeatures(state).map((feature) => ({
        ...features[feature],
        value: feature,
        default: state.features.includes(feature),
      })),
      true,
    ),
  );
  box.addTextDisplayComponents(
    text(
      `-# Members always have \`/todo\`, \`/remindme\`, \`/accounts\` and \`/link\`. Clan Games progress is in \`/todo\`.${fwa ? " Missed war attacks cover war clans. Farm war clans get activity, CWL and raids. The FWA check is private to administrators." : ""}`,
    ),
  );
  return box.addActionRowComponents(
    input.onboarding
      ? buttons(id, ["continue", "Continue", ButtonStyle.Primary], ["back-clans", "Back"], ["later", "Finish later"])
      : buttons(id, ["hub", "Back to settings", ButtonStyle.Primary]),
  );
}

/** The leader role only matters for clan reports and rosters. */
export const usesLeaderRole = (state: GuildSetupState) =>
  state.clans.length > 0 && state.features.some((feature) => feature === "reports" || feature === "cwl");

export function channelsView(
  id: ControlId,
  input: { state: GuildSetupState; onboarding: boolean; rosters: boolean; notice?: string | null },
) {
  const { state } = input;
  const box = container(BRAND, input.notice).addTextDisplayComponents(
    text(input.onboarding ? `${progress("Channels")}\n## Who can help run it?` : "## Channels and roles"),
  );
  if (usesLeaderRole(state) || state.leaderRoleId) {
    const select = new RoleSelectMenuBuilder()
      .setCustomId(id("role"))
      .setPlaceholder("Administrators only")
      .setMinValues(0)
      .setMaxValues(1);
    if (state.leaderRoleId) select.setDefaultRoles(state.leaderRoleId);
    box
      .addTextDisplayComponents(
        text(`**Clan leaders** (optional)\nThis role can ${leaderPowers(input.rosters)}. Only administrators change settings.`),
      )
      .addActionRowComponents(selectRow(select));
  } else {
    box.addTextDisplayComponents(text("Nothing you chose needs a channel or a role."));
  }
  return box.addActionRowComponents(
    input.onboarding
      ? buttons(id, ["continue", "Continue", ButtonStyle.Primary], ["back-features", "Back"], ["checks", "Check permissions"], ["later", "Finish later"])
      : buttons(id, ["hub", "Back to settings", ButtonStyle.Primary]),
  );
}

export function checksView(id: ControlId, input: { checks: SetupCheck[]; onboarding: boolean }) {
  const failing = input.checks.filter((check) => !check.ok);
  const title = !failing.length ? "Everything works" : failing.length === 1 ? "One thing to fix" : `${failing.length} things to fix`;
  const lines = input.checks.map((check) =>
    check.ok
      ? `✅ ${check.job}`
      : [`⚠️ **${check.job}**`, ...check.fix.map((step, index) => `${index + 1}. ${step}`)].join("\n"),
  );
  lines.push("➖ Hand out roles: not needed");
  return container(failing.length ? BAD : GOOD)
    .addTextDisplayComponents(text(`## ${title}`), text(lines.join("\n")))
    .addActionRowComponents(
      buttons(
        id,
        ["recheck", "Check again", ButtonStyle.Primary],
        ["checks-done", input.onboarding ? "Continue" : "Back to settings"],
      ),
    );
}

export function reviewView(
  id: ControlId,
  input: { state: GuildSetupState; waiting: string[]; problems: boolean; rosters: boolean; notice?: string | null },
) {
  const { state } = input;
  const clans = state.clans
    .map((clan) => `${plain(clan.name ?? clan.clanTag)}, ${clan.type === "FWA" ? "farm war clan (FWA)" : "war clan"}`)
    .join("\n");
  const happens = [
    `- Dusk starts collecting results for ${clanCount(state.clans.length)}`,
    "- Nothing is posted in your channels",
    ...(state.leaderRoleId ? [`- <@&${state.leaderRoleId}> can ${leaderPowers(input.rosters)}`] : []),
  ];
  const box = container(BRAND, input.notice)
    .addTextDisplayComponents(
      text(`${progress("Review")}\n## Ready to turn on`),
      text(`**Clans**\n${clans || "None"}`),
      text(`**Features**\n${state.features.map((feature) => featureText(input.rosters)[feature].label).join(", ") || "None"}`),
    )
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(`**What happens when you turn it on**\n${happens.join("\n")}`));
  if (input.waiting.length) {
    box.addTextDisplayComponents(text(`**Waiting for you**\n${input.waiting.map((line) => `⚠️ ${line}`).join("\n")}`));
  }
  return box.addActionRowComponents(
    buttons(
      id,
      ["turnon", "Turn on Dusk", ButtonStyle.Success],
      ["back", "Back"],
      ...(input.problems ? [["checks", "Show me the fix"] as ButtonSpec] : []),
      ["later", "Finish later"],
    ),
  );
}

export function liveView(
  id: ControlId,
  input: { guildName: string; clan: { name: string; line: string; members: number | null; badgeUrl: string | null } | null; canIntroduce: boolean },
) {
  const box = container(GOOD).addTextDisplayComponents(text(`## Dusk is running in ${plain(input.guildName)}`));
  if (input.clan) {
    const members = input.clan.members === null ? "" : `\n${input.clan.members} of 50 members`;
    addClanBlock(box, `**${plain(input.clan.name)} right now**\n${input.clan.line}${members}`, input.clan.badgeUrl);
    box.addTextDisplayComponents(
      text("-# Dusk checks wars about every 15 minutes. Activity needs two weeks before anyone is called inactive."),
    );
  }
  box.addTextDisplayComponents(text(MORE_COMMANDS));
  if (input.canIntroduce) {
    box
      .addSeparatorComponents(new SeparatorBuilder())
      .addTextDisplayComponents(text("**Next**\nTell your members, so they can link their accounts."));
  }
  return box.addActionRowComponents(
    buttons(
      id,
      ...(input.canIntroduce ? [["intro", "Write the introduction", ButtonStyle.Primary] as ButtonSpec] : []),
      ["hub", "Open settings"],
    ),
  );
}

export function savedView(id: ControlId) {
  return container(QUIET)
    .addTextDisplayComponents(
      text("## Saved for later\nNothing is running yet. Run `/dusk setup` to carry on where you stopped."),
    )
    .addActionRowComponents(buttons(id, ["resume", "Carry on", ButtonStyle.Primary]));
}

export function introEditorView(
  id: ControlId,
  input: { message: string; channelId: string | null; canPost: boolean; problem: SetupCheck | null; notice?: string | null },
) {
  const select = new ChannelSelectMenuBuilder()
    .setCustomId(id("channel"))
    .setPlaceholder("Choose a channel")
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
  if (input.channelId) select.setDefaultChannels(input.channelId);
  const box = container(BRAND, input.notice)
    .addTextDisplayComponents(text("## Introduce Dusk to your members\nThis is the whole message. It pings nobody."))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(input.message))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text("**Post it in**"))
    .addActionRowComponents(selectRow(select));
  if (input.problem) {
    box.addTextDisplayComponents(
      text([`⚠️ **${input.problem.job}**`, ...input.problem.fix.map((step, index) => `${index + 1}. ${step}`)].join("\n")),
    );
  }
  return box.addActionRowComponents(
    buttons(id, ["post", "Post introduction", ButtonStyle.Success, !input.canPost], ["hub", "Not now"]),
  );
}

export function introPostedView(id: ControlId, input: { channelId: string }) {
  return container(GOOD)
    .addTextDisplayComponents(text(`## Introduction posted\nMembers can read it in <#${input.channelId}>.`))
    .addActionRowComponents(buttons(id, ["hub", "Open settings", ButtonStyle.Primary]));
}

export type NextStep = { text: string; label: string; target: "checks" | "add-clans" | "intro" };

export function hubView(
  id: ControlId,
  input: {
    guildName: string;
    state: GuildSetupState;
    next: NextStep | null;
    problems: number;
    canIntroduce: boolean;
    economy: boolean;
    announce: boolean;
    notice?: string | null;
  },
) {
  const { state } = input;
  const running = state.status === "on";
  const on = `${state.features.length} ${state.features.length === 1 ? "feature" : "features"} on`;
  const box = container(input.problems ? BAD : running ? GOOD : QUIET, input.notice).addTextDisplayComponents(
    text(
      `# Dusk in ${plain(input.guildName)}\n${
        running
          ? `✅ Running for ${clanCount(state.clans.length)} with ${on}`
          : `⏳ On the waiting list with ${clanCount(state.clans.length)}. Dusk turns on when a place opens.\n${worksToday(input.announce)}`
      }`,
    ),
  );
  if (input.next) {
    box
      .addSeparatorComponents(new SeparatorBuilder())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(text(input.next.text))
          .setButtonAccessory(button(id, ["next", input.next.label, ButtonStyle.Primary])),
      );
  }
  const options = [
    { value: "clans", label: "Clans", description: state.clans.map((clan) => plain(clan.name ?? clan.clanTag)).join(", ") || "None yet" },
    { value: "features", label: "Features", description: on },
    { value: "channels", label: "Channels and roles", description: state.leaderRoleId ? "Leader role chosen" : "Administrators only" },
    { value: "checks", label: "Check that everything works", description: input.problems ? `${input.problems} to fix` : "Permissions, channels, war logs" },
    ...(input.canIntroduce
      ? [{ value: "intro", label: "Introduce Dusk to members", description: state.introPostedAt ? "Posted. Post again" : "Not posted yet" }]
      : []),
    ...(input.economy ? [{ value: "economy", label: "Duskits settings", description: "Earning, eligibility, market and transfers" }] : []),
  ];
  return box
    .addSeparatorComponents(new SeparatorBuilder())
    .addActionRowComponents(stringSelect(id, "menu", "Open a setting", options))
    .addTextDisplayComponents(text("-# To see every command, use `/help`."));
}
