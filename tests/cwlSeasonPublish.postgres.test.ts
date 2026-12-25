import { PrismaClient } from "@prisma/client";
import { PermissionFlagsBits } from "discord.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * Publishing a season through CwlSeasonService and PostgreSQL, with a synthetic Clash API and Discord.
 * Skipped unless CWL_SEASON_PUBLISH_PG_TEST_URL names a disposable database.
 */
const databaseUrl = process.env.CWL_SEASON_PUBLISH_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "cwl_season_test");
  process.env.DATABASE_URL = databaseUrl;
}
const database = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const GUILD = "900000000000000001";
const ADMIN = "900000000000000002";
const BOT = "900000000000000003";
const CHANNEL = "channel-signups";
const NOW = new Date("2030-03-23T12:00:00Z");

const ALPHA = "#2PP0";
const BRAVO = "#2PP2";
const DELTA = "#2PP9";
const NOVA = "#2QQ0";

let live: Record<string, { name: string; leagueName: string }>;
const loadClan = async (tag: string) => {
  const clan = live[tag];
  if (!clan) throw new Error("not found");
  return clan;
};

const plain = (embeds: any[] = []) => embeds.map((embed) => JSON.parse(JSON.stringify(embed)));

/** An in-memory Discord: channels keep their messages; guild members keep their roles. */
function fakeDiscord() {
  const channels = new Map<string, any>();
  const roles = new Map<string, Set<string>>();
  const roleAdds: string[] = [];
  let sequence = 0;
  /** Set to make one send fail: before delivery ("reject") or after it ("lose": delivered, reply lost). */
  const faults: { send: null | ((payload: any) => "reject" | "lose" | null) } = { send: null };
  const gate: { send: null | Promise<void> } = { send: null };

  const channel = (id: string, options: { canSend?: boolean } = {}) => {
    if (channels.has(id)) return channels.get(id);
    const messages: any[] = [];
    const created = {
      id,
      messages: {
        list: messages,
        fetch: async (request: any) => {
          const query = typeof request === "string" ? { message: request } : request;
          if (query.message) {
            const found = messages.find((entry) => entry.id === query.message);
            if (!found) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
            return found;
          }
          const newest = [...messages].reverse();
          const start = query.before ? newest.findIndex((entry) => entry.id === query.before) + 1 : 0;
          return new Map(newest.slice(start, start + query.limit).map((entry) => [entry.id, entry]));
        },
      },
      canSend: options.canSend ?? true,
      isTextBased: () => true,
      permissionsFor: () => ({
        has: (flags: any) => created.canSend || flags === PermissionFlagsBits.ReadMessageHistory,
      }),
      send: async (payload: any) => {
        await gate.send;
        const fault = faults.send?.(payload);
        if (fault === "reject") throw new Error("Missing Permissions");
        const messageId = `message-${(sequence += 1)}`;
        const message = {
          id: messageId,
          channelId: id,
          url: `https://discord.com/channels/${GUILD}/${id}/${messageId}`,
          author: { id: BOT },
          createdAt: new Date(),
          createdTimestamp: Date.now(),
          components: payload.components ?? [],
          embeds: plain(payload.embeds),
          edit: async (next: any) => {
            if (next.embeds) message.embeds = plain(next.embeds);
          },
          delete: async () => {
            messages.splice(messages.indexOf(message), 1);
          },
        };
        messages.push(message);
        if (fault === "lose") throw new Error("socket hang up");
        return message;
      },
    };
    channels.set(id, created);
    return created;
  };

  const client = {
    user: { id: BOT },
    channels: {
      fetch: async (id: string) => {
        const found = channels.get(id);
        if (!found) throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
        return found;
      },
    },
    guilds: {
      fetch: async () => ({
        id: GUILD,
        roles: { fetch: async (id: string) => ({ id }) },
        members: {
          fetch: async (userId: string) => {
            const own = roles.get(userId) ?? new Set<string>();
            roles.set(userId, own);
            return {
              roles: {
                cache: { has: (roleId: string) => own.has(roleId) },
                add: async (roleId: string) => {
                  own.add(roleId);
                  roleAdds.push(`${userId}:${roleId}`);
                },
              },
            };
          },
        },
      }),
    },
  } as any;

  const all = () => [...channels.values()].flatMap((entry) => entry.messages.list);
  /** Every roster signup post anywhere, oldest first. */
  const sent = () => all().filter((message) => message.components.length > 0);
  /** Every message of a season index. */
  const index = () => all().filter((message) => message.components.length === 0);
  const indexText = () => index().map((message) => message.embeds[0].description).join("\n\n");
  return { client, channel, channels, sent, index, indexText, faults, gate, roleAdds };
}

let discord: ReturnType<typeof fakeDiscord>;
let clock: Date;
let afterStep: ((step: string) => void) | undefined;

async function service() {
  const { CwlSeasonService } = await import("../src/services/CwlSeasonService");
  return new CwlSeasonService({ loadClan, now: () => clock, afterStep: (step) => afterStep?.(step) });
}

/** Open next month's draft and return what a confirmation needs. */
async function draft() {
  const panel = await service();
  const view = await panel.open({ guildId: GUILD, userId: ADMIN });
  return { panel, draftId: view.draftId, view };
}

/** Confirm exactly what the preview shows now. */
async function publish(input: { draftId: string; channelId?: string; fingerprint?: string }) {
  const panel = await service();
  const fingerprint =
    input.fingerprint ??
    (await panel.preview({ guildId: GUILD, draftId: input.draftId }))
      .publication.fingerprint;
  return panel.publish({
    guildId: GUILD,
    draftId: input.draftId,
    userId: ADMIN,
    channelId: input.channelId ?? CHANNEL,
    fingerprint,
    client: discord.client,
  });
}

async function seedRegistry(season = "2030-03") {
  for (const [index, tag] of [ALPHA, BRAVO, DELTA].entries()) {
    await database.cwlTrackedClan.create({
      data: { season, tag, name: `Old ${tag}`, leagueLabel: "Old league", createdAt: new Date(2030, 0, index + 1) },
    });
  }
}

