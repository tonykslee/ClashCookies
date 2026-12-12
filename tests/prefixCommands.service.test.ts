import { Collection } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPermissionService, COMMAND_PERMISSION_TARGETS } from "../src/services/CommandPermissionService";
import { emojiResolverService } from "../src/services/emoji/EmojiResolverService";
import { PrefixAuditService, formatPrefixAuditLine } from "../src/services/prefix/PrefixAuditService";
import { PrefixCommandService } from "../src/services/prefix/PrefixCommandService";
import { parsePrefixCommand } from "../src/services/prefix/prefixParser";
import { TicketCommandService } from "../src/services/tickets/TicketCommandService";
import { TicketConfigError } from "../src/services/tickets/ticketValidation";
import { GUILD_ID, OTHER_ROLE_ID, STAFF_ROLE_ID } from "./helpers/ticketFakes";
import { ADMIN, OPENER, STAFF, STRANGER, arrange } from "./helpers/ticketHarness";

const DEV = { POLLING_ENV: "dev" } as NodeJS.ProcessEnv;
const MAIL_CHANNEL = "600000000000000001";
const ORDINARY_CHANNEL = "600000000000000002";
const LINK_TH18 = "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3AAAAA";
const RR = { tag: "#2QG2C08UP", name: "Rising Dawn", shortName: "RR", mailChannelId: MAIL_CHANNEL };
const WELCOME =
  "{ticket.user}\n# :risingdawn: Welcome to [{clan name}]({clan link}) {ticket.user.name}!\n\nSee {RR mail channel}.";

/** Purpose: an in-memory settings store behind the real permission service. */
function fakeSettings() {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => void values.set(key, value)),
    delete: vi.fn(async (key: string) => void values.delete(key)),
  } as any;
}

/** Purpose: serve the subset of tracked-clan filters the router uses. */
function fakeClans(rows: Array<Record<string, any>>) {
  return {
    findMany: vi.fn(async (args: any) => {
      const short = args?.where?.shortName;
      return rows.filter((row) => {
        if (short?.equals) return String(row.shortName ?? "").toLowerCase() === String(short.equals).toLowerCase();
        if (short && "not" in short) return row.shortName !== null;
        return true;
      });
    }),
  };
}

async function setup(options: { clans?: Array<Record<string, any>>; env?: NodeJS.ProcessEnv } = {}) {
  const base = await arrange();
  const { db, guild, lifecycle, channel } = base;
  guild.channelMap[MAIL_CHANNEL] = { id: MAIL_CHANNEL, guildId: GUILD_ID } as any;
  guild.channelMap[ORDINARY_CHANNEL] = { id: ORDINARY_CHANNEL, guildId: GUILD_ID } as any;
  const tickets = new TicketCommandService(db, lifecycle, DEV);
  const permissions = new CommandPermissionService(fakeSettings());
  const findCanonical = vi.fn(async ({ townhall }: { townhall: number }) =>
    townhall === 18 ? { layoutRecord: { layoutLink: LINK_TH18 } } : null,
  );
  const events: any[] = [];
  const audit = { record: vi.fn(async (_guild: any, event: any) => void events.push(event)) };
  const clans = fakeClans(options.clans ?? [RR]);
  const service = new PrefixCommandService(
    { trackedClan: clans, ticket: db.ticket } as any,
    tickets,
    permissions,
    { findCanonical } as any,
    audit,
    options.env ?? DEV,
  );
  channel.send.mockReset();
  channel.send.mockImplementation(async () => ({ id: "1" }));
  const ordinary = { id: ORDINARY_CHANNEL, send: vi.fn(async () => ({ id: "2" })) };
  /** Purpose: type a message in the ticket (or another) channel. */
  const type = async (content: string, userId = STAFF, extra: Record<string, any> = {}) => {
    const target = extra.channel ?? channel;
    const message: any = {
      content,
      guild,
      channel: target,
      channelId: target.id,
      author: { id: userId, bot: false },
      webhookId: null,
      client: {},
      delete: vi.fn(async () => undefined),
      ...extra,
    };
    await service.handleMessage(message);
    return message;
  };
  const sent = (target: any = channel) => target.send.mock.calls.map(([payload]: any[]) => payload);
  const welcomeTemplate = () => tickets.save(guild, "welcome", { response: WELCOME });
  return { ...base, tickets, permissions, findCanonical, events, audit, clans, service, ordinary, type, sent, welcomeTemplate };
}

