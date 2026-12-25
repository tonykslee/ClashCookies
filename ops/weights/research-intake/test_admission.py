"""Private, signed, lifecycle-serialized evidence admission contract tests."""

import hashlib
import hmac
import io
import json
import secrets
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import admission as admission_module
from admission import AdmissionClaimStore
from app import CREATE_PATH, INTERNAL_CLAIM_PATH, ResearchService, ResearchStore, canonical_json
from evidence import EvidenceStore
from lifecycle import CrossProcessLock
from test_app import ORIGIN, payload
from test_evidence import SECRET, image_bytes

AUTH_SECRET = b"synthetic-dusk-admission-secret-at-least-32-bytes"
TOKEN_SECRET = b"synthetic-test-secret-at-least-32-bytes"


class AdmissionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.now = datetime.now(timezone.utc).replace(microsecond=0)
        self.lock = CrossProcessLock(self.root / "control" / "lifecycle.lock")
        self.research = ResearchStore(
            self.root / "research.sqlite3",
            self.root / "tombstones.log",
            tombstone_witness_path=self.root / "control" / "ledger.sha256",
            lifecycle_lock=self.lock,
        )
        self.evidence = EvidenceStore(
            self.root / "private" / "evidence.sqlite3",
            self.root / "private" / "objects",
            dedupe_secret=SECRET,
            receipt_verifier=self.research.verify_receipt,
            measurement_lookup=self.research.measurement_for_receipt,
            lifecycle_lock=self.lock,
        )
        self.claims = AdmissionClaimStore(self.root / "control" / "claims.sqlite3", secret=AUTH_SECRET, lifecycle_lock=self.lock)
        self.service = ResearchService(
            self.research,
            allowed_origin=ORIGIN,
            token_secret=TOKEN_SECRET,
            enabled=True,
            clock=lambda: self.now,
            evidence_store=self.evidence,
            admission_enabled=True,
            admission_secret=AUTH_SECRET,
            admission_store=self.claims,
        )
        created = self.public_request(payload(self.now))
        self.receipt = created[2]
        self.evidence_id = self.evidence.submit(self.receipt["receiptId"], image_bytes(), delete_token=self.receipt["deleteToken"], now=self.now)
        self.evidence.review(self.evidence_id, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=self.now)

    def tearDown(self):
        self.temp.cleanup()

    def public_request(self, value, path=CREATE_PATH):
        encoded = json.dumps(value).encode()
        env = {
            "REQUEST_METHOD": "POST", "PATH_INFO": path, "CONTENT_LENGTH": str(len(encoded)),
            "CONTENT_TYPE": "application/json", "HTTP_ORIGIN": ORIGIN, "HTTP_IDEMPOTENCY_KEY": secrets.token_urlsafe(24),
            "REMOTE_ADDR": "127.0.0.1", "wsgi.input": io.BytesIO(encoded),
        }
        result = []
        body = b"".join(self.service(env, lambda status, headers: result.append(status)))
        return int(result[0].split(" ", 1)[0]), body, json.loads(body) if body else {}

    def request(self, receipt_id=None, evidence_id=None, key=None, *, secret=AUTH_SECRET, sign=True, timestamp=None, nonce=None, extra=None):
        value = {"receiptId": receipt_id or self.receipt["receiptId"], "evidenceId": evidence_id or self.evidence_id, "idempotencyKey": key or secrets.token_urlsafe(24)}
        value.update(extra or {})
        body = json.dumps(value, separators=(",", ":")).encode()
        stamp = str(int((timestamp or self.now).timestamp()))
        nonce = nonce or secrets.token_urlsafe(24)
        canonical = "\n".join(("v1", "weight-reward-worker", "POST", INTERNAL_CLAIM_PATH, stamp, nonce, hashlib.sha256(body).hexdigest())).encode()
        signature = hmac.new(secret, canonical, hashlib.sha256).hexdigest() if sign else "0" * 64
        env = {
            "REQUEST_METHOD": "POST", "PATH_INFO": INTERNAL_CLAIM_PATH, "QUERY_STRING": "",
            "CONTENT_LENGTH": str(len(body)), "CONTENT_TYPE": "application/json",
            "HTTP_X_DUSK_CLIENT": "weight-reward-worker", "HTTP_X_DUSK_TIMESTAMP": stamp,
            "HTTP_X_DUSK_NONCE": nonce, "HTTP_X_DUSK_SIGNATURE": signature,
            "REMOTE_ADDR": "172.30.89.9", "wsgi.input": io.BytesIO(body),
        }
        result = []
        response = b"".join(self.service(env, lambda status, headers: result.append(status)))
        return int(result[0].split(" ", 1)[0]), json.loads(response) if response else {}

    def test_missing_bad_or_stale_auth_is_rejected_before_claim_creation(self):
        self.assertEqual(self.request(sign=False)[0], 401)
        self.assertEqual(self.request(secret=b"wrong-but-long-enough-admission-secret")[0], 401)
        self.assertEqual(self.request(timestamp=self.now - timedelta(minutes=3))[0], 401)
        self.assertEqual(self.claim_count(), 0)

    def test_private_route_is_independently_default_off(self):
        self.service.admission_enabled = False
        self.assertEqual(self.request()[0], 404)
        self.assertEqual(self.claim_count(), 0)

    def test_request_cannot_include_browser_tokens_or_identity(self):
        self.assertEqual(self.request(extra={"deleteToken": self.receipt["deleteToken"]})[0], 400)
        self.assertEqual(self.request(extra={"playerTag": "#PRIVATE"})[0], 400)
        self.assertEqual(self.claim_count(), 0)

    def test_active_accepted_matching_evidence_returns_stable_one_time_claim(self):
        key = secrets.token_urlsafe(24)
        first_status, first = self.request(key=key)
        retry_status, retry = self.request(key=key)
        self.assertEqual(first_status, 200)
        self.assertEqual(retry_status, 200)
        self.assertEqual(first, retry)
        self.assertEqual(first["visibleWeight"], 177000)
        self.assertEqual(first["captureMethod"], "battleDayWar")
        self.assertEqual(first["submittedAt"], self.now.isoformat().replace("+00:00", "Z"))
        unsigned = {name: value for name, value in first.items() if name != "claimAttestation"}
        self.assertEqual(first["claimAttestation"], self.claims.digest("attestation", canonical_json(unsigned)))
        self.assertRegex(first["claimId"], r"^[A-Za-z0-9_-]{32}$")
        self.assertEqual(self.claim_count(), 1)
        with sqlite3.connect(self.claims.database) as db:
            expires_at = db.execute("SELECT expires_at FROM claims").fetchone()[0]
        self.assertEqual(expires_at, self.evidence.admission_metadata(self.evidence_id)["expiresAt"])

    def test_pending_is_retryable_after_staff_acceptance_without_reserving_a_claim(self):
        connection = self.evidence._connect()
        try:
            connection.execute("UPDATE evidence SET status = 'PENDING_REVIEW', reviewed_at = NULL, review_reason = NULL WHERE evidence_id = ?", (self.evidence_id,))
        finally:
            connection.close()
        key = secrets.token_urlsafe(24)
        status, pending = self.request(key=key)
        self.assertEqual(status, 202)
        self.assertEqual(pending, {"status": "pending-review"})
        self.assertEqual(self.claim_count(), 0)
        self.evidence.review(self.evidence_id, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=self.now)
        status, admitted = self.request(key=key)
        self.assertEqual(status, 200)
        self.assertEqual(admitted["visibleWeight"], 177000)
        self.assertEqual(self.claim_count(), 1)

    def test_fresh_at_submission_evidence_remains_admissible_after_delayed_staff_review(self):
        payload_value = payload(self.now)
        payload_value["measurement"]["captureAt"] = (self.now - timedelta(minutes=11)).isoformat().replace("+00:00", "Z")
        created = self.public_request(payload_value)
        receipt = created[2]
        evidence_id = self.evidence.submit(receipt["receiptId"], image_bytes(size=(129, 128)), delete_token=receipt["deleteToken"], now=self.now)
        submitted_at = self.now
        self.now += timedelta(days=2)
        self.evidence.review(evidence_id, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=self.now)
        status, claim = self.request(receipt["receiptId"], evidence_id, secrets.token_urlsafe(24))
        self.assertEqual(status, 200)
        self.assertEqual(claim["submittedAt"], submitted_at.isoformat().replace("+00:00", "Z"))
        self.assertEqual(claim["captureAt"], payload_value["measurement"]["captureAt"])

    def test_replayed_signed_nonce_is_rejected_but_fresh_nonce_recovers_same_claim(self):
        key = secrets.token_urlsafe(24)
        nonce = secrets.token_urlsafe(24)
        first_status, first = self.request(key=key, nonce=nonce)
        replay_status, _ = self.request(key=key, nonce=nonce)
        retry_status, retry = self.request(key=key, nonce=secrets.token_urlsafe(24))
        self.assertEqual(first_status, 200)
        self.assertEqual(replay_status, 409)
        self.assertEqual(retry_status, 200)
        self.assertEqual(first, retry)
        self.assertEqual(self.claim_count(), 1)

    def test_concurrent_replay_of_one_signed_nonce_has_one_winner(self):
        key = secrets.token_urlsafe(24)
        nonce = secrets.token_urlsafe(24)
        barrier = threading.Barrier(2)

        def claim():
            barrier.wait()
            return self.request(key=key, nonce=nonce)[0]

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(claim) for _ in range(2)]
            statuses = sorted(future.result(timeout=5) for future in futures)
        self.assertEqual(statuses, [200, 409])
        fresh_retry, _ = self.request(key=key, nonce=secrets.token_urlsafe(24))
        self.assertEqual(fresh_retry, 200)
        self.assertEqual(self.claim_count(), 1)

    def test_nonce_cache_stores_only_hashes_and_expires_after_signed_window(self):
        nonce = secrets.token_urlsafe(24)
        self.assertEqual(self.request(nonce=nonce)[0], 200)
        with sqlite3.connect(self.claims.database) as db:
            row = db.execute("SELECT nonce_hash, expires_at FROM nonces").fetchone()
        self.assertEqual(row[0], self.claims.digest("nonce", nonce))
        self.assertNotIn(nonce, row[0])
        self.assertEqual(row[1], (self.now + timedelta(seconds=61)).isoformat().replace("+00:00", "Z"))

    def test_expired_nonce_rows_are_pruned_on_the_next_authenticated_request(self):
        nonce = secrets.token_urlsafe(24)
        key = secrets.token_urlsafe(24)
        self.assertEqual(self.request(key=key, nonce=nonce)[0], 200)
        old_hash = self.claims.digest("nonce", nonce)
        self.now += timedelta(seconds=62)
        self.assertEqual(self.request(key=key)[0], 200)
        with sqlite3.connect(self.claims.database) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM nonces WHERE nonce_hash = ?", (old_hash,)).fetchone())

    def test_nonce_capacity_and_storage_failure_fail_closed(self):
        with patch.object(admission_module, "MAX_NONCE_ROWS", 0):
            self.assertEqual(self.request()[0], 503)
        with patch.object(self.claims, "consume_nonce", side_effect=OSError("synthetic unavailable")):
            self.assertEqual(self.request()[0], 503)
        self.assertEqual(self.claim_count(), 0)

    def test_mismatched_receipt_or_evidence_cannot_be_claimed(self):
        other = self.public_request(payload(self.now, measurement={"mode": "visible", "visibleWeight": 177001, "captureAt": (self.now - timedelta(minutes=14)).isoformat().replace("+00:00", "Z"), "method": "battleDayWar"}))[2]
        status, _ = self.request(receipt_id=other["receiptId"])
        self.assertEqual(status, 403)
        status, _ = self.request(evidence_id=secrets.token_urlsafe(24))
        self.assertEqual(status, 403)
        self.assertEqual(self.claim_count(), 0)

    def test_capture_age_is_not_rechecked_against_delayed_admission_time(self):
        self.now += timedelta(hours=25)
        status, claim = self.request()
        self.assertEqual(status, 200)
        self.assertEqual(claim["submittedAt"], (self.now - timedelta(hours=25)).isoformat().replace("+00:00", "Z"))

    def test_rejection_expiry_and_withdrawal_block_new_claims(self):
        self.evidence.withdraw(self.evidence_id, now=self.now)
        self.assertEqual(self.request()[0], 410)
        self.assertEqual(self.claim_count(), 0)

    def test_withdrawal_after_admission_blocks_reconstruction_and_new_keys(self):
        key = secrets.token_urlsafe(24)
        self.assertEqual(self.request(key=key)[0], 200)
        self.evidence.withdraw(self.evidence_id, now=self.now)
        self.assertEqual(self.request(key=key)[0], 410)
        self.assertEqual(self.request(key=secrets.token_urlsafe(24))[0], 409)
        with sqlite3.connect(self.claims.database) as db:
            row = db.execute("SELECT status, accepted_at FROM claims").fetchone()
        self.assertEqual(row, ("PURGED", None))

    def test_expired_evidence_purges_an_already_admitted_lost_response(self):
        key = secrets.token_urlsafe(24)
        self.assertEqual(self.request(key=key)[0], 200)
        self.now += timedelta(days=91)
        self.assertEqual(self.request(key=key)[0], 410)
        with sqlite3.connect(self.claims.database) as db:
            row = db.execute("SELECT status, accepted_at FROM claims").fetchone()
        self.assertEqual(row, ("PURGED", None))

    def test_rejected_and_expired_evidence_are_not_admitted(self):
        connection = self.evidence._connect()
        try:
            connection.execute("UPDATE evidence SET status = 'REJECTED' WHERE evidence_id = ?", (self.evidence_id,))
        finally:
            connection.close()
        self.assertEqual(self.request()[0], 403)
        connection = self.evidence._connect()
        try:
            connection.execute("UPDATE evidence SET status = 'ACCEPTED', expires_at = ? WHERE evidence_id = ?", ((self.now - timedelta(seconds=1)).isoformat().replace("+00:00", "Z"), self.evidence_id))
        finally:
            connection.close()
        self.assertEqual(self.request(key=secrets.token_urlsafe(24))[0], 410)
        self.assertEqual(self.claim_count(), 0)

    def test_lost_response_retry_is_idempotent_until_deletion_then_fails_closed(self):
        key = secrets.token_urlsafe(24)
        _, original = self.request(key=key)
        _, retry = self.request(key=key)
        self.assertEqual(original, retry)
        self.assertEqual(self.request(key=secrets.token_urlsafe(24))[0], 409)
        delete_path = f"{CREATE_PATH}/{self.receipt['receiptId']}/delete"
        self.assertEqual(self.public_request({"deleteToken": self.receipt["deleteToken"]}, path=delete_path)[0], 200)
        status, body = self.request(key=key)
        self.assertEqual(status, 410)
        self.assertNotIn("claimId", body)
        self.assertEqual(self.claim_count(), 1)
        self.assertFalse(list(self.evidence.object_dir.glob("*")))
        self.assertIsNone(self.research.measurement_for_receipt(self.receipt["receiptId"]))
        with sqlite3.connect(self.claims.database) as db:
            row = db.execute("SELECT status, accepted_at, receipt_hash, evidence_hash, idempotency_hash, claim_id, expires_at FROM claims").fetchone()
        self.assertEqual(row[0:2], ("PURGED", None))
        self.assertNotIn(self.receipt["receiptId"], repr(row))
        self.assertNotIn(self.evidence_id, repr(row))
        self.assertNotIn("177000", repr(row))

    def test_new_claim_after_receipt_deletion_is_denied(self):
        path = f"{CREATE_PATH}/{self.receipt['receiptId']}/delete"
        self.assertEqual(self.public_request({"deleteToken": self.receipt["deleteToken"]}, path=path)[0], 200)
        self.assertEqual(self.request(key=secrets.token_urlsafe(24))[0], 410)
        self.assertEqual(self.claim_count(), 0)

    def test_concurrent_claim_and_delete_are_serialized_by_the_shared_lifecycle_lock(self):
        barrier = threading.Barrier(2)
        delete_path = f"{CREATE_PATH}/{self.receipt['receiptId']}/delete"

        def claim():
            barrier.wait()
            return self.request(key=secrets.token_urlsafe(24))[0]

        def delete():
            barrier.wait()
            return self.public_request({"deleteToken": self.receipt["deleteToken"]}, path=delete_path)[0]

        with ThreadPoolExecutor(max_workers=2) as pool:
            claim_result = pool.submit(claim)
            delete_result = pool.submit(delete)
            claim_status = claim_result.result(timeout=5)
            delete_status = delete_result.result(timeout=5)
        self.assertEqual(delete_status, 200)
        self.assertIn(claim_status, (200, 410))
        self.assertIsNone(self.research.measurement_for_receipt(self.receipt["receiptId"]))
        self.assertFalse(list(self.evidence.object_dir.glob("*")))
        self.assertEqual(self.claim_count(), 1 if claim_status == 200 else 0)

    def claim_count(self):
        with sqlite3.connect(self.claims.database) as db:
            return db.execute("SELECT count(*) FROM claims").fetchone()[0]


if __name__ == "__main__":
    unittest.main()
