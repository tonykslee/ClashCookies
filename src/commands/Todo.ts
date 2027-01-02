import { linkHint } from "../helper/linkHint";
import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
} from "discord.js";
import { Command } from "../Command";
import { formatError } from "../helper/formatError";
import { deliverDiscordEmbedMessages, packDiscordEmbeds, splitDiscordDescriptionLines } from "../helper/discordMessagePacker";
import { interactionFollowupIsEphemeral } from "../helper/discordInteractionVisibility";
import { isPersonalUse, LINK_ACCOUNTS_URL } from "../helper/personalUse";
import { isCwlPeriod } from "../services/AccountProfileLiveService";
import { listPlayerLinksForDiscordUser } from "../services/PlayerLinkService";
import { CoCService } from "../services/CoCService";
import { cocRequestQueueService } from "../services/CoCRequestQueueService";
import { loadPersonalTodoPage } from "../services/PersonalTodoService";
import { cwlStateService } from "../services/CwlStateService";
import {
  bumpTodoRenderCacheGenerationForUser,
  buildTodoPagesForUser,
  invalidateTodoRenderCacheForUser,
  normalizeTodoType,
  TODO_TYPES,
  type TodoSidebarState,
  type TodoType,
} from "../services/TodoService";
import { todoSnapshotService } from "../services/TodoSnapshotService";
import { todoLastViewedTypeService } from "../services/TodoLastViewedTypeService";
import { todoUserUsageService } from "../services/TodoUserUsageService";

const TODO_PAGE_BUTTON_PREFIX = "todo-page";
const TODO_ACCOUNTS_CONTEXT = "accounts";
const TODO_REFRESH_BUTTON_PREFIX = "todo-refresh";
const TODO_EMBED_COLOR_DEFAULT = 0x5865f2;
const TODO_EMBED_COLOR_INCOMPLETE = 0xed4245;
const TODO_EMBED_COLOR_COMPLETE = 0x57f287;
const TODO_GUILD_SCOPE_DM = "dm";
/** Marks a view opened through the member's own install: their own accounts only, and nothing from a server. */
const TODO_SCOPE_PERSONAL = "me";
const TODO_CWL_FIRST_RUN_NOTICE =
  "The first /todo CWL run may take a bit longer while CWL state is refreshed.";
const TODO_INITIAL_REFRESH_TIMEOUT_MS = 3000;
const TODO_REFRESH_ERROR_MESSAGE =
  "Failed to refresh todo data. Please try again.";
const TODO_REFRESH_BUTTON_EMOJI = "🔄";
const TODO_FIRST_USE_WARNING_MESSAGE =
  "First-time `/todo` use may take longer while data is loaded.";
const todoRefreshInFlightByMessageId = new Set<string>();
/** The newest press on each personal view, so an older, slower answer never replaces it. */
const personalLoadByMessageId = new Map<string, symbol>();

type TodoButtonScope = {
  guildScopeId: string;
  requesterUserId: string;
  targetUserId: string;
  fromAccounts?: boolean;
};

type ParsedTodoButtonScope = {
  guildScopeId: string | null;
  requesterUserId: string;
  targetUserId: string;
  type: TodoType;
  fromAccounts?: boolean;
};

type TodoRenderResult =
  | {
      ok: true;
      payload: {
        embeds: EmbedBuilder[];
        components: ActionRowBuilder<ButtonBuilder>[];
      };
    }
  | { ok: false; message: string };
type TodoInitialRefreshOutcome =
  | { status: "refreshed"; durationMs: number }
  | {
      status: "skipped_degraded";
      spacingMs: number;
      penaltyMs: number;
      queueDepth: number;
      interactiveQueueDepth: number;
      backgroundQueueDepth: number;
      inFlight: number;
    }
  | { status: "timeout"; timeoutMs: number }
  | { status: "failed"; error: unknown };

/** Purpose: persist one remembered `/todo` page type without blocking command UX on storage errors. */
async function rememberLastViewedTodoType(input: {
  discordUserId: string;
  type: TodoType;
}): Promise<void> {
  try {
    await todoLastViewedTypeService.setLastViewedType({
      discordUserId: input.discordUserId,
      type: normalizeTodoType(input.type),
    });
  } catch (err) {
    console.error(
      `[todo-last-viewed] set_failed user=${input.discordUserId} type=${input.type} error=${formatError(err)}`,
    );
  }
}

