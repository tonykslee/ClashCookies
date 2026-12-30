/**
 * Purpose: `/dusk setup` in servers other than `GUILD_ID`: the onboarding wizard and, once turned on, the hub.
 * Every choice is saved through its owning service as it is made, so any administrator can carry on later.
 * Only what is not saved yet (looked-up clans and the channel picked for the introduction) lives in the panel.
 * Every interaction rechecks Administrator, the opener and the screen it came from.
 */
import {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type Client,
  type ContainerBuilder,
  type Guild,
  type Interaction,
} from "discord.js";
import { formatError } from "../helper/formatError";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { guildDuskitsOpen, guildRostersAvailable, resyncAdditionalGuildCommands } from "../services/AdditionalGuildCommandRegistration";
import type { CoCService } from "../services/CoCService";
import { readDuskitsEnabled } from "../services/DuskitsAvailability";
import { heldClans } from "../services/GuildClanHold";
import { GUILD_CLAN_LIMIT, guildClanService, type GuildClanType } from "../services/GuildClanService";
import {
  cachedClan,
  liveWarLine,
  lookupClan,
  readClan,
  type ClanLookup,
} from "../services/GuildSetupClanLookupService";
import { checkChannelPosting, checkServerPermissions, type SetupCheck } from "../services/GuildSetupPermissionService";
import {
  GUILD_FEATURES,
  guildSetupService,
  SETUP_STEPS,
  type GuildFeature,
  type GuildSetupState,
  type SetupStep,
} from "../services/GuildSetupService";
import { guildIntroActions, guildIntroMessage, guildIntroText } from "./GuildSetupIntroMessage";
import * as views from "./GuildSetupViews";

const PREFIX = "guild-setup:";
const OPEN_ID = `${PREFIX}open`;
/** Owned by the welcome message, which any member may press. */
const HELP_ID = `${PREFIX}help`;
const TAGS_FIELD = "tags";
const PANEL_TTL_MS = 15 * 60_000;
const PANEL_LIMIT = 1000;

type Screen =
  | "start" | "noclan" | "preview" | "notfound" | "apidown" | "capacity" | "clans" | "clan" | "remove"
  | "features" | "channels" | "checks" | "review" | "live" | "saved" | "intro" | "introposted" | "hub";

type Panel = {
  id: string;
  guildId: string;
  userId: string;
  /** Bumped on every draw; a control from an earlier draw is refused. */
  revision: number;
  screen: Screen;
  /** The saved state the screen was drawn from, so a change made elsewhere is not overwritten. */
  fingerprint: string;
  expiresAt: number;
  busy: boolean;
  typed: string;
  pendingTags: string[];
  pending: views.PendingClan[];
  missing: string[];
  listed: string[];
  clanTag: string | null;
  introChannelId: string | null;
  introProblem: SetupCheck | null;
  next: views.NextStep["target"] | null;
};

const panels = new Map<string, Panel>();

type Hooks = {
  /** Opens the economy settings panel as its own private reply. */
  openEconomyPanel?: (interaction: ChatInputCommandInteraction) => Promise<void>;
  /** Runs after Turn on Dusk, on or waiting, for example to update the welcome message. */
  turnedOn?: (client: Client, guildId: string) => Promise<unknown>;
};
const hooks: Hooks = {};

export function registerGuildSetupHooks(next: Hooks): void {
  Object.assign(hooks, next);
}

/** Every `guild-setup:` id except the welcome's member button. */
export function isGuildSetupCustomId(customId: string): boolean {
  return customId.startsWith(PREFIX) && customId !== HELP_ID;
}

const isAdministrator = (interaction: { memberPermissions?: { has(flag: bigint): boolean } | null }) =>
  Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator));

const needsAdministrator = () => ({
  flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
  components: [
    views.errorView(
      "Ask someone with the Administrator permission in this server to press **Start setup**.\nYou can already use `/todo`, `/accounts` and `/link` for your own accounts.",
      "Setup needs an administrator",
    ),
  ],
  allowedMentions: { parse: [] as [] },
});

const fingerprint = (state: GuildSetupState) =>
  JSON.stringify([
    state.status,
    state.customized,
    state.features,
    state.clans.map((clan) => [clan.clanTag, clan.type, clan.features]),
    state.leaderRoleId,
    state.introPostedAt,
  ]);

