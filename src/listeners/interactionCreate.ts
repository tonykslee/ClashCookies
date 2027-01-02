import { GuildClanCommand } from "../commands/GuildClan";
import { isDeadDuskSetupControl } from "../commands/Dusk";
import { handleGuildSetupInteraction, isGuildSetupCustomId } from "../commands/GuildSetup";
import { handleGuildIntroInteraction, isGuildIntroCustomId } from "../commands/GuildSetupIntro";
import { isDeadDuskHubControl } from "../commands/DuskAdminHub";
import { isDeadLayoutAdminControl } from "../commands/LayoutAdmin";
import { isDeadLayoutBrowserControl } from "../commands/Layout";
import { handleDeveloperReviewButton, isDeadDeveloperControl, isDeveloperReviewButton } from "../commands/Developer";
import {
  handleBaseContestComponent,
  isBaseContestCustomId,
} from "../commands/BaseContestVoting";
import { runtimeLifecycle } from "../services/RuntimeLifecycle";
import { isCwlPreviewCustomId } from "../commands/fwa/baseSwapCwlPreview";
import {
  ActionRowBuilder,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  Interaction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  ButtonInteraction,
} from "discord.js";
import { Command } from "../Command";
import { Commands } from "../Commands";
import { GUILD_SERVER_COMMANDS } from "../commands/GuildServerCommands";
import {
  additionalSafeComponentCommand,
  commandWaitsForSetup,
  isCurrentAdditionalGuildCommandAllowed,
} from "../services/AdditionalGuildCommandRegistration";
import { platformGuildAccess } from "../services/PlatformGuildAccess";
import { GUILD_SETUP_HELP_ID, handleGuildWelcomeHelp } from "../services/GuildWelcomeService";
import { truncateDiscordContent } from "../helper/discordContent";
import { isForeignRosterInteraction } from "../services/RosterGuildScope";
import { formatError } from "../helper/formatError";
import { accountProfileEnabled, handleAccountProfileInteraction, isAccountProfileCustomId } from "../commands/Account";
import { redactLogText } from "../helper/logRedaction";
import { buildNonNotifyingPostToChannelPayload } from "../helper/nonNotifyingPostToChannel";
import { dozzleLog } from "../helper/dozzleLogger";
import { CoCService } from "../services/CoCService";
import { handleReleaseNoteButton, handleReleaseNoteModal, isReleaseNoteButton, isReleaseNoteModal } from "../commands/ReleaseNotes";
import {
  handleBotPollJobRefreshButtonInteraction,
  handleBotPollStatusRefreshButtonInteraction,
  handleBotStatusRefreshButtonInteraction,
  isBotPollJobRefreshButtonCustomId,
  isBotPollStatusRefreshButtonCustomId,
  isBotStatusRefreshButtonCustomId,
} from "../commands/Bot";
import { handleDashboardStatusButton, handlePostModalSubmit, isPostModalCustomId } from "../commands/Post";
import { isDashboardStatusButtonCustomId } from "../services/SyncClaimEpochService";
import {
  handleRecruitmentModalSubmit,
  isRecruitmentModalCustomId,
} from "../commands/Recruitment";
import {
  handleFwaMatchCopyButton,
  handleFwaMatchSelectMenu,
  handleFwaMatchAllianceButton,
  handleFwaMatchTypeEditButton,
  handleFwaOutcomeActionButton,
  handleFwaMatchTypeActionButton,
  handleFwaMatchSyncActionButton,
  handleFwaMatchSkipSyncActionButton,
  handleFwaMatchSkipSyncConfirmButton,
  handleFwaMatchSkipSyncUndoButton,
  handleFwaComplianceViewButton,
  handleFwaWeightViewButton,
  handleFwaMailConfirmButton,
  handleFwaMailConfirmNoPingButton,
  handleFwaMailOutcomeSelectionButton,
  handleFwaMailBackButton,
  handleFwaMailGateResumeButton,
  handleFwaMailRefreshButton,
  handleFwaMatchChecklistRefreshButton,
  handleFwaMatchChecklistNewPlayersButton,
  handleFwaMatchSendMailButton,
  handleFwaMatchTieBreakerButton,
  handleFwaBaseSwapSplitPostButton,
  handleFwaBaseSwapCwlPreviewInteraction,
  isFwaMatchAllianceButtonCustomId,
  isFwaMatchSyncActionButtonCustomId,
  isFwaMatchSkipSyncActionButtonCustomId,
  isFwaMatchSkipSyncConfirmButtonCustomId,
  isFwaMatchSkipSyncUndoButtonCustomId,
  isFwaMailConfirmButtonCustomId,
  isFwaMailConfirmNoPingButtonCustomId,
  isFwaMailOutcomeSelectionButtonCustomId,
  isFwaMailBackButtonCustomId,
  isFwaMailGateResumeButtonCustomId,
  isFwaMailRefreshButtonCustomId,
  isFwaMatchChecklistRefreshButtonCustomId,
  isFwaMatchChecklistNewPlayersButtonCustomId,
  isFwaMatchSendMailButtonCustomId,
  isFwaMatchTieBreakerButtonCustomId,
  isFwaMatchTypeEditButtonCustomId,
  isFwaOutcomeActionButtonCustomId,
  isFwaMatchSelectCustomId,
  isFwaMatchTypeActionButtonCustomId,
  isFwaComplianceViewButtonCustomId,
  isFwaWeightViewButtonCustomId,
  isFwaBaseSwapSplitPostButtonCustomId,
  handlePointsPostButton,
  isFwaMatchCopyButtonCustomId,
  isPointsPostButtonCustomId,
} from "../commands/Fwa";
import {
  CommandPermissionService,
  getCommandTargetsFromInteraction,
} from "../services/CommandPermissionService";
import { runWithCoCQueueContext } from "../services/CoCQueueContext";
import { getTelemetryContext, runWithTelemetryContext } from "../services/telemetry/context";
import { TelemetryIngestService, toFailureTelemetry } from "../services/telemetry/ingest";
import {
  handleNotifyWarPreviewPostButton,
  isNotifyWarPreviewPostButtonCustomId,
} from "../commands/Notify";
import {
  handleCompoHeatMapRefCopyButton,
  handleCompoFillPageButton,
  handleCompoReplacementButton,
  handleCompoReplacementSelectMenuInteraction,
  handleCompoRefreshButton,
  handleCompoAdviceClanSelectMenuInteraction,
  isCompoHeatMapRefCopyButtonCustomId,
  isCompoFillPageButtonCustomId,
  isCompoReplacementButtonCustomId,
  isCompoReplacementSelectMenuCustomId,
  isCompoRefreshButtonCustomId,
  isCompoAdviceClanSelectMenuCustomId,
} from "../commands/Compo";
import {
  handleNotifyWarEndedViewButton,
  handleNotifyWarRefreshButton,
  isNotifyWarEndedViewButtonCustomId,
  isNotifyWarRefreshButtonCustomId,
} from "../services/WarEventLogService";
import {
  handleLinkStatusPageButton,
  isLinkStatusPageButtonCustomId,
  handleLinkEmbedButtonInteraction,
  handleLinkEmbedModalSubmit,
  handleLinkListRefreshButton,
  handleLinkListColumnsSelectMenu,
  handleReminderLinkButtonInteraction,
  handleReminderLinkCancelButtonInteraction,
  handleReminderLinkConfirmButtonInteraction,
  handleLinkListSelectMenu,
  handleLinkListSortButton,
  isLinkEmbedAccountButtonCustomId,
  isReminderLinkButtonCustomId,
  isReminderLinkCancelButtonCustomId,
  isReminderLinkConfirmButtonCustomId,
  isLinkEmbedModalCustomId,
  isLinkListColumnsSelectCustomId,
  isLinkListRefreshButtonCustomId,
  isLinkListSelectCustomId,
  isLinkListSortButtonCustomId,
} from "../commands/Link";
import {
  handleSyncTimeFwaClanListRefreshButton,
  isSyncTimeFwaClanListRefreshButtonCustomId,
} from "../services/SyncTimeFwaClanListViewService";
import {
  handleSyncRetrospectiveClanSelect,
} from "../services/SyncRetrospectiveInteractionService";
import {
  isSyncRetrospectiveClanSelectCustomId,
} from "../services/SyncRetrospectiveInteractionIds";
import {
  handleCwlRotationImportButtonInteraction,
  isCwlRotationImportButtonCustomId,
  handleCwlRotationImportSelectMenuInteraction,
  isCwlRotationImportSelectMenuCustomId,
  handleCwlRotationShowButtonInteraction,
  isCwlRotationShowButtonCustomId,
  handleCwlRotationShowSelectMenuInteraction,
  isCwlRotationShowSelectMenuCustomId,
} from "../commands/Cwl";
import {
  handleRosterPostSettingsActionButtonInteraction,
  handleRosterPostChangeGroupActionButtonInteraction,
  handleRosterPostChangeGroupGroupSelectInteraction,
  handleRosterPostChangeGroupPlayerSelectInteraction,
  handleRosterPostChangeGroupRosterSelectInteraction,
  handleRosterPostChangeRosterActionButtonInteraction,
  handleRosterPostChangeRosterCurrentRosterSelectInteraction,
  handleRosterPostChangeRosterPlayerSelectInteraction,
  handleRosterPostChangeRosterTargetGroupSelectInteraction,
  handleRosterPostChangeRosterTargetRosterSelectInteraction,
  handleRosterReportPingButtonInteraction,
  handleRosterPingActionButtonInteraction,
  handleRosterPostSettingsGroupSelectInteraction,
  handleRosterPostSettingsPlayerSelectInteraction,
  handleRosterPostSettingsUserSelectInteraction,
  handleRosterManageAccountSelectInteraction,
  handleRosterManageActionButtonInteraction,
  handleRosterManageGroupSelectInteraction,
  handleRosterManagePageButtonInteraction,
  handleRosterManageRosterSelectInteraction,
  handleRosterSignupButtonInteraction,
  handleRosterRemoveButtonInteraction,
  handleRosterSelectionMenuInteraction,
  handleRosterSelectionActionButtonInteraction,
  handleRosterPostRefreshButtonInteraction,
  handleRosterPostSettingsButtonInteraction,
  handleRosterPostSettingsMenuInteraction,
  handleRosterPostCustomizeMenuInteraction,
  handleRosterPostClearButtonInteraction,
  handleRosterManageWeightOpenButtonInteraction,
  handleRosterEditHubInteraction,
  handleRosterManageWeightModalSubmit,
  isRosterPostClearButtonCustomId,
  isRosterPostCustomizeColumnsMenuCustomId,
  isRosterPostCustomizeSortMenuCustomId,
  isRosterManageWeightOpenButtonCustomId,
  isRosterManageWeightModalCustomId,
} from "../commands/Roster";
import {
  isRosterSignupButtonCustomId,
  isRosterRemoveButtonCustomId,
  isRosterSelectionMenuCustomId,
  isRosterSelectionGroupMenuCustomId,
  isRosterSelectionActionButtonCustomId,
  isRosterPostRefreshButtonCustomId,
  isRosterPostSettingsButtonCustomId,
  isRosterPostSettingsMenuCustomId,
  isRosterPostChangeGroupCustomId,
  isRosterPostChangeRosterCustomId,
  isRosterReportPingButtonCustomId,
  isRosterPingActionButtonCustomId,
  isRosterPostUsersActionButtonCustomId,
  isRosterPostUsersGroupSelectMenuCustomId,
  isRosterPostUsersPlayerSelectMenuCustomId,
  isRosterManageAccountSelectMenuCustomId,
  isRosterManageActionButtonCustomId,
  isRosterManageGroupSelectMenuCustomId,
  isRosterManagePageButtonCustomId,
  isRosterManageRosterSelectMenuCustomId,
} from "../services/RosterService";
import {
  handleTodoPageButtonInteraction,
  handleTodoRefreshButtonInteraction,
  isTodoPageButtonCustomId,
  isTodoRefreshButtonCustomId,
} from "../commands/Todo";
import {
  handleDeferConfigResetChannelButtonInteraction,
  isDeferConfigResetChannelButtonCustomId,
} from "../commands/Defer";
import {
  handleRaidsButtonInteraction,
  handleRaidsIntelButtonInteraction,
  handleRaidsSelectMenuInteraction,
  handleRaidsIntelSelectMenuInteraction,
  isRaidsButtonCustomId,
  isRaidsIntelButtonCustomId,
  isRaidsSelectMenuCustomId,
  isRaidsIntelSelectMenuCustomId,
} from "../commands/Raids";
import {
  handleRaidsHistoryButton,
  handleRaidsReviewButton,
  isRaidsHistoryButtonCustomId,
  isRaidsReviewButtonCustomId,
} from "../commands/RaidsReview";
import { handleCwlSeasonInteraction, isCwlSeasonCustomId } from "../commands/RosterSeason";
import { isRosterEditHubCustomId, isRosterEditHubPayload } from "../commands/RosterEditHubView";
import { handleSayModalSubmit, isSayModalCustomId } from "../commands/Say";
import {
  handleTicketClaimButton,
  handleTicketCloseInteraction,
  handleTicketClosedControlInteraction,
  handleTicketModalSubmit,
  handleTicketPanelSelect,
  handleTicketTranscriptOpenButton,
  handleTicketUnscheduleButton,
  isTicketClaimButtonCustomId,
  isTicketCloseCustomId,
  isTicketClosedControlCustomId,
  isTicketModalCustomId,
  isTicketPanelSelectCustomId,
  isTicketTranscriptOpenCustomId,
  isTicketUnscheduleCustomId,
} from "../commands/Ticket";
import {
  handleRecruitmentButton,
  handleRecruitmentModal,
  handleRecruitmentSelect,
  isTicketRecruitmentCustomId,
} from "../commands/TicketRecruitment";
import {
  handleClanHealthNavigationButtonInteraction,
  isClanHealthNavigationButtonCustomId,
} from "../commands/ClanHealthNavigation";
import {
  handleLayoutButtonInteraction,
  isLayoutPostCustomId,
} from "../services/LayoutPostService";
import {
  handleSyncLeaderAccountsButtonInteraction,
  isSyncLeaderAccountsButtonCustomId,
} from "../services/SyncLeaderAccountsInteractionService";
import { isPersonalCommandUse } from "../helper/personalUse";

