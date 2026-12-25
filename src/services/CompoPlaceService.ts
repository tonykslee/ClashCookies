import { EmbedBuilder } from "discord.js";
import {
  buildActionableCompoPlaceFields,
  buildCompoPlacePreferenceFields,
  type CompoPlaceBlacklistProfile,
} from "../helper/compoPlaceShortlist";
import { normalizeCompoClanDisplayName } from "../helper/compoDisplay";
import { formatError } from "../helper/formatError";
import {
  buildCompoPlaceFields,
  buildCompoPlaceVerdict,
  type CompoPlaceField,
  type CompoPlaceObservation,
} from "../helper/compoPlaceRender";
import {
  getCompoWarWeightBucket,
  type CompoWarDisplayBucket,
} from "../helper/compoWarWeightBuckets";
import { prisma } from "../prisma";
import { BLACKLIST_TYPE_TEXT, clanRecruitmentProfileService } from "./ClanRecruitmentProfileService";
import {
  loadCompoActualStateContext,
  type CompoActualStateClanContext,
  type CompoActualStateContext,
} from "./CompoActualStateService";
import { normalizeTag } from "./war-events/core";
import { FwaClanMembersSyncService } from "./fwa-feeds/FwaClanMembersSyncService";
import { CompoPlacementService, type CompoPlacementResult } from "./CompoPlacementService";
import {
  CompoReplacementService,
} from "./CompoReplacementService";

export type CompoPlaceReadResult = {
  content: string;
  embeds: EmbedBuilder[];
  pageLabels?: string[];
  trackedClanTags: string[];
  eligibleClanTags: string[];
  candidateCount: number;
  recommendedCount: number;
  vacancyCount: number;
  compositionCount: number;
};