afterEach(() => vi.restoreAllMocks());

describe("prefix parsing", () => {
  it.each([
    ["!th10", { kind: "layout", townhall: 10 }],
    ["!th19", { kind: "layout", townhall: 19 }],
    ["  !th15  ", { kind: "layout", townhall: 15 }],
    ["!help", { kind: "help" }],
    ["!welcomeRR", { kind: "welcome", abbreviation: "RR" }],
    ["!rr", { kind: "clan", token: "rr" }],
    ["!rd2", { kind: "clan", token: "rd2" }],
  ])("recognizes %s", (content, expected) => {
    expect(parsePrefixCommand(content)).toMatchObject(expected);
  });

  it.each(["!th9", "!th20", "!th1", "!TH10", "!Th10", "!HELP", "!Help", "!welcomerr", "!Welcomerr", "!welcomeRR extra", "!RR", "!welcome", "!welcomerr2", "th10", "hello !th10", "!", "!!rr", "!r r", ""])(
    "ignores %s",
    (content) => {
      expect(parsePrefixCommand(content)).toBeNull();
    },
  );
});

describe("permission targets", () => {
  it("exposes the stable prefix families through the shared /permission list", () => {
    for (const target of ["prefix:layout", "prefix:clan", "prefix:welcome", "prefix:help", "prefix:ticket"]) {
      expect(COMMAND_PERMISSION_TARGETS).toContain(target);
    }
  });

  it("defaults layout and clan to administrators, the rest to everyone, and honors admin bypass", async () => {
    const permissions = new CommandPermissionService(fakeSettings());
    const member = { userId: "1", guildId: GUILD_ID, isAdministrator: false, roleIds: [STAFF_ROLE_ID] };
    expect(await permissions.canActorUseAnyTarget(["prefix:layout"], member)).toBe(false);
    expect(await permissions.canActorUseAnyTarget(["prefix:clan"], member)).toBe(false);
    for (const target of ["prefix:welcome", "prefix:help", "prefix:ticket"]) {
      expect(await permissions.canActorUseAnyTarget([target], member)).toBe(true);
    }
    expect(await permissions.canActorUseAnyTarget(["prefix:layout"], { ...member, isAdministrator: true })).toBe(true);
  });

  it("grants, removes and excludes through the existing add/remove mutations", async () => {
    const permissions = new CommandPermissionService(fakeSettings());
    const member = { userId: "1", guildId: GUILD_ID, isAdministrator: false, roleIds: [STAFF_ROLE_ID] };
    await permissions.addRoleAccess("prefix:layout", STAFF_ROLE_ID, GUILD_ID);
    expect(await permissions.canActorUseAnyTarget(["prefix:layout"], member)).toBe(true);
    await permissions.removeRoleAccess("prefix:layout", STAFF_ROLE_ID, GUILD_ID);
    expect(await permissions.canActorUseAnyTarget(["prefix:layout"], member)).toBe(false);
    await permissions.removeRoleAccess("prefix:help", STAFF_ROLE_ID, GUILD_ID);
    expect(await permissions.canActorUseAnyTarget(["prefix:help"], member)).toBe(false);
  });
});

describe("ignored input", () => {
  it("ignores ordinary chat, bots, webhooks, DMs and a mirror runtime before any lookup", async () => {
    const { type, findCanonical, clans, db } = await setup();
    const lookup = vi.spyOn(db.ticket, "findUnique");
    await type("hello there");
    await type("th10 please");
    await type("!th10", ADMIN, { author: { id: ADMIN, bot: true } });
    await type("!th10", ADMIN, { webhookId: "99" });
    await type("!th10", ADMIN, { guild: null });
    expect(findCanonical).not.toHaveBeenCalled();
    expect(clans.findMany).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();

    const mirror = await setup({ env: { POLLING_ENV: "dev", POLLING_MODE: "mirror" } as NodeJS.ProcessEnv });
    await mirror.type("!th18", ADMIN);
    expect(mirror.sent()).toEqual([]);
    expect(mirror.events).toEqual([]);
  });
});

