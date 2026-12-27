import { Client } from "discord.js";
import { isDuskEarningRuntime } from "./DuskEarningService";
import { notifyWeeklyReleaseDraft, prepareWeeklyReleaseDraft } from "./ReleaseAnnouncementService";
import { syncVerifiedAutomaticProductionDeployments } from "./ReleaseNoteAutomaticIntakeService";
import { latestReleaseNoteOccurrence, resolveReleaseNoteWeeklySchedule } from "./ReleaseNoteWeeklySchedule";
import { runtimeLifecycle } from "./RuntimeLifecycle";

export const RELEASE_NOTE_WEEKLY_CHECK_INTERVAL_MS = 60_000;
export const RELEASE_NOTE_AUTOMATIC_INTAKE_CHECK_INTERVAL_MS = 15 * 60_000;
let inFlight = false;
let automaticIntakeInFlight: Promise<Awaited<ReturnType<typeof syncVerifiedAutomaticProductionDeployments>>> | null = null;
let automaticIntakeLastAttempt = 0;

/** Shares a bounded read-only GitHub synchronization across weekly checks and the background poll. */
async function syncAutomaticDeploymentsIfDue(env: NodeJS.ProcessEnv, now: Date) {
  if (automaticIntakeInFlight) return automaticIntakeInFlight;
  if (now.getTime() - automaticIntakeLastAttempt < RELEASE_NOTE_AUTOMATIC_INTAKE_CHECK_INTERVAL_MS) {
    return { status: "throttled" as const, imported: 0, pendingCopy: 0 };
  }
  automaticIntakeLastAttempt = now.getTime();
  automaticIntakeInFlight = syncVerifiedAutomaticProductionDeployments({ now, env });
  try { return await automaticIntakeInFlight; }
  finally { automaticIntakeInFlight = null; }
}

/** Imports verified activations and privately notifies the owner when a due draft exists. */
export async function runReleaseNoteWeeklyCheck(client: Client, env: NodeJS.ProcessEnv = process.env, now = new Date()) {
  if (!isDuskEarningRuntime(env)) return { status: "not-production" as const };
  const schedule = resolveReleaseNoteWeeklySchedule(env);
  if (!schedule) return { status: "unconfigured" as const };
  const intake = await syncAutomaticDeploymentsIfDue(env, now);
  const occurrence = latestReleaseNoteOccurrence(now, schedule);
  if (!occurrence) return { status: "not-due" as const, intake };
  const prepared = await prepareWeeklyReleaseDraft({ userId: env.DUSK_PLATFORM_OWNER_ID ?? "", scheduleKey: occurrence.key, now });
  if (prepared.status === "empty") {
    return intake.pendingCopy > 0 ? { status: "no-curated-copy" as const, pendingCopy: intake.pendingCopy } : prepared;
  }
  if (prepared.status === "deferred" || prepared.status === "already-covered" || prepared.status === "disabled") return prepared;
  const notification = await notifyWeeklyReleaseDraft(client, prepared.draft);
  return { status: notification ? "notified" as const : prepared.status === "created" ? "created-awaiting-owner-recovery" as const : "already-notified" as const };
}

/** Starts production-only weekly draft checks and a bounded background intake interval. */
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
  runtimeLifecycle.setInterval(() => {
    if (!automaticIntakeInFlight && Date.now() - automaticIntakeLastAttempt >= RELEASE_NOTE_AUTOMATIC_INTAKE_CHECK_INTERVAL_MS) {
      void syncAutomaticDeploymentsIfDue(env, new Date()).catch((error) => {
        console.error(`[release-notes] automatic-intake-failed error=${error instanceof Error ? error.name : "unknown"}`);
      });
    }
  }, RELEASE_NOTE_AUTOMATIC_INTAKE_CHECK_INTERVAL_MS);
  void run();
  return true;
}