/** Where a new or returning administrator belongs: never back through finished questions. */
function resumeScreen(state: GuildSetupState): Screen {
  if (state.status !== "off") return "hub";
  if (!state.clans.length) return "start";
  return state.step ?? "clans";
}

async function economyAvailable(guildId: string, pilotCounts: boolean): Promise<boolean> {
  if (pilotCounts && guildDuskitsOpen(guildId)) return true;
  return (await readDuskitsEnabled(guildId).catch(() => false)) === true;
}

function newPanel(id: string, guildId: string, userId: string): Panel {
  const now = Date.now();
  for (const [key, panel] of panels) if (panel.expiresAt <= now) panels.delete(key);
  if (panels.size >= PANEL_LIMIT) panels.delete(panels.keys().next().value!);
  const panel: Panel = {
    id, guildId, userId, revision: 0, screen: "start", fingerprint: "", expiresAt: now + PANEL_TTL_MS, busy: false,
    typed: "", pendingTags: [], pending: [], missing: [], listed: [], clanTag: null, introChannelId: null,
    introProblem: null, next: null,
  };
  panels.set(id, panel);
  return panel;
}

type Context = {
  panel: Panel;
  guild: Guild;
  client: Client;
  coc: CoCService;
  edit: (payload: {
    flags: MessageFlags.IsComponentsV2;
    components: ContainerBuilder[];
    allowedMentions: { parse: [] };
  }) => Promise<unknown>;
};

const listedClans = async (state: GuildSetupState): Promise<views.ListedClan[]> => {
  const isHeld = await heldClans();
  return state.clans.map((clan) => ({ ...clan, profile: cachedClan(clan.clanTag), held: isHeld(state.guildId, clan.clanTag) }));
};

/** The state with held clans left out, for anything that asks the game about a server's clans. */
const runningClans = async (state: GuildSetupState): Promise<GuildSetupState> => {
  const isHeld = await heldClans();
  return { ...state, clans: state.clans.filter((clan) => !isHeld(state.guildId, clan.clanTag)) };
};

const onboarding = (state: GuildSetupState) => state.status === "off";

const lookupAll = (coc: CoCService, state: GuildSetupState, fresh: boolean): Promise<ClanLookup[]> =>
  Promise.all(state.clans.map((clan) => (fresh ? lookupClan : readClan)(coc, clan.clanTag)));

const clanLabel = (state: GuildSetupState, tag: string) =>
  views.plain(state.clans.find((clan) => clan.clanTag === tag)?.name ?? tag) || tag;

const privateWarLogs = (lookups: ClanLookup[]) =>
  lookups.filter((lookup) => lookup.status === "found" && lookup.clan.warLogPublic === false);

/** The bot's own permissions, the channel holding its welcome, and what the game lets it read. */
async function setupChecks(context: Context, state: GuildSetupState): Promise<SetupCheck[]> {
  const running = await runningClans(state);
  const [server, welcome, lookups] = await Promise.all([
    checkServerPermissions(context.guild),
    // A welcome channel that has since been deleted has nothing to fix.
    state.welcome
      ? context.guild.channels
          .fetch(state.welcome.channelId)
          .catch(() => null)
          .then((channel) => (channel ? checkChannelPosting(context.guild, channel.id) : null))
      : null,
    lookupAll(context.coc, running, true),
  ]);
  const hidden = privateWarLogs(lookups);
  const unread = lookups.filter((lookup) => lookup.status !== "found");
  const game: SetupCheck[] = !running.clans.length
    ? []
    : [
        {
          ok: !unread.length,
          job: "Read clans from the game",
          fix: unread.map((lookup) => `\`${lookup.tag}\` could not be read. Try again in a few minutes`),
        },
        ...(hidden.length
          ? hidden.map((lookup) => ({
              ok: false,
              job: `${clanLabel(state, lookup.tag)}: war log is private, so wars are not tracked`,
              fix: ["In the game, open the clan settings and make the war log public"],
            }))
          : [{ ok: !unread.length, job: "Read war logs", fix: [] }]),
      ];
  return [{ ok: true, job: "Answer commands", fix: [] }, ...server, ...(welcome ? [welcome] : []), ...game];
}