const commandPermissionService = new CommandPermissionService();
const GLOBAL_POST_BUTTON_PREFIX = "post-channel";
const COMMANDS_WITH_CUSTOM_VISIBILITY = new Set([
  "account",
  "help",
  "dusk",
  "duskit",
  "dusk-admin",
  "level",
  "transfer-control",
  "fwa",
  "layout",
  "layout-admin",
  "compo",
  "emoji",
  "say",
  "ticket",
  "example",
]);

const registeredClients = new WeakSet<Client>();
const telemetryIngest = TelemetryIngestService.getInstance();

function isMissingBotPermissionsError(err: unknown): boolean {
  const code = (err as { code?: number } | null | undefined)?.code;
  return code === 50013 || code === 50001;
}

function getDiscordErrorCode(err: unknown): number | null {
  const code = (err as { code?: number } | null | undefined)?.code;
  return typeof code === "number" ? code : null;
}

function missingPermissionMessage(context: string): string {
  return `I couldn't complete ${context} because I'm missing one or more required Discord permissions. Please update my role permissions/channel overrides and retry.`;
}

function getRequestedVisibility(interaction: ChatInputCommandInteraction): "private" | "public" {
  try {
    const visibility = interaction.options.getString("visibility", false);
    return visibility === "public" ? "public" : "private";
  } catch {
    return "private";
  }
}

function getInteractionSubcommandPath(interaction: ChatInputCommandInteraction): string {
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand(false);
  if (group && sub) return `${group}:${sub}`;
  if (sub) return sub;
  return "";
}

function truncateDiagnosticText(input: string, maxLength = 220): string {
  if (input.length <= maxLength) return input;
  return `${input.slice(0, maxLength)}...[len=${input.length}]`;
}

function safeDiagnosticJson(
  value: unknown,
  maxLength = 6000,
  stringLimit = 220,
): string {
  try {
    const seen = new WeakSet<object>();
    const text = JSON.stringify(
      value,
      (_key, current) => {
        if (typeof current === "string") {
          return truncateDiagnosticText(current, stringLimit);
        }
        if (
          typeof current === "number" ||
          typeof current === "boolean" ||
          current === null
        ) {
          return current;
        }
        if (typeof current === "bigint") {
          return current.toString();
        }
        if (typeof current === "undefined") {
          return "[undefined]";
        }
        if (current instanceof Error) {
          return {
            name: current.name,
            message: truncateDiagnosticText(current.message, 220),
            stack: current.stack ? truncateDiagnosticText(current.stack, 1200) : null,
          };
        }
        if (typeof current === "object" && current !== null) {
          if (seen.has(current as object)) return "[Circular]";
          seen.add(current as object);
        }
        return current;
      },
      2,
    );
    if (!text) return "null";
    const safeText = redactLogText(text);
    return safeText.length <= maxLength
      ? safeText
      : `${safeText.slice(0, maxLength)}...[len=${safeText.length}]`;
  } catch (error) {
    return truncateDiagnosticText(`"<unstringifiable:${formatError(error)}>"`, maxLength);
  }
}

function getDiscordRestErrorCode(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "number" && Number.isFinite(code)) return code;
  if (typeof code === "string" && /^[0-9]+$/.test(code)) return Number(code);
  return null;
}

function getDiscordRestErrorStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number" && Number.isFinite(status)) return status;
  if (typeof status === "string" && /^[0-9]+$/.test(status)) return Number(status);
  return null;
}

function summarizeDiscordPayload(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return redactLogText(truncateDiagnosticText(value, 500));
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return {
      kind: "array",
      length: value.length,
      samples: value.slice(0, 3).map((item) => summarizeDiscordPayload(item)),
    };
  }
  if (typeof value !== "object") return typeof value;

  const object = value as Record<string, unknown>;
  const summary: Record<string, unknown> = {
    keys: Object.keys(object).slice(0, 32),
  };
  for (const key of ["code", "status", "name", "message", "error_description", "title", "detail"]) {
    const item = object[key];
    if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      summary[key] = typeof item === "string" ? redactLogText(truncateDiagnosticText(item, 500)) : item;
    } else if (key === "error" && item && typeof item === "object") {
      summary[key] = summarizeDiscordPayload(item);
    }
  }
  return summary;
}

function summarizeDiscordRestError(err: unknown): Record<string, unknown> {
  const error = err as {
    name?: unknown;
    message?: unknown;
    stack?: unknown;
    code?: unknown;
    status?: unknown;
    method?: unknown;
    url?: unknown;
    rawError?: unknown;
    errors?: unknown;
    requestBody?: unknown;
    response?: { data?: unknown } | undefined;
    cause?: unknown;
  };
  const requestBody = error.requestBody as
    | {
        json?: unknown;
      }
    | undefined;
  const requestBodyJson = requestBody && typeof requestBody === "object" ? requestBody.json : undefined;
  const requestBodyJsonKeys =
    requestBodyJson && typeof requestBodyJson === "object" && !Array.isArray(requestBodyJson)
      ? Object.keys(requestBodyJson as Record<string, unknown>)
      : [];
  return {
    name: typeof error.name === "string" ? error.name : typeof err,
    message:
      typeof error.message === "string"
        ? redactLogText(truncateDiagnosticText(error.message, 500))
        : redactLogText(String(err ?? "")),
    stack: typeof error.stack === "string" ? redactLogText(truncateDiagnosticText(error.stack, 2000)) : null,
    code: getDiscordRestErrorCode(err),
    status: getDiscordRestErrorStatus(err),
    method: typeof error.method === "string" ? error.method : null,
    url: typeof error.url === "string" ? redactLogText(error.url) : null,
    rawError: summarizeDiscordPayload(error.rawError),
    errors: summarizeDiscordPayload(error.errors),
    requestBody: requestBodyJsonKeys.length > 0 ? { json_keys: requestBodyJsonKeys } : null,
    requestBodyJsonKeys,
    responseData: summarizeDiscordPayload(error.response?.data),
    cause: summarizeDiscordPayload(error.cause),
  };
}

