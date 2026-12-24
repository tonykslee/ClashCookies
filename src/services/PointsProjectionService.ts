import axios from "axios";
import { CoCService } from "./CoCService";
import { recordFetchEvent } from "../helper/fetchTelemetry";
import type { PointsApiFetchReason } from "./PointsFetchTypes";
import { prisma } from "../prisma";
import {
  PointsDirectFetchGateService,
  type PointsDirectFetchCaller,
} from "./PointsDirectFetchGateService";
import { FwaPointsBaselineService } from "./FwaPointsBaselineService";

const POINTS_BASE_URL = "https://points.fwafarm.com/clan?tag=";
const TIEBREAK_ORDER = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const POINTS_REQUEST_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://points.fwafarm.com/",
  Origin: "https://points.fwafarm.com",
};

type Snapshot = {
  tag: string;
  clanName: string | null;
  balance: number | null;
  activeFwa: boolean | null;
  notFound: boolean;
  effectiveSync: number | null;
  syncMode: "low" | "high" | null;
  winnerBoxSync: number | null;
  winnerBoxTags: string[];
  winnerBoxText: string | null;
  headerPrimaryName: string | null;
  headerPrimaryTag: string | null;
  headerPrimaryBalance: number | null;
  headerOpponentName: string | null;
  headerOpponentTag: string | null;
  headerOpponentBalance: number | null;
  snapshotSource: "direct" | "tracked_clan_fallback" | "persisted_fallback";
  fallbackCurrentForWar?: boolean;
  fallbackExtractedOpponentTag?: string | null;
  fetchedAtMs: number;
};

type CurrentWarContext = {
  guildId: string;
  clanTag: string;
  opponentTag: string | null;
  warId: string | null;
  warStartTime: Date;
};

type WarScopedSyncRow = {
  syncNum: number;
  clanPoints: number;
  opponentPoints: number;
  isFwa: boolean;
  opponentTag: string;
  syncFetchedAt: Date;
  lastSuccessfulPointsApiFetchAt: Date | null;
};

/** Purpose: normalize tag. */
function normalizeTag(input: string): string {
  return input.trim().toUpperCase().replace(/^#/, "");
}

/** Purpose: build points url. */
function buildPointsUrl(tag: string): string {
  const normalizedTag = normalizeTag(tag);
  const proxyBase = (process.env.POINTS_PROXY_URL ?? "").trim();
  if (!proxyBase) return `${POINTS_BASE_URL}${normalizedTag}`;
  const proxyUrl = new URL(proxyBase);
  proxyUrl.searchParams.set("tag", normalizedTag);
  return proxyUrl.toString();
}

/** Purpose: to plain text. */
function toPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Purpose: extract point balance. */
function extractPointBalance(html: string): number | null {
  const directMatch = html.match(/(?:Point Balance|Current Point Balance)\s*:\s*([+-]?\d+)/i);
  if (directMatch?.[1]) return Number(directMatch[1]);
  const plain = toPlainText(html);
  const textMatch = plain.match(/(?:Point Balance|Current Point Balance)\s*:\s*([+-]?\d+)/i);
  return textMatch?.[1] ? Number(textMatch[1]) : null;
}

/** Purpose: extract field. */
function extractField(text: string, label: string): string | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(
    `${escaped}\\s*:\\s*(.+?)(?=\\s+[A-Za-z][A-Za-z0-9\\s]{1,40}:|$)`,
    "i"
  );
  const match = text.match(regex);
  return match?.[1] ? match[1].trim().slice(0, 120) : null;
}

/** Purpose: parse Active FWA Yes/No from raw or normalized text. */
function extractActiveFwa(...texts: Array<string | null | undefined>): boolean | null {
  const raw = texts
    .map((text) =>
      text
        ? text.match(/Active FWA\s*:\s*(Yes|No)\b/i)?.[1] ??
          extractField(text, "Active FWA")?.match(/^(Yes|No)\b/i)?.[1] ??
          null
        : null
    )
    .find((value) => value);
  if (!raw) return null;
  if (/^yes$/i.test(raw)) return true;
  if (/^no$/i.test(raw)) return false;
  return null;
}

