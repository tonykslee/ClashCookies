import { Collection, IntentsBitField, PermissionsBitField } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TicketCommandService } from "../src/services/tickets/TicketCommandService";
import {
  normalizeTrigger,
  parseTrigger,
  renderCommandResponse,
  validateCommandContent,
} from "../src/services/tickets/ticketCommandTemplate";
import { BOT_ID, GUILD_ID, OTHER_ROLE_ID, STAFF_ROLE_ID } from "./helpers/ticketFakes";
import { ADMIN, MINUTE, OPENER, STAFF, STRANGER, arrange, refused, uploadedHtml } from "./helpers/ticketHarness";

const HOUR = 60 * MINUTE;
const DEV = { POLLING_ENV: "dev" } as NodeJS.ProcessEnv;

/** Purpose: an open ticket with the shortcut service wired to the same lifecycle and clock. */
async function setup() {
  const ticketSetup = await arrange();
  const { db, lifecycle, channel, guild } = ticketSetup;
  const commands = new TicketCommandService(db, lifecycle, DEV);
  /** Purpose: type a message in the ticket channel. */
  const type = (content: string, userId = STAFF, extra: Record<string, unknown> = {}) =>
    commands.handleMessage({
      content,
      guild,
      channel,
      channelId: channel.id,
      author: { id: userId, bot: false },
      webhookId: null,
      ...extra,
    } as any);
  channel.send.mockClear();
  /** Purpose: everything the bot posted in the ticket since setup. */
  const posted = () => channel.send.mock.calls.map(([payload]: any[]) => payload);
  channel.send.mockImplementation(async () => ({ id: "1" }));
  return { ...ticketSetup, commands, type, posted };
}

/** Purpose: a setup with the delayed-close shortcut configured. */
async function withCloseCommand() {
  const base = await setup();
  await base.commands.save(base.guild, "!ct", { action: "delayed-close" });
  return base;
}

afterEach(() => vi.restoreAllMocks());

describe("shortcut templates", () => {
  const ticket = { openerUserId: "500", openerUsername: "al_ice", number: 7, typeLabel: "FWA Clan" };

  it("renders the existing welcome spellings with the opener, clan name and link", () => {
    const content = validateCommandContent({
      response: "{ticket.user}\n# Welcome to [{clan name}]({clan link}) {ticket.user.name}! ({user} #{number} {type})",
      clanName: "Example Clan",
      clanLink: "https://link.clashofclans.com/en?action=OpenClanProfile&tag=2QG2C08UP",
      closes: false,
    });

    expect(renderCommandResponse(content, ticket, null)).toBe(
      "<@500>\n# Welcome to [Example Clan](https://link.clashofclans.com/en?action=OpenClanProfile&tag=2QG2C08UP) al\\_ice! (<@500> #7 FWA Clan)",
    );
  });

  it("does not expand placeholders found inside a value", () => {
    expect(renderCommandResponse({ response: "{type}", clanName: null, clanLink: null }, { ...ticket, typeLabel: "{user}" }, null)).toBe("{user}");
  });

  it("leaves emoji and channel links alone", () => {
    const response = "<:crown:1334019919808954419> see https://discord.com/channels/1/2";
    expect(validateCommandContent({ response, clanName: null, clanLink: null, closes: false }).response).toBe(response);
  });

  it.each([
    ["an unknown placeholder", { response: "{owner}" }],
    ["an object property name", { response: "{constructor}" }],
    ["a missing clan name", { response: "{clan_name}" }],
    ["a missing clan link", { response: "{clan_link}" }],
    ["a non-https link", { response: "hi", clanLink: "javascript:alert(1)" }],
    ["a link that breaks out of Markdown", { response: "hi", clanLink: "https://a.example/x)[y](https://b.example" }],
    ["a close time on a reply", { response: "{close_time}" }],
    ["a response too long once filled in", { response: `${"a".repeat(1990)}{user}` }],
  ])("rejects %s", (_name, input) => {
    expect(() => validateCommandContent({ clanName: null, clanLink: null, closes: false, ...input })).toThrow();
  });

  it("accepts one-word triggers only", () => {
    expect(normalizeTrigger("WelcomeAK")).toBe("!welcomeak");
    expect(parseTrigger(" !CT ")).toBe("!ct");
    for (const text of ["ct", "!ct now", "!", "!!ct", `!${"a".repeat(40)}`]) expect(parseTrigger(text)).toBeNull();
  });
});

