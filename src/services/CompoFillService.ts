/**
 * Purpose: `/compo fill` (#2164): read persisted rosters and guild filler accounts, load the operational reference once,
 * let the shared fill allocation decide, and word the result. Read-only: nothing is assigned, reserved or moved.
 */
import { createHash } from "node:crypto";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import { formatClanBadgeEmoji } from "../helper/clanBadgeEmoji";
import { buildCompoActualCompletionInput } from "../helper/compoActualCompletionInput";
import { referenceProblem } from "../helper/compoAdviceRender";
import { normalizeCompoClanDisplayName } from "../helper/compoDisplay";
import {
  allocateCompoFill,
  createCompoFillPause,
  type CompoFillAllocation,
  type CompoFillClanInput,
  type CompoFillClanReason,
  type CompoFillClanResult,
  type CompoFillerInput,
  type CompoFillMove,
  type CompoFillUnavailableReason,
} from "../helper/compoFillAllocation";
import { COMPO_ROSTER_SIZE } from "../helper/compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, type CompoWeightScheme } from "../helper/compoWeightScheme";
import { formatError } from "../helper/formatError";
import {
  isNativeReferenceExpired,
  NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS,
  nativeReferenceAgeDays,
} from "../helper/nativeHeatMapRefExpiry";
import { prisma } from "../prisma";
import { loadCompoActualStateContext, type CompoActualStateContext } from "./CompoActualStateService";
import { loadCompoCwlReturnersByClan } from "./CompoCwlReturnerService";
import {
  CompoOperationalReferenceService,
  type CompoOperationalReference,
} from "./CompoOperationalReferenceService";
import { CoCService } from "./CoCService";
import { createCompoFillRuntime, type CompoFillRuntime } from "./compoFillRuntime";
import {
  listFillerAccountsForGuild,
  type FillerAccountViewRow,
} from "./FillerAccountService";
import { FwaClanMembersSyncService } from "./fwa-feeds/FwaClanMembersSyncService";
import { playerCurrentService } from "./PlayerCurrentService";

type FillEmbedField = {
  name: string;
  value: string;
  inline: false;
};

type FillSectionSource = {
  sectionName: string;
  lines: string[];
};

type FillClanHeaderContext = {
  clanTag: string;
  clanName: string;
  currentMemberCount: number;
  clanBadge: string | null;
};

export type CompoFillReadResult = {
  content: string;
  embeds: EmbedBuilder[];
  components: Array<ActionRowBuilder<ButtonBuilder>>;
  trackedClanTags: string[];
  destinationClanCount: number;
  plannedMoveCount: number;
  availableFillerCount: number;
  pageIndex: number;
  pageCount: number;
};

/** The requester-independent rendering of one calculation; small enough to retain for paging. */
type CompoFillRendering = {
  description: string;
  pages: Array<{ fields: FillEmbedField[] }>;
  destinationClanCount: number;
  plannedMoveCount: number;
  availableFillerCount: number;
  /** What the reference was, when one was used. */
  reference: { identity: string; producedAt: string; ageDays: number } | null;
};

export type CompoFillCachedResult = { evidence: string; rendering: CompoFillRendering };

/** Shared by every command and button in this process. */
const sharedCompoFillRuntime = createCompoFillRuntime<CompoFillCachedResult>();

export type CompoFillRefreshResult = CompoFillReadResult & {
  warningText: string | null;
  failedTrackedClanTags: string[];
  failedFillerTags: string[];
};

const FILL_EMBED_TITLE = "Compo Fill Planner";
const FILL_PAGE_DESCRIPTION_LIMIT = 4096;
const FILL_PAGE_FIELD_LIMIT = 25;
const FILL_TOTAL_EMBED_TEXT_BUDGET = 5500;
const FILL_PAGE_RENDER_BUDGET = FILL_TOTAL_EMBED_TEXT_BUDGET - 100;
const FILL_REFRESH_LABEL = "Refresh Data";
const FILL_REFRESH_LOADING_LABEL = "Refreshing...";
const COMPO_FILL_PAGE_PREFIX = "compo-fill-page";

type FillStageDetail = Record<string, string | number | boolean | null | undefined>;

function logFillStage(stage: string, detail: FillStageDetail = {}): void {
  const serialized = Object.entries({ stage, ...detail })
    .map(([key, value]) => `${key}=${String(value ?? "")}`)
    .join(" ");
  console.log(`[compo-fill] ${serialized}`);
}

async function measureFillStage<T>(input: {
  stage: string;
  startDetail?: FillStageDetail;
  work: () => Promise<T>;
  completeDetail?: (result: T, durationMs: number) => FillStageDetail;
  errorDetail?: (error: unknown, durationMs: number) => FillStageDetail;
}): Promise<T> {
  logFillStage(`${input.stage}_start`, input.startDetail ?? {});
  const startedAt = Date.now();
  try {
    const result = await input.work();
    const durationMs = Math.max(0, Date.now() - startedAt);
    logFillStage(`${input.stage}_complete`, {
      duration_ms: durationMs,
      ...(input.completeDetail ? input.completeDetail(result, durationMs) : {}),
    });
    return result;
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    logFillStage(`${input.stage}_error`, {
      duration_ms: durationMs,
      error: formatError(error),
      ...(input.errorDetail ? input.errorDetail(error, durationMs) : {}),
    });
    throw error;
  }
}

