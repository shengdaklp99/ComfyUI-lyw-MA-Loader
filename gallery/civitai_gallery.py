import server
from aiohttp import web
import aiohttp
import os
import json
import torch
import numpy as np
from PIL import Image
import io
import urllib.request
import urllib.parse
import re
import time
import folder_paths
import asyncio
import urllib.parse

try:
    from .shared.image_cache import get_or_fetch as _cached_image_fetch, get_ttl_sec as _image_cache_get_ttl_sec, CACHE_TTL
except ImportError:
    try:
        from shared.image_cache import get_or_fetch as _cached_image_fetch, get_ttl_sec as _image_cache_get_ttl_sec, CACHE_TTL
    except ImportError:
        _cached_image_fetch = None
        _image_cache_get_ttl_sec = None
        CACHE_TTL = 86400

# 「历史」存储（每个画廊节点各自一份）
try:
    from .shared.history_store import (
        record as _history_record,
        get as _history_get,
        get_recent as _history_get_recent,
    )
except ImportError:
    try:
        from shared.history_store import (
            record as _history_record,
            get as _history_get,
            get_recent as _history_get_recent,
        )
    except ImportError:
        _history_record = None
        _history_get = None
        _history_get_recent = None

download_tasks = {}
_active_downloads = set()   # 正在下载的目标文件路径：同一个文件不允许并发下载

# --- 出网代理：image.civitai.com 在国内必须走系统代理，服务端默认不读 Windows 代理设置，
#     这里手动解析一次（环境变量优先，其次注册表 ProxyEnable/ProxyServer），
#     并复用同一个 ClientSession，省掉每张图重新握手的 2~3 秒。---
_PROXY_URL = None
_PROXY_RESOLVED = False
_SHARED_SESSION = None
_SHARED_SESSION_LIMIT = None


def _resolve_proxy():
    global _PROXY_URL, _PROXY_RESOLVED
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
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings") as k:
                enabled, _ = winreg.QueryValueEx(k, "ProxyEnable")
                server, _ = winreg.QueryValueEx(k, "ProxyServer")
            if enabled and server:
                server = server.split(";")[0]
                if "=" in server:                      # http=127.0.0.1:7897;https=...
                    server = server.split("=", 1)[1]
                if not server.startswith(("http://", "https://")):
                    server = "http://" + server
                _PROXY_URL = server
        except Exception:
            _PROXY_URL = None
    return _PROXY_URL


def _session():
    """共享 HTTP 会话；图片并发数改了就重建会话（connector.limit 创建后不可改）。"""
    global _SHARED_SESSION, _SHARED_SESSION_LIMIT
    try:
        limit = get_image_concurrency()
    except Exception:
        limit = 32
    if _SHARED_SESSION is None or _SHARED_SESSION.closed or _SHARED_SESSION_LIMIT != limit:
        old = _SHARED_SESSION
        _SHARED_SESSION = aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=30, connect=10),
            connector=aiohttp.TCPConnector(limit=limit, ttl_dns_cache=300),
        )
        _SHARED_SESSION_LIMIT = limit
        # 旧会话异步关闭，不阻塞当前请求
        if old is not None and not old.closed:
            try:
                asyncio.get_event_loop().create_task(old.close())
            except Exception:
                pass
    return _SHARED_SESSION


# --- 列表接口缓存：按完整 query 做 key，TTL 内直接回内存；同 key 并发只放一个协程
#     打上游（单飞），其余等待。解决"每次切回/刷新都重写上游、慢且被重试放大"。 ---
LIST_CACHE_TTL = int(os.environ.get("LYW_CIV_LIST_TTL", "600"))  # 10 分钟
_list_cache = {}                 # key -> (ts, data)
_list_locks = {}                 # key -> asyncio.Lock
_list_locks_guard = None
LIST_CACHE_MAX = 128


async def _list_lock(key):
    global _list_locks_guard
    if _list_locks_guard is None:
        _list_locks_guard = asyncio.Lock()
    async with _list_locks_guard:
        lk = _list_locks.get(key)
        if lk is None:
            lk = asyncio.Lock()
            _list_locks[key] = lk
        return lk


def _list_key(domain, params):
    try:
        q = urllib.parse.urlencode(sorted((k, str(v)) for k, v in params.items()))
    except Exception:
        q = repr(sorted(params.items()))
    return f"{domain}|{q}"


def _has_workflow(item):
    """图片是否带可加载的 ComfyUI 工作流。

    判定与前端 🎁 按钮保持一致：Civitai 的 meta.comfy 非空即认为有工作流。
    """
    if not isinstance(item, dict):
        return False
    meta = item.get("meta")
    if not isinstance(meta, dict):
        return False
    comfy = meta.get("comfy")
    return comfy is not None and comfy != "" and comfy != {}


def _trim_list_cache():
    if len(_list_cache) <= LIST_CACHE_MAX:
        return
    now = time.time()
    for k in [k for k, (ts, _) in _list_cache.items() if now - ts > LIST_CACHE_TTL]:
        _list_cache.pop(k, None)
    while len(_list_cache) > LIST_CACHE_MAX:
        _list_cache.pop(next(iter(_list_cache)), None)


# --- 首屏缩略图预热：与 D 站一致，列表一返回就把这一页灌进共享磁盘缓存。 ---
PREWARM_MAX_ITEMS = int(os.environ.get("LYW_CIV_PREWARM_ITEMS", "24"))
_civ_prewarm_tasks = set()


async def _fetch_civit_thumb(u):
    """预热与 image_proxy 共用同一条取图路径，保证写进缓存的字节完全一致。"""
    headers = {"User-Agent": "Mozilla/5.0", "Accept": "image/webp,image/*,*/*"}
    proxy = _resolve_proxy()
    session = _session()
    try:
        async with session.get(u, headers=headers, proxy=proxy) as resp:
            if resp.status != 200:
                raise RuntimeError(f"upstream {resp.status}")
            return await resp.read(), resp.headers.get("Content-Type", "image/webp")
    except Exception:
        if proxy:
            async with session.get(u, headers=headers) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"upstream {resp.status}")
                return await resp.read(), resp.headers.get("Content-Type", "image/webp")
        raise


def _prewarm_civit_thumbs(urls, width=None):
    if _cached_image_fetch is None or not urls:
        return
    if not width:
        # 通用「缩略图尺寸」：跟 D 站同一份 ui_settings（thumb_width，默认 200）
        try:
            from .danbooru_gallery.danbooru_gallery import _get_thumb_width
            width = _get_thumb_width()
        except Exception:
            width = 200

    async def _run():
        async def _one(u):
            try:
                # CDN 的 original=true/宽高改写由 image_proxy 侧负责；这里用同样
                # 的 200px 归一化地址，确保写进的 key 与浏览器取图一致。
                inner = u
                try:
                    from urllib.parse import urlparse
                    if urlparse(inner).hostname in ("image.civitai.com", "image.civitai.work"):
                        import re as _re
                        inner = _re.sub(r"/original=(?:true|false)/", f"/width={width}/", inner)
                        inner = _re.sub(r"/width=\d+/", f"/width={width}/", inner)
                except Exception:
                    pass
                resize = "/anim=" not in inner and "orchestration.civitai.com" not in inner
                await _cached_image_fetch(inner, width, _fetch_civit_thumb, resize=resize)
            except Exception:
                pass
        await asyncio.gather(*[_one(u) for u in urls])

    try:
        task = asyncio.ensure_future(_run())
        _civ_prewarm_tasks.add(task)
        task.add_done_callback(_civ_prewarm_tasks.discard)
    except Exception as e:
        print(f"CivitaiGallery: 预热调度失败: {e}")


NODE_DIR = os.path.dirname(os.path.abspath(__file__))
UI_STATE_FILE = os.path.join(NODE_DIR, "civitai_ui_state.json")
FAVORITES_FILE = os.path.join(NODE_DIR, "civitai_favorites.json")
CONFIG_FILE = os.path.join(NODE_DIR, "config.json")

def _load_json_file(path, label):
    """读 JSON 文件；不存在返回 {}。内容损坏时把文件改名成 .corrupt-* 保留现场并返回 {}。
    以前解析失败也静默返回 {}，下一次保存就会用“空数据”把好文件覆盖掉。"""
    if not os.path.exists(path): return {}
    try:
        with open(path, 'r', encoding='utf-8') as f: return json.load(f)
    except (json.JSONDecodeError, UnicodeDecodeError) as e:
        broken = f"{path}.corrupt-{time.strftime('%Y%m%d-%H%M%S')}"
        try:
            os.replace(path, broken)
        except OSError:
            pass
        print(f"CivitaiGallery: {label} 文件损坏，已改名保留为 {os.path.basename(broken)}: {e}")
        return {}
    except Exception as e:
        print(f"CivitaiGallery: 读取 {label} 失败: {e}")
        return {}

def _save_json_file(path, data, label):
    """原子写：先写临时文件再替换，写到一半被打断也不会留下空文件/半截文件。"""
    tmp = path + ".tmp"
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, indent=4, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception as e:
        try:
            if os.path.exists(tmp): os.remove(tmp)
        except OSError:
            pass
        print(f"CivitaiGallery: Error saving {label}: {e}")

def load_config():
    cfg = _load_json_file(CONFIG_FILE, "config")
    # 与 MA-Loader 共用同一份 Civitai API Key（一处填写，两边同步生效）
    try:
        from ..utils import load_shared_civitai_api_key
        shared_key = load_shared_civitai_api_key()
        cfg["civitai_api_key"] = shared_key or ""
    except Exception:
        pass
    # 都没配 API Key 时，继续兼容自动复用 LoRA-Manager 已保存的 Civitai Key
    try:
        if not str(cfg.get("civitai_api_key") or "").strip():
            lm_path = os.path.join(os.environ.get("LOCALAPPDATA", ""), "ComfyUI-LoRA-Manager", "settings.json")
            if lm_path and os.path.isfile(lm_path):
                with open(lm_path, "r", encoding="utf-8") as f:
                    lm = json.load(f)
                k = str((lm or {}).get("civitai_api_key") or "").strip()
                if k:
                    cfg["civitai_api_key"] = k
    except Exception:
        pass
    return cfg

def save_config(data):
    try:
        if isinstance(data, dict) and "civitai_api_key" in data:
            from ..utils import save_shared_civitai_api_key
            save_shared_civitai_api_key(data.get("civitai_api_key") or "")
    except Exception:
        pass
    _save_json_file(CONFIG_FILE, data, "config")

# --- 预加载设置：界面「预加载」分区可改，存 config.json，动态读取即时生效 ---
def get_prewarm_count():
    """后台预热张数（0=关闭）。环境变量是兜底默认，界面值覆盖。"""
    try:
        v = int(load_config().get("prewarm_count", PREWARM_MAX_ITEMS))
    except Exception:
        v = PREWARM_MAX_ITEMS
    return min(120, max(0, v))

def get_image_concurrency():
    """图片代理并发数（2~64）。环境变量/默认值是兜底，界面值覆盖。"""
    try:
        v = int(load_config().get("image_concurrency", 32))
    except Exception:
        v = 32
    return min(64, max(2, v))

def load_ui_state():
    return _load_json_file(UI_STATE_FILE, "ui state")

def save_ui_state(data):
    _save_json_file(UI_STATE_FILE, data, "ui state")

def load_favorites():
    return _load_json_file(FAVORITES_FILE, "favorites")

def save_favorites(data):
    _save_json_file(FAVORITES_FILE, data, "favorites")

# --- 收藏入库时校正作者名 ---------------------------------------------------
# 卡片上的 username 来自列表接口，镜像站 / 旧缓存 / 别的面板塞进来的条目可能带错名，
# 一旦存进收藏，作者筛选（按 username 精确匹配）就会搜不到任何东西。
# 这里在入库前按 postId 反查一次真实上传者，只改 username，拿不到就原样保留。
POST_USER_TTL = 900
_post_user_cache = {}


async def _post_user_map(post_id):
    """postId -> {imageId: username}；带 TTL 缓存，失败返回 None。"""
    key = str(post_id or "").strip()
    if not key:
        return None
    hit = _post_user_cache.get(key)
    if hit and (time.time() - hit[0]) < POST_USER_TTL:
        return hit[1]
    headers = {"User-Agent": "Mozilla/5.0"}
    proxy = _resolve_proxy()
    # 网络不通时最多等一次连接超时（3s），别让“收藏”按钮卡十几秒
    timeout = aiohttp.ClientTimeout(total=6, connect=3)
    for dom in ("civitai.com", "civitai.red"):
        try:
            async with _session().get(
                f"https://{dom}/api/v1/images",
                params={"postId": key, "limit": 50, "nsfw": "X"},
                headers=headers, proxy=proxy, timeout=timeout,
            ) as resp:
                if resp.status != 200:
                    continue
                data = await resp.json()
            items = data.get("items") or []
            m = {str(it.get("id")): (it.get("username") or "") for it in items if isinstance(it, dict)}
            _post_user_cache[key] = (time.time(), m)
            if len(_post_user_cache) > 256:
                for k in list(_post_user_cache.keys())[:64]:
                    _post_user_cache.pop(k, None)
            return m
        except Exception:
            # 连不上就直接放弃（换域名也只会在同一网络上再超时一次），保留原名
            break
    return None