function logHandlerRunFailure(input: {
  interaction: ChatInputCommandInteraction;
  runId: string;
  handlerName: string;
  durationMs: number;
  error: unknown;
}): void {
  console.error(
    `[interaction-error] stage=handler_run_failed command=${input.interaction.commandName} subcommand=${getInteractionSubcommandPath(input.interaction)} handler=${input.handlerName} guild=${input.interaction.guildId ?? "DM"} user=${input.interaction.user.id} interaction=${input.interaction.id} runId=${input.runId} durationMs=${input.durationMs} deferred=${Boolean(input.interaction.deferred)} replied=${Boolean(input.interaction.replied)} error=${safeDiagnosticJson(summarizeDiscordRestError(input.error), 6000, 800)}`,
  );
}

function logHandlerRunBegin(input: {
  interaction: ChatInputCommandInteraction;
  runId: string;
  handlerName: string;
  runFnType: string;
  runFnName: string;
  handlerKeys: string[];
}): void {
  console.log(
    `[interaction] stage=handler_run_begin command=${input.interaction.commandName} subcommand=${getInteractionSubcommandPath(input.interaction)} handler=${input.handlerName} guild=${input.interaction.guildId ?? "DM"} user=${input.interaction.user.id} interaction=${input.interaction.id} runId=${input.runId} runFnType=${input.runFnType} runFnName=${input.runFnName} handlerKeys=${input.handlerKeys.join(",")}`,
  );
}

function logHandlerRunDone(input: {
  interaction: ChatInputCommandInteraction;
  runId: string;
  handlerName: string;
  durationMs: number;
}): void {
  console.log(
    `[interaction] stage=handler_run_done command=${input.interaction.commandName} subcommand=${getInteractionSubcommandPath(input.interaction)} handler=${input.handlerName} guild=${input.interaction.guildId ?? "DM"} user=${input.interaction.user.id} interaction=${input.interaction.id} runId=${input.runId} durationMs=${input.durationMs}`,
  );
}

function logHandlerRunStillRunning(input: {
  interaction: ChatInputCommandInteraction;
  runId: string;
  handlerName: string;
  thresholdMs: number;
  durationMs: number;
  activeHandleSummary?: string;
}): void {
  console.log(
    `[interaction] stage=handler_run_still_running command=${input.interaction.commandName} subcommand=${getInteractionSubcommandPath(input.interaction)} handler=${input.handlerName} guild=${input.interaction.guildId ?? "DM"} user=${input.interaction.user.id} interaction=${input.interaction.id} runId=${input.runId} thresholdMs=${input.thresholdMs} durationMs=${input.durationMs}${input.activeHandleSummary ? ` activeHandleSummary=${input.activeHandleSummary}` : ""}`,
  );
}

function buildActiveHandleSummary(): string {
  const processAny = process as typeof process & {
    _getActiveHandles?: () => unknown[];
    _getActiveRequests?: () => unknown[];
  };
  const handles = typeof processAny._getActiveHandles === "function" ? processAny._getActiveHandles() : [];
  const requests = typeof processAny._getActiveRequests === "function" ? processAny._getActiveRequests() : [];
  const handleTypes = [...new Set(handles.slice(0, 8).map((handle) => {
    if (!handle || typeof handle !== "object") return typeof handle;
    return (handle as { constructor?: { name?: string } }).constructor?.name ?? "Object";
  }))];
  return safeDiagnosticJson({
    handleCount: handles.length,
    requestCount: requests.length,
    handleTypes,
  }, 2000, 200);
}

async function handleBestEffortSelectMenuFailure(
  interaction: StringSelectMenuInteraction,
  context: string,
  fallbackContent: string,
  err: unknown,
): Promise<void> {
  const code = getDiscordErrorCode(err);
  if (code === 10062) {
    console.warn(`${context} expired before response (10062).`);
    return;
  }

  console.error(`${context} failed: ${formatError(err)}`);
  const payload = {
    ephemeral: true,
    content: fallbackContent,
  };

  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload);
      return;
    }

    await interaction.reply(payload);
  } catch (responseError) {
    const responseCode = getDiscordErrorCode(responseError);
    if (responseCode === 10062) {
      console.warn(`${context} fallback response expired before response (10062).`);
      return;
    }

    console.error(`${context} fallback response failed: ${formatError(responseError)}`);
  }
}

