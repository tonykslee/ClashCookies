"""Synthetic image and private evidence lifecycle checks."""

import io
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image, PngImagePlugin

from evidence import EvidenceError, EvidenceStore, sanitize_image


RECEIPT = "A" * 32
SECRET = b"synthetic-evidence-dedupe-secret-32-bytes"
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
            web_roots=(self.web,),
        )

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

    def test_store_is_private_deduplicated_and_pending_until_staff_accepts(self):
        evidence_id = self.store.submit(RECEIPT, image_bytes(), now=NOW)
        with self.assertRaisesRegex(EvidenceError, "already submitted"):
            self.store.submit("B" * 32, image_bytes(), now=NOW)
        pending = self.store.pending()
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["evidenceId"], evidence_id)
        self.assertNotIn("objectKey", pending[0])
        self.assertEqual(self.store.read_pending(evidence_id)[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(self.store.object_dir.stat().st_mode & 0o777, 0o700)
        file_path = next(self.objects.iterdir())
        self.assertEqual(file_path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(self.store._row(evidence_id)["status"], "evidence is explicitly pending review")
        self.store.review(evidence_id, accept=True, reason="visible_weight_and_context", now=NOW)
        with self.assertRaisesRegex(EvidenceError, "Pending screenshot was not found"):
            self.store.read_pending(evidence_id)
        with sqlite3.connect(self.root / "private" / "evidence.sqlite3") as db:
            status, expires_at = db.execute("SELECT status, expires_at FROM evidence WHERE evidence_id=?", (evidence_id,)).fetchone()
        self.assertEqual(status, "ACCEPTED")
        self.assertEqual(expires_at, "2027-03-24T20:00:00Z")

    def test_rejection_and_withdrawal_delete_private_bytes_immediately(self):
        rejected = self.store.submit(RECEIPT, image_bytes(), now=NOW)
        rejected_path = next(self.objects.iterdir())
        with self.assertRaisesRegex(EvidenceError, "outcome and review reason"):
            self.store.review(rejected, accept=True, reason="wrong_context", now=NOW)
        self.store.review(rejected, accept=False, reason="wrong_context", now=NOW)
        self.assertFalse(rejected_path.exists())
        self.assertEqual(self.store._row(rejected)["status"], "REJECTED")
        accepted = self.store.submit("C" * 32, image_bytes("JPEG"), now=NOW)
        self.store.review(accepted, accept=True, reason="visible_weight_and_context", now=NOW)
        accepted_path = next(self.objects.iterdir())
        self.store.withdraw(accepted, now=NOW)
        self.assertFalse(accepted_path.exists())
        self.assertEqual(self.store._row(accepted)["status"], "WITHDRAWN")

    def test_pending_and_accepted_retention_expire_and_remove_objects(self):
        pending = self.store.submit(RECEIPT, image_bytes(), now=NOW)
        accepted = self.store.submit("D" * 32, image_bytes("WEBP"), now=NOW)
        self.store.review(accepted, accept=True, reason="visible_weight_and_context", now=NOW)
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

    def test_invalid_receipt_bad_dimensions_and_web_root_are_rejected(self):
        with self.assertRaises(EvidenceError):
            self.store.submit("claimed-tag-not-a-receipt", image_bytes(), now=NOW)
        oversized_dimensions = image_bytes(size=(8193, 1))
        with self.assertRaises(EvidenceError):
            sanitize_image(oversized_dimensions)
        with self.assertRaisesRegex(ValueError, "outside every served web root"):
            EvidenceStore(self.root / "served" / "evidence.db", self.root / "served" / "files", dedupe_secret=SECRET, web_roots=(self.web,))
        with self.assertRaisesRegex(ValueError, "outside every served web root"):
            EvidenceStore(self.root / "served" / "evidence.db", self.root / "private" / "files", dedupe_secret=SECRET, web_roots=(self.web,))


if __name__ == "__main__":
    unittest.main()
