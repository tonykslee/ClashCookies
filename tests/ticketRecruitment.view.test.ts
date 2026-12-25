import { describe, expect, it } from "vitest";
import {
  buildOpeningPayload,
  buildTicketControls,
  openingEmbedsFitDiscord,
} from "../src/services/tickets/ticketChannel";
import { EmbedBuilder } from "discord.js";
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
    expect(on.embeds).toHaveLength(2);
    expect(on.embeds[0]!.toJSON().description).toBe("Hi");
    expect(on.embeds[1]!.toJSON()).toMatchObject({
      title: "FWA recruitment checklist",
      description: expect.stringContaining("Select linked accounts"),
    });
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

  it("preserves custom intro embeds and blocks a recruitment intro that leaves no Discord embed capacity", () => {
    const intro = Array.from({ length: 5 }, (_, index) => ({
      id: `embed-${index}`, typeId: "type-1", position: index, title: `Intro ${index}`,
      description: "x".repeat(1000), imageUrl: null, thumbnailUrl: null, colorHex: null,
    }));
    const on = buildOpeningPayload(ticket as any, { ...type, recruitmentEnabled: true } as any, [], intro as any);
    expect(on.embeds.slice(0, 5).map((embed) => embed.toJSON().description)).toEqual(intro.map((embed) => embed.description));
    expect(on.embeds[5]!.toJSON().title).toBe("FWA recruitment checklist");

    const tooLong = intro.map((embed) => ({ ...embed, description: "x".repeat(1200) }));
    expect(() => buildOpeningPayload(ticket as any, { ...type, recruitmentEnabled: true } as any, [], tooLong as any))
      .toThrow(/intro.*shorten/i);
  });

  it("rejects an embed set that exceeds a Discord per-embed field or total-text limit", () => {
    const rawEmbed = (data: Record<string, unknown>) => ({ toJSON: () => data }) as EmbedBuilder;
    const tooManyFields = rawEmbed({ fields: Array.from({ length: 26 }, (_, index) => ({ name: `Field ${index}`, value: "x" })) });
    const tooLongField = rawEmbed({ fields: [{ name: "Field", value: "x".repeat(1025) }] });
    const tooMuchText = rawEmbed({ description: "x".repeat(4097) });
    expect(openingEmbedsFitDiscord([tooManyFields])).toBe(false);
    expect(openingEmbedsFitDiscord([tooLongField])).toBe(false);
    expect(openingEmbedsFitDiscord([tooMuchText])).toBe(false);
    expect(openingEmbedsFitDiscord([new EmbedBuilder().setDescription("x".repeat(4096))])).toBe(true);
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
    expect(describePreferences({})).toBe("Preferences: BL preference: choose one · family-friendly not chosen");
    expect(describePreferences({ preferredType: "C", familyFriendlyRequired: false })).toBe(
      "Preferences: Type C — Prefer a relaxed experience · no family-friendly preference",
    );
    expect(describePreferences({ preferredType: "NONE", familyFriendlyRequired: false })).toContain("BL: no preference");
    const rows = buildPreferenceComponents("t1", { preferredType: "B", familyFriendlyRequired: true }).map((row) => row.toJSON());
    expect(rows).toHaveLength(2);
    const [type, family] = rows.map((row: any) => row.components[0]);
    expect(type.custom_id).toBe(`${RECRUITMENT_PREFIX}ptype:t1`);
    expect(type.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual(["B"]);
    expect(family.custom_id).toBe(`${RECRUITMENT_PREFIX}pfam:t1`);
    expect(family.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual(["required"]);
    expect(type.options.map((o: any) => o.value)).toEqual(["A", "B", "C", "NONE"]);
  });
});

