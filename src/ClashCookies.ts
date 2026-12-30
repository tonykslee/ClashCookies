import "./bootstrap/installDozzleConsole";
import { execSync } from "node:child_process";
import { Client, GatewayIntentBits, Partials } from "discord.js";
import { PlatformDiscordClient, guildRestRequest } from "./services/PlatformDiscordClient";
import { platformGuildAccess } from "./services/PlatformGuildAccess";
import { startPlatformPolicy } from "./services/platformPolicy/startPlatformPolicy";
import { setJoinedGuildSource } from "./services/GuildCollectionAccess";
import ready from "./listeners/ready";
import interactionCreate from "./listeners/interactionCreate";
import { refreshGuildWelcome, registerGuildWelcome } from "./services/GuildWelcomeService";
import { registerGuildSetupHooks } from "./commands/GuildSetup";
import messageReactionAdd from "./listeners/messageReactionAdd";
import messageReactionRemove from "./listeners/messageReactionRemove";
import messageCreate from "./listeners/messageCreate";
import messageDelete from "./listeners/messageDelete";
import guildMemberAdd from "./listeners/guildMemberAdd";
import { CoCService } from "./services/CoCService";
import {
  formatStartupLogFields,
  getDiscordRestTimeoutMsFromEnv,
  getStartupErrorDiagnostics,
  getStartupLoginRetryConfigFromEnv,
  getStartupRetryLogSummaryEveryFromEnv,
  isTransientRegistrationError,
  runWithTransientRetry,
  shouldEmitStartupRetrySummary,
} from "./services/StartupCommandRegistrationService";
import { isDiscordGatewayReady, startHealthcheckServer } from "./services/HealthcheckServer";
import { installShutdownSignalHandlers, runtimeLifecycle } from "./services/RuntimeLifecycle";
import { TelemetryIngestService } from "./services/telemetry/ingest";
import { startDuskApiServer } from "./services/api/DuskApiServer";
import { startDuskWebAccountServer } from "./services/web/DuskWebAccountServer";
import { startWeightLabWebServer } from "./services/web/WeightLabWebServer";
import { Commands } from "./Commands";
import { prisma } from "./prisma";
import "dotenv/config";
import { dozzleLog } from "./helper/dozzleLogger";
import { isMessageContentIntentRequested } from "./services/tickets/ticketAvailability";

