import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => {
  const table = () => ({ findMany: vi.fn(), findUnique: vi.fn() });
  return {
    $queryRaw: vi.fn(),
    trackedClan: table(),
    currentWar: table(),
    playerLink: table(),
    fillerAccount: table(),
    fwaClanMemberCurrent: table(),
    fwaPlayerCatalog: table(),
    playerCurrent: table(),
    externalPlayerWeightCurrent: table(),
    weightInputDeferment: { ...table(), updateMany: vi.fn() },
    warPlanComplianceEvaluation: table(),
    trackedClanRep: table(),
    playerActivity: { aggregate: vi.fn(), count: vi.fn(), findMany: vi.fn() },
  };
});
const inactiveWarsMock = vi.hoisted(() => vi.fn());

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

vi.mock("../src/services/HomeMembershipAnalyticsService", () => ({
  homeMembershipAnalyticsService: { getAnalyticsForPlayers: vi.fn().mockResolvedValue([]) },
}));

vi.mock("../src/services/InactiveWarService", async () => {
  const actual = await vi.importActual<object>("../src/services/InactiveWarService");
  return {
    ...actual,
    InactiveWarService: class {
      listInactiveWarPlayers = inactiveWarsMock;
    },
  };
});

vi.mock("../src/services/emoji/EmojiResolverService", async () => {
  const actual = await vi.importActual<object>("../src/services/emoji/EmojiResolverService");
  return {
    ...actual,
    emojiResolverService: {
      fetchApplicationEmojiInventory: vi.fn().mockResolvedValue({
        ok: true,
        snapshot: { exactByName: new Map(), lowercaseByName: new Map() },
      }),
    },
  };
});

import { Inactive } from "../src/commands/Inactive";
import { buildLinkListSortButtonCustomId, handleLinkListSortButton } from "../src/commands/Link";
import { resolveLinkListDisplayWeightsByPlayerTags } from "../src/services/LinkListWeightService";
import { checkOpenWeightInputDefermentsForClan } from "../src/services/WeightInputDefermentService";

const CLAN_TAG = "#PQL0289";
const RETIRED_TAG = "#PYLQ0289";
const CACHED_TAG = "#QGRJ2222";
const RECORDED_TAG = "#LCUV0289";
const PLAYER_TAGS = [RETIRED_TAG, CACHED_TAG, RECORDED_TAG];
const USER_ID = "111111111111111111";

type Deferment = { guildId: string; playerTag: string; deferredWeight: number };
type Mode = "days" | "wars" | "combined";

/** A retired (resolved) guild-wide deferment row. */
const retired = (guildId: string, playerTag: string, deferredWeight: number): Deferment => ({
  guildId,
  playerTag,
  deferredWeight,
});

function arrange(retiredRows: Deferment[]): void {
  prismaMock.weightInputDeferment.findMany.mockImplementation(async (args: any) =>
    args.where.status === "open"
      ? []
      : retiredRows.filter((row) => row.guildId === args.where.guildId),
  );
}

/** An open (manual) deferment; guild-wide unless a clan is named. */
const open = (guildId: string, playerTag: string, deferredWeight: number, clan?: string) => ({
  id: `${guildId}:${clan ?? "guild"}:${playerTag}`,
  guildId,
  playerTag,
  deferredWeight,
  scopeKey: clan ? `guild:${guildId}|clan:${clan.slice(1)}` : `guild:${guildId}`,
  createdAt: new Date("2025-01-01T00:00:00.000Z"),
});

function arrangeOpen(openRows: ReturnType<typeof open>[]): void {
  prismaMock.weightInputDeferment.findMany.mockImplementation(async (args: any) =>
    args.where.status === "open"
      ? openRows.filter(
          (row) => row.guildId === args.where.guildId && args.where.scopeKey.in.includes(row.scopeKey),
        )
      : [],
  );
}

/** Member rows carrying the given FWA weights; every other cache is empty. */
function arrangeFwa(weight: number, clanTag = CLAN_TAG, syncedAt = "2026-03-21T00:00:00.000Z"): void {
  prismaMock.playerCurrent.findMany.mockResolvedValue([]);
  const row = (playerTag: string, clan: string, index: number, rowWeight: number) => ({
    clanTag: clan,
    playerTag,
    playerName: ["Retired", "Cached", "Recorded", "Stayer"][index],
    townHall: 18,
    weight: rowWeight,
    sourceSyncedAt: new Date(syncedAt),
  });
  const rows = PLAYER_TAGS.map((playerTag, index) => row(playerTag, clanTag, index, weight));
  // Keeps the tracked clan's membership snapshot available once the others have left it.
  if (clanTag !== CLAN_TAG) rows.push(row("#UVQG0289", CLAN_TAG, 3, 0));
  prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(rows);
}