/** Purpose: resolve one remembered `/todo` page type with safe null fallback on read errors. */
async function resolveRememberedTodoType(
  discordUserId: string,
): Promise<TodoType | null> {
  try {
    return await todoLastViewedTypeService.getLastViewedType({ discordUserId });
  } catch (err) {
    console.error(
      `[todo-last-viewed] get_failed user=${discordUserId} error=${formatError(err)}`,
    );
    return null;
  }
}

/** Purpose: rebuild one user's todo snapshots and invalidate stale render cache before rerender. */
async function refreshTodoSnapshotsForDiscordUser(input: {
  discordUserId: string;
  cocService: CoCService;
  includeNonTrackedCwlRefresh?: boolean;
  refreshTrackedCwlStateFirst?: boolean;
}): Promise<void> {
  const links = await listPlayerLinksForDiscordUser({
    discordUserId: input.discordUserId,
  });
  const linkedTags = [...new Set(links.map((row) => row.playerTag))];
  if (linkedTags.length > 0) {
    const refreshInput: Parameters<
      typeof todoSnapshotService.refreshSnapshotsForPlayerTags
    >[0] = {
      playerTags: linkedTags,
      cocService: input.cocService,
    };
    if (input.includeNonTrackedCwlRefresh) {
      refreshInput.includeNonTrackedCwlRefresh = true;
    }
    if (input.refreshTrackedCwlStateFirst) {
      await cwlStateService.refreshTrackedCwlStateForPlayerTags({
        cocService: input.cocService,
        playerTags: linkedTags,
      });
    }
    await todoSnapshotService.refreshSnapshotsForPlayerTags(refreshInput);
    bumpTodoRenderCacheGenerationForUser(input.discordUserId);
  }
  invalidateTodoRenderCacheForUser(input.discordUserId);
}

/** Purpose: resolve one bounded `/todo` startup refresh timeout to avoid slow startup under upstream pressure. */
function resolveTodoInitialRefreshTimeoutMs(): number {
  const configured = Number(
    process.env.TODO_INITIAL_REFRESH_TIMEOUT_MS ?? TODO_INITIAL_REFRESH_TIMEOUT_MS,
  );
  if (!Number.isFinite(configured) || configured <= 0) {
    return TODO_INITIAL_REFRESH_TIMEOUT_MS;
  }
  return Math.max(250, Math.trunc(configured));
}

/** Purpose: prefer snapshot-first render and only attempt live refresh with bounded wait when queue pressure is healthy. */
async function tryBoundedInitialTodoRefresh(input: {
  discordUserId: string;
  cocService: CoCService;
  includeNonTrackedCwlRefresh?: boolean;
  refreshTrackedCwlStateFirst?: boolean;
}): Promise<TodoInitialRefreshOutcome> {
  const queueStatus = cocRequestQueueService.getStatus();
  if (queueStatus.degraded) {
    return {
      status: "skipped_degraded",
      spacingMs: queueStatus.spacingMs,
      penaltyMs: queueStatus.penaltyMs,
      queueDepth: queueStatus.queueDepth,
      interactiveQueueDepth: queueStatus.interactiveQueueDepth,
      backgroundQueueDepth: queueStatus.backgroundQueueDepth,
      inFlight: queueStatus.inFlight,
    };
  }

  const timeoutMs = resolveTodoInitialRefreshTimeoutMs();
  const startedAtMs = Date.now();
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const refreshPromise = refreshTodoSnapshotsForDiscordUser({
    discordUserId: input.discordUserId,
    cocService: input.cocService,
    includeNonTrackedCwlRefresh: input.includeNonTrackedCwlRefresh,
    refreshTrackedCwlStateFirst: input.refreshTrackedCwlStateFirst,
  })
    .then(
      (): TodoInitialRefreshOutcome => ({
        status: "refreshed",
        durationMs: Date.now() - startedAtMs,
      }),
    )
    .catch(
      (error): TodoInitialRefreshOutcome => ({
        status: "failed",
        error,
      }),
    );

  const timeoutPromise = new Promise<TodoInitialRefreshOutcome>((resolve) => {
    timeoutHandle = setTimeout(() => {
      resolve({
        status: "timeout",
        timeoutMs,
      });
    }, timeoutMs);
  });

  const outcome = await Promise.race([refreshPromise, timeoutPromise]);
  if (timeoutHandle) {
    clearTimeout(timeoutHandle);
  }
  return outcome;
}

