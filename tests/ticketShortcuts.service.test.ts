import { dozzleConsoleSink } from "../src/helper/dozzleLogger";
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
  const { request, ticket } = ticketSetup;
  /** Purpose: a cancel request aimed at the schedule currently saved, as its button would be. */
  const scheduled = (userId = STAFF, closeAt: Date = ticket.closeAt ?? new Date(0)) => ({
    ...request(userId),
    closeAt,
  });
  return { ...ticketSetup, commands, type, posted, scheduled };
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
    expect(posted()[0].components[0].toJSON().components[0].custom_id).toBe(
      `ticket:unschedule:${ticket.id}:${ticket.closeAt.getTime()}`,
    );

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
    const { type, lifecycle, scheduled, guild } = await withCloseCommand();
    await type("!ct");
    guild.client.options = { intents: new IntentsBitField() };

    await expect(lifecycle.cancelScheduledClose(scheduled(STAFF))).resolves.toBe(true);
  });

  it("can be cancelled by staff, after which nothing closes", async () => {
    const { type, lifecycle, scheduled, ticket, restart, channel } = await withCloseCommand();
    await type("!ct");
    const cancel = scheduled(STAFF);

    await expect(lifecycle.cancelScheduledClose(cancel)).resolves.toBe(true);
    await expect(lifecycle.cancelScheduledClose(cancel)).resolves.toBe(false);
    await restart(4 * HOUR);

    expect(ticket).toMatchObject({ status: "OPEN", closeAt: null, closeRequestedByUserId: null });
    expect(channel.delete).not.toHaveBeenCalled();
  });

  it.each([
    ["the opener", OPENER],
    ["an unrelated member", STRANGER],
  ])("cannot be scheduled or cancelled by %s", async (_name, userId) => {
    const { type, lifecycle, request, scheduled, ticket } = await withCloseCommand();
    await expect(lifecycle.scheduleClose({ ...request(userId), delayMinutes: 5 })).rejects.toThrow("staff");
    await type("!ct");

    await expect(lifecycle.cancelScheduledClose(scheduled(userId))).rejects.toThrow("staff");
    expect(ticket.closeAt).not.toBeNull();
  });

  it("does not close if cancelled while the due closure is being checked", async () => {
    const { type, lifecycle, scheduled, ticket, channel, restart } = await withCloseCommand();
    await type("!ct");
    const none = { threads: new Collection() };
    channel.threads.fetchActive.mockImplementationOnce(async () => {
      await lifecycle.cancelScheduledClose(scheduled(STAFF));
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
    const { type, lifecycle, request, scheduled, log, posted, ticket } = await withCloseCommand();
    log.send.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.close(request(STAFF));

    await type("!ct");

    expect(posted()).toEqual([]);
    await expect(lifecycle.cancelScheduledClose(scheduled(STAFF))).rejects.toThrow("not open");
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

/** Purpose: the custom id of the cancel button on a posted notice. */
function buttonOf(payload: any): string {
  return payload.components[0].toJSON().components[0].custom_id;
}

describe("a closure nobody was told about", () => {
  /** Purpose: assert the schedule was dropped, nothing closed and the ticket was told why. */
  function expectDropped(base: Awaited<ReturnType<typeof withCloseCommand>>) {
    expect(base.ticket).toMatchObject({ status: "OPEN", closeAt: null, closeRequestedByUserId: null });
    expect(base.channel.delete).not.toHaveBeenCalled();
    expect(base.log.send).not.toHaveBeenCalled();
    expect(base.posted().at(-1).content).toContain("was never confirmed");
  }

  it("never runs after a crash between saving the deadline and posting the notice", async () => {
    const base = await withCloseCommand();
    // What the database holds if the process dies right after scheduling.
    await base.lifecycle.scheduleClose({ ...base.request(STAFF), delayMinutes: 180 });

    await base.restart(4 * HOUR);
    await base.restart();

    expectDropped(base);
    expect(base.posted()).toHaveLength(1);
  });

  it("never runs if the posted notice could not be recorded", async () => {
    const base = await withCloseCommand();
    const write = base.db.ticket.updateMany.getMockImplementation();
    base.db.ticket.updateMany.mockImplementation(async (args: any) => {
      if (args.data.closeNoticeMessageId) throw new Error("database went away");
      return write(args);
    });
    await base.type("!ct").catch(() => undefined);
    base.db.ticket.updateMany.mockImplementation(write);

    await base.restart(4 * HOUR);

    expectDropped(base);
  });

  it("is confirmed by asking again, keeping the original deadline", async () => {
    const base = await withCloseCommand();
    await base.lifecycle.scheduleClose({ ...base.request(STAFF), delayMinutes: 180 });
    const deadline = base.ticket.closeAt.getTime();
    base.advance(HOUR);

    await base.type("!ct");

    expect(base.ticket.closeAt.getTime()).toBe(deadline);
    expect(base.ticket.closeNoticeMessageId).toBe("1");
    await base.restart(3 * HOUR);
    expect(base.ticket.status).toBe("CLOSED");
  });
});

describe("cancelling one particular schedule", () => {
  it("ignores the button of a schedule that has been replaced", async () => {
    const { type, lifecycle, scheduled, ticket, advance, posted } = await withCloseCommand();
    await type("!ct");
    const old = scheduled(STAFF);
    await lifecycle.cancelScheduledClose(old);
    advance(MINUTE);
    await type("!ct");
    const replacement = ticket.closeAt.getTime();

    await expect(lifecycle.cancelScheduledClose(old)).resolves.toBe(false);

    expect(ticket.closeAt.getTime()).toBe(replacement);
    expect(buttonOf(posted()[0])).not.toBe(buttonOf(posted()[1]));
  });

  it("does not let an older failed notice cancel the replacement", async () => {
    const { type, lifecycle, scheduled, ticket, channel, advance } = await withCloseCommand();
    let replacement = 0;
    channel.send.mockImplementationOnce(async () => {
      // While the first notice is still in flight, staff cancel and schedule again.
      await lifecycle.cancelScheduledClose(scheduled(ADMIN));
      advance(MINUTE);
      await type("!ct", ADMIN);
      replacement = ticket.closeAt.getTime();
      throw refused(50013, 403);
    });

    await type("!ct");

    expect(ticket.closeAt?.getTime()).toBe(replacement);
    expect(ticket.closeNoticeMessageId).not.toBeNull();
  });

  it("keeps a schedule that a second notice has already announced", async () => {
    const { type, ticket, channel } = await withCloseCommand();
    channel.send.mockImplementationOnce(async () => {
      await type("!ct", ADMIN);
      throw refused(50013, 403);
    });

    await type("!ct");

    expect(ticket.closeAt).not.toBeNull();
  });

  it("does not close on an old deadline replaced while the sweep was checking it", async () => {
    const { type, lifecycle, scheduled, ticket, channel, restart } = await withCloseCommand();
    await type("!ct");
    channel.threads.fetchActive.mockImplementationOnce(async () => {
      await lifecycle.cancelScheduledClose(scheduled(STAFF));
      await type("!ct");
      return { threads: new Collection() };
    });

    await restart(4 * HOUR);

    expect(ticket.status).toBe("OPEN");
    expect(ticket.closeAt).not.toBeNull();
    expect(channel.delete).not.toHaveBeenCalled();
  });
});

describe("a blocked scheduled closure", () => {
  const THREADS = { threads: new Collection([["1", {}]]) };
  const NONE = { threads: new Collection() };
  const notices = (payloads: any[]) => payloads.filter((payload) => payload.content.includes("could not close"));

  /** Purpose: a scheduled ticket that cannot be closed because it has a thread. */
  async function blocked() {
    const base = await withCloseCommand();
    await base.type("!ct");
    base.channel.threads.fetchActive.mockResolvedValue(THREADS);
    return base;
  }

  it("says so in the ticket once, however often it is retried", async () => {
    const { restart, posted, ticket } = await blocked();

    for (let sweep = 0; sweep < 25; sweep += 1) await restart(4 * HOUR);

    expect(notices(posted())).toHaveLength(1);
    const [notice] = notices(posted());
    expect(notice.content).toContain("has threads");
    expect(notice.allowedMentions).toEqual({ parse: [] });
    expect(buttonOf(notice)).toBe(`ticket:unschedule:${ticket.id}:${ticket.closeAt.getTime()}`);
  });

  it("does not blame a replacement schedule for the old one's failure", async () => {
    const { type, lifecycle, scheduled, restart, posted, channel, ticket } = await withCloseCommand();
    await type("!ct");
    channel.threads.fetchActive.mockImplementationOnce(async () => {
      await lifecycle.cancelScheduledClose(scheduled(STAFF));
      await type("!ct");
      return THREADS;
    });

    await restart(4 * HOUR);

    expect(notices(posted())).toHaveLength(0);
    expect(ticket.closeAt).not.toBeNull();
    expect(ticket.closeBlockedNoticeAt).toBeNull();
  });

  it("does not repeat the notice when asked again", async () => {
    const { restart, type, posted, channel } = await blocked();
    await restart(4 * HOUR);
    channel.threads.fetchActive.mockResolvedValue(NONE);
    await type("!ct");
    channel.threads.fetchActive.mockResolvedValue(THREADS);

    await restart();

    expect(notices(posted())).toHaveLength(1);
  });

  it("tries the notice again if it could not be posted", async () => {
    const { restart, posted, channel } = await blocked();
    channel.send.mockRejectedValueOnce(refused(50013, 403));

    await restart(4 * HOUR);
    await restart();
    await restart();

    expect(notices(posted())).toHaveLength(2);
  });

  it("says so when the block is only found while archiving", async () => {
    const { type, restart, posted, say, ticket } = await withCloseCommand();
    await type("!ct");
    for (let index = 0; index < 5000; index += 1) say("x");

    await restart(4 * HOUR);
    await restart();

    expect(ticket.status).toBe("CLOSING");
    expect(notices(posted())).toHaveLength(1);
    expect(notices(posted())[0].content).toContain("too large");
  });
});

describe("ticket error logs", () => {
  const SECRET = "my private war base notes";

  /** Purpose: capture everything the logger writes. */
  function captureLogs(): string[] {
    const output: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(dozzleConsoleSink, method).mockImplementation((...args) => void output.push(args.map(String).join(" ")));
    }
    return output;
  }

  /** Purpose: a Discord-style failure that echoes message text in every field it has. */
  const leaky = () =>
    Object.assign(new Error(`Invalid Form Body: ${SECRET}`), {
      code: 50035,
      status: 400,
      requestBody: { json: { content: SECRET } },
      response: { status: 400, data: { message: SECRET } },
    });

  it("records a code, not the content, when a notice fails", async () => {
    const output = captureLogs();
    const { type, channel } = await withCloseCommand();
    channel.send.mockRejectedValueOnce(leaky());

    await type("!ct");

    expect(output.join("\n")).toContain("code=50035");
    expect(output.join("\n")).not.toContain(SECRET);
  });

  it("records a code, not the content, when the sweep fails", async () => {
    const output = captureLogs();
    const { type, channel, restart } = await withCloseCommand();
    await type("!ct");
    channel.threads.fetchActive.mockResolvedValue({ threads: new Collection([["1", {}]]) });
    channel.send.mockRejectedValue(leaky());
    channel.permissionsFor.mockImplementationOnce(() => {
      throw leaky();
    });

    await restart(4 * HOUR);

    expect(output.join("\n")).toContain("code=50035");
    expect(output.join("\n")).not.toContain(SECRET);
  });
});

describe("ticket command argument parsing", () => {
  it("splits a trigger from its arguments and keeps trigger validation", async () => {
    const t = await import("../src/services/tickets/ticketCommandTemplate");
    expect(t.parseInvocation("  !CT   2h ")).toEqual({ trigger: "!ct", args: ["2h"] });
    expect(t.parseInvocation("!ct")).toEqual({ trigger: "!ct", args: [] });
    expect(t.parseInvocation("hello !ct")).toBeNull();
    expect(t.parseInvocation("!")).toBeNull();
  });

  it("accepts only whole m/h durations from one minute to seven days", async () => {
    const t = await import("../src/services/tickets/ticketCommandTemplate");
    expect(t.parseCloseDuration("1m")).toBe(1);
    expect(t.parseCloseDuration("2H")).toBe(120);
    expect(t.parseCloseDuration("168h")).toBe(10080);
    for (const bad of ["0m", "10081m", "169h", "1.5h", "-1m", "5", "h", "5d", "", "1e3m"]) {
      expect(t.parseCloseDuration(bad)).toBeNull();
    }
  });
});
