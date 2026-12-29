-- Least-privilege PostgreSQL role for the Dusk owner console (docs/runbooks/owner-console.md).
-- Applied by hand, only after the owner approves, by a role that may create roles and grant on these tables.
-- It is not a Prisma migration. Run it after the platform policy migrations; running it again is safe.
-- It sets no password: the role cannot sign in until one is set separately.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dusk_owner_console') THEN
    CREATE ROLE dusk_owner_console;
  END IF;
  ALTER ROLE dusk_owner_console LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO dusk_owner_console', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO dusk_owner_console;

REVOKE ALL ON TABLE public."PlatformPolicyState", public."PlatformPolicyChange", public."PlatformPolicyRuntime",
  public."PlatformPolicyGuild", public."GuildClan", public."BlacklistClan" FROM dusk_owner_console;
GRANT SELECT, INSERT, UPDATE ON TABLE public."PlatformPolicyState" TO dusk_owner_console;
-- History is append-only: no UPDATE, DELETE or TRUNCATE.
GRANT SELECT, INSERT ON TABLE public."PlatformPolicyChange" TO dusk_owner_console;
GRANT SELECT ON TABLE public."PlatformPolicyRuntime" TO dusk_owner_console;
-- Server names and Discord results, written by the bot.
GRANT SELECT ON TABLE public."PlatformPolicyGuild" TO dusk_owner_console;
-- Linked clan holds: each server's clan list and the blacklist, to show them and check a decision's clan.
GRANT SELECT ON TABLE public."GuildClan", public."BlacklistClan" TO dusk_owner_console;
