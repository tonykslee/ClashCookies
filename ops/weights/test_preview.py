import importlib.util
import json
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path

module_path = Path(__file__).with_name("preview.py")
spec = importlib.util.spec_from_file_location("weights_preview", module_path)
preview = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preview)


class PreviewContractTest(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