function resolveRuntimeBuildSha(): string {
  const envSha = String(
    process.env.BUILD_SHA ?? process.env.GITHUB_SHA ?? process.env.GIT_SHA ?? "",
  ).trim();
  if (envSha) return envSha;
  try {
    return execSync("git rev-parse --short HEAD", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .replace(/\s+/g, "") || "unknown";
  } catch {
    return "unknown";
  }
}

const discordRestTimeoutMs = getDiscordRestTimeoutMsFromEnv(process.env);
const runtimeBuildSha = resolveRuntimeBuildSha();
dozzleLog.info(`[startup:discord-rest] timeout_ms=${discordRestTimeoutMs}`);
dozzleLog.info(`[startup:build] git_sha=${runtimeBuildSha} build_sha=${runtimeBuildSha}`);

const stopGuildPolicy = platformGuildAccess.start();
runtimeLifecycle.onIntakeClose("guild_policy", stopGuildPolicy);
const client: Client = new PlatformDiscordClient({
  intents: [
    GatewayIntentBits.Guilds,
    ...(process.env.DUSK_PLATFORM_OWNER_ID ? [GatewayIntentBits.DirectMessages] : []),
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    // Needed for ticket transcripts; see docs/ticket-closure.md before setting the variable.
    ...(isMessageContentIntentRequested(process.env) ? [GatewayIntentBits.MessageContent] : []),
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
  rest: {
    timeout: discordRestTimeoutMs,
    makeRequest: guildRestRequest(() => client),
  },
});

// A server in a Discord outage stays cached; only leaving removes it. Before ready the list is not known.
setJoinedGuildSource(() => (client.isReady() ? client.guilds.cache.keys() : null));

const cocService = new CoCService();

startHealthcheckServer({
  checkDatabase: async () => {
    await prisma.$queryRaw`SELECT 1`;
  },
  isDiscordReady: () => isDiscordGatewayReady(client),
  isShuttingDown: () => runtimeLifecycle.isShuttingDown(),
  isStartupComplete: () => runtimeLifecycle.isStartupComplete(),
});

// Also removes the listeners that message component collectors attach.
runtimeLifecycle.onIntakeClose("discord_events", () => {
  for (const event of [
    "interactionCreate",
    "messageCreate",
    "messageDelete",
    "messageReactionAdd",
    "messageReactionRemove",
    "guildMemberAdd",
  ]) {
    client.removeAllListeners(event);
  }
});
installShutdownSignalHandlers({
  lifecycle: runtimeLifecycle,
  cleanup: [
    { name: "telemetry_flush", run: () => TelemetryIngestService.getInstance().flush() },
    { name: "discord_client", run: () => client.destroy() },
    { name: "prisma", run: () => prisma.$disconnect() },
  ],
});

// Read-only REST API on its own listener. Does nothing unless DUSK_API_ENABLED is set.
startDuskApiServer(process.env, Commands, client);
// Website sign-in and player linking. Does nothing unless DUSK_WEB_ENABLED is set.
startDuskWebAccountServer(process.env, cocService);
startWeightLabWebServer(process.env);

// Register listeners once before login attempts.
interactionCreate(client, cocService);
messageReactionAdd(client);
messageReactionRemove(client);
messageCreate(client);
messageDelete(client);
guildMemberAdd(client);
registerGuildWelcome(client);
registerGuildSetupHooks({ turnedOn: refreshGuildWelcome });
ready(client, cocService);

async function loginWithRetry(): Promise<void> {
  const retryConfig = getStartupLoginRetryConfigFromEnv(process.env);
  const summaryEvery = getStartupRetryLogSummaryEveryFromEnv(process.env);
  const startupLoginStartMs = Date.now();
  const token = String(process.env.DISCORD_TOKEN ?? "").trim();
  const tokenPresent = token.length > 0;
  let firstFailureMs: number | null = null;
  let totalFailures = 0;
  dozzleLog.info(
    `[startup:login] start ${formatStartupLogFields({
      base_backoff_ms: retryConfig.baseBackoffMs,
      max_backoff_ms: retryConfig.maxBackoffMs,
      rest_timeout_ms: discordRestTimeoutMs,
      retry_summary_every: summaryEvery,
      token_present: tokenPresent,
    })}`
  );

  const result = await runWithTransientRetry<string>({
    execute: async () => {
      if (!token) {
        throw new Error("MISSING_DISCORD_TOKEN");
      }
      return client.login(token);
    },
    config: retryConfig,
    isTransientError: isTransientRegistrationError,
    onFailure: (context) => {
      totalFailures += 1;
      const now = Date.now();
      if (firstFailureMs === null) firstFailureMs = now;
      const diagnostics = getStartupErrorDiagnostics(context.error);
      const baseLog = formatStartupLogFields({
        attempt: context.attempt,
        backoff_ms: context.backoffMs ?? 0,
        elapsed_ms: now - startupLoginStartMs,
        next_attempt: context.willRetry ? context.attempt + 1 : 0,
        rest_timeout_ms: discordRestTimeoutMs,
        token_present: tokenPresent,
        total_failures: totalFailures,
        transient: context.transient,
        error_code: diagnostics.code,
        error_name: diagnostics.name,
        error_message: diagnostics.message,
        error_cause_code: diagnostics.causeCode,
        error_cause_name: diagnostics.causeName,
        error_cause_message: diagnostics.causeMessage,
        error_status: diagnostics.status,
        error_http_status: diagnostics.httpStatus,
        error_transient_reason: diagnostics.transientReason,
        error_stack_head: diagnostics.stackHead,
      });
      if (context.willRetry && context.backoffMs !== null) {
        dozzleLog.warn(`[startup:login] retry ${baseLog}`);
        if (shouldEmitStartupRetrySummary(totalFailures, summaryEvery)) {
          dozzleLog.warn(
            `[startup:login] retry_summary ${formatStartupLogFields({
              every: summaryEvery,
              first_failure_ms_ago: firstFailureMs === null ? 0 : now - firstFailureMs,
              last_error_code: diagnostics.code,
              last_error_name: diagnostics.name,
              last_error_reason: diagnostics.transientReason,
              retries: totalFailures,
              since_start_ms: now - startupLoginStartMs,
            })}`
          );
        }
        return;
      }

      dozzleLog.fatal(`[startup:login] fatal_non_transient ${baseLog}`);
    },
  });

  if (result.status === "success") {
    dozzleLog.info(
      `[startup:login] success ${formatStartupLogFields({
        attempts: result.attempts,
        elapsed_ms: Date.now() - startupLoginStartMs,
        total_failures: totalFailures,
      })}`
    );
    return;
  }

  process.exit(1);
}

// The platform feature policy is read before login, so nothing is served or registered without it.
void startPlatformPolicy().then((stopPlatformPolicy) => {
  runtimeLifecycle.onIntakeClose("platform_policy", stopPlatformPolicy);
  if (!runtimeLifecycle.isShuttingDown()) return loginWithRetry();
}).catch((error) => {
  // Destroying the client mid-login is part of shutdown, which owns the exit code.
  if (runtimeLifecycle.isShuttingDown()) return;
  const errorMessage = error instanceof Error ? error.message : String(error);
  dozzleLog.fatal(`[startup:login] fatal_non_transient error=${errorMessage}`);
  process.exit(1);
});
