import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} from "discord.js";
import type {
  BaseSwapCwlLineupIdentity,
  BaseSwapRosterResolution,
} from "../../services/BaseSwapRosterService";

/**
 * Purpose: private preview/edit/confirm session for CWL `/fwa base-swap`.
 * The session stores stable player identities (player tags). Confirmation publishes exactly those identities and never
 * remaps a position to a player again.
 */

export const FWA_BASE_SWAP_CWL_PREVIEW_PREFIX = "fwa-base-swap-cwl";
export const CWL_PREVIEW_PLAYERS_PER_PAGE = 25;
export const CWL_PREVIEW_TTL_MS = 15 * 60 * 1000;

export type CwlPreviewSection = "war_bases" | "base_errors" | "fwa_bases";

/** Purpose: roster player that may be chosen as a correction (always a member of the resolved CWL lineup). */
export type CwlPreviewCandidate = {
  playerTag: string;
  playerName: string;
  townhallLevel: number | null;
  discordUserId: string | null;
  /** In-game map position from the persisted lineup, or null when missing/conflicting. */
  position: number | null;
};

export type CwlPreviewEntry = {
  /** Stable id for this entry within the session; controls reference it, never an array index. */
  id: string;
  /** True until the leader picks a lineup player for a position the lineup could not resolve. */
  unresolved: boolean;
  position: number;
  playerTag: string;
  playerName: string;
  discordUserId: string | null;
  townhallLevel: number | null;
  section: CwlPreviewSection;
  acknowledged: boolean;
  baseErrorNote?: string | null;
  /** Player the lineup mapped the selected position to when the preview was built. */
  originalPlayerTag: string;
  originalPlayerName: string;
  /** Lineup position of `playerTag` when it was last reviewed (null = not positioned). */
  reviewedLineupPosition: number | null;
  /** Recipient the leader reviewed (null = unlinked). */
  reviewedDiscordUserId: string | null;
};

export type CwlPreviewLineupKey = {
  season: string;
  roundDay: number;
  source: BaseSwapCwlLineupIdentity["source"];
  roundState: string;
  opponentTag: string | null;
  startTimeMs: number | null;
};

export type CwlPreviewSession = {
  key: string;
  userId: string;
  guildId: string;
  channelId: string;
  clanTag: string;
  clanName: string;
  commandText: string;
  swapReminder: boolean;
  lineupKey: CwlPreviewLineupKey;
  candidates: CwlPreviewCandidate[];
  entries: CwlPreviewEntry[];
  /** Bumped on every state change; every control is bound to the revision it was rendered for. */
  revision: number;
  nextEntryId: number;
  selectedEntryId: string | null;
  entryPage: number;
  playerPage: number;
  notice: string | null;
  status: "editing" | "publishing";
  expiresAtMs: number;
};

export type CwlPreviewAction =
  | "entry"
  | "player"
  | "remove"
  | "confirm"
  | "cancel"
  | "epage"
  | "ppage";

export type CwlPreviewCustomIdParams = {
  userId: string;
  key: string;
  revision: number;
  action: CwlPreviewAction;
  /** Page direction for epage/ppage. */
  arg: string;
};

const ACTIONS: ReadonlySet<string> = new Set([
  "entry",
  "player",
  "remove",
  "confirm",
  "cancel",
  "epage",
  "ppage",
]);

/** Purpose: build a CWL preview control custom id. */
export function buildCwlPreviewCustomId(params: {
  userId: string;
  key: string;
  revision: number;
  action: CwlPreviewAction;
  arg?: string;
}): string {
  return `${FWA_BASE_SWAP_CWL_PREVIEW_PREFIX}:${params.userId}:${params.key}:${params.revision}:${params.action}:${params.arg ?? "-"}`;
}