function buildGlobalPostButton(userId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${GLOBAL_POST_BUTTON_PREFIX}:${userId}`)
      .setLabel("Post to Channel")
      .setStyle(ButtonStyle.Secondary)
  );
}

function maybeAttachPostButton(
  payload: unknown,
  userId: string,
  isPublic: boolean
): unknown {
  // The roster settings panel is private by design and must not offer to repost itself.
  if (isPublic || isRosterEditHubPayload(payload)) return payload;

  const normalized =
    typeof payload === "string"
      ? { content: payload }
      : payload && typeof payload === "object"
        ? { ...(payload as Record<string, unknown>) }
        : payload;

  if (!normalized || typeof normalized !== "object") return normalized;

  const currentComponents = Array.isArray((normalized as { components?: unknown[] }).components)
    ? ([...(normalized as { components: unknown[] }).components] as unknown[])
    : [];

  if (currentComponents.length >= 5) {
    return normalized;
  }

  currentComponents.push(buildGlobalPostButton(userId));
  return {
    ...normalized,
    components: currentComponents,
  };
}

function coerceInteractionResponseVisibility(payload: unknown, isPublic: boolean): unknown {
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object") return payload;
  return {
    ...(payload as Record<string, unknown>),
    ephemeral: !isPublic,
  };
}

function isGlobalPostButtonCustomId(customId: string): boolean {
  return customId.startsWith(`${GLOBAL_POST_BUTTON_PREFIX}:`);
}

function parseGlobalPostButtonCustomId(customId: string): { userId: string } | null {
  const parts = customId.split(":");
  if (parts.length !== 2 || parts[0] !== GLOBAL_POST_BUTTON_PREFIX) return null;
  const userId = parts[1]?.trim() ?? "";
  if (!userId) return null;
  return { userId };
}

function normalizeQueueSourceSegment(input: string | null | undefined, fallback: string): string {
  const normalized = String(input ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9:_-]+/g, "_")
    .slice(0, 80);
  return normalized || fallback;
}

async function runWithInteractiveQueueContext<T>(
  source: string,
  run: () => Promise<T>,
): Promise<T> {
  return runWithCoCQueueContext(
    {
      priority: "interactive",
      source: normalizeQueueSourceSegment(source, "interactive"),
    },
    run,
  );
}

export default (client: Client, cocService: CoCService): void => {
  if (registeredClients.has(client)) {
    console.warn("interactionCreate already registered, skipping");
    return;
  }

  registeredClients.add(client);

  client.on("interactionCreate", runtimeLifecycle.intake("interactionCreate", async (interaction: Interaction) => {
    const customId = "customId" in interaction ? interaction.customId : undefined;
    const componentCommand = typeof customId === "string" ? additionalSafeComponentCommand(customId) : undefined;
    // The reviewer's panel lives in a private message. It checks its own user, and the service checks the owner.
    const privateDeveloperPanel = componentCommand === "developer" && !interaction.guildId;
    // Discord carries over who authorized the original command, and the handler checks who pressed.
    const personalPanel = componentCommand === "todo" && isPersonalCommandUse(interaction, "todo");
    if (componentCommand && !privateDeveloperPanel && !personalPanel
      && !isCurrentAdditionalGuildCommandAllowed(interaction.guildId, componentCommand)) {
      if ("reply" in interaction) {
        await interaction.reply({ ephemeral: true, content: "This interaction is no longer available in this server." });
      }
      return;
    }

    if (componentCommand && !privateDeveloperPanel && !personalPanel && "reply" in interaction
      && await commandWaitsForSetup(interaction.guildId, componentCommand)) {
      await interaction.reply({ ephemeral: true, content: SETUP_FIRST_REPLY }).catch(() => undefined);
      return;
    }

    // Another server may only press controls of its own rosters.
    if (componentCommand === "roster" && "reply" in interaction
      && await isForeignRosterInteraction(interaction as { guildId: string | null; customId: string; values?: string[] })) {
      await interaction.reply({ ephemeral: true, content: "That roster is no longer available." }).catch(() => undefined);
      return;
    }

    // Server setup and the member introduction keep their own state, so they need no live collector.
    if (typeof customId === "string" && (isGuildSetupCustomId(customId) || isGuildIntroCustomId(customId))) {
      const handle = isGuildSetupCustomId(customId) ? handleGuildSetupInteraction : handleGuildIntroInteraction;
      try {
        await runWithInteractiveQueueContext(
          `guild-setup:${customId.split(":")[0]}`,
          () => handle(interaction, cocService),
        );
      } catch (err) {
        console.error(`Guild setup interaction failed: ${formatError(err)}`);
      }
      return;
    }

    if (typeof customId === "string" && isDeadDuskSetupControl(customId) && "reply" in interaction) {
      await interaction.reply({ ephemeral: true, content: "This setup panel expired. Run `/dusk setup` again." }).catch(() => undefined);
      return;
    }

    if (typeof customId === "string" && isDeadDuskHubControl(customId) && "reply" in interaction) {
      await interaction.reply({ ephemeral: true, content: "This admin panel expired. Run `/dusk admin` again." }).catch(() => undefined);
      return;
    }

    if (typeof customId === "string" && isDeadLayoutAdminControl(customId) && "reply" in interaction) {
      await interaction.reply({ ephemeral: true, content: "This panel expired. Run `/layout-admin` again." }).catch(() => undefined);
      return;
    }

    if (typeof customId === "string" && isDeadLayoutBrowserControl(customId) && "reply" in interaction) {
      await interaction.reply({ ephemeral: true, content: "This browser expired. Run `/layout` again." }).catch(() => undefined);
      return;
    }

    if (typeof customId === "string" && isDeadDeveloperControl(customId) && "reply" in interaction) {
      await interaction.reply({ ephemeral: true, content: "This panel expired. Run `/developer` again." }).catch(() => undefined);
      return;
    }

    // The welcome message's button. Every other `guild-setup:` control belongs to the setup panel.
    if (customId === GUILD_SETUP_HELP_ID && interaction.isButton()) {
      await handleGuildWelcomeHelp(interaction).catch((error) =>
        console.error(`Welcome help failed: ${formatError(error)}`));
      return;
    }

    // Sent to the platform owner in a private message, so it is not tied to a server's command list.
    if (typeof customId === "string" && isDeveloperReviewButton(customId) && interaction.isButton()) {
      await handleDeveloperReviewButton(client, interaction).catch((error) =>
        console.error(`Developer review failed: ${formatError(error)}`));
      return;
    }

    if (interaction.isAutocomplete()) {
      await runWithInteractiveQueueContext(
        `autocomplete:${interaction.commandName}`,
        () => handleAutocomplete(interaction),
      );
      return;
    }

  if (interaction.isButton()) {
    try {
      await runWithInteractiveQueueContext(
        `button:${interaction.customId.split(":")[0] ?? "unknown"}`,
        () => handleButtonInteraction(interaction, cocService),
      );
    } catch (err) {
      console.error(`Button interaction failed: ${formatError(err)}`);
      const code = getDiscordErrorCode(err);
      if (code === 10062) {
        console.warn("Button interaction expired before response (10062).");
        return;
      }
      if (!interaction.replied && !interaction.deferred) {
        await interaction
          .reply({
            ephemeral: true,
            content: "This interaction expired. Please run the command again.",
          })
          .catch(() => undefined);
      }
    }
    return;
  }

  if (
    (interaction.isRoleSelectMenu?.() || interaction.isChannelSelectMenu?.()) &&
    isCwlSeasonCustomId(interaction.customId)
  ) {
    await runWithInteractiveQueueContext(
      `select:${interaction.customId.split(":")[0] ?? "unknown"}`,
      () => handleCwlSeasonInteraction(interaction, cocService),
    );
    return;
  }

  if (interaction.isUserSelectMenu()) {
    await runWithInteractiveQueueContext(
      `select:${interaction.customId.split(":")[0] ?? "unknown"}`,
      () => handleRosterPostSettingsUserSelectInteraction(interaction),
    );
    return;
  }

  if (interaction.isStringSelectMenu() && isAccountProfileCustomId(interaction.customId)) {
    await runWithInteractiveQueueContext("select:acct", () => handleAccountProfile(interaction, cocService));
    return;
  }

  if (interaction.isStringSelectMenu()) {
    await runWithInteractiveQueueContext(
      `select:${interaction.customId.split(":")[0] ?? "unknown"}`,
      () => handleSelectMenuInteraction(interaction, cocService),
    );
    return;
  }

    if (interaction.isModalSubmit()) {
      await runWithInteractiveQueueContext(
        `modal:${interaction.customId.split(":")[0] ?? "unknown"}`,
        () => handleModalSubmit(interaction, cocService),
      );
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === "compo") {
      const sub = interaction.options.getSubcommand(false) ?? "unknown";
      dozzleLog.debug(
        `[compo-command] stage=interaction_received command=compo subcommand=${sub} guild=${interaction.guildId ?? "DM"} user=${interaction.user.id}`
      );
    }

    await runWithInteractiveQueueContext(
      `slash:${interaction.commandName}:${getInteractionSubcommandPath(interaction) || "root"}`,
      () => handleSlashCommand(client, interaction, cocService),
    );
  }));
};

const handleSelectMenuInteraction = async (
  interaction: StringSelectMenuInteraction,
  cocService: CoCService
): Promise<void> => {
  if (isCwlSeasonCustomId(interaction.customId)) {
    await handleCwlSeasonInteraction(interaction, cocService);
    return;
  }

  if (isBaseContestCustomId(interaction.customId)) {
    await handleBaseContestComponent(interaction);
    return;
  }

  if (isTicketRecruitmentCustomId(interaction.customId)) {
    await handleRecruitmentSelect(interaction);
    return;
  }

  if (isTicketPanelSelectCustomId(interaction.customId)) {
    try {
      await handleTicketPanelSelect(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Ticket panel select menu",
        "Your ticket could not be opened. Try again shortly.",
        err,
      );
    }
    return;
  }

  if (isSyncRetrospectiveClanSelectCustomId(interaction.customId)) {
    try {
      await handleSyncRetrospectiveClanSelect(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Sync retrospective clan select menu",
        "Failed to open retrospective clan details.",
        err,
      );
    }
    return;
  }

  if (isRosterSelectionMenuCustomId(interaction.customId)) {
    try {
      await handleRosterSelectionMenuInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster selection menu",
        "Failed to update roster selection.",
        err,
      );
    }
    return;
  }

  if (isRosterManageAccountSelectMenuCustomId(interaction.customId)) {
    try {
      await handleRosterManageAccountSelectInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster manage account menu",
        "Failed to update roster manage accounts.",
        err,
      );
    }
    return;
  }

  if (isRosterManageGroupSelectMenuCustomId(interaction.customId)) {
    try {
      await handleRosterManageGroupSelectInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster manage group menu",
        "Failed to update roster manage groups.",
        err,
      );
    }
    return;
  }

  if (isRosterManageRosterSelectMenuCustomId(interaction.customId)) {
    try {
      await handleRosterManageRosterSelectInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster manage roster menu",
        "Failed to update roster manage target roster.",
        err,
      );
    }
    return;
  }

  if (isRosterSelectionGroupMenuCustomId(interaction.customId)) {
    try {
      await handleRosterSelectionMenuInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster selection group menu",
        "Failed to update roster selection.",
        err,
      );
    }
    return;
  }

  if (isRosterPostUsersPlayerSelectMenuCustomId(interaction.customId)) {
    try {
      await handleRosterPostSettingsPlayerSelectInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster settings player menu",
        "Failed to update roster settings.",
        err,
      );
    }
    return;
  }

  if (isRosterPostUsersGroupSelectMenuCustomId(interaction.customId)) {
    try {
      await handleRosterPostSettingsGroupSelectInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster settings group menu",
        "Failed to update roster settings.",
        err,
      );
    }
    return;
  }

  if (isRosterPostSettingsMenuCustomId(interaction.customId)) {
    try {
      await handleRosterPostSettingsMenuInteraction(interaction, cocService);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster settings menu",
        "Failed to update roster settings.",
        err,
      );
    }
    return;
  }

  if (isRosterPostChangeGroupCustomId(interaction.customId)) {
    try {
      await handleRosterPostChangeGroupRosterSelectInteraction(interaction);
      await handleRosterPostChangeGroupGroupSelectInteraction(interaction);
      await handleRosterPostChangeGroupPlayerSelectInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster change-group menu",
        "Failed to update change group settings.",
        err,
      );
    }
    return;
  }

  if (isRosterPostChangeRosterCustomId(interaction.customId)) {
    try {
      await handleRosterPostChangeRosterCurrentRosterSelectInteraction(interaction);
      await handleRosterPostChangeRosterTargetRosterSelectInteraction(interaction);
      await handleRosterPostChangeRosterTargetGroupSelectInteraction(interaction);
      await handleRosterPostChangeRosterPlayerSelectInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster change-roster menu",
        "Failed to update change roster settings.",
        err,
      );
    }
    return;
  }

  if (isRosterPostCustomizeColumnsMenuCustomId(interaction.customId) || isRosterPostCustomizeSortMenuCustomId(interaction.customId)) {
    try {
      await handleRosterPostCustomizeMenuInteraction(interaction, cocService);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Roster customize menu",
        "Failed to update roster customization.",
        err,
      );
    }
    return;
  }

  if (isCwlRotationImportSelectMenuCustomId(interaction.customId)) {
    try {
      await handleCwlRotationImportSelectMenuInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "CWL rotation import select menu",
        "Failed to update the CWL rotation import review.",
        err,
      );
    }
    return;
  }

  if (isCwlRotationShowSelectMenuCustomId(interaction.customId)) {
    try {
      await handleCwlRotationShowSelectMenuInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "CWL rotation show select menu",
        "Failed to update the CWL rotation show overview.",
        err,
      );
    }
    return;
  }

  if (isRaidsSelectMenuCustomId(interaction.customId)) {
    try {
      await handleRaidsSelectMenuInteraction(interaction, cocService);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Raids dashboard select menu",
        "Failed to update the raids dashboard.",
        err,
      );
    }
    return;
  }

  if (isRaidsIntelSelectMenuCustomId(interaction.customId)) {
    try {
      await handleRaidsIntelSelectMenuInteraction(interaction, cocService);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Raids intel select menu",
        "Failed to update the raids intel view.",
        err,
      );
    }
    return;
  }

  if (isLinkListColumnsSelectCustomId(interaction.customId)) {
    try {
      await handleLinkListColumnsSelectMenu(interaction, cocService);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Link list columns select menu",
        "Failed to update link list columns.",
        err,
      );
    }
    return;
  }

  if (isLinkListSelectCustomId(interaction.customId)) {
    try {
      await handleLinkListSelectMenu(interaction, cocService);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Link list select menu",
        "Failed to update link list view.",
        err,
      );
    }
    return;
  }

  if (isCwlPreviewCustomId(interaction.customId)) {
    try {
      await handleFwaBaseSwapCwlPreviewInteraction(interaction);
    } catch (err) {
      console.error(`FWA base-swap CWL preview select failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to process base-swap preview action.",
        });
      }
    }
    return;
  }

  if (isFwaMatchSelectCustomId(interaction.customId)) {
    try {
      await handleFwaMatchSelectMenu(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "FWA match select menu",
        "Failed to open clan match view.",
        err,
      );
    }
    return;
  }

  if (isCompoAdviceClanSelectMenuCustomId(interaction.customId)) {
    try {
      await handleCompoAdviceClanSelectMenuInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Compo advice clan select menu",
        "Failed to update compo advice clan selection.",
        err,
      );
    }
    return;
  }

  if (isCompoReplacementSelectMenuCustomId(interaction.customId)) {
    try {
      await handleCompoReplacementSelectMenuInteraction(interaction);
    } catch (err) {
      await handleBestEffortSelectMenuFailure(
        interaction,
        "Compo replacement filter select menu",
        "Failed to update replacement filters.",
        err,
      );
    }
    return;
  }
};

