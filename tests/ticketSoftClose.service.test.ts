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
    // One press owns the channel's closing; the others are told it is in progress, never a second edit.
    expect(results.filter((result) => result.outcome === "closed")).toHaveLength(1);
    expect(results.every((result) => ["closed", "pending"].includes(result.outcome))).toBe(true);
    await expect(w.lifecycle.softClose(w.request(STAFF))).resolves.toMatchObject({ outcome: "closed" });
    expect(w.notices()).toHaveLength(1);
    expect(w.ticket.status).toBe("SOFT_CLOSED");
  });

  it("keeps the ticket's players and recruitment data, and starts no archive or screenshot cleanup", async () => {
    const w = await setup();
    const cleanup = vi.fn(async () => 0);
    const settle = vi.fn(async () => undefined);
    const syncReviewPanelSafely = vi.fn(async () => undefined);
    const syncApplicantChecklistSafely = vi.fn(async () => undefined);
    const lifecycle = new TicketLifecycleService(w.db, DEV, () => new Date(), {
      cleanupEvidence: cleanup,
      settle,
      unsettledTerminal: vi.fn(async () => []),
      panelsNeedingSync: vi.fn(async () => []),
      syncReviewPanelSafely,
      checklistsNeedingSync: vi.fn(async () => []),
      syncApplicantChecklistSafely,
    } as any);
    w.db.tables.recruitment.push({ ticketId: w.ticket.id, guildId: w.guild.id, readyAt: new Date(), settledAt: null, reviewDirtyAt: null, reviewMessageId: "1" });
    await lifecycle.softClose(w.request(OPENER));
    await lifecycle.recoverPending(w.client);
    expect(cleanup).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(syncReviewPanelSafely).not.toHaveBeenCalled();
    expect(syncApplicantChecklistSafely).not.toHaveBeenCalled();
    expect(w.channel.delete).not.toHaveBeenCalled();
    expect(w.log.send).not.toHaveBeenCalled();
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

  it("tells a concurrent reopen to wait while another operation holds the ticket", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    w.ticket.workClaimToken = "someone-else";
    w.ticket.workClaimedAt = new Date();
    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("being changed right now");
    expect(w.hidden(OPENER)).toBe(true);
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

  describe("duration override", () => {
    const deadline = (w: any) => w.ticket.closeAt.getTime() - Date.now();

    it.each([
      ["!ct 5m", 5 * MINUTE],
      ["!ct 30m", 30 * MINUTE],
      ["!ct 2h", 2 * HOUR],
      ["!ct 24h", 24 * HOUR],
      ["!CT  1M", MINUTE],
      ["!ct 168h", 7 * 24 * HOUR],
      ["!ct 10080m", 7 * 24 * HOUR],
    ])("%s schedules that long, announces the real deadline and keeps the default", async (text, ms) => {
      const w = await withCommand();
      await w.type(text);
      expect(deadline(w)).toBeGreaterThan(ms - 5000);
      expect(deadline(w)).toBeLessThanOrEqual(ms);
      const unix = Math.floor(w.ticket.closeAt.getTime() / 1000);
      expect(w.posted().at(-1).content).toContain(`<t:${unix}:R>`);
      expect((await w.commands.find(w.guild.id, "!ct"))?.closeAfterMinutes).toBe(180);
    });

    it("uses the configured default without an argument", async () => {
      const w = await withCommand();
      await w.type("!ct");
      expect(deadline(w)).toBeGreaterThan(3 * HOUR - 5000);
      expect(deadline(w)).toBeLessThanOrEqual(3 * HOUR);
    });

    it.each(["0m", "0h", "-5m", "1.5h", "5", "5s", "5d", "m", "abc", "1m30s", "10081m", "169h", "99999999h", "5 m"])(
      "rejects %s with a usage message and schedules nothing",
      async (arg) => {
        const w = await withCommand();
        await w.type(`!ct ${arg}`);
        expect(w.ticket.closeAt).toBeNull();
        expect(w.posted()).toHaveLength(1);
        expect(w.posted()[0].content).toContain("Usage:");
        expect(w.posted()[0].components).toBeUndefined();
      },
    );

    it("is silent for unauthorized users, with or without a valid argument", async () => {
      const w = await withCommand();
      for (const arg of ["5m", "bogus"]) {
        await w.type(`!ct ${arg}`, OPENER);
        await w.type(`!ct ${arg}`, STRANGER);
      }
      expect(w.ticket.closeAt).toBeNull();
      expect(w.posted()).toEqual([]);
    });

    it("limits overrides to !ct: another delayed-close shortcut ignores trailing text and keeps its own delay", async () => {
      const w = await withCommand();
      await w.commands.save(w.guild, "!later", { action: "delayed-close", closeAfterMinutes: 60 });
      w.channel.send.mockClear();
      await expect(w.type("!later 5m")).resolves.toBe(false);
      expect(w.ticket.closeAt).toBeNull();
      expect(w.posted()).toEqual([]);
      await w.type("!later");
      expect(deadline(w)).toBeGreaterThan(HOUR - 5000);
      expect(deadline(w)).toBeLessThanOrEqual(HOUR);
      const help = await w.commands.listAvailable(w.guild, STAFF, w.ticket);
      expect(help.map((command: any) => command.trigger)).toContain("!later");
    });

    it("does not accept arguments on a plain reply command", async () => {
      const w = await withCommand();
      await expect(w.type("!hi 5m")).resolves.toBe(false);
      expect(w.posted()).toEqual([]);
    });

    it("works on a soft-closed ticket and archives and deletes at the override", async () => {
      const w = await withCommand();
      await w.lifecycle.softClose(w.request(OPENER));
      await w.type("!ct 30m");
      expect(w.ticket.status).toBe("SOFT_CLOSED");
      expect(deadline(w)).toBeLessThanOrEqual(30 * MINUTE);
      await w.restart(10 * MINUTE);
      expect(w.ticket.status).toBe("SOFT_CLOSED");
      await w.restart(30 * MINUTE);
      expect(w.ticket.status).toBe("CLOSED");
      expect(w.log.send).toHaveBeenCalledTimes(1);
    });

    it("reports an existing schedule instead of overwriting it, even with another duration", async () => {
      const w = await withCommand();
      await w.type("!ct 2h");
      const first = w.ticket.closeAt;
      await w.type("!ct 5m");
      expect(w.ticket.closeAt).toEqual(first);
      expect(w.posted().at(-1).content).toContain("already scheduled");
      const cancel = w.posted().at(-1).components[0].toJSON().components[0];
      expect(cancel.label).toBe("Cancel scheduled close");
      await expect(w.lifecycle.cancelScheduledClose({ ...w.request(STAFF), closeAt: first })).resolves.toBe(true);
      await w.type("!ct 5m");
      expect(deadline(w)).toBeLessThanOrEqual(5 * MINUTE);
    });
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

/** Purpose: hold the next ticket-channel permission edit mid-flight until released, then apply it as Discord would. */
function gateNextEdit(w: Awaited<ReturnType<typeof setup>>) {
  const real = w.channel.permissionOverwrites.edit.getMockImplementation()!;
  gatedAt.set(w, w.channel.permissionOverwrites.edit.mock.calls.length);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  w.channel.permissionOverwrites.edit.mockImplementationOnce(async (...args: any[]) => {
    await gate;
    return real(...args);
  });
  return release;
}

/** Purpose: wait until the gated edit has been issued (a call after the one counted when the gate was set). */
const edited = (w: Awaited<ReturnType<typeof setup>>) =>
  vi.waitFor(() => expect(w.channel.permissionOverwrites.edit.mock.calls.length).toBeGreaterThan(gatedAt.get(w) ?? 0));
const gatedAt = new WeakMap<object, number>();

describe("serialized Discord permission changes", () => {
  it("refuses to reopen until the closed-state access has been verified, and issues no restore", async () => {
    const w = await setup();
    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(w.lifecycle.softClose(w.request(OPENER))).resolves.toMatchObject({ outcome: "pending" });
    const calls = w.channel.permissionOverwrites.edit.mock.calls.length;

    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("still being closed");
    expect(w.channel.permissionOverwrites.edit.mock.calls.length).toBe(calls);
    expect(w.ticket.status).toBe("SOFT_CLOSED");

    await w.restart();
    await expect(w.lifecycle.reopen(w.control(STAFF))).resolves.toMatchObject({ outcome: "reopened" });
  });

  it("makes a repeated Close press and a reopen wait while a close is mid-flight", async () => {
    const w = await setup();
    const release = gateNextEdit(w);
    const closing = w.lifecycle.softClose(w.request(OPENER));
    await edited(w);

    await expect(w.lifecycle.softClose(w.request(STAFF))).resolves.toMatchObject({ outcome: "pending" });
    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("still being closed");
    expect(w.channel.permissionOverwrites.edit).toHaveBeenCalledTimes(1);

    release();
    await expect(closing).resolves.toMatchObject({ outcome: "closed" });
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.ticket.workClaimToken).toBeNull();
  });

  it("never lets a delayed close hide the opener after a successful reopen", async () => {
    const w = await setup();
    const release = gateNextEdit(w);
    const delayed = w.lifecycle.softClose(w.request(OPENER));
    await edited(w);

    // The delayed worker stalls past its lease; the sweep takes over, verifies and presents the closed state.
    await w.restart(3 * MINUTE);
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
    await expect(w.lifecycle.reopen(w.control(STAFF))).resolves.toMatchObject({ outcome: "reopened" });
    expect(w.ticket.status).toBe("OPEN");
    expect(w.canView(OPENER)).toBe(true);

    // Its old permission change now lands, but it notices it lost the ticket and puts the opener back.
    release();
    await delayed.catch(() => undefined);
    expect(w.ticket.status).toBe("OPEN");
    expect(w.canView(OPENER)).toBe(true);
    expect(w.hidden(OPENER)).toBe(false);
    expect(w.ticket.workClaimToken).toBeNull();
  });

  it("keeps a reopen and a delete from interleaving: the later one is told to wait", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    const release = gateNextEdit(w);
    const reopening = w.lifecycle.reopen(w.control(STAFF));
    await vi.waitFor(() => expect(w.ticket.reopenRequestedAt).toBeInstanceOf(Date));
    await edited(w);

    await expect(w.lifecycle.deleteClosed(w.control(ADMIN))).rejects.toThrow("being changed right now");
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    expect(w.channel.delete).not.toHaveBeenCalled();

    release();
    await expect(reopening).resolves.toMatchObject({ outcome: "reopened" });
    expect(w.ticket.status).toBe("OPEN");
    expect(w.ticket.workClaimToken).toBeNull();
  });

  it("lets a deletion that won the lease finish, and refuses the reopen that came after", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    await w.lifecycle.deleteClosed(w.control(STAFF));
    await expect(w.lifecycle.reopen(w.control(ADMIN))).rejects.toThrow();
    expect(w.channel.delete).toHaveBeenCalledTimes(1);
  });

  it("rolls a failed reopen back under its lease and leaves nothing claimed", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(refused(50013, 403));

    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("Discord refused");
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", reopenRequestedAt: null, workClaimToken: null });
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
  });

  it("recovers a reopen whose worker died holding the lease, once the lease expires", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    await w.channel.permissionOverwrites.edit(OPENER, { ViewChannel: true, SendMessages: true }, { type: 1 });
    Object.assign(w.ticket, {
      workClaimToken: "dead-worker",
      workClaimedAt: new Date(),
      reopenRequestedAt: new Date(),
      reopenRequestedByUserId: STAFF,
    });

    await w.restart(30_000); // lease still live: nothing may touch the channel
    expect(w.canView(OPENER)).toBe(true);
    expect(w.ticket.workClaimToken).toBe("dead-worker");

    await w.restart(3 * MINUTE);
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", reopenRequestedAt: null, workClaimToken: null });
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
  });
});

