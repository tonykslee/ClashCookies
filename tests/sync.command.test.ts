import { ApplicationCommandOptionType, ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { BotLogChannelService } from "../src/services/BotLogChannelService";
import { SettingsService } from "../src/services/SettingsService";
import { trackedMessageService } from "../src/services/TrackedMessageService";
import * as syncTimeFwaClanListViewService from "../src/services/SyncTimeFwaClanListViewService";
import { scheduledSyncPostService } from "../src/services/ScheduledSyncPostService";
import {
  scheduledSyncReadinessPublisherService,
  syncTimePostPublisherService,
} from "../src/services/SyncTimePostPublisherService";

const prismaMock = vi.hoisted(() => ({
  syncCycle: { findFirst: vi.fn() },
  scheduledSyncPost: { findFirst: vi.fn() },
  trackedClan: {
    findMany: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  playerLink: {
    findMany: vi.fn(),
  },
  heatMapRef: {
    findMany: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  weightInputDeferment: {
    findMany: vi.fn(),
  },
  fwaTrackedClanWarRosterMemberCurrent: {
    findMany: vi.fn(),
  },
  trackedMessage: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
  },
}));

const syncBadgeEmojis = vi.hoisted(() => [
  { code: "RR", label: "Rocky Road", name: "rr", id: "111" },
  { code: "TWC", label: "TheWiseCowboys", name: "twc", id: "222" },
  { code: "GB", label: "Gabbar", name: "gb", id: "333" },
]);
const checklistAutoPostMock = vi.hoisted(() => ({
  postForSyncTrackedMessage: vi.fn().mockResolvedValue({
    posted: 0,
    skipped: 2,
    failed: 0,
  }),
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/helper/syncBadgeEmoji", () => ({
  findSyncBadgeEmojiForClan: vi.fn(() => null),
  getSyncBadgeEmojis: vi.fn(() => syncBadgeEmojis),
}));

vi.mock("../src/services/fwa/matchChecklistAutoPostService", () => ({
  fwaMatchChecklistAutoPostService: checklistAutoPostMock,
}));

import {
  buildSyncClaimLeadersPages,
  handleDashboardStatusButton,
  Post,
  handlePostModalSubmit,
} from "../src/commands/Post";

function makeSendableChannel(input: {
  id: string;
  guildId?: string;
  type?: ChannelType;
  canSend?: boolean;
}) {
  const react = vi.fn().mockResolvedValue(undefined);
  const pin = vi.fn().mockResolvedValue(undefined);
  const fetchPinned = vi.fn().mockResolvedValue(new Map());
  const send = vi.fn().mockResolvedValue({
    id: `posted-message-${input.id}`,
    channelId: input.id,
    react,
    pin,
  });

  return {
    id: input.id,
    guildId: input.guildId ?? "guild-1",
    type: input.type ?? ChannelType.GuildText,
    isTextBased: () => true,
    permissionsFor: vi.fn().mockReturnValue({
      has: vi.fn().mockReturnValue(input.canSend ?? true),
    }),
    messages: {
      fetch: vi.fn().mockResolvedValue(null),
      fetchPinned,
    },
    send,
    react,
    pin,
    fetchPinned,
  };
}

function makeRunInteraction(input: {
  timezone: string | null;
  channel?: unknown | null;
  admin?: boolean;
  subcommandGroup?: "time" | "post" | "spin" | null;
  subcommand?: string;
  refresh?: boolean | null;
  visibility?: string | null;
}) {
  const role = {
    id: "123456789012345678",
    name: "War",
    mentionable: true,
  };
  return {
    inGuild: () => true,
    guildId: "guild-1",
    user: { id: "user-1" },
    guild: {
      id: "guild-1",
      roles: {
        fetch: vi.fn().mockResolvedValue(role),
      },
      channels: {
        cache: new Map(),
        fetch: vi.fn(),
      },
      members: {
        me: { id: "bot-1" },
      },
    },
    memberPermissions: {
      has: vi.fn().mockReturnValue(input.admin ?? true),
    },
    options: {
      getSubcommandGroup: vi.fn().mockReturnValue(
        input.subcommandGroup === undefined ? "time" : input.subcommandGroup,
      ),
      getSubcommand: vi.fn().mockReturnValue(input.subcommand ?? "post"),
      getRole: vi.fn().mockReturnValue(role),
      getBoolean: vi.fn((name: string) => {
        if (name === "refresh") return input.refresh ?? null;
        return null;
      }),
      getString: vi.fn((name: string) => {
        if (name === "timezone") return input.timezone;
        if (name === "visibility") return input.visibility ?? null;
        return null;
      }),
      getChannel: vi.fn((name: string) => {
        if (name === "channel") return input.channel ?? null;
        return null;
      }),
    },
    showModal: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    fetchReply: vi.fn().mockResolvedValue({
      id: "tracked-readiness-message",
      channelId: "channel-1",
    }),
  };
}

function makeSubmitInteraction(input: {
  timezone: string;
  role: string;
  date?: string;
  time?: string;
  currentChannel?: ReturnType<typeof makeSendableChannel>;
  destinationChannel?: ReturnType<typeof makeSendableChannel> | null;
}) {
  const currentChannel =
    input.currentChannel ??
    makeSendableChannel({
      id: "channel-1",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
  const destinationChannel = input.destinationChannel ?? currentChannel;
  const guildChannels = new Map<string, unknown>([[currentChannel.id, currentChannel]]);
  if (destinationChannel && destinationChannel.id !== currentChannel.id) {
    guildChannels.set(destinationChannel.id, destinationChannel);
  }

  return {
    customId: "post-sync-time:user-1",
    inGuild: () => true,
    guildId: "guild-1",
    channelId: currentChannel.id,
    user: { id: "user-1" },
    client: { user: { id: "bot-1" } },
    guild: {
      id: "guild-1",
      channels: {
        cache: guildChannels,
        fetch: vi.fn(async (channelId: string) => guildChannels.get(channelId) ?? null),
      },
      roles: {
        fetch: vi.fn().mockResolvedValue({
          id: input.role.replace(/^<@&|>$/g, ""),
          name: "War",
          mentionable: true,
        }),
      },
      members: {
        me: { id: "bot-1" },
      },
    },
    channel: currentChannel,
    fields: {
      getTextInputValue: vi.fn((name: string) => {
        if (name === "date") return input.date ?? "2026-06-15";
        if (name === "time") return input.time ?? "20:30";
        if (name === "timezone") return input.timezone;
        if (name === "role") return input.role;
        return "";
      }),
    },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
  };
}

function makeReusableSyncAnnouncement(input: {
  guildId: string;
  channelId: string;
  messageId: string;
  epochSeconds: number;
  roleId?: string;
}) {
  const message = {
    id: input.messageId,
    channelId: input.channelId,
    author: { bot: true },
    content: `# Sync time :gem: <t:${input.epochSeconds}:F> (<t:${input.epochSeconds}:R>)`,
  };

  return {
    message,
    tracked: {
      id: `tracked-${input.messageId}`,
      guildId: input.guildId,
      channelId: input.channelId,
      messageId: input.messageId,
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      remindAt: null,
      expiresAt: null,
      metadata: {
        syncTimeIso: new Date(input.epochSeconds * 1000).toISOString(),
        syncEpochSeconds: input.epochSeconds,
        roleId: input.roleId ?? "123456789012345678",
        clans: [
          {
            code: "RR",
            clanTag: "#PYLQ",
            clanName: "Rocky Road",
            emojiId: "111",
            emojiName: "rr",
            emojiInline: "<:rr:111>",
          },
        ],
      },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

function makeStatusMember(input: {
  admin?: boolean;
  roleIds?: string[];
}) {
  const roleIds = input.roleIds ?? [];
  return {
    permissions: {
      has: vi.fn().mockReturnValue(Boolean(input.admin)),
    },
    roles: {
      cache: {
        has: (roleId: string) => roleIds.includes(roleId),
      },
    },
  } as any;
}

function makeStatusReaction(
  emoji: { id: string | null; name: string | null },
  userIds: string[],
) {
  return {
    emoji,
    users: {
      fetch: vi.fn().mockResolvedValue(
        new Map(
          userIds.map((userId) => [
            userId,
            { id: userId, bot: false, username: `User-${userId}` },
          ]),
        ),
      ),
    },
  } as any;
}

function makeStatusInteraction(input: {
  group: "post" | "spin";
  messageId: string;
  message: any;
  membersById: Record<string, any>;
}) {
  const channel = {
    isTextBased: () => true,
    messages: {
      fetch: vi.fn().mockResolvedValue(input.message),
    },
  };
  const channelCache = new Map([["channel-1", channel]]) as any;
  channelCache.filter = (fn: (value: any) => boolean) =>
    new Map([...channelCache.entries()].filter(([, value]) => fn(value)));

  return {
    inGuild: () => true,
    guildId: "guild-1",
    guild: {
      id: "guild-1",
      channels: {
        cache: channelCache,
        fetch: vi.fn(async (channelId: string) => channelCache.get(channelId) ?? null),
      },
      members: {
        fetch: vi.fn(async (userId: string) => input.membersById[userId] ?? null),
      },
    },
    client: { user: { id: "bot-1" } },
    user: { id: "user-1" },
    options: {
      getSubcommandGroup: vi.fn().mockReturnValue(input.group),
      getSubcommand: vi.fn().mockReturnValue("status"),
      getString: vi.fn((name: string) => (name === "message-id" ? input.messageId : null)),
    },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
  };
}

function bindSyncStatusCohort(): void {
  prismaMock.trackedClan.findMany.mockResolvedValue([
    { tag: "#PYLQ", name: "Rocky Road", clanBadge: "<:rr:111>", shortName: "RR" },
    { tag: "#PYLG", name: "TheWiseCowboys", clanBadge: "<:twc:222>", shortName: "TWC" },
    { tag: "#2QG2C08UP", name: "Gabbar", clanBadge: "<:gb:333>", shortName: "GB" },
  ]);
}

describe("/sync time post command shape", () => {
  it("registers role and timezone but no destination channel on the post subcommand", () => {
    const timeGroup = Post.options?.find(
      (option) =>
        option.type === ApplicationCommandOptionType.SubcommandGroup &&
        option.name === "time",
    );
    const postSubcommand = timeGroup?.options?.find(
      (option: { name: string }) => option.name === "post",
    );
    const roleOption = postSubcommand?.options?.find(
      (option: { name: string }) => option.name === "role",
    );
    const channelOption = postSubcommand?.options?.find(
      (option: { name: string }) => option.name === "channel",
    );
    const timezoneOption = postSubcommand?.options?.find(
      (option: { name: string }) => option.name === "timezone",
    );

    expect(channelOption).toBeUndefined();
    expect(roleOption?.required).toBe(false);
    expect(timezoneOption?.required).toBe(false);
    expect(timezoneOption?.type).toBe(ApplicationCommandOptionType.String);
    expect(timezoneOption?.autocomplete).toBe(true);
  });
});

describe("/sync readiness command shape", () => {
  it("registers refresh and visibility options on the direct readiness subcommand", () => {
    const readiness = Post.options?.find(
      (option) => option.type === ApplicationCommandOptionType.Subcommand && option.name === "readiness",
    );
    const refreshOption = readiness?.options?.find((option: { name: string }) => option.name === "refresh");
    const visibilityOption = readiness?.options?.find((option: { name: string }) => option.name === "visibility");

    expect(refreshOption?.required).toBe(false);
    expect(refreshOption?.type).toBe(ApplicationCommandOptionType.Boolean);
    expect(visibilityOption?.required).toBe(false);
    expect(visibilityOption?.type).toBe(ApplicationCommandOptionType.String);
    expect(visibilityOption?.choices?.map((choice: { value: string }) => choice.value)).toEqual([
      "private",
      "public",
    ]);
  });
});

describe("/sync time post autocomplete", () => {
  it("returns IANA-only zones with curated common zones first", async () => {
    const interaction = {
      options: {
        getSubcommandGroup: vi.fn().mockReturnValue("time"),
        getSubcommand: vi.fn().mockReturnValue("post"),
        getFocused: vi.fn().mockReturnValue({ name: "timezone", value: "America" }),
      },
      respond: vi.fn().mockResolvedValue(undefined),
    };

    await Post.autocomplete?.(interaction as any);

    expect(interaction.respond).toHaveBeenCalledTimes(1);
    const choices = interaction.respond.mock.calls[0]?.[0] ?? [];
    expect(choices.slice(0, 4).map((choice: { value: string }) => choice.value)).toEqual([
      "America/New_York",
      "America/Chicago",
      "America/Denver",
      "America/Los_Angeles",
    ]);
    expect(
      choices.every(
        (choice: { value: string }) => choice.value.includes("/") && !choice.value.startsWith("Etc/"),
      ),
    ).toBe(true);
  });
});

describe("/sync post status reaction scan", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    checklistAutoPostMock.postForSyncTrackedMessage.mockResolvedValue({
      posted: 0,
      skipped: 2,
      failed: 0,
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(SettingsService.prototype, "get").mockImplementation(async (key: string) => {
      if (key === "fwa_leader_role:guild-1") return "123456789012345678";
      if (key === "command_roles:post") return null;
      if (key === "command_roles:post:sync:time") return null;
      return null;
    });
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.findFirst.mockResolvedValue(null);
    prismaMock.trackedMessage.findUnique.mockResolvedValue(null);
    prismaMock.trackedMessage.update.mockResolvedValue(undefined);
    prismaMock.trackedMessage.upsert.mockResolvedValue(undefined);
    vi.spyOn(BotLogChannelService.prototype, "getChannelIdForType").mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "fetchSyncTrackedMessageWithClaims").mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "resolveLatestActiveSyncPost").mockResolvedValue(null);
  });

  it("reports active Battle Day claims and leader eligibility even before an upcoming time is set", async () => {
    prismaMock.trackedMessage.findMany.mockResolvedValueOnce([{
      id: "epoch-1", guildId: "guild-1", messageId: "dashboard-1", channelId: "channel-1",
      status: "ACTIVE", featureType: "FWA_BATTLE_DAY_DASHBOARD", referenceId: "cycle-8",
      metadata: {
        openingCycleId: "cycle-8", openingSyncNumber: 8, openedAtIso: "2026-06-15T02:00:00.000Z",
        clans: [{ clanTag: "#PYPY", code: "RR", label: "Rocky Road", emojiInline: "<:rr:111>", emojiId: "111", emojiName: "rr" }],
      },
      claims: [{ userId: "admin-user", clanTag: "PYPY" }, { userId: "other", clanTag: "PYPY" }],
    }]);
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message: null,
      membersById: {
        "admin-user": makeStatusMember({ admin: true }),
        other: makeStatusMember({}),
      },
    });
    await Post.run({} as any, interaction as any, {} as any);
    const payload = interaction.editReply.mock.calls[0]?.[0];
    const description = payload.embeds[0].toJSON().description;
    expect(description).toContain("active Battle Day dashboard");
    expect(description).toContain("Claimed: **1/1**");
    expect(description).toContain("<@admin-user> | non-leader: <@other>");
    expect(description).not.toContain("<t:");
    expect(description).not.toContain("discord.com/channels");
  });

  it("scans live reactions without tracked metadata and classifies claimed, unclaimed, and unavailable users", async () => {
    bindSyncStatusCohort();
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: {
        cache: new Map([
          [
            "rr",
            makeStatusReaction({ id: "111", name: "rr" }, ["admin-user", "nonleader-user"]),
          ],
          ["twc", makeStatusReaction({ id: "222", name: "twc" }, ["leader-user"])],
          ["gb", makeStatusReaction({ id: "333", name: "gb" }, ["only-nonleader-user"])],
          ["zzz", makeStatusReaction({ id: null, name: "💤" }, ["unavailable-user"])],
        ]),
      },
    };
    const membersById = {
      "admin-user": makeStatusMember({ admin: true }),
      "leader-user": makeStatusMember({ roleIds: ["123456789012345678"] }),
      "nonleader-user": makeStatusMember({}),
      "only-nonleader-user": makeStatusMember({}),
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: message.id,
      message,
      membersById,
    });

    await Post.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(trackedMessageService.fetchSyncTrackedMessageWithClaims).not.toHaveBeenCalled();
    const payload = interaction.editReply.mock.calls
      .map((call) => call[0])
      .find((value) => value && typeof value === "object" && "embeds" in value) as any;
    expect(payload).toBeTruthy();
    const embed = payload.embeds[0].toJSON() as any;
    expect(embed.title).toBe("Sync Claim Status");
    expect(embed.description).toContain("Claimed: **2/3**");
    expect(embed.description).toContain("Unavailable (\u{1F4A4}): **1**");
    expect(embed.description).toContain("\u{1F4A4} <@unavailable-user>");
    expect(embed.description).toContain("- <:rr:111> **RR** (Rocky Road) - <@admin-user> | non-leader: <@nonleader-user>");
    expect(embed.description).toContain("- <:twc:222> **TWC** (TheWiseCowboys) - <@leader-user>");
    expect(embed.description).toContain(
      "- <:gb:333> **GB** (Gabbar) (only non-leader: <@only-nonleader-user>)",
    );
    expect(embed.description).toContain("**Claimed Clans**");
    expect(embed.description).toContain("**Unclaimed Clans**");
    expect(embed.footer.text).toContain("Leader eligibility:");
  });

  it("adds an owner-only lazy leadership view using persisted links and caches the lookup", async () => {
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: {
        cache: new Map([["rr", makeStatusReaction({ id: "111", name: "rr" }, ["111111111111111111"])]]),
      },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: message.id,
      message,
      membersById: { "111111111111111111": makeStatusMember({ admin: true }) },
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP", name: "Rocky Road", clanBadge: "<:rr:111>", shortName: "RR" },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#2QG2C08UQ",
        playerName: "Co*Leader",
        role: "coLeader",
        sourceSyncedAt: new Date("2026-10-23T12:00:00.000Z"),
      },
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#2QG2C08UR",
        playerName: "Leader*One",
        role: "leader",
        sourceSyncedAt: new Date("2026-10-23T12:00:00.000Z"),
      },
    ]);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#2QG2C08UQ", discordUserId: "111111111111111111" },
      { playerTag: "#2QG2C08UR", discordUserId: "111111111111111111" },
    ]);

    const collector = { on: vi.fn() };
    const reply = { createMessageComponentCollector: vi.fn().mockReturnValue(collector) };
    interaction.editReply.mockResolvedValue(reply);
    const handlers = new Map<string, (button: any) => Promise<void>>();
    const endHandlers: Array<() => Promise<void>> = [];
    collector.on.mockImplementation((event: string, handler: any) => {
      if (event === "collect") handlers.set(event, handler);
      if (event === "end") endHandlers.push(handler);
    });

    await Post.run({} as any, interaction as any, {} as any);

    const initialPayload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(initialPayload.components[0].components[0].data.label).toBe("Leaders");
    expect(prismaMock.fwaClanMemberCurrent.findMany).not.toHaveBeenCalled();

    const button = {
      customId: "sync-claim-leaders:user-1:toggle",
      user: { id: "user-1" },
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    };
    await handlers.get("collect")?.(button);

    const leadersPayload = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    const leadersDescription = leadersPayload.embeds[0].toJSON().description;
    expect(leadersDescription).toContain("**Claimed Clans**");
    expect(leadersDescription).toContain("<@111111111111111111>");
    expect(leadersDescription).toContain("Co\\*Leader");
    expect(leadersDescription).toContain("👑 Leader\\*One");
    expect(leadersDescription).not.toContain("#2QG2C08UQ");
    expect(leadersDescription).not.toContain("#2QG2C08UR");
    expect(leadersDescription).not.toContain("roster persisted");
    expect(leadersPayload.components[0].components[0].data.label).toBe("Back to Status");
    expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.playerLink.findMany).toHaveBeenCalledTimes(1);
    expect(leadersPayload.allowedMentions).toEqual({ parse: [] });

    await handlers.get("collect")?.(button);
    expect(interaction.editReply.mock.calls.at(-1)?.[0].embeds[0].toJSON().title).toBe(
      "Sync Claim Status",
    );
    expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.playerLink.findMany).toHaveBeenCalledTimes(1);

    const collectorOptions = reply.createMessageComponentCollector.mock.calls[0][0];
    expect(collectorOptions.filter({ user: { id: "user-1" }, customId: "sync-claim-leaders:user-1:toggle" })).toBe(true);
    expect(collectorOptions.filter({ user: { id: "other-user" }, customId: "sync-claim-leaders:user-1:toggle" })).toBe(false);
    expect(collectorOptions.filter({ user: { id: "user-1" }, customId: "other-prefix:toggle" })).toBe(false);
    await endHandlers[0]?.();
    expect(interaction.editReply.mock.calls.at(-1)?.[0]).toEqual({ components: [] });
  });

  it("uses leadership-specific fallback wording for empty and unavailable rosters", () => {
    const makeClaim = (clanTag: string, code: string, label: string, userId: string) => ({
      badge: {
        clanTag,
        code,
        label,
        reactionIdentifier: code,
        emojiInline: `<:${code.toLowerCase()}:111>`,
        id: "111",
        name: code.toLowerCase(),
        matchEmojiIds: ["111"],
        matchEmojiNames: [code.toLowerCase()],
      },
      claimedUserIds: [userId],
      nonLeaderUserIds: [],
    });
    const userId = "111111111111111111";
    const claims = [
      makeClaim("#2QG2C08UP", "RR", "Rocky Road", userId),
      makeClaim("#2QG2C08UQ", "TWC", "TheWiseCowboys", userId),
    ];
    const pages = buildSyncClaimLeadersPages({ claimedClans: claims } as any, {
      entries: [
        {
          clanTag: "#2QG2C08UP",
          discordUserId: userId,
          rosterAvailable: true,
          observedAt: null,
          accounts: [],
        },
        {
          clanTag: "#2QG2C08UQ",
          discordUserId: userId,
          rosterAvailable: false,
          observedAt: null,
          accounts: [],
        },
      ],
    });

    expect(pages.join("\n")).toContain("(no linked leader/co-leader found)");
    expect(pages.join("\n")).toContain("(leadership roster unavailable)");
  });

  it("keeps large leadership pages bounded, clan-labelled, and lossless", () => {
    const allowedTagCharacters = "PYLQGRJCUV0289";
    const encodeTagSuffix = (value: number) => {
      let suffix = "";
      do {
        suffix = allowedTagCharacters[value % allowedTagCharacters.length] + suffix;
        value = Math.floor(value / allowedTagCharacters.length);
      } while (value > 0);
      return suffix.padStart(4, "P");
    };
    const makeClaim = (clanTag: string, code: string, label: string, count: number, offset = 0) => ({
      badge: {
        clanTag,
        code,
        label,
        reactionIdentifier: code,
        emojiInline: `<:${code.toLowerCase()}:111>`,
        id: "111",
        name: code.toLowerCase(),
        matchEmojiIds: ["111"],
        matchEmojiNames: [code.toLowerCase()],
      },
      claimedUserIds: Array.from({ length: count }, (_, index) =>
        `1111111111111${String(index + offset).padStart(5, "0")}`,
      ),
      nonLeaderUserIds: [],
    });
    const claims = [makeClaim("#2QG2C08UP", "RR", "Rocky Road", 140)];
    const lookupEntries = claims.flatMap((claim) => claim.claimedUserIds.map((discordUserId, index) => ({
      clanTag: claim.badge.clanTag,
      discordUserId,
      rosterAvailable: true,
      observedAt: new Date("2026-10-23T12:00:00.000Z"),
      accounts: [{
        clanTag: claim.badge.clanTag,
        discordUserId,
        playerTag: `#2QG${encodeTagSuffix(index)}`,
        playerName: `Co-Leader ${index}`,
        role: "coLeader" as const,
      }],
    })));

    const pages = buildSyncClaimLeadersPages({ claimedClans: claims } as any, { entries: lookupEntries });

    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((page) => page.length <= 3900)).toBe(true);
    expect(pages.every((page) => page.includes("**RR** (Rocky Road)"))).toBe(true);
    expect(pages.every((page) => page.trim() !== "**Claimed Clans**")).toBe(true);
    const mentions = pages.flatMap((page) => [...page.matchAll(/<@(\d{18})>/g)].map((match) => match[1]));
    expect(mentions).toHaveLength(140);
    expect(new Set(mentions)).toHaveLength(140);
    for (let index = 0; index < 140; index += 1) {
      expect(pages.join("\n")).toContain(`Co\\-Leader ${index}`);
    }
  });

  it("keeps multiple clans labelled across page boundaries without dropping or duplicating claimants", () => {
    const makeClaim = (clanTag: string, code: string, label: string, start: number) => ({
      badge: {
        clanTag,
        code,
        label,
        reactionIdentifier: code,
        emojiInline: `<:${code.toLowerCase()}:111>`,
        id: "111",
        name: code.toLowerCase(),
        matchEmojiIds: ["111"],
        matchEmojiNames: [code.toLowerCase()],
      },
      claimedUserIds: Array.from({ length: 70 }, (_, index) =>
        `2222222222222${String(start + index).padStart(5, "0")}`,
      ),
      nonLeaderUserIds: [],
    });
    const claims = [
      makeClaim("#2QG2C08UP", "RR", "Rocky Road", 0),
      makeClaim("#2QG2C08UQ", "TWC", "TheWiseCowboys", 70),
    ];
    const entries = claims.flatMap((claim) => claim.claimedUserIds.map((discordUserId, index) => ({
      clanTag: claim.badge.clanTag,
      discordUserId,
      rosterAvailable: true,
      observedAt: null,
      accounts: [{
        clanTag: claim.badge.clanTag,
        discordUserId,
        playerTag: "#2QG2C08UR",
        playerName: `${claim.badge.code} Player ${index}`,
        role: "coLeader" as const,
      }],
    })));

    const pages = buildSyncClaimLeadersPages({ claimedClans: claims } as any, { entries });

    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((page) => page.length <= 3900)).toBe(true);
    expect(pages.some((page) => page.includes("**RR** (Rocky Road)"))).toBe(true);
    expect(pages.some((page) => page.includes("**TWC** (TheWiseCowboys)"))).toBe(true);
    const mentions = pages.flatMap((page) => [...page.matchAll(/<@(\d{18})>/g)].map((match) => match[1]));
    expect(mentions).toHaveLength(140);
    expect(new Set(mentions)).toHaveLength(140);
    expect(pages.every((page) =>
      page.includes("**RR** (Rocky Road)") || page.includes("**TWC** (TheWiseCowboys)")
    )).toBe(true);
  });

  it("defaults /sync post status to the newest authoritative active sync announcement", async () => {
    bindSyncStatusCohort();
    const syncMessage = {
      id: "sync-message-b",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: {
        cache: new Map(),
      },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message: syncMessage,
      membersById: {},
    });

    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
      id: "tracked-b",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: syncMessage.id,
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      remindAt: null,
      expiresAt: null,
      metadata: {
        syncTimeIso: "2026-03-19T15:30:00.000Z",
        syncEpochSeconds: 1773934200,
        roleId: "456",
        clans: [
          {
            code: "RR",
            clanTag: "#PYLQ",
            clanName: "Rocky Road",
            emojiId: "111",
            emojiName: "rr",
            emojiInline: "<:rr:111>",
          },
        ],
      },
      claims: [],
    } as any);
    vi.mocked(trackedMessageService.fetchSyncTrackedMessageWithClaims).mockResolvedValueOnce({
      id: "tracked-b",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: syncMessage.id,
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      remindAt: null,
      expiresAt: null,
      metadata: {
        syncTimeIso: "2026-03-19T15:30:00.000Z",
        syncEpochSeconds: 1773934200,
        roleId: "456",
        clans: [
          {
            code: "RR",
            clanTag: "#PYLQ",
            clanName: "Rocky Road",
            emojiId: "111",
            emojiName: "rr",
            emojiInline: "<:rr:111>",
          },
        ],
      },
      claims: [],
    } as any);

    await Post.run({} as any, interaction as any, {} as any);

    expect(trackedMessageService.resolveLatestActiveSyncPost).toHaveBeenCalledWith("guild-1");
    expect(trackedMessageService.fetchSyncTrackedMessageWithClaims).not.toHaveBeenCalled();
    const payload = interaction.editReply.mock.calls
      .map((call) => call[0])
      .find((value) => value && typeof value === "object" && "embeds" in value) as any;
    expect(payload.embeds[0].toJSON().title).toBe("Sync Claim Status");
  });

  it("defaults /sync spin status to the newest authoritative active sync announcement", async () => {
    const syncMessage = {
      id: "sync-message-b",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: {
        cache: new Map(),
      },
    };
    const interaction = makeStatusInteraction({
      group: "spin",
      messageId: "",
      message: syncMessage,
      membersById: {},
    });

    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
      id: "tracked-b",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: syncMessage.id,
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      remindAt: null,
      expiresAt: null,
      metadata: {
        syncTimeIso: "2026-03-19T15:30:00.000Z",
        syncEpochSeconds: 1773934200,
        roleId: "456",
        clans: [
          {
            code: "RR",
            clanTag: "#PYLQ",
            clanName: "Rocky Road",
            emojiId: "111",
            emojiName: "rr",
            emojiInline: "<:rr:111>",
          },
        ],
      },
      claims: [],
    } as any);
    const fetchTrackedSpy = vi.mocked(trackedMessageService.fetchSyncTrackedMessageWithClaims);
    fetchTrackedSpy.mockReset();
    fetchTrackedSpy.mockResolvedValue({
      id: "tracked-b",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: syncMessage.id,
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      remindAt: null,
      expiresAt: null,
      metadata: {
        syncTimeIso: "2026-03-19T15:30:00.000Z",
        syncEpochSeconds: 1773934200,
        roleId: "456",
        clans: [
          {
            code: "RR",
            clanTag: "#PYLQ",
            clanName: "Rocky Road",
            emojiId: "111",
            emojiName: "rr",
            emojiInline: "<:rr:111>",
          },
        ],
      },
      claims: [],
    } as any);
    prismaMock.trackedMessage.findUnique.mockResolvedValue({
      id: "tracked-b",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: syncMessage.id,
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      expiresAt: null,
      metadata: {
        syncTimeIso: "2026-03-19T15:30:00.000Z",
        syncEpochSeconds: 1773934200,
        roleId: "456",
        clans: [
          {
            code: "RR",
            clanTag: "#PYLQ",
            clanName: "Rocky Road",
            emojiId: "111",
            emojiName: "rr",
            emojiInline: "<:rr:111>",
          },
        ],
      },
    } as any);
    prismaMock.trackedMessage.findFirst.mockResolvedValue({ messageId: syncMessage.id });
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      {
        id: "tracked-b",
        guildId: "guild-1",
        channelId: "channel-1",
        messageId: syncMessage.id,
        featureType: "SYNC_TIME_POST",
        status: "ACTIVE",
        referenceId: null,
        expiresAt: null,
        metadata: {
          syncTimeIso: "2026-03-19T15:30:00.000Z",
          syncEpochSeconds: 1773934200,
          roleId: "456",
          clans: [
            {
              code: "RR",
              clanTag: "#PYLQ",
              clanName: "Rocky Road",
              emojiId: "111",
              emojiName: "rr",
              emojiInline: "<:rr:111>",
            },
          ],
        },
        claims: [],
      },
    ]);

    await Post.run({} as any, interaction as any, {} as any);

    expect(trackedMessageService.resolveLatestActiveSyncPost).toHaveBeenCalledWith("guild-1");
    expect(fetchTrackedSpy).not.toHaveBeenCalled();
    const payload = interaction.editReply.mock.calls
      .map((call) => call[0])
      .find((value) => value && typeof value === "object" && "embeds" in value) as any;
    expect(payload.embeds[0].toJSON().title).toBe("Sync Spin Status");
  });

  it("keeps an active root with a passed expiration excluded from automatic lookup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-19T16:00:00.000Z"));
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    const root = {
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: message.id,
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      expiresAt: new Date("2026-03-19T15:59:00.000Z"),
    };
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(root as any);
    const channel = interaction.guild.channels.cache.get("channel-1") as any;

    await Post.run({} as any, interaction as any, {} as any);

    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("tracked announcement has expired"),
    );
    expect(root.status).toBe("ACTIVE");
    vi.useRealTimers();
  });

  it("does not use an expired saved-pointer target when no active root exists", async () => {
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    const pointerChannelId = "123456789012345679";
    interaction.guild.channels.cache.set(
      pointerChannelId,
      interaction.guild.channels.cache.get("channel-1"),
    );
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(null);
    vi.mocked(SettingsService.prototype.get).mockImplementation(async (key: string) =>
      key === "active_sync_post:guild-1"
        ? JSON.stringify({ channelId: pointerChannelId, messageId: message.id })
        : null,
    );
    const expiredPointerTarget = {
      guildId: "guild-1",
      channelId: pointerChannelId,
      messageId: message.id,
      featureType: "SYNC_TIME_POST",
      status: "EXPIRED",
      referenceId: null,
      expiresAt: new Date("2026-03-19T15:59:00.000Z"),
    };
    vi.mocked(trackedMessageService.fetchSyncTrackedMessageWithClaims).mockResolvedValueOnce(
      expiredPointerTarget as any,
    );
    const channel = interaction.guild.channels.cache.get("channel-1") as any;

    await Post.run({} as any, interaction as any, {} as any);

    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(expiredPointerTarget.status).toBe("EXPIRED");
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("tracked announcement has expired"),
    );
  });

  it("preserves tracking after a temporary automatic Discord fetch error", async () => {
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
      ...message,
      messageId: message.id,
      guildId: "guild-1",
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      expiresAt: null,
    } as any);
    interaction.guild.channels.fetch.mockRejectedValueOnce(new Error("temporary Discord outage"));
    const markDeleted = vi
      .spyOn(trackedMessageService, "markMessageDeleted")
      .mockResolvedValue(undefined);

    await Post.run({} as any, interaction as any, {} as any);

    expect(markDeleted).not.toHaveBeenCalled();
    expect(interaction.guild.channels.fetch).toHaveBeenCalledWith("channel-1");
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Discord could not make it available right now"),
    );
  });

  it("preserves tracking when automatic lookup lacks Discord permissions", async () => {
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
      ...message,
      messageId: message.id,
      guildId: "guild-1",
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      expiresAt: null,
    } as any);
    const channel = interaction.guild.channels.cache.get("channel-1") as any;
    channel.messages.fetch.mockRejectedValueOnce({ code: 50013, status: 403 });
    const markDeleted = vi
      .spyOn(trackedMessageService, "markMessageDeleted")
      .mockResolvedValue(undefined);

    await Post.run({} as any, interaction as any, {} as any);

    expect(markDeleted).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Check the bot's channel permissions"),
    );
  });

  it("does not delete tracking when the fetched message has an invalid format", async () => {
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "This is not a sync-time announcement",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
      ...message,
      messageId: message.id,
      guildId: "guild-1",
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      expiresAt: null,
    } as any);
    const markDeleted = vi
      .spyOn(trackedMessageService, "markMessageDeleted")
      .mockResolvedValue(undefined);

    await Post.run({} as any, interaction as any, {} as any);

    expect(markDeleted).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("message format is not recognized"),
    );
  });

  it("does not revive a stale saved pointer to a replaced sync post", async () => {
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    const pointerChannelId = "123456789012345679";
    interaction.guild.channels.cache.set(pointerChannelId, interaction.guild.channels.cache.get("channel-1"));
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(null);
    vi.mocked(SettingsService.prototype.get).mockImplementation(async (key: string) =>
      key === "active_sync_post:guild-1"
        ? JSON.stringify({ channelId: pointerChannelId, messageId: message.id })
        : null,
    );
    vi.mocked(trackedMessageService.fetchSyncTrackedMessageWithClaims).mockResolvedValueOnce({
      guildId: "guild-1",
      channelId: pointerChannelId,
      messageId: message.id,
      featureType: "SYNC_TIME_POST",
      status: "REPLACED",
      referenceId: null,
      expiresAt: null,
    } as any);
    const channel = interaction.guild.channels.cache.get("channel-1") as any;

    await Post.run({} as any, interaction as any, {} as any);

    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("No active tracked sync-time announcement"),
    );
  });

  it("uses a valid saved pointer only when no active root exists", async () => {
    bindSyncStatusCohort();
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    const pointerChannelId = "123456789012345679";
    const channel = interaction.guild.channels.cache.get("channel-1") as any;
    interaction.guild.channels.cache.set(pointerChannelId, channel);
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(null);
    vi.mocked(SettingsService.prototype.get).mockImplementation(async (key: string) =>
      key === "active_sync_post:guild-1"
        ? JSON.stringify({ channelId: pointerChannelId, messageId: message.id })
        : null,
    );
    vi.mocked(trackedMessageService.fetchSyncTrackedMessageWithClaims).mockResolvedValueOnce(null);

    await Post.run({} as any, interaction as any, {} as any);

    expect(channel.messages.fetch).toHaveBeenCalledWith(message.id);
    const payload = interaction.editReply.mock.calls
      .map((call) => call[0])
      .find((value) => value && typeof value === "object" && "embeds" in value) as any;
    expect(payload.embeds[0].toJSON().title).toBe("Sync Claim Status");
  });

  it.each([10008, "10008"])(
    "marks only a definitively missing automatic message as deleted for code %s",
    async (code) => {
      const message = {
        id: "123456789012345678",
        channelId: "channel-1",
        author: { bot: true },
        content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
        reactions: { cache: new Map() },
      };
      const interaction = makeStatusInteraction({
        group: "post",
        messageId: "",
        message,
        membersById: {},
      });
      vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
        ...message,
        messageId: message.id,
        guildId: "guild-1",
        featureType: "SYNC_TIME_POST",
        status: "ACTIVE",
        referenceId: null,
        expiresAt: null,
      } as any);
      const channel = interaction.guild.channels.cache.get("channel-1") as any;
      channel.messages.fetch.mockRejectedValueOnce({ code, status: 404 });
      const markDeleted = vi
        .spyOn(trackedMessageService, "markMessageDeleted")
        .mockResolvedValue(undefined);

      await Post.run({} as any, interaction as any, {} as any);

      expect(markDeleted).toHaveBeenCalledWith(message.id);
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.stringContaining("tracked as missing or deleted"),
      );
    },
  );

  it.each([
    ["Unknown Channel", { code: 10003, status: 404 }],
    ["generic HTTP 404", { status: 404 }],
  ])("preserves tracking for %s automatic lookup failures", async (_label, error) => {
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
      ...message,
      messageId: message.id,
      guildId: "guild-1",
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      expiresAt: null,
    } as any);
    const channel = interaction.guild.channels.cache.get("channel-1") as any;
    channel.messages.fetch.mockRejectedValueOnce(error);
    const markDeleted = vi
      .spyOn(trackedMessageService, "markMessageDeleted")
      .mockResolvedValue(undefined);

    await Post.run({} as any, interaction as any, {} as any);

    expect(markDeleted).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Discord could not make it available right now"),
    );
  });

  it("does not let a transient status lookup failure suppress the scheduled sync status post", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-19T15:15:00.000Z"));

    const root = {
      id: "tracked-root-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "123456789012345678",
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      remindAt: new Date("2026-03-19T15:25:00.000Z"),
      expiresAt: new Date("2026-03-19T17:30:00.000Z"),
      metadata: {
        syncTimeIso: "2026-03-19T15:30:00.000Z",
        syncEpochSeconds: 1773934200,
        roleId: "456",
        reminderSentAt: null,
        clans: [
          {
            code: "RR",
            clanTag: "#PYLQ",
            clanName: "Rocky Road",
            emojiId: "111",
            emojiName: "rr",
            emojiInline: "<:rr:111>",
          },
        ],
      },
      claims: [],
    };
    let child: any = null;
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockImplementation(
      async (guildId: string) => (guildId === root.guildId && root.status === "ACTIVE" ? root : null) as any,
    );
    vi.mocked(trackedMessageService.fetchSyncTrackedMessageWithClaims).mockImplementation(
      async (messageId: string) => (messageId === root.messageId ? root : child),
    );
    const markDeleted = vi
      .spyOn(trackedMessageService, "markMessageDeleted")
      .mockImplementation(async (messageId: string) => {
        if (messageId === root.messageId) root.status = "DELETED";
      });

    const message = {
      id: root.messageId,
      channelId: root.channelId,
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    const sourceChannel = interaction.guild.channels.cache.get(root.channelId) as any;
    sourceChannel.messages.fetch.mockRejectedValueOnce(new Error("temporary Discord outage"));

    await Post.run({} as any, interaction as any, {} as any);

    expect(markDeleted).not.toHaveBeenCalled();
    expect(root.status).toBe("ACTIVE");
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Discord could not make it available right now"),
    );

    prismaMock.trackedMessage.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.OR) return [root];
      if (
        where?.status === "ACTIVE" &&
        where?.referenceId === null &&
        root.status === "ACTIVE" &&
        root.remindAt <= new Date()
      ) {
        return [root];
      }
      return [];
    });
    prismaMock.trackedMessage.findFirst.mockImplementation(async ({ where }: any) =>
      where?.referenceId === null ? { messageId: root.messageId } : null,
    );
    prismaMock.trackedMessage.findUnique.mockResolvedValue(root);
    prismaMock.trackedMessage.update.mockImplementation(async ({ data }: any) => {
      root.metadata = { ...root.metadata, ...(data?.metadata ?? {}) };
      return root;
    });
    prismaMock.trackedMessage.upsert.mockImplementation(async ({ create }: any) => {
      child = { ...create };
      return child;
    });
    const statusSend = vi.fn().mockResolvedValue({
      id: "123456789012345679",
      react: vi.fn().mockResolvedValue(undefined),
    });
    const client = {
      guilds: {
        fetch: vi.fn().mockResolvedValue({
          channels: {
            fetch: vi.fn().mockResolvedValue({
              isTextBased: () => true,
              send: statusSend,
            }),
          },
        }),
      },
      users: {
        fetch: vi.fn().mockResolvedValue(null),
      },
    } as any;

    vi.setSystemTime(new Date("2026-03-19T15:25:00.000Z"));
    const posted = await trackedMessageService.processDueSyncReminders(client);

    expect(posted).toBe(1);
    expect(root.status).toBe("ACTIVE");
    expect(statusSend).toHaveBeenCalledTimes(1);
    expect(child).toMatchObject({
      messageId: "123456789012345679",
      status: "ACTIVE",
      referenceId: root.messageId,
    });
    vi.useRealTimers();
  });

  it("keeps automatic lookup isolated to the interaction guild", async () => {
    const message = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
      reactions: { cache: new Map() },
    };
    const interaction = makeStatusInteraction({
      group: "post",
      messageId: "",
      message,
      membersById: {},
    });
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce({
      ...message,
      messageId: message.id,
      guildId: "guild-2",
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      expiresAt: null,
    } as any);
    const channel = interaction.guild.channels.cache.get("channel-1") as any;

    await Post.run({} as any, interaction as any, {} as any);

    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("No active tracked sync-time announcement"),
    );
  });
});

