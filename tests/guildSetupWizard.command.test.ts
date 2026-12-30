/**
 * Seams: the `/dusk setup` handler and the `guild-setup:` / `dusk-intro:` component and form handlers, driven by
 * fake interactions. Saved state lives in an in-memory stand-in for the two services that own it.
 */
import { ComponentType, PermissionFlagsBits } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dusk } from "../src/commands/Dusk";
import { handleGuildSetupInteraction, registerGuildSetupHooks } from "../src/commands/GuildSetup";
import { handleGuildIntroInteraction } from "../src/commands/GuildSetupIntro";
import * as registration from "../src/services/AdditionalGuildCommandRegistration";
import { blacklistClanService } from "../src/services/BlacklistClanService";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import * as duskits from "../src/services/DuskitsAvailability";
import { guildClanService, type GuildClanType } from "../src/services/GuildClanService";
import { forgetBlacklistRead } from "../src/services/GuildClanHold";
import { initialDocument } from "../src/services/platformPolicy/policyDocument";
import { usePlatformPolicy } from "../src/services/platformPolicy/activePolicy";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { GUILD_FEATURES, guildSetupService, type GuildSetupState } from "../src/services/GuildSetupService";
import * as playerLinks from "../src/services/PlayerLinkService";

const PRIMARY = "100000000000000001";
const GUILD = "200000000000000002";
const ADMIN = "400000000000000004";
const CHANNEL = "500000000000000005";
const ROLE = "600000000000000006";

let saved: GuildSetupState;
let turnOnResult: "on" | "waitlisted";
let sent: any[];
let channelAllows: boolean;
let nextId = 0;
const resync = vi.fn(async () => undefined);
const turnedOn = vi.fn(async () => undefined);
const economyPanel = vi.fn(async () => undefined);

const clanData: Record<string, any> = {
  "#2QPLY8GV": { name: "Emberfall", declaredMemberCount: 43, clanLevel: 17, warLeague: { name: "Crystal League I" }, isWarLogPublic: true, badgeUrls: { medium: "https://example.test/ember.png" } },
  "#8CYR0UQ2V": { name: "Frost*bite* @everyone", declaredMemberCount: 38, clanLevel: 15, isWarLogPublic: false },
};
const coc = {
  getClan: vi.fn(async (tag: string) => {
    if (tag === "#PPPP") throw Object.assign(new Error("maintenance"), { status: 503 });
    if (!clanData[tag]) throw Object.assign(new Error("not found"), { status: 404 });
    return clanData[tag];
  }),
  getCurrentWar: vi.fn(async () => ({
    state: "inWar", teamSize: 15, attacksPerMember: 2,
    clan: { members: [{ attacks: [{}, {}] }, { attacks: [{}] }] },
    endTime: new Date(Date.now() + 7 * 3_600_000).toISOString().replace(/[-:]/g, ""),
  })),
} as any;

const guild: any = {
  id: GUILD,
  name: "Emberfall",
  members: { me: { permissions: { has: () => true } } },
  channels: {
    fetch: vi.fn(async (id: string) => ({
      id,
      isTextBased: () => true,
      permissionsFor: () => ({ has: () => channelAllows }),
      send: vi.fn(async (message: unknown) => { sent.push(message); }),
    })),
  },
};

const admin = { has: (flag: bigint) => flag === PermissionFlagsBits.Administrator };
const member = { has: () => false };

function derive(): GuildSetupState {
  const fwa = saved.clans.some((clan) => clan.type === "FWA");
  const features = saved.features.filter((feature) => feature !== "points" || fwa);
  return structuredClone({ ...saved, features });
}

