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
export const CWL_PREVIEW_ENTRIES_PER_PAGE = 10;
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
  selectedIndex: number | null;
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
  action: CwlPreviewAction;
  arg?: string;
}): string {
  return `${FWA_BASE_SWAP_CWL_PREVIEW_PREFIX}:${params.userId}:${params.key}:${params.action}:${params.arg ?? "-"}`;
}

/** Purpose: parse a CWL preview control custom id. */
export function parseCwlPreviewCustomId(
  customId: string,
): CwlPreviewCustomIdParams | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 5 || parts[0] !== FWA_BASE_SWAP_CWL_PREVIEW_PREFIX) {
    return null;
  }
  const [, userId, key, action, arg] = parts;
  if (!userId || !key || !action || !arg || !ACTIONS.has(action)) return null;
  return { userId, key, action: action as CwlPreviewAction, arg };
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
): CwlPreviewEntry[] {
  return entries.map((entry) => ({
    ...entry,
    originalPlayerTag: entry.playerTag,
    originalPlayerName: entry.playerName,
    reviewedLineupPosition: entry.position,
    reviewedDiscordUserId: entry.discordUserId,
  }));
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
  entryIndex: number,
  playerTag: string,
): { ok: true } | { ok: false; error: string } {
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
  entryIndex: number,
): boolean {
  if (entryIndex < 0 || entryIndex >= session.entries.length) return false;
  session.entries.splice(entryIndex, 1);
  session.selectedIndex = null;
  const lastEntryPage = Math.max(
    0,
    Math.ceil(session.entries.length / CWL_PREVIEW_ENTRIES_PER_PAGE) - 1,
  );
  session.entryPage = Math.min(session.entryPage, lastEntryPage);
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
  const recipient = entry.discordUserId ? `<@${entry.discordUserId}>` : "**unlinked (no ping)**";
  const stillInLineup = session.candidates.find((c) => c.playerTag === entry.playerTag);
  const flags: string[] = [];
  if (entry.playerTag !== entry.originalPlayerTag) {
    flags.push(`corrected (lineup said ${entry.originalPlayerName})`);
  } else if (
    stillInLineup &&
    stillInLineup.position !== null &&
    stillInLineup.position !== entry.position
  ) {
    flags.push(`lineup now has them at #${stillInLineup.position}`);
  }
  if (!stillInLineup) flags.push("not in lineup");
  const note =
    entry.section === "base_errors" && entry.baseErrorNote
      ? ` - ${truncate(entry.baseErrorNote, 60)}`
      : "";
  return (
    `${index + 1}. ${SECTION_LABEL[entry.section]} #${entry.position} ` +
    `${truncate(entry.playerName, 24)} (${entry.playerTag}) -> ${recipient}${note}` +
    (flags.length > 0 ? ` _(${flags.join("; ")})_` : "")
  );
}

/** Purpose: render the private preview message content for a session. */
export function renderCwlPreviewContent(session: CwlPreviewSession): string {
  const lineup = session.lineupKey;
  const source =
    lineup.source === "preparation_snapshot" ? "upcoming preparation lineup" : "current round lineup";
  const total = session.entries.length;
  const pageCount = Math.max(1, Math.ceil(total / CWL_PREVIEW_ENTRIES_PER_PAGE));
  const page = Math.min(session.entryPage, pageCount - 1);
  const slice = session.entries.slice(
    page * CWL_PREVIEW_ENTRIES_PER_PAGE,
    (page + 1) * CWL_PREVIEW_ENTRIES_PER_PAGE,
  );
  const unlinked = session.entries.filter((entry) => !entry.discordUserId).length;
  const lines = [
    `**CWL base-swap preview - ${truncate(session.clanName, 40)} (#${session.clanTag})**`,
    `Lineup: round ${lineup.roundDay} (${lineup.roundState}), ${source}. Destination: <#${session.channelId}>.`,
    "Nothing has been posted or pinged yet. Check each player, correct or remove entries, then confirm.",
  ];
  if (session.notice) lines.push(`\n⚠️ ${session.notice}`);
  lines.push("");
  if (total === 0) {
    lines.push("_No entries left. Cancel, or run the command again._");
  } else {
    slice.forEach((entry, i) =>
      lines.push(formatEntryLine(session, entry, page * CWL_PREVIEW_ENTRIES_PER_PAGE + i)),
    );
    if (pageCount > 1) lines.push(`\nEntries page ${page + 1}/${pageCount}`);
  }
  if (unlinked > 0) {
    lines.push(`\n${unlinked} entr${unlinked === 1 ? "y is" : "ies are"} unlinked and will not be pinged.`);
  }
  const selected =
    session.selectedIndex !== null ? session.entries[session.selectedIndex] : null;
  if (selected) {
    lines.push(
      `\nEditing entry ${session.selectedIndex! + 1} (#${selected.position}). Pick the correct player below, or remove it.`,
    );
  }
  return truncate(lines.join("\n"), 1990);
}

