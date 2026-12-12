import { afterEach, describe, expect, it, vi } from "vitest";
import { TicketSearchService } from "../src/services/tickets/TicketSearchService";
import { OTHER_ROLE_ID } from "./helpers/ticketFakes";
import { ADMIN, OPENER, STAFF, STRANGER, arrange } from "./helpers/ticketHarness";

const DEV = { POLLING_ENV: "dev" } as NodeJS.ProcessEnv;
const TAG = "#2QG2C08UP";

/** Purpose: one real open ticket plus a second, closed one from another member and a foreign guild's. */
async function setup() {
  const base = await arrange();
  const { db, ticket, guild } = base;
  const row = (extra: Record<string, unknown>) =>
    db.tables.ticket.push({ ...ticket, openKey: null, channelId: null, ...extra });
  row({
    id: "old",
    number: 42,
    status: "CLOSED",
    openerUserId: "500000000000000077",
    openerUsername: "bobby",
    openerDisplayName: "Robert The Great",
    staffRoleIds: [OTHER_ROLE_ID],
  });
  row({ id: "foreign", guildId: "999", number: 43, openerUsername: "bobby" });
  const search = new TicketSearchService(db, DEV);
  /** Purpose: ticket numbers matching a query, as transcript staff. */
  const numbers = async (query: string) => (await search.search(guild, STAFF, query)).hits.map((hit) => hit.number);
  return { ...base, search, numbers };
}

afterEach(() => vi.restoreAllMocks());

describe("ticket search", () => {
  it.each([
    ["ticket number", "42"],
    ["number with a hash", "#42"],
    ["username", "BOBB"],
    ["display name", "the great"],
    ["user id", "500000000000000077"],
    ["user mention", "<@500000000000000077>"],
  ])("finds a ticket by %s, only in this server", async (_name, query) => {
    const { numbers } = await setup();

    await expect(numbers(query)).resolves.toEqual([42]);
  });

  it("finds a ticket by an associated player's tag or name", async () => {
    const { search, guild, numbers } = await setup();
    await search.addPlayer(guild, STAFF, { number: 42, channelId: "x" }, "2qg2c08up", "Iron Chief");

    await expect(numbers(TAG)).resolves.toEqual([42]);
    await expect(numbers("2qg2c08up")).resolves.toEqual([42]);
    await expect(numbers("iron ch")).resolves.toEqual([42]);
  });

  it.each(["%%", "__", "b_bby", "bob%"])("treats %j as ordinary characters, not a wildcard", async (query) => {
    const { numbers } = await setup();

    await expect(numbers(query)).resolves.toEqual([]);
  });

  it("finds a username containing an underscore", async () => {
    const { numbers, db } = await setup();
    db.tables.ticket[1].openerUsername = "iron_bob";

    await expect(numbers("n_b")).resolves.toEqual([42]);
  });

  it("still finds a renamed user by id", async () => {
    const { numbers } = await setup();

    await expect(numbers(OPENER)).resolves.toEqual([1]);
  });

  it("returns the newest ten and says there are more", async () => {
    const { search, db, ticket, guild } = await setup();
    for (let number = 100; number < 115; number += 1) {
      db.tables.ticket.push({ ...ticket, id: `t${number}`, number, openKey: null, openerUsername: "crowd" });
    }

    const { hits, more } = await search.search(guild, ADMIN, "crowd");

    expect(hits.map((hit) => hit.number)).toEqual([114, 113, 112, 111, 110, 109, 108, 107, 106, 105]);
    expect(more).toBe(true);
  });

  it.each([
    ["the opener", OPENER],
    ["an unrelated member", STRANGER],
    ["someone who left", "500000000000000099"],
  ])("refuses %s without querying tickets", async (_name, userId) => {
    const { search, guild, db } = await setup();
    db.ticket.findMany.mockClear();

    await expect(search.search(guild, userId, "bobby")).rejects.toThrow();
    expect(db.ticket.findMany).not.toHaveBeenCalled();
  });

  it("refuses ticket staff who cannot read transcripts", async () => {
    const { search, guild, members } = await setup();
    members.set(STRANGER, { roleIds: [OTHER_ROLE_ID] });

    await expect(search.search(guild, STRANGER, "bobby")).rejects.toThrow("transcript staff");
  });

  it.each(["", " ", "a", "#"])("rejects the query %j rather than listing everything", async (query) => {
    const { search, guild } = await setup();

    await expect(search.search(guild, STAFF, query)).rejects.toThrow("Search by");
  });

  it("is unavailable outside local development", async () => {
    const { db, guild } = await setup();
    const live = new TicketSearchService(db, { POLLING_ENV: "prod" } as NodeJS.ProcessEnv);

    await expect(live.search(guild, ADMIN, "bobby")).rejects.toThrow("not available");
    await expect(live.addPlayer(guild, ADMIN, { number: 1, channelId: "x" }, TAG, null)).rejects.toThrow(
      "not available",
    );
  });
});

