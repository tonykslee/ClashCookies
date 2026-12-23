"""Read-only checks that a database can accept specific pending migrations (#2216).

A guarded migration refuses an unexpected schema, but the receiver runs migrations after it has stopped the
incumbent, so that refusal is an outage. These checks repeat each guard's preconditions as plain reads, and the
launcher runs them inside the still-running incumbent container before it authorizes anything.

The expected shapes are copies of the constants in the frozen migration files; tests keep the two identical and
require an entry in GUARDED for every newer migration that can RAISE EXCEPTION.
"""

from __future__ import annotations

import json
import re

NORMALIZE = "20261223005000_normalize_legacy_clan_notify_config_timestamps"
REPAIR = "20261223010000_repair_missing_schema_objects_2216"
ROSTER_WEIGHT = "20261223020000_add_roster_maximum_weight"
GUARDED = (NORMALIZE, REPAIR, ROSTER_WEIGHT)

_NOTIFY = 'public."ClanNotifyConfig"'
_SHAPE = ("channelId|text|t|;clanTag|text|t|;createdAt|{created};embedEnabled|boolean|t|true;guildId|text|t|;"
          "pingEnabled|boolean|t|true;roleId|text|f|;updatedAt|{updated}")
DECLARED = _SHAPE.format(created="timestamp(3) without time zone|t|CURRENT_TIMESTAMP", updated="timestamp(3) without time zone|t|")
LEGACY = _SHAPE.format(created="timestamp with time zone|t|now()", updated="timestamp with time zone|t|now()")
INDEXES = {
    "ClanNotifyConfig_guildId_idx": ("ClanNotifyConfig",
        'CREATE INDEX "ClanNotifyConfig_guildId_idx" ON public."ClanNotifyConfig" USING btree ("guildId")'),
    "ClanNotifyConfig_guildId_clanTag_key": ("ClanNotifyConfig",
        'CREATE UNIQUE INDEX "ClanNotifyConfig_guildId_clanTag_key" ON public."ClanNotifyConfig" USING btree ("guildId", "clanTag")'),
    "DuskLedgerEntry_walletId_sourceEventType_sourceEventId_bene_idx": ("DuskLedgerEntry",
        'CREATE INDEX "DuskLedgerEntry_walletId_sourceEventType_sourceEventId_bene_idx" ON public."DuskLedgerEntry" USING btree ("walletId", "sourceEventType", "sourceEventId", "beneficiaryIdentityId")'),
    "DuskLedgerReversalResolution_resolutionEntryId_guildId_wall_key": ("DuskLedgerReversalResolution",
        'CREATE UNIQUE INDEX "DuskLedgerReversalResolution_resolutionEntryId_guildId_wall_key" ON public."DuskLedgerReversalResolution" USING btree ("resolutionEntryId", "guildId", "walletId")'),
    "DuskLedgerSourceEvent_createdAt_idx": ("DuskLedgerSourceEvent",
        'CREATE INDEX "DuskLedgerSourceEvent_createdAt_idx" ON public."DuskLedgerSourceEvent" USING btree ("createdAt")'),
}
FOREIGN_KEY = "HomeAwaySyncAlertDelivery_alertScheduleId_fkey"
FOREIGN_KEY_DEFINITION = 'FOREIGN KEY ("alertScheduleId") REFERENCES "HomeAwaySyncAlertSchedule"(id) ON UPDATE CASCADE ON DELETE CASCADE'

_COLUMNS = f"""SELECT coalesce(string_agg(format('%s|%s|%s|%s', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
    coalesce(pg_get_expr(d.adbin, d.adrelid), '')), ';' ORDER BY a.attname::text COLLATE "C"), '') AS shape
  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE a.attrelid = to_regclass('{_NOTIFY}') AND a.attnum > 0 AND NOT a.attisdropped"""


def _missing(tables: list[str]) -> str:
    values = ", ".join(f"('{name}')" for name in tables)
    return f"""SELECT format('table %s is missing', name) AS problem FROM (VALUES {values}) AS t(name)
 WHERE to_regclass(format('public.%I', name)) IS NULL"""


