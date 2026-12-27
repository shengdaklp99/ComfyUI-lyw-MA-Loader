# -*- coding: utf-8 -*-
"""画廊「历史」存储（共用）。

按「画廊类型」分桶：每个 history_<kind>.json 只保存一份历史（不再按节点 uid 分），
记录“运行工作流时真正被加载进这个画廊”的图，按时间倒序，去重、限量 100。

为什么不再用 uid：ComfyUI 每次加载工作流都可能重新生成/覆盖节点 properties 里的 uuid，
导致历史被拆散到多个 key 里、面板看不到。按画廊类型存则完全不需要 uid，稳定可靠。

文件：py/ 目录下 history_danbooru.json / history_civitai.json。
结构（新版）：{ "all": [ {"ts": 1699999999.0, "item": {...}}, ... ] }
旧版残留多 key（历史遗留的各个 uid）在读取时会被合并，不会丢失。
"""
import json
import os
import threading
import time

MAX_ITEMS = 100
_BUCKET = "all"   # 新版固定桶名（每种画廊一个文件，桶内只此一份）
_lock = threading.Lock()


def _path(base_dir, kind):
    return os.path.join(base_dir, f"history_{kind}.json")


def _read(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write(path, data):
    try:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
        return True
    except Exception as e:
        print(f"SuperGalleryHistory: 写入失败 {e}")
        return False


def _entry_id(item):
    if not isinstance(item, dict):
        return ""
    for k in ("id", "post_id", "image_url", "url", "preview_url"):
        v = item.get(k)
        if v:
            return str(v)
    return ""


def _collect_all(data):
    """把文件里所有桶（含旧版多 uid 残留）的记录合并成一份，去重、按时间倒序。"""
    entries = []
    seen = set()
    for lst in (data.values() if isinstance(data, dict) else []):
        if not isinstance(lst, list):
            continue
        for e in lst:
            if not (isinstance(e, dict) and isinstance(e.get("item"), dict)):
                continue
            iid = _entry_id(e.get("item"))
            if iid:
                if iid in seen:
                    continue
                seen.add(iid)
            entries.append(e)
    entries.sort(key=lambda e: float(e.get("ts") or 0), reverse=True)
    return entries


def record(base_dir, kind, items, node_key=None, max_items=None):
    """把一组“运行时加载的图”写进该画廊的历史（同图去重，条数上限见 max_items，默认 100）。
    node_key 参数仅为向后兼容保留，已忽略（不再按节点分桶）。"""
    try:
        cap = int(max_items) if max_items is not None else MAX_ITEMS
        if cap <= 0:
            cap = MAX_ITEMS
    except Exception:
        cap = MAX_ITEMS
    if isinstance(items, dict):
        items = [items]
    if not items:
        return
    try:
        path = _path(base_dir, kind)
        with _lock:
            data = _read(path)
            # 先把旧版多 key 的数据并到一个桶，之后的读写都只碰这个桶
            lst = _collect_all(data)
            now = time.time()
            for it in items:
                if not isinstance(it, dict):
                    continue
                iid = _entry_id(it)
                if iid:
                    lst = [e for e in lst
                           if not (isinstance(e, dict) and _entry_id(e.get("item")) == iid)]
                lst.insert(0, {"ts": now, "item": it})
            del lst[cap:]
            _write(path, {_BUCKET: lst})
    except Exception as e:
        print(f"SuperGalleryHistory: 记录失败 {e}")


def get(base_dir, kind, limit=None, node_key=None):
    """取该画廊的历史（合并所有残留桶），按时间倒序，最多 limit 条（默认 MAX_ITEMS）。"""
    data = _read(_path(base_dir, kind))
    lst = _collect_all(data)
    try:
        limit = max(1, int(limit)) if limit is not None else MAX_ITEMS
    except Exception:
        limit = MAX_ITEMS
    return lst[:limit]


def get_recent(base_dir, kind, limit=MAX_ITEMS, skip_key=None):
    """兼容旧调用名：等价于 get（）。"""
    return get(base_dir, kind, limit)


def clear(base_dir, kind, node_key=None):
    try:
        path = _path(base_dir, kind)
        with _lock:
            _write(path, {_BUCKET: []})
        return True
    except Exception:
        return False