describe("ticket players", () => {
  it("links to the ticket of the current channel and names the player from saved data", async () => {
    const { search, db, guild, channel } = await setup();
    db.tables.playerLink.push({ playerTag: TAG, playerName: "Saved Name" });

    await expect(search.addPlayer(guild, STAFF, { number: null, channelId: channel.id }, TAG, null)).resolves.toEqual({
      number: 1,
      playerTag: TAG,
      playerName: "Saved Name",
    });
    expect(db.tables.player).toHaveLength(1);
  });

  it("does not duplicate a player or forget the name", async () => {
    const { search, db, guild } = await setup();
    const target = { number: 1, channelId: "x" };
    await search.addPlayer(guild, STAFF, target, TAG, "Chief");

    await search.addPlayer(guild, STAFF, target, TAG, null);

    expect(db.tables.player).toHaveLength(1);
    expect(db.tables.player[0].playerName).toBe("Chief");
  });

  it("never stores a link typed as a player name", async () => {
    const { search, db, guild } = await setup();

    await search.addPlayer(
      guild,
      STAFF,
      { number: 1, channelId: "x" },
      TAG,
      "https://cdn.discordapp.com/attachments/1/2/base.png",
    );

    expect(JSON.stringify(db.tables.player)).not.toMatch(/discordapp|base\.png/);
  });

  it("removes a link", async () => {
    const { search, db, guild } = await setup();
    const target = { number: 1, channelId: "x" };
    await search.addPlayer(guild, STAFF, target, TAG, null);

    await search.removePlayer(guild, STAFF, target, TAG);

    expect(db.tables.player).toHaveLength(0);
    await expect(search.removePlayer(guild, STAFF, target, TAG)).rejects.toThrow("not linked");
  });

  it.each([
    ["the opener", OPENER],
    ["an unrelated member", STRANGER],
  ])("refuses %s, without revealing whether a ticket exists", async (_name, userId) => {
    const { search, db, guild } = await setup();
    const attempt = (number: number) =>
      search.addPlayer(guild, userId, { number, channelId: "x" }, TAG, null).catch((error) => error.message);

    await expect(attempt(1)).resolves.toBe(await attempt(9999));
    expect(db.tables.player).toHaveLength(0);
  });

  it("lets a ticket's own staff manage it but not other tickets", async () => {
    const { search, guild, members, db } = await setup();
    members.set(STRANGER, { roleIds: [OTHER_ROLE_ID] });
    Object.assign((db.tables.ticket as any[]).find((row) => row.number === 42), { status: "OPEN", channelId: "c42" });

    // Staff handle an active ticket from within its own channel, not from elsewhere by number.
    await expect(search.addPlayer(guild, STRANGER, { number: 42, channelId: "x" }, TAG, null)).rejects.toThrow("Only ticket staff");
    await expect(search.addPlayer(guild, STRANGER, { number: 42, channelId: "c42" }, TAG, null)).resolves.toBeTruthy();
    await expect(search.addPlayer(guild, STRANGER, { number: 1, channelId: "x" }, TAG, null)).rejects.toThrow(
      "Only ticket staff",
    );
  });

  it("cannot reach another server's ticket", async () => {
    const { search, guild } = await setup();

    await expect(search.addPlayer(guild, ADMIN, { number: 43, channelId: "x" }, TAG, null)).rejects.toThrow(
      "no ticket #43",
    );
  });

  it.each(["hello", "#ABC", "", "#2QG2C08UP; drop"])("rejects the tag %j", async (tag) => {
    const { search, guild, db } = await setup();

    await expect(search.addPlayer(guild, STAFF, { number: 1, channelId: "x" }, tag, null)).rejects.toThrow(
      "valid player tag",
    );
    expect(db.tables.player).toHaveLength(0);
  });
});

