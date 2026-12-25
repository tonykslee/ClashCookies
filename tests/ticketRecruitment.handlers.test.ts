import { Collection } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleRecruitmentButton,
  handleRecruitmentModal,
  handleRecruitmentSelect,
  isTicketRecruitmentCustomId,
} from "../src/commands/TicketRecruitment";
import { ticketRecruitmentService as service } from "../src/services/tickets/TicketRecruitmentService";
import { TicketConfigError } from "../src/services/tickets/ticketValidation";
import { WeightConflictUnconfirmedError } from "../src/services/WeightClaimReview";
import { createPlayerLink } from "../src/services/PlayerLinkService";
import { ACCOUNT_A, arrangeRecruitment } from "./helpers/recruitmentHarness";
import { OPENER, STAFF } from "./helpers/ticketHarness";

vi.mock("../src/services/PlayerLinkService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/PlayerLinkService")>();
  return { ...actual, createPlayerLink: vi.fn() };
});

afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
  vi.spyOn(service, "syncApplicantChecklistSafely").mockResolvedValue();
});

const ctx = { ticket: { id: "t1", number: 3, guildId: "g", openerUserId: "u" }, type: {} } as any;
const base = (extra: Record<string, unknown> = {}) => ({
  inGuild: () => true, guild: { id: "g" }, channelId: "c", user: { id: "u" },
  deferred: false, replied: false,
  deferReply: vi.fn(async function (this: any) { this.deferred = true; }),
  deferUpdate: vi.fn(async function (this: any) { this.deferred = true; }),
  editReply: vi.fn(), reply: vi.fn(), ...extra,
}) as any;

describe("routing", () => {
  it("claims only its own prefix", () => {
    expect(isTicketRecruitmentCustomId("ticket:rec:done:1")).toBe(true);
    expect(isTicketRecruitmentCustomId("ticket:claim:1")).toBe(false);
  });
});

describe("applicant submission", () => {
  const modal = (file: unknown, weight = "135k") =>
    base({
      customId: "ticket:rec:subm:t1:#PYLQGRJC",
      channel: { id: "c" },
      fields: {
        getTextInputValue: () => weight,
        getUploadedFiles: () => new Collection(file ? [["1", file]] : []),
      },
    });
  const file = { url: "https://cdn.discordapp.com/a.png", name: "a.png", contentType: "image/png", size: 10 };

  it("requires a weight, a screenshot or both", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    const interaction = modal(null, "");
    await handleRecruitmentModal(interaction, {} as any);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("Enter a weight");
  });

  it("copies the screenshot, records it through the service and refreshes the panel", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    vi.spyOn(service, "submitWeight").mockResolvedValue({} as any);
    vi.spyOn(service, "nextBaseRevision").mockResolvedValue(2);
    const copy = { id: "m2", delete: vi.fn() };
    vi.spyOn(service, "beginUpload").mockResolvedValue("tok");
    const end = vi.spyOn(service, "endUpload").mockResolvedValue();
    const relay = vi.spyOn(service, "relayEvidence").mockResolvedValue(copy as any);
    const record = vi.spyOn(service, "recordBase").mockResolvedValue({} as any);
    const sync = vi.spyOn(service, "syncReviewPanelSafely").mockResolvedValue();
    const checklist = vi.spyOn(service, "syncApplicantChecklistSafely").mockResolvedValue();
    await handleRecruitmentModal(modal(file), {} as any);
    expect(relay).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ url: file.url }),
      { number: 3, playerTag: "#PYLQGRJC", revision: 2, ticketId: "t1", uploadToken: "tok" },
    );
    expect(record).toHaveBeenCalledWith(ctx, expect.anything(), "#PYLQGRJC", { channelId: "c", messageId: "m2" }, "tok");
    expect(end).toHaveBeenCalledWith("t1", "tok");
    expect(copy.delete).not.toHaveBeenCalled();
    expect(sync).toHaveBeenCalled();
    expect(checklist).toHaveBeenCalledWith(expect.anything(), "t1");
  });

  it("removes the copy again when recording it fails, leaving no image behind", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    vi.spyOn(service, "nextBaseRevision").mockResolvedValue(1);
    const copy = { id: "m2", delete: vi.fn(async () => undefined) };
    vi.spyOn(service, "beginUpload").mockResolvedValue("tok");
    vi.spyOn(service, "endUpload").mockResolvedValue();
    vi.spyOn(service, "relayEvidence").mockResolvedValue(copy as any);
    vi.spyOn(service, "recordBase").mockRejectedValue(new TicketConfigError("no longer linked"));
    const interaction = modal(file, "");
    await handleRecruitmentModal(interaction, {} as any);
    expect(copy.delete).toHaveBeenCalled();
    expect(interaction.editReply.mock.calls.at(-1)[0].content).toContain("no longer linked");
  });

  it("hides internal failure details", async () => {
    vi.spyOn(service, "requireApplicant").mockRejectedValue(new Error("secret internals"));
    const interaction = modal(file);
    await handleRecruitmentModal(interaction, {} as any);
    expect(JSON.stringify(interaction.editReply.mock.calls)).not.toContain("secret");
  });
});

