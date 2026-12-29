/** One-time, operator-run compatibility import. It changes durable config only after explicit confirmation. */
import {
  DUSK_MARKET_ITEM,
  isDuskMarketPurchasingEnabled,
  resolveDuskMarketRoleId,
} from "../services/DuskMarketService";
import { getDuskMarketPurchaseControl } from "../services/DuskMarketPurchaseControl";
import { readDuskEarningControlStatus } from "../services/DuskEarningRuntimeControl";
import { findDuskEarningProgram, findDuskProactiveSwapGate, isDuskEarningRuntime, resolveDuskEarningPrograms } from "../services/DuskEarningPolicy";
import { normalizeClanTag } from "../services/PlayerLinkService";
import { findTransferPayoutProgram, isTransferAcceptEnabled } from "../services/TransferSwapState";
import { readTransferScope } from "../services/TransferHubService";
import { TRANSFER_REWARD_POLICY } from "../services/TransferSwapState";
import {
  defaultDuskGuildEconomyConfig,
  enableDuskGuildEconomyDatabaseAuthority,
  hasDuskLegacyEconomyConfig,
  seedDuskGuildEconomySettingsIfMissing,
} from "../services/DuskGuildEconomySettings";
import { prisma } from "../prisma";

const USAGE = "dusk-economy-settings migrate --actor <name> --reason <text> --confirm";
const LEGACY_GUILD_LISTS = [
  "DUSK_EARNING_RUNTIME_CONTROL_GUILDS",
  "DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS",
  "DUSK_MARKET_PURCHASE_GUILD_IDS",
  "DUSK_MARKET_TEST_GUILD_IDS",
  "DUSK_TRANSFER_ACCEPT_GUILDS",
] as const;

export type MigrationArgs = { actor: string; reason: string };

export function parseMigrationArgs(argv: readonly string[]): MigrationArgs {
  const [command, ...rest] = argv;
  if (command !== "migrate") throw new Error(USAGE);
  const values = new Map<string, string>();
  let confirmed = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!;
    if (flag === "--confirm") {
      if (confirmed) throw new Error(USAGE);
      confirmed = true;
      continue;
    }
    const value = rest[index + 1];
    if (!new Set(["--actor", "--reason"]).has(flag) || values.has(flag) || !value || value.startsWith("--")) throw new Error(USAGE);
    values.set(flag, value);
    index += 1;
  }
  const actor = values.get("--actor")?.trim();
  const reason = values.get("--reason")?.trim();
  if (!confirmed || values.size !== 2 || !actor || !reason) throw new Error(USAGE);
  return { actor, reason };
}

function validGuildId(value: string): boolean {
  return /^\d{15,22}$/.test(value);
}

