import { describe, expect, it } from "vitest";

import { DUSK_MARKET_ITEM } from "../src/services/DuskMarketService";
import {
  DUSK_SHOP_ITEMS,
  duskEntitlementExpiry,
  duskEntitlementPhase,
  planClanSponsorship,
  planNicknameRestore,
} from "../src/services/DuskShopEntitlements";

const activatedAt = new Date("2026-12-01T00:00:00.000Z");
const expiresAt = new Date("2026-12-08T00:00:00.000Z");
const oneWeekMs = 7 * 24 * 60 * 60 * 1000;

describe("Dusk shop catalogue", () => {
  it("keeps the personal and clan-wide +1 as separate items so each holds its own slot", () => {
    expect(DUSK_SHOP_ITEMS.personalPlusOne.key).toBe(DUSK_MARKET_ITEM.key);
    const keys = Object.values(DUSK_SHOP_ITEMS).map((item) => item.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("leaves lifetimes the owner has not decided as undecided", () => {
    expect(DUSK_SHOP_ITEMS.clanPlusOne.lifetime).toBe("undecided");
    expect(DUSK_SHOP_ITEMS.customResponse.lifetime).toBe("undecided");
  });
});

describe("duskEntitlementExpiry", () => {
  it("counts the supplied duration from verified delivery", () => {
    expect(duskEntitlementExpiry(activatedAt, oneWeekMs)).toEqual(expiresAt);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER])(
    "gives no expiry for the duration %s",
    (durationMs) => {
      expect(duskEntitlementExpiry(activatedAt, durationMs)).toBeNull();
    },
  );
});

describe("duskEntitlementPhase", () => {
  const before = new Date(expiresAt.getTime() - 1);

  it("expires a timed entitlement at its expiry instant", () => {
    const entitlement = { state: "ACTIVE" as const, expiresAt };
    expect(duskEntitlementPhase(entitlement, "timed", before)).toBe("active");
    expect(duskEntitlementPhase(entitlement, "timed", expiresAt)).toBe("expired");
  });

  it("never expires a win-consumed entitlement by time", () => {
    const entitlement = { state: "ACTIVE" as const, expiresAt: null };
    expect(duskEntitlementPhase(entitlement, "until_win", new Date("2030-01-01T00:00:00.000Z"))).toBe("active");
  });

  it.each([
    ["timed", null],
    ["timed", new Date("invalid")],
    ["until_win", expiresAt],
    ["undecided", null],
  ] as const)("reports unknown for a %s entitlement with expiry %s", (lifetime, expiry) => {
    expect(duskEntitlementPhase({ state: "ACTIVE", expiresAt: expiry }, lifetime, before)).toBe("unknown");
  });

  it("keeps an undelivered entitlement pending, whatever the clock says", () => {
    expect(duskEntitlementPhase({ state: "PENDING", expiresAt }, "timed", expiresAt)).toBe("pending");
  });

  it.each(["FAILED", "CONSUMED", "REVOKED"] as const)("reports %s as ended", (state) => {
    expect(duskEntitlementPhase({ state, expiresAt: null }, "until_win", before)).toBe("ended");
  });
});

describe("planNicknameRestore", () => {
  it("restores the earlier nickname while Dusk's nickname is still shown", () => {
    expect(
      planNicknameRestore({ appliedNickname: "Ash", previousNickname: "Ash | RD", currentNickname: "Ash" }),
    ).toEqual({ action: "restore", nickname: "Ash | RD" });
  });

  it("clears the nickname when the member had none before", () => {
    expect(
      planNicknameRestore({ appliedNickname: "Ash", previousNickname: null, currentNickname: "Ash" }),
    ).toEqual({ action: "restore", nickname: null });
  });

  it.each(["Someone else", null])("leaves a nickname changed since delivery to %s", (currentNickname) => {
    expect(
      planNicknameRestore({ appliedNickname: "Ash", previousNickname: "Ash | RD", currentNickname }),
    ).toEqual({ action: "leave" });
  });

  it("has nothing to do when the earlier nickname is already back", () => {
    expect(
      planNicknameRestore({ appliedNickname: "Ash", previousNickname: "Ash | RD", currentNickname: "Ash | RD" }),
    ).toEqual({ action: "leave" });
  });
});

describe("planClanSponsorship", () => {
  it("grants one entry per eligible Discord member across linked accounts", () => {
    const plan = planClanSponsorship({
      accounts: [
        { playerTag: "#A1", discordUserId: "u1" },
        { playerTag: "#A2", discordUserId: "u1" },
        { playerTag: "#B1", discordUserId: "u2" },
      ],
      eligibility: new Map([
        ["u1", "eligible"],
        ["u2", "eligible"],
      ]),
      holders: new Set(),
    });
    expect(plan.grant).toEqual(["u1", "u2"]);
  });

  it("separates holders, ineligible members, unknown members and unlinked accounts", () => {
    const plan = planClanSponsorship({
      accounts: [
        { playerTag: "#H", discordUserId: "held" },
        { playerTag: "#I", discordUserId: "no" },
        { playerTag: "#U", discordUserId: "unsure" },
        { playerTag: "#M", discordUserId: "missing" },
        { playerTag: "#Z", discordUserId: null },
      ],
      eligibility: new Map([
        ["held", "eligible"],
        ["no", "ineligible"],
        ["unsure", "unknown"],
      ]),
      holders: new Set(["held"]),
    });
    expect(plan).toEqual({
      grant: [],
      alreadyHeld: ["held"],
      ineligible: ["no"],
      unknown: ["missing", "unsure"],
      unlinkedPlayerTags: ["#Z"],
    });
  });

  it("gives the same plan whatever order the roster arrives in", () => {
    const accounts = [
      { playerTag: "#B", discordUserId: "u2" },
      { playerTag: "#Y", discordUserId: null },
      { playerTag: "#A", discordUserId: "u1" },
      { playerTag: "#X", discordUserId: null },
    ];
    const eligibility = new Map([
      ["u1", "eligible" as const],
      ["u2", "eligible" as const],
    ]);
    const plan = planClanSponsorship({ accounts, eligibility, holders: new Set() });
    expect(planClanSponsorship({ accounts: [...accounts].reverse(), eligibility, holders: new Set() })).toEqual(plan);
    expect(plan.unlinkedPlayerTags).toEqual(["#X", "#Y"]);
  });
});
