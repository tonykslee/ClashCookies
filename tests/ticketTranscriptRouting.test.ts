import { ChannelType, Collection, PermissionsBitField } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { TicketConfigService } from "../src/services/tickets/TicketConfigService";
import { TicketSearchService } from "../src/services/tickets/TicketSearchService";
import { effectiveTranscriptRouting } from "../src/services/tickets/ticketTranscriptRouting";
import {
  ADMIN_ROLE_ID,
  BOT_ID,
  BOT_ROLE_ID,
  CATEGORY_ID,
  GUILD_ID,
  OTHER_ROLE_ID,
  STAFF_ROLE_ID,
  TRANSCRIPT_ID,
  fakeChannel,
} from "./helpers/ticketFakes";
import { ADMIN, DEV, OPENER, STAFF, STRANGER, arrange, chatMessage, refused, uploadedHtml } from "./helpers/ticketHarness";
import { ACCOUNT_A, arrangeRecruitment } from "./helpers/recruitmentHarness";
import { TicketPanelService } from "../src/services/tickets/TicketPanelService";

/** Mods read the guild default archive; Operations have their own channel and role. */
const MODS_ROLE = STAFF_ROLE_ID;
const OPS_ROLE = OTHER_ROLE_ID;
const OPS_CHANNEL = "300000000000000077";
const OPS_USER = "500000000000000020";

/** Purpose: the Operations archive channel, visible only to Operations (and administrators and the bot). */
function addOpsChannel(guild: any) {
  const viewers = [OPS_ROLE, ADMIN_ROLE_ID, BOT_ROLE_ID];
  const ops = fakeChannel({ id: OPS_CHANNEL, type: ChannelType.GuildText, viewerRoleIds: viewers, memberViewerIds: [BOT_ID] });
  const archive: any[] = [];
  ops.isTextBased = () => true;
  (ops as any).messages.fetch = vi.fn(async (options: any) => {
    if (options.message) {
      const found = archive.find((message) => message.id === options.message);
      if (!found) throw refused(10008, 404);
      return found;
    }
    return new Collection(archive.map((message) => [message.id, message]));
  });
  ops.send = vi.fn(async (payload: any) => {
    const message = chatMessage(payload.content, {
      author: { id: BOT_ID },
      attachments: new Collection(payload.files.map((file: any) => [file.name, { name: file.name }])),
      payload,
    });
    archive.push(message);
    return message;
  });
  guild.channelMap[OPS_CHANNEL] = ops;
  return { ops, archive, viewers };
}

/** Purpose: a guild with Mods (default) and Operations (override) types and one open ticket of each. */
async function setup() {
  const base = await arrange();
  const { db, guild, lifecycle, members } = base;
  const config = new TicketConfigService(db);

  const { ops, archive, viewers } = addOpsChannel(guild);

  const opsType = await config.createType(guild, {
    key: "ops",
    label: "Operations",
    categoryId: CATEGORY_ID,
    staffRoleIds: [OPS_ROLE],
    panelKey: "main",
  });
  await config.setOpeningMessage(GUILD_ID, opsType.id, { title: null, body: "Hello ops" });
  await config.updateType(guild, "ops", { transcriptChannelId: OPS_CHANNEL, transcriptViewerRoleIds: [OPS_ROLE] });
  await config.setTypeEnabled(guild, "ops", true);

  members.set(OPS_USER, { roleIds: [OPS_ROLE] });
  members.set(STRANGER, { roleIds: [] });
  const opener2 = { id: STRANGER, username: "alice2", displayName: "Alice Two", bot: false };
  await lifecycle.open({ ...base.openRequest, typeId: opsType.id, opener: opener2 });
  const [modsTicket, opsTicket] = db.tables.ticket as any[];
  // Each fake channel deletes itself, not whichever channel was created last.
  for (const row of [modsTicket, opsTicket]) {
    const found = guild.channelMap[row.channelId];
    found.delete = vi.fn(async () => {
      delete guild.channelMap[row.channelId];
    });
  }
  const closeRequest = (row: any) => ({ guild, ticketId: row.id, userId: ADMIN, channelId: row.channelId });
  const search = new TicketSearchService(db, DEV);
  const numbers = async (user: string, query = "alice") =>
    (await search.search(guild, user, query)).hits.map((hit) => hit.number).sort();
  return { ...base, config, ops, archive, viewers, opsType, modsTicket, opsTicket, closeRequest, search, numbers };
}

