import { describe, expect, it } from "vitest";
import {
  buildOpeningPayload,
  buildTicketControls,
} from "../src/services/tickets/ticketChannel";
import {
  RECRUITMENT_PREFIX,
  buildDecisionRow,
  buildRecruitmentRow,
  buildReviewPanel,
  evidenceUrlFor,
  parseDecisionKey,
} from "../src/services/tickets/ticketRecruitmentView";

const ticket = { id: "t1", number: 7, typeLabel: "Recruitment", openerUserId: "u1", openerUsername: "alice" };
const type = { claimEnabled: true, mentionOpener: true, mentionHere: false, openingTitle: null, openingBody: "Hi", openingImageUrl: null };

describe("opening message", () => {
  it("adds the recruitment buttons beneath the welcome embeds only when the type opts in", () => {
    const off = buildOpeningPayload(ticket as any, { ...type, recruitmentEnabled: false } as any, []);
    expect(off.components).toHaveLength(1);
    const on = buildOpeningPayload(ticket as any, { ...type, recruitmentEnabled: true } as any, []);
    expect(on.components).toHaveLength(2);
    const labels = on.components[1]!.toJSON().components.map((c: any) => c.label);
    expect(labels).toEqual(["Accounts", "Link Account", "Add Weight", "Preferences", "Done"]);
    for (const c of on.components[1]!.toJSON().components as any[]) {
      expect(c.custom_id.startsWith(RECRUITMENT_PREFIX)).toBe(true);
      expect(c.custom_id.length).toBeLessThanOrEqual(100);
    }
    expect(on.components[0]!.toJSON()).toEqual(buildTicketControls("t1", "available").toJSON());
  });

  it("leaves types that never set the option exactly as before", () => {
    expect(buildOpeningPayload(ticket as any, type as any, []).components).toHaveLength(1);
  });
});

describe("review panel", () => {
  const account = (over: Record<string, unknown> = {}) => ({
    id: "a1", ticketId: "t1", playerTag: "#PYLQGRJC", playerName: "Alpha", claimedWeight: 135000,
    weightRevision: 2, weightStatus: "PENDING", weightReasons: [], weightNote: null, weightDecidedByUserId: null,
    baseRevision: 1, baseStatus: "REJECTED", baseReasons: ["base_errors"], baseNote: "wrong layout", baseDecidedByUserId: "s1",
    baseEvidenceChannelId: "c", baseEvidenceMessageId: "m", ...over,
  });
  const render = (accounts: any[]) =>
    buildReviewPanel({
      ticket: { id: "t1", number: 7, openerUserId: "u1", typeLabel: "Recruitment" },
      recruitment: { readyAt: new Date() },
      accounts, evidenceLinks: new Map([["#PYLQGRJC", "https://discord.com/channels/1/2/3"]]),
      conflicts: new Map(), verified: new Map([["#PYLQGRJC", true]]),
    } as any);

  it("is one embed with a selector for pending items, never a ping", () => {
    const panel = render([account()]);
    expect(panel.embeds).toHaveLength(1);
    expect(panel.allowedMentions).toEqual({ parse: [] });
    expect((panel as any).content).toBeUndefined();
    const description = panel.embeds[0]!.toJSON().description!;
    expect(description).toContain("needs correction");
    expect(description).toContain("wrong layout");
    expect(panel.components).toHaveLength(1);
    const options = (panel.components[0]!.toJSON().components[0] as any).options;
    expect(options.map((o: any) => o.value)).toEqual(["a1:w:2"]);
  });

  it("shows the expected storage prominently and follows a corrected submission", () => {
    expect(render([account({ claimedWeight: 141000 })]).embeds[0]!.toJSON().description).toContain(
      "Expected gold/elixir storage: **28,200** (141,000 ÷ 5)",
    );
    const corrected = render([account({ claimedWeight: 185000, weightRevision: 3 })]).embeds[0]!.toJSON().description!;
    expect(corrected).toContain("**37,000** (185,000 ÷ 5)");
    expect(corrected).not.toContain("28,200");
  });

  it("states a missing weight as unknown, not zero", () => {
    const description = render([account({ claimedWeight: null, weightStatus: "NONE" })]).embeds[0]!.toJSON().description!;
    expect(description).toContain("Expected gold/elixir storage: unknown (no valid weight submitted)");
    expect(description).not.toMatch(/storage: \*\*0/);
  });

  it("drops the selector when nothing is pending", () => {
    const panel = render([account({ weightStatus: "APPROVED", weightDecidedByUserId: "s1" })]);
    expect(panel.components).toHaveLength(0);
  });

  it("never embeds image data or attachment URLs", () => {
    const json = JSON.stringify(render([account()]).embeds[0]!.toJSON());
    expect(json).not.toMatch(/cdn\.discordapp|"image"|"thumbnail"/);
  });
});

