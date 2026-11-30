# 详细更新日志

`README.md` / `README.zh.md` 里只保留「给别人看的简短公告」（最近三条，更早的折叠）。
更细的改动、排查过程和实测数据记在这里，发布时 README 只抄摘要。

---

## 1.0.14

### 新装默认文本模式

- `loadViewMode(kind)`：`localStorage["lyw-lg-mode"]` 只有明确的 `thumb` / `text` 才作数；没有记录时按菜单类型给默认值 —— 模型列表 `text`（新装用户第一次打开就是纯文字，最快，也不会先看到一墙没封面的灰块），选图（LoadImage）`thumb`（本来就是挑图）。用户自己点过切换才会记住
- 实测：全新 browser profile（等价新装）打开 LoRA 列表 `mode=text`、按钮「文本模式」、带 src 的缩略图 0 张；JS 点模式按钮 `text → thumb` 且写入 localStorage，菜单仍在、`opacity=1`；再点回 `text`；重开菜单仍是 `text`

### 没有 MA 节点时，顶栏 LoRA 弹窗能直接建节点

- 顶栏打开弹窗时若画布上没有加载器，内部用 `LiteGraph.createNode(NODE_NAME)` 造一个不入图的临时实例（`__mplEphemeral = true`）来承载列表；原来是只读
- 新增 `mplPlaceEphemeralNode(node)`：`node.id = -1` → 位置换算到视口中央（`ds.convertOffsetToCanvas`）→ `graph.add(node)` → 选中、刷新 → 清掉 `__mplEphemeral`
- 底部按钮在临时实例下显示「添加 MA 加载器到画布」且可点：点下去先落节点，再把 `selectedFiles` 走原有流程（preferred weight / txt 触发词）加进这个新节点；一个都没选时只落节点并提示，弹窗留着继续挑
- 实测（画布清空 → 顶栏 → LoRA 模型 → 选 1 个 → 点按钮）：`graph._nodes.length` 0 → 1，节点 `type=MAPowerLoraLoader`、`ephemeral=false`、`loras=["bsk-a_v1_epoch14.safetensors"]`，弹窗关闭
- 落点坑：`ds.convertOffsetToCanvas` 按 canvas 内部像素（含 DPR）算，结果会偏到视野外；改成用 CSS 尺寸自己解一次 `screen = (pos + offset) * scale`，并把节点自身尺寸算进去居中。实测三种视图（默认 / scale 0.7 平移 -300,-150 / scale 1.6 平移 400,300）节点中心屏坐标都正好落在画布中心 742,445

### 顶栏 M 菜单点画布不关

- 根因：只监听了 `mousedown`，而 LiteGraph 的 canvas 在 `pointerdown` 里 `preventDefault`，兼容的 mousedown 不会再发出来
- 修法：capture 阶段同时监听 `pointerdown` 与 `mousedown`；`mplCloseTopbarMenu` 两个都解绑
- 实测：打开 M 菜单 → 点空白画布 → 菜单被移除

---

## 1.0.13

### 文本模式悬停缩略图

- 根因：浮层（`.lyw-lg-peek`）的监听只在 `syncGalleryBody` 里绑定，而这个函数只有「滚动加载更多 / 选中项在后一页」才会走到；菜单一打开、选中项本来在首屏时完全没绑定，文本模式于是没有任何悬停图
- 修法：`addModelGallery` 建好卡片区就当场 `bindGalleryPeek`；`bindGalleryPeek` 加 `pointermove` 自愈（120ms 节流），`showPeek` 用离屏 `Image` 探图
- 浮层兜底：`window.__lywPeekGuard` 监听 pointerdown / wheel / keydown / blur / visibilitychange，外加 MutationObserver，判据是「菜单根节点是否还在文档里」（不是「行元素是否 connected」，后者会误杀正常悬停）
- 没图的模型：`hasNoPreview(file)` 命中就直接不弹；第一次遇到 404 时离屏探图失败 → `markNoPreview` 记 5 分钟并收起浮层，之后同一行连请求都不发。「无预览」文案与对应 CSS 已删除