function legacyGuildIds(env: NodeJS.ProcessEnv): string[] {
  const guilds = new Set<string>();
  const add = (value: string) => {
    if (!validGuildId(value)) throw new Error("legacy Dusk configuration contains a malformed guild ID; no rows were imported");
    guilds.add(value);
  };
  for (const variable of LEGACY_GUILD_LISTS) {
    for (const value of String(env[variable] ?? "").split(",").map((part) => part.trim()).filter(Boolean)) add(value);
  }
  for (const program of resolveDuskEarningPrograms(env)) add(program.guildId);
  const rawEarning = String(env.DUSK_EARNING_GUILDS ?? "");
  if (rawEarning.split(",").some((part) => part.trim() && !resolveDuskEarningPrograms({ DUSK_EARNING_GUILDS: part }).length)) throw new Error("DUSK_EARNING_GUILDS contains malformed state; no rows were imported");
  const rawProactive = String(env.DUSK_PROACTIVE_SWAP_GUILDS ?? "");
  for (const entry of rawProactive.split(",").map((part) => part.trim()).filter(Boolean)) {
    const program = resolveDuskEarningPrograms({ DUSK_PROACTIVE_SWAP_GUILDS: entry }, "DUSK_PROACTIVE_SWAP_GUILDS")[0];
    if (!program) throw new Error("DUSK_PROACTIVE_SWAP_GUILDS contains malformed state; no rows were imported");
    add(program.guildId);
  }
  for (const entry of String(env.DUSK_TRANSFER_GUILD_CLANS ?? "").split(";").map((part) => part.trim()).filter(Boolean)) {
    const [guildId, tags, ...extra] = entry.split("=");
    if (!guildId || !tags || extra.length || !validGuildId(guildId)) throw new Error("DUSK_TRANSFER_GUILD_CLANS contains malformed state; no rows were imported");
    const rawClans = tags.split(",").map((part) => part.trim());
    const clans = rawClans.map(normalizeClanTag);
    if (rawClans.some((tag) => !tag) || clans.some((tag) => !tag) || new Set(clans).size < 2 || new Set(clans).size > 12) throw new Error("DUSK_TRANSFER_GUILD_CLANS contains an invalid clan scope; no rows were imported");
    add(guildId);
  }
  for (const entry of String(env.DUSK_TRANSFER_PAYOUT_GUILDS ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const [guildId, startsAt, ...extra] = entry.split("=");
    if (!guildId || !startsAt || extra.length || !validGuildId(guildId) || !Number.isFinite(Date.parse(startsAt))) throw new Error("DUSK_TRANSFER_PAYOUT_GUILDS contains malformed state; no rows were imported");
    add(guildId);
  }
  for (const entry of String(env.DUSK_MARKET_ROLE_IDS ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const [guildId, roleId, ...extra] = entry.split(":");
    if (!guildId || !roleId || extra.length || !validGuildId(guildId) || !/^\d{15,22}$/.test(roleId)) throw new Error("DUSK_MARKET_ROLE_IDS contains malformed state; no rows were imported");
    add(guildId);
  }
  if (env.GUILD_ID) add(env.GUILD_ID.trim());
  return [...guilds].sort();
}

export async function runDuskEconomySettingsMigration(args: MigrationArgs, env: NodeJS.ProcessEnv = process.env): Promise<{ imported: number; preserved: number; paidSwapsBackfilled: number }> {
  if (!isDuskEarningRuntime(env)) throw new Error("The compatibility import may run only on the active production runtime after separate release approval.");
  const guildIds = legacyGuildIds(env);
  if (!guildIds.length) throw new Error("No configured guilds were found; database authority was not enabled.");
  // A server imported here but not recognised as legacy would already be editing durable settings.
  if (!guildIds.every((guildId) => hasDuskLegacyEconomyConfig(guildId, env))) throw new Error("legacy configuration sources disagree; no rows were imported");
  const at = new Date();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"dusk_guild_economy_authority"}))`;
    const authority = await tx.botSetting.findUnique({ where: { key: "dusk_guild_economy_authority" }, select: { key: true } });
    if (authority) throw new Error("Database authority is already recorded; the one-time compatibility import will not run again.");
    let imported = 0;
    let preserved = 0;
    let paidSwapsBackfilled = 0;
    for (const guildId of guildIds) {
      const snapshot = defaultDuskGuildEconomyConfig(guildId);
      const earningProgram = findDuskEarningProgram(guildId, env);
      const earningControl = await readDuskEarningControlStatus(guildId, env, at, tx);
      if (earningControl.reason === "state_unreadable") throw new Error(`earning control state for one configured guild is unreadable; no cutover was completed`);
      const earningEnabled = Boolean(
        earningProgram &&
          (earningControl.reason === "legacy_env" || earningControl.reason === null || earningControl.reason === "before_effective_start"),
      );
      snapshot.earning = {
        enabled: earningEnabled,
        effectiveStartsAt: earningEnabled
          ? (earningControl.effectiveStartsAt ?? earningProgram!.startsAt.toISOString())
          : earningControl.effectiveStartsAt,
      };

      const proactiveGate = findDuskProactiveSwapGate(guildId, env);
      const proactiveEnabled = Boolean(earningEnabled && proactiveGate);
      snapshot.proactiveSwap = {
        enabled: proactiveEnabled,
        effectiveStartsAt: proactiveEnabled
          ? new Date(Math.max(earningProgram!.startsAt.getTime(), proactiveGate!.startsAt.getTime())).toISOString()
          : null,
      };

      const scope = readTransferScope(guildId, env.DUSK_TRANSFER_GUILD_CLANS);
      if (scope) {
        const tracked = await tx.trackedClanGuildConfig.findMany({ where: { guildId, clanTag: { in: scope } }, select: { clanTag: true } });
        if (tracked.length !== scope.length) throw new Error("a legacy transfer scope contains a clan that is not tracked in its guild; no import was committed");
      }
      const acceptanceEnabled = isTransferAcceptEnabled(guildId, env);
      const payout = findTransferPayoutProgram(guildId, env);
      snapshot.transfer = {
        mode: scope ? (acceptanceEnabled ? "on" : "preview") : "off",
        paidEnabled: Boolean(scope && acceptanceEnabled && payout),
        clanTags: scope ?? [],
        effectiveStartsAt: scope ? at.toISOString() : null,
        paidEffectiveStartsAt: scope && acceptanceEnabled && payout ? payout.startsAt.toISOString() : null,
      };
      if (payout && acceptanceEnabled) {
        const backfill = await tx.transferSwap.updateMany({
          where: {
            guildId,
            status: { in: ["ACCEPTED", "VERIFIED"] },
            acceptedAt: { gte: payout.startsAt },
            paidRewardAtAcceptance: false,
            rewardPolicyVersion: null,
          },
          data: {
            paidRewardAtAcceptance: true,
            paidRewardStartsAt: payout.startsAt,
            rewardPolicyVersion: TRANSFER_REWARD_POLICY.version,
          },
        });
        paidSwapsBackfilled += backfill.count;
      }

      const marketControl = await getDuskMarketPurchaseControl(guildId, tx, env);
      const marketOpen = isDuskMarketPurchasingEnabled(guildId, env) && marketControl !== "closed" && marketControl !== "held" && marketControl !== "unavailable";
      const roleId = resolveDuskMarketRoleId(guildId, env);
      const marketPreview = (env.DUSK_MARKET_TEST_GUILD_IDS ?? "").split(",").some((id) => id.trim() === guildId);
      snapshot.market = {
        mode: marketOpen && roleId ? "open" : "closed",
        personalPlusOne: { enabled: Boolean(marketOpen || marketPreview), priceDuskits: DUSK_MARKET_ITEM.priceDuskits, roleId },
      };
      const { revision: _revision, updatedAt: _updatedAt, updatedBy: _updatedBy, reason: _reason, audit: _audit, ...legacySnapshot } = snapshot;
      const result = await seedDuskGuildEconomySettingsIfMissing({ guildId, snapshot: legacySnapshot, actor: args.actor, reason: `one-time legacy import: ${args.reason}`, at, tx });
      if (result === "imported") imported += 1;
      else preserved += 1;
    }
    await enableDuskGuildEconomyDatabaseAuthority({ actor: args.actor, reason: `completed one-time legacy import: ${args.reason}`, expectedImportedGuilds: guildIds, tx });
    return { imported, preserved, paidSwapsBackfilled };
  });
}

async function main(): Promise<void> {
  const result = await runDuskEconomySettingsMigration(parseMigrationArgs(process.argv.slice(2)));
  console.log(JSON.stringify({ ...result, authority: "database-v1" }, null, 2));
}

if (process.argv[1]?.match(/duskEconomySettingsMigrate\.(?:ts|js)$/)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }).finally(async () => prisma.$disconnect());
}