/** Purpose: the Operations channel stops being private while the ticket's history is being read. */
function exposeOpsDuringCapture(h: Awaited<ReturnType<typeof setup>>) {
  const channel = h.guild.channelMap[h.opsTicket.channelId];
  const fetch = channel.messages.fetch.getMockImplementation()!;
  channel.messages.fetch.mockImplementation(async (options: any) => {
    h.ops.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));
    return fetch(options);
  });
  return () => {
    channel.messages.fetch.mockImplementation(fetch);
    h.ops.permissionsFor.mockImplementation(
      (target: { id: string }) =>
        new PermissionsBitField(
          target.id === BOT_ID ? PermissionsBitField.All : [OPS_ROLE, ADMIN_ROLE_ID, BOT_ROLE_ID].includes(target.id) ? 1n << 10n : 0n,
        ),
    );
  };
}

describe("per-type transcript routing", () => {
  it("resolves each field independently and inherits what is unset", () => {
    const guild = { transcriptChannelId: "g", transcriptViewerRoleIds: ["a"] };
    expect(effectiveTranscriptRouting(guild, { transcriptChannelId: null, transcriptViewerRoleIds: [] })).toEqual({
      channelId: "g", viewerRoleIds: ["a"], channelSource: "guild", rolesSource: "guild",
    });
    expect(effectiveTranscriptRouting(guild, { transcriptChannelId: "t", transcriptViewerRoleIds: null })).toMatchObject({
      channelId: "t", viewerRoleIds: ["a"], channelSource: "type", rolesSource: "guild",
    });
    expect(effectiveTranscriptRouting(guild, { transcriptChannelId: null, transcriptViewerRoleIds: ["b"] })).toMatchObject({
      channelId: "g", viewerRoleIds: ["b"], channelSource: "guild", rolesSource: "type",
    });
  });

  it("keeps separate archives: each type's transcript goes only to its own channel", async () => {
    const h = await setup();
    await h.lifecycle.close(h.closeRequest(h.modsTicket));
    await h.lifecycle.close(h.closeRequest(h.opsTicket));
    expect(h.modsTicket.status).toBe("CLOSED");
    expect(h.opsTicket.status).toBe("CLOSED");
    expect(h.modsTicket.transcriptChannelId).toBe(TRANSCRIPT_ID);
    expect(h.opsTicket.transcriptChannelId).toBe(OPS_CHANNEL);
    expect(h.transcripts).toHaveLength(1);
    expect(h.archive).toHaveLength(1);
    expect(h.archive[0].content).toContain(`Ticket #${h.opsTicket.number}`);
    expect(h.transcripts[0].content).toContain(`Ticket #${h.modsTicket.number}`);
  });
});

describe("configuring and clearing an override", () => {
  it("validates privacy and bot permissions, and stores nothing when unsafe", async () => {
    const h = await setup();
    // Visible to Members beyond Operations: rejected, and the previous override stays in force.
    h.ops.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));
    await expect(
      h.config.updateType(h.guild, "ops", { transcriptViewerRoleIds: [OPS_ROLE] }),
    ).rejects.toThrow("visible beyond");
    expect(h.db.tables.type.find((row: any) => row.key === "ops")).toMatchObject({
      transcriptChannelId: OPS_CHANNEL,
      transcriptViewerRoleIds: [OPS_ROLE],
    });
    // A channel that does not exist is not accepted either.
    await expect(h.config.updateType(h.guild, "support", { transcriptChannelId: "999999999999999999" })).rejects.toThrow();
    expect(h.db.tables.type.find((row: any) => row.key === "support").transcriptChannelId ?? null).toBeNull();
  });

  it("clears the override to restore inheritance, independently per field", async () => {
    const h = await setup();
    // Clearing only the roles would leave the Operations channel readable beyond the inherited Mods.
    await expect(h.config.updateType(h.guild, "ops", { transcriptViewerRoleIds: null })).rejects.toThrow("visible beyond");
    expect(h.db.tables.type.find((row: any) => row.key === "ops")).toMatchObject({
      transcriptChannelId: OPS_CHANNEL,
      transcriptViewerRoleIds: [OPS_ROLE],
    });
    await h.config.updateType(h.guild, "ops", { transcriptChannelId: null, transcriptViewerRoleIds: null });
    const row = h.db.tables.type.find((entry: any) => entry.key === "ops");
    expect(row.transcriptChannelId).toBeNull();
    expect(effectiveTranscriptRouting(
      { transcriptChannelId: TRANSCRIPT_ID, transcriptViewerRoleIds: [MODS_ROLE] }, row,
    )).toMatchObject({ channelId: TRANSCRIPT_ID, viewerRoleIds: [MODS_ROLE] });
    // Inheriting again, Operations tickets now archive to the default channel.
    await h.lifecycle.close(h.closeRequest(h.opsTicket));
    expect(h.opsTicket.transcriptChannelId).toBe(TRANSCRIPT_ID);
    expect(h.archive).toHaveLength(0);
  });
});

