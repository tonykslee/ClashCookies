/** Purpose: single gate for whether this runtime may open, claim or recover tickets. */
import { isActivePollingMode, resolveRuntimeEnvironment } from "../PollingModeService";

/**
 * Purpose: allow tickets in active local development, and in active production only when
 * `NATIVE_TICKETS_PRODUCTION_ENABLED` is `true`. Off by default. Staging and unrecognized
 * environments stay off, and a mirror runtime never mutates ticket state.
 */
export function isTicketOpeningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isActivePollingMode(env)) return false;
  const runtime = resolveRuntimeEnvironment(env);
  if (runtime === "dev") return true;
  return runtime === "prod" && isTrue(env.NATIVE_TICKETS_PRODUCTION_ENABLED);
}

/**
 * Purpose: opt in to the privileged Message Content intent. Off by default because Discord rejects
 * the whole login if it is requested before being enabled in the Developer Portal.
 */
export function isMessageContentIntentRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTrue(env.DISCORD_MESSAGE_CONTENT_INTENT);
}

/** Purpose: treat only an explicit `true` as switching something on. */
function isTrue(value: string | undefined): boolean {
  return String(value ?? "").trim().toLowerCase() === "true";
}
