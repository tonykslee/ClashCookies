"""Bounded, read-only SSH diagnostics for the automatic release preflight."""

from __future__ import annotations

import contextlib
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from types import SimpleNamespace
from typing import Any

import deploy_prod
import runtime_artifact_provenance as provenance


MAX_COMMAND_SECONDS = 120
CONNECT_TIMEOUT_SECONDS = 10
# Failure evidence: run 50181883265 on main 3985edc67a174b51b61066d2b74a2107514e4460;
# owner also matched run 50196666452 to UFW LIMIT blocks.
# The source digest pins the runner-local shared OpenSSH transport path.
REVIEWED_DEPLOY_PROD_SHA256 = "74ec46d40b92f69e416e67eab1ba29ddf41b98fb6cbbd6e79eb8d594290ba5d6"


def _git_blob_sha(path: Path) -> str:
    raw = path.read_bytes()
    return hashlib.sha1(b"blob " + str(len(raw)).encode("ascii") + b"\0" + raw).hexdigest()


def _phase(stderr: str, stdout: str, returncode: int | None) -> str:
    text = f"{stderr}\n{stdout}"
    lowered = text.lower()
    if "mux_client_hello_exchange" in lowered or "mux_client_request_session" in lowered:
        return "reused authenticated transport"
    if "host key verification failed" in lowered or "remote host identification has changed" in lowered:
        return "host-key"
    if "Exit status " in text or stdout.strip():
        return "remote output/exit"
    if "authenticated to " in lowered:
        return "authentication/session"
    if "permission denied (publickey)" in lowered or "too many authentication failures" in lowered:
        return "authentication/session"
    if any(token in text for token in ("Entering interactive session", "Offering public key:", "Authentications that can continue:")):
        return "authentication/session"
    if "Server host key:" in text:
        return "host-key"
    if "Connecting to " in text or "Connection established." in text or "connect to address" in lowered or "connection timed out" in lowered or "connection refused" in lowered:
        return "TCP connect"
    return "UNKNOWN"


def _safe_evidence(stderr: str, stdout: str, returncode: int | None) -> str:
    text = f"{stderr}\n{stdout}".lower()
    if returncode == 0 and ("mux_client_hello_exchange" in text or "mux_client_request_session" in text):
        return "existing_authenticated_transport"
    if "bounded command output exceeded" in text:
        return "ssh_output_exceeded_canonical_limit"
    if returncode is not None and deploy_prod._is_retryable_read_only_ssh_transport_failure(
        deploy_prod.CommandResult(returncode, stdout, stderr)
    ):
        if "connection refused" in text:
            return "tcp_connection_refused"
        return "tcp_connect_timed_out"
    if "authenticated to " in text and ("timed out" in text or returncode == 124):
        return "post_auth_session_timeout"
    if "connection established." in text and ("timed out" in text or returncode == 124):
        return "post_connect_session_timeout"
    if "host key verification failed" in text or "remote host identification has changed" in text:
        return "host_key_verification_failed"
    if "permission denied (publickey)" in text or "too many authentication failures" in text:
        return "authentication_rejected_or_unavailable"
    if "permission denied" in text:
        return "remote_permission_denied"
    if "connection refused" in text:
        return "tcp_connection_refused"
    if "connection reset by peer" in text:
        return "ssh_connection_reset"
    if "no route to host" in text or "network is unreachable" in text:
        return "tcp_route_unavailable"
    if "could not resolve hostname" in text:
        return "ssh_host_resolution_failed"
    if "kex_exchange_identification" in text or "banner exchange" in text:
        return "ssh_session_negotiation_failed"
    if "channel 0: open failed" in text:
        return "ssh_session_channel_failed"
    if "modulenotfounderror" in text or "no module named" in text:
        return "receiver_python_dependency_unavailable"
    if "command not found" in text:
        return "receiver_command_unavailable"
    if "permissionerror" in text or "permission denied" in text:
        return "receiver_file_access_denied"
    if "no such file or directory" in text:
        return "receiver_expected_path_missing"
    if "resource_admission=denied reason=" in text:
        reason = re.search(r"resource_admission=denied reason=([a-z_]+)", text)
        return f"resource_admission_denied:{reason.group(1) if reason else 'unknown'}"
    if "resource_admission=approved" in text:
        return "resource_admission_approved"
    if "status\": \"blocked\"" in text or '"status":"blocked"' in text:
        return "receiver_probe_returned_blocked_evidence"
    if "status\": \"unknown\"" in text or '"status":"unknown"' in text:
        return "receiver_probe_returned_unknown_evidence"
    if returncode == 0:
        return "probe_completed; inspect sanitized stage result"
    if returncode is None:
        return "bounded_timeout; remote completion unknown"
    return "remote_command_failed; raw diagnostics withheld"