/** Purpose: build one stable guild scope token from guild-id or DM context. */
function resolveTodoGuildScopeId(guildId: string | null | undefined): string {
  const normalized = String(guildId ?? TODO_GUILD_SCOPE_DM).trim();
  return normalized.length > 0 ? normalized : TODO_GUILD_SCOPE_DM;
}

/** Purpose: validate that one parsed guild scope still matches the interaction guild. */
function isTodoGuildScopeMismatch(
  parsedGuildScopeId: string | null,
  interaction: Pick<ButtonInteraction, "guildId" | "authorizingIntegrationOwners">,
): boolean {
  // A personal view stays usable wherever the member's install works, and never turns into a server view.
  const personalView = parsedGuildScopeId === TODO_SCOPE_PERSONAL;
  if (personalView || isPersonalUse(interaction)) return personalView !== isPersonalUse(interaction);
  if (!parsedGuildScopeId) return false;
  return parsedGuildScopeId !== resolveTodoGuildScopeId(interaction.guildId);
}

/** Purpose: build one stable todo-page button custom-id. */
export function buildTodoPageButtonCustomId(
  userId: string,
  type: TodoType,
): string;
export function buildTodoPageButtonCustomId(
  input: TodoButtonScope & { type: TodoType },
): string;
export function buildTodoPageButtonCustomId(
  inputOrUserId: (TodoButtonScope & { type: TodoType }) | string,
  maybeType?: TodoType,
): string {
  if (typeof inputOrUserId === "string") {
    const userId = inputOrUserId;
    const type = normalizeTodoType(maybeType);
    return `${TODO_PAGE_BUTTON_PREFIX}:${userId}:${type}`;
  }
  const guildScopeId = resolveTodoGuildScopeId(inputOrUserId.guildScopeId);
  return `${TODO_PAGE_BUTTON_PREFIX}:${guildScopeId}:${inputOrUserId.requesterUserId}:${inputOrUserId.targetUserId}:${normalizeTodoType(inputOrUserId.type)}${inputOrUserId.fromAccounts ? ":accounts" : ""}`;
}

/** Purpose: build one stable todo-refresh button custom-id for targeted snapshot rebuild. */
export function buildTodoRefreshButtonCustomId(
  input: TodoButtonScope & { type: TodoType },
): string {
  const guildScopeId = resolveTodoGuildScopeId(input.guildScopeId);
  return `${TODO_REFRESH_BUTTON_PREFIX}:${guildScopeId}:${input.requesterUserId}:${input.targetUserId}:${normalizeTodoType(input.type)}${input.fromAccounts ? ":accounts" : ""}`;
}

/** Purpose: guard whether a button custom-id belongs to `/todo` paging. */
export function isTodoPageButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${TODO_PAGE_BUTTON_PREFIX}:`);
}

/** Purpose: guard whether a button custom-id belongs to `/todo` refresh. */
export function isTodoRefreshButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${TODO_REFRESH_BUTTON_PREFIX}:`);
}

