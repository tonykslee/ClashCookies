import {
  buildCompoStateMobilePanels,
  formatCompoStateMobileTableNotes,
  wrapCompoStateMobileCell,
} from "../helper/compoStateMobileTable";

import {
  ActionRowBuilder,
  APIActionRowComponent,
  APIComponentInMessageActionRow,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ComponentType,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import { Command } from "../Command";
import { normalizeClashTagBareInput } from "../helper/clashTag";
import type { HeatMapRef } from "@prisma/client";
import {
  COMPO_ADVICE_VIEWS,
  type CompoAdviceView,
} from "../helper/compoAdviceEngine";
import {
  getCompoActualStateViewLabel,
  type CompoActualStateView,
} from "../helper/compoActualStateView";
import {
  BLACKLIST_HEAT_MAP_REF_LIMITATIONS_NOTE,
  buildHeatMapRefDisplayRows,
} from "../helper/heatMapRefDisplay";
import {
  buildCompoAdviceDetailFields,
  buildCompoAdviceFields,
  buildCompoAdviceFooter,
  compoBandLabel,
} from "../helper/compoAdviceRender";
import { formatError } from "../helper/formatError";
import { getCompoWarDisplayBucket } from "../helper/compoWarWeightBuckets";
import { normalizeCompoClanDisplayName } from "../helper/compoDisplay";
import { DISCORD_CONTENT_LIMIT } from "../helper/discordContent";
import { emojiResolverService } from "../services/emoji/EmojiResolverService";
import { prisma } from "../prisma";
import { safeReply } from "../helper/safeReply";
import { CoCService } from "../services/CoCService";
import {
  CompoAdviceService,
  type CompoAdviceReadResult,
} from "../services/CompoAdviceService";
import { CommandPermissionService } from "../services/CommandPermissionService";
import { isCompoReferenceBandSupported } from "../helper/compoAdviceComparison";
import { CompoActualStateService } from "../services/CompoActualStateService";
import {
  CompoFillService,
  isCompoFillPageButtonCustomId as isCompoFillPageButtonCustomIdFromService,
  parseCompoFillPageCustomId,
} from "../services/CompoFillService";
import { CompoFillBusyError } from "../services/compoFillRuntime";
import {
  CompoPlaceService,
} from "../services/CompoPlaceService";
import {
  CompoReplacementService,
  filterAndSortCompoReplacementCandidates,
  type CompoReplacementCandidate,
  type CompoReplacementFilter,
  type CompoReplacementTypeFilter,
  type CompoReplacementResolution,
} from "../services/CompoReplacementService";
import { CompoWarStateService } from "../services/CompoWarStateService";
import {
  compoRefreshGuard,
  type CompoRefreshGuard,
  type CompoRefreshMode,
} from "../services/CompoRefreshGuard";
import { buildFwaWeightPageUrl } from "../services/FwaWeightCatalogService";
import { blacklistHeatmapRefService } from "../services/BlacklistHeatmapRefService";
import { HeatMapRefDisplayService } from "../services/HeatMapRefDisplayService";
import {
  GoogleSheetMode,
  GoogleSheetReadError,
  GoogleSheetReadErrorCode,
} from "../services/GoogleSheetsService";
import { getTelemetryContext } from "../services/telemetry/context";
import { loadCompoActualStateContext, type CompoActualStateContext } from "../services/CompoActualStateService";

console.info("[compo-command] stage=compo_module_loaded");

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

const COMPO_ACTUAL_STATE_VISIBLE_VIEWS: readonly CompoActualStateView[] = [
  "raw",
  "auto",
];

function normalizeCompoActualStateView(
  view?: string | null,
): CompoActualStateView {
  return view === "raw" ? "raw" : "auto";
}

function getSubcommandSafe(interaction: ChatInputCommandInteraction): string {
  if (interaction.commandName === "find-clan") return "place";
  try {
    return interaction.options.getSubcommand(false) ?? "unknown";
  } catch {
    return "unknown";
  }
}

function readModeSafe(interaction: ChatInputCommandInteraction): GoogleSheetMode | null {
  try {
    return readMode(interaction);
  } catch {
    return null;
  }
}

function readVisibilitySafe(
  interaction: ChatInputCommandInteraction,
): { visibility: string; error: unknown | null } {
  try {
    return {
      visibility: interaction.options.getString("visibility", false) ?? "private",
      error: null,
    };
  } catch (error) {
    return {
      visibility: "private",
      error,
    };
  }
}

function isEphemeralCompoMessage(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
): boolean {
  const flags = interaction.message?.flags as
    | { has?: (flag: number) => boolean }
    | number
    | null
    | undefined;
  if (typeof flags === "number") {
    return (flags & MessageFlags.Ephemeral) === MessageFlags.Ephemeral;
  }
  return typeof flags?.has === "function" && flags.has(MessageFlags.Ephemeral);
}

function formatCompoRefreshRelativeTimestamp(timestampMs: number): string {
  return `<t:${Math.floor(timestampMs / 1000)}:R>`;
}

function getCompoRefreshGuardRejectionMessage(input: {
  mode: CompoRefreshMode;
  reason: "busy" | "cooldown";
  availableAt: number;
}): string {
  const modeLabel = input.mode.toUpperCase();
  if (input.reason === "busy") {
    return `${modeLabel} refresh is already running. Try again after it finishes.`;
  }
  return `${modeLabel} refresh is on cooldown. Next available ${formatCompoRefreshRelativeTimestamp(input.availableAt)}.`;
}

function getCompoRefreshErrorType(error: unknown): string {
  if (error instanceof Error && error.name.trim()) return error.name.trim().slice(0, 80);
  return typeof error === "string" ? "string_error" : "unknown_error";
}

function logCompoStage(
  interaction: ChatInputCommandInteraction,
  stage: string,
  detail: Record<string, string | number | boolean | null | undefined> = {},
): void {
  const base = {
    stage,
    command: "compo",
    subcommand: getSubcommandSafe(interaction),
    guild: interaction.guildId ?? "DM",
    user: interaction.user.id,
  };
  const fields = { ...base, ...detail };
  const serialized = Object.entries(fields)
    .map(([k, v]) => `${k}=${String(v ?? "")}`)
    .join(" ");
  console.log(`[compo-command] ${serialized}`);
}

function logCompoRefreshStage(
  interaction: ButtonInteraction,
  stage: string,
  detail: Record<string, string | number | boolean | null | undefined> = {},
): void {
  const fields = {
    stage,
    command: "compo",
    subcommand: "button",
    guild: interaction.guildId ?? "DM",
    user: interaction.user.id,
    ...detail,
  };
  const serialized = Object.entries(fields)
    .map(([key, value]) => `${key}=${String(value ?? "")}`)
    .join(" ");
  console.log(`[compo-command] ${serialized}`);
}

function truncateDiagnosticText(input: string, maxLength = 220): string {
  if (input.length <= maxLength) return input;
  return `${input.slice(0, maxLength)}...[len=${input.length}]`;
}

function safeFormatUnknownError(error: unknown): string {
  const safeRead = (getter: () => unknown): string | null => {
    try {
      const value = getter();
      if (typeof value !== "string") return null;
      const normalized = value.trim();
      return normalized ? normalized : null;
    } catch {
      return null;
    }
  };

  try {
    if (error === null || error === undefined) {
      return "Unknown error";
    }
    if (typeof error === "string") {
      return truncateDiagnosticText(error, 1500);
    }
    if (typeof error === "number" || typeof error === "boolean" || typeof error === "bigint") {
      return truncateDiagnosticText(String(error), 1500);
    }

    const name = safeRead(() => (error as { name?: unknown }).name);
    const message = safeRead(() => (error as { message?: unknown }).message);
    const stack = safeRead(() => (error as { stack?: unknown }).stack);
    const parts: string[] = [];
    if (name) parts.push(`name=${truncateDiagnosticText(name, 120)}`);
    if (message) parts.push(`message=${truncateDiagnosticText(message, 500)}`);
    if (stack) parts.push(`stack=${truncateDiagnosticText(stack, 1000)}`);
    if (parts.length > 0) {
      return truncateDiagnosticText(parts.join(" | "), 1800);
    }

    try {
      return truncateDiagnosticText(Object.prototype.toString.call(error), 200);
    } catch {
      return "Unhandled non-error throw";
    }
  } catch {
    return "Unformattable error";
  }
}

function getCompoRunCatchFallbackMessage(input: {
  subcommand: string | null;
  mode: string | null;
  error: unknown;
}): string {
  if (input.subcommand === "fill") {
    return "Failed to start compo fill recommendations. Try again in a moment.";
  }
  if (input.subcommand === "state" && input.mode === "war") {
    return mapCompoWarStateErrorToMessage("load");
  }
  if (input.subcommand === "state") {
    return mapCompoActualStateErrorToMessage("load");
  }
  if (input.subcommand === "heatmapref") {
    return mapCompoHeatMapRefErrorToMessage("load");
  }
  if (input.subcommand === "place") {
    return mapCompoPlaceErrorToMessage("load");
  }
  if (input.subcommand === "advice") {
    return mapCompoAdviceErrorToMessage("load");
  }
  return mapCompoSheetErrorToMessage(input.error);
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
          if (seen.has(current as object)) {
            return "[Circular]";
          }
          seen.add(current as object);
        }
        return current;
      },
      2,
    );
    if (!text) return "null";
    return text.length <= maxLength
      ? text
      : `${text.slice(0, maxLength)}...[len=${text.length}]`;
  } catch (error) {
    return truncateDiagnosticText(`"<unstringifiable:${safeFormatUnknownError(error)}>"`, maxLength);
  }
}

function logCompoRunCatchError(input: {
  interaction: ChatInputCommandInteraction;
  subcommand: string;
  mode: GoogleSheetMode | null;
  error: unknown;
  safeError: string;
}): void {
  try {
    const telemetryContext = getTelemetryContext();
    const details = {
      command: "compo",
      subcommand: input.subcommand,
      mode: input.mode ?? null,
      guildId: input.interaction.guildId ?? null,
      userId: input.interaction.user.id,
      interactionId: input.interaction.id,
      runId: telemetryContext?.runId ?? null,
      deferred: Boolean(input.interaction.deferred),
      replied: Boolean(input.interaction.replied),
      errorType: input.error === null ? "null" : typeof input.error,
      error: input.safeError,
    };
    console.error(
      `[compo-command-error] stage=run_catch_raw details=${safeDiagnosticJson(details, 30000, 1000)}`,
    );
  } catch {
    // best-effort only
  }
}

const COMPO_MODE_CHOICES = [
  { name: "Actual Roster", value: "actual" },
  { name: "War Roster", value: "war" },
];

function readMode(interaction: ChatInputCommandInteraction): GoogleSheetMode {
  const rawMode = interaction.options.getString("mode", false);
  return rawMode === "war" ? "war" : "actual";
}

const COMPO_HEATMAPREF_COPY_PREFIX = "compo-heatmapref-copy";
const COMPO_HEATMAPREF_MODE_CHOICES = [
  {
    name: "fwa",
    value: "fwa",
  },
  {
    name: "blacklist",
    value: "blacklist",
  },
] as const;

type CompoHeatMapRefMode = "fwa" | "blacklist";

function normalizeCompoHeatMapRefMode(value: string | null | undefined): CompoHeatMapRefMode {
  return value === "blacklist" ? "blacklist" : "fwa";
}
const COMPO_REFRESH_PREFIX = "compo-refresh";
const COMPO_REPLACEMENTS_PREFIX = "compo-replacements";
const COMPO_REFRESH_LABEL = "Refresh Data";
const COMPO_REFRESH_LOADING_LABEL = "Refreshing...";
const COMPO_REPLACEMENTS_LABEL = "Show replacements";
const COMPO_REPLACEMENTS_PAGE_LIMIT = 3600;
const COMPO_ERROR_MESSAGE_BY_CODE: Record<GoogleSheetReadErrorCode, string> = {
  SHEET_LINK_MISSING: "No compo sheet is linked for this server.",
  SHEET_PROXY_UNAUTHORIZED:
    "The linked compo sheet could not be accessed because the sheet proxy is not authorized.",
  SHEET_ACCESS_DENIED:
    "The linked compo sheet exists, but this bot does not currently have access to read it.",
  SHEET_RANGE_INVALID:
    "The linked compo sheet does not contain the expected AllianceDashboard layout.",
  SHEET_READ_FAILURE:
    "The compo sheet could not be read due to a sheet service error.",
};

type CompoRefreshPayload =
  | {
      kind: "state";
      userId: string;
      mode: "war";
    }
  | {
      kind: "state";
      userId: string;
      mode: "actual";
      actualView: CompoActualStateView;
    }
  | {
      kind: "advice";
      userId: string;
      mode: "war";
      targetTag: string;
  }
  | {
      kind: "advice";
      userId: string;
      mode: "actual";
      adviceView: CompoAdviceView;
      targetTag: string;
      customBandIndex: number | null;
      customBandCount: number;
      /** Upper bound of a leader-chosen total-weight band; absent for automatic planning. */
      targetBandMax?: number;
  }
  | {
      kind: "advice-details";
      userId: string;
      mode: "war" | "actual";
      targetTag: string;
      targetBandMax?: number;
  }
  | {
      kind: "advice-target";
      userId: string;
      targetTag: string;
  }
  | {
      kind: "advice-clan";
      userId: string;
      mode: "war" | "actual";
      targetTag: string;
      adviceView?: CompoAdviceView;
      customBandIndex?: number | null;
      customBandCount?: number;
    }
  | {
      kind: "view";
      userId: string;
      target: "state";
      actualView: CompoActualStateView;
    }
  | {
      kind: "view";
      userId: string;
      target: "advice";
      adviceView: CompoAdviceView;
      targetTag: string;
      customBandIndex: number | null;
      customBandCount: number;
    }
  | {
      kind: "advice-band";
      userId: string;
      targetTag: string;
      customBandCount: number;
      customBandIndex: number;
      direction: "prev" | "next";
    }
  | {
      kind: "place";
      userId: string;
      weight: number;
      page?: number;
      pageDirection?: "prev" | "next";
    }
  | {
      kind: "fill";
      userId: string;
    };

function buildCompoRefreshCustomId(payload: CompoRefreshPayload): string {
  if (payload.kind === "state") {
    if (payload.mode === "actual") {
      return `${COMPO_REFRESH_PREFIX}:state:${payload.userId}:actual:${normalizeCompoActualStateView(payload.actualView)}`;
    }
    return `${COMPO_REFRESH_PREFIX}:state:${payload.userId}:war`;
  }
  if (payload.kind === "advice") {
    if (payload.mode === "actual") {
      const base = `${COMPO_REFRESH_PREFIX}:advice:${payload.userId}:actual:${payload.adviceView}:${payload.targetTag}:${Math.trunc(payload.customBandCount)}`;
      const encoded = payload.customBandIndex === null || payload.customBandIndex === undefined
        ? `${base}:0`
        : `${base}:${Math.trunc(payload.customBandIndex)}`;
      return payload.targetBandMax === undefined ? encoded : `${encoded}:${Math.trunc(payload.targetBandMax)}`;
    }
    return `${COMPO_REFRESH_PREFIX}:advice:${payload.userId}:war:${payload.targetTag}`;
  }
  if (payload.kind === "advice-details") {
    return `${COMPO_REFRESH_PREFIX}:advice-details:${payload.userId}:${payload.mode}:${payload.targetTag}:${Math.trunc(payload.targetBandMax ?? 0)}`;
  }
  if (payload.kind === "advice-target") {
    return `${COMPO_REFRESH_PREFIX}:advice-target:${payload.userId}:${payload.targetTag}`;
  }
  if (payload.kind === "advice-clan") {
    if (payload.mode === "actual") {
      const base = `${COMPO_REFRESH_PREFIX}:advice-clan:${payload.userId}:actual:${payload.targetTag}:${payload.adviceView ?? "auto"}`;
      return `${base}:${Math.trunc(payload.customBandCount ?? 0)}:${Math.trunc(payload.customBandIndex ?? 0)}`;
    }
    return `${COMPO_REFRESH_PREFIX}:advice-clan:${payload.userId}:war:${payload.targetTag}`;
  }
  if (payload.kind === "view") {
    if (payload.target === "advice") {
      const base = `${COMPO_REFRESH_PREFIX}:view:${payload.userId}:advice:${payload.adviceView}:${payload.targetTag}:${Math.trunc(payload.customBandCount)}`;
      return payload.customBandIndex === null || payload.customBandIndex === undefined
        ? `${base}:0`
        : `${base}:${Math.trunc(payload.customBandIndex)}`;
    }
    return `${COMPO_REFRESH_PREFIX}:view:${payload.userId}:state:${payload.actualView}`;
  }
  if (payload.kind === "advice-band") {
    return `${COMPO_REFRESH_PREFIX}:advice-band:${payload.userId}:${payload.targetTag}:${Math.trunc(payload.customBandCount)}:${Math.trunc(payload.customBandIndex)}:${payload.direction}`;
  }
  if (payload.kind === "place") {
    if (payload.page !== undefined && payload.pageDirection) {
      return `${COMPO_REFRESH_PREFIX}:place:${payload.userId}:${Math.trunc(payload.weight)}:p:${Math.trunc(payload.page)}:${payload.pageDirection}`;
    }
    return `${COMPO_REFRESH_PREFIX}:place:${payload.userId}:${Math.trunc(payload.weight)}`;
  }
  return `${COMPO_REFRESH_PREFIX}:fill:${payload.userId}`;
}

