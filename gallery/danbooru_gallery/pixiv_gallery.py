# -*- coding: utf-8 -*-
"""P站（Pixiv AI 作品聚合）站源后端 —— 数据来源 aitag.win 公开接口。

为 SuperGalleryNode（D站画廊）新增 "pixiv" 站源，前端以 /malora_gallery/pixiv/* 取数：

  GET  /malora_gallery/pixiv/works                  列表（最新 / 月榜 / 搜索 / 作者 / 时间范围）
  GET  /malora_gallery/pixiv/work/{work_id}         详情（多图 + 提示词 / ComfyUI 工作流 ai_json）
  GET  /malora_gallery/pixiv/get_all_favorites_data 本地收藏全量 {work_id: post}
  GET  /malora_gallery/pixiv/get_favorites_version  收藏版本号（sg_feed 收藏缓存用）
  GET  /malora_gallery/pixiv/get_favorites_images   收藏分页（支持 author / q 过滤）
  POST /malora_gallery/pixiv/toggle_favorite        收藏 / 取消收藏
  GET  /malora_gallery/pixiv/config                 站点配置（asset_base_url / 可用月份 / 可用排序）

同时向 danbooru_gallery.py 暴露：
  is_media_host(host)            图片代理 / 节点出图的域名白名单
  fetch_media_response(url)      取图（P站原图走系统代理 + pixiv Referer；图床走 aitag Referer）
"""
import asyncio
import base64
import hashlib
import json
import os
import html as _html
import re
import secrets
import sys
import threading
import time
import urllib.parse
import webbrowser
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

import requests
from requests.adapters import HTTPAdapter
from aiohttp import web
from server import PromptServer

try:
    from ..utils.logger import get_logger
    logger = get_logger(__name__)
except Exception:  # noqa: BLE001
    import logging
    logger = logging.getLogger("pixiv_gallery")

# ---------------------------------------------------------------------------
# 常量 / 路径
# ---------------------------------------------------------------------------
API_BASE = os.environ.get("LYW_PIXIV_API_BASE", "http://aitag.win").rstrip("/")
DEFAULT_ASSET_BASE = "https://ai-img.10118899.xyz/"
PAGE_SIZE = 60                       # aitag.win 接口要求 page_size >= 60
LIST_CACHE_TTL = 600                 # 列表缓存 10 分钟
DETAIL_CACHE_TTL = 1800              # 详情 / 提示词缓存 30 分钟
CONFIG_CACHE_TTL = 1800

_THIS_DIR = os.path.dirname(os.path.abspath(__file__))
_FAV_FILE = os.path.join(_THIS_DIR, "pixiv_favorites.json")

_API_HEADERS = {
    "Referer": "https://aitag.win/",
    "Origin": "http://aitag.win",
    "Accept": "application/json, text/plain, */*",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
}
_ASSET_REFERER = "https://aitag.win/"
_PIXIV_REFERER = "https://www.pixiv.net/"
_BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

_ASSET_HOST_RE = re.compile(r"^ai-img\.", re.I)
_PIXIV_MEDIA_SUFFIXES = ("pximg.net",)

# ---------------------------------------------------------------------------
# 代理解析（与 civitai_gallery 同口径：环境变量优先，其次 Windows 注册表）
# ---------------------------------------------------------------------------
_PROXY_URL = None
_PROXY_RESOLVED = False
_proxy_lock = threading.Lock()