def checks(pending: list[str]) -> list[tuple[str | None, str]]:
    """(table that must exist or None, SELECT returning one `problem` per row) for the guarded pending migrations.

    Migrations run in order, so the repair may meet the legacy shape only when the normalization runs before it.
    """
    selected = set(pending) & set(GUARDED)
    result: list[tuple[str | None, str]] = []
    if selected & {NORMALIZE, REPAIR}:
        accepted = [DECLARED] + ([LEGACY] if NORMALIZE in selected else [])
        listed = ", ".join("'" + shape + "'" for shape in accepted)
        result.append((_NOTIFY, f"""SELECT format('ClanNotifyConfig has an unsupported shape: %s', left(shape, 600)) AS problem
  FROM ({_COLUMNS}) s WHERE shape <> ALL (ARRAY[{listed}])
 UNION ALL SELECT 'ClanNotifyConfig is not an ordinary table' FROM pg_class WHERE oid = to_regclass('{_NOTIFY}') AND relkind <> 'r'"""))
    if NORMALIZE in selected:
        # PostgreSQL refuses to change the type of a column that one of these uses.
        result.append((_NOTIFY, f"""SELECT DISTINCT format('%s depends on ClanNotifyConfig.%s', d.classid::regclass, a.attname) AS problem
  FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid CROSS JOIN ({_COLUMNS}) s
 WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = to_regclass('{_NOTIFY}') AND a.attname IN ('createdAt', 'updatedAt')
   AND d.classid IN ('pg_rewrite'::regclass, 'pg_trigger'::regclass, 'pg_policy'::regclass) AND s.shape = '{LEGACY}'"""))
    if REPAIR in selected:
        result.append((None, _missing(["DuskLedgerEntry", "DuskLedgerReversalResolution", "DuskLedgerSourceEvent",
                                       "HomeAwaySyncAlertDelivery", "HomeAwaySyncAlertSchedule"])))
        values = ", ".join(f"('{name}', '{table}', '{definition}')" for name, (table, definition) in INDEXES.items())
        result.append((None, f"""SELECT format('%s exists but is not the expected usable index: %s', e.name, left(coalesce(pg_get_indexdef(i.indexrelid), 'relkind ' || c.relkind::text), 300)) AS problem
  FROM (VALUES {values}) AS e(name, table_name, definition)
  JOIN pg_class c ON c.relnamespace = 'public'::regnamespace AND c.relname = e.name
  LEFT JOIN pg_index i ON i.indexrelid = c.oid
 WHERE NOT coalesce(c.relkind = 'i' AND i.indrelid = to_regclass(format('public.%I', e.table_name))
   AND pg_get_indexdef(c.oid) = e.definition AND i.indisvalid AND i.indisready AND i.indislive, false)"""))
        result.append((None, f"""SELECT format('foreign key %s conflicts with {FOREIGN_KEY}: %s', conname, left(pg_get_constraintdef(oid), 300)) AS problem
  FROM pg_constraint WHERE conrelid = to_regclass('public."HomeAwaySyncAlertDelivery"')
   AND (conname = '{FOREIGN_KEY}') <> (contype = 'f' AND replace(pg_get_constraintdef(oid), ' NOT VALID', '') = '{FOREIGN_KEY_DEFINITION}')"""))
        result.append((_NOTIFY, f"""SELECT 'ClanNotifyConfig has duplicate guildId and clanTag rows' AS problem
 WHERE EXISTS (SELECT 1 FROM {_NOTIFY} GROUP BY "guildId", "clanTag" HAVING count(*) > 1)"""))
    if ROSTER_WEIGHT in selected:
        result.append((None, _missing(["Roster"])))
        result.append((None, """SELECT 'Roster.maximumWeight already exists' AS problem FROM pg_attribute
 WHERE attrelid = to_regclass('public."Roster"') AND attname = 'maximumWeight' AND NOT attisdropped
 UNION ALL SELECT 'Roster_weight_bounds_check already exists' FROM pg_constraint
 WHERE conrelid = to_regclass('public."Roster"') AND conname = 'Roster_weight_bounds_check'"""))
    return result


_SCRIPT = r"""const { PrismaClient } = require('@prisma/client');
const checks = __CHECKS__;
(async () => {
  const p = new PrismaClient({ log: [] });
  try {
    const result = await p.$transaction(async (t) => {
      await t.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      await t.$executeRawUnsafe("SET LOCAL statement_timeout = '10s'");
      await t.$executeRawUnsafe("SET LOCAL lock_timeout = '1s'");
      const problems = [];
      for (const [table, sql] of checks) {
        if (table !== null && !(await t.$queryRawUnsafe('SELECT to_regclass($1) IS NOT NULL AS present', table))[0].present) continue;
        for (const row of await t.$queryRawUnsafe(sql)) problems.push(row.problem);
        if (problems.length) break;
      }
      const server = (await t.$queryRawUnsafe(`SELECT current_database()::text AS database, current_schema()::text AS schema,
        COALESCE(inet_server_addr()::text, 'local') AS server_address, inet_server_port() AS server_port,
        current_setting('server_version_num') AS server_version`))[0];
      return { contract: 'clashcookies.migration-schema-preflight', version: 1, checks: checks.length, problems, server };
    }, { maxWait: 10000, timeout: 45000 });
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    process.stderr.write('schema preflight query failed: ' + String(error?.meta?.code ?? error?.code ?? 'unknown').replace(/[^A-Za-z0-9]/g, '').slice(0, 20));
    process.exitCode = 1;
  } finally {
    await p.$disconnect().catch(() => undefined);
  }
})();
"""


def script(pending: list[str]) -> str:
    """Node program for the retained runtime. It opens one READ ONLY transaction and never writes."""
    return _SCRIPT.replace("__CHECKS__", json.dumps(checks(pending)))


def parse(output: str, pending: list[str]) -> tuple[list[str], dict]:
    """(problems, observed server tuple). Anything but a complete result raises ValueError."""
    value = json.loads(output)
    if (not isinstance(value, dict) or value.get("contract") != "clashcookies.migration-schema-preflight" or value.get("version") != 1
            or value.get("checks") != len(checks(pending)) or not isinstance(value.get("server"), dict)
            or not isinstance(value.get("problems"), list) or not all(isinstance(item, str) and item for item in value["problems"])):
        raise ValueError("schema preflight result is incomplete")
    return [re.sub(r"[^\x20-\x7e]", "?", item)[:700] for item in value["problems"]], value["server"]
