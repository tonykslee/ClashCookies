import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  buildReport: vi.fn(),
  render: vi.fn(() => "## Most Active Users\n1. <@123456789012345678> 4 commands | failures 0"),
  send: vi.fn().mockResolvedValue({ id: "message-1" }),
  fetchGuild: vi.fn(),
  fetchChannel: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: { $queryRaw: mocks.queryRaw, $executeRaw: mocks.executeRaw } }));
vi.mock("../src/services/telemetry/report", () => ({
  buildTelemetryReportForWindow: mocks.buildReport,
  renderTelemetryReport: mocks.render,
}));

import { runTelemetryScheduleOnce } from "../src/services/telemetry/schedule";

describe("scheduled telemetry report delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queryRaw.mockResolvedValue([{ id: "run-1" }]);
    mocks.executeRaw.mockResolvedValue(1);
    mocks.buildReport.mockResolvedValue({});
    mocks.fetchGuild.mockResolvedValue({ channels: { fetch: mocks.fetchChannel } });
    mocks.fetchChannel.mockResolvedValue({ isTextBased: () => true, send: mocks.send });
    mocks.send.mockResolvedValue({ id: "message-1" });
  });

  it("sends scheduled report mentions as readable links without notifying users", async () => {
    const schedule = {
      id: "schedule-1",
      guildId: "guild-1",
      channelId: "channel-1",
      cadenceHours: 24,
      timezone: "UTC",
      enabled: true,
      lastPostedWindowStart: null,
      lastPostedWindowEnd: null,
      lastPostedAt: null,
      lastMessageId: null,
    };
    const client = { guilds: { fetch: mocks.fetchGuild } };

    await expect(runTelemetryScheduleOnce(client as any, schedule)).resolves.toBe(true);

    expect(mocks.send).toHaveBeenCalledWith({
      content: "## Most Active Users\n1. <@123456789012345678> 4 commands | failures 0",
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
  });
});