async function hubScreen(context: Context, state: GuildSetupState, id: views.ControlId, notice: string | null) {
  const { panel, guild } = context;
  const [server, lookups, economy] = await Promise.all([
    checkServerPermissions(guild),
    runningClans(state).then((running) => lookupAll(context.coc, running, false)),
    economyAvailable(panel.guildId, true),
  ]);
  const failing = server.filter((check) => !check.ok);
  const actions = guildIntroActions(panel.guildId);
  const canIntroduce = state.status === "on" && (actions.link || actions.todo);
  const hidden = privateWarLogs(lookups)[0];
  const next: views.NextStep | null = failing.length
    ? { text: `⚠️ **Dusk is missing a permission**\nIt cannot yet: ${failing[0]!.job.toLowerCase()}.`, label: "Fix", target: "checks" }
    : !state.clans.length
      ? {
          text: `**Add a clan**\n${guildRostersAvailable(panel.guildId) ? "Reports and rosters need" : "Reports need"} one.`,
          label: "Add",
          target: "add-clans",
        }
      : canIntroduce && !state.introPostedAt
        ? { text: "**Your members haven't met Dusk yet**\nPost a short introduction.", label: "Write it", target: "intro" }
        : hidden
          ? { text: `⚠️ **${clanLabel(state, hidden.tag)} has a private war log**\nIts wars are not tracked.`, label: "Details", target: "checks" }
          : null;
  panel.next = next?.target ?? null;
  return views.hubView(id, {
    guildName: guild.name, state, next, problems: failing.length, canIntroduce, economy, notice,
    announce: state.features.includes("ann"),
  });
}

async function screenView(
  context: Context,
  state: GuildSetupState,
  id: views.ControlId,
  notice: string | null,
): Promise<ContainerBuilder> {
  const { panel, guild, coc } = context;
  const first = onboarding(state);
  const rosters = guildRostersAvailable(panel.guildId);
  const announce = state.features.includes("ann");
  switch (panel.screen) {
    case "start":
      return views.startView(id, { guildName: guild.name, economy: await economyAvailable(panel.guildId, false), rosters, notice });
    case "noclan":
      return views.noClanView(id, { rosters, announce, notice });
    case "preview":
      return views.previewView(id, { pending: panel.pending, notFound: panel.missing, onboarding: first, notice });
    case "notfound":
      return views.notFoundView(id, { missing: panel.missing, listed: panel.listed });
    case "apidown":
      return views.apiDownView(id);
    case "capacity":
      return views.capacityView(id, { guildName: guild.name, rosters, announce });
    case "clans":
      return views.clansView(id, { clans: await listedClans(state), onboarding: first, notice });
    case "clan":
    case "remove": {
      const clan = state.clans.find((entry) => entry.clanTag === panel.clanTag);
      if (!clan) {
        panel.screen = "clans";
        return views.clansView(id, { clans: await listedClans(state), onboarding: first, notice });
      }
      const found = await readClan(coc, clan.clanTag);
      const profile = found.status === "found" ? found.clan : null;
      return panel.screen === "remove"
        ? views.removeClanView(id, { name: profile?.name ?? clan.name ?? clan.clanTag })
        : views.clanView(id, {
            clan: { ...clan, profile, held: (await heldClans())(panel.guildId, clan.clanTag) },
            serverFeatures: state.features, rosters, notice,
          });
    }
    case "features":
      return views.featuresView(id, { state, onboarding: first, rosters, notice });
    case "channels": {
      // Discord refuses a menu preselecting a role that was deleted.
      const deleted = state.leaderRoleId !== null && guild.roles?.cache.has(state.leaderRoleId) === false;
      return views.channelsView(id, { state: deleted ? { ...state, leaderRoleId: null } : state, onboarding: first, rosters, notice });
    }
    case "checks":
      return views.checksView(id, { checks: await setupChecks(context, state), onboarding: first });
    case "review": {
      const [server, lookups] = await Promise.all([
        checkServerPermissions(guild),
        runningClans(state).then((running) => lookupAll(coc, running, false)),
      ]);
      const failing = server.filter((check) => !check.ok);
      const waiting = [
        ...failing.map((check) => `Dusk is missing a permission to ${check.job.toLowerCase()}`),
        ...privateWarLogs(lookups).map((lookup) => `${clanLabel(state, lookup.tag)} wars: the war log is private`),
      ];
      return views.reviewView(id, { state, waiting, problems: waiting.length > 0, rosters, notice });
    }
    case "live": {
      const listed = (await runningClans(state)).clans[0];
      let clan = null;
      if (listed) {
        const found = await readClan(coc, listed.clanTag);
        const profile = found.status === "found" ? found.clan : null;
        clan = {
          name: profile?.name ?? listed.name ?? listed.clanTag,
          line: await liveWarLine(coc, listed.clanTag, profile?.warLogPublic ?? null),
          members: profile?.members ?? null,
          badgeUrl: profile?.badgeUrl ?? null,
        };
      }
      const actions = guildIntroActions(panel.guildId);
      return views.liveView(id, { guildName: guild.name, clan, canIntroduce: actions.link || actions.todo });
    }
    case "saved":
      return views.savedView(id);
    case "intro":
      return views.introEditorView(id, {
        message: guildIntroText(panel.guildId, state),
        channelId: panel.introChannelId,
        canPost: Boolean(panel.introChannelId) && !panel.introProblem,
        problem: panel.introProblem,
        notice,
      });
    case "introposted":
      return views.introPostedView(id, { channelId: panel.introChannelId! });
    case "hub":
      return hubScreen(context, state, id, notice);
  }
}

