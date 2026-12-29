import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelType, MessageFlags, PermissionsBitField, PermissionFlagsBits as P } from "discord.js";
import { Announce } from "../src/commands/Announce";
import { CommandPermissionService, getCommandTargetsFromInteraction } from "../src/services/CommandPermissionService";
import { SettingsService } from "../src/services/SettingsService";
import { guildSetupService } from "../src/services/GuildSetupService";

type Fixture = {
  action?: "template" | "local-time";
  guildId?: string | null;
  dateTime?: string;
  timezone?: string;
  role?: { id: string; mentionable: boolean; guild?: { id: string } };
  message?: string;
  reset?: boolean;
  member?: bigint[];
  bot?: bigint[];
  thread?: boolean;
};

function makeInteraction(input: Fixture = {}) {
  const guildId = input.guildId === undefined ? "100" : input.guildId;
  const channel = {
    guildId, type: input.thread ? ChannelType.PublicThread : ChannelType.GuildText,
    isThread: () => Boolean(input.thread), isSendable: () => true,
    send: vi.fn().mockResolvedValue({ url: "https://discord.com/channels/100/101/102" }),
  };
  return {
    commandName: "announce", id: "1234567890", guildId, channel,
    memberPermissions: new PermissionsBitField(input.member ?? [P.SendMessages]),
    appPermissions: new PermissionsBitField(input.bot ?? [P.SendMessages]),
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    options: {
      getSubcommand: () => input.action ?? "local-time",
      getSubcommandGroup: () => null,
      getRole: () => input.role ?? null,
      getBoolean: () => input.reset ?? null,
      getString: (name: string) => ({
        "date-time": input.dateTime ?? "2027-01-05T10:30-08:00",
        timezone: input.timezone ?? null,
        message: input.message ?? null,
      })[name] ?? null,
    },
  };
}

async function run(input: Fixture = {}) {
  const interaction = makeInteraction(input);
  await Announce.run({} as any, interaction as any, {} as any);
  return interaction;
}

const settings = new Map<string, string>();
beforeEach(() => {
  vi.restoreAllMocks();
  settings.clear();
  // A server that never used setup: every feature on.
  vi.spyOn(guildSetupService, "access").mockResolvedValue({
    turnedOn: true,
    features: new Set(["reports", "cwl", "raids", "ann", "points"]),
    clanFeatures: new Map(),
    leaderRoleId: null,
  });
  vi.spyOn(SettingsService.prototype, "get").mockImplementation(async (key) => settings.get(key) ?? null);
  vi.spyOn(SettingsService.prototype, "set").mockImplementation(async (key, value) => { settings.set(key, value); });
  vi.spyOn(SettingsService.prototype, "delete").mockImplementation(async (key) => { settings.delete(key); });
});

