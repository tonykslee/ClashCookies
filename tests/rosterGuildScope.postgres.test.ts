import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Collection } from "discord.js";
import { prisma } from "../src/prisma";
import {
  handleRosterPingActionButtonInteraction,
  handleRosterPostSettingsButtonInteraction,
  handleRosterPostSettingsMenuInteraction,
  handleRosterPostSettingsUserSelectInteraction,
  Roster,
} from "../src/commands/Roster";
import registerInteractionCreate from "../src/listeners/interactionCreate";
import { GuildClanService } from "../src/services/GuildClanService";
import { guildSetupService } from "../src/services/GuildSetupService";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { rosterExportService } from "../src/services/RosterExportService";
import { isForeignRosterInteraction, rosterHoldersFor, rosterRoleRefusal } from "../src/services/RosterGuildScope";
import { rosterService } from "../src/services/RosterService";

/**
 * Real PostgreSQL proof that `/roster` in another server reaches only that server's rosters and only the
 * account holders it can see. Skipped unless ROSTER_SCOPE_PG_TEST_URL names a disposable loopback database
 * with the Prisma schema (see scripts/verify-postgres-suites.sh).
 */
const databaseUrl = process.env.ROSTER_SCOPE_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const HOME = "100000000000000001";
const A = "300000000000000003";
const B = "400000000000000004";
const MANAGER = "810000000000000001";
const MEMBER = "810000000000000002";
/** Linked to accounts, but not in server A. */
const STRANGER = "810000000000000003";
const CLAN = "#2QPLY8GV";
const MEMBER_TAG = "#PYLQ0289";
const STRANGER_TAG = "#QGRJ2289";

/** A server with the manager and one member in it. */
const guild = (id: string, members = [MANAGER, MEMBER]) => ({
  id,
  ownerId: MANAGER,
  members: {
    cache: new Map(),
    fetch: vi.fn(async (input: { user: string[] }) =>
      new Collection(input.user.filter((user) => members.includes(user)).map((user) => [user, { id: user }]))),
  },
});
const actor = (guildId: string) => ({
  guildId,
  guild: guild(guildId),
  user: { id: MANAGER },
  client: { users: { cache: new Map() }, application: null, emojis: { cache: new Map() } },
  memberPermissions: { has: () => true },
  member: { roles: [] },
  inGuild: () => true,
  channel: null,
});

const coc = {
  getClan: vi.fn(async () => ({
    name: "Emberfall",
    members: [{ tag: MEMBER_TAG, name: "Mem" }, { tag: STRANGER_TAG, name: "Stran" }],
  })),
} as never;

function command(guildId: string, sub: string, input: { strings?: Record<string, string>; user?: string } = {}) {
  return {
    ...actor(guildId),
    commandName: "roster",
    options: {
      getSubcommand: () => sub,
      getSubcommandGroup: () => null,
      getString: (name: string) => input.strings?.[name] ?? null,
      getBoolean: () => null,
      getInteger: () => null,
      getRole: () => null,
      getUser: () => (input.user ? { id: input.user, username: "someone" } : null),
    },
    deferReply: vi.fn(),
    editReply: vi.fn(),
  };
}
async function run(guildId: string, sub: string, input?: Parameters<typeof command>[2]) {
  const interaction = command(guildId, sub, input);
  await Roster.run({} as never, interaction as never, coc);
  return JSON.stringify(interaction.editReply.mock.calls.at(-1)?.[0]);
}

async function complete(guildId: string, focused: string, strings: Record<string, string>, user?: string) {
  const respond = vi.fn();
  await Roster.autocomplete!({
    ...actor(guildId),
    options: {
      getFocused: () => ({ name: focused, value: "" }),
      getSubcommand: () => "manage",
      getString: (name: string) => strings[name] ?? null,
      data: user ? [{ name: "user", value: user }] : [],
    },
    respond,
  } as never);
  return respond.mock.calls[0][0] as Array<{ value: string }>;
}

const makeRoster = async (guildId: string, title: string) =>
  (await rosterService.createRoster({
    guildId,
    rosterType: "CWL",
    rosterCategory: "signup",
    name: title,
    clanTag: CLAN,
    startsAt: new Date(),
    timezone: "UTC",
    lifecycleState: "OPEN",
    createdByDiscordUserId: MANAGER,
  })).id;