describe("invalid overrides never fall back to the default channel", () => {
  it("keeps the ticket closing and posts nothing anywhere while the override is unsafe", async () => {
    const h = await setup();
    const restore = exposeOpsDuringCapture(h);
    await expect(h.lifecycle.close(h.closeRequest(h.opsTicket))).rejects.toThrow("not set up safely");
    expect(h.opsTicket.status).toBe("CLOSING");
    expect(h.log.send).not.toHaveBeenCalled();
    expect(h.ops.send).not.toHaveBeenCalled();
    // Recovery keeps refusing rather than using the default channel.
    await h.restart();
    expect(h.opsTicket.status).toBe("CLOSING");
    expect(h.log.send).not.toHaveBeenCalled();
    // Fixing the channel lets the same ticket close into the override.
    restore();
    await h.restart();
    expect(h.opsTicket.status).toBe("CLOSED");
    expect(h.opsTicket.transcriptChannelId).toBe(OPS_CHANNEL);
    expect(h.log.send).not.toHaveBeenCalled();
  });

  it("refuses to open a ticket whose type's override is unusable, without touching the default", async () => {
    const h = await setup();
    delete h.guild.channelMap[OPS_CHANNEL];
    await expect(
      h.lifecycle.open({ ...h.openRequest, typeId: h.opsType.id, opener: { id: OPENER, username: "x", displayName: "x", bot: false } }),
    ).rejects.toThrow();
    expect(h.db.tables.ticket).toHaveLength(2);
  });
});

describe("search enforces per-ticket archive access", () => {
  it("shows each role only its own type's tickets, and administrators all", async () => {
    const h = await setup();
    expect(await h.numbers(STAFF)).toEqual([h.modsTicket.number]);
    expect(await h.numbers(OPS_USER)).toEqual([h.opsTicket.number]);
    expect(await h.numbers(ADMIN)).toEqual([h.modsTicket.number, h.opsTicket.number]);
    await expect(h.search.search(h.guild, STRANGER, "alice")).rejects.toThrow("Only transcript staff");
  });

  it("does not leak the other type's tickets by number, name, count or paging", async () => {
    const h = await setup();
    expect(await h.numbers(STAFF, String(h.opsTicket.number))).toEqual([]);
    expect(await h.numbers(STAFF, "Alice Two")).toEqual([]);
    const result = await h.search.search(h.guild, STAFF, "alice");
    expect(result.more).toBe(false);
    expect(JSON.stringify(result)).not.toContain("Operations");
  });

  it("applies the same isolation to managing a ticket's players", async () => {
    const h = await setup();
    const target = { number: h.opsTicket.number, channelId: "x" };
    const denied = await h.search.addPlayer(h.guild, STAFF, target, "#PYLQGRJC", null).catch((error) => error);
    const missing = await h.search.addPlayer(h.guild, STAFF, { number: 999, channelId: "x" }, "#PYLQGRJC", null).catch((error) => error);
    expect(denied.message).toContain("Only ticket staff");
    // The same answer whether or not the ticket exists, so existence is not revealed.
    expect(missing.message).toBe(denied.message);
    await expect(h.search.addPlayer(h.guild, OPS_USER, target, "#PYLQGRJC", "Player")).resolves.toMatchObject({
      number: h.opsTicket.number,
    });
  });

  it("follows a type's effective roles when its override changes", async () => {
    const h = await setup();
    await h.config.updateType(h.guild, "ops", { transcriptChannelId: null, transcriptViewerRoleIds: null });
    await expect(h.search.search(h.guild, OPS_USER, "alice")).rejects.toThrow("Only transcript staff");
    expect(await h.numbers(STAFF)).toEqual([h.modsTicket.number, h.opsTicket.number]);
  });
});

