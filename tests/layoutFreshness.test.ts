import { describe, expect, it } from "vitest";
import { estimateLayoutFreshness } from "../src/services/LayoutFreshness";

const at = (day: string) => new Date(`${day}T00:00:00Z`);
const layout = (submitted: string | null, confirmed: string | null = null, broken: string | null = null) => ({
  submittedAt: submitted ? at(submitted) : null,
  lastConfirmedAt: confirmed ? at(confirmed) : null,
  brokenAt: broken ? at(broken) : null,
});

describe("layout expiration estimate", () => {
  it("counts 28 days from the later of submission and confirmation", () => {
    expect(estimateLayoutFreshness(layout("2026-12-01", "2026-12-10"), at("2026-12-11"))).toMatchObject({
      state: "fresh",
      estimatedExpiresAt: at("2027-01-07"),
    });
    expect(estimateLayoutFreshness(layout("2026-12-10", "2026-12-01"), at("2026-12-11")).estimatedExpiresAt).toEqual(
      at("2027-01-07"),
    );
  });

  it("ages, warns a week ahead and then says it may have expired", () => {
    const base = layout("2026-12-01");
    expect(estimateLayoutFreshness(base, at("2026-12-15"))).toMatchObject({ state: "aging", expiringSoon: false });
    expect(estimateLayoutFreshness(base, at("2026-12-22"))).toMatchObject({ state: "aging", expiringSoon: true });
    expect(estimateLayoutFreshness(base, at("2026-12-29"))).toMatchObject({ state: "expired", expiringSoon: false });
  });

  it("has no estimate without a timestamp and keeps a not-working mark over any age", () => {
    expect(estimateLayoutFreshness(layout(null), at("2026-12-11"))).toMatchObject({
      state: "unknown",
      estimatedExpiresAt: null,
    });
    expect(estimateLayoutFreshness(layout("2026-12-01", "2026-12-10", "2026-12-05"), at("2026-12-11")).state).toBe("broken");
  });
});
