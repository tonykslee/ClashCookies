import { describe, expect, it, vi } from "vitest";
import {
  EvidenceSendAmbiguousError,
  EvidenceUploadPendingError,
  UPLOAD_LEASE_MS,
  validateEvidenceAttachment,
} from "../src/services/tickets/TicketRecruitmentService";
import { WeightConflictUnconfirmedError } from "../src/services/WeightClaimReview";
import { STAFF_ROLE_ID } from "./helpers/ticketFakes";
import { ADMIN, OPENER, STAFF, STRANGER, refused, uploadedHtml } from "./helpers/ticketHarness";
import { ACCOUNT_A, ACCOUNT_B, arrangeRecruitment } from "./helpers/recruitmentHarness";

const account = (h: { db: any }, tag = ACCOUNT_A) =>
  (h.db.tables.recruitmentAccount as any[]).find((row) => row.playerTag === tag);
const panels = (h: any) =>
  h.messages.filter((m: any) => m.embeds?.some((e: any) => e.footer?.text?.startsWith("Recruitment review")));
const evidence = (h: any) => h.messages.filter((m: any) => String(m.content).startsWith("Dusk evidence"));

/** Purpose: a ticket whose applicant is ready, with helpers to decide as staff. */
async function ready(overrides: any = {}, pages?: number) {
  const h = await arrangeRecruitment(overrides, pages);
  const applicant = await h.prepare();
  await h.recruitment.savePreferences(applicant, { preferredType: "NONE" });
  await h.recruitment.markReady(applicant);
  const approve = (extra: Record<string, unknown> = {}) =>
    h.decide({ accountId: account(h).id, component: "weight", revision: 1, decision: "APPROVE", ...extra });
  return { h, applicant, approve };
}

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
        guild: h.guild, ticketId: h.ticket.id, userId: OPENER, channelId: h.channel.id, messageId: "999",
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
  });
});

describe("selecting accounts", () => {
  it("accepts linked accounts and refuses ones that are not linked to the applicant", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await expect(h.recruitment.selectAccounts(applicant, ["#PPPPPPPP"], h.guild)).rejects.toThrow("not linked to you");
    await expect(h.recruitment.selectAccounts(applicant, [], h.guild)).rejects.toThrow("at least one");
    const { selected } = await h.recruitment.selectAccounts(applicant, [ACCOUNT_A, ACCOUNT_B, ACCOUNT_A], h.guild);
    expect(selected.map((row) => row.playerTag)).toEqual([ACCOUNT_A, ACCOUNT_B]);
  });

  it("deletes the screenshot of a dropped account before forgetting it", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    expect(evidence(h)).toHaveLength(1);
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_B], h.guild);
    expect(evidence(h)).toHaveLength(0);
    expect(account(h, ACCOUNT_A)).toBeUndefined();
  });

  it("keeps the account and its reference when the screenshot cannot be deleted", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    const copy = h.messages.find((m: any) => m.id === account(h).baseEvidenceMessageId);
    copy.delete.mockRejectedValue(refused(50013, 403));
    await expect(h.recruitment.selectAccounts(applicant, [ACCOUNT_B], h.guild)).rejects.toThrow();
    expect(account(h)).toMatchObject({ playerTag: ACCOUNT_A, baseEvidenceMessageId: copy.id });
    expect(evidence(h)).toHaveLength(1);
  });

  it("treats a genuinely missing screenshot as deleted but an API error as a failure", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    h.channel.messages.fetch.mockRejectedValueOnce(refused(0, 500));
    await expect(h.recruitment.selectAccounts(applicant, [ACCOUNT_B], h.guild)).rejects.toThrow();
    expect(account(h, ACCOUNT_A)).toBeTruthy();
    h.messages.splice(h.messages.findIndex((m: any) => m.id === account(h).baseEvidenceMessageId), 1);
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_B], h.guild);
    expect(account(h, ACCOUNT_A)).toBeUndefined();
  });

  it("does not mistake a failed channel lookup for a deleted channel", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const ref = { channelId: h.channel.id, messageId: account(h).baseEvidenceMessageId };
    h.guild.channels.fetch.mockRejectedValueOnce(refused(50001, 403));
    await expect(h.recruitment.deleteEvidenceCopy(h.guild, ref)).rejects.toThrow();
    h.guild.channels.fetch.mockRejectedValueOnce(refused(10003, 404));
    await expect(h.recruitment.deleteEvidenceCopy(h.guild, ref)).resolves.toBeUndefined();
  });

  it("is refused once the ticket is closing", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    h.ticket.status = "CLOSING";
    await expect(h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild)).rejects.toThrow("not open");
    expect(h.db.tables.recruitmentAccount).toHaveLength(0);
  });

  it("creates each account once when the same selection is made concurrently", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await Promise.all([
      h.recruitment.selectAccounts(applicant, [ACCOUNT_A, ACCOUNT_B], h.guild),
      h.recruitment.selectAccounts(applicant, [ACCOUNT_A, ACCOUNT_B], h.guild),
    ]);
    expect(h.db.tables.recruitmentAccount).toHaveLength(2);
  });

  it("revalidates linkage inside the write", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    h.deps.isLinked = vi.fn(async () => false);
    await expect(h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild)).rejects.toThrow("no longer linked");
  });
});

