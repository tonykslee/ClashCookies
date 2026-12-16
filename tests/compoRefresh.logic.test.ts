import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCompoRefreshCustomIdForTest,
  handleCompoFillPageButton,
  handleCompoRefreshButton,
} from "../src/commands/Compo";
import { CompoFillService } from "../src/services/CompoFillService";
import { CompoAdviceService } from "../src/services/CompoAdviceService";
import { CompoActualStateService } from "../src/services/CompoActualStateService";
import {
  CompoRefreshGuard,
  resetCompoRefreshGuardForTest,
} from "../src/services/CompoRefreshGuard";
import { readyAdvice } from "./helpers/compoAdviceResultFixture";

function makeMessageRow(customId: string, label: string, disabled = false): { toJSON: () => unknown } {
  return {
    toJSON: () => ({
      type: 1,
      components: [
        {
          type: 2,
          style: 2,
          label,
          custom_id: customId,
          disabled,
        },
      ],
    }),
  };
}

function readFirstButton(payload: unknown): { label: string; disabled: boolean } | null {
  if (!payload || typeof payload !== "object") return null;
  const rows = Array.isArray((payload as { components?: unknown[] }).components)
    ? ((payload as { components: unknown[] }).components as unknown[])
    : [];
  const firstRow = rows[0];
  const normalized =
    firstRow && typeof (firstRow as { toJSON?: () => unknown }).toJSON === "function"
      ? (firstRow as { toJSON: () => unknown }).toJSON()
      : firstRow;
  if (!normalized || typeof normalized !== "object") return null;
  const firstComponent = Array.isArray((normalized as { components?: unknown[] }).components)
    ? (normalized as { components: unknown[] }).components[0]
    : null;
  if (!firstComponent || typeof firstComponent !== "object") return null;
  return {
    label: String((firstComponent as { label?: unknown }).label ?? ""),
    disabled: Boolean((firstComponent as { disabled?: unknown }).disabled),
  };
}

function collectButtonCustomIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const rows = Array.isArray((payload as { components?: unknown[] }).components)
    ? ((payload as { components: unknown[] }).components as unknown[])
    : [];
  return rows.flatMap((row) => {
    const normalized =
      row && typeof (row as { toJSON?: () => unknown }).toJSON === "function"
        ? (row as { toJSON: () => unknown }).toJSON()
        : row;
    if (!normalized || typeof normalized !== "object") return [];
    const components = Array.isArray((normalized as { components?: unknown[] }).components)
      ? ((normalized as { components: unknown[] }).components as unknown[])
      : [];
    return components
      .map((component) => String((component as { custom_id?: unknown }).custom_id ?? ""))
      .filter((customId) => customId.length > 0);
  });
}

function makeInteraction(customId: string) {
  const interaction: any = {
    customId,
    guildId: "guild-1",
    channelId: "channel-1",
    user: { id: "user-1" },
    message: {
      id: "message-1",
      components: [
        makeMessageRow(customId, "Refresh Data"),
        makeMessageRow("post-channel:user-1", "Post to Channel"),
      ],
    },
    replied: false,
    deferred: false,
    update: vi.fn(async () => {
      interaction.deferred = true;
    }),
    deferUpdate: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
  };
  return interaction;
}

