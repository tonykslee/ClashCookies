import { createHash } from "node:crypto";
import {
  Collection,
  IntentsBitField,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isMessageContentIntentRequested } from "../src/services/tickets/ticketAvailability";
import { BOT_ID, PANEL_CHANNEL_ID, STAFF_ROLE_ID, TRANSCRIPT_ID } from "./helpers/ticketFakes";
import {
  ADMIN,
  ATTACHMENT_URL,
  MINUTE,
  OPENER,
  STAFF,
  STRANGER,
  arrange,
  chatMessage,
  refused,
  uploadedHtml,
} from "./helpers/ticketHarness";

afterEach(() => vi.restoreAllMocks());

describe("closing a ticket", () => {
  it.each([
    ["the opener", OPENER],
    ["ticket staff", STAFF],
    ["an administrator", ADMIN],
  ])("lets %s close it: transcript first, then the channel", async (_name, userId) => {
    const { lifecycle, request, ticket, log, channel, transcripts, say } = await arrange();
    say("please help");
    channel.delete.mockImplementationOnce(async () => {
      // The archive must already be recorded when the channel is removed.
      expect(ticket.transcriptMessageId).toBe(transcripts[0].id);
    });

    await expect(lifecycle.close(request(userId))).resolves.toEqual({ outcome: "closed", number: 1 });

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(ticket).toMatchObject({
      status: "CLOSED",
      openKey: null,
      closedByUserId: userId,
      transcriptChannelId: TRANSCRIPT_ID,
      workClaimToken: null,
    });
    expect(transcripts[0].payload.allowedMentions).toEqual({ parse: [] });
    expect(uploadedHtml(transcripts[0])).toContain("please help");
  });

  it("lets the member open another ticket afterwards", async () => {
    const { lifecycle, request, openRequest } = await arrange();
    await lifecycle.close(request());

    await expect(lifecycle.open(openRequest)).resolves.toMatchObject({ outcome: "opened", number: 2 });
  });

  it("keeps attachment and image links out of the transcript, the database and the logs", async () => {
    const output: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.join(" ")));
    }
    const { lifecycle, request, db, transcripts, say } = await arrange();
    say(`my base ${ATTACHMENT_URL} and imgur.com/secret`, {
      attachments: new Collection([["9", { name: "war-base.png", url: ATTACHMENT_URL }]]),
      embeds: [{ image: { url: ATTACHMENT_URL } }],
    });

    await lifecycle.close(request());

    const leaked = /discordapp|war-base|imgur/;
    expect(uploadedHtml(transcripts[0])).not.toMatch(leaked);
    expect(transcripts[0].payload.content).not.toMatch(leaked);
    expect(transcripts[0].payload.files).toHaveLength(1);
    expect(JSON.stringify(db.tables)).not.toMatch(leaked);
    expect(output.join("\n")).not.toMatch(leaked);
  });

  it("stops everyone but the bot from posting before reading the history", async () => {
    const { lifecycle, request, channel, guild } = await arrange();

    await lifecycle.close(request());

    const [overwrites] = channel.permissionOverwrites.set.mock.calls[0];
    const byId = new Map(overwrites.map((entry: any) => [entry.id, new PermissionsBitField(entry.deny)]));
    for (const id of [guild.id, OPENER, STAFF_ROLE_ID]) {
      expect((byId.get(id) as PermissionsBitField).has(PermissionFlagsBits.SendMessages)).toBe(true);
    }
    expect((byId.get(BOT_ID) as PermissionsBitField).has(PermissionFlagsBits.SendMessages)).toBe(false);
    const opener = overwrites.find((entry: any) => entry.id === OPENER);
    expect(new PermissionsBitField(opener.allow).has(PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(new PermissionsBitField(opener.allow).has(PermissionFlagsBits.SendMessages)).toBe(false);
    const lockedAt = channel.permissionOverwrites.set.mock.invocationCallOrder[0];
    expect(lockedAt).toBeLessThan(channel.messages.fetch.mock.invocationCallOrder.at(-1));
  });

  it("archives every page of a long ticket in order", async () => {
    const { lifecycle, request, transcripts, say } = await arrange();
    for (let index = 0; index < 250; index += 1) say(`line-${index}-end`);

    await lifecycle.close(request());

    const html = uploadedHtml(transcripts[0]);
    const found = [...html.matchAll(/line-(\d+)-end/g)].map((match) => Number(match[1]));
    expect(found).toEqual(Array.from({ length: 250 }, (_, index) => index));
  });

  it("compresses a transcript that is over the upload limit", async () => {
    const { lifecycle, request, transcripts, say } = await arrange();
    for (let index = 0; index < 2300; index += 1) say("a".repeat(4000));

    await lifecycle.close(request());

    const file = transcripts[0].payload.files[0];
    expect(file.name).toMatch(/\.html\.gz$/);
    expect(file.attachment.length).toBeLessThan(8 * 1024 * 1024);
  });

  it("keeps a ticket that is too large to archive", async () => {
    const { lifecycle, request, log, channel, say, ticket } = await arrange();
    for (let index = 0; index < 5000; index += 1) say("x");

    await expect(lifecycle.close(request())).rejects.toThrow("too large");

    expect(log.send).not.toHaveBeenCalled();
    expect(channel.delete).not.toHaveBeenCalled();
    expect(ticket.status).toBe("CLOSING");
  });
});

