import { describe, expect, it, vi } from "vitest";

const defer = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock("../src/services/WeightInputDefermentService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/WeightInputDefermentService")>()),
  addWeightInputDefermentWithPlayerProfile: defer.add,
}));

import {
  commitApprovedWeight,
  describeWeightConflict,
  evaluateDecision,
  formatWeightConflict,
  parseClaimedWeight,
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
  it("allows only an approval to retry an interrupted one", () => {
    const committing = { status: "COMMITTING", revision: 3 };
    expect(evaluateDecision(committing, base)).toMatchObject({ ok: true });
    expect(evaluateDecision(committing, { ...base, decision: "REJECT", reasons: ["incorrect_weight"] })).toEqual({
      ok: false, error: "not_pending",
    });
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

describe("committing an approved weight", () => {
  const input = { guildId: "g", channelId: "c", playerTag: "#PYLQGRJC", weight: 135000, cocService: {} as any };
  it.each([
    ["created", { ok: true, outcome: "created" }],
    ["updated", { ok: true, outcome: "updated" }],
    ["player_profile_not_found", { ok: false, error: "profile_not_found" }],
    ["player_profile_lookup_failed", { ok: false, error: "profile_lookup_failed" }],
    ["deferment_write_failed", { ok: false, error: "write_failed" }],
    ["player_current_upsert_failed", { ok: false, error: "write_failed" }],
  ])("maps %s", async (outcome, expected) => {
    defer.add.mockResolvedValueOnce({ outcome });
    await expect(commitApprovedWeight(input)).resolves.toEqual(expected);
    expect(defer.add).toHaveBeenLastCalledWith(expect.objectContaining({ deferredWeight: 135000, playerTag: "#PYLQGRJC" }));
  });
});