describe("claims", () => {
  it("stores a pending claim and never touches effective weight", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    const saved = await h.recruitment.submitWeight(applicant, ACCOUNT_A, "135k");
    expect(saved).toMatchObject({ claimedWeight: 135000, weightStatus: "PENDING", weightRevision: 1 });
    expect(h.deps.commitWeight).not.toHaveBeenCalled();
    expect(h.weights.committed).toEqual([]);
  });

  it("rejects an unparsable weight and a weight for an unselected account", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_A, "heavy")).rejects.toThrow();
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_B, "135k")).rejects.toThrow("Select that account");
  });

  it("revalidates linkage when a weight is submitted", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    h.setLinks([{ playerTag: ACCOUNT_B, playerName: "Beta", verified: false, revoked: false }]);
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_A, "135k")).rejects.toThrow("no longer linked");
  });

  it("a resubmission moves only its own revision and resets its own decision", async () => {
    const { h, applicant } = await ready();
    await h.decide({ accountId: account(h).id, component: "base", revision: 1, decision: "APPROVE" });
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "140k");
    expect(account(h)).toMatchObject({ weightRevision: 2, weightStatus: "PENDING", baseStatus: "APPROVED", baseRevision: 1 });
  });

  it("is refused once the ticket is closing, and for an account removed meanwhile", async () => {
    const { h, applicant } = await ready();
    h.ticket.status = "CLOSING";
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_A, "140k")).rejects.toThrow("not open");
    expect(account(h).claimedWeight).toBe(135000);
    h.ticket.status = "OPEN";
    h.db.tables.recruitmentAccount.splice(0);
    await expect(h.recruitment.submitWeight(applicant, ACCOUNT_A, "140k")).rejects.toThrow("Select that account");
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
    await h.prepare();
    expect(h.fetchImage).toHaveBeenCalledWith(h.attachment.url);
    const sent = h.channel.send.mock.calls.at(-1)![0];
    expect(sent.content).toContain(`Dusk evidence · ticket #${h.ticket.number} · \`${ACCOUNT_A}\``);
    expect(sent.allowedMentions).toEqual({ parse: [] });
    expect(JSON.stringify(h.db.tables)).not.toMatch(/discordapp|png-bytes/);
    expect(account(h)).toMatchObject({ baseStatus: "PENDING", baseRevision: 1 });
  });

  it("deletes the previous copy first and refuses the replacement if that fails", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    const first = h.messages.find((m: any) => m.id === account(h).baseEvidenceMessageId);
    const copy = await h.recruitment.relayEvidence(h.channel, h.attachment, { number: 1, playerTag: ACCOUNT_A, revision: 2 });
    first.delete.mockRejectedValueOnce(refused(50013, 403));
    await expect(
      h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id }),
    ).rejects.toThrow();
    expect(account(h)).toMatchObject({ baseRevision: 1, baseEvidenceMessageId: first.id });

    await h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id });
    expect(account(h)).toMatchObject({ baseRevision: 2, baseEvidenceMessageId: copy.id });
    expect(h.messages).not.toContain(first);
  });

  it("refuses concurrent uploads that both replaced the same screenshot", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    const copyOf = (revision: number) =>
      h.recruitment.relayEvidence(h.channel, h.attachment, { number: 1, playerTag: ACCOUNT_A, revision });
    const [a, b] = [await copyOf(2), await copyOf(2)];
    const record = (copy: any) =>
      h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id });
    const results = await Promise.allSettled([record(a), record(b)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(account(h).baseRevision).toBe(2);
  });

  it("posts nothing, and records nothing, once the ticket is closing", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    h.ticket.status = "CLOSING";
    const before = h.channel.send.mock.calls.length;
    await expect(
      h.recruitment.relayEvidence(h.channel, h.attachment, { number: 1, playerTag: ACCOUNT_A, revision: 1, ticketId: h.ticket.id }),
    ).rejects.toThrow("not open");
    expect(h.channel.send.mock.calls.length).toBe(before);
  });

  it("a copy posted just before closing began cannot be recorded, and closing still removes it", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    const copy = await h.recruitment.relayEvidence(h.channel, h.attachment, {
      number: h.ticket.number, playerTag: ACCOUNT_A, revision: 1, ticketId: h.ticket.id,
    });
    // Closing has begun (and was interrupted) by the time the upload is recorded.
    Object.assign(h.ticket, { status: "CLOSING", closeRequestedByUserId: OPENER });
    await expect(
      h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id }),
    ).rejects.toThrow("not open");
    await h.restart();
    expect(h.ticket.status).toBe("CLOSED");
    expect(evidence(h)).toHaveLength(0);
    expect(account(h).baseEvidenceMessageId).toBeNull();
  });
});

describe("readiness", () => {
  it("lists what is missing and marks ready once, then reports repeats", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await expect(h.recruitment.markReady(applicant)).rejects.toThrow("Choose the accounts");
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    await expect(h.recruitment.markReady(applicant)).rejects.toThrow(`${ACCOUNT_A}: needs weight and base screenshot`);
    await h.prepare();
    await expect(h.recruitment.markReady(applicant)).rejects.toThrow("BL preference: choose type A, B or C, or choose No preference");
    await h.recruitment.savePreferences(applicant, { preferredType: "NONE" });
    await expect(h.recruitment.markReady(applicant)).resolves.toEqual({ firstTime: true });
    await expect(h.recruitment.markReady(applicant)).resolves.toEqual({ firstTime: false });
  });

  it("blocks a decision before the applicant is ready", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    await expect(
      h.decide({ accountId: account(h).id, component: "weight", revision: 1, decision: "APPROVE" }),
    ).rejects.toThrow("not marked this application ready");
  });
});

describe("weight approval is one atomic, idempotent unit", () => {
  it("claims the approval and writes the weight together", async () => {
    const { h, approve } = await ready();
    await approve();
    expect(h.weights.committed).toEqual([135000]);
    expect(account(h)).toMatchObject({ weightStatus: "APPROVED", weightDecidedByUserId: STAFF });
    expect(h.deps.commitWeight).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: h.guild.id, playerTag: ACCOUNT_A, weight: 135000 }),
    );
  });

  it("a failed write changes nothing: the claim stays pending and no weight moves", async () => {
    const { h, approve } = await ready();
    h.weights.failWrite = true;
    await expect(approve()).rejects.toThrow("nothing was changed");
    expect(account(h)).toMatchObject({ weightStatus: "PENDING", weightDecidedByUserId: null, weightDecidedAt: null });
    expect(h.weights.committed).toEqual([]);
    // The same click can simply be repeated.
    h.weights.failWrite = false;
    await approve();
    expect(h.weights.committed).toEqual([135000]);
  });

  it("applies one of two simultaneous approvals and refuses the other", async () => {
    const { h, approve } = await ready();
    const results = await Promise.allSettled([approve(), approve()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(h.weights.committed).toEqual([135000]);
  });

  it("refuses a repeat of an approval that already happened", async () => {
    const { h, approve } = await ready();
    await approve();
    await expect(approve()).rejects.toThrow("not waiting for review");
    expect(h.weights.committed).toEqual([135000]);
  });

  it("refuses a stale click after the applicant resubmitted", async () => {
    const { h, applicant, approve } = await ready();
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "150k");
    await expect(approve()).rejects.toThrow("changed");
    expect(h.weights.committed).toEqual([]);
  });

  it("writes nothing when the applicant resubmits while the approval is in flight", async () => {
    const { h, applicant, approve } = await ready();
    h.weights.beforeCommit = async () => {
      await h.recruitment.submitWeight(applicant, ACCOUNT_A, "150k");
    };
    await expect(approve()).rejects.toThrow("changed");
    expect(h.weights.committed).toEqual([]);
    expect(account(h)).toMatchObject({ claimedWeight: 150000, weightStatus: "PENDING", weightRevision: 2 });
  });

  it("writes nothing when the account is deselected while the approval is in flight", async () => {
    const { h, applicant, approve } = await ready();
    h.weights.beforeCommit = async () => {
      await h.recruitment.selectAccounts(applicant, [ACCOUNT_B], h.guild);
    };
    await expect(approve()).rejects.toThrow();
    expect(h.weights.committed).toEqual([]);
    expect(account(h)).toBeUndefined();
  });

  it("writes nothing when the ticket starts closing while the approval is in flight", async () => {
    const { h, approve } = await ready();
    h.weights.beforeCommit = async () => {
      h.ticket.status = "CLOSING";
    };
    await expect(approve()).rejects.toThrow("not open");
    expect(h.weights.committed).toEqual([]);
    expect(account(h).weightStatus).toBe("PENDING");
  });

  it("writes nothing when the account stops being the applicant's", async () => {
    const { h, approve } = await ready();
    h.weights.beforeCommit = async () => h.setLinks([]);
    await expect(approve()).rejects.toThrow("no longer linked");
    expect(h.weights.committed).toEqual([]);
  });

  it("refuses to overwrite a weight entered after the rep opened the claim", async () => {
    const { h, approve } = await ready();
    h.weights.beforeCommit = async () => {
      h.weights.version = { ...h.weights.version, deferment: { deferredWeight: 160000, status: "open" } };
    };
    await expect(approve()).rejects.toThrow("newer weight entry");
    expect(h.weights.committed).toEqual([]);
    expect(account(h).weightStatus).toBe("PENDING");
  });

  it("re-checks the actor's authorization at the moment of approval", async () => {
    const { h, approve } = await ready();
    h.members.set(STAFF, { roleIds: [] });
    await expect(approve()).rejects.toThrow("staff");
    expect(h.weights.committed).toEqual([]);
  });
});

