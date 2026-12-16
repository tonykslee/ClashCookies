import { createHash } from "node:crypto";
import { ReminderType } from "@prisma/client";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Client } from "discord.js";
import type { ClanWar } from "../../generated/coc-api";
import { formatError } from "../../helper/formatError";
import { truncateDiscordContent } from "../../helper/discordContent";
import { prisma } from "../../prisma";
import { resolveCurrentWarMatchTypeSignal } from "../MatchTypeResolutionService";
import { CoCService, type ClanCapitalRaidSeason } from "../CoCService";
import { normalizeClanTag, normalizePlayerTag } from "../PlayerLinkService";
import {
  buildReminderLinkButtonCustomId,
} from "./ReminderLinkActions";
import { parseCocTime } from "../war-events/core";

export type ReminderDispatchInput = {
  guildId: string;
  channelId: string;
  reminderId: string;
  type: ReminderType;
  clanTag: string;
  clanName: string | null;
  offsetSeconds: number;
  eventIdentity: string;
  eventEndsAt: Date;
  eventLabel: string;
};

export type ReminderDispatchResult =
  | {
      status: "sent";
      messageId: string;
    }
  | {
      status: "failed";
      errorMessage: string;
  };

type ReminderDispatchCoCClient = Pick<
  CoCService,
  "getClanWarLeagueGroup" | "getClanWarLeagueWar" | "getClanCapitalRaidSeasons" | "getClan"
>;

type ReminderDispatchDependencies = {
  cocService?: ReminderDispatchCoCClient | null;
  nowMsProvider?: () => number;
};

type ReminderRosterSemantic = "WAR" | "CWL" | "RAIDS" | "OTHER";

type ReminderRosterEntry = {
  playerTag: string;
  playerName: string;
  position: number | null;
  discordUserId: string | null;
  attacksRemaining: number;
  attacksMax: number;
};

type ReminderRosterResolveResult = {
  windowActive: boolean;
  roster: ReminderRosterEntry[];
};

type ReminderDispatchMessage = {
  content: string;
  components: ActionRowBuilder<ButtonBuilder>[];
};

type ConfirmedWarHeadline = {
  label: "BL" | "MM" | "FWA-WIN" | "FWA-LOSE";
  emoji: "⚫" | "⚪" | "🟢" | "🔴";
};

const MAX_REMINDER_MESSAGES = 3;

/**
 * Purpose: give one reminder message a stable nonce so Discord returns the original instead of
 * posting again when a recovered claim resends within its short nonce window.
 */
function buildReminderMessageNonce(input: ReminderDispatchInput, index: number): string {
  return createHash("sha256")
    .update(
      [input.reminderId, input.clanTag, input.eventIdentity, input.offsetSeconds, index].join("|"),
    )
    .digest("hex")
    .slice(0, 24);
}

/** Purpose: send one reminder message sequence to configured channels with deterministic type-aware content. */
export class ReminderDispatchService {
  private resolvedDefaultCoCService = false;
  private cachedDefaultCoCService: ReminderDispatchCoCClient | null = null;

  /** Purpose: initialize optional runtime dependencies used by send-time roster enrichment. */
  constructor(private readonly deps: ReminderDispatchDependencies = {}) {}

  /** Purpose: dispatch one reminder notification and return sent/failed metadata for fire-log persistence. */
  async dispatchReminder(client: Client, input: ReminderDispatchInput): Promise<ReminderDispatchResult> {
    try {
      const channel = await client.channels.fetch(input.channelId).catch(() => null);
      if (!channel || !channel.isTextBased() || !("send" in channel)) {
        return {
          status: "failed",
          errorMessage: "channel_unavailable_or_not_text_based",
        };
      }

      const contents = await buildReminderDispatchMessages({
        input,
        nowMs: this.getNowMs(),
        cocService: this.getCoCService(),
      });
      if (contents.length <= 0) {
        return {
          status: "failed",
          errorMessage: "attack_window_not_active",
        };
      }
      let firstMessageId: string | null = null;
      for (const [index, content] of contents.entries()) {
        const sent = await channel.send({
          content: content.content,
          nonce: buildReminderMessageNonce(input, index),
          enforceNonce: true,
          allowedMentions: {
            parse: ["users"],
          },
          ...(content.components.length > 0 ? { components: content.components } : {}),
        });
        if (!firstMessageId) {
          firstMessageId = sent.id;
        }
      }
      return {
        status: "sent",
        messageId: firstMessageId ?? "unknown",
      };
    } catch (error) {
      return {
        status: "failed",
        errorMessage: formatError(error),
      };
    }
  }

