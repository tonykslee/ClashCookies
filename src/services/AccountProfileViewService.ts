import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  SectionBuilder,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import { profileIconEmojiName, type ProfileIconKind } from "./accountProfileIcons";
import { buildClanProfileMarkdownLink } from "../helper/clanProfileLink";
import type {
  LivePlayer,
  LiveUnit,
  ProfileMembership,
  ProfileStats,
  ProfileTodo,
  ProfileWeight,
  SavedVillage,
} from "./AccountProfileDataService";
import { WEIGHT_CHECK_POINTS } from "./weightLabCheckPoints";

/** Pure Components V2 builders for `/account`. They read nothing and decide nothing about access. */

export const ACCOUNT_PROFILE_PAGES = ["overview", "progression", "todo", "stats", "history"] as const;
export type ProfilePage = (typeof ACCOUNT_PROFILE_PAGES)[number];
export const PROGRESSION_TABS = ["buildings", "troops", "heroes"] as const;
export type ProgressionTab = (typeof PROGRESSION_TABS)[number];

/** o: the owner's private view. x: someone else's tag. p: posted publicly. Only `o` shows private records. */
export type ProfileMode = "o" | "x" | "p";

export type ProfileContext = {
  requesterId: string;
  tag: string;
  mode: ProfileMode;
  /** The `/accounts` interaction to go back to, or null for direct use. */
  origin: string | null;
};

export const ACCOUNT_PROFILE_ID_PREFIX = "acct:";
export type ProfileAction = "page" | "tab" | "switch" | "back";

export function buildProfileCustomId(action: ProfileAction, context: ProfileContext, arg = ""): string {
  return [`${ACCOUNT_PROFILE_ID_PREFIX}${action}`, context.requesterId, context.tag, context.mode, context.origin ?? "-", arg].join(":");
}

export function parseProfileCustomId(customId: string): (ProfileContext & { action: ProfileAction; arg: string }) | null {
  const match = /^acct:(page|tab|switch|back):(\d{1,20}):(#[0-9A-Z]{3,15}):([oxp]):(-|\d{1,20}):([a-z]*)$/.exec(customId);
  if (!match) return null;
  const [, action, requesterId, tag, mode, origin, arg] = match;
  return { action: action as ProfileAction, requesterId, tag, mode: mode as ProfileMode, origin: origin === "-" ? null : origin, arg };
}

export const ACCOUNT_PROFILE_COLOR = { normal: 0xffb457, pending: 0xfee75c, done: 0x57f287, error: 0xed4245 } as const;
export const WEIGHT_LAB_URL = "https://weightlab.duskhq.xyz/";

const PAGE_LABELS: Record<ProfilePage, [string, string]> = {
  overview: ["Overview", "Town Hall, league, trophies, clan"],
  progression: ["Progression", "War weight, buildings, troops, heroes"],
  todo: ["To-do", "War, CWL, raids, clan games"],
  stats: ["Stats", "Donations, hit rate, capital gold"],
  history: ["Clan history", "When you joined and left"],
};
const TAB_LABELS: Record<ProgressionTab, string> = { buildings: "Buildings", troops: "Troops", heroes: "Heroes & equipment" };

/** Someone else's tag shows only what the game shows everyone. */
export function pagesFor(mode: ProfileMode): ProfilePage[] {
  return mode === "o" ? [...ACCOUNT_PROFILE_PAGES] : ["overview", "progression", "stats"];
}
export function tabsFor(mode: ProfileMode): ProgressionTab[] {
  return mode === "o" ? [...PROGRESSION_TABS] : ["troops", "heroes"];
}

export function safeText(value: string, maxLength = 100): string {
  const normalized = value.trim().replace(/\s+/g, " ").slice(0, maxLength).replace(/@/g, "@\u200b");
  return [...normalized].map((character) => "\\`*_{}[]()<>#+-.!|~".includes(character) ? `\\${character}` : character).join("");
}

const num = (value: number | null | undefined): string =>
  typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "not known";
const relative = (date: Date): string => `<t:${Math.floor(date.getTime() / 1000)}:R>`;
const day = (date: Date): string => `<t:${Math.floor(date.getTime() / 1000)}:D>`;

export function clanText(name: string | null, tag: string | null): string {
  if (!tag) return name ? safeText(name) : "No clan";
  return `${buildClanProfileMarkdownLink(name ? name.replace(/[[\]()<>\\`*_~|@]/g, "") : null, tag)} \`${tag}\``;
}