describe("weight conflicts", () => {
  it("requires confirmation of an authoritative entry before anything is written", async () => {
    const { h, approve } = await ready();
    h.weights.effective = { effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" };
    const shown = (await approve().catch((error: unknown) => error)) as WeightConflictUnconfirmedError;
    expect(shown).toBeInstanceOf(WeightConflictUnconfirmedError);
    expect(h.weights.committed).toEqual([]);
    expect(account(h).weightStatus).toBe("PENDING");

    await approve({ acknowledgedToken: shown.token });
    expect(h.weights.committed).toEqual([135000]);
  });

  it("binds the confirmation to the entry versions shown: a hidden lower deferment edited meanwhile is not covered", async () => {
    const { h, approve } = await ready();
    h.weights.effective = { effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" };
    h.weights.version.deferment = { deferredWeight: 120000, status: "open" };
    const shown = (await approve().catch((error: unknown) => error)) as WeightConflictUnconfirmedError;
    // Same winning weight, different entry beneath it.
    h.weights.version.deferment = { deferredWeight: 125000, status: "open" };
    await expect(approve({ acknowledgedToken: shown.token })).rejects.toBeInstanceOf(WeightConflictUnconfirmedError);
    expect(h.weights.committed).toEqual([]);
    expect(account(h).weightStatus).toBe("PENDING");
  });

  it("does not accept a confirmation of an entry that has since changed", async () => {
    const { h, approve } = await ready();
    h.weights.effective = { effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" };
    await expect(approve({ acknowledgedToken: "000000000000" })).rejects.toBeInstanceOf(WeightConflictUnconfirmedError);
    expect(h.weights.committed).toEqual([]);
  });

  it("confirms a differing open deferment even when the claim matches the winning FWA weight", async () => {
    const { h, approve } = await ready();
    h.weights.effective = { effectiveWeight: 135000, effectiveSource: "FwaClanMemberCurrent" };
    h.weights.version.deferment = { deferredWeight: 120000, status: "open" };
    const shown = (await approve().catch((error: unknown) => error)) as WeightConflictUnconfirmedError;
    expect(shown).toBeInstanceOf(WeightConflictUnconfirmedError);
    expect(shown.conflict).toMatchObject({ effectiveSource: "WeightInputDeferment", effectiveWeight: 120000 });
    expect(h.weights.committed).toEqual([]);
    await approve({ acknowledgedToken: shown.token });
    expect(h.weights.committed).toEqual([135000]);
  });

  it("treats an earlier deferred weight as an entry to confirm too", async () => {
    const { h, approve } = await ready();
    h.weights.effective = { effectiveWeight: 120000, effectiveSource: "WeightInputDeferment" };
    await expect(approve()).rejects.toBeInstanceOf(WeightConflictUnconfirmedError);
  });

  it("needs no confirmation when nothing, the fallback, or an equal weight exists", async () => {
    const { h, approve } = await ready();
    h.weights.effective = { effectiveWeight: 5, effectiveSource: "PlayerCurrent" };
    await approve();
    expect(h.weights.committed).toEqual([135000]);
  });

  it("surfaces the conflict for display without deciding it", async () => {
    const { h } = await ready();
    h.weights.effective = { effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" };
    const conflict = await h.recruitment.conflictFor(h.ticket.guildId, account(h));
    expect(conflict).toMatchObject({ conflicts: true, outcome: "claim_not_higher_ignored", effectiveWeight: 150000 });
  });
});

describe("other decisions", () => {
  it("decides weight and base independently", async () => {
    const { h, approve } = await ready();
    await h.decide({ accountId: account(h).id, component: "base", revision: 1, decision: "REJECT", reasons: ["base_errors"] });
    expect(account(h)).toMatchObject({ baseStatus: "REJECTED", weightStatus: "PENDING" });
    await approve();
    expect(account(h)).toMatchObject({ baseStatus: "REJECTED", weightStatus: "APPROVED" });
  });

  it("requires a valid reason, and a note for Other", async () => {
    const { h } = await ready();
    const reject = (extra: Record<string, unknown>) =>
      h.decide({ accountId: account(h).id, component: "weight", revision: 1, decision: "REJECT", ...extra });
    await expect(reject({ reasons: [] })).rejects.toThrow();
    await expect(reject({ reasons: ["nonsense"] })).rejects.toThrow();
    await expect(reject({ reasons: ["other"], note: " " })).rejects.toThrow();
    await expect(reject({ reasons: ["other"], note: "blurry" })).resolves.toMatchObject({
      weightStatus: "REJECTED", weightNote: "blurry",
    });
  });

  it("approves a base only while its screenshot still exists", async () => {
    const { h } = await ready();
    const approveBase = () => h.decide({ accountId: account(h).id, component: "base", revision: 1, decision: "APPROVE" });
    h.channel.messages.fetch.mockRejectedValueOnce(refused(0, 500));
    await expect(approveBase()).rejects.toThrow();
    expect(account(h).baseStatus).toBe("PENDING");

    const stored = h.messages.findIndex((m: any) => m.id === account(h).baseEvidenceMessageId);
    const [removed] = h.messages.splice(stored, 1);
    await expect(approveBase()).rejects.toThrow("no longer in the ticket");
    expect(account(h).baseStatus).toBe("PENDING");

    h.messages.push(removed);
    await expect(approveBase()).resolves.toMatchObject({ baseStatus: "APPROVED" });
  });

  it("will not approve a base whose screenshot was replaced meanwhile", async () => {
    const { h, applicant } = await ready();
    const approving = h.decide({ accountId: account(h).id, component: "base", revision: 1, decision: "APPROVE" });
    const copy = await h.recruitment.relayEvidence(h.channel, h.attachment, { number: 1, playerTag: ACCOUNT_A, revision: 2 });
    await h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id });
    await approving.catch(() => undefined);
    expect(account(h)).toMatchObject({ baseRevision: 2, baseStatus: "PENDING" });
  });

  it("will not decide a base once the ticket is closing", async () => {
    const { h } = await ready();
    h.ticket.status = "CLOSING";
    await expect(
      h.decide({ accountId: account(h).id, component: "base", revision: 1, decision: "REJECT", reasons: ["base_errors"] }),
    ).rejects.toThrow("not open");
  });
});

describe("the review panel", () => {
  it("posts once, pinging only the configured roles, then edits in place without pings", async () => {
    const { h, applicant } = await ready();
    h.db.tables.type[0].mentionRoleIds = [STAFF_ROLE_ID];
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
    expect(panels(h)[0].edit).toHaveBeenCalled();
    expect(panels(h)[0].embeds[0].description).toContain("140,000");
  });

  it("posts exactly one panel when synced concurrently", async () => {
    const { h } = await ready();
    await Promise.all([
      h.recruitment.syncReviewPanel(h.guild, h.ticket.id),
      h.recruitment.syncReviewPanel(h.guild, h.ticket.id),
      h.recruitment.syncReviewPanel(h.guild, h.ticket.id),
    ]);
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(1);
  });

  it("does not ping again when the applicant presses Done again or a deleted panel is reposted", async () => {
    const { h, applicant } = await ready();
    h.db.tables.type[0].mentionRoleIds = [STAFF_ROLE_ID];
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    await h.recruitment.markReady(applicant);
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    h.messages.splice(h.messages.indexOf(panels(h)[0]), 1);
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(1);
    expect(h.channel.send.mock.calls.at(-1)![0].content).toBeUndefined();
    expect(h.channel.send.mock.calls.filter(([p]: any) => p.content === `<@&${STAFF_ROLE_ID}>`)).toHaveLength(1);
  });

  it("shows the decision afterwards and drops the selector when nothing is pending", async () => {
    const { h, approve } = await ready();
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    const message = panels(h)[0];
    expect(message.payload.components).toHaveLength(1);
    await h.decide({ accountId: account(h).id, component: "base", revision: 1, decision: "APPROVE" });
    await approve();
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

  it("leaves a recent unconfirmed post alone, and reposts only after the settle period", async () => {
    const { h } = await ready();
    Object.assign(h.db.tables.recruitment[0], { reviewRequestedAt: new Date(), reviewNotifiedAt: new Date() });
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(0);
    h.db.tables.recruitment[0].reviewRequestedAt = new Date(Date.now() - 10 * 60_000);
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(1);
    expect(h.channel.send.mock.calls.at(-1)![0].content).toBeUndefined();
  });

  it("will not post a second panel while it cannot search the whole history for the first", async () => {
    const { h } = await ready({}, 1);
    Object.assign(h.db.tables.recruitment[0], { reviewRequestedAt: new Date(Date.now() - 10 * 60_000) });
    for (let index = 0; index < 150; index += 1) h.say(`line ${index}`);
    await expect(h.recruitment.syncReviewPanel(h.guild, h.ticket.id)).rejects.toThrow("could not be searched");
    expect(panels(h)).toHaveLength(0);
  });

  it("releases a refused post so it can be retried at once, with its ping intact", async () => {
    const { h } = await ready();
    h.channel.send.mockRejectedValueOnce(refused(50013, 403));
    await expect(h.recruitment.syncReviewPanel(h.guild, h.ticket.id)).rejects.toThrow();
    expect(h.db.tables.recruitment[0]).toMatchObject({ reviewRequestedAt: null, reviewNotifiedAt: null });
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(1);
  });

  it("does not let a Discord failure undo a saved change", async () => {
    const { h } = await ready();
    h.channel.send.mockRejectedValueOnce(refused(50013, 403));
    await expect(h.recruitment.syncReviewPanelSafely(h.guild, h.ticket.id)).resolves.toBeUndefined();
    expect(account(h)).toMatchObject({ weightStatus: "PENDING" });
  });

  it("is recovered after a restart: an unposted panel, then a panel left behind by a change", async () => {
    const { h, applicant } = await ready();
    await expect(h.recruitment.panelsNeedingSync(10)).resolves.toEqual([{ ticketId: h.ticket.id, guildId: h.guild.id }]);

    await h.restart();
    expect(panels(h)).toHaveLength(0);
    const lifecycle = h.lifecycleWith();
    await lifecycle.recoverPending(h.client);
    expect(panels(h)).toHaveLength(1);
    expect(h.db.tables.recruitment[0].reviewDirtyAt).toBeNull();
    await expect(h.recruitment.panelsNeedingSync(10)).resolves.toEqual([]);

    // A change committed but the process died before the edit.
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "141k");
    expect(panels(h)[0].embeds[0].description).not.toContain("141,000");
    await expect(h.recruitment.panelsNeedingSync(10)).resolves.toHaveLength(1);
    await lifecycle.recoverPending(h.client);
    expect(panels(h)[0].embeds[0].description).toContain("141,000");
    expect(panels(h)).toHaveLength(1);
  });

  it("is not touched by recovery once the ticket is settled", async () => {
    const { h } = await ready();
    await h.recruitment.settle(h.ticket.id);
    await expect(h.recruitment.panelsNeedingSync(10)).resolves.toEqual([]);
  });
});

describe("screenshot cleanup", () => {
  it("deletes recorded copies and unrecorded ones found by their label, clearing references as it goes", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const stray = await h.recruitment.relayEvidence(h.channel, h.attachment, { number: h.ticket.number, playerTag: ACCOUNT_B, revision: 1 });
    h.say("an ordinary message");
    const count = await h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel);
    expect(count).toBe(2);
    expect(evidence(h)).toHaveLength(0);
    expect(h.messages.some((m: any) => m.content === "an ordinary message")).toBe(true);
    expect(account(h)).toMatchObject({ baseEvidenceChannelId: null, baseEvidenceMessageId: null });
    expect(stray.delete).toHaveBeenCalled();
  });

  it("treats an already deleted copy as deleted", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    h.messages.splice(h.messages.findIndex((m: any) => m.id === account(h).baseEvidenceMessageId), 1);
    await h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel);
    expect(account(h).baseEvidenceMessageId).toBeNull();
  });

  it("throws, and keeps the reference, when a copy cannot be deleted", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const copy = h.messages.find((m: any) => m.id === account(h).baseEvidenceMessageId);
    copy.delete.mockRejectedValue(refused(50013, 403));
    await expect(h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel)).rejects.toThrow();
    expect(account(h).baseEvidenceMessageId).toBe(copy.id);
  });

  it("keeps the reference when the lookup itself fails instead of assuming the copy is gone", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    h.channel.messages.fetch.mockRejectedValueOnce(refused(0, 500));
    await expect(h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel)).rejects.toThrow();
    expect(account(h).baseEvidenceMessageId).toBeTruthy();
    expect(evidence(h)).toHaveLength(1);
  });

  it("does not report completion when the history scan limit is exhausted", async () => {
    const h = await arrangeRecruitment({}, 1);
    await h.prepare();
    for (let index = 0; index < 150; index += 1) h.say(`line ${index}`);
    await expect(h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel)).rejects.toThrow("could not check");
  });

  it("does nothing for a ticket with no recruitment", async () => {
    const h = await arrangeRecruitment();
    await expect(h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel)).resolves.toBe(0);
  });
});