  /** Purpose: resolve one deterministic "now" timestamp source for all render math in this send call. */
  private getNowMs(): number {
    return this.deps.nowMsProvider ? this.deps.nowMsProvider() : Date.now();
  }

  /** Purpose: resolve one optional CoC client for CWL/RAIDS roster lookups without hard-failing when env is missing. */
  private getCoCService(): ReminderDispatchCoCClient | null {
    if (this.deps.cocService !== undefined) {
      return this.deps.cocService;
    }
    if (this.resolvedDefaultCoCService) {
      return this.cachedDefaultCoCService;
    }
    this.resolvedDefaultCoCService = true;
    try {
      this.cachedDefaultCoCService = new CoCService();
    } catch {
      this.cachedDefaultCoCService = null;
    }
    return this.cachedDefaultCoCService;
  }
}

/** Purpose: expose one shared reminder dispatch service singleton. */
export const reminderDispatchService = new ReminderDispatchService();

/** Purpose: build one to three reminder messages with optional attack-remaining roster continuation for send-time reminder posts. */
async function buildReminderDispatchMessages(input: {
  input: ReminderDispatchInput;
  nowMs: number;
  cocService: ReminderDispatchCoCClient | null;
}): Promise<ReminderDispatchMessage[]> {
  const payload = input.input;
  const semantic = resolveReminderRosterSemantic({
    reminderType: payload.type,
    eventIdentity: payload.eventIdentity,
  });
  const [warHeadline, roster] = await Promise.all([
    semantic === "WAR"
      ? resolveConfirmedWarHeadline({
          clanTag: payload.clanTag,
        })
      : Promise.resolve<ConfirmedWarHeadline | null>(null),
    resolveReminderRosterEntries({
      input: payload,
      semantic,
      cocService: input.cocService,
      nowMs: input.nowMs,
    }),
  ]);
  if (semantic !== "OTHER" && !roster.windowActive) {
    return [];
  }
  const headerLines = buildReminderDispatchHeaderLines({
    input: payload,
    nowMs: input.nowMs,
    warHeadline,
  });
  const linkedRosterEntries = roster.roster.filter((entry) => entry.discordUserId);
  const unlinkedRosterEntries = roster.roster.filter((entry) => !entry.discordUserId);
  return [
    ...buildReminderLinkedRosterMessages({
      headerLines,
      rosterEntries: linkedRosterEntries,
      includeRosterHeading: semantic !== "WAR",
      semantic,
    }),
    ...buildReminderUnlinkedFollowUpMessages({
      rosterEntries: unlinkedRosterEntries,
      input: payload,
      semantic,
    }),
  ];
}

/** Purpose: build deterministic core reminder header lines shared by all reminder dispatch messages. */
function buildReminderDispatchHeaderLines(input: {
  input: ReminderDispatchInput;
  nowMs: number;
  warHeadline: ConfirmedWarHeadline | null;
}): string[] {
  const payload = input.input;
  const clanLabel = buildReminderClanLine({
    clanName: payload.clanName,
    clanTag: payload.clanTag,
  });
  const offsetLabel = formatOffsetLabel(payload.offsetSeconds);
  const remainingSeconds = Math.max(
    0,
    Math.floor((payload.eventEndsAt.getTime() - input.nowMs) / 1000),
  );
  const endUnix = Math.floor(payload.eventEndsAt.getTime() / 1000);
  const headlineLabel = input.warHeadline
    ? `${input.warHeadline.label} war ends`
    : getReminderHeadingLabel(payload.type);
  const headlineEmoji = input.warHeadline ? ` ${input.warHeadline.emoji}` : "";

  return [
    `### ${headlineLabel} in ${offsetLabel}${headlineEmoji}`,
    `Clan: ${clanLabel}`,
    `Time remaining: <t:${endUnix}:R> (${remainingSeconds}s)`,
    `Ends at: <t:${endUnix}:F> (<t:${endUnix}:R>)`,
  ];
}

