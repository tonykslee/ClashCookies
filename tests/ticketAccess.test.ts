import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findTicketChannelProblems } from "../src/services/tickets/ticketChannel";
import { SUPPLEMENTAL_LIMITS } from "../src/services/tickets/TicketLifecycleService";
import { TicketConfigError } from "../src/services/tickets/ticketValidation";
import { BOT_ID, BOT_ROLE_ID, GUILD_ID, OTHER_ROLE_ID, STAFF_ROLE_ID } from "./helpers/ticketFakes";
import { ADMIN, OPENER, STAFF, STRANGER, arrange } from "./helpers/ticketHarness";

const HELPER = "500000000000000020";
const P = PermissionFlagsBits;
const GRANTED = P.ViewChannel | P.ReadMessageHistory | P.SendMessages | P.AddReactions | P.EmbedLinks | P.AttachFiles;

afterEach(() => vi.restoreAllMocks());

/** Purpose: an opened ticket plus a member who is not staff. */
async function setup() {
  const world = await arrange();
  world.members.set(HELPER, { roleIds: [] });
  const change = (userId: string, action: "add" | "remove", kind: "user" | "role", id: string) =>
    world.lifecycle.changeAccess({
      guild: world.guild,
      userId,
      channelId: world.channel.id,
      action,
      target: { kind, id },
    });
  return { ...world, change };
}

describe("supplemental ticket access: authorization", () => {
  it("lets ticket staff and administrators add a member, and records it", async () => {
    const { change, channel, ticket } = await setup();
    await expect(change(STAFF, "add", "user", HELPER)).resolves.toEqual({ outcome: "added", number: 1 });
    await expect(change(ADMIN, "add", "user", STRANGER)).resolves.toMatchObject({ outcome: "added" });
    expect(ticket.supplementalUserIds).toEqual([HELPER, STRANGER]);
    expect(channel.permissionOverwrites.cache.get(HELPER).allow.bitfield).toBe(GRANTED);
  });

  it.each([
    ["the opener", OPENER],
    ["an outsider", STRANGER],
    ["a supplemental participant", HELPER],
  ])("refuses %s, for add and remove", async (_name, actor) => {
    const { change, channel, ticket } = await setup();
    await change(STAFF, "add", "user", HELPER);
    ticket.supplementalUserIds = [HELPER];
    for (const action of ["add", "remove"] as const) {
      await expect(change(actor, action, "user", STRANGER)).rejects.toBeInstanceOf(TicketConfigError);
    }
    expect(channel.permissionOverwrites.cache.has(STRANGER)).toBe(false);
    expect(ticket.supplementalUserIds).toEqual([HELPER]);
  });

  it("refuses to run outside the ticket's own channel", async () => {
    const { lifecycle, guild } = await setup();
    await expect(
      lifecycle.changeAccess({ guild, userId: ADMIN, channelId: "999", action: "add", target: { kind: "user", id: HELPER } }),
    ).rejects.toThrow(/own channel/);
  });
});

