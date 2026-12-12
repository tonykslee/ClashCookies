/**
 * Reversible ticket closure: the Close button hides the ticket from its opener and keeps it; staff can
 * reopen it or delete it through the unchanged archive-before-delete path.
 */
import { PermissionFlagsBits } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TicketCommandService } from "../src/services/tickets/TicketCommandService";
import { TicketLifecycleService } from "../src/services/tickets/TicketLifecycleService";
import { TicketRecruitmentService } from "../src/services/tickets/TicketRecruitmentService";
import { TicketConfigError } from "../src/services/tickets/ticketValidation";
import { OTHER_ROLE_ID, STAFF_ROLE_ID, TRANSCRIPT_ID } from "./helpers/ticketFakes";
import { ADMIN, DEV, MINUTE, OPENER, STAFF, STRANGER, arrange, refused } from "./helpers/ticketHarness";

const HELPER = "500000000000000020";
const HOUR = 60 * MINUTE;
const VIEW = PermissionFlagsBits.ViewChannel;

afterEach(() => vi.restoreAllMocks());

/** Purpose: an open ticket plus the controls a closed ticket's buttons would carry. */
async function setup() {
  const world = await arrange();
  world.members.set(HELPER, { roleIds: [] });
  const stamp = () => world.ticket.softClosedAt?.getTime() ?? 0;
  /** Purpose: a closed-state control press by this member, aimed at the soft-close currently saved. */
  const control = (userId: string, overrides: Record<string, unknown> = {}) => ({
    guild: world.guild,
    ticketId: world.ticket.id,
    userId,
    channelId: world.channel.id,
    stamp: stamp(),
    ...overrides,
  });
  const overwrite = (id: string) => world.channel.permissionOverwrites.cache.get(id);
  const canView = (id: string) => Boolean(overwrite(id)?.allow.has(VIEW)) && !overwrite(id)?.deny.has(VIEW);
  const hidden = (id: string) => Boolean(overwrite(id)?.deny.has(VIEW)) && !overwrite(id)?.allow.has(VIEW);
  /** Purpose: the closed-state messages the bot posted (with the Reopen/Delete buttons). */
  const notices = () =>
    world.messages.filter((message: any) =>
      message.components?.some((row: any) => row.toJSON().components.some((c: any) => c.label === "Reopen Ticket")),
    );
  const labels = (message: any) => message.components.flatMap((row: any) => row.toJSON().components.map((c: any) => c.label));
  const commands = new TicketCommandService(world.db, world.lifecycle, DEV);
  /** Purpose: type a message in the ticket channel. */
  const type = (content: string, userId = STAFF) =>
    commands.handleMessage({
      content,
      guild: world.guild,
      channel: world.channel,
      channelId: world.channel.id,
      author: { id: userId, bot: false },
      webhookId: null,
    } as any);
  const posted = () => world.channel.send.mock.calls.map(([payload]: any[]) => payload);
  return { ...world, stamp, control, overwrite, canView, hidden, notices, labels, commands, type, posted };
}