const handleButtonInteraction = async (
  interaction: Interaction,
  cocService: CoCService
): Promise<void> => {
  if (!interaction.isButton()) return;

  if (isCwlSeasonCustomId(interaction.customId)) {
    await handleCwlSeasonInteraction(interaction, cocService);
    return;
  }

  if (isRosterEditHubCustomId(interaction.customId)) {
    await handleRosterEditHubInteraction(interaction, cocService);
    return;
  }

  if (isReleaseNoteButton(interaction.customId)) {
    await handleReleaseNoteButton(interaction);
    return;
  }

  if (isTicketRecruitmentCustomId(interaction.customId)) {
    await handleRecruitmentButton(interaction, cocService);
    return;
  }

  if (isTicketClaimButtonCustomId(interaction.customId)) {
    await handleTicketClaimButton(interaction);
    return;
  }

  if (isTicketTranscriptOpenCustomId(interaction.customId)) {
    await handleTicketTranscriptOpenButton(interaction);
    return;
  }

  if (isTicketUnscheduleCustomId(interaction.customId)) {
    await handleTicketUnscheduleButton(interaction);
    return;
  }

  if (isTicketCloseCustomId(interaction.customId)) {
    await handleTicketCloseInteraction(interaction);
    return;
  }

  if (isTicketClosedControlCustomId(interaction.customId)) {
    await handleTicketClosedControlInteraction(interaction);
    return;
  }

  if (isBaseContestCustomId(interaction.customId)) {
    await handleBaseContestComponent(interaction);
    return;
  }

  if (isLayoutPostCustomId(interaction.customId)) {
    await handleLayoutButtonInteraction(interaction);
    return;
  }

  if (isSyncLeaderAccountsButtonCustomId(interaction.customId)) {
    await handleSyncLeaderAccountsButtonInteraction(interaction);
    return;
  }

  if (isClanHealthNavigationButtonCustomId(interaction.customId)) {
    await handleClanHealthNavigationButtonInteraction(interaction);
    return;
  }

  if (isBotStatusRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleBotStatusRefreshButtonInteraction(interaction);
    } catch (err) {
      console.error(`Bot status refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh bot status.",
        });
      }
    }
    return;
  }

  if (isBotPollStatusRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleBotPollStatusRefreshButtonInteraction(interaction);
    } catch (err) {
      console.error(`Bot poll status refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh bot poll status.",
        });
      }
    }
    return;
  }

  if (isBotPollJobRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleBotPollJobRefreshButtonInteraction(interaction);
    } catch (err) {
      console.error(`Bot poll job refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh bot poll job.",
        });
      }
    }
    return;
  }

  if (isAccountProfileCustomId(interaction.customId)) {
    await handleAccountProfile(interaction, cocService);
    return;
  }

  if (isTodoPageButtonCustomId(interaction.customId)) {
    try {
      await handleTodoPageButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Todo page button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update todo page.",
        });
      }
    }
    return;
  }

  if (isTodoRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleTodoRefreshButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Todo refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh todo data.",
        });
      }
    }
    return;
  }

  if (isRaidsButtonCustomId(interaction.customId)) {
    try {
      await handleRaidsButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Raids dashboard button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update the raids dashboard.",
        });
      }
    }
    return;
  }

  if (isRaidsReviewButtonCustomId(interaction.customId)) {
    try {
      await handleRaidsReviewButton(interaction);
    } catch (err) {
      console.error(`Raids review button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ ephemeral: true, content: "Failed to update the raid review." });
      }
    }
    return;
  }

  if (isRaidsHistoryButtonCustomId(interaction.customId)) {
    try {
      await handleRaidsHistoryButton(interaction);
    } catch (err) {
      console.error(`Raids history button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ ephemeral: true, content: "Failed to update the raid history." });
      }
    }
    return;
  }

  if (isRaidsIntelButtonCustomId(interaction.customId)) {
    try {
      await handleRaidsIntelButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Raids intel button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update the raids intel view.",
        });
      }
    }
    return;
  }

  if (isCompoHeatMapRefCopyButtonCustomId(interaction.customId)) {
    try {
      await handleCompoHeatMapRefCopyButton(interaction);
    } catch (err) {
      console.error(`Compo heatmapref copy button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to build the HeatMapRef copy text.",
        });
      }
    }
    return;
  }

  if (isCompoReplacementButtonCustomId(interaction.customId)) {
    try {
      await handleCompoReplacementButton(interaction);
    } catch (err) {
      console.error(`Compo replacements button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open replacement candidates.",
        });
      }
    }
    return;
  }

  if (isLinkStatusPageButtonCustomId(interaction.customId)) {
    try {
      await handleLinkStatusPageButton(interaction as any);
    } catch (err) {
      console.error(`Link status page button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update link status.",
        });
      }
    }
    return;
  }

  if (isLinkListSortButtonCustomId(interaction.customId)) {
    try {
      await handleLinkListSortButton(interaction, cocService);
    } catch (err) {
      console.error(`Link list sort button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update link list sort.",
        });
      }
    }
    return;
  }

  if (isLinkListRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleLinkListRefreshButton(interaction as any, cocService);
    } catch (err) {
      console.error(`Link list refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh link list data.",
        });
      }
    }
    return;
  }

  if (isDashboardStatusButtonCustomId(interaction.customId)) {
    try {
      await handleDashboardStatusButton(interaction);
    } catch (err) {
      console.error(`Dashboard status button failed: ${formatError(err)}`);
      const content = "Failed to load availability and claims.";
      if (interaction.deferred || interaction.replied) await interaction.editReply(content).catch(() => undefined);
      else await interaction.reply({ ephemeral: true, content }).catch(() => undefined);
    }
    return;
  }

  if (isSyncTimeFwaClanListRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleSyncTimeFwaClanListRefreshButton(interaction as any);
    } catch (err) {
      console.error(`Sync time FWA clan list refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh the FWA clan list.",
        });
      }
    }
    return;
  }

  if (isLinkEmbedAccountButtonCustomId(interaction.customId)) {
    try {
      await handleLinkEmbedButtonInteraction(interaction);
    } catch (err) {
      console.error(`Link embed button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open link modal.",
        });
      }
    }
    return;
  }

  if (isReminderLinkButtonCustomId(interaction.customId)) {
    try {
      await handleReminderLinkButtonInteraction(interaction);
    } catch (err) {
      console.error(`Reminder link button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open reminder link confirmation.",
        });
      }
    }
    return;
  }

  if (isReminderLinkConfirmButtonCustomId(interaction.customId)) {
    try {
      await handleReminderLinkConfirmButtonInteraction(interaction);
    } catch (err) {
      console.error(`Reminder link confirm button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to confirm reminder link.",
        });
      }
    }
    return;
  }

  if (isReminderLinkCancelButtonCustomId(interaction.customId)) {
    try {
      await handleReminderLinkCancelButtonInteraction(interaction);
    } catch (err) {
      console.error(`Reminder link cancel button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to cancel reminder link.",
        });
      }
    }
    return;
  }

  if (isCwlRotationImportButtonCustomId(interaction.customId)) {
    try {
      await handleCwlRotationImportButtonInteraction(interaction);
    } catch (err) {
      console.error(`CWL rotation import preview button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update the CWL rotation import preview.",
        });
      }
    }
    return;
  }

  if (isCwlRotationShowButtonCustomId(interaction.customId)) {
    try {
      await handleCwlRotationShowButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`CWL rotation show button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update the CWL rotation show view.",
        });
      }
    }
    return;
  }

  if (isRosterSignupButtonCustomId(interaction.customId)) {
    try {
      await handleRosterSignupButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`CWL roster signup button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update the CWL signup roster.",
        });
      }
    }
    return;
  }

  if (isRosterPostRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleRosterPostRefreshButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh the roster post.",
        });
      }
    }
    return;
  }

  if (isRosterManagePageButtonCustomId(interaction.customId)) {
    try {
      await handleRosterManagePageButtonInteraction(interaction);
    } catch (err) {
      console.error(`Roster manage page button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update roster manage session.",
        });
      }
    }
    return;
  }

  if (isRosterManageActionButtonCustomId(interaction.customId)) {
    try {
      await handleRosterManageActionButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster manage action button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update roster manage session.",
        });
      }
    }
    return;
  }

  if (isRosterPostChangeGroupCustomId(interaction.customId)) {
    try {
      await handleRosterPostChangeGroupActionButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster change group button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update change group settings.",
        });
      }
    }
    return;
  }

  if (isRosterPostChangeRosterCustomId(interaction.customId)) {
    try {
      await handleRosterPostChangeRosterActionButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster change roster button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update change roster settings.",
        });
      }
    }
    return;
  }

  if (isRosterManageWeightOpenButtonCustomId(interaction.customId)) {
    try {
      await handleRosterManageWeightOpenButtonInteraction(interaction);
    } catch (err) {
      console.error(`Roster weight button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open roster weight input.",
        });
      }
    }
    return;
  }

  if (isRosterRemoveButtonCustomId(interaction.customId)) {
    try {
      await handleRosterRemoveButtonInteraction(interaction);
    } catch (err) {
      console.error(`CWL roster remove button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open roster removal.",
        });
      }
    }
    return;
  }

  if (isRosterPostSettingsButtonCustomId(interaction.customId)) {
    try {
      await handleRosterPostSettingsButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster settings button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open roster settings.",
        });
      }
    }
    return;
  }

  if (isRosterPostUsersActionButtonCustomId(interaction.customId)) {
    try {
      await handleRosterPostSettingsActionButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster settings user action button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update roster settings.",
        });
      }
    }
    return;
  }

  if (isRosterReportPingButtonCustomId(interaction.customId)) {
    try {
      await handleRosterReportPingButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster report ping button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open roster ping.",
        });
      }
    }
    return;
  }

  if (isRosterPingActionButtonCustomId(interaction.customId)) {
    try {
      await handleRosterPingActionButtonInteraction(interaction);
    } catch (err) {
      console.error(`Roster ping confirmation button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to post the roster ping.",
        });
      }
    }
    return;
  }

  if (isRosterPostClearButtonCustomId(interaction.customId)) {
    try {
      await handleRosterPostClearButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster clear confirmation button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to clear the roster.",
        });
      }
    }
    return;
  }

  if (isRosterSelectionActionButtonCustomId(interaction.customId)) {
    try {
      await handleRosterSelectionActionButtonInteraction(interaction, cocService);
    } catch (err) {
      console.error(`Roster selection action button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update roster selection.",
        });
      }
    }
    return;
  }

  if (isGlobalPostButtonCustomId(interaction.customId)) {
    const parsed = parseGlobalPostButtonCustomId(interaction.customId);
    if (!parsed) return;

    if (interaction.user.id !== parsed.userId) {
      await interaction.reply({
        ephemeral: true,
        content: "Only the command requester can use this button.",
      });
      return;
    }

    const channel = interaction.channel;
    if (!channel?.isTextBased() || !("send" in channel)) {
      await interaction.reply({
        ephemeral: true,
        content: "Could not post to this channel.",
      });
      return;
    }

    try {
      await channel.send(
        buildNonNotifyingPostToChannelPayload({
          content: truncateDiscordContent(interaction.message.content || ""),
          embeds: interaction.message.embeds.map((embed) => embed.toJSON()),
        }),
      );
      await interaction.reply({
        ephemeral: true,
        content: "Posted to channel.",
      });
    } catch (err) {
      console.error(`Global post button failed: ${formatError(err)}`);
      await interaction.reply({
        ephemeral: true,
        content: "Failed to post to channel. Check bot permissions and try again.",
      });
    }
    return;
  }

  if (isDeferConfigResetChannelButtonCustomId(interaction.customId)) {
    try {
      await handleDeferConfigResetChannelButtonInteraction(interaction);
    } catch (err) {
      console.error(`Defer config reset-channel button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to reset the defer channel override.",
        });
      }
    }
    return;
  }

  if (isPointsPostButtonCustomId(interaction.customId)) {
    try {
      await handlePointsPostButton(interaction);
    } catch (err) {
      console.error(`Points post button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to post points message to channel.",
        });
      }
    }
  }

  if (isCwlPreviewCustomId(interaction.customId)) {
    try {
      await handleFwaBaseSwapCwlPreviewInteraction(interaction);
    } catch (err) {
      console.error(`FWA base-swap CWL preview button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to process base-swap preview action.",
        });
      }
    }
    return;
  }

  if (isFwaBaseSwapSplitPostButtonCustomId(interaction.customId)) {
    try {
      await handleFwaBaseSwapSplitPostButton(interaction);
    } catch (err) {
      console.error(`FWA base-swap split-post button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to process base-swap split-post action.",
        });
      }
    }
    return;
  }

  if (isFwaComplianceViewButtonCustomId(interaction.customId)) {
    try {
      await handleFwaComplianceViewButton(interaction);
    } catch (err) {
      console.error(`FWA compliance view button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update compliance view.",
        });
      }
    }
    return;
  }

  if (isFwaWeightViewButtonCustomId(interaction.customId)) {
    try {
      await handleFwaWeightViewButton(interaction);
    } catch (err) {
      console.error(`FWA weight view button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update weight view.",
        });
      }
    }
    return;
  }

  if (isFwaMatchCopyButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchCopyButton(interaction);
    } catch (err) {
      console.error(`FWA match copy button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to toggle match view.",
        });
      }
    }
  }

  if (isFwaMatchTieBreakerButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchTieBreakerButton(interaction);
    } catch (err) {
      console.error(`FWA match tie-breaker button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open tie-breaker rules.",
        });
      }
    }
  }

  if (isFwaMatchTypeActionButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchTypeActionButton(interaction);
    } catch (err) {
      console.error(`FWA match type action button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to apply match type update.",
        });
      }
    }
  }

  if (isFwaMatchTypeEditButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchTypeEditButton(interaction);
    } catch (err) {
      console.error(`FWA match type edit button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open match type options.",
        });
      }
    }
  }

  if (isFwaOutcomeActionButtonCustomId(interaction.customId)) {
    try {
      await handleFwaOutcomeActionButton(interaction);
    } catch (err) {
      console.error(`FWA outcome action button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to reverse expected outcome.",
        });
      }
    }
  }

  if (isFwaMatchAllianceButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchAllianceButton(interaction, cocService);
    } catch (err) {
      console.error(`FWA match alliance button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open alliance view.",
        });
      }
    }
  }

  if (isFwaMatchSyncActionButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchSyncActionButton(interaction);
    } catch (err) {
      console.error(`FWA match sync action button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to sync points-site data.",
        });
      }
    }
  }

  if (isFwaMatchSkipSyncActionButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchSkipSyncActionButton(interaction);
    } catch (err) {
      console.error(`FWA match skip-sync action button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to apply skip-sync action.",
        });
      }
    }
  }

  if (isFwaMatchSkipSyncConfirmButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchSkipSyncConfirmButton(interaction);
    } catch (err) {
      console.error(`FWA match skip-sync confirm button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to confirm skip-sync action.",
        });
      }
    }
  }

  if (isFwaMatchSkipSyncUndoButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchSkipSyncUndoButton(interaction);
    } catch (err) {
      console.error(`FWA match skip-sync undo button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to undo skip-sync action.",
        });
      }
    }
  }

  if (isFwaMatchSendMailButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchSendMailButton(interaction);
    } catch (err) {
      console.error(`FWA match send-mail button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to open war mail preview.",
        });
      }
    }
  }

  if (isFwaMailGateResumeButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMailGateResumeButton(interaction);
    } catch (err) {
      console.error(`FWA mail gate resume button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to continue in match view.",
        });
      }
    }
  }

  if (isFwaMailConfirmButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMailConfirmButton(interaction);
    } catch (err) {
      console.error(`FWA mail confirm button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to send war mail.",
        });
      }
    }
  }

  if (isFwaMailOutcomeSelectionButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMailOutcomeSelectionButton(interaction);
    } catch (err) {
      console.error(`FWA mail outcome selection button failed: ${formatError(err)}`);
      if (interaction.deferred) {
        await interaction
          .editReply({
            content: "Failed to update the expected outcome.",
            embeds: [],
            components: [],
          })
          .catch(() => undefined);
      } else if (!interaction.replied) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to update the expected outcome.",
        });
      }
    }
  }

  if (isFwaMailConfirmNoPingButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMailConfirmNoPingButton(interaction);
    } catch (err) {
      console.error(`FWA mail confirm-no-ping button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to send war mail.",
        });
      }
    }
  }

  if (isFwaMailBackButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMailBackButton(interaction);
    } catch (err) {
      console.error(`FWA mail back button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to restore the match view.",
        });
      }
    }
  }

  if (isFwaMailRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMailRefreshButton(interaction);
    } catch (err) {
      console.error(`FWA mail refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh war mail.",
        });
      }
    }
  }

  if (isFwaMatchChecklistNewPlayersButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchChecklistNewPlayersButton(interaction);
    } catch (err) {
      console.error(`FWA match checklist new-players button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ ephemeral: true, content: "Failed to list new players." });
      }
    }
  }

  if (isFwaMatchChecklistRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleFwaMatchChecklistRefreshButton(interaction);
    } catch (err) {
      console.error(`FWA match checklist refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh the checklist post.",
        });
      }
    }
  }

  if (isNotifyWarRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleNotifyWarRefreshButton(interaction);
    } catch (err) {
      console.error(`Notify war refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh battle-day embed.",
        });
      }
    }
  }

  if (isNotifyWarEndedViewButtonCustomId(interaction.customId)) {
    try {
      await handleNotifyWarEndedViewButton(interaction);
    } catch (err) {
      console.error(`Notify war-ended view button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "This war-end view expired.",
        });
      }
    }
  }

  if (isNotifyWarPreviewPostButtonCustomId(interaction.customId)) {
    try {
      await handleNotifyWarPreviewPostButton(interaction, cocService);
    } catch (err) {
      console.error(`Notify war preview post button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to post previewed war embed.",
        });
      }
    }
  }

  if (isCompoFillPageButtonCustomId(interaction.customId)) {
    try {
      await handleCompoFillPageButton(interaction);
    } catch (err) {
      console.error(`Compo fill page button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to load compo fill page.",
        });
      }
    }
    return;
  }

  if (isCompoRefreshButtonCustomId(interaction.customId)) {
    try {
      await handleCompoRefreshButton(interaction, cocService);
    } catch (err) {
      console.error(`Compo refresh button failed: ${formatError(err)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          ephemeral: true,
          content: "Failed to refresh compo output.",
        });
      }
    }
  }
};

