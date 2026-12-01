# 详细更新日志

`README.md` / `README.zh.md` 里只保留「给别人看的简短公告」（最近三条，更早的折叠）。
更细的改动、排查过程和实测数据记在这里，发布时 README 只抄摘要。

---

## 1.0.16：M 菜单加 LORA 串导入、解析纠偏、缺失 LoRA 下载入口

### 入口与弹窗

- 顶栏 M 菜单顺序改为「基础模型 / LoRA 模型 / LORA串导入 / 设置」；没有 MA 节点时先用临时实例撑开弹窗，点「加入节点」才落地
- 「LORA串导入」弹窗记住位置（`MA_LORA_STRING_WIN`），拖拽结束和关闭都保存，重开按视口夹取恢复
- 画布上有多个 MA 加载器时，弹窗多出「添加到」下拉（显示编号、已有组数、画布位置），默认选中当前节点，加入时只写选中那个节点

### 出图解析

- Civitai-Saver 存的图：后端 `_image_metadata_texts` 读 JPEG/WebP 第 0 层 IFD 里以 `prompt:` / `workflow:` 开头的字符串，前端新增 `mplLorasFromHashesText`，认 `Hashes: {"LORA:名称":"hash"}` 与 A1111 的 `Lora hashes:`，权重未知按 1.00
- 可达性收缩到只豁免 `/weilin/i`：`Lora Loader (LoraManager)` 这类未接进采样链的节点不再计入（实测 27 条 → 正确 14 条），API 与 workflow 两分支同口径
- `mplLorasFromJsonText` 恢复「API ∪ workflow」，避免 API 分支过滤掉 WeiLin 堆导致整条丢失

### 缺失 LoRA 下载入口

- 只查 RED/C站，最多 3 条候选；按 `modelVersions` 全版本挑主文件，用 bigram Dice 算相似度，按相似度排序
- 100% 同名用绿色描边徽标 + 提亮文件名；「使用所选匹配」绿色、「保持原名（不匹配）」琥珀；删掉「抓取保持原名的 LoRA 链接」按钮
- 每行只留一个入口（有 RED 站就开 RED，否则 C站），旁边复制同一链接；底部「各站搜索」按原始文件名（含扩展名）拼 URL，含 RED/C站、魔塔、抱脸、civarchive
- 多个查询词并发、多个缺失 LoRA 同时搜 3 个：单个未定位项冷启动约 0.1–0.3 秒
- 撤掉试过的「C站/RED 无 100% 时自动补其他站候选」：档案站命中率低、还拖慢搜索，相关前端入口与开关已删；后端 `/malora/lora/file_search`、`/malora/lora/web_search` 保留但前端不调用

### 后端

- `POST /malora/system/open_url`：只放行 http/https + 域名白名单（civitai / red / modelscope / huggingface / civarchive / civitaiarchive），非法返回 400，线程里 `webbrowser.open` 用系统默认浏览器打开
- `POST /malora/lora/file_search`：CivArchive 按文件名找同名文件（`/api/search?q=&kind=file` 优先，页面兜底），再读 `/sha256/<hash>` 页取抱脸/魔塔/C站镜像；1 小时缓存
- `POST /malora/lora/web_search`：抱脸按最辨识 token 搜仓库再查 `?blobs=true`，只返回文件名完全一致的条目；10 分钟缓存

---

## 1.0.15：LORA 串导入支持拖入图片 / 工作流

### 新增拖入区

- 弹窗提示语下面加一条虚线拖入区：拖入图片（PNG / WebP / JPG）或工作流 `.json`，点击也能选文件（支持多选合并）
- 解析后直接填进 textarea，格式统一成 `<lora:名称:模型权重:CLIP权重>`（两位小数，缺 CLIP 时跟随模型权重），再做原有的「本机定位」流程；预设名称仍是「LORA串」时自动用文件名

### 元数据读取（后端 `/malora/lora/string/media_meta`）

- 只读不写：PIL 打开后取 PNG 的 `prompt` / `workflow` / `parameters` 文本块（tEXt / iTXt 都覆盖）
- WebP / JPEG 的 EXIF：`Image.Exif().load()` 只读第 0 层 IFD，UserComment（0x9286）在 Exif 子 IFD `0x8769` 里，必须 `get_ifd(0x8769)` 合并才拿得到；实测 piexif 写的 A1111 参数串能读成 `parameters`
- 没有任何生成参数时返回说明，前端弹「这张图里没有生成参数」，不静默

