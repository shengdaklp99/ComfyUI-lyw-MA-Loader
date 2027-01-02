import requests
import json
import folder_paths
from server import PromptServer
from aiohttp import web
import time
import threading
import asyncio
import torch
import io
import urllib.request
import urllib.parse
import numpy as np
from PIL import Image
import os
import csv
import re
from requests.auth import HTTPBasicAuth
import urllib3
from pathlib import Path
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from ..utils.logger import get_logger
from .site_adapters import get_site_adapter
from .site_clients import DanbooruHttpClient, GelbooruHttpClient
from .post_cache import get_gallery_post_cache
from functools import partial

# 「历史」存储（每个画廊节点各自一份）
try:
    from ..shared.history_store import (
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

_HISTORY_DIR = os.path.dirname(os.path.abspath(__file__))
# C站历史桶的目录与 C站 get_history 路由一致（py/，history_civitai.json）
_CIV_HISTORY_DIR = os.path.dirname(_HISTORY_DIR)

logger = get_logger(__name__)

# P站（Pixiv AI 作品聚合）站源后端：路由 + 图片代理 / 节点出图的取图实现
try:
    from . import pixiv_gallery as _pixiv_gallery
except Exception as _pixiv_import_err:  # noqa: BLE001
    _pixiv_gallery = None
    logger.warning(f"[Pixiv] 站源模块加载失败: {_pixiv_import_err}")

# 导入数据库管理器
try:
    from ..shared.db.db_manager import get_db_manager
except Exception as e:  # noqa: BLE001 - hot reload may raise KeyError, not ImportError
    logger.warning(f"[Autocomplete] 无法导入数据库管理器，将仅使用远程API模式: {e}")
    get_db_manager = None

# 共享图片缩略图缓存（24h / 500MB）
try:
    from ..shared.image_cache import get_or_fetch as _cached_image_fetch, CACHE_TTL
    from ..shared import image_cache as _image_cache
except Exception as e:  # noqa: BLE001
    logger.warning(f"[ImageCache] 无法导入图片缓存，image_proxy 将退回直连: {e}")
    _cached_image_fetch = None
    _image_cache = None
    CACHE_TTL = 86400

# 禁用 SSL 警告（如果需要禁用证书验证）
urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

REDACTED_QUERY_KEYS = {"api_key", "key", "login", "password", "token", "user_id"}

HTTP_STATUS_HINTS = {
    400: ("请求参数不太对", "检查标签、页码或筛选条件是否包含站点不支持的写法。"),
    401: ("认证失败", "检查 User ID、用户名或 API Key 是否填错，必要时重新生成 API Key。"),
    403: ("访问被拒绝", "站点可能拦截了当前网络/IP、权限不足，或触发了 Cloudflare/防爬策略。"),
    404: ("资源不存在", "图片、收藏记录或接口路径可能已经不存在。"),
    408: ("请求超时", "网络太慢或站点没有及时响应，可以稍后重试。"),
    409: ("请求冲突", "资源状态可能已经改变，刷新后再试一次。"),
    422: ("站点拒绝了这次操作", "通常是重复收藏、标签参数无效，或站点返回了校验错误。"),
    423: ("资源被锁定", "站点暂时不允许修改该资源。"),
    425: ("请求过早", "稍等几秒再试，避免站点把请求判定为异常。"),
    429: ("请求过于频繁", "已经触发限流，请降低刷新/翻页速度，等一会儿再试。"),
    500: ("站点内部错误", "对方服务器出错了，通常只能稍后再试。"),
    502: ("网关错误", "站点或中间网关暂时不稳定，可以稍后重试。"),
    503: ("服务暂不可用", "站点可能在维护、限流，或当前 IP 被临时挡住。"),
    504: ("网关超时", "站点响应太慢，可能是网络链路或服务器拥堵。"),
}


def _redact_url(raw_url):
    if not raw_url:
        return ""
    try:
        parsed = urllib.parse.urlsplit(str(raw_url))
        safe_query = []
        for key, value in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True):
            safe_query.append((key, "***" if key.lower() in REDACTED_QUERY_KEYS else value))
        return urllib.parse.urlunsplit((
            parsed.scheme,
            parsed.netloc,
            parsed.path,
            urllib.parse.urlencode(safe_query),
            parsed.fragment,
        ))
    except Exception:
        return str(raw_url)


def _response_excerpt(response, limit=500):
    if response is None:
        return ""
    try:
        text = response.text or ""
    except Exception:
        return ""
    return text[:limit]


def _classify_request_exception(exc):
    if isinstance(exc, requests.exceptions.Timeout):
        return "timeout"
    if isinstance(exc, requests.exceptions.SSLError):
        return "ssl"
    if isinstance(exc, requests.exceptions.ConnectionError):
        return "connection"
    if isinstance(exc, requests.exceptions.HTTPError):
        return "http"
    return "request"


def build_gallery_error_payload(source, action, exc=None, response=None, message=None, retries_exhausted=False, retry_count=None):
    if response is None:
        response = getattr(exc, "response", None)
    status_code = getattr(response, "status_code", None)
    status_title, status_advice = HTTP_STATUS_HINTS.get(status_code, ("网络请求失败", "检查网络、代理、DNS 或稍后重试。"))
    site_name = "Gelbooru" if (source or "").lower() == "gelbooru" else "Danbooru"
    category = _classify_request_exception(exc) if exc else ("http" if status_code else "unknown")

    if category == "timeout":
        status_title = "请求超时"
        status_advice = "站点响应太慢，建议稍后重试；如果经常出现，可以检查代理或网络质量。"
    elif category == "connection":
        status_title = "连接失败"
        status_advice = "无法连到站点，可能是 DNS/代理/IP 质量、网络中断，或站点临时拦截。"
    elif category == "ssl":
        status_title = "SSL 连接失败"
        status_advice = "证书校验或 HTTPS 握手失败，常见于代理、抓包工具或系统证书异常。"

    if retries_exhausted:
        summary = f"{site_name} {action}失败：已达到最大尝试次数，最后一次结果是{status_title}。"
    else:
        summary = message or f"{site_name} {action}失败：{status_title}。"

    raw_exception = f"{type(exc).__name__}: {exc}" if exc is not None else ""
    if not raw_exception and response is not None:
        raw_exception = f"HTTP {status_code}: {getattr(response, 'reason', '')}".strip()

    details = {
        "source": site_name,
        "action": action,
        "category": category,
        "status_code": status_code,
        "status_hint": status_title,
        "retries_exhausted": bool(retries_exhausted),
        "retry_count": retry_count,
        "url": _redact_url(getattr(getattr(response, "request", None), "url", "") or getattr(response, "url", "")),
        "raw_exception": raw_exception,
        "response_excerpt": _response_excerpt(response),
    }

    return {
        "error": summary,
        "error_info": {
            "title": f"{site_name} 连接详情",
            "summary": summary,
            "causes": [
                status_advice,
                "如果只有 Gelbooru 经常失败，可能与当前 IP 信誉、地区网络或站点反爬策略有关。",
                "如果 Danbooru/Gelbooru 都失败，优先检查本机网络、代理软件、DNS 和防火墙。",
            ],
            "suggestions": [
                "稍等 30-120 秒后重试，避免连续刷新触发限流。",
                "确认代理/网络可以直接打开对应站点页面。",
                "如果使用收藏或私有内容，重新检查 User ID/API Key 是否正确。",
            ],
            "tip": "看不懂也没关系，把详情复制给 AI 问问。它很擅长把这些小刺猬一样的报错梳顺。",
            "details": details,
        },
    }

# Danbooru API文档链接 https://danbooru.donmai.us/wiki_pages/help:api

# Danbooru API的基础URL
BASE_URL = "https://danbooru.donmai.us"

_danbooru_client = DanbooruHttpClient()
_gelbooru_client = GelbooruHttpClient()

# Gelbooru 公开 HTML 页列表固定每页 42 张，pid 为该页首张图片的偏移量
GELBOORU_PUBLIC_PAGE_SIZE = 42

def _danbooru_request(method, url, **kwargs):
    """Compatibility wrapper for the isolated Danbooru transport."""
    return _danbooru_client.request(method, url, **kwargs)


def _gelbooru_request(method, url, request_kind="api", display_all=False, force_refresh=False, **kwargs):
    """Route Gelbooru traffic through its own sessions and throttles."""
    return _gelbooru_client.request(
        method,
        url,
        request_kind=request_kind,
        display_all=display_all,
        force_refresh=force_refresh,
        **kwargs,
    )


async def _run_http_request(request_func, *args, **kwargs):
    """Run a synchronous site client without blocking aiohttp's event loop."""
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, partial(request_func, *args, **kwargs))

# 获取插件目录路径
# 获取当前文件所在目录
PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
SETTINGS_FILE = os.path.join(PLUGIN_DIR, "settings.json")

def load_settings():
    """从本地文件加载所有设置"""
    default_settings = {
        "language": "zh",
        "blacklist": [],
        "filter_tags": [
            "watermark", "sample_watermark", "weibo_username", "weibo", "weibo_logo",
            "weibo_watermark", "censored", "mosaic_censoring", "artist_name", "twitter_username"
        ],
        "filter_enabled": True,
        "gelbooru_display_all_site_content": False,
        "favorites": [],
        "debug_mode": False,
        "cache_enabled": True,
        "max_cache_age": 3600,
        "persistent_post_cache_age": 2592000,
        "default_page_size": 20,
        "autocomplete_enabled": True,
        "tooltip_enabled": True,
        "autocomplete_max_results": 20,
        "selected_categories": ["copyright", "character", "general"],
        "source_site": "danbooru"
    }

    try:
        if os.path.exists(SETTINGS_FILE):
            with open(SETTINGS_FILE, 'r', encoding='utf-8') as f:
                data = json.load(f)
                for field in _AUTH_KEYS:
                    data.pop(field, None)
                for key, value in default_settings.items():
                    if key not in data:
                        data[key] = value
                return data
    except Exception as e:
        logger.error(f"加载设置失败: {e}")

    return default_settings

def load_autocomplete_config():
    """加载自动补全配置（用于数据库优先+API fallback机制）"""
    # 默认配置
    default_config = {
        "offline_mode": {
            "enabled": True,
            "fallback_to_remote": True,
            "remote_timeout_ms": 2000  # 2秒超时
        },
        "cache": {
            "use_database_query": True
        }
    }

    # 尝试从多个位置加载配置
    config_paths = [
        Path(PLUGIN_DIR) / "config.json",
        Path(PLUGIN_DIR).parent / "config.json",
    ]

    for config_path in config_paths:
        if config_path.exists():
            try:
                with open(config_path, 'r', encoding='utf-8') as f:
                    loaded = json.load(f)
                    # 深度合并配置
                    if "offline_mode" in loaded:
                        default_config["offline_mode"].update(loaded["offline_mode"])
                    if "cache" in loaded:
                        default_config["cache"].update(loaded["cache"])
                    logger.info(f"[Autocomplete] 加载配置: {config_path}")
                    return default_config
            except Exception as e:
                logger.warning(f"[Autocomplete] 配置文件加载失败 {config_path}: {e}")

    logger.info("[Autocomplete] 使用默认配置")
    return default_config

def save_settings(settings):
    """保存所有设置到本地文件"""
    try:
        if not os.path.exists(_AUTH_PATH):
            existing = _load_gallery_accounts()
            if any(existing.values()):
                _save_gallery_accounts(existing)
        _write_private(SETTINGS_FILE, {k: v for k,v in settings.items() if k not in _AUTH_KEYS})
        return True
    except Exception as e:
        logger.error(f"保存设置失败: {e}")
        return False

# 只迁移本插件早期配置，不扫描其他插件。私有文件存在后，空值也优先。
from ...utils import USER_DIR as _MA_USER_DIR, _write_json_atomic as _write_private
_AUTH_PATH = os.path.join(_MA_USER_DIR, "gallery_auth.json")
_AUTH_KEYS = ("danbooru_username", "danbooru_api_key", "gelbooru_user_id", "gelbooru_api_key")


def _load_gallery_accounts():
    path = _AUTH_PATH if os.path.exists(_AUTH_PATH) else SETTINGS_FILE
    if not os.path.exists(path):
        return {}
    with open(path, "r", encoding="utf-8-sig") as stream:
        data = json.load(stream)
    if not isinstance(data, dict):
        raise ValueError("Invalid account settings")
    return {key: str(data.get(key) or "") for key in _AUTH_KEYS}


def _save_gallery_accounts(settings):
    _write_private(_AUTH_PATH, {key: str(settings.get(key) or "") for key in _AUTH_KEYS})
    return True


def load_user_auth():
    settings = _load_gallery_accounts()
    return settings.get("danbooru_username", ""), settings.get("danbooru_api_key", "")


def save_user_auth(username, api_key):
    settings = _load_gallery_accounts()
    settings.update(danbooru_username=username, danbooru_api_key=api_key)
    return _save_gallery_accounts(settings)


def load_gelbooru_auth():
    settings = _load_gallery_accounts()
    return settings.get("gelbooru_user_id", ""), settings.get("gelbooru_api_key", "")


def save_gelbooru_auth(user_id, api_key):
    settings = _load_gallery_accounts()
    settings.update(gelbooru_user_id=user_id, gelbooru_api_key=api_key)
    return _save_gallery_accounts(settings)


def get_site_credentials(adapter):
    """返回站点适配器需要的认证参数。Danbooru 使用 HTTP Basic Auth，Gelbooru 使用 query 参数。"""
    if adapter.key == "gelbooru":
        user_id, api_key = load_gelbooru_auth()
        return {"user_id": user_id, "api_key": api_key}
    return {}

def has_required_site_credentials(adapter, credentials):
    """检查当前站点适配器的必要凭据是否已配置。"""
    if adapter.key == "gelbooru":
        return bool(credentials.get("user_id") and credentials.get("api_key"))
    return True

def load_favorites():
    """从统一设置文件加载收藏列表"""
    settings = load_settings()
    return settings.get("favorites", [])

def save_favorites(favorites):
    """保存收藏列表到统一设置文件"""
    settings = load_settings()
    settings["favorites"] = favorites
    return save_settings(settings)

def load_language():
    """从统一设置文件加载语言设置"""
    settings = load_settings()
    return settings.get("language", "zh")

def save_language(language):
    """保存语言设置到统一设置文件"""
    settings = load_settings()
    settings["language"] = language
    return save_settings(settings)

def load_blacklist():
    """从统一设置文件加载黑名单"""
    settings = load_settings()
    return settings.get("blacklist", [])