/** Open the existing todo renderer from a self-owned account view, always privately. */
export async function openSelfTodoFromAccounts(input: {
  interaction: ButtonInteraction;
  cocService: CoCService;
  targetDiscordUserId: string;
  selectedType?: TodoType | null;
}): Promise<void> {
  const { interaction } = input;
  if (interaction.user.id !== input.targetDiscordUserId) {
    await interaction.reply({ ephemeral: true, content: "This To-do action is only available for your own accounts." });
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  const selectedType = normalizeTodoType(input.selectedType);
  const scope = {
    guildScopeId: resolveTodoGuildScopeId(interaction.guildId),
    requesterUserId: interaction.user.id,
    targetUserId: input.targetDiscordUserId,
    fromAccounts: true,
  };
  const result = await buildTodoRenderResult({ cocService: input.cocService, selectedType, scope });
  if (!result.ok) {
    await interaction.editReply({
      content: result.message,
      components: [buildTodoAccountsBackRow(scope)],
    });
    return;
  }
  await deliverTodoPayload(interaction, result.payload);
}

/** Purpose: parse todo-page button custom-id with requester/target scope and page type. */
function parseTodoPageButtonCustomId(
  customId: string,
): ParsedTodoButtonScope | null {
  const parts = String(customId ?? "").split(":");
  if (parts[0] !== TODO_PAGE_BUTTON_PREFIX) return null;

  if (parts.length === 3) {
    const requesterUserId = parts[1]?.trim() ?? "";
    if (!requesterUserId) return null;
    return {
      guildScopeId: null,
      requesterUserId,
      targetUserId: requesterUserId,
      type: normalizeTodoType(parts[2]),
    };
  }

  const fromAccounts = parts.length === 6 && parts[5] === TODO_ACCOUNTS_CONTEXT;
  if (parts.length !== 5 && !fromAccounts) return null;
  const guildScopeId = resolveTodoGuildScopeId(parts[1]);
  const requesterUserId = parts[2]?.trim() ?? "";
  const targetUserId = parts[3]?.trim() ?? "";
  if (!requesterUserId || !targetUserId) return null;
  return {
    guildScopeId,
    requesterUserId,
    targetUserId,
    type: normalizeTodoType(parts[4]),
    fromAccounts,
  };
}

/** Purpose: parse todo-refresh button custom-id with requester/target scope and selected page type. */
function parseTodoRefreshButtonCustomId(
  customId: string,
): ParsedTodoButtonScope | null {
  const parts = String(customId ?? "").split(":");
  const fromAccounts = parts.length === 6 && parts[5] === TODO_ACCOUNTS_CONTEXT;
  if ((parts.length !== 5 && !fromAccounts) || parts[0] !== TODO_REFRESH_BUTTON_PREFIX) return null;
  const guildScopeId = resolveTodoGuildScopeId(parts[1]);
  const requesterUserId = parts[2]?.trim() ?? "";
  const targetUserId = parts[3]?.trim() ?? "";
  if (!requesterUserId || !targetUserId) return null;
  return {
    guildScopeId,
    requesterUserId,
    targetUserId,
    type: normalizeTodoType(parts[4]),
    fromAccounts,
  };
}

/** Close the private panel; the original Accounts message was never replaced. */
function buildTodoAccountsBackRow(scope: TodoButtonScope, disabled = false): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${TODO_PAGE_BUTTON_PREFIX}:${scope.guildScopeId}:${scope.requesterUserId}:${scope.targetUserId}:back:${TODO_ACCOUNTS_CONTEXT}`)
      .setLabel("Back to Accounts")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );
}

/** Purpose: build todo page-switch buttons with active page highlight. */
function buildTodoComponentRows(
  scope: TodoButtonScope,
  activeType: TodoType,
  options?: { refreshing?: boolean },
): ActionRowBuilder<ButtonBuilder>[] {
  const pagingButtons = TODO_TYPES.map((type) =>
    new ButtonBuilder()
      .setCustomId(
        buildTodoPageButtonCustomId({
          guildScopeId: scope.guildScopeId,
          requesterUserId: scope.requesterUserId,
          targetUserId: scope.targetUserId,
          fromAccounts: scope.fromAccounts,
          type,
        }),
      )
      .setLabel(type)
      .setStyle(type === activeType ? ButtonStyle.Primary : ButtonStyle.Secondary),
  );
  const refreshButton = new ButtonBuilder()
    .setCustomId(
      buildTodoRefreshButtonCustomId({
        guildScopeId: scope.guildScopeId,
        requesterUserId: scope.requesterUserId,
        targetUserId: scope.targetUserId,
        fromAccounts: scope.fromAccounts,
        type: activeType,
      }),
    )
    .setStyle(ButtonStyle.Secondary);
  if (options?.refreshing) {
    refreshButton
      .setLabel("Refreshing")
      .setEmoji("⏳")
      .setDisabled(true);
  } else {
    refreshButton.setEmoji(TODO_REFRESH_BUTTON_EMOJI);
  }

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(pagingButtons),
    new ActionRowBuilder<ButtonBuilder>().addComponents(refreshButton),
    ...(scope.fromAccounts ? [buildTodoAccountsBackRow(scope, options?.refreshing)] : []),
  ];
}

/** Purpose: name one page, also used to tell which page a message shows. */
const buildTodoTitle = (type: TodoType): string => `Todo - ${type}`;

/** Purpose: build one todo embed for the selected page type. */
export function buildTodoEmbeds(input: {
  selectedType: TodoType;
  linkedPlayerCount: number;
  pageText: string;
  sidebarState: TodoSidebarState;
}): EmbedBuilder[] | null {
  const pageIndex = TODO_TYPES.indexOf(input.selectedType);
  const safeIndex = pageIndex >= 0 ? pageIndex : 0;
  const split = splitDiscordDescriptionLines((input.pageText || "No todo rows available.").split("\n"));
  if (!split.ok) return null;
  return split.descriptions.map((description, index) => {
    const embed = new EmbedBuilder()
      .setColor(resolveTodoEmbedColor(input.sidebarState))
      .setDescription(description);
    if (index === 0) embed.setTitle(buildTodoTitle(input.selectedType));
    if (index === split.descriptions.length - 1) {
      embed.setFooter({
        text: `Page ${safeIndex + 1}/${TODO_TYPES.length} - Linked players: ${input.linkedPlayerCount}`,
      });
    }
    return embed;
  });
}

async function deliverTodoPayload(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  payload: { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] },
  content: string | null = null,
  updateFirst = false,
): Promise<void> {
  const packed = packDiscordEmbeds(payload.embeds, content ?? undefined);
  // A button that has not been answered yet puts the first page into its own message.
  const respond = (first: object) =>
    updateFirst && "update" in interaction ? interaction.update(first) : interaction.editReply(first);
  if (!packed.ok) {
    await respond({ content: `todo_render_overflow: ${packed.reason}.`, embeds: [], components: payload.components });
    return;
  }
  await deliverDiscordEmbedMessages({
    packed,
    ephemeral: interactionFollowupIsEphemeral(interaction),
    components: payload.components,
    sendFirst: ({ ephemeral: _ephemeral, ...first }) => respond({ content: first.content ?? null, ...first }),
    sendFollowup: (followup) => interaction.followUp(followup),
  });
}

/** Purpose: map shared todo sidebar state into deterministic embed colors for command render. */
function resolveTodoEmbedColor(sidebarState: TodoSidebarState): number {
  if (sidebarState === "incomplete") return TODO_EMBED_COLOR_INCOMPLETE;
  if (sidebarState === "complete") return TODO_EMBED_COLOR_COMPLETE;
  return TODO_EMBED_COLOR_DEFAULT;
}

/** Purpose: build a rendered todo response payload for one selected page type. */
async function buildTodoRenderResult(input: {
  cocService: CoCService;
  selectedType: TodoType;
  scope: TodoButtonScope;
}): Promise<TodoRenderResult> {
  if (input.scope.guildScopeId === TODO_SCOPE_PERSONAL) return buildPersonalTodoRenderResult(input);
  const pages = await buildTodoPagesForUser({
    discordUserId: input.scope.targetUserId,
    guildScopeId: input.scope.guildScopeId,
    cocService: input.cocService,
  });
  if (pages.linkedPlayerCount <= 0) {
    return {
      ok: false,
      message:
        `no_linked_tags: no linked player tags found for your Discord account. Use ${linkHint(input.scope.guildScopeId)} first.`,
    };
  }

  const normalizedType = normalizeTodoType(input.selectedType);
  const embeds = buildTodoEmbeds({
    selectedType: normalizedType,
    linkedPlayerCount: pages.linkedPlayerCount,
    pageText: pages.pages[normalizedType],
    sidebarState: pages.sidebarStateByType[normalizedType] ?? "default",
  });
  if (!embeds) return { ok: false, message: "todo_render_overflow: a row exceeds Discord's embed description limit." };
  return {
    ok: true,
    payload: {
      embeds,
      components: buildTodoComponentRows(input.scope, normalizedType),
    },
  };
}

/** Purpose: the same view for a personal install, checked against the game and never against a server. */
async function buildPersonalTodoRenderResult(input: {
  cocService: CoCService;
  selectedType: TodoType;
  scope: TodoButtonScope;
}): Promise<TodoRenderResult> {
  const type = normalizeTodoType(input.selectedType);
  const view = await loadPersonalTodoPage({
    discordUserId: input.scope.requesterUserId,
    type,
    cocService: input.cocService,
  });
  if (view.linkedPlayerCount <= 0) {
    return {
      ok: false,
      message: `You have no linked accounts yet. [Link one on duskhq.xyz](<${LINK_ACCOUNTS_URL}>), then run \`/todo\` again.`,
    };
  }
  const embeds = buildTodoEmbeds({ selectedType: type, linkedPlayerCount: view.linkedPlayerCount, pageText: view.page, sidebarState: view.sidebarState });
  if (!embeds) return { ok: false, message: "todo_render_overflow: a row exceeds Discord's embed description limit." };
  return {
    ok: true,
    payload: {
      embeds,
      components: buildTodoComponentRows(input.scope, type),
    },
  };
}

