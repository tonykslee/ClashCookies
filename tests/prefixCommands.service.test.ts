import { readFileSync } from "node:fs";
import { Collection, PermissionsBitField } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPermissionService, COMMAND_PERMISSION_TARGETS } from "../src/services/CommandPermissionService";
import { emojiResolverService } from "../src/services/emoji/EmojiResolverService";
import { PrefixAuditService, formatPrefixAuditLine } from "../src/services/prefix/PrefixAuditService";
import { PrefixCommandService } from "../src/services/prefix/PrefixCommandService";
import { parsePrefixCommand } from "../src/services/prefix/prefixParser";
import { TicketCommandService } from "../src/services/tickets/TicketCommandService";
import { renderCommandResponse, validateCommandContent } from "../src/services/tickets/ticketCommandTemplate";
import { TicketConfigError } from "../src/services/tickets/ticketValidation";
import { GUILD_ID, OTHER_ROLE_ID, STAFF_ROLE_ID } from "./helpers/ticketFakes";
import { ADMIN, OPENER, STAFF, STRANGER, arrange } from "./helpers/ticketHarness";

const MULTI = "500000000000000020";

const DEV = { POLLING_ENV: "dev", GUILD_ID } as NodeJS.ProcessEnv;
const MAIL_CHANNEL = "600000000000000001";
const ORDINARY_CHANNEL = "600000000000000002";
const LINK_TH18 = "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3AAAAA";
const RR = { id: 5, tag: "#2QG2C08UP", name: "Rising Dawn", shortName: "RR", mailChannelId: MAIL_CHANNEL };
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
      const filtered = rows.filter((row) => {
        if (short?.equals) return String(row.shortName ?? "").toLowerCase() === String(short.equals).toLowerCase();
        if (short && "not" in short) return row.shortName !== null;
        return true;
      });
      const skip = args?.skip ?? 0;
      return args?.take === undefined ? filtered.slice(skip) : filtered.slice(skip, skip + args.take);
    }),
  };
}

async function setup(options: { clans?: Array<Record<string, any>>; env?: NodeJS.ProcessEnv } = {}) {
  const base = await arrange();
  const { db, guild, lifecycle, channel } = base;
  // Real members always hold @everyone as well as their own roles.
  const baseFetch = guild.members.fetch;
  guild.members.fetch = vi.fn(async (options: any) => {
    const member = await baseFetch(options);
    member.roles.cache.set(GUILD_ID, { id: GUILD_ID });
    return member;
  });
  guild.channelMap[MAIL_CHANNEL] = { id: MAIL_CHANNEL, guildId: GUILD_ID } as any;
  guild.channelMap[ORDINARY_CHANNEL] = { id: ORDINARY_CHANNEL, guildId: GUILD_ID } as any;
  base.members.set(MULTI, { roleIds: [STAFF_ROLE_ID, OTHER_ROLE_ID] });
  const tickets = new TicketCommandService(db, lifecycle, DEV);
  const permissions = new CommandPermissionService(fakeSettings());
  const findCanonical = vi.fn(async ({ townhall }: { townhall: number }) =>
    townhall === 18 ? { layoutRecord: { layoutLink: LINK_TH18 } } : null,
  );
  const events: any[] = [];
  const audit = { record: vi.fn(async (_guild: any, event: any) => void events.push(event)) };
  const recruitment = {
    recordWelcome: vi.fn(async () => true),
    syncApplicantChecklistSafely: vi.fn(async () => undefined),
  };
  const clans = fakeClans(options.clans ?? [RR]);
  const service = new PrefixCommandService(
    { trackedClan: clans, ticket: db.ticket } as any,
    tickets,
    permissions,
    { findCanonical } as any,
    audit,
    options.env ?? DEV,
    recruitment as any,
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
  const welcomeTemplate = () => tickets.save(guild, "welcome-template", { response: WELCOME });
  return { ...base, tickets, permissions, findCanonical, events, audit, clans, recruitment, service, ordinary, type, sent, welcomeTemplate };
}

afterEach(() => vi.restoreAllMocks());

describe("prefix parsing", () => {
  it.each([
    ["!th10", { kind: "layout", townhall: 10 }],
    ["!th19", { kind: "layout", townhall: 19 }],
    ["  !th15  ", { kind: "layout", townhall: 15 }],
    ["!help", { kind: "help" }],
    ["!help 2", { kind: "help", page: 2 }],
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

  it("posts a plain-words label over the tracked link once the redirect is configured", async () => {
    const { type, sent, findCanonical } = await setup({ env: { ...DEV, DUSK_LAYOUT_LINK_ORIGIN: "https://duskhq.xyz" } });
    findCanonical.mockResolvedValueOnce({ layoutRecord: { id: "layout18", layoutLink: LINK_TH18 } } as any);
    await type("!th18", ADMIN);
    const id = encodeURIComponent(new URL(LINK_TH18).searchParams.get("id")!);
    expect(sent()).toEqual([
      { content: `[Open FWA-RisingDawn TH18](<https://duskhq.xyz/l/layout18?id=${id}>)`, allowedMentions: { parse: [] } },
    ]);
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
    const { type, channel, welcomeTemplate, events, recruitment } = await setup();
    await welcomeTemplate();
    const sentAt = new Date("2026-12-25T10:20:00.000Z");
    channel.send.mockResolvedValue({ id: "welcome-message", createdAt: sentAt });
    const message = await type("!welcomeRR", STAFF, { delete: vi.fn(async () => Promise.reject(Object.assign(new Error("no"), { code: 50013 }))) });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(message.delete).toHaveBeenCalledTimes(1);
    expect(recruitment.recordWelcome).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: expect.any(String), guildId: GUILD_ID, clanId: RR.id, clanTag: RR.tag,
      abbreviation: "RR", messageId: "welcome-message", actorId: STAFF, sentAt,
    }));
    expect(events.at(-1)).toMatchObject({ outcome: "partial", reason: "delete_failed" });
  });

  it("does not resend a sent welcome when durable recording fails", async () => {
    const { type, channel, welcomeTemplate, recruitment } = await setup();
    await welcomeTemplate();
    channel.send.mockResolvedValue({ id: "welcome-message", createdAt: new Date("2026-12-25T10:20:00.000Z") });
    recruitment.recordWelcome.mockRejectedValueOnce(new Error("database unavailable"));
    const message = await type("!welcomeRR", STAFF);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(message.delete).toHaveBeenCalledTimes(1);
    expect(recruitment.recordWelcome).toHaveBeenCalledTimes(1);
  });

  it("records distinct successful clans with their canonical identity and actual sent message metadata", async () => {
    const AK = { id: 6, tag: "#QGRJCUV0", name: "A Kind", shortName: "AK", mailChannelId: MAIL_CHANNEL };
    const { type, channel, welcomeTemplate, recruitment } = await setup({ clans: [RR, AK] });
    await welcomeTemplate();
    const sentAt = new Date("2026-12-25T10:20:00.000Z");
    channel.send.mockResolvedValueOnce({ id: "welcome-rr", createdAt: sentAt }).mockResolvedValueOnce({ id: "welcome-ak", createdAt: sentAt });
    await type("!welcomeRR", STAFF);
    await type("!welcomeAK", STAFF);
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(recruitment.recordWelcome.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ clanId: RR.id, clanTag: RR.tag, abbreviation: "RR", messageId: "welcome-rr", actorId: STAFF, sentAt }),
      expect.objectContaining({ clanId: AK.id, clanTag: AK.tag, abbreviation: "AK", messageId: "welcome-ak", actorId: STAFF, sentAt }),
    ]);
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
    ["no template configured", async () => undefined, "no_template", "/ticket command set trigger:welcome-template"],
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
    const saved = await tickets.save(guild, "welcome-template", { response: WELCOME });
    expect(saved).toMatchObject({ trigger: "!welcome-template", closeAfterMinutes: null, clanName: null, clanLink: null });
    await expect(tickets.save(guild, "welcome-template", { response: "{mail_channel}", clanName: "X" })).rejects.toThrow(TicketConfigError);
    await expect(tickets.save(guild, "welcome-template", { action: "delayed-close" })).rejects.toThrow("cannot close");
    await expect(tickets.save(guild, "other", { response: "see {RR mail channel}" })).rejects.toThrow("welcome template");
  });
});