const handleModalSubmit = async (
  interaction: ModalSubmitInteraction,
  _cocService: CoCService,
): Promise<void> => {
  if (isCwlSeasonCustomId(interaction.customId)) {
    await handleCwlSeasonInteraction(interaction, _cocService);
    return;
  }

  if (isRosterEditHubCustomId(interaction.customId)) {
    await handleRosterEditHubInteraction(interaction, _cocService);
    return;
  }

  if (isReleaseNoteModal(interaction.customId)) {
    await handleReleaseNoteModal(interaction);
    return;
  }
  if (isTicketRecruitmentCustomId(interaction.customId)) {
    await handleRecruitmentModal(interaction, _cocService);
    return;
  }

  if (isTicketModalCustomId(interaction.customId)) {
    try {
      await handleTicketModalSubmit(interaction);
    } catch (err) {
      console.error(`Ticket modal submit failed: ${formatError(err)}`);
    }
    return;
  }

  const isPostModal = isPostModalCustomId(interaction.customId);
  const isRecruitmentModal = isRecruitmentModalCustomId(interaction.customId);
  const isLinkEmbedModal = isLinkEmbedModalCustomId(interaction.customId);
  const isSayModal = isSayModalCustomId(interaction.customId);
  const isRosterWeightModal = isRosterManageWeightModalCustomId(interaction.customId);
  if (!isPostModal && !isRecruitmentModal && !isLinkEmbedModal && !isSayModal && !isRosterWeightModal) {
    return;
  }

  try {
    if (isLinkEmbedModal) {
      await handleLinkEmbedModalSubmit(interaction);
      return;
    }

    if (isSayModal) {
      const allowed = await commandPermissionService.canUseAnyTarget(["say"], interaction);
      if (!allowed) {
        await interaction.reply({
          content: "You do not have permission to use /say.",
          ephemeral: true,
        });
        return;
      }
      await handleSayModalSubmit(interaction);
      return;
    }

    if (isRosterWeightModal) {
      await handleRosterManageWeightModalSubmit(interaction, _cocService);
      return;
    }

    const targets = isPostModal
      ? ["sync:time:post", "sync"]
      : ["recruitment:edit", "recruitment"];
    const allowed = await commandPermissionService.canUseAnyTarget(targets, interaction);
    if (!allowed) {
      await interaction.reply({
        content: isPostModal
          ? "You do not have permission to use /sync."
          : "You do not have permission to use /recruitment.",
        ephemeral: true,
      });
      return;
    }

    if (isPostModal) {
      await handlePostModalSubmit(interaction);
      return;
    }
    await handleRecruitmentModalSubmit(interaction);
  } catch (err) {
    console.error(`Modal submit failed: ${formatError(err)}`);
    const message = isMissingBotPermissionsError(err)
      ? missingPermissionMessage("that modal action")
      : "Something went wrong.";

    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        content: truncateDiscordContent(message),
        ephemeral: true,
      });
      return;
    }

    if (interaction.deferred) {
      await interaction.editReply(truncateDiscordContent(message));
    }
  }
};