/** Purpose: render one Discord-safe clan label with a clickable clan profile link while preserving the visible clan tag. */
function buildReminderClanLine(input: {
  clanName: string | null;
  clanTag: string;
}): string {
  const normalizedClanTag = normalizeClanTag(input.clanTag);
  const clanTag = normalizedClanTag || String(input.clanTag ?? "").trim();
  const clanName = String(input.clanName ?? "").replace(/\s+/g, " ").trim();
  if (!clanTag) {
    return clanName;
  }
  if (!normalizedClanTag) {
    return clanName ? `${clanName} ${clanTag}` : clanTag;
  }

  const visibleClanName = clanName || clanTag;
  const encodedTag = encodeURIComponent(normalizedClanTag);
  return `[${visibleClanName}](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=${encodedTag}>) ${clanTag}`;
}

/** Purpose: resolve roster semantics for WAR/CWL/RAIDS reminder sends, using event identity to split WAR vs CWL paths. */
function resolveReminderRosterSemantic(input: {
  reminderType: ReminderType;
  eventIdentity: string;
}): ReminderRosterSemantic {
  if (input.reminderType === ReminderType.RAIDS) return "RAIDS";
  if (input.reminderType !== ReminderType.WAR_CWL) return "OTHER";
  return String(input.eventIdentity).startsWith("CWL:") ? "CWL" : "WAR";
}

/** Purpose: resolve and format all send-time roster lines with linked-user mentions for eligible members with attacks remaining. */
async function resolveReminderRosterEntries(input: {
  input: ReminderDispatchInput;
  semantic: ReminderRosterSemantic;
  cocService: ReminderDispatchCoCClient | null;
  nowMs: number;
}): Promise<ReminderRosterResolveResult> {
  if (input.semantic === "OTHER") {
    return { windowActive: true, roster: [] };
  }

  let windowActive = false;
  let roster: ReminderRosterEntry[] = [];
  if (input.semantic === "WAR") {
    const resolved = await resolveWarReminderRoster({
      clanTag: input.input.clanTag,
    });
    windowActive = resolved.windowActive;
    roster = resolved.roster;
  } else if (input.semantic === "CWL") {
    const resolved = await resolveCwlReminderRoster({
      clanTag: input.input.clanTag,
      cocService: input.cocService,
    });
    windowActive = resolved.windowActive;
    roster = resolved.roster;
  } else if (input.semantic === "RAIDS") {
    const resolved = await resolveRaidsReminderRoster({
      clanTag: input.input.clanTag,
      cocService: input.cocService,
      nowMs: input.nowMs,
    });
    windowActive = resolved.windowActive;
    roster = resolved.roster;
  }

  if (!windowActive || roster.length <= 0) {
    return {
      windowActive,
      roster: [],
    };
  }

  const tags = [...new Set(roster.map((entry) => entry.playerTag).filter(Boolean))];
  const linkRows =
    tags.length > 0
      ? await prisma.playerLink.findMany({
          where: {
            playerTag: { in: tags },
            discordUserId: { not: null },
          },
          select: {
            playerTag: true,
            discordUserId: true,
          },
        })
      : [];
  const linkedDiscordIdByTag = new Map(
    linkRows
      .map((row) => [normalizePlayerTag(row.playerTag), String(row.discordUserId ?? "")] as const)
      .filter((entry): entry is [string, string] => Boolean(entry[0] && entry[1])),
  );
  const sortedRoster = keepSameUserAccountsAdjacent(
    roster.map((entry) => ({
      ...entry,
      discordUserId: linkedDiscordIdByTag.get(entry.playerTag) ?? null,
    })),
  );

  return {
    windowActive,
    roster: sortedRoster,
  };
}

