/**
 * Keeps ordinary Vitest files away from any real database. Every PrismaClient they construct, directly or
 * through src/prisma, is a stand-in that rejects each operation by name and never opens a connection. A
 * PostgreSQL suite listed below gets a real client only for its own opt-in URL, and only after the database
 * behind that URL reports the disposable marker.
 */
import { DISPOSABLE_DATABASE_MARKER } from "./disposableDatabase";

/** Unreachable on purpose: overrides .env and the shell for Prisma and for any child process. */
export const BLOCKED_DATABASE_URL = "postgresql://blocked@127.0.0.1:1/unit_tests_have_no_database";

/** A new real-database suite must be added here, with the variable that opts it in. */
export const OPT_IN_SUITES: Readonly<Record<string, string>> = {
  "tests/autorole.memberState.postgres.test.ts": "AUTOROLE_PG_TEST_URL",
  "tests/rosterGuildScope.postgres.test.ts": "ROSTER_SCOPE_PG_TEST_URL",
  "tests/platformGuildAccess.postgres.test.ts": "PLATFORM_GUILD_PG_TEST_URL",
  "tests/platformPolicyStore.postgres.test.ts": "PLATFORM_POLICY_PG_TEST_URL",
  "tests/ownerConsole.postgres.test.ts": "OWNER_CONSOLE_PG_TEST_URL",
  "tests/baseContest.postgres.test.ts": "BASE_CONTEST_PG_TEST_URL",
  "tests/baseContestLaunch.postgres.test.ts": "BASE_CONTEST_LAUNCH_PG_TEST_URL",
  "tests/baseContestVoting.postgres.test.ts": "BASE_CONTEST_VOTING_PG_TEST_URL",
  "tests/raidEvidence.postgres.test.ts": "RAID_EVIDENCE_PG_TEST_URL",
  "tests/blacklistClan.postgres.test.ts": "BLACKLIST_REGISTRY_PG_TEST_URL",
  "tests/blacklistMemberTies.postgres.test.ts": "BLACKLIST_TIES_PG_TEST_URL",
  "tests/commandPermissionGuildScope.postgres.test.ts": "COMMAND_PERMISSION_SCOPE_PG_TEST_URL",
  "tests/duskEligibility.postgres.test.ts": "DUSK_ELIGIBILITY_PG_TEST_URL",
  "tests/duskEarning.postgres.test.ts": "DUSK_EARNING_PG_TEST_URL",
  "tests/duskPilot.postgres.test.ts": "DUSK_PILOT_PG_TEST_URL",
  "tests/duskMarket.postgres.test.ts": "DUSK_MARKET_PG_TEST_URL",
  "tests/duskMarketControl.postgres.test.ts": "DUSK_MARKET_CONTROL_PG_TEST_URL",
  "tests/duskGuildEconomySetup.postgres.test.ts": "DUSK_GUILD_ECONOMY_PG_TEST_URL",
  "tests/duskRepWorkCrediting.postgres.test.ts": "DUSK_REP_WORK_CREDITING_PG_TEST_URL",
  "tests/guildClanRegistry.postgres.test.ts": "GUILD_CLAN_PG_TEST_URL",
  "tests/guildSetup.postgres.test.ts": "GUILD_SETUP_PG_TEST_URL",
  "tests/guildShop.postgres.test.ts": "GUILD_SHOP_PG_TEST_URL",
  "tests/duskShopRewards.postgres.test.ts": "DUSK_SHOP_REWARDS_PG_TEST_URL",
  "tests/duskRewardGrants.postgres.test.ts": "DUSK_REWARD_GRANTS_PG_TEST_URL",
  "tests/duskCleanNickname.postgres.test.ts": "DUSK_CLEAN_NICKNAME_PG_TEST_URL",
  "tests/duskSponsorship.postgres.test.ts": "DUSK_SPONSORSHIP_PG_TEST_URL",
  "tests/fwaWarArchive.postgres.test.ts": "FWA_WAR_ARCHIVE_PG_TEST_URL",
  "tests/nativeHeatMapRefPopulation.postgres.test.ts": "HEATMAPREF_POPULATION_PG_TEST_URL",
  "tests/nativeHeatMapRefRegeneration.postgres.test.ts": "HEATMAPREF_REGEN_PG_TEST_URL",
  "tests/playerCurrent.postgres.test.ts": "PLAYER_CURRENT_PG_TEST_URL",
  "tests/weightLabHistory.postgres.test.ts": "WEIGHT_LAB_HISTORY_PG_TEST_URL",
  "tests/playerLinkOwnership.postgres.test.ts": "PLAYER_LINK_OWNERSHIP_PG_TEST_URL",
  "tests/playerLinkImport.postgres.test.ts": "PLAYER_LINK_IMPORT_PG_TEST_URL",
  "tests/trackedMessage.baseSwapConcurrency.postgres.test.ts": "BASE_SWAP_TRACKED_PG_TEST_URL",
  "tests/transferHub.postgres.test.ts": "TRANSFER_HUB_PG_TEST_URL",
  "tests/transferPilot.postgres.test.ts": "TRANSFER_PILOT_PG_TEST_URL",
  "tests/transferSwap.postgres.test.ts": "TRANSFER_SWAP_PG_TEST_URL",
  "tests/warArchiveReconciliation.postgres.integration.test.ts": "WAR_ARCHIVE_TEST_DATABASE_URL",
  "tests/warEventLog.endedWarRollover.postgres.integration.test.ts": "WAR_ROLLOVER_TEST_DATABASE_URL",
  "tests/fwaMatchChecklistExpiredRoot.postgres.test.ts": "FWA_CHECKLIST_CATCHUP_PG_TEST_URL",
  "tests/releaseAnnouncement.postgres.integration.test.ts": "RELEASE_NOTE_PG_TEST_URL",
  "tests/warPlanViolationHistory.postgres.test.ts": "VIOLATION_HISTORY_PG_TEST_URL",
  "tests/warCompliance.postgres.test.ts": "WAR_COMPLIANCE_PG_TEST_URL",
  "tests/autorole.refreshEvidence.postgres.test.ts": "AUTOROLE_EVIDENCE_PG_TEST_URL",
  "tests/ban.evidence.postgres.test.ts": "BAN_EVIDENCE_PG_TEST_URL",
  "tests/warIdAllocation.postgres.test.ts": "WAR_ID_PG_TEST_URL",
  "tests/cwlSeason.postgres.test.ts": "CWL_SEASON_PG_TEST_URL",
  "tests/cwlSeasonPublish.postgres.test.ts": "CWL_SEASON_PUBLISH_PG_TEST_URL",
  "tests/weightLabReward.postgres.test.ts": "WEIGHT_LAB_REWARD_PG_TEST_URL",
  "tests/developerApi.postgres.test.ts": "DEVELOPER_API_PG_TEST_URL",
  "tests/layoutCollection.postgres.test.ts": "LAYOUT_COLLECTION_PG_TEST_URL",
  "tests/layoutAdmin.postgres.test.ts": "LAYOUT_ADMIN_PG_TEST_URL",
};