describe("closing reversibly", () => {
  it.each([
    ["the opener", OPENER],
    ["ticket staff", STAFF],
    ["an administrator", ADMIN],
  ])("%s can close it: opener hidden, staff kept, nothing deleted", async (_name, userId) => {
    const w = await setup();
    w.say("please help");
    w.ticket.claimedByUserId = STAFF;

    await expect(w.lifecycle.softClose(w.request(userId))).resolves.toEqual({ outcome: "closed", number: 1 });

    expect(w.ticket).toMatchObject({
      status: "SOFT_CLOSED",
      softClosedByUserId: userId,
      claimedByUserId: STAFF,
      transcriptMessageId: null,
      closedAt: null,
    });
    expect(w.ticket.openKey).toEqual(expect.any(String)); // the reservation is kept
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.canView(STAFF_ROLE_ID)).toBe(true);
    expect(w.hidden(w.guild.id)).toBe(true); // @everyone still denied
    expect(w.channel.delete).not.toHaveBeenCalled();
    expect(w.log.send).not.toHaveBeenCalled(); // no transcript, no archive
    expect(w.messages.some((message: any) => message.content === "please help")).toBe(true);
  });

  it("posts one closed-state message with Reopen Ticket and Delete Ticket, and disables the opening controls", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));

    expect(w.notices()).toHaveLength(1);
    const [notice] = w.notices();
    expect(w.labels(notice)).toEqual(["Reopen Ticket", "Delete Ticket"]);
    const ids = notice.components[0].toJSON().components.map((c: any) => c.custom_id);
    expect(ids).toEqual([`ticket:reopen:${w.ticket.id}:${w.stamp()}`, `ticket:delete:${w.ticket.id}:${w.stamp()}`]);
    expect(w.ticket.softCloseNoticeMessageId).toBe(notice.id);
    expect(notice.payload ?? w.posted().at(-1)).toBeTruthy();
    expect(w.posted().at(-1).allowedMentions).toEqual({ parse: [] });
    const opening = w.messages[0];
    expect(opening.components.flatMap((row: any) => row.toJSON().components.map((c: any) => c.disabled))).not.toContain(undefined);
  });

  it("denies an opener who also holds a saved staff role, and withdraws supplemental access", async () => {
    const w = await setup();
    w.members.set(OPENER, { roleIds: [STAFF_ROLE_ID] });
    await w.lifecycle.changeAccess({ guild: w.guild, userId: STAFF, channelId: w.channel.id, action: "add", target: { kind: "user", id: HELPER } });
    await w.lifecycle.changeAccess({ guild: w.guild, userId: STAFF, channelId: w.channel.id, action: "add", target: { kind: "role", id: OTHER_ROLE_ID } });
    expect(w.canView(HELPER)).toBe(true);

    await w.lifecycle.softClose(w.request(OPENER));

    expect(w.hidden(OPENER)).toBe(true); // the member overwrite beats the staff role overwrite
    expect(w.canView(STAFF_ROLE_ID)).toBe(true);
    expect(w.overwrite(HELPER)).toBeUndefined();
    expect(w.overwrite(OTHER_ROLE_ID)).toBeUndefined();
    expect(w.ticket).toMatchObject({ supplementalUserIds: [], supplementalRoleIds: [] });
  });

  it("refuses people who may not close it, and a stale or foreign request", async () => {
    const w = await setup();
    for (const userId of [STRANGER, HELPER]) {
      await expect(w.lifecycle.softClose(w.request(userId))).rejects.toThrow("Only the person who opened");
    }
    await expect(w.lifecycle.softClose({ ...w.request(OPENER), channelId: "999" })).rejects.toThrow("no longer valid");
    await expect(w.lifecycle.authorizeSoftClose({ ...w.request(OPENER), messageId: "wrong" })).rejects.toThrow("no longer valid");
    w.members.set(STAFF, { roleIds: [] }); // role just removed
    await expect(w.lifecycle.softClose(w.request(STAFF))).rejects.toThrow("Only the person who opened");
    expect(w.ticket.status).toBe("OPEN");
    expect(w.hidden(OPENER)).toBe(false);
  });

  it("refuses without the permissions it needs, leaving the ticket open", async () => {
    const w = await setup();
    w.channel.permissionsFor.mockReturnValue({ has: (flag: bigint) => flag !== PermissionFlagsBits.ManageRoles });
    await expect(w.lifecycle.softClose(w.request(OPENER))).rejects.toThrow("Manage Permissions");
    expect(w.ticket.status).toBe("OPEN");
  });

  it("refuses a channel that is no longer tagged as the ticket's", async () => {
    const w = await setup();
    w.channel.topic = "something else";
    await expect(w.lifecycle.softClose(w.request(OPENER))).rejects.toThrow("no longer tagged");
    expect(w.ticket.status).toBe("OPEN");
  });

  it("answers repeated and simultaneous presses with one closed state and one message", async () => {
    const w = await setup();
    const results = await Promise.all([OPENER, OPENER, STAFF].map((userId) => w.lifecycle.softClose(w.request(userId))));
    expect(results.every((result) => result.outcome === "closed")).toBe(true);
    await w.lifecycle.softClose(w.request(STAFF));
    expect(w.notices()).toHaveLength(1);
    expect(w.ticket.status).toBe("SOFT_CLOSED");
  });

  it("keeps the ticket's players and recruitment data, and starts no archive or screenshot cleanup", async () => {
    const w = await setup();
    const cleanup = vi.fn(async () => 0);
    const lifecycle = new TicketLifecycleService(w.db, DEV, () => new Date(), {
      cleanupEvidence: cleanup,
      settle: vi.fn(async () => undefined),
      unsettledTerminal: vi.fn(async () => []),
      panelsNeedingSync: vi.fn(async () => []),
      syncReviewPanelSafely: vi.fn(async () => undefined),
    } as any);
    w.db.tables.recruitment.push({ ticketId: w.ticket.id, guildId: w.guild.id, readyAt: new Date(), settledAt: null, reviewDirtyAt: null, reviewMessageId: "1" });
    await lifecycle.softClose(w.request(OPENER));
    await lifecycle.recoverPending(w.client);
    expect(cleanup).not.toHaveBeenCalled();
    expect(w.db.tables.recruitment[0]).toMatchObject({ settledAt: null, readyAt: expect.any(Date) });
  });
});

