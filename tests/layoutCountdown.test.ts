import { describe, expect, it, vi } from "vitest";
import { deriveLayoutCountdown } from "../src/services/LayoutCountdown";
import { buildLayoutOpenUrl } from "../src/services/LayoutOpenLink";
import { LayoutService } from "../src/services/LayoutService";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const LINK = "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3Aabc";
const ON = { DUSK_LAYOUT_LINK_ORIGIN: "https://duskhq.xyz" };

describe("layout countdown", () => {
  it("expires 28 days after the latest open, confirmation or submission", () => {
    expect(deriveLayoutCountdown({ submittedAt: day(1), lastConfirmedAt: day(3), lastOpenedAt: day(5) })).toEqual({
      anchor: day(5),
      expiresAt: day(33),
      basis: "opened",
    });
    expect(deriveLayoutCountdown({ submittedAt: day(1), lastConfirmedAt: day(7), lastOpenedAt: day(5) })?.basis).toBe("confirmed");
    expect(deriveLayoutCountdown({ submittedAt: day(2), lastConfirmedAt: null, lastOpenedAt: null })?.expiresAt).toEqual(day(30));
  });

  it("stays unknown with no dates", () => {
    expect(deriveLayoutCountdown({ submittedAt: null, lastConfirmedAt: null, lastOpenedAt: null })).toBeNull();
  });
});

describe("tracked link URL", () => {
  it("carries the record id and the Clash layout id", () => {
    expect(buildLayoutOpenUrl({ id: "layout1", layoutLink: LINK }, ON)).toBe(
      "https://duskhq.xyz/l/layout1?id=TH18%3AWB%3Aabc",
    );
  });

  it("is the official link until the redirect is configured", () => {
    expect(buildLayoutOpenUrl({ id: "layout1", layoutLink: LINK }, {})).toBe(LINK);
    expect(buildLayoutOpenUrl({ id: "layout1", layoutLink: LINK }, { DUSK_LAYOUT_LINK_ORIGIN: "http://x" })).toBe(LINK);
  });
});

describe("recording an open", () => {
  it("writes only lastOpenedAt, once per 10 minutes", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const now = day(10);
    const service = new LayoutService({ db: { layoutRecord: { updateMany } } as never, now: () => now });
    expect(await service.recordOpen("layout1")).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "layout1",
        OR: [{ lastOpenedAt: null }, { lastOpenedAt: { lte: new Date(now.getTime() - 10 * 60_000) } }],
      },
      data: { lastOpenedAt: now },
    });
  });
});
