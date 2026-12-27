import torch
import os
import json
import html
import folder_paths
import comfy.sd
import comfy.utils
import comfy.lora
from server import PromptServer
from aiohttp import web
import numpy as np
from PIL import Image, ImageOps
import hashlib
import urllib.request
import urllib.error
import urllib.parse
import io
import base64
import re
import shutil
import zlib
import struct
import webbrowser
from urllib.parse import urlparse
import tempfile
import time
import asyncio
import functools
import math
import stat
import subprocess
import sqlite3
import importlib.util
import threading
from datetime import datetime, timezone
from collections import defaultdict

_LORA_PREVIEW_SUFFIXES = (".png", ".jpg", ".jpeg", ".webp", ".preview.png", ".preview.jpg", ".cover.png", ".cover.jpg")

# ── 写操作的跨站防护 ───────────────────────────────────────────────
# ComfyUI 默认没有鉴权，任何人只要能连上端口就能调这些路由。
# 这里不做账号体系（会破坏本机脚本调用），只挡「别的网站替你在后台发请求」：
#   1) 带 Origin / Referer 的，必须和本机同源，否则 403；
#   2) 明确标了 Content-Type 的，必须是 JSON（画廊删除那类另有自己的 raw 分支）。
# 没有这两个头的调用（curl、本地脚本、ComfyUI 自家的 fetchApi）照常放行。
def _local_hosts(request):
    hosts = {"127.0.0.1", "localhost", "[::1]", "::1"}
    # Host / X-Forwarded-Host 都是「这台服务自己的地址」：局域网 IP、反向代理域名都算同源。
    # 浏览器无法伪造成两者（受禁用头限制），所以信任它们是安全的。
    for header in ("Host", "X-Forwarded-Host"):
        host = (request.headers.get(header) or "").strip().lower().split(",")[0].strip()
        if host:
            hosts.add(host)
            hosts.add(host.split(":")[0])
    return hosts


def _origin_allowed(request):
    hosts = _local_hosts(request)
    for header in ("Origin", "Referer"):
        value = request.headers.get(header)
        if not value:
            continue
        netloc = urlparse(value).netloc.lower()
        if not netloc:
            continue
        return netloc in hosts or netloc.split(":")[0] in hosts
    return True  # 完全没带来源头：本机脚本 / curl，照常放行


def _write_guard(request):
    """写/删类路由的共用闸门：返回错误响应表示拒绝，返回 None 表示放行。"""
    if not _origin_allowed(request):
        print("⛔ [MA Loader] 拒绝跨站写请求:", request.headers.get("Origin") or request.headers.get("Referer"))
        return web.json_response({"status": "error", "message": "Cross-site request rejected"}, status=403)
    ctype = (request.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    # 本插件自己只用 JSON 和原始图片字节；text/plain 正是绕过预检的常用伪装，直接拒
    if ctype and not (ctype == "application/json" or ctype == "application/octet-stream"
                      or ctype.startswith("image/")):
        return web.json_response({"status": "error", "message": "Unsupported request type"}, status=415)
    return None


# 删除一律先进回收站：send2trash 不可用时才退回真正删除
try:
    from send2trash import send2trash as _send2trash
except Exception:  # 依赖缺失时不让插件起不来
    _send2trash = None


def _trash(path):
    """把文件送进系统回收站；没有 send2trash 就退化成 os.remove。"""
    if _send2trash is not None:
        _send2trash(path)
        return "trash"
    os.remove(path)
    return "remove"


# ── 路径输入校验 ───────────────────────────────────────────────
# 来自请求体 / sidecar 的路径片段先过字符串检查，再碰文件系统：
# Windows 上 "\\\\host\\share"、"//host/share" 会让系统带着当前账号凭据去连远端；
# 盘符相对路径（"C:foo"）、"../" 和以 / 或 \ 开头的值会跳出目标目录。
def _has_remote_or_drive_prefix(value):
    s = str(value or "").strip()
    if "\x00" in s:
        return True
    if s.startswith(("\\\\", "//", "\\", "/")):
        return True
    if len(s) >= 2 and s[1] == ":":
        return True
    return False


def _plain_file_name(value, *, allow_leading_underscore=False):
    """是单个纯文件名（不含路径分隔符、盘符、父级引用）时返回去空白后的名字，否则 None。"""
    name = str(value or "").strip()
    if not name or name in (".", ".."):
        return None
    if "\x00" in name or "/" in name or "\\" in name or ".." in name:
        return None
    if len(name) >= 2 and name[1] == ":":
        return None
    if not allow_leading_underscore and name.startswith("_"):
        return None
    return name


def _path_inside(path, root):
    """realpath 后判断 path 是否仍位于 root 之内（大小写不敏感比较，兼容 Windows）。"""
    try:
        real = os.path.normcase(os.path.realpath(path))
        base = os.path.normcase(os.path.realpath(root))
        return os.path.commonpath([real, base]) == base
    except (ValueError, OSError):
        return False


def _preset_file_path(preset_name):
    """预设名 → <preset_dir>/<name>.json；名字不是安全的纯文件名或结果逃出预设目录时返回 None。"""
    name = _plain_file_name(preset_name)
    if not name:
        return None
    base = get_preset_dir()
    target = os.path.join(base, name + ".json")
    if not _path_inside(target, base):
        return None
    # 必须直接落在预设目录下（不允许借名字落进子目录）
    try:
        if os.path.normcase(os.path.dirname(os.path.realpath(target))) != os.path.normcase(os.path.realpath(base)):
            return None
    except OSError:
        return None
    return target


# 删除一律先进回收站：send2trash 不可用时才退回真正删除
try:
    import cv2
    CV2_AVAILABLE = True
except ImportError:
    CV2_AVAILABLE = False

try:
    from utils import MagicUtils, load_shared_civitai_api_key, save_shared_civitai_api_key
except ImportError:
    from ..utils import MagicUtils, load_shared_civitai_api_key, save_shared_civitai_api_key

# Load the independent standard-library helper without executing core's SDNQ exports.
# ComfyUI may import this plugin under a generated package name, with no root on sys.path.
_lora_state_spec = importlib.util.spec_from_file_location(
    __name__ + "_metadata_state", os.path.join(os.path.dirname(os.path.dirname(__file__)), "core", "lora_metadata_state.py")
)
_lora_state_module = importlib.util.module_from_spec(_lora_state_spec)
_lora_state_spec.loader.exec_module(_lora_state_module)
LoraMetadataState = _lora_state_module.LoraMetadataState
_METADATA_KINDS = _lora_state_module.KINDS
_METADATA_SKIP_STATES = _lora_state_module.SKIP_STATES

_lm_spec = importlib.util.spec_from_file_location(
    __name__ + "_lm_sidecar", os.path.join(os.path.dirname(os.path.dirname(__file__)), "core", "lm_sidecar.py")
)
_lm_module = importlib.util.module_from_spec(_lm_spec)
_lm_spec.loader.exec_module(_lm_module)
lm_sidecar = _lm_module

_LM_META_CACHE = {}


def _lm_meta(lora_path):
    """读 LM sidecar，按 mtime+size 缓存；文件变动后自动失效。"""
    if not lora_path:
        return None
    path = lm_sidecar.sidecar_path(lora_path)
    try:
        st = os.stat(path)
        key = (st.st_mtime_ns, st.st_size)
    except OSError:
        _LM_META_CACHE.pop(path, None)
        return None
    hit = _LM_META_CACHE.get(path)
    if hit and hit[0] == key:
        return hit[1]
    meta = lm_sidecar.read(lora_path)
    if len(_LM_META_CACHE) > 4096:
        _LM_META_CACHE.clear()
    _LM_META_CACHE[path] = (key, meta)
    return meta


def _lm_info(lora_path):
    meta = _lm_meta(lora_path)
    if not meta:
        return {}
    rec_w, rec_src = lm_sidecar.recommended_weight(meta)
    rec_text = str(meta.get("recommended_weight_text") or "").strip()
    return {
        "title": lm_sidecar.title(meta),
        "notes": lm_sidecar.notes(meta),
        "trigger_words": lm_sidecar.trigger_words(meta),
        "base_model": str(meta.get("base_model") or "").strip(),
        "recommended_weight": rec_w,
        "recommended_weight_source": rec_src,
        # 12/08：范围文本与「是否已解析」也给前端，编辑窗口/重新添加才不会退回旧单值
        "recommended_weight_text": rec_text,
        "recommended_weight_checked": bool(meta.get("recommended_weight_checked")) if meta.get("recommended_weight_checked") is not None else None,
        "recommended_weight_ver": meta.get("recommended_weight_ver"),
        # 12/08：是否「显式写过」触发词/备注（含清空），前端据此判断空值要不要传播
        "trigger_words_set": bool(meta.get("trigger_words_set")),
        "notes_set": bool(meta.get("notes_set")),
    }


def _resolve_lora_preview(lora_path):
    """预览图优先级：LM sidecar/同目录 LM 图 > magicloradate > 同目录。"""
    if not lora_path:
        return None
    meta = _lm_meta(lora_path)
    if meta:
        path = lm_sidecar.preview_path(lora_path, meta)
        if path:
            return path
    dirname = os.path.dirname(lora_path)
    stem = os.path.splitext(os.path.basename(lora_path))[0]
    sub_dir = os.path.join(dirname, "magicloradate")
    for ext in _LORA_PREVIEW_SUFFIXES:
        candidate = os.path.join(sub_dir, stem + ext)
        if os.path.isfile(candidate):
            return candidate
    for ext in _LORA_PREVIEW_SUFFIXES:
        candidate = os.path.join(dirname, stem + ext)
        if os.path.isfile(candidate):
            return candidate
    return None


_LM_DB_CACHE = {"key": None, "map": {}}


def _lm_db_path():
    """找 LM 的模型库。新版是 cache/model/default.sqlite，旧版是 cache/model/comfyui.sqlite，
    且 model_cache/comfyui.sqlite 可能是几个月前的残留——所以取「最近被写过的那个」。"""
    base = os.path.join(os.environ.get("LOCALAPPDATA", ""), "ComfyUI-LoRA-Manager")
    best = None
    for rel in (("cache", "model", "default.sqlite"), ("cache", "model", "comfyui.sqlite"),
                ("model_cache", "comfyui.sqlite")):
        path = os.path.join(base, *rel)
        if not os.path.isfile(path):
            continue
        try:
            mt = os.path.getmtime(path)
        except OSError:
            mt = 0
        if best is None or mt > best[0]:
            best = (mt, path)
    return best[1] if best else None


def _norm_db_path(path):
    """把路径归一成「真实文件路径 + 小写正斜杠」。

    LM 库里存的是 folder_paths 登记的那份路径（如 <ComfyUI>/models/...），
    插件手上常拿到的是 realpath（<ComfyUI>/models/...）。两者经过 junction
    指向同一个文件，但字符串不同，直接用字符串比较会「库里有这行却查不到」。
    """
    raw = str(path or "").replace("\\", "/").strip()
    if not raw:
        return ""
    try:
        raw = os.path.realpath(raw.replace("/", os.sep)).replace("\\", "/")
    except Exception:
        pass
    return raw.lower()


def _lm_db_map():
    """只读读取 Lora-Manager 的模型库（file_path -> 记录），按文件 mtime 缓存。"""
    path = _lm_db_path()
    if not path:
        return {}
    try:
        st = os.stat(path)
        key = (path, st.st_mtime_ns, st.st_size)
    except OSError:
        return {}
    if _LM_DB_CACHE.get("key") == key:
        return _LM_DB_CACHE["map"]
    rows = {}
    try:
        con = sqlite3.connect("file:" + path.replace("\\", "/") + "?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        for r in con.execute("SELECT file_path, file_name, civitai_id, civitai_model_id, civitai_name, "
                             "trained_words, preview_url, base_model FROM models"):
            rows[_norm_db_path(r["file_path"])] = dict(r)
        con.close()
    except Exception as e:
        print(f"⚠️ [MA Loader] 读取 Lora-Manager 数据库失败: {e}")
        return {}
    _LM_DB_CACHE["key"] = key
    _LM_DB_CACHE["map"] = rows
    return rows


def _lm_db_row(lora_path):
    return _lm_db_map().get(_norm_db_path(lora_path)) if lora_path else None


def _lm_server_port():
    try:
        port = getattr(PromptServer.instance, "port", None)
        if port:
            return int(port)
    except Exception:
        pass
    return 8188


def _lm_push_preview(lora_path, preview_path):
    """用 Lora-Manager 的 replace-preview 接口把已存在的预览登记进它的库。"""
    try:
        if not preview_path or not os.path.isfile(preview_path):
            return False
        if os.path.getsize(preview_path) <= 0:
            return False
        with open(preview_path, "rb") as f:
            data = f.read()
        ext = os.path.splitext(preview_path)[1].lower()
        ctype = {".png": "image/png", ".webp": "image/webp"}.get(ext, "image/jpeg")
        boundary = "----maPreview" + hashlib.md5((lora_path + str(time.time())).encode("utf-8")).hexdigest()
        crlf = b"\r\n"
        parts = []
        parts.append(("--" + boundary).encode() + crlf)
        parts.append(
            ('Content-Disposition: form-data; name="preview_file"; filename="'
             + os.path.basename(preview_path) + '"').encode() + crlf
            + ("Content-Type: " + ctype).encode() + crlf + crlf
        )
        parts.append(data)
        parts.append(crlf + ("--" + boundary).encode() + crlf)
        parts.append(b'Content-Disposition: form-data; name="model_path"' + crlf + crlf)
        parts.append(str(os.path.abspath(lora_path)).replace("\\", "/").encode())
        parts.append(crlf + ("--" + boundary).encode() + crlf)
        parts.append(b'Content-Disposition: form-data; name="nsfw_level"' + crlf + crlf + b"0")
        parts.append(crlf + ("--" + boundary + "--").encode() + crlf)
        body = b"".join(parts)
        url = f"http://127.0.0.1:{_lm_server_port()}/api/lm/loras/replace-preview"
        req = urllib.request.Request(url, data=body, headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Content-Length": str(len(body)),
        })
        with urllib.request.urlopen(req, timeout=30) as resp:
            ok = resp.status == 200
        _LM_DB_CACHE["key"] = None
        _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
        return ok
    except Exception as e:
        print(f"⚠️ [MA Loader] 登记预览到 Lora-Manager 失败: {e}")
        return False


def _is_network_path(value):
    """网络共享路径（\\\\host\\share 或 //host/share）与含 NUL 的串：碰文件系统前先拒掉。"""
    s = str(value or "").strip()
    return (not s) or ("\x00" in s) or s.startswith(("\\\\", "//"))


def _lm_preview_usable(url):
    """LM 库里的 preview_url 是否指向一个能显示的文件。"""
    url = str(url or "").strip()
    if not url:
        return False
    if url.lower().startswith(("http://", "https://")):
        return True
    if _is_network_path(url):
        return False
    return os.path.isfile(url.replace("/", os.sep))


def _local_side_preview(model_path):
    """`.<模型名>_preview/` 目录里的第一张图（LM 官方支持这个约定，插件里也照搬）。"""
    stem = os.path.splitext(model_path)[0]
    folder = os.path.join(os.path.dirname(stem), "." + os.path.basename(stem) + "_preview")
    if not os.path.isdir(folder):
        return ""
    for fn in sorted(os.listdir(folder)):
        if fn.lower().endswith((".jpg", ".jpeg", ".png", ".webp")):
            return os.path.join(folder, fn)
    return ""


def _lm_preview_local(url):
    """LM 只是把 Civitai 远程图链存进库里时，它的卡片常常打不开（防盗链/需要代理），
    这种情况按「还缺封面」处理，换成真实落盘的本地图。"""
    url = str(url or "").strip()
    if not url or url.lower().startswith(("http://", "https://")):
        return False
    if _is_network_path(url):
        return False
    return os.path.isfile(url.replace("/", os.sep))


def _lm_ensure_preview(lora_path):
    """LM 库里没有可用预览但本地同目录有图时，把图登记给 LM，让它正常显示。

    本机没有图、但 sidecar 里已经存了 Civitai 版本信息时，先按版本里的图片现下一张，
    这样「信息下载成功但没封面」的模型也能补上（LM 自己下预览经常失败）。
    """
    row = _lm_db_row(lora_path)
    if not row or _lm_preview_local(row.get("preview_url")):
        return False
    # 插件自己认得的所有本地图位置（sidecar / magicloradate / 同目录 / .<name>_preview）都算，
    # 这样插件里看得见封面、LM 里却没有的那些，一律能用同一张图补上。
    preview = _resolve_lora_preview(lora_path) or _local_side_preview(lora_path)
    if not preview:
        preview = _ensure_local_preview(lora_path)
    if not preview:
        return False
    return _lm_push_preview(lora_path, preview)


# ===== 封面补全（LM 抓信息时经常只写 sidecar、不落图）=====
def _small_image_url(url):
    """Civitai 原图动辄 5~10MB，换成 450 宽的版本快 20 倍。"""
    return str(url or "").replace("/original=true/", "/width=450/")


def _pick_meta_image(meta):
    images = ((meta or {}).get("civitai") or {}).get("images") or []
    fallback = None
    for img in images:
        if not isinstance(img, dict) or not _is_allowed_preview_url(img.get("url")):
            continue
        if str(img["url"]).lower().endswith(".mp4"):
            continue
        if fallback is None:
            fallback = img
        if not img.get("nsfwLevel"):
            return img
    return fallback


def _set_sidecar_preview(model_path, preview_path):
    """把 preview_url 改成本地真实存在的图（原样保留其它字段）。"""
    sidecar = _base_sidecar_path(model_path)
    if not os.path.isfile(sidecar):
        return False
    try:
        with open(sidecar, "r", encoding="utf-8") as f:
            meta = json.load(f)
        if not isinstance(meta, dict):
            return False
        # 写相对 LoRA 目录的路径：lm_sidecar.preview_path 现在只接受相对图片路径
        rel = lm_sidecar.relative_preview_for_sidecar(model_path, preview_path)
        if not rel:
            print(f"⚠️ [MA Loader] 预览图不在 LoRA 目录内，未写入 sidecar preview_url: {model_path}")
            return False
        meta["preview_url"] = rel
        tmp = sidecar + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
        os.replace(tmp, sidecar)
        _LM_META_CACHE.pop(sidecar, None)
        return True
    except Exception as e:
        print(f"⚠️ [MA Loader] 写回 preview_url 失败 {model_path}: {e}")
        return False


def _ensure_local_preview(model_path):
    """本地缺图时按 sidecar 里的 Civitai 图片下一张，存成 <name>.webp 并写回 sidecar。"""
    existing = _base_preview_file(model_path)
    if existing:
        return existing
    meta = {}
    sidecar = _base_sidecar_path(model_path)
    if os.path.isfile(sidecar):
        try:
            with open(sidecar, "r", encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:
            meta = {}
    if not isinstance(meta, dict) or not meta.get("from_civitai"):
        return ""
    img = _pick_meta_image(meta)
    if not img:
        return ""
    img = dict(img)
    img["url"] = _small_image_url(img.get("url"))
    preview = _save_civitai_preview(img, os.path.splitext(model_path)[0])
    if preview:
        _set_sidecar_preview(model_path, preview)
    return preview


_PREVIEW_REPAIR = {"running": False, "kind": "", "total": 0, "done": 0, "ok": 0, "fail": 0}


def _repair_previews_job(kind):
    """把本机已有的封面重新登记给 LoRA Manager。

    判据不是「本地有没有图」（本机图通常都在，是 LM 库里那行的 preview_url 空着或指向废路径），
    而是「LM 那一行能不能用」：能用就跳过，不能用就拿本地图（本地也没有才现下）重新推给 LM。
    """
    state = _PREVIEW_REPAIR
    state.update(running=True, kind=kind, total=0, done=0, ok=0, fail=0, skipped=0)
    cats = ("loras",) if kind == "lora" else ("checkpoints", "diffusion_models", "unet")
    targets = []
    for cat in cats:
        for root in folder_paths.folder_names_and_paths.get(cat, ([], []))[0]:
            real_root = os.path.realpath(root)
            if not os.path.isdir(real_root):
                continue
            for dirpath, _dirs, files in os.walk(real_root):
                for fn in files:
                    if os.path.splitext(fn.lower())[1] not in _BASE_MODEL_EXTS:
                        continue
                    model_path = os.path.join(dirpath, fn)
                    row = _lm_db_row(model_path)
                    if not row:
                        # LM 库里没这条记录，属于它自己的扫描范围问题，这里不动
                        state["skipped"] += 1
                        continue
                    if _lm_preview_local((row or {}).get("preview_url")):
                        state["skipped"] += 1
                        continue
                    targets.append(model_path)
    state["total"] = len(targets)
    for model_path in targets:
        try:
            # 优先用本地已经存在的图（和插件卡片用的是同一套位置），本地真没有才现下一张
            if kind == "lora":
                preview = (_resolve_lora_preview(model_path)
                           or _local_side_preview(model_path)
                           or _ensure_local_preview(model_path))
            else:
                preview = _base_preview_file(model_path) or _ensure_local_preview(model_path)
            if not preview:
                state["fail"] += 1
            else:
                pushed = _lm_push_preview(model_path, preview) if kind == "lora" else _lm_sync_base_model(model_path)
                if pushed is False:
                    state["fail"] += 1
                else:
                    state["ok"] += 1
        except Exception as e:
            state["fail"] += 1
            print(f"⚠️ [MA Loader] 同步封面失败 {model_path}: {e}")
        state["done"] += 1
    state["running"] = False


def _lm_manager_file_path(lora_path):
    """LM 缓存里的 file_path 用正斜杠；反斜杠会被判定为「不在缓存中」。"""
    return os.path.abspath(lora_path).replace("\\", "/")


_LM_FETCH_ROUTE = {"checked": False, "available": False}


def _lm_fetch_metadata_via_manager(lora_path):
    """交给 Lora-Manager 自己的下载链处理，让它的 sidecar / 预览 / 数据库 / 缓存一起更新。

    返回 (是否处理成功, 提示文本)。LM 未安装、缓存里没有该模型或来源确实查不到时返回失败，
    由调用方回退到插件自身的爬取逻辑。
    """
    if _LM_FETCH_ROUTE["available"] is False and _LM_FETCH_ROUTE["checked"]:
        return False, "Lora-Manager 下载接口不可用"
    body = json.dumps({"file_path": _lm_manager_file_path(lora_path)}).encode("utf-8")
    url = f"http://127.0.0.1:{_lm_server_port()}/api/lm/loras/fetch-civitai"
    req = urllib.request.Request(url, data=body, headers={
        "Content-Type": "application/json",
        "Content-Length": str(len(body)),
    })
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            if resp.status != 200:
                return False, f"Lora-Manager 返回 HTTP {resp.status}"
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8")[:200]
        except Exception:
            pass
        # 只有「路由不存在」才说明 LM 没装；「模型不在缓存」时 LM 是好的，仍可回退自爬
        if e.code == 404 and "not found in cache" not in detail.lower():
            _LM_FETCH_ROUTE.update(checked=True, available=False)
        return False, f"Lora-Manager 下载接口不可用（HTTP {e.code}）{detail}"
    except Exception as e:
        _LM_FETCH_ROUTE.update(checked=True, available=False)
        return False, f"调用 Lora-Manager 下载接口失败: {e}"
    _LM_FETCH_ROUTE.update(checked=True, available=True)
    if not isinstance(payload, dict):
        return False, "Lora-Manager 返回格式异常"
    # LM 更新了自己的数据库和内存缓存，本地缓存必须立即失效，清单才能同步显示
    _LM_DB_CACHE["key"] = None
    _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
    if payload.get("success"):
        return True, ""
    return False, str(payload.get("error") or "Lora-Manager 未找到来源信息")


def _lm_is_complete(lora_path, meta=None):
    """Lora-Manager 是否会正常显示：数据库里有可用的预览图。"""
    row = _lm_db_row(lora_path)
    if row:
        # 严格按 Lora-Manager 数据库里的预览判断（它卡片就用这个字段）
        return _lm_preview_usable(row.get("preview_url"))
    meta = _lm_meta(lora_path) if meta is None else meta
    if not isinstance(meta, dict):
        return False
    cv = meta.get("civitai") if isinstance(meta.get("civitai"), dict) else {}
    if not (cv.get("id") and str(meta.get("model_name") or "").strip()):
        return False
    try:
        return bool(lm_sidecar.preview_path(lora_path, meta))
    except Exception:
        return False


def _lm_provided_kinds(lora_path):
    """只有完整的 LM 记录才算两项信息都已有；不完整的 sidecar 不作为信息来源。"""
    if not _lm_is_complete(lora_path):
        return {"txt": False, "image": False}
    return {"txt": True, "image": True}


def _cached_sha256(lora_path):
    """复用 Lora-Manager sidecar / <名>.sha256 里的完整哈希，避免重复读取整个模型文件。"""
    try:
        meta = _lm_meta(lora_path)
        value = str((meta or {}).get("sha256") or "").strip().lower()
        if re.fullmatch(r"[0-9a-f]{64}", value):
            return value
    except Exception:
        pass
    try:
        sidecar = os.path.splitext(lora_path)[0] + ".sha256"
        if os.path.isfile(sidecar):
            with open(sidecar, "r", encoding="utf-8", errors="ignore") as f:
                value = (f.read().strip().split() or [""])[0].lower()
            if re.fullmatch(r"[0-9a-f]{64}", value):
                return value
    except Exception:
        pass
    return None


def _lora_preview_relative(preview_path, lora_filename):
    """把绝对预览路径转成相对 lora 根目录的路径，兼容子文件夹预览。"""
    real = os.path.realpath(preview_path)
    try:
        roots = folder_paths.get_folder_paths("loras")
    except Exception:
        roots = []
    for root in roots:
        r = os.path.realpath(root)
        try:
            if os.path.commonpath((real, r)) == r:
                return os.path.relpath(real, r).replace("\\", "/")
        except ValueError:
            continue
    return os.path.join(os.path.dirname(lora_filename), os.path.basename(preview_path)).replace("\\", "/")
file_identity = _lora_state_module.file_identity
identity_matches = _lora_state_module.identity_matches
model_lock = _lora_state_module.model_lock
field_state = _lora_state_module.field_state

# Anima 2.9B（40 层）LoRA 内存层转换：仅在「加载」时把旧 28 层 Anima LoRA 的键名重映射，
# 不写盘、不改动原文件与缓存（详见 nodes/anima_lora_remap.py）。
# 模块缺失时整体降级为「不转换」，保证节点仍可正常工作。
try:
    from .anima_lora_remap import (
        remap_lora_state_dict_safe,
        is_anima_40_model,
        is_anima_model,
        STATUS_CONVERTED,
        STATUS_ALREADY_40,
        STATUS_NOT_ANIMA,
        STATUS_ERROR,
    )
    ANIMA_REMAP_AVAILABLE = True
except Exception:
    try:
        from anima_lora_remap import (
            remap_lora_state_dict_safe,
            is_anima_40_model,
            is_anima_model,
            STATUS_CONVERTED,
            STATUS_ALREADY_40,
            STATUS_NOT_ANIMA,
            STATUS_ERROR,
        )
        ANIMA_REMAP_AVAILABLE = True
    except Exception:
        ANIMA_REMAP_AVAILABLE = False
        remap_lora_state_dict_safe = None
        is_anima_40_model = lambda model: False  # noqa: E731
        is_anima_model = lambda model: False  # noqa: E731
        STATUS_CONVERTED = "converted"
        STATUS_ALREADY_40 = "already_40"
        STATUS_NOT_ANIMA = "not_anima"
        STATUS_ERROR = "error"


# --- LoRA 串（lora_chain）格式：仅本加载器识别，用于节点间传递 LoRA 列表 ---
MAGIC_LORA_CHAIN_KEY = "_magic_lora_chain"

def _parse_lora_chain(chain_in):
    """解析 lora串接受。
    合法格式为 dict: {"_magic_lora_chain": True, "loras": [...]}
    也兼容旧版 JSON 字符串格式。None / 空值返回空列表。
    """
    if chain_in is None:
        return []
    # 兼容旧版 JSON 字符串
    if isinstance(chain_in, str):
        if not chain_in.strip():
            return []
        try:
            chain_in = json.loads(chain_in)
        except (json.JSONDecodeError, TypeError):
            raise RuntimeError(
                "lora_chain_in received invalid data. Connect it to the lora_chain output of an upstream loader and nothing else."
            )
    if not isinstance(chain_in, dict) or chain_in.get(MAGIC_LORA_CHAIN_KEY) is not True:
        raise RuntimeError(
            "lora_chain_in did not receive a LoRA chain. Connect it to the lora_chain output of an upstream loader."
        )
    loras = chain_in.get("loras")
    if not isinstance(loras, list):
        return []
    return loras

def _serialize_lora_chain(items):
    """将 LoRA 列表打包为 lora串输出（dict 格式，作为 MAGIC_LORA_CHAIN 类型传递）。"""
    return {MAGIC_LORA_CHAIN_KEY: True, "loras": items}


def _lora_enabled(item):
    """后端唯一的「是否加载」判定，与前端 mplLoraEnabled 保持一致：缺省视为启用。"""
    if not isinstance(item, dict):
        return False
    value = item.get("enabled", True)
    if value is None:  # 缺省 / null 与前端一致，视为启用
        return True
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() not in ("false", "0", "no", "off", "")
    return bool(value)


def _trigger_enabled(item):
    """触发词独立开关（triggerEnabled），缺省视为开启，兼容旧工作流。"""
    value = item.get("triggerEnabled", True)
    if isinstance(value, str):
        return value.strip().lower() not in ("false", "0", "no", "off")
    return value is not False


def _active_trigger_text(item):
    """按行开关与单项屏蔽列表过滤后，实际要输出的触发词文本。"""
    if not _trigger_enabled(item):
        return ""
    text = str(item.get("tags") or item.get("triggerWords") or "").strip()
    if not text:
        return ""
    disabled = item.get("triggerDisabled")
    if not isinstance(disabled, list) or not disabled:
        return text
    disabled_norm = {str(x).strip().casefold() for x in disabled if str(x).strip()}
    if not disabled_norm:
        return text
    parts = [part.strip() for part in re.split(r"[\r\n,，;；]+", text) if part.strip()]
    if not parts:
        return text
    kept = [part for part in parts if part.casefold() not in disabled_norm]
    return ", ".join(kept)


CHAIN_LOADER_TYPES = ("MAPowerLoraLoader", "MagicPowerLoraLoader")


def _chain_continues_to_loader(prompt, node_id):
    """从完整 prompt 判断本节点的 lora串输出 是否交给了一个「会加载」的下游。

    只有真正接手加载的节点才算链继续：下游要么也接了本节点的 model 输出（说明在链上），
    要么本身就是 LoRA 加载器。PreviewAny 之类的调试节点也会吃 lora串输出，但不会加载，
    把它们算成下游会让本节点静默跳过加载。
    返回 None 表示无法判断（缺 prompt / node_id），调用方回退到前端注入值。
    """
    if not isinstance(prompt, dict) or node_id in (None, ""):
        return None
    own = str(node_id)
    chain_consumers, model_consumers = [], set()
    for other_id, node in prompt.items():
        inputs = (node or {}).get("inputs")
        if not isinstance(inputs, dict):
            continue
        for value in inputs.values():
            if not isinstance(value, list) or len(value) < 2 or str(value[0]) != own:
                continue
            if value[1] == 2:
                chain_consumers.append(str(other_id))
            elif value[1] == 0:
                model_consumers.add(str(other_id))
    for consumer_id in chain_consumers:
        if consumer_id in model_consumers:
            return True
        if ((prompt.get(consumer_id) or {}).get("class_type")) in CHAIN_LOADER_TYPES:
            return True
    return False


class MAPowerLoraLoader:
    @classmethod
    def VALIDATE_INPUTS(cls, lora_stack):
        """Validate every enabled LoRA in the serialized stack before execution.

        The visible LoRA picker is implemented by the frontend and stored in a
        hidden JSON widget, so ComfyUI's normal combo-value validation cannot
        detect files removed after a workflow was saved. Keep the validation at
        the node boundary to avoid silently applying an empty LoRA.
        """
        try:
            stack_data = json.loads(lora_stack) if isinstance(lora_stack, str) and lora_stack.strip() else []
        except (TypeError, ValueError):
            return "lora_stack contains invalid LoRA data"

        if isinstance(stack_data, dict):
            items = []
            for folder in stack_data.get("folders", []):
                if isinstance(folder, dict):
                    items.extend(folder.get("loras") or [])
            items.extend(stack_data.get("loras") or [])
        elif isinstance(stack_data, list):
            items = stack_data
        else:
            items = []

        missing = []
        for item in items:
            if not isinstance(item, dict) or not _lora_enabled(item):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            path = folder_paths.get_full_path("loras", name)
            if not path or not os.path.isfile(path):
                missing.append(name)

        if missing:
            shown = ", ".join(missing[:8])
            if len(missing) > 8:
                shown += f", ... (+{len(missing) - 8})"
            return f"Missing LoRA file(s): {shown}"
        return True

    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "lora_stack": ("STRING", {"default": "[]", "multiline": False,
                                          "tooltip": "Serialized LoRA list managed by the node UI. Do not edit manually."}),
            },
            "optional": {
                "model": ("MODEL", {"tooltip": "Model to patch with LoRAs."}),
                "clip": ("CLIP", {"tooltip": "Optional CLIP to patch with the matching LoRA weights."}),
                "lora_chain_in": ("MAGIC_LORA_CHAIN", {"tooltip": "LoRA chain from an upstream loader; only the terminal loader applies LoRAs."}),
            },
            "hidden": {
                # int8_mode 仅为向后兼容旧工作流的 widgets_values 索引占位，节点完全忽略其值。
                # ComfyUI 官方 model_patcher.py 已原生支持 INT8/FP8 等量化权重的 LoRA 应用。
                "int8_mode": ("STRING", {"default": "none"}),
                "sdnq_mode": ("STRING", {"default": "none"}),
                "klein_mode": ("STRING", {"default": "auto"}),
                "adaptive_mode": ("BOOLEAN", {"default": False}),  # 自适应模式：自动检测模型类型选择合适模式
                "anima_mode": ("STRING", {"default": "none"}),  # 已废弃：仅为向后兼容旧工作流保留占位，节点忽略其值（Anima 2.9B 现由官方标准 LoRA 加载路径直接支持）
                "lora_chain_connected": ("BOOLEAN", {"default": True}),  # 由前端根据图连接注入：未连接=链末端
                "unique_id": "UNIQUE_ID",  # 仅用于日志/链末端自检：同图有多个加载器时可分辨是谁
                "prompt": "PROMPT",  # 用于后端自检链末端，不依赖前端注入
            }
        }

    RETURN_TYPES = ("MODEL", "STRING", "MAGIC_LORA_CHAIN", "CLIP")
    RETURN_NAMES = ("model", "trigger_words", "lora_chain", "clip")
    FUNCTION = "apply_loras"
    CATEGORY = "✨ Magic Assistant"

    # 类级别缓存：存储已加载的 LoRA 数据
    # 键: (lora_path, weight) 元组
    # 值: 加载的 lora dict
    _loaded_loras = {}

    # 类级别缓存：LoRA 元数据（与官方 load_torch_file(return_metadata=True) 一致）
    # 键: (lora_path, weight) 元组，值: lora_metadata（dict 或 None）
    _lora_metadata_cache = {}

    # 类级别：本次执行使用的 LoRA 缓存键集合（用于执行后清理未使用的缓存）
    # 使用类属性确保在多次运行间正确追踪
    _current_run_used_keys = set()

    @classmethod
    def _mark_lora_used(cls, cache_key):
        """标记本次运行使用了某个 LoRA 缓存"""
        cls._current_run_used_keys.add(cache_key)

    @classmethod
    def _reset_used_tracking(cls):
        """重置追踪状态，在每次 apply_loras 开始时调用"""
        cls._current_run_used_keys = set()

    @classmethod
    def _get_cached_lora(cls, lora_path, weight):
        """从缓存获取 LoRA 数据，或加载并缓存。

        与官方 LoraLoader 同步：使用 comfy.utils.load_torch_file(..., safe_load=True,
        return_metadata=True) 读取 LoRA 元数据，并在应用时通过 lora_metadata 传给
        comfy.sd.load_lora_for_models（官方现版本的 LoRA 元数据机制）。

        返回 (lora_dict, lora_metadata)，lora_metadata 可能为 None。
        """
        cache_key = (lora_path, weight)
        cls._mark_lora_used(cache_key)  # 记录本次使用了该 LoRA
        if cache_key in cls._loaded_loras:
            print(f"   💾 [Cache Hit] {os.path.basename(lora_path)} (weight={weight})")
            return cls._loaded_loras[cache_key], cls._lora_metadata_cache.get(cache_key)

        lora, lora_metadata = comfy.utils.load_torch_file(
            lora_path, safe_load=True, return_metadata=True
        )
        cls._loaded_loras[cache_key] = lora
        cls._lora_metadata_cache[cache_key] = lora_metadata
        return lora, lora_metadata

    @classmethod
    def _cleanup_unused_lora_cache(cls):
        """清理本次执行中未使用的 LoRA 缓存，释放内存"""
        if not cls._loaded_loras:
            return
        
        # 找出本次执行未使用的缓存项
        unused_keys = set(cls._loaded_loras.keys()) - cls._current_run_used_keys
        if not unused_keys:
            return
        
        # 清除未使用的缓存并释放内存
        cleared_count = 0
        for cache_key in unused_keys:
            lora_data = cls._loaded_loras.get(cache_key)
            if lora_data is not None:
                cleared_count += 1
                # 遍历所有张量并移动到 CPU 然后删除（帮助释放 GPU 内存）
                for key in list(lora_data.keys()):
                    tensor = lora_data[key]
                    if hasattr(tensor, 'cpu'):
                        try:
                            tensor = tensor.cpu()
                        except Exception:
                            pass
                    del tensor
                # 清除字典中的引用
                lora_data.clear()
            del cls._loaded_loras[cache_key]
            cls._lora_metadata_cache.pop(cache_key, None)
        
        print(f"   🧹 [Cache Cleanup] 已释放 {cleared_count} 个未使用 LoRA 的缓存")
        cls._current_run_used_keys = set()  # 重置追踪状态

    @classmethod
    def _clear_lora_cache(cls, lora_path=None):
        """清除缓存，可指定清除特定路径或全部"""
        if lora_path is None:
            cls._loaded_loras.clear()
            cls._lora_metadata_cache.clear()
        else:
            # 清除与该路径相关的所有缓存项
            keys_to_remove = [k for k in cls._loaded_loras if k[0] == lora_path]
            for k in keys_to_remove:
                del cls._loaded_loras[k]
                cls._lora_metadata_cache.pop(k, None)

    # 检测模型是否为 SDNQ 模型（DiffusionPipeline 或 Magic SDNQ Loader 的 wrapper）
    @staticmethod
    def is_sdnq_model(model):
        """检测模型是否为 SDNQ 模型（diffusers DiffusionPipeline 或 Magic SDNQ Loader 的 pipeline wrapper）"""
        try:
            from diffusers import DiffusionPipeline

            if isinstance(model, DiffusionPipeline):
                return True

            if hasattr(model, 'get_pipeline'):
                pipeline = model.get_pipeline()
                if isinstance(pipeline, DiffusionPipeline):
                    return True

            if hasattr(model, 'unet') or hasattr(model, 'transformer'):
                if hasattr(model, 'text_encoder') or hasattr(model, 'vae'):
                    return True

            return False
        except ImportError:
            return False
        except Exception:
            return False

    # 检测模型是否为 Klein 模型（ComfyFlux2KleinWrapper）
    @staticmethod
    def is_klein_model(model):
        """检测模型是否为 Klein 模型（由 Magic Nunchaku FLUX.2 Klein Loader 加载）。"""
        try:
            if not hasattr(model, 'model') or not hasattr(model.model, 'diffusion_model'):
                return False
            wrapper_cls_name = type(model.model.diffusion_model).__name__
            return wrapper_cls_name == "ComfyFlux2KleinWrapper"
        except Exception:
            return False


    # 检测模型是否为 SDNQ 模型（DiffusionPipeline 或 Magic SDNQ Loader 的 wrapper）
    @staticmethod
    def get_preview_path(lora_name):
        try:
            lora_path = folder_paths.get_full_path("loras", lora_name)
            if lora_path is None: return None
            return _resolve_lora_preview(lora_path)
        except Exception:
            return None

    def apply_loras(self, lora_stack, model=None, clip=None, adaptive_mode=False, sdnq_mode="none", klein_mode="auto", anima_mode="none", **kwargs):
        """
        应用 LoRA
        sdnq_mode: "none" (默认), "sdnq" (SDNQ 模式，用于 DiffusionPipeline)
        klein_mode: "none" | "klein" | "auto" (auto 在自适应模式或自动检测时使用)
        链末端由「lora串输出」是否被连接判定：未连接则为末端，末端才加载 LoRA 并需连接 model。

        注意：ComfyUI 官方已在 model_patcher.py 中提供 INT8 等量化权重的 LoRA 支持
        （应用补丁后调用 comfy.float.stochastic_rounding 把结果舍入回权重的原始 dtype），
        因此本加载器与官方 LoraLoader 的默认路径完全一致，可自动处理 FP8/INT8/INT4 等
        量化模型，无需任何特殊适配。
        """
        # 重置本次执行使用的 LoRA 追踪（每次运行独立追踪）
        MAPowerLoraLoader._reset_used_tracking()

        # -------------------------
        # 调试开关：MAGIC_ASSISTANT_DEBUG
        # -------------------------
        # 用途：排查前端传入的隐藏参数（adaptive/sdnq/klein 等）是否正确。
        # 为什么需要：ComfyUI 的 workflow/节点属性在不同版本之间可能出现“旧数据污染”或类型漂移（例如 true/false 字符串），
        # 这会导致模式判断错误。打开此开关可以打印关键字段，快速定位是前端注入、workflow 保存，还是后端解析出了问题。
        #
        # 开启方式：在启动 ComfyUI 的环境变量中设置：
        #   MAGIC_ASSISTANT_DEBUG=1
        # 示例（Windows PowerShell）：
        #   $env:MAGIC_ASSISTANT_DEBUG=1; python main.py
        # 或者写进你的启动脚本/快捷方式环境。
        #
        # 注意：开启后会打印较多日志，建议仅在排障期间开启。
        debug_enabled = os.getenv("MAGIC_ASSISTANT_DEBUG", "").strip().lower() in {"1", "true", "yes", "y", "on"}
        node_id = kwargs.get("unique_id")
        node_tag = f"节点#{node_id} " if node_id not in (None, "") else ""

        if debug_enabled:
            # [DEBUG] 打印 adaptive_mode 的原始输入值，用于排查模式判断错误
            print(f"[DEBUG] adaptive_mode 原始值: {repr(adaptive_mode)} (type={type(adaptive_mode).__name__})", flush=True)

            # [DEBUG] 打印 kwargs 中的相关字段（前端隐藏字段 / 串接字段）
            debug_kwargs = {
                k: v
                for k, v in kwargs.items()
                if any(x in k for x in ["adaptive", "mode", "klein", "sdnq", "chain"])
            }
            if debug_kwargs:
                print(f"[DEBUG] kwargs 中的相关字段: {debug_kwargs}", flush=True)

        # 确保 adaptive_mode 是正确的布尔值（处理前端可能传递的字符串 "false" / "true"）
        # 说明：
        # - 前端隐藏 widget 是 text 类型，历史原因可能传递字符串。
        # - 这里统一转换为 Python bool，后续逻辑只看 bool。
        if isinstance(adaptive_mode, str):
            adaptive_mode = adaptive_mode.strip().lower() == "true"
        adaptive_mode = bool(adaptive_mode)
        if debug_enabled:
            print(f"[DEBUG] adaptive_mode 转换后: {adaptive_mode}", flush=True)

        # 链末端判定：优先用后端从 prompt 自检（不依赖前端脚本是否加载/是否被缓存旧版），
        # 自检不可用时才回退到前端注入的字段（未注入时默认 True＝非末端，避免误加载）。
        derived_chain_end = _chain_continues_to_loader(kwargs.get("prompt"), node_id)
        if derived_chain_end is None:
            lora_output_connected = kwargs.get("lora_chain_connected", True)
            chain_end = not lora_output_connected
        else:
            chain_end = not derived_chain_end
            frontend_flag = kwargs.get("lora_chain_connected", None)
            if frontend_flag is not None and bool(frontend_flag) == bool(chain_end):
                print(f"⚠️ [MagicPowerLora] {node_tag}chain-end check disagreed with the frontend flag (backend chain_end={chain_end}); using the backend result")

        # ---------- 解析 lora_chain_in（MAGIC_LORA_CHAIN 类型，由 ComfyUI 自动传递）----------
        lora_chain_in = kwargs.get("lora_chain_in", None)
        try:
            received_list = _parse_lora_chain(lora_chain_in)
        except RuntimeError as e:
            raise RuntimeError(str(e))

        # ---------- 本节点 lora_stack 解析 ----------
        try:
            if not isinstance(lora_stack, str) or not lora_stack.strip():
                stack_data = []
            else:
                stack_data = json.loads(lora_stack)
        except Exception:
            stack_data = []

        own_items = []
        if isinstance(stack_data, dict):
            if "folders" in stack_data:
                for f in stack_data["folders"]:
                    if f.get("loras"):
                        own_items.extend([l for l in f["loras"] if _lora_enabled(l)])
            if "loras" in stack_data:
                own_items.extend([l for l in stack_data["loras"] if _lora_enabled(l)])
        elif isinstance(stack_data, list):
            own_items = [l for l in stack_data if _lora_enabled(l)]

        # 合并顺序：本节点 + 接收到的（本节点在上，接收到的在下）
        merged = own_items + received_list
        lora_chain_out = _serialize_lora_chain(merged)

        # 链末端但未收到上游时提示：可能上游加载器未参与执行（依赖未进 prompt/执行列表）
        if chain_end and len(received_list) == 0:
            print(f"💡 [MagicPowerLora] Terminal loader: this node has {len(own_items)} LoRA(s) but received no upstream chain. If an upstream loader's lora_chain output is wired to this node's lora_chain_in input, save the workflow and run the full graph (not a partial execution).")

        # ---------- 非链末端：只传出 lora 串，不加载；不要求 model ----------
        if not chain_end:
            print(f"⏭️ [MagicPowerLora] {node_tag}非链末端：本节点 {len(own_items)} 个 LoRA 不在此节点加载，交由下游加载器处理（共 {len(merged)} 个）")
            # 非链末端：model / clip 原样透传给下游，不在此节点 patch。
            return (model, "", lora_chain_out, clip)

        # ---------- 链末端：必须连接 model ----------
        if model is None:
            raise RuntimeError("The terminal loader (whose lora_chain output is not connected to another loader) must have its model input connected.")
        out_model = model
        # clip 是可选端口：没接时保持 None，加载函数会安全跳过 CLIP patch。
        out_clip = clip
        active_tags = []

        items_to_process = merged  # 末端用合并后的整链列表加载

        # 检测模型类型
        is_sdnq = self.is_sdnq_model(out_model)
        is_klein = self.is_klein_model(out_model)

        # ========== 自适应模式检测 ==========
        if adaptive_mode:
            print(f"🔄 [MagicPowerLora] 自适应模式：检测到 Klein={is_klein}, SDNQ={is_sdnq}")
            if is_klein:
                klein_mode = "klein"
                sdnq_mode = "none"
                print(f"   → 自动切换到 Klein 模式")
            elif is_sdnq:
                sdnq_mode = "sdnq"
                print(f"   → 自动切换到 SDNQ 模式")
            else:
                sdnq_mode = "none"
                klein_mode = "none"
                print(f"   → 自动切换到标准模式（与官方 LoraLoader 一致，INT8/FP8 等量化模型由 model_patcher 自动处理）")
        # ====================================

        # 确保 klein_mode 有值（前端未注入时默认 "auto"）
        if isinstance(klein_mode, str):
            if klein_mode.lower() == "true":
                klein_mode = "klein"
            elif klein_mode.lower() == "false":
                klein_mode = "none"
        if klein_mode is None:
            klein_mode = "auto"

        if sdnq_mode == "sdnq" and not is_sdnq:
            print(f"⚠️ [MagicPowerLora] SDNQ 模式已启用，但模型似乎不是 SDNQ 模型（DiffusionPipeline），将回退到标准模式")
            sdnq_mode = "none"
        if sdnq_mode == "none" and is_sdnq:
            print(f"💡 [MagicPowerLora] 检测到 SDNQ 模型（DiffusionPipeline），建议在设置中启用 SDNQ 模式")
        if klein_mode == "klein" and not is_klein:
            print(f"⚠️ [MagicPowerLora] Klein 模式已启用，但模型似乎不是 Klein 模型，将回退到标准模式")
            klein_mode = "none"
        if klein_mode == "none" and is_klein:
            print(f"💡 [MagicPowerLora] 检测到 Klein 模型（Nunchaku FLUX.2 Klein），建议在设置中启用 Klein 模式")

        mode_str = f"{sdnq_mode}" if sdnq_mode == "sdnq" else (f"{klein_mode}" if klein_mode == "klein" else "standard")
        adaptive_str = f" (Adaptive)" if adaptive_mode else ""
        
        # 如果没有LoRA需要加载，直接返回（不做任何加载尝试）
        if not items_to_process:
            print(f"🚀 [MagicPowerLora] {node_tag}链末端：无 LoRA 需要加载")
            return (out_model, "", lora_chain_out, clip)
        
        print(f"🚀 [MagicPowerLora] {node_tag}链末端：加载 {len(items_to_process)} 个 LoRA（含串接）... (Mode: {mode_str}{adaptive_str})")

        # 根据模式选择加载方式
        if klein_mode == "klein" and is_klein:
            # Klein/nunchaku 的 update_lora_params 每次调用都会先重置旧 LoRA。
            # 因此多 LoRA 必须先 compose 成一个 state dict，再一次性应用。
            try:
                wrapper = out_model.model.diffusion_model
                wrapper.reset_lora()
                print(f"   [Klein] 已重置旧 LoRA")
            except Exception as e:
                wrapper = None
                print(f"   ⚠️ [Klein] 重置旧 LoRA 失败: {e}")

            klein_loras = []
            for item in items_to_process:
                lora_name = item.get("name", "").strip()
                weight = float(item.get("weight", 1.0))
                if not lora_name:
                    continue

                lora_path = folder_paths.get_full_path("loras", lora_name)
                if lora_path is None:
                    print(f"⚠️ [MagicPowerLora] Klein LoRA not found: {lora_name}")
                    continue

                klein_loras.append((lora_path, weight, lora_name, item))
                print(f"   [Klein] Queued: {lora_name} (strength={weight})")

            if wrapper is not None and klein_loras:
                klein_applied = False
                try:
                    if len(klein_loras) == 1:
                        lora_path, weight, lora_name, _item = klein_loras[0]
                        wrapper.update_lora_params(lora_path, strength=weight)
                        print(f"   ✅ Applied (Klein): {lora_name} (strength={weight})")
                    else:
                        try:
                            from nunchaku.lora.common import compose_lora
                        except Exception:
                            from nunchaku.lora.common.compose import compose_lora

                        lora_specs = [(lora_path, weight) for lora_path, weight, _name, _item in klein_loras]
                        composed_lora = compose_lora(lora_specs)
                        wrapper.update_lora_params(composed_lora, strength=1.0)
                        names = ", ".join(name for _path, _weight, name, _item in klein_loras)
                        print(f"   ✅ Applied (Klein Compose): {len(klein_loras)} LoRA(s) mixed -> {names}")
                    klein_applied = True
                except Exception as e:
                    print(f"   ❌ Failed (Klein Compose): {e}")
                if klein_applied:
                    # 触发词开关独立生效，但只在 LoRA 真正加载成功后才输出
                    for _path, _weight, _name, _item in klein_loras:
                        active_text = _active_trigger_text(_item)
                        if active_text:
                            active_tags.append(active_text)
            elif wrapper is not None:
                print(f"   ℹ️ [Klein] No valid LoRA to apply")

        elif sdnq_mode == "sdnq" and is_sdnq:
            # SDNQ 模式 - 链末端：先全局卸载，再按合并列表顺序加载（与 comfyui-sdnq 每次运行先卸再加载一致）
            sdnq_success = False
            try:
                from diffusers import DiffusionPipeline
                diffusers_ok = True
            except ImportError:
                print(f"❌ [MagicPowerLora] SDNQ 模式需要 diffusers 库，但未安装。")
                diffusers_ok = False

            if diffusers_ok:
                pipeline = out_model.get_pipeline() if hasattr(out_model, 'get_pipeline') else out_model
                if not isinstance(pipeline, DiffusionPipeline):
                    print(f"   ⚠️ [MagicPowerLora] SDNQ 模式需要 DiffusionPipeline，当前 model: {type(out_model).__name__}, pipeline: {type(pipeline).__name__}")
                else:
                    print(f"   [SDNQ] Pipeline: {type(pipeline).__name__}，链末端：先全局卸载再加载 {len(items_to_process)} 个 LoRA...")
                    if hasattr(pipeline, 'unload_lora_weights'):
                        pipeline.unload_lora_weights()
                        print(f"   [SDNQ] 已全局卸载")
                    lora_adapters = []
                    lora_weights = []

                    for idx, item in enumerate(items_to_process):
                        lora_name = item.get("name", "").strip()
                        weight = float(item.get("weight", 1.0))
                        if not lora_name:
                            continue
                        lora_path = None
                        try:
                            lora_path = folder_paths.get_full_path("loras", lora_name) or folder_paths.get_full_path("loras", lora_name.replace("\\", "/"))
                        except Exception:
                            pass
                        if not lora_path or not os.path.isfile(lora_path):
                            print(f"   ⚠️ [SDNQ] LoRA 未找到: {lora_name}")
                            continue
                        try:
                            is_local_file = os.path.exists(lora_path) and os.path.isfile(lora_path)
                            path_hash = abs(hash(os.path.normpath(lora_path))) % (10 ** 8)
                            adapter_name = f"lora_{path_hash}_{idx}"
                            print(f"   [SDNQ] Loading ({adapter_name})... {lora_name} (strength: {weight})")
                            if is_local_file:
                                pipeline.load_lora_weights(
                                    os.path.dirname(lora_path),
                                    weight_name=os.path.basename(lora_path),
                                    adapter_name=adapter_name
                                )
                            else:
                                pipeline.load_lora_weights(lora_path, adapter_name=adapter_name)
                            lora_adapters.append(adapter_name)
                            lora_weights.append(weight)
                            print(f"   ✅ Applied (SDNQ): {lora_name} (strength: {weight})")
                            sdnq_success = True
                        except Exception as e:
                            import traceback
                            print(f"   ❌ Failed (SDNQ): {lora_name}")
                            traceback.print_exc()
                            continue
                        active_text = _active_trigger_text(item)
                        if active_text:
                            active_tags.append(active_text)
                    if lora_adapters:
                        try:
                            pipeline.set_adapters(lora_adapters, adapter_weights=lora_weights)
                            print(f"   ✅ [SDNQ] {len(lora_adapters)} LoRA(s) active")
                            sdnq_success = True
                        except Exception as e:
                            print(f"   ⚠️ [SDNQ] Failed to set adapter weights: {e}")
                            sdnq_success = False
                    elif items_to_process:
                        print(f"   ℹ️ [SDNQ] No LoRAs to load (本链均加载失败)")
                        sdnq_success = False

            if not sdnq_success and (sdnq_mode == "sdnq" and is_sdnq):
                print(f"   ⚠️ [MagicPowerLora] SDNQ LoRA 加载失败，无法回退到标准模式（SDNQ 模型与 ComfyUI 标准 LoRA 不兼容）")
                print(f"   💡 Troubleshooting（与 comfyui-sdnq 源节点一致）：")
                print(f"      1. 确认 LoRA 文件存在（.safetensors），路径格式与 loras 文件夹内一致")
                print(f"      2. 确认 LoRA 与当前 SDNQ 模型架构兼容（Flux2Klein 需 Flux2Klein 专用 LoRA）")
                print(f"      3. 可在 comfyui-sdnq 独立采样器中验证该 LoRA 是否能加载")
                print(f"      4. 或尝试不使用 LoRA 运行")
        
        else:
            # 标准模式（默认）或回退模式
            # 与官方 LoraLoader 默认行为一致；ComfyUI 的 model_patcher.py 会在应用补丁后
            # 通过 comfy.float.stochastic_rounding 把权重舍入到 weight.dtype（如 torch.int8），
            # 因此 FP8/INT8/INT4 等量化模型也走这条路径，无需任何额外处理。
            for item in items_to_process:
                lora_name = item.get("name")
                weight = float(item.get("weight", 1.0))
                # LORA 串携带独立的 CLIP 权重；本节点已有 CLIP 端口，此处按该权重
                # 真正应用到文本编码器（与官方 LoraLoader 的 strength_clip 一致）。
                # 未接 CLIP 端口时 out_clip=None，load_lora_for_models 会安全跳过 CLIP patch。
                clip_weight = float(item.get("clipWeight", weight))
                if not lora_name: continue

                lora_path = folder_paths.get_full_path("loras", lora_name)
                if lora_path is None:
                    print(f"⚠️ [MagicPowerLora] Lora not found: {lora_name}")
                    continue

                try:
                    # 使用缓存加载 LoRA（与官方 LoraLoader 同步：带回 lora_metadata）
                    lora, lora_metadata = MAPowerLoraLoader._get_cached_lora(lora_path, weight)
                    # 与 model 一样逐条累积：每条 LoRA 的 CLIP patch 叠加上一条的结果。
                    out_model, out_clip = comfy.sd.load_lora_for_models(
                        out_model, out_clip, lora, weight, clip_weight, lora_metadata=lora_metadata
                    )
                    print(f"   ✅ Applied: {lora_name} (weight={weight}, clipWeight={clip_weight})")
                    # 触发词开关独立生效，但只在 LoRA 真正加载成功后才输出
                    active_text = _active_trigger_text(item)
                    if active_text:
                        active_tags.append(active_text)
                except Exception as e:
                    print(f"   ❌ Failed: {lora_name} -> {e}")

        final_text = ", ".join(active_tags)
        
        # 执行完成后清理未使用的 LoRA 缓存，释放内存
        MAPowerLoraLoader._cleanup_unused_lora_cache()
        
        return (out_model, final_text, lora_chain_out, out_clip)

