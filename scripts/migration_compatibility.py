#!/usr/bin/env python3
"""Bounded Prisma migration admission and the one known historical repair.

The historical migration files are immutable.  The compatibility action is a
preflight against the exact database state, followed by the unchanged Prisma
migration chain.  It is deliberately narrow: it only repairs the constraint
left behind by the 20260303170000 table rename and refuses every other state.
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit


HISTORICAL_RENAME = "20260303170000_rename_war_tables"
HISTORICAL_PK_REPAIR = "20260305010000_currentwar_clantag_pk"
HISTORICAL_PREDECESSOR = "20260226183000_add_war_event_log_subscription"
HISTORICAL_CWL_BASELINE = "20260618120000_add_cwl_event_instances"
HISTORICAL_CWL_BASELINE_CHECKSUM = "55e55315cd7825d98ae5291d352bbe8320dfc4ff7c7172beb856572600ce6692"
CWL_BASELINE_AUTHENTICATED_CHECKSUM = "147ef25e67e46d84c4c799bd9bb0dd544f8fb427c7a02406fac5708ccdad9889"
CWL_BASELINE_COMPATIBILITY = "clashcookies.cwl-existing-schema-baseline-v1"
HISTORICAL_RAID = "20260508110000_add_raid_intel_layout_marks"
RAID_INCUMBENT_CHECKSUM = "f180568f95f4bc43c0c688ed921656174651e6cf35eb0f31c58da75b970e26fe"
RAID_CANDIDATE_CHECKSUM = "269a22b47ed9eee2c9c214217ec31190c6af3d82b9a914946fa2fa9a7f3344cd"
RAID_CATALOG_COMPATIBILITY = "clashcookies.raid-existing-schema-baseline-v1"
RAID_TABLE = "RaidIntelDistrictLayoutMark"
RAID_TABLE_COLUMNS = [
    {"name": "id", "type": "integer", "not_null": True},
    {"name": "guildId", "type": "text", "not_null": True},
    {"name": "sourceClanTag", "type": "character varying(16)", "not_null": True},
    {"name": "raidSeasonStartTime", "type": "timestamp(3) without time zone", "not_null": True},
    {"name": "defenderTag", "type": "character varying(16)", "not_null": True},
    {"name": "districtName", "type": "text", "not_null": True},
    {"name": "districtHallLevel", "type": "integer", "not_null": False},
    {"name": "layoutGrade", "type": "\"RaidIntelLayoutGrade\"", "not_null": True},
    {"name": "markedByDiscordUserId", "type": "text", "not_null": True},
    {"name": "createdAt", "type": "timestamp(3) without time zone", "not_null": True},
    {"name": "updatedAt", "type": "timestamp(3) without time zone", "not_null": True},
]
RAID_INDEX_LAYOUTS = {
    "incumbent": [
        {"name": "RaidIntelDistrictLayoutMark_guildId_defenderTag_idx", "access_method": "btree", "unique": False, "valid": True, "ready": True, "key_count": 2, "total_count": 2, "expression_key_count": 0, "columns": ["guildId", "defenderTag"], "included_columns": [], "predicate": None},
        {"name": "RaidIntelDistrictLayoutMark_guildId_sourceClanTag_raidSeasonStartTime_defenderTag_districtName_key", "access_method": "btree", "unique": True, "valid": True, "ready": True, "key_count": 5, "total_count": 5, "expression_key_count": 0, "columns": ["guildId", "sourceClanTag", "raidSeasonStartTime", "defenderTag", "districtName"], "included_columns": [], "predicate": None},
        {"name": "RaidIntelDistrictLayoutMark_guildId_sourceClanTag_raidSeasonStartTime_idx", "access_method": "btree", "unique": False, "valid": True, "ready": True, "key_count": 3, "total_count": 3, "expression_key_count": 0, "columns": ["guildId", "sourceClanTag", "raidSeasonStartTime"], "included_columns": [], "predicate": None},
    ],
    "candidate": [
        {"name": "RaidIntelLayoutMark_defender_idx", "access_method": "btree", "unique": False, "valid": True, "ready": True, "key_count": 2, "total_count": 2, "expression_key_count": 0, "columns": ["guildId", "defenderTag"], "included_columns": [], "predicate": None},
        {"name": "RaidIntelLayoutMark_scope_idx", "access_method": "btree", "unique": False, "valid": True, "ready": True, "key_count": 3, "total_count": 3, "expression_key_count": 0, "columns": ["guildId", "sourceClanTag", "raidSeasonStartTime"], "included_columns": [], "predicate": None},
        {"name": "RaidIntelLayoutMark_scope_key", "access_method": "btree", "unique": True, "valid": True, "ready": True, "key_count": 5, "total_count": 5, "expression_key_count": 0, "columns": ["guildId", "sourceClanTag", "raidSeasonStartTime", "defenderTag", "districtName"], "included_columns": [], "predicate": None},
    ],
}
SUPPORTED_BASELINE_FIRST_DELTA = "20261121120000_add_heatmapref_bucket_targets"
OLD_CONSTRAINT = "WarEventLogSubscription_pkey"
NEW_CONSTRAINT = "CurrentWar_pkey"
HISTORICAL_CHECKSUMS = {
    HISTORICAL_PREDECESSOR: "57b54b4101fdd4e3a5779b05c720eb92ac5b23a989f2ffb38acbe711965654a6",
    HISTORICAL_RENAME: "3c9b38c5caf9d3f146872b4bc049958b9c36ec350db640060ad816d6fdab2b17",
    HISTORICAL_PK_REPAIR: "5cc16232861b72a9422b1ce394cc7c18748c9685d09638197837ecf88bdc39f9",
}
HISTORICAL_PREFIX_REQUIRED = (HISTORICAL_PREDECESSOR, HISTORICAL_RENAME)
MAX_OUTPUT_BYTES = 256 * 1024
MAX_MIGRATION_ENTRIES = 4096
class MigrationCompatibilityError(RuntimeError):
    """Raised when migration state is missing, conflicting, or unsafe."""


def _automatic_sql_statements(source: str) -> list[list[str]]:
    """Lex a deliberately small PostgreSQL subset; unknown syntax is refused."""
    tokens: list[str] = []
    index = 0
    length = len(source)
    while index < length:
        char = source[index]
        if char.isspace():
            index += 1
            continue
        if source.startswith("--", index):
            newline = source.find("\n", index + 2)
            index = length if newline < 0 else newline + 1
            continue
        if source.startswith("/*", index):
            depth = 1
            index += 2
            while index < length and depth:
                if source.startswith("/*", index):
                    depth += 1
                    index += 2
                elif source.startswith("*/", index):
                    depth -= 1
                    index += 2
                else:
                    index += 1
            if depth:
                raise ValueError("unterminated block comment")
            continue
        if char == "$":
            raise ValueError("dollar-quoted or parameter syntax is unsupported")
        if char == "'":
            index += 1
            while index < length:
                if source[index] == "'":
                    if index + 1 < length and source[index + 1] == "'":
                        index += 2
                        continue
                    index += 1
                    break
                if source[index] == "\\":
                    raise ValueError("backslash in ordinary string literal is ambiguous")
                index += 1
            else:
                raise ValueError("unterminated string literal")
            tokens.append("STRING")
            continue
        if char == '"':
            index += 1
            while index < length:
                if source[index] == '"':
                    if index + 1 < length and source[index + 1] == '"':
                        index += 2
                        continue
                    index += 1
                    break
                index += 1
            else:
                raise ValueError("unterminated quoted identifier")
            tokens.append("IDENT")
            continue
        word = re.match(r"[A-Za-z_][A-Za-z0-9_$]*", source[index:])
        if word:
            tokens.append(word.group(0).upper())
            index += len(word.group(0))
            continue
        number = re.match(r"[0-9]+(?:\.[0-9]+)?", source[index:])
        if number:
            tokens.append("NUMBER")
            index += len(number.group(0))
            continue
        if char in "(),;.":
            tokens.append(char)
            index += 1
            continue
        raise ValueError("operator or SQL token is outside the automatic subset")
    statements: list[list[str]] = []
    current: list[str] = []
    for token in tokens:
        if token == ";":
            if current:
                statements.append(current)
                current = []
        else:
            current.append(token)
    if current:
        statements.append(current)
    return statements


_AUTOMATIC_SQL_SCALAR_TYPES = frozenset({
    "TEXT", "UUID", "BOOLEAN", "INTEGER", "INT", "BIGINT", "SMALLINT",
    "SERIAL", "BIGSERIAL", "JSON", "JSONB", "BYTEA", "DATE", "TIMESTAMP",
    "TIMESTAMPTZ", "TIME", "VARCHAR", "CHAR", "NUMERIC", "DECIMAL",
})
_AUTOMATIC_SQL_LITERAL_TOKENS = frozenset({"TRUE", "FALSE", "NULL", "CURRENT_TIMESTAMP", "STRING", "NUMBER"})


def _sql_type_end(tokens: list[str], index: int) -> int | None:
    """Return the end of a single supported type spelling, without expressions."""
    if index >= len(tokens):
        return None
    name = tokens[index]
    if name == "IDENT":  # quoted, already-existing enum or domain name
        return index + 1
    if name not in _AUTOMATIC_SQL_SCALAR_TYPES:
        return None
    index += 1
    if name in {"VARCHAR", "CHAR", "NUMERIC", "DECIMAL", "TIMESTAMP", "TIMESTAMPTZ", "TIME"} and index < len(tokens) and tokens[index] == "(":
        index += 1
        if index >= len(tokens) or tokens[index] != "NUMBER":
            return None
        index += 1
        if index < len(tokens) and tokens[index] == ",":
            index += 1
            if index >= len(tokens) or tokens[index] != "NUMBER":
                return None
            index += 1
        if index >= len(tokens) or tokens[index] != ")":
            return None
        index += 1
    return index


def _column_definition_safe(tokens: list[str]) -> bool:
    if len(tokens) < 2 or tokens[0] != "IDENT":
        return False
    index = _sql_type_end(tokens, 1)
    if index is None:
        return False
    if tokens[index:index + 2] == ["NOT", "NULL"]:
        index += 2
    if index < len(tokens) and tokens[index] == "DEFAULT":
        index += 1
        if index >= len(tokens) or tokens[index] not in _AUTOMATIC_SQL_LITERAL_TOKENS:
            return False
        index += 1
    return index == len(tokens)


def _split_top_level(tokens: list[str]) -> list[list[str]] | None:
    parts: list[list[str]] = []
    start = 0
    depth = 0
    for index, token in enumerate(tokens):
        if token == "(":
            depth += 1
        elif token == ")":
            depth -= 1
            if depth < 0:
                return None
        elif token == "," and depth == 0:
            parts.append(tokens[start:index])
            start = index + 1
    if depth != 0:
        return None
    parts.append(tokens[start:])
    return parts


def _identifier_list_safe(tokens: list[str]) -> bool:
    if len(tokens) < 3 or tokens[0] != "(" or tokens[-1] != ")":
        return False
    parts = _split_top_level(tokens[1:-1])
    return bool(parts) and all(len(part) == 1 and part[0] == "IDENT" for part in parts)


def _create_table_safe(tokens: list[str]) -> bool:
    index = 2
    if tokens[1:4] == ["TABLE", "IF", "NOT"]:
        if tokens[4:5] != ["EXISTS"]:
            return False
        index = 5
    if index >= len(tokens) or tokens[index] != "IDENT":
        return False
    index += 1
    if index + 1 >= len(tokens) or tokens[index] != "(":
        return False
    if tokens[-1] != ")":
        return False
    parts = _split_top_level(tokens[index + 1:-1])
    if not parts:
        return False
    for part in parts:
        if part[:3] == ["CONSTRAINT", "IDENT", "PRIMARY"] and len(part) >= 7 and part[3] == "KEY":
            if not _identifier_list_safe(part[4:]):
                return False
        elif not _column_definition_safe(part):
            return False
    return True


def _create_index_safe(tokens: list[str]) -> bool:
    index = 1
    if tokens[index:index + 1] == ["UNIQUE"]:
        index += 1
    if tokens[index:index + 1] != ["INDEX"]:
        return False
    index += 1
    if tokens[index:index + 3] == ["IF", "NOT", "EXISTS"]:
        index += 3
    if index >= len(tokens) or tokens[index] != "IDENT":
        return False
    index += 1
    if tokens[index:index + 2] != ["ON", "IDENT"]:
        return False
    index += 2
    return _identifier_list_safe(tokens[index:])


def _alter_add_column_safe(tokens: list[str]) -> bool:
    if len(tokens) < 5 or tokens[:3] != ["ALTER", "TABLE", "IDENT"] or tokens[3] != "ADD":
        return False
    index = 4
    if tokens[index:index + 1] == ["COLUMN"]:
        index += 1
    return _column_definition_safe(tokens[index:])


def _alter_add_foreign_key_safe(tokens: list[str]) -> bool:
    if len(tokens) < 13 or tokens[:4] != ["ALTER", "TABLE", "IDENT", "ADD"]:
        return False
    if tokens[4:7] != ["CONSTRAINT", "IDENT", "FOREIGN"] or tokens[7:9] != ["KEY", "("]:
        return False
    index = 7
    close = index + 2
    depth = 1
    while close < len(tokens) and depth:
        if tokens[close] == "(":
            depth += 1
        elif tokens[close] == ")":
            depth -= 1
        close += 1
    if depth or not _identifier_list_safe(tokens[index + 1:close]):
        return False
    local_columns = _split_top_level(tokens[index + 2:close - 1])
    index = close
    if tokens[index:index + 2] != ["REFERENCES", "IDENT"]:
        return False
    index += 2
    close = index
    if close >= len(tokens) or tokens[close] != "(":
        return False
    depth = 1
    close += 1
    while close < len(tokens) and depth:
        if tokens[close] == "(":
            depth += 1
        elif tokens[close] == ")":
            depth -= 1
        close += 1
    if depth or not _identifier_list_safe(tokens[index:close]):
        return False
    referenced_columns = _split_top_level(tokens[index + 1:close - 1])
    if local_columns is None or referenced_columns is None or len(local_columns) != len(referenced_columns):
        return False
    index = close
    seen_actions: set[str] = set()
    while index < len(tokens):
        if tokens[index:index + 2] != ["ON", "DELETE"]:
            if tokens[index:index + 2] != ["ON", "UPDATE"] or tokens[index + 2:index + 3] != ["CASCADE"]:
                return False
            if "UPDATE" in seen_actions:
                return False
            seen_actions.add("UPDATE")
            index += 3
        else:
            if tokens[index + 2:index + 3] == ["RESTRICT"]:
                if "DELETE" in seen_actions:
                    return False
                seen_actions.add("DELETE")
                index += 3
            elif tokens[index + 2:index + 4] == ["NO", "ACTION"]:
                if "DELETE" in seen_actions:
                    return False
                seen_actions.add("DELETE")
                index += 4
            else:
                return False
    return True


def _automatic_sql_statement_safe(tokens: list[str]) -> bool:
    """Recognize complete supported statement shapes, rejecting every leftover token."""
    if not tokens:
        return False
    if tokens[:2] == ["CREATE", "TYPE"]:
        values = tokens[6:-1]
        return len(tokens) >= 7 and tokens[2] == "IDENT" and tokens[3:5] == ["AS", "ENUM"] and tokens[5] == "(" and tokens[-1] == ")" and bool(values) and len(values) % 2 == 1 and all(token == "STRING" if index % 2 == 0 else token == "," for index, token in enumerate(values))
    if tokens[:2] == ["CREATE", "SEQUENCE"]:
        return (len(tokens) == 3 and tokens[2] == "IDENT") or (tokens[2:5] == ["IF", "NOT", "EXISTS"] and len(tokens) == 6 and tokens[5] == "IDENT")
    if tokens[:2] == ["CREATE", "INDEX"] or tokens[:3] == ["CREATE", "UNIQUE", "INDEX"]:
        return _create_index_safe(tokens)
    if tokens[:2] == ["CREATE", "TABLE"]:
        return _create_table_safe(tokens)
    if tokens[:4] == ["CREATE", "TABLE", "IF", "NOT"]:
        return _create_table_safe(tokens)
    if tokens[:4] == ["ALTER", "TABLE", "IDENT", "ADD"]:
        return _alter_add_column_safe(tokens) or _alter_add_foreign_key_safe(tokens)
    return False


def automatic_migration_sql_eligible(source: str | bytes) -> tuple[bool, str]:
    """Return fail-closed eligibility for routine migration release grammar."""
    try:
        text = source.decode("utf-8") if isinstance(source, bytes) else source
        statements = _automatic_sql_statements(text)
    except (UnicodeDecodeError, ValueError):
        return False, "migration SQL is malformed or uses unsupported syntax"
    if not statements:
        return False, "migration SQL contains no supported statements"
    for tokens in statements:
        if not _automatic_sql_statement_safe(tokens):
            return False, "migration SQL is outside the allowlisted additive grammar"
    return True, "allowlisted additive migration SQL"


def assert_automatic_migration_sql_safe(candidate_root: Path, incumbent_root: Path) -> None:
    """Receiver policy check over exact prepared SQL, independent of the launcher."""
    candidate_inventory = migration_inventory(candidate_root)
    incumbent_inventory = migration_inventory(incumbent_root)
    validate_candidate_extends_incumbent(incumbent_inventory, candidate_inventory)
    incumbent_names = {item["name"] for item in incumbent_inventory}
    for item in candidate_inventory:
        if item["name"] in incumbent_names:
            continue
        path = candidate_root / "prisma" / "migrations" / item["name"] / "migration.sql"
        _require(path.is_file() and not path.is_symlink(), f"automatic migration SQL path is unsafe: {item['name']}")
        eligible, reason = automatic_migration_sql_eligible(_migration_bytes(path))
        _require(eligible, f"automatic migration is blocked for exceptional owner review ({item['name']}): {reason}")


def _fail(message: str) -> None:
    raise MigrationCompatibilityError(message)


def _require(condition: bool, message: str) -> None:
    if not condition:
        _fail(message)


def _canonical(value: Any) -> bytes:
    try:
        return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as error:
        _fail(f"migration evidence is not canonical JSON: {error}")


def _migration_bytes(path: Path) -> bytes:
    """Hash the bytes Prisma hashes, independent of checkout line endings."""
    _require(path.is_file() and not path.is_symlink(), "candidate Prisma migration entry is unavailable")
    return path.read_bytes().replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def _migration_checksum_variants(data: bytes) -> list[str]:
    """Compute only line-ending variants derived from authenticated bytes."""
    canonical = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    crlf = canonical.replace(b"\n", b"\r\n")
    return sorted({hashlib.sha256(data).hexdigest(), hashlib.sha256(canonical).hexdigest(), hashlib.sha256(crlf).hexdigest()})


def migration_inventory(runtime_root: Path) -> list[dict[str, Any]]:
    """Return the authenticated application migration inventory."""
    root = runtime_root / "prisma" / "migrations"
    _require(root.is_dir() and not root.is_symlink(), "candidate Prisma migration directory is unavailable")
    entries: list[dict[str, Any]] = []
    for directory in sorted(root.iterdir(), key=lambda item: item.name):
        if not directory.is_dir() or directory.is_symlink():
            continue
        migration = directory / "migration.sql"
        if not migration.exists():
            continue
        _require(migration.is_file() and not migration.is_symlink(), "candidate Prisma migration entry is unsafe")
        _require(re.fullmatch(r"[0-9]{14}_[A-Za-z0-9_]+", directory.name) is not None, "candidate Prisma migration name is malformed")
        raw = migration.read_bytes()
        entry: dict[str, Any] = {"name": directory.name, "path": f"prisma/migrations/{directory.name}/migration.sql", "sha256": hashlib.sha256(_migration_bytes(migration)).hexdigest(), "checksum_variants": _migration_checksum_variants(raw)}
        if directory.name == HISTORICAL_CWL_BASELINE:
            # This is an authenticated inventory declaration, not a generic
            # checksum exception.  Admission still requires the read-only
            # schema/data evidence returned by inspect_database().
            entry["historical_compatibility"] = CWL_BASELINE_COMPATIBILITY
            entry["historical_compatibility_checksum"] = HISTORICAL_CWL_BASELINE_CHECKSUM
            entry["authenticated_checksum"] = entry["sha256"]
        entries.append(entry)
    _require(0 < len(entries) <= MAX_MIGRATION_ENTRIES, "candidate Prisma migration inventory is empty or oversized")
    return entries


def _migration_checksum_candidates(item: dict[str, str]) -> set[str]:
    """Return the canonical checksum and the exact checkout-byte checksum.

    Prisma records the bytes it receives.  A protected Windows database can
    therefore contain a CRLF checksum while the authenticated runtime
    inventory is LF-canonicalized for Linux.  Both forms are accepted only
    when they are the same migration content; a changed migration has no
    accepted checksum.
    """
    variants = item.get("checksum_variants")
    if variants is None:
        return {item["sha256"]}
    _require(isinstance(variants, list) and all(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None for value in variants), "authenticated migration checksum variants are malformed")
    _require(item["sha256"] in variants, "authenticated migration checksum variants omit the canonical checksum")
    return set(variants)


def _cwl_compatibility_is_valid(item: dict[str, Any], compatibility: dict[str, Any] | None) -> bool:
    return (
        item.get("name") == HISTORICAL_CWL_BASELINE
        and item.get("historical_compatibility") == CWL_BASELINE_COMPATIBILITY
        and item.get("historical_compatibility_checksum") == HISTORICAL_CWL_BASELINE_CHECKSUM
        and item.get("authenticated_checksum") == CWL_BASELINE_AUTHENTICATED_CHECKSUM
        and item.get("sha256") == CWL_BASELINE_AUTHENTICATED_CHECKSUM
        and isinstance(compatibility, dict)
        and compatibility.get("contract") == CWL_BASELINE_COMPATIBILITY
        and compatibility.get("version") == 1
        and compatibility.get("migration_name") == HISTORICAL_CWL_BASELINE
        and compatibility.get("checksum") == HISTORICAL_CWL_BASELINE_CHECKSUM
        and compatibility.get("authenticated_checksum") == CWL_BASELINE_AUTHENTICATED_CHECKSUM
        and compatibility.get("required_columns") is True
        and compatibility.get("partial_unique_current_clan_index") is True
        and compatibility.get("event_instance_fk_valid") is True
        and compatibility.get("current_duplicate_clan_tags") == 0
        and compatibility.get("orphan_event_instance_ids") == 0
    )


def _history_checksum_matches(item: dict[str, Any], checksum: str, compatibility: dict[str, Any] | None = None) -> bool:
    return checksum in _migration_checksum_candidates(item) or (checksum == HISTORICAL_CWL_BASELINE_CHECKSUM and _cwl_compatibility_is_valid(item, compatibility))


def _history_matches(applied: list[dict[str, str]], expected: list[dict[str, Any]], compatibility: dict[str, Any] | None = None) -> bool:
    if len(applied) != len(expected):
        return False
    expected_by_name = {item["name"]: item for item in expected}
    if len(expected_by_name) != len(expected):
        return False
    seen: set[str] = set()
    for actual in applied:
        name = actual.get("name")
        if not isinstance(name, str) or name in seen or name not in expected_by_name:
            return False
        if not _history_checksum_matches(expected_by_name[name], str(actual.get("checksum")), compatibility):
            return False
        seen.add(name)
    return seen == set(expected_by_name)


def _validate_raid_catalog(catalog: dict[str, Any], database_checksum: str) -> str:
    """Validate the exact read-only catalog shape for the permitted Raid transition."""
    _require(isinstance(catalog, dict), "Raid compatibility catalog evidence is missing")
    _require(catalog.get("contract") == RAID_CATALOG_COMPATIBILITY and catalog.get("version") == 1, "Raid compatibility catalog contract is invalid")
    _require(catalog.get("migration_name") == HISTORICAL_RAID and catalog.get("table") == RAID_TABLE and catalog.get("table_exists") is True, "Raid compatibility catalog targets the wrong table")
    _require(catalog.get("columns") == RAID_TABLE_COLUMNS, "Raid compatibility catalog columns are incompatible")
    if database_checksum == RAID_INCUMBENT_CHECKSUM:
        layout = "incumbent"
    elif database_checksum == RAID_CANDIDATE_CHECKSUM:
        layout = "candidate"
    else:
        _fail("Raid compatibility checksum is not an exact permitted historical transition")
    _require(catalog.get("indexes") == RAID_INDEX_LAYOUTS[layout], "Raid compatibility catalog indexes are incompatible")
    return layout


def validate_raid_inventory_transition_static(*, incumbent: list[dict[str, Any]], candidate: list[dict[str, Any]], incumbent_schema_sha256: str, candidate_schema_sha256: str) -> None:
    """Validate only the authenticated static inventory transition shape."""
    _require(incumbent_schema_sha256 == candidate_schema_sha256, "historical Raid transition changes the authenticated schema")
    _require(len(incumbent) == len(candidate) and len(incumbent) > 0, "historical Raid transition inventory lengths differ")
    incumbent_by_name = {item["name"]: item for item in incumbent}
    candidate_by_name = {item["name"]: item for item in candidate}
    _require(len(incumbent_by_name) == len(incumbent) and len(candidate_by_name) == len(candidate), "historical Raid transition inventory names are not unique")
    _require([item["name"] for item in incumbent] == [item["name"] for item in candidate], "historical Raid transition changes migration membership or order")
    differing = [name for name in incumbent_by_name if incumbent_by_name[name] != candidate_by_name[name]]
    _require(differing == [HISTORICAL_RAID], "historical Raid transition changes unrelated migration inventory entries")
    _require(incumbent_by_name[HISTORICAL_RAID].get("sha256") == RAID_INCUMBENT_CHECKSUM and candidate_by_name[HISTORICAL_RAID].get("sha256") == RAID_CANDIDATE_CHECKSUM, "historical Raid transition checksums are not the exact permitted pair")


def validate_raid_inventory_transition(*, applied: list[dict[str, str]], incumbent: list[dict[str, Any]], candidate: list[dict[str, Any]], incumbent_schema_sha256: str, candidate_schema_sha256: str, compatibility: dict[str, Any] | None) -> dict[str, Any]:
    """Admit only the observed, schema-preserving Raid checksum transition."""
    validate_raid_inventory_transition_static(incumbent=incumbent, candidate=candidate, incumbent_schema_sha256=incumbent_schema_sha256, candidate_schema_sha256=candidate_schema_sha256)
    _require(len(applied) == len(candidate), "historical Raid transition requires a completed migration history")
    _require(_history_matches(applied, candidate, compatibility), "historical Raid transition database history is not the authenticated candidate history")
    applied_raid = next((item for item in applied if item.get("name") == HISTORICAL_RAID), None)
    _require(isinstance(applied_raid, dict), "historical Raid transition database row is missing")
    layout = _validate_raid_catalog((compatibility or {}).get("raid_catalog"), str(applied_raid.get("checksum")))
    return {"contract": RAID_CATALOG_COMPATIBILITY, "version": 1, "migration_name": HISTORICAL_RAID, "database_checksum": applied_raid["checksum"], "observed_layout": layout, "compatible_runtimes": ["incumbent", "candidate"], "database_migration_required": False}


def schema_digest(runtime_root: Path) -> str:
    schema = runtime_root / "prisma" / "schema.prisma"
    _require(schema.is_file() and not schema.is_symlink(), "candidate Prisma schema is unavailable")
    return hashlib.sha256(schema.read_bytes()).hexdigest()


def _historical_prefix(inventory: list[dict[str, str]]) -> list[dict[str, str]]:
    names = [item["name"] for item in inventory]
    _require(all(name in names for name in HISTORICAL_PREFIX_REQUIRED), "known historical migration chain is incomplete")
    if HISTORICAL_PK_REPAIR not in names:
        return list(inventory)
    target_index = names.index(HISTORICAL_PK_REPAIR)
    predecessor_index = names.index(HISTORICAL_PREDECESSOR)
    rename_index = names.index(HISTORICAL_RENAME)
    _require(target_index > 0 and tuple(names[index] for index in (predecessor_index, rename_index)) == HISTORICAL_PREFIX_REQUIRED, "historical migration ordering is unexpected")
    _require(predecessor_index < rename_index < target_index, "historical migration ordering is unsafe")
    by_name = {item["name"]: item for item in inventory}
    for name, checksum in HISTORICAL_CHECKSUMS.items():
        _require(by_name.get(name, {}).get("sha256") == checksum, f"historical migration checksum differs for {name}")
    prefix = inventory[:target_index]
    _require(prefix[-1]["name"] != HISTORICAL_PK_REPAIR and [item["name"] for item in prefix] == names[:target_index], "historical prefix is not an exact inventory prefix")
    return prefix


def _supported_baseline_prefix(inventory: list[dict[str, Any]]) -> list[dict[str, Any]]:
    names = [item["name"] for item in inventory]
    _require(SUPPORTED_BASELINE_FIRST_DELTA in names, "supported migration baseline boundary is missing")
    boundary = names.index(SUPPORTED_BASELINE_FIRST_DELTA)
    _require(boundary > 0, "supported migration baseline prefix is empty")
    return inventory[:boundary]


def validate_candidate_extends_incumbent(incumbent: list[dict[str, str]], candidate: list[dict[str, str]]) -> None:
    _require(len(candidate) > len(incumbent), "migration-bearing candidate does not extend the incumbent migration chain")
    _require(candidate[:len(incumbent)] == incumbent, "candidate does not preserve the authenticated incumbent migration prefix")


def inventory_digest(inventory: list[dict[str, str]]) -> str:
    _require(isinstance(inventory, list) and 0 < len(inventory) <= MAX_MIGRATION_ENTRIES, "migration inventory is invalid")
    return hashlib.sha256(_canonical(inventory)).hexdigest()


def compatibility_digest(*, inventory: list[dict[str, str]], schema_sha256: str, runtime_integrity: dict[str, Any]) -> str:
    _require(isinstance(schema_sha256, str) and re.fullmatch(r"[0-9a-f]{64}", schema_sha256) is not None, "schema digest is invalid")
    _require(isinstance(runtime_integrity, dict), "runtime integrity evidence is invalid")
    return hashlib.sha256(_canonical({"inventory": inventory, "schema_sha256": schema_sha256, "runtime_integrity": runtime_integrity})).hexdigest()


def database_destination(database_url: str) -> dict[str, Any]:
    """Return the non-secret effective destination components."""
    _require(isinstance(database_url, str) and database_url != "", "DATABASE_URL is required for migration admission")
    parsed = urlsplit(database_url)
    _require(parsed.scheme in {"postgres", "postgresql"} and parsed.hostname, "DATABASE_URL is not a PostgreSQL destination")
    query = parse_qs(parsed.query, keep_blank_values=True)
    schema = query.get("schema", ["public"])[0]
    _require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", schema) is not None, "DATABASE_URL schema is invalid")
    return {"scheme": parsed.scheme, "host": parsed.hostname, "port": parsed.port or 5432, "database": (parsed.path or "/").lstrip("/"), "schema": schema}


def database_identity(database_url: str, *, server: dict[str, Any] | None = None) -> str:
    """Hash effective destination and observed server identity; never credentials."""
    destination = database_destination(database_url)
    if server is not None:
        _require(isinstance(server, dict), "observed database server identity is malformed")
        destination["observed"] = {key: server.get(key) for key in ("database", "schema", "server_address", "server_port", "server_version")}
    return hashlib.sha256(_canonical(destination)).hexdigest()


def database_observation_identity(server: dict[str, Any]) -> str:
    """Hash the non-secret server/database tuple observed by a live PostgreSQL session."""
    _require(isinstance(server, dict), "observed database server identity is malformed")
    value = {key: server.get(key) for key in ("database", "schema", "server_address", "server_port", "server_version")}
    _require(isinstance(value["database"], str) and value["database"] != "" and isinstance(value["schema"], str) and value["schema"] != "" and isinstance(value["server_address"], str) and value["server_address"] != "" and type(value["server_port"]) is int and value["server_port"] > 0 and isinstance(value["server_version"], str) and value["server_version"] != "", "observed database server identity is incomplete")
    return hashlib.sha256(_canonical(value)).hexdigest()


def compatibility_sql() -> str:
    """Return the exact, fail-closed repair for the known historical state."""
    return f"""
