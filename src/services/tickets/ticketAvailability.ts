/** Purpose: single gate for whether members can open tickets in this runtime. */
import { resolveRuntimeEnvironment } from "../PollingModeService";

/**
 * Purpose: keep ticket opening off outside local development until closing, transcripts and the
 * attachment privacy requirements are accepted. An unrecognized environment is treated as live.
 */
export function isTicketOpeningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveRuntimeEnvironment(env) === "dev";
}