describe("who and what may be closed", () => {
  /** Purpose: assert a refused close changed nothing. */
  function expectUntouched(setup: Awaited<ReturnType<typeof arrange>>) {
    expect(setup.ticket.status).toBe("OPEN");
    expect(setup.channel.permissionOverwrites.set).not.toHaveBeenCalled();
    expect(setup.log.send).not.toHaveBeenCalled();
    expect(setup.channel.delete).not.toHaveBeenCalled();
  }

  it.each([
    ["an unrelated member", STRANGER],
    ["someone who left the server", "500000000000000099"],
  ])("refuses %s", async (_name, userId) => {
    const setup = await arrange();

    await expect(setup.lifecycle.close(setup.request(userId))).rejects.toThrow();
    expectUntouched(setup);
  });

  it("refuses staff whose role was just removed", async () => {
    const setup = await arrange();
    setup.members.set(STAFF, { roleIds: [] });

    await expect(setup.lifecycle.close(setup.request(STAFF))).rejects.toThrow("Only the person who opened");
    expectUntouched(setup);
  });

  it.each([
    ["from another channel", { channelId: PANEL_CHANNEL_ID }],
    ["for an unknown ticket", { ticketId: "missing" }],
    ["from another message", { messageId: "400000000000000999" }],
  ])("refuses a button used %s", async (_name, overrides) => {
    const setup = await arrange();

    await expect(setup.lifecycle.authorizeClose({ ...setup.request(), ...overrides })).rejects.toThrow(
      "no longer valid",
    );
    expectUntouched(setup);
  });

  it.each([
    ["production", { POLLING_ENV: "prod" } as NodeJS.ProcessEnv],
    ["a mirror runtime", { POLLING_ENV: "dev", POLLING_MODE: "mirror" } as NodeJS.ProcessEnv],
  ])("refuses in %s", async (_name, env) => {
    const setup = await arrange();

    await expect(setup.service(env).close(setup.request())).rejects.toThrow("not available yet");
    expectUntouched(setup);
  });

  it("refuses without the Message Content intent, which would archive empty messages", async () => {
    const setup = await arrange();
    setup.guild.client.options = { intents: new IntentsBitField() };

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("Message Content intent");
    expectUntouched(setup);
  });

  it("refuses while the transcript channel is visible beyond transcript staff", async () => {
    const setup = await arrange();
    setup.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("not set up safely");
    expectUntouched(setup);
  });

  it("refuses a channel that is no longer tagged as the ticket's", async () => {
    const setup = await arrange();
    setup.channel.topic = "general chat";

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("no longer tagged");
    expectUntouched(setup);
  });

  it("refuses while the ticket has threads that would not be archived", async () => {
    const setup = await arrange();
    setup.channel.threads.fetchArchived.mockResolvedValue({ threads: new Collection([["1", {}]]) });

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("has threads");
    expectUntouched(setup);
  });

  it("refuses when the bot cannot read the history", async () => {
    const setup = await arrange();
    setup.channel.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionFlagsBits.ViewChannel));

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("Read Message History");
    expectUntouched(setup);
  });

  it("does not upload if the transcript channel opens up while the history is read", async () => {
    const { lifecycle, request, log, channel, ticket } = await arrange();
    const fetch = channel.messages.fetch.getMockImplementation();
    channel.messages.fetch.mockImplementation(async (options: any) => {
      log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));
      return fetch(options);
    });

    await expect(lifecycle.close(request())).rejects.toThrow("not set up safely");

    expect(log.send).not.toHaveBeenCalled();
    expect(channel.delete).not.toHaveBeenCalled();
    expect(ticket.status).toBe("CLOSING");
  });
});

