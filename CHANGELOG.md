# 详细更新日志

`README.md` / `README.en.md` 里只保留「给别人看的简短公告」（最近三条，更早的折叠）。
更细的改动、排查过程和实测数据记在这里，发布时 README 只抄摘要。

---

## 1.0.21（测试中，未发布）：种子精度、家族隔离、写入回执与显示刷新

> 来自协作者 YOU 1.12（基座为 1.0.20）。改动集中在 `web/ma_power_lora.js`，后端未变，Ctrl+F5 即可。

### 家族隔离改为「按节点追模型链」

- 旧缺陷：家族判定用「画布全部底模加载器的并集」——混合流画布（MOSS + Krea2）或画布上残留 moss 加载器时，MOSS 段永远过检，会被配对写进 Krea2 采样节点
- 现在：新增 `_mplCanvasNodeFams`，每个画布采样节点沿自己的 `model` / `unet` 输入向上游追到实际喝的底模，段家族只与「配对目标节点自己的家族」比对；认不出家族则不拦（沿用原口径）
- 四步配对（节点号 / 拓扑序 / 相似度 / 跨类型）全部逐节点检查；只认 `ckpt_name` / `unet_name` / `model_name`，不认 `lora_name`（防 Krea2 画布挂 moss 名 LoRA 被误拦）
- 实测三场景：混合流两端各归各位、纯 Krea2 画布拖 MOSS 图正确隔离、画布有残留 moss 加载器仍正确隔离

### 种子精度端到端

- 根因：`JSON.parse` 会把 ≥2^53 的大种子丢精度（实测 20 位种子 `11003778971828250000` 显示成另一串数字），面板与画布对不上，制造「假差异」
- 修复：`mplMetaParseJson` 在解析前把 **≥16 位整数引成字符串**，显示、同步比较、写入全程用精确原文；小数（CFG、重绘幅度）与坏 JSON 容错不受影响
- 写入同样精确：目标控件是字符串 / BigInt 就写原文，不再经 `Number` 转换丢末位

### 写入后验证与如实回执

- 种子控件是自定义控件（getter/setter）时，赋值可能被内部状态悄悄忽略，旧代码照报成功
- 直写与追源两条路都加写后验证，失败计入新回执分类：「N 项写入未生效（该控件由内部状态接管，赋值被忽略）」

### 连线种子多跳追源

- 旧缺陷：种子被连线接管时只追 1 跳，且节点类型必须匹配 Primitive / Seed / RandomNoise 白名单，rgthree、Easy-Use 等节点常追不到
- 现在：沿种子连线向上游最多追 3 跳、不限节点类型，找「名字带 seed 或值是纯数字形态」的控件写入；值类型跟随目标（number / string 精确原文 / BigInt）
- 上游写入成功后，本节点被接管的显示控件也顺手刷新

### 界面显示与真实值对齐

- 根因：ComfyUI 种子控件是 DOM 控件，程序化只改 `.value` 不会刷新输入框——写入其实成功，界面却挂着旧数字
- 修复：新增 `_mplSetWidgetDisplay`，直写、追源、本节点显示刷新三处赋值后同步刷 DOM 输入框；「值相同（未改动）」分支也刷，历史残留显示一次同步即纠正

---

## 1.0.20：顶栏新建节点侧栏空白、候选按钮文案

### 顶栏新建加载器后侧栏空白（修复）

- 现象：画布上没有 MA 加载器时，从顶栏「LoRA 模型」或「LORA 串导入」新建一个，左侧「预设分类 / LORA收藏夹」是空的
- 根因：没有加载器时用的是**未入图的临时实例**（`__mplEphemeral`）承载弹窗。侧栏数据异步加载完后靠 `mplRefreshAllSidebars()` 统一重画，但它只遍历 `app.graph._nodes`，临时实例不在图里被跳过；用户点「添加」把它真正放进画布时数据早已 loaded，不会再触发重载，于是没人重画 → 空白
- 现在：新增 `MPL_EPHEMERAL_NODES` 登记未入图实例（新建时登记、入图时注销，并顺手清掉遗留的旧实例）；`mplRefreshAllSidebars()` 同时刷新登记表里的实例；`mplPlaceEphemeralNode()` 入图后立刻 `renderEmbeddedList()` + `_renderSidebar()` 重建列表与侧栏，不再等下一次刷新

