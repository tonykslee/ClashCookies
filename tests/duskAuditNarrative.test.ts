import { describe, expect, it } from "vitest";
import { duskEvidenceNarrative, duskRuleText } from "../src/helper/duskAuditNarrative";

const detail = (overrides: Record<string, any> = {}): any => ({
  entry: { id: "entry-1", sourceEventType: "rep-work-activity", sourceEventId: "event-1" },
  policy: { version: "earning-v1", definition: { rates: { repAction: 2 } } },
  operationalEvidence: {
    status: "SUPPORTED",
    record: {
      guildId: "111111111111111111",
      discordUserId: "222222222222222222",
      activityType: "MAIL_SENT",
      clanTag: "#2QGRJ",
      sourceMessageId: "333333333333333333",
      eventAt: new Date("2026-12-20T10:00:00.000Z"),
      metadata: { mailChannelId: "444444444444444444" },
    },
  },
  ...overrides,
});

describe("Dusk audit narrative", () => {
  it("describes stored rep work with its message link, clan and time", () => {
    expect(duskEvidenceNarrative(detail(), "<:clan:1>")).toBe(
      "<@222222222222222222> sent clan mail ([message](https://discord.com/channels/111111111111111111/444444444444444444/333333333333333333)) for <:clan:1> `#2QGRJ` at <t:1797760800:f>.",
    );
    expect(duskRuleText(detail())).toBe("FWA rep action\nVersion `earning-v1` · rate +2");
  });

  it("says what is missing instead of inferring it, and hides mismatched records", () => {
    const unknown = detail({ policy: null, operationalEvidence: { status: "UNKNOWN", record: null } });
    expect(duskEvidenceNarrative(unknown, null)).toContain("UNKNOWN");
    expect(duskRuleText(unknown)).toContain("No rule version was stored");
    const foreign = detail({ operationalEvidence: { status: "CONTRADICTED", record: null } });
    expect(duskEvidenceNarrative(foreign, null)).toContain("different member or server");
    const noLink = detail({ operationalEvidence: { status: "SUPPORTED", record: { ...detail().operationalEvidence.record, metadata: {} } } });
    expect(duskEvidenceNarrative(noLink, null)).toContain("Message ID `333333333333333333`; no link was saved.");
  });
});
