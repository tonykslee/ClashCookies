#!/usr/bin/env python3
"""Choose runtime artifact validation from exact event refs and changed inputs.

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
             pr_base_ref: str, pr_head_sha: str, repository: str,
             pr_head_ref: str = "", pr_head_repository: str = "") -> dict[str, Any]:
    """Keep runtime validation full on promotions; narrow only exact safe dev PR inputs."""
    cumulative = ci_validation.classify_changes(
        root=root, base=base, head=head, event=event, ref_name=ref_name,
        pr_base_ref=pr_base_ref, pr_head_ref=pr_head_ref, pr_head_sha=pr_head_sha,
        pr_head_repository=pr_head_repository, repository=repository,
    )
    if event == "pull_request" and pr_base_ref == "main":
        # The standard CI promotion profile skips its own suite. Runtime CI
        # keeps the full artifact/validation jobs and may reuse only a dev push
        # whose exact cumulative inputs can be reproduced from this test merge.
        full = {
            **cumulative,
            "classification": "high-risk",
            "profile": ci_validation.HIGH_RISK_PROFILE,
            "integrationProfile": ci_validation.FULL_INTEGRATION_PROFILE,
            "runFull": True,
        }
        try:
            if (pr_head_ref != "dev" or not repository or pr_head_repository != repository
                    or not ci_validation._SHA.fullmatch(base)
                    or not ci_validation._SHA.fullmatch(head)
                    or not ci_validation._SHA.fullmatch(pr_head_sha)):
                raise ValueError("promotion refs or repository identity are unproven")
            current_main = ci_validation._git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
            if current_main != base:
                raise ValueError("main moved since the promotion test merge base")
            parents = ci_validation._git(root, "rev-list", "--parents", "-n", "1", head).split()[1:]
            if parents != [base, pr_head_sha]:
                raise ValueError("promotion test merge parents do not match exact main/dev revisions")
            merge_tree = ci_validation._git(root, "rev-parse", f"{head}^{{tree}}")
            dev_tree = ci_validation._git(root, "rev-parse", f"{pr_head_sha}^{{tree}}")
            if merge_tree != dev_tree:
                raise ValueError("promotion test merge tree differs from exact dev head tree")
            lifecycle_profile, fingerprint = ci_validation.dev_validation_inputs(root, base, pr_head_sha)
            if lifecycle_profile == ci_validation.FULL_INTEGRATION_PROFILE:
                entries = ci_validation._changed_entries(root, base, pr_head_sha)
                full["validationBaseSha"] = base
                full["evidenceSha"] = fingerprint
                full["treeSha"] = merge_tree
                full["changedFiles"] = [path for _status, paths in entries for path in paths]
                full["reasons"] = ["exact same-repository dev to main test merge; cumulative dev lifecycle inputs reproduced"]
            else:
                full["reasons"] = ["promotion merge is exact but dev push profile did not require full lifecycle evidence"]
        except (OSError, subprocess.CalledProcessError, ValueError) as error:
            full["reasons"] = [f"promotion lifecycle inputs unavailable; full runtime matrix required: {error}"]
        return full
    if event == "pull_request" and pr_base_ref == "dev" and cumulative.get("classification") == "static-website":
        static_profile = cumulative.get("staticSiteProfile")
        static_pr_profile = cumulative.get("prIntegrationProfile")
        if (cumulative.get("profile") == "static-website-pr"
                and static_pr_profile == "static-website-pr"
                and static_profile in {"legal-pages", "weights", "legal-pages,weights"}
                and cumulative.get("runFull") is False):
            static_runtime_profile = {
                **cumulative,
                "classification": "ordinary",
                "profile": ci_validation.ORDINARY_PROFILE,
                "integrationProfile": ci_validation.ORDINARY_INTEGRATION_PROFILE,
                "runFull": True,
                "reasons": [f"exact {static_profile} website PR: build and attest the runtime artifact with ordinary smoke validation"],
            }
            # CI's cumulative fingerprint describes dev-push lifecycle inputs;
            # this PR runs ordinary smoke only and cannot emit reusable evidence.
            static_runtime_profile.pop("validationBaseSha", None)
            static_runtime_profile.pop("evidenceSha", None)
            return static_runtime_profile
        return {
            **cumulative,
            "classification": "high-risk",
            "profile": ci_validation.HIGH_RISK_PROFILE,
            "integrationProfile": ci_validation.FULL_INTEGRATION_PROFILE,
            "runFull": True,
            "reasons": ["static website profile is missing or unrecognized; full runtime validation required"],
        }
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
    for name in ("base", "head", "event", "ref-name", "pr-base-ref", "pr-head-sha", "pr-head-ref",
                 "pr-head-repository", "repository"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--root", default=".")
    args = vars(parser.parse_args(argv))
    args["root"] = Path(args["root"]).resolve()
    print(json.dumps(classify(**args), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