### 文案

- 「查找缺失 LoRA 链接」预搜索就绪后的状态文字从「🔗 候选已就绪」改为「🔗 LoRA缺失查找已就绪（n/m）」，抓取中 / 未开始两态不变

## 1.0.19：提示词/采样参数抓取、悬浮面板、缺失角标

### 提示词 / 采样参数抓取（并入协作者 1.11 改动）

- LORA 串导入面板的统计行新增 **📝 提示词抓取**、**⚙ 采样参数抓取** 两个按钮；点击查看改为悬浮 `title`，按钮文字只留名称
- 抓取不再点一次算一次：解析成功后下一帧自动预取，缓存键跟着文件走（换图丢弃旧结果，防串图）；按钮三态：抓取中 / 已就绪·绿 / 无数据·灰
- 采样参数支持 MOSS 画框还原、分段采样按拓扑配对（按「谁是一采谁是二采」，不看参数值，避免上次同步写回的值把配对锁死）、同族跨类型映射（seed↔noise_seed、denoise↔start/end 换算）、四分类回执、连线优先

### 提示词抓取读不到工作流正文（修复）

- 根因：旧提取只认「采样器 `positive`/`negative` 输入 → 直接连到 CLIPTextEncode」这一种接法。实测工作流条件经 SetNode/GetNode 与 guider 中转，采样器上没有直连的正负输入，于是采样参数（读节点自身 widgets）拿到 2 段、提示词全空
- 新增 `mplPromptsFromWorkflowGraph`：沿 `CLIPTextEncode.text` 的输入连线追上游取文本，而不是读它自己的占位 widget（该图里是 `3d,yelan,`）；支持 WeiLin 提示词节点取正文（跳过 LoRA 串、模型文件名、画框/token JSON 载荷）、GetNode 按名字找同名 SetNode 再追
- 兜底：采样器接不到正负时扫全图文本载体，最长一段作正向、其余作负向（同内容去重，`mode=4` 静音节点跳过）
- 负向如实：图里有启用状态的 ConditioningZeroOut 且输出确实接出，就标「被置零，实际生效为空」，不装作漏抓
- 实测样本：正向 476 字（与 `#103.widgets_values[0]` 一致），负向空 + 置零标注

### 缺失提示

- 缺失 LoRA 的「⚠缺失」角标从名称后移到名称前
- 踩坑记录：名称文字本身由 `.mpl-lora-name::before { content: attr(data-display-name) }` 渲染，用同一个 `::before` 加角标会把名称顶掉（行里只剩「⚠缺失」）。改为独立 `<span class="mpl-miss-tag">`，插入顺序 `缩略图 → ⚠缺失 → 名称`

### 悬浮面板

- M 菜单可开成常驻悬浮面板 `#mpl-float-panel`，设置里「显示悬浮面板」控制；宽度按文字自适应，折叠只收起内容、高度不变（头部 33px、条目 34px）
- 面板任意位置可拖动（位移 >4px 才算拖动，吞掉拖动后的 click 防误触）；折叠状态与位置持久化
- 面板按钮是开/关 toggle，其它入口（顶栏 M 菜单、节点按钮）保持原有行为

### 命名与按钮

- 「缺失模型补全」统一改为「模型缺失补全」（前端 8 处、README 6 处、CHANGELOG 3 处）
- 删除模型缺失补全面板底部的「诊断」按钮及其处理逻辑（怕用户误按）；LORA 串导入里的「链路诊断」是另一功能，保留
- 设置页「启用画廊」的「修改后需要重启 ComfyUI 才会生效」移到该项下方，只对画廊有效

### 爬取提速（后端，需重启 ComfyUI）

- Civitai 信息：磁盘缓存 + keep-alive 连接池 + 代理下预览图 + 模型介绍并行 + 预热；只有 `update_existing` 才转交 Lora Manager，`skipped` 快速跳过

