import {
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  ContainerBuilder,
  MessageFlags,
  StringSelectMenuInteraction,
} from "discord.js";
import { Command } from "../Command";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { resolveCompetitiveLeagueBadgeMap, formatCompetitiveLeagueBadge } from "../helper/competitiveLeagueBadge";
import { formatError } from "../helper/formatError";
import { LINK_ACCOUNTS_URL } from "../helper/personalUse";
import { managedStage } from "../services/platformPolicy/activePolicy";
import { resolveTownHallEmojiMap } from "../helper/townHallEmoji";
import { emojiResolverService } from "../services/emoji/EmojiResolverService";
import {
  listOwnedAccounts,
  loadLivePlayer,
  loadProfileHistory,
  loadProfileStats,
  loadLastObservedActivity,
  loadProfileTodo,
  loadProfileWeight,
  type LivePlayer,
  type OwnedAccount,
} from "../services/AccountProfileDataService";
import {
  ACCOUNT_PROFILE_ID_PREFIX,
  buildBuildingsPage,
  buildFailedPage,
  buildHistoryPage,
  buildOverviewPage,
  buildStatsPage,
  buildTodoPage,
  buildUnitsPage,
  buildUnlinkedPage,
  pagesFor,
  parseProfileCustomId,
  summarizeLeftToDo,
  tabsFor,
  type OverviewModel,
  type ProfileContext,
  type ProfileFrame,
  type ProfilePage,
  type ProgressionTab,
} from "../services/AccountProfileViewService";
import type { CoCService } from "../services/CoCService";
import { memberLiveReads } from "../services/LiveReadAdmission";
import { markCommandAnsweredWithError } from "../services/telemetry/context";
import { playerCurrentService } from "../services/PlayerCurrentService";
import { isAuthoritativeLivePlayerCurrentSource, isPlayerCurrentStaleForSignup } from "../services/PlayerCurrentFreshness";

export function accountProfileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const stage = managedStage("personal-account");
  if (stage) return stage !== "off";
  return ["1", "true", "yes", "on", "enabled"].includes((env.DUSK_ACCOUNT_PROFILE_ENABLED ?? "").trim().toLowerCase());
}

/** `/accounts` registers here so its list keeps its buttons while a profile opened from it is in use. */
export const accountsListKeepAlive = new Map<string, () => void>();

type ProfileInteraction = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;
type CurrentRow = Awaited<ReturnType<typeof playerCurrentService.listPlayerCurrentByTags>> extends Map<string, infer T> ? T : never;

const NOT_ENABLED = "Player profiles are not enabled yet.";

/** Presses seen per profile message, so a slow live check never draws Overview over a page opened since. */
const presses = new Map<string, number>();

/**
 * Purpose: which servers' records this viewer may see for their own accounts. A user-installed use elsewhere, or a
 * DM, still shows the home server's records to its members, and to nobody else.
 */
async function resolveScopes(client: Client, interaction: ProfileInteraction) {
  const homeId = (process.env.GUILD_ID ?? "").trim();
  const owners = interaction.authorizingIntegrationOwners as Record<string, string | undefined> | undefined;
  const installed = interaction.guildId && (!owners || owners["0"] === interaction.guildId) ? interaction.guildId : null;
  const homeMember = Boolean(homeId) && (installed === homeId || Boolean(
    await client.guilds?.cache.get(homeId)?.members.fetch(interaction.user.id).catch(() => null),
  ));
  const recordGuildIds = [...new Set([homeMember ? homeId : null, installed].filter((id): id is string => Boolean(id)))];
  return { recordGuildIds, todoGuildId: installed ?? (homeMember ? homeId : null) };
}

function achievement(current: CurrentRow | undefined, live: LivePlayer | null, name: string): number | null {
  for (const list of [live?.achievements, current?.achievementsJson]) {
    const match = Array.isArray(list)
      ? (list as Array<{ name?: unknown; value?: unknown }>).find((item) => item?.name === name)
      : undefined;
    if (typeof match?.value === "number") return match.value;
  }
  return null;
}

function needsLiveRead(current: CurrentRow | undefined): boolean {
  return !current || !isAuthoritativeLivePlayerCurrentSource(current.lastSource) || isPlayerCurrentStaleForSignup(current, new Date());
}