function fakeStore(initial: Partial<GuildSetupState> = {}) {
  saved = {
    guildId: GUILD, status: "off", step: null, activatedAt: null, waitlistedAt: null, customized: false,
    features: [...GUILD_FEATURES], clans: [], leaderRoleId: null, welcome: null, introPostedAt: null, ...initial,
  };
  vi.spyOn(guildSetupService, "read").mockImplementation(async () => derive());
  vi.spyOn(guildSetupService, "saveStep").mockImplementation(async (_guild, step) => { saved.step = step; });
  vi.spyOn(guildSetupService, "saveFeatures").mockImplementation(async (_guild, features) => {
    saved.features = [...(features ?? GUILD_FEATURES)];
    saved.customized = true;
  });
  vi.spyOn(guildSetupService, "saveClanFeatures").mockImplementation(async (_guild, tag, features) => {
    saved.clans.find((clan) => clan.clanTag === tag)!.features = [...features];
    return "saved";
  });
  vi.spyOn(guildSetupService, "saveLeaderRole").mockImplementation(async (_guild, roleId) => { saved.leaderRoleId = roleId; });
  vi.spyOn(guildSetupService, "recordIntroPosted").mockImplementation(async () => { saved.introPostedAt = new Date(); });
  vi.spyOn(guildSetupService, "turnOn").mockImplementation(async () => {
    saved.status = turnOnResult;
    saved.step = null;
    return turnOnResult;
  });
  vi.spyOn(guildClanService, "add").mockImplementation(async ({ clanTag, type, name }) => {
    const existing = saved.clans.find((clan) => clan.clanTag === clanTag);
    if (existing) existing.type = type;
    else saved.clans.push({ clanTag, type, name: name ?? null, features: ["reports", "cwl", "raids"] });
    return existing ? "type_changed" : "added";
  });
  vi.spyOn(guildClanService, "remove").mockImplementation(async ({ clanTag }) => {
    saved.clans = saved.clans.filter((clan) => clan.clanTag !== clanTag);
    return "removed";
  });
}

const listed = (tag: string, type: GuildClanType = "COMPETITIVE") =>
  ({ clanTag: tag, type, name: clanData[tag]?.name ?? tag, features: ["reports" as const, "cwl" as const, "raids" as const] });

/** All nodes of one rendered Components V2 payload. */
function nodes(payload: any): any[] {
  const out: any[] = [];
  const visit = (node: any) => {
    if (!node) return;
    out.push(node);
    node.components?.forEach(visit);
    if (node.accessory) visit(node.accessory);
  };
  payload.components.forEach((component: any) => visit(component.toJSON()));
  return out;
}

/** Discord's Components V2 limits, checked on every screen the tests reach. */
function assertLimits(payload: any): void {
  const all = nodes(payload);
  expect(all.length).toBeLessThanOrEqual(40);
  for (const node of all) {
    if (node.type === ComponentType.ActionRow) expect(node.components.length).toBeLessThanOrEqual(5);
    if (node.custom_id) expect(node.custom_id.length).toBeLessThanOrEqual(100);
    if (node.label) expect(node.label.length).toBeLessThanOrEqual(80);
    for (const option of node.options ?? []) {
      expect(option.label.length).toBeLessThanOrEqual(100);
      expect((option.description ?? "").length).toBeLessThanOrEqual(100);
    }
  }
  expect(all.reduce((sum, node) => sum + (node.content?.length ?? 0), 0)).toBeLessThanOrEqual(4000);
}

const contentOf = (payload: any) =>
  nodes(payload).flatMap((node) => [node.content, node.label, ...(node.options ?? []).map((o: any) => o.label)]).filter(Boolean).join("\n");

async function open(overrides: Record<string, unknown> = {}) {
  const editReply = vi.fn(async (payload: any) => assertLimits(payload));
  const slash: any = {
    id: `3000000000000000${String(++nextId).padStart(2, "0")}`, commandName: "dusk", guildId: GUILD, guild, user: { id: ADMIN },
    client: {}, memberPermissions: admin, options: { getSubcommand: () => "setup" },
    deferReply: vi.fn(), editReply, reply: vi.fn(), ...overrides,
  };
  await Dusk.run({} as any, slash, coc);
  const view = () => editReply.mock.calls.at(-1)![0];
  const text = () => contentOf(view());
  /** The control whose action (after panel id and screen revision) matches. */
  const control = (action: string) => {
    const found = nodes(view()).find((node) => node.custom_id?.split(":").slice(3).join(":") === action);
    if (!found) throw new Error(`No control ${action} in:\n${text()}`);
    return found;
  };
  const interaction = (customId: string, kind: "button" | "select" | "modal", extra: Record<string, unknown> = {}) => ({
    customId, guild, guildId: GUILD, user: { id: ADMIN }, client: {}, memberPermissions: admin,
    isButton: () => kind === "button", isStringSelectMenu: () => kind === "select", isModalSubmit: () => kind === "modal",
    deferUpdate: vi.fn(), deferReply: vi.fn(), reply: vi.fn(), showModal: vi.fn(), editReply, ...extra,
  }) as any;
  const run = async (target: any) => {
    await handleGuildSetupInteraction(target, coc);
    return target;
  };
  const press = (action: string, extra: Record<string, unknown> = {}) => run(interaction(control(action).custom_id, "button", extra));
  const choose = (action: string, ...values: string[]) => run(interaction(control(action).custom_id, "select", { values }));
  const enterTags = async (tags: string, opener = "add-clans") => {
    const clicked = await press(opener);
    const modal = clicked.showModal.mock.calls[0][0].toJSON();
    await run(interaction(modal.custom_id, "modal", { fields: { getTextInputValue: () => tags } }));
  };
  return { slash, editReply, view, text, control, interaction, run, press, choose, enterTags };
}

