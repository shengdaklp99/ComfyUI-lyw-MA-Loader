"""Image gallery support merged from ComfyUI-Load-Image-Gallery."""

import asyncio
import base64
import hashlib
import json
import os
import threading
import time
from urllib.parse import urlparse

import folder_paths
from aiohttp import web
from server import PromptServer

try:
    from PIL import Image, ImageOps
except Exception:
    Image = None
    ImageOps = None

try:
    from send2trash import send2trash
except Exception:
    send2trash = None


def _origin_ok(request):
    """跨站防护：带 Origin/Referer 的请求必须与本机同源；没有这两个头（脚本调用）放行。"""
    hosts = {"127.0.0.1", "localhost", "[::1]", "::1"}
    for header in ("Host", "X-Forwarded-Host"):
        host = (request.headers.get(header) or "").strip().lower().split(",")[0].strip()
        if host:
            hosts.add(host)
            hosts.add(host.split(":")[0])
    for header in ("Origin", "Referer"):
        value = request.headers.get(header)
        if not value:
            continue
        netloc = (urlparse(value).netloc or "").lower()
        if not netloc:
            continue
        return netloc in hosts or netloc.split(":")[0] in hosts
    return True

IMAGE_EXTS = {
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp",
    ".tif", ".tiff", ".avif", ".jxl",
}
MODEL_EXTS = {
    ".safetensors", ".ckpt", ".pt", ".pth", ".bin",
    ".gguf", ".onnx", ".sft",
}
IGNORED_DIRS = {".thumbnail_cache", "clipspace", "3d"}
THUMB_WIDTH = 200
_SKIP_CATEGORIES = {"input", "output", "temp", "custom_nodes", "clipspace", "configs"}
_WST = None