/** Purpose: resolve WAR roster entries from the active war attack rows and keep only members with attacks remaining. */
async function resolveWarReminderRoster(input: {
  clanTag: string;
}): Promise<{ windowActive: boolean; roster: ReminderRosterEntry[] }> {
  const clanTag = normalizeClanTag(input.clanTag);
  if (!clanTag) return { windowActive: false, roster: [] };

  const currentWar = await prisma.currentWar.findFirst({
    where: { clanTag },
    orderBy: { updatedAt: "desc" },
    select: { state: true, warId: true },
  });
  const warId = Number(currentWar?.warId);
  if (!isBattleWarState(currentWar?.state) || !Number.isFinite(warId)) {
    return { windowActive: false, roster: [] };
  }

  const rows = await prisma.warAttacks.findMany({
    where: {
      clanTag,
      warId,
      attackOrder: 0,
    },
    select: {
      playerTag: true,
      playerName: true,
      playerPosition: true,
      attacksUsed: true,
    },
  });

  const roster = rows
    .map((row): ReminderRosterEntry | null => {
      const playerTag = normalizePlayerTag(row.playerTag);
      if (!playerTag) return null;
      const playerName = sanitizeReminderPlayerName(row.playerName, playerTag);
      const attacksUsed = clampInt(row.attacksUsed, 0, 2);
      const attacksRemaining = Math.max(0, 2 - attacksUsed);
      return {
        playerTag,
        playerName,
        position: toFiniteIntOrNull(row.playerPosition),
        discordUserId: null,
        attacksRemaining,
        attacksMax: 2,
      } satisfies ReminderRosterEntry;
    })
    .filter((entry): entry is ReminderRosterEntry => Boolean(entry && entry.attacksRemaining > 0))
    .sort(compareRosterByPositionThenName);

  return {
    windowActive: true,
    roster,
  };
}

/** Purpose: resolve CWL roster entries from the currently active CWL war roster for the tracked clan side only. */
async function resolveCwlReminderRoster(input: {
  clanTag: string;
  cocService: ReminderDispatchCoCClient | null;
}): Promise<{ windowActive: boolean; roster: ReminderRosterEntry[] }> {
  const clanTag = normalizeClanTag(input.clanTag);
  if (!clanTag || !input.cocService) {
    return { windowActive: false, roster: [] };
  }

  const war = await resolveActiveCwlBattleWarForClan({
    clanTag,
    cocService: input.cocService,
  });
  if (!war) return { windowActive: false, roster: [] };

  const members = resolveTrackedWarMembers({
    war,
    trackedClanTag: clanTag,
  });
  const roster = members
    .map((member): ReminderRosterEntry | null => {
      const playerTag = normalizePlayerTag(String(member?.tag ?? ""));
      if (!playerTag) return null;
      const playerName = sanitizeReminderPlayerName(member?.name, playerTag);
      const attacksUsed = Array.isArray(member?.attacks) ? member.attacks.length : 0;
      const attacksRemaining = Math.max(0, 1 - clampInt(attacksUsed, 0, 1));
      return {
        playerTag,
        playerName,
        position: toFiniteIntOrNull(member?.mapPosition),
        discordUserId: null,
        attacksRemaining,
        attacksMax: 1,
      } satisfies ReminderRosterEntry;
    })
    .filter((entry): entry is ReminderRosterEntry => Boolean(entry && entry.attacksRemaining > 0))
    .sort(compareRosterByPositionThenName);

  return {
    windowActive: true,
    roster,
  };
}