describe("reopening", () => {
  it("lets ticket staff and administrators reopen it, restoring only the opener", async () => {
    for (const actor of [STAFF, ADMIN]) {
      const w = await setup();
      await w.lifecycle.changeAccess({ guild: w.guild, userId: STAFF, channelId: w.channel.id, action: "add", target: { kind: "user", id: HELPER } });
      await w.lifecycle.softClose(w.request(OPENER));
      const [notice] = w.notices();

      await expect(w.lifecycle.reopen(w.control(actor))).resolves.toEqual({ outcome: "reopened", number: 1, controlsRestored: true });

      expect(w.ticket).toMatchObject({
        status: "OPEN",
        softClosedAt: null,
        softAccessVerifiedAt: null,
        softCloseNoticeMessageId: null,
        reopenRequestedAt: null,
      });
      expect(w.canView(OPENER)).toBe(true);
      expect(w.overwrite(OPENER).deny.bitfield).toBe(0n);
      expect(w.overwrite(HELPER)).toBeUndefined(); // supplemental access is not restored automatically
      expect(notice.components).toEqual([]); // obsolete controls retired
      expect(w.posted().at(-1).content).toContain("reopened this ticket");
      expect(w.posted().at(-1).allowedMentions).toEqual({ parse: [], users: [OPENER] });
      // The normal controls are back and enabled; the claim button follows the saved claim state.
      const opening = w.messages[0].components.flatMap((row: any) => row.toJSON().components);
      expect(opening.map((c: any) => c.label)).toContain("Close");
      expect(opening.every((c: any) => !c.disabled || c.label === "Claimed")).toBe(true);
    }
  });

  it("keeps the claim and leaves it claimed after a reopen", async () => {
    const w = await setup();
    w.ticket.claimedByUserId = STAFF;
    await w.lifecycle.softClose(w.request(OPENER));
    await w.lifecycle.reopen(w.control(STAFF));
    expect(w.ticket.claimedByUserId).toBe(STAFF);
    const labels = w.messages[0].components.flatMap((row: any) => row.toJSON().components.map((c: any) => c.label));
    expect(labels).toEqual(["Claimed", "Close"]);
  });

  it.each([
    ["the opener", OPENER],
    ["an outsider", STRANGER],
    ["a supplemental participant", HELPER],
  ])("refuses %s", async (_name, actor) => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(STAFF));
    await expect(w.lifecycle.reopen(w.control(actor))).rejects.toThrow("Only this ticket's staff can reopen");
    await expect(w.lifecycle.deleteClosed(w.control(actor))).rejects.toThrow("Only this ticket's staff can delete");
    await expect(w.lifecycle.authorizeClosedControl(w.control(actor), "Only this ticket's staff can delete it.")).rejects.toBeInstanceOf(TicketConfigError);
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.log.send).not.toHaveBeenCalled();
  });

  it("rechecks the staff role at the moment of the press", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    w.members.set(STAFF, { roleIds: [] });
    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("Only this ticket's staff");
    expect(w.ticket.status).toBe("SOFT_CLOSED");
  });

  it("is idempotent for repeated and simultaneous presses", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    const control = w.control(STAFF);
    const settled = await Promise.allSettled([w.lifecycle.reopen(control), w.lifecycle.reopen(control)]);
    expect(settled.some((result) => result.status === "fulfilled" && result.value.outcome === "reopened")).toBe(true);
    await expect(w.lifecycle.reopen(control)).resolves.toMatchObject({ outcome: "already_open" });
    expect(w.ticket.status).toBe("OPEN");
    expect(w.canView(OPENER)).toBe(true);
  });

  it("rejects buttons from an earlier close and from another channel or ticket", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    const old = w.control(STAFF);
    await w.lifecycle.reopen(old);
    w.advance(MINUTE);
    await w.lifecycle.softClose(w.request(OPENER));
    expect(w.stamp()).not.toBe(old.stamp);
    await expect(w.lifecycle.reopen(old)).rejects.toThrow("out of date");
    await expect(w.lifecycle.deleteClosed(old)).rejects.toThrow("out of date");
    await expect(w.lifecycle.reopen(w.control(STAFF, { channelId: "999" }))).rejects.toThrow("out of date");
    await expect(w.lifecycle.reopen(w.control(STAFF, { ticketId: "nope" }))).rejects.toThrow("out of date");
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    await expect(w.lifecycle.deleteClosed({ ...w.control(STAFF), stamp: w.stamp() })).resolves.toMatchObject({ outcome: "closed" });
  });

  it("keeps the ticket closed and the opener hidden when the restored channel is not private", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    // Someone outside the ticket can see the channel, so it must not be reopened.
    w.channel.permissionOverwrites.cache.set(STRANGER, {
      id: STRANGER,
      type: 1,
      allow: { has: (flag: bigint) => flag === VIEW, bitfield: VIEW },
      deny: { has: () => false, bitfield: 0n },
    });
    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("privacy check");
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", reopenRequestedAt: null });
    expect(w.hidden(OPENER)).toBe(true);
  });

  it("keeps it closed, with the opener hidden, when Discord refuses the restore", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(refused(50013, 403));
    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("Manage Permissions");
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", reopenRequestedAt: null });
    expect(w.hidden(OPENER)).toBe(true);
    await expect(w.lifecycle.reopen(w.control(STAFF))).resolves.toMatchObject({ outcome: "reopened" });
  });

  it("rolls back a reopen that was interrupted, and reports success only after the ticket is open", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    // The process died after restoring the opener but before the ticket was marked open.
    await w.channel.permissionOverwrites.edit(OPENER, { ViewChannel: true, SendMessages: true }, { type: 1 });
    w.ticket.reopenRequestedAt = new Date(Date.now() - 10 * MINUTE);
    w.ticket.reopenRequestedByUserId = STAFF;

    await w.restart(10 * MINUTE);

    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", reopenRequestedAt: null });
    expect(w.hidden(OPENER)).toBe(true);
  });

  it("tells a fresh concurrent reopen to wait instead of repeating it", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    w.ticket.reopenRequestedAt = new Date();
    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("already being reopened");
  });

  it("reports a deletion that won the race and keeps the opener hidden", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    // The ticket moves to CLOSING between the restore and the final write.
    const real = w.channel.permissionOverwrites.edit.getMockImplementation()!;
    w.channel.permissionOverwrites.edit.mockImplementationOnce(async (...args: any[]) => {
      await real(...args);
      w.ticket.status = "CLOSING";
    });
    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow();
    expect(w.ticket.status).toBe("CLOSING");
  });

  it("preserves a scheduled deadline through a soft close and a reopen", async () => {
    const w = await setup();
    await w.commands.save(w.guild, "!ct", { action: "delayed-close" });
    w.channel.send.mockClear();
    await w.type("!ct");
    const { closeAt, closeNoticeMessageId, closeRequestedByUserId } = w.ticket;
    expect(closeAt).toBeInstanceOf(Date);

    await w.lifecycle.softClose(w.request(OPENER));
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", closeAt, closeNoticeMessageId, closeRequestedByUserId });
    w.advance(HOUR);
    await w.lifecycle.reopen(w.control(STAFF));
    expect(w.ticket).toMatchObject({ status: "OPEN", closeAt, closeNoticeMessageId, closeRequestedByUserId });
  });
});