async def fix_favorite_username(item):
    """收藏入库前把 username 校正成真实上传者；任何失败都保持原值，不影响收藏。"""
    try:
        post_id = str(item.get("postId") or "").strip()
        if not post_id:
            return
        users = await _post_user_map(post_id)
        real = (users or {}).get(str(item.get("id") or ""))
        if real and real != item.get("username"):
            print(f"CivitaiGallery: 收藏 {item.get('id')} 作者名校正 {item.get('username')} -> {real}")
            item["username"] = real
    except Exception as e:
        print(f"CivitaiGallery: 收藏作者名校正跳过: {e}")

def favorites_version():
    """收藏文件的轻量版本号（mtime_ns + 文件大小）。

    收藏只要有任何增删改，写盘后 mtime/大小必变。前端拿它当缓存钥匙：
    版本没变才命中本地收藏缓存，变了就自动失效、重新拉取。
    文件不存在时给固定值，保证“空收藏”也能稳定命中。
    """
    try:
        st = os.stat(FAVORITES_FILE)
        return f"{st.st_mtime_ns:x}-{st.st_size:x}"
    except OSError:
        return "0-0"

ALLOWED_CIVITAI_DOMAINS = {"civitai.com", "civitai.red"}

def resolve_domain(domain=None, international_version=False):
    if domain in ALLOWED_CIVITAI_DOMAINS:
        return domain
    return "civitai.red"


def _is_civitai_https_url(url):
    """Only allow HTTPS URLs on official Civitai domains (and their subdomains)."""
    try:
        parsed = urllib.parse.urlparse(str(url or ""))
        if parsed.scheme != "https":
            return False
        host = (parsed.hostname or "").lower()
        if not host or parsed.username or parsed.password:
            return False
        return any(host == d or host.endswith("." + d) for d in ("civitai.com", "civitai.red"))
    except Exception:
        return False

def get_full_filename_list(folder_key):
    file_list = []
    for folder_path in folder_paths.get_folder_paths(folder_key):
        if os.path.exists(folder_path):
            for root, dirs, files in os.walk(folder_path, followlinks=True):
                for file in files:
                    file_list.append(file)
    return list(set(file_list))

class SuperCivitaiGalleryNode:
    @classmethod
    def IS_CHANGED(cls, selection_data, **kwargs):
        return selection_data

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "selection_data": ("STRING", {"default": "{}", "multiline": True, "forceInput": True}),
                "civitai_gallery_unique_id_widget": ("STRING", {"default": "", "multiline": False}),
            },
        }

    RETURN_TYPES = ("STRING", "IMAGE",)
    RETURN_NAMES = ("positive_prompt", "image",)
    FUNCTION = "get_selected_data"
    CATEGORY = "📜Asset Gallery/Civitai"

    def get_selected_data(self, unique_id, civitai_gallery_unique_id_widget="", selection_data="{}"):
        try:
            node_selection = json.loads(selection_data)
        except:
            node_selection = {}
        item_data = node_selection.get("item", {})
        should_download = node_selection.get("download_image", False)
        meta = item_data.get("meta", {}) if item_data else {}
        pos_prompt = meta.get("prompt", "") if meta else ""
        image_url = item_data.get("url", "") if item_data else ""
        tensor = torch.zeros(1, 1, 1, 3)
        # 每张被选中的图都记进「历史」（按时间倒序、同图去重）。
        # 以前只有 image 输出连线（should_download）才记，导致只用了 positive_prompt
        # 或没接输出的工作流在「历史」里一张图都看不到。
        if item_data:
            try:
                if _history_record:
                    _history_record(NODE_DIR, "civitai", item_data, max_items=_civitai_history_limit())
            except Exception as e:
                print(f"CivitaiGallery: 写历史失败 {e}")
        if should_download and image_url:
            print("SuperCivitaiGalleryNode: Frontend reports image output is connected. Starting download.")
            try:
                req = urllib.request.Request(image_url, headers={'User-Agent': 'Mozilla/5.0'})
                with urllib.request.urlopen(req, timeout=30) as response:
                    img_data = response.read()
                img = Image.open(io.BytesIO(img_data)).convert("RGB")
                img_array = np.array(img).astype(np.float32) / 255.0
                tensor = torch.from_numpy(img_array)[None,]
            except Exception as e:
                print(f"CivitaiGallery: Failed to download or process image from {image_url}. Error: {e}")
        elif should_download:
            print("SuperCivitaiGalleryNode: Image output connected, but no URL was selected or found.")
        return (pos_prompt, tensor,)

prompt_server = server.PromptServer.instance

def _civitai_history_limit():
    """历史缓存张数：跟统一设置 ui_settings 的 cache_history_count 走（默认 100）。"""
    try:
        from .danbooru_gallery.danbooru_gallery import _get_history_limit
        return _get_history_limit()
    except Exception:
        return 100

@prompt_server.routes.get("/super_civitai_gallery/get_history")
async def get_civitai_history(request):
    """某个画廊节点的「历史」：只返回该节点自己运行时加载过的图，按时间倒序，最多 100 条。"""
    try:
        node_key = (request.query.get('gallery_id') or '').strip()
        limit = request.query.get('limit', None)
        if limit is None or str(limit).strip() == '':
            limit = _civitai_history_limit()
        else:
            try:
                limit = min(5000, max(1, int(limit)))
            except Exception:
                limit = _civitai_history_limit()
        if not _history_get:
            return web.json_response({"items": [], "error": "history store unavailable"})
        return web.json_response({"items": _history_get(NODE_DIR, "civitai", limit)})
    except Exception as e:
        return web.json_response({"items": [], "error": str(e)}, status=500)


# ---- 分级三档 ---------------------------------------------------------------
# 前端「分级」下拉只有三项，每项是 Civitai 5 个 browsing level 的组合：
#   全部 = PG + PG-13 + R + X + XXX   (位掩码 31)
#   安全 = PG + PG-13                (位掩码 3)
#   限制 = R + X + XXX               (位掩码 28)
# browsingLevel 位：1=PG(None)、2=PG-13(Soft)、4=R(Mature)、8=X、16=XXX。
_CIV_NSFW_MODES = {
    'all':        {'cap': 'X',    'level': 31, 'adult_only': False},
    'safe':       {'cap': 'Soft', 'level': 3,  'adult_only': False},
    'restricted': {'cap': 'X',    'level': 28, 'adult_only': True},
}
# 旧值（老工作流 / 老 ui_state / 中文文案 / 直接被手改成枚举的请求）归到新三档
_CIV_NSFW_ALIASES = {
    'all': 'all', '全部': 'all', '全部 (all)': 'all',
    'safe': 'safe', '安全': 'safe',
    'restricted': 'restricted', '限制': 'restricted',
    'none': 'safe', 'soft': 'safe', 'pg': 'safe', 'pg-13': 'safe', 'pg13': 'safe',
    'mature': 'restricted', 'explicit': 'restricted', 'r': 'restricted',
    'x': 'all', 'xxx': 'all', 'blocked': 'safe',
    '软色情': 'safe', '无限制': 'all', '无限制模式': 'all', '色情': 'restricted', '色情模式': 'restricted',
}


def _civ_item_adult(item):
    """这张图是不是成人级（R / X / XXX）。browsingLevel 位掩码优先，退回 nsfwLevel 字符串。"""
    if not isinstance(item, dict):
        return False
    lvl = item.get('browsingLevel')
    if isinstance(lvl, int) and not isinstance(lvl, bool):
        return (lvl & 28) != 0
    s = str(item.get('nsfwLevel', '')).strip().lower()
    return s in ('mature', 'r', 'x', 'xxx')


def _civ_flatten_meta(item):
    """imageId 补水接口返回的 meta 是 {id, meta:{...}} 两层，普通列表是平的；统一成平的那层。"""
    try:
        if isinstance(item, dict):
            m = item.get("meta")
            if isinstance(m, dict) and "prompt" not in m and isinstance(m.get("meta"), dict):
                item["meta"] = m["meta"]
    except Exception:
        pass
    return item


def _civ_fallback_item_from_hit(hit):
    """补水失败时，用语义搜索命中条目兜底构造一个标准 item（无 prompt）。"""
    if not isinstance(hit, dict):
        return None
    uid = hit.get("url") or ""
    name = hit.get("name") or ""
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else "jpeg"
    if ext == "jpg":
        ext = "jpeg"
    url = (f"https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/{uid}/original=true/{uid}.{ext}"
           if uid else "")
    user = hit.get("user") or {}
    return {
        "id": hit.get("id"),
        "url": url,
        "width": hit.get("width"),
        "height": hit.get("height"),
        "nsfwLevel": hit.get("nsfwLevel"),
        "browsingLevel": hit.get("nsfwLevel"),
        "type": hit.get("type") or "image",
        "postId": hit.get("postId"),
        "username": user.get("username") or "",
        "meta": {"prompt": ""},
    }