describe("account selection", () => {
  it("refreshes the opening checklist after saving the selected accounts", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    vi.spyOn(service, "selectAccounts").mockResolvedValue({ selected: [{ playerTag: "#PYLQGRJC" }] } as any);
    vi.spyOn(service, "syncReviewPanelSafely").mockResolvedValue();
    const checklist = vi.spyOn(service, "syncApplicantChecklistSafely").mockResolvedValue();
    const interaction = base({
      customId: "ticket:rec:pick:t1",
      values: ["#PYLQGRJC"],
      editReply: vi.fn(),
    });
    await handleRecruitmentSelect(interaction);
    expect(service.selectAccounts).toHaveBeenCalledWith(ctx, ["#PYLQGRJC"], expect.anything());
    expect(checklist).toHaveBeenCalledWith(expect.anything(), "t1");
  });
});

describe("tag-only account linking", () => {
  it("adds an unlinked tag without asking for an API token", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    vi.mocked(createPlayerLink).mockResolvedValue({ outcome: "created", playerTag: "#PYLQGRJC", discordUserId: "u" });
    const interaction = base({
      customId: "ticket:rec:linkm:t1",
      fields: { getTextInputValue: vi.fn(() => "#PYLQGRJC") },
    });
    await handleRecruitmentModal(interaction, { verifyPlayerToken: vi.fn() } as any);
    expect(createPlayerLink).toHaveBeenCalledWith({ playerTag: "#PYLQGRJC", targetDiscordUserId: "u", selfService: true });
    expect(interaction.editReply.mock.calls[0][0].content).toContain("Ownership verification is optional");
    expect(interaction.fields.getTextInputValue).toHaveBeenCalledTimes(1);
  });

  it("directs a conflicting tag to /link verify", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    vi.mocked(createPlayerLink).mockResolvedValue({ outcome: "already_linked_to_other_user", playerTag: "#PYLQGRJC", discordUserId: "u", existingDiscordUserId: "other" });
    const interaction = base({ customId: "ticket:rec:linkm:t1", fields: { getTextInputValue: () => "#PYLQGRJC" } });
    await handleRecruitmentModal(interaction, {} as any);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("Run /link verify");
  });
});