describe("Delete Ticket", () => {
  it("runs the existing terminal closure: transcript first, then the channel, with the deleter recorded", async () => {
    const w = await setup();
    w.say("please help");
    await w.lifecycle.softClose(w.request(OPENER));
    w.channel.delete.mockImplementationOnce(async () => {
      expect(w.ticket.transcriptMessageId).toBe(w.transcripts[0].id); // archived before deleted
    });

    await expect(w.lifecycle.deleteClosed(w.control(STAFF))).resolves.toEqual({ outcome: "closed", number: 1 });

    expect(w.log.send).toHaveBeenCalledTimes(1);
    expect(w.channel.delete).toHaveBeenCalledTimes(1);
    expect(w.ticket).toMatchObject({ status: "CLOSED", openKey: null, closedByUserId: STAFF, transcriptChannelId: TRANSCRIPT_ID, workClaimToken: null });
    expect(w.transcripts[0].payload.content).toContain(`closed by <@${STAFF}>`);
    await expect(w.lifecycle.open(w.openRequest)).resolves.toMatchObject({ outcome: "opened", number: 2 }); // the member may open another
  });

  it("deletes screenshot copies before the transcript and the channel", async () => {
    const w = await setup();
    const order: string[] = [];
    const lifecycle = new TicketLifecycleService(w.db, DEV, () => new Date(), {
      cleanupEvidence: vi.fn(async () => void order.push("cleanup")),
      settle: vi.fn(async () => void order.push("settle")),
      unsettledTerminal: vi.fn(async () => []),
      panelsNeedingSync: vi.fn(async () => []),
      syncReviewPanelSafely: vi.fn(async () => undefined),
    } as any);
    await lifecycle.softClose(w.request(OPENER));
    expect(order).toEqual([]);
    w.log.send.mockImplementationOnce(async (payload: any) => {
      order.push("upload");
      return w.upload(payload);
    });
    w.channel.delete.mockImplementationOnce(async () => void order.push("delete"));
    await lifecycle.deleteClosed(w.control(STAFF));
    expect(order).toEqual(["cleanup", "upload", "delete", "settle"]);
  });

  it("keeps the channel when the upload is refused, and finishes on retry", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    w.log.send.mockRejectedValueOnce(refused(40005, 413));
    await expect(w.lifecycle.deleteClosed(w.control(STAFF))).rejects.toThrow("refused the transcript upload");
    expect(w.channel.delete).not.toHaveBeenCalled();
    expect(w.ticket).toMatchObject({ status: "CLOSING", transcriptMessageId: null });
    expect(w.hidden(OPENER)).toBe(true);
    await w.restart();
    expect(w.ticket.status).toBe("CLOSED");
  });

  it("stays closed and reopenable when the ticket cannot be archived", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    w.log.permissionsFor.mockReturnValue({ has: () => true });
    await expect(w.lifecycle.deleteClosed(w.control(STAFF))).rejects.toThrow("not set up safely");
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    w.log.permissionsFor.mockReset();
    await expect(w.lifecycle.reopen(w.control(STAFF))).resolves.toMatchObject({ outcome: "reopened" });
  });

  it("refuses to delete an open ticket, and a repeated press resumes rather than repeats", async () => {
    const w = await setup();
    await expect(w.lifecycle.deleteClosed(w.control(STAFF, { stamp: 0 }))).rejects.toThrow("out of date");
    await w.lifecycle.softClose(w.request(OPENER));
    const control = w.control(STAFF);
    await w.lifecycle.reopen(control);
    await expect(w.lifecycle.deleteClosed(control)).rejects.toThrow("out of date");
    expect(w.ticket.status).toBe("OPEN");
    await w.lifecycle.softClose(w.request(OPENER));
    const second = w.control(STAFF);
    const results = await Promise.allSettled([w.lifecycle.deleteClosed(second), w.lifecycle.deleteClosed(second)]);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    expect(w.log.send).toHaveBeenCalledTimes(1);
    expect(w.ticket.status).toBe("CLOSED");
  });

  it("never leaves the opener able to see a ticket that is being deleted", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    const settled = await Promise.allSettled([w.lifecycle.reopen(w.control(STAFF)), w.lifecycle.deleteClosed(w.control(ADMIN))]);
    expect(settled.length).toBe(2);
    if (w.ticket.status === "OPEN") {
      expect(w.canView(OPENER)).toBe(true);
      expect(w.channel.delete).not.toHaveBeenCalled();
    } else {
      expect(["CLOSING", "CLOSED"]).toContain(w.ticket.status);
      expect(w.hidden(OPENER)).toBe(true);
    }
  });

  it("hides an opener restored by an interrupted reopen before archiving", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    await w.channel.permissionOverwrites.edit(OPENER, { ViewChannel: true }, { type: 1 });
    w.ticket.reopenRequestedAt = new Date(Date.now() - 10 * MINUTE);
    w.channel.permissionOverwrites.edit.mockClear();
    await w.lifecycle.deleteClosed(w.control(STAFF));
    expect(w.channel.permissionOverwrites.edit).toHaveBeenCalledWith(OPENER, expect.objectContaining({ ViewChannel: false }), expect.anything());
    expect(w.ticket.status).toBe("CLOSED");
  });
});