export type ProfileIdentity = {
  name: string;
  tag: string;
  /** Rendered Town Hall emoji, or empty when none is installed. */
  townHallIcon: string;
};

export type ProfileFrame = {
  context: ProfileContext;
  identity: ProfileIdentity;
  page: ProfilePage;
  tab?: ProgressionTab;
  /** The viewer's other linked accounts; a second list appears for direct use. */
  switchTo?: Array<{ tag: string; name: string }>;
};

const text = (content: string) => new TextDisplayBuilder().setContent(content.slice(0, 3000));

/** Purpose: the page list, account list and Back button shared by every page. */
function addNavigation(container: ContainerBuilder, frame: ProfileFrame): void {
  const { context } = frame;
  container.addSeparatorComponents(new SeparatorBuilder());
  container.addActionRowComponents(
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(buildProfileCustomId("page", context))
        .addOptions(pagesFor(context.mode).map((page) => ({
          label: PAGE_LABELS[page][0], description: PAGE_LABELS[page][1], value: page, default: page === frame.page,
        }))),
    ),
  );
  if (context.origin) {
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(buildProfileCustomId("back", context)).setLabel("Back to Accounts").setStyle(ButtonStyle.Secondary),
      ),
    );
  } else if (frame.switchTo && frame.switchTo.length > 1) {
    const others = frame.switchTo.slice(0, 25);
    container.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(buildProfileCustomId("switch", context))
          .setPlaceholder("Switch account")
          .addOptions(others.map((account) => ({ label: account.name.slice(0, 100), description: account.tag, value: account.tag }))),
      ),
    );
  }
}

/** Purpose: the header of every page after Overview, with the Progression tabs under it. */
function startPage(frame: ProfileFrame, color: number): ContainerBuilder {
  const { identity, context } = frame;
  const icon = identity.townHallIcon ? `${identity.townHallIcon} ` : "";
  const container = new ContainerBuilder()
    .setAccentColor(color)
    .addTextDisplayComponents(text(`## ${icon}${safeText(identity.name)}\n\`${identity.tag}\``));
  if (frame.page === "progression") {
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(tabsFor(context.mode).map((tab) =>
        new ButtonBuilder()
          .setCustomId(buildProfileCustomId("tab", context, tab))
          .setLabel(TAB_LABELS[tab])
          .setStyle(tab === frame.tab ? ButtonStyle.Primary : ButtonStyle.Secondary))),
    );
  }
  return container;
}

function finish(container: ContainerBuilder, frame: ProfileFrame): ContainerBuilder {
  addNavigation(container, frame);
  return container;
}

export type OverviewModel = {
  townHall: number | null;
  expLevel: number | null;
  trophies: number | null;
  warStars: number | null;
  leagueName: string | null;
  /** Rendered custom league emoji, only for a current league observation. */
  leagueEmoji: string | null;
  clanName: string | null;
  clanTag: string | null;
  /** Null when not shown to this viewer. */
  leftToDo: string | null;
  observedAt: Date | null;
  /** Last player action Dusk observed; null when none, undefined when not shown to this viewer. */
  lastSeenAt?: Date | null;
};

function emojiUrl(badge: string | null): string | null {
  const match = /^<(a?):[A-Za-z0-9_]{2,32}:(\d{17,20})>$/.exec(badge ?? "");
  return match ? `https://cdn.discordapp.com/emojis/${match[2]}.${match[1] ? "gif" : "png"}?size=128&quality=lossless` : null;
}

