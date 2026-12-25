"""Disabled-by-default, isolated intake endpoint for sanitized Weight Lab samples."""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import sqlite3
import stat
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit
from wsgiref.simple_server import WSGIRequestHandler, make_server

from admission import AdmissionClaimStore, AdmissionConflict
from lifecycle import CrossProcessLock, lifecycle_locked


CREATE_PATH = "/api/research/v1/contributions"
INTERNAL_CLAIM_PATH = "/_internal/dusk/weight-lab/evidence-claims/v1"
MAX_BODY_BYTES = 65_536
MAX_ADMISSION_BODY_BYTES = 4_096
MAX_EVIDENCE_BODY_BYTES = 5 * 1024 * 1024 + 32 * 1024
MAX_RECORD_BYTES = 48 * 1024
MAX_DEFENSE_ROWS = 200
MAX_PROFILE_ROWS = 250
MAX_COUNT = 1_000
MAX_ACTIVE_RECORDS = 10_000
MAX_TOMBSTONE_BYTES = 64 * 1024 * 1024
# Reserve enough room for the receipt, retry-key, token, and binding tombstones
# before accepting a row. This keeps deletion possible for every admitted row.
TOMBSTONE_RESERVE_BYTES_PER_ROW = 400
MAX_REQUESTS_PER_DAY = 1_000
MAX_VISIBLE_WEIGHT = 10_000_000
RETENTION = timedelta(days=365)
BACKUP_MAX_AGE_DAYS = 30
MAX_CAPTURE_AGE = timedelta(hours=24)
MAX_EXPORT_AGE = timedelta(hours=24)
MAX_FUTURE_SKEW = timedelta(minutes=5)
WEIGHT_CATALOG_SNAPSHOT = "71ed75d6d186171c79a9d9061dbd32fdc4635bea"
SUPPORTED_PARSER_VERSIONS = frozenset({"weight-lab-native-import-v1", "weight-lab-native-import-v2"})
ALLOWED_BUILDING_IDS = frozenset({
    1000009, 1000012, 1000015, 1000019, 1000021, 1000067,
    1000079, 1000084, 1000085, 1000107, 1000108,
})
# Pinned supported levels and counts from the Weight Lab catalog snapshot.
MAX_LEVEL_BY_TOWN_HALL = {
    1000012: {17: 15, 18: 16, 19: 17},
    1000019: {17: 16, 18: 17, 19: 18},
    1000021: {17: 12, 18: 13, 19: 14},
    1000084: {17: 3, 18: 4, 19: 5},
    1000079: {17: 2, 18: 3, 19: 4},
    1000085: {17: 3, 18: 4, 19: 5},
    1000015: {17: 7, 18: 8, 19: 9},
    1000107: {17: 0, 18: 0, 19: 2},
    1000108: {17: 0, 18: 0, 19: 2},
    # These two records are only eligible merge-candidate counts, not full village inventories.
    1000009: {17: 0, 18: 0, 19: 21},
    1000067: {17: 0, 18: 0, 19: 7},
}
COPY_LIMIT_BY_TOWN_HALL = {
    1000012: {17: 4, 18: 4, 19: 5},
    1000019: {17: 5, 18: 5, 19: 5},
    1000021: {17: 4, 18: 4, 19: 4},
    1000084: {17: 3, 18: 3, 19: 3},
    1000079: {17: 1, 18: 1, 19: 1},
    1000085: {17: 3, 18: 3, 19: 3},
    1000015: {17: 5, 18: 5, 19: 5},
    1000107: {17: 0, 18: 0, 19: 2},
    1000108: {17: 0, 18: 0, 19: 2},
    1000009: {17: 0, 18: 0, 19: 2},
    1000067: {17: 0, 18: 0, 19: 2},
}
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{32,128}$")
NONCE_RE = re.compile(r"^[A-Za-z0-9_-]{22,128}$")
VERSION_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
PROFILE_COVERAGE_KEYS = frozenset({"walls", "traps", "heroes", "troops", "siegeMachines", "spells", "pets", "equipment"})
PROFILE_CATALOG_PATH = Path(__file__).with_name("research-catalog.json")
PROFILE_CATALOG = json.loads(PROFILE_CATALOG_PATH.read_text(encoding="utf-8"))
if PROFILE_CATALOG.get("version") != WEIGHT_CATALOG_SNAPSHOT:
    raise RuntimeError("Research profile catalog version does not match the pinned intake catalog.")


class ValidationError(ValueError):
    """A rejected contribution payload or request field."""


class TombstoneLedger:
    """Keep receipt and idempotency hashes outside the research database for safe restore replay."""

    def __init__(self, path: Path, witness_path: Path | None = None):
        """Bind the ledger to a separately persisted head witness excluded from data backups."""
        self.path = Path(path).resolve()
        self.witness_path = Path(witness_path).resolve() if witness_path else self.path.with_name(self.path.name + ".head")
        if self.path == self.witness_path:
            raise ValueError("Tombstone ledger and independent head witness paths must be distinct.")
        self._signature: tuple[int, int, int, int] | None = None
        self._cached_entries: set[str] = set()

    def entries(self) -> set[str]:
        """Read only well-formed opaque hashes from the external deletion ledger."""
        try:
            stat_result = self.path.stat()
            witness_stat = self.witness_path.stat()
            signature = (stat_result.st_size, stat_result.st_mtime_ns, witness_stat.st_size, witness_stat.st_mtime_ns)
            if signature == self._signature:
                return self._cached_entries
            data = self.path.read_bytes()
            lines = data.decode("ascii").splitlines()
            witness = self.witness_path.read_text(encoding="ascii")
        except FileNotFoundError as error:
            self._signature = None
            self._cached_entries = set()
            raise RuntimeError("Tombstone ledger is missing or its independent head witness is missing; refusing intake or restore writes.") from error
        if not lines or lines[0] != "v 1" or any(not re.fullmatch(r"(?:[rid] [0-9a-f]{64}|x [0-9a-f]{64} [0-9a-f]{64})", line) for line in lines[1:]):
            raise RuntimeError("Tombstone ledger is malformed; refusing to accept or restore writes.")
        if not hmac.compare_digest(witness, hashlib.sha256(data).hexdigest() + "\n"):
            raise RuntimeError("Tombstone ledger does not match its independent head witness; refusing intake or restore writes.")
        self._cached_entries = set(lines[1:])
        self._signature = signature
        return self._cached_entries

    def initialize(self) -> None:
        """Create the durable ledger marker before the first accepted row."""
        if not self.path.exists() and self.witness_path.exists():
            raise RuntimeError("Independent head witness exists while ledger is missing; refusing to overwrite the witness.")
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.path.parent, stat.S_IRWXU)
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, b"v 1\n")
            os.fsync(fd)
        finally:
            os.close(fd)
        directory_fd = os.open(self.path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
        self._write_witness(b"v 1\n")
        self._signature = None
        self._cached_entries = set()
        self.entries()

    def add(self, receipt_id: str, idempotency_hash: str, delete_token_hash: str) -> None:
        """Durably append receipt, retry-key, and deletion-token hashes before removing data."""
        self.add_many([(receipt_id, idempotency_hash, delete_token_hash)])

    def add_many(self, records: list[tuple[str, str, str]]) -> None:
        """Append a batch of opaque hashes once while avoiding repeated ledger scans."""
        entries = set(self.entries())
        additions = []
        for receipt_id, idempotency_hash, delete_token_hash in records:
            receipt_hash = hashlib.sha256(receipt_id.encode("ascii")).hexdigest()
            for line in (f"r {receipt_hash}", f"i {idempotency_hash}", f"d {delete_token_hash}", f"x {receipt_hash} {delete_token_hash}"):
                if line not in entries:
                    additions.append(line)
                    entries.add(line)
        if not additions:
            return
        current_size = self.path.stat().st_size
        addition_bytes = len(("\n".join(additions) + "\n").encode("ascii"))
        if current_size + addition_bytes > MAX_TOMBSTONE_BYTES:
            raise RuntimeError("Tombstone ledger is at its safe size limit; refusing deletion or retention purge.")
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.path.parent, stat.S_IRWXU)
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.fchmod(fd, stat.S_IRUSR | stat.S_IWUSR)
            data = ("\n".join(additions) + "\n").encode("ascii")
            offset = 0
            while offset < len(data):
                offset += os.write(fd, data[offset:])
            os.fsync(fd)
        finally:
            os.close(fd)
        self._write_witness(self.path.read_bytes())
        directory_fd = os.open(self.path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
        stat_result = self.path.stat()
        witness_stat = self.witness_path.stat()
        self._signature = (stat_result.st_size, stat_result.st_mtime_ns, witness_stat.st_size, witness_stat.st_mtime_ns)
        self._cached_entries = entries

    def _write_witness(self, ledger_data: bytes) -> None:
        """Atomically persist a digest on a control volume kept outside data backups."""
        self.witness_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.witness_path.parent, stat.S_IRWXU)
        temporary = self.witness_path.with_name(self.witness_path.name + ".tmp-" + secrets.token_hex(8))
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            data = (hashlib.sha256(ledger_data).hexdigest() + "\n").encode("ascii")
            offset = 0
            while offset < len(data):
                offset += os.write(fd, data[offset:])
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, self.witness_path)
        os.chmod(self.witness_path, stat.S_IRUSR | stat.S_IWUSR)
        directory_fd = os.open(self.witness_path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)