# --- API 接口 ---

async def _run_blocking(fn, *args, **kwargs):
    """Run sync work off the event loop (Python 3.8: no asyncio.to_thread)."""
    if kwargs:
        call = functools.partial(fn, *args, **kwargs)
    else:
        call = lambda: fn(*args)
    if hasattr(asyncio, "to_thread"):
        if kwargs:
            loop = asyncio.get_running_loop()
            return await loop.run_in_executor(None, call)
        return await asyncio.to_thread(fn, *args)
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, call)


def _coerce_version_number(v):
    """Civitai versionNumber may be int, float, str, or null; avoid TypeError on compare."""
    if v is None:
        return 0.0
    if isinstance(v, bool):
        return float(int(v))
    if isinstance(v, (int, float)):
        x = float(v)
        if x != x or x in (float("inf"), float("-inf")):
            return 0.0
        return x
    if isinstance(v, str):
        s = v.strip()
        if not s:
            return 0.0
        try:
            return float(s)
        except ValueError:
            return 0.0
    return 0.0


def _normalize_civitai_version_id(vid):
    if vid is None or isinstance(vid, bool):
        return None
    if isinstance(vid, int):
        return vid
    if isinstance(vid, float):
        if vid != vid or vid in (float("inf"), float("-inf")):
            return None
        return int(vid)
    if isinstance(vid, str) and vid.strip().isdigit():
        return int(vid.strip())
    return None


def _civitai_version_display(ver):
    """Civitai often omits versionNumber on model.modelVersions[]; use name or id."""
    if not isinstance(ver, dict):
        return ""
    num = ver.get("versionNumber")
    if num is not None and str(num).strip() != "":
        n = _coerce_version_number(num)
        if n == int(n):
            return f"v{int(n)}"
        return f"v{n}"
    name = (ver.get("name") or "").strip()
    if name:
        return name
    iv = _normalize_civitai_version_id(ver.get("id"))
    if iv is not None:
        return f"#{iv}"
    return "?"


def _parse_civitai_dt(s):
    if not s or not isinstance(s, str):
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except Exception:
        return None


def _klein_b_variant(s):
    """
    Flux.2 Klein 4B / 9B 等需区分，不能笼统归为 flux。
    返回 '4' | '9' | ''；避免 14b 误匹配 4b。
    """
    if not s:
        return ""
    low = s.lower()
    if re.search(r"(?<![0-9])9\s*b\b", low) or re.search(r"(?<![0-9a-z])9b(?![0-9a-z])", low):
        return "9"
    if re.search(r"(?<![0-9])4\s*b\b", low) or re.search(r"(?<![0-9a-z])4b(?![0-9a-z])", low):
        return "4"
    return ""


def _normalize_base_model(bm):
    """将 baseModel 字符串归一化为可比对的内部标识符（含 Klein 4B/9B 等细粒度）。"""
    if not bm or not isinstance(bm, str):
        return ""
    s = bm.strip().lower()
    s_nospace = re.sub(r"\s+", "", s)

    # Flux.2 Klein 4B / 9B（须在通用 flux 匹配之前）
    if "klein" in s or "klein" in s_nospace:
        kb = _klein_b_variant(s)
        if kb == "9":
            return "flux2klein9b"
        if kb == "4":
            return "flux2klein4b"
        return "flux2klein_other"

    # 较长子串优先（避免 flux.1 被 flux 吞掉）
    _ordered = [
        ("flux.1 schnell", "flux1schnell"),
        ("flux.1 dev", "flux1dev"),
        ("flux.1", "flux1"),
        ("stable diffusion xl", "sdxl"),
        ("sdxl 1.0", "sdxl"),
        ("sdxl", "sdxl"),
        ("stable diffusion 2.1", "sd21"),
        ("sd 2.1", "sd21"),
        ("stable diffusion 2", "sd2"),
        ("sd 2", "sd2"),
        ("stable diffusion 1.5", "sd15"),
        ("sd 1.5", "sd15"),
        ("stable diffusion 1", "sd1"),
        ("sd 1", "sd1"),
        ("pony diffusion", "pony"),
        ("pony", "pony"),
        ("illustrious", "illustrious"),
        ("firefly", "firefly"),
        ("kolors", "kolors"),
        ("lumina", "lumina"),
        ("playground", "playground"),
    ]
    for pat, key in _ordered:
        if pat in s:
            return key
    if "flux" in s:
        return "flux_other"
    return re.sub(r"[\s\-_]+", "", s)


def _sanitize_for_json(obj):
    """Make payloads safe for JSON (RFC / browser JSON.parse): no NaN/Infinity."""
    if isinstance(obj, dict):
        return {k: _sanitize_for_json(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_for_json(v) for v in obj]
    if isinstance(obj, float):
        if obj != obj or obj in (float("inf"), float("-inf")):
            return None
    return obj


def _ma_json_response(data, status=200):
    """JSON response that JavaScript JSON.parse always accepts."""
    try:
        payload = json.dumps(_sanitize_for_json(data), ensure_ascii=False, allow_nan=False)
    except Exception as e:
        payload = json.dumps(
            {"ok": False, "error": f"响应序列化失败: {e}", "duplicates": [], "updates": []},
            ensure_ascii=False,
            allow_nan=False,
        )
        status = 500
    try:
        return web.Response(
            body=payload.encode("utf-8"),
            status=status,
            content_type="application/json",
        )
    except Exception as e:
        fb = json.dumps({"ok": False, "error": str(e), "updates": [], "duplicates": []})
        return web.Response(body=fb.encode("utf-8"), status=500, content_type="application/json")


def _get_lora_metadata_paths(lora_path):
    """按读取优先级查找信息文件：magicloradate > LoRA 同级目录。"""
    paths = {"txt": None, "image": None}
    if not lora_path:
        return paths
    lora_dir = os.path.dirname(lora_path)
    basename = os.path.splitext(os.path.basename(lora_path))[0]
    for kind in paths:
        suffixes = _LORA_PREVIEW_SUFFIXES if kind == "image" else (f".{kind}",)
        for directory in (os.path.join(lora_dir, "magicloradate"), lora_dir):
            for suffix in suffixes:
                candidate = os.path.join(directory, basename + suffix)
                try:
                    if stat.S_ISREG(os.stat(candidate).st_mode):
                        paths[kind] = candidate
                        break
                except FileNotFoundError:
                    pass
            if paths[kind]:
                break
    return paths


def _get_lm_visible_paths(lora_path):
    """只看 LoRA 同目录（Lora Manager 可见）的信息文件，magicloradate 子目录里的不算。"""
    paths = {"txt": None, "image": None}
    if not lora_path:
        return paths
    lora_dir = os.path.dirname(lora_path)
    basename = os.path.splitext(os.path.basename(lora_path))[0]
    for kind in paths:
        suffixes = _LORA_PREVIEW_SUFFIXES if kind == "image" else (f".{kind}",)
        for suffix in suffixes:
            candidate = os.path.join(lora_dir, basename + suffix)
            try:
                if stat.S_ISREG(os.stat(candidate).st_mode):
                    paths[kind] = candidate
                    break
            except FileNotFoundError:
                pass
    return paths


def _get_lora_state_store():
    return LoraMetadataState(MagicUtils.USER_DIR)


def _metadata_field_states(paths, facts=None, local_reviews=None):
    """Local usable files take priority over source facts; no image decode or model hash."""
    states = {}
    for kind in _METADATA_KINDS:
        fact = (facts or {}).get(kind, {})
        source_error = {key: fact[key] for key in ("last_error", "error_at") if fact.get(key)}
        path = paths.get(kind)
        if path:
            try:
                size = os.stat(path).st_size
                if size == 0:
                    states[kind] = field_state(
                        "invalid", fact.get("checked_at"), "本地文件为空，请手动修复或更新已有信息", **source_error
                    )
                    continue
                if kind == "image":
                    with open(path, "rb") as source:
                        header = source.read(16)
                    valid_header = (header.startswith(b"\x89PNG\r\n\x1a\n") or header.startswith(b"\xff\xd8\xff")
                                    or (header.startswith(b"RIFF") and header[8:12] == b"WEBP"))
                    if len(header) < 16 or not valid_header:
                        raise ValueError("Local preview file header is invalid or incomplete; repair it manually or refresh the model info")
                if kind == "txt":
                    with open(path, "r", encoding="utf-8-sig") as source:
                        content = source.read(1024 * 1024 + 1)
                    if not content.strip():
                        raise ValueError("Local file has no valid content")
                states[kind] = field_state("present", fact.get("checked_at"), "本地已有可用信息", **source_error)
            except FileNotFoundError:
                states[kind] = field_state(
                    "missing", fact.get("checked_at"), "本地信息文件已被删除，需重新补充", **source_error
                )
            except (ValueError, UnicodeError, TypeError) as e:
                states[kind] = field_state("invalid", fact.get("checked_at"), str(e), **source_error)
            except OSError as e:
                states[kind] = field_state("local_error", fact.get("checked_at"), f"本地信息读取失败: {e}", **source_error)
            continue
        state = fact.get("state", "missing")
        reason = fact.get("reason", "尚未成功检查来源")
        if state == "present":
            state = "error" if fact.get("last_error") else "missing"
            reason = fact.get("last_error") or "曾保存的信息文件现在不存在，需重新补充"
        elif fact.get("last_error"):
            reason += f"；最近重查失败: {fact['last_error']}"
        states[kind] = field_state(state, fact.get("checked_at"), reason, **source_error)
    for kind, state in states.items():
        fact = (facts or {}).get(kind, {})
        review = (local_reviews or {}).get(kind)
        state.update(local_reviewed=bool(review), local_reviewed_at=review.get("reviewed_at") if review else None,
                     source_state=fact.get("state", "missing"), source_checked_at=fact.get("checked_at"),
                     source_reason=fact.get("reason", "尚未成功检查来源"))
        if state["state"] in ("present", "invalid", "local_error"):
            state["provenance"] = "local"
        elif review:
            state.update(state="user_skipped", needs_fetch=False, provenance="user",
                         reason="已手动标记为整理完成，普通补全将跳过；这不是来源检查结果")
        else:
            state["provenance"] = "source" if fact else None
    return states


_META_INVENTORY_CACHE = {}
_META_INVENTORY_TTL = 120.0


def _apply_lm_field_states(lora_path, states):
    """把 Lora-Manager 已提供的信息标成 present，避免列表里重复报缺项。"""
    try:
        lm_kinds = _lm_provided_kinds(lora_path)
    except Exception:
        return states
    for kind, provided in lm_kinds.items():
        state = states.get(kind)
        if not provided or not state:
            continue
        # 以 Lora-Manager 的已有信息为准（即使本地也有文件，仍标成 LM 来源）
        prev = dict(state)
        states[kind] = field_state("present", reason="Lora Manager 已有信息", provenance="lora_manager")
        states[kind].update(local_reviewed=False, local_reviewed_at=None,
                            source_state=prev.get("source_state", "missing"),
                            source_checked_at=prev.get("source_checked_at"),
                            source_reason=prev.get("source_reason", ""))
    return states


def _get_lora_metadata_inventory():
    """本地信息清单：不读取模型内容、不计算哈希、不访问网络。"""
    names = folder_paths.get_filename_list("loras")
    metadata = {}
    identities = {}
    paths_by_name = {}
    field_states = {}
    errors = []
    by_info_basename = {}
    for name in names:
        try:
            lora_path = folder_paths.get_full_path("loras", name)
            if lora_path:
                identities[name] = file_identity(lora_path)
                # 不同根目录的相同相对名称不冲突；同实体目录、同名模型共享信息。
                key = os.path.normcase(os.path.splitext(os.path.abspath(lora_path))[0])
                by_info_basename.setdefault(key, []).append(name)
            paths = _get_lm_visible_paths(lora_path)
            paths_by_name[name] = paths
            lm_kinds = _lm_provided_kinds(lora_path) if lora_path else {}
            metadata[name] = {kind: bool(paths.get(kind)) or bool(lm_kinds.get(kind)) for kind in paths}
            # 该 LoRA 是否已有完整的 Lora-Manager 记录
            metadata[name]["lm"] = bool(lora_path and _lm_is_complete(lora_path))
            try:
                meta = _lm_meta(lora_path) if lora_path else None
                rec_w, _ = lm_sidecar.recommended_weight(meta)
                rec_text = str((meta or {}).get("recommended_weight_text") or "").strip() if isinstance(meta, dict) else ""
                rec_checked = bool(meta.get("recommended_weight_checked")) if isinstance(meta, dict) else False
                # 12/08：提取逻辑升级（滑块范围 + 清理 over 误匹配），ver != 2 的旧条目视为待重查
                rec_ver = meta.get("recommended_weight_ver") if isinstance(meta, dict) else None
                # 12/08：统一口径 —— 只有「已检查 + ver 对 + 至少拿到单值或范围文本」才算齐；
                # 以前只看单值，导致「只存了范围」的条目被当成待下载、「只有单值没范围」的
                # 条目被当成已完成，批量面板因此永远补不到范围。
                rec_ver_ok = rec_ver == _RECOMMENDED_WEIGHT_VER
                # settled 只代表「用当前这版逻辑检查过」，值有无由 stale / 空值另行区分。
                # 12/08 修：以前要求必须拿到值才算 settled，于是「检查过、确认没有推荐权重」的
                # 条目每次刷新都又变成待处理（重复爬）；反过来「没检查过」却因为有单值被当成已完成。
                rec_settled = bool(rec_checked) and rec_ver_ok
                probe_meta = meta
                if rec_checked and not rec_ver_ok and isinstance(meta, dict):
                    probe_meta = dict(meta)
                    probe_meta["recommended_weight_checked"] = False
                # 没检查过 / 检查版本过旧 → 一定待处理（这次补全就是去把范围补回来的）
                rec_available = bool(lora_path) and not rec_settled
                if not rec_available and bool(lora_path) and (rec_w is not None or rec_text != ""):
                    # 已检查但和本地描述对不上（旧版单值 vs 作者范围）→ 也要重下
                    rec_available = _recommended_weight_differs_from_source(meta)
                metadata[name]["recommended_weight_stale"] = bool(rec_available and rec_checked and rec_ver_ok)
            except Exception:
                rec_w, rec_available, rec_text = None, False, ""
            metadata[name]["recommended_weight"] = rec_w
            metadata[name]["recommended_weight_text"] = rec_text
            metadata[name]["recommended_weight_available"] = rec_available
            if not lora_path:
                errors.append({"path": name, "error": "LoRA文件未找到"})
                field_states[name] = {kind: field_state("local_error", reason="LoRA 文件未找到或目录不可访问") for kind in _METADATA_KINDS}
        except Exception as e:
            metadata[name] = {"txt": False, "image": False, "lm": False}
            field_states[name] = {kind: field_state("local_error", reason=f"本地文件读取失败: {e}") for kind in _METADATA_KINDS}
            errors.append({"path": name, "error": str(e)})
    record_warning = None
    try:
        records = _get_lora_state_store().read_inventory(list(identities.values()))
    except Exception as e:
        records = {}
        record_warning = f"检查记录读取失败，未确认的缺项将重新检查: {e}"
    for name, paths in paths_by_name.items():
        if name not in field_states:
            identity = identities.get(name, {})
            record = records.get(identity.get("path"), {})
            states = _metadata_field_states(paths, record.get("fields", {}), record.get("local_reviews", {}))
            lora_path = folder_paths.get_full_path("loras", name)
            field_states[name] = _apply_lm_field_states(lora_path, states) if lora_path else states
    shared_info = {name: group for group in by_info_basename.values() if len(group) > 1 for name in group}
    result = {"files": names, "metadata": metadata, "field_states": field_states, "errors": errors, "shared_info": shared_info}
    if record_warning:
        result["record_warning"] = record_warning
    return result


_PLUGIN_LOCALES_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "locales")


@PromptServer.instance.routes.get("/malora/node_defs")
async def malora_node_defs(request):
    """只返回本插件自己的节点中英文定义，供前端「界面语言」手动切换节点标题/端口/提示。"""
    out = {}
    for lang in ("zh", "en"):
        try:
            with open(os.path.join(_PLUGIN_LOCALES_DIR, lang, "nodeDefs.json"), "r", encoding="utf-8") as f:
                out[lang] = json.load(f)
        except Exception:
            out[lang] = {}
    return web.json_response(out, headers={"Cache-Control": "no-store"})


@PromptServer.instance.routes.get("/malora/lora/list")
async def get_lora_list(request):
    try:
        if request.query.get("include_metadata", "").lower() == "true":
            force = request.query.get("force", "").lower() in ("1", "true", "yes")
            now = time.time()
            cached = _META_INVENTORY_CACHE.get("data")
            if not force and cached is not None and (now - _META_INVENTORY_CACHE.get("t", 0)) < _META_INVENTORY_TTL:
                return web.json_response(cached)
            inv = await _run_blocking(_get_lora_metadata_inventory)
            _META_INVENTORY_CACHE["data"] = inv
            _META_INVENTORY_CACHE["t"] = time.time()
            return web.json_response(inv)
        # rescan=1：先把 folder_paths 的名单缓存清掉再读 —— 刚下载放进 loras 目录的模型，
        # ComfyUI 手里可能还是旧目录列表，面板就会把它判成「缺失」。
        # 网络候选可以走缓存，本机列表必须每次实扫。
        if request.query.get("rescan", "").lower() in ("1", "true", "yes"):
            try:
                folder_paths.filename_list_cache.pop("loras", None)
                helper = getattr(folder_paths, "cache_helper", None)
                if helper is not None and hasattr(helper, "cache"):
                    helper.cache.pop("loras", None)
            except Exception as e:
                print(f"⚠️ [MA Loader] 清 loras 目录缓存失败: {e}")
        lora_names = folder_paths.get_filename_list("loras")
        # 页面加载时后台预热档案站（buildId + 几条 TLS 隧道），不阻塞本请求；
        # 等用户点开「缺失下载」面板时连接已热，省掉首页 3s 和每条新握手的 1~2s
        try:
            _ca_bg_prewarm()
        except Exception:
            pass
        # 附上每个 LoRA 实际文件的修改时间（mtime），供前端按修改时间排序
        file_mtimes = {}
        for name in lora_names:
            try:
                full = folder_paths.get_full_path("loras", name)
                if full and os.path.isfile(full):
                    file_mtimes[name] = int(os.path.getmtime(full))
            except Exception:
                pass
        return web.json_response({"files": lora_names, "mtimes": file_mtimes})
    except Exception as e:
        return web.json_response({"files": [], "mtimes": {}, "error": str(e)})

