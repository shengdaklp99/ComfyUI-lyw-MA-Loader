"""Independent HTTP clients for the supported gallery sites."""

from __future__ import annotations

import logging
import re
import threading
import time
import urllib.parse
from typing import Dict, Optional

import requests
from requests.adapters import HTTPAdapter


logger = logging.getLogger(__name__)
SENSITIVE_QUERY_KEYS = {"api_key", "key", "login", "password", "token", "user_id"}

# 连接池：默认只有 10 条，而一屏缩略图现在会并行 16~20 路，超出就会被
# urllib3 直接丢弃连接（日志里 "Connection pool is full, discarding connection"），
# 每次丢弃都要重新握手，白丢几百毫秒。按并发上限把池子放大。
POOL_SIZE = 32


def _widen_pool(session: "requests.Session", size: int = POOL_SIZE) -> None:
    try:
        adapter = HTTPAdapter(pool_connections=size, pool_maxsize=size, max_retries=0)
        session.mount("https://", adapter)
        session.mount("http://", adapter)
    except Exception as exc:  # pragma: no cover - 纯优化，失败不影响功能
        logger.debug("[HTTP] 扩容连接池失败: %s", exc)


class RateLimiter:
    def __init__(self, min_interval_sec: float):
        self.min_interval = min_interval_sec
        self._last_ts = 0.0
        self._lock = threading.Lock()

    def wait(self) -> None:
        with self._lock:
            now = time.monotonic()
            elapsed = now - self._last_ts
            if elapsed < self.min_interval:
                time.sleep(self.min_interval - elapsed)
            self._last_ts = time.monotonic()


def _retry_delay(response, default: float = 2.0) -> float:
    retry_after = response.headers.get("Retry-After")
    try:
        if retry_after is not None:
            return min(max(float(retry_after), 0.5), 10.0)
    except (TypeError, ValueError):
        pass
    return default


def _validate_site_url(url: str, domain: str) -> None:
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not (
        host == domain or host.endswith(f".{domain}")
    ):
        raise ValueError(f"unsupported {domain} URL: {url}")


