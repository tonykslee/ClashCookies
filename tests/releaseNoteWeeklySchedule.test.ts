import { describe, expect, it } from "vitest";
import { latestReleaseNoteOccurrence, resolveReleaseNoteWeeklySchedule } from "../src/services/ReleaseNoteWeeklySchedule";

describe("release note weekly schedule", () => {
  it("stays disabled unless release announcements and the platform owner are enabled", () => {
    expect(resolveReleaseNoteWeeklySchedule({} as NodeJS.ProcessEnv)).toBeNull();
    expect(resolveReleaseNoteWeeklySchedule({ DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true" } as NodeJS.ProcessEnv)).toBeNull();
  });

  it("uses the approved Monday 10:00 America/Los_Angeles time without extra per-host schedule entries", () => {
    const env = {
      DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner",
    } as NodeJS.ProcessEnv;
    expect(resolveReleaseNoteWeeklySchedule(env)).toEqual({ day: 1, hour: 10, minute: 0, timeZone: "America/Los_Angeles" });
  });

  it("does not create the current week's occurrence before the approved local time", () => {
    const schedule = resolveReleaseNoteWeeklySchedule({ DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner" } as NodeJS.ProcessEnv)!;
    expect(latestReleaseNoteOccurrence(new Date("2026-12-28T17:59:00Z"), schedule)).toBeNull();
    expect(latestReleaseNoteOccurrence(new Date("2026-12-28T18:00:00Z"), schedule)?.key).toBe("America/Los_Angeles:2026-12-28T18:00:00.000Z");
  });

  it("keeps 10:00 local across daylight saving transitions", () => {
    const schedule = resolveReleaseNoteWeeklySchedule({ DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner" } as NodeJS.ProcessEnv)!;
    expect(latestReleaseNoteOccurrence(new Date("2027-03-08T18:00:00Z"), schedule)?.instant.toISOString()).toBe("2027-03-08T18:00:00.000Z");
    expect(latestReleaseNoteOccurrence(new Date("2027-03-15T17:00:00Z"), schedule)?.instant.toISOString()).toBe("2027-03-15T17:00:00.000Z");
    expect(latestReleaseNoteOccurrence(new Date("2026-11-02T18:00:00Z"), schedule)?.instant.toISOString()).toBe("2026-11-02T18:00:00.000Z");
  });

  it("does not run the weekly draft path outside active production", async () => {
    const { runReleaseNoteWeeklyCheck } = await import("../src/services/ReleaseNoteWeeklySchedulerService");
    await expect(runReleaseNoteWeeklyCheck({} as never, {
      POLLING_MODE: "active", APP_ENV: "staging", DUSK_RELEASE_ANNOUNCEMENTS_ENABLED: "true", DUSK_PLATFORM_OWNER_ID: "owner",
    } as NodeJS.ProcessEnv)).resolves.toEqual({ status: "not-production" });
  });
});