beforeEach(() => {
  vi.restoreAllMocks();
  resync.mockClear();
  turnedOn.mockClear();
  economyPanel.mockClear();
  turnOnResult = "on";
  sent = [];
  channelAllows = true;
  vi.stubEnv("GUILD_ID", PRIMARY);
  vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
  vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
  vi.spyOn(registration, "resyncAdditionalGuildCommands").mockImplementation(resync);
  vi.spyOn(duskits, "readDuskitsEnabled").mockResolvedValue(false);
  registerGuildSetupHooks({ openEconomyPanel: economyPanel, turnedOn });
});
afterEach(() => vi.unstubAllEnvs());

describe("onboarding wizard", () => {
  it("takes a new administrator from a clan tag to a running server", async () => {
    fakeStore();
    const panel = await open();
    expect(panel.slash.deferReply).toHaveBeenCalledWith({ flags: 32832 });
    expect(panel.text()).toContain("Set up Dusk for Emberfall");
    expect(panel.text()).not.toContain("Duskits");

    await panel.enterTags("2qply8gv, #8CYROUQ2V #2LLLL");
    expect(panel.text()).toContain("War log is private");
    expect(panel.text()).toContain("Not found: `#2LLLL`");
    // Names from the game cannot format or mention.
    expect(panel.text()).not.toContain("*bite*");
    expect(panel.text()).not.toContain("@everyone");
    expect(panel.control("add").disabled).toBe(true);
    await panel.press("type:COMPETITIVE:0");
    await panel.press("type:FWA:1");
    expect(guildClanService.add).not.toHaveBeenCalled();
    await panel.press("add");
    expect(saved.clans.map((clan) => [clan.clanTag, clan.type])).toEqual([["#2QPLY8GV", "COMPETITIVE"], ["#8CYR0UQ2V", "FWA"]]);
    expect(saved.step).toBe("clans");

    await panel.press("continue");
    expect(saved.step).toBe("features");
    expect(panel.text()).toContain("FWA points check");
    expect(panel.text()).not.toMatch(/reminders|Duskits/i);
    await panel.choose("features", "reports", "cwl", "ann");
    expect(saved.features).toEqual(["reports", "cwl", "ann"]);

    await panel.press("continue");
    expect(saved.step).toBe("channels");
    await panel.choose("role", ROLE);
    expect(saved.leaderRoleId).toBe(ROLE);

    await panel.press("continue");
    expect(saved.step).toBe("review");
    expect(panel.text()).toContain("starts collecting results for 2 clans");
    expect(panel.text()).toContain("war log is private");
    expect(guildSetupService.turnOn).not.toHaveBeenCalled();
    resync.mockClear();

    await panel.press("turnon");
    expect(guildSetupService.turnOn).toHaveBeenCalledWith(GUILD);
    expect(resync).toHaveBeenCalledWith(guild);
    expect(turnedOn).toHaveBeenCalledWith(expect.anything(), GUILD);
    expect(panel.text()).toContain("Dusk is running in Emberfall");
    expect(panel.text()).toContain("In war: 3 of 30 attacks used, 7 hours left");
  });

  it("resumes where the last administrator stopped, and shows the hub once on", async () => {
    fakeStore({ step: "features", clans: [listed("#2QPLY8GV")] });
    const resumed = await open();
    expect(resumed.text()).toContain("Welcome back. You added Emberfall.");
    expect(resumed.text()).toContain("What should Dusk do here?");

    fakeStore({ status: "on", clans: [listed("#2QPLY8GV")] });
    const hub = await open();
    expect(hub.text()).toContain("Running for 1 clan with 4 features on");
    expect(hub.text()).toContain("Your members haven't met Dusk yet");
    expect(hub.text()).not.toContain("Set up Dusk");
  });

  it("tells a wrong tag apart from a game outage, and keeps the tags for another try", async () => {
    fakeStore();
    const panel = await open();
    await panel.enterTags("#2LLLL nonsense!");
    expect(panel.text()).toContain("No clan found");
    await panel.enterTags("#PPPP #2QPLY8GV");
    expect(panel.text()).toContain("isn't answering");
    expect(panel.text()).toContain("kept while this panel is open");
    coc.getClan.mockImplementationOnce(async () => clanData["#2QPLY8GV"]);
    coc.getClan.mockImplementationOnce(async () => clanData["#2QPLY8GV"]);
    await panel.press("retry");
    expect(panel.text()).toContain("What type is each clan?");
  });

  it("adds nothing past five clans", async () => {
    fakeStore({ clans: ["#2PPP", "#2QQQ", "#2GGG", "#2RRR"].map((tag) => listed(tag)) });
    const panel = await open();
    coc.getClan.mockClear();
    await panel.enterTags("#2QPLY8GV #8CYR0UQ2V");
    expect(panel.text()).toContain("up to 5 clans");
    expect(coc.getClan).not.toHaveBeenCalled();
    expect(guildClanService.add).not.toHaveBeenCalled();
    saved.clans.push(listed("#2JJJ"));
    const full = await open();
    expect(full.control("add-clans").disabled).toBe(true);
  });

  it("fits five new clans, badges and all, inside Discord's limits", async () => {
    fakeStore();
    const panel = await open();
    // Every render is checked by assertLimits; this is the busiest one.
    coc.getClan.mockImplementation(async (tag: string) => ({ ...clanData["#2QPLY8GV"], name: `Clan ${tag} with a long name`, isWarLogPublic: false }));
    await panel.enterTags("#2PPP #2QQQ #2GGG #2RRR #2JJJ #2LLLL");
    expect(panel.text()).toContain("up to 5 clans");
    await panel.enterTags("#2PPP #2QQQ #2GGG #2RRR nope");
    await panel.enterTags("#2PPP #2QQQ #2GGG #2RRR #2JJJ");
    expect(panel.control("type:FWA:4")).toBeDefined();
    for (let index = 0; index < 5; index += 1) await panel.press(`type:COMPETITIVE:${index}`);
    await panel.press("add");
    expect(saved.clans).toHaveLength(5);
  });

  it("shows the waiting list instead of success when clan tracking is full", async () => {
    turnOnResult = "waitlisted";
    fakeStore({ step: "review", clans: [listed("#2QPLY8GV")] });
    const panel = await open();
    await panel.press("turnon");
    expect(panel.text()).toContain("Clan tracking is full right now");
    // The welcome still updates, to its waiting-list text.
    expect(turnedOn).toHaveBeenCalledTimes(1);
    await panel.press("hub");
    expect(panel.text()).toContain("On the waiting list with 1 clan");
  });

  it("finishes without a clan", async () => {
    fakeStore();
    const panel = await open();
    await panel.press("no-clan");
    await panel.press("finish-noclan");
    expect(guildSetupService.turnOn).toHaveBeenCalledWith(GUILD);
    expect(guildSetupService.saveFeatures).not.toHaveBeenCalled();
    expect(panel.text()).toContain("Running for 0 clans");
    expect(panel.text()).toContain("Add a clan");
    const clicked = await panel.press("next");
    expect(clicked.showModal).toHaveBeenCalled();
  });
});