export function buildOverviewPage(frame: ProfileFrame, model: OverviewModel): ContainerBuilder {
  const { identity, context } = frame;
  const league = model.leagueName
    ? `${model.leagueEmoji ? `${model.leagueEmoji} ` : ""}**${safeText(model.leagueName)}**`
    : "League not known";
  const header = text(`# ${safeText(identity.name)}\n\`${identity.tag}\`\n${league}`);
  const container = new ContainerBuilder().setAccentColor(ACCOUNT_PROFILE_COLOR.normal);
  const badge = emojiUrl(model.leagueEmoji);
  if (badge) {
    container.addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(header)
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(badge).setDescription(`${model.leagueName} badge`.slice(0, 200))));
  } else container.addTextDisplayComponents(header);
  const icon = identity.townHallIcon ? `${identity.townHallIcon} ` : "";
  container.addTextDisplayComponents(
    text(`${icon}**Town Hall ${model.townHall ?? "not known"}**, XP level **${num(model.expLevel)}**\n🏆 **${num(model.trophies)}** trophies\n⭐ **${num(model.warStars)}** war stars`),
    text(`**Clan** ${clanText(model.clanName, model.clanTag)}`),
  );
  if (model.lastSeenAt !== undefined) {
    container.addTextDisplayComponents(text(model.lastSeenAt
      ? `**Last seen** ${relative(model.lastSeenAt)}\n-# When Dusk last noticed activity. Not a login time; the activity may be older.`
      : "**Last seen** unavailable"));
  }
  container.addSeparatorComponents(new SeparatorBuilder());
  const observed = model.observedAt ? relative(model.observedAt) : "an unknown time";
  container.addTextDisplayComponents(text(context.mode === "o"
    ? `**Left to do** ${model.leftToDo ?? "not checked yet"}\n-# Game data from ${observed}`
    : `-# Public game data from ${observed}. War weight, to-do and history only show to the account's owner.`));
  return finish(container, frame);
}

/** Purpose: list items on wrapped lines without ever passing one block's budget. */
function fitItems(items: string[], budget: number): string {
  // Icons separate themselves with space alone; words need a dot between them.
  const gap = items.every((item) => item.startsWith("<")) ? "\u2003" : " · ";
  const kept: string[] = [];
  let used = 0;
  for (const item of items) {
    if (used + item.length + 3 > budget) return `${kept.join(gap)}${gap}and ${items.length - kept.length} more`;
    kept.push(item);
    used += item.length + 3;
  }
  return kept.join(gap);
}

const level = (value: number | undefined, max: number | undefined): string =>
  max && value !== undefined && value < max ? `\`${value}/${max}\`` : `\`${value ?? "?"}\``;

const BUILDING_GROUPS: Array<[string, Array<[number, string]>]> = [
  ["Defenses", [
    [1000008, "Cannon"], [1000009, "Archer Tower"], [1000011, "Wizard Tower"], [1000012, "Air Defense"], [1000013, "Mortar"],
    [1000019, "Hidden Tesla"], [1000021, "X-Bow"], [1000027, "Inferno Tower"], [1000032, "Bomb Tower"], [1000028, "Air Sweeper"],
    [1000031, "Eagle Artillery"], [1000067, "Scattershot"], [1000015, "Builder's Hut"], [1000072, "Spell Tower"], [1000077, "Monolith"],
    [1000084, "Multi-Archer Tower"], [1000085, "Ricochet Cannon"], [1000079, "Multi-Gear Tower"], [1000089, "Firespitter"],
    [1000086, "Revenge Tower"], [1000102, "Super Wizard Tower"], [1000107, "Spiky Tower"], [1000108, "Firecracker Tower"],
  ]],
  ["Traps", [
    [12000000, "Bomb"], [12000001, "Spring Trap"], [12000002, "Giant Bomb"], [12000005, "Air Bomb"],
    [12000006, "Seeking Air Mine"], [12000008, "Skeleton Trap"], [12000016, "Tornado Trap"], [12000020, "Giga Bomb"],
  ]],
  ["Walls", [[1000010, "Wall"]]],
];