@PromptServer.instance.routes.post("/malora/lora/civitai_url")
async def lora_civitai_url(request):
    """返回指定 LoRA 在 Civitai 的模型页地址（按文件 SHA256 反查模型版本）。"""
    try:
        data = await request.json()
        lora_name = (data or {}).get("lora_name")
        if not isinstance(lora_name, str) or not lora_name.strip():
            return web.json_response({"ok": False, "error": "Missing lora_name parameter"}, status=400)

        def _resolve():
            full = folder_paths.get_full_path("loras", lora_name)
            if not full or not os.path.isfile(full):
                return {"ok": False, "error": "找不到该 LoRA 文件"}
            sha256 = calculate_sha256(full)
            cv = fetch_civitai_data_by_hash(sha256, strict=True, include_model=False)
            if not isinstance(cv, dict):
                return {"ok": False, "error": "Civitai 未找到匹配的模型（可能非公开或哈希未收录）"}
            model_id = _normalize_civitai_version_id(cv.get("modelId"))
            version_id = _normalize_civitai_version_id(cv.get("id"))
            if (model_id or 0) <= 0:
                return {"ok": False, "error": "Civitai 未返回有效的模型 ID"}
            model_url = f"https://{_civitai_host()}/models/{model_id}"
            if version_id and version_id > 0:
                model_url += f"?modelVersionId={version_id}"
            return {
                "ok": True,
                "url": model_url,
                "model_id": model_id,
                "version_id": version_id,
                "name": cv.get("name") or "",
            }

        result = await _run_blocking(_resolve)
        return web.json_response(result, status=(200 if result.get("ok") else 404))
    except Exception as e:
        return web.json_response({"ok": False, "error": str(e)}, status=500)

@PromptServer.instance.routes.post("/malora/lora/detect_scan")
async def lora_detect_scan(request):
    """按目录或全部扫描 LoRA：检测重复文件（SHA256）。"""
    try:
        data = await request.json()
        scope = data.get("scope") or "folder"
        path_parts = data.get("path") or []
        result = await _run_blocking(_run_lora_detect_scan, scope, path_parts)
        return _ma_json_response(result)
    except Exception as e:
        return _ma_json_response({"ok": False, "error": str(e), "duplicates": []}, status=500)

@PromptServer.instance.routes.post("/malora/lora/update_check")
async def lora_update_check(request):
    """从 Civitai API 检查 LoRA 更新：遍历范围内的 LoRA，通过 SHA256 查询 Civitai 获取最新版本信息。"""
    try:
        data = await request.json()
        scope = data.get("scope") or "folder"
        path_parts = data.get("path") or []
        result = await _run_blocking(_safe_run_lora_update_check, scope, path_parts)
        return _ma_json_response(result)
    except Exception as e:
        return _ma_json_response({"ok": False, "error": str(e), "updates": []}, status=500)

@PromptServer.instance.routes.get("/malora/lora/images")
async def get_lora_images(request):
    """预览图映射：与 /malora/lora/image 共用同一优先级（LM > magicloradate > 同目录）。"""
    try:
        lora_files = folder_paths.get_filename_list("loras")
        images = {}
        for lora_filename in lora_files:
            lora_full_path = folder_paths.get_full_path("loras", lora_filename)
            if not lora_full_path:
                continue
            preview = _resolve_lora_preview(lora_full_path)
            if preview:
                images[lora_filename] = _lora_preview_relative(preview, lora_filename)
        return web.json_response(images)
    except Exception as e:
        print(f"获取LoRA图片列表时出错: {e}")
        return web.json_response({})

_WST_MODULE = None


def _wst_store():
    """和画廊共用同一个微型缩略图仓库目录（wst_store.py）。

    必须拿到同一个模块实例：index 缓存在模块级全局里，两个实例会把
    index_thumb.json 互相覆盖（表现为缩略图还在、索引条目却莫名丢了）。
    """
    global _WST_MODULE
    if _WST_MODULE is not None:
        return _WST_MODULE
    import sys
    module = sys.modules.get("wst_store")
    if module is None:
        try:
            import wst_store as module
        except Exception:
            import importlib.util
            path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "wst_store.py")
            spec = importlib.util.spec_from_file_location("lyw_wst_store", path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
        sys.modules["wst_store"] = module
    _WST_MODULE = module
    return module


def _thumb_cache_dir():
    return _wst_store().root()


def _thumb_cache_file(img_path, width):
    store = _wst_store()
    # namespace 用 "thumb"（与 image_gallery.py 一致），width 也统一成 200：
    # 同一个模型、同一张预览图，画廊和这里只存一份 webp，谁先生成谁被另一边直接复用。
    return store.path_for("thumb", store.thumb_key(img_path, width))


_VIDEO_PREVIEW_SUFFIXES = (".mp4", ".webm", ".mov", ".mkv")


def _video_first_frame(video_path):
    """视频预览取首帧（LoRA Manager 有不少模型预览是 .mp4，PIL 打不开）。

    ffmpeg 优先用 imageio_ffmpeg 自带的那份，取不到就放弃（前端显示 No Image）。
    """
    try:
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None
    try:
        proc = subprocess.run(
            [exe, "-nostdin", "-loglevel", "error", "-i", str(video_path),
             "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=25,
        )
        if not proc.stdout:
            return None
        im = Image.open(io.BytesIO(proc.stdout))
        im.load()
        return im
    except Exception:
        return None


def _open_preview_image(img_path):
    """打开预览素材：普通图片走 PIL，视频（.mp4 等）抽首帧；都不行返回 None。"""
    try:
        im = Image.open(img_path)
        im.load()
        return im
    except Exception:
        pass
    if os.path.splitext(str(img_path))[1].lower() in _VIDEO_PREVIEW_SUFFIXES:
        return _video_first_frame(img_path)
    return None


def _build_thumbnail(img_path, width):
    """Generate (or reuse) a cached WebP thumbnail for img_path. Returns (bytes, etag)."""
    try:
        os.stat(img_path)
    except OSError:
        return None, None
    store = _wst_store()
    cache_file = _thumb_cache_file(img_path, width)
    etag = '"' + os.path.basename(cache_file)[:-5] + '"'
    if os.path.isfile(cache_file):
        try:
            with open(cache_file, "rb") as f:
                return f.read(), etag
        except OSError:
            pass
    try:
        image = _open_preview_image(img_path)
        if image is None:
            raise ValueError("Unrecognized preview file (neither image nor video could be parsed)")
        # 和 image_gallery.py 的 _make_thumbnail_from_source 走完全同一套：
        # exif 校正 + RGB + 等比 LANCZOS + webp q78 m4。
        # 两边产物必须逐字节一致，否则同一个 wst key 会被两种图轮流覆盖。
        im = ImageOps.exif_transpose(image).convert("RGB")
        if width and im.width > width:
            ratio = width / float(im.width)
            im = im.resize((width, max(1, int(im.height * ratio))), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format="WEBP", quality=78, method=4)
        data = buf.getvalue()
        tmp = cache_file + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, cache_file)
        try:
            store.register("thumb", os.path.basename(cache_file), img_path, width)
        except Exception:
            pass
        return data, etag
    except Exception as e:
        print(f"❌ 生成缩略图失败 {img_path}: {e}")
        return None, None


@PromptServer.instance.routes.get("/malora/lora/image")
async def get_lora_image(request):
    try:
        name = request.query.get("name")
        if not name:
            return web.Response(status=404)
        img_path = await _run_blocking(MAPowerLoraLoader.get_preview_path, name)
        if not img_path or not os.path.exists(img_path):
            return web.Response(status=404)

        width = 0
        w_raw = request.query.get("w")
        if w_raw:
            try:
                width = max(16, min(2048, int(w_raw)))
            except (ValueError, TypeError):
                width = 0

        if width:
            # 304 快捷路径：ETag 就是 wst 文件名（内含源图 mtime），封面没换时连文件都不用读。
            # 浏览器过了 max-age 只会来问一次，命中 304 就不再重下 8~18KB。
            try:
                cache_file = _thumb_cache_file(img_path, width)
                cache_etag = '"' + os.path.basename(cache_file)[:-5] + '"'
                if os.path.isfile(cache_file) and request.headers.get("If-None-Match") == cache_etag:
                    return web.Response(
                        status=304,
                        headers={"Cache-Control": "public, max-age=259200", "ETag": cache_etag},
                    )
            except Exception:
                pass
            data, etag = await _run_blocking(_build_thumbnail, img_path, width)
            if data is not None:
                # 缓存三天（259200 秒）。不要 immutable：这个 ETag 里带源图 mtime，
                # 用户可能直接替换预览图文件，三天后浏览器会拿 ETag 来验证一次（304，1ms），
                # 换了图就能自动换成新的；immutable 会让它一年都不回头问。
                return web.Response(
                    body=data,
                    content_type="image/webp",
                    headers={"Cache-Control": "public, max-age=259200", "ETag": etag},
                )
            # 缩略图失败则退回原图
        try:
            st = os.stat(img_path)
            etag = '"%d-%d"' % (int(st.st_mtime), st.st_size)
        except OSError:
            etag = None
        headers = {"Cache-Control": "public, max-age=259200"}
        if etag:
            headers["ETag"] = etag
        return web.FileResponse(img_path, headers=headers)
    except Exception as e:
        print(f"❌ Image API Error: {e}")
        return web.Response(status=500)


def _thumb_data_uri(img_path, width):
    """缩略图 → data URI，并带上源预览图的 mtime。

    与 /malora/lora/image 共用同一份 wst 磁盘缓存，所以批量接口不会
    额外生成第二套图；mtime 给前端做缓存版本号，换封面自然失效。
    """
    data, _etag = _build_thumbnail(img_path, width)
    if data is None:
        return None, 0
    try:
        mtime = int(os.stat(img_path).st_mtime)
    except OSError:
        mtime = 0
    return "data:image/webp;base64," + base64.b64encode(data).decode("ascii"), mtime


_THUMB_BATCH_CONCURRENCY = 10


@PromptServer.instance.routes.post("/malora/lora/thumbs")
async def lora_thumbs_batch(request):
    """一次性把一批缩略图以 data URI 返回（对齐画廊 thumb_batch 的做法）。

    逐张 <img src> 请求会撞浏览器同域 6 并发上限，30 张要排 5 轮、
    每轮都得等服务端现场解码原图；这里一个请求全部带回，服务端再用
    线程池并发解码（Pillow 的 resize 会释放 GIL，多核能真并行）。
    """
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    names = payload.get("names")
    try:
        width = max(16, min(2048, int(payload.get("w") or 200)))
    except (TypeError, ValueError):
        width = 200
    if not isinstance(names, list):
        return web.json_response({})

    pool = asyncio.Semaphore(_THUMB_BATCH_CONCURRENCY)

    async def one(name):
        async with pool:
            try:
                img_path = await _run_blocking(MAPowerLoraLoader.get_preview_path, name)
                if not img_path or not os.path.exists(img_path):
                    return name, None
                data, mtime = await _run_blocking(_thumb_data_uri, img_path, width)
                if not data:
                    return name, None
                return name, {"d": data, "m": mtime}
            except Exception:
                return name, None

    tasks = [asyncio.create_task(one(str(name))) for name in names[:160]]
    out = {}
    for name, value in await asyncio.gather(*tasks):
        out[name] = value
    return web.json_response(out)


_BASE_MODEL_DIRS_CACHE = None


def _base_model_roots():
    """[(category, 真实目录)]：基础模型扫描与缩略图白名单共用一份。"""
    out = []
    seen = set()
    for category in ("checkpoints", "diffusion_models", "unet", "checkpoints_sdxl"):
        try:
            paths, _exts = folder_paths.folder_names_and_paths[category]
        except Exception:
            continue
        for path in paths:
            try:
                real = os.path.realpath(path)
            except Exception:
                continue
            if not real or real in seen or not os.path.isdir(real):
                continue
            seen.add(real)
            out.append((category, real))
    return out


def _base_model_dirs():
    """checkpoints / diffusion_models 的真实目录，作为缩略图接口的路径白名单。

    基础模型的预览图不在 loras 目录里（可能是 .webp/.jpeg，也可能是 LoRA
    Manager 抓来的 .mp4），所以不能走 get_preview_path；这里按目录白名单校验后
    直接把绝对路径交给 wst 缩略图流程。
    """
    global _BASE_MODEL_DIRS_CACHE
    if _BASE_MODEL_DIRS_CACHE is not None:
        return _BASE_MODEL_DIRS_CACHE
    _BASE_MODEL_DIRS_CACHE = [root.lower() for _c, root in _base_model_roots()]
    return _BASE_MODEL_DIRS_CACHE


def _base_preview_path(path):
    """校验路径落在基础模型目录内，返回 realpath；否则 None。"""
    try:
        if _is_network_path(path):
            return None
        real = os.path.realpath(str(path or ""))
    except Exception:
        return None
    low = real.lower()
    for root in _base_model_dirs():
        if low == root or low.startswith(root + os.sep):
            return real
    return None


# ===== 基础模型：自带扫描（不依赖 LoRA Manager 的 HTTP 接口）=====
# 元信息一律读写模型同目录的 <name>.metadata.json（LoRA Manager 的 sidecar 格式），
# 预览图是 <name>.webp 这类同目录文件。这样「只装本插件」时信息照样能下载；
# 之后装回 LoRA Manager，它扫描时会读同一份 sidecar，两边看到的完全一致。
_BASE_MODEL_EXTS = (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".sft")
_BASE_PREVIEW_EXTS = (
    ".webp", ".preview.webp", ".png", ".preview.png", ".jpeg", ".preview.jpeg",
    ".jpg", ".preview.jpg", ".mp4", ".preview.mp4", ".gif", ".avif",
)
_BASE_LIST_CACHE = {"key": None, "data": None, "ts": 0.0}
_BASE_LIST_TTL = 20.0


def _base_sidecar_path(model_path):
    return os.path.splitext(str(model_path))[0] + ".metadata.json"


def _base_preview_file(model_path):
    stem = os.path.splitext(str(model_path))[0]
    for ext in _BASE_PREVIEW_EXTS:
        candidate = stem + ext
        if os.path.isfile(candidate):
            return candidate
    # LoRA Manager 的多预览目录：.<name>_preview/preview_1.jpeg
    folder = os.path.join(os.path.dirname(stem), "." + os.path.basename(stem) + "_preview")
    if os.path.isdir(folder):
        try:
            for fn in sorted(os.listdir(folder)):
                if fn.lower().endswith((".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".mp4")):
                    return os.path.join(folder, fn)
        except Exception:
            pass
    return ""


def _read_base_sidecar(model_path):
    path = _base_sidecar_path(model_path)
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _base_model_entry(category, root, model_path):
    name = os.path.splitext(os.path.basename(model_path))[0]
    meta = _read_base_sidecar(model_path)
    preview = ""
    raw_preview = str(meta.get("preview_url") or "")
    if raw_preview and not _is_network_path(raw_preview) and os.path.isabs(raw_preview) and os.path.isfile(raw_preview):
        preview = os.path.normpath(raw_preview)
    if not preview:
        preview = _base_preview_file(model_path)
    try:
        size = os.path.getsize(model_path)
        modified = os.path.getmtime(model_path)
    except OSError:
        size, modified = 0, 0.0
    civitai = meta.get("civitai") if isinstance(meta.get("civitai"), dict) else {}
    civitai_name = ""
    civitai_model_id = 0
    civitai_version_id = 0
    if civitai:
        model_info = civitai.get("model") if isinstance(civitai.get("model"), dict) else {}
        civitai_name = model_info.get("name") or civitai.get("name") or ""
        # 「在 Civitai 查看」需要模型 id 和版本 id（sidecar 里分别是 modelId / id）
        try:
            civitai_version_id = int(civitai.get("id") or 0)
        except (TypeError, ValueError):
            civitai_version_id = 0
        try:
            civitai_model_id = int(civitai.get("modelId") or (model_info.get("id") if model_info else 0) or 0)
        except (TypeError, ValueError):
            civitai_model_id = 0
    rel_dir = os.path.dirname(os.path.relpath(model_path, root)) if root else ""
    folder = "" if rel_dir in ("", ".") else rel_dir.replace("\\", "/")
    return {
        "file_name": name,
        "model_name": meta.get("model_name") or name,
        "file_path": str(model_path).replace("\\", "/"),
        "folder": folder,
        "preview_path": (preview or "").replace("\\", "/"),
        "base_model": meta.get("base_model") or "",
        # 分类按所在目录判定：checkpoints 目录就是 Checkpoint，其余（diffusion_models/unet）是 Diffusion
        # （这样和 LoRA Manager 界面上的 31 Checkpoint / 65 Diffusion 分布一致）
        "sub_type": "checkpoint" if category == "checkpoints" else "diffusion_model",
        "file_size": size,
        "modified": modified,
        "tags": meta.get("tags") or [],
        "from_civitai": bool(meta.get("from_civitai")),
        "civitai_name": civitai_name,
        "civitai_model_id": civitai_model_id,
        "civitai_version_id": civitai_version_id,
        "notes": meta.get("notes") or "",
        "sha256": meta.get("sha256") or "",
        "hash_status": meta.get("hash_status") or "",
        # 已经算过 hash、Civitai 上没有对应版本（本地量化/合并版）——两边都查不到，不必反复重试
        "unmatched": bool(meta.get("sha256")) and not meta.get("from_civitai") and not meta.get("civitai"),
        "skip_civitai": bool(meta.get("skip_civitai")),
        "matched_by": meta.get("matched_by") or "",
    }


def _scan_base_models():
    items = []
    seen = set()
    for category, root in _base_model_roots():
        for dirpath, _dirnames, filenames in os.walk(root):
            for filename in filenames:
                low = filename.lower()
                ext = os.path.splitext(low)[1]
                if ext not in _BASE_MODEL_EXTS:
                    continue
                model_path = os.path.join(dirpath, filename)
                key = str(model_path).replace("\\", "/")
                if key in seen:
                    continue
                seen.add(key)
                entry = _base_model_entry(category, root, model_path)
                if entry:
                    items.append(entry)
    items.sort(key=lambda item: item["file_path"].lower())
    return items


@PromptServer.instance.routes.get("/malora/base_models/list")
async def base_models_list(request):
    """基础模型（Checkpoint / Diffusion）清单：自己扫目录 + 读同目录 sidecar。

    force=1 时忽略缓存。缓存只按时间失效（目录增删模型后最多 20 秒能看到）。
    """
    force = request.query.get("force") == "1"
    now = time.time()
    cached = _BASE_LIST_CACHE.get("data")
    if not force and cached is not None and (now - float(_BASE_LIST_CACHE.get("ts") or 0)) < _BASE_LIST_TTL:
        return web.json_response({"items": cached, "total": len(cached), "cached": True})
    try:
        items = await _run_blocking(_scan_base_models)
    except Exception as e:
        return web.json_response({"items": [], "total": 0, "error": str(e)}, status=500)
    _BASE_LIST_CACHE["data"] = items
    _BASE_LIST_CACHE["ts"] = now
    return web.json_response({"items": items, "total": len(items), "cached": False})


@PromptServer.instance.routes.post("/malora/base_models/open_folder")
async def base_model_open_folder(request):
    """在系统文件管理器里打开基础模型所在目录，并选中该文件。"""
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    path = str(data.get("path") or "").strip()
    if not path or not os.path.isfile(path):
        return web.json_response({"status": "error", "message": "Model file not found"}, status=404)
    if os.path.splitext(path.lower())[1] not in _BASE_MODEL_EXTS:
        return web.json_response({"status": "error", "message": "Not a base model file"}, status=400)
    try:
        folder = os.path.dirname(path)
        if os.name == "nt":
            subprocess.Popen(["explorer", "/select,{}".format(os.path.normpath(path))])
        else:
            subprocess.Popen(["xdg-open", folder])
        return web.json_response({"status": "success", "folder": folder.replace("\\", "/")})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)


@PromptServer.instance.routes.post("/malora/previews/repair")
async def previews_repair(request):
    """批量补封面：有 Civitai 信息但本地没图的模型，下一张图并登记进 LoRA Manager。"""
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    kind = str((payload or {}).get("kind") or "lora").lower()
    if kind not in ("lora", "base", "all"):
        return web.json_response({"success": False, "error": "kind must be one of: lora / base / all"}, status=400)
    if _PREVIEW_REPAIR.get("running"):
        return web.json_response({"success": False, "error": "A preview repair task is already running", "status": dict(_PREVIEW_REPAIR)}, status=409)
    def worker():
        try:
            if kind == "all":
                _repair_previews_job("lora")
                _repair_previews_job("base")
            else:
                _repair_previews_job(kind)
        except Exception as e:
            print(f"⚠️ [MA Loader] 补封面任务异常: {e}")
            _PREVIEW_REPAIR["running"] = False
    threading.Thread(target=worker, daemon=True).start()
    return web.json_response({"success": True, "status": dict(_PREVIEW_REPAIR)})


@PromptServer.instance.routes.get("/malora/previews/repair/status")
async def previews_repair_status(request):
    return web.json_response(dict(_PREVIEW_REPAIR))


@PromptServer.instance.routes.post("/malora/base_models/save_notes")
async def base_model_save_notes(request):
    """保存基础模型的备注（写进同名 sidecar 的 notes，并推给 LoRA Manager）。"""
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    path = str(data.get("path") or "").strip()
    notes = str(data.get("notes") or "")
    if not path or not os.path.isfile(path):
        return web.json_response({"success": False, "error": "Model file not found"}, status=404)
    if not _base_preview_path(path):
        return web.json_response({"success": False, "error": "Path is outside the base model directories"}, status=400)
    try:
        await _run_blocking(_write_base_notes, path, notes)
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)
    lm_ok = await _run_blocking(_lm_save_metadata, path, {"notes": notes})
    _BASE_LIST_CACHE["data"] = None
    _BASE_LIST_CACHE["ts"] = 0.0
    return web.json_response({"success": True, "notes": notes, "lm_sync": bool(lm_ok)})


@PromptServer.instance.routes.post("/malora/base_models/upload_preview")
async def base_model_upload_preview(request):
    """手动上传基础模型封面。

    存成同目录同名图（<模型名>.webp / .png 这类），基础模型页与画廊缩略图
    读的是同一个位置，传完两边立刻能看到；顺手同步给 LoRA Manager。
    """
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        path = str(request.query.get("path") or "").strip()
        if not path or not os.path.isfile(path):
            return web.json_response({"success": False, "error": "Model file not found"}, status=404)
        if not _base_preview_path(path):
            return web.json_response({"success": False, "error": "Path is outside the base model directories"}, status=400)
        if os.path.splitext(path)[1].lower() not in _BASE_MODEL_EXTS:
            return web.json_response({"success": False, "error": "Not a model file"}, status=400)
        raw = await request.read()
        if not raw:
            return web.json_response({"success": False, "error": "Image content is empty"}, status=400)
        if len(raw) > 20 * 1024 * 1024:
            return web.json_response({"success": False, "error": "Image must not exceed 20MB"}, status=413)
        try:
            with Image.open(io.BytesIO(raw)) as im:
                fmt = str(im.format or "").upper()
                im.verify()
        except Exception:
            return web.json_response({"success": False, "error": "Unrecognized image file"}, status=400)
        ext = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp"}.get(fmt)
        if not ext:
            return web.json_response({"success": False, "error": "Only PNG / JPG / WEBP are supported"}, status=400)

        model_dir = os.path.dirname(path)
        stem = os.path.splitext(os.path.basename(path))[0]
        destination = os.path.join(model_dir, stem + ext)
        fd, temp_path = tempfile.mkstemp(prefix=".mpl-base-preview-", suffix=ext, dir=model_dir)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
            # 旧的同名封面（别的扩展名）留着的话，页面按扩展名顺序可能还读到旧图，先清掉
            for old_ext in _BASE_PREVIEW_EXTS:
                if ".mp4" in old_ext:
                    continue
                old_path = os.path.join(model_dir, stem + old_ext)
                if os.path.isfile(old_path) and os.path.normcase(old_path) != os.path.normcase(destination):
                    try:
                        os.remove(old_path)
                    except OSError:
                        pass
            os.replace(temp_path, destination)
        finally:
            if os.path.exists(temp_path):
                os.remove(temp_path)

        try:
            _lm_push_preview(path, destination)
        except Exception as e:
            print(f"⚠️ [MA Loader] 基础模型封面同步到 Lora-Manager 失败: {e}")
        # LM 的 replace-preview 可能把图统一转成 <name>.webp 并删掉刚写的 png，
        # 所以这里按「现在磁盘上真实存在的那张」回给前端，别报一个已经不存在的路径。
        final_preview = _base_preview_file(path) or destination
        _BASE_LIST_CACHE["data"] = None
        _BASE_LIST_CACHE["ts"] = 0.0
        return web.json_response({"success": True, "preview": final_preview.replace("\\", "/")})
    except Exception as e:
        return web.json_response({"success": False, "error": f"Failed to upload cover: {e}"}, status=500)


@PromptServer.instance.routes.post("/malora/base_models/thumbs")
async def base_model_thumbs(request):
    """基础模型缩略图批量接口（data URI）。

    列表本身直接读 LoRA Manager 的 /api/lm/checkpoints/list（那样才做到
    「信息与 LoRA Manager 通用、同步」）；这里只负责把它的 preview_url
    转成 200px webp。mp4 之类解不了的预览会返回 null，前端显示 No Image。
    """
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    paths = payload.get("paths")
    try:
        width = max(16, min(2048, int(payload.get("w") or 200)))
    except (TypeError, ValueError):
        width = 200
    if not isinstance(paths, list):
        return web.json_response({})

    pool = asyncio.Semaphore(_THUMB_BATCH_CONCURRENCY)

    async def one(path):
        async with pool:
            try:
                real = _base_preview_path(path)
                if not real or not os.path.isfile(real):
                    return path, None
                data, mtime = await _run_blocking(_thumb_data_uri, real, width)
                if not data:
                    return path, None
                return path, {"d": data, "m": mtime}
            except Exception:
                return path, None

    tasks = [asyncio.create_task(one(str(path))) for path in paths[:160]]
    out = {}
    for path, value in await asyncio.gather(*tasks):
        out[path] = value
    return web.json_response(out)


@PromptServer.instance.routes.get("/malora/base_models/image")
async def base_model_image(request):
    """单张基础模型缩略图（和 /malora/lora/image 共用同一套 wst 缓存）。

    path 可以传预览图绝对路径，也可以传模型文件路径（自动取同目录封面）；
    响应带三天浏览器缓存 + ETag，前端直接 <img src>，热启动命中缓存是零请求。
    """
    try:
        raw = (request.query.get("path") or "").strip()
        if not raw:
            return web.Response(status=404)
        real = _base_preview_path(raw)
        if not (real and os.path.isfile(real)):
            preview = _base_preview_file(real) if real else ""
            real = _base_preview_path(preview) if preview else None
        if not real or not os.path.isfile(real):
            return web.Response(status=404)

        width = 0
        w_raw = request.query.get("w")
        if w_raw:
            try:
                width = max(16, min(2048, int(w_raw)))
            except (ValueError, TypeError):
                width = 0

        if width:
            data, etag = await _run_blocking(_build_thumbnail, real, width)
            if data is not None:
                return web.Response(
                    body=data,
                    content_type="image/webp",
                    headers={"Cache-Control": "public, max-age=259200", "ETag": etag},
                )
            # 缩略图失败则退回原图
        try:
            st = os.stat(real)
            etag = '"%d-%d"' % (int(st.st_mtime), st.st_size)
        except OSError:
            etag = None
        headers = {"Cache-Control": "public, max-age=259200"}
        if etag:
            headers["ETag"] = etag
        return web.FileResponse(real, headers=headers)
    except Exception as e:
        print(f"❌ Base Image API Error: {e}")
        return web.Response(status=500)


_CIVITAI_API_BASES = (("https://civitai.red/api/v1", False), ("https://civitai.com/api/v1", True))
_CIVITAI_PREVIEW_HOSTS = ("civitai.com", "civitai.red")


def _is_allowed_preview_url(url):
    """预览图只允许从 Civitai 官方域名通过 HTTPS 获取，拒绝本地文件、内网地址及其他站点。"""
    try:
        parsed = urllib.parse.urlparse(str(url or "").strip())
    except Exception:
        return False
    if parsed.scheme.lower() != "https":
        return False
    if parsed.username or parsed.password:
        return False
    try:
        port = parsed.port
    except ValueError:
        return False
    if port not in (None, 443):
        return False
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        return False
    return any(host == base or host.endswith("." + base) for base in _CIVITAI_PREVIEW_HOSTS)


_PROXY_CACHE = {"done": False, "value": ""}
_OPENER_DIRECT = None
_OPENER_PROXY = None
_OPENER_PROXY_URL = ""


def _system_proxy():
    """本机 HTTP 代理：先环境变量，再 Windows 注册表（Internet Settings）。

    Civitai 的图片域（image.civitai.com）在部分网络下必须走代理，
    而 Python 默认只用环境变量里的代理，读不到系统代理设置，会一直超时。
    """
    if _PROXY_CACHE["done"]:
        return _PROXY_CACHE["value"]
    proxy = ""
    for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        value = os.environ.get(key) or ""
        if value and "doubao" not in value:
            proxy = value
            break
    if not proxy:
        try:
            import winreg
            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            ) as k:
                enabled = winreg.QueryValueEx(k, "ProxyEnable")[0]
                server = str(winreg.QueryValueEx(k, "ProxyServer")[0] or "")
            if enabled and server:
                if "=" in server:
                    for part in server.split(";"):
                        part = part.strip()
                        if part.startswith("https="):
                            server = part.split("=", 1)[1]
                            break
                    else:
                        server = server.split(";")[0].split("=", 1)[-1]
                proxy = server if "://" in server else "http://" + server
        except Exception:
            proxy = ""
    _PROXY_CACHE["value"] = proxy
    _PROXY_CACHE["done"] = True
    return proxy


def _get_opener(use_proxy=False):
    global _OPENER_DIRECT, _OPENER_PROXY, _OPENER_PROXY_URL
    if use_proxy:
        url = _system_proxy()
        if not url:
            return _get_opener(False)
        if _OPENER_PROXY is None or _OPENER_PROXY_URL != url:
            _OPENER_PROXY = urllib.request.build_opener(
                urllib.request.ProxyHandler({"http": url, "https": url})
            )
            _OPENER_PROXY_URL = url
        return _OPENER_PROXY
    if _OPENER_DIRECT is None:
        _OPENER_DIRECT = urllib.request.build_opener()
    return _OPENER_DIRECT


def _open_url(url, timeout=30, headers=None, prefer_proxy=False):
    """取 URL 内容：可先直连，失败再走系统代理（反之亦然）。"""
    headers = headers or {}
    proxy = _system_proxy()
    if prefer_proxy and proxy:
        attempts = [True, False]
    else:
        attempts = [False, True] if proxy else [False]
    last_error = None
    for use_proxy in attempts:
        try:
            request = urllib.request.Request(url, headers=headers)
            with _get_opener(use_proxy).open(request, timeout=timeout) as resp:
                return resp.read()
        except Exception as e:
            last_error = e
    raise last_error if last_error else RuntimeError("请求失败")