async def _civitai_search_images(query, limit, browsing_level, adult_only, cursor, nsfw_cap,
                                 base_domain, tags_query=None, username=None, base_models=None,
                                 workflow_only=False, sort="relevance"):
    """Civitai 文本图片搜索（分级完整、能出成人）：
       主路径：/api/v1/models?query=<文本> 官方 Meilisearch 全文搜索 -> 拿相关 modelVersionId
               -> /api/v1/images?modelVersionId=<id>&browsingLevel=<档> 取图（普通接口完整支持分级）。
       相关性比语义搜索好（模型名/描述直接匹配搜索词），且不受语义搜索 SFW-only 限制。
       兜底：models 无结果时退回网站同款 semanticImageSearch（仅 SFW）。
       返回与普通列表相同的 {items, metadata:{nextCursor}} 结构。"""
    proxy = _resolve_proxy()
    session = _session()
    ua = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
          "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36")
    images_url = f"https://{base_domain}/api/v1/images"
    models_url = f"https://{base_domain}/api/v1/models"
    api_key = (load_config().get("civitai_api_key") or "")
    api_hdr = {"User-Agent": ua}
    if api_key:
        api_hdr["Authorization"] = f"Bearer {api_key}"

    # ---------- 主路径：models 全文搜索 -> modelVersionId -> images（分级完整）----------
    # 翻页游标格式："mvid:模型序号|上游游标"。
    # 续翻时会重新查一次 models 拿到完整模型列表（保证模型序号仍对得上），
    # 再按序号定位到对应模型继续翻；模型该翻完了就顺延到下一个模型。
    limit_n = min(max(20, int(limit or 24)), 60)
    # 注意：热门排序（Most Reactions/Collected/Comments）上游不给游标（翻页会重复同一批），
    # 只有 Newest 支持游标翻页。搜索时若用户选了热门排序，为了能翻页，这里改用 Newest 取图。
    sort_ok = sort if sort in ("Most Reactions", "Most Collected", "Most Comments", "Newest") else "Most Reactions"
    if sort_ok != "Newest":
        sort_ok = "Newest"

    model_version_ids = []
    page_cursor = None
    page_model_idx = 0
    if cursor:
        try:
            head, _, tail = str(cursor).partition("|")
            mvid_part, _, idx_part = head.partition(":")
            page_model_idx = int(idx_part)
            page_cursor = tail or None
            model_version_ids = [mvid_part]   # 占位：下面会重新拉完整列表
        except (TypeError, ValueError):
            page_cursor = None

    if not tags_query:
        try:
            async with session.get(models_url, params={"query": query, "limit": 6},
                                   headers=api_hdr, proxy=proxy,
                                   timeout=aiohttp.ClientTimeout(total=25)) as resp:
                if resp.status == 200:
                    mj = await resp.json(content_type=None)
                    found = []
                    for m in (mj.get("items") or [])[:6]:
                        for v in (m.get("modelVersions") or [])[:1]:
                            vid = v.get("id") if isinstance(v, dict) else None
                            if vid is not None:
                                found.append(vid)
                    if found:
                        model_version_ids = found
                    elif page_cursor is None:
                        model_version_ids = []
        except Exception as e:
            print(f"CivitaiGallery: models text search failed: {e}")

    if model_version_ids:
        all_items = []
        next_cursor = None
        if page_cursor is not None:
            # 续翻：先翻当前模型；它没内容了就顺延到下一个模型的第一页
            targets = []
            start_idx = max(0, min(page_model_idx, len(model_version_ids) - 1))
            for j in range(start_idx, len(model_version_ids)):
                targets.append((j, model_version_ids[j], page_cursor if j == start_idx else None))
        else:
            # 首屏：取前 3 个相关模型的第一页
            targets = [(i, vid, None) for i, vid in enumerate(model_version_ids[:3])]
        for idx, vid, cur in targets:
            params = {
                "modelVersionId": vid,
                "nsfw": nsfw_cap or "X",
                "browsingLevel": int(browsing_level),
                "limit": limit_n,
                "sort": sort_ok,
                "period": "AllTime",
                "withMeta": "true",
            }
            if cur:
                params["cursor"] = cur
            try:
                async with session.get(images_url, params=params, headers=api_hdr, proxy=proxy,
                                       timeout=aiohttp.ClientTimeout(total=25)) as r:
                    if r.status == 200:
                        jd = await r.json(content_type=None)
                        meta = jd.get("metadata") or {}
                        nc = meta.get("nextCursor")
                        for it in (jd.get("items") or []):
                            _civ_flatten_meta(it)
                            all_items.append(it)
                        # 续翻：把上游游标带给前端
                        # 首屏：取「第一个」有游标的模型的游标（它的第一页刚取过，续翻才是下一页），
                        #        不能用最后一个模型的（那一页也已经取过，续翻会拿到空）。
                        if nc:
                            if page_cursor is not None or next_cursor is None:
                                next_cursor = f"{vid}:{idx}|{nc}"
            except Exception as e:
                print(f"CivitaiGallery: images by modelVersionId failed: {e}")
        if workflow_only:
            all_items = [it for it in all_items if _has_workflow(it)]
        if adult_only:
            all_items = [it for it in all_items if _civ_item_adult(it)]
        seen = set(); uniq = []
        for it in all_items:
            iid = it.get("id")
            if iid is not None and iid in seen:
                continue
            if iid is not None:
                seen.add(iid)
            uniq.append(it)
        if uniq:
            try:
                prewarm_count = get_prewarm_count()
                if prewarm_count > 0:
                    thumbs = [it.get("url") for it in uniq[:prewarm_count]
                              if isinstance(it.get("url"), str) and it.get("url", "").startswith("http")]
                    if thumbs:
                        _prewarm_civit_thumbs(thumbs)
            except Exception:
                pass
            # 真实游标："mvid:idx|上游游标"，前端原样回传即可续翻
            return {"items": uniq, "metadata": {"nextCursor": next_cursor}}

    # ---------- 兜底：语义搜索（仅 SFW，未登录时 browsingLevel 无效）----------
    hdr = {
        "User-Agent": ua, "Accept": "application/json, text/plain, */*",
        "x-client": "web", "x-client-date": str(int(time.time() * 1000)),
        "x-client-version": "5.1.674", "x-page-route": "/images",
        "Referer": f"https://{base_domain}/images?query={urllib.parse.quote(str(query))}",
        "Origin": f"https://{base_domain}",
    }
    search_limit = min(max(10, int(limit or 24)), 24)
    sem_in = {"query": query, "limit": search_limit, "types": ["image"],
              "browsingLevel": int(browsing_level), "direction": "forward"}
    if cursor:
        try: sem_in["cursor"] = int(cursor)
        except (TypeError, ValueError): sem_in["cursor"] = cursor
    if tags_query and str(tags_query).strip().isdigit():
        sem_in["tagIds"] = [int(str(tags_query).strip())]
    if username:
        sem_in["usernames"] = [username]
    if base_models:
        bl = [x.strip() for x in str(base_models).split(",") if x.strip()]
        if bl: sem_in["baseModels"] = bl
    if str(sort).strip().lower() == "newest":
        sem_in["sort"] = "newest"

    inp = urllib.parse.quote(json.dumps({"json": sem_in}, separators=(",", ":")))
    trpc_url = f"https://{base_domain}/api/trpc/semanticImageSearch.search?input={inp}"
    try:
        async with session.get(trpc_url, headers=hdr, proxy=proxy,
                               timeout=aiohttp.ClientTimeout(total=25)) as resp:
            if resp.status != 200:
                return {"items": [], "metadata": {"nextCursor": None}}
            raw = await resp.json(content_type=None)
    except Exception as e:
        print(f"CivitaiGallery: semantic search failed: {e}")
        return {"items": [], "metadata": {"nextCursor": None}}

    js = (((raw or {}).get("result") or {}).get("data") or {}).get("json") or {}
    hits = js.get("items") or []
    next_cursor = js.get("nextCursor")
    if not hits:
        return {"items": [], "metadata": {"nextCursor": None}}

    sem = asyncio.Semaphore(6)
    async def _hydrate(hit):
        hid = hit.get("id") if isinstance(hit, dict) else None
        if hid is None: return None
        try:
            async with sem:
                async with session.get(images_url, params={"imageId": hid, "withMeta": "true",
                                       "nsfw": nsfw_cap or "X", "browsingLevel": int(browsing_level)},
                                       headers={"User-Agent": ua}, proxy=proxy,
                                       timeout=aiohttp.ClientTimeout(total=20)) as r:
                    if r.status != 200: return _civ_fallback_item_from_hit(hit)
                    jd = await r.json(content_type=None)
            its = (jd or {}).get("items") or []
            return _civ_flatten_meta(its[0]) if its else _civ_fallback_item_from_hit(hit)
        except Exception:
            return _civ_fallback_item_from_hit(hit)

    hydrated = await asyncio.gather(*[_hydrate(h) for h in hits])
    items = [it for it in hydrated if isinstance(it, dict)]
    if workflow_only:
        items = [it for it in items if _has_workflow(it)]
    if adult_only:
        items = [it for it in items if _civ_item_adult(it)]
    try:
        prewarm_count = get_prewarm_count()
        if prewarm_count > 0 and items:
            thumbs = [it.get("url") for it in items[:prewarm_count]
                      if isinstance(it.get("url"), str) and it.get("url", "").startswith("http")]
            if thumbs: _prewarm_civit_thumbs(thumbs)
    except Exception:
        pass
    return {"items": items, "metadata": {"nextCursor": next_cursor}}


@prompt_server.routes.get("/super_civitai_gallery/images")
async def get_civitai_images(request):
    # 三档见上方 _CIV_NSFW_MODES；老值由 _CIV_NSFW_ALIASES 归一
    raw_nsfw = (request.query.get('nsfw') or 'safe').strip()
    mode = _CIV_NSFW_ALIASES.get(raw_nsfw.lower()) or _CIV_NSFW_ALIASES.get(raw_nsfw) or 'safe'
    conf = _CIV_NSFW_MODES[mode]
    nsfw = conf['cap']                    # 上游 'nsfw' 只是上限，不选档（nsfw=X 也会回 PG）
    browsing_level = conf['level']
    adult_only = conf['adult_only']       # 限制档：上游按 28 位取，本地再兜一层
    sort = request.query.get('sort', 'Most Reactions')
    period = request.query.get('period', 'Day')
    # 前端偶尔会直接把中文选项文案当参数发过来，Civitai 只认英文枚举，这里兜一层
    _SORT_ZH = {
        '最多反应': 'Most Reactions', '最多收藏': 'Most Collected', '最多评论': 'Most Comments',
        '最多下载': 'Most Downloaded', '最新': 'Newest', '最旧': 'Oldest', '随机': 'Random',
    }
    _PERIOD_ZH = {
        '今天': 'Day', '一天': 'Day', '一周': 'Week', '近一周': 'Week',
        '一月': 'Month', '最近一月': 'Month', '近一月': 'Month',
        '一年': 'Year', '所有时间': 'AllTime', '全部时间': 'AllTime',
    }
    sort = _SORT_ZH.get(sort.strip(), sort)
    period = _PERIOD_ZH.get(period.strip(), period)
    if not all(ord(c) < 128 for c in sort):
        sort = 'Most Reactions'
    if not all(ord(c) < 128 for c in period):
        period = 'Day'
    username = request.query.get('username', '')
    # Civitai 校验 username 只能是 [A-Za-z0-9_]，其余字符会 400 → 这里先洗掉
    if username:
        import re as _re
        _clean_user = _re.sub(r'[^A-Za-z0-9_]', '', username.strip())
        username = _clean_user
    international_version = request.query.get('international_version', 'false').lower() in ['true', '1']
    domain = request.query.get('domain', None)
    cursor = request.query.get('cursor', None)
    tags_query = request.query.get('tags', None)
    model_id = request.query.get('modelId', None)
    model_version_id = request.query.get('modelVersionId', None)
    base_models = request.query.get('baseModels', None)
    # 前端「工作流」开关：只显示带可加载 ComfyUI 工作流的图。
    # civitai.com 原生支持 tool=ComfyUI（服务端精确筛，实测 100% 命中）；
    # civitai.red 镜像会忽略该参数，退回本地按 meta.comfy 过滤。两条路都保证结果正确。
    workflow_only = request.query.get('workflow', '').lower() in ('1', 'true', 'yes')
    try:
        req_limit = int(request.query.get('limit', '50'))
    except (TypeError, ValueError):
        req_limit = 50
    req_limit = min(60, max(10, req_limit))
    
    base_domain = resolve_domain(domain, international_version)
    # 文本搜索：Civitai 公共 /api/v1/images 不支持（query/tag 被忽略），走网站同款语义搜索 tRPC
    search_query = (request.query.get('search') or '').strip()
    if search_query:
        result = await _civitai_search_images(
            search_query, req_limit, browsing_level, adult_only, cursor, nsfw,
            base_domain, tags_query=tags_query, username=username,
            base_models=base_models, workflow_only=workflow_only, sort=sort,
        )
        return web.json_response(result)
    api_url = f"https://{base_domain}/api/v1/images"
    
    params = {}

    if model_version_id:
        params = {
            'modelVersionId': model_version_id,
            'limit': req_limit,
            'sort': sort,
            'period': period,
            'nsfw': nsfw
        }
    elif model_id:
        params = {
            'modelId': model_id,
            'limit': req_limit,
            'sort': sort,
            'period': period,
            'nsfw': nsfw
        }
    else:
        params = {
            'limit': req_limit, 
            'nsfw': nsfw, 
            'sort': sort, 
            'period': period, 
            'username': username
        }
        if tags_query and tags_query.strip():
            tags_clean = tags_query.strip()
            if tags_clean.isdigit():
                params['tags'] = int(tags_clean)
            else:
                params['tag'] = tags_clean

    if base_models and base_models.strip():
        params['baseModels'] = base_models.strip()

    # 工作流模式：civitai.com 用原生 tool=ComfyUI 让服务端精确筛（一页满额，无需翻页凑数）。
    # civitai.red 镜像忽略该参数，靠下面的 _workflow_page 本地按 meta.comfy 兜底。
    server_workflow_filter = False
    if workflow_only and base_domain == 'civitai.com' and not model_version_id and not model_id:
        params['tool'] = 'ComfyUI'
        server_workflow_filter = True

    params['browsingLevel'] = browsing_level
    params['withMeta'] = 'true'

    if cursor:
        params['cursor'] = cursor

    config = load_config()
    api_key = config.get("civitai_api_key")

    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    # 强制走系统代理：列表接口以前直连 civitai API（aiohttp 默认 trust_env=False），
    # 在国内要慢好几秒。图片代理已经在用 _resolve_proxy()，这里保持一致。
    proxy = _resolve_proxy()
    cache_key = _list_key(base_domain, params)

    async def _workflow_page(raw_data):
        """把原始页按 meta.comfy 现筛出带工作流的图，缓存命中/未命中都走这里。

        缓存里始终只存「原始页」，工作流过滤只在返回前现算（纯内存遍历，很快），
        这样普通模式与工作流模式完全共享同一份页缓存 —— 已看过的图直接复用。
        一页里带工作流的图往往不足，于是顺着 nextCursor 多翻几页凑满（最多 4 页，
        避免请求失控）；翻到的页同样以原始形态写回缓存，下次零成本复用。
        """
        if not (workflow_only and isinstance(raw_data, dict)):
            return raw_data
        wf_items = []
        seen_ids = set()
        cur = raw_data
        session_local = _session()
        # 服务端已用 tool=ComfyUI 精确筛过：只处理当前页，不必再翻页凑数；
        # 镜像模式（civitai.red 忽略 tool）才顺着游标多翻几页。
        max_pages = 1 if server_workflow_filter else 4
        for _page in range(max_pages):
            if not isinstance(cur, dict):
                break
            for it in (cur.get("items") or []):
                iid = it.get("id") if isinstance(it, dict) else None
                if iid is not None:
                    if iid in seen_ids:
                        continue
                    seen_ids.add(iid)
                if _has_workflow(it):
                    wf_items.append(it)
            if len(wf_items) >= 40:
                break
            nxt = (cur.get("metadata") or {}).get("nextCursor")
            if not nxt:
                break
            next_params = dict(params)
            next_params["cursor"] = nxt
            next_key = _list_key(base_domain, next_params)
            cached_next = _list_cache.get(next_key)
            if cached_next and (time.time() - cached_next[0]) < LIST_CACHE_TTL:
                cur = cached_next[1]
                continue
            try:
                async with session_local.get(api_url, params=next_params, headers=headers, proxy=proxy) as resp:
                    if resp.status != 200:
                        break
                    cur = await resp.json()
                    _list_cache[next_key] = (time.time(), cur)
                    _trim_list_cache()
            except Exception:
                break
        out = dict(raw_data)
        out["items"] = wf_items
        meta_out = dict(raw_data.get("metadata") or {})
        if cur is not raw_data and isinstance(cur, dict):
            meta_out["nextCursor"] = (cur.get("metadata") or {}).get("nextCursor")
        out["metadata"] = meta_out
        return out

    # 单飞 + 内存缓存：同一 query 并发只放一个协程打上游；TTL 内后续请求直接回缓存。
    lk = await _list_lock(cache_key)
    cached = _list_cache.get(cache_key)
    if cached and (time.time() - cached[0]) < LIST_CACHE_TTL:
        return web.json_response(await _workflow_page(cached[1]), headers={"X-Lyw-List-Cache": "hit"})

    async with lk:
        cached = _list_cache.get(cache_key)
        if cached and (time.time() - cached[0]) < LIST_CACHE_TTL:
            return web.json_response(await _workflow_page(cached[1]), headers={"X-Lyw-List-Cache": "hit"})

        data = None            # 最终返回给前端的数据（原始上游结构）
        result_data = None     # 真正写缓存/返回的（可能经过 adult 过滤）
        max_retries = 2        # 收敛重试：走代理后成功率高，2 次足够，别让首屏被重试拖垮
        last_upstream_status = None
        session = _session()   # 复用长连接，省掉每次 DNS + TLS 握手
        for attempt in range(max_retries):
            try:
                async with session.get(api_url, params=params, headers=headers, proxy=proxy) as response:
                    if response.status != 200:
                        last_upstream_status = response.status
                        text = await response.text()
                        print(f"CivitaiGallery: upstream status {response.status} on params {params}. body={text[:300]}")
                        fallback = {k: v for k, v in params.items()
                                    if k not in ('baseModels', 'browsingLevel')}
                        if fallback != params:
                            async with session.get(api_url, params=fallback, headers=headers, proxy=proxy) as r2:
                                if r2.status == 200:
                                    data = await r2.json()
                        if data is None:
                            continue
                    else:
                        data = await response.json()

                    result_data = data
                    if adult_only and isinstance(data, dict) and isinstance(data.get("items"), list):
                        # 「限制」档 = R + X + XXX：上游按 28 位取过一遍，这里再兜一层，
                        # 防止上游忽略 browsingLevel（镜像站）时混进 PG/PG-13。
                        data["items"] = [it for it in data["items"] if _civ_item_adult(it)]
                        # 成人内容在某些组合下很稀疏，不足 12 张时改查 Newest 补足。
                        # 只对无 cursor 的首页做，避免每一页深滚都多发一次请求。
                        if len(data["items"]) < 12 and params.get("sort") != "Newest" and not params.get("cursor"):
                            retry_params = dict(params)
                            retry_params["sort"] = "Newest"
                            try:
                                async with session.get(api_url, params=retry_params, headers=headers, proxy=proxy) as resp2:
                                    if resp2.status == 200:
                                        data2 = await resp2.json()
                                        if isinstance(data2, dict) and isinstance(data2.get("items"), list):
                                            data2["items"] = [it for it in data2["items"] if _civ_item_adult(it)]
                                            if len(data2["items"]) > len(data["items"]):
                                                data = data2
                            except Exception:
                                pass
                        result_data = data
                    break
            except Exception as e:
                if attempt == max_retries - 1:
                    print(f"CivitaiGallery: Failed to fetch images after {max_retries} attempts. Error: {e}")
                    return web.json_response({"error": str(e)}, status=500)
                await asyncio.sleep(0.5)
                print(f"CivitaiGallery: Connection failed, retrying ({attempt + 1}/{max_retries})...")

        if result_data is None:
            # 上游一直不返回 200：以前这里回「200 + 空列表」，界面上看起来就是“没有图”，
            # Key 失效 / 被限流也发现不了。改成明确报错。
            msg = f"Civitai upstream error (HTTP {last_upstream_status})" if last_upstream_status else "Civitai returned no data"
            return web.json_response({"error": msg, "items": [], "metadata": {}}, status=502)

        # 统一 meta 形态：上游部分图片（外部生成器上传）返回两层 { id, meta:{...} }，
        # 不剥开的话前端拿不到 prompt / civitaiResources / models，卡片就缺提示词、缺「查找模型」。
        if isinstance(result_data, dict) and isinstance(result_data.get("items"), list):
            result_data["items"] = [_civ_flatten_meta(it) if isinstance(it, dict) else it for it in result_data["items"]]
        # 「工作流」模式：原始页已写入缓存，返回前现筛（缓存命中路径在 _workflow_page 里同样处理）
        result_data = await _workflow_page(result_data)

        # 预热首屏缩略图：和 D 站一样，列表返回后先把这一页的图灌进共享磁盘缓存，
        # 浏览器来取图时直接命中（~3ms），而不是逐张冷拉 + Pillow 缩放。
        prewarm_count = get_prewarm_count()
        if prewarm_count > 0 and isinstance(result_data, dict):
            items = result_data.get("items") or []
            thumbs = []
            for it in items[:prewarm_count]:
                u = it.get("url") or it.get("image") or it.get("sample_url") or it.get("file_url")
                if isinstance(u, str) and u.startswith("http"):
                    thumbs.append(u)
            if thumbs:
                _prewarm_civit_thumbs(thumbs)

        _list_cache[cache_key] = (time.time(), result_data)
        _trim_list_cache()
        return web.json_response(result_data, headers={"X-Lyw-List-Cache": "miss"})

