#!/usr/bin/env python3
"""Static dev server for the GEV web app that never lets a browser cache.

`python -m http.server` serves ES modules with only a Last-Modified header, so
Chrome can reuse a stale `app.js` / `graphs.js` after a normal reload even
though the files on disk changed. Browsers then show the previous effect
implementation until a hard refresh. This server sends no-store headers for
every response; `run_web.sh` uses it so a plain reload always picks up edits.

Usage (from match_engine/):
    python tools/serve_nocache.py 8000
"""

import http.server
import os
import sys


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()


def main() -> int:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    handler = lambda *args, **kwargs: NoCacheHandler(*args, directory=root, **kwargs)
    with http.server.ThreadingHTTPServer(("", port), handler) as httpd:
        print(f"Serving {root} on http://localhost:{port}/ (no-store)")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
