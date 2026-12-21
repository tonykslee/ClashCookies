import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildReport: vi.fn(),
  getSchedule: vi.fn(),
  runScheduleOnce: vi.fn(),
  render: vi.fn(() => "## Most Active Users\n1. <@123456789012345678> 4 commands | failures 0"),
}));

vi.mock("../src/services/telemetry/report", () => ({
  buildTelemetryReport: mocks.buildReport,
  parseTelemetryPeriod: (value: string | null) => value ?? "24h",
  renderTelemetryReport: mocks.render,
}));
vi.mock("../src/services/telemetry/schedule", () => ({
  disableTelemetryReportSchedule: vi.fn(),
  formatTelemetryScheduleSummary: vi.fn(() => "schedule summary"),
  getTelemetryReportSchedule: mocks.getSchedule,
  runTelemetryScheduleOnce: mocks.runScheduleOnce,
  upsertTelemetryReportSchedule: vi.fn(),
}));
vi.mock("../src/helper/safeReply", () => ({ safeReply: vi.fn() }));

import { Telemetry } from "../src/commands/Telemetry";

function makeInteraction(subcommand: "report" | "run-now", period = "7d") {
  return {
    guildId: "guild-1",
    options: {
      getSubcommandGroup: () => (subcommand === "run-now" ? "schedule" : null),
      getSubcommand: () => subcommand,
      getString: () => subcommand === "report" ? period : null,
    },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
  };
}

describe("telemetry report delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildReport.mockResolvedValue({});
    mocks.getSchedule.mockResolvedValue({ id: "schedule-1", enabled: true });
    mocks.runScheduleOnce.mockResolvedValue(true);
  });

  it("keeps ranked user mentions readable while suppressing manual report pings", async () => {
    const interaction = makeInteraction("report");

    await Telemetry.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "## Most Active Users\n1. <@123456789012345678> 4 commands | failures 0",
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(mocks.buildReport).toHaveBeenCalledWith(expect.objectContaining({ period: "7d" }));
  });

  it("suppresses pings in the manual 30d report output", async () => {
    const interaction = makeInteraction("report", "30d");

    await Telemetry.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "## Most Active Users\n1. <@123456789012345678> 4 commands | failures 0",
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(mocks.buildReport).toHaveBeenCalledWith(expect.objectContaining({ period: "30d" }));
  });

  it("routes run-now through the shared scheduled delivery helper", async () => {
    const interaction = makeInteraction("run-now");
    const client = { marker: "mock-client" };

    await Telemetry.run(client as any, interaction as any, {} as any);

    expect(mocks.runScheduleOnce).toHaveBeenCalledWith(client, { id: "schedule-1", enabled: true });
    expect(interaction.editReply).toHaveBeenCalledWith("Telemetry report posted for the current completed schedule window.");
  });
});