describe("closing a recruitment ticket", () => {
  it("deletes screenshot copies before the transcript, and keeps none in it", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    await h.lifecycle.close(h.request());
    expect(h.ticket.status).toBe("CLOSED");
    expect(evidence(h)).toHaveLength(0);
    expect(uploadedHtml(h.transcripts[0])).not.toMatch(/Dusk evidence|base-1|discordapp/);
    expect(account(h)).toMatchObject({ baseEvidenceChannelId: null, baseEvidenceMessageId: null });
    expect(h.db.tables.recruitment[0].settledAt).toBeTruthy();
  });

  it("keeps the channel and retries, then completes, when a screenshot cannot be deleted", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const copy = h.messages.find((m: any) => m.id === account(h).baseEvidenceMessageId);
    const realDelete = copy.delete;
    copy.delete = vi.fn().mockRejectedValue(refused(50013, 403));
    await expect(h.lifecycle.close(h.request())).rejects.toThrow();
    expect(h.channel.delete).not.toHaveBeenCalled();
    expect(h.ticket.status).toBe("CLOSING");
    expect(account(h).baseEvidenceMessageId).toBe(copy.id);

    copy.delete = realDelete;
    await h.restart();
    expect(h.channel.delete).toHaveBeenCalled();
    expect(h.ticket.status).toBe("CLOSED");
  });

  it("keeps the channel when the history could not be fully checked", async () => {
    const h = await arrangeRecruitment({}, 1);
    await h.prepare();
    for (let index = 0; index < 150; index += 1) h.say(`line ${index}`);
    const lifecycle = h.lifecycleWith();
    await expect(lifecycle.close(h.request())).rejects.toThrow();
    expect(h.channel.delete).not.toHaveBeenCalled();
    expect(h.ticket.status).toBe("CLOSING");
  });

  it("resumes cleanup that was interrupted partway", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A, ACCOUNT_B], h.guild);
    await h.recruitment.submitWeight(applicant, ACCOUNT_B, "100k");
    const second = await h.recruitment.relayEvidence(h.channel, h.attachment, { number: 1, playerTag: ACCOUNT_B, revision: 1 });
    await h.recruitment.recordBase(applicant, h.guild, ACCOUNT_B, { channelId: h.channel.id, messageId: second.id });
    const flaky = h.messages.find((m: any) => m.id === account(h, ACCOUNT_B).baseEvidenceMessageId);
    const realDelete = flaky.delete;
    flaky.delete = vi.fn().mockRejectedValue(refused(50013, 403));
    await expect(h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel)).rejects.toThrow();
    expect(account(h, ACCOUNT_A).baseEvidenceMessageId).toBeNull();
    expect(account(h, ACCOUNT_B).baseEvidenceMessageId).toBe(flaky.id);
    flaky.delete = realDelete;
    await h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel);
    expect(evidence(h)).toHaveLength(0);
    expect(account(h, ACCOUNT_B).baseEvidenceMessageId).toBeNull();
  });
});

