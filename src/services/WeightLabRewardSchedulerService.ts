import { runtimeLifecycle } from "./RuntimeLifecycle";
import { isDuskEarningRuntime } from "./DuskEarningPolicy";
import { weightLabRewardService } from "./WeightLabRewardService";
import type { Client } from "discord.js";

export const WEIGHT_LAB_REWARD_INTERVAL_MS = 60_000;
let running = false;

async function runOnce(client: Client): Promise<void> {
  if (running) return;
  running = true;
  try {
    const counts = await weightLabRewardService.processPendingClaims(10, async (discordUserId) => {
      const user = await client.users.fetch(discordUserId);
      await user.send("Your Weight Lab evidence was accepted and the eligible +1 Duskit was granted privately.");
    });
    if (counts.checked > 0) {
      console.info(`[weight-lab-reward] event=pending-claims checked=${counts.checked} granted=${counts.granted} pending=${counts.pending} unavailable=${counts.unavailable}`);
    }
  } catch {
    console.warn("[weight-lab-reward] event=pending-claims unavailable=1");
  } finally {
    running = false;
  }
}

/** Starts one bounded retry loop only on the active production runtime with the reward gate configured. */
export function startWeightLabRewardScheduler(client: Client, env: NodeJS.ProcessEnv = process.env): boolean {
  const guildId = (env.DUSK_WEIGHT_LAB_REWARD_GUILD_ID ?? "").trim();
  if (!isDuskEarningRuntime(env) || !weightLabRewardService.isEnabled(guildId)) return false;
  runtimeLifecycle.setInterval(() => void runOnce(client), WEIGHT_LAB_REWARD_INTERVAL_MS);
  void runOnce(client);
  return true;
}