describe("concurrent and interrupted closure", () => {
  it("makes one archive when closed many times at once", async () => {
    const { lifecycle, request, log, channel, ticket } = await arrange();

    await Promise.all([OPENER, STAFF, ADMIN, OPENER, STAFF].map((userId) => lifecycle.close(request(userId))));

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(ticket.status).toBe("CLOSED");
  });

  it("does not claim or reopen a ticket that is closing", async () => {
    const { lifecycle, request, openRequest, log, guild, ticket, channel } = await arrange();
    log.send.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.close(request());

    await expect(
      lifecycle.claim({ guild, ticketId: ticket.id, userId: STAFF, channelId: channel.id, messageId: ticket.openingMessageId }),
    ).rejects.toThrow("not open");
    await expect(lifecycle.open(openRequest)).resolves.toMatchObject({ outcome: "existing", number: 1 });
  });

  it("adopts an upload that arrived without confirmation", async () => {
    const { lifecycle, request, log, upload, transcripts, channel, ticket, restart } = await arrange();
    log.send.mockImplementationOnce(async (payload: any) => {
      await upload(payload);
      throw new Error("connection reset");
    });

    await expect(lifecycle.close(request())).resolves.toMatchObject({ outcome: "pending" });
    expect(channel.delete).not.toHaveBeenCalled();
    await restart();

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(ticket).toMatchObject({ status: "CLOSED", transcriptMessageId: transcripts[0].id });
  });

  it("waits before repeating an upload that may still arrive, then uploads once", async () => {
    const { lifecycle, request, log, channel, ticket, restart } = await arrange();
    log.send.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.close(request());

    await restart(MINUTE);
    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).not.toHaveBeenCalled();

    await restart(10 * MINUTE);
    expect(log.send).toHaveBeenCalledTimes(2);
    expect(ticket.status).toBe("CLOSED");
  });

  it("keeps the channel when the upload is refused, and finishes on retry", async () => {
    const { lifecycle, request, log, channel, ticket, restart } = await arrange();
    log.send.mockRejectedValueOnce(refused(40005, 413));

    await expect(lifecycle.close(request())).rejects.toThrow("refused the transcript upload");
    expect(channel.delete).not.toHaveBeenCalled();
    expect(ticket).toMatchObject({ status: "CLOSING", transcriptMessageId: null, attemptCount: 1 });

    await restart();
    expect(ticket.status).toBe("CLOSED");
  });

  it("does not delete the channel until the upload is recorded, and does not upload twice", async () => {
    const { db, lifecycle, request, log, channel, ticket, restart } = await arrange();
    const write = db.ticket.updateMany.getMockImplementation();
    db.ticket.updateMany.mockImplementation(async (args: any) => {
      if (args.data.transcriptMessageId) throw new Error("database went away");
      return write(args);
    });
    await expect(lifecycle.close(request())).rejects.toThrow("Closing did not finish");
    expect(channel.delete).not.toHaveBeenCalled();
    db.ticket.updateMany.mockImplementation(write);

    await restart();

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(ticket.status).toBe("CLOSED");
  });

  it("retries a failed channel deletion without archiving again", async () => {
    const { lifecycle, request, log, channel, ticket, restart } = await arrange();
    channel.delete.mockRejectedValueOnce(refused(50013, 403));

    await expect(lifecycle.close(request())).rejects.toThrow("could not be deleted");
    expect(ticket).toMatchObject({ status: "CLOSING" });
    expect(ticket.openKey).not.toBeNull();

    await restart();

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).toHaveBeenCalledTimes(2);
    expect(ticket.status).toBe("CLOSED");
  });

  it("uploads again if the recorded transcript was removed before the channel was deleted", async () => {
    const { lifecycle, request, log, channel, transcripts, ticket, restart } = await arrange();
    channel.delete.mockRejectedValueOnce(refused(50013, 403));
    await lifecycle.close(request()).catch(() => undefined);
    transcripts.splice(0);

    await restart();

    expect(log.send).toHaveBeenCalledTimes(2);
    expect(ticket.status).toBe("CLOSED");
  });

  it("finishes after a restart that happened between deleting and recording", async () => {
    const { db, lifecycle, request, log, ticket, restart } = await arrange();
    const write = db.ticket.updateMany.getMockImplementation();
    db.ticket.updateMany.mockImplementation(async (args: any) => {
      if (args.data.status === "CLOSED") throw new Error("database went away");
      return write(args);
    });
    await lifecycle.close(request()).catch(() => undefined);
    db.ticket.updateMany.mockImplementation(write);

    await restart();

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(ticket.status).toBe("CLOSED");
  });

  it("does not call a ticket closed if its channel vanished before it was archived", async () => {
    const { lifecycle, request, log, guild, channel, ticket, restart } = await arrange();
    log.send.mockRejectedValueOnce(refused(50013, 403));
    await lifecycle.close(request()).catch(() => undefined);
    delete guild.channelMap[channel.id];

    await restart();

    expect(ticket).toMatchObject({ status: "FAILED", openKey: null, lastErrorCode: "channel_deleted_before_archive" });
  });

  it("retries clearing screenshot references after a ticket channel was deleted and settlement failed", async () => {
    const { db, lifecycle, openRequest, guild, channel, ticket, client, service } = await arrange();
    db.tables.recruitment.push({ ticketId: ticket.id, guildId: guild.id, settledAt: null });
    db.tables.recruitmentAccount.push({
      id: "account-with-temporary-screenshot",
      ticketId: ticket.id,
      playerTag: "#2QG2C08UP",
      baseEvidenceChannelId: channel.id,
      baseEvidenceMessageId: "700000000000000001",
    });
    db.ticketRecruitmentAccount.updateMany.mockRejectedValueOnce(new Error("temporary database failure"));
    delete guild.channelMap[channel.id];

    await lifecycle.open(openRequest);

    expect(ticket.status).toBe("FAILED");
    expect(db.tables.recruitmentAccount[0].baseEvidenceMessageId).toBe("700000000000000001");

    await service().recoverPending(client);

    expect(db.tables.recruitmentAccount[0]).toMatchObject({
      baseEvidenceChannelId: null,
      baseEvidenceMessageId: null,
    });
    expect(db.tables.recruitment[0].settledAt).toBeInstanceOf(Date);
  });
});