describe("scheduled deletion follows the same guards", () => {
  /** Purpose: a soft-closed ticket with an announced `!ct` deadline that has already passed. */
  async function due() {
    const w = await setup();
    await w.commands.save(w.guild, "!ct", { action: "delayed-close" });
    await w.type("!ct");
    await w.lifecycle.softClose(w.request(OPENER));
    const closeAt = w.ticket.closeAt;
    expect(closeAt).toBeInstanceOf(Date);
    w.advance(4 * HOUR);
    return { w, closeAt };
  }

  it("waits for an active reopen, keeping the deadline and counting no failed attempt", async () => {
    const { w, closeAt } = await due();
    const release = gateNextEdit(w);
    const reopening = w.lifecycle.reopen(w.control(STAFF));
    await edited(w);

    await w.service().recoverPending(w.client);
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", closeAt, attemptCount: 0 });
    expect(w.channel.delete).not.toHaveBeenCalled();

    release();
    await expect(reopening).resolves.toMatchObject({ outcome: "reopened" });
    expect(w.ticket.closeAt).toEqual(closeAt); // the reopen preserved the deadline

    await w.service().recoverPending(w.client); // the deadline then applies to the open ticket
    expect(w.channel.delete).toHaveBeenCalledTimes(1);
    expect(w.transcripts.length).toBeGreaterThan(0);
  });

  it("hides an opener restored by an interrupted reopen before archiving", async () => {
    const { w } = await due();
    await w.channel.permissionOverwrites.edit(OPENER, { ViewChannel: true, SendMessages: true }, { type: 1 });
    Object.assign(w.ticket, { reopenRequestedAt: new Date(Date.now() - 10 * MINUTE), reopenRequestedByUserId: STAFF });
    let visibleWhenArchived: boolean | undefined;
    w.log.send.mockImplementationOnce(async (payload: any) => {
      visibleWhenArchived = w.canView(OPENER);
      return w.upload(payload);
    });

    await w.service().recoverPending(w.client);
    expect(visibleWhenArchived).toBe(false);
    expect(w.channel.delete).toHaveBeenCalledTimes(1);
  });

  it("stays soft-closed with the deadline kept when the opener cannot be hidden again", async () => {
    const { w, closeAt } = await due();
    await w.channel.permissionOverwrites.edit(OPENER, { ViewChannel: true, SendMessages: true }, { type: 1 });
    Object.assign(w.ticket, { reopenRequestedAt: new Date(Date.now() - 10 * MINUTE), reopenRequestedByUserId: STAFF });
    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(refused(50013, 403));

    await w.service().recoverPending(w.client);
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", closeAt });
    expect(w.channel.delete).not.toHaveBeenCalled();
    expect(w.ticket.attemptCount).toBeGreaterThan(0);
  });

  it("is cancelled by a cancellation that lands first, and then deletes nothing", async () => {
    const { w, closeAt } = await due();
    await w.lifecycle.cancelScheduledClose({ ...w.request(STAFF), closeAt: closeAt! });
    await w.service().recoverPending(w.client);
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    expect(w.channel.delete).not.toHaveBeenCalled();
  });
});