### LoRA 提取（前端，参照 ComfyMediaViewer 口径）

- API prompt（`prompt` 块）：`loras` 数组 / 槽位表 JSON 字符串、rgthree `lora_1` 对象、`lora_name(_N)` + `strength_model/strength_clip`、点号槽位 `loras.0.lora_name`、以及 lora 相关键与文本节点里的 `<lora:…>` 标签
- workflow（`workflow` 块）：`nodes[].type` 含 lora 的节点扫 `widgets_values`，能认 `[名字, wm, wc]`、`{on, lora, strength}` 槽位、MA 自己的 `loraData` JSON（folders/loras）、`[开关, 名字, wm, wc, …]` 堆叠；关掉的槽位（`on/enabled=false`）不导入
- 去重按名字（不区分大小写），同一名字缺权重时互相补齐
- WeiLinPromptUI 的 Lora 堆（`WeiLinPromptUIOnlyLoraStack`）：认 `lora_str`（真生效那份），`hidden:true` 的槽位跳过；`lora_str` 为空才退回 `temp_lora_str`；权重取 `weight` / `text_encoder_weight`（=模型 / 文本编码器）。workflow 里 `widgets_values[0]` 是 `lora_str`、`[1]` 是 `temp_lora_str`，只读前者，避免同一批 LoRA 被读两遍
- 过滤不生效的节点：workflow 里 `mode=2`（静音）、`mode=4`（忽略/旁路）的节点整段跳过；有 `links` 时再从采样器沿连线向上算一遍可达集合，没接进采样链的 LoRA 节点不导入（`LoraManager` / WeiLin 这类独立节点豁免）；旁路节点本身不算，但它上游的 LoRA 仍会保留
- 拖入解析先把名字按本机文件归一再去重（`krea2\` 与 `Krea2专用\` 指向同一个文件时合并成一条），textarea 条数与「解析到 N 个」保持一致

### 实测

- 真实出图 `ComfyUI_00005_.png`（6 个 LoRA）：拖入后 textarea 得到 6 条正确标签，统计「解析到 6 个 LoRA，本机定位 6 个」，名字含中文与括号目录（`krea2/滑块lora/…`）也正常
- 含 WeiLin 堆的 `2026-11-25-233209_…png`：MA 堆 7 条 + WeiLin 堆 7 条都读到（`hidden` 项已排除），权重/文本编码器权重分别正确；workflow JSON 拖入结果一致（14 条），两个 `mode=4` 的 LoRA（影视柔光 / 风格滤镜）确认没被带进来
- 本机文件归一去重后 textarea 10 条 = 统计「解析到 10 个，本机定位 7 个」，两边一致
- 单元测试覆盖：`hidden:true`、`enabled:false`、rgthree `on:false`、`mode=2/4`、无 links 旧工作流、旁路节点上游保留

### 文案与布局

- 底栏顺序改为「添加 / LORA串导入 / 空预设 / 信息下载 / 一键补全 / 颜色 / 设置」，`空群组` 改名 `空预设`，`LORA串` 改名 `LORA串导入`
- 侧栏标题 `收藏夹` 改名 `LORA收藏夹`；英文词典同步为 `Empty Preset` / `LoRA Favorites` / `LoRA String Import`
- 新名字变长后在窄节点会把按钮文字截断：给 `.mpl-footer` 加容器查询，footer 宽度 ≤780px 时隐藏图标、字号 11.5px、左右内边距 4px。实测 760/860/1000 宽：760/860 无图标且 7 个按钮都不截断，1000 保留图标也不截断
- 拖入区再加高到 88px（内边距 18px、圆角 10px），边框改成 2px 蓝色虚线（rgba(108,140,255,.55)）、底色 #1b1d27，标题字号 14px/700、图标 28px；拖拽悬停时边框变亮 `#8ea2ff`、底色 `#26304d` 并加内阴影，落点更好辨认，不容易把文件丢到别处

### 本机文件模糊匹配（阈值调低 + 相似建议）

