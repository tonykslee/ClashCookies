/**
 * Guard for tests that empty real PostgreSQL tables. A target must pass both the URL check and the check of
 * the connected database itself, and every failure stops before anything destructive. Error messages never
 * contain any part of the connection string.
 */

export const DISPOSABLE_DATABASE_MARKER = "clashcookies:disposable-test-database";

/** Suites name their own dedicated database: `<base>` or `<base>_<suffix>`. */
export type DisposableDatabaseBase =
  | "heatmapref_regen_test"
  | "autorole_replay"
  | "platform_guild_test"
  | "platform_policy_test"
  | "owner_console_test"
  | "blacklist_ties_test"
  | "war_archive_reconcile_test"
  | "war_rollover_test"
  | "player_link_ownership_test"
  | "player_link_import_test"
  | "base_swap_tracking_test"
  | "fwa_war_archive_test"
  | "raid_evidence_test"
  | "base_contest_test"
  | "dusk_rep_work_crediting_test"
  | "dusk_eligibility_test"
  | "dusk_earning_test"
  | "dusk_pilot_test"
  | "dusk_market_test"
  | "dusk_market_control_test"
  | "dusk_level_present_test"
  | "dusk_guild_economy_setup_test"
  | "transfer_pilot_test"
  | "transfer_swap_test"
  | "release_note_test"
  | "violation_history_test"
  | "war_compliance_test"
  | "autorole_evidence_test"
  | "ban_evidence_test"
  | "cwl_season_test"
  | "weight_lab_reward_test"
  | "weight_lab_history_test"
  | "fwa_checklist_catchup_test"
  | "developer_api_test"
  | "layout_collection_test"
  | "layout_admin_test";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export class UnsafeTestDatabaseError extends Error {
  constructor(reason: string) {
    super(`Refusing to use this test database: ${reason}.`);
    this.name = "UnsafeTestDatabaseError";
  }
}

/** Returns the database name of an acceptable URL. */
export function assertDisposableDatabaseUrl(value: string, base: DisposableDatabaseBase = "heatmapref_regen_test"): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // The parser's own error quotes the input, so it is dropped.
    throw new UnsafeTestDatabaseError("the URL cannot be parsed");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw new UnsafeTestDatabaseError("it is not a PostgreSQL URL");
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw new UnsafeTestDatabaseError("the host is not loopback");
  // Parameters such as host or schema can redirect the connection or the reset.
  if (url.search || url.hash) throw new UnsafeTestDatabaseError("URL parameters are not allowed");
  const name = url.pathname.slice(1);
  if (!new RegExp(`^${base}(_[a-z0-9]+)?$`).test(name)) throw new UnsafeTestDatabaseError(`the database name must be ${base} or ${base}_<suffix>`);
  return name;
}

type RawClient = {
  $queryRawUnsafe(query: string): Promise<unknown>;
  $executeRawUnsafe(query: string): Promise<unknown>;
};

export type TransactionalRawClient = {
  $transaction<T>(work: (tx: RawClient) => Promise<T>): Promise<T>;
};

/**
 * Empties the named tables of the public schema, only after the connection that will run the TRUNCATE reports
 * the database named in the URL, the public schema and the marker an operator put on a disposable database.
 */
export async function resetDisposableDatabase(
  client: TransactionalRawClient,
  url: string,
  tables: readonly string[],
  base?: DisposableDatabaseBase,
): Promise<void> {
  const name = assertDisposableDatabaseUrl(url, base);
  await client.$transaction(async (tx) => {
    let rows: unknown;
    try {
      rows = await tx.$queryRawUnsafe(
        `SELECT current_database()::text AS "database", current_schema()::text AS "schema",
           shobj_description(oid, 'pg_database') AS "marker"
         FROM pg_database WHERE datname = current_database()`,
      );
    } catch {
      throw new UnsafeTestDatabaseError("the connected database could not be identified");
    }
    const identity = Array.isArray(rows) && rows.length === 1 ? (rows[0] as Record<string, unknown>) : null;
    if (!identity || identity.database !== name) throw new UnsafeTestDatabaseError("the connected database is not the one named in the URL");
    if (identity.schema !== "public") throw new UnsafeTestDatabaseError("the connected schema is not public");
    if (identity.marker !== DISPOSABLE_DATABASE_MARKER) throw new UnsafeTestDatabaseError("the database is not marked as disposable");
    // Test cleanup may cascade through append-only audit tables; skip triggers only in this guarded disposable reset.
    await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
    await tx.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((table) => `"public"."${table}"`).join(", ")} CASCADE`);
  });
}