/** `/account` is also a personal app: it works in DMs and in servers where Dusk is not installed. */
function isUserAppCommand(commandName: string): boolean {
  return commandName === "account" && accountProfileEnabled();
}

/**
 * Purpose: a banned server stays banned for the global command. Only the server install is governed; a member's own
 * personal install works anywhere.
 */
function isUserAppBlocked(interaction: { guildId: string | null; authorizingIntegrationOwners?: unknown }): boolean {
  const { guildId } = interaction;
  const owners = interaction.authorizingIntegrationOwners as Record<string, string | undefined> | undefined;
  if (!guildId || guildId === (process.env.GUILD_ID ?? "")) return false;
  if (owners && owners["0"] !== guildId) return false;
  return !platformGuildAccess.allows(guildId);
}

/** Purpose: route one profile button or list and answer if it fails. */
async function handleAccountProfile(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  cocService: CoCService,
): Promise<void> {
  try {
    await handleAccountProfileInteraction(interaction.client, interaction, cocService);
  } catch (err) {
    console.error(`Account profile control failed: ${formatError(err)}`);
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ ephemeral: true, content: "Could not update this profile. Run `/account` again." }).catch(() => undefined);
    }
  }
}

const SETUP_FIRST_REPLY = "An administrator needs to finish `/dusk setup` in this server first.";

/** Purpose: outside `GUILD_ID`, `/clan` is the server's own clan list, never the FWA command. */
export function resolveSlashCommand(commandName: string, guildId: string | null): Command | undefined {
  const variant = GUILD_SERVER_COMMANDS.get(commandName);
  if (variant && guildId !== (process.env.GUILD_ID ?? "")) return variant;
  return Commands.find((c) => c.name === commandName);
}

const handleAutocomplete = async (
  interaction: AutocompleteInteraction
): Promise<void> => {
  if (isUserAppCommand(interaction.commandName) ? isUserAppBlocked(interaction)
    : !isCurrentAdditionalGuildCommandAllowed(interaction.guildId, interaction.commandName)
      || await commandWaitsForSetup(interaction.guildId, interaction.commandName)) {
    await interaction.respond([]).catch(() => undefined);
    return;
  }
  const slashCommand = resolveSlashCommand(interaction.commandName, interaction.guildId);
  if (!slashCommand?.autocomplete) {
    try {
      await interaction.respond([]);
    } catch {
      // no-op
    }
    return;
  }

  try {
    await slashCommand.autocomplete(interaction);
  } catch (err) {
    console.error(`Autocomplete failed: ${formatError(err)}`);
    try {
      await interaction.respond([]);
    } catch {
      // no-op
    }
  }
};