def _wst():
    """统一缩略图仓库（wst_store.py）。

    必须和 nodes/ma_power_lora.py 用同一个模块实例：wst_store 的 index 缓存在
    模块级全局里，两个实例各写一份会把 index_thumb.json 互相覆盖。
    """
    global _WST
    if _WST is not None:
        return _WST
    import sys
    module = sys.modules.get("wst_store")
    if module is None:
        try:
            import wst_store as module
        except Exception:
            import importlib.util

            path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "wst_store.py")
            spec = importlib.util.spec_from_file_location("lyw_wst_store", path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
        sys.modules["wst_store"] = module
    _WST = module
    return module


def _input_root():
    return os.path.realpath(folder_paths.get_input_directory())


def _thumbnail_root():
    return _wst().root()


def _thumb_file(source, width=THUMB_WIDTH):
    store = _wst()
    return store.path_for("thumb", store.thumb_key(source, width))


def _visible_rel(rel):
    text = str(rel or "").replace("\\", "/").strip()
    if not text or text.startswith("/"):
        return False
    parts = [part for part in text.split("/") if part]
    if not parts:
        return False
    for part in parts:
        if part in (".", ".."):
            return False
        if part.startswith(".") or part.lower() in IGNORED_DIRS:
            return False
    return True


def _safe_source(rel):
    text = str(rel or "").replace("\\", "/").strip()
    if not _visible_rel(text):
        raise ValueError("invalid file")
    root = _input_root()
    target = os.path.realpath(os.path.join(root, *text.split("/")))
    try:
        if os.path.commonpath((root, target)) != root:
            raise ValueError("outside input directory")
    except ValueError:
        raise ValueError("outside input directory")
    if not os.path.isfile(target):
        raise ValueError("file not found")
    if os.path.splitext(target)[1].lower() not in IMAGE_EXTS:
        raise ValueError("not an image")
    return target


def _make_thumbnail_from_source(source, width=THUMB_WIDTH):
    thumb = _thumb_file(source, width)
    if os.path.isfile(thumb):
        return thumb
    if Image is None or ImageOps is None:
        raise RuntimeError("Pillow is not available")
    with Image.open(source) as image:
        try:
            image.seek(0)
        except Exception:
            pass
        image = ImageOps.exif_transpose(image)
        image = image.convert("RGB")
        resample = getattr(Image, "Resampling", Image).LANCZOS
        # 与 nodes/ma_power_lora.py 的 _build_thumbnail 完全一致：等比缩放、不裁切。
        # 两处产物必须一模一样，否则同一个 wst key 会被两种形状轮流覆盖。
        target_w = max(16, int(width))
        if image.width > target_w:
            ratio = target_w / float(image.width)
            image = image.resize((target_w, max(1, int(image.height * ratio))), resample)
        tmp = thumb + ".tmp"
        image.save(tmp, "WEBP", quality=78, method=4)
    os.replace(tmp, thumb)
    try:
        _wst().register("thumb", os.path.basename(thumb), source, width)
    except Exception:
        pass
    return thumb


def _make_thumbnail(rel):
    return _make_thumbnail_from_source(_safe_source(rel), THUMB_WIDTH)


def _newest_preview(model_path):
    """同名预览图可能有多份（xxx.jpeg / xxx.preview.jpeg …），取最新的那张。

    以前按扩展名固定顺序取第一张，替换过封面后仍会命中旧图，
    表现就是刷新多少次都还是老图。

    另外基础模型页 / LoRA Manager 抓下来的封面是落在
    `.<模型名>_preview/preview_1.jpeg` 这种目录里的，只看同目录同名图的话，
    页面明明已经有封面，画廊这边还是「无预览」灰块。
    """
    stem, _ = os.path.splitext(model_path)
    best = None
    best_mtime = -1.0
    for ext in IMAGE_EXTS:
        for candidate in (stem + ext, stem + ".preview" + ext):
            try:
                mtime = os.path.getmtime(candidate)
            except OSError:
                continue
            if mtime > best_mtime:
                best = candidate
                best_mtime = mtime
    dirname = os.path.dirname(stem)
    base = os.path.basename(stem)
    # 目录里只要有图就算（这一整个目录就是给这个模型用的）；
    # magicloradate 那种共用目录必须按文件名前缀挑，否则会串到别的模型身上。
    for folder, prefix in (
        (os.path.join(dirname, "." + base + "_preview"), ""),
        (os.path.join(dirname, "magicloradate"), base),
    ):
        try:
            names = os.listdir(folder)
        except OSError:
            continue
        for name in names:
            if prefix and not name.startswith(prefix):
                continue
            if os.path.splitext(name)[1].lower() not in IMAGE_EXTS:
                continue
            candidate = os.path.join(folder, name)
            try:
                mtime = os.path.getmtime(candidate)
            except OSError:
                continue
            if mtime > best_mtime:
                best = candidate
                best_mtime = mtime
    return best


def _model_preview(rel):
    text = str(rel or "").replace("\\", "/").strip().lstrip("/")
    if not text or any(part in ("", ".", "..") for part in text.split("/")):
        raise ValueError("invalid file")
    if os.path.splitext(text)[1].lower() not in MODEL_EXTS:
        raise ValueError("not a model file")
    for category in folder_paths.folder_names_and_paths.keys():
        try:
            source = folder_paths.get_full_path(category, text)
        except Exception:
            continue
        if not source or not os.path.isfile(source):
            continue
        preview = _newest_preview(source)
        if not preview:
            raise ValueError("preview not found")
        return preview, "model:" + category + ":" + text
    raise ValueError("file not found")


def _scan_input_images():
    root = _input_root()
    found = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=True):
        dirnames[:] = [
            name for name in dirnames
            if not name.startswith(".") and name.lower() not in IGNORED_DIRS
        ]
        for name in filenames:
            if os.path.splitext(name)[1].lower() not in IMAGE_EXTS:
                continue
            found.append(os.path.relpath(os.path.join(dirpath, name), root))
    return found


def _filter_image_values(values, append_missing):
    if not isinstance(values, list):
        return values
    filtered = [value for value in values if isinstance(value, str) and _visible_rel(value)]
    if append_missing:
        keys = {os.path.normcase(os.path.normpath(value)) for value in filtered}
        for extra in _scan_input_images():
            key = os.path.normcase(os.path.normpath(extra))
            if key not in keys:
                filtered.append(extra)
                keys.add(key)
    return filtered