/** Purpose: close a ticket whose channel refuses its first deletion, leaving an archive recorded. */
async function archivedButNotDeleted() {
  const setup = await arrange();
  setup.say("before capture");
  setup.channel.delete.mockRejectedValueOnce(refused(50013, 403));
  await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("could not be deleted");
  expect(setup.ticket.transcriptMessageId).not.toBeNull();
  return setup;
}

/** Purpose: assert the channel survived every attempt after the one that was refused. */
function expectKept(setup: Awaited<ReturnType<typeof arrange>>, attempts = 1) {
  expect(setup.channel.delete).toHaveBeenCalledTimes(attempts);
  expect(setup.ticket.status).toBe("CLOSING");
}

const SOME_THREAD = { threads: new Collection([["1", {}]]) };
const NO_THREADS = { threads: new Collection() };

describe("history posted after the transcript was captured", () => {
  it("is archived again before a retried deletion", async () => {
    const setup = await archivedButNotDeleted();
    setup.say("posted by an admin later");

    await setup.restart();

    expect(setup.transcripts).toHaveLength(2);
    expect(uploadedHtml(setup.transcripts[1])).toContain("posted by an admin later");
    expect(setup.ticket).toMatchObject({ status: "CLOSED", transcriptMessageId: setup.transcripts[1].id });
  });

  it("is noticed even when it arrives during the upload itself", async () => {
    const setup = await arrange();
    setup.log.send.mockImplementationOnce(async (payload: any) => {
      setup.say("slipped in during upload");
      return setup.upload(payload);
    });
    setup.channel.delete.mockImplementationOnce(async () => {
      expect(uploadedHtml(setup.transcripts.at(-1))).toContain("slipped in during upload");
    });

    await expect(setup.lifecycle.close(setup.request())).resolves.toMatchObject({ outcome: "closed" });

    expect(setup.transcripts).toHaveLength(2);
  });

  it("includes an edit to a message that was already captured", async () => {
    const setup = await archivedButNotDeleted();
    setup.messages.at(-1).content = "rewritten afterwards";

    await setup.restart();

    expect(uploadedHtml(setup.transcripts.at(-1))).toContain("rewritten afterwards");
    expect(setup.ticket.status).toBe("CLOSED");
  });

  it("keeps the channel while messages keep arriving", async () => {
    const setup = await arrange();
    setup.log.send.mockImplementation(async (payload: any) => {
      setup.say("still talking");
      return setup.upload(payload);
    });

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("still changing");

    expect(setup.log.send).toHaveBeenCalledTimes(2);
    expectKept(setup, 0);
  });
});