def _resolve_proxy():
    global _PROXY_URL, _PROXY_RESOLVED
    if _PROXY_RESOLVED:
        return _PROXY_URL
    with _proxy_lock:
        if _PROXY_RESOLVED:
            return _PROXY_URL
        _PROXY_RESOLVED = True
        for key in ("LYW_HTTP_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
            v = os.environ.get(key)
            if v:
                _PROXY_URL = v.replace("socks5://", "http://")
                return _PROXY_URL
        if os.name == "nt":
            try:
                import winreg
                with winreg.OpenKey(
                    winreg.HKEY_CURRENT_USER,
                    r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
                ) as k:
                    enabled, _ = winreg.QueryValueEx(k, "ProxyEnable")
                    server, _ = winreg.QueryValueEx(k, "ProxyServer")
                if enabled and server:
                    server = str(server).split(";")[0]
                    if "=" in server:                      # http=127.0.0.1:7897;https=...
                        server = server.split("=", 1)[1]
                    if not server.startswith(("http://", "https://")):
                        server = "http://" + server
                    _PROXY_URL = server
            except Exception:
                _PROXY_URL = None
    return _PROXY_URL


def _proxies(proxy_url):
    return {"http": proxy_url, "https": proxy_url} if proxy_url else None


# ---------------------------------------------------------------------------
# 线程本地 requests 会话（连接池放大 + 死连接自愈）
# ---------------------------------------------------------------------------
_tls = threading.local()
_IMG_POOL_SIZE = 32           # 一屏缩略图并行 12~20 路，默认 10 条池会被打满后反复重握手
_IMG_SESSION_LOCK = threading.Lock()


def _widen_pool(session, size=_IMG_POOL_SIZE):
    """把会话的连接池放大到图片并发上限，避免 'Connection pool is full' 白丢握手。"""
    try:
        adapter = HTTPAdapter(pool_connections=size, pool_maxsize=size, max_retries=0)
        session.mount("https://", adapter)
        session.mount("http://", adapter)
    except Exception as exc:  # noqa: BLE001 - 纯优化，失败不影响功能
        logger.debug(f"[Pixiv] 扩容连接池失败: {exc}")


def _session(trust_env=False):
    key = "_sess_env" if trust_env else "_sess"
    sess = getattr(_tls, key, None)
    if sess is None:
        sess = requests.Session()
        sess.trust_env = trust_env
        _widen_pool(sess)
        setattr(_tls, key, sess)
    return sess


def _reset_session(trust_env=False):
    """丢弃整个会话，清掉池里被上游静默掐断的 keep-alive 死连接。
    requests 默认 max_retries=0，池里残留死连接会让连续请求 ConnectionError，
    重建会话是唯一能一次性清干净的办法（与 D站 site_clients 同口径）。
    """
    key = "_sess_env" if trust_env else "_sess"
    sess = getattr(_tls, key, None)
    if sess is not None:
        try:
            sess.close()
        except Exception:
            pass
    sess = requests.Session()
    sess.trust_env = trust_env
    _widen_pool(sess)
    setattr(_tls, key, sess)
    return sess


def _img_get(url, headers, proxy, timeout, retry=1):
    """图片请求：带死连接自愈重试。仅对连接类异常重建会话重试，HTTP 错误原样返回。
    proxy 为代理 URL 字符串（内部转成 proxies 字典）。"""
    proxies = _proxies(proxy)
    last_exc = None
    for attempt in range(retry + 1):
        try:
            return _session(False).get(url, headers=headers, proxies=proxies, timeout=timeout)
        except (requests.ConnectionError, requests.Timeout, requests.SSLError) as exc:
            last_exc = exc
            if attempt < retry:
                logger.debug(f"[Pixiv] 图片连接异常，重建会话重试({attempt + 1}/{retry}): {exc}")
                _reset_session(False)
                time.sleep(0.2 * (attempt + 1))
    raise last_exc


class PixivError(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


def _api_get(path, params=None, timeout=(8, 20)):
    """GET aitag.win 接口：直连优先，失败 / 5xx 时退回系统代理重试一次。"""
    url = path if path.startswith("http") else API_BASE + path
    last_err = None
    attempts = [(False, None)]
    proxy = _resolve_proxy()
    if proxy:
        attempts.append((False, proxy))

    for _trust, proxy_url in attempts:
        try:
            resp = _session(False).get(
                url, params=params, headers=_API_HEADERS,
                proxies=_proxies(proxy_url), timeout=timeout,
            )
            if resp.status_code >= 500:
                last_err = PixivError(f"aitag.win 返回 HTTP {resp.status_code}", resp.status_code)
                continue
            if resp.status_code != 200:
                raise PixivError(f"aitag.win 返回 HTTP {resp.status_code}", resp.status_code)
            try:
                data = resp.json()
            except Exception:
                raise PixivError("aitag.win 返回了无法解析的内容")
            if isinstance(data, dict) and data.get("error"):
                raise PixivError(str(data.get("error") or data.get("message") or "aitag.win 接口错误"))
            return data
        except PixivError:
            raise
        except requests.RequestException as exc:
            last_err = PixivError(f"无法连接 aitag.win：{type(exc).__name__}")
    raise last_err or PixivError("无法连接 aitag.win")


# ---------------------------------------------------------------------------
# 站点配置（asset_base_url / 可用月份…）
# ---------------------------------------------------------------------------
_cfg_lock = threading.Lock()
_cfg_cache = {"data": None, "ts": 0.0}


def get_site_config(force=False):
    now = time.time()
    with _cfg_lock:
        if not force and _cfg_cache["data"] and now - _cfg_cache["ts"] < CONFIG_CACHE_TTL:
            return _cfg_cache["data"]
    try:
        data = _api_get("/api/config", timeout=(5, 15))
        if not isinstance(data, dict):
            data = {}
    except Exception as exc:
        logger.warning(f"[Pixiv] 读取站点配置失败，使用默认值: {exc}")
        data = {}
    cfg = {
        "asset_base_url": str(data.get("asset_base_url") or DEFAULT_ASSET_BASE).rstrip("/") + "/",
        "available_years": data.get("available_years") if isinstance(data.get("available_years"), list) else [],
        "available_months": data.get("available_months") if isinstance(data.get("available_months"), list) else [],
        "default_page_size": PAGE_SIZE,
    }
    with _cfg_lock:
        _cfg_cache["data"] = cfg
        _cfg_cache["ts"] = time.time()
    return cfg


def _asset_base():
    return get_site_config().get("asset_base_url") or DEFAULT_ASSET_BASE


# 稳定缓存键：P站缩略图的本地/浏览器缓存原来直接用 aitag 下发的 asset URL 做 key，
# 而 asset_base_url 是远程配置、后端重启会重拉——CDN 域名一换，所有缓存 key 全变，
# 表现为「刷新后 P站 像没缓存、全部重新下载」。这里把 ai-img 的 host 归一成协议无关的
# pixiv-cdn://<相对路径>，缓存 key 与 host 解耦；真正取图时才解析回当前 asset_base。
_CANONICAL_ASSET_RE = re.compile(r"^pixiv-cdn://(.+)$", re.I)


def canonical_asset_url(url):
    """把当前 asset_base 下的 ai-img 缩略图 URL 归一成稳定 key（host 无关）。"""
    u = str(url or "")
    base = _asset_base()
    if base and u.startswith(base):
        return "pixiv-cdn://" + u[len(base):].lstrip("/")
    return u


def resolve_canonical_asset(url):
    """取图前把 pixiv-cdn:// 归一地址解析回当前真实 asset_base。"""
    u = str(url or "")
    m = _CANONICAL_ASSET_RE.match(u)
    if not m:
        return u
    return _asset_base() + m.group(1).lstrip("/")


def _asset_hosts():
    hosts = set()
    try:
        hosts.add((urllib.parse.urlparse(_asset_base()).hostname or "").lower())
    except Exception:
        pass
    hosts.discard("")
    return hosts


def is_media_host(host):
    """图片代理 / 节点出图的域名白名单。"""
    h = (host or "").lower()
    if not h:
        return False
    if any(h == s or h.endswith("." + s) for s in _PIXIV_MEDIA_SUFFIXES):
        return True
    if _ASSET_HOST_RE.match(h):
        return True
    return h in _asset_hosts()


def _is_pixiv_host(host):
    h = (host or "").lower()
    return any(h == s or h.endswith("." + s) for s in _PIXIV_MEDIA_SUFFIXES)


# ---------------------------------------------------------------------------
# ai-img 图床故障时的 Pixiv 直连兜底（i.pximg.net）
# ---------------------------------------------------------------------------
_PXIMG_ORIGINAL_RE = re.compile(
    r"^https?://i\.pximg\.net/img-original/(img/\d{4}/\d{2}/\d{2}/\d{2}/\d{2}/\d{2}/[^/]+?)(?:\.[A-Za-z0-9]+)?(?:\?.*)?$",
    re.I,
)
_ASSET_URL_RE = re.compile(r"/(\d+)_p(\d+)\.[A-Za-z0-9]+(?:\?.*)?$")

_fb_lock = threading.Lock()
_fb_map = OrderedDict()          # ai-img url -> {"thumb": pximg 缩略图, "master": pximg 1200 图}
_FB_MAP_MAX = 6000
_FB_MAP_FILE = os.path.join(_THIS_DIR, "pixiv_pximg_fallback.json")
_FB_SAVE_DEBOUNCE = 5.0          # 批量落盘，别每注册一张就写一次文件
_fb_save_timer = None
_FB_THUMB_PREFIX = "c/360x360_70/img-master/"    # 360px 缩略图（约 20KB）比 540（约 40KB）更快
_FB_MASTER_PREFIX = "c/540x540_70/img-master/"   # 详情大图用 540 缩略图（约 40KB），原图 3MB 太大


def _fb_map_load():
    """启动时把兜底映射读回内存：后端重启后不必每张图重新拉详情重建映射。"""
    try:
        with open(_FB_MAP_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict):
            for k, v in d.items():
                if isinstance(v, dict):
                    _fb_map[str(k)] = v
            while len(_fb_map) > _FB_MAP_MAX:
                _fb_map.popitem(last=False)
    except Exception:
        pass


def _fb_map_save():
    """把兜底映射原子写入磁盘（持锁拷贝快照，避免与注册线程并发改字典）。"""
    try:
        with _fb_lock:
            snapshot = dict(_fb_map)
        tmp = _FB_MAP_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(snapshot, f, ensure_ascii=False)
        os.replace(tmp, _FB_MAP_FILE)
    except Exception as exc:  # noqa: BLE001
        logger.debug(f"[Pixiv] 兜底映射落盘失败: {exc}")


def _fb_map_schedule_save():
    """防抖落盘：一批注册完成后统一写一次。"""
    global _fb_save_timer
    try:
        if _fb_save_timer is not None and _fb_save_timer > time.time():
            return
        _fb_save_timer = time.time() + _FB_SAVE_DEBOUNCE
        threading.Timer(_FB_SAVE_DEBOUNCE, _fb_map_save).start()
    except Exception:
        pass


_fb_map_load()

# 图床熔断（持久化到磁盘）：失败达到阈值后进入冷却期，期间只放 1 个探测请求去试图床，
# 其余请求直接走 i.pximg.net 兜底，不再整页逐个等图床超时。
_asset_health_lock = threading.Lock()
_asset_health = {"fails": 0, "until": 0.0, "probing": False, "last_probe": 0.0}
_ASSET_HEALTH_FILE = os.path.join(_THIS_DIR, "pixiv_asset_health.json")
try:
    # 默认 3：容忍偶发 1~2 次抖动，不再「一击致命」把整页 P站卡片切到 600s 慢兜底。
    # 上游图床偶发 403/超时很常见，阈值 1 会让一次抖动拖垮整屏，和 D站「吃掉偶发抖动」的口径一致。
    _ASSET_FAIL_THRESHOLD = max(1, int(os.environ.get("LYW_PIXIV_ASSET_FAIL_THRESHOLD", "3")))
except Exception:
    _ASSET_FAIL_THRESHOLD = 3
try:
    _ASSET_COOLDOWN_SEC = max(5.0, float(os.environ.get("LYW_PIXIV_ASSET_COOLDOWN", "600")))
except Exception:
    _ASSET_COOLDOWN_SEC = 600.0
try:
    # 冷却期内允许探测的间隔：每 PROBE_INTERVAL 秒只放行 1 个半开探测，
    # 而不是整个冷却期只探一次（那样图床恢复了也要等满 600s 才切回）。
    _ASSET_PROBE_INTERVAL = max(5.0, float(os.environ.get("LYW_PIXIV_ASSET_PROBE_INTERVAL", "30")))
except Exception:
    _ASSET_PROBE_INTERVAL = 30.0


def _asset_health_load():
    try:
        with open(_ASSET_HEALTH_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict):
            _asset_health["fails"] = max(0, int(d.get("fails") or 0))
            _asset_health["until"] = float(d.get("until") or 0.0)
            _asset_health["last_probe"] = float(d.get("last_probe") or 0.0)
    except Exception:
        pass


def _asset_health_save():
    try:
        tmp = _ASSET_HEALTH_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({
                "fails": _asset_health["fails"],
                "until": _asset_health["until"],
                "last_probe": _asset_health.get("last_probe") or 0.0,
            }, f)
        os.replace(tmp, _ASSET_HEALTH_FILE)
    except Exception:
        pass


_asset_health_load()


def _pximg_urls_for_original(original_url):
    """Pixiv 原图 URL → 540 稍大 jpg + 360 缩略图 jpg（都走 i.pximg.net）。"""
    m = _PXIMG_ORIGINAL_RE.match(str(original_url or "").strip())
    if not m:
        return None
    core = m.group(1)
    return {
        "thumb": f"https://i.pximg.net/{_FB_THUMB_PREFIX}{core}_master1200.jpg",
        "master": f"https://i.pximg.net/{_FB_MASTER_PREFIX}{core}_master1200.jpg",
    }


def _normalize_asset_key(url):
    return str(url or "").split("?")[0].strip()


def register_pximg_fallback(asset_url, original_url):
    """记录 ai-img 图 ↔ Pixiv 原图 的对应关系，图床挂掉时据此兜底。"""
    pair = _pximg_urls_for_original(original_url)
    key = _normalize_asset_key(asset_url)
    if not pair or not key:
        return
    pair["orig"] = str(original_url or "").strip()   # 最后兜底：pixiv 原图地址本身
    with _fb_lock:
        _fb_map[key] = pair
        _fb_map.move_to_end(key)
        while len(_fb_map) > _FB_MAP_MAX:
            _fb_map.popitem(last=False)
        _fb_map_schedule_save()


def lookup_pximg_fallback(url):
    """查 ai-img 图对应的 pximg 兜底地址；内存里没有时按作品 ID 拉一次详情补齐。"""
    key = _normalize_asset_key(url)
    with _fb_lock:
        pair = _fb_map.get(key)
        if pair:
            return pair
    m = _ASSET_URL_RE.search(key)
    if not m:
        return None
    wid, pidx = m.group(1), int(m.group(2) or 0)
    try:
        detail = fetch_work_detail(wid)
    except Exception:
        return None
    detail_images = detail.get("images") if isinstance(detail, dict) else None
    if isinstance(detail_images, list):
        for im in detail_images:
            if isinstance(im, dict):
                register_pximg_fallback(im.get("asset_url") or "", im.get("original_url") or "")
    with _fb_lock:
        pair = _fb_map.get(key)
        if pair:
            return pair
    # 列表封面里的 _p0 是 aitag 自己的命名，Pixiv 实际文件常常从 _p1 / _p2 开始（如 153446750 是 p1..p10），
    # 详情里找不到同页号时，用详情第一张图的原图（该作品真实的第一页）兜底。
    if isinstance(detail_images, list):
        for im in detail_images:
            if isinstance(im, dict):
                orig = str(im.get("original_url") or "").strip()
                pair = _pximg_urls_for_original(orig)
                if pair:
                    pair["orig"] = orig
                    return pair
    return None


def _asset_begin_attempt():
    """是否允许本次真的去试图床。
    正常态（未熔断）允许；冷却期内每隔 _ASSET_PROBE_INTERVAL 放行 1 个半开探测，
    其余直接走 pximg 兜底。这样图床恢复后最多等一个探测间隔就切回，不必等满整个冷却期。
    """
    now = time.time()
    with _asset_health_lock:
        if _asset_health["fails"] < _ASSET_FAIL_THRESHOLD and _asset_health["until"] <= now:
            return True
        if _asset_health["until"] <= now:
            # 冷却已到期：正常态恢复，重置计数
            _asset_health["fails"] = 0
            _asset_health["until"] = 0.0
            _asset_health["probing"] = False
            return True
        # 冷却期内：每 PROBE_INTERVAL 秒只放行 1 个探测，且同时只保留 1 个在途探测
        if _asset_health.get("probing"):
            return False
        if now - float(_asset_health.get("last_probe") or 0.0) < _ASSET_PROBE_INTERVAL:
            return False
        _asset_health["probing"] = True
        _asset_health["last_probe"] = now
        return True


def _note_asset_result(ok):
    with _asset_health_lock:
        if ok:
            changed = bool(_asset_health["fails"] or _asset_health["until"] or _asset_health.get("probing"))
            _asset_health["fails"] = 0
            _asset_health["until"] = 0.0
            _asset_health["probing"] = False
            _asset_health["last_probe"] = 0.0
            if changed:
                _asset_health_save()
                logger.info("[Pixiv] 图床已恢复，切回图床取图")
            return
        _asset_health["fails"] = int(_asset_health.get("fails") or 0) + 1
        _asset_health["probing"] = False
        if _asset_health["fails"] >= _ASSET_FAIL_THRESHOLD:
            was_cooling = _asset_health["until"] > time.time()
            _asset_health["until"] = time.time() + _ASSET_COOLDOWN_SEC
            # 刚熔断时把探测时间戳设为现在，避免熔断瞬间连发探测；
            # 之后再按 PROBE_INTERVAL 每间隔放行一次半开探测。
            _asset_health["last_probe"] = time.time()
            _asset_health_save()
            if not was_cooling:
                logger.warning(
                    f"[Pixiv] 图床不可用（连续失败 {_asset_health['fails']} 次），"
                    f"{int(_ASSET_COOLDOWN_SEC)}s 内改用 i.pximg.net 兜底"
                    f"（每 {int(_ASSET_PROBE_INTERVAL)}s 探测 1 次）"
                )


def _fetch_pximg_body(url, proxy):
    headers = {"Referer": _PIXIV_REFERER, "User-Agent": _BROWSER_UA, "Accept": "image/avif,image/webp,image/*,*/*;q=0.8"}
    attempts = [proxy, None] if proxy else [None]
    last_exc = None
    for p in attempts:
        try:
            r = _img_get(url, headers, p, (4, 10))
            if r.status_code == 200 and r.content:
                return r.content, r.headers.get("Content-Type", "image/jpeg")
            # 404/403 是确定的“没有”，别再去试直连白等一轮超时
            if r.status_code in (400, 403, 404, 410):
                raise PixivError(f"pximg 返回 HTTP {r.status_code}", r.status_code)
            last_exc = PixivError(f"pximg 返回 HTTP {r.status_code}", r.status_code)
        except requests.RequestException as exc:
            last_exc = exc
    raise last_exc if isinstance(last_exc, Exception) else PixivError("下载 Pixiv 图片失败")


def fetch_media_response(url):
    """拉取图片字节。返回 (bytes, content_type, status_code)，不抛 HTTP 错误。

    ai-img 图床（aitag.win 的图片 CDN）故障时自动改用 i.pximg.net 的同作品缩略图兜底，
    避免 P站卡片整屏加载失败，也避免慢超时长期占用图片代理槽位。
    """
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    proxy = _resolve_proxy()

    if _is_pixiv_host(host):
        # Pixiv 原图：必须带 pixiv Referer；国内需走系统代理，失败再试直连
        body, ctype = _fetch_pximg_body(url, proxy)
        return body, ctype, 200

    # 图床（ai-img.*.xyz）：必须带 aitag Referer，否则 403；有代理先走代理（更快），
    # 代理连接失败才回退直连。超时收紧：单个失败请求不能在图片代理槽位上赖太久。
    headers = {"Referer": _ASSET_REFERER, "User-Agent": _BROWSER_UA, "Accept": "image/avif,image/webp,image/*,*/*;q=0.8"}
    last_exc = None

    def _try_asset():
        nonlocal last_exc
        attempts = [proxy, None] if proxy else [None]
        for p in attempts:
            try:
                r = _img_get(url, headers, p, (3, 4))
                if r.status_code in (403, 404):
                    return r.content, r.headers.get("Content-Type", "text/html"), r.status_code
                if r.status_code == 200 and r.content:
                    return r.content, r.headers.get("Content-Type", "application/octet-stream"), 200
                last_exc = PixivError(f"图床返回 HTTP {r.status_code}", r.status_code)
            except requests.RequestException as exc:
                last_exc = exc
        return None

    def _try_fallback():
        tried = set()

        def _attempt_pair(pair):
            if not pair:
                return None
            # 依次尝试：360 缩略图 → 540 缩略图 → pixiv 原图（前一个 404 时换下一个）
            for cand in (pair.get("thumb"), pair.get("master"), pair.get("orig")):
                if not cand or cand in tried:
                    continue
                tried.add(cand)
                try:
                    body, ctype = _fetch_pximg_body(cand, proxy)
                    return body, ctype, 200
                except Exception:
                    continue
            return None

        got = _attempt_pair(lookup_pximg_fallback(url))
        if got:
            return got
        # 映射里的页号在 Pixiv 上不存在（列表封面 _p0 是 aitag 自己的命名，Pixiv 实际文件常从 _p1/_p2 开始）
        # → 拉一次详情，用该作品真实第一张图的原图再兜底
        m = _ASSET_URL_RE.search(_normalize_asset_key(url))
        if m:
            try:
                detail = fetch_work_detail(m.group(1))
            except Exception:
                detail = None
            imgs = detail.get("images") if isinstance(detail, dict) else None
            if isinstance(imgs, list):
                for im in imgs:
                    if isinstance(im, dict) and im.get("original_url"):
                        orig = str(im.get("original_url") or "").strip()
                        pair = _pximg_urls_for_original(orig)
                        if pair:
                            pair["orig"] = orig
                            got = _attempt_pair(pair)
                            if got:
                                # 把修正后的映射写回缓存，后续同一张图直接命中，不再重复试 404
                                with _fb_lock:
                                    _fb_map[_normalize_asset_key(url)] = dict(pair)
                                    _fb_map_schedule_save()
                                return got
                        break
        return None

    if _asset_begin_attempt():
        got = _try_asset()
        if got and got[2] == 200:
            _note_asset_result(True)
            return got
        _note_asset_result(False)
        fb = _try_fallback()
        if fb:
            return fb
        if got and got[2] in (403, 404):
            return got
    else:
        # 冷却期：直接走 pximg 兜底，不再等图床超时
        got = _try_fallback()
        if got:
            return got
        # 兜底拿不到（比如映射缺失）时才不得已再试一次图床
        got = _try_asset()
        if got:
            if got[2] == 200:
                _note_asset_result(True)
            return got
    raise PixivError(f"下载图床图片失败：{type(last_exc).__name__ if last_exc else 'unknown'}")


# ---------------------------------------------------------------------------
# 缓存（内存 TTL + 单飞）
# ---------------------------------------------------------------------------
_cache_lock = threading.RLock()
_list_cache = OrderedDict()      # key -> (ts, payload)
_raw_list_cache = OrderedDict()  # key -> (ts, raw upstream payload)，按「上游页」缓存，不含分级
_detail_cache = OrderedDict()    # wid -> (ts, payload)
_inflight = {}                   # key -> threading.Event
_inflight_results = {}


def _cache_get(store, key, ttl):
    with _cache_lock:
        row = store.get(key)
        if not row:
            return None
        ts, payload = row
        if time.time() - ts > ttl:
            store.pop(key, None)
            return None
        store.move_to_end(key)
        return payload


def _cache_put(store, key, payload, max_entries):
    with _cache_lock:
        store[key] = (time.time(), payload)
        store.move_to_end(key)
        while len(store) > max_entries:
            store.popitem(last=False)


def _singleflight(key, fn):
    with _cache_lock:
        ev = _inflight.get(key)
        if ev is None:
            ev = threading.Event()
            _inflight[key] = ev
            owner = True
        else:
            owner = False
    if not owner:
        ev.wait(timeout=35)
        with _cache_lock:
            if key in _inflight_results:
                return _inflight_results[key]
        # 前一个请求失败/超时：自己再算一次
        return fn()
    try:
        result = fn()
        with _cache_lock:
            _inflight_results[key] = result
        return result
    finally:
        with _cache_lock:
            _inflight.pop(key, None)
        ev.set()


# ---------------------------------------------------------------------------
# 纯工具
# ---------------------------------------------------------------------------
def _as_list(value):
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return []
        try:
            parsed = json.loads(s)
            if isinstance(parsed, list):
                return parsed
            if isinstance(parsed, dict):
                return list(parsed.values())
            return [parsed]
        except Exception:
            return [x.strip() for x in s.split(",") if x.strip()]
    return []


def _clean_text(v):
    if v is None:
        return ""
    s = str(v).strip()
    if s.lower() in ("none", "null", "undefined"):
        return ""
    return s


def _loads_maybe(value):
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str):
        s = value.strip()
        if not s or s[0] not in "{[":
            return None
        try:
            return json.loads(s)
        except Exception:
            return None
    return None


def _prompt_from_parameters(text):
    """WebUI parameters 文本 → 正向提示词。"""
    s = _clean_text(text)
    if not s:
        return ""
    for marker in ("\nNegative prompt:", "Negative prompt:", "\nSteps:", "Steps:"):
        idx = s.find(marker)
        if idx > 0:
            s = s[:idx]
            break
    return s.strip()


def _looks_negative_prompt(text):
    low = (text or "").lower()
    hints = ("worst quality", "low quality", "lowres", "bad anatomy", "bad hands",
             "bad proportions", "ugly", "blurry", "watermark", "negative prompt",
             "worstquality", "lowquality", "signature", "extra digits", "missing fingers")
    return any(h in low for h in hints) and len(low) < 1200


def _looks_like_llm_instruction(text):
    """LLM 系统/扩写指令模板不是图片正文（与 MA-Loader 的过滤口径一致）。"""
    s = str(text or "").strip()
    if not s or len(s) < 80:
        return False
    head = s[:1200]
    if re.match(r"^(?:you are|you're)\s+(?:an?\s+)?(?:expert|helpful|professional|creative|senior|ai|assistant|prompt)", head, re.I):
        return True
    if re.search(r"(?:expert\s+)?prompt engineer|text-to-image models?|image[- ]generation prompt|expand the user'?s prompt|follow these rules strictly|think step by step about the request", head, re.I):
        return True
    if re.match(r"^(?:system|system prompt|instructions?)\s*:", head, re.I):
        return True
    if re.search(r"\b(?:do not add new objects|follow these rules|output a single expanded prompt|faithfulness first|practical t2i structure)\b", head, re.I):
        return True
    return False


def _looks_like_image_filename(text):
    """ComfyUI 放大工作流常把输出文件名写进 prompt_text（如 `ComfyUI temp kevjk 00001 .png`），不是提示词。"""
    s = str(text or "").strip()
    if not s or len(s) > 240 or "\n" in s or "\r" in s:
        return False
    return bool(re.search(r"[^\s\\/:*?\"<>|][^\r\n]*\.(?:png|jpe?g|webp|gif|bmp|tiff?)\s*$", s, re.I))


def _looks_like_payload(text):
    s = str(text or "").strip()
    if not s:
        return True
    if s[0] in "{[":
        return True
    if re.match(r"^\s*<lora:", s, re.I):
        return True
    if re.search(r"\.(?:safetensors|ckpt|pt|pth|bin|gguf|onnx)\b", s, re.I):
        return True
    if _looks_like_image_filename(s):
        return True
    if re.match(r"^(?:https?://|[A-Za-z]:[\\/]|/)", s):
        return True
    return False


def _pick_comfy_prompt(candidates):
    good = []
    seen = set()
    for c in candidates or []:
        if not isinstance(c, str):
            continue
        s = c.strip()
        if len(s) < 2 or s in seen:
            continue
        if _looks_like_payload(s) or _looks_negative_prompt(s) or _looks_like_llm_instruction(s):
            continue
        seen.add(s)
        good.append(s)
    if not good:
        return ""
    return max(good, key=len)


def _extract_comfy_graph_prompt(graph):
    """ComfyUI 前端/UI 格式（{nodes:[...], links:[...], definitions:...}）→ 正向提示词。

    兼容 Subgraph 实例节点：真实正文常在实例节点的 widgets_values_named.text（或
    widgets_values 第一项），而内部定义的默认文本可能已被输入连线覆盖，不能直接拿来用。
    """
    nodes = graph.get("nodes") if isinstance(graph, dict) else None
    if not isinstance(nodes, list):
        return ""

    def collect(graph_obj, depth=0):
        g_nodes = graph_obj.get("nodes") if isinstance(graph_obj, dict) else None
        if not isinstance(g_nodes, list):
            return []
        link_src = {}
        for lk in graph_obj.get("links") or []:
            if isinstance(lk, list) and len(lk) >= 5:
                link_src[str(lk[0])] = str(lk[1])
            elif isinstance(lk, dict) and lk.get("id") is not None and lk.get("origin_id") is not None:
                link_src[str(lk.get("id"))] = str(lk.get("origin_id"))
        by_id = {}
        for nd in g_nodes:
            if isinstance(nd, dict) and nd.get("id") is not None:
                by_id[str(nd.get("id"))] = nd

        def named_text(obj):
            if not isinstance(obj, dict):
                return ""
            for k in ("text", "positive_prompt", "positivePrompt", "positive", "prompt",
                      "base_prompt", "prompt_text", "positive_text", "value", "string"):
                v = obj.get(k)
                if isinstance(v, str) and v.strip():
                    return v.strip()
            for k, v in obj.items():
                ks = str(k)
                if re.search(r"neg|negative|text_\d+", ks, re.I):
                    continue
                if isinstance(v, str) and v.strip() and re.search(r"text|prompt|positive", ks, re.I):
                    return v.strip()
            return ""

        def text_of_node(nd, seen=None, dep=0):
            if not isinstance(nd, dict) or dep > 10:
                return ""
            seen = set(seen or ())
            nid = str(nd.get("id"))
            if nid in seen:
                return ""
            seen.add(nid)
            ntype = str(nd.get("type") or "")
            if re.search(r"markdown|note", ntype, re.I):
                return ""

            # 1) 文本输入若被连线，以连线来源为准（节点自身的 widgets_values 可能只是旧缓存）
            ins = nd.get("inputs") if isinstance(nd.get("inputs"), list) else []
            for it in ins:
                if not isinstance(it, dict):
                    continue
                nm = str(it.get("name") or "").lower()
                lk = it.get("link")
                if lk is not None and lk != "" and re.search(r"text|prompt|string", nm):
                    src = link_src.get(str(lk))
                    if src and src in by_id:
                        r = text_of_node(by_id[src], seen, dep + 1)
                        if r:
                            return r

            # 2) widgets_values_named（ComfyUI 新版/Subgraph 实例节点）
            r = named_text(nd.get("widgets_values_named"))
            if r:
                return r

            # 3) widgets_values（字典或数组；仅对文本类节点或 Subgraph UUID 节点取字符串）
            wv = nd.get("widgets_values")
            if isinstance(wv, dict):
                r = named_text(wv)
                if r:
                    return r
            if isinstance(wv, list):
                is_text_node = bool(re.search(r"cliptextencode|textencode|text.?encode|prompt|primitive.?string|string|text", ntype, re.I))
                is_subgraph_instance = bool(re.match(r"^[0-9a-f]{8}-[0-9a-f]{4}-", ntype, re.I))
                if is_text_node or is_subgraph_instance:
                    for v in wv:
                        if isinstance(v, str) and v.strip():
                            return v.strip()
            return ""

        out = []
        for nd in g_nodes:
            if not isinstance(nd, dict):
                continue
            if nd.get("mode") in (2, 4):      # muted / bypassed
                continue
            ntype = str(nd.get("type") or "")
            # 只有带文本特征节点 / 命名文本控件 / Subgraph 实例节点才取，避免把文件名、模型名当提示词
            has_named = isinstance(nd.get("widgets_values_named"), dict) and bool(named_text(nd.get("widgets_values_named")))
            is_candidate_node = has_named or bool(re.search(r"cliptextencode|textencode|text.?encode|prompt|primitive.?string|string|text", ntype, re.I)) or bool(re.match(r"^[0-9a-f]{8}-[0-9a-f]{4}-", ntype, re.I))
            if not is_candidate_node:
                continue
            t = text_of_node(nd)
            if t and 1 < len(t) < 20000:
                out.append(t)
        return out

    candidates = collect(graph)
    if not candidates and isinstance(graph.get("definitions"), dict):
        for sg in graph["definitions"].get("subgraphs") or []:
            if isinstance(sg, dict):
                candidates.extend(collect(sg))
    return _pick_comfy_prompt(candidates)


def _extract_comfy_api_prompt(api):
    """ComfyUI API 格式（{node_id: {class_type, inputs:{text:...}}}）→ 正向提示词。

    跟随采样器 positive 链；支持 ComfySwitchNode/PrimitiveBoolean 分支、PreviewAny 穿透、
    StringConcatenate（过滤 LLM 系统指令模板），链上取不到时再兜底扫最长正文。
    """
    if not isinstance(api, dict):
        return ""
    PLAIN_KEYS = ("k2ed_提示词", "k2ed_prompt", "base_prompt", "positive", "text", "text_g",
                  "text_l", "prompt_text", "positive_text", "value", "string", "prompt")

    def link_id(v):
        if isinstance(v, list) and len(v) >= 1 and isinstance(v[0], (str, int)):
            return str(v[0])
        return None

    def bool_of(v, seen=None, depth=0):
        if depth > 12:
            return None
        if isinstance(v, bool):
            return v
        if isinstance(v, str):
            s = v.strip().lower()
            if s in ("true", "false"):
                return s == "true"
            return None
        lid = link_id(v)
        if not lid or lid not in api:
            return None
        seen = set(seen or ())
        if lid in seen:
            return None
        seen.add(lid)
        nd = api.get(lid)
        if not isinstance(nd, dict):
            return None
        ins = nd.get("inputs") if isinstance(nd.get("inputs"), dict) else {}
        for k in ("value", "boolean", "bool", "switch"):
            if k in ins:
                r = bool_of(ins.get(k), seen, depth + 1)
                if r is not None:
                    return r
        for vv in ins.values():
            if isinstance(vv, bool):
                return vv
        return None

    def text_of(nid, seen=None, depth=0):
        if not nid or depth > 16:
            return ""
        seen = set(seen or ())
        nid = str(nid)
        if nid in seen:
            return ""
        seen.add(nid)
        nd = api.get(nid)
        if not isinstance(nd, dict):
            return ""
        ct = str(nd.get("class_type") or "")
        ins = nd.get("inputs") if isinstance(nd.get("inputs"), dict) else {}

        if re.search(r"ConditioningZeroOut", ct, re.I):
            return ""
        if re.search(r"StringConcatenate", ct, re.I):
            def side(v):
                if isinstance(v, str):
                    return v
                lid = link_id(v)
                return text_of(lid, seen, depth + 1) if lid else ""
            a, b = side(ins.get("string_a")), side(ins.get("string_b"))
            delim = ins.get("delimiter") if isinstance(ins.get("delimiter"), str) else ""
            parts = [x.strip() for x in (a, b) if isinstance(x, str) and x.strip()]
            if not parts:
                return ""
            kept = [p for p in parts if not _looks_like_llm_instruction(p)]
            return delim.join(kept if kept else parts)
        if re.match(r"^ShowText", ct, re.I):
            for k in ("text_0", "text"):
                v = ins.get(k)
                if isinstance(v, str) and v.strip():
                    return v.strip()
        # ComfySwitchNode / 开关节点：按 switch 布尔值选 on_true / on_false
        if re.search(r"Switch", ct, re.I) and ("on_true" in ins or "on_false" in ins):
            sw = bool_of(ins.get("switch"))
            pick = ins.get("on_false") if sw is False else ins.get("on_true")
            lid = link_id(pick)
            if lid:
                r = text_of(lid, seen, depth + 1)
                if r:
                    return r
            if sw is None:
                for alt in (ins.get("on_false"), ins.get("on_true")):
                    lid2 = link_id(alt)
                    if lid2:
                        r = text_of(lid2, seen, depth + 1)
                        if r:
                            return r
            return ""
        for k in PLAIN_KEYS:
            v = ins.get(k)
            if isinstance(v, str) and v.strip():
                s = v.strip()
                if _looks_like_payload(s) or _looks_like_llm_instruction(s):
                    continue
                return s
        link_keys = [k for k, v in ins.items() if link_id(v)]
        link_keys.sort(key=lambda k: 0 if re.search(r"text|prompt|cond|string", str(k), re.I) else 1)
        for k in link_keys:
            r = text_of(link_id(ins.get(k)), seen, depth + 1)
            if r:
                return r
        return ""

    candidates = []
    for nid, nd in api.items():
        if not isinstance(nd, dict):
            continue
        ct = str(nd.get("class_type") or "")
        ins = nd.get("inputs") if isinstance(nd.get("inputs"), dict) else {}
        if re.match(r"^ShowText", ct, re.I):
            for k in ("text_0", "text"):
                v = ins.get(k)
                if isinstance(v, str) and v.strip():
                    candidates.append(v.strip())
        is_sampler = bool(re.search(r"sampl", ct, re.I)) or ("positive" in ins and link_id(ins.get("positive")))
        if is_sampler and link_id(ins.get("positive")):
            t = text_of(link_id(ins.get("positive")), set(), 0)
            if t and t.strip():
                candidates.append(t.strip())
    picked = _pick_comfy_prompt(candidates)
    if picked:
        return picked
    # 兜底：采样器链取不到正文时，扫全图最长的一段可用字符串
    fallback = []
    for _nid, nd in api.items():
        if not isinstance(nd, dict):
            continue
        ins = nd.get("inputs") if isinstance(nd.get("inputs"), dict) else {}
        for v in ins.values():
            if isinstance(v, str) and len(v.strip()) >= 24:
                fallback.append(v.strip())
    return _pick_comfy_prompt(fallback)


_PROMPT_KEYS = ("prompt", "Prompt", "positive_prompt", "positivePrompt", "positive",
                "Description", "description", "text", "caption")


def _extract_prompt_obj(data, depth=0):
    if data is None or depth > 6:
        return ""
    if isinstance(data, str):
        parsed = _loads_maybe(data)
        if parsed is not None:
            return _extract_prompt_obj(parsed, depth + 1)
        return ""
    if isinstance(data, list):
        for it in data:
            r = _extract_prompt_obj(it, depth + 1)
            if r:
                return r
        return ""
    if not isinstance(data, dict):
        return ""
    # ComfyUI 前端图
    if isinstance(data.get("nodes"), list):
        r = _extract_comfy_graph_prompt(data)
        if r:
            return r
    # ComfyUI API 图
    vals = list(data.values())[:6]
    if vals and all(isinstance(v, dict) and ("class_type" in v or "inputs" in v) for v in vals):
        r = _extract_comfy_api_prompt(data)
        if r:
            return r
    # WebUI parameters
    for key in ("parameters", "Parameters"):
        v = data.get(key)
        if isinstance(v, str) and v.strip():
            r = _prompt_from_parameters(v)
            if r:
                return r
    # NovelAI / 其它：Comment 内嵌
    comment = data.get("Comment") or data.get("comment")
    if isinstance(comment, (dict, list)):
        r = _extract_prompt_obj(comment, depth + 1)
        if r:
            return r
    for key in _PROMPT_KEYS:
        v = data.get(key)
        if isinstance(v, str) and v.strip():
            s = v.strip()
            if _looks_like_image_filename(s):
                continue
            if "Negative prompt" in s or "Steps:" in s:
                return _prompt_from_parameters(s) or s
            return s
        if isinstance(v, (dict, list)):
            r = _extract_prompt_obj(v, depth + 1)
            if r:
                return r
    return ""


def extract_prompt_text(prompt_text, ai_json):
    """从作品的 prompt_text / ai_json 中提取正向提示词。"""
    txt = _clean_text(prompt_text)
    if txt and _looks_like_image_filename(txt):
        txt = ""
    if txt:
        if "Negative prompt" in txt or "Steps:" in txt:
            return _prompt_from_parameters(txt) or txt
        return txt
    if ai_json is None:
        return ""
    if isinstance(ai_json, str):
        s = ai_json.strip()
        if not s or s.lower() in ("none", "null"):
            return ""
        parsed = _loads_maybe(s)
        if parsed is None:
            return _prompt_from_parameters(s) if ("Negative prompt" in s or "Steps:" in s) else ""
        return _extract_prompt_obj(parsed)
    return _extract_prompt_obj(ai_json)


# ---------------------------------------------------------------------------
# 归一化
# ---------------------------------------------------------------------------
def _asset_url_for_raw(raw):
    base = _asset_base()
    ai_type = str(raw.get("AI_type") or raw.get("ai_type") or "SD").strip() or "SD"
    uid = str(raw.get("userId") or raw.get("userid") or raw.get("author_id") or "").strip()
    wid = str(raw.get("id") or raw.get("work_id") or "").strip()
    if not wid:
        return ""
    return f"{base}{ai_type}/{uid}/{wid}_p0.webp"


def _original_urls_for_raw(raw):
    urls = _as_list(raw.get("original_urls"))
    return [str(u) for u in urls if isinstance(u, str) and u.startswith("http")]


def _rating_from_tags(tags):
    joined = " ".join(tags)
    if "R-18G" in joined:
        return "explicit"
    if "R-18" in joined:
        return "explicit"
    if "R-15" in joined:
        return "questionable"
    return "general"


def _parse_ratings(rating):
    """把前端传来的分级参数（逗号分隔：general,questionable,explicit）解析成集合。"""
    allowed = set()
    for part in str(rating or "").split(","):
        v = part.strip().lower()
        if v in ("general", "questionable", "explicit"):
            allowed.add(v)
    return allowed


def _rating_for_post(post):
    r = str(post.get("rating") or "").strip().lower()
    if r in ("general", "questionable", "explicit"):
        return r
    tags = post.get("tags")
    if isinstance(tags, str):
        try:
            tags = json.loads(tags)
        except Exception:
            tags = [tags]
    if not isinstance(tags, list):
        tags = []
    return _rating_from_tags([str(t) for t in tags])


def _is_comfy_api_prompt(obj):
    """判断对象是不是 ComfyUI 的 API 格式工作流（{节点id: {class_type, inputs}}）。"""
    if isinstance(obj, str):
        try:
            obj = json.loads(obj)
        except Exception:
            return False
    if not isinstance(obj, dict) or not obj:
        return False
    vals = [v for v in obj.values() if isinstance(v, dict)]
    if not vals:
        return False
    hit = sum(1 for v in vals if isinstance(v.get("class_type"), str) and isinstance(v.get("inputs"), dict))
    return hit >= max(1, (len(vals) + 1) // 2)


def _is_comfy_ui_workflow(obj):
    """判断对象是不是 ComfyUI 画布保存的 UI 工作流（{nodes:[...], links:[...]}）。"""
    if isinstance(obj, str):
        try:
            obj = json.loads(obj)
        except Exception:
            return False
    if not isinstance(obj, dict):
        return False
    nodes = obj.get("nodes")
    links = obj.get("links")
    if not isinstance(nodes, list) or not nodes:
        return False
    if links is not None and not isinstance(links, list):
        return False
    return any(isinstance(n, dict) and isinstance(n.get("type"), str) for n in nodes[:10])


def _is_comfy_workflow_data(obj):
    """ComfyUI 工作流数据：API 格式（{节点id:{class_type,inputs}}）或 UI 格式（{nodes:[],links:[]}）。"""
    return bool(_is_comfy_api_prompt(obj) or _is_comfy_ui_workflow(obj))


def normalize_item(raw):
    """aitag.win 列表项 → lyw 统一 post 结构。"""
    if not isinstance(raw, dict):
        return None
    wid = str(raw.get("id") or "").strip()
    if not wid:
        return None
    tags_list = [str(t) for t in _as_list(raw.get("tags")) if str(t).strip()]
    tag_string = " ".join(tags_list)
    originals = _original_urls_for_raw(raw)
    original = originals[0] if originals else ""
    asset = _asset_url_for_raw(raw)
    # 记录 图床图 ↔ Pixiv 原图 映射（多图作品按 _p0/_p1… 逐页登记），供图床故障时兜底
    for _idx, _orig in enumerate(originals):
        _page_asset = asset if _idx == 0 else asset.replace("_p0.webp", f"_p{_idx}.webp")
        register_pximg_fallback(_page_asset, _orig)
    file_url = original or asset
    ext = "webp"
    if original:
        m = re.search(r"\.([A-Za-z0-9]+)(?:\?|$)", original)
        if m:
            ext = m.group(1).lower()
    username = str(raw.get("userName") or raw.get("username") or "").strip()
    try:
        image_count = int(raw.get("image_count") or 1)
    except Exception:
        image_count = 1
    return {
        "id": f"px_{wid}",
        "source_site": "pixiv",
        "pixiv_id": wid,
        "userId": str(raw.get("userId") or raw.get("userid") or ""),
        "username": username,
        "title": str(raw.get("title") or ""),
        "caption": str(raw.get("caption") or ""),
        "created_at": str(raw.get("create_date") or ""),
        "ai_type": str(raw.get("AI_type") or raw.get("ai_type") or ""),
        "total_view": raw.get("total_view") or 0,
        "total_bookmarks": raw.get("total_bookmarks") or 0,
        "image_count": max(1, image_count),
        "tags": tags_list,
        "pixiv_tags": tags_list,
        "tag_string": tag_string,
        "tag_string_general": tag_string,
        "tag_string_artist": username,
        "preview_file_url": asset,
        "file_url": file_url,
        "large_file_url": file_url,
        "image_url": file_url,
        "original_urls": originals,
        "image_width": 0,
        "image_height": 0,
        "md5": f"px{wid}",
        "rating": _rating_from_tags(tags_list),
        "file_ext": ext,
        "media_type": "image",
        # AI_type=ComfyUI 的作品详情里带 ComfyUI API 工作流（ai_json），卡片据此显示常驻工作流按钮
        "has_workflow": str(raw.get("AI_type") or raw.get("ai_type") or "").strip().lower() == "comfyui",
        "_pixivItem": raw,
        "_pixivPrompt": "",
        "_pixivHydrated": False,
    }


def _author_strict_matches(raw_or_post, author):
    """作者过滤：userName 子串（忽略大小写）或 userId 精确匹配。"""
    if not author:
        return True
    needle = str(author).strip().lower()
    if not needle:
        return True
    name = str(raw_or_post.get("username") or raw_or_post.get("userName") or "").strip().lower()
    uid = str(raw_or_post.get("userId") or raw_or_post.get("userid") or "").strip().lower()
    return needle in name or needle == uid


# ---------------------------------------------------------------------------
# 列表 / 详情
# ---------------------------------------------------------------------------
def _show_r18_for(allowed_ratings):
    """把本地分级筛选映射成 aitag 上游的 show_r18 参数（上游原生支持，能直接过滤掉 R-18）。

    实测：show_r18=0 时返回 60 条里 59 条是「全年龄」；不传 / show_r18=1 时 60 条里 59 条是 R-18。
    以前不传这个参数、只靠本地按标签过滤，导致「全年龄 + 最新发布」每页 60 条只剩 1~2 条。
    """
    allowed = set(allowed_ratings or ())
    if not allowed:
        return None                       # 全部分级：不限制
    if "explicit" in allowed and not (allowed - {"explicit"}):
        return "1"                        # 只要 R-18（含 R-18G）
    if "explicit" not in allowed:
        return "0"                        # 排除 R-18（全年龄 / R-15 / 非 R-18）
    return None                           # 混合包含 R-18 与其他 → 交给本地过滤


def _fetch_raw_list(api_q, sort, time_range, page, page_size=PAGE_SIZE, fresh=False, show_r18=None):
    sort = "monthly" if str(sort or "").lower() == "monthly" else "new"
    tr = str(time_range or "all").strip()
    q = str(api_q or "").strip()

    # 搜索与月榜互斥：有关键词 / 作者时强制按最新排序
    if q and sort != "new":
        sort = "new"
        if tr in ("current", "older") or re.match(r"^m\d{4}-\d{2}$", tr):
            tr = "all"

    if sort == "monthly":
        if tr == "older":
            path, params = "/api/rank/monthly/fixed", {"page": page, "page_size": page_size, "month": "older"}
        else:
            m = re.match(r"^m?(\d{4}-\d{2})$", tr)
            if m:
                path, params = "/api/rank/monthly/fixed", {"page": page, "page_size": page_size, "month": m.group(1)}
            else:
                path, params = "/api/rank/monthly/real", {"page": page, "page_size": page_size}
    else:
        if not (tr in ("all", "older") or re.match(r"^[yq]\d{4}(Q[1-4])?$", tr)):
            tr = "all"
        params = {"page": page, "page_size": page_size, "sort": "new", "time_range": tr}
        if q:
            params["q"] = q
        path = "/api/ai_works_search"

    if show_r18 is not None:
        params["show_r18"] = show_r18

    cache_key = f"{path}|{json.dumps(params, sort_keys=True, ensure_ascii=False)}"

    # 上游原始页缓存：同一页被不同分级/后续跳页重复请求时直接复用，
    # 不用每次重新等上游返回（10 分钟，与列表缓存同一档期）
    if not fresh:
        cached_raw = _cache_get(_raw_list_cache, cache_key, LIST_CACHE_TTL)
        if cached_raw is not None:
            return cached_raw

    data = _api_get(path, params)
    _cache_put(_raw_list_cache, cache_key, data, 96)
    return data


def fetch_works(q="", sort="new", time_range="all", page=1, author="", fresh=False, rating="", workflow_only=False):
    q = str(q or "").strip()
    author = str(author or "").strip()
    allowed_ratings = _parse_ratings(rating)
    rating_key = ",".join(sorted(allowed_ratings))
    # 分级交给上游原生过滤（show_r18），避免本地按标签过滤后「全年龄」页面稀疏到 1~2 条
    show_r18 = _show_r18_for(allowed_ratings)
    try:
        page = max(1, int(page or 1))
    except Exception:
        page = 1
    api_q = f"{author} {q}".strip() if author else q
    sort = "monthly" if str(sort or "").lower() == "monthly" else "new"
    time_range = str(time_range or "all").strip() or "all"

    cache_key = f"{api_q}|{sort}|{time_range}|{page}|{author.lower()}|{rating_key}|wf{1 if workflow_only else 0}"
    if not fresh:
        cached = _cache_get(_list_cache, cache_key, LIST_CACHE_TTL)
        if cached is not None:
            return cached

    # 分级筛选后一页常常只剩 1~2 条（尤其「最新发布」+ 全年龄），前端逐页串行补页会空转十几秒。
    # 这里在后端把当前页之后的若干上游页并发抓回来聚合，直到凑够一屏（>=20 条）或到翻页上限。
    agg_min_items = 20
    agg_max_pages = 12
    agg_workers = 4

    def work():
        def _fetch_raw_for_page(p, fresh_p):
            """取一页上游原始数据。

            「全部」不能直接不传 show_r18：上游默认偏向 R-18（实测约 59/60 是 R-18），
            会出现「全部」里只有 R-18、没有全年龄卡片。这里分别取 show_r18=0 和 show_r18=1
            再交替合并，保证两种分级都出现。
            """
            if not allowed_ratings:
                d0 = _fetch_raw_list(api_q, sort, time_range, p, PAGE_SIZE, fresh_p, "0")
                d1 = _fetch_raw_list(api_q, sort, time_range, p, PAGE_SIZE, fresh_p, "1")
                items0 = d0.get("items") if isinstance(d0, dict) and isinstance(d0.get("items"), list) else []
                items1 = d1.get("items") if isinstance(d1, dict) and isinstance(d1.get("items"), list) else []
                merged = []
                seen = set()
                for i in range(max(len(items0), len(items1))):
                    pair = []
                    if i < len(items0):
                        pair.append(items0[i])
                    if i < len(items1):
                        pair.append(items1[i])
                    for raw in pair:
                        if not isinstance(raw, dict):
                            continue
                        rid = str(raw.get("id") or "").strip()
                        if rid and rid in seen:
                            continue
                        if rid:
                            seen.add(rid)
                        merged.append(raw)
                merged = merged[:PAGE_SIZE]
                try:
                    t0 = int(d0.get("total") or 0) if isinstance(d0, dict) else 0
                except Exception:
                    t0 = 0
                try:
                    t1 = int(d1.get("total") or 0) if isinstance(d1, dict) else 0
                except Exception:
                    t1 = 0
                return {"items": merged, "total": max(t0, t1)}
            return _fetch_raw_list(api_q, sort, time_range, p, PAGE_SIZE, fresh_p, show_r18)

        def _filter_page(data):
            raw_items = data.get("items") if isinstance(data, dict) else []
            if not isinstance(raw_items, list):
                raw_items = []
            p_total = 0
            try:
                p_total = int(data.get("total") or 0)
            except Exception:
                p_total = 0
            p_posts = []
            for raw in raw_items:
                if not isinstance(raw, dict):
                    continue
                if author and not _author_strict_matches(raw, author):
                    continue
                post = normalize_item(raw)
                if post:
                    if allowed_ratings and post.get("rating") not in allowed_ratings:
                        continue
                    # P站「工作流」模式：只保留带可加载 ComfyUI 工作流的作品（AI_type=ComfyUI）
                    if workflow_only and not post.get("has_workflow"):
                        continue
                    p_posts.append(post)
            return raw_items, p_posts, p_total

        posts = []
        raw_count = 0
        total = 0
        last_page = page
        pages_done = 0
        total_pages_est = 0
        exhausted = False
        next_cursor = page

        while (not exhausted) and len(posts) < agg_min_items and pages_done < agg_max_pages:
            batch = [next_cursor + i for i in range(min(agg_workers, agg_max_pages - pages_done))]
            results = {}
            with ThreadPoolExecutor(max_workers=len(batch)) as ex:
                futs = {
                    ex.submit(lambda p=p, fresh_p=bool(fresh and p == page): _fetch_raw_for_page(p, fresh_p)): p
                    for p in batch
                }
                for fut, p in futs.items():
                    try:
                        results[p] = _filter_page(fut.result())
                    except Exception:
                        # 首页（用户正在等的那页）失败要原样抛出；后续补页失败就当到头，别把已拿到的丢掉
                        if p == page and pages_done == 0:
                            raise
                        results[p] = None
            progressed = False
            for p in batch:
                got = results.get(p)
                if got is None:
                    exhausted = True
                    break
                p_raw, p_posts, p_total = got
                pages_done += 1
                last_page = p
                raw_count = len(p_raw)
                if p_total:
                    total = p_total
                    total_pages_est = (total + PAGE_SIZE - 1) // PAGE_SIZE
                if p_posts:
                    posts.extend(p_posts)
                progressed = True
                if not p_raw or (total_pages_est > 0 and p >= total_pages_est) \
                        or (total_pages_est == 0 and len(p_raw) < PAGE_SIZE):
                    exhausted = True
                    break
                if len(posts) >= agg_min_items:
                    break
            if not progressed:
                break
            next_cursor = last_page + 1

        total_pages = 0
        if total > 0:
            total_pages = (total + PAGE_SIZE - 1) // PAGE_SIZE
        if pages_done > 1:
            logger.info(
                f"[Pixiv] 分级聚合: 请求页={page} → 覆盖到第{last_page}页, 共翻{pages_done}页, 得{len(posts)}条"
            )
        payload = {
            "items": posts,
            "raw_count": raw_count,
            "rating": rating_key,
            "total": total,
            "page": last_page,
            "next_page": last_page + 1,
            "page_size": PAGE_SIZE,
            "totalPages": total_pages,
            "sort": "new" if api_q else sort,
            "time_range": time_range,
        }
        _cache_put(_list_cache, cache_key, payload, 48)
        return payload

    return _singleflight(f"list:{cache_key}", work)


def fetch_work_detail(work_id):
    wid = re.sub(r"[^0-9A-Za-z_]", "", str(work_id or ""))
    wid = wid[3:] if wid.startswith("px_") else wid
    if not wid:
        raise PixivError("缺少作品 ID")
    cached = _cache_get(_detail_cache, wid, DETAIL_CACHE_TTL)
    if cached is not None:
        return cached

    def work():
        data = _api_get(f"/api/work/{urllib.parse.quote(wid)}")
        if not isinstance(data, dict):
            raise PixivError("详情响应格式不正确")
        w = data.get("work") if isinstance(data.get("work"), dict) else {}
        raw_images = data.get("images") if isinstance(data.get("images"), list) else []
        originals = _as_list(w.get("original_urls"))
        originals = [str(u) for u in originals if isinstance(u, str)]
        base = _asset_base()
        images = []
        prompts = []
        for idx, im in enumerate(raw_images):
            if not isinstance(im, dict):
                continue
            image_path = str(im.get("image_path") or "").lstrip("/")
            asset = (base + image_path) if image_path else ""
            fname = str(im.get("file_name") or "")
            m = re.search(r"_p(\d+)$", fname) or re.search(r"_p(\d+)_", fname)
            oidx = int(m.group(1)) if m else idx
            original = originals[oidx] if 0 <= oidx < len(originals) else ""
            register_pximg_fallback(asset, original)
            prompt = extract_prompt_text(im.get("prompt_text"), im.get("ai_json"))
            if not prompt and not any(x.get("prompt") for x in images):
                # 部分作品提示词挂在作品级 json 字段上
                prompt = extract_prompt_text("", w.get("json"))
            _ai_raw = im.get("ai_json") if isinstance(im.get("ai_json"), (str, dict)) else ""
            _ai_is_wf = _is_comfy_workflow_data(_ai_raw) if _ai_raw else False
            images.append({
                "index": idx,
                "image_path": image_path,
                "asset_url": asset,
                "original_url": original or asset,
                "prompt": prompt or "",
                "prompt_text": _clean_text(im.get("prompt_text")),
                "ai_json": _ai_raw,
                "is_comfy_workflow": _ai_is_wf,
                "model": str(im.get("model") or ""),
                "image_type": str(im.get("image_type") or ""),
                "file_name": fname,
            })
            if prompt:
                prompts.append(prompt)
        first = images[0] if images else {}
        prompt0 = prompts[0] if prompts else ""
        for p in prompts:
            if p:
                prompt0 = p
                break
        file_url = first.get("original_url") or first.get("asset_url") or ""
        ext = "webp"
        if file_url:
            em = re.search(r"\.([A-Za-z0-9]+)(?:\?|$)", file_url)
            if em:
                ext = em.group(1).lower()
        detail = {
            "id": f"px_{wid}",
            "pixiv_id": wid,
            "source_site": "pixiv",
            "title": str(w.get("title") or ""),
            "username": str(w.get("userName") or w.get("username") or ""),
            "ai_type": str(w.get("AI_type") or w.get("ai_type") or ""),
            "created_at": str(w.get("create_date") or ""),
            "tags": [str(t) for t in _as_list(w.get("tags")) if str(t).strip()],
            "total_view": w.get("total_view") or 0,
            "total_bookmarks": w.get("total_bookmarks") or 0,
            "image_count": max(1, len(images) or int(w.get("image_count") or 1)),
            "prompt": prompt0,
            "prompts": prompts,
            "images": images,
            # 第一张带 ComfyUI API 工作流的图（ai_json）；没有则为空
            "has_workflow": any(bool(im.get("is_comfy_workflow")) for im in images),
            "workflow": next((im.get("ai_json") for im in images if im.get("is_comfy_workflow")), ""),
            "original_url": first.get("original_url") or "",
            "file_url": file_url,
            "large_file_url": file_url,
            "image_url": file_url,
            "file_ext": ext,
        }
        _cache_put(_detail_cache, wid, detail, 160)
        return detail

    return _singleflight(f"detail:{wid}", work)


# ---------------------------------------------------------------------------
# 本地收藏（py/malora_gallery/pixiv_favorites.json）
# ---------------------------------------------------------------------------
_fav_lock = threading.RLock()


def _fav_read():
    try:
        with open(_FAV_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get("items"), dict):
            return data
    except Exception:
        pass
    return {"version": 0, "items": {}}


def _fav_write(data):
    try:
        tmp = _FAV_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, _FAV_FILE)
        return True
    except Exception as exc:
        logger.error(f"[Pixiv] 收藏写入失败: {exc}")
        return False


def _fav_version(data):
    try:
        mtime = int(os.path.getmtime(_FAV_FILE) * 1000)
    except Exception:
        mtime = 0
    return f"pixiv-{len(data.get('items') or {})}-{int(data.get('version') or 0)}-{mtime}"


def favorites_all():
    with _fav_lock:
        data = _fav_read()
        return data.get("items") or {}


def favorites_version():
    with _fav_lock:
        return _fav_version(_fav_read())


# ---------------------------------------------------------------------------
# Pixiv 官方云端收藏同步（网页版 PHPSESSID Cookie + x-csrf-token）
# ---------------------------------------------------------------------------
_PIXIV_WEB_BASE = "https://www.pixiv.net"
_PIXIV_CTX_TTL = 600          # token / userId 缓存 10 分钟
_cloud_ctx_lock = threading.Lock()
_cloud_ctx_cache = {"cookie": "", "ctx": None, "ts": 0.0}


def _cloud_config():
    """读取 P站云端收藏配置：返回 (phpsessid, private_bookmark)。默认公开收藏。"""
    try:
        from . import danbooru_gallery as _dg
        s = _dg.load_settings()
        return str(s.get("pixiv_phpsessid") or "").strip(), bool(s.get("pixiv_bookmark_private", False))
    except Exception:
        return "", False


def _cloud_save_config(phpsessid, private):
    try:
        from . import danbooru_gallery as _dg
        s = _dg.load_settings()
        s["pixiv_phpsessid"] = str(phpsessid or "").strip()
        s["pixiv_bookmark_private"] = bool(private)
        return bool(_dg.save_settings(s))
    except Exception as exc:
        logger.error(f"[Pixiv] 保存云端收藏配置失败: {exc}")
        return False


def _pixiv_web_request(method, url, cookie="", token=None, params=None, body=None,
                       content_type=None, accept="application/json, text/plain, */*",
                       timeout=(8, 20)):
    headers = {
        "User-Agent": _BROWSER_UA,
        "Referer": "https://www.pixiv.net/",
        "Origin": "https://www.pixiv.net",
        "Accept": accept,
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    if token:
        headers["X-CSRF-TOKEN"] = token
    if content_type:
        headers["Content-Type"] = content_type
    cookies = {"PHPSESSID": cookie} if cookie else None
    proxy = _resolve_proxy()
    attempts = [proxy, None] if proxy else [None]
    last_exc = None
    for p in attempts:
        try:
            return _session(False).request(
                method, url, headers=headers, cookies=cookies,
                params=params, data=body, proxies=_proxies(p), timeout=timeout,
            )
        except (requests.ConnectionError, requests.Timeout, requests.SSLError) as exc:
            last_exc = exc
            _reset_session(False)
    raise PixivError(f"无法连接 Pixiv：{type(last_exc).__name__ if last_exc else '网络错误'}")


def _parse_pixiv_web_ctx(html_text):
    token = ""
    uid = ""
    uname = ""
    # 旧版页面：<meta name="global-data" content='{"token":"...","userData":{"self":{...}}}'>
    for tag in re.findall(r"<meta\b[^>]*>", html_text or "", re.I):
        if "global-data" not in tag:
            continue
        m = re.search(r"content\s*=\s*(?:\"([^\"]*)\"|'([^']*)')", tag, re.I)
        if not m:
            continue
        raw = m.group(1) if m.group(1) is not None else m.group(2)
        try:
            gj = json.loads(_html.unescape(raw or ""))
            if isinstance(gj, dict):
                token = token or str(gj.get("token") or "")
                self_data = ((gj.get("userData") or {}).get("self") or {}) if isinstance(gj.get("userData"), dict) else {}
                if isinstance(self_data, dict):
                    uid = uid or str(self_data.get("userId") or self_data.get("id") or self_data.get("pixivId") or "")
                    uname = uname or str(self_data.get("name") or self_data.get("userName") or "")
        except Exception:
            pass
    # 当前页面：<script id="__NEXT_DATA__"> → serverSerializedPreloadedState
    m = re.search(r'<script[^>]*id=["\']__NEXT_DATA__["\'][^>]*>(.*?)</script>', html_text or "", re.S | re.I)
    if m:
        try:
            nd = json.loads(m.group(1))
            pp = ((nd.get("props") or {}).get("pageProps") or {}) if isinstance(nd, dict) else {}
            raw_state = pp.get("serverSerializedPreloadedState")
            state = json.loads(raw_state) if isinstance(raw_state, str) else (raw_state if isinstance(raw_state, dict) else {})
            if isinstance(state, dict):
                api = state.get("api") or {}
                token = token or str(api.get("token") or "")
                ud = state.get("userData") or {}
                self_data = (ud.get("self") or {}) if isinstance(ud, dict) else {}
                if isinstance(self_data, dict):
                    uid = uid or str(self_data.get("userId") or self_data.get("id") or self_data.get("pixivId") or "")
                    uname = uname or str(self_data.get("name") or self_data.get("userName") or "")
            token = token or str(pp.get("token") or "")
        except Exception:
            pass
    # 兜底正则：不同版本文案/结构有微调时仍能拿到 token 和当前用户
    if not token:
        mt = re.search(r'"token"\s*:\s*"([^"]{8,})"', html_text or "")
        if mt:
            token = mt.group(1)
    if not uid:
        mu = re.search(r'"self"\s*:\s*\{[^{}]*?"(?:userId|pixivId|id)"\s*:\s*"?(\d+)', html_text or "")
        if mu:
            uid = mu.group(1)
    if not uname:
        mn = re.search(r'"self"\s*:\s*\{[^{}]*?"name"\s*:\s*"([^"]*)"', html_text or "")
        if mn:
            uname = _html.unescape(mn.group(1))
    return {"token": token, "userId": uid, "userName": uname}


def _get_pixiv_ctx(cookie=None, force=False):
    cookie = (cookie if cookie is not None else _cloud_config()[0] or "").strip()
    if not cookie:
        raise PixivError("未配置 Pixiv PHPSESSID，请先在设置 → 站源 → P站填入登录 Cookie", 401)
    now = time.time()
    with _cloud_ctx_lock:
        if (not force and _cloud_ctx_cache["ctx"] and _cloud_ctx_cache["cookie"] == cookie
                and now - float(_cloud_ctx_cache["ts"] or 0) < _PIXIV_CTX_TTL):
            return dict(_cloud_ctx_cache["ctx"])
    resp = _pixiv_web_request("GET", _PIXIV_WEB_BASE + "/", cookie=cookie,
                              accept="text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                              timeout=(8, 20))
    if resp.status_code != 200:
        raise PixivError(f"Pixiv 页面返回 HTTP {resp.status_code}，登录态可能已失效", resp.status_code)
    ctx = _parse_pixiv_web_ctx(resp.text)
    if not ctx["token"]:
        raise PixivError("Pixiv 登录态无效（未找到 CSRF token），请重新复制 www.pixiv.net 的 PHPSESSID Cookie", 401)
    if not ctx["userId"]:
        try:
            r2 = _pixiv_web_request("GET", _PIXIV_WEB_BASE + "/ajax/user/self", cookie=cookie, timeout=(6, 15))
            if r2.status_code == 200:
                j2 = r2.json()
                body = j2.get("body") if isinstance(j2, dict) else None
                if isinstance(body, dict):
                    ctx["userId"] = str(body.get("userId") or body.get("id") or ctx["userId"] or "")
                    ctx["userName"] = str(body.get("name") or body.get("userName") or ctx["userName"] or "")
        except Exception:
            pass
    if not ctx["userId"]:
        raise PixivError("已读取 Pixiv 登录态但无法获取用户 ID，请重新登录 Pixiv 后更新 PHPSESSID", 401)
    ctx["cookie"] = cookie
    with _cloud_ctx_lock:
        _cloud_ctx_cache.update({"cookie": cookie, "ctx": dict(ctx), "ts": time.time()})
    return ctx


def _pixiv_ajax(ctx, method, path, params=None, json_body=None, form_body=None):
    body = None
    ctype = None
    if json_body is not None:
        body = json.dumps(json_body, ensure_ascii=False)
        ctype = "application/json"
    elif form_body is not None:
        body = urllib.parse.urlencode(form_body)
        ctype = "application/x-www-form-urlencoded"
    resp = _pixiv_web_request(method, _PIXIV_WEB_BASE + path, cookie=ctx.get("cookie", ""),
                              token=ctx.get("token", ""), params=params, body=body,
                              content_type=ctype, timeout=(8, 20))
    try:
        data = resp.json()
    except Exception:
        if resp.status_code >= 400:
            raise PixivError(f"Pixiv 接口返回 HTTP {resp.status_code}", resp.status_code)
        if not (resp.text or "").strip():
            return {}
        raise PixivError("Pixiv 接口返回了无法解析的内容", resp.status_code)
    if resp.status_code >= 400 or (isinstance(data, dict) and data.get("error")):
        msg = ""
        if isinstance(data, dict):
            msg = str(data.get("message") or data.get("error") or "")
        raise PixivError(msg or f"Pixiv 接口返回 HTTP {resp.status_code}", resp.status_code)
    return data if isinstance(data, dict) else {}


def _pixiv_cloud_call(fn):
    ctx = _get_pixiv_ctx()
    try:
        return fn(ctx)
    except PixivError as exc:
        if getattr(exc, "status", None) in (400, 401, 403):
            try:
                ctx2 = _get_pixiv_ctx(force=True)
                return fn(ctx2)
            except PixivError:
                pass
        raise


def _pixiv_bookmark_add(wid, private=True):
    wid_int = int(str(wid).strip())
    def _do(ctx):
        try:
            _pixiv_ajax(ctx, "POST", "/ajax/illusts/bookmarks/add", json_body={
                "illust_id": wid_int,
                "restrict": 1 if private else 0,
                "comment": "",
                "tags": [],
            })
        except PixivError as exc:
            msg = str(exc)
            low = msg.lower()
            if "既に" in msg or "登録済" in msg or "already" in low or "bookmarked" in low:
                return {"already": True}
            raise
        return {"added": True}
    return _pixiv_cloud_call(_do)


def _pixiv_bookmark_remove(wid):
    wid = str(wid).strip()
    def _do(ctx):
        j = _pixiv_ajax(ctx, "GET", f"/ajax/illust/{wid}", params={"full": "1"})
        body = j.get("body") or {}
        bd = body.get("bookmarkData") if isinstance(body, dict) else None
        if not isinstance(bd, dict) or not bd.get("id"):
            return {"already": True}
        bid = str(bd.get("id"))
        try:
            _pixiv_ajax(ctx, "POST", "/ajax/illusts/bookmarks/delete", form_body={"bookmark_id": bid})
        except PixivError as exc:
            if getattr(exc, "status", None) in (404, 405):
                _pixiv_ajax(ctx, "POST", f"/ajax/illust/{wid}/bookmark/delete", form_body={"illust_id": wid})
            else:
                raise
        return {"deleted": True}
    return _pixiv_cloud_call(_do)


def _pixiv_bookmark_preview_url(work):
    """把 Pixiv 书签返回的缩略图地址改成 540 非裁切预览图。"""
    url = str(work.get("url") or "").strip()
    if url.startswith("//"):
        url = "https:" + url
    if url.startswith("/"):
        url = "https://i.pximg.net" + url
    m = re.search(r"https?://i\.pximg\.net/(?:c/[^/]+/)?(?:img-master|custom-thumb)/(img/.+?)_(?:square1200|custom1200|master1200)(\.[A-Za-z0-9]+)", url)
    if m:
        return f"https://i.pximg.net/{_FB_MASTER_PREFIX}{m.group(1)}_master1200{m.group(2)}"
    return url


def _pixiv_bookmark_original_url(preview_url):
    m = re.search(r"https?://i\.pximg\.net/(?:c/[^/]+/)?(?:img-master|img-original)/(img/.+?)_master1200(\.[A-Za-z0-9]+)", str(preview_url or ""))
    if not m:
        return ""
    return f"https://i.pximg.net/img-original/{m.group(1)}{m.group(2)}"


def _bookmark_work_to_post(work):
    if not isinstance(work, dict):
        return None
    wid = str(work.get("id") or "").strip()
    if not wid:
        return None
    preview = _pixiv_bookmark_preview_url(work)
    original = _pixiv_bookmark_original_url(preview)
    tags = [str(t) for t in (work.get("tags") if isinstance(work.get("tags"), list) else []) if str(t).strip()]
    x_restrict = work.get("xRestrict")
    try:
        x_restrict = int(x_restrict)
    except Exception:
        x_restrict = 0
    rating = "explicit" if x_restrict in (1, 2) else _rating_from_tags(tags)
    ext = "jpg"
    m = re.search(r"\.([A-Za-z0-9]+)(?:\?|$)", preview)
    if m:
        ext = m.group(1).lower()
    uid = str(work.get("userId") or "")
    uname = str(work.get("userName") or "")
    try:
        width = int(work.get("width") or 0)
        height = int(work.get("height") or 0)
    except Exception:
        width, height = 0, 0
    post = {
        "id": f"px_{wid}",
        "source_site": "pixiv",
        "pixiv_id": wid,
        "userId": uid,
        "username": uname,
        "title": str(work.get("title") or ""),
        "caption": "",
        "created_at": str(work.get("createDate") or ""),
        "ai_type": "",
        "total_view": 0,
        "total_bookmarks": 0,
        "image_count": max(1, int(work.get("pageCount") or 1)),
        "tags": tags,
        "pixiv_tags": tags,
        "tag_string": " ".join(tags),
        "tag_string_general": " ".join(tags),
        "tag_string_artist": uname,
        "preview_file_url": preview,
        "file_url": original or preview,
        "large_file_url": original or preview,
        "image_url": original or preview,
        "original_urls": [original] if original else [],
        "image_width": width,
        "image_height": height,
        "md5": f"px{wid}",
        "rating": rating,
        "file_ext": ext,
        "media_type": "image",
        "_pixivPrompt": "",
        "_pixivHydrated": False,
        "_pixivCloud": True,
    }
    return post


def _pixiv_fetch_bookmark_works(ctx, uid):
    works = []
    seen = set()
    for rest in ("show", "hide"):
        offset = 0
        limit = 48
        for _page in range(120):
            try:
                j = _pixiv_ajax(ctx, "GET", f"/ajax/user/{uid}/illusts/bookmarks",
                                params={"tag": "", "offset": offset, "limit": limit, "rest": rest})
            except PixivError:
                break
            body = j.get("body") or {}
            items = body.get("works") if isinstance(body, dict) else None
            if not isinstance(items, list) or not items:
                break
            for w in items:
                if not isinstance(w, dict) or w.get("isAdContainer"):
                    continue
                wid = str(w.get("id") or "").strip()
                if not wid or wid in seen:
                    continue
                seen.add(wid)
                works.append(w)
            try:
                total = int(body.get("total") or 0)
            except Exception:
                total = 0
            offset += len(items)
            if total and offset >= total:
                break
            if len(items) < limit:
                break
            time.sleep(0.12)
    return works


# ---------------------------------------------------------------------------
# Pixiv 官方 OAuth 授权登录（PKCE + 默认浏览器 + pixiv:// 回调桥）
# ---------------------------------------------------------------------------
_PIXIV_OAUTH_CLIENT_ID = os.environ.get("LYW_PIXIV_OAUTH_CLIENT_ID", "").strip()
_PIXIV_OAUTH_CLIENT_SECRET = os.environ.get("LYW_PIXIV_OAUTH_CLIENT_SECRET", "").strip()
_OAUTH_APP_NOTICE = (
    "Pixiv OAuth 登录和刷新需要应用配置。请设置 LYW_PIXIV_OAUTH_CLIENT_ID 与 "
    "LYW_PIXIV_OAUTH_CLIENT_SECRET 后重启 ComfyUI。其他站点和现有可用的登录方式不受影响。"
)


def _require_pixiv_oauth_client():
    if not (_PIXIV_OAUTH_CLIENT_ID and _PIXIV_OAUTH_CLIENT_SECRET):
        raise PixivError(_OAUTH_APP_NOTICE, 400)


_PIXIV_OAUTH_LOGIN_URL = "https://app-api.pixiv.net/web/v1/login"
_PIXIV_OAUTH_REDIRECT_URI = "https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback"
_PIXIV_OAUTH_TOKEN_URL = "https://oauth.secure.pixiv.net/auth/token"
_PIXIV_APP_API = "https://app-api.pixiv.net"
_PIXIV_APP_UA = "PixivAndroidApp/5.0.234 (Android 11; Pixel 5)"
_oauth_lock = threading.RLock()
_oauth_state_lock = threading.Lock()
_oauth_pending = {"verifier": "", "ts": 0.0, "base": ""}
_oauth_last = {"ok": False, "error": "", "ts": 0.0}
_oauth_registered = False


def _oauth_read():
    try:
        from . import danbooru_gallery as _dg
        s = _dg.load_settings()
    except Exception:
        s = {}
    return {
        "refresh_token": str(s.get("pixiv_oauth_refresh_token") or "").strip(),
        "access_token": str(s.get("pixiv_oauth_access_token") or "").strip(),
        "expires_at": float(s.get("pixiv_oauth_expires_at") or 0.0),
        "user_id": str(s.get("pixiv_oauth_user_id") or "").strip(),
        "user_name": str(s.get("pixiv_oauth_user_name") or "").strip(),
    }


def _oauth_write(refresh_token=None, access_token=None, expires_at=None, user_id=None, user_name=None):
    try:
        from . import danbooru_gallery as _dg
        s = _dg.load_settings()
        if refresh_token is not None:
            s["pixiv_oauth_refresh_token"] = str(refresh_token or "").strip()
        if access_token is not None:
            s["pixiv_oauth_access_token"] = str(access_token or "").strip()
        if expires_at is not None:
            s["pixiv_oauth_expires_at"] = float(expires_at or 0.0)
        if user_id is not None:
            s["pixiv_oauth_user_id"] = str(user_id or "").strip()
        if user_name is not None:
            s["pixiv_oauth_user_name"] = str(user_name or "").strip()
        return bool(_dg.save_settings(s))
    except Exception as exc:
        logger.error(f"[Pixiv] 保存 OAuth 令牌失败: {exc}")
        return False


def _pixiv_app_http(method, url, headers=None, params=None, data=None, timeout=(8, 20)):
    h = {
        "User-Agent": _PIXIV_APP_UA,
        "App-OS": "android",
        "App-OS-Version": "11",
        "App-Version": "5.0.234",
        "Accept-Language": "zh-CN",
        "Accept": "application/json",
    }
    if headers:
        h.update(headers)
    proxy = _resolve_proxy()
    attempts = [proxy, None] if proxy else [None]
    last_exc = None
    for p in attempts:
        try:
            return _session(False).request(
                method, url, headers=h, params=params, data=data,
                proxies=_proxies(p), timeout=timeout,
            )
        except (requests.ConnectionError, requests.Timeout, requests.SSLError) as exc:
            last_exc = exc
            _reset_session(False)
    raise PixivError(f"无法连接 Pixiv：{type(last_exc).__name__ if last_exc else '网络错误'}")


def _pixiv_app_error_text(resp):
    try:
        j = resp.json()
        if isinstance(j, dict):
            errs = j.get("errors")
            if isinstance(errs, dict) and errs:
                return "; ".join(str(v) for v in errs.values())
            return str(j.get("user_message") or j.get("message") or j.get("error") or f"HTTP {resp.status_code}")
    except Exception:
        pass
    return f"Pixiv 接口返回 HTTP {resp.status_code}"


def _pixiv_app_ajax(method, path, token=None, params=None, data=None):
    headers = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    resp = _pixiv_app_http(method, _PIXIV_APP_API + path, headers=headers, params=params, data=data)
    if resp.status_code >= 400:
        raise PixivError(_pixiv_app_error_text(resp), resp.status_code)
    try:
        j = resp.json()
    except Exception:
        if not (resp.text or "").strip():
            return {}
        raise PixivError("Pixiv 接口返回了无法解析的内容", resp.status_code)
    if isinstance(j, dict) and j.get("error"):
        raise PixivError(str(j.get("user_message") or j.get("message") or "Pixiv 接口错误"), resp.status_code)
    return j if isinstance(j, dict) else {}


def _pixiv_oauth_refresh(force=False):
    with _oauth_lock:
        st = _oauth_read()
        rt = st["refresh_token"]
        if not rt:
            raise PixivError("尚未授权 Pixiv 账号，请点击「一键授权登录 Pixiv」", 401)
        now = time.time()
        if not force and st["access_token"] and st["expires_at"] > now + 120:
            return st["access_token"], st["user_id"], st["user_name"]
        _require_pixiv_oauth_client()
        resp = _pixiv_app_http(
            "POST", _PIXIV_OAUTH_TOKEN_URL,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            data={
                "client_id": _PIXIV_OAUTH_CLIENT_ID,
                "client_secret": _PIXIV_OAUTH_CLIENT_SECRET,
                "grant_type": "refresh_token",
                "refresh_token": rt,
                "include_policy": "true",
                "get_secure_url": "true",
            },
            timeout=(8, 20),
        )
        if resp.status_code != 200:
            msg = _pixiv_app_error_text(resp)
            if resp.status_code in (400, 401) or "invalid_grant" in msg.lower():
                _oauth_write(refresh_token="", access_token="", expires_at=0.0)
                raise PixivError("Pixiv 授权已失效，请重新点击「一键授权登录 Pixiv」", 401)
            raise PixivError(f"刷新 Pixiv 授权失败：{msg}", resp.status_code)
        j = resp.json()
        at = str(j.get("access_token") or "")
        new_rt = str(j.get("refresh_token") or rt)
        try:
            expires_in = int(j.get("expires_in") or 3600)
        except Exception:
            expires_in = 3600
        user = j.get("user") if isinstance(j.get("user"), dict) else {}
        uid = str(user.get("id") or st["user_id"] or "")
        uname = str(user.get("name") or user.get("account") or st["user_name"] or "")
        if not at:
            raise PixivError("Pixiv 未返回 access_token", 502)
        _oauth_write(refresh_token=new_rt, access_token=at, expires_at=now + expires_in, user_id=uid, user_name=uname)
        return at, uid, uname


def _oauth_extract_code(raw):
    raw = str(raw or "").strip()
    if not raw:
        return ""
    if raw.startswith("{") and raw.endswith("}"):
        try:
            d = json.loads(raw)
            if isinstance(d, dict):
                raw = str(d.get("code") or d.get("url") or "").strip()
        except Exception:
            pass
    if raw.startswith("http") or raw.startswith("pixiv://") or "code=" in raw:
        try:
            parsed = urllib.parse.urlparse(raw)
            qs = urllib.parse.parse_qs(parsed.query or raw.split("?", 1)[-1])
            if qs.get("code"):
                return str(qs["code"][0]).strip()
            if parsed.fragment and "code=" in parsed.fragment:
                qs2 = urllib.parse.parse_qs(parsed.fragment.split("?", 1)[-1])
                if qs2.get("code"):
                    return str(qs2["code"][0]).strip()
        except Exception:
            pass
        return ""
    if re.fullmatch(r"[A-Za-z0-9_~.\-]{6,}", raw):
        return raw
    return ""


def _register_pixiv_protocol(callback_base):
    """临时注册 HKCU\\Software\\Classes\\pixiv，让默认浏览器把 pixiv:// 回调交给本地桥脚本。"""
    global _oauth_registered
    if os.name != "nt":
        return False
    try:
        import winreg
        base = str(callback_base or "").strip().rstrip("/")
        if not re.match(r"^https?://[A-Za-z0-9_.\-]+(?::\d+)?(?:/[A-Za-z0-9_.\-/]*)?$", base):
            base = "http://127.0.0.1:8188"
        callback_url = base + "/malora_gallery/pixiv/oauth/callback"
        script = os.path.join(_THIS_DIR, "pixiv_oauth_bridge.py")
        exe = sys.executable
        pythonw = os.path.join(os.path.dirname(exe), "pythonw.exe")
        if os.path.isfile(pythonw):
            exe = pythonw
        cmd = f'"{exe}" "{script}" "{callback_url}" "%1"'
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\Classes\pixiv") as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, "URL:Pixiv OAuth Protocol")
            winreg.SetValueEx(k, "URL Protocol", 0, winreg.REG_SZ, "")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\Classes\pixiv\shell\open\command") as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, cmd)
        _oauth_registered = True
        return True
    except Exception as exc:
        logger.debug(f"[Pixiv] 注册 pixiv:// 协议处理器失败: {exc}")
        return False


def _unregister_pixiv_protocol():
    global _oauth_registered
    if not _oauth_registered or os.name != "nt":
        return
    _oauth_registered = False
    try:
        import winreg
        cmd_key = r"Software\Classes\pixiv\shell\open\command"
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, cmd_key) as k:
                val, _ = winreg.QueryValueEx(k, "")
            if "pixiv_oauth_bridge.py" not in str(val or ""):
                return
        except Exception:
            return
        for path in (cmd_key, r"Software\Classes\pixiv\shell\open", r"Software\Classes\pixiv\shell", r"Software\Classes\pixiv"):
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, path)
            except Exception:
                pass
    except Exception:
        pass


def pixiv_oauth_start(base_url=None):
    _require_pixiv_oauth_client()
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    with _oauth_state_lock:
        _oauth_pending.update({"verifier": verifier, "ts": time.time(), "base": str(base_url or "")})
        _oauth_last.update({"ok": False, "error": "", "ts": 0.0})
    registered = _register_pixiv_protocol(base_url)
    login_url = (
        f"{_PIXIV_OAUTH_LOGIN_URL}?code_challenge={urllib.parse.quote(challenge, safe='')}"
        "&code_challenge_method=S256&client=pixiv-android"
    )
    opened = False
    try:
        opened = bool(webbrowser.open(login_url, new=2))
    except Exception as exc:
        logger.debug(f"[Pixiv] 打开默认浏览器失败: {exc}")
    return {"login_url": login_url, "protocol_registered": bool(registered), "opened": bool(opened)}


def _pixiv_oauth_exchange_code(code, verifier):
    _require_pixiv_oauth_client()
    resp = _pixiv_app_http(
        "POST", _PIXIV_OAUTH_TOKEN_URL,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        data={
            "client_id": _PIXIV_OAUTH_CLIENT_ID,
            "client_secret": _PIXIV_OAUTH_CLIENT_SECRET,
            "grant_type": "authorization_code",
            "code": code,
            "code_verifier": verifier,
            "redirect_uri": _PIXIV_OAUTH_REDIRECT_URI,
            "include_policy": "true",
            "get_secure_url": "true",
        },
        timeout=(8, 20),
    )
    if resp.status_code != 200:
        raise PixivError(_pixiv_app_error_text(resp), resp.status_code)
    j = resp.json()
    at = str(j.get("access_token") or "")
    rt = str(j.get("refresh_token") or "")
    if not at or not rt:
        raise PixivError("Pixiv 授权响应缺少令牌")
    try:
        expires_in = int(j.get("expires_in") or 3600)
    except Exception:
        expires_in = 3600
    user = j.get("user") if isinstance(j.get("user"), dict) else {}
    uid = str(user.get("id") or "")
    uname = str(user.get("name") or user.get("account") or "")
    if not _oauth_write(refresh_token=rt, access_token=at, expires_at=time.time() + expires_in, user_id=uid, user_name=uname):
        raise PixivError("保存 Pixiv 授权令牌失败")
    return {"user_id": uid, "user_name": uname}


def pixiv_oauth_complete(raw):
    _require_pixiv_oauth_client()
    code = _oauth_extract_code(raw)
    if not code:
        err = "未找到授权码，请重新登录 Pixiv 授权"
        with _oauth_state_lock:
            _oauth_last.update({"ok": False, "error": err, "ts": time.time()})
        raise PixivError(err, 400)
    with _oauth_state_lock:
        verifier = str(_oauth_pending.get("verifier") or "")
        ts = float(_oauth_pending.get("ts") or 0.0)
    if not verifier or (time.time() - ts) > 600:
        err = "授权会话已过期，请重新点击「一键授权登录 Pixiv」"
        with _oauth_state_lock:
            _oauth_last.update({"ok": False, "error": err, "ts": time.time()})
        raise PixivError(err, 400)
    try:
        result = _pixiv_oauth_exchange_code(code, verifier)
    except Exception as exc:
        with _oauth_state_lock:
            _oauth_last.update({"ok": False, "error": str(exc), "ts": time.time()})
        raise
    with _oauth_state_lock:
        _oauth_pending.update({"verifier": "", "ts": 0.0, "base": ""})
        _oauth_last.update({"ok": True, "error": "", "ts": time.time()})
    _unregister_pixiv_protocol()
    return result


def _pixiv_app_bookmark_add(wid, private=True):
    data = {"illust_id": str(wid), "restrict": "private" if private else "public"}
    access, _, _ = _pixiv_oauth_refresh()
    try:
        _pixiv_app_ajax("POST", "/v2/illust/bookmark/add", token=access, data=data)
    except PixivError as exc:
        msg = str(exc)
        low = msg.lower()
        if "already" in low or "既に" in msg or "追加済" in msg:
            return {"already": True}
        if getattr(exc, "status", None) == 401:
            access, _, _ = _pixiv_oauth_refresh(force=True)
            try:
                _pixiv_app_ajax("POST", "/v2/illust/bookmark/add", token=access, data=data)
            except PixivError as exc2:
                m2 = str(exc2)
                if "already" in m2.lower() or "既に" in m2 or "追加済" in m2:
                    return {"already": True}
                raise
        else:
            raise
    return {"added": True}


def _pixiv_app_bookmark_remove(wid):
    data = {"illust_id": str(wid)}
    access, _, _ = _pixiv_oauth_refresh()
    try:
        _pixiv_app_ajax("POST", "/v1/illust/bookmark/delete", token=access, data=data)
    except PixivError as exc:
        msg = str(exc)
        low = msg.lower()
        if getattr(exc, "status", None) == 404 or "not" in low and "bookmark" in low or "見つかりません" in msg:
            return {"already": True}
        if getattr(exc, "status", None) == 401:
            access, _, _ = _pixiv_oauth_refresh(force=True)
            try:
                _pixiv_app_ajax("POST", "/v1/illust/bookmark/delete", token=access, data=data)
            except PixivError as exc2:
                if getattr(exc2, "status", None) == 404:
                    return {"already": True}
                raise
        else:
            raise
    return {"deleted": True}


def _pixiv_app_list_bookmarks(access, uid, restrict):
    out = []
    next_url = None
    for _page in range(100):
        if next_url:
            resp = _pixiv_app_http("GET", next_url, headers={"Authorization": f"Bearer {access}"})
            if resp.status_code >= 400:
                raise PixivError(_pixiv_app_error_text(resp), resp.status_code)
            j = resp.json()
        else:
            j = _pixiv_app_ajax(
                "GET", "/v1/user/bookmarks/illust", token=access,
                params={"user_id": uid, "restrict": restrict, "filter": "for_ios"},
            )
        illusts = j.get("illusts")
        if isinstance(illusts, dict):
            for k, v in illusts.items():
                if isinstance(v, dict):
                    item = dict(v)
                    if not item.get("id"):
                        item["id"] = k
                    out.append(item)
        elif isinstance(illusts, list):
            out.extend(v for v in illusts if isinstance(v, dict))
        next_url = j.get("next_url") or j.get("nextUrl")
        if not next_url:
            break
        time.sleep(0.15)
    return out


def _app_illust_to_post(illust):
    if not isinstance(illust, dict):
        return None
    wid = str(illust.get("id") or "").strip()
    if not wid:
        return None
    urls = illust.get("image_urls") if isinstance(illust.get("image_urls"), dict) else {}
    preview = str(urls.get("large") or urls.get("medium") or urls.get("px_480mw") or urls.get("square_medium") or "").strip()
    if preview.startswith("//"):
        preview = "https:" + preview
    if preview.startswith("/"):
        preview = "https://i.pximg.net" + preview
    tags = []
    for t in (illust.get("tags") if isinstance(illust.get("tags"), list) else []):
        if isinstance(t, dict):
            name = t.get("name") or t.get("tag")
            if name:
                tags.append(str(name))
        elif isinstance(t, str) and t.strip():
            tags.append(t)
    user = illust.get("user") if isinstance(illust.get("user"), dict) else {}
    uid = str(user.get("id") or illust.get("user_id") or "")
    uname = str(user.get("name") or illust.get("user_name") or "")
    try:
        xr = int(illust.get("x_restrict") if illust.get("x_restrict") is not None else illust.get("xRestrict") or 0)
    except Exception:
        xr = 0
    rating = "explicit" if xr in (1, 2) else _rating_from_tags(tags)
    original = _pixiv_bookmark_original_url(preview)
    ext = "jpg"
    m = re.search(r"\.([A-Za-z0-9]+)(?:\?|$)", preview)
    if m:
        ext = m.group(1).lower()
    try:
        width = int(illust.get("width") or 0)
        height = int(illust.get("height") or 0)
        page_count = int(illust.get("page_count") or illust.get("pageCount") or 1)
    except Exception:
        width, height, page_count = 0, 0, 1
    ai_raw = illust.get("ai_type")
    try:
        ai_type = {0: "not_ai", 1: "ai_assisted", 2: "ai"}.get(int(ai_raw), "")
    except Exception:
        ai_type = ""
    return {
        "id": f"px_{wid}",
        "source_site": "pixiv",
        "pixiv_id": wid,
        "userId": uid,
        "username": uname,
        "title": str(illust.get("title") or ""),
        "caption": "",
        "created_at": str(illust.get("create_date") or illust.get("createDate") or ""),
        "ai_type": ai_type,
        "total_view": int(illust.get("total_view") or 0) if isinstance(illust.get("total_view"), (int, float)) else 0,
        "total_bookmarks": int(illust.get("total_bookmarks") or 0) if isinstance(illust.get("total_bookmarks"), (int, float)) else 0,
        "image_count": max(1, page_count),
        "tags": tags,
        "pixiv_tags": tags,
        "tag_string": " ".join(tags),
        "tag_string_general": " ".join(tags),
        "tag_string_artist": uname,
        "preview_file_url": preview,
        "file_url": original or preview,
        "large_file_url": original or preview,
        "image_url": original or preview,
        "original_urls": [original] if original else [],
        "image_width": width,
        "image_height": height,
        "md5": f"px{wid}",
        "rating": rating,
        "file_ext": ext,
        "media_type": "image",
        "_pixivPrompt": "",
        "_pixivHydrated": False,
        "_pixivCloud": True,
    }


def _pixiv_oauth_app_available():
    try:
        st = _oauth_read()
        ready = bool(_PIXIV_OAUTH_CLIENT_ID and _PIXIV_OAUTH_CLIENT_SECRET)
        valid = bool(st.get("access_token")) and st.get("expires_at", 0) > time.time() + 120
        return bool(st.get("refresh_token")) and (ready or valid)
    except Exception:
        return False


def pixiv_cloud_status():
    cookie, private = _cloud_config()
    out = {"configured": False, "private": private, "loggedIn": False,
           "userId": "", "userName": "", "source": "", "pending": False, "error": ""}
    now = time.time()
    with _oauth_state_lock:
        out["pending"] = bool(_oauth_pending.get("verifier") and now - float(_oauth_pending.get("ts") or 0.0) < 600)
        last_err = str(_oauth_last.get("error") or "")
        last_ts = float(_oauth_last.get("ts") or 0.0)
    if _pixiv_oauth_app_available():
        out["configured"] = True
        out["source"] = "pixiv_oauth"
        try:
            _access, uid, uname = _pixiv_oauth_refresh()
            out.update({"loggedIn": True, "userId": uid, "userName": uname})
        except PixivError as exc:
            out["error"] = str(exc)
        if not out["loggedIn"] and _pixiv_oauth_app_available() and last_err and (now - last_ts) < 300:
            out["error"] = last_err
        return out
    if cookie:
        out["configured"] = True
        out["source"] = "phpsessid"
        try:
            ctx = _get_pixiv_ctx(cookie)
            out.update({"loggedIn": True, "userId": ctx.get("userId", ""), "userName": ctx.get("userName", "")})
        except PixivError as exc:
            out["error"] = str(exc)
        return out
    if last_err and (now - last_ts) < 300:
        out["error"] = last_err
    elif not (_PIXIV_OAUTH_CLIENT_ID and _PIXIV_OAUTH_CLIENT_SECRET) and _oauth_read().get("refresh_token"):
        out["error"] = _OAUTH_APP_NOTICE
    return out


def pixiv_cloud_set_config(cookie=None, private=None):
    old_cookie, old_private = _cloud_config()
    new_private = old_private if private is None else bool(private)
    if cookie is None:
        _cloud_save_config(old_cookie, new_private)
        return pixiv_cloud_status()
    new_cookie = str(cookie or "").strip()
    if not new_cookie:
        _cloud_save_config("", new_private)
        with _cloud_ctx_lock:
            _cloud_ctx_cache.update({"cookie": "", "ctx": None, "ts": 0.0})
        return pixiv_cloud_status()
    ctx = _get_pixiv_ctx(new_cookie, force=True)
    if not _cloud_save_config(new_cookie, new_private):
        raise PixivError("保存 Pixiv 登录态失败")
    out = pixiv_cloud_status()
    if not out.get("loggedIn"):
        out.update({"configured": True, "loggedIn": True, "source": "phpsessid",
                    "userId": ctx.get("userId", ""), "userName": ctx.get("userName", "")})
    return out


def _pixiv_cloud_merge_and_push(cloud_posts, private, add_fn):
    cloud_ids = set(cloud_posts.keys())
    pulled = 0
    updated = 0
    with _fav_lock:
        data = _fav_read()
        items = data.setdefault("items", {})
        for wid, post in cloud_posts.items():
            if wid not in items:
                items[wid] = post
                pulled += 1
            else:
                old = items[wid]
                if isinstance(old, dict):
                    changed = False
                    if not old.get("preview_file_url") and post.get("preview_file_url"):
                        old["preview_file_url"] = post["preview_file_url"]; changed = True
                    if not old.get("_pixivCloud"):
                        old["_pixivCloud"] = True; changed = True
                    if changed:
                        updated += 1
        local_ids = list(items.keys())
        if pulled or updated:
            data["version"] = int(data.get("version") or 0) + 1
            _fav_write(data)
    pushed = 0
    failed = 0
    errors = []
    for wid in local_ids:
        if wid in cloud_ids:
            continue
        try:
            add_fn(wid)
            pushed += 1
        except Exception as exc:
            failed += 1
            if len(errors) < 3:
                errors.append(f"{wid}: {exc}")
        time.sleep(0.25)
    return {
        "success": True,
        "cloud_count": len(cloud_ids),
        "pulled": pulled,
        "updated": updated,
        "pushed": pushed,
        "failed": failed,
        "error": "; ".join(errors),
        "local_count": len(local_ids),
    }


def pixiv_cloud_sync_favorites():
    cookie, private = _cloud_config()
    if _pixiv_oauth_app_available():
        access, uid, uname = _pixiv_oauth_refresh()
        if not uid:
            raise PixivError("未获取到 Pixiv 用户 ID，请重新授权登录", 401)
        cloud_posts = {}
        for restrict in ("public", "private"):
            try:
                works = _pixiv_app_list_bookmarks(access, uid, restrict)
            except PixivError as exc:
                if getattr(exc, "status", None) == 401:
                    access, uid, uname = _pixiv_oauth_refresh(force=True)
                    works = _pixiv_app_list_bookmarks(access, uid, restrict)
                else:
                    raise
            for w in works:
                post = _app_illust_to_post(w)
                if post:
                    cloud_posts[post["pixiv_id"]] = post
        return _pixiv_cloud_merge_and_push(cloud_posts, private, lambda wid: _pixiv_app_bookmark_add(wid, private))
    if not cookie:
        raise PixivError("尚未授权 Pixiv 账号，请先点击「一键授权登录 Pixiv」", 401)
    ctx = _get_pixiv_ctx(cookie)
    uid = ctx.get("userId", "")
    works = _pixiv_fetch_bookmark_works(ctx, uid)
    cloud_posts = {}
    for w in works:
        post = _bookmark_work_to_post(w)
        if post:
            cloud_posts[post["pixiv_id"]] = post
    return _pixiv_cloud_merge_and_push(cloud_posts, private, lambda wid: _pixiv_bookmark_add(wid, private))


def toggle_favorite(item):
    if not isinstance(item, dict):
        raise PixivError("收藏数据格式不正确")
    wid = str(item.get("id") or item.get("pixiv_id") or "").strip()
    if wid.startswith("px_"):
        wid = wid[3:]
    if not wid:
        raise PixivError("收藏数据缺少作品 ID")
    raw = item.get("_pixivItem") if isinstance(item.get("_pixivItem"), dict) else item
    with _fav_lock:
        data = _fav_read()
        items = data.setdefault("items", {})
        if wid in items:
            items.pop(wid, None)
            status = "removed"
        else:
            if item.get("source_site") == "pixiv" and item.get("preview_file_url"):
                post = dict(item)
                post["rating"] = _rating_for_post(post)
            else:
                post = normalize_item(raw)
                if not post:
                    raise PixivError("无法解析该作品数据")
            post.pop("_pixivHydrated", None)
            items[wid] = post
            status = "added"
        data["version"] = int(data.get("version") or 0) + 1
        if not _fav_write(data):
            raise PixivError("写入收藏文件失败")
        version = _fav_version(data)
        count = len(items)
    out = {"status": status, "version": version, "count": count}
    cookie, private = _cloud_config()
    if _pixiv_oauth_app_available():
        try:
            if status == "added":
                _pixiv_app_bookmark_add(wid, private)
            else:
                _pixiv_app_bookmark_remove(wid)
            out["cloud_synced"] = True
        except Exception as exc:
            out["cloud_synced"] = False
            out["cloud_error"] = str(exc)
    elif cookie:
        try:
            if status == "added":
                _pixiv_bookmark_add(wid, private)
            else:
                _pixiv_bookmark_remove(wid)
            out["cloud_synced"] = True
        except Exception as exc:
            out["cloud_synced"] = False
            out["cloud_error"] = str(exc)
    return out


def favorites_images(page=1, limit=PAGE_SIZE, author="", q="", rating=""):
    try:
        page = max(1, int(page or 1))
    except Exception:
        page = 1
    try:
        limit = max(1, min(int(limit or PAGE_SIZE), 200))
    except Exception:
        limit = PAGE_SIZE
    with _fav_lock:
        data = _fav_read()
        items = data.get("items") or {}
        version = _fav_version(data)
    posts = list(items.values())
    # 新的收藏在前（dict 保持插入顺序）
    posts.reverse()
    author = str(author or "").strip()
    if author:
        al = author.lower()
        posts = [p for p in posts if al in str(p.get("username") or "").lower() or al == str(p.get("userId") or "").lower()]
    terms = [t for t in re.split(r"[\s,，]+", str(q or "").strip().lower()) if t]
    if terms:
        def _hit(p):
            hay = " ".join([
                str(p.get("title") or ""),
                str(p.get("username") or ""),
                " ".join(str(t) for t in (p.get("tags") or [])),
                str(p.get("_pixivPrompt") or ""),
            ]).lower()
            return all(t in hay for t in terms)
        posts = [p for p in posts if _hit(p)]
    allowed_ratings = _parse_ratings(rating)
    if allowed_ratings:
        posts = [p for p in posts if _rating_for_post(p) in allowed_ratings]
    total = len(posts)
    total_pages = max(1, (total + limit - 1) // limit) if total else 0
    start = (page - 1) * limit
    page_items = posts[start:start + limit]
    return {
        "items": page_items,
        "metadata": {
            "currentPage": page,
            "totalPages": total_pages,
            "total": total,
            "favVersion": version,
            "rating": ",".join(sorted(allowed_ratings)),
            "rawCount": len(page_items),
        },
    }


# ---------------------------------------------------------------------------
# FastAPI / aiohttp 路由
# ---------------------------------------------------------------------------
routes = PromptServer.instance.routes


def _error_payload(message, status=None):
    return web.json_response({
        "error": str(message),
        "status_code": status,
        "error_info": {
            "title": "P站数据加载失败",
            "summary": str(message),
            "causes": ["aitag.win 接口暂时不可用或网络不通。", "系统代理未启动或该站点被拦截。"],
            "suggestions": ["检查网络与代理后点刷新重试。", "稍等片刻再试（接口可能有频率限制）。"],
            "tip": "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。",
            "details": {"status_code": status, "error": str(message)},
        },
    }, status=502)


def _prewarm_pixiv_thumbs(items):
    """列表返回后把首屏缩略图灌进共享 200px 磁盘缓存（复用 D 站 prewarm 机制）。"""
    try:
        from . import danbooru_gallery as _dg
        # P站图床故障时改走 pximg 360 缩略图（约 20KB），多预热一些让滚动时直接命中磁盘缓存。
        # 预热张数完全跟随界面「预加载 → 后台预热张数」，不再另设 P站 专属上限（0=关闭）。
        prewarm_max = _dg._get_prewarm_max()
        if prewarm_max <= 0 or not items:
            return
        urls = []
        for p in items:
            if isinstance(p, dict) and isinstance(p.get("preview_file_url"), str) and p["preview_file_url"].startswith("http"):
                # 归一成稳定缓存键，与前端 image_proxy 请求的 key 一致，预热才能命中
                urls.append(canonical_asset_url(p["preview_file_url"]))
            if len(urls) >= prewarm_max:
                break
        if urls:
            host = (urllib.parse.urlparse(urls[0]).hostname or "").lower()
            _dg._prewarm_thumbs(urls, width=_dg._get_thumb_width(), host=host)
    except Exception as exc:  # noqa: BLE001
        logger.debug(f"[Pixiv] 预热跳过: {exc}")


@routes.get("/malora_gallery/pixiv/works")
async def get_pixiv_works(request):
    q = (request.query.get("q") or "").strip()
    sort = (request.query.get("sort") or "new").strip().lower()
    time_range = (request.query.get("time_range") or "all").strip()
    author = (request.query.get("author") or "").strip()
    rating = (request.query.get("rating") or "").strip()
    workflow_only = (request.query.get("workflow") or "").strip().lower() in ("1", "true", "yes")
    try:
        page = max(1, int(request.query.get("page", "1")))
    except Exception:
        page = 1
    fresh = (request.headers.get("X-SG-Fresh") == "1") or (request.query.get("fresh") == "1")
    try:
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None,
            lambda: fetch_works(q=q, sort=sort, time_range=time_range, page=page, author=author, fresh=fresh, rating=rating, workflow_only=workflow_only),
        )
    except PixivError as exc:
        logger.warning(f"[Pixiv] 列表失败: {exc}")
        return _error_payload(str(exc), exc.status)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] 列表异常: {exc}")
        return _error_payload(f"请求 P站列表异常: {exc}")

    _prewarm_pixiv_thumbs(result.get("items") or [])
    return web.json_response(result, headers={
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
    })