describe("!th layouts", () => {
  it("posts only the angle-bracketed canonical RISINGDAWN link, read-only", async () => {
    const { type, sent, findCanonical, events } = await setup();
    await type("!th18", ADMIN);
    expect(sent()).toEqual([{ content: `<${LINK_TH18}>`, allowedMentions: { parse: [] } }]);
    expect(findCanonical).toHaveBeenCalledWith({ townhall: 18, type: "RISINGDAWN" });
    expect(events).toEqual([expect.objectContaining({ family: "layout", trigger: "!th18", outcome: "success", reason: "ok", actorId: ADMIN })]);
  });

  it("works in an ordinary channel and returns the new link after the canonical layout changes", async () => {
    const { type, sent, findCanonical, ordinary } = await setup();
    await type("!th18", ADMIN, { channel: ordinary });
    findCanonical.mockResolvedValueOnce({ layoutRecord: { layoutLink: "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3ABBBB" } } as any);
    await type("!th18", ADMIN, { channel: ordinary });
    expect(sent(ordinary).map((payload: any) => payload.content)).toEqual([
      `<${LINK_TH18}>`,
      "<https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3ABBBB>",
    ]);
  });

  it("reports a missing canonical layout without falling back to another link", async () => {
    const { type, sent, events } = await setup();
    await type("!th12", ADMIN);
    expect(sent()[0].content).toBe("No RISINGDAWN layout is set for TH12 yet.");
    expect(events[0]).toMatchObject({ outcome: "failure", reason: "no_layout" });
  });

  it("rejects wrong casing and unsupported Town Halls without a reply or audit", async () => {
    const { type, sent, events } = await setup();
    for (const content of ["!TH18", "!th9", "!th20", "! th18"]) await type(content, ADMIN);
    expect(sent()).toEqual([]);
    expect(events).toEqual([]);
  });

  it("is denied silently but audited for non-administrators until granted, then works again after removal", async () => {
    const { type, sent, events, permissions } = await setup();
    await type("!th18", STAFF);
    expect(sent()).toEqual([]);
    expect(events[0]).toMatchObject({ outcome: "denied", reason: "policy", actorId: STAFF });
    await permissions.addRoleAccess("prefix:layout", STAFF_ROLE_ID, GUILD_ID);
    await type("!th18", STAFF);
    expect(sent()).toHaveLength(1);
    await permissions.removeRoleAccess("prefix:layout", STAFF_ROLE_ID, GUILD_ID);
    await type("!th18", STAFF);
    expect(sent()).toHaveLength(1);
  });

  it("audits a failed delivery without retrying", async () => {
    const { type, channel, events } = await setup();
    channel.send.mockRejectedValue(Object.assign(new Error("no"), { code: 50013 }));
    await type("!th18", ADMIN);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ outcome: "failure", reason: "send_failed" });
  });
});