async function draw(context: Context, notice: string | null = null): Promise<void> {
  const { panel } = context;
  const state = await guildSetupService.read(panel.guildId);
  const revision = panel.revision + 1;
  const id: views.ControlId = (action) => `${PREFIX}${panel.id}:${revision}:${action}`;
  const box = await screenView(context, state, id, notice);
  panel.revision = revision;
  panel.fingerprint = fingerprint(state);
  panel.expiresAt = Date.now() + PANEL_TTL_MS;
  await context.edit({ flags: MessageFlags.IsComponentsV2, components: [box], allowedMentions: { parse: [] } });
}

/** Move to a screen, remembering the onboarding step so any administrator can carry on from it. */
async function show(context: Context, screen: Screen, notice: string | null = null): Promise<void> {
  context.panel.screen = screen;
  if ((SETUP_STEPS as readonly string[]).includes(screen)) {
    const state = await guildSetupService.read(context.panel.guildId);
    if (onboarding(state) && state.step !== screen) {
      await guildSetupService.saveStep(context.panel.guildId, screen as SetupStep);
    }
  }
  await draw(context, notice);
}

/** Commands follow these choices; the save stands whether or not Discord accepts the sync. */
function resyncCommands(guild: Guild): void {
  void resyncAdditionalGuildCommands(guild).catch((error) => {
    console.warn(`[guild-setup] event=command_resync_failed guild=${guild.id} error=${formatError(error)}`);
  });
}

async function turnOn(context: Context, then: Screen): Promise<void> {
  const { guild, client } = context;
  const result = await guildSetupService.turnOn(guild.id);
  if (result === "invalid_guild") return show(context, "review", "Dusk could not turn on here.");
  void hooks.turnedOn?.(client, guild.id).catch((error) => {
    console.warn(`[guild-setup] event=turned_on_hook_failed guild=${guild.id} error=${formatError(error)}`);
  });
  // A waitlisted server finished setup too, so it gets the full list.
  resyncCommands(guild);
  if (result === "waitlisted") return show(context, "capacity");
  await show(context, then);
}

