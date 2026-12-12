import { describe, expect, it, vi } from "vitest";

const owner = vi.hoisted(() => ({ commit: vi.fn(), read: vi.fn() }));
const rows = vi.hoisted(() => ({ build: vi.fn() }));
vi.mock("../src/services/WeightInputDefermentService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/WeightInputDefermentService")>()),
  commitWeightEntryAtomically: owner.commit,
  readWeightEntryVersion: owner.read,
}));
vi.mock("../src/services/AccountRowsService", () => ({ buildAccountsRows: rows.build }));

import {
  WeightConflictUnconfirmedError,
  commitApprovedWeight,
  describeCommitError,
  describeWeightConflict,
  evaluateDecision,
  formatWeightConflict,
  parseClaimedWeight,
  snapshotAndRequireConfirmation,
} from "../src/services/WeightClaimReview";

describe("weight claim parsing", () => {
  it("reuses the deferment parser", () => {
    expect(parseClaimedWeight("135k")).toEqual({ ok: true, weight: 135000 });
    expect(parseClaimedWeight("1,350,000")).toEqual({ ok: true, weight: 1350000 });
    expect(parseClaimedWeight("abc").ok).toBe(false);
    expect(parseClaimedWeight("").ok).toBe(false);
    expect(parseClaimedWeight("-5").ok).toBe(false);
  });
});

describe("decision evaluation", () => {
  const pending = { status: "PENDING", revision: 3 };
  const base = { component: "weight" as const, expectedRevision: 3, decision: "APPROVE" as const };

  it("approves the current pending revision", () => {
    expect(evaluateDecision(pending, base)).toMatchObject({ ok: true, status: "APPROVED" });
  });
  it("refuses stale revisions and settled states", () => {
    expect(evaluateDecision(pending, { ...base, expectedRevision: 2 })).toEqual({ ok: false, error: "stale" });
    expect(evaluateDecision({ status: "APPROVED", revision: 3 }, base)).toEqual({ ok: false, error: "not_pending" });
    expect(evaluateDecision({ status: "REJECTED", revision: 3 }, base)).toEqual({ ok: false, error: "not_pending" });
    expect(evaluateDecision({ status: "NONE", revision: 3 }, base)).toEqual({ ok: false, error: "not_pending" });
  });
  it("treats a weight approval in flight as not pending, since approvals are atomic", () => {
    expect(evaluateDecision({ status: "COMMITTING", revision: 3 }, base)).toEqual({ ok: false, error: "not_pending" });
  });
  it("validates rejection reasons per component", () => {
    const reject = { ...base, decision: "REJECT" as const };
    expect(evaluateDecision(pending, reject)).toEqual({ ok: false, error: "reason_required" });
    expect(evaluateDecision(pending, { ...reject, reasons: ["base_errors"] })).toEqual({ ok: false, error: "invalid_reason" });
    expect(evaluateDecision(pending, { ...reject, reasons: ["incorrect_weight"] })).toMatchObject({ ok: true, status: "REJECTED" });
    expect(evaluateDecision(pending, { ...reject, reasons: ["other"] })).toEqual({ ok: false, error: "note_required" });
    expect(evaluateDecision(pending, { ...reject, component: "base", reasons: ["home_village"] })).toMatchObject({ ok: true });
  });
  it("limits the note length", () => {
    const result = evaluateDecision(pending, { ...base, decision: "REJECT", reasons: ["other"], note: "x".repeat(900) });
    expect(result.ok && result.note?.length).toBe(300);
  });
});

describe("conflict description", () => {
  it("restates existing precedence without adding a rule", () => {
    const higher = describeWeightConflict({ claimedWeight: 150000, effectiveWeight: 135000, effectiveSource: "FwaClanMemberCurrent" });
    expect(higher).toMatchObject({ conflicts: true, outcome: "claim_higher_applies" });
    expect(formatWeightConflict(higher, 150000)).toContain("would take effect");
    const lower = describeWeightConflict({ claimedWeight: 100000, effectiveWeight: 135000, effectiveSource: "FwaPlayerCatalog" });
    expect(lower.outcome).toBe("claim_not_higher_ignored");
    expect(formatWeightConflict(lower, 100000)).toContain("would not change");
  });
  it("reports no conflict for matching, unknown or missing weights", () => {
    expect(describeWeightConflict({ claimedWeight: 1, effectiveWeight: 1, effectiveSource: "FwaClanMemberCurrent" }).conflicts).toBe(false);
    expect(describeWeightConflict({ claimedWeight: 1, effectiveWeight: null, effectiveSource: null }).outcome).toBe("no_existing_weight");
    expect(describeWeightConflict({ claimedWeight: 1, effectiveWeight: 5, effectiveSource: "PlayerCurrent" }).conflicts).toBe(false);
    expect(formatWeightConflict(describeWeightConflict({ claimedWeight: 1, effectiveWeight: 1, effectiveSource: "FwaClanMemberCurrent" }), 1)).toBeNull();
  });
});

