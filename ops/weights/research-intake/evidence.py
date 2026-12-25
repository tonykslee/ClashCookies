"""Private, bounded screenshot lifecycle for Weight Lab evidence review."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import io
import os
import re
import secrets
import sqlite3
import stat
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from PIL import Image, ImageFile, UnidentifiedImageError

from lifecycle import CrossProcessLock, lifecycle_locked

MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_IMAGE_EDGE = 8192
MAX_IMAGE_PIXELS = 40_000_000
MAX_ACTIVE_EVIDENCE_RECORDS = 10_000
MAX_ACTIVE_EVIDENCE_BYTES = 256 * 1024 * 1024
PENDING_RETENTION = timedelta(days=7)
ACCEPTED_RETENTION = timedelta(days=90)
RECEIPT_RE = re.compile(r"^[A-Za-z0-9_-]{32}$")
SUPPORTED_FORMATS = {"PNG": ("image/png", ".png"), "JPEG": ("image/jpeg", ".jpg"), "WEBP": ("image/webp", ".webp")}
REVIEW_REASON_CODES = frozenset({"visible_weight_and_context", "wrong_context", "weight_not_visible", "duplicate_evidence", "ambiguous_capture_time"})
ImageFile.LOAD_TRUNCATED_IMAGES = False


class EvidenceError(ValueError):
    """A malformed, oversized, or unauthorized evidence operation."""


def utc_now() -> datetime:
    """Return the current UTC time for evidence retention decisions."""
    return datetime.now(timezone.utc)


def iso(at: datetime) -> str:
    """Format a timezone-aware timestamp at second precision."""
    if at.tzinfo is None:
        raise EvidenceError("Evidence timestamps must include a timezone.")
    return at.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def sanitize_image(raw: bytes) -> tuple[bytes, str, str, tuple[int, int]]:
    """Validate and re-encode one static image while stripping metadata."""
    if not isinstance(raw, bytes) or not raw or len(raw) > MAX_IMAGE_BYTES:
        raise EvidenceError("Screenshot must be a non-empty image of at most 5 MB.")
    try:
        with Image.open(io.BytesIO(raw)) as image:
            image_format = image.format
            if image_format not in SUPPORTED_FORMATS:
                raise EvidenceError("Screenshot must be PNG, JPEG, or WebP.")
            width, height = image.size
            if not (1 <= width <= MAX_IMAGE_EDGE and 1 <= height <= MAX_IMAGE_EDGE and width * height <= MAX_IMAGE_PIXELS):
                raise EvidenceError("Screenshot dimensions exceed the safe review limit.")
            if getattr(image, "is_animated", False) or getattr(image, "n_frames", 1) != 1:
                raise EvidenceError("Animated screenshots are not supported.")
            image.load()
            mode = image.mode if image.mode in ("RGB", "RGBA", "L") else ("RGBA" if "A" in image.getbands() else "RGB")
            decoded_pixels = image.convert(mode)
            # Construct a blank image so Image.info, EXIF/GPS, ICC/XMP, PNG
            # text, WebP chunks, and trailing source bytes cannot be reused.
            pixels_only = Image.frombytes(mode, image.size, decoded_pixels.tobytes())
            output = io.BytesIO()
            save_options: dict[str, Any] = {}
            if image_format == "JPEG":
                if pixels_only.mode not in ("RGB", "L"):
                    pixels_only = pixels_only.convert("RGB")
                save_options["quality"] = 92
                save_options["optimize"] = True
            elif image_format == "PNG":
                save_options["optimize"] = True
            else:
                save_options["quality"] = 92
            pixels_only.save(output, format=image_format, **save_options)
            clean = output.getvalue()
            if len(clean) > MAX_IMAGE_BYTES:
                raise EvidenceError("Redacted screenshot is larger than 5 MB after metadata removal.")
            return clean, SUPPORTED_FORMATS[image_format][0], SUPPORTED_FORMATS[image_format][1], (width, height)
    except EvidenceError:
        raise
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning) as error:
        raise EvidenceError("Screenshot is malformed or exceeds safe decoding limits.") from error


class EvidenceStore:
    """Store redacted screenshots outside web roots with staff-only state transitions."""

    def __init__(
        self,
        database: Path,
        object_dir: Path,
        *,
        dedupe_secret: bytes,
        receipt_verifier: Callable[[str, str], bool] | None = None,
        measurement_lookup: Callable[[str], int | None] | None = None,
        web_roots: tuple[Path, ...] = (),
        lifecycle_lock: CrossProcessLock | None = None,
    ):
        self.database = Path(database).resolve()
        self.object_dir = Path(object_dir).resolve()
        self.dedupe_secret = dedupe_secret
        self.receipt_verifier = receipt_verifier
        self.measurement_lookup = measurement_lookup
        self.lifecycle_lock = lifecycle_lock or CrossProcessLock(self.object_dir.parent / "lifecycle.lock")
        if len(dedupe_secret) < 32:
            raise ValueError("Evidence dedupe secret must contain at least 32 bytes.")
        for web_root in web_roots:
            root = Path(web_root).resolve()
            if self.database == root or root in self.database.parents or self.object_dir == root or root in self.object_dir.parents:
                raise ValueError("Evidence database and object directory must be outside every served web root.")

    def _connect(self) -> sqlite3.Connection:
        """Open a private evidence-only SQLite database with restrictive permissions."""
        self.database.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.database.parent, stat.S_IRWXU)
        connection = sqlite3.connect(self.database, timeout=5, isolation_level=None)
        connection.execute("PRAGMA busy_timeout=5000")
        connection.execute("PRAGMA journal_mode=DELETE")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("PRAGMA secure_delete=ON")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS evidence (
                evidence_id TEXT PRIMARY KEY,
                receipt_id TEXT NOT NULL,
                content_digest TEXT NOT NULL UNIQUE,
                object_key TEXT UNIQUE,
                mime_type TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                size_bytes INTEGER NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('PENDING_REVIEW','ACCEPTED','DELETE_PENDING','REJECTED','WITHDRAWN','EXPIRED')),
                delete_final_status TEXT,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                reviewed_at TEXT,
                review_reason TEXT
            )
        """)
        os.chmod(self.database, stat.S_IRUSR | stat.S_IWUSR)
        return connection

    @lifecycle_locked
    def submit(self, receipt_id: str, raw: bytes, *, delete_token: str, now: datetime | None = None) -> str:
        """Sanitize one screenshot and retain it as pending staff review."""
        if not isinstance(receipt_id, str) or not RECEIPT_RE.fullmatch(receipt_id):
            raise EvidenceError("A valid contribution receipt is required.")
        if self.receipt_verifier is None or not self.receipt_verifier(receipt_id, delete_token):
            raise EvidenceError("An active contribution receipt and its matching delete token are required.")
        clean, mime_type, suffix, dimensions = sanitize_image(raw)
        now = now or utc_now()
        if now.tzinfo is None:
            raise EvidenceError("Evidence timestamps must include a timezone.")
        digest = hmac.new(self.dedupe_secret, clean, hashlib.sha256).hexdigest()
        evidence_id = secrets.token_urlsafe(24)
        object_key = secrets.token_urlsafe(32) + suffix
        object_path = self.object_dir / object_key
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            active_count, active_bytes = connection.execute(
                "SELECT count(*), coalesce(sum(size_bytes), 0) FROM evidence WHERE status IN ('PENDING_REVIEW','ACCEPTED','DELETE_PENDING')"
            ).fetchone()
            if active_count >= MAX_ACTIVE_EVIDENCE_RECORDS or active_bytes + len(clean) > MAX_ACTIVE_EVIDENCE_BYTES:
                raise EvidenceError("Private evidence storage is at its safe capacity; screenshot submission is unavailable.")
            # Hold SQLite's durable write lock while publishing the object. The
            # orphan sweep takes the same lock, so it cannot unlink an in-flight
            # submission between file creation and row commit.
            self._write_private_object(object_path, clean)
            connection.execute(
                "INSERT INTO evidence VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', NULL, ?, ?, NULL, NULL)",
                (evidence_id, receipt_id, digest, object_key, mime_type, dimensions[0], dimensions[1], len(clean), iso(now), iso(now + PENDING_RETENTION)),
            )
            connection.commit()
            return evidence_id
        except sqlite3.IntegrityError as error:
            connection.rollback()
            self._unlink_private_object(object_path)
            raise EvidenceError("This screenshot was already submitted for evidence review.") from error
        except Exception:
            connection.rollback()
            self._unlink_private_object(object_path)
            raise
        finally:
            connection.close()

    def _write_private_object(self, path: Path, content: bytes) -> None:
        """Durably publish one object while the caller holds the evidence DB write lock."""
        self.object_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.object_dir, stat.S_IRWXU)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            offset = 0
            while offset < len(content):
                offset += os.write(fd, content[offset:])
            os.fsync(fd)
        finally:
            os.close(fd)
        self._fsync_object_dir()

    def _unlink_private_object(self, path: Path) -> None:
        """Remove one private object and fsync its directory when it exists."""
        if path.parent != self.object_dir:
            raise EvidenceError("Private object path is invalid.")
        path.unlink(missing_ok=True)
        if self.object_dir.exists():
            self._fsync_object_dir()

    def _fsync_object_dir(self) -> None:
        """Make private object directory entry changes durable."""
        directory_fd = os.open(self.object_dir, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)

    @lifecycle_locked
    def pending(self, limit: int = 100, now: datetime | None = None) -> list[dict[str, Any]]:
        """List bounded pending review metadata without exposing object paths."""
        if not 1 <= limit <= 500:
            raise EvidenceError("Review page size must be from 1 to 500.")
        now = now or utc_now()
        if now.tzinfo is None:
            raise EvidenceError("Evidence timestamps must include a timezone.")
        connection = self._connect()
        try:
            rows = connection.execute(
                "SELECT evidence_id, receipt_id, mime_type, width, height, created_at FROM evidence WHERE status = 'PENDING_REVIEW' AND expires_at > ? ORDER BY created_at LIMIT ?",
                (iso(now), limit),
            ).fetchall()
        finally:
            connection.close()
        return [dict(zip(("evidenceId", "receiptId", "mimeType", "width", "height", "createdAt"), row)) for row in rows]

    @lifecycle_locked
    def read_pending(self, evidence_id: str) -> bytes:
        """Read one pending private object for an authorized local reviewer."""
        row = self._row(evidence_id)
        if not row or row["status"] != "PENDING_REVIEW" or not row["object_key"]:
            raise EvidenceError("Pending screenshot was not found.")
        if row["expires_at"] <= iso(utc_now()):
            raise EvidenceError("Pending screenshot has expired and cannot be reviewed.")
        path = self.object_dir / row["object_key"]
        if path.parent != self.object_dir or not path.is_file() or path.stat().st_size != row["size_bytes"]:
            raise EvidenceError("Private screenshot object is unavailable.")
        return path.read_bytes()

    @lifecycle_locked
    def review(self, evidence_id: str, *, accept: bool, reason: str, observed_weight: int | None = None, now: datetime | None = None) -> None:
        """Accept evidence or durably queue its bytes for rejection cleanup."""
        if reason not in REVIEW_REASON_CODES:
            raise EvidenceError("Choose one approved staff review reason code.")
        if (accept and reason != "visible_weight_and_context") or (not accept and reason == "visible_weight_and_context"):
            raise EvidenceError("Evidence outcome and review reason do not match.")
        now = now or utc_now()
        if now.tzinfo is None:
            raise EvidenceError("Evidence timestamps must include a timezone.")
        if accept:
            if type(observed_weight) is not int or not 1 <= observed_weight <= 10_000_000:
                raise EvidenceError("Staff must enter the visible weight they verified in the screenshot.")
            if self.measurement_lookup is None:
                raise EvidenceError("Research receipt measurement lookup is unavailable; evidence cannot be accepted.")
        connection = self._connect()
        delete_after_commit = False
        expired_or_missing = False
        try:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT object_key, status, expires_at, size_bytes FROM evidence WHERE evidence_id = ?", (evidence_id,)).fetchone()
            if not row or row[1] != "PENDING_REVIEW":
                raise EvidenceError("Only pending evidence can be reviewed.")
            if row[2] <= iso(now) or not row[0]:
                expired_or_missing = True
                connection.execute(
                    "UPDATE evidence SET status = 'DELETE_PENDING', delete_final_status = 'EXPIRED', expires_at = ?, reviewed_at = ?, review_reason = 'expired' WHERE evidence_id = ?",
                    (iso(now), iso(now), evidence_id),
                )
                delete_after_commit = True
            elif accept:
                receipt_id = connection.execute("SELECT receipt_id FROM evidence WHERE evidence_id = ?", (evidence_id,)).fetchone()[0]
                expected_weight = self.measurement_lookup(receipt_id) if self.measurement_lookup else None
                if expected_weight is None or observed_weight != expected_weight:
                    raise EvidenceError("Screenshot weight does not match the active research measurement.")
                object_path = self.object_dir / row[0]
                if object_path.parent != self.object_dir or not object_path.is_file() or object_path.stat().st_size != row[3]:
                    raise EvidenceError("Private screenshot object is unavailable; evidence cannot be accepted.")
                connection.execute(
                    "UPDATE evidence SET status = 'ACCEPTED', delete_final_status = NULL, expires_at = ?, reviewed_at = ?, review_reason = ? WHERE evidence_id = ?",
                    (iso(now + ACCEPTED_RETENTION), iso(now), reason, evidence_id),
                )
            else:
                connection.execute(
                    "UPDATE evidence SET status = 'DELETE_PENDING', delete_final_status = 'REJECTED', expires_at = ?, reviewed_at = ?, review_reason = ? WHERE evidence_id = ?",
                    (iso(now), iso(now), reason, evidence_id),
                )
                delete_after_commit = True
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()
        if delete_after_commit:
            self._finish_pending_deletion(evidence_id)
            if accept or expired_or_missing:
                raise EvidenceError("Pending screenshot has expired or is unavailable and cannot be reviewed.")

    @lifecycle_locked
    def withdraw(self, evidence_id: str, now: datetime | None = None) -> None:
        """Withdraw evidence; return only after bytes are durably removed."""
        now = now or utc_now()
        if now.tzinfo is None:
            raise EvidenceError("Evidence timestamps must include a timezone.")
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT object_key, status FROM evidence WHERE evidence_id = ?", (evidence_id,)).fetchone()
            if not row or row[1] not in ("PENDING_REVIEW", "ACCEPTED"):
                raise EvidenceError("Only pending or accepted evidence can be withdrawn.")
            connection.execute(
                "UPDATE evidence SET status = 'DELETE_PENDING', delete_final_status = 'WITHDRAWN', expires_at = ?, reviewed_at = ?, review_reason = 'withdrawn' WHERE evidence_id = ?",
                (iso(now), iso(now), evidence_id),
            )
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()
        self._finish_pending_deletion(evidence_id)

    @lifecycle_locked
    def withdraw_for_receipt(self, receipt_id: str, delete_token: str) -> int:
        """Remove every screenshot bound to one receipt only after its bearer delete token verifies."""
        if self.receipt_verifier is None or not self.receipt_verifier(receipt_id, delete_token):
            raise EvidenceError("An active contribution receipt and its matching delete token are required.")
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            rows = connection.execute(
                "SELECT evidence_id FROM evidence WHERE receipt_id = ? AND status IN ('PENDING_REVIEW','ACCEPTED')",
                (receipt_id,),
            ).fetchall()
            connection.executemany(
                "UPDATE evidence SET status = 'DELETE_PENDING', delete_final_status = 'WITHDRAWN', expires_at = ?, reviewed_at = ?, review_reason = 'withdrawn' WHERE evidence_id = ?",
                ((iso(utc_now()), iso(utc_now()), row[0]) for row in rows),
            )
            pending_ids = [row[0] for row in connection.execute(
                "SELECT evidence_id FROM evidence WHERE receipt_id = ? AND status = 'DELETE_PENDING'",
                (receipt_id,),
            ).fetchall()]
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()
        for evidence_id in pending_ids:
            self._finish_pending_deletion(evidence_id)
        return len(pending_ids)

    @lifecycle_locked
    def purge_expired(self, now: datetime | None = None) -> int:
        """Queue expiry and securely finish every pending deletion, including crash retries."""
        now = now or utc_now()
        if now.tzinfo is None:
            raise EvidenceError("Evidence timestamps must include a timezone.")
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            rows = connection.execute(
                "SELECT evidence_id, object_key FROM evidence WHERE expires_at <= ? AND status IN ('PENDING_REVIEW','ACCEPTED')",
                (iso(now),),
            ).fetchall()
            connection.executemany(
                "UPDATE evidence SET status = 'DELETE_PENDING', delete_final_status = 'EXPIRED', reviewed_at = ?, review_reason = 'expired' WHERE evidence_id = ?",
                ((iso(now), row[0]) for row in rows),
            )
            pending = [row[0] for row in connection.execute("SELECT evidence_id FROM evidence WHERE status = 'DELETE_PENDING'").fetchall()]
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()
        for evidence_id in pending:
            self._finish_pending_deletion(evidence_id)
        return len(rows)

    @lifecycle_locked
    def _finish_pending_deletion(self, evidence_id: str) -> bool:
        """Unlink bytes durably before recording the final state; safe to retry after crashes."""
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT object_key, delete_final_status FROM evidence WHERE evidence_id = ? AND status = 'DELETE_PENDING'",
                (evidence_id,),
            ).fetchone()
            if not row:
                connection.commit()
                return False
            object_key, final_status = row
            if final_status not in ("REJECTED", "WITHDRAWN", "EXPIRED"):
                raise EvidenceError("Pending deletion has no valid final state.")
            if object_key:
                path = self.object_dir / object_key
                if path.parent != self.object_dir:
                    raise EvidenceError("Private object path is invalid.")
                path.unlink(missing_ok=True)
                if self.object_dir.exists():
                    self._fsync_object_dir()
            connection.execute(
                "UPDATE evidence SET status = ?, object_key = NULL, size_bytes = 0, delete_final_status = NULL WHERE evidence_id = ? AND status = 'DELETE_PENDING'",
                (final_status, evidence_id),
            )
            connection.commit()
            return True
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def purge_orphan_objects(self) -> int:
        """Retry pending deletions, then remove unrelated objects without racing submitters."""
        if not self.object_dir.exists():
            self.recover_pending_deletions()
            return 0
        self.recover_pending_deletions()
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            referenced = {row[0] for row in connection.execute("SELECT object_key FROM evidence WHERE object_key IS NOT NULL").fetchall()}
            removed = 0
            for path in self.object_dir.iterdir():
                if path.is_file() and path.name not in referenced:
                    path.unlink(missing_ok=True)
                    removed += 1
            if removed:
                self._fsync_object_dir()
            connection.commit()
            return removed
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def recover_pending_deletions(self) -> int:
        """Finish deletes left pending by interrupted rejection, withdrawal, or expiry."""
        connection = self._connect()
        try:
            rows = connection.execute("SELECT evidence_id FROM evidence WHERE status = 'DELETE_PENDING'").fetchall()
        finally:
            connection.close()
        completed = 0
        for (evidence_id,) in rows:
            completed += int(self._finish_pending_deletion(evidence_id))
        return completed

    def _row(self, evidence_id: str) -> dict[str, Any] | None:
        """Load one evidence row without exposing its object path to callers."""
        connection = self._connect()
        try:
            row = connection.execute("SELECT evidence_id, receipt_id, object_key, mime_type, status, expires_at, size_bytes FROM evidence WHERE evidence_id = ?", (evidence_id,)).fetchone()
        finally:
            connection.close()
        return dict(zip(("evidence_id", "receipt_id", "object_key", "mime_type", "status", "expires_at", "size_bytes"), row)) if row else None

    @lifecycle_locked
    def admission_metadata(self, evidence_id: str) -> dict[str, str] | None:
        """Expose only the private lifecycle fields needed by the admission service."""
        connection = self._connect()
        try:
            row = connection.execute(
                "SELECT receipt_id, content_digest, status, expires_at, reviewed_at, review_reason FROM evidence WHERE evidence_id = ?",
                (evidence_id,),
            ).fetchone()
        finally:
            connection.close()
        if not row:
            return None
        return dict(zip(("receiptId", "contentDigest", "status", "expiresAt", "reviewedAt", "reviewReason"), row))


