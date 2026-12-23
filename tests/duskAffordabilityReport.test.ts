import { describe, expect, it } from "vitest";

import {
  buildDuskAffordabilityReport,
  formatDuskAffordabilityReport,
  type DuskAffordabilityInput,
  type DuskAffordabilityPolicy,
} from "../src/services/DuskAffordabilityReport";
import type { HistoricalRepWorkEventRow } from "../src/services/duskHistoricalEarningsSimulation";
import { parseDuskAffordabilityInput } from "../src/scripts/duskAffordabilityReport";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const FROM = new Date("2026-01-05T00:00:00.000Z");
const scope = {
  guildId: "guild-1",
  from: FROM,
  to: new Date(FROM.getTime() + 3 * WEEK_MS),
  snapshotAt: new Date("2026-02-01T00:00:00.000Z"),
};
const weekStart = (week: number) => new Date(FROM.getTime() + week * WEEK_MS);

const A = "111111111111111111";
const B = "222222222222222222";
const C = "333333333333333333";
const D = "444444444444444444";

let sequence = 0;
/** Synthetic recognized FWA rep-work rows; every row gets a distinct dedupe key unless one is given. */
function events(
  discordUserId: string,
  week: number,
  count: number,
  overrides: Partial<HistoricalRepWorkEventRow> = {},
): HistoricalRepWorkEventRow[] {
  return Array.from({ length: count }, () => {
    sequence += 1;
    const eventAt = new Date(weekStart(week).getTime() + sequence * 60_000);
    return {
      id: `event-${sequence}`,
      guildId: "guild-1",
      activityType: "BASES_CHECKED",
      discordUserId,
      clanTag: "#HOME",
      syncMessageId: `sync-${sequence}`,
      sourceMessageId: `message-${sequence}`,
      sourceTrackedMessageId: null,
      warId: "100",
      // Its own war: the earning rules pay one announcement per clan war.
      warStartTime: eventAt,
      opponentTag: null,
      eventAt,
      dedupeKey: `dedupe-${sequence}`,
      metadata: { source: "base_swap", clanKind: "FWA" },
      createdAt: eventAt,
      updatedAt: eventAt,
      ...overrides,
    };
  });
}

const policy: DuskAffordabilityPolicy = { rateDuskits: 2, weeklyCapDuskits: 30, targetDuskits: 60 };

function build(overrides: Partial<DuskAffordabilityInput>) {
  return buildDuskAffordabilityReport({
    scope,
    events: [],
    members: [{ discordUserId: A }],
    policy,
    ...overrides,
  });
}