async function seedRoster(clanTag: string, title: string, data: Record<string, unknown> = {}) {
  return database.roster.create({
    data: { guildId: GUILD, rosterType: "CWL", rosterCategory: "signup", clanTag, title, timezone: "UTC", ...data },
  });
}

const titlesOf = async (season: string) =>
  (await database.roster.findMany({ where: { title: { contains: season } }, orderBy: { title: "asc" } })).map(
    (roster) => roster.title,
  );
const registry = async (season: string) =>
  (await database.cwlTrackedClan.findMany({ where: { season }, orderBy: { tag: "asc" } })).map((row) => row.tag);
const lifecycle = async (id: string) => (await database.roster.findUniqueOrThrow({ where: { id } })).lifecycleState;

const APRIL_TITLES = ["Champions 3 | Alpha | 2030-04", "Masters 1 | Bravo | 2030-04"];

afterAll(async () => {
  await database.$disconnect();
});

describe.skipIf(!databaseUrl)("CWL season publishing on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      [
        "CwlSeasonDraft",
        "CwlSeasonDraftClan",
        "CwlTrackedClan",
        "Roster",
        "PlayerLink",
        "ExternalPlayerWeightCurrent",
        "BotSetting",
      ],
      "cwl_season_test",
    );
    live = {
      [ALPHA]: { name: "Alpha", leagueName: "Champion League III" },
      [BRAVO]: { name: "Bravo", leagueName: "Master League I" },
      [DELTA]: { name: "Delta", leagueName: "Crystal League I" },
      [NOVA]: { name: "Nova", leagueName: "Unranked" },
    };
    discord = fakeDiscord();
    discord.channel(CHANNEL);
    clock = NOW;
    afterStep = undefined;
    await seedRegistry();
  });

  it("registers, creates and posts the target month's rosters, leaving this month untouched", async () => {
    const march = await database.cwlTrackedClan.findMany({ orderBy: { tag: "asc" } });
    const { draftId } = await draft();

    const result = await publish({ draftId });

    expect(result.complete).toBe(true);
    expect(result.clans.map((clan) => [clan.title, clan.outcome])).toEqual(
      APRIL_TITLES.map((title) => [title, "published"]),
    );
    expect(await registry("2030-04")).toEqual([ALPHA, BRAVO]);
    expect(await database.cwlTrackedClan.findMany({ where: { season: "2030-03" }, orderBy: { tag: "asc" } })).toEqual(
      march,
    );
    const rosters = await database.roster.findMany({ orderBy: { title: "asc" }, include: { signups: true } });
    expect(rosters.map((roster) => roster.title)).toEqual(APRIL_TITLES);
    expect(rosters.map((roster) => roster.postedChannelId)).toEqual([CHANNEL, CHANNEL]);
    expect(rosters[0]).toMatchObject({
      rosterType: "CWL",
      rosterCategory: "signup",
      clanTag: ALPHA,
      lifecycleState: "OPEN",
      startsAt: new Date("2030-03-23T08:00:00Z"),
      endsAt: new Date("2030-04-01T08:00:00Z"),
      signups: [],
    });
    expect(discord.sent()).toHaveLength(2);
    const { rosterService } = await import("../src/services/RosterService");
    expect((await rosterService.findCwlRosterForClan({ guildId: GUILD, clanTag: ALPHA, season: "2030-04" }))?.id).toBe(
      rosters[0].id,
    );
  });

  /** Exactly one roster, post and registry row per clan, however publishing got there. */
  async function expectPublishedOnce() {
    expect(await titlesOf("2030-04")).toEqual(APRIL_TITLES);
    expect(await registry("2030-04")).toEqual([ALPHA, BRAVO]);
    const rosters = await database.roster.findMany({ where: { title: { contains: "2030-04" } } });
    expect(discord.sent().map((message) => message.id).sort()).toEqual(
      rosters.map((roster) => roster.postedMessageId).sort(),
    );
  }

  it("does nothing more when the same confirmation is repeated", async () => {
    const { draftId, panel } = await draft();
    const { fingerprint } = (await panel.preview({ guildId: GUILD, draftId })).publication;
    await publish({ draftId, fingerprint });

    const again = await publish({ draftId, fingerprint });

    expect(again.complete).toBe(true);
    expect(again.clans.map((clan) => clan.outcome)).toEqual(["already", "already"]);
    await expectPublishedOnce();
  });

  it.each(["registry", "created", "channel", "posted", "done", "index", "closed"])(
    "finishes without duplicates after stopping at the '%s' step",
    async (step) => {
      const old = await seedRoster(ALPHA, "Champions 3 | Alpha | 2030-03");
      const { draftId } = await draft();
      afterStep = (name) => {
        if (name === step) throw new Error("crash");
      };
      await expect(publish({ draftId })).rejects.toThrow("crash");
      expect(await lifecycle(old.id)).toBe(step === "closed" ? "CLOSED" : "OPEN");
      afterStep = undefined;

      const result = await publish({ draftId });

      expect(result.complete).toBe(true);
      expect(await lifecycle(old.id)).toBe("CLOSED");
      await expectPublishedOnce();
    },
  );

  it("adopts a message that was delivered before the reply was lost", async () => {
    const { draftId } = await draft();
    discord.faults.send = () => "lose";
    const first = await publish({ draftId });
    expect(first.complete).toBe(false);
    discord.faults.send = null;

    const second = await publish({ draftId });

    expect(second.complete).toBe(true);
    await expectPublishedOnce();
  });

  it("reports a clan that failed and publishes only that one on the next attempt", async () => {
    const old = await seedRoster(ALPHA, "Champions 3 | Alpha | 2030-03");
    const { draftId } = await draft();
    let sends = 0;
    discord.faults.send = () => ((sends += 1) === 2 ? "reject" : null);

    const first = await publish({ draftId });

    expect(first.clans.map((clan) => clan.outcome)).toEqual(["published", "failed"]);
    expect(first.complete).toBe(false);
    expect(first.closed).toEqual([]);
    expect(await lifecycle(old.id)).toBe("OPEN");
    discord.faults.send = null;

    const second = await publish({ draftId });

    expect(second.clans.map((clan) => clan.outcome)).toEqual(["already", "published"]);
    expect(second.closed).toEqual(["Champions 3 | Alpha | 2030-03"]);
    await expectPublishedOnce();
  });

  it("lets only one of two simultaneous confirmations publish", async () => {
    const { draftId, panel } = await draft();
    const { fingerprint } = (await panel.preview({ guildId: GUILD, draftId })).publication;
    let release!: () => void;
    discord.gate.send = new Promise<void>((resolve) => (release = resolve));
    const first = publish({ draftId, fingerprint });
    await vi.waitFor(async () => expect(await database.roster.count()).toBe(1));

    await expect(publish({ draftId, fingerprint })).rejects.toThrow("already being published");
    await expect(
      panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setDecision", clanTag: BRAVO, decision: "SKIP" } }),
    ).rejects.toThrow("being published");
    release();

    expect((await first).complete).toBe(true);
    await expectPublishedOnce();
  });

  it("cannot store two panel-made rosters for one clan and month, even without the lease", async () => {
    const { rosterService } = await import("../src/services/RosterService");
    const create = () =>
      rosterService.createRoster({
        guildId: GUILD,
        rosterType: "CWL",
        name: "Alpha",
        seasonPublishKey: `${GUILD}:2030-04:${ALPHA}`,
      });
    const attempts = await Promise.allSettled([create(), create()]);

    expect(attempts.map((attempt) => attempt.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await database.roster.count()).toBe(1);
  });

  it("takes over from a publisher that died without letting go", async () => {
    const { draftId } = await draft();
    await database.cwlSeasonDraft.update({
      where: { id: draftId },
      data: { publishLeaseToken: "dead", publishLeaseExpiresAt: new Date(NOW.getTime() + 60_000) },
    });
    await expect(publish({ draftId })).rejects.toThrow("already being published");
    clock = new Date(NOW.getTime() + 61_000);

    expect((await publish({ draftId })).complete).toBe(true);
    await expectPublishedOnce();
  });

  it("closes only earlier rosters, and only the ones the preview listed", async () => {
    const earlier = await seedRoster(ALPHA, "Champions 3 | Alpha | 2030-03");
    const untitled = await seedRoster(DELTA, "Delta signups", { lifecycleState: "ACTIVE" });
    const later = await seedRoster(DELTA, "Delta CWL Signup (2030-05)");
    const fwa = await seedRoster(ALPHA, "FWA 2030-03", { rosterType: "FWA" });
    const otherGuild = await seedRoster(ALPHA, "Other 2030-03", { guildId: "other" });
    await database.rosterSignup.create({
      data: { rosterId: earlier.id, playerTag: "#PPPP00", discordUserId: "member" },
    });
    const { draftId, panel } = await draft();
    const preview = await panel.preview({ guildId: GUILD, draftId });
    expect(preview.publication.closing.map((roster) => roster.id).sort()).toEqual([earlier.id, untitled.id].sort());

    await publish({ draftId });

    expect(await lifecycle(earlier.id)).toBe("CLOSED");
    expect(await lifecycle(untitled.id)).toBe("CLOSED");
    for (const kept of [later, fwa, otherGuild]) expect(await lifecycle(kept.id)).toBe("OPEN");
    expect(await database.rosterSignup.count()).toBe(1);
    expect(await database.roster.count()).toBe(7);
  });

  it("leaves a retired clan out of the target month but keeps a skipped one listed", async () => {
    const { draftId, panel } = await draft();
    await panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setDecision", clanTag: BRAVO, decision: "SKIP" } });

    await publish({ draftId });

    expect(await registry("2030-04")).toEqual([ALPHA, BRAVO]);
    expect(await registry("2030-03")).toEqual([ALPHA, BRAVO, DELTA]);
    expect(await titlesOf("2030-04")).toEqual(["Champions 3 | Alpha | 2030-04"]);
  });

  it("does not create a second roster beside one made by hand, and waits for it to be posted", async () => {
    const old = await seedRoster(BRAVO, "Masters 1 | Bravo | 2030-03");
    const hand = await seedRoster(ALPHA, "Alpha CWL Signup (2030-04)");
    const { draftId, panel } = await draft();
    const preview = await panel.preview({ guildId: GUILD, draftId });
    expect(preview.publication.items.map((item) => item.status)).toEqual(["hand_made", "pending"]);

    const first = await publish({ draftId });

    expect(first.clans[0]).toMatchObject({ outcome: "hand_made", detail: expect.stringContaining("/roster post") });
    expect(first.complete).toBe(false);
    expect(await lifecycle(old.id)).toBe("OPEN");
    expect(await database.roster.count({ where: { clanTag: ALPHA } })).toBe(1);

    await database.roster.update({ where: { id: hand.id }, data: { postedMessageId: "by-hand", postedChannelId: CHANNEL } });
    const second = await publish({ draftId });

    expect(second.complete).toBe(true);
    expect(await lifecycle(old.id)).toBe("CLOSED");
    expect(await lifecycle(hand.id)).toBe("OPEN");
    expect(discord.sent()).toHaveLength(1);
  });

  it("publishes a clan added afterwards on its own, without reposting or renaming the others", async () => {
    const { draftId, panel } = await draft();
    await publish({ draftId });
    live[NOVA] = { name: "Nova", leagueName: "Unranked" };
    const set = (change: any) => panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change });
    await set({ kind: "setNewSeeds", normal: NOVA, lazy: "" });
    await set({ kind: "setSeedTarget", clanTag: NOVA, target: "CH3" });
    await expect(set({ kind: "setDecision", clanTag: ALPHA, decision: "SKIP" })).rejects.toThrow("already published");
    const reopened = await seedRoster(DELTA, "Delta | 2030-03");

    const result = await publish({ draftId });

    expect(result.clans.map((clan) => [clan.title, clan.outcome])).toEqual([
      ["Champions 3 [B] | Nova | 2030-04", "published"],
      ["Champions 3 | Alpha | 2030-04", "already"],
      ["Masters 1 | Bravo | 2030-04", "already"],
    ]);
    expect(discord.sent()).toHaveLength(3);
    expect(await registry("2030-04")).toEqual([ALPHA, BRAVO, NOVA]);
    expect(await lifecycle(reopened.id)).toBe("OPEN");
  });

  it("gives each signed-up member the roster role once, and removes none", async () => {
    const { draftId, panel } = await draft();
    await panel.apply({
      guildId: GUILD,
      draftId,
      userId: ADMIN,
      change: { kind: "setRules", scope: { kind: "clan", clanTag: ALPHA }, rules: { rosterRoleId: "700000000000000001" } },
    });
    afterStep = (name) => {
      if (name === "created") throw new Error("crash");
    };
    await expect(publish({ draftId })).rejects.toThrow("crash");
    const roster = await database.roster.findFirstOrThrow({ where: { clanTag: ALPHA } });
    expect(roster.rosterRoleId).toBe("700000000000000001");
    await database.rosterSignup.create({ data: { rosterId: roster.id, playerTag: "#PPPP00", discordUserId: "800000000000000001" } });
    afterStep = (name) => {
      if (name === "posted") throw new Error("crash");
    };
    await expect(publish({ draftId })).rejects.toThrow("crash");
    afterStep = undefined;

    await publish({ draftId });

    expect(discord.roleAdds).toEqual(["800000000000000001:700000000000000001"]);
  });

  it("imports members again after a failed import, without a second roster", async () => {
    const { rosterService } = await import("../src/services/RosterService");
    const imports = vi.spyOn(rosterService, "importRosterMembers").mockRejectedValue(new Error("unavailable"));
    clock = new Date("2030-04-01T00:00:00Z");
    const { draftId, panel } = await draft();
    await panel.apply({
      guildId: GUILD,
      draftId,
      userId: ADMIN,
      change: { kind: "setRules", scope: { kind: "clan", clanTag: ALPHA }, rules: { importMembers: true } },
    });

    const first = await publish({ draftId });
    expect(first.clans.map((clan) => clan.outcome)).toEqual(["failed", "published"]);
    expect(discord.sent()).toHaveLength(1);
    imports.mockResolvedValue({ importedCount: 0, skippedCount: 0 });
    imports.mockClear();

    expect((await publish({ draftId })).complete).toBe(true);
    expect(imports).toHaveBeenCalledTimes(1);
    await expectPublishedOnce();
    imports.mockRestore();
  });

  it("posts to the configured channel and keeps a channel once it has aimed there", async () => {
    discord.channel("configured");
    discord.channel("elsewhere");
    const { draftId, panel } = await draft();
    await panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setSettings", values: { channelId: "configured" } } });
    discord.faults.send = () => "lose";
    await publish({ draftId });
    discord.faults.send = null;
    await panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setSettings", values: { channelId: "elsewhere" } } });

    await publish({ draftId });

    expect(discord.sent().map((message) => message.channelId)).toEqual(["configured", "configured"]);
    await expectPublishedOnce();
  });

  it("remembers the confirming channel when none is configured", async () => {
    discord.channel("second");
    const { draftId } = await draft();
    afterStep = (name) => {
      if (name === "done") throw new Error("crash");
    };
    await expect(publish({ draftId })).rejects.toThrow("crash");
    afterStep = undefined;

    await publish({ draftId, channelId: "second" });

    expect(discord.sent().map((message) => message.channelId)).toEqual([CHANNEL, CHANNEL]);
  });

  it("sends nothing to a channel the bot cannot post in, and uses a corrected one", async () => {
    discord.channel("locked", { canSend: false });
    discord.channel("open");
    const { draftId, panel } = await draft();
    const use = (channelId: string) =>
      panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setSettings", values: { channelId } } });
    await use("locked");

    const first = await publish({ draftId });
    expect(first.clans.map((clan) => clan.outcome)).toEqual(["failed", "failed"]);
    expect(first.clans[0].detail).toContain("cannot post in <#locked>");
    await use("open");

    expect((await publish({ draftId })).complete).toBe(true);
    await expectPublishedOnce();
  });

  const set = async (draftId: string, change: any) =>
    (await service()).apply({ guildId: GUILD, draftId, userId: ADMIN, change });
  /** Stop publishing once the first roster exists but has no signup message. */
  async function stopAfterCreating(draftId: string) {
    afterStep = (name) => {
      if (name === "created") throw new Error("crash");
    };
    await expect(publish({ draftId })).rejects.toThrow("crash");
    afterStep = undefined;
    return database.roster.findFirstOrThrow({ where: { clanTag: ALPHA, title: { contains: "2030-04" } } });
  }

  it("reopens a roster that was auto-closed before it was ever posted, with the planned dates", async () => {
    const { draftId } = await draft();
    const roster = await stopAfterCreating(draftId);
    clock = new Date("2030-04-02T00:00:00Z");
    const { rosterService } = await import("../src/services/RosterService");
    await rosterService.closeDueRosters(clock);
    expect(await lifecycle(roster.id)).toBe("CLOSED");
    await set(draftId, { kind: "setSettings", values: { closeDay: "3" } });

    expect((await publish({ draftId })).complete).toBe(true);

    expect(await database.roster.findUniqueOrThrow({ where: { id: roster.id } })).toMatchObject({
      lifecycleState: "OPEN",
      endsAt: new Date("2030-04-03T08:00:00Z"),
    });
    await expectPublishedOnce();
  });

  it("reports a closed, never posted roster that has signups instead of posting it closed", async () => {
    const old = await seedRoster(ALPHA, "Champions 3 | Alpha | 2030-03");
    const { draftId } = await draft();
    const roster = await stopAfterCreating(draftId);
    await database.rosterSignup.create({ data: { rosterId: roster.id, playerTag: "#PPPP00", discordUserId: "member" } });
    await database.roster.update({ where: { id: roster.id }, data: { lifecycleState: "CLOSED" } });

    const result = await publish({ draftId });

    expect(result.clans[0]).toMatchObject({ outcome: "failed", detail: expect.stringContaining("/roster edit") });
    expect(result.complete).toBe(false);
    expect(await lifecycle(old.id)).toBe("OPEN");
    expect(discord.sent()).toHaveLength(1);
  });

  it("does not import this month's members into next month's roster, and says so", async () => {
    const { rosterService } = await import("../src/services/RosterService");
    const imports = vi.spyOn(rosterService, "importRosterMembers");
    const { draftId, panel } = await draft();
    await set(draftId, { kind: "setRules", scope: { kind: "clan", clanTag: ALPHA }, rules: { importMembers: true } });
    const preview = await panel.preview({ guildId: GUILD, draftId });
    expect(preview.publication.notImported).toEqual([APRIL_TITLES[0]]);

    const result = await publish({ draftId });

    expect(result.clans[0]).toMatchObject({ outcome: "published", detail: expect.stringContaining("not imported") });
    expect(imports).not.toHaveBeenCalled();
    expect(await database.roster.findFirstOrThrow({ where: { clanTag: ALPHA } })).toMatchObject({ importMembers: false });
    imports.mockRestore();
  });

  it("leaves open the earlier rosters the organiser excluded", async () => {
    const closes = await seedRoster(ALPHA, "Champions 3 | Alpha | 2030-03");
    const stays = await seedRoster(DELTA, "Delta | 2030-03");
    const { draftId, panel } = await draft();
    const before = (await panel.preview({ guildId: GUILD, draftId })).publication;
    await set(draftId, { kind: "setKeptOpen", shown: [closes.id, stays.id], kept: [stays.id] });
    const after = (await (await service()).preview({ guildId: GUILD, draftId })).publication;
    expect(after.closing.map((roster) => roster.id)).toEqual([closes.id]);
    expect(after.earlier.map((roster) => roster.keep)).toEqual([false, true]);
    await expect(publish({ draftId, fingerprint: before.fingerprint })).rejects.toThrow("changed after this preview");

    await publish({ draftId });

    expect(await lifecycle(closes.id)).toBe("CLOSED");
    expect(await lifecycle(stays.id)).toBe("OPEN");
  });

  it("draws next month's signup board from that month's registry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { draftId } = await draft();

    await publish({ draftId });
    vi.useRealTimers();

    const boards = JSON.stringify(discord.sent().map((message) => message.embeds));
    expect(boards).not.toContain("Old #2PP");
    expect(boards).not.toContain("Old league");
  });

  it("takes a clan retired after publishing out of the target month's registry", async () => {
    const { draftId } = await draft();
    await set(draftId, { kind: "setDecision", clanTag: BRAVO, decision: "SKIP" });
    await publish({ draftId });
    expect(await registry("2030-04")).toEqual([ALPHA, BRAVO]);
    await set(draftId, { kind: "setDecision", clanTag: BRAVO, decision: "RETIRE" });
    const { publication } = await (await service()).preview({ guildId: GUILD, draftId });
    expect(publication.registryChanges).toBe(1);

    await publish({ draftId });

    expect(await registry("2030-04")).toEqual([ALPHA]);
    expect(await registry("2030-03")).toEqual([ALPHA, BRAVO, DELTA]);
  });

  it("moves to a newly chosen channel after Discord refused the send in the old one", async () => {
    discord.channel("first");
    discord.channel("second");
    const { draftId } = await draft();
    await set(draftId, { kind: "setSettings", values: { channelId: "first" } });
    discord.faults.send = () => "reject";
    await publish({ draftId });
    discord.faults.send = null;
    await set(draftId, { kind: "setSettings", values: { channelId: "second" } });

    expect((await publish({ draftId })).complete).toBe(true);

    expect(discord.sent().map((message) => message.channelId)).toEqual(["second", "second"]);
    await expectPublishedOnce();
  });

  it("unlists a new seed removed after publishing, and lists a retired clan entered again", async () => {
    const { draftId } = await draft();
    await set(draftId, { kind: "setNewSeeds", normal: NOVA, lazy: "" });
    await set(draftId, { kind: "setDecision", clanTag: NOVA, decision: "SKIP" });
    await set(draftId, { kind: "setDecision", clanTag: BRAVO, decision: "RETIRE" });
    await publish({ draftId });
    expect(await registry("2030-04")).toEqual([ALPHA, NOVA]);

    await set(draftId, { kind: "setNewSeeds", normal: BRAVO, lazy: "" });
    expect(await registry("2030-04")).toEqual([ALPHA]);
    await set(draftId, { kind: "setSeedTarget", clanTag: BRAVO, target: "CH3" });
    await publish({ draftId });

    expect(await registry("2030-04")).toEqual([ALPHA, BRAVO]);
  });

  it("unlists a new seed removed once its CWL month has started", async () => {
    const { draftId } = await draft();
    await set(draftId, { kind: "setNewSeeds", normal: NOVA, lazy: "" });
    await set(draftId, { kind: "setDecision", clanTag: NOVA, decision: "SKIP" });
    await publish({ draftId });
    clock = new Date("2030-04-01T00:00:00Z");

    await set(draftId, { kind: "setNewSeeds", normal: "", lazy: "" });

    expect(await registry("2030-04")).toEqual([ALPHA, BRAVO]);
  });

  it("imports members on a retry in the CWL month when the roster was created before it", async () => {
    const { rosterService } = await import("../src/services/RosterService");
    const imports = vi.spyOn(rosterService, "importRosterMembers").mockResolvedValue({ importedCount: 0, skippedCount: 0 } as any);
    const { draftId } = await draft();
    await set(draftId, { kind: "setRules", scope: { kind: "clan", clanTag: ALPHA }, rules: { importMembers: true } });
    discord.faults.send = () => "reject";
    await publish({ draftId });
    expect(imports).not.toHaveBeenCalled();
    discord.faults.send = null;
    clock = new Date("2030-04-01T00:00:00Z");

    expect((await publish({ draftId })).complete).toBe(true);

    expect(imports).toHaveBeenCalledTimes(1);
    imports.mockRestore();
  });

  it("does not turn a published preset role into a clan's own role next season", async () => {
    const { draftId } = await draft();
    const preset = (rosterRoleId: string) => ({
      kind: "setRules",
      scope: { kind: "preset", league: "CH3", clanType: "LAZY" },
      rules: { rosterRoleId },
    });
    await set(draftId, preset("700000000000000001"));
    await publish({ draftId });
    const reopened = await (await service()).open({ guildId: GUILD, userId: ADMIN, season: "2030-04" });
    expect(reopened.clans.find((clan) => clan.tag === ALPHA)!.clanRoles?.rosterRoleId).toBeUndefined();
    await set(draftId, preset("700000000000000002"));
    clock = new Date("2030-04-10T00:00:00Z");

    const next = await (await service()).open({ guildId: GUILD, userId: ADMIN });

    const alpha = next.clans.find((clan) => clan.tag === ALPHA)!;
    expect(alpha.rules.rosterRoleId).toBe("700000000000000002");
    expect(alpha.clanRoles?.rosterRoleId).toBeUndefined();
  });

  async function sign(rosterId: string, playerTag: string, weight: number | null) {
    await database.rosterSignup.create({ data: { rosterId, playerTag, discordUserId: "800000000000000001" } });
    if (weight !== null) {
      await database.externalPlayerWeightCurrent.create({ data: { playerTag, weight, measuredAt: NOW, source: "test" } });
    }
  }
  const rosterOf = (clanTag: string) => database.roster.findFirstOrThrow({ where: { clanTag, title: { contains: "2030-04" } } });
  /** Redraw one roster post, as every signup change does. */
  async function redraw(rosterId: string) {
    const { rosterService } = await import("../src/services/RosterService");
    await rosterService.refreshPostedRoster({ rosterId, client: discord.client });
  }
  /** A draft with one new Champions 2 seed alongside the two carried clans. */
  async function seeded() {
    const made = await draft();
    live[NOVA] = { name: "Nova", leagueName: "Unranked" };
    await made.panel.apply({
      guildId: GUILD,
      draftId: made.draftId,
      userId: ADMIN,
      change: { kind: "setNewSeeds", normal: NOVA, lazy: "" },
    });
    return made;
  }

  it("rehearses two seasons: five seeds, signups, readiness, then the next month's rollover", async () => {
    const seeds = [NOVA, "#2QQ2", "#2QQ8", "#2QQ9", "#2QQC"];
    for (const [index, tag] of seeds.entries()) live[tag] = { name: `Seed ${index + 1}`, leagueName: "Unranked" };
    const march = await seedRoster(ALPHA, "Champions 3 | Alpha | 2030-03");
    const { draftId } = await draft();
    await set(draftId, { kind: "setNewSeeds", normal: seeds[0], lazy: seeds.slice(1).join(" ") });

    expect((await publish({ draftId })).complete).toBe(true);

    expect(await lifecycle(march.id)).toBe("CLOSED");
    expect(await database.roster.count({ where: { title: { contains: "2030-04" } } })).toBe(7);
    expect(discord.sent()).toHaveLength(7);
    expect(discord.index()).toHaveLength(1);
    const [first, second] = await Promise.all(seeds.slice(0, 2).map(rosterOf));
    const tags = [...[..."0289PYLQGRJCUV"].map((c) => `#PPPP${c}0`), "#PPPP08"];
    for (const tag of tags) await sign(first.id, tag, 186_000);
    // The same account on a second seed must not be counted again.
    await database.rosterSignup.create({ data: { rosterId: second.id, playerTag: tags[0], discordUserId: "800000000000000001" } });
    await sign(second.id, "#PPPP22", null);
    await redraw(second.id);
    await vi.waitFor(() => expect(discord.indexText()).toContain("15/15 at 185,000+"));
    expect(discord.indexText()).toContain("0/15 at 185,000+ · 1 unknown weight");

    clock = new Date("2030-04-23T12:00:00Z");
    // By the next publishing day the seeds have played a CWL and hold a war league.
    for (const tag of seeds) live[tag] = { ...live[tag], leagueName: "Champion League II" };
    const next = await (await service()).open({ guildId: GUILD, userId: ADMIN });
    expect(next.season).toBe("2030-05");
    expect(next.clans.map((clan) => clan.tag).sort()).toEqual([ALPHA, BRAVO, ...seeds].sort());
    const result = await publish({ draftId: next.draftId });

    expect(result.complete).toBe(true);
    const april = await database.roster.findMany({ where: { title: { contains: "2030-04" } } });
    expect(april.map((roster) => roster.lifecycleState)).toEqual(Array(7).fill("CLOSED"));
    expect(await database.roster.count({ where: { title: { contains: "2030-05" }, lifecycleState: "OPEN" } })).toBe(7);
    expect(await database.rosterSignup.count()).toBe(17);
    expect(await registry("2030-04")).toHaveLength(7);
    expect(discord.index()).toHaveLength(2);
    expect((await publish({ draftId: next.draftId })).clans.map((clan) => clan.outcome)).toEqual(Array(7).fill("already"));
    expect(discord.sent()).toHaveLength(14);
  });

  it("posts one index linking every roster in league order, after the rosters", async () => {
    const { draftId } = await seeded();

    await publish({ draftId });

    expect(discord.index()).toHaveLength(1);
    const text = discord.indexText();
    const [nova, alpha, bravo] = await Promise.all([NOVA, ALPHA, BRAVO].map(rosterOf));
    const positions = [nova, alpha, bravo].map((roster) => text.indexOf(roster.postedMessageUrl!));
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(text).toContain("0 signups");
    expect(text).toContain("0/15 at 185,000+");
    expect(discord.index()[0].embeds[0].title).toBe("CWL 2030-04 signups");
  });

  it("keeps the index current as people sign up and leave, editing it in place", async () => {
    const { draftId } = await seeded();
    await publish({ draftId });
    const message = discord.index()[0];
    const seed = await rosterOf(NOVA);
    await sign(seed.id, "#PPPP00", 190_000);
    await sign(seed.id, "#PPPP02", 100_000);
    await sign(seed.id, "#PPPP08", null);

    await redraw(seed.id);

    await vi.waitFor(() => expect(discord.indexText()).toContain("3 signups"));
    expect(discord.indexText()).toContain("1/15 at 185,000+ · 1 unknown weight");
    expect(discord.index().map((entry) => entry.id)).toEqual([message.id]);

    await database.rosterSignup.deleteMany({ where: { rosterId: seed.id } });
    await redraw(seed.id);

    await vi.waitFor(() => expect(discord.indexText()).toContain("0/15"));
    expect(discord.index()).toHaveLength(1);
  });

  it("adopts an index message that was delivered before the reply was lost, and closes nothing until it is out", async () => {
    const old = await seedRoster(ALPHA, "Champions 3 | Alpha | 2030-03");
    const { draftId } = await draft();
    discord.faults.send = (payload) => (payload.components ? null : "lose");

    const first = await publish({ draftId });

    expect(first.complete).toBe(false);
    expect(first.indexProblem).toContain("index");
    expect(await lifecycle(old.id)).toBe("OPEN");
    discord.faults.send = null;

    const second = await publish({ draftId });

    expect(second.complete).toBe(true);
    expect(discord.index()).toHaveLength(1);
    expect(await lifecycle(old.id)).toBe("CLOSED");
  });

  it("moves the index to a newly chosen channel when the old one can no longer be checked", async () => {
    discord.channel("second");
    const { draftId } = await draft();
    discord.faults.send = (payload) => (payload.components ? null : "reject");
    await publish({ draftId });
    discord.faults.send = null;
    const old = discord.channel(CHANNEL);
    for (let i = 0; i < 1100; i += 1) {
      old.messages.list.push({ id: `noise-${i}`, author: { id: "someone" }, createdTimestamp: clock.getTime() + i, components: [1], embeds: [] });
    }
    await set(draftId, { kind: "setSettings", values: { channelId: "second" } });

    const result = await publish({ draftId });

    expect(result.indexProblem ?? null).toBeNull();
    expect(discord.index().map((message) => message.channelId)).toEqual(["second"]);
  });

  it("offers publishing again after an index redraw that stopped part way", async () => {
    const { draftId, panel } = await draft();
    await publish({ draftId });
    await database.cwlSeasonDraft.update({
      where: { id: draftId },
      data: { indexLeaseToken: "died", indexLeaseExpiresAt: new Date("2030-03-01T00:00:00Z") },
    });

    expect((await panel.preview({ guildId: GUILD, draftId })).publication.indexPending).toBe(true);
  });

  it("leaves rosters that were never posted out of the index", async () => {
    await seedRoster(DELTA, "Private draft | 2030-04");
    const { draftId } = await draft();

    await publish({ draftId });

    expect(discord.indexText()).not.toContain("Private draft");
  });

  it("picks up a clan added afterwards in the same index message", async () => {
    const { draftId, panel } = await draft();
    await publish({ draftId });
    const id = discord.index()[0].id;
    live[NOVA] = { name: "Nova", leagueName: "Unranked" };
    await panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setNewSeeds", normal: NOVA, lazy: "" } });

    await publish({ draftId });

    expect(discord.index().map((message) => message.id)).toEqual([id]);
    expect(discord.indexText()).toContain("Nova");
  });

  it("offers to publish again when the index of a published season could not be updated", async () => {
    const { draftId, panel } = await draft();
    await publish({ draftId });
    const channel = discord.channel(CHANNEL);
    channel.canSend = false;
    await panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setSettings", values: { thresholds: { CH2: "186000" } } } });

    const preview = await panel.preview({ guildId: GUILD, draftId });
    expect(preview.publication.indexPending).toBe(true);
    const failed = await publish({ draftId });
    expect(failed.indexProblem).toContain("cannot post");
    channel.canSend = true;

    expect((await publish({ draftId })).complete).toBe(true);
    expect((await panel.preview({ guildId: GUILD, draftId })).publication.indexPending).toBe(false);
  });

  it("leaves a redraw to whoever holds the index, and offers publishing again if that never finishes", async () => {
    const { draftId, panel } = await draft();
    await publish({ draftId });
    await database.cwlSeasonDraft.update({
      where: { id: draftId },
      data: { indexLeaseToken: "other", indexLeaseExpiresAt: new Date(Date.now() + 60_000) },
    });
    const roster = await rosterOf(BRAVO);
    await sign(roster.id, "#PPPP00", 190_000);

    await redraw(roster.id);

    await vi.waitFor(async () =>
      expect((await panel.preview({ guildId: GUILD, draftId })).publication.indexPending).toBe(true),
    );
    expect(discord.indexText()).not.toContain("1 signup");
  });

  it("splits a long index past Discord's limit and removes messages it no longer needs", async () => {
    const { draftId } = await draft();
    for (let index = 0; index < 40; index += 1) {
      await seedRoster(ALPHA, `Extra ${index} ${"x".repeat(150)} 2030-04`, {
        postedChannelId: CHANNEL,
        postedMessageId: `hand-${index}`,
        postedMessageUrl: `https://discord.com/channels/${GUILD}/${CHANNEL}/hand-${index}`,
      });
    }

    await publish({ draftId });

    expect(discord.index().length).toBeGreaterThan(1);
    expect(discord.index().every((message) => message.embeds[0].description.length <= 4096)).toBe(true);
    expect(discord.indexText().match(/Extra \d+/g)).toHaveLength(40);
    const first = discord.index()[0].id;

    await database.roster.deleteMany({ where: { title: { startsWith: "Extra" } } });
    await redraw((await rosterOf(BRAVO)).id);

    await vi.waitFor(() => expect(discord.index()).toHaveLength(1));
    expect(discord.index()[0].id).toBe(first);
  });

  it("refuses a confirmation of a plan that has since changed, or whose signups would already be closed", async () => {
    const { draftId, panel } = await draft();
    const { fingerprint } = (await panel.preview({ guildId: GUILD, draftId })).publication;
    await panel.apply({ guildId: GUILD, draftId, userId: ADMIN, change: { kind: "setDecision", clanTag: BRAVO, decision: "SKIP" } });
    await expect(publish({ draftId, fingerprint })).rejects.toThrow("changed after this preview");

    clock = new Date("2030-03-01T00:00:00Z");
    const current = await panel.open({ guildId: GUILD, userId: ADMIN, season: "2030-03" });
    clock = new Date("2030-03-02T00:00:00Z");
    await expect(publish({ draftId: current.draftId })).rejects.toThrow("already be closed");
    expect(await database.roster.count()).toBe(0);
  });
});

