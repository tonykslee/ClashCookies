import { ChannelType, MessageFlags, PermissionFlagsBits } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleGuildWelcomeHelp,
  handleGuildRejoin,
  handleGuildWelcomeJoin,
  refreshGuildWelcome,
} from "../src/services/GuildWelcomeService";
import { guildSetupService, type GuildSetupState } from "../src/services/GuildSetupService";
import * as registration from "../src/services/AdditionalGuildCommandRegistration";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";

const HOME = "123456789012345678";
const OTHER = "555555555555555555";
const BOTH = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];

/** The saved setup rows, standing in for PostgreSQL. */
let rows: Map<string, { status: GuildSetupState["status"]; welcome: GuildSetupState["welcome"] }>;
const row = (id: string) => rows.get(id) ?? { status: "off" as const, welcome: null };

function channel(id: string, allowed: bigint[] = BOTH) {
  const sent = {
    id: `message-in-${id}`,
    delete: vi.fn().mockResolvedValue(undefined),
  };
  return {
    id,
    type: ChannelType.GuildText,
    permissionsFor: () => ({ has: (wanted: bigint[]) => wanted.every((bit) => allowed.includes(bit)) }),
    send: vi.fn().mockResolvedValue(sent),
    sent,
  };
}

type FakeChannel = ReturnType<typeof channel>;
const guild = (input: { id?: string; updates?: FakeChannel | null; system?: FakeChannel | null } = {}) => ({
  id: input.id ?? OTHER,
  client: { user: { displayAvatarURL: () => "https://cdn.discordapp.com/dusk.png" } },
  members: { me: { id: "bot" } },
  publicUpdatesChannel: input.updates ?? null,
  systemChannel: input.system === undefined ? channel("system") : input.system,
});