function parseCompoRefreshCustomId(
  customId: string,
): CompoRefreshPayload | null {
  const parts = String(customId ?? "").split(":");
  if (parts[0] !== COMPO_REFRESH_PREFIX) return null;
  const kind = parts[1];
  const userId = parts[2];
  if (!kind || !userId) return null;
  if (kind === "state") {
    const mode = parts[3];
    if (mode === "war" && parts.length === 4) {
      return {
        kind: "state",
        userId,
        mode,
      };
    }
    if (
      mode === "actual" &&
      (parts.length === 4 || parts.length === 5)
    ) {
      return {
        kind: "state",
        userId,
        mode,
        actualView: normalizeCompoActualStateView(parts[4]),
      };
    }
    return null;
  }
  if (kind === "advice") {
    const mode = parts[3];
    if (mode === "war" && parts.length === 5) {
      const targetTag = normalizeTag(parts[4] ?? "");
      if (!targetTag) return null;
      return {
        kind: "advice",
        userId,
        mode,
        targetTag,
      };
    }
    if (mode === "actual" && parts.length >= 6 && parts.length <= 9) {
      const targetBandMax = parts.length === 9 ? Number(parts[8]) : undefined;
      if (targetBandMax !== undefined && (!Number.isSafeInteger(targetBandMax) || targetBandMax <= 0)) return null;
      const adviceView = parts[4];
      const targetTag = normalizeTag(parts[5] ?? "");
      const customBandCount =
        parts.length >= 7 ? Number(parts[6]) : 0;
      const customBandIndexRaw =
        parts.length >= 8 ? Number(parts[7]) : null;
      if (
        !targetTag ||
        !COMPO_ADVICE_VIEWS.includes(adviceView as CompoAdviceView) ||
        (parts.length >= 7 &&
          (!Number.isFinite(customBandCount) || customBandCount < 0)) ||
        (parts.length >= 8 &&
          (typeof customBandIndexRaw !== "number" ||
            !Number.isFinite(customBandIndexRaw) ||
            customBandIndexRaw < 0))
      ) {
        return null;
      }
      return {
        ...(targetBandMax === undefined ? {} : { targetBandMax }),
        kind: "advice",
        userId,
        mode,
        adviceView: adviceView as CompoAdviceView,
        targetTag,
        customBandCount: Math.trunc(customBandCount),
        customBandIndex:
          typeof customBandIndexRaw === "number"
            ? Math.trunc(customBandIndexRaw)
            : null,
      };
    }
    return null;
  }
  if (kind === "advice-details" && parts.length === 6) {
    const mode = parts[3];
    const targetTag = normalizeTag(parts[4] ?? "");
    const targetBandMax = Number(parts[5]);
    if ((mode !== "war" && mode !== "actual") || !targetTag || !Number.isSafeInteger(targetBandMax) || targetBandMax < 0) {
      return null;
    }
    return { kind, userId, mode, targetTag, ...(targetBandMax > 0 ? { targetBandMax } : {}) };
  }
  if (kind === "advice-target" && parts.length === 4) {
    const targetTag = normalizeTag(parts[3] ?? "");
    return targetTag ? { kind, userId, targetTag } : null;
  }
  if (kind === "advice-clan") {
    const mode = parts[3];
    if (mode === "war" && parts.length === 5) {
      const targetTag = normalizeTag(parts[4] ?? "");
      if (!targetTag) return null;
      return {
        kind: "advice-clan",
        userId,
        mode,
        targetTag,
      };
    }
    if (mode === "actual" && parts.length === 8) {
      const targetTag = normalizeTag(parts[4] ?? "");
      const adviceView = parts[5];
      const customBandCount = Number(parts[6]);
      const customBandIndex = Number(parts[7]);
      if (
        !targetTag ||
        !COMPO_ADVICE_VIEWS.includes(adviceView as CompoAdviceView) ||
        !Number.isFinite(customBandCount) ||
        customBandCount < 0 ||
        !Number.isFinite(customBandIndex) ||
        customBandIndex < 0
      ) {
        return null;
      }
      return {
        kind: "advice-clan",
        userId,
        mode,
        targetTag,
        adviceView: adviceView as CompoAdviceView,
        customBandCount: Math.trunc(customBandCount),
        customBandIndex: Math.trunc(customBandIndex),
      };
    }
    return null;
  }
  if (kind === "view" && parts.length >= 5) {
    const target = parts[3];
    if (target === "state" && parts.length === 5) {
      return {
        kind: "view",
        userId,
        target,
        actualView: normalizeCompoActualStateView(parts[4]),
      };
    }
    if (
      target === "advice" &&
      (parts.length === 6 || parts.length === 7 || parts.length === 8)
    ) {
      const adviceView = parts[4];
      const targetTag = normalizeTag(parts[5] ?? "");
      const customBandCount =
        parts.length >= 7 ? Number(parts[6]) : 0;
      const customBandIndexRaw =
        parts.length === 8 ? Number(parts[7]) : null;
      if (
        !targetTag ||
        !COMPO_ADVICE_VIEWS.includes(adviceView as CompoAdviceView) ||
        (parts.length >= 7 &&
          (!Number.isFinite(customBandCount) || customBandCount < 0)) ||
        (parts.length === 8 &&
          (typeof customBandIndexRaw !== "number" ||
            !Number.isFinite(customBandIndexRaw) ||
            customBandIndexRaw < 0))
      ) {
        return null;
      }
      return {
        kind: "view",
        userId,
        target,
        adviceView: adviceView as CompoAdviceView,
        targetTag,
        customBandCount: Math.trunc(customBandCount),
        customBandIndex:
          typeof customBandIndexRaw === "number"
            ? Math.trunc(customBandIndexRaw)
            : null,
      };
    }
    return null;
  }
  if (kind === "advice-band" && parts.length === 7) {
    const targetTag = normalizeTag(parts[3] ?? "");
    const customBandCount = Number(parts[4]);
    const customBandIndex = Number(parts[5]);
    const direction = parts[6];
    if (
      !targetTag ||
      !Number.isFinite(customBandCount) ||
      customBandCount < 0 ||
      !Number.isFinite(customBandIndex) ||
      customBandIndex < 0 ||
      (direction !== "prev" && direction !== "next")
    ) {
      return null;
    }
    return {
      kind: "advice-band",
      userId,
      targetTag,
      customBandCount: Math.trunc(customBandCount),
      customBandIndex: Math.trunc(customBandIndex),
      direction,
    };
  }
  if (kind === "place" && (parts.length === 4 || parts.length === 7)) {
    const value = parts[3];
    if (!value) return null;
    const weight = Number(value);
    if (!Number.isFinite(weight) || weight <= 0) return null;
    if (parts.length === 7) {
      const page = Number(parts[5]);
      const direction = parts[6];
      if (parts[4] !== "p" || !Number.isInteger(page) || page < 0 || (direction !== "prev" && direction !== "next")) {
        return null;
      }
      return {
        kind: "place",
        userId,
        weight: Math.trunc(weight),
        page,
        pageDirection: direction,
      };
    }
    return {
      kind: "place",
      userId,
      weight: Math.trunc(weight),
    };
  }
  if (kind === "fill" && parts.length === 3) {
    return {
      kind: "fill",
      userId,
    };
  }
  return null;
}