def save_blacklist(blacklist_items):
    """保存黑名单到统一设置文件"""
    settings = load_settings()
    settings["blacklist"] = blacklist_items
    return save_settings(settings)

def load_filter_tags():
    """从统一设置文件加载提示词过滤设置"""
    settings = load_settings()
    return settings.get("filter_tags", []), settings.get("filter_enabled", True)

def save_filter_tags(filter_tags, enabled):
    """保存提示词过滤设置到统一设置文件"""
    settings = load_settings()
    settings["filter_tags"] = filter_tags
    settings["filter_enabled"] = enabled
    return save_settings(settings)

def _apply_image_cache_config(settings):
    """把界面里的缓存设置同步到共享缩略图 / 放大镜大图缓存模块（不依赖重启）。"""
    try:
        if _image_cache is not None:
            _image_cache.configure(
                site_max_entries=settings.get("thumb_cache_site_count", 1500),
                max_bytes_mb=settings.get("thumb_cache_max_mb", 500),
                ttl_hours=settings.get("thumb_cache_ttl_hours", 24),
                big_site_max_entries=settings.get("big_cache_site_count", 200),
                big_max_bytes_mb=settings.get("big_cache_max_mb", 500),
                big_ttl_hours=settings.get("big_cache_ttl_hours", 72),
            )
    except Exception as e:  # noqa: BLE001
        logger.debug(f"[ImageCache] 应用界面缓存设置失败: {e}")


def load_ui_settings():
    """从统一设置文件加载UI设置"""
    settings = load_settings()
    out = {
        "autocomplete_enabled": settings.get("autocomplete_enabled", True),
        "tooltip_enabled": settings.get("tooltip_enabled", True),
        "autocomplete_max_results": settings.get("autocomplete_max_results", 20),
        "selected_categories": settings.get("selected_categories", ["copyright", "character", "general"]),
        "multi_select_enabled": settings.get("multi_select_enabled", False),
        "source_site": settings.get("source_site", "danbooru"),
        "gelbooru_display_all_site_content": settings.get("gelbooru_display_all_site_content", False),
        "prewarm_count": settings.get("prewarm_count", 24),
        "image_concurrency": settings.get("image_concurrency", 16),
        "thumb_width": settings.get("thumb_width", 200),
        "cache_history_count": settings.get("cache_history_count", 100),
        "cache_workflow_count": settings.get("cache_workflow_count", 500),
        "cache_favorites_count": settings.get("cache_favorites_count", 500),
        "cache_card_count": settings.get("cache_card_count", 2000),
        "thumb_cache_site_count": settings.get("thumb_cache_site_count", 1500),
        "thumb_cache_max_mb": settings.get("thumb_cache_max_mb", 500),
        "thumb_cache_ttl_hours": settings.get("thumb_cache_ttl_hours", 24),
        "big_cache_site_count": settings.get("big_cache_site_count", 200),
        "big_cache_max_mb": settings.get("big_cache_max_mb", 500),
        "big_cache_ttl_hours": settings.get("big_cache_ttl_hours", 72),
        "browser_mem_blob_max": settings.get("browser_mem_blob_max", 1500),
        "browser_image_cache_ttl_hours": settings.get("browser_image_cache_ttl_hours", 24),
    }
    _apply_image_cache_config(out)
    return out

def save_ui_settings(ui_settings):
    """保存UI设置到统一设置文件"""
    settings = load_settings()
    settings["autocomplete_enabled"] = ui_settings.get("autocomplete_enabled", True)
    settings["tooltip_enabled"] = ui_settings.get("tooltip_enabled", True)
    settings["autocomplete_max_results"] = ui_settings.get("autocomplete_max_results", 20)
    settings["selected_categories"] = ui_settings.get("selected_categories", ["copyright", "character", "general"])
    settings["multi_select_enabled"] = ui_settings.get("multi_select_enabled", False)
    settings["source_site"] = ui_settings.get("source_site", "danbooru")
    settings["gelbooru_display_all_site_content"] = ui_settings.get("gelbooru_display_all_site_content", False)
    settings["prewarm_count"] = ui_settings.get("prewarm_count", 24)
    settings["image_concurrency"] = ui_settings.get("image_concurrency", 16)
    try:
        tw = int(ui_settings.get("thumb_width", 200))
    except Exception:
        tw = 200
    settings["thumb_width"] = min(512, max(96, tw))
    def _clamp_int(key, default, lo, hi):
        try:
            v = int(ui_settings.get(key, default))
        except Exception:
            v = default
        return min(hi, max(lo, v))
    settings["cache_history_count"] = _clamp_int("cache_history_count", 100, 10, 5000)
    settings["cache_workflow_count"] = _clamp_int("cache_workflow_count", 500, 20, 20000)
    settings["cache_favorites_count"] = _clamp_int("cache_favorites_count", 500, 20, 20000)
    settings["cache_card_count"] = _clamp_int("cache_card_count", 2000, 20, 20000)
    settings["thumb_cache_site_count"] = _clamp_int("thumb_cache_site_count", 1500, 100, 20000)
    settings["thumb_cache_max_mb"] = _clamp_int("thumb_cache_max_mb", 500, 50, 5000)
    settings["thumb_cache_ttl_hours"] = _clamp_int("thumb_cache_ttl_hours", 24, 1, 720)
    settings["big_cache_site_count"] = _clamp_int("big_cache_site_count", 200, 10, 20000)
    settings["big_cache_max_mb"] = _clamp_int("big_cache_max_mb", 500, 50, 5000)
    settings["big_cache_ttl_hours"] = _clamp_int("big_cache_ttl_hours", 72, 1, 720)
    settings["browser_mem_blob_max"] = _clamp_int("browser_mem_blob_max", 1500, 100, 10000)
    settings["browser_image_cache_ttl_hours"] = _clamp_int("browser_image_cache_ttl_hours", 24, 1, 720)
    ok = save_settings(settings)
    if ok:
        _apply_image_cache_config(settings)
    return ok

# ================================
# Tag翻译系统
# ================================

