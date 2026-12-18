import { beforeEach, describe, expect, it, vi } from "vitest";
import { ReminderTargetClanType, ReminderType } from "@prisma/client";

const reminderServiceMock = vi.hoisted(() => ({
  listSelectableClanOptions: vi.fn(),
  findSelectableClanOptionByTag: vi.fn(),
  createReminderDraft: vi.fn(),
  getReminderWithDetails: vi.fn(),
  listReminderSummariesForGuild: vi.fn(),
  findReminderSummariesByClan: vi.fn(),
  listReminderAutocompleteRowsForGuild: vi.fn(),
  replaceReminderTargetsFromEncodedValues: vi.fn(),
  replaceReminderOffsets: vi.fn(),
  setReminderType: vi.fn(),
  setReminderEnabled: vi.fn(),
  saveDraftReminder: vi.fn(),
  setReminderChannel: vi.fn(),
  tryPrefillReminderChannelFromTrackedClanLog: vi.fn(),
  reconcileCurrentSeasonCwlTargets: vi.fn(),
  auditCurrentSeasonCwlTargets: vi.fn(),
  deleteReminder: vi.fn(),
}));

vi.mock("../src/services/reminders/ReminderService", async () => {
  const actual = await vi.importActual("../src/services/reminders/ReminderService");
  return {
    ...actual,
    reminderService: reminderServiceMock,
  };
});

import { Reminders } from "../src/commands/Reminders";

function buildCollector() {
  return {
    on: vi.fn(),
    stop: vi.fn(),
  };
}