/** Purpose: resolve RAIDS roster entries from the current active raid-season member eligibility set for one tracked clan. */
async function resolveRaidsReminderRoster(input: {
  clanTag: string;
  cocService: ReminderDispatchCoCClient | null;
  nowMs: number;
}): Promise<{ windowActive: boolean; roster: ReminderRosterEntry[] }> {
  const clanTag = normalizeClanTag(input.clanTag);
  if (!clanTag || !input.cocService) {
    return { windowActive: false, roster: [] };
  }

  const seasons = await input.cocService
    .getClanCapitalRaidSeasons(clanTag, 2)
    .catch(() => []);
  const activeSeason = selectActiveRaidSeasonForReminder({
    seasons,
    nowMs: input.nowMs,
  });
  if (!activeSeason) return { windowActive: false, roster: [] };

  const clan = await input.cocService.getClan(clanTag).catch(() => null);
  const clanMembers = Array.isArray(clan?.members)
    ? (clan.members as Array<{ tag?: unknown; name?: unknown }>)
    : [];
  const clanMemberNameByTag = new Map(
    clanMembers
      .map((member) => {
        const playerTag = normalizePlayerTag(String(member?.tag ?? ""));
        const playerName = sanitizeReminderPlayerName(member?.name, playerTag);
        return [playerTag, playerName] as const;
      })
      .filter((entry): entry is [string, string] => Boolean(entry[0] && entry[1])),
  );

  const raidMembers = Array.isArray(activeSeason.members)
    ? (activeSeason.members as Array<{ tag?: unknown; name?: unknown; attacks?: unknown }>)
    : [];
  const roster: ReminderRosterEntry[] = [];
  for (const member of raidMembers) {
    const playerTag = normalizePlayerTag(String(member?.tag ?? ""));
    if (!playerTag) continue;
    const playerName = sanitizeReminderPlayerName(
      member?.name ?? clanMemberNameByTag.get(playerTag),
      playerTag,
    );
    const attacksUsed = clampInt(member?.attacks, 0, 6);
    const attacksRemaining = Math.max(0, 6 - attacksUsed);
    if (attacksRemaining <= 0) continue;
    roster.push({
      playerTag,
      playerName,
      position: null,
      discordUserId: null,
      attacksRemaining,
      attacksMax: 6,
    });
  }

  return {
    windowActive: true,
    roster: roster.sort((a, b) => {
      if (a.attacksRemaining !== b.attacksRemaining) {
        return a.attacksRemaining - b.attacksRemaining;
      }
      const byName = a.playerName.localeCompare(b.playerName, undefined, {
        sensitivity: "base",
      });
      if (byName !== 0) return byName;
      return a.playerTag.localeCompare(b.playerTag);
    }),
  };
}

/** Purpose: resolve one confirmed WAR headline variant from the persisted current-war row when the war is leader-confirmed. */
async function resolveConfirmedWarHeadline(input: {
  clanTag: string;
}): Promise<ConfirmedWarHeadline | null> {
  const clanTag = normalizeClanTag(input.clanTag);
  if (!clanTag) return null;

  const currentWar = await prisma.currentWar.findFirst({
    where: { clanTag },
    orderBy: { updatedAt: "desc" },
    select: {
      matchType: true,
      inferredMatchType: true,
      outcome: true,
    },
  });
  const confirmed = resolveCurrentWarMatchTypeSignal({
    matchType: currentWar?.matchType ?? null,
    inferredMatchType: currentWar?.inferredMatchType ?? null,
  }).confirmed;
  if (!confirmed) return null;

  if (confirmed.matchType === "BL") {
    return {
      label: "BL",
      emoji: "⚫",
    };
  }
  if (confirmed.matchType === "MM") {
    return {
      label: "MM",
      emoji: "⚪",
    };
  }
  if (confirmed.matchType === "FWA") {
    const outcome = String(currentWar?.outcome ?? "").trim().toUpperCase();
    if (outcome === "WIN") {
      return {
        label: "FWA-WIN",
        emoji: "🟢",
      };
    }
    if (outcome === "LOSE") {
      return {
        label: "FWA-LOSE",
        emoji: "🔴",
      };
    }
  }
  return null;
}