function normalizePlaceClanDisplayName(value: string): string {
  const normalized = normalizeCompoClanDisplayName(value).trimEnd();
  if (!normalized.endsWith("-war")) {
    return normalized;
  }
  return normalized.slice(0, -"-war".length).trimEnd();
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

const COMPO_PLACE_FIELD_VALUE_LIMIT = 1024;
/** Discord's aggregate limit for all embeds of one message. */
const COMPO_PLACE_MESSAGE_EMBED_LIMIT = 6000;
const COMPO_PLACE_TITLE = "Compo Placement Suggestions";

function splitCompoPlaceFieldValue(value: string): string[] {
  const lines = value.split("\n");
  const chunks: string[] = [];
  let current = "";
  for (const line of lines) {
    const boundedLine = line.length <= COMPO_PLACE_FIELD_VALUE_LIMIT
      ? line
      : line.slice(0, COMPO_PLACE_FIELD_VALUE_LIMIT - 1) + "…";
    const candidate = current ? `${current}\n${boundedLine}` : boundedLine;
    if (candidate.length <= COMPO_PLACE_FIELD_VALUE_LIMIT) {
      current = candidate;
      continue;
    }
    if (current) chunks.push(current);
    current = boundedLine;
  }
  if (current || chunks.length === 0) chunks.push(current);
  return chunks;
}

/**
 * Purpose: keep every placement fact/status while respecting Discord field/embed limits. Each embed is one page and is
 * delivered alone in its message, so overflow adds pages (bounded by the tracked clans) and never drops a clan.
 */
function buildBoundedCompoPlaceEmbeds(
  description: string,
  sourceFields: CompoPlaceField[],
): EmbedBuilder[] {
  const boundedFields: CompoPlaceField[] = [];
  for (const field of sourceFields) {
    const parts = splitCompoPlaceFieldValue(field.value);
    for (const [index, value] of parts.entries()) {
      boundedFields.push({
        name: parts.length === 1 ? field.name : `${field.name} ${index + 1}/${parts.length}`,
        value,
      });
    }
  }

  const embeds: EmbedBuilder[] = [];
  let fields: CompoPlaceField[] = [];
  const baseSize = COMPO_PLACE_TITLE.length + description.length;
  let size = baseSize;
  const flush = () => {
    if (fields.length === 0) return;
    embeds.push(
      new EmbedBuilder()
        .setTitle(COMPO_PLACE_TITLE)
        .setDescription(description)
        .addFields(fields),
    );
    fields = [];
    size = baseSize;
  };
  for (const field of boundedFields) {
    const fieldSize = field.name.length + field.value.length;
    if (fields.length >= 25 || (fields.length > 0 && size + fieldSize > COMPO_PLACE_MESSAGE_EMBED_LIMIT)) {
      flush();
    }
    fields.push(field);
    size += fieldSize;
  }
  flush();
  return embeds;
}

function clanLabel(clan: CompoActualStateClanContext): string {
  return clan.shortName?.trim() || abbreviateClan(normalizePlaceClanDisplayName(clan.clanName));
}

function buildObservations(
  context: CompoActualStateContext,
  placement: CompoPlacementResult,
): CompoPlaceObservation[] {
  const incomingBand = placement.incomingBucket;
  return context.clans.map((clan) => {
    // Granular bands: the line names one band, so it must not count its whole display column.
    const bands = clan.members.map((member) => getCompoWarWeightBucket(member.resolvedWeight));
    return {
      label: clanLabel(clan),
      membership: placement.clans.find((entry) => entry.clanTag === clan.clanTag)?.membership ?? "unavailable",
      memberCount: clan.members.length,
      sameBandCount: incomingBand ? bands.filter((band) => band === incomingBand).length : 0,
      unknownWeightCount: clan.members.filter((member) => member.resolvedWeight === null).length,
      unclassifiedWeightCount: clan.members.filter(
        (member, index) => member.resolvedWeight !== null && bands[index] === null,
      ).length,
      fallbackWeightCount: clan.members.filter(
        (member) => member.resolvedWeightSource === "current" || member.resolvedWeightSource === "war",
      ).length,
      observedAt: clan.base.rosterObservedAt ?? clan.sourceSyncedAt ?? null,
    };
  });
}

/** Purpose: render `/compo place` from the shared placement result over persisted ACTUAL current-member state. */
export class CompoPlaceService {
  private readonly clanMembersSync = new FwaClanMembersSyncService();
  private readonly replacementService = new CompoReplacementService();

  constructor(private readonly placementService: Pick<CompoPlacementService, "evaluate"> = new CompoPlacementService()) {}

  /** Purpose: one persisted context and one reference load serve the ranking and the replacement summary. */
  async readPlace(
    inputWeight: number,
    bucket: CompoWarDisplayBucket,
    guildId?: string | null,
    allowNames = false,
  ): Promise<CompoPlaceReadResult> {
    const context = await loadCompoActualStateContext(guildId ?? null);
    const placement = await this.placementService.evaluate({ guildId: guildId ?? null, weight: inputWeight, context, currentMembersOnly: true });
    const replacements = await this.replacementService.resolveReplacementCandidates({
      guildId: guildId ?? null,
      weight: inputWeight,
      bucket,
      context,
      placement,
      includeViolationCounts: allowNames,
      includeShortlistEvidence: true,
    });

    const description = `**${inputWeight.toLocaleString("en-US")}** · ${placement.incomingBucket ?? "Unknown weight band"}`;
    const labels = new Map(context.clans.map((clan) => [clan.clanTag, clanLabel(clan)]));
    let blacklistProfiles: readonly CompoPlaceBlacklistProfile[] | null = null;
    if (guildId && placement.reference?.status === "ELIGIBLE") {
      try {
        blacklistProfiles = await clanRecruitmentProfileService.listPlacementSummariesForClans(
          guildId,
          placement.clans.map((clan) => ({ tag: clan.clanTag })),
        );
      } catch (error) {
        const safeError = formatError(error)
          .replaceAll("\n", " ")
          .replaceAll("\r", " ")
          .replaceAll("\t", " ")
          .slice(0, 160);
        console.warn(`[compo-place] event=blacklist_profile_read_failed error=${safeError}`);
      }
    }
    const actionable = placement.reference?.status === "ELIGIBLE" ? buildActionableCompoPlaceFields({
      clans: placement.clans,
      candidates: replacements.candidates,
      incomingBucket: placement.incomingBucket,
      allowNames,
      labels,
    }) : [];
    const preferencePages = [
      { view: "recommended", label: "Recommended" },
      { view: "composition", label: "Composition" },
      { view: "blacklist", label: "Blacklist" },
      { view: "inactivity", label: "Inactivity + compo" },
    ] as const;
    const details = buildCompoPlaceFields({ result: placement, observations: buildObservations(context, placement), labels })
      .filter((field) => placement.reference?.status !== "ELIGIBLE" ||
        ["Factual observations", "Not evaluated"].includes(field.name));

    const evaluated = placement.clans.filter((clan) => clan.verdict !== "unknown");
    const fits = placement.clans.filter((clan) => clan.verdict === "fits");
    const embeds: EmbedBuilder[] = [];
    const pageLabels: string[] = [];
    if (placement.reference?.status === "ELIGIBLE") {
      for (const mode of preferencePages) {
        const fields = buildCompoPlacePreferenceFields({
          view: mode.view, clans: placement.clans, candidates: replacements.candidates,
          incomingBucket: placement.incomingBucket, allowNames, labels, blacklistProfiles,
          blacklistTypeText: BLACKLIST_TYPE_TEXT,
        });
        const pages = buildBoundedCompoPlaceEmbeds(`${description} · ${mode.label} · 999999/999999`, fields);
        embeds.push(...pages);
        pageLabels.push(...pages.map((_, index) => pages.length > 1 ? `${mode.label} · ${index + 1}/${pages.length}` : mode.label));
      }
    } else {
      const pages = buildBoundedCompoPlaceEmbeds(description, details);
      embeds.push(...pages);
      pageLabels.push(...pages.map(() => "Details"));
    }
    embeds.forEach((embed, index) => {
      const label = pageLabels[index] ?? "Details";
      embed.setDescription(`${description} · ${label} · ${index + 1}/${embeds.length}`);
    });
    return {
      content: actionable.length > 0 ? "" : buildCompoPlaceVerdict(placement),
      embeds,
      pageLabels,
      trackedClanTags: context.trackedClanTags,
      eligibleClanTags: evaluated.map((clan) => clan.clanTag),
      candidateCount: evaluated.length,
      recommendedCount: fits.length,
      vacancyCount: placement.clans.filter((clan) => clan.availability === "vacancy").length,
      compositionCount: fits.filter((clan) => clan.availability === "replacement").length,
    };
  }

  /** Purpose: explicitly refresh ACTUAL current-member weights plus live member counts for tracked clans, then rerender `/compo place` from persisted state. */
  async refreshPlace(
    inputWeight: number,
    bucket: CompoWarDisplayBucket,
    guildId?: string | null,
    allowNames = false,
  ): Promise<CompoPlaceReadResult> {
    const tracked = await prisma.trackedClan.findMany({
      orderBy: { createdAt: "asc" },
      select: { tag: true },
    });
    const trackedClanTags = tracked
      .map((clan) => normalizeTag(clan.tag))
      .filter((tag): tag is string => Boolean(tag));

    if (trackedClanTags.length > 0) {
      await this.clanMembersSync.syncAllTrackedClans({
        force: true,
      });
      await this.clanMembersSync.refreshCurrentClanMembersForClanTags(
        trackedClanTags,
      );
    }
    return this.readPlace(inputWeight, bucket, guildId, allowNames);
  }
}
