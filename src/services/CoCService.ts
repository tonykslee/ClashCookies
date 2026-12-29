import axios, { AxiosError } from "axios";
import {
  ClanWarLogEntry,
  ClanWar,
  ClanWarLeagueGroup,
  ClansApi,
  Configuration,
  Player,
  PlayersApi,
  type VerifyTokenResponse,
} from "../generated/coc-api";
import { recordFetchEvent } from "../helper/fetchTelemetry";
import { toFailureTelemetry } from "./telemetry/ingest";
import { cocRequestQueueService } from "./CoCRequestQueueService";
import { getCoCQueueContext } from "./CoCQueueContext";
import { toSafeCoCError } from "./CoCProviderError";
import { getTelemetryContext } from "./telemetry/context";

const DEFAULT_COC_API_REQUEST_TIMEOUT_MS = 15_000;
/** A person is waiting, and every queued read waits behind a stalled one. */
const INTERACTIVE_COC_API_REQUEST_TIMEOUT_MS = 5_000;

export type ClanWarLogResult =
  | { status: "available"; entries: ClanWarLogEntry[] }
  | { status: "unavailable"; statusCode: number | null };

function resolveCoCApiRequestTimeoutMs(): number {
  const configured = Math.trunc(Number(process.env.COC_API_REQUEST_TIMEOUT_MS));
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_COC_API_REQUEST_TIMEOUT_MS;
}

function wrapCoCStatusError(err: unknown, status: number): Error & {
  status: number;
  response?: AxiosError["response"];
  code?: string | number;
  cause?: unknown;
} {
  const wrapped = new Error(`CoC API error ${status}`) as Error & {
    status: number;
    response?: AxiosError["response"];
    code?: string | number;
    cause?: unknown;
  };
  wrapped.status = status;
  wrapped.response = (err as AxiosError).response;
  wrapped.code = (err as AxiosError).code;
  wrapped.cause = err;
  return wrapped;
}

export class CoCService {
  private clansApi: ClansApi;
  private playersApi: PlayersApi;
  private readonly cocApiToken: string;
  private readonly cocApiBaseUrl: string;
  private readonly cocApiRequestTimeoutMs: number;
  private readonly queue = cocRequestQueueService;

  /** Purpose: initialize service dependencies. */
  constructor() {
    const token = process.env.COC_API_TOKEN?.trim();
    if (!token) throw new Error("COC_API_TOKEN missing");
    this.cocApiToken = token;
    this.cocApiBaseUrl =
      (process.env.COC_API_BASE_URL ?? "https://api.clashofclans.com/v1").replace(
        /\/+$/,
        "",
      );
    this.cocApiRequestTimeoutMs = resolveCoCApiRequestTimeoutMs();

    const config = new Configuration({
      apiKey: `Bearer ${token}`,
      basePath: this.cocApiBaseUrl,
      baseOptions: {
        timeout: this.cocApiRequestTimeoutMs,
      },
    });

    this.clansApi = new ClansApi(config);
    this.playersApi = new PlayersApi(config);
  }

  /** Purpose: run one outbound CoC API call through shared queue pacing. */
  private async runQueuedRequest<T>(input: {
    operation: string;
    detail: string;
    /** Values besides the API key that no error may carry. */
    secrets?: string[];
    run: (signal: AbortSignal) => Promise<T>;
  }): Promise<T> {
    const queueContext = getCoCQueueContext();
    if (!queueContext) {
      throw new Error(`COC_QUEUE_CONTEXT_MISSING:${input.operation}`);
    }
    return this.queue.enqueue({
      operation: input.operation,
      detail: input.detail,
      priority: queueContext.priority,
      source: queueContext.source,
      scheduledAtMs: queueContext.scheduledAtMs,
      nextScheduledAtMs: queueContext.nextScheduledAtMs,
      freshnessDeadlineMs: queueContext.freshnessDeadlineMs,
      requestTimeoutMs:
        queueContext.priority === "interactive"
          ? Math.min(INTERACTIVE_COC_API_REQUEST_TIMEOUT_MS, this.cocApiRequestTimeoutMs)
          : this.cocApiRequestTimeoutMs,
      telemetryContext: getTelemetryContext(),
      run: async (signal) => {
        try {
          return await input.run(signal);
        } catch (err) {
          throw toSafeCoCError(err, {
            operation: input.operation,
            secrets: [this.cocApiToken, ...(input.secrets ?? [])],
          });
        }
      },
    });
  }