describe("scheduled closure (!ct)", () => {
  async function withCommand() {
    const w = await setup();
    await w.commands.save(w.guild, "!ct", { action: "delayed-close" });
    await w.commands.save(w.guild, "!hi", { response: "hello" });
    w.channel.send.mockClear();
    return w;
  }

  it("still schedules, archives and deletes from an open ticket", async () => {
    const w = await withCommand();
    await w.type("!ct");
    expect(w.ticket.closeAt).toBeInstanceOf(Date);
    await w.restart(4 * HOUR);
    expect(w.ticket.status).toBe("CLOSED");
    expect(w.log.send).toHaveBeenCalledTimes(1);
  });

  it("schedules from a soft-closed ticket and still archives and deletes it, not soft-closing it", async () => {
    const w = await withCommand();
    await w.lifecycle.softClose(w.request(OPENER));
    await w.type("!ct");
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", closeRequestedByUserId: STAFF });
    expect(w.ticket.closeAt).toBeInstanceOf(Date);
    expect(w.ticket.closeNoticeMessageId).toEqual(expect.any(String));
    const cancel = w.posted().at(-1).components[0].toJSON().components[0];
    expect(cancel.label).toBe("Cancel scheduled close");

    await w.restart(4 * HOUR);
    expect(w.ticket).toMatchObject({ status: "CLOSED", closedByUserId: STAFF });
    expect(w.log.send).toHaveBeenCalledTimes(1);
    expect(w.channel.delete).toHaveBeenCalledTimes(1);
  });

  it("keeps the first deadline when asked again, and does not post a second schedule", async () => {
    const w = await withCommand();
    await w.lifecycle.softClose(w.request(OPENER));
    await w.type("!ct");
    const first = w.ticket.closeAt;
    w.advance(30 * MINUTE);
    await w.type("!ct");
    expect(w.ticket.closeAt).toEqual(first);
    expect(w.posted().at(-1).content).toContain("already scheduled");
  });

  it("cancels a schedule on a soft-closed ticket, and leaves it closed", async () => {
    const w = await withCommand();
    await w.lifecycle.softClose(w.request(OPENER));
    await w.type("!ct");
    const closeAt = w.ticket.closeAt;
    await expect(w.lifecycle.cancelScheduledClose({ ...w.request(STRANGER), closeAt })).rejects.toThrow("Only this ticket's staff");
    await expect(w.lifecycle.cancelScheduledClose({ ...w.request(STAFF), closeAt })).resolves.toBe(true);
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", closeAt: null, closeNoticeMessageId: null });
    await w.restart(4 * HOUR);
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    expect(w.channel.delete).not.toHaveBeenCalled();
  });

  it("deletes a ticket whose deadline passes while it is soft-closed, and survives a restart in between", async () => {
    const w = await withCommand();
    await w.type("!ct");
    await w.lifecycle.softClose(w.request(OPENER));
    await w.restart(HOUR); // before the deadline: nothing happens
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    await w.restart(3 * HOUR);
    expect(w.ticket.status).toBe("CLOSED");
  });

  it("drops a schedule that was never announced, leaving the ticket soft-closed", async () => {
    const w = await withCommand();
    await w.lifecycle.softClose(w.request(OPENER));
    w.ticket.closeAt = new Date(Date.now() - MINUTE);
    w.ticket.closeNoticeMessageId = null;
    await w.restart();
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", closeAt: null });
    expect(w.channel.delete).not.toHaveBeenCalled();
  });

  it("is staff-only on a soft-closed ticket, and plain replies stay off until it is reopened", async () => {
    const w = await withCommand();
    await w.lifecycle.softClose(w.request(OPENER));
    w.channel.send.mockClear();
    await w.type("!ct", OPENER);
    await w.type("!ct", STRANGER);
    await w.type("!hi", STAFF);
    expect(w.ticket.closeAt).toBeNull();
    expect(w.posted()).toEqual([]);
    await w.lifecycle.reopen(w.control(STAFF));
    w.channel.send.mockClear();
    await w.type("!hi", STAFF);
    expect(w.posted()).toHaveLength(1);
  });

  it("lists only the delayed-close shortcut for a soft-closed ticket", async () => {
    const w = await withCommand();
    await w.lifecycle.softClose(w.request(OPENER));
    const available = await w.commands.listAvailable(w.guild, STAFF, w.ticket);
    expect(available.map((command: any) => command.trigger)).toEqual(["!ct"]);
  });
});