describe("clan shortcuts", () => {
  it("posts only the angle-bracketed clan link, following the configured short name", async () => {
    const { type, sent, events } = await setup({ clans: [{ ...RR, shortName: "Rd2", tag: "#PQL0289" }] });
    await type("!rd2", ADMIN);
    await type("!rr", ADMIN);
    expect(sent()).toEqual([
      { content: "<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=PQL0289>", allowedMentions: { parse: [] } },
    ]);
    expect(events).toHaveLength(1);
  });

  it("ignores unknown names and wrong casing silently", async () => {
    const { type, sent, events } = await setup();
    await type("!zz", ADMIN);
    await type("!RR", ADMIN);
    await type("!Rr", ADMIN);
    expect(sent()).toEqual([]);
    expect(events).toEqual([]);
  });

  it("refuses an ambiguous abbreviation to an authorized invoker and never guesses", async () => {
    const { type, sent, events } = await setup({ clans: [RR, { ...RR, tag: "#OTHER1", name: "Other" }] });
    await type("!rr", ADMIN);
    expect(sent()[0].content).toContain("More than one tracked clan");
    expect(sent()[0].content).not.toContain("OpenClanProfile");
    expect(events[0]).toMatchObject({ outcome: "failure", reason: "ambiguous" });
  });

  it("never lets a clan answer to a reserved command", async () => {
    const { type, sent } = await setup({ clans: [{ ...RR, shortName: "help" }, { ...RR, shortName: "th12" }] });
    await type("!th12", ADMIN);
    expect(sent()[0].content).toBe("No RISINGDAWN layout is set for TH12 yet.");
  });

  it("yields to a configured ticket command inside a ticket and reports the conflict elsewhere", async () => {
    const { type, sent, tickets, guild, ordinary } = await setup();
    await tickets.save(guild, "!rr", { response: "custom reply" });
    await type("!rr", STAFF);
    expect(sent().map((payload: any) => payload.content)).toEqual(["custom reply"]);
    await type("!rr", ADMIN, { channel: ordinary });
    expect(sent(ordinary)[0].content).toContain("also a ticket command");
  });

  it("is denied for non-administrators by default", async () => {
    const { type, sent, events } = await setup();
    await type("!rr", STAFF);
    expect(sent()).toEqual([]);
    expect(events[0]).toMatchObject({ family: "clan", outcome: "denied" });
  });
});