@routes.get("/malora_gallery/pixiv/work/{work_id}")
async def get_pixiv_work(request):
    work_id = request.match_info.get("work_id", "")
    if not re.match(r"^(?:px_)?[0-9A-Za-z_]+$", work_id or ""):
        return web.json_response({"error": "invalid work id"}, status=400)
    try:
        loop = asyncio.get_running_loop()
        detail = await loop.run_in_executor(None, lambda: fetch_work_detail(work_id))
    except PixivError as exc:
        logger.warning(f"[Pixiv] 详情失败 {work_id}: {exc}")
        return _error_payload(str(exc), exc.status)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] 详情异常 {work_id}: {exc}")
        return _error_payload(f"请求 P站详情异常: {exc}")
    return web.json_response(detail, headers={
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
    })


@routes.get("/malora_gallery/pixiv/config")
async def get_pixiv_config(request):
    try:
        loop = asyncio.get_running_loop()
        cfg = await loop.run_in_executor(None, get_site_config)
        return web.json_response({"success": True, "config": cfg})
    except Exception as exc:  # noqa: BLE001
        return web.json_response({"success": False, "error": str(exc), "config": {"asset_base_url": DEFAULT_ASSET_BASE, "available_months": []}})


@routes.get("/malora_gallery/pixiv/get_all_favorites_data")
async def get_pixiv_favorites_all(request):
    try:
        loop = asyncio.get_running_loop()
        items = await loop.run_in_executor(None, favorites_all)
        return web.json_response(items, headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] 读取收藏失败: {exc}")
        return web.json_response({}, status=500)