class ResearchStore:
    """Store only versioned sanitized research records and receipt metadata."""

    def __init__(self, database_path: Path, tombstone_path: Path, max_records: int = MAX_ACTIVE_RECORDS, tombstone_witness_path: Path | None = None, lifecycle_lock: CrossProcessLock | None = None):
        """Configure isolated SQLite and tombstone locations without opening them."""
        self.database_path = Path(database_path).resolve()
        self.tombstones = TombstoneLedger(Path(tombstone_path), Path(tombstone_witness_path) if tombstone_witness_path else None)
        self.max_records = max_records
        self.lifecycle_lock = lifecycle_lock or CrossProcessLock(self.database_path.with_name("lifecycle.lock"))
        paths = {self.database_path, self.tombstones.path, self.tombstones.witness_path}
        if len(paths) != 3:
            raise ValueError("Research database, tombstone ledger, and witness paths must be distinct.")

    def _connect(self) -> sqlite3.Connection:
        """Open a private SQLite connection and create the minimum intake schema."""
        self.database_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.database_path.parent, stat.S_IRWXU)
        connection = sqlite3.connect(self.database_path, timeout=5, isolation_level=None)
        connection.execute("PRAGMA busy_timeout=5000")
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA journal_mode=DELETE")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("PRAGMA secure_delete=ON")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS contributions (
                receipt_id TEXT PRIMARY KEY,
                idempotency_hash TEXT NOT NULL UNIQUE,
                delete_token_hash TEXT NOT NULL,
                record_digest TEXT NOT NULL,
                record_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                UNIQUE(record_digest)
            )
        """)
        connection.execute("CREATE TABLE IF NOT EXISTS intake_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        try:
            os.chmod(self.database_path, stat.S_IRUSR | stat.S_IWUSR)
        except FileNotFoundError:
            pass
        return connection

    @lifecycle_locked
    def replay_tombstones(self) -> int:
        """Remove any rows resurrected by restoring a snapshot older than deletion."""
        if not self.database_path.exists():
            return 0
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            self._ensure_ledger(connection)
            entries = self.tombstones.entries()
            receipt_hashes = {line[2:] for line in entries if line.startswith("r ")}
            if not receipt_hashes:
                connection.commit()
                return 0
            rows = connection.execute("SELECT receipt_id FROM contributions").fetchall()
            expired = [row[0] for row in rows if hashlib.sha256(row[0].encode("ascii")).hexdigest() in receipt_hashes]
            connection.executemany("DELETE FROM contributions WHERE receipt_id = ?", ((receipt,) for receipt in expired))
            connection.commit()
            return len(expired)
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def purge_expired(self, now: datetime | None = None) -> int:
        """Delete records at the retention deadline and preserve restore tombstones."""
        now = now or datetime.now(timezone.utc)
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            self._ensure_ledger(connection)
            rows = connection.execute("SELECT receipt_id, idempotency_hash, delete_token_hash FROM contributions WHERE expires_at <= ?", (iso(now),)).fetchall()
            self.tombstones.add_many(rows)
            for receipt_id, idempotency_hash, delete_token_hash in rows:
                connection.execute("DELETE FROM contributions WHERE receipt_id = ?", (receipt_id,))
            connection.commit()
            return len(rows)
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def create(self, *, idempotency_hash: str, record_digest: str, receipt_id: str, delete_token_hash: str, record: dict[str, Any], now: datetime) -> tuple[str, bool]:
        """Commit one normalized sample or return the matching durable retry receipt."""
        encoded = canonical_json(record)
        if len(encoded.encode("utf-8")) > MAX_RECORD_BYTES:
            raise ValidationError("Normalized contribution exceeds its storage limit.")
        if not re.fullmatch(r"[0-9a-f]{64}", record_digest):
            raise ValueError("Internal record digest is invalid.")
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            self._ensure_ledger(connection)
            if f"i {idempotency_hash}" in self.tombstones.entries():
                raise ValidationError("This idempotency key has already been deleted. Start a new contribution with a fresh key.")
            existing = connection.execute("SELECT receipt_id, record_digest FROM contributions WHERE idempotency_hash = ?", (idempotency_hash,)).fetchone()
            if existing:
                if not hmac.compare_digest(existing[1], record_digest):
                    raise ConflictError("This idempotency key was already used for a different contribution.")
                connection.commit()
                return existing[0], False
            if connection.execute("SELECT 1 FROM contributions WHERE record_digest = ?", (record_digest,)).fetchone():
                raise ConflictError("An identical sanitized sample has already been received.")
            if connection.execute("SELECT count(*) FROM contributions").fetchone()[0] >= self.max_records:
                raise CapacityError("The research store is at its current capacity. Manual entry remains available.")
            active_count = connection.execute("SELECT count(*) FROM contributions").fetchone()[0]
            ledger_size = self.tombstones.path.stat().st_size
            if ledger_size + (active_count + 1) * TOMBSTONE_RESERVE_BYTES_PER_ROW > MAX_TOMBSTONE_BYTES:
                raise CapacityError("The deletion ledger is at its safe capacity. Manual entry remains available.")
            connection.execute(
                "INSERT INTO contributions VALUES (?, ?, ?, ?, ?, ?, ?)",
                (receipt_id, idempotency_hash, delete_token_hash, record_digest, encoded, iso(now), iso(now + RETENTION)),
            )
            connection.execute("INSERT OR IGNORE INTO intake_meta (key, value) VALUES ('ledger_initialized', 'v1')")
            connection.commit()
            return receipt_id, True
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def delete(self, receipt_id: str, delete_token_hash: str) -> bool:
        """Token-check and immediately delete one sample while recording restore protection."""
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            self._ensure_ledger(connection)
            row = connection.execute("SELECT delete_token_hash, idempotency_hash FROM contributions WHERE receipt_id = ?", (receipt_id,)).fetchone()
            if not row:
                # Opaque receipt IDs make retrying an already completed deletion harmless.
                connection.commit()
                entries = self.tombstones.entries()
                receipt_hash = hashlib.sha256(receipt_id.encode("ascii")).hexdigest()
                return f"x {receipt_hash} {delete_token_hash}" in entries
            if not hmac.compare_digest(row[0], delete_token_hash):
                connection.rollback()
                return False
            self.tombstones.add(receipt_id, row[1], row[0])
            connection.execute("DELETE FROM contributions WHERE receipt_id = ?", (receipt_id,))
            connection.commit()
            return True
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def verify_receipt(self, receipt_id: str, delete_token: str) -> bool:
        """Verify the user-held delete token against one active durable receipt without returning record data."""
        if not isinstance(receipt_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32}", receipt_id):
            return False
        if not isinstance(delete_token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32}", delete_token):
            return False
        connection = self._connect()
        try:
            row = connection.execute("SELECT delete_token_hash FROM contributions WHERE receipt_id = ?", (receipt_id,)).fetchone()
            supplied = hashlib.sha256(delete_token.encode("ascii")).hexdigest()
            return bool(row and hmac.compare_digest(row[0], supplied))
        finally:
            connection.close()

    @lifecycle_locked
    def measurement_for_receipt(self, receipt_id: str) -> int | None:
        """Return only the normalized visible measurement needed for private evidence review."""
        if not isinstance(receipt_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32}", receipt_id):
            return None
        connection = self._connect()
        try:
            row = connection.execute("SELECT record_json, expires_at FROM contributions WHERE receipt_id = ?", (receipt_id,)).fetchone()
            if not row or row[1] <= iso(datetime.now(timezone.utc)):
                return None
            record = json.loads(row[0])
            measure = record.get("measurement") if isinstance(record, dict) else None
            visible_weight = measure.get("visibleWeight") if isinstance(measure, dict) else None
            return visible_weight if type(visible_weight) is int and 1 <= visible_weight <= MAX_VISIBLE_WEIGHT else None
        finally:
            connection.close()

    @lifecycle_locked
    def admission_measurement(self, receipt_id: str, now: datetime) -> dict[str, str | int] | None:
        """Return only active normalized measurement fields needed for evidence admission."""
        if not isinstance(receipt_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32}", receipt_id):
            return None
        now = ensure_utc(now)
        connection = self._connect()
        try:
            row = connection.execute("SELECT record_json, created_at, expires_at FROM contributions WHERE receipt_id = ?", (receipt_id,)).fetchone()
        finally:
            connection.close()
        if not row or row[2] <= iso(now):
            return None
        record = json.loads(row[0])
        measurement = record.get("measurement") if isinstance(record, dict) else None
        if not isinstance(measurement, dict):
            return None
        visible_weight = measurement.get("visibleWeight")
        capture_at = measurement.get("captureAt")
        method = measurement.get("method")
        if type(visible_weight) is not int or not 1 <= visible_weight <= MAX_VISIBLE_WEIGHT:
            return None
        if not isinstance(capture_at, str) or method not in ("friendlyChallenge", "battleDayWar"):
            return None
        return {"visibleWeight": visible_weight, "captureAt": capture_at, "captureMethod": method, "submittedAt": row[1], "expiresAt": row[2]}

    def _ensure_ledger(self, connection: sqlite3.Connection) -> None:
        """Initialize only a genuinely empty store; fail closed if an existing ledger vanished."""
        initialized = connection.execute("SELECT value FROM intake_meta WHERE key = 'ledger_initialized'").fetchone()
        row_count = connection.execute("SELECT count(*) FROM contributions").fetchone()[0]
        if self.tombstones.path.exists():
            self.tombstones.entries()
        elif initialized or row_count:
            raise RuntimeError("Tombstone ledger is missing; refusing intake or restore writes.")
        else:
            self.tombstones.initialize()
        connection.execute("INSERT OR IGNORE INTO intake_meta (key, value) VALUES ('ledger_initialized', 'v1')")


class ConflictError(ValueError):
    """An idempotency key is being replayed with different normalized data."""


class CapacityError(RuntimeError):
    """The bounded anonymous store has reached its active-row ceiling."""


class EphemeralRateLimiter:
    """Bound in-memory request counts without writing client addresses to disk."""

    def __init__(self, limit: int = 120, window_seconds: int = 900, max_clients: int = 4096):
        """Set bounded process-memory request limits."""
        self.limit = limit
        self.window_seconds = window_seconds
        self.max_clients = max_clients
        self.events: dict[str, list[float]] = {}

    def allow(self, client_key: str, now: float | None = None) -> bool:
        """Apply bounded process-memory throttling without persisting client addresses."""
        now = now if now is not None else time.monotonic()
        cutoff = now - self.window_seconds
        for key in list(self.events):
            kept = [at for at in self.events[key] if at > cutoff]
            if kept:
                self.events[key] = kept
            else:
                del self.events[key]
        if client_key not in self.events and len(self.events) >= self.max_clients:
            return False
        events = self.events.setdefault(client_key, [])
        if len(events) >= self.limit:
            return False
        events.append(now)
        return True


class ResearchService:
    """Expose exact same-origin public routes and a separately signed private claim route."""

    def __init__(self, store: ResearchStore, *, allowed_origin: str, token_secret: bytes, enabled: bool = False, clock: Callable[[], datetime] | None = None, trusted_proxy_addr: str | None = None, evidence_store: Any | None = None, admission_enabled: bool = False, admission_secret: bytes = b"", admission_store: AdmissionClaimStore | None = None):
        """Configure an exact-origin service that stays unavailable unless enabled."""
        self.store = store
        self.lifecycle_lock = store.lifecycle_lock
        self.evidence_store = evidence_store
        self.admission_enabled = admission_enabled
        self.admission_secret = admission_secret
        self.admission_store = admission_store
        self.allowed_origin = allowed_origin
        self.token_secret = token_secret
        self.enabled = enabled
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.trusted_proxy_addr = trusted_proxy_addr
        if trusted_proxy_addr is not None:
            try:
                ipaddress.ip_address(trusted_proxy_addr)
            except ValueError as error:
                raise ValueError("Trusted proxy address must be one exact IP address.") from error
        if evidence_store is not None and evidence_store.lifecycle_lock.path != store.lifecycle_lock.path:
            raise ValueError("Research and evidence stores must share one lifecycle lock path.")
        if admission_store is not None and admission_store.lifecycle_lock.path != store.lifecycle_lock.path:
            raise ValueError("Admission, research and evidence stores must share one lifecycle lock path.")
        self.limiter = EphemeralRateLimiter()
        self.global_limiter = EphemeralRateLimiter(limit=MAX_REQUESTS_PER_DAY, window_seconds=86_400, max_clients=1)
        if enabled and (not valid_origin(allowed_origin) or len(token_secret) < 32):
            raise ValueError("Enabled service requires an exact HTTPS origin and a 32-byte token secret.")
        if admission_enabled and (len(admission_secret) < 32 or admission_store is None or evidence_store is None):
            raise ValueError("Enabled evidence admission requires its own 32-byte secret, claim ledger, and evidence store.")
        if admission_enabled and (hmac.compare_digest(admission_secret, token_secret) or hmac.compare_digest(admission_secret, evidence_store.dedupe_secret)):
            raise ValueError("Evidence admission secret must be distinct from research and evidence secrets.")

    def __call__(self, environ: dict[str, Any], start_response: Callable[..., Any]) -> list[bytes]:
        """Dispatch exact public routes and the separately authenticated internal claim route."""
        if not self.enabled:
            return respond(start_response, 404, b"")
        path = environ.get("PATH_INFO", "")
        if path == INTERNAL_CLAIM_PATH:
            return self._claim_evidence(environ, start_response)
        method = environ.get("REQUEST_METHOD", "")
        if method != "POST":
            return respond(start_response, 405, b"", (("Allow", "POST"),))
        if environ.get("HTTP_ORIGIN") != self.allowed_origin:
            return respond(start_response, 403, error_body("Exact same-origin request required."))
        remote_addr = environ.get("REMOTE_ADDR", "")
        client_key = remote_addr if not is_loopback(remote_addr) else None
        if self.trusted_proxy_addr is not None and remote_addr == self.trusted_proxy_addr:
            try:
                client_key = str(ipaddress.ip_address(environ.get("HTTP_X_WEIGHT_LAB_CLIENT", "")))
            except ValueError:
                return respond(start_response, 403, error_body("Trusted proxy client address is required."))
        if not self.global_limiter.allow("service") or (client_key is not None and not self.limiter.allow(client_key)):
            return respond(start_response, 429, error_body("Request limit reached. Try again later."))
        if path == CREATE_PATH:
            return self._create(environ, start_response)
        match = re.fullmatch(re.escape(CREATE_PATH) + r"/([A-Za-z0-9_-]{32})/delete", path)
        if match:
            return self._delete(environ, start_response, match.group(1))
        match = re.fullmatch(re.escape(CREATE_PATH) + r"/([A-Za-z0-9_-]{32})/evidence", path)
        if match:
            return self._evidence(environ, start_response, match.group(1))
        return respond(start_response, 404, b"")

    @lifecycle_locked
    def _claim_evidence(self, environ: dict[str, Any], start_response: Callable[..., Any]) -> list[bytes]:
        """Admit one accepted evidence item for the authenticated Dusk worker only."""
        if not self.admission_enabled or self.admission_store is None or self.evidence_store is None:
            return respond(start_response, 404, b"")
        if environ.get("REQUEST_METHOD") != "POST":
            return respond(start_response, 405, b"", (("Allow", "POST"),))
        if environ.get("QUERY_STRING", ""):
            return respond(start_response, 404, b"")
        if environ.get("CONTENT_TYPE", "").split(";", 1)[0].strip().lower() != "application/json":
            return respond(start_response, 415, error_body("Content-Type must be application/json."))
        raw = read_body(environ, max_bytes=MAX_ADMISSION_BODY_BYTES)
        if isinstance(raw, int):
            return respond(start_response, raw, error_body("Private claim request is invalid or too large."))
        if not valid_admission_auth(environ, self.admission_secret, self.clock(), raw):
            return respond(start_response, 401, error_body("Authenticated Dusk service request required."))
        try:
            nonce = environ["HTTP_X_DUSK_NONCE"]
            signed_at = int(environ["HTTP_X_DUSK_TIMESTAMP"])
            try:
                nonce_consumed = self.admission_store.consume_nonce(nonce, signed_at, ensure_utc(self.clock()))
            except OverflowError:
                return respond(start_response, 503, error_body("Private admission replay protection is at capacity."))
            except Exception:
                return respond(start_response, 503, error_body("Private admission replay protection is unavailable."))
            if not nonce_consumed:
                return respond(start_response, 409, error_body("Dusk request nonce has already been used."))
            value = json.loads(raw.decode("utf-8", errors="strict"), object_pairs_hook=no_duplicate_keys)
            require_keys(value, {"receiptId", "evidenceId", "idempotencyKey"}, "Evidence claim")
            receipt_id = value["receiptId"]
            evidence_id = value["evidenceId"]
            idempotency_key = value["idempotencyKey"]
            if not isinstance(receipt_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32}", receipt_id):
                raise ValidationError("Evidence claim identifiers are invalid.")
            if not isinstance(evidence_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32}", evidence_id):
                raise ValidationError("Evidence claim identifiers are invalid.")
            if not isinstance(idempotency_key, str) or not TOKEN_RE.fullmatch(idempotency_key):
                raise ValidationError("A Dusk-generated idempotency key is required.")
            now = ensure_utc(self.clock())
            self.admission_store.purge_expired(now)
            idempotency_hash = self.admission_store.digest("idempotency", idempotency_key)
            receipt_hash = self.admission_store.digest("receipt", receipt_id)
            evidence_hash = self.admission_store.digest("evidence", evidence_id)
            prior = self.admission_store.get(idempotency_hash, receipt_hash, evidence_hash)
            if prior and prior["status"] == "PURGED":
                return respond(start_response, 410, error_body("This admitted claim cannot be recovered after receipt deletion or expiry."))
            measurement = self.store.admission_measurement(receipt_id, now)
            evidence = self.evidence_store.admission_metadata(evidence_id)
            if measurement is None:
                if prior:
                    self.admission_store.purge_receipt(receipt_hash)
                return respond(start_response, 410, error_body("Active contribution receipt is unavailable."))
            if evidence is None or evidence["receiptId"] != receipt_id:
                if prior:
                    self.admission_store.purge_receipt(receipt_hash)
                return respond(start_response, 403, error_body("Evidence does not match the requested active receipt."))
            if evidence["expiresAt"] <= iso(now):
                if prior:
                    self.admission_store.purge_receipt(receipt_hash)
                return respond(start_response, 410, error_body("Accepted evidence has expired."))
            if evidence["status"] == "PENDING_REVIEW" and prior is None:
                return respond(start_response, 202, json_body({"status": "pending-review"}))
            if evidence["status"] in ("WITHDRAWN", "DELETE_PENDING", "EXPIRED"):
                if prior:
                    self.admission_store.purge_receipt(receipt_hash)
                return respond(start_response, 410, error_body("Evidence is withdrawn, expired, or unavailable."))
            if evidence["status"] == "REJECTED":
                return respond(start_response, 403, error_body("Evidence was rejected by staff."))
            if prior and (evidence["status"] != "ACCEPTED" or evidence["reviewReason"] != "visible_weight_and_context"):
                self.admission_store.purge_receipt(receipt_hash)
                return respond(start_response, 410, error_body("Previously admitted evidence is no longer active."))
            if prior is None:
                if evidence["status"] != "ACCEPTED" or evidence["reviewReason"] != "visible_weight_and_context" or not evidence["reviewedAt"]:
                    return respond(start_response, 403, error_body("Only staff-accepted evidence for an active receipt can be admitted."))
                accepted_at = evidence["reviewedAt"]
                claim_id = token(self.admission_secret, "claim:" + idempotency_hash)
                self.admission_store.reserve(
                    idempotency_hash=idempotency_hash,
                    receipt_hash=receipt_hash,
                    evidence_hash=evidence_hash,
                    claim_id=claim_id,
                    accepted_at=accepted_at,
                    expires_at=min(measurement["expiresAt"], evidence["expiresAt"]),
                )
                prior = {"claimId": claim_id, "acceptedAt": accepted_at, "status": "ADMITTED"}
            if not prior["acceptedAt"] or not re.fullmatch(r"[0-9a-f]{64}", evidence["contentDigest"]):
                self.admission_store.purge_receipt(receipt_hash)
                return respond(start_response, 410, error_body("Previously admitted evidence details are unavailable."))
            fingerprint = self.admission_store.digest("fingerprint", evidence["contentDigest"])
            unsigned = {
                "protocol": "dusk-weight-lab-evidence-claim-v1",
                "claimId": prior["claimId"],
                "receiptId": receipt_id,
                "evidenceId": evidence_id,
                "visibleWeight": measurement["visibleWeight"],
                "captureAt": measurement["captureAt"],
                "captureMethod": measurement["captureMethod"],
                "submittedAt": measurement["submittedAt"],
                "acceptedAt": prior["acceptedAt"],
                "evidenceFingerprint": fingerprint,
            }
            response = {**unsigned, "claimAttestation": self.admission_store.digest("attestation", canonical_json(unsigned))}
            body = json_body(response)
            if len(body) > MAX_ADMISSION_BODY_BYTES:
                raise RuntimeError("Private admission response exceeded its fixed bound.")
            return respond(start_response, 200, body)
        except (UnicodeDecodeError, json.JSONDecodeError, ValidationError) as error:
            return respond(start_response, 400, error_body(str(error)))
        except AdmissionConflict as error:
            return respond(start_response, 409, error_body(str(error)))
        except OverflowError:
            return respond(start_response, 503, error_body("Private evidence claim ledger is at capacity."))
        except Exception:
            return respond(start_response, 500, error_body("Private evidence claim could not be confirmed."))

    @lifecycle_locked
    def _create(self, environ: dict[str, Any], start_response: Callable[..., Any]) -> list[bytes]:
        """Validate consented input and return only a receipt after SQLite commits."""
        if environ.get("CONTENT_TYPE", "").split(";", 1)[0].strip().lower() != "application/json":
            return respond(start_response, 415, error_body("Content-Type must be application/json."))
        raw = read_body(environ)
        if isinstance(raw, int):
            return respond(start_response, raw, error_body("Request body is invalid or too large."))
        key = environ.get("HTTP_IDEMPOTENCY_KEY", "")
        if not TOKEN_RE.fullmatch(key):
            return respond(start_response, 400, error_body("A fresh random idempotency key is required."))
        try:
            value = json.loads(raw.decode("utf-8", errors="strict"), object_pairs_hook=no_duplicate_keys)
            record = validate_payload(value, self.clock())
            idem_hash = hmac_hex(self.token_secret, "idempotency:" + key)
            digest = hmac_hex(self.token_secret, "record:" + canonical_json(record))
            receipt_id = token(self.token_secret, "receipt:" + key)
            delete_token = token(self.token_secret, "delete:" + key)
            if self.evidence_store is not None:
                self.evidence_store.purge_expired(self.clock())
            self.store.purge_expired(self.clock())
            if self.admission_store is not None:
                self.admission_store.purge_expired(self.clock())
            saved_id, created = self.store.create(
                idempotency_hash=idem_hash,
                record_digest=digest,
                receipt_id=receipt_id,
                delete_token_hash=hashlib.sha256(delete_token.encode("ascii")).hexdigest(),
                record=record,
                now=self.clock(),
            )
            status = 201 if created else 200
            return respond(start_response, status, json_body({"receiptId": saved_id, "deleteToken": delete_token, "evidenceStatus": "self-reported", "expiresAfterDays": 365}))
        except (UnicodeDecodeError, json.JSONDecodeError, ValidationError, ConflictError) as error:
            status = 409 if isinstance(error, ConflictError) else 400
            return respond(start_response, status, error_body(str(error)))
        except CapacityError as error:
            return respond(start_response, 503, error_body(str(error)))
        except Exception:
            return respond(start_response, 500, error_body("Contribution could not be saved. Manual entry remains available."))

    @lifecycle_locked
    def _delete(self, environ: dict[str, Any], start_response: Callable[..., Any], receipt_id: str) -> list[bytes]:
        """Authenticate a deletion token and remove the linked research record."""
        if environ.get("CONTENT_TYPE", "").split(";", 1)[0].strip().lower() != "application/json":
            return respond(start_response, 415, error_body("Content-Type must be application/json."))
        raw = read_body(environ)
        if isinstance(raw, int):
            return respond(start_response, raw, error_body("Request body is invalid or too large."))
        try:
            value = json.loads(raw.decode("utf-8", errors="strict"), object_pairs_hook=no_duplicate_keys)
            require_keys(value, {"deleteToken"}, "Deletion request")
            delete_token = value["deleteToken"]
            if not isinstance(delete_token, str) or not TOKEN_RE.fullmatch(delete_token):
                raise ValidationError("A valid deletion token is required.")
            with self.store.lifecycle_lock.hold():
                delete_token_hash = hashlib.sha256(delete_token.encode("ascii")).hexdigest()
                active_receipt = self.store.verify_receipt(receipt_id, delete_token)
                if active_receipt and self.evidence_store is not None:
                    if self.admission_store is not None:
                        self.admission_store.purge_receipt(self.admission_store.digest("receipt", receipt_id))
                    self.evidence_store.withdraw_for_receipt(receipt_id, delete_token)
                valid = self.store.delete(receipt_id, delete_token_hash)
            if not valid:
                return respond(start_response, 403, error_body("Receipt or deletion token is invalid."))
            return respond(start_response, 200, json_body({"deleted": True, "activeStoreDeleted": True, "backupExpiryDays": BACKUP_MAX_AGE_DAYS}))
        except (UnicodeDecodeError, json.JSONDecodeError, ValidationError) as error:
            return respond(start_response, 400, error_body(str(error)))
        except Exception:
            return respond(start_response, 500, error_body("Deletion could not be confirmed."))

    @lifecycle_locked
    def _evidence(self, environ: dict[str, Any], start_response: Callable[..., Any], receipt_id: str) -> list[bytes]:
        """Accept only one redacted image and one receipt delete token for private review."""
        if self.evidence_store is None:
            return respond(start_response, 503, error_body("Private evidence intake is unavailable."))
        content_type = environ.get("CONTENT_TYPE", "")
        if not content_type.lower().startswith("multipart/form-data;"):
            return respond(start_response, 415, error_body("Evidence must be submitted as multipart form data."))
        raw = read_body(environ, max_bytes=MAX_EVIDENCE_BODY_BYTES)
        if isinstance(raw, int):
            return respond(start_response, raw, error_body("Evidence request body is invalid or too large."))
        try:
            fields = parse_evidence_multipart(content_type, raw)
            require_keys(fields, {"deleteToken", "image"}, "Evidence request")
            delete_token = fields["deleteToken"]
            if not isinstance(delete_token, str) or not TOKEN_RE.fullmatch(delete_token):
                raise ValidationError("A valid receipt deletion token is required.")
            evidence_id = self.evidence_store.submit(receipt_id, fields["image"], delete_token=delete_token, now=self.clock())
            return respond(start_response, 201, json_body({"evidenceId": evidence_id, "status": "pending-review"}))
        except (ValidationError, ValueError) as error:
            return respond(start_response, 400, error_body(str(error)))
        except Exception:
            return respond(start_response, 500, error_body("Screenshot could not be stored for private review."))


def validate_payload(value: Any, now: datetime) -> dict[str, Any]:
    """Allowlist and normalize a self-reported sample without accepting identity or raw exports."""
    schema_version = value.get("schemaVersion") if isinstance(value, dict) else None
    if type(schema_version) is not int:
        raise ValidationError("Unsupported contribution schema version.")
    if schema_version == 2:
        require_keys(value, {"schemaVersion", "consent", "consentVersion", "townHall", "exportCapturedAt", "source", "defenses", "measurement"}, "Contribution")
    elif schema_version == 3:
        require_keys(value, {"schemaVersion", "consent", "consentVersion", "townHall", "exportCapturedAt", "source", "defenses", "researchProfile", "measurement"}, "Contribution")
    else:
        raise ValidationError("Unsupported contribution schema version.")
    if value["consent"] is not True:
        raise ValidationError("Explicit research consent is required.")
    expected_consent = "weight-research-v2" if schema_version == 2 else "weight-research-v3"
    if value["consentVersion"] != expected_consent:
        raise ValidationError("Unsupported research consent version.")
    town_hall = integer(value["townHall"], "Town Hall", 17, 19)
    export_captured_at = parse_timestamp(value["exportCapturedAt"])
    now = ensure_utc(now)
    if export_captured_at < now - MAX_EXPORT_AGE or export_captured_at > now + MAX_FUTURE_SKEW:
        raise ValidationError("Village export must be from the last 24 hours and cannot be in the future.")
    source = value["source"]
    require_keys(source, {"schema", "parser", "catalog"}, "Source")
    if any(not isinstance(source[key], str) or not VERSION_RE.fullmatch(source[key]) for key in ("schema", "parser", "catalog")):
        raise ValidationError("Source versions must be short version identifiers.")
    expected_parser = "weight-lab-native-import-v1" if schema_version == 2 else "weight-lab-native-import-v2"
    if source["schema"] != "coc-native-v1" or source["catalog"] != WEIGHT_CATALOG_SNAPSHOT or source["parser"] != expected_parser:
        raise ValidationError("Native export schema or catalog snapshot is not supported by this intake version.")
    defenses = value["defenses"]
    if not isinstance(defenses, list) or not 1 <= len(defenses) <= MAX_DEFENSE_ROWS:
        raise ValidationError("Defense list must contain 1 to 200 normalized records.")
    cleaned_defenses = []
    seen = set()
    copies_by_id: dict[int, int] = {}
    total_count = 0
    for item in defenses:
        require_keys(item, {"buildingId", "level", "count", "upgrading"}, "Defense record")
        building_id = integer(item["buildingId"], "Building ID", 1, 2_147_483_647)
        if building_id not in ALLOWED_BUILDING_IDS:
            raise ValidationError("Defense list includes an unsupported building ID.")
        level = integer(item["level"], "Defense level", 0, 100)
        count = integer(item["count"], "Defense count", 1, MAX_COUNT)
        if not isinstance(item["upgrading"], bool):
            raise ValidationError("Defense upgrade status must be boolean.")
        if level == 0 and not item["upgrading"]:
            raise ValidationError("Level zero requires an in-progress construction status.")
        max_level = MAX_LEVEL_BY_TOWN_HALL[building_id][town_hall]
        copy_limit = COPY_LIMIT_BY_TOWN_HALL[building_id][town_hall]
        if copy_limit < 1 or level > max_level or (item["upgrading"] and level >= max_level):
            raise ValidationError("Defense level or upgrade state is unavailable at this Town Hall in the pinned catalog.")
        merge_candidate_level = {1000009: 21, 1000067: 7}.get(building_id)
        if merge_candidate_level is not None and level != merge_candidate_level:
            raise ValidationError("Merge inputs must be represented only at their verified candidate level.")
        row_key = (building_id, level, item["upgrading"])
        if row_key in seen:
            raise ValidationError("Duplicate defense records are not allowed.")
        seen.add(row_key)
        total_count += count
        if total_count > 10_000:
            raise ValidationError("Total defense count exceeds the bounded import range.")
        copies_by_id[building_id] = copies_by_id.get(building_id, 0) + count
        if copies_by_id[building_id] > copy_limit:
            raise ValidationError("Defense records exceed the verified per-building Town Hall copy limit.")
        cleaned_defenses.append({"buildingId": building_id, "level": level, "count": count, "upgrading": item["upgrading"]})

    measure = value["measurement"]
    if not isinstance(measure, dict):
        raise ValidationError("Measurement must be an object.")
    mode = measure.get("mode")
    expected = {"mode", "captureAt", "method", "visibleWeight"} if mode == "visible" else {"mode", "captureAt", "method", "storageValue"} if mode == "warStorage" else set()
    if not expected:
        raise ValidationError("Measurement mode must be visible or warStorage.")
    require_keys(measure, expected, "Measurement")
    captured_at = parse_timestamp(measure["captureAt"])
    now = ensure_utc(now)
    if captured_at < now - MAX_CAPTURE_AGE or captured_at > now + MAX_FUTURE_SKEW:
        raise ValidationError("Measurement must be from the last 24 hours and cannot be in the future.")
    method = measure["method"]
    if method not in ("friendlyChallenge", "battleDayWar"):
        raise ValidationError("Capture method must be a friendly challenge or battle-day war.")
    if mode == "visible":
        visible_weight = integer(measure["visibleWeight"], "Visible defensive weight", 1, MAX_VISIBLE_WEIGHT)
    else:
        storage_value = integer(measure["storageValue"], "War gold storage value", 1, MAX_VISIBLE_WEIGHT // 5)
        visible_weight = storage_value * 5
    cleaned_defenses.sort(key=lambda row: (row["buildingId"], row["level"], row["upgrading"], row["count"]))
    cleaned_profile = validate_research_profile(value["researchProfile"], town_hall) if schema_version == 3 else None
    normalized = {
        "schemaVersion": schema_version,
        "consentVersion": value["consentVersion"],
        "townHall": town_hall,
        "exportCapturedAt": iso(export_captured_at),
        "source": dict(source),
        "defenses": cleaned_defenses,
        "measurement": {"visibleWeight": visible_weight, "captureAt": iso(captured_at), "method": method, "sourceMode": mode},
        "evidenceStatus": "self-reported",
    }
    if cleaned_profile is not None:
        normalized["researchProfile"] = cleaned_profile
    return normalized


def validate_research_profile(value: Any, town_hall: int) -> dict[str, Any]:
    """Validate additional export categories against the pinned item and TH catalog."""
    require_keys(value, {"coverage", "rows"}, "Research profile")
    coverage = value["coverage"]
    if not isinstance(coverage, dict) or set(coverage) != PROFILE_COVERAGE_KEYS:
        raise ValidationError("Research profile coverage must name every supported section.")
    cleaned_coverage = {}
    for section, status in coverage.items():
        require_keys(status, {"present", "unknownRows"}, "Research profile coverage section")
        if not isinstance(status["present"], bool):
            raise ValidationError("Research profile section presence must be boolean.")
        unknown_rows = integer(status["unknownRows"], "Unrecognized profile row count", 0, MAX_PROFILE_ROWS)
        if not status["present"] and unknown_rows:
            raise ValidationError("A missing research profile section cannot contain unrecognized rows.")
        cleaned_coverage[section] = {"present": status["present"], "unknownRows": unknown_rows}
    rows = value["rows"]
    if not isinstance(rows, list) or len(rows) > MAX_PROFILE_ROWS:
        raise ValidationError("Research profile must contain at most 250 normalized rows.")
    cleaned_rows = []
    seen = set()
    totals: dict[tuple[str, int], int] = {}
    for item in rows:
        require_keys(item, {"category", "id", "level", "count", "upgrading"}, "Research profile row")
        category = item["category"]
        if not isinstance(category, str):
            raise ValidationError("Research profile category is invalid.")
        if category not in PROFILE_CATALOG["categories"]:
            raise ValidationError("Research profile includes an unsupported category.")
        item_id = integer(item["id"], "Research profile item ID", 1, 2_147_483_647)
        catalog_item = PROFILE_CATALOG["categories"][category].get(str(item_id))
        if catalog_item is None:
            raise ValidationError("Research profile includes an unsupported item ID.")
        level = integer(item["level"], "Research profile level", 0, 1_000)
        count = integer(item["count"], "Research profile count", 1, MAX_COUNT)
        upgrading = item["upgrading"]
        if not isinstance(upgrading, bool):
            raise ValidationError("Research profile upgrade status must be boolean.")
        available_levels = [row[0] for row in catalog_item["levels"] if row[1] <= town_hall]
        max_level = max(available_levels, default=0)
        if level > max_level or (upgrading and level >= max_level):
            raise ValidationError("Research profile level or upgrade state is unavailable at this Town Hall in the pinned catalog.")
        if category not in ("wall", "trap") and count != 1:
            raise ValidationError("Research profile singleton items must have a count of one.")
        copy_limit = catalog_item.get("copyLimitByTownHall", {}).get(str(town_hall), 1)
        key = (category, item_id, level, upgrading)
        if key in seen:
            raise ValidationError("Duplicate research profile rows are not allowed.")
        seen.add(key)
        total_key = (category, item_id)
        totals[total_key] = totals.get(total_key, 0) + count
        if totals[total_key] > copy_limit:
            raise ValidationError("Research profile rows exceed the verified Town Hall copy limit.")
        section = {"wall": "walls", "trap": "traps", "hero": "heroes", "troop": "troops", "siegeMachine": "siegeMachines", "spell": "spells", "pet": "pets", "equipment": "equipment"}[category]
        if not cleaned_coverage[section]["present"]:
            raise ValidationError("Research profile rows cannot belong to a missing section.")
        cleaned_rows.append({"category": category, "id": item_id, "level": level, "count": count, "upgrading": upgrading})
    cleaned_rows.sort(key=lambda row: (row["category"], row["id"], row["level"], row["upgrading"], row["count"]))
    return {"coverage": cleaned_coverage, "rows": cleaned_rows}


def valid_origin(value: str) -> bool:
    """Accept only a bare HTTPS origin suitable for exact same-origin comparison."""
    if not isinstance(value, str):
        return False
    try:
        parsed = urlsplit(value)
        port = parsed.port
        host = parsed.hostname
    except ValueError:
        return False
    return parsed.scheme == "https" and bool(host) and (port is None or 1 <= port <= 65535) and not parsed.path and not parsed.query and not parsed.fragment and "?" not in value and "#" not in value and parsed.username is None and parsed.password is None


def is_loopback(value: str) -> bool:
    """Avoid treating every visitor behind a loopback proxy as one rate-limit client."""
    try:
        return ipaddress.ip_address(value).is_loopback
    except ValueError:
        return False


def read_body(environ: dict[str, Any], *, max_bytes: int = MAX_BODY_BYTES) -> bytes | int:
    """Read a bounded fixed-length body and reject transfer encodings or truncation."""
    if environ.get("HTTP_TRANSFER_ENCODING"):
        return 400
    try:
        length = int(environ.get("CONTENT_LENGTH", ""))
    except (TypeError, ValueError):
        return 400
    if length < 0:
        return 400
    if length > max_bytes:
        return 413
    body = environ["wsgi.input"].read(length)
    if len(body) != length:
        return 400
    return body


def valid_admission_auth(environ: dict[str, Any], secret: bytes, now: datetime, body: bytes) -> bool:
    """Verify the short-lived Dusk HMAC over route, nonce, timestamp and exact body bytes."""
    client = environ.get("HTTP_X_DUSK_CLIENT", "")
    timestamp = environ.get("HTTP_X_DUSK_TIMESTAMP", "")
    nonce = environ.get("HTTP_X_DUSK_NONCE", "")
    supplied = environ.get("HTTP_X_DUSK_SIGNATURE", "")
    if not isinstance(client, str) or not hmac.compare_digest(client.encode("utf-8"), b"weight-reward-worker"):
        return False
    if not isinstance(timestamp, str) or not re.fullmatch(r"[0-9]{10}", timestamp):
        return False
    if not isinstance(nonce, str) or not NONCE_RE.fullmatch(nonce):
        return False
    if not isinstance(supplied, str) or not re.fullmatch(r"[0-9a-f]{64}", supplied):
        return False
    now_epoch = int(ensure_utc(now).timestamp())
    if abs(now_epoch - int(timestamp)) > 60:
        return False
    body_hash = hashlib.sha256(body).hexdigest()
    canonical = "\n".join(("v1", "weight-reward-worker", "POST", INTERNAL_CLAIM_PATH, timestamp, nonce, body_hash))
    expected = hmac.new(secret, canonical.encode("ascii"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, supplied)


def parse_evidence_multipart(content_type: str, raw: bytes) -> dict[str, Any]:
    """Parse exactly two bounded multipart fields without accepting extra uploads."""
    from email import policy
    from email.parser import BytesParser

    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("ascii", errors="strict")
    message = BytesParser(policy=policy.default).parsebytes(header + raw)
    if not message.is_multipart() or message.get_content_type() != "multipart/form-data":
        raise ValidationError("Evidence multipart boundary is invalid.")
    boundary = message.get_boundary()
    if not boundary or len(boundary) > 70 or any(ord(char) < 33 or ord(char) > 126 for char in boundary):
        raise ValidationError("Evidence multipart boundary is invalid.")
    result: dict[str, Any] = {}
    parts = list(message.iter_parts())
    if len(parts) != 2:
        raise ValidationError("Evidence request must contain one deletion token and one image.")
    for part in parts:
        if part.get_content_disposition() != "form-data":
            raise ValidationError("Evidence multipart fields are invalid.")
        name = part.get_param("name", header="content-disposition")
        if name not in ("deleteToken", "image") or name in result:
            raise ValidationError("Evidence request contains duplicate or unsupported fields.")
        payload = part.get_payload(decode=True)
        if not isinstance(payload, bytes):
            raise ValidationError("Evidence multipart field is invalid.")
        if name == "deleteToken":
            try:
                result[name] = payload.decode("ascii", errors="strict")
            except UnicodeDecodeError as error:
                raise ValidationError("Receipt deletion token is invalid.") from error
        else:
            result[name] = payload
    return result


def no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Reject duplicate JSON object keys at every nesting level."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValidationError("Duplicate JSON keys are not allowed.")
        result[key] = value
    return result


def require_keys(value: Any, expected: set[str], label: str) -> None:
    """Require an object to contain exactly the approved field names."""
    if not isinstance(value, dict) or set(value) != expected:
        raise ValidationError(f"{label} has missing or unsupported fields.")


def integer(value: Any, label: str, minimum: int, maximum: int) -> int:
    """Validate a strict JSON integer while rejecting booleans and coercions."""
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
        raise ValidationError(f"{label} must be a whole number from {minimum} to {maximum}.")
    return value


def parse_timestamp(value: Any) -> datetime:
    """Parse a timezone-qualified ISO capture time for the 24-hour rule."""
    if not isinstance(value, str):
        raise ValidationError("Measurement time must be ISO 8601 text.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise ValidationError("Measurement time must be a valid ISO 8601 timestamp.") from error
    if parsed.tzinfo is None:
        raise ValidationError("Measurement time must include a timezone.")
    return ensure_utc(parsed)


def ensure_utc(value: datetime) -> datetime:
    """Require timezone-aware input and normalize it to UTC."""
    if value.tzinfo is None:
        raise ValidationError("A timezone is required.")
    return value.astimezone(timezone.utc)


def iso(value: datetime) -> str:
    """Format an aware timestamp as canonical UTC ISO text."""
    return ensure_utc(value).isoformat(timespec="seconds").replace("+00:00", "Z")


def canonical_json(value: Any) -> str:
    """Serialize normalized records deterministically for hashing and storage."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def hmac_hex(secret: bytes, value: str) -> str:
    """Derive an opaque stable keyed digest without persisting request credentials."""
    return hmac.new(secret, value.encode("utf-8"), hashlib.sha256).hexdigest()