@prompt_server.routes.get("/super_civitai_gallery/image_proxy")
async def civitai_image_proxy(request):
    """图片代理 + 200px WebP 磁盘缓存（24h / 500MB）。
    浏览器直连 image.civitai.com 无缓存头；这里转发一次并落盘，
    刷新/切工作流时不再重新下载已看过的缩略图。
    """
    url = request.query.get("url", "")
    if not url:
        return web.Response(status=400, text="missing url")
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        return web.Response(status=400, text="invalid url")
    if parsed.scheme != "https":
        return web.Response(status=400, text="invalid scheme")

    host = (parsed.hostname or "").lower()
    # 白名单：仅 Civitai 官方 HTTPS 图床；拒绝内网地址、第三方站点和 URL 凭据
    allowed = ("civitai.com", "civitai.red")
    if parsed.username or parsed.password or not any(host == h or host.endswith("." + h) for h in allowed):
        return web.Response(status=403, text="host not allowed")

    # 视频/动图、签名直链：只做字节缓存，不缩放；
    # CDN 的 /width=xxx/ 只认它自己的预设档（实测要 200 也给 320），所以本地再压一次到目标宽。
    resize = (
        "/anim=" not in url
        and "orchestration.civitai.com" not in host
    )
    try:
        width = int(request.query.get("w", "200"))
    except (TypeError, ValueError):
        width = 200
    width = max(32, min(width, 2048))
    is_big_image = str(request.query.get("big", "")).strip().lower() in ("1", "true", "yes", "on")
    is_original_image = str(request.query.get("orig", "")).strip().lower() in ("1", "true", "yes", "on")
    if is_original_image:
        resize = False
    cache_bucket = "big" if is_big_image else "thumb"
    cache_ttl = _image_cache_get_ttl_sec(cache_bucket) if _image_cache_get_ttl_sec is not None else CACHE_TTL

    async def _fetch(u):
        headers = {"User-Agent": "Mozilla/5.0", "Accept": "image/webp,image/*,*/*"}
        proxy = _resolve_proxy()
        session = _session()
        try:
            async with session.get(u, headers=headers, proxy=proxy) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"upstream {resp.status}")
                ctype = resp.headers.get("Content-Type", "image/webp")
                return await resp.read(), ctype
        except Exception:
            if proxy:      # 代理挂了就直连再试一次
                async with session.get(u, headers=headers) as resp:
                    if resp.status != 200:
                        raise RuntimeError(f"upstream {resp.status}")
                    ctype = resp.headers.get("Content-Type", "image/webp")
                    return await resp.read(), ctype
            raise

    if _cached_image_fetch is None:
        raw, ctype = await _fetch(url)
        return web.Response(body=raw, headers={
            "Content-Type": ctype,
            "Cache-Control": f"public, max-age={cache_ttl}",
        })

    try:
        data, ctype, _hit = await _cached_image_fetch(
            url, width, _fetch, resize=resize, bucket=cache_bucket
        )
    except Exception as e:
        print(f"CivitaiGallery: image_proxy 失败 {url}: {e}")
        return web.Response(status=502, text="upstream error")

    return web.Response(body=data, headers={
        "Content-Type": ctype,
        "Cache-Control": f"public, max-age={cache_ttl}",
        "X-Lyw-Cache": "1",
    })


@prompt_server.routes.post("/super_civitai_gallery/set_ui_state")
async def set_civitai_ui_state(request):
    try:
        data = await request.json()
        node_id = str(data.get("node_id"))
        gallery_id = data.get("gallery_id")
        state = data.get("state")
        if not node_id or not gallery_id or state is None:
            return web.json_response({"status": "error", "message": "Missing required data"}, status=400)
        node_key = f"{gallery_id}_{node_id}"
        ui_states = load_ui_state()
        ui_states[node_key] = state
        save_ui_state(ui_states)
        return web.json_response({"status": "ok"})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)

@prompt_server.routes.get("/super_civitai_gallery/get_ui_state")
async def get_civitai_ui_state(request):
    try:
        node_id = request.query.get('node_id')
        gallery_id = request.query.get('gallery_id')
        if not node_id or not gallery_id:
            return web.json_response({})
        node_key = f"{gallery_id}_{node_id}"
        ui_states = load_ui_state()
        return web.json_response(ui_states.get(node_key, {}))
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)

@prompt_server.routes.get("/super_civitai_gallery/get_favorites_version")
async def get_favorites_version(request):
    """收藏版本号：前端每次加载收藏列表前先查它，只有版本没变才用本地缓存。"""
    try:
        return web.json_response({"version": favorites_version()})
    except Exception as e:
        return web.json_response({"version": "", "error": str(e)}, status=500)

@prompt_server.routes.get("/super_civitai_gallery/get_all_favorites_data")
async def get_all_favorites_data(request):
    favorites = load_favorites()
    return web.json_response(favorites)

@prompt_server.routes.post("/super_civitai_gallery/toggle_favorite")
async def toggle_favorite(request):
    try:
        data = await request.json()
        item = data.get("item")
        if not item or 'id' not in item:
            return web.json_response({"status": "error", "message": "Invalid item data"}, status=400)
        item_id = str(item['id'])
        removed_item = None
        if item_id in load_favorites():
            # 取消收藏：先留一份被删的条目，写 C 站时要用它的类型
            removed_item = load_favorites()[item_id]
            status = "removed"
        else:
            if not isinstance(item.get('meta'), dict):
                item['meta'] = {}
            if not isinstance(item.get('tags'), list):
                item['tags'] = []
            item['meta'].pop('prompt_saved', None)
            # 收藏时间戳：收藏夹按它倒序排（最新收藏的在最上面）
            item['fav_added_at'] = time.time()
            # 入库前校正作者名（错名会让“按作者筛选”直接搜不到）
            await fix_favorite_username(item)
            status = "added"
        # 「读文件 → 改 → 写回」之间不能有 await（上面校正作者名要联网，最长几秒）：
        # 否则这期间别的收藏操作写盘后会被这里的旧副本覆盖掉
        favorites = load_favorites()
        if status == "removed":
            removed_item = favorites.pop(item_id, None) or removed_item
        else:
            favorites[item_id] = item
        save_favorites(favorites)
        # 开了 C 站收藏同步：把这次 ★ / 取消 ★ 也写到 C 站收藏夹（失败不影响本地收藏）
        sync_error = await civ_sync_favorite(
            item if status == "added" else removed_item, item_id, status == "added")
        out = {"status": status}
        if sync_error:
            out["sync_error"] = sync_error
        return web.json_response(out)
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)

@prompt_server.routes.post("/super_civitai_gallery/add_or_update_favorite")
async def add_or_update_favorite(request):
    try:
        data = await request.json()
        item = data.get("item")
        if not item or 'id' not in item:
            return web.json_response({"status": "error", "message": "Invalid item data"}, status=400)
        
        item_id = str(item['id'])
        old_record = load_favorites().get(item_id) or {}
        # 编辑收藏（改标签等）时沿用原始收藏时间，别让老图跳到最上面
        if old_record.get('fav_added_at'):
            item['fav_added_at'] = old_record['fav_added_at']
        elif not item.get('fav_added_at'):
            item['fav_added_at'] = time.time()
        # 前端送回的条目不带同步标记，沿用旧的，免得这条之后不再跟 C 站收藏夹对账
        if old_record.get('civ_collection_id') and 'civ_collection_id' not in item:
            item['civ_collection_id'] = old_record['civ_collection_id']
        # 入库前校正作者名（同上；编辑标签等更新操作也顺手修一次）
        await fix_favorite_username(item)
        # 校正作者名要联网：写回时重新读文件，别拿 await 之前的旧副本去覆盖
        favorites = load_favorites()
        if (favorites.get(item_id) or {}).get('civ_collection_id') and 'civ_collection_id' not in item:
            item['civ_collection_id'] = favorites[item_id]['civ_collection_id']
        favorites[item_id] = item
        save_favorites(favorites)
        
        return web.json_response({"status": "success", "message": "Favorite updated successfully."})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)