function truncateForDiscord(text: string, maxLength: number): string {
  const suffix = "...";
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  if (maxLength <= suffix.length) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - suffix.length)}${suffix}`;
}

function splitTextByLength(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text];

  const parts: string[] = [];
  for (let start = 0; start < text.length; start += maxLength) {
    parts.push(text.slice(start, start + maxLength));
  }
  return parts;
}

function chunkFormattedLines(lines: string[], maxLength: number): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const line of lines) {
    const lineParts = splitTextByLength(line, maxLength);
    for (const part of lineParts) {
      if (!current) {
        current = part;
        continue;
      }

      if (current.length + 1 + part.length <= maxLength) {
        current = `${current}\n${part}`;
      } else {
        chunks.push(current);
        current = part;
      }
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

function formatClanName(value: string): string {
  return normalizeCompoClanDisplayName(value).trim() || value.trim();
}

function normalizeLinkTag(tag: string): string {
  return String(tag ?? "").trim().replace(/^#+/, "");
}

function formatDiscordMarkdownLink(label: string, url: string): string {
  return `[${label}](<${url}>)`;
}

function buildInGamePlayerProfileUrl(playerTag: string): string {
  return `https://link.clashofclans.com/en/?action=OpenPlayerProfile&tag=${encodeURIComponent(
    normalizeLinkTag(playerTag),
  )}`;
}

function buildInGameClanProfileUrl(clanTag: string): string {
  return `https://link.clashofclans.com/en/?action=OpenClanProfile&tag=${encodeURIComponent(
    normalizeLinkTag(clanTag),
  )}`;
}

function formatShortWeight(weight: number): string {
  if (!Number.isFinite(weight) || weight <= 0) {
    return "0";
  }
  if (weight < 1000) {
    return `${Math.trunc(weight)}`;
  }
  return `${Math.round(weight / 1000)}k`;
}

function formatRecommendedMovesClanHeader(input: FillClanHeaderContext): string {
  const clanTag = String(input.clanTag ?? "").trim();
  const clanName = formatClanName(String(input.clanName ?? "").trim());
  const headerLabel = clanName || clanTag || "Unknown Clan";
  const badge = formatClanBadgeEmoji(input.clanBadge);
  const badgePrefix = badge ? `${badge} ` : "";
  return `**${badgePrefix}${formatDiscordMarkdownLink(
    headerLabel,
    buildInGameClanProfileUrl(clanTag),
  )} \`${clanTag || "?"}\` ${Math.trunc(input.currentMemberCount)}/50**`;
}

function formatSlotHeader(clan: CompoFillClanResult): string {
  const clanName = formatClanName(clan.clanName);
  const headerLabel = clanName || clan.clanTag || "Unknown Clan";
  const count = clan.vacancyCount === null ? "member total UNKNOWN" : `${clan.memberCount}/${COMPO_ROSTER_SIZE}`;
  return `${formatDiscordMarkdownLink(headerLabel, buildInGameClanProfileUrl(clan.clanTag))} \`${clan.clanTag || "?"}\` ${count}`;
}

function formatSourceLabel(sourceClanTag: string | null, sourceClanName: string | null): string {
  const clanTag = String(sourceClanTag ?? "").trim();
  if (!clanTag) {
    return "outside tracked clans";
  }
  const clanName = formatClanName(String(sourceClanName ?? "").trim());
  const label = clanName || clanTag;
  return `${formatDiscordMarkdownLink(label, buildInGameClanProfileUrl(clanTag))}`;
}

function formatFillerLabel(input: {
  playerTag: string;
  playerName: string;
  discordUserId?: string | null;
}): string {
  const playerTag = String(input.playerTag ?? "").trim();
  const displayTag = playerTag.startsWith("#") ? playerTag : `#${playerTag}`;
  const playerLink = formatDiscordMarkdownLink(
    input.playerName,
    buildInGamePlayerProfileUrl(playerTag),
  );
  const userMention = String(input.discordUserId ?? "").trim()
    ? `<@${String(input.discordUserId).trim()}>`
    : "—";
  return `${userMention} | ${playerLink} (\`${displayTag}\`)`;
}

/** Short, line-local label so a partner is identifiable even when its line is on another group or page. */
function formatPairPartnerLabel(
  partner: CompoFillMove | null | undefined,
  destinationLabel: string,
): string {
  if (!partner) return "";
  const player = partner.playerName.trim() || partner.playerTag;
  return ` ${truncateForDiscord(player, 24)} → ${truncateForDiscord(destinationLabel, 24)}`;
}

function formatMoveLine(input: {
  move: CompoFillMove;
  linkedDiscordUserId: string | null;
  sourceClanName: string | null;
  partner?: CompoFillMove | null;
  partnerDestinationLabel?: string;
}): string {
  const { move } = input;
  return [
    formatFillerLabel({
      playerTag: move.playerTag,
      playerName: move.playerName,
      discordUserId: input.linkedDiscordUserId,
    }),
    formatShortWeight(move.weight),
    `⚜️ ${formatSourceLabel(move.sourceClanTag, input.sourceClanName)}`,
    ...(move.weightBasis === "fallback" ? ["conditional (fallback weight)"] : []),
    ...(move.coordination
      ? [
          // Pair id = the transfer's sequence, shared by both halves; partner details repeat on each line.
          `↔ Pair #${Math.min(move.sequence, move.coordination.partnerSequence)} ${
            move.coordination.role === "transfer" ? "step 1, opens a slot, then:" : "step 2, backfills:"
          }${formatPairPartnerLabel(input.partner, input.partnerDestinationLabel ?? "") || " partner unavailable"}`,
        ]
      : []),
  ].join(" | ");
}

