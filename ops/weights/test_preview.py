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
        for fragment in ("weights-route.caddy.fragment", "weight-research.caddy.fragment"):
            text = (preview.ROOT / fragment).read_text(encoding="utf-8")
            match = re.search(r"@weights_static\s+path\s+([^\r\n]+)", text)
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
        self.assertIn(b"Defense Weight", body)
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