describe("recoverable restoration of the normal controls", () => {
  const opening = (w: Awaited<ReturnType<typeof setup>>) => w.messages[0];
  const enabled = (message: any) =>
    message.components.flatMap((row: any) => row.toJSON().components.map((c: any) => !c.disabled));

  it("marks a failed restore, reports it, and finishes it on the next sweep", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    opening(w).edit.mockRejectedValueOnce(new Error("socket hang up"));

    await expect(w.lifecycle.reopen(w.control(STAFF))).resolves.toMatchObject({ outcome: "reopened", controlsRestored: false });
    expect(w.ticket.status).toBe("OPEN");
    expect(w.ticket.controlsRestorePendingAt).toBeInstanceOf(Date);
    expect(enabled(opening(w)).some(Boolean)).toBe(false);

    await w.restart();
    expect(w.ticket.controlsRestorePendingAt).toBeNull();
    expect(w.ticket.softCloseNoticeMessageId).toBeNull();
    expect(enabled(opening(w)).every(Boolean)).toBe(true);
    expect(w.notices().flatMap((notice: any) => w.labels(notice))).toEqual([]); // retired
    await w.restart();
    expect(opening(w).edit.mock.calls.length).toBe(3); // disable, failed restore, restore: then left alone
  });

  it("keeps the closed-state controls pending too when only retiring them failed", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    const [notice] = w.notices();
    notice.edit.mockRejectedValueOnce(new Error("socket hang up"));

    await expect(w.lifecycle.reopen(w.control(STAFF))).resolves.toMatchObject({ controlsRestored: false });
    await w.restart();
    expect(w.ticket.controlsRestorePendingAt).toBeNull();
    expect(w.labels(w.messages.find((m: any) => m.id === notice.id))).toEqual([]);
  });

  it("does not re-enable the opening controls of a ticket that was closed again before the restore", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    opening(w).edit.mockRejectedValueOnce(new Error("socket hang up"));
    await w.lifecycle.reopen(w.control(STAFF));
    expect(w.ticket.controlsRestorePendingAt).toBeInstanceOf(Date);

    await w.lifecycle.softClose(w.request(STAFF));
    expect(w.ticket.controlsRestorePendingAt).toBeNull();
    await w.restart();
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    expect(enabled(opening(w)).some(Boolean)).toBe(false);
  });
});