describe("configuration changes during closure", () => {
  it("uses the new destination if the change lands before any transcript was uploaded", async () => {
    const h = await setup();
    exposeOpsDuringCapture(h);
    await expect(h.lifecycle.close(h.closeRequest(h.opsTicket))).rejects.toThrow("not set up safely");
    expect(h.opsTicket.status).toBe("CLOSING");
    expect(h.opsTicket.transcriptChannelId ?? null).toBeNull();
    await h.config.updateType(h.guild, "ops", { transcriptChannelId: null, transcriptViewerRoleIds: null });
    await h.restart();
    expect(h.opsTicket.status).toBe("CLOSED");
    expect(h.opsTicket.transcriptChannelId).toBe(TRANSCRIPT_ID);
    expect(h.ops.send).not.toHaveBeenCalled();
  });

  it("keeps an archived-but-not-deleted ticket on its recorded channel and refuses a diverging override", async () => {
    const h = await setup();
    const channel = h.guild.channelMap[h.opsTicket.channelId];
    channel.delete.mockRejectedValueOnce(refused(50013, 403));
    await expect(h.lifecycle.close(h.closeRequest(h.opsTicket))).rejects.toThrow("could not be deleted");
    expect(h.opsTicket).toMatchObject({ status: "CLOSING", transcriptChannelId: OPS_CHANNEL });
    expect(h.archive).toHaveLength(1);

    // An admin switches the override while closure is pending. Nothing is re-uploaded elsewhere
    // and the channel is not deleted over a transcript whose location no longer matches.
    await h.config.updateType(h.guild, "ops", { transcriptChannelId: null, transcriptViewerRoleIds: null });
    await h.restart();
    expect(h.opsTicket.status).toBe("CLOSING");
    expect(h.log.send).not.toHaveBeenCalled();
    expect(h.archive).toHaveLength(1);

    // Restoring the override lets recovery finish with the single existing transcript.
    await h.config.updateType(h.guild, "ops", { transcriptChannelId: OPS_CHANNEL, transcriptViewerRoleIds: [OPS_ROLE] });
    await h.restart();
    expect(h.opsTicket.status).toBe("CLOSED");
    expect(h.archive).toHaveLength(1);
    expect(h.log.send).not.toHaveBeenCalled();
  });

  it("a type's change never affects a closure of another type's ticket", async () => {
    const h = await setup();
    await h.config.updateType(h.guild, "ops", { transcriptChannelId: null, transcriptViewerRoleIds: null });
    await h.lifecycle.close(h.closeRequest(h.modsTicket));
    expect(h.modsTicket.transcriptChannelId).toBe(TRANSCRIPT_ID);
    expect(h.modsTicket.status).toBe("CLOSED");
  });
});