describe("/announce", () => {
  it("posts the exact explicit-offset timestamp once and notifies no one by default", async () => {
    const interaction = await run();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.channel.send).toHaveBeenCalledOnce();
    expect(interaction.channel.send).toHaveBeenCalledWith({
      content: "Scheduled for <t:1799173800:F>.",
      nonce: "1234567890", enforceNonce: true,
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("https://discord.com/channels/100/101/102"),
    }));
  });

  it("interprets IANA zones, including non-hour offsets, without using the server timezone", async () => {
    const interaction = await run({ dateTime: "2027-01-05 10:30", timezone: "Asia/Kathmandu" });
    expect(interaction.channel.send).toHaveBeenCalledWith(expect.objectContaining({
      content: "Scheduled for <t:1799124300:F>.",
    }));
  });

  it.each([
    ["2027-02-29 10:00", "UTC", "valid date"],
    ["2026-03-08 02:30", "America/Los_Angeles", "does not exist"],
    ["2026-11-01 01:30", "America/Los_Angeles", "occurs twice"],
    ["2026-04-05 01:45", "Australia/Lord_Howe", "occurs twice"],
    ["2027-01-05 10:30", "PST", "IANA timezone"],
    ["2027-01-05T10:30-08:00", "UTC", "not both"],
  ])("rejects invalid or ambiguous time %s", async (dateTime, timezone, expected) => {
    const interaction = await run({ dateTime, timezone });
    expect(interaction.channel.send).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining(expected) }));
  });

  it("saves and resets one template for this guild, with Manage Server checked at runtime", async () => {
    const denied = await run({ action: "template", message: "Planning call: {time}" });
    expect(denied.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Manage Server") }));
    expect(settings.size).toBe(0);
    const granted = await run({ action: "template", message: "Planning call: {time}", member: [P.ManageGuild] });
    expect(granted.channel.send).not.toHaveBeenCalled();
    const configured = await run({ guildId: "100" });
    expect(configured.channel.send).toHaveBeenCalledWith(expect.objectContaining({ content: "Planning call: <t:1799173800:F>" }));
    const anotherGuild = await run({ guildId: "200" });
    expect(anotherGuild.channel.send).toHaveBeenCalledWith(expect.objectContaining({ content: "Scheduled for <t:1799173800:F>." }));
    await run({ action: "template", reset: true, member: [P.ManageGuild] });
    expect(settings.size).toBe(0);
  });

  it.each(["@everyone {time}", "@here {time}", "<@&200> {time}", "{time} {time}", "missing marker"])(
    "rejects a template with mention syntax or a bad marker: %s", async (message) => {
      await run({ action: "template", message, member: [P.ManageGuild] });
      expect(settings.size).toBe(0);
    },
  );

  it("notifies only the explicitly chosen role when mentionable or permitted for both parties", async () => {
    for (const mentionable of [true, false]) {
      const permission = [P.SendMessages, ...(mentionable ? [] : [P.MentionEveryone])];
      const interaction = await run({ role: { id: "200", mentionable }, member: permission, bot: permission });
      expect(interaction.channel.send).toHaveBeenCalledWith({
        content: "<@&200> Scheduled for <t:1799173800:F>.",
        nonce: "1234567890", enforceNonce: true,
        allowedMentions: { parse: [], roles: ["200"], repliedUser: false },
      });
    }
  });

  it.each([
    { role: { id: "100", mentionable: true } },
    { role: { id: "200", mentionable: true, guild: { id: "101" } } },
    { role: { id: "200", mentionable: false }, member: [P.SendMessages, P.MentionEveryone] },
    { role: { id: "200", mentionable: false }, bot: [P.SendMessages, P.MentionEveryone] },
    { bot: [] },
    { member: [] },
    { guildId: null },
    { thread: true },
  ])("does not send without same-guild, send and mention authorization (case %#)", async (input) => {
    expect((await run(input)).channel.send).not.toHaveBeenCalled();
  });

  it("fails closed when settings are unavailable and never retries a failed send", async () => {
    vi.mocked(SettingsService.prototype.get).mockRejectedValueOnce(new Error("unavailable"));
    const blocked = await run();
    expect(blocked.channel.send).not.toHaveBeenCalled();

    const sendFailed = makeInteraction();
    sendFailed.channel.send.mockRejectedValue(new Error("ambiguous delivery"));
    await Announce.run({} as any, sendFailed as any, {} as any);
    expect(sendFailed.channel.send).toHaveBeenCalledOnce();
    expect(sendFailed.editReply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("Check this channel before retrying"),
    }));
  });

  it("uses the standard configurable permission dispatcher and defaults posting to administrators", async () => {
    const target = getCommandTargetsFromInteraction(makeInteraction() as any);
    expect(target).toEqual(["announce:local-time"]);
    const permission = new CommandPermissionService(new SettingsService());
    const actor = { userId: "300", guildId: "100", isAdministrator: false, roleIds: [] };
    await expect(permission.canActorUseAnyTarget(target, actor)).resolves.toBe(false);
    await expect(permission.canActorUseAnyTarget(target, { ...actor, isAdministrator: true })).resolves.toBe(true);
  });
});
