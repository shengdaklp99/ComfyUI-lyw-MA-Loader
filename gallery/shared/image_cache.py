"""
共享图片缩略图缓存（C站 / D站 / G站画廊共用）。

目标：
  - 浏览器刷新 / 切换工作流时不再重新下载看过的图片；
  - 网格卡片只显示 200px 级别的 WebP 缩略图，而不是原图；
  - 24 小时 TTL，按站点限条数（C/D/G 各 700 条），再叠加油总量上限兜底，
    超限按最旧（mtime）优先淘汰。

缓存文件落在 py/shared/thumb_cache/：
  - <站点>-<sha256>.webp  缩放后的缩略图（或原字节，当 resize=False）
  - <站点>-<sha256>.meta  一行 JSON：{"type": "image/webp", "w": 200, "t": <mtime>}

文件名带站点前缀，清理时按前缀分组即可算出各站条数，不用逐个读 meta。

设计参考 py/danbooru_gallery/post_cache.py 的 fetched_at + max_age 思路，
以及 ComfyUI-lyw-MA-Loader 的 200px WebP / mtime 失效做法。
"""

import asyncio
import hashlib
import io
import json
import logging
import os
import time
import urllib.parse

logger = logging.getLogger("danbooru_gallery")

# ---- 可调参数 ---------------------------------------------------------------
CACHE_TTL = 86400                       # 24 小时
CACHE_MAX_BYTES = 500 * 1024 * 1024     # 500 MB（总量兜底）
THUMB_WIDTH = 200                       # 网格缩略图宽度
WEBP_QUALITY = 78
# 每个站点的缩略图条数上限（一条 = 一个 .webp + 一个 .meta）。
# C/D/G/P 各 1500；"other"（无法识别站点）也给 1500 防止无限增长。
# 可用环境变量按站点覆盖，如 LYW_THUMB_MAX_DANBOORU=1000。
DEFAULT_SITE_MAX_ENTRIES = 1500
SITE_MAX_ENTRIES = {
    "danbooru": DEFAULT_SITE_MAX_ENTRIES,
    "gelbooru": DEFAULT_SITE_MAX_ENTRIES,
    "civitai": DEFAULT_SITE_MAX_ENTRIES,
    "pixiv": DEFAULT_SITE_MAX_ENTRIES,
    "other": DEFAULT_SITE_MAX_ENTRIES,
}
for _site in ("DANBOORU", "GELBOORU", "CIVITAI", "PIXIV"):
    _v = os.environ.get(f"LYW_THUMB_MAX_{_site}")
    if _v and _v.isdigit() and int(_v) > 0:
        SITE_MAX_ENTRIES[_site.lower()] = int(_v)

# 放大镜大图缓存（独立 bucket：文件名前缀 big_<site>-，与缩略图分开计数/容量/TTL）。
BIG_CACHE_TTL = 72 * 3600              # 72 小时
BIG_CACHE_MAX_BYTES = 500 * 1024 * 1024
DEFAULT_BIG_SITE_MAX_ENTRIES = 200
BIG_SITE_MAX_ENTRIES = {
    "danbooru": DEFAULT_BIG_SITE_MAX_ENTRIES,
    "gelbooru": DEFAULT_BIG_SITE_MAX_ENTRIES,
    "civitai": DEFAULT_BIG_SITE_MAX_ENTRIES,
    "pixiv": DEFAULT_BIG_SITE_MAX_ENTRIES,
    "other": DEFAULT_BIG_SITE_MAX_ENTRIES,
}
# 上游取图并发。原值 4 与代理层 Semaphore(2) 叠加后实际只有 2 并发，
# 20 张 180px 小图冷缓存要 4 秒多；提到 12 让冷缓存基本一批走完。
MAX_CONCURRENT_FETCH = int(os.environ.get("LYW_IMAGE_CACHE_CONCURRENCY", "20"))
# 缓存目录清理节流：原实现每次未命中都全目录扫描一遍，改为最多 60 秒一次
TRIM_INTERVAL = 60
# -----------------------------------------------------------------------------

_CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "thumb_cache")

_fetch_semaphore = None
_key_locks = {}
_key_locks_guard = None


def _ensure_globals():
    global _fetch_semaphore, _key_locks_guard
    if _key_locks_guard is None:
        _key_locks_guard = asyncio.Lock()
    if _fetch_semaphore is None:
        _fetch_semaphore = asyncio.Semaphore(MAX_CONCURRENT_FETCH)


def configure(site_max_entries=None, max_bytes_mb=None, ttl_hours=None,
              big_site_max_entries=None, big_max_bytes_mb=None, big_ttl_hours=None):
    """由设置面板动态调整后台缩略图 / 放大镜大图缓存参数（避免改设置后必须重启）。

    只有参数真的发生变化时才重置 trim 节流；image_proxy 每个请求都会读取
    ui_settings 并调用这里，若无条件把 _last_trim 清零，每次缓存未命中都会
    全目录扫描 6000+ 文件（实测 ~230ms），把大图 / 缩略图冷加载拖慢一大截。
    """
    global CACHE_TTL, CACHE_MAX_BYTES, DEFAULT_SITE_MAX_ENTRIES, _last_trim
    global BIG_CACHE_TTL, BIG_CACHE_MAX_BYTES, DEFAULT_BIG_SITE_MAX_ENTRIES
    try:
        changed = False
        if site_max_entries is not None:
            n = min(20000, max(100, int(site_max_entries)))
            if n != DEFAULT_SITE_MAX_ENTRIES:
                changed = True
            DEFAULT_SITE_MAX_ENTRIES = n
            for _k in list(SITE_MAX_ENTRIES.keys()):
                SITE_MAX_ENTRIES[_k] = n
            SITE_MAX_ENTRIES["other"] = n
        if max_bytes_mb is not None:
            mb = min(5000, max(50, int(max_bytes_mb)))
            nbytes = mb * 1024 * 1024
            if nbytes != CACHE_MAX_BYTES:
                changed = True
            CACHE_MAX_BYTES = nbytes
        if ttl_hours is not None:
            h = min(720, max(1, int(ttl_hours)))
            secs = h * 3600
            if secs != CACHE_TTL:
                changed = True
            CACHE_TTL = secs
        if big_site_max_entries is not None:
            n = min(20000, max(10, int(big_site_max_entries)))
            if n != DEFAULT_BIG_SITE_MAX_ENTRIES:
                changed = True
            DEFAULT_BIG_SITE_MAX_ENTRIES = n
            for _k in list(BIG_SITE_MAX_ENTRIES.keys()):
                BIG_SITE_MAX_ENTRIES[_k] = n
            BIG_SITE_MAX_ENTRIES["other"] = n
        if big_max_bytes_mb is not None:
            mb = min(5000, max(50, int(big_max_bytes_mb)))
            nbytes = mb * 1024 * 1024
            if nbytes != BIG_CACHE_MAX_BYTES:
                changed = True
            BIG_CACHE_MAX_BYTES = nbytes
        if big_ttl_hours is not None:
            h = min(720, max(1, int(big_ttl_hours)))
            secs = h * 3600
            if secs != BIG_CACHE_TTL:
                changed = True
            BIG_CACHE_TTL = secs
        if changed:
            _last_trim = 0.0  # 下次写入时立即按新限额收敛
    except Exception as e:
        logger.debug(f"[ImageCache] configure 失败: {e}")


def get_ttl_sec(bucket="thumb"):
    return int(BIG_CACHE_TTL if bucket == "big" else CACHE_TTL)


def cache_dir():
    return _CACHE_DIR