DO $$
DECLARE
  applied_rename boolean;
  applied_target boolean;
  applied_predecessor boolean;
  predecessor_count integer;
  rename_count integer;
  target_count integer;
  predecessor_checksum text;
  rename_checksum text;
  target_checksum text;
  old_count integer;
  new_count integer;
  old_attached boolean;
  current_columns integer;
  old_pk_columns text[];
  new_pk_columns text[];
BEGIN
  IF to_regclass('public._prisma_migrations') IS NULL THEN
    RAISE EXCEPTION 'migration compatibility requires Prisma migration history';
  END IF;
  IF current_schema() <> 'public' THEN RAISE EXCEPTION 'historical compatibility requires the public schema'; END IF;
  SELECT count(*), max(checksum) INTO predecessor_count, predecessor_checksum FROM "_prisma_migrations" WHERE migration_name = '{HISTORICAL_PREDECESSOR}' AND rolled_back_at IS NULL AND finished_at IS NOT NULL;
  SELECT count(*), max(checksum) INTO rename_count, rename_checksum FROM "_prisma_migrations" WHERE migration_name = '{HISTORICAL_RENAME}' AND rolled_back_at IS NULL AND finished_at IS NOT NULL;
  SELECT count(*), max(checksum) INTO target_count, target_checksum FROM "_prisma_migrations" WHERE migration_name = '{HISTORICAL_PK_REPAIR}' AND rolled_back_at IS NULL AND finished_at IS NOT NULL;
  applied_predecessor := predecessor_count = 1 AND predecessor_checksum = '{HISTORICAL_CHECKSUMS[HISTORICAL_PREDECESSOR]}';
  applied_rename := rename_count = 1 AND rename_checksum = '{HISTORICAL_CHECKSUMS[HISTORICAL_RENAME]}';
  applied_target := target_count = 1 AND target_checksum = '{HISTORICAL_CHECKSUMS[HISTORICAL_PK_REPAIR]}';
  IF applied_target THEN
    IF to_regclass('public."CurrentWar"') IS NULL THEN RAISE EXCEPTION 'historical target is recorded but CurrentWar is absent'; END IF;
    SELECT count(*) INTO new_count FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public' AND t.relname = 'CurrentWar' AND c.conname = '{NEW_CONSTRAINT}';
    SELECT COALESCE(array_agg(a.attname ORDER BY k.ord), ARRAY[]::text[]) INTO new_pk_columns
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
    WHERE n.nspname = 'public' AND t.relname = 'CurrentWar' AND c.conname = '{NEW_CONSTRAINT}' AND c.contype = 'p';
    IF new_count <> 1 OR new_pk_columns <> ARRAY['clanTag','guildId']::text[] OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'CurrentWar' AND column_name = 'id') THEN RAISE EXCEPTION 'historical target is recorded without the exact CurrentWar_pkey'; END IF;
    RETURN;
  END IF;
  IF NOT applied_predecessor OR NOT applied_rename THEN RAISE EXCEPTION 'historical compatibility precondition migration history is not exact'; END IF;
  IF to_regclass('public."CurrentWar"') IS NULL THEN RAISE EXCEPTION 'historical compatibility precondition CurrentWar is absent'; END IF;
  SELECT count(*) INTO old_count FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public' AND t.relname = 'CurrentWar' AND c.conname = '{OLD_CONSTRAINT}';
  SELECT count(*) INTO new_count FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public' AND t.relname = 'CurrentWar' AND c.conname = '{NEW_CONSTRAINT}';
  SELECT COALESCE(array_agg(a.attname ORDER BY k.ord), ARRAY[]::text[]) INTO old_pk_columns
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  JOIN unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
  WHERE n.nspname = 'public' AND t.relname = 'CurrentWar' AND c.conname = '{OLD_CONSTRAINT}' AND c.contype = 'p';
  SELECT COALESCE(array_agg(a.attname ORDER BY k.ord), ARRAY[]::text[]) INTO new_pk_columns
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  JOIN unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
  WHERE n.nspname = 'public' AND t.relname = 'CurrentWar' AND c.conname = '{NEW_CONSTRAINT}' AND c.contype = 'p';
  SELECT count(*) INTO current_columns FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'CurrentWar' AND column_name IN ('id','guildId','clanTag');
  IF current_columns <> 3 OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'CurrentWar' AND column_name = 'id') OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'CurrentWar' AND column_name = 'guildId') OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'CurrentWar' AND column_name = 'clanTag') THEN RAISE EXCEPTION 'historical compatibility precondition CurrentWar columns are unexpected'; END IF;
  IF old_count = 0 AND new_count = 1 THEN
    IF new_pk_columns <> ARRAY['id']::text[] THEN RAISE EXCEPTION 'historical compatibility precondition renamed CurrentWar has an unexpected primary key'; END IF;
    RETURN;
  END IF;
  IF old_count <> 1 OR new_count <> 0 THEN RAISE EXCEPTION 'historical compatibility precondition constraint state is ambiguous'; END IF;
  SELECT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = 'CurrentWar' AND c.conname = '{OLD_CONSTRAINT}' AND c.contype = 'p'
  ) INTO old_attached;
  IF NOT old_attached OR old_pk_columns <> ARRAY['id']::text[] THEN RAISE EXCEPTION 'historical compatibility precondition old primary key is not the exact surrogate key'; END IF;
  ALTER TABLE "CurrentWar" RENAME CONSTRAINT "{OLD_CONSTRAINT}" TO "{NEW_CONSTRAINT}";
