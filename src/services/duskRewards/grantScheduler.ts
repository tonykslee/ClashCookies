/**
 * Purpose: the single bounded job that finishes pending reward grants and removes expired effects. It runs
 * only on the active production runtime and ignores purchase holds, which stop new purchases only.
 */
import type { DuskRewardGrant } from "@prisma/client";
import { dozzleLog } from "../../helper/dozzleLogger";
import { formatError } from "../../helper/formatError";
import { isDuskMarketActiveRuntime } from "../DuskMarketService";
import { DuskGrantHandlers, DuskGrantSource } from "./contracts";
import { claimDueDuskGrants, deferDuskGrant } from "./grantStore";

const INTERVAL_MS = 60_000;

/** One pass over at most 25 due grants. A failure is recorded on its grant and never stops the others. */
export async function runDuskGrantPass(handlers: DuskGrantHandlers, now = new Date()): Promise<number> {
  const grants: DuskRewardGrant[] = await claimDueDuskGrants(now);
  for (const grant of grants) {
    const handler = handlers[grant.sourceType as DuskGrantSource];
    try {
      const step = !handler
        ? { status: "retry" as const, problem: "no handler for this reward" }
        : grant.state === "PENDING"
          ? await handler.reconcile(grant, now)
          // Only a timed effect whose time has passed is ever removed.
          : grant.expiresAt && grant.expiresAt <= now
            ? await handler.expire(grant, now)
            : { status: "retry" as const, problem: "not due to expire" };
      if (step.status === "retry") await deferDuskGrant(grant.id, step.problem, now, grant.state);
    } catch (error) {
      dozzleLog.error(`[dusk-rewards] event=grant_failed grant=${grant.id} source=${grant.sourceType} error=${formatError(error)}`);
      await deferDuskGrant(grant.id, "unexpected error", now, grant.state).catch(() => undefined);
    }
  }
  return grants.length;
}

/** Starts the one interval, or returns null outside the active production runtime. */
export function startDuskGrantScheduler(
  handlers: DuskGrantHandlers,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.Timeout | null {
  if (!isDuskMarketActiveRuntime(env)) return null;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runDuskGrantPass(handlers)
      .catch((error) => dozzleLog.error(`[dusk-rewards] event=pass_failed error=${formatError(error)}`))
      .finally(() => (running = false));
  }, INTERVAL_MS);
  timer.unref?.();
  return timer;
}