def _filter_input_types(result, append_missing):
    if not isinstance(result, dict):
        return result
    required = result.get("required")
    if not isinstance(required, dict):
        return result
    for name in ("image", "mask"):
        spec = required.get(name)
        if not isinstance(spec, (list, tuple)) or not spec:
            continue
        values = spec[0]
        if not isinstance(values, list):
            continue
        updated = list(spec)
        updated[0] = _filter_image_values(values, append_missing)
        required[name] = tuple(updated)
    return result


def _patch_node_class(cls, append_missing):
    if cls is None or getattr(cls, "__lyw_image_gallery_patched__", False):
        return
    descriptor = cls.__dict__.get("INPUT_TYPES")
    if descriptor is None:
        return

    @classmethod
    def wrapped(cls_, *args, **kwargs):
        if isinstance(descriptor, classmethod):
            result = descriptor.__func__(cls_, *args, **kwargs)
        else:
            result = descriptor(cls_, *args, **kwargs)
        return _filter_input_types(result, append_missing)

    wrapped.__lyw_image_gallery_patched__ = True
    cls.INPUT_TYPES = wrapped
    cls.__lyw_image_gallery_patched__ = True


def install_input_filter():
    try:
        import nodes
    except Exception:
        return
    for name in ("LoadImage", "LoadImageMask"):
        _patch_node_class(getattr(nodes, name, None), True)
    _patch_node_class(getattr(nodes, "LoadImageOutput", None), False)


def _serve_thumb(request, thumb):
    """缩略图响应：永久缓存 + ETag。

    正常打开菜单时浏览器完全不发请求；Ctrl+F5 强制刷新时会带 If-None-Match，
    这里回 304，图片本体不重传，所以强刷也是秒回、不闪。
    """
    try:
        name = os.path.basename(thumb)
        os.stat(thumb)
    except OSError:
        return web.Response(status=404, text="thumbnail missing")
    etag = '"%s"' % (name[:-5] if name.endswith(".webp") else name)
    headers = {
        "Cache-Control": "public, max-age=31536000, immutable",
        "ETag": etag,
    }
    if request.headers.get("If-None-Match") == etag:
        return web.Response(status=304, headers=headers)
    return web.FileResponse(thumb, headers=headers)


@PromptServer.instance.routes.get("/malora/image_gallery/thumbnail")
async def get_gallery_thumbnail(request):
    rel = request.query.get("file", "")
    try:
        thumb = _make_thumbnail(rel)
    except ValueError as error:
        status = 404 if str(error) == "file not found" else 400
        return web.Response(status=status, text=str(error))
    except Exception as error:
        return web.Response(status=500, text=str(error))
    return _serve_thumb(request, thumb)


@PromptServer.instance.routes.get("/malora/image_gallery/model_thumbnail")
async def get_model_thumbnail(request):
    rel = request.query.get("file", "")
    try:
        preview, _key = _model_preview(rel)
        thumb = _make_thumbnail_from_source(preview, THUMB_WIDTH)
    except ValueError as error:
        status = 404 if str(error) in ("file not found", "preview not found") else 400
        return web.Response(status=status, text=str(error))
    except Exception as error:
        return web.Response(status=500, text=str(error))
    return _serve_thumb(request, thumb)


_MODEL_INDEX = {"ts": 0.0, "map": {}}
_MODEL_INDEX_TTL = 30.0


def _model_index():
    """所有模型类别的「相对名 → 全路径」总索引，30 秒内复用。

    批量取图时一张一张遍历类别找文件太慢（146 张要上千次 stat），
    建好索引后每次查询都是字典命中。
    """
    now = time.time()
    cached = _MODEL_INDEX["map"]
    if cached and now - _MODEL_INDEX["ts"] < _MODEL_INDEX_TTL:
        return cached
    index = {}
    for category in list(folder_paths.folder_names_and_paths.keys()):
        if category in _SKIP_CATEGORIES:
            continue
        try:
            names = folder_paths.get_filename_list(category)
        except Exception:
            continue
        for name in names:
            # get_filename_list 在 Windows 上给的是 krea2\xxx.safetensors，
            # 前端传来的是同一种写法，但两边都可能出现正斜杠，统一成 / 再建索引
            key = str(name).replace("\\", "/")
            if key in index:
                continue
            try:
                full = folder_paths.get_full_path(category, name)
            except Exception:
                full = None
            if full and os.path.isfile(full):
                index[key] = full
    _MODEL_INDEX["map"] = index
    _MODEL_INDEX["ts"] = now
    return index