function createInteraction(input: {
  subcommand: "create" | "list" | "edit" | "reconcile-cwl" | "audit-cwl";
  type?: ReminderType;
  timeLeft?: string;
  channelId?: string;
  clan?: string;
  id?: string;
  reminder?: string;
}) {
  const collector = buildCollector();
  const fetchReply = vi.fn().mockResolvedValue({
    createMessageComponentCollector: vi.fn().mockReturnValue(collector),
    awaitMessageComponent: vi.fn(),
  });
  const interaction: any = {
    id: "itx-1",
    commandName: "reminders",
    guildId: "guild-1",
    user: { id: "user-1" },
    deferred: false,
    replied: false,
    deferReply: vi.fn().mockImplementation(async () => {
      interaction.deferred = true;
    }),
    reply: vi.fn().mockImplementation(async () => {
      interaction.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    fetchReply,
    options: {
      getSubcommand: vi.fn().mockReturnValue(input.subcommand),
      getString: vi.fn((name: string) => {
        if (name === "type") return input.type ?? null;
        if (name === "time_left") return input.timeLeft ?? null;
        if (name === "clan") return input.clan ?? null;
        if (name === "id") return input.id ?? null;
        if (name === "reminder") return input.reminder ?? null;
        return null;
      }),
      getChannel: vi.fn((name: string) => {
        if (name !== "channel") return null;
        if (!input.channelId) return null;
        return { id: input.channelId };
      }),
    },
    __collector: collector,
  };
  return interaction;
}

function getCollectHandler(interaction: any) {
  return interaction.__collector.on.mock.calls.find(
    ([eventName]: [string]) => eventName === "collect",
  )?.[1];
}

function getEndHandler(interaction: any) {
  return interaction.__collector.on.mock.calls.find(
    ([eventName]: [string]) => eventName === "end",
  )?.[1];
}

function createPanelButtonInteraction(input: {
  customId: string;
  userId?: string;
}) {
  return {
    isButton: () => true,
    isStringSelectMenu: () => false,
    user: { id: input.userId ?? "user-1" },
    customId: input.customId,
    channelId: "channel-1",
    deferUpdate: vi.fn().mockImplementation(async function (this: any) {
      this.deferred = true;
    }),
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockImplementation(async function (this: any) {
      this.replied = true;
    }),
    replied: false,
    deferred: false,
  } as any;
}

describe("/reminders command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reminderServiceMock.listSelectableClanOptions.mockResolvedValue([
      {
        value: `${ReminderTargetClanType.FWA}|#PQL0289`,
        clanTag: "#PQL0289",
        clanType: ReminderTargetClanType.FWA,
        name: "FWA One",
        description: "FWA tracked clan",
      },
      {
        value: `${ReminderTargetClanType.CWL}|#2QG2C08UP`,
        clanTag: "#2QG2C08UP",
        clanType: ReminderTargetClanType.CWL,
        name: "CWL One",
        description: "CWL tracked clan (2026-03)",
      },
    ]);
    reminderServiceMock.createReminderDraft.mockResolvedValue({
      id: "reminder-1",
    });
    reminderServiceMock.findSelectableClanOptionByTag.mockResolvedValue(null);
    reminderServiceMock.getReminderWithDetails.mockResolvedValue({
      id: "reminder-1",
      guildId: "guild-1",
      type: ReminderType.EVENT,
      channelId: "",
      isEnabled: false,
      createdByUserId: "user-1",
      updatedByUserId: "user-1",
      createdAt: new Date("2026-03-26T00:00:00.000Z"),
      updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      offsetsSeconds: [],
      targets: [],
  });
  reminderServiceMock.tryPrefillReminderChannelFromTrackedClanLog.mockResolvedValue(null);
  reminderServiceMock.reconcileCurrentSeasonCwlTargets.mockResolvedValue({
    reminderId: "reminder-1",
    guildId: "guild-1",
    reminderType: ReminderType.WAR_CWL,
    currentSeason: "2026-03",
    currentSeasonCwlClanCount: 2,
    existingCwlTargetCount: 1,
    addedTargetCount: 1,
    skippedExistingCount: 1,
    addedClans: [
      {
        clanTag: "#2QG2C08UP",
        name: "CWL One",
      },
    ],
    warning: null,
  });
  reminderServiceMock.auditCurrentSeasonCwlTargets.mockResolvedValue({
    reminderId: "reminder-1",
    guildId: "guild-1",
    reminderType: ReminderType.WAR_CWL,
    currentSeason: "2026-03",
    currentSeasonCwlClanCount: 2,
    existingCwlTargetCount: 1,
    missingCurrentSeasonCwlTargets: [
      {
        clanTag: "#2QG2C08UP",
        name: "CWL One",
      },
    ],
    extraCwlTargets: [],
    reminderCwlTargets: [
      {
        clanTag: "#PQL0289",
        name: "FWA One",
      },
    ],
    currentSeasonCwlClans: [
      {
        clanTag: "#2QG2C08UP",
        name: "CWL One",
      },
      {
        clanTag: "#2QG2C08UP2",
        name: null,
      },
    ],
    has24hOffset: true,
  });
  reminderServiceMock.listReminderSummariesForGuild.mockResolvedValue([]);
  reminderServiceMock.findReminderSummariesByClan.mockResolvedValue([]);
  reminderServiceMock.listReminderAutocompleteRowsForGuild.mockResolvedValue([]);
  });

  it("initializes create flow with a blank preview panel when no create args are supplied", async () => {
    const interaction = createInteraction({ subcommand: "create" });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.createReminderDraft).toHaveBeenCalledWith({
      guildId: "guild-1",
      type: null,
      channelId: null,
      offsetsSeconds: [],
      actorUserId: "user-1",
    });
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const embed = payload.embeds[0].toJSON();
    expect(embed.title).toContain("Reminders - Create");
    expect(String(embed.description)).toContain("Type: _not set_");
    expect(String(embed.description)).toContain("Times: **not set**");
    expect(String(embed.description)).toContain("Channel: _not set_");
    expect(String(embed.description)).toContain("Selected clans:");
    expect(String(embed.description)).toContain("none selected");
  });

  it("seeds create flow from optional slash args and keeps FWA/CWL multi-select options", async () => {
    const interaction = createInteraction({
      subcommand: "create",
      type: ReminderType.WAR_CWL,
      timeLeft: "1h,30m",
      channelId: "channel-1",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.createReminderDraft).toHaveBeenCalledWith({
      guildId: "guild-1",
      type: ReminderType.WAR_CWL,
      channelId: "channel-1",
      offsetsSeconds: [1800, 3600],
      actorUserId: "user-1",
    });
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const embed = payload.embeds[0].toJSON();
    expect(embed.title).toContain("Reminders - Create");
    expect(String(embed.description)).toContain("Selected clans:");
    expect(String(embed.description)).toContain("none selected");
    const clanMenu = payload.components[0].components[0].toJSON();
    const descriptions = clanMenu.options.map((option: any) => option.description);
    expect(descriptions).toContain("FWA tracked clan");
    expect(
      descriptions.some((description: string) => description.includes("CWL tracked clan")),
    ).toBe(true);
  });

  it("seeds create clan from optional slash arg and prefills channel from tracked-clan log when channel is unset", async () => {
    reminderServiceMock.findSelectableClanOptionByTag.mockResolvedValue({
      value: `${ReminderTargetClanType.FWA}|#PQL0289`,
      clanTag: "#PQL0289",
      clanType: ReminderTargetClanType.FWA,
      name: "FWA One",
      description: "FWA tracked clan",
    });
    const interaction = createInteraction({
      subcommand: "create",
      clan: "#PQL0289",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.findSelectableClanOptionByTag).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: "#PQL0289",
    });
    expect(reminderServiceMock.replaceReminderTargetsFromEncodedValues).toHaveBeenCalledWith({
      reminderId: "reminder-1",
      guildId: "guild-1",
      encodedValues: [`${ReminderTargetClanType.FWA}|#PQL0289`],
      actorUserId: "user-1",
    });
    expect(reminderServiceMock.tryPrefillReminderChannelFromTrackedClanLog).toHaveBeenCalledWith({
      reminderId: "reminder-1",
      guildId: "guild-1",
      clanTag: "#PQL0289",
      actorUserId: "user-1",
    });
  });

  it("shows a clear error when create clan arg is not tracked/selectable", async () => {
    reminderServiceMock.findSelectableClanOptionByTag.mockResolvedValue(null);
    const interaction = createInteraction({
      subcommand: "create",
      clan: "#PQL0288",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.createReminderDraft).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Clan #PQL0288 is not in tracked clans.",
      }),
    );
  });

  it("only attempts clan-log channel autofill on the first create-panel clan selection", async () => {
    const interaction = createInteraction({ subcommand: "create" });
    await Reminders.run({} as any, interaction as any, {} as any);

    const collectHandler = getCollectHandler(interaction);
    expect(collectHandler).toBeTypeOf("function");

    const firstSelect: any = {
      isButton: () => false,
      isStringSelectMenu: () => true,
      user: { id: "user-1" },
      customId: "reminders:clans:reminder-1",
      values: [`${ReminderTargetClanType.FWA}|#PQL0289`],
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: true,
      reply: vi.fn().mockResolvedValue(undefined),
    };
    await collectHandler(firstSelect);

    const secondSelect: any = {
      ...firstSelect,
      values: [`${ReminderTargetClanType.CWL}|#2QG2C08UP`],
      deferUpdate: vi.fn().mockResolvedValue(undefined),
    };
    await collectHandler(secondSelect);

    expect(reminderServiceMock.tryPrefillReminderChannelFromTrackedClanLog).toHaveBeenCalledTimes(
      1,
    );
    expect(reminderServiceMock.tryPrefillReminderChannelFromTrackedClanLog).toHaveBeenCalledWith({
      reminderId: "reminder-1",
      guildId: "guild-1",
      clanTag: "#PQL0289",
      actorUserId: "user-1",
    });
  });

  it("finalizes create save after reading reminder details and persisting the reminder once", async () => {
    reminderServiceMock.saveDraftReminder.mockResolvedValueOnce({
      id: "reminder-1",
      guildId: "guild-1",
      type: ReminderType.WAR_CWL,
      channelId: "123456789012345678",
      isEnabled: true,
      createdByUserId: "user-1",
      updatedByUserId: "user-1",
      createdAt: new Date("2026-03-26T00:00:00.000Z"),
      updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      offsetsSeconds: [1800],
      targets: [
        {
          clanTag: "#PQL0289",
          clanType: ReminderTargetClanType.FWA,
          label: "FWA One (#PQL0289)",
        },
      ],
    });
    reminderServiceMock.getReminderWithDetails
      .mockResolvedValueOnce({
        id: "reminder-1",
        guildId: "guild-1",
        type: ReminderType.WAR_CWL,
        channelId: "123456789012345678",
        isEnabled: false,
        createdByUserId: "user-1",
        updatedByUserId: "user-1",
        createdAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
        offsetsSeconds: [1800],
        targets: [
          {
            clanTag: "#PQL0289",
            clanType: ReminderTargetClanType.FWA,
            label: "FWA One (#PQL0289)",
          },
        ],
      })
      .mockResolvedValueOnce({
        id: "reminder-1",
        guildId: "guild-1",
        type: ReminderType.WAR_CWL,
        channelId: "123456789012345678",
        isEnabled: true,
        createdByUserId: "user-1",
        updatedByUserId: "user-1",
        createdAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
        offsetsSeconds: [1800],
        targets: [
          {
            clanTag: "#PQL0289",
            clanType: ReminderTargetClanType.FWA,
            label: "FWA One (#PQL0289)",
          },
        ],
      })
      .mockResolvedValue({
        id: "reminder-1",
        guildId: "guild-1",
        type: ReminderType.WAR_CWL,
        channelId: "123456789012345678",
        isEnabled: true,
        createdByUserId: "user-1",
        updatedByUserId: "user-1",
        createdAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
        offsetsSeconds: [1800],
        targets: [
          {
            clanTag: "#PQL0289",
            clanType: ReminderTargetClanType.FWA,
            label: "FWA One (#PQL0289)",
          },
        ],
      });

    const interaction = createInteraction({ subcommand: "create" });
    await Reminders.run({} as any, interaction as any, {} as any);

    const collectHandler = getCollectHandler(interaction);
    const endHandler = getEndHandler(interaction);
    expect(collectHandler).toBeTypeOf("function");
    expect(endHandler).toBeTypeOf("function");

    const saveButton = createPanelButtonInteraction({
      customId: "reminders:save:reminder-1",
    });
    await collectHandler(saveButton);
    await endHandler(new Map(), "saved");

    expect(saveButton.deferUpdate).toHaveBeenCalledTimes(1);
    expect(reminderServiceMock.saveDraftReminder).toHaveBeenCalledWith({
      reminderId: "reminder-1",
      guildId: "guild-1",
      actorUserId: "user-1",
    });
    expect(saveButton.deferUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      reminderServiceMock.getReminderWithDetails.mock.invocationCallOrder[1],
    );
    expect(saveButton.deferUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      reminderServiceMock.saveDraftReminder.mock.invocationCallOrder[0],
    );
    expect(interaction.__collector.stop).toHaveBeenCalledWith("saved");
    const finalPayload = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    expect(finalPayload).toEqual(
      expect.objectContaining({
        content: "Reminder saved (enabled): reminder-1",
        components: [],
      }),
    );
  });

  it("keeps create-mode toggle draft-only and cancel leaves no live reminder behind", async () => {
    const interaction = createInteraction({ subcommand: "create" });
    await Reminders.run({} as any, interaction as any, {} as any);

    const collectHandler = getCollectHandler(interaction);
    expect(collectHandler).toBeTypeOf("function");

    const toggleButton = createPanelButtonInteraction({
      customId: "reminders:toggle:reminder-1",
    });
    await collectHandler(toggleButton);
    expect(reminderServiceMock.setReminderEnabled).toHaveBeenCalledWith({
      reminderId: "reminder-1",
      guildId: "guild-1",
      isEnabled: true,
      actorUserId: "user-1",
    });
    expect(reminderServiceMock.saveDraftReminder).not.toHaveBeenCalled();

    reminderServiceMock.deleteReminder.mockResolvedValueOnce(true);
    const cancelButton = createPanelButtonInteraction({
      customId: "reminders:cancel:reminder-1",
    });
    await collectHandler(cancelButton);

    expect(reminderServiceMock.deleteReminder).toHaveBeenCalledWith({
      reminderId: "reminder-1",
      guildId: "guild-1",
      actorUserId: "user-1",
    });
    expect(reminderServiceMock.createReminderDraft).toHaveBeenCalledTimes(1);
    expect(reminderServiceMock.saveDraftReminder).not.toHaveBeenCalled();
  });

  it("keeps create save validation errors working after early defer", async () => {
    const interaction = createInteraction({ subcommand: "create" });
    await Reminders.run({} as any, interaction as any, {} as any);

    const collectHandler = getCollectHandler(interaction);
    expect(collectHandler).toBeTypeOf("function");

    const saveButton = createPanelButtonInteraction({
      customId: "reminders:save:reminder-1",
    });
    await collectHandler(saveButton);

    expect(saveButton.deferUpdate).toHaveBeenCalledTimes(1);
    expect(saveButton.followUp).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Select a reminder type before saving this reminder.",
    });
    expect(reminderServiceMock.saveDraftReminder).not.toHaveBeenCalled();
    expect(interaction.__collector.stop).not.toHaveBeenCalledWith("saved");
  });

  it("returns a clear validation error when optional create time_left is provided but invalid", async () => {
    const interaction = createInteraction({
      subcommand: "create",
      timeLeft: "bad-input",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.createReminderDraft).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          "Invalid `time_left`. Use positive `HhMm` input, for example `1h`, `45m`, or `1h30m`.",
      }),
    );
  });

  it("shows clear empty-state for list when no reminders exist", async () => {
    const interaction = createInteraction({ subcommand: "list" });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "No reminder configs found for this server.",
      }),
    );
  });

  it("reconciles missing current-season CWL reminder targets and shows added clans", async () => {
    const interaction = createInteraction({
      subcommand: "reconcile-cwl",
      reminder: "reminder-1",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.reconcileCurrentSeasonCwlTargets).toHaveBeenCalledWith({
      guildId: "guild-1",
      reminderId: "reminder-1",
      actorUserId: "user-1",
    });
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload.content).toContain("Added 1 current-season CWL target");
    const embed = payload.embeds[0].toJSON();
    expect(embed.title).toContain("Reminders - Reconcile CWL");
    expect(String(embed.description)).toContain("Reminder `reminder-1`");
    expect(String(embed.description)).toContain("WAR_CWL");
    expect(String(embed.fields[0].value)).toContain("CWL One (#2QG2C08UP)");
  });

  it("shows a no-op reconcile message when no current-season CWL targets are missing", async () => {
    reminderServiceMock.reconcileCurrentSeasonCwlTargets.mockResolvedValueOnce({
      reminderId: "reminder-1",
      guildId: "guild-1",
      reminderType: ReminderType.WAR_CWL,
      currentSeason: "2026-03",
      currentSeasonCwlClanCount: 2,
      existingCwlTargetCount: 2,
      addedTargetCount: 0,
      skippedExistingCount: 2,
      addedClans: [],
      warning: null,
    });
    const interaction = createInteraction({
      subcommand: "reconcile-cwl",
      reminder: "reminder-1",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "No missing current-season CWL targets found.",
      }),
    );
  });

  it("shows a warning when reconcile runs on a non-WAR_CWL reminder", async () => {
    reminderServiceMock.reconcileCurrentSeasonCwlTargets.mockResolvedValueOnce({
      reminderId: "reminder-1",
      guildId: "guild-1",
      reminderType: ReminderType.RAIDS,
      currentSeason: "2026-03",
      currentSeasonCwlClanCount: 2,
      existingCwlTargetCount: 1,
      addedTargetCount: 0,
      skippedExistingCount: 2,
      addedClans: [],
      warning: "Reminder type is RAIDS; CWL targets were not changed.",
    });
    const interaction = createInteraction({
      subcommand: "reconcile-cwl",
      reminder: "reminder-1",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Reminder type is RAIDS; CWL targets were not changed.",
      }),
    );
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const embed = payload.embeds[0].toJSON();
    expect(String(embed.fields.find((field: any) => field.name === "Warning")?.value)).toContain(
      "Reminder type is RAIDS; CWL targets were not changed.",
    );
  });

  it("audits CWL reminder target coverage and shows missing clans", async () => {
    const interaction = createInteraction({
      subcommand: "audit-cwl",
      reminder: "reminder-1",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.auditCurrentSeasonCwlTargets).toHaveBeenCalledWith({
      guildId: "guild-1",
      reminderId: "reminder-1",
    });
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload.content).toContain("Found 1 missing current-season CWL target");
    const embed = payload.embeds[0].toJSON();
    expect(embed.title).toContain("Reminders - Audit CWL");
    expect(String(embed.description)).toContain("24h offset present: **yes**");
    expect(String(embed.fields[0].value)).toContain("CWL One (#2QG2C08UP)");
    expect(String(embed.fields[2].value)).toContain("CWL One (#2QG2C08UP)");
  });

  it("renders populated list rows in scan-friendly output", async () => {
    reminderServiceMock.listReminderSummariesForGuild.mockResolvedValue([
      {
        id: "reminder-1234",
        type: ReminderType.RAIDS,
        channelId: "channel-55",
        isEnabled: true,
        offsetsSeconds: [1800, 3600],
        targetCount: 3,
        targets: [
          {
            clanTag: "#PQL0289",
            clanType: ReminderTargetClanType.FWA,
            name: "Rising Dawn",
            label: "Rising Dawn (#PQL0289) [FWA]",
          },
          {
            clanTag: "#2QG2C08UP",
            clanType: ReminderTargetClanType.CWL,
            name: "Zero Gravity",
            label: "Zero Gravity (#2QG2C08UP) [CWL 2026-03]",
          },
        ],
        createdAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    const interaction = createInteraction({ subcommand: "list" });

    await Reminders.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const embed = payload.embeds[0].toJSON();
    expect(embed.title).toContain("Reminders (1)");
    expect(String(embed.description)).toContain("RAIDS");
    expect(String(embed.description)).toContain("<#channel-55>");
    expect(String(embed.description)).toContain("targets: Rising Dawn, Zero Gravity");
    expect(String(embed.description)).not.toContain("targets: 3");
    expect(String(embed.description)).not.toContain("...and");
  });

  it("renders all target names without a hard cap or overflow truncation", async () => {
    reminderServiceMock.listReminderSummariesForGuild.mockResolvedValue([
      {
        id: "reminder-1234",
        type: ReminderType.WAR_CWL,
        channelId: "channel-55",
        isEnabled: true,
        offsetsSeconds: [1800],
        targetCount: 12,
        targets: Array.from({ length: 12 }, (_, index) => ({
          clanTag: `#TAG${index.toString().padStart(2, "0")}`,
          clanType: index % 2 === 0 ? ReminderTargetClanType.FWA : ReminderTargetClanType.CWL,
          name: `Clan ${index + 1}`,
          label: `Clan ${index + 1} (#TAG${index.toString().padStart(2, "0")})`,
        })),
        createdAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    const interaction = createInteraction({ subcommand: "list" });

    await Reminders.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const embed = payload.embeds[0].toJSON();
    for (let index = 1; index <= 12; index += 1) {
      expect(String(embed.description)).toContain(`Clan ${index}`);
    }
    expect(String(embed.description)).not.toContain("...and");
    expect(String(embed.description)).not.toContain("targets: 12");
  });

  it("moves a whole reminder configuration to the next page instead of splitting it", async () => {
    const hugeTargets = Array.from({ length: 60 }, (_, index) => ({
      clanTag: `#BIG${index.toString().padStart(4, "0")}`,
      clanType: index % 2 === 0 ? ReminderTargetClanType.FWA : ReminderTargetClanType.CWL,
      name: `Very Long Clan Name Number ${index + 1} For Atomic Pagination Check`,
      label: `Very Long Clan Name Number ${index + 1} For Atomic Pagination Check (#BIG${index
        .toString()
        .padStart(4, "0")})`,
    }));
    reminderServiceMock.listReminderSummariesForGuild.mockResolvedValue([
      {
        id: "reminder-huge",
        type: ReminderType.WAR_CWL,
        channelId: "channel-55",
        isEnabled: true,
        offsetsSeconds: [1800],
        targetCount: hugeTargets.length,
        targets: hugeTargets,
        createdAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
      {
        id: "reminder-next",
        type: ReminderType.RAIDS,
        channelId: "channel-77",
        isEnabled: false,
        offsetsSeconds: [3600],
        targetCount: 25,
        targets: Array.from({ length: 25 }, (_, index) => ({
          clanTag: `#SMALL${index.toString().padStart(2, "0")}`,
          clanType: index % 2 === 0 ? ReminderTargetClanType.FWA : ReminderTargetClanType.CWL,
          name: `Compact Clan ${index + 1} For Page Two`,
          label: `Compact Clan ${index + 1} For Page Two (#SMALL${index
            .toString()
            .padStart(2, "0")})`,
        })),
        createdAt: new Date("2026-03-26T00:00:00.000Z"),
        updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      },
    ]);
    const interaction = createInteraction({ subcommand: "list" });

    await Reminders.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const embed = payload.embeds[0].toJSON();
    expect(String(embed.description)).toContain("Very Long Clan Name Number 1");
    expect(String(embed.description)).not.toContain("reminder-next");

    const collectHandler = getCollectHandler(interaction);
    expect(collectHandler).toBeTypeOf("function");
    const nextButton = {
      isButton: () => true,
      isStringSelectMenu: () => false,
      user: { id: "user-1" },
      customId: "reminders-list:itx-1:next",
      update: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
      deferred: false,
      replied: false,
    } as any;
    await collectHandler(nextButton);

    expect(nextButton.update).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.any(Object)],
      }),
    );
    const nextPayload = nextButton.update.mock.calls[0][0] as any;
    const nextEmbed = nextPayload.embeds[0].toJSON();
    expect(String(nextEmbed.description)).toContain("<#channel-77>");
    expect(String(nextEmbed.description)).toContain("Compact Clan 1 For Page Two");
    expect(String(nextEmbed.description)).not.toContain("Very Long Clan Name Number 1");
  });

  it("normalizes edit clan tag input with/without # during reminder lookup", async () => {
    const interaction = createInteraction({
      subcommand: "edit",
      clan: "pql0289",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.findReminderSummariesByClan).toHaveBeenCalledWith({
      guildId: "guild-1",
      clanTag: "#PQL0289",
    });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "No reminders found targeting #PQL0289.",
      }),
    );
  });

  it("opens edit panel directly when reminder id is provided", async () => {
    reminderServiceMock.getReminderWithDetails.mockResolvedValueOnce({
      id: "reminder-1234abcd",
      guildId: "guild-1",
      type: ReminderType.WAR_CWL,
      channelId: "channel-55",
      isEnabled: true,
      createdByUserId: "user-1",
      updatedByUserId: "user-1",
      createdAt: new Date("2026-03-26T00:00:00.000Z"),
      updatedAt: new Date("2026-03-26T00:00:00.000Z"),
      offsetsSeconds: [3600],
      targets: [],
    });
    const interaction = createInteraction({
      subcommand: "edit",
      id: "reminder-1234abcd",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(reminderServiceMock.getReminderWithDetails.mock.calls[0]?.[0]).toEqual({
      reminderId: "reminder-1234abcd",
      guildId: "guild-1",
    });
    expect(reminderServiceMock.findReminderSummariesByClan).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ data: expect.any(Object) })],
      }),
    );
  });

  it.each([
    {
      name: "type",
      customId: "reminders:type:reminder-1",
      values: [ReminderType.RAIDS],
      method: "setReminderType",
      expected: { type: ReminderType.RAIDS },
    },
    {
      name: "channel",
      customId: "reminders:channel-here:reminder-1",
      values: undefined,
      method: "setReminderChannel",
      expected: { channelId: "channel-1" },
    },
    {
      name: "offsets",
      customId: "reminders:offsets:reminder-1",
      values: ["7200"],
      method: "replaceReminderOffsets",
      expected: { offsetsSeconds: [7200] },
    },
    {
      name: "targets",
      customId: "reminders:clans:reminder-1",
      values: [`${ReminderTargetClanType.FWA}|#PQL0289`],
      method: "replaceReminderTargetsFromEncodedValues",
      expected: { encodedValues: [`${ReminderTargetClanType.FWA}|#PQL0289`] },
    },
  ])("routes the edit-panel $name change with the interaction guild", async (testCase) => {
    const interaction = createInteraction({ subcommand: "edit", id: "reminder-1" });
    await Reminders.run({} as any, interaction as any, {} as any);
    const handler = getCollectHandler(interaction);
    const component: any = {
      isButton: () => testCase.values === undefined,
      isStringSelectMenu: () => testCase.values !== undefined,
      user: { id: "user-1" },
      customId: testCase.customId,
      channelId: "channel-1",
      values: testCase.values,
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
      replied: false,
      deferred: false,
    };

    await handler(component);

    expect(reminderServiceMock[testCase.method as keyof typeof reminderServiceMock]).toHaveBeenCalledWith({
      reminderId: "reminder-1",
      guildId: "guild-1",
      ...testCase.expected,
      actorUserId: "user-1",
    });
  });

  it("rejects edit when both id and clan are provided", async () => {
    const interaction = createInteraction({
      subcommand: "edit",
      id: "reminder-1234abcd",
      clan: "#PQL0289",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Use only one of id or clan.",
      }),
    );
  });

  it("rejects edit when neither id nor clan is provided", async () => {
    const interaction = createInteraction({
      subcommand: "edit",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Provide either reminder id or clan.",
      }),
    );
  });

  it("returns a guild-scoped not-found error for invalid reminder id lookup", async () => {
    reminderServiceMock.getReminderWithDetails.mockRejectedValueOnce(new Error("REMINDER_NOT_FOUND"));
    const interaction = createInteraction({
      subcommand: "edit",
      id: "missing-reminder",
    });

    await Reminders.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "No reminder found for id missing-reminder.",
      }),
    );
  });

  it("autocompletes reminder ids only within the current guild", async () => {
    reminderServiceMock.listReminderAutocompleteRowsForGuild.mockResolvedValue([
      {
        id: "reminder-1234abcd",
        type: ReminderType.WAR_CWL,
        channelId: "channel-55",
        isEnabled: true,
        offsetsSeconds: [3600],
        targets: [
          {
            clanTag: "#PQL0289",
            clanType: ReminderTargetClanType.FWA,
            name: "Rising Dawn",
            label: "Rising Dawn (#PQL0289) [FWA]",
          },
        ],
        value: "reminder-1234abcd",
        label: "WAR_CWL reminder-1 | 1h | Rising Dawn | enabled",
      },
    ]);
    const interaction: any = {
      guildId: "guild-1",
      options: {
        getFocused: vi.fn().mockReturnValue({ name: "id", value: "reminder" }),
      },
      respond: vi.fn().mockResolvedValue(undefined),
    };

    await Reminders.autocomplete(interaction);

    expect(reminderServiceMock.listReminderAutocompleteRowsForGuild).toHaveBeenCalledWith(
      "guild-1",
      "reminder",
    );
    expect(interaction.respond).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "WAR_CWL reminder-1 | 1h | Rising Dawn | enabled",
        value: "reminder-1234abcd",
      }),
    ]);
  });

  it("autocompletes reminder ids for reconcile/audit reminder selections", async () => {
    reminderServiceMock.listReminderAutocompleteRowsForGuild.mockResolvedValue([
      {
        id: "reminder-abc12345",
        type: ReminderType.WAR_CWL,
        channelId: "channel-55",
        isEnabled: true,
        offsetsSeconds: [3600],
        targets: [],
        value: "reminder-abc12345",
        label: "WAR_CWL reminder-abc12345 | 1h | enabled",
      },
    ]);
    const interaction: any = {
      guildId: "guild-1",
      options: {
        getFocused: vi.fn().mockReturnValue({ name: "reminder", value: "reminder" }),
      },
      respond: vi.fn().mockResolvedValue(undefined),
    };

    await Reminders.autocomplete(interaction);

    expect(reminderServiceMock.listReminderAutocompleteRowsForGuild).toHaveBeenCalledWith(
      "guild-1",
      "reminder",
    );
    expect(interaction.respond).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "WAR_CWL reminder-abc12345 | 1h | enabled",
        value: "reminder-abc12345",
      }),
    ]);
  });
});
