import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canUseAnyTarget: vi.fn(),
  links: vi.fn(),
  playerLink: vi.fn(),
  commit: vi.fn(),
  effective: vi.fn(),
  snapshot: vi.fn(),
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
  snapshotAndRequireConfirmation: mocks.snapshot,
}));

import { ADD_WEIGHT_PERMISSION_TARGETS, runAddWeightFlow } from "../src/commands/AccountsAddWeight";
import { getCoCQueueContext } from "../src/services/CoCQueueContext";
import { WeightConflictUnconfirmedError, describeWeightConflict } from "../src/services/WeightClaimReview";

const TAG = "#PYLQGRJC";
const VERSION = { scopeKey: "guild:g", deferment: null, currentWeight: null };
const conflict = describeWeightConflict({ claimedWeight: 135000, effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" });

/** Purpose: drive the select → modal → (confirm →) commit flow with fake interactions. */
function arrange(over: { weight?: string; guild?: string; buttonGuild?: string; confirm?: "click" | "timeout" } = {}) {
  const clicked = { user: { id: "rep" }, guildId: "g", customId: "", deferUpdate: vi.fn() };
  const prompt = {
    awaitMessageComponent: vi.fn(async ({ filter }: any) => {
      if (over.confirm === "timeout") throw new Error("time");
      clicked.customId = (submitted.editReply.mock.calls[0][0].components[0].toJSON().components[0].custom_id as string);
      expect(filter(clicked)).toBe(true);
      return clicked;
    }),
  };
  const submitted = {
    user: { id: "rep" }, guildId: over.guild ?? "g", channelId: "c", customId: "",
    deferReply: vi.fn(), editReply: vi.fn(async () => prompt),
    fields: { getTextInputValue: vi.fn(() => over.weight ?? "135k") },
  };
  const selected = {
    user: { id: "rep" }, values: [TAG], update: vi.fn(), showModal: vi.fn(),
    awaitModalSubmit: vi.fn(async ({ filter }: any) => {
      submitted.customId = selected.showModal.mock.calls[0][0].toJSON().custom_id as string;
      expect(filter(submitted)).toBe(true);
      return submitted;
    }),
  };
  const reply = { awaitMessageComponent: vi.fn(async () => selected) };
  const button = {
    id: "b1", customId: "accounts:1:addweight", user: { id: "rep" }, guildId: over.buttonGuild ?? "g",
    deferReply: vi.fn(), editReply: vi.fn(async () => reply),
  };
  const onCommitted = vi.fn(async () => undefined);
  const run = () =>
    runAddWeightFlow({
      button: button as any, guildId: "g", targetDiscordUserId: "member", displayedTags: [TAG],
      cocService: {} as any, onCommitted,
    });
  const lastReply = () => (submitted.editReply.mock.calls.at(-1)![0] as any);
  return { run, button, selected, submitted, clicked, onCommitted, lastReply };
}

describe("/accounts Add Weight", () => {
  const reset = () => {
    vi.clearAllMocks();
    mocks.canUseAnyTarget.mockResolvedValue(true);
    mocks.links.mockResolvedValue([{ playerTag: TAG, linkedName: "Alpha" }]);
    mocks.playerLink.mockResolvedValue({ discordUserId: "member" });
    mocks.commit.mockImplementation(async () => {
      const context = getCoCQueueContext();
      return context?.priority === "interactive" && context.source === "accounts-add-weight:guild=g:channel=c:user=rep"
        ? { ok: true, outcome: "created" }
        : { ok: false, error: "profile_lookup_failed" };
    });
    mocks.effective.mockResolvedValue({ effectiveWeight: null, effectiveSource: null });
    mocks.snapshot.mockResolvedValue({ version: VERSION, conflict: null });
  };

  it("uses the dedicated target together with the existing /defer add policy", () => {
    expect(ADD_WEIGHT_PERMISSION_TARGETS).toEqual(["accounts:add-weight", "defer:add"]);
  });

  it("records the weight against the version it read and refreshes the view", async () => {
    reset();
    const t = arrange();
    await t.run();
    expect(mocks.commit).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: "g", playerTag: TAG, weight: 135000, expected: VERSION }),
    );
    expect(t.lastReply().content).toContain("Recorded 135,000");
    expect(t.onCommitted).toHaveBeenCalled();
  });

  it("runs the guarded CoC profile lookup in the interactive context for direct and confirmed saves", async () => {
    reset();
    const direct = arrange();
    await direct.run();
    expect(direct.lastReply().content).toContain("Recorded");
    expect(mocks.commit).toHaveBeenCalledTimes(1);

    reset();
    mocks.snapshot
      .mockRejectedValueOnce(new WeightConflictUnconfirmedError(conflict, 135000, "abcdef012345"))
      .mockResolvedValueOnce({ version: VERSION, conflict });
    const confirmed = arrange({ confirm: "click" });
    await confirmed.run();
    expect(confirmed.lastReply().content).toContain("Recorded");
    expect(mocks.commit).toHaveBeenCalledTimes(1);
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

  it("refuses a stale Add Weight button from another guild before listing accounts", async () => {
    reset();
    const stale = arrange({ buttonGuild: "other-guild" });
    await stale.run();
    expect(stale.button.editReply).toHaveBeenCalledWith("You are not allowed to add weights.");
    expect(mocks.links).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it("refuses an invalid weight and an account no longer linked to the member", async () => {
    reset();
    await arrange({ weight: "heavy" }).run();
    expect(mocks.commit).not.toHaveBeenCalled();

    reset();
    mocks.playerLink.mockResolvedValue({ discordUserId: "someone-else" });
    const moved = arrange();
    await moved.run();
    expect(moved.submitted.editReply.mock.calls[0][0]).toContain("no longer linked");
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it("does not claim success when the write fails or an entry changed", async () => {
    reset();
    mocks.commit.mockResolvedValue({ ok: false, error: "write_failed" });
    const failed = arrange();
    await failed.run();
    expect(failed.lastReply().content).not.toContain("Recorded");
    expect(failed.onCommitted).not.toHaveBeenCalled();

    reset();
    mocks.commit.mockResolvedValue({ ok: false, error: "entry_changed" });
    const changed = arrange();
    await changed.run();
    expect(changed.lastReply().content).toContain("newer weight entry");
    expect(changed.onCommitted).not.toHaveBeenCalled();
  });

  describe("conflicts", () => {
    const conflicting = () => {
      reset();
      mocks.snapshot
        .mockRejectedValueOnce(new WeightConflictUnconfirmedError(conflict, 135000, "abcdef012345"))
        .mockResolvedValueOnce({ version: VERSION, conflict });
      mocks.effective.mockResolvedValue({ effectiveWeight: 150000, effectiveSource: "FwaClanMemberCurrent" });
    };

    it("writes nothing until the existing entry is confirmed, then records against what was confirmed", async () => {
      conflicting();
      const t = arrange();
      const committedBefore = () => mocks.commit.mock.calls.length;
      t.submitted.editReply.mockImplementationOnce(async () => {
        expect(committedBefore()).toBe(0);
        return { awaitMessageComponent: async ({ filter }: any) => {
          t.clicked.customId = (t.submitted.editReply.mock.calls[0][0].components[0].toJSON().components[0].custom_id);
          expect(filter(t.clicked)).toBe(true);
          return t.clicked;
        } };
      });
      await t.run();
      const prompt = t.submitted.editReply.mock.calls[0][0] as any;
      expect(prompt.content).toContain("FwaClanMemberCurrent reports 150,000");
      expect(prompt.components[0].toJSON().components[0].label).toBe("Record anyway");
      expect(mocks.snapshot).toHaveBeenLastCalledWith(expect.objectContaining({ acknowledgedToken: "abcdef012345" }));
      expect(mocks.commit).toHaveBeenCalledWith(expect.objectContaining({ weight: 135000, expected: VERSION }));
      expect(t.lastReply().content).toContain("would not change the effective weight");
    });

    it("saves nothing if the confirmation times out", async () => {
      conflicting();
      const t = arrange({ confirm: "timeout" });
      await t.run();
      expect(mocks.commit).not.toHaveBeenCalled();
      expect(t.lastReply().content).toContain("Nothing was saved");
    });

    it("saves nothing if the entry changed again while confirming", async () => {
      conflicting();
      mocks.snapshot.mockReset();
      mocks.snapshot.mockRejectedValue(new WeightConflictUnconfirmedError(conflict, 135000));
      const t = arrange({ confirm: "click" });
      await t.run();
      expect(mocks.commit).not.toHaveBeenCalled();
      expect(t.lastReply().content).toContain("changed while you were confirming");
    });

    it("re-authorizes the confirming member", async () => {
      conflicting();
      const t = arrange({ confirm: "click" });
      // Allowed at the button, select and form; revoked by the confirmation.
      mocks.canUseAnyTarget
        .mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
        .mockResolvedValue(false);
      await t.run();
      expect(mocks.commit).not.toHaveBeenCalled();
      expect(t.lastReply().content).toBe("You are not allowed to add weights.");
    });
  });

  it("is limited to accounts shown for the viewed member", async () => {
    reset();
    mocks.links.mockResolvedValue([]);
    const t = arrange();
    await t.run();
    expect(t.button.editReply).toHaveBeenCalledWith("No linked accounts are shown to add a weight to.");
  });
});