const handleSlashCommand = async (
  client: Client,
  interaction: ChatInputCommandInteraction,
  cocService: CoCService
): Promise<void> => {
  const slashCommand = resolveSlashCommand(interaction.commandName, interaction.guildId);
  const personalCommand = isPersonalCommandUse(
    interaction,
    interaction.commandName,
    interaction.commandName === "potion" ? interaction.options.getSubcommand(false) : null,
  );

  if (isUserAppCommand(interaction.commandName) ? isUserAppBlocked(interaction)
    : !personalCommand && !isCurrentAdditionalGuildCommandAllowed(interaction.guildId, interaction.commandName)) {
    await interaction.reply({ ephemeral: true, content: "This command is not available in this server." });
    return;
  }

  if (!personalCommand && !isUserAppCommand(interaction.commandName)
    && await commandWaitsForSetup(interaction.guildId, interaction.commandName, getInteractionSubcommandPath(interaction))) {
    await interaction.reply({ ephemeral: true, content: SETUP_FIRST_REPLY });
    return;
  }

  if (!slashCommand) {
    try {
      await interaction.reply({
        ephemeral: true,
        content: truncateDiscordContent("An error has occurred"),
      });
    } catch {
      // no-op
    }
    return;
  }
  if (interaction.commandName === "compo") {
    const sub = interaction.options.getSubcommand(false) ?? "unknown";
    console.log(
      `[compo-command] stage=handler_resolved command=compo subcommand=${sub} handler=${slashCommand.name}.run`
    );
  }

  const commandName = interaction.commandName;
  const subcommand = getInteractionSubcommandPath(interaction);
  const runId = `${interaction.id}:${Date.now().toString(36)}`;
  const startedAtMs = Date.now();
  let lifecycleFinalized = false;

  const logCommandOutcome = (input: {
    status: "completed" | "failed";
    outcome: "handler_completed" | "handler_failed";
    durationMs: number;
    errorCategory?: string;
    errorCode?: string;
    timeout?: boolean;
  }) => {
    const subcommandField = subcommand || "root";
    const fields = [
      "[interaction]",
      "stage=command_outcome",
      `command=${commandName}`,
      `subcommand=${subcommandField}`,
      `guild=${interaction.guildId ?? "DM"}`,
      `user=${interaction.user.id}`,
      `interaction=${interaction.id}`,
      `runId=${runId}`,
      `durationMs=${input.durationMs}`,
      `status=${input.status}`,
      `outcome=${input.outcome}`,
    ];
    if (input.errorCategory) fields.push(`errorCategory=${input.errorCategory}`);
    if (input.errorCode) fields.push(`errorCode=${input.errorCode}`);
    if (typeof input.timeout === "boolean") fields.push(`timeout=${input.timeout}`);
    if (input.status === "failed") {
      dozzleLog.error(fields.join(" "));
      return;
    }
    dozzleLog.info(fields.join(" "));
  };

  const recordSuccess = () => {
    if (lifecycleFinalized) return;
    lifecycleFinalized = true;
    logCommandOutcome({
      status: "completed",
      outcome: "handler_completed",
      durationMs: Date.now() - startedAtMs,
    });
    telemetryIngest.recordCommandLifecycle({
      status: "success",
      guildId: interaction.guildId ?? "global",
      userId: interaction.user.id,
      commandName,
      subcommand,
      runId,
      interactionId: interaction.id,
      durationMs: Date.now() - startedAtMs,
    });
  };

  const recordFailure = (input: {
    errorCategory: string;
    errorCode: string;
    timeout: boolean;
  }) => {
    if (lifecycleFinalized) return;
    lifecycleFinalized = true;
    logCommandOutcome({
      status: "failed",
      outcome: "handler_failed",
      durationMs: Date.now() - startedAtMs,
      errorCategory: input.errorCategory,
      errorCode: input.errorCode,
      timeout: input.timeout,
    });
    telemetryIngest.recordCommandLifecycle({
      status: "failure",
      guildId: interaction.guildId ?? "global",
      userId: interaction.user.id,
      commandName,
      subcommand,
      runId,
      interactionId: interaction.id,
      durationMs: Date.now() - startedAtMs,
      errorCategory: input.errorCategory,
      errorCode: input.errorCode,
      timeout: input.timeout,
    });
  };

  telemetryIngest.recordCommandLifecycle({
    status: "start",
    guildId: interaction.guildId ?? "global",
    userId: interaction.user.id,
    commandName,
    subcommand,
    runId,
    interactionId: interaction.id,
  });

  try {
    await runWithTelemetryContext(
      {
        runId,
        guildId: interaction.guildId ?? "global",
        userId: interaction.user.id,
        commandName,
        subcommand,
        interactionId: interaction.id,
      },
      async () => {
        const permissionStartedAtMs = Date.now();
        const targets = getCommandTargetsFromInteraction(interaction);
        // A personal-app use in a server without Dusk is not governed by that server's role settings.
        const personalUse = personalCommand || (isUserAppCommand(interaction.commandName) &&
          (!interaction.guildId || interaction.authorizingIntegrationOwners?.["0"] !== interaction.guildId));
        // The server `/clan` enforces its own permissions; these targets name the FWA command.
        const allowed = personalUse || slashCommand === GuildClanCommand || await commandPermissionService.canUseAnyTarget(
          targets,
          interaction
        );
        telemetryIngest.recordStageTiming({
          stage: "permission_check",
          status: allowed ? "success" : "failure",
          guildId: interaction.guildId ?? "global",
          commandName,
          subcommand,
          runId,
          durationMs: Date.now() - permissionStartedAtMs,
        });

        if (!allowed) {
          recordFailure({
            errorCategory: "permission",
            errorCode: "PERMISSION_DENIED",
            timeout: false,
          });
          const permissionMessage = `You do not have permission to use /${interaction.commandName}.`;
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply({
              content: permissionMessage,
            });
          } else {
            await interaction.reply({
              content: permissionMessage,
              ephemeral: true,
            });
          }
          return;
        }

        const autoVisibilityEnabled = !COMMANDS_WITH_CUSTOM_VISIBILITY.has(
          interaction.commandName
        );
        if (autoVisibilityEnabled) {
          const visibility = getRequestedVisibility(interaction);
          const isPublic = visibility === "public";
          // Posting uses the bot's own membership of the channel, which a personal install does not have.
          const withoutPostButton = isPublic || personalCommand;
          const originalDeferReply = interaction.deferReply.bind(interaction);
          const originalReply = interaction.reply.bind(interaction);
          const originalEditReply = interaction.editReply.bind(interaction);
          const originalFollowUp = interaction.followUp.bind(interaction);

          (interaction as any).deferReply = async (options?: Record<string, unknown>) =>
            originalDeferReply({
              ...(options ?? {}),
              ephemeral: !isPublic,
            });

          (interaction as any).reply = async (options: unknown) =>
            originalReply(
              maybeAttachPostButton(
                coerceInteractionResponseVisibility(options, isPublic),
                interaction.user.id,
                withoutPostButton
              ) as
                | string
                | Record<string, unknown>
            );

          (interaction as any).editReply = async (options: unknown) =>
            originalEditReply(
              maybeAttachPostButton(options, interaction.user.id, withoutPostButton) as
                | string
                | Record<string, unknown>
            );

          (interaction as any).followUp = async (options: unknown) =>
            originalFollowUp(
              maybeAttachPostButton(
                coerceInteractionResponseVisibility(options, isPublic),
                interaction.user.id,
                withoutPostButton
              ) as
                | string
                | Record<string, unknown>
            );
        }

        const executionStartedAtMs = Date.now();
        const handlerName = `${slashCommand.name}.run`;
        const shouldWatchHandlerRun = interaction.commandName === "compo";
        const handlerRunWatchdogTimers: ReturnType<typeof setTimeout>[] = [];
        let handlerRunSettled = false;
        const clearHandlerRunWatchdogTimers = () => {
          while (handlerRunWatchdogTimers.length > 0) {
            const timer = handlerRunWatchdogTimers.pop();
            if (timer) clearTimeout(timer);
          }
        };
        const scheduleHandlerRunWatchdog = (thresholdMs: number) => {
          if (!shouldWatchHandlerRun) return;
          const timer = setTimeout(() => {
            if (handlerRunSettled) return;
            logHandlerRunStillRunning({
              interaction,
              runId,
              handlerName,
              thresholdMs,
              durationMs: Date.now() - executionStartedAtMs,
              activeHandleSummary:
                thresholdMs >= 8000 ? buildActiveHandleSummary() : undefined,
            });
          }, thresholdMs);
          handlerRunWatchdogTimers.push(timer);
        };
        scheduleHandlerRunWatchdog(3000);
        scheduleHandlerRunWatchdog(8000);
        scheduleHandlerRunWatchdog(15000);
        scheduleHandlerRunWatchdog(30000);
        try {
          const runFn = (slashCommand as { run?: unknown }).run;
          const runFnType = typeof runFn;
          const runFnName = runFnType === "function" ? (runFn as { name?: string }).name || "" : "";
          const handlerKeys = Object.keys(slashCommand as unknown as Record<string, unknown>).sort();
          if (interaction.commandName === "compo") {
            console.log(
              `[interaction] stage=before_handler_run command=compo subcommand=${subcommand} handler=${handlerName} guild=${interaction.guildId ?? "DM"} user=${interaction.user.id} interaction=${interaction.id} runId=${runId} runFnType=${runFnType} runFnName=${runFnName} handlerKeys=${handlerKeys.join(",")}`,
            );
            logHandlerRunBegin({
              interaction,
              runId,
              handlerName,
              runFnType,
              runFnName,
              handlerKeys,
            });
          }
          if (runFnType !== "function") {
            throw new TypeError(`Handler ${handlerName} is not callable.`);
          }
          await (runFn as (
            client: Client,
            interaction: ChatInputCommandInteraction,
            cocService: CoCService,
          ) => Promise<void>).call(slashCommand, client, interaction, cocService);
          handlerRunSettled = true;
          clearHandlerRunWatchdogTimers();
          if (interaction.commandName === "compo") {
            logHandlerRunDone({
              interaction,
              runId,
              handlerName,
              durationMs: Date.now() - executionStartedAtMs,
            });
            console.log(
              `[interaction] stage=after_handler_run command=compo subcommand=${subcommand} handler=${handlerName} guild=${interaction.guildId ?? "DM"} user=${interaction.user.id} interaction=${interaction.id} runId=${runId} runFnType=${runFnType} runFnName=${runFnName}`,
            );
          }
          telemetryIngest.recordStageTiming({
            stage: "command_execute",
            status: "success",
            guildId: interaction.guildId ?? "global",
            commandName,
            subcommand,
            runId,
            durationMs: Date.now() - executionStartedAtMs,
          });
          if (getTelemetryContext()?.answeredWithError) {
            recordFailure({ errorCategory: "internal", errorCode: "ERROR_REPLY", timeout: false });
          } else recordSuccess();
        } catch (err) {
          handlerRunSettled = true;
          clearHandlerRunWatchdogTimers();
          if (interaction.commandName === "compo") {
            logHandlerRunFailure({
              interaction,
              runId,
              handlerName,
              durationMs: Date.now() - executionStartedAtMs,
              error: err,
            });
          }
          telemetryIngest.recordStageTiming({
            stage: "command_execute",
            status: "failure",
            guildId: interaction.guildId ?? "global",
            commandName,
            subcommand,
            runId,
            durationMs: Date.now() - executionStartedAtMs,
          });
          const failure = toFailureTelemetry(err);
          recordFailure({
            errorCategory: failure.errorCategory,
            errorCode: failure.errorCode,
            timeout: failure.timeout,
          });
          throw err;
        }
      }
    );
  } catch (err) {
    if (!lifecycleFinalized) {
      const failure = toFailureTelemetry(err);
      recordFailure({
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        timeout: failure.timeout,
      });
    }
    dozzleLog.error(`Command failed: ${formatError(err)}`);
    const message = isMissingBotPermissionsError(err)
      ? missingPermissionMessage(`/${interaction.commandName}`)
      : "Something went wrong.";

    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(truncateDiscordContent(message));
        return;
      }

      await interaction.reply({
        content: truncateDiscordContent(message),
        ephemeral: true,
      });
    } catch (responseErr) {
      const code = getDiscordErrorCode(responseErr);
      // 10062 Unknown interaction: token expired/invalid; cannot recover.
      if (code === 10062) {
        dozzleLog.warn(
          `Failed to send error response for /${interaction.commandName}: interaction expired (10062).`
        );
        return;
      }
      // 40060 already acknowledged: try editReply as final fallback.
      if (code === 40060) {
        await interaction
          .editReply(truncateDiscordContent(message))
          .catch(() => undefined);
        return;
      }

      dozzleLog.error(
        `Failed to send error response for /${interaction.commandName}: ${formatError(responseErr)}`
      );
    }
  }
};