def _site_for_url(url):
    """按 URL 域名归站点，用于文件名前缀和分站限额。"""
    # P站稳定缓存键是无 host 的 pixiv-cdn:// 形式，直接归 pixiv。
    if str(url or "").lower().startswith("pixiv-cdn://"):
        return "pixiv"
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except Exception:
        return "other"
    for suffix, site in (("donmai.us", "danbooru"), ("gelbooru.com", "gelbooru")):
        if host == suffix or host.endswith("." + suffix):
            return site
    if "civitai" in host:
        return "civitai"
    # P站：图床 ai-img.*（aitag 的图片 CDN）与 Pixiv 原图 i.pximg.net。
    # 之前漏了这里，P站缩略图全部落进 other 桶，跟其它未知域名挤同一个小限额。
    if host in ("pximg.net",) or host.endswith(".pximg.net") or host.startswith("ai-img."):
        return "pixiv"
    return "other"


def _key(url, width, resize, bucket="thumb"):
    raw = f"{url}|{width}|{int(bool(resize))}"
    if bucket == "big":
        raw += "|big"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _paths(url, width, resize, bucket="thumb"):
    k = _key(url, width, resize, bucket)
    prefix = _site_for_url(url)
    if bucket == "big":
        prefix = "big_" + prefix
    stem = f"{prefix}-{k}"
    return (
        os.path.join(_CACHE_DIR, stem + ".webp"),
        os.path.join(_CACHE_DIR, stem + ".meta"),
    )