describe("/sync status command shape", () => {
  it("registers post and spin status subcommands with message-id options", () => {
    const postGroup = Post.options?.find(
      (option) =>
        option.type === ApplicationCommandOptionType.SubcommandGroup &&
        option.name === "post",
    );
    const spinGroup = Post.options?.find(
      (option) =>
        option.type === ApplicationCommandOptionType.SubcommandGroup &&
        option.name === "spin",
    );
    const postStatusSubcommand = postGroup?.options?.find(
      (option: { name: string }) => option.name === "status",
    );
    const spinStatusSubcommand = spinGroup?.options?.find(
      (option: { name: string }) => option.name === "status",
    );

    expect(postStatusSubcommand?.options?.find((option: { name: string }) => option.name === "message-id")?.required).toBe(false);
    expect(spinStatusSubcommand?.options?.find((option: { name: string }) => option.name === "message-id")?.required).toBe(false);
  });
});

describe("/sync time post modal seed", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId").mockResolvedValue(null);
    vi.spyOn(SettingsService.prototype, "set").mockResolvedValue(undefined);
    vi.spyOn(trackedMessageService, "createSyncTimeTrackedMessage").mockResolvedValue(undefined);
  });

  it("prefills timezone from the slash arg when provided", async () => {
    vi.spyOn(SettingsService.prototype, "get").mockImplementation(async (key: string) => {
      if (key.startsWith("user_timezone:")) return null;
      if (key.startsWith("guild_sync_role:")) return null;
      if (key.startsWith("fwa_leader_role:")) return null;
      return null;
    });

    const interaction = makeRunInteraction({ timezone: "America/Los_Angeles" });

    await Post.run({} as any, interaction as any, {} as any);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = interaction.showModal.mock.calls[0]?.[0].toJSON() as any;
    expect(modal.components[2].components[0].value).toBe("America/Los_Angeles");
  });

  it("keeps the remembered timezone when the slash arg is omitted", async () => {
    vi.spyOn(SettingsService.prototype, "get").mockImplementation(async (key: string) => {
      if (key.startsWith("user_timezone:")) return "America/Chicago";
      if (key.startsWith("guild_sync_role:")) return null;
      if (key.startsWith("fwa_leader_role:")) return null;
      return null;
    });

    const interaction = makeRunInteraction({ timezone: null });

    await Post.run({} as any, interaction as any, {} as any);

    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    const modal = interaction.showModal.mock.calls[0]?.[0].toJSON() as any;
    expect(modal.components[2].components[0].value).toBe("America/Chicago");
  });

  it("formats a midnight modal default with 00-23 hour semantics", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-23T20:00:00.000Z"));
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);

    const interaction = makeRunInteraction({ timezone: "America/Los_Angeles" });

    await Post.run({} as any, interaction as any, {} as any);

    const modal = interaction.showModal.mock.calls[0]?.[0].toJSON() as any;
    expect(modal.components[0].components[0].value).toBe("2026-11-24");
    expect(modal.components[1].components[0].value).toBe("00:00");
  });

  it("does not read a destination channel option before opening the modal", async () => {
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    const interaction = makeRunInteraction({ timezone: null });

    await Post.run({} as any, interaction as any, {} as any);

    expect(interaction.options.getChannel).not.toHaveBeenCalled();
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
  });
});

