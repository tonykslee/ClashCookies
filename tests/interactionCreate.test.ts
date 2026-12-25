import type { ChatInputCommandInteraction, Client } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../src/Command";
import {
  buildLinkListRefreshButtonCustomId,
} from "../src/commands/Link";

type ListenerHandler = (interaction: unknown) => Promise<void>;
type CompoRun = (client: Client, interaction: ChatInputCommandInteraction, cocService: unknown) => Promise<void>;

function makeCompoSlashInteraction() {
  const interaction: any = {
    id: "interaction-1",
    commandName: "compo",
    guildId: "guild-1",
    guild: { id: "guild-1", name: "Guild One" },
    user: { id: "user-1", tag: "tester#0001" },
    deferred: false,
    replied: false,
    inGuild: () => true,
    memberPermissions: {
      has: () => false,
    },
    member: {
      roles: ["123"],
    },
    isAutocomplete: () => false,
    isButton: () => false,
    isUserSelectMenu: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => true,
    options: {
      data: [],
      getSubcommand: vi.fn(() => "place"),
      getSubcommandGroup: vi.fn(() => null),
      getString: vi.fn(() => "145k"),
    },
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    reply: vi.fn(async () => {
      interaction.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
  return interaction;
}

function makeNamedSlashInteraction(
  commandName: string,
  subcommand: string | null = null,
  visibility: string | null = null,
) {
  const interaction: any = {
    id: `${commandName}-interaction-1`,
    commandName,
    guildId: "987654321098765432",
    guild: { id: "987654321098765432", name: "Private Guild Name" },
    user: { id: "123456789012345678", tag: "private-user#0001" },
    deferred: false,
    replied: false,
    inGuild: () => true,
    memberPermissions: { has: () => false },
    member: { roles: ["123"] },
    isAutocomplete: () => false,
    isButton: () => false,
    isUserSelectMenu: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => true,
    options: {
      data: [{ name: "private-free-text", value: "must-not-be-logged" }],
      getSubcommand: vi.fn(() => subcommand),
      getSubcommandGroup: vi.fn(() => null),
      getString: vi.fn((name: string) => (name === "visibility" ? visibility : null)),
    },
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    reply: vi.fn(async () => {
      interaction.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
  return interaction;
}

function makeSyncRetrospectiveClanSelectInteraction() {
  const interaction: any = {
    id: "retrospective-interaction-1",
    customId: "sync-retro:clan:545:0",
    values: ["#CLAN"],
    guildId: "guild-1",
    guild: { id: "guild-1", name: "Guild One" },
    user: { id: "user-1", tag: "tester#0001" },
    deferred: false,
    replied: false,
    inGuild: () => true,
    memberPermissions: { has: () => false },
    member: { roles: ["123"] },
    isAutocomplete: () => false,
    isButton: () => false,
    isUserSelectMenu: () => false,
    isStringSelectMenu: () => true,
    isModalSubmit: () => false,
    isChatInputCommand: () => false,
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    reply: vi.fn(async () => {
      interaction.replied = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
  };
  return interaction;
}

async function loadInteractionHandler(runMock: ReturnType<typeof vi.fn>): Promise<{
  handler: ListenerHandler;
  restoreCommand: () => void;
}> {
  vi.stubEnv("GUILD_ID", "guild-1");
  const { Commands } = await import("../src/Commands");
  const compoCommand = Commands.find((cmd): cmd is Command => cmd.name === "compo");
  if (!compoCommand) {
    throw new Error("Could not find /compo command");
  }

  const runSpy = vi.spyOn(compoCommand, "run").mockImplementation(runMock as unknown as CompoRun);

  const { default: registerInteractionCreate } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, ListenerHandler>();
  const client = {
    on: vi.fn((event: string, callback: ListenerHandler) => {
      handlers.set(event, callback);
    }),
  } as unknown as Client;

  registerInteractionCreate(client, {} as any);

  const handler = handlers.get("interactionCreate");
  if (!handler) {
    throw new Error("interactionCreate listener was not registered");
  }

  return {
    handler,
    restoreCommand: () => {
      runSpy.mockRestore();
    },
  };
}

function makeLinkSlashInteraction(visibility?: string | null) {
  const interaction: any = {
    id: "interaction-1",
    commandName: "link",
    guildId: "guild-1",
    guild: { id: "guild-1", name: "Guild One" },
    user: { id: "user-1", tag: "tester#0001" },
    deferred: false,
    replied: false,
    inGuild: () => true,
    memberPermissions: {
      has: () => false,
    },
    member: {
      roles: ["123"],
    },
    isAutocomplete: () => false,
    isButton: () => false,
    isUserSelectMenu: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => true,
    options: {
      data: [],
      getSubcommand: vi.fn(() => "list"),
      getSubcommandGroup: vi.fn(() => null),
      getString: vi.fn((name: string) => {
        if (name === "clan-tag") return "#PQL0289";
        if (name === "visibility") return visibility ?? null;
        return null;
      }),
    },
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
  };
  const deferReply = vi.fn(async (options?: Record<string, unknown>) => {
    interaction.deferred = true;
    interaction.deferReplyOptions = options;
  });
  interaction.deferReply = deferReply;
  return { interaction, deferReply };
}

async function loadLinkInteractionHandler(runMock: ReturnType<typeof vi.fn>): Promise<{
  handler: ListenerHandler;
  restoreCommand: () => void;
}> {
  const { Commands } = await import("../src/Commands");
  const linkCommand = Commands.find((cmd): cmd is Command => cmd.name === "link");
  if (!linkCommand) {
    throw new Error("Could not find /link command");
  }

  const runSpy = vi
    .spyOn(linkCommand, "run")
    .mockImplementation(runMock as unknown as CompoRun);

  const { default: registerInteractionCreate } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, ListenerHandler>();
  const client = {
    on: vi.fn((event: string, callback: ListenerHandler) => {
      handlers.set(event, callback);
    }),
  } as unknown as Client;

  registerInteractionCreate(client, {} as any);

  const handler = handlers.get("interactionCreate");
  if (!handler) {
    throw new Error("interactionCreate listener was not registered");
  }

  return {
    handler,
    restoreCommand: () => {
      runSpy.mockRestore();
    },
  };
}

async function loadNamedInteractionHandler(
  commandName: string,
  runMock: ReturnType<typeof vi.fn>,
): Promise<{ handler: ListenerHandler; restoreCommand: () => void }> {
  vi.stubEnv("GUILD_ID", "987654321098765432");
  const { Commands } = await import("../src/Commands");
  const command = Commands.find((candidate) => candidate.name === commandName);
  if (!command) throw new Error(`Could not find /${commandName} command`);
  const runSpy = vi.spyOn(command, "run").mockImplementation(runMock as never);

  const { default: registerInteractionCreate } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, ListenerHandler>();
  const client = {
    on: vi.fn((event: string, callback: ListenerHandler) => {
      handlers.set(event, callback);
    }),
  } as unknown as Client;
  registerInteractionCreate(client, {} as any);
  const handler = handlers.get("interactionCreate");
  if (!handler) throw new Error("Interaction listener was not registered");
  return { handler, restoreCommand: () => runSpy.mockRestore() };
}

describe("interactionCreate /compo dispatcher diagnostics", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs before and after handler.run for /compo", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const runMock = vi.fn().mockResolvedValue(undefined);
    const { handler, restoreCommand } = await loadInteractionHandler(runMock as unknown as ReturnType<typeof vi.fn>);
    const interaction = makeCompoSlashInteraction();

    await handler(interaction);
    restoreCommand();

    expect(
      infoSpy.mock.calls.some((call) =>
        String(call[0] ?? "").includes("stage=compo_module_loaded"),
      ),
    ).toBe(true);
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(
      logSpy.mock.calls.some((call) =>
        String(call[0] ?? "").includes("stage=before_handler_run") &&
        String(call[0] ?? "").includes("handler=compo.run") &&
        String(call[0] ?? "").includes("runFnType=function") &&
        String(call[0] ?? "").includes("handlerKeys="),
      ),
    ).toBe(true);
    expect(
      logSpy.mock.calls.some((call) =>
        String(call[0] ?? "").includes("stage=after_handler_run") &&
        String(call[0] ?? "").includes("handler=compo.run") &&
        String(call[0] ?? "").includes("runFnType=function"),
      ),
    ).toBe(true);
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("handler_run_failed"));
  }, 30000);

  it("logs handler_run_failed when /compo throws before command checkpoints", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const runMock = vi.fn().mockRejectedValue(new Error("dispatcher boom"));
    const { handler, restoreCommand } = await loadInteractionHandler(runMock as unknown as ReturnType<typeof vi.fn>);
    const interaction = makeCompoSlashInteraction();

    await handler(interaction);
    restoreCommand();

    expect(
      errorSpy.mock.calls.some((call) =>
        String(call[0] ?? "").includes("stage=handler_run_failed") &&
        String(call[0] ?? "").includes("dispatcher boom"),
      ),
    ).toBe(true);
    expect(
      logSpy.mock.calls.some((call) =>
        String(call[0] ?? "").includes("stage=before_handler_run") &&
        String(call[0] ?? "").includes("handler=compo.run"),
      ),
    ).toBe(true);
  }, 30000);

  it("logs handler_run watchdog checkpoints while /compo stays pending", async () => {
    vi.useFakeTimers();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    let resolveRun!: () => void;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    const runMock = vi.fn().mockReturnValue(runPromise);
    const { handler, restoreCommand } = await loadInteractionHandler(runMock as unknown as ReturnType<typeof vi.fn>);
    const interaction = makeCompoSlashInteraction();

    try {
      const handlerPromise = handler(interaction);
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(3000);
      expect(
        logSpy.mock.calls.some((call) =>
          String(call[0] ?? "").includes("stage=handler_run_begin") &&
          String(call[0] ?? "").includes("handler=compo.run"),
        ),
      ).toBe(true);
      expect(
        logSpy.mock.calls.some((call) =>
          String(call[0] ?? "").includes("stage=handler_run_still_running") &&
          String(call[0] ?? "").includes("thresholdMs=3000"),
        ),
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(5000);
      expect(
        logSpy.mock.calls.some((call) =>
          String(call[0] ?? "").includes("stage=handler_run_still_running") &&
          String(call[0] ?? "").includes("thresholdMs=8000"),
        ),
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(7000);
      expect(
        logSpy.mock.calls.some((call) =>
          String(call[0] ?? "").includes("stage=handler_run_still_running") &&
          String(call[0] ?? "").includes("thresholdMs=15000"),
        ),
      ).toBe(true);

      resolveRun();
      await handlerPromise;
      restoreCommand();

      expect(
        logSpy.mock.calls.some((call) =>
          String(call[0] ?? "").includes("stage=handler_run_done") &&
          String(call[0] ?? "").includes("handler=compo.run"),
        ),
      ).toBe(true);
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("handler_run_failed"));
    } finally {
      vi.useRealTimers();
    }
  }, 30000);
});

describe("general slash command lifecycle diagnostics", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits one structured all-command outcome for /accounts without arguments or display names", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const runMock = vi.fn().mockResolvedValue(undefined);
    const { handler, restoreCommand } = await loadNamedInteractionHandler("accounts", runMock);
    await handler(makeNamedSlashInteraction("accounts"));
    restoreCommand();

    const outcomes = infoSpy.mock.calls
      .map((call) => String(call[0] ?? ""))
      .filter((line) => line.includes("stage=command_outcome"));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toContain("command=accounts");
    expect(outcomes[0]).toContain("subcommand=root");
    expect(outcomes[0]).toContain("user=123456789012345678");
    expect(outcomes[0]).toContain("guild=987654321098765432");
    expect(outcomes[0]).toContain("status=completed");
    expect(outcomes[0]).toContain("outcome=handler_completed");
    expect(outcomes[0]).toContain("durationMs=");
    expect(outcomes[0]).not.toContain("must-not-be-logged");
    expect(outcomes[0]).not.toContain("private-user");
    expect(outcomes[0]).not.toContain("Private Guild Name");
  }, 30000);

  it("keeps /accounts private by default and public only when dispatch receives explicit visibility", async () => {
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const runMock = vi.fn(async (_client, interaction: any) => {
      await interaction.deferReply();
    });
    const { handler, restoreCommand } = await loadNamedInteractionHandler("accounts", runMock);
    const selfView = makeNamedSlashInteraction("accounts");
    const publicView = makeNamedSlashInteraction("accounts", null, "public");
    const selfDeferReply = selfView.deferReply;
    const publicDeferReply = publicView.deferReply;

    await handler(selfView);
    await handler(publicView);
    restoreCommand();

    expect(selfDeferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(publicDeferReply).toHaveBeenCalledWith({ ephemeral: false });
  }, 30000);

  it("emits one structured failed outcome for /todo while retaining safe failure classification", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const runMock = vi.fn().mockRejectedValue(new Error("todo handler failed"));
    const { handler, restoreCommand } = await loadNamedInteractionHandler("todo", runMock);
    await handler(makeNamedSlashInteraction("todo"));
    restoreCommand();

    const outcomes = errorSpy.mock.calls
      .map((call) => String(call[0] ?? ""))
      .filter((line) => line.includes("stage=command_outcome"));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toContain("command=todo");
    expect(outcomes[0]).toContain("status=failed");
    expect(outcomes[0]).toContain("outcome=handler_failed");
    expect(outcomes[0]).toContain("errorCategory=");
    expect(outcomes[0]).toContain("durationMs=");
  }, 30000);
});

describe("interactionCreate retrospective clan select routing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes a valid retrospective select to its handler and stops dispatch", async () => {
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const { SyncRetrospectiveService } = await import("../src/services/SyncRetrospectiveService");
    const getBySyncNumber = vi.spyOn(SyncRetrospectiveService.prototype, "getBySyncNumber").mockResolvedValue({
      identity: { guildId: "guild-1", syncNumber: 545, syncTime: null, cycleMapped: false },
      warSummary: { clanWarCount: 1, totalStarsKnown: 1, starsCoverage: { known: 1, total: 1 } },
      missedAttacks: { missedAttacksKnownTotal: 0, coverage: { completeClans: 1, warClans: 1 } },
      fwaViolations: { violationKnownTotal: 0, coverage: { completedFwaEvaluations: 1, fwaWars: 1 } },
      readiness: { averageDeviation: null, deviationCoverage: { valid: 0, totalSnapshots: 0 } },
      fillers: { fillerKnownTotal: null, fillerCoverage: { complete: 0, totalSnapshots: 0 } },
      clans: [{
        identity: { clanTag: "#CLAN", clanName: "Detail Clan", warId: 1, matchType: "FWA", expectedOutcome: "WIN", actualOutcome: "WIN" },
        war: { stars: 1 },
        missedAttacks: { total: 0, coverageComplete: true, players: [] },
        violations: { total: 0, evaluationComplete: true, applicable: true, details: [] },
        readiness: { memberCount: null, deviationScore: null, projectionComplete: false, dataAvailable: false },
        fillers: { fillerCount: null, fillerPlayerTags: [], fillerCaptureComplete: false },
      }],
    } as any);
    const { handler } = await loadInteractionHandler(vi.fn().mockResolvedValue(undefined));
    const interaction = makeSyncRetrospectiveClanSelectInteraction();

    await handler(interaction);

    expect(getBySyncNumber).toHaveBeenCalledWith({ guildId: "guild-1", syncNumber: 545 });
    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.update).not.toHaveBeenCalled();
  }, 30000);
});