describe("historical archives keep their audience", () => {
  it("does not expose an already archived ticket to roles added to the type later", async () => {
    const h = await setup();
    await h.lifecycle.close(h.closeRequest(h.opsTicket));
    expect(h.opsTicket.transcriptViewerRoleIds).toEqual([OPS_ROLE]);
    expect(await h.numbers(OPS_USER)).toEqual([h.opsTicket.number]);
    // Mods are added to Operations' readers (and to the channel) after the archive was written.
    h.viewers.push(MODS_ROLE);
    await h.config.updateType(h.guild, "ops", { transcriptViewerRoleIds: [OPS_ROLE, MODS_ROLE] });
    expect(await h.numbers(STAFF)).toEqual([h.modsTicket.number]);
    expect(await h.numbers(OPS_USER)).toEqual([h.opsTicket.number]);
    const denied = await h.search.addPlayer(h.guild, STAFF, { number: h.opsTicket.number, channelId: "x" }, "#PYLQGRJC", null).catch((e) => e);
    expect(denied.message).toContain("Only ticket staff");
    // The roles recorded for a closed ticket never change with later configuration.
    expect(h.opsTicket.transcriptViewerRoleIds).toEqual([OPS_ROLE]);
  });

  it("lets newly authorized roles read tickets archived after the change", async () => {
    const h = await setup();
    h.viewers.push(MODS_ROLE);
    await h.config.updateType(h.guild, "ops", { transcriptViewerRoleIds: [OPS_ROLE, MODS_ROLE] });
    await h.lifecycle.close(h.closeRequest(h.opsTicket));
    expect(h.opsTicket.transcriptViewerRoleIds).toEqual([OPS_ROLE, MODS_ROLE]);
    expect(await h.numbers(STAFF)).toEqual([h.modsTicket.number, h.opsTicket.number]);
  });

  it("restricts an archive with an unknown historical audience to administrators", async () => {
    const h = await setup();
    Object.assign(h.modsTicket, { status: "CLOSED", transcriptChannelId: TRANSCRIPT_ID, transcriptMessageId: "1", transcriptViewerRoleIds: [] });
    Object.assign(h.opsTicket, { status: "CLOSED", transcriptChannelId: TRANSCRIPT_ID, transcriptMessageId: "2", transcriptViewerRoleIds: [] });
    // Neither today's default roles nor today's type roles are assumed to have been the audience.
    await expect(h.numbers(STAFF)).resolves.toEqual([]);
    await expect(h.numbers(OPS_USER)).resolves.toEqual([]);
    expect(await h.numbers(ADMIN)).toEqual([h.modsTicket.number, h.opsTicket.number]);
    const denied = await h.search.addPlayer(h.guild, STAFF, { number: h.modsTicket.number, channelId: "x" }, "#PYLQGRJC", null).catch((e) => e);
    expect(denied.message).toContain("Only ticket staff");
  });

  it("lets a historical audience search its archives after its role left every current configuration", async () => {
    const h = await setup();
    await h.lifecycle.close(h.closeRequest(h.opsTicket));
    // Operations is no longer configured anywhere; the member still holds the recorded role.
    await h.config.updateType(h.guild, "ops", { transcriptChannelId: null, transcriptViewerRoleIds: null });
    expect(await h.numbers(OPS_USER)).toEqual([h.opsTicket.number]);
    // A member with no recorded or current role is still refused outright.
    await expect(h.search.search(h.guild, STRANGER, "alice")).rejects.toThrow("Only transcript staff");
  });
});

