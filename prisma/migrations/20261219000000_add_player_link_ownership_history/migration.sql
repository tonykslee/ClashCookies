BEGIN;
SET LOCAL search_path = public;

-- No link write may fall between the baseline snapshot and trigger installation.
LOCK TABLE public."PlayerLink" IN SHARE ROW EXCLUSIVE MODE;

CREATE TYPE "PlayerLinkOwnershipEventKind" AS ENUM ('BASELINE', 'SET', 'REMOVED');

-- Holds no Discord identifiers: owners are opaque DuskIdentity references.
CREATE TABLE "PlayerLinkOwnershipEvent" (
  "id" BIGSERIAL NOT NULL,
  "playerTag" TEXT NOT NULL,
  "kind" "PlayerLinkOwnershipEventKind" NOT NULL,
  "ownerIdentityId" UUID,
  "ownerProven" BOOLEAN NOT NULL,
  "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlayerLinkOwnershipEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PlayerLinkOwnershipEvent_ownerIdentityId_fkey"
    FOREIGN KEY ("ownerIdentityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "PlayerLinkOwnershipEvent_playerTag_id_idx" ON "PlayerLinkOwnershipEvent"("playerTag", "id");
CREATE INDEX "PlayerLinkOwnershipEvent_ownerIdentityId_idx" ON "PlayerLinkOwnershipEvent"("ownerIdentityId");

CREATE TABLE "PlayerLinkOwnershipEpoch" (
  "id" SERIAL NOT NULL,
  "historyRelationOid" BIGINT NOT NULL,
  "databaseOid" BIGINT NOT NULL,
  "validFrom" TIMESTAMP(3) NOT NULL,
  "gapStartsAt" TIMESTAMP(3),
  CONSTRAINT "PlayerLinkOwnershipEpoch_pkey" PRIMARY KEY ("id")
);

CREATE FUNCTION player_link_utc_now() RETURNS TIMESTAMP(3) LANGUAGE sql VOLATILE AS $$
  SELECT (clock_timestamp() AT TIME ZONE 'UTC')::TIMESTAMP(3)
$$;

-- Same shape rule as normalizeDiscordUserId in PlayerLinkService.
CREATE FUNCTION player_link_principal(raw TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN btrim(raw) ~ '^[0-9]{15,22}$' THEN btrim(raw) END
$$;

-- Mirrors isTokenOwnershipProof in PlayerLinkOwnershipService.
CREATE FUNCTION player_link_token_proof(link public."PlayerLink") RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    link."verificationStatus" = 'VERIFIED'
      AND link."verificationMethod" = 'PLAYER_API_TOKEN'
      AND link."verifiedAt" IS NOT NULL
      AND player_link_principal(link."verifiedByDiscordUserId") = player_link_principal(link."discordUserId"),
    FALSE)
$$;

-- Returns the owner's opaque identity, creating it for a principal that has none.
-- A tombstoned identity yields NULL and is never replaced while its binding exists.
CREATE FUNCTION player_link_identity(principal TEXT) RETURNS UUID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  resolved UUID;
  created UUID;
BEGIN
  IF principal IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT "identityId" INTO resolved FROM "DuskIdentityBinding" WHERE "discordUserId" = principal;
  IF resolved IS NULL THEN
    INSERT INTO "DuskIdentity" DEFAULT VALUES RETURNING "id" INTO created;
    INSERT INTO "DuskIdentityBinding" ("discordUserId", "identityId") VALUES (principal, created)
      ON CONFLICT ("discordUserId") DO NOTHING;
    SELECT "identityId" INTO resolved FROM "DuskIdentityBinding" WHERE "discordUserId" = principal;
    IF resolved IS DISTINCT FROM created THEN
      DELETE FROM "DuskIdentity" WHERE "id" = created;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM "DuskIdentityErasure" WHERE "identityId" = resolved) THEN
    RETURN NULL;
  END IF;
  RETURN resolved;
END;
$$;

CREATE FUNCTION player_link_record(
  event_kind "PlayerLinkOwnershipEventKind", tag TEXT, owner UUID, proven BOOLEAN
) RETURNS VOID LANGUAGE sql SET search_path = public AS $$
  INSERT INTO "PlayerLinkOwnershipEvent" ("playerTag", "kind", "ownerIdentityId", "ownerProven", "recordedAt")
  VALUES (tag, event_kind, owner, owner IS NOT NULL AND proven, player_link_utc_now())
$$;

CREATE FUNCTION player_link_capture_ownership() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  owner UUID;
BEGIN
  -- Removal reads no identity, so unlinking cannot fail on identity state or recreate a binding.
  IF TG_OP = 'DELETE' THEN
    PERFORM player_link_record('REMOVED', OLD."playerTag", NULL, FALSE);
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW."playerTag" = OLD."playerTag"
     AND player_link_principal(NEW."discordUserId") IS NOT DISTINCT FROM player_link_principal(OLD."discordUserId") THEN
    IF player_link_token_proof(NEW) = player_link_token_proof(OLD) THEN
      RETURN NULL;
    END IF;
    -- A trust-only change reuses the recorded identity; only acquiring an owner may create one.
    SELECT "ownerIdentityId" INTO owner FROM "PlayerLinkOwnershipEvent"
      WHERE "playerTag" = NEW."playerTag" ORDER BY "id" DESC LIMIT 1;
  ELSE
    IF TG_OP = 'UPDATE' AND NEW."playerTag" <> OLD."playerTag" THEN
      PERFORM player_link_record('REMOVED', OLD."playerTag", NULL, FALSE);
    END IF;
    owner := player_link_identity(player_link_principal(NEW."discordUserId"));
  END IF;

  PERFORM player_link_record('SET', NEW."playerTag", owner, player_link_token_proof(NEW));
  RETURN NULL;
END;
$$;

CREATE FUNCTION player_link_capture_truncate() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM player_link_record('REMOVED', "playerTag", NULL, FALSE) FROM "PlayerLink";
  RETURN NULL;
END;
$$;

-- Append-only, with one exception required by erasure: the owner reference of a
-- tombstoned identity may be cleared. The row stays, so that period reads as unknown.
CREATE FUNCTION player_link_guard_history() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_TABLE_NAME = 'PlayerLinkOwnershipEvent' AND TG_OP = 'UPDATE' THEN
    IF OLD."ownerIdentityId" IS NOT NULL AND NEW."ownerIdentityId" IS NULL
       AND to_jsonb(NEW) - 'ownerIdentityId' = to_jsonb(OLD) - 'ownerIdentityId'
       AND EXISTS (SELECT 1 FROM "DuskIdentityErasure" WHERE "identityId" = OLD."ownerIdentityId") THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'PlayerLink ownership history is append-only';
END;
$$;

CREATE FUNCTION player_link_baseline() RETURNS VOID LANGUAGE sql SET search_path = public AS $$
  SELECT player_link_record('BASELINE', l."playerTag",
      player_link_identity(player_link_principal(l."discordUserId")), player_link_token_proof(l))
  FROM "PlayerLink" l
  ORDER BY l."playerTag"
$$;

CREATE FUNCTION player_link_open_epoch(gap_starts_at TIMESTAMP(3)) RETURNS VOID LANGUAGE sql SET search_path = public AS $$
  INSERT INTO "PlayerLinkOwnershipEpoch" ("historyRelationOid", "databaseOid", "validFrom", "gapStartsAt")
  SELECT 'public."PlayerLinkOwnershipEvent"'::regclass::oid::bigint, d.oid::bigint, player_link_utc_now(), gap_starts_at
  FROM pg_database d WHERE d.datname = current_database()
$$;

-- Operator step after a restore. gap_starts_at is the restored backup's time, given with
-- its offset (for example '2026-12-18 09:00+00'); from then until this call stays unknown.
CREATE FUNCTION reopen_player_link_ownership_history(gap_starts_at TIMESTAMPTZ)
RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  gap_utc TIMESTAMP(3) := gap_starts_at AT TIME ZONE 'UTC';
BEGIN
  IF gap_utc IS NULL OR gap_utc > player_link_utc_now() THEN
    RAISE EXCEPTION 'gap_starts_at must be the past time of the restored backup';
  END IF;
  LOCK TABLE "PlayerLink" IN SHARE ROW EXCLUSIVE MODE;
  PERFORM player_link_record('REMOVED', latest."playerTag", NULL, FALSE)
  FROM (
    SELECT DISTINCT ON ("playerTag") "playerTag", "kind" FROM "PlayerLinkOwnershipEvent" ORDER BY "playerTag", "id" DESC
  ) latest
  WHERE latest."kind" <> 'REMOVED'
    AND NOT EXISTS (SELECT 1 FROM "PlayerLink" l WHERE l."playerTag" = latest."playerTag");
  PERFORM player_link_baseline();
  PERFORM player_link_open_epoch(gap_utc);
END;
$$;

SELECT player_link_baseline();
SELECT player_link_open_epoch(NULL);

CREATE TRIGGER "PlayerLink_capture_ownership"
  AFTER INSERT OR UPDATE OR DELETE ON "PlayerLink"
  FOR EACH ROW EXECUTE FUNCTION player_link_capture_ownership();
CREATE TRIGGER "PlayerLink_capture_truncate"
  BEFORE TRUNCATE ON "PlayerLink"
  FOR EACH STATEMENT EXECUTE FUNCTION player_link_capture_truncate();
CREATE TRIGGER "PlayerLinkOwnershipEvent_append_only"
  BEFORE UPDATE OR DELETE ON "PlayerLinkOwnershipEvent"
  FOR EACH ROW EXECUTE FUNCTION player_link_guard_history();
CREATE TRIGGER "PlayerLinkOwnershipEvent_no_truncate"
  BEFORE TRUNCATE ON "PlayerLinkOwnershipEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION player_link_guard_history();
CREATE TRIGGER "PlayerLinkOwnershipEpoch_append_only"
  BEFORE UPDATE OR DELETE ON "PlayerLinkOwnershipEpoch"
  FOR EACH ROW EXECUTE FUNCTION player_link_guard_history();
CREATE TRIGGER "PlayerLinkOwnershipEpoch_no_truncate"
  BEFORE TRUNCATE ON "PlayerLinkOwnershipEpoch"
  FOR EACH STATEMENT EXECUTE FUNCTION player_link_guard_history();

COMMIT;
