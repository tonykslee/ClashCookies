import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AxiosResponse } from "axios";
import { ClansApi } from "../src/generated/coc-api";
import { recordFetchEvent } from "../src/helper/fetchTelemetry";
import { runWithCoCQueueContext } from "../src/services/CoCQueueContext";
import { cocRequestQueueService } from "../src/services/CoCRequestQueueService";
import { CoCService } from "../src/services/CoCService";
import { WarEventHistoryService } from "../src/services/war-events/history";

const context = { priority: "background", source: "war-end-test" } as const;
const input = {
  clanTag: "AAA111",
  opponentTag: "#OPP",
  warStartTime: new Date("2026-09-09T18:00:00.000Z"),
  verifiedWarEndTime: new Date("2026-09-10T18:00:00.000Z"),
  fallbackClanStars: null,
  fallbackOpponentStars: null,
};
const exact = {
  endTime: "20260910T180000.000Z",
  clan: { stars: 5, destructionPercentage: 90 },
  opponent: { tag: "opp", stars: 0, destructionPercentage: 0 },
  result: "win",
};

vi.mock("../src/helper/fetchTelemetry", () => ({ recordFetchEvent: vi.fn() }));

/** Exercise the real queue handoff, API adapter and history resolver with no network. */
function setup() {
  const api = vi.spyOn(ClansApi.prototype, "getClanWarLog");
  const enqueue = vi.spyOn(cocRequestQueueService, "enqueue")
    .mockImplementation((task) => task.run(new AbortController().signal));
  const coc = new CoCService();
  const history = new WarEventHistoryService(coc);
  const snapshot = (overrides: Partial<Parameters<typeof history.getWarEndResultSnapshot>[0]> = {}) =>
    runWithCoCQueueContext(context, () => history.getWarEndResultSnapshot({ ...input, ...overrides }));
  return { api, enqueue, coc, snapshot };
}