### 封面 → 画廊缩略图联动

- 后端 `image_gallery.py::_newest_preview` 原来只认同目录 `xxx.webp` / `xxx.preview.webp`，基础模型页抓的封面落在 Lora Manager 约定目录 `.<模型名>_preview/preview_1.jpeg`，接口 404 导致卡片灰块。改为把同目录约定名、`.<stem>_preview/`（任意图名）、`magicloradate/`（按 stem 前缀）一起比 mtime 取最新
- 前端缓存有多层（`previewState` 5 分钟、`thumbDataCache` 会话级、localStorage `lyw-lg-thumb-versions`、卡片 `dataset.lywNoimg`），新增 `window.__lywGalleryInvalidate(files)`：清缓存 + 重建已开菜单的图像节点 + `thumbEpoch` 自增；`reconcileThumbs` 允许首次有版本 / 仍挂无图占位时补图；无版本时 URL 带 `s<thumbSession>-<thumbEpoch>` 顶掉旧 404 缓存
- `mplNotifyPreviewUpdated(paths)` 挂在这些动作之后：基础模型单条爬取、批量下载信息、信息窗爬取、补封面完成、基础模型页刷新、LoRA 元数据队列、批量编辑抓取、单条 LoRA 信息窗、预览图上传
- 实测：更新前 `noimg=1` 接口 404 → 放封面 + invalidate 后 200 → 重开菜单仍有图 → 删封面 + invalidate 回到无图占位

### 基础模型手动上传封面

- 新接口 `POST /malora/base_models/upload_preview?path=<模型绝对路径>`：校验在基础模型目录内、扩展名合法、PNG/JPG/WEBP 且 ≤20MB；写入同目录 `<stem><ext>`，删掉其它扩展名同名旧封面（跳过 mp4），同步给 Lora Manager，清列表缓存
- 坑：Lora Manager 会把图转成 `<stem>.webp` 并删掉刚写的 png，接口必须返回「实际存在的那张」，否则前端拿到 404
- 前端：信息窗左栏无图时是虚线框「点击或拖入图片 / 上传封面」，有图时「替换封面」；卡片右键菜单也有「上传封面 / 替换封面」

### 菜单延迟

- 根因：插件对所有 `.litecontextmenu` 一律 `opacity:0` 藏起来，等 `.lyw-lg-body`（卡片区）出现再揭开；普通菜单（采样器、CLIP 类型、dtype）永远等不到，于是轮询 12×30ms ≈ 360ms 才显示
- 修法：新增 `galleryVerdict(root)` 按条目值判断（模型扩展名 ≥60% 或图片扩展名 ≥60%）；不是图库的菜单不藏不轮询；等待上限降到 5×25ms；`enhanceWithoutFlash` 判为非图库时把透明度还原（否则菜单会一直是透明的）
- 实测（点击 → `getComputedStyle` opacity 非 0）：sampler_name 41ms、CLIP type 28ms、ckpt 43ms、clip_name 46ms、vae_name 60ms、LoRA（836 项）137ms 建完 / 167ms 可见

### 模式与外观

- `allowThumbMode(widget, node)`：控件名 `lora_name` / `ckpt_name` / `unet_name`（或 `value.lora` 结构、节点类型含 Lora/Checkpoint/UNet/Diffusion）才允许缩略图模式，其余目录锁文本模式并隐藏模式按钮；`setViewMode` 加同样的拦截
- 顺手补漏：文本模式下 `reconcileThumbs` 以前仍会把图挂上去下载，现在只记版本号
- 选中边框：缩略图卡片 4px，文本模式行 2px（文本行高只有 30px，4px 像被框死）

### 实测环境备注

- 本机 ComfyUI 需重启才加载后端改动；前端 JS 只需浏览器硬刷
- 真界面验证走无头 Chrome + CDP（`%TEMP%\lgprobe\*.py`）：建节点 → 算 widget 坐标 → 派发鼠标事件 → 读菜单 DOM
