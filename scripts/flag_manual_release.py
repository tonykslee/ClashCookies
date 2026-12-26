#!/usr/bin/env python3
"""Flag a dev -> main promotion PR with migration evidence for release review.

The label and comment are informational. Ordinary reviewed migration releases
use the automatic main-promotion path and its exact backup/receiver gates;
edited or removed applied migrations and unknown baselines remain exceptional.

"Pending" uses the launcher's rule (migration inventory or schema.prisma differs), measured from the revision of the
last successful `Deploy Production` run rather than from the PR base, because a promotion whose release was refused
leaves its migrations on main but not in production.
"""

from __future__ import annotations

import argparse
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
from typing import Any, Callable
import urllib.error
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scripts import migration_compatibility as migrations  # noqa: E402
from scripts import migration_schema_preflight as schema_preflight  # noqa: E402

LABEL = "migration-release-review"
LEGACY_LABEL = "manual-release-required"
MARKER = "<!-- migration-release-review -->"
BOT = "github-actions[bot]"
RELEASE_WORKFLOW = "deploy-prod.yml"
MAX_COMMENT_PAGES = 10

# (method, path, JSON body) -> (status, parsed JSON)
Request = Callable[..., tuple[int, Any]]


class FlagError(RuntimeError):
    """GitHub refused or returned something unusable."""


def _call(request: Request, method: str, path: str, body: dict | None = None, *, accept: tuple[int, ...] = ()) -> Any:
    status, value = request(method, path, body)
    if not 200 <= status < 300 and status not in accept:
        raise FlagError(f"GitHub {method} {path} returned HTTP {status}")
    return value


def _released_sha(request: Request, repository: str) -> str:
    """Head revision of the newest successful activation run; both release paths dispatch it."""
    value = _call(request, "GET", f"/repos/{repository}/actions/workflows/{RELEASE_WORKFLOW}/runs?branch=main&status=success&per_page=1")
    runs = value.get("workflow_runs") if isinstance(value, dict) else None
    if not runs:
        raise FlagError("no successful Deploy Production run was found")
    return str(runs[0]["head_sha"])


def _prisma_inputs(root: Path, revision: str) -> tuple[dict[str, str], str]:
    """({migration name: checksum}, schema checksum) of one revision, by the launcher's own functions."""
    archive = subprocess.run(["git", "archive", "--format=tar", revision, "--", "prisma"], cwd=root, check=True, capture_output=True).stdout
    with tempfile.TemporaryDirectory() as directory:
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            for member in tar:
                if member.isfile() and member.name.startswith("prisma/") and ".." not in member.name.split("/"):
                    target = Path(directory) / member.name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(tar.extractfile(member).read())
        inventory = migrations.migration_inventory(Path(directory))
        return {item["name"]: item["sha256"] for item in inventory}, migrations.schema_digest(Path(directory))


def assess(root: Path, candidate: str, released: str) -> dict[str, Any]:
    before, before_schema = _prisma_inputs(root, released)
    after, after_schema = _prisma_inputs(root, candidate)
    result = {
        "new": sorted(set(after) - set(before)),
        "edited": sorted(name for name in set(after) & set(before) if after[name] != before[name]),
        "removed": sorted(set(before) - set(after)),
        "schema": before_schema != after_schema,
    }
    result["required"] = any(result.values())
    return result


def _names(names: list[str]) -> str:
    return ", ".join(f"`{name}`" for name in names)


def _pending_comment(result: dict[str, Any], released: str, candidate: str) -> str:
    lines = [MARKER, "### This promotion includes database migration changes", "",
             "An approved merge to `main` authorizes the ordinary automatic release path. The deploy runner still requires "
             "exact CI and artifact evidence, receiver migration admission, a fresh protected backup bound to the observed "
             "database identity, and terminal health verification. This label is informational and does not claim that "
             "activation is safe.", ""]
    if result["new"]:
        lines.append(f"- New migrations: {_names(result['new'])}")
        unchecked = [name for name in result["new"] if name not in schema_preflight.GUARDED]
        if unchecked:
            lines.append(f"- Of these, no live-schema check exists for: {_names(unchecked)}")
    if result["edited"]:
        lines.append(f"- Released migrations edited: {_names(result['edited'])}")
    if result["removed"]:
        lines.append(f"- Released migrations removed: {_names(result['removed'])}")
    if result["edited"] or result["removed"]:
        lines.append("- Editing or removing migrations already in the released inventory is outside the ordinary forward-extension path and needs exceptional review.")
    if result["schema"]:
        lines.append("- `prisma/schema.prisma` changed")
    lines += ["", f"Compared `{candidate}` with `{released}`, the revision of the last successful Deploy Production run.", "",
              "This label is informational only. The receiver's running release remains authoritative about pending migrations; "
              "the automatic runner refuses when its exact candidate, schema, backup, or recovery evidence is missing or unsafe."]
    return "\n".join(lines)