## 1.0.18：候选相似度口径、本机名单实扫、模型窗口视图

### 模型窗口

- 模型窗口改为**缩略图 / 图标 / 文本**三个独立视图按钮，选中项统一 2px 绿边
- 缩略图与弹窗共用缓存并空闲预解码，打开即带图

### 候选相似度口径

- 根因：精确同名的判定走 `_lora_name_key`，它把非字母数字一律抹成空格，中文名 `【KREA2混合风格】朦胧幻彩…` 整段退化成 `krea2`，同系列每件作品都撞成同一个键 → 全被当成「精确同名」写死 100%
- 现在先用保留中文的 `_ca_name_key_cjk` 判完全同名（只有它才 1.0），键不同但词干相同的按整个文件名的字符相似度打分（上限 0.95），低于 0.55 直接不列
- 排序改为「真同名优先，其余按真实相似度降序」，再按来源/下载量；下载量不会再盖掉更像的那条
- 档案站缓存键同步改用保留中文的键，避免同系列不同作品互相顶掉缓存（旧的 `.ca_cand_cache.json` 已备份为 `.bak_simfix2` 并重置）
- 每个缺失项只展示**最像的 1 条**网络候选（档案站 / RED 搜索两条路径都收口）：同系列/相近名字的其它候选不再并列，避免被当成同一模型的不同版本；文案同步改为「只留最像的 1 条」

### 本机名单实扫

- 打开 LORA 串导入面板、点「查找缺失 LoRA 链接」都会重新拉一次 `/malora/lora/list?rescan=1`（后端清掉 `folder_paths.filename_list_cache` / `cache_helper` 里的 loras 缓存再读目录），刚下载进 loras 目录的模型不会再被当成缺失；重算时保留勾选状态
- 网络候选照旧走缓存，本地每次都实扫

## 1.0.17：模型缺失补全面板、底模家族过滤、候选搜索与修复持久化

### 模型缺失补全（顶栏 M 菜单）

- 新入口「模型缺失补全」：扫画布，按类型列出本地缺失的模型（LoRA / Checkpoint / UNet / CLIP / VAE / ControlNet / 放大模型 / CLIP Vision / Style / 其他），每个只给 1 条 RED/C站候选 + 各站手动搜索
- 扫描口径与 Sidebar-Manager 一致：静音 / 旁路、没有任何连线的、MA 里被忽略或未勾选的 LoRA 都不算；可勾「含静音/旁路」
- WeiLin 堆只认生效清单（`lora_str`），`temp_lora_str` 里的停用副本不参与；被「暴露到外层」的控件（`hidden=true`）仍算，因为照样运行
- 子图来源三处都收：`root.subgraphs`、`root._subgraphs`、节点自身 `node.subgraph`；子图定义只在确实挂在画布、且外层未旁路时才补扫，避免误报
- 控件值兜底：`widgets_values` 序列化数据再扫一遍（控件还没实例化的老节点）；控件名看不出类型时按节点类型 / 控件名猜（`upscale|esrgan` → 放大模型）
- 点条目定位节点：子图里的先打开子图再选节点；也暴露 `window.__mplOpenPanel` 方便控制台排查

### 一键修复引用

- 判定口径对齐 `folder_paths.get_full_path`：控件值按「相对模型根目录的路径」拼，不会拿裸文件名去子目录搜，所以 `krea2/` 下的模型只写文件名时必须报缺
- 本地候选复用「LORA 串导入」的解析器（bigram + 关键片段，0.83 直接认定、0.50 给建议），并且只在缺失项所在目录里找，避免串目录
- 自动修复只处理「文件名 100% 一样」的项（目录写错、名字多带子目录）；相似度不到 100% 一律要手动确认，免得把相近名字配错
- 写值同时改 widget 和 `widgets_values`；JSON 串按结构解析后替换，避免 Windows 反斜杠转义对不上；已修过的值不再重复加目录前缀
- 修完三件套：清节点错误标记 → 调 `app.refreshMissingModels()` 重算 → 走工作流 store 保存到磁盘，刷新后仍在
- 修复记录存 localStorage `MA_MISSING_FIXMAP`（最多 200 条），进页面时只对「旧名字现在仍然缺」的条目自动再修一遍