  /** Purpose: get current clan-capital raid seasons for one clan tag (newest first). */
  async getClanCapitalRaidSeasons(
    tag: string,
    limit = 1,
  ): Promise<ClanCapitalRaidSeason[]> {
    const clanTag = tag.startsWith("#") ? tag : `#${tag}`;
    const startedAtMs = Date.now();
    try {
      const response = await this.runQueuedRequest({
        operation: "getClanCapitalRaidSeasons",
        detail: `tag=${clanTag}`,
        run: (signal) =>
          axios.get(
            `${this.cocApiBaseUrl}/clans/${encodeURIComponent(clanTag)}/capitalraidseasons`,
            {
              headers: {
                Authorization: `Bearer ${this.cocApiToken}`,
              },
              signal,
              timeout: this.cocApiRequestTimeoutMs,
              params: {
                limit: Math.max(1, Math.trunc(Number(limit) || 1)),
              },
            },
          ),
      });
      const data = response?.data as { items?: ClanCapitalRaidSeason[] } | undefined;
      if (!Array.isArray(data?.items)) {
        const invalidResponse = new Error("CoC API returned an invalid raid-season response") as Error & {
          code: string;
        };
        invalidResponse.code = "COC_INVALID_RESPONSE";
        throw invalidResponse;
      }
      const seasons = data.items;
      recordFetchEvent({
        namespace: "coc",
        operation: "getClanCapitalRaidSeasons",
        source: "api",
        detail: `tag=${clanTag} limit=${limit}`,
        durationMs: Date.now() - startedAtMs,
        status: "success",
      });
      return seasons;
    } catch (err) {
      const status = (err as AxiosError)?.response?.status;
      const failure = toFailureTelemetry(err);
      if (status === 404) {
        recordFetchEvent({
          namespace: "coc",
          operation: "getClanCapitalRaidSeasons",
          source: "api",
          detail: `tag=${clanTag} status=404`,
          durationMs: Date.now() - startedAtMs,
          status: "failure",
          errorCategory: "validation",
          errorCode: "HTTP_404",
        });
        return [];
      }
      recordFetchEvent({
        namespace: "coc",
        operation: "getClanCapitalRaidSeasons",
        source: "api",
        detail: `tag=${clanTag} status=${status ?? "unknown"} result=error`,
        durationMs: Date.now() - startedAtMs,
        status: "failure",
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        timeout: failure.timeout,
      });
      if (status) throw wrapCoCStatusError(err, status);
      throw err;
    }
  }

