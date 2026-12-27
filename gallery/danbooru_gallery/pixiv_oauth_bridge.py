# -*- coding: utf-8 -*-
"""pixiv:// 协议回调桥：把浏览器授权后跳转的 pixiv://account/login?code=... 转发给本机 ComfyUI 后端。

由系统注册为 pixiv:// 协议处理器后调用：
  pythonw pixiv_oauth_bridge.py <本地回调地址> <pixiv://... 回调 URL>
"""
import sys
import urllib.parse
import urllib.request


def main():
    if len(sys.argv) < 3:
        return
    callback_base = sys.argv[1]
    raw_url = sys.argv[2]
    sep = "&" if "?" in callback_base else "?"
    target = callback_base + sep + urllib.parse.urlencode({"url": raw_url})
    try:
        urllib.request.urlopen(target, timeout=10).read()
    except Exception:
        pass


if __name__ == "__main__":
    main()
