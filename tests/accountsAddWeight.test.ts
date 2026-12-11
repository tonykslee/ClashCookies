import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canUseAnyTarget: vi.fn(),
  links: vi.fn(),
  playerLink: vi.fn(),
  commit: vi.fn(),
  effective: vi.fn(),
}));

vi.mock("../src/services/CommandPermissionService", () => ({
  CommandPermissionService: class {
    canUseAnyTarget = mocks.canUseAnyTarget;
  },
}));
vi.mock("../src/services/PlayerLinkService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/PlayerLinkService")>()),
  listPlayerLinksForDiscordUser: mocks.links,
}));
vi.mock("../src/prisma", () => ({ prisma: { playerLink: { findUnique: mocks.playerLink } } }));
vi.mock("../src/services/WeightClaimReview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/WeightClaimReview")>()),
  commitApprovedWeight: mocks.commit,
  loadEffectiveWeight: mocks.effective,
}));

import { ADD_WEIGHT_PERMISSION_TARGETS, runAddWeightFlow } from "../src/commands/AccountsAddWeight";

const TAG = "#PYLQGRJC";

/** Purpose: drive the select → modal → commit flow with fake interactions. */
function arrange(over: { weight?: string; guild?: string } = {}) {
  const submitted = {
    user: { id: "rep" }, guildId: over.guild ?? "g", channelId: "c", customId: "",
    deferReply: vi.fn(), editReply: vi.fn(),
    fields: { getTextInputValue: vi.fn(() => over.weight ?? "135k") },
  };
  const selected = {
    user: { id: "rep" }, values: [TAG], update: vi.fn(), showModal: vi.fn(),
    awaitModalSubmit: vi.fn(async ({ filter }: any) => {
      submitted.customId = (selected.showModal.mock.calls[0][0].toJSON().custom_id as string);
      expect(filter(submitted)).toBe(true);
      return submitted;
    }),
  };
  const reply = { awaitMessageComponent: vi.fn(async () => selected) };
  const button = {
    id: "b1", customId: "accounts:1:addweight", user: { id: "rep" }, guildId: "g",
    deferReply: vi.fn(), editReply: vi.fn(async () => reply),
  };
  const onCommitted = vi.fn(async () => undefined);
  const run = () =>
    runAddWeightFlow({
      button: button as any, guildId: "g", targetDiscordUserId: "member", displayedTags: [TAG],
      cocService: {} as any, onCommitted,
    });
  return { run, button, selected, submitted, onCommitted };
}

describe("/accounts Add Weight", () => {
  const reset = () => {
    vi.clearAllMocks();
    mocks.canUseAnyTarget.mockResolvedValue(true);
    mocks.links.mockResolvedValue([{ playerTag: TAG, linkedName: "Alpha" }]);
    mocks.playerLink.mockResolvedValue({ discordUserId: "member" });
    mocks.commit.mockResolvedValue({ ok: true, outcome: "created" });
    mocks.effective.mockResolvedValue({ effectiveWeight: null, effectiveSource: null });
  };

  it("uses the dedicated target together with the existing /defer add policy", () => {
    expect(ADD_WEIGHT_PERMISSION_TARGETS).toEqual(["accounts:add-weight", "defer:add"]);
  });

  it("records the weight through the shared commit and refreshes the view", async () => {
    reset();
    const t = arrange();
    await t.run();
    expect(mocks.commit).toHaveBeenCalledWith(expect.objectContaining({ guildId: "g", playerTag: TAG, weight: 135000 }));
    expect(t.submitted.editReply.mock.calls[0][0]).toContain("Recorded 135,000");
    expect(t.onCommitted).toHaveBeenCalled();
  });

  it("refuses an unauthorized member at the button, and again at the form", async () => {
    reset();
    mocks.canUseAnyTarget.mockResolvedValue(false);
    const denied = arrange();
    await denied.run();
    expect(denied.button.editReply).toHaveBeenCalledWith("You are not allowed to add weights.");
    expect(mocks.commit).not.toHaveBeenCalled();

    reset();
    const revoked = arrange();
    mocks.canUseAnyTarget.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    await revoked.run();
    expect(revoked.submitted.editReply).toHaveBeenCalledWith("You are not allowed to add weights.");
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it("refuses an invalid weight and an account no longer linked to the member", async () => {
    reset();
    const invalid = arrange({ weight: "heavy" });
    await invalid.run();
    expect(mocks.commit).not.toHaveBeenCalled();

    reset();
    mocks.playerLink.mockResolvedValue({ discordUserId: "someone-else" });
    const moved = arrange();
    await moved.run();
    expect(moved.submitted.editReply.mock.calls[0][0]).toContain("no longer linked");
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it("does not claim success when the write fails", async () => {
    reset();
    mocks.commit.mockResolvedValue({ ok: false, error: "write_failed" });
    const t = arrange();
    await t.run();
    expect(t.submitted.editReply.mock.calls[0][0]).not.toContain("Recorded");
    expect(t.onCommitted).not.toHaveBeenCalled();
  });

  it("states an authoritative conflict and the resulting effective weight explicitly", async () => {
    reset();
    mocks.effective
      .mockResolvedValueOnce({ effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" })
      .mockResolvedValueOnce({ effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" });
    const t = arrange();
    await t.run();
    const text = t.submitted.editReply.mock.calls[0][0] as string;
    expect(text).toContain("FwaClanMemberCurrent reports 150,000");
    expect(text).toContain("would not change the effective weight");
    expect(text).toContain("Effective weight is now 150,000");
  });

  it("is limited to accounts shown for the viewed member", async () => {
    reset();
    mocks.links.mockResolvedValue([]);
    const t = arrange();
    await t.run();
    expect(t.button.editReply).toHaveBeenCalledWith("No linked accounts are shown to add a weight to.");
  });
});