describe("!welcome", () => {
  it("posts the guild template with the opener, clan and mail channel, pings only the opener, then removes the command", async () => {
    const { type, sent, welcomeTemplate, events, channel } = await setup();
    await welcomeTemplate();
    const order: string[] = [];
    channel.send.mockImplementation(async () => void order.push("send"));
    const message = await type("!welcomeRR", STAFF, { delete: vi.fn(async () => void order.push("delete")) });
    expect(order).toEqual(["send", "delete"]);
    const [payload] = sent();
    expect(payload.content).toBe(
      `<@${OPENER}>\n# :risingdawn: Welcome to [Rising Dawn](https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP) alice!\n\nSee <#${MAIL_CHANNEL}>.`,
    );
    expect(payload.allowedMentions).toEqual({ parse: [], users: [OPENER] });
    expect(message.delete).toHaveBeenCalledTimes(1);
    expect(events).toEqual([expect.objectContaining({ family: "welcome", trigger: "!welcomeRR", outcome: "success", reason: "ok" })]);
  });

  it("expands application emoji shortcodes through the shared resolver", async () => {
    const { type, sent, welcomeTemplate } = await setup();
    await welcomeTemplate();
    vi.spyOn(emojiResolverService, "replaceShortcodes").mockImplementation(async (_c, text) => text.replace(":risingdawn:", "<:risingdawn:123456789012345678>"));
    await type("!welcomeRR", STAFF);
    expect(sent()[0].content).toContain("# <:risingdawn:123456789012345678> Welcome to");
  });

  it("keeps the plain text when the emoji inventory is unavailable", async () => {
    const { type, sent, welcomeTemplate } = await setup();
    await welcomeTemplate();
    vi.spyOn(emojiResolverService, "replaceShortcodes").mockRejectedValue(new Error("down"));
    await type("!welcomeRR", STAFF);
    expect(sent()[0].content).toContain("# :risingdawn: Welcome to");
  });

  it("sends before deleting, and keeps the invocation when sending fails", async () => {
    const { type, channel, welcomeTemplate, events } = await setup();
    await welcomeTemplate();
    channel.send.mockRejectedValue(Object.assign(new Error("no"), { code: 50013 }));
    const message = await type("!welcomeRR", STAFF);
    expect(message.delete).not.toHaveBeenCalled();
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ outcome: "failure", reason: "send_failed" });
  });

  it("reports a failed delete without posting a second welcome", async () => {
    const { type, channel, welcomeTemplate, events } = await setup();
    await welcomeTemplate();
    const message = await type("!welcomeRR", STAFF, { delete: vi.fn(async () => Promise.reject(Object.assign(new Error("no"), { code: 50013 }))) });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(message.delete).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ outcome: "partial", reason: "delete_failed" });
  });

  it("lets administrators use it and never deletes ordinary or failed invocations", async () => {
    const { type, channel, welcomeTemplate, ordinary, events } = await setup();
    await welcomeTemplate();
    const wrongCase = await type("!welcomerr", STAFF);
    const elsewhere = await type("!welcomeRR", STAFF, { channel: ordinary });
    const stranger = await type("!welcomeRR", STRANGER);
    const unknownClan = await type("!welcomeZZ", STAFF);
    expect([wrongCase, elsewhere, stranger, unknownClan].every((message) => message.delete.mock.calls.length === 0)).toBe(true);
    expect(channel.send).not.toHaveBeenCalled();
    expect(ordinary.send).not.toHaveBeenCalled();
    expect(events.map((event) => event.reason)).toEqual(["not_open_ticket", "not_staff"]);
    await type("!welcomeRR", ADMIN);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("is refused in a ticket that is no longer open", async () => {
    const { type, channel, ticket, welcomeTemplate, events } = await setup();
    await welcomeTemplate();
    ticket.status = "CLOSING";
    const message = await type("!welcomeRR", ADMIN);
    expect(channel.send).not.toHaveBeenCalled();
    expect(message.delete).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ outcome: "denied", reason: "not_open_ticket" });
  });

  it("is off wherever tickets are disabled", async () => {
    const { type, channel, welcomeTemplate } = await setup({ env: { POLLING_ENV: "prod" } as NodeJS.ProcessEnv });
    await welcomeTemplate();
    await type("!welcomeRR", ADMIN);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("applies the central policy on top of the ticket staff gate", async () => {
    const { type, channel, welcomeTemplate, permissions, events } = await setup();
    await welcomeTemplate();
    await permissions.removeRoleAccess("prefix:welcome", STAFF_ROLE_ID, GUILD_ID);
    await type("!welcomeRR", STAFF);
    expect(channel.send).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ outcome: "denied", reason: "policy" });
    // A grant never turns a non-staff member into ticket staff.
    await permissions.addRoleAccess("prefix:welcome", OTHER_ROLE_ID, GUILD_ID);
    await type("!welcomeRR", STRANGER);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it.each([
    ["no template configured", async () => undefined, "no_template", "/ticket command set trigger:welcome"],
    [
      "a clan without a mail channel",
      async (s: any) => {
        await s.welcomeTemplate();
        s.clanRows[0].mailChannelId = null;
      },
      "no_mail_channel",
      "/clan configure",
    ],
    [
      "a mail channel from another server",
      async (s: any) => {
        await s.welcomeTemplate();
        s.clanRows[0].mailChannelId = "999999999999999999";
      },
      "no_mail_channel",
      "/clan configure",
    ],
  ])("explains %s to the staff member without deleting their command", async (_name, prepare, reason, hint) => {
    const clanRows = [{ ...RR }];
    const context = await setup({ clans: clanRows });
    await prepare({ ...context, clanRows });
    const message = await context.type("!welcomeRR", STAFF);
    expect(context.sent()[0].content).toContain(hint);
    expect(context.sent()[0].allowedMentions).toEqual({ parse: [] });
    expect(message.delete).not.toHaveBeenCalled();
    expect(context.events.at(-1)).toMatchObject({ outcome: "failure", reason });
  });

  it("refuses an ambiguous abbreviation", async () => {
    const { type, channel, welcomeTemplate, sent } = await setup({ clans: [RR, { ...RR, tag: "#OTHER1" }] });
    await welcomeTemplate();
    await type("!welcomeRR", STAFF);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(sent()[0].content).toContain("More than one tracked clan");
  });

  it("validates and stores the template through the ticket command mechanism", async () => {
    const { tickets, guild } = await setup();
    const saved = await tickets.save(guild, "welcome", { response: WELCOME });
    expect(saved).toMatchObject({ trigger: "!welcome", closeAfterMinutes: null, clanName: null, clanLink: null });
    await expect(tickets.save(guild, "welcome", { response: "{mail_channel}", clanName: "X" })).rejects.toThrow(TicketConfigError);
    await expect(tickets.save(guild, "welcome", { action: "delayed-close" })).rejects.toThrow("cannot close");
    await expect(tickets.save(guild, "other", { response: "see {RR mail channel}" })).rejects.toThrow("welcome template");
  });
});

