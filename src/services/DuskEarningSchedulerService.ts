import { runtimeLifecycle } from "./RuntimeLifecycle";
import { isDuskEarningRuntime, runDuskEarnings } from "./DuskEarningService";
import { listEffectiveDuskEarningPrograms, type DuskEarningProgram } from "./DuskEarningPolicy";
import { collectionGuildIds } from "./GuildCollectionAccess";

export const DUSK_EARNING_INTERVAL_MS = 60 * 60 * 1000;

let running = false;

/**
 * Purpose: stop earning for a server that removed or blocked Dusk. `GUILD_ID` is unaffected; while the joined
 * servers are unknown, other servers wait for the next run.
 */
export async function listCollectableDuskEarningPrograms(env: NodeJS.ProcessEnv = process.env): Promise<DuskEarningProgram[]> {
  const primaryId = String(env.GUILD_ID ?? "").trim();
  const programs = await listEffectiveDuskEarningPrograms(env);
  const collectable = new Set((await collectionGuildIds()) ?? []);
  return programs.filter(({ guildId }) => guildId === primaryId || collectable.has(guildId));
}

async function runOnce(env: NodeJS.ProcessEnv): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (const program of await listCollectableDuskEarningPrograms(env)) {
      try {
        const run = await runDuskEarnings({ guildId: program.guildId, env });
        console.info(
          `[dusk-earnings] event=run guild=${program.guildId} status=${run.status} ${Object.entries(run.counts)
            .map(([outcome, count]) => `${outcome.toLowerCase()}=${count}`)
            .join(" ")}`,
        );
      } catch (error) {
        // Earning is best effort and replayable; it must never affect war or mail processing.
        console.error(`[dusk-earnings] event=run_failed guild=${program.guildId} error=${String(error)}`);
      }
    }
  } finally {
    running = false;
  }
}

/** Purpose: hourly crediting, started only when this runtime is production-active and a guild opted in. */
export function startDuskEarningScheduler(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isDuskEarningRuntime(env)) return false;
  runtimeLifecycle.setInterval(() => void runOnce(env), DUSK_EARNING_INTERVAL_MS);
  void runOnce(env);
  return true;
}