/** A suite that also requires an enable flag stays refused until that flag is "1", matching its own skip rule. */
export const OPT_IN_FLAGS: Readonly<Record<string, string>> = {
  "tests/warArchiveReconciliation.postgres.integration.test.ts": "CC_ENABLE_WAR_ARCHIVE_POSTGRES",
};

export class UnstubbedDatabaseOperationError extends Error {
  constructor(operation: string) {
    super(
      `Unstubbed database operation in a test: ${operation}. ` +
        "Stub it; only the opt-in suites in tests/helpers/unitDatabaseGuard.ts may reach a database.",
    );
    this.name = "UnstubbedDatabaseOperationError";
  }
}

/** Lifecycle calls that run no statement, so cleanup and setup code keeps working. */
const NO_OP_METHODS = new Set(["$connect", "$disconnect", "$on", "$use"]);

/** Rejects only when awaited, like a real PrismaPromise, so an unused one is not an unhandled rejection. */
function rejectedOperation(operation: string): PromiseLike<never> {
  const reject = () => Promise.reject<never>(new UnstubbedDatabaseOperationError(operation));
  return {
    then: (onFulfilled, onRejected) => reject().then(onFulfilled, onRejected),
    catch: (onRejected: (reason: unknown) => unknown) => reject().catch(onRejected),
    finally: (onFinally: () => void) => reject().finally(onFinally),
    [Symbol.toStringTag]: "PrismaPromise",
  } as PromiseLike<never>;
}

export function createBlockedPrismaClient(): unknown {
  const node = (path: readonly string[]): unknown =>
    new Proxy(function blockedPrisma() {}, {
      get(target, property) {
        if (typeof property === "symbol" || property === "then") return Reflect.get(target, property);
        if (Object.prototype.hasOwnProperty.call(target, property) && property !== "name" && property !== "length") {
          return Reflect.get(target, property);
        }
        return node([...path, property]);
      },
      apply() {
        const method = path[path.length - 1];
        if (NO_OP_METHODS.has(method)) return Promise.resolve();
        if (method === "$extends") return node([]);
        return rejectedOperation(["prisma", ...path].join("."));
      },
    });
  return node([]);
}

type IdentityClient = {
  $queryRawUnsafe(query: string): Promise<unknown>;
  $disconnect(): Promise<void>;
};

/**
 * Returns the one URL the given test file may connect to, or null when it may connect to none. A listed
 * suite whose URL is set but cannot be verified throws, which fails the file instead of skipping it.
 * Errors never contain any part of the connection string.
 */
export async function verifyOptInDatabase(
  testPath: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  connect: (url: string) => IdentityClient,
): Promise<string | null> {
  const normalized = (testPath ?? "").replace(/\\/g, "/");
  const suite = Object.keys(OPT_IN_SUITES).find((file) => normalized.endsWith(`/${file}`));
  const variable = suite ? OPT_IN_SUITES[suite] : undefined;
  const value = variable ? env[variable] : undefined;
  if (!value) return null;
  const flag = suite ? OPT_IN_FLAGS[suite] : undefined;
  if (flag && env[flag] !== "1") return null;

  const refuse = (reason: string) => new Error(`Refusing the database in ${variable}: ${reason}.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse("the URL cannot be parsed");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw refuse("it is not a PostgreSQL URL");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw refuse("the host is not loopback");
  if (url.search || url.hash) throw refuse("URL parameters are not allowed");

  const client = connect(value);
  let rows: unknown;
  try {
    rows = await client.$queryRawUnsafe(
      `SELECT current_database()::text AS "database", shobj_description(oid, 'pg_database') AS "marker"
       FROM pg_database WHERE datname = current_database()`,
    );
  } catch {
    throw refuse("the connected database could not be identified");
  } finally {
    await client.$disconnect();
  }
  const identity = Array.isArray(rows) && rows.length === 1 ? (rows[0] as Record<string, unknown>) : null;
  if (!identity || identity.database !== url.pathname.slice(1)) throw refuse("the connected database is not the one named in the URL");
  if (identity.marker !== DISPOSABLE_DATABASE_MARKER) {
    throw refuse(`the database is not marked as disposable (COMMENT ON DATABASE ... IS '${DISPOSABLE_DATABASE_MARKER}')`);
  }
  return value;
}
