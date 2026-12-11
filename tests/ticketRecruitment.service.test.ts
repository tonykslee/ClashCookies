import { describe, expect, it, vi } from "vitest";
import { validateEvidenceAttachment } from "../src/services/tickets/TicketRecruitmentService";
import { BOT_ID, STAFF_ROLE_ID } from "./helpers/ticketFakes";
import { ADMIN, OPENER, STAFF, STRANGER, refused } from "./helpers/ticketHarness";
import { ACCOUNT_A, ACCOUNT_B, arrangeRecruitment } from "./helpers/recruitmentHarness";

const account = (h: { db: any }, tag = ACCOUNT_A) =>
  (h.db.tables.recruitmentAccount as any[]).find((row) => row.playerTag === tag);

describe("recruitment identity checks", () => {
  it("accepts only the applicant, on an open ticket of an opted-in type", async () => {
    const h = await arrangeRecruitment();
    await expect(h.ctx()).resolves.toMatchObject({ ticket: { id: h.ticket.id } });
    await expect(h.ctx(STRANGER)).rejects.toThrow("Only the applicant");
    await expect(
      h.recruitment.requireApplicant({ guild: h.guild, ticketId: h.ticket.id, userId: OPENER, channelId: "other" }),
    ).rejects.toThrow("no longer valid");
    h.db.tables.type[0].recruitmentEnabled = false;
    await expect(h.ctx()).rejects.toThrow("not enabled");
    h.db.tables.type[0].recruitmentEnabled = true;
    h.ticket.status = "CLOSING";
    await expect(h.ctx()).rejects.toThrow("not open");
  });

  it("refuses a button from a different message than the recorded opening message", async () => {
    const h = await arrangeRecruitment();
    h.ticket.openingMessageId = "123";
    await expect(
      h.recruitment.requireApplicant({
        guild: h.guild,
        ticketId: h.ticket.id,
        userId: OPENER,
        channelId: h.channel.id,
        messageId: "999",
      }),
    ).rejects.toThrow("no longer valid");
  });

  it("refuses everything where tickets are not enabled", async () => {
    const h = await arrangeRecruitment();
    const prod = new (h.recruitment.constructor as any)(h.db, { POLLING_ENV: "prod" }, h.deps, h.fetchImage);
    await expect(
      prod.requireApplicant({ guild: h.guild, ticketId: h.ticket.id, userId: OPENER, channelId: h.channel.id }),
    ).rejects.toThrow("not available");
  });

  it("lets only ticket staff or administrators review, from freshly read roles", async () => {
    const h = await arrangeRecruitment();
    await expect(h.staff(STAFF)).resolves.toBeTruthy();
    await expect(h.staff(ADMIN)).resolves.toBeTruthy();
    await expect(h.staff(OPENER)).rejects.toThrow("staff");
    await expect(h.staff(STRANGER)).rejects.toThrow("staff");
    h.members.set(STAFF, { roleIds: [] });
    await expect(h.staff(STAFF)).rejects.toThrow("staff");
    expect(h.guild.members.fetch).toHaveBeenCalledWith({ user: STAFF, force: true });
    expect(STAFF_ROLE_ID).toBeTruthy();
  });
});

describe("selecting accounts", () => {
  it("accepts linked accounts and refuses ones that are not linked to the applicant", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await expect(h.recruitment.selectAccounts(applicant, ["#PPPPPPPP"])).rejects.toThrow("not linked to you");
    await expect(h.recruitment.selectAccounts(applicant, [])).rejects.toThrow("at least one");
    const { selected } = await h.recruitment.selectAccounts(applicant, [ACCOUNT_A, ACCOUNT_B, ACCOUNT_A]);
    expect(selected.map((row) => row.playerTag)).toEqual([ACCOUNT_A, ACCOUNT_B]);
  });

  it("returns the screenshot reference of an account the applicant drops", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    const { removed } = await h.recruitment.selectAccounts(applicant, [ACCOUNT_B]);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ playerTag: ACCOUNT_A, baseEvidenceChannelId: h.channel.id });
    expect(account(h, ACCOUNT_A)).toBeUndefined();
  });

  it("revalidates linkage when a weight is submitted", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A]);
    h.setLinks([{ playerTag: ACCOUNT_B, playerName: "Beta", verified: false, revoked: false }]);
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_A, "135k")).rejects.toThrow("no longer linked");
  });
});