class TagTranslationSystem:
    """Tag翻译系统，负责加载、处理和查询汉化数据"""
    
    def __init__(self):
        self.en_to_cn = {}  # 英文->中文映射
        self.cn_to_en = {}  # 中文->英文映射
        self.cn_search_index = {}  # 中文搜索索引
        self.loaded = False
        self._translation_cache = {}  # 翻译缓存
        self._search_cache = {}  # 搜索缓存
        self.max_cache_size = 1000  # 最大缓存条目数
        
    def load_translation_data(self):
        """加载所有汉化数据文件"""
        if self.loaded:
            return True
            
        try:
            zh_cn_dir = os.path.join(PLUGIN_DIR, "zh_cn")
            
            # 加载JSON格式数据
            self._load_json_data(zh_cn_dir)
            # 加载CSV格式数据
            self._load_csv_data(zh_cn_dir)
            # 加载角色CSV数据
            self._load_character_csv_data(zh_cn_dir)
            
            # 构建下划线匹配映射
            self._build_underscore_variants()
            # 构建中文搜索索引
            self._build_chinese_search_index()
            
            self.loaded = True
            return True
            
        except Exception as e:
            logger.error(f"[翻译系统] 加载失败: {e}")
            return False
    
    def _load_json_data(self, zh_cn_dir):
        """加载JSON格式的翻译数据"""
        json_file = os.path.join(zh_cn_dir, "all_tags_cn.json")
        if os.path.exists(json_file):
            try:
                with open(json_file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    for en_tag, cn_tag in data.items():
                        if en_tag and cn_tag:
                            self.en_to_cn[en_tag.strip()] = cn_tag.strip()
                            self.cn_to_en[cn_tag.strip()] = en_tag.strip()
            except Exception as e:
                logger.error(f"[翻译系统] JSON加载失败: {e}")
    
    def _load_csv_data(self, zh_cn_dir):
        """加载CSV格式的翻译数据"""
        csv_file = os.path.join(zh_cn_dir, "danbooru.csv")
        if os.path.exists(csv_file):
            try:
                with open(csv_file, 'r', encoding='utf-8') as f:
                    reader = csv.reader(f)
                    count = 0
                    for row in reader:
                        if len(row) >= 2 and row[0] and row[1]:
                            en_tag = row[0].strip()
                            cn_tag = row[1].strip()
                            # 如果已存在翻译，跳过（保持第一个找到的）
                            if en_tag not in self.en_to_cn:
                                self.en_to_cn[en_tag] = cn_tag
                            if cn_tag not in self.cn_to_en:
                                self.cn_to_en[cn_tag] = en_tag
                            count += 1
            except Exception as e:
                logger.error(f"[翻译系统] CSV加载失败: {e}")
    
    def _load_character_csv_data(self, zh_cn_dir):
        """加载角色CSV格式的翻译数据（格式：中文名称,英文tag）"""
        csv_file = os.path.join(zh_cn_dir, "wai_characters.csv")
        if os.path.exists(csv_file):
            try:
                with open(csv_file, 'r', encoding='utf-8') as f:
                    reader = csv.reader(f)
                    count = 0
                    for row in reader:
                        if len(row) >= 2 and row[0] and row[1]:
                            cn_tag = row[0].strip()
                            en_tag = row[1].strip()
                            # 如果已存在翻译，跳过（保持第一个找到的）
                            if en_tag not in self.en_to_cn:
                                self.en_to_cn[en_tag] = cn_tag
                            if cn_tag not in self.cn_to_en:
                                self.cn_to_en[cn_tag] = en_tag
                            count += 1
            except Exception as e:
                logger.error(f"[翻译系统] 角色CSV加载失败: {e}")
    
    def _build_underscore_variants(self):
        """构建下划线变体映射，处理有无下划线的匹配问题"""
        variants_to_add = {}
        
        for en_tag, cn_tag in list(self.en_to_cn.items()):
            # 为有下划线的tag生成无下划线版本
            if '_' in en_tag:
                no_underscore = en_tag.replace('_', '')
                if no_underscore not in self.en_to_cn:
                    variants_to_add[no_underscore] = cn_tag
            
            # 为无下划线的tag生成可能的下划线版本（基于常见模式）
            else:
                # 在数字和字母之间添加下划线 (如: 1girl -> 1_girl)
                with_underscore = re.sub(r'(\d)([a-zA-Z])', r'\1_\2', en_tag)
                if with_underscore != en_tag and with_underscore not in self.en_to_cn:
                    variants_to_add[with_underscore] = cn_tag
        
        # 添加变体到主字典
        self.en_to_cn.update(variants_to_add)
    
    def _build_chinese_search_index(self):
        """构建中文搜索索引，支持部分匹配"""
        for cn_tag in self.cn_to_en.keys():
            # 为中文tag的每个字符建立索引
            for i, char in enumerate(cn_tag):
                if char not in self.cn_search_index:
                    self.cn_search_index[char] = set()
                self.cn_search_index[char].add(cn_tag)
                
                # 也为子字符串建立索引（2-3字符的组合）
                for length in [2, 3]:
                    if i + length <= len(cn_tag):
                        substring = cn_tag[i:i + length]
                        if substring not in self.cn_search_index:
                            self.cn_search_index[substring] = set()
                        self.cn_search_index[substring].add(cn_tag)
        
        # 转换set为list以便JSON序列化
        for key in self.cn_search_index:
            self.cn_search_index[key] = list(self.cn_search_index[key])
            
    
    def translate_tag(self, en_tag):
        """翻译单个英文tag到中文"""
        if not self.loaded:
            self.load_translation_data()
        
        tag_key = en_tag.strip()
        
        # 检查缓存
        if tag_key in self._translation_cache:
            return self._translation_cache[tag_key]
        
        # 查找翻译
        translation = self.en_to_cn.get(tag_key)
        
        # 添加到缓存
        if len(self._translation_cache) < self.max_cache_size:
            self._translation_cache[tag_key] = translation
        
        return translation
    
    def translate_tags_batch(self, en_tags):
        """批量翻译英文tags"""
        if not self.loaded:
            self.load_translation_data()
        
        result = {}
        for tag in en_tags:
            translation = self.en_to_cn.get(tag.strip())
            if translation:
                result[tag] = translation
        return result
    
    def search_chinese_tags(self, query, limit=10):
        """搜索中文tag，返回匹配的中文tag及对应英文tag，支持模糊搜索"""
        if not self.loaded:
            self.load_translation_data()
        
        query = query.strip()
        if not query:
            return []
        
        # 检查搜索缓存
        cache_key = f"{query}:{limit}"
        if cache_key in self._search_cache:
            return self._search_cache[cache_key]
        
        matches = {}  # 使用字典存储匹配结果和权重
        
        # 1. 精确匹配（权重10）
        if query in self.cn_to_en:
            matches[query] = 10
        
        # 2. 前缀匹配（权重8）
        for cn_tag in self.cn_to_en.keys():
            if cn_tag.startswith(query) and cn_tag not in matches:
                matches[cn_tag] = 8
        
        # 3. 索引匹配（权重6）
        if query in self.cn_search_index:
            for cn_tag in self.cn_search_index[query]:
                if cn_tag not in matches:
                    matches[cn_tag] = 6
        
        # 4. 包含匹配（权重4）
        for cn_tag in self.cn_to_en.keys():
            if query in cn_tag and cn_tag not in matches:
                matches[cn_tag] = 4
        
        # 5. 模糊匹配（权重2）- 支持字符顺序模糊匹配
        if len(query) >= 2:
            query_chars = set(query)
            for cn_tag in self.cn_to_en.keys():
                if cn_tag not in matches:
                    tag_chars = set(cn_tag)
                    # 如果查询字符的50%以上都在tag中，认为是模糊匹配
                    if len(query_chars & tag_chars) / len(query_chars) >= 0.5:
                        matches[cn_tag] = 2
        
        # 6. 部分字符匹配（权重1）
        for char in query:
            if char in self.cn_search_index:
                for cn_tag in self.cn_search_index[char]:
                    if cn_tag not in matches:
                        matches[cn_tag] = 1
        
        # 按权重和长度排序
        sorted_matches = sorted(matches.items(), key=lambda x: (-x[1], len(x[0])))
        
        # 转换为结果格式并限制数量
        results = []
        for cn_tag, weight in sorted_matches[:limit]:
            en_tag = self.cn_to_en.get(cn_tag)
            if en_tag:
                results.append({
                    'chinese': cn_tag,
                    'english': en_tag,
                    'weight': weight
                })
        
        # 添加到缓存
        if len(self._search_cache) < self.max_cache_size:
            self._search_cache[cache_key] = results
        
        return results

# 全局翻译系统实例
translation_system = TagTranslationSystem()

# 预加载翻译数据
def preload_translation_data():
    """预加载翻译数据，在服务器启动时调用"""
    try:
        success = translation_system.load_translation_data()
        if not success:
            logger.warning("[翻译系统] 预加载失败")
    except Exception as e:
        logger.error(f"[翻译系统] 预加载异常: {e}")

# 在模块加载时预加载翻译数据
preload_translation_data()

def check_network_connection(source="danbooru"):
    """Check network connectivity for the selected gallery source."""
    adapter = get_site_adapter(source)
    try:
        # 使用一个简单的公开API端点来检测连接
        if adapter.key == "gelbooru":
            ui_settings = load_ui_settings()
            display_all = ui_settings.get("gelbooru_display_all_site_content", False)
            response = _gelbooru_request(
                "GET",
                adapter.posts_url,
                request_kind="public",
                display_all=display_all,
                params=adapter.build_public_posts_params("", 1, 1, None),
                timeout=(8, 10),
            )
            if response.status_code == 200:
                return True, False, None
            return False, True, build_gallery_error_payload(
                adapter.key,
                "network check",
                response=response,
                retries_exhausted=True,
                retry_count=1,
            )

        test_url = f"{BASE_URL}/posts.json?limit=1"
        response = _danbooru_request("GET", test_url, timeout=10)
        if response.status_code == 200:
            return True, False, None
        return False, True, build_gallery_error_payload(
            adapter.key,
            "network check",
            response=response,
            retries_exhausted=True,
            retry_count=1,
        )
    except requests.exceptions.Timeout as e:
        logger.error("网络连接超时")
        return False, True, build_gallery_error_payload(adapter.key, "network check", exc=e, retries_exhausted=True, retry_count=1)
    except requests.exceptions.RequestException as e:
        logger.error(f"网络连接失败: {e}")
        return False, True, build_gallery_error_payload(adapter.key, "network check", exc=e, retries_exhausted=True, retry_count=1)
    except Exception as e:
        logger.error(f"网络检测发生未知错误: {e}")
        return False, True, build_gallery_error_payload(adapter.key, "network check", exc=e, retries_exhausted=True, retry_count=1)

def verify_danbooru_auth(username, api_key):
    """验证Danbooru用户认证"""
    if not username or not api_key:
        return False, False
    try:
        test_url = f"{BASE_URL}/profile.json"
        response = _danbooru_request("GET", test_url, auth=HTTPBasicAuth(username, api_key), timeout=15)
        is_valid = response.status_code == 200
        return is_valid, False
    except Exception as e:
        logger.error(f"验证用户认证失败: {e}")
        return False, True

def get_user_favorites(username, api_key):
    """获取用户的收藏列表"""
    try:
        favorites_url = f"{BASE_URL}/favorites.json"
        response = _danbooru_request("GET", favorites_url, auth=HTTPBasicAuth(username, api_key), timeout=15)
        if response.status_code == 200:
            return response.json()
        return []
    except Exception as e:
        logger.error(f"获取用户收藏列表失败: {e}")
        return []

# --- 省略其他不相关的路由和函数以保持简洁 ---

def get_gelbooru_favorites(user_id, api_key, limit=1000):
    """Fetch Gelbooru favorite post IDs for the configured user."""
    if not user_id or not api_key:
        return []
    if not str(user_id).isdigit():
        raise ValueError("Gelbooru User ID must be numeric")

    adapter = get_site_adapter("gelbooru")
    credentials = {"user_id": user_id, "api_key": api_key}

    # Gelbooru's documented favorite DAPI may return an empty list for valid API
    # credentials, while the site's own favorites link uses the fav:<user_id> tag.
    favorite_posts = []
    page = 1
    per_page = min(max(int(limit), 1), 100)
    while len(favorite_posts) < limit:
        params = adapter.build_posts_params(f"fav:{user_id}", per_page, page, None)
        params = adapter.apply_auth_params(params, credentials)
        response = _gelbooru_request("GET", adapter.posts_url, request_kind="api", params=params, timeout=15)
        response.raise_for_status()
        posts = adapter.normalize_posts_response(response.json())
        if not posts:
            break
        favorite_posts.extend(str(post.get("id")) for post in posts if post.get("id"))
        if len(posts) < per_page:
            break
        page += 1

    if favorite_posts:
        return favorite_posts[:limit]

    all_ids = []
    page = 1

    while len(all_ids) < limit:
        params = adapter.build_favorites_params(user_id, per_page, page)
        params = adapter.apply_auth_params(params, credentials)
        response = _gelbooru_request("GET", adapter.posts_url, request_kind="api", params=params, timeout=15)
        if response.status_code == 401:
            raise requests.exceptions.HTTPError("Gelbooru favorite API authentication failed", response=response)
        response.raise_for_status()
        page_ids = adapter.normalize_favorites_response(response.json())
        if not page_ids:
            break
        all_ids.extend(page_ids)
        if len(page_ids) < per_page:
            break
        page += 1

    return all_ids[:limit]

def add_gelbooru_favorite(post_id, user_id, api_key):
    """Add a Gelbooru favorite via the site's favorite endpoint."""
    if not user_id or not api_key:
        return False, "请先在设置中配置 Gelbooru User ID 和 API Key"

    display_all = load_ui_settings().get("gelbooru_display_all_site_content", False)
    response = _gelbooru_request(
        "GET",
        "https://gelbooru.com/public/addfav.php",
        request_kind="api",
        display_all=display_all,
        params={"id": str(post_id), "user_id": user_id, "api_key": api_key},
        headers=_gelbooru_browser_headers("*/*"),
        timeout=(8, 15),
    )
    response.raise_for_status()
    body = (response.text or "").strip()
    if body == "1":
        return True, "已收藏，无需重复操作"
    if body == "2":
        return False, "Gelbooru 返回未登录；该站点的添加收藏接口可能不接受 API-only 认证"
    return True, "收藏成功"

def remove_gelbooru_favorite(post_id, user_id, api_key):
    """Remove a Gelbooru favorite via the site's favorite page endpoint."""
    if not user_id or not api_key:
        return False, "请先在设置中配置 Gelbooru User ID 和 API Key"

    display_all = load_ui_settings().get("gelbooru_display_all_site_content", False)
    response = _gelbooru_request(
        "GET",
        "https://gelbooru.com/index.php",
        request_kind="api",
        display_all=display_all,
        params={
            "page": "favorites",
            "s": "delete",
            "id": str(post_id),
            "user_id": user_id,
            "api_key": api_key,
        },
        headers=_gelbooru_browser_headers("text/html,*/*"),
        allow_redirects=False,
        timeout=(8, 15),
    )
    if response.status_code in (200, 302, 303):
        location = response.headers.get("Location", "")
        if "account" in location and "login" in location:
            return False, "Gelbooru 返回登录页；该站点的取消收藏接口可能不接受 API-only 认证"
        return True, "取消收藏成功"
    response.raise_for_status()
    return True, "取消收藏成功"

@PromptServer.instance.routes.post("/malora_gallery/favorites/add")
async def add_favorite(request):
    """添加收藏"""
    try:
        data = await request.json()
        post_id = data.get("post_id")
        source = data.get("source", "danbooru")
        adapter = get_site_adapter(source)

        if not post_id:
            return web.json_response({"success": False, "error": "缺少post_id"})

        if adapter.key == "gelbooru":
            user_id, gelbooru_api_key = load_gelbooru_auth()
            try:
                ok, message = await _run_http_request(
                    add_gelbooru_favorite,
                    post_id,
                    user_id,
                    gelbooru_api_key,
                )
                return web.json_response({"success": ok, "message": message, "error": None if ok else message})
            except requests.exceptions.Timeout as e:
                logger.error("[Gelbooru] 添加收藏请求超时")
                payload = {"success": False}
                payload.update(build_gallery_error_payload(adapter.key, "添加收藏", exc=e, retries_exhausted=True, retry_count=1))
                return web.json_response(payload)
            except requests.exceptions.RequestException as e:
                logger.error(f"[Gelbooru] 添加收藏请求失败: {type(e).__name__}")
                payload = {"success": False}
                payload.update(build_gallery_error_payload(adapter.key, "添加收藏", exc=e, retries_exhausted=True, retry_count=1))
                return web.json_response(payload)

        username, api_key = load_user_auth()
        if not username or not api_key:
            return web.json_response({"success": False, "error": "请先在设置中配置用户名和API Key"})

        # 验证认证
        is_valid, is_network_error = await _run_http_request(
            verify_danbooru_auth,
            username,
            api_key,
        )
        if is_network_error:
            return web.json_response({"success": False, "error": "网络错误，无法连接到Danbooru服务器"})
        if not is_valid:
            return web.json_response({"success": False, "error": "认证无效，请检查用户名和API Key"})

        try:
            favorite_url = f"{BASE_URL}/favorites.json"
            response = await _run_http_request(
                _danbooru_request,
                "POST",
                favorite_url,
                auth=HTTPBasicAuth(username, api_key),
                data={"post_id": post_id},
                timeout=15,
            )


            if response.status_code in [200, 201]:
                favorites = load_favorites()
                if str(post_id) not in favorites:
                    favorites.append(str(post_id))
                    save_favorites(favorites)
                return web.json_response({"success": True, "message": "收藏成功"})
            
            try:
                error_data = response.json()
                reason = error_data.get("reason", "未知")
                message = error_data.get("message", "没有提供具体信息")
            except (json.JSONDecodeError, ValueError):
                error_data = {}
                reason = "无法解析响应"
                message = response.text

            if response.status_code == 422 and "You have already favorited this post" in message:
                favorites = load_favorites()
                if str(post_id) not in favorites:
                    favorites.append(str(post_id))
                    save_favorites(favorites)
                return web.json_response({"success": True, "message": "已收藏，无需重复操作"})
                
            error_map = {
                401: "认证失败，请检查用户名和API Key",
                403: "权限不足，可能需要Gold账户或更高权限",
                404: "图片不存在",
                429: "请求过于频繁，请稍后重试 (Rate Limited)",
            }
            
            error_message = error_map.get(response.status_code, f"收藏失败，状态码: {response.status_code}, 原因: {message}")
            logger.error(error_message)
            return web.json_response({"success": False, "error": error_message})

        except requests.exceptions.Timeout as e:
            logger.error("添加收藏时网络请求超时")
            payload = {"success": False}
            payload.update(build_gallery_error_payload(adapter.key, "添加收藏", exc=e, retries_exhausted=True, retry_count=1))
            return web.json_response(payload)
        except requests.exceptions.RequestException as e:
            logger.error(f"添加收藏时网络请求失败: {e}")
            payload = {"success": False}
            payload.update(build_gallery_error_payload(adapter.key, "添加收藏", exc=e, retries_exhausted=True, retry_count=1))
            return web.json_response(payload)
        except Exception as e:
            import traceback
            logger.error(f"添加收藏时发生严重错误: {e}")
            logger.error(traceback.format_exc())
            return web.json_response({"success": False, "error": f"服务器内部错误: {e}"}, status=500)

    except Exception as e:
        logger.error(f"添加收藏接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)}, status=500)

@PromptServer.instance.routes.post("/malora_gallery/favorites/remove")
async def remove_favorite(request):
    """移除收藏"""
    try:
        data = await request.json()
        post_id = data.get("post_id")
        source = data.get("source", "danbooru")
        adapter = get_site_adapter(source)

        if not post_id:
            return web.json_response({"success": False, "error": "缺少post_id"})

        if adapter.key == "gelbooru":
            user_id, gelbooru_api_key = load_gelbooru_auth()
            try:
                ok, message = await _run_http_request(
                    remove_gelbooru_favorite,
                    post_id,
                    user_id,
                    gelbooru_api_key,
                )
                return web.json_response({"success": ok, "message": message, "error": None if ok else message})
            except requests.exceptions.Timeout as e:
                logger.error("[Gelbooru] 取消收藏请求超时")
                payload = {"success": False}
                payload.update(build_gallery_error_payload(adapter.key, "取消收藏", exc=e, retries_exhausted=True, retry_count=1))
                return web.json_response(payload)
            except requests.exceptions.RequestException as e:
                logger.error(f"[Gelbooru] 取消收藏请求失败: {type(e).__name__}")
                payload = {"success": False}
                payload.update(build_gallery_error_payload(adapter.key, "取消收藏", exc=e, retries_exhausted=True, retry_count=1))
                return web.json_response(payload)
        
        username, api_key = load_user_auth()
        if not username or not api_key:
            return web.json_response({"success": False, "error": "请先在设置中配置用户名和API Key"})

        # 验证认证
        is_valid, is_network_error = await _run_http_request(
            verify_danbooru_auth,
            username,
            api_key,
        )
        if is_network_error:
            return web.json_response({"success": False, "error": "网络错误，无法连接到Danbooru服务器"})
        if not is_valid:
            return web.json_response({"success": False, "error": "认证无效，请检查用户名和API Key"})
        
        try:
            # 直接使用帖子ID删除收藏
            delete_url = f"{BASE_URL}/favorites/{post_id}.json"
            delete_response = await _run_http_request(
                _danbooru_request,
                "DELETE",
                delete_url,
                auth=HTTPBasicAuth(username, api_key),
                timeout=15,
            )


            if delete_response.status_code in [200, 204]:
                favorites = load_favorites()
                if str(post_id) in favorites:
                    favorites.remove(str(post_id))
                    save_favorites(favorites)
                return web.json_response({"success": True, "message": "取消收藏成功"})
            elif delete_response.status_code == 404:
                # 如果收藏不存在，视为已删除
                favorites = load_favorites()
                if str(post_id) in favorites:
                    favorites.remove(str(post_id))
                    save_favorites(favorites)
                return web.json_response({"success": True, "message": "该图片未在云端收藏，本地已同步"})

            # 如果有收藏记录但删除失败，解析错误
            try:
                error_data = delete_response.json()
                reason = error_data.get("reason", "未知")
                message = error_data.get("message", "没有提供具体信息")
            except (json.JSONDecodeError, ValueError):
                error_data = {}
                reason = "无法解析响应"
                message = delete_response.text

            error_map = {
                401: "认证失败，请检查用户名和API Key",
                403: "权限不足，可能需要Gold账户",
                404: "收藏记录不存在",
                429: "请求过于频繁，请稍后重试 (Rate Limited)",
            }

            error_message = error_map.get(delete_response.status_code, f"取消收藏失败，状态码: {delete_response.status_code}, 原因: {message}")
            logger.error(error_message)
            return web.json_response({"success": False, "error": error_message})

        except requests.exceptions.Timeout as e:
            logger.error("移除收藏时网络请求超时")
            payload = {"success": False}
            payload.update(build_gallery_error_payload(adapter.key, "取消收藏", exc=e, retries_exhausted=True, retry_count=1))
            return web.json_response(payload)
        except requests.exceptions.RequestException as e:
            logger.error(f"移除收藏时网络请求失败: {e}")
            payload = {"success": False}
            payload.update(build_gallery_error_payload(adapter.key, "取消收藏", exc=e, retries_exhausted=True, retry_count=1))
            return web.json_response(payload)
        except Exception as e:
            import traceback
            logger.error(f"移除收藏时发生严重错误: {e}")
            logger.error(traceback.format_exc())
            return web.json_response({"success": False, "error": f"服务器内部错误: {e}"}, status=500)

    except Exception as e:
        logger.error(f"移除收藏接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)}, status=500)

@PromptServer.instance.routes.get("/malora_gallery/user_auth")
async def get_user_auth_route(request):
    """获取用户认证信息"""
    try:
        username, api_key = load_user_auth()
        gelbooru_user_id, gelbooru_api_key = load_gelbooru_auth()
        has_auth = bool(username and api_key)
        return web.json_response({
            "success": True,
            "username": username,
            "api_key": "",
            "has_auth": has_auth,
            "gelbooru_user_id": gelbooru_user_id,
            "gelbooru_api_key": "",
            "gelbooru_has_auth": bool(gelbooru_user_id and gelbooru_api_key)
        })
    except Exception as e:
        return web.json_response({"success": False, "error": "无法读取画廊账户"}, status=500)

@PromptServer.instance.routes.get("/malora_gallery/favorites")
async def get_favorites_route(request):
    """获取收藏列表"""
    try:
        source = request.query.get("source") or load_ui_settings().get("source_site", "danbooru")
        adapter = get_site_adapter(source)
        if adapter.key == "gelbooru":
            user_id, gelbooru_api_key = load_gelbooru_auth()
            if not user_id or not gelbooru_api_key:
                return web.json_response({
                    "success": False,
                    "favorites": [],
                    "source": adapter.key,
                    "error": "请先在设置中配置 Gelbooru User ID 和 API Key"
                })
            try:
                favorites = await _run_http_request(
                    get_gelbooru_favorites,
                    user_id,
                    gelbooru_api_key,
                )
                return web.json_response({"success": True, "favorites": favorites, "source": adapter.key})
            except requests.exceptions.Timeout as e:
                logger.error("[Gelbooru] 获取收藏列表超时")
                payload = {
                    "success": False,
                    "favorites": [],
                    "source": adapter.key,
                }
                payload.update(build_gallery_error_payload(adapter.key, "读取收藏列表", exc=e, retries_exhausted=True, retry_count=1))
                return web.json_response(payload)
            except requests.exceptions.HTTPError as e:
                status_code = e.response.status_code if e.response is not None else "unknown"
                logger.error(f"[Gelbooru] 获取收藏列表失败: HTTP {status_code}")
                payload = {
                    "success": False,
                    "favorites": [],
                    "source": adapter.key,
                }
                payload.update(build_gallery_error_payload(adapter.key, "读取收藏列表", exc=e, retries_exhausted=True, retry_count=1))
                return web.json_response(payload)
            except ValueError as e:
                logger.error(f"[Gelbooru] 收藏列表配置无效: {e}")
                return web.json_response({
                    "success": False,
                    "favorites": [],
                    "source": adapter.key,
                    "error": "Gelbooru User ID 必须是数字 ID，不是用户名"
                })
            except requests.exceptions.RequestException as e:
                logger.error(f"[Gelbooru] 获取收藏列表请求失败: {type(e).__name__}")
                payload = {
                    "success": False,
                    "favorites": [],
                    "source": adapter.key,
                }
                payload.update(build_gallery_error_payload(adapter.key, "读取收藏列表", exc=e, retries_exhausted=True, retry_count=1))
                return web.json_response(payload)

        # Danbooru：优先向站点查真实收藏列表（本地 settings 缓存可能不全，导致
        # 历史/普通视图里已收藏的图红心显示成未收藏）。查到就回写本地缓存。
        username, api_key = load_user_auth()
        if username and api_key:
            try:
                raw = await _run_http_request(get_user_favorites, username, api_key)
                ids = []
                for row in (raw or []):
                    if isinstance(row, dict):
                        pid = row.get("post_id") or (row.get("post") or {}).get("id")
                        if pid is not None:
                            ids.append(str(pid))
                if ids:
                    # 回写本地缓存，后续离线/快速读取也能用
                    try:
                        merged = list(dict.fromkeys(ids + [str(x) for x in load_favorites()]))
                        save_favorites(merged)
                    except Exception as e:
                        logger.warn(f"[favorites] 回写本地缓存失败: {e}")
                    return web.json_response({"success": True, "favorites": ids, "source": adapter.key})
                logger.warn("[favorites] Danbooru 返回空收藏列表，退回本地缓存")
            except Exception as e:
                logger.warn(f"[favorites] 在线读取收藏失败，退回本地缓存: {e}")
        favorites = load_favorites()
        return web.json_response({"success": True, "favorites": favorites, "source": adapter.key})
    except Exception as e:
        logger.error(f"获取收藏列表接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)}, status=500)

def _update_booru_accounts(settings, fields):
    # 同账号留空沿用；换账号不沿用旧值；显式清空用户名时一并清除。
    for user, key, setting_user, setting_key in (
        ("username", "api_key", "danbooru_username", "danbooru_api_key"),
        ("gelbooru_user_id", "gelbooru_api_key", "gelbooru_user_id", "gelbooru_api_key"),
    ):
        erase = fields.get("clear_" + key) is True
        if user not in fields and key not in fields and not erase:
            continue
        previous = str(settings.get(setting_user) or "").strip()
        current = str(fields.get(user, previous) or "").strip()
        entered = str(fields.get(key) or "").strip()
        if erase or not current or current != previous or entered:
            settings[setting_key] = entered if current and not erase else ""
        settings[setting_user] = current


@PromptServer.instance.routes.post("/malora_gallery/user_auth")
async def save_user_auth_route(request):
    """保存用户认证信息"""
    try:
        data = await request.json()
        settings = _load_gallery_accounts()
        _update_booru_accounts(settings, data)
        if _save_gallery_accounts(settings):
            return await get_user_auth_route(request)
        else:
            return web.json_response({"success": False, "error": "无法保存用户认证信息"}, status=500)
    except Exception as e:
        return web.json_response({"success": False, "error": "无法保存画廊账户"}, status=500)

@PromptServer.instance.routes.get("/malora_gallery/check_network")
async def check_network(request):
    """检测网络连接状态"""
    try:
        source = request.query.get("source") or load_ui_settings().get("source_site", "danbooru")
        adapter = get_site_adapter(source)
        is_connected, is_network_error, error_payload = await _run_http_request(
            check_network_connection,
            adapter.key,
        )
        payload = {
            "success": True,
            "connected": is_connected,
            "network_error": is_network_error,
            "source": adapter.key
        }
        if error_payload:
            payload.update(error_payload)
        return web.json_response(payload)
    except Exception as e:
        logger.error(f"网络检测接口错误: {e}")
        payload = {"success": False, "network_error": True}
        payload.update(build_gallery_error_payload("danbooru", "network check", exc=e))
        return web.json_response(payload, status=500)

@PromptServer.instance.routes.post("/malora_gallery/verify_auth")
async def verify_auth(request):
    """验证用户认证"""
    try:
        data = await request.json()
        username = data.get("username", "")
        api_key = data.get("api_key", "")

        if not username or not api_key:
            return web.json_response({"success": False, "error": "缺少用户名或API Key"})

        is_valid, is_network_error = await _run_http_request(
            verify_danbooru_auth,
            username,
            api_key,
        )
        return web.json_response({"success": True, "valid": is_valid, "network_error": is_network_error})
    except Exception as e:
        logger.error(f"验证认证接口错误: {e}")
        return web.json_response({"success": False, "error": "网络错误", "network_error": True}, status=500)

# 图片代理并发上限：浏览器一次打开一页会 lazy-load 多张缩略图。
# 原值 2 是主要瓶颈：20 张 180px 小图（每张几 KB）冷缓存时要 2 张一批地
# 排队去 CF 取，实测 20 张要 4.1 秒；而命中磁盘缓存时 20 张只要 59ms。
# 提到 8 后冷缓存约 3 批即可走完，配合下面的列表预热基本看不到逐张冒出来。
# 环境变量仍是兜底默认；界面「预加载」分区的 image_concurrency 会覆盖它并即时生效。
MAX_CONCURRENT_IMAGE_PROXY = int(os.environ.get("LYW_IMAGE_PROXY_CONCURRENCY", "16"))
_image_proxy_semaphore = None
_image_proxy_semaphore_value = None

def _get_image_proxy_semaphore():
    """按界面设置返回图片代理并发信号量；并发值变化时重建。
    重建只影响之后进入的请求，在途请求仍持有旧信号量引用，不会互相踩踏。"""
    global _image_proxy_semaphore, _image_proxy_semaphore_value
    try:
        desired = int(load_ui_settings().get("image_concurrency", MAX_CONCURRENT_IMAGE_PROXY))
    except Exception:
        desired = MAX_CONCURRENT_IMAGE_PROXY
    desired = min(64, max(2, desired))
    if _image_proxy_semaphore is None or _image_proxy_semaphore_value != desired:
        _image_proxy_semaphore = asyncio.Semaphore(desired)
        _image_proxy_semaphore_value = desired
    return _image_proxy_semaphore

_pixiv_proxy_semaphore = None
_pixiv_proxy_semaphore_value = None
MAX_CONCURRENT_PIXIV_PROXY = int(os.environ.get("LYW_PIXIV_IMAGE_PROXY_CONCURRENCY", "12"))

def _get_pixiv_proxy_semaphore():
    """P站图片单独限流：ai-img 图床 / pximg 原图偶发 522、超时，若不单独限流会占满
    共享图片代理并发，把 D/G/C 站缩略图一起拖垮（表现就是换站源也全加载失败）。
    并发上限跟随界面「预加载」分区的 image_concurrency（与 D/G/C 同一口径），
    改设置后即时重建信号量，只影响之后进入的请求。"""
    global _pixiv_proxy_semaphore, _pixiv_proxy_semaphore_value
    try:
        desired = int(load_ui_settings().get("image_concurrency", MAX_CONCURRENT_PIXIV_PROXY))
    except Exception:
        desired = MAX_CONCURRENT_PIXIV_PROXY
    desired = min(64, max(2, desired))
    if _pixiv_proxy_semaphore is None or _pixiv_proxy_semaphore_value != desired:
        _pixiv_proxy_semaphore = asyncio.Semaphore(desired)
        _pixiv_proxy_semaphore_value = desired
    return _pixiv_proxy_semaphore

def _gelbooru_browser_headers(accept="text/html,*/*"):
    return _gelbooru_client.browser_headers(accept)

def _gelbooru_public_page_requires_options(html_text):
    """Detect Gelbooru's anonymous page that says results are hidden by site options."""
    if not html_text:
        return False
    return (
        "Check your blacklist" in html_text
        and "Nobody here but us" in html_text
    )

def _image_proxy_headers_for_host(host):
    """Return browser-like headers for image CDNs that are sensitive to generic requests."""
    if host == "gelbooru.com" or host.endswith(".gelbooru.com"):
        return _gelbooru_browser_headers("image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8")
    return {}

# 原图磁盘缓存（节点出图用）：同 URL 的图片只下载一次，之后直接读本地。
# 之前每次执行都同步下载 5~15MB 原图，导致节点「输出提示词」要 10 秒以上。
_ORIG_CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "shared", "orig_cache")
_ORIG_CACHE_TTL = 86400 * 3   # 3 天
_orig_cache_lock = threading.Lock()


def _orig_cache_paths(url):
    import hashlib
    h = hashlib.sha256(url.encode("utf-8")).hexdigest()
    d = os.path.abspath(_ORIG_CACHE_DIR)
    return os.path.join(d, f"orig-{h}.bin"), os.path.join(d, f"orig-{h}.meta")


def _orig_cache_read(url):
    try:
        bin_path, meta_path = _orig_cache_paths(url)
        if not (os.path.exists(bin_path) and os.path.exists(meta_path)):
            return None
        with open(meta_path, "r", encoding="utf-8") as f:
            meta = json.load(f)
        if time.time() - float(meta.get("t") or 0) > _ORIG_CACHE_TTL:
            return None
        with open(bin_path, "rb") as f:
            return f.read()
    except Exception:
        return None


def _orig_cache_write(url, data):
    try:
        bin_path, meta_path = _orig_cache_paths(url)
        os.makedirs(os.path.dirname(bin_path), exist_ok=True)
        with _orig_cache_lock:
            tmp = bin_path + ".tmp"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, bin_path)
            with open(meta_path + ".tmp", "w", encoding="utf-8") as f:
                json.dump({"t": time.time()}, f)
            os.replace(meta_path + ".tmp", meta_path)
    except Exception:
        pass


def _fetch_supported_media(url, use_cache=True):
    """Fetch image/video bytes using the same site-aware request path as the preview proxy。
    use_cache=True 时先查本地原图缓存，命中直接返回（节点出图提速的关键）。"""
    if use_cache:
        cached = _orig_cache_read(url)
        if cached is not None:
            return cached
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("invalid media url scheme")

    host = (parsed.hostname or "").lower()

    # P站（图床 ai-img.*.xyz / Pixiv 原图 i.pximg.net）：交给 pixiv_gallery 取图
    if _pixiv_gallery is not None and _pixiv_gallery.is_media_host(host):
        try:
            data, ctype, status = _pixiv_gallery.fetch_media_response(url)
        except Exception as exc:  # noqa: BLE001
            raise ValueError(f"pixiv media fetch failed: {exc}")
        if status != 200:
            raise ValueError(f"upstream {status}")
        ctype_low = (ctype or "").lower()
        if ctype_low and not ctype_low.startswith(("image/", "application/octet-stream")):
            raise ValueError(f"upstream returned non-image content: {ctype}")
        if use_cache and data:
            _orig_cache_write(url, data)
        return data

    allowed_suffixes = ("donmai.us", "gelbooru.com")
    civitai_suffixes = ("civitai.com", "civitai.red")
    is_civitai = any(host == s or host.endswith(f".{s}") for s in civitai_suffixes)
    if not is_civitai and not any(host == suffix or host.endswith(f".{suffix}") for suffix in allowed_suffixes):
        raise ValueError(f"unsupported media host: {host}")

    if is_civitai:
        # C站图片在国内必须走系统代理；复用 requests 的 trust_env + 显式注册表代理兜底。
        try:
            from ..civitai_gallery import _resolve_proxy as _civ_resolve_proxy
            proxy_url = _civ_resolve_proxy()
        except Exception:
            proxy_url = None
        proxies = {"http": proxy_url, "https": proxy_url} if proxy_url else None
        response = requests.get(
            url,
            headers={"User-Agent": "Mozilla/5.0"},
            proxies=proxies,
            timeout=30,
        )
    elif host == "gelbooru.com" or host.endswith(".gelbooru.com"):
        display_all_site_content = load_ui_settings().get("gelbooru_display_all_site_content", False)
        response = _gelbooru_request(
            "GET",
            url,
            request_kind="image",
            display_all=display_all_site_content,
            headers=_image_proxy_headers_for_host(host),
            timeout=(8, 30),
        )
    else:
        response = _danbooru_request(
            "GET",
            url,
            headers=_image_proxy_headers_for_host(host),
            timeout=30,
        )

    response.raise_for_status()
    content_type = response.headers.get("Content-Type", "application/octet-stream").lower()
    if content_type and not content_type.startswith(("image/", "application/octet-stream")):
        raise ValueError(f"upstream returned non-image content: {content_type}")
    data = response.content
    if use_cache and data:
        _orig_cache_write(url, data)
    return data

def _fetch_gelbooru_public_posts(
    adapter,
    tags,
    limit,
    page,
    rating_query,
    display_all_site_content=False,
    hydrate_details=False,
):
    """Fetch Gelbooru posts from public HTML pages when DAPI credentials are unavailable.
    Uses fixed page size GELBOORU_PUBLIC_PAGE_SIZE (42) so pid is decoupled from
    the frontend's limit.  Frontend chains multiple fetches via maybeLoadMore.
    On 429/503 retries once with Retry-After.  Returns error placeholders on failure.
    """
    id_match = re.search(r"(?:^|\s)id:(\d+)(?:\s|$)", tags or "")
    if id_match:
        refs = [{"id": id_match.group(1)}]
    else:
        def _get_list_page(_params, _pid, force_refresh=False):
            """Fetch a list page through the isolated Gelbooru transport."""
            try:
                response = _gelbooru_request(
                    "GET",
                    adapter.posts_url,
                    request_kind="public",
                    display_all=display_all_site_content,
                    force_refresh=force_refresh,
                    params=_params,
                    timeout=(8, 15),
                )
                if response.status_code in (429, 503):
                    _log_gelbooru_retry_warning(f"重试仍限流({response.status_code})，跳过本页", pid_value=_pid)
                    return None
                return response
            except requests.exceptions.RequestException as exc:
                _log_gelbooru_retry_warning(f"网络异常: {exc}", pid_value=_pid)
                return None

        # 一次请求多页：limit > 42 时依次抓取多页再合并，顺序请求不跨序
        pages_to_fetch = max(1, -(-limit // GELBOORU_PUBLIC_PAGE_SIZE))
        all_refs = []
        for pi in range(pages_to_fetch):
            cur_page = page + pi
            pid_value = max(cur_page - 1, 0) * GELBOORU_PUBLIC_PAGE_SIZE
            params = adapter.build_public_posts_params(tags, limit, cur_page, rating_query)
            params["pid"] = pid_value

            list_response = _get_list_page(params, pid_value)
            if list_response is None:
                payload = build_gallery_error_payload(
                    adapter.key,
                    "公开页抓取",
                    message="Gelbooru 公开页抓取失败：已达到最大尝试次数，可能是限流、站点拦截或当前 IP 质量不佳。",
                    retries_exhausted=True,
                    retry_count=2,
                )
                all_refs.append({**payload, "pid": pid_value, "page": cur_page})
                continue

            if display_all_site_content and _gelbooru_public_page_requires_options(list_response.text):
                logger.warning("[GelbooruPublic] Display all site content needed; rebuilding session")
                list_response = _get_list_page(params, pid_value, force_refresh=True)
                if list_response is None:
                    payload = build_gallery_error_payload(
                        adapter.key,
                        "公开页抓取",
                        message="Gelbooru 公开页抓取失败：已达到最大尝试次数，可能是限流、站点拦截或当前 IP 质量不佳。",
                        retries_exhausted=True,
                        retry_count=2,
                    )
                    all_refs.append({**payload, "pid": pid_value, "page": cur_page})
                    continue

            remaining = limit - len(all_refs)
            refs = adapter.extract_public_post_refs(list_response.text, remaining)
            all_refs.extend(refs)
            logger.info(f"[GelbooruPublic] page={cur_page} pid={pid_value} refs={len(refs)} 累计={len(all_refs)}")

            if len(refs) < GELBOORU_PUBLIC_PAGE_SIZE:
                break

        refs = all_refs
        logger.info(f"[GelbooruPublic] tags='{tags}' total_refs={len(refs)}")

    # Optional compatibility path for callers that explicitly request eager
    # categorized details. Normal gallery loads use local classification and
    # bounded viewport prefetch instead.
    # The list HTML already carries the complete, uncategorized tag string in
    # each thumbnail title. Avoid blocking the first render on up to 42
    # rate-limited detail requests; categorized details are hydrated on demand.
    if hydrate_details and not id_match and refs:
        def _hydrate_one(ref):
            """Fetch and hydrate a single post's detail page."""
            try:
                resp = _gelbooru_request(
                    "GET",
                    adapter.posts_url,
                    request_kind="hydrate",
                    display_all=display_all_site_content,
                    params=adapter.build_public_post_params(ref["id"]),
                    timeout=(8, 15),
                )
                resp.raise_for_status()
                hydrated = adapter.normalize_public_post_page(ref["id"], resp.text, ref)
                for key in ("tag_string", "tag_string_artist", "tag_string_copyright", "tag_string_character", "tag_string_general", "tag_string_meta", "image_width", "image_height", "rating"):
                    ref[key] = hydrated.get(key, ref.get(key, ""))
                ref["preview_file_url"] = hydrated.get("preview_file_url") or ref.get("preview_file_url", "")
                if hydrated.get("file_url"):
                    ref["file_url"] = hydrated["file_url"]
                    ref["_gelbooru_preview_only"] = False
            except Exception:
                pass
            return ref

        with ThreadPoolExecutor(max_workers=2) as executor:
            for i in range(0, len(refs), 2):
                pair = refs[i:i+2]
                futures = [executor.submit(_hydrate_one, ref) for ref in pair]
                for f in futures:
                    f.result()  # 按序等待两张完成

    if not id_match:
        return refs

    # id_match 模式：逐帖 hydrate
    posts = []
    for ref in refs:
        post_id = ref.get("id")
        if not post_id:
            continue

        try:
            post_response = _gelbooru_request(
                "GET",
                adapter.posts_url,
                request_kind="hydrate",
                display_all=display_all_site_content,
                params=adapter.build_public_post_params(post_id),
                timeout=(8, 15),
            )
            post_response.raise_for_status()
            post = adapter.normalize_public_post_page(post_id, post_response.text, ref)
            has_original = bool(post.get("file_url"))
            exact_tags = bool(post.get("_tag_categories_exact"))
            preview_only = bool(post.get("_gelbooru_preview_only"))
            tag_count = len(str(post.get("tag_string") or "").split())
            if not has_original or not exact_tags or preview_only:
                logger.warning(
                    "[GelbooruPublic] 详情不满足入队要求 id=%s status=%s "
                    "content_type=%s bytes=%s missing_original=%s "
                    "missing_exact_tags=%s preview_only=%s tag_count=%s",
                    post_id,
                    post_response.status_code,
                    post_response.headers.get("Content-Type", "unknown"),
                    len(post_response.content),
                    not has_original,
                    not exact_tags,
                    preview_only,
                    tag_count,
                )
            if post.get("preview_file_url") or post.get("file_url"):
                posts.append(post)
        except requests.exceptions.RequestException as e:
            status_code = e.response.status_code if e.response is not None else "none"
            logger.warning(
                "[GelbooruPublic] 详情请求失败 id=%s display_all=%s status=%s "
                "error=%s: %s",
                post_id,
                bool(display_all_site_content),
                status_code,
                type(e).__name__,
                e,
            )
        except Exception:
            logger.exception("[GelbooruPublic] 详情解析异常 id=%s", post_id)
            raise

    return posts


def _log_gelbooru_retry_warning(message, pid_value=None):
    """Short helper for logging gelbooru public fetch retry messages."""
    if pid_value is not None:
        logger.warning(f"[GelbooruPublic] {message} (pid={pid_value})")
    else:
        logger.warning(f"[GelbooruPublic] {message}")

async def _fetch_thumb_upstream(u, host=None):
    """按站点拉一张图的上游原字节，受图片代理并发上限约束。

    返回 (bytes, content_type)。image_proxy 与下面的一屏预热共用同一条路径，
    保证预热写进磁盘缓存的内容和浏览器自己请求的完全一致。
    """
    if host is None:
        host = (urllib.parse.urlparse(u).hostname or "").lower()
    # P站图片：先过 P站专用小并发（默认 4），再进共享图片代理信号量，
    # 防止上游图床 522/超时把 16 个共享槽位全占满、拖垮 D/G/C 站缩略图
    if _pixiv_gallery is not None and _pixiv_gallery.is_media_host(host):
        async with _get_pixiv_proxy_semaphore():
            async with _get_image_proxy_semaphore():
                data, ctype, status = await asyncio.to_thread(_pixiv_gallery.fetch_media_response, u)
                if status != 200:
                    raise RuntimeError(f"upstream {status}")
                if not str(ctype).lower().startswith(("image/", "video/")):
                    raise RuntimeError(f"non-media {ctype}")
                return data, ctype
    async with _get_image_proxy_semaphore():
        if host == "gelbooru.com" or host.endswith(".gelbooru.com"):
            display_all = load_ui_settings().get("gelbooru_display_all_site_content", False)
            r = await asyncio.to_thread(
                _gelbooru_request, "GET", u,
                request_kind="image", display_all=display_all,
                headers=_image_proxy_headers_for_host(host), timeout=(8, 15),
            )
        else:
            r = await asyncio.to_thread(
                _danbooru_request, "GET", u,
                request_kind="image",
                headers=_image_proxy_headers_for_host(host), timeout=15,
            )
    if getattr(r, "status_code", 200) != 200:
        raise RuntimeError(f"upstream {r.status_code}")
    ctype = r.headers.get("Content-Type", "application/octet-stream")
    if not ctype.lower().startswith(("image/", "video/")):
        raise RuntimeError(f"non-media {ctype}")
    return r.content, ctype


# 列表返回后的一屏预热：把这些缩略图提前灌进 disk cache。
# 冷缓存单张要走一次 CF 约 400ms，浏览器只有 6 条连接，逐张请求会看到
# "一张一张冒出来"；预热与浏览器请求并行，轮到第 7 张时通常已经在缓存里（~3ms）。
PREWARM_MAX_ITEMS = int(os.environ.get("LYW_PREWARM_ITEMS", "24"))

def _get_prewarm_max():
    """界面「预加载」分区的 prewarm_count 覆盖环境变量默认值（0=关闭预热）。"""
    try:
        v = int(load_ui_settings().get("prewarm_count", PREWARM_MAX_ITEMS))
    except Exception:
        v = PREWARM_MAX_ITEMS
    return min(120, max(0, v))

THUMB_WIDTH_DEFAULT = 200

def _get_history_limit():
    """历史缓存张数：每个站各自最多保留多少条（界面「预加载 → 历史缓存张数」，默认 100，10~5000）。"""
    try:
        v = int(load_ui_settings().get("cache_history_count", 100))
    except Exception:
        v = 100
    return min(5000, max(10, v))

def _get_thumb_width():
    """通用缩略图取图尺寸（px）：界面「预加载 → 缩略图尺寸」覆盖默认 200（96~512）。
    C/D/G/P 所有站源的预取图、后端预热与 image_proxy 省略 w 时的默认宽度都读它。"""
    try:
        v = int(load_ui_settings().get("thumb_width", THUMB_WIDTH_DEFAULT))
    except Exception:
        v = THUMB_WIDTH_DEFAULT
    return min(512, max(96, v))

# G 站 samples 图 → 同 hash 的 thumbnails 图（缩略图，体积只有 1/10）
_GELBOORU_SAMPLE_RE = re.compile(r"/samples/([0-9a-fA-F]{2})/([0-9a-fA-F]{2})/sample_([0-9a-zA-Z]+)")

_prewarm_tasks = set()


def _prewarm_thumbs(urls, width=None, host=None):
    limit = _get_prewarm_max()
    if not width:
        width = _get_thumb_width()
    if limit <= 0 or _cached_image_fetch is None or not urls:
        return

    async def _run():
        async def _one(u):
            try:
                # P站 canonical URL：解析回真实地址取图，但用 canonical key 落盘，
                # 与浏览器 image_proxy 请求的缓存 key 一致，预热才能真正命中。
                key_url = u
                fetch_url = u
                if _pixiv_gallery is not None and u.startswith("pixiv-cdn://"):
                    resolved = _pixiv_gallery.resolve_canonical_asset(u)
                    if resolved and resolved.startswith(("http://", "https://")):
                        fetch_url = resolved
                    key_url = u
                    host = (urllib.parse.urlparse(fetch_url).hostname or "").lower()
                resize = not (fetch_url.lower().split("?")[0].endswith((".mp4", ".webm", ".gif")))
                await _cached_image_fetch(
                    fetch_url, width,
                    lambda x: _fetch_thumb_upstream(x, host),
                    resize=resize,
                    cache_key=key_url if key_url.startswith("pixiv-cdn://") else None,
                )
            except Exception:
                pass
        await asyncio.gather(*[_one(u) for u in urls[:limit]])

    try:
        task = asyncio.ensure_future(_run())
        _prewarm_tasks.add(task)
        task.add_done_callback(_prewarm_tasks.discard)
    except Exception as e:
        logger.debug(f"[Prewarm] 调度失败: {e}")


@PromptServer.instance.routes.get("/malora_gallery/image_proxy")
async def image_proxy(request):
    # 浏览器直连 cdn.donmai.us 会被 Cloudflare 按 cross-site <img> 请求挑战并返回 403，
    # 而 Danbooru 客户端使用描述性 UA 能过 CF。转发一次即可让前端拿到缩略图。
    url = request.query.get("url", "")
    if not url:
        return web.Response(status=400, text="missing url")

    # P站缩略图的稳定缓存 key：前端可能传 pixiv-cdn://<相对路径>，
    # 这里解析回当前真实 asset_base 去取图，但缓存仍按规范 key 存，
    # 这样 CDN 域名轮换时浏览器 / 磁盘缓存都不会整体失效。
    cache_key_url = url
    if _pixiv_gallery is not None and url.startswith("pixiv-cdn://"):
        try:
            resolved = _pixiv_gallery.resolve_canonical_asset(url)
            if resolved and resolved.startswith("https://"):
                url = resolved
            else:
                return web.Response(status=400, text="invalid canonical asset url")
        except Exception:
            return web.Response(status=400, text="invalid canonical asset url")

    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        return web.Response(status=400, text="invalid url")

    if parsed.scheme != "https":
        return web.Response(status=400, text="invalid scheme")

    # SSRF 防护：只允许当前支持图站的 HTTPS 图片域名
    host = (parsed.hostname or "").lower()
    if parsed.username or parsed.password:
        return web.Response(status=403, text="host not allowed")
    allowed_suffixes = ("donmai.us", "gelbooru.com")
    host_allowed = any(host == suffix or host.endswith(f".{suffix}") for suffix in allowed_suffixes)
    if not host_allowed and _pixiv_gallery is not None:
        try:
            host_allowed = _pixiv_gallery.is_media_host(host)
        except Exception:
            host_allowed = False
    if not host_allowed:
        return web.Response(status=403, text="host not allowed")

    try:
        width = int(request.query.get("w", str(_get_thumb_width())))
    except (TypeError, ValueError):
        width = _get_thumb_width()
    width = max(32, min(width, 2048))
    is_big_image = str(request.query.get("big", "")).strip().lower() in ("1", "true", "yes", "on")
    is_original_image = str(request.query.get("orig", "")).strip().lower() in ("1", "true", "yes", "on")
    cache_bucket = "big" if is_big_image else "thumb"
    cache_ttl = _image_cache.get_ttl_sec(cache_bucket) if _image_cache is not None else CACHE_TTL

    async def _fetch(u):
        """用站点感知的请求函数拉原字节（保留 UA / Cloudflare 绕过）。"""
        return await _fetch_thumb_upstream(u, host)

    if _cached_image_fetch is None:
        try:
            body, ctype = await _fetch(url)
        except Exception as e:
            logger.warning(f"[ImageProxy] 上游请求失败 {url}: {e}")
            return web.Response(status=502, text="upstream error")
        return web.Response(body=body, headers={
            "Content-Type": ctype,
            "Cache-Control": f"public, max-age={cache_ttl}",
        })

    # 视频/gif/官方原图模式：只做字节缓存、不缩放；静态图片缩到 w px WebP
    resize = not (url.lower().split("?")[0].endswith((".mp4", ".webm", ".gif")))
    if is_original_image:
        resize = False

    # 只有要小缩略图（width <= 300 且不是放大镜大图）时，才把 G 站 sample 换成 thumbnails 小图；
    # 放大镜大图必须保留 sample/原图按 w 缩放，否则永远只拿到 ~270px 的缩略图。
    if not is_big_image and host.endswith("gelbooru.com") and width <= 300:
        thumb_url = _GELBOORU_SAMPLE_RE.sub(r"/thumbnails/\1/\2/thumbnail_\3", url)
        if thumb_url != url:
            url = thumb_url
            resize = False

    try:
        # P站 canonical URL 用稳定 key 落盘（CDN host 轮换不影响命中），
        # 其余站点 / 老式完整 URL 照旧用真实 URL 做 key。
        _cache_key = cache_key_url if (cache_key_url.startswith("pixiv-cdn://")) else None
        body, ctype, _hit = await _cached_image_fetch(
            url, width, _fetch, resize=resize, cache_key=_cache_key, bucket=cache_bucket
        )
    except Exception as e:
        logger.warning(f"[ImageProxy] 缓存/上游失败 {url}: {e}")
        return web.Response(status=502, text="upstream error")

    return web.Response(
        body=body,
        headers={
            "Content-Type": ctype,
            "Cache-Control": f"public, max-age={cache_ttl}",
            "X-Lyw-Cache": "1",
        },
    )

# --- 保留文件中剩余的其他部分 ---
@PromptServer.instance.routes.get("/malora_gallery/history")
async def get_danbooru_history(request):
    """某个画廊节点的「历史」：只返回该节点自己运行时加载过的图，按时间倒序，最多 100 条。"""
    try:
        node_key = (request.query.get('node_id') or '').strip()
        limit = request.query.get('limit', None)
        if limit is None or str(limit).strip() == '':
            limit = _get_history_limit()
        else:
            try:
                limit = min(5000, max(1, int(limit)))
            except Exception:
                limit = _get_history_limit()
        source = (request.query.get('source') or '').strip().lower()
        if not _history_get:
            return web.json_response({"items": [], "error": "history store unavailable"})
        kind = "pixiv" if source == "pixiv" else "danbooru"
        return web.json_response({"items": _history_get(_HISTORY_DIR, kind, limit)})
    except Exception as e:
        return web.json_response({"items": [], "error": str(e)}, status=500)


@PromptServer.instance.routes.get("/malora_gallery/posts")
async def get_posts_for_front(request):
    query = request.query
    tags = query.get("search[tags]", "")
    page = query.get("page", "1")
    limit = query.get("limit", "100")
    rating = query.get("search[rating]", "")
    source = query.get("source", "danbooru")
    gelbooru_display_all_site_content = query.get("gelbooru_display_all_site_content", "").lower() in ("1", "true", "yes", "on")
    force_public_detail = query.get("force_public_detail", "").lower() in ("1", "true", "yes", "on")
    before_id_raw = query.get("before_id", "")
    gelbooru_dedup_mode = query.get("gelbooru_dedup_mode", "off").strip().lower()
    if gelbooru_dedup_mode not in ("off", "on", "on_auth"):
        gelbooru_dedup_mode = "off"

    # Network and HTML parsing are synchronous. Keep them off aiohttp's event
    # loop so settings/favorites calls and a newly selected source stay
    # responsive while an older upstream request is still finishing.
    loop = asyncio.get_running_loop()
    posts_json_str, = await loop.run_in_executor(
        None,
        partial(
            SuperGalleryNode.get_posts_internal,
            tags=tags,
            limit=int(limit),
            page=int(page),
            rating=rating,
            source=source,
            gelbooru_display_all_site_content=gelbooru_display_all_site_content,
            force_public_detail=force_public_detail,
            before_id=before_id_raw,
            gelbooru_dedup_mode=gelbooru_dedup_mode,
        ),
    )
    
    try:
        posts_list = json.loads(posts_json_str)
    except json.JSONDecodeError:
        posts_list = []

    # 首屏预热：这一页的缩略图先在后台灌进 disk cache，浏览器来取时直接命中
    prewarm_max = _get_prewarm_max()
    if prewarm_max > 0 and isinstance(posts_list, list) and posts_list:
        thumbs = []
        for p in posts_list:
            if not isinstance(p, dict):
                continue
            u = p.get("preview_file_url") or p.get("file_url") or ""
            if isinstance(u, str) and u.startswith("http"):
                thumbs.append(u)
            if len(thumbs) >= prewarm_max:
                break
        if thumbs:
            host = (urllib.parse.urlparse(thumbs[0]).hostname or "").lower()
            _prewarm_thumbs(thumbs, width=_get_thumb_width(), host=host)

    return web.json_response(posts_list, headers={
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0"
    })

@PromptServer.instance.routes.get("/malora_gallery/autocomplete")
async def get_autocomplete(request):
    """三层查询机制：数据库 → API → 空结果"""
    try:
        query = request.query.get("query", "")
        limit = int(request.query.get("limit", "20"))
        source = request.query.get("source", "danbooru")
        adapter = get_site_adapter(source)

        if not query:
            return web.json_response([])

        # 加载配置
        config = load_autocomplete_config()

        # ✅ 第1层：查询本地SQLite数据库
        if adapter.key == "danbooru" and get_db_manager and config['cache'].get('use_database_query', True):
            try:
                db = get_db_manager()
                db_results = await db.search_tags_by_prefix(query, limit)

                if db_results:
                    # 数据库有结果，转换格式并返回
                    formatted_results = [
                        {
                            'name': tag['tag'],
                            'category': tag['category'],
                            'post_count': tag['post_count'],
                            'translation': tag.get('translation_cn'),
                            'aliases': tag.get('aliases', [])
                        }
                        for tag in db_results
                    ]
                    logger.debug(f"[Autocomplete] 数据库查询成功: '{query}' -> {len(formatted_results)}条结果")
                    return web.json_response(formatted_results)
                else:
                    logger.debug(f"[Autocomplete] 数据库无结果: '{query}'")
            except Exception as e:
                logger.warning(f"[Autocomplete] 数据库查询失败: {e}，尝试API fallback")

        # ✅ 第2层：Fallback到Danbooru API
        if config['offline_mode'].get('fallback_to_remote', True):
            try:
                timeout = config['offline_mode'].get('remote_timeout_ms', 2000) / 1000.0

                tags_url = adapter.tags_url
                params = adapter.build_autocomplete_params(query, limit)
                credentials = get_site_credentials(adapter)
                if not has_required_site_credentials(adapter, credentials):
                    if adapter.key == "gelbooru":
                        logger.info("[Gelbooru] 未配置 User ID/API Key，改用公开 autocomplete2")
                        params = adapter.build_public_autocomplete_params(query, limit)
                        response = await _run_http_request(
                            _gelbooru_request,
                            "GET",
                            tags_url,
                            request_kind="api",
                            params=params,
                            timeout=timeout,
                        )
                        response.raise_for_status()
                        return web.json_response(adapter.normalize_public_autocomplete_response(response.json()))
                    logger.warning(f"[{adapter.key}] 缺少必要认证信息，已跳过自动补全请求")
                    return web.json_response([])
                params = adapter.apply_auth_params(params, credentials)

                username, api_key = load_user_auth()
                auth = HTTPBasicAuth(username, api_key) if adapter.requires_auth and username and api_key else None

                logger.debug(f"[Autocomplete] 调用远程API({adapter.key}): '{query}' (超时: {timeout}s)")
                if adapter.key == "gelbooru":
                    response = await _run_http_request(
                        _gelbooru_request,
                        "GET",
                        tags_url,
                        request_kind="api",
                        params=params,
                        timeout=timeout,
                    )
                else:
                    response = await _run_http_request(
                        _danbooru_request,
                        "GET",
                        tags_url,
                        params=params,
                        auth=auth,
                        timeout=timeout,
                    )
                response.raise_for_status()

                result = adapter.normalize_autocomplete_response(response.json())

                # 排序确保按热度排列
                if isinstance(result, list):
                    result.sort(key=lambda x: x.get('post_count', 0), reverse=True)
                    logger.info(f"[Autocomplete] API查询成功({adapter.key}): '{query}' -> {len(result)}条结果")

                return web.json_response(result)

            except requests.Timeout:
                logger.warning(f"[Autocomplete] 远程API超时 (>{timeout}s): '{query}'")
            except requests.exceptions.RequestException as e:
                logger.warning(f"[Autocomplete] 远程API失败: {e}")
            except Exception as e:
                logger.error(f"[Autocomplete] API调用错误: {e}")

        # ✅ 第3层：返回空结果
        logger.debug(f"[Autocomplete] 所有查询方式均无结果: '{query}'")
        return web.json_response([])

    except Exception as e:
        logger.error(f"[Autocomplete] 处理请求时发生错误: {e}")
        return web.json_response([])

@PromptServer.instance.routes.get("/malora_gallery/blacklist")
async def get_blacklist(request):
    blacklist = load_blacklist()
    return web.json_response({"blacklist": blacklist})

@PromptServer.instance.routes.post("/malora_gallery/blacklist")
async def save_blacklist_route(request):
    try:
        data = await request.json()
        blacklist_items = data.get("blacklist", [])
        success = save_blacklist(blacklist_items)
        return web.json_response({"success": success})
    except Exception as e:
        logger.error(f"保存黑名单接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.get("/malora_gallery/language")
async def get_language(request):
    language = load_language()
    return web.json_response({"language": language})

@PromptServer.instance.routes.post("/malora_gallery/language")
async def save_language_route(request):
    try:
        data = await request.json()
        language = data.get("language", "zh")
        success = save_language(language)
        return web.json_response({"success": success})
    except Exception as e:
        logger.error(f"保存语言设置接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.get("/malora_gallery/filter_tags")
async def get_filter_tags(request):
    filter_tags, filter_enabled = load_filter_tags()
    return web.json_response({"filter_tags": filter_tags, "filter_enabled": filter_enabled})

@PromptServer.instance.routes.post("/malora_gallery/filter_tags")
async def save_filter_tags_route(request):
    try:
        data = await request.json()
        filter_tags = data.get("filter_tags", [])
        filter_enabled = data.get("filter_enabled", False)
        success = save_filter_tags(filter_tags, filter_enabled)
        return web.json_response({"success": success})
    except Exception as e:
        logger.error(f"保存提示词过滤设置接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.get("/malora_gallery/ui_settings")
async def get_ui_settings(request):
    try:
        ui_settings = load_ui_settings()
        return web.json_response({
            "success": True,
            "settings": ui_settings
        })
    except Exception as e:
        logger.error(f"[UI_SETTINGS] 获取UI设置接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.post("/malora_gallery/ui_settings")
async def save_ui_settings_route(request):
    try:
        data = await request.json()
        ui_settings = {
            "autocomplete_enabled": data.get("autocomplete_enabled", True),
            "tooltip_enabled": data.get("tooltip_enabled", True),
            "autocomplete_max_results": data.get("autocomplete_max_results", 20),
            "selected_categories": data.get("selected_categories", ["copyright", "character", "general"]),
            "multi_select_enabled": data.get("multi_select_enabled", False),
            "source_site": data.get("source_site", "danbooru"),
            "gelbooru_display_all_site_content": data.get("gelbooru_display_all_site_content", False),
            "prewarm_count": data.get("prewarm_count", 24),
            "image_concurrency": data.get("image_concurrency", 16),
            "thumb_width": data.get("thumb_width", 200),
            "cache_history_count": data.get("cache_history_count", 100),
            "cache_workflow_count": data.get("cache_workflow_count", 500),
            "cache_favorites_count": data.get("cache_favorites_count", 500),
            "cache_card_count": data.get("cache_card_count", 2000),
            "thumb_cache_site_count": data.get("thumb_cache_site_count", 1500),
            "thumb_cache_max_mb": data.get("thumb_cache_max_mb", 500),
            "thumb_cache_ttl_hours": data.get("thumb_cache_ttl_hours", 24),
            "big_cache_site_count": data.get("big_cache_site_count", 200),
            "big_cache_max_mb": data.get("big_cache_max_mb", 500),
            "big_cache_ttl_hours": data.get("big_cache_ttl_hours", 72),
            "browser_mem_blob_max": data.get("browser_mem_blob_max", 1500),
            "browser_image_cache_ttl_hours": data.get("browser_image_cache_ttl_hours", 24)
        }
        success = save_ui_settings(ui_settings)
        return web.json_response({"success": success})
    except Exception as e:
        logger.error(f"保存UI设置接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.post("/malora_gallery/selection_queue_push")
async def selection_queue_push(request):
    """Deprecated compatibility endpoint; selection state now travels in the prompt."""
    try:
        if request.can_read_body:
            await request.json()
        return web.json_response({"success": True, "deprecated": True})
    except Exception as e:
        logger.error(f"[SelectionQueue] push error: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.post("/malora_gallery/selection_queue_pop")
async def selection_queue_pop(request):
    """Deprecated compatibility endpoint; no server-side queue is retained."""
    try:
        if request.can_read_body:
            await request.json()
        return web.json_response({"success": True, "item": None, "deprecated": True})
    except Exception as e:
        logger.error(f"[SelectionQueue] pop error: {e}")
        return web.json_response({"success": False, "error": str(e)})

# ================================
# JS 日志转发：前端 logger_client 通过 POST /malora_gallery/logs/batch
# 将浏览器日志发到后端，用 Python logger 打印出来，这样用户在
# ComfyUI 控制台（终端）也能看到画廊的日志。
# 独立插件环境下可能与本节点之外也想要该端点的插件共存，用进程级集合
# 保证同一路径只注册一次，避免 aiohttp 启动期重复路由报错。
# ================================

def _register_js_log_batch_route(log_path="/malora_gallery/logs/batch"):
    """在指定路径尚未注册时注册之（跨插件去重）。

    同时注册两个路径：
      /malora_gallery/logs/batch —— 本插件自有前缀，稳定可用（首选）
      /malora_gallery/logs/batch         —— 旧前端/参考插件的路径（兼容）
    """
    import server as _server_mod
    _LOG_PATH = log_path
    reg = getattr(_server_mod, "_malora_gallery_registered_routes", None)
    if reg is None:
        reg = set()
        try:
            _server_mod._malora_gallery_registered_routes = reg
        except Exception:
            pass
    if _LOG_PATH in reg:
        # 热重载后 reg 还在、但路由可能已经随旧 app 丢了 —— 先确认实时路由表，
        # 确实存在才跳过，否则继续往下重新注册（自愈）。
        pass
    def _route_path_of(_rd):
        p = getattr(_rd, "path", None)
        if not p:
            res = getattr(_rd, "resource", None)
            p = getattr(res, "canonical", None) or getattr(res, "_path", None)
        return p

    try:
        for _rd in PromptServer.instance.routes:
            if getattr(_rd, "method", None) == "POST" and _route_path_of(_rd) == _LOG_PATH:
                logger.info(f"[Danbooru-Gallery] {_LOG_PATH} 已存在，跳过重复注册")
                reg.add(_LOG_PATH)
                return
    except Exception:
        pass

    @PromptServer.instance.routes.post(_LOG_PATH)
    async def js_log_batch(request):
        """接收前端 JS 日志，用 Python logger 转发到后端终端"""
        try:
            data = await request.json()
            logs = data.get("logs", [])
            for log_entry in logs:
                level = (log_entry.get("level") or "INFO").upper()
                component = log_entry.get("component", "danbooru_gallery")
                message = log_entry.get("message", "")
                # 映射级别
                if level in ("ERROR", "CRITICAL"):
                    logger.error(f"[JS/{component}] {message}")
                elif level in ("WARN", "WARNING"):
                    logger.warning(f"[JS/{component}] {message}")
                elif level == "DEBUG":
                    logger.debug(f"[JS/{component}] {message}")
                else:
                    logger.info(f"[JS/{component}] {message}")
        except Exception as e:
            logger.warning(f"[JSEndpoint] 日志转发错误: {e}")
        return web.json_response({"success": True})

    reg.add(_LOG_PATH)


try:
    _register_js_log_batch_route("/malora_gallery/logs/batch")
    # 独立画廊保留原来的旧路径。
except Exception as _e:
    logger.warning(f"[Danbooru-Gallery] JS 日志端点注册跳过: {_e}")

# ================================
# Tag翻译API接口
# ================================

@PromptServer.instance.routes.get("/malora_gallery/translate_tag")
async def translate_tag_route(request):
    """翻译单个tag"""
    try:
        tag = request.query.get("tag", "").strip()
        if not tag:
            return web.json_response({"success": False, "error": "缺少tag参数"})
        
        translation = translation_system.translate_tag(tag)
        return web.json_response({
            "success": True,
            "tag": tag,
            "translation": translation
        })
    except Exception as e:
        logger.error(f"翻译tag接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.post("/malora_gallery/translate_tags_batch")
async def translate_tags_batch_route(request):
    """批量翻译tags"""
    try:
        data = await request.json()
        tags = data.get("tags", [])
        
        if not isinstance(tags, list):
            return web.json_response({"success": False, "error": "tags必须是数组"})
        
        translations = translation_system.translate_tags_batch(tags)
        return web.json_response({
            "success": True,
            "translations": translations
        })
    except Exception as e:
        logger.error(f"批量翻译tags接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.get("/malora_gallery/search_chinese")
async def search_chinese_route(request):
    """中文搜索匹配 - 优先使用FTS5数据库搜索"""
    try:
        query = request.query.get("query", "").strip()
        limit = int(request.query.get("limit", "10"))
        source = request.query.get("source", "danbooru")
        adapter = get_site_adapter(source)

        if not query:
            return web.json_response({"success": True, "results": []})

        # 加载配置
        config = load_autocomplete_config()

        # ✅ 优先使用FTS5数据库搜索（速度更快，10-50ms → 2-5ms）
        if adapter.key == "danbooru" and get_db_manager and config['cache'].get('use_database_query', True):
            try:
                db = get_db_manager()
                db_results = await db.search_tags_optimized(query, limit, search_type="chinese")

                if db_results:
                    # 转换为前端期望的格式
                    formatted_results = [
                        {
                            'tag': tag['tag'],
                            'translation_cn': tag.get('translation_cn'),
                            'category': tag['category'],
                            'post_count': tag['post_count'],
                            'match_score': tag.get('match_score', 5)
                        }
                        for tag in db_results
                    ]
                    logger.debug(f"[SearchChinese] FTS5数据库查询: '{query}' -> {len(formatted_results)}条结果")
                    return web.json_response({
                        "success": True,
                        "query": query,
                        "results": formatted_results
                    })
            except Exception as e:
                logger.warning(f"[SearchChinese] FTS5查询失败: {e}，回退到translation_system")

        # ⚠️ Fallback: 使用旧的translation_system（线性搜索，较慢）
        try:
            results = translation_system.search_chinese_tags(query, limit)
            logger.debug(f"[SearchChinese] translation_system查询: '{query}' -> {len(results)}条结果")
            return web.json_response({
                "success": True,
                "query": query,
                "results": results
            })
        except Exception as e:
            logger.error(f"[SearchChinese] translation_system查询失败: {e}")
            return web.json_response({
                "success": False,
                "error": str(e)
            })

    except Exception as e:
        logger.error(f"中文搜索接口错误: {e}")
        return web.json_response({"success": False, "error": str(e)})

@PromptServer.instance.routes.get("/malora_gallery/autocomplete_with_translation")
async def get_autocomplete_with_translation(request):
    """带翻译的自动补全API - 三层查询机制：数据库 → API → 空结果"""
    try:
        query = request.query.get("query", "")
        limit = int(request.query.get("limit", "20"))
        source = request.query.get("source", "danbooru")
        adapter = get_site_adapter(source)

        if not query:
            return web.json_response([])

        # 加载配置
        config = load_autocomplete_config()

        # ✅ 第1层：查询本地SQLite数据库（已包含翻译）
        if adapter.key == "danbooru" and get_db_manager and config['cache'].get('use_database_query', True):
            try:
                db = get_db_manager()
                db_results = await db.search_tags_by_prefix(query, limit)

                if db_results:
                    # 数据库有结果，转换格式（已包含translation_cn）
                    formatted_results = [
                        {
                            'name': tag['tag'],
                            'category': tag['category'],
                            'post_count': tag['post_count'],
                            'translation': tag.get('translation_cn'),
                            'aliases': tag.get('aliases', [])
                        }
                        for tag in db_results
                    ]
                    logger.debug(f"[AutocompleteTranslation] 数据库查询成功: '{query}' -> {len(formatted_results)}条结果")
                    return web.json_response(formatted_results)
                else:
                    logger.debug(f"[AutocompleteTranslation] 数据库无结果: '{query}'")
            except Exception as e:
                logger.warning(f"[AutocompleteTranslation] 数据库查询失败: {e}，尝试API fallback")

        # ✅ 第2层：Fallback到Danbooru API（需要手动添加翻译）
        if config['offline_mode'].get('fallback_to_remote', True):
            try:
                timeout = config['offline_mode'].get('remote_timeout_ms', 2000) / 1000.0

                tags_url = adapter.tags_url
                params = adapter.build_autocomplete_params(query, limit)
                credentials = get_site_credentials(adapter)
                if not has_required_site_credentials(adapter, credentials):
                    if adapter.key == "gelbooru":
                        logger.info("[Gelbooru] 未配置 User ID/API Key，改用公开 autocomplete2")
                        params = adapter.build_public_autocomplete_params(query, limit)
                        response = await _run_http_request(
                            _gelbooru_request,
                            "GET",
                            tags_url,
                            request_kind="api",
                            params=params,
                            timeout=timeout,
                        )
                        response.raise_for_status()
                        result = adapter.normalize_public_autocomplete_response(response.json())
                        for tag_data in result:
                            tag_name = tag_data.get('name', '')
                            tag_data['translation'] = translation_system.translate_tag(tag_name)
                        return web.json_response(result)
                    logger.warning(f"[{adapter.key}] 缺少必要认证信息，已跳过带翻译自动补全请求")
                    return web.json_response([])
                params = adapter.apply_auth_params(params, credentials)

                username, api_key = load_user_auth()
                auth = HTTPBasicAuth(username, api_key) if adapter.requires_auth and username and api_key else None

                logger.debug(f"[AutocompleteTranslation] 调用远程API({adapter.key}): '{query}' (超时: {timeout}s)")
                if adapter.key == "gelbooru":
                    response = await _run_http_request(
                        _gelbooru_request,
                        "GET",
                        tags_url,
                        request_kind="api",
                        params=params,
                        timeout=timeout,
                    )
                else:
                    response = await _run_http_request(
                        _danbooru_request,
                        "GET",
                        tags_url,
                        params=params,
                        auth=auth,
                        timeout=timeout,
                    )
                response.raise_for_status()

                result = adapter.normalize_autocomplete_response(response.json())

                # 为每个tag添加翻译
                if isinstance(result, list):
                    for tag_data in result:
                        tag_name = tag_data.get('name', '')
                        translation = translation_system.translate_tag(tag_name)
                        tag_data['translation'] = translation

                    logger.info(f"[AutocompleteTranslation] API查询成功: '{query}' -> {len(result)}条结果")

                return web.json_response(result)

            except requests.Timeout:
                logger.warning(f"[AutocompleteTranslation] 远程API超时 (>{timeout}s): '{query}'")
            except requests.exceptions.RequestException as e:
                logger.warning(f"[AutocompleteTranslation] 远程API失败: {e}")
            except Exception as e:
                logger.error(f"[AutocompleteTranslation] API调用错误: {e}")

        # ✅ 第3层：返回空结果
        logger.debug(f"[AutocompleteTranslation] 所有查询方式均无结果: '{query}'")
        return web.json_response([])

    except Exception as e:
        logger.error(f"[AutocompleteTranslation] 处理请求时发生错误: {e}")
        return web.json_response([])

class SuperGalleryNode:
    _post_cache = {}
    _post_cache_lock = threading.Lock()

    @classmethod
    def _get_cached_posts(cls, cache_key, max_age):
        with cls._post_cache_lock:
            cached = cls._post_cache.get(cache_key)
            if cached is None:
                return None
            cached_data, timestamp = cached
            if time.time() - timestamp < max_age:
                return cached_data
            cls._post_cache.pop(cache_key, None)
            return None

    @classmethod
    def _cache_posts(cls, cache_key, result_text, max_entries=200):
        with cls._post_cache_lock:
            cls._post_cache[cache_key] = (result_text, time.time())
            if len(cls._post_cache) > max_entries:
                oldest_key = min(cls._post_cache, key=lambda key: cls._post_cache[key][1])
                del cls._post_cache[oldest_key]

    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {},
            "optional": {},
            "hidden": {
                "selection_data": ("STRING", {"default": "{}", "multiline": True, "forceInput": True}),
            },
        }

    RETURN_TYPES = ("IMAGE", "STRING")
    RETURN_NAMES = ("images", "prompts")
    OUTPUT_IS_LIST = (True, True)
    FUNCTION = "get_selected_data"
    CATEGORY = "danbooru"
    OUTPUT_NODE = True

    @classmethod
    def IS_CHANGED(cls, selection_data="{}", **kwargs):
        return selection_data or ""

    def get_selected_data(self, selection_data="{}", **kwargs):
        images = []
        prompts = []

        try:
            if not selection_data or selection_data == "{}":
                return ([torch.zeros(1, 1, 1, 3)], [""])
            data = json.loads(selection_data)
            selections = data.get("selections", [])

            if not selections:
                return ([torch.zeros(1, 1, 1, 3)], [""])

            # images 输出口是否连线（前端在 selection_data 里带 download_image 标志）。
            # 没连线时只出提示词，不必下载原图 —— 否则纯提示词工作流每次要等十几秒下载。
            should_download = bool(data.get("download_image", True))

            # 运行时真正加载进画廊的图 → 记进该画廊的历史（按画廊类型分桶，不需要 uid）
            if _history_record:
                for sel in selections:
                    if isinstance(sel, dict) and sel.get("image_url"):
                        try:
                            _site_key = str(sel.get("source_site") or "").lower()
                            _hist_cap = _get_history_limit()
                            if _site_key == "civitai":
                                _history_record(_CIV_HISTORY_DIR, "civitai", sel, max_items=_hist_cap)
                            elif _site_key == "pixiv":
                                _history_record(_HISTORY_DIR, "pixiv", sel, max_items=_hist_cap)
                            else:
                                _history_record(_HISTORY_DIR, "danbooru", sel, max_items=_hist_cap)
                        except Exception as e:
                            logger.error(f"写历史失败 {e}")

            for sel in selections:
                prompt = sel.get("prompt", "")
                image_url = sel.get("image_url")
                prompts.append(prompt)
                if not should_download:
                    # 只连了提示词输出：跳过下载，占位空图（保持 OUTPUT_IS_LIST 长度一致）
                    images.append(torch.zeros(1, 1, 1, 3))
                    continue
                if image_url:
                    try:
                        img_data = _fetch_supported_media(image_url)
                        img = Image.open(io.BytesIO(img_data)).convert("RGB")
                        img_array = np.array(img).astype(np.float32) / 255.0
                        tensor = torch.from_numpy(img_array)[None,]
                        images.append(tensor)
                    except Exception as e:
                        # Detect whether this selection references a video/animated
                        # media item. If so, try the post's still preview frame so
                        # the pipeline still gets an image instead of a blank.
                        # P站原图走 Pixiv 代理失败时，同样回退到图床 WebP 预览图。
                        recovered = False
                        lowered = str(image_url).lower()
                        is_video = any(lowered.endswith(ext) for ext in (".mp4", ".webm", ".mkv", ".mov", ".gif"))
                        is_pixiv = str(sel.get("source_site") or "").lower() == "pixiv"
                        if (is_video or is_pixiv) and str(sel.get("preview_url") or "").strip():
                            try:
                                img_data = _fetch_supported_media(sel.get("preview_url"))
                                img = Image.open(io.BytesIO(img_data)).convert("RGB")
                                img_array = np.array(img).astype(np.float32) / 255.0
                                images.append(torch.from_numpy(img_array)[None,])
                                recovered = True
                                logger.info(f"{'视频类媒体' if is_video else 'P站原图'}改用预览图 {image_url} -> {sel.get('preview_url')}")
                            except Exception as preview_error:
                                logger.error(f"预览帧/预览图加载失败 {sel.get('preview_url')}: {preview_error}")
                        if not recovered:
                            logger.error(f"图片加载失败 {image_url}: {e}")
                            images.append(torch.zeros(1, 1, 1, 3))
                else:
                    images.append(torch.zeros(1, 1, 1, 3))

            if not images:
                return ([torch.zeros(1, 1, 1, 3)], [""])

        except Exception as e:
            logger.error(f"选择处理错误: {e}")
            return ([torch.zeros(1, 1, 1, 3)], [""])

        return (images, prompts)
    
    @staticmethod
    def get_posts_internal(tags: str, limit: int = 100, page: int = 1, rating: str = None, source: str = "danbooru", gelbooru_display_all_site_content: bool = None, force_public_detail: bool = False, before_id=None, gelbooru_dedup_mode: str = "off"):
        settings = load_settings()
        cache_enabled = settings.get("cache_enabled", True)
        max_cache_age = settings.get("max_cache_age", 3600)
        persistent_cache_age = settings.get("persistent_post_cache_age", 2592000)
        adapter = get_site_adapter(source)
        if gelbooru_display_all_site_content is None:
            gelbooru_display_all_site_content = settings.get("gelbooru_display_all_site_content", False)

        if gelbooru_dedup_mode not in ("off", "on", "on_auth"):
            gelbooru_dedup_mode = "off"

        # before_id 分页：数字校验，防注入
        before_id = str(before_id).strip() if before_id else ""
        if before_id and not before_id.isdigit():
            before_id = ""
        if before_id and re.search(r'(?:^|\s)(?:order|ordfav|sort):', tags or ''):
            before_id = ""
        if before_id and not (
            adapter.key == "danbooru"
            or (adapter.key == "gelbooru" and gelbooru_dedup_mode in ("on", "on_auth"))
        ):
            before_id = ""

        credentials = get_site_credentials(adapter)
        has_gelbooru_creds = has_required_site_credentials(adapter, credentials)
        persistent_cache = get_gallery_post_cache() if adapter.key == "gelbooru" and cache_enabled else None
        persistent_source = (
            "gelbooru:display_all" if gelbooru_display_all_site_content else "gelbooru:default"
        )

        def enrich_gelbooru_posts(posts):
            if not persistent_cache or not posts:
                return posts
            try:
                normal_posts = [post for post in posts if isinstance(post, dict) and not post.get("error")]
                # Preserve error slots and ordering while replacing normal posts by ID.
                cached_by_id = {
                    str(post.get("id")): post
                    for post in persistent_cache.merge_cached_posts(
                        persistent_source,
                        normal_posts,
                        persistent_cache_age,
                    )
                }
                enriched = [
                    cached_by_id.get(str(post.get("id")), post)
                    if isinstance(post, dict) and not post.get("error")
                    else post
                    for post in posts
                ]
                return persistent_cache.classify_posts(persistent_source, enriched)
            except Exception as exc:
                logger.warning(f"[GelbooruCache] 本地分类/缓存读取失败，回退原始列表: {exc}")
                return posts

        # 创建缓存键（rating一化排序，避免不同排序命中两条缓存）
        rating_key = ','.join(sorted(r.strip().lower() for r in (rating or '').split(',') if r.strip()))
        site_options_key = ""
        if adapter.key == "gelbooru":
            site_options_key = "display_all" if gelbooru_display_all_site_content else "default"
            site_options_key += f"_dedup_{gelbooru_dedup_mode}"
        response_shape_key = "detail" if force_public_detail else "list"
        cache_key = f"{adapter.key}:{site_options_key}:{response_shape_key}:{tags}:{limit}:{page}:{rating_key}:{before_id}"

        # 判断是否获取收藏列表，如果是清除缓存以避免相同的请求前端列表不更新
        match = re.search(r'\bordfav:([^\s]+)', tags)

        # 如果启用了缓存，则检查缓存
        if cache_enabled and not match:
            cached_data = SuperGalleryNode._get_cached_posts(cache_key, max_cache_age)
            if cached_data is not None:
                if adapter.key == "gelbooru" and not force_public_detail:
                    try:
                        cached_posts = json.loads(cached_data)
                        cached_data = json.dumps(enrich_gelbooru_posts(cached_posts), ensure_ascii=False)
                    except (TypeError, json.JSONDecodeError):
                        pass
                return (cached_data,)

        # 分离 date: 标签和其他标签
        date_tag = ''
        other_tags = []
        for tag in tags.split(' '):
            if tag.strip().startswith('date:'):
                date_tag = tag.strip()
            elif tag.strip():
                other_tags.append(tag.strip())

        # 动态 max_tags：Gelbooru cursor 模式下 id:<X 占用一个名额
        if adapter.key == "gelbooru" and gelbooru_dedup_mode in ("on", "on_auth"):
            if gelbooru_dedup_mode == "on_auth" and has_gelbooru_creds:
                max_tags = 10
            else:
                max_tags = 1
        else:
            max_tags = 2
        if len(other_tags) > max_tags:
            other_tags = other_tags[:max_tags]
        
        # 重新组合标签
        final_tags = ' '.join(other_tags)
        if date_tag:
            final_tags = f"{final_tags} {date_tag}".strip()

        rating_query = ""
        if adapter.key == "danbooru" and rating and rating.lower() != 'all':
            allowed = {'general', 'sensitive', 'questionable', 'explicit', 'g', 's', 'q', 'e'}
            rating_values = [r.strip().lower() for r in rating.split(',') if r.strip()]
            rating_values = [r for r in rating_values if r in allowed]
            # 去重但保持顺序
            rating_values = list(dict.fromkeys(rating_values))
            if len(rating_values) == 1:
                rating_query = f"rating:{rating_values[0]}"
            elif len(rating_values) > 1:
                # Danbooru 的 ~ 不是 OR 语义，多选分级用排除未选中的方式表达。
                aliases = {"g": "general", "s": "sensitive", "q": "questionable", "e": "explicit"}
                all_ratings = ["general", "sensitive", "questionable", "explicit"]
                selected = {aliases.get(value, value) for value in rating_values}
                excluded = [value for value in all_ratings if value not in selected]
                rating_query = ' '.join(f"-rating:{value}" for value in excluded)
        elif adapter.key != "danbooru":
            rating_query = rating
        
        tags = final_tags
        # Gelbooru cursor（id:<X）要追加到 tags（cursor 在 tags 之后，不是之前）
        # D站游标 page=b<id> 在下面单独处理，不拼 tags
        if before_id and adapter.key == "gelbooru":
            tags = f"{tags} id:<{before_id}".strip()

        username, api_key = load_user_auth()
        auth = HTTPBasicAuth(username, api_key) if adapter.requires_auth and username and api_key else None
        if adapter.key == "gelbooru" and force_public_detail:
            def is_queue_ready_detail(post):
                return bool(
                    isinstance(post, dict)
                    and post.get("file_url")
                    and post.get("_tag_categories_exact")
                    and not post.get("_gelbooru_preview_only")
                )

            requested_id_match = re.search(r"(?:^|\s)id:(\d+)(?:\s|$)", tags or "")
            if persistent_cache and requested_id_match:
                try:
                    cached_details = persistent_cache.get_posts(
                        persistent_source,
                        [requested_id_match.group(1)],
                        persistent_cache_age,
                    )
                    cached_post = cached_details.get(requested_id_match.group(1))
                    if is_queue_ready_detail(cached_post):
                        result_text = json.dumps([cached_post], ensure_ascii=False)
                        SuperGalleryNode._cache_posts(cache_key, result_text)
                        return (result_text,)
                except Exception as exc:
                    logger.warning(f"[GelbooruCache] 持久缓存读取失败，继续请求详情: {exc}")
            posts = _fetch_gelbooru_public_posts(
                adapter,
                tags,
                limit,
                page,
                rating_query,
                gelbooru_display_all_site_content,
                hydrate_details=True,
            )
            if persistent_cache:
                try:
                    for post in posts:
                        if is_queue_ready_detail(post):
                            persistent_cache.put_post(persistent_source, post)
                except Exception as exc:
                    logger.warning(f"[GelbooruCache] 详情持久化失败: {exc}")
            result_text = json.dumps(posts, ensure_ascii=False)
            if cache_enabled and posts and all(is_queue_ready_detail(post) for post in posts):
                SuperGalleryNode._cache_posts(cache_key, result_text)
            return (result_text,)

        if not has_required_site_credentials(adapter, credentials):
            if adapter.key == "gelbooru":
                logger.info("[Gelbooru] 未配置 User ID/API Key，改用公开网页解析模式")
                posts = _fetch_gelbooru_public_posts(adapter, tags, limit, page, rating_query, gelbooru_display_all_site_content)
                posts = enrich_gelbooru_posts(posts)
                result_text = json.dumps(posts, ensure_ascii=False)

                if cache_enabled and not (adapter.key == "gelbooru" and gelbooru_display_all_site_content and not posts):
                    # 跳过 error 占位格缓存（否则一次限流会让接下来 TTL 内都看不到新图）
                    has_error_placeholder = posts and any(isinstance(p, dict) and p.get("error") for p in posts)
                    if not has_error_placeholder:
                        SuperGalleryNode._cache_posts(cache_key, result_text)

                return (result_text,)
            logger.warning(f"[{adapter.key}] 缺少必要认证信息，已跳过帖子请求")
            return ("[]",)
            
        params = adapter.build_posts_params(tags, limit, page, rating_query)
        params = adapter.apply_auth_params(params, credentials)
        # D站游标 page=b<id>，G站已通过 tags 注入
        if before_id and adapter.key == "danbooru":
            params["page"] = f"b{before_id}"

        def _request_list_page():
            if adapter.key == "gelbooru":
                return _gelbooru_request("GET", adapter.posts_url, request_kind="api", params=params, timeout=15)
            return _danbooru_request("GET", adapter.posts_url, params=params, auth=auth, timeout=15)

        try:
            # 连接抖动由 DanbooruHttpClient 内部统一处理（清空死连接池后重试一次），
            # 这里不要再套一层重试：两层叠加会把最坏延迟拉到 30s 以上，
            # 用户看到的就是"首屏半天不出来"。
            response = _request_list_page()
            if response.status_code == 401 and adapter.key == "gelbooru":
                logger.warning("[Gelbooru] DAPI 返回 401，改用公开网页解析模式")
                posts = _fetch_gelbooru_public_posts(adapter, tags, limit, page, rating_query, gelbooru_display_all_site_content)
            else:
                response.raise_for_status()
                posts = adapter.normalize_posts_response(response.json())

            if adapter.key == "gelbooru":
                posts = enrich_gelbooru_posts(posts)

            result_text = json.dumps(posts, ensure_ascii=False)

            if cache_enabled and not (adapter.key == "gelbooru" and gelbooru_display_all_site_content and not posts):
                has_error_placeholder = posts and any(isinstance(p, dict) and p.get("error") for p in posts)
                if not has_error_placeholder:
                    SuperGalleryNode._cache_posts(cache_key, result_text)

            return (result_text,)
        except requests.Timeout as e:
            logger.error(f"请求超时: {e}")
            payload = build_gallery_error_payload(adapter.key, "加载图片列表", exc=e, retries_exhausted=True, retry_count=1)
            return (json.dumps([payload], ensure_ascii=False),)
        except requests.RequestException as e:
            logger.error(f"请求异常: {e}")
            payload = build_gallery_error_payload(adapter.key, "加载图片列表", exc=e, retries_exhausted=True, retry_count=1)
            return (json.dumps([payload], ensure_ascii=False),)
        except Exception as e:
            logger.error(f"未知错误: {e}")
            payload = build_gallery_error_payload(adapter.key, "加载图片列表", exc=e, retries_exhausted=True, retry_count=1)
            return (json.dumps([payload], ensure_ascii=False),)

# ComfyUI 必须的字典
def get_node_class_mappings():
    return {
        "SuperGalleryNode": SuperGalleryNode
    }

def get_node_display_name_mappings():
    return {
        "SuperGalleryNode": "lyw-Gallery Super (Danbooru/Gelbooru/Civitai/Pixiv)"
    }

NODE_CLASS_MAPPINGS = get_node_class_mappings()
NODE_DISPLAY_NAME_MAPPINGS = get_node_display_name_mappings()