describe("interactionCreate /link list refresh button routing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes refresh buttons to the button handler and not the select handler", async () => {
    const LinkModule = await import("../src/commands/Link");
    const refreshSpy = vi
      .spyOn(LinkModule, "handleLinkListRefreshButton")
      .mockResolvedValue(undefined);
    const selectSpy = vi
      .spyOn(LinkModule, "handleLinkListSelectMenu")
      .mockResolvedValue(undefined);
    const columnsSpy = vi
      .spyOn(LinkModule, "handleLinkListColumnsSelectMenu")
      .mockResolvedValue(undefined);

    const { handler } = await loadInteractionHandler(
      vi.fn().mockResolvedValue(undefined),
    );
    const interaction = {
      customId: buildLinkListRefreshButtonCustomId(
        "111111111111111111",
        "#PQL0289",
        "discord",
      ),
      isAutocomplete: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      user: { id: "111111111111111111" },
      guildId: "guild-1",
      deferred: false,
      replied: false,
      reply: vi.fn().mockResolvedValue(undefined),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    };

    await handler(interaction as any);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(selectSpy).not.toHaveBeenCalled();
    expect(columnsSpy).not.toHaveBeenCalled();
  }, 30000);
});

describe("interactionCreate /link status page button routing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes status pagination through the button dispatcher", async () => {
    const LinkModule = await import("../src/commands/Link");
    const statusPageSpy = vi
      .spyOn(LinkModule, "handleLinkStatusPageButton")
      .mockResolvedValue(undefined);
    const { handler } = await loadInteractionHandler(vi.fn().mockResolvedValue(undefined));
    const interaction = {
      customId: "link-status-page:guild-1:111111111111111111:1",
      isAutocomplete: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      user: { id: "111111111111111111" },
      guildId: "guild-1",
      deferred: false,
      replied: false,
      reply: vi.fn().mockResolvedValue(undefined),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    };

    await handler(interaction as any);

    expect(statusPageSpy).toHaveBeenCalledWith(interaction);
  }, 30000);
});

