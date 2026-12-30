"""Pure parts of ops/owner-console/setup.py. All values are synthetic."""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import immutable_runtime_lifecycle as lifecycle  # noqa: E402

spec = importlib.util.spec_from_file_location("owner_console_setup", ROOT / "ops/owner-console/setup.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)

OWNER = "100000000000000001"
BOT_PASSWORD = "synthetic-bot-db-password"
OAUTH_SECRET = "synthetic-oauth-secret"
WEB_SECRET = "synthetic-web-session-secret-000000000"
TOKEN = "synthetic-discord-token"
BOT_ENV = {
    "DATABASE_URL": f"postgresql://botuser:{BOT_PASSWORD}@postgres:5432/dusk?schema=public",
    "DISCORD_OAUTH_CLIENT_ID": "200000000000000002",
    "DISCORD_OAUTH_CLIENT_SECRET": OAUTH_SECRET,
    "DUSK_WEB_SESSION_SECRET": WEB_SECRET,
    "DISCORD_TOKEN": TOKEN,
}
BLOCK = (ROOT / "ops/owner-console/admin-site.caddy").read_text()
LIVE = "{\n\tadmin off\n}\n\napi.duskhq.xyz {\n\trespond ok\n}\n"


class Environment(unittest.TestCase):
    def test_container_environment_keeps_values_with_equals_signs(self):
        self.assertEqual(setup.parse_env(["A=1", "B=x=y", "C=", "junk"]), {"A": "1", "B": "x=y", "C": ""})

    def test_database_url_gives_user_host_port_and_name_but_no_password(self):
        parts = setup.parse_database_url(BOT_ENV["DATABASE_URL"])
        self.assertEqual(parts, ("botuser", "postgres", 5432, "dusk"))

    def test_unusable_database_urls_are_refused_without_being_echoed(self):
        for url in ("", "mysql://u:" + BOT_PASSWORD + "@h/d", f"postgresql://u:{BOT_PASSWORD}@h",
                    f"postgresql://u:{BOT_PASSWORD}@h:x/d", f"postgresql://u:{BOT_PASSWORD}@h/d?schema=other"):
            with self.assertRaises(setup.Stop) as caught:
                setup.parse_database_url(url)
            self.assertNotIn(BOT_PASSWORD, str(caught.exception))

    def test_owner_comes_from_the_flag_or_the_bot_and_they_must_agree(self):
        self.assertEqual(setup.resolve_owner({}, OWNER, None), OWNER)
        self.assertEqual(setup.resolve_owner({"DUSK_PLATFORM_OWNER_ID": OWNER}, None, None), OWNER)
        self.assertEqual(setup.resolve_owner({}, None, OWNER), OWNER)
        for bot, flag, stored in (({"DUSK_PLATFORM_OWNER_ID": OWNER}, "100000000000000009", None),
                                  ({}, "100000000000000009", OWNER), ({}, None, None), ({}, "abc", None)):
            with self.assertRaises(setup.Stop) as caught:
                setup.resolve_owner(bot, flag, stored)
            self.assertNotIn(OWNER, str(caught.exception))
            self.assertNotIn("100000000000000009", str(caught.exception))

    def test_new_settings_hold_only_what_the_console_needs(self):
        text = setup.new_settings(BOT_ENV, OWNER, BOT_ENV["DISCORD_OAUTH_CLIENT_ID"], OAUTH_SECRET)
        values = setup.parse_env(text.splitlines())
        self.assertEqual(sorted(values), sorted(setup.SETTING_NAMES))
        self.assertEqual(values["DUSK_OWNER_CONSOLE_ORIGIN"], "https://admin.duskhq.xyz")
        self.assertEqual(values["DUSK_OWNER_CONSOLE_HOST"], "0.0.0.0")
        self.assertGreaterEqual(len(values["DUSK_OWNER_CONSOLE_SESSION_SECRET"]), 32)
        url = values["DUSK_OWNER_CONSOLE_DATABASE_URL"]
        self.assertTrue(url.startswith("postgresql://dusk_owner_console:"))
        self.assertTrue(url.endswith("@postgres:5432/dusk"))
        for leaked in (BOT_PASSWORD, TOKEN, WEB_SECRET):
            self.assertNotIn(leaked, text)
        again = setup.new_settings(BOT_ENV, OWNER, "200000000000000002", OAUTH_SECRET)
        self.assertNotEqual(text, again)

    def test_before_first_save_lists_only_server_ids_and_switches(self):
        env = dict(BOT_ENV, DISCORD_TEST_COMMAND_GUILD_IDS="300000000000000003, 300000000000000004,junk",
                   BASE_CONTEST_TEST_GUILD_ID="300000000000000005", DUSK_PERSONAL_TODO_ENABLED="true")
        text = "\n".join(setup.before_first_save(env))
        for wanted in ("300000000000000003", "300000000000000004", "300000000000000005",
                       "DUSK_PERSONAL_TODO_ENABLED is on", "DUSK_PERSONAL_POTION_CALC_ENABLED is off"):
            self.assertIn(wanted, text)
        for unwanted in ("junk", TOKEN, OAUTH_SECRET, BOT_PASSWORD, "postgres"):
            self.assertNotIn(unwanted, text)


class CaddyBlock(unittest.TestCase):
    def test_add_replace_and_remove_leave_every_other_byte(self):
        added = setup.with_block(LIVE, BLOCK)
        self.assertTrue(added.startswith(LIVE))
        self.assertEqual(setup.our_block(added), BLOCK)
        later = added + "\nother.duskhq.xyz {\n\trespond later\n}\n"
        changed = BLOCK.replace("32KB", "48KB")
        replaced = setup.with_block(later, changed)
        self.assertEqual(replaced, later.replace(BLOCK, changed))
        self.assertEqual(setup.with_block(added, None), LIVE)
        self.assertEqual(setup.with_block(later, None), LIVE + "\nother.duskhq.xyz {\n\trespond later\n}\n")
        self.assertEqual(setup.with_block(LIVE, None), LIVE)

    def test_a_name_someone_else_configured_is_refused(self):
        for text in (LIVE + "admin.duskhq.xyz {\n}\n", LIVE + "http://admin.duskhq.xyz, x.example {\n}\n",
                     setup.with_block(LIVE, BLOCK) + "admin.duskhq.xyz:443 {\n}\n"):
            with self.assertRaises(setup.Stop):
                setup.our_block(text)
        self.assertIsNone(setup.our_block(LIVE + "# admin.duskhq.xyz comes later\n"))

    def test_rollback_picks_the_web_server_that_holds_the_block(self):
        with tempfile.TemporaryDirectory() as tmp:
            def caddy(name, text):
                (Path(tmp) / name).write_text(text)
                return {"Id": name, "Mounts": [{"Destination": "/etc/caddy/Caddyfile", "Source": f"{tmp}/{name}"}]}

            ours, other = caddy("ours", setup.with_block(LIVE, BLOCK)), caddy("other", LIVE)
            self.assertEqual(setup.caddy_with_block([other, {"Mounts": []}, ours]), ours)
            self.assertIsNone(setup.caddy_with_block([other]))
            for containers in ([], [{"Mounts": []}], [ours, ours]):
                with self.assertRaises(setup.Stop):
                    setup.caddy_with_block(containers)

    def test_broken_markers_are_refused(self):
        added = setup.with_block(LIVE, BLOCK)
        for text in (added.replace(setup.END_MARK, ""), added.replace(setup.BEGIN_MARK, ""), added + BLOCK):
            with self.assertRaises(setup.Stop):
                setup.our_block(text)

    def test_the_block_reaches_only_the_console(self):
        self.assertIn("admin.duskhq.xyz {", BLOCK)
        self.assertIn("reverse_proxy dusk-owner-console:8084", BLOCK)
        self.assertIn("output discard", BLOCK)
        for header in ("X-Forwarded-For", "X-Forwarded-Proto", "X-Forwarded-Host", "Forwarded"):
            self.assertIn(f"header_up -{header}\n", BLOCK)
        self.assertNotIn("header_up Host", BLOCK)


class Password(unittest.TestCase):
    def test_scram_verifier_matches_the_rfc_7677_example(self):
        # RFC 7677 section 3: password "pencil", this salt, 4096 iterations.
        import base64
        salt = base64.b64decode("W22ZaJ0SNY7soEsUEjb6gQ==")
        self.assertEqual(
            setup.scram_verifier("pencil", salt),
            "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$"
            "WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=")

    def test_the_password_statement_carries_no_plaintext(self):
        sql = setup.password_sql("synthetic-new-password")
        self.assertIn("SCRAM-SHA-256$4096:", sql)
        self.assertNotIn("synthetic-new-password", sql)


class Refusals(unittest.TestCase):
    def test_dns_must_point_only_where_the_api_does(self):
        setup.check_dns(["192.0.2.10"], ["192.0.2.10"], [])
        for api, admin, six in ((["192.0.2.10"], [], []), (["192.0.2.10"], ["192.0.2.11"], []),
                                (["192.0.2.10"], ["192.0.2.10", "192.0.2.11"], []),
                                (["192.0.2.10"], ["192.0.2.10"], ["2001:db8::1"]), ([], ["192.0.2.10"], [])):
            with self.assertRaises(setup.Stop) as caught:
                setup.check_dns(api, admin, six)
        with self.assertRaises(setup.Stop) as caught:
            setup.check_dns(["192.0.2.10"], [], [])
        self.assertIn("type A, name admin, value 192.0.2.10", str(caught.exception))

    def test_a_runtime_with_an_env_file_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("dist/OwnerConsole.js", "dist/owner-console/index.html", "node_modules/a/.env.example"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text("x")
            setup.inspect_runtime(root)
            for name in (".env", ".env.production", "prisma/.env", "node_modules/a/.env"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text("x")
                with self.assertRaises(setup.Stop):
                    setup.inspect_runtime(root)
                (root / name).unlink()

    def test_a_runtime_without_the_console_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(setup.Stop):
            setup.inspect_runtime(Path(tmp))

    def test_the_runtime_id_follows_content_and_links_but_not_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "a"
            (root / "dist/owner-console").mkdir(parents=True)
            (root / "dist/OwnerConsole.js").write_text("one")
            (root / "dist/owner-console/index.html").write_text("page")
            (root / "link").symlink_to("dist")
            first = setup.inspect_runtime(root)[0]
            shutil.copytree(root, Path(tmp) / "b", symlinks=True)
            os.chmod(Path(tmp) / "b/dist/OwnerConsole.js", 0o600)
            self.assertEqual(setup.inspect_runtime(Path(tmp) / "b")[0], first)
            (Path(tmp) / "b/dist/OwnerConsole.js").write_text("two")
            self.assertNotEqual(setup.inspect_runtime(Path(tmp) / "b")[0], first)

    def test_package_files_must_match_their_checksums(self):
        with tempfile.TemporaryDirectory() as tmp:
            package = Path(tmp) / "p.tar.gz"
            subprocess.run(["bash", str(ROOT / "ops/owner-console/build-package.sh"), str(package)],
                           check=True, capture_output=True)
            out = Path(tmp) / "out"
            out.mkdir()
            subprocess.run(["tar", "-xzf", str(package), "-C", str(out)], check=True)
            self.assertEqual(sorted(p.name for p in out.iterdir()),
                             ["SHA256SUMS", "admin-site.caddy", "database-role.sql", "setup.py"])
            setup.verify_package(out)
            (out / "database-role.sql").write_text("DROP TABLE x;")
            with self.assertRaises(setup.Stop):
                setup.verify_package(out)
            (out / "SHA256SUMS").unlink()
            with self.assertRaises(setup.Stop):
                setup.verify_package(out)


class SecretsStayOut(unittest.TestCase):
    def test_a_failing_command_never_repeats_a_secret(self):
        setup.hide("synthetic-hidden-value")
        with self.assertRaises(setup.Stop) as caught:
            setup.run(sys.executable, "-c", "import sys; sys.stderr.write('bad synthetic-hidden-value'); sys.exit(1)")
        self.assertNotIn("synthetic-hidden-value", str(caught.exception))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            setup.say("seen synthetic-hidden-value here")
        self.assertNotIn("synthetic-hidden-value", out.getvalue())


class DeployChecksIgnoreTheConsole(unittest.TestCase):
    """The console must not look like a second bot runtime to either deploy check."""

    ARGS = setup.run_arguments("sha256:" + "a" * 64, "clashcookies-prod_default",
                               Path("/opt/dusk-owner-console/releases/abc"), Path("/etc/clashcookies/owner-console.env"))

    def inspected(self):
        args = self.ARGS
        labels = dict(args[i + 1].split("=", 1) for i, a in enumerate(args) if a == "--label")
        image = next(i for i, a in enumerate(args) if a.startswith("sha256:"))
        return {"Name": "/" + args[args.index("--name") + 1], "Image": args[image],
                "Config": {"Image": args[image], "Labels": labels, "Entrypoint": None, "Cmd": args[image + 1:]},
                "HostConfig": {"PortBindings": {}}, "NetworkSettings": {"Ports": {}}, "State": {"Running": True}}

    def test_hardening_and_no_published_port(self):
        joined = " ".join(self.ARGS)
        for wanted in ("--restart unless-stopped", "--init", "--read-only", "--cap-drop ALL",
                       "--security-opt no-new-privileges", "--user 65534:65534", "--memory 256m",
                       "--memory-swap 256m", "--cpus 0.5", "--pids-limit 128", "--network clashcookies-prod_default",
                       "max-size=10m", "--tmpfs /tmp:", "/opt/dusk-owner-console/releases/abc:/app:ro"):
            self.assertIn(wanted, joined)
        self.assertNotIn("--publish", self.ARGS)
        self.assertNotIn("-p", self.ARGS)
        self.assertEqual(self.ARGS[-2:], ["node", "/app/dist/OwnerConsole.js"])

    def test_the_real_lifecycle_check_finds_no_application_signal(self):
        engine = lifecycle.ImmutableRuntimeLifecycle.__new__(lifecycle.ImmutableRuntimeLifecycle)
        engine.transaction = None
        engine.config = type("Config", (), {"container_name": "clashcookies-app", "host_port": 8085})()
        self.assertEqual(engine._application_signals(self.inspected()), ())
        bot = {"Name": "/clashcookies-app", "Config": {"Cmd": ["node", "dist/ClashCookies.js"], "Labels": {}}}
        self.assertNotEqual(engine._application_signals(bot), ())

    def test_the_real_deploy_script_does_not_list_it(self):
        script = (ROOT / "ops/deploy/deploy-prod.sh").read_text()
        start = script.index("list_active_runtime_names() {")
        function = script[start:script.index("\n}\n", start) + 3]
        inspected = self.inspected()
        command = " ".join(inspected["Config"]["Cmd"])
        record = f'{inspected["Name"][1:]}|8084/tcp||{inspected["Image"]}|"{command}"'
        bot = 'clashcookies-app|127.0.0.1:8085->8080/tcp|immutable|node:20-bookworm|"node dist/Clas…"'
        listed = subprocess.run(
            ["bash", "-c", "NORMAL_PORT=8085\n" + function +
             'docker_bounded() { printf "%s\\n" "$RECORD" "$BOT"; }\nlist_active_runtime_names'],
            env=dict(os.environ, RECORD=record, BOT=bot), check=True, capture_output=True, text=True).stdout
        self.assertEqual(listed.split(), ["clashcookies-app"])


if __name__ == "__main__":
    unittest.main()
