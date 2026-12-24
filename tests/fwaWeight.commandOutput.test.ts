import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  trackedClan: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  fwaClanCatalog: {
    findMany: vi.fn(),
  },
  fwaWeightAlertConfig: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  clanWarHistory: {
    findFirst: vi.fn(),
  },
  apiUsage: {
    upsert: vi.fn(() => Promise.resolve(undefined)),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
  hasInitializedPrismaClient: () => false,
}));

import { Fwa, handleFwaWeightViewButton, handlePointsPostButton } from "../src/commands/Fwa";
import {
  buildFwaWeightViewCustomId,
  buildPointsPostButtonCustomId,
} from "../src/commands/fwa/customIds";
import { PointsSyncService } from "../src/services/PointsSyncService";

type WeightSubcommand = "weight-link" | "weight-health" | "weight-alert";

function makeInteraction(params: {
  subcommand: WeightSubcommand;
  tag: string | null;
  visibility?: "private" | "public";
  afterDays?: number | null;
  enabled?: boolean | null;
  guildId?: string;
}) {
  const deferReply = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);
  const interaction = {
    guildId: params.guildId ?? "guild-1",
    user: { id: "user-1" },
    memberPermissions: { has: vi.fn(() => true) },
    deferReply,
    editReply,
    inGuild: vi.fn(() => true),
    options: {
      getSubcommandGroup: vi.fn(() => null),
      getSubcommand: vi.fn(() => params.subcommand),
      getString: vi.fn((name: string) => {
        if (name === "tag") return params.tag;
        if (name === "visibility") return params.visibility ?? "private";
        if (name === "after-days") return params.afterDays ?? null;
        if (name === "enabled") return params.enabled ?? null;
        return null;
      }),
      getInteger: vi.fn((name: string) => name === "after-days" ? params.afterDays ?? null : null),
      getBoolean: vi.fn((name: string) => name === "enabled" ? params.enabled ?? null : null),
    },
  };
  return { interaction, deferReply, editReply };
}

function makeWeightViewButtonInteraction(params: {
  customId: string;
  userId?: string;
  messageComponents?: unknown[];
}) {
  const update = vi.fn().mockResolvedValue(undefined);
  const reply = vi.fn().mockResolvedValue(undefined);
  return {
    interaction: {
      customId: params.customId,
      guildId: "guild-1",
      user: { id: params.userId ?? "user-1" },
      message: { components: params.messageComponents ?? [] },
      update,
      reply,
    },
    update,
    reply,
  };
}

