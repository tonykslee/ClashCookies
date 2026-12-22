import { describe, expect, it } from "vitest";
import { latestReleaseNoteOccurrence, resolveReleaseNoteWeeklySchedule } from "../src/services/ReleaseNoteWeeklySchedule";

describe("release note weekly schedule", () => {
  it("stays disabled when release announcements or any explicit schedule setting is absent", () => {
    expect(resolveReleaseNoteWeeklySchedule({} as NodeJS.ProcessEnv)).toBeNull();
    expect(resolveReleaseNoteWeeklySchedule({ DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner", DUSK_RELEASE_NOTES_TIMEZONE: "America/New_York" } as NodeJS.ProcessEnv)).toBeNull();
  });

  it("requires an explicit owner, weekday, local time, and valid IANA timezone", () => {
    const env = {
      DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner",
      DUSK_RELEASE_NOTES_WEEKLY_DAY: "1", DUSK_RELEASE_NOTES_WEEKLY_TIME: "10:00", DUSK_RELEASE_NOTES_TIMEZONE: "America/New_York",
    } as NodeJS.ProcessEnv;
    expect(resolveReleaseNoteWeeklySchedule(env)).toEqual({ day: 1, hour: 10, minute: 0, timeZone: "America/New_York" });
    expect(resolveReleaseNoteWeeklySchedule({ ...env, DUSK_RELEASE_NOTES_WEEKLY_TIME: "10:60" })).toBeNull();
    expect(resolveReleaseNoteWeeklySchedule({ ...env, DUSK_RELEASE_NOTES_TIMEZONE: "not/a-zone" })).toBeNull();
  });

  it("does not create the current week's occurrence before the configured local time", () => {
    const schedule = { day: 1, hour: 10, minute: 0, timeZone: "America/New_York" };
    expect(latestReleaseNoteOccurrence(new Date("2026-12-21T14:59:00Z"), schedule)).toBeNull();
    expect(latestReleaseNoteOccurrence(new Date("2026-12-21T15:00:00Z"), schedule)?.key).toBe("America/New_York:2026-12-21T15:00:00.000Z");
  });

  it("uses the configured timezone across daylight saving time", () => {
    const schedule = { day: 1, hour: 10, minute: 0, timeZone: "America/New_York" };
    expect(latestReleaseNoteOccurrence(new Date("2027-03-15T14:00:00Z"), schedule)?.instant.toISOString()).toBe("2027-03-15T14:00:00.000Z");
  });

  it("does not run the weekly draft path outside active production", async () => {
    const { runReleaseNoteWeeklyCheck } = await import("../src/services/ReleaseNoteWeeklySchedulerService");
    await expect(runReleaseNoteWeeklyCheck({} as never, {
      POLLING_MODE: "active", APP_ENV: "staging", DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner",
      DUSK_RELEASE_NOTES_WEEKLY_DAY: "1", DUSK_RELEASE_NOTES_WEEKLY_TIME: "10:00", DUSK_RELEASE_NOTES_TIMEZONE: "America/New_York",
    } as NodeJS.ProcessEnv)).resolves.toEqual({ status: "not-production" });
  });
});