/** Purpose: parse a CWL preview control custom id. */
export function parseCwlPreviewCustomId(
  customId: string,
): CwlPreviewCustomIdParams | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 6 || parts[0] !== FWA_BASE_SWAP_CWL_PREVIEW_PREFIX) {
    return null;
  }
  const [, userId, key, rawRevision, action, arg] = parts;
  if (!userId || !key || !action || !arg || !ACTIONS.has(action)) return null;
  if (!/^\d+$/.test(rawRevision ?? "")) return null;
  return {
    userId,
    key,
    revision: Number(rawRevision),
    action: action as CwlPreviewAction,
    arg,
  };
}

/** Purpose: detect CWL preview control custom ids (buttons and selects). */
export function isCwlPreviewCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${FWA_BASE_SWAP_CWL_PREVIEW_PREFIX}:`);
}

const sessions = new Map<string, CwlPreviewSession>();

/** Purpose: drop expired preview sessions that are not mid-publication. */
export function sweepExpiredCwlPreviewSessions(nowMs = Date.now()): void {
  for (const [key, session] of sessions) {
    if (session.status !== "publishing" && session.expiresAtMs <= nowMs) {
      sessions.delete(key);
    }
  }
}

/** Purpose: store a new preview session. */
export function storeCwlPreviewSession(session: CwlPreviewSession): void {
  sweepExpiredCwlPreviewSessions();
  sessions.set(session.key, session);
}

/** Purpose: read a live (non-expired) preview session. */
export function getCwlPreviewSession(
  key: string,
  nowMs = Date.now(),
): CwlPreviewSession | null {
  const session = sessions.get(key);
  if (!session) return null;
  if (session.status !== "publishing" && session.expiresAtMs <= nowMs) {
    sessions.delete(key);
    return null;
  }
  return session;
}

/** Purpose: discard a preview session. */
export function deleteCwlPreviewSession(key: string): void {
  sessions.delete(key);
}

/** Purpose: test helper to list the in-memory sessions. */
export function listCwlPreviewSessionsForTest(): CwlPreviewSession[] {
  return [...sessions.values()];
}

/** Purpose: test helper to reset the in-memory store. */
export function clearCwlPreviewSessionsForTest(): void {
  sessions.clear();
}

/** Purpose: derive a comparable lineup key from a resolved CWL roster identity. */
export function buildCwlPreviewLineupKey(
  lineup: BaseSwapCwlLineupIdentity,
): CwlPreviewLineupKey {
  return {
    season: lineup.season,
    roundDay: lineup.roundDay,
    source: lineup.source,
    roundState: lineup.roundState,
    opponentTag: lineup.opponentTag,
    startTimeMs: lineup.startTime ? lineup.startTime.getTime() : null,
  };
}

function lineupKeysEqual(a: CwlPreviewLineupKey, b: CwlPreviewLineupKey): boolean {
  return (
    a.season === b.season &&
    a.roundDay === b.roundDay &&
    a.source === b.source &&
    a.roundState === b.roundState &&
    a.opponentTag === b.opponentTag &&
    a.startTimeMs === b.startTimeMs
  );
}

/** Purpose: list every lineup member (positioned first) as a correction candidate. */
export function buildCwlPreviewCandidates(
  roster: Pick<BaseSwapRosterResolution, "rosterMembers" | "unpositionedMembers">,
): CwlPreviewCandidate[] {
  return [
    ...roster.rosterMembers.map((member) => ({
      playerTag: member.playerTag,
      playerName: member.playerName,
      townhallLevel: member.townhallLevel,
      discordUserId: member.discordUserId,
      position: member.position as number | null,
    })),
    ...(roster.unpositionedMembers ?? []).map((member) => ({
      playerTag: member.playerTag,
      playerName: member.playerName,
      townhallLevel: member.townhallLevel,
      discordUserId: member.discordUserId,
      position: null as number | null,
    })),
  ];
}

/** Purpose: turn freshly built announcement entries into reviewable preview entries. */
export function buildCwlPreviewEntries(
  entries: ReadonlyArray<{
    position: number;
    playerTag: string;
    playerName: string;
    discordUserId: string | null;
    townhallLevel: number | null;
    section: CwlPreviewSection;
    acknowledged: boolean;
    baseErrorNote?: string | null;
  }>,
  unresolvedIndices: ReadonlySet<number> = new Set(),
): CwlPreviewEntry[] {
  return entries.map((entry, index) => {
    const unresolved = unresolvedIndices.has(index);
    return {
      ...entry,
      id: `e${index + 1}`,
      unresolved,
      originalPlayerTag: unresolved ? "" : entry.playerTag,
      originalPlayerName: unresolved ? "" : entry.playerName,
      reviewedLineupPosition: unresolved ? null : entry.position,
      reviewedDiscordUserId: unresolved ? null : entry.discordUserId,
    };
  });
}

/** Purpose: true while any entry still lacks a stable lineup player identity. */
export function hasUnresolvedCwlPreviewEntries(
  session: Pick<CwlPreviewSession, "entries">,
): boolean {
  return session.entries.some((entry) => entry.unresolved || !entry.playerTag);
}

/** Purpose: invalidate every previously rendered control after any visible state change. */
export function bumpCwlPreviewRevision(session: CwlPreviewSession): void {
  session.revision += 1;
}

function findEntryIndex(session: CwlPreviewSession, entryId: string | null): number {
  if (!entryId) return -1;
  return session.entries.findIndex((entry) => entry.id === entryId);
}

/** Purpose: resolve the currently selected entry, if it still exists. */
export function getSelectedCwlPreviewEntry(
  session: CwlPreviewSession,
): CwlPreviewEntry | null {
  const index = findEntryIndex(session, session.selectedEntryId);
  return index >= 0 ? session.entries[index]! : null;
}

/** Purpose: strip preview-only fields so persisted/tracked entries keep their existing shape. */
export function toConfirmedAnnouncementEntries(
  entries: readonly CwlPreviewEntry[],
): Array<{
  position: number;
  playerTag: string;
  playerName: string;
  discordUserId: string | null;
  townhallLevel: number | null;
  section: CwlPreviewSection;
  acknowledged: boolean;
  baseErrorNote?: string | null;
}> {
  return entries.map((entry) => ({
    position: entry.position,
    playerTag: entry.playerTag,
    playerName: entry.playerName,
    discordUserId: entry.discordUserId,
    townhallLevel: entry.townhallLevel,
    section: entry.section,
    acknowledged: false,
    baseErrorNote: entry.baseErrorNote ?? null,
  }));
}

/** Purpose: replace one entry's player with another member of the same lineup, preserving its position and section. */
export function applyCwlPreviewCorrection(
  session: CwlPreviewSession,
  entryId: string,
  playerTag: string,
): { ok: true } | { ok: false; error: string } {
  const entryIndex = findEntryIndex(session, entryId);
  const entry = session.entries[entryIndex];
  if (!entry) return { ok: false, error: "That entry no longer exists." };
  const candidate = session.candidates.find((c) => c.playerTag === playerTag);
  if (!candidate) {
    return { ok: false, error: "That player is not in the current CWL lineup." };
  }
  const usedElsewhere = session.entries.some(
    (other, index) => index !== entryIndex && other.playerTag === playerTag,
  );
  if (usedElsewhere) {
    return {
      ok: false,
      error: `${candidate.playerName} is already targeted by another entry.`,
    };
  }
  entry.unresolved = false;
  entry.playerTag = candidate.playerTag;
  entry.playerName = candidate.playerName;
  entry.townhallLevel = candidate.townhallLevel;
  entry.discordUserId = candidate.discordUserId;
  entry.reviewedLineupPosition = candidate.position;
  entry.reviewedDiscordUserId = candidate.discordUserId;
  return { ok: true };
}

/** Purpose: remove one entry; the remaining entries keep their positions and players. */
export function removeCwlPreviewEntry(
  session: CwlPreviewSession,
  entryId: string,
): boolean {
  const entryIndex = findEntryIndex(session, entryId);
  if (entryIndex < 0) return false;
  session.entries.splice(entryIndex, 1);
  session.selectedEntryId = null;
  session.entryPage = Math.min(
    session.entryPage,
    Math.max(0, paginateCwlPreviewEntries(session).length - 1),
  );
  return true;
}

/**
 * Purpose: compare the reviewed preview against freshly resolved lineup data before publishing.
 * Any difference refreshes the session to the fresh data and returns reasons, so the leader must review again.
 */
export function reconcileCwlPreviewWithRoster(
  session: CwlPreviewSession,
  fresh: Pick<
    BaseSwapRosterResolution,
    "rosterMembers" | "unpositionedMembers" | "cwlLineup"
  >,
): { changed: boolean; reasons: string[]; missingEntryCount: number } {
  const reasons: string[] = [];
  if (!fresh.cwlLineup) {
    reasons.push("The CWL lineup is no longer available.");
  } else {
    const freshKey = buildCwlPreviewLineupKey(fresh.cwlLineup);
    if (!lineupKeysEqual(session.lineupKey, freshKey)) {
      reasons.push(
        `The CWL lineup changed (round ${session.lineupKey.roundDay} ${session.lineupKey.roundState} -> round ${freshKey.roundDay} ${freshKey.roundState}).`,
      );
      session.lineupKey = freshKey;
    }
  }
  const freshCandidates = buildCwlPreviewCandidates(fresh);
  const freshByTag = new Map(freshCandidates.map((c) => [c.playerTag, c]));
  let missingEntryCount = 0;
  for (const entry of session.entries) {
    if (entry.unresolved || !entry.playerTag) continue;
    const candidate = freshByTag.get(entry.playerTag);
    if (!candidate) {
      missingEntryCount += 1;
      reasons.push(`${entry.playerName} is no longer in the lineup.`);
      continue;
    }
    if (candidate.position !== entry.reviewedLineupPosition) {
      reasons.push(
        `${candidate.playerName} moved from ${formatLineupPosition(entry.reviewedLineupPosition)} to ${formatLineupPosition(candidate.position)} in the lineup.`,
      );
      entry.reviewedLineupPosition = candidate.position;
    }
    if (candidate.discordUserId !== entry.reviewedDiscordUserId) {
      reasons.push(`The Discord recipient for ${candidate.playerName} changed.`);
      entry.discordUserId = candidate.discordUserId;
      entry.reviewedDiscordUserId = candidate.discordUserId;
    }
    entry.playerName = candidate.playerName;
    entry.townhallLevel = candidate.townhallLevel;
  }
  session.candidates = freshCandidates;
  return { changed: reasons.length > 0, reasons, missingEntryCount };
}

function formatLineupPosition(position: number | null): string {
  return position === null ? "no position" : `#${position}`;
}