def _sha256_of_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(8 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _civitai_json(api_path, timeout=15):
    """查 Civitai 接口（civitai.red 镜像优先，civitai.com 走代理）。

    两个域名按各自的网络习惯走：镜像通常能直连，官方站基本必须走代理，
    否则会出现「直连卡 40 秒超时 → 当成查不到」的假失败。
    """
    for base, prefer_proxy in _CIVITAI_API_BASES:
        try:
            raw = _open_url(
                base + api_path,
                timeout=timeout,
                headers={"User-Agent": "ComfyUI-LoRA-Manager/1.0", "Accept": "application/json"},
                prefer_proxy=prefer_proxy,
            )
            data = json.loads(raw.decode("utf-8"))
            if isinstance(data, dict) and data:
                return data
        except Exception:
            continue
    return None


# hash 查不到时按文件名去搜：这些词只是量化/训练残留，不参与搜索关键词
_NAME_NOISE = {
    "int8", "int4", "fp8", "fp16", "bf16", "fp32", "gguf", "comfyfixed", "convrot",
    "rowwise", "runtime", "mixed", "raw", "fixed", "deb", "deband", "distill", "turbo",
    "safetensors",
}


def _name_query_from_file(path):
    """从文件名推断一个 Civitai 搜索词，例如 oneObsessionAnima_v30_int8 → oneObsessionAnima。"""
    stem = os.path.splitext(os.path.basename(path))[0]
    parts = re.split(r"[\s_\-.]+", stem)
    keep = []
    for p in parts:
        low = p.lower()
        if not p:
            continue
        if low in _NAME_NOISE:
            continue
        if re.fullmatch(r"v\d{1,3}|e\d{1,3}|st\d{2,5}|\d{1,6}", low):
            continue
        if not any(ch.isalpha() for ch in p):
            continue
        keep.append(p)
    return " ".join(keep) if keep else stem


def _norm_name(value):
    return re.sub(r"[^a-z0-9]+", "", str(value or "").lower())


def _civitai_search_version(model_path):
    """by-hash 查不到时（本地再量化过、合并过）按名字搜回同名模型页的版本。

    返回的版本对象会带 `_matched_by="search"`，前端据此标注「按名字匹配」，
    不会把搜索结果伪装成 hash 命中。
    """
    query = _name_query_from_file(model_path)
    if not query:
        return None
    data = _civitai_json("/models?limit=20&query=" + urllib.parse.quote(query))
    if not data:
        return None
    key = _norm_name(os.path.splitext(os.path.basename(model_path))[0])
    best, best_score = None, 0
    for item in data.get("items") or []:
        if not isinstance(item, dict):
            continue
        mname = _norm_name(item.get("name"))
        for version in item.get("modelVersions") or []:
            if not isinstance(version, dict):
                continue
            score = 0
            vname = _norm_name(version.get("name"))
            # 版本里的文件名最可靠（比如 krea2turbo_INT8_fixed.safetensors）
            for f in version.get("files") or []:
                if not isinstance(f, dict):
                    continue
                fname = _norm_name(os.path.splitext(str(f.get("name") or ""))[0])
                if not fname or len(fname) < 6:
                    continue
                if fname == key:
                    score += 120
                elif fname in key or key in fname:
                    score += 60
            if mname and mname == key:
                score += 100
            elif mname and key.startswith(mname):
                score += 70
            elif mname and mname in key:
                score += 45
            elif mname and (len(os.path.commonprefix([mname, key])) >= 8):
                score += 25
            if vname and vname in key:
                score += 15
            if score > best_score:
                best, best_score = dict(version), score
                best["model"] = {k: item.get(k) for k in
                                 ("name", "type", "nsfw", "tags", "description", "creator", "stats")}
    if best and best_score >= 100:
        best["_matched_by"] = "search"
        return best
    return None


def _pick_civitai_preview(version):
    """挑一张预览图：优先静态图，其中 nsfwLevel 最低的那张。"""
    images = version.get("images") if isinstance(version.get("images"), list) else []
    best = None
    for img in images:
        if not isinstance(img, dict) or not _is_allowed_preview_url(img.get("url")):
            continue
        if img.get("type") not in (None, "image"):
            continue
        level = img.get("nsfwLevel") or 0
        if best is None or level < (best.get("nsfwLevel") or 0):
            best = img
    if best:
        return best
    for img in images:
        if isinstance(img, dict) and _is_allowed_preview_url(img.get("url")):
            return img
    return None


def _download_bytes(url, timeout=40):
    if not _is_allowed_preview_url(url):
        raise ValueError("仅允许从 Civitai 官方域名通过 HTTPS 下载预览图")
    # 图片域（image.civitai.com）往往必须走代理，优先代理再直连
    return _open_url(url, timeout=timeout, headers={"User-Agent": "ComfyUI-LoRA-Manager/1.0"}, prefer_proxy=True)


def _save_civitai_preview(img, dest_stem):
    """把 Civitai 的预览存成 <name>.webp（quality=85、原尺寸，和 LoRA Manager 一致）。"""
    url = img.get("url") or ""
    try:
        raw = _download_bytes(url)
    except Exception as e:
        print(f"[MA Loader] 预览图下载失败 {url}: {e}")
        return ""
    dest = dest_stem + ".webp"
    tmp = dest + ".tmp"
    try:
        try:
            image = Image.open(io.BytesIO(raw))
            image.load()
        except Exception:
            ext = os.path.splitext(urllib.parse.urlparse(url).path)[1].lower()
            if ext not in _VIDEO_PREVIEW_SUFFIXES:
                raise
            tmp_video = dest + ".src" + ext
            with open(tmp_video, "wb") as f:
                f.write(raw)
            try:
                image = _video_first_frame(tmp_video)
            finally:
                try:
                    os.remove(tmp_video)
                except Exception:
                    pass
            if image is None:
                raise ValueError("Failed to extract a frame from the video preview")
        image = ImageOps.exif_transpose(image).convert("RGB")
        image.save(tmp, format="WEBP", quality=85)
        os.replace(tmp, dest)
        return dest
    except Exception as e:
        print(f"[MA Loader] 预览图保存失败 {url}: {e}")
        try:
            os.remove(tmp)
        except Exception:
            pass
        return ""


def _write_base_notes(model_path, notes):
    """备注写进 sidecar 的 notes（不覆盖其它字段，原样保留未知字段）。"""
    real = os.path.realpath(str(model_path))
    sidecar = _base_sidecar_path(real)
    entry = {}
    if os.path.isfile(sidecar):
        try:
            with open(sidecar, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                entry = loaded
        except Exception:
            entry = {}
    entry.update({
        "file_name": os.path.splitext(os.path.basename(real))[0],
        "file_path": str(real).replace("\\", "/"),
        "size": os.path.getsize(real),
        "modified": os.path.getmtime(real),
        "notes": str(notes or ""),
        "last_checked_at": time.time(),
    })
    entry.setdefault("from_civitai", False)
    entry.setdefault("base_model", "Unknown")
    entry.setdefault("preview_url", "")
    tmp = sidecar + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(entry, f, ensure_ascii=False, indent=2)
    os.replace(tmp, sidecar)
    return entry


def _write_base_sidecar(model_path, version, sha, preview_path, existing=None, sub_type=None):
    """按 LoRA Manager 的 .metadata.json 字段写 sidecar（同一份文件，两边都读它）。"""
    sidecar = _base_sidecar_path(model_path)
    entry = dict(existing or {})
    model_info = version.get("model") if isinstance(version.get("model"), dict) else {}
    files = version.get("files") if isinstance(version.get("files"), list) else []
    hashes = {}
    if files and isinstance(files[0], dict) and isinstance(files[0].get("hashes"), dict):
        hashes = files[0]["hashes"]
    preview_img = _pick_civitai_preview(version) or {}
    entry.update({
        "file_name": os.path.splitext(os.path.basename(model_path))[0],
        # 和 LoRA Manager 一致：model_name 取 Civitai「模型页名」，不是版本名（v1.0 那种）
        "model_name": model_info.get("name") or version.get("name") or entry.get("model_name") or "",
        "file_path": str(model_path).replace("\\", "/"),
        "size": os.path.getsize(model_path),
        "modified": os.path.getmtime(model_path),
        "sha256": sha,
        "base_model": version.get("baseModel") or entry.get("base_model") or "Unknown",
        "preview_url": (preview_path or "").replace("\\", "/"),
        "preview_nsfw_level": preview_img.get("nsfwLevel") or 0,
        "notes": entry.get("notes") or "",
        "from_civitai": True,
        "civitai": version,
        "tags": model_info.get("tags") or entry.get("tags") or [],
        "modelDescription": model_info.get("description") or "",
        "civitai_deleted": False,
        "metadata_source": "civitai_api",
        "last_checked_at": time.time(),
        "hash_status": "completed",
        "autov3": (hashes.get("AutoV3") or "").lower() or entry.get("autov3"),
        "trainedWords": version.get("trainedWords") or [],
        "sub_type": sub_type or entry.get("sub_type") or "",
        "skip_civitai": False,
    })
    tmp = sidecar + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(entry, f, ensure_ascii=False, indent=2)
    os.replace(tmp, sidecar)
    return sidecar


def _write_hash_only_sidecar(model_path, sha, existing=None):
    """hash 算好了但 Civitai 没有这个 hash（多为本地量化/合并版）时，
    至少把 sha 落盘，下次不用重新算 10 秒；同时给两边一个「已查过、无匹配」的标记。"""
    sidecar = _base_sidecar_path(model_path)
    entry = dict(existing or {})
    entry.update({
        "file_name": os.path.splitext(os.path.basename(model_path))[0],
        "file_path": str(model_path).replace("\\", "/"),
        "size": os.path.getsize(model_path),
        "modified": os.path.getmtime(model_path),
        "sha256": sha,
        "hash_status": "completed",
        "from_civitai": bool(entry.get("from_civitai")),
        "base_model": entry.get("base_model") or "Unknown",
        "preview_url": entry.get("preview_url") or "",
        "preview_nsfw_level": entry.get("preview_nsfw_level") or 0,
        "tags": entry.get("tags") or [],
        "last_checked_at": time.time(),
        # 明确记一笔「Civitai 上没有这个模型」：批量下载信息时直接跳过，不再反复请求
        "skip_civitai": True,
        "metadata_source": entry.get("metadata_source") or "not_on_civitai",
    })
    tmp = sidecar + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(entry, f, ensure_ascii=False, indent=2)
    os.replace(tmp, sidecar)
    return sidecar


def _fetch_base_info(model_path):
    """抓一个基础模型的 Civitai 信息：算 hash → by-hash 查版本 → 存预览 + 写 sidecar。"""
    real = _base_preview_path(model_path)
    if not real or not os.path.isfile(real):
        return {"success": False, "error": "文件不在基础模型目录内"}
    existing = _read_base_sidecar(real)
    sha = existing.get("sha256") or ""
    if not sha or (existing.get("hash_status") and existing.get("hash_status") != "completed"):
        try:
            sha = _sha256_of_file(real)
        except Exception as e:
            return {"success": False, "error": f"SHA256 计算失败: {e}"}
    version = _civitai_json("/model-versions/by-hash/" + sha)
    matched_by = "hash"
    if not version:
        # 再量化 / 合并且没上传过的版本 hash 必然对不上，但模型页本身在 Civitai 上往往存在，
        # 这里按文件名搜一次，命中就写进去并标记来源，避免直接判成「查不到」。
        version = _civitai_search_version(real)
        matched_by = "search"
    if not version:
        try:
            _write_hash_only_sidecar(real, sha, existing)
        except Exception:
            pass
        return {
            "success": False,
            "error": "这个文件的 hash 和按文件名搜索都没在 Civitai 上找到（可能是本地合并版或改名了）",
            "sha256": sha,
            "unmatched": True,
        }
    img = _pick_civitai_preview(version)
    preview = ""
    if img:
        preview = _save_civitai_preview(img, os.path.splitext(real)[0])
    sub_type = existing.get("sub_type") or ""
    if not sub_type:
        low = real.lower()
        sub_type = "checkpoint" if ("checkpoints" in low or "checkpoint" in low) else "diffusion_model"
    _write_base_sidecar(real, version, sha, preview, existing, sub_type)
    if matched_by == "search":
        try:
            meta = _read_base_sidecar(real)
            if isinstance(meta, dict):
                meta["matched_by"] = "search"
                meta["metadata_source"] = "civitai_search"
                with open(_base_sidecar_path(real), "w", encoding="utf-8") as f:
                    json.dump(meta, f, ensure_ascii=False, indent=2)
        except Exception:
            pass
    _lm_sync_base_model(real)
    model_info = version.get("model") if isinstance(version.get("model"), dict) else {}
    return {
        "success": True,
        "model_name": model_info.get("name") or version.get("name") or "",
        "civitai_name": model_info.get("name") or version.get("name") or "",
        "base_model": version.get("baseModel") or "",
        "preview_path": (preview or "").replace("\\", "/"),
        "preview_nsfw_level": (img or {}).get("nsfwLevel") or 0,
        "tags": model_info.get("tags") or [],
        "sha256": sha,
        "sub_type": sub_type,
        "matched_by": matched_by,
    }


def _lm_root_map():
    """realpath(根目录) -> folder_paths 里登记的原始路径（LM 的库里存的是后者）。"""
    cache = globals().get("_LM_ROOT_MAP_CACHE")
    if cache:
        return cache
    mapping = {}
    try:
        for cat in ("checkpoints", "diffusion_models", "unet", "checkpoints_sdxl"):
            for p in folder_paths.folder_names_and_paths.get(cat, ([], []))[0]:
                try:
                    mapping[os.path.normcase(os.path.realpath(p))] = p
                except Exception:
                    continue
    except Exception:
        pass
    globals()["_LM_ROOT_MAP_CACHE"] = mapping
    return mapping


def _lm_style_path(path):
    """把我们扫到的真实路径换成 LoRA Manager 认的写法（比如 <ComfyUI>/models/...）。

    注意不能对被映射的那一段做 normcase：Windows 下 normcase 会把盘符和整段路径变小写，
    LM 的库里存的是文件真实大小写，路径大小写不对它就匹配不上那行缓存（静默不更新）。
    """
    if not path:
        return ""
    try:
        real = os.path.realpath(path)
    except Exception:
        return str(path).replace("\\", "/")
    real_low = os.path.normcase(real)
    for root_real, root_raw in _lm_root_map().items():
        root_low = os.path.normcase(root_real)
        if real_low == root_low:
            return str(root_raw).replace("\\", "/")
        if real_low.startswith(root_low + os.sep):
            # 只比较前缀（忽略大小写），拼回去的仍是磁盘上的原始大小写
            rel = real[len(root_real) + 1:]
            return os.path.join(root_raw, rel).replace("\\", "/")
    return str(path).replace("\\", "/")


def _lm_save_metadata(model_path, fields):
    """把若干字段塞进 LoRA Manager 的那行缓存（内部就是它自己的 save-metadata，顺便写 sidecar）。"""
    try:
        port = int(getattr(PromptServer.instance, "port", 8188) or 8188)
    except Exception:
        port = 8188
    payload = {"file_path": _lm_style_path(model_path)}
    payload.update(fields)
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:%d/api/lm/checkpoints/save-metadata" % port,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = resp.read().decode("utf-8", "ignore")
        ok = '"success":true' in body.replace(" ", "").lower()
        if not ok:
            print("[MA Loader] LM 同步返回失败 %s: %s" % (payload["file_path"], body[:200]))
        return ok
    except Exception as e:
        print("[MA Loader] LM 同步异常 %s: %s" % (payload["file_path"], e))
        return False


def _lm_sync_base_model(model_path):
    """把刚写好的 sidecar 同步进 LoRA Manager 的缓存（没装 LM 就静默跳过）。

    LM 的扫描只在文件「新增/删名」时才重读 sidecar，已有行不会因为 sidecar 变化而刷新，
    所以直接走它自己的 save-metadata：既写 sidecar 又更新那一行缓存。
    """
    meta = _read_base_sidecar(model_path)
    if not meta:
        return False
    preview = meta.get("preview_url") or ""
    if not preview or _is_network_path(preview) or not os.path.isfile(preview):
        preview = _base_preview_file(model_path)
    fields = {
        "model_name": meta.get("model_name") or "",
        "base_model": meta.get("base_model") or "Unknown",
        "from_civitai": bool(meta.get("from_civitai")),
        "civitai": meta.get("civitai") or {},
        "tags": meta.get("tags") or [],
        "trainedWords": meta.get("trainedWords") or [],
        "notes": meta.get("notes") or "",
        "sha256": meta.get("sha256") or "",
        "hash_status": meta.get("hash_status") or "",
        "metadata_source": meta.get("metadata_source") or "",
        "preview_nsfw_level": meta.get("preview_nsfw_level") or 0,
        "sub_type": meta.get("sub_type") or "",
        "preview_url": _lm_style_path(preview) if preview else "",
    }
    return _lm_save_metadata(model_path, fields)


@PromptServer.instance.routes.post("/malora/base_models/fetch_info")
async def base_model_fetch_info(request):
    """基础模型信息下载（不经过 LoRA Manager，自己算 hash 抓 Civitai）。

    列表本身是自建扫描（/malora/base_models/list），所以「只装本插件」也能用；
    写出来的 sidecar/预览文件与 LoRA Manager 完全同格式，之后装它即可直接读。
    """
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    paths = payload.get("paths")
    if not isinstance(paths, list):
        single = payload.get("path")
        paths = [single] if single else []
    pool = asyncio.Semaphore(3)

    async def one(path):
        async with pool:
            try:
                return path, await _run_blocking(_fetch_base_info, str(path))
            except Exception as e:
                return path, {"success": False, "error": str(e)}

    tasks = [asyncio.create_task(one(str(path))) for path in paths[:60]]
    results = {}
    for path, result in await asyncio.gather(*tasks):
        results[path] = result
    _BASE_LIST_CACHE["data"] = None
    _BASE_LIST_CACHE["ts"] = 0.0
    return web.json_response({"results": results})


def get_preset_dir():
    target_dir = os.path.join(MagicUtils.USER_DIR, "lora_presets")
    if not os.path.exists(target_dir): os.makedirs(target_dir, exist_ok=True)
    return target_dir

def _preset_meta_path():
    return os.path.join(get_preset_dir(), "_meta.json")

def _load_preset_meta():
    meta = {"categories": [], "assignments": {}, "preset_order": []}
    try:
        path = _preset_meta_path()
        if os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                cats = data.get("categories")
                asg = data.get("assignments")
                if isinstance(cats, list):
                    meta["categories"] = [str(c).strip() for c in cats if str(c).strip()]
                if isinstance(asg, dict):
                    meta["assignments"] = {str(k): str(v).strip() for k, v in asg.items() if str(v).strip()}
                order = data.get("preset_order")
                if isinstance(order, list):
                    seen_order = set()
                    for key in order:
                        key = str(key).strip()
                        if key and key not in seen_order:
                            seen_order.add(key)
                            meta["preset_order"].append(key)
    except Exception as e:
        print(f"⚠️ [MA Loader] 读取预设分类失败: {e}")
    return meta

def _save_preset_meta(meta):
    with open(_preset_meta_path(), "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2, ensure_ascii=False)

@PromptServer.instance.routes.get("/malora/lora/preset_meta")
async def get_preset_meta(request):
    return web.json_response(_load_preset_meta())

@PromptServer.instance.routes.post("/malora/lora/preset_meta")
async def save_preset_meta(request):
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        cats = []
        seen = set()
        for c in (data.get("categories") or []):
            s = str(c).strip()
            if s and s not in seen:
                seen.add(s)
                cats.append(s)
        asg = {}
        for k, v in (data.get("assignments") or {}).items():
            k = str(k).strip()
            v = str(v).strip()
            if k and v:
                asg[k] = v
        order = []
        seen_order = set()
        for key in (data.get("preset_order") or []):
            key = str(key).strip()
            if key and key not in seen_order:
                seen_order.add(key)
                order.append(key)
        _save_preset_meta({"categories": cats, "assignments": asg, "preset_order": order})
        return web.json_response({"status": "success"})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)})

def _favorites_path():
    os.makedirs(MagicUtils.USER_DIR, exist_ok=True)
    return os.path.join(MagicUtils.USER_DIR, "lora_favorites.json")

def _load_favorites():
    collections = []
    try:
        path = _favorites_path()
        if os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            raw = data.get("collections") if isinstance(data, dict) else data
            if isinstance(raw, list):
                for c in raw:
                    if not isinstance(c, dict):
                        continue
                    name = str(c.get("name") or "").strip()
                    if not name:
                        continue
                    items, seen = [], set()
                    for x in (c.get("items") or []):
                        s = str(x).strip()
                        if s and s not in seen:
                            seen.add(s)
                            items.append(s)
                    collections.append({"name": name, "items": items})
    except Exception as e:
        print(f"⚠️ [MA Loader] 读取收藏夹失败: {e}")
    return collections

@PromptServer.instance.routes.get("/malora/lora/favorites")
async def get_favorites(request):
    return web.json_response({"collections": _load_favorites()})

@PromptServer.instance.routes.post("/malora/lora/favorites")
async def save_favorites(request):
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        raw = data.get("collections") or []
        collections = []
        for c in raw:
            if not isinstance(c, dict):
                continue
            name = str(c.get("name") or "").strip()
            if not name:
                continue
            items, seen = [], set()
            for x in (c.get("items") or []):
                s = str(x).strip()
                if s and s not in seen:
                    seen.add(s)
                    items.append(s)
            collections.append({"name": name, "items": items})
        with open(_favorites_path(), "w", encoding="utf-8") as f:
            json.dump({"collections": collections}, f, indent=2, ensure_ascii=False)
        return web.json_response({"status": "success", "collections": collections})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)})


def _notes_path():
    os.makedirs(MagicUtils.USER_DIR, exist_ok=True)
    return os.path.join(MagicUtils.USER_DIR, "lora_notes.json")


def _load_notes():
    try:
        with open(_notes_path(), "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            return {str(k): str(v) for k, v in data.items() if str(k).strip()}
    except (OSError, ValueError):
        pass
    return {}


def _save_notes(notes):
    path = _notes_path()
    fd, temp_path = tempfile.mkstemp(prefix=".lora-notes-", suffix=".tmp", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(notes, f, indent=2, ensure_ascii=False)
        os.replace(temp_path, path)
    finally:
        if os.path.exists(temp_path):
            os.remove(temp_path)


@PromptServer.instance.routes.get("/malora/lora/notes")
async def get_lora_notes(request):
    return web.json_response({"notes": _load_notes()})


@PromptServer.instance.routes.post("/malora/lora/notes")
async def save_lora_notes(request):
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        name = str(data.get("name") or "").strip()[:512]
        note = str(data.get("note") or "")[:2000]
        if not name:
            return web.json_response({"status": "error", "message": "Missing LoRA name"}, status=400)
        notes = _load_notes()
        if note.strip():
            notes[name] = note
        else:
            notes.pop(name, None)
        _save_notes(notes)
        # 12/08：备注同样落一份到 sidecar（notes_set 标记），否则换个工作流/重启后
        # 只剩 lora_notes.json，分不清「本来没有备注」和「手动清空」。
        try:
            lora_path = folder_paths.get_full_path("loras", name)
            if lora_path and os.path.exists(lora_path):
                lm_sidecar.write(lora_path, notes=note, notes_set=True)
                _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
        except Exception as e:
            print(f"⚠️ [MA Loader] 同步 Lora-Manager 备注失败: {e}")
        return web.json_response({"status": "success", "notes": notes})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)})


@PromptServer.instance.routes.get("/malora/lora/lm_info")
async def get_lm_info(request):
    """Lora-Manager sidecar 里的标题/备注/触发词/基础模型。"""
    try:
        names = folder_paths.get_filename_list("loras")
        result = {}
        for name in names:
            lora_path = folder_paths.get_full_path("loras", name)
            if not lora_path:
                continue
            info = _lm_info(lora_path)
            if info:
                result[name] = info
        return web.json_response({"info": result})
    except Exception as e:
        return web.json_response({"info": {}, "error": str(e)})


@PromptServer.instance.routes.get("/malora/lora/info")
async def get_lora_info_one(request):
    """单个 LoRA 的 sidecar 信息（编辑窗口实时取，避免前端缓存过期）。"""
    try:
        name = str(request.query.get("name") or request.query.get("lora_name") or "").strip()
        if not name:
            return web.json_response({"status": "error", "message": "Missing name parameter"}, status=400)
        lora_path = folder_paths.get_full_path("loras", name)
        if not lora_path or not os.path.isfile(lora_path):
            return web.json_response({"status": "error", "message": f"LoRA file not found: {name}"}, status=404)
        return web.json_response({"status": "success", "name": name, "info": _lm_info(lora_path)})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)


@PromptServer.instance.routes.post("/malora/lora/set_recommended_weight")
async def set_recommended_weight(request):
    """手动设置/清除作者推荐权重，支持单值（0.70）与范围（0.5~1.5、-4~4）。"""
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        name = str(data.get("lora_name") or data.get("lora_filename") or "").strip()
        raw = str(data.get("text") if data.get("text") is not None else data.get("value") or "").strip()
        if not name:
            return web.json_response({"status": "error", "message": "Missing lora_name parameter"}, status=400)
        lora_path = folder_paths.get_full_path("loras", name)
        if not lora_path or not os.path.isfile(lora_path):
            return web.json_response({"status": "error", "message": f"LoRA file not found: {name}"}, status=404)
        if not raw:
            # 清空 = 交回自动解析（下次补全会重新爬一次）
            lm_sidecar.write(lora_path, recommended_weight_clear=True,
                             recommended_weight_source="", recommended_weight_text="",
                             recommended_weight_checked=False, recommended_weight_ver=None)
            _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
            _META_INVENTORY_CACHE.clear()
            return web.json_response({"status": "success", "recommended_weight": None,
                                      "recommended_weight_text": "", "recommended_weight_source": ""})
        weight, text = _parse_weight_input(raw)
        if weight is None and not text:
            return web.json_response(
                {"status": "error", "message": "格式不对：单值写 0.70；范围写 0.5~1.5 或 -4~4"}, status=400)
        lm_sidecar.write(lora_path, recommended_weight=weight,
                         recommended_weight_clear=weight is None,
                         recommended_weight_source="手动", recommended_weight_text=text,
                         recommended_weight_checked=True, recommended_weight_ver=_RECOMMENDED_WEIGHT_VER)
        _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
        _META_INVENTORY_CACHE.clear()
        return web.json_response({"status": "success", "recommended_weight": weight,
                                  "recommended_weight_text": text,
                                  "recommended_weight_source": "手动"})
    except Exception as e:
        print(f"⚠️ [MA Loader] 保存作者推荐权重失败: {e}")
        return web.json_response({"status": "error", "message": str(e)}, status=500)


@PromptServer.instance.routes.get("/malora/lora/paths")
async def get_lora_paths(request):
    """LoRA 绝对路径映射，供编辑窗口显示位置。"""
    try:
        result = {}
        for name in folder_paths.get_filename_list("loras"):
            path = folder_paths.get_full_path("loras", name)
            if path:
                result[name] = path.replace("\\", "/")
        return web.json_response({"paths": result})
    except Exception as e:
        return web.json_response({"paths": {}, "error": str(e)})


@PromptServer.instance.routes.post("/malora/lora/open_folder")
async def open_lora_folder(request):
    """在系统文件管理器中打开该 LoRA 所在目录。"""
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        name = str(data.get("lora_name") or "").strip()
        path = folder_paths.get_full_path("loras", name) if name else None
        if not path or not os.path.isfile(path):
            return web.json_response({"status": "error", "message": "LoRA file not found"}, status=404)
        folder = os.path.dirname(path)
        if os.name == "nt":
            import subprocess
            subprocess.Popen(["explorer", f"/select,{os.path.normpath(path)}"])
        else:
            import subprocess
            subprocess.Popen(["xdg-open", folder])
        return web.json_response({"status": "success", "folder": folder})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)


@PromptServer.instance.routes.post("/malora/lora/save_preset")
async def save_preset(request):
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        preset_name = data.get("name")
        content = data.get("content")
        if not preset_name or not content: return web.json_response({"status": "error"})
        file_path = _preset_file_path(preset_name)
        if not file_path:
            return web.json_response({"status": "error", "message": "Invalid preset name"})

        with open(file_path, "w", encoding="utf-8") as f:
            json.dump(content, f, indent=4, ensure_ascii=False)
        if "category" in data:
            meta = _load_preset_meta()
            category = str(data.get("category") or "").strip()
            if category:
                if category not in meta["categories"]:
                    meta["categories"].append(category)
                meta["assignments"][str(preset_name)] = category
            else:
                meta["assignments"].pop(str(preset_name), None)
            _save_preset_meta(meta)
        return web.json_response({"status": "success"})
    except Exception as e: return web.json_response({"status": "error", "message": str(e)})

@PromptServer.instance.routes.get("/malora/lora/get_presets")
async def get_presets(request):
    try:
        preset_dir = get_preset_dir()
        files = [f for f in os.listdir(preset_dir) if f.endswith(".json") and not f.startswith("_")]
        presets = {}
        for f in files:
            try:
                with open(os.path.join(preset_dir, f), 'r', encoding='utf-8') as pf:
                    presets[f.replace(".json", "")] = json.load(pf)
            except: pass
        return web.json_response({"presets": presets})
    except Exception as e: return web.json_response({"presets": {}, "error": str(e)})

@PromptServer.instance.routes.post("/malora/lora/delete_preset")
async def delete_preset(request):
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        preset_name = data.get("name")
        if not preset_name: return web.json_response({"status": "error", "message": "Missing preset name"})

        file_path = _preset_file_path(preset_name)
        if not file_path:
            return web.json_response({"status": "error", "message": "Invalid preset name"})

        if os.path.exists(file_path):
            os.remove(file_path)
            meta = _load_preset_meta()
            meta["assignments"].pop(str(preset_name), None)
            _save_preset_meta(meta)
            return web.json_response({"status": "success", "message": f"Preset '{preset_name}' deleted"})
        else:
            return web.json_response({"status": "error", "message": "Preset file does not exist"})
    except Exception as e: return web.json_response({"status": "error", "message": str(e)})

@PromptServer.instance.routes.post("/malora/lora/rename_preset")
async def rename_preset(request):
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        old = str(data.get("old") or "").strip()
        new = str(data.get("new") or "").strip()
        if not old or not new:
            return web.json_response({"status": "error", "message": "Missing old or new name"})
        if old == new:
            return web.json_response({"status": "success"})

        src = _preset_file_path(old)
        dst = _preset_file_path(new)
        if not src or not dst:
            return web.json_response({"status": "error", "message": "Preset names must be plain file names and cannot start with an underscore"})
        if not os.path.isfile(src):
            return web.json_response({"status": "error", "message": "Source preset does not exist"})
        if os.path.exists(dst):
            return web.json_response({"status": "error", "message": "A preset with that name already exists"})

        os.replace(src, dst)
        meta = _load_preset_meta()
        if old in meta["assignments"]:
            meta["assignments"][new] = meta["assignments"].pop(old)
        _save_preset_meta(meta)
        return web.json_response({"status": "success"})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)})

# --- 爬取功能辅助函数 ---

def clean_html(raw_html):
    """清理HTML标签"""
    if not raw_html:
        return ""
    text = re.sub(r'</p>|<br\s*/?>', '\n', raw_html, flags=re.IGNORECASE)
    text = re.sub(r'<.*?>', '', text)
    text = re.sub(r'\n\s*\n', '\n', text).strip()
    return text

def calculate_sha256(filepath):
    """计算文件SHA256哈希值"""
    sha256 = hashlib.sha256()
    chunk_size = 65536
    with open(filepath, 'rb') as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            sha256.update(chunk)
    return sha256.hexdigest()

# --- LoRA 检测（重复 / 可能新版本）---

_LORA_FILE_SUFFIXES = (".safetensors", ".ckpt", ".pt", ".pt2", ".bin", ".pth", ".sft", ".pkl")

def _norm_lora_rel(p):
    return (p or "").replace("\\", "/").strip()

def _is_lora_extension(filename):
    n = (filename or "").lower()
    return any(n.endswith(ext) for ext in _LORA_FILE_SUFFIXES)

def _list_lora_rel_paths_for_scope(all_rels, scope, path_parts):
    """
    scope: 'all' | 'folder'
    path_parts: [] = 仅 loras 根目录下的文件（无子路径）；['a','b'] = 路径 a/b/ 下（含子目录）全部 LoRA
    """
    path_parts = [str(x).replace("\\", "/").strip("/") for x in (path_parts or []) if str(x).strip()]
    prefix = "/".join(path_parts)
    out = []
    for rel in all_rels:
        nr = _norm_lora_rel(rel)
        base = nr.split("/")[-1]
        if not _is_lora_extension(base):
            continue
        if scope == "all":
            out.append(rel)
            continue
        if not prefix:
            if "/" not in nr:
                out.append(rel)
        else:
            pref = prefix + "/"
            if nr == prefix or nr.startswith(pref):
                out.append(rel)
    return out

def _read_safetensors_meta(path):
    try:
        from safetensors import safe_open
        with safe_open(path, framework="np") as f:
            return dict(f.metadata() or {})
    except Exception:
        return {}

def _extract_base_model(meta):
    if not meta:
        return ""
    for k in ("ss_base_model_name", "modelspec.architecture", "ss_sd_model_name", "modelspec.sai_model_spec", "base_model"):
        v = meta.get(k)
        if v is not None and str(v).strip():
            return str(v).strip()[:200]
    return ""


def _extract_base_model_from_sidecar(rel_path):
    """
    从爬取保存的介绍文件读「基础模型」（magicloradate/*.json 常为纯文本，非严格 JSON）。
    """
    fp = folder_paths.get_full_path("loras", rel_path)
    if not fp or not os.path.isfile(fp):
        return ""
    lora_dir = os.path.dirname(fp)
    stem = os.path.splitext(os.path.basename(fp))[0]
    paths_try = [
        os.path.join(lora_dir, "magicloradate", f"{stem}.json"),
        os.path.join(lora_dir, f"{stem}.json"),
        os.path.join(lora_dir, "magicloradate", f"{stem}.log"),
    ]
    for p in paths_try:
        if not os.path.isfile(p):
            continue
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                text = f.read(131072)
            m = re.search(r"^\s*基础模型\s*[:：]\s*(.+)$", text, re.MULTILINE)
            if m:
                return m.group(1).strip()[:200]
            m2 = re.search(r"^\s*base\s*model\s*[:：]\s*(.+)$", text, re.MULTILINE | re.IGNORECASE)
            if m2:
                return m2.group(1).strip()[:200]
            try:
                j = json.loads(text)
                if isinstance(j, dict):
                    for k in ("baseModel", "base_model", "base_model_name"):
                        v = j.get(k)
                        if v is not None and str(v).strip():
                            return str(v).strip()[:200]
            except Exception:
                pass
        except Exception:
            continue
    return ""

def _normalize_lora_stem(rel_path):
    stem = os.path.splitext(os.path.basename(rel_path))[0].lower()
    stem = re.sub(r"\s*\(\d+\)\s*$", "", stem)
    stem = re.sub(r"[_\s-]+(v|ver)\d+(\.\d+)?\s*$", "", stem, flags=re.IGNORECASE)
    stem = re.sub(r"[_\s.-]+\d{4}[-_]\d{2}[-_]\d{2}\s*$", "", stem)
    stem = stem.strip("._- \t")
    if not stem:
        stem = os.path.splitext(os.path.basename(rel_path))[0].lower()
    return stem

def _run_lora_detect_scan(scope, path_parts):
    scope = (scope or "folder").lower()
    if scope not in ("all", "folder"):
        scope = "folder"
    if not isinstance(path_parts, list):
        path_parts = []

    all_names = folder_paths.get_filename_list("loras")
    rels = _list_lora_rel_paths_for_scope(all_names, scope, path_parts)

    entries = []
    errors = []
    for rel in rels:
        fp = folder_paths.get_full_path("loras", rel)
        if not fp or not os.path.isfile(fp):
            continue
        try:
            st = os.stat(fp)
            mtime = int(st.st_mtime)
            size = st.st_size
            h = calculate_sha256(fp)
            meta = {}
            low = rel.lower()
            if low.endswith(".safetensors") or low.endswith(".sft"):
                meta = _read_safetensors_meta(fp)
            base = (_extract_base_model(meta) or "").lower()[:200]
            stem = _normalize_lora_stem(rel)
            entries.append({
                "path": _norm_lora_rel(rel),
                "hash": h,
                "mtime": mtime,
                "size": size,
                "base_model": base,
                "stem": stem,
            })
        except Exception as ex:
            errors.append({"path": rel, "error": str(ex)})

    by_hash = defaultdict(list)
    for e in entries:
        by_hash[e["hash"]].append(e)
    duplicates = []
    for h, lst in by_hash.items():
        if len(lst) > 1:
            duplicates.append({
                "hash": h,
                "files": sorted(lst, key=lambda x: x["path"]),
            })

    by_key_meta = defaultdict(list)
    by_key_weak = defaultdict(list)
    for e in entries:
        parent = os.path.dirname(e["path"]) or ""
        parent = parent.replace("\\", "/")
        if e["base_model"]:
            by_key_meta[(e["base_model"], e["stem"])].append(e)
        else:
            by_key_weak[(parent, e["stem"])].append(e)

    updates = []
    for (bm, stem), lst in by_key_meta.items():
        if len(lst) < 2 or len({e["hash"] for e in lst}) < 2:
            continue
        lst_sorted = sorted(lst, key=lambda x: x["mtime"], reverse=True)
        updates.append({
            "base_model": bm,
            "stem": stem,
            "newest": lst_sorted[0],
            "older": lst_sorted[1:],
        })

    updates_weak = []
    for (parent, stem), lst in by_key_weak.items():
        if len(lst) < 2 or len({e["hash"] for e in lst}) < 2:
            continue
        lst_sorted = sorted(lst, key=lambda x: x["mtime"], reverse=True)
        updates_weak.append({
            "parent": parent,
            "stem": stem,
            "newest": lst_sorted[0],
            "older": lst_sorted[1:],
        })

    return {
        "ok": True,
        "scoped_count": len(rels),
        "scanned": len(entries),
        "duplicates": duplicates,
        "errors": errors[:80],
    }


def _safe_run_lora_update_check(scope, path_parts):
    try:
        return _run_lora_update_check(scope, path_parts)
    except Exception as e:
        import traceback
        print(f"[ComfyUI-Magic-Assistant] lora update_check: {e}\n{traceback.format_exc()}")
        return {
            "ok": False,
            "error": str(e) or type(e).__name__,
            "updates": [],
            "scoped_count": 0,
            "scanned": 0,
            "errors": [],
        }


def _run_lora_update_check(scope, path_parts):
    """从 Civitai API 检查 LoRA 更新：遍历范围内的 LoRA，通过 SHA256 查询 Civitai 获取最新版本信息。"""
    scope = (scope or "folder").lower()
    if scope not in ("all", "folder"):
        scope = "folder"
    if not isinstance(path_parts, list):
        path_parts = []

    all_names = folder_paths.get_filename_list("loras")
    rels = _list_lora_rel_paths_for_scope(all_names, scope, path_parts)

    entries = []
    errors = []
    for rel in rels:
        fp = folder_paths.get_full_path("loras", rel)
        if not fp or not os.path.isfile(fp):
            continue
        try:
            st = os.stat(fp)
            mtime = int(st.st_mtime)
            size = st.st_size
            h = calculate_sha256(fp)
            low = rel.lower()
            is_safetensors = low.endswith(".safetensors") or low.endswith(".sft")
            entries.append({
                "path": _norm_lora_rel(rel),
                "hash": h,
                "mtime": mtime,
                "size": size,
                "is_safetensors": is_safetensors,
                "base_model": "",   # 稍后填充
            })
        except Exception as ex:
            errors.append({"path": rel, "error": str(ex)})

    # 批量读取 safetensors metadata（本地 base model）
    _bm_exts = (".safetensors", ".sft")
    for e in entries:
        if not e["is_safetensors"]:
            continue
        fp2 = folder_paths.get_full_path("loras", e["path"])
        if fp2 and os.path.isfile(fp2):
            try:
                meta = _read_safetensors_meta(fp2)
                e["base_model"] = _extract_base_model(meta)
            except Exception:
                pass
        if not (e.get("base_model") or "").strip():
            side = _extract_base_model_from_sidecar(e["path"])
            if side:
                e["base_model"] = side

    # 按 SHA256 分组，每组只需查询一次 Civitai
    by_hash = defaultdict(list)
    for e in entries:
        by_hash[e["hash"]].append(e)

    updates = []
    for h, group in by_hash.items():
        try:
            cv_data = fetch_civitai_data_by_hash(h)
            if not cv_data:
                continue
            local_vid = _normalize_civitai_version_id(cv_data.get("id"))
            local_version = _coerce_version_number(cv_data.get("versionNumber", 0))
            model = cv_data.get("model", {})
            if not isinstance(model, dict):
                model = {}
            versions = model.get("modelVersions")
            if not isinstance(versions, list):
                versions = []
            if not versions:
                continue
            local_bm_raw = (group[0].get("base_model") or "").strip()
            local_bm_norm = _normalize_base_model(local_bm_raw)
            # 优先用 hash 命中版本的 baseModel（比 ss_metadata 更准，因为是上传者填的）
            cv_bm_raw = (cv_data.get("baseModel") or "").strip()
            cv_bm_norm = _normalize_base_model(cv_bm_raw)

            # 在所有 modelVersions 中，先按 baseModel 分组，再在同组内找 max id
            # 只在「与本地 base model 相同的组」里找最新版
            bm_groups = defaultdict(list)
            for v in versions:
                if not isinstance(v, dict):
                    continue
                vid = _normalize_civitai_version_id(v.get("id"))
                if vid is None:
                    continue
                bm = _normalize_base_model(v.get("baseModel") or "")
                bm_groups[bm].append((vid, v))

            # 选用与本地 base model 匹配的那个分组；否则降级为 hash 命中版本的 base model
            target_bm = local_bm_norm if local_bm_norm else cv_bm_norm
            if not target_bm:
                target_bm = None

            candidates = []
            if target_bm and target_bm in bm_groups:
                candidates = bm_groups[target_bm]
            elif not target_bm:
                # 无 base model 时，对所有版本取 max id（避免漏报）
                for lst in bm_groups.values():
                    candidates.extend(lst)

            if not candidates:
                continue

            best_vid, best_ver = max(candidates, key=lambda x: x[0])
            max_vid = best_vid

            best_bm_norm = _normalize_base_model(best_ver.get("baseModel") or "")
            if target_bm and best_bm_norm and best_bm_norm != target_bm:
                continue
            # 本地已识别底模时，与 Civitai 最新版再比一次（防止归一化分组键一致但实际文案不同）
            if local_bm_norm and best_bm_norm and local_bm_norm != best_bm_norm:
                continue

            latest_version = _coerce_version_number(best_ver.get("versionNumber", 0))
            latest_version_id = best_ver.get("id")
            latest_download_url = None
            latest_published_at = None
            files = best_ver.get("files", [])
            if not isinstance(files, list):
                files = []
            for f in files:
                if not isinstance(f, dict):
                    continue
                if f.get("type") == "Model":
                    latest_download_url = f.get("downloadUrl") or f.get("url")
                    latest_published_at = f.get("publishedAt")
                    break

            newer_by_number = latest_version > local_version
            newer_by_id = local_vid is not None and max_vid > local_vid
            newer_by_date = False
            if not newer_by_number and not newer_by_id and local_vid is None:
                t_loc = _parse_civitai_dt(cv_data.get("createdAt"))
                t_best = _parse_civitai_dt(best_ver.get("createdAt") or best_ver.get("updatedAt"))
                if t_loc and t_best and t_best > t_loc:
                    newer_by_date = True
            if newer_by_number or newer_by_id or newer_by_date:
                updates.append({
                    "hash": h,
                    "path": group[0]["path"],
                    "local_version": local_version,
                    "latest_version": latest_version,
                    "local_label": _civitai_version_display(cv_data),
                    "latest_label": _civitai_version_display(best_ver),
                    "local_base_model": local_bm_raw,
                    "latest_base_model": (best_ver.get("baseModel") or "").strip(),
                    "latest_version_id": latest_version_id,
                    "latest_download_url": latest_download_url,
                    "model_url": f"https://{_civitai_host()}/models/{cv_data.get('modelId')}",
                    "model_name": model.get("name") if isinstance(model, dict) else "",
                    "published_at": latest_published_at,
                })
        except Exception as ex:
            errors.append({"path": group[0]["path"], "error": str(ex)})

    return {
        "ok": True,
        "scoped_count": len(rels),
        "scanned": len(entries),
        "updates": updates,
        "errors": errors[:80],
    }

class _CivitaiRequestError(RuntimeError):
    def __init__(self, message, status=None, retry_after=None):
        super().__init__(message)
        self.status = status
        self.stop_queue = status in (401, 403, 429)
        self.retry_after = retry_after


class _MetadataSourceError(RuntimeError):
    def __init__(self, message, state="error"):
        super().__init__(message)
        self.state = state


class _LocalChangedError(RuntimeError):
    pass


_LM_SETTINGS_PATH = os.path.join(os.environ.get("LOCALAPPDATA", ""), "ComfyUI-LoRA-Manager", "settings.json")
_MPL_SETTINGS_PATH = os.path.join(MagicUtils.USER_DIR, "mpl_settings.json")
_CIVITAI_HOST_CACHE = None


