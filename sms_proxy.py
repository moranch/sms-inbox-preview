"""Authenticated, allowlisted SMS API adapter. No automatic mutation retries."""
from __future__ import annotations
import hashlib
import json
import os
import re
from pathlib import Path
from threading import Lock
from time import monotonic
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from urllib.request import Request, build_opener, HTTPRedirectHandler
from urllib.error import HTTPError
from http.client import HTTPException

BASE = "https://giema.nxfl.eu.cc/api/v1/"
POST_ROUTES = {"store/start", "store/status", "store/rotate", "rebind/lookup", "rebind/start", "rebind/status"}
MAX_BODY = 8192
MUTATIONS = {"store/start", "store/rotate", "rebind/start"}
_card_locks = {}
_locks_guard = Lock()
_config_lock = Lock()
_config = None
_config_until = 0


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def api_key():
    value = os.environ.get("GIEMA_API_KEY", "").strip()
    if value:
        return value
    path = Path(__file__).parent / ".env"
    try:
        for line in path.read_text(encoding="utf8").splitlines():
            if line.startswith("GIEMA_API_KEY="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


def validate_payload(route, data):
    if route not in POST_ROUTES or not isinstance(data, dict):
        raise ValueError("不支持的请求")
    allowed = {"card"}
    if route != "rebind/lookup":
        allowed.add("session")
    if route.startswith("store/"):
        allowed |= {"expectedAttempt", "channel", "country"}
    if route == "rebind/start":
        allowed.add("phone")
    if data.keys() - allowed:
        raise ValueError("请求包含不支持的参数")
    card = data.get("card")
    if not isinstance(card, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", card):
        raise ValueError("卡密格式无效，请填写 1–64 位字母、数字、下划线或横线")
    session = data.get("session")
    if session is not None and (not isinstance(session, str) or len(session) > 128 or re.search(r"[\x00-\x1f\x7f]", session)):
        raise ValueError("接码会话格式无效")
    attempt = data.get("expectedAttempt")
    if attempt is not None and (type(attempt) is not int or not 1 <= attempt <= 100001):
        raise ValueError("取号次数格式无效")
    if route == "store/rotate" and attempt is None:
        raise ValueError("换号前请先恢复最新状态")
    if data.get("channel") not in (None, "channel1", "channel2"):
        raise ValueError("接码渠道无效")
    country = data.get("country")
    if country is not None and (type(country) is not int or country not in (187, 16) or data.get("channel") == "channel1"):
        raise ValueError("号码国家无效，请选择渠道二的美国或英国")
    if route == "rebind/start":
        if not isinstance(data.get("phone"), str) or not re.fullmatch(r"\+?[0-9]{5,20}", data["phone"]):
            raise ValueError("请输入包含国家区号的历史手机号")
    return data


BOOL_FIELDS = {"consumed", "terminal", "canCancel", "canChange", "waitingCancellation",
               "resumed", "attemptsExhausted", "expired", "usable", "expiry_known"}
COUNT_FIELDS = {"attempt", "maxAttempts", "attemptCount", "remainingAttempts", "switchInSeconds",
                "pollAfter", "expires_at", "orderId", "remaining", "waitSeconds", "country"}
TEXT_FIELDS = {"session", "phoneNumber", "phone", "code", "status", "channel"}


def safe_message(raw, data=None, key=""):
    detail = raw.get("detail") if isinstance(raw, dict) else ""
    if not isinstance(detail, str):
        return "请求参数或接码状态无效，请核对后重试"
    detail = detail[:1000]
    for secret in [key, *((data or {}).get(k) for k in ("card", "session"))]:
        if secret:
            detail = detail.replace(str(secret), "[已隐藏]")
    detail = re.sub(r"sk_live_[A-Za-z0-9_-]+", "[已隐藏]", detail)
    return detail or "服务暂不可用，请稍后查询已有任务"


def clean_config(raw):
    if not isinstance(raw, dict) or not isinstance(raw.get("channels"), list):
        raise ValueError("invalid config")
    channels = [{"id": c["id"], "name": str(c.get("name") or c["id"])[:60], "enabled": c.get("enabled") is True}
                for c in raw["channels"] if isinstance(c, dict) and c.get("id") in ("channel1", "channel2")]
    for channel in channels:
        if channel["id"] != "channel2":
            continue
        source = next(c for c in raw["channels"] if isinstance(c, dict) and c.get("id") == "channel2")
        countries = source.get("countries", [{"id": 187, "name": "美国"}])
        channel["countries"] = [{"id": c["id"], "name": str(c.get("name") or c["id"])[:60]}
                                for c in (countries if isinstance(countries, list) else [])
                                if isinstance(c, dict) and type(c.get("id")) is int and c["id"] in (187, 16)]
        valid = [c["id"] for c in channel["countries"]]
        channel["default_country"] = source.get("default_country") if source.get("default_country") in valid else next(iter(valid), 187)
    if not channels:
        raise ValueError("missing channels")
    poll = raw.get("poll_seconds")
    if isinstance(poll, bool) or not isinstance(poll, (int, float)) or not 0 < poll <= 86400:
        raise ValueError("invalid interval")
    return {"configured": True, "channels": channels, "poll_seconds": max(2, poll),
            "rotate_seconds": max(0, raw.get("rotate_seconds", 0)),
            "maintenance": raw.get("maintenance") is True, "max_attempts": raw.get("max_attempts"),
            "default_channel": raw.get("default_channel", "channel1")}


def clean_result(route, raw):
    if not isinstance(raw, dict):
        raise ValueError("invalid response")
    if route == "rebind/lookup":
        phones = raw.get("phones")
        if not isinstance(phones, list) or len(phones) > 10:
            raise ValueError("invalid phones")
        return {"phones": [{k: row[k] for k in ("phone", "expires_at", "expiry_known", "expired", "usable", "reason")
                            if k in row and isinstance(row[k], (str, int, float, bool, type(None)))}
                           for row in phones if isinstance(row, dict)],
                "secondary_sms_supported": raw.get("secondary_sms_supported") is True}
    result = {}
    for k in BOOL_FIELDS:
        if type(raw.get(k)) is bool:
            result[k] = raw[k]
    for k in COUNT_FIELDS:
        value = raw.get(k)
        if value is None and k in raw:
            result[k] = None
        elif type(value) is int and 0 <= value < 2**53:
            result[k] = value
    for k in TEXT_FIELDS:
        value = raw.get(k)
        if isinstance(value, (str, int)) and not isinstance(value, bool):
            result[k] = str(value)[:4096 if k == "code" else 256]
    if not any(k in result for k in ("status", "phone", "phoneNumber", "session", "waitingCancellation")):
        raise ValueError("empty state")
    return result


def retry_delay(headers):
    value = str(headers.get("Retry-After", "")).strip()
    if value.isascii() and value.isdigit():
        return max(1, int(value[:8]))
    try:
        return max(1, int((parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds()))
    except (ValueError, TypeError, OverflowError):
        return 5


def call(route, data=None):
    global _config, _config_until
    key = api_key()
    if not key:
        return 503, {"detail": "服务端尚未配置 GIEMA_API_KEY"}, 0
    is_config = route == "store/config"
    if not is_config and route not in POST_ROUTES:
        return 404, {"detail": "接口不存在"}, 0
    try:
        if not is_config:
            validate_payload(route, data)
    except ValueError as error:
        return 422, {"detail": str(error)}, 0
    lock = _config_lock
    if not is_config:
        digest = hashlib.sha256(data["card"].encode()).hexdigest()
        with _locks_guard:
            if len(_card_locks) > 2048:
                for k in list(_card_locks):
                    if not _card_locks[k].locked():
                        _card_locks.pop(k, None)
            lock = _card_locks.setdefault(digest, Lock())
    if not lock.acquire(blocking=False):
        return 409, {"detail": "该卡密已有请求处理中，请稍后查询"}, 2
    try:
        if is_config and _config and _config_until > monotonic():
            return 200, _config, 0
        request = Request(BASE + route, data=None if is_config else json.dumps(data).encode(),
                          headers={"Authorization": "Bearer " + key, "Accept": "application/json",
                                   "Content-Type": "application/json", "User-Agent": "SMS-Inbox/1.0"},
                          method="GET" if is_config else "POST")
        try:
            with build_opener(NoRedirect).open(request, timeout=20) as response:
                body = response.read(262145)
                if len(body) > 262144:
                    raise ValueError("oversized response")
                raw = json.loads(body)
            result = clean_config(raw) if is_config else clean_result(route, raw)
            if is_config:
                _config, _config_until = result, monotonic() + 30
            return 200, result, 0
        except HTTPError as error:
            try:
                raw = json.loads(error.read(8192))
            except (ValueError, OSError):
                raw = {}
            status = error.code if error.code in (400, 401, 403, 404, 409, 422, 429, 502, 503, 504) else 502
            retry = retry_delay(error.headers) if status == 429 else 0
            return status, {"detail": safe_message(raw, data, key), "uncertain": route in MUTATIONS and status >= 500}, retry
        except (OSError, HTTPException, ValueError, TypeError, KeyError, AttributeError):
            return 504, {"detail": "响应结果尚未确认，请先恢复/查询原任务，勿重复取号",
                         "uncertain": route in MUTATIONS}, 5
    finally:
        lock.release()