function villageGroups(village: NonNullable<SavedVillage>): string[] {
  const rows = [...(village.village.buildings ?? []), ...(village.village.traps ?? [])];
  return BUILDING_GROUPS.flatMap(([title, items]) => {
    const entries = items.flatMap(([id, name]) => {
      const counts = new Map<number, number>();
      for (const row of rows) {
        if (row.data === id && row.lvl) counts.set(row.lvl, (counts.get(row.lvl) ?? 0) + (row.cnt ?? 1));
      }
      const max = Math.max(...Object.keys(WEIGHT_CHECK_POINTS[id] ?? {}).map(Number));
      return [...counts.entries()].sort(([a], [b]) => b - a)
        .map(([lvl, count]) => `${name} ${level(lvl, max)}${count > 1 ? ` ×${count}` : ""}`);
    });
    return entries.length ? [`**${title}**\n${fitItems(entries, title === "Defenses" ? 1500 : 500)}`] : [];
  });
}

const WEIGHT_WORD = { verified: "verified", recorded: "recorded", estimated: "estimated" } as const;

export function buildBuildingsPage(frame: ProfileFrame, model: { weight: ProfileWeight; village: SavedVillage }): ContainerBuilder {
  const { weight, village } = model;
  const container = startPage(frame, ACCOUNT_PROFILE_COLOR.normal);
  const lab = new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(WEIGHT_LAB_URL).setLabel("Open Weight Lab");
  if (weight.kind === "none") {
    container.addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(text("### No war weight logged\nPaste your village in Weight Lab to record it. Your building levels appear here too."))
      .setButtonAccessory(lab));
  } else {
    const summary = text(`### War weight ${num(weight.value)}, ${WEIGHT_WORD[weight.kind]}\n${weight.source}${weight.at ? `, ${day(weight.at)}` : ""}.`);
    container.addSectionComponents(new SectionBuilder().addTextDisplayComponents(summary).setButtonAccessory(lab));
  }
  if (village) {
    const groups = villageGroups(village);
    container.addSeparatorComponents(new SeparatorBuilder());
    for (const group of groups) container.addTextDisplayComponents(text(group));
    container.addTextDisplayComponents(text(`${groups.length ? "-# `8/9` has levels left. A single number is maxed.\n" : ""}-# From the village you saved in Weight Lab ${day(village.savedAt)}`));
  } else if (weight.kind !== "none") {
    container.addTextDisplayComponents(text("**Buildings**\nSave your village in Weight Lab to see levels here."));
  }
  return finish(container, frame);
}

const SIEGES = new Set(["Wall Wrecker", "Battle Blimp", "Stone Slammer", "Siege Barracks", "Log Launcher", "Flame Flinger", "Battle Drill", "Troop Launcher", "Sky Wagon"]);
const PETS = new Set(["L.A.S.S.I", "Electro Owl", "Mighty Yak", "Unicorn", "Phoenix", "Poison Lizard", "Diggy", "Frosty", "Spirit Fox", "Angry Jelly", "Sneezy", "Greedy Raven"]);
const DARK_TROOPS = new Set(["Minion", "Hog Rider", "Valkyrie", "Golem", "Witch", "Lava Hound", "Bowler", "Ice Golem", "Headhunter", "Apprentice Warden", "Druid", "Furnace", "Ruin Witch"]);
/** Boosted forms of a troop listed above, not separate research. */
const SUPER_FORMS = new Set(["Sneaky Goblin", "Rocket Balloon", "Inferno Dragon", "Ice Hound"]);

const home = (units: LiveUnit[] | undefined): LiveUnit[] => (units ?? []).filter((unit) => unit.name && (unit.village ?? "home") === "home");
/** The icon stands in for the name where the application has one. */
function unitText(unit: LiveUnit, kind: ProfileIconKind, icons: ReadonlyMap<string, string>): string {
  const icon = icons.get(profileIconEmojiName(kind, unit.name!));
  // A non-breaking space keeps a level on the same line as its icon.
  return icon ? `${icon}\u00a0${level(unit.level, unit.maxLevel)}` : `${safeText(unit.name!, 40)} ${level(unit.level, unit.maxLevel)}`;
}