def _thumb_data_uri(rel):
    text = str(rel or "").strip().lstrip("/")
    if not text or os.path.splitext(text)[1].lower() not in MODEL_EXTS:
        return None
    key = text.replace("\\", "/")
    source = _model_index().get(key)
    if not source:
        return None
    preview = _newest_preview(source)
    if not preview:
        return None
    thumb = _make_thumbnail_from_source(preview, THUMB_WIDTH)
    with open(thumb, "rb") as handle:
        return "data:image/webp;base64," + base64.b64encode(handle.read()).decode("ascii")


@PromptServer.instance.routes.post("/malora/image_gallery/thumb_batch")
async def thumb_batch(request):
    """一次性把当前屏幕内的缩略图以 data URI 返回。

    逐张请求会卡在浏览器同域 6 并发上，排队就要几百毫秒；
    这里一个请求把一批图带回来（合计几百 KB），前端拿到即可上屏。
    生成阶段放到线程池并发跑：Pillow 的 resize/save 会释放 GIL，多核能真并行，
    一屏 30 张从约 1.1s（串行、还堵事件循环）降到 0.25s 左右。
    """
    try:
        data = await request.json()
    except Exception:
        data = {}
    names = (data or {}).get("files") if isinstance(data, dict) else None
    out = {}
    if isinstance(names, list):
        wanted = [str(name) for name in names[:400]]
        loop = asyncio.get_running_loop()
        pool = asyncio.Semaphore(10)

        async def one(name):
            async with pool:
                try:
                    return name, await loop.run_in_executor(None, _thumb_data_uri, name)
                except Exception:
                    return name, None

        for name, value in await asyncio.gather(*[one(name) for name in wanted]):
            out[name] = value
    return web.json_response(out)


@PromptServer.instance.routes.post("/malora/image_gallery/model_versions")
async def model_versions(request):
    """批量返回每个模型的缩略图版本（预览图修改时间）。

    前端把版本拼进缩略图 URL，缩略图响应头可以永久缓存；
    一旦换了封面或重装模型，版本变了 URL 就变，浏览器自然拉新的。
    没预览图的模型返回 None，前端直接显示占位、不再发请求。
    """
    try:
        data = await request.json()
    except Exception:
        data = {}
    names = (data or {}).get("files") if isinstance(data, dict) else None
    result = {}
    if isinstance(names, list):
        for name in names[:4000]:
            key = str(name)
            text = key.replace("\\", "/").strip().lstrip("/")
            result[key] = None
            if not text or os.path.splitext(text)[1].lower() not in MODEL_EXTS:
                continue
            source = None
            for category in folder_paths.folder_names_and_paths.keys():
                try:
                    full = folder_paths.get_full_path(category, text)
                except Exception:
                    full = None
                if full and os.path.isfile(full):
                    source = full
                    break
            if not source:
                continue
            preview = _newest_preview(source)
            if not preview:
                continue
            try:
                result[key] = int(os.path.getmtime(preview))
            except OSError:
                pass
    return web.json_response(result)


@PromptServer.instance.routes.post("/malora/image_gallery/delete")
async def delete_gallery_image(request):
    if not _origin_ok(request):
        print("⛔ [MA Loader] 拒绝跨站删除请求:", request.headers.get("Origin") or request.headers.get("Referer"))
        return web.json_response({"ok": False, "error": "拒绝跨站请求"}, status=403)
    try:
        data = json.loads(await request.text())
    except Exception:
        return web.json_response({"ok": False, "error": "invalid json"}, status=400)
    rel = data.get("file") if isinstance(data, dict) else None
    try:
        source = _safe_source(rel)
    except ValueError as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    try:
        thumb = _thumb_file(source, THUMB_WIDTH)
        if os.path.exists(thumb):
            os.remove(thumb)
        if send2trash is not None:
            send2trash(source)
        else:
            os.remove(source)
    except Exception as error:
        return web.json_response({"ok": False, "error": str(error)}, status=500)
    return web.json_response({"ok": True})