describe.skipIf(!databaseUrl)("rosters in another server", () => {
  let ours: string;
  let theirs: string;

  beforeAll(async () => {
    const [row] = await prisma.$queryRaw<Array<{ comment: string | null }>>`
      SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = current_database()`;
    if (row?.comment !== "clashcookies:disposable-test-database") throw new Error("Refusing a non-disposable database");
  });
  beforeEach(async () => {
    vi.stubEnv("GUILD_ID", HOME);
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
    await prisma.rosterSignup.deleteMany();
    await prisma.rosterGroup.deleteMany();
    await prisma.roster.deleteMany();
    await prisma.playerLink.deleteMany();
    await prisma.guildClan.deleteMany();
    await prisma.guildSetup.deleteMany();
    guildSetupService.forget();
    for (const guildId of [A, B]) {
      await new GuildClanService().add({ guildId, clanTag: CLAN, type: "COMPETITIVE" });
      await guildSetupService.turnOn(guildId);
    }
    await prisma.playerLink.createMany({
      data: [
        { playerTag: MEMBER_TAG, discordUserId: MEMBER, discordUsername: "member-name" },
        { playerTag: STRANGER_TAG, discordUserId: STRANGER, discordUsername: "stranger-name" },
      ],
    });
    ours = await makeRoster(A, "Ours");
    theirs = await makeRoster(B, "Theirs");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.$disconnect();
  });

  const signups = (rosterId: string) => prisma.rosterSignup.findMany({ where: { rosterId } });
  const add = (guildId: string, rosterId: string, playerTags: string[]) =>
    rosterService.addRosterSignupsForManager({
      rosterId,
      groupKey: "confirmed",
      playerTags,
      updatedByDiscordUserId: MANAGER,
      bypassEligibility: true,
      holders: rosterHoldersFor(actor(guildId) as never),
    });

  it("refuses every button and menu that names another server's roster, directly or through a panel", async () => {
    const press = (guildId: string, customId: string, values?: string[]) =>
      isForeignRosterInteraction({ guildId, customId, values });
    const direct = [
      "roster-signup:", "roster-remove:", "roster-post-action:refresh:", "roster-post-action:optout:",
      "roster-post-action:settings:", "roster-post-action:signup:", "roster-post-settings:", "roster-report-ping:",
      "roster-post-customize:columns:", "roster-post-clear:confirm:",
    ];
    for (const prefix of direct) {
      expect([prefix, await press(B, `${prefix}${ours}`)]).toEqual([prefix, true]);
      expect([prefix, await press(A, `${prefix}${ours}`)]).toEqual([prefix, false]);
    }
    expect(await press(A, "roster-post-change-roster:target:unknown-session", [theirs])).toBe(true);

    const opened = await rosterService.createRosterManagerUserSelectionPanel({ rosterId: ours, discordUserId: MANAGER, mode: "add_user" });
    if (opened.outcome !== "ready") throw new Error(opened.outcome);
    const menuId = (opened.panel.components[0].toJSON() as { components: Array<{ custom_id: string }> }).components[0].custom_id;
    expect(await press(B, menuId)).toBe(true);
    expect(await press(A, menuId)).toBe(false);
    expect(await press(HOME, `roster-post-action:refresh:${ours}`)).toBe(false);
  });

  it("stops a pressed button at the dispatcher", async () => {
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    let handle: (interaction: unknown) => Promise<void> = async () => undefined;
    registerInteractionCreate({ on: (_event: string, listener: never) => { handle = listener; } } as never, {} as never);
    const interaction = { ...actor(B), customId: `roster-post-action:refresh:${ours}`, reply: vi.fn(async () => {}), deferUpdate: vi.fn() };
    await handle(interaction);
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "That roster is no longer available." }));
    expect(interaction.deferUpdate).not.toHaveBeenCalled();
  });

  it("completes nothing from another server's roster", async () => {
    await add(A, ours, [MEMBER_TAG]);
    for (const [focused, strings] of [
      ["group", { roster: ours }],
      ["target_group", { action: "change_roster", target_roster: ours }],
      ["players", { roster: ours, action: "remove" }],
      ["players", { roster: theirs, action: "change_roster", target_roster: ours }],
    ] as const) {
      expect([focused, await complete(B, focused, strings)]).toEqual([focused, []]);
    }
    expect((await complete(A, "group", { roster: ours })).length).toBeGreaterThan(0);
    expect((await complete(A, "players", { roster: ours, action: "remove" })).map((c) => c.value)).toEqual([MEMBER_TAG]);
  });

  it("looks up accounts only for members of this server", async () => {
    expect((await complete(A, "players", { roster: ours, action: "add" }, MEMBER)).map((c) => c.value)).toEqual([MEMBER_TAG]);
    expect(await complete(A, "players", { roster: ours, action: "add" }, STRANGER)).toEqual([]);
    expect(await run(A, "list", { user: STRANGER })).toContain("No linked accounts found");
    const strings = { roster: ours, action: "add" };
    expect(await run(A, "manage", { strings, user: STRANGER })).not.toContain(STRANGER_TAG);
    expect(await run(A, "manage", { strings, user: MEMBER })).toContain(MEMBER_TAG);

    const select = { ...actor(A), customId: "roster-post-users:user:any", values: [STRANGER], reply: vi.fn(), update: vi.fn() };
    await handleRosterPostSettingsUserSelectInteraction(select as never);
    expect(select.update).not.toHaveBeenCalled();
  });

  it("adds a typed tag only when its holder is in this server, without saying who holds it", async () => {
    const result = await add(A, ours, [MEMBER_TAG, STRANGER_TAG]);
    expect(result.createdTags).toEqual([MEMBER_TAG]);
    expect(result.missingLinkedTags).toEqual([STRANGER_TAG]);
    expect((await signups(ours)).map((signup) => signup.discordUserId)).toEqual([MEMBER]);

    expect(await run(A, "manage", { strings: { roster: ours, action: "add", group: "confirmed", players: STRANGER_TAG } }))
      .not.toContain(STRANGER);
    expect(await signups(ours)).toHaveLength(1);
  });

  it("names only this server's members in reports and pings", async () => {
    const holders = rosterHoldersFor(actor(A) as never);
    const report = await rosterService.buildRosterManagerReadinessText({ rosterId: ours, cocService: coc, holders });
    expect(report).toContain(STRANGER_TAG);
    expect(report).toContain(MEMBER);
    expect(report).not.toContain(STRANGER);

    const panel = await rosterService.createRosterPingSelectionPanel({
      rosterId: ours, discordUserId: MANAGER, pingOption: "unregistered", cocService: coc, holders,
    });
    if (panel.outcome !== "ready") throw new Error(panel.outcome);
    const preview = JSON.stringify(panel.panel.embed.toJSON());
    expect(preview).toContain(MEMBER);
    expect(preview).not.toContain(STRANGER);
  });

  it("does not show a later holder of a signed-up tag", async () => {
    await add(A, ours, [MEMBER_TAG]);
    await prisma.playerLink.update({ where: { playerTag: MEMBER_TAG }, data: { discordUserId: STRANGER, discordUsername: "new-holder" } });
    const view = await rosterService.getRosterView(ours);
    expect(view?.signups.map((signup) => [signup.discordUserId, signup.discordUsername])).toEqual([[MEMBER, null]]);
  });

  it("completes another member's tags only for someone who may manage rosters", async () => {
    const ordinary = async (user: string) => {
      const respond = vi.fn();
      await Roster.autocomplete!({
        ...actor(A),
        user: { id: MEMBER },
        memberPermissions: { has: () => false },
        options: {
          getFocused: () => ({ name: "players", value: "" }),
          getSubcommand: () => "manage",
          getString: (name: string) => ({ roster: ours, action: "add" })[name] ?? null,
          data: [{ name: "user", value: user }],
        },
        respond,
      } as never);
      return (respond.mock.calls[0][0] as Array<{ value: string }>).map((choice) => choice.value);
    };
    await prisma.playerLink.create({ data: { playerTag: "#2Q2Q2Q2Q", discordUserId: MANAGER } });
    expect(await ordinary(MANAGER)).toEqual([]);
    expect(await ordinary(MEMBER)).toEqual([MEMBER_TAG]);
  });

  it("does not let a signup in another server block a roster change", async () => {
    await add(A, ours, [MEMBER_TAG]);
    await prisma.rosterSignup.create({
      data: {
        rosterId: theirs,
        groupId: (await prisma.rosterGroup.findFirstOrThrow({ where: { rosterId: theirs } })).id,
        playerTag: MEMBER_TAG,
        discordUserId: MEMBER,
      },
    });
    const target = await makeRoster(A, "Ours too");
    const opened = await rosterService.createRosterPostChangeRosterPanel({ rosterId: ours, discordUserId: MANAGER });
    if (opened.outcome !== "ready") throw new Error(opened.outcome);
    const sessionId = (opened.panel.components[0].toJSON() as { components: Array<{ custom_id: string }> })
      .components[0].custom_id.split(":").at(-1)!;
    const updated = await rosterService.updateRosterPostChangeRosterPanel({
      sessionId,
      discordUserId: MANAGER,
      selectedTargetRosterId: target,
    });
    if (updated.outcome !== "updated") throw new Error(updated.outcome);
    const menus = updated.panel.components.map((row) => JSON.stringify(row.toJSON())).join();
    expect(menus).toContain(`"value":"${MEMBER_TAG}"`);
  });

  it("does not let a signup in another server block one in the configured server", async () => {
    const signUp = (rosterId: string) =>
      rosterService.signupLinkedAccounts({
        rosterId,
        groupKey: "confirmed",
        discordUserId: MEMBER,
        playerTags: [MEMBER_TAG],
      });
    const fwaStyle = async (guildId: string, title: string) => {
      const id = await makeRoster(guildId, title);
      await prisma.roster.update({ where: { id }, data: { rosterType: "FWA", allowMultiSignup: false } });
      return id;
    };
    expect((await signUp(await fwaStyle(B, "Elsewhere"))).outcome).toBe("created");
    expect((await signUp(await fwaStyle(HOME, "Home"))).outcome).toBe("created");
    // Within one server the conflict still applies.
    expect((await signUp(await fwaStyle(HOME, "Home too"))).outcome).not.toBe("created");
  });

  it("offers the Google Sheet export only in the configured and pilot servers", async () => {
    const PILOT = "500000000000000005";
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", PILOT);
    const create = vi.spyOn(rosterExportService, "createRosterExport").mockResolvedValue({
      spreadsheetId: "sheet", spreadsheetUrl: "https://example.invalid/sheet", tabName: "Roster Export", rowCount: 0,
    });
    const outcomes: unknown[] = [];
    for (const guildId of [A, HOME, PILOT]) {
      const rosterId = guildId === A ? ours : await makeRoster(guildId, `Export ${guildId}`);
      const panel = { ...actor(guildId), customId: `roster-post-action:settings:${rosterId}`, reply: vi.fn(async () => {}) };
      await handleRosterPostSettingsButtonInteraction(panel as never);
      const press = {
        ...actor(guildId), customId: `roster-post-settings:${rosterId}`, values: ["export"],
        reply: vi.fn(async () => {}), deferReply: vi.fn(async () => {}), editReply: vi.fn(async () => {}),
      };
      create.mockClear();
      await handleRosterPostSettingsMenuInteraction(press as never, coc);
      outcomes.push([
        guildId,
        JSON.stringify((panel.reply.mock.calls as unknown[][])[0]).includes('"value":"export"'),
        create.mock.calls.length,
        JSON.stringify(press.reply.mock.calls).includes("isn't available in this server"),
      ]);
    }
    expect(outcomes).toEqual([[A, false, 0, true], [HOME, true, 1, false], [PILOT, true, 1, false]]);
    create.mockRestore();
  });

  it("lets a typed ping message reach users only", async () => {
    await add(A, ours, [MEMBER_TAG]);
    const panel = await rosterService.createRosterPingSelectionPanel({
      rosterId: ours, discordUserId: MANAGER, message: "@everyone", holders: rosterHoldersFor(actor(A) as never),
    });
    if (panel.outcome !== "ready") throw new Error(panel.outcome);
    const confirm = (panel.panel.components[0].toJSON() as { components: Array<{ custom_id: string }> }).components[0].custom_id;
    const send = vi.fn();
    await handleRosterPingActionButtonInteraction({
      ...actor(A), customId: confirm, channel: { isTextBased: () => true, send },
      deferUpdate: vi.fn(async () => {}), editReply: vi.fn(), followUp: vi.fn(),
    } as never);
    expect(send.mock.calls[0][0].allowedMentions).toEqual({ parse: ["users"] });
  });

  it("attaches only a Discord role below the administrator's own", async () => {
    const role = (position: number) => ({ comparePositionTo: (other: { position: number }) => position - other.position });
    const admin = {
      guildId: A,
      user: { id: MEMBER },
      guild: {
        ownerId: MANAGER,
        roles: { fetch: async (id: string) => (id === "none" ? null : role(id === "low" ? 1 : 9)) },
        members: { fetch: async () => ({ roles: { highest: { position: 5 } } }) },
      },
    } as never;
    expect(await rosterRoleRefusal(admin, "low")).toBeNull();
    expect(await rosterRoleRefusal(admin, "high")).toContain("below your highest role");
    expect(await rosterRoleRefusal(admin, "none")).toContain("this server");
  });

  it("refuses the command until the server is turned on", async () => {
    await prisma.guildSetup.deleteMany();
    guildSetupService.forget();
    expect(await run(A, "list")).toContain("not turned on");
  });
});