type UnitGroup = { title: string; items: string[] };

function unitGroup(title: string, units: LiveUnit[], kind: ProfileIconKind, icons: ReadonlyMap<string, string>): UnitGroup {
  return { title, items: units.map((unit) => unitText(unit, kind, icons)) };
}

/** Purpose: share one page's text budget so a long group uses what short ones leave, in the order given. */
function fitGroups(groups: UnitGroup[], total: number): string[] {
  const shown = groups.filter((group) => group.items.length);
  const size = (group: UnitGroup) => group.items.reduce((sum, item) => sum + item.length + 3, 0);
  const budgets = new Map<UnitGroup, number>();
  let remaining = total;
  [...shown].sort((a, b) => size(a) - size(b)).forEach((group, index) => {
    const budget = Math.min(size(group), Math.floor(remaining / (shown.length - index)));
    budgets.set(group, budget);
    remaining -= budget;
  });
  return shown.map((group) => `**${group.title}**\n${fitItems(group.items, budgets.get(group)!)}`);
}

/** Of the 4,000 characters a message allows, what unit lists may use beside the header and controls. */
const PAGE_UNIT_BUDGET = 3600;

export function buildUnitsPage(
  frame: ProfileFrame,
  player: LivePlayer | null,
  icons: ReadonlyMap<string, string> = new Map(),
): ContainerBuilder {
  if (!player) {
    const container = startPage(frame, ACCOUNT_PROFILE_COLOR.error);
    const what = frame.tab === "heroes" ? "Hero levels" : "Troop levels";
    container.addTextDisplayComponents(text(`### ${what} did not load\nClash of Clans did not answer. The other pages still work.`));
    return finish(container, frame);
  }
  const container = startPage(frame, ACCOUNT_PROFILE_COLOR.normal);
  const troops = home(player.troops).filter((unit) => !unit.name!.startsWith("Super ") && !SUPER_FORMS.has(unit.name!) && !unit.name!.endsWith(" Squad"));
  let groups: string[];
  if (frame.tab === "heroes") {
    const heroes = home(player.heroes as LiveUnit[] | undefined) as NonNullable<LivePlayer["heroes"]>;
    const worn = new Set(heroes.flatMap((hero) => (hero.equipment ?? []).map((item) => item.name)));
    const heroLines = heroes.map((hero) => {
      const gear = (hero.equipment ?? []).filter((item) => item.name).map((item) => unitText(item, "equipment", icons)).join("\u2003");
      const icon = icons.get(profileIconEmojiName("hero", hero.name!));
      return `${icon ? `${icon} ` : ""}**${safeText(hero.name!, 40)}** ${level(hero.level, hero.maxLevel)}${gear ? `\n${gear}` : ""}`;
    });
    const lines = heroLines.join("\n");
    groups = [
      ...(lines ? [lines] : []),
      ...fitGroups([
        unitGroup("Not equipped", home(player.heroEquipment).filter((item) => !worn.has(item.name)), "equipment", icons),
        unitGroup("Pets", troops.filter((unit) => PETS.has(unit.name!)), "pet", icons),
      ], Math.max(400, PAGE_UNIT_BUDGET - lines.length)),
    ];
  } else {
    const fighters = troops.filter((unit) => !PETS.has(unit.name!));
    groups = fitGroups([
      unitGroup("Elixir troops", fighters.filter((unit) => !DARK_TROOPS.has(unit.name!) && !SIEGES.has(unit.name!)), "troop", icons),
      unitGroup("Dark elixir troops", fighters.filter((unit) => DARK_TROOPS.has(unit.name!)), "troop", icons),
      unitGroup("Siege machines", fighters.filter((unit) => SIEGES.has(unit.name!)), "troop", icons),
      unitGroup("Spells", home(player.spells).map((spell) => ({ ...spell, name: spell.name!.replace(/ Spell$/, "") })), "spell", icons),
    ], PAGE_UNIT_BUDGET);
  }
  if (!groups.length) groups = ["The game returned no levels for this account."];
  for (const group of groups) container.addTextDisplayComponents(text(group));
  const credit = [...icons.keys()].some((name) => name.startsWith("ck_")) ? "\n-# Icons from ClashKing. Unofficial, not endorsed by Supercell." : "";
  container.addTextDisplayComponents(text(`-# \`14/15\` has levels left in the game. A single number is maxed.${credit}`));
  return finish(container, frame);
}