describe("conflicts with existing entries", () => {
  it("includes an earlier deferment, which a new entry would replace", () => {
    const conflict = describeWeightConflict({ claimedWeight: 100000, effectiveWeight: 120000, effectiveSource: "WeightInputDeferment" });
    expect(conflict.conflicts).toBe(true);
    expect(formatWeightConflict(conflict, 100000)).toContain("replaces that entry");
  });
});

describe("confirming a conflict before writing", () => {
  const input = { guildId: "g", channelId: "c", playerTag: "#PYLQGRJC", claimedWeight: 135000 };
  const version = { scopeKey: "guild:g", deferment: null, currentWeight: null };

  it("returns the version to commit against when there is nothing to confirm", async () => {
    owner.read.mockResolvedValue(version);
    rows.build.mockResolvedValue([{ tag: "#PYLQGRJC", weight: 135000, weightSource: "FwaClanMemberCurrent" }]);
    await expect(snapshotAndRequireConfirmation(input)).resolves.toEqual({ version, conflict: null });
  });

  it("refuses a conflicting entry until exactly that entry is confirmed", async () => {
    owner.read.mockResolvedValue(version);
    rows.build.mockResolvedValue([{ tag: "#PYLQGRJC", weight: 150000, weightSource: "FwaClanMemberCurrent" }]);
    await expect(snapshotAndRequireConfirmation(input)).rejects.toBeInstanceOf(WeightConflictUnconfirmedError);
    const shown = await snapshotAndRequireConfirmation(input).catch((error) => error as WeightConflictUnconfirmedError);
    await expect(snapshotAndRequireConfirmation({ ...input, acknowledgedToken: "not-the-token" })).rejects.toBeInstanceOf(
      WeightConflictUnconfirmedError,
    );
    await expect(snapshotAndRequireConfirmation({ ...input, acknowledgedToken: shown.token })).resolves.toMatchObject({
      conflict: { conflicts: true, effectiveWeight: 150000 },
    });
  });

  it("does not accept a confirmation after a hidden lower deferment or the fallback weight changed", async () => {
    owner.read.mockResolvedValue({ ...version, deferment: { deferredWeight: 120000, status: "open" } });
    rows.build.mockResolvedValue([{ tag: "#PYLQGRJC", weight: 150000, weightSource: "FwaClanMemberCurrent" }]);
    const shown = (await snapshotAndRequireConfirmation(input).catch((error) => error)) as WeightConflictUnconfirmedError;
    // Same winning number, but the deferment that sits beneath it was edited meanwhile.
    owner.read.mockResolvedValue({ ...version, deferment: { deferredWeight: 125000, status: "open" } });
    await expect(snapshotAndRequireConfirmation({ ...input, acknowledgedToken: shown.token })).rejects.toBeInstanceOf(
      WeightConflictUnconfirmedError,
    );
    owner.read.mockResolvedValue({ ...version, deferment: { deferredWeight: 120000, status: "open" }, currentWeight: 99 });
    await expect(snapshotAndRequireConfirmation({ ...input, acknowledgedToken: shown.token })).rejects.toBeInstanceOf(
      WeightConflictUnconfirmedError,
    );
    owner.read.mockResolvedValue({ ...version, deferment: { deferredWeight: 120000, status: "open" } });
    await expect(snapshotAndRequireConfirmation({ ...input, acknowledgedToken: shown.token })).resolves.toBeTruthy();
  });

  it("requires confirmation of a differing open deferment even when the claim matches the winning FWA weight", async () => {
    owner.read.mockResolvedValue({ ...version, deferment: { deferredWeight: 120000, status: "open" } });
    rows.build.mockResolvedValue([{ tag: "#PYLQGRJC", weight: 135000, weightSource: "FwaClanMemberCurrent" }]);
    const shown = (await snapshotAndRequireConfirmation(input).catch((error) => error)) as WeightConflictUnconfirmedError;
    expect(shown).toBeInstanceOf(WeightConflictUnconfirmedError);
    expect(shown.conflict).toMatchObject({ effectiveSource: "WeightInputDeferment", effectiveWeight: 120000 });
    await expect(snapshotAndRequireConfirmation({ ...input, acknowledgedToken: shown.token })).resolves.toMatchObject({
      conflict: { conflicts: true },
    });
    // An equal deferment, or one that is no longer open, needs no confirmation.
    owner.read.mockResolvedValue({ ...version, deferment: { deferredWeight: 135000, status: "open" } });
    await expect(snapshotAndRequireConfirmation(input)).resolves.toMatchObject({ conflict: null });
    owner.read.mockResolvedValue({ ...version, deferment: { deferredWeight: 120000, status: "resolved" } });
    await expect(snapshotAndRequireConfirmation(input)).resolves.toMatchObject({ conflict: null });
  });

  it("reads the version before the effective weight, so a confirmation covers what is committed", async () => {
    const order: string[] = [];
    owner.read.mockImplementation(async () => (order.push("version"), version));
    rows.build.mockImplementation(async () => (order.push("effective"), []));
    await snapshotAndRequireConfirmation(input);
    expect(order).toEqual(["version", "effective"]);
  });
});