async function lookUpTags(context: Context, tags: string[]): Promise<void> {
  const { panel, coc } = context;
  const state = await guildSetupService.read(panel.guildId);
  const listed = new Set(state.clans.map((clan) => clan.clanTag));
  const wanted = tags.map((tag) => ({ typed: tag, tag: normalizeClashTagWithHash(tag) }));
  const fresh = [...new Set(wanted.flatMap(({ tag }) => (tag && !listed.has(tag) ? [tag] : [])))];
  const unreadable = [...new Set(wanted.flatMap(({ tag, typed }) => (tag ? [] : [views.plain(typed, 20)])))];
  if (state.clans.length + fresh.length > GUILD_CLAN_LIMIT) {
    return draw(context, `A server can have up to ${GUILD_CLAN_LIMIT} clans.`);
  }
  const lookups = await Promise.all(fresh.map((tag) => lookupClan(coc, tag)));
  if (lookups.some((lookup) => lookup.status === "unavailable")) {
    panel.pendingTags = tags;
    return show(context, "apidown");
  }
  const chosen = new Map(panel.pending.map((clan) => [clan.tag, clan.type]));
  panel.pendingTags = tags;
  panel.pending = lookups.flatMap((lookup) =>
    lookup.status === "found" ? [{ ...lookup.clan, type: chosen.get(lookup.tag) ?? null }] : [],
  );
  panel.missing = [...unreadable, ...lookups.flatMap((lookup) => (lookup.status === "not_found" ? [lookup.tag] : []))];
  panel.listed = [...new Set(wanted.flatMap(({ tag }) => (tag && listed.has(tag) ? [tag] : [])))];
  await show(context, panel.pending.length ? "preview" : "notfound");
}

async function addPending(context: Context): Promise<void> {
  const { panel, guild } = context;
  if (!panel.pending.length || panel.pending.some((clan) => !clan.type)) return draw(context, "Pick a type for each clan first.");
  const refused: string[] = [];
  for (const clan of panel.pending) {
    const result = await guildClanService.add({ guildId: guild.id, clanTag: clan.tag, name: clan.name, type: clan.type! });
    if (result === "limit_reached") refused.push(`${views.plain(clan.name)} was not added: a server can have up to ${GUILD_CLAN_LIMIT} clans.`);
    if (result === "capacity_full") refused.push(`${views.plain(clan.name)} was not added: clan tracking is full right now.`);
  }
  panel.pending = [];
  panel.pendingTags = [];
  panel.typed = "";
  if (!onboarding(await guildSetupService.read(guild.id))) resyncCommands(guild);
  await show(context, "clans", refused.join("\n") || null);
}

/** Actions that save something, refused when the saved state moved since the screen was drawn. */
const WRITES = new Set(["add", "clan-type", "clan-features", "remove-yes", "features", "role", "turnon", "finish-noclan", "post"]);