def cli() -> None:
    """Run the local owner/operator review commands without creating an HTTP surface."""
    from app import ResearchStore

    parser = argparse.ArgumentParser(description="Private Weight Lab evidence review. Run only as the authorized operator.")
    parser.add_argument("--db", type=Path, default=Path("/var/lib/weight-research-private/evidence.sqlite3"))
    parser.add_argument("--objects", type=Path, default=Path("/var/lib/weight-research-private/evidence"))
    parser.add_argument("--research-db", type=Path, default=Path("/var/lib/weight-research/research.sqlite3"))
    parser.add_argument("--research-tombstones", type=Path, default=Path("/var/lib/weight-research-tombstones/tombstones.log"))
    parser.add_argument("--research-witness", type=Path, default=Path("/var/lib/weight-research-control/ledger.sha256"))
    parser.add_argument("--secret-env", default="WEIGHT_EVIDENCE_DEDUPE_SECRET")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list-pending")
    read_parser = sub.add_parser("read-pending")
    read_parser.add_argument("evidence_id")
    accept = sub.add_parser("accept")
    accept.add_argument("evidence_id")
    accept.add_argument("reason", choices=("visible_weight_and_context",))
    accept.add_argument("--visible-weight", type=int, required=True)
    reject = sub.add_parser("reject")
    reject.add_argument("evidence_id")
    reject.add_argument("reason", choices=sorted(REVIEW_REASON_CODES))
    withdraw = sub.add_parser("withdraw")
    withdraw.add_argument("evidence_id")
    sub.add_parser("purge-expired")
    args = parser.parse_args()
    secret = os.environ.get(args.secret_env, "").encode("utf-8")
    lifecycle_path = Path(os.environ.get("WEIGHT_RESEARCH_LIFECYCLE_LOCK", "/var/lib/weight-research-control/lifecycle.lock"))
    lifecycle_lock = CrossProcessLock(lifecycle_path)
    research = ResearchStore(args.research_db, args.research_tombstones, tombstone_witness_path=args.research_witness, lifecycle_lock=lifecycle_lock)
    store = EvidenceStore(args.db, args.objects, dedupe_secret=secret, receipt_verifier=research.verify_receipt, measurement_lookup=research.measurement_for_receipt, lifecycle_lock=lifecycle_lock)
    if args.command == "list-pending":
        for item in store.pending():
            print(f"{item['evidenceId']} {item['createdAt']} {item['width']}x{item['height']} {item['mimeType']}")
    elif args.command == "read-pending":
        sys.stdout.buffer.write(store.read_pending(args.evidence_id))
    elif args.command == "accept":
        store.review(args.evidence_id, accept=True, reason=args.reason, observed_weight=args.visible_weight)
    elif args.command == "reject":
        store.review(args.evidence_id, accept=False, reason=args.reason)
    elif args.command == "withdraw":
        store.withdraw(args.evidence_id)
    else:
        expired = store.purge_expired()
        orphaned = store.purge_orphan_objects()
        print(f"Deleted bytes for {expired} expired evidence records and {orphaned} interrupted orphan files.")


if __name__ == "__main__":
    cli()