function buildSectionFields(input: {
  sectionName: string;
  lines: string[];
}): FillEmbedField[] {
  const formattedLines = input.lines.length > 0 ? input.lines : ["None"];
  const chunks = chunkFormattedLines(
    formattedLines.map((line) => truncateForDiscord(line, 1024)),
    1024,
  );

  return chunks.map((chunk, index) => ({
    name: truncateForDiscord(
      chunks.length > 1 ? `${input.sectionName} (${index + 1}/${chunks.length})` : input.sectionName,
      256,
    ),
    value: truncateForDiscord(chunk || " ", 1024),
    inline: false,
  }));
}

function estimateFillEmbedTextLength(input: {
  title?: string | null;
  description?: string | null;
  fields?: readonly FillEmbedField[] | null;
  footerText?: string | null;
  footer?: { text?: string | null } | null;
}): number {
  return (
    (input.title?.length ?? 0) +
    (input.description?.length ?? 0) +
    (input.fields?.reduce((sum, field) => sum + field.name.length + field.value.length, 0) ?? 0) +
    (input.footerText?.length ?? 0) +
    (input.footer?.text?.length ?? 0)
  );
}

const UNAVAILABLE_REASONS: Record<CompoFillUnavailableReason, string> = {
  membership_unknown: "clan membership unknown",
  membership_inconsistent: "clan membership records disagree",
  source_roster_unconfirmed: "their clan's member list is not proven current",
  weight_evidence_mismatch: "weight differs from their clan's roster record",
  source_not_comparable: "their clan cannot be compared",
  fallback_weight_no_transfer: "fallback weights cannot justify a transfer",
  transfer_needs_backfill: "tracked account with no backfill available",
  transfer_not_beneficial: "tracked account with no clearly beneficial transfer",
};

const EXCLUSION_REASONS: Record<CompoFillAllocation["excluded"][number]["reason"], string> = {
  missing_weight: "no weight",
  unsupported_weight: "weight outside every supported range",
  duplicate_account: "duplicate account",
  conflicting_records: "conflicting records for one account",
};

function countByReason<T extends string>(
  entries: readonly { reason: T }[],
  words: Record<T, string>,
): string[] {
  return (Object.keys(words) as T[]).flatMap((reason) => {
    const count = entries.filter((entry) => entry.reason === reason).length;
    return count > 0 ? [`• ${count} × ${words[reason]}`] : [];
  });
}

function buildFillerSummaryLines(allocation: CompoFillAllocation): string[] {
  return [
    ...(allocation.unused.length > 0 ? [`Unused Available Fillers: ${allocation.unused.length}`] : []),
    ...(allocation.unavailable.length > 0
      ? [
          `Unavailable Fillers: ${allocation.unavailable.length}`,
          ...countByReason(allocation.unavailable, UNAVAILABLE_REASONS),
        ]
      : []),
    ...(allocation.excluded.length > 0
      ? [`Excluded Fillers: ${allocation.excluded.length}`, ...countByReason(allocation.excluded, EXCLUSION_REASONS)]
      : []),
  ];
}

function notComparableText(reason: CompoFillClanReason): string {
  switch (reason) {
    case "reference_unavailable":
      return "not compared (no usable reference)";
    case "membership_unconfirmed":
      return "member list not proven current";
    case "unknown_weight":
      return "not compared: a member has no confirmed weight";
    case "unsupported_weight":
      return "not compared: a member weight is outside every supported range";
    case "duplicate_player":
    case "invalid_player_identity":
      return "not compared: duplicate or invalid player tags";
    case "roster_over_capacity":
      return `not compared: more than ${COMPO_ROSTER_SIZE} members on record`;
    case "insufficient_reference":
      return "not compared: too few other clans in the reference";
    default:
      return `not compared (\`${reason}\`)`;
  }
}

/** A weight band is a weight range, not a town hall. */
function formatStillNeeded(clan: CompoFillClanResult): string | null {
  if (clan.stillNeeded.length === 0) return null;
  const parts = clan.stillNeeded.map((recruit) => {
    const low = formatShortWeight(recruit.minWeight);
    const high = formatShortWeight(recruit.maxWeight);
    const range = low === high ? `about ${low}` : `${low}–${high}`;
    return `${recruit.count} × ${recruit.bucket.replace(/_OR_LOWER$/, "-or-lower")}-weight (${range})`;
  });
  return `still needs ${parts.join(", ")}`;
}

/** Absence of returners is only stated when the lookup succeeded; a failed one is unknown, never zero. */
function returnerWarnings(clan: CompoFillClanResult): string[] {
  return [
    ...(clan.returnerLookup === "failed" ? ["CWL returners unknown (lookup failed)"] : []),
    ...returnerNotes(clan),
  ];
}

