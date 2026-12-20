import { describe, expect, it } from "vitest";
import { ReminderTargetClanType } from "@prisma/client";
import { buildReminderDedupeKey } from "../src/services/reminders/ReminderSchedulerService";

describe("guild reminder delivery dedupe", () => {
  it("keeps historical key claims distinct and new delivery keys guild-scoped", () => {
    const base = { reminderId: "r", clanTag: "#CLAN", clanType: ReminderTargetClanType.FWA, eventIdentity: "war:1", offsetSeconds: 3600 };
    const guildA = buildReminderDedupeKey({ ...base, guildId: "guild-a" });
    const guildB = buildReminderDedupeKey({ ...base, guildId: "guild-b" });
    expect(guildA).not.toBe(guildB);
    expect(guildA).toContain("guild-a|r|");
    expect(guildB).toContain("guild-b|r|");
  });
});