/**
 * Purpose: page and refresh buttons of a personal view. Both only read: recent answers are shared for a minute and
 * older ones are read again within the member's limit, so pressing repeatedly adds no work.
 */
async function handlePersonalTodoButton(
  interaction: ButtonInteraction,
  cocService: CoCService,
  parsed: ParsedTodoButtonScope,
): Promise<void> {
  if (interaction.user.id !== parsed.requesterUserId || parsed.requesterUserId !== parsed.targetUserId) {
    await interaction.reply({ ephemeral: true, content: "Only the command requester can use this button." });
    return;
  }
  const scope = {
    guildScopeId: TODO_SCOPE_PERSONAL,
    requesterUserId: parsed.requesterUserId,
    targetUserId: parsed.requesterUserId,
  };
  const messageId = String(interaction.message?.id ?? "");
  const load = Symbol(messageId);
  personalLoadByMessageId.set(messageId, load);
  const replaced = () => personalLoadByMessageId.get(messageId) !== load;
  try {
    await interaction.update({ components: buildTodoComponentRows(scope, parsed.type, { refreshing: true }) });
    const result = await buildTodoRenderResult({ cocService, selectedType: parsed.type, scope });
    if (replaced()) return;
    if (!result.ok) {
      await interaction.editReply({ content: result.message, embeds: [], components: [] });
      return;
    }
    await rememberLastViewedTodoType({ discordUserId: parsed.requesterUserId, type: parsed.type });
    await deliverTodoPayload(interaction, result.payload);
  } catch (err) {
    console.error(`[todo] event=personal_button_failed user=${parsed.requesterUserId} type=${parsed.type} error=${formatError(err)}`);
    if (replaced()) return;
    // The old page is still on screen, so its buttons come back, not those of the page that failed.
    const shownType = TODO_TYPES.find((type) => interaction.message.embeds?.[0]?.title === buildTodoTitle(type)) ?? parsed.type;
    await interaction.editReply({ components: buildTodoComponentRows(scope, shownType) }).catch(() => undefined);
    await interaction.followUp({ ephemeral: true, content: TODO_REFRESH_ERROR_MESSAGE }).catch(() => undefined);
  } finally {
    if (!replaced()) personalLoadByMessageId.delete(messageId);
  }
}