describe("/sync readiness direct post", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    vi.spyOn(
      trackedMessageService,
      "replacePriorSyncReadinessTrackedMessagesForGuildAndCreate",
    ).mockResolvedValue(0);
    vi.spyOn(syncTimeFwaClanListViewService, "refreshTrackedClanReadinessState").mockResolvedValue({
      trackedClanCount: 0,
      syncAllFailedClanTags: [],
      currentMemberFailedClanTags: [],
    });
  });

  it("posts a private readiness dashboard without a tracked message row or refresh button", async () => {
    const interaction = makeRunInteraction({
      timezone: null,
      subcommandGroup: null,
      subcommand: "readiness",
      refresh: false,
      visibility: "private",
    });

    await Post.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(String(payload.content ?? "")).toBe("# FWA readiness");
    expect(payload.embeds).toHaveLength(1);
    expect(payload.components).toHaveLength(0);
    expect(
      trackedMessageService.replacePriorSyncReadinessTrackedMessagesForGuildAndCreate,
    ).not.toHaveBeenCalled();
  });

  it("posts a public readiness dashboard with a public response", async () => {
    const interaction = makeRunInteraction({
      timezone: null,
      subcommandGroup: null,
      subcommand: "readiness",
      refresh: false,
      visibility: "public",
    });

    await Post.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: false });
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload.components).toHaveLength(1);
    expect(
      trackedMessageService.replacePriorSyncReadinessTrackedMessagesForGuildAndCreate,
    ).toHaveBeenCalledTimes(1);
  });

  it("forces a readiness refresh before rendering when refresh:true is supplied", async () => {
    const refreshSpy = vi.spyOn(
      syncTimeFwaClanListViewService,
      "refreshTrackedClanReadinessState",
    );
    const interaction = makeRunInteraction({
      timezone: null,
      subcommandGroup: null,
      subcommand: "readiness",
      refresh: true,
      visibility: "private",
    });

    await Post.run({} as any, interaction as any, {} as any);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).toHaveBeenCalledWith({ guildId: "guild-1" });
  });

  it("returns a clear error when a forced readiness refresh fails", async () => {
    vi.spyOn(syncTimeFwaClanListViewService, "refreshTrackedClanReadinessState").mockRejectedValueOnce(
      new Error("boom"),
    );
    const interaction = makeRunInteraction({
      timezone: null,
      subcommandGroup: null,
      subcommand: "readiness",
      refresh: true,
      visibility: "private",
    });

    await Post.run({} as any, interaction as any, {} as any);

    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(String(interaction.editReply.mock.calls[0]?.[0] ?? "")).toContain(
      "Failed to refresh the readiness dashboard",
    );
    expect(
      trackedMessageService.replacePriorSyncReadinessTrackedMessagesForGuildAndCreate,
    ).not.toHaveBeenCalled();
  });

  it("shows a concise warning when a forced readiness refresh has partial clan failures", async () => {
    vi.spyOn(syncTimeFwaClanListViewService, "refreshTrackedClanReadinessState").mockResolvedValueOnce({
      trackedClanCount: 3,
      syncAllFailedClanTags: ["#AAAAAA"],
      currentMemberFailedClanTags: ["#BBBBBB"],
    });
    const interaction = makeRunInteraction({
      timezone: null,
      subcommandGroup: null,
      subcommand: "readiness",
      refresh: true,
      visibility: "private",
    });

    await Post.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(String(payload.content ?? "")).toContain("⚠️ Refresh completed with 2 clan refresh failures.");
    expect(
      trackedMessageService.replacePriorSyncReadinessTrackedMessagesForGuildAndCreate,
    ).not.toHaveBeenCalled();
  });
});