describe("war-log fetch to war-end snapshot", () => {
  beforeEach(() => {
    vi.stubEnv("COC_API_TOKEN", "test-token");
    vi.mocked(recordFetchEvent).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([403, 500])("keeps HTTP %i unavailable without inventing a score", async (status) => {
    const { api, enqueue, snapshot } = setup();
    api.mockRejectedValue({ response: { status } });
    const result = await snapshot();

    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ ...context, operation: "getClanWarLog" }));
    expect(api).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledWith("#AAA111", 10, undefined, undefined, { signal: expect.any(AbortSignal) });
    expect(recordFetchEvent).toHaveBeenCalledOnce();
    expect(recordFetchEvent).toHaveBeenCalledWith(expect.objectContaining({
      operation: "getClanWarLog", status: "failure", errorCode: `HTTP_${status}`,
    }));
    expect(result).toEqual({
      warLogEvidence: { status: "unavailable", statusCode: status },
      resultSource: "unknown",
      resultLabel: "UNKNOWN",
      clanStars: null,
      opponentStars: null,
      clanDestruction: null,
      opponentDestruction: null,
      warEndTime: null,
    });
  });

  it.each([403, 500])("attributes a real local score separately after HTTP %i", async (status) => {
    const { api, snapshot } = setup();
    api.mockRejectedValue({ response: { status } });
    expect(await snapshot({ fallbackClanStars: 0, fallbackOpponentStars: 3 })).toMatchObject({
      warLogEvidence: { status: "unavailable", statusCode: status },
      resultSource: "local_score",
      resultLabel: "LOSE",
      clanStars: 0,
      opponentStars: 3,
      clanDestruction: null,
      opponentDestruction: null,
      warEndTime: null,
    });
  });

  it.each([null, NaN, Infinity, -1, 1.5, 151])("rejects incomplete or invalid fallback (%s)", async (stars) => {
    const { api, snapshot } = setup();
    api.mockRejectedValue(new Error("network failure"));
    expect(await snapshot({ fallbackClanStars: stars, fallbackOpponentStars: 0 })).toMatchObject({
      warLogEvidence: { status: "unavailable", statusCode: null },
      resultSource: "unknown", resultLabel: "UNKNOWN", clanStars: null, opponentStars: 0,
    });
  });

  it("accepts an explicit exact result without inferring missing score values", async () => {
    const { api, snapshot } = setup();
    const item = { endTime: exact.endTime, opponent: { tag: "opp" }, result: "lose" };
    api.mockResolvedValue({ data: { items: [item] } } as AxiosResponse);
    expect(await snapshot()).toMatchObject({
      warLogEvidence: { status: "available", match: "exact" },
      resultSource: "war_log", resultLabel: "LOSE", clanStars: null, opponentStars: null,
    });
  });

  it.each([
    ["empty", []],
    ["different opponent", [{ ...exact, opponent: { tag: "#OTHER", stars: 1 } }]],
    ["different second", [{ ...exact, endTime: "20260910T180001.000Z" }]],
    ["different millisecond", [{ ...exact, endTime: "20260910T180000.001Z" }]],
  ] as const)("distinguishes an available %s log from failure", async (_, items) => {
    const { api, snapshot } = setup();
    api.mockResolvedValue({ data: { items } } as AxiosResponse);
    expect(await snapshot()).toMatchObject({
      warLogEvidence: { status: "available", match: "none" },
      resultSource: "unknown", resultLabel: "UNKNOWN", clanStars: null, opponentStars: null,
      warEndTime: null,
    });
    expect(recordFetchEvent).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
  });

  it("uses only the unique exact result and never promotes its timestamp", async () => {
    const { api, snapshot } = setup();
    api.mockResolvedValue({ data: { items: [exact, { ...exact, endTime: "20260910T180001.000Z" }] } } as AxiosResponse);
    expect(await snapshot({ fallbackClanStars: 2, fallbackOpponentStars: 3 })).toEqual({
      warLogEvidence: { status: "available", match: "exact" },
      resultSource: "war_log", resultLabel: "WIN", clanStars: 5, opponentStars: 0,
      clanDestruction: 90, opponentDestruction: 0, warEndTime: null,
    });
    expect(await snapshot({ verifiedWarEndTime: null })).toMatchObject({
      warLogEvidence: { status: "available", match: "none" },
      resultSource: "unknown", resultLabel: "UNKNOWN", warEndTime: null,
    });
  });

  it("does not turn null log values into zeros or combine two partial scores", async () => {
    const { api, snapshot } = setup();
    const item = { endTime: exact.endTime, clan: { stars: null, destructionPercentage: null }, opponent: exact.opponent };
    api.mockResolvedValue({ data: { items: [item] } } as AxiosResponse);
    expect(await snapshot({ fallbackClanStars: 3 })).toMatchObject({
      warLogEvidence: { status: "available", match: "exact" },
      resultSource: "unknown", resultLabel: "UNKNOWN", clanDestruction: null,
    });
  });

  it("keeps malformed lists unavailable and preserves the legacy list caller", async () => {
    const { api, snapshot, coc } = setup();
    api.mockResolvedValueOnce({ data: {} } as AxiosResponse)
      .mockRejectedValueOnce({ response: { status: 403 } })
      .mockResolvedValueOnce({ data: { items: [exact] } } as AxiosResponse);
    expect(await snapshot()).toMatchObject({ warLogEvidence: { status: "unavailable" } });
    expect(recordFetchEvent).toHaveBeenCalledWith(expect.objectContaining({
      status: "failure", errorCode: "COC_INVALID_RESPONSE",
    }));
    const preview = () => runWithCoCQueueContext(context, () => coc.getClanWarLog("#AAA111", 1));
    expect(await preview()).toEqual([]);
    expect(await preview()).toEqual([exact]);
    expect(api).toHaveBeenLastCalledWith("#AAA111", 1, undefined, undefined, { signal: expect.any(AbortSignal) });
  });
});