describe("expired-lease recovery: both directions, durable and verified", () => {
  /** Purpose: a reopen whose restore edit is stuck in flight while its lease expires and recovery re-verifies the closed state. */
  async function reopenOverrunByRecovery() {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    const release = gateNextEdit(w);
    const delayed = w.lifecycle.reopen(w.control(STAFF));
    await edited(w);
    await w.restart(3 * MINUTE); // recovery rolls the interrupted reopen back and verifies the closed state
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", reopenRequestedAt: null, workClaimToken: null });
    expect(w.hidden(OPENER)).toBe(true);
    return { w, release, delayed };
  }

  it("re-hides the opener when a delayed reopen edit lands after recovery verified the closed state", async () => {
    const { w, release, delayed } = await reopenOverrunByRecovery();

    release(); // the stalled restore edit now lands: the opener can see a soft-closed ticket
    await expect(delayed).rejects.toThrow("being changed right now");

    expect(w.ticket.status).toBe("SOFT_CLOSED");
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
    expect(w.ticket).toMatchObject({ reopenRequestedAt: null, workClaimToken: null });
  });

  it("keeps a failed repair durable: unverified, reopen and delete refused, and the sweep finishes it", async () => {
    const { w, release, delayed } = await reopenOverrunByRecovery();
    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(refused(50013, 403)); // the repair's own edit fails

    release();
    await expect(delayed).rejects.toThrow();
    expect(w.canView(OPENER)).toBe(true); // briefly visible, and recorded as unverified
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", softAccessVerifiedAt: null });
    await expect(w.lifecycle.reopen(w.control(STAFF))).rejects.toThrow("still being closed");

    await w.restart();
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
    expect(w.ticket.reopenRequestedAt).toBeNull();
    await expect(w.lifecycle.reopen(w.control(STAFF))).resolves.toMatchObject({ outcome: "reopened" });
  });

  it("does not let a verification that was underway be recorded over a late permission edit", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    // Recovery is re-verifying (unverified) when a stalled restore edit raises a repair need.
    w.ticket.softAccessVerifiedAt = null;
    const real = w.channel.permissionOverwrites.edit.getMockImplementation()!;
    w.channel.permissionOverwrites.edit.mockImplementationOnce(async (...args: any[]) => {
      await real(...args);
      w.ticket.reopenRequestedAt = new Date(); // a superseded worker's repair marker, written mid-verification
    });
    await w.restart();
    // The first pass could not record its verification over the newer repair need.
    expect(w.ticket.softAccessVerifiedAt).toBeNull();
    expect(w.ticket.reopenRequestedAt).toBeInstanceOf(Date);
    // The next pass did, with the marker cleared.
    await w.restart();
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
    expect(w.ticket.reopenRequestedAt).toBeNull();
    expect(w.hidden(OPENER)).toBe(true);
  });

  it("repairs an open ticket's opener durably when a delayed close edit lands after a reopen", async () => {
    const w = await setup();
    const release = gateNextEdit(w);
    const delayed = w.lifecycle.softClose(w.request(OPENER));
    await edited(w);
    await w.restart(3 * MINUTE); // recovery verifies the closed state; the original worker is stalled
    await expect(w.lifecycle.reopen(w.control(STAFF))).resolves.toMatchObject({ outcome: "reopened" });
    expect(w.ticket.controlsRestorePendingAt).toBeNull();

    w.channel.permissionOverwrites.edit.mockRejectedValueOnce(new Error("socket hang up")); // the repair's first try fails
    release(); // the stalled deny lands on the now-open ticket
    await delayed.catch(() => undefined);
    expect(w.ticket.status).toBe("OPEN");
    expect(w.hidden(OPENER)).toBe(true);
    expect(w.ticket.controlsRestorePendingAt).toBeInstanceOf(Date); // durable: not best-effort
    expect(w.ticket.workClaimToken).toBeNull();

    await w.restart();
    expect(w.canView(OPENER)).toBe(true);
    expect(w.ticket.controlsRestorePendingAt).toBeNull();
  });

  it("re-hides an opener shown by a delayed open-state restore after the ticket was closed again", async () => {
    const w = await setup();
    await w.lifecycle.softClose(w.request(OPENER));
    w.messages[0].edit.mockRejectedValueOnce(new Error("socket hang up")); // leaves the restore pending
    await w.lifecycle.reopen(w.control(STAFF));
    expect(w.ticket.controlsRestorePendingAt).toBeInstanceOf(Date);

    const release = gateNextEdit(w);
    const restoring = w.restart(); // the sweep's restore stalls in its opener edit
    await edited(w);
    await w.lifecycle.softClose(w.request(STAFF)); // closed again meanwhile; fences the restore lease out
    expect(w.ticket.status).toBe("SOFT_CLOSED");
    release();
    await restoring;

    expect(w.hidden(OPENER)).toBe(true);
    expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", controlsRestorePendingAt: null });
    expect(w.ticket.softAccessVerifiedAt).toBeInstanceOf(Date);
  });

  describe("terminal deletion requires verified closed access", () => {
    /** Purpose: the state a failed recovery leaves: intent cleared, access unverified, opener possibly visible. */
    async function afterFailedRecovery() {
      const w = await setup();
      await w.commands.save(w.guild, "!ct", { action: "delayed-close" });
      await w.lifecycle.softClose(w.request(OPENER));
      await w.channel.permissionOverwrites.edit(OPENER, { ViewChannel: true, SendMessages: true }, { type: 1 });
      Object.assign(w.ticket, { reopenRequestedAt: new Date(Date.now() - 10 * MINUTE), reopenRequestedByUserId: STAFF });
      w.channel.permissionOverwrites.edit.mockRejectedValueOnce(refused(50013, 403));
      await w.restart(); // recovery clears the intent, then cannot re-hide the opener
      expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", reopenRequestedAt: null, softAccessVerifiedAt: null });
      expect(w.canView(OPENER)).toBe(true);
      return w;
    }

    it("blocks Delete Ticket until the opener is hidden and verified, then archives with the opener hidden", async () => {
      const w = await afterFailedRecovery();
      w.channel.permissionOverwrites.edit.mockRejectedValueOnce(refused(50013, 403));
      await expect(w.lifecycle.deleteClosed(w.control(STAFF))).rejects.toThrow("Discord refused");
      expect(w.ticket.status).toBe("SOFT_CLOSED");
      expect(w.log.send).not.toHaveBeenCalled();
      expect(w.channel.delete).not.toHaveBeenCalled();

      let visibleWhenArchived: boolean | undefined;
      w.log.send.mockImplementationOnce(async (payload: any) => {
        visibleWhenArchived = w.canView(OPENER);
        return w.upload(payload);
      });
      await w.lifecycle.deleteClosed(w.control(STAFF));
      expect(visibleWhenArchived).toBe(false);
      expect(w.ticket.status).toBe("CLOSED");
    });

    it("keeps a scheduled deadline and retries when the closed access cannot be verified, then deletes", async () => {
      const w = await afterFailedRecovery();
      await w.type("!ct");
      const closeAt = w.ticket.closeAt;
      w.advance(4 * HOUR);
      w.channel.permissionOverwrites.edit.mockRejectedValueOnce(refused(50013, 403));

      await w.service().recoverPending(w.client);
      expect(w.ticket).toMatchObject({ status: "SOFT_CLOSED", closeAt });
      expect(w.channel.delete).not.toHaveBeenCalled();

      await w.service().recoverPending(w.client);
      expect(w.ticket.status).toBe("CLOSED");
      expect(w.canView(OPENER)).toBe(false);
    });
  });
});
