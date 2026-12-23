-- #2216: production's "ClanNotifyConfig" was created outside the migration chain, with timestamptz timestamps and a
-- default on "updatedAt". Convert exactly that shape to the one schema.prisma declares, so the next migration
-- (20261223010000) recognizes the table. An absent table (created by the next migration) or one already in the
-- declared shape is left alone; any other shape fails and nothing is applied.
-- Instants are kept in UTC, which is how Prisma reads a timestamp column. TIMESTAMP(3) holds milliseconds; finer
-- digits are truncated, as Prisma does when it reads them, because a plain cast would round some values up.
DO $$
DECLARE
  prefix CONSTANT text := 'channelId|text|t|;clanTag|text|t|;createdAt|';
  middle CONSTANT text := ';embedEnabled|boolean|t|true;guildId|text|t|;pingEnabled|boolean|t|true;roleId|text|f|;updatedAt|';
  declared CONSTANT text := prefix || 'timestamp(3) without time zone|t|CURRENT_TIMESTAMP' || middle || 'timestamp(3) without time zone|t|';
  legacy CONSTANT text := prefix || 'timestamp with time zone|t|now()' || middle || 'timestamp with time zone|t|now()';
  actual text;
BEGIN
  IF to_regclass('public."ClanNotifyConfig"') IS NULL THEN
    RETURN;
  END IF;
  LOCK TABLE public."ClanNotifyConfig" IN ACCESS EXCLUSIVE MODE;
  SELECT string_agg(format('%s|%s|%s|%s', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                           coalesce(pg_get_expr(d.adbin, d.adrelid), '')), ';' ORDER BY a.attname::text COLLATE "C")
    INTO actual
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'public."ClanNotifyConfig"'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  IF actual = declared THEN
    RETURN;
  ELSIF actual IS DISTINCT FROM legacy THEN
    RAISE EXCEPTION '#2216 normalize: ClanNotifyConfig has an unrecognized shape: %', actual;
  END IF;
  ALTER TABLE public."ClanNotifyConfig" ALTER COLUMN "createdAt" DROP DEFAULT, ALTER COLUMN "updatedAt" DROP DEFAULT;
  ALTER TABLE public."ClanNotifyConfig"
    ALTER COLUMN "createdAt" TYPE TIMESTAMP(3) USING date_trunc('milliseconds', "createdAt" AT TIME ZONE 'UTC'),
    ALTER COLUMN "updatedAt" TYPE TIMESTAMP(3) USING date_trunc('milliseconds', "updatedAt" AT TIME ZONE 'UTC');
  ALTER TABLE public."ClanNotifyConfig" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
END $$;