describe("supplemental ticket access: permission boundaries", () => {
  it("grants exactly the participant set plus reactions, with no management rights", async () => {
    const { change, channel } = await setup();
    await change(STAFF, "add", "role", OTHER_ROLE_ID);
    const { allow, deny } = channel.permissionOverwrites.cache.get(OTHER_ROLE_ID);
    expect(allow.bitfield).toBe(GRANTED);
    expect(deny.bitfield).toBe(0n);
    for (const flag of [P.ManageChannels, P.ManageRoles, P.ManageMessages, P.MentionEveryone]) {
      expect(allow.has(flag)).toBe(false);
    }
  });

  it("does not make a participant staff: claim, close and further changes stay refused", async () => {
    const { change, lifecycle, guild, ticket, request, channel } = await setup();
    await change(STAFF, "add", "user", HELPER);
    await expect(
      lifecycle.claim({ guild, ticketId: ticket.id, userId: HELPER, messageId: ticket.openingMessageId, channelId: channel.id }),
    ).rejects.toBeInstanceOf(TicketConfigError);
    await expect(lifecycle.close(request(HELPER))).rejects.toBeInstanceOf(TicketConfigError);
    expect(ticket.status).toBe("OPEN");
    expect(ticket.staffRoleIds).toEqual([STAFF_ROLE_ID]);
  });

  it.each([
    ["the opener", "add", "user", OPENER],
    ["the opener", "remove", "user", OPENER],
    ["the bot", "add", "user", BOT_ID],
    ["the bot", "remove", "user", BOT_ID],
    ["@everyone", "add", "role", GUILD_ID],
    ["@everyone", "remove", "role", GUILD_ID],
    ["a ticket staff role", "add", "role", STAFF_ROLE_ID],
    ["a ticket staff role", "remove", "role", STAFF_ROLE_ID],
    ["a bot-managed role", "add", "role", BOT_ROLE_ID],
    ["an unknown role", "add", "role", "200000000000000099"],
    ["a user not in the server", "add", "user", "500000000000000099"],
  ] as const)("rejects %s (%s)", async (_name, action, kind, id) => {
    const { change, channel, ticket } = await setup();
    const before = [...channel.permissionOverwrites.cache.keys()];
    await expect(change(STAFF, action, kind, id)).rejects.toBeInstanceOf(TicketConfigError);
    expect([...channel.permissionOverwrites.cache.keys()]).toEqual(before);
    expect(channel.permissionOverwrites.edit).not.toHaveBeenCalled();
    expect(channel.permissionOverwrites.delete).not.toHaveBeenCalled();
    expect(ticket.supplementalUserIds ?? []).toEqual([]);
  });

  it("rejects bot accounts", async () => {
    const { change, guild } = await setup();
    const fetch = guild.members.fetch;
    guild.members.fetch = vi.fn(async (input: any) =>
      input.user === HELPER ? { ...(await fetch(input.user === HELPER ? { user: STRANGER } : input)), user: { bot: true } } : fetch(input),
    );
    await expect(change(STAFF, "add", "user", HELPER)).rejects.toThrow(/Bots/);
  });

  it("caps supplemental users", async () => {
    const { change, ticket } = await setup();
    ticket.supplementalUserIds = Array.from({ length: SUPPLEMENTAL_LIMITS.users }, (_, i) => `6000000000000000${i + 10}`);
    await expect(change(STAFF, "add", "user", HELPER)).rejects.toThrow(/at most/);
  });
});

