import { ComponentType, ContainerBuilder, MessageFlags } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  links: vi.fn(),
  current: vi.fn(),
  todo: vi.fn(),
  weight: vi.fn(),
  stats: vi.fn(),
  history: vi.fn(),
  live: vi.fn(),
  lastSeen: vi.fn(),
}));

vi.mock("../src/services/AccountProfileDataService", () => ({
  listOwnedAccounts: state.links,
  loadLivePlayer: state.live,
  loadProfileTodo: state.todo,
  loadProfileWeight: state.weight,
  loadProfileStats: state.stats,
  loadProfileHistory: state.history,
  loadLastObservedActivity: state.lastSeen,
}));
vi.mock("../src/services/PlayerCurrentService", () => ({ playerCurrentService: { listPlayerCurrentByTags: state.current } }));
vi.mock("../src/helper/competitiveLeagueBadge", () => ({
  resolveCompetitiveLeagueBadgeMap: vi.fn().mockResolvedValue(new Map()),
  formatCompetitiveLeagueBadge: (name: string) => name,
}));
vi.mock("../src/helper/townHallEmoji", () => ({ resolveTownHallEmojiMap: vi.fn().mockResolvedValue(new Map()) }));

import {
  Account,
  accountsListKeepAlive,
  handleAccountProfileInteraction,
  openAccountProfileFromAccounts,
} from "../src/commands/Account";
import { LIVE_READS_PER_MINUTE, liveReadAdmission } from "../src/services/LiveReadAdmission";
import { runWithTelemetryContext } from "../src/services/telemetry/context";
import { buildProfileCustomId, type ProfileContext } from "../src/services/AccountProfileViewService";

const HOME = "900000000000000001";
const VIEWER = "111111111111111111";
const OWN = "#PYLQ0289";
const OTHER = "#QGRJ2222";
const saved = { ...process.env };

const homeMember = vi.fn();
const client = { guilds: { cache: new Map([[HOME, { members: { fetch: homeMember } }]]) } } as never;
const coc = {} as never;

const currentRow = (overrides: object = {}) => ({
  playerName: "Mira", townHall: 18, currentClanName: "Dusk Vanguard", currentClanTag: "#2QPLY8GV", leagueName: "Legend League",
  trophies: 5800, warStars: 900, expLevel: 250, achievementsJson: [], lastSource: "accounts-refresh", lastFetchedAt: new Date(),
  lastSeenAt: new Date(), ...overrides,
});

function command(options: { tag?: string; visibility?: string; guildId?: string | null; owners?: Record<string, string> } = {}) {
  return {
    user: { id: VIEWER },
    guildId: options.guildId ?? null,
    authorizingIntegrationOwners: options.owners,
    options: { getString: (name: string) => (name === "tag" ? options.tag ?? null : options.visibility ?? null) },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
  };
}

function control(customId: string, values?: string[], userId = VIEWER) {
  return {
    customId, values, user: { id: userId }, guildId: null,
    reply: vi.fn().mockResolvedValue(undefined),
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    deleteReply: vi.fn().mockResolvedValue(undefined),
  };
}

const context: ProfileContext = { requesterId: VIEWER, tag: OWN, mode: "o", origin: null };
const shown = (target: { editReply: ReturnType<typeof vi.fn> }, call = -1) =>
  JSON.stringify(target.editReply.mock.calls.at(call)?.[0]);