describe("partial Discord failures and restarts", () => {
  it("does not report the ticket closed until the channel access was verified, then finishes on restart", async () => {
    const w = await setup();
    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(new Error("socket hang up"));

    await expect(w.lifecycle.softClose(w.request(OPENER))).resolves.toEqual({ outcome: "pending", number: 1 });
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", softAccessVerifiedAt: null });
    expect(w.notices()).toHaveLength(0);
    expect(w.hidden(OPENER)).toBe(false);

    await w.restart();
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.notices()).toHaveLength(1);
    await w.restart();
    expect(w.notices()).toHaveLength(1); // a healthy ticket is left alone
  });

  it("treats a permission change Discord did not apply as unverified", async () => {
    const w = await setup();
    w.channel.permissionOverwrites.edit.mockImplementationOnce(async () => undefined); // accepted, but nothing changed
    await expect(w.lifecycle.softClose(w.request(OPENER))).resolves.toMatchObject({ outcome: "pending" });
    expect(w.ticket.softAccessVerifiedAt).toBeNull();
    await w.restart();
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
    expect(w.hidden(OPENER)).toBe(true);
  });

  it("reports Discord refusing the permission change as pending, not closed", async () => {
    const w = await setup();
    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(refused(50013, 403));
    await expect(w.lifecycle.softClose(w.request(OPENER))).resolves.toMatchObject({ outcome: "pending" });
    expect(w.ticket.status).toBe("SOFT_CLOSED");
  });

  it("posts the closed-state message once even when the first post failed", async () => {
    const w = await setup();
    w.channel.send.mockRejectedValueOnce(new Error("network"));
    await expect(w.lifecycle.softClose(w.request(OPENER))).resolves.toMatchObject({ outcome: "pending" });
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date); // access is verified; only the message is missing
    expect(w.hidden(OPENER)).toBe(true);
    await w.restart();
    await w.restart();
    expect(w.notices()).toHaveLength(1);
  });

  it("releases the ticket when its channel was deleted by hand", async () => {
    const w = await setup();
    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(new Error("network"));
    await w.lifecycle.softClose(w.request(OPENER)); // still unfinished, so the sweep looks at it
    delete w.guild.channelMap[w.channel.id];
    await w.restart();
    expect(w.ticket).toMatchObject({ status: "FAILED", openKey: null });
  });

  it("reconciles every soft-closed ticket after a restart that interrupted the closing", async () => {
    const w = await setup();
    // The process died right after the state was saved.
    await w.db.ticket.updateMany({
      where: { id: w.ticket.id },
      data: { status: "SOFT_CLOSED", softClosedAt: new Date(), softClosedByUserId: OPENER },
    });
    await w.restart();
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.notices()).toHaveLength(1);
  });
});

