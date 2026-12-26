import importlib.util
import json
import posixpath
import re
import threading
import tempfile
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path

module_path = Path(__file__).with_name("preview.py")
spec = importlib.util.spec_from_file_location("weights_preview", module_path)
preview = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preview)


class PreviewContractTest(unittest.TestCase):
    def test_static_module_import_closure_is_explicitly_packaged_and_served(self):
        """Every app-relative import exists in the package and all public allowlists."""
        imports = re.compile(r"(?:import|export)\s+(?:[^'\"]*?\s+from\s*)?['\"](\.{1,2}/[^'\"]+)['\"]")
        pending = [Path("app.mjs")]
        modules = set()
        while pending:
            module = pending.pop()
            relative = module.as_posix()
            if relative in modules:
                continue
            modules.add(relative)
            source = preview.ROOT / module
            self.assertTrue(source.is_file(), f"missing imported module: {relative}")
            for imported in imports.findall(source.read_text(encoding="utf-8")):
                dependency = posixpath.normpath(posixpath.join(module.parent.as_posix(), imported))
                self.assertFalse(".." in Path(dependency).parts, f"import escapes package: {dependency}")
                pending.append(Path(dependency))

        preview_routes = {route for route, filename in preview.FILES.items() if route != "/" and filename.endswith(".mjs")}
        caddy_script = (preview.ROOT / "check-caddy.sh").read_text(encoding="utf-8")
        for fragment in ("weights-route.caddy.fragment", "weight-research.caddy.fragment", "weight-site.caddy.fragment"):
            text = (preview.ROOT / fragment).read_text(encoding="utf-8")
            match = re.search(r"@[A-Za-z0-9_]+_static\s+path\s+([^\r\n]+)", text)
            self.assertIsNotNone(match, f"missing static allowlist in {fragment}")
            routes = set(match.group(1).split())
            for module in modules:
                route = f"/{module}"
                with self.subTest(fragment=fragment, module=module):
                    self.assertIn(route, preview.FILES)
                    self.assertEqual(preview.FILES[route], module)
                    self.assertIn(route, preview_routes)
                    self.assertIn(route, routes)
                    self.assertIn(f'"$weights_dir/{module}"', caddy_script)
                    target = f'"$weights_temp_dir/releases/test/{module}"' if "/" in module else '"$weights_temp_dir/releases/test/"'
                    self.assertIn(target, caddy_script)
                    status, body, _ = self.request("GET", route)
                    self.assertEqual(status, 200)
                    self.assertEqual(body, (preview.ROOT / module).read_bytes())

    def test_website_only_caddy_route_is_exact_and_does_not_replace_api_or_start_intake(self):
        """Keep canonical/redirect routing, the content hash boundary, and API service separate."""
        route = (preview.ROOT / "weight-site.caddy.fragment").read_text(encoding="utf-8")
        overlay = (preview.ROOT.parent / "ingress" / "docker-compose.weight-lab-site.yml").read_text(encoding="utf-8")
        self.assertIn("weightlab.duskhq.xyz {", route)
        self.assertIn("weights.duskhq.xyz {", route)
        self.assertIn("@weights_root path /", route)
        self.assertIn("redir https://weightlab.duskhq.xyz/ 302", route)
        self.assertNotIn("{uri}", route)
        self.assertIn("/assets/weight-lab/manifest.json", route)
        self.assertRegex(route, r"path_regexp \^/assets/weight-lab/\[a-f0-9\]\{64\}\\\.\(avif\|png\|webp\)\$")
        self.assertNotIn("/local-assets/manifest.json", route)
        self.assertNotIn("/local-assets/file/", route)
        self.assertNotIn("/assets/weight-lab/*", route)
        self.assertIn("../weights/weight-site.caddy.fragment", overlay)
        self.assertIn("/srv/dusk-weights/current:ro", overlay)
        self.assertNotIn("weight-research-intake", overlay)
        self.assertEqual(re.findall(r"(?m)^  ([A-Za-z0-9_-]+):$", overlay), ["caddy"])
        base_caddy = (preview.ROOT.parent / "ingress" / "Caddyfile").read_text(encoding="utf-8")
        self.assertIn("import /etc/caddy/weight-research.caddy.fragment", base_caddy)
        self.assertIn("{$DUSK_API_SITE} {", base_caddy)

    @classmethod
    def setUpClass(cls):
        """Start an isolated loopback server on an ephemeral port."""
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), preview.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        """Stop and release the temporary test server."""
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def request(self, method, path):
        """Issue one request and return its status, body, and headers."""
        connection = HTTPConnection("127.0.0.1", self.port)
        connection.request(method, path)
        response = connection.getresponse()
        payload = response.read()
        headers = dict(response.getheaders())
        connection.close()
        return response.status, payload, headers

    def test_get_serves_static_page_with_restrictive_headers(self):
        """Allowlisted GET returns the page and its restrictive policy headers."""
        status, body, headers = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"Weight Lab", body)
        self.assertIn("font-src 'self'", headers["Content-Security-Policy"])
        self.assertIn("connect-src 'self'", headers["Content-Security-Policy"])
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")

    def test_head_and_get_allowlist(self):
        """HEAD omits the body and unknown paths never fall through."""
        status, body, headers = self.request("HEAD", "/app.mjs")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertGreater(int(headers["Content-Length"]), 0)
        status, body, headers = self.request("GET", "/measurement.mjs")
        self.assertEqual(status, 200)
        self.assertIn(b"verifiedTownHallMaximums", body)
        self.assertIn("text/javascript", headers["Content-Type"])
        status, body, headers = self.request("GET", "/import.mjs")
        self.assertEqual(status, 200)
        self.assertIn(b"parseVillageExport", body)
        status, body, headers = self.request("GET", "/local-assets/private-art.mjs")
        self.assertEqual(status, 200)
        self.assertIn(b"loadPrivatePreviewManifest", body)
        self.assertEqual(self.request("GET", "/local-assets/manifest.json")[0], 404)
        self.assertEqual(self.request("GET", "/local-assets/file/" + "a" * 64)[0], 404)
        status, body, headers = self.request("GET", "/import-core.mjs")
        self.assertEqual(status, 200)
        self.assertIn(b"parseVillageExport", body)
        status, body, headers = self.request("GET", "/recommend.mjs")
        self.assertEqual(status, 200)
        self.assertIn(b"recommendUpgrades", body)
        status, body, headers = self.request("GET", "/inventory-weight-data.mjs")
        self.assertEqual(status, 200)
        self.assertIn(b"Barbarian", body)
        self.assertEqual(self.request("GET", "/api")[0], 404)
        self.assertEqual(self.request("GET", "/missing.js")[0], 404)

    def test_page_styles_and_fonts_are_packaged_on_every_allowlist(self):
        """Each stylesheet and font the page loads is served locally and allowed by every route."""
        page = (preview.ROOT / "index.html").read_text(encoding="utf-8")
        needed = re.findall(r'<link rel="stylesheet" href="(/[^"]+)"', page)
        self.assertEqual(needed, ["/dusk.css", "/lab.css"])
        for sheet in list(needed):
            needed += [f"/{path}" for path in re.findall(r"url\(([^)]+)\)", (preview.ROOT / sheet[1:]).read_text(encoding="utf-8"))]
        self.assertIn("/fonts/anybody.woff2", needed)
        self.assertIn('href="/favicon.svg"', page)
        needed.append("/favicon.svg")
        self.assertNotIn("style=", page, "the policy blocks inline style attributes")
        for route in needed:
            status, body, headers = self.request("GET", route)
            self.assertEqual((status, body), (200, (preview.ROOT / route[1:]).read_bytes()), route)
            self.assertEqual(headers["Content-Type"], "font/woff2" if route.endswith(".woff2") else "image/svg+xml" if route.endswith(".svg") else "text/css; charset=utf-8")
            for fragment in ("weights-route.caddy.fragment", "weight-research.caddy.fragment", "weight-site.caddy.fragment"):
                text = (preview.ROOT / fragment).read_text(encoding="utf-8")
                self.assertIn(f"{route} ", text, f"{fragment} does not allow {route}")
                self.assertIn("font-src 'self'", text)

    def test_shared_design_files_match_the_homepage(self):
        """Both sites ship separately, so their copies of the shared look must stay identical."""
        homepage = preview.ROOT.parent / "legal-pages"
        for name in ("dusk.css", "favicon.svg", "fonts/anybody.woff2", "fonts/instrument.woff2"):
            self.assertEqual((preview.ROOT / name).read_bytes(), (homepage / name).read_bytes(), name)

    def test_official_fankit_assets_are_exact_webp_files_on_static_allowlist(self):
        """Serve only manifest-listed local WebP assets with the correct MIME type."""
        manifest_path = preview.ROOT / "assets/fankit/manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(len(manifest["assets"]), 13)
        status, body, headers = self.request("GET", "/assets/fankit/manifest.json")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/json; charset=utf-8")
        for asset in manifest["assets"]:
            with self.subTest(asset=asset["filename"]):
                path = f"/assets/fankit/{asset['filename']}"
                status, body, headers = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertEqual(headers["Content-Type"], "image/webp")
                self.assertEqual(body[:4], b"RIFF")
                self.assertEqual(body[8:12], b"WEBP")
                self.assertEqual(len(body), int(headers["Content-Length"]))
        self.assertEqual(self.request("GET", "/assets/fankit/xBow-12.webp")[0], 404, "unmapped neighboring level is not served as a substitute")

    def test_mutating_or_unsupported_methods_are_rejected(self):
        """Reject methods outside the static GET/HEAD contract."""
        for method in ("POST", "PUT", "DELETE", "OPTIONS"):
            with self.subTest(method=method):
                self.assertEqual(self.request(method, "/")[0], 405)

    def test_static_preview_has_no_contribution_route(self):
        """Keep the static local preview incapable of returning a fake receipt."""
        connection = HTTPConnection("127.0.0.1", self.port, timeout=2)
        connection.request("POST", "/api/research/v1/contributions", body="{}", headers={
            "Origin": f"http://127.0.0.1:{self.port}",
            "Content-Type": "application/json",
        })
        response = connection.getresponse()
        response.read()
        connection.close()
        self.assertEqual(response.status, 405)

    def test_private_asset_preview_exposes_only_exact_opaque_local_routes(self):
        """The opt-in preview hides source URLs and disk paths and rejects guessed assets."""
        import hashlib

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            asset = root / "Cannon" / "level-1.avif"
            asset.parent.mkdir()
            image = bytes([0, 0, 0, 16, 102, 116, 121, 112, 97, 118, 105, 115]) + b"fixture"
            asset.write_bytes(image)
            digest = hashlib.sha256(image).hexdigest()
            manifest_path = root / "private-manifest.json"
            manifest_path.write_text(json.dumps({
                "schema": "weight-lab-private-assets/v1",
                "assetRoot": str(root),
                "records": [{
                    "key": "cannon",
                    "level": 1,
                    "animation": {
                        "relativePath": "Cannon/level-1.avif",
                        "sourceUrl": "https://assets.invalid/private/source",
                        "sha256": digest,
                        "bytes": len(image),
                        "mediaType": "image/avif",
                    },
                    "still": None,
                }],
            }), encoding="utf-8")
            private_server = ThreadingHTTPServer(("127.0.0.1", 0), preview.create_handler(manifest_path))
            thread = threading.Thread(target=private_server.serve_forever, daemon=True)
            thread.start()
            try:
                status, body, headers = self.request_to(private_server.server_address[1], "GET", "/local-assets/manifest.json")
                payload = json.loads(body)
                self.assertEqual(status, 200)
                self.assertEqual(payload["schema"], "weight-lab-private-preview/v1")
                self.assertEqual(payload["assets"][0]["key"], "cannon")
                self.assertEqual(payload["assets"][0]["level"], 1)
                self.assertEqual(payload["assets"][0]["animation"]["url"], "/local-assets/file/" + digest)
                self.assertNotIn(str(root), body.decode())
                self.assertNotIn("sourceUrl", body.decode())
                self.assertNotIn("assets.invalid", body.decode())
                status, body, headers = self.request_to(private_server.server_address[1], "GET", "/local-assets/file/" + digest)
                self.assertEqual((status, body, headers["Content-Type"]), (200, image, "image/avif"))
                self.assertEqual(self.request_to(private_server.server_address[1], "GET", "/local-assets/file/" + "0" * 64)[0], 404)
                self.assertEqual(self.request_to(private_server.server_address[1], "GET", "/local-assets/file/%2e%2e%2fprivate-manifest.json")[0], 404)
            finally:
                private_server.shutdown()
                private_server.server_close()
                thread.join()

    def test_public_asset_package_preview_serves_only_sanitized_hash_named_routes(self):
        """Serve an external synthetic package by its exact map and preserve byte hashes."""
        import hashlib

        with tempfile.TemporaryDirectory() as directory:
            package = Path(directory) / "release"
            asset_directory = package / "assets" / "weight-lab"
            asset_directory.mkdir(parents=True)
            image = b"synthetic-original-webp"
            digest = hashlib.sha256(image).hexdigest()
            asset_url = f"/assets/weight-lab/{digest}.webp"
            representative = b"synthetic-representative-avif"
            representative_digest = hashlib.sha256(representative).hexdigest()
            representative_url = f"/assets/weight-lab/{representative_digest}.avif"
            (asset_directory / f"{digest}.webp").write_bytes(image)
            (asset_directory / f"{representative_digest}.avif").write_bytes(representative)
            (asset_directory / ("b" * 64 + ".webp")).write_bytes(b"not referenced")
            public_manifest = {
                "schema": "weight-lab-public-assets/v1",
                "assets": [{"key": "cannon", "level": 1, "animation": {
                    "url": asset_url, "mediaType": "image/webp", "sha256": digest,
                    "bytes": len(image), "animated": True,
                }, "still": None}],
                "representatives": [{"id": 1000106, "category": "building", "level": 1, "animation": {
                    "url": representative_url, "mediaType": "image/avif", "sha256": representative_digest,
                    "bytes": len(representative), "animated": True,
                }, "still": None}],
            }
            (asset_directory / "manifest.json").write_text(json.dumps(public_manifest), encoding="utf-8")
            handler = preview.create_handler(public_package_path=package)
            public_server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(target=public_server.serve_forever, daemon=True)
            thread.start()
            try:
                status, body, headers = self.request_to(public_server.server_address[1], "GET", "/assets/weight-lab/manifest.json")
                self.assertEqual(status, 200)
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertNotIn("sourceUrl", body.decode())
                self.assertNotIn(str(directory), body.decode())
                status, body, headers = self.request_to(public_server.server_address[1], "GET", asset_url)
                self.assertEqual((status, body, headers["Content-Type"]), (200, image, "image/webp"))
                self.assertEqual(headers["Cache-Control"], "public, max-age=31536000, immutable")
                status, body, headers = self.request_to(public_server.server_address[1], "GET", representative_url)
                self.assertEqual((status, body, headers["Content-Type"]), (200, representative, "image/avif"))
                self.assertEqual(self.request_to(public_server.server_address[1], "GET", "/assets/weight-lab/" + "b" * 64 + ".webp")[0], 404)
                self.assertEqual(self.request_to(public_server.server_address[1], "GET", "/assets/weight-lab/not-a-hash.webp")[0], 404)
                self.assertEqual(self.request_to(public_server.server_address[1], "GET", "/assets/weight-lab/" + digest + ".gif")[0], 404)
                self.assertEqual(self.request_to(public_server.server_address[1], "GET", "/assets/weight-lab/../manifest.json")[0], 404)
                self.assertEqual(self.request_to(public_server.server_address[1], "GET", "/local-assets/manifest.json")[0], 404)
                self.assertEqual(self.request_to(public_server.server_address[1], "GET", "/local-assets/file/" + digest)[0], 404)
            finally:
                public_server.shutdown()
                public_server.server_close()
                thread.join()

    def request_to(self, port, method, path):
        connection = HTTPConnection("127.0.0.1", port)
        connection.request(method, path)
        response = connection.getresponse()
        payload = response.read()
        headers = dict(response.getheaders())
        connection.close()
        return response.status, payload, headers


if __name__ == "__main__":
    unittest.main()