# ── 微型缩略图仓库：统计 / 同步生成 / 清理孤儿 ──────────────────────────

_WST_JOB = {"running": False, "made": 0, "skipped": 0, "missing": 0, "failed": 0,
            "total": 0, "started": 0.0, "finished": 0.0}


def _iter_model_files():
    for category in list(folder_paths.folder_names_and_paths.keys()):
        if category in _SKIP_CATEGORIES:
            continue
        try:
            names = folder_paths.get_filename_list(category)
        except Exception:
            continue
        for name in names:
            if os.path.splitext(str(name))[1].lower() in MODEL_EXTS:
                yield category, name


def _preview_of(full_path):
    return _newest_preview(full_path)


def _sync_thumbnails(width=THUMB_WIDTH, force=False):
    job = _WST_JOB
    job.update({"running": True, "made": 0, "skipped": 0, "missing": 0, "failed": 0,
                "total": 0, "started": time.time(), "finished": 0.0})
    try:
        wst = _wst()
        wst.gc()
        for category, name in _iter_model_files():
            job["total"] += 1
            try:
                full = folder_paths.get_full_path(category, name)
            except Exception:
                full = None
            if not full or not os.path.isfile(full):
                continue
            preview = _preview_of(full)
            if not preview:
                job["missing"] += 1
                continue
            target = _thumb_file(preview, width)
            if os.path.isfile(target) and not force:
                job["skipped"] += 1
                try:
                    wst.register("thumb", os.path.basename(target), preview, width)
                except Exception:
                    pass
                continue
            try:
                _make_thumbnail_from_source(preview, width)
                job["made"] += 1
            except Exception:
                job["failed"] += 1
        wst.flush("thumb")
    finally:
        job["running"] = False
        job["finished"] = time.time()
    return dict(job)


def _start_sync(width=THUMB_WIDTH, force=False):
    if _WST_JOB.get("running"):
        return False
    thread = threading.Thread(target=lambda: _sync_thumbnails(width, force), daemon=True)
    thread.start()
    return True


@PromptServer.instance.routes.get("/malora/wst/stats")
async def wst_stats(request):
    try:
        stats = _wst().stats()
        stats["job"] = dict(_WST_JOB)
        return web.json_response(stats)
    except Exception as error:
        return web.json_response({"ok": False, "error": str(error)}, status=500)


@PromptServer.instance.routes.post("/malora/wst/sync")
async def wst_sync(request):
    try:
        data = await request.json()
    except Exception:
        data = {}
    force = bool((data or {}).get("force")) if isinstance(data, dict) else False
    width = THUMB_WIDTH
    if isinstance(data, dict):
        try:
            width = max(32, min(512, int(data.get("width") or THUMB_WIDTH)))
        except (TypeError, ValueError):
            width = THUMB_WIDTH
    if not _start_sync(width, force):
        return web.json_response({"ok": False, "error": "busy", "job": dict(_WST_JOB)}, status=409)
    return web.json_response({"ok": True, "job": dict(_WST_JOB)})


@PromptServer.instance.routes.post("/malora/wst/gc")
async def wst_gc(request):
    try:
        removed = _wst().gc()
        return web.json_response({"ok": True, "removed": removed, "stats": _wst().stats()})
    except Exception as error:
        return web.json_response({"ok": False, "error": str(error)}, status=500)


def _wst_housekeeping():
    """只在启动时检查一遍：清掉源模型已删掉的孤儿缩略图，补全缺失的。"""
    try:
        _wst().gc()
        _sync_thumbnails()
    except Exception as error:
        print(f"⚠️ wst 缩略图启动检查失败: {error}")


install_input_filter()
_timer = threading.Timer(12.0, _wst_housekeeping)
_timer.daemon = True
_timer.start()


