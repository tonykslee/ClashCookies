import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  refreshAllTrackedWarMailPosts,
  setFwaMailRefreshRendererForTest,
} from "../src/commands/Fwa";
import { prisma } from "../src/prisma";
import { runWithCoCQueueContext } from "../src/services/CoCQueueContext";
import { cocRequestQueueService } from "../src/services/CoCRequestQueueService";
import { CoCService } from "../src/services/CoCService";
import { WarMailLifecycleService } from "../src/services/WarMailLifecycleService";

const POLL_INTERVAL_MS = 5 * 60 * 1000;
const MAIL_REFRESH_MS = 20 * 60 * 1000;
const WAR_START = new Date("2026-03-12T00:00:00.000Z");

function buildClient() {
  const message = {
    id: "message-1",
    content: "Posted mail",
    embeds: [
      {
        title: "Event: War Started - Example (#AAA111)",
        footer: { text: "War ID: 1001" },
        fields: [{ name: "Opponent", value: "Enemy Clan (#2NEW)" }],
      },
    ],
    edit: vi.fn().mockResolvedValue(undefined),
  };
  const channel = {
    isTextBased: () => true,
    messages: { fetch: vi.fn().mockResolvedValue(message) },
  };
  return { channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any;
}

describe("war mail refresh timer", () => {
  const originalToken = process.env.COC_API_TOKEN;

  beforeEach(() => {
    process.env.COC_API_TOKEN = "test-token";
    vi.useFakeTimers({ now: new Date("2026-03-12T01:00:00.000Z") });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    cocRequestQueueService.resetForTest();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setFwaMailRefreshRendererForTest(null);
    cocRequestQueueService.resetForTest();
    if (originalToken === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = originalToken;
  });

  it("still reads the current war after the poll cycle that started it has expired", async () => {
    vi.spyOn(prisma.currentWar, "findMany").mockResolvedValue([
      {
        guildId: "guild-1",
        clanTag: "#AAA111",
        warId: 1001,
        startTime: WAR_START,
        opponentTag: "#2NEW",
      },
    ] as any);
    vi.spyOn(WarMailLifecycleService.prototype, "getLifecycleForWar").mockResolvedValue({
      status: "POSTED",
      channelId: "channel-1",
      messageId: "message-1",
    } as any);
    vi.spyOn(WarMailLifecycleService.prototype, "markPosted").mockResolvedValue(true);

    const coc = new CoCService();
    const providerRead = vi.fn().mockResolvedValue({ data: { state: "inWar" } });
    (coc as any).clansApi = { getCurrentWar: providerRead };
    const reads: string[] = [];
    // Only a successful render starts the timer.
    setFwaMailRefreshRendererForTest(async () => {
      const outcome = await coc.getCurrentWar("#AAA111").then(
        () => "read",
        (err: Error) => err.name,
      );
      reads.push(outcome);
      return {
        embed: { toJSON: () => ({}) },
        planText: "Plan",
        clanRoleId: null,
        warId: 1001,
        opponentTag: "#2NEW",
        warStartMs: WAR_START.getTime(),
        freezeRefresh: false,
        renderResult: { kind: "resolved_fwa", matchType: "FWA", expectedOutcome: "WIN" },
      } as any;
    });

    const scheduledAtMs = Date.now();
    const poll = runWithCoCQueueContext(
      {
        priority: "background",
        source: "war_event_poll_cycle",
        scheduledAtMs,
        nextScheduledAtMs: scheduledAtMs + POLL_INTERVAL_MS,
      },
      () => refreshAllTrackedWarMailPosts(buildClient()),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await poll;
    expect(reads).toEqual(["read"]);

    await vi.advanceTimersByTimeAsync(MAIL_REFRESH_MS + 1_000);

    expect(reads).toEqual(["read", "read"]);
    expect(providerRead).toHaveBeenCalledTimes(2);
  });
});
