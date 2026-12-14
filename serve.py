"""Serve the SMS dashboard and proxy only the two public, read-only feeds."""
from __future__ import annotations

import argparse
from datetime import datetime
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from threading import Lock
from time import monotonic
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import webbrowser
import sms_proxy

ROOT = Path(__file__).resolve().parent
FILES = {"index.html", "style.css", "inbox.js", "activity.js", "shared.js"}
TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}
PUBLIC = "https://giema.nxfl.eu.cc/api/store/"
WINDOWS = ("1h", "24h", "7d")
CACHE_TTL = 30
MAX_BYTES = 256 * 1024
cache = {}
locks = {key: Lock() for key in (*WINDOWS, "activity")}
retry_at = 0


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def count(value):
    if type(value) is not int or not 0 <= value <= 2**53 - 1:
        raise ValueError("bad counter")
    return value


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not parsed.tzinfo:
        raise ValueError("missing timezone")
    return int(parsed.timestamp() * 1000)


def validate_activity(raw):
    items = raw["items"]
    if not isinstance(items, list) or len(items) > 8:
        raise ValueError("bad activity")
    rows = []
    for item in items:
        total = count(item["total_count"])
        success = count(item["success_count"])
        if success > total:
            raise ValueError("bad success count")
        # Do not forward identifiers, card data or other unneeded upstream fields.
        rows.append({"at": timestamp(item["last_activity_at"]),
                     "total": total, "success": success})
    return {"generated": timestamp(raw["generated_at"]), "items": rows}


def validate_stats(raw, window):
    if raw["window"] != window or not isinstance(raw["series"], list) or len(raw["series"]) > 120:
        raise ValueError("bad time window")
    start, end = timestamp(raw["start_at"]), timestamp(raw["end_at"])
    span, total = count(raw["bucket_seconds"]), count(raw["total"])
    all_time = count(raw["all_time_total"])
    if start >= end or not span or all_time < total:
        raise ValueError("bad totals")
    series = []
    prev = start
    for bucket in raw["series"]:
        left, right = timestamp(bucket["start_at"]), timestamp(bucket["end_at"])
        if not prev <= left < right <= end:
            raise ValueError("bad bucket")
        series.append({"start": left, "end": right, "count": count(bucket["count"])})
        prev = right
    if sum(row["count"] for row in series) != total:
        raise ValueError("inconsistent totals")
    latest = raw.get("latest_success_at")
    return {"generated": timestamp(raw["generated_at"]), "window": window,
            "latest": timestamp(latest) if latest else None, "all": all_time,
            "span": span, "total": total, "series": series}


def snapshot(key):
    global retry_at
    with locks[key]:
        now = monotonic()
        if key in cache and cache[key][0] > now:
            return cache[key][1]
        if now < retry_at:
            return 503, {"mode": "offline"}
        route = "card-activity" if key == "activity" else "success-stats?window=" + key
        try:
            request = Request(PUBLIC + route, headers={
                "User-Agent": "SMS-Activity-Dashboard/1.0", "Accept": "application/json"})
            with build_opener(NoRedirect).open(request, timeout=7) as response:
                if response.status != 200 or response.headers.get_content_type() != "application/json":
                    raise ValueError("unexpected upstream response")
                body = response.read(MAX_BYTES + 1)
                if len(body) > MAX_BYTES:
                    raise ValueError("oversized response")
                raw = json.loads(body)
            data = validate_activity(raw) if key == "activity" else validate_stats(raw, key)
            result = (200, {"mode": "live", **data})
        except HTTPError as exc:
            if exc.code == 429:
                delay = exc.headers.get("Retry-After", "")
                retry_at = monotonic() + max(30, int(delay[:8]) if delay.isascii() and delay.isdigit() else 60)
            result = (503, {"mode": "offline"})
        except (OSError, HTTPException, ValueError, KeyError, TypeError, OverflowError, AttributeError):
            result = (503, {"mode": "offline"})
        cache[key] = (monotonic() + CACHE_TTL, result)
        return result


class Dashboard(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_HEAD(self):
        self.do_GET()

    def json_response(self, status, data, retry=0):
        content = json.dumps(data, ensure_ascii=False).encode("utf8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if retry:
            self.send_header("Retry-After", str(retry))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    def allowed_host(self):
        return self.server.container_mode or self.headers.get("Host") in {
            f"{name}:{self.server.server_port}" for name in ("127.0.0.1", "localhost")}

    def do_POST(self):
        route = urlsplit(self.path).path.removeprefix("/api/sms/")
        if not self.path.startswith("/api/sms/") or route not in sms_proxy.POST_ROUTES:
            return self.json_response(404, {"detail": "接口不存在"})
        if not self.allowed_host():
            return self.json_response(403, {"detail": "请求来源无效"})
        origin = self.headers.get("Origin")
        if (origin and urlsplit(origin).netloc != self.headers.get("Host")) or self.headers.get("X-SMS-Client") != "1":
            return self.json_response(403, {"detail": "请求来源无效"})
        if self.headers.get("Content-Type", "").split(";")[0].strip().lower() != "application/json":
            return self.json_response(415, {"detail": "请使用 JSON 请求"})
        try:
            if self.headers.get("Transfer-Encoding"):
                raise ValueError()
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= sms_proxy.MAX_BODY:
                return self.json_response(413, {"detail": "请求内容过长"})
            data = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            return self.json_response(400, {"detail": "JSON 请求无效"})
        self.json_response(*sms_proxy.call(route, data))

    def do_GET(self):
        url = urlsplit(self.path)
        if not self.allowed_host():
            return self.send_error(403)
        if url.path == "/api/sms/config":
            return self.json_response(*sms_proxy.call("store/config"))
        status = 200
        if url.path == "/health":
            content = b'{"ok":true}'
            kind = "application/json"
        elif url.path in ("/api/stats", "/api/activity"):
            window = parse_qs(url.query, keep_blank_values=True).get("window", ["24h"])[0]
            if window not in WINDOWS:
                return self.send_error(400)
            status, result = snapshot("activity" if url.path == "/api/activity" else window)
            content = json.dumps(result).encode()
            kind = "application/json"
        else:
            name = url.path[1:] + ("index.html" if url.path.endswith("/") else "")
            if name not in FILES:
                return self.send_error(404)
            path = ROOT / name
            content = path.read_bytes()
            kind = TYPES[path.suffix]
        self.send_response(status)
        self.send_header("Content-Type", kind + "; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8786)
    parser.add_argument("--open", action="store_true", help="Open the dashboard in the default browser")
    parser.add_argument("--container", action="store_true", help="Listen on all interfaces at a fixed port")
    args = parser.parse_args()
    host = "0.0.0.0" if args.container else "127.0.0.1"
    try:
        server = ThreadingHTTPServer((host, args.port), Dashboard)
    except OSError as error:
        if args.container or error.errno not in (48, 98, 10048):
            raise
        server = ThreadingHTTPServer((host, 0), Dashboard)
    server.container_mode = args.container
    with server:
        address = f"http://{host}:{server.server_port}/"
        print(f"SMS dashboard {address}  (Ctrl+C to stop)", flush=True)
        if args.open:
            webbrowser.open(address)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