const tagsOf = (h: any) => (h.db.tables.recruitmentAccount as any[]).map((row) => row.playerTag).sort();
const link = (tag: string) => ({ playerTag: tag, playerName: tag, verified: true, revoked: false });
const makeTags = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `#${prefix}${String(index).padStart(3, "0")}`);

describe("concurrent account selection", () => {
  it("two disjoint selections cannot leave more than the cap: the later one replaces, under the lock", async () => {
    const h = await arrangeRecruitment();
    const first = makeTags("AAA", 10);
    const second = makeTags("BBB", 10);
    h.setLinks([...first, ...second].map(link));
    const applicant = await h.ctx();
    // The second request has already read an empty state when the first one commits in full.
    const real = h.db.ticketRecruitmentAccount.findMany.getMockImplementation?.() ?? h.db.ticketRecruitmentAccount.findMany;
    h.db.ticketRecruitmentAccount.findMany.mockImplementationOnce(async (args: any) => {
      const stale = await (real as any)(args);
      await h.recruitment.selectAccounts(applicant, first, h.guild);
      return stale;
    });
    await h.recruitment.selectAccounts(applicant, second, h.guild);
    expect(tagsOf(h)).toEqual(second);
    expect(tagsOf(h)).toHaveLength(10);
  });

  it("refuses a stale request that would have to drop a screenshot it never deleted, keeping prior state", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    h.setLinks([ACCOUNT_A, ACCOUNT_B, "#CCC000"].map(link));
    // The stale request planned from an empty-looking read; the first account then gained a screenshot.
    const real = h.db.ticketRecruitmentAccount.findMany;
    const evidenceId = account(h).baseEvidenceMessageId;
    expect(evidenceId).toBeTruthy();
    const snapshot = [];
    real.mockImplementationOnce(async () => snapshot);
    await expect(h.recruitment.selectAccounts(applicant, [ACCOUNT_B], h.guild)).rejects.toThrow("changed while");
    expect(tagsOf(h)).toContain(ACCOUNT_A);
    expect(account(h).baseEvidenceMessageId).toBe(evidenceId);
    expect(evidence(h)).toHaveLength(1);
  });

  it("enforces the cap on the locked state, not only on the request", async () => {
    const h = await arrangeRecruitment();
    const tags = makeTags("AAA", 10);
    h.setLinks([...tags, "#EXTRA00"].map(link));
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, tags, h.guild);
    // A row appears between the plan and the commit (as a concurrent request's create would).
    h.db.ticketRecruitmentAccount.findMany.mockImplementationOnce(async () => []);
    const before = tagsOf(h);
    await h.recruitment.selectAccounts(applicant, tags, h.guild);
    expect(tagsOf(h)).toEqual(before);
    await expect(h.recruitment.selectAccounts(applicant, [...tags, "#EXTRA00"], h.guild)).rejects.toThrow("at most 10");
    expect(tagsOf(h)).toEqual(before);
  });
});