describe("guards on every interaction", () => {
  it("refuses members, other administrators' panels, old screens and lost panels without saving", async () => {
    fakeStore({ step: "review", clans: [listed("#2QPLY8GV")] });
    const panel = await open();
    const turnon = panel.control("turnon").custom_id;

    const notAdmin = await panel.run(panel.interaction(turnon, "button", { memberPermissions: member }));
    expect(contentOf(notAdmin.reply.mock.calls[0][0])).toContain("Setup needs an administrator");
    const other = await panel.run(panel.interaction(turnon, "button", { user: { id: "999999999999999999" } }));
    expect(other.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("someone else"), ephemeral: true }));
    const lost = await panel.run(panel.interaction("guild-setup:300000000000000999:1:turnon", "button"));
    expect(lost.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("expired") }));

    await panel.press("back");
    const stale = await panel.run(panel.interaction(turnon, "button"));
    expect(stale.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("out of date") }));
    expect(guildSetupService.turnOn).not.toHaveBeenCalled();
  });

  it("does not save over a change another administrator made", async () => {
    fakeStore({ step: "features", clans: [listed("#2QPLY8GV")] });
    const panel = await open();
    saved.features = ["reports"];
    await panel.choose("features", "raids");
    expect(guildSetupService.saveFeatures).not.toHaveBeenCalled();
    expect(panel.text()).toContain("Something changed since this screen was shown");
  });

  it("opens from the welcome button, privately and for administrators only", async () => {
    fakeStore();
    const panel = await open();
    const refused = await panel.run(panel.interaction("guild-setup:open", "button", { memberPermissions: member }));
    expect(refused.reply.mock.calls[0][0].flags).toBe(32832);
    expect(refused.deferReply).not.toHaveBeenCalled();
    const opened = await panel.run(panel.interaction("guild-setup:open", "button", { id: "300000000000000777" }));
    expect(opened.deferReply).toHaveBeenCalledWith({ flags: 32832 });
    expect(panel.text()).toContain("Set up Dusk");
  });
});

