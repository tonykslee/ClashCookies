import { ApplicationIntegrationType, GatewayIntentBits, InteractionContextType, InteractionCollector, type Client } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Commands } from "../src/Commands";
import { accountProfileEnabled } from "../src/commands/Account";
import { isPersonalCommandUse, personalCommandEnabled } from "../src/helper/personalUse";
import {
  ADDITIONAL_GUILD_COMMAND_NAMES,
  guildCanHaveCommand,
  guildDuskitsOpen,
  isCurrentAdditionalGuildCommandAllowed,
  isCurrentAdditionalGuildCommandListed,
  registerAdditionalGuildCommands,
  resyncAdditionalGuildCommands,
} from "../src/services/AdditionalGuildCommandRegistration";
import { isBaseContestEnabled } from "../src/services/BaseContestRollout";
import { PlatformDiscordClient } from "../src/services/PlatformDiscordClient";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { createPlatformPolicySync } from "../src/services/PlatformPolicySync";
import { globalRegistrationSettings } from "../src/services/GlobalUserAppCommandService";
import { usePlatformPolicy } from "../src/services/platformPolicy/activePolicy";
import { FEATURES } from "../src/services/platformPolicy/featureCatalog";
import { PlatformFeaturePolicy } from "../src/services/platformPolicy/PlatformFeaturePolicy";
import { FEATURE_OFF, refusedByPolicy } from "../src/services/platformPolicy/policyGate";
import { startPlatformPolicy } from "../src/services/platformPolicy/startPlatformPolicy";

const PRIMARY = "200000000000000001";
const PILOT = "200000000000000002";
const OTHER = "200000000000000003";
const OWNER = "100000000000000001";
const TESTER = "100000000000000002";
const MEMBER = "100000000000000003";

const config = { enabled: true, maxAttempts: 1, baseBackoffMs: 0 } as never;

/** The reader's three Prisma delegates, and the bot's per-server rows. */
function fakeDb() {
  const state = {
    row: null as { version: number; document: unknown } | null,
    fail: false,
    servers: new Map<string, Record<string, any>>(),
    writes: 0,
  };
  const db = {
    platformPolicyState: {
      async findUnique() {
        if (state.fail) throw new Error("database down");
        return state.row && structuredClone(state.row);
      },
    },
    platformPolicyRuntime: { async upsert() {} },
    platformPolicyGuild: {
      async upsert({ where, create, update }: any) {
        state.writes += 1;
        const known = state.servers.get(where.guildId);
        const defined = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined));
        state.servers.set(where.guildId, known ? { ...known, ...defined } : { ...create });
      },
      async updateMany({ where, data }: any) {
        state.writes += 1;
        for (const [id, row] of state.servers) {
          const match = typeof where.guildId === "string" ? id === where.guildId : !where.guildId.notIn.includes(id);
          if (match) Object.assign(row, data);
        }
      },
    },
  };
  return { state, db: db as never };
}

let fake: ReturnType<typeof fakeDb>;
let policy: PlatformFeaturePolicy;
let version: number;

const document = (stages: Record<string, string>, testServers: string[] = [PILOT]) => ({
  stages: { ...Object.fromEntries(Object.entries(FEATURES).map(([id, f]) => [id, f.initialStage])), ...stages },
  testServers,
  testers: [TESTER],
});

/** Saves the next version and lets the reader apply it. */
async function save(stages: Record<string, string> = {}, testServers?: string[]): Promise<void> {
  fake.state.row = { version: ++version, document: document(stages, testServers) };
  await policy.refresh();
}

async function wire(): Promise<void> {
  await policy.refresh();
  usePlatformPolicy(policy);
}