describe("screenshot upload versus closure", () => {
  const withClock = async () => {
    const clock = { ms: Date.now() };
    const h = await arrangeRecruitment({ now: () => new Date(clock.ms) });
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    return { h, applicant, clock };
  };
  const upload = (h: any, token: string) =>
    h.recruitment.relayEvidence(h.channel, h.attachment, {
      number: h.ticket.number, playerTag: ACCOUNT_A, revision: 1, ticketId: h.ticket.id, uploadToken: token,
    });

  it("closing waits for an upload that began first, without spending a retry, and removes its copy", async () => {
    const { h, applicant } = await withClock();
    const token = await h.recruitment.beginUpload(applicant);
    // Closing starts while the screenshot is still downloading.
    let release!: () => void;
    h.fetchImage.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(Buffer.from("png")))));
    const inFlight = upload(h, token);
    await vi.waitFor(() => expect(h.fetchImage).toHaveBeenCalled());
    const lifecycle = h.lifecycleWith();
    await expect(lifecycle.close(h.request())).rejects.toBeInstanceOf(EvidenceUploadPendingError);
    expect(h.ticket.status).toBe("CLOSING");
    expect(h.ticket.attemptCount ?? 0).toBe(0);
    expect(h.channel.delete).not.toHaveBeenCalled();

    // The late post lands after closing began: the sweep has not run, so it still finds the copy.
    release();
    const copy = await inFlight;
    await expect(
      h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id }, token),
    ).rejects.toThrow("not open");
    await h.recruitment.endUpload(h.ticket.id, token);
    await lifecycle.recoverPending(h.client);
    expect(h.ticket.status).toBe("CLOSED");
    expect(evidence(h)).toHaveLength(0);
  });

  it("holds the fence across a restart, then sweeps once its lease passed", async () => {
    const { h, applicant, clock } = await withClock();
    const token = await h.recruitment.beginUpload(applicant);
    // The send was ambiguous: Discord posted the copy, but the response was lost.
    const post = h.channel.send.getMockImplementation()!;
    h.channel.send.mockImplementationOnce(async (payload: any) => {
      await post(payload);
      throw new Error("socket closed");
    });
    await expect(upload(h, token)).rejects.toBeInstanceOf(EvidenceSendAmbiguousError);
    expect(evidence(h)).toHaveLength(1);

    Object.assign(h.ticket, { status: "CLOSING", closeRequestedByUserId: OPENER });
    const lifecycle = h.lifecycleWith();
    await lifecycle.recoverPending(h.client);
    expect(h.ticket.status).toBe("CLOSING");
    expect(evidence(h)).toHaveLength(1);

    clock.ms += UPLOAD_LEASE_MS + 1000;
    await lifecycle.recoverPending(h.client);
    expect(h.ticket.status).toBe("CLOSED");
    expect(evidence(h)).toHaveLength(0);
  });

  it("refuses a second concurrent upload, and one that outlived its lease cannot record", async () => {
    const { h, applicant, clock } = await withClock();
    const token = await h.recruitment.beginUpload(applicant);
    await expect(h.recruitment.beginUpload(applicant)).rejects.toThrow("already uploading");
    const copy = await upload(h, token);
    clock.ms += UPLOAD_LEASE_MS + 1;
    // The lease ran out: a closure may have swept past it, so recording is refused.
    await h.recruitment.cleanupEvidence(h.guild, h.ticket, h.channel);
    await expect(
      h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id }, token),
    ).rejects.toThrow("took too long");
    expect(account(h).baseEvidenceMessageId).toBeNull();
  });

  it("refuses to record once the lease elapsed even though the token is still held", async () => {
    const { h, applicant, clock } = await withClock();
    const token = await h.recruitment.beginUpload(applicant);
    const copy = await upload(h, token);
    // No sweep has cleared the token; only time has passed (a slow send or retried request).
    clock.ms += UPLOAD_LEASE_MS + 1;
    expect(h.db.tables.recruitment[0].uploadToken).toBe(token);
    await expect(
      h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id }, token),
    ).rejects.toThrow("took too long");
    expect(account(h).baseEvidenceMessageId).toBeNull();
    // Just inside the lease it is accepted.
    clock.ms -= 2000;
    await h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id }, token);
    expect(account(h).baseEvidenceMessageId).toBe(copy.id);
  });

  it("a normal upload records, releases the fence and lets a later one start", async () => {
    const { h, applicant } = await withClock();
    const token = await h.recruitment.beginUpload(applicant);
    const copy = await upload(h, token);
    await h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id }, token);
    expect(h.db.tables.recruitment[0].uploadToken).toBeNull();
    await expect(h.recruitment.beginUpload(applicant)).resolves.toBeTruthy();
  });
});

describe("terminal settle is retried", () => {
  it("clears references on a later recovery pass when settling failed as the ticket closed", async () => {
    const h = await arrangeRecruitment();
    await h.prepare();
    const settle = vi.spyOn(h.recruitment, "settle").mockRejectedValueOnce(new Error("db blip"));
    const lifecycle = h.lifecycleWith();
    await lifecycle.close(h.request());
    expect(h.ticket.status).toBe("CLOSED");
    expect(h.db.tables.recruitment[0].settledAt).toBeNull();
    await lifecycle.recoverPending(h.client);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(h.db.tables.recruitment[0].settledAt).toBeTruthy();
    expect(account(h)).toMatchObject({ baseEvidenceChannelId: null, baseEvidenceMessageId: null });
  });
});

