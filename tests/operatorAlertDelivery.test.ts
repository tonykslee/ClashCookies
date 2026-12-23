import { ChannelType, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { OperatorAlertNotSentError, sendOperatorAlert } from "../src/services/OperatorAlertDelivery";

const GUILD = "100";
const BOT = "900";
const VIEW = PermissionFlagsBits.ViewChannel;
const MANAGE = PermissionFlagsBits.ManageGuild;

type Role = { id: string; canView: boolean; manages?: boolean; botId?: string };
type MemberOverwrite = { id: string; allowView: boolean; manages?: boolean; fetchError?: unknown };

/** A private operator text channel by default: hidden from @everyone, visible to a Manage Server role and the bot. */
function fixture(options: {
  type?: ChannelType;
  guildId?: string;
  roles?: Role[];
  members?: MemberOverwrite[];
  send?: () => Promise<unknown>;
  channelId?: string | null;
} = {}) {
  const roles = options.roles ?? [
    { id: GUILD, canView: false },
    { id: "staff", canView: true, manages: true },
    { id: "bot-role", canView: true, botId: BOT },
  ];
  const members = options.members ?? [];
  const send = vi.fn(options.send ?? (async () => ({})));
  const permissions = (manages?: boolean) => new PermissionsBitField(manages ? MANAGE : 0n);
  const channel = {
    type: options.type ?? ChannelType.GuildText,
    guildId: options.guildId ?? GUILD,
    send,
    guild: {
      roles: {
        fetch: async () => new Map(roles.map((role) => [role.id, {
          id: role.id, permissions: permissions(role.manages), tags: role.botId ? { botId: role.botId } : null,
        }])),
      },
      members: {
        fetch: async (id: string) => {
          const member = members.find((entry) => entry.id === id)!;
          if (member.fetchError) throw member.fetchError;
          return { permissions: permissions(member.manages) };
        },
      },
    },
    permissionsFor: (role: { id: string }) =>
      new PermissionsBitField(roles.find((entry) => entry.id === role.id)!.canView ? VIEW : 0n),
    permissionOverwrites: {
      cache: new Map(members.map((member) => [member.id, {
        id: member.id, type: 1, allow: new PermissionsBitField(member.allowView ? VIEW : 0n),
      }])),
    },
  };
  const fetch = vi.fn(async () => channel);
  const client = { user: { id: BOT }, channels: { fetch } };
  const deliver = () => sendOperatorAlert({
    client: client as never,
    guildId: GUILD,
    getChannelId: async () => (options.channelId === undefined ? "555" : options.channelId),
    content: "rebuild held",
  });
  return { deliver, send, fetch };
}

async function expectRefused(target: ReturnType<typeof fixture>, reason: string) {
  const error = await target.deliver().then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(OperatorAlertNotSentError);
  expect((error as OperatorAlertNotSentError).reason).toBe(reason);
}

describe("operator alert delivery", () => {
  it("sends to a private text channel of the primary guild, without mentions", async () => {
    const target = fixture();
    await target.deliver();
    expect(target.send).toHaveBeenCalledWith({ content: "rebuild held", allowedMentions: { parse: [] } });
    expect(target.fetch).toHaveBeenCalledWith("555", { force: true });
  });

  it.each([
    ["is not configured", { channelId: null }, "channel_not_configured"],
    ["is in another guild", { guildId: "200" }, "channel_outside_primary_guild"],
    ["is an announcement channel", { type: ChannelType.GuildAnnouncement }, "channel_type_not_private_text"],
    ["is a public thread", { type: ChannelType.PublicThread }, "channel_type_not_private_text"],
    ["is visible to everyone", { roles: [{ id: GUILD, canView: true }] }, "role_without_manage_server_can_view"],
    ["is visible to another bot's role", { roles: [{ id: "other", canView: true, botId: "901" }] }, "role_without_manage_server_can_view"],
    ["is granted to a non-manager member", { members: [{ id: "m1", allowView: true }] }, "member_without_manage_server_can_view"],
    ["has an unverifiable member grant", { members: [{ id: "m1", allowView: true, fetchError: new Error("timeout") }] }, "channel_unverifiable"],
  ])("sends nothing when the channel %s", async (_name, options, reason) => {
    const target = fixture(options);
    await expectRefused(target, reason);
    expect(target.send).not.toHaveBeenCalled();
  });

  it("allows member grants for managers, the bot itself and members who left", async () => {
    const target = fixture({ members: [
      { id: "boss", allowView: true, manages: true },
      { id: BOT, allowView: true },
      { id: "gone", allowView: true, fetchError: Object.assign(new Error("Unknown Member"), { code: 10007 }) },
    ] });
    await target.deliver();
    expect(target.send).toHaveBeenCalledTimes(1);
  });

  it("refuses as unverifiable when the channel cannot be read", async () => {
    const target = fixture();
    target.fetch.mockRejectedValueOnce(new Error("Missing Access"));
    await expectRefused(target, "channel_unverifiable");
  });

  it("reports a send Discord rejected as not sent, and leaves an unknown outcome as it is", async () => {
    await expectRefused(fixture({ send: async () => { throw Object.assign(new Error("Missing Permissions"), { status: 403 }); } }), "send_rejected");
    const unknown = new Error("socket hang up");
    await expect(fixture({ send: async () => { throw unknown; } }).deliver()).rejects.toBe(unknown);
  });
});
