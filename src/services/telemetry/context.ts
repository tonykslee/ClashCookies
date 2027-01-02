import { AsyncLocalStorage } from "node:async_hooks";

export type TelemetryCommandContext = {
  runId: string;
  guildId: string;
  userId: string;
  commandName: string;
  subcommand: string;
  interactionId: string;
  /** Set by a command that caught its own error and answered with an error message. */
  answeredWithError?: boolean;
};

const telemetryContextStorage = new AsyncLocalStorage<TelemetryCommandContext>();

/** Purpose: execute a callback with command telemetry context bound via AsyncLocalStorage. */
export async function runWithTelemetryContext<T>(
  context: TelemetryCommandContext,
  run: () => Promise<T>
): Promise<T> {
  return telemetryContextStorage.run(context, run);
}

/** Purpose: count this run as failed although the handler returns normally. Does nothing outside a command. */
export function markCommandAnsweredWithError(): void {
  const context = telemetryContextStorage.getStore();
  if (context) context.answeredWithError = true;
}

/** Purpose: get the current command telemetry context when one is active. */
export function getTelemetryContext(): TelemetryCommandContext | null {
  return telemetryContextStorage.getStore() ?? null;
}
