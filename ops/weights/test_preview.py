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
        self.assertIn(b"Defense Weight Lab", body)
        self.assertIn("connect-src 'self'", headers["Content-Security-Policy"])
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")

    def test_head_and_get_allowlist(self):
        """HEAD omits the body and unknown paths never fall through."""
        status, body, headers = self.request("HEAD", "/app.mjs")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertGreater(int(headers["Content-Length"]), 0)
        status, body, headers = self.request("GET", "/import.mjs")
        self.assertEqual(status, 200)
        self.assertIn(b"parseVillageExport", body)
        self.assertEqual(self.request("GET", "/api")[0], 404)
        self.assertEqual(self.request("GET", "/missing.js")[0], 404)

    def test_mutating_or_unsupported_methods_are_rejected(self):
        """Reject methods outside the static GET/HEAD contract."""
        for method in ("POST", "PUT", "DELETE", "OPTIONS"):
            with self.subTest(method=method):
                self.assertEqual(self.request(method, "/")[0], 405)

    def test_research_endpoint_is_only_a_synthetic_preview_route(self):
        """Return no stored data and require local preview origin plus consent."""
        connection = HTTPConnection("127.0.0.1", self.port, timeout=2)
        payload = json.dumps({"consent": True, "measurement": {"visibleWeight": 177000}})
        connection.request("POST", "/api/research/v1/contributions", body=payload, headers={
            "Origin": f"http://127.0.0.1:{self.port}",
            "X-Weight-Lab-Preview": "local-only",
            "Content-Type": "application/json",
        })
        response = connection.getresponse()
        body = json.loads(response.read())
        connection.close()
        self.assertEqual(response.status, 201)
        self.assertEqual(body["receiptId"], "P" * 32)

        connection = HTTPConnection("127.0.0.1", self.port, timeout=2)
        connection.request("POST", "/api/research/v1/contributions", body=payload, headers={
            "Origin": f"http://127.0.0.1:{self.port}",
            "Referer": f"http://127.0.0.1:{self.port}/?local-import-preview=1",
            "Content-Type": "application/json",
        })
        response = connection.getresponse()
        response.read()
        connection.close()
        self.assertEqual(response.status, 404)


if __name__ == "__main__":
    unittest.main()
