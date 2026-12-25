#!/usr/bin/env python3
"""Local-only preview of the public weight calculator."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.mjs": "app.mjs",
    "/measurement.mjs": "measurement.mjs",
    "/import.mjs": "import.mjs",
    "/import-core.mjs": "import-core.mjs",
    "/recommend.mjs": "recommend.mjs",
    "/asset-map.mjs": "asset-map.mjs",
    "/model.mjs": "model.mjs",
    "/weight-data.mjs": "weight-data.mjs",
    "/inventory-weight-data.mjs": "inventory-weight-data.mjs",
    "/styles.css": "styles.css",
    "/assets/fankit/manifest.json": "assets/fankit/manifest.json",
    "/assets/fankit/firecrackerTower-1.webp": "assets/fankit/firecrackerTower-1.webp",
    "/assets/fankit/firecrackerTower-2.webp": "assets/fankit/firecrackerTower-2.webp",
    "/assets/fankit/scattershot-1.webp": "assets/fankit/scattershot-1.webp",
    "/assets/fankit/scattershot-2.webp": "assets/fankit/scattershot-2.webp",
    "/assets/fankit/scattershot-3.webp": "assets/fankit/scattershot-3.webp",
    "/assets/fankit/scattershot-4.webp": "assets/fankit/scattershot-4.webp",
    "/assets/fankit/scattershot-5.webp": "assets/fankit/scattershot-5.webp",
    "/assets/fankit/scattershot-6.webp": "assets/fankit/scattershot-6.webp",
    "/assets/fankit/scattershot-7.webp": "assets/fankit/scattershot-7.webp",
    "/assets/fankit/spikyTower-1.webp": "assets/fankit/spikyTower-1.webp",
    "/assets/fankit/spikyTower-2.webp": "assets/fankit/spikyTower-2.webp",
    "/assets/fankit/xBow-13.webp": "assets/fankit/xBow-13.webp",
    "/assets/fankit/xBow-14.webp": "assets/fankit/xBow-14.webp",
    "/research-intake/research-catalog.json": "research-intake/research-catalog.json",
    "/research-intake/evidence-crop.html": "research-intake/evidence-crop.html",
    "/research-intake/evidence-crop.css": "research-intake/evidence-crop.css",
    "/research-intake/evidence-crop.mjs": "research-intake/evidence-crop.mjs",
    "/research-intake/evidence-crop-ui.mjs": "research-intake/evidence-crop-ui.mjs",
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
        content_type = "image/webp" if filename.endswith(".webp") else "application/json; charset=utf-8" if filename.endswith(".json") else "text/css; charset=utf-8" if filename.endswith(".css") else "text/javascript; charset=utf-8" if filename.endswith(".mjs") else "text/html; charset=utf-8"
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
        """The static preview has no contribution route or synthetic receipt."""
        self.send_error(405, "Method Not Allowed")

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
    port = int(os.environ.get("WEIGHT_LAB_PREVIEW_PORT", "8766"))
    print(f"Local preview: http://127.0.0.1:{port}/ (Ctrl-C to stop)")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
