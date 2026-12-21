from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).parent
ROUTES = {"/": "index.html", "/terms": "terms.html", "/privacy": "privacy.html"}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        filename = ROUTES.get(self.path)
        if filename is None:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.end_headers()
        self.wfile.write((ROOT / filename).read_bytes())


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 8765), Handler).serve_forever()