/** Purpose: extract winner box text. */
function extractWinnerBoxText(html: string): string | null {
  const match = html.match(
    /<p[^>]*class=["'][^"']*winner-box[^"']*["'][^>]*>([\s\S]*?)<\/p>/i
  );
  return match?.[1] ? toPlainText(match[1]) : null;
}

/** Purpose: extract top section text. */
function extractTopSectionText(html: string): string {
  const plain = toPlainText(html);
  const marker = plain.search(/Last Known War State\s*:/i);
  return marker < 0 ? plain : plain.slice(0, marker).trim();
}

/** Purpose: extract tags from text. */
function extractTagsFromText(text: string): string[] {
  const tags = new Set<string>();
  for (const m of text.matchAll(/#([0-9A-Z]{4,})/gi)) {
    if (m[1]) tags.add(normalizeTag(m[1]));
  }
  for (const m of text.matchAll(/\(\s*([0-9A-Z]{4,})\s*\)/gi)) {
    if (m[1]) tags.add(normalizeTag(m[1]));
  }
  return [...tags];
}

/** Purpose: extract sync number. */
function extractSyncNumber(text: string): number | null {
  const match = text.match(/sync\s*#\s*(\d+)/i);
  return match?.[1] ? Number(match[1]) : null;
}

/** Purpose: sanitize scraped clan labels before surfacing them in derived snapshots. */
function sanitizeClanName(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.length > 80) return null;
  if (/Clan Tag|Point Balance|Sync #|Winner|War State/i.test(trimmed)) return null;
  return trimmed;
}

/** Purpose: detect the tracked-clan winner-box text used for non-FWA fallback proof. */
function hasWinnerBoxNotMarkedFwaSignal(text: string | null | undefined): boolean {
  if (!text) return false;
  return /not marked as an fwa match/i.test(text);
}

type MatchupHeader = {
  syncNumber: number | null;
  primaryName: string | null;
  primaryTag: string | null;
  opponentName: string | null;
  opponentTag: string | null;
};

/** Purpose: parse matchup header row from points top-section text. */
function extractMatchupHeader(topText: string): MatchupHeader {
  const regex =
    /Sync\s*#\s*(\d+)\s+(.+?)\s*\(\s*([0-9A-Z]{4,})\s*\)\s+vs\.\s+(.+?)\s*\(\s*([0-9A-Z]{4,})\s*\)/i;
  const match = topText.match(regex);
  if (!match) {
    return {
      syncNumber: extractSyncNumber(topText),
      primaryName: null,
      primaryTag: null,
      opponentName: null,
      opponentTag: null,
    };
  }
  return {
    syncNumber: Number(match[1]),
    primaryName: sanitizeClanName(match[2]) ?? null,
    primaryTag: normalizeTag(match[3]),
    opponentName: sanitizeClanName(match[4]) ?? null,
    opponentTag: normalizeTag(match[5]),
  };
}

/** Purpose: parse matchup header balances from points summary text. */
function extractMatchupBalances(text: string): {
  primaryBalance: number | null;
  opponentBalance: number | null;
} {
  const match = text.match(/\(\s*([+-]?\d+)\s*([<>=])\s*([+-]?\d+)(?:,|\))/i);
  if (!match?.[1] || !match?.[3]) {
    return { primaryBalance: null, opponentBalance: null };
  }
  const primary = Number(match[1]);
  const opponent = Number(match[3]);
  return {
    primaryBalance: Number.isFinite(primary) ? primary : null,
    opponentBalance: Number.isFinite(opponent) ? opponent : null,
  };
}

/** Purpose: derive opponent points from a tracked-clan snapshot when the opponent page is missing. */
function deriveOpponentBalanceFromTrackedSnapshot(params: {
  trackedSnapshot: Snapshot;
  trackedClanTag: string;
  requestedOpponentTag: string;
}): number | null {
  const trackedClanTag = normalizeTag(params.trackedClanTag);
  const requestedOpponentTag = normalizeTag(params.requestedOpponentTag);
  if (
    params.trackedSnapshot.headerPrimaryTag === trackedClanTag &&
    params.trackedSnapshot.headerOpponentTag === requestedOpponentTag
  ) {
    return params.trackedSnapshot.headerOpponentBalance;
  }
  if (
    params.trackedSnapshot.headerPrimaryTag === requestedOpponentTag &&
    params.trackedSnapshot.headerOpponentTag === trackedClanTag
  ) {
    return params.trackedSnapshot.headerPrimaryBalance;
  }
  return null;
}

/** Purpose: build tracked-clan fallback snapshot when the tracked page proves the same active opponent. */
function buildTrackedClanFallbackSnapshot(params: {
  requestedOpponentTag: string;
  trackedClanTag: string;
  trackedSnapshot: Snapshot | null;
}): Snapshot | null {
  const requestedOpponentTag = normalizeTag(params.requestedOpponentTag);
  const trackedClanTag = normalizeTag(params.trackedClanTag);
  const trackedSnapshot = params.trackedSnapshot;
  if (!requestedOpponentTag || !trackedClanTag || !trackedSnapshot) return null;

  const normalizedWinnerBoxText = hasWinnerBoxNotMarkedFwaSignal(trackedSnapshot.winnerBoxText)
    ? "Not marked as an FWA match."
    : trackedSnapshot.winnerBoxText ?? null;
  const headerPrimaryTag = normalizeTag(String(trackedSnapshot.headerPrimaryTag ?? ""));
  const headerOpponentTag = normalizeTag(String(trackedSnapshot.headerOpponentTag ?? ""));
  let extractedOpponentTag: string | null = null;
  let extractedOpponentName: string | null = null;

  if (headerPrimaryTag && headerPrimaryTag === trackedClanTag && headerOpponentTag) {
    extractedOpponentTag = headerOpponentTag;
    extractedOpponentName = sanitizeClanName(trackedSnapshot.headerOpponentName ?? null);
  } else if (headerOpponentTag && headerOpponentTag === trackedClanTag && headerPrimaryTag) {
    extractedOpponentTag = headerPrimaryTag;
    extractedOpponentName = sanitizeClanName(trackedSnapshot.headerPrimaryName ?? null);
  }

  if (!extractedOpponentTag) {
    const nonTrackedTag =
      trackedSnapshot.winnerBoxTags.find((tag) => normalizeTag(tag) !== trackedClanTag) ?? null;
    extractedOpponentTag = nonTrackedTag ? normalizeTag(nonTrackedTag) : null;
  }
  if (extractedOpponentTag !== requestedOpponentTag) return null;

  const opponentBalance = deriveOpponentBalanceFromTrackedSnapshot({
    trackedSnapshot,
    trackedClanTag,
    requestedOpponentTag,
  });
  if (opponentBalance === null || !Number.isFinite(opponentBalance)) return null;

  return {
    ...trackedSnapshot,
    tag: requestedOpponentTag,
    clanName: extractedOpponentName ?? trackedSnapshot.clanName ?? null,
    balance: Math.trunc(opponentBalance),
    activeFwa: null,
    notFound: false,
    winnerBoxText: normalizedWinnerBoxText,
    winnerBoxTags: Array.from(
      new Set([
        ...trackedSnapshot.winnerBoxTags.map((value) => normalizeTag(value)).filter(Boolean),
        trackedClanTag,
        requestedOpponentTag,
      ])
    ),
    headerPrimaryName: trackedSnapshot.headerPrimaryName,
    headerPrimaryTag: trackedSnapshot.headerPrimaryTag,
    headerPrimaryBalance: trackedSnapshot.headerPrimaryBalance,
    headerOpponentName: trackedSnapshot.headerOpponentName,
    headerOpponentTag: trackedSnapshot.headerOpponentTag,
    headerOpponentBalance: trackedSnapshot.headerOpponentBalance,
    snapshotSource: "tracked_clan_fallback",
    fallbackCurrentForWar: true,
    fallbackExtractedOpponentTag: extractedOpponentTag,
  };
}

/** Purpose: get sync mode. */
function getSyncMode(syncNumber: number | null): "low" | "high" | null {
  if (syncNumber === null) return null;
  return syncNumber % 2 === 0 ? "high" : "low";
}

/** Purpose: rank char. */
function rankChar(ch: string): number {
  const idx = TIEBREAK_ORDER.indexOf(ch);
  return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
}

/** Purpose: compare tags for tiebreak. */
function compareTagsForTiebreak(primaryTag: string, opponentTag: string): number {
  const a = normalizeTag(primaryTag);
  const b = normalizeTag(opponentTag);
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    const ra = rankChar(a[i] ?? "");
    const rb = rankChar(b[i] ?? "");
    if (ra === rb) continue;
    return ra - rb;
  }
  return 0;
}

/** Purpose: format points. */
function formatPoints(value: number | null): string {
  if (value === null || Number.isNaN(value)) return "N/A";
  return Intl.NumberFormat("en-US").format(value);
}

/** Purpose: normalize optional integers for persisted snapshot materialization. */
function toOptionalInt(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? Math.trunc(value) : null;
}

export class PointsProjectionService {
  /** Purpose: initialize service dependencies. */
  constructor(
    private readonly cocService: CoCService,
    private readonly directFetchGate = new PointsDirectFetchGateService(),
    private readonly baselines = new FwaPointsBaselineService()
  ) {}

  /** Purpose: fetch snapshot. */
  async fetchSnapshot(
    tag: string,
    options?: {
      reason?: PointsApiFetchReason;
      caller?: PointsDirectFetchCaller;
      manualForceBypass?: boolean;
      fallbackTrackedClanTag?: string | null;
    }
  ): Promise<Snapshot> {
    const normalizedTag = normalizeTag(tag);
    const reason = options?.reason ?? "war_event_projection";
    const caller = options?.caller ?? "poller";
    const manualForceBypass = options?.manualForceBypass ?? false;

    if (!manualForceBypass) {
      const warScopedPersisted = await this.getWarScopedPersistedSnapshot(normalizedTag);
      if (warScopedPersisted) {
        recordFetchEvent({
          namespace: "points",
          operation: "projection_fetch",
          source: "cache_hit",
          detail: `tag=${normalizedTag} reason=${reason} caller=${caller} reuse=war_scoped_persisted`,
        });
        console.info(
          `[points-fetch] source=persisted tag=${normalizedTag} reason=${reason} reuse=war_scoped_persisted`
        );
        return warScopedPersisted;
      }
    }

    const gateDecision = await this.directFetchGate.evaluateFetchAccess({
      clanTag: normalizedTag,
      fetchReason: reason,
      caller,
      manualForceBypass,
    });
    if (!gateDecision.allowed) {
      recordFetchEvent({
        namespace: "points",
        operation: "projection_fetch",
        source: "fallback_cache",
        detail: `tag=${normalizedTag} blocked=1 code=${gateDecision.decisionCode} reason=${reason} caller=${caller}`,
        status: "failure",
        errorCategory: "validation",
        errorCode: gateDecision.decisionCode,
      });
      const persistedFallback = await this.buildPersistedFallbackSnapshot(normalizedTag);
      if (persistedFallback) {
        console.info(
          `[points-lock] fallback_used clan=#${normalizedTag} reason=${reason} caller=${caller} fallback=persisted_sync code=${gateDecision.decisionCode}`
        );
        return persistedFallback;
      }
      console.info(
        `[points-lock] fallback_miss clan=#${normalizedTag} reason=${reason} caller=${caller} code=${gateDecision.decisionCode}`
      );
      return {
        tag: normalizedTag,
        clanName: null,
        balance: null,
        activeFwa: null,
        notFound: false,
        effectiveSync: null,
        syncMode: null,
        winnerBoxSync: null,
        winnerBoxTags: [],
        winnerBoxText: null,
        headerPrimaryName: null,
        headerPrimaryTag: null,
        headerPrimaryBalance: null,
        headerOpponentName: null,
        headerOpponentTag: null,
        headerOpponentBalance: null,
        snapshotSource: "persisted_fallback",
        fetchedAtMs: Date.now(),
      };
    }

    const url = buildPointsUrl(normalizedTag);
    const response = await axios.get<string>(url, {
      timeout: 15000,
      responseType: "text",
      headers: POINTS_REQUEST_HEADERS,
      validateStatus: () => true,
    });
    recordFetchEvent({
      namespace: "points",
      operation: "projection_fetch",
      source: "web",
      detail: `tag=${normalizedTag} status=${response.status} reason=${reason}`,
    });
    console.info(`[points-fetch] source=web tag=${normalizedTag} reason=${reason} status=${response.status}`);
    const fetchedAtMs = Date.now();
    if (response.status >= 400) {
      return {
        tag: normalizedTag,
        clanName: sanitizeClanName(await this.cocService.getClanName(normalizedTag).catch(() => null)),
        balance: null,
        activeFwa: null,
        notFound: false,
        effectiveSync: null,
        syncMode: null,
        winnerBoxSync: null,
        winnerBoxTags: [],
        winnerBoxText: null,
        headerPrimaryName: null,
        headerPrimaryTag: null,
        headerPrimaryBalance: null,
        headerOpponentName: null,
        headerOpponentTag: null,
        headerOpponentBalance: null,
        snapshotSource: "direct",
        fetchedAtMs,
      };
    }

    const html = String(response.data ?? "");
    const topSection = extractTopSectionText(html);
    const plain = toPlainText(html);
    const winnerBoxText = extractWinnerBoxText(html);
    const matchupHeader = extractMatchupHeader(topSection);
    const matchupBalances = extractMatchupBalances(topSection || winnerBoxText || "");
    const activeFwa = extractActiveFwa(topSection, plain);
    const notFound = /not found|unknown clan|no clan/i.test(topSection || plain);
    const winnerBoxTags = extractTagsFromText(topSection || winnerBoxText || "");
    const winnerBoxSync =
      matchupHeader.syncNumber ?? extractSyncNumber(topSection || winnerBoxText || "");
    const winnerBoxHasTag = winnerBoxTags.includes(normalizedTag);
    const effectiveSync =
      winnerBoxSync === null ? null : winnerBoxHasTag ? winnerBoxSync : winnerBoxSync + 1;
    const balance = extractPointBalance(html);
    await this.baselines.recordFromPointsPage({
      clanTag: normalizedTag,
      balance,
      header: matchupHeader,
      observedAtMs: fetchedAtMs,
    });
    await this.directFetchGate
      .recordObservedPointValue({
        clanTag: normalizedTag,
        observedPoints: balance,
        nowMs: fetchedAtMs,
      })
      .catch(() => undefined);

    let snapshot: Snapshot = {
      tag: normalizedTag,
      clanName:
        sanitizeClanName(
          (matchupHeader.primaryTag === normalizedTag
            ? matchupHeader.primaryName
            : matchupHeader.opponentTag === normalizedTag
              ? matchupHeader.opponentName
              : null) ??
            extractField(topSection, "Clan Name") ??
            extractField(plain, "Clan Name") ??
            (await this.cocService.getClanName(normalizedTag).catch(() => null))
        ) ?? null,
      balance,
      activeFwa,
      notFound,
      effectiveSync,
      syncMode: getSyncMode(effectiveSync),
      winnerBoxSync,
      winnerBoxTags,
      winnerBoxText,
      headerPrimaryName: matchupHeader.primaryName,
      headerPrimaryTag: matchupHeader.primaryTag,
      headerPrimaryBalance: matchupBalances.primaryBalance,
      headerOpponentName: matchupHeader.opponentName,
      headerOpponentTag: matchupHeader.opponentTag,
      headerOpponentBalance: matchupBalances.opponentBalance,
      snapshotSource: "direct",
      fetchedAtMs,
    };
    const fallbackTrackedClanTag = normalizeTag(String(options?.fallbackTrackedClanTag ?? ""));
    if (snapshot.notFound && fallbackTrackedClanTag && fallbackTrackedClanTag !== normalizedTag) {
      const trackedSnapshot = await this.fetchSnapshot(fallbackTrackedClanTag, {
        reason,
        caller,
        manualForceBypass,
      }).catch(() => null);
      const fallback = buildTrackedClanFallbackSnapshot({
        requestedOpponentTag: normalizedTag,
        trackedClanTag: fallbackTrackedClanTag,
        trackedSnapshot,
      });
      console.info(
        `[points-fetch] source=fallback requested=#${normalizedTag} tracked=#${fallbackTrackedClanTag} current=${fallback ? "1" : "0"}`
      );
      if (fallback) {
        snapshot = fallback;
      }
    }
    return snapshot;
  }

  /** Purpose: reuse war-scoped persisted sync data before web fetches during active wars. */
  private async getWarScopedPersistedSnapshot(tag: string): Promise<Snapshot | null> {
    const normalizedTag = normalizeTag(tag);

    const directContext = await this.findCurrentWarContextByClanTag(normalizedTag);
    if (directContext) {
      const row = await this.findWarScopedSyncRow(directContext);
      if (row) {
        return this.buildSnapshotFromWarScopedSyncRow({
          requestedTag: normalizedTag,
          context: directContext,
          row,
          perspective: "primary",
        });
      }
    }

    const inverseContext = await this.findCurrentWarContextByOpponentTag(normalizedTag);
    if (inverseContext) {
      const row = await this.findWarScopedSyncRow(inverseContext);
      if (row) {
        return this.buildSnapshotFromWarScopedSyncRow({
          requestedTag: normalizedTag,
          context: inverseContext,
          row,
          perspective: "opponent",
        });
      }
    }

    return null;
  }

  /** Purpose: resolve current-war context for a tracked clan tag. */
  private async findCurrentWarContextByClanTag(tag: string): Promise<CurrentWarContext | null> {
    const row = await prisma.currentWar.findFirst({
      where: {
        clanTag: `#${normalizeTag(tag)}`,
        startTime: { not: null },
        state: { in: ["preparation", "inWar"] },
      },
      orderBy: { updatedAt: "desc" },
      select: {
        guildId: true,
        clanTag: true,
        opponentTag: true,
        warId: true,
        startTime: true,
      },
    });
    if (!row?.startTime) return null;
    const normalizedOpponentTag = normalizeTag(row.opponentTag ?? "");
    return {
      guildId: row.guildId,
      clanTag: normalizeTag(row.clanTag),
      opponentTag: normalizedOpponentTag || null,
      warId: row.warId !== null && row.warId !== undefined ? String(Math.trunc(row.warId)) : null,
      warStartTime: row.startTime,
    };
  }

  /** Purpose: resolve current-war context by matching a tag as the active opponent. */
  private async findCurrentWarContextByOpponentTag(tag: string): Promise<CurrentWarContext | null> {
    const row = await prisma.currentWar.findFirst({
      where: {
        opponentTag: `#${normalizeTag(tag)}`,
        startTime: { not: null },
        state: { in: ["preparation", "inWar"] },
      },
      orderBy: { updatedAt: "desc" },
      select: {
        guildId: true,
        clanTag: true,
        opponentTag: true,
        warId: true,
        startTime: true,
      },
    });
    if (!row?.startTime) return null;
    const normalizedOpponentTag = normalizeTag(row.opponentTag ?? "");
    return {
      guildId: row.guildId,
      clanTag: normalizeTag(row.clanTag),
      opponentTag: normalizedOpponentTag || null,
      warId: row.warId !== null && row.warId !== undefined ? String(Math.trunc(row.warId)) : null,
      warStartTime: row.startTime,
    };
  }

  /** Purpose: load war-scoped sync row used to materialize persisted snapshots. */
  private async findWarScopedSyncRow(context: CurrentWarContext): Promise<WarScopedSyncRow | null> {
    const warIdentity = [
      ...(context.warId ? [{ warId: context.warId }] : []),
      { warStartTime: context.warStartTime },
    ];
    const row = await prisma.clanPointsSync.findFirst({
      where: {
        guildId: context.guildId,
        clanTag: `#${context.clanTag}`,
        needsValidation: false,
        OR: warIdentity,
      },
      select: {
        syncNum: true,
        clanPoints: true,
        opponentPoints: true,
        isFwa: true,
        opponentTag: true,
        syncFetchedAt: true,
        lastSuccessfulPointsApiFetchAt: true,
      },
      orderBy: [
        { syncFetchedAt: "desc" },
        { lastSuccessfulPointsApiFetchAt: "desc" },
        { updatedAt: "desc" },
      ],
    });
    if (!row) return null;
    if (
      !Number.isFinite(row.syncNum) ||
      !Number.isFinite(row.clanPoints) ||
      !Number.isFinite(row.opponentPoints)
    ) {
      return null;
    }
    return {
      syncNum: Math.trunc(row.syncNum),
      clanPoints: Math.trunc(row.clanPoints),
      opponentPoints: Math.trunc(row.opponentPoints),
      isFwa: Boolean(row.isFwa),
      opponentTag: normalizeTag(row.opponentTag),
      syncFetchedAt: row.syncFetchedAt,
      lastSuccessfulPointsApiFetchAt: row.lastSuccessfulPointsApiFetchAt ?? null,
    };
  }

  /** Purpose: convert a war-scoped sync row into a projection snapshot shape. */
  private buildSnapshotFromWarScopedSyncRow(input: {
    requestedTag: string;
    context: CurrentWarContext;
    row: WarScopedSyncRow;
    perspective: "primary" | "opponent";
  }): Snapshot {
    const fetchedAtMs =
      toOptionalInt(input.row.lastSuccessfulPointsApiFetchAt?.getTime()) ??
      toOptionalInt(input.row.syncFetchedAt.getTime()) ??
      Date.now();
    const winnerTags = [input.context.clanTag];
    if (input.context.opponentTag) winnerTags.push(input.context.opponentTag);

    const balance =
      input.perspective === "primary"
        ? toOptionalInt(input.row.clanPoints)
        : toOptionalInt(input.row.opponentPoints);
    return {
      tag: normalizeTag(input.requestedTag),
      clanName: null,
      balance,
      activeFwa: input.row.isFwa,
      notFound: false,
      effectiveSync: toOptionalInt(input.row.syncNum),
      syncMode: getSyncMode(toOptionalInt(input.row.syncNum)),
      winnerBoxSync: toOptionalInt(input.row.syncNum),
      winnerBoxTags: winnerTags,
      winnerBoxText: null,
      headerPrimaryName: null,
      headerPrimaryTag: input.context.clanTag,
      headerPrimaryBalance:
        input.perspective === "primary"
          ? toOptionalInt(input.row.clanPoints)
          : toOptionalInt(input.row.opponentPoints),
      headerOpponentName: null,
      headerOpponentTag: input.context.opponentTag,
      headerOpponentBalance:
        input.perspective === "primary"
          ? toOptionalInt(input.row.opponentPoints)
          : toOptionalInt(input.row.clanPoints),
      snapshotSource: "persisted_fallback",
      fetchedAtMs: fetchedAtMs ?? Date.now(),
    };
  }

  /** Purpose: return latest persisted sync values as fallback when direct fetch is lock-blocked. */
  private async buildPersistedFallbackSnapshot(tag: string): Promise<Snapshot | null> {
    const normalizedTag = normalizeTag(tag);
    const hasActiveWarContext = Boolean(
      (await this.findCurrentWarContextByClanTag(normalizedTag)) ||
        (await this.findCurrentWarContextByOpponentTag(normalizedTag))
    );
    if (hasActiveWarContext) {
      return null;
    }

    const row = await prisma.clanPointsSync.findFirst({
      where: { clanTag: `#${normalizedTag}`, needsValidation: false },
      select: {
        syncNum: true,
        clanPoints: true,
        opponentTag: true,
        lastSuccessfulPointsApiFetchAt: true,
        syncFetchedAt: true,
      },
      orderBy: [{ warStartTime: "desc" }, { syncFetchedAt: "desc" }, { updatedAt: "desc" }],
    });
    if (!row) return null;
    const fetchedAtMs =
      row.lastSuccessfulPointsApiFetchAt?.getTime() ?? row.syncFetchedAt.getTime() ?? Date.now();
    const opponentTag = normalizeTag(row.opponentTag);
    return {
      tag: normalizedTag,
      clanName: null,
      balance: Number.isFinite(row.clanPoints) ? Math.trunc(row.clanPoints) : null,
      activeFwa: null,
      notFound: false,
      effectiveSync: Number.isFinite(row.syncNum) ? Math.trunc(row.syncNum) : null,
      syncMode: getSyncMode(Number.isFinite(row.syncNum) ? Math.trunc(row.syncNum) : null),
      winnerBoxSync: Number.isFinite(row.syncNum) ? Math.trunc(row.syncNum) : null,
      winnerBoxTags: opponentTag ? [opponentTag, normalizedTag] : [normalizedTag],
      winnerBoxText: null,
      headerPrimaryName: null,
      headerPrimaryTag: normalizedTag,
      headerPrimaryBalance: Number.isFinite(row.clanPoints) ? Math.trunc(row.clanPoints) : null,
      headerOpponentName: null,
      headerOpponentTag: opponentTag || null,
      headerOpponentBalance: null,
      snapshotSource: "persisted_fallback",
      fetchedAtMs: Number.isFinite(fetchedAtMs) ? Math.trunc(fetchedAtMs) : Date.now(),
    };
  }

  /** Purpose: build projection. */
  buildProjection(primary: Snapshot, opponent: Snapshot): string {
    const primaryName = primary.clanName ?? primary.tag;
    const x = primary.balance ?? 0;
    const y = opponent.balance ?? 0;

    if (primary.balance === null || opponent.balance === null) {
      return "Projection unavailable (points fetch failed).";
    }
    if (x > y) return `${primaryName} should win by points (${x} > ${y})`;
    if (y > x) return `${primaryName} should lose by points (${y} > ${x})`;

    const mode = primary.syncMode ?? opponent.syncMode;
    if (!mode) return `Points tied (${x} = ${y}); sync not found for tiebreak.`;
    const cmp = compareTagsForTiebreak(primary.tag, opponent.tag);
    if (cmp === 0) return `Points tied (${x} = ${y}); tags identical for tiebreak ordering.`;
    const primaryWins = mode === "low" ? cmp < 0 : cmp > 0;
    return primaryWins
      ? `${primaryName} should win by tiebreak (${x} = ${y}, ${mode} sync)`
      : `${primaryName} should lose by tiebreak (${x} = ${y}, ${mode} sync)`;
  }

  /** Purpose: format balance line. */
  formatBalanceLine(primary: Snapshot, opponent: Snapshot): string {
    return `${primary.clanName ?? primary.tag}: ${formatPoints(primary.balance)} | ${
      opponent.clanName ?? opponent.tag
    }: ${formatPoints(opponent.balance)}`;
  }
}