  /** Purpose: get clan. */
  async getClan(tag: string): Promise<any> {
    const clanTag = tag.startsWith("#") ? tag : `#${tag}`;
    const startedAtMs = Date.now();
    try {
      const { data } = await this.runQueuedRequest({
        operation: "getClan",
        detail: `tag=${clanTag}`,
        run: (signal) => this.clansApi.getClan(clanTag, { signal }),
      });
      recordFetchEvent({
        namespace: "coc",
        operation: "getClan",
        source: "api",
        detail: `tag=${clanTag}`,
        durationMs: Date.now() - startedAtMs,
        status: "success",
      });

      // Preserve existing call sites that expect `clan.members`.
      const declaredMemberCountPresent = Object.prototype.hasOwnProperty.call(data, "members");
      const declaredMemberCountValid =
        !declaredMemberCountPresent ||
        (typeof data.members === "number" && Number.isInteger(data.members) && data.members >= 0);
      return {
        ...data,
        tag: data.tag ?? "",
        name: data.name ?? "Unknown Clan",
        memberListPresent: Array.isArray(data.memberList),
        declaredMemberCountPresent,
        declaredMemberCountValid,
        declaredMemberCount: declaredMemberCountValid && declaredMemberCountPresent
          ? data.members
          : null,
        members: data.memberList ?? [],
      };
    } catch (err) {
      const failure = toFailureTelemetry(err);
      recordFetchEvent({
        namespace: "coc",
        operation: "getClan",
        source: "api",
        detail: `tag=${clanTag} result=error`,
        durationMs: Date.now() - startedAtMs,
        status: "failure",
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        timeout: failure.timeout,
      });
      throw err;
    }
  }

  /** Purpose: get clan name. */
  async getClanName(tag: string): Promise<string> {
    const clan = await this.getClan(tag);
    return clan.name ?? "Unknown Clan";
  }

  /** Purpose: get current war. */
  async getCurrentWar(tag: string): Promise<ClanWar | null> {
    const clanTag = tag.startsWith("#") ? tag : `#${tag}`;
    const startedAtMs = Date.now();
    try {
      const { data } = await this.runQueuedRequest({
        operation: "getCurrentWar",
        detail: `tag=${clanTag}`,
        run: (signal) => this.clansApi.getCurrentWar(clanTag, { signal }),
      });
      recordFetchEvent({
        namespace: "coc",
        operation: "getCurrentWar",
        source: "api",
        detail: `tag=${clanTag}`,
        durationMs: Date.now() - startedAtMs,
        status: "success",
      });
      return data;
    } catch (err) {
      const status = (err as AxiosError)?.response?.status;
      const failure = toFailureTelemetry(err);
      if (status === 404) {
        recordFetchEvent({
          namespace: "coc",
          operation: "getCurrentWar",
          source: "api",
          detail: `tag=${clanTag} status=404`,
          durationMs: Date.now() - startedAtMs,
          status: "failure",
          errorCategory: "validation",
          errorCode: "HTTP_404",
        });
        return null;
      }
      recordFetchEvent({
        namespace: "coc",
        operation: "getCurrentWar",
        source: "api",
        detail: `tag=${clanTag} status=${status ?? "unknown"} result=error`,
        durationMs: Date.now() - startedAtMs,
        status: "failure",
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        timeout: failure.timeout,
      });
      if (status) {
        const wrapped = new Error(`CoC API error ${status}`) as Error & {
          status?: number;
          response?: AxiosError["response"];
          code?: string | number;
          cause?: unknown;
        };
        wrapped.status = status;
        wrapped.response = (err as AxiosError).response;
        wrapped.code = (err as AxiosError).code;
        wrapped.cause = err;
        throw wrapped;
      }
      throw err;
    }
  }

  /** Preserve the list-only contract for callers that do not consume fetch evidence. */
  async getClanWarLog(tag: string, limit = 10): Promise<ClanWarLogEntry[]> {
    const result = await this.getClanWarLogResult(tag, limit);
    return result.status === "available" ? result.entries : [];
  }