export function isCompoRefreshButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${COMPO_REFRESH_PREFIX}:`);
}

export function isCompoFillPageButtonCustomId(customId: string): boolean {
  return isCompoFillPageButtonCustomIdFromService(customId);
}

type CompoReplacementExplorerState = {
  userId: string;
  weight: number;
  page: number;
  clanTag: string | null;
  view: "priority" | "all";
  types: CompoReplacementTypeFilter[];
  minimumViolations: number;
};

const COMPO_REPLACEMENT_TYPE_ORDER: readonly CompoReplacementTypeFilter[] = [
  "filler",
  "inactive",
  "unlinked",
  "improves",
  "violations",
];
const COMPO_REPLACEMENT_THRESHOLD_OPTIONS = [0, 1, 2, 3, 5] as const;
const COMPO_REPLACEMENT_TYPE_MASK: Record<CompoReplacementTypeFilter, number> = {
  filler: 1,
  inactive: 2,
  unlinked: 4,
  improves: 8,
  violations: 16,
};

type CompoReplacementButtonCustomId =
  | { kind: "open"; userId: string; weight: number }
  | { kind: "page"; state: CompoReplacementExplorerState; direction: "prev" | "next" }
  | { kind: "view"; state: CompoReplacementExplorerState; view: "priority" | "all" }
  | { kind: "reset"; userId: string; weight: number };

type CompoReplacementSelectCustomId = {
  kind: "select";
  field: "clan" | "type" | "threshold";
  state: CompoReplacementExplorerState;
};

function replacementTypesToMask(types: readonly CompoReplacementTypeFilter[]): number {
  return types.reduce((mask, type) => mask | COMPO_REPLACEMENT_TYPE_MASK[type], 0);
}

function replacementMaskToTypes(mask: number): CompoReplacementTypeFilter[] {
  return COMPO_REPLACEMENT_TYPE_ORDER.filter(
    (type) => (mask & COMPO_REPLACEMENT_TYPE_MASK[type]) !== 0,
  );
}

function normalizeReplacementExplorerState(
  state: CompoReplacementExplorerState,
): CompoReplacementExplorerState {
  return {
    ...state,
    page: Math.max(0, Math.trunc(state.page)),
    clanTag: state.clanTag ? normalizeTag(state.clanTag) || null : null,
    view: state.view === "all" ? "all" : "priority",
    types: [...new Set(state.types)].filter((type) =>
      COMPO_REPLACEMENT_TYPE_ORDER.includes(type),
    ),
    minimumViolations: COMPO_REPLACEMENT_THRESHOLD_OPTIONS.includes(
      state.minimumViolations as (typeof COMPO_REPLACEMENT_THRESHOLD_OPTIONS)[number],
    )
      ? state.minimumViolations
      : 0,
  };
}

function encodeReplacementExplorerState(state: CompoReplacementExplorerState): string[] {
  const normalized = normalizeReplacementExplorerState(state);
  return [
    normalized.userId,
    String(Math.trunc(normalized.weight)),
    String(Math.trunc(normalized.page)),
    normalized.clanTag ?? "-",
    normalized.view === "all" ? "a" : "p",
    replacementTypesToMask(normalized.types).toString(36),
    String(normalized.minimumViolations),
  ];
}

function parseReplacementExplorerState(parts: string[]): CompoReplacementExplorerState | null {
  if (parts.length !== 7) return null;
  const [userId, weightValue, pageValue, clanValue, viewValue, maskValue, thresholdValue] = parts;
  const weight = Number(weightValue);
  const page = Number(pageValue);
  const mask = Number.parseInt(maskValue ?? "", 36);
  const minimumViolations = Number(thresholdValue);
  if (
    !userId ||
    !Number.isFinite(weight) ||
    weight <= 0 ||
    !Number.isFinite(page) ||
    page < 0 ||
    !Number.isFinite(mask) ||
    mask < 0 ||
    (viewValue !== "p" && viewValue !== "a") ||
    !COMPO_REPLACEMENT_THRESHOLD_OPTIONS.includes(
      minimumViolations as (typeof COMPO_REPLACEMENT_THRESHOLD_OPTIONS)[number],
    )
  ) {
    return null;
  }
  const clanTag = clanValue === "-" ? null : normalizeTag(clanValue ?? "");
  if (clanValue !== "-" && !clanTag) return null;
  return {
    userId,
    weight: Math.trunc(weight),
    page: Math.trunc(page),
    clanTag,
    view: viewValue === "a" ? "all" : "priority",
    types: replacementMaskToTypes(mask),
    minimumViolations,
  };
}

function buildCompoReplacementCustomId(payload: CompoReplacementButtonCustomId): string {
  if (payload.kind === "open") {
    return `${COMPO_REPLACEMENTS_PREFIX}:open:${payload.userId}:${Math.trunc(payload.weight)}`;
  }
  if (payload.kind === "reset") {
    return `${COMPO_REPLACEMENTS_PREFIX}:rs:${payload.userId}:${Math.trunc(payload.weight)}`;
  }
  if (payload.kind === "view") {
    const state = normalizeReplacementExplorerState({
      ...payload.state,
      page: 0,
      types: [],
      view: payload.view,
    });
    return `${COMPO_REPLACEMENTS_PREFIX}:vw:${encodeReplacementExplorerState(state).join(":")}`;
  }
  return `${COMPO_REPLACEMENTS_PREFIX}:pg:${encodeReplacementExplorerState(payload.state).join(":")}:${payload.direction === "prev" ? "b" : "n"}`;
}

function buildCompoReplacementSelectCustomId(
  payload: Pick<CompoReplacementSelectCustomId, "field" | "state">,
): string {
  const fieldCode = payload.field === "clan" ? "c" : payload.field === "type" ? "t" : "h";
  return `${COMPO_REPLACEMENTS_PREFIX}:s:${fieldCode}:${encodeReplacementExplorerState(payload.state).join(":")}`;
}

function parseCompoReplacementCustomId(customId: string): CompoReplacementButtonCustomId | null {
  const parts = String(customId ?? "").split(":");
  if (parts[0] !== COMPO_REPLACEMENTS_PREFIX) return null;
  const action = parts[1];
  if (action === "open" && parts.length === 4) {
    const weight = Number(parts[3]);
    if (!parts[2] || !Number.isFinite(weight) || weight <= 0) return null;
    return { kind: "open", userId: parts[2], weight: Math.trunc(weight) };
  }
  if (action === "page" && parts.length === 6) {
    const weight = Number(parts[3]);
    const page = Number(parts[4]);
    if (
      !parts[2] ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      !Number.isFinite(page) ||
      page < 0 ||
      (parts[5] !== "prev" && parts[5] !== "next")
    ) return null;
    return {
      kind: "page",
      state: {
        userId: parts[2],
        weight: Math.trunc(weight),
        page: Math.trunc(page),
        clanTag: null,
        view: "priority",
        types: [],
        minimumViolations: 0,
      },
      direction: parts[5],
    };
  }
  if (action === "pg" && parts.length === 10) {
    const state = parseReplacementExplorerState(parts.slice(2, 9));
    const direction = parts[9];
    if (!state || (direction !== "b" && direction !== "n")) return null;
    return { kind: "page", state, direction: direction === "b" ? "prev" : "next" };
  }
  if (action === "vw" && parts.length === 9) {
    const state = parseReplacementExplorerState(parts.slice(2, 9));
    if (!state) return null;
    return { kind: "view", state, view: state.view };
  }
  if (action === "rs" && parts.length === 4) {
    const weight = Number(parts[3]);
    if (!parts[2] || !Number.isFinite(weight) || weight <= 0) return null;
    return { kind: "reset", userId: parts[2], weight: Math.trunc(weight) };
  }
  return null;
}

function parseCompoReplacementSelectCustomId(
  customId: string,
): CompoReplacementSelectCustomId | null {
  const parts = String(customId ?? "").split(":");
  if (parts[0] !== COMPO_REPLACEMENTS_PREFIX || parts[1] !== "s" || parts.length !== 10) {
    return null;
  }
  const fieldMap = { c: "clan", t: "type", h: "threshold" } as const;
  const field = fieldMap[parts[2] as keyof typeof fieldMap];
  const state = parseReplacementExplorerState(parts.slice(3));
  return field && state ? { kind: "select", field, state } : null;
}

export const buildCompoReplacementCustomIdForTest = buildCompoReplacementCustomId;
export const parseCompoReplacementCustomIdForTest = parseCompoReplacementCustomId;
export const buildCompoReplacementSelectCustomIdForTest = buildCompoReplacementSelectCustomId;
export const parseCompoReplacementSelectCustomIdForTest = parseCompoReplacementSelectCustomId;

export function isCompoReplacementButtonCustomId(customId: string): boolean {
  return parseCompoReplacementCustomId(customId) !== null;
}

export function isCompoAdviceClanSelectMenuCustomId(customId: string): boolean {
  const parsed = parseCompoRefreshCustomId(customId);
  return parsed?.kind === "advice-clan" || parsed?.kind === "advice-target";
}

function buildCompoRefreshActionRow(
  customId: string,
  options?: { loading?: boolean; trailingButton?: ButtonBuilder | null },
): ActionRowBuilder<ButtonBuilder> {
  const loading = options?.loading ?? false;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(customId)
      .setLabel(loading ? COMPO_REFRESH_LOADING_LABEL : COMPO_REFRESH_LABEL)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(loading),
  );
  if (options?.trailingButton) {
    row.addComponents(options.trailingButton);
  }
  return row;
}

function buildCompoReplacementOpenButton(input: {
  userId: string;
  weight: number;
  loading?: boolean;
}): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(
      buildCompoReplacementCustomId({
        kind: "open",
        userId: input.userId,
        weight: input.weight,
      }),
    )
    .setLabel(COMPO_REPLACEMENTS_LABEL)
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(input.loading ?? false);
}

function buildCompoReplacementPagerRow(input: {
  state: CompoReplacementExplorerState;
  totalPages: number;
  loading?: boolean;
}): ActionRowBuilder<ButtonBuilder> {
  const loading = input.loading ?? false;
  const state = normalizeReplacementExplorerState(input.state);
  const prevDisabled = loading || state.page <= 0;
  const nextDisabled = loading || state.page >= input.totalPages - 1;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(
        buildCompoReplacementCustomId({
          kind: "page",
          state,
          direction: "prev",
        }),
      )
      .setLabel("Prev")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(prevDisabled),
    new ButtonBuilder()
      .setCustomId(
        buildCompoReplacementCustomId({
          kind: "page",
          state,
          direction: "next",
        }),
      )
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(nextDisabled),
  );
}

const COMPO_REPLACEMENT_TYPE_LABELS: Record<CompoReplacementTypeFilter, string> = {
  filler: "🧍 Filler",
  inactive: "😴 Inactive",
  unlinked: "📵 Unlinked",
  improves: "📈 Improves fit",
  violations: "⚠ Violations",
};

function buildCompoReplacementFilterSummary(input: {
  state: CompoReplacementExplorerState;
  context: CompoActualStateContext;
}): string {
  const state = normalizeReplacementExplorerState(input.state);
  const clan = state.clanTag
    ? input.context.clans.find((candidate) => normalizeTag(candidate.clanTag) === state.clanTag)
    : null;
  const clanLabel = clan
    ? clan.shortName?.trim() || abbreviateClan(normalizeCompoClanDisplayName(clan.clanName))
    : "All clans";
  const filterLabel =
    state.types.length > 0
      ? state.types.map((type) => COMPO_REPLACEMENT_TYPE_LABELS[type].replace(/^\S+\s/, "")).join(", ")
      : state.view === "all"
        ? "All"
        : "Priority";
  const violationLabel = state.minimumViolations > 0 ? `${state.minimumViolations}+` : "Any";
  return `Filters: ${clanLabel} · ${filterLabel} · Violations: ${violationLabel}`;
}

function buildCompoReplacementExplorerComponents(input: {
  state: CompoReplacementExplorerState;
  context: CompoActualStateContext;
  resolution: CompoReplacementResolution;
  totalPages: number;
  loading?: boolean;
}): Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> {
  const state = normalizeReplacementExplorerState(input.state);
  const loading = input.loading ?? false;
  const candidateClanTags = new Set(
    input.resolution.candidates.map((candidate) => normalizeTag(candidate.clanTag)),
  );
  const clanChoices = input.context.clans
    .filter((clan) => candidateClanTags.has(normalizeTag(clan.clanTag)))
    .map((clan) => ({
      tag: normalizeTag(clan.clanTag),
      label: clan.shortName?.trim() || abbreviateClan(normalizeCompoClanDisplayName(clan.clanName)),
    }))
    .filter((choice, index, list) => choice.tag && list.findIndex((item) => item.tag === choice.tag) === index);
  const selectedClan = clanChoices.find((choice) => choice.tag === state.clanTag);
  const limitedClanChoices = clanChoices.slice(0, 24);
  if (selectedClan && !limitedClanChoices.some((choice) => choice.tag === selectedClan.tag)) {
    limitedClanChoices[limitedClanChoices.length - 1] = selectedClan;
  }

  const clanMenu = new StringSelectMenuBuilder()
    .setCustomId(buildCompoReplacementSelectCustomId({ field: "clan", state }))
    .setPlaceholder(selectedClan ? `Clan: ${selectedClan.label}` : "All clans")
    .setMinValues(1)
    .setMaxValues(1)
    .setDisabled(loading)
    .addOptions(
      { label: "All clans", value: "all", default: state.clanTag === null },
      ...limitedClanChoices.map((choice) => ({
        label: choice.label.slice(0, 100),
        value: choice.tag,
        default: choice.tag === state.clanTag,
      })),
    );

  const typeMenu = new StringSelectMenuBuilder()
    .setCustomId(buildCompoReplacementSelectCustomId({ field: "type", state }))
    .setPlaceholder(state.types.length > 0 ? "Replacement types selected" : "Replacement types (optional)")
    .setMinValues(0)
    .setMaxValues(COMPO_REPLACEMENT_TYPE_ORDER.length)
    .setDisabled(loading)
    .addOptions(
      COMPO_REPLACEMENT_TYPE_ORDER.map((type) => ({
        label: COMPO_REPLACEMENT_TYPE_LABELS[type],
        value: type,
        default: state.types.includes(type),
      })),
    );

  const thresholdMenu = new StringSelectMenuBuilder()
    .setCustomId(buildCompoReplacementSelectCustomId({ field: "threshold", state }))
    .setPlaceholder(state.minimumViolations > 0 ? `${state.minimumViolations}+ violations` : "Any violations")
    .setMinValues(1)
    .setMaxValues(1)
    .setDisabled(loading)
    .addOptions(
      COMPO_REPLACEMENT_THRESHOLD_OPTIONS.map((threshold) => ({
        label: threshold === 0 ? "Any" : `${threshold}+`,
        value: String(threshold),
        default: threshold === state.minimumViolations,
      })),
    );

  const viewButtons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildCompoReplacementCustomId({ kind: "view", state, view: "priority" }))
      .setLabel("Priority")
      .setStyle(state.types.length === 0 && state.view === "priority" ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(loading),
    new ButtonBuilder()
      .setCustomId(buildCompoReplacementCustomId({ kind: "view", state, view: "all" }))
      .setLabel("All")
      .setStyle(state.types.length === 0 && state.view === "all" ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(loading),
    new ButtonBuilder()
      .setCustomId(buildCompoReplacementCustomId({ kind: "reset", userId: state.userId, weight: state.weight }))
      .setLabel("Reset Filters")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(loading),
  );

  return [
    viewButtons,
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(clanMenu),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(typeMenu),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(thresholdMenu),
    buildCompoReplacementPagerRow({ state, totalPages: input.totalPages, loading }),
  ];
}

function buildCompoActualViewActionRow(input: {
  userId: string;
  target: "state" | "advice";
  targetTag?: string;
  selectedView: CompoActualStateView;
  loading?: boolean;
}): ActionRowBuilder<ButtonBuilder> {
  const loading = input.loading ?? false;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    COMPO_ACTUAL_STATE_VISIBLE_VIEWS.map((view) =>
      (() => {
        const payload =
          input.target === "advice"
            ? {
                kind: "view" as const,
                userId: input.userId,
                target: "advice" as const,
                adviceView: view as CompoAdviceView,
                targetTag: input.targetTag ?? "",
                customBandIndex: null,
                customBandCount: 0,
              }
            : {
                kind: "view" as const,
                userId: input.userId,
                target: "state" as const,
                actualView: view,
              };
        return new ButtonBuilder()
          .setCustomId(buildCompoRefreshCustomId(payload))
          .setLabel(getCompoActualStateViewLabel(view))
          .setStyle(
            input.selectedView === view
              ? ButtonStyle.Primary
              : ButtonStyle.Secondary,
          )
          .setDisabled(loading);
      })(),
    ),
  );
}

type CompoAdviceClanChoice = {
  tag: string;
  name: string;
};

function buildCompoAdviceClanSelectRow(input: {
  userId: string;
  mode: "war" | "actual";
  targetTag: string | null;
  adviceView?: CompoAdviceView;
  customBandIndex?: number | null;
  customBandCount?: number;
  trackedClanChoices: readonly CompoAdviceClanChoice[];
  loading?: boolean;
}): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const choices = [...input.trackedClanChoices]
    .map((choice) => ({
      tag: normalizeTag(choice.tag),
      name: choice.name?.trim() || choice.tag,
    }))
    .filter((choice, index, list) => {
      if (!choice.tag) return false;
      return list.findIndex((entry) => entry.tag === choice.tag) === index;
    })
    .slice(0, 25);
  if (choices.length === 0) {
    return null;
  }

  const selectedChoice = choices.find(
    (choice) => choice.tag === normalizeTag(input.targetTag ?? ""),
  );
  const menu = new StringSelectMenuBuilder()
    .setCustomId(
      buildCompoRefreshCustomId({
        kind: "advice-clan",
        userId: input.userId,
        mode: input.mode,
        targetTag: normalizeTag(input.targetTag ?? selectedChoice?.tag ?? choices[0]!.tag),
        adviceView: input.adviceView,
        customBandIndex: input.customBandIndex,
        customBandCount: input.customBandCount,
      }),
    )
    .setPlaceholder(
      selectedChoice
        ? `Viewing: ${normalizeCompoClanDisplayName(selectedChoice.name)} (#${selectedChoice.tag})`
        : "Select a tracked clan",
    )
    .setMinValues(1)
    .setMaxValues(1)
    .setDisabled(input.loading ?? false);

  menu.addOptions(
    choices.map((choice) => ({
      label: `${normalizeCompoClanDisplayName(choice.name)} (#${choice.tag})`.slice(0, 100),
      value: choice.tag,
      default: choice.tag === selectedChoice?.tag,
    })),
  );

  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

type CompoAdviceBandChoice = { max: number; label: string };

const COMPO_AUTOMATIC_BAND_VALUE = "auto";

/** Bands a leader can plan toward: those with a reference composition, within Discord's option limit. */
function buildCompoAdviceBandChoices(advice: CompoAdviceReadResult): CompoAdviceBandChoice[] {
  if (advice.kind !== "ready" || advice.mode !== "actual" || advice.reference.status !== "ELIGIBLE") return [];
  const supported = advice.reference.bands.filter(isCompoReferenceBandSupported);
  const total = advice.roster.resolvedWeight;
  // The chosen band stays listed however far the roster total has moved from it.
  const distance = (max: number) => (max === advice.target?.bandMax ? -1 : Math.abs(max - total));
  return [...supported]
    .sort((left, right) => distance(left.weightMaxInclusive) - distance(right.weightMaxInclusive))
    .slice(0, 24)
    .sort((left, right) => left.weightMaxInclusive - right.weightMaxInclusive)
    .map((band) => ({
      max: band.weightMaxInclusive,
      label: `${compoBandLabel(band)}${band.estimated ? " (estimated)" : ""}`,
    }));
}

