/** Purpose: single gate for whether this runtime may open, claim or recover tickets. */
import { isActivePollingMode, resolveRuntimeEnvironment } from "../PollingModeService";

/**
 * Purpose: keep ticket opening off outside local development until closing, transcripts and the
 * attachment privacy requirements are accepted. An unrecognized environment is treated as live, and
 * a mirror runtime never mutates ticket state.
 */
export function isTicketOpeningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveRuntimeEnvironment(env) === "dev" && isActivePollingMode(env);
}