/** A panel interaction; every payload it sends is kept in order. */
function press(customId: string, options: { admin?: boolean; expired?: boolean } = {}) {
  const sent: any[] = [];
  const direct: any[] = [];
  const keep = (into: any[]) => async (payload: unknown) => {
    into.push(typeof payload === "string" ? { content: payload } : JSON.parse(JSON.stringify(payload)));
  };
  return {
    sent,
    direct,
    customId,
    guildId: GUILD,
    channelId: CHANNEL,
    client: discord.client,
    user: { id: ADMIN, send: keep(direct) },
    member: { roles: { cache: new Map() } },
    memberPermissions: { has: () => options.admin ?? true },
    inGuild: () => true,
    isButton: () => true,
    deferUpdate: async () => undefined,
    editReply: options.expired
      ? async () => {
          throw Object.assign(new Error("Invalid Webhook Token"), { code: 50027 });
        }
      : keep(sent),
    reply: keep(sent),
    followUp: keep(sent),
    showModal: keep(sent),
  } as any;
}

const cocService = {
  getClan: async (tag: string) => {
    const clan = await loadClan(tag);
    return { name: clan.name, warLeague: { name: clan.leagueName } };
  },
} as any;

const buttons = (payload: any): any[] => (payload.components ?? []).flatMap((row: any) => row.components);
const button = (payload: any, label: string) => buttons(payload).find((entry) => entry.label === label);