describe("the reservation and other consumers", () => {
  it("keeps the member's reservation: no duplicate, no channel link, and a reason", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    const channelsBefore = w.guild.channels.create.mock.calls.length;

    await expect(w.lifecycle.open(w.openRequest)).resolves.toEqual({ outcome: "closed", number: 1, channelId: null });
    expect(w.guild.channels.create.mock.calls.length).toBe(channelsBefore);
    expect(w.db.tables.ticket).toHaveLength(1);

    await w.lifecycle.reopen(w.control(STAFF));
    await expect(w.lifecycle.open(w.openRequest)).resolves.toMatchObject({ outcome: "existing", number: 1 });
  });

  it("lets a member open a new ticket once a soft-closed one is deleted", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    await w.lifecycle.deleteClosed(w.control(STAFF));
    await expect(w.lifecycle.open(w.openRequest)).resolves.toMatchObject({ outcome: "opened", number: 2 });
  });

  it("frees a reservation whose soft-closed channel was removed", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    delete w.guild.channelMap[w.channel.id];
    await expect(w.lifecycle.open(w.openRequest)).resolves.toMatchObject({ outcome: "opened", number: 2 });
  });

  it("refuses access changes, claims and the opener's close while soft-closed", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    await expect(
      w.lifecycle.changeAccess({ guild: w.guild, userId: STAFF, channelId: w.channel.id, action: "add", target: { kind: "user", id: HELPER } }),
    ).rejects.toThrow("Reopen it first");
    expect(w.overwrite(HELPER)).toBeUndefined();
    await expect(
      w.lifecycle.claim({ guild: w.guild, ticketId: w.ticket.id, userId: STAFF, messageId: w.ticket.openingMessageId, channelId: w.channel.id }),
    ).rejects.toThrow("not open");
    await expect(w.lifecycle.close(w.request(OPENER))).rejects.toThrow("not open");
    expect(w.ticket.status).toBe("SOFT_CLOSED");
  });

  it("undoes access granted by a request that raced the close", async () => {
    const w = await setup();
    const real = w.channel.permissionOverwrites.edit.getMockImplementation()!;
    w.channel.permissionOverwrites.edit.mockImplementationOnce(async (...args: any[]) => {
      await w.lifecycle.softClose(w.request(OPENER)); // the close lands while the grant is in flight
      await real(...args);
    });
    await expect(
      w.lifecycle.changeAccess({ guild: w.guild, userId: STAFF, channelId: w.channel.id, action: "add", target: { kind: "user", id: HELPER } }),
    ).rejects.toThrow("Reopen it first");
    expect(w.overwrite(HELPER)).toBeUndefined();
  });

  it("takes no applicant or recruitment changes while soft-closed and refreshes the review panel after reopening", async () => {
    const w = await setup();
    const recruitment = new TicketRecruitmentService(w.db, DEV);
    w.db.tables.recruitment.push({
      ticketId: w.ticket.id,
      guildId: w.guild.id,
      readyAt: new Date(),
      settledAt: null,
      reviewDirtyAt: new Date(),
      reviewMessageId: "1",
      uploadToken: null,
      uploadStartedAt: null,
    });
    expect((await recruitment.panelsNeedingSync(10)).map((row) => row.ticketId)).toEqual([w.ticket.id]);
    await w.lifecycle.softClose(w.request(OPENER));
    expect(await recruitment.panelsNeedingSync(10)).toEqual([]); // nothing posts into a closed ticket
    await expect(
      recruitment.relayEvidence(w.channel, { url: "https://cdn.discordapp.com/a.png", contentType: "image/png", name: "a.png", size: 10 } as any, {
        number: 1,
        playerTag: "#P",
        revision: 1,
        ticketId: w.ticket.id,
      }),
    ).rejects.toThrow("not open");
    await w.lifecycle.reopen(w.control(STAFF));
    expect((await recruitment.panelsNeedingSync(10)).map((row) => row.ticketId)).toEqual([w.ticket.id]);
  });
});