/** Purpose: application emojis by name, which work in DMs and other servers. Empty when they cannot be read. */
async function resolveProfileIcons(client: Client): Promise<Map<string, string>> {
  const inventory = await emojiResolverService.fetchApplicationEmojiInventory(client).catch(() => null);
  return new Map(inventory?.ok ? [...inventory.snapshot.exactByName].map(([name, emoji]) => [name, emoji.rendered]) : []);
}

type Show = (container: ContainerBuilder) => Promise<unknown>;

/** Purpose: what the game says is left; the stored answer when the live check fails; null when neither loads. */
async function loadLeftToDo(
  client: Client,
  interaction: ProfileInteraction,
  cocService: CoCService,
  discordUserId: string,
  tag: string,
): Promise<string | null> {
  try {
    const scopes = await resolveScopes(client, interaction);
    const todo = await loadProfileTodo({ discordUserId, tag, ...scopes, cocService })
      .catch(() => loadProfileTodo({ discordUserId, tag, ...scopes }));
    return summarizeLeftToDo(todo);
  } catch (err) {
    console.error(`[account-profile] left_to_do failed: ${formatError(err)}`);
    return null;
  }
}

/** Purpose: load only what one page needs and draw it, showing stored data first where it exists. */
async function showPage(input: {
  client: Client;
  interaction: ProfileInteraction;
  cocService: CoCService;
  context: ProfileContext;
  page: ProfilePage;
  tab?: ProgressionTab;
  owned: OwnedAccount[];
  show: Show;
}): Promise<void> {
  const { client, interaction, cocService, context, page, owned, show } = input;
  const { tag, mode } = context;
  const own = mode === "o";
  const reads = memberLiveReads(context.requesterId);
  const [current, townHalls] = await Promise.all([
    playerCurrentService.listPlayerCurrentByTags([tag]).then((rows) => rows.get(tag)),
    resolveTownHallEmojiMap(client),
  ]);
  // A tag Dusk has never seen is named from the game instead.
  const unseen = current ? null : await loadLivePlayer(cocService, tag, reads);
  const townHall = current?.townHall ?? unseen?.townHallLevel ?? null;
  const frame: ProfileFrame = {
    context,
    identity: {
      name: current?.playerName ?? unseen?.name ?? owned.find((account) => account.tag === tag)?.name ?? tag,
      tag,
      townHallIcon: (townHall ? townHalls.get(townHall) : null) ?? "",
    },
    page,
    tab: input.tab,
    switchTo: own && !context.origin ? owned : undefined,
  };

  try {
    if (page === "overview") {
      const badges = await resolveCompetitiveLeagueBadgeMap(client);
      const icons = await resolveProfileIcons(client);
      let leftToDo = own ? "checking now" : null;
      const lastSeenAt = own ? await loadLastObservedActivity(tag).catch(() => null) : undefined;
      const model = (live: LivePlayer | null): OverviewModel => {
        const leagueName = (live ? live.leagueTier?.name : current?.leagueName) ?? null;
        const leagueCurrent = Boolean(live) || !needsLiveRead(current);
        const emoji = leagueName ? formatCompetitiveLeagueBadge(leagueName, leagueCurrent, badges) : null;
        return {
          townHall: live?.townHallLevel ?? current?.townHall ?? null,
          expLevel: live?.expLevel ?? current?.expLevel ?? null,
          trophies: live?.trophies ?? current?.trophies ?? null,
          warStars: live?.warStars ?? current?.warStars ?? null,
          leagueName,
          leagueEmoji: emoji && emoji !== leagueName ? emoji : null,
          clanName: live ? live.clan?.name ?? null : current?.currentClanName ?? null,
          clanTag: live ? normalizeClashTagWithHash(live.clan?.tag ?? "") || null : current?.currentClanTag ?? null,
          leftToDo,
          lastSeenAt,
          observedAt: live ? new Date() : current?.lastFetchedAt ?? null,
        };
      };
      if (!current && !unseen) {
        // For a typed tag Dusk has never seen, a typo looks the same as the game not answering; it is not counted.
        if (own || reads.refused) markCommandAnsweredWithError();
        await show(buildFailedPage(frame, reads.refused));
        return;
      }
      const sent = await show(buildOverviewPage(frame, model(unseen), icons)) as { id?: string } | undefined;
      // Stored data is on screen already; check the game and bring it up to date in the same message.
      const messageId = sent?.id ?? "";
      const pressed = presses.get(messageId);
      const refresh = current && needsLiveRead(current);
      const [live, checked] = await Promise.all([
        refresh ? loadLivePlayer(cocService, tag, reads) : null,
        own ? loadLeftToDo(client, interaction, cocService, context.requesterId, tag) : null,
      ]);
      leftToDo = checked;
      if ((own || live) && presses.get(messageId) === pressed) {
        await show(buildOverviewPage(frame, model(live ?? unseen), icons));
      }
      return;
    }

    if (page === "progression") {
      if ((input.tab === "buildings" || input.tab === "other") && own) {
        const { recordGuildIds } = await resolveScopes(client, interaction);
        const data = await loadProfileWeight({
          discordUserId: context.requesterId,
          tag,
          linkedName: owned.find((account) => account.tag === tag)?.name ?? "",
          recordGuildIds,
        });
        await show(buildBuildingsPage(frame, data, await resolveProfileIcons(client)));
        return;
      }
      const [player, icons] = await Promise.all([loadLivePlayer(cocService, tag, reads), resolveProfileIcons(client)]);
      await show(buildUnitsPage(frame, player, icons, reads.refused));
      return;
    }

    // Everything below is private to the owner, apart from the public figures on Stats.
    if (page === "todo" && own) {
      const scopes = await resolveScopes(client, interaction);
      const todo = await loadProfileTodo({ discordUserId: context.requesterId, tag, ...scopes, cocService });
      await show(todo ? buildTodoPage(frame, todo, await resolveProfileIcons(client)) : buildUnlinkedPage(context));
      return;
    }
    if (page === "history" && own) {
      const { recordGuildIds } = await resolveScopes(client, interaction);
      await show(buildHistoryPage(frame, await loadProfileHistory({ tag, recordGuildIds })));
      return;
    }
    const scopes = own ? await resolveScopes(client, interaction) : null;
    const [stats, live] = await Promise.all([
      scopes ? loadProfileStats({ tag, recordGuildIds: scopes.recordGuildIds }) : null,
      loadLivePlayer(cocService, tag, reads),
    ]);
    await show(buildStatsPage(frame, {
      stats,
      player: live,
      busy: reads.refused,
      lifetime: {
        donations: achievement(current, live, "Friend in Need"),
        cwlStars: achievement(current, live, "War League Legend"),
      },
    }));
  } catch (err) {
    console.error(`[account-profile] page=${page} failed: ${formatError(err)}`);
    markCommandAnsweredWithError();
    await show(buildFailedPage(frame));
  }
}