describe("rep approval", () => {
  const button = (id: string) => base({ customId: id, channelId: "c", user: { id: "rep" } });
  const account = { id: "a1", playerTag: "#PYLQGRJC", claimedWeight: 135000, weightRevision: 1 } as any;

  it("asks for explicit acknowledgement of the entry shown before approving a conflicting weight", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    const conflict = {
      effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent", conflicts: true, outcome: "claim_not_higher_ignored",
    } as const;
    const decide = vi.spyOn(service, "decide").mockRejectedValue(new WeightConflictUnconfirmedError(conflict, 135000, "abcdef012345"));
    const interaction = button("ticket:rec:ap:t1:a1:w:1");
    await handleRecruitmentButton(interaction, {} as any);
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ acknowledgedToken: null }));
    const payload = interaction.editReply.mock.calls[0][0];
    expect(payload.content).toContain("FwaClanMemberCurrent reports 150,000");
    // The storage of the weight being confirmed, not of the existing 150,000.
    expect(payload.content).toContain("Expected gold/elixir storage: **27,000** (135,000 ÷ 5)");
    expect(payload.content).not.toContain("30,000");
    const approveAnyway = payload.components[0].toJSON().components[0];
    expect(approveAnyway.label).toBe("Approve anyway");
    expect(approveAnyway.custom_id).toBe("ticket:rec:ap:t1:a1:w:1:ackabcdef012345");
  });

  it("links the screenshot on the conflict confirmation when one is recorded", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    const conflict = { effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent", conflicts: true, outcome: "claim_not_higher_ignored" } as const;
    vi.spyOn(service, "decide").mockRejectedValue(new WeightConflictUnconfirmedError(conflict, 135000, "abcdef012345"));
    vi.spyOn(service, "loadForDecision").mockResolvedValue({ ...account, baseEvidenceChannelId: "ec", baseEvidenceMessageId: "em" });
    const interaction = button("ticket:rec:ap:t1:a1:w:1");
    interaction.guildId = "g";
    await handleRecruitmentButton(interaction, {} as any);
    const row = interaction.editReply.mock.calls[0][0].components[0].toJSON().components;
    expect(row.map((c: any) => c.label)).toEqual(["Approve anyway", "Reject…", "Open base screenshot"]);
    expect(row[2].url).toBe("https://discord.com/channels/g/ec/em");
  });

  it("approves once acknowledged and refreshes the panel", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    const decide = vi.spyOn(service, "decide").mockResolvedValue(account);
    const sync = vi.spyOn(service, "syncReviewPanelSafely").mockResolvedValue();
    await handleRecruitmentButton(button("ticket:rec:ap:t1:a1:w:1:ackabcdef012345"), { id: "coc" } as any);
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 1, decision: "APPROVE", actorId: "rep", acknowledgedToken: "abcdef012345" }),
    );
    expect(sync).toHaveBeenCalled();
  });

  it("reports a stale click without deciding anything", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    vi.spyOn(service, "decide").mockRejectedValue(new TicketConfigError("That submission changed."));
    const interaction = button("ticket:rec:ap:t1:a1:b:1");
    await handleRecruitmentButton(interaction, {} as any);
    expect(interaction.editReply.mock.calls.at(-1)[0].content).toContain("changed");
  });

  it("refuses a malformed control", async () => {
    const interaction = button("ticket:rec:ap:garbage");
    await handleRecruitmentButton(interaction, {} as any);
    expect(JSON.stringify(interaction.reply.mock.calls)).toContain("no longer valid");
  });
});