/** Purpose: render one roster line with semantic-specific WAR/CWL/RAIDS unlinked formatting. */
function formatReminderRosterLine(input: {
  entry: ReminderRosterEntry;
  semantic: ReminderRosterSemantic;
}): string {
  const entry = input.entry;
  const mention = entry.discordUserId;
  if (input.semantic === "RAIDS") {
    if (mention) {
      return `${entry.playerName} - <@${mention}> - ${entry.attacksRemaining} / ${entry.attacksMax}`;
    }
    return `:no: ${entry.playerName} - ${entry.attacksRemaining} / ${entry.attacksMax}`;
  }

  const positionLabel =
    entry.position !== null && entry.position > 0 ? `#${entry.position}` : "#?";
  if (mention) {
    return `${positionLabel} - ${entry.playerName} - <@${mention}> - ${entry.attacksRemaining} / ${entry.attacksMax}`;
  }
  if (input.semantic === "WAR") {
    return `${positionLabel} - ❌ ${entry.playerName} \`${entry.playerTag}\` - ${entry.attacksRemaining} / ${entry.attacksMax}`;
  }
  return `${positionLabel} - :no: ${entry.playerName} - ${entry.attacksRemaining} / ${entry.attacksMax}`;
}

/** Purpose: select one raid season aligned to active-window or event-end timing so send-time roster resolution stays deterministic. */
function selectActiveRaidSeasonForReminder(input: {
  seasons: ClanCapitalRaidSeason[];
  nowMs: number;
}): ClanCapitalRaidSeason | null {
  if (!Array.isArray(input.seasons) || input.seasons.length <= 0) return null;

  const candidates = input.seasons.map((season) => {
    const startMs = parseCocTime(season.startTime ?? null)?.getTime() ?? null;
    const endMs = parseCocTime(season.endTime ?? null)?.getTime() ?? null;
    return {
      season,
      startMs,
      endMs,
    };
  });

  const active = candidates.find((candidate) => {
    if (!Number.isFinite(candidate.startMs) || !Number.isFinite(candidate.endMs)) return false;
    return input.nowMs >= Number(candidate.startMs) && input.nowMs < Number(candidate.endMs);
  });
  return active?.season ?? null;
}

/** Purpose: resolve the tracked clan side member list from one CWL war payload. */
function resolveTrackedWarMembers(input: {
  war: ClanWar;
  trackedClanTag: string;
}): Array<{
  tag?: string;
  name?: string;
  mapPosition?: number;
  attacks?: unknown[] | null;
}> {
  const trackedClanTag = normalizeClanTag(input.trackedClanTag);
  const warClanTag = normalizeClanTag(String(input.war?.clan?.tag ?? ""));
  const warOpponentTag = normalizeClanTag(String(input.war?.opponent?.tag ?? ""));
  if (trackedClanTag && trackedClanTag === warClanTag) {
    return Array.isArray(input.war?.clan?.members)
      ? input.war.clan.members
      : [];
  }
  if (trackedClanTag && trackedClanTag === warOpponentTag) {
    return Array.isArray(input.war?.opponent?.members)
      ? input.war.opponent.members
      : [];
  }
  return [];
}

/** Purpose: resolve one active CWL war for a clan by traversing league rounds newest-first with shared war-tag fetches. */
async function resolveActiveCwlBattleWarForClan(input: {
  clanTag: string;
  cocService: ReminderDispatchCoCClient;
}): Promise<ClanWar | null> {
  const group = await input.cocService.getClanWarLeagueGroup(input.clanTag).catch(() => null);
  if (!group || !isActiveWarState(group.state)) return null;

  const rounds = Array.isArray(group.rounds) ? [...group.rounds].reverse() : [];
  for (const round of rounds) {
    const warTags = [
      ...new Set(
        (Array.isArray(round?.warTags) ? round.warTags : [])
          .map((warTag) => String(warTag ?? "").trim())
          .filter((warTag) => warTag.length > 0 && warTag !== "#0"),
      ),
    ];
    if (warTags.length <= 0) continue;

    const wars = await Promise.all(
      warTags.map((warTag) =>
        input.cocService.getClanWarLeagueWar(warTag).catch(() => null),
      ),
    );

    const active = wars.find((war) => {
      if (!war || !isBattleWarState(war.state)) return false;
      const warClanTag = normalizeClanTag(String(war.clan?.tag ?? ""));
      const warOpponentTag = normalizeClanTag(String(war.opponent?.tag ?? ""));
      return warClanTag === input.clanTag || warOpponentTag === input.clanTag;
    });
    if (active) return active;
  }

  return null;
}