describe("applicant preferences", () => {
  const stored = (h: any) => h.db.tables.recruitment[0];

  it("saves and changes preferences field by field while the ticket is open", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await expect(h.recruitment.savePreferences(applicant, { preferredType: "b" })).resolves.toEqual({
      preferredType: "B",
      familyFriendlyRequired: null,
    });
    await h.recruitment.savePreferences(applicant, { familyFriendlyRequired: true });
    expect(stored(h)).toMatchObject({ preferredType: "B", familyFriendlyRequired: true });
    await h.recruitment.savePreferences(applicant, { preferredType: "A" });
    await h.recruitment.savePreferences(applicant, { familyFriendlyRequired: false });
    expect(stored(h)).toMatchObject({ preferredType: "A", familyFriendlyRequired: false });
    expect(stored(h).preferencesUpdatedAt).toBeInstanceOf(Date);
    expect(stored(h).readyAt).toBeNull();
  });

  it("rejects invalid values and empty changes without writing", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await expect(h.recruitment.savePreferences(applicant, { preferredType: "D" })).rejects.toThrow("A, B, C or No preference");
    await expect(h.recruitment.savePreferences(applicant, { familyFriendlyRequired: "yes" as any })).rejects.toThrow("Choose an option");
    await expect(h.recruitment.savePreferences(applicant, {})).rejects.toThrow("Choose an option");
    expect(h.db.tables.recruitment).toHaveLength(0);
  });

  it("revalidates ownership, type opt-in and lifecycle state", async () => {
    const h = await arrangeRecruitment();
    await expect(h.ctx(STRANGER)).rejects.toThrow("Only the applicant");
    const applicant = await h.ctx();
    for (const status of ["SOFT_CLOSED", "CLOSING", "CLOSED"]) {
      h.ticket.status = status;
      await expect(h.recruitment.savePreferences(applicant, { preferredType: "A" })).rejects.toThrow("not open");
      await expect(h.ctx()).rejects.toThrow("not open");
    }
    expect(h.db.tables.recruitment).toHaveLength(0);
    h.ticket.status = "OPEN";
    h.db.tables.type[0].recruitmentEnabled = false;
    await expect(h.ctx()).rejects.toThrow("not enabled");
  });

  it("keeps every verification decision and the ready state when preferences change", async () => {
    const { h, applicant, approve } = await ready();
    await approve();
    const before = JSON.stringify([stored(h).readyAt, h.db.tables.recruitmentAccount]);
    await h.recruitment.savePreferences(applicant, { preferredType: "C", familyFriendlyRequired: true });
    expect(account(h)).toMatchObject({ weightStatus: "APPROVED", weightRevision: 1 });
    expect(JSON.stringify([stored(h).readyAt, h.db.tables.recruitmentAccount])).toBe(before);
  });

  it("shows preferences on the consolidated panel and updates it in place without new messages", async () => {
    const { h, applicant } = await ready();
    await h.recruitment.savePreferences(applicant, { preferredType: "B" });
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(1);
    expect(panels(h)[0].embeds[0].description).toContain("Preferences: Type B — Help when available, but don't sweat it · family-friendly not chosen");

    const sends = h.channel.send.mock.calls.length;
    await h.recruitment.savePreferences(applicant, { preferredType: "A", familyFriendlyRequired: true });
    expect(stored(h).reviewDirtyAt).not.toBeNull();
    await h.recruitment.syncReviewPanelSafely(h.guild, h.ticket.id);
    expect(h.channel.send.mock.calls.length).toBe(sends);
    expect(panels(h)).toHaveLength(1);
    expect(panels(h)[0].edit).toHaveBeenCalled();
    expect(panels(h)[0].embeds[0].description).toContain("Type A — Swap to war base and attack seriously · family-friendly clan required");
    expect(stored(h).reviewDirtyAt).toBeNull();
  });

  it("does not post a panel for preferences saved before the applicant is done", async () => {
    const h = await arrangeRecruitment();
    await h.recruitment.savePreferences(await h.ctx(), { preferredType: "C" });
    await h.recruitment.syncReviewPanel(h.guild, h.ticket.id);
    expect(panels(h)).toHaveLength(0);
    expect(stored(h).reviewDirtyAt).toBeNull();
  });

  it("keeps an explicit no-preference choice distinct from unset and accepts every valid BL choice", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "135k");
    const copy = await h.recruitment.relayEvidence(h.channel, h.attachment, {
      number: h.ticket.number, playerTag: ACCOUNT_A, revision: 1, ticketId: h.ticket.id,
    });
    await h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: copy.id });
    for (const choice of ["A", "B", "C", "NONE"]) {
      await h.recruitment.savePreferences(applicant, { preferredType: choice });
      await expect(h.recruitment.markReady(applicant)).resolves.toMatchObject({ firstTime: true });
      h.db.tables.recruitment[0].readyAt = null;
    }
    h.db.tables.recruitment[0].preferredType = null;
    await expect(h.recruitment.markReady(applicant)).rejects.toThrow("BL preference: choose type A, B or C, or choose No preference");
  });

  it("preserves an already-ready legacy ticket with an unset BL preference", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    h.db.tables.recruitment[0].readyAt = new Date("2026-12-01T00:00:00.000Z");
    h.db.tables.recruitment[0].preferredType = null;
    const before = JSON.stringify(h.db.tables.recruitmentAccount);
    await expect(h.recruitment.markReady(applicant)).resolves.toEqual({ firstTime: false });
    expect(JSON.stringify(h.db.tables.recruitmentAccount)).toBe(before);
  });

  it("requires a recognized BL preference value for first-time readiness", async () => {
    const h = await arrangeRecruitment();
    const applicant = await h.prepare();
    h.db.tables.recruitment[0].preferredType = "BROKEN";
    await expect(h.recruitment.markReady(applicant)).rejects.toThrow(
      "BL preference: choose type A, B or C, or choose No preference",
    );
    h.db.tables.recruitment[0].readyAt = new Date("2026-12-01T00:00:00.000Z");
    await expect(h.recruitment.markReady(applicant)).resolves.toEqual({ firstTime: false });
  });
});