const starText = (stars: number | null): string =>
  stars === null ? "stars not known" : "★★★☆☆☆".slice(3 - Math.max(0, Math.min(3, stars)), 6 - Math.max(0, Math.min(3, stars)));
const hitText = (hit: { position: number | null; stars: number | null; destruction: number | null }): string =>
  [hit.position === null ? null : `#${hit.position}`, starText(hit.stars), hit.destruction === null ? null : `${Math.round(hit.destruction)}%`]
    .filter(Boolean).join(" ") + (hit.position === null ? ", target not recorded" : "");
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Purpose: the Overview one-liner, from the same status the To-do page draws. */
export function summarizeLeftToDo(todo: ProfileTodo | null): string | null {
  if (!todo?.status.checked) return null;
  const { war, cwl, raids, games } = todo.status;
  const left = [
    war && !war.preparation && war.used < war.max ? plural(war.max - war.used, "war hit") : null,
    cwl && !cwl.preparation && cwl.used < cwl.max ? plural(cwl.max - cwl.used, "CWL hit") : null,
    raids && raids.used !== null && raids.used < raids.max ? plural(raids.max - raids.used, "raid attack") : null,
    games && !games.ended && games.points < games.target ? `${num(games.target - games.points)} clan games points` : null,
  ].filter(Boolean);
  if (todo.status.stale) return left.length ? `${left.join(", ")} (may be out of date)` : "not known, Dusk is checking again";
  if (raids && raids.used === null) left.push("raid attacks not checked yet");
  return left.length ? left.join(", ") : "nothing right now";
}