describe("the archive at the moment of deletion", () => {
  it("must still be restricted, even straight after the first upload", async () => {
    const setup = await arrange();
    setup.log.send.mockImplementationOnce(async (payload: any) => {
      setup.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));
      return setup.upload(payload);
    });

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("not set up safely");

    expectKept(setup, 0);
  });

  it("must still be restricted on a retry", async () => {
    const setup = await archivedButNotDeleted();
    setup.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));

    await setup.restart();

    expectKept(setup);
    expect(setup.log.send).toHaveBeenCalledTimes(1);
  });

  it("must be restricted when an unconfirmed upload is recovered", async () => {
    const setup = await arrange();
    setup.log.send.mockImplementationOnce(async (payload: any) => {
      await setup.upload(payload);
      throw new Error("connection reset");
    });
    await setup.lifecycle.close(setup.request());
    setup.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));

    await setup.restart();

    expectKept(setup, 0);
  });

  it("must be in the transcript channel that is configured now", async () => {
    const setup = await archivedButNotDeleted();
    const other = "300000000000000099";
    setup.guild.channelMap[other] = { ...setup.log, id: other };
    setup.db.tables.config[0].transcriptChannelId = other;

    await setup.restart();

    expectKept(setup);
    expect(setup.log.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["lost its attachment", (message: any) => (message.attachments = new Collection())],
    ["carries a different file", (message: any) => (message.attachments = new Collection([["x", { name: "x.png" }]]))],
    ["was not posted by the bot", (message: any) => (message.author = { id: STRANGER })],
  ])("is uploaded again if its message %s", async (_name, damage) => {
    const setup = await archivedButNotDeleted();
    damage(setup.transcripts[0]);

    await setup.restart();

    expect(setup.log.send).toHaveBeenCalledTimes(2);
    expect(setup.ticket).toMatchObject({ status: "CLOSED", transcriptMessageId: setup.transcripts[1].id });
  });

  it("keeps the channel when the archive cannot be checked", async () => {
    const setup = await archivedButNotDeleted();
    setup.log.messages.fetch.mockRejectedValue(refused(50013, 403));

    await setup.restart();

    expectKept(setup);
  });

  it("is not reported closed if the channel and the archive are both gone", async () => {
    const setup = await archivedButNotDeleted();
    delete setup.guild.channelMap[setup.channel.id];
    setup.transcripts.splice(0);

    await setup.restart();

    expect(setup.ticket).toMatchObject({ status: "FAILED", lastErrorCode: "archive_missing" });
  });
});