@prompt_server.routes.get("/super_civitai_gallery/get_favorites_images")
async def get_favorites_images(request):
    try:
        page = int(request.query.get('page', '1'))
        limit = min(60, max(10, int(request.query.get('limit', '50'))))

        # 开了 C 站收藏同步：进收藏页时最多每 10 分钟自动对一次账，超时/失败都不影响本地列表
        if _civ_auth() is not None and (time.time() - _civ_fav_sync_attempt_ts) >= CIV_FAV_SYNC_TTL:
            try:
                # shield：等不到就先返回列表，拉取在后台跑完并落盘，下次翻页就能看到
                task = asyncio.ensure_future(pull_civitai_favorites_locked())
                await asyncio.wait_for(asyncio.shield(task), timeout=10)
            except Exception:
                pass

        # 版本号要在读文件之前取：万一读的过程中收藏被改了，返回的数据会被标成
        # “更旧的版本”，前端下次一定判定失效并重拉，不会把新数据当旧缓存用。
        fav_version = favorites_version()
        favorites = load_favorites()
        items = list(favorites.values())

        # 排序：收藏时间倒序 —— 刚收藏的排最上面。
        # 老收藏没有 fav_added_at，用 Civitai 的 createdAt 兜底，保证顺序稳定可解释。
        def _fav_sort_key(it):
            v = it.get('fav_added_at')
            if isinstance(v, (int, float)) and v > 0:
                return float(v)
            c = str(it.get('createdAt') or '')
            for fmt in ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d %H:%M:%S"):
                try:
                    return time.mktime(time.strptime(c, fmt))
                except Exception:
                    continue
            return 0.0
        items.sort(key=_fav_sort_key, reverse=True)

        filter_tags_str = request.query.get('fav_tags', '').strip().lower()
        filter_mode = request.query.get('fav_tag_mode', 'OR').upper()

        # 多重筛选：收藏模式下也支持按作者过滤（username 为 Civitai 上传者名）
        username = (request.query.get('username', '') or '').strip()
        if username:
            import re as _re
            username = _re.sub(r'[^A-Za-z0-9_]', '', username)

        if filter_tags_str:
            filter_tags = {tag.strip() for tag in filter_tags_str.split(',') if tag.strip()}

            filtered_items = []
            for item in items:
                item_tags = {str(t).lower() for t in (item.get('tags') or []) if isinstance(t, str)}
                if filter_mode == 'AND':
                    if filter_tags.issubset(item_tags):
                        filtered_items.append(item)
                else:
                    if any(ft in item_tags for ft in filter_tags):
                        filtered_items.append(item)
            items = filtered_items

        # username 过滤放最后统一做（与 tags 过滤叠加 = 多重筛选）
        if username:
            items = [it for it in items if str(it.get('username') or '') == username]

        total_items = len(items)
        start_index = (page - 1) * limit
        end_index = start_index + limit
        
        paginated_items = items[start_index:end_index]
        
        response_data = { 
            "items": paginated_items, 
            "metadata": {
                "totalItems": total_items,
                "currentPage": page,
                "pageSize": limit,
                "totalPages": (total_items + limit - 1) // limit,
                # 前端把响应存进收藏缓存时，用它做版本标签
                "favVersion": fav_version,
            }
        }
        
        return web.json_response(response_data)
    except Exception as e:
        print(f"CivitaiGallery: get_favorites_images error: {e}")
        return web.json_response({"error": str(e)}, status=500)

@prompt_server.routes.post("/super_civitai_gallery/download_model")
async def download_model(request):
    try:
        config = load_config()
        api_key = config.get("civitai_api_key")
        if not api_key:
            return web.json_response({"status": "error", "message": "Civitai API Key not found.", "reason": "API_KEY_MISSING"}, status=401)

        headers = { 
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
        }
        data = await request.json()
        model_version_id = data.get("version_id")
        model_type = data.get("type", "").lower()
        international_version = data.get("international_version", False)
        domain = data.get("domain", None)

        if not model_version_id or not str(model_version_id).isdigit():
            return web.json_response({"status": "error", "message": "Missing or invalid model_version_id"}, status=400)

        base_domain = resolve_domain(domain, international_version)
        version_info_url = f"https://{base_domain}/api/v1/model-versions/{model_version_id}"

        # 有系统代理就走系统代理：以前只有列表/图片请求走代理，模型下载和资源查询是直连的
        proxy = _resolve_proxy()
        async with aiohttp.ClientSession() as session:
            async with session.get(version_info_url, headers=headers, proxy=proxy) as response:
                if response.status != 200:
                    return web.json_response({"status": "error", "message": f"Failed to fetch model version info. Status: {response.status}"}, status=500)
                version_data = await response.json()

        files = version_data.get("files") or []
        # 指定了文件名（例如底模按文件名反查到版本时，要下的是同名那个精度的文件）就取同名文件，否则取版本默认第 1 个
        want_file = os.path.basename(str(data.get("file_name") or "").replace("\\", "/")).lower()
        model_file = files[0] if files else {}
        if want_file:
            for f in files:
                if os.path.basename(str(f.get("name") or "").replace("\\", "/")).lower() == want_file:
                    model_file = f
                    break
        download_url = model_file.get("downloadUrl")
        # 文件名来自上游接口：只取纯文件名，拒绝路径分隔符 / 穿越 / NUL，防止写出模型目录
        raw_name = str(model_file.get("name") or "")
        filename = raw_name.replace("\\", "/").rsplit("/", 1)[-1].strip()
        total_size = model_file.get("sizeKB", 0) * 1024

        if not download_url or not filename or filename in (".", "..") or "\x00" in filename:
             return web.json_response({"status": "error", "message": "Could not find a valid download URL."}, status=404)
        if not _is_civitai_https_url(download_url):
            return web.json_response({"status": "error", "message": "Download URL is not an official Civitai HTTPS URL."}, status=400)

        type_mapping = {
            "checkpoint": "checkpoints", "lora": "loras", "locon": "loras", "dora": "loras",
            "lycoris": "loras", "textualinversion": "embeddings", "hypernetwork": "hypernetworks",
            "aestheticgradient": "embeddings", "controlnet": "controlnet", "motionmodule": "motion_modules",
            "vae": "vae", "upscaler": "upscale_models",
        }
        custom_folder_types = ["workflows", "wildcards", "poses", "detection"]
        primary_folder_path = None
        save_folder_key = type_mapping.get(model_type)
        if save_folder_key:
            primary_folder_path = folder_paths.get_folder_paths(save_folder_key)[0]
            if filename in get_full_filename_list(save_folder_key):
                return web.json_response({"status": "already_exists", "message": f"File already exists: {filename}"})
        elif model_type in custom_folder_types:
            models_dir = os.path.dirname(folder_paths.get_folder_paths('checkpoints')[0])
            primary_folder_path = os.path.join(models_dir, model_type.capitalize())
            if os.path.exists(os.path.join(primary_folder_path, filename)):
                 return web.json_response({"status": "already_exists", "message": f"File already exists: {filename}"})
        elif model_type == "motionmodule":
            primary_folder_path = os.path.join(folder_paths.get_folder_paths("custom_nodes")[0], "ComfyUI-AnimateDiff-Evolved", "models")
            if filename in os.listdir(primary_folder_path):
                return web.json_response({"status": "already_exists", "message": f"File already exists: {filename}"})
        else:
            return web.json_response({"status": "error", "message": f"Unknown model type: {model_type}"}, status=400)

        if not os.path.exists(primary_folder_path):
            os.makedirs(primary_folder_path)

        file_path = os.path.realpath(os.path.join(primary_folder_path, filename))
        if not file_path.startswith(os.path.realpath(primary_folder_path) + os.sep):
            return web.json_response({"status": "error", "message": "Invalid file name."}, status=400)

        if file_path in _active_downloads:
            return web.json_response({"status": "already_exists", "message": "This file is already being downloaded"})
        _active_downloads.add(file_path)
        # time_ns：同一秒内发起的两个下载，任务号不能撞（进度/取消会串）
        task_id = f"download_{model_version_id}_{time.time_ns()}"

        async def do_download():
            temp_file_path = file_path + ".downloading"
            download_tasks[task_id] = {"progress": 0, "total_size": total_size, "status": "downloading", "cancel_requested": False}
            
            max_retries = 3
            for attempt in range(max_retries):
                try:
                    async with aiohttp.ClientSession() as session:
                        async with session.get(download_url, headers=headers, timeout=None, proxy=proxy) as response:
                            if response.status != 200:
                                raise Exception(f"Download failed with status: {response.status}")

                            with open(temp_file_path, 'wb') as f:
                                downloaded = 0
                                while True:
                                    if download_tasks.get(task_id, {}).get("cancel_requested"):
                                        raise Exception("Download cancelled by user.")

                                    chunk = await response.content.read(65536)
                                    if not chunk:
                                        break
                                    f.write(chunk)
                                    downloaded += len(chunk)
                                    download_tasks[task_id]["progress"] = downloaded

                            if os.path.exists(file_path):
                                os.remove(file_path)
                            os.rename(temp_file_path, file_path)

                            download_tasks[task_id]["status"] = "completed"
                            print(f"CivitaiGallery: Successfully downloaded '{filename}'")
                            break

                except Exception as e:
                    if os.path.exists(temp_file_path):
                        os.remove(temp_file_path)

                    is_cancelled = "cancelled" in str(e).lower()
                    
                    if is_cancelled or attempt == max_retries - 1:
                        print(f"CivitaiGallery: Download failed or cancelled for task {task_id}: {e}")
                        if download_tasks.get(task_id):
                            if is_cancelled:
                                download_tasks[task_id]["status"] = "cancelled"
                            else:
                                download_tasks[task_id]["status"] = "error"
                    else:
                        print(f"CivitaiGallery: Download connection failed, retrying ({attempt + 1}/{max_retries})...")
                        await asyncio.sleep(2)

        task = asyncio.create_task(do_download())
        task.add_done_callback(lambda _t: _active_downloads.discard(file_path))

        return web.json_response({"status": "starting", "task_id": task_id})

    except Exception as e:
        print(f"CivitaiGallery: Error in download_model setup: {e}")
        return web.json_response({"status": "error", "message": str(e)}, status=500)

# --- 模型资源信息缓存（get_resource_info）：按 modelVersionId / hash 缓存 Civitai 模型版本概要 ---
#     同一张图反复点开弹窗、卡片悬停预热、多张图共用同一模型时直接命中内存，不再走网络；
#     并发查同一个 key 时用锁合并成一次上游请求（单飞）。
_RES_INFO_CACHE = {}          # key -> (ts, brief)
_RES_NAME_CACHE = {}          # n:<文件名单> -> (ts, modelVersionId|None)：仅有文件名（如工作流解析出的底模）按名字反查版本
_RES_INFO_LOCKS = {}          # key -> asyncio.Lock
_RES_INFO_TTL = int(os.environ.get("LYW_CIV_RESINFO_TTL", str(6 * 3600)))
_RES_INFO_MAX = 1024


_CIV_GENDATA_CACHE = {}   # image_id -> (ts, resources list)（tRPC image.getGenerationData 的 resources）


async def _fetch_tk_generation_resources(image_id):
    """调用 Civitai 网页同款 tRPC（image.getGenerationData，Bearer API Key）拿到服务端权威的
    「Resources used」列表：[{modelVersionId, modelId, modelName, modelType, strength}]。
    这张表是网页上显示的资源，带精确的模型版本 ID（哪怕上传的文件名和模型标题拼写不一致也能连上）。
    没配 API Key / 请求失败返回 None（调用方退回按元数据里的名字反查）。"""
    try:
        iid = int(str(image_id).strip())
    except (TypeError, ValueError):
        return None
    now = time.time()
    hit = _CIV_GENDATA_CACHE.get(iid)
    if hit and (now - hit[0]) < _RES_INFO_TTL:
        return hit[1]
    api_key = (load_config().get("civitai_api_key") or "").strip()
    if not api_key:
        return None
    inp = urllib.parse.quote(json.dumps({"json": {"id": iid}}, separators=(",", ":")))
    url = f"https://civitai.com/api/trpc/image.getGenerationData?input={inp}"
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Referer": f"https://civitai.com/images/{iid}",
        "Authorization": f"Bearer {api_key}",
    }
    try:
        async with _session().get(url, headers=headers, proxy=_resolve_proxy(),
                                  timeout=aiohttp.ClientTimeout(total=25)) as r:
            if r.status != 200:
                return None
            jd = await r.json(content_type=None)
        res = (((jd or {}).get("result") or {}).get("data") or {}).get("json") or {}
        lst = res.get("resources") if isinstance(res, dict) else None
        if not isinstance(lst, list):
            return None
        out = [x for x in lst if isinstance(x, dict) and x.get("modelVersionId")]
        if len(_CIV_GENDATA_CACHE) > 512:
            _CIV_GENDATA_CACHE.clear()
        _CIV_GENDATA_CACHE[iid] = (now, out)
        return out
    except Exception as e:
        print(f"CivitaiGallery: getGenerationData failed for {iid}: {e}")
        return None