describe("shortcut configuration", () => {
  it("creates welcome variants that differ only in clan, and edits one without touching the other", async () => {
    const { commands, guild } = await setup();
    const response = "Welcome to {clan_name} {user}";
    await commands.save(guild, "!welcomeak", { response, clanName: "AK" });
    await commands.save(guild, "!welcomerd", { response, clanName: "RD" });

    await commands.save(guild, "!welcomeak", { clanName: "AK Reloaded" });

    expect((await commands.list(GUILD_ID)).map((command) => [command.trigger, command.clanName])).toEqual([
      ["!welcomeak", "AK Reloaded"],
      ["!welcomerd", "RD"],
    ]);
  });

  it("defaults a delayed close to three hours and keeps a chosen delay", async () => {
    const { commands, guild } = await setup();

    expect((await commands.save(guild, "!ct", { action: "delayed-close" })).closeAfterMinutes).toBe(180);
    expect((await commands.save(guild, "!ct", { closeAfterMinutes: 30 })).closeAfterMinutes).toBe(30);
    expect((await commands.save(guild, "!ct", { response: "bye" })).closeAfterMinutes).toBe(30);
    expect((await commands.save(guild, "!ct", { action: "reply" })).closeAfterMinutes).toBeNull();
  });

  it.each([
    ["a reply with no response", { clanName: "x" }],
    ["a delay on a reply", { action: "reply" as const, closeAfterMinutes: 5, response: "x" }],
    ["an impossible delay", { closeAfterMinutes: 0, response: "x" }],
    ["an unknown ticket type", { response: "x", typeKeys: ["nope"] }],
    ["a role from elsewhere", { response: "x", roleIds: ["999999999999999999"] }],
  ])("rejects %s", async (_name, patch) => {
    const { commands, guild, db } = await setup();

    await expect(commands.save(guild, "!x", patch)).rejects.toThrow();
    expect(db.tables.command).toHaveLength(0);
  });

  it("removes a command", async () => {
    const { commands, guild, type, posted } = await setup();
    await commands.save(guild, "!hi", { response: "hello" });

    await commands.remove(GUILD_ID, "hi");
    await type("!hi");

    expect(posted()).toEqual([]);
    await expect(commands.remove(GUILD_ID, "hi")).rejects.toThrow("No ticket command");
  });
});

describe("running a shortcut", () => {
  it.each([
    ["ticket staff", STAFF],
    ["an administrator", ADMIN],
  ])("replies for %s and can ping only the opener", async (_name, userId) => {
    const { commands, guild, type, posted } = await setup();
    await commands.save(guild, "!hi", { response: "Hi {user} @everyone" });

    await type("!HI", userId);

    expect(posted()).toEqual([
      { content: `Hi <@${OPENER}> @everyone`, allowedMentions: { parse: [], users: [OPENER] } },
    ]);
  });

  it.each([
    ["the opener", OPENER],
    ["an unrelated member", STRANGER],
  ])("ignores %s", async (_name, userId) => {
    const { commands, guild, type, posted } = await setup();
    await commands.save(guild, "!hi", { response: "hello" });

    await type("!hi", userId);

    expect(posted()).toEqual([]);
  });

  it("follows the command's role list in place of ticket staff", async () => {
    const { commands, guild, members, type, posted } = await setup();
    await commands.save(guild, "!hi", { response: "hello", roleIds: [OTHER_ROLE_ID] });

    await type("!hi", STAFF);
    expect(posted()).toEqual([]);

    members.set(STRANGER, { roleIds: [OTHER_ROLE_ID] });
    await type("!hi", STRANGER);
    expect(posted()).toHaveLength(1);
  });

  it("never lets a role list hand closing to someone who is not ticket staff", async () => {
    const { commands, guild, members, type, ticket, posted } = await setup();
    await commands.save(guild, "!ct", { action: "delayed-close", roleIds: [OTHER_ROLE_ID] });
    members.set(STRANGER, { roleIds: [OTHER_ROLE_ID] });

    await type("!ct", STRANGER);

    expect(ticket.closeAt).toBeNull();
    expect(posted()).toEqual([]);
  });

  it("respects the ticket type restriction", async () => {
    const { commands, guild, db, type, posted, ticket } = await setup();
    await commands.save(guild, "!hi", { response: "hello", typeKeys: ["support"] });

    await type("!hi");
    expect(posted()).toHaveLength(1);

    db.tables.command[0].typeIds = ["another-type"];
    expect(ticket.typeId).not.toBe("another-type");
    await type("!hi");
    expect(posted()).toHaveLength(1);
  });

  it.each([
    ["a bot", { author: { id: BOT_ID, bot: true } }],
    ["a webhook", { webhookId: "1" }],
    ["another channel", { channelId: "123" }],
    ["a direct message", { guild: null }],
  ])("ignores messages from %s", async (_name, extra) => {
    const { commands, guild, type, posted } = await setup();
    await commands.save(guild, "!hi", { response: "hello" });

    await type("!hi", STAFF, extra);

    expect(posted()).toEqual([]);
  });

  it("does nothing outside local development", async () => {
    const { db, lifecycle, guild, channel } = await setup();
    const find = vi.spyOn(db.ticket, "findUnique");
    const live = new TicketCommandService(db, lifecycle, { POLLING_ENV: "prod" } as NodeJS.ProcessEnv);

    await live.handleMessage({ content: "!hi", guild, channel, channelId: channel.id, author: { id: STAFF } } as any);

    expect(find).not.toHaveBeenCalled();
  });

  it("does not query anything for ordinary conversation", async () => {
    const { db, type } = await setup();
    db.ticket.findUnique.mockClear();

    await type("hello there");

    expect(db.ticket.findUnique).not.toHaveBeenCalled();
  });
});

