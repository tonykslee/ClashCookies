#!/usr/bin/env python3
"""Choose the runtime artifact profile for a pull request into dev from its own changes.

``ci_validation`` measures a dev pull request against ``main``, so one unpromoted
migration made every later pull request run the deployment lifecycle suites. Here
a pull request whose own changes are documentation, ordinary application code or
the static website skips those suites. Dev pushes and the dev-to-main promotion
pull request keep the cumulative profile, so the full set still runs on everything
before it can reach main. Anything unproven keeps the cumulative profile.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

try:
    from scripts import ci_validation
except ImportError:  # run as a script from the scripts directory
    import ci_validation


# Static website files. The runtime artifact does not package ops/, and no
# runtime, deployment or migration code reads them. Exact paths only; the Caddy
# fragments are deployment input and are deliberately absent.
_WEBSITE_FILES = frozenset(
    f"ops/legal-pages/{name}"
    for name in (
        "README.md", "account.css", "account.html", "account.js", "changelog.html",
        "dusk.css", "dusk.svg", "favicon.svg", "home.css", "home.js", "index.html",
        "preview.py", "privacy.html", "site-config.js", "site.js", "terms.html",
        "test_preview.py",
    )
)


def _own_entries(root: Path, head: str, pr_head_sha: str) -> list[tuple[str, list[str]]]:
    """Return what the pull request's test merge adds to the dev commit it merged into."""
    parents = ci_validation._git(root, "rev-list", "--parents", "-n", "1", head).split()[1:]
    if len(parents) != 2 or parents[1] != pr_head_sha:
        raise ValueError("checkout is not the pull request test merge")
    entries = ci_validation._changed_entries(root, parents[0], head)
    if not entries:
        raise ValueError("empty change range is ambiguous")
    return entries


def classify(*, root: Path, base: str, head: str, event: str, ref_name: str,
             pr_base_ref: str, pr_head_sha: str, repository: str) -> dict[str, Any]:
    """Return the cumulative classification, narrowed only for a proven light dev pull request."""
    cumulative = ci_validation.classify_changes(
        root=root, base=base, head=head, event=event, ref_name=ref_name,
        pr_base_ref=pr_base_ref, repository=repository,
    )
    if event != "pull_request" or pr_base_ref != "dev":
        return cumulative
    try:
        entries = _own_entries(root, head, pr_head_sha)
        remaining = [
            entry for entry in entries
            if not (entry[0] in {"A", "M"} and entry[1][0] in _WEBSITE_FILES)
        ]
        classification = ci_validation._path_classification(remaining)[0] if remaining else "ordinary"
        # An all-website change still builds and verifies the artifact.
        if classification == "docs-only" and len(remaining) != len(entries):
            classification = "ordinary"
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        cumulative["reasons"].append(f"own changes unavailable; cumulative profile kept: {error}")
        return cumulative
    if classification == "docs-only":
        profile = integration = ci_validation.DOCS_ONLY_PROFILE
    elif classification == "ordinary":
        profile, integration = ci_validation.ORDINARY_PROFILE, ci_validation.ORDINARY_INTEGRATION_PROFILE
    else:
        return cumulative
    return {
        **cumulative,
        "classification": classification,
        "profile": profile,
        "integrationProfile": integration,
        "runFull": classification != "docs-only",
        "changedFiles": [path for _status, paths in entries for path in paths],
        "reasons": ["this pull request's own changes need no deployment lifecycle suites; they run on dev and on the promotion"],
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    for name in ("base", "head", "event", "ref-name", "pr-base-ref", "pr-head-sha", "repository"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--root", default=".")
    args = vars(parser.parse_args(argv))
    args["root"] = Path(args["root"]).resolve()
    print(json.dumps(classify(**args), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
