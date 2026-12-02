from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "scripts"))


def load_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


prep = load_module("immutable_runtime_preparation_test", "immutable_runtime_preparation.py")
retention = load_module("durable_artifact_retention_preparation_test", "durable_artifact_retention.py")


class ImmutableRuntimePreparationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.repo = self.root / "checkout"
        self.repo.mkdir(mode=0o700)
        self.sources = self.root / "legacy-sources"
        self.sources.mkdir(mode=0o700)
        self.destination = self.root / "prepared"
        self.destination.mkdir(mode=0o700)
        if os.name == "posix":
            self.repo.chmod(0o700)
            self.sources.chmod(0o700)
            self.destination.chmod(0o700)

    def tearDown(self) -> None:
        self.temp.cleanup()

    def source_evidence(self) -> tuple[dict[str, object], dict[str, Path]]:
        source_sha = "a" * 40
        runtime = self.sources / "runtime"
        if runtime.exists():
            shutil.rmtree(runtime)
        (runtime / "dist").mkdir(parents=True)
        (runtime / "node_modules").mkdir()
        (runtime / "prisma").mkdir()
        (runtime / "startup").mkdir()
        (runtime / "dist" / "ClashCookies.js").write_text("compiled\n", encoding="utf-8")
        (runtime / "node_modules" / "@prisma" / "client").mkdir(parents=True)
        (runtime / "node_modules" / ".prisma" / "client").mkdir(parents=True)
        (runtime / "node_modules" / "prisma" / "build").mkdir(parents=True)
        (runtime / "node_modules" / ".bin").mkdir()
        (runtime / "node_modules" / "@prisma" / "client" / "default.js").write_text("module.exports = {};\n", encoding="utf-8")
        (runtime / "node_modules" / ".prisma" / "client" / "index.js").write_text("module.exports = {};\n", encoding="utf-8")
        native = runtime / "node_modules" / ".prisma" / "client" / "libquery_engine-debian-openssl-3.0.x.so.node"
        native.write_bytes(b"native-engine")
        (runtime / "node_modules" / "prisma" / "build" / "index.js").write_text("#!/usr/bin/env node\n", encoding="utf-8")
        (runtime / "node_modules" / "prisma" / "build" / "index.js").chmod(0o755)
        try:
            (runtime / "node_modules" / ".bin" / "prisma").symlink_to("../prisma/build/index.js")
            self.symlink_fixture_available = True
        except OSError:
            # Windows developer workstations commonly lack SeCreateSymbolicLinkPrivilege;
            # the production Linux contract still requires and verifies this symlink.
            (runtime / "node_modules" / ".bin" / "prisma").write_text("symlink unavailable\n", encoding="utf-8")
            self.symlink_fixture_available = False
        (runtime / "prisma" / "schema.prisma").write_text("datasource db { provider = \"postgresql\" url = env(\"DATABASE_URL\") }\n", encoding="utf-8")
        (runtime / "prisma" / "migrations" / "0001").mkdir(parents=True)
        (runtime / "prisma" / "migrations" / "0001" / "migration.sql").write_text("-- fixture\n", encoding="utf-8")
        (runtime / "package.json").write_text(json.dumps({"scripts": {"start:runtime": "prisma migrate deploy && node dist/ClashCookies.js"}}) + "\n", encoding="utf-8")
        (runtime / "yarn.lock").write_text("# lock\n", encoding="utf-8")
        (runtime / "startup" / "container-start.sh").write_text("#!/usr/bin/env bash\n", encoding="utf-8")
        (runtime / "startup" / "container-start.sh").chmod(0o755)
        marker = f"revision={source_sha}\ndist_digest={prep._wrapper_tree_digest(runtime / 'dist')}\nnode_modules_digest={prep._wrapper_tree_digest(runtime / 'node_modules')}\n".encode("ascii")
        (runtime / "dist" / ".clashcookies-artifact").write_bytes(marker)
        (runtime / "node_modules" / ".clashcookies-artifact").write_bytes(marker)
        components = {name: runtime / name for name in ("dist", "node_modules", "prisma", "package.json", "yarn.lock")}
        components["startup/container-start.sh"] = runtime / "startup" / "container-start.sh"
        source: dict[str, object] = {
            "contract": prep.LEGACY_SOURCE_CONTRACT,
            "version": prep.LEGACY_SOURCE_VERSION,
            "container_id": "fixture-container",
            "checkout_revision": source_sha,
            "image": "node:20-bookworm@sha256:" + "b" * 64,
            "image_digest": "sha256:" + "b" * 64,
            "platform": "linux/amd64",
            "startup": {"entrypoint": "startup/container-start.sh", "prebuilt": True, "migrations": "deferred"},
            "components": {name: str(path) for name, path in components.items()},
        }
        return source, components

    def test_legacy_capture_preserves_complete_runtime_and_is_identity_bound(self) -> None:
        source, _ = self.source_evidence()
        if not self.symlink_fixture_available:
            self.skipTest("runtime symlink fixture requires Linux or Windows symlink privilege")
        target = self.destination / "legacy-runtime-baseline"
        integrity = prep._copy_legacy_runtime(source, target, self.repo, durable=False, verify_docker=False)
        self.assertEqual(prep._integrity(target, maximum_bytes=prep.MAX_LEGACY_BYTES, maximum_entries=prep.MAX_LEGACY_ENTRIES), integrity)
        marker = (target / "dist" / ".clashcookies-artifact").read_text(encoding="ascii")
        self.assertIn(f"revision={'a' * 40}\n", marker)
        self.assertIn("dist_digest=", marker)
        self.assertIn("node_modules_digest=", marker)
        self.assertTrue((target / "startup" / "container-start.sh").exists())

    def test_legacy_capture_rejects_source_mutation_during_copy(self) -> None:
        source, components = self.source_evidence()
        if not self.symlink_fixture_available:
            self.skipTest("runtime symlink fixture requires Linux or Windows symlink privilege")
        before = prep._mapped_integrity(components)
        changed = dict(before)
        changed["tree_sha256"] = "c" * 64
        target = self.destination / "legacy-runtime-baseline"
        with patch.object(prep, "_mapped_integrity", side_effect=[before, changed]):
            with self.assertRaisesRegex(prep.PreparationError, "changed"):
                prep._copy_legacy_runtime(source, target, self.repo, durable=False, verify_docker=False)
        self.assertFalse(target.exists())

    def test_legacy_capture_rejects_unpinned_or_incomplete_image_identity(self) -> None:
        source, _ = self.source_evidence()
        source["image"] = "node:20-bookworm"
        with self.assertRaisesRegex(prep.PreparationError, "digest-pinned"):
            prep._legacy_components(source, self.repo)

    def test_operational_legacy_capture_requires_correlated_docker_evidence(self) -> None:
        source, _ = self.source_evidence()
        target = self.destination / "legacy-runtime-baseline"
        with self.assertRaisesRegex(prep.PreparationError, "checkout path"):
            prep._copy_legacy_runtime(source, target, self.repo, durable=False)

    @unittest.skipUnless(os.name == "posix", "ordinary Docker volume path regression requires POSIX paths")
    def test_ordinary_named_volume_component_defers_host_mountpoint_access(self) -> None:
        source, components = self.source_evidence()
        mount_destinations = {}
        for name, path in components.items():
            mount_destinations[name] = {"type": "bind", "source": str(path), "destination": "/app"}
        ordinary_mountpoint = "/var/lib/docker/volumes/ordinary-node-modules/_data"
        source["components"]["node_modules"] = ordinary_mountpoint
        mount_destinations["node_modules"] = {"type": "volume", "name": "ordinary-node-modules", "source": ordinary_mountpoint, "destination": "/app/node_modules"}
        source["mount_destinations"] = mount_destinations
        parsed = prep._legacy_components(source, self.repo)
        self.assertEqual(parsed["node_modules"], Path(ordinary_mountpoint))

    def test_stalled_volume_stream_is_bounded_and_cleans_disposable_helper(self) -> None:
        class Stream:
            def __init__(self, payload: bytes = b"", on_read=None) -> None:
                self.payload = payload
                self.closed = False
                self.on_read = on_read

            def read(self, _size: int = -1) -> bytes:
                if self.on_read is not None:
                    self.on_read()
                payload, self.payload = self.payload, b""
                return payload

            def close(self) -> None:
                self.closed = True

        class FakeProcess:
            def __init__(self) -> None:
                self.stdout = Stream()
                self.stderr_drained = threading.Event()
                self.stderr = Stream(b"diagnostic output\n", self.stderr_drained.set)
                self.killed = threading.Event()
                self.returncode: int | None = None

            def poll(self) -> int | None:
                return self.returncode

            def kill(self) -> None:
                self.killed.set()
                self.returncode = -9

            def wait(self, timeout: float | None = None) -> int:
                if self.returncode is None:
                    raise subprocess.TimeoutExpired("docker", timeout)
                return self.returncode

        class ArchiveContext:
            def __enter__(self) -> object:
                return object()

            def __exit__(self, *_args: object) -> None:
                return None

        process = FakeProcess()
        commands: list[list[str]] = []

        def fake_run(command, **_kwargs):
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, "removed\n", "")

        def consume(_archive: object) -> None:
            self.assertTrue(process.stderr_drained.wait(timeout=1), "stderr was not drained while streaming")
            self.assertTrue(process.killed.wait(timeout=1), "stalled stream was not interrupted")
            raise OSError("stream stopped")

        with patch.object(prep, "MAX_VOLUME_TAR_SECONDS", 0.05), \
             patch.object(prep.subprocess, "Popen", return_value=process) as popen, \
             patch.object(prep.subprocess, "run", side_effect=fake_run), \
             patch.object(prep.tarfile, "open", return_value=ArchiveContext()):
            with self.assertRaisesRegex(prep.PreparationError, "bounded timeout"):
                prep._run_volume_tar("node:20@sha256:" + "b" * 64, "ordinary-node-modules", consume)

        command = popen.call_args.args[0]
        self.assertIn("--name", command)
        helper_name = command[command.index("--name") + 1]
        self.assertEqual(commands, [["docker", "rm", "--force", helper_name]])
        self.assertIn("--read-only", command)
        self.assertIn("type=volume,source=ordinary-node-modules,target=/source,readonly", command)

    def test_volume_workspace_is_removed_when_materialization_fails_before_stage_creation(self) -> None:
        source, _ = self.source_evidence()
        source["mount_destinations"] = {"node_modules": {"name": "ordinary-node-modules"}}
        snapshot = {"rows": [], "tree_sha256": "a" * 64}
        with patch.object(prep, "_legacy_components", return_value={"node_modules": self.sources / "runtime" / "node_modules"}), \
             patch.object(prep, "_observe_legacy_container", return_value={"volume_snapshots": {"node_modules": snapshot}}), \
             patch.object(prep, "_materialize_volume_snapshot", side_effect=prep.PreparationError("materialization failed")):
            with self.assertRaisesRegex(prep.PreparationError, "materialization failed"):
                prep._copy_legacy_runtime(source, self.destination / "legacy-runtime-baseline", self.repo, durable=False)
        self.assertEqual(list(self.destination.parent.glob(".legacy-volume-*")), [])

    def test_legacy_revision_claim_without_both_observed_markers_is_rejected(self) -> None:
        source, _ = self.source_evidence()
        if not self.symlink_fixture_available:
            self.skipTest("runtime symlink fixture requires Linux or Windows symlink privilege")
        (self.sources / "runtime" / "node_modules" / ".clashcookies-artifact").unlink()
        with self.assertRaisesRegex(prep.PreparationError, "identity marker"):
            prep._copy_legacy_runtime(source, self.destination / "legacy-runtime-baseline", self.repo, durable=False, verify_docker=False)

    def test_legacy_runtime_marker_requires_lf_only_newlines(self) -> None:
        marker = self.root / "identity-marker"
        valid = f"revision={'a' * 40}\ndist_digest={'b' * 64}\nnode_modules_digest={'c' * 64}\n".encode("ascii")
        marker.write_bytes(valid)
        self.assertEqual(
            prep._read_legacy_runtime_marker(marker, "a" * 40),
            {"revision": "a" * 40, "dist_digest": "b" * 64, "node_modules_digest": "c" * 64},
        )
        for invalid in (valid.replace(b"\n", b"\r\n"), b"revision=" + b"a" * 40 + b"\n" + b"dist_digest=" + b"b" * 64 + b"\r\n" + b"node_modules_digest=" + b"c" * 64 + b"\n"):
            with self.subTest(invalid=invalid):
                marker.write_bytes(invalid)
                with self.assertRaisesRegex(prep.PreparationError, "malformed"):
                    prep._read_legacy_runtime_marker(marker, "a" * 40)

    def test_legacy_wrapper_markers_require_exact_agreement_and_digest_contract(self) -> None:
        source, _ = self.source_evidence()
        if not self.symlink_fixture_available:
            self.skipTest("runtime symlink fixture requires Linux or Windows symlink privilege")
        marker = self.sources / "runtime" / "node_modules" / ".clashcookies-artifact"
        marker.write_bytes(marker.read_bytes() + b"revision=" + str(source["checkout_revision"]).encode("ascii") + b"\n")
        with self.assertRaisesRegex(prep.PreparationError, "malformed|contradict"):
            prep._copy_legacy_runtime(source, self.destination / "legacy-runtime-baseline", self.repo, durable=False, verify_docker=False)
        source, _ = self.source_evidence()
        marker = self.sources / "runtime" / "node_modules" / ".clashcookies-artifact"
        lines = marker.read_bytes().splitlines()
        lines[1] = b"dist_digest=" + b"f" * 64
        marker.write_bytes(b"\n".join(lines) + b"\n")
        with self.assertRaisesRegex(prep.PreparationError, "contradict|digest"):
            prep._copy_legacy_runtime(source, self.destination / "legacy-runtime-baseline", self.repo, durable=False, verify_docker=False)

    def test_legacy_custody_conflicts_are_rejected_without_replacement(self) -> None:
        observation = {"image_id": "sha256:" + "a" * 64, "image_digest": "sha256:" + "b" * 64, "image_bytes": 1234}
        protected_ref = prep._legacy_custody_ref(observation["image_digest"])
        commands: list[list[str]] = []

        def inspect_conflict(command, **_kwargs):
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, json.dumps({"Id": "sha256:" + "c" * 64}), "")

        with patch.object(prep.subprocess, "run", side_effect=inspect_conflict):
            with self.assertRaisesRegex(prep.PreparationError, "conflicts"):
                prep._protect_legacy_image_custody(observation)
        self.assertFalse(any(command[0:3] == ["docker", "image", "tag"] for command in commands))
        self.assertEqual(commands[0][-1], protected_ref)

    @unittest.skipUnless(os.name == "posix", "FB-027 descriptor locking requires POSIX")
    def test_operation_lock_requires_canonical_identity_and_real_contention(self) -> None:
        lock = self.root / "app-deploy.lock.flock"
        arbitrary = self.root / "arbitrary.lock"
        with patch.dict(os.environ, {"APP_DIR": str(self.root / "app")}, clear=True):
            with self.assertRaisesRegex(prep.PreparationError, "canonical FB-027"):
                with prep._operation_lock(arbitrary, timeout_seconds=0.1):
                    pass
            with prep._operation_lock(lock, timeout_seconds=0.1):
                self.assertTrue(lock.is_file())

        holder = subprocess.Popen([
            sys.executable,
            "-c",
            "import fcntl,sys,time; f=open(sys.argv[1],'a+'); fcntl.flock(f, fcntl.LOCK_EX); print('ready',flush=True); time.sleep(2)",
            str(lock),
        ], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertEqual(holder.stdout.readline().strip(), "ready")
            with patch.dict(os.environ, {"DEPLOY_LOCK_FILE": str(lock)}, clear=True):
                with self.assertRaisesRegex(prep.PreparationError, "deadline exceeded"):
                    with prep._operation_lock(lock, timeout_seconds=0.1):
                        pass
        finally:
            holder.terminate()
            holder.wait(timeout=5)

    def test_existing_legacy_baseline_is_not_overwritten(self) -> None:
        source, _ = self.source_evidence()
        if not self.symlink_fixture_available:
            self.skipTest("runtime symlink fixture requires Linux or Windows symlink privilege")
        target = self.destination / "legacy-runtime-baseline"
        integrity = prep._copy_legacy_runtime(source, target, self.repo, durable=False, verify_docker=False)
        record = {"contract": "clashcookies.legacy-runtime-baseline", "version": 1, "id": retention.LEGACY_BASELINE_ID, "authenticated": False, "protected": True, "status": "preserved-verified", "runtime_path": str(target), "integrity": integrity, "identity": {"container_id": source["container_id"], "checkout_revision": source["checkout_revision"], "image": source["image"], "image_digest": source["image_digest"], "platform": source["platform"], "startup": source["startup"]}}
        publication = self.root / "publication"
        publication.mkdir(mode=0o700)
        store = retention.RetentionStore(publication, repository_root=self.repo, require_durable=False)
        store.initialize()
        store.register_legacy_baseline(record)
        with self.assertRaisesRegex(retention.RetentionError, "conflicts"):
            store.register_legacy_baseline({**record, "identity": {**record["identity"], "container_id": "different"}})
        self.assertEqual(store.legacy_baseline_status(), record)

    def test_runtime_integrity_detects_mode_and_symlink_substitution(self) -> None:
        runtime = self.destination / "runtime"
        runtime.mkdir()
        if os.name == "posix":
            runtime.chmod(0o700)
        (runtime / "file").write_text("data", encoding="utf-8")
        initial = prep._integrity(runtime)
        if os.name == "posix":
            (runtime / "file").chmod(0o755)
            self.assertNotEqual(prep._integrity(runtime), initial)
        (runtime / "file").write_text("changed", encoding="utf-8")
        self.assertNotEqual(prep._integrity(runtime), initial)

    def test_storage_admission_accounts_for_candidate_and_legacy_overlap(self) -> None:
        assessment = retention.assess_storage([self.destination, self.destination], temporary_bytes=100, persistent_bytes=200, preserved_runtime_bytes=300, incremental_preservation_bytes=400, temporary_inodes=2, persistent_inodes=3, headroom_inodes=4)
        self.assertEqual(len(assessment.filesystems), 1)
        self.assertEqual(assessment.required_bytes, 700)
        self.assertEqual(assessment.required_inodes, 9)

    def test_storage_requirements_measure_candidate_material_once(self) -> None:
        identity = {"artifact_service_zip_bytes": 66 * 1024 * 1024, "archive_bytes": 65 * 1024 * 1024}
        measurement = {"extracted_allocation_bytes": 70 * 1024 * 1024, "entries": 120, "validation_sidecar_bytes": 4096}
        source = {"allocated_bytes": 90 * 1024 * 1024, "inodes": 80}
        incumbent = {"bytes": 500 * 1024 * 1024, "digest": "sha256:" + "a" * 64}
        same_image = {"bytes": 600 * 1024 * 1024, "digest": incumbent["digest"]}
        new_image = {"bytes": 600 * 1024 * 1024, "digest": "sha256:" + "b" * 64}

        same = prep._preparation_storage_requirements(identity, measurement, source, same_image, incumbent)
        changed = prep._preparation_storage_requirements(identity, measurement, source, new_image, incumbent)
        self.assertEqual(same["temporary_bytes"], identity["artifact_service_zip_bytes"] + 2 * identity["archive_bytes"] + measurement["validation_sidecar_bytes"])
        self.assertEqual(same["persistent_bytes"], measurement["extracted_allocation_bytes"] + source["allocated_bytes"] + 4 * 1024 * 1024)
        self.assertEqual(same["new_image_bytes"], 0)
        self.assertEqual(changed["new_image_bytes"], new_image["bytes"])

    @unittest.skipUnless(os.name == "posix", "sparse-file destination allocation regression requires POSIX")
    def test_mapped_bounds_rounds_sparse_source_for_dense_legacy_copy(self) -> None:
        source = self.sources / "sparse-runtime"
        source.mkdir(mode=0o700)
        sparse = source / "sparse.bin"
        with sparse.open("wb") as stream:
            stream.seek(8 * 1024 * 1024)
            stream.write(b"x")
        bounds = prep._mapped_bounds({"dist": source}, destination_root=self.destination)
        self.assertEqual(bounds["bytes"], 8 * 1024 * 1024 + 1)
        self.assertGreaterEqual(bounds["destination_allocated_bytes"], 8 * 1024 * 1024 + 4096)
        self.assertGreater(bounds["destination_allocated_bytes"], bounds["allocated_bytes"])

    def test_custody_roots_must_be_symmetric_disjoint_paths(self) -> None:
        nested = self.destination / "nested"
        with self.assertRaisesRegex(prep.PreparationError, "custody roots overlap"):
            prep._require_disjoint(self.destination, nested, "prepared and nested custody roots")

    def test_development_identity_is_rejected_at_operational_boundary(self) -> None:
        publication = self.root / "publication"
        publication.mkdir(mode=0o700)
        store = retention.RetentionStore(publication, repository_root=self.repo, require_durable=False)
        store.initialize()
        identity = {
            "repository": "tonykslee/ClashCookies", "repository_id": 668452496, "repository_owner_id": 18295450,
            "source_ref": "refs/heads/dev", "source_sha": "a" * 40, "event": "push",
            "producer_workflow": ".github/workflows/runtime-artifact.yml", "producer_revision": "b" * 40,
            "signer_workflow": ".github/workflows/runtime-artifact.yml", "signer_revision": "c" * 40,
            "run_id": 1, "run_attempt": 1, "artifact_id": 1, "artifact_name": "runtime-artifact-1-1",
            "artifact_class": "development-runtime-evidence", "artifact_service_zip_sha256": "d" * 64, "artifact_service_zip_bytes": 1,
            "archive_name": "runtime.tar.gz", "archive_sha256": "e" * 64, "archive_bytes": 1, "platform": "linux/amd64", "image": "node:20-bookworm", "image_digest": "f" * 64, "authorization_context": "development",
        }
        digest = retention.identity_digest(identity)
        path = publication / f"release-{digest}"
        path.mkdir(mode=0o700)
        (path / "identity.json").write_text(json.dumps(identity, sort_keys=True, separators=(",", ":")), encoding="utf-8")
        (path / "artifact-service.zip").write_bytes(b"x")
        class FakeStore:
            root = publication

            def load(self):
                return {"releases": {digest: {"identity": identity, "publication_name": f"release-{digest}", "evidence": {}}}}

            def _verify_owned_release(self, _path, _record):
                return {"st_dev": 0, "st_ino": 0, "st_uid": 0}

        with self.assertRaisesRegex(prep.PreparationError, "development"):
            prep._candidate_record(FakeStore(), digest, None)


if __name__ == "__main__":
    unittest.main()