/** Purpose: handle `/todo` page button interactions with strict user scoping. */
export async function handleTodoPageButtonInteraction(
  interaction: ButtonInteraction,
  cocService: CoCService,
): Promise<void> {
  const parsed = parseTodoPageButtonCustomId(interaction.customId);
  if (!parsed) return;

  if (isTodoGuildScopeMismatch(parsed.guildScopeId, interaction)) {
    await interaction.reply({
      ephemeral: true,
      content: "This todo view is no longer valid for this guild.",
    });
    return;
  }
  if (parsed.guildScopeId === TODO_SCOPE_PERSONAL) {
    await handlePersonalTodoButton(interaction, cocService, parsed);
    return;
  }

  if (interaction.user.id !== parsed.requesterUserId ||
      (parsed.fromAccounts && parsed.requesterUserId !== parsed.targetUserId)) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  const scope = {
    guildScopeId: parsed.guildScopeId || resolveTodoGuildScopeId(interaction.guildId),
    requesterUserId: parsed.requesterUserId,
    targetUserId: parsed.targetUserId,
    fromAccounts: parsed.fromAccounts,
  };
  if (scope.fromAccounts && interaction.customId.split(":")[4] === "back") {
    if (todoRefreshInFlightByMessageId.has(interaction.message.id)) {
      await interaction.reply({ ephemeral: true, content: "Wait for the To-do refresh to finish, then try Back again." });
      return;
    }
    await interaction.deferUpdate();
    await interaction.deleteReply();
    return;
  }

  const result = await buildTodoRenderResult({ cocService, selectedType: parsed.type, scope });
  if (!result.ok) {
    await interaction.update({
      content: result.message,
      embeds: [],
      components: scope.fromAccounts ? [buildTodoAccountsBackRow(scope)] : [],
    });
    return;
  }

  await rememberLastViewedTodoType({
    discordUserId: parsed.requesterUserId,
    type: parsed.type,
  });

  await deliverTodoPayload(interaction, result.payload, null, true);
}