describe("applicant checklist lifecycle", () => {
  it("edits the opening message with progress and approval status without posting a second panel", async () => {
    const h = await arrangeRecruitment();
    const opening = h.messages.find((message: any) => message.id === h.ticket.openingMessageId);
    expect(opening).toBeTruthy();
    opening.edit = vi.fn(async (payload: any) => {
      opening.embeds = payload.embeds.map((embed: any) => embed.toJSON?.() ?? embed);
      opening.components = payload.components;
      return opening;
    });
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "135k");
    await h.recruitment.recordBase(applicant, h.guild, ACCOUNT_A, { channelId: h.channel.id, messageId: "evidence-1" });
    await h.recruitment.savePreferences(applicant, { preferredType: "NONE" });
    await h.recruitment.markReady(applicant);
    await h.decide({
      accountId: h.db.tables.recruitmentAccount[0].id,
      component: "base",
      revision: 1,
      decision: "REJECT",
      reasons: ["base_errors"],
    });
    await h.recruitment.syncApplicantChecklist(h.guild, h.ticket.id);
    const checklist = opening.embeds.find((embed: any) => embed.title === "FWA recruitment checklist");
    expect(checklist.description).toMatch(/^\*\*Next step\*\*\nCorrect Base screenshot for `#PYLQGRJC` with Add Weight\./);
    expect(checklist.description).toContain("☑ Done — application sent to staff");
    expect(checklist.description).toContain("**Your checklist**");
    expect(checklist.description).toContain("☑ Weight submitted (1/1)");
    expect(checklist.description).toContain("☐ Base submitted (0/1)");
    expect(checklist.description).toContain("**Staff review**");
    expect(checklist.description).toContain("☐ Weight approved · Pending review");
    expect(checklist.description).toContain("☐ Base approved · Correction needed");
    expect(checklist.description).toContain("☑ BL preference: No preference");
    expect(checklist.description).not.toMatch(/\bW\/B\b|\bW⌛|\bB⌛/);
    expect(opening.id).toBe(h.ticket.openingMessageId);
    expect(opening.edit.mock.calls[0][0]).not.toHaveProperty("content");
    expect(opening.edit.mock.calls[0][0]).not.toHaveProperty("components");
    expect(h.channel.send.mock.calls.filter(([payload]: any[]) => payload.embeds?.some((embed: any) => embed.footer?.text?.startsWith("Recruitment review")))).toHaveLength(0);
  });

  it("re-renders a stale concurrent checklist edit and never replaces newer opening controls", async () => {
    const h = await arrangeRecruitment();
    let stamp = Date.now();
    h.deps.now = () => new Date(++stamp);
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    const opening = h.messages.find((message: any) => message.id === h.ticket.openingMessageId);
    opening.embeds = [{
      title: "FWA recruitment checklist", description: "old checklist",
    }];
    const originalControls = [{ toJSON: () => ({ type: 1, components: [{ custom_id: "old-controls" }] }) }];
    const newerControls = [{ toJSON: () => ({ type: 1, components: [{ custom_id: "newer-claim-and-close-controls" }] }) }];
    opening.components = originalControls;
    let signalEditStarted!: () => void;
    const editStarted = new Promise<void>((resolve) => { signalEditStarted = resolve; });
    let releaseFirstEdit!: () => void;
    const firstEditGate = new Promise<void>((resolve) => { releaseFirstEdit = resolve; });
    let editCount = 0;
    opening.edit = vi.fn(async (payload: any) => {
      editCount += 1;
      if (editCount === 1) {
        signalEditStarted();
        await firstEditGate;
      }
      opening.embeds = payload.embeds.map((embed: any) => embed.toJSON?.() ?? embed);
      if (payload.components) opening.components = payload.components;
      if (typeof payload.content === "string") opening.content = payload.content;
      return opening;
    });

    const firstSync = h.recruitment.syncApplicantChecklist(h.guild, h.ticket.id);
    await editStarted;
    opening.components = newerControls;
    await h.recruitment.submitWeight(applicant, ACCOUNT_A, "135k");
    await h.recruitment.syncApplicantChecklist(h.guild, h.ticket.id);
    releaseFirstEdit();
    await firstSync;

    const finalChecklist = opening.embeds.find((embed: any) => embed.title === "FWA recruitment checklist");
    expect(finalChecklist.description).toContain("☐ Weight approved · Pending review");
    expect(finalChecklist.description).toContain("☐ Base approved · Not submitted");
    expect(opening.components).toBe(newerControls);
    expect(opening.edit.mock.calls.every(([payload]: any[]) => !("components" in payload) && !("content" in payload))).toBe(true);
    expect(h.db.tables.recruitment[0].checklistDirtyAt).toBeNull();
    expect(editCount).toBeGreaterThanOrEqual(3);
  });

  it("keeps a dirty retry marker after the third render is overwritten by a concurrent stale edit", async () => {
    const h = await arrangeRecruitment();
    let stamp = Date.now();
    h.deps.now = () => new Date(++stamp);
    const applicant = await h.ctx();
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    const opening = h.messages.find((message: any) => message.id === h.ticket.openingMessageId);
    let edits = 0;
    opening.edit = vi.fn(async (payload: any) => {
      edits += 1;
      opening.embeds = payload.embeds.map((embed: any) => embed.toJSON?.() ?? embed);
      await h.recruitment.savePreferences(applicant, { preferredType: edits % 2 ? "NONE" : "A" });
      // Model a concurrent renderer that cleared the same marker after reading this stale render.
      h.db.tables.recruitment[0].checklistDirtyAt = null;
      return opening;
    });

    await h.recruitment.syncApplicantChecklist(h.guild, h.ticket.id);

    expect(edits).toBe(3);
    expect(h.db.tables.recruitment[0].checklistDirtyAt).not.toBeNull();
  });

  it("records only successful opted-in ticket welcomes, idempotently by actual Discord message id", async () => {
    const h = await arrangeRecruitment();
    h.db.tables.type[0].recruitmentEnabled = true;
    const event = {
      ticketId: h.ticket.id, guildId: h.guild.id, channelId: h.channel.id, clanId: 5,
      clanTag: "#2QG2C08UP", abbreviation: "RR", messageId: "welcome-1", actorId: STAFF,
      sentAt: new Date("2026-12-25T10:00:00.000Z"),
    };
    await expect(h.recruitment.recordWelcome(event)).resolves.toBe(true);
    await expect(h.recruitment.recordWelcome(event)).resolves.toBe(false);
    await expect(h.recruitment.recordWelcome({ ...event, messageId: "welcome-2", clanId: 6, clanTag: "#AAAAAAA", abbreviation: "AK" })).resolves.toBe(true);
    expect(h.db.tables.recruitmentWelcome).toHaveLength(2);
    expect(h.db.tables.recruitmentWelcome).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageId: "welcome-1", clanTag: "#2QG2C08UP", abbreviation: "RR", actorDiscordUserId: STAFF, sentAt: event.sentAt }),
      expect.objectContaining({ messageId: "welcome-2", clanTag: "#AAAAAAA", abbreviation: "AK" }),
    ]));
    await expect(h.recruitment.recordWelcome({ ...event, messageId: "cross-channel", channelId: "foreign" })).resolves.toBe(false);
  });

  it("does not change ordinary tickets or record a welcome outside recruitment onboarding", async () => {
    const h = await arrangeRecruitment();
    h.db.tables.type[0].recruitmentEnabled = false;
    const before = h.ticket.updatedAt;
    await expect(h.recruitment.recordWelcome({
      ticketId: h.ticket.id, guildId: h.guild.id, channelId: h.channel.id, clanId: 5,
      clanTag: "#2QG2C08UP", abbreviation: "RR", messageId: "ordinary-welcome", actorId: STAFF,
      sentAt: new Date("2026-12-25T10:00:00.000Z"),
    })).resolves.toBe(false);
    expect(h.db.tables.recruitmentWelcome).toHaveLength(0);
    expect(h.ticket.updatedAt).toBe(before);
  });
});