function returnerNotes(clan: CompoFillClanResult): string[] {
  const returning = clan.returnerPlayerTags.length;
  const slots = clan.remainingSlots ?? 0;
  const over = returning - slots;
  return [
    ...(returning > 0
      ? [
          `${returning} CWL returner(s) may come back (hypothetical), ${
            over > 0 ? `${over} more than the plan leaves room for` : `leaving ${slots - returning} slot(s)`
          }`,
        ]
      : []),
    ...(clan.unverifiedAbsentees
      ? [`${clan.unverifiedAbsentees} absent home member(s) with unknown whereabouts`]
      : []),
  ];
}

function formatScore(value: number): string {
  return value.toFixed(3);
}

/** A move rests on a fallback weight: its own, or that of a member already in the clan it joins. */
function isConditionalMove(move: CompoFillMove, destination: CompoFillClanResult | undefined): boolean {
  return move.weightBasis === "fallback" || destination?.rosterUsesFallback === true;
}

const CONDITIONAL_MOVES_SECTION = "Conditional Fills (fallback weights, confirm first)";

function formatOutcomeLine(clan: CompoFillClanResult): string {
  const score =
    clan.beforeScore === null || clan.afterScore === null
      ? []
      : [`best projected score ${formatScore(clan.beforeScore)} → ${formatScore(clan.afterScore)}`];
  return [
    `→ ${clan.plannedMemberCount}/${COMPO_ROSTER_SIZE} after moves`,
    ...score,
    ...(clan.basis === "conditional" ? ["conditional"] : []),
  ].join(" · ");
}

function buildFillSectionSources(input: {
  allocation: CompoFillAllocation;
  reference: CompoOperationalReference | null;
  fillerAccountsByTag: Map<string, FillerAccountViewRow>;
  clanHeadersByTag: Map<string, FillClanHeaderContext>;
}): FillSectionSource[] {
  const { allocation, reference } = input;
  const sections: FillSectionSource[] = [];
  if (reference?.status === "UNAVAILABLE") {
    sections.push({
      sectionName: "Recommendations unavailable",
      lines: [
        reference.reason === "not_activated"
          ? "Composition recommendations have not been enabled by an operator."
          : referenceProblem(reference),
      ],
    });
  }

  const clanByTag = new Map(allocation.clans.map((clan) => [clan.clanTag, clan] as const));
  const moveBySequence = new Map(allocation.moves.map((move) => [move.sequence, move] as const));
  const shortLabel = (clanTag: string) => {
    const clan = clanByTag.get(clanTag);
    return clan?.shortName?.trim() || (clan ? formatClanName(clan.clanName) : clanTag);
  };

  for (const conditional of [false, true]) {
    for (const clan of allocation.clans) {
      const incoming = allocation.moves.filter((move) => move.destinationClanTag === clan.clanTag);
      const listed = incoming.filter((move) => isConditionalMove(move, clan) === conditional);
      if (listed.length === 0) continue;
      const headerContext = input.clanHeadersByTag.get(normalizeLinkTag(clan.clanTag)) ?? {
        clanTag: clan.clanTag,
        clanName: clan.clanName,
        currentMemberCount: clan.memberCount,
        clanBadge: null,
      };
      // A clan the plan completes has no Remaining Open Slots line, so its return warnings are shown here, once.
      const warnings =
        clan.remainingSlots === 0 && listed.includes(incoming[0]!) ? returnerWarnings(clan) : [];
      sections.push({
        sectionName: conditional ? CONDITIONAL_MOVES_SECTION : "Recommended Moves",
        lines: [
          formatRecommendedMovesClanHeader(headerContext),
          formatOutcomeLine(clan),
          ...warnings.map((warning) => `⚠️ ${warning}`),
          ...listed.map((move) => {
            const partner = move.coordination ? moveBySequence.get(move.coordination.partnerSequence) ?? null : null;
            return formatMoveLine({
              move,
              partner,
              partnerDestinationLabel: partner ? shortLabel(partner.destinationClanTag) : "",
              sourceClanName: move.sourceClanTag ? clanByTag.get(move.sourceClanTag)?.clanName ?? null : null,
              linkedDiscordUserId:
                input.fillerAccountsByTag.get(normalizeLinkTag(move.playerTag))?.discordUserId ?? null,
            });
          }),
        ],
      });
    }
  }

  const open = allocation.clans.filter((clan) => clan.remainingSlots === null || clan.remainingSlots > 0);
  if (open.length > 0) {
    sections.push({
      sectionName: "Remaining Open Slots",
      lines: open.map((clan) =>
        [
          formatSlotHeader(clan),
          ...(clan.remainingSlots === null
            ? []
            : [`${clan.remainingSlots} open slot${clan.remainingSlots === 1 ? "" : "s"}`]),
          ...(clan.plannedMemberCount === clan.memberCount ? [] : [`${clan.plannedMemberCount}/${COMPO_ROSTER_SIZE} after moves`]),
          // The unavailable-reference section already says why nothing was compared.
          ...(clan.notComparableReason && clan.notComparableReason !== "reference_unavailable"
            ? [notComparableText(clan.notComparableReason)]
            : []),
          ...[formatStillNeeded(clan)].filter((text): text is string => Boolean(text)),
          ...(clan.returnerLookup === "ok" && clan.detectedReturnerCount === 0 ? ["no CWL returners detected"] : []),
          ...returnerWarnings(clan),
        ].join(" | "),
      ),
    });
  }

  const summary = buildFillerSummaryLines(allocation);
  if (summary.length > 0) sections.push({ sectionName: "Filler Summary", lines: summary });

  if (reference?.status === "ELIGIBLE") {
    sections.push({
      sectionName: "Reference",
      lines: [
        `Age ${reference.ageDays} day(s), limit ${NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS}. Scores are provisional relative similarity, not a matchmaking probability; weight ranges are a guide, not a restriction.`,
        "Nothing is moved automatically. Refresh after real moves so the plan is recalculated.",
      ],
    });
  }

  return sections;
}