describe("claims", () => {
  it("stores a pending claim and never touches effective weight", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A]);
    const saved = await h.recruitment.submitWeight(applicant, ACCOUNT_A, "135k");
    expect(saved).toMatchObject({ claimedWeight: 135000, weightStatus: "PENDING", weightRevision: 1 });
    expect(h.deps.commitWeight).not.toHaveBeenCalled();
  });

  it("rejects an unparsable weight and a weight for an unselected account", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A]);
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_A, "heavy")).rejects.toThrow();
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_B, "135k")).rejects.toThrow("Select that account");
  });

  it("a resubmission moves only its own revision and resets its own decision", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    await h.recruitment.markReady(applicant);
    const staff = await h.staff(STAFF);
    const row = account(h);
    await h.recruitment.decide({
      ctx: staff, actorId: STAFF, accountId: row.id, component: "base", revision: row.baseRevision,
      decision: "APPROVE", channelId: h.channel.id,
    });
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "140k");
    expect(account(h)).toMatchObject({ weightRevision: 2, weightStatus: "PENDING", baseStatus: "APPROVED", baseRevision: 1 });
  });

  it("will not replace a weight while its approval is being written", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    account(h).weightStatus = "COMMITTING";
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_A, "140k")).rejects.toThrow("being approved");
    expect(account(h).claimedWeight).toBe(135000);
  });
});

describe("evidence intake", () => {
  it.each([
    [{ url: "https://evil.example/x.png", contentType: "image/png", size: 10 }, "did not come from Discord"],
    [{ url: "http://cdn.discordapp.com/x.png", contentType: "image/png", size: 10 }, "did not come from Discord"],
    [{ url: "https://cdn.discordapp.com/x.pdf", contentType: "application/pdf", size: 10 }, "PNG, JPEG"],
    [{ url: "https://cdn.discordapp.com/x.png", contentType: "image/png", size: 9 * 1024 * 1024 }, "smaller than 8 MB"],
    [{ url: "https://cdn.discordapp.com/x.png", contentType: null, size: 10 }, "PNG, JPEG"],
  ])("refuses %j", (input, message) => {
    expect(() => validateEvidenceAttachment({ name: "x", ...(input as any) })).toThrow(message);
  });

  it("re-posts the screenshot as a deletable bot message without pings, keeping only ids", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    expect(h.fetchImage).toHaveBeenCalledWith(h.attachment.url);
    const sent = h.channel.send.mock.calls.at(-1)![0];
    expect(sent.content).toContain(`Dusk evidence · ticket #${h.ticket.number} · ${ACCOUNT_A}`);
    expect(sent.allowedMentions).toEqual({ parse: [] });
    expect(sent.files).toHaveLength(1);
    expect(JSON.stringify(h.db.tables)).not.toMatch(/discordapp|png-bytes/);
    expect(applicant.ticket.id).toBe(h.ticket.id);
    expect(account(h)).toMatchObject({ baseStatus: "PENDING", baseRevision: 1 });
  });

  it("returns the previous copy when a newer screenshot replaces it", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    const first = account(h).baseEvidenceMessageId;
    const copy = await h.recruitment.relayEvidence(h.channel, h.attachment, { number: 1, playerTag: ACCOUNT_A, revision: 2 });
    const { previous } = await h.recruitment.submitBase(applicant, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id });
    expect(previous).toEqual({ channelId: h.channel.id, messageId: first });
    expect(account(h)).toMatchObject({ baseRevision: 2, baseEvidenceMessageId: copy.id });
  });
});

describe("readiness", () => {
  it("lists what is missing and marks ready once, then reports repeats", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await expect(h.recruitment.markReady(applicant)).rejects.toThrow("Choose the accounts");
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A]);
    await expect(h.recruitment.markReady(applicant)).rejects.toThrow(`${ACCOUNT_A}: needs weight and base screenshot`);
    await h.prepare();
    await expect(h.recruitment.markReady(applicant)).resolves.toEqual({ firstTime: true });
    await expect(h.recruitment.markReady(applicant)).resolves.toEqual({ firstTime: false });
  });

  it("blocks a decision before the applicant is ready", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const staff = await h.staff(STAFF);
    await expect(h.recruitment.loadForDecision(staff, account(h).id)).rejects.toThrow("not marked this application ready");
  });
});