describe("routed claim-to-approval flow", () => {
  it("keeps a claim pending through Done, denies an opener review, and commits an authorized approval once", async () => {
    const h = await arrangeRecruitment();
    const ticketId = h.ticket.id;
    const applicant = await h.ctx(OPENER);
    await h.recruitment.selectAccounts(applicant, [ACCOUNT_A], h.guild);
    await h.recruitment.savePreferences(applicant, { preferredType: "B" });

    // Exercise the same service behind the Discord handlers with the existing isolated DB and
    // shared weight-writer seam. No screenshot or attachment bytes are created in this scenario.
    vi.spyOn(service, "requireApplicant").mockImplementation((input: any) => h.recruitment.requireApplicant(input));
    vi.spyOn(service, "submitWeight").mockImplementation((ctx: any, tag: string, weight: string) =>
      h.recruitment.submitWeight(ctx, tag, weight));
    vi.spyOn(service, "markReady").mockImplementation((ctx: any) => h.recruitment.markReady(ctx));
    vi.spyOn(service, "requireStaff").mockImplementation((input: any) => h.recruitment.requireStaff(input));
    vi.spyOn(service, "decide").mockImplementation((input: any) => h.recruitment.decide(input));
    vi.spyOn(service, "syncReviewPanel").mockResolvedValue();
    vi.spyOn(service, "syncReviewPanelSafely").mockResolvedValue();

    const claim = base({
      customId: `ticket:rec:subm:${ticketId}:${ACCOUNT_A}`,
      guild: h.guild,
      channelId: h.channel.id,
      user: { id: OPENER },
      fields: {
        getTextInputValue: () => "135k",
        getUploadedFiles: () => new Collection(),
      },
    });
    await handleRecruitmentModal(claim, h.cocService);
    expect(service.submitWeight).toHaveBeenCalledWith(expect.anything(), ACCOUNT_A, "135k");
    const row = h.db.tables.recruitmentAccount[0];
    expect(row).toMatchObject({ claimedWeight: 135000, weightStatus: "PENDING", weightRevision: 1 });
    expect(h.deps.commitWeight).not.toHaveBeenCalled();
    expect(h.weights.committed).toEqual([]);

    // Done validates both checklist items. A pending base decision is sufficient for this weight-only
    // scenario; the screenshot lifecycle is intentionally outside this test.
    row.baseStatus = "PENDING";
    const done = base({
      customId: `ticket:rec:done:${ticketId}`,
      guild: h.guild,
      channelId: h.channel.id,
      user: { id: OPENER },
      message: { id: h.ticket.openingMessageId },
    });
    await handleRecruitmentButton(done, h.cocService);
    expect(h.db.tables.recruitment[0].readyAt).toBeInstanceOf(Date);
    expect(service.syncApplicantChecklistSafely).toHaveBeenCalledWith(h.guild, ticketId);
    expect(h.deps.commitWeight).not.toHaveBeenCalled();

    const reviewId = `ticket:rec:ap:${ticketId}:${row.id}:w:1`;
    const unauthorized = base({ customId: reviewId, guild: h.guild, channelId: h.channel.id, user: { id: OPENER } });
    await handleRecruitmentButton(unauthorized, h.cocService);
    expect(unauthorized.editReply.mock.calls.at(-1)?.[0].content).toContain("Only this ticket's staff");
    expect(h.deps.commitWeight).not.toHaveBeenCalled();
    expect(row.weightStatus).toBe("PENDING");
    expect(h.weights.committed).toEqual([]);

    const approved = base({ customId: reviewId, guild: h.guild, channelId: h.channel.id, user: { id: STAFF } });
    await handleRecruitmentButton(approved, h.cocService);
    expect(approved.editReply.mock.calls.at(-1)?.[0].content).toContain("Approved weight");
    expect(h.deps.commitWeight).toHaveBeenCalledTimes(1);
    expect(h.weights.committed).toEqual([135000]);
    expect(h.weights.effective).toEqual({ effectiveWeight: 135000, effectiveSource: "WeightInputDeferment" });
    expect(row).toMatchObject({ weightStatus: "APPROVED", weightDecidedByUserId: STAFF, claimedWeight: 135000 });

    const duplicate = base({ customId: reviewId, guild: h.guild, channelId: h.channel.id, user: { id: STAFF } });
    await handleRecruitmentButton(duplicate, h.cocService);
    expect(duplicate.editReply.mock.calls.at(-1)?.[0].content).toContain("not waiting for review");
    expect(h.deps.commitWeight).toHaveBeenCalledTimes(1);
    expect(h.weights.committed).toEqual([135000]);
    expect(row).toMatchObject({ weightStatus: "APPROVED", claimedWeight: 135000 });
  });
});

