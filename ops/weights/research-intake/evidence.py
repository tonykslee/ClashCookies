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
from typing import Any

from PIL import Image, ImageFile, UnidentifiedImageError

MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_IMAGE_EDGE = 8192
MAX_IMAGE_PIXELS = 40_000_000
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
            if image.mode not in ("RGB", "RGBA", "L"):
                image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
            output = io.BytesIO()
            save_options: dict[str, Any] = {}
            if image_format == "JPEG":
                if image.mode not in ("RGB", "L"):
                    image = image.convert("RGB")
                save_options["quality"] = 92
                save_options["optimize"] = True
            elif image_format == "PNG":
                save_options["optimize"] = True
            else:
                save_options["quality"] = 92
            image.save(output, format=image_format, **save_options)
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

    def __init__(self, database: Path, object_dir: Path, *, dedupe_secret: bytes, web_roots: tuple[Path, ...] = ()):
        self.database = Path(database).resolve()
        self.object_dir = Path(object_dir).resolve()
        self.dedupe_secret = dedupe_secret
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
                status TEXT NOT NULL CHECK (status IN ('PENDING_REVIEW','ACCEPTED','REJECTED','WITHDRAWN','EXPIRED')),
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                reviewed_at TEXT,
                review_reason TEXT
            )
        """)
        os.chmod(self.database, stat.S_IRUSR | stat.S_IWUSR)
        return connection

    def submit(self, receipt_id: str, raw: bytes, now: datetime | None = None) -> str:
        """Sanitize one screenshot and retain it as pending staff review."""
        if not isinstance(receipt_id, str) or not RECEIPT_RE.fullmatch(receipt_id):
            raise EvidenceError("A valid contribution receipt is required.")
        clean, mime_type, suffix, dimensions = sanitize_image(raw)
        now = now or utc_now()
        if now.tzinfo is None:
            raise EvidenceError("Evidence timestamps must include a timezone.")
        digest = hmac.new(self.dedupe_secret, clean, hashlib.sha256).hexdigest()
        evidence_id = secrets.token_urlsafe(24)
        object_key = secrets.token_urlsafe(32) + suffix
        self.object_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.object_dir, stat.S_IRWXU)
        object_path = self.object_dir / object_key
        fd = os.open(object_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            offset = 0
            while offset < len(clean):
                offset += os.write(fd, clean[offset:])
            os.fsync(fd)
        finally:
            os.close(fd)
        directory_fd = os.open(self.object_dir, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "INSERT INTO evidence VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', ?, ?, NULL, NULL)",
                (evidence_id, receipt_id, digest, object_key, mime_type, dimensions[0], dimensions[1], iso(now), iso(now + PENDING_RETENTION)),
            )
            connection.commit()
            return evidence_id
        except sqlite3.IntegrityError as error:
            connection.rollback()
            object_path.unlink(missing_ok=True)
            raise EvidenceError("This screenshot was already submitted for evidence review.") from error
        except Exception:
            connection.rollback()
            object_path.unlink(missing_ok=True)
            raise
        finally:
            connection.close()

    def pending(self, limit: int = 100) -> list[dict[str, Any]]:
        """List bounded pending review metadata without exposing object paths."""
        if not 1 <= limit <= 500:
            raise EvidenceError("Review page size must be from 1 to 500.")
        connection = self._connect()
        try:
            rows = connection.execute(
                "SELECT evidence_id, receipt_id, mime_type, width, height, created_at FROM evidence WHERE status = 'PENDING_REVIEW' ORDER BY created_at LIMIT ?",
                (limit,),
            ).fetchall()
        finally:
            connection.close()
        return [dict(zip(("evidenceId", "receiptId", "mimeType", "width", "height", "createdAt"), row)) for row in rows]

    def read_pending(self, evidence_id: str) -> bytes:
        """Read one pending private object for an authorized local reviewer."""
        row = self._row(evidence_id)
        if not row or row["status"] != "PENDING_REVIEW" or not row["object_key"]:
            raise EvidenceError("Pending screenshot was not found.")
        path = self.object_dir / row["object_key"]
        if path.parent != self.object_dir or not path.is_file():
            raise EvidenceError("Private screenshot object is unavailable.")
        return path.read_bytes()

    def review(self, evidence_id: str, *, accept: bool, reason: str, now: datetime | None = None) -> None:
        """Accept or reject pending evidence; rejection removes bytes immediately."""
        if reason not in REVIEW_REASON_CODES:
            raise EvidenceError("Choose one approved staff review reason code.")
        if (accept and reason != "visible_weight_and_context") or (not accept and reason == "visible_weight_and_context"):
            raise EvidenceError("Evidence outcome and review reason do not match.")
        now = now or utc_now()
        connection = self._connect()
        object_path: Path | None = None
        try:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT object_key, status FROM evidence WHERE evidence_id = ?", (evidence_id,)).fetchone()
            if not row or row[1] != "PENDING_REVIEW":
                raise EvidenceError("Only pending evidence can be reviewed.")
            object_path = self.object_dir / row[0] if row[0] else None
            status = "ACCEPTED" if accept else "REJECTED"
            expires = now + ACCEPTED_RETENTION if accept else now
            connection.execute(
                "UPDATE evidence SET status = ?, expires_at = ?, reviewed_at = ?, review_reason = ?, object_key = ? WHERE evidence_id = ?",
                (status, iso(expires), iso(now), reason, row[0] if accept else None, evidence_id),
            )
            connection.commit()
            if not accept and object_path:
                object_path.unlink(missing_ok=True)
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def withdraw(self, evidence_id: str, now: datetime | None = None) -> None:
        """Withdraw pending or accepted evidence and delete its private bytes immediately."""
        now = now or utc_now()
        connection = self._connect()
        object_path: Path | None = None
        try:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT object_key, status FROM evidence WHERE evidence_id = ?", (evidence_id,)).fetchone()
            if not row or row[1] not in ("PENDING_REVIEW", "ACCEPTED"):
                raise EvidenceError("Only pending or accepted evidence can be withdrawn.")
            object_path = self.object_dir / row[0] if row[0] else None
            connection.execute(
                "UPDATE evidence SET status = 'WITHDRAWN', expires_at = ?, reviewed_at = ?, review_reason = 'withdrawn', object_key = NULL WHERE evidence_id = ?",
                (iso(now), iso(now), evidence_id),
            )
            connection.commit()
            if object_path:
                object_path.unlink(missing_ok=True)
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def purge_expired(self, now: datetime | None = None) -> int:
        """Delete pending or accepted screenshot bytes after their lifecycle deadline."""
        now = now or utc_now()
        connection = self._connect()
        objects: list[str] = []
        try:
            connection.execute("BEGIN IMMEDIATE")
            rows = connection.execute(
                "SELECT evidence_id, object_key FROM evidence WHERE expires_at <= ? AND status IN ('PENDING_REVIEW','ACCEPTED')",
                (iso(now),),
            ).fetchall()
            objects = [row[1] for row in rows if row[1]]
            connection.executemany(
                "UPDATE evidence SET status = 'EXPIRED', object_key = NULL WHERE evidence_id = ?",
                ((row[0],) for row in rows),
            )
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()
        for object_key in objects:
            path = self.object_dir / object_key
            if path.parent == self.object_dir:
                path.unlink(missing_ok=True)
        return len(rows)

    def purge_orphan_objects(self) -> int:
        """Remove private objects left behind if a process stopped after a status commit."""
        if not self.object_dir.exists():
            return 0
        connection = self._connect()
        try:
            referenced = {row[0] for row in connection.execute("SELECT object_key FROM evidence WHERE object_key IS NOT NULL").fetchall()}
        finally:
            connection.close()
        removed = 0
        for path in self.object_dir.iterdir():
            if path.is_file() and path.name not in referenced:
                path.unlink(missing_ok=True)
                removed += 1
        return removed

    def _row(self, evidence_id: str) -> dict[str, Any] | None:
        """Load one evidence row without exposing its object path to callers."""
        connection = self._connect()
        try:
            row = connection.execute("SELECT evidence_id, receipt_id, object_key, mime_type, status FROM evidence WHERE evidence_id = ?", (evidence_id,)).fetchone()
        finally:
            connection.close()
        return dict(zip(("evidence_id", "receipt_id", "object_key", "mime_type", "status"), row)) if row else None


def cli() -> None:
    """Run the local owner/operator review commands without creating an HTTP surface."""
    parser = argparse.ArgumentParser(description="Private Weight Lab evidence review. Run only as the authorized operator.")
    parser.add_argument("--db", type=Path, default=Path("/var/lib/weight-research-private/evidence.sqlite3"))
    parser.add_argument("--objects", type=Path, default=Path("/var/lib/weight-research-private/evidence"))
    parser.add_argument("--secret-env", default="WEIGHT_EVIDENCE_DEDUPE_SECRET")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list-pending")
    read_parser = sub.add_parser("read-pending")
    read_parser.add_argument("evidence_id")
    accept = sub.add_parser("accept")
    accept.add_argument("evidence_id")
    accept.add_argument("reason", choices=sorted(REVIEW_REASON_CODES))
    reject = sub.add_parser("reject")
    reject.add_argument("evidence_id")
    reject.add_argument("reason", choices=sorted(REVIEW_REASON_CODES))
    withdraw = sub.add_parser("withdraw")
    withdraw.add_argument("evidence_id")
    sub.add_parser("purge-expired")
    args = parser.parse_args()
    secret = os.environ.get(args.secret_env, "").encode("utf-8")
    store = EvidenceStore(args.db, args.objects, dedupe_secret=secret)
    if args.command == "list-pending":
        for item in store.pending():
            print(f"{item['evidenceId']} {item['createdAt']} {item['width']}x{item['height']} {item['mimeType']}")
    elif args.command == "read-pending":
        sys.stdout.buffer.write(store.read_pending(args.evidence_id))
    elif args.command == "accept":
        store.review(args.evidence_id, accept=True, reason=args.reason)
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