describe("decisions", () => {
  async function ready() {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    await h.recruitment.markReady(applicant);
    const staff = await h.staff(STAFF);
    const decide = (extra: Record<string, unknown>) =>
      h.recruitment.decide({
        ctx: staff, actorId: STAFF, accountId: account(h).id, component: "weight", revision: 1,
        decision: "APPROVE", channelId: h.channel.id, cocService: h.cocService, ...extra,
      } as any);
    return { h, applicant, staff, decide };
  }

  it("approves a weight through the deferment owner and only then marks it approved", async () => {
    const { h, decide } = await ready();
    h.deps.commitWeight = vi.fn(async () => {
      expect(account(h).weightStatus).toBe("COMMITTING");
      return { ok: true as const, outcome: "created" as const };
    });
    await decide({});
    expect(h.deps.commitWeight).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: h.guild.id, playerTag: ACCOUNT_A, weight: 135000 }),
    );
    expect(account(h)).toMatchObject({ weightStatus: "APPROVED", weightDecidedByUserId: STAFF });
  });

  it("does not report success when the deferment write fails, and leaves it pending", async () => {
    const { h, decide } = await ready();
    h.deps.commitWeight = vi.fn(async () => ({ ok: false as const, error: "write_failed" as const }));
    await expect(decide({})).rejects.toThrow("could not be saved");
    expect(account(h)).toMatchObject({ weightStatus: "PENDING", weightDecidedByUserId: null });
  });

  it("retries an approval that was interrupted mid-write", async () => {
    const { h, decide } = await ready();
    account(h).weightStatus = "COMMITTING";
    await decide({});
    expect(account(h).weightStatus).toBe("APPROVED");
  });

  it("refuses a decision made on an older revision", async () => {
    const { h, applicant, decide } = await ready();
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "150k");
    await expect(decide({ revision: 1 })).rejects.toThrow("changed");
    expect(h.deps.commitWeight).not.toHaveBeenCalled();
    expect(account(h).weightStatus).toBe("PENDING");
  });

  it("will not approve a weight once the account is no longer the applicant's", async () => {
    const { h, decide } = await ready();
    h.setLinks([]);
    await expect(decide({})).rejects.toThrow("no longer linked to the applicant");
    expect(h.deps.commitWeight).not.toHaveBeenCalled();
  });

  it("decides weight and base independently", async () => {
    const { h, decide } = await ready();
    await decide({ component: "base", revision: 1, decision: "REJECT", reasons: ["base_errors"] });
    expect(account(h)).toMatchObject({ baseStatus: "REJECTED", weightStatus: "PENDING" });
    await decide({});
    expect(account(h)).toMatchObject({ baseStatus: "REJECTED", weightStatus: "APPROVED" });
  });

  it("requires a valid reason, and a note for Other", async () => {
    const { decide } = await ready();
    await expect(decide({ decision: "REJECT", reasons: [] })).rejects.toThrow();
    await expect(decide({ decision: "REJECT", reasons: ["nonsense"] })).rejects.toThrow();
    await expect(decide({ decision: "REJECT", reasons: ["other"], note: " " })).rejects.toThrow();
    await expect(decide({ decision: "REJECT", reasons: ["other"], note: "blurry" })).resolves.toMatchObject({
      weightStatus: "REJECTED", weightNote: "blurry",
    });
  });

  it("cannot decide the same revision twice", async () => {
    const { decide } = await ready();
    await decide({});
    await expect(decide({})).rejects.toThrow();
  });

  it("surfaces a conflict with an authoritative weight instead of overriding it", async () => {
    const { h, staff } = await ready();
    h.deps.loadEffectiveWeight = vi.fn(async () => ({ effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" }));
    const conflict = await h.recruitment.conflictFor(staff.ticket.guildId, account(h));
    expect(conflict).toMatchObject({ conflicts: true, outcome: "claim_not_higher_ignored", effectiveWeight: 150000 });
  });
});

describe("the review panel", () => {
  async function ready() {
    const h = await arrangeRecruitment();
    h.db.tables.type[0].mentionRoleIds = [STAFF_ROLE_ID];
    const applicant = await h.prepare();
    await h.recruitment.markReady(applicant);
    return { h, applicant };
  }
  const panels = (h: any) => h.messages.filter((m: any) => m.embeds?.some((e: any) => e.footer?.text?.startsWith("Recruitment review")));

  it("posts once, pinging only the configured roles, then edits in place without pings", async () => {
    const { h, applicant } = await ready();
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    const sent = h.channel.send.mock.calls.at(-1)![0];
    expect(sent.content).toBe(`<@&${STAFF_ROLE_ID}>`);
    expect(sent.allowedMentions).toEqual({ parse: [], roles: [STAFF_ROLE_ID] });
    expect(panels(h)).toHaveLength(1);

    const sends = h.channel.send.mock.calls.length;
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "140k");
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(h.channel.send.mock.calls.length).toBe(sends);
    expect(panels(h)).toHaveLength(1);
    expect(panels(h)[0].edit).toHaveBeenCalled();
    expect(panels(h)[0].embeds[0].description).toContain("140,000");
  });

  it("shows pending items in a selection menu and the decision afterwards", async () => {
    const { h } = await ready();
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    const message = panels(h)[0];
    expect(message.payload.components).toHaveLength(1);
    const staff = await h.staff(STAFF);
    await h.recruitment.decide({
      ctx: staff, actorId: STAFF, accountId: account(h).id, component: "base", revision: 1,
      decision: "APPROVE", channelId: h.channel.id,
    });
    await h.recruitment.decide({
      ctx: staff, actorId: STAFF, accountId: account(h).id, component: "weight", revision: 1,
      decision: "APPROVE", channelId: h.channel.id, cocService: h.cocService,
    });
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(message.payload.components).toHaveLength(0);
    expect(message.embeds[0].description).toContain("Nothing is waiting");
  });

  it("does nothing before the applicant is ready", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(0);
  });

  it("adopts an unrecorded earlier post after a restart instead of posting a second panel", async () => {
    const { h } = await ready();
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    const existing = panels(h)[0];
    Object.assign(h.db.tables.recruitment[0], {
      reviewMessageId: null, reviewChannelId: null, reviewRequestedAt: new Date(Date.now() - 10 * 60_000),
    });
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(1);
    expect(h.db.tables.recruitment[0]).toMatchObject({ reviewMessageId: existing.id, reviewRequestedAt: null });
  });

  it("reposts a panel that was deleted", async () => {
    const { h } = await ready();
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    const index = h.messages.indexOf(panels(h)[0]);
    h.messages.splice(index, 1);
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(1);
  });

  it("does not let a Discord failure undo a saved change", async () => {
    const { h } = await ready();
    h.channel.send.mockRejectedValueOnce(refused(50013, 403));
    await expect(h.recruitment.syncReviewPanelSafely(h.guild, h.ticket.id)).resolves.toBeUndefined();
    expect(account(h)).toMatchObject({ weightStatus: "PENDING" });
  });
});