describe("/sync time post modal submit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T19:00:00.000Z"));
    vi.restoreAllMocks();
    checklistAutoPostMock.postForSyncTrackedMessage.mockResolvedValue({
      posted: 0,
      skipped: 2,
      failed: 0,
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.heatMapRef.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.fwaTrackedClanWarRosterMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId").mockResolvedValue(null);
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    vi.spyOn(SettingsService.prototype, "set").mockResolvedValue(undefined);
    vi.spyOn(trackedMessageService, "fetchSyncTrackedMessageWithClaims").mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "resolveLatestActiveSyncPost").mockResolvedValue(null);
    vi.spyOn(syncTimePostPublisherService, "publishImmediateSyncTimePost").mockResolvedValue({
      status: "success",
      messageId: "sync-announcement-1",
      channelId: "channel-1",
      messageLink: "https://discord.com/channels/guild-1/channel-1/sync-announcement-1",
      trackedClanCount: 3,
      sentNewMessage: true,
      totalBadgeReactions: 3,
      successfulBadgeReactions: 3,
      badgeReactionCount: 3,
      badgeReactionsSucceeded: 3,
      unavailableReactionSucceeded: true,
      activeSettingsPointerSucceeded: true,
      pinSucceeded: true,
      trackedMessageCreated: true,
    });
    vi.spyOn(
      scheduledSyncReadinessPublisherService,
      "publishScheduledSyncReadinessPost",
    ).mockResolvedValue({
      messageId: "readiness-1",
      channelId: "channel-1",
      trackedClanCount: 3,
      sentNewMessage: true,
      usedFallbackRender: false,
      publicationMode: "immediate",
    });
    vi.spyOn(scheduledSyncPostService, "tryClaimScheduledSyncPost").mockResolvedValue({
      claimed: false,
      claimToken: null,
      reason: "not_due",
      schedule: null,
    } as any);
    vi.spyOn(scheduledSyncPostService, "scheduleSyncTimePost").mockResolvedValue({
      schedule: {
        id: "scheduled-sync-1",
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime: new Date("2026-06-16T01:30:00.000Z"),
        publishAt: new Date("2026-06-15T23:30:00.000Z"),
        timezone: "America/Chicago",
        status: "PENDING",
        claimToken: null,
        claimedAt: null,
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
      action: "created",
    } as any);
  });

  it("posts the sync announcement immediately and retains the schedule for internal consumers", async () => {
    const interaction = makeSubmitInteraction({
      timezone: "America/Chicago",
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      "user_timezone:user-1",
      "America/Chicago",
    );
    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({
        createdByUserId: "user-1",
        syncTime: new Date("2026-06-16T01:30:00.000Z"),
      }),
    );
    expect(scheduledSyncPostService.scheduleSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "channel-1",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        timezone: "America/Chicago",
        publishAt: new Date("2026-06-15T23:30:00.000Z"),
      }),
    );
    expect(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync announcement posted now"),
    );
  });

  it("warns when the immediate sync announcement has partial publish degradation", async () => {
    vi.mocked(syncTimePostPublisherService.publishImmediateSyncTimePost).mockResolvedValueOnce({
      status: "success",
      messageId: "sync-announcement-2",
      channelId: "channel-1",
      messageLink: "https://discord.com/channels/guild-1/channel-1/sync-announcement-2",
      trackedClanCount: 3,
      sentNewMessage: true,
      totalBadgeReactions: 3,
      successfulBadgeReactions: 1,
      badgeReactionCount: 3,
      badgeReactionsSucceeded: 1,
      unavailableReactionSucceeded: false,
      activeSettingsPointerSucceeded: false,
      pinSucceeded: false,
      trackedMessageCreated: true,
    } as any);

    const interaction = makeSubmitInteraction({
      timezone: "America/Chicago",
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("The unavailable / 💤 reaction failed."),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Pinning the sync announcement failed."),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining(
        "The compatibility active sync pointer could not be saved, but the tracked announcement itself succeeded.",
      ),
    );
  });

  it("returns a partial failure notice when the tracked announcement cannot be preserved", async () => {
    vi.mocked(syncTimePostPublisherService.publishImmediateSyncTimePost).mockResolvedValueOnce({
      status: "partial_failure",
      messageId: "sync-announcement-3",
      channelId: "channel-1",
      messageLink: "https://discord.com/channels/guild-1/channel-1/sync-announcement-3",
      trackedClanCount: 3,
      sentNewMessage: true,
      totalBadgeReactions: 0,
      successfulBadgeReactions: 0,
      badgeReactionCount: 0,
      badgeReactionsSucceeded: 0,
      unavailableReactionSucceeded: false,
      activeSettingsPointerSucceeded: false,
      pinSucceeded: false,
      trackedMessageCreated: false,
      rollbackAttempted: true,
      rollbackSucceeded: false,
      partialFailureMessage:
        "Could not save the tracked sync announcement and cleanup failed. A visible untracked message may remain: https://discord.com/channels/guild-1/channel-1/sync-announcement-3",
    } as any);

    const interaction = makeSubmitInteraction({
      timezone: "America/Chicago",
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(scheduledSyncPostService.scheduleSyncTimePost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Could not save the tracked sync announcement"),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("visible untracked message may remain"),
    );
  });

  it("keeps a late-entered sync time without immediately publishing readiness", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T23:05:00.000Z"));
    vi.mocked(scheduledSyncPostService.scheduleSyncTimePost).mockResolvedValueOnce({
      schedule: {
        id: "scheduled-sync-2",
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime: new Date("2026-06-15T23:50:00.000Z"),
        publishAt: new Date("2026-06-15T21:50:00.000Z"),
        timezone: "UTC",
        status: "PENDING",
        claimToken: null,
        claimedAt: null,
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
      action: "created",
    } as any);
    vi.spyOn(scheduledSyncPostService, "tryClaimScheduledSyncPost").mockResolvedValueOnce({
      claimed: true,
      claimToken: "claim-token-2",
      reason: "claimed",
      schedule: {
        id: "scheduled-sync-2",
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime: new Date("2026-06-15T23:50:00.000Z"),
        publishAt: new Date("2026-06-15T21:50:00.000Z"),
        timezone: "UTC",
        status: "CLAIMED",
        claimToken: "claim-token-2",
        claimedAt: new Date("2026-06-15T23:05:00.000Z"),
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 1,
        lastAttemptAt: new Date("2026-06-15T23:05:00.000Z"),
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
    } as any);

    const interaction = makeSubmitInteraction({
      timezone: "UTC",
      date: "2026-06-15",
      time: "23:50",
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(scheduledSyncPostService.tryClaimScheduledSyncPost).not.toHaveBeenCalled();
    expect(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync time saved."),
    );
    vi.useRealTimers();
  });

  it("retains a reactivated terminal same-sync schedule without publishing readiness", async () => {
    vi.mocked(scheduledSyncPostService.scheduleSyncTimePost).mockResolvedValueOnce({
      schedule: {
        id: "scheduled-sync-1",
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime: new Date("2026-06-16T01:30:00.000Z"),
        publishAt: new Date("2026-06-15T23:30:00.000Z"),
        timezone: "America/Chicago",
        status: "PENDING",
        claimToken: null,
        claimedAt: null,
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
      action: "reactivated",
    } as any);

    const interaction = makeSubmitInteraction({
      timezone: "America/Chicago",
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).toHaveBeenCalledTimes(1);
    expect(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync time saved."),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync announcement posted now"),
    );
  });

  it("reports already published readiness rows without republishing them", async () => {
    vi.mocked(scheduledSyncPostService.scheduleSyncTimePost).mockResolvedValueOnce({
      schedule: {
        id: "scheduled-sync-1",
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime: new Date("2026-06-16T01:30:00.000Z"),
        publishAt: new Date("2026-06-15T23:30:00.000Z"),
        timezone: "America/Chicago",
        status: "PUBLISHED",
        claimToken: null,
        claimedAt: null,
        publishedMessageId: "message-1",
        publishedAt: new Date("2026-06-15T23:05:00.000Z"),
        attemptCount: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
      action: "already_published",
    } as any);

    const interaction = makeSubmitInteraction({
      timezone: "America/Chicago",
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).toHaveBeenCalledTimes(1);
    expect(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync announcement posted now"),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync time saved."),
    );
  });

  it("reuses the tracked same-epoch announcement and recovers readiness scheduling on retry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T20:00:00.000Z"));

    const syncTime = new Date("2026-06-15T21:50:00.000Z");
    const epochSeconds = Math.floor(syncTime.getTime() / 1000);
    const reusable = makeReusableSyncAnnouncement({
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "sync-announcement-1",
      epochSeconds,
    });
    const currentChannel = makeSendableChannel({
      id: "channel-1",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
    currentChannel.messages.fetch.mockResolvedValue(reusable.message);
    currentChannel.messages.fetchPinned.mockResolvedValue(new Map());

    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost)
      .mockResolvedValueOnce(null as any)
      .mockResolvedValueOnce(reusable.tracked as any);
    vi.mocked(syncTimePostPublisherService.publishImmediateSyncTimePost).mockResolvedValueOnce({
      status: "success",
      messageId: reusable.message.id,
      channelId: reusable.message.channelId,
      messageLink: `https://discord.com/channels/guild-1/channel-1/${reusable.message.id}`,
      trackedClanCount: 0,
      sentNewMessage: true,
      totalBadgeReactions: 0,
      successfulBadgeReactions: 0,
      badgeReactionCount: 0,
      badgeReactionsSucceeded: 0,
      unavailableReactionSucceeded: true,
      activeSettingsPointerSucceeded: true,
      pinSucceeded: true,
      trackedMessageCreated: true,
    } as any);
    vi.mocked(scheduledSyncPostService.scheduleSyncTimePost)
      .mockRejectedValueOnce(new Error("schedule boom"))
      .mockResolvedValueOnce({
        schedule: {
          id: "scheduled-sync-2",
          guildId: "guild-1",
          channelId: "channel-1",
          createdByUserId: "user-1",
          roleId: "123456789012345678",
          syncTime,
          publishAt: new Date("2026-06-15T19:50:00.000Z"),
          timezone: "UTC",
          status: "PENDING",
          claimToken: null,
          claimedAt: null,
          publishedMessageId: null,
          publishedAt: null,
          attemptCount: 0,
          lastAttemptAt: null,
          nextAttemptAt: null,
          failureReason: null,
          failureCode: null,
          createdAt: new Date("2026-06-10T00:00:00.000Z"),
          updatedAt: new Date("2026-06-10T00:00:00.000Z"),
        } as any,
        action: "created",
      } as any);
    vi.spyOn(scheduledSyncPostService, "tryClaimScheduledSyncPost").mockResolvedValueOnce({
      claimed: true,
      claimToken: "claim-token-1",
      reason: "claimed",
      schedule: {
        id: "scheduled-sync-2",
        guildId: "guild-1",
        channelId: "channel-1",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime,
        publishAt: new Date("2026-06-15T19:50:00.000Z"),
        timezone: "UTC",
        status: "CLAIMED",
        claimToken: "claim-token-1",
        claimedAt: new Date("2026-06-15T20:00:00.000Z"),
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 1,
        lastAttemptAt: new Date("2026-06-15T20:00:00.000Z"),
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
    } as any);
    vi.spyOn(
      scheduledSyncReadinessPublisherService,
      "publishScheduledSyncReadinessPost",
    ).mockResolvedValueOnce({
      messageId: "readiness-1",
      channelId: "channel-1",
      trackedClanCount: 0,
      sentNewMessage: true,
      usedFallbackRender: false,
      publicationMode: "immediate",
    } as any);

    const first = makeSubmitInteraction({
      timezone: "UTC",
      date: "2026-06-15",
      time: "21:50",
      role: "<@&123456789012345678>",
      currentChannel,
    });
    const second = makeSubmitInteraction({
      timezone: "UTC",
      date: "2026-06-15",
      time: "21:50",
      role: "<@&123456789012345678>",
      currentChannel,
    });

    await handlePostModalSubmit(first as any);
    await handlePostModalSubmit(second as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).toHaveBeenCalledTimes(1);
    expect(scheduledSyncPostService.scheduleSyncTimePost).toHaveBeenCalledTimes(2);
    expect(scheduledSyncPostService.tryClaimScheduledSyncPost).not.toHaveBeenCalled();
    expect(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).not.toHaveBeenCalled();
    expect(first.editReply).toHaveBeenCalledWith(
      expect.stringContaining("the schedule could not be saved"),
    );
    expect(second.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync announcement already exists and was reused."),
    );
    expect(second.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync time saved."),
    );
    vi.useRealTimers();
  });

  it("reuses the tracked same-epoch announcement and keeps its retained channel", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T20:00:00.000Z"));

    const syncTime = new Date("2026-06-15T21:50:00.000Z");
    const epochSeconds = Math.floor(syncTime.getTime() / 1000);
    const reusable = makeReusableSyncAnnouncement({
      guildId: "guild-1",
      channelId: "channel-a",
      messageId: "sync-announcement-a",
      epochSeconds,
    });
    const reusedChannel = makeSendableChannel({
      id: "channel-a",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
    reusedChannel.messages.fetch.mockResolvedValue(reusable.message);
    const configuredChannel = makeSendableChannel({
      id: "channel-b",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });

    vi.mocked(SettingsService.prototype.get).mockImplementation(async (key: string) => {
      if (key === "bot_logs_channel:guild-1:sync") return "channel-b";
      return null;
    });
    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(
      reusable.tracked as any,
    );
    vi.mocked(scheduledSyncPostService.scheduleSyncTimePost).mockResolvedValueOnce({
      schedule: {
        id: "scheduled-sync-a",
        guildId: "guild-1",
        channelId: "channel-a",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime,
        publishAt: new Date("2026-06-15T19:50:00.000Z"),
        timezone: "UTC",
        status: "PENDING",
        claimToken: null,
        claimedAt: null,
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
      action: "created",
    } as any);
    vi.mocked(scheduledSyncPostService.tryClaimScheduledSyncPost).mockResolvedValueOnce({
      claimed: true,
      claimToken: "claim-token-a",
      reason: "claimed",
      schedule: {
        id: "scheduled-sync-a",
        guildId: "guild-1",
        channelId: "channel-a",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime,
        publishAt: new Date("2026-06-15T19:50:00.000Z"),
        timezone: "UTC",
        status: "CLAIMED",
        claimToken: "claim-token-a",
        claimedAt: new Date("2026-06-15T20:00:00.000Z"),
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 1,
        lastAttemptAt: new Date("2026-06-15T20:00:00.000Z"),
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
    } as any);
    vi.mocked(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).mockResolvedValueOnce({
      messageId: "readiness-a",
      channelId: "channel-a",
      trackedClanCount: 0,
      sentNewMessage: true,
      usedFallbackRender: false,
      publicationMode: "immediate",
    } as any);

    const interaction = makeSubmitInteraction({
      timezone: "UTC",
      date: "2026-06-15",
      time: "21:50",
      role: "<@&123456789012345678>",
      currentChannel: reusedChannel,
      destinationChannel: configuredChannel,
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).not.toHaveBeenCalled();
    expect(configuredChannel.send).not.toHaveBeenCalled();
    expect(scheduledSyncPostService.scheduleSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "channel-a",
      }),
    );
    expect(scheduledSyncPostService.tryClaimScheduledSyncPost).not.toHaveBeenCalled();
    expect(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync announcement already exists and was reused."),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync time saved."),
    );
    vi.useRealTimers();
  });

  it("retains a previously claimed schedule without reusing its publish token", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T20:00:00.000Z"));

    const syncTime = new Date("2026-06-15T21:50:00.000Z");
    const epochSeconds = Math.floor(syncTime.getTime() / 1000);
    const reusable = makeReusableSyncAnnouncement({
      guildId: "guild-1",
      channelId: "channel-a",
      messageId: "sync-announcement-a",
      epochSeconds,
    });
    const reusedChannel = makeSendableChannel({
      id: "channel-a",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
    reusedChannel.messages.fetch.mockResolvedValue(reusable.message);

    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(
      reusable.tracked as any,
    );
    vi.mocked(scheduledSyncPostService.scheduleSyncTimePost).mockResolvedValueOnce({
      schedule: {
        id: "scheduled-sync-busy",
        guildId: "guild-1",
        channelId: "channel-a",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime,
        publishAt: new Date("2026-06-15T19:50:00.000Z"),
        timezone: "UTC",
        status: "CLAIMED",
        claimToken: "existing-claim-token",
        claimedAt: new Date("2026-06-15T19:55:00.000Z"),
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 1,
        lastAttemptAt: new Date("2026-06-15T19:55:00.000Z"),
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
      action: "reused",
    } as any);
    vi.mocked(scheduledSyncPostService.tryClaimScheduledSyncPost).mockResolvedValueOnce({
      claimed: false,
      claimToken: null,
      reason: "busy",
      schedule: null,
    } as any);

    const interaction = makeSubmitInteraction({
      timezone: "UTC",
      date: "2026-06-15",
      time: "21:50",
      role: "<@&123456789012345678>",
      currentChannel: reusedChannel,
    });

    await handlePostModalSubmit(interaction as any);

    expect(scheduledSyncPostService.tryClaimScheduledSyncPost).not.toHaveBeenCalled();
    expect(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync announcement already exists and was reused."),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync time saved."),
    );
    vi.useRealTimers();
  });

  it("retains a stale claimed schedule without recovering the retired delivery", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T20:00:00.000Z"));

    const syncTime = new Date("2026-06-15T21:50:00.000Z");
    const epochSeconds = Math.floor(syncTime.getTime() / 1000);
    const reusable = makeReusableSyncAnnouncement({
      guildId: "guild-1",
      channelId: "channel-a",
      messageId: "sync-announcement-a",
      epochSeconds,
    });
    const reusedChannel = makeSendableChannel({
      id: "channel-a",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
    reusedChannel.messages.fetch.mockResolvedValue(reusable.message);

    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(
      reusable.tracked as any,
    );
    vi.mocked(scheduledSyncPostService.scheduleSyncTimePost).mockResolvedValueOnce({
      schedule: {
        id: "scheduled-sync-stale",
        guildId: "guild-1",
        channelId: "channel-a",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime,
        publishAt: new Date("2026-06-15T19:50:00.000Z"),
        timezone: "UTC",
        status: "CLAIMED",
        claimToken: "existing-claim-token",
        claimedAt: new Date("2026-06-15T19:00:00.000Z"),
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 1,
        lastAttemptAt: new Date("2026-06-15T19:00:00.000Z"),
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
      action: "reused",
    } as any);
    vi.mocked(scheduledSyncPostService.tryClaimScheduledSyncPost).mockResolvedValueOnce({
      claimed: true,
      claimToken: "recovered-claim-token",
      reason: "stale_recovered",
      schedule: {
        id: "scheduled-sync-stale",
        guildId: "guild-1",
        channelId: "channel-a",
        createdByUserId: "user-1",
        roleId: "123456789012345678",
        syncTime,
        publishAt: new Date("2026-06-15T19:50:00.000Z"),
        timezone: "UTC",
        status: "CLAIMED",
        claimToken: "recovered-claim-token",
        claimedAt: new Date("2026-06-15T20:00:00.000Z"),
        publishedMessageId: null,
        publishedAt: null,
        attemptCount: 2,
        lastAttemptAt: new Date("2026-06-15T20:00:00.000Z"),
        nextAttemptAt: null,
        failureReason: null,
        failureCode: null,
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
      } as any,
    } as any);
    vi.mocked(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).mockResolvedValueOnce({
      messageId: "readiness-stale",
      channelId: "channel-a",
      trackedClanCount: 0,
      sentNewMessage: true,
      usedFallbackRender: false,
      publicationMode: "immediate",
    } as any);

    const interaction = makeSubmitInteraction({
      timezone: "UTC",
      date: "2026-06-15",
      time: "21:50",
      role: "<@&123456789012345678>",
      currentChannel: reusedChannel,
    });

    await handlePostModalSubmit(interaction as any);

    expect(scheduledSyncPostService.tryClaimScheduledSyncPost).not.toHaveBeenCalled();
    expect(scheduledSyncReadinessPublisherService.publishScheduledSyncReadinessPost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Sync time saved."),
    );
    vi.useRealTimers();
  });

  it("does not reuse a pinned same-epoch message unless it has authoritative tracked ownership", async () => {
    const currentChannel = makeSendableChannel({
      id: "channel-1",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
    const pinnedMessage = makeReusableSyncAnnouncement({
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: "pinned-1",
      epochSeconds: Math.floor(new Date("2026-06-15T23:50:00.000Z").getTime() / 1000),
    }).message;
    currentChannel.messages.fetchPinned.mockResolvedValue(new Map([["pinned-1", pinnedMessage]]));

    vi.mocked(trackedMessageService.resolveLatestActiveSyncPost).mockResolvedValueOnce(null as any);

    const interaction = makeSubmitInteraction({
      timezone: "UTC",
      date: "2026-06-15",
      time: "23:50",
      role: "<@&123456789012345678>",
      currentChannel,
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).not.toHaveBeenCalled();
    expect(scheduledSyncPostService.scheduleSyncTimePost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("already pinned"),
    );
  });

  it("schedules to the typed sync bot-log destination channel when configured", async () => {
    vi.spyOn(SettingsService.prototype, "get").mockImplementation(async (key: string) => {
      if (key === "bot_logs_channel:guild-1:sync") return "222222222222222222";
      if (key.startsWith("active_sync_post:")) return null;
      return null;
    });

    const destinationChannel = makeSendableChannel({
      id: "222222222222222222",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
    const interaction = makeSubmitInteraction({
      timezone: "America/Chicago",
      role: "<@&123456789012345678>",
      destinationChannel,
    });

    await handlePostModalSubmit(interaction as any);

    expect(interaction.channel.send).not.toHaveBeenCalled();
    expect(destinationChannel.send).not.toHaveBeenCalled();
    expect(scheduledSyncPostService.scheduleSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "222222222222222222",
      }),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Will post in <#222222222222222222>."),
    );
  });

  it("falls back to the legacy saved destination channel when typed sync is not configured", async () => {
    vi.spyOn(SettingsService.prototype, "get").mockImplementation(async (key: string) => {
      if (key === "bot_logs_channel:guild-1:sync") return null;
      if (key === "guild_sync_post_channel:guild-1") return "channel-2";
      if (key.startsWith("active_sync_post:")) return null;
      return null;
    });

    const destinationChannel = makeSendableChannel({
      id: "channel-2",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
    const interaction = makeSubmitInteraction({
      timezone: "America/Chicago",
      role: "<@&123456789012345678>",
      destinationChannel,
    });

    await handlePostModalSubmit(interaction as any);

    expect(interaction.channel.send).not.toHaveBeenCalled();
    expect(destinationChannel.send).not.toHaveBeenCalled();
    expect(scheduledSyncPostService.scheduleSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "channel-2",
      }),
    );
  });

  it("falls back to the current channel when the typed sync destination channel is unavailable", async () => {
    const deleteSpy = vi.spyOn(SettingsService.prototype, "delete").mockResolvedValue(undefined);
    vi.spyOn(SettingsService.prototype, "get").mockImplementation(async (key: string) => {
      if (key === "bot_logs_channel:guild-1:sync") return "222222222222222222";
      if (key.startsWith("active_sync_post:")) return null;
      return null;
    });

    const missingChannel = makeSendableChannel({
      id: "222222222222222222",
      guildId: "guild-1",
      type: ChannelType.GuildText,
    });
    const interaction = makeSubmitInteraction({
      timezone: "America/Chicago",
      role: "<@&123456789012345678>",
      destinationChannel: missingChannel,
    });
    interaction.guild.channels.cache.delete("222222222222222222");
    interaction.guild.channels.fetch = vi.fn(async () => null);

    await handlePostModalSubmit(interaction as any);

    expect(deleteSpy).toHaveBeenCalledWith("bot_logs_channel:guild-1:sync");
    expect(interaction.channel.send).not.toHaveBeenCalled();
    expect(scheduledSyncPostService.scheduleSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "channel-1",
      }),
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("Configured sync bot-log channel <#222222222222222222> is unavailable"),
    );
  });

  it.each([
    {
      name: "the reported America/Los_Angeles 00:20 case",
      timezone: "America/Los_Angeles",
      date: "2026-11-24",
      time: "00:20",
      now: "2026-11-24T00:23:00.000Z",
      expected: "2026-11-24T08:20:00.000Z",
    },
    {
      name: "00:00",
      timezone: "America/Los_Angeles",
      date: "2026-11-24",
      time: "00:00",
      now: "2026-11-24T00:23:00.000Z",
      expected: "2026-11-24T08:00:00.000Z",
    },
    {
      name: "23:59 with next-day rollover",
      timezone: "America/Los_Angeles",
      date: "2026-11-24",
      time: "23:59",
      now: "2026-11-24T00:23:00.000Z",
      expected: "2026-11-25T07:59:00.000Z",
    },
    {
      name: "UTC midnight",
      timezone: "UTC",
      date: "2026-11-24",
      time: "00:20",
      now: "2026-11-23T16:23:00.000Z",
      expected: "2026-11-24T00:20:00.000Z",
    },
    {
      name: "month and year rollover",
      timezone: "America/Los_Angeles",
      date: "2026-12-31",
      time: "23:59",
      now: "2026-12-31T00:00:00.000Z",
      expected: "2027-01-01T07:59:00.000Z",
    },
  ])("converts $name to the exact UTC instant", async ({ timezone, date, time, now, expected }) => {
    vi.setSystemTime(new Date(now));

    const interaction = makeSubmitInteraction({
      timezone,
      date,
      time,
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({ syncTime: new Date(expected) }),
    );
  });

  it.each(["PT", "PST", "PDT"])("normalizes Pacific alias %s without changing midnight conversion", async (timezone) => {
    vi.setSystemTime(new Date("2026-11-24T00:23:00.000Z"));

    const interaction = makeSubmitInteraction({
      timezone,
      date: "2026-11-24",
      time: "00:20",
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({ syncTime: new Date("2026-11-24T08:20:00.000Z") }),
    );
    expect(scheduledSyncPostService.scheduleSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({ timezone: "America/Los_Angeles" }),
    );
  });

  it.each([
    {
      name: "spring-forward before the gap",
      now: "2026-03-08T08:00:00.000Z",
      date: "2026-03-08",
      time: "01:30",
      expected: "2026-03-08T09:30:00.000Z",
    },
    {
      name: "nonexistent spring-forward time",
      now: "2026-03-08T08:00:00.000Z",
      date: "2026-03-08",
      time: "02:30",
      expected: "2026-03-08T09:30:00.000Z",
    },
    {
      name: "spring-forward after the gap",
      now: "2026-03-08T08:00:00.000Z",
      date: "2026-03-08",
      time: "03:30",
      expected: "2026-03-08T10:30:00.000Z",
    },
    {
      name: "ambiguous fall-back time",
      now: "2026-11-01T07:00:00.000Z",
      date: "2026-11-01",
      time: "01:30",
      expected: "2026-11-01T08:30:00.000Z",
    },
    {
      name: "fall-back after the repeated hour",
      now: "2026-11-01T07:00:00.000Z",
      date: "2026-11-01",
      time: "02:30",
      expected: "2026-11-01T10:30:00.000Z",
    },
  ])("preserves existing DST handling for $name", async ({ now, date, time, expected }) => {
    vi.setSystemTime(new Date(now));

    const interaction = makeSubmitInteraction({
      timezone: "America/Los_Angeles",
      date,
      time,
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).toHaveBeenCalledWith(
      expect.objectContaining({ syncTime: new Date(expected) }),
    );
  });

  it.each([
    { date: "2026-02-29", time: "00:20", message: "Invalid date" },
    { date: "2026-11-24", time: "24:00", message: "Invalid time" },
    { date: "2026-11-24", time: "12:60", message: "Invalid time" },
  ])("keeps rejecting invalid date/time input", async ({ date, time, message }) => {
    const interaction = makeSubmitInteraction({
      timezone: "America/Los_Angeles",
      date,
      time,
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).not.toHaveBeenCalled();
    expect(scheduledSyncPostService.scheduleSyncTimePost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(expect.stringContaining(message));
  });

  it("rejects scheduling when the sync time is already in the past", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-12T19:00:00.000Z"));

    const interaction = makeSubmitInteraction({
      timezone: "UTC",
      date: "2026-06-12",
      time: "18:30",
      role: "<@&123456789012345678>",
    });

    await handlePostModalSubmit(interaction as any);

    expect(syncTimePostPublisherService.publishImmediateSyncTimePost).not.toHaveBeenCalled();
    expect(scheduledSyncPostService.scheduleSyncTimePost).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringContaining("must be in the future"),
    );
    vi.useRealTimers();
  });

  it("renders sync spin status with the shared spin-status renderer", async () => {
    const syncMessage = {
      id: "123456789012345678",
      channelId: "channel-1",
      author: { bot: true },
      content: "# Sync time :gem: <t:1742407800:F> (<t:1742407800:R>)",
    };
    const metadata = {
      syncTimeIso: "2026-03-19T15:30:00.000Z",
      syncEpochSeconds: 1773934200,
      roleId: "456",
      clans: [
        {
          code: "RR",
          clanTag: "#PYLQ",
          clanName: "Rocky Road",
          emojiId: "111",
          emojiName: "rr",
          emojiInline: "<:rr:111>",
        },
        {
          code: "TWC",
          clanTag: "#PYLG",
          clanName: "TheWiseCowboys",
          emojiId: "222",
          emojiName: "twc",
          emojiInline: "<:twc:222>",
        },
      ],
    };
    const trackedRoot = {
      id: "tracked-1",
      guildId: "guild-1",
      channelId: "channel-1",
      messageId: syncMessage.id,
      featureType: "SYNC_TIME_POST",
      status: "ACTIVE",
      referenceId: null,
      expiresAt: null,
      metadata,
    };
    prismaMock.trackedMessage.findUnique.mockResolvedValue(trackedRoot);
    prismaMock.trackedMessage.findFirst.mockResolvedValue({ messageId: syncMessage.id });
    prismaMock.trackedMessage.findMany.mockResolvedValue([
      { ...trackedRoot, claims: [{ clanTag: "#PYLQ" }] },
    ]);
    const channel = {
      isTextBased: () => true,
      messages: {
        fetch: vi.fn().mockResolvedValue(syncMessage),
      },
    };
    const channelCache = new Map([["channel-1", channel]]) as any;
    channelCache.filter = (fn: (value: any) => boolean) =>
      new Map([...channelCache.entries()].filter(([, value]) => fn(value)));

    const interaction = {
      inGuild: () => true,
      guildId: "guild-1",
      guild: {
        id: "guild-1",
        channels: {
          cache: channelCache,
        },
      },
      options: {
        getSubcommandGroup: vi.fn().mockReturnValue("spin"),
        getSubcommand: vi.fn().mockReturnValue("status"),
        getString: vi.fn((name: string) => (name === "message-id" ? syncMessage.id : null)),
      },
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
      client: { user: { id: "bot-1" } },
      user: { id: "user-1" },
    };

    await Post.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls
      .map((call) => call[0])
      .find((value) => value && typeof value === "object" && "embeds" in value) as any;
    expect(payload).toBeTruthy();
    const embed = payload.embeds[0].toJSON() as any;
    expect(embed.title).toBe("Sync Spin Status");
    expect(embed.description).toContain("Claimed: **0/2**");
    expect(embed.description).toContain("- <:rr:111> **RR** (Rocky Road)");
    expect(embed.description).toContain("- <:twc:222> **TWC** (TheWiseCowboys)");
    expect(payload.components[0].components[0].data.label).toBe("My Leader Accounts");
    expect(payload.components[0].components[0].data.custom_id).toBe(
      "sync-leaders:v1:123456789012345678:0",
    );
  });
});

describe("Battle Day dashboard availability and claims", () => {
  const OPENED = "2026-06-15T02:00:00.000Z";
  const legacyContent = (iso: string) => {
    const epoch = Math.floor(Date.parse(iso) / 1000);
    return `# Sync time :gem:\n\n<t:${epoch}:F> (<t:${epoch}:R>)`;
  };
  const sleepers = (ids: string[]) => makeStatusReaction({ id: null, name: "💤" }, ids);

  function dashboardRow(unavailableOnDashboard: boolean) {
    return {
      id: "epoch-1", guildId: "guild-1", messageId: "dashboard-1", channelId: "channel-1",
      status: "ACTIVE", featureType: "FWA_BATTLE_DAY_DASHBOARD", referenceId: "cycle-8",
      metadata: {
        openingCycleId: "cycle-8", openingSyncNumber: 8, openedAtIso: OPENED,
        ...(unavailableOnDashboard ? { unavailableOnDashboard: true } : {}),
        clans: [{ clanTag: "#PYPY", code: "RR", label: "Rocky Road", emojiInline: "<:rr:111>", emojiId: "111", emojiName: "rr" }],
      },
      claims: [{ userId: "admin-user", clanTag: "PYPY" }],
    };
  }

  function setup(input: {
    owned?: boolean;
    dashboardSleepers?: string[] | "unreadable";
    legacy?: { syncTimeIso: string; sleepers: string[] };
    button?: { messageId?: string };
  }) {
    const row = dashboardRow(input.owned ?? true);
    prismaMock.trackedMessage.findMany.mockImplementation(async (args: any) =>
      !args?.where?.messageId || args.where.messageId === row.messageId ? [row] : []);
    const legacy = input.legacy && {
      id: "123456789012345678", channelId: "channel-1", author: { bot: true },
      content: legacyContent(input.legacy.syncTimeIso),
      reactions: { cache: new Map([["💤", sleepers(input.legacy.sleepers)]]) },
    };
    if (legacy) {
      vi.spyOn(trackedMessageService, "resolveLatestActiveSyncPost").mockResolvedValue({
        guildId: "guild-1", channelId: "channel-1", messageId: legacy.id, referenceId: null,
        featureType: "SYNC_TIME_POST", status: "ACTIVE", expiresAt: null,
      } as any);
    }
    const dashboardMessage = {
      id: row.messageId,
      reactions: {
        cache: new Map(input.dashboardSleepers === "unreadable"
          ? [["💤", { emoji: { id: null, name: "💤" }, users: { fetch: vi.fn().mockRejectedValue(new Error("x")) } }]]
          : [["💤", sleepers(input.dashboardSleepers ?? [])]]),
      },
    };
    const base = makeStatusInteraction({
      group: "post", messageId: "", message: null,
      membersById: { "admin-user": makeStatusMember({ admin: true }) },
    });
    base.guild.channels.fetch = vi.fn(async () => ({
      isTextBased: () => true,
      messages: {
        fetch: vi.fn(async (arg: any) => (typeof arg === "string" ? legacy ?? null : dashboardMessage)),
      },
    })) as any;
    return {
      ...base,
      customId: "fwa-dashboard-status",
      channelId: "channel-1",
      message: { id: input.button?.messageId ?? row.messageId },
    };
  }

  const description = (interaction: any) =>
    interaction.editReply.mock.calls[0]?.[0].embeds[0].toJSON().description as string;
  const run = (interaction: any) => Post.run({} as any, interaction, {} as any);

  beforeEach(() => {
    vi.restoreAllMocks();
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.trackedMessage.findUnique.mockResolvedValue(null);
    prismaMock.syncCycle.findFirst.mockResolvedValue({ id: "cycle-8" });
    prismaMock.scheduledSyncPost.findFirst.mockResolvedValue(null);
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "resolveLatestActiveSyncPost").mockResolvedValue(null);
    vi.spyOn(trackedMessageService, "fetchSyncTrackedMessageWithClaims").mockResolvedValue(null);
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
  });

  it("reads dashboard reactions fresh from Discord, so a restart or a removed reaction is reflected", async () => {
    const interaction = setup({ dashboardSleepers: [] });
    const fetch = vi.fn(async () => ({ reactions: { cache: new Map([["💤", sleepers([])]]) } }));
    interaction.guild.channels.fetch = vi.fn(async () => ({ isTextBased: () => true, messages: { fetch } })) as any;
    await run(interaction);
    expect(fetch).toHaveBeenCalledWith({ message: "dashboard-1", force: true });
    expect(description(interaction)).toContain("Unavailable (💤): **0**");
  });

  it("reads 💤 from the dashboard alone once the dashboard owns it", async () => {
    const interaction = setup({
      dashboardSleepers: ["sleepy"],
      legacy: { syncTimeIso: "2026-06-16T02:00:00.000Z", sleepers: ["legacy-only"] },
    });
    await run(interaction);
    expect(description(interaction)).toContain("Unavailable (💤): **1**");
    expect(description(interaction)).toContain("<@sleepy>");
    expect(description(interaction)).not.toContain("legacy-only");
  });

  it("merges the current sync post once per user for a dashboard opened before the change", async () => {
    const interaction = setup({
      owned: false, dashboardSleepers: ["both"],
      legacy: { syncTimeIso: "2026-06-16T02:00:00.000Z", sleepers: ["both", "legacy-only"] },
    });
    await run(interaction);
    expect(description(interaction)).toContain("Unavailable (💤): **2**");
  });

  it("ignores 💤 from a sync post for an earlier sync", async () => {
    const interaction = setup({
      owned: false, legacy: { syncTimeIso: "2026-06-14T02:00:00.000Z", sleepers: ["stale-user"] },
    });
    await run(interaction);
    expect(description(interaction)).toContain("Unavailable (💤): **0**");
  });

  it("says unavailable is unknown when reactions cannot be read", async () => {
    const interaction = setup({ dashboardSleepers: "unreadable" });
    await run(interaction);
    expect(description(interaction)).toContain("Unavailable (💤): **unknown**");
  });

  it("labels claims as previous-cycle once a sync has passed", async () => {
    prismaMock.syncCycle.findFirst.mockResolvedValue({ id: "cycle-9" });
    const interaction = setup({ dashboardSleepers: ["sleepy"] });
    await run(interaction);
    expect(description(interaction)).toContain("not confirmed availability for the next spin");
    expect(description(interaction)).toContain("Previous-cycle claims: **1/1**");
    expect(description(interaction)).not.toContain("Claimed: **");
    expect(description(interaction)).not.toContain("<t:");
  });

  it("shows the button presser the same embed as the command, privately", async () => {
    const command = setup({ dashboardSleepers: ["sleepy"] });
    await run(command);
    const button = setup({ dashboardSleepers: ["sleepy"] });
    await handleDashboardStatusButton(button as any);
    expect(button.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(description(button)).toBe(description(command));
    expect(description(button)).not.toContain("<t:");
    expect(description(button)).not.toContain("discord.com/channels");
    expect(CommandPermissionService.prototype.canUseAnyTarget)
      .toHaveBeenCalledWith(["sync:post:status", "sync"], button);
  });

  it("lets a role granted on /sync use the button, as it can the command", async () => {
    vi.mocked(CommandPermissionService.prototype.canUseAnyTarget).mockRestore();
    vi.spyOn(SettingsService.prototype, "get").mockImplementation(async (key: string) =>
      key.endsWith("command_roles_additions:sync") ? "333333333333333333" : null);
    const interaction = {
      ...setup({}),
      memberPermissions: { has: () => false },
      member: { roles: ["333333333333333333"] },
    };
    await handleDashboardStatusButton(interaction as any);
    expect(description(interaction)).toContain("active Battle Day dashboard");
  });

  it("refuses the button without the /sync post status permission", async () => {
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(false);
    const interaction = setup({});
    await handleDashboardStatusButton(interaction as any);
    expect(interaction.editReply).toHaveBeenCalledWith("You do not have permission to view sync claim status.");
    expect(prismaMock.trackedMessage.findMany).not.toHaveBeenCalled();
  });

  it("refuses a button on an archived or foreign message without falling back to the sync post", async () => {
    const interaction = setup({
      button: { messageId: "old-dashboard" },
      legacy: { syncTimeIso: "2026-06-16T02:00:00.000Z", sleepers: ["x"] },
    });
    await handleDashboardStatusButton(interaction as any);
    expect(interaction.editReply).toHaveBeenCalledWith(
      "This dashboard is no longer current. Use the button on the newest Battle Day dashboard.",
    );
    expect(trackedMessageService.resolveLatestActiveSyncPost).not.toHaveBeenCalled();
  });
});