def _lm_settings():
    try:
        with open(_LM_SETTINGS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _load_mpl_settings():
    try:
        with open(_MPL_SETTINGS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_mpl_settings(data):
    os.makedirs(MagicUtils.USER_DIR, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=".mpl-settings-", suffix=".tmp", dir=os.path.dirname(_MPL_SETTINGS_PATH))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data if isinstance(data, dict) else {}, f, indent=2, ensure_ascii=False)
        os.replace(temp_path, _MPL_SETTINGS_PATH)
        try:
            os.chmod(_MPL_SETTINGS_PATH, 0o600)
        except OSError:
            pass
    finally:
        if os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                pass


def _plugin_civitai_api_key():
    # 统一走共享 Key 文件：画廊设置和 MA 加载器设置读写的是同一份 Key。
    return str(load_shared_civitai_api_key() or "").strip()


def _civitai_api_key_info():
    """返回当前生效的 Civitai Key 状态（只回传掩码，不回传完整 Key）。"""
    own = _plugin_civitai_api_key()
    lm = str(_lm_settings().get("civitai_api_key") or "").strip()
    active = own or lm
    masked = ("••••••" + active[-4:]) if active else ""
    return {
        "has_key": bool(active),
        "source": "plugin" if own else ("loramanager" if lm else "none"),
        "masked": masked,
        "plugin_key_set": bool(own),
        "loramanager_key_set": bool(lm),
    }


def _civitai_api_key():
    # 优先使用 MA 加载器自己保存的 Key；未保存时回退到 LoRA Manager 的 key。
    own = _plugin_civitai_api_key()
    if own:
        return own
    value = str(_lm_settings().get("civitai_api_key") or "").strip()
    return value


@PromptServer.instance.routes.get("/malora/settings/civitai")
async def get_civitai_settings(request):
    return web.json_response({"status": "success", **_civitai_api_key_info()})


@PromptServer.instance.routes.post("/malora/settings/civitai")
async def save_civitai_settings(request):
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    settings = _load_mpl_settings()
    if data.get("clear"):
        save_shared_civitai_api_key("")
        return web.json_response({"status": "success", **_civitai_api_key_info()})
    raw = data.get("civitai_api_key")
    if raw is None:
        return web.json_response({"status": "error", "message": "Missing civitai_api_key"}, status=400)
    key = "".join(str(raw).split())[:512]
    if not key:
        return web.json_response({"status": "error", "message": "Civitai API key cannot be empty"}, status=400)
    save_shared_civitai_api_key(key)
    return web.json_response({"status": "success", **_civitai_api_key_info()})


def _civitai_host():
    """跟随 Lora-Manager 的 civitai_host 设置，默认 civitai.com。"""
    global _CIVITAI_HOST_CACHE
    if _CIVITAI_HOST_CACHE is not None:
        return _CIVITAI_HOST_CACHE
    host = "civitai.com"
    try:
        with open(_LM_SETTINGS_PATH, "r", encoding="utf-8") as f:
            value = json.load(f).get("civitai_host")
        candidate = str(value or "").strip().split("://")[-1].strip("/")
        if re.fullmatch(r"[A-Za-z0-9.\-]+(:\d+)?", candidate):
            host = candidate
    except (OSError, ValueError):
        pass
    _CIVITAI_HOST_CACHE = host
    return host


_CIVITAI_TLS = None
_CIVITAI_SESS = None
_CVC_WARM_AT = 0


def _civitai_sess_lock():
    global _CIVITAI_TLS
    if _CIVITAI_TLS is None:
        import threading
        _CIVITAI_TLS = threading.Lock()
    return _CIVITAI_TLS


def _civitai_session():
    """全局共享的 keep-alive 连接池：省掉每次请求重做 DNS + TLS 握手。

    以前是每线程一个 Session，结果「后台抓模型介绍」的线程每次都是新线程，
    每条都要重新握手（实测 +1.4s）。连接池本身是线程安全的，共享一份即可。
    """
    global _CIVITAI_SESS
    if _CIVITAI_SESS is not None:
        return _CIVITAI_SESS
    try:
        import requests
        import threading
    except Exception:
        return None
    with _civitai_sess_lock():
        if _CIVITAI_SESS is None:
            sess = requests.Session()
            adapter = requests.adapters.HTTPAdapter(pool_connections=16, pool_maxsize=16, max_retries=0)
            sess.mount("https://", adapter)
            sess.mount("http://", adapter)
            _CIVITAI_SESS = sess
    return _CIVITAI_SESS


def _civitai_bg_prewarm():
    """后台把 Civitai 接口站 / 图片站的 DNS+TLS 握手先做掉（约 1~3s），
    用户真正点爬取时就不用再付这笔冷启动成本。2 分钟内只做一次。"""
    global _CVC_WARM_AT
    now = time.time()
    if now - float(_CVC_WARM_AT or 0) < 120:
        return
    _CVC_WARM_AT = now

    def _run():
        sess = _civitai_session()
        if sess is None:
            return
        for url, kw in ((f"https://{_civitai_host()}/", {}),
                        ("https://image.civitai.com/", {"proxies": _preview_proxies('https://image.civitai.com/')})):
            try:
                sess.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=(5, 8), **kw)
            except Exception:
                pass

    try:
        import threading
        threading.Thread(target=_run, daemon=True).start()
    except Exception:
        pass


def _civitai_json_request(url, phase, max_retries, api_delay):
    headers = {'User-Agent': 'Mozilla/5.0 Magic-Assistant/LoRA-Metadata'}
    api_key = _civitai_api_key()
    if api_key:
        headers['Authorization'] = f'Bearer {api_key}' 
    last_error = None
    for attempt in range(max(1, max_retries)):
        try:
            # 只在重试之间退避，首次请求不额外等待
            if api_delay and attempt:
                time.sleep(api_delay * (2 ** (attempt - 1)))
            sess = _civitai_session()
            if sess is not None:
                resp = sess.get(url, headers=headers, timeout=(6, 25))
                if resp.status_code != 200:
                    raise _CivitaiRequestError(f"获取 Civitai {phase}失败（HTTP {resp.status_code}）",
                                               resp.status_code, resp.headers.get("Retry-After"))
                data = resp.json()
            else:
                with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as response:
                    if response.status != 200:
                        raise _CivitaiRequestError(f"获取 Civitai {phase}失败（HTTP {response.status}）", response.status,
                                                   response.getheader("Retry-After"))
                    data = json.loads(response.read().decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError(f"Civitai returned an invalid {phase}")
            return data
        except urllib.error.HTTPError as e:
            retry_after = e.headers.get("Retry-After") if e.headers else None
            last_error = _CivitaiRequestError(f"获取 Civitai {phase}失败（HTTP {e.code}）", e.code, retry_after)
            if e.code < 500:
                break
        except _CivitaiRequestError as e:
            last_error = e
            if e.status == 429:
                # 触发 Civitai 限流时按 Retry-After 等一下再试，不要直接判失败
                try:
                    wait = float(e.retry_after) if e.retry_after else 4.0
                except (TypeError, ValueError):
                    wait = 4.0
                time.sleep(max(1.0, min(wait, 15.0)))
                continue
            if e.status and e.status < 500:
                break
        except Exception as e:
            _st = getattr(getattr(e, "response", None), "status_code", None)
            last_error = _CivitaiRequestError(f"获取 Civitai {phase}失败: {e}", _st)
            if _st and _st < 500:
                break
    raise last_error


def fetch_civitai_version_by_hash(hash_string, max_retries=3, api_delay=0.2, strict=False):
    """只取版本信息（by-hash 一发），模型介绍由调用方决定何时补。"""
    hnorm = (hash_string or "").strip()
    if not hnorm:
        return None
    _hit = _cvc_get("h:" + hnorm.lower())
    if isinstance(_hit, dict):
        if _hit.get("_not_found"):
            return None
        if _hit:
            out = _cvc_copy(_hit)
            out.pop("model", None)
            return out
    try:
        data = _civitai_json_request(f"https://{_civitai_host()}/api/v1/model-versions/by-hash/{hnorm.upper()}",
                                     "模型版本", max_retries, api_delay)
        if (_normalize_civitai_version_id(data.get("id")) or 0) <= 0 or (_normalize_civitai_version_id(data.get("modelId")) or 0) <= 0:
            raise _CivitaiRequestError("Civitai 返回了无效的模型版本信息")
    except _CivitaiRequestError as e:
        if e.status == 404:
            # 404 也记下来，批量里没收录的 LoRA 重跑时不必再问一次
            _cvc_put("h:" + hnorm.lower(), {"_not_found": True})
            return None
        if strict:
            raise
        return None
    _cvc_put("h:" + hnorm.lower(), _cvc_copy(data))
    return data


def attach_civitai_model(data, max_retries=3, api_delay=0.2):
    """把模型介绍（/api/v1/models/<modelId>）挂到版本数据上，带 m: 缓存。"""
    if not isinstance(data, dict):
        return data
    mid = _normalize_civitai_version_id(data.get("modelId"))
    if (mid or 0) <= 0:
        data["model"] = {}
        return data
    _mid_key = "m:%s" % mid
    _mhit = _cvc_get(_mid_key)
    if isinstance(_mhit, dict) and _mhit:
        data["model"] = _cvc_copy(_mhit)
        return data
    try:
        model = _civitai_json_request(f"https://{_civitai_host()}/api/v1/models/{data['modelId']}",
                                      "模型介绍", max_retries, api_delay)
        if _normalize_civitai_version_id(model.get("id")) != mid:
            raise _CivitaiRequestError("Civitai 返回了不匹配的模型介绍")
        data["model"] = model
        _cvc_put(_mid_key, model)
    except _CivitaiRequestError as e:
        data["model"] = {}
        data["_model_error"] = str(e)
        if e.stop_queue:
            data["_stop_queue"] = True
            data["_retry_after"] = e.retry_after
    return data


def _start_model_prefetch(version_data):
    """后台抓模型介绍（/api/v1/models），与写触发词、下预览图并行；返回 join 用的 holder。"""
    try:
        import threading
    except Exception:
        return None
    holder = {"event": threading.Event(), "data": None}

    def _run():
        try:
            holder["data"] = attach_civitai_model(dict(version_data))
        except Exception:
            holder["data"] = None
        finally:
            holder["event"].set()

    worker = threading.Thread(target=_run, daemon=True)
    worker.start()
    return holder


def fetch_civitai_data_by_hash(hash_string, max_retries=3, api_delay=0.2, strict=False, include_model=True):
    """Model-description failures preserve the valid version response and its fields."""
    data = fetch_civitai_version_by_hash(hash_string, max_retries, api_delay, strict)
    if data is None or not include_model:
        return data
    return attach_civitai_model(data, max_retries, api_delay)


# --- Civitai 响应磁盘缓存：同一个 sha256 / 版本号第二次爬取直接 0 请求 ---------
# Lora-Manager 把这三样（hash、版本信息、模型介绍）存在自己的 sqlite 里，所以它第二次爬
# 几乎是瞬时的；本插件以前每次都重新发 by-hash + models 两发请求（走代理 0.5~1.5s/发），
# 批量 30 个就是几十秒。这里按 hash（以及版本号兜底）落盘，TTL 7 天，条目上限 3000。
import copy as _copy_mod

_CVC_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                         ".civitai_data_cache.json")
_CVC_MEM = None
_CVC_LOCK = None
_CVC_TIMER = None
_CVC_TTL = 24 * 3600
_CVC_MAX_BYTES = 64 * 1024 * 1024


def _cvc_load():
    global _CVC_MEM
    if _CVC_MEM is not None:
        return _CVC_MEM
    try:
        with open(_CVC_PATH, "r", encoding="utf-8") as f:
            _CVC_MEM = json.load(f) or {}
    except Exception:
        _CVC_MEM = {}
    return _CVC_MEM


def _cvc_copy(data):
    try:
        return _copy_mod.deepcopy(data)
    except Exception:
        return json.loads(json.dumps(data))


def _cvc_get(key):
    d = _cvc_load().get(key)
    if not isinstance(d, dict):
        return None
    if time.time() - float(d.get("t") or 0) > _CVC_TTL:
        return None
    return d.get("v")


def _cvc_flush():
    """把内存缓存落盘（由 debounce 定时器调用）。"""
    global _CVC_TIMER
    with _CVC_LOCK:
        _CVC_TIMER = None
        disk = _cvc_load()
        try:
            tmp = _CVC_PATH + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(disk, f, ensure_ascii=False)
            os.replace(tmp, _CVC_PATH)
        except Exception:
            pass


def _cvc_put(key, value):
    global _CVC_LOCK, _CVC_TIMER
    try:
        import threading
        if _CVC_LOCK is None:
            _CVC_LOCK = threading.Lock()
        # 原样保存整份响应：缓存命中后写出的 .civitai.info / 预览必须与现抓的一致
        payload = _cvc_copy(value)
        try:
            nbytes = len(json.dumps(payload, ensure_ascii=False))
        except Exception:
            nbytes = 0
        with _CVC_LOCK:
            disk = _cvc_load()
            disk[key] = {"t": time.time(), "v": payload, "n": nbytes}
            if len(disk) > 3000:
                for k in sorted(disk, key=lambda x: float((disk[x] or {}).get("t") or 0))[:len(disk) - 3000]:
                    disk.pop(k, None)
            total = sum(int((disk[k] or {}).get("n") or 0) for k in disk)
            if total > _CVC_MAX_BYTES:
                order = sorted(disk, key=lambda x: float((disk[x] or {}).get("t") or 0))
                while total > _CVC_MAX_BYTES and len(order) > 1:
                    old = order.pop(0)
                    total -= int((disk.get(old) or {}).get("n") or 0)
                    disk.pop(old, None)
        # 落盘做 2 秒 debounce：批量写 30 个不必序列化 30 次大 JSON
        if _CVC_TIMER is None:
            _CVC_TIMER = threading.Timer(2.0, _cvc_flush)
            _CVC_TIMER.daemon = True
            _CVC_TIMER.start()
    except Exception:
        pass


def _atomic_write_lora_text(destination_path, content, before_replace=None):
    """只在完整写入后替换旧文件，临时文件留在目标目录内。"""
    os.makedirs(os.path.dirname(destination_path), exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=".magic-lora-", suffix=".tmp", dir=os.path.dirname(destination_path))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as out_file:
            out_file.write(content)
        if before_replace:
            before_replace()
        os.replace(temp_path, destination_path)
    finally:
        if os.path.exists(temp_path):
            os.remove(temp_path)

def _preview_proxies(url):
    """Civitai 图片 CDN 国内直连会连不上（实测 connect timeout），有系统代理就走代理。"""
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except Exception:
        return None
    if "civitai.com" not in host:
        return None
    proxy = _ca_proxy()
    if not proxy:
        return None
    return {"http": proxy, "https": proxy}


def _open_preview_stream(url, headers):
    """返回 (可读流, content-type, closer)；代理优先，失败再直连。"""
    if not _is_allowed_preview_url(url):
        raise ValueError("仅允许从 Civitai 官方域名通过 HTTPS 下载预览图")
    attempts = [_preview_proxies(url), None]
    last = None
    for px in attempts:
        try:
            sess = _civitai_session()
            if sess is not None:
                resp = sess.get(url, headers=headers, timeout=(5, 30), stream=True, proxies=px)
                if resp.status_code != 200:
                    raise _CivitaiRequestError(f"预览下载失败（HTTP {resp.status_code}）", resp.status_code,
                                               resp.headers.get("Retry-After"))
                resp.raw.decode_content = True
                return resp.raw, resp.headers.get("Content-Type", "") or "", resp.close
            resp = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30)
            if resp.status != 200:
                raise _CivitaiRequestError(f"预览下载失败（HTTP {resp.status}）", resp.status,
                                           resp.getheader("Retry-After"))
            return resp, resp.getheader("Content-Type") or "", resp.close
        except Exception as e:
            last = e
    raise last


def download_file(url, destination_path, before_replace=None, strict=False):
    """下载文件，如果是视频则提取第一帧"""
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
    }
    temp_path = None
    video_path = None
    cap = None
    closer = None
    try:
        response, content_type, closer = _open_preview_stream(url, headers)
        url_path = urllib.parse.urlparse(url).path.lower()
        is_video = content_type.startswith('video/') or url_path.endswith(('.mp4', '.avi', '.mov', '.mkv', '.webm'))
        if is_video and not CV2_AVAILABLE:
            raise _MetadataSourceError("来源预览是视频，当前环境无法提取预览帧", "unsupported")
        os.makedirs(os.path.dirname(destination_path), exist_ok=True)
        fd, temp_path = tempfile.mkstemp(
            prefix=".magic-lora-", suffix=os.path.splitext(destination_path)[1], dir=os.path.dirname(destination_path)
        )
        os.close(fd)
        if is_video:
            fd, video_path = tempfile.mkstemp(prefix=".magic-lora-", suffix=".mp4", dir=os.path.dirname(destination_path))
            os.close(fd)
            with open(video_path, 'wb') as out_file:
                shutil.copyfileobj(response, out_file)
            cap = cv2.VideoCapture(video_path)
            if cap.isOpened():
                ret, frame = cap.read()
                if not ret or not cv2.imwrite(temp_path, frame):
                    return False
            else:
                return False
        else:
            with open(temp_path, 'wb') as out_file:
                shutil.copyfileobj(response, out_file)
            # Civitai 有时返回无后缀图像；也避免把错误页保存成预览。
            with Image.open(temp_path) as source:
                source.load()
                source_format = source.format
                preview = source.copy()
            output_format = {'.png': 'PNG', '.jpg': 'JPEG', '.jpeg': 'JPEG', '.webp': 'WEBP'}.get(
                os.path.splitext(destination_path)[1].lower()
            )
            if output_format and source_format != output_format:
                if output_format == 'JPEG':
                    preview = preview.convert('RGB')
                preview.save(temp_path, format=output_format)
        if before_replace:
            before_replace()
        os.replace(temp_path, destination_path)
        return True
    except urllib.error.HTTPError as e:
        if strict:
            raise _CivitaiRequestError(f"预览下载失败（HTTP {e.code}）", e.code,
                                       e.headers.get("Retry-After") if e.headers else None) from e
        print(f"下载文件时出错（HTTP {e.code}）")
    except Exception as e:
        if strict:
            raise
        print(f"下载文件时出错 {url}: {e}")
    finally:
        if closer is not None:
            try:
                closer()
            except Exception:
                pass
        if cap is not None:
            cap.release()
        for path in (temp_path, video_path):
            if path and os.path.exists(path):
                os.remove(path)
    return False

def extract_lora_weight_from_civitai_data(civitai_data, lora_filename):
    """Prefer exact source identity; an exact filename is a conservative fallback."""
    lora_basename = os.path.splitext(os.path.basename(lora_filename))[0].strip().casefold()
    target_id = _normalize_civitai_version_id(civitai_data.get("id"))
    target_hash = str(civitai_data.get("_source_sha256") or "").casefold()
    exact = []
    named = []
    for image in civitai_data.get("images") or []:
        if not isinstance(image, dict):
            continue
        meta = image.get("meta") or {}
        if not isinstance(meta, dict):
            continue
        resources = []
        for key in ("civitaiResources", "resources", "additionalResources"):
            if isinstance(meta.get(key), list):
                resources.extend(meta[key])
        for resource in resources:
            if not isinstance(resource, dict) or str(resource.get("type", "lora")).casefold() not in ("lora", "locon"):
                continue
            try:
                weight = resource.get("weight")
                if weight is None or isinstance(weight, bool):
                    continue
                weight = float(weight)
                if not math.isfinite(weight):
                    continue
            except (ValueError, TypeError, OverflowError):
                continue
            version_id = next((_normalize_civitai_version_id(resource[key]) for key in ("modelVersionId", "versionId")
                               if key in resource), None)
            resource_hash = resource.get("hash")
            if not resource_hash and isinstance(resource.get("hashes"), dict):
                resource_hash = resource["hashes"].get("SHA256") or resource["hashes"].get("AutoV2")
            if not resource_hash and isinstance(meta.get("hashes"), dict):
                resource_hash = meta["hashes"].get(f"lora:{resource.get('name', '')}")
            resource_hash = str(resource_hash or "").casefold()
            if version_id is not None:
                if version_id == target_id:
                    exact.append(weight)
                continue
            if resource_hash:
                if target_hash and len(resource_hash) >= 10 and target_hash.startswith(resource_hash):
                    exact.append(weight)
                continue
            resource_name = os.path.splitext(str(resource.get("name") or ""))[0].strip().casefold()
            if resource_name and resource_name == lora_basename:
                named.append(weight)
    return exact[0] if exact else (named[0] if named else None)


def _fetch_civitai_by_version(version_id, include_model=True):
    """用 Lora-Manager 数据库里的版本 ID 直接取来源信息。"""
    try:
        vid = int(version_id)
    except (TypeError, ValueError):
        return None
    if include_model:
        _hit = _cvc_get("v:%d" % vid)
        if isinstance(_hit, dict):
            if _hit.get("_not_found"):
                return None
            if _hit:
                return _cvc_copy(_hit)
    try:
        data = _civitai_json_request(f"https://{_civitai_host()}/api/v1/model-versions/{vid}",
                                     "模型版本", 2, 0.2)
    except Exception as e:
        print(f"⚠️ [MA Loader] 按版本 ID 获取失败: {e}")
        if getattr(e, "status", None) == 404:
            _cvc_put("v:%d" % vid, {"_not_found": True})
        return None
    if not isinstance(data, dict):
        return None
    if include_model and data.get("modelId"):
        _mid_key = "m:%s" % _normalize_civitai_version_id(data.get("modelId"))
        _mhit = _cvc_get(_mid_key)
        if isinstance(_mhit, dict) and _mhit:
            data["model"] = _cvc_copy(_mhit)
            _cvc_put("v:%d" % vid, data)
            return data
        try:
            model = _civitai_json_request(f"https://{_civitai_host()}/api/v1/models/{data['modelId']}",
                                          "模型介绍", 2, 0.2)
            data["model"] = model if isinstance(model, dict) else {}
            if data["model"]:
                _cvc_put(_mid_key, data["model"])
        except Exception:
            data["model"] = {}
    if include_model and data.get("model"):
        _cvc_put("v:%d" % vid, data)
    return data


# --- 原作者推荐权重解析（从 Civitai 描述文本提取） ---
_RECOMMENDED_WEIGHT_VER = 2   # 提取逻辑升级时 +1：旧持久化条目自动重查一次
# 只匹配明确的"推荐/建议/权重"语义 + 0.x 数值，避免把 CFG/steps 等误当成权重。
_RE_WEIGHT_HINT = (
    r"(?:suggested\s+ranges?|suggested\s+strength|suggested\s+weight|"
    r"recommended\s+(?:lora\s+)?(?:strength|weight|settings?)|"
    r"recommended\s+for\s+general\s+use|recommend\s+to\s+keep\s+it\s+at|"
    r"recommended|suggested|recommend|suggest|"
    r"推荐权重|推荐值|建议权重|建议值|权重|强度|"
    r"strength|weights?)"
)
# 12/08 适配：滑块 LoRA 的推荐权重是范围（如 -4.0 to 4.0 / -6 to +8 / 0.4 to 1.2），
# 严格 hint + 带符号数字，数字可负、可超 1（上限 9 防 CFG/steps 误抓）
_RE_RANGE_STRICT = re.compile(
    r"(?:recommended\s+range|suggested\s+range|recommended\s+(?:lora\s+)?(?:strength|weight|range)|"
    r"suggested\s+(?:strength|weight)|lora\s+weight|"
    r"推荐(?:\s*lora)?\s*(?:强度|权重|值)|建议(?:\s*lora)?\s*(?:强度|权重|值)|权重范围|强度范围)"
    r"\s*[:：]?\s*[^\d+-]{0,40}?"
    r"([+-]?\d+(?:\.\d+)?)\s*(?:[-–—~～]\s*|\s*(?:to|and|到|至)\s*)\s*([+-]?\d+(?:\.\d+)?)",
    re.I)


def _fmt_num(x):
    return ("%.2f" % x).rstrip("0").rstrip(".")
_RE_WEIGHT_NUM = r"(0\.\d+|[01](?:\.0)?)"
_RE_WEIGHT_PHRASE = re.compile(
    _RE_WEIGHT_HINT + r"\s*[:：]?\s*(?:around|about|start\s+at|approximately|约|大约|至)?\s*"
    + _RE_WEIGHT_NUM + r"\s*(?:[-–—~～至]\s*" + _RE_WEIGHT_NUM + r")?",
    re.I,
)


def _html_to_text(value):
    if not isinstance(value, str):
        return ""
    txt = re.sub(r"<[^>]+>", " ", value)
    txt = html.unescape(txt)
    return re.sub(r"\s+", " ", txt).strip()


def _weight_candidates(civitai_data=None, meta=None):
    """可解析推荐权重的文本来源：版本描述 > 模型描述 > sidecar 备注。"""
    candidates = []
    if isinstance(civitai_data, dict):
        version_desc = civitai_data.get("description")
        if version_desc:
            candidates.append(("版本描述", version_desc))
        model = civitai_data.get("model")
        if isinstance(model, dict) and model.get("description"):
            candidates.append(("模型描述", model.get("description")))
    if isinstance(meta, dict):
        desc = meta.get("description")
        if isinstance(desc, str) and desc.strip():
            candidates.append(("版本描述", desc))
        note = str(meta.get("notes") or "").strip()
        if note:
            candidates.append(("备注", note))
        cv = meta.get("civitai")
        if isinstance(cv, dict):
            m = cv.get("model")
            if isinstance(m, dict) and m.get("description"):
                candidates.append(("模型描述", m.get("description")))
            cv_desc = cv.get("description")
            if isinstance(cv_desc, str) and cv_desc.strip():
                candidates.append(("版本描述", cv_desc))
        md = str(meta.get("modelDescription") or "").strip()
        if md:
            candidates.append(("模型描述", md))
    return candidates


def _scan_weight_candidates(candidates):
    """在若干描述文本里找推荐权重：范围优先（滑块 LoRA），其次 0~1 单值。"""
    for label, raw in candidates:
        text = _html_to_text(raw)
        if not text:
            continue
        # 范围优先（滑块 LoRA）
        m = _RE_RANGE_STRICT.search(text)
        if m:
            try:
                lo, hi = float(m.group(1)), float(m.group(2))
            except (TypeError, ValueError):
                lo = hi = None
            if lo is not None and hi is not None and lo < hi and -9 <= lo and hi <= 9:
                t = "%s~%s" % (_fmt_num(lo), _fmt_num(hi))
                w = round(lo, 2) if 0.01 <= lo <= 1.0 else None
                return w, "%s：%s" % (label, m.group(0)[:60]), t
        for match in _RE_WEIGHT_PHRASE.finditer(text):
            nums = [g for g in match.groups() if g]
            try:
                val = float(nums[0]) if nums else None
            except (TypeError, ValueError):
                val = None
            if val is None or not (0.01 <= val <= 1.0):
                continue
            return round(val, 2), "%s：%s" % (label, match.group(0)[:60]), None
    return None, "", None


def _recommended_weight_differs_from_source(meta):
    """本地描述里能解析出的权重/范围，与已持久化的结论不一致 → 该重新下载信息。

    12/08：典型场景是旧版本只存了单值 `0.5`、而作者描述其实是范围 `0.5~1.5`，
    这时「已检查」并不代表信息是对的，必须再抓一次把范围补上。
    """
    if not isinstance(meta, dict):
        return False
    saved_w, _saved_src = lm_sidecar.recommended_weight(meta)
    saved_text = str(meta.get("recommended_weight_text") or "").strip()
    if saved_w is None and not saved_text:
        return False
    weight, _src, text = _scan_weight_candidates(_weight_candidates(None, meta))
    if text:
        return saved_text != text
    if weight is not None:
        return saved_w != weight or saved_text != ""
    return False


def _extract_recommended_weight(civitai_data=None, lora_path=None, force=False):
    """从本地已存信息或 Civitai 作者描述里解析推荐权重。

    返回 (weight:float|None, source:str, weight_text:str|None)。
    滑块 LoRA 的范围值（12/08 适配）返回 text，如 "-4~4"、"0.4~1.2"；
    0-1 区间的范围另取下限作主值，双极滑块（-4~4）无主值。
    优先级：sidecar 已持久化 > 版本描述 > 模型描述 > sidecar notes。
    force=True 时忽略已持久化结论，强制从来源重新解析（用于「已有结论和描述不一致」）。
    """
    if lora_path and not force:
        meta = _lm_meta(lora_path)
        saved_text = str((meta or {}).get("recommended_weight_text") or "").strip() if isinstance(meta, dict) else ""
        # 12/08：ver 不符的旧持久化条目（可能是 over 误匹配的垃圾值）——忽略，直接重提取
        ver_ok = isinstance(meta, dict) and meta.get("recommended_weight_ver") == _RECOMMENDED_WEIGHT_VER
        if ver_ok:
            if saved_text and meta.get("recommended_weight_checked") is True:
                saved_w, saved_src = lm_sidecar.recommended_weight(meta)
                return saved_w, saved_src, saved_text
            saved_w, saved_src = lm_sidecar.recommended_weight(meta)
            if saved_w is not None:
                return saved_w, saved_src, (saved_text or None)
    candidates = _weight_candidates(civitai_data, _lm_meta(lora_path) if lora_path else None)
    return _scan_weight_candidates(candidates)


_RE_WEIGHT_STRICT = re.compile(
    r"(?:suggested\s+(?:ranges?|strength|weight)|recommended\s+(?:lora\s+)?(?:strength|weight|settings?)|"
    r"recommended\s+for\s+general\s+use|recommend\s+to\s+keep\s+it\s+at|"
    r"推荐(?:\s*lora)?\s*(?:强度|权重|值)|建议(?:\s*lora)?\s*(?:强度|权重|值))"
    r"\s*[:：]?\s*(?:around|about|start\s+at|approximately|约|大约|至)?\s*"
    r"(?:0\.\d+|[01](?:\.0)?)",
    re.I,
)


def _civitai_recommended_weight_available(lora_path, meta=None):
    """本地 Civitai 描述里是否明确写了推荐权重（只用于判断待处理）。"""
    if meta is None:
        meta = _lm_meta(lora_path)
    if not isinstance(meta, dict) or meta.get("recommended_weight_checked") is True:
        return False
    cv = meta.get("civitai")
    cv = cv if isinstance(cv, dict) else {}
    model = cv.get("model")
    model = model if isinstance(model, dict) else {}
    for raw in (meta.get("description"), meta.get("modelDescription"), meta.get("notes"),
                cv.get("description"), model.get("description")):
        text = _html_to_text(raw)
        if text and _RE_WEIGHT_STRICT.search(text):
            return True
    return False


_RE_WEIGHT_EDIT_RANGE = re.compile(
    r"^\s*([+-]?\d+(?:\.\d+)?)\s*(?:~|～|—|–|至|到|to|-)\s*([+-]?\d+(?:\.\d+)?)\s*$", re.I)
_RE_WEIGHT_EDIT_SINGLE = re.compile(r"^\s*([+-]?\d+(?:\.\d+)?)\s*$")


def _recommended_weight_state(lora_path):
    """读取已持久化的推荐权重：返回 (weight, text, checked, ver_ok)。"""
    meta = _lm_meta(lora_path) or {}
    if not isinstance(meta, dict):
        return None, "", False, False
    weight, _src = lm_sidecar.recommended_weight(meta)
    text = str(meta.get("recommended_weight_text") or "").strip()
    checked = meta.get("recommended_weight_checked") is True
    ver_ok = meta.get("recommended_weight_ver") == _RECOMMENDED_WEIGHT_VER
    return weight, text, checked, ver_ok


def _recommended_weight_needs_fetch(lora_path):
    """是否还需要去来源解析推荐权重。

    12/08 修：以前只看单值（saved_rec_w is None），于是
    - 滑块范围的只存了 text、单值恒为空 → 每次批量都重爬一遍；
    - 只存了单值、范围没抽到 → 判定「已有」，批量面板永远补不到范围。
    现在按「提取逻辑版本」判定：没检查过、或版本过旧才重爬；
    同一版本下已检查（无论拿到单值/范围、还是确认没有）都算定论，不再重复请求来源。
    12/08 追加：本地描述里其实写着范围、而持久化只存了单值（或范围不一致）时，也算需要重下。
    """
    _weight, _text, checked, ver_ok = _recommended_weight_state(lora_path)
    if (not checked) or (not ver_ok):
        return True
    return _recommended_weight_differs_from_source(_lm_meta(lora_path))


def _parse_weight_input(raw):
    """把用户手输的推荐权重解析成 (weight|None, text|"")。"""
    value = str(raw or "").strip()
    value = value.replace("–", "-").replace("—", "-")
    if not value:
        return None, ""
    m = _RE_WEIGHT_EDIT_RANGE.match(value)
    if m:
        try:
            lo, hi = float(m.group(1)), float(m.group(2))
        except (TypeError, ValueError):
            return None, ""
        if not (lo < hi) or lo < -9 or hi > 9:
            return None, ""
        weight = round(lo, 2) if 0.01 <= lo <= 1.0 else None
        return weight, "%s~%s" % (_fmt_num(lo), _fmt_num(hi))
    m = _RE_WEIGHT_EDIT_SINGLE.match(value)
    if m:
        try:
            num = float(m.group(1))
        except (TypeError, ValueError):
            return None, ""
        if 0.01 <= num <= 1.0:
            return round(num, 2), ""
        return None, ""
    return None, ""


def _apply_recommended_weight(result, lora_path, civitai_data=None, quiet=False, force=False):
    """解析作者推荐权重 → 写入返回数据并持久化到 LM sidecar。"""
    try:
        rec_w, rec_src, rec_text = _extract_recommended_weight(civitai_data, lora_path, force=force)
    except Exception as e:
        print(f"⚠️ [MA Loader] 解析推荐权重失败: {e}")
        rec_w, rec_src, rec_text = None, "", None
    data = result.setdefault("data", {})
    if rec_text:
        data["recommendedWeightText"] = rec_text
    if rec_w is not None:
        data["recommendedWeight"] = rec_w
        data["recommendedWeightSource"] = rec_src
        data["recommendedWeightSkipped"] = False
        try:
            lm_sidecar.write(lora_path, recommended_weight=rec_w,
                             recommended_weight_source=rec_src, recommended_weight_checked=True,
                             recommended_weight_text=rec_text, recommended_weight_ver=_RECOMMENDED_WEIGHT_VER)
            _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
        except Exception as e:
            print(f"⚠️ [MA Loader] 保存推荐权重到信息管理失败: {e}")
        if not quiet:
            result["recommended_weight_note"] = f"作者推荐权重 {rec_w:.2f}" + (f"（范围 {rec_text}）" if rec_text else f"（{rec_src or '已保存'}）")
        return rec_w
    if rec_text:
        # 滑块范围（无 0-1 主值，如 -4~4 / -6~+8）：只持久化范围文本
        data["recommendedWeightSkipped"] = False
        try:
            lm_sidecar.write(lora_path, recommended_weight_text=rec_text,
                             recommended_weight_source=rec_src, recommended_weight_checked=True,
                             recommended_weight_ver=_RECOMMENDED_WEIGHT_VER)
            _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
        except Exception as e:
            print(f"⚠️ [MA Loader] 保存推荐权重范围到信息管理失败: {e}")
        if not quiet:
            result["recommended_weight_note"] = f"作者推荐权重范围 {rec_text}（{rec_src or '已保存'}）"
        return None
    data["recommendedWeightSkipped"] = True
    try:
        lm_sidecar.write(lora_path, recommended_weight_checked=True,
                         recommended_weight_ver=_RECOMMENDED_WEIGHT_VER)
        _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
    except Exception as e:
        print(f"⚠️ [MA Loader] 标记推荐权重已检查失败: {e}")
    if not quiet:
        result["recommended_weight_note"] = "未找到作者推荐权重，已跳过"
    return None


def _metadata_source_content(data, kind, lora_filename):
    """Return content/key, or a confirmed reason. Missing/malformed keys are errors."""
    if kind == "txt":
        words = data.get("trainedWords")
        if not isinstance(words, list) or any(not isinstance(word, str) for word in words):
            raise _MetadataSourceError("来源触发词字段缺失或格式异常")
        content = ", ".join(word.strip() for word in words if word.strip())
        return (content, "triggerWords", "present", "") if content else (None, None, "unavailable", "来源未提供触发词")
    images = data.get("images")
    if not isinstance(images, list) or any(not isinstance(image, dict) for image in images):
        raise _MetadataSourceError("来源预览字段缺失或格式异常")
    if not images:
        return None, None, "unavailable", "来源未提供预览图像"
    videos = []
    for image in images:
        url = image.get("url")
        if not isinstance(url, str) or not url.strip():
            continue
        if not _is_allowed_preview_url(url):
            continue
        is_video = str(image.get("type", "")).lower() == "video" or urllib.parse.urlparse(url).path.lower().endswith(
            (".mp4", ".avi", ".mov", ".mkv", ".webm"))
        if not is_video:
            return url, None, "present", ""
        videos.append(url)
    if videos:
        if CV2_AVAILABLE:
            return videos[0], None, "present", ""
        return None, None, "unsupported", "来源只有视频预览，当前环境无法提取预览帧"
    raise _MetadataSourceError("来源预览条目没有有效的下载地址")


def _metadata_path_signature(path):
    if not path:
        return None
    try:
        info = os.stat(path)
        return (os.path.normcase(os.path.realpath(path)), info.st_size, info.st_mtime_ns)
    except FileNotFoundError:
        return None


def _merge_metadata_facts(facts, outcomes):
    merged = {kind: dict(fact) for kind, fact in facts.items()}
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    for kind, outcome in outcomes.items():
        if outcome["state"] == "error" and merged.get(kind, {}).get("state") in (
                "present", "unavailable", "not_found", "unresolved", "unsupported"):
            merged[kind]["last_error"] = outcome.get("reason", "")
            continue
        if outcome["state"] in ("present", "unavailable", "not_found", "unresolved", "unsupported", "error"):
            merged[kind] = {**outcome, "checked_at": now if outcome["state"] != "error" else None}
    return merged

def _civitai_title(data):
    model = data.get("model") if isinstance(data, dict) and isinstance(data.get("model"), dict) else {}
    return str(model.get("name") or "").strip()


def _sync_lm_sidecar(lora_path, *, civitai=None, sha256=None,
                     trigger_words=None, preview=None, title=None):
    """把爬取/本地信息同步成 Lora-Manager 可读的 sidecar + 同目录预览图。"""
    try:
        path = lm_sidecar.write(
            lora_path, title=title, trigger_words=trigger_words,
            preview=preview, civitai=civitai, sha256=sha256,
        )
        _LM_META_CACHE.pop(path, None)
        return True
    except Exception as e:
        print(f"⚠️ [MA Loader] 同步 Lora-Manager 信息失败: {e}")
        return False