const SECTION_LABEL: Record<CwlPreviewSection, string> = {
  war_bases: "War base",
  base_errors: "Base error",
  fwa_bases: "FWA base",
};

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function formatEntryLine(
  session: CwlPreviewSession,
  entry: CwlPreviewEntry,
  index: number,
): string {
  const label = SECTION_LABEL[entry.section];
  const note =
    entry.section === "base_errors" && entry.baseErrorNote
      ? ` - ${entry.baseErrorNote}`
      : "";
  if (entry.unresolved || !entry.playerTag) {
    return `${index + 1}. ${label} #${entry.position} **unresolved - pick the right player**${note}`;
  }
  const recipient = entry.discordUserId ? `<@${entry.discordUserId}>` : "**unlinked (no ping)**";
  const stillInLineup = session.candidates.find((c) => c.playerTag === entry.playerTag);
  const flags: string[] = [];
  if (entry.playerTag !== entry.originalPlayerTag) {
    flags.push(
      entry.originalPlayerName
        ? `corrected (lineup said ${entry.originalPlayerName})`
        : "chosen by you",
    );
  } else if (
    stillInLineup &&
    stillInLineup.position !== null &&
    stillInLineup.position !== entry.position
  ) {
    flags.push(`lineup now has them at #${stillInLineup.position}`);
  }
  if (!stillInLineup) flags.push("not in lineup");
  return (
    `${index + 1}. ${label} #${entry.position} ` +
    `${entry.playerName} (${entry.playerTag}) -> ${recipient}${note}` +
    (flags.length > 0 ? ` _(${flags.join("; ")})_` : "")
  );
}