@prompt_server.routes.post("/super_civitai_gallery/get_resource_info")
async def get_resource_info(request):
    try:
        data = await request.json()
        resources = data.get("resources", [])
        image_id = data.get("image_id") or data.get("imageId")
        international_version = data.get("international_version", False)
        domain = data.get("domain", None)
        base_domain = resolve_domain(domain, international_version)

        # 优先用原图网页同款 resources（服务端权威关联，带 modelVersionId）：
        # 有它就完全不需要靠文件名猜模型（文件名拼写不一致的 LoRA 也能正确定位/下载）。
        try:
            tk_res = await _fetch_tk_generation_resources(image_id) if image_id else None
            if tk_res:
                used_client = set()
                auth_list = []
                for ar in tk_res:
                    mt = str(ar.get("modelType") or "").lower()
                    is_l = mt in ("lora", "locon", "dora", "lycoris")
                    entry = {
                        "type": "checkpoint" if mt in ("checkpoint", "checkpointmerged", "model") else (mt or "lora"),
                        "modelVersionId": ar.get("modelVersionId"),
                        "modelId": ar.get("modelId"),
                        "modelName": ar.get("modelName"),
                        "modelType": mt,
                    }
                    if is_l:
                        w = None
                        for i_cr, cr in enumerate(resources or []):
                            if i_cr in used_client: continue
                            ct = str(cr.get("type") or "").lower()
                            if ct in ("lora", "locon", "dora", "lycoris") and cr.get("weight") is not None:
                                w = cr.get("weight"); used_client.add(i_cr); break
                        if w is not None:
                            entry["weight"] = w
                            entry["strength"] = w
                    auth_list.append(entry)
                if auth_list:
                    resources = auth_list
        except Exception as e:
            print(f"CivitaiGallery: authoritative resources failed, fallback: {e}")

        type_mapping = {
            "checkpoint": "checkpoints", "lora": "loras", "locon": "loras", "dora": "loras",
            "lycoris": "loras", "textualinversion": "embeddings", "hypernetwork": "hypernetworks",
            "aestheticgradient": "embeddings", "controlnet": "controlnet", "motionmodule": "motion_modules",
            "vae": "vae", "upscaler": "upscale_models",
        }
        custom_folder_types = ["workflows", "wildcards", "poses", "detection"]

        proxy = _resolve_proxy()

        def local_exists(model_type, filename):
            """本地是否已有该文件（每次实时查本地目录，不进缓存）。"""
            save_folder_key = type_mapping.get(model_type)
            if save_folder_key:
                try:
                    return filename in get_full_filename_list(save_folder_key)
                except Exception:
                    return False
            if model_type in custom_folder_types:
                models_dir = os.path.dirname(folder_paths.get_folder_paths('checkpoints')[0])
                target_path = os.path.join(models_dir, model_type.capitalize(), filename)
                return os.path.exists(target_path)
            if model_type == "motionmodule":
                mm_path = os.path.join(folder_paths.get_folder_paths("custom_nodes")[0], "ComfyUI-AnimateDiff-Evolved", "models")
                return os.path.exists(os.path.join(mm_path, filename))
            return False

        async def fetch_brief(session, key, version_id, hash_):
            """查一个模型版本的概要信息；命中内存缓存直接返回，查不到返回 None（不缓存失败结果）。"""
            hit = _RES_INFO_CACHE.get(key)
            if hit and (time.time() - hit[0]) < _RES_INFO_TTL:
                return hit[1]
            lock = _RES_INFO_LOCKS.setdefault(key, asyncio.Lock())
            try:
                async with lock:
                    hit = _RES_INFO_CACHE.get(key)
                    if hit and (time.time() - hit[0]) < _RES_INFO_TTL:
                        return hit[1]
                    if version_id:
                        url = f"https://{base_domain}/api/v1/model-versions/{version_id}"
                    else:
                        url = f"https://{base_domain}/api/v1/model-versions/by-hash/{hash_}"
                    try:
                        async with session.get(url, proxy=proxy,
                                               timeout=aiohttp.ClientTimeout(total=20)) as response:
                            if response.status != 200:
                                return None
                            vd = await response.json(content_type=None)
                    except Exception:
                        return None
                    model = vd.get("model") or {}
                    files = vd.get("files") or []
                    f0 = files[0] if files else {}
                    brief = {
                        "modelId": vd.get("modelId") or model.get("id"),
                        "modelName": model.get("name"),
                        "modelType": (model.get("type") or "").lower(),
                        "modelVersionId": vd.get("id"),
                        "fileName": f0.get("name"),
                        "publishedAt": vd.get("publishedAt"),
                        "fileSizeKB": f0.get("sizeKB"),
                    }
                    if len(_RES_INFO_CACHE) >= _RES_INFO_MAX:
                        _RES_INFO_CACHE.clear()
                    ts = time.time()
                    _RES_INFO_CACHE[key] = (ts, brief)
                    # by-hash 查到的版本号顺手记到 v: 键下，后续同版本按 id 查也能直接命中
                    if not version_id and brief.get("modelVersionId"):
                        _RES_INFO_CACHE[f"v:{brief['modelVersionId']}"] = (ts, brief)
                    return brief
            finally:
                _RES_INFO_LOCKS.pop(key, None)

        async def resolve_version_by_name(session, raw_name, want_type="checkpoint"):
            """资源只有文件名（没有 modelVersionId / hash，例如从工作流 / additionalResources 里解析出的模型）：
            去 C站 按名字搜模型，找对应的 modelVersionId。优先 files[].name 完全同名的版本，找不到退回同名/默认版本。
            want_type: checkpoint / lora（决定 models API 的 types 过滤，否则 LoRA 文件名按 Checkpoint 搜永远搜不到）。"""
            base = str(raw_name or "").strip().replace("\\", "/").split("/")[-1]
            if not base:
                return None
            base_l = base.lower()
            rt = str(want_type or "checkpoint").strip().lower()
            is_lora = rt in ("lora", "locon", "lycoris", "dora")
            if is_lora:
                # Civitai models API 的 types 只接受单个枚举（逗号列表会 400），LoRA 统一用 LORA
                civ_types = "LORA"
            elif rt in ("checkpoint", "model", "unet", "checkpointmerged", ""):
                civ_types = "Checkpoint"
            elif rt in ("textualinversion", "embedding", "embeddings"):
                civ_types = "TextualInversion"
            elif rt == "controlnet":
                civ_types = "Controlnet"
            else:
                civ_types = ""
            ck = f"n:{civ_types}:{base_l}"
            hit = _RES_NAME_CACHE.get(ck)
            if hit and (time.time() - hit[0]) < _RES_INFO_TTL:
                return hit[1], hit[2]
            stem = re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", base, flags=re.I)
            # 查询词：下划线/短横线→空格，驼峰拆词（gonzaLomoKrea2·v50），去掉精度等后缀词
            q = re.sub(r"[_\-]+", " ", stem)
            q = re.sub(r"([a-z])([A-Z])", r"\1 \2", q)
            q = re.sub(r"\b(fp8|fp16|bf16|fp32|int8|int4|gguf|pruned|ema|emaonly)\b", " ", q, flags=re.I)
            q = re.sub(r"([A-Za-z])(\d)", r"\1 \2", q).lower()
            q = re.sub(r"\s+", " ", q).strip() or stem.lower()
            found = None
            found_file = None
            q_l = str(q or "").strip().lower()
            exact_ver = None
            raw_ver = None
            try:
                # nsfw=true：否则 C站 搜索默认过滤掉 NSFW 分级模型（很多底模因此搜不到）
                # 有配置 C站 API Key 时带上 token，能搜到需要登录才可见的模型
                api_key = (load_config().get("civitai_api_key") or "").strip()
                url = (f"https://{base_domain}/api/v1/models?query={urllib.parse.quote(q)}"
                       f"&types={urllib.parse.quote(civ_types)}&limit=10&nsfw=true") if civ_types else (
                       f"https://{base_domain}/api/v1/models?query={urllib.parse.quote(q)}&limit=10&nsfw=true")
                if api_key:
                    url += f"&token={urllib.parse.quote(api_key)}"
                async with session.get(url, proxy=proxy, timeout=aiohttp.ClientTimeout(total=20)) as response:
                    if response.status == 200:
                        data = await response.json(content_type=None)
                        items = data.get("items") if isinstance(data, dict) else data
                        fallback = None
                        def _norm_file_name(fn):
                            """文件名归一：小写、去路径、去 C站 重复上传产生的 ' (1)' 尾缀、去扩展名"""
                            b = os.path.basename(str(fn or "").replace("\\", "/")).lower()
                            b = re.sub(r"\s*\(\d+\)(?=\.)", "", b)
                            return re.sub(r"\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$", "", b, flags=re.I)
                        base_norm = _norm_file_name(base)
                        for it in (items or []):
                            mname = str(it.get("name") or "").strip().lower()
                            for mv in (it.get("modelVersions") or []):
                                mvid = mv.get("id")
                                if mvid:
                                    if mname == q_l and exact_ver is None:
                                        exact_ver = mvid
                                    if q_l and mname == (q_l + " raw") and raw_ver is None:
                                        raw_ver = mvid
                                for f in (mv.get("files") or []):
                                    fn = _norm_file_name(f.get("name"))
                                    if fn == base_norm:
                                        found = mv.get("id")
                                        found_file = {"name": os.path.basename(str(f.get("name") or "")),
                                                      "sizeKB": f.get("sizeKB")}
                                        break
                                if found:
                                    break
                                if not fallback:
                                    fallback = mv.get("id")
                            if found:
                                break
                        if not found and not is_lora:
                            # 底模没命中同名文件（如只给了 baseModel 名 "Krea 2"）：优先名字完全一致、其次「XX Raw」（C站底模默认版），最后退回第一个版本
                            found = exact_ver or raw_ver or fallback
            except Exception as e:
                print(f"CivitaiGallery: resolve model by name failed ({base}): {e}")
            if len(_RES_NAME_CACHE) >= _RES_INFO_MAX:
                _RES_NAME_CACHE.clear()
            _RES_NAME_CACHE[ck] = (time.time(), found, found_file)
            return found, found_file

        async def fetch_info(session, resource):
            version_id = resource.get("modelVersionId")
            hash_ = resource.get("hash")
            matched_file = None
            if not version_id and not hash_ and resource.get("name"):
                # 只有文件名：按资源类型（Checkpoint / LORA）反查出 modelVersionId，拿到版本号后才能查版本信息 / 显示下载按钮
                want_type = resource.get("modelType") or resource.get("type") or "checkpoint"
                version_id, matched_file = await resolve_version_by_name(session, resource.get("name"), want_type)
                if version_id:
                    resource["modelVersionId"] = version_id
            if not version_id and not hash_:
                return resource
            key = f"v:{version_id}" if version_id else f"h:{hash_}"
            brief = await fetch_brief(session, key, version_id, hash_)
            if not brief:
                resource["exists"] = False
                return resource
            if brief.get("modelName"):
                resource["modelName"] = brief["modelName"]
            if brief.get("modelId"):
                resource["modelId"] = brief["modelId"]
            if brief.get("modelType"):
                resource["modelType"] = brief["modelType"]
            if not resource.get("modelVersionId") and brief.get("modelVersionId"):
                resource["modelVersionId"] = brief["modelVersionId"]
            if matched_file and matched_file.get("name"):
                # 按名字反查时命中了同名文件：文件名/大小用这个版本里的同名文件（而不是版本里的第 1 个文件，可能是别的精度）
                filename = matched_file["name"]
                resource["fileName"] = filename
                resource["publishedAt"] = brief.get("publishedAt")
                resource["fileSizeKB"] = matched_file.get("sizeKB") or brief.get("fileSizeKB")
                resource["exists"] = local_exists(brief.get("modelType") or "", filename)
                return resource
            if brief.get("fileName"):
                filename = brief["fileName"]
                resource["fileName"] = filename
                resource["publishedAt"] = brief.get("publishedAt")
                resource["fileSizeKB"] = brief.get("fileSizeKB")
                resource["exists"] = local_exists(brief.get("modelType") or "", filename)
            else:
                resource["fileName"] = None
                resource["exists"] = False
            return resource

        # 复用共享会话（连接池 + 代理长连接），不再每次新开 ClientSession 重新握手
        session = _session()
        tasks = [fetch_info(session, res) for res in resources]
        augmented_resources = await asyncio.gather(*tasks)
        return web.json_response(augmented_resources)

    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)