async function act(context: Context, action: string, values: string[]): Promise<void> {
  const { panel, guild } = context;
  const guildId = guild.id;
  const state = await guildSetupService.read(guildId);
  if (WRITES.has(action) && fingerprint(state) !== panel.fingerprint) {
    return draw(context, "Something changed since this screen was shown. Check it and choose again.");
  }
  const [verb, type, index] = action.split(":");
  if (verb === "type") {
    const clan = panel.pending[Number(index)];
    if (clan && (type === "COMPETITIVE" || type === "FWA")) clan.type = type;
    return draw(context);
  }
  const afterFeatures = (next: GuildSetupState): Screen => (views.usesLeaderRole(next) ? "channels" : "review");
  switch (action) {
    case "no-clan":
      return show(context, state.clans.length ? "clans" : "noclan");
    case "finish-noclan":
      return turnOn(context, "hub");
    case "cancel":
      panel.pending = [];
      return show(context, state.clans.length ? "clans" : "start");
    case "add":
      return addPending(context);
    case "retry":
      return lookUpTags(context, panel.pendingTags);
    case "later":
      return show(context, "saved");
    case "resume":
      return show(context, resumeScreen(state));
    case "hub":
      return show(context, "hub");
    case "back-clans":
      return show(context, "clans");
    case "back-features":
      return show(context, "features");
    case "continue":
      return show(
        context,
        panel.screen === "clans" ? "features" : panel.screen === "features" ? afterFeatures(state) : "review",
      );
    case "back":
      return show(context, views.usesLeaderRole(state) ? "channels" : "features");
    case "checks":
      return show(context, "checks");
    case "recheck":
      return draw(context);
    case "checks-done":
      return show(context, onboarding(state) ? "review" : "hub");
    case "pick":
      panel.clanTag = values[0] ?? null;
      return show(context, "clan");
    case "clan-type": {
      const clan = state.clans.find((entry) => entry.clanTag === panel.clanTag);
      const chosen = values[0] as GuildClanType;
      if (clan && (chosen === "COMPETITIVE" || chosen === "FWA")) {
        await guildClanService.add({ guildId, clanTag: clan.clanTag, name: clan.name, type: chosen });
        if (!onboarding(state)) resyncCommands(guild);
      }
      return draw(context);
    }
    case "clan-features": {
      const clan = state.clans.find((entry) => entry.clanTag === panel.clanTag);
      if (clan) {
        const offered = views.offeredClanFeatures(state.features, clan.type);
        await guildSetupService.saveClanFeatures(guildId, clan.clanTag, values as GuildFeature[], offered);
        if (!onboarding(state)) resyncCommands(guild);
      }
      return draw(context);
    }
    case "remove":
      return show(context, "remove");
    case "remove-no":
      return show(context, "clan");
    case "remove-yes":
      if (panel.clanTag) await guildClanService.remove({ guildId, clanTag: panel.clanTag });
      if (!onboarding(state)) resyncCommands(guild);
      return show(context, "clans");
    case "features":
      await guildSetupService.saveFeatures(guildId, GUILD_FEATURES.filter((feature) => values.includes(feature)));
      if (!onboarding(state)) resyncCommands(guild);
      return draw(context);
    case "role": {
      const roleId = values[0] ?? null;
      if (roleId === guildId) return draw(context, "Everyone cannot be the leader role. Pick another role.");
      await guildSetupService.saveLeaderRole(guildId, roleId);
      resyncCommands(guild);
      return draw(context);
    }
    case "turnon":
      return turnOn(context, "live");
    case "next":
      if (panel.next === "add-clans") return show(context, "clans");
      return show(context, panel.next ?? "hub");
    case "menu": {
      const chosen = values[0];
      if (chosen === "clans" || chosen === "features" || chosen === "channels" || chosen === "checks" || chosen === "intro") {
        return show(context, chosen);
      }
      return draw(context);
    }
    case "intro":
      panel.introChannelId = null;
      panel.introProblem = null;
      return show(context, "intro");
    case "channel": {
      panel.introChannelId = values[0] ?? null;
      const check = panel.introChannelId ? await checkChannelPosting(guild, panel.introChannelId) : null;
      panel.introProblem = check && !check.ok ? check : null;
      return draw(context);
    }
    case "post": {
      const channelId = panel.introChannelId;
      if (!channelId || state.status !== "on") return draw(context);
      const check = await checkChannelPosting(guild, channelId);
      if (!check.ok) {
        panel.introProblem = check;
        return draw(context);
      }
      const channel = await guild.channels.fetch(channelId).catch(() => null);
      if (!channel?.isTextBased()) return draw(context, "Pick a text channel.");
      try {
        await channel.send(guildIntroMessage(guildId, state));
      } catch (error) {
        console.warn(`[guild-setup] event=intro_post_failed guild=${guildId} error=${formatError(error)}`);
        return draw(context, "Dusk could not post there. Check the channel, or pick another one.");
      }
      await guildSetupService.recordIntroPosted(guildId);
      return show(context, "introposted");
    }
    default:
      return draw(context);
  }
}

function tagModal(customId: string, typed: string): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId(TAGS_FIELD)
    .setLabel("Clan tags")
    .setPlaceholder("Up to 5, separated by spaces. Find a tag on the clan page in the game.")
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(100);
  if (typed) input.setValue(typed.slice(0, 100));
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle("Add clans")
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
}

async function fail(context: Context, error: unknown): Promise<void> {
  console.error(`[guild-setup] event=panel_failed guild=${context.panel.guildId} error=${formatError(error)}`);
  const message = "Dusk could not complete that. Try again, or run `/dusk setup`.";
  await draw(context, message).catch(async () => {
    await context
      .edit({ flags: MessageFlags.IsComponentsV2, components: [views.errorView(message)], allowedMentions: { parse: [] } })
      .catch(() => undefined);
  });
}