/** Character budget for entry lines so the whole message stays under Discord's 2000 limit without cutting any entry. */
const ENTRY_LINES_BUDGET = 1000;
const MAX_ENTRIES_PER_PAGE = 20;
const MAX_NOTICE_CHARS = 450;

/** Purpose: split entries into pages that each fit the character budget; no entry text is ever truncated. */
export function paginateCwlPreviewEntries(
  session: CwlPreviewSession,
): Array<{ start: number; end: number }> {
  const pages: Array<{ start: number; end: number }> = [];
  let start = 0;
  let used = 0;
  session.entries.forEach((entry, index) => {
    const length = formatEntryLine(session, entry, index).length + 1;
    if (index > start && (used + length > ENTRY_LINES_BUDGET || index - start >= MAX_ENTRIES_PER_PAGE)) {
      pages.push({ start, end: index });
      start = index;
      used = 0;
    }
    used += length;
  });
  pages.push({ start, end: session.entries.length });
  return pages;
}

/** Purpose: render the private preview message content for a session. */
export function renderCwlPreviewContent(session: CwlPreviewSession): string {
  const lineup = session.lineupKey;
  const source =
    lineup.source === "preparation_snapshot" ? "upcoming preparation lineup" : "current round lineup";
  const pages = paginateCwlPreviewEntries(session);
  const page = Math.min(session.entryPage, pages.length - 1);
  const { start, end } = pages[page]!;
  const unlinked = session.entries.filter((entry) => !entry.discordUserId && !entry.unresolved).length;
  const unresolved = session.entries.filter((entry) => entry.unresolved || !entry.playerTag).length;
  const lines = [
    `**CWL base-swap preview - ${truncate(session.clanName, 40)} (#${session.clanTag})**`,
    `Lineup: round ${lineup.roundDay} (${lineup.roundState}), ${source}. Destination: <#${session.channelId}>.`,
    "Nothing has been posted or pinged yet. Check each player, correct or remove entries, then confirm.",
  ];
  if (session.notice) lines.push(`\n⚠️ ${truncate(session.notice, MAX_NOTICE_CHARS)}`);
  lines.push("");
  if (session.entries.length === 0) {
    lines.push("_No entries left. Cancel, or run the command again._");
  } else {
    for (let i = start; i < end; i += 1) {
      lines.push(formatEntryLine(session, session.entries[i]!, i));
    }
    if (pages.length > 1) lines.push(`\nEntries page ${page + 1}/${pages.length}`);
  }
  if (unresolved > 0) {
    lines.push(
      `\n${unresolved} entr${unresolved === 1 ? "y is" : "ies are"} unresolved: pick a player or remove it before confirming.`,
    );
  }
  if (unlinked > 0) {
    lines.push(`\n${unlinked} entr${unlinked === 1 ? "y is" : "ies are"} unlinked and will not be pinged.`);
  }
  const selected = getSelectedCwlPreviewEntry(session);
  if (selected) {
    lines.push(
      `\nEditing #${selected.position}. Pick the correct player below, or remove the entry.`,
    );
  }
  return lines.join("\n");
}