/** Purpose: build final main reminder message output with line-safe overflow handling and hard cap at three messages. */
function buildReminderLinkedRosterMessages(input: {
  headerLines: string[];
  rosterEntries: ReminderRosterEntry[];
  includeRosterHeading: boolean;
  semantic: ReminderRosterSemantic;
}): ReminderDispatchMessage[] {
  const lines =
    input.rosterEntries.length > 0
      ? [
          ...input.headerLines,
          "",
          ...(input.includeRosterHeading
            ? ["Players With Attacks Remaining:"]
            : []),
          ...input.rosterEntries.map((entry) =>
            formatReminderRosterLine({
              entry,
              semantic: input.semantic,
            }),
          ),
        ]
      : input.headerLines;

  return splitReminderDispatchMessages({
    lines,
    maxMessages: MAX_REMINDER_MESSAGES,
  });
}

/** Purpose: build one follow-up reminder message per unlinked player with a single self-link button. */
function buildReminderUnlinkedFollowUpMessages(input: {
  rosterEntries: ReminderRosterEntry[];
  input: ReminderDispatchInput;
  semantic: ReminderRosterSemantic;
}): ReminderDispatchMessage[] {
  return input.rosterEntries.map((entry) => {
    const row = truncateDiscordContent(
      formatReminderRosterLine({
        entry,
        semantic: input.semantic,
      }),
      2000,
    );
    return {
      content: [row, "Is this you?"].join("\n"),
      components: buildReminderLinkButtonRows({
        guildId: input.input.guildId,
        reminderId: input.input.reminderId,
        playerTags: [entry.playerTag],
      }),
    };
  });
}

/** Purpose: split reminder render lines into Discord-safe messages without breaking line boundaries. */
function splitReminderDispatchMessages(input: {
  lines: string[];
  maxMessages: number;
}): ReminderDispatchMessage[] {
  const messages: ReminderDispatchMessage[] = [];
  let currentLines: string[] = [];

  const flushCurrent = (): void => {
    if (currentLines.length <= 0 || messages.length >= input.maxMessages) return;
    messages.push({
      content: currentLines.join("\n"),
      components: [],
    });
    currentLines = [];
  };

  for (const rawLine of input.lines) {
    if (messages.length >= input.maxMessages) break;

    const line = truncateDiscordContent(rawLine, 2000);
    const candidate =
      currentLines.length > 0 ? [...currentLines, line].join("\n") : line;

    if (candidate.length > 2000) {
      flushCurrent();
      if (messages.length >= input.maxMessages) break;
    }

    currentLines.push(line);
  }

  flushCurrent();
  return messages;
}

/** Purpose: build reminder self-link button rows grouped into Discord-safe rows of five buttons each. */
function buildReminderLinkButtonRows(input: {
  guildId: string;
  reminderId: string;
  playerTags: string[];
}): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let index = 0; index < input.playerTags.length; index += 5) {
    const group = input.playerTags.slice(index, index + 5);
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const playerTag of group) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(
            buildReminderLinkButtonCustomId({
              guildId: input.guildId,
              reminderId: input.reminderId,
              playerTag,
            }),
          )
          .setLabel("Link player")
          .setStyle(ButtonStyle.Primary),
      );
    }
    rows.push(row);
  }
  return rows;
}