describe("interactionCreate /link list columns select menu routing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes columns select menus to the button handler and not the clan select handler", async () => {
    const LinkModule = await import("../src/commands/Link");
    const columnsSpy = vi
      .spyOn(LinkModule, "handleLinkListColumnsSelectMenu")
      .mockResolvedValue(undefined);
    const selectSpy = vi
      .spyOn(LinkModule, "handleLinkListSelectMenu")
      .mockResolvedValue(undefined);

    const { handler } = await loadInteractionHandler(
      vi.fn().mockResolvedValue(undefined),
    );
    const interaction = {
      customId: LinkModule.buildLinkListColumnsSelectCustomIdForTest(
        "111111111111111111",
        "#PQL0289",
        "discord",
        ["townhall", "player-name"],
      ),
      isAutocomplete: () => false,
      isButton: () => false,
      isStringSelectMenu: () => true,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      user: { id: "111111111111111111" },
      guildId: "guild-1",
      deferred: false,
      replied: false,
      values: ["weight"],
      reply: vi.fn().mockResolvedValue(undefined),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    };

    await handler(interaction as any);

    expect(columnsSpy).toHaveBeenCalledTimes(1);
    expect(selectSpy).not.toHaveBeenCalled();
  }, 30000);
});

describe("interactionCreate /link visibility handling", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults /link list visibility to private when omitted", async () => {
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const runMock = vi.fn(async (_client, interaction: any) => {
      await interaction.deferReply();
    });
    const { handler, restoreCommand } = await loadLinkInteractionHandler(
      runMock as unknown as ReturnType<typeof vi.fn>,
    );
    const { interaction, deferReply } = makeLinkSlashInteraction(null);

    await handler(interaction as any);
    restoreCommand();

    expect(deferReply).toHaveBeenCalledWith({ ephemeral: true });
  }, 30000);

  it("defers publicly when /link list visibility:public is requested", async () => {
    const { CommandPermissionService } = await import("../src/services/CommandPermissionService");
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const runMock = vi.fn(async (_client, interaction: any) => {
      await interaction.deferReply();
    });
    const { handler, restoreCommand } = await loadLinkInteractionHandler(
      runMock as unknown as ReturnType<typeof vi.fn>,
    );
    const { interaction, deferReply } = makeLinkSlashInteraction("public");

    await handler(interaction as any);
    restoreCommand();

    expect(deferReply).toHaveBeenCalledWith({ ephemeral: false });
  }, 30000);
});