function buildCompoAdviceTargetSelectRow(input: {
  userId: string;
  targetTag: string;
  targetBandMax?: number;
  choices: readonly CompoAdviceBandChoice[];
  loading?: boolean;
}): ActionRowBuilder<StringSelectMenuBuilder> | null {
  if (input.choices.length === 0) return null;
  const selected = input.choices.find((choice) => choice.max === input.targetBandMax);
  const menu = new StringSelectMenuBuilder()
    .setCustomId(
      buildCompoRefreshCustomId({
        kind: "advice-target",
        userId: input.userId,
        targetTag: normalizeTag(input.targetTag),
      }),
    )
    .setPlaceholder(
      selected
        ? `Target band: ${selected.label}`
        : input.targetBandMax === undefined
          ? "Target band: automatic best fit"
          : "Target band: no longer supported",
    )
    .setMinValues(1)
    .setMaxValues(1)
    .setDisabled(input.loading ?? false)
    .addOptions([
      { label: "Automatic best fit", value: COMPO_AUTOMATIC_BAND_VALUE, default: input.targetBandMax === undefined },
      ...input.choices.map((choice) => ({
        label: choice.label,
        value: String(choice.max),
        default: choice.max === selected?.max,
      })),
    ]);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

function extractCompoAdviceBandChoicesFromMessage(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
): CompoAdviceBandChoice[] {
  for (const row of interaction.message.components) {
    const json = row.toJSON() as APIActionRowComponent<APIComponentInMessageActionRow>;
    for (const component of json.components) {
      if (
        component.type === ComponentType.StringSelect &&
        component.custom_id.startsWith(`${COMPO_REFRESH_PREFIX}:advice-target:`)
      ) {
        return component.options.flatMap((option) => {
          const max = Number(option.value);
          return Number.isSafeInteger(max) && max > 0 ? [{ max, label: option.label }] : [];
        });
      }
    }
  }
  return [];
}

function extractCompoAdviceClanChoicesFromMessage(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
): CompoAdviceClanChoice[] {
  const rows = interaction.message.components.map(
    (row) => row.toJSON() as APIActionRowComponent<APIComponentInMessageActionRow>,
  );
  const selectRow = rows.find((row) =>
    row.components.some(
      (component) =>
        component.type === ComponentType.StringSelect &&
        "custom_id" in component &&
        typeof component.custom_id === "string" &&
        component.custom_id.startsWith(`${COMPO_REFRESH_PREFIX}:advice-clan:`),
    ),
  );
  if (!selectRow) {
    return [];
  }
  const select = selectRow.components.find(
    (component) =>
      component.type === ComponentType.StringSelect &&
      "options" in component,
  );
  if (!select || !("options" in select) || !Array.isArray(select.options)) {
    return [];
  }
  return select.options
    .map((option) => ({
      tag: normalizeTag(String(option.value ?? "")),
      name: (() => {
        const tag = normalizeTag(String(option.value ?? ""));
        const label = String(option.label ?? "").trim();
        const suffix = tag ? ` (#${tag})` : "";
        return suffix && label.endsWith(suffix)
          ? label.slice(0, -suffix.length).trimEnd()
          : label;
      })(),
    }))
    .filter((choice) => Boolean(choice.tag));
}

function extractSupplementalRowsFromMessage(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
): Array<APIActionRowComponent<APIComponentInMessageActionRow>> {
  return interaction.message.components
    .map(
      (row) =>
        row.toJSON() as APIActionRowComponent<APIComponentInMessageActionRow>,
    )
    .filter(
      (row) =>
        !row.components.some(
          (component) =>
            component.type === ComponentType.Button &&
            "custom_id" in component &&
            typeof component.custom_id === "string" &&
            isCompoRefreshButtonCustomId(component.custom_id),
        ),
    )
    .filter(
      (row) =>
        !row.components.some(
          (component) =>
            "custom_id" in component &&
            typeof component.custom_id === "string" &&
            (component.custom_id.startsWith(`${COMPO_REFRESH_PREFIX}:advice-clan:`) ||
              component.custom_id.startsWith(`${COMPO_REFRESH_PREFIX}:advice-target:`)),
        ),
    );
}

function normalizeTag(value: string): string {
  return normalizeClashTagBareInput(value);
}

function abbreviateClan(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/["'`]/g, "")
    .replace(/[^A-Za-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .replace(/TM/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

  const map: Record<string, string> = {
    "RISING DAWN": "RD",
    "ZERO GRAVITY": "ZG",
    "DARK EMPIRE": "DE",
    "THE BADLANDS": "BL",
    "LEGENDARY ROYALS": "LR",
    "STEEL EMPIRE": "SE",
    "STEEL EMPIRE 2": "SE",
    THEWISECOWBOYS: "TWC",
    MARVELS: "MV",
    "ROCKY ROAD": "RR",
    AKATSUKI: "AK",
  };

  return map[normalized] ?? value;
}

function mapCompoSheetErrorToMessage(err: unknown): string {
  if (err instanceof GoogleSheetReadError) {
    return (
      COMPO_ERROR_MESSAGE_BY_CODE[err.code] ??
      COMPO_ERROR_MESSAGE_BY_CODE.SHEET_READ_FAILURE
    );
  }
  return COMPO_ERROR_MESSAGE_BY_CODE.SHEET_READ_FAILURE;
}

function parseWeightInput(input: string): number | null {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;

  const compact = trimmed.replace(/,/g, "");
  const kMatch = compact.match(/^(\d+(?:\.\d+)?)k$/);
  if (kMatch) {
    const base = Number(kMatch[1]);
    const parsed = base * 1000;
    return Number.isFinite(parsed) && Number.isInteger(parsed) ? parsed : null;
  }

  const numeric = Number(compact);
  return Number.isFinite(numeric) && Number.isInteger(numeric) ? numeric : null;
}

function toGlyphSafeText(input: string): string {
  const normalized = input
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  const upper = normalized.toUpperCase();
  let out = "";
  for (const ch of upper) {
    out += GLYPHS[ch] ? ch : "?";
  }
  return out;
}

function buildCompoHeatMapRefRows(
  heatMapRefs: readonly HeatMapRef[],
  matchPercentByBandKey?: ReadonlyMap<string, string>,
): string[][] {
  return buildHeatMapRefDisplayRows({
    heatMapRefs,
    matchPercentByBandKey,
  });
}

function buildCompoHeatMapRefCopyText(copyText: string): string {
  return ["```text", copyText, "```"].join("\n");
}

function buildCompoHeatMapRefCopyPayload(copyText: string): CompoRenderPayload {
  const fenced = buildCompoHeatMapRefCopyText(copyText);
  if (fenced.length <= DISCORD_CONTENT_LIMIT) return { content: fenced };
  return {
    content: "Full HeatMapRef Copy Table attached; no reference rows were truncated.",
    files: [{ attachment: Buffer.from(copyText, "utf8"), name: "compo-heatmapref-copy.txt" }],
  };
}

function buildCompoHeatMapRefCopyCustomId(
  userId: string,
  mode: CompoHeatMapRefMode = "fwa",
): string {
  if (mode === "blacklist") {
    return `${COMPO_HEATMAPREF_COPY_PREFIX}:${mode}:${userId}`;
  }
  return `${COMPO_HEATMAPREF_COPY_PREFIX}:${userId}`;
}

function parseCompoHeatMapRefCopyCustomId(
  customId: string,
): { userId: string; mode: CompoHeatMapRefMode } | null {
  if (!customId.startsWith(`${COMPO_HEATMAPREF_COPY_PREFIX}:`)) {
    return null;
  }
  const parts = customId.split(":");
  if (parts.length === 2) {
    const userId = parts[1] ?? "";
    return userId ? { userId, mode: "fwa" } : null;
  }
  if (parts.length === 3) {
    const mode = parts[1] === "blacklist" ? "blacklist" : parts[1] === "fwa" ? "fwa" : null;
    const userId = parts[2] ?? "";
    return mode && userId ? { userId, mode } : null;
  }
  return null;
}

export function isCompoHeatMapRefCopyButtonCustomId(customId: string): boolean {
  return parseCompoHeatMapRefCopyCustomId(String(customId ?? "")) !== null;
}

function buildCompoHeatMapRefCopyButtonRow(
  userId: string,
  mode: CompoHeatMapRefMode = "fwa",
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildCompoHeatMapRefCopyCustomId(userId, mode))
      .setLabel("Copy Table")
      .setStyle(ButtonStyle.Primary),
  );
}

type CompoRenderPayload = {
  content?: string;
  embeds?: EmbedBuilder[];
  files?: Array<{
    attachment: Buffer;
    name: string;
  }>;
  components?: Array<
    ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
  >;
};

const COMPO_STATE_OVERFLOW_MARKER = "…remaining state notes are attached.";

/** Keeps the leading whole lines (header and factual overview) in the message; the rest goes to the notes file. */
function buildCompoStateOverflowContent(contentLines: readonly string[]): string {
  const kept: string[] = [];
  let length = COMPO_STATE_OVERFLOW_MARKER.length;
  for (const line of contentLines) {
    if (length + line.length + 1 > DISCORD_CONTENT_LIMIT) break;
    kept.push(line);
    length += line.length + 1;
  }
  return kept.length > 0
    ? [...kept, COMPO_STATE_OVERFLOW_MARKER].join("\n")
    : "Alliance state rendered in the table attachment; full state notes are attached.";
}

const COMPO_MOBILE_PANELS_PER_IMAGE = 3;
const COMPO_MOBILE_MAX_IMAGES = 9;

function buildMobileCompoStatePayload(input: {
  stateRows: string[][];
  contentLines: string[];
  mobile?: { contentLines: string[]; coverage: string[] };
}): CompoRenderPayload {
  const panels = buildCompoStateMobilePanels(input.stateRows, input.mobile?.coverage);
  const maxPanels = COMPO_MOBILE_MAX_IMAGES * COMPO_MOBILE_PANELS_PER_IMAGE;
  const images = panels.slice(0, maxPanels);
  const contentLines = input.mobile?.contentLines ?? input.contentLines.slice(0, 1);
  const overflow = panels.length > images.length || input.contentLines.join("\n").length > DISCORD_CONTENT_LIMIT;
  const files: NonNullable<CompoRenderPayload["files"]> = [];
  for (let start = 0; start < images.length; start += COMPO_MOBILE_PANELS_PER_IMAGE) {
    const page = Math.floor(start / COMPO_MOBILE_PANELS_PER_IMAGE) + 1;
    files.push({
      attachment: renderMobileCompoStatePng(images.slice(start, start + COMPO_MOBILE_PANELS_PER_IMAGE)),
      name: page === 1 ? "compo-state-actual.png" : `compo-state-actual-${page}.png`,
    });
  }
  if (overflow) {
    files.push({
      attachment: Buffer.from([
        input.contentLines.join("\n"),
        ...(panels.length > images.length ? [formatCompoStateMobileTableNotes(panels)] : []),
      ].join("\n\n"), "utf8"),
      name: "compo-state-actual-notes.txt",
    });
  }
  const extra = panels.length > images.length
    ? ["Full clan table attached."] : overflow ? ["Full state notes attached."] : [];
  return { content: [...contentLines, ...extra].join("\n"), files };
}

function buildCompoStatePayloadFromRows(input: {
  mode: GoogleSheetMode;
  stateRows: string[][];
  contentLines: string[];
  imageNotice?: string | null;
  titleLabel?: string;
  actualView?: CompoActualStateView;
  mobile?: { contentLines: string[]; coverage: string[] };
}): CompoRenderPayload {
  if (input.mode === "actual" && input.actualView === "auto") return buildMobileCompoStatePayload(input);
  const title = input.titleLabel
    ? `ALLIANCE STATE (${input.mode} - ${input.titleLabel})`
    : `ALLIANCE STATE (${input.mode})`;
  const content = input.contentLines.join("\n");
  return {
    content: content.length <= DISCORD_CONTENT_LIMIT
      ? content
      : buildCompoStateOverflowContent(input.contentLines),
    files: [
      {
        attachment: renderStatePng(title, input.stateRows, input.imageNotice),
        name: `compo-state-${input.mode}.png`,
      },
      ...(content.length > DISCORD_CONTENT_LIMIT
        ? [{ attachment: Buffer.from(content, "utf8"), name: `compo-state-${input.mode}-notes.txt` }]
        : []),
    ],
  };
}

function hasProvisionalNativeReference(contentLines: readonly string[]): boolean {
  return contentLines.some((line) => line.includes("Provisional native targets"));
}

function buildCompoContentPayload(contentLines: readonly string[]): CompoRenderPayload {
  const content = contentLines.join("\n");
  if (content.length <= DISCORD_CONTENT_LIMIT) return { content };
  return {
    content: "Full response notes attached; no alliance rows were silently truncated.",
    files: [{ attachment: Buffer.from(content, "utf8"), name: "compo-response.txt" }],
  };
}

function buildCompoHeatMapRefPayloadFromRows(input: {
  rows: string[][];
  content?: string;
  components?: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>>;
  title?: string;
  fileName?: string;
}): CompoRenderPayload {
  return {
    content: input.content,
    files: [
      {
        attachment: renderStatePng(input.title ?? "HEATMAP REF", input.rows),
        name: input.fileName ?? "compo-heatmapref.png",
      },
    ],
    components: input.components,
  };
}

function formatCompoAdviceCompactWeight(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "unknown";
  }

  const magnitude = Math.abs(Math.trunc(value));
  const formatScaled = (scaled: number, suffix: string): string => {
    const text = scaled.toFixed(3).replace(/\.?0+$/, "");
    return `${text}${suffix}`;
  };

  if (magnitude >= 1_000_000_000) {
    return formatScaled(magnitude / 1_000_000_000, "b");
  }
  if (magnitude >= 1_000_000) {
    return formatScaled(magnitude / 1_000_000, "m");
  }
  if (magnitude >= 1_000) {
    return formatScaled(magnitude / 1_000, "k");
  }
  return `${magnitude}`;
}

async function renderCompoAdviceEmojiShortcodes(client: Client, text: string): Promise<string> {
  return emojiResolverService.replaceShortcodes(client, text).catch(() => text);
}

async function buildCompoAdviceEmbed(input: {
  advice: CompoAdviceReadResult;
  client: Client;
  includePlayerNames: boolean;
  details?: boolean;
}): Promise<EmbedBuilder> {
  const { advice } = input;
  const title = advice.clanTag
    ? `${normalizeCompoClanDisplayName(advice.clanName ?? advice.clanTag)} (${advice.clanTag}) - ${advice.mode.toUpperCase()}`
    : `Compo Advice - ${advice.mode.toUpperCase()}`;
  const embed = new EmbedBuilder().setTitle(input.details ? `${title} - Details` : title);
  if (advice.kind !== "ready") return embed.setDescription(advice.message);

  const view = {
    ...advice,
    fwaStatsUrl: buildFwaWeightPageUrl(advice.clanTag),
    includePlayerNames: input.includePlayerNames,
  };
  const fields = input.details ? buildCompoAdviceDetailFields(view) : buildCompoAdviceFields(view);
  const footer = input.details ? null : buildCompoAdviceFooter(advice.reference);
  if (footer) embed.setFooter({ text: footer });
  return embed.addFields(
    await Promise.all(
      fields.map(async (field) => ({
        name: field.name,
        value: await renderCompoAdviceEmojiShortcodes(input.client, field.value),
        inline: false,
      })),
    ),
  );
}

/** Purpose: render the canonical ACTUAL/WAR advice response payload for any interaction surface. */
export async function buildCompoAdviceResponsePayload(input: {
  advice: CompoAdviceReadResult;
  client: Client;
  /** Only for a response no one but the requester can read; anything else names no player. */
  includePlayerNames?: boolean;
  /** The More Details view, only ever sent privately. */
  details?: boolean;
}): Promise<CompoRenderPayload> {
  return {
    content: input.advice.refreshLine ?? undefined,
    embeds: [
      await buildCompoAdviceEmbed({
        advice: input.advice,
        client: input.client,
        includePlayerNames: input.includePlayerNames === true,
        details: input.details,
      }),
    ],
  };
}

/*
  const recommendedRows = params.recommended.map(
    (c) =>
      `${abbreviateClan(normalizeCompoClanDisplayName(c.clanName))} Ã¢â‚¬â€ needs ${Math.abs(c.delta)} ${params.bucket}`,
  );
  const vacancyRows = params.vacancyList.map(
    (c) =>
      `${abbreviateClan(normalizeCompoClanDisplayName(c.clanName))} Ã¢â‚¬â€ ${
        c.liveMemberCount !== null ? `${c.liveMemberCount}/50` : "unknown/50"
      }`,
  );
  const compositionRows = params.compositionList.map(
    (c) =>
      `${abbreviateClan(normalizeCompoClanDisplayName(c.clanName))} Ã¢â‚¬â€ ${c.delta}`,
  );

  return new EmbedBuilder()
    .setTitle("Compo Placement Suggestions")
    .setDescription(
      `Weight: **${params.inputWeight.toLocaleString()}**\n` +
        `Bucket: **${params.bucket}**\n` +
        params.refreshLine,
    )
    .addFields(
      {
        name: "Recommended",
        value: formatPlacementRows(recommendedRows),
        inline: false,
      },
      {
        name: "Vacancy",
        value: formatPlacementRows(vacancyRows),
        inline: false,
      },
      {
        name: "Composition",
        value: formatPlacementRows(compositionRows),
        inline: false,
      },
    );
}

*/
const GLYPHS: Record<string, string[]> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "'": ["00100", "00100", "00100", "00000", "00000", "00000", "00000"],
  '"': ["01010", "01010", "01010", "00000", "00000", "00000", "00000"],
  "·": ["00000", "00000", "00100", "00000", "00000", "00000", "00000"],
  "—": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "-": ["00000", "00000", "00000", "01110", "00000", "00000", "00000"],
  ",": ["00000", "00000", "00000", "00000", "00110", "00110", "00100"],
  ".": ["00000", "00000", "00000", "00000", "00000", "00110", "00110"],
  ":": ["00000", "00110", "00110", "00000", "00110", "00110", "00000"],
  "<": ["00010", "00100", "01000", "10000", "01000", "00100", "00010"],
  "=": ["00000", "11111", "00000", "11111", "00000", "00000", "00000"],
  "%": ["11001", "11010", "00100", "01000", "10011", "10011", "00000"],
  "/": ["00001", "00010", "00100", "01000", "10000", "00000", "00000"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
  "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00001", "00001", "00001", "00001", "10001", "10001", "01110"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "~": ["00000", "00000", "01001", "10110", "00000", "00000", "00000"],
  "?": ["01110", "10001", "00001", "00010", "00100", "00000", "00100"],
};

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function renderStatePng(
  titleText: string,
  rows: string[][],
  noticeText?: string | null,
  mobile = false,
): Buffer {
  const { PNG } = require("pngjs");
  const tableRows = rows.length > 0 ? rows : [["(NO DATA)"]];
  const lines = tableRows.map((row) => row.map((cell) => mobile ? wrapCompoStateMobileCell(cell) : [cell]));
  const colCount = Math.max(...tableRows.map((row) => row.length), 1);
  const widths = Array.from({ length: colCount }, (_, col) =>
    Math.min(
      24,
      Math.max(4, ...lines.flatMap((row) => (row[col] ?? []).map((line) => line.length))),
    ),
  );

  const scale = mobile ? 2 : 3;
  const glyphW = 5 * scale;
  const glyphH = 7 * scale;
  const glyphGap = scale;
  const charPx = glyphW + glyphGap;
  const cellPadX = mobile ? 6 : 12;
  const rowHeight = glyphH + (mobile ? 10 : 18);
  const rowHeights = lines.map((row) => rowHeight + (Math.max(1, ...row.map((cell) => cell.length)) - 1) * (glyphH + 3));
  const tableHeight = rowHeights.reduce((sum, height) => sum + height, 0);
  const titleHeight = mobile ? (titleText ? glyphH + 12 : 0) : glyphH + 26;
  const notice = noticeText ? toGlyphSafeText(noticeText) : "";
  const noticeHeight = notice ? glyphH + 18 : 0;
  const margin = mobile ? 9 : 20;

  const colPixelWidths = widths.map((w) => w * charPx + cellPadX * 2);
  const tableWidth = colPixelWidths.reduce((a, b) => a + b, 0);
  const noticeWidth = notice.length * charPx + margin * 2;
  const safeTitleWidth = mobile ? titleText.length * charPx + margin * 2 : 0;
  const width = Math.max(margin * 2 + tableWidth, noticeWidth, safeTitleWidth);
  const height = margin * 2 + titleHeight + noticeHeight + tableHeight + (mobile ? 1 : 0);
  const png = new PNG({ width, height });

  const setPixel = (x: number, y: number, rgb: [number, number, number]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const idx = (width * y + x) * 4;
    png.data[idx] = rgb[0];
    png.data[idx + 1] = rgb[1];
    png.data[idx + 2] = rgb[2];
    png.data[idx + 3] = 255;
  };
  const fillRect = (
    x: number,
    y: number,
    w: number,
    h: number,
    rgb: [number, number, number],
  ) => {
    for (let yy = y; yy < y + h; yy += 1) {
      for (let xx = x; xx < x + w; xx += 1) {
        setPixel(xx, yy, rgb);
      }
    }
  };
  const drawChar = (
    x: number,
    y: number,
    ch: string,
    rgb: [number, number, number],
  ) => {
    const glyph = GLYPHS[ch] ?? GLYPHS["?"];
    for (let gy = 0; gy < glyph.length; gy += 1) {
      for (let gx = 0; gx < glyph[gy].length; gx += 1) {
        if (glyph[gy][gx] !== "1") continue;
        fillRect(x + gx * scale, y + gy * scale, scale, scale, rgb);
      }
    }
  };
  const drawText = (
    x: number,
    y: number,
    text: string,
    rgb: [number, number, number],
  ) => {
    const glyphSafe = toGlyphSafeText(text);
    for (let i = 0; i < glyphSafe.length; i += 1) {
      drawChar(x + i * charPx, y, glyphSafe[i], rgb);
    }
  };

  const bg = hexToRgb("#101427");
  const rowA = hexToRgb("#171d34");
  const rowB = hexToRgb("#131a2f");
  const grid = hexToRgb("#2a3558");
  const text = hexToRgb("#f0f4ff");
  const title = hexToRgb("#9ec2ff");
  const noticeColor = hexToRgb("#ffcf8a");
  fillRect(0, 0, width, height, bg);
  drawText(margin, margin + 2, titleText, title);
  if (notice) {
    drawText(margin, margin + titleHeight + 2, notice, noticeColor);
  }

  const tableTop = margin + titleHeight + noticeHeight;

  const xStarts: number[] = [];
  let x = margin;
  for (const w of colPixelWidths) {
    xStarts.push(x);
    x += w;
  }
  let y = tableTop;
  const yStarts = [y];
  for (let r = 0; r < tableRows.length; r += 1) {
    fillRect(margin, y, tableWidth, rowHeights[r], r % 2 === 0 ? rowA : rowB);
    for (let c = 0; c < colCount; c += 1) {
      const cellLines = lines[r]?.[c] ?? [];
      cellLines.forEach((cell, index) => drawText(
        xStarts[c] + cellPadX, y + (mobile ? 5 : 8) + index * (glyphH + 3),
        cell.slice(0, widths[c]), r === 0 ? title : text,
      ));
    }
    y += rowHeights[r];
    yStarts.push(y);
  }
  for (let i = 0; i <= colCount; i += 1) {
    const lineX = i === colCount ? margin + tableWidth : xStarts[i];
    fillRect(lineX, tableTop, 1, tableHeight, grid);
  }
  for (const lineY of yStarts) fillRect(margin, lineY, tableWidth, 1, grid);

  return PNG.sync.write(png);
}

/** Stack the bounded-width panels rather than letting a long alliance stretch the image sideways. */
function renderMobileCompoStatePng(panels: string[][][]): Buffer {
  const { PNG } = require("pngjs");
  const images = panels.map((panel, index) => PNG.sync.read(renderStatePng(index === 0 ? "ACTUAL - AUTO" : "", panel, null, true)));
  const width = Math.max(...images.map((image) => image.width));
  const height = images.reduce((sum, image) => sum + image.height, 0);
  const stacked = new PNG({ width, height });
  const [r, g, b] = hexToRgb("#101427");
  for (let index = 0; index < stacked.data.length; index += 4) {
    stacked.data[index] = r;
    stacked.data[index + 1] = g;
    stacked.data[index + 2] = b;
    stacked.data[index + 3] = 255;
  }
  let y = 0;
  for (const image of images) {
    PNG.bitblt(image, stacked, 0, 0, image.width, image.height, 0, y);
    y += image.height;
  }
  return PNG.sync.write(stacked);
}

function buildCompoRefreshComponents(input: {
  refreshPayload: Extract<CompoRefreshPayload, { kind: "state" | "advice" | "place" | "fill" }>;
  loading: boolean;
  placePage?: { page: number; totalPages: number };
  adviceClanChoices?: readonly CompoAdviceClanChoice[];
  selectedAdviceClanTag?: string | null;
  adviceBandChoices?: readonly CompoAdviceBandChoice[];
  supplementalRows?: Array<
    APIActionRowComponent<APIComponentInMessageActionRow>
  >;
}): Array<
  | ActionRowBuilder<ButtonBuilder>
  | ActionRowBuilder<StringSelectMenuBuilder>
  | APIActionRowComponent<APIComponentInMessageActionRow>
> {
  const refreshCustomId = buildCompoRefreshCustomId(input.refreshPayload);
  const components: Array<
    | ActionRowBuilder<ButtonBuilder>
    | ActionRowBuilder<StringSelectMenuBuilder>
    | APIActionRowComponent<APIComponentInMessageActionRow>
  > = [
    buildCompoRefreshActionRow(refreshCustomId, {
      loading: input.loading,
      trailingButton:
        input.refreshPayload.kind === "place"
          ? buildCompoReplacementOpenButton({
              userId: input.refreshPayload.userId,
              weight: input.refreshPayload.weight,
              loading: input.loading,
            })
          : input.refreshPayload.kind === "advice"
            ? new ButtonBuilder()
                .setCustomId(
                  buildCompoRefreshCustomId({
                    kind: "advice-details",
                    userId: input.refreshPayload.userId,
                    mode: input.refreshPayload.mode,
                    targetTag: input.refreshPayload.targetTag,
                    targetBandMax:
                      input.refreshPayload.mode === "actual" ? input.refreshPayload.targetBandMax : undefined,
                  }),
                )
                .setLabel("More Details")
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(input.loading)
            : null,
    }),
  ];
  if (input.refreshPayload.kind === "state" && input.refreshPayload.mode === "actual") {
    components.push(
      buildCompoActualViewActionRow({
        userId: input.refreshPayload.userId,
        target: "state",
        selectedView: normalizeCompoActualStateView(input.refreshPayload.actualView),
        loading: input.loading,
      }),
    );
  }
  if (input.refreshPayload.kind === "advice" && input.refreshPayload.mode === "actual") {
    const clanRow = buildCompoAdviceClanSelectRow({
      userId: input.refreshPayload.userId,
      mode: input.refreshPayload.mode,
      targetTag: input.selectedAdviceClanTag ?? input.refreshPayload.targetTag,
      adviceView: input.refreshPayload.adviceView,
      customBandIndex: input.refreshPayload.customBandIndex,
      customBandCount: input.refreshPayload.customBandCount,
      trackedClanChoices: input.adviceClanChoices ?? [],
      loading: input.loading,
    });
    if (clanRow) {
      components.push(clanRow);
    }
    const targetRow = buildCompoAdviceTargetSelectRow({
      userId: input.refreshPayload.userId,
      targetTag: input.selectedAdviceClanTag ?? input.refreshPayload.targetTag,
      targetBandMax: input.refreshPayload.targetBandMax,
      choices: input.adviceBandChoices ?? [],
      loading: input.loading,
    });
    if (targetRow) {
      components.push(targetRow);
    }
  }
  if (input.refreshPayload.kind === "advice" && input.refreshPayload.mode === "war") {
    const clanRow = buildCompoAdviceClanSelectRow({
      userId: input.refreshPayload.userId,
      mode: input.refreshPayload.mode,
      targetTag: input.selectedAdviceClanTag ?? input.refreshPayload.targetTag,
      trackedClanChoices: input.adviceClanChoices ?? [],
      loading: input.loading,
    });
    if (clanRow) {
      components.push(clanRow);
    }
  }
  if (input.refreshPayload.kind === "place" && input.placePage && input.placePage.totalPages > 1) {
    const page = Math.max(0, Math.min(input.placePage.totalPages - 1, Math.trunc(input.placePage.page)));
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(buildCompoRefreshCustomId({
            kind: "place",
            userId: input.refreshPayload.userId,
            weight: input.refreshPayload.weight,
            page,
            pageDirection: "prev",
          }))
          .setLabel("Prev")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(input.loading || page <= 0),
        new ButtonBuilder()
          .setCustomId(buildCompoRefreshCustomId({
            kind: "place",
            userId: input.refreshPayload.userId,
            weight: input.refreshPayload.weight,
            page,
            pageDirection: "next",
          }))
          .setLabel("Next")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(input.loading || page >= input.placePage.totalPages - 1),
      ),
    );
  }
  if (input.supplementalRows && input.supplementalRows.length > 0) {
    components.push(...input.supplementalRows);
  }
  return components.slice(0, 5);
}

