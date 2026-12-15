from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from scripts import verify_runtime_build_dependencies as dependencies


class RuntimeBuildDependencyTests(unittest.TestCase):
    def prepare(self, root: Path) -> None:
        modules = root / "node_modules"
        (modules / ".prisma/client").mkdir(parents=True)
        (modules / "@prisma/engines").mkdir(parents=True)
        (modules / ".yarn-integrity").write_text(json.dumps({"lockfileEntries": {}}), encoding="utf-8")
        for package in dependencies.PRISMA_PACKAGES:
            manifest = modules / package / "package.json"
            manifest.parent.mkdir(parents=True, exist_ok=True)
            manifest.write_text(json.dumps({"version": "5.22.0"}), encoding="utf-8")
        for relative in dependencies.REQUIRED_FILES[1:]:
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"verified engine fixture")

    def test_accepts_integrity_metadata_and_matching_platform_engines(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.prepare(root)
            self.assertEqual(dependencies.validate(root), "5.22.0")

    def test_lifecycle_artifact_job_provisions_a_clean_workspace_before_preflight(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.assertFalse((root / "node_modules").exists())
            with self.assertRaisesRegex(ValueError, "Yarn install integrity metadata"):
                dependencies.validate(root)

            script = (Path(__file__).resolve().parents[1] / "scripts/gitlab-lifecycle-artifact.sh").read_text(encoding="utf-8")
            install = script.index("yarn install --frozen-lockfile")
            preflight = script.index("python3 scripts/verify_runtime_build_dependencies.py")
            self.assertLess(install, preflight, "a disposable guest must provision dependencies before validating them")

            lifecycle = (Path(__file__).resolve().parents[1] / "scripts/verify-deployment-lifecycle.sh").read_text(encoding="utf-8")
            image_setup = 'bash scripts/prepare-lifecycle-test-images.sh "$runtime_platform" "$runtime_image" "$postgres_image"'
            self.assertIn("node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5", lifecycle)
            self.assertLess(lifecycle.index(image_setup), lifecycle.index('docker network create "$network"'))
            self.assertLess(lifecycle.index(image_setup), lifecycle.index('docker run --detach --name "$postgres"'))

    @unittest.skipIf(os.name == "nt", "the clean disposable Linux guest is exercised in GitLab")
    def test_artifact_bootstrap_executes_from_empty_node_modules(self) -> None:
        bash = shutil.which("bash")
        self.assertIsNotNone(bash)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scripts = root / "scripts"
            stubs = root / "stubs"
            scripts.mkdir()
            stubs.mkdir()
            shutil.copy(Path(__file__).resolve().parents[1] / "scripts/gitlab-lifecycle-artifact.sh", scripts)
            shutil.copy(Path(__file__).resolve().parents[1] / "scripts/verify_runtime_build_dependencies.py", scripts)
            events = root / "events"
            (scripts / "build-runtime-artifact.sh").write_text(
                """#!/usr/bin/env bash
set -euo pipefail
while (($#)); do case "$1" in --output) output="$2"; shift 2;; --expected-sha) sha="$2"; shift 2;; *) shift;; esac; done
archive="$output/clashcookies-runtime-${sha}.tar.gz"
printf 'runtime' > "$archive"
digest="$(sha256sum "$archive" | cut -d' ' -f1)"
printf '%s  %s\\n' "$digest" "$(basename "$archive")" > "${archive}.sha256"
printf '{}' > "${archive}.manifest.json"
""",
                encoding="utf-8",
            )
            (stubs / "git").write_text("#!/usr/bin/env bash\nprintf '%s\\n' \"$CI_COMMIT_SHA\"\n", encoding="utf-8")
            (stubs / "node").write_text(
                "#!/usr/bin/env bash\ncase \"$*\" in *process.platform*) echo linux-x64;; *process.versions.modules*) echo 108;; *) exit 2;; esac\n",
                encoding="utf-8",
            )
            (stubs / "yarn").write_text(
                f"""#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == --version ]]; then echo 1.22.22; exit 0; fi
test "$1" = install
mkdir -p node_modules/.prisma/client node_modules/@prisma/engines
printf '{{"lockfileEntries":{{}}}}\\n' > node_modules/.yarn-integrity
for package in prisma @prisma/client @prisma/engines; do mkdir -p "node_modules/$package"; printf '{{"version":"5.22.0"}}\\n' > "node_modules/$package/package.json"; done
printf 'verified Prisma query engine fixture' > node_modules/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node
printf 'verified Prisma schema engine fixture' > node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x
printf 'install\\n' >> '{events.as_posix()}'
""",
                encoding="utf-8",
            )
            (stubs / "docker").write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
            (stubs / "python3").write_text(
                f"""#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == scripts/verify_runtime_build_dependencies.py ]]; then
  printf 'preflight\\n' >> '{events.as_posix()}'
  exec "$REAL_PYTHON" "$@"
fi
if [[ "$1" == scripts/prepare-deployment-lifecycle-fixture.py ]]; then
  mkdir -p lifecycle-artifact/fixture
  : > lifecycle-artifact/fixture/lifecycle-test-artifact-service.zip
  : > lifecycle-artifact/fixture/lifecycle-test-identity.json
  printf 'fixture\\n' >> '{events.as_posix()}'
  exit 0
fi
exit 2
""",
                encoding="utf-8",
            )
            for executable in stubs.iterdir():
                executable.chmod(0o755)

            self.assertFalse((root / "node_modules").exists())
            environment = dict(os.environ)
            environment.update(
                CI_COMMIT_SHA="a" * 40,
                CC_LIFECYCLE_REQUIRED="true",
                REAL_PYTHON=sys.executable,
                PATH=f"{stubs}{os.pathsep}{environment['PATH']}",
            )
            result = subprocess.run(
                [bash, "scripts/gitlab-lifecycle-artifact.sh"],
                cwd=root,
                env=environment,
                capture_output=True,
                text=True,
                check=False,
                timeout=30,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(events.read_text(encoding="utf-8").splitlines(), ["install", "preflight", "fixture"])

    @unittest.skipIf(os.name == "nt", "the clean disposable Linux guest is exercised in GitLab")
    def test_lifecycle_guest_pulls_images_before_runtime_from_empty_daemon(self) -> None:
        bash = shutil.which("bash")
        self.assertIsNotNone(bash)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stubs = root / "stubs"
            stubs.mkdir()
            calls = root / "docker-calls"
            docker = stubs / "docker"
            docker.write_text(
                f"#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> '{calls.as_posix()}'\n",
                encoding="utf-8",
            )
            docker.chmod(0o755)
            helper = Path(__file__).resolve().parents[1] / "scripts/prepare-lifecycle-test-images.sh"
            environment = dict(os.environ, PATH=f"{stubs}{os.pathsep}{os.environ['PATH']}")
            result = subprocess.run(
                [bash, str(helper), "linux/amd64", "node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5", "postgres:17-alpine"],
                cwd=root,
                env=environment,
                capture_output=True,
                text=True,
                check=False,
                timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(calls.read_text(encoding="utf-8").splitlines(), [
                "pull --platform linux/amd64 node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5",
                "pull --platform linux/amd64 postgres:17-alpine",
            ])
            rejected = subprocess.run(
                [bash, str(helper), "linux/amd64", "node:20-bookworm", "postgres:17-alpine"],
                cwd=root,
                env=environment,
                capture_output=True,
                text=True,
                check=False,
                timeout=10,
            )
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("must remain digest-pinned", rejected.stderr)
            self.assertEqual(len(calls.read_text(encoding="utf-8").splitlines()), 2)

    def test_rejects_missing_or_empty_platform_engine(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.prepare(root)
            (root / dependencies.REQUIRED_FILES[2]).unlink()
            with self.assertRaisesRegex(ValueError, "Prisma engine is missing"):
                dependencies.validate(root)

    def test_rejects_mismatched_prisma_package_versions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.prepare(root)
            manifest = root / "node_modules/@prisma/engines/package.json"
            manifest.write_text(json.dumps({"version": "5.23.0"}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "versions do not agree"):
                dependencies.validate(root)


if __name__ == "__main__":
    unittest.main()