def _read_lora_txt(path):
    if not path:
        return None
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            return f.read()
    except (OSError, UnicodeError):
        return None


def _promote_local_to_lm(lora_path):
    """把 magicloradate 子目录里的触发词/预览复制到 LoRA 同目录，让 Lora Manager 能看到。"""
    try:
        lora_dir = os.path.dirname(lora_path)
        stem = os.path.splitext(os.path.basename(lora_path))[0]
        sub = os.path.join(lora_dir, "magicloradate")
        if not os.path.isdir(sub):
            return
        copied_txt = copied_img = None
        src_txt = os.path.join(sub, stem + ".txt")
        dst_txt = os.path.join(lora_dir, stem + ".txt")
        if os.path.isfile(src_txt) and os.path.getsize(src_txt) > 0 and not os.path.isfile(dst_txt):
            shutil.copy2(src_txt, dst_txt)
            copied_txt = dst_txt
        if not any(os.path.isfile(os.path.join(lora_dir, stem + ext)) for ext in _LORA_PREVIEW_SUFFIXES):
            for ext in _LORA_PREVIEW_SUFFIXES:
                src = os.path.join(sub, stem + ext)
                if os.path.isfile(src) and os.path.getsize(src) > 0:
                    dst = os.path.join(lora_dir, stem + ext)
                    shutil.copy2(src, dst)
                    copied_img = dst
                    break
        if copied_txt or copied_img:
            lm_sidecar.write(lora_path,
                             trigger_words=_read_lora_txt(copied_txt),
                             preview=copied_img)
            _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
            print(f"[MA Loader] 已把本地信息同步到 LoRA 同目录: {stem}")
    except Exception as e:
        print(f"⚠️ [MA Loader] 同步本地信息到 LoRA 目录失败: {e}")


def _sync_lm_from_local(lora_path, paths):
    txt = _read_lora_txt(paths.get("txt"))
    preview = paths.get("image") or _resolve_lora_preview(lora_path)
    if not (txt or preview):
        return
    _sync_lm_sidecar(lora_path, trigger_words=txt, preview=preview,
                     title=lm_sidecar.title(_lm_meta(lora_path)) or None)


def _fetch_lora_metadata(lora_name, options, save_path_mode, overwrite=True, update_existing=False, force_refresh=False):
    """Per-model serialization; database transactions never enclose network requests."""
    lora_path = folder_paths.get_full_path("loras", lora_name)
    if not lora_path:
        return {"status": "error", "message": f"LoRA file not found: {lora_name}", "data": {},
                "saved": [], "unchanged": [], "unavailable": [], "failed": [], "_http_status": 404,
                "field_states": {kind: field_state("local_error", reason="LoRA file not found") for kind in _METADATA_KINDS}}
    with model_lock(lora_path):
        return _fetch_lora_metadata_locked(lora_path, options, save_path_mode, overwrite, update_existing, force_refresh)


def _fetch_lora_metadata_locked(lora_path, options, save_path_mode, overwrite, update_existing, force_refresh):
    # 先把 magicloradate 里的旧信息搬到 LoRA 同目录（Lora Manager 只认同目录）
    _promote_local_to_lm(lora_path)
    result = {"status": "success", "message": "", "data": {},
              "saved": [], "unchanged": [], "unavailable": [], "failed": []}
    labels = {"txt": "触发词", "image": "预览图像"}
    selected = [kind for kind in labels if options.get(f"download_{kind}", True)]
    force_refresh = force_refresh or overwrite or update_existing
    # 12/08：强制刷新（更新已有信息 / 重新检查来源）时连推荐权重一起重解析，
    # 否则「已有结论」的条目在这两个模式下会被 need_rec_fetch 直接挡掉，永远刷不出新范围
    need_rec_fetch = (options.get("download_rec", True) is not False
                      and (_recommended_weight_needs_fetch(lora_path) or force_refresh))

    # 与 Lora-Manager 保持一致的数据源（Civitai by-hash + models），但下载链走自己：
    # 结果照样写 LM 可读的 sidecar、同目录预览，LM 界面刷新后完全一样。
    # 只有「更新已有信息」这种明确要 LM 覆盖的场景才转交给 LM。
    # 普通补全改由插件自己爬：LM 那边的接口一次只处理一条，批量里 6 个并发
    # 全堵在它身上，反而比自己爬慢（我们有自己的响应缓存 + 6 并发）。
    if update_existing:
        lm_ok, lm_error = _lm_fetch_metadata_via_manager(lora_path)
        if lm_ok:
            words = lm_sidecar.trigger_words(_lm_meta(lora_path))
            if words:
                result["data"]["triggerWords"] = words
                txt_path = os.path.join(os.path.dirname(lora_path),
                                        os.path.splitext(os.path.basename(lora_path))[0] + ".txt")
                if overwrite or update_existing or not os.path.isfile(txt_path):
                    try:
                        _atomic_write_lora_text(txt_path, words)
                    except OSError as e:
                        print(f"⚠️ [MA Loader] 写入触发词 .txt 失败: {e}")
            _META_INVENTORY_CACHE.clear()
            result["message"] = "已通过 Lora-Manager 下载信息，两边显示已同步"
            result["saved"] = list(selected)
            result["field_states"] = {kind: field_state(
                "present", reason="Lora-Manager 已有信息", provenance="lora_manager") for kind in labels}
            _apply_recommended_weight(result, lora_path, quiet=True)
            # 12/08：Lora-Manager 只搬触发词/预览，从不解析作者推荐权重（尤其是范围），
            # 而「LoRA 信息管理」默认就是走这条分支 → 批量面板永远拿不到范围。
            # 这里由本插件自己补一次（与其他入口 fetch_metadata / 一键补全 完全同一套逻辑）。
            data = result.get("data") or {}
            _rec_meta_lm = _lm_meta(lora_path)
            _rec_stale = _recommended_weight_differs_from_source(_rec_meta_lm)
            if need_rec_fetch and (_rec_stale or not data.get("recommendedWeightText")):
                try:
                    sha = _cached_sha256(lora_path) or calculate_sha256(lora_path)
                    cv = fetch_civitai_version_by_hash(sha, strict=True)
                    if cv is None:
                        row = _lm_db_row(lora_path) or {}
                        cv = _fetch_civitai_by_version(row.get("civitai_id"), include_model=True)
                    if isinstance(cv, dict) and cv:
                        _apply_recommended_weight(result, lora_path, cv, quiet=True, force=_rec_stale)
                except Exception as e:
                    print(f"⚠️ [MA Loader] 补充作者推荐权重失败: {e}")
            return result
        if lm_error:
            result["lm_delegate_note"] = lm_error

    store = _get_lora_state_store()
    facts, outcomes, local_reviews, sha256 = {}, {}, {}, None
    messages = []

    def warn_record(error):
        result["record_warning"] = f"检查记录未能读取或保存，后续可能需要重新检查: {error}"

    try:
        identity = file_identity(lora_path)
        initial_paths = _get_lm_visible_paths(lora_path)
        initial_signatures = {kind: _metadata_path_signature(path) for kind, path in initial_paths.items()}
        lora_dir = os.path.dirname(lora_path)
        lora_basename = os.path.splitext(os.path.basename(lora_path))[0]
        # 与 Lora-Manager 一致：信息一律保存在 LoRA 同目录；save_path_mode 仅为兼容旧前端保留。
        save_dir = lora_dir
        destination_signatures = {}
        for kind in labels:
            suffixes = _LORA_PREVIEW_SUFFIXES if kind == "image" else (f".{kind}",)
            for suffix in suffixes:
                destination = os.path.join(save_dir, lora_basename + suffix)
                try:
                    destination_signatures[destination] = _metadata_path_signature(destination)
                except OSError as e:
                    destination_signatures[destination] = e
    except OSError as e:
        result.update(status="error", message=f"本地文件读取失败: {e}", failed=selected,
                      field_states={kind: field_state("local_error", reason=str(e)) for kind in labels})
        return result
    try:
        cached = store.read_inventory([identity]).get(identity["path"], {})
        sha256, facts = cached.get("sha256"), cached.get("fields", {})
        local_reviews = cached.get("local_reviews", {})
    except Exception as e:
        warn_record(e)
    states = _metadata_field_states(initial_paths, facts, local_reviews)
    lm_kinds = _lm_provided_kinds(lora_path)
    # 快速通道：所选信息本地/LM 都已经有了，且没要求强制刷新 → 立刻返回。
    # 以前这种情况也要先算 sha256、再打 by-hash + models 两发 Civitai 请求，
    # 最后才发现「文件已存在、保留原样」，批量里全是这种白跑。
    if (not force_refresh and not need_rec_fetch and selected
            and all(states[k].get("state") in ("present", "user_skipped") for k in selected)):
        try:
            _apply_recommended_weight(result, lora_path, quiet=True)
        except Exception:
            pass
        result.update(status="skipped", message="本地已有触发词与预览图，无需重新爬取", field_states=states)
        return result
    pending = []
    for kind in selected:
        if not overwrite and (initial_paths[kind] or lm_kinds.get(kind) or states[kind]["state"] in ("invalid", "local_error")):
            result["unchanged"].append(kind)
        elif not force_refresh and states[kind]["state"] == "user_skipped":
            result["unchanged"].append(kind)
        elif not force_refresh and states[kind]["state"] in _METADATA_SKIP_STATES:
            result["unavailable"].append(kind)
        else:
            pending.append(kind)
    if not pending and not need_rec_fetch:
        message = "所选信息已保留或已有来源检查结果，无需重复处理" if selected else "未选择需要检查的信息"
        if selected and all(states[kind]["state"] == "user_skipped" for kind in selected):
            message = "已按人工整理标记跳过所选字段"
        if lm_kinds.get("txt"):
            words = lm_sidecar.trigger_words(_lm_meta(lora_path))
            if words:
                result["data"]["triggerWords"] = words
        _apply_recommended_weight(result, lora_path, quiet=True)
        _sync_lm_from_local(lora_path, initial_paths)
        try:
            _lm_ensure_preview(lora_path)
        except Exception as e:
            print(f"⚠️ [MA Loader] 同步预览到 LM 失败: {e}")
        _META_INVENTORY_CACHE.clear()
        result.update(status="skipped", message=message, field_states=states)
        return result

    def finish():
        nonlocal facts
        try:
            if not identity_matches(identity, file_identity(lora_path)):
                raise _LocalChangedError("检查期间 LoRA 文件已变化，未保存本次检查记录")
            if sha256:
                try:
                    store.record(identity, sha256, outcomes,
                                 model_id=civitai_data.get("modelId") if civitai_data else None,
                                 version_id=civitai_data.get("id") if civitai_data else None)
                    for kind, outcome in outcomes.items():
                        if outcome["state"] in ("present", "unavailable", "not_found", "unresolved", "unsupported"):
                            local_reviews.pop(kind, None)
                except Exception as e:
                    warn_record(e)
            facts = _merge_metadata_facts(facts, outcomes)
            result["field_states"] = _apply_lm_field_states(
                lora_path, _metadata_field_states(_get_lm_visible_paths(lora_path), facts, local_reviews))
        except (OSError, _LocalChangedError) as e:
            result["field_states"] = {kind: field_state("local_error", reason=str(e)) for kind in labels}
            result["record_warning"] = str(e)
        # 以 Lora-Manager sidecar 的触发词为准（本次若从来源更新过，sidecar 已同步），
        # 这样本插件与 LM 显示一致，节点不会保留旧值
        lm_words = lm_sidecar.trigger_words(_lm_meta(lora_path))
        if lm_words:
            result.setdefault("data", {})["triggerWords"] = lm_words
        # 已有结论与描述不一致（旧版只存单值、其实是范围）时强制按来源重解析一次
        _rec_meta = _lm_meta(lora_path)
        _rec_force = force_refresh or _recommended_weight_differs_from_source(_rec_meta)
        _apply_recommended_weight(result, lora_path, civitai_data, force=_rec_force)
        # 本地已有预览但 LM 库里没登记时，主动登记，保证 LM 也能显示
        try:
            _lm_ensure_preview(lora_path)
        except Exception as e:
            print(f"⚠️ [MA Loader] 同步预览到 LM 失败: {e}")
        # 处理完立刻让信息清单缓存失效，界面马上能看到同步结果
        _META_INVENTORY_CACHE.clear()
        return result

    civitai_data = None
    model_job = None
    try:
        if not sha256:
            # 先用 Lora-Manager / .sha256 里现成的哈希，省掉整文件读取
            sha256 = _cached_sha256(lora_path)
        if not sha256:
            sha256 = calculate_sha256(lora_path)
        if not identity_matches(identity, file_identity(lora_path)):
            raise _LocalChangedError("计算哈希期间 LoRA 文件已变化，请重新检查")
        try:
            facts = store.read_hash(sha256)
        except Exception as e:
            warn_record(e)
        # A renamed/copied identical file can reuse confirmed source facts after its first hash.
        if not force_refresh:
            remaining = []
            for kind in pending:
                if facts.get(kind, {}).get("state") in _METADATA_SKIP_STATES:
                    result["unavailable"].append(kind)
                else:
                    remaining.append(kind)
            pending = remaining
            if not pending and not need_rec_fetch:
                _sync_lm_from_local(lora_path, initial_paths)
                try:
                    _lm_ensure_preview(lora_path)
                except Exception as e:
                    print(f"⚠️ [MA Loader] 同步预览到 LM 失败: {e}")
                result.update(status="skipped", message="已复用相同模型的来源检查记录，无需重复获取")
                return finish()
        civitai_data = fetch_civitai_version_by_hash(sha256, strict=True)
        if civitai_data is None:
            # by-hash 找不到时，用 Lora-Manager 数据库里记录的版本 ID 兜底（与 LM 行为一致）
            row = _lm_db_row(lora_path) or {}
            civitai_data = _fetch_civitai_by_version(row.get("civitai_id"), include_model=True)
            model_job = None
        else:
            # 版本到手就先起线程抓模型介绍，和下面的写触发词 / 下预览图并行
            model_job = _start_model_prefetch(civitai_data)
        if civitai_data is not None and not isinstance(civitai_data, dict):
            raise _MetadataSourceError("来源模型版本响应格式异常")
        if civitai_data is not None and (((_normalize_civitai_version_id(civitai_data.get("id")) or 0) <= 0)
                or ((_normalize_civitai_version_id(civitai_data.get("modelId")) or 0) <= 0)):
            raise _MetadataSourceError("来源模型版本身份缺失，尚不能确认信息为空")
    except Exception as e:
        if isinstance(e, _LocalChangedError):
            result.update(status="error", message=str(e), failed=pending,
                          field_states={kind: field_state("local_error", reason=str(e)) for kind in labels})
            return result
        outcomes.update({kind: {"state": "error", "reason": str(e)} for kind in pending})
        result.update(status="error", message=str(e), failed=pending)
        if getattr(e, "stop_queue", False):
            result.update(stop_queue=True, retry_after=getattr(e, "retry_after", None))
        return finish()
    if civitai_data is None:
        reason = "当前来源未找到此 LoRA，可稍后重查或手动补充"
        outcomes.update({kind: {"state": "not_found", "reason": reason} for kind in pending})
        result.update(status="not_found", message=reason, unavailable=result["unavailable"] + pending)
        return finish()

    civitai_data["_source_sha256"] = sha256
    if civitai_data.get("_stop_queue"):
        result.update(stop_queue=True, retry_after=civitai_data.get("_retry_after"))
    def guard_destination(kind, destination):
        if not identity_matches(identity, file_identity(lora_path)):
            raise _LocalChangedError("检查期间 LoRA 文件已变化，已停止保存")
        current_paths = _get_lm_visible_paths(lora_path)
        if current_paths[kind] != initial_paths[kind] or _metadata_path_signature(current_paths[kind]) != initial_signatures[kind]:
            raise _LocalChangedError(f"检查期间{labels[kind]}被修改，已保留本地内容")
        if not overwrite and current_paths[kind]:
            raise _LocalChangedError(f"已保留现有{labels[kind]}")
        expected = initial_signatures[kind] if destination == initial_paths[kind] else destination_signatures.get(destination)
        if isinstance(expected, OSError):
            raise expected
        if _metadata_path_signature(destination) != expected:
            raise _LocalChangedError(f"检查期间{labels[kind]}目标文件被修改，已保留本地内容")

    saved_txt = None
    saved_image = None
    for kind in pending:
        try:
            content, data_key, source_state, reason = _metadata_source_content(civitai_data, kind, os.path.basename(lora_path))
            if source_state != "present":
                outcomes[kind] = {"state": source_state, "reason": reason}
                result["unavailable"].append(kind)
                messages.append(reason)
                continue
            if kind == "image":
                suffix = os.path.splitext(urllib.parse.urlparse(content).path)[1].lower()
                if suffix not in (".png", ".jpg", ".jpeg", ".webp"):
                    suffix = ".jpg"
                destination = os.path.join(save_dir, lora_basename + suffix)
                if update_existing and initial_paths[kind]:
                    destination = initial_paths[kind]
                elif overwrite:
                    destination = next((os.path.join(save_dir, lora_basename + suffix) for suffix in _LORA_PREVIEW_SUFFIXES
                                        if destination_signatures.get(os.path.join(save_dir, lora_basename + suffix)) is not None),
                                       destination)
                guard_destination(kind, destination)
                # 同一来源 URL 且本地图还在 → 不再重复下载（强制刷新时这是最耗时的一步）
                _prev_url = _cvc_get("p:" + destination)
                if (not overwrite and _prev_url == content and os.path.isfile(destination)
                        and os.path.getsize(destination) > 0):
                    saved_image = destination
                elif not download_file(content, destination, before_replace=lambda: guard_destination(kind, destination), strict=True):
                    raise _MetadataSourceError("预览下载失败或图像不可用")
                else:
                    _cvc_put("p:" + destination, content)
                    saved_image = destination
            else:
                destination = initial_paths[kind] if update_existing and initial_paths[kind] else os.path.join(save_dir, f"{lora_basename}.{kind}")
                guard_destination(kind, destination)
                _atomic_write_lora_text(destination, content, before_replace=lambda: guard_destination(kind, destination))
                result["data"][data_key] = content
                saved_txt = content
            outcomes[kind] = {"state": "present", "reason": "来源信息已成功保存"}
            result["saved"].append(kind)
            messages.append(f"{labels[kind]}已保存")
        except _LocalChangedError as e:
            result["unchanged"].append(kind)
            messages.append(str(e))
        except Exception as e:
            state = getattr(e, "state", "error")
            outcomes[kind] = {"state": state, "reason": str(e)}
            if state == "unsupported":
                result["unavailable"].append(kind)
            else:
                result["failed"].append(kind)
            messages.append(f"{labels[kind]}处理失败: {e}")
            if getattr(e, "stop_queue", False):
                result.update(stop_queue=True, retry_after=getattr(e, "retry_after", None))
    if model_job is not None:
        try:
            model_job["event"].wait(30)
        except Exception:
            pass
        _prefetched = model_job.get("data")
        if isinstance(_prefetched, dict):
            civitai_data["model"] = _prefetched.get("model") or {}
            for _key in ("_model_error", "_stop_queue", "_retry_after"):
                if _prefetched.get(_key) is not None:
                    civitai_data[_key] = _prefetched[_key]
        if civitai_data.get("_stop_queue"):
            result.update(stop_queue=True, retry_after=civitai_data.get("_retry_after"))
    _sync_lm_sidecar(
        lora_path, civitai=civitai_data, sha256=sha256,
        title=_civitai_title(civitai_data) or lm_sidecar.title(_lm_meta(lora_path)) or None,
        trigger_words=civitai_data.get("trainedWords") if isinstance(civitai_data.get("trainedWords"), list) else saved_txt,
        preview=saved_image or initial_paths.get("image"),
    )
    if result["failed"]:
        result["status"] = "partial" if result["saved"] else "error"
    elif not result["saved"]:
        result["status"] = "skipped"
        if outcomes and all(outcome["state"] == "unavailable" for outcome in outcomes.values()):
            messages.insert(0, "检查完成，来源未提供所选信息")
        else:
            messages.insert(0, "检查完成，已保留本地信息或确认暂无可补充内容")
    result["message"] = "\n".join(messages)
    return finish()

@PromptServer.instance.routes.post("/malora/lora/fetch_metadata")
async def fetch_metadata(request):
    """爬取LoRA元数据；哈希、网络与文件写入均不阻塞事件循环。"""
    try:
        data = await request.json()
        if not isinstance(data, dict) or not isinstance(data.get("lora_name"), str) or not data["lora_name"].strip():
            return web.json_response({"status": "error", "message": "Missing lora_name parameter"}, status=400)
        options = data.get("options", {})
        save_path_mode = data.get("save_path_mode", "same_dir")
        # 先把 Civitai 的 DNS+TLS 预热掉，用户点完全部爬取时少一段冷启动
        _civitai_bg_prewarm()
        overwrite = data.get("overwrite", True)
        update_existing = data.get("update_existing", False)
        force_refresh = data.get("force_refresh", False)
        if (not isinstance(options, dict) or save_path_mode not in ("same_dir", "subfolder")
                or not isinstance(overwrite, bool) or not isinstance(update_existing, bool) or not isinstance(force_refresh, bool)
                or any(not isinstance(options.get(f"download_{kind}", True), bool) for kind in _METADATA_KINDS)):
            return web.json_response({"status": "error", "message": "Invalid download options, save location or overwrite option"}, status=400)
        result = await _run_blocking(_fetch_lora_metadata, data["lora_name"], options, save_path_mode, overwrite, update_existing, force_refresh)
        http_status = result.pop("_http_status", 200)
        return web.json_response(result, status=http_status)
    except (ValueError, TypeError) as e:
        return web.json_response({"status": "error", "message": f"Invalid request parameters: {e}"}, status=400)
    except Exception as e:
        print(f"爬取元数据时出错: {e}")
        return web.json_response({"status": "error", "message": f"Internal server error: {e}"}, status=500)


def _review_lora_metadata_local(lora_names, types, reviewed=True):
    """Explicit user policy: resolve names and stat models, without opening any content."""
    if (not isinstance(lora_names, list) or not lora_names
            or any(not isinstance(name, str) or not name.strip() for name in lora_names)
            or not isinstance(types, list) or not types
            or any(not isinstance(kind, str) or kind not in _METADATA_KINDS for kind in types)
            or not isinstance(reviewed, bool)):
        raise ValueError("Provide a valid LoRA name list, info types and review options")
    types = list(dict.fromkeys(types))
    names = list(dict.fromkeys(lora_names))
    valid, errors = [], []
    for name in names:
        try:
            path = folder_paths.get_full_path("loras", name)
            if not path:
                raise FileNotFoundError("LoRA 文件未找到或目录不可访问")
            valid.append((name, file_identity(path)))
        except Exception as e:
            errors.append({"name": name, "error": str(e)})
    updated = []
    reviewed_at = None
    if valid:
        try:
            reviewed_at = _get_lora_state_store().review_local([identity for _, identity in valid], types, reviewed)
            updated = [name for name, _ in valid]
        except Exception as e:
            errors.extend({"name": name, "error": f"人工整理记录保存失败: {e}"} for name, _ in valid)
    status = "partial" if updated and errors else ("error" if errors else "success")
    action = "已离线标记整理完成" if reviewed else "已取消人工整理标记"
    message = f"{action}: {len(updated)} 个 LoRA"
    if errors:
        message += f"；{len(errors)} 个失败"
    return {"status": status, "updated": updated, "errors": errors, "message": message,
            "reviewed": reviewed, "types": types, "reviewed_at": reviewed_at}


@PromptServer.instance.routes.post("/malora/lora/local_metadata_review")
async def review_lora_metadata_local(request):
    """Manual offline adoption/restoration; no hashing, network or sidecar I/O."""
    try:
        data = await request.json()
        if not isinstance(data, dict):
            raise ValueError("Request body must be a JSON object")
        result = await _run_blocking(_review_lora_metadata_local, data.get("lora_names"), data.get("types"), data.get("reviewed"))
        return web.json_response(result)
    except (ValueError, TypeError) as e:
        return web.json_response({"status": "error", "updated": [], "errors": [], "message": str(e)}, status=400)
    except Exception as e:
        return web.json_response({"status": "error", "updated": [], "errors": [], "message": f"Manual review failed: {e}"}, status=500)

@PromptServer.instance.routes.post("/malora/lora/probe_save_targets")
async def probe_save_targets(request):
    """探测指定LoRA的保存位置可用性（优先检查magicloradate子目录）"""
    try:
        data = await request.json()
        lora_name = data.get("lora_name") or data.get("lora_filename")
        
        if not lora_name:
            return web.json_response({"status": "error", "message": "Missing lora_name parameter"}, status=400)
        
        lora_path = folder_paths.get_full_path("loras", lora_name)
        if not lora_path or not os.path.exists(lora_path):
            return web.json_response({"status": "error", "message": f"LoRA file not found: {lora_name}"}, status=404)
        
        lora_dir = os.path.dirname(lora_path)
        lora_basename = os.path.splitext(os.path.basename(lora_path))[0]
        
        magicloradate_dir = os.path.join(lora_dir, "magicloradate")
        magicloradate_dir_exists = os.path.isdir(magicloradate_dir)
        
        def check_file(path):
            return os.path.exists(path) and os.access(path, os.R_OK)
        
        same_txt = os.path.join(lora_dir, f"{lora_basename}.txt")
        
        magic_txt = os.path.join(magicloradate_dir, f"{lora_basename}.txt")
        
        same_files = {
            "txt": check_file(same_txt),
        }
        magic_files = {
            "txt": check_file(magic_txt),
        }
        
        result = {
            "status": "success",
            "magicloradate_dir_exists": magicloradate_dir_exists,
            "magicloradate_files": magic_files,
            "same_files": same_files,
            "magicloradate_has_readable": any(magic_files.values()),
            "same_has_readable": any(same_files.values()),
        }
        
        return web.json_response(result)
        
    except Exception as e:
        print(f"探测保存位置时出错: {e}")
        return web.json_response({"status": "error", "message": f"Internal server error: {e}"}, status=500)

@PromptServer.instance.routes.post("/malora/lora/upload_preview")
async def upload_lora_preview(request):
    """接收原始图片字节，保存为 LoRA 同目录预览图，并同步给 Lora-Manager。"""
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        lora_name = str(request.query.get("name") or "").strip()
        if not lora_name:
            return web.json_response({"status": "error", "message": "Missing name parameter"}, status=400)
        lora_path = folder_paths.get_full_path("loras", lora_name)
        if not lora_path or not os.path.isfile(lora_path):
            return web.json_response({"status": "error", "message": f"LoRA file not found: {lora_name}"}, status=404)
        raw = await request.read()
        if not raw:
            return web.json_response({"status": "error", "message": "Image content is empty"}, status=400)
        if len(raw) > 20 * 1024 * 1024:
            return web.json_response({"status": "error", "message": "Image must not exceed 20MB"}, status=413)
        try:
            with Image.open(io.BytesIO(raw)) as im:
                fmt = str(im.format or "").upper()
                im.verify()
        except Exception:
            return web.json_response({"status": "error", "message": "Unrecognized image file"}, status=400)
        ext = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp"}.get(fmt)
        if not ext:
            return web.json_response({"status": "error", "message": "Only PNG / JPG / WEBP are supported"}, status=400)

        lora_dir = os.path.dirname(lora_path)
        stem = os.path.splitext(os.path.basename(lora_path))[0]
        destination = os.path.join(lora_dir, stem + ext)
        fd, temp_path = tempfile.mkstemp(prefix=".mpl-preview-", suffix=ext, dir=lora_dir)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
            for old_ext in _LORA_PREVIEW_SUFFIXES:
                old_path = os.path.join(lora_dir, stem + old_ext)
                if os.path.isfile(old_path) and os.path.normcase(old_path) != os.path.normcase(destination):
                    try:
                        os.remove(old_path)
                    except OSError:
                        pass
            os.replace(temp_path, destination)
        finally:
            if os.path.exists(temp_path):
                os.remove(temp_path)

        try:
            lm_sidecar.write(lora_path, preview=destination)
            _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
        except Exception as e:
            print(f"⚠️ [MA Loader] 保存预览图信息失败: {e}")
        try:
            _lm_push_preview(lora_path, destination)
        except Exception as e:
            print(f"⚠️ [MA Loader] 同步预览图到 Lora-Manager 失败: {e}")
        _META_INVENTORY_CACHE.clear()
        return web.json_response({"status": "success", "message": "Preview image updated", "preview": destination})
    except Exception as e:
        return web.json_response({"status": "error", "message": f"Failed to upload preview image: {e}"}, status=500)


@PromptServer.instance.routes.post("/malora/lora/save_lora_file")
async def save_lora_file(request):
    """保存指定LoRA文件的内容（支持保存到magicloradate子目录或同层级）"""
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        lora_name = data.get("lora_name") or data.get("lora_filename")
        file_type = data.get("file_type", "txt")
        content = data.get("content", "")
        target = str(data.get("target", "same")).lower()
        target = "magicloradate" if target == "magicloradate" or target == "subfolder" else "same"
        
        if not lora_name:
            return web.json_response({"status": "error", "message": "Missing lora_name parameter"}, status=400)
        
        lora_path = folder_paths.get_full_path("loras", lora_name)
        if not lora_path or not os.path.exists(lora_path):
            return web.json_response({"status": "error", "message": f"LoRA file not found: {lora_name}"}, status=404)
        if os.path.splitext(lora_path)[1].lower() not in _LORA_FILE_SUFFIXES:
            return web.json_response({"status": "error", "message": "save_lora_file only accepts LoRA weight files"}, status=400)
        
        lora_dir = os.path.dirname(lora_path)
        lora_basename = os.path.splitext(os.path.basename(lora_path))[0]
        
        if file_type == "txt":
            file_ext = ".txt"
        else:
            file_ext = ".json"
        
        if target == "magicloradate":
            file_path = os.path.join(lora_dir, "magicloradate", f"{lora_basename}{file_ext}")
        else:
            file_path = os.path.join(lora_dir, f"{lora_basename}{file_ext}")
        
        # 自动创建目录（如果不存在）
        os.makedirs(os.path.dirname(file_path), exist_ok=True)
        
        with open(file_path, 'w', encoding='utf-8') as f:
            f.write(content)

        # 同步到 Lora-Manager sidecar，让那边也能读到手动编辑的触发词
        if file_type == "txt":
            try:
                lm_sidecar.write(lora_path, trigger_words=content,
                                 title=lm_sidecar.title(_lm_meta(lora_path)) or None)
                _LM_META_CACHE.pop(lm_sidecar.sidecar_path(lora_path), None)
            except Exception as e:
                print(f"⚠️ [MA Loader] 同步 Lora-Manager 触发词失败: {e}")

        return web.json_response({"status": "success", "message": f"{file_type} file saved successfully"})
        
    except Exception as e:
        print(f"保存LoRA文件时出错: {e}")
        return web.json_response({"status": "error", "message": f"Internal server error: {e}"}, status=500)

@PromptServer.instance.routes.post("/malora/lora/get_lora_file")
async def get_lora_file(request):
    """获取指定LoRA文件的内容（优先从magicloradate子目录读取）"""
    try:
        data = await request.json()
        lora_name = data.get("lora_name") or data.get("lora_filename")
        file_type = data.get("file_type", "txt")
        
        if not lora_name:
            return web.json_response({"status": "error", "message": "Missing lora_name parameter"}, status=400)
        
        lora_path = folder_paths.get_full_path("loras", lora_name)
        if not lora_path or not os.path.exists(lora_path):
            return web.json_response({"status": "error", "message": f"LoRA file not found: {lora_name}"}, status=404)
        
        lora_dir = os.path.dirname(lora_path)
        lora_basename = os.path.splitext(os.path.basename(lora_path))[0]
        
        if file_type == "txt":
            file_ext = ".txt"
        else:
            file_ext = ".json"

        # 额外来源：Lora-Manager 的 sidecar（civitai.trainedWords），优先读取
        if file_type == "txt":
            lm_words = lm_sidecar.trigger_words(_lm_meta(lora_path))
            if lm_words:
                return web.json_response({"status": "success", "content": lm_words, "source": "lora_manager"})

        # 优先从magicloradate子目录读取，若无则从同层级读取
        magicloradate_dir = os.path.join(lora_dir, "magicloradate")
        file_path_magic = os.path.join(magicloradate_dir, f"{lora_basename}{file_ext}")
        file_path_same = os.path.join(lora_dir, f"{lora_basename}{file_ext}")
        
        target_file = None
        if os.path.exists(file_path_magic):
            target_file = file_path_magic
        elif os.path.exists(file_path_same):
            target_file = file_path_same
        else:
            # 如果文件不存在，返回空内容
            return web.json_response({"status": "success", "content": ""})
        
        with open(target_file, 'r', encoding='utf-8') as f:
            content = f.read()
        
        return web.json_response({"status": "success", "content": content})
        
    except Exception as e:
        print(f"读取LoRA文件时出错: {e}")
        return web.json_response({"status": "error", "message": f"Internal server error: {e}"}, status=500)

@PromptServer.instance.routes.post("/malora/lora/delete_lora_complete")
async def delete_lora_complete(request):
    """一键删除LoRA文件及其所有相关文件（走系统回收站，误删可恢复）"""
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        data = await request.json()
        lora_name = data.get("lora_name")
        
        if not lora_name:
            return web.json_response({"status": "error", "message": "Missing lora_name parameter"}, status=400)
        
        lora_path = folder_paths.get_full_path("loras", lora_name)
        if not lora_path or not os.path.exists(lora_path):
            return web.json_response({"status": "error", "message": f"LoRA file not found: {lora_name}"}, status=404)
        
        lora_dir = os.path.dirname(lora_path)
        lora_basename = os.path.splitext(os.path.basename(lora_path))[0]
        
        deleted_files = []
        
        # 删除主LoRA文件
        try:
            _trash(lora_path)
            deleted_files.append(os.path.basename(lora_path))
        except Exception as e:
            return web.json_response({"status": "error", "message": f"Failed to delete the main LoRA file: {e}"}, status=500)
        
        # 删除同目录下的相关文件
        for ext in ['.txt', '.json', '.log', '.png', '.jpg', '.jpeg', '.webp']:
            file_path = os.path.join(lora_dir, f"{lora_basename}{ext}")
            if os.path.exists(file_path):
                try:
                    _trash(file_path)
                    deleted_files.append(os.path.basename(file_path))
                except Exception as e:
                    print(f"删除文件时出错 {file_path}: {e}")
        
        # 删除magicloradate子文件夹中的文件
        magicloradate_dir = os.path.join(lora_dir, "magicloradate")
        if os.path.exists(magicloradate_dir):
            import glob
            pattern = os.path.join(magicloradate_dir, f"{lora_basename}.*")
            for file_path in glob.glob(pattern):
                try:
                    _trash(file_path)
                    deleted_files.append(os.path.basename(file_path))
                except Exception as e:
                    print(f"删除文件时出错 {file_path}: {e}")
            
            # 如果magicloradate目录为空，删除它
            if os.path.exists(magicloradate_dir) and not os.listdir(magicloradate_dir):
                try:
                    os.rmdir(magicloradate_dir)
                except Exception as e:
                    print(f"删除空目录时出错: {e}")
        
        return web.json_response({
            "status": "success",
            "message": f"成功删除 {len(deleted_files)} 个文件",
            "deleted_files": deleted_files
        })
        
    except Exception as e:
        print(f"删除LoRA文件时出错: {e}")
        return web.json_response({"status": "error", "message": f"Internal server error: {e}"}, status=500)


_EXIF_TEXT_TAGS = (0x010E, 0x9286, 0x9C9B, 0x9C9C, 0x9C9D, 0x9C9E)


def _exif_user_comment_text(raw):
    """EXIF UserComment 解码：优先给 piexif，退化成按前缀判断。"""
    if raw is None:
        return ""
    if isinstance(raw, str):
        return raw.strip()
    if not isinstance(raw, bytes):
        return ""
    try:
        import piexif.helper  # type: ignore
        got = piexif.helper.UserComment.load(raw)
        if isinstance(got, str) and got.strip():
            return got.strip()
    except Exception:
        pass
    body = raw
    if body[:8] == b"UNICODE\x00":
        body = body[8:]
        for enc in ("utf-16-be", "utf-16-le", "utf-8"):
            try:
                text = body.decode(enc, "ignore")
                if text.strip():
                    return text.strip()
            except Exception:
                continue
        return ""
    if body[:8] == b"ASCII\x00\x00\x00":
        body = body[8:]
    try:
        return body.decode("utf-8", "ignore").strip()
    except Exception:
        return ""


def _png_ztxt_texts(raw: bytes) -> dict:
    """兜底：直接扫 PNG chunk 拿 zTXt（Pillow 的 im.info 不暴露 zTXt 压缩块）。

    实测 Pillow 12.1.0 对 zTXt 的 prompt 块完全不解到 info（info 只有 gamma/chromaticity），
    而第三方平台出的图常把生成参数写成 zTXt（ComfyUI 自己写的是 tEXt/iTXt）。
    这里按 PNG 规范手工走 chunk：zTXt = key\\x00 compression_method(1) + zlib压缩文本。
    """
    out = {}
    try:
        if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
            return out
        off = 8
        while off + 12 <= len(raw):
            ln = struct.unpack(">I", raw[off:off + 4])[0]
            typ = raw[off + 4:off + 8]
            if ln > len(raw) - off - 12:
                break
            body = raw[off + 8:off + 8 + ln]
            if typ == b"zTXt":
                nul = body.find(b"\x00")
                if nul > 0:
                    key = body[:nul].decode("latin-1", "ignore")
                    comp = body[nul + 1:nul + 2]
                    if comp == b"\x00":   # 0 = deflate
                        try:
                            val = zlib.decompress(body[nul + 2:]).decode("utf-8", "ignore")
                            if val.strip():
                                out.setdefault(key, val)
                        except Exception:
                            pass
            elif typ == b"tEXt":
                nul = body.find(b"\x00")
                if nul > 0:
                    key = body[:nul].decode("latin-1", "ignore")
                    val = body[nul + 1:].decode("utf-8", "ignore")
                    if val.strip():
                        out.setdefault(key, val)
            elif typ == b"IEND":
                break
            off += 12 + ln
    except Exception:
        pass
    return out