/** Purpose: build the select menus and buttons for a preview session. */
export function buildCwlPreviewComponents(
  session: CwlPreviewSession,
): Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> {
  const rows: Array<
    ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>
  > = [];
  const total = session.entries.length;
  const entryPageCount = Math.max(1, Math.ceil(total / CWL_PREVIEW_ENTRIES_PER_PAGE));
  const entryPage = Math.min(session.entryPage, entryPageCount - 1);
  const pageStart = entryPage * CWL_PREVIEW_ENTRIES_PER_PAGE;

  if (total > 0) {
    const entrySelect = new StringSelectMenuBuilder()
      .setCustomId(
        buildCwlPreviewCustomId({
          userId: session.userId,
          key: session.key,
          action: "entry",
        }),
      )
      .setPlaceholder("Choose an entry to correct or remove")
      .addOptions(
        session.entries
          .slice(pageStart, pageStart + CWL_PREVIEW_ENTRIES_PER_PAGE)
          .map((entry, i) => ({
            label: truncate(
              `${pageStart + i + 1}. #${entry.position} ${entry.playerName}`,
              100,
            ),
            value: String(pageStart + i),
            default: session.selectedIndex === pageStart + i,
          })),
      );
    rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(entrySelect));
  }

  const selected =
    session.selectedIndex !== null ? session.entries[session.selectedIndex] : null;
  if (selected) {
    const usedElsewhere = new Set(
      session.entries
        .filter((entry) => entry !== selected)
        .map((entry) => entry.playerTag),
    );
    const options = session.candidates.filter(
      (candidate) => !usedElsewhere.has(candidate.playerTag),
    );
    const pageCount = Math.max(1, Math.ceil(options.length / CWL_PREVIEW_PLAYERS_PER_PAGE));
    const playerPage = Math.min(session.playerPage, pageCount - 1);
    const slice = options.slice(
      playerPage * CWL_PREVIEW_PLAYERS_PER_PAGE,
      (playerPage + 1) * CWL_PREVIEW_PLAYERS_PER_PAGE,
    );
    if (slice.length > 0) {
      const playerSelect = new StringSelectMenuBuilder()
        .setCustomId(
          buildCwlPreviewCustomId({
            userId: session.userId,
            key: session.key,
            action: "player",
          }),
        )
        .setPlaceholder(`Correct entry ${session.selectedIndex! + 1}: pick the right player`)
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
      .setCustomId(
        buildCwlPreviewCustomId({
          userId: session.userId,
          key: session.key,
          action,
          arg: options.arg,
        }),
      )
      .setLabel(label)
      .setStyle(style)
      .setDisabled(options.disabled ?? false);

  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      button("confirm", "Confirm & Send", ButtonStyle.Success, {
        disabled: total === 0,
      }),
      button("remove", "Remove entry", ButtonStyle.Danger, {
        disabled: selected === null,
      }),
      button("cancel", "Cancel", ButtonStyle.Secondary),
    ),
  );

  const playerOptionCount = selected
    ? session.candidates.filter(
        (candidate) =>
          !session.entries.some(
            (entry) => entry !== selected && entry.playerTag === candidate.playerTag,
          ),
      ).length
    : 0;
  const playerPageCount = Math.max(1, Math.ceil(playerOptionCount / CWL_PREVIEW_PLAYERS_PER_PAGE));
  const pagingButtons: ButtonBuilder[] = [];
  if (entryPageCount > 1) {
    pagingButtons.push(
      button("epage", "◀ Entries", ButtonStyle.Secondary, { arg: "prev", disabled: entryPage <= 0 }),
      button("epage", "Entries ▶", ButtonStyle.Secondary, {
        arg: "next",
        disabled: entryPage >= entryPageCount - 1,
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