export function buildTodoPage(frame: ProfileFrame, todo: ProfileTodo): ContainerBuilder {
  const { status } = todo;
  type Block = { text: string; state: "left" | "done" | "idle" };
  if (!status.checked) {
    const container = startPage(frame, ACCOUNT_PROFILE_COLOR.normal);
    container.addTextDisplayComponents(text("### Not checked yet\nDusk has not read this account's to-do. Try again in a few minutes."));
    return finish(container, frame);
  }
  const mark = (done: boolean) => (done ? "✅" : "🟡");
  const ends = (label: string, at: Date | null, clan: string) => `${at ? `${label} ${relative(at)}` : "End time not known"}, ${clan}`;
  const blocks: Block[] = [];

  const { war } = status;
  if (war) {
    const left = war.max - war.used;
    const title = war.preparation ? "War: preparation day" : left > 0 ? `War: ${plural(left, "hit")} left` : "War: all hits done";
    const lines = war.preparation ? [] : Array.from({ length: war.max }, (_, index) => {
      const hit = war.attacks[index];
      return `${index + 1}. ${hit ? hitText(hit) : index < war.used ? "Used, result not recorded yet" : "Not used yet"}`;
    });
    blocks.push({
      state: war.preparation ? "idle" : left > 0 ? "left" : "done",
      text: [`### ${war.preparation ? "" : `${mark(left <= 0)} `}${title}`, ends(war.preparation ? "Phase ends" : "Ends", war.endsAt, clanText(war.clanName, war.clanTag)), ...lines].join("\n"),
    });
  } else blocks.push({ state: "idle", text: "### War\nNo war right now." });

  const { cwl } = status;
  if (cwl) {
    const hits = todo.cwlHits.slice(0, 7).map((hit) => `${hit.label}. ${hitText(hit)}`);
    const done = cwl.used >= cwl.max;
    const dayText = todo.cwlRoundDay ? ` day ${todo.cwlRoundDay}` : "";
    const title = cwl.preparation ? `CWL${dayText}: preparation` : done ? `CWL${dayText}: hit done` : `CWL${dayText}: 1 hit left`;
    blocks.push({
      state: cwl.preparation ? "idle" : done ? "done" : "left",
      text: [`### ${cwl.preparation ? "" : `${mark(done)} `}${title}`, ends(cwl.preparation ? "Phase ends" : "Battle day ends", cwl.endsAt, clanText(cwl.clanName, cwl.clanTag)), ...hits].join("\n"),
    });
  } else blocks.push({ state: "idle", text: "-# No CWL right now." });

  const { raids } = status;
  if (raids) {
    const done = raids.used !== null && raids.used >= raids.max;
    const title = raids.used === null
      ? "Capital raids: attacks not checked yet"
      : `${mark(done)} Capital raids: ${raids.used} of ${raids.max} attacks`;
    blocks.push({
      state: raids.used === null ? "idle" : done ? "done" : "left",
      text: `### ${title}\n${ends("Ends", raids.endsAt, raids.clanTag ? clanText(raids.clanName, raids.clanTag) : "raid clan not known")}`,
    });
  } else blocks.push({ state: "idle", text: "### Capital raids\nNo raid weekend right now." });

  const { games } = status;
  if (games) {
    const done = games.points >= games.target;
    const clan = todo.gamesClan ? clanText(todo.gamesClan.name, todo.gamesClan.tag) : "clan not confirmed";
    blocks.push({
      state: done ? "done" : games.ended ? "idle" : "left",
      text: `### ${done ? "✅ " : games.ended ? "" : "🟡 "}Clan games: ${num(games.points)} of ${num(games.target)} points\n${ends(games.ended ? "Rewards close" : "Ends", games.endsAt, clan)}`,
    });
  } else blocks.push({ state: "idle", text: "### Clan games\nNo clan games right now." });

  const order = { left: 0, done: 1, idle: 2 };
  blocks.sort((a, b) => order[a.state] - order[b.state]);
  const color = blocks.some((block) => block.state === "left") ? ACCOUNT_PROFILE_COLOR.pending
    : blocks.some((block) => block.state === "done") ? ACCOUNT_PROFILE_COLOR.done : ACCOUNT_PROFILE_COLOR.normal;
  const container = startPage(frame, color);
  for (const block of blocks) container.addTextDisplayComponents(text(block.text));
  const freshness = status.war ? ["War", status.freshness.war] as const : status.cwl ? ["CWL", status.freshness.cwl] as const : null;
  const stale = status.stale ? "-# This may be out of date; Dusk is checking again." : "";
  const note = [freshness?.[1] ? `-# ${freshness[0]} data from ${relative(freshness[1])}` : "", stale].filter(Boolean).join("\n");
  if (note) container.addTextDisplayComponents(text(note));
  return finish(container, frame);
}

export type StatsModel = {
  stats: ProfileStats | null;
  player: LivePlayer | null;
  lifetime: { donations: number | null; cwlStars: number | null };
};