### 底模家族过滤

- 新增家族规则表：krea2 / anima / flux / sdxl（含 illustrious、光辉、NoobAI、Pony、xl）/ sd15 / moss / qwen / hidream / chroma / wan
- 目标家族来自缺失文件名 + 调用方上下文（画布底模、导入来源的工作流）；两边都认得出且完全不交集才丢弃候选，任一方认不出则不拦
- 适用三处：缺失面板候选、LORA 串导入的本地匹配、导入弹窗的网络候选

### 搜索候选

- RED 的 `?query=` 是标题子串匹配，整串文件名常常 0 命中：改拆中文序号（其五 → `其五` / `nai5其五`）、大小写与数字边界、连写词、辨识 token、别名表（`hocf` → `Impasto 2.5D`）、长数字串、词根截断（`Lzzyv` → `Lzzy`/`Lzz`），最多 12 个查询
- 单条请求 8 秒超时，避免一条卡住拖死整个面板；标题与文件名完全无关时按作者反查同作者作品，命中后仍以文件名相似度为主
- C站按 `modelVersions` 全版本挑主文件，用 `files[].name` 算相似度，bigram Dice 排序
- 候选行统一（缺失面板 / LORA 串导入 / 选择匹配共用）：相似度徽标（100% 金色）、来源标签、文件名 + 版本；按钮为「直下」（能锁定版本时，用浏览器 RED 登录态）/「RED站或C站」/「复制」

### 缩略图缓存

- 新增 IndexedDB 缓存 `ma_power_lora_thumbs` / `thumbs`，上限 400 条（约几十 MB），内存 Map 做一级缓存
- 列表滚动不再反复请求图片；缩略图批次加载、请求去重，失效或确认无图时清理对应 key
- 单批上限收到 16 张（与画廊 `BATCH_MAX` 对齐）：原来一次把整目录 148 张（≈1.5 MB base64）塞进一个请求，主线程 JSON 解析 + 图片解码会卡住首屏，滚动进来的图反而排队
- 首屏后的预取只补「视口往下约两屏、最多 40 张」，不再把整个目录一次推给后端
- IndexedDB 写满时按 `t` 索引淘汰最旧的条目再写：原来 `count >= 400` 直接 return，缓存一旦满就永久冻结，之后新模型每次冷启动都要重打后端
- 回填改成每 40 条让一次主线程；首次出图前最多等回填 300ms，避免弹窗刚开、DB 还没读完就整屏按 miss 请求
- LoRA / 基础模型卡片统一改成 URL 模式：LoRA 走 `/malora/lora/image?name=…&w=200`，基础模型新增单张路由 `/malora/base_models/image?path=…&w=`（白名单校验、含模型路径自动找封面）；两者都带 3 天 `Cache-Control` + ETag，交给浏览器缓存，热启动零请求，也不再吞几 MB base64 进内存
- 卡片列表改成分页渲染（照 Lora Manager 的虚拟滚动思路）：首屏只建 30 张，剩下的滚到离底部 320px 才追加一批。原来切目录时 `innerHTML=""` 重建整目录 146 张卡 + 146 个 `<img>`，那一下就是「切目录慢」的全部成本
- 卡片封面直接挂 URL、不再等 IntersectionObserver 回调（要晚一帧以上）；卡片先透明占位，封面解码好后和封面一起出现，中间没有「黑块 → 图」的闪一下；400ms 兜底显示，避免后端现生成时卡片一直隐身
- 弹窗列表加 30 秒会话缓存：二次打开不必再等 `/malora/lora/list`（70–90ms），点「刷新」仍会重新扫目录

### 其他

- 加入节点前先检查未定位 LoRA：有就弹「查找缺失 LoRA 链接 / 确认加入」，直接加入会提示运行时缺模型
- LORA 串导入记住来源底座家族，手动改文本后清空，避免沿用上一次导入的家族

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
