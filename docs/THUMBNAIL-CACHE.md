# 缩略图加载与缓存机制（可复用版）

这份文档把 MA-Loader 这轮预览图提速的机制整理成「可搬到其它节点 / 插件」的说明。
包含三层缓存、五处前端行为、实测数据、以及踩过的坑。**照最后一节「复用清单」改就能直接用。**

> 适用版本：1.0.17 及之后的 1.9 补丁版仍然保留同一套机制（`appendCardsChunked` 分页、`_cardLoader` 追批、`reveal` 同显、`/malora/base_models/image` 路由）。

---

## 0. 一句话总结

> **后端不现场解码、只吐磁盘上已生成的 webp；前端不批量塞 base64、不整目录建卡、卡片等封面解码好再一起出现。**

图片层和 LoRA Manager 打平（热缓存 0 请求、冷缓存单图 30ms 级）；
切换目录的差距不来自图片，而来自「一次重建整个目录的 DOM」，所以必须配合分页渲染。

---

## 1. 实测基准（本机 148 张 LoRA 的 krea2 目录）

| 场景 | 改前 | 改后 |
|---|---|---|
| 切目录生成卡片 | 2ms（但 146 张卡 + 146 个 img 全建） | 2ms（只建 30 张） |
| 首屏出图（热缓存） | 8 张 50ms，后面陆续 | 30 张同帧 |
| 首屏出图（冷缓存） | 12 张 340ms | 32 张 382ms，卡片与封面同时出现 |
| 首屏图片请求数 | 113 个（一开窗全发） | 30 个 |
| 单图接口 | 冷 29ms / 热 0ms（HTTP 缓存） | 同 |
| `/malora/lora/list`（836 项） | 66–87ms 每次打开都请求 | 30 秒内复用，0ms |

---

## 2. 三层缓存

```
┌ 浏览器 HTTP 缓存（3 天 + ETag）        ← 热启动零请求，换图靠 ETag 重验
├ wst 磁盘缓存（webp，源图 mtime 入 key）← 换图自动换文件名，画廊/其它插件共用同一份
└ IndexedDB + 内存 Map（data URI）       ← 只给「批量接口 / dataURI 模式」的旧路径用，URL 模式不需要
```

三层不要混用：**URL 模式走前两层就够**，把几 MB base64 塞进 IndexedDB 反而会拖慢首次 hydrate。

---

## 3. 后端：单图路由 + wst 磁盘缓存

### 3.1 wst 仓库（`wst_store.py`，可整文件拷走）

- 目录：插件根 `wst/`，可用 `wst_config.json` 的 `{"dir": "..."}` 改
- 文件名：`<namespace前3位>_<sha1(key)[:24]>.webp`
- **key 必须带源图 mtime**：

```python
def thumb_key(source, width):
    real = os.path.realpath(source).lower()
    mtime = int(os.path.getmtime(source))
    return "n:%s|%d|%d" % (real, mtime, int(width or 0))
```

这样源图一改，key 变了、文件名变了，浏览器缓存和磁盘缓存都自动失效，**不需要手动清缓存**。

### 3.2 生成规则（必须和消费方逐字节一致）

```python
im = ImageOps.exif_transpose(image).convert("RGB")
if width and im.width > width:
    ratio = width / float(im.width)
    im = im.resize((width, max(1, int(im.height * ratio))), Image.LANCZOS)
buf = io.BytesIO()
im.save(buf, format="WEBP", quality=78, method=4)
```

写盘用 `tmp + os.replace`（原子替换，避免半截文件被读到）。
宽度统一 200（和画廊 `THUMB_WIDTH` 一致，才能共用同一份 wst 文件）。

### 3.3 路由骨架

```python
@PromptServer.instance.routes.get("/yourplugin/thumb")
async def thumb(request):
    name = request.query.get("name")
    if not name:
        return web.Response(status=404)
    img_path = await _run_blocking(get_preview_path, name)   # 找预览图，可能扫目录 → 必须进线程池
    if not img_path or not os.path.exists(img_path):
        return web.Response(status=404)

    width = int(request.query.get("w") or 0)
    if width:
        data, etag = await _run_blocking(_build_thumbnail, img_path, width)  # PIL 解码 → 也要线程池
        if data is not None:
            return web.Response(
                body=data,
                content_type="image/webp",
                headers={"Cache-Control": "public, max-age=259200", "ETag": etag},
            )
    # 生成失败退回原图
    return web.FileResponse(img_path, headers={"Cache-Control": "public, max-age=259200"})
```

要点：

1. **所有可能阻塞的函数都过 `_run_blocking`**（`asyncio.to_thread` 或 `run_in_executor`）。
   ComfyUI 的 prompt server 是单线程事件循环，同步 PIL 解码会把整站卡住。
2. **`max-age=259200`（3 天），不要 `immutable`**。带 ETag 的话，3 天后浏览器回来验证一次，
   命中 304 只花 1ms；`immutable` 会让它一年都不回头问，用户换了封面看不到。
3. **ETag 用磁盘文件名**（已经包含源图 mtime），不需要额外算 hash：