def _safe_stage_code(message: str) -> str | None:
    text = message.lower()
    codes = (
        ("receiver incumbent preflight is blocked", "receiver_incumbent_blocked"),
        ("receiver incumbent preflight is unknown", "receiver_incumbent_unknown"),
        ("receiver preflight is blocked", "receiver_policy_blocked"),
        ("receiver preflight is unknown", "receiver_policy_unknown"),
        ("backup timer is not active and enabled", "backup_timer_not_active_or_enabled"),
        ("last production backup run did not finish successfully", "backup_service_not_successful_or_running"),
        ("reports no completed backup run", "backup_completion_timestamp_unavailable"),
        ("last successful backup is too old or contradictory", "backup_timestamp_stale_or_contradictory"),
        ("production host resource admission refused", "resource_admission_refused"),
        ("returned malformed evidence", "receiver_probe_evidence_malformed"),
        ("incomplete", "receiver_probe_evidence_incomplete"),
        ("checkout revision does not equal", "dispatch_checkout_sha_mismatch"),
        ("diagnostic requested an unreviewed github endpoint", "unreviewed_local_pin_lookup"),
    )
    for marker, code in codes:
        if marker in text:
            return code
    return None


def _safe_result_code(result: Any) -> str | None:
    if isinstance(result, dict) and result.get("status") in {"PASS", "BLOCKED", "UNKNOWN"}:
        status = result["status"].lower()
        if result.get("code") == "missing-exact-revision" and result.get("operationalStatus") == "PASS":
            return "expected_missing_exact_revision; operational_checks_passed"
        codes = []
        checks = result.get("checks", [])
        if isinstance(checks, list):
            for check in checks:
                if isinstance(check, dict) and check.get("status") in {"PASS", "BLOCKED", "UNKNOWN"}:
                    code = check.get("code")
                    if isinstance(code, str) and re.fullmatch(r"[a-z0-9_-]{1,80}", code):
                        codes.append(code)
        suffix = ",".join(sorted(set(codes)))
        return f"receiver_evidence_{status}" + (f";check_codes={suffix}" if suffix else "")
    if isinstance(result, dict) and "startedAt" in result and "finishedAt" in result:
        return "backup_units_passed; timestamps withheld"
    return None


def _result_failed(result: Any) -> bool:
    if isinstance(result, dict) and "startedAt" in result and "finishedAt" in result:
        return False
    if isinstance(result, dict) and result.get("code") == "missing-exact-revision" and result.get("operationalStatus") == "PASS":
        return False
    return isinstance(result, dict) and result.get("status") in {"BLOCKED", "UNKNOWN"}


def _run_sequence(stages: list[tuple[str, Any]], records: list[dict[str, Any]], output=print) -> int:
    failed = False
    for stage, probe in stages:
        started = time.monotonic_ns()
        before = len(records)
        out, err = io.StringIO(), io.StringIO()
        error = None
        result = None
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                result = probe()
        except BaseException as caught:  # diagnostics must emit sanitized failure evidence
            error = caught
            failed = True
        related = records[before:]
        if not related:
            code = _safe_stage_code(f"{out.getvalue()}\n{err.getvalue()}\n{error or ''}")
            output(json.dumps({"stage": stage, "elapsed_ms": (time.monotonic_ns()-started)//1_000_000,
                "exit_status": 2 if error else 0, "ssh_phase": "UNKNOWN",
                "transport_evidence": "no_ssh_call_observed", "semantic_outcome": code or "probe_setup_failed"}, sort_keys=True))
            failed = True
            continue
        semantic = _safe_result_code(result) or _safe_stage_code(f"{out.getvalue()}\n{err.getvalue()}\n{error or ''}") or "probe_completed"
        if _result_failed(result):
            failed = True
        retryable = [
            deploy_prod._is_retryable_read_only_ssh_transport_failure(
                deploy_prod.CommandResult(record["exit_status"], record["stdout"], record["stderr"], record.get("timeout_seconds", 0))
            )
            for record in related
        ]
        recovered_refusal = len(related) > 1 and related[-1]["exit_status"] == 0 and any(
            retryable[index] and "connection refused" in related[index]["stderr"].lower()
            for index in range(len(related) - 1)
        )
        recovered_timeout = len(related) > 1 and related[-1]["exit_status"] == 0 and any(
            retryable[index] and "timed out" in related[index]["stderr"].lower()
            for index in range(len(related) - 1)
        )
        exhausted_transport = related[-1]["exit_status"] != 0 and retryable[-1]
        retry_outcome = (
            "recovered_transient_refusal" if recovered_refusal else
            "recovered_transient_connect_timeout" if recovered_timeout else
            "transient_transport_failure_exhausted" if exhausted_transport else
            "retry_stopped_on_nonretryable_failure" if any(retryable[:-1]) and related[-1]["exit_status"] != 0 else
            "not_retried"
        )
        if retry_outcome == "transient_transport_failure_exhausted":
            semantic = retry_outcome
        for index, record in enumerate(related, start=1):
            transport = _safe_evidence(record["stderr"], record["stdout"], record["exit_status"])
            record_semantic = _safe_evidence(record["stderr"], record["stdout"], record["exit_status"])
            if semantic != "expected_missing_exact_revision; operational_checks_passed" and record_semantic.startswith(("resource_admission_", "remote_permission_denied")):
                semantic = record_semantic
            if record["exit_status"] == 0 and semantic == "probe_completed":
                semantic = "remote_probe_output_withheld"
            output(json.dumps({"stage": stage,
                "attempt": index,
                "elapsed_ms": record["elapsed_ms"], "exit_status": record["exit_status"],
                "ssh_phase": _phase(record["stderr"], record["stdout"], record["exit_status"]),
                "transport_evidence": transport, "sanitized_result": transport,
                "retry_outcome": retry_outcome, "semantic_outcome": semantic}, sort_keys=True))
            if record["exit_status"] != 0 and not retry_outcome.startswith("recovered_transient_"):
                failed = True
    return 1 if failed else 0