/** Leadership signals only: who this account is, whether it is active and whether it follows war plans. */
function buildCompoReplacementSignalLabels(candidate: CompoReplacementCandidate): string[] {
  const labels: string[] = [];
  if (candidate.reasons.filler) labels.push("🧍 filler");
  if (candidate.reasons.unlinked) labels.push("📵 unlinked");
  if (candidate.reasons.inactive) {
    const parts: string[] = [];
    if (candidate.lastSeenDays != null) parts.push(`not seen ${candidate.lastSeenDays}d`);
    if (candidate.missedWars != null) {
      parts.push(`${candidate.missedWars} missed war${candidate.missedWars === 1 ? "" : "s"}`);
    }
    labels.push(`😴 ${parts.length > 0 ? parts.join(", ") : candidate.inactiveLabel ? `inactive ${candidate.inactiveLabel}` : "inactive"}`);
  }
  if (candidate.rushed) labels.push("🐢 rushed");
  if (candidate.violationCount30d > 0) {
    labels.push(
      `⚠ ${candidate.violationCount30d} violation${candidate.violationCount30d === 1 ? "" : "s"} (30d)`,
    );
  }
  return labels;
}

/** Composition effect only; it never changes the leadership signals or their order. */
function buildCompoReplacementCompositionLabel(candidate: CompoReplacementCandidate): string | null {
  const effect = candidate.compositionEffect;
  if (!effect) return null;
  const similar = effect.similarCountDelta === 0
    ? ""
    : ` (similar rosters ${effect.similarCountDelta > 0 ? "+" : ""}${effect.similarCountDelta})`;
  const label = candidate.reasons.improves
    ? `📈 replacing improves fit${similar}`
    : effect.gain < 0
      ? `📉 replacing weakens fit${similar}`
      : "➖ replacing does not improve fit";
  return effect.conditional ? `${label}, conditional` : label;
}

const COMPO_REPLACEMENT_LEGEND =
  "Legend: signals = 🧍 filler · 📵 unlinked · 😴 last seen / missed wars · 🐢 rushed · ⚠ 30d violations. composition = simulated effect of putting the incoming account in that place. The two are independent.";

function formatCompoReplacementDetailRow(candidate: CompoReplacementCandidate): string {
  const signals = buildCompoReplacementSignalLabels(candidate);
  const composition = buildCompoReplacementCompositionLabel(candidate);
  const namePrefix = candidate.discordMention ? `${candidate.discordMention} ` : "";
  const segments = [
    ...(signals.length > 0 ? [`signals: ${signals.join(" · ")}`] : []),
    ...(composition ? [`composition: ${composition}`] : []),
  ];
  return `- ${namePrefix}${candidate.playerName} — ${formatCompoAdviceCompactWeight(candidate.resolvedWeight)}${segments.length > 0 ? ` — ${segments.join(" | ")}` : ""}`;
}

function buildCompoReplacementClanLabel(
  clanTag: string,
  context: CompoActualStateContext,
  resolution: CompoReplacementResolution,
): string {
  const clanContext = context.clans.find((clan) => clan.clanTag === clanTag) ?? null;
  const summary = resolution.summaryByClan.find((item) => item.clanTag === clanTag) ?? null;
  const shortName = clanContext?.shortName?.trim() || "";
  if (shortName) {
    return shortName;
  }
  const summaryName = summary?.clanName?.trim() || clanContext?.clanName?.trim() || clanTag;
  return normalizeCompoClanDisplayName(summaryName).trimEnd();
}

function buildCompoReplacementDetailPages(input: {
  context: CompoActualStateContext;
  resolution: CompoReplacementResolution;
  filteredCandidates: CompoReplacementCandidate[];
  filterSummary: string;
  showingSummary: string;
}): string[] {
  const pages: string[] = [];
  const legend = COMPO_REPLACEMENT_LEGEND;
  const headerLines = [legend, input.filterSummary, input.showingSummary, ""];
  const filteredByClan = new Map<string, CompoReplacementCandidate[]>();
  for (const candidate of input.filteredCandidates) {
    const clanCandidates = filteredByClan.get(candidate.clanTag) ?? [];
    clanCandidates.push(candidate);
    filteredByClan.set(candidate.clanTag, clanCandidates);
  }
  const groupedCandidates = input.resolution.summaryByClan
    .map((summary) => ({
      clanTag: summary.clanTag,
      label: buildCompoReplacementClanLabel(summary.clanTag, input.context, input.resolution),
      rows: filteredByClan
        .get(summary.clanTag)
        ?.map((candidate) => formatCompoReplacementDetailRow(candidate)) ?? [],
    }))
    .filter((group) => group.rows.length > 0);

  if (groupedCandidates.length === 0) {
    return [];
  }

  const buildPageText = (lines: string[]): string => lines.join("\n").trim();
  const pagesLines: string[][] = [];
  let currentLines: string[] = [...headerLines];
  const hasPageContent = (): boolean => currentLines.length > headerLines.length;

  const flushCurrent = () => {
    if (hasPageContent()) {
      pagesLines.push(currentLines);
    }
    currentLines = [...headerLines];
  };

  const currentTextLength = (lines: string[]): number => buildPageText(lines).length;
  const canAppendLine = (line: string): boolean =>
    currentTextLength([...currentLines, line]) <= COMPO_REPLACEMENTS_PAGE_LIMIT;

  for (const group of groupedCandidates) {
    const heading = `**${group.label}**`;
    if (!canAppendLine(heading) && hasPageContent()) {
      flushCurrent();
    }
    currentLines.push(heading);

    for (const row of group.rows) {
      if (!canAppendLine(row) && hasPageContent()) {
        flushCurrent();
        currentLines.push(heading);
      }
      currentLines.push(row);
    }

    if (!canAppendLine("") && hasPageContent()) {
      flushCurrent();
    } else {
      currentLines.push("");
    }
  }

  flushCurrent();
  for (const lines of pagesLines) {
    pages.push(buildPageText(lines));
  }
  return pages;
}

function buildCompoReplacementDetailEmbed(input: {
  pageText: string;
  pageIndex: number;
  totalPages: number;
}): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle("Possible replacements")
    .setDescription(input.pageText);
  if (input.totalPages > 1) {
    embed.setFooter({ text: `Page ${input.pageIndex + 1}/${input.totalPages}` });
  }
  return embed;
}

function buildCompoReplacementEmptyFilterPage(input: {
  filterSummary: string;
  showingSummary: string;
}): string {
  return [
    COMPO_REPLACEMENT_LEGEND,
    input.filterSummary,
    input.showingSummary,
    "",
    "No candidates match the current filters.",
  ].join("\n");
}

function buildCompoReplacementUnavailableMessage(
  resolution: CompoReplacementResolution,
): string {
  if (resolution.evaluation?.status === "unavailable") {
    return "Replacement evaluation unavailable from current stored evidence; factual filler, inactive, and unlinked observations are not composition recommendations.";
  }
  if (resolution.evaluation?.status === "partial") {
    return "Replacement evaluation is partially unavailable for some tracked clans; no target-derived recommendation is shown for those clans.";
  }
  return (resolution.evaluation?.vacancyClanTags?.length ?? 0) > 0 && resolution.evaluation.eligibleClanTags.length === 0
    ? "No replacement candidates: the clans that could be evaluated have open slots. Add the account there instead."
    : "No replacement candidates found from current stored data.";
}

function buildCompoReplacementShowingSummary(input: {
  filteredCount: number;
  totalCount: number;
  resolution: CompoReplacementResolution;
}): string {
  const availabilityNote = input.resolution.evaluation?.status === "partial"
    ? " · some clans UNKNOWN"
    : input.resolution.evaluation?.status === "unavailable"
      ? " · evaluation UNKNOWN"
      : "";
  const vacancies = input.resolution.evaluation?.vacancyClanTags?.length ?? 0;
  const vacancyNote = vacancies > 0 ? ` · ${vacancies} clan(s) with open slots not listed` : "";
  return `Showing ${input.filteredCount} of ${input.totalCount} candidates${availabilityNote}${vacancyNote}`;
}

function buildCompoReplacementDetailComponents(input: {
  state: CompoReplacementExplorerState;
  context: CompoActualStateContext;
  resolution: CompoReplacementResolution;
  totalPages: number;
  loading?: boolean;
}): Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> {
  return buildCompoReplacementExplorerComponents({
    state: input.state,
    context: input.context,
    resolution: input.resolution,
    totalPages: input.totalPages,
    loading: input.loading,
  });
}

function mapCompoActualStateErrorToMessage(action: "load" | "refresh"): string {
  return action === "refresh"
    ? "Failed to refresh DB-backed ACTUAL state. Try again in a moment."
    : "Failed to load DB-backed ACTUAL state. Try again in a moment.";
}

function mapCompoWarStateErrorToMessage(action: "load" | "refresh"): string {
  return action === "refresh"
    ? "Failed to refresh DB-backed WAR state. Try again in a moment."
    : "Failed to load DB-backed WAR state. Try again in a moment.";
}

function mapCompoPlaceErrorToMessage(action: "load" | "refresh"): string {
  return action === "refresh"
    ? "Failed to refresh ACTUAL placement suggestions. Try again in a moment."
    : "Failed to load ACTUAL placement suggestions. Try again in a moment.";
}