describe("compo refresh button behavior", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetCompoRefreshGuardForTest();
  });

  it("shows loading state, refreshes DB-backed ACTUAL state, and rerenders state output", async () => {
    vi.spyOn(CompoActualStateService.prototype, "refreshState").mockResolvedValue({
      stateRows: [
        ["Clan", "Total", "Missing", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
        ["ACTUAL CLAN", "1,500,000", "2", "50", "0", "-1", "0", "0", "0", "0"],
      ],
      contentLines: ["RAW Data last refreshed: <t:1709900000:F>"],
      trackedClanTags: ["#AAA111"],
      renderableClanTags: ["#AAA111"],
      view: "raw",
    });

    const customId = buildCompoRefreshCustomIdForTest({
      kind: "state",
      userId: "user-1",
      mode: "actual",
    });
    const interaction = makeInteraction(customId);

    await handleCompoRefreshButton(interaction as any, {} as any);

    expect(CompoActualStateService.prototype.refreshState).toHaveBeenCalledWith(
      "guild-1",
      { view: "auto" },
    );
    const loadingPayload = interaction.update.mock.calls[0]?.[0];
    expect(readFirstButton(loadingPayload)).toEqual({
      label: "Refreshing...",
      disabled: true,
    });
    const refreshedPayload = interaction.editReply.mock.calls.at(-1)?.[0];
    expect(readFirstButton(refreshedPayload)).toEqual({
      label: "Refresh Data",
      disabled: false,
    });
    expect(Array.isArray(refreshedPayload.files)).toBe(true);
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("allows another user to refresh a public state message while preserving its selected view", async () => {
    const refreshStateSpy = vi.spyOn(CompoActualStateService.prototype, "refreshState").mockResolvedValue({
      stateRows: [
        ["Clan", "Total", "Planning Total", "Missing", "DF", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
        ["ACTUAL CLAN", "1,500,000", "1,600,000", "2", "0", "50", "0", "0", "0", "0", "0", "0"],
      ],
      contentLines: ["ACTUAL · View: **Auto-Detect Band** · refreshed <t:1709900000:F>"],
      trackedClanTags: ["#AAA111"],
      renderableClanTags: ["#AAA111"],
      view: "auto",
    });
    const guard = new CompoRefreshGuard({ clock: () => 1_000 });
    const interaction = makeInteraction(
      buildCompoRefreshCustomIdForTest({
        kind: "state",
        userId: "user-1",
        mode: "actual",
        actualView: "auto",
      }),
    );
    interaction.user.id = "user-2";

    await handleCompoRefreshButton(interaction as any, {} as any, guard);

    expect(refreshStateSpy).toHaveBeenCalledWith("guild-1", { view: "auto" });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("keeps private state refresh requester-only", async () => {
    const refreshStateSpy = vi.spyOn(CompoActualStateService.prototype, "refreshState");
    const interaction = makeInteraction(
      buildCompoRefreshCustomIdForTest({ kind: "state", userId: "user-1", mode: "actual" }),
    );
    interaction.user.id = "user-2";
    interaction.message.flags = { has: () => true };

    await handleCompoRefreshButton(interaction as any, {} as any, new CompoRefreshGuard({ clock: () => 1_000 }));

    expect(refreshStateSpy).not.toHaveBeenCalled();
    expect(interaction.update).not.toHaveBeenCalled();
    expect(String(interaction.reply.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "Only the command requester",
    );
  });

  it("rejects a concurrent public refresh without touching the second dashboard", async () => {
    let releaseRefresh!: (value: any) => void;
    const refreshStateSpy = vi
      .spyOn(CompoActualStateService.prototype, "refreshState")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseRefresh = resolve;
          }),
      );
    const guard = new CompoRefreshGuard({ clock: () => 1_000 });
    const first = makeInteraction(
      buildCompoRefreshCustomIdForTest({ kind: "state", userId: "user-1", mode: "actual" }),
    );
    const second = makeInteraction(
      buildCompoRefreshCustomIdForTest({ kind: "state", userId: "user-1", mode: "actual" }),
    );
    second.user.id = "user-2";

    const firstRun = handleCompoRefreshButton(first as any, {} as any, guard);
    for (let attempt = 0; attempt < 20 && refreshStateSpy.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(refreshStateSpy).toHaveBeenCalledTimes(1);

    await handleCompoRefreshButton(second as any, {} as any, guard);
    expect(second.update).not.toHaveBeenCalled();
    expect(String(second.reply.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "refresh is already running",
    );
    expect(String(second.reply.mock.calls[0]?.[0]?.content ?? "")).not.toContain("<t:");

    releaseRefresh({
      stateRows: null,
      contentLines: ["ACTUAL · View: **Auto-Detect Band** · refreshed (not available)"],
      trackedClanTags: [],
      renderableClanTags: [],
      view: "auto",
    });
    await firstRun;
    expect(refreshStateSpy).toHaveBeenCalledTimes(1);
  });

  it("releases the guard when state refresh preparation fails", async () => {
    const guard = new CompoRefreshGuard({ clock: () => 1_000 });
    const interaction = makeInteraction(
      buildCompoRefreshCustomIdForTest({ kind: "state", userId: "user-1", mode: "actual" }),
    );
    interaction.message.components = [
      {
        toJSON: () => {
          throw new Error("component preparation failed");
        },
      },
    ];

    await handleCompoRefreshButton(interaction as any, {} as any, guard);

    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Failed to refresh DB-backed ACTUAL state. Try again in a moment.",
    });
    expect(guard.tryStart("actual")).toMatchObject({
      accepted: false,
      reason: "cooldown",
    });
  });

  it("rejects cooldown retries before starting another upstream refresh", async () => {
    let now = 1_000;
    const guard = new CompoRefreshGuard({ clock: () => now });
    const refreshStateSpy = vi.spyOn(CompoActualStateService.prototype, "refreshState").mockResolvedValue({
      stateRows: null,
      contentLines: ["ACTUAL · View: **Auto-Detect Band** · refreshed (not available)"],
      trackedClanTags: [],
      renderableClanTags: [],
      view: "auto",
    });
    const first = makeInteraction(
      buildCompoRefreshCustomIdForTest({ kind: "state", userId: "user-1", mode: "actual" }),
    );
    await handleCompoRefreshButton(first as any, {} as any, guard);

    now += 60_000;
    const retry = makeInteraction(
      buildCompoRefreshCustomIdForTest({ kind: "state", userId: "user-1", mode: "actual" }),
    );
    retry.user.id = "user-2";
    await handleCompoRefreshButton(retry as any, {} as any, guard);

    expect(refreshStateSpy).toHaveBeenCalledTimes(1);
    expect(retry.update).not.toHaveBeenCalled();
    expect(String(retry.reply.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "Next available <t:301:R>",
    );
  });

  it("refreshes the fill view through the fill service and rerenders with a warning", async () => {
    const refreshFillSpy = vi
      .spyOn(CompoFillService.prototype, "refreshFill")
      .mockResolvedValue({
        content: "Refresh warning: 1 tracked clan failed to update.",
        embeds: [
          {
            toJSON: () => ({
              title: "Compo Fill Planner",
              description:
                "Clans under 50: 1 | Open slots: 1 | Available fillers: 1 | Recommended moves: 1",
            }),
          },
        ],
        components: [makeMessageRow("compo-refresh:fill:user-1", "Refresh Data")],
        trackedClanTags: ["#AAA111"],
        destinationClanCount: 1,
        plannedMoveCount: 1,
        availableFillerCount: 1,
        warningText: "Refresh warning: 1 tracked clan failed to update.",
        failedTrackedClanTags: ["#AAA111"],
        failedFillerTags: [],
      } as any);
    const cocService = {
      getClan: vi.fn(),
      getPlayerRaw: vi.fn(),
    } as any;

    const customId = buildCompoRefreshCustomIdForTest({
      kind: "fill",
      userId: "user-1",
    });
    const interaction = makeInteraction(customId);
    interaction.message.components = [makeMessageRow(customId, "Refresh Data")];

    await handleCompoRefreshButton(interaction as any, cocService);

    expect(interaction.update).toHaveBeenCalledTimes(1);
    expect(String(interaction.update.mock.calls[0]?.[0]?.content ?? "")).toBe(
      "Refreshing compo fill...",
    );
    expect(refreshFillSpy).toHaveBeenCalledWith(
      "guild-1",
      expect.objectContaining({
        userId: "user-1",
        cocService,
      }),
    );
    expect(cocService.getClan).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();

    const payload = interaction.editReply.mock.calls.at(-1)?.[0];
    expect(String(payload?.content ?? "")).toBe(
      "Refresh warning: 1 tracked clan failed to update.",
    );
    expect(readFirstButton(payload)).toEqual({
      label: "Refresh Data",
      disabled: false,
    });
    expect(Array.isArray(payload?.embeds)).toBe(true);
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("re-renders a requested fill page without calling CoC and keeps pagination controls", async () => {
    const readFillSpy = vi.spyOn(CompoFillService.prototype, "readFill").mockResolvedValue({
      content: "",
      embeds: [
        {
          toJSON: () => ({
            title: "Compo Fill Planner",
            description: "Clans under 50: 2 | Open slots: 12 | Available fillers: 20 | Recommended moves: 12",
            footer: { text: "Page 2/4" },
          }),
        },
      ],
      components: [
        makeMessageRow("compo-fill-page:user-1:1", "Prev"),
        makeMessageRow("compo-fill-page:user-1:3", "Next"),
        makeMessageRow("compo-refresh:fill:user-1", "Refresh Data"),
      ],
      trackedClanTags: ["#AAA111", "#BBB222"],
      destinationClanCount: 2,
      plannedMoveCount: 12,
      availableFillerCount: 20,
      pageIndex: 1,
      pageCount: 4,
    } as any);
    const cocService = {
      getClan: vi.fn(),
      getPlayerRaw: vi.fn(),
    } as any;
    const interaction = makeInteraction("compo-fill-page:user-1:1");

    await handleCompoFillPageButton(interaction as any);

    expect(readFillSpy).toHaveBeenCalledWith("guild-1", {
      userId: "user-1",
      pageIndex: 1,
    });
    expect(cocService.getClan).not.toHaveBeenCalled();
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls.at(-1)?.[0];
    expect(String(payload?.embeds?.[0]?.toJSON?.().footer?.text ?? "")).toBe("Page 2/4");
    expect(collectButtonCustomIds(payload)).toEqual(
      expect.arrayContaining([
        "compo-fill-page:user-1:1",
        "compo-fill-page:user-1:3",
        "compo-refresh:fill:user-1",
      ]),
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("rejects fill page changes from other users ephemerally", async () => {
    const readFillSpy = vi.spyOn(CompoFillService.prototype, "readFill");
    const interaction = makeInteraction("compo-fill-page:user-1:1");
    interaction.user.id = "user-2";

    await handleCompoFillPageButton(interaction as any);

    expect(readFillSpy).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    expect(String(interaction.reply.mock.calls.at(-1)?.[0]?.content ?? "")).toContain(
      "Only the original requester can change this page.",
    );
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
  });

  it("restores non-loading state and keeps previous output on DB-backed ACTUAL refresh failure", async () => {
    vi.spyOn(CompoActualStateService.prototype, "refreshState").mockRejectedValue(
      new Error("boom"),
    );
    const customId = buildCompoRefreshCustomIdForTest({
      kind: "state",
      userId: "user-1",
      mode: "actual",
    });
    const interaction = makeInteraction(customId);

    await handleCompoRefreshButton(interaction as any, {} as any);

    const loadingPayload = interaction.update.mock.calls[0]?.[0];
    expect(readFirstButton(loadingPayload)).toEqual({
      label: "Refreshing...",
      disabled: true,
    });
    const recoveryPayload = interaction.editReply.mock.calls.at(-1)?.[0];
    expect(readFirstButton(recoveryPayload)).toEqual({
      label: "Refresh Data",
      disabled: false,
    });
    expect(Object.prototype.hasOwnProperty.call(recoveryPayload, "content")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(recoveryPayload, "embeds")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(recoveryPayload, "files")).toBe(false);
    expect(interaction.followUp).toHaveBeenCalledTimes(1);
    expect(String(interaction.followUp.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "Failed to refresh DB-backed ACTUAL state."
    );
  });

  it("rerenders into the selected ACTUAL view and preserves that view on refresh", async () => {
    vi.spyOn(CompoActualStateService.prototype, "readState").mockResolvedValue({
      stateRows: [
        ["Clan", "Total", "Missing", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
        ["ACTUAL CLAN", "1,635,000", "2", "49", "1", "0", "-1", "0", "0", "0"],
      ],
      contentLines: [
        "RAW Data last refreshed: <t:1709900000:F>",
        "ACTUAL View: **Auto-Detect Band**",
      ],
      trackedClanTags: ["#AAA111"],
      renderableClanTags: ["#AAA111"],
      view: "auto",
    });
    vi.spyOn(CompoActualStateService.prototype, "refreshState").mockResolvedValue({
      stateRows: [
        ["Clan", "Total", "Missing", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
        ["ACTUAL CLAN", "1,635,000", "2", "49", "1", "0", "-1", "0", "0", "0"],
      ],
      contentLines: [
        "RAW Data last refreshed: <t:1709900001:F>",
        "ACTUAL View: **Auto-Detect Band**",
      ],
      trackedClanTags: ["#AAA111"],
      renderableClanTags: ["#AAA111"],
      view: "auto",
    });

    const viewInteraction = makeInteraction(
      buildCompoRefreshCustomIdForTest({
        kind: "view",
        userId: "user-1",
        actualView: "auto",
      }),
    );
    viewInteraction.message.components = [
      makeMessageRow("compo-refresh:state:user-1:actual:auto", "Refresh Data"),
      makeMessageRow("compo-refresh:view:user-1:raw", "Raw Data"),
      makeMessageRow("post-channel:user-1", "Post to Channel"),
    ];

    await handleCompoRefreshButton(viewInteraction as any, {} as any);

    expect(CompoActualStateService.prototype.readState).toHaveBeenCalledWith(
      "guild-1",
      { view: "auto" },
    );
    const viewPayload = viewInteraction.editReply.mock.calls.at(-1)?.[0];
    expect(collectButtonCustomIds(viewPayload)).toEqual(
      expect.arrayContaining([
        "compo-refresh:state:user-1:actual:auto",
        "compo-refresh:view:user-1:state:raw",
        "compo-refresh:view:user-1:state:auto",
      ]),
    );

    const refreshInteraction = makeInteraction("compo-refresh:state:user-1:actual:auto");
    refreshInteraction.message.components = (viewPayload.components as unknown[]).map(
      (row) =>
        row && typeof (row as { toJSON?: () => unknown }).toJSON === "function"
          ? row
          : { toJSON: () => row },
    );

    await handleCompoRefreshButton(refreshInteraction as any, {} as any);

    expect(CompoActualStateService.prototype.refreshState).toHaveBeenCalledWith(
      "guild-1",
      { view: "auto" },
    );
  });

  it("maps stale ACTUAL state best ids to auto without crashing", async () => {
    vi.spyOn(CompoActualStateService.prototype, "readState").mockResolvedValue({
      stateRows: [
        ["Clan", "Total", "Missing", "Players", "TH18", "TH17", "TH16", "TH15", "TH14", "<=TH13"],
        ["ACTUAL CLAN", "1,635,000", "2", "49", "1", "0", "-1", "0", "0", "0"],
      ],
      contentLines: [
        "RAW Data last refreshed: <t:1709900001:F>",
        "ACTUAL View: **Auto-Detect Band**",
      ],
      trackedClanTags: ["#AAA111"],
      renderableClanTags: ["#AAA111"],
      view: "auto",
    });

    const viewInteraction = makeInteraction("compo-refresh:view:user-1:state:best");
    viewInteraction.message.components = [
      makeMessageRow("compo-refresh:state:user-1:actual:auto", "Refresh Data"),
      makeMessageRow("compo-refresh:view:user-1:state:raw", "Raw Data"),
      makeMessageRow("compo-refresh:view:user-1:state:auto", "Auto-Detect Band"),
      makeMessageRow("post-channel:user-1", "Post to Channel"),
    ];

    await handleCompoRefreshButton(viewInteraction as any, {} as any);

    expect(CompoActualStateService.prototype.readState).toHaveBeenCalledWith(
      "guild-1",
      { view: "auto" },
    );
    const payload = viewInteraction.editReply.mock.calls.at(-1)?.[0];
    expect(collectButtonCustomIds(payload)).toEqual(
      expect.arrayContaining([
        "compo-refresh:state:user-1:actual:auto",
        "compo-refresh:view:user-1:state:raw",
        "compo-refresh:view:user-1:state:auto",
      ]),
    );
    expect(collectButtonCustomIds(payload)).not.toContain(
      "compo-refresh:view:user-1:state:best",
    );
  });

  it.each([
    ["an old view button", "compo-refresh:view:user-1:advice:best:AAA111:1:0"],
    ["an old band button", "compo-refresh:advice-band:user-1:AAA111:2:0:next"],
    ["an old Custom refresh button", "compo-refresh:advice:user-1:actual:custom:AAA111:11:10"],
    ["the current refresh button", "compo-refresh:advice:user-1:actual:auto:AAA111:0"],
  ])("refreshes the single ACTUAL advice view from %s", async (_label, customId) => {
    const refreshAdviceSpy = vi
      .spyOn(CompoAdviceService.prototype, "refreshAdvice")
      .mockResolvedValue(readyAdvice());
    const interaction = makeInteraction(customId);

    await handleCompoRefreshButton(interaction as any, {} as any);

    expect(refreshAdviceSpy).toHaveBeenCalledWith({
      guildId: "guild-1",
      targetTag: "AAA111",
      mode: "actual",
    });
    const payload = interaction.editReply.mock.calls.at(-1)?.[0];
    expect(collectButtonCustomIds(payload)).toEqual([
      "compo-refresh:advice:user-1:actual:auto:AAA111:0:0",
      "compo-refresh:advice-details:user-1:actual:AAA111:0",
      "compo-refresh:advice-clan:user-1:actual:AAA111:auto:0:0",
      "post-channel:user-1",
    ]);
  });
});