beforeEach(() => {
  vi.stubEnv("GUILD_ID", PRIMARY);
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", PILOT);
  vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", PILOT);
  vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
  vi.stubEnv("DUSK_PERSONAL_TODO_ENABLED", "true");
  vi.stubEnv("DUSK_PERSONAL_POTION_CALC_ENABLED", "");
  vi.stubEnv("DUSK_ACCOUNT_PROFILE_ENABLED", "");
  vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  fake = fakeDb();
  version = 0;
  policy = new PlatformFeaturePolicy({ db: fake.db, ownerId: () => OWNER, isActive: () => true });
});
afterEach(() => {
  usePlatformPolicy(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Kind = "slash" | "autocomplete" | "button" | "select" | "modal";
function interaction(kind: Kind, input: {
  guildId?: string | null; userId?: string; commandName?: string; customId?: string; sentBy?: string; personal?: boolean;
}) {
  const component = kind === "button" || kind === "select" || kind === "modal";
  const value = {
    id: "900000000000000001",
    type: component ? (kind === "modal" ? 5 : 3) : kind === "slash" ? 2 : 4,
    guildId: input.guildId === undefined ? OTHER : input.guildId,
    guild: undefined,
    channelId: "700000000000000001",
    user: { id: input.userId ?? MEMBER },
    ...(component ? { customId: input.customId } : { commandName: input.commandName }),
    ...(input.sentBy ? { message: { id: "1", interaction: { commandName: input.sentBy } } } : {}),
    ...(input.personal ? { authorizingIntegrationOwners: { [ApplicationIntegrationType.UserInstall]: input.userId ?? MEMBER } } : {}),
    isAutocomplete: () => kind === "autocomplete",
    isRepliable: () => kind !== "autocomplete",
    reply: vi.fn(async () => {}),
    respond: vi.fn(async () => {}),
  };
  if (value.guildId === null) Object.assign(value, { context: 1, channel: { isDMBased: () => true } });
  return value;
}

/** A client with the dispatcher's listener and a live collector, both behind the platform gates. */
function discord() {
  const client = new PlatformDiscordClient({ intents: [GatewayIntentBits.Guilds] });
  const listener = vi.fn();
  const collected = vi.fn();
  client.on("interactionCreate", listener);
  const collector = new InteractionCollector(client as Client<true>, {});
  collector.on("collect", collected);
  const send = async (value: ReturnType<typeof interaction>) => {
    listener.mockClear();
    collected.mockClear();
    client.emit("interactionCreate", value as never);
    // A collector takes what it collects on a later tick.
    await new Promise((done) => setImmediate(done));
    return { listener: listener.mock.calls.length, collected: collected.mock.calls.length };
  };
  return { send, stop: () => collector.stop() };
}

const BLOCKED = { listener: 0, collected: 0 };
const THROUGH = { listener: 1, collected: 1 };

function guild(id: string, names: string[] = [], name = `Server ${id.slice(-1)}`) {
  const registered = new Set(names);
  const failing = { value: false };
  const calls = { create: [] as string[], delete: [] as string[], payloads: [] as any[], fetch: 0 };
  const entry = (command: string) => ({
    name: command,
    edit: vi.fn(async () => {}),
    delete: vi.fn(async () => { registered.delete(command); calls.delete.push(command); }),
    toJSON: () => ({ name: command }),
  });
  return {
    id,
    name,
    registered,
    failing,
    calls,
    commands: {
      fetch: vi.fn(async () => {
        calls.fetch += 1;
        if (failing.value) throw Object.assign(new Error("Missing Access"), { code: 50001, status: 403 });
        const entries = [...registered].map(entry);
        return { find: (predicate: (command: { name: string }) => boolean) => entries.find(predicate) };
      }),
      create: vi.fn(async (command: { name: string }) => {
        registered.add(command.name);
        calls.create.push(command.name);
        calls.payloads.push(command);
      }),
    },
  };
}

function clientFor(...guilds: ReturnType<typeof guild>[]) {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  return {
    client: {
      guilds: { cache: new Map(guilds.map((g) => [g.id, g])) },
      on: (event: string, handler: (...args: any[]) => void) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    },
    emit: (event: string, ...args: unknown[]) => handlers.get(event)?.forEach((handler) => handler(...args)),
  };
}

const catalogCommands = Commands.filter((command) => command.name !== "release-notes")
  .map((command) => ({ name: command.name }));
const register = (client: ReturnType<typeof clientFor>, extra: Record<string, unknown> = {}) =>
  registerAdditionalGuildCommands({
    client: client.client as never, primaryId: PRIMARY, rawGuildIds: process.env.DISCORD_TEST_COMMAND_GUILD_IDS,
    publicRolloutEnabled: process.env.DUSK_PUBLIC_GUILD_COMMANDS === "true", commands: catalogCommands, config,
    guildFeatureApproval: async () => false, guildLeaderRole: async () => null, logger: {}, ...extra,
  });

describe("with no saved policy", () => {
  /** Everything a caller can ask, for every command and every kind of server. */
  async function answers() {
    const rows: unknown[] = [];
    for (const publicEnabled of ["true", "false"]) {
      vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", publicEnabled);
      for (const guildId of [PRIMARY, PILOT, OTHER, null]) {
        for (const command of Commands) {
          rows.push([
            publicEnabled, guildId, command.name,
            isCurrentAdditionalGuildCommandAllowed(guildId, command.name),
            guildId && guildCanHaveCommand(guildId, command.name),
            guildId && await isCurrentAdditionalGuildCommandListed(guildId, command.name).catch(() => "unread"),
            refusedByPolicy(interaction("slash", { guildId, commandName: command.name })),
            refusedByPolicy(interaction("slash", { guildId, commandName: command.name, personal: true })),
          ]);
        }
        rows.push([guildId && guildDuskitsOpen(guildId), guildId && isBaseContestEnabled(guildId)]);
      }
    }
    rows.push([personalCommandEnabled("todo"), personalCommandEnabled("potion"), accountProfileEnabled()]);
    return rows;
  }

  async function registration() {
    const guilds = [guild(PRIMARY), guild(PILOT), guild(OTHER, ["duskit", "unrelated"])];
    const logs: string[] = [];
    await register(clientFor(...guilds), { logger: { info: (line: string) => logs.push(line), warn: (line: string) => logs.push(line) } });
    return { guilds: guilds.map((g) => ({ payloads: g.calls.payloads, deleted: g.calls.delete, fetch: g.calls.fetch })), logs };
  }

  it("answers and registers exactly as before the reader was wired in", async () => {
    const before = { answers: await answers(), registration: await registration() };
    await wire();
    expect(await answers()).toEqual(before.answers);
    expect(await registration()).toEqual(before.registration);
  });
});

describe("the gate", () => {
  it.each([PRIMARY, PILOT, OTHER, null])("stops every kind of use of an off feature before any handler or collector (%s)", async (guildId) => {
    await wire();
    await save({ todo: "off" });
    const bot = discord();
    const uses = [
      interaction("slash", { guildId, commandName: "todo" }),
      interaction("autocomplete", { guildId, commandName: "todo" }),
      interaction("button", { guildId, customId: "todo-page:1:ALL" }),
      interaction("select", { guildId, customId: "random-collector-id", sentBy: "todo" }),
      interaction("modal", { guildId, customId: "random-modal-id", sentBy: "todo" }),
    ];
    for (const use of uses) {
      expect(await bot.send(use)).toEqual(BLOCKED);
      if (use.isAutocomplete()) expect(use.respond).toHaveBeenCalledWith([]);
      else expect(use.reply).toHaveBeenCalledWith({ content: FEATURE_OFF, flags: 64 });
    }
    await save({ todo: "on" });
    for (const use of uses) expect(await bot.send(use)).toEqual(THROUGH);
    bot.stop();
  });

  it("applies to ticket controls and to the wallet panel by the command that sent it, leaving others alone", async () => {
    await wire();
    await save({ ticket: "off", duskit: "off", "farm-war": "off" });
    const bot = discord();
    const at = (customId: string, sentBy?: string) => bot.send(interaction("button", { guildId: PRIMARY, customId, sentBy }));
    expect(await at("ticket:close:abc")).toEqual(BLOCKED);
    expect(await at("dusk:1:history", "duskit")).toEqual(BLOCKED);
    expect(await at("fwa-match-select:1")).toEqual(BLOCKED);
    expect(await at("any-id", "warplan set")).toEqual(BLOCKED);
    // `/dusk` is core, and `/sync` is not staged.
    expect(await at("dusk:1:history", "dusk")).toEqual(THROUGH);
    expect(await at("sync-leaders:1")).toEqual(THROUGH);
    await save({ "transfer-hub": "off", duskit: "on" });
    expect(await at("dusk:1:history", "duskit")).toEqual(THROUGH);
    expect(await at("dusk:1:xfer-offers", "duskit")).toEqual(BLOCKED);
    bot.stop();
  });

  it("gives a server that just lacks a testing feature the usual wording", async () => {
    await wire();
    await save({ todo: "test" });
    const slash = interaction("slash", { commandName: "todo" });
    const button = interaction("button", { customId: "todo-page:1:ALL" });
    expect(refusedByPolicy(slash)).toBe(true);
    expect(refusedByPolicy(button)).toBe(true);
    expect(slash.reply).toHaveBeenCalledWith({ content: "This command is not available in this server.", flags: 64 });
    expect(button.reply).toHaveBeenCalledWith({ content: "This interaction is no longer available in this server.", flags: 64 });
    expect(refusedByPolicy(interaction("slash", { guildId: PILOT, commandName: "todo" }))).toBe(false);
  });
});

describe("personal commands", () => {
  it.each(["todo", "potion", "account"] as const)("%s in test is for the owner and testers, and private to others", async (name) => {
    await wire();
    await save({ [`personal-${name}`]: "test", todo: "off" });
    const use = (userId: string) => interaction("slash", { guildId: null, userId, commandName: name, personal: true });
    expect(refusedByPolicy(use(OWNER))).toBe(false);
    expect(refusedByPolicy(use(TESTER))).toBe(false);
    const stranger = use(MEMBER);
    expect(refusedByPolicy(stranger)).toBe(true);
    expect(stranger.reply).toHaveBeenCalledWith({ content: FEATURE_OFF, flags: 64 });
  });

  it("replaces the environment switches, keeping the global command while testing", async () => {
    await wire();
    await save({ "personal-todo": "off", "personal-potion": "test", "personal-account": "test" });
    expect([personalCommandEnabled("todo"), personalCommandEnabled("potion"), accountProfileEnabled()]).toEqual([false, true, true]);
    expect(isPersonalCommandUse(interaction("slash", { guildId: null, commandName: "todo", personal: true }), "todo")).toBe(false);
  });

  it("adds personal scope only for test/on policy stages and keeps guild scope at off", async () => {
    await wire();
    await save({ "personal-potion": "off" });
    expect(globalRegistrationSettings("potion")).toEqual({
      integrationTypes: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild],
    });
    for (const stage of ["test", "on"] as const) {
      await save({ "personal-potion": stage });
      expect(globalRegistrationSettings("potion")).toEqual({
        integrationTypes: [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall],
        contexts: [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel],
      });
    }
  });
});

describe("server command lists under a saved policy", () => {
  const audited = (g: ReturnType<typeof guild>) => [...g.registered].filter((name) => ADDITIONAL_GUILD_COMMAND_NAMES.has(name)).sort();

  it("takes test servers and stages from the policy, and never goes past the audited names", async () => {
    await wire();
    // Saved before startup, with the environment naming a different pilot: the policy wins.
    await save({ todo: "test", announce: "off", compo: "test", "farm-war": "test" }, [OTHER]);
    const pilot = guild(PILOT, ["todo", "announce"]), tester = guild(OTHER);
    await register(clientFor(pilot, tester));
    expect(audited(tester)).toContain("todo");
    expect(audited(tester)).toContain("duskit");
    expect(audited(tester)).not.toContain("announce");
    expect(audited(tester)).not.toContain("compo");
    expect(audited(tester)).not.toContain("fwa");
    expect(audited(pilot)).not.toContain("todo");
    expect(audited(pilot)).not.toContain("announce");
    expect(audited(pilot)).not.toContain("duskit");
    expect(guildDuskitsOpen(OTHER)).toBe(true);
    expect(guildDuskitsOpen(PILOT)).toBe(false);
    expect(guildCanHaveCommand(OTHER, "todo")).toBe(true);
    expect(guildCanHaveCommand(PILOT, "todo")).toBe(false);
    expect(await isCurrentAdditionalGuildCommandListed(OTHER, "base-contest")).toBe(false);
  });

  it("gives a non-test server nothing while the public switch is off", async () => {
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "");
    await wire();
    await save({}, [PILOT]);
    const other = guild(OTHER, ["todo", "unrelated"]);
    await register(clientFor(other));
    expect([...other.registered]).toEqual(["unrelated"]);
    expect(isCurrentAdditionalGuildCommandAllowed(OTHER, "todo")).toBe(false);
  });

  it("registers and removes nothing until the first read succeeds, then recovers", async () => {
    fake.state.fail = true;
    const stop = await startPlatformPolicy(policy);
    stop();
    const other = guild(OTHER, ["todo", "duskit"]);
    const client = clientFor(guild(PRIMARY), other);
    await register(client);
    await resyncAdditionalGuildCommands(other as never);
    client.emit("guildCreate", other);
    await Promise.resolve();
    expect(other.calls.fetch).toBe(0);
    expect(refusedByPolicy(interaction("slash", { commandName: "todo" }))).toBe(true);
    expect(refusedByPolicy(interaction("slash", { commandName: "help" }))).toBe(false);

    const sync = createPlatformPolicySync({
      client: client.client as never, primaryId: PRIMARY, config, db: fake.db, isActive: () => true,
      primary: { commands: catalogCommands, applicationCommands: undefined },
    });
    await sync.run();
    expect(other.calls.fetch).toBe(0);
    fake.state.fail = false;
    await policy.refresh();
    await sync.run();
    // Nothing was ever saved, so this is the ordinary startup registration.
    expect(audited(other)).toContain("todo");
    expect(audited(other)).not.toContain("duskit");
    expect(refusedByPolicy(interaction("slash", { commandName: "todo" }))).toBe(false);
  });
});

describe("following a saved policy while running", () => {
  let clock: number;
  const audited = (g: ReturnType<typeof guild>) => [...g.registered].filter((name) => ADDITIONAL_GUILD_COMMAND_NAMES.has(name)).sort();
  const row = (id: string) => fake.state.servers.get(id)!;

  async function running(active = true, globalFailures = 0, failingGlobal = "potion") {
    clock = 1_000_000;
    await wire();
    const primary = guild(PRIMARY, ["todo", "duskit", "sync", "account", "potion"], "Home");
    const pilot = guild(PILOT);
    const other = guild(OTHER);
    const client = clientFor(primary, pilot, other);
    await register(client);
    const global: string[] = [];
    const sync = createPlatformPolicySync({
      client: client.client as never, primaryId: PRIMARY, config, db: fake.db, isActive: () => active, now: () => clock,
      primary: {
        commands: catalogCommands,
        applicationCommands: {
          fetch: async () => ({ find: () => undefined }),
          create: async (command: { name: string }) => {
            if (command.name === failingGlobal && globalFailures > 0) {
              globalFailures -= 1;
              throw new Error("temporary global registration failure");
            }
            global.push(command.name);
          },
          delete: async () => {},
        } as never,
      },
    });
    sync.watch();
    return { primary, pilot, other, client, sync, global };
  }

  it("records names only, and touches no list, while nothing is saved", async () => {
    const { primary, other, sync } = await running();
    const fetched = other.calls.fetch;
    await sync.run();
    await sync.run();
    expect(other.calls.fetch).toBe(fetched);
    expect(primary.calls.fetch).toBe(0);
    expect(row(PRIMARY)).toMatchObject({ name: "Home", isPrimary: true, joined: true, version: 0, status: "updated" });
  });

  it("adds exactly the testing features to a new test server and takes them away again", async () => {
    const { other, pilot, sync } = await running();
    await save({}, [PILOT]);
    await sync.run();
    const publicList = audited(other);
    const untouched = pilot.calls.fetch;
    await save({}, [PILOT, OTHER]);
    await sync.run();
    expect(audited(other).filter((name) => !publicList.includes(name))).toEqual(["duskit", "transfer-hub"]);
    expect(publicList).toContain("roster");
    // The other test server's list did not change, so Discord was not asked again.
    expect(pilot.calls.fetch).toBe(untouched);
    expect(row(PILOT)).toMatchObject({ version: 2, status: "updated" });
    await save({}, [PILOT]);
    await sync.run();
    expect(audited(other)).toEqual(publicList);
  });

  it("brings the home list and the personal global commands along, leaving unstaged commands alone", async () => {
    const { primary, sync, global } = await running();
    await save({ todo: "off", "personal-todo": "test", "personal-account": "test" });
    await sync.run();
    expect(primary.registered.has("todo")).toBe(false);
    expect(primary.registered.has("account")).toBe(false);
    expect(primary.registered.has("sync")).toBe(true);
    expect(primary.calls.delete).not.toContain("sync");
    expect([...global].sort()).toEqual(["account", "potion", "todo"]);
    expect(primary.registered.has("potion")).toBe(false);
    await save({ todo: "on" });
    await sync.run();
    // /todo is global, so turning it back on never adds a second, server copy.
    expect(primary.registered.has("todo")).toBe(false);
    expect(row(PRIMARY)).toMatchObject({ version: 2, status: "updated" });
  });

  it("keeps the home guild copy after a global failure, then removes it after live retry succeeds", async () => {
    const { primary, sync, global } = await running(true, 1);
    await save({ "personal-potion": "test" });
    await sync.run();
    expect(primary.registered.has("potion")).toBe(true);
    expect(primary.calls.delete).not.toContain("potion");
    expect(row(PRIMARY)).toMatchObject({ status: "waiting", attempts: 1 });
    clock += 30_000;
    await sync.run();
    expect(global).toContain("potion");
    expect(primary.registered.has("potion")).toBe(false);
    expect(primary.calls.delete).toContain("potion");
    expect(row(PRIMARY)).toMatchObject({ status: "updated", attempts: 2 });
  });

  it("keeps the home /todo copy until its global registration succeeds", async () => {
    const { primary, sync, global } = await running(true, 1, "todo");
    await save({ "personal-todo": "test" });
    await sync.run();
    expect(primary.registered.has("todo")).toBe(true);
    expect(primary.calls.delete).not.toContain("todo");
    clock += 30_000;
    await sync.run();
    expect(global).toContain("todo");
    expect(primary.registered.has("todo")).toBe(false);
  });

  it("retries a server Discord refused with backoff, then records it as failed", async () => {
    const { other, sync } = await running();
    other.failing.value = true;
    await save({ todo: "off" });
    await sync.run();
    expect(row(OTHER)).toMatchObject({ version: 1, status: "waiting", attempts: 1, errorCategory: "missing_access" });
    const after = other.calls.fetch;
    await sync.run();
    expect(other.calls.fetch).toBe(after);
    for (let i = 0; i < 6; i += 1) {
      clock += 10 * 60_000;
      await sync.run();
    }
    expect(row(OTHER)).toMatchObject({ version: 1, status: "failed", attempts: 5, errorCategory: "missing_access" });
    expect(other.calls.fetch).toBe(after + 4);
    expect(row(PILOT)).toMatchObject({ version: 1, status: "updated", errorCategory: null });
  });

  it("ends at the latest of versions saved while it was still applying one", async () => {
    const { other, sync } = await running();
    await save({ todo: "off" });
    const create = other.commands.create.getMockImplementation()!;
    const fetch = other.commands.fetch.getMockImplementation()!;
    other.commands.fetch.mockImplementationOnce(async () => {
      await save({ todo: "on", announce: "off" });
      return fetch();
    });
    other.commands.create.mockImplementation(create);
    await sync.run();
    expect(audited(other)).toContain("todo");
    expect(audited(other)).not.toContain("announce");
    expect(row(OTHER)).toMatchObject({ version: 2, status: "updated" });
  });

  it("marks a server Dusk left and follows a rename", async () => {
    const { other, client, sync } = await running();
    await sync.run();
    client.emit("guildUpdate", other, { ...other, name: "Renamed" });
    client.emit("guildDelete", { ...other, name: "Renamed" });
    await vi.waitFor(() => expect(row(OTHER)).toMatchObject({ name: "Renamed", joined: false }));
  });

  it("leaves lists and records alone on a mirror, which still refuses", async () => {
    vi.stubEnv("POLLING_MODE", "mirror");
    const { other, primary, sync } = await running(false);
    const fetched = other.calls.fetch;
    await save({ todo: "off" });
    await sync.run();
    await resyncAdditionalGuildCommands(other as never);
    expect(other.calls.fetch).toBe(fetched);
    expect(primary.calls.fetch).toBe(0);
    expect(fake.state.writes).toBe(0);
    expect(refusedByPolicy(interaction("slash", { commandName: "todo" }))).toBe(true);
  });
});