describe("/account", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accountsListKeepAlive.clear();
    process.env.DUSK_ACCOUNT_PROFILE_ENABLED = "true";
    process.env.GUILD_ID = HOME;
    homeMember.mockResolvedValue({ id: VIEWER });
    state.links.mockResolvedValue([{ tag: OWN, name: "Mira" }, { tag: "#PYLQ0290", name: "Alt" }]);
    state.current.mockImplementation(async (tags: string[]) => new Map(tags.map((tag) => [tag, currentRow()])));
    state.todo.mockResolvedValue(null);
    state.history.mockResolvedValue([]);
    state.lastSeen.mockResolvedValue(null);
    state.weight.mockResolvedValue({ weight: { kind: "none" }, village: null });
    state.stats.mockResolvedValue({
      seasonStart: new Date(), cwl: { triples: 0, hits: 0 }, clanWars: { triples: 0, hits: 0 }, fwa: null, capital: null, records: true,
    });
    state.live.mockResolvedValue({ reportedDonations: 5, donationsReceived: 6, troops: [], spells: [] });
  });
  afterEach(() => { process.env = { ...saved }; });

  it("fails closed while the feature is off, for the command and its controls", async () => {
    delete process.env.DUSK_ACCOUNT_PROFILE_ENABLED;
    const target = command();
    await Account.run(client, target as never, coc);
    const press = control(buildProfileCustomId("page", context), ["stats"]);
    await handleAccountProfileInteraction(client, press as never, coc);
    for (const interaction of [target, press]) {
      expect(interaction.reply).toHaveBeenCalledWith({ content: "Player profiles are not enabled yet.", flags: MessageFlags.Ephemeral });
    }
    expect(state.links).not.toHaveBeenCalled();
    expect(state.current).not.toHaveBeenCalled();
  });

  it("opens the first linked account privately from a DM, with an account list, then checks what is left", async () => {
    const target = command();
    await Account.run(client, target as never, coc);
    expect(target.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(target.editReply).toHaveBeenCalledTimes(2);
    expect(shown(target)).toContain(OWN);
    expect(shown(target)).toContain("Switch account");
    expect(shown(target)).not.toContain("Back to Accounts");
    expect(state.live).not.toHaveBeenCalled();
    // A home-server member keeps the home server's records in a DM.
    expect(state.todo).toHaveBeenCalledWith(expect.objectContaining({ recordGuildIds: [HOME], todoGuildId: HOME }));
  });

  it("hides server records from a viewer who is not in the Dusk server", async () => {
    homeMember.mockRejectedValue(new Error("Unknown Member"));
    await handleAccountProfileInteraction(client, control(buildProfileCustomId("page", context), ["history"]) as never, coc);
    expect(state.history).toHaveBeenCalledWith({ tag: OWN, recordGuildIds: [] });
  });

  it("shows stored data first and then refreshes it in the same message when old", async () => {
    state.current.mockResolvedValue(new Map([[OWN, currentRow({ lastFetchedAt: new Date("2026-01-01T00:00:00Z") })]]));
    state.live.mockResolvedValue({ trophies: 6001, townHallLevel: 19 });
    const target = command({ tag: OWN });
    await Account.run(client, target as never, coc);
    expect(target.editReply).toHaveBeenCalledTimes(2);
    expect(shown(target, 0)).toContain("5,800");
    expect(shown(target, 1)).toContain("6,001");
  });

  it("sends someone with no linked accounts to the website, which works without a server", async () => {
    state.links.mockResolvedValue([]);
    const target = command();
    await Account.run(client, target as never, coc);
    expect(target.editReply).toHaveBeenCalledWith(expect.stringContaining("https://duskhq.xyz/account"));
    expect(shown(target)).not.toContain("/link`");
  });

  it("says it is checking, then shows what the game says is left", async () => {
    const hits = (used: number) => ({ status: {
      checked: true, stale: false, raids: null, cwl: null, games: null,
      war: { preparation: false, used, max: 2 },
    } });
    state.todo.mockImplementation(async (input: { cocService?: unknown }) => hits(input.cocService ? 1 : 0));
    const target = command({ tag: OWN });
    await Account.run(client, target as never, coc);
    expect(shown(target, 0)).toContain("**Left to do** checking now");
    expect(shown(target, -1)).toContain("**Left to do** 1 war hit");
    expect(state.live).not.toHaveBeenCalled();
  });

  it("falls back to the stored answer when the live check fails", async () => {
    state.todo.mockImplementation(async (input: { cocService?: unknown }) => {
      if (input.cocService) throw new Error("game down");
      return { status: { checked: true, stale: true, raids: null, cwl: null, games: null, war: { preparation: false, used: 0, max: 2 } } };
    });
    const target = command({ tag: OWN });
    await Account.run(client, target as never, coc);
    expect(shown(target, -1)).toContain("2 war hits (may be out of date)");
  });

  it("does not draw Overview over a page opened while it was still checking", async () => {
    let answer!: (value: null) => void;
    state.todo.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const message = { id: "900000000000000123" };
    const target = command({ tag: OWN });
    target.editReply.mockResolvedValue(message);
    const running = Account.run(client, target as never, coc);
    await vi.waitFor(() => expect(state.todo).toHaveBeenCalled());
    await handleAccountProfileInteraction(client, { ...control(buildProfileCustomId("page", context), ["history"]), message } as never, coc);
    answer(null);
    await running;
    expect(target.editReply).toHaveBeenCalledTimes(1);
  });

  it("reads nothing private for someone else's tag, whatever page is asked for", async () => {
    const target = command({ tag: OTHER });
    await Account.run(client, target as never, coc);
    expect(shown(target)).toContain("only show to the account's owner");
    for (const page of ["todo", "history", "stats", "progression"]) {
      await handleAccountProfileInteraction(client, control(buildProfileCustomId("page", { ...context, tag: OTHER, mode: "x" }), [page]) as never, coc);
    }
    await handleAccountProfileInteraction(client, control(buildProfileCustomId("tab", { ...context, tag: OTHER, mode: "x" }, "buildings")) as never, coc);
    await handleAccountProfileInteraction(client, control(buildProfileCustomId("tab", { ...context, tag: OTHER, mode: "x" }, "other")) as never, coc);
    for (const loader of [state.todo, state.history, state.stats, state.weight]) expect(loader).not.toHaveBeenCalled();
  });

  it("posts publicly only for a given tag and reads no links", async () => {
    const without = command({ visibility: "public" });
    await Account.run(client, without as never, coc);
    expect(without.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    const target = command({ tag: OWN, visibility: "public" });
    await Account.run(client, target as never, coc);
    expect(target.deferReply).toHaveBeenCalledWith({ flags: undefined });
    expect(state.links).not.toHaveBeenCalled();
    expect(state.todo).not.toHaveBeenCalled();
    expect(shown(target)).not.toContain("Left to do");
  });

  it("refuses another user's press and a malformed control", async () => {
    const stranger = control(buildProfileCustomId("page", context), ["stats"], "999999999999999999");
    const broken = control("acct:page:nonsense");
    await handleAccountProfileInteraction(client, stranger as never, coc);
    await handleAccountProfileInteraction(client, broken as never, coc);
    for (const press of [stranger, broken]) {
      expect(press.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
      expect(press.deferUpdate).not.toHaveBeenCalled();
    }
    expect(state.links).not.toHaveBeenCalled();
    expect(state.stats).not.toHaveBeenCalled();
  });

  it("closes the profile once the account is unlinked, including when switched to a tag not held", async () => {
    state.links.mockResolvedValue([]);
    const press = control(buildProfileCustomId("page", { ...context, origin: "222" }), ["todo"]);
    await handleAccountProfileInteraction(client, press as never, coc);
    expect(shown(press)).toContain("no longer linked to you");
    expect(shown(press)).toContain("Back to Accounts");
    state.links.mockResolvedValue([{ tag: OWN, name: "Mira" }]);
    const forged = control(buildProfileCustomId("switch", context), [OTHER]);
    await handleAccountProfileInteraction(client, forged as never, coc);
    expect(shown(forged)).toContain("no longer linked to you");
    expect(state.todo).not.toHaveBeenCalled();
  });

  it("goes Back by closing the panel over the untouched list and keeping the list alive", async () => {
    const keepAlive = vi.fn();
    accountsListKeepAlive.set("222", keepAlive);
    const press = control(buildProfileCustomId("back", { ...context, origin: "222" }));
    await handleAccountProfileInteraction(client, press as never, coc);
    expect(press.deferUpdate).toHaveBeenCalled();
    expect(press.deleteReply).toHaveBeenCalled();
    expect(press.editReply).not.toHaveBeenCalled();
    expect(keepAlive).toHaveBeenCalled();
    expect(state.current).not.toHaveBeenCalled();
  });

  it("loads only the opened page", async () => {
    await handleAccountProfileInteraction(client, control(buildProfileCustomId("page", context), ["progression"]) as never, coc);
    expect(state.weight).toHaveBeenCalledTimes(1);
    for (const loader of [state.todo, state.history, state.stats, state.live]) expect(loader).not.toHaveBeenCalled();
    await handleAccountProfileInteraction(client, control(buildProfileCustomId("tab", context, "troops")) as never, coc);
    expect(state.live).toHaveBeenCalledTimes(1);
    expect(state.weight).toHaveBeenCalledTimes(1);
  });

  it("renders the Heroes & equipment tab through /account as a Components V2 payload", async () => {
    state.live.mockResolvedValue({
      troops: [{ name: "L.A.S.S.I", level: 15, maxLevel: 15, village: "home" }],
      spells: [],
      heroes: [
        { name: "Barbarian King", level: 112, maxLevel: 115, village: "home", equipment: [{ name: "Giant Gauntlet", level: 27, maxLevel: 27 }] },
        { name: "Archer Queen", level: 95, maxLevel: 95, village: "home", equipment: [{ name: "Frozen Arrow", level: 27, maxLevel: 27 }] },
      ],
      heroEquipment: [
        { name: "Giant Gauntlet", level: 27, maxLevel: 27, village: "home" },
        { name: "Rage Vial", level: 9, maxLevel: 18, village: "home" },
        { name: "Frozen Arrow", level: 27, maxLevel: 27, village: "home" },
        { name: "Archer Puppet", level: 18, maxLevel: 18, village: "home" },
      ],
    });
    const press = control(buildProfileCustomId("tab", context, "heroes"));
    await handleAccountProfileInteraction(client, press as never, coc);

    const reply = press.editReply.mock.calls[0][0] as { flags: number; components: ContainerBuilder[] };
    expect(reply.flags).toBe(MessageFlags.IsComponentsV2);
    const payload = reply.components[0].toJSON() as unknown as {
      type: number;
      components: Array<{ type: number; content?: string }>;
    };
    expect(payload.type).toBe(ComponentType.Container);
    const sections = payload.components.filter((component) => component.type === ComponentType.TextDisplay).map((component) => component.content ?? "");
    expect(sections).toContain("**Barbarian King** `112/115`\n**Archer Queen** `95`");
    expect(sections).toContain("**Equipment**\n**Barbarian King**\nGiant Gauntlet `27` · Rage Vial `9/18`\n**Archer Queen**\nFrozen Arrow `27` · Archer Puppet `18`");
    expect(sections).toContain("**Pets**\nL\\.A\\.S\\.S\\.I `15`");
    expect(sections.join("\n").match(/Giant Gauntlet/g)).toHaveLength(1);
    expect(sections.join("\n").match(/Frozen Arrow/g)).toHaveLength(1);
  });

  describe("when Dusk holds game checks back", () => {
    const getPlayerRaw = vi.fn();
    const game = { getPlayerRaw } as never;
    beforeEach(async () => {
      const actual = await vi.importActual<typeof import("../src/services/AccountProfileDataService")>("../src/services/AccountProfileDataService");
      actual.resetAccountProfileCacheForTest();
      state.live.mockImplementation(actual.loadLivePlayer);
      getPlayerRaw.mockResolvedValue({ name: "Mira", troops: [], spells: [] });
      for (let n = 0; n < LIVE_READS_PER_MINUTE; n += 1) liveReadAdmission.admit(`other-${n}`, "player")!();
    });
    afterEach(() => liveReadAdmission.resetForTest());

    it.each([["own", OWN], ["someone else's", OTHER]])("says Dusk is busy for %s never-stored account and asks the game nothing", async (_, tag) => {
      state.current.mockResolvedValue(new Map());
      const target = command({ tag });
      await Account.run(client, target as never, game);
      expect(shown(target)).toContain("Dusk is busy");
      expect(shown(target)).not.toContain("did not load");
      expect(getPlayerRaw).not.toHaveBeenCalled();
      // The same account opens normally once the limit clears.
      liveReadAdmission.resetForTest();
      const retry = command({ tag });
      await Account.run(client, retry as never, game);
      expect(shown(retry)).toContain("Mira");
      expect(getPlayerRaw).toHaveBeenCalledTimes(1);
    });

    it("keeps stored data on Overview, and does not blame the game on Stats and Heroes", async () => {
      state.current.mockResolvedValue(new Map([[OWN, currentRow({ lastFetchedAt: new Date(0), lastSeenAt: new Date(0) })]]));
      const overview = command();
      await Account.run(client, overview as never, game);
      expect(shown(overview)).toContain("Dusk Vanguard");
      for (const press of [control(buildProfileCustomId("page", context), ["stats"]), control(buildProfileCustomId("tab", context, "heroes"))]) {
        await handleAccountProfileInteraction(client, press as never, game);
        expect(shown(press)).toContain("Dusk is checking a lot of accounts right now");
        expect(shown(press)).not.toContain("Clash of Clans did not answer");
      }
      expect(getPlayerRaw).not.toHaveBeenCalled();
    });
  });

  it("keeps the navigation when a page fails to load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.history.mockRejectedValue(new Error("database down"));
    const press = control(buildProfileCustomId("page", context), ["history"]);
    await handleAccountProfileInteraction(client, press as never, coc);
    expect(shown(press)).toContain("This page did not load");
    expect(shown(press)).toContain(buildProfileCustomId("page", context));
  });

  it("opens from /accounts as a separate private panel, only for a held tag", async () => {
    const select = control("accounts:222:profile", [OWN]);
    await openAccountProfileFromAccounts({ client, interaction: select as never, cocService: coc, origin: "222" });
    expect(select.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(shown(select)).toContain("Back to Accounts");
    const foreign = control("accounts:222:profile", [OTHER]);
    await openAccountProfileFromAccounts({ client, interaction: foreign as never, cocService: coc, origin: "222" });
    expect(foreign.editReply).toHaveBeenCalledWith("That linked account is no longer available to you.");
  });

  const marked = async (run: () => Promise<unknown>) => {
    const context = { runId: "r", guildId: "global", userId: VIEWER, commandName: "account", subcommand: "", interactionId: "1" };
    await runWithTelemetryContext(context, run);
    return Boolean((context as { answeredWithError?: boolean }).answeredWithError);
  };

  it("marks a page that broke and an own account that did not load, not a normal answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const target = () => command();
    expect(await marked(() => Account.run(client, target() as never, coc))).toBe(false);

    state.lastSeen.mockResolvedValue(undefined);
    state.current.mockResolvedValue(new Map());
    state.live.mockResolvedValue(null);
    expect(await marked(() => Account.run(client, target() as never, coc))).toBe(true);
    // A typed tag nobody has: the same page, but it may only be a typo.
    expect(await marked(() => Account.run(client, command({ tag: OTHER }) as never, coc))).toBe(false);

    state.current.mockRejectedValueOnce(new Error("broken"));
    await expect(Account.run(client, target() as never, coc)).rejects.toThrow("broken");
    state.current.mockResolvedValue(new Map([[OWN, currentRow()]]));
    const broken = target();
    broken.editReply.mockRejectedValueOnce(new Error("broken"));
    expect(await marked(() => Account.run(client, broken as never, coc))).toBe(true);
  });
});