def _main() -> int:
    deploy_source = Path("scripts/deploy_prod.py").read_text(encoding="utf-8").encode("utf-8")
    if hashlib.sha256(deploy_source).hexdigest() != REVIEWED_DEPLOY_PROD_SHA256:
        print("diagnostic refused: reviewed release preflight implementation changed")
        return 2
    host = os.environ.get("SSH_HOST", "").strip()
    user = os.environ.get("SSH_USER", "").strip()
    port_text = os.environ.get("SSH_PORT", "22").strip() or "22"
    identity_text = os.environ.get("SSH_PRIVATE_KEY", "").replace("\r\n", "\n").strip()
    known_hosts_text = os.environ.get("SSH_KNOWN_HOSTS", "").replace("\r\n", "\n").strip()
    try:
        receiver = json.loads(os.environ.get("DEPLOY_RECEIVER_CONFIG", ""))
        port = int(port_text)
    except (ValueError, TypeError):
        print("diagnostic refused: required SSH or receiver configuration is invalid")
        return 2
    if (not re.fullmatch(r"[A-Za-z0-9._-]+", host)
            or not re.fullmatch(r"[A-Za-z0-9._-]+", user)
            or not 1 <= port <= 65535 or not identity_text or not known_hosts_text
            or not isinstance(receiver, dict)):
        print("diagnostic refused: required SSH or receiver configuration is invalid")
        return 2

    with tempfile.TemporaryDirectory(prefix="cc-release-diagnostic-") as temp:
        root = Path(temp)
        identity_path = root / "identity"
        known_hosts_path = root / "known_hosts"
        identity_path.write_text(identity_text + "\n", encoding="utf-8")
        known_hosts_path.write_text(known_hosts_text + "\n", encoding="utf-8")
        identity_path.chmod(0o600)
        known_hosts_path.chmod(0o600)
        value = {
            "contract": deploy_prod.CONFIG_CONTRACT,
            "version": 1,
            "repository": "tonykslee/ClashCookies",
            "local": {
                "ssh_identity": str(identity_path),
                "known_hosts": str(known_hosts_path),
                "ssh_host": host,
                "ssh_user": user,
                "ssh_port": port,
                "ssh_connect_timeout_seconds": CONNECT_TIMEOUT_SECONDS,
                "ssh_executable": "ssh",
                "gh_executable": "gh",
                "repository_root": str(Path.cwd()),
            },
            "receiver": receiver,
            "custody": {},
            "transport": {"delivery": "ssh", "activation": "workflow", "workflow_name": "Deploy Production", "ssh_connection_reuse": True},
        }
        config = deploy_prod.DeployConfig(value, root / "diagnostic.json", Path.cwd())
        original_ssh_args = deploy_prod._ssh_args
        original_gh_json = deploy_prod._gh_json

        def local_exact_revision(config_arg: Any, endpoint: str, runner_arg: Any, **_kwargs: Any) -> Any:
            """Resolve pins from the checked-out GITHUB_SHA without a GitHub API token."""
            if os.environ.get("GITHUB_SHA") != subprocess.run(
                    ["git", "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip():
                raise RuntimeError("checkout revision does not equal the dispatch revision")
            if endpoint == f"repos/tonykslee/ClashCookies/contents/scripts?ref={os.environ.get('GITHUB_SHA')}":
                return [
                    {"name": name, "type": "file", "sha": _git_blob_sha(Path("scripts") / name)}
                    for name in deploy_prod.RECEIVER_MODULES
                ]
            if endpoint == f"repos/tonykslee/ClashCookies/contents/.github/workflows/deploy-prod.yml?ref={os.environ.get('GITHUB_SHA')}":
                path = Path(".github/workflows/deploy-prod.yml")
                raw = path.read_bytes()
                return {"path": str(path).replace("\\", "/"), "encoding": "base64", "content": base64.b64encode(raw).decode("ascii")}
            raise RuntimeError("diagnostic requested an unreviewed GitHub endpoint")

        deploy_prod._gh_json = local_exact_revision

        def verbose_ssh_args(config_arg: Any, *, scp: bool = False, connect_timeout_seconds: int | None = None, **options: Any) -> list[str]:
            args = original_ssh_args(config_arg, scp=scp, connect_timeout_seconds=connect_timeout_seconds, **options)
            if not scp:
                args.insert(1, "-vv")
            return args

        deploy_prod._ssh_args = verbose_ssh_args
        records: list[dict[str, Any]] = []

        def runner(command: list[str], **kwargs: Any) -> deploy_prod.CommandResult:
            # Never surface command arguments, output, host identity, or OpenSSH trace.
            is_ssh = bool(command and Path(command[0]).name == "ssh")
            timeout = min(int(kwargs.get("timeout", MAX_COMMAND_SECONDS)), MAX_COMMAND_SECONDS)
            started = time.monotonic_ns()
            try:
                result = subprocess.run(
                    command,
                    cwd=kwargs.get("cwd"),
                    input=kwargs.get("input_text", ""),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=timeout,
                    check=False,
                )
                stdout, stderr, code, timeout_seconds = result.stdout, result.stderr, result.returncode, 0
                if (len(stdout.encode("utf-8", errors="replace")) > deploy_prod.MAX_OUTPUT
                        or len(stderr.encode("utf-8", errors="replace")) > deploy_prod.MAX_OUTPUT):
                    stdout, stderr, code = "", "bounded command output exceeded", 1
            except subprocess.TimeoutExpired as error:
                stdout = error.stdout.decode("utf-8", "replace") if isinstance(error.stdout, bytes) else (error.stdout or "")
                stderr = error.stderr.decode("utf-8", "replace") if isinstance(error.stderr, bytes) else (error.stderr or "")
                code, timeout_seconds = 124, timeout
            except OSError:
                stdout, stderr, code, timeout_seconds = "", "", 127, 0
            if is_ssh:
                records.append({
                    "elapsed_ms": (time.monotonic_ns() - started) // 1_000_000,
                    "exit_status": code,
                    "phase": _phase(stderr, stdout, code),
                    "stderr": stderr,
                    "stdout": stdout,
                    "timeout_seconds": timeout_seconds,
                })
            return deploy_prod.CommandResult(code, stdout, stderr, timeout_seconds)

        sha = os.environ.get("GITHUB_SHA", "")
        workflow = provenance.RELEASE_SIGNER_WORKFLOW
        candidate = {
            "targetSha": sha,
            "identityDigest": hashlib.sha256(f"read-only-diagnostic:{sha}".encode()).hexdigest(),
            "identityKind": "synthetic-diagnostic-only",
            "identity": SimpleNamespace(
                source_sha=sha,
                producer_workflow=workflow,
                producer_revision=sha,
                signer_workflow=provenance.RELEASE_SIGNER_WORKFLOW,
                signer_revision=sha,
            ),
        }
        stages = [
            ("incumbent_preflight", lambda: deploy_prod._inspect_incumbent(config, candidate, runner)),
            ("receiver_policy_preflight", lambda: deploy_prod._verify_receiver_revision_policy(config, candidate, runner)),
            ("backup_units_preflight", lambda: deploy_prod._read_backup_unit_status(config, runner)),
            ("incumbent_recheck", lambda: deploy_prod._inspect_incumbent(config, candidate, runner)),
            ("receiver_policy_recheck", lambda: deploy_prod._verify_receiver_revision_policy(config, candidate, runner)),
            ("installed_wrapper_admission_only", lambda: deploy_prod._assert_host_admission(config, candidate, runner)),
            ("backup_units_recheck", lambda: deploy_prod._read_backup_unit_status(config, runner)),
        ]

        try:
            try:
                with deploy_prod._automatic_ssh_transport(config):
                    print(json.dumps({"stage": "shared_transport_setup", "exit_status": 0, "transport_evidence": "owned_linux_control_master_ready"}, sort_keys=True))
                    return _run_sequence(stages, records)
            except deploy_prod.DeployProdError:
                print(json.dumps({"stage": "shared_transport_setup", "exit_status": 2, "transport_evidence": "owned_linux_control_master_setup_failed", "semantic_outcome": "diagnostic_stopped_before_ssh_probes"}, sort_keys=True))
                return 2
        finally:
            deploy_prod._ssh_args = original_ssh_args
            deploy_prod._gh_json = original_gh_json


if __name__ == "__main__":
    raise SystemExit(_main())
