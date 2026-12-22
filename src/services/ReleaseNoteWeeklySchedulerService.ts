import { Client } from "discord.js";
import { isDuskEarningRuntime } from "./DuskEarningService";
import { prepareWeeklyReleaseDraft } from "./ReleaseAnnouncementService";
import { latestReleaseNoteOccurrence, resolveReleaseNoteWeeklySchedule } from "./ReleaseNoteWeeklySchedule";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { notifyWeeklyReleaseDraft } from "../commands/ReleaseNotes";

export const RELEASE_NOTE_WEEKLY_CHECK_INTERVAL_MS = 60_000;
let inFlight = false;

export async function runReleaseNoteWeeklyCheck(client: Client, env: NodeJS.ProcessEnv = process.env, now = new Date()) {
  if (!isDuskEarningRuntime(env)) return { status: "not-production" as const };
  const schedule = resolveReleaseNoteWeeklySchedule(env);
  if (!schedule) return { status: "unconfigured" as const };
  const occurrence = latestReleaseNoteOccurrence(now, schedule);
  if (!occurrence) return { status: "invalid-local-occurrence" as const };
  const prepared = await prepareWeeklyReleaseDraft({ userId: env.DUSK_PLATFORM_OWNER_ID ?? "", scheduleKey: occurrence.key, now });
  if (prepared.status === "empty" || prepared.status === "deferred" || prepared.status === "already-covered" || prepared.status === "disabled") return prepared;
  const notification = await notifyWeeklyReleaseDraft(client, prepared.draft);
  return { status: notification ? "notified" as const : prepared.status === "created" ? "created-awaiting-owner-recovery" as const : "already-notified" as const };
}

export function startReleaseNoteWeeklyScheduler(client: Client, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isDuskEarningRuntime(env) || !resolveReleaseNoteWeeklySchedule(env)) return false;
  const run = async () => {
    if (inFlight) return;
    inFlight = true;
    try { await runReleaseNoteWeeklyCheck(client, env); }
    catch (error) { console.error(`[release-notes] weekly-check-failed error=${error instanceof Error ? error.name : "unknown"}`); }
    finally { inFlight = false; }
  };
  runtimeLifecycle.setInterval(() => void run(), RELEASE_NOTE_WEEKLY_CHECK_INTERVAL_MS);
  void run();
  return true;
}
