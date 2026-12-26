#!/usr/bin/env python3
"""Local-only preview of the public weight calculator."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
import os
from pathlib import Path
import re
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.mjs": "app.mjs",
    "/active-build-format.mjs": "active-build-format.mjs",
    "/local-assets/private-art.mjs": "local-assets/private-art.mjs",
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


def create_handler(private_manifest_path=None):
    """Build the local-only allowlist, optionally adding opaque private asset routes."""
    private_payload = None
    private_files = {}
    if private_manifest_path:
        manifest_path = Path(private_manifest_path).resolve(strict=True)
        if manifest_path.is_relative_to(ROOT):
            raise ValueError("private manifest must be outside the public repository tree")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if manifest.get("schema") != "weight-lab-private-assets/v1":
            raise ValueError("unsupported private asset manifest schema")
        asset_root = Path(manifest["assetRoot"]).resolve(strict=True)
        if asset_root.is_relative_to(ROOT):
            raise ValueError("private asset root must be outside the public repository tree")

        assets = []
        records = manifest.get("records")
        if not isinstance(records, list):
            raise ValueError("private asset records must be a list")
        seen_pairs = set()
        for record in records:
            safe_record = {"key": record["key"], "level": record["level"], "animation": None, "still": None}
            if not re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", safe_record["key"]) or not isinstance(safe_record["level"], int) or safe_record["level"] < 1:
                raise ValueError("invalid private item-level mapping")
            pair = (safe_record["key"], safe_record["level"])
            if pair in seen_pairs:
                raise ValueError("duplicate private item-level mapping")
            seen_pairs.add(pair)
            for kind in ("animation", "still"):
                descriptor = record.get(kind)
                if descriptor is None:
                    continue
                relative = Path(descriptor["relativePath"])
                if relative.is_absolute() or any(part in ("", ".", "..") for part in relative.parts):
                    raise ValueError("unsafe relative path in private asset manifest")
                asset_path = (asset_root / relative).resolve(strict=True)
                if not asset_path.is_relative_to(asset_root) or not asset_path.is_file():
                    raise ValueError("private asset path escaped its root")
                digest = descriptor["sha256"]
                size = descriptor["bytes"]
                if not re.fullmatch(r"[a-f0-9]{64}", digest) or not isinstance(size, int) or size < 0:
                    raise ValueError("invalid private asset integrity metadata")
                media_type = descriptor["mediaType"]
                if media_type not in ("image/avif", "image/png", "image/webp"):
                    raise ValueError("unsupported private image media type")
                private_files[digest] = (asset_path, media_type, size)
                safe_record[kind] = {"url": f"/local-assets/file/{digest}", "mediaType": media_type}
            assets.append(safe_record)
        private_payload = json.dumps({"schema": "weight-lab-private-preview/v1", "assets": assets}, separators=(",", ":")).encode()

    class Handler(BaseHTTPRequestHandler):
        """Serve only explicit public files and exact opaque opt-in private asset IDs."""
        def _serve(self, send_body):
            request_path = urlsplit(self.path).path
            content_type = None
            payload = None
            if request_path == "/local-assets/manifest.json" and private_payload is not None:
                payload = private_payload
                content_type = "application/json; charset=utf-8"
            else:
                match = re.fullmatch(r"/local-assets/file/([a-f0-9]{64})", request_path)
                if match and match.group(1) in private_files:
                    asset_path, content_type, expected_size = private_files[match.group(1)]
                    payload = asset_path.read_bytes()
                    if len(payload) != expected_size or hashlib.sha256(payload).hexdigest() != match.group(1):
                        self.send_error(404)
                        return
                else:
                    filename = FILES.get(request_path)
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
            if request_path.startswith("/local-assets/"):
                self.send_header("Cache-Control", "private, no-store")
            self.end_headers()
            if send_body:
                self.wfile.write(payload)

        def do_GET(self):
            self._serve(True)

        def do_HEAD(self):
            self._serve(False)

        def do_POST(self):
            self.send_error(405, "Method Not Allowed")

        def do_PUT(self):
            self.send_error(405, "Method Not Allowed")

        def do_DELETE(self):
            self.send_error(405, "Method Not Allowed")

        def do_OPTIONS(self):
            self.send_error(405, "Method Not Allowed")

    return Handler


Handler = create_handler()


if __name__ == "__main__":
    port = int(os.environ.get("WEIGHT_LAB_PREVIEW_PORT", "8766"))
    manifest = os.environ.get("WEIGHT_LAB_PRIVATE_ASSET_MANIFEST")
    Handler = create_handler(manifest) if manifest else Handler
    print(f"Local preview: http://127.0.0.1:{port}/ (Ctrl-C to stop)")
    if manifest:
        print("Private local asset preview is enabled; only the explicit staged asset map is served.")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