describe("actual channel access is required for archives", () => {
  it("hides an archived ticket from a role holder who cannot view its channel, but not active ones", async () => {
    const h = await setup();
    await h.lifecycle.close(h.closeRequest(h.opsTicket));
    expect(await h.numbers(OPS_USER)).toEqual([h.opsTicket.number]);
    // Operations lose View Channel on the archive channel; the role list is unchanged.
    h.viewers.splice(h.viewers.indexOf(OPS_ROLE), 1);
    expect(await h.numbers(OPS_USER)).toEqual([]);
    const denied = await h.search.addPlayer(h.guild, OPS_USER, { number: h.opsTicket.number, channelId: "x" }, "#PYLQGRJC", null).catch((e) => e);
    expect(denied.message).toContain("Only ticket staff");
    expect(await h.numbers(ADMIN)).toContain(h.opsTicket.number);
  });

  it("keeps staff handling of active tickets, by role", async () => {
    const h = await setup();
    h.viewers.splice(h.viewers.indexOf(OPS_ROLE), 1);
    expect(await h.numbers(OPS_USER)).toEqual([h.opsTicket.number]);
    await expect(
      h.search.addPlayer(h.guild, OPS_USER, { number: h.opsTicket.number, channelId: "x" }, "#PYLQGRJC", "Player"),
    ).resolves.toMatchObject({ number: h.opsTicket.number });
  });

  it("requires Read Message History as well as View Channel, read fresh each time", async () => {
    const h = await setup();
    await h.lifecycle.close(h.closeRequest(h.opsTicket));
    const { PermissionFlagsBits } = await import("discord.js");
    const original = h.ops.permissionsFor.getMockImplementation()!;
    h.ops.permissionsFor.mockImplementation((target: any) =>
      target.roles ? new PermissionsBitField(PermissionFlagsBits.ViewChannel) : original(target),
    );
    expect(await h.numbers(OPS_USER)).toEqual([]);
    h.ops.permissionsFor.mockImplementation(original);
    h.guild.channels.fetch.mockClear();
    expect(await h.numbers(OPS_USER)).toEqual([h.opsTicket.number]);
    expect(h.guild.channels.fetch).toHaveBeenCalledWith(OPS_CHANNEL, { force: true });
  });

  it("limits the ticket-staff exception to the actual ticket channel", async () => {
    const h = await setup();
    const staffOnly = "500000000000000031";
    // A role that staffs Operations tickets but is not a transcript role anywhere.
    h.members.set(staffOnly, { roleIds: ["200000000000000009"] });
    h.opsTicket.staffRoleIds = ["200000000000000009"];
    const target = (channelId: string) => ({ number: h.opsTicket.number, channelId });
    const outside = await h.search.addPlayer(h.guild, staffOnly, target("elsewhere"), "#PYLQGRJC", null).catch((e) => e);
    expect(outside.message).toContain("Only ticket staff");
    await expect(h.search.addPlayer(h.guild, staffOnly, target(h.opsTicket.channelId), "#PYLQGRJC", null)).resolves.toMatchObject({
      number: h.opsTicket.number,
    });
    // Once archived, the exception no longer applies even inside a channel id match.
    Object.assign(h.opsTicket, { transcriptChannelId: OPS_CHANNEL, transcriptViewerRoleIds: [OPS_ROLE] });
    const archived = await h.search.addPlayer(h.guild, staffOnly, target(h.opsTicket.channelId), "#PYLQGRJC", null).catch((e) => e);
    expect(archived.message).toContain("Only ticket staff");
  });

  it("treats a missing channel as no access", async () => {
    const h = await setup();
    await h.lifecycle.close(h.closeRequest(h.opsTicket));
    delete h.guild.channelMap[OPS_CHANNEL];
    expect(await h.numbers(OPS_USER)).toEqual([]);
  });
});

describe("panel publishing validates each type's effective destination", () => {
  it("refuses while an enabled type's override is exposed, and posts nothing", async () => {
    const h = await setup();
    const panels = new TicketPanelService(h.db, new TicketConfigService(h.db), DEV);
    const panelChannel = h.guild.channelMap["300000000000000003"];
    panelChannel.send = vi.fn(async () => ({ id: "9" }));
    panelChannel.messages.fetch = vi.fn(async () => new Collection());
    h.ops.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));
    await expect(panels.publish(h.guild, "main")).rejects.toThrow("visible beyond");
    expect(panelChannel.send).not.toHaveBeenCalled();
  });
});

describe("recruitment screenshots with an overridden destination", () => {
  it("deletes copies before archiving to the override and keeps no image in its transcript", async () => {
    const h = await arrangeRecruitment();
    const { ops, archive } = addOpsChannel(h.guild);
    await new TicketConfigService(h.db).updateType(h.guild, "support", {
      transcriptChannelId: OPS_CHANNEL,
      transcriptViewerRoleIds: [OPS_ROLE],
    });
    await h.prepare();
    expect((h.db.tables.recruitmentAccount as any[])[0].baseEvidenceMessageId).toBeTruthy();
    await h.lifecycle.close(h.request());
    expect(h.ticket.status).toBe("CLOSED");
    expect(h.ticket.transcriptChannelId).toBe(OPS_CHANNEL);
    expect(h.log.send).not.toHaveBeenCalled();
    expect(ops.send).toHaveBeenCalledTimes(1);
    expect(h.messages.filter((m: any) => String(m.content).startsWith("Dusk evidence"))).toHaveLength(0);
    expect(uploadedHtml(archive[0])).not.toMatch(/Dusk evidence|base-1|discordapp/);
    expect((h.db.tables.recruitmentAccount as any[])[0]).toMatchObject({ baseEvidenceChannelId: null, baseEvidenceMessageId: null });
    expect((h.db.tables.recruitment as any[])[0].settledAt).toBeTruthy();
    expect(ACCOUNT_A).toBeTruthy();
  });
});
