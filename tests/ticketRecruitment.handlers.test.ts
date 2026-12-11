import { Collection } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  handleRecruitmentButton,
  handleRecruitmentModal,
  isTicketRecruitmentCustomId,
} from "../src/commands/TicketRecruitment";
import { ticketRecruitmentService as service } from "../src/services/tickets/TicketRecruitmentService";
import { TicketConfigError } from "../src/services/tickets/ticketValidation";

afterEach(() => vi.restoreAllMocks());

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

  it("copies the screenshot, records it, deletes the replaced copy and refreshes the panel", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    vi.spyOn(service, "submitWeight").mockResolvedValue({} as any);
    vi.spyOn(service, "nextBaseRevision").mockResolvedValue(2);
    const copy = { id: "m2", delete: vi.fn() };
    const relay = vi.spyOn(service, "relayEvidence").mockResolvedValue(copy as any);
    const previous = { channelId: "c", messageId: "m1" };
    vi.spyOn(service, "submitBase").mockResolvedValue({ account: {} as any, previous });
    const del = vi.spyOn(service, "deleteEvidenceCopy").mockResolvedValue();
    const sync = vi.spyOn(service, "syncReviewPanelSafely").mockResolvedValue();
    await handleRecruitmentModal(modal(file), {} as any);
    expect(relay).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ url: file.url }), { number: 3, playerTag: "#PYLQGRJC", revision: 2 });
    expect(del).toHaveBeenCalledWith(expect.anything(), previous);
    expect(sync).toHaveBeenCalled();
  });

  it("removes the copy again when recording it fails, leaving no image behind", async () => {
    vi.spyOn(service, "requireApplicant").mockResolvedValue(ctx);
    vi.spyOn(service, "nextBaseRevision").mockResolvedValue(1);
    const copy = { id: "m2", delete: vi.fn(async () => undefined) };
    vi.spyOn(service, "relayEvidence").mockResolvedValue(copy as any);
    vi.spyOn(service, "submitBase").mockRejectedValue(new TicketConfigError("no longer linked"));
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

describe("rep approval", () => {
  const button = (id: string) => base({ customId: id, channelId: "c", user: { id: "rep" } });
  const account = { id: "a1", playerTag: "#PYLQGRJC", claimedWeight: 135000, weightRevision: 1 } as any;

  it("asks for explicit acknowledgement before approving a weight that conflicts", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    vi.spyOn(service, "loadForDecision").mockResolvedValue(account);
    vi.spyOn(service, "conflictFor").mockResolvedValue({
      effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent", conflicts: true, outcome: "claim_not_higher_ignored",
    });
    const decide = vi.spyOn(service, "decide");
    const interaction = button("ticket:rec:ap:t1:a1:w:1");
    await handleRecruitmentButton(interaction, {} as any);
    expect(decide).not.toHaveBeenCalled();
    const payload = interaction.editReply.mock.calls[0][0];
    expect(payload.content).toContain("FwaClanMemberCurrent reports 150,000");
    expect(payload.components[0].toJSON().components[0].label).toBe("Approve anyway");
  });

  it("approves once acknowledged and refreshes the panel", async () => {
    vi.spyOn(service, "requireStaff").mockResolvedValue(ctx);
    const decide = vi.spyOn(service, "decide").mockResolvedValue(account);
    const sync = vi.spyOn(service, "syncReviewPanelSafely").mockResolvedValue();
    await handleRecruitmentButton(button("ticket:rec:ap:t1:a1:w:1:ack"), { id: "coc" } as any);
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ revision: 1, decision: "APPROVE", actorId: "rep" }));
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