/** Purpose: compare roster rows by lineup position first, then stable name/tag fallback ordering. */
function compareRosterByPositionThenName(a: ReminderRosterEntry, b: ReminderRosterEntry): number {
  const aHasPos = a.position !== null && a.position > 0;
  const bHasPos = b.position !== null && b.position > 0;
  if (aHasPos && bHasPos && a.position !== b.position) {
    return Number(a.position) - Number(b.position);
  }
  if (aHasPos !== bHasPos) return aHasPos ? -1 : 1;

  const byName = a.playerName.localeCompare(b.playerName, undefined, {
    sensitivity: "base",
  });
  if (byName !== 0) return byName;
  return a.playerTag.localeCompare(b.playerTag);
}

/** Purpose: keep linked users' multiple accounts adjacent while preserving first-seen group order and per-group line order. */
function keepSameUserAccountsAdjacent(roster: ReminderRosterEntry[]): ReminderRosterEntry[] {
  const groups = new Map<string, ReminderRosterEntry[]>();
  const groupOrder: string[] = [];
  for (const entry of roster) {
    const ownerKey = entry.discordUserId
      ? `discord:${entry.discordUserId}`
      : `player:${entry.playerTag}`;
    if (!groups.has(ownerKey)) {
      groups.set(ownerKey, []);
      groupOrder.push(ownerKey);
    }
    groups.get(ownerKey)!.push(entry);
  }
  return groupOrder.flatMap((ownerKey) => groups.get(ownerKey) ?? []);
}

/** Purpose: normalize one player display name into compact deterministic text with player-tag fallback. */
function sanitizeReminderPlayerName(input: unknown, fallbackTag: string): string {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : fallbackTag;
}

/** Purpose: convert unknown number-like values into bounded integers for deterministic attack and position math. */
function clampInt(input: unknown, min: number, max: number): number {
  const parsed = Number(input);
  if (!Number.isFinite(parsed)) return min;
  const truncated = Math.trunc(parsed);
  return Math.max(min, Math.min(max, truncated));
}

/** Purpose: convert unknown values to finite integers for nullable position fields. */
function toFiniteIntOrNull(input: unknown): number | null {
  const parsed = Number(input);
  if (!Number.isFinite(parsed)) return null;
  return Math.trunc(parsed);
}

/** Purpose: classify war-state text values into active/non-active buckets used by CWL roster resolution. */
function isActiveWarState(state: unknown): boolean {
  const normalized = String(state ?? "").toLowerCase();
  return normalized.includes("preparation") || normalized.includes("inwar");
}

/** Purpose: classify war-state values into attack-window-active battle-day states only. */
function isBattleWarState(state: unknown): boolean {
  const normalized = String(state ?? "").toLowerCase();
  return normalized.includes("inwar");
}

/** Purpose: map reminder types to the first-line heading label used in plain-text delivery. */
function getReminderHeadingLabel(type: ReminderType): string {
  if (type === ReminderType.WAR_CWL) return "War ends";
  if (type === ReminderType.RAIDS) return "Raid weekend ends";
  if (type === ReminderType.GAMES) return "Clan games end";
  return "Event ends";
}

/** Purpose: render one offset in human-readable compact `HhMm` format for plain-text reminder headers. */
function formatOffsetLabel(offsetSeconds: number): string {
  const totalMinutes = Math.max(0, Math.floor(offsetSeconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes}m`;
  if (minutes <= 0) return `${hours}h`;
  return `${hours}h${minutes}m`;
}

/** Purpose: expose reminder message builder for tests without exporting internal message splitting helpers. */
export const buildReminderDispatchMessagesForTest = buildReminderDispatchMessages;

/** Purpose: expose reminder content builder for tests without exporting internal message splitting helpers. */
export const buildReminderDispatchContentsForTest = async (
  input: Parameters<typeof buildReminderDispatchMessages>[0],
): Promise<string[]> => {
  const messages = await buildReminderDispatchMessages(input);
  return messages.map((message) => message.content);
};
