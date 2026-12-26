import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).parent
ROUTES = {
    "/": "index.html",
    "/changelog": "changelog.html",
    "/terms": "terms.html",
    "/privacy": "privacy.html",
    "/account": "account.html",
    "/account.js": "account.js",
    "/account.css": "account.css",
    "/site-config.js": "site-config.js",
    "/site.js": "site.js",
    "/home.js": "home.js",
    "/dusk.css": "dusk.css",
    "/home.css": "home.css",
    "/dusk.svg": "dusk.svg",
    "/favicon.svg": "favicon.svg",
    "/fonts/anybody.woff2": "fonts/anybody.woff2",
    "/fonts/instrument.woff2": "fonts/instrument.woff2",
}
CONTENT_TYPES = {
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".avif": "image/avif",
    ".webp": "image/webp",
    ".png": "image/png",
}
# Optional homepage art package made by ops/weights/local-assets/stills.py. It stays outside the repository.
ART = re.compile(r"/assets/weight-lab/(manifest\.json|[a-f0-9]{64}\.(avif|webp|png))")


def resolve(path):
    """Return the file for one exact public route, or None."""
    if path in ROUTES:
        return ROOT / ROUTES[path]
    package = os.environ.get("DUSK_HOME_ART_DIR")
    if package and ART.fullmatch(path):
        candidate = Path(package) / path.lstrip("/")
        return candidate if candidate.is_file() else None
    return None


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        source = resolve(self.path)
        if source is None:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", CONTENT_TYPES[source.suffix])
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.end_headers()
        self.wfile.write(source.read_bytes())


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8765), Handler).serve_forever()