describe("screenshot cleanup", () => {
  it("deletes recorded copies and unrecorded ones found by their label, then forgets references", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const stray = await h.recruitment.relayEvidence(h.channel, h.attachment, { number: h.ticket.number, playerTag: ACCOUNT_B, revision: 1 });
    h.say("an ordinary message");
    const count = await h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel);
    expect(count).toBe(2);
    expect(h.messages.some((m: any) => String(m.content).startsWith("Dusk evidence"))).toBe(false);
    expect(h.messages.some((m: any) => m.content === "an ordinary message")).toBe(true);
    expect(account(h)).toMatchObject({ baseEvidenceChannelId: null, baseEvidenceMessageId: null });
    expect(stray.delete).toHaveBeenCalled();
  });

  it("treats an already deleted copy as deleted", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    h.messages.splice(h.messages.findIndex((m: any) => m.id === account(h).baseEvidenceMessageId), 1);
    await expect(h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel)).resolves.toBeGreaterThanOrEqual(0);
    expect(account(h).baseEvidenceMessageId).toBeNull();
  });

  it("throws, and keeps references, when a copy cannot be deleted", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const copy = h.messages.find((m: any) => m.id === account(h).baseEvidenceMessageId);
    copy.delete.mockRejectedValue(refused(50013, 403));
    await expect(h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel)).rejects.toThrow();
    expect(account(h).baseEvidenceMessageId).toBe(copy.id);
  });

  it("does nothing for a ticket with no recruitment", async () => {
    const h = await arrangeRecruitment();
    await expect(h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel)).resolves.toBe(0);
    expect(BOT_ID).toBeTruthy();
  });
});

describe("closing a recruitment ticket", () => {
  it("deletes screenshot copies before the transcript, and keeps none in it", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    await h.lifecycle.close(h.request());
    expect(h.ticket.status).toBe("CLOSED");
    expect(h.messages.some((m: any) => String(m.content).startsWith("Dusk evidence"))).toBe(false);
    const html = (await import("./helpers/ticketHarness")).uploadedHtml(h.transcripts[0]);
    expect(html).not.toMatch(/Dusk evidence|base-1|discordapp/);
    expect(account(h)).toMatchObject({ baseEvidenceChannelId: null, baseEvidenceMessageId: null });
  });

  it("keeps the channel and retries when a screenshot cannot be deleted", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const copy = h.messages.find((m: any) => m.id === account(h).baseEvidenceMessageId);
    const realDelete = copy.delete;
    copy.delete = vi.fn().mockRejectedValue(refused(50013, 403));
    await expect(h.lifecycle.close(h.request())).rejects.toThrow();
    expect(h.channel.delete).not.toHaveBeenCalled();
    expect(h.ticket.status).toBe("CLOSING");

    copy.delete = realDelete;
    await h.restart();
    expect(h.channel.delete).toHaveBeenCalled();
    expect(h.ticket.status).toBe("CLOSED");
  });
});
