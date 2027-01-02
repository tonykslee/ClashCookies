import { EmbedBuilder } from "discord.js";
import type { SyncRetrospectiveClanRow, SyncRetrospectiveResult } from "./SyncRetrospectiveService";
import { normalizeTag } from "./war-events/core";

const MAX_EMBED_DESCRIPTION_LENGTH = 4096;
const MAX_TOTAL_EMBED_CHARS = 6000;

type AccountRow = { playerTag: string; playerName: string | null };
type PlayerLinkByTag = ReadonlyMap<string, string | null>;

function safeDisplay(value: unknown, fallback: string): string {
  const text = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
  return (text || fallback).replace(/@(everyone|here)/gi, "@\u200b$1");
}

function discordUserLabel(discordUserId: string | null): string {
  return discordUserId && /^\d{15,22}$/.test(discordUserId) ? `<@${discordUserId}>` : "Unlinked";
}

function playerLabel(playerName: string | null, playerTag: string): string {
  return `${safeDisplay(playerName, playerTag)} \`${safeDisplay(playerTag, "unknown tag")}\``;
}

function missedSectionLines(
  clan: SyncRetrospectiveClanRow,
  targetMissed: 1 | 2,
  links: PlayerLinkByTag,
): string[] {
  if (clan.identity.warId === null || !clan.missedAttacks.coverageComplete || clan.missedAttacks.total === null) {
    return ["Coverage incomplete; missed attacks are unknown."];
  }
  const totalRowsMissed = clan.missedAttacks.players.reduce((sum, player) => sum + player.attacksMissed, 0);
  if (totalRowsMissed !== clan.missedAttacks.total) {
    throw new Error("Sync retrospective missed-attack rows do not match the persisted total; delivery was not attempted.");
  }
  const unexpectedMissedCounts = clan.missedAttacks.players.some((player) =>
    player.attacksMissed > 0 && player.attacksMissed !== 1 && player.attacksMissed !== 2);
  if (unexpectedMissedCounts) throw new Error("Sync retrospective contains an unsupported missed-attack count; delivery was not attempted.");
  const rows: AccountRow[] = clan.missedAttacks.players
    .filter((player) => player.attacksMissed === targetMissed)
    .map((player) => ({ playerTag: player.playerTag, playerName: player.playerName }))
    .sort((left, right) => {
      const leftId = links.get(normalizeTag(left.playerTag)) ?? "";
      const rightId = links.get(normalizeTag(right.playerTag)) ?? "";
      return leftId.localeCompare(rightId) ||
        safeDisplay(left.playerName, left.playerTag).localeCompare(safeDisplay(right.playerName, right.playerTag), undefined, { sensitivity: "base" }) ||
        left.playerTag.localeCompare(right.playerTag);
    });
  if (rows.length === 0) return ["None."];

  const grouped = new Map<string, AccountRow[]>();
  for (const row of rows) {
    const userId = links.get(normalizeTag(row.playerTag)) ?? null;
    const key = userId && /^\d{15,22}$/.test(userId) ? userId : "unlinked";
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  return [...grouped.entries()].map(([key, accounts]) =>
    `${discordUserLabel(key === "unlinked" ? null : key)} — ${accounts.map((row) => playerLabel(row.playerName, row.playerTag)).join(", ")}`);
}

function violationLines(
  clan: SyncRetrospectiveClanRow,
  links: PlayerLinkByTag,
  baseSwap?: { response: { status: string; discordUserIds?: string[]; reason?: string }; repeatPingUserIds: string[] | null },
): string[] {
  let rows: string[];
  if (clan.identity.warId === null) rows = ["Violations unknown; no canonical ended-war record."];
  else if ((clan.identity.matchType ?? "").toUpperCase() !== "FWA" || !clan.violations.applicable) rows = ["N/A for this war."];
  else if (!clan.violations.evaluationComplete || clan.violations.total === null) rows = ["Evaluation incomplete; violations are unknown."];
  else if (clan.violations.total !== clan.violations.details.length) {
    throw new Error("Sync retrospective violation rows do not match the persisted total; delivery was not attempted.");
  } else if (clan.violations.details.length === 0) rows = ["None."];
  else rows = clan.violations.details.map((violation) => {
    const tag = violation.playerTag ? safeDisplay(violation.playerTag, "unknown tag") : "unknown tag";
    const userId = violation.playerTag ? links.get(normalizeTag(violation.playerTag)) ?? null : null;
    const identity = `${discordUserLabel(userId)} — ${playerLabel(violation.playerName, tag)}`;
    const evidence = safeDisplay(violation.actualBehavior, safeDisplay(violation.reasonLabel, "Evidence unavailable."));
    return `${identity}\n${evidence}`;
  });
  if (baseSwap?.response.status === "NO_POST") rows.push("No tracked base-swap post for this war.");
  if (baseSwap?.response.status === "NO_MISSING_RESPONSES") rows.push("All pinged members acknowledged the base-swap post.");
  if (baseSwap?.response.status === "MISSING_RESPONSES") {
    rows.push(...(baseSwap.response.discordUserIds ?? []).map((id) => `<@${id}> — base-swap acknowledgment missing.`));
  }
  if (baseSwap?.response.status === "UNAVAILABLE") {
    rows.push(`Base-swap response evidence unavailable${baseSwap.response.reason ? `: ${safeDisplay(baseSwap.response.reason, "unavailable")}` : "."}`);
  }
  if (baseSwap?.repeatPingUserIds?.length) {
    rows.push(`Repeat base-swap follow-up: ${baseSwap.repeatPingUserIds.map((id) => `<@${id}>`).join(", ")}`);
  }
  return rows;
}

function createSectionEmbed(title: string, lines: string[], result: SyncRetrospectiveResult, clan: SyncRetrospectiveClanRow): EmbedBuilder {
  const description = lines.join("\n");
  if (description.length > MAX_EMBED_DESCRIPTION_LENGTH) {
    throw new Error(`Sync retrospective ${title} section exceeds Discord's per-embed limit; delivery was not attempted.`);
  }
  const clanLabel = safeDisplay(clan.identity.clanName || clan.identity.clanTag, clan.identity.clanTag).slice(0, 120);
  return new EmbedBuilder()
    .setTitle(`${title} · Sync #${result.identity.syncNumber} · ${clanLabel}`.slice(0, 256))
    .setDescription(description);
}

/** Render the compact accountability-only content for one clan's automatic retrospective post. */
export function buildSyncRetrospectiveClanPostEmbeds(
  result: SyncRetrospectiveResult,
  clan: SyncRetrospectiveClanRow,
  discordUserIdByPlayerTag: PlayerLinkByTag,
  baseSwap?: { response: { status: string; discordUserIds?: string[]; reason?: string }; repeatPingUserIds: string[] | null },
): EmbedBuilder[] {
  const embeds = [
    createSectionEmbed("2x missed att", missedSectionLines(clan, 2, discordUserIdByPlayerTag), result, clan),
    createSectionEmbed("Violations", violationLines(clan, discordUserIdByPlayerTag, baseSwap), result, clan),
    createSectionEmbed("1x missed att", missedSectionLines(clan, 1, discordUserIdByPlayerTag), result, clan),
  ];
  const total = embeds.reduce((sum, embed) => {
    const json = embed.toJSON();
    return sum + (json.title?.length ?? 0) + (json.description?.length ?? 0);
  }, 0);
  if (total > MAX_TOTAL_EMBED_CHARS) {
    throw new Error("Sync retrospective exceeds Discord's combined embed limit; delivery was not attempted.");
  }
  return embeds;
}
