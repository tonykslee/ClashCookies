#!/usr/bin/env python3
"""Local-only preview of the public weight calculator."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.mjs": "app.mjs",
    "/import.mjs": "import.mjs",
    "/model.mjs": "model.mjs",
    "/weight-data.mjs": "weight-data.mjs",
    "/styles.css": "styles.css",
}


class Handler(BaseHTTPRequestHandler):
    """Serve only the preview's explicit local static file allowlist."""

    def _serve(self, send_body):
        """Return one allowlisted asset with the local security headers."""
        filename = FILES.get(urlsplit(self.path).path)
        if filename is None:
            self.send_error(404)
            return
        payload = (ROOT / filename).read_bytes()
        content_type = "text/css; charset=utf-8" if filename.endswith(".css") else "text/javascript; charset=utf-8" if filename.endswith(".mjs") else "text/html; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if send_body:
            self.wfile.write(payload)

    def do_GET(self):
        """Serve an allowlisted static file."""
        self._serve(True)

    def do_HEAD(self):
        """Return static response headers without a body."""
        self._serve(False)

    def do_POST(self):
        """Return a synthetic receipt only for the explicit loopback research-flow preview."""
        if urlsplit(self.path).path != "/api/research/v1/contributions":
            self.send_error(405, "Method Not Allowed")
            return
        allowed_origins = {f"http://127.0.0.1:{self.server.server_port}", f"http://localhost:{self.server.server_port}"}
        if self.headers.get("Origin") not in allowed_origins or self.headers.get("X-Weight-Lab-Preview") != "local-only":
            self.send_error(404, "Not Found")
            return
        try:
            length = int(self.headers.get("Content-Length", ""))
            if self.headers.get_content_type() != "application/json" or not 1 <= length <= 65_536:
                raise ValueError("invalid content type or size")
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict) or payload.get("consent") is not True:
                raise ValueError("consent required")
            measurement = payload.get("measurement")
            if not isinstance(measurement, dict):
                raise ValueError("measurement required")
            if measurement.get("visibleWeight") == 1:
                self.send_response(503)
                body = json.dumps({"error": "Synthetic local preview failure; manual entry remains available."}).encode()
            else:
                self.send_response(201)
                body = json.dumps({"receiptId": "P" * 32, "deleteToken": "D" * 32}).encode()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ValueError, TypeError, json.JSONDecodeError):
            self.send_error(400, "Bad Request")

    def do_PUT(self):
        """Reject state-changing requests."""
        self.send_error(405, "Method Not Allowed")

    def do_DELETE(self):
        """Reject state-changing requests."""
        self.send_error(405, "Method Not Allowed")

    def do_OPTIONS(self):
        """Reject unsupported preflight requests."""
        self.send_error(405, "Method Not Allowed")


if __name__ == "__main__":
    print("Local preview: http://127.0.0.1:8766/ (Ctrl-C to stop)")
    ThreadingHTTPServer(("127.0.0.1", 8766), Handler).serve_forever()