const editWith = (interaction: ProfileInteraction): Show => (container) =>
  interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: [container], allowedMentions: { parse: [] } });

/** Purpose: open a linked account from the `/accounts` list as its own private panel over the list. */
export async function openAccountProfileFromAccounts(input: {
  client: Client;
  interaction: StringSelectMenuInteraction;
  cocService: CoCService;
  origin: string;
}): Promise<void> {
  const { client, interaction, cocService, origin } = input;
  const tag = normalizeClashTagWithHash(interaction.values[0] ?? "");
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const owned = await listOwnedAccounts(interaction.user.id);
  if (!owned.some((account) => account.tag === tag)) {
    await interaction.editReply("That linked account is no longer available to you.");
    return;
  }
  await showPage({
    client, interaction, cocService, owned,
    context: { requesterId: interaction.user.id, tag, mode: "o", origin },
    page: "overview",
    show: editWith(interaction),
  });
}

export function isAccountProfileCustomId(customId: string): boolean {
  return customId.startsWith(ACCOUNT_PROFILE_ID_PREFIX);
}

/** Purpose: every profile button and list, checked again each time so it keeps working across restarts. */
export async function handleAccountProfileInteraction(
  client: Client,
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  cocService: CoCService,
): Promise<void> {
  const parsed = parseProfileCustomId(interaction.customId);
  const refuse = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
  if (!parsed) return void (await refuse("This profile control is no longer valid. Run `/account` again."));
  if (parsed.requesterId !== interaction.user.id) {
    return void (await refuse("Only the person who opened this profile can use it. Run `/account` to open your own."));
  }
  if (!accountProfileEnabled()) return void (await refuse(NOT_ENABLED));

  const { action, arg, ...context } = parsed;
  const messageId = interaction.message?.id;
  if (messageId) {
    if (presses.size >= 500) presses.clear();
    presses.set(messageId, (presses.get(messageId) ?? 0) + 1);
  }
  await interaction.deferUpdate();
  if (context.origin) accountsListKeepAlive.get(context.origin)?.();
  if (action === "back") {
    // The list underneath was never replaced, so closing the profile restores its page and view.
    await interaction.deleteReply();
    return;
  }

  const value = ("values" in interaction ? interaction.values?.[0] : "") ?? "";
  if (action === "switch") {
    context.tag = normalizeClashTagWithHash(value);
    context.mode = "o";
  }
  const owned = context.mode === "o" ? await listOwnedAccounts(interaction.user.id) : [];
  const show = editWith(interaction);
  if (context.mode === "o" && !owned.some((account) => account.tag === context.tag)) {
    await show(buildUnlinkedPage(context));
    return;
  }

  const wantedPage = action === "tab" ? "progression" : value as ProfilePage;
  const page = action !== "switch" && pagesFor(context.mode).includes(wantedPage) ? wantedPage : "overview";
  const tabs = tabsFor(context.mode);
  const tab = page === "progression" ? tabs.find((candidate) => candidate === arg) ?? tabs[0] : undefined;
  await showPage({ client, interaction, cocService, context, page, tab, owned, show });
}