@prompt_server.routes.post("/super_civitai_gallery/save_api_key")
async def save_api_key(request):
    try:
        data = await request.json()
        api_key = data.get("api_key")
        if not api_key:
            return web.json_response({"status": "error", "message": "No API key provided"}, status=400)
        config = load_config()
        config["civitai_api_key"] = api_key
        save_config(config)
        return web.json_response({"status": "success"})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)

# --- C 站「图片收藏」同步 -----------------------------------------------------
# 走网页版自己的 tRPC 接口（接受 API Key；浏览器登录态在 ComfyUI 里用不了：不同源、Cookie 读不到）：
#   collection.getAllUser            列出自己的收藏夹
#   collection.getAllCollectionItems 收藏夹内容
#   collection.bulkSaveItems         把图片加入收藏夹
#   collection.removeFromCollection  把图片移出收藏夹
# 开启后：点 ★ / 取消 ★ 会同步写到 C 站收藏夹；进「图片收藏」页时自动拉取，两边保持一致。
CIV_FAV_SYNC_TTL = 600           # 收藏页自动同步的最小间隔
CIV_COL_MAX_PAGES = 50           # 每页 100 条，最多 5000 条，防止请求失控
_civ_fav_sync_lock = None
_civ_fav_sync_attempt_ts = 0.0   # 上次发起自动同步的时间（成功与否都算，避免失败后每次翻页都重试卡顿）
_civ_post_cache = {}             # postId -> [REST 图片条目]，收藏夹条目转画廊条目时用


def _civ_auth():
    """返回 (headers, proxy)；未开启或没 Key 时返回 None。"""
    config = load_config()
    api_key = config.get("civitai_api_key")
    if not api_key or not config.get("civitai_sync_favorites"):
        return None
    headers = {
        "Authorization": f"Bearer {api_key}",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Origin": "https://civitai.com",
        "Referer": "https://civitai.com/",
    }
    return headers, _resolve_proxy()


async def _civ_trpc(session, path, inp, headers, proxy):
    """调 C 站 tRPC，返回 (status, data.json)；data 为 None 表示失败。"""
    try:
        async with session.post(f"https://civitai.com/api/trpc/{path}", json={"json": inp},
                                headers=headers, proxy=proxy) as resp:
            if resp.status != 200:
                print(f"CivitaiGallery: 收藏同步 {path} status {resp.status}")
                return resp.status, None
            return 200, ((await resp.json()).get("result") or {}).get("data", {}).get("json")
    except Exception as e:
        print(f"CivitaiGallery: 收藏同步 {path} 失败: {e}")
        return 0, None


async def civ_pick_collection(headers, proxy):
    """要同步的收藏夹：设置里选过的 > 名字叫「图片收藏」的 > 第一个。返回 (id, name, 所有可选收藏夹)。"""
    session = _session()
    status, data = await _civ_trpc(session, "collection.getAllUser", {"limit": 100}, headers, proxy)
    if status == 401:
        print("CivitaiGallery: 收藏同步鉴权失败，请检查 API Key")
    cols = []
    if isinstance(data, list):
        for c in data:
            if isinstance(c, dict) and c.get("type") == "Image" and c.get("isOwner") \
                    and c.get("id") is not None and not c.get("archivedAt"):
                cols.append({"id": int(c["id"]), "name": c.get("name") or ""})
    saved = load_config().get("civitai_collection_id")
    try:
        saved = int(saved)
    except (TypeError, ValueError):
        saved = None
    picked = next((c for c in cols if c["id"] == saved), None) \
        or next((c for c in cols if c["name"].strip() == "图片收藏"), None) \
        or (cols[0] if cols else None)
    return ((picked["id"], picked["name"]) if picked else (None, "")) + (cols,)


_CIV_NSFW_LEVEL = {1: "None", 2: "Soft", 4: "Mature", 8: "X", 16: "XXX", 32: "Blocked"}


async def _civ_collection_image(session, headers, proxy, iid, post_id):
    """收藏夹里的图片 id -> 画廊卡片条目（带 meta）。优先按 postId 走 REST 列表（和画廊卡片同格式），
    拿不到再用 tRPC 的 image.get / getGenerationData 拼一个；都不行返回 None。"""
    post_id = str(post_id or "")
    if post_id:
        items = _civ_post_cache.get(post_id)
        if items is None:
            items = []
            try:
                async with session.get("https://civitai.com/api/v1/images",
                                       # withMeta：不带的话 meta 为空，画廊里就取不到提示词
                                       params={"postId": post_id, "limit": 100, "nsfw": "X",
                                               "browsingLevel": 31, "withMeta": "true"},
                                       headers=headers, proxy=proxy) as resp:
                    if resp.status == 200:
                        items = (await resp.json()).get("items") or []
            except Exception:
                pass
            _civ_post_cache[post_id] = items
            if len(_civ_post_cache) > 512:
                for k in list(_civ_post_cache.keys())[:128]:
                    _civ_post_cache.pop(k, None)
        for it in items:
            if isinstance(it, dict) and str(it.get("id")) == iid:
                return it
    try:
        num = int(iid)
    except (TypeError, ValueError):
        return None
    _, info = await _civ_trpc(session, "image.get", {"id": num}, headers, proxy)
    if not isinstance(info, dict) or info.get("availability") != "Public":
        return None
    _, gen = await _civ_trpc(session, "image.getGenerationData", {"id": num}, headers, proxy)
    key = str(info.get("url") or "")
    ext = {"image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
           "image/avif": "avif"}.get(str(info.get("mimeType") or ""), "jpeg")
    lvl = info.get("nsfwLevel")
    return {
        "id": info.get("id"),
        "url": f"https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/{key}/original=true/{key}.{ext}" if key else "",
        "hash": info.get("hash"),
        "width": info.get("width"),
        "height": info.get("height"),
        "nsfwLevel": _CIV_NSFW_LEVEL.get(lvl, "X"),
        "type": info.get("type") or "image",
        "nsfw": isinstance(lvl, int) and lvl > 1,
        "createdAt": info.get("createdAt"),
        "postId": info.get("postId"),
        "stats": {k: v for k, v in (info.get("stats") or {}).items() if isinstance(v, (int, float))},
        "meta": (gen or {}).get("meta") or None,
        "username": (info.get("user") or {}).get("username") or "",
    }


async def pull_civitai_favorites():
    """同步 C 站收藏夹到本地收藏：夹里有的补进来，夹里没有（且由同步写入本地）的删掉。
    返回 {added, removed, total, error, collection}。"""
    auth = _civ_auth()
    if auth is None:
        return {"added": 0, "removed": 0, "total": len(load_favorites()), "error": "SYNC_DISABLED"}
    headers, proxy = auth
    cid, cname, _cols = await civ_pick_collection(headers, proxy)
    if cid is None:
        return {"added": 0, "removed": 0, "total": len(load_favorites()), "error": "NO_COLLECTION"}
    session = _session()
    remote = {}        # imageId -> 加入收藏夹的时间
    posts = {}         # imageId -> postId
    cursor = None
    error = None
    for _page in range(CIV_COL_MAX_PAGES):
        inp = {"collectionId": cid, "limit": 100}
        if cursor:
            inp["cursor"] = cursor
        status, data = await _civ_trpc(session, "collection.getAllCollectionItems", inp, headers, proxy)
        if not isinstance(data, dict) or not isinstance(data.get("collectionItems"), list):
            error = "AUTH_FAILED" if status in (401, 403) else "UPSTREAM_FAILED"
            break
        for row in data["collectionItems"]:
            d = row.get("data") if isinstance(row, dict) else None
            if isinstance(row, dict) and row.get("type") == "image" and isinstance(d, dict) and d.get("id") is not None:
                iid = str(d["id"])
                remote[iid] = row.get("createdAt")
                posts[iid] = d.get("postId")
        nxt = data.get("nextCursor")
        if not nxt or nxt == cursor:
            break
        cursor = nxt
    else:
        error = "TOO_MANY"
    favorites = snapshot = load_favorites()
    added = removed = restamped = 0
    if error is None:
        now = time.time()
        new_items = {}      # 本次要新增的条目（先攒着，最后统一落盘）
        for iid in remote:
            if iid in snapshot:
                continue
            item = await _civ_collection_image(session, headers, proxy, iid, posts.get(iid))
            if not isinstance(item, dict) or item.get("id") is None or not item.get("url"):
                continue
            item["tags"] = []
            item["civ_collection_id"] = cid
            # 用同步进来的时间当收藏时间：收藏页按它倒序，新同步到的和刚收藏的一样排在最前
            item["fav_added_at"] = now
            item["civ_synced_at"] = now
            new_items[iid] = item
        # 落盘前重新读文件、只套用本次的增量：上面逐张联网取图可能很久，
        # 这期间别的收藏操作（★ / 改标签）写进文件的内容不能被开头的旧副本覆盖
        favorites = load_favorites()
        for iid, item in new_items.items():
            if iid not in favorites:
                favorites[iid] = item
                added += 1
        for iid in remote:
            old = favorites.get(iid)
            # 旧版本同步进来的条目没有同步时间戳：补上并顶到最前，之后就不再动它
            if isinstance(old, dict) and old.get("civ_collection_id") == cid and "civ_synced_at" not in old:
                old["civ_synced_at"] = now
                old["fav_added_at"] = now
                restamped += 1
        # 镜像删除：在 C 站上被移出收藏夹的，本地也删。只删「由同步写入本地」的条目，
        # 本地自己收藏的不动；并且只对上一次对过账的那个收藏夹做 —— 用户刚切换了要同步的
        # 收藏夹时，旧收藏夹的条目在新收藏夹里当然“不存在”，不能因此把它们全删了。
        last_mirror = load_config().get("civitai_mirror_collection")
        try:
            last_mirror = int(last_mirror)
        except (TypeError, ValueError):
            last_mirror = None
        if last_mirror is None or last_mirror == cid:
            for iid, it in list(favorites.items()):
                if not (isinstance(it, dict) and it.get("civ_collection_id") == cid and iid not in remote):
                    continue
                # 刚写回 C 站不到 3 分钟的条目先不删：C 端收藏夹列表可能还没刷新出来
                if now - (it.get("civ_synced_at") or 0) < CIV_SYNC_GRACE:
                    continue
                del favorites[iid]
                removed += 1
        if added or removed or restamped:
            save_favorites(favorites)
        config = load_config()
        if config.get("civitai_mirror_collection") != cid:
            config["civitai_mirror_collection"] = cid
            save_config(config)
    print(f"CivitaiGallery: C站收藏同步「{cname}」新增 {added} 移除 {removed}, 本地共 {len(favorites)}, error={error}")
    return {"added": added, "removed": removed, "total": len(favorites), "error": error,
            "collection": cname}


async def pull_civitai_favorites_locked(force=False):
    """带并发锁的同步；非强制（自动）时受最小间隔限制。"""
    global _civ_fav_sync_lock, _civ_fav_sync_attempt_ts
    if _civ_fav_sync_lock is None:
        _civ_fav_sync_lock = asyncio.Lock()
    async with _civ_fav_sync_lock:
        if not force and (time.time() - _civ_fav_sync_attempt_ts) < CIV_FAV_SYNC_TTL:
            return {"added": 0, "removed": 0, "total": len(load_favorites()), "error": None}
        _civ_fav_sync_attempt_ts = time.time()
        return await pull_civitai_favorites()


CIV_UPLOAD_CHUNK = 20          # bulkSaveItems 每批提交的图片数
CIV_SYNC_GRACE = 180           # 写回 C 站后这么久之内，同步不把这条当“C 站没有”删掉（列表可能还没刷新）