describe("custom ticket commands", () => {
  it("never runs the stored welcome template as a shortcut", async () => {
    const { type, channel, welcomeTemplate } = await setup();
    await welcomeTemplate();
    await type("!welcome", STAFF);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("rejects new custom commands that collide with built-ins, while old ones keep working", async () => {
    const { tickets, guild } = await setup();
    await expect(tickets.save(guild, "!help", { response: "x" })).rejects.toThrow("built-in");
    await expect(tickets.save(guild, "th12", { response: "x" })).rejects.toThrow("built-in");
  });

  it("audits success, denial and failure, and leaves existing behavior intact", async () => {
    const { type, sent, tickets, guild, events, channel } = await setup();
    await tickets.save(guild, "!hi", { response: "hello {user}", roleIds: [] });
    await type("!hi", STAFF);
    await type("!HI", STAFF);
    await type("!hi", STRANGER);
    expect(sent().map((payload: any) => payload.content)).toEqual([`hello <@${OPENER}>`, `hello <@${OPENER}>`]);
    expect(events.map((event) => [event.family, event.trigger, event.outcome, event.reason])).toEqual([
      ["ticket", "!hi", "success", "ok"],
      ["ticket", "!hi", "success", "ok"],
      ["ticket", "!hi", "denied", "not_allowed"],
    ]);
    channel.send.mockRejectedValue(Object.assign(new Error("no"), { code: 50013 }));
    await expect(type("!hi", STAFF)).rejects.toThrow();
    expect(events.at(-1)).toMatchObject({ outcome: "failure", reason: "error" });
  });

  it("lets /permission narrow ticket commands but never widen their own role rules", async () => {
    const { type, sent, tickets, guild, permissions, events } = await setup();
    await tickets.save(guild, "!hi", { response: "hello" });
    await permissions.removeRoleAccess("prefix:ticket", STAFF_ROLE_ID, GUILD_ID);
    await type("!hi", STAFF);
    expect(sent()).toEqual([]);
    expect(events[0]).toMatchObject({ outcome: "denied", reason: "policy" });
    await permissions.addRoleAccess("prefix:ticket", STAFF_ROLE_ID, GUILD_ID);
    await type("!hi", STAFF);
    expect(sent()).toHaveLength(1);
    await permissions.addRoleAccess("prefix:ticket", OTHER_ROLE_ID, GUILD_ID);
    await type("!hi", STRANGER);
    expect(sent()).toHaveLength(1);
  });

  it("keeps the delayed-close staff gate and runs it only after the central policy allows it", async () => {
    const { type, tickets, guild, channel, permissions, ticket } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!ct", STRANGER);
    expect(ticket.closeAt).toBeNull();
    await permissions.removeRoleAccess("prefix:ticket", STAFF_ROLE_ID, GUILD_ID);
    await type("!ct", STAFF);
    expect(ticket.closeAt).toBeNull();
    expect(channel.send).not.toHaveBeenCalled();
    await permissions.addRoleAccess("prefix:ticket", STAFF_ROLE_ID, GUILD_ID);
    await type("!ct", STAFF);
    expect(ticket.closeAt).toBeInstanceOf(Date);
  });
});

describe("!help", () => {
  it("lists only what the member can use here, including clan and applicable ticket shortcuts", async () => {
    const { type, sent, tickets, guild, welcomeTemplate, events } = await setup();
    await welcomeTemplate();
    await tickets.save(guild, "!hi", { response: "hello" });
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!help", STAFF);
    const staffText = sent().map((payload: any) => payload.content).join("\n");
    expect(staffText).toContain("`!help`");
    expect(staffText).not.toContain("!th10");
    expect(staffText).not.toContain("`!rr`");
    expect(staffText).toContain("`!welcomeRR`");
    expect(staffText).toContain("`!hi` - posts a saved reply");
    expect(staffText).toContain("`!ct` - closes the ticket after 180 min");
    expect(staffText).not.toContain("!welcome`");

    sent().length = 0;
    await type("!help", ADMIN);
    const adminText = sent().map((payload: any) => payload.content).join("\n");
    expect(adminText).toContain("`!th10` to `!th19`");
    expect(adminText).toContain("`!rr` - Rising Dawn");
    expect(events.every((event) => event.family === "help" && event.outcome === "success")).toBe(true);
  });

  it("hides ticket commands from a member outside the ticket's staff and from other channels", async () => {
    const { type, sent, tickets, guild, ordinary } = await setup();
    await tickets.save(guild, "!hi", { response: "hello" });
    await type("!help", STRANGER);
    expect(sent()[0].content).not.toContain("!hi");
    await type("!help", ADMIN, { channel: ordinary });
    expect(sent(ordinary)[0].content).not.toContain("!hi");
  });

  it("flags unavailable clan shortcuts and paginates a long list", async () => {
    const many = Array.from({ length: 120 }, (_, index) => ({ tag: `#T${index}`, name: `Clan number ${index} with a long display name`, shortName: `c${index}`, mailChannelId: null }));
    const { type, sent } = await setup({ clans: [...many, { ...RR, shortName: "dup" }, { ...RR, shortName: "DUP" }] });
    await type("!help", ADMIN);
    const messages = sent();
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.length).toBeLessThanOrEqual(3);
    expect(messages.every((payload: any) => payload.content.length <= 2000)).toBe(true);
    expect(messages.map((payload: any) => payload.content).join("\n")).toContain("unavailable because of a conflict");
  });

  it("respects the help policy", async () => {
    const { type, sent, permissions, events } = await setup();
    await permissions.removeRoleAccess("prefix:help", STAFF_ROLE_ID, GUILD_ID);
    await type("!help", STAFF);
    expect(sent()).toEqual([]);
    expect(events[0]).toMatchObject({ outcome: "denied", reason: "policy" });
  });
});

describe("audit routing", () => {
  const event = { guildId: GUILD_ID, channelId: "5", actorId: "7", family: "welcome" as const, trigger: "!welcomeRR", outcome: "success" as const, reason: "ok" };

  it("formats ids and codes only, with no mentions that can ping", () => {
    const line = formatPrefixAuditLine(event, new Date("2026-12-11T00:00:00Z"));
    expect(line).toBe("✅ `!welcomeRR` (welcome) by <@7> in <#5> · success: `ok` · <t:1796947200:f>");
  });

  it("posts to the configured typed channel without pings and survives a send failure", async () => {
    const send = vi.fn(async () => ({}));
    const guild: any = { id: GUILD_ID, channels: { cache: new Collection([["9", { id: "9", isTextBased: () => true, send }]]), fetch: vi.fn() } };
    const service = new PrefixAuditService({ getChannelIdForType: vi.fn(async () => "9") } as any);
    await service.record(guild, event);
    expect(send).toHaveBeenCalledWith({ content: expect.stringContaining("`!welcomeRR`"), allowedMentions: { parse: [] } });
    expect(JSON.stringify(send.mock.calls)).not.toContain("alice");

    send.mockRejectedValueOnce(new Error("blocked"));
    await expect(service.record(guild, event)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("falls back to the runtime log when no destination is configured or the lookup fails", async () => {
    const guild: any = { id: GUILD_ID, channels: { cache: new Collection(), fetch: vi.fn() } };
    await expect(new PrefixAuditService({ getChannelIdForType: vi.fn(async () => null) } as any).record(guild, event)).resolves.toBeUndefined();
    await expect(new PrefixAuditService({ getChannelIdForType: vi.fn(async () => Promise.reject(new Error("db"))) } as any).record(guild, event)).resolves.toBeUndefined();
    expect(guild.channels.fetch).not.toHaveBeenCalled();
  });

  it("never logs the message body or rendered welcome", async () => {
    const { type, welcomeTemplate, events } = await setup();
    await welcomeTemplate();
    await type("!welcomeRR", STAFF);
    expect(JSON.stringify(events)).not.toContain("Welcome to");
    expect(JSON.stringify(events)).not.toContain("OpenClanProfile");
    expect(JSON.stringify(events)).not.toContain("alice");
  });
});
