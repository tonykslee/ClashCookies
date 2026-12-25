import io
import hashlib
import json
import os
import sqlite3
import contextlib
import tempfile
import threading
import unittest
from unittest.mock import patch
from datetime import datetime, timedelta, timezone
from pathlib import Path
from shutil import copyfile
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from app import CREATE_PATH, QuietRequestHandler, ResearchService, ResearchStore, TombstoneLedger, service_from_env
from wsgiref.simple_server import make_server


ORIGIN = "https://weights.duskhq.xyz"
KEY = "synthetic-idempotency-key-9c37ec50a5ea4ce58eec14dce7c9b522"


def iso(at):
    return at.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def payload(now=None, **changes):
    now = now or datetime.now(timezone.utc)
    value = {
        "schemaVersion": 2,
        "consent": True,
        "consentVersion": "weight-research-v2",
        "townHall": 19,
        "exportCapturedAt": iso(now - timedelta(minutes=20)),
        "source": {"schema": "coc-native-v1", "parser": "weight-lab-native-import-v1", "catalog": "71ed75d6d186171c79a9d9061dbd32fdc4635bea"},
        "defenses": [
            {"buildingId": 1000012, "level": 17, "count": 5, "upgrading": False},
            {"buildingId": 1000107, "level": 0, "count": 1, "upgrading": True},
        ],
        "measurement": {
            "mode": "visible",
            "visibleWeight": 177000,
            "captureAt": iso(now - timedelta(minutes=15)),
            "method": "battleDayWar",
        },
    }
    value.update(changes)
    return value


def profile_payload(now=None, **changes):
    value = payload(
        now,
        schemaVersion=3,
        consentVersion="weight-research-v3",
        source={"schema": "coc-native-v1", "parser": "weight-lab-native-import-v2", "catalog": "71ed75d6d186171c79a9d9061dbd32fdc4635bea"},
        researchProfile={
            "coverage": {
                "walls": {"present": True, "unknownRows": 0},
                "traps": {"present": True, "unknownRows": 0},
                "heroes": {"present": True, "unknownRows": 0},
                "troops": {"present": True, "unknownRows": 0},
                "siegeMachines": {"present": True, "unknownRows": 0},
                "spells": {"present": True, "unknownRows": 0},
                "pets": {"present": True, "unknownRows": 0},
                "equipment": {"present": True, "unknownRows": 0},
            },
            "rows": [
                {"category": "wall", "id": 1000010, "level": 20, "count": 150, "upgrading": False},
                {"category": "trap", "id": 12000000, "level": 14, "count": 2, "upgrading": False},
                {"category": "hero", "id": 28000000, "level": 115, "count": 1, "upgrading": False},
                {"category": "troop", "id": 4000000, "level": 14, "count": 1, "upgrading": False},
                {"category": "siegeMachine", "id": 4000051, "level": 6, "count": 1, "upgrading": False},
                {"category": "spell", "id": 26000000, "level": 14, "count": 1, "upgrading": False},
                {"category": "pet", "id": 73000000, "level": 15, "count": 1, "upgrading": False},
                {"category": "equipment", "id": 90000000, "level": 18, "count": 1, "upgrading": False},
            ],
        },
    )
    value.update(changes)
    return value


class IntakeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.db = self.root / "research.sqlite3"
        self.tombstones = self.root / "tombstones.log"
        self.witness = self.root / "control" / "ledger.sha256"
        self.secret = b"synthetic-test-secret-at-least-32-bytes"
        self.service = ResearchService(
            ResearchStore(self.db, self.tombstones, tombstone_witness_path=self.witness),
            allowed_origin=ORIGIN,
            token_secret=self.secret,
            enabled=True,
            clock=lambda: datetime.now(timezone.utc),
        )

    def tearDown(self):
        self.temp.cleanup()

    def request(self, body=None, method="POST", path="/api/research/v1/contributions", origin=ORIGIN, content_type="application/json", key=KEY, raw=None):
        encoded = raw if raw is not None else json.dumps(body).encode("utf-8")
        env = {
            "REQUEST_METHOD": method,
            "PATH_INFO": path,
            "QUERY_STRING": "",
            "CONTENT_LENGTH": str(len(encoded)),
            "CONTENT_TYPE": content_type,
            "HTTP_ORIGIN": origin,
            "HTTP_IDEMPOTENCY_KEY": key,
            "REMOTE_ADDR": "127.0.0.1",
            "wsgi.input": io.BytesIO(encoded),
        }
        status = []
        headers = []
        chunks = self.service(env, lambda result, values: (status.append(result), headers.extend(values)))
        return int(status[0].split(" ", 1)[0]), dict(headers), b"".join(chunks)

    def create(self, value=None, key=KEY):
        return self.request(value or payload(), key=key)

    def test_default_disabled_service_writes_nothing(self):
        disabled = ResearchService(ResearchStore(self.db, self.tombstones, tombstone_witness_path=self.witness), allowed_origin=ORIGIN, token_secret=self.secret)
        status, _, body = self.request_for(disabled, payload())
        self.assertEqual(status, 404)
        self.assertEqual(body, b"")
        self.assertFalse(self.db.exists())

    def test_environment_default_keeps_service_disabled(self):
        with patch.dict(os.environ, {"WEIGHT_RESEARCH_DB": str(self.db), "WEIGHT_RESEARCH_TOMBSTONES": str(self.tombstones)}, clear=True):
            service = service_from_env()
        status, _, _ = self.request_for(service, payload())
        self.assertEqual(status, 404)
        self.assertFalse(self.db.exists())
        self.assertFalse(self.tombstones.exists())

    def request_for(self, service, value):
        original = self.service
        try:
            self.service = service
            return self.request(value)
        finally:
            self.service = original

    def test_accepts_allowlisted_sample_and_returns_durable_receipt(self):
        status, headers, body = self.create()
        result = json.loads(body)
        self.assertEqual(status, 201)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertTrue(result["receiptId"])
        self.assertTrue(result["deleteToken"])
        with sqlite3.connect(self.db) as db:
            rows = db.execute("SELECT record_json, record_digest FROM contributions").fetchall()
        self.assertEqual(len(rows), 1)
        serialized, digest = rows[0]
        self.assertNotEqual(digest, hashlib.sha256(serialized.encode("utf-8")).hexdigest(), "sample dedupe digest is keyed against offline guessing")
        self.assertNotIn("tag", serialized.lower())
        self.assertNotIn("clan", serialized.lower())
        self.assertNotIn("playername", serialized.lower())
        self.assertNotIn("rawjson", serialized.lower())
        self.assertNotIn("ipaddress", serialized.lower())
        self.assertEqual(json.loads(serialized)["evidenceStatus"], "self-reported")
        self.assertEqual(json.loads(serialized)["consentVersion"], "weight-research-v2")
        self.assertEqual(self.db.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.witness.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.witness.parent.stat().st_mode & 0o777, 0o700)
        record = json.loads(serialized)
        with sqlite3.connect(self.db) as db:
            expiry = db.execute("SELECT created_at, expires_at FROM contributions").fetchone()
        created = datetime.fromisoformat(expiry[0].replace("Z", "+00:00"))
        expires = datetime.fromisoformat(expiry[1].replace("Z", "+00:00"))
        self.assertEqual(expires - created, timedelta(days=365))
        self.assertNotIn("deleteToken", record)

    def test_v3_accepts_catalog_verified_research_profile_and_persists_unknown_coverage(self):
        value = profile_payload()
        status, _, body = self.create(value)
        self.assertEqual(status, 201)
        receipt = json.loads(body)
        with sqlite3.connect(self.db) as db:
            record = json.loads(db.execute("SELECT record_json FROM contributions").fetchone()[0])
        self.assertEqual(record["schemaVersion"], 3)
        self.assertEqual(record["consentVersion"], "weight-research-v3")
        self.assertEqual(record["researchProfile"]["coverage"]["siegeMachines"], {"present": True, "unknownRows": 0})
        self.assertEqual(record["researchProfile"]["rows"][0], {"category": "equipment", "id": 90000000, "level": 18, "count": 1, "upgrading": False})
        serialized = json.dumps(record, sort_keys=True)
        for unsafe in ("tag", "clan", "playerName", "rawJson", "credential"):
            self.assertNotIn(unsafe.lower(), serialized.lower())
        self.assertTrue(receipt["receiptId"])

    def test_v3_rejects_unsupported_profile_ids_shapes_and_unverified_counts(self):
        invalid_profiles = []
        for mutate in (
            lambda profile: profile["rows"].append({"category": "troop", "id": 4999999, "level": 1, "count": 1, "upgrading": False}),
            lambda profile: profile["rows"].append({"category": "hero", "id": 28000000, "level": 115, "count": 2, "upgrading": False}),
            lambda profile: profile["rows"].append({"category": "equipment", "id": 90000000, "level": 18, "count": 1, "upgrading": False, "playerTag": "#PRIVATE"}),
            lambda profile: profile["coverage"].update({"guardians": {"present": True, "unknownRows": 0}}),
            lambda profile: profile["coverage"].update({"heroes": {"present": False, "unknownRows": 1}}),
        ):
            value = profile_payload()
            mutate(value["researchProfile"])
            invalid_profiles.append(value)
        for index, value in enumerate(invalid_profiles):
            with self.subTest(index=index):
                self.assertEqual(self.create(value, key=KEY + f"profile-invalid-{index}")[0], 400)

        over_wall_cap = profile_payload()
        over_wall_cap["researchProfile"]["rows"][0]["count"] = 351
        self.assertEqual(self.create(over_wall_cap, key=KEY + "profile-wall-cap")[0], 400)
        over_trap_cap = profile_payload()
        over_trap_cap["researchProfile"]["rows"][1]["count"] = 9
        self.assertEqual(self.create(over_trap_cap, key=KEY + "profile-trap-cap")[0], 400)

    def test_v2_receipt_contract_remains_supported_without_profile_fields(self):
        status, _, body = self.create(payload())
        self.assertEqual(status, 201)
        with sqlite3.connect(self.db) as db:
            record = json.loads(db.execute("SELECT record_json FROM contributions").fetchone()[0])
        self.assertEqual(record["schemaVersion"], 2)
        self.assertNotIn("researchProfile", record)

    def test_retries_are_idempotent_and_conflicting_replay_is_rejected(self):
        value = payload()
        status1, _, body1 = self.create(value)
        status2, _, body2 = self.create(value)
        self.assertEqual((status1, status2), (201, 200))
        self.assertEqual(json.loads(body1), json.loads(body2))
        changed = payload(measurement={
            "mode": "visible", "visibleWeight": 178000,
            "captureAt": iso(datetime.now(timezone.utc) - timedelta(minutes=15)), "method": "battleDayWar",
        })
        status3, _, _ = self.create(changed)
        self.assertEqual(status3, 409)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM contributions").fetchone()[0], 1)

    def test_canonical_defense_order_and_parser_provenance_are_allowlisted(self):
        original = payload(defenses=[
            {"buildingId": 1000012, "level": 17, "count": 2, "upgrading": False},
            {"buildingId": 1000019, "level": 18, "count": 1, "upgrading": False},
        ])
        reversed_order = payload(defenses=list(reversed(original["defenses"])))
        self.assertEqual(self.create(original)[0], 201)
        self.assertEqual(self.request(reversed_order, key=KEY + "reordered")[0], 409)
        smuggled = payload(source={"schema": "coc-native-v1", "parser": "#PLAYER-TAG", "catalog": "71ed75d6d186171c79a9d9061dbd32fdc4635bea"})
        self.assertEqual(self.request(smuggled, key=KEY + "parser-tag")[0], 400)
        unknown = payload(source={"schema": "coc-native-v1", "parser": "unknown-v99", "catalog": "71ed75d6d186171c79a9d9061dbd32fdc4635bea"})
        self.assertEqual(self.request(unknown, key=KEY + "parser-unknown")[0], 400)

    def test_canonical_duplicate_and_full_store_do_not_create_extra_rows(self):
        value = payload()
        self.assertEqual(self.create(value)[0], 201)
        self.assertEqual(self.create(value, key=KEY + "duplicate")[0], 409)
        self.service.store.max_records = 1
        second = payload(measurement={
            "mode": "visible", "visibleWeight": 178000,
            "captureAt": iso(datetime.now(timezone.utc) - timedelta(minutes=15)), "method": "battleDayWar",
        })
        self.assertEqual(self.request(second, key=KEY + "second")[0], 503)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM contributions").fetchone()[0], 1)

    def test_war_storage_is_multiplied_by_five_and_freshness_is_bounded(self):
        value = payload(measurement={
            "mode": "warStorage", "storageValue": 34000,
            "captureAt": iso(datetime.now(timezone.utc) - timedelta(minutes=15)), "method": "friendlyChallenge",
        })
        self.assertEqual(self.create(value)[0], 201)
        with sqlite3.connect(self.db) as db:
            stored = json.loads(db.execute("SELECT record_json FROM contributions").fetchone()[0])
        self.assertEqual(stored["measurement"]["visibleWeight"], 170000)
        self.assertEqual(stored["measurement"]["sourceMode"], "warStorage")
        expired = payload(measurement={
            "mode": "visible", "visibleWeight": 1,
            "captureAt": iso(datetime.now(timezone.utc) - timedelta(hours=25)), "method": "battleDayWar",
        })
        self.assertEqual(self.request(expired, key=KEY + "old")[0], 400)
        future = payload(measurement={
            "mode": "visible", "visibleWeight": 1,
            "captureAt": iso(datetime.now(timezone.utc) + timedelta(minutes=6)), "method": "battleDayWar",
        })
        self.assertEqual(self.request(future, key=KEY + "future")[0], 400)

    def test_native_export_timestamp_is_required_and_fresh(self):
        stale = payload(exportCapturedAt=iso(datetime.now(timezone.utc) - timedelta(hours=25)))
        self.assertEqual(self.request(stale, key=KEY + "old-export")[0], 400)
        future = payload(exportCapturedAt=iso(datetime.now(timezone.utc) + timedelta(minutes=6)))
        self.assertEqual(self.request(future, key=KEY + "future-export")[0], 400)
        malformed = payload(exportCapturedAt="tag-like-value")
        self.assertEqual(self.request(malformed, key=KEY + "bad-export")[0], 400)

    def test_origin_method_path_body_size_and_json_are_strict(self):
        self.assertEqual(self.request(payload(), origin="https://attacker.example")[0], 403)
        self.assertEqual(self.request(payload(), method="GET")[0], 405)
        self.assertEqual(self.request(payload(), path="/api/research/v1/other")[0], 404)
        self.assertEqual(self.request(payload(), content_type="text/plain")[0], 415)
        self.assertEqual(self.request(raw=b"{" + b" " * 70000)[0], 413)
        self.assertEqual(self.request(raw=b'{"x":1,"x":2}')[0], 400)

    def test_enabled_service_rejects_a_non_origin_config(self):
        with self.assertRaisesRegex(ValueError, "exact HTTPS origin"):
            ResearchService(self.service.store, allowed_origin="https://weights.duskhq.xyz/path", token_secret=self.secret, enabled=True)
        for invalid_origin in ("https://weights.duskhq.xyz?", "https://weights.duskhq.xyz#"):
            with self.subTest(origin=invalid_origin):
                with self.assertRaisesRegex(ValueError, "exact HTTPS origin"):
                    ResearchService(self.service.store, allowed_origin=invalid_origin, token_secret=self.secret, enabled=True)

    def test_requires_explicit_consent_and_rejects_identity_or_unknown_fields(self):
        no_consent = payload(consent=False)
        self.assertEqual(self.create(no_consent)[0], 400)
        bad_consent_version = payload(consentVersion="unreviewed-copy")
        self.assertEqual(self.request(bad_consent_version, key=KEY + "consent")[0], 400)
        bad_catalog = payload(source={"schema": "coc-native-v1", "parser": "1.0.0", "catalog": "newer-unverified-catalog"})
        self.assertEqual(self.request(bad_catalog, key=KEY + "catalog")[0], 400)
        private_field = payload(playerTag="#SYNTHETIC")
        self.assertEqual(self.request(private_field, key=KEY + "tag")[0], 400)
        float_schema = payload(schemaVersion=2.0)
        self.assertEqual(self.request(float_schema, key=KEY + "float-schema")[0], 400)
        string_schema = payload(schemaVersion="2")
        self.assertEqual(self.request(string_schema, key=KEY + "string-schema")[0], 400)

    def test_rejects_known_impossible_levels_and_aggregate_defense_caps(self):
        invalid_samples = [
            payload(defenses=[
                {"buildingId": 1000012, "level": 16, "count": 4, "upgrading": False},
                {"buildingId": 1000012, "level": 16, "count": 2, "upgrading": True},
            ]),
            payload(defenses=[{"buildingId": 1000012, "level": 18, "count": 1, "upgrading": False}]),
            payload(townHall=17, defenses=[{"buildingId": 1000012, "level": 17, "count": 1, "upgrading": False}]),
            payload(defenses=[{"buildingId": 1000107, "level": 1, "count": 3, "upgrading": False}]),
            payload(townHall=18, defenses=[{"buildingId": 1000107, "level": 0, "count": 1, "upgrading": True}]),
            payload(defenses=[{"buildingId": 1000107, "level": 2, "count": 1, "upgrading": True}]),
            payload(defenses=[{"buildingId": 1000009, "level": 20, "count": 1, "upgrading": False}]),
        ]
        for index, invalid in enumerate(invalid_samples):
            self.assertEqual(self.request(invalid, key=KEY + f"invalid{index}")[0], 400)
        self.assertFalse(self.db.exists(), "impossible samples do not create persisted research rows")

    def test_only_bounded_max_level_merge_candidates_are_accepted(self):
        candidates = payload(defenses=[
            {"buildingId": 1000009, "level": 21, "count": 2, "upgrading": False},
            {"buildingId": 1000067, "level": 7, "count": 2, "upgrading": False},
        ])
        self.assertEqual(self.create(candidates)[0], 201)
        too_many = payload(defenses=[{"buildingId": 1000009, "level": 21, "count": 3, "upgrading": False}])
        self.assertEqual(self.request(too_many, key=KEY + "too-many")[0], 400)

    def test_delete_is_token_gated_and_restored_old_backup_obeys_tombstones(self):
        _, _, created = self.create()
        receipt = json.loads(created)
        backup = self.root / "before-delete.sqlite3"
        copyfile(self.db, backup)
        path = f"/api/research/v1/contributions/{receipt['receiptId']}/delete"
        wrong = self.request({"deleteToken": "x" * 32}, path=path)
        self.assertEqual(wrong[0], 403)
        deleted = self.request({"deleteToken": receipt["deleteToken"]}, path=path)
        self.assertEqual(deleted[0], 200)
        self.assertEqual(json.loads(deleted[2]), {"deleted": True, "activeStoreDeleted": True, "backupExpiryDays": 30})
        self.assertEqual(self.request({"deleteToken": receipt["deleteToken"]}, path=path)[0], 200, "valid deletion retries are idempotent")
        self.assertEqual(self.request({"deleteToken": "x" * 32}, path=path)[0], 403, "deletion tombstone remains token-gated")
        self.assertGreaterEqual(self.tombstones.stat().st_size, 64)
        # Simulate restoring a database snapshot taken before deletion.
        copyfile(backup, self.db)
        store = ResearchStore(self.db, self.tombstones, tombstone_witness_path=self.witness)
        self.assertEqual(store.replay_tombstones(), 1)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM contributions").fetchone()[0], 0)
        self.assertEqual(self.create()[0], 400, "restored tombstones prevent replaying the deleted idempotency key")

    def test_receipt_helpers_bind_delete_token_and_return_only_active_measurement(self):
        _, _, created = self.create()
        receipt = json.loads(created)
        store = self.service.store
        self.assertTrue(store.verify_receipt(receipt["receiptId"], receipt["deleteToken"]))
        self.assertFalse(store.verify_receipt(receipt["receiptId"], "x" * 32))
        self.assertFalse(store.verify_receipt("B" * 32, receipt["deleteToken"]))
        self.assertEqual(store.measurement_for_receipt(receipt["receiptId"]), 177000)
        self.assertTrue(store.delete(receipt["receiptId"], hashlib.sha256(receipt["deleteToken"].encode("ascii")).hexdigest()))
        self.assertFalse(store.verify_receipt(receipt["receiptId"], receipt["deleteToken"]))
        self.assertIsNone(store.measurement_for_receipt(receipt["receiptId"]))

    def test_crash_after_durable_tombstone_before_sql_delete_is_replayed_after_stale_restore(self):
        _, _, created = self.create()
        receipt = json.loads(created)
        backup = self.root / "before-crash.sqlite3"
        copyfile(self.db, backup)
        row = self.service.store._connect()
        try:
            idem_hash, delete_hash = row.execute(
                "SELECT idempotency_hash, delete_token_hash FROM contributions WHERE receipt_id = ?",
                (receipt["receiptId"],),
            ).fetchone()
        finally:
            row.close()
        self.service.store.tombstones.add(receipt["receiptId"], idem_hash, delete_hash)
        # Model a crash after ledger fsync and before SQLite DELETE/commit.
        copyfile(backup, self.db)
        self.assertEqual(self.service.store.replay_tombstones(), 1)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM contributions").fetchone()[0], 0)
        self.assertEqual(self.create()[0], 400)

    def test_stale_ledger_restore_is_rejected_by_independent_head_witness(self):
        _, _, created = self.create()
        receipt = json.loads(created)
        stale_ledger = self.root / "stale-tombstones.log"
        copyfile(self.tombstones, stale_ledger)
        path = f"/api/research/v1/contributions/{receipt['receiptId']}/delete"
        self.assertEqual(self.request({"deleteToken": receipt["deleteToken"]}, path=path)[0], 200)
        copyfile(stale_ledger, self.tombstones)
        with self.assertRaisesRegex(RuntimeError, "independent head witness"):
            self.service.store.replay_tombstones()

    def test_crash_between_ledger_fsync_and_witness_update_fails_closed(self):
        _, _, created = self.create()
        receipt = json.loads(created)
        row = self.service.store._connect()
        try:
            idem_hash, delete_hash = row.execute(
                "SELECT idempotency_hash, delete_token_hash FROM contributions WHERE receipt_id = ?",
                (receipt["receiptId"],),
            ).fetchone()
        finally:
            row.close()
        with patch.object(self.service.store.tombstones, "_write_witness", side_effect=OSError("synthetic process crash")):
            with self.assertRaises(OSError):
                self.service.store.tombstones.add(receipt["receiptId"], idem_hash, delete_hash)
        with self.assertRaisesRegex(RuntimeError, "independent head witness"):
            self.service.store.replay_tombstones()
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM contributions").fetchone()[0], 1)

    def test_tombstone_initialize_does_not_replace_an_existing_witness(self):
        ledger_path = self.root / "missing-tombstones.log"
        witness_path = self.root / "independent-witness.sha256"
        witness_path.write_text("preserve-this-witness\n", encoding="ascii")
        ledger = TombstoneLedger(ledger_path, witness_path)
        with self.assertRaisesRegex(RuntimeError, "witness exists while ledger is missing"):
            ledger.initialize()
        self.assertFalse(ledger_path.exists())
        self.assertEqual(witness_path.read_text(encoding="ascii"), "preserve-this-witness\n")

    def test_empty_restored_database_fails_closed_when_only_the_witness_survives(self):
        database = self.root / "restored-empty.sqlite3"
        ledger_path = self.root / "missing-restored-ledger.log"
        witness_path = self.root / "independent-restored-witness.sha256"
        witness_path.write_text("do-not-reinitialize\n", encoding="ascii")
        store = ResearchStore(database, ledger_path, tombstone_witness_path=witness_path)
        connection = store._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            with self.assertRaisesRegex(RuntimeError, "witness exists while ledger is missing"):
                store._ensure_ledger(connection)
            connection.rollback()
        finally:
            connection.close()
        self.assertFalse(ledger_path.exists())
        self.assertEqual(witness_path.read_text(encoding="ascii"), "do-not-reinitialize\n")

    def test_research_paths_must_be_pairwise_distinct(self):
        database = self.root / "same.sqlite3"
        ledger = self.root / "ledger.log"
        witness = self.root / "witness.sha256"
        for tombstone_path, witness_path in ((database, witness), (ledger, database), (ledger, ledger)):
            with self.subTest(tombstone=tombstone_path.name, witness=witness_path.name):
                with self.assertRaisesRegex(ValueError, "distinct"):
                    ResearchStore(database, tombstone_path, tombstone_witness_path=witness_path)

    def test_deleted_receipt_requires_the_bound_delete_token(self):
        _, _, created = self.create()
        receipt = json.loads(created)
        path = f"/api/research/v1/contributions/{receipt['receiptId']}/delete"
        self.assertEqual(self.request({"deleteToken": receipt["deleteToken"]}, path=path)[0], 200)
        second_value = payload(measurement={
            "mode": "visible", "visibleWeight": 178000,
            "captureAt": iso(datetime.now(timezone.utc) - timedelta(minutes=14)), "method": "battleDayWar",
        })
        _, _, second_created = self.create(second_value, key=KEY + "second-record")
        second_receipt = json.loads(second_created)
        second_path = f"/api/research/v1/contributions/{second_receipt['receiptId']}/delete"
        self.assertEqual(self.request({"deleteToken": second_receipt["deleteToken"]}, path=second_path)[0], 200)
        self.assertEqual(self.request({"deleteToken": second_receipt["deleteToken"]}, path=path)[0], 403)

    def test_existing_store_fails_closed_if_independent_tombstone_ledger_is_missing(self):
        self.assertEqual(self.create()[0], 201)
        self.tombstones.unlink()
        with self.assertRaisesRegex(RuntimeError, "Tombstone ledger is missing"):
            self.service.store.replay_tombstones()

    def test_tombstone_ledger_has_a_hard_size_limit_and_deletion_fails_closed(self):
        import app

        _, _, created = self.create()
        receipt = json.loads(created)
        path = f"/api/research/v1/contributions/{receipt['receiptId']}/delete"
        with patch.object(app, "MAX_TOMBSTONE_BYTES", 8):
            status, _, _ = self.request({"deleteToken": receipt["deleteToken"]}, path=path)
        self.assertEqual(status, 500)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM contributions").fetchone()[0], 1)

    def test_capacity_reserves_tombstone_space_before_admitting_each_receipt(self):
        import app

        status, _, created = self.create()
        self.assertEqual(status, 201)
        receipt = json.loads(created)
        ledger_size = self.tombstones.stat().st_size
        with patch.object(app, "MAX_TOMBSTONE_BYTES", ledger_size + app.TOMBSTONE_RESERVE_BYTES_PER_ROW):
            different = payload(measurement={
                "mode": "visible", "visibleWeight": 179000,
                "captureAt": iso(datetime.now(timezone.utc) - timedelta(minutes=13)), "method": "battleDayWar",
            })
            self.assertEqual(self.create(different, key=KEY + "reserve2")[0], 503)
            path = f"/api/research/v1/contributions/{receipt['receiptId']}/delete"
            self.assertEqual(self.request({"deleteToken": receipt["deleteToken"]}, path=path)[0], 200)

    def test_sqlite_uses_secure_delete_without_wal_files(self):
        self.assertEqual(self.create()[0], 201)
        db = self.service.store._connect()
        try:
            self.assertEqual(db.execute("PRAGMA journal_mode").fetchone()[0].lower(), "delete")
            self.assertEqual(db.execute("PRAGMA secure_delete").fetchone()[0], 1)
        finally:
            db.close()
        self.assertFalse(Path(str(self.db) + "-wal").exists())
        self.assertFalse(Path(str(self.db) + "-shm").exists())

    def test_loopback_proxy_clients_do_not_share_the_per_address_bucket(self):
        for index, forwarded in enumerate(("198.51.100.11", "198.51.100.12")):
            body = json.dumps(payload(measurement={
                "mode": "visible", "visibleWeight": 177000 + index,
                "captureAt": iso(datetime.now(timezone.utc) - timedelta(minutes=15)), "method": "battleDayWar",
            })).encode()
            env = {
                "REQUEST_METHOD": "POST", "PATH_INFO": CREATE_PATH, "QUERY_STRING": "",
                "CONTENT_LENGTH": str(len(body)), "CONTENT_TYPE": "application/json", "HTTP_ORIGIN": ORIGIN,
                "HTTP_IDEMPOTENCY_KEY": KEY + forwarded.replace(".", ""), "HTTP_X_FORWARDED_FOR": forwarded,
                "REMOTE_ADDR": "127.0.0.1", "wsgi.input": io.BytesIO(body),
            }
            status = []
            self.service(env, lambda result, _: status.append(result))
            self.assertEqual(status[0][:3], "201")
        self.assertEqual(self.service.limiter.events, {}, "the loopback proxy address must not act as each user's limiter key")

    def test_trusted_proxy_uses_only_overwritten_dedicated_client_header_for_ephemeral_throttle(self):
        from app import ResearchService

        service = ResearchService(self.service.store, allowed_origin=ORIGIN, token_secret=self.secret, enabled=True, trusted_proxy_addr="172.30.0.2")
        service.limiter.limit = 1
        def proxied(key, client, spoofed):
            body = json.dumps(payload(measurement={
                "mode": "visible", "visibleWeight": 177000 + int(key[-1], 36),
                "captureAt": iso(datetime.now(timezone.utc) - timedelta(minutes=15)), "method": "battleDayWar",
            })).encode()
            env = {
                "REQUEST_METHOD": "POST", "PATH_INFO": CREATE_PATH, "QUERY_STRING": "",
                "CONTENT_LENGTH": str(len(body)), "CONTENT_TYPE": "application/json", "HTTP_ORIGIN": ORIGIN,
                "HTTP_IDEMPOTENCY_KEY": key, "HTTP_X_WEIGHT_LAB_CLIENT": client,
                "HTTP_X_FORWARDED_FOR": spoofed, "REMOTE_ADDR": "172.30.0.2", "wsgi.input": io.BytesIO(body),
            }
            status = []
            service(env, lambda result, _: status.append(result))
            return int(status[0].split(" ", 1)[0])
        self.assertEqual(proxied(KEY + "a", "198.51.100.40", "203.0.113.9"), 201)
        self.assertEqual(proxied(KEY + "b", "198.51.100.40", "203.0.113.10"), 429)
        self.assertEqual(proxied(KEY + "c", "198.51.100.41", "198.51.100.40"), 201)
        self.assertEqual(set(service.limiter.events), {"198.51.100.40", "198.51.100.41"})

    def test_trusted_proxy_requires_valid_client_header_and_ignores_forwarded_header(self):
        from app import ResearchService

        service = ResearchService(self.service.store, allowed_origin=ORIGIN, token_secret=self.secret, enabled=True, trusted_proxy_addr="172.30.0.2")
        body = json.dumps(payload()).encode()
        env = {
            "REQUEST_METHOD": "POST", "PATH_INFO": CREATE_PATH, "CONTENT_LENGTH": str(len(body)),
            "CONTENT_TYPE": "application/json", "HTTP_ORIGIN": ORIGIN, "HTTP_IDEMPOTENCY_KEY": KEY,
            "HTTP_X_FORWARDED_FOR": "198.51.100.51", "REMOTE_ADDR": "172.30.0.2", "wsgi.input": io.BytesIO(body),
        }
        statuses = []
        service(env, lambda result, _: statuses.append(result))
        self.assertTrue(statuses[0].startswith("403"))
        self.assertEqual(service.limiter.events, {})

    def test_expired_records_are_purged_and_tombstoned(self):
        self.create()
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE contributions SET expires_at = ?", ((datetime.now(timezone.utc) - timedelta(days=1)).isoformat(),))
        self.assertEqual(self.service.store.purge_expired(), 1)
        self.assertTrue(self.tombstones.exists())

    def test_rate_limiter_is_ephemeral_and_bounded(self):
        from app import EphemeralRateLimiter

        limiter = EphemeralRateLimiter(limit=2, window_seconds=10, max_clients=1)
        self.assertTrue(limiter.allow("synthetic-ip", now=10))
        self.assertTrue(limiter.allow("synthetic-ip", now=11))
        self.assertFalse(limiter.allow("synthetic-ip", now=12))
        self.assertFalse(limiter.allow("other-synthetic-ip", now=12))
        self.assertTrue(limiter.allow("synthetic-ip", now=21))

    def test_service_has_a_bounded_ephemeral_global_request_ceiling(self):
        self.service.global_limiter.limit = 1
        self.assertEqual(self.create()[0], 201)
        self.assertEqual(self.create(key=KEY + "limited")[0], 429)

    def test_malformed_tombstone_ledger_fails_closed(self):
        self.assertEqual(self.create()[0], 201)
        self.tombstones.write_text("not-a-tombstone\n", encoding="ascii")
        with self.assertRaisesRegex(RuntimeError, "Tombstone ledger is malformed"):
            self.service.store.replay_tombstones()

    def test_real_loopback_http_entrypoint_returns_receipt_and_keeps_access_logs_quiet(self):
        server = make_server("127.0.0.1", 0, self.service, handler_class=QuietRequestHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        log = io.StringIO()
        try:
            with contextlib.redirect_stderr(log):
                request = Request(
                    f"http://127.0.0.1:{server.server_port}{CREATE_PATH}",
                    data=json.dumps(payload()).encode("utf-8"),
                    headers={"Origin": ORIGIN, "Content-Type": "application/json", "Idempotency-Key": KEY},
                    method="POST",
                )
                with urlopen(request, timeout=2) as response:
                    self.assertEqual(response.status, 201)
                    self.assertTrue(json.loads(response.read())["receiptId"])
        finally:
            server.shutdown()
            thread.join(timeout=2)
            server.server_close()
        self.assertEqual(log.getvalue(), "", "default WSGI access logs must not persist paths or IP addresses")


if __name__ == "__main__":
    unittest.main()
