"""Cross-store contribution and screenshot lifecycle regression tests."""

import io
import json
import multiprocessing
import os
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from PIL import Image

from app import CREATE_PATH, ResearchService, ResearchStore
from evidence import EvidenceStore
from lifecycle import CrossProcessLock
from test_app import ORIGIN, KEY, payload
from test_evidence import DELETE_TOKEN, SECRET, image_bytes


def _hold_lock(path, active, overlap, entered):
    lock = CrossProcessLock(path)
    with lock.hold():
        with active.get_lock(), overlap.get_lock():
            if active.value:
                overlap.value = 1
            active.value += 1
        entered.set()
        import time
        time.sleep(0.12)
        with active.get_lock():
            active.value -= 1


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.db = self.root / "research.sqlite3"
        self.lock_path = self.root / "private-control" / "lifecycle.lock"
        self.research = ResearchStore(
            self.db,
            self.root / "tombstones.log",
            tombstone_witness_path=self.root / "control" / "ledger.sha256",
            lifecycle_lock=CrossProcessLock(self.lock_path),
        )
        self.evidence = EvidenceStore(
            self.root / "evidence.sqlite3",
            self.root / "private-evidence",
            dedupe_secret=SECRET,
            receipt_verifier=self.research.verify_receipt,
            measurement_lookup=self.research.measurement_for_receipt,
            lifecycle_lock=CrossProcessLock(self.lock_path),
        )
        self.service = ResearchService(
            self.research,
            allowed_origin=ORIGIN,
            token_secret=b"synthetic-test-secret-at-least-32-bytes",
            enabled=True,
            evidence_store=self.evidence,
        )

    def tearDown(self):
        self.temp.cleanup()

    def request(self, body, path=CREATE_PATH, key=KEY):
        encoded = json.dumps(body).encode()
        env = {
            "REQUEST_METHOD": "POST", "PATH_INFO": path, "CONTENT_LENGTH": str(len(encoded)),
            "CONTENT_TYPE": "application/json", "HTTP_ORIGIN": ORIGIN,
            "HTTP_IDEMPOTENCY_KEY": key, "REMOTE_ADDR": "127.0.0.1", "wsgi.input": io.BytesIO(encoded),
        }
        result = []
        body_bytes = b"".join(self.service(env, lambda status, headers: result.append(status)))
        return int(result[0].split(" ", 1)[0]), json.loads(body_bytes) if body_bytes else {}

    def test_receipt_delete_waits_for_private_evidence_bytes_and_retries_pending_cleanup(self):
        status, receipt = self.request(payload())
        self.assertEqual(status, 201)
        evidence_id = self.evidence.submit(receipt["receiptId"], image_bytes(), delete_token=receipt["deleteToken"])
        evidence_row = self.evidence._row(evidence_id)
        object_path = self.evidence.object_dir / evidence_row["object_key"]
        original_finish = self.evidence._finish_pending_deletion
        calls = 0

        def fail_once(identifier):
            nonlocal calls
            calls += 1
            if calls == 1:
                raise OSError("synthetic interrupted evidence cleanup")
            return original_finish(identifier)

        self.evidence._finish_pending_deletion = fail_once
        delete_path = f"{CREATE_PATH}/{receipt['receiptId']}/delete"
        self.assertEqual(self.request({"deleteToken": receipt["deleteToken"]}, path=delete_path)[0], 500)
        self.assertTrue(object_path.exists())
        self.assertTrue(self.research.verify_receipt(receipt["receiptId"], receipt["deleteToken"]))
        self.assertEqual(self.evidence._row(evidence_id)["status"], "DELETE_PENDING")

        result, deleted = self.request({"deleteToken": receipt["deleteToken"]}, path=delete_path)
        self.assertEqual(result, 200)
        self.assertTrue(deleted["activeStoreDeleted"])
        self.assertFalse(object_path.exists())
        self.assertFalse(self.research.verify_receipt(receipt["receiptId"], receipt["deleteToken"]))
        self.assertEqual(self.evidence._row(evidence_id)["status"], "WITHDRAWN")

    @unittest.skipUnless(os.name == "posix", "the cross-process flock scenario runs on POSIX Linux")
    def test_shared_lock_serializes_distinct_processes(self):
        context = multiprocessing.get_context("fork")
        active = context.Value("i", 0)
        overlap = context.Value("i", 0)
        entered = [context.Event(), context.Event()]
        workers = [context.Process(target=_hold_lock, args=(str(self.lock_path), active, overlap, event)) for event in entered]
        for process in workers:
            process.start()
        for event in entered:
            self.assertTrue(event.wait(2))
        for process in workers:
            process.join(3)
            self.assertEqual(process.exitcode, 0)
        self.assertEqual(overlap.value, 0)


if __name__ == "__main__":
    unittest.main()
