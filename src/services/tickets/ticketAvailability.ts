/** Purpose: single gate for whether this runtime may open, claim or recover tickets. */
import { isActivePollingMode, resolveRuntimeEnvironment } from "../PollingModeService";

/**
 * Purpose: keep tickets off outside local development until closing, transcripts and the attachment
 * privacy requirements pass real Discord acceptance and rollout is approved. An unrecognized
 * environment is treated as live, and a mirror runtime never mutates ticket state.
 */
export function isTicketOpeningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveRuntimeEnvironment(env) === "dev" && isActivePollingMode(env);
}

/**
 * Purpose: opt in to the privileged Message Content intent. Off by default because Discord rejects
 * the whole login if it is requested before being enabled in the Developer Portal.
 */
export function isMessageContentIntentRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.DISCORD_MESSAGE_CONTENT_INTENT ?? "").trim().toLowerCase() === "true";
}