describe("supplemental ticket access: idempotence, persistence and removal", () => {
  it("is idempotent in both directions and logs each real change", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { change, channel, ticket } = await setup();
    await change(STAFF, "add", "user", HELPER);
    await expect(change(STAFF, "add", "user", HELPER)).resolves.toMatchObject({ outcome: "unchanged" });
    expect(channel.permissionOverwrites.edit).toHaveBeenCalledTimes(1);
    expect(ticket.supplementalUserIds).toEqual([HELPER]);

    await expect(change(STAFF, "remove", "user", HELPER)).resolves.toMatchObject({ outcome: "removed" });
    await expect(change(STAFF, "remove", "user", HELPER)).resolves.toMatchObject({ outcome: "unchanged" });
    expect(channel.permissionOverwrites.delete).toHaveBeenCalledTimes(1);
    expect(channel.permissionOverwrites.cache.has(HELPER)).toBe(false);
    expect(ticket.supplementalUserIds).toEqual([]);
    info.mockRestore();
  });

  it("only removes access it granted, leaving other overwrites alone", async () => {
    const { change, channel } = await setup();
    const before = [...channel.permissionOverwrites.cache.keys()];
    await expect(change(STAFF, "remove", "user", HELPER)).resolves.toMatchObject({ outcome: "unchanged" });
    await change(STAFF, "add", "role", OTHER_ROLE_ID);
    await change(STAFF, "remove", "role", OTHER_ROLE_ID);
    expect([...channel.permissionOverwrites.cache.keys()]).toEqual(before);
  });

  it("repairs the channel when an earlier add was recorded but Discord failed", async () => {
    const { change, channel, ticket } = await setup();
    channel.permissionOverwrites.edit.mockRejectedValueOnce(Object.assign(new Error("x"), { code: 50013, status: 403 }));
    await expect(change(STAFF, "add", "user", HELPER)).rejects.toThrow(/Discord refused/);
    expect(ticket.supplementalUserIds).toEqual([HELPER]);
    await expect(change(STAFF, "add", "user", HELPER)).resolves.toMatchObject({ outcome: "added" });
    expect(channel.permissionOverwrites.cache.has(HELPER)).toBe(true);
  });

  it("survives a restart: the record and channel stay, and the privacy check accepts them", async () => {
    const { change, restart, channel, ticket, guild } = await setup();
    await change(STAFF, "add", "user", HELPER);
    await change(STAFF, "add", "role", OTHER_ROLE_ID);
    await restart();
    expect(ticket).toMatchObject({ status: "OPEN", supplementalUserIds: [HELPER], supplementalRoleIds: [OTHER_ROLE_ID] });

    const check = (record: object) =>
      findTicketChannelProblems({
        guildId: GUILD_ID,
        channel,
        ticket: { id: ticket.id, openerUserId: OPENER, staffRoleIds: [STAFF_ROLE_ID], ...record },
        roles: guild.roles.cache,
        botMember: guild.members.me,
      });
    expect(check({ supplementalUserIds: [HELPER], supplementalRoleIds: [OTHER_ROLE_ID] })).toEqual([]);
    // Without the record the same overwrites are unexpected access.
    expect(check({}).join()).toContain(HELPER);
  });
});

describe("supplemental ticket access: closure", () => {
  it("refuses changes once closing has begun, for add and remove", async () => {
    const { change, ticket, channel } = await setup();
    await change(STAFF, "add", "user", HELPER);
    ticket.status = "CLOSING";
    for (const action of ["add", "remove"] as const) {
      await expect(change(STAFF, action, "user", action === "add" ? STRANGER : HELPER)).rejects.toThrow(/closing/);
    }
    expect(channel.permissionOverwrites.cache.has(STRANGER)).toBe(false);
    expect(channel.permissionOverwrites.cache.has(HELPER)).toBe(true);
  });

  it("undoes an add that raced with closure instead of leaving a writer", async () => {
    const { change, ticket, channel } = await setup();
    channel.permissionOverwrites.edit.mockImplementationOnce(async (id: string) => {
      ticket.status = "CLOSING";
      channel.permissionOverwrites.cache.set(id, { id, allow: new PermissionsBitField(GRANTED), deny: new PermissionsBitField(0n) });
    });
    await expect(change(STAFF, "add", "user", HELPER)).rejects.toThrow(/closing/);
    expect(channel.permissionOverwrites.cache.has(HELPER)).toBe(false);
  });

  it("locks supplemental participants along with everyone else, keeping them able to read", async () => {
    const { change, lifecycle, request, channel } = await setup();
    await change(STAFF, "add", "user", HELPER);
    await change(STAFF, "add", "role", OTHER_ROLE_ID);

    await lifecycle.close(request(STAFF));

    const locked = channel.permissionOverwrites.set.mock.calls[0][0] as any[];
    for (const id of [HELPER, OTHER_ROLE_ID]) {
      const entry = locked.find((overwrite) => overwrite.id === id);
      expect(BigInt(entry.deny) & P.SendMessages).toBe(P.SendMessages);
      expect(BigInt(entry.deny) & P.AddReactions).toBe(P.AddReactions);
      expect(BigInt(entry.allow) & P.SendMessages).toBe(0n);
      expect(BigInt(entry.allow) & P.ViewChannel).toBe(P.ViewChannel);
    }
  });
});