/** Opens a private panel for an already-checked administrator, as the reply to a command or the welcome button. */
async function openPanel(
  interaction: {
    id: string;
    user: { id: string };
    guild: Guild;
    client: Client;
    deferReply: (options: { flags: number }) => Promise<unknown>;
    editReply: Context["edit"];
  },
  coc: CoCService,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  const panel = newPanel(interaction.id, interaction.guild.id, interaction.user.id);
  const context: Context = {
    panel, guild: interaction.guild, client: interaction.client, coc,
    edit: (payload) => interaction.editReply(payload),
  };
  try {
    const state = await guildSetupService.read(panel.guildId);
    const screen = resumeScreen(state);
    const returning = screen !== "hub" && state.clans.length
      ? `Welcome back. You added ${state.clans.map((clan) => views.plain(clan.name ?? clan.clanTag)).join(", ")}.`
      : null;
    panel.screen = screen;
    await show(context, screen, returning);
  } catch (error) {
    await fail(context, error);
  }
}

/** `/dusk setup` outside `GUILD_ID`. */
export async function runGuildSetup(interaction: ChatInputCommandInteraction, coc: CoCService): Promise<void> {
  if (!interaction.guild || !isAdministrator(interaction)) {
    await interaction.reply(needsAdministrator());
    return;
  }
  await openPanel(interaction as ChatInputCommandInteraction & { guild: Guild }, coc);
}

const reply = async (interaction: Interaction, content: string) => {
  if ("reply" in interaction) await interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
};

/** Every `guild-setup:` button, select menu and form. */
export async function handleGuildSetupInteraction(interaction: Interaction, coc: CoCService): Promise<void> {
  if (!("customId" in interaction) || !("deferUpdate" in interaction) || !interaction.guild) return;
  if (!isAdministrator(interaction)) {
    await interaction.reply(needsAdministrator());
    return;
  }
  const { customId, guild, user } = interaction;
  if (guild.id === String(process.env.GUILD_ID ?? "").trim()) return reply(interaction, "Use `/dusk setup` in this server.");
  if (customId === OPEN_ID) {
    await openPanel(interaction as typeof interaction & { guild: Guild; editReply: Context["edit"] }, coc);
    return;
  }
  const [, panelId = "", revision, ...rest] = customId.split(":");
  const action = rest.join(":");
  const panel = panels.get(panelId);
  if (!panel || panel.expiresAt <= Date.now()) {
    return reply(interaction, "This setup panel expired. Run `/dusk setup` to carry on where you stopped.");
  }
  if (panel.guildId !== guild.id || panel.userId !== user.id) {
    return reply(interaction, "This panel belongs to someone else. Run `/dusk setup` for your own.");
  }
  if (Number(revision) !== panel.revision) {
    return reply(interaction, "This screen is out of date. Use the newest one, or run `/dusk setup` again.");
  }
  if (panel.busy) return reply(interaction, "Still working on your last step. Try again in a moment.");

  // A form must be the first response, so it opens from the panel alone.
  if (interaction.isButton() && (action === "add-clans" || (action === "next" && panel.next === "add-clans"))) {
    await interaction.showModal(tagModal(`${PREFIX}${panel.id}:${panel.revision}:tags`, panel.typed));
    return;
  }

  const context: Context = {
    panel, guild, client: interaction.client, coc,
    edit: (payload) => interaction.editReply(payload),
  };
  panel.busy = true;
  try {
    // The economy panel replies for itself, so this click is left for it to answer.
    if (interaction.isStringSelectMenu() && action === "menu" && interaction.values[0] === "economy") {
      if (await economyAvailable(guild.id, true)) await hooks.openEconomyPanel?.(interaction as any);
      else await reply(interaction, "Duskits settings are not available here.");
      return;
    }
    if (interaction.isButton() && action === "economy") {
      if (await economyAvailable(guild.id, false)) await hooks.openEconomyPanel?.(interaction as any);
      else await reply(interaction, "Duskits settings are not available here.");
      return;
    }
    await interaction.deferUpdate();
    try {
      if (interaction.isModalSubmit()) {
        if (action !== "tags") return;
        panel.typed = interaction.fields.getTextInputValue(TAGS_FIELD).trim();
        const tags = panel.typed.split(/[\s,]+/).filter(Boolean);
        if (!tags.length) return await draw(context, "Enter at least one clan tag.");
        await lookUpTags(context, tags);
        return;
      }
      await act(context, action, "values" in interaction ? (interaction.values as string[]) : []);
    } catch (error) {
      await fail(context, error);
    }
  } finally {
    panel.busy = false;
  }
}