def _image_metadata_texts(raw: bytes) -> dict:
    """从图片二进制里捞生成参数：PNG 的 tEXt/iTXt/zTXt（手工兜底），JPEG/WEBP 的 EXIF 文本标签。"""
    texts = {}
    # Pillow 不暴露 zTXt：先手工扫一遍 PNG 文本块（含 tEXt），info 里的作为补充
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        for k, v in _png_ztxt_texts(raw).items():
            texts.setdefault(k, v)
    try:
        with Image.open(io.BytesIO(raw)) as im:
            info = getattr(im, "info", None) or {}
            for key in ("prompt", "workflow", "parameters", "Comment", "comment"):
                val = info.get(key)
                if isinstance(val, str) and val.strip():
                    texts.setdefault(key, val)
            exif_bytes = info.get("exif") or info.get("EXIF")
            tags = {}
            if isinstance(exif_bytes, bytes) and exif_bytes:
                try:
                    exif_obj = Image.Exif()
                    exif_obj.load(exif_bytes)
                    tags = dict(exif_obj)
                    # UserComment / ImageDescription 常在 Exif 子 IFD（0x8769）里，
                    # 只读第 0 层拿不到（WebP/JPEG 实测）
                    try:
                        sub = exif_obj.get_ifd(0x8769) or {}
                        tags.update(sub)
                    except Exception:
                        pass
                except Exception:
                    tags = {}
            else:
                try:
                    tags = dict(im.getexif())
                    try:
                        tags.update(im.getexif().get_ifd(0x8769) or {})
                    except Exception:
                        pass
                except Exception:
                    tags = {}
            # Civitai 图片保存（lyw-Civitai-Saver）在 JPEG/WebP 里把 prompt / workflow
            # 写进 0th IFD 的字符串标签（Make、Model…，形如 "prompt:{...}"），
            # 不是标准文本标签，这里单独捞出来。
            for _val in tags.values():
                _s = (_val.decode("utf-8", "ignore") if isinstance(_val, (bytes, bytearray))
                      else str(_val)).strip()
                for _prefix in ("prompt:", "workflow:"):
                    if _s.startswith(_prefix) and _s[len(_prefix):].strip().startswith("{"):
                        texts.setdefault(_prefix[:-1], _s[len(_prefix):].strip())
            for tag in _EXIF_TEXT_TAGS:
                val = tags.get(tag)
                if val is None:
                    continue
                text = _exif_user_comment_text(val) if tag == 0x9286 else (
                    val.decode("utf-8", "ignore").strip() if isinstance(val, bytes) else str(val).strip()
                )
                if not text:
                    continue
                if ("<lora:" in text.lower() or text.lower().startswith("{")
                        or "steps" in text.lower() or "hashes" in text.lower()):
                    texts.setdefault("prompt" if text.lstrip().startswith("{") else "parameters", text)
    except Exception as e:
        print(f"⚠️ [MA Loader] 读取图片元数据失败: {e}")
    return texts


@PromptServer.instance.routes.post("/malora/lora/string/media_meta")
async def lora_string_media_meta(request):
    """读一张图里的生成参数（PNG 文本块 / JPEG-WebP EXIF），交给前端抽 LoRA 串。

    只读不写；前端拿到 prompt / workflow / parameters 原文后自己按节点与
    <lora:…> 标签提取，这里不猜格式。
    """
    try:
        raw = await request.read()
        if not raw:
            return web.json_response({"success": False, "error": "File content is empty"}, status=400)
        if len(raw) > 40 * 1024 * 1024:
            return web.json_response({"success": False, "error": "File exceeds 40MB"}, status=413)
        try:
            with Image.open(io.BytesIO(raw)) as im:
                fmt = str(im.format or "").upper()
                im.verify()
        except Exception:
            return web.json_response({"success": False, "error": "Unrecognized image"}, status=400)
        texts = _image_metadata_texts(raw)
        if not texts:
            return web.json_response({
                "success": False,
                "format": fmt,
                "error": "这张图里没有生成参数（可能被清理过元数据，或不是 ComfyUI 出的图）",
            }, status=200)
        return web.json_response({
            "success": True,
            "format": fmt,
            "prompt": texts.get("prompt", ""),
            "workflow": texts.get("workflow", ""),
            "parameters": texts.get("parameters", ""),
        })
    except Exception as e:
        return web.json_response({"success": False, "error": f"Read failed: {e}"}, status=500)


# --- 本机补丁：用系统默认浏览器打开模型下载链接 ---
@PromptServer.instance.routes.post("/malora/system/open_url")
async def malora_system_open_url(request):
    """前端点链接时调用：用用户系统默认浏览器打开（而非 ComfyUI 所在浏览器新标签）。

    安全：只放行 http/https 且白名单域名，避免被当成任意 URL 打开器。
    """
    _deny = _write_guard(request)
    if _deny is not None:
        return _deny
    try:
        body = await request.json()
        url = str((body or {}).get("url", "")).strip()
        parsed = urlparse(url)
        allowed = {
            "civitai.com", "www.civitai.com", "civitai.red", "www.civitai.red",
            "www.modelscope.cn", "modelscope.cn", "www.modelscope.ai", "modelscope.ai",
            "huggingface.co", "www.huggingface.co", "civarchive.com", "www.civarchive.com",
            "civitaiarchive.com", "www.civitaiarchive.com",
        }
        if parsed.scheme not in ("http", "https") or parsed.hostname not in allowed:
            return web.json_response({"success": False, "error": "URL is not allowed"}, status=400)
        # webbrowser.open 是阻塞的轻操作，放到线程里避免卡住事件循环
        import asyncio
        loop = asyncio.get_running_loop()
        ok = await loop.run_in_executor(None, lambda: webbrowser.open(url, new=2))
        return web.json_response({"success": bool(ok)})
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)


# --- 本机补丁：抱脸网按「下载文件名」精确找 LoRA ---
# C站/RED 都搜不到 100% 同名文件时，再去抱脸找文件全名完全一致（归一化后）的仓库。
_HF_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "Accept": "application/json",
}
_HF_EXACT_CACHE: dict = {}
_HF_CACHE_TTL = 600


def _lora_name_key(value) -> str:
    """文件名归一化：只留字母数字，用来判断「下载文件名完全一致」。"""
    s = str(value or "").replace("\\", "/").split("/")[-1]
    s = re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", s, flags=re.I)
    s = re.sub(r"[^0-9a-zA-Z]+", " ", s.lower())
    return re.sub(r"\s+", " ", s).strip()


def _hf_json(url: str, timeout: float = 8.0):
    req = urllib.request.Request(url, headers=_HF_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "ignore"))


def _hf_repo_loras(repo_id: str) -> list:
    data = _hf_json("https://huggingface.co/api/models/%s?blobs=true"
                    % urllib.parse.quote(str(repo_id), safe="/"), 8.0)
    out = []
    for sib in (data.get("siblings") or []):
        fn = str(sib.get("rfilename") or "")
        if fn.lower().endswith((".safetensors", ".ckpt", ".pt", ".pth")):
            out.append(fn)
    return out


def _search_hf_exact(name: str) -> list:
    base = _lora_name_key(name)
    if not base:
        return []
    hit = _HF_EXACT_CACHE.get(base)
    if hit and time.time() - hit[0] < _HF_CACHE_TTL:
        return hit[1]
    # 抱脸的搜索是按「仓库名」匹配的，拿整串文件名搜基本搜不到；
    # 取最有辨识度的 token（kroma / houtei99…）先搜一轮，再拿整串兜底。
    stop = {"lora", "loras", "lyco", "krea", "krea2", "k2", "style", "sytle", "model",
            "safetensors", "base", "rank", "turbo", "detail", "slider", "anima", "v1", "v2", "v3"}
    tokens = [t for t in base.split() if len(t) >= 3 and not t.isdigit() and t not in stop]
    tokens.sort(key=len, reverse=True)
    queries = ([tokens[0]] if tokens else []) + [base]
    repos = []
    for q in queries:
        try:
            found = _hf_json("https://huggingface.co/api/models?search=%s&limit=20"
                             % urllib.parse.quote(q), 10.0)
        except Exception as e:
            print(f"⚠️ [MA Loader] 抱脸搜索失败({q}): {e}")
            continue
        for it in (found or []):
            rid = it.get("modelId") or it.get("id")
            if rid and rid not in repos:
                repos.append(rid)
        if len(repos) >= 12:
            break
    repos = repos[:12]
    results = []
    if repos:
        from concurrent.futures import ThreadPoolExecutor, as_completed
        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = {pool.submit(_hf_repo_loras, rid): rid for rid in repos}
            try:
                for fut in as_completed(futures, timeout=25):
                    rid = futures[fut]
                    try:
                        files = fut.result()
                    except Exception:
                        continue
                    for fn in files:
                        if _lora_name_key(fn) == base:
                            results.append({
                                "site": "抱脸",
                                "repo": rid,
                                "fileName": fn,
                                "url": "https://huggingface.co/%s/resolve/main/%s"
                                       % (rid, urllib.parse.quote(fn, safe="/")),
                            })
            except Exception:
                pass
    results = results[:4]
    _HF_EXACT_CACHE[base] = (time.time(), results)
    return results


@PromptServer.instance.routes.post("/malora/lora/web_search")
async def malora_lora_web_search(request):
    """按缺失 LoRA 的名字去抱脸找「文件名完全一致」的候选（只读，不改本地文件）。"""
    try:
        body = await request.json()
        name = str((body or {}).get("name", "")).strip()
        if not name:
            return web.json_response({"success": False, "error": "Missing name"}, status=400)
        loop = asyncio.get_running_loop()
        items = await loop.run_in_executor(None, _search_hf_exact, name)
        return web.json_response({"success": True, "items": items})
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)


# --- 本机补丁：用 CivArchive（civitaiarchive.com）按「下载文件名」找同名文件 ---
# CivArchive 把 C站/抱脸/魔塔/tensorart 等站点的同名文件按 SHA256 归到一起，
# 所以用它一次就能拿到「同名的所有镜像下载地址」，比逐站搜索准得多。
_CA_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "Accept": "text/html,application/json;q=0.9,*/*;q=0.8",
}
_CA_CACHE: dict = {}
_CA_CACHE_TTL = 3600
_CA_PROXY_CACHE: dict = {"v": None, "at": 0.0}


def _ca_proxy() -> str:
    """系统代理（Clash/Surge 等）。Python 默认不读 Windows 注册表代理，
    直连 civitaiarchive 会直接超时（实测 TimeoutError），所以必须显式带上。"""
    now = time.time()
    if now - float(_CA_PROXY_CACHE.get("at") or 0) < 300:
        return str(_CA_PROXY_CACHE.get("v") or "")
    v = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or ""
    if not v:
        try:
            import winreg
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                 r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            enable, _ = winreg.QueryValueEx(key, "ProxyEnable")
            server, _ = winreg.QueryValueEx(key, "ProxyServer")
            if enable and server:
                v = server if "://" in server else "http://" + server
                # 注册表里有 http=127.0.0.1:7890;https=... 这种写法，取 https 段
                if "=" in v:
                    parts = dict(x.split("=", 1) for x in v.split(";") if "=" in x)
                    v = parts.get("https") or parts.get("http") or ""
                    if v and "://" not in v:
                        v = "http://" + v
        except Exception:
            v = ""
    _CA_PROXY_CACHE.update({"v": v, "at": now})
    return v


def _ca_open(req, timeout: float):
    proxy = _ca_proxy()
    if proxy:
        op = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    else:
        op = urllib.request.build_opener()
    return op.open(req, timeout=timeout)


def _ca_read(req, timeout: float, retries: int = 2):
    """civitaiarchive 在 Cloudflare 后面，偶发 SSL EOF / 空响应，重试几次再放弃。"""
    last = None
    for i in range(max(1, retries)):
        try:
            with _ca_open(req, timeout + i * 3) as resp:
                raw = resp.read()
                if str(resp.headers.get("Content-Encoding") or "").lower() == "gzip":
                    import gzip
                    raw = gzip.decompress(raw)
                return raw, resp.headers
        except Exception as e:
            last = e
            time.sleep(0.6 + i * 1.2)
    raise last


# --- 速度优化（12/02）：档案站请求统一走一个 requests.Session（连接复用 + 线程安全的连接池） ---
# 原来每个请求都 build_opener 新建 TLS 连接，走 7890 代理时每次握手要 0.3~1s，
# 一个候选要发 2~4 个请求，光握手就占掉一半时间。
_CA_SESSION = None
_CA_SESSION_LOCK = None


_CA_SESSION = None
_CA_SESSION_LOCK = None


def _ca_session():
    """requests.Session（连接复用）——复用能把第二次起的手握开销省掉，
    实测同一查询从 1.9s 降到 0.5~1.2s。"""
    global _CA_SESSION, _CA_SESSION_LOCK
    if _CA_SESSION is not None:
        return _CA_SESSION
    try:
        import requests
        from requests.adapters import HTTPAdapter
        import threading
        if _CA_SESSION_LOCK is None:
            _CA_SESSION_LOCK = threading.Lock()
        with _CA_SESSION_LOCK:
            if _CA_SESSION is not None:
                return _CA_SESSION
            s = requests.Session()
            proxy = _ca_proxy()
            if proxy:
                s.proxies.update({"http": proxy, "https": proxy})
            s.headers.update(_CA_HEADERS)
            adapter = HTTPAdapter(pool_connections=24, pool_maxsize=24, max_retries=0)
            s.mount("https://", adapter)
            s.mount("http://", adapter)
            _CA_SESSION = s
            return s
    except Exception:
        return None


def _ca_reset_session():
    """Cloudflare 会悄悄关掉空闲的长连接，复用那条死 socket 会 SSLEOFError；
    出错就把池子丢掉重建，别在坏连接上反复重试。"""
    global _CA_SESSION
    try:
        import threading
        if _CA_SESSION_LOCK is None:
            _CA_SESSION_LOCK = threading.Lock()
        with _CA_SESSION_LOCK:
            if _CA_SESSION is not None:
                try:
                    _CA_SESSION.close()
                except Exception:
                    pass
            _CA_SESSION = None
    except Exception:
        _CA_SESSION = None


# 档案站有「每小时 API 配额」，打满后所有接口返回 429（正文：hit our hourly API limit）。
# 一旦撞上就必须立刻停手：否则一个 15 条的批量还会继续把每条都试一遍，
# 既拖到 30s 又显示成「未找到」（把配额问题误报成站点没收录）。
_CA_QUOTA = {"until": 0.0, "hint": ""}


def _ca_quota_blocked() -> bool:
    return time.time() < float(_CA_QUOTA.get("until") or 0)


def _ca_quota_note(seconds: float, hint: str = ""):
    sec = float(seconds or 0)
    if sec > 0:
        _CA_QUOTA["until"] = max(_CA_QUOTA["until"], time.time() + sec)
    _CA_QUOTA["hint"] = hint or _CA_QUOTA.get("hint") or "档案站 API 配额已满"
    print(f"⏳ [MA Loader] CivArchive 配额打满，暂停请求 {int(sec)}s（{_CA_QUOTA['hint']}）")


def _ca_quota_wait_seconds(resp) -> float:
    """429 时尽量读 Retry-After / 正文里的 'about N minutes'，拿不到就按 20 分钟退避。"""
    try:
        ra = resp.headers.get("Retry-After")
        if ra and str(ra).strip().isdigit():
            return float(ra)
    except Exception:
        pass
    try:
        text = resp.text or ""
        m = re.search(r"(?:in about|try again in)\s+(\d+)\s*(minute|second)", text, re.I)
        if m:
            n = float(m.group(1))
            return n * 60 if m.group(2).lower().startswith("min") else n
    except Exception:
        pass
    return 1200.0


def _ca_http_get(url: str, timeout: float = 6.0, retries: int = 2, want: str = "json"):
    """带连接复用的 GET；连接级错误（SSL EOF / 读超时）→ 重建连接池重试。
    全失败返回 None（调用方自己兜底）。配额打满期间直接快速失败（1ms 返回）。"""
    if _ca_quota_blocked():
        return None
    last = None
    s = _ca_session()
    if s is None:
        for i in range(max(1, retries)):
            try:
                req = urllib.request.Request(url, headers=dict(_CA_HEADERS, **{"Accept": "application/json"}))
                raw, _ = _ca_read(req, timeout + i * 2, retries=1)
                text = raw.decode("utf-8", "ignore")
                return json.loads(text) if want == "json" else text
            except Exception as e:
                last = e
                time.sleep(0.3)
    else:
        for i in range(max(1, retries)):
            try:
                r = s.get(url, timeout=timeout + i * 2)
                if r.status_code == 429:
                    _ca_quota_note(_ca_quota_wait_seconds(r), "档案站 API 每小时配额已用完")
                    return None
                if r.status_code >= 400:
                    last = Exception("HTTP %s" % r.status_code)
                    time.sleep(0.3)
                    continue
                return r.json() if want == "json" else r.text
            except Exception as e:
                last = e
                _ca_reset_session()
                s = _ca_session()
                if s is None:
                    break
                time.sleep(0.2)
    if last:
        print(f"⚠️ [MA Loader] CivArchive 请求失败({url[:90]}): {last}")
    return None


# --- Next.js 前端数据路由（不走 /api，不消耗「每小时 API 配额」）-------------
# 档案站的 /api/* 有每小时配额，打满就 429；而浏览器页面自己取数用的是
# /_next/data/<buildId>/<route>.json —— 实测 API 429 时它照样 200，体积 6KB、
# 耗时 0.8~1.1s（和 API 基本同速），所以直接把它当主路径，/api 只做兜底。
_CA_BUILD_ID = {"id": "", "t": 0.0}
# buildId 也落盘：重启 ComfyUI 后第一次查档案站不用再抓一遍首页
# （走代理时那次首页要 3s+，正好卡在用户点开面板的那一刻）
_CA_BUILD_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                              ".ca_build_cache.json")
_CA_BUILD_LOADED = {"done": False}


def _ca_build_disk_load():
    if _CA_BUILD_LOADED["done"]:
        return
    _CA_BUILD_LOADED["done"] = True
    try:
        with open(_CA_BUILD_PATH, "r", encoding="utf-8") as f:
            d = json.load(f) or {}
        bid, ts = str(d.get("id") or ""), float(d.get("t") or 0)
        if bid and time.time() - ts < 86400:
            _CA_BUILD_ID["id"] = bid
            _CA_BUILD_ID["t"] = ts
    except Exception:
        pass


def _ca_build_disk_save():
    try:
        tmp = _CA_BUILD_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"id": _CA_BUILD_ID["id"], "t": _CA_BUILD_ID["t"]}, f)
        os.replace(tmp, _CA_BUILD_PATH)
    except Exception:
        pass


def _ca_warm(n: int = 12):
    """预热 n 条到 civitaiarchive 的 TLS 隧道（走首页，不消耗 API 配额）。
    不预热时面板一次 15 条要现开 15 条隧道，实测被 7890 代理拖到每条 5~6s；
    预热后每条查询只剩两跳的纯往返。"""
    import threading
    s = _ca_session()
    if s is None:
        return
    threads = []
    for _ in range(max(1, min(16, n))):
        def go():
            try:
                s.get("https://civitaiarchive.com/", timeout=6)
            except Exception:
                pass
        t = threading.Thread(target=go, daemon=True)
        t.start()
        threads.append(t)
    for t in threads:
        t.join(6)


def _ca_build_id(force: bool = False) -> str:
    _ca_build_disk_load()
    now = time.time()
    if not force and _CA_BUILD_ID["id"] and now - _CA_BUILD_ID["t"] < 86400:
        return _CA_BUILD_ID["id"]
    s = _ca_session()
    if s is None:
        return _CA_BUILD_ID["id"]
    try:
        r = s.get("https://civitaiarchive.com/", timeout=8)
        m = re.search(r'"buildId":"([^"]+)"', r.text or "")
        if m:
            _CA_BUILD_ID["id"] = m.group(1)
            _CA_BUILD_ID["t"] = now
            _ca_build_disk_save()
            return m.group(1)
    except Exception:
        pass
    return _CA_BUILD_ID["id"]


def _ca_front_json(route: str, query: str = ""):
    """pageProps；失败返回 None。buildId 过期（站点发版）自动刷新重试一次。"""
    for attempt in range(2):
        bid = _ca_build_id(force=(attempt > 0))
        if not bid:
            return None
        s = _ca_session()
        if s is None:
            return None
        url = f"https://civitaiarchive.com/_next/data/{bid}/{route}.json"
        if query:
            url += "?" + query
        try:
            r = s.get(url, timeout=6)
            if r.status_code == 200:
                return (r.json() or {}).get("pageProps") or {}
            if r.status_code != 404:  # 429/5xx：交给调用方兜底
                return None
        except Exception:
            return None
    return None


# 后台预热：页面加载（/malora/lora/list）时顺手把 buildId 和几条 TLS 隧道备好。
# 首次访问档案站走代理要现开隧道 + 抓首页（实测首页 3s+），这几秒以前正好卡在
# 用户点开「缺失下载」面板的那一刻；提前在页面加载时跑掉，面板就只剩两次纯往返。
_CA_PREWARM = {"at": 0.0, "running": False}


def _ca_bg_prewarm(tunnels: int = 8):
    """非阻塞预热，60s 内只跑一次。"""
    import threading
    now = time.time()
    if _CA_PREWARM["running"] or now - float(_CA_PREWARM["at"] or 0) < 60:
        return
    _CA_PREWARM["at"] = now
    _CA_PREWARM["running"] = True

    def go():
        try:
            _ca_build_id()
            if _ca_session() is not None:
                _ca_warm(tunnels)
        except Exception:
            pass
        finally:
            _CA_PREWARM["running"] = False

    threading.Thread(target=go, daemon=True).start()
    _civitai_bg_prewarm()


def _ca_search_hop(qtext: str, page: int):
    """一次搜索往返：前端数据路由优先（无配额），/api 兜底。失败返回 None。"""
    q = urllib.parse.quote(qtext, safe="")
    pp = _ca_front_json("search", f"q={q}&kind=file&rating=all&page={page}")
    if isinstance(pp, dict):
        return (pp.get("data") or {}).get("results") or []
    if _ca_quota_blocked():
        return None
    return _ca_json_hedged(
        "https://civitaiarchive.com/api/search?q=%s&kind=file&rating=all&page=%d" % (q, page), 4.0, 9.0)


def _ca_sha_info(h: str, timeout: float = 6.0):
    """sha256 → 模型身份（6KB JSON，比解析几百 KB 的 SSR 页快得多）。
    返回 (model, version)；站点没有或失败时返回 ({}, {})。"""
    pp = _ca_front_json("sha256/" + h)
    if isinstance(pp, dict) and pp.get("models"):
        m = pp["models"][0] or {}
        return m, (m.get("version") or {})
    data = _ca_http_get("https://civitaiarchive.com/api/sha256/" + h, timeout)
    if isinstance(data, dict) and data.get("model"):
        m = data.get("model") or {}
        return m, (m.get("version") or {})
    return {}, {}


# --- 尾延迟对冲：档案站的响应时间在 0.5s~4s 之间抖（Cloudflare 缓存命中就快） ---
# 第一次请求超过 delay 还没回来，就补发一次并行的「影子请求」，谁先成功用谁；
# 正常 0.5s 就回来的请求不会翻倍，避免无谓地把并发打满。
def _ca_json_hedged(url: str, timeout: float = 4.0, delay: float = 1.2):
    """只在第一次请求超过 delay（说明碰到了 Cloudflare 缓存 MISS 的慢路径）才补发影子请求。
    请求「失败」也要立刻 done：否则一次 4s 超时后还要白等 delay(9s) 才返回，
    面板上就成了「明明是网络失败也要 14s」——这是之前整屏 8s+ 的另一半原因。"""
    import threading
    if _ca_quota_blocked():
        return None
    box = {}
    done = threading.Event()

    def worker():
        r = _ca_http_get(url, timeout, retries=1)
        if r is not None and not done.is_set():
            box["v"] = r
        done.set()

    threading.Thread(target=worker, daemon=True).start()
    if not done.wait(delay):
        threading.Thread(target=worker, daemon=True).start()
        done.wait(timeout + 1.5)
    return box.get("v")


# 结果落盘：同一个文件名第二次扫（甚至重启 ComfyUI 后）直接命中，不再走网络
_CA_DISK_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".ca_cand_cache.json")
_CA_DISK = None
_CA_DISK_LOCK = None


def _ca_disk_load() -> dict:
    global _CA_DISK
    if _CA_DISK is not None:
        return _CA_DISK
    try:
        with open(_CA_DISK_PATH, "r", encoding="utf-8") as f:
            _CA_DISK = json.load(f) or {}
    except Exception:
        _CA_DISK = {}
    return _CA_DISK


def _ca_disk_save():
    # 批量查时 15 个线程会同时命中这里；没锁时既会把整份 JSON 反复序列化（几千条时上百 ms），
    # 也可能两个线程同时写 tmp 互相踩。加锁串行，后到的直接复用前一次写盘结果。
    global _CA_DISK_LOCK
    try:
        import threading
        if _CA_DISK_LOCK is None:
            _CA_DISK_LOCK = threading.Lock()
        with _CA_DISK_LOCK:
            data = _ca_disk_load()
            tmp = _CA_DISK_PATH + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            os.replace(tmp, _CA_DISK_PATH)
    except Exception:
        pass


# 底座家族（和前端 MPL_FAMILY_RULES 对齐）：档案站搜索结果行里就带 base_model，
# 先在服务端筛掉跨家族的同名文件，能少抓一半以上的 sha256 详情
_CA_FAMILY_RULES = (
    ("krea2", re.compile(r"(?:^|[\s/._-])krea[\s._-]*2|(?:^|[\s/._-])k2(?:$|[\s/._-])|kroma|quan[\s._-]*k2")),
    ("anima", re.compile(r"(?:^|[\s/._-])anima(?:$|[\s/._-])")),
    ("flux", re.compile(r"flux|kontext")),
    ("sdxl", re.compile(r"sdxl|illustrious|光辉|noob[\s._-]*ai|pony|(?:^|[\s/._-])xl(?:$|[\s/._-])")),
    ("sd15", re.compile(r"(?:^|[\s/._-])sd[\s._-]*1[._]?5")),
    ("moss", re.compile(r"(?:^|[\s/._-])moss(?:$|[\s/._-])")),
    ("qwen", re.compile(r"qwen")),
    ("hidream", re.compile(r"hidream")),
    ("chroma", re.compile(r"chroma")),
    ("wan", re.compile(r"(?:^|[\s/._-])wan(?:2|[\s._-]*(?:video|2\b)|$|[\s/._-])")),
)


def _ca_families(text: str) -> set:
    s = str(text or "").lower().replace("\\", "/")
    return {fid for fid, rx in _CA_FAMILY_RULES if rx.search(s)}



def _ca_next_data(url: str, timeout: float = 10.0) -> dict:
    """抓页面里的 __NEXT_DATA__，CivArchive 是 Next.js，搜索/文件页的数据都在里面。"""
    req = urllib.request.Request(url, headers=dict(_CA_HEADERS, **{"Accept-Encoding": "gzip"}))
    raw_bytes, _ = _ca_read(req, timeout)
    raw = raw_bytes.decode("utf-8", "ignore")
    m = re.search(r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>', raw, re.S)
    if not m:
        return {}
    try:
        return (json.loads(m.group(1)).get("props") or {}).get("pageProps") or {}
    except Exception:
        return {}


def _ca_json(url: str, timeout: float = 8.0):
    """档案站的 JSON 搜索接口（比抓整页快，页面只作为兜底）。"""
    req = urllib.request.Request(url, headers=dict(_CA_HEADERS, **{"Accept": "application/json"}))
    raw_bytes, _ = _ca_read(req, timeout)
    return json.loads(raw_bytes.decode("utf-8", "ignore"))


def _ca_search_rows(name: str) -> list:
    """/api/search?q=xx&kind=file 直接给同名文件列表；失败再退回解析整页。"""
    # 文件夹前缀（vvvv\xxx.safetensors）必须去掉，带上它会一条都搜不到
    clean = str(name or "").replace("\\", "/").split("/")[-1].strip()
    q = urllib.parse.quote(clean, safe="")
    try:
        data = _ca_http_get("https://civitaiarchive.com/api/search?q=%s&kind=file&rating=all" % q, 8.0) or {}
        rows = data.get("results") or []
        if rows:
            return rows
    except Exception as e:
        print(f"⚠️ [MA Loader] CivArchive API 搜索失败({name}): {e}")
    try:
        pp = _ca_next_data("https://civitaiarchive.com/search?q=" + q)
    except Exception:
        pp = {}
    return ((pp.get("data") or {}).get("results") or [])


def _search_civarchive_exact(name: str) -> list:
    """在 CivArchive 搜文件名，只保留归一化后完全一致的文件，返回可直接下载的镜像。"""
    base = _lora_name_key(name)
    if not base:
        return []
    hit = _CA_CACHE.get(base)
    if hit and time.time() - hit[0] < _CA_CACHE_TTL:
        return hit[1]
    try:  # 先用 JSON 搜索接口（快），不行再退回解析页面
        rows = _ca_search_rows(name)
    except Exception as e:
        print(f"⚠️ [MA Loader] CivArchive 搜索失败({name}): {e}")
        rows = []
    hashes = []
    for r in rows:
        if str(r.get("kind") or "") != "file":
            continue
        if _lora_name_key(r.get("name")) != base:
            continue
        h = str(r.get("url") or "").split("/sha256/")[-1].strip("/")
        if h and h not in hashes:
            hashes.append(h)
    print(f"🔎 [MA Loader] CivArchive 同名文件 {len(hashes)} 个（{name}）")

    # 同一个 SHA256 把所有镜像列在同一页，取前几个分别读出来
    pages = {}
    if hashes[:4]:
        from concurrent.futures import ThreadPoolExecutor, as_completed
        def _load(h):
            return h, _ca_next_data("https://civitaiarchive.com/sha256/" + h)
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(_load, h) for h in hashes[:4]]
            try:
                for fut in as_completed(futs, timeout=30):
                    try:
                        h, pp2 = fut.result()
                        pages[h] = pp2
                    except Exception:
                        pass
            except Exception:
                pass

    results = []
    for h in hashes[:4]:
        files = (pages.get(h) or {}).get("files") or []
        exact = [f for f in files
                 if _lora_name_key(f.get("filename")) == base
                 and not f.get("deleted_at") and not f.get("is_gated") and not f.get("is_paid")]
        if not exact:
            continue
        by_src = {}
        for f in exact:
            src = str(f.get("source") or "")
            u = str(f.get("url") or "")
            if u:
                by_src.setdefault(src, []).append(u)
        hf_urls = by_src.get("huggingface") or []
        ms_urls = (by_src.get("modelscope_cn") or []) + (by_src.get("modelscope") or [])
        civ_urls = by_src.get("civitai") or []
        # 优先给能直接下到的：抱脸 → 魔塔 → C站 → 档案站文件页
        if hf_urls:
            site, url = ("抱脸", hf_urls[0]) if len(hf_urls) == 1 else ("抱脸(%d)" % len(hf_urls), hf_urls[0])
        elif ms_urls:
            site, url = "魔塔", ms_urls[0]
        elif civ_urls:
            site, url = "C站", civ_urls[0]
        else:
            site, url = "档案站", "https://civitaiarchive.com/sha256/" + h
        platforms = []
        for s in ("civitai", "huggingface", "modelscope_cn", "tensorart", "pixai"):
            if by_src.get(s):
                platforms.append({"civitai": "C站", "huggingface": "抱脸",
                                  "modelscope_cn": "魔塔", "tensorart": "TTA",
                                  "pixai": "PixAI"}[s])
        results.append({
            "site": site,
            "url": url,
            "altUrls": (hf_urls + ms_urls + civ_urls)[:6],
            "pageUrl": "https://civitaiarchive.com/sha256/" + h,
            "relaxed": bool(relaxed),
            "sha256": h,
            "fileName": str(exact[0].get("filename") or name),
            "mirrors": len(exact),
            "sources": platforms,
            "name": "SHA256 " + h[:8] + "（" + ("/".join(platforms) or "档案站") + "，"
                    + str(len(exact)) + " 个镜像）",
        })
        if len(results) >= 3:
            break
    _CA_CACHE[base] = (time.time(), results)
    return results


@PromptServer.instance.routes.post("/malora/lora/file_search")
async def malora_lora_file_search(request):
    """按缺失 LoRA 的文件名去 CivArchive 找同名文件的所有镜像（只读）。"""
    try:
        body = await request.json()
        name = str((body or {}).get("name", "")).strip()
        if not name:
            return web.json_response({"success": False, "error": "Missing name"}, status=400)
        loop = asyncio.get_running_loop()
        items = await loop.run_in_executor(None, _search_civarchive_exact, name)
        return web.json_response({"success": True, "items": items})
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)


# --- 本机补丁（12/02）：CivArchive 同名文件 → 直接给候选（模型标题/版本/底座/镜像） ---
_CA_CAND_CACHE: dict = {}
_CA_CAND_TTL = 600


_CA_NEUTRAL_TOKENS = frozenset({
    "official", "comfy", "comfyui", "officialcomfy", "lora", "loraa", "model",
    "repack", "merged", "fixed", "fallback", "safetensors",
})


def _ca_tokens_full(text: str) -> list:
    """只拆词、不去中性词：放宽候选第一个就是精确同名，
    所以「OfficialComfy」这种前缀也要参与相似度，用来区分同底座的其它系列。"""
    s = re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", str(text or ""), flags=re.I)
    s = s.replace("\\", "/").split("/")[-1]
    s = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", s)
    s = re.sub(r"(?<=[0-9])(?=[A-Za-z])", " ", s)
    s = re.sub(r"[^0-9a-zA-Z]+", " ", s)
    toks = []
    for t in s.split():
        t = t.lower()
        if len(t) < 2 or t in toks:
            continue
        toks.append(t)
    return toks


# 量化格式词：同一个模型下常挂 int8 / bf16 / fp8 / mxfp8 / nvfp4 等好几个版本，
# 搜文件名时往往只能搜到其中一两个精度的那一行，但模型页的 versions[] 是全量的。
_CA_QUANT_TOKENS = frozenset({
    "mxfp8", "nvfp4", "fp8", "fp4", "fp16", "fp32", "bf16", "int8", "int4", "q8", "q4",
    "scaled", "convrot", "fp8scaled", "fp8e4m3fn", "gguf",
})


def _ca_pick_version(model: dict, target_tokens, cur_ver: dict):
    """按词重叠在 model['versions'] 里挑真正对得上的那个版本。
    krea2TurboOfficialComfy_krea2TurboMxfp8 在站上只搜得到 Int8/Bf16 那几行，
    但模型页 versions[] 里有 krea2_turbo_mxfp8（3064149）——量化词命中加权后就能选对，
    面板给的 modelVersionId 不再停在搜到的那一行。"""
    vs = [v for v in (model.get("versions") or []) if isinstance(v, dict)]
    if len(vs) < 2 or not target_tokens:
        return cur_ver

    def _score(v):
        vt = set(_ca_tokens_full(v.get("name") or ""))
        ov = len(vt & target_tokens)
        q = len(vt & _CA_QUANT_TOKENS & target_tokens)
        return (q * 2 + ov, q, ov)

    best = max(vs, key=_score)
    cur_id = str(cur_ver.get("id") or "")
    cur_score = _score(cur_ver) if cur_ver else (0, 0, 0)
    best_score = _score(best)
    # 只有明显更贴合（总量更多，且至少共用 1 个词）才换，避免把精确命中带偏
    if str(best.get("id") or "") != cur_id and best_score[0] > cur_score[0] and best_score[2] >= 1:
        return best
    return cur_ver


def _ca_char_sim(a: str, b: str) -> float:
    """面向中英混合文件名的字符 bigram Dice 相似度（0~1）。

    _ca_tokens_full 会把中文整段抹掉，中文名之间全是 0 分、没法区分谁更像；
    这里按 Unicode 字符切 bigram，中文/英文一视同仁，越像分越高。
    """
    def norm(v):
        s = re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", str(v or ""), flags=re.I)
        s = s.replace("\\", "/").split("/")[-1].lower()
        return re.sub(r"\s+", " ", s).strip()

    def bigrams(s):
        s = re.sub(r"[._\-\s]+", "", s)
        if len(s) < 2:
            return {s} if s else set()
        return {s[i:i + 2] for i in range(len(s) - 1)}

    A, B = norm(a), norm(b)
    if not A or not B:
        return 0.0
    ga, gb = bigrams(A), bigrams(B)
    if not ga or not gb:
        return 0.0
    return 2.0 * len(ga & gb) / (len(ga) + len(gb))


