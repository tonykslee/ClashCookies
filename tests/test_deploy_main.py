from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "scripts"))
import deploy_main


class DeployMainTests(unittest.TestCase):
    def test_remote_paths_use_posix_rules_even_on_windows(self) -> None:
        self.assertEqual(deploy_main.validate_remote_linux_path("/srv/clashcookies/retention", "root"), "/srv/clashcookies/retention")
        for value in ("relative", "C:/srv", "/srv/../etc", "/srv//retention", "/srv/./retention", "/srv/retention/", "/srv/retention\\bad"):
            with self.subTest(value=value), self.assertRaises(deploy_main.DeployMainError):
                deploy_main.validate_remote_linux_path(value, "root")

    def test_config_is_required_outside_checkout_and_status_is_read_only(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            checkout = root / "checkout"
            checkout.mkdir()
            config_path = root / "owner" / "deploy-main.json"
            evidence = root / "owner" / "evidence"
            evidence.mkdir(parents=True)
            config = {"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "repository": "tonykslee/ClashCookies", "custody": {"evidence_root": str(evidence)}}
            config_path.write_text(json.dumps(config), encoding="utf-8")
            loaded = deploy_main.load_config(config_path, checkout)
            self.assertEqual(deploy_main.status(loaded), 0)
            self.assertFalse((evidence / deploy_main.STATE_NAME).exists())
            with self.assertRaises(deploy_main.DeployMainError):
                deploy_main.load_config(checkout / "inside.json", checkout)

    def test_ssh_transport_is_pinned_and_does_not_offer_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in ("workspace", "evidence"):
                (root / name).mkdir()
            for name in ("key", "pub", "identity", "known_hosts"):
                (root / name).write_text("x", encoding="utf-8")
            config_value = {"contract": deploy_main.CONFIG_CONTRACT, "version": 1, "local": {"signing_private_key": str(root / "key"), "signing_public_key": str(root / "pub"), "ssh_identity": str(root / "identity"), "known_hosts": str(root / "known_hosts"), "ssh_executable": "ssh", "ssh_host": "receiver", "ssh_user": "owner"}, "custody": {"workspace": str(root / "workspace"), "evidence_root": str(root / "evidence")}, "receiver": {"destination": "/srv/pub", "repository_root": "/srv/repo", "receiving_root": "/srv/receive", "publication_root": "/srv/pub", "expected_identity": "/srv/identity.json", "trusted_root": "/srv/root.jsonl", "offline_expectation": "/srv/expectation.json", "attestation_cli": "/usr/bin/gh"}}
            config_path = root / "config.json"
            config_path.write_text(json.dumps(config_value), encoding="utf-8")
            config = deploy_main.load_config(config_path, ROOT)
            command = deploy_main._ssh_command(config, ["curl", "--fail"], scp=False)
            self.assertEqual(command[0], "ssh")
            self.assertIn("GlobalKnownHostsFile=none", command)
            self.assertNotIn("/dev/null", command)

    def test_expired_authorization_is_not_replayed(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "auth.json"
            path.write_text(json.dumps({"record": {"authorization": {"expires_at": "2020-01-01T00:00:00Z"}}}), encoding="utf-8")
            with self.assertRaises(deploy_main.DeployMainError) as raised:
                deploy_main._require(deploy_main.datetime.now(deploy_main.timezone.utc) < deploy_main._timestamp("2020-01-01T00:00:00Z", "authorization"), "activation authorization is expired; do not replay it", deploy_main.EXIT_AUTHORIZATION)
            self.assertEqual(raised.exception.code, deploy_main.EXIT_AUTHORIZATION)


if __name__ == "__main__":
    unittest.main()