describe("custom ticket commands", () => {
  it("never runs the stored welcome template as a shortcut", async () => {
    const { type, channel, welcomeTemplate } = await setup();
    await welcomeTemplate();
    await type("!welcome-template", STAFF);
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
  it("lists built-ins and current-ticket triggers with access labels for staff and administrators", async () => {
    const { type, sent, tickets, guild, welcomeTemplate, events } = await setup();
    await welcomeTemplate();
    await tickets.save(guild, "!hi", { response: "hello" });
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await tickets.save(guild, "!later", { action: "delayed-close", closeAfterMinutes: 60 });
    await type("!help", STAFF);
    const staffText = sent().map((payload: any) => payload.content).join("\n");
    expect(staffText).toContain("`!help [page]`");
    expect(staffText).toContain("`!th10` to `!th19`");
    expect(staffText).toContain("No permission");
    expect(staffText).toContain("`!rr` - Rising Dawn · No permission");
    expect(staffText).toContain("`!welcomeRR`");
    expect(staffText).toContain("`!hi` - posts a saved reply · Available");
    expect(staffText).toContain("`!ct` - closes after 180 min");
    expect(staffText).toContain("optional duration such as !ct 30m or !ct 2h");
    expect(staffText).toContain("`!later` - closes after 60 min unless cancelled");
    expect(staffText).not.toContain("!later 30m");
    expect(staffText).not.toContain("!welcome`");

    sent().length = 0;
    await type("!help", ADMIN);
    const adminText = sent().map((payload: any) => payload.content).join("\n");
    expect(adminText).toContain("`!th10` to `!th19`");
    expect(adminText).toContain("`!rr` - Rising Dawn");
    expect(events.every((event) => event.family === "help" && event.outcome === "success")).toBe(true);
  });

  it("shows denied ticket triggers to a current-ticket member, but no private trigger or template outside a ticket", async () => {
    const { type, sent, tickets, guild, ordinary, welcomeTemplate, channel } = await setup();
    await welcomeTemplate();
    await tickets.save(guild, "!hi", { response: "PRIVATE RESPONSE TEXT" });
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!help", STRANGER);
    expect(sent()[0].content).toContain("`!hi` - posts a saved reply · No permission");
    expect(sent()[0].content).toContain("`!ct`");
    expect(JSON.stringify(sent())).not.toContain("PRIVATE RESPONSE TEXT");
    expect(JSON.stringify(sent())).not.toContain("roleIds");
    expect(JSON.stringify(sent())).not.toContain(STAFF_ROLE_ID);
    channel.send.mockClear();
    await type("!help", ADMIN, { channel: ordinary });
    const publicHelp = sent(ordinary)[0].content;
    expect(publicHelp).toContain("Ticket only");
    expect(publicHelp).toContain("`!ct` - schedule ticket close · Ticket only");
    expect(publicHelp).toContain("`!welcome<CLAN>` - post a configured ticket welcome · Ticket only");
    expect(publicHelp).not.toContain("`!hi`");
    expect(publicHelp).not.toContain("!welcomeRR");
    expect(publicHelp).not.toContain("!welcome-template");
    expect(JSON.stringify(sent(ordinary))).not.toContain("PRIVATE RESPONSE TEXT");
    expect(sent().every((payload: any) => payload.allowedMentions?.parse?.length === 0)).toBe(true);
  });

  it("marks a public clan shortcut shadowed by a private ticket command as unavailable configuration", async () => {
    const { type, sent, tickets, guild, ordinary } = await setup();
    await tickets.save(guild, "!rr", { response: "PRIVATE COMPETING REPLY" });
    await type("!help", ADMIN, { channel: ordinary });
    const publicHelp = sent(ordinary)[0].content;
    expect(publicHelp).toContain("`!rr` - Unavailable configuration");
    expect(publicHelp).not.toContain("`!rr` - Rising Dawn · Available");
    expect(publicHelp).not.toContain("PRIVATE COMPETING REPLY");
    expect(publicHelp).not.toContain("also a ticket command");
  });

  it("labels family-policy denials without changing ticket execution authorization", async () => {
    const { type, sent, tickets, guild, permissions, channel } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await permissions.removeRoleAccess("prefix:ticket", GUILD_ID, GUILD_ID);
    await type("!help", STAFF);
    expect(sent()[0].content).toContain("`!ct`");
    expect(sent()[0].content).toContain("No permission");
    channel.send.mockClear();
    await type("!ct", STAFF);
    expect(channel.send).not.toHaveBeenCalled();
    expect((await tickets.find(GUILD_ID, "!ct"))?.closeAfterMinutes).toBe(180);
  });

  it("flags unavailable clan shortcuts and makes every long-list page reachable with bounded sends", async () => {
    const many = Array.from({ length: 230 }, (_, index) => ({ tag: `#T${index}`, name: `Clan number ${index} with a long display name`, shortName: `c${index}`, mailChannelId: null }));
    const { type, sent, channel } = await setup({ clans: [...many, { ...RR, shortName: "dup" }, { ...RR, shortName: "DUP" }] });
    await type("!help", ADMIN);
    const pages = [sent()[0].content];
    const pageCount = Number(/Page 1\/(\d+)/.exec(pages[0])?.[1]);
    expect(pageCount).toBeGreaterThan(1);
    expect(pageCount).toBeLessThanOrEqual(20);
    for (let page = 2; page <= pageCount; page += 1) {
      channel.send.mockClear();
      await type(`!help ${page}`, ADMIN);
      expect(sent().length).toBe(1); // one message per invocation
      expect(sent()[0].allowedMentions).toEqual({ parse: [] });
      pages.push(sent()[0].content);
    }
    expect(pages.every((content) => content.length <= 2000)).toBe(true);
    expect(pages.join("\n")).toContain("`!dup` - Unavailable configuration: shared by more than one tracked clan");
    expect(pages.join("\n")).toContain("`!c119` - Unavailable configuration:");
    expect(pages.join("\n")).toContain("`!c229` - Unavailable configuration:");
    expect(pages.every((content) => !content.includes("@everyone"))).toBe(true);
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

describe("review corrections: permissions with realistic roles", () => {
  it("restricts a member who holds @everyone, staff and an unrelated role when the staff role is excluded", async () => {
    const { type, sent, tickets, guild, permissions, events } = await setup();
    await tickets.save(guild, "!hi", { response: "hello" });
    await type("!hi", MULTI);
    expect(sent()).toHaveLength(1);
    await permissions.removeRoleAccess("prefix:ticket", STAFF_ROLE_ID, GUILD_ID);
    await type("!hi", MULTI);
    await type("!hi", STAFF);
    expect(sent()).toHaveLength(1);
    expect(events.filter((event) => event.reason === "policy")).toHaveLength(2);
    await type("!hi", ADMIN); // administrators bypass
    expect(sent()).toHaveLength(2);
    await permissions.addRoleAccess("prefix:ticket", STAFF_ROLE_ID, GUILD_ID);
    await type("!hi", MULTI);
    expect(sent()).toHaveLength(3);
  });

  it("restricts welcomes the same way, and an @everyone exclusion closes the family", async () => {
    const { type, channel, welcomeTemplate, permissions } = await setup();
    await welcomeTemplate();
    await permissions.removeRoleAccess("prefix:welcome", STAFF_ROLE_ID, GUILD_ID);
    await type("!welcomeRR", MULTI);
    expect(channel.send).not.toHaveBeenCalled();
    await permissions.addRoleAccess("prefix:welcome", STAFF_ROLE_ID, GUILD_ID);
    await permissions.removeRoleAccess("prefix:welcome", GUILD_ID, GUILD_ID);
    await type("!welcomeRR", MULTI);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("leaves slash-command evaluation and unrelated targets unchanged", async () => {
    const permissions = new CommandPermissionService(fakeSettings());
    await permissions.removeRoleAccess("ticket:search", STAFF_ROLE_ID, GUILD_ID);
    const interaction: any = {
      user: { id: "1" },
      guildId: GUILD_ID,
      inGuild: () => true,
      memberPermissions: new PermissionsBitField(0n),
      member: { roles: [STAFF_ROLE_ID, OTHER_ROLE_ID] },
    };
    // Existing per-role semantics: another allowed role still grants access to a slash target.
    expect(await permissions.canUseAnyTarget(["help"], interaction)).toBe(true);
    await permissions.removeRoleAccess("help", STAFF_ROLE_ID, GUILD_ID);
    expect(await permissions.canUseAnyTarget(["help"], interaction)).toBe(true);
  });
});

/** Purpose: save a command the way an older release could have, bypassing today's checks. */
async function legacy(db: any, trigger: string, response: string, extra: Record<string, unknown> = {}) {
  await db.ticketCommand.upsert({
    where: { guildId_trigger: { guildId: GUILD_ID, trigger } },
    create: { guildId: GUILD_ID, trigger, response, clanName: null, clanLink: null, closeAfterMinutes: null, roleIds: [], typeIds: [], ...extra },
    update: {},
  });
}

/** Purpose: limit a saved command to a ticket type the open ticket does not have. */
function restrictToOtherType(db: any, trigger: string) {
  db.tables.command.find((row: any) => row.trigger === trigger).typeIds = ["some-other-type"];
}

describe("prefix:welcome end to end: remove @everyone, add FWA Rep, list, execute", () => {
  it("grants the selected role after @everyone is removed and reports the effective access", async () => {
    const { type, channel, welcomeTemplate, permissions, events } = await setup();
    await welcomeTemplate();
    await permissions.removeRoleAccess("prefix:welcome", GUILD_ID, GUILD_ID);
    await type("!welcomeRR", STAFF);
    expect(channel.send).not.toHaveBeenCalled();

    const added = await permissions.addRoleAccess("prefix:welcome", STAFF_ROLE_ID, GUILD_ID);
    expect(added.outcome).toBe("added");
    expect(await permissions.getEffectiveAllowedRoleSummary("prefix:welcome", GUILD_ID)).toEqual({
      everyone: false,
      roleIds: [STAFF_ROLE_ID],
      excludedRoleIds: [],
    });
    await type("!welcomeRR", MULTI); // @everyone + FWA Rep + unrelated role
    expect(channel.send).toHaveBeenCalledTimes(1);
    await type("!welcomeRR", ADMIN);
    expect(channel.send).toHaveBeenCalledTimes(2);

    await permissions.removeRoleAccess("prefix:welcome", STAFF_ROLE_ID, GUILD_ID);
    await type("!welcomeRR", STAFF);
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.reason === "policy")).toHaveLength(2);
  });

  it("keeps ticket staff authorization when the family is public", async () => {
    const { type, channel, welcomeTemplate } = await setup();
    await welcomeTemplate();
    await type("!welcomeRR", STRANGER);
    expect(channel.send).not.toHaveBeenCalled();
  });
});

describe("soft-closed tickets", () => {
  it("refuses !welcome and lists only the delayed-close shortcut in !help", async () => {
    const { type, channel, welcomeTemplate, tickets, guild, ticket, sent, events } = await setup();
    await welcomeTemplate();
    await tickets.save(guild, "!hi", { response: "hello" });
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    ticket.status = "SOFT_CLOSED";
    channel.send.mockClear();

    await type("!welcomeRR", STAFF);
    expect(channel.send).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ family: "welcome", outcome: "denied", reason: "not_open_ticket" });

    await type("!help", STAFF);
    const help = sent().map((payload: any) => payload.content).join("\n");
    expect(help).toContain("`!ct`");
    expect(help).not.toContain("`!hi`");
    expect(help).toContain("`!welcomeRR` - post the configured welcome message · Ticket only (open ticket required)");

    channel.send.mockClear();
    await type("!hi", STAFF); // plain replies stay off while closed
    expect(channel.send).not.toHaveBeenCalled();
  });
});

describe("!ct now immediate deletion", () => {
  async function confirmThroughButton(world: any, customId: string, userId = STAFF, prefixAllowed = true) {
    vi.spyOn(CommandPermissionService.prototype, "canActorUseAnyTarget").mockResolvedValue(prefixAllowed);
    const { ticketLifecycleService } = await import("../src/services/tickets/TicketLifecycleService");
    const { ticketCommandService } = await import("../src/services/tickets/TicketCommandService");
    vi.spyOn(ticketLifecycleService, "deleteNow").mockImplementation((input) => world.lifecycle.deleteNow(input));
    vi.spyOn(ticketCommandService, "authorizeImmediateDelete").mockImplementation((input) => world.tickets.authorizeImmediateDelete(input));
    const { handleTicketClosedControlInteraction } = await import("../src/commands/Ticket");
    const interaction: any = {
      customId,
      guild: world.guild,
      channelId: world.channel.id,
      user: { id: userId },
      inGuild: () => true,
      deferReply: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
    };
    await handleTicketClosedControlInteraction(interaction);
    return interaction;
  }

  it("offers an authorized staff member confirmation without changing an open ticket", async () => {
    const { type, channel, tickets, guild, ticket, sent } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!ct now", STAFF);
    expect(ticket.status).toBe("OPEN");
    expect(ticket.closeAt).toBeNull();
    expect(sent().at(-1)).toMatchObject({
      content: expect.stringContaining("permanently deleted"),
      allowedMentions: { parse: [] },
    });
    const row = sent().at(-1).components[0].toJSON();
    expect(row.components.map((button: any) => button.label)).toEqual(["Delete ticket", "Cancel"]);
    expect(row.components[0].custom_id).toContain("ticket:delete-now-confirm:");
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("does not offer confirmation to an unauthorized member", async () => {
    const { type, channel, tickets, guild, ticket } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!ct now", STRANGER);
    expect(channel.send).not.toHaveBeenCalled();
    expect(ticket.status).toBe("OPEN");
    expect(ticket.closeAt).toBeNull();
  });

  it("cancels without changing the ticket or its existing scheduled deadline", async () => {
    const { type, tickets, guild, ticket, sent } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!ct", STAFF);
    const deadline = ticket.closeAt;
    await type("!ct now", STAFF);
    const cancelId = sent().at(-1).components[0].toJSON().components[1].custom_id;
    const interaction: any = {
      customId: cancelId,
      user: { id: STAFF },
      update: vi.fn(async () => undefined),
    };
    const { handleTicketClosedControlInteraction } = await import("../src/commands/Ticket");
    await handleTicketClosedControlInteraction(interaction);
    expect(interaction.update).toHaveBeenCalledWith({ content: "The ticket was not deleted.", components: [] });
    expect(ticket.status).toBe("OPEN");
    expect(ticket.closeAt).toEqual(deadline);
  });

  it("does not let another member cancel a public confirmation", async () => {
    const { type, tickets, guild, ticket, sent } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!ct now", STAFF);
    const cancelId = sent().at(-1).components[0].toJSON().components[1].custom_id;
    const interaction: any = {
      customId: cancelId,
      user: { id: STRANGER },
      reply: vi.fn(async () => undefined),
      update: vi.fn(async () => undefined),
    };
    const { handleTicketClosedControlInteraction } = await import("../src/commands/Ticket");
    await handleTicketClosedControlInteraction(interaction);
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(interaction.update).not.toHaveBeenCalled();
    expect(ticket.status).toBe("OPEN");
    expect(ticket.closeAt).toBeNull();
  });

  it("rejects confirmation after the requester's command-specific role is revoked", async () => {
    const world = await setup();
    const staffMember = world.members.get(STAFF)!;
    staffMember.roleIds.push(OTHER_ROLE_ID);
    await world.tickets.save(world.guild, "!ct", { action: "delayed-close", roleIds: [OTHER_ROLE_ID] });
    await world.type("!ct now", STAFF);
    const customId = world.sent().at(-1).components[0].toJSON().components[0].custom_id;
    staffMember.roleIds = [STAFF_ROLE_ID]; // Still ticket staff, but no longer has the saved !ct role.
    const interaction = await confirmThroughButton(world, customId);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("no longer have permission to use `!ct`");
    expect(world.ticket.status).toBe("OPEN");
    expect(world.channel.delete).not.toHaveBeenCalled();
  });

  it("rejects confirmation after !ct is removed or changed away from delayed-close", async () => {
    for (const change of ["remove", "reply"] as const) {
      const world = await setup();
      await world.tickets.save(world.guild, "!ct", { action: "delayed-close" });
      await world.type("!ct now", STAFF);
      const customId = world.sent().at(-1).components[0].toJSON().components[0].custom_id;
      if (change === "remove") await world.tickets.remove(world.guild.id, "!ct");
      else await world.tickets.save(world.guild, "!ct", { action: "reply", response: "A saved reply" });
      const interaction = await confirmThroughButton(world, customId);
      expect(interaction.editReply.mock.calls[0][0].content).toContain("removed or changed");
      expect(world.ticket.status).toBe("OPEN");
      expect(world.channel.delete).not.toHaveBeenCalled();
    }
  });

  it("rejects confirmation after the shortcut's allowed ticket types change", async () => {
    const world = await setup();
    await world.tickets.save(world.guild, "!ct", { action: "delayed-close" });
    await world.type("!ct now", STAFF);
    const customId = world.sent().at(-1).components[0].toJSON().components[0].custom_id;
    world.db.tables.command[0].typeIds = ["another-ticket-type"];
    const interaction = await confirmThroughButton(world, customId);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("no longer allowed for this ticket type");
    expect(world.ticket.status).toBe("OPEN");
    expect(world.channel.delete).not.toHaveBeenCalled();
  });

  it("rejects a changed !ct configuration revision even if the shortcut is still a delayed close", async () => {
    const world = await setup();
    await world.tickets.save(world.guild, "!ct", { action: "delayed-close" });
    await world.type("!ct now", STAFF);
    const customId = world.sent().at(-1).components[0].toJSON().components[0].custom_id;
    world.db.tables.command[0].updatedAt = new Date(world.db.tables.command[0].updatedAt.getTime() + 1000);
    const interaction = await confirmThroughButton(world, customId);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("changed after this confirmation");
    expect(world.ticket.status).toBe("OPEN");
    expect(world.channel.delete).not.toHaveBeenCalled();
  });

  it("rechecks prefix policy at confirmation", async () => {
    const world = await setup();
    await world.tickets.save(world.guild, "!ct", { action: "delayed-close" });
    await world.type("!ct now", STAFF);
    const customId = world.sent().at(-1).components[0].toJSON().components[0].custom_id;
    const interaction = await confirmThroughButton(world, customId, STAFF, false);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("no longer have permission to use ticket shortcuts");
    expect(world.ticket.status).toBe("OPEN");
    expect(world.channel.delete).not.toHaveBeenCalled();
  });

  it("confirms through the lifecycle owner and saves one transcript before deleting an open ticket", async () => {
    const { type, tickets, guild, ticket, lifecycle, channel, sent } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!ct now", STAFF);
    const customId = sent().at(-1).components[0].toJSON().components[0].custom_id;
    const interaction = await confirmThroughButton({ lifecycle, tickets, guild, channel }, customId);
    expect(interaction.editReply).toHaveBeenCalledWith({ content: "Ticket #1 is deleted.", allowedMentions: { parse: [] } });
    expect(ticket.status).toBe("CLOSED");
    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(ticket.transcriptMessageId).toBeTruthy();
  });

  it("confirms the same immediate deletion from a soft-closed ticket", async () => {
    const { type, tickets, guild, ticket, lifecycle, channel, sent } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await lifecycle.softClose({ guild, ticketId: ticket.id, userId: OPENER, channelId: channel.id });
    await type("!ct now", STAFF);
    const customId = sent().at(-1).components[0].toJSON().components[0].custom_id;
    await confirmThroughButton({ lifecycle, tickets, guild, channel }, customId);
    expect(ticket.status).toBe("CLOSED");
    expect(channel.delete).toHaveBeenCalledTimes(1);
  });

  it("races a confirmed prompt against a due scheduled close without duplicating the transcript", async () => {
    const { type, tickets, guild, ticket, lifecycle, channel, sent } = await setup();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!ct", STAFF);
    ticket.closeAt = new Date(Date.now() - 60_000);
    await type("!ct now", STAFF);
    const customId = sent().at(-1).components[0].toJSON().components[0].custom_id;
    const [, ticketId, revision, softCloseStamp] = customId.match(/^ticket:delete-now-confirm:([^:]+):(\d+):(\d+):\d+$/)!;
    const client: any = { guilds: { cache: new Map([[guild.id, guild]]) } };
    const outcomes = await Promise.allSettled([
      lifecycle.deleteNow({ guild, ticketId, revision: Number(revision), softCloseStamp: Number(softCloseStamp), userId: STAFF, channelId: channel.id }),
      lifecycle.recoverPending(client),
    ]);
    expect(outcomes).toHaveLength(2);
    expect(ticket.status).toBe("CLOSED");
    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(ticket.transcriptMessageId).toBeTruthy();
  });

  it("rejects a revision changed after preflight, at the OPEN-to-CLOSING write", async () => {
    const world = await setup();
    await world.tickets.save(world.guild, "!ct", { action: "delayed-close" });
    await world.type("!ct now", STAFF);
    const customId = world.sent().at(-1).components[0].toJSON().components[0].custom_id;
    const [, ticketId, revision, softCloseStamp] = customId.match(/^ticket:delete-now-confirm:([^:]+):(\d+):(\d+):\d+$/)!;
    const originalPreflight = (world.lifecycle as any).requireClosable.bind(world.lifecycle);
    vi.spyOn(world.lifecycle as any, "requireClosable").mockImplementation(async (guild: any, ticket: any) => {
      await originalPreflight(guild, ticket);
      await world.db.ticket.updateMany({ where: { id: ticket.id }, data: { claimedByUserId: STRANGER } });
    });
    await expect(world.lifecycle.deleteNow({
      guild: world.guild,
      ticketId,
      revision: Number(revision),
      softCloseStamp: Number(softCloseStamp),
      userId: STAFF,
      channelId: world.channel.id,
    })).rejects.toThrow("out of date");
    expect(world.ticket.status).toBe("OPEN");
    expect(world.ticket.claimedByUserId).toBe(STRANGER);
    expect(world.channel.delete).not.toHaveBeenCalled();
  });

  it("does not adopt a new soft-close stamp after the ticket is reopened and reclosed", async () => {
    const world = await setup();
    await world.tickets.save(world.guild, "!ct", { action: "delayed-close" });
    await world.lifecycle.softClose(world.request(OPENER));
    await world.type("!ct now", STAFF);
    const customId = world.sent().at(-1).components[0].toJSON().components[0].custom_id;
    const firstStamp = world.ticket.softClosedAt.getTime();
    world.advance(1000);
    await world.lifecycle.reopen({
      guild: world.guild,
      ticketId: world.ticket.id,
      userId: STAFF,
      channelId: world.channel.id,
      stamp: firstStamp,
    });
    world.advance(1000);
    await world.lifecycle.softClose(world.request(OPENER));
    expect(world.ticket.softClosedAt.getTime()).not.toBe(firstStamp);
    const interaction = await confirmThroughButton(world, customId);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("out of date");
    expect(world.ticket.status).toBe("SOFT_CLOSED");
    expect(world.ticket.softClosedAt.getTime()).not.toBe(firstStamp);
    expect(world.channel.delete).not.toHaveBeenCalled();
  });

  it("leaves an OPEN ticket OPEN when archive preflight refuses deletion", async () => {
    const world = await setup();
    await world.tickets.save(world.guild, "!ct", { action: "delayed-close" });
    await world.type("!ct now", STAFF);
    const customId = world.sent().at(-1).components[0].toJSON().components[0].custom_id;
    world.log.permissionsFor.mockReturnValue({ has: () => true });
    const interaction = await confirmThroughButton(world, customId);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("transcript channel");
    expect(world.ticket.status).toBe("OPEN");
    expect(world.channel.delete).not.toHaveBeenCalled();
  });
});

describe("review corrections: trigger collisions", () => {

  it("keeps an existing runnable !welcome command and never turns it into the template", async () => {
    const { type, sent, tickets, guild } = await setup();
    await tickets.save(guild, "!welcome", { response: "Hi {user} from {clan_name}", clanName: "Old Clan" });
    await type("!welcome", STAFF);
    expect(sent().map((payload: any) => payload.content)).toEqual([`Hi <@${OPENER}> from Old Clan`]);
    expect(await tickets.find(GUILD_ID, "welcome-template")).toBeNull();
  });

  it("refuses to save the template over a runnable command with that name and reports it at use", async () => {
    const { type, sent, tickets, guild, db, events } = await setup();
    await legacy(db, "!welcome-template", "x {clan_name}", { clanName: "Legacy" });
    await expect(tickets.save(guild, "welcome-template", { response: WELCOME })).rejects.toThrow("already exists");
    await type("!welcomeRR", STAFF);
    expect(sent()[0].content).toContain("Rename or remove it");
    expect(events.at(-1)).toMatchObject({ outcome: "failure", reason: "template_conflict" });
    void db;
  });

  it("lets the built-in welcome win over a legacy lowercase welcome command only for the uppercase spelling", async () => {
    const { type, sent, tickets, guild, welcomeTemplate } = await setup();
    await welcomeTemplate();
    await tickets.save(guild, "!welcomerr", { response: "legacy welcome" });
    await type("!welcomerr", STAFF);
    expect(sent().map((payload: any) => payload.content)).toEqual(["legacy welcome"]);
    await type("!welcomeRR", STAFF);
    expect(sent()[1].content).toContain("Welcome to [Rising Dawn]");
  });

  it("reports saved commands that a built-in now wins over instead of hiding it", async () => {
    const { service, tickets, guild, db } = await setup();
    await legacy(db, "!help", "old help");
    await legacy(db, "!th12", "old th");
    await tickets.save(guild, "!welcomerr", { response: "legacy welcome" });
    await tickets.save(guild, "!rr", { response: "legacy rr" });
    await tickets.save(guild, "welcome-template", { response: WELCOME });
    const shadowed = await service.shadowedTicketCommands(await tickets.list(GUILD_ID));
    expect([...shadowed.keys()].sort()).toEqual(["!help", "!rr", "!th12", "!welcome-template", "!welcomerr"]);
    expect(shadowed.get("!help")).toContain("built-in");
    expect(shadowed.get("!welcomerr")).toContain("!welcomeRR");
  });

  it("runs the built-in !help and !th18 even when an older release saved a command with that name", async () => {
    const { type, sent, db } = await setup();
    await legacy(db, "!help", "old help");
    await type("!help", STAFF);
    expect(sent()[0].content).toContain("Dusk `!` commands");
    await legacy(db, "!th18", "old th");
    await type("!th18", ADMIN);
    expect(sent().at(-1).content).toBe(`<${LINK_TH18}>`);
  });
});

describe("review corrections: audit completeness and privacy", () => {
  it("marks ticket activity so the public log omits the channel and the exact trigger", async () => {
    const { type, tickets, guild, welcomeTemplate, events, ordinary } = await setup();
    await welcomeTemplate();
    await tickets.save(guild, "!hi", { response: "hello" });
    await type("!welcomeRR", STAFF);
    await type("!hi", STAFF);
    await type("!th18", ADMIN);
    await type("!th18", ADMIN, { channel: ordinary });
    expect(events.map((event) => event.ticketContext)).toEqual([true, true, true, false]);
    const at = new Date("2026-12-11T00:00:00Z");
    const privateLine = formatPrefixAuditLine(events[0], at);
    expect(privateLine).not.toContain("welcomeRR");
    expect(privateLine).not.toContain("<#");
    expect(privateLine).toBe(`✅ ticket \`!welcome\` command by <@${STAFF}> · success: \`ok\` · <t:1796947200:f>`);
    expect(formatPrefixAuditLine(events[3], at)).toContain("`!th18`");
  });

  it("audits type restrictions on ticket commands and on the welcome template", async () => {
    const { type, sent, tickets, guild, welcomeTemplate, events, channel, db } = await setup();
    await tickets.save(guild, "!hi", { response: "hello" });
    restrictToOtherType(db, "!hi");
    await type("!hi", STAFF);
    expect(sent()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ family: "ticket", outcome: "denied", reason: "type_not_allowed" });
    await welcomeTemplate();
    restrictToOtherType(db, "!welcome-template");
    await type("!welcomeRR", STAFF);
    expect(channel.send).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ family: "welcome", outcome: "denied", reason: "type_not_allowed" });
  });

  it("audits failures that happen before anything is delivered, without ordinary chat", async () => {
    const { type, findCanonical, events, guild, channel } = await setup();
    findCanonical.mockRejectedValueOnce(new Error("db down"));
    await expect(type("!th18", ADMIN)).rejects.toThrow("db down");
    expect(events.at(-1)).toMatchObject({ family: "layout", outcome: "failure", reason: "error" });
    const base = guild.members.fetch;
    guild.members.fetch = vi.fn(async () => {
      throw Object.assign(new Error("gone"), { code: 10007 });
    });
    await type("!th18", ADMIN);
    expect(events.at(-1)).toMatchObject({ outcome: "failure", reason: "member_unavailable" });
    await type("!welcomeRR", STAFF);
    expect(events.at(-1)).toMatchObject({ family: "welcome", outcome: "failure", reason: "member_unavailable" });
    guild.members.fetch = base;
    const count = events.length;
    await type("good morning", STAFF);
    await type("!notacommand", STAFF);
    expect(events).toHaveLength(count);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("never repeats a command effect because the audit failed", async () => {
    const { type, sent, audit, tickets, guild, ordinary } = await setup();
    audit.record.mockRejectedValue(new Error("audit down"));
    await tickets.save(guild, "!hi", { response: "hello" });
    await type("!hi", STAFF);
    expect(sent()).toHaveLength(1);
    await type("!th18", ADMIN, { channel: ordinary });
    expect(sent(ordinary)).toHaveLength(1);
  });
});

describe("review corrections: help matches execution", () => {
  it("lists every shortcut it cannot run, with the reason the command itself would give", async () => {
    const { type, sent, welcomeTemplate, tickets, guild, events, channel } = await setup({
      clans: [
        RR,
        { tag: "#PQL0289", name: "No Mail", shortName: "NM", mailChannelId: null },
        { tag: "#8L0Y2", name: "Twin A", shortName: "TW", mailChannelId: MAIL_CHANNEL },
        { tag: "#9L0Y2", name: "Twin B", shortName: "tw", mailChannelId: MAIL_CHANNEL },
        { tag: "#2QG2C08UP", name: "Clash", shortName: "ct", mailChannelId: MAIL_CHANNEL },
        { tag: "#2QG2C08UP", name: "Bad", shortName: "bad name", mailChannelId: MAIL_CHANNEL },
      ],
    });
    await welcomeTemplate();
    await tickets.save(guild, "!ct", { action: "delayed-close" });
    await type("!help", ADMIN);
    const text = sent().map((payload: any) => payload.content).join("\n");
    expect(text).toContain("`!welcomeRR`");
    expect(text).toContain("`!welcomeNM` - post the configured welcome message · Unavailable configuration");
    expect(text).toContain("`!tw` - Unavailable configuration: shared by more than one tracked clan");
    expect(text).toContain("`!welcomeTW` - post the configured welcome message · Unavailable configuration");
    expect(text).toContain("`!ct` - Unavailable configuration");
    expect(text).toContain("`!bad name` - Unavailable configuration: the short name is reserved");

    // Running the same shortcuts gives the same answers.
    channel.send.mockClear();
    await type("!welcomeNM", ADMIN);
    expect(sent()[0].content).toContain("no usable mail channel");
    expect(events.at(-1)).toMatchObject({ reason: "no_mail_channel" });
  });

  it("shows no welcome as available without a template, and says why", async () => {
    const { type, sent } = await setup();
    await type("!help", ADMIN);
    const text = sent().map((payload: any) => payload.content).join("\n");
    expect(text).not.toContain("**Welcome**");
    expect(text).toContain("`!welcomeRR` - post the configured welcome message · Unavailable configuration");
  });

  it("explains a template limited to other ticket types", async () => {
    const { type, sent, welcomeTemplate, db } = await setup();
    await welcomeTemplate();
    restrictToOtherType(db, "!welcome-template");
    await type("!help", ADMIN);
    expect(sent().map((payload: any) => payload.content).join("\n")).toContain("`!welcomeRR` - post the configured welcome message · No permission");
  });
});

describe("review corrections: guild boundary", () => {
  it("answers built-ins only in the configured server and fails closed without one", async () => {
    for (const env of [{ POLLING_ENV: "dev", GUILD_ID: "999999999999999999" }, { POLLING_ENV: "dev" }] as NodeJS.ProcessEnv[]) {
      const { type, sent, events, welcomeTemplate, channel } = await setup({ env });
      await welcomeTemplate();
      await type("!th18", ADMIN);
      await type("!help", ADMIN);
      await type("!rr", ADMIN);
      await type("!welcomeRR", ADMIN);
      expect(sent()).toEqual([]);
      expect(channel.send).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    }
  });

  it("does not apply the globally stored ticket policy outside the configured server, and keeps ticket commands working", async () => {
    const { type, sent, tickets, guild, permissions } = await setup({ env: { POLLING_ENV: "dev", GUILD_ID: "999999999999999999" } as NodeJS.ProcessEnv });
    await tickets.save(guild, "!hi", { response: "hello" });
    await permissions.removeRoleAccess("prefix:ticket", STAFF_ROLE_ID, GUILD_ID);
    await type("!hi", STAFF);
    expect(sent()).toHaveLength(1);
  });
});

describe("review corrections: template discriminator", () => {
  it("treats only a {mail_channel} response as the template, and a runnable !welcome-template keeps running", async () => {
    const { type, sent, tickets, guild, db, events } = await setup();
    await legacy(db, "!welcome-template", "plain {user}");
    await type("!welcome-template", STAFF);
    expect(sent().map((payload: any) => payload.content)).toEqual([`plain <@${OPENER}>`]);
    await type("!welcomeRR", STAFF);
    expect(sent()[1].content).toContain("Rename or remove it");
    expect(events.at(-1)).toMatchObject({ reason: "template_conflict" });
    await expect(tickets.save(guild, "welcome-template", { response: WELCOME })).rejects.toThrow("already exists");
    expect((await tickets.find(GUILD_ID, "welcome-template"))?.response).toBe("plain {user}");
  });

  it("creates a runnable command under that name when no {mail_channel} is used, and keeps a template a template", async () => {
    const { tickets, guild, type, sent, channel } = await setup();
    await tickets.save(guild, "welcome-template", { response: WELCOME });
    await expect(tickets.save(guild, "welcome-template", { response: "plain" })).rejects.toThrow("must keep");
    await type("!welcome-template", STAFF);
    expect(channel.send).not.toHaveBeenCalled();
    // A patch without a response (for example types) leaves it a template.
    await tickets.save(guild, "welcome-template", { typeKeys: ["support"] });
    expect(sent()).toEqual([]);
  });

  it("does not mistake the template for a runnable command in help or the shadow report", async () => {
    const { tickets, guild, service, type, sent } = await setup();
    await tickets.save(guild, "welcome-template", { response: WELCOME });
    const shadowed = await service.shadowedTicketCommands(await tickets.list(GUILD_ID));
    expect(shadowed.get("!welcome-template")).toContain("welcome template");
    await type("!help", STAFF);
    expect(sent().map((payload: any) => payload.content).join("\n")).not.toContain("`!welcome-template`");
  });
});

describe("review corrections: fail-closed audit privacy", () => {
  it("treats an unknown ticket context as private for every family", async () => {
    const { type, db, events, ordinary } = await setup();
    vi.spyOn(db.ticket, "findUnique").mockRejectedValue(new Error("db down"));
    await type("!th18", ADMIN, { channel: ordinary }).catch(() => undefined);
    await type("!help", ADMIN, { channel: ordinary }).catch(() => undefined);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.ticketContext === true)).toBe(true);
    const line = formatPrefixAuditLine(events[0], new Date("2026-12-11T00:00:00Z"));
    expect(line).not.toContain("<#");
    expect(line).not.toContain("!th18");
  });
});

describe("review corrections: shadowed legacy commands are not advertised", () => {
  it("leaves legacy !help and !thNN commands out of the ticket shortcut list", async () => {
    const { type, sent, tickets, guild, db } = await setup();
    await legacy(db, "!help", "old help");
    await legacy(db, "!th12", "old th");
    await tickets.save(guild, "!hi", { response: "hello" });
    await type("!help", STAFF);
    const text = sent().map((payload: any) => payload.content).join("\n");
    expect(text).toContain("`!hi` - posts a saved reply");
    expect(text).not.toContain("`!th12`");
    expect(text).not.toContain("`!help` - posts a saved reply");
  });
});

describe("Rising Dawn welcome template in the docs", () => {
  const docs = readFileSync("docs/ticket-shortcuts-and-search.md", "utf8");
  const block = (/Copy-ready Rising Dawn template[^\n]*\r?\n\r?\n```\r?\n([\s\S]*?)\r?\n```/.exec(docs)?.[1] ?? "").replace(/\r\n/g, "\n");

  it("is complete, saves as the template, and renders the owner's wording", async () => {
    expect(block).toContain("See you on the other side!");
    expect(block).toContain("{mail_channel} - FWA War outcomes will be posted here and in game.");
    expect(block).toContain("https://discord.com/channels/1324040917602013261/1325247418404569179");
    const content = validateCommandContent({ response: block, clanName: null, clanLink: null, closes: false, welcomeTemplate: true });
    const rendered = renderCommandResponse(
      { response: content.response, clanName: "Rising Dawn", clanLink: "https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP" },
      { openerUserId: OPENER, openerUsername: "alice", number: 1, typeLabel: "FWA" },
      null,
      MAIL_CHANNEL,
    );
    expect(rendered.startsWith(`<@${OPENER}>\n# :risingdawn: Welcome to [Rising Dawn](https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP) alice!`)).toBe(true);
    expect(rendered).toContain(`<#${MAIL_CHANNEL}> - FWA War outcomes`);
    expect(rendered.length).toBeLessThanOrEqual(2000);
  });

  it("saves through the ticket command mechanism and posts end to end", async () => {
    const { type, sent, tickets, guild } = await setup();
    await tickets.save(guild, "welcome-template", { response: block });
    await type("!welcomeRR", STAFF);
    expect(sent()[0].content).toContain("We are excited to welcome you into our family.");
  });
});
