"""Checks for the homepage files and their local preview."""
import importlib.util
import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location("home_preview", Path(__file__).with_name("preview.py"))
preview = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preview)
PAGE = (preview.ROOT / "index.html").read_text(encoding="utf-8")


class HomepageTest(unittest.TestCase):
    def test_account_page_keeps_its_static_routes_and_auth_api_calls(self):
        page = (preview.ROOT / "account.html").read_text(encoding="utf-8")
        script = (preview.ROOT / "account.js").read_text(encoding="utf-8")
        styles = (preview.ROOT / "account.css").read_text(encoding="utf-8")
        for route in ("/account", "/account.js", "/account.css", "/dusk.css", "/favicon.svg"):
            with self.subTest(route=route):
                self.assertTrue(preview.resolve(route).is_file())
        for route in ("/account/api/me", "/account/api/links", "/auth/discord/login", "/auth/logout"):
            with self.subTest(route=route):
                self.assertIn(route, page + script)
        self.assertIn('name="playerTag"', page)
        self.assertIn('name="token"', page)
        self.assertIn('method: "POST"', script)
        self.assertIn("response.status === 401", script)
        self.assertIn(".account", styles)

    def test_every_local_file_the_homepage_loads_has_a_route(self):
        sheets = re.findall(r'<link rel="stylesheet" href="(/[^"]+)"', PAGE)
        needed = sheets + re.findall(r'src="(/[^"]+)"', PAGE) + re.findall(r'<link rel="icon"[^>]* href="(/[^"]+)"', PAGE)
        self.assertIn("/favicon.svg", needed)
        for sheet in sheets:
            needed += [f"/{path}" for path in re.findall(r"url\(([^)]+)\)", (preview.ROOT / sheet[1:]).read_text(encoding="utf-8"))]
        for route in ["/", "/changelog", "/terms", "/privacy", *needed]:
            with self.subTest(route=route):
                self.assertTrue(preview.resolve(route).is_file())
                self.assertIn(preview.resolve(route).suffix, preview.CONTENT_TYPES)
        self.assertNotIn("style=", PAGE)
        readme = (preview.ROOT / "README.md").read_text(encoding="utf-8")
        matcher = re.search(r"@dusk_legal path (.+)", readme).group(1).split()
        for route in needed:
            self.assertIn(route, matcher)

    def test_navigation_legal_and_weight_lab_links_stay(self):
        for link in ("/changelog", "/commands", "/terms", "/privacy", "https://api.duskhq.xyz/docs", "https://logs.duskhq.xyz/", "https://www.youtube.com/@TiloHQ", "https://weightlab.duskhq.xyz/"):
            self.assertIn(f'href="{link}"', PAGE)
        for unconfigured in ("commands-link", "invite-link", "follow-link"):
            self.assertRegex(PAGE, rf'id="{unconfigured}"[^>]* hidden')

    def test_phone_header_stays_short(self):
        """Owner decision 2026-12-29: Changelog and API Docs sit in the footer, so Sign in never wraps onto the headline."""
        for name in ("index.html", "changelog.html"):
            page = (preview.ROOT / name).read_text(encoding="utf-8")
            header = page[page.index('<header class="top">'):page.index("</header>")]
            footer = page[page.index("<footer"):]
            for link in ('href="/changelog"', 'href="https://api.duskhq.xyz/docs"'):
                self.assertNotIn(link, header)
                self.assertIn(link, footer)
            self.assertIn('id="account-link"', header)

    def test_signed_in_header_reuses_the_account_routes(self):
        script = (preview.ROOT / "site.js").read_text(encoding="utf-8")
        for route in ("/account/api/me", "/auth/logout", "https://cdn.discordapp.com/avatars/"):
            self.assertIn(route, script)
        self.assertNotIn("innerHTML", script)

    def test_homepage_does_not_advertise_sync_times(self):
        """Owner decision 2026-12-26: lead with readiness, claims and compliance, never sync-time announcements."""
        for phrase in ("sync time", "time zone", "hours before", "hours out", "calls the sync", "<time"):
            self.assertNotIn(phrase, PAGE.lower())
        for stage in ("Readiness", "Claims", "Matching", "Bases", "Compliance"):
            self.assertIn(f"<span>{stage}</span>", PAGE)

    def test_hero_scenery_never_covers_the_buttons(self):
        """The giant word grows with the window, so it must stay behind the pitch and ignore the mouse."""
        css = (preview.ROOT / "home.css").read_text(encoding="utf-8")
        self.assertRegex(css, r"\.horizon\{[^}]*pointer-events:none")
        self.assertRegex(css, r"\.pitch\{[^}]*position:relative;z-index:1")
        self.assertRegex(css, r"\.setting\{[^}]*font:900 min\(")

    def test_hero_offers_two_actions(self):
        """Weight Lab stays in the menu and its own section; Follow Updates sits with the latest update."""
        hero = PAGE[PAGE.index('<p class="actions">'):PAGE.index("</p>", PAGE.index('<p class="actions">'))]
        self.assertEqual(re.findall(r'id="([^"]+)"', hero), ["invite-link", "tour-link"])
        self.assertEqual(hero.count("<a "), 2)
        self.assertGreater(PAGE.index('id="follow-link"'), PAGE.index('id="latest-title"'))
        self.assertIn('class="lab-link" href="https://weightlab.duskhq.xyz/"', PAGE)

    def test_changelog_shares_the_homepage_look(self):
        log = (preview.ROOT / "changelog.html").read_text(encoding="utf-8")
        for shared in ('href="/dusk.css"', 'href="/home.css"', 'href="/favicon.svg"', 'class="top"', 'id="changelog"', 'src="/site.js"', 'href="/terms"', 'href="/privacy"', 'content="noindex,nofollow"'):
            self.assertIn(shared, log)
        self.assertNotIn("<style", log)
        self.assertNotIn("style=", log)

    def test_art_package_is_opt_in_and_exact(self):
        name = "/assets/weight-lab/" + "a" * 64 + ".webp"
        self.assertIsNone(preview.resolve("/assets/weight-lab/manifest.json"))
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(os.environ, {"DUSK_HOME_ART_DIR": directory}):
            path = Path(directory) / name.lstrip("/")
            path.parent.mkdir(parents=True)
            path.write_bytes(b"synthetic")
            self.assertEqual(preview.resolve(name), path)
            for other in ("/assets/weight-lab/" + "b" * 64 + ".webp", "/assets/weight-lab/../SHA256SUMS", "/assets/weight-lab/x.webp"):
                self.assertIsNone(preview.resolve(other))


if __name__ == "__main__":
    unittest.main()