describe("threads at the moment of deletion", () => {
  it.each([
    ["an active thread", "active"],
    ["an archived public thread", "public"],
    ["an archived private thread", "private"],
  ])("keeps the channel when %s appears before a retry", async (_name, kind) => {
    const setup = await archivedButNotDeleted();
    if (kind === "active") setup.channel.threads.fetchActive.mockResolvedValue(SOME_THREAD);
    else {
      setup.channel.threads.fetchArchived.mockImplementation(async (options: any) =>
        options.type === kind ? SOME_THREAD : NO_THREADS,
      );
    }

    await setup.restart();

    expectKept(setup);
  });

  it("asks for every private thread, not only joined ones", async () => {
    const setup = await arrange();

    await setup.lifecycle.close(setup.request());

    expect(setup.channel.threads.fetchArchived).toHaveBeenCalledWith({ type: "private", fetchAll: true }, false);
  });

  it("refuses without Manage Threads, since private threads would be hidden", async () => {
    const setup = await arrange();
    setup.channel.permissionsFor.mockReturnValue(
      new PermissionsBitField(PermissionsBitField.All).remove(
        PermissionFlagsBits.ManageThreads,
        PermissionFlagsBits.Administrator,
      ),
    );

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("Manage Threads");
    expect(setup.ticket.status).toBe("OPEN");
    expect(setup.channel.delete).not.toHaveBeenCalled();
  });

  it.each([
    ["listing fails", async () => Promise.reject(refused(50013, 403))],
    ["the list is incomplete", async () => ({ threads: new Collection(), hasMore: true })],
  ])("keeps the channel when %s", async (_name, answer) => {
    const setup = await archivedButNotDeleted();
    setup.channel.threads.fetchArchived.mockImplementation(answer);

    await setup.restart();

    expectKept(setup);
  });

  it("never tells staff to delete or export anything", async () => {
    const setup = await arrange();
    setup.channel.threads.fetchActive.mockResolvedValue(SOME_THREAD);

    const error = await setup.lifecycle.close(setup.request()).catch((caught) => caught);

    expect(error.message).toContain("has threads");
    expect(error.message).not.toMatch(/delete|export|save/i);
  });
});