  /** Keep a failed or malformed request distinct from a successfully read empty log. */
  async getClanWarLogResult(tag: string, limit = 10): Promise<ClanWarLogResult> {
    const clanTag = tag.startsWith("#") ? tag : `#${tag}`;
    const startedAtMs = Date.now();
    try {
      const { data } = await this.runQueuedRequest({
        operation: "getClanWarLog",
        detail: `tag=${clanTag} limit=${limit}`,
        run: (signal) => this.clansApi.getClanWarLog(clanTag, limit, undefined, undefined, { signal }),
      });
      if (!Array.isArray(data?.items)) {
        throw Object.assign(new Error("CoC API returned an invalid war log"), {
          code: "COC_INVALID_RESPONSE",
        });
      }
      recordFetchEvent({
        namespace: "coc",
        operation: "getClanWarLog",
        source: "api",
        detail: `tag=${clanTag} limit=${limit}`,
        durationMs: Date.now() - startedAtMs,
        status: "success",
      });
      return { status: "available", entries: data.items };
    } catch (err) {
      const status = (err as AxiosError)?.response?.status;
      const failure = toFailureTelemetry(err);
      recordFetchEvent({
        namespace: "coc",
        operation: "getClanWarLog",
        source: "api",
        detail: `tag=${clanTag} status=${status ?? "unknown"} result=error`,
        durationMs: Date.now() - startedAtMs,
        status: "failure",
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        timeout: failure.timeout,
      });
      return { status: "unavailable", statusCode: status ?? null };
    }
  }

  /** Purpose: get clan war league group for a clan. */
  async getClanWarLeagueGroup(tag: string): Promise<ClanWarLeagueGroup | null> {
    const clanTag = tag.startsWith("#") ? tag : `#${tag}`;
    const startedAtMs = Date.now();
    try {
      const { data } = await this.runQueuedRequest({
        operation: "getClanWarLeagueGroup",
        detail: `tag=${clanTag}`,
        run: (signal) => this.clansApi.getClanWarLeagueGroup(clanTag, { signal }),
      });
      recordFetchEvent({
        namespace: "coc",
        operation: "getClanWarLeagueGroup",
        source: "api",
        detail: `tag=${clanTag}`,
        durationMs: Date.now() - startedAtMs,
        status: "success",
      });
      return data;
    } catch (err) {
      const status = (err as AxiosError)?.response?.status;
      const failure = toFailureTelemetry(err);
      if (status === 404) {
        recordFetchEvent({
          namespace: "coc",
          operation: "getClanWarLeagueGroup",
          source: "api",
          detail: `tag=${clanTag} status=404`,
          durationMs: Date.now() - startedAtMs,
          status: "failure",
          errorCategory: "validation",
          errorCode: "HTTP_404",
        });
        return null;
      }
      recordFetchEvent({
        namespace: "coc",
        operation: "getClanWarLeagueGroup",
        source: "api",
        detail: `tag=${clanTag} status=${status ?? "unknown"} result=error`,
        durationMs: Date.now() - startedAtMs,
        status: "failure",
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        timeout: failure.timeout,
      });
      if (status) throw new Error(`CoC API error ${status}`);
      throw err;
    }
  }

  /** Purpose: get one clan war league war by war tag. */
  async getClanWarLeagueWar(warTag: string): Promise<ClanWar | null> {
    const normalizedWarTag = warTag.startsWith("#") ? warTag : `#${warTag}`;
    const startedAtMs = Date.now();
    try {
      const { data } = await this.runQueuedRequest({
        operation: "getClanWarLeagueWar",
        detail: `warTag=${normalizedWarTag}`,
        run: (signal) => this.clansApi.getClanWarLeagueWar(normalizedWarTag, { signal }),
      });
      recordFetchEvent({
        namespace: "coc",
        operation: "getClanWarLeagueWar",
        source: "api",
        detail: `warTag=${normalizedWarTag}`,
        durationMs: Date.now() - startedAtMs,
        status: "success",
      });
      return data;
    } catch (err) {
      const status = (err as AxiosError)?.response?.status;
      const failure = toFailureTelemetry(err);
      if (status === 404) {
        recordFetchEvent({
          namespace: "coc",
          operation: "getClanWarLeagueWar",
          source: "api",
          detail: `warTag=${normalizedWarTag} status=404`,
          durationMs: Date.now() - startedAtMs,
          status: "failure",
          errorCategory: "validation",
          errorCode: "HTTP_404",
        });
        return null;
      }
      recordFetchEvent({
        namespace: "coc",
        operation: "getClanWarLeagueWar",
        source: "api",
        detail: `warTag=${normalizedWarTag} status=${status ?? "unknown"} result=error`,
        durationMs: Date.now() - startedAtMs,
        status: "failure",
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        timeout: failure.timeout,
      });
      if (status) throw new Error(`CoC API error ${status}`);
      throw err;
    }
  }