function makeInactiveInteraction(mode: Mode, guildId: string | null, inClan: boolean | null = null) {
  let collect: (button: any) => Promise<void>;
  const editReply = vi.fn().mockResolvedValue({
    createMessageComponentCollector: () => ({
      on: (event: string, handler: typeof collect) => {
        if (event === "collect") collect = handler;
      },
    }),
  });
  return {
    id: "inactive-interaction",
    guildId,
    user: { id: USER_ID },
    deferReply: vi.fn(),
    editReply,
    options: {
      getInteger: (name: string) =>
        name === "days" && mode !== "wars" ? 7 : name === "wars" && mode !== "days" ? 3 : null,
      getBoolean: (name: string) => (name === "in-clan" ? inClan : null),
      getString: (name: string) => (name === "clan" ? CLAN_TAG : null),
    },
    async showWeights(): Promise<string> {
      const update = vi.fn();
      await collect!({ customId: "inactive:inactive-interaction:toggle", user: { id: USER_ID }, update });
      return update.mock.calls[0]![0].embeds[0].toJSON().description;
    },
  };
}

/** Weight shown per player name in the /inactive weight view. */
async function inactiveWeights(
  mode: Mode,
  guildId = "guild-1",
  inClan: boolean | null = null,
): Promise<string[]> {
  const interaction = makeInactiveInteraction(mode, guildId, inClan);
  await Inactive.run({} as any, interaction as any, {} as any);
  const description = await interaction.showWeights();
  return ["Retired", "Cached", "Recorded"].map((name) => {
    const line = description.split("\n").find((row) => row.includes(` ${name} \``));
    return line?.split("`")[1] ?? "row missing";
  });
}

/** Weight cells of the /link list weight view, in the order it sorts them. */
async function linkListWeights(): Promise<string> {
  const editReply = vi.fn().mockResolvedValue(undefined);
  await handleLinkListSortButton(
    {
      customId: buildLinkListSortButtonCustomId(USER_ID, CLAN_TAG, "discord"),
      user: { id: USER_ID },
      guildId: "guild-1",
      guild: { members: { cache: new Map() } },
      client: { users: { cache: new Map() } },
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply,
      update: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
      deferred: false,
      replied: false,
    } as any,
    { getClan: vi.fn() } as any,
  );
  return editReply.mock.calls[0]![0].embeds
    .map((embed: any) => String(embed.toJSON().description ?? ""))
    .join("\n");
}