@routes.get("/malora_gallery/pixiv/get_favorites_version")
async def get_pixiv_favorites_version(request):
    try:
        loop = asyncio.get_running_loop()
        version = await loop.run_in_executor(None, favorites_version)
        return web.json_response({"version": version}, headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        return web.json_response({"version": "", "error": str(exc)}, status=500)


@routes.get("/malora_gallery/pixiv/get_favorites_images")
async def get_pixiv_favorites_images(request):
    try:
        page = max(1, int(request.query.get("page", "1")))
    except Exception:
        page = 1
    try:
        limit = int(request.query.get("limit", str(PAGE_SIZE)))
    except Exception:
        limit = PAGE_SIZE
    author = (request.query.get("author") or "").strip()
    q = (request.query.get("q") or "").strip()
    rating = (request.query.get("rating") or "").strip()
    try:
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None, lambda: favorites_images(page=page, limit=limit, author=author, q=q, rating=rating)
        )
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] 收藏列表失败: {exc}")
        return web.json_response({"items": [], "metadata": {"currentPage": 1, "totalPages": 0, "total": 0, "favVersion": ""}})
    return web.json_response(result, headers={"Cache-Control": "no-store"})


@routes.get("/malora_gallery/pixiv/cloud_status")
async def get_pixiv_cloud_status(request):
    try:
        loop = asyncio.get_running_loop()
        data = await loop.run_in_executor(None, pixiv_cloud_status)
        return web.json_response(data, headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        return web.json_response({"configured": False, "loggedIn": False, "private": False, "pending": False, "error": str(exc)}, status=200)


@routes.post("/malora_gallery/pixiv/oauth/start")
async def post_pixiv_oauth_start(request):
    base = ""
    try:
        body = await request.json()
        if isinstance(body, dict):
            base = str(body.get("base") or "")
    except Exception:
        pass
    if not base:
        try:
            base = f"{request.scheme}://{request.host}"
        except Exception:
            base = "http://127.0.0.1:8188"
    try:
        loop = asyncio.get_running_loop()
        data = await loop.run_in_executor(None, lambda: pixiv_oauth_start(base))
        return web.json_response({"success": True, **data}, headers={"Cache-Control": "no-store"})
    except PixivError as exc:
        return web.json_response({"success": False, "error": str(exc)}, status=exc.status or 400, headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] 启动 OAuth 授权失败: {exc}")
        return web.json_response({"success": False, "error": str(exc)}, status=500)


@routes.get("/malora_gallery/pixiv/oauth/callback")
async def get_pixiv_oauth_callback(request):
    raw = request.query.get("url") or request.query.get("code") or ""
    if not raw:
        qs = urllib.parse.urlencode([(k, v) for k, v in request.query.items()])
        raw = qs
    def _page(msg, ok=True):
        title = "Pixiv 授权成功" if ok else "Pixiv 授权失败"
        color = "#6fdc8c" if ok else "#ff7b7b"
        return f"""<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>
<style>body{{background:#1a1a1f;color:#eee;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}}div{{text-align:center;max-width:520px;padding:24px}}h2{{color:{color}}}</style>
</head><body><div><h2>{title}</h2><p>{_html.escape(str(msg))}</p><p style="opacity:.7">可以关闭此页面，返回 ComfyUI 画廊。</p></div>
<script>try{{setTimeout(function(){{window.close();}}, 1200);}}catch(e){{}}</script></body></html>"""
    try:
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, lambda: pixiv_oauth_complete(raw))
        uname = str(result.get("user_name") or "")
        uid = str(result.get("user_id") or "")
        return web.Response(text=_page(f"已登录 Pixiv · {uname}（ID {uid}）", ok=True), content_type="text/html", charset="utf-8")
    except PixivError as exc:
        return web.Response(text=_page(str(exc), ok=False), content_type="text/html", charset="utf-8", status=400)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] OAuth 回调处理失败: {exc}")
        return web.Response(text=_page(str(exc), ok=False), content_type="text/html", charset="utf-8", status=500)