  async getPlayerRaw(
    tag: string | undefined,
    options?: { suppressTelemetry?: boolean }
  ): Promise<any> {
    if (!tag) return null;
    const playerTag = tag.startsWith("#") ? tag : `#${tag}`;
    const startedAtMs = Date.now();

    try {
      const { data } = await this.runQueuedRequest({
        operation: "getPlayerRaw",
        detail: `tag=${playerTag}`,
        run: (signal) => this.playersApi.getPlayer(playerTag, { signal }),
      });
      if (!options?.suppressTelemetry) {
        recordFetchEvent({
          namespace: "coc",
          operation: "getPlayerRaw",
          source: "api",
          detail: `tag=${playerTag}`,
          durationMs: Date.now() - startedAtMs,
          status: "success",
        });
      }
      return this.normalizePlayer(data);
    } catch (err) {
      const status = (err as AxiosError)?.response?.status;
      const failure = toFailureTelemetry(err);
      if (status === 404) {
        if (!options?.suppressTelemetry) {
          recordFetchEvent({
            namespace: "coc",
            operation: "getPlayerRaw",
            source: "api",
            detail: `tag=${playerTag} status=404`,
            durationMs: Date.now() - startedAtMs,
            status: "failure",
            errorCategory: "validation",
            errorCode: "HTTP_404",
          });
        }
        return null;
      }
      if (!options?.suppressTelemetry) {
        recordFetchEvent({
          namespace: "coc",
          operation: "getPlayerRaw",
          source: "api",
          detail: `tag=${playerTag} status=${status ?? "unknown"} result=error`,
          durationMs: Date.now() - startedAtMs,
          status: "failure",
          errorCategory: failure.errorCategory,
          errorCode: failure.errorCode,
          timeout: failure.timeout,
        });
      }
      if (status) throw new Error(`CoC API error ${status}`);
      throw err;
    }
  }

  /** Purpose: verify a player API token for the requested player tag. */
  async verifyPlayerToken(
    tag: string | undefined,
    token: string,
  ): Promise<VerifyTokenResponse | null> {
    if (!tag) return null;
    const playerTag = tag.startsWith("#") ? tag : `#${tag}`;
    const normalizedToken = String(token ?? "").trim();
    if (!normalizedToken) return null;

    const startedAtMs = Date.now();
    try {
      const { data } = await this.runQueuedRequest({
        operation: "verifyPlayerToken",
        detail: `tag=${playerTag}`,
        secrets: [normalizedToken],
        run: (signal) => this.playersApi.verifyToken(playerTag, { token: normalizedToken }, { signal }),
      });
      recordFetchEvent({
        namespace: "coc",
        operation: "verifyPlayerToken",
        source: "api",
        detail: `tag=${playerTag}`,
        durationMs: Date.now() - startedAtMs,
        status: "success",
      });
      return data;
    } catch (err) {
      const status = (err as AxiosError)?.response?.status;
      const failure = toFailureTelemetry(err);
      if (status === 400 || status === 404) {
        recordFetchEvent({
          namespace: "coc",
          operation: "verifyPlayerToken",
          source: "api",
          detail: `tag=${playerTag} status=${status}`,
          durationMs: Date.now() - startedAtMs,
          status: "failure",
          errorCategory: "validation",
          errorCode: `HTTP_${status}`,
        });
        return null;
      }
      recordFetchEvent({
        namespace: "coc",
        operation: "verifyPlayerToken",
        source: "api",
        detail: `tag=${playerTag} status=${status ?? "unknown"} result=error`,
        durationMs: Date.now() - startedAtMs,
        status: "failure",
        errorCategory: failure.errorCategory,
        errorCode: failure.errorCode,
        timeout: failure.timeout,
      });
      if (status) throw new Error(`CoC API error ${status}`);
      throw err;
    }
  }