def _clear_comment(released: str, candidate: str) -> str:
    return "\n".join([MARKER, "### No pending database migration was detected", "",
                      f"Compared `{candidate}` with `{released}`, the revision of the last successful Deploy Production run.", "",
                      "This does not show that an automatic release will succeed; its gates still apply."])


def _unknown_comment(reason: str) -> str:
    return "\n".join([MARKER, "### Migration release status is unknown", "",
                      f"Whether a database migration is pending could not be determined: {reason}.", "",
                      "The automatic runner will fail closed on an unknown baseline or inventory. Resolve the evidence before relying on this promotion; this comment does not authorize a manual or exceptional release."])


def _existing_comment(request: Request, repository: str, number: int) -> int | None:
    for page in range(1, MAX_COMMENT_PAGES + 1):
        comments = _call(request, "GET", f"/repos/{repository}/issues/{number}/comments?per_page=100&page={page}")
        if not comments:
            return None
        for comment in comments:
            if comment.get("user", {}).get("login") == BOT and str(comment.get("body", "")).startswith(MARKER):
                return int(comment["id"])
    raise FlagError("too many comments to find the earlier flag")


def _publish(request: Request, repository: str, number: int, *, flagged: bool, body: str) -> None:
    base = f"/repos/{repository}"
    existing = _existing_comment(request, repository, number)
    if flagged:
        # 422: the label already exists.
        _call(request, "POST", f"{base}/labels", {"name": LABEL, "color": "d93f0b", "description": "Migration evidence is present or unresolved; automatic gates remain authoritative"}, accept=(422,))
        _call(request, "POST", f"{base}/issues/{number}/labels", {"labels": [LABEL]})
    else:
        _call(request, "DELETE", f"{base}/issues/{number}/labels/{LABEL}", accept=(404,))
    _call(request, "DELETE", f"{base}/issues/{number}/labels/{LEGACY_LABEL}", accept=(404,))
    if existing is not None:
        _call(request, "PATCH", f"{base}/issues/comments/{existing}", {"body": body})
    elif flagged:
        _call(request, "POST", f"{base}/issues/{number}/comments", {"body": body})


def run(root: Path, repository: str, number: int, candidate: str, request: Request) -> int:
    """Update the PR. Returns 1 when the answer is unknown, after flagging it for manual release."""
    candidate = subprocess.run(["git", "rev-parse", f"{candidate}^{{commit}}"], cwd=root, check=True, capture_output=True, text=True).stdout.strip()
    try:
        released = _released_sha(request, repository)
        result = assess(root, candidate, released)
    except (FlagError, subprocess.CalledProcessError, migrations.MigrationCompatibilityError, OSError, tarfile.TarError, KeyError) as error:
        reason = str(error) if isinstance(error, (FlagError, migrations.MigrationCompatibilityError)) else f"the released or candidate Prisma files could not be read ({type(error).__name__})"
        _publish(request, repository, number, flagged=True, body=_unknown_comment(reason))
        print(f"UNKNOWN: {reason}")
        return 1
    body = _pending_comment(result, released, candidate) if result["required"] else _clear_comment(released, candidate)
    _publish(request, repository, number, flagged=result["required"], body=body)
    print(json.dumps({"releasedSha": released, "candidateSha": candidate, **result}, sort_keys=True))
    return 0


def _github(token: str, api_url: str) -> Request:
    def request(method: str, path: str, body: dict | None = None) -> tuple[int, Any]:
        headers = {"Accept": "application/vnd.github+json", "Authorization": f"Bearer {token}", "X-GitHub-Api-Version": "2022-11-28"}
        data = None if body is None else json.dumps(body).encode("utf-8")
        try:
            with urllib.request.urlopen(urllib.request.Request(api_url + path, data=data, headers=headers, method=method), timeout=30) as response:
                return response.status, json.loads(response.read() or b"null")
        except urllib.error.HTTPError as error:
            return error.code, None
    return request


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--pr", type=int, required=True)
    parser.add_argument("--candidate", default="HEAD")
    args = parser.parse_args(argv)
    request = _github(os.environ["GITHUB_TOKEN"], os.environ.get("GITHUB_API_URL", "https://api.github.com"))
    return run(Path.cwd(), os.environ["GITHUB_REPOSITORY"], args.pr, args.candidate, request)


if __name__ == "__main__":
    raise SystemExit(main())
