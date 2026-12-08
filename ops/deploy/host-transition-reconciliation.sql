-- Read-only reconciliation for a host transition (#2273), PostgreSQL 17.
--
-- Run as a database superuser with `psql -X -q -At -v ON_ERROR_STOP=1` on the
-- fenced source and on the restored target.  The two outputs must be
-- byte-identical.  The output holds object, role and privilege names, counts,
-- sequence positions and hashes.  It never holds row values, definitions,
-- settings values or password material.

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- Make textual row hashes and deparsed definitions independent of host settings.
SET LOCAL search_path = pg_catalog;
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SET LOCAL IntervalStyle = 'postgres';
SET LOCAL extra_float_digits = 1;
SET LOCAL bytea_output = 'hex';

SELECT 'section|data';
-- Exact row count and two order-independent content sums per table.
SELECT line FROM (
  SELECT format('data|%s.%s|%s|%s|%s', n.nspname, c.relname,
                (xpath('/row/c/text()', x.result))[1]::text,
                (xpath('/row/a/text()', x.result))[1]::text,
                (xpath('/row/b/text()', x.result))[1]::text) AS line
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN LATERAL (SELECT query_to_xml(format(
          'SELECT count(*) AS c,'
          ' coalesce(sum((''x'' || substr(h, 1, 16))::bit(64)::bigint::numeric), 0) AS a,'
          ' coalesce(sum((''x'' || substr(h, 17, 16))::bit(64)::bigint::numeric), 0) AS b'
          ' FROM (SELECT md5(t::text) AS h FROM ONLY %I.%I t) hashed', n.nspname, c.relname), false, true, '') AS result) x
   WHERE c.relkind = 'r' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
) lines ORDER BY line COLLATE "C";

SELECT 'section|sequences';
SELECT line FROM (
  SELECT format('sequence|%s.%s|%s|%s|%s|%s', schemaname, sequencename, coalesce(last_value::text, 'unused'), start_value, increment_by, cycle) AS line
    FROM pg_sequences
) lines ORDER BY line COLLATE "C";

SELECT 'section|migrations';
SELECT line FROM (
  SELECT format('migration|%s|%s|%s|%s', migration_name, checksum, finished_at IS NOT NULL, rolled_back_at IS NOT NULL) AS line
    FROM public._prisma_migrations
) lines ORDER BY line COLLATE "C";

SELECT 'section|schema';
SELECT line FROM (
  SELECT format('column|%s.%s|%s|%s|%s|%s|%s|%s', n.nspname, c.relname, a.attname,
                format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
                md5(coalesce(pg_get_expr(d.adbin, d.adrelid), ''))) AS line
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
     AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT format('constraint|%s|%s|%s|%s|%s', n.nspname, coalesce(c.relname, ''), k.conname, k.convalidated, k.contype)
    FROM pg_constraint k
    JOIN pg_namespace n ON n.oid = k.connamespace
    LEFT JOIN pg_class c ON c.oid = k.conrelid
   WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT format('index|%s|%s|%s|%s', n.nspname, c.relname, i.indisvalid, md5(pg_get_indexdef(i.indexrelid)))
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT format('view|%s.%s|%s', n.nspname, c.relname, md5(pg_get_viewdef(c.oid)))
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('v', 'm') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT format('function|%s.%s(%s)|%s', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), md5(pg_get_functiondef(p.oid)))
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.prokind IN ('f', 'p') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT format('trigger|%s.%s|%s|%s|%s', n.nspname, c.relname, t.tgname, t.tgenabled, md5(pg_get_triggerdef(t.oid)))
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE NOT t.tgisinternal AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT format('enum|%s.%s|%s', n.nspname, t.typname, md5(string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)))
    FROM pg_enum e
    JOIN pg_type t ON t.oid = e.enumtypid
    JOIN pg_namespace n ON n.oid = t.typnamespace
   GROUP BY n.nspname, t.typname
  UNION ALL
  SELECT format('extension|%s|%s', extname, extversion) FROM pg_extension
) lines ORDER BY line COLLATE "C";

SELECT 'section|roles';
SELECT line FROM (
  SELECT format('role|%s|%s|%s|%s|%s|%s|%s|%s|%s', rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconnlimit) AS line
    FROM pg_roles WHERE rolname !~ '^pg_'
  UNION ALL
  SELECT format('membership|%s|%s|%s|%s|%s', pg_get_userbyid(roleid), pg_get_userbyid(member), admin_option, inherit_option, set_option)
    FROM pg_auth_members WHERE pg_get_userbyid(member) !~ '^pg_'
  UNION ALL
  SELECT format('setting|%s|%s|%s', CASE WHEN s.setrole = 0 THEN 'ALL' ELSE pg_get_userbyid(s.setrole) END,
                CASE WHEN s.setdatabase = 0 THEN 'all-databases' ELSE 'this-database' END, md5(s.setconfig::text))
    FROM pg_db_role_setting s
   WHERE s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
) lines ORDER BY line COLLATE "C";

SELECT 'section|privileges';
WITH objects (kind, name, owner, acl) AS (
  SELECT 'database', 'current', datdba, coalesce(datacl, acldefault('d', datdba))
    FROM pg_database WHERE datname = current_database()
  UNION ALL
  SELECT 'schema', nspname::text, nspowner, coalesce(nspacl, acldefault('n', nspowner))
    FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
  UNION ALL
  SELECT 'relation', n.nspname || '.' || c.relname, c.relowner,
         coalesce(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT 'column', n.nspname || '.' || c.relname || '.' || a.attname, c.relowner, a.attacl
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE a.attacl IS NOT NULL AND NOT a.attisdropped AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT 'function', n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', p.proowner,
         coalesce(p.proacl, acldefault('f', p.proowner))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT 'type', n.nspname || '.' || t.typname, t.typowner, coalesce(t.typacl, acldefault('T', t.typowner))
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE t.typtype IN ('e', 'd') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  UNION ALL
  SELECT 'default-' || d.defaclobjtype::text, pg_get_userbyid(d.defaclrole) || '/' || coalesce(n.nspname, '*'), d.defaclrole, d.defaclacl
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
)
SELECT line FROM (
  SELECT format('owner|%s|%s|%s', kind, name, pg_get_userbyid(owner)) AS line
    FROM objects WHERE kind <> 'column' AND kind !~ '^default-'
  UNION ALL
  SELECT format('grant|%s|%s|%s|%s|%s|%s', o.kind, o.name, pg_get_userbyid(g.grantor),
                CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(g.grantee) END, g.privilege_type, g.is_grantable)
    FROM objects o CROSS JOIN LATERAL aclexplode(o.acl) g
) lines ORDER BY line COLLATE "C";

SELECT 'section|end';

COMMIT;