/** Purpose: build the select menus and buttons for a preview session; every control is bound to session.revision. */
export function buildCwlPreviewComponents(
  session: CwlPreviewSession,
): Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> {
  const rows: Array<
    ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>
  > = [];
  const id = (action: CwlPreviewAction, arg?: string) =>
    buildCwlPreviewCustomId({
      userId: session.userId,
      key: session.key,
      revision: session.revision,
      action,
      arg,
    });
  const total = session.entries.length;
  const pages = paginateCwlPreviewEntries(session);
  const entryPage = Math.min(session.entryPage, pages.length - 1);
  const { start: pageStart, end: pageEnd } = pages[entryPage]!;
  const selected = getSelectedCwlPreviewEntry(session);

  if (total > 0) {
    const entrySelect = new StringSelectMenuBuilder()
      .setCustomId(id("entry"))
      .setPlaceholder("Choose an entry to correct or remove")
      .addOptions(
        session.entries.slice(pageStart, pageEnd).map((entry, i) => ({
          label: truncate(
            `${pageStart + i + 1}. #${entry.position} ${entry.unresolved ? "(unresolved)" : entry.playerName}`,
            100,
          ),
          value: entry.id,
          default: selected?.id === entry.id,
        })),
      );
    rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(entrySelect));
  }

  let playerPageCount = 1;
  if (selected) {
    const usedElsewhere = new Set(
      session.entries
        .filter((entry) => entry !== selected)
        .map((entry) => entry.playerTag),
    );
    const options = session.candidates.filter(
      (candidate) => !usedElsewhere.has(candidate.playerTag),
    );
    playerPageCount = Math.max(1, Math.ceil(options.length / CWL_PREVIEW_PLAYERS_PER_PAGE));
    const playerPage = Math.min(session.playerPage, playerPageCount - 1);
    const slice = options.slice(
      playerPage * CWL_PREVIEW_PLAYERS_PER_PAGE,
      (playerPage + 1) * CWL_PREVIEW_PLAYERS_PER_PAGE,
    );
    if (slice.length > 0) {
      const playerSelect = new StringSelectMenuBuilder()
        .setCustomId(id("player"))
        .setPlaceholder(`Entry #${selected.position}: pick the right player`)
        .addOptions(
          slice.map((candidate) => ({
            label: truncate(
              `${candidate.position === null ? "no pos" : `#${candidate.position}`} ${candidate.playerName}`,
              100,
            ),
            description: truncate(
              `${candidate.playerTag}${candidate.townhallLevel ? ` TH${candidate.townhallLevel}` : ""}${candidate.discordUserId ? "" : " (unlinked)"}`,
              100,
            ),
            value: candidate.playerTag,
            default: candidate.playerTag === selected.playerTag,
          })),
        );
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(playerSelect));
    }
  }

  const button = (
    action: CwlPreviewAction,
    label: string,
    style: ButtonStyle,
    options: { arg?: string; disabled?: boolean } = {},
  ) =>
    new ButtonBuilder()
      .setCustomId(id(action, options.arg))
      .setLabel(label)
      .setStyle(style)
      .setDisabled(options.disabled ?? false);

  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      button("confirm", "Confirm & Send", ButtonStyle.Success, {
        disabled: total === 0 || hasUnresolvedCwlPreviewEntries(session),
      }),
      button("remove", "Remove entry", ButtonStyle.Danger, {
        disabled: selected === null,
      }),
      button("cancel", "Cancel", ButtonStyle.Secondary),
    ),
  );

  const pagingButtons: ButtonBuilder[] = [];
  if (pages.length > 1) {
    pagingButtons.push(
      button("epage", "◀ Entries", ButtonStyle.Secondary, { arg: "prev", disabled: entryPage <= 0 }),
      button("epage", "Entries ▶", ButtonStyle.Secondary, {
        arg: "next",
        disabled: entryPage >= pages.length - 1,
      }),
    );
  }
  if (selected && playerPageCount > 1) {
    pagingButtons.push(
      button("ppage", "◀ Players", ButtonStyle.Secondary, {
        arg: "prev",
        disabled: session.playerPage <= 0,
      }),
      button("ppage", "Players ▶", ButtonStyle.Secondary, {
        arg: "next",
        disabled: session.playerPage >= playerPageCount - 1,
      }),
    );
  }
  if (pagingButtons.length > 0) {
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...pagingButtons));
  }
  return rows;
}
