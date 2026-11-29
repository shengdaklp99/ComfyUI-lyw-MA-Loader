"""模型微型缩略图统一仓库（WST）。

画廊卡片、MA-Loader 行内小图的缩略图都落在同一个目录，
默认 E:\\ComfyUI-aki-v1.3\\models\\wst，可在插件根目录 wst_config.json 里改：

    {"dir": "E:\\ComfyUI-aki-v1.3\\models\\wst"}

文件命名由「源图绝对路径 + 修改时间 + 宽度」算出来，所以同一张预览图在
96px 宽下只存一份，画廊和 MA-Loader 共用；源图换了会算出新文件名。

index_<ns>.json 记录「缩略图文件名 -> 源图」，源图被删掉后 gc() 会把对应
缩略图一起清掉，避免越攒越多的孤儿文件。
"""

import hashlib
import json
import os
import threading
import time

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
# 默认就放在插件目录里，整个插件自包含：拷走 / 打包 / 删插件都不会把
# 缩略图留在外面。想放别处就改 wst_config.json 里的 dir。
DEFAULT_DIR = os.path.join(PLUGIN_DIR, "wst")

_lock = threading.RLock()
_root_cache = None
_index_cache = {}
_dirty = {}
_flush_scheduled = {}


def _config_file():
    return os.path.join(PLUGIN_DIR, "wst_config.json")


def root():
    global _root_cache
    with _lock:
        if _root_cache:
            return _root_cache
        target = DEFAULT_DIR
        try:
            with open(_config_file(), "r", encoding="utf-8") as handle:
                data = json.load(handle)
            if isinstance(data, dict):
                configured = str(data.get("dir") or "").strip()
                if configured:
                    target = configured
        except Exception:
            pass
        try:
            os.makedirs(target, exist_ok=True)
            probe = os.path.join(target, ".wst_probe")
            with open(probe, "wb") as handle:
                handle.write(b"ok")
            os.remove(probe)
        except Exception:
            target = os.path.join(PLUGIN_DIR, "wst")
            os.makedirs(target, exist_ok=True)
        _root_cache = target
        return target


def name_for(namespace, key):
    digest = hashlib.sha1(str(key).lower().encode("utf-8")).hexdigest()[:24]
    return "%s_%s.webp" % (str(namespace)[:3], digest)


def path_for(namespace, key):
    return os.path.join(root(), name_for(namespace, key))


def thumb_key(source, width):
    """统一 key：源图真实路径 + 修改时间 + 目标宽度。"""
    try:
        real = os.path.realpath(source).lower()
        mtime = int(os.path.getmtime(source))
    except OSError:
        real = str(source).lower()
        mtime = 0
    return "n:%s|%d|%d" % (real, mtime, int(width or 0))


def _index_path(namespace):
    return os.path.join(root(), "index_%s.json" % namespace)


def _load_index(namespace):
    with _lock:
        if namespace in _index_cache:
            return _index_cache[namespace]
        data = {}
        try:
            with open(_index_path(namespace), "r", encoding="utf-8") as handle:
                raw = json.load(handle)
            if isinstance(raw, dict):
                data = raw
        except Exception:
            data = {}
        _index_cache[namespace] = data
        return data


def register(namespace, file_name, source, width=0):
    with _lock:
        index = _load_index(namespace)
        try:
            mtime = int(os.path.getmtime(source))
        except OSError:
            mtime = 0
        index[file_name] = {
            "src": str(source),
            "mtime": mtime,
            "w": int(width or 0),
            "ts": int(time.time()),
        }
        _dirty[namespace] = True
    _schedule_flush(namespace)


def _schedule_flush(namespace):
    with _lock:
        if _flush_scheduled.get(namespace):
            return
        _flush_scheduled[namespace] = True
    timer = threading.Timer(3.0, flush, args=(namespace,))
    timer.daemon = True
    timer.start()


def flush(namespace):
    with _lock:
        _flush_scheduled.pop(namespace, None)
        if not _dirty.get(namespace):
            return
        index = _index_cache.get(namespace) or {}
        _dirty[namespace] = False
    tmp = _index_path(namespace) + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(index, handle, ensure_ascii=False)
        os.replace(tmp, _index_path(namespace))
    except Exception:
        pass


def gc(namespace=None):
    """删掉源图已经不存在的缩略图，返回清理数量。"""
    namespaces = [namespace] if namespace else list(_index_cache.keys()) or _scan_namespaces()
    removed = 0
    for ns in namespaces:
        index = _load_index(ns)
        stale = []
        for name, meta in list(index.items()):
            src = str((meta or {}).get("src") or "")
            if not src or not os.path.isfile(src):
                stale.append(name)
        for name in stale:
            index.pop(name, None)
            try:
                os.remove(os.path.join(root(), name))
                removed += 1
            except OSError:
                pass
        if stale:
            with _lock:
                _dirty[ns] = True
            flush(ns)
    return removed


def _scan_namespaces():
    found = []
    try:
        for name in os.listdir(root()):
            if name.startswith("index_") and name.endswith(".json"):
                found.append(name[len("index_"):-len(".json")])
    except OSError:
        pass
    return found


def stats():
    count = 0
    size = 0
    try:
        for name in os.listdir(root()):
            if not name.endswith(".webp"):
                continue
            count += 1
            try:
                size += os.path.getsize(os.path.join(root(), name))
            except OSError:
                pass
    except OSError:
        pass
    return {"dir": root(), "files": count, "bytes": size}