describe("/fwa persisted weight command output", () => {
  const now = new Date("2026-08-09T12:00:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.clearAllMocks();
    vi.spyOn(PointsSyncService.prototype, "findLatestSyncNum").mockResolvedValue(null);
    prismaMock.trackedClan.findFirst.mockResolvedValue({ name: "Alpha" });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([]);
    prismaMock.clanWarHistory.findFirst.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reads one explicit clan from persisted FwaClanCatalog data through weight-health", async () => {
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([
      { clanTag: "#ABC123", weightSubmitDate: new Date("2026-08-07T12:00:00.000Z") },
    ]);
    const { interaction, editReply } = makeInteraction({
      subcommand: "weight-health",
      tag: "abc123",
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    expect(prismaMock.fwaClanCatalog.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fwaClanCatalog.findMany).toHaveBeenCalledWith({
      where: { clanTag: { in: ["#ABC123"] } },
      select: { clanTag: true, weightSubmitDate: true },
    });
    expect(String(editReply.mock.calls[0]?.[0]?.content ?? "")).toContain("2d 0h ago ✅");
    const button = editReply.mock.calls[0]?.[0]?.components?.[0]?.components?.[0];
    expect(button?.data.label).toBe("Weight Submission Zones");
    expect(button?.data.custom_id).toContain("fwa-weight-view:user-1:zones:ABC123");
    expect(editReply.mock.calls[0]?.[0]?.components?.[1]?.components?.[0]?.data.label).toBe(
      "Post to Channel",
    );
  });

  it("wraps a single private weight-link URL without changing its bytes or controls", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({ name: "Alpha" });
    const { interaction, deferReply, editReply } = makeInteraction({
      subcommand: "weight-link",
      tag: "abc123",
      visibility: "private",
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    const content = String(editReply.mock.calls[0]?.[0]?.content ?? "");
    expect(content).toContain("Alpha (#ABC123)\n<https://fwastats.com/Clan/ABC123/Weight>");
    expect(content).not.toContain("\nhttps://fwastats.com/Clan/ABC123/Weight");
    expect(content.match(/<https:\/\/fwastats\.com\/Clan\/ABC123\/Weight>/g)).toHaveLength(1);
    expect(deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(editReply.mock.calls[0]?.[0]?.components?.[0]?.components?.[0]?.data.label).toBe(
      "Post to Channel",
    );
  });

  it("wraps every multiple public weight-link URL and keeps the public response path", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#AAA111", name: "Alpha", createdAt: new Date("2026-01-01T00:00:00.000Z") },
      { tag: "#BBB222", name: "Bravo", createdAt: new Date("2026-01-02T00:00:00.000Z") },
    ]);
    const { interaction, deferReply, editReply } = makeInteraction({
      subcommand: "weight-link",
      tag: null,
      visibility: "public",
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    const content = String(editReply.mock.calls[0]?.[0]?.content ?? "");
    expect(content).toContain("FWA Stats Weight Links (2)");
    expect(content).toContain("Alpha (#AAA111)\n<https://fwastats.com/Clan/AAA111/Weight>");
    expect(content).toContain("Bravo (#BBB222)\n<https://fwastats.com/Clan/BBB222/Weight>");
    expect(content.match(/<https:\/\/fwastats\.com\/Clan\/[A-Z0-9]+\/Weight>/g)).toHaveLength(2);
    expect(deferReply).toHaveBeenCalledWith({ ephemeral: false });
    expect(editReply.mock.calls[0]?.[0]?.components).toEqual([]);
  });

  it("preserves preview suppression when a private multi-link response is posted to its channel", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#AAA111", name: "Alpha", createdAt: new Date("2026-01-01T00:00:00.000Z") },
      { tag: "#BBB222", name: "Bravo", createdAt: new Date("2026-01-02T00:00:00.000Z") },
    ]);
    const { interaction, editReply } = makeInteraction({
      subcommand: "weight-link",
      tag: null,
      visibility: "private",
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    const response = editReply.mock.calls[0]?.[0];
    const emittedButton = response?.components?.[0]?.components?.[0];
    expect(emittedButton?.data.label).toBe("Post to Channel");
    const emittedCustomId = emittedButton?.data.custom_id;
    expect(emittedCustomId).toBe(buildPointsPostButtonCustomId("user-1"));
    const send = vi.fn().mockResolvedValue(undefined);
    const reply = vi.fn().mockResolvedValue(undefined);
    await handlePointsPostButton({
      customId: emittedCustomId,
      user: { id: "user-1" },
      channel: { isTextBased: () => true, send },
      message: { content: response?.content, embeds: [] },
      reply,
    } as any);

    const postedContent = String(send.mock.calls[0]?.[0]?.content ?? "");
    expect(postedContent).toContain("Alpha (#AAA111)\n<https://fwastats.com/Clan/AAA111/Weight>");
    expect(postedContent).toContain("Bravo (#BBB222)\n<https://fwastats.com/Clan/BBB222/Weight>");
    expect(postedContent.match(/<https:\/\/fwastats\.com\/Clan\/[A-Z0-9]+\/Weight>/g)).toHaveLength(2);
    expect(postedContent).not.toContain("\nhttps://fwastats.com/Clan/");
    expect(reply).toHaveBeenCalledWith({ ephemeral: true, content: "Posted to channel." });
  });

  it("toggles to zones with the same single-clan scope, retaining private controls, and rejects another user", async () => {
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([
      { clanTag: "#ABC123", weightSubmitDate: new Date("2026-06-28T12:00:00.000Z") },
    ]);
    const button = makeWeightViewButtonInteraction({
      customId: buildFwaWeightViewCustomId({
        userId: "user-1",
        view: "zones",
        scope: "ABC123",
      }),
      messageComponents: [
        {
          components: [{ customId: buildPointsPostButtonCustomId("user-1") }],
        },
      ],
    });

    await handleFwaWeightViewButton(button.interaction as any);

    expect(button.update).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("FWA Weight Submission Zones (1)"),
      }),
    );
    expect(button.update.mock.calls[0]?.[0]?.content).toContain("🔴 Red Zone");
    expect(button.update.mock.calls[0]?.[0]?.components?.[0]?.components?.[0]?.data.label).toBe("Weight Health");
    expect(button.update.mock.calls[0]?.[0]?.components?.[1]?.components?.[0]?.data.label).toBe(
      "Post to Channel",
    );
    expect(button.update.mock.calls[0]?.[0]?.content).toContain(
      "potential wins are forfeited until weights are submitted",
    );
    expect(button.update.mock.calls[0]?.[0]?.content).toContain(
      "-1 on entering Red",
    );
    expect(button.update.mock.calls[0]?.[0]?.content).toContain(
      "-1 for each additional sync while Red",
    );
    expect(button.update.mock.calls[0]?.[0]?.content).toContain(
      "10pm CST/CDT regardless of sync time",
    );
    expect(button.update.mock.calls[0]?.[0]?.content).toContain(
      "not an authoritative admin assignment",
    );
    expect(button.update.mock.calls[0]?.[0]?.content).not.toContain("-1/day");

    const otherUser = makeWeightViewButtonInteraction({
      customId: buildFwaWeightViewCustomId({
        userId: "user-1",
        view: "zones",
        scope: "ABC123",
      }),
      userId: "user-2",
    });
    await handleFwaWeightViewButton(otherUser.interaction as any);
    expect(otherUser.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Only the command requester can use this button.",
    });
    expect(otherUser.update).not.toHaveBeenCalled();
  });

  it("toggles from zones back to health with the same scope and private controls", async () => {
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([
      { clanTag: "#ABC123", weightSubmitDate: new Date("2026-08-07T12:00:00.000Z") },
    ]);
    const button = makeWeightViewButtonInteraction({
      customId: buildFwaWeightViewCustomId({
        userId: "user-1",
        view: "health",
        scope: "ABC123",
      }),
      messageComponents: [
        {
          components: [{ customId: buildPointsPostButtonCustomId("user-1") }],
        },
      ],
    });

    await handleFwaWeightViewButton(button.interaction as any);

    expect(button.update.mock.calls[0]?.[0]?.content).toContain("FWA Weight Health (1)");
    expect(button.update.mock.calls[0]?.[0]?.content).toContain("2d 0h ago ✅");
    expect(button.update.mock.calls[0]?.[0]?.components?.[0]?.components?.[0]?.data.label).toBe(
      "Weight Submission Zones",
    );
    expect(button.update.mock.calls[0]?.[0]?.components?.[1]?.components?.[0]?.data.label).toBe(
      "Post to Channel",
    );
  });

  it("does not add private controls when a public view is toggled", async () => {
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([
      { clanTag: "#ABC123", weightSubmitDate: new Date("2026-08-07T12:00:00.000Z") },
    ]);
    const button = makeWeightViewButtonInteraction({
      customId: buildFwaWeightViewCustomId({
        userId: "user-1",
        view: "zones",
        scope: "ABC123",
      }),
      messageComponents: [
        { components: [{ customId: buildFwaWeightViewCustomId({ userId: "user-1", view: "zones", scope: "ABC123" }) }] },
      ],
    });

    await handleFwaWeightViewButton(button.interaction as any);

    expect(button.update.mock.calls[0]?.[0]?.components).toHaveLength(1);
  });

  it("keeps all-clan and single-clan scopes through toggles", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#AAA111", name: "Alpha" },
      { tag: "#BBB222", name: "Beta" },
    ]);
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([
      { clanTag: "#AAA111", weightSubmitDate: new Date("2026-08-08T12:00:00.000Z") },
      { clanTag: "#BBB222", weightSubmitDate: new Date("2026-08-08T12:00:00.000Z") },
    ]);
    const allButton = makeWeightViewButtonInteraction({
      customId: buildFwaWeightViewCustomId({ userId: "user-1", view: "zones", scope: "all" }),
    });
    await handleFwaWeightViewButton(allButton.interaction as any);
    expect(prismaMock.trackedClan.findMany).toHaveBeenCalled();
    expect(allButton.update.mock.calls[0]?.[0]?.content).toContain("Alpha (#AAA111)");
    expect(allButton.update.mock.calls[0]?.[0]?.content).toContain("Beta (#BBB222)");

    const singleButton = makeWeightViewButtonInteraction({
      customId: buildFwaWeightViewCustomId({ userId: "user-1", view: "zones", scope: "AAA111" }),
    });
    await handleFwaWeightViewButton(singleButton.interaction as any);
    expect(prismaMock.trackedClan.findFirst).toHaveBeenCalled();
    expect(singleButton.update.mock.calls[0]?.[0]?.content).toContain("FWA Weight Submission Zones (1)");
    expect(singleButton.update.mock.calls[0]?.[0]?.content).not.toContain("Beta (#BBB222)");
  });

  it("acknowledges malformed weight-view interactions without editing the message", async () => {
    const button = makeWeightViewButtonInteraction({
      customId: "fwa-weight-view:user-1:not-a-view:ABC123",
    });

    await handleFwaWeightViewButton(button.interaction as any);

    expect(button.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: expect.stringContaining("invalid or expired"),
    });
    expect(button.update).not.toHaveBeenCalled();
  });

  it("bulk-reads all tracked clans and classifies missing/null catalog data safely", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#AAA111", name: "Recent" },
      { tag: "#BBB222", name: "Outdated" },
      { tag: "#CCC333", name: "Severe" },
      { tag: "#DDD444", name: "Null Date" },
      { tag: "#EEE555", name: "Missing Row" },
    ]);
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([
      { clanTag: "#AAA111", weightSubmitDate: new Date("2026-08-08T12:00:00.000Z") },
      { clanTag: "#BBB222", weightSubmitDate: new Date("2026-08-01T12:00:00.000Z") },
      { clanTag: "#CCC333", weightSubmitDate: new Date("2026-07-01T12:00:00.000Z") },
      { clanTag: "#DDD444", weightSubmitDate: null },
    ]);
    const { interaction, editReply } = makeInteraction({
      subcommand: "weight-health",
      tag: null,
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    expect(prismaMock.fwaClanCatalog.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fwaClanCatalog.findMany).toHaveBeenCalledWith({
      where: {
        clanTag: { in: ["#AAA111", "#BBB222", "#CCC333", "#DDD444", "#EEE555"] },
      },
      select: { clanTag: true, weightSubmitDate: true },
    });
    const content = String(editReply.mock.calls[0]?.[0]?.content ?? "");
    expect(content).toContain("Recent (#AAA111)");
    expect(content).toContain("Outdated (#BBB222)");
    expect(content).toContain("Severe (#CCC333)");
    expect(content).toContain("Null Date (#DDD444) \u2014 unavailable");
    expect(content).toContain("Missing Row (#EEE555) \u2014 unavailable");
    expect(content).toContain("Summary: recent=1, outdated=1, severe=1, unknown=2");
    expect(content).toContain("\u2705");
    expect(content).toContain("\u26a0\ufe0f");
    expect(content).toContain("\u274c");
    expect(content).toContain("\u2753");
  });

  it("distinguishes unavailable delivery from an unconfigured rep role", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      name: "Alpha",
      tag: "#ABC123",
      leaderChannelId: null,
      leadRoleId: "role-1",
      repRoleId: "rep-1",
    });
    prismaMock.fwaWeightAlertConfig.findUnique.mockResolvedValue(null);
    const { interaction, editReply } = makeInteraction({
      subcommand: "weight-alert",
      tag: "#ABC123",
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    const content = String(editReply.mock.calls[0]?.[0]?.content ?? "");
    expect(content).toContain("not configured (disabled)");
    expect(content).toContain("Threshold: **not configured**");
    expect(content).toContain("Leader channel: not configured");
    expect(content).toContain("Clan rep role: configured (not yet validated for this destination)");
    expect(content).toContain("Delivery: unavailable — leader channel is not configured");
    expect(content).not.toContain("Lead role:");
    expect(content).not.toContain("Routing readiness:");
    expect(content).toContain("Automatic delivery is evaluated after successful fresh Clans.json catalog syncs.");
    expect(content).not.toContain("not enabled by this command yet");
  });

  it("shows a configured channel and unpinged delivery when no clan rep role is configured", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      name: "Alpha",
      tag: "#ABC123",
      leaderChannelId: "channel-1",
      leadRoleId: "role-1",
      repRoleId: null,
    });
    const { interaction, editReply } = makeInteraction({ subcommand: "weight-alert", tag: "#ABC123" });

    await Fwa.run({} as any, interaction as any, {} as any);

    const content = String(editReply.mock.calls[0]?.[0]?.content ?? "");
    expect(content).toContain("Leader channel: <#channel-1> (configured)");
    expect(content).toContain("Clan rep role: not configured");
    expect(content).toContain("Delivery: channel configured; alerts send without a role ping");
    expect(content).not.toContain("NOT READY");
    expect(content).not.toContain("Lead role:");
  });

  it("labels a configured rep role unverified until the alert send-time check", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      name: "Alpha",
      tag: "#ABC123",
      leaderChannelId: "channel-1",
      leadRoleId: "role-1",
      repRoleId: "rep-1",
    });
    const { interaction, editReply } = makeInteraction({ subcommand: "weight-alert", tag: "#ABC123" });

    await Fwa.run({} as any, interaction as any, {} as any);

    const content = String(editReply.mock.calls[0]?.[0]?.content ?? "");
    expect(content).toContain("Clan rep role: configured (not yet validated for this destination)");
    expect(content).toContain("Delivery: channel configured; role ping depends on send-time validation");
    expect(content).not.toContain("Lead role:");
  });

  it("sets a threshold and enables the alert by default", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      name: "Alpha",
      tag: "#ABC123",
      leaderChannelId: "channel-1",
      leadRoleId: "role-1",
    });
    prismaMock.fwaWeightAlertConfig.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        enabled: true,
        thresholdDays: 10,
        updatedByDiscordUserId: "user-1",
        createdAt: new Date("2026-08-09T00:00:00.000Z"),
        updatedAt: new Date("2026-08-09T00:00:00.000Z"),
      });
    const { interaction, editReply } = makeInteraction({
      subcommand: "weight-alert",
      tag: "ABC123",
      afterDays: 10,
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    expect(prismaMock.fwaWeightAlertConfig.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ enabled: true, thresholdDays: 10 }),
      }),
    );
    expect(String(editReply.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "State: **enabled**",
    );
    expect(String(editReply.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "Threshold: **10 day(s)**",
    );
  });

  it("honors an explicit disable mutation", async () => {
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      name: "Alpha",
      tag: "#ABC123",
      leaderChannelId: "channel-1",
      leadRoleId: "role-1",
    });
    prismaMock.fwaWeightAlertConfig.findUnique
      .mockResolvedValueOnce({ thresholdDays: 10, enabled: true })
      .mockResolvedValueOnce({
        enabled: false,
        thresholdDays: 10,
        updatedByDiscordUserId: "user-1",
        createdAt: new Date("2026-08-09T00:00:00.000Z"),
        updatedAt: new Date("2026-08-09T00:00:00.000Z"),
      });
    const { interaction, editReply } = makeInteraction({
      subcommand: "weight-alert",
      tag: "ABC123",
      enabled: false,
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    expect(prismaMock.fwaWeightAlertConfig.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ enabled: false, thresholdDays: 10 }),
      }),
    );
    expect(String(editReply.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "State: **disabled**",
    );
  });

  it("shows deterministic validation for an out-of-range threshold", async () => {
    const { interaction, editReply } = makeInteraction({
      subcommand: "weight-alert",
      tag: "ABC123",
      afterDays: 366,
    });

    await Fwa.run({} as any, interaction as any, {} as any);

    expect(String(editReply.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "after-days must be an integer from 1 to 365",
    );
    expect(prismaMock.trackedClan.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.fwaWeightAlertConfig.upsert).not.toHaveBeenCalled();
  });
});
