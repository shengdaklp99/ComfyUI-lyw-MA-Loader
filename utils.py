# -*- coding: utf-8 -*-
"""MA 加载器独立插件的最小 utils。

本插件由 ComfyUI-Magic-Assistant 的「强力lora加载器」拆分而来，完全独立运行，
不复用原插件的任何运行时状态。此处仅提供本插件节点所需的最小接口：

- BASE_DIR：本插件根目录
- USER_DIR：本插件私有的 userdata 目录（预设、LoRA 元数据等均落在此处，
  与原插件 userdata 相互独立）
- PRESET_DIR：本插件私有的 savedata 目录
- MagicUtils：兼容原插件访问风格（MagicUtils.USER_DIR 等）
"""

import os
import json

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PRESET_DIR = os.path.join(BASE_DIR, "savedata")
USER_DIR = os.path.join(BASE_DIR, "userdata")

for _d in (PRESET_DIR, USER_DIR):
    try:
        os.makedirs(_d, exist_ok=True)
    except Exception:
        pass


class MagicUtils:
    BASE_DIR = BASE_DIR
    PRESET_DIR = PRESET_DIR
    USER_DIR = USER_DIR


# Civitai API Key 统一存放处：MA 加载器和合并进来的画廊共用同一份。
CIVITAI_KEY_FILE = os.path.join(USER_DIR, "civitai_key.json")


def _read_json_dict(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_json_atomic(path, data):
    import json
    import tempfile

    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".civitai-key-", suffix=".tmp", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.replace(tmp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def load_shared_civitai_api_key():
    """读取共享 Civitai Key；首次运行时把旧画廊/旧 MA 设置里的 Key 迁移过来。
    共享文件存在但为空表示用户主动清空，不会再从旧文件复活。"""
    import json

    if os.path.exists(CIVITAI_KEY_FILE):
        return str(_read_json_dict(CIVITAI_KEY_FILE).get("civitai_api_key") or "").strip()
    candidates = (
        os.path.join(BASE_DIR, "gallery", "config.json"),
        os.path.join(USER_DIR, "mpl_settings.json"),
    )
    for path in candidates:
        key = str(_read_json_dict(path).get("civitai_api_key") or "").strip()
        if key:
            save_shared_civitai_api_key(key)
            return key
    save_shared_civitai_api_key("")
    return ""


def save_shared_civitai_api_key(key):
    """保存/清空共享 Civitai Key（空字符串也写入空值，防止旧配置迁移回来）。"""
    value = "".join(str(key or "").split())[:512]
    _write_json_atomic(CIVITAI_KEY_FILE, {"civitai_api_key": value})
    return value