export function buildStatsPage(frame: ProfileFrame, model: StatsModel): ContainerBuilder {
  const { stats, player, lifetime } = model;
  const container = startPage(frame, ACCOUNT_PROFILE_COLOR.normal);
  const month = (stats?.seasonStart ?? new Date()).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
  container.addTextDisplayComponents(text(player
    ? `### This season, ${month}\n**Donated** ${num(player.reportedDonations)}\n**Received** ${num(player.donationsReceived)}`
    : "### This season\nDonations did not load. Clash of Clans did not answer."));
  if (stats) {
    const hits = stats.cwl.hits + stats.clanWars.hits;
    const triples = stats.cwl.triples + stats.clanWars.triples;
    const rate = hits
      ? `### War hit rate ${Math.round((triples / hits) * 100)}%\n${triples} of ${hits} hits took three stars.\nCWL ${stats.cwl.triples} of ${stats.cwl.hits}, clan wars ${stats.clanWars.triples} of ${stats.clanWars.hits}`
      : "### War hit rate\nNo finished wars recorded this season.";
    const fwa = stats.fwa ? `\n**FWA wars** ${stats.fwa.used} of ${stats.fwa.possible} hits used\n-# FWA hits follow a war plan, so they are left out of the rate.` : "";
    const hidden = stats.records ? "" : "\n-# Tracked clan war records show only to members of the Dusk server.";
    container.addTextDisplayComponents(text(rate + fwa + hidden));
    const capital = stats.capital
      ? `### Capital gold ${num(Math.round(stats.capital.looted / stats.capital.weekends))} per week\n${num(stats.capital.looted)} looted over ${plural(stats.capital.weekends, "finished raid weekend")}`
      : stats.records
        ? "### Capital gold\nNo finished raid weekend recorded this season."
        : "### Capital gold\nServer records show only while you are a member of the Dusk server.";
    container.addTextDisplayComponents(text(capital));
  }
  container.addSeparatorComponents(new SeparatorBuilder());
  container.addTextDisplayComponents(text(`### Lifetime\n**Donated** ${num(lifetime.donations)}\n**CWL stars** ${num(lifetime.cwlStars)}`));
  return finish(container, frame);
}

const HOUR = 60 * 60 * 1000;

export function buildHistoryPage(frame: ProfileFrame, memberships: ProfileMembership[] | null): ContainerBuilder {
  const container = startPage(frame, ACCOUNT_PROFILE_COLOR.normal);
  if (memberships === null) {
    container.addTextDisplayComponents(text("### Clan history\nServer records show only while you are a member of the Dusk server."));
    return finish(container, frame);
  }
  const blocks: string[] = [];
  // A ninth, older stay is only there to tell how the first shown one began.
  const skip = Math.max(0, memberships.length - 8);
  memberships.slice(skip).forEach((entry, index) => {
    const previous = memberships[skip + index - 1];
    if (index > 0 && previous?.endedAt) {
      const days = Math.floor((entry.firstSeen.getTime() - previous.endedAt.getTime()) / (24 * HOUR));
      if (days >= 1) blocks.push(`Outside tracked clans for ${plural(days, "day")}`);
    }
    // A change Dusk saw: the previous membership ended as this one began. Otherwise they were already there.
    const sawJoin = previous?.endReason === "TRANSFERRED" || previous?.endReason === "DEPARTED";
    const lines = [
      clanText(entry.clanName, entry.clanTag),
      sawJoin ? `Joined ${day(entry.firstSeen)}` : `First seen ${day(entry.firstSeen)}, already a member`,
      entry.endedAt === null ? `**Still a member**, seen ${relative(entry.lastSeen)}`
        : entry.endReason === "TRACKING_STOPPED" ? `Dusk stopped tracking this clan ${day(entry.endedAt)}`
          : `Left ${day(entry.endedAt)}`,
    ];
    blocks.push(lines.join("\n"));
  });
  container.addTextDisplayComponents(text(blocks.length
    ? `### Clan history\n${blocks.join("\n\n")}`
    : "### Clan history\nNo membership in a tracked clan has been observed."));
  container.addTextDisplayComponents(text(`-# Times are when Dusk saw the change. The real one can be slightly earlier.\n-# Clans that Dusk does not track are not listed.`));
  return finish(container, frame);
}

export function buildFailedPage(frame: ProfileFrame): ContainerBuilder {
  const container = startPage(frame, ACCOUNT_PROFILE_COLOR.error);
  container.addTextDisplayComponents(text("### This page did not load\nTry it again from the list below. The other pages may still work."));
  return finish(container, frame);
}

export function buildUnlinkedPage(context: ProfileContext): ContainerBuilder {
  const container = new ContainerBuilder()
    .setAccentColor(ACCOUNT_PROFILE_COLOR.error)
    .addTextDisplayComponents(text("### This account is no longer linked to you\nIts profile is closed. Link it again to open it."));
  if (context.origin) {
    container.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(buildProfileCustomId("back", context)).setLabel("Back to Accounts").setStyle(ButtonStyle.Secondary),
    ));
  }
  return container;
}
