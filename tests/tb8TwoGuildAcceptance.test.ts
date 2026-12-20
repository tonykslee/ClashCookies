import { describe, expect, it, vi } from "vitest";
import { ReminderTargetClanType } from "@prisma/client";
import { ClanObservationCoordinator } from "../src/services/ClanObservationCoordinator";
import { resolveTrackedClanGuildConfig, type LegacyTrackedClanConfig } from "../src/services/TrackedClanGuildConfigService";
import { buildReminderDedupeKey } from "../src/services/reminders/ReminderSchedulerService";

const legacy: LegacyTrackedClanConfig = {
  tag: "#2QG2C08UP", clanBadge: "legacy", shortName: "RD", mailChannelId: "legacy-mail",
  logChannelId: "legacy-log", leaderChannelId: "legacy-leader", chatChannelId: null,
  clanRoleId: null, leadRoleId: null, repRoleId: null, notifyChannelId: null,
  notifyRole: null, notifyEnabled: false,
};

describe("TB8 two-guild acceptance", () => {
  it("shares one observation while keeping configuration and delivery claims independent", async () => {
    const coordinator = new ClanObservationCoordinator<{ members: string[] }>();
    const upstream = vi.fn().mockResolvedValue({ members: ["#PLAYER"] });
    const cycle = "tb8-fixture-cycle";
    const observedA = await coordinator.observe(cycle, "#2QG2C08UP", upstream);
    const observedB = await coordinator.observe(cycle, "2QG2C08UP", upstream);
    const configA = resolveTrackedClanGuildConfig("fixture-a", "#2QG2C08UP", legacy, {
      ...legacy, id: "a", guildId: "fixture-a", clanTag: "#2QG2C08UP", mailConfig: null,
      clanBadge: "A", shortName: "RD-A", mailChannelId: "a-mail", logChannelId: "a-log",
      leaderChannelId: "a-leaders", chatChannelId: null, clanRoleId: null, leadRoleId: null,
      repRoleId: null, notifyChannelId: null, notifyRole: null, notifyEnabled: false,
      createdAt: new Date(), updatedAt: new Date(),
    });
    const configB = resolveTrackedClanGuildConfig("fixture-b", "#2QG2C08UP", legacy, {
      ...legacy, id: "b", guildId: "fixture-b", clanTag: "#2QG2C08UP", mailConfig: null,
      clanBadge: "B", shortName: "RD-B", mailChannelId: "b-mail", logChannelId: "b-log",
      leaderChannelId: "b-leaders", chatChannelId: null, clanRoleId: null, leadRoleId: null,
      repRoleId: null, notifyChannelId: null, notifyRole: null, notifyEnabled: false,
      createdAt: new Date(), updatedAt: new Date(),
    });
    const reminderKey = (guildId: string) => buildReminderDedupeKey({
      guildId, reminderId: `reminder-${guildId}`, clanTag: "#2QG2C08UP",
      clanType: ReminderTargetClanType.FWA, eventIdentity: "war:fixture", offsetSeconds: 3600,
    });

    expect(upstream).toHaveBeenCalledTimes(1);
    expect(observedA).toBe(observedB);
    expect(configA.logChannelId).toBe("a-log");
    expect(configB.logChannelId).toBe("b-log");
    expect(configA.clanBadge).toBe("A");
    expect(configB.clanBadge).toBe("B");
    expect(reminderKey("fixture-a")).not.toBe(reminderKey("fixture-b"));
  });
});