async def upload_local_favorites():
    """把本地收藏里还没进 C 站收藏夹的图片上传上去。只有用户在「C站设置」里点「上传本地收藏」才跑，
    不会自动执行。返回 {uploaded, skipped, failed, error, collection}。"""
    auth = _civ_auth()
    base = {"uploaded": 0, "skipped": 0, "failed": 0, "error": None, "collection": ""}
    if auth is None:
        return dict(base, error="SYNC_DISABLED")
    headers, proxy = auth
    cid, cname, _cols = await civ_pick_collection(headers, proxy)
    if cid is None:
        return dict(base, error="NO_COLLECTION")
    session = _session()
    remote = set()
    cursor = None
    for _page in range(CIV_COL_MAX_PAGES):
        inp = {"collectionId": cid, "limit": 100}
        if cursor:
            inp["cursor"] = cursor
        status, data = await _civ_trpc(session, "collection.getAllCollectionItems", inp, headers, proxy)
        if not isinstance(data, dict) or not isinstance(data.get("collectionItems"), list):
            return dict(base, error="AUTH_FAILED" if status in (401, 403) else "UPSTREAM_FAILED", collection=cname)
        for row in data["collectionItems"]:
            if isinstance(row, dict) and isinstance(row.get("data"), dict) and row["data"].get("id") is not None:
                remote.add(str(row["data"]["id"]))
        nxt = data.get("nextCursor")
        if not nxt or nxt == cursor:
            break
        cursor = nxt
    else:
        # 收藏夹条目超过上限：远端列表不完整，这时候上传会把已经在夹里的再传一遍，直接报错
        return dict(base, error="TOO_MANY", collection=cname)
    favorites = load_favorites()
    todo = [iid for iid, it in favorites.items()
            if iid not in remote and isinstance(it, dict) and it.get("type") in (None, "", "image")
            and str(it.get("id", "")).isdigit()]
    uploaded = skipped = failed = 0
    for start in range(0, len(todo), CIV_UPLOAD_CHUNK):
        batch = []
        for iid in todo[start:start + CIV_UPLOAD_CHUNK]:
            # 已失效 / 不可见的图 C 站会“收下”却永远不显示，先筛掉
            _, info = await _civ_trpc(session, "image.get", {"id": int(iid)}, headers, proxy)
            if isinstance(info, dict) and info.get("availability") == "Public" and info.get("url"):
                batch.append(int(iid))
            else:
                skipped += 1
        if not batch:
            continue
        _, data = await _civ_trpc(session, "collection.bulkSaveItems",
                                  {"collectionId": cid, "imageIds": batch}, headers, proxy)
        if not isinstance(data, dict):
            failed += len(batch)
            continue
        count = data.get("count")
        if count != len(batch):
            # count = C 站实际收下的张数。没收下的（已失效等）不能标记成已关联，
            # 否则下次同步会把它们当成“C 站已移出”而从本地删掉。
            # 部分成功时 C 站不说收了哪几张：这批都不标记，收下的下次同步会拉回来，没收的下次上传再试。
            if isinstance(count, int) and 0 < count < len(batch):
                uploaded += count
                failed += len(batch) - count
            else:
                failed += len(batch)
            continue
        # 标记成已关联：之后在 C 站把它移出收藏夹，同步时本地也会跟着删
        favorites = load_favorites()
        now = time.time()
        for num in batch:
            it = favorites.get(str(num))
            if isinstance(it, dict):
                it["civ_collection_id"] = cid
                it["civ_synced_at"] = now
        save_favorites(favorites)
        uploaded += len(batch)
    print(f"CivitaiGallery: 上传本地收藏到 C 站「{cname}」成功 {uploaded} 跳过 {skipped} 失败 {failed}")
    return {"uploaded": uploaded, "skipped": skipped, "failed": failed, "error": None, "collection": cname}


@prompt_server.routes.post("/super_civitai_gallery/upload_local_favorites")
async def upload_local_favorites_api(request):
    """手动上传：把本地收藏里还没进 C 站收藏夹的图片补上去。"""
    if _civ_auth() is None:
        return web.json_response({"status": "error", "message": "未开启 C 站收藏同步",
                                  "reason": "SYNC_DISABLED"}, status=400)
    global _civ_fav_sync_lock
    if _civ_fav_sync_lock is None:
        _civ_fav_sync_lock = asyncio.Lock()
    async with _civ_fav_sync_lock:
        return web.json_response(await upload_local_favorites())


async def civ_sync_favorite(item, item_id, add):
    """把一次 ★ / 取消 ★ 写到 C 站收藏夹。返回错误信息，成功为 None；任何失败都不影响本地收藏。"""
    auth = _civ_auth()
    if auth is None:
        return None
    if not isinstance(item, dict) or item.get("type") not in (None, "", "image"):
        return "C 站收藏夹只收图片，未同步"
    try:
        num = int(item_id)
    except (TypeError, ValueError):
        return "图片 ID 无效，未同步"
    headers, proxy = auth
    cid, _cname, _cols = await civ_pick_collection(headers, proxy)
    if cid is None:
        return "C 站账户下没有图片收藏夹"
    session = _session()
    if add:
        # 预检：已失效 / 不可见的图 C 站也会回 count:1，但收进去后收藏夹里根本显示不出来
        _, info = await _civ_trpc(session, "image.get", {"id": num}, headers, proxy)
        if not isinstance(info, dict) or info.get("availability") != "Public" or not info.get("url"):
            return "这张图在 C 站已失效，无法收藏"
        status, data = await _civ_trpc(session, "collection.bulkSaveItems",
                                       {"collectionId": cid, "imageIds": [num]}, headers, proxy)
        # count = 实际加入的条数；0 说明 C 站没收（图片已失效等），不算成功
        if isinstance(data, dict) and data.get("count", 1) != 0:
            # 记下来：之后在 C 站把它移出收藏夹，同步时会连带删掉本地这条
            favorites = load_favorites()
            if item_id in favorites:
                favorites[item_id]["civ_collection_id"] = cid
                favorites[item_id]["civ_synced_at"] = time.time()
                save_favorites(favorites)
            return None
    else:
        status, data = await _civ_trpc(session, "collection.removeFromCollection",
                                       {"collectionId": cid, "itemIds": [num], "type": "Image"}, headers, proxy)
        if isinstance(data, dict):
            return None
    print(f"CivitaiGallery: C站收藏同步写入失败 status={status}")
    return "写入 C 站收藏失败"


@prompt_server.routes.get("/super_civitai_gallery/get_sync_settings")
async def get_sync_settings(request):
    config = load_config()
    out = {
        "sync_enabled": bool(config.get("civitai_sync_favorites")),
        "has_api_key": bool(config.get("civitai_api_key")),
        "collections": [],
        "collection": "",
    }
    if out["sync_enabled"] and out["has_api_key"]:
        # 本地还没上传到 C 站收藏夹的图片数（弹窗里「上传本地收藏」按钮上显示）
        out["local_pending"] = sum(
            1 for it in load_favorites().values()
            if isinstance(it, dict) and not it.get("civ_collection_id")
            and it.get("type") in (None, "", "image"))
        try:
            _cid, cname, cols = await civ_pick_collection(*_civ_auth())
            out["collection"] = cname
            out["collections"] = cols
            # 用户在设置里明确选过的才回填；自动挑选的不回填，下拉框保持「自动」
            saved_id = load_config().get("civitai_collection_id")
            out["collection_id"] = saved_id if any(c["id"] == saved_id for c in cols) else None
        except Exception as e:
            print(f"CivitaiGallery: 读取 C 站收藏夹失败: {e}")
    return web.json_response(out)


@prompt_server.routes.post("/super_civitai_gallery/save_sync_settings")
async def save_sync_settings(request):
    try:
        data = await request.json()
        sync_enabled = bool(data.get("sync_enabled"))
        # 前端只在 Key 变化时带上 api_key；留空表示沿用已保存的
        api_key = str(data.get("api_key") or "").strip()
        config = load_config()
        if api_key:
            config["civitai_api_key"] = api_key
        if "collection_id" in data:
            try:
                config["civitai_collection_id"] = int(data["collection_id"])
            except (TypeError, ValueError):
                config.pop("civitai_collection_id", None)
        if sync_enabled and not config.get("civitai_api_key"):
            return web.json_response({"status": "error", "message": "需要先保存 Civitai API Key",
                                      "reason": "API_KEY_MISSING"}, status=400)
        config["civitai_sync_favorites"] = sync_enabled
        save_config(config)
        return web.json_response({"status": "success", "has_api_key": bool(config.get("civitai_api_key"))})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)


@prompt_server.routes.get("/super_civitai_gallery/preload_settings")
async def get_preload_settings(request):
    """读取 C 站预加载设置（后台预热张数 / 图片并发数）。"""
    try:
        config = load_config()
        return web.json_response({
            "status": "success",
            "prewarm_count": int(config.get("prewarm_count", PREWARM_MAX_ITEMS)),
            "image_concurrency": int(config.get("image_concurrency", 32)),
        })
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)


@prompt_server.routes.post("/super_civitai_gallery/preload_settings")
async def save_preload_settings(request):
    """保存 C 站预加载设置；保存后并发数在下次取图时重建会话生效，预热张数下次列表返回生效。"""
    try:
        data = await request.json()
        config = load_config()
        if "prewarm_count" in data:
            try:
                config["prewarm_count"] = min(120, max(0, int(data["prewarm_count"])))
            except (TypeError, ValueError):
                pass
        if "image_concurrency" in data:
            try:
                config["image_concurrency"] = min(64, max(2, int(data["image_concurrency"])))
            except (TypeError, ValueError):
                pass
        save_config(config)
        return web.json_response({
            "status": "success",
            "prewarm_count": config.get("prewarm_count", PREWARM_MAX_ITEMS),
            "image_concurrency": config.get("image_concurrency", 32),
        })
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)


@prompt_server.routes.post("/super_civitai_gallery/sync_civitai_favorites")
async def sync_civitai_favorites(request):
    """手动同步：强制回源拉一次 C 站收藏夹。"""
    if _civ_auth() is None:
        return web.json_response({"status": "error", "message": "未开启 C 站收藏同步",
                                  "reason": "SYNC_DISABLED"}, status=400)
    return web.json_response(await pull_civitai_favorites_locked(force=True))


@prompt_server.routes.post("/super_civitai_gallery/update_favorite_tags")
async def update_favorite_tags(request):
    try:
        data = await request.json()
        item_id = str(data.get("id"))
        tags = data.get("tags", [])
        if not item_id:
            return web.json_response({"status": "error", "message": "Missing item id"}, status=400)
            
        favorites = load_favorites()
        if item_id in favorites:
            favorites[item_id]['tags'] = tags
            save_favorites(favorites)
            return web.json_response({"status": "success"})
        else:
            return web.json_response({"status": "error", "message": "Item not in favorites"}, status=404)
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)

@prompt_server.routes.get("/super_civitai_gallery/get_all_favorite_tags")
async def get_all_favorite_tags(request):
    try:
        favorites = load_favorites()
        all_tags = set()
        for item in favorites.values():
            tags = item.get("tags")
            if isinstance(tags, list):
                for tag in tags:
                    all_tags.add(tag)
        
        sorted_tags = sorted(list(all_tags), key=lambda s: s.lower())
        return web.json_response({"tags": sorted_tags})
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)

@prompt_server.routes.get("/super_civitai_gallery/download_progress")
async def get_download_progress(request):
    task_id = request.query.get('task_id')
    if not task_id or task_id not in download_tasks:
        return web.json_response({"status": "not_found"}, status=404)
    
    task = download_tasks[task_id]

    if task["status"] in ["completed", "error", "cancelled"]:
        async def cleanup():
            await asyncio.sleep(5)
            if task_id in download_tasks:
                del download_tasks[task_id]
        asyncio.create_task(cleanup())
        
    return web.json_response(task)

@prompt_server.routes.post("/super_civitai_gallery/cancel_download")
async def cancel_download(request):
    try:
        data = await request.json()
        task_id = data.get("task_id")
        if task_id and task_id in download_tasks:
            download_tasks[task_id]["cancel_requested"] = True
            download_tasks[task_id]["status"] = "cancelling"
            print(f"CivitaiGallery: Cancellation requested for task {task_id}")
            return web.json_response({"status": "cancellation_requested"})
        return web.json_response({"status": "task_not_found"}, status=404)
    except Exception as e:
        return web.json_response({"status": "error", "message": str(e)}, status=500)

@prompt_server.routes.post("/super_civitai_gallery/check_video_workflow")
async def check_video_workflow(request):
    data = await request.json()
    video_url = data.get("url")
    if not video_url:
        return web.json_response({"has_workflow": False, "error": "URL is missing"}, status=400)

    try:
        headers = {'Range': 'bytes=0-4194304'} 
        proxy = _resolve_proxy()
        async with aiohttp.ClientSession() as session:
            async with session.get(video_url, headers=headers, proxy=proxy) as response:
                if response.status >= 400 and response.status != 416:
                     return web.json_response({"has_workflow": False, "error": f"Failed to fetch video chunk, status: {response.status}"})
                
                chunk = await response.content.read()
                has_workflow = b'"workflow":' in chunk or b'"prompt":' in chunk
                
                return web.json_response({"has_workflow": has_workflow})
    except Exception as e:
        return web.json_response({"has_workflow": False, "error": str(e)}, status=500)

@prompt_server.routes.get("/super_civitai_gallery/get_video_for_workflow")
async def get_video_for_workflow(request):
    video_url = request.query.get('url')
    if not video_url:
        return web.Response(status=400, text="Missing video URL")
    
    try:
        proxy = _resolve_proxy()
        async with aiohttp.ClientSession() as session:
            async with session.get(video_url, proxy=proxy) as response:
                if response.status != 200:
                    return web.Response(status=response.status, text=f"Failed to fetch video from source: {response.reason}")
                
                data = await response.read()
                filename = video_url.split('/')[-1].split('?')[0] or "video_with_workflow.mp4"

                return web.Response(
                    body=data,
                    content_type=response.content_type,
                    headers={"Content-Disposition": f"attachment; filename=\"{filename}\""}
                )
    except Exception as e:
        return web.Response(status=500, text=str(e))

NODE_CLASS_MAPPINGS = { "SuperCivitaiGalleryNode": SuperCivitaiGalleryNode }
NODE_DISPLAY_NAME_MAPPINGS = { "SuperCivitaiGalleryNode": "lyw-Super Civitai Images Gallery" }