describe("hub", () => {
  it("removes a clan only after confirmation, and saves one clan's features", async () => {
    fakeStore({ status: "on", clans: [listed("#2QPLY8GV"), listed("#8CYR0UQ2V")] });
    const panel = await open();
    await panel.choose("menu", "clans");
    await panel.choose("pick", "#8CYR0UQ2V");
    await panel.choose("clan-features", "cwl");
    expect(guildSetupService.saveClanFeatures).toHaveBeenCalledWith(GUILD, "#8CYR0UQ2V", ["cwl"], ["reports", "cwl", "raids"]);
    await panel.press("remove");
    expect(guildClanService.remove).not.toHaveBeenCalled();
    await panel.press("remove-yes");
    expect(saved.clans.map((clan) => clan.clanTag)).toEqual(["#2QPLY8GV"]);
    expect(saved.step).toBeNull();
  });

  it("offers Duskits only to pilot servers and servers that already have them on", async () => {
    fakeStore({ status: "on" });
    expect((await open()).text()).not.toContain("Duskits");

    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", GUILD);
    const pilot = await open();
    const chosen = await pilot.choose("menu", "economy");
    expect(economyPanel).toHaveBeenCalledWith(chosen);
    expect(chosen.deferUpdate).not.toHaveBeenCalled();

    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
    vi.spyOn(duskits, "readDuskitsEnabled").mockResolvedValue(true);
    expect((await open()).text()).toContain("Duskits settings");
  });

  it("names a missing permission with its fix", async () => {
    fakeStore({ status: "on", welcome: { channelId: CHANNEL, messageId: "1" } });
    channelAllows = false;
    const panel = await open();
    await panel.choose("menu", "checks");
    expect(panel.text()).toContain(`Post in <#${CHANNEL}>`);
    expect(panel.text()).toContain("**View Channel**, **Send Messages**, **Embed Links**");
  });
});

describe("rosters are mentioned where /roster is available", () => {
  /** Every screen of onboarding, the waiting list, the hub and the introduction, as one text. */
  async function everyScreen() {
    const seen: string[] = [];
    fakeStore();
    let panel = await open();
    const keep = () => seen.push(panel.text());
    keep();
    await panel.press("no-clan");
    keep();
    await panel.enterTags("#2QPLY8GV");
    await panel.press("type:COMPETITIVE:0");
    await panel.press("add");
    await panel.press("continue");
    keep();
    await panel.press("continue");
    keep();
    await panel.choose("role", ROLE);
    await panel.press("continue");
    keep();
    turnOnResult = "waitlisted";
    await panel.press("turnon");
    keep();
    await panel.press("hub");
    keep();
    fakeStore({ status: "on" });
    panel = await open();
    keep();
    fakeStore({ status: "on", clans: [listed("#2QPLY8GV")] });
    panel = await open();
    await panel.press("next");
    keep();
    return seen.join("\n");
  }

  it("offers them in an ordinary server, which has /roster", async () => {
    const words = await everyScreen();
    expect(words).toContain("This role can see clan reports and manage rosters.");
    expect(words).toContain("CWL results and roster sign-ups");
  });

  it("does not promise /announce to a waiting server that switched announcements off", async () => {
    fakeStore({ status: "waitlisted", clans: [listed("#2QPLY8GV")], features: ["reports"] });
    const panel = await open();
    expect(panel.text()).toContain("Works today:");
    expect(panel.text()).not.toContain("/announce");
  });
});