describe("interactionCreate /sync time FWA clan list refresh routing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes the refresh button to the sync-time FWA clan list handler", async () => {
    const SyncTimeModule = await import(
      "../src/services/SyncTimeFwaClanListViewService"
    );
    const refreshSpy = vi
      .spyOn(SyncTimeModule, "handleSyncTimeFwaClanListRefreshButton")
      .mockResolvedValue(undefined);

    const { handler } = await loadInteractionHandler();
    const interaction = {
      customId: SyncTimeModule.SYNC_TIME_FWA_CLAN_LIST_REFRESH_BUTTON_CUSTOM_ID,
      isAutocomplete: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      user: { id: "111111111111111111" },
      guildId: "guild-1",
      deferred: false,
      replied: false,
      reply: vi.fn().mockResolvedValue(undefined),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
      message: {
        id: "sync-message-1",
        edit: vi.fn().mockResolvedValue(undefined),
      },
      inGuild: () => true,
    };

    await handler(interaction as any);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
  }, 30000);
});

describe("interactionCreate global post-to-channel behavior", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("republishes visible mentions without notifying anyone", async () => {
    const { handler } = await loadInteractionHandler(
      vi.fn().mockResolvedValue(undefined),
    );
    const sentPayloads: any[] = [];
    const interaction = {
      customId: "post-channel:user-1",
      user: { id: "user-1" },
      guildId: "guild-1",
      isAutocomplete: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      deferred: false,
      replied: false,
      channel: {
        isTextBased: () => true,
        send: vi.fn(async (payload: any) => {
          sentPayloads.push(payload);
        }),
      },
      message: {
        content: "Copied mention <@USER_ID> <@&ROLE_ID> @everyone",
        embeds: [
          {
            toJSON: () => ({
              title: "Copied payload",
              description: "Embed body",
            }),
          },
        ],
      },
      reply: vi.fn().mockResolvedValue(undefined),
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    };

    await handler(interaction as any);

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toEqual({
      content: "Copied mention <@USER_ID> <@&ROLE_ID> @everyone",
      embeds: [
        {
          title: "Copied payload",
          description: "Embed body",
        },
      ],
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      ephemeral: true,
      content: "Posted to channel.",
    });
  }, 30000);

  it("routes the persistent sync leader-account namespace through the button handler", async () => {
    const { handler } = await loadInteractionHandler(
      vi.fn().mockResolvedValue(undefined),
    );
    const interaction: any = {
      customId: "sync-leaders:v1:not-a-snowflake:0",
      user: { id: "user-1" },
      guildId: "guild-1",
      guild: { id: "guild-1" },
      isAutocomplete: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      deferred: false,
      replied: false,
      deferReply: vi.fn(async () => {
        interaction.deferred = true;
      }),
      editReply: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    };

    await handler(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "This sync status button is no longer available." }),
    );
  }, 30000);
});