describe("delayed closure", () => {
  it("announces the closure with a cancel button and closes after the delay, with a transcript", async () => {
    const { type, posted, ticket, channel, say, transcripts, restart } = await withCloseCommand();
    say("thanks all");
    const start = Date.now();

    await type("!ct");

    expect(ticket.status).toBe("OPEN");
    expect(ticket.closeAt.getTime() - start).toBeGreaterThan(3 * HOUR - MINUTE);
    expect(posted()[0].content).toContain("scheduled to close <t:");
    expect(posted()[0].components[0].toJSON().components[0].custom_id).toBe(`ticket:unschedule:${ticket.id}`);

    await restart(3 * HOUR - 2 * MINUTE);
    expect(channel.delete).not.toHaveBeenCalled();

    await restart(3 * MINUTE);
    expect(ticket).toMatchObject({ status: "CLOSED", closedByUserId: STAFF });
    expect(uploadedHtml(transcripts[0])).toContain("thanks all");
    expect(channel.delete).toHaveBeenCalledTimes(1);
  });

  it("keeps the original deadline when repeated", async () => {
    const { type, posted, ticket, advance } = await withCloseCommand();
    await type("!ct");
    const deadline = ticket.closeAt.getTime();
    advance(HOUR);

    await type("!ct", ADMIN);

    expect(ticket.closeAt.getTime()).toBe(deadline);
    expect(ticket.closeRequestedByUserId).toBe(STAFF);
    expect(posted()[1].content).toContain("already scheduled");
  });

  it("sets one deadline when typed twice at once", async () => {
    const { type, posted, ticket } = await withCloseCommand();

    await Promise.all([type("!ct", STAFF), type("!ct", ADMIN)]);

    expect(ticket.closeAt).not.toBeNull();
    expect(posted().filter((payload: any) => payload.content.includes("already scheduled"))).toHaveLength(1);
  });

  it("can still be cancelled if the Message Content intent is later removed", async () => {
    const { type, lifecycle, request, guild } = await withCloseCommand();
    await type("!ct");
    guild.client.options = { intents: new IntentsBitField() };

    await expect(lifecycle.cancelScheduledClose(request(STAFF))).resolves.toBe(true);
  });

  it("can be cancelled by staff, after which nothing closes", async () => {
    const { type, lifecycle, request, ticket, restart, channel } = await withCloseCommand();
    await type("!ct");

    await expect(lifecycle.cancelScheduledClose(request(STAFF))).resolves.toBe(true);
    await expect(lifecycle.cancelScheduledClose(request(STAFF))).resolves.toBe(false);
    await restart(4 * HOUR);

    expect(ticket).toMatchObject({ status: "OPEN", closeAt: null, closeRequestedByUserId: null });
    expect(channel.delete).not.toHaveBeenCalled();
  });

  it.each([
    ["the opener", OPENER],
    ["an unrelated member", STRANGER],
  ])("cannot be scheduled or cancelled by %s", async (_name, userId) => {
    const { type, lifecycle, request, ticket } = await withCloseCommand();
    await expect(lifecycle.scheduleClose({ ...request(userId), delayMinutes: 5 })).rejects.toThrow("staff");
    await type("!ct");

    await expect(lifecycle.cancelScheduledClose(request(userId))).rejects.toThrow("staff");
    expect(ticket.closeAt).not.toBeNull();
  });

  it("does not close if cancelled while the due closure is being checked", async () => {
    const { type, lifecycle, request, ticket, channel, restart } = await withCloseCommand();
    await type("!ct");
    const none = { threads: new Collection() };
    channel.threads.fetchActive.mockImplementationOnce(async () => {
      await lifecycle.cancelScheduledClose(request(STAFF));
      return none;
    });

    await restart(4 * HOUR);

    expect(ticket).toMatchObject({ status: "OPEN", closeAt: null });
    expect(channel.delete).not.toHaveBeenCalled();
  });

  it("is replaced by closing now, with one transcript", async () => {
    const { type, lifecycle, request, ticket, restart, log } = await withCloseCommand();
    await type("!ct");

    await lifecycle.close(request(OPENER));
    await restart(4 * HOUR);

    expect(ticket).toMatchObject({ status: "CLOSED", closedByUserId: OPENER });
    expect(log.send).toHaveBeenCalledTimes(1);
  });

  it("closes once when several sweeps run at the deadline", async () => {
    const { type, ticket, service, client, advance, log, channel } = await withCloseCommand();
    await type("!ct");
    advance(4 * HOUR);
    const sweeper = service();

    await Promise.all([sweeper.recoverPending(client), sweeper.recoverPending(client)]);

    expect(ticket.status).toBe("CLOSED");
    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "the transcript channel is exposed",
      (base: any) => base.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All)),
    ],
    [
      "the ticket has threads",
      (base: any) => base.channel.threads.fetchActive.mockResolvedValue({ threads: new Collection([["1", {}]]) }),
    ],
    [
      "the Message Content intent is gone",
      (base: any) => (base.guild.client.options = { intents: new IntentsBitField() }),
    ],
  ])("keeps the ticket open at the deadline if %s", async (_name, breakIt) => {
    const base = await withCloseCommand();
    await base.type("!ct");
    breakIt(base);

    await base.restart(4 * HOUR);

    expect(base.ticket).toMatchObject({ status: "OPEN", attemptCount: 1 });
    expect(base.ticket.closeAt).not.toBeNull();
    expect(base.channel.delete).not.toHaveBeenCalled();
    expect(base.log.send).not.toHaveBeenCalled();
  });

  it("stops retrying eventually, and asking again revives it", async () => {
    const { type, ticket, channel, restart } = await withCloseCommand();
    await type("!ct");
    channel.threads.fetchActive.mockResolvedValue({ threads: new Collection([["1", {}]]) });
    for (let sweep = 0; sweep < 25; sweep += 1) await restart(4 * HOUR);
    expect(ticket.attemptCount).toBe(20);

    channel.threads.fetchActive.mockResolvedValue({ threads: new Collection() });
    await type("!ct");
    await restart();

    expect(ticket.status).toBe("CLOSED");
  });

  it("schedules nothing when the ticket could not be closed", async () => {
    const { type, posted, ticket, log } = await withCloseCommand();
    log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));

    await type("!ct");

    expect(ticket.closeAt).toBeNull();
    expect(posted()[0].content).toContain("not set up safely");
  });

  it("schedules nothing when the notice cannot be posted", async () => {
    const { type, channel, ticket } = await withCloseCommand();
    channel.send.mockRejectedValueOnce(refused(50013, 403));

    await type("!ct");

    expect(ticket.closeAt).toBeNull();
  });

  it("does not run in a mirror or production runtime", async () => {
    const { type, ticket, service, client, advance, channel } = await withCloseCommand();
    await type("!ct");
    advance(4 * HOUR);

    await service({ POLLING_ENV: "dev", POLLING_MODE: "mirror" } as NodeJS.ProcessEnv).recoverPending(client);
    await service({ POLLING_ENV: "prod" } as NodeJS.ProcessEnv).recoverPending(client);

    expect(ticket.status).toBe("OPEN");
    expect(channel.delete).not.toHaveBeenCalled();
  });

  it("ignores a ticket that is already closing", async () => {
    const { type, lifecycle, request, log, posted, ticket } = await withCloseCommand();
    log.send.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.close(request(STAFF));

    await type("!ct");

    expect(posted()).toEqual([]);
    await expect(lifecycle.cancelScheduledClose(request(STAFF))).rejects.toThrow("not open");
    expect(ticket.status).toBe("CLOSING");
  });

  it("uses only the ticket's saved staff roles", async () => {
    const { type, members, ticket } = await withCloseCommand();
    members.set(STAFF, { roleIds: [OTHER_ROLE_ID] });
    expect(ticket.staffRoleIds).toEqual([STAFF_ROLE_ID]);

    await type("!ct", STAFF);

    expect(ticket.closeAt).toBeNull();
  });
});