def _safe_url_for_log(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    query = [
        (key, "***" if key.lower() in SENSITIVE_QUERY_KEYS else value)
        for key, value in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    ]
    return urllib.parse.urlunsplit((
        parsed.scheme,
        parsed.netloc,
        parsed.path,
        urllib.parse.urlencode(query),
        parsed.fragment,
    ))


class DanbooruHttpClient:
    """HTTP transport isolated to donmai.us hosts."""

    DEFAULT_HEADERS = {"User-Agent": "Danbooru-Gallery/1.0"}
    # API 限速 0.2s 是给 danbooru API 配额留的；缩略图走的是 cdn.donmai.us，
    # 不占 API 配额，却原来和 API 共用同一个全局锁 → 全站被压到 5 张/秒，
    # 20 张缩略图光排队就 4 秒。图片单独给一个宽松间隔。
    API_INTERVAL = 0.2
    IMAGE_INTERVAL = 0.02

    def __init__(self, session: Optional[requests.Session] = None):
        self.session = session or requests.Session()
        _widen_pool(self.session)
        self.rate_limiter = RateLimiter(self.API_INTERVAL)
        self.image_rate_limiter = RateLimiter(self.IMAGE_INTERVAL)
        self._session_lock = threading.Lock()

    def _reset_session(self) -> None:
        """丢弃整个会话，清掉池里所有（可能已被上游掐断的）空闲 keep-alive 连接。

        上游（Cloudflare 后的 donmai.us）会在空闲一段时间后静默关闭长连接，
        而 requests 默认 max_retries=0，池里残留的死连接会让后续请求连续报
        ConnectionError —— 表现为画廊隔一阵就"连接失败"、重试几次后又自己好了。
        重建会话是唯一能把死连接一次性清干净的办法。
        """
        with self._session_lock:
            try:
                self.session.close()
            except Exception:
                pass
            self.session = requests.Session()
            _widen_pool(self.session)

    def request(self, method: str, url: str, **kwargs):
        _validate_site_url(url, "donmai.us")
        request_kind = kwargs.pop("request_kind", "api")
        limiter = self.image_rate_limiter if request_kind == "image" else self.rate_limiter
        headers = dict(kwargs.pop("headers", None) or {})
        for key, value in self.DEFAULT_HEADERS.items():
            headers.setdefault(key, value)

        response = None
        attempt = 0
        # API 列表请求（尤其带 order:score 的深度数字页）在 Cloudflare 后偶发
        # 500/502/504 与 SSL/连接抖动；原来只对 429/503 重试、连接异常只重建
        # 一次会话，热度排序下"一次抖动=一批没取到"。这里对 API 列表请求
        # 多给几次重试（重建死连接），把偶发故障吃掉，避免拖到前端熔断。
        while True:
            limiter.wait()
            try:
                response = self.session.request(method, url, headers=headers, **kwargs)
            except (requests.ConnectionError, requests.Timeout, requests.SSLError) as conn_exc:
                # 只对 API 请求做"重建会话再试"，图片代理是批量并发、失败本就由前端兜底，
                # 在这里重试会把缩略图队列拖长。
                if request_kind != "api" or attempt >= 2:
                    raise
                attempt += 1
                logger.warning(
                    "[Danbooru] 连接异常，清空连接池后重试(%s/2): %s",
                    attempt,
                    conn_exc,
                )
                self._reset_session()
                time.sleep(0.4 * attempt)
                continue
            # 排序/深页偶发 5xx（尤其 order:score 的深页）也重建会话再试。
            if request_kind == "api" and response.status_code in (429, 500, 502, 503, 504) and attempt < 2:
                attempt += 1
                delay = _retry_delay(response)
                logger.warning(
                    "[Danbooru] %s 重试 %s/2，%.1fs 后: %s",
                    response.status_code, attempt, delay, _safe_url_for_log(url),
                )
                time.sleep(delay)
                self._reset_session()
                continue
            if response.status_code not in (429, 503) or attempt >= 1:
                return response
            attempt += 1
            delay = _retry_delay(response)
            logger.warning(
                "[Danbooru] %s limited; retrying in %.1fs: %s",
                response.status_code,
                delay,
                _safe_url_for_log(url),
            )
            time.sleep(delay)
        return response


class GelbooruHttpClient:
    """HTTP transport isolated to gelbooru.com hosts and session state."""

    def __init__(self):
        self._sessions: Dict[bool, requests.Session] = {}
        self._sessions_lock = threading.Lock()
        self._limiters = {
            "api": RateLimiter(0.2),
            "public": RateLimiter(0.75),
            "hydrate": RateLimiter(0.2),
            "image": RateLimiter(0.02),
        }

    @staticmethod
    def browser_headers(accept: str = "text/html,*/*") -> Dict[str, str]:
        return {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36"
            ),
            "Accept": accept,
            "Referer": "https://gelbooru.com/",
        }

    @staticmethod
    def _set_cookie(session: requests.Session, name: str, value: str) -> None:
        for domain in ("gelbooru.com", ".gelbooru.com"):
            session.cookies.set(name, value, domain=domain, path="/")

    def _configure_display_all(self, session: requests.Session) -> None:
        self._set_cookie(session, "fringeBenefits", "yup")
        self._set_cookie(session, "post_threshold", "0")
        self._set_cookie(session, "comment_threshold", "0")

        response = session.get(
            "https://gelbooru.com/index.php",
            params={"page": "account", "s": "options"},
            timeout=(8, 15),
        )
        response.raise_for_status()
        match = re.search(r'name=["\']csrf-token["\']\s+value=["\']([^"\']+)["\']', response.text, re.IGNORECASE)
        csrf_token = match.group(1) if match else ""
        if not csrf_token:
            logger.warning("[Gelbooru] options CSRF token was not found; display-all may not persist")

        response = session.post(
            "https://gelbooru.com/index.php?page=account&s=options",
            data={
                "tags": "",
                "fringeBenefits": "on",
                "cthreshold": "0",
                "pthreshold": "0",
                "my_tags": "",
                "ad_type[]": ["1", "2", "3"],
                "show_comments": "on",
                "searchPostView": "on",
                "csrf-token": csrf_token,
                "submit": "Save",
            },
            timeout=(8, 15),
        )
        response.raise_for_status()
        self._set_cookie(session, "fringeBenefits", "yup")
        self._set_cookie(session, "post_threshold", "0")
        self._set_cookie(session, "comment_threshold", "0")

    def get_session(self, display_all: bool = False, force_refresh: bool = False) -> requests.Session:
        key = bool(display_all)
        with self._sessions_lock:
            if force_refresh:
                # Do not close the replaced session here: image/hydration requests
                # may still hold it while the public-page session is refreshed.
                self._sessions.pop(key, None)
            if key in self._sessions:
                return self._sessions[key]

            session = requests.Session()
            _widen_pool(session)
            session.headers.update(self.browser_headers())
            if key:
                try:
                    self._configure_display_all(session)
                except requests.exceptions.RequestException as exc:
                    logger.warning("[Gelbooru] failed to enable display-all; using normal session: %s", exc)
            self._sessions[key] = session
            return session

    def request(
        self,
        method: str,
        url: str,
        *,
        request_kind: str = "api",
        display_all: bool = False,
        force_refresh: bool = False,
        **kwargs,
    ):
        _validate_site_url(url, "gelbooru.com")
        if request_kind not in self._limiters:
            raise ValueError(f"unsupported Gelbooru request kind: {request_kind}")
        headers = dict(kwargs.pop("headers", None) or {})
        defaults = self.browser_headers(headers.get("Accept", "text/html,*/*"))
        for key, value in defaults.items():
            headers.setdefault(key, value)

        session = self.get_session(display_all, force_refresh)
        response = None
        for attempt in range(2):
            self._limiters[request_kind].wait()
            try:
                response = session.request(method, url, headers=headers, **kwargs)
            except requests.exceptions.RequestException as exc:
                if attempt == 1:
                    raise
                logger.warning(
                    "[Gelbooru] request failed; retrying in 3.0s: %s (%s)",
                    _safe_url_for_log(url),
                    type(exc).__name__,
                )
                time.sleep(3.0)
                continue
            if response.status_code not in (429, 503) or attempt == 1:
                return response
            delay = _retry_delay(response)
            logger.warning(
                "[Gelbooru] %s limited; retrying in %.1fs: %s",
                response.status_code,
                delay,
                _safe_url_for_log(url),
            )
            time.sleep(delay)
        return response