function mapCompoAdviceErrorToMessage(action: "load" | "refresh"): string {
  return action === "refresh"
    ? "Failed to refresh DB-backed compo advice. Try again in a moment."
    : "Failed to load DB-backed compo advice. Try again in a moment.";
}

function mapCompoHeatMapRefErrorToMessage(action: "load" | "refresh"): string {
  return action === "refresh"
    ? "Failed to refresh HeatMapRef snapshot. Try again in a moment."
    : "Failed to load HeatMapRef snapshot. Try again in a moment.";
}

function getCompoRefreshFailureMessage(payload: CompoRefreshPayload): string {
  if (payload.kind === "state" && payload.mode === "war") {
    return mapCompoWarStateErrorToMessage("refresh");
  }
  if (payload.kind === "state") {
    return mapCompoActualStateErrorToMessage("refresh");
  }
  if (payload.kind === "advice") {
    return mapCompoAdviceErrorToMessage("refresh");
  }
  if (payload.kind === "advice-band") {
    return mapCompoAdviceErrorToMessage("refresh");
  }
  if (payload.kind === "view" && payload.target === "advice") {
    return mapCompoAdviceErrorToMessage("refresh");
  }
  if (payload.kind === "view") {
    return mapCompoActualStateErrorToMessage("refresh");
  }
  if (payload.kind === "place") {
    return mapCompoPlaceErrorToMessage("refresh");
  }
  if (payload.kind === "fill") {
    return "Failed to refresh compo fill recommendations. Try again in a moment.";
  }
  return "Failed to refresh compo view. Try again in a moment.";
}

export async function handleCompoRefreshButton(
  interaction: ButtonInteraction,
  _cocService: CoCService,
  refreshGuard: CompoRefreshGuard = compoRefreshGuard,
): Promise<void> {
  const parsed = parseCompoRefreshCustomId(interaction.customId);
  // The target-band select shares the prefix but is never a button.
  if (!parsed || parsed.kind === "advice-target") {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        ephemeral: true,
        content: "Invalid refresh action.",
      });
    }
    return;
  }
  const isStateRefresh = parsed.kind === "state";
  if (
    interaction.user.id !== parsed.userId &&
    (!isStateRefresh || isEphemeralCompoMessage(interaction))
  ) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this refresh button.",
    });
    return;
  }

  if (parsed.kind === "advice-details") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      // Details name players, so access to the command is checked again rather than inherited from the message.
      if (!(await new CommandPermissionService().canUseAnyTarget(["compo:advice", "compo"], interaction))) {
        await interaction.editReply({ content: "You do not have permission to use /compo advice." });
        return;
      }
      const advice = await new CompoAdviceService().readAdvice({
        guildId: interaction.guildId ?? null,
        targetTag: parsed.targetTag,
        mode: parsed.mode,
        targetBandMax: parsed.targetBandMax ?? null,
      });
      await interaction.editReply(
        await buildCompoAdviceResponsePayload({
          advice,
          client: interaction.client,
          // Only the requester can press this, and the answer is private to them.
          includePlayerNames: true,
          details: true,
        }),
      );
    } catch (err) {
      console.error(`compo advice details failed: ${formatError(err)}`);
      await interaction.editReply({ content: mapCompoAdviceErrorToMessage("load") });
    }
    return;
  }

  let acceptedRefreshMode: CompoRefreshMode | null = null;
  let supplementalRows: Array<APIActionRowComponent<APIComponentInMessageActionRow>> = [];
  let adviceClanChoices: CompoAdviceClanChoice[] = [];
  let adviceBandChoices: CompoAdviceBandChoice[] = [];
  let adviceRefreshPayload: Extract<CompoRefreshPayload, { kind: "advice" }> | null = null;
  let loadingRefreshPayload: Extract<
    CompoRefreshPayload,
    { kind: "state" | "advice" | "place" | "fill" }
  >;
  let loadingUpdateApplied = false;
  if (isStateRefresh) {
    const decision = refreshGuard.tryStart(parsed.mode);
    if (!decision.accepted) {
      logCompoRefreshStage(interaction, `refresh_${decision.reason}_rejected`, {
        mode: decision.mode,
        nextAvailableAt: formatCompoRefreshRelativeTimestamp(decision.availableAt),
      });
      await interaction.reply({
        ephemeral: true,
        content: getCompoRefreshGuardRejectionMessage(decision),
      });
      return;
    }
    acceptedRefreshMode = decision.mode;
  }

  try {
    if (acceptedRefreshMode) {
      logCompoRefreshStage(interaction, "refresh_started", {
        mode: acceptedRefreshMode,
      });
    }
    supplementalRows = extractSupplementalRowsFromMessage(interaction);
    adviceClanChoices = extractCompoAdviceClanChoicesFromMessage(interaction);
    adviceBandChoices = extractCompoAdviceBandChoicesFromMessage(interaction);
    if ((parsed.kind === "view" && parsed.target === "advice") || parsed.kind === "advice-band") {
      // Buttons on messages sent while advice had selectable views: refresh the same clan's single view.
      adviceRefreshPayload = {
        kind: "advice",
        userId: parsed.userId,
        mode: "actual",
        adviceView: "auto",
        targetTag: parsed.targetTag,
        customBandIndex: null,
        customBandCount: 0,
      };
      loadingRefreshPayload = adviceRefreshPayload;
    } else if (parsed.kind === "advice") {
      adviceRefreshPayload =
        parsed.mode === "actual"
          ? { ...parsed, adviceView: "auto", customBandIndex: null, customBandCount: 0 }
          : parsed;
      loadingRefreshPayload = parsed;
    } else if (parsed.kind === "advice-clan") {
      adviceRefreshPayload =
        parsed.mode === "actual"
          ? {
              kind: "advice",
              userId: parsed.userId,
              mode: "actual",
              adviceView: "auto",
              targetTag: parsed.targetTag,
              customBandIndex: null,
              customBandCount: 0,
            }
          : {
              kind: "advice",
              userId: parsed.userId,
              mode: "war",
              targetTag: parsed.targetTag,
            };
      loadingRefreshPayload = adviceRefreshPayload;
    } else if (parsed.kind === "view" && parsed.target === "state") {
      loadingRefreshPayload = {
        kind: "state",
        userId: parsed.userId,
        mode: "actual",
        actualView: parsed.actualView,
      };
    } else if (parsed.kind === "place" && parsed.pageDirection) {
      loadingRefreshPayload = {
        kind: "place",
        userId: parsed.userId,
        weight: parsed.weight,
      };
    } else {
      loadingRefreshPayload = parsed;
    }
    const loadingUpdatePayload: any = {
      components: buildCompoRefreshComponents({
        refreshPayload: loadingRefreshPayload,
        loading: true,
        adviceClanChoices,
        selectedAdviceClanTag:
          adviceRefreshPayload?.targetTag ??
          (parsed.kind === "advice-clan" ? parsed.targetTag : null),
        adviceBandChoices,
        supplementalRows,
      }),
    };
    if (parsed.kind === "fill") {
      loadingUpdatePayload.content = "Refreshing compo fill...";
    }
    await interaction.update(loadingUpdatePayload);
    loadingUpdateApplied = true;

    if (parsed.kind === "state") {
      let payload: CompoRenderPayload;
      if (parsed.mode === "war") {
        const warState = await new CompoWarStateService().refreshState(
          interaction.guildId ?? null,
        );
        payload = warState.stateRows
          ? buildCompoStatePayloadFromRows({
              mode: "war",
              stateRows: warState.stateRows,
              contentLines: warState.contentLines,
              titleLabel: hasProvisionalNativeReference(warState.contentLines) ? "PROVISIONAL NATIVE" : undefined,
            })
          : {
              ...buildCompoContentPayload(warState.contentLines),
            };
      } else {
        const actualState = await new CompoActualStateService().refreshState(
          interaction.guildId ?? null,
          {
            view: parsed.actualView,
          },
        );
        payload = actualState.stateRows
          ? buildCompoStatePayloadFromRows({
              mode: "actual",
              stateRows: actualState.stateRows,
              contentLines: actualState.contentLines,
              imageNotice: actualState.imageNotice,
              actualView: actualState.view ?? "auto",
              mobile: actualState.mobile,
              titleLabel: getCompoActualStateViewLabel(
                actualState.view ?? "auto",
              ).toUpperCase() + (hasProvisionalNativeReference(actualState.contentLines) ? " · PROVISIONAL NATIVE" : ""),
            })
          : {
              ...buildCompoContentPayload(actualState.contentLines),
            };
      }
      await interaction.editReply({
        ...payload,
        components: buildCompoRefreshComponents({
          refreshPayload: parsed,
          loading: false,
          adviceClanChoices,
          selectedAdviceClanTag: null,
          supplementalRows,
        }),
      });
      logCompoRefreshStage(interaction, "refresh_succeeded", { mode: parsed.mode });
      return;
    }

    if (adviceRefreshPayload) {
      const adviceService = new CompoAdviceService();
      const advice = await adviceService.refreshAdvice({
        guildId: interaction.guildId ?? null,
        targetTag: adviceRefreshPayload.targetTag,
        mode: adviceRefreshPayload.mode,
        ...(adviceRefreshPayload.mode === "actual" && adviceRefreshPayload.targetBandMax !== undefined
          ? { targetBandMax: adviceRefreshPayload.targetBandMax }
          : {}),
      });
      await interaction.editReply({
        ...(await buildCompoAdviceResponsePayload({
          advice,
          client: interaction.client,
          includePlayerNames: isEphemeralCompoMessage(interaction),
        })),
        components: buildCompoRefreshComponents({
          refreshPayload: adviceRefreshPayload,
          loading: false,
          adviceClanChoices: advice.trackedClanChoices,
          selectedAdviceClanTag: advice.clanTag,
          adviceBandChoices: buildCompoAdviceBandChoices(advice),
          supplementalRows,
        }),
      });
      return;
    }

    if (parsed.kind === "view") {
      if (parsed.target === "state") {
        const actualState = await new CompoActualStateService().readState(
          interaction.guildId ?? null,
          {
            view: parsed.actualView,
          },
        );
        const payload = actualState.stateRows
          ? buildCompoStatePayloadFromRows({
              mode: "actual",
              stateRows: actualState.stateRows,
              contentLines: actualState.contentLines,
              imageNotice: actualState.imageNotice,
              actualView: actualState.view ?? "auto",
              mobile: actualState.mobile,
              titleLabel: getCompoActualStateViewLabel(
                actualState.view ?? "auto",
              ).toUpperCase() + (hasProvisionalNativeReference(actualState.contentLines) ? " · PROVISIONAL NATIVE" : ""),
            })
          : {
              ...buildCompoContentPayload(actualState.contentLines),
            };
        await interaction.editReply({
          ...payload,
          components: buildCompoRefreshComponents({
            refreshPayload: {
              kind: "state",
              userId: parsed.userId,
              mode: "actual",
              actualView: parsed.actualView,
            },
            loading: false,
            adviceClanChoices,
            selectedAdviceClanTag: null,
            supplementalRows,
          }),
        });
        return;
      }
      return;
    }

    if (parsed.kind === "place") {
      const bucket = getCompoWarDisplayBucket(parsed.weight);
      if (!bucket) {
        throw new Error("Invalid placement bucket for refresh.");
      }
      const placeResult = parsed.pageDirection
        ? await new CompoPlaceService().readPlace(
            parsed.weight,
            bucket,
            interaction.guildId ?? null,
          )
        : await new CompoPlaceService().refreshPlace(
            parsed.weight,
            bucket,
            interaction.guildId ?? null,
          );
      const totalPages = Math.max(1, placeResult.embeds.length);
      const requestedPage = parsed.pageDirection
        ? (parsed.page ?? 0) + (parsed.pageDirection === "next" ? 1 : -1)
        : 0;
      const page = Math.max(0, Math.min(totalPages - 1, requestedPage));
      await interaction.editReply({
        content: placeResult.content,
        embeds: placeResult.embeds[page] ? [placeResult.embeds[page]] : [],
        components: buildCompoRefreshComponents({
          refreshPayload: {
            kind: "place",
            userId: interaction.user.id,
            weight: parsed.weight,
          },
          loading: false,
          placePage: { page, totalPages },
          adviceClanChoices,
          selectedAdviceClanTag: null,
          supplementalRows,
        }),
      });
      return;
    }

    if (parsed.kind === "fill") {
      const fillResult = await new CompoFillService().refreshFill(
        interaction.guildId ?? null,
        {
          userId: parsed.userId,
          cocService: _cocService,
        },
      );
      await interaction.editReply({
        content: fillResult.warningText ?? fillResult.content,
        embeds: fillResult.embeds,
        components: fillResult.components,
      });
      return;
    }
  } catch (err) {
    if (acceptedRefreshMode) {
      logCompoRefreshStage(interaction, "refresh_failed", {
        mode: acceptedRefreshMode,
        errorType: getCompoRefreshErrorType(err),
      });
    }
    console.error(
      acceptedRefreshMode
        ? `compo refresh button failed mode=${acceptedRefreshMode} errorType=${getCompoRefreshErrorType(err)}`
        : `compo refresh button failed: ${formatError(err)}`,
    );
    const failureMessage =
      err instanceof CompoFillBusyError ? err.message : getCompoRefreshFailureMessage(parsed);
    if (loadingUpdateApplied) {
      await interaction.editReply({
        components: buildCompoRefreshComponents({
          refreshPayload: loadingRefreshPayload!,
          loading: false,
          adviceClanChoices,
          selectedAdviceClanTag: adviceRefreshPayload?.targetTag ?? null,
          adviceBandChoices,
          supplementalRows,
        }),
      });
      await interaction.followUp({
        ephemeral: true,
        content: failureMessage,
      });
    } else if (!interaction.deferred && !interaction.replied) {
      await interaction.reply({
        ephemeral: true,
        content: failureMessage,
      });
    } else {
      await interaction.followUp({
        ephemeral: true,
        content: failureMessage,
      });
    }
  } finally {
    if (acceptedRefreshMode) {
      refreshGuard.finish(acceptedRefreshMode);
    }
  }
}

export async function handleCompoFillPageButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseCompoFillPageCustomId(interaction.customId);
  if (!parsed) {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        ephemeral: true,
        content: "Invalid fill page action.",
      });
    }
    return;
  }

  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the original requester can change this page.",
    });
    return;
  }

  try {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.deferUpdate();
    }

    const fillResult = await new CompoFillService().readFill(
      interaction.guildId ?? null,
      {
        userId: parsed.userId,
        pageIndex: parsed.pageIndex,
      },
    );
    await interaction.editReply({
      content: fillResult.content,
      embeds: fillResult.embeds,
      components: fillResult.components,
    });
  } catch (error) {
    const safeError = safeFormatUnknownError(error);
    try {
      console.error(
        `[compo-command] stage=fill_page_error command=compo subcommand=fill guild=${interaction.guildId ?? "DM"} user=${interaction.user.id} pageIndex=${parsed.pageIndex} error=${safeError}`,
      );
    } catch {
      // best-effort only
    }
    try {
      const failureMessage =
        error instanceof CompoFillBusyError
          ? error.message
          : "Failed to load compo fill page. Try again in a moment.";
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({
          ephemeral: true,
          content: failureMessage,
        });
      } else {
        await interaction.reply({
          ephemeral: true,
          content: failureMessage,
        });
      }
    } catch {
      // best-effort only
    }
  }
}

/** Purpose: reply with the copy-ready HeatMapRef table text for the requester. */
export async function handleCompoHeatMapRefCopyButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const customId = String(interaction.customId ?? "");
  if (!isCompoHeatMapRefCopyButtonCustomId(customId)) {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        ephemeral: true,
        content: "Invalid HeatMapRef copy action.",
      });
    }
    return;
  }

  const parsed = parseCompoHeatMapRefCopyCustomId(customId);
  if (!parsed) {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        ephemeral: true,
        content: "Invalid HeatMapRef copy action.",
      });
    }
    return;
  }

  const requesterId = parsed.userId;
  if (interaction.user.id !== requesterId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this copy button.",
    });
    return;
  }

  try {
    await interaction.deferReply({ ephemeral: true });
    const display =
      parsed.mode === "blacklist"
        ? await blacklistHeatmapRefService.readBlacklistHeatMapRefDisplayTable()
        : await new HeatMapRefDisplayService().readHeatMapRefDisplayTable({
            guildId: interaction.guildId ?? null,
          });
    await interaction.editReply(buildCompoHeatMapRefCopyPayload(display.copyText));
  } catch (error) {
    console.error(`compo heatmapref copy button failed: ${formatError(error)}`);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({
        content: "Failed to build HeatMapRef copy text. Try again in a moment.",
      }).catch(() => undefined);
      return;
    }
    await interaction.reply({
      ephemeral: true,
      content: "Failed to build HeatMapRef copy text. Try again in a moment.",
    });
  }
}