describe("Duskit affordability report", () => {
  it("counts only what the earning rules pay: no checklist reactions, repeats or unidentified wars", () => {
    const war = new Date("2026-01-06T00:00:00.000Z");
    const report = build({
      members: [{ discordUserId: A }, { discordUserId: B }],
      events: [
        ...events(A, 0, 1, { warStartTime: war }),
        ...events(B, 0, 1, { warStartTime: war }),
        ...events(A, 0, 1, { activityType: "MAIL_CHECKED", metadata: { source: "mail_checklist", viewType: "Mail" } }),
        ...events(A, 0, 1, { activityType: "BASES_CHECKED", metadata: { source: "bases_checklist", viewType: "Bases" } }),
        ...events(B, 0, 1, { warStartTime: null }),
        ...events(B, 0, 1, { activityType: "MAIL_SENT", metadata: { source: "fwa_match_mail_send", mailMessageId: "other" } }),
      ],
    });

    expect(report.members.map((member) => member.weeks[0])).toMatchObject([
      { status: "AVAILABLE", eligibleEvents: 1, cappedDuskits: 2 },
      { status: "AVAILABLE", eligibleEvents: 0, cappedDuskits: 0 },
    ]);
    expect(report.coverage).toMatchObject({ eligibleEvents: 1, notPayableEvents: 5 });
  });

  it("keeps real zero, unresolved and unavailable evidence separate for sparse activity", () => {
    const report = build({
      members: [{ discordUserId: A }, { discordUserId: B }, { discordUserId: C }, { discordUserId: D }],
      events: [
        ...events(A, 0, 3),
        ...events(D, 0, 1, { metadata: { source: "other" } }),
      ],
      unavailableEvidence: [{ weekStart: weekStart(0), discordUserId: C }],
    });

    const week0 = report.weekly[0];
    expect(week0).toMatchObject({ members: 4, available: 2, partial: 1, unavailable: 1, zeroEarningMembers: 1, earningMembers: 1 });
    const byId = new Map(report.members.map((member) => [member.discordUserId, member.weeks[0]]));
    expect(byId.get(A)).toMatchObject({ status: "AVAILABLE", cappedDuskits: 6 });
    expect(byId.get(B)).toMatchObject({ status: "AVAILABLE", eligibleEvents: 0, cappedDuskits: 0 });
    expect(byId.get(C)).toMatchObject({ status: "UNAVAILABLE", uncappedDuskits: null, cappedDuskits: null });
    expect(byId.get(D)).toMatchObject({ status: "PARTIAL", cappedDuskits: 0, unresolvedEvents: 1 });
    // The median covers only AVAILABLE members (A=6, B=0), never the unavailable member as zero.
    expect(week0.availableMedianCappedDuskits).toBe(3);
    expect(report.coverage).toMatchObject({ unavailableMemberWeeks: 1, partialMemberWeeks: 1 });
  });

  it("counts duplicate evidence once and reports it", () => {
    const [first] = events(A, 0, 1);
    const report = build({
      events: [first, { ...first, id: "event-copy" }, ...events(A, 0, 1)],
    });
    expect(report.coverage).toMatchObject({ sourceRows: 3, eligibleEvents: 2, duplicateEvents: 1 });
    expect(report.members[0].weeks[0]).toMatchObject({ eligibleEvents: 2, cappedDuskits: 4 });
  });

  it("counts a multi-account Discord member once with one shared cap", () => {
    const report = build({
      members: [{ discordUserId: A, accountTags: ["#AAA", "#BBB"] }, { discordUserId: B, accountTags: ["#CCC"] }],
      events: [
        ...events(A, 0, 10, { clanTag: "#HOME" }),
        ...events(A, 0, 10, { clanTag: "#SECOND" }),
        ...events(B, 0, 10),
      ],
    });
    expect(report.cohort).toEqual({ discordMembers: 2, linkedAccounts: 3, membersWithMultipleAccounts: 1 });
    const a = report.members.find((member) => member.discordUserId === A)!;
    expect(a.accountCount).toBe(2);
    expect(a.weeks[0]).toMatchObject({ eligibleEvents: 20, uncappedDuskits: 40, cappedDuskits: 30, capped: true });
    expect(report.weekly[0]).toMatchObject({ members: 2, cappedMembers: 1, duskitsLostToCap: 10 });
    // The denominator is two Discord members, not three linked accounts.
    expect(report.weekly[1].shareReachedTarget).toBe(0);
  });

  it("treats the weekly cap as inclusive at its boundary", () => {
    const report = build({
      members: [{ discordUserId: A }, { discordUserId: B }, { discordUserId: C }],
      events: [...events(A, 0, 14), ...events(B, 0, 15), ...events(C, 0, 16)],
    });
    const [a, b, c] = ["A", "B", "C"].map((_, index) => report.members[index].weeks[0]);
    expect(a).toMatchObject({ uncappedDuskits: 28, cappedDuskits: 28, capped: false });
    expect(b).toMatchObject({ uncappedDuskits: 30, cappedDuskits: 30, capped: false });
    expect(c).toMatchObject({ uncappedDuskits: 32, cappedDuskits: 30, capped: true });
    expect(report.weekly[0]).toMatchObject({ cappedMembers: 1, duskitsLostToCap: 2 });
  });

  it("applies no cap when the candidate policy is uncapped", () => {
    const report = build({ policy: { ...policy, weeklyCapDuskits: null }, events: events(A, 0, 20) });
    expect(report.members[0].weeks[0]).toMatchObject({ cappedDuskits: 40, capped: false });
  });

  it("reports the target share as a lower and upper bound across weeks", () => {
    const report = build({
      members: [{ discordUserId: A }, { discordUserId: B }, { discordUserId: C }],
      events: [
        ...events(A, 0, 15), ...events(A, 1, 15),
        ...events(B, 0, 15),
        ...events(C, 0, 5),
      ],
      unavailableEvidence: [{ weekStart: weekStart(1), discordUserId: B }, { weekStart: weekStart(1), discordUserId: C }],
    });
    expect(report.members.map((member) => member.weekReachedTarget)).toEqual([1, null, null]);
    // B could reach 60 with a full capped week 1; C (10 + at most 30) cannot.
    expect(report.members.map((member) => member.weekCouldReachTarget)).toEqual([1, 1, null]);
    expect(report.weekly[0]).toMatchObject({ reachedTarget: 0, shareReachedTarget: 0, couldReachTarget: 0 });
    expect(report.weekly[1].reachedTarget).toBe(1);
    expect(report.weekly[1].shareReachedTarget).toBeCloseTo(1 / 3);
    expect(report.weekly[1].shareCouldReachTarget).toBeCloseTo(2 / 3);
  });

  it("widens every member's bound for rows that cannot be attributed", () => {
    const report = build({
      members: [{ discordUserId: A }, { discordUserId: B }],
      events: [...events(A, 0, 3), ...events("not-a-discord-id", 0, 1)],
    });
    expect(report.coverage.unattributedUnresolvedEvents).toBe(1);
    expect(report.weekly[0]).toMatchObject({ partial: 2, unattributedUnresolvedEvents: 1 });
    expect(report.members[1].weeks[0]).toMatchObject({ status: "PARTIAL", cappedDuskits: 0 });
  });

  it("excludes eligible evidence from outside the cohort and says so", () => {
    const report = build({ events: [...events(A, 0, 2), ...events(B, 0, 5)] });
    expect(report.coverage.eligibleEventsOutsideCohort).toBe(5);
    expect(report.weekly[0].cappedDuskits).toBe(4);
  });

  it("rejects an invalid candidate policy, cohort member or gap", () => {
    expect(() => build({ policy: { ...policy, rateDuskits: 0 } })).toThrow(/rateDuskits/);
    expect(() => build({ policy: { ...policy, weeklyCapDuskits: -1 } })).toThrow(/weeklyCapDuskits/);
    expect(() => build({ members: [{ discordUserId: "bad" }] })).toThrow(/Discord user ID/);
    expect(() => build({ unavailableEvidence: [{ weekStart: new Date("2025-01-06T00:00:00.000Z") }] })).toThrow(/inside the report scope/);
    expect(() => build({ unavailableEvidence: [{ weekStart: weekStart(0), discordUserId: B }] })).toThrow(/cohort member/);
  });

  it("returns null shares for an empty cohort and formats a text view", () => {
    const empty = build({ members: [] });
    expect(empty.weekly[0].shareReachedTarget).toBeNull();
    const text = formatDuskAffordabilityReport(build({ events: events(A, 0, 2) }));
    expect(text).toContain("candidate policy not approved");
    expect(text).toContain("1 Discord members");
  });

  it("parses explicit JSON evidence without touching a database", () => {
    const [row] = events(A, 0, 1);
    const parsed = parseDuskAffordabilityInput(JSON.stringify({
      scope: { guildId: "guild-1", from: scope.from, to: scope.to },
      policy: { rateDuskits: 2, weeklyCapDuskits: null },
      events: [row],
      members: [{ discordUserId: A, accountTags: ["#AAA"] }],
      unavailableEvidence: [{ weekStart: weekStart(1) }],
    }));
    const report = buildDuskAffordabilityReport(parsed);
    expect(parsed.policy.targetDuskits).toBe(100);
    expect(report.members[0].weeks[0].cappedDuskits).toBe(2);
    expect(report.weekly[1].unavailable).toBe(1);
  });
});
