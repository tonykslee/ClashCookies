/**
 * Makes Discord's command lists follow the platform feature policy without a restart, and records the result for
 * each server. Only the active runtime does either. Refusing is the policy gate's job and does not wait for this.
 */
import type { Client, Guild } from "discord.js";
import { prisma } from "../prisma";
import { completeDeferredRegistration, syncPolicyGuildCommands, type GuildCommandSync } from "./AdditionalGuildCommandRegistration";
import { potionGlobalRegistrationSettings, syncGlobalUserAppCommand, syncPersonalCommands, type GlobalCommandRegistrar } from "./GlobalUserAppCommandService";
import { managedPolicy, platformPolicyUnread, policyOffersCommand, serverFeaturesOfCommand } from "./platformPolicy/activePolicy";
import { isActivePollingMode } from "./PollingModeService";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { runWithTransientRetry, isTransientRegistrationError, type RegisterGuildCommandsInput } from "./StartupCommandRegistrationService";

const TICK_MS = 5_000;
const MAX_ATTEMPTS = 5;
/** 30 s, 1, 2, 4 minutes. */
const FIRST_BACKOFF_MS = 30_000;

type Status = "waiting" | "updated" | "failed";
type Primary = {
  commands: Array<Record<string, unknown> & { name: string }>;
  applicationCommands: GlobalCommandRegistrar | undefined;
  potionGlobalRegistrationReady?: (ready: boolean) => void | Promise<void>;
};
type Options = {
  client: Pick<Client, "guilds" | "on">;
  primaryId: string;
  config: RegisterGuildCommandsInput["config"];
  primary: Primary;
  db?: Pick<typeof prisma, "platformPolicyGuild">;
  now?: () => number;
  isActive?: () => boolean;
  syncGuild?: (guild: Guild) => Promise<GuildCommandSync>;
  /** Registration that waited for a readable policy; does nothing once done. */
  completeStartup?: () => Promise<void>;
};

/** A short, fixed word for what Discord said; never the raw error. */
export function commandSyncErrorCategory(error: unknown): string {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  if (code === 50001) return "missing_access";
  if (code === 50013) return "missing_permissions";
  if (code === 30034) return "daily_limit";
  if (status === 429) return "rate_limited";
  if (typeof status === "number" && status >= 500) return "discord_unavailable";
  if (typeof code === "number") return "rejected";
  return "unreachable";
}

/**
 * The home server's list and the personal global commands, one command at a time: names the policy does not stage
 * are never touched. Returns normally when Discord has what the policy says.
 */
async function syncHomeCommands(guild: Guild, primary: Primary, config: Options["config"]): Promise<void> {
  const policy = managedPolicy();
  if (!policy) return;
  const failures: unknown[] = [];
  const logger = { info: (line: string) => console.log(line), error: (line: string) => console.error(line) };
  const account = primary.commands.find((command) => command.name === "account") ?? null;
  const potion = primary.commands.find((command) => command.name === "potion") ?? null;
  await syncPersonalCommands({
    commands: primary.applicationCommands, available: primary.commands, config, logger, throwOnError: true,
  }).catch((error) => failures.push(error));
  // `/account` is global whenever its feature is on or testing; a server copy would list it twice.
  const accountOn = policy.stages["personal-account"] !== "off";
  const accountSynced = await syncGlobalUserAppCommand({
    commands: primary.applicationCommands, name: "account", command: accountOn ? account : null, config, logger,
    throwOnError: true,
  }).then(() => true, (error) => (failures.push(error), false));
  const potionRegistration = potionGlobalRegistrationSettings();
  const potionSynced = await syncGlobalUserAppCommand({
    commands: primary.applicationCommands,
    name: "potion",
    command: potion,
    ...potionRegistration,
    config,
    logger,
    throwOnError: true,
  }).then(() => true, (error) => (failures.push(error), false));
  await primary.potionGlobalRegistrationReady?.(potionSynced);

  const result = await runWithTransientRetry({
    execute: async () => {
      const existing = await guild.commands.fetch();
      for (const command of primary.commands) {
        const registered = existing.find((entry) => entry.name === command.name);
        if (command.name === "account") {
          if (registered && accountSynced) await registered.delete();
        } else if (command.name === "potion") {
          if (registered && potionSynced) await registered.delete();
        } else if (serverFeaturesOfCommand(command.name).length) {
          const offered = policyOffersCommand(guild.id, command.name);
          if (offered && !registered) await guild.commands.create(command as never);
          if (!offered && registered) await registered.delete();
        }
      }
    },
    config: {
      baseBackoffMs: config.baseBackoffMs,
      maxBackoffMs: config.baseBackoffMs * Math.pow(2, Math.max(0, config.maxAttempts - 1)),
      maxAttempts: config.maxAttempts,
    },
    isTransientError: isTransientRegistrationError,
  });
  if (result.status === "failed") failures.push(result.error);
  if (failures.length) throw failures[0];
}