describe("opening an archived transcript", () => {
  const URL = "https://cdn.discordapp.com/attachments/1/2/ticket.html?ex=fresh";

  /** Purpose: close the open ticket so a real archive message exists, with a signed attachment URL. */
  async function archived() {
    const base = await arrange();
    await base.lifecycle.close(base.request());
    const message = base.transcripts[0];
    const file = message.attachments.first();
    file.url = URL;
    const search = new TicketSearchService(base.db, DEV);
    return { ...base, search, message, file };
  }

  it("returns the current attachment link to transcript staff", async () => {
    const { search, guild, ticket, file } = await archived();

    await expect(search.resolveTranscriptLink(guild, STAFF, ticket.id)).resolves.toEqual({
      number: 1,
      url: URL,
      name: file.name,
    });
  });

  it("reads the attachment again each time, so an expired link is replaced", async () => {
    const { search, guild, ticket, file } = await archived();
    await search.resolveTranscriptLink(guild, STAFF, ticket.id);
    file.url = "https://cdn.discordapp.com/attachments/1/2/ticket.html?ex=newer";

    await expect(search.resolveTranscriptLink(guild, STAFF, ticket.id)).resolves.toMatchObject({ url: file.url });
  });

  it("allows administrators", async () => {
    const { search, guild, ticket } = await archived();

    await expect(search.resolveTranscriptLink(guild, ADMIN, ticket.id)).resolves.toMatchObject({ number: 1 });
  });

  it.each([
    ["a stranger", STRANGER],
    ["the applicant", OPENER],
  ])("refuses %s with the same answer as a missing transcript", async (_name, userId) => {
    const { search, guild, ticket } = await archived();
    const denied = /not available to you, or no longer exists/;

    await expect(search.resolveTranscriptLink(guild, userId, ticket.id)).rejects.toThrow(denied);
    await expect(search.resolveTranscriptLink(guild, userId, "missing")).rejects.toThrow(denied);
  });

  it("revalidates roles on every press: a role removed after the archive loses access", async () => {
    const { search, guild, ticket } = await archived();
    ticket.transcriptViewerRoleIds = [OTHER_ROLE_ID];

    await expect(search.resolveTranscriptLink(guild, STAFF, ticket.id)).rejects.toThrow(/not available/);
  });

  it("refuses when the archive message or its file is gone, or is not the bot's", async () => {
    const { search, guild, ticket, message, file } = await archived();

    file.name = "other.html";
    await expect(search.resolveTranscriptLink(guild, STAFF, ticket.id)).rejects.toThrow(/not available/);
    file.name = `ticket-${ticket.number}-${ticket.id}-${"a".repeat(32)}.html`;
    message.author = { id: STAFF };
    await expect(search.resolveTranscriptLink(guild, STAFF, ticket.id)).rejects.toThrow(/not available/);
    ticket.transcriptMessageId = "999";
    await expect(search.resolveTranscriptLink(guild, STAFF, ticket.id)).rejects.toThrow(/not available/);
  });

  it("refuses a ticket from another server and one that is not closed", async () => {
    const { search, guild, ticket } = await archived();
    const other = { ...guild, id: "999" };

    await expect(search.resolveTranscriptLink(other as any, ADMIN, ticket.id)).rejects.toThrow(/not available/);
    ticket.status = "CLOSING";
    await expect(search.resolveTranscriptLink(guild, ADMIN, ticket.id)).rejects.toThrow(/not available/);
  });
});
