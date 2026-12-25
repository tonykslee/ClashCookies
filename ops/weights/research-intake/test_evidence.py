"""Synthetic image and private evidence lifecycle checks."""

import io
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image, PngImagePlugin

from evidence import EvidenceError, EvidenceStore, sanitize_image


RECEIPT = "A" * 32
SECRET = b"synthetic-evidence-dedupe-secret-32-bytes"
DELETE_TOKEN = "D" * 32
NOW = datetime(2026, 12, 24, 20, 0, tzinfo=timezone.utc)


def image_bytes(kind="PNG", metadata=False, size=(128, 128)):
    """Create deterministic synthetic image bytes for privacy-safe tests."""
    image = Image.new("RGB", size, (64, 32, 128))
    stream = io.BytesIO()
    options = {}
    if metadata and kind == "PNG":
        png = PngImagePlugin.PngInfo()
        png.add_text("Comment", "synthetic-private-metadata")
        options["pnginfo"] = png
    image.save(stream, format=kind, **options)
    return stream.getvalue()


def image_with_sensitive_metadata(kind):
    """Build an image with synthetic EXIF/GPS, ICC, text, and trailing-byte markers."""
    image = Image.new("RGB", (64, 48), (70, 40, 130))
    exif = Image.Exif()
    exif[0x010E] = "synthetic-private-description"
    exif[0x8825] = {1: "N", 2: (1, 2, 3), 3: "W", 4: (4, 5, 6)}
    stream = io.BytesIO()
    options = {"exif": exif.tobytes(), "icc_profile": b"synthetic-private-icc-profile"}
    if kind == "PNG":
        png = PngImagePlugin.PngInfo()
        png.add_text("Comment", "synthetic-private-text")
        options["pnginfo"] = png
    elif kind == "JPEG":
        options["comment"] = b"synthetic-private-text"
    else:
        options["xmp"] = b"synthetic-private-text"
    image.save(stream, format=kind, **options)
    return stream.getvalue() + b"synthetic-private-trailing-bytes"


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        """Create private, disposable storage paths for the evidence tests."""
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.web = self.root / "served"
        self.objects = self.root / "private" / "objects"
        self.store = EvidenceStore(
            self.root / "private" / "evidence.sqlite3",
            self.objects,
            dedupe_secret=SECRET,
            receipt_verifier=lambda receipt_id, token: bool(len(receipt_id) == 32 and token == DELETE_TOKEN),
            measurement_lookup=lambda _receipt_id: 177000,
            web_roots=(self.web,),
        )

    def submit(self, receipt_id, raw, now=NOW, delete_token=DELETE_TOKEN):
        return self.store.submit(receipt_id, raw, delete_token=delete_token, now=now)

    def tearDown(self):
        """Remove temporary database and generated image objects."""
        self.temp.cleanup()

    def test_sanitizer_accepts_only_static_supported_images_and_strips_metadata(self):
        raw = image_bytes(metadata=True)
        clean, mime, suffix, dimensions = sanitize_image(raw)
        with Image.open(io.BytesIO(clean)) as image:
            self.assertNotIn("Comment", image.info)
            self.assertNotIn("synthetic-private-metadata", str(image.info))
        self.assertEqual((mime, suffix, dimensions), ("image/png", ".png", (128, 128)))
        for kind, expected in (("JPEG", "image/jpeg"), ("WEBP", "image/webp")):
            clean, mime, _, _ = sanitize_image(image_bytes(kind))
            self.assertEqual(mime, expected)
            self.assertLessEqual(len(clean), 5 * 1024 * 1024)
        for invalid in (b"not an image", b"", b"x" * (5 * 1024 * 1024 + 1)):
            with self.subTest(length=len(invalid)), self.assertRaises(EvidenceError):
                sanitize_image(invalid)

    def test_all_formats_drop_exif_gps_icc_text_and_trailing_bytes(self):
        for kind in ("PNG", "JPEG", "WEBP"):
            with self.subTest(format=kind):
                raw = image_with_sensitive_metadata(kind)
                self.assertIn(b"synthetic-private-text", raw)
                with Image.open(io.BytesIO(raw)) as source:
                    self.assertTrue(source.getexif().get_ifd(0x8825), "fixture must include a real synthetic GPS IFD")
                    self.assertEqual(source.info.get("icc_profile"), b"synthetic-private-icc-profile")
                clean, _, _, _ = sanitize_image(raw)
                for marker in (b"synthetic-private-description", b"synthetic-private-text", b"synthetic-private-icc-profile", b"synthetic-private-trailing-bytes"):
                    self.assertNotIn(marker, clean)
                with Image.open(io.BytesIO(clean)) as image:
                    self.assertFalse(image.getexif(), "the output must not carry EXIF or GPS IFDs")
                    self.assertNotIn("icc_profile", image.info)
                    self.assertNotIn("Comment", image.info)

    def test_store_is_private_deduplicated_and_pending_until_staff_accepts(self):
        evidence_id = self.submit(RECEIPT, image_bytes(), now=NOW)
        with self.assertRaisesRegex(EvidenceError, "already submitted"):
            self.submit("B" * 32, image_bytes(), now=NOW)
        pending = self.store.pending()
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["evidenceId"], evidence_id)
        self.assertNotIn("objectKey", pending[0])
        self.assertEqual(self.store.read_pending(evidence_id)[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(self.store.object_dir.stat().st_mode & 0o777, 0o700)
        file_path = next(self.objects.iterdir())
        self.assertEqual(file_path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(self.store._row(evidence_id)["status"], "evidence is explicitly pending review")
        self.store.review(evidence_id, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=NOW)
        with self.assertRaisesRegex(EvidenceError, "Pending screenshot was not found"):
            self.store.read_pending(evidence_id)
        with sqlite3.connect(self.root / "private" / "evidence.sqlite3") as db:
            status, expires_at = db.execute("SELECT status, expires_at FROM evidence WHERE evidence_id=?", (evidence_id,)).fetchone()
        self.assertEqual(status, "ACCEPTED")
        self.assertEqual(expires_at, "2027-03-24T20:00:00Z")

    def test_receipt_delete_token_is_required_and_staff_weight_must_match_research_sample(self):
        with self.assertRaisesRegex(EvidenceError, "matching delete token"):
            self.submit(RECEIPT, image_bytes(), delete_token="X" * 32)
        evidence_id = self.submit(RECEIPT, image_bytes("JPEG"))
        with self.assertRaisesRegex(EvidenceError, "does not match"):
            self.store.review(evidence_id, accept=True, reason="visible_weight_and_context", observed_weight=177001, now=NOW)
        self.assertEqual(self.store._row(evidence_id)["status"], "PENDING_REVIEW")
        self.store.review(evidence_id, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=NOW)
        self.assertEqual(self.store._row(evidence_id)["status"], "ACCEPTED")

    def test_receipt_withdrawal_requires_matching_delete_token_and_removes_all_bound_evidence(self):
        pending = self.submit(RECEIPT, image_bytes(), now=NOW)
        accepted = self.submit(RECEIPT, image_bytes("JPEG"), now=NOW)
        self.store.review(accepted, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=NOW)
        foreign = self.submit("B" * 32, image_bytes("WEBP"), now=NOW)
        pending_path = self.objects / self.store._row(pending)["object_key"]
        accepted_path = self.objects / self.store._row(accepted)["object_key"]
        foreign_path = self.objects / self.store._row(foreign)["object_key"]
        with self.assertRaisesRegex(EvidenceError, "matching delete token"):
            self.store.withdraw_for_receipt(RECEIPT, "X" * 32)
        self.assertEqual(self.store.withdraw_for_receipt(RECEIPT, DELETE_TOKEN), 2)
        self.assertFalse(pending_path.exists())
        self.assertFalse(accepted_path.exists())
        self.assertEqual(self.store._row(pending)["status"], "WITHDRAWN")
        self.assertTrue(foreign_path.exists(), "other receipts' evidence must remain untouched")

    def test_rejection_and_withdrawal_delete_private_bytes_immediately(self):
        rejected = self.submit(RECEIPT, image_bytes(), now=NOW)
        rejected_path = next(self.objects.iterdir())
        with self.assertRaisesRegex(EvidenceError, "outcome and review reason"):
            self.store.review(rejected, accept=True, reason="wrong_context", now=NOW)
        self.store.review(rejected, accept=False, reason="wrong_context", now=NOW)
        self.assertFalse(rejected_path.exists())
        self.assertEqual(self.store._row(rejected)["status"], "REJECTED")
        accepted = self.submit("C" * 32, image_bytes("JPEG"), now=NOW)
        self.store.review(accepted, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=NOW)
        accepted_path = next(self.objects.iterdir())
        self.store.withdraw(accepted, now=NOW)
        self.assertFalse(accepted_path.exists())
        self.assertEqual(self.store._row(accepted)["status"], "WITHDRAWN")

    def test_pending_and_accepted_retention_expire_and_remove_objects(self):
        pending = self.submit(RECEIPT, image_bytes(), now=NOW)
        accepted = self.submit("D" * 32, image_bytes("WEBP"), now=NOW)
        self.store.review(accepted, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=NOW)
        self.assertEqual(self.store.purge_expired(NOW + timedelta(days=8)), 1)
        self.assertEqual(self.store._row(pending)["status"], "EXPIRED")
        self.assertEqual(self.store._row(accepted)["status"], "ACCEPTED")
        self.assertEqual(self.store.purge_expired(NOW + timedelta(days=91)), 1)
        self.assertEqual(self.store._row(accepted)["status"], "EXPIRED")
        self.assertEqual(list(self.objects.iterdir()), [])

    def test_retention_rehearsal_cleans_orphan_bytes_after_interrupted_review(self):
        self.objects.mkdir(parents=True, mode=0o700)
        orphan = self.objects / ("synthetic-orphan" + ".png")
        orphan.write_bytes(b"synthetic bytes")
        self.assertEqual(self.store.purge_orphan_objects(), 1)
        self.assertFalse(orphan.exists())

    def test_submit_and_orphan_purge_serialize_before_private_file_publication(self):
        import threading
        import time

        reached_publish = threading.Event()
        allow_submit = threading.Event()
        submitted = []
        original_write = self.store._write_private_object
        def pause_after_durable_file(path, content):
            original_write(path, content)
            reached_publish.set()
            self.assertTrue(allow_submit.wait(timeout=3))
        self.store._write_private_object = pause_after_durable_file
        submitter = threading.Thread(target=lambda: submitted.append(self.submit(RECEIPT, image_bytes(), now=NOW)))
        submitter.start()
        self.assertTrue(reached_publish.wait(timeout=3))
        purged = []
        purger = threading.Thread(target=lambda: purged.append(self.store.purge_orphan_objects()))
        purger.start()
        time.sleep(0.05)
        self.assertTrue(purger.is_alive(), "orphan purge must wait for the submission's durable write lock")
        allow_submit.set()
        submitter.join(timeout=3)
        purger.join(timeout=3)
        self.assertFalse(submitter.is_alive())
        self.assertFalse(purger.is_alive())
        self.assertEqual(len(submitted), 1)
        self.assertEqual(self.store.read_pending(submitted[0])[:8], b"\x89PNG\r\n\x1a\n")

    def test_capacity_limits_active_records_and_bytes(self):
        import evidence

        with patch.object(evidence, "MAX_ACTIVE_EVIDENCE_RECORDS", 1):
            self.submit(RECEIPT, image_bytes(), now=NOW)
            with self.assertRaisesRegex(EvidenceError, "capacity"):
                self.submit("B" * 32, image_bytes("JPEG"), now=NOW)

        clean, _, _, _ = sanitize_image(image_bytes("JPEG"))
        with patch.object(evidence, "MAX_ACTIVE_EVIDENCE_BYTES", len(clean) - 1):
            with self.assertRaisesRegex(EvidenceError, "capacity"):
                self.submit("C" * 32, image_bytes("JPEG"), now=NOW)
            self.assertEqual(len(list(self.objects.iterdir())), 1, "capacity rejection must not publish an additional object")

    def test_rejection_reports_failure_until_crash_safe_cleanup_retry_finishes(self):
        evidence_id = self.submit(RECEIPT, image_bytes(), now=NOW)
        object_path = next(self.objects.iterdir())
        real_unlink = Path.unlink
        def fail_once(path, *args, **kwargs):
            if path == object_path:
                raise OSError("synthetic unlink interruption")
            return real_unlink(path, *args, **kwargs)
        with patch.object(Path, "unlink", fail_once):
            with self.assertRaisesRegex(OSError, "synthetic unlink interruption"):
                self.store.review(evidence_id, accept=False, reason="wrong_context", now=NOW)
        self.assertTrue(object_path.exists())
        self.assertEqual(self.store._row(evidence_id)["status"], "DELETE_PENDING")
        self.assertEqual(self.store.recover_pending_deletions(), 1)
        self.assertFalse(object_path.exists())
        self.assertEqual(self.store._row(evidence_id)["status"], "REJECTED")

    def test_expired_or_missing_objects_cannot_be_read_or_accepted(self):
        expired = self.submit(RECEIPT, image_bytes(), now=NOW)
        with sqlite3.connect(self.root / "private" / "evidence.sqlite3") as db:
            db.execute("UPDATE evidence SET expires_at = ? WHERE evidence_id = ?", ((NOW - timedelta(seconds=1)).isoformat().replace("+00:00", "Z"), expired))
        with self.assertRaisesRegex(EvidenceError, "expired"):
            self.store.read_pending(expired)
        with self.assertRaisesRegex(EvidenceError, "expired"):
            self.store.review(expired, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=NOW)
        self.assertEqual(self.store._row(expired)["status"], "EXPIRED")

        missing = self.submit("B" * 32, image_bytes("JPEG"), now=NOW)
        missing_row = self.store._row(missing)
        (self.objects / missing_row["object_key"]).unlink()
        with self.assertRaisesRegex(EvidenceError, "unavailable"):
            self.store.read_pending(missing)
        with self.assertRaisesRegex(EvidenceError, "unavailable"):
            self.store.review(missing, accept=True, reason="visible_weight_and_context", observed_weight=177000, now=NOW)

    def test_invalid_receipt_bad_dimensions_and_web_root_are_rejected(self):
        with self.assertRaises(EvidenceError):
            self.submit("claimed-tag-not-a-receipt", image_bytes(), now=NOW)
        oversized_dimensions = image_bytes(size=(8193, 1))
        with self.assertRaises(EvidenceError):
            sanitize_image(oversized_dimensions)
        with self.assertRaisesRegex(ValueError, "outside every served web root"):
            EvidenceStore(self.root / "served" / "evidence.db", self.root / "served" / "files", dedupe_secret=SECRET, web_roots=(self.web,))
        with self.assertRaisesRegex(ValueError, "outside every served web root"):
            EvidenceStore(self.root / "served" / "evidence.db", self.root / "private" / "files", dedupe_secret=SECRET, web_roots=(self.web,))


if __name__ == "__main__":
    unittest.main()
