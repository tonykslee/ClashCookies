-- Read-only reconciliation for a host transition (#2273).
-- Run with `psql -X -At -F, -v ON_ERROR_STOP=1` on the fenced source and the
-- restored target.  The two outputs must be byte-identical.  It reports table
-- names, row counts, sequence positions and migration history, never row data.
SELECT 'table', table_schema || '.' || table_name,
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text
  FROM information_schema.tables
 WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
 ORDER BY 2 COLLATE "C";

SELECT 'sequence', schemaname || '.' || sequencename, COALESCE(last_value::text, 'unused')
  FROM pg_sequences
 ORDER BY 2 COLLATE "C";

SELECT 'migration', migration_name, checksum, (finished_at IS NOT NULL)::text, (rolled_back_at IS NOT NULL)::text
  FROM _prisma_migrations
 ORDER BY migration_name COLLATE "C", checksum COLLATE "C";
