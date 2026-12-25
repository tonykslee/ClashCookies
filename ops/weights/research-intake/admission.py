"""Private idempotency ledger for Dusk-authenticated evidence admission claims."""

from __future__ import annotations

import hashlib
import hmac
import os
import sqlite3
import stat
from datetime import datetime, timezone
from pathlib import Path

from lifecycle import CrossProcessLock, lifecycle_locked


MAX_CLAIM_ROWS = 1_000_000
MAX_NONCE_ROWS = 100_000


class AdmissionConflict(Exception):
    """An idempotency key or evidence item was already bound to another claim."""


class AdmissionClaimStore:
    """Retain opaque admission replay metadata outside research and evidence stores."""

    def __init__(self, database: Path, *, secret: bytes, lifecycle_lock: CrossProcessLock):
        if len(secret) < 32:
            raise ValueError("Evidence admission secret must contain at least 32 bytes.")
        self.database = Path(database).resolve()
        self.secret = secret
        self.lifecycle_lock = lifecycle_lock

    def _connect(self) -> sqlite3.Connection:
        self.database.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.database.parent, stat.S_IRWXU)
        connection = sqlite3.connect(self.database, timeout=5, isolation_level=None)
        connection.execute("PRAGMA busy_timeout=5000")
        connection.execute("PRAGMA journal_mode=DELETE")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("PRAGMA secure_delete=ON")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS claims (
                idempotency_hash TEXT PRIMARY KEY,
                receipt_hash TEXT NOT NULL,
                evidence_hash TEXT NOT NULL,
                claim_id TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL CHECK (status IN ('ADMITTED','PURGED')),
                accepted_at TEXT,
                expires_at TEXT NOT NULL,
                UNIQUE (receipt_hash, evidence_hash)
            )
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS nonces (
                nonce_hash TEXT PRIMARY KEY,
                expires_at TEXT NOT NULL
            )
        """)
        try:
            os.chmod(self.database, stat.S_IRUSR | stat.S_IWUSR)
        except FileNotFoundError:
            pass
        return connection

    def digest(self, purpose: str, value: str) -> str:
        """Create a domain-separated opaque lookup key without retaining bearer IDs."""
        return hmac.new(self.secret, (purpose + ":" + value).encode("utf-8"), hashlib.sha256).hexdigest()

    @lifecycle_locked
    def consume_nonce(self, nonce: str, signed_at: int, now: datetime) -> bool:
        """Durably consume a signed nonce until its last possible valid second."""
        nonce_hash = self.digest("nonce", nonce)
        now_text = now.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        expires_at = datetime.fromtimestamp(signed_at + 61, timezone.utc)
        expires_text = expires_at.isoformat(timespec="seconds").replace("+00:00", "Z")
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("DELETE FROM nonces WHERE expires_at <= ?", (now_text,))
            if connection.execute("SELECT 1 FROM nonces WHERE nonce_hash = ?", (nonce_hash,)).fetchone():
                connection.rollback()
                return False
            if connection.execute("SELECT count(*) FROM nonces").fetchone()[0] >= MAX_NONCE_ROWS:
                raise OverflowError("Dusk admission nonce cache is at capacity.")
            connection.execute("INSERT INTO nonces (nonce_hash, expires_at) VALUES (?, ?)", (nonce_hash, expires_text))
            connection.commit()
            return True
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def get(self, idempotency_hash: str, receipt_hash: str, evidence_hash: str) -> dict[str, str] | None:
        """Return an exact prior claim, rejecting key or evidence rebinding."""
        connection = self._connect()
        try:
            by_key = connection.execute(
                "SELECT idempotency_hash, receipt_hash, evidence_hash, claim_id, status, accepted_at, expires_at FROM claims WHERE idempotency_hash = ?",
                (idempotency_hash,),
            ).fetchone()
            if by_key:
                if not hmac.compare_digest(by_key[1], receipt_hash) or not hmac.compare_digest(by_key[2], evidence_hash):
                    raise AdmissionConflict("Idempotency key is already bound to another evidence claim.")
                return dict(zip(("idempotencyHash", "receiptHash", "evidenceHash", "claimId", "status", "acceptedAt", "expiresAt"), by_key))
            by_evidence = connection.execute(
                "SELECT idempotency_hash FROM claims WHERE receipt_hash = ? AND evidence_hash = ?",
                (receipt_hash, evidence_hash),
            ).fetchone()
            if by_evidence:
                raise AdmissionConflict("Evidence has already been claimed with another idempotency key.")
            return None
        finally:
            connection.close()

    @lifecycle_locked
    def reserve(self, *, idempotency_hash: str, receipt_hash: str, evidence_hash: str, claim_id: str, accepted_at: str, expires_at: str) -> None:
        """Atomically reserve one evidence item and persist only opaque claim metadata."""
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            count = connection.execute("SELECT count(*) FROM claims").fetchone()[0]
            if count >= MAX_CLAIM_ROWS:
                raise OverflowError("Private evidence claim ledger is at its safe capacity.")
            connection.execute(
                "INSERT INTO claims (idempotency_hash, receipt_hash, evidence_hash, claim_id, status, accepted_at, expires_at) VALUES (?, ?, ?, ?, 'ADMITTED', ?, ?)",
                (idempotency_hash, receipt_hash, evidence_hash, claim_id, accepted_at, expires_at),
            )
            connection.commit()
        except sqlite3.IntegrityError as error:
            connection.rollback()
            raise AdmissionConflict("Evidence has already been claimed.") from error
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def purge_receipt(self, receipt_hash: str) -> int:
        """Immediately revoke retry payload reconstruction when receipt deletion starts."""
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            cursor = connection.execute(
                "UPDATE claims SET status = 'PURGED', accepted_at = NULL WHERE receipt_hash = ? AND status = 'ADMITTED'",
                (receipt_hash,),
            )
            connection.commit()
            return cursor.rowcount
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @lifecycle_locked
    def purge_expired(self, now: datetime | None = None) -> int:
        """Erase response reconstruction metadata when its source receipt expires."""
        now = now or datetime.now(timezone.utc)
        now_text = now.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            cursor = connection.execute(
                "UPDATE claims SET status = 'PURGED', accepted_at = NULL WHERE status = 'ADMITTED' AND expires_at <= ?",
                (now_text,),
            )
            connection.execute("DELETE FROM nonces WHERE expires_at <= ?", (now_text,))
            connection.commit()
            return cursor.rowcount
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()