export async function handleCompoReplacementButton(
  interaction: ButtonInteraction,
): Promise<void> {
  const parsed = parseCompoReplacementCustomId(interaction.customId);
  if (!parsed) {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        ephemeral: true,
        content: "Invalid replacement action.",
      });
    }
    return;
  }

  const requesterId = parsed.kind === "open" || parsed.kind === "reset"
    ? parsed.userId
    : parsed.state.userId;
  if (interaction.user.id !== requesterId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this replacements button.",
    });
    return;
  }

  try {
    if (!interaction.replied && !interaction.deferred) {
      if (parsed.kind === "open") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      } else {
        await interaction.deferUpdate();
      }
    }

    const state = parsed.kind === "open"
      ? {
          userId: parsed.userId,
          weight: parsed.weight,
          page: 0,
          clanTag: null,
          view: "priority" as const,
          types: [] as CompoReplacementTypeFilter[],
          minimumViolations: 0,
        }
      : parsed.kind === "reset"
        ? {
            userId: parsed.userId,
            weight: parsed.weight,
            page: 0,
            clanTag: null,
            view: "priority" as const,
            types: [] as CompoReplacementTypeFilter[],
            minimumViolations: 0,
          }
        : parsed.kind === "view"
          ? { ...parsed.state, page: 0, types: [], view: parsed.view }
          : parsed.state;
    const context = await loadCompoActualStateContext(interaction.guildId ?? null);
    const resolution = await new CompoReplacementService().resolveReplacementCandidates({
      guildId: interaction.guildId ?? null,
      weight: state.weight,
      context,
      includeViolationCounts: true,
    });
    const filtered = filterAndSortCompoReplacementCandidates({
      candidates: resolution.candidates,
      filter: {
        view: state.view,
        types: state.types,
        clanTag: state.clanTag,
        minimumViolations: state.minimumViolations,
      } satisfies CompoReplacementFilter,
    });
    const filterSummary = buildCompoReplacementFilterSummary({ state, context });
    const showingSummary = buildCompoReplacementShowingSummary({
      filteredCount: filtered.filteredCount,
      totalCount: filtered.totalCandidateCount,
      resolution,
    });
    const pages = buildCompoReplacementDetailPages({
      context,
      resolution,
      filteredCandidates: filtered.candidates,
      filterSummary,
      showingSummary,
    });

    if (resolution.candidates.length === 0) {
      await interaction.editReply({
        content: buildCompoReplacementUnavailableMessage(resolution),
        embeds: [],
        components: [],
      });
      return;
    }

    const totalPages = Math.max(1, pages.length);
    const pageIndex = pages.length === 0
      ? 0
      : parsed.kind === "page"
        ? Math.min(pages.length - 1, Math.max(0, parsed.direction === "next" ? state.page + 1 : state.page - 1))
        : Math.min(pages.length - 1, Math.max(0, state.page));
    await interaction.editReply({
      content: "",
      embeds: [buildCompoReplacementDetailEmbed({
        pageText: pages[pageIndex] ?? buildCompoReplacementEmptyFilterPage({ filterSummary, showingSummary }),
        pageIndex,
        totalPages,
      })],
      components: buildCompoReplacementDetailComponents({
        state: { ...state, page: pageIndex },
        context,
        resolution,
        totalPages,
      }),
    });
  } catch (err) {
    console.error(`compo replacements button failed: ${formatError(err)}`);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({
        content: "Failed to open replacement candidates. Try again in a moment.",
        embeds: [],
        components: [],
      }).catch(() => undefined);
      return;
    }
    await interaction.reply({
      ephemeral: true,
      content: "Failed to open replacement candidates. Try again in a moment.",
    });
  }
}

export function isCompoReplacementSelectMenuCustomId(customId: string): boolean {
  return parseCompoReplacementSelectCustomId(customId) !== null;
}

export async function handleCompoReplacementSelectMenuInteraction(
  interaction: StringSelectMenuInteraction,
): Promise<void> {
  const parsed = parseCompoReplacementSelectCustomId(interaction.customId);
  if (!parsed) {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ ephemeral: true, content: "Invalid replacement filter action." });
    }
    return;
  }
  if (interaction.user.id !== parsed.state.userId) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the command requester can use this replacements button.",
    });
    return;
  }

  const state: CompoReplacementExplorerState = { ...parsed.state, page: 0 };
  if (parsed.field === "clan") {
    const selected = interaction.values[0] ?? "all";
    state.clanTag = selected === "all" ? null : normalizeTag(selected) || null;
    if (selected !== "all" && !state.clanTag) {
      await interaction.reply({ ephemeral: true, content: "Invalid clan selection." });
      return;
    }
  } else if (parsed.field === "type") {
    state.types = interaction.values.filter((value): value is CompoReplacementTypeFilter =>
      COMPO_REPLACEMENT_TYPE_ORDER.includes(value as CompoReplacementTypeFilter),
    );
  } else {
    const threshold = Number(interaction.values[0]);
    if (!COMPO_REPLACEMENT_THRESHOLD_OPTIONS.includes(
      threshold as (typeof COMPO_REPLACEMENT_THRESHOLD_OPTIONS)[number],
    )) {
      await interaction.reply({ ephemeral: true, content: "Invalid violation threshold." });
      return;
    }
    state.minimumViolations = threshold;
  }

  try {
    await interaction.deferUpdate();
    const context = await loadCompoActualStateContext(interaction.guildId ?? null);
    const resolution = await new CompoReplacementService().resolveReplacementCandidates({
      guildId: interaction.guildId ?? null,
      weight: state.weight,
      context,
      includeViolationCounts: true,
    });
    const filtered = filterAndSortCompoReplacementCandidates({
      candidates: resolution.candidates,
      filter: {
        view: state.view,
        types: state.types,
        clanTag: state.clanTag,
        minimumViolations: state.minimumViolations,
      },
    });
    const filterSummary = buildCompoReplacementFilterSummary({ state, context });
    const showingSummary = buildCompoReplacementShowingSummary({
      filteredCount: filtered.filteredCount,
      totalCount: filtered.totalCandidateCount,
      resolution,
    });
    const pages = buildCompoReplacementDetailPages({
      context,
      resolution,
      filteredCandidates: filtered.candidates,
      filterSummary,
      showingSummary,
    });
    if (resolution.candidates.length === 0) {
      await interaction.editReply({
        content: buildCompoReplacementUnavailableMessage(resolution),
        embeds: [],
        components: [],
      });
      return;
    }
    const totalPages = Math.max(1, pages.length);
    await interaction.editReply({
      content: "",
      embeds: [buildCompoReplacementDetailEmbed({
        pageText: pages[0] ?? buildCompoReplacementEmptyFilterPage({ filterSummary, showingSummary }),
        pageIndex: 0,
        totalPages,
      })],
      components: buildCompoReplacementDetailComponents({
        state: { ...state, page: 0 },
        context,
        resolution,
        totalPages,
      }),
    });
  } catch (err) {
    console.error(`compo replacement filter failed: ${formatError(err)}`);
    await interaction.editReply({
      content: "Failed to update replacement filters. Try again in a moment.",
      embeds: [],
      components: [],
    }).catch(() => undefined);
  }
}

export async function handleCompoAdviceClanSelectMenuInteraction(
  interaction: StringSelectMenuInteraction,
): Promise<void> {
  const parsed = parseCompoRefreshCustomId(interaction.customId);
  if (!parsed || (parsed.kind !== "advice-clan" && parsed.kind !== "advice-target")) {
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        ephemeral: true,
        content: "Invalid advice clan selection.",
      });
    }
    return;
  }
  if (interaction.user.id !== parsed.userId) {
    await interaction.reply({
      ephemeral: true,
      content:
        parsed.kind === "advice-clan"
          ? "Only the command requester can use this clan selector."
          : "Only the command requester can use this target band selector.",
    });
    return;
  }

  const selected = interaction.values[0] ?? "";
  // Another clan starts over with automatic planning; a band choice keeps the clan.
  const targetBandMax =
    parsed.kind === "advice-target" && selected !== COMPO_AUTOMATIC_BAND_VALUE ? Number(selected) : undefined;
  const selectedTargetTag = parsed.kind === "advice-target" ? parsed.targetTag : normalizeTag(selected);
  if (!selectedTargetTag || (targetBandMax !== undefined && !(Number.isSafeInteger(targetBandMax) && targetBandMax > 0))) {
    await interaction.reply({
      ephemeral: true,
      content: parsed.kind === "advice-clan" ? "Invalid clan selection." : "Invalid target band selection.",
    });
    return;
  }
  const mode = parsed.kind === "advice-target" ? "actual" : parsed.mode;

  const supplementalRows = extractSupplementalRowsFromMessage(interaction);
  const adviceClanChoices = extractCompoAdviceClanChoicesFromMessage(interaction);
  const adviceBandChoices =
    parsed.kind === "advice-target" ? extractCompoAdviceBandChoicesFromMessage(interaction) : [];
  const adviceRefreshPayload: Extract<CompoRefreshPayload, { kind: "advice" }> =
    mode === "actual"
      ? {
          kind: "advice",
          userId: parsed.userId,
          mode: "actual",
          adviceView: "auto",
          targetTag: selectedTargetTag,
          customBandIndex: null,
          customBandCount: 0,
          ...(targetBandMax === undefined ? {} : { targetBandMax }),
        }
      : {
          kind: "advice",
          userId: parsed.userId,
          mode: "war",
          targetTag: selectedTargetTag,
        };

  // Kept as sent, so a failed selection leaves the controls matching the results still on screen.
  const originalComponents = interaction.message.components.map((row) => row.toJSON());
  await interaction.update({
    components: buildCompoRefreshComponents({
      refreshPayload: adviceRefreshPayload,
      loading: true,
      adviceClanChoices,
      selectedAdviceClanTag: selectedTargetTag,
      adviceBandChoices,
      supplementalRows,
    }),
  });

  try {
    const service = new CompoAdviceService();
    const request = {
      guildId: interaction.guildId ?? null,
      targetTag: selectedTargetTag,
      mode,
      ...(targetBandMax === undefined ? {} : { targetBandMax }),
    };
    // A band choice re-plans from saved data; only switching clans refreshes from the game.
    const advice = parsed.kind === "advice-target" ? await service.readAdvice(request) : await service.refreshAdvice(request);
    await interaction.editReply({
      ...(await buildCompoAdviceResponsePayload({
        advice,
        client: interaction.client,
        includePlayerNames: isEphemeralCompoMessage(interaction),
      })),
      components: buildCompoRefreshComponents({
        refreshPayload: adviceRefreshPayload,
        loading: false,
        adviceClanChoices: advice.trackedClanChoices,
        selectedAdviceClanTag: advice.clanTag ?? selectedTargetTag,
        adviceBandChoices: buildCompoAdviceBandChoices(advice),
        supplementalRows,
      }),
    });
  } catch (err) {
    console.error(`compo advice selector failed: ${formatError(err)}`);
    await interaction.editReply({ components: originalComponents });
    await interaction.followUp({
      ephemeral: true,
      content: getCompoRefreshFailureMessage(adviceRefreshPayload),
    });
  }
}