describe("opening without the Message Content intent", () => {
  it("creates no ticket or channel", async () => {
    const setup = await arrange();
    await setup.lifecycle.close(setup.request());
    setup.guild.client.options = { intents: new IntentsBitField() };

    await expect(setup.lifecycle.open(setup.openRequest)).rejects.toThrow("No ticket was created");

    expect(setup.db.tables.ticket).toHaveLength(1);
    expect(setup.guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it("does not let recovery finish an interrupted opening", async () => {
    const setup = await arrange();
    await setup.lifecycle.close(setup.request());
    setup.guild.channels.create.mockRejectedValueOnce(new Error("timeout"));
    await setup.lifecycle.open(setup.openRequest);
    setup.guild.client.options = { intents: new IntentsBitField() };

    await setup.restart(10 * MINUTE);

    expect(setup.guild.channels.create).toHaveBeenCalledTimes(2);
    expect(setup.db.tables.ticket[1]).toMatchObject({ status: "PROVISIONING", channelId: null });
  });
});

describe("archive message and recruitment summary", () => {
  it("posts an Download Transcript button bound to the ticket, beside the downloadable HTML", async () => {
    const { lifecycle, request, ticket, transcripts } = await arrange();

    await lifecycle.close(request());

    const payload = transcripts[0].payload;
    expect(payload.files).toHaveLength(1);
    expect(payload.files[0].name).toMatch(/\.html(\.gz)?$/);
    const [row] = payload.components.map((component: any) => component.toJSON());
    expect(row.components).toHaveLength(1);
    expect(row.components[0]).toMatchObject({ label: "Download Transcript", custom_id: `ticket:transcript-open:${ticket.id}` });
    expect(JSON.stringify(row)).not.toMatch(/discordapp|https?:/);
  });

  it("archives persisted verification records with their attribution, and still closes intact", async () => {
    const { lifecycle, request, ticket, db, transcripts, say, channel } = await arrange();
    say("my weight is 150k, approved by someone");
    // The evidence sweep reads history newest first, which the shared fake does not model.
    const paged = channel.messages.fetch;
    channel.messages.fetch = vi.fn(async (options: any) =>
      typeof options === "string"
        ? paged({ message: options })
        : options.after || options.message
          ? paged(options)
          : paged({ ...options, after: "0" }),
    );
    db.tables.recruitment.push({ ticketId: ticket.id, guildId: ticket.guildId, readyAt: new Date("2026-12-01T00:00:00Z") });
    db.tables.recruitmentAccount.push({
      id: "a1",
      ticketId: ticket.id,
      playerTag: "#2QG2C08UP",
      playerName: "Iron Chief",
      claimedWeight: 150000,
      weightRevision: 2,
      weightStatus: "APPROVED",
      weightReasons: [],
      weightNote: null,
      weightDecidedByUserId: STAFF,
      weightDecidedAt: new Date("2026-12-02T08:30:00Z"),
      baseRevision: 3,
      baseStatus: "PENDING",
      baseReasons: [],
      baseNote: null,
      // Left over from an earlier revision: not a current decision.
      baseDecidedByUserId: ADMIN,
      baseDecidedAt: new Date("2026-12-01T00:00:00Z"),
    });

    await expect(lifecycle.close(request())).resolves.toEqual({ outcome: "closed", number: 1 });

    const html = uploadedHtml(transcripts[0]);
    expect(html).toContain("Recruitment verification");
    expect(html).toContain("Iron Chief");
    expect(html).toContain("150,000");
    expect(html).toContain(`user ${STAFF}`);
    expect(html).toContain("2026-12-02 08:30 UTC");
    expect(html).not.toContain(`user ${ADMIN}`);
    expect(html).not.toContain("2026-12-01 00:00 UTC");
  });

  it("omits the summary for a ticket without recruitment", async () => {
    const { lifecycle, request, transcripts } = await arrange();

    await lifecycle.close(request());

    expect(uploadedHtml(transcripts[0])).not.toContain("Recruitment verification");
  });
});

describe("archive identity covers the transcript format and verification records", () => {
  /** Purpose: add one recruitment account and let the fake channel answer the evidence sweep's newest-first reads. */
  function recruit(setup: Awaited<ReturnType<typeof arrange>>, extra: Record<string, unknown> = {}) {
    const { db, ticket, channel } = setup;
    const paged = channel.messages.fetch;
    channel.messages.fetch = vi.fn(async (options: any) =>
      typeof options === "string"
        ? paged({ message: options })
        : options.after || options.message
          ? paged(options)
          : paged({ ...options, after: "0" }),
    );
    db.tables.recruitment.push({ ticketId: ticket.id, guildId: ticket.guildId, readyAt: new Date("2026-12-01T00:00:00Z") });
    const account = {
      id: "a1",
      ticketId: ticket.id,
      playerTag: "#2QG2C08UP",
      playerName: "Iron Chief",
      claimedWeight: 150000,
      weightRevision: 1,
      weightStatus: "APPROVED",
      weightReasons: [],
      weightNote: null,
      weightDecidedByUserId: STAFF,
      weightDecidedAt: new Date("2026-12-02T08:30:00Z"),
      baseRevision: 1,
      baseStatus: "APPROVED",
      baseReasons: [],
      baseNote: null,
      baseDecidedByUserId: STAFF,
      baseDecidedAt: new Date("2026-12-02T08:45:00Z"),
      baseEvidenceChannelId: null,
      baseEvidenceMessageId: null,
      ...extra,
    };
    db.tables.recruitmentAccount.push(account);
    return account;
  }

  it("re-archives an old-format archive even when the channel history is empty", async () => {
    const setup = await archivedButNotDeleted();
    // The old digest covered messages only; for an empty channel that is the hash of nothing.
    const legacy = createHash("sha256").update("").digest("hex").slice(0, 32);
    setup.messages.splice(0);
    setup.transcripts[0].attachments = new Collection([
      ["1", { name: `ticket-${setup.ticket.number}-${setup.ticket.id}-${legacy}.html` }],
    ]);

    await setup.restart();

    expect(setup.log.send).toHaveBeenCalledTimes(2);
    expect(setup.ticket).toMatchObject({ status: "CLOSED", transcriptMessageId: setup.transcripts[1].id });
    expect(setup.transcripts[1].payload.files[0].name).not.toContain(legacy);
  });

  it("re-archives when only a recorded decision changed after the archive was saved", async () => {
    const setup = await arrange();
    const account = recruit(setup, { baseStatus: "PENDING", baseDecidedByUserId: null, baseDecidedAt: null });
    setup.channel.delete.mockRejectedValueOnce(refused(50013, 403));
    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("could not be deleted");
    expect(uploadedHtml(setup.transcripts[0])).not.toContain("2026-12-02 08:45 UTC");
    Object.assign(account, { baseStatus: "APPROVED", baseDecidedByUserId: ADMIN, baseDecidedAt: new Date("2026-12-03T00:00:00Z") });

    await setup.restart();

    expect(setup.transcripts).toHaveLength(2);
    expect(uploadedHtml(setup.transcripts[1])).toContain(`user ${ADMIN}`);
    expect(setup.ticket.status).toBe("CLOSED");
  });

  it("is stable across recapture and ignores live name lookups", async () => {
    const setup = await arrange();
    recruit(setup);
    setup.channel.delete.mockRejectedValueOnce(refused(50013, 403));
    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("could not be deleted");
    const original = setup.guild.members.fetch;
    setup.guild.members.fetch = vi.fn(async (arg: any) =>
      typeof arg === "string" ? { user: { username: "renamed" } } : original(arg),
    );

    await setup.restart();

    expect(setup.transcripts).toHaveLength(1);
    expect(setup.ticket.status).toBe("CLOSED");
    expect(uploadedHtml(setup.transcripts[0])).not.toContain("renamed");
  });

  it("keeps an approved base's reviewer and time after the screenshot copy is cleaned up", async () => {
    const setup = await arrange();
    const copy: any = chatMessage(`Dusk evidence · ticket #${setup.ticket.number} · #2QG2C08UP · base r1`, {
      author: { id: BOT_ID },
    });
    copy.delete = vi.fn(async () => void setup.messages.splice(setup.messages.indexOf(copy), 1));
    setup.messages.push(copy);
    recruit(setup, { baseEvidenceChannelId: setup.channel.id, baseEvidenceMessageId: copy.id });

    await expect(setup.lifecycle.close(setup.request())).resolves.toEqual({ outcome: "closed", number: 1 });

    expect(copy.delete).toHaveBeenCalled();
    const html = uploadedHtml(setup.transcripts[0]);
    expect(html).toContain(`Reviewer: user ${STAFF}`);
    expect(html).toContain("2026-12-02 08:45 UTC");
    expect(html).not.toContain("Dusk evidence");
    expect(setup.db.tables.recruitmentAccount[0]).toMatchObject({
      baseStatus: "APPROVED",
      baseDecidedByUserId: STAFF,
      baseEvidenceMessageId: null,
    });
  });
});

describe("Message Content intent opt-in", () => {
  it.each([
    [{}, false],
    [{ DISCORD_MESSAGE_CONTENT_INTENT: "false" }, false],
    [{ DISCORD_MESSAGE_CONTENT_INTENT: "true" }, true],
  ])("%o requests it: %s", (env, expected) => {
    expect(isMessageContentIntentRequested(env as NodeJS.ProcessEnv)).toBe(expected);
  });
});