- 旧版只按 bigram 算相似度，`zy_cinematic`(0.769)、`MGWR: M87 - v1.0`(0.444) 都进不了原来 0.80 的候选线。现改成 bigram 与「关键片段命中率」取大：`mplLoraTokens` 把名字切成 `[a-z0-9]+` 片段（纯数字、`st3000`/`c16000` 这类训练步数、`v1/v10/c1/krea/style/preview/…` 等通用词都剔掉），`mplLoraTokenScore` 返回 `{命中率, 命中数, 最长命中片段}`
- 候选线 0.50（进入「相似选择」弹窗），直接认定两条路：bigram ≥0.83，或命中 ≥2 个关键片段且命中率 ≥0.5；只命中 1 个但片段带数字、且目标片段数 ≤2（`m87` 这种）也算够独特，直接认定。排序按 分数 → 命中数 → 最长命中片段 → bigram
- 占位名/备注名（`--preview`、`Krea2专用\--preview.safetensors`）不再当正文：条目额外带上 `display_name` / `displayName` / `name` 作别名，归一时先试主名、再试别名，任一能定位或能给出建议就采用该名字
- 实测（本机 836 个 LoRA）：`Krea2专用\电影镜头zy_cinematic.safetensors` 与 `zy_cinematic` 都自动命中 `krea2\zy_Cinematic_Shot_K2.safetensors`（score 1，候选只它一条）；`MGWR: M87 - v1.0` 自动命中 `krea2\m87_lora_v1.safetensors`；`krea2_houtei99_sytle_c1-st3000` 仍只给建议（本地是 houtei9_style_8000，不是同一个文件），不会被误认
- 真图复测 `2026-11-25-233209_…png`：textarea 8 条，统计「解析到 8 个，本机定位 7 个，近似匹配 1 个」，WeiLin 堆里的占位 `--preview` 已按 `MGWR: M87 - v1.0` 归到 m87，不再出现重复条目（原 10 条）

### 右键菜单

- LoRA 列表的多选右键菜单去掉「同步封面到 LoRA Manager」（该入口在列表上没实际收益）；「在 Civitai 打开」保留

- 近似度改成「开头权重远大于尾部」：`mplLoraHeadText` 取文件名去掉目录/通用词后的前 2 个关键片段，字符相似度 = 0.72 × 开头相似度 + 0.28 × 整名相似度。名字开头对不上、只是 `c1-st3000` / `sytle` 这类尾部备注撞上的，分数会被显著压低
- 自动认定加了一条限制：纯靠字符相似度（≥0.83）必须至少有 1 个关键片段真的对上，否则只给建议。`krea2_houtei99_sytle_c1-st3000` 现在只推荐 `krea2\houtei9_style_8000`（84%），不再把只有尾巴相似的 `krea2_koukouya_sytle_c1-st3000`（68%）列进来；zy / MGWR 的自动命中不受影响

### 近似匹配弹窗

- 新增「保持原名（不匹配）」按钮：一键把全部待确认项按原始名称加入，不再逐条在下拉里选「保持原名称」
- 候选下拉更宽容：相对窗口从「最高分 -0.15」放宽到「最高分 -0.20」，最多列 6 条。`krea2_houtei99_sytle_c1-st3000` 现在同时给出 `krea2_koukouya_sytle_c1-st3000`（68%）与 `houtei9_style_8000`（63%）两条备选

### 弹窗拖拽

- 「LORA 串导入」弹窗只由「取消」「加入节点」「Esc」关闭；点画布空白 / 弹窗外不关（编辑途中手滑点空不会丢内容）。去掉了原来的 `overlay.onclick` 外点关闭
- 实测：点画布空白保持打开、点 textarea 保持打开、Esc 关闭

- 修「拖一下标题后窗口一直跟着鼠标」：根因是 `makeDialogDraggable` 把 mousemove / mouseup 绑在 document 冒泡阶段，而弹窗自身对 `mousedown/mouseup` 做了 `stopPropagation`（防止事件漏到画布），松手落在弹窗内部时 document 收不到 mouseup，`isDragging` 一直为 true
- 改绑 `window` 的捕获阶段监听（先于目标的 stopPropagation 执行），并加 `dialog.isConnected` 兜底：弹窗已移除时自动结束拖拽。实测抓住标题拖 80/60 像素 → 在弹窗内松手 → 再移动鼠标，位置不再变化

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