def _ca_name_key_cjk(value) -> str:
    """保留中文的归一化键：只留字母数字与 CJK 汉字。

    _lora_name_key 会把中文整段抹掉（「【KREA2混合风格】朦胧幻彩…」→ "krea2"），
    同一个系列的每件作品都撞成同一个键，既当不了精确判定、缓存也会互相串味。
    这里中文原样保留，用来做精确同名判定和缓存键。
    """
    s = str(value or "").replace("\\", "/").split("/")[-1]
    s = re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", s, flags=re.I)
    s = s.lower()
    s = re.sub(r"[^0-9a-z\u4e00-\u9fff]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _ca_hex_alias(raw_name: str) -> str:
    """下载器把中文文件名写成 UTF-8 十六进制串时还原成真名。

    每个中文 = 3 字节 = 6 位 hex；ASCII（如 KREA2）保持原样夹在中间：
      E38090KREA2E6B7B7E59088…  →  【KREA2混合风格】朦...
      E794B5E5BDB1E5B883E5B180E9  →  电影布局
    这种名字在站点和本地都永远匹配不到；解出真名才能查/比命中。
    逐 6 位严格 UTF-8 解（解不出完整中文就当普通字符保留），所以哈希/英文名不受影响。
    """
    name = str(raw_name or "").replace("\\", "/").split("/")[-1]
    name = re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", name, flags=re.I)

    def is_cjk(ch):
        o = ord(ch)
        return (0x4E00 <= o <= 0x9FFF) or (0x3000 <= o <= 0x303F) or (0xFF00 <= o <= 0xFFEF)

    out = []
    i, n = 0, len(name)
    while i < n:
        seg = name[i:i + 6]
        if re.fullmatch(r"[0-9A-Fa-f]{6}", seg):
            try:
                ch = bytes.fromhex(seg).decode("utf-8")  # strict：3 字节必须完整合法
                if len(ch) == 1 and is_cjk(ch):
                    out.append(ch)
                    i += 6
                    continue
            except (UnicodeDecodeError, ValueError):
                pass
        out.append(name[i])
        i += 1
    text = "".join(out)
    if not any(is_cjk(c) for c in text):
        return ""
    # 剥掉尾部残留：下载器加的随机后缀（.ZDXH / .ZjWx）和截断的半截 hex
    text = re.sub(r"\.[A-Za-z0-9]+$", "", text)
    text = re.sub(r"[0-9A-Fa-f]{1,6}$", "", text)
    return text.strip()


def _ca_tokens(text: str) -> list:
    """文件名拆词：驼峰拆开、标点归一成空格、去扩展名，再去掉「分发方/封装」这类中性词。
    krea2TurboOfficialComfy_krea2TurboMxfp8 → krea2, turbo, mxfp8"""
    s = re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", str(text or ""), flags=re.I)
    s = s.replace("\\", "/").split("/")[-1]
    s = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", s)      # camelCase 拆词
    s = re.sub(r"(?<=[0-9])(?=[A-Za-z])", " ", s)   # krea2Turbo → krea2 Turbo
    s = re.sub(r"[^0-9a-zA-Z]+", " ", s)
    toks = []
    for t in s.split():
        t = t.lower()
        if t in _CA_NEUTRAL_TOKENS or len(t) < 2:
            continue
        if t not in toks:
            toks.append(t)
    return toks


def _ca_relaxed_rows(raw_name: str, tf: set, max_rows: int = 3, rows=None) -> list:
    """精确同名 0 命中时的「放宽」：用拆出来最有辨识度的词重新搜，按词重叠度打分。
    只收同底座家族、且词重叠足够高的文件（存进 _sim 供前端显示百分比）。
    官方分发的权重（krea2TurboOfficialComfy_...）文件名在档案站查不到原名，
    但去掉 OfficialComfy 这类中性词后能对上同底座的 krea2_turbo_mxfp8 那条。"""
    toks = _ca_tokens(raw_name)
    if len(toks) < 2:
        return []
    q = " ".join(toks[:4])
    # 前面几轮已经把结果搜回来了，直接在那些行里挑，别再发一次请求（一发就是 1s 多）
    if not rows:
        rows = _ca_search_hop(q, 1) or []
    # 打分用「不丢中性词」的完整词集：OfficialComfy 这类前缀正是区分同底座不同系列的关键
    tset = set(_ca_tokens_full(raw_name)) or set(toks)
    cands = []
    seen = set()
    for r in rows:
        if str(r.get("kind") or "") != "file" or r.get("deleted_at") or r.get("is_deleted"):
            continue
        if tf:
            cf = _ca_families(r.get("base_model") or "")
            if cf and not (tf & cf):
                continue
        cts = set(_ca_tokens_full(r.get("name") or "")) or set(_ca_tokens(r.get("name") or ""))
        shared = tset & cts
        if len(shared) < 3:      # 至少三个词对上，别凭一两个通用词放宽
            continue
        dice = 2.0 * len(shared) / (len(tset) + len(cts))
        if dice < 0.75:
            continue
        h = str(r.get("url") or "").split("/sha256/")[-1].strip("/")
        if h in seen:
            continue
        seen.add(h)
        rr = dict(r)
        rr["_sim"] = round(dice, 2)
        cands.append(rr)
    cands.sort(key=lambda r: (-float(r.get("_sim") or 0),
                              0 if str(r.get("platform") or "") == "civitai" else 1,
                              -int(r.get("download_count") or 0)))
    print(f"🔍 [MA Loader] CivArchive 放宽候选 {len(cands[:max_rows])} 个（{raw_name} → q='{q}'）")
    return cands[:max_rows]


# 近似兜底时要跳过的「通用词」：拿这些词去搜只会撞一堆无关热门文件
_CA_GENERIC_TOKENS = frozenset({
    "style", "anime", "real", "art", "photo", "picture", "portrait", "mix", "new", "final",
    "test", "model", "lora", "v1", "v2", "v3", "v30", "xl", "sd", "turbo", "prompt", "detail",
})


def _ca_approx_tokens(raw_name: str) -> list:
    """挑「最有辨识度」的词：去中性词/量化词/纯数字/通用词/底座家族词，按长度从长到短排。
    底座词（krea2 / flux / sdxl …）一定要排掉：拿它去搜只会撞同底座的热门包，
    krea2_askzy_style_v30_12000 就会被搜成一个 krea2 的 JSON 提示包。"""
    fam_tokens = set()
    for rule in _CA_FAMILY_RULES:
        try:
            fam_tokens.add(str(rule[0]))
        except Exception:
            pass
    fam_tokens |= {"krea", "k2", "kroma", "sd15", "sdxl", "xl", "turbo"}
    toks = [t for t in _ca_tokens(raw_name)
            if len(t) >= 4 and not t.isdigit()
            and t not in _CA_QUANT_TOKENS and t not in _CA_GENERIC_TOKENS
            and t not in fam_tokens]
    order = _ca_tokens(raw_name)
    toks.sort(key=lambda t: (-len(t), order.index(t)))
    return toks[:3]


def _ca_approx_rows(raw_name: str, tf: set, max_rows: int = 1, rows=None) -> list:
    """精确同名、放宽都没命中时的「近似」兜底：拿最有辨识度的一个词去搜，
    文件名里有 1 个以上词对上就给候选（相似度低、标「近似」），让用户自己判断是不是同款。
    代价 = 1 次搜索（本来 miss 路径也要结束，所以只多这一跳）。"""
    toks = _ca_approx_tokens(raw_name)
    if not toks:
        return []
    q = toks[0]
    rows = rows if rows is not None else (_ca_search_hop(q, 1) or [])
    tset = set(_ca_tokens_full(raw_name)) or set(_ca_tokens(raw_name))
    cands, seen = [], set()
    for r in rows:
        if str(r.get("kind") or "") != "file" or r.get("deleted_at") or r.get("is_deleted"):
            continue
        cts = set(_ca_tokens_full(r.get("name") or ""))
        # 必须真的带住用来搜的那个关键词，否则「同一个底座」的无关文件会顶上来
        # （krea2_askzy_style… 搜 askzy 时，只共用一个 krea2 的热门文件相似度也有 0.25）
        if q not in cts:
            continue
        shared = tset & cts
        if len(shared) < 1:
            continue
        dice = 2.0 * len(shared) / (len(tset) + len(cts))
        if dice < 0.28:      # 只沾一个无辨识度的词就太离谱了
            continue
        h = str(r.get("url") or "").split("/sha256/")[-1].strip("/")
        if h in seen:
            continue
        seen.add(h)
        cf = _ca_families(r.get("base_model") or "")
        rr = dict(r)
        rr["_sim"] = round(dice, 2)
        rr["_samefam"] = 1 if (tf and cf and (tf & cf)) else 0
        cands.append(rr)
    cands.sort(key=lambda r: (-r["_samefam"], -float(r["_sim"] or 0),
                              0 if str(r.get("platform") or "") == "civitai" else 1,
                              -int(r.get("download_count") or 0)))
    print(f"🧩 [MA Loader] CivArchive 近似候选 {len(cands[:max_rows])} 个（{raw_name} → q='{q}'）")
    return cands[:max_rows]


def _ca_archive_candidates(name: str, pages: int = 1, max_items: int = 3, families=None) -> list:
    """CivArchive 搜文件名（分词相关度，要翻页），精确同名再读 /sha256/<hash> 拿模型身份。
    返回可直接当「候选」用的条目：标题、文件名、底座、RED 模型页 / 直下链接。
    命中的 sha256 页里 files[].model_id / model_version_id 就是 RED（C站）的编号，
    所以 https://civitai.red/models/<id>?modelVersionId=<vid> 可以直接拼出来。"""
    base = _lora_name_key(name)
    # 下载器把中文名写成十六进制串时先还原成真名：查询词、精确判定、词重叠打分都走真名，
    # 否则这条在站上永远 0 命中，只能落到「近似」里跟一堆无关结果并列
    _hex_alias = _ca_hex_alias(str(name or ""))
    if _hex_alias:
        base = _lora_name_key(_hex_alias) or base
    if not base:
        return []
    # 缓存键用保留中文的键：只按 _lora_name_key 时「【KREA2混合风格】xxx」全都退化成
    # "krea2"，同系列不同作品的查询结果会互相顶掉（A 的缓存直接当成 B 的候选）
    _full_key = _ca_name_key_cjk(_hex_alias or name) or base
    tf = set(families or [])
    ckey = _full_key + ("|" + ",".join(sorted(tf)) if tf else "")
    hit = _CA_CAND_CACHE.get(ckey)
    if hit and time.time() - hit[0] < (hit[2] if len(hit) > 2 else _CA_CAND_TTL):
        return hit[1]
    # 落盘缓存：命中过的文件名（含空结果）重启后也直接返回，第二次扫基本是 0ms
    d = _ca_disk_load().get(ckey)
    if isinstance(d, dict) and (time.time() - float(d.get("t") or 0)) < float(d.get("ttl") or 0):
        _CA_CAND_CACHE[ckey] = (float(d["t"]), d.get("items") or [], float(d["ttl"]))
        return d.get("items") or []
    _ca_t0 = time.time()
    rows = []
    _ca_err = False
    # 查询词要去掉文件夹前缀（画布里常见 vvvv\xxx.safetensors 这种），
    # 直接把 vvvv\ 一起送去搜，档案站会一条都搜不到 —— 先搜原名，没命中再搜「归一化成空格」的写法
    raw_name = str(name or "").replace("\\", "/").split("/")[-1].strip()
    if _hex_alias:
        raw_name = _hex_alias   # 十六进制串 → 中文真名（后面的查询/打分全用真名）
    # 查询一律不带扩展名：站点对「xxx.safetensors」这种带后缀的串经常直接 0 命中
    # （krea2TurboOfficialComfy_krea2TurboMxfp8 带后缀 0 条、不带后缀 3 条），
    # 去掉后缀的召回也明显更好（kroma / wlop / deepseek 都在第一页就排到精确同名）。
    stem = re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", raw_name, flags=re.I).strip()
    spaced = re.sub(r"\s+", " ", re.sub(r"[^0-9a-zA-Z]+", " ", (stem or raw_name))).strip()
    qlist = [stem or raw_name]
    if spaced and spaced not in qlist:
        qlist.append(spaced)
    # 近似搜索与上面的精确搜索并行发出：精确命中就直接丢弃这发的结果（只多发一个请求，
    # 实测档案站 24 并发全 200、不触发限流）；没命中时近似行已经在手里，
    # 省掉原来「确认 miss 之后再等 0.9s」的那一跳。
    # 打分逻辑、0.28 阈值、排序都不变，只是数据提前到了。
    _apx_rows_pre = None
    _apx_ev = None
    try:
        _apx_toks = _ca_approx_tokens(_hex_alias or raw_name)
    except Exception:
        _apx_toks = []
    _apx_q = _apx_toks[0] if _apx_toks else None
    if _apx_q and _apx_q not in qlist and not _ca_quota_blocked():
        _apx_ev = threading.Event()

        def _apx_go(_q=_apx_q):
            nonlocal _apx_rows_pre
            try:
                _apx_rows_pre = _ca_search_hop(_q, 1) or []
            except Exception:
                _apx_rows_pre = []
            finally:
                _apx_ev.set()

        threading.Thread(target=_apx_go, daemon=True).start()
    for qi, qtext in enumerate(qlist):
        for p in range(1, max(1, pages) + 1):
            # rating=all 必须带：站点默认只返回 SFW 结果，而 LoRA 里 NSFW 占大头，
            # 不带这个参数时 light_c1-st7000 / kroma-...rank-384 这类文件根本搜不出来
            # 优先走前端数据路由（/_next/data/...json，无 API 配额），/api 兜底
            data = _ca_search_hop(qtext, p)
            if data is None:  # 网络失败 ≠ 站点没收录：别把失败当成空结果缓存住
                _ca_err = True
                break
            page_rows = data
            rows.extend(page_rows)
            if not page_rows:
                break
        # 关键词命中放出来的行里要有「整名一致」的那条才算找到，别被同系列同前缀骗停
        if any(_ca_name_key_cjk(r.get("name")) == _full_key for r in rows):
            break
        if rows:  # 去后缀那一发已经有结果了，换个分隔符写法排序基本一样，省一发
            break
        if qi == len(qlist) - 1:
            break
    # 精确同名不能只看 _lora_name_key：它把非字母数字一律抹成空格，中文名
    # 「【KREA2混合风格】朦胧幻彩…」会整段退化成 "krea2"，同系列其它作品全被当成
    # 「精确同名」→ 一律 100%（既误导，又把真正最像的那条埋没）。
    # 键相同之后再用整名（含中文）的字符相似度复核：几乎一致才算精确同名，
    # 只是同前缀/同系列的降级成普通候选，按真实分数排。
    _sim_ref = _hex_alias or raw_name
    _SIM_KEEP = 0.55
    exact = []
    for r in rows:
        if str(r.get("kind") or "") != "file" or r.get("deleted_at") or r.get("is_deleted"):
            continue
        if _ca_name_key_cjk(r.get("name")) == _full_key:
            exact.append(r)                        # 真·精确同名 → 输出层给 1.0
            continue
        if _lora_name_key(r.get("name")) != base:
            continue
        real = _ca_char_sim(_sim_ref, r.get("name") or "")
        if real >= 0.995:
            exact.append(r)                        # 键不同但整名几乎一样（分隔符差异）
        elif real >= _SIM_KEEP:
            rr = dict(r)
            rr["_sim"] = round(min(0.95, real), 3)  # 同系列不同作品：真实分数，不冒充 100%
            exact.append(rr)
    # 十六进制改名：解码出来的中文往往只是原名的一段（E794B5… → 电影布局，
    # 真文件叫「电影布局风格cinematic_layout_style.safetensors」），按包含关系认命中
    # 注意不能走 _lora_name_key（它会把中文整段抹成空格，中文名两边都归一成空串）
    if not exact and _hex_alias:
        exact = [dict(r) for r in rows
                 if str(r.get("kind") or "") == "file"
                 and _hex_alias.lower() in str(r.get("name") or "").lower()
                 and not r.get("deleted_at") and not r.get("is_deleted")]
        # 包含式命中不等于精确同名：同一个模型的不同版本文件都含这段中文，
        # 不能一律给 100%（会误导，还把最像的那条埋没）。按真实字符相似度打分，
        # 完全一致才 1.0，其余按像不像给 0~0.95。
        exact = [r for r in exact
                 if _ca_char_sim(_hex_alias, r.get("name") or "") >= _SIM_KEEP]
        for r in exact:
            sim = _ca_char_sim(_hex_alias, r.get("name") or "")
            r["_sim"] = round(1.0 if sim >= 0.999 else min(0.95, sim), 3)

    def _exact_rank(r):
        """真·精确同名（无 _sim）永远在前；其余按真实相似度、再按源/下载量。"""
        has_sim = r.get("_sim") is not None
        return (has_sim, -float(r.get("_sim") or 0),
                0 if str(r.get("platform") or "") == "civitai" else 1,
                -int(r.get("download_count") or 0))

    exact.sort(key=_exact_rank)
    # 精确同名 0 命中 → 放宽：拆词后重搜，同底座 + 词重叠 ≥0.75 的才要（标「档案站·放宽」）
    relaxed = False
    approx = False
    # 有一发查询失败（_ca_err）但另一发已经拿回结果时，照样可以放宽/近似：
    # 以前 _ca_err 是「一发失败整条链作废」，cinematic_layout_style 就因此 0 候选
    _can_fallback = bool(rows) or not _ca_err
    if not exact and _can_fallback:
        exact = _ca_relaxed_rows(raw_name, tf, max_items, rows)
        relaxed = bool(exact)
    # 放宽也没有 → 近似兜底：拿最有辨识度的一个词搜，沾一个词就列出来（标「档案站·近似」，
    # 相似度低、可能跨底座，只供人工判断，miss 路径多花一跳搜索）
    if not exact and _can_fallback:
        # 近似行：抬头那发并行搜索基本已经回来了（最多等 6s 兜底）。
        # 先在「精确搜索已拿回的行」里挑，再在「并行预取的近似行」里挑——两步都是本地打分、
        # 不花网络；两个来源都不行才补发一次搜索（预取失败/空结果的兜底）。
        if _apx_ev is not None:
            _apx_ev.wait(6)
        _apx_rows = _apx_rows_pre or []
        exact = _ca_approx_rows(raw_name, tf, max_items, rows) if rows else []
        if not exact and _apx_rows:
            exact = _ca_approx_rows(raw_name, tf, max_items, _apx_rows)
        if not exact:
            exact = _ca_approx_rows(raw_name, tf, max_items)
        approx = bool(exact)
    # 同名文件常有多个上传者（同一个 sha 挂着几条记录），按「civitai 源优先 + 下载量」排序，
    # 取最权威那条；同 sha 只保留一次。同系列候选还要按真实相似度保持先后（别被下载量顶掉）
    if relaxed or approx:
        exact.sort(key=lambda r: (-float(r.get("_sim") or 0),
                                  0 if str(r.get("platform") or "") == "civitai" else 1,
                                  -int(r.get("download_count") or 0)))
    else:
        exact.sort(key=_exact_rank)
    # 底座家族预筛：搜索结果行里已经带 base_model，目标家族已知时先把跨家族的排掉，
    # 免得为一个 LoRA 去抓 3 个不同底座的 sha256 详情（deepseek 那种同名三底座的典型）
    if tf:
        kept = []
        for r in exact:
            cf = _ca_families(r.get("base_model") or "")
            if cf and not (tf & cf):
                continue
            kept.append(r)
        exact = kept
    out = []
    # 说明：下面按 exact 的排序逐个按需抓 sha256 详情，抓到第 1 条能用的就停
    # （civitai 源优先的排序已在 _exact_rank 里做过，不需要再单独筛一份列表）
    # 这些 sha256 详情页按需抓：面板最终只留 1 条（见函数末尾 out[:1]），
    # 以前先给 3 个候选各抓一次 sha256（每个 ~0.8s，走代理 1~2s），命中的第 1 个就够，
    # 白花两跳。这里改成边用边抓、够 1 条立即停；只有前面几条都没身份时才继续往后抓，最多 3 个。
    pages = {}
    _loads = [0]
    _pg_lock = threading.Lock()

    def _page_for(h):
        with _pg_lock:
            if h in pages:
                return pages[h]
            if _loads[0] >= 3:
                return {}
            _loads[0] += 1
        # 直接拿整份 pageProps（里面有 files[] 每条的 model_id / model_version_id），
        # 才知道「这个 sha 到底属于哪个模型」——只看 models[0] 会把别的模型安上来
        pp = _ca_front_json("sha256/" + h)
        if not isinstance(pp, dict) or not pp.get("models"):
            pp2 = {}
            if not _ca_quota_blocked() and not approx:  # 数据路由失败才退回抓整页 __NEXT_DATA__；
                # 近似档不抓整页：多花 2~3s 只为一条低置信候选不值当，抓不到就跳过这一行
                try:
                    pp2 = _ca_next_data("https://civitaiarchive.com/sha256/" + h, 6.0)
                except Exception:
                    pp2 = {}
            pp = pp2 if isinstance(pp2, dict) and pp2.get("models") else (pp if isinstance(pp, dict) else {})
        pages[h] = pp
        return pp

    def _prefetch_pages(rows_iter, limit=3):
        """把前 limit 条 sha256 详情并发抓回来（同一个连接池，3 条 ≈ 1 条的耗时）。
        只给「需要连着试好几条」的近似档用；精确档仍是抓到第 1 条就停，不预取。"""
        todo = []
        for r in rows_iter:
            h = str(r.get("url") or "").split("/sha256/")[-1].strip("/")
            if h and "/" not in h and h not in todo:
                todo.append(h)
            if len(todo) >= limit:
                break
        if len(todo) < 2:
            return
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=len(todo)) as pool:
            list(pool.map(_page_for, todo))

    _seen_mids = set()
    # 近似档要连着试几条（很多只是抱脸/魔塔转存、没有 model_id 会被跳过），
    # 串行一条条抓 3 跳 ≈ 2.4s；这里把前 3 条的详情页一次性并发抓回（≈0.8s）
    if approx:
        _prefetch_pages(exact, 3)
    for r in exact:
        h = str(r.get("url") or "").split("/sha256/")[-1].strip("/")
        # 非 sha256 记录（tensorart / modelscope 这类纯镜像行）：url 里没有 /sha256/，
        # 以前会把整条 URL 当 hash 去请求 → 404 再退回抓整页 __NEXT_DATA__（6s 超时）白等。
        # 这种行本来也拿不到 model_id，直接跳过，少一次注定失败的网络往返。
        if not h or "/" in h:
            continue
        pp = _page_for(h) or {}
        if not pp:
            continue
        models = pp.get("models") or []
        pfiles = pp.get("files") or []
        # 身份以「这个 sha 对应的那条文件记录」为准：pageProps.files[] 里每条都带
        # model_id / model_version_id。以前只看 models[0]，遇到一个 sha 挂多个模型时
        # 会把候选安到别的模型上（Int8 那条就被错安成 Krea2 FinalCut）
        rowtset = set(_ca_tokens_full(r.get("name") or ""))
        best_f, best_n = None, -1
        for pf in pfiles:
            cts = set(_ca_tokens(pf.get("filename") or pf.get("name") or ""))
            n = len(rowtset & cts)
            if n > best_n:
                best_f, best_n = pf, n
        mid = str((best_f or {}).get("model_id") or "")
        vid = str((best_f or {}).get("model_version_id") or "")
        model = {}
        for m in models:
            if mid and str(m.get("id")) == mid:
                model = m
                break
        if not model and models:
            model = models[0]
        ver = (model.get("version") or {})
        if not vid:
            vid = str(ver.get("id") or "")
        if not mid:
            mid = str(model.get("id") or "")
        # 同一个模型常挂多个量化版本（mxfp8 / int8_convrot / bf16 / fp8 …），
        # 站上搜文件名只搜得到其中一两个精度的行，但模型页 versions[] 是全量的：
        # 按「目标文件名 vs 各版本名」的词重叠（量化词加权）选真正对得上的那个版本
        vertgt = set(_ca_tokens_full(raw_name))
        # 版本对齐只对「底座 / CLIP」有意义：同一份权重的不同精度（mxfp8 / int8 / bf16 …）是一个模型的多个版本；
        # LoRA 的不同版本是不同内容，按量化词挑过去会把候选换成另一个 LoRA，所以 LoRA 不做这一步
        _mtyp = str((model.get("type") or r.get("type") or "")).lower()
        _is_adapter = any(k in _mtyp for k in ("lora", "lycoris", "locon", "dora"))
        picked = None if _is_adapter else _ca_pick_version(model, vertgt, ver)
        swapped = False
        if isinstance(picked, dict) and str(picked.get("id") or "") != str(ver.get("id") or ""):
            ver, swapped = picked, True
            vid = str(ver.get("id") or "") or vid
        # 拿不到 sha 信息（站点偶发 5xx / Cloudflare 断流）时用搜索结果行本身兜底，
        # 至少给「档案站页 + 底座 + 作者」，不让候选凭空消失
        f0 = best_f or {"name": r.get("name")}
        if swapped:
            # 版本换成了更贴合的那个量化版本：文件名也跟着换成该版本的文件名，
            # 免得「链接是 mxfp8、显示却是 int8」自相矛盾
            vname = ""
            for x in (ver.get("files") or []):
                if isinstance(x, dict):
                    vname = str(x.get("name") or x.get("filename") or "")
                    if vname:
                        break
            if not vname:
                vname = str(ver.get("name") or "")
                if vname and not vname.lower().endswith((".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf")):
                    vname += ".safetensors"
            if vname:
                f0 = {"name": vname}
            print(f"🔁 [MA Loader] CivArchive 版本对齐：{r.get('name')} → {ver.get('name')}（{mid}/{vid}）")
        if relaxed and best_n < 2:
            # 放宽候选的文件记录只有一条时，文件名对不上也可能只是站点存的是「下载器改名后的十六进制串」
            # （E794B5… .ZjWx.safetensors 这种），只有一条就没有歧义，直接认它
            if len(pfiles) == 1:
                best_f = pfiles[0]
            else:
                continue  # 文件记录都对不上，身份不可信，放宽候选宁可不给
        if (relaxed or approx) and mid in _seen_mids:
            continue  # 同一个模型只留一条（bf16/int8 都指到同一个模型时不用列两遍）
        # 只留能在 RED/C站打开的真候选：档案站里同一个文件名常挂着好几个平台的转存
        # （modelscope / 抱脸之类，没有 modelId/versionId，点进去也没有 RED 页），
        # 这些连下载源都没有，留在列表里只是噪音
        # 例外：精确 / 放宽命中但站点只存了「镜像记录」（tensorfiles 这类，files[] 里没有 model_id），
        # 这时仍然给出来——至少能看到真实文件名并能从档案站直下；近似档照样丢掉（太不确定）
        if not (mid and vid) and approx:
            continue
        # 档案站的模型页就是 C站/RED 的镜像：/models/<id>?modelVersionId=<vid>，
        # 域名前面直接换成 civitai.red 就是 RED 站同一个模型页（civitai.com 作备选，不再单独请求）
        red = str(ver.get("platform_url") or "")
        if not red and mid and vid:
            red = "https://civitai.red/models/%s?modelVersionId=%s" % (mid, vid)
        if relaxed or approx:
            _seen_mids.add(mid)
        if red and "://civitai.red" not in red:
            red = re.sub(r"^https?://[^/]+", "https://civitai.red", red)
        out.append({
            "name": str(model.get("name") or r.get("name") or ""),
            "fileName": str((f0.get("name") or f0.get("filename")) or r.get("name") or ""),
            "baseModel": str(ver.get("baseModel") or ver.get("base_model") or r.get("base_model") or "")
            .replace("Krea%202", "Krea 2"),
            "type": str(model.get("type") or r.get("type") or ""),
            "versionName": str(ver.get("name") or ""),
            "modelId": mid,
            "versionId": vid,
            "username": str(model.get("username") or r.get("username") or ""),
            "sha256": h,
            # 放宽/近似候选压低分数；hex 别名包含式命中的候选带 _sim（真实相似度），
            # 也照实传出去，不能写死 1.0 —— 否则同一模型的不同版本文件全标 100% 误导用户。
            # 只有真正精确同名（无 _sim）才给 1.0。
            "sim": (min(0.95, float(r.get("_sim") or 0.0)) if relaxed
                    else (min(0.6, float(r.get("_sim") or 0.0)) if approx
                          else (float(r["_sim"]) if r.get("_sim") is not None else 1.0))),
            "red": red,
            # 没有 RED 编号的镜像记录（tensorfiles 这类）直接用档案站给的文件地址直下
            "download": (("https://civitai.red/api/download/models/%s" % vid) if vid else
                         (("https://civitaiarchive.com" + str(f0.get("url") or ""))
                          if str(f0.get("url") or "").startswith("/") else str(f0.get("url") or ""))),
            "pageUrl": "https://civitaiarchive.com/sha256/" + h,
            "relaxed": bool(relaxed),
            "approx": bool(approx),
        })
        # 面板只展示最像的 1 条（函数末尾统一 out[:1]），攒够 1 条就不再往后抓详情页
        if len(out) >= 1:
            break
    print(f"🗂️ [MA Loader] CivArchive 精确同名 {len(out)} 个（{name}，扫描 {len(rows)} 行，"
          f"{round((time.time() - _ca_t0) * 1000)}ms）")
    # 档案站是按文件名检索，同一个系列（甚至只是同前缀）会一口气返回好几件作品。
    # 面板里只该给「最像的那一条」：多列几条长得像但其实是别的作品的候选，
    # 用户会误以为是同一个模型的不同版本。out 已按「真同名优先 → 真实相似度降序」排好。
    if len(out) > 1:
        print(f"🗂️ [MA Loader] CivArchive 只留最像的 1 条（其余 {len(out) - 1} 条同系列候选丢弃）")
        out = out[:1]
    # 空结果只缓存 2 分钟：站点索引/参数偶尔抖动，别让一次失败把名字锁死 10 分钟；
    # 网络失败（_ca_err）既不进内存缓存也不落盘，下次点还会重试
    if not (_ca_err and not out):
        _CA_CAND_CACHE[ckey] = (time.time(), out, _CA_CAND_TTL if out else 120)
        try:
            disk = _ca_disk_load()
            disk[ckey] = {"t": time.time(), "ttl": (7 * 86400) if out else 6 * 3600, "items": out}
            if len(disk) > 3000:  # 控制文件体积
                for k in sorted(disk, key=lambda x: disk[x].get("t") or 0)[:len(disk) - 3000]:
                    disk.pop(k, None)
            _ca_disk_save()
        except Exception:
            pass
    return out


@PromptServer.instance.routes.post("/malora/lora/archive_search")
async def malora_lora_archive_search(request):
    """先查 CivArchive（支持文件名检索）：精确同名直接给候选身份，前端命中即停。"""
    try:
        body = await request.json()
        name = str((body or {}).get("name", "")).strip()
        families = [str(x) for x in ((body or {}).get("families") or []) if x]
        if not name:
            return web.json_response({"success": False, "error": "Missing name"}, status=400)
        loop = asyncio.get_running_loop()
        items = await loop.run_in_executor(
            None, lambda: _ca_archive_candidates(name, 1, 3, families))
        quota = {"blocked": _ca_quota_blocked(), "waitSec": int(max(0, _CA_QUOTA["until"] - time.time())),
                 "hint": _CA_QUOTA.get("hint") or ""}
        return web.json_response({"success": True, "items": items, "quota": quota})
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)


@PromptServer.instance.routes.post("/malora/lora/archive_search_batch")
async def malora_lora_archive_search_batch(request):
    """批量版：面板一次补 10~15 个缺失模型时，浏览器对同一主机只有 6 个并发连接，
    前端逐条发会被这个上限卡成好几批（15 条要 3 个来回 ≈ 9s）。
    改成界面只发 1 个请求，本机在一个线程池里并发查，整批耗时 ≈ 单条耗时。"""
    try:
        body = await request.json() or {}
        names = [str(n) for n in (body.get("names") or []) if str(n or "").strip()][:24]
        families = [str(x) for x in (body.get("families") or []) if x]
        if not names:
            return web.json_response({"success": True, "items": {}})
        loop = asyncio.get_running_loop()

        def _work():
            from concurrent.futures import ThreadPoolExecutor
            out = {}
            _ca_build_id()  # 先把 buildId 拿到，免得每条都去首页取一次
            with ThreadPoolExecutor(max_workers=min(15, len(names))) as pool:
                futs = {pool.submit(_ca_archive_candidates, n, 1, 3, families): n for n in names}
                for f, n in futs.items():
                    try:
                        out[n] = f.result()
                    except Exception as e:
                        print(f"⚠️ [MA Loader] 批量档案站失败({n}): {e}")
                        out[n] = []
            return out

        items = await loop.run_in_executor(None, _work)
        quota = {"blocked": _ca_quota_blocked(), "waitSec": int(max(0, _CA_QUOTA["until"] - time.time())),
                 "hint": _CA_QUOTA.get("hint") or ""}
        return web.json_response({"success": True, "items": items, "quota": quota})
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)



# ===========================================================================
# 本机补丁（12/02）：缺失模型「批量替换引用」——扫所有工作流/预设 + 用户勾选 + 自动备份
# 背景：官方「一键修复」只能改当前画布的活节点；散落在其它工作流/预设里的同名引用
#       既改不了、也不给手动入口（提示"需手动确认"却没按钮）。这里补上。
# ===========================================================================
def _mpl_refs_roots():
    """返回要扫描/替换的两类根目录：(label, abs_path)"""
    roots = []
    try:
        # 工作流实际在 {user_directory}/{用户名}/workflows（默认用户名是 default），
        # 直接拼 user_directory/workflows 会漏掉一层，导致扫描恒为空
        base = folder_paths.user_directory
        if os.path.isdir(base):
            for u in sorted(os.listdir(base)):
                wf = os.path.join(base, u, "workflows")
                if os.path.isdir(wf):
                    roots.append(("工作流", wf))
    except Exception:
        pass
    try:
        roots.append(("预设组", get_preset_dir()))
    except Exception:
        pass
    return roots


def _mpl_refs_norm(s):
    """路径/分隔符归一化：比较时用，忽略 \\ 与 / 的差别"""
    return str(s or "").replace("\\", "/").strip().lower()


def _mpl_refs_walk(obj, targets, path=""):
    """递归找所有值等于任一 target 的字符串，返回 [(json路径, 原值, 匹配到的target)]"""
    hits = []
    if isinstance(obj, str):
        for t in targets:
            if obj == t or _mpl_refs_norm(obj) == _mpl_refs_norm(t):
                hits.append((path, obj, t))
                break
    elif isinstance(obj, dict):
        for k, v in obj.items():
            hits += _mpl_refs_walk(v, targets, path + "/" + str(k))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            hits += _mpl_refs_walk(v, targets, path + "/[" + str(i) + "]")
    return hits


def _mpl_refs_scan(targets):
    """扫描所有工作流/预设 JSON，返回 [{label, file, rel, count, paths:[...]}]"""
    out = []
    for label, root in _mpl_refs_roots():
        if not os.path.isdir(root):
            continue
        for dp, _dns, fns in os.walk(root):
            for fn in sorted(fns):
                if not fn.lower().endswith(".json"):
                    continue
                p = os.path.join(dp, fn)
                try:
                    with open(p, "r", encoding="utf-8") as f:
                        data = json.load(f)
                except Exception:
                    continue
                hits = _mpl_refs_walk(data, targets)
                if not hits:
                    continue
                out.append({
                    "label": label,
                    "file": p,
                    "rel": os.path.relpath(p, root).replace("\\", "/"),
                    "count": len(hits),
                    "paths": [h[0] for h in hits[:50]],
                })
    return out


@PromptServer.instance.routes.post("/malora/lora/scan_refs")
async def scan_lora_refs(request):
    """扫描所有工作流/预设里对给定旧名字的引用（只读，不改文件）。"""
    try:
        body = await request.json() or {}
        names = body.get("names") or []
        if isinstance(names, str):
            names = [names]
        names = [str(n).strip() for n in names if str(n or "").strip()]
        if not names:
            return web.json_response({"success": False, "error": "Missing names"}, status=400)
        loop = asyncio.get_running_loop()
        found = await loop.run_in_executor(None, lambda: _mpl_refs_scan(names))
        return web.json_response({"success": True, "names": names, "files": found,
                                  "total": sum(f["count"] for f in found)})
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)


def _mpl_refs_replace_text(text, pairs):
    """文本级精确替换（不重排 JSON 格式）：只替换字符串字面量里出现的旧名。
    JSON 里的反斜杠是转义的（K2\\krea2 → 文本里是 K2\\\\krea2），两种写法都处理。"""
    changed = 0
    for old, new in pairs:
        # JSON 文本形式：反斜杠需转义成双反斜杠
        old_json = old.replace("\\", "\\\\")
        new_json = new.replace("\\", "\\\\")
        variants = [
            (old_json, new_json),
            (old_json.replace("/", "\\\\"), new_json),
            (old, new),
        ]
        for o, n in variants:
            if o and o in text:
                c = text.count(o)
                text = text.replace(o, n)
                changed += c
                break
    return text, changed


@PromptServer.instance.routes.post("/malora/lora/replace_refs")
async def replace_lora_refs(request):
    """按用户勾选的文件批量替换引用；每个文件改前自动备份到 userdata/_refs_backup_<时间戳>/。"""
    try:
        body = await request.json() or {}
        pairs_raw = body.get("pairs") or []
        files = body.get("files") or []
        if not pairs_raw or not files:
            return web.json_response({"success": False, "error": "Missing pairs or files"}, status=400)
        pairs = []
        for pr in pairs_raw:
            old = str(pr.get("old") or "").strip()
            new = str(pr.get("new") or "").strip()
            if old and new and old != new:
                pairs.append((old, new))
        if not pairs:
            return web.json_response({"success": False, "error": "No valid replacement pairs"}, status=400)
        # 只替换本次扫描列出的文件，且必须是白名单根目录下的 .json（防路径穿越）
        roots = [r[1] for r in _mpl_refs_roots()]
        stamp = time.strftime("%Y%m%d_%H%M%S")
        backup_root = os.path.join(MagicUtils.USER_DIR, "_refs_backup_" + stamp)
        os.makedirs(backup_root, exist_ok=True)
        done = []
        for p in files:
            p = str(p or "")
            ap = os.path.abspath(p)
            if not ap.lower().endswith(".json"):
                continue
            if not any(ap.lower().startswith(os.path.abspath(r).lower() + os.sep) for r in roots):
                continue
            if not os.path.isfile(ap):
                continue
            try:
                with open(ap, "r", encoding="utf-8") as f:
                    text = f.read()
                new_text, cnt = _mpl_refs_replace_text(text, pairs)
                if not cnt:
                    continue
                # 验证替换后仍是合法 JSON（防止意外破坏）
                try:
                    json.loads(new_text)
                except Exception as je:
                    done.append({"file": ap, "error": "替换后 JSON 非法，已跳过: " + str(je)})
                    continue
                # 备份原文件（保持扫描根下的相对结构；relpath 必须相对扫描根算，
                # 相对 backup_root 父目录会算出 ..\..\ 前缀把备份写回原位置=空备份，12/02 修复）
                rel = None
                for r in roots:
                    try:
                        cand = os.path.relpath(ap, r)
                    except Exception:
                        continue
                    if not cand.startswith(".."):
                        rel = cand.replace("\\", "/")
                        break
                if not rel:
                    rel = os.path.basename(ap)
                bpath = os.path.join(backup_root, rel.replace("/", os.sep))
                os.makedirs(os.path.dirname(bpath), exist_ok=True)
                shutil.copy2(ap, bpath)
                # 写回（UTF-8，原格式逐字节保留，只改了目标字符串）
                with open(ap, "w", encoding="utf-8") as f:
                    f.write(new_text)
                done.append({"file": ap, "count": cnt})
            except Exception as e:
                done.append({"file": ap, "error": str(e)})
        return web.json_response({"success": True, "changed": done, "backup": backup_root,
                                  "total": sum(d.get("count", 0) for d in done)})
    except Exception as e:
        return web.json_response({"success": False, "error": str(e)}, status=500)