export function createPlatformPolicySync(options: Options) {
  const db = options.db ?? prisma;
  const now = options.now ?? Date.now;
  const isActive = options.isActive ?? (() => isActivePollingMode());
  const syncGuild = options.syncGuild ?? syncPolicyGuildCommands;
  const completeStartup = options.completeStartup ?? completeDeferredRegistration;
  /** The version being applied, and the servers still to do. */
  let round = 0;
  const pending = new Map<string, { attempts: number; dueAt: number }>();
  let namesRecorded = false;
  let inFlight: Promise<void> | null = null;

  /** A server in a Discord outage has no name; the recorded one is then kept. */
  const identity = (guild: Guild) => ({ name: guild.name || undefined, isPrimary: guild.id === options.primaryId, joined: true });

  /** A server's name and membership; its Discord result is left as it was. */
  async function recordServer(guild: Guild): Promise<void> {
    const seen = { ...identity(guild), updatedAt: new Date(now()) };
    await db.platformPolicyGuild.upsert({
      where: { guildId: guild.id },
      create: { guildId: guild.id, ...seen, name: seen.name ?? "", version: 0, status: "updated", attempts: 0 },
      update: seen,
    });
  }

  async function recordResult(guild: Guild, status: Status, attempts: number, errorCategory: string | null, version = round): Promise<void> {
    const state = { ...identity(guild), version, status, attempts, errorCategory, updatedAt: new Date(now()) };
    await db.platformPolicyGuild.upsert({
      where: { guildId: guild.id }, create: { guildId: guild.id, ...state, name: state.name ?? "" }, update: state,
    });
  }

  async function recordAllServers(): Promise<void> {
    const guilds = [...options.client.guilds.cache.values()];
    await db.platformPolicyGuild.updateMany({
      where: { joined: true, guildId: { notIn: guilds.map((guild) => guild.id) } },
      data: { joined: false, updatedAt: new Date(now()) },
    });
    for (const guild of guilds) await recordServer(guild);
  }

  /** One server's turn: updated, waiting for another attempt, or failed for this version. */
  async function attempt(guild: Guild, job: { attempts: number; dueAt: number }): Promise<void> {
    let result: GuildCommandSync;
    try {
      result = guild.id === options.primaryId
        ? await syncHomeCommands(guild, options.primary, options.config).then(() => ({ outcome: "updated" as const }))
        : await syncGuild(guild);
    } catch (error) {
      result = { outcome: "failed", error };
    }
    // A server that gets no commands at all has no result to claim.
    if (result.outcome === "skipped") {
      pending.delete(guild.id);
      return recordResult(guild, "updated", 0, null, 0);
    }
    if (result.outcome !== "failed") {
      pending.delete(guild.id);
      return recordResult(guild, "updated", job.attempts + 1, null);
    }
    job.attempts += 1;
    job.dueAt = now() + FIRST_BACKOFF_MS * 2 ** (job.attempts - 1);
    const givenUp = job.attempts >= MAX_ATTEMPTS;
    if (givenUp) pending.delete(guild.id);
    await recordResult(guild, givenUp ? "failed" : "waiting", job.attempts, commandSyncErrorCategory(result.error));
  }

  async function pass(): Promise<void> {
    // Registration that waited for the first read; it refuses by itself what this runtime may not register.
    if (!platformPolicyUnread()) await completeStartup();
    if (!isActive()) return;
    if (!namesRecorded) {
      await recordAllServers();
      namesRecorded = true;
    }
    if (!options.config.enabled) return;
    for (let policy = managedPolicy(); policy; policy = managedPolicy()) {
      // A newer version starts over, so the latest save wins.
      if (policy.version !== round) {
        round = policy.version;
        pending.clear();
        for (const guild of options.client.guilds.cache.values()) {
          pending.set(guild.id, { attempts: 0, dueAt: 0 });
          await recordResult(guild, "waiting", 0, null);
        }
      }
      const next = [...pending].find(([, job]) => job.dueAt <= now());
      if (!next) return;
      const guild = options.client.guilds.cache.get(next[0]);
      if (guild) await attempt(guild, next[1]);
      else pending.delete(next[0]);
    }
  }

  /** One pass at a time. Never throws. */
  function run(): Promise<void> {
    inFlight ??= pass()
      .catch(() => console.error("[platform-policy] command sync not completed"))
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  /** Joins, leaves and renames keep the recorded names right. */
  function watch(): void {
    const record = (work: () => Promise<unknown>) => {
      if (isActive()) void work().catch(() => console.error("[platform-policy] server not recorded"));
    };
    options.client.on("guildCreate", (guild) => {
      if (round) pending.set(guild.id, { attempts: 0, dueAt: 0 });
      record(() => recordServer(guild));
    });
    options.client.on("guildUpdate", (before, after) => {
      if (before.name !== after.name) record(() => recordServer(after));
    });
    options.client.on("guildDelete", (guild) => {
      pending.delete(guild.id);
      record(() => db.platformPolicyGuild.updateMany({
        where: { guildId: guild.id }, data: { joined: false, updatedAt: new Date(now()) },
      }));
    });
  }

  return { run, watch };
}

export function startPlatformPolicySync(options: Options): void {
  const sync = createPlatformPolicySync(options);
  sync.watch();
  const run = () => void runtimeLifecycle.run(sync.run);
  run();
  runtimeLifecycle.setInterval(run, TICK_MS);
}