const join = (value: ReturnType<typeof guild>) => handleGuildWelcomeJoin(value as never);
const json = (payload: { components: { toJSON(): unknown }[] }) => JSON.stringify(payload.components.map((part) => part.toJSON()));
const sentText = (target: FakeChannel) => json(target.send.mock.calls[0][0]);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv("GUILD_ID", HOME);
  vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", "");
  vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "true");
  vi.stubEnv("POLLING_MODE", "active");
  rows = new Map();
  vi.spyOn(platformGuildAccess, "refresh").mockResolvedValue(undefined);
  vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
  vi.spyOn(guildSetupService, "read").mockImplementation(async (id) => ({ guildId: id, ...row(id) }) as GuildSetupState);
  vi.spyOn(guildSetupService, "recordWelcome").mockImplementation(async (id, message) => {
    if (row(id).welcome) return false;
    rows.set(id, { ...row(id), welcome: message });
    return true;
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("welcome on joining a server", () => {
  it("posts one Components V2 welcome with both buttons and no pings, and records it", async () => {
    const system = channel("system");
    await join(guild({ system }));
    const payload = system.send.mock.calls[0][0];
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(sentText(system)).toContain("guild-setup:open");
    expect(sentText(system)).toContain("guild-setup:help");
    expect(sentText(system)).not.toMatch(/reminder|duskit/i);
    expect(rows.get(OTHER)?.welcome).toEqual({ channelId: "system", messageId: "message-in-system" });
  });

  it("mentions rosters only in a server that has /roster", async () => {
    const ordinary = channel("system");
    await join(guild({ system: ordinary }));
    expect(sentText(ordinary)).not.toMatch(/roster/i);

    const id = "888888888888888888";
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", id);
    const pilot = channel("system");
    await join(guild({ id, system: pilot }));
    expect(sentText(pilot)).toMatch(/roster/i);
  });

  it("uses the Community updates channel before the system channel", async () => {
    const updates = channel("updates");
    const system = channel("system");
    await join(guild({ updates, system }));
    expect(updates.send).toHaveBeenCalledTimes(1);
    expect(system.send).not.toHaveBeenCalled();
  });

  it("uses the system channel when the updates channel is closed to Dusk, and no other", async () => {
    const updates = channel("updates", [PermissionFlagsBits.ViewChannel]);
    const system = channel("system");
    await join(guild({ updates, system }));
    expect(updates.send).not.toHaveBeenCalled();
    expect(system.send).toHaveBeenCalledTimes(1);
  });

  it("posts nothing when Dusk cannot post in either", async () => {
    const system = channel("system", []);
    await join(guild({ system }));
    await join(guild({ system: null }));
    expect(system.send).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it.each([
    ["the primary server", () => undefined, HOME],
    ["a platform-denied server", () => vi.mocked(platformGuildAccess.allows).mockReturnValue(false), OTHER],
    ["public rollout off", () => vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false"), OTHER],
    ["unknown platform status", () => vi.mocked(platformGuildAccess.refresh).mockRejectedValue(new Error("down")), OTHER],
    ["a mirror runtime", () => vi.stubEnv("POLLING_MODE", "mirror"), OTHER],
    ["a turned-on server", () => rows.set(OTHER, { status: "on", welcome: null }), OTHER],
    ["a waiting server", () => rows.set(OTHER, { status: "waitlisted", welcome: null }), OTHER],
    ["unreadable setup state", () => vi.mocked(guildSetupService.read).mockRejectedValue(new Error("down")), OTHER],
  ])("stays silent for %s", async (_name, arrange, id) => {
    arrange();
    const system = channel("system");
    await join(guild({ id, system }));
    expect(system.send).not.toHaveBeenCalled();
  });

  it("welcomes a pilot server while public rollout is off", async () => {
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");
    vi.stubEnv("DISCORD_TEST_COMMAND_GUILD_IDS", OTHER);
    const system = channel("system");
    await join(guild({ system }));
    expect(system.send).toHaveBeenCalledTimes(1);
  });

  it("never welcomes the same server twice, after a re-add or two joins at once", async () => {
    const system = channel("system");
    await Promise.all([join(guild({ system })), join(guild({ system }))]);
    await join(guild({ system }));
    expect(system.send).toHaveBeenCalledTimes(1);
  });

  it("keeps the message when a retry records it", async () => {
    vi.useFakeTimers();
    vi.mocked(guildSetupService.recordWelcome).mockRejectedValueOnce(new Error("blip"));
    const system = channel("system");
    const joined = join(guild({ system }));
    await vi.runAllTimersAsync();
    await joined;
    expect(system.sent.delete).not.toHaveBeenCalled();
    expect(rows.get(OTHER)?.welcome?.messageId).toBe("message-in-system");
  });

  it("keeps the message when the write landed but its answer was lost", async () => {
    vi.useFakeTimers();
    vi.mocked(guildSetupService.recordWelcome).mockImplementationOnce(async (id, message) => {
      rows.set(id, { status: "off", welcome: message });
      throw new Error("connection reset");
    });
    const system = channel("system");
    const joined = join(guild({ system }));
    await vi.runAllTimersAsync();
    await joined;
    expect(system.sent.delete).not.toHaveBeenCalled();
  });

  it("deletes a welcome it cannot record, so a later re-add shows only one", async () => {
    vi.useFakeTimers();
    const record = vi.mocked(guildSetupService.recordWelcome);
    const working = record.getMockImplementation()!;
    record.mockRejectedValue(new Error("down"));
    const system = channel("system");
    const joined = join(guild({ system }));
    await vi.runAllTimersAsync();
    await joined;
    expect(system.sent.delete).toHaveBeenCalledTimes(1);

    record.mockImplementation(working);
    await join(guild({ system }));
    expect(system.send).toHaveBeenCalledTimes(2);
  });

  it("does not post again in this process when an unrecorded welcome cannot be deleted", async () => {
    vi.useFakeTimers();
    vi.mocked(guildSetupService.recordWelcome).mockRejectedValue(new Error("down"));
    const system = channel("system");
    system.sent.delete.mockRejectedValue(new Error("gone"));
    const id = "777777777777777777";
    const joined = join(guild({ id, system }));
    await vi.runAllTimersAsync();
    await joined;
    await join(guild({ id, system }));
    expect(system.send).toHaveBeenCalledTimes(1);
  });
});

describe("refreshGuildWelcome", () => {
  const edit = vi.fn();
  const fetch = vi.fn();
  const client = { user: null, channels: { fetch } } as never;
  const welcome = { channelId: "system", messageId: "saved" };

  beforeEach(() => {
    edit.mockReset().mockResolvedValue(undefined);
    fetch.mockReset().mockResolvedValue({ isTextBased: () => true, messages: { edit } });
  });

  it("edits the saved message to its finished state, with no setup button or pings", async () => {
    rows.set(OTHER, { status: "on", welcome });
    await refreshGuildWelcome(client, OTHER);
    expect(fetch).toHaveBeenCalledWith("system");
    const [messageId, payload] = edit.mock.calls[0];
    expect(messageId).toBe("saved");
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(json(payload)).toContain("Dusk is set up");
    expect(json(payload)).toContain("guild-setup:help");
    expect(json(payload)).not.toContain("guild-setup:open");
  });

  it("says a waiting server is waiting", async () => {
    rows.set(OTHER, { status: "waitlisted", welcome });
    await refreshGuildWelcome(client, OTHER);
    expect(json(edit.mock.calls[0][1])).toContain("waiting list");
  });

  it("does not promise rosters to a waiting server without /roster", async () => {
    rows.set(OTHER, { status: "waitlisted", welcome });
    await refreshGuildWelcome(client, OTHER);
    expect(json(edit.mock.calls[0][1])).not.toMatch(/roster/i);
  });

  it("changes nothing for unfinished setup or without a saved welcome", async () => {
    rows.set(OTHER, { status: "off", welcome });
    await refreshGuildWelcome(client, OTHER);
    rows.set(OTHER, { status: "on", welcome: null });
    await refreshGuildWelcome(client, OTHER);
    expect(edit).not.toHaveBeenCalled();
  });

  it("does not throw when the message is gone", async () => {
    rows.set(OTHER, { status: "on", welcome });
    edit.mockRejectedValue(new Error("Unknown Message"));
    await expect(refreshGuildWelcome(client, OTHER)).resolves.toBeUndefined();
  });
});

describe("adding Dusk back to a turned-on server", () => {
  const edit = vi.fn();
  const rejoined = (id = OTHER) => ({
    id,
    client: { user: null, channels: { fetch: async () => ({ isTextBased: () => true, messages: { edit } }) } },
  });
  let resync: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    edit.mockReset().mockResolvedValue(undefined);
    resync = vi.spyOn(registration, "resyncAdditionalGuildCommands").mockResolvedValue(undefined);
  });

  it("updates commands and the welcome when its clans no longer fit", async () => {
    vi.spyOn(guildSetupService, "recheckCapacity").mockImplementation(async (id) => {
      rows.set(id, { status: "waitlisted", welcome: { channelId: "system", messageId: "saved" } });
      return "waitlisted";
    });
    const guild = rejoined();
    await handleGuildRejoin(guild as never);
    expect(resync).toHaveBeenCalledWith(guild);
    expect(json(edit.mock.calls[0][1])).toContain("waiting list");
  });

  it("changes nothing when it still fits", async () => {
    vi.spyOn(guildSetupService, "recheckCapacity").mockResolvedValue("on");
    await handleGuildRejoin(rejoined() as never);
    expect(resync).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it("writes nothing on a mirror runtime or with unknown platform status, and never throws", async () => {
    const recheck = vi.spyOn(guildSetupService, "recheckCapacity").mockRejectedValue(new Error("down"));
    vi.stubEnv("POLLING_MODE", "mirror");
    await handleGuildRejoin(rejoined() as never);
    vi.stubEnv("POLLING_MODE", "active");
    vi.mocked(platformGuildAccess.refresh).mockRejectedValueOnce(new Error("down"));
    await handleGuildRejoin(rejoined() as never);
    expect(recheck).not.toHaveBeenCalled();
    await expect(handleGuildRejoin(rejoined() as never)).resolves.toBeUndefined();
    expect(recheck).toHaveBeenCalledTimes(1);
  });
});

describe("What can I use now?", () => {
  async function press() {
    const interaction = { guildId: OTHER, deferReply: vi.fn(), editReply: vi.fn() };
    await handleGuildWelcomeHelp(interaction as never);
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
    return json(interaction.editReply.mock.calls[0][0]);
  }

  it("privately lists the member commands an ordinary server has, and offers setup", async () => {
    const reply = await press();
    for (const name of ["/link create", "/todo", "/remindme set", "/accounts", "/help"]) expect(reply).toContain(name);
    for (const name of ["/clan", "/roster", "/duskit", "/shop"]) expect(reply).not.toContain(name);
    expect(reply).toContain("guild-setup:open");
  });

  it("lists nothing the server does not have", async () => {
    vi.stubEnv("DUSK_PUBLIC_GUILD_COMMANDS", "false");
    const reply = await press();
    expect(reply).not.toContain("/todo");
    expect(reply).toContain("No member commands");
  });

  it.each(["off", "waitlisted"] as const)("promises no rosters to an ordinary server while %s", async (status) => {
    rows.set(OTHER, { status, welcome: null });
    expect(await press()).not.toMatch(/roster/i);
  });

  it("drops the setup button once Dusk is on", async () => {
    rows.set(OTHER, { status: "on", welcome: null });
    expect(await press()).not.toContain("guild-setup:open");
  });
});