```python
etag = '"' + os.path.basename(cache_file)[:-5] + '"'
```

4. 视频预览（`.mp4/.webm`）先用 `imageio_ffmpeg` 抽首帧再进 PIL；抽不出来就返回 404，前端显示 No Image。

---

## 4. 前端 A：直接挂 URL，不要批量 base64

```js
img.src = api.apiURL(`/yourplugin/thumb?name=${encodeURIComponent(name)}&w=200`);
```

- 每张一次请求，听着比批量差，但有 HTTP 缓存后**热启动是 0 请求**，而且浏览器自己管并发和内存。
- 批量接口（一次 16 张 base64）只适合「无法走 HTTP 缓存」的场景（比如需要跨域或需要立即拿像素）。
  一旦用批量：单批上限 16、总量上限 400、写满按 `t` 索引淘汰最旧 —— 这些见第 7 节。
- 换图刷新：给 URL 追加 `&t=<时间戳>`，只在「用户刚上传/爬取新图」时加，平时不加。

```js
const MPL_IMG_BUST = new Map();          // name -> 时间戳
function bumpImage(name) { MPL_IMG_BUST.set(String(name), Date.now()); dropThumb(name); }
function bustSuffix(name) { const t = MPL_IMG_BUST.get(String(name || "")); return t ? "&t=" + t : ""; }
```

---

## 5. 前端 B：分页渲染（真正解决「切目录慢」的部分）

虚拟滚动没必要照抄，**分页 + 滚动追加**就能拿到 95% 的效果：

```js
let _renderToken = 0;      // 渲染代次，切目录时 +1，旧批次自动作废
let _cardLoader = null;    // 下一批的构造函数
let _pendingScrollTop = null;

const appendCardsChunked = (taskList, batch = 30) => {
    const token = ++_renderToken;
    let idx = 0;
    const runBatch = () => {
        if (token !== _renderToken) return;               // 已经切到别的目录了
        const end = Math.min(idx + batch, taskList.length);
        const frag = document.createDocumentFragment();
        for (; idx < end; idx++) {
            const card = taskList[idx]();
            if (card) frag.appendChild(card);
        }
        content.appendChild(frag);
        if (_pendingScrollTop != null) {
            content.scrollTop = _pendingScrollTop;
            // 还没建够高，达不到原位置：继续补，别让用户看到跳回顶部
            if (content.scrollTop < _pendingScrollTop - 1 && idx < taskList.length) {
                setTimeout(runBatch, 0);
                return;
            }
        }
        if (idx < taskList.length) _cardLoader = runBatch; // 等滚到底再建
        else { _cardLoader = null; _pendingScrollTop = null; }
    };
    runBatch();
};

// 只在内容区绑一次
content.addEventListener("scroll", () => {
    if (!_cardLoader) return;
    if (content.scrollTop + content.clientHeight >= content.scrollHeight - 320) {
        const fn = _cardLoader; _cardLoader = null; fn();
    }
}, { passive: true });

// 每次重渲染（切换目录/刷新）开头
const renderContent = (preserveScroll = false) => {
    _renderToken++;          // 作废旧批次
    _cardLoader = null;
    _pendingScrollTop = preserveScroll ? content.scrollTop : null;
    content.innerHTML = "";
    // ...排序、文件夹卡、appendCardsChunked(...)
};
```

参数取值：`batch = 30`（6 列布局约 5 行，正好盖住视口 + 1 行缓冲）；触发阈值 `320px`。

---

## 6. 前端 C：封面和卡片一起出现（消除「黑块 → 图」的闪烁）

**核心：卡片先占位但透明，封面 `onload` 时两者一起显示。** 不要转圈、不要淡入。

```js
card.style.opacity = "0";
card.style.transition = "opacity .12s";

const img = document.createElement("img");
img.style.cssText = "width:100%;height:100%;object-fit:cover;opacity:0;transition:none;display:block;";
img.decoding = "async";
img.fetchPriority = "high";

const reveal = () => { img.style.opacity = "1"; card.style.opacity = "1"; };
img.onload = reveal;
img.onerror = () => { /* 放 No Image 占位 */ card.style.opacity = "1"; };

img.src = `.../thumb?name=...&w=200`;

if (img.complete && img.naturalWidth > 0) reveal();        // 缓存命中：同一帧完成，等价同步
else setTimeout(() => { card.style.opacity = "1"; }, 400); // 兜底：后端现生成也别让卡片一直隐身
```

为什么这样最好：

- 卡片元素仍然立刻插入 DOM（网格位置稳定、滚动高度正确、不影响后续分页判断）
- 但用户看不到「黑框」，因为卡片本身是透明的
- 热缓存时 `complete` 立即为真，**卡片出现的那一帧就带图**
- 冷缓存时最多晚一张图的解码时间（200px webp 约 10–30ms）
- `400ms` 兜底只处理「后端在现生成 / 视频抽帧」等长尾

---

## 7. 前端 D：IndexedDB 二级缓存（只在必须用 data URI 时才加）

如果确实要维护一份 data URI 缓存：