export const Compo: Command = {
  name: "compo",
  description: "Composition tools",
  options: [
    {
      name: "advice",
      description: "Get adjustment advice for a tracked clan",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "tag",
          description: "Tracked clan tag (with or without #)",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "mode",
          description: "Use ACTUAL or WAR fixed rows",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: COMPO_MODE_CHOICES,
        },
      ],
    },
    {
      name: "state",
      description: "Show AllianceDashboard state blocks",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "mode",
          description: "Use ACTUAL or WAR fixed rows",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: COMPO_MODE_CHOICES,
        },
        {
          name: "visibility",
          description: "Response visibility",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "private", value: "private" },
            { name: "public", value: "public" },
          ],
        },
      ],
    },
    {
      name: "heatmapref",
      description: "Show the persisted HeatMapRef table as an image with copyable table text",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "mode",
          description: "Use the default FWA reference rows or the persisted blacklist profile",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: COMPO_HEATMAPREF_MODE_CHOICES,
        },
      ],
    },
    {
      name: "place",
      description:
        "Suggest clan placement for a given war weight (uses ACTUAL compo state)",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "weight",
          description: "Member war weight",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
      ],
    },
    {
      name: "fill",
      description: "Recommend filler placements to bring tracked clans to 50",
      type: ApplicationCommandOptionType.Subcommand,
    },
  ],
  run: async (
    _client: Client,
    interaction: ChatInputCommandInteraction,
    _cocService: CoCService,
  ) => {
    logCompoStage(interaction, "run_enter", {
      visibility: "pending",
    });
    const visibilityResult = readVisibilitySafe(interaction);
    if (visibilityResult.error !== null) {
      logCompoStage(interaction, "visibility_error", {
        error: safeFormatUnknownError(visibilityResult.error),
        fallback: "private",
      });
    }
    const visibility = visibilityResult.visibility;
    const isPublic = visibility === "public";
    logCompoStage(interaction, "visibility_resolved", {
      visibility,
      public: isPublic,
    });

    let resolvedSubcommand: string | null = null;
    let resolvedMode: GoogleSheetMode | null = null;
    try {
      logCompoStage(interaction, "defer_start", {
        ephemeral: !isPublic,
      });
      try {
        if (!interaction.deferred && !interaction.replied) {
          await interaction.deferReply(
            isPublic ? {} : { flags: MessageFlags.Ephemeral },
          );
        }
        logCompoStage(interaction, "defer_complete", {
          deferred: Boolean(interaction.deferred),
          replied: Boolean(interaction.replied),
        });
      } catch (error) {
        logCompoStage(interaction, "defer_error", {
          error: safeFormatUnknownError(error),
        });
        const fallbackMessage = getCompoRunCatchFallbackMessage({
          subcommand: getSubcommandSafe(interaction),
          mode: readModeSafe(interaction),
          error,
        });
        try {
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply({
              content: fallbackMessage,
              embeds: [],
              components: [],
            });
          } else {
            await interaction.reply({
              ephemeral: !isPublic,
              content: fallbackMessage,
            });
          }
          logCompoStage(interaction, "response_sent", {
            reason: "defer_error",
          });
        } catch (replyError) {
          try {
            console.error(
              `[compo-command-error] stage=defer_error_response_failed error=${safeFormatUnknownError(replyError)}`,
            );
          } catch {
            // best-effort only
          }
        }
        return;
      }

      logCompoStage(interaction, "subcommand_resolve_start", {});
      resolvedSubcommand = interaction.commandName === "find-clan"
        ? "place"
        : interaction.options.getSubcommand(true);
      logCompoStage(interaction, "subcommand_resolve_complete", {
        subcommand: resolvedSubcommand,
      });

      logCompoStage(interaction, "mode_resolve_start", {});
      resolvedMode = readMode(interaction);
      logCompoStage(interaction, "mode_resolve_complete", {
        mode: resolvedMode,
      });

      if (resolvedSubcommand === "advice") {
        const tagInput = interaction.options.getString("tag", true);
        const targetTag = normalizeTag(tagInput);
        logCompoStage(interaction, "computation_start", { targetTag, mode: resolvedMode });
        const adviceService = new CompoAdviceService();
        const advice = await adviceService.readAdvice({
          guildId: interaction.guildId ?? null,
          targetTag,
          mode: resolvedMode,
        });
        logCompoStage(interaction, "db_fetch", {
          entity:
            resolvedMode === "war"
              ? "tracked_war_advice_source"
              : "actual_compo_advice_source",
          mode: resolvedMode,
          trackedClans: advice.trackedClanTags.length,
        });
        logCompoStage(interaction, "computation_complete", {
          result: "advice_rendered",
          mode: resolvedMode,
        });
        const adviceRefreshPayload =
          resolvedMode === "actual"
            ? {
                kind: "advice" as const,
                userId: interaction.user.id,
                mode: "actual" as const,
                adviceView: "auto" as const,
                targetTag,
                customBandIndex: null,
                customBandCount: 0,
              }
            : {
                kind: "advice" as const,
                userId: interaction.user.id,
                mode: "war" as const,
                targetTag,
              };
        await interaction.editReply({
          ...(await buildCompoAdviceResponsePayload({
            advice,
            client: interaction.client,
            includePlayerNames: !isPublic,
          })),
          components: buildCompoRefreshComponents({
            refreshPayload: adviceRefreshPayload,
            loading: false,
            adviceClanChoices: advice.trackedClanChoices,
            selectedAdviceClanTag: advice.clanTag,
            adviceBandChoices: buildCompoAdviceBandChoices(advice),
          }),
        });
        logCompoStage(interaction, "response_sent", {
          reason: "advice_rendered",
        });
        return;
      }

      if (resolvedSubcommand === "state") {
        logCompoStage(interaction, "computation_start", { mode: resolvedMode });
        const payload =
          resolvedMode === "war"
            ? await (async () => {
        const warState = await new CompoWarStateService().readState(
          interaction.guildId ?? null,
        );
                logCompoStage(interaction, "db_fetch", {
                  entity: "tracked_war_roster_current",
                  mode: resolvedMode,
                  renderableRows: warState.renderableClanTags.length,
                  snapshotRows: warState.snapshotClanTags.length,
                });
                logCompoStage(interaction, "db_fetch", {
                  entity: "heat_map_ref",
                  mode: resolvedMode,
                  result: warState.stateRows ? "found" : "partial_or_missing",
                });
                return warState.stateRows
                  ? buildCompoStatePayloadFromRows({
                      mode: "war",
                      stateRows: warState.stateRows,
                      contentLines: warState.contentLines,
                      titleLabel: hasProvisionalNativeReference(warState.contentLines) ? "PROVISIONAL NATIVE" : undefined,
                    })
                  : {
                      ...buildCompoContentPayload(warState.contentLines),
                    };
              })()
            : await (async () => {
                const actualState = await new CompoActualStateService().readState(
                  interaction.guildId ?? null,
                  {
                    view: "auto",
                  },
                );
                logCompoStage(interaction, "db_fetch", {
                  entity: "actual_compo_state_source",
                  mode: resolvedMode,
                  trackedClans: actualState.trackedClanTags.length,
                  renderableRows: actualState.renderableClanTags.length,
                });
                logCompoStage(interaction, "db_fetch", {
                  entity: "heat_map_ref",
                  mode: resolvedMode,
                  result: actualState.stateRows ? "found" : "partial_or_missing",
                });
                return actualState.stateRows
                    ? buildCompoStatePayloadFromRows({
                      mode: "actual",
                      stateRows: actualState.stateRows,
                      contentLines: actualState.contentLines,
                      imageNotice: actualState.imageNotice,
                      actualView: actualState.view ?? "auto",
                      mobile: actualState.mobile,
                      titleLabel: getCompoActualStateViewLabel(
                        actualState.view ?? "auto",
                      ).toUpperCase() + (hasProvisionalNativeReference(actualState.contentLines) ? " · PROVISIONAL NATIVE" : ""),
                    })
                  : {
                      ...buildCompoContentPayload(actualState.contentLines),
                    };
              })();
        logCompoStage(interaction, "computation_complete", {
          result: "state_rendered",
          mode: resolvedMode,
        });
        logCompoStage(interaction, "response_build", { reason: "state_png" });
        await interaction.editReply({
          ...payload,
          components: buildCompoRefreshComponents({
            refreshPayload:
            resolvedMode === "actual"
                  ? {
                      kind: "state",
                      userId: interaction.user.id,
                      mode: "actual",
                      actualView: "auto",
                    }
                : {
                    kind: "state",
                    userId: interaction.user.id,
                    mode: "war",
                  },
            loading: false,
          }),
        });
        logCompoStage(interaction, "response_sent", { reason: "state_png" });
        return;
      }

      if (resolvedSubcommand === "heatmapref") {
        const heatMapRefMode = normalizeCompoHeatMapRefMode(
          interaction.options.getString("mode", false),
        );
        logCompoStage(interaction, "computation_start", {
          mode: heatMapRefMode,
        });
        if (heatMapRefMode === "blacklist") {
          const display = await blacklistHeatmapRefService.readBlacklistHeatMapRefDisplayTable();
          logCompoStage(interaction, "db_fetch", {
            entity: "blacklist_heat_map_ref",
            mode: heatMapRefMode,
            rows: Math.max(0, display.rows.length - 1),
          });
          if (display.rows.length <= 1) {
            logCompoStage(interaction, "response_build", {
              reason: "blacklist_heatmapref_empty",
            });
            await interaction.editReply({
              content:
                "No blacklist HeatMapRef profile rows exist yet. Run /fwa blacklist-profile rebuild first.",
              components: [],
            });
            logCompoStage(interaction, "response_sent", {
              reason: "blacklist_heatmapref_empty",
            });
            return;
          }
          logCompoStage(interaction, "computation_complete", {
            result: "heatmapref_rendered",
            mode: heatMapRefMode,
            rows: Math.max(0, display.rows.length - 1),
          });
          logCompoStage(interaction, "response_build", {
            reason: "blacklist_heatmapref_png",
          });
          await interaction.editReply({
            ...buildCompoHeatMapRefPayloadFromRows({
              rows: display.rows,
              content: [display.dataDateLine, BLACKLIST_HEAT_MAP_REF_LIMITATIONS_NOTE]
                .filter(Boolean)
                .join("\n"),
              title: "HEATMAP REF (BLACKLIST)",
              fileName: "compo-heatmapref-blacklist.png",
              components: [buildCompoHeatMapRefCopyButtonRow(interaction.user.id, heatMapRefMode)],
            }),
          });
          logCompoStage(interaction, "response_sent", {
            reason: "blacklist_heatmapref_png",
          });
          return;
        }
        const display = await new HeatMapRefDisplayService().readHeatMapRefDisplayTable({
          guildId: interaction.guildId ?? null,
        });
        logCompoStage(interaction, "db_fetch", {
          entity: "heat_map_ref",
          mode: heatMapRefMode,
          rows: Math.max(0, display.rows.length - 1),
        });
        logCompoStage(interaction, "computation_complete", {
          result: "heatmapref_rendered",
          mode: heatMapRefMode,
          rows: Math.max(0, display.rows.length - 1),
        });
        logCompoStage(interaction, "response_build", { reason: "heatmapref_png" });
        await interaction.editReply({
          ...buildCompoHeatMapRefPayloadFromRows({
            rows: display.rows,
            content:
              display.referenceState?.notice ??
              display.availability?.warning ??
              undefined,
            title: display.nativeReference?.status === "CURRENT"
              ? "HEATMAP REF - PROVISIONAL"
              : display.referenceState
                ? `HEATMAP REF · ${display.referenceState.status.toUpperCase()}`
                : "HEATMAP REF",
            components: [buildCompoHeatMapRefCopyButtonRow(interaction.user.id, heatMapRefMode)],
          }),
        });
        logCompoStage(interaction, "response_sent", { reason: "heatmapref_png" });
        return;
      }

      if (resolvedSubcommand === "place") {
        const rawWeight = interaction.options.getString("weight", true);
        const inputWeight = parseWeightInput(rawWeight);
        logCompoStage(interaction, "computation_start", {
          weightInput: rawWeight,
          parsedWeight: inputWeight ?? "",
        });
        if (!inputWeight || inputWeight <= 0) {
          logCompoStage(interaction, "response_build", {
            reason: "invalid_weight",
          });
          await safeReply(interaction, {
            ephemeral: !isPublic,
            content:
              "Invalid weight. Use formats like `145000`, `145,000`, or `145k`.",
          });
          logCompoStage(interaction, "response_sent", {
            reason: "invalid_weight",
          });
          return;
        }

        const bucket = getCompoWarDisplayBucket(inputWeight);
        if (!bucket) {
          logCompoStage(interaction, "response_build", {
            reason: "weight_out_of_range",
            parsedWeight: inputWeight,
          });
          await safeReply(interaction, {
            ephemeral: !isPublic,
            content: "Weight is outside supported ranges for ACTUAL compo buckets.",
          });
          logCompoStage(interaction, "response_sent", {
            reason: "weight_out_of_range",
          });
          return;
        }

        const placeResult = await new CompoPlaceService().readPlace(
          inputWeight,
          bucket,
          interaction.guildId ?? null,
        );
        logCompoStage(interaction, "db_fetch", {
          entity: "actual_compo_place_source",
          mode: "actual",
          candidateClans: placeResult.candidateCount,
          taggedClans: placeResult.trackedClanTags.length,
        });
        logCompoStage(interaction, "computation_complete", {
          result: "placement_candidates",
          candidates: placeResult.candidateCount,
          bucket,
        });

        logCompoStage(interaction, "response_build", {
          reason:
            placeResult.candidateCount === 0
              ? "no_candidates"
              : "placement_result",
          recommended: placeResult.recommendedCount,
          vacancy: placeResult.vacancyCount,
          composition: placeResult.compositionCount,
        });
        await interaction.editReply({
          content: placeResult.content,
          embeds: placeResult.embeds[0] ? [placeResult.embeds[0]] : [],
          components: buildCompoRefreshComponents({
            refreshPayload: {
              kind: "place",
              userId: interaction.user.id,
              weight: inputWeight,
            },
            loading: false,
            placePage: {
              page: 0,
              totalPages: Math.max(1, placeResult.embeds.length),
            },
          }),
        });
        logCompoStage(interaction, "response_sent", {
          reason:
            placeResult.candidateCount === 0
              ? "no_candidates"
              : "placement_result",
        });
        return;
      }

      if (resolvedSubcommand === "fill") {
        logCompoStage(interaction, "computation_start", {
          mode: "actual",
        });
        try {
          logCompoStage(interaction, "fill_read_start", {
            guild: interaction.guildId ?? "DM",
            user: interaction.user.id,
          });
          const fillResult = await new CompoFillService().readFill(
            interaction.guildId ?? null,
            {
              userId: interaction.user.id,
            },
          );
          logCompoStage(interaction, "fill_read_complete", {
            guild: interaction.guildId ?? "DM",
            user: interaction.user.id,
            trackedClans: fillResult.trackedClanTags.length,
            destinationClans: fillResult.destinationClanCount,
            availableFillers: fillResult.availableFillerCount,
            recommendedMoves: fillResult.plannedMoveCount,
            embedCount: fillResult.embeds.length,
          });
          logCompoStage(interaction, "db_fetch", {
            entity: "actual_compo_fill_source",
            mode: "actual",
            trackedClans: fillResult.trackedClanTags.length,
            destinationClans: fillResult.destinationClanCount,
            availableFillers: fillResult.availableFillerCount,
            recommendedMoves: fillResult.plannedMoveCount,
          });
          logCompoStage(interaction, "computation_complete", {
            result: "fill_rendered",
            mode: "actual",
            destinationClans: fillResult.destinationClanCount,
            recommendedMoves: fillResult.plannedMoveCount,
          });
          logCompoStage(interaction, "response_build", {
            reason: fillResult.embeds.length > 1 ? "fill_paginated" : "fill_result",
          });
          await interaction.editReply({
            content: fillResult.content,
            embeds: fillResult.embeds,
            components: fillResult.components,
          });
          logCompoStage(interaction, "response_sent", {
            reason: fillResult.embeds.length > 1 ? "fill_paginated" : "fill_result",
          });
        } catch (error) {
          const safeError = safeFormatUnknownError(error);
          try {
            await interaction.editReply({
              content:
                error instanceof CompoFillBusyError
                  ? error.message
                  : "Failed to build DB-backed compo fill recommendations. Try again in a moment.",
              embeds: [],
              components: [],
            });
            try {
              logCompoStage(interaction, "response_sent", {
                reason: "fill_error",
              });
            } catch {
              // best-effort only
            }
            try {
              console.error(
                `[compo-command] stage=fill_read_error command=compo subcommand=fill guild=${interaction.guildId ?? "DM"} user=${interaction.user.id} error=${safeError}`,
              );
            } catch {
              // best-effort only
            }
          } catch (replyError) {
            try {
              console.error(
                `[compo-command] stage=fill_error_reply_failed command=compo subcommand=fill guild=${interaction.guildId ?? "DM"} user=${interaction.user.id} error=${safeFormatUnknownError(replyError)}`,
              );
            } catch {
              // best-effort only
            }
            try {
              console.error(
                `[compo-command] stage=fill_read_error command=compo subcommand=fill guild=${interaction.guildId ?? "DM"} user=${interaction.user.id} error=${safeError}`,
              );
            } catch {
              // best-effort only
            }
          }
        }
        return;
      }

      logCompoStage(interaction, "response_build", {
        reason: "unknown_subcommand",
      });
      await safeReply(interaction, {
        ephemeral: !isPublic,
        content: "Unknown subcommand.",
      });
      logCompoStage(interaction, "response_sent", {
        reason: "unknown_subcommand",
      });
      return;
    } catch (err) {
      const catchSubcommand =
        resolvedSubcommand ?? getSubcommandSafe(interaction);
      const catchMode = resolvedMode ?? readModeSafe(interaction);
      const safeError = safeFormatUnknownError(err);
      logCompoRunCatchError({
        interaction,
        subcommand: catchSubcommand,
        mode: catchMode,
        error: err,
        safeError,
      });
      try {
        console.error(`compo command failed: ${safeError}`);
        console.error(
          `[compo-command-error] stage=run_catch subcommand=${catchSubcommand} mode=${String(catchMode ?? "")} error=${safeError}`,
        );
      } catch {
        // best-effort only
      }
      logCompoStage(interaction, "response_build", {
        reason: "run_catch",
        normalizedCode: err instanceof GoogleSheetReadError ? err.code : "",
        normalizedStatus:
          err instanceof GoogleSheetReadError
            ? (err.meta.httpStatus ?? "")
            : "",
        normalizedRange:
          err instanceof GoogleSheetReadError ? err.meta.range : "",
        resolutionSource:
          err instanceof GoogleSheetReadError
            ? (err.meta.resolutionSource ?? "")
            : "",
      });
      const fallbackMessage = getCompoRunCatchFallbackMessage({
        subcommand: catchSubcommand,
        mode: catchMode,
        error: err,
      });
      try {
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({
            content: fallbackMessage,
            embeds: [],
            components: [],
          });
        } else {
          await interaction.reply({
            ephemeral: !isPublic,
            content: fallbackMessage,
          });
        }
        logCompoStage(interaction, "response_sent", { reason: "run_catch" });
      } catch (replyError) {
        try {
          console.error(
            `[compo-command-error] stage=run_catch_response_failed subcommand=${catchSubcommand} mode=${String(catchMode ?? "")} error=${safeFormatUnknownError(replyError)}`,
          );
        } catch {
          // best-effort only
        }
      }
    }
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "tag") {
      await interaction.respond([]);
      return;
    }

    const query = normalize(String(focused.value ?? ""));
    const tracked = await prisma.trackedClan.findMany({
      orderBy: { createdAt: "asc" },
      select: { name: true, tag: true },
    });

    const choices = tracked
      .map((c) => {
        const tag = c.tag.trim();
        const name = c.name?.trim() || tag;
        return {
          name: `${name} (${tag})`.slice(0, 100),
          value: tag,
        };
      })
      .filter(
        (c, i, arr) =>
          c.value.length > 0 && arr.findIndex((v) => v.value === c.value) === i,
      );

    const filtered = choices
      .filter(
        (choice) =>
          normalize(choice.name).includes(query) ||
          normalize(choice.value).includes(query),
      )
      .slice(0, 25)
      .map((choice) => ({ name: choice.name, value: choice.value }));

    await interaction.respond(filtered);
  },
};

/** Purpose: expose the existing staff placement flow under its short alias. */
export const FindClan: Command = {
  name: "find-clan",
  description: "Find a suitable clan for an incoming account",
  options: [
    {
      name: "weight",
      description: "Member war weight (for example 145000, 145,000, or 145k)",
      type: ApplicationCommandOptionType.String,
      required: true,
    },
  ],
  run: Compo.run,
};

export const buildCompoHeatMapRefRowsForTest = buildCompoHeatMapRefRows;
export const buildCompoHeatMapRefCopyTextForTest = buildCompoHeatMapRefCopyText;
export const buildCompoHeatMapRefCopyPayloadForTest = buildCompoHeatMapRefCopyPayload;
export const buildCompoContentPayloadForTest = buildCompoContentPayload;
export const buildCompoStatePayloadFromRowsForTest = buildCompoStatePayloadFromRows;
export const buildCompoHeatMapRefPayloadFromRowsForTest = buildCompoHeatMapRefPayloadFromRows;
export const buildCompoHeatMapRefCopyCustomIdForTest = buildCompoHeatMapRefCopyCustomId;
export const isCompoHeatMapRefCopyButtonCustomIdForTest = isCompoHeatMapRefCopyButtonCustomId;
export const toGlyphSafeTextForTest = toGlyphSafeText;
export const renderStatePngForTest = renderStatePng;
export const mapCompoSheetErrorToMessageForTest = mapCompoSheetErrorToMessage;
export const safeFormatUnknownErrorForTest = safeFormatUnknownError;
export const buildCompoRefreshCustomIdForTest = buildCompoRefreshCustomId;
export const parseCompoRefreshCustomIdForTest = parseCompoRefreshCustomId;
export const parseWeightInputForTest = parseWeightInput;
