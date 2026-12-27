# -*- coding: utf-8 -*-
"""ComfyUI-lyw-MA-Loader

由 ComfyUI-Magic-Assistant 的「🚀 强力lora加载器 Magic Power LoRA Loader」节点
单独拆分而来，作为独立插件运行，与原插件互不影响：

- 独立的 Python 模块与类（MAPowerLoraLoader）
- 独立的前端扩展（NODE_NAME = "MAPowerLoraLoader"）
- 独立的后端路由前缀（/malora/lora/*），不与原插件的 /ma/lora/* 冲突
- 独立的 userdata 目录（本插件目录内），预设与 LoRA 元数据独立存储

节点显示名：MA加载器
"""

import os
from pathlib import Path

# 屏蔽 kornia 可选依赖提示（与原插件一致，保持导入安静）
os.environ.setdefault("KORNIA_INSTALLATION_MODE", "skip")
os.environ.setdefault("KORNIA_AUTOINSTALL", "0")

_CANONICAL_DIR_NAME = "ComfyUI-lyw-MA-Loader"


def _is_same_plugin_copy(path: Path) -> bool:
    """靠文件指纹判断是不是本插件的另一份拷贝（备份目录、.bak、压缩解压出来的副本）。"""
    try:
        return (path / "nodes" / "ma_power_lora.py").is_file() and (path / "web" / "ma_power_lora.js").is_file()
    except Exception:
        return False


def _quarantine_duplicate_copies():
    """启动时把 custom_nodes 下的重复拷贝改名成 <目录名>.disabled。

    背景：拷贝会被 ComfyUI 一起 import（同名节点后加载的覆盖先加载的），旧拷贝的
    web/ma_power_lora.js 也会被浏览器加载并注册同名前端扩展，于是「代码改了页面没变」。
    ComfyUI 会跳过 .disabled 结尾的目录，所以这里只改名、不删除，下次启动即生效。
    只有规范目录（本插件本体）有权清扫，避免副本反而把本体关掉。
    """
    root = Path(__file__).resolve().parent
    if root.name != _CANONICAL_DIR_NAME:
        print("\033[33m🅼🅰 [MA Loader] 注意：当前从非标准目录加载（" + root.name + "），"
              "如果这是拷贝，正式目录里的新版可能被它覆盖\033[0m")
        return []
    moved = []
    try:
        siblings = sorted(root.parent.iterdir())
    except Exception:
        return []
    for d in siblings:
        if d == root or not d.is_dir():
            continue
        if d.name.endswith(".disabled"):
            continue
        if not _is_same_plugin_copy(d):
            continue
        try:
            target = d.parent / (d.name + ".disabled")
            if target.exists():
                print("\033[33m🅼🅰 [MA Loader] 重复拷贝已存在同名 .disabled，跳过：" + d.name + "\033[0m")
                continue
            d.rename(target)
            moved.append(d.name)
        except Exception as e:
            print("\033[33m🅼🅰 [MA Loader] 无法隔离重复拷贝 " + d.name + "：" + str(e) + "\033[0m")
    return moved


_DUPLICATES_MOVED = _quarantine_duplicate_copies()

from . import image_gallery as _image_gallery
from .nodes.ma_power_lora import MAPowerLoraLoader
from .nodes.llm_style_filter import MALLMStyleFilter

NODE_CLASS_MAPPINGS = {
    "MAPowerLoraLoader": MAPowerLoraLoader,
    "MALLMStyleFilter": MALLMStyleFilter,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "MAPowerLoraLoader": "lyw-MA Loader",
    "MALLMStyleFilter": "lyw Style Filter",
}

# 画廊节点已从 ComfyUI-lyw-Super-Gallery 合并到本插件：
# py 在 gallery/，前端在 web/gallery/。
try:
    from .gallery.danbooru_gallery import (
        NODE_CLASS_MAPPINGS as _gallery_mappings,
        NODE_DISPLAY_NAME_MAPPINGS as _gallery_names,
    )
    NODE_CLASS_MAPPINGS.update(_gallery_mappings)
    NODE_DISPLAY_NAME_MAPPINGS.update(_gallery_names)
except Exception as e:  # noqa: BLE001
    print(f"[MA Loader] 加载 gallery.danbooru_gallery 失败: {e}")

try:
    # 仅 import 触发 C 站后端路由（/super_civitai_gallery/*）；旧的独立 C 站节点不再暴露。
    from .gallery import civitai_gallery as _civitai_gallery  # noqa: F401
except Exception as e:  # noqa: BLE001
    print(f"[MA Loader] 加载 gallery.civitai_gallery 失败: {e}")

WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]

print("\n" + "\033[36m" + "=" * 60 + "\033[0m")
print("\033[36m🅼🅰 [MA Loader] loaded — lyw-MA Loader (standalone plugin)\033[0m")
print("\033[36m   👉 Nodes: " + str(list(NODE_CLASS_MAPPINGS.keys())) + "\033[0m")
if _DUPLICATES_MOVED:
    print("\033[33m   ⚠️ Duplicate copy detected and disabled (takes full effect on next launch): " + ", ".join(_DUPLICATES_MOVED) + "\033[0m")
    print("\033[33m   ⚠️ Please restart ComfyUI once so only the main copy loads\033[0m")
print("\033[36m" + "=" * 60 + "\033[0m" + "\n")