function splitFillSectionIntoPageChunks(input: {
  sectionName: string;
  lines: string[];
  description: string;
}): string[][] {
  if (input.lines.length === 0) {
    return [];
  }

  const chunks: string[][] = [];
  let current: string[] = [];

  for (const line of input.lines) {
    const candidateLines = [...current, line];
    const candidateFields = buildSectionFields({
      sectionName: input.sectionName,
      lines: candidateLines,
    });
    const candidateLength = estimateFillEmbedTextLength({
      title: FILL_EMBED_TITLE,
      description: input.description,
      fields: candidateFields,
      footerText: "Page 999/999",
    });
    if (
      candidateLength <= FILL_PAGE_RENDER_BUDGET &&
      candidateFields.length <= FILL_PAGE_FIELD_LIMIT
    ) {
      current = candidateLines;
      continue;
    }

    if (current.length > 0) {
      chunks.push(current);
    }
    current = [line];
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

function buildFillPageEmbeds(input: {
  summaryDescription: string;
  sections: FillSectionSource[];
}): {
  pages: Array<{ fields: FillEmbedField[] }>;
  description: string;
} {
  const description = truncateForDiscord(
    input.summaryDescription,
    FILL_PAGE_DESCRIPTION_LIMIT,
  );

  const sectionChunks: Array<{
    sectionName: string;
    lines: string[];
  }> = [];

  for (const section of input.sections) {
    const chunks = splitFillSectionIntoPageChunks({
      sectionName: section.sectionName,
      lines: section.lines,
      description,
    });
    if (chunks.length === 0) {
      continue;
    }
    for (const lines of chunks) {
      sectionChunks.push({
        sectionName: section.sectionName,
        lines,
      });
    }
  }

  const pages: Array<{ fields: FillEmbedField[] }> = [];
  let currentFields: FillEmbedField[] = [];

  for (const chunk of sectionChunks) {
    const chunkFields = buildSectionFields({
      sectionName: chunk.sectionName,
      lines: chunk.lines,
    });
    const candidateFields = [...currentFields, ...chunkFields];
    const candidateLength = estimateFillEmbedTextLength({
      title: FILL_EMBED_TITLE,
      description,
      fields: candidateFields,
      footerText: "Page 999/999",
    });
    if (
      candidateLength <= FILL_PAGE_RENDER_BUDGET &&
      candidateFields.length <= FILL_PAGE_FIELD_LIMIT
    ) {
      currentFields = candidateFields;
      continue;
    }

    if (currentFields.length > 0) {
      pages.push({ fields: currentFields });
    }
    currentFields = chunkFields;
  }

  if (currentFields.length > 0 || pages.length === 0) {
    pages.push({ fields: currentFields });
  }

  return {
    pages,
    description,
  };
}

export function buildCompoFillPageCustomId(input: {
  userId: string;
  pageIndex: number;
}): string {
  return `${COMPO_FILL_PAGE_PREFIX}:${input.userId}:${Math.trunc(input.pageIndex)}`;
}

export function parseCompoFillPageCustomId(
  customId: string,
): { userId: string; pageIndex: number } | null {
  const parts = String(customId ?? "").split(":");
  if (parts[0] !== COMPO_FILL_PAGE_PREFIX || parts.length !== 3) {
    return null;
  }
  const userId = parts[1];
  const pageIndex = Number(parts[2]);
  if (!userId || !Number.isFinite(pageIndex)) {
    return null;
  }
  return {
    userId,
    pageIndex: Math.trunc(pageIndex),
  };
}

export function isCompoFillPageButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${COMPO_FILL_PAGE_PREFIX}:`);
}

function buildFillerCandidate(row: FillerAccountViewRow): CompoFillerInput {
  return {
    playerTag: row.tag,
    playerName: row.name,
    weight: row.weight,
    weightBasis: row.weightSource === "PlayerCurrent" ? "fallback" : "evidence",
    clanTag: row.clanTag,
    clanName: row.clanName,
    clanState: row.clanState,
  };
}

function buildSummaryDescription(allocation: CompoFillAllocation): string {
  const vacancies = allocation.clans.reduce((sum, clan) => sum + (clan.vacancyCount ?? 0), 0);
  const left = allocation.clans.reduce((sum, clan) => sum + (clan.remainingSlots ?? 0), 0);
  const unconfirmed = allocation.clans.filter((clan) => clan.vacancyCount === null).length;
  const conditional = allocation.moves.filter((move) =>
    isConditionalMove(move, allocation.clans.find((clan) => clan.clanTag === move.destinationClanTag)),
  ).length;
  return [
    `Clans under 50: ${allocation.clans.filter((clan) => (clan.vacancyCount ?? 0) > 0).length}`,
    `Open slots: ${vacancies}`,
    `Available fillers: ${allocation.moves.length + allocation.unused.length}`,
    `Recommended moves: ${allocation.moves.length - conditional}`,
    ...(conditional > 0 ? [`Conditional fills: ${conditional}`] : []),
    `Left open after moves: ${left}`,
    ...(unconfirmed > 0 ? [`Member list unproven: ${unconfirmed} clan(s), vacancies not counted`] : []),
  ].join(" | ");
}

function buildFillRefreshComponents(input: {
  userId?: string | null;
  pageIndex?: number;
  pageCount?: number;
  loading?: boolean;
}): Array<ActionRowBuilder<ButtonBuilder>> {
  const userId = String(input.userId ?? "").trim();
  if (!userId) {
    return [];
  }
  const loading = input.loading ?? false;
  const pageCount = Math.max(1, Math.trunc(input.pageCount ?? 1));
  const pageIndex = Math.min(
    pageCount - 1,
    Math.max(0, Math.trunc(input.pageIndex ?? 0)),
  );
  const buttons: ButtonBuilder[] = [];
  if (pageCount > 1) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(
          buildCompoFillPageCustomId({
            userId,
            pageIndex: Math.max(0, pageIndex - 1),
          }),
        )
        .setLabel("Prev")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(loading || pageIndex <= 0),
      new ButtonBuilder()
        .setCustomId(
          buildCompoFillPageCustomId({
            userId,
            pageIndex: Math.min(pageCount - 1, pageIndex + 1),
          }),
        )
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(loading || pageIndex >= pageCount - 1),
    );
  }
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...buttons,
      new ButtonBuilder()
        .setCustomId(`compo-refresh:fill:${userId}`)
        .setLabel(loading ? FILL_REFRESH_LOADING_LABEL : FILL_REFRESH_LABEL)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(loading),
    ),
  ];
}

function buildCompoFillRefreshWarning(input: {
  failedTrackedClanTags: string[];
  failedFillerTags: string[];
}): string | null {
  const trackedClanCount = input.failedTrackedClanTags.length;
  const fillerCount = input.failedFillerTags.length;
  if (trackedClanCount <= 0 && fillerCount <= 0) {
    return null;
  }

  const parts: string[] = [];
  if (trackedClanCount > 0) {
    parts.push(
      `${trackedClanCount} tracked clan${trackedClanCount === 1 ? "" : "s"}`,
    );
  }
  if (fillerCount > 0) {
    parts.push(`${fillerCount} filler${fillerCount === 1 ? "" : "s"}`);
  }

  return `Refresh warning: ${parts.join(" and ")} failed to update.`;
}

/** Purpose: read and render DB-backed compo fill recommendations without any live CoC API calls. */
export class CompoFillService {
  constructor(
    private readonly references: Pick<CompoOperationalReferenceService, "load"> &
      Partial<Pick<CompoOperationalReferenceService, "identity">> = new CompoOperationalReferenceService(),
    private readonly scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
    private readonly runtime: CompoFillRuntime<CompoFillCachedResult> = sharedCompoFillRuntime,
  ) {}

  async readFill(
    guildId?: string | null,
    options?: { userId?: string | null; pageIndex?: number | null },
  ): Promise<CompoFillReadResult> {
    const userId = options?.userId ?? null;
    const guild = guildId ?? null;
    const context = await measureFillStage({
      stage: "load_context",
      startDetail: { guildId: guild ?? "DM" },
      work: () => loadCompoActualStateContext(guild),
      completeDetail: (loaded) => ({
        trackedClanTags: loaded.trackedClanTags.length,
        contextClans: loaded.clans.length,
      }),
    });

    if (context.trackedClanTags.length === 0) {
      return {
        content: "No tracked FWA clans are configured for DB-backed compo fill recommendations.",
        embeds: [],
        components: buildFillRefreshComponents({ userId }),
        trackedClanTags: [],
        destinationClanCount: 0,
        plannedMoveCount: 0,
        availableFillerCount: 0,
        pageIndex: 0,
        pageCount: 1,
      };
    }

    const fillers = await measureFillStage({
      stage: "list_fillers",
      work: async () =>
        guild && guild.trim().length > 0 ? listFillerAccountsForGuild({ guildId: guild }) : [],
      completeDetail: (rows) => ({ fillerRows: rows.length }),
    });

    const clanBadgeRows: Array<{ tag: string; clanBadge: string | null }> = await prisma.trackedClan.findMany({
      where: { tag: { in: context.trackedClanTags } },
      select: { tag: true, clanBadge: true },
    });
    const badges = new Map(
      clanBadgeRows.map((row) => [normalizeLinkTag(String(row.tag ?? "")), row.clanBadge] as const),
    );
    const clans = await this.buildClanInputs(guild, context);
    const evidence = createHash("sha256")
      .update(
        JSON.stringify([
          this.scheme.version,
          context.trackedClanTags,
          clans,
          fillers.map((row) => [row.tag, row.name, row.weight, row.weightSource, row.clanState, row.clanTag, row.clanName, row.discordUserId]),
          [...badges],
        ]),
      )
      .digest("hex");
    const owner = userId ? `${guild ?? "DM"}:${userId}` : null;

    // Only a page change may reuse a result, and only while the evidence and the reference are unchanged.
    let rendering =
      owner && typeof options?.pageIndex === "number" ? await this.recallRendering(owner, evidence) : null;
    if (!rendering) {
      // Loaded once and only when a proven vacancy exists; the same population serves every clan and step.
      const hasVacancy = clans.some(
        (clan) => clan.completion.membership === "confirmed" && clan.completion.members.length < COMPO_ROSTER_SIZE,
      );
      const calculate = () =>
        this.calculate({ trackedClanTags: context.trackedClanTags, clans, fillers, badges, hasVacancy });
      if (hasVacancy) {
        const identity = (await this.references.identity?.()) ?? null;
        rendering = await this.runtime.run(identity ? `${guild ?? "DM"}:${identity}:${evidence}` : null, calculate);
      } else {
        rendering = await calculate();
      }
      if (owner) {
        if (rendering.reference) this.runtime.remember(owner, { evidence, rendering });
        else this.runtime.forget(owner);
      }
    } else {
      logFillStage("page_reused", { guildId: guild ?? "DM" });
    }

    const pageCount = Math.max(1, rendering.pages.length);
    const pageIndex = Math.min(pageCount - 1, Math.max(0, Math.trunc(options?.pageIndex ?? 0)));
    const embed = new EmbedBuilder()
      .setTitle(FILL_EMBED_TITLE)
      .setColor(0x57f287)
      .setDescription(rendering.description)
      .setFooter({ text: `Page ${pageIndex + 1}/${pageCount}` });
    for (const field of (rendering.pages[pageIndex]?.fields ?? []).slice(0, FILL_PAGE_FIELD_LIMIT)) {
      embed.addFields({ ...field });
    }

    return {
      content: "",
      embeds: [embed],
      components: buildFillRefreshComponents({ userId, pageIndex, pageCount }),
      trackedClanTags: context.trackedClanTags,
      destinationClanCount: rendering.destinationClanCount,
      plannedMoveCount: rendering.plannedMoveCount,
      availableFillerCount: rendering.availableFillerCount,
      pageIndex,
      pageCount,
    };
  }

  /** Purpose: the requester's retained rendering, only if a recalculation would read the same evidence. */
  private async recallRendering(owner: string, evidence: string): Promise<CompoFillRendering | null> {
    const cached = this.runtime.recall(owner);
    const used = cached?.rendering.reference;
    if (!cached || !used || cached.evidence !== evidence) return null;
    const producedAt = new Date(used.producedAt);
    const now = new Date();
    if (isNativeReferenceExpired(producedAt, now) || nativeReferenceAgeDays(producedAt, now) !== used.ageDays) return null;
    // Disablement, rollback and withdrawal all change or remove the identity.
    return (await this.references.identity?.()) === used.identity ? cached.rendering : null;
  }

  private async calculate(input: {
    trackedClanTags: string[];
    clans: CompoFillClanInput[];
    fillers: FillerAccountViewRow[];
    badges: Map<string, string | null>;
    hasVacancy: boolean;
  }): Promise<CompoFillRendering> {
    const { clans, fillers, badges } = input;
    const clanHeadersByTag = new Map(
      clans.map((clan) => [
        normalizeLinkTag(clan.clanTag),
        {
          clanTag: clan.clanTag,
          clanName: clan.clanName,
          currentMemberCount: clan.completion.members.length,
          clanBadge: formatClanBadgeEmoji(badges.get(normalizeLinkTag(clan.clanTag)) ?? null),
        },
      ] as const),
    );
    const reference = input.hasVacancy ? await this.references.load() : null;

    const allocation = await measureFillStage({
      stage: "build_plan",
      startDetail: { contextClans: clans.length, fillerRows: fillers.length },
      work: () =>
        allocateCompoFill({
          population: reference?.status === "ELIGIBLE" ? reference.population : null,
          clans,
          trackedClanTags: input.trackedClanTags,
          fillers: fillers.map(buildFillerCandidate),
          scheme: this.scheme,
          pause: createCompoFillPause(),
        }),
      completeDetail: (result) => ({
        policy: result.policyVersion,
        plannedMoveCount: result.moves.length,
        unused: result.unused.length,
        unavailable: result.unavailable.length,
        excluded: result.excluded.length,
      }),
    });

    const pages = buildFillPageEmbeds({
      summaryDescription: buildSummaryDescription(allocation),
      sections: buildFillSectionSources({
        allocation,
        reference,
        fillerAccountsByTag: new Map(
          fillers.map((filler) => [normalizeLinkTag(String(filler.tag ?? "")), filler] as const),
        ),
        clanHeadersByTag,
      }),
    });
    const provenance = reference?.status === "ELIGIBLE" ? reference.population.provenance : null;
    return {
      description: pages.description,
      pages: pages.pages,
      destinationClanCount: allocation.clans.filter((clan) => (clan.vacancyCount ?? 0) > 0).length,
      plannedMoveCount: allocation.moves.length,
      availableFillerCount: allocation.moves.length + allocation.unused.length,
      reference:
        provenance && reference?.status === "ELIGIBLE"
          ? {
              identity: `${provenance.generationId}:${provenance.fenceToken}`,
              producedAt: provenance.evaluationAtIso,
              ageDays: reference.ageDays,
            }
          : null,
    };
  }

  private async buildClanInputs(
    guildId: string | null,
    context: CompoActualStateContext,
  ): Promise<CompoFillClanInput[]> {
    const clans = context.clans.map((clan) => ({
      clanTag: clan.clanTag,
      clanName: normalizeCompoClanDisplayName(clan.clanName).trim().replace(/-war$/, "").trim(),
      shortName: clan.shortName?.trim() || null,
      completion: buildCompoActualCompletionInput(clan),
    }));
    const incomplete = clans.filter(
      (clan) => clan.completion.membership === "confirmed" && clan.completion.members.length < COMPO_ROSTER_SIZE,
    );
    // A failed lookup never blocks the confirmed-roster plan; returners are then simply not reported.
    const returners = guildId
      ? await loadCompoCwlReturnersByClan({
          guildId,
          clans: incomplete.map((clan) => ({
            clanTag: clan.clanTag,
            memberTags: clan.completion.members.map((member) => member.playerTag),
          })),
        }).catch((error) => {
          console.warn(`[compo-fill] cwl returners unavailable error=${formatError(error)}`);
          return null;
        })
      : null;
    const lookedUp = new Set(incomplete.map((clan) => clan.clanTag));
    return clans.map((clan) => {
      if (!lookedUp.has(clan.clanTag)) return clan;
      if (!returners) return { ...clan, returnerLookup: "failed" as const };
      // A successful lookup without an entry detected nobody.
      const found = returners.get(clan.clanTag);
      return {
        ...clan,
        returnerLookup: "ok" as const,
        returnerPlayerTags: found?.returners.map((member) => member.playerTag) ?? [],
        unverifiedAbsentees: found?.unverifiedCount ?? 0,
      };
    });
  }

  async refreshFill(
    guildId?: string | null,
    options?: {
      userId?: string | null;
      cocService?: CoCService | null;
      clanConcurrency?: number;
      fillerConcurrency?: number;
      now?: Date;
    },
  ): Promise<CompoFillRefreshResult> {
    const guild = guildId ?? null;
    const cocService = options?.cocService ?? null;
    const context = await loadCompoActualStateContext(guild);
    const fillerRows =
      guild && guild.trim().length > 0
        ? await listFillerAccountsForGuild({ guildId: guild })
        : [];

    const clanSync = new FwaClanMembersSyncService();
    const trackedClanTags = context.trackedClanTags;
    // Concurrent refreshes of one guild join the running sync rather than repeating its live calls.
    const clanRefreshPromise =
      trackedClanTags.length > 0
        ? this.runtime.share(`clans:${guild ?? "DM"}`, () =>
            clanSync.refreshCurrentClanMembersForClanTags(trackedClanTags, {
              cocService: cocService ?? undefined,
              concurrency: Math.max(1, Math.trunc(options?.clanConcurrency ?? 4)),
              now: options?.now,
            }),
          )
        : Promise.resolve({
            clanCount: 0,
            rowCount: 0,
            changedRowCount: 0,
            failedClans: [] as string[],
          });

    const fillerTags = [
      ...new Set(
        fillerRows
          .map((row) => row.tag)
          .filter((tag) => String(tag ?? "").trim().length > 0),
      ),
    ];
    const fillerRefreshPromise =
      fillerTags.length > 0
        ? this.runtime.share(`fillers:${guild ?? "DM"}`, () =>
            playerCurrentService.refreshCurrentPlayersFromLiveTags({
              playerTags: fillerTags,
              cocService,
              concurrency: Math.max(1, Math.trunc(options?.fillerConcurrency ?? 4)),
              source: "live_refresh",
              now: options?.now,
            }),
          )
        : Promise.resolve({
            playerCount: 0,
            successCount: 0,
            failedPlayerTags: [] as string[],
          });

    const [clanRefresh, fillerRefresh] = await Promise.all([
      clanRefreshPromise,
      fillerRefreshPromise,
    ]);

    const failedTrackedClanTags = [...new Set(clanRefresh.failedClans)].sort((left, right) =>
      left.localeCompare(right),
    );
    const failedFillerTags = [...new Set(fillerRefresh.failedPlayerTags)].sort((left, right) =>
      left.localeCompare(right),
    );
    const warningText = buildCompoFillRefreshWarning({
      failedTrackedClanTags,
      failedFillerTags,
    });

    if (warningText) {
      console.warn(
        `[compo-fill] refresh partial failure guild=${guild ?? "DM"} trackedClanCount=${trackedClanTags.length} fillerCount=${fillerTags.length} failedTrackedClans=${failedTrackedClanTags.join(",") || "none"} failedFillers=${failedFillerTags.join(",") || "none"}`,
      );
    }

    // No page index: a refresh always recalculates.
    const render = await this.readFill(guild, { userId: options?.userId ?? null });

    return {
      ...render,
      warningText,
      failedTrackedClanTags,
      failedFillerTags,
    };
  }
}

export const estimateFillEmbedTextLengthForTest = estimateFillEmbedTextLength;
export const buildInGamePlayerProfileUrlForTest = buildInGamePlayerProfileUrl;
export const buildInGameClanProfileUrlForTest = buildInGameClanProfileUrl;
export const formatDiscordMarkdownLinkForTest = formatDiscordMarkdownLink;
export const formatShortWeightForTest = formatShortWeight;
export const normalizeLinkTagForTest = normalizeLinkTag;
export const formatMoveLineForTest = formatMoveLine;
export const buildFillSectionSourcesForTest = buildFillSectionSources;