describe("applicant preferences", () => {
  it("opens private pickers pre-filled with the saved preferences, only for the applicant", async () => {
    const require = vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    vi.spyOn(service, "getState").mockResolvedValue({ recruitment: { preferredType: "B", familyFriendlyRequired: true }, accounts: [] } as any);
    const interaction = base({ customId: "ticket:rec:prefs:t1", message: { id: "m1" } });
    await handleRecruitmentButton(interaction, {} as any);
    expect(require).toHaveBeenCalledWith(expect.objectContaining({ ticketId: "t1", userId: "u", messageId: "m1" }));
    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    const reply = interaction.editReply.mock.calls[0][0];
    expect(reply.content).toContain("Type B");
    expect(reply.components).toHaveLength(2);
  });

  it("saves a choice, redraws the pickers and refreshes the review panel in place", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    const save = vi.spyOn(service, "savePreferences").mockResolvedValue({ preferredType: "A", familyFriendlyRequired: null });
    const sync = vi.spyOn(service, "syncReviewPanelSafely").mockResolvedValue();
    const type = base({ customId: "ticket:rec:ptype:t1", values: ["A"] });
    await handleRecruitmentSelect(type);
    expect(save).toHaveBeenCalledWith(ctx, { preferredType: "A" });
    expect(type.editReply.mock.calls[0][0].content).toContain("Type A");
    expect(sync).toHaveBeenCalledWith(expect.anything(), "t1");

    await handleRecruitmentSelect(base({ customId: "ticket:rec:pfam:t1", values: ["required"] }));
    expect(save).toHaveBeenLastCalledWith(ctx, { familyFriendlyRequired: true });
    await handleRecruitmentSelect(base({ customId: "ticket:rec:pfam:t1", values: ["none"] }));
    expect(save).toHaveBeenLastCalledWith(ctx, { familyFriendlyRequired: false });
  });

  it("refuses a closed ticket privately and does not touch the panel", async () => {
    vi.spyOn(service, "requireApplicant").mockRejectedValue(new TicketConfigError("This ticket is not open."));
    const sync = vi.spyOn(service, "syncReviewPanelSafely").mockResolvedValue();
    const select = base({ customId: "ticket:rec:ptype:t1", values: ["A"] });
    await handleRecruitmentSelect(select);
    expect(select.editReply.mock.calls[0][0].content).toBe("This ticket is not open.");
    expect(sync).not.toHaveBeenCalled();
  });
});

describe("individual weight review", () => {
  const select = (value: string) => base({ customId: "ticket:rec:rv:t1", values: [value], guildId: "g", user: { id: "rep" } });
  const account = (over: Record<string, unknown> = {}) =>
    ({ id: "a1", playerTag: "#PYLQGRJC", claimedWeight: 141000, weightRevision: 2, baseRevision: 1, baseEvidenceChannelId: "ec", baseEvidenceMessageId: "em", ...over }) as any;

  it("shows the expected storage, a neutral screenshot note and a screenshot link", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    vi.spyOn(service, "loadForDecision").mockResolvedValue(account());
    const interaction = select("a1:w:2");
    await handleRecruitmentSelect(interaction);
    const payload = interaction.editReply.mock.calls[0][0];
    expect(payload.content).toContain("claimed weight **141,000**");
    expect(payload.content).toContain("Expected gold/elixir storage: **28,200** (141,000 ÷ 5)");
    expect(payload.content).toContain("may not show storage");
    expect(payload.content).toContain("only if it is visible");
    const row = payload.components[0].toJSON().components;
    expect(row.map((c: any) => c.label)).toEqual(["Approve", "Reject…", "Open base screenshot"]);
    expect(row[0].custom_id).toBe("ticket:rec:ap:t1:a1:w:2");
  });

  it("uses the corrected weight and omits the link when there is no screenshot", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    vi.spyOn(service, "loadForDecision").mockResolvedValue(account({ claimedWeight: 185000, baseEvidenceChannelId: null, baseEvidenceMessageId: null }));
    const interaction = select("a1:w:2");
    await handleRecruitmentSelect(interaction);
    const payload = interaction.editReply.mock.calls[0][0];
    expect(payload.content).toContain("**37,000** (185,000 ÷ 5)");
    expect(payload.components[0].toJSON().components).toHaveLength(2);
  });

  it("refuses a stale revision before showing any storage", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    vi.spyOn(service, "loadForDecision").mockResolvedValue(account({ weightRevision: 3 }));
    const interaction = select("a1:w:2");
    await handleRecruitmentSelect(interaction);
    expect(interaction.editReply.mock.calls[0][0].content).toContain("changed");
    expect(interaction.editReply.mock.calls[0][0].content).not.toContain("storage");
  });
});