describe("member introduction", () => {
  const post = async () => {
    fakeStore({ status: "on", clans: [listed("#2QPLY8GV")], features: ["cwl"] });
    const panel = await open();
    await panel.press("next");
    return panel;
  };

  it("posts exactly the previewed words, pinging nobody, listing only what is on", async () => {
    const panel = await post();
    expect(panel.control("post").disabled).toBe(true);
    await panel.choose("channel", CHANNEL);
    await panel.press("post");
    expect(sent).toHaveLength(1);
    expect(sent[0].allowedMentions).toEqual({ parse: [] });
    const words = contentOf(sent[0]);
    expect(words).toContain("CWL results");
    expect(words).not.toMatch(/Raid weekend reports|Event times|Duskits/);
    expect(nodes(sent[0]).flatMap((node) => node.custom_id ?? [])).toEqual(["dusk-intro:link", "dusk-intro:todo"]);
    expect(guildSetupService.recordIntroPosted).toHaveBeenCalledWith(GUILD);
  });

  it("blocks posting into a channel Dusk cannot post in", async () => {
    channelAllows = false;
    const panel = await post();
    await panel.choose("channel", CHANNEL);
    expect(panel.control("post").disabled).toBe(true);
    expect(panel.text()).toContain("Add the **Dusk** role");
    expect(sent).toHaveLength(0);
  });

  it("links a member's own account from the introduction, privately", async () => {
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    const link = vi.spyOn(playerLinks, "createPlayerLink").mockResolvedValue({ outcome: "created", playerTag: "#PYLQ" } as any);
    const base = { guildId: GUILD, user: { id: "700000000000000007" }, deferReply: vi.fn(), editReply: vi.fn(), reply: vi.fn(), showModal: vi.fn() };
    const clicked = { ...base, customId: "dusk-intro:link", isButton: () => true, isModalSubmit: () => false } as any;
    await handleGuildIntroInteraction(clicked, coc);
    const modal = clicked.showModal.mock.calls[0][0].toJSON();
    await handleGuildIntroInteraction(
      { ...base, customId: modal.custom_id, isButton: () => false, isModalSubmit: () => true, fields: { getTextInputValue: () => "#PYLQ" } } as any,
      coc,
    );
    expect(base.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(link).toHaveBeenCalledWith({ playerTag: "#PYLQ", targetDiscordUserId: "700000000000000007", selfService: true });
    expect(base.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: "Linked #PYLQ to your account." }));
  });
});

describe("a held clan in setup", () => {
  const HELD = "Dusk isn't running for this clan right now.";

  beforeEach(() => {
    forgetBlacklistRead();
    vi.spyOn(blacklistClanService, "listBlacklistClans").mockResolvedValue([{ clanTag: "#8CYR0UQ2V" } as never]);
    usePlatformPolicy({
      current: () => ({ managed: true, version: 1, document: initialDocument() }),
      decide: () => "allowed",
      offers: () => true,
    } as never);
  });
  afterEach(() => usePlatformPolicy(null));

  it("is linked like any other, says so on the clan screens, and is asked nothing about its wars", async () => {
    fakeStore();
    const panel = await open();
    await panel.enterTags("#8CYR0UQ2V #2QPLY8GV");
    await panel.press("type:COMPETITIVE:0");
    await panel.press("type:COMPETITIVE:1");
    await panel.press("add");
    expect(saved.clans).toHaveLength(2);
    expect(panel.text()).toContain(HELD);
    expect(panel.text().split(HELD)).toHaveLength(2);
    expect(panel.text().toLowerCase()).not.toContain("blacklist");

    await panel.choose("pick", "#8CYR0UQ2V");
    expect(panel.text()).toContain(HELD);
    await panel.press("back-clans");
    await panel.press("continue");
    await panel.press("continue");
    await panel.press("continue");
    // Its private war log is not something to fix while Dusk reads none of its wars.
    expect(panel.text()).not.toContain("war log is private");

    await panel.press("turnon");
    expect(coc.getCurrentWar).toHaveBeenCalledTimes(1);
    expect(coc.getCurrentWar).toHaveBeenCalledWith("#2QPLY8GV");
  });
});