describe("applicant checklist", () => {
  it("puts the next action first and separates submitted evidence from staff review status", async () => {
    const { buildApplicantChecklist } = await import("../src/services/tickets/ticketRecruitmentView");
    const account = (over: Record<string, unknown>) => ({
      id: "a1", ticketId: "t1", playerTag: "#PYLQGRJC", playerName: "Alpha", claimedWeight: 135000,
      weightRevision: 1, weightStatus: "PENDING", weightReasons: [], weightNote: null, weightDecidedByUserId: null,
      baseRevision: 1, baseStatus: "APPROVED", baseReasons: [], baseNote: null, baseDecidedByUserId: null,
      baseEvidenceChannelId: "c", baseEvidenceMessageId: "m", ...over,
    });
    const panel = buildApplicantChecklist({
      ticket: { number: 9 },
      recruitment: { readyAt: null, preferredType: null, familyFriendlyRequired: null },
      accounts: [
        account({ playerTag: "#PYLQGRJC", weightStatus: "PENDING", baseStatus: "APPROVED" }),
        account({ id: "a2", playerTag: "#QGRJCUV0", weightStatus: "APPROVED", baseStatus: "REJECTED" }),
      ],
      welcomes: [{ abbreviation: "RR" }],
    }).toJSON();
    expect(panel.title).toContain("FWA recruitment checklist");
    expect(panel.description?.startsWith("**Next step**\nCorrect Base screenshot for `#QGRJCUV0` with Add Weight.")).toBe(true);
    expect(panel.description).toContain("**Your checklist**");
    expect(panel.description).toContain("☑ Accounts selected (2)");
    expect(panel.description).toContain("☑ Weight submitted (2/2)");
    expect(panel.description).toContain("☐ Base submitted (1/2)");
    expect(panel.description).toContain("☐ BL preference: choose one");
    expect(panel.description).toContain("☐ Done — send application to staff");
    expect(panel.description).toContain("**Staff review**\n`#PYLQGRJC`\n☐ Weight approved · Pending review\n☑ Base approved");
    expect(panel.description).toContain("`#QGRJCUV0`\n☑ Weight approved\n☐ Base approved · Correction needed");
    expect(panel.description).not.toContain("Family-friendly");
    expect(panel.description).toContain("Recorded sends: RR. A welcome does not confirm a move.");
    expect(panel.description).not.toMatch(/\bW\/B\b|\bW⌛|\bB✓|\bW✓|\bB!/);
    expect(panel.description).not.toMatch(/reviewer|reason|actor|timestamp/i);
  });

  it("keeps ten full account rows and all checklist sections within a mobile-sized embed", async () => {
    const { buildApplicantChecklist } = await import("../src/services/tickets/ticketRecruitmentView");
    const panel = buildApplicantChecklist({
      ticket: { number: 10 },
      recruitment: { readyAt: null, preferredType: "NONE", familyFriendlyRequired: true },
      accounts: Array.from({ length: 10 }, (_, index) => ({
        playerTag: `#${String(index).padStart(8, "0")}`,
        weightStatus: (["NONE", "PENDING", "APPROVED", "REJECTED", "APPROVED", "APPROVED", "APPROVED", "APPROVED", "APPROVED", "PENDING"] as const)[index],
        baseStatus: (["APPROVED", "COMMITTING", "REJECTED", "NONE", "APPROVED", "APPROVED", "APPROVED", "APPROVED", "APPROVED", "REJECTED"] as const)[index],
      })),
      welcomes: Array.from({ length: 100 }, (_, index) => ({ abbreviation: `CLAN${String(index).padStart(12, "0")}` })),
    });
    const description = panel.data.description!;
    expect(description.length).toBeLessThanOrEqual(4096);
    expect(description).toMatch(/^\*\*Next step\*\*\nCorrect Base screenshot for `#00000002` with Add Weight\./);
    expect(description).toContain("**Your checklist**");
    expect(description).toContain("☑ Accounts selected (10)");
    expect(description).toContain("☐ Weight submitted (8/10)");
    expect(description).toContain("☐ Base submitted (7/10)");
    expect(description).toContain("☑ BL preference: No preference");
    expect(description).toContain("Family-friendly preference (optional): Required");
    expect(description).toContain("☐ Done — send application to staff");
    for (let index = 0; index < 10; index += 1) expect(description).toContain(`\`#${String(index).padStart(8, "0")}\``);
    expect(description).toContain("\n☐ Weight approved · Not submitted\n☑ Base approved");
    expect(description).toContain("\n☐ Weight approved · Pending review\n☐ Base approved · Approval in progress");
    expect(description).toContain("Recorded sends: CLAN000000000000, CLAN000000000001");
    expect(description).toContain("+93 more. A welcome does not confirm a move.");
    const intro = new EmbedBuilder().setDescription("i".repeat(2400));
    expect(openingEmbedsFitDiscord([intro, panel])).toBe(true);
  });

  it("marks the application complete when Done was already pressed without waiting for staff approval", async () => {
    const { buildApplicantChecklist } = await import("../src/services/tickets/ticketRecruitmentView");
    const panel = buildApplicantChecklist({
      ticket: { number: 11 },
      recruitment: { readyAt: new Date("2026-01-01T00:00:00.000Z"), preferredType: "A", familyFriendlyRequired: true },
      accounts: [{ playerTag: "#PYLQGRJC", weightStatus: "PENDING", baseStatus: "REJECTED" }],
      welcomes: [],
    });
    expect(panel.data.description).toContain("**Next step**\nCorrect Base screenshot for `#PYLQGRJC` with Add Weight.");
    expect(panel.data.description).toContain("☑ Done — application sent to staff");
    expect(panel.data.description).toContain("☐ Weight approved · Pending review");
    expect(panel.data.description).toContain("☐ Base approved · Correction needed");
  });

  it("says staff are reviewing when Done was pressed and no correction is actionable", async () => {
    const { buildApplicantChecklist } = await import("../src/services/tickets/ticketRecruitmentView");
    const panel = buildApplicantChecklist({
      ticket: { number: 13 },
      recruitment: { readyAt: new Date("2026-01-01T00:00:00.000Z"), preferredType: "A", familyFriendlyRequired: null },
      accounts: [{ playerTag: "#PYLQGRJC", weightStatus: "PENDING", baseStatus: "COMMITTING" }],
      welcomes: [],
    });
    expect(panel.data.description).toContain("**Next step**\nStaff are reviewing your application. You can still update it with the controls below.");
    expect(panel.data.description).toContain("☑ Done — application sent to staff");
    expect(panel.data.description).toContain("☐ Weight approved · Pending review");
    expect(panel.data.description).toContain("☐ Base approved · Approval in progress");
  });

  it("renders the one-account pending example as a compact mobile checklist", async () => {
    const { buildApplicantChecklist } = await import("../src/services/tickets/ticketRecruitmentView");
    const panel = buildApplicantChecklist({
      ticket: { number: 12 },
      recruitment: { readyAt: null, preferredType: "NONE", familyFriendlyRequired: false },
      accounts: [{ playerTag: "#PYLQGRJC", weightStatus: "PENDING", baseStatus: "APPROVED" }],
      welcomes: [{ abbreviation: "RR" }],
    });
    expect(panel.data.description).toBe([
      "**Next step**",
      "Press Done to send your application to staff.",
      "",
      "**Your checklist**",
      "☑ Accounts selected (1)",
      "☑ Weight submitted (1/1)",
      "☑ Base submitted (1/1)",
      "☑ BL preference: No preference",
      "Family-friendly preference (optional): No preference",
      "☐ Done — send application to staff",
      "",
      "**Staff review**",
      "`#PYLQGRJC`",
      "☐ Weight approved · Pending review",
      "☑ Base approved",
      "",
      "**Clan welcomes**",
      "Recorded sends: RR. A welcome does not confirm a move.",
    ].join("\n"));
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

describe("evidence labels", () => {
  it("backticks the player tag and keeps legacy ticket-prefix discovery", async () => {
    const { evidenceLabel, isEvidenceLabel } = await import("../src/services/tickets/ticketRecruitmentView");
    expect(evidenceLabel(8, "#PYLQGRJC", 2)).toBe("Dusk evidence · ticket #8 · `#PYLQGRJC` · base r2");
    expect(isEvidenceLabel("Dusk evidence · ticket #8 · #PYLQGRJC · base r1", 8)).toBe(true);
    expect(isEvidenceLabel("Dusk evidence · ticket #80 · `#PYLQGRJC` · base r1", 8)).toBe(false);
  });
});