describe("/inactive retired deferred weights", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const model of Object.values(prismaMock)) {
      if (typeof model === "function") model.mockResolvedValue([]);
      else for (const query of Object.values(model)) query.mockResolvedValue([]);
    }

    const clan = { tag: CLAN_TAG, name: "Alpha", clanBadge: null, mailConfig: null };
    prismaMock.trackedClan.findMany.mockResolvedValue([clan]);
    prismaMock.trackedClan.findUnique.mockResolvedValue(clan);
    prismaMock.currentWar.findMany.mockResolvedValue([{ clanTag: CLAN_TAG }]);
    const names = ["Retired", "Cached", "Recorded"];
    prismaMock.playerLink.findMany.mockResolvedValue(
      PLAYER_TAGS.map((playerTag, index) => ({
        playerTag,
        discordUserId: USER_ID,
        discordUsername: names[index],
        createdAt: new Date("2026-03-15T00:00:00.000Z"),
      })),
    );
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue(
      PLAYER_TAGS.map((playerTag, index) => ({
        clanTag: CLAN_TAG,
        playerTag,
        playerName: names[index],
        townHall: 18,
        role: "member",
        rank: index + 1,
        weight: 0,
        sourceSyncedAt: new Date("2026-03-21T00:00:00.000Z"),
      })),
    );
    // Retired: unlabeled leftover. Cached: unlabeled, matches no deferment.
    // Recorded: labeled source, even though a retired deferment had the same number.
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      { playerTag: RETIRED_TAG, currentWeight: 145000 },
      { playerTag: CACHED_TAG, currentWeight: 150000 },
      { playerTag: RECORDED_TAG, currentWeight: 135000, currentWeightSource: "FwaPlayerCatalog" },
    ]);

    prismaMock.playerActivity.aggregate.mockResolvedValue({
      _max: { updatedAt: new Date() },
      _count: { tag: 3 },
    });
    prismaMock.playerActivity.count.mockResolvedValue(3);
    prismaMock.playerActivity.findMany.mockResolvedValue(
      PLAYER_TAGS.map((tag, index) => ({
        tag,
        name: names[index],
        clanTag: CLAN_TAG,
        lastSeenAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        updatedAt: new Date(),
      })),
    );
    inactiveWarsMock.mockResolvedValue({
      results: PLAYER_TAGS.map((playerTag, index) => ({
        clanTag: "PQL0289",
        playerTag,
        playerName: names[index],
        townHall: 18,
        missedWars: 3,
        participationWars: 3,
        missedWarStates: [],
      })),
      trackedTags: ["PQL0289"],
      trackedNameByTag: new Map([["PQL0289", "Alpha"]]),
      trackedBadgeByTag: new Map(),
      warnings: [],
      diagnosticNote: null,
    });
  });

  it.each(["days", "wars", "combined"] as const)(
    "hides the retired value in %s mode and keeps other last-known weights",
    async (mode) => {
      arrange([retired("guild-1", RETIRED_TAG, 145000), retired("guild-1", RECORDED_TAG, 135000)]);

      const linkList = await linkListWeights();
      expect(linkList).not.toContain("145k");
      expect(linkList).toContain("150k");
      expect(linkList).toContain("135k");

      expect(await inactiveWeights(mode)).toEqual(["—", "150k", "135k"]);
    },
  );

  it("ignores another guild's retired deferment", async () => {
    arrange([retired("guild-2", RETIRED_TAG, 145000), retired("guild-2", CACHED_TAG, 150000)]);

    expect(await inactiveWeights("days")).toEqual(["145k", "150k", "135k"]);
    expect(prismaMock.weightInputDeferment.findMany).toHaveBeenCalled();
    for (const [args] of prismaMock.weightInputDeferment.findMany.mock.calls) {
      expect(args.where.guildId).toBe("guild-1");
    }
  });

  it.each(["days", "wars", "combined"] as const)(
    "reads no deferments for a guild-less %s call",
    async (mode) => {
      const interaction = makeInactiveInteraction(mode, null);

      await Inactive.run({} as any, interaction as any, {} as any).catch(() => undefined);

      expect(prismaMock.weightInputDeferment.findMany).not.toHaveBeenCalled();
    },
  );

  describe.each(["days", "wars", "combined"] as const)("open overrides in %s mode", (mode) => {
    const all = (value: string) => [value, value, value];

    it.each([
      ["below", 140000, "150k"],
      ["equal to", 150000, "150k"],
      ["above", 160000, "160k"],
    ])("applies the guild-wide defer against FWA %s it", async (_label, fwa, shown) => {
      arrangeFwa(fwa);
      arrangeOpen(PLAYER_TAGS.map((tag) => open("guild-1", tag, 150000)));

      expect(await inactiveWeights(mode)).toEqual(all(shown));
    });

    it("prefers the clan defer over the guild-wide one, and applicable FWA over it", async () => {
      const rows = PLAYER_TAGS.flatMap((tag) => [
        open("guild-1", tag, 150000),
        open("guild-1", tag, 140000, CLAN_TAG),
      ]);
      arrangeOpen(rows);

      arrangeFwa(130000);
      expect(await inactiveWeights(mode)).toEqual(all("140k"));
      arrangeFwa(145000);
      expect(await inactiveWeights(mode)).toEqual(all("145k"));
    });

    it("uses only the guild-wide defer when the row's clan is not current", async () => {
      arrangeFwa(170000, "#QGRJ2222");
      // The roster mock also returns the other clan, so coverage counts all four members.
      prismaMock.playerActivity.count.mockResolvedValue(4);
      arrangeOpen(
        PLAYER_TAGS.flatMap((tag) => [
          open("guild-1", tag, 150000),
          open("guild-1", tag, 140000, CLAN_TAG),
        ]),
      );

      expect(await inactiveWeights(mode, "guild-1", false)).toEqual(all("150k"));
    });

    it("ignores another guild's open defers", async () => {
      arrangeFwa(140000);
      arrangeOpen(PLAYER_TAGS.map((tag) => open("guild-2", tag, 150000)));

      expect(await inactiveWeights(mode)).toEqual(all("140k"));
    });

    it("keeps a manual weight across refreshes while no FWA record applies", async () => {
      arrangeOpen(PLAYER_TAGS.map((tag) => open("guild-1", tag, 150000)));
      for (const [syncedAt, cached] of [
        ["2026-03-21T00:00:00.000Z", 170000],
        ["2026-09-21T00:00:00.000Z", 180000],
      ] as const) {
        arrangeFwa(0, CLAN_TAG, syncedAt);
        prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue(
          PLAYER_TAGS.map((playerTag) => ({ playerTag, latestKnownWeight: cached })),
        );
        prismaMock.playerCurrent.findMany.mockResolvedValue(
          PLAYER_TAGS.map((playerTag) => ({ playerTag, currentWeight: cached })),
        );

        await checkOpenWeightInputDefermentsForClan({ guildId: "guild-1", clanTag: CLAN_TAG });
        expect(await inactiveWeights(mode)).toEqual(all("150k"));
      }
      expect(prismaMock.weightInputDeferment.updateMany).not.toHaveBeenCalled();
    });
  });

  it("credits FWA, not the defer, when the two are equal", async () => {
    arrangeFwa(150000);
    arrangeOpen([open("guild-1", RETIRED_TAG, 150000)]);

    const resolved = await resolveLinkListDisplayWeightsByPlayerTags({
      guildId: "guild-1",
      clanTagByPlayerTag: new Map([[RETIRED_TAG, CLAN_TAG]]),
      playerTagsInOrder: [RETIRED_TAG],
    });

    expect(resolved.get(RETIRED_TAG)?.source).toBe("FwaClanMemberCurrent");
  });
});
