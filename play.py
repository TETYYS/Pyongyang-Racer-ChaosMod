"""Serve Pyongyang Racer (Chaos Mod) locally and open it in the default browser.

Usage:  python play.py [port] [--no-browser]
Stop with Ctrl+C.

This is only a convenience for local play: the whole mod is static files, so
any static web server (Caddy, nginx, ...) works too. Before deploying, build
the patched game once with `python tools/patch.py` (this script does that
automatically when PYracer_chaos.swf is missing or out of date).
"""
import functools
import http.server
import os
import socket
import subprocess
import sys
import threading
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
CHAOS_SWF = os.path.join(ROOT, "PYracer_chaos.swf")
PATCH_INPUTS = [os.path.join(ROOT, "PYracer.swf"),
                os.path.join(ROOT, "tools", "patch.py"),
                os.path.join(ROOT, "tools", "swfabc.py"),
                os.path.join(ROOT, "tools", "avm2dsl.py"),
                os.path.join(ROOT, "tools", "carphysics.py"),
                os.path.join(ROOT, "tools", "endscreen.py"),
                os.path.join(ROOT, "tools", "endscreen-art", "bitmap_157.png"),
                os.path.join(ROOT, "tools", "endscreen-art", "bitmap_159.png"),
                os.path.join(ROOT, "tools", "endscreen-art", "bitmap_190.png"),
                os.path.join(ROOT, "tools", "endscreen-art", "retry_button.png"),
                os.path.join(ROOT, "tools", "loadspeed.py"),
                os.path.join(ROOT, "tools", "memory.py"),
                os.path.join(ROOT, "tools", "tracks.py"),
                os.path.join(ROOT, "info.txt")]


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".js": "text/javascript",
        ".swf": "application/x-shockwave-flash",
        ".dat": "application/octet-stream",
    }

    def end_headers(self):
        # Always serve fresh files so a rebuilt Ruffle / edited effect is picked up.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # keep the console quiet


def ensure_patched_swf():
    """(Re)build PYracer_chaos.swf when it is missing or older than its inputs."""
    if os.path.exists(CHAOS_SWF):
        built = os.path.getmtime(CHAOS_SWF)
        if all(os.path.getmtime(p) <= built for p in PATCH_INPUTS if os.path.exists(p)):
            return
    print("Building PYracer_chaos.swf ...")
    subprocess.run([sys.executable, os.path.join(ROOT, "tools", "patch.py")], check=True)


def free_port(preferred):
    for port in [preferred] + list(range(preferred + 1, preferred + 50)):
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise SystemExit("No free port found.")


def main():
    ensure_patched_swf()
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    port = free_port(int(args[0]) if args else 8642)
    server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", port), functools.partial(Handler, directory=ROOT)
    )
    url = f"http://127.0.0.1:{port}/play.html"
    print(f"Pyongyang Racer (Chaos Mod) is running at {url}")
    print("Leave this window open while you play. Press Ctrl+C to stop.")
    if "--no-browser" not in sys.argv:
        threading.Timer(0.5, webbrowser.open, args=(url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