END $$;
""".strip() + "\n"


@dataclass(frozen=True)
class DatabaseMigrationState:
    identity_sha256: str
    applied: tuple[dict[str, str], ...]
    destination: dict[str, Any]
    server: dict[str, Any]
    history_exists: bool
    application_object_count: int = 0
    compatibility: dict[str, Any] | None = None
    unfinished_history: bool = False


def _inspection_script() -> str:
    script = r"""
const { PrismaClient } = require('@prisma/client');
(async () => {
  const p = new PrismaClient();
  let inspectionStage = 'metadata';
  try {
  const meta = (await p.$queryRawUnsafe(`
    SELECT current_database()::text AS database,
           current_schema()::text AS schema,
           COALESCE(inet_server_addr()::text, 'local') AS server_address,
           inet_server_port() AS server_port,
           current_setting('server_version_num') AS server_version,
           to_regclass('public._prisma_migrations')::text AS history_table,
           to_regclass('public."CwlEventInstance"')::text AS cwl_instance_table,
           to_regclass('public."CwlEventClan"')::text AS cwl_clan_table,
           (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
               AND c.relname <> '_prisma_migrations') AS application_object_count`))[0];
  let rows = [];
  inspectionStage = 'history';
  const historyExists = meta.history_table !== null;
  if (historyExists) {
    rows = await p.$queryRawUnsafe(`
      SELECT migration_name, checksum, finished_at, rolled_back_at
        FROM "_prisma_migrations"
       WHERE rolled_back_at IS NULL
       ORDER BY started_at, id`);
  }
  let cwl = null;
  inspectionStage = 'cwl-catalog';
  if (meta.cwl_instance_table !== null && meta.cwl_clan_table !== null) {
    const row = (await p.$queryRawUnsafe(`
      SELECT
        (EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class t ON t.oid = a.attrelid JOIN pg_namespace n ON n.oid = t.relnamespace
                  WHERE n.nspname = 'public' AND t.relname = 'CwlEventClan' AND a.attname = 'eventInstanceId'
                    AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND a.atttypid = 'text'::regtype)
         AND EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class t ON t.oid = a.attrelid JOIN pg_namespace n ON n.oid = t.relnamespace
                  WHERE n.nspname = 'public' AND t.relname = 'CwlEventClan' AND a.attname = 'clanTag'
                    AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND a.atttypid = 'text'::regtype)
         AND EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class t ON t.oid = a.attrelid JOIN pg_namespace n ON n.oid = t.relnamespace
                  WHERE n.nspname = 'public' AND t.relname = 'CwlEventClan' AND a.attname = 'isCurrent'
                    AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND a.atttypid = 'bool'::regtype)) AS required_columns,
        EXISTS (SELECT 1 FROM pg_class i JOIN pg_index x ON x.indexrelid = i.oid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_namespace ni ON ni.oid = i.relnamespace
                 WHERE n.nspname = 'public' AND t.relname = 'CwlEventClan' AND i.relname = 'CwlEventClan_current_clan_key'
                   AND ni.nspname = 'public' AND x.indisunique AND x.indisvalid AND x.indisready AND x.indnatts = 1 AND x.indnkeyatts = 1
                   AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
                         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum WHERE k.attnum > 0) = ARRAY['clanTag']::text[]
                   AND pg_get_expr(x.indpred, x.indrelid) = '("isCurrent" = true)') AS partial_unique_current_clan_index,
        EXISTS (SELECT 1 FROM pg_constraint f JOIN pg_class t ON t.oid = f.conrelid JOIN pg_class r ON r.oid = f.confrelid JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_namespace rn ON rn.oid = r.relnamespace
                 WHERE n.nspname = 'public' AND t.relname = 'CwlEventClan' AND r.relname = 'CwlEventInstance'
                   AND rn.nspname = 'public' AND f.conname = 'CwlEventClan_eventInstanceId_fkey' AND f.contype = 'f' AND f.convalidated
                   AND f.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = f.conrelid AND attname = 'eventInstanceId' AND attnum > 0)]::smallint[]
                   AND f.confkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = f.confrelid AND attname = 'id' AND attnum > 0)]::smallint[]) AS event_instance_fk_valid,
        (SELECT count(*)::int FROM (SELECT "clanTag" FROM "CwlEventClan" WHERE "isCurrent" = true GROUP BY "clanTag" HAVING count(*) > 1) d) AS current_duplicate_clan_tags,
        (SELECT count(*)::int FROM "CwlEventClan" c LEFT JOIN "CwlEventInstance" e ON e."id" = c."eventInstanceId"
          WHERE c."eventInstanceId" IS NULL OR e."id" IS NULL) AS orphan_event_instance_ids`))[0];
    cwl = {
      contract: 'clashcookies.cwl-existing-schema-baseline-v1', version: 1,
      migration_name: '20260618120000_add_cwl_event_instances',
      checksum: '55e55315cd7825d98ae5291d352bbe8320dfc4ff7c7172beb856572600ce6692',
      authenticated_checksum: '147ef25e67e46d84c4c799bd9bb0dd544f8fb427c7a02406fac5708ccdad9889',
      required_columns: row.required_columns === true,
      partial_unique_current_clan_index: row.partial_unique_current_clan_index === true,
      event_instance_fk_valid: row.event_instance_fk_valid === true,
      current_duplicate_clan_tags: Number(row.current_duplicate_clan_tags),
      orphan_event_instance_ids: Number(row.orphan_event_instance_ids)
    };
  }
  let raid = null;
  inspectionStage = 'raid-catalog';
  const raidTable = (await p.$queryRawUnsafe(`SELECT to_regclass('public."RaidIntelDistrictLayoutMark"')::text AS table_name`))[0];
  const raidTableExists = raidTable.table_name !== null;
  if (raidTableExists) {
    const columns = await p.$queryRawUnsafe(`
      SELECT a.attname::text AS name, format_type(a.atttypid, a.atttypmod)::text AS type, a.attnotnull AS not_null
        FROM pg_attribute a
        JOIN pg_class t ON t.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'public' AND t.relname = 'RaidIntelDistrictLayoutMark'
         AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`);
    const indexes = await p.$queryRawUnsafe(`
      SELECT i.relname::text AS name, am.amname::text AS access_method, x.indisunique AS unique, x.indisvalid AS valid, x.indisready AS ready,
             x.indnkeyatts::int AS key_count, x.indnatts::int AS total_count,
             (SELECT count(*)::int FROM unnest(x.indkey) AS expression_keys(attnum) WHERE expression_keys.attnum = 0) AS expression_key_count,
             COALESCE((SELECT array_agg(a.attname::text ORDER BY k.ord)
                         FROM unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
                         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                        WHERE k.ord <= x.indnkeyatts AND k.attnum > 0), ARRAY[]::text[]) AS columns,
             COALESCE((SELECT array_agg(a.attname::text ORDER BY k.ord)
                         FROM unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
                         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                        WHERE k.ord > x.indnkeyatts AND k.attnum > 0), ARRAY[]::text[]) AS included_columns,
             pg_get_expr(x.indpred, x.indrelid)::text AS predicate
        FROM pg_class i
        JOIN pg_index x ON x.indexrelid = i.oid
        JOIN pg_class t ON t.oid = x.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_am am ON am.oid = i.relam
       WHERE n.nspname = 'public' AND t.relname = 'RaidIntelDistrictLayoutMark' AND NOT x.indisprimary
       ORDER BY i.relname`);
    raid = {
      contract: 'clashcookies.raid-existing-schema-baseline-v1', version: 1,
      migration_name: '20260508110000_add_raid_intel_layout_marks', table: 'RaidIntelDistrictLayoutMark', table_exists: true,
      columns: columns.map(r => ({ name: r.name, type: r.type, not_null: r.not_null === true })),
      indexes: indexes.map(r => ({ name: r.name, access_method: r.access_method, unique: r.unique === true, valid: r.valid === true, ready: r.ready === true, key_count: Number(r.key_count), total_count: Number(r.total_count), expression_key_count: Number(r.expression_key_count), columns: r.columns || [], included_columns: r.included_columns || [], predicate: r.predicate === null ? null : r.predicate }))
    };
  }
  inspectionStage = 'serialize';
  if (cwl !== null) cwl.raid_catalog = raid;
  const compatibility = cwl !== null ? cwl : (raid !== null ? {raid_catalog: raid} : null);
  process.stdout.write(JSON.stringify({
    meta, historyExists,
    rows: rows.map(r => ({ name: r.migration_name, checksum: r.checksum, pending: r.finished_at === null })),
    compatibility
  }));
  await p.$disconnect();
  } catch (e) {
    const prismaCode = typeof e?.code === 'string' && /^P[0-9]{4}$/.test(e.code) ? e.code : 'unknown';
    const sqlstateCandidate = e?.meta && typeof e.meta.code === 'string' ? e.meta.code : (typeof e?.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : 'unknown');
    const sqlstate = /^[0-9A-Z]{5}$/.test(sqlstateCandidate) ? sqlstateCandidate : 'unknown';
    const errorClassCandidate = e?.constructor && typeof e.constructor.name === 'string' ? e.constructor.name : 'unknown';
    const errorClass = /^[A-Za-z0-9_.-]{1,80}$/.test(errorClassCandidate) ? errorClassCandidate : 'unknown';
    process.stderr.write(JSON.stringify({contract: 'clashcookies.migration-inspection-failure', version: 1, stage: inspectionStage, prisma_code: prismaCode, sqlstate, error_class: errorClass}));
    try { await p.$disconnect(); } catch (_) {}
    process.exitCode = 1;
  }
})();
"""
    return " ".join(line.strip() for line in script.splitlines() if line.strip())


def inspect_database(runtime_root: Path, env_file: Path | None, *, timeout_seconds: float = 30.0, inspector: Callable[[str, float], str] | None = None, allow_unfinished: bool = False) -> DatabaseMigrationState:
    """Read effective destination and Prisma history through retained client tooling."""
    environment = _env_from_file(env_file)
    script = _inspection_script()
    try:
        if inspector is not None:
            output = inspector(script, timeout_seconds)
        else:
            result = subprocess.run(["node", "-e", script], cwd=str(runtime_root), env=environment, text=True, capture_output=True, timeout=timeout_seconds, check=False)
            _require(result.returncode == 0, "bounded database inspection failed")
            output = result.stdout
    except (OSError, subprocess.TimeoutExpired) as error:
        _fail(f"bounded database inspection failed: {type(error).__name__}")
    if len(output.encode("utf-8")) > MAX_OUTPUT_BYTES:
        _fail("bounded database inspection failed")
    try:
        parsed = json.loads(output)
    except (TypeError, json.JSONDecodeError):
        _fail("database migration history is not machine-readable")
    _require(isinstance(parsed, dict) and isinstance(parsed.get("meta"), dict) and isinstance(parsed.get("rows"), list), "database inspection result is malformed")
    metadata = parsed["meta"]
    destination = database_destination(environment.get("DATABASE_URL", ""))
    _require(metadata.get("database") == destination["database"] and metadata.get("schema") == destination["schema"], "effective database schema or database name differs from DATABASE_URL")
    server = {key: metadata.get(key) for key in ("database", "schema", "server_address", "server_port", "server_version")}
    identity = database_identity(environment.get("DATABASE_URL", ""), server=server)
    rows = parsed["rows"]
    _require(len(rows) <= MAX_MIGRATION_ENTRIES, "database migration history is oversized")
    applied = []
    unfinished = False
    for row in rows:
        _require(isinstance(row, dict) and isinstance(row.get("name"), str) and isinstance(row.get("checksum"), str) and type(row.get("pending")) is bool, "database migration history is malformed")
        if row["pending"]:
            unfinished = True
        else:
            applied.append({"name": row["name"], "checksum": row["checksum"]})
    object_count = metadata.get("application_object_count")
    _require(type(object_count) is int and object_count >= 0, "database catalog inspection result is malformed")
    compatibility = parsed.get("compatibility")
    if compatibility is not None:
        _require(isinstance(compatibility, dict), "database compatibility evidence is malformed")
        if set(compatibility) == {"raid_catalog"}:
            _require(isinstance(compatibility.get("raid_catalog"), dict), "database Raid catalog evidence is malformed")
        else:
            _require(type(compatibility.get("required_columns")) is bool and type(compatibility.get("partial_unique_current_clan_index")) is bool and type(compatibility.get("event_instance_fk_valid")) is bool and type(compatibility.get("authenticated_checksum")) is str and type(compatibility.get("current_duplicate_clan_tags")) is int and type(compatibility.get("orphan_event_instance_ids")) is int, "database compatibility evidence is malformed")
    _require(not unfinished or allow_unfinished, "database migration history contains an unfinished migration")
    return DatabaseMigrationState(identity, tuple(applied), destination, server, bool(parsed.get("historyExists")), object_count, compatibility, unfinished)


def reconcile_migration_state(runtime_root: Path, env_file: Path | None, *, incumbent_inventory: list[dict[str, Any]], candidate_inventory: list[dict[str, Any]], expected_database_identity_sha256: str, timeout_seconds: float = 30.0, inspector: Callable[[str, float], str] | None = None) -> str:
    state = inspect_database(runtime_root, env_file, timeout_seconds=timeout_seconds, inspector=inspector)
    _require(state.identity_sha256 == expected_database_identity_sha256, "database destination changed during migration recovery")
    status = validate_candidate_history(list(state.applied), candidate_inventory, compatibility=state.compatibility, completed_baseline=incumbent_inventory)
    if status == "complete":
        return "already-applied"
    if status == "incumbent-complete":
        return "retry-safe"
    _fail("database migration state is partial or uncertain; manual reconciliation is required")


def validate_applied_history(applied: list[dict[str, str]], expected: list[dict[str, Any]], *, compatibility: dict[str, Any] | None = None) -> None:
    """Require the database to be an exact prefix of the incumbent inventory."""
    _require(len(applied) <= len(expected), "database contains migrations unknown to the authenticated incumbent")
    expected_by_name = {item["name"]: item for item in expected}
    seen: set[str] = set()
    for item in applied:
        name = item.get("name")
        _require(isinstance(name, str) and name not in seen and name in expected_by_name, "database migration history is missing or ambiguous")
        _require(_history_checksum_matches(expected_by_name[name], str(item.get("checksum")), compatibility), f"database migration checksum differs for {name}")
        seen.add(name)
    _require([item["name"] for item in applied] == [item["name"] for item in expected[:len(applied)]], "database migration history is not an exact historical prefix")


def validate_exact_history(applied: list[dict[str, str]], expected: list[dict[str, Any]], *, compatibility: dict[str, Any] | None = None) -> None:
    """Require a complete authenticated history, independent of application order."""
    _require(_history_matches(applied, expected, compatibility), "database migration history is not the exact authenticated history")


def validate_interrupted_history(applied: list[dict[str, str]], incumbent: list[dict[str, Any]], candidate: list[dict[str, Any]], *, compatibility: dict[str, Any] | None = None) -> None:
    """Require the complete incumbent plus exactly the first pending candidate migrations.

    Prisma commits each migration separately, so an interrupted deploy leaves
    this shape.  Names and checksums decide; row order does not, because a
    long-lived database may have applied its history in another order.
    """
    validate_candidate_extends_incumbent(incumbent, candidate)
    _require(len(incumbent) < len(applied) < len(candidate) and _history_matches(applied, candidate[:len(applied)], compatibility), "interrupted database migration history is not the complete authenticated incumbent plus the first pending candidate migrations")


def validate_candidate_history(applied: list[dict[str, str]], candidate: list[dict[str, Any]], *, compatibility: dict[str, Any] | None = None, completed_baseline: list[dict[str, Any]] | None = None, resuming: bool = False) -> str:
    """Classify the database after an interrupted candidate migration.

    ``resuming`` is only for an authorized operation re-entering its own
    migration step; it replaces positional partial admission.
    """
    _require(len(applied) <= len(candidate), "database contains an unknown migration")
    if len(applied) == len(candidate):
        validate_exact_history(applied, candidate, compatibility=compatibility)
        return "complete"
    if completed_baseline is not None and len(applied) == len(completed_baseline):
        try:
            validate_exact_history(applied, completed_baseline, compatibility=compatibility)
        except MigrationCompatibilityError:
            pass
        else:
            return "incumbent-complete"
    if resuming:
        _require(completed_baseline is not None, "interrupted migration recovery requires the authenticated incumbent inventory")
        validate_interrupted_history(applied, completed_baseline, candidate, compatibility=compatibility)
        return "interrupted"
    validate_applied_history(applied, candidate, compatibility=compatibility)
    return "partial"


def _env_from_file(path: Path | None) -> dict[str, str]:
    values = dict(os.environ)
    if path is None:
        return values
    _require(path.is_file() and not path.is_symlink(), "runtime environment file is unavailable")
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            values[key] = value.strip().strip('"').strip("'")
    return values


def load_environment(path: Path | None) -> dict[str, str]:
    """Load deployment environment values without ever returning diagnostics."""
    return _env_from_file(path)


def _prisma_binary(runtime_root: Path) -> Path:
    candidates = [runtime_root / "node_modules" / ".bin" / "prisma"]
    if os.name == "nt":
        candidates.insert(0, runtime_root / "node_modules" / ".bin" / "prisma.cmd")
    for candidate in candidates:
        if candidate.is_file() and not candidate.is_symlink():
            return candidate
    _fail("retained Prisma tooling is unavailable")


def _prisma_failure_diagnostic(result: subprocess.CompletedProcess[str]) -> str:
    """Return only bounded structured failure context; never echo DB detail."""
    output = "\n".join(part for part in (result.stdout or "", result.stderr or "") if part)
    output = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", output)
    migration = re.search(r"(?im)\bMigration name:\s*([0-9]{14}_[A-Za-z0-9_]+)", output)
    sqlstate_match = re.search(r"(?im)(?:\b(?:Database error code|SQLSTATE)\s*[:=]?\s*(?:E)?([0-9A-Z]{5})\b|\bSqlState\(\s*E?([0-9A-Z]{5})\s*\))", output)
    sqlstate_code = (sqlstate_match.group(1) or sqlstate_match.group(2)) if sqlstate_match else None
    known_class = re.search(r"\b(PrismaClient(?:KnownRequest|UnknownRequest|RustPanic|Initialization|Validation)Error)\b", output)
    return "; ".join([
        f"migration={migration.group(1) if migration else 'unknown'}",
        f"sqlstate={sqlstate_code or 'unknown'}",
        f"error_class={known_class.group(1) if known_class else 'command-failed'}",
    ])


def _inspection_failure_diagnostic(stderr: str) -> str:
    """Return only structured inspector failure fields; never raw database output."""
    try:
        payload = json.loads(stderr.strip())
    except (TypeError, json.JSONDecodeError):
        payload = {}
    if not isinstance(payload, dict) or payload.get("contract") != "clashcookies.migration-inspection-failure" or payload.get("version") != 1:
        return "stage=unknown; prisma_code=unknown; sqlstate=unknown; error_class=unknown"
    stage = payload.get("stage") if isinstance(payload.get("stage"), str) and re.fullmatch(r"[a-z-]{1,32}", payload["stage"]) else "unknown"
    prisma_code = payload.get("prisma_code") if isinstance(payload.get("prisma_code"), str) and re.fullmatch(r"P[0-9]{4}", payload["prisma_code"]) else "unknown"
    sqlstate = payload.get("sqlstate") if isinstance(payload.get("sqlstate"), str) and re.fullmatch(r"[0-9A-Z]{5}", payload["sqlstate"]) else "unknown"
    error_class = payload.get("error_class") if isinstance(payload.get("error_class"), str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", payload["error_class"]) else "unknown"
    return f"stage={stage}; prisma_code={prisma_code}; sqlstate={sqlstate}; error_class={error_class}"


def _run_prisma(runtime_root: Path, env_file: Path | None, args: list[str], *, timeout_seconds: float, input_text: str | None = None, command_runner: Callable[[list[str], str | None, Path, float], subprocess.CompletedProcess[str]] | None = None, schema_root: Path | None = None) -> subprocess.CompletedProcess[str]:
    if command_runner is not None:
        try:
            result = command_runner(args, input_text, schema_root or runtime_root, timeout_seconds)
        except (OSError, subprocess.TimeoutExpired) as error:
            _fail(f"bounded Prisma migration operation failed: {type(error).__name__}")
    else:
        binary = _prisma_binary(runtime_root)
        env = _env_from_file(env_file)
        env["PRISMA_HIDE_UPDATE_MESSAGE"] = "1"
        try:
            result = subprocess.run([str(binary), *args], cwd=str(runtime_root), env=env, input=input_text, text=True, capture_output=True, timeout=timeout_seconds, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            _fail(f"bounded Prisma migration operation failed: {type(error).__name__}")
    if result.returncode != 0:
        _fail(f"bounded Prisma migration operation failed with exit code {result.returncode}; {_prisma_failure_diagnostic(result)}")
    return result


def _stage_historical_prefix(runtime_root: Path, prefix: list[dict[str, str]]) -> tempfile.TemporaryDirectory[str]:
    stage = tempfile.TemporaryDirectory(prefix="clashcookies-migration-prefix-")
    stage_root = Path(stage.name)
    (stage_root / "prisma" / "migrations").mkdir(parents=True)
    source_schema = runtime_root / "prisma" / "schema.prisma"
    _require(source_schema.is_file() and not source_schema.is_symlink(), "retained Prisma schema is unavailable for historical prefix")
    shutil.copy2(source_schema, stage_root / "prisma" / "schema.prisma")
    migration_lock = runtime_root / "prisma" / "migrations" / "migration_lock.toml"
    if migration_lock.is_file() and not migration_lock.is_symlink():
        shutil.copy2(migration_lock, stage_root / "prisma" / "migrations" / "migration_lock.toml")
    for entry in prefix:
        source = runtime_root / entry["path"]
        destination = stage_root / entry["path"]
        destination.parent.mkdir(parents=True, exist_ok=True)
        _require(source.is_file() and not source.is_symlink(), "retained historical migration file is unavailable")
        _require(hashlib.sha256(_migration_bytes(source)).hexdigest() == entry["sha256"], "retained historical migration file changed during staging")
        shutil.copy2(source, destination)
    return stage


def execute_migrations(runtime_root: Path, env_file: Path | None, *, timeout_seconds: float = 300.0, command_runner: Callable[[list[str], str | None, Path, float], subprocess.CompletedProcess[str]] | None = None, inspector: Callable[[str, float], str] | None = None, completed_baseline: list[dict[str, Any]] | None = None, resuming: bool = False) -> dict[str, Any]:
    """Run an authenticated existing-schema migration delta or no-op."""
    _require(0 < timeout_seconds <= 900, "migration timeout is outside the bound")
    inventory = migration_inventory(runtime_root)
    prefix = _historical_prefix(inventory)
    state = inspect_database(runtime_root, env_file, timeout_seconds=min(timeout_seconds, 30.0), inspector=inspector)
    prefix_bootstrapped = False
    expected_inventory = inventory
    expected_prefix = prefix
    supported_baseline = _supported_baseline_prefix(inventory)
    if not state.history_exists or not state.applied:
        _fail("fresh historical migration initialization is unsupported in the production deployment path; use the verified existing-schema baseline or #2216")
    else:
        _require(not state.unfinished_history, "database migration history contains an unfinished migration; recovery is required before deployment")
        validate_candidate_history(list(state.applied), inventory, compatibility=state.compatibility, completed_baseline=completed_baseline, resuming=resuming)
    if _history_matches(list(state.applied), expected_inventory, state.compatibility):
        return {"status": "no-op", "tool": "retained-prisma", "compatibility": None, "historical_prefix_bootstrapped": prefix_bootstrapped, "observed_history_count": len(state.applied), "database_identity_sha256": state.identity_sha256}
    _require(len(state.applied) >= len(supported_baseline), "database must be at or beyond the supported existing-schema baseline prefix; historical replay is deferred to #2216")
    repair_required = _history_matches(list(state.applied), expected_prefix, state.compatibility)
    if repair_required:
        _run_prisma(runtime_root, env_file, ["db", "execute", "--schema", "prisma/schema.prisma", "--stdin"], timeout_seconds=timeout_seconds, input_text=compatibility_sql(), command_runner=command_runner, schema_root=runtime_root)
    _run_prisma(runtime_root, env_file, ["migrate", "deploy", "--schema", "prisma/schema.prisma"], timeout_seconds=timeout_seconds, command_runner=command_runner, schema_root=runtime_root)
    observed = inspect_database(runtime_root, env_file, timeout_seconds=min(timeout_seconds, 30.0), inspector=inspector)
    _require(_history_matches(list(observed.applied), expected_inventory, observed.compatibility), "complete Prisma migration history was not observed after deployment")
    return {"status": "completed", "tool": "retained-prisma", "compatibility": HISTORICAL_PK_REPAIR if repair_required else None, "historical_prefix_bootstrapped": prefix_bootstrapped, "observed_history_count": len(observed.applied), "database_identity_sha256": observed.identity_sha256}


def docker_command_runner(*, docker_run: Callable[..., subprocess.CompletedProcess[str]], image: str, network: str, runtime_root: Path, env_file: Path, operation_id: str, platform: str = "linux/amd64") -> tuple[Callable[[list[str], str | None, Path, float], subprocess.CompletedProcess[str]], Callable[[str, float], str]]:
    """Build bounded Prisma/Node runners inside the pinned runtime image."""
    _require(env_file.is_file() and not env_file.is_symlink(), "Docker migration execution requires a private runtime environment file")
    _require(bool(network) and bool(image) and re.fullmatch(r"[^@]+@sha256:[0-9a-f]{64}", image) is not None, "Docker migration execution identity is not an exact pinned image")
    _require(platform == "linux/amd64", "Docker migration execution platform is not pinned")
    safe_id = re.sub(r"[^A-Za-z0-9_.-]", "-", operation_id)[:48]

    def call(arguments: list[str], timeout: float, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
        return docker_run(arguments, timeout=timeout, input_text=input_text)

    def inspect_owned(container_id: str, name: str, label: str, purpose: str | tuple[str, ...], timeout: float) -> dict[str, Any] | None:
        result = call(["container", "inspect", "--format", "{{json .}}", container_id], timeout)
        if result.returncode != 0:
            diagnostic = (result.stderr or "").lower()
            if any(marker in diagnostic for marker in ("no such container", "no such object", "not found", "does not exist")):
                return None
            _fail("migrator container inspection failed before ownership could be verified")
        try:
            parsed = json.loads(result.stdout)
        except (TypeError, json.JSONDecodeError):
            _fail("migrator container inspection is malformed")
        _require(isinstance(parsed, dict) and parsed.get("Id") == container_id and parsed.get("Name") == "/" + name, "migrator container identity changed")
        config = parsed.get("Config") or {}
        labels = config.get("Labels") or {}
        expected_purposes = {purpose} if isinstance(purpose, str) else set(purpose)
        _require(labels.get("com.clashcookies.migration-operation") == label and labels.get("com.clashcookies.migration-purpose") in expected_purposes and config.get("Image") == image, "migrator container ownership is not exact")
        host_config = parsed.get("HostConfig") or {}
        _require(host_config.get("NetworkMode") == network, "migrator container network ownership is not exact")
        return parsed

    def confirm_absent(container_id: str, timeout: float) -> None:
        result = call(["container", "inspect", "--format", "{{json .}}", container_id], timeout)
        if result.returncode == 0:
            _fail("owned interrupted migrator remains after reconciliation")
        diagnostic = (result.stderr or "").lower()
        _require(any(marker in diagnostic for marker in ("no such container", "no such object", "not found", "does not exist")), "migrator absence could not be confirmed because Docker inspection failed")

    def invoke(entrypoint: str, arguments: list[str], *, input_text: str | None, schema_root: Path, timeout: float, purpose: str) -> subprocess.CompletedProcess[str]:
        name = f"clashcookies-migration-{safe_id}"
        label = operation_id
        docker_args = ["container", "create", "--pull=never", "--platform", platform, "--interactive", "--name", name, "--network", network, "--label", "com.clashcookies.migration-operation=" + label, "--label", "com.clashcookies.migration-purpose=" + purpose, "--env-file", str(env_file), "--volume", f"{runtime_root}:/app:ro"]
        if schema_root.resolve() != runtime_root.resolve():
            docker_args.extend(["--volume", f"{schema_root}:/migration-stage:ro"])
        docker_args.extend(["--workdir", "/app", "--entrypoint", entrypoint, image, *arguments])
        created = call(docker_args, timeout)
        if created.returncode != 0:
            # A hard interruption can leave our exact stopped container behind.
            # Reconcile only that durable name/label/image/network identity;
            # any unrelated collision remains a fail-closed refusal.
            existing = call(["container", "ls", "-aq", "--no-trunc", "--filter", f"name=^/{name}$"], min(timeout, 15.0))
            existing_ids = [line.strip() for line in existing.stdout.splitlines() if line.strip()]
            _require(existing.returncode == 0, "migrator name collision inventory failed before ownership could be verified")
            if not existing_ids:
                return created
            _require(len(existing_ids) == 1 and re.fullmatch(r"[0-9a-f]{12,64}", existing_ids[0]) is not None, "migrator name collision is ambiguous")
            stale_id = existing_ids[0]
            _require(inspect_owned(stale_id, name, label, ("mutating", "inspection"), min(timeout, 15.0)) is not None, "migrator name collision is not an exact owned interruption")
            removed = call(["container", "rm", "--force", stale_id], min(timeout, 15.0))
            _require(removed.returncode == 0, "owned interrupted migrator cleanup failed")
            confirm_absent(stale_id, min(timeout, 15.0))
            created = call(docker_args, timeout)
            if created.returncode != 0:
                return created
        container_id = created.stdout.strip()
        _require(re.fullmatch(r"[0-9a-f]{12,64}", container_id) is not None, "migrator container identity is unavailable")
        _require(inspect_owned(container_id, name, label, purpose, timeout) is not None, "migrator container disappeared before start")
        result: subprocess.CompletedProcess[str] | None = None
        primary_error: BaseException | None = None
        try:
            result = call(["container", "start", "--attach", "--interactive", container_id], timeout, input_text=input_text)
        except BaseException as error:
            primary_error = error
        cleanup_error: BaseException | None = None
        try:
            current = inspect_owned(container_id, name, label, purpose, min(timeout, 15.0))
            if current is not None:
                removed = call(["container", "rm", "--force", container_id], min(timeout, 15.0))
                _require(removed.returncode == 0, "owned migrator cleanup failed")
            confirm_absent(container_id, min(timeout, 15.0))
        except BaseException as error:
            cleanup_error = error
        if cleanup_error is not None:
            raise cleanup_error
        if primary_error is not None:
            raise primary_error
        _require(result is not None, "migrator execution did not return a result")
        return result

    def command(args: list[str], input_text: str | None, schema_root: Path, timeout: float) -> subprocess.CompletedProcess[str]:
        translated = list(args)
        if schema_root.resolve() != runtime_root.resolve():
            translated = ["/migration-stage/prisma/schema.prisma" if value == "/migration-stage/prisma/schema.prisma" else value for value in translated]
        else:
            translated = ["/app/prisma/schema.prisma" if value == "prisma/schema.prisma" else value for value in translated]
        return invoke("/app/node_modules/.bin/prisma", translated, input_text=input_text, schema_root=schema_root, timeout=timeout, purpose="mutating")

    def inspect(script: str, timeout: float) -> str:
        returncode = invoke("node", ["-e", script], input_text=None, schema_root=runtime_root, timeout=timeout, purpose="inspection")
        _require(returncode.returncode == 0, f"bounded database inspection failed; {_inspection_failure_diagnostic(returncode.stderr)}")
        return returncode.stdout

    return command, inspect


__all__ = [
    "CWL_BASELINE_AUTHENTICATED_CHECKSUM", "CWL_BASELINE_COMPATIBILITY", "DatabaseMigrationState", "HISTORICAL_CWL_BASELINE", "HISTORICAL_CWL_BASELINE_CHECKSUM", "HISTORICAL_PK_REPAIR", "HISTORICAL_RAID", "RAID_CANDIDATE_CHECKSUM", "RAID_CATALOG_COMPATIBILITY", "RAID_INCUMBENT_CHECKSUM", "RAID_INDEX_LAYOUTS", "RAID_TABLE", "RAID_TABLE_COLUMNS", "MigrationCompatibilityError", "SUPPORTED_BASELINE_FIRST_DELTA",
    "assert_automatic_migration_sql_safe", "automatic_migration_sql_eligible", "compatibility_digest", "compatibility_sql", "database_destination", "database_identity", "database_observation_identity", "docker_command_runner", "execute_migrations", "inventory_digest",
    "load_environment", "migration_inventory", "validate_applied_history", "validate_candidate_history", "validate_interrupted_history", "validate_raid_inventory_transition", "validate_raid_inventory_transition_static",
    "inspect_database", "reconcile_migration_state", "schema_digest", "validate_candidate_extends_incumbent",
]