/** Purpose: handle `/todo` refresh button interactions with targeted scoped snapshot rebuild. */
export async function handleTodoRefreshButtonInteraction(
  interaction: ButtonInteraction,
  cocService: CoCService,
): Promise<void> {
  const parsed = parseTodoRefreshButtonCustomId(interaction.customId);
  if (!parsed) return;

  if (isTodoGuildScopeMismatch(parsed.guildScopeId, interaction)) {
    await interaction.reply({
      ephemeral: true,
      content: "This todo view is no longer valid for this guild.",
    });
    return;
  }
  if (parsed.guildScopeId === TODO_SCOPE_PERSONAL) {
    await handlePersonalTodoButton(interaction, cocService, parsed);
    return;
  }

  if (interaction.user.id !== parsed.requesterUserId ||
      (parsed.fromAccounts && parsed.requesterUserId !== parsed.targetUserId)) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    return;
  }

  const scope = {
    guildScopeId: parsed.guildScopeId || resolveTodoGuildScopeId(interaction.guildId),
    requesterUserId: parsed.requesterUserId,
    targetUserId: parsed.targetUserId,
    fromAccounts: parsed.fromAccounts,
  };
  const messageId = String(interaction.message?.id ?? "");
  if (messageId && todoRefreshInFlightByMessageId.has(messageId)) {
    await interaction.reply({
      ephemeral: true,
      content: "A refresh is already in progress for this todo view.",
    });
    return;
  }

  if (messageId) {
    todoRefreshInFlightByMessageId.add(messageId);
  }

  await interaction.update({
    components: buildTodoComponentRows(
      scope,
      parsed.type,
      { refreshing: true },
    ),
  });

  // Outside CWL, a clan's finished league can cost up to 28 war reads, which only the CWL page has a use for.
  const cwlDue = normalizeTodoType(parsed.type) === "CWL" || isCwlPeriod(Date.now());
  try {
    await refreshTodoSnapshotsForDiscordUser({
      discordUserId: parsed.targetUserId,
      cocService,
      refreshTrackedCwlStateFirst: cwlDue,
      includeNonTrackedCwlRefresh: cwlDue,
    });

    const result = await buildTodoRenderResult({
      cocService,
      selectedType: parsed.type,
      scope: scope,
    });
    if (!result.ok) {
      await interaction.editReply({
        content: result.message,
        embeds: [],
        components: scope.fromAccounts ? [buildTodoAccountsBackRow(scope)] : [],
      });
      return;
    }

    await rememberLastViewedTodoType({
      discordUserId: parsed.requesterUserId,
      type: parsed.type,
    });

    await deliverTodoPayload(interaction, result.payload);
  } catch (err) {
    console.error(
      `[todo-refresh] requester=${parsed.requesterUserId} target=${parsed.targetUserId} guild=${parsed.guildScopeId} type=${parsed.type} error=${formatError(err)}`,
    );
    const restoreResult = await buildTodoRenderResult({
      cocService,
      selectedType: parsed.type,
      scope: scope,
    });
    if (restoreResult.ok) {
      await deliverTodoPayload(interaction, restoreResult.payload);
    } else {
      await interaction.editReply({
        components: buildTodoComponentRows(
          scope,
          parsed.type,
        ),
      });
    }
    await interaction
      .followUp({
        ephemeral: true,
        content: TODO_REFRESH_ERROR_MESSAGE,
      })
      .catch(() => undefined);
  } finally {
    if (messageId) {
      todoRefreshInFlightByMessageId.delete(messageId);
    }
  }
}