  /** Purpose: normalize player. */
  private normalizePlayer(player: Player): any {
    const runtimePlayer = player as Player & {
      leagueTier?: { id?: number | null; name?: string | null } | null;
      builderBaseTrophies?: number | null;
      clanCapitalContributions?: number | null;
    };
    return {
      ...runtimePlayer,
      tag: player.tag ?? "",
      name: player.name ?? "Unknown",
      clan: {
        ...player.clan,
        tag: player.clan?.tag ?? "UNKNOWN",
      },
      trophies: player.trophies ?? 0,
      donations: player.donations ?? 0,
      /** The unfilled value, so readers can tell a missing count from zero. */
      reportedDonations: player.donations ?? null,
      warStars: player.warStars ?? 0,
      builderBaseTrophies:
        runtimePlayer.builderBaseTrophies ?? player.versusTrophies ?? 0,
      clanCapitalContributions: runtimePlayer.clanCapitalContributions ?? 0,
    };
  }
}

export type ClanCapitalRaidSeasonClan = {
  tag?: string | null;
  name?: string | null;
  level?: number | null;
  badgeUrls?: {
    small?: string | null;
    medium?: string | null;
    large?: string | null;
  } | null;
};

export type ClanCapitalRaidSeasonDistrict = {
  id?: number | null;
  name?: string | null;
  districtHallLevel?: number | null;
  districtHall?: number | null;
  hallLevel?: number | null;
  attackCount?: number | null;
  attacks?: number | null;
  destructionPercentage?: number | null;
  destructionPercent?: number | null;
  stars?: number | null;
  looted?: number | null;
  totalLooted?: number | null;
  attackLog?: ClanCapitalRaidSeasonDistrictAttack[] | null;
  attacksList?: ClanCapitalRaidSeasonDistrictAttack[] | null;
};

export type ClanCapitalRaidSeasonDistrictAttack = {
  attacker?: ClanCapitalRaidSeasonClan | null;
  attackerName?: string | null;
  attackerTag?: string | null;
  destructionPercentage?: number | null;
  destructionPercent?: number | null;
  stars?: number | null;
  order?: number | null;
  attackOrder?: number | null;
};

export type ClanCapitalRaidSeasonAttackLog = {
  defender?: ClanCapitalRaidSeasonClan | null;
  attackCount?: number | null;
  districtCount?: number | null;
  districtsDestroyed?: number | null;
  districts?: ClanCapitalRaidSeasonDistrict[] | null;
};

export type ClanCapitalRaidSeasonDefenseLog = {
  attacker?: ClanCapitalRaidSeasonClan | null;
  attackCount?: number | null;
  districtCount?: number | null;
  districtsDestroyed?: number | null;
  districts?: ClanCapitalRaidSeasonDistrict[] | null;
};

export type ClanCapitalRaidSeasonMember = {
  tag?: string | null;
  name?: string | null;
  attacks?: number | null;
  attackLimit?: number | null;
  bonusAttackLimit?: number | null;
  capitalResourcesLooted?: number | null;
};

export type ClanCapitalRaidSeason = {
  state?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  members?: ClanCapitalRaidSeasonMember[];
  attackLog?: ClanCapitalRaidSeasonAttackLog[] | null;
  defenseLog?: ClanCapitalRaidSeasonDefenseLog[] | null;
  raidsCompleted?: number | null;
  totalAttacks?: number | null;
  enemyDistrictsDestroyed?: number | null;
  capitalTotalLoot?: number | null;
  /** Finalized API reward is the medal rate per attack; six-attack totals are derived by the dashboard. */
  offensiveReward?: number | null;
  defensiveReward?: number | null;
};