describe.skipIf(!databaseUrl)("/roster season publishing on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["CwlSeasonDraft", "CwlSeasonDraftClan", "CwlTrackedClan", "Roster", "PlayerLink", "BotSetting"],
      "cwl_season_test",
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    live = {
      [ALPHA]: { name: "Alpha", leagueName: "Champion League III" },
      [BRAVO]: { name: "Bravo", leagueName: "Master League I" },
      [DELTA]: { name: "Delta", leagueName: "Crystal League I" },
    };
    discord = fakeDiscord();
    discord.channel(CHANNEL);
    await seedRegistry();
    await seedRoster(ALPHA, "Champions 3 | Alpha | 2030-03");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function run(customId: string, options: Parameters<typeof press>[1] = {}) {
    const { handleCwlSeasonInteraction } = await import("../src/commands/RosterSeason");
    const event = press(customId, options);
    await handleCwlSeasonInteraction(event, cocService);
    return event;
  }

  async function toConfirmation() {
    const { draftId } = await draft();
    const preview = (await run(`cwl-season:preview:${draftId}:0`)).sent.at(-1);
    const confirmation = (await run(button(preview, "Publish").custom_id)).sent.at(-1);
    return { preview, confirmation, confirm: button(confirmation, "Confirm publish").custom_id as string };
  }

  it("lists what will close, asks once, then publishes and reports", async () => {
    const { preview, confirmation, confirm } = await toConfirmation();
    expect(JSON.stringify(preview.embeds)).toContain("Closes after publishing (1)");
    expect(confirmation.embeds[0].description).toContain("Champions 3 | Alpha | 2030-03");
    expect(await database.roster.count()).toBe(1);

    const done = await run(confirm);

    expect(done.sent[0].content).toBe("Publishing…");
    expect(done.sent.map((payload) => payload.content)).toContain("Publishing… 1/2 · ✅ Champions 3 | Alpha | 2030-04");
    expect(done.sent.at(-1).embeds[0].title).toBe("CWL 2030-04 · published");
    expect(discord.sent()).toHaveLength(2);

    const after = (await run(button(done.sent.at(-1), "Preview").custom_id)).sent.at(-1);
    expect(button(after, "Publish").disabled).toBe(true);
  });

  it("lets the organiser keep an earlier roster open from the confirmation", async () => {
    const { draftId } = await draft();
    const old = await database.roster.findFirstOrThrow();
    const confirmation = (await run(`cwl-season:publish:${draftId}`)).sent.at(-1);
    const menu = buttons(confirmation)[0];

    const { handleCwlSeasonInteraction } = await import("../src/commands/RosterSeason");
    const picked = Object.assign(press(menu.custom_id), { values: [old.id] });
    await handleCwlSeasonInteraction(picked, cocService);

    expect(picked.sent.at(-1).embeds[0].description).toContain("Stays open");
    await run(button(picked.sent.at(-1), "Confirm publish").custom_id);
    expect(await lifecycle(old.id)).toBe("OPEN");
  });

  it("finishes and reports by direct message when the panel can no longer be edited", async () => {
    const { confirm } = await toConfirmation();

    const done = await run(confirm, { expired: true });

    expect(discord.sent()).toHaveLength(2);
    expect(done.direct.at(-1).embeds[0].title).toBe("CWL 2030-04 · published");
  });

  it("refuses to publish for someone without the permission", async () => {
    const { confirm } = await toConfirmation();

    const refused = await run(confirm, { admin: false });

    expect(refused.sent.at(-1).content).toContain("permission");
    expect(await database.roster.count()).toBe(1);
    expect(discord.sent()).toHaveLength(0);
  });
});