/** Purpose: one `/todo` answer, for the command and for a button that offers the same thing. */
export async function runTodo(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  cocService: CoCService,
  input: { visibility: string; type: string | null },
): Promise<void> {
  const isPublic = input.visibility === "public";
  await interaction.deferReply({ ephemeral: !isPublic });

  const explicitTypeInput = input.type;
  const explicitType = explicitTypeInput
    ? normalizeTodoType(explicitTypeInput)
    : null;
  const rememberedTypeBeforeUpdate = await resolveRememberedTodoType(
    interaction.user.id,
  );
  if (explicitType) {
    await rememberLastViewedTodoType({
      discordUserId: interaction.user.id,
      type: explicitType,
    });
  }
  const rememberedType = explicitType
    ? null
    : rememberedTypeBeforeUpdate;
  const selectedType = explicitType ?? rememberedType ?? normalizeTodoType(null);
  if (isPersonalUse(interaction)) {
    // No first-use hydration and no activation: installing or using the app must not start background polling.
    const personal = await buildTodoRenderResult({
      cocService,
      selectedType,
      scope: {
        guildScopeId: TODO_SCOPE_PERSONAL,
        requesterUserId: interaction.user.id,
        targetUserId: interaction.user.id,
      },
    });
    if (personal.ok) await deliverTodoPayload(interaction, personal.payload);
    else await interaction.editReply(personal.message);
    return;
  }
  const shouldRefreshNonTrackedCwl = selectedType === "CWL";
  const hasUsedTodo = await todoUserUsageService.hasUsedTodo({
    discordUserId: interaction.user.id,
  });
  const firstUseWarning = hasUsedTodo
    ? null
    : shouldRefreshNonTrackedCwl
      ? TODO_CWL_FIRST_RUN_NOTICE
      : TODO_FIRST_USE_WARNING_MESSAGE;

  if (!hasUsedTodo) {
    let hydratedSuccessfully = false;
    try {
      await refreshTodoSnapshotsForDiscordUser({
        discordUserId: interaction.user.id,
        cocService,
        refreshTrackedCwlStateFirst: true,
        includeNonTrackedCwlRefresh: true,
      });
      hydratedSuccessfully = true;
    } catch (err) {
      console.error(
        `[todo] first_use_hydration_failed user=${interaction.user.id} error=${formatError(err)}`,
      );
    }
    if (hydratedSuccessfully) {
      try {
        await todoUserUsageService.markUsedTodo({
          discordUserId: interaction.user.id,
        });
      } catch (err) {
        console.error(
          `[todo] first_use_activation_persist_failed user=${interaction.user.id} error=${formatError(err)}`,
        );
      }
    }
  }

  let result = await buildTodoRenderResult({
    cocService,
    selectedType,
    scope: {
      guildScopeId: resolveTodoGuildScopeId(interaction.guildId),
      requesterUserId: interaction.user.id,
      targetUserId: interaction.user.id,
    },
  });

  if (result.ok && hasUsedTodo && shouldRefreshNonTrackedCwl) {
    const initialRefresh = await tryBoundedInitialTodoRefresh({
      discordUserId: interaction.user.id,
      cocService,
      refreshTrackedCwlStateFirst: true,
      includeNonTrackedCwlRefresh: shouldRefreshNonTrackedCwl,
    });

    if (initialRefresh.status === "refreshed") {
      result = await buildTodoRenderResult({
        cocService,
        selectedType,
        scope: {
          guildScopeId: resolveTodoGuildScopeId(interaction.guildId),
          requesterUserId: interaction.user.id,
          targetUserId: interaction.user.id,
        },
      });
    } else if (initialRefresh.status === "skipped_degraded") {
      console.warn(
        `[todo] event=snapshot_served reason=coc_degraded user=${interaction.user.id} spacing_ms=${initialRefresh.spacingMs} penalty_ms=${initialRefresh.penaltyMs} queue_depth=${initialRefresh.queueDepth} interactive_depth=${initialRefresh.interactiveQueueDepth} background_depth=${initialRefresh.backgroundQueueDepth} in_flight=${initialRefresh.inFlight}`,
      );
    } else if (initialRefresh.status === "timeout") {
      console.warn(
        `[todo] event=snapshot_served reason=bounded_refresh_timeout user=${interaction.user.id} timeout_ms=${initialRefresh.timeoutMs}`,
      );
    } else if (initialRefresh.status === "failed") {
      console.warn(
        `[todo] event=snapshot_served reason=bounded_refresh_failed user=${interaction.user.id} error=${formatError(initialRefresh.error)}`,
      );
    }
  }
  if (!result.ok) {
    await interaction.editReply(result.message);
    return;
  }

  await deliverTodoPayload(interaction, result.payload, firstUseWarning);
}

export const Todo: Command = {
  name: "todo",
  description: "Show todo status across your linked player tags",
  options: [
    {
      name: "type",
      description: "Todo category page to open first",
      type: ApplicationCommandOptionType.String,
      required: false,
      choices: TODO_TYPES.map((type) => ({ name: type, value: type })),
    },
  ],
  run: async (
    _client: Client,
    interaction: ChatInputCommandInteraction,
    cocService: CoCService,
  ) => {
    await runTodo(interaction, cocService, {
      visibility: interaction.options.getString("visibility", false) ?? "private",
      type: interaction.options.getString("type", false),
    });
  },
};