describe("committing an approved weight", () => {
  const input = {
    guildId: "g", channelId: "c", playerTag: "#PYLQGRJC", weight: 135000, cocService: {} as any,
    expected: { scopeKey: "guild:g", deferment: null, currentWeight: null },
  };
  it.each([
    ["committed", { outcome: "committed", result: { outcome: "created" } }, { ok: true, outcome: "created" }],
    ["committed", { outcome: "committed", result: { outcome: "updated" } }, { ok: true, outcome: "updated" }],
    ["not found", { outcome: "player_profile_not_found" }, { ok: false, error: "profile_not_found" }],
    ["lookup failed", { outcome: "player_profile_lookup_failed" }, { ok: false, error: "profile_lookup_failed" }],
    ["write failed", { outcome: "write_failed" }, { ok: false, error: "write_failed" }],
    ["entry changed", { outcome: "entry_changed" }, { ok: false, error: "entry_changed" }],
    ["declined", { outcome: "declined", reason: "stale" }, { ok: false, error: "declined", reason: "stale" }],
  ])("maps %s", async (_name, outcome, expected) => {
    owner.commit.mockResolvedValueOnce({ playerTag: "#PYLQGRJC", ...outcome });
    await expect(commitApprovedWeight(input)).resolves.toEqual(expected);
    expect(owner.commit).toHaveBeenLastCalledWith(
      expect.objectContaining({ deferredWeight: 135000, playerTag: "#PYLQGRJC", expected: input.expected }),
    );
  });

  it("never describes a failure as saved", () => {
    for (const error of ["profile_not_found", "profile_lookup_failed", "write_failed", "entry_changed", "declined"] as const) {
      expect(describeCommitError(error)).toMatch(/nothing|could not|no longer valid/i);
    }
  });
});

describe("expected storage", () => {
  it("is the submitted weight divided by five, formatted with separators", async () => {
    const { expectedStorageForWeight, formatExpectedStorage } = await import("../src/services/WeightClaimReview");
    expect(expectedStorageForWeight(141000)).toBe(28200);
    expect(expectedStorageForWeight(185000)).toBe(37000);
    expect(formatExpectedStorage(141000)).toBe("Expected gold/elixir storage: **28,200** (141,000 ÷ 5)");
    expect(formatExpectedStorage(185000)).toBe("Expected gold/elixir storage: **37,000** (185,000 ÷ 5)");
    expect(formatExpectedStorage(1234567)).toContain("**246,913.4**");
  });

  it("never rounds silently and never treats a missing weight as zero", async () => {
    const { expectedStorageForWeight, formatExpectedStorage } = await import("../src/services/WeightClaimReview");
    expect(expectedStorageForWeight(141001)).toBeCloseTo(28200.2);
    expect(formatExpectedStorage(141001)).toContain("**28,200.2**");
    for (const missing of [null, undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(expectedStorageForWeight(missing as any)).toBeNull();
      expect(formatExpectedStorage(missing as any)).toBe("Expected gold/elixir storage: unknown (no valid weight submitted)");
    }
  });

  it("uses the normalized submission, so 141k and 141,000 agree", async () => {
    const { parseClaimedWeight, formatExpectedStorage } = await import("../src/services/WeightClaimReview");
    for (const input of ["141k", "141,000", "141000"]) {
      const parsed = parseClaimedWeight(input);
      expect(parsed.ok && formatExpectedStorage(parsed.weight)).toContain("**28,200**");
    }
  });
});