```js
const DB = "xxx_thumbs", STORE = "thumbs", MAX = 400, BATCH = 16;

// schema：keyPath "key"，索引 "t"（写入时间），value = { key, d: dataURI, t }
// key = `${name.replace(/\\/g,"/")}|${width}`
```

三条必须遵守：

1. **写满要淘汰，不要 return**。早先实现是 `if (count >= MAX) return;`，结果缓存一旦满就永久冻结，
   之后每个新模型都冷启动重新请求 —— 表现为「越用越慢」。
   正确做法：按 `t` 索引开 cursor 删掉最旧的，删够再写。

```js
const over = count + list.length - MAX;
if (over > 0) await trimOldest(db, over);   // 用 index("t").openCursor() 顺序删
```

2. **hydrate 必须分片让出主线程**。`getAll()` 之后一次 for 循环灌 400 条 data URI，
   会卡住主线程一两百毫秒，正好压在弹窗首屏渲染上，看起来就像「缓存没生效」。

```js
let i = 0;
const step = () => {
    const end = Math.min(i + 40, rows.length);
    for (; i < end; i++) if (!MEM.has(rows[i].key)) MEM.set(rows[i].key, rows[i].d);
    if (i < rows.length) setTimeout(step, 0);
};
step();
```

3. **首次出图前最多等回填 300ms**，等不到就先用网络请求，别让用户干等。

**注意**：URL 模式下这一层基本可以不要。base64 一旦进了 DOM，主线程解码成本比浏览器原生的图片缓存高得多。

---

## 8. 失效与刷新

| 触发 | 要做什么 |
|---|---|
| 用户上传/爬取新封面 | `bumpImage(name)` → 内存缓存删 key + 之后 URL 带 `&t=<ts>` |
| 源图文件被替换 | **什么都不用做**：wst key 含 mtime，URL/文件名自动变 |
| 预览图被删除 | 接口 404 → 前端 `onerror` 换 No Image；顺手 `forgetThumb(name)` |
| 列表文件重命名 | 列表接口重新拉（或 30 秒缓存过期）；缩略图 key 用新路径 |

列表本身也值得缓存：`sessionStorage` 存 `{files, mtimes, t}`，30 秒内重开直接用，
避免每次打开都等 70–90ms；但「刷新」按钮必须强制重扫。

---

## 9. 明确不要做的事（都是实测踩出来的）

| ❌ 做法 | 为什么不行 |
|---|---|
| 打开弹窗前 `new Image()` 预热首屏 24 张 | 与真正的 `<img>` 抢同域 6 个连接，反而让首屏更慢；预热收益被连接争抢抵消 |
| 悬停文件夹就预取子目录 | 同上，鼠标划过一堆文件夹后连接全是无用请求 |
| 一开窗给全部卡片挂 `src`（146 个） | 排队 5 轮以上，首屏被后面的挤慢；必须分页 |
| 一边 `IntersectionObserver` 一边原生 `loading="lazy"` | 双重延迟，首屏白等 300ms+ |
| 一次请求整目录（148 张 ≈ 1.5MB base64） | 主线程 JSON 解析 + 解码，首屏直接卡死 |
| 卡片加转圈 + 0.3s 淡入 | 转圈 100% 会被用户读成「没缓存」；淡入拉长「黑块→图」的可见时间 |
| `Cache-Control: immutable` | 换封面后一年不刷新 |
| 后端同步 PIL 解码（不过线程池） | 阻塞 ComfyUI 事件循环，整个界面掉帧 |

---

## 10. 验收方法

用 headless Chrome 量三个数，够判断有没有退步：

1. **切目录**：`content.children.length` 到达 30 的耗时（应 < 5ms），以及总卡片数（应只建一批）
2. **首屏出图**：`Array.from(content.children).filter(c => getComputedStyle(c).opacity !== "0")` 到达 24 的耗时
   （冷缓存约 300–400ms，且**与 DOM 建好同批出现**，不出现「先黑后亮」）
3. **网络**：DevTools 里首屏图片请求数（应 ≈ 30 而不是 100+）；二次打开应为 0 个

最强的验证是**删掉整个浏览器 profile 跑一遍**（模拟新用户），而不是 F5；
F5 会保留 HTTP 缓存，测不出冷启动问题。

---

## 11. 复用清单（搬到别的节点 / 插件）

1. 拷 `wst_store.py`，改 `PLUGIN_DIR` / 默认目录名，确认 `thumb_key` 仍带 mtime
2. 加一个单图路由：`?key=` 定位源图 → `_build_thumbnail` → webp + `max-age=259200` + ETag
3. 所有 IO / PIL 调用套线程池；路由保持 `async def`
4. 前端列表：**先分页建卡（30 张一批）**，卡片 `opacity:0`
5. 卡片的 `img` 直接挂该路由 URL；`onload` 里卡片与图一起 `opacity:1`；400ms 兜底
6. 删掉转圈、淡入、原生 `loading="lazy"`、整目录预取
7. 列表数据加 30 秒会话缓存（刷新按钮强制重扫）
8. 需要 data URI 时才加 IndexedDB，并且写满淘汰、hydrate 分片
9. 宽度参数与其它消费方对齐（本项目统一 200），否则同一张图会存多份