@routes.post("/malora_gallery/pixiv/oauth/exchange")
async def post_pixiv_oauth_exchange(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"success": False, "error": "请求体不是合法 JSON"}, status=400)
    raw = ""
    if isinstance(body, dict):
        raw = str(body.get("url") or body.get("code") or body.get("raw") or "").strip()
    if not raw:
        return web.json_response({"success": False, "error": "缺少授权回调地址或授权码"}, status=400)
    try:
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, lambda: pixiv_oauth_complete(raw))
        return web.json_response({"success": True, **result}, headers={"Cache-Control": "no-store"})
    except PixivError as exc:
        return web.json_response({"success": False, "error": str(exc)}, status=400)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] OAuth 授权码交换失败: {exc}")
        return web.json_response({"success": False, "error": str(exc)}, status=500)


@routes.post("/malora_gallery/pixiv/oauth/logout")
async def post_pixiv_oauth_logout(request):
    try:
        _oauth_write(refresh_token="", access_token="", expires_at=0.0, user_id="", user_name="")
        with _oauth_state_lock:
            _oauth_pending.update({"verifier": "", "ts": 0.0, "base": ""})
            _oauth_last.update({"ok": False, "error": "", "ts": 0.0})
        _unregister_pixiv_protocol()
        return web.json_response({"success": True}, headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        return web.json_response({"success": False, "error": str(exc)}, status=500)


@routes.post("/malora_gallery/pixiv/cloud_config")
async def post_pixiv_cloud_config(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"success": False, "error": "请求体不是合法 JSON"}, status=400)
    if not isinstance(body, dict):
        return web.json_response({"success": False, "error": "请求体格式不正确"}, status=400)
    if body.get("clear"):
        try:
            loop = asyncio.get_running_loop()
            data = await loop.run_in_executor(None, lambda: pixiv_cloud_set_config(cookie="", private=body.get("private")))
            return web.json_response({"success": True, **data}, headers={"Cache-Control": "no-store"})
        except Exception as exc:  # noqa: BLE001
            return web.json_response({"success": False, "error": str(exc)}, status=400)
    cookie = body.get("phpsessid")
    if cookie is not None:
        cookie = str(cookie).strip()
        if not cookie:
            cookie = None  # 留空 = 保持已有 Cookie 不变
    private = body.get("private")
    if private is not None:
        private = bool(private)
    try:
        loop = asyncio.get_running_loop()
        data = await loop.run_in_executor(None, lambda: pixiv_cloud_set_config(cookie=cookie, private=private))
        return web.json_response({"success": True, **data}, headers={"Cache-Control": "no-store"})
    except PixivError as exc:
        return web.json_response({"success": False, "error": str(exc)}, status=400)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] 保存云端收藏配置失败: {exc}")
        return web.json_response({"success": False, "error": str(exc)}, status=500)


@routes.post("/malora_gallery/pixiv/sync_favorites")
async def post_pixiv_sync_favorites(request):
    try:
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, pixiv_cloud_sync_favorites)
        return web.json_response(result, headers={"Cache-Control": "no-store"})
    except PixivError as exc:
        status = 401 if getattr(exc, "status", None) in (401, 403) else 400
        return web.json_response({"success": False, "error": str(exc)}, status=status)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] 同步云端收藏失败: {exc}")
        return web.json_response({"success": False, "error": str(exc)}, status=500)


@routes.post("/malora_gallery/pixiv/toggle_favorite")
async def post_pixiv_toggle_favorite(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"success": False, "error": "请求体不是合法 JSON"}, status=400)
    item = body.get("item") if isinstance(body, dict) else None
    try:
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, lambda: toggle_favorite(item))
        return web.json_response({"success": True, **result})
    except PixivError as exc:
        return web.json_response({"success": False, "error": str(exc)}, status=400)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[Pixiv] 收藏切换失败: {exc}")
        return web.json_response({"success": False, "error": str(exc)}, status=500)


logger.info("[Pixiv] P站站源路由已注册 (/malora_gallery/pixiv/*)")