def _read_meta(meta_path):
    try:
        with open(meta_path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _atomic_write(path, data):
    tmp = path + ".tmp"
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass


def _resize_webp(raw, width):
    """Pillow 等比缩放 + WebP。失败时返回 None（由调用方退回原字节）。"""
    try:
        from PIL import Image, ImageOps

        img = Image.open(io.BytesIO(raw))
        img = ImageOps.exif_transpose(img)
        # JPEG 可以在解码阶段就按 1/2、1/4、1/8 抽样，比整图解码后再缩快数倍
        try:
            img.draft("RGB", (width, width))
        except Exception:
            pass
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGB")
        # 只限制宽度；高度按比例，避免超长图被裁掉
        w, h = img.size
        if w > width:
            new_h = max(1, int(round(h * width / float(w))))
            img = img.resize((width, new_h), Image.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, format="WEBP", quality=WEBP_QUALITY, method=4)
        return buf.getvalue()
    except Exception as e:
        logger.debug(f"[ImageCache] Pillow 缩放失败，退回原字节: {e}")
        return None


_last_trim = 0.0


def _trim_to_limit(force=False):
    """双重淘汰：按站点限条数 + 按总量限字节，超限按 mtime 升序删最旧。

    缩略图（danbooru- / gelbooru- / civitai- / pixiv- / other-）与
    放大镜大图（big_danbooru- / big_gelbooru- / ...）各用一套限额、分开统计：
    条数：每组超过各自的每站上限时删该组最旧条目（.webp + .meta 一起删）。
    字节：缩略图组总字节超过 CACHE_MAX_BYTES、大图组总字节超过
          BIG_CACHE_MAX_BYTES 时各自删最旧文件兜底，互不挤占。

    节流：最多每 TRIM_INTERVAL 秒扫一次目录（原实现每次未命中都全目录扫描，
    缓存文件上千个时会明显拖慢单张图的响应）。
    """
    global _last_trim
    now = time.time()
    if not force and (now - _last_trim) < TRIM_INTERVAL:
        return
    _last_trim = now
    try:
        if not os.path.isdir(_CACHE_DIR):
            return
        files = []
        total_thumb = 0
        total_big = 0
        for name in os.listdir(_CACHE_DIR):
            p = os.path.join(_CACHE_DIR, name)
            if not os.path.isfile(p):
                continue
            try:
                size = os.path.getsize(p)
            except OSError:
                continue
            is_big = name.startswith("big_")
            files.append((os.path.getmtime(p), p, size, name, is_big))
            if is_big:
                total_big += size
            else:
                total_thumb += size

        # 1) 每组条数上限：按前缀分组，组内按 mtime 升序删最旧条目。
        #    一个条目 = .webp + .meta 成对出现；按 webp 计数，删除时把同名 meta 一起删。
        groups = {}
        for mtime, p, size, name, is_big in files:
            stem, ext = os.path.splitext(name)
            if ext == ".webp" and "-" in stem:
                prefix = stem.split("-", 1)[0]
                if prefix.startswith("big_"):
                    site = prefix[4:]
                    limit = BIG_SITE_MAX_ENTRIES.get(site, DEFAULT_BIG_SITE_MAX_ENTRIES)
                else:
                    site = prefix
                    limit = SITE_MAX_ENTRIES.get(site, DEFAULT_SITE_MAX_ENTRIES)
                groups.setdefault(prefix, []).append((mtime, stem, limit))
        for prefix, entries in groups.items():
            limit = entries[0][2]
            if len(entries) <= limit:
                continue
            entries.sort()
            is_big = prefix.startswith("big_")
            for mtime, stem, _limit in entries[: len(entries) - limit]:
                for ext in (".webp", ".meta"):
                    try:
                        p = os.path.join(_CACHE_DIR, stem + ext)
                        size = os.path.getsize(p)
                        os.remove(p)
                        if is_big:
                            total_big -= size
                        else:
                            total_thumb -= size
                    except OSError:
                        pass

        # 2) 总量兜底：缩略图与大图各按自己的容量上限，按 mtime 升序删最旧文件
        for want_big, total_after, cap in (
            (False, total_thumb, CACHE_MAX_BYTES),
            (True, total_big, BIG_CACHE_MAX_BYTES),
        ):
            if total_after <= cap:
                continue
            bucket_files = [f for f in files if f[4] is want_big]
            bucket_files.sort()
            cur = total_after
            for _, p, size, _name, _is_big in bucket_files:
                if cur <= cap:
                    break
                try:
                    os.remove(p)
                    cur -= size
                except OSError:
                    pass
            if want_big:
                total_big = cur
            else:
                total_thumb = cur
    except Exception as e:
        logger.debug(f"[ImageCache] 清理失败: {e}")


async def _get_lock(key):
    _ensure_globals()
    async with _key_locks_guard:
        lock = _key_locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            _key_locks[key] = lock
        return lock


def _is_fresh(meta_path, ttl=None):
    if not os.path.exists(meta_path):
        return False
    meta = _read_meta(meta_path)
    if not meta:
        return False
    return (time.time() - float(meta.get("t", 0))) < (CACHE_TTL if ttl is None else ttl)


async def get_or_fetch(url, width, fetcher, resize=True, cache_key=None, bucket="thumb"):
    """
    返回 (bytes, content_type, hit)。

    fetcher: async callable(url) -> (raw_bytes, content_type)
    resize:  False 表示只做字节缓存（视频 / gif / 签名直链），不缩放。
    cache_key: 可选，稳定缓存键（与取图 url 解耦）。P站用它把 CDN host 轮换
               挡在缓存 key 之外；fetcher 仍收到真实的 url。
    bucket:  "thumb"（默认，网格缩略图）或 "big"（放大镜查看大图），两者文件分前缀、
             分限额、分容量上限和有效期。
    """
    _ensure_globals()
    key_url = cache_key if cache_key else url
    is_big = bucket == "big"
    ttl = BIG_CACHE_TTL if is_big else CACHE_TTL
    try:
        os.makedirs(_CACHE_DIR, exist_ok=True)
    except Exception as e:
        logger.warning(f"[ImageCache] 无法创建缓存目录: {e}")
        raw, ctype = await fetcher(url)
        return raw, ctype, False

    img_path, meta_path = _paths(key_url, width, resize, bucket)

    # 命中且未过期：直接读本地文件
    if os.path.exists(img_path) and _is_fresh(meta_path, ttl):
        try:
            with open(img_path, "rb") as f:
                data = f.read()
            meta = _read_meta(meta_path) or {}
            return data, meta.get("type", "image/webp"), True
        except Exception:
            pass  # 读失败则当未命中，重新拉

    key = _key(key_url, width, resize, bucket)
    lock = await _get_lock(key)

    # 同一 key 只让一个协程去拉，避免惊群
    async with lock:
        # 双检：等锁期间可能已被别的协程填好
        if os.path.exists(img_path) and _is_fresh(meta_path, ttl):
            try:
                with open(img_path, "rb") as f:
                    data = f.read()
                meta = _read_meta(meta_path) or {}
                return data, meta.get("type", "image/webp"), True
            except Exception:
                pass

        async with _fetch_semaphore:
            raw, ctype = await fetcher(url)

        out = raw
        out_type = ctype or "application/octet-stream"
        if resize:
            converted = await asyncio.to_thread(_resize_webp, raw, width)
            if converted is not None:
                out = converted
                out_type = "image/webp"

        try:
            await asyncio.to_thread(_atomic_write, img_path, out)
            meta = {"type": out_type, "w": int(width), "t": time.time()}
            await asyncio.to_thread(
                _atomic_write, meta_path, json.dumps(meta).encode("utf-8")
            )
            await asyncio.to_thread(_trim_to_limit)
        except Exception as e:
            logger.debug(f"[ImageCache] 写缓存失败（不影响本次响应）: {e}")

        return out, out_type, False


def clear():
    """清空全部缓存（调试 / 手动重置用）。"""
    try:
        if not os.path.isdir(_CACHE_DIR):
            return 0
        n = 0
        for name in os.listdir(_CACHE_DIR):
            p = os.path.join(_CACHE_DIR, name)
            if os.path.isfile(p):
                os.remove(p)
                n += 1
        return n
    except Exception:
        return 0


_LEGACY_PREFIXES = ("danbooru-", "gelbooru-", "civitai-", "pixiv-", "other-", "big_")
_legacy_cleanup_done = False


def _cleanup_legacy_files():
    """一次性清掉旧版无站点前缀的缓存文件（<sha256>.webp/.meta）。

    引入分站限额后新文件都带前缀，旧文件不会被 trim 命中（前缀不匹配），
    只会白占磁盘。模块加载时同步跑一次，避免等第一次 trim 才生效。
    """
    global _legacy_cleanup_done
    if _legacy_cleanup_done:
        return
    _legacy_cleanup_done = True
    try:
        if not os.path.isdir(_CACHE_DIR):
            return
        n = 0
        for name in os.listdir(_CACHE_DIR):
            stem, ext = os.path.splitext(name)
            if ext in (".webp", ".meta") and not stem.startswith(_LEGACY_PREFIXES):
                try:
                    os.remove(os.path.join(_CACHE_DIR, name))
                    n += 1
                except OSError:
                    pass
        if n:
            logger.info(f"[ImageCache] 清理旧版无前缀缓存文件 {n} 个")
    except Exception as e:
        logger.debug(f"[ImageCache] 旧缓存清理失败: {e}")


def stats():
    """返回缓存统计（含分站条数），便于调试 / 接口暴露。"""
    try:
        if not os.path.isdir(_CACHE_DIR):
            return {"files": 0, "bytes": 0, "sites": {}, "dir": _CACHE_DIR}
        files = 0
        total = 0
        sites = {}
        for name in os.listdir(_CACHE_DIR):
            p = os.path.join(_CACHE_DIR, name)
            if os.path.isfile(p):
                files += 1
                total += os.path.getsize(p)
                stem, ext = os.path.splitext(name)
                if ext == ".webp" and "-" in stem:
                    site = stem.split("-", 1)[0]
                    if site.startswith("big_"):
                        site = "big:" + site[4:]
                    sites[site] = sites.get(site, 0) + 1
        return {"files": files, "bytes": total, "sites": sites, "dir": _CACHE_DIR}
    except Exception:
        return {"files": 0, "bytes": 0, "sites": {}, "dir": _CACHE_DIR}


# 模块加载即清理：先删旧版无前缀文件，再按新限额做一次强制 trim。
# 放这里而不是首次 get_or_fetch，是为了重启后端立刻把存量缓存收敛到位。
_cleanup_legacy_files()
_trim_to_limit(force=True)