describe("decision keys", () => {
  it("round-trips and rejects malformed keys", () => {
    const row = buildDecisionRow("t1", "a1", "weight", 4, "abcdef012345").toJSON();
    const id = (row.components[0] as any).custom_id as string;
    expect(parseDecisionKey(id.slice(`${RECRUITMENT_PREFIX}ap:`.length))).toEqual({
      ticketId: "t1", accountId: "a1", component: "weight", revision: 4, ackToken: "abcdef012345",
    });
    expect(parseDecisionKey("t1:a1:x:1")).toBeNull();
    expect(parseDecisionKey("t1:a1:w:-1")).toBeNull();
    expect(parseDecisionKey("")).toBeNull();
    expect(parseDecisionKey("t1:a1:w:1:ackx")).toBeNull();
    expect(parseDecisionKey("t1:a1:w:1:other")).toBeNull();
    expect(parseDecisionKey("t1:a1:w:1")).toMatchObject({ ackToken: null });
    expect(buildRecruitmentRow("t1").components).toHaveLength(5);
  });
});

describe("applicant preferences view", () => {
  it("describes saved and unset preferences and pre-selects the saved values", async () => {
    const { describePreferences, buildPreferenceComponents } = await import("../src/services/tickets/ticketRecruitmentView");
    expect(describePreferences({})).toBe("Preferences: type not chosen · family-friendly not chosen");
    expect(describePreferences({ preferredType: "C", familyFriendlyRequired: false })).toBe(
      "Preferences: Type C — Prefer a relaxed experience · no family-friendly preference",
    );
    const rows = buildPreferenceComponents("t1", { preferredType: "B", familyFriendlyRequired: true }).map((row) => row.toJSON());
    expect(rows).toHaveLength(2);
    const [type, family] = rows.map((row: any) => row.components[0]);
    expect(type.custom_id).toBe(`${RECRUITMENT_PREFIX}ptype:t1`);
    expect(type.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual(["B"]);
    expect(family.custom_id).toBe(`${RECRUITMENT_PREFIX}pfam:t1`);
    expect(family.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual(["required"]);
  });
});

describe("decision row screenshot link", () => {
  it("adds a link button only when a screenshot exists, without touching the decision buttons", () => {
    const plain = buildDecisionRow("t1", "a1", "weight", 2).toJSON().components as any[];
    expect(plain.map((c) => c.label)).toEqual(["Approve", "Reject…"]);
    const linked = buildDecisionRow("t1", "a1", "weight", 2, "abcdef012345", "https://discord.com/channels/1/2/3").toJSON().components as any[];
    expect(linked.map((c) => c.label)).toEqual(["Approve anyway", "Reject…", "Open base screenshot"]);
    expect(linked[0].custom_id).toBe("ticket:rec:ap:t1:a1:w:2:ackabcdef012345");
    expect(linked[2].url).toBe("https://discord.com/channels/1/2/3");
    expect(evidenceUrlFor("g", { baseEvidenceChannelId: "c", baseEvidenceMessageId: "m" })).toBe("https://discord.com/channels/g/c/m");
    expect(evidenceUrlFor("g", { baseEvidenceChannelId: null, baseEvidenceMessageId: null })).toBeNull();
  });
});