export const Account: Command = {
  name: "account",
  description: "Open a player profile",
  options: [
    {
      name: "tag",
      description: "A player tag, or one of your linked accounts",
      type: ApplicationCommandOptionType.String,
      required: false,
      autocomplete: true,
    },
    {
      name: "visibility",
      description: "Show public game profile data in channel or privately",
      type: ApplicationCommandOptionType.String,
      required: false,
      choices: [
        { name: "private", value: "private" },
        { name: "public", value: "public" },
      ],
    },
  ],
  run: async (client: Client, interaction: ChatInputCommandInteraction, cocService: CoCService) => {
    if (!accountProfileEnabled()) {
      await interaction.reply({ content: NOT_ENABLED, flags: MessageFlags.Ephemeral });
      return;
    }
    const raw = interaction.options.getString("tag", false)?.trim() ?? "";
    const isPublic = interaction.options.getString("visibility", false) === "public";
    let tag = raw ? normalizeClashTagWithHash(raw) : "";
    if (raw && !tag) {
      await interaction.reply({ content: "That player tag is not valid.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (isPublic && !tag) {
      await interaction.reply({ content: "Give a `tag` to post a profile publicly.", flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: isPublic ? undefined : MessageFlags.Ephemeral });

    // Public lookups do not read PlayerLink or any private Dusk data for the target tag.
    const owned = isPublic ? [] : await listOwnedAccounts(interaction.user.id);
    tag ||= owned[0]?.tag ?? "";
    if (!tag) {
      await interaction.editReply(`You have no linked accounts yet. [Link one on duskhq.xyz](<${LINK_ACCOUNTS_URL}>), or give a player \`tag\`.`);
      return;
    }
    const mode = isPublic ? "p" : owned.some((account) => account.tag === tag) ? "o" : "x";
    await showPage({
      client, interaction, cocService, owned,
      context: { requesterId: interaction.user.id, tag, mode, origin: null },
      page: "overview",
      show: editWith(interaction),
    });
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused().trim().toLowerCase();
    const owned = await listOwnedAccounts(interaction.user.id).catch(() => []);
    const choices = owned
      .filter((row) => !focused || row.tag.toLowerCase().includes(focused) || row.name.toLowerCase().includes(focused))
      .slice(0, 25)
      .map((row) => ({ name: `${row.name} · ${row.tag}`.slice(0, 100), value: row.tag }));
    await interaction.respond(choices);
  },
};