def token(secret: bytes, value: str) -> str:
    """Create an opaque URL-safe receipt or deletion bearer token."""
    raw = hmac.new(secret, value.encode("utf-8"), hashlib.sha256).digest()[:24]
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def json_body(value: Any) -> bytes:
    """Serialize a response object as compact UTF-8 JSON."""
    return canonical_json(value).encode("utf-8")


def error_body(message: str) -> bytes:
    """Build a small safe JSON error response."""
    return json_body({"error": message})


def respond(start_response: Callable[..., Any], status: int, body: bytes, extra_headers: tuple[tuple[str, str], ...] = ()) -> list[bytes]:
    """Send a no-store response with fixed security headers and known status text."""
    phrases = {200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict", 410: "Gone", 413: "Payload Too Large", 415: "Unsupported Media Type", 429: "Too Many Requests", 500: "Internal Server Error", 503: "Service Unavailable"}
    headers = [("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer")]
    if body:
        headers += [("Content-Type", "application/json; charset=utf-8"), ("Content-Length", str(len(body)))]
    else:
        headers.append(("Content-Length", "0"))
    headers += list(extra_headers)
    start_response(f"{status} {phrases[status]}", headers)
    return [body]


class QuietRequestHandler(WSGIRequestHandler):
    """Keep the standard-library server from logging request paths or client addresses."""

    def log_message(self, format: str, *args: Any) -> None:
        """Suppress default request logging, which includes client addresses and paths."""
        return


def service_from_env() -> ResearchService:
    """Build the endpoint from explicit environment configuration, disabled by default."""
    enabled = os.environ.get("WEIGHT_RESEARCH_ENABLED", "0") == "1"
    admission_enabled = os.environ.get("WEIGHT_EVIDENCE_ADMISSION_ENABLED", "0") == "1"
    allowed_origin = os.environ.get("WEIGHT_RESEARCH_ALLOWED_ORIGIN", "")
    secret_text = os.environ.get("WEIGHT_RESEARCH_TOKEN_SECRET", "")
    admission_secret = os.environ.get("WEIGHT_EVIDENCE_ADMISSION_SECRET", "").encode("utf-8")
    if enabled and len(secret_text.encode("utf-8")) < 32:
        raise RuntimeError("Enabled intake requires WEIGHT_RESEARCH_TOKEN_SECRET with at least 32 bytes.")
    if admission_enabled and (not enabled or len(admission_secret) < 32):
        raise RuntimeError("Evidence admission requires enabled intake and WEIGHT_EVIDENCE_ADMISSION_SECRET with at least 32 bytes.")
    database = Path(os.environ.get("WEIGHT_RESEARCH_DB", "/var/lib/weight-research/research.sqlite3"))
    tombstones = Path(os.environ.get("WEIGHT_RESEARCH_TOMBSTONES", "/var/lib/weight-research-tombstones/tombstones.log"))
    witness = Path(os.environ.get("WEIGHT_RESEARCH_TOMBSTONE_WITNESS", "/var/lib/weight-research-control/ledger.sha256"))
    lifecycle_path = Path(os.environ.get("WEIGHT_RESEARCH_LIFECYCLE_LOCK", "/var/lib/weight-research-control/lifecycle.lock"))
    lock = CrossProcessLock(lifecycle_path)
    store = ResearchStore(database, tombstones, tombstone_witness_path=witness, lifecycle_lock=lock)
    evidence_store = None
    evidence_secret = os.environ.get("WEIGHT_EVIDENCE_DEDUPE_SECRET", "").encode("utf-8")
    if enabled and len(evidence_secret) < 32:
        raise RuntimeError("Enabled intake requires WEIGHT_EVIDENCE_DEDUPE_SECRET with at least 32 bytes.")
    if evidence_secret:
        if len(evidence_secret) < 32:
            raise RuntimeError("WEIGHT_EVIDENCE_DEDUPE_SECRET must contain at least 32 bytes.")
        from evidence import EvidenceStore
        evidence_store = EvidenceStore(
            Path(os.environ.get("WEIGHT_EVIDENCE_DB", "/var/lib/weight-research-private/evidence.sqlite3")),
            Path(os.environ.get("WEIGHT_EVIDENCE_OBJECTS", "/var/lib/weight-research-private/objects")),
            dedupe_secret=evidence_secret,
            receipt_verifier=store.verify_receipt,
            measurement_lookup=store.measurement_for_receipt,
            lifecycle_lock=lock,
        )
    admission_store = None
    if admission_enabled:
        admission_store = AdmissionClaimStore(
            Path(os.environ.get("WEIGHT_EVIDENCE_ADMISSION_DB", "/var/lib/weight-research-control/evidence-claims.sqlite3")),
            secret=admission_secret,
            lifecycle_lock=lock,
        )
    return ResearchService(
        store,
        allowed_origin=allowed_origin,
        token_secret=secret_text.encode("utf-8"),
        enabled=enabled,
        trusted_proxy_addr=os.environ.get("WEIGHT_RESEARCH_TRUSTED_PROXY_ADDR") or None,
        evidence_store=evidence_store,
        admission_enabled=admission_enabled,
        admission_secret=admission_secret,
        admission_store=admission_store,
    )


def main() -> None:
    """Run only a loopback listener or the bounded retention command when configured."""
    if "--purge-expired" in sys.argv:
        service = service_from_env()
        if not service.store.database_path.exists():
            raise SystemExit("No research store exists; retention maintenance has nothing to do.")
        service.store.replay_tombstones()
        if service.evidence_store is not None:
            service.evidence_store.purge_expired()
        print(f"Purged {service.store.purge_expired()} expired sanitized records.")
        if service.admission_store is not None:
            service.admission_store.purge_expired()
        return
    service = service_from_env()
    if not service.enabled:
        raise SystemExit("Weight research intake is disabled. Set WEIGHT_RESEARCH_ENABLED=1 only in an approved isolated environment.")
    host = os.environ.get("WEIGHT_RESEARCH_BIND", "127.0.0.1")
    if host not in ("127.0.0.1", "::1") and (host != "0.0.0.0" or not service.trusted_proxy_addr):
        raise SystemExit("A private network bind requires 0.0.0.0 and one exact trusted Caddy proxy address.")
    service.store.replay_tombstones()
    service.store.purge_expired()
    if service.admission_store is not None:
        service.admission_store.purge_expired()
    with make_server(host, int(os.environ.get("WEIGHT_RESEARCH_PORT", "8767")), service, handler_class=QuietRequestHandler) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
