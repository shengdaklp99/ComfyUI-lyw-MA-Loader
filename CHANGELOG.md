## 长期开发与评审规范（非版本记录，后续更新默认遵守）

整理自 `Comfy-Org/ComfyUI-Manager` PR #3542 评审意见（2026-11-19、2026-12-21，ltdrdata）：

### 1. 文件与路径安全
- 涉及文件名、路径片段的接口（预设保存/删除/重命名等），**先做字符串层校验，再碰文件系统**。
- 只接受纯文件名：拒绝 `/`、`\`、`..`、盘符前缀（`C:`）、NUL、绝对路径；再检查 realpath 后仍位于目标目录内。
- 不得只靠黑名单子串判断路径；校验必须在 `exists`/`isfile`/写删之前完成。
- 读写 `preview_url`、`model_path` 等来自节点/sidecar 的路径时，先拒绝 UNC（`\\host`、`//host`）、盘符相对路径和含 NUL 的值，避免 Windows 上触发 SMB 凭据连接。
- `preview_url` 只接受指向 LoRA 自己目录（或允许的 LoRA 目录）内的相对图片路径；写入 sidecar 时保存相对路径，不保存绝对路径。
- `model_path` 保留必要的本地绝对路径兼容性，但拒绝网络共享与盘符相对路径。
- **预览图下载只允许 `https://` 的 Civitai 官方域名（`civitai.com` / `civitai.red` 及其子域）**；不得信任 `.metadata.json` / sidecar 中的任意 `image.url`，禁止 `file:`、内网地址、`http:` 和第三方站点，避免 SSRF / 本地文件读取。
- **`/malora/lora/save_lora_file` 只允许操作真实 LoRA 权重文件**（扩展名必须在 `_LORA_FILE_SUFFIXES` 内）；不得让接口借 `.json` / `.txt` 文件名改写 `.metadata.json` 等旁路文件。
- **LoRA 路径解析（含 SDNQ 加载）只使用 `folder_paths.get_full_path(...)` 的结果**；禁止自行用 `os.path.join` 拼接 LoRA 目录作为兜底，避免工作流里的名字加载任意权重文件。

### 2. 节点定义与端口命名
- 节点显示名、输入输出名、tooltip、`DESCRIPTION`、`RETURN_NAMES`、`OUTPUT_TOOLTIPS`、路由返回消息统一用英文。
- 中文显示走 `locales/<lang>/nodeDefs.json`，不要写死在 Python 定义里；zh locale 只改显示名，不改接口键名。
- 端口改名必须同时做旧工作流兼容迁移，保持 slot 位置和连线：
  - `lora串接受` → `lora_chain_in`
  - `触发词输出` → `trigger_words`
  - `lora串输出` → `lora_chain`
  - `lyw Style Filter` 旧输入 `触发词` → `trigger_words`

### 3. 界面语言
- 面板文案跟随 ComfyUI 的 `Comfy.Locale` 设置，不再依据 `navigator.language`；可用 `localStorage.MPL_LANG` 调试覆盖。
- 默认英文；中文通过词典保留。翻译时不要误伤内部数据键、对象 key、节点 kind 值、预设名、后端参数值和请求载荷。
- **英文界面必须全英文**（英文用户看不懂中文）：按钮、标签、菜单项、tooltip、title、报错/提示、动态模板字符串的插值内容（如数量、状态、推荐权重来源）都要翻译；中文界面保持原有中文。
- 新增或修改界面文案时，必须同步补齐 `MPL_I18N_EN` / `MPL_I18N_TPL` 对应条目，并检查所有 `mplTF` 插值表达式内部不会拼出中文；禁止只包一层 `mplT` 却在模板表达式里留下中文。
- 比较/判断逻辑中的文案包装需确保中英文两条路径一致（例如分类 tab 的「全部」计数键）。
- 模板字符串翻译要保证占位符数量和顺序一致。

### 4. 修改后自查
- Python：`py_compile` 所有改动文件。
- JS：`node --check web/ma_power_lora.js`。
- JSON：校验 `locales/en|zh/nodeDefs.json` 可解析。
- 重启 ComfyUI 确认插件加载成功，`/object_info` 中节点名与输入输出名正确。
- 提交含 `..\`、盘符、UNC 的测试输入，确认被拒绝且未产生越界文件。
- 扫描 `json_response` 无残留中文；前端词典无空译文、无占位符数量不匹配。
- 用 AST/脚本扫描前端未翻译的中文，并确认 `mplT` / `mplTF` 的中文键全部命中英文词典；额外检查模板插值表达式内无中文残留。
- 对预览下载/文件保存/路径解析改动，至少验证非法 URL（`file:`、`http:`、第三方域名）、非权重文件扩展名、路径穿越输入被拒绝。

### 5. 发布纪律
- 未收到明确“发布”指令前，只改本地，不自行升版本、commit、push 或 publish。
- 发布必须带 `--changelog`，并在发布后立即更新 README/README.en/CHANGELOG 的未发布标记后 push。

---

## 1.0.40（已发布）：M1K2 画廊隔离同步、槽位解析修订与画廊过滤摘要化

> 提交 `3b76e38`，已发布到 Comfy Registry。

### 变更
- **同步 M1K2 分享版画廊隔离**：
  - 后端画廊接口改为独立路由 `/malora_gallery/*`、`/malora_civitai/*`；前端画廊样式类名和运行命名空间改为 `lywma-*`、`maSpace` / `maStore` / `maFetch`
  - Danbooru / Gelbooru 账号信息单独保存到 `USER_DIR/gallery_auth.json`，认证接口不再返回明文 Key，也不再把登录参数拼进 URL；读取时无新文件则回退旧设置文件
  - `utils.py` 读取 C 站 API Key 时优先使用用户目录设置，再回退画廊配置
  - 保留本地「收藏夹 / 工作流 / 历史 / 作者」模式返回恢复选中卡片、页码、滚动位置的功能，并适配新的 `lywma-*` 类名
- **槽位与工作流解析修订（`web/ma_power_lora.js`）**：
  - 新增 `mplSavedMAStack`：已保存的 MA 节点在 `widgets_values` 只有占位 `[]` 时，优先读取显式非空执行栈或 `properties.lora_data_state`
  - 兼容旧式子图节点定义和对象式连线（`origin_id` / `target_id`）；子图只遍历实际启用且接入工作流的节点
  - 外部资源清单 LoRA 按文件名去重，并同步避免重复并入已有分组；仅单分支工作流才把外部资源并入该分组
- **画廊过滤摘要化（`web/gallery/civitai_gallery/civitai_gallery.js`）**：
  - 原先直接写在代码里的被过滤提示词样本改为「长度 + 候选索引 + SHA-256」规则；正负提示词继续按原来的小写子串规则在本地同步匹配，不请求外部服务
- **中文词表去重（`gallery/danbooru_gallery/zh_cn/danbooru.csv`）**：
  - 去掉与主词表 `all_tags_cn.json` 重复的 10,573 行，只保留 100 行补充映射；合并 `all_tags_cn.json` 后中英映射与原来逐项一致

### 验证
- 全部 `web/**/*.js` 通过 `node --check`；改动过的 Python 文件通过 `python -m py_compile`
- 过滤摘要匹配用原规则样本对照测试 31 组，拦截结果全部一致
- 精简前后词表合并结果比对一致（英译中 10,807 项、中译英 9,512 项）
- 在运行中的 ComfyUI 页面验证：`/malora_gallery/user_auth`、`/malora_gallery/check_network` 返回 200，刷新后画廊节点 DOM 与控件正常生成

---

## 1.0.39（已发布）：画布外浮窗、画廊原图下载修复与 Apple HIG 界面优化

> 提交 `2c1d88c`，已发布到 Comfy Registry。

### 新增
- **画布外浮窗（MA 加载器 + 画廊）**：
  - 两个节点都新增可选画布外浮窗，默认仍保持画布内显示；标题栏按钮切换浮窗，节点内开关仅负责状态序列化
  - 浮窗支持拖动、缩放、尺寸/位置记忆，切回画布内时按切换前浏览位置恢复滚动
  - 画廊浮窗在切换前记录当前卡片位置，按浮窗宽度重排后滚回原卡片；支持 Ctrl + 滚轮缩放整个画廊界面
  - 浮窗期间隐藏原 DOM widget，避免画布重绘和外观尺寸缓存导致裁剪或抢占
- **LoRA 串导入增强**：
  - 支持直接拖图片到画布上的 MA 加载器节点解析，并在导入弹窗提示文案中说明
  - 支持新式 `definitions.subgraphs` 与旧式 `node.nodes` 子图里的 LoRA、提示词和采样节点解析
  - 解析 MA 加载器自身保存的 `properties.lora_data_state`，避免工作流只写 `widgets_values: ["[]"]` 时被判为无 LoRA
  - 外部调用方（如画廊模型资源弹窗）传入的 LoRA 文本/底模清单与工作流解析结果按文件名去重合并，工作流路径与权重优先
  - Civitai `meta.comfy` 的 `prompt` / `workflow` 字段若为 JSON 字符串也会先解析再递归读取
- **画廊浏览与筛选**：
  - 筛选类 `select` 下拉改为统一自绘菜单，修复原生弹层在不同文字长度下左内边距不一致
  - `sg_grid` 的虚拟滚动结合画布屏幕可见区计算，平移或缩放画布后只渲染可见卡片，减少画布拖动掉帧
  - 画廊列表加载失败提示改为轻量 toast/提示，不再在瀑布流插入整块错误排查面板；连续失败增加退避与熔断冷却

### 修复
- **各站源「下载原图」**：
  - 新增站点原图 URL 解析：C 站将 `/width=xxx/` 等缩放段替换为 `/original=true/`；P 站优先使用非缩略图原图地址或详情原图；D/G 站优先 `file_url`，`large_file_url` 仅兜底
  - 代理下载统一附加 `orig=1&big=1`，避免后端代理默认压成 200px WebP 缩略图
  - 文件名取源 URL 最后一段（清理非法字符），扩展名优先按响应 `Content-Type` 确定，回退 URL 扩展名，不再统一命名 `danbooru_<id>.jpg`
  - 响应非 OK 时直接中止，不再保存错误内容
- **提示词与底模解析**：工作流提示词/采样信息按多张子图分别解析后合并；底模展示文字去掉末尾冒号并移到标签右侧
- **画廊格式默认值**：P站与 D/G 站格式下拉默认改为 `none`（无转换）；旧状态中未带版本号的 `anima` 默认视为旧默认并迁移到 `none`，新状态写入 `promptFormatVersion`

### 界面（Apple HIG）
- **MA 加载器左侧栏**：保留预设分类蓝色与收藏夹金色主色，优化深炭灰背景、分组行高、缩进、悬停/按下反馈与数量胶囊
- **标题栏图标统一**：浮窗、定位、GitHub 图标改为简洁线框风格，默认冷白灰 `#dbe7f0`、悬停纯白、开启状态系统绿 `#30d158`；画廊主题 `super_skin.js` 的 GitHub 图标同步改造
- **操作按钮与图标**：
  - 编辑、删除、文件夹删除和顶部重新匹配按钮统一为圆角方框、柔和填充与细边框悬停反馈
  - 加粗并圆润化图标线条；编辑保留“方框 + 铅笔”造型，磁铁换回干净双壁 U 形轮廓；顶部磁铁与下方 X 保持居中对齐
  - 删除悬停使用系统红 `#ff453a` 淡底，补齐 `:focus-visible` 焦点环
- **画廊主题**：卡片图标改用无 filter 的纯色/描边以降低合成层开销

### 验证
- `node --check` 通过：`web/ma_power_lora.js`、`web/ma_path_relink.js`、`web/gallery/danbooru_gallery/danbooru_gallery.js`、`web/gallery/theme/sg_grid.js`、`web/gallery/theme/sg_ui.js`、`web/gallery/theme/super_skin.js`、`web/gallery/global/gallery_i18n.js`、`web/gallery/global/translations/danbooru_translations.js`、`web/gallery/civitai_gallery/civitai_panel.js`

---

## 1.0.38（已发布）：画廊格式转换、P站多图合集与提示词识别修复

> 提交 `def7696`，已发布到 Comfy Registry。

### 新增
- P站 / Danbooru / Gelbooru 面板新增「格式」下拉菜单（`web/gallery/danbooru_gallery/danbooru_gallery.js`）：
  - 「转为 Anima 格式」：NAI / 光辉 / 小马提示词统一转换为 Anima 格式，画师输出 `@name`（带权重时 `(@name:0.8)`），保留权重并转义括号
  - 「转为光辉格式」：NAI / Anima / 小马提示词统一转换为光辉格式，画师输出 `artist:name`
  - 「无画师」：删除提示词中的显式 `artist:` / `@` 画师以及 NAI 画师串中的裸画师标签
  - 支持 NAI `0.8::tag::` 权重块、默认权重 `::tag::` 块、ComfyUI/Anima `(tag:0.8)` 权重、下划线转空格、`score_*` 保留
  - NAI 画师串中未写 `artist:` 的裸画师（如 `ratatatat74`、`mx2j`）会自动识别为画师，Anima 下补 `@`、光辉下补 `artist:`，无画师模式一并删除
  - D/G 站按 artist 分类标签适配同一套三选项，移除旧版「()` 转义」「`_` 转空格」勾选项（对象保留兼容旧状态）
- P站多图作品合集模式：
  - 多图作品默认只显示封面卡，左下角显示合集图标 + 图片数量；点击进入只包含该合集所有图片的合集页面，页内左下角返回按钮回到原封面列表，并恢复原列表节点与滚动位置
  - 合集封面按钮使用居中相框图标与居中对齐数字；隐藏卡片右下角 AI 类型角标（NAI / SD / ComfyUI 仍在内部识别）
  - 多图各页提示词按页索引读取，收藏与选择历史使用统一作品键 + 页索引，历史恢复生成对应页 id
- 占位 / 图片文件名误判修复：
  - 前端 `sgLooksLikePayload` 增加图片文件名识别（长度 ≤240、无换行、常见图片扩展名结尾）
  - 后端 `pixiv_gallery.py` 新增 `_looks_like_image_filename()`，接入 `_looks_like_payload()`、`_extract_prompt_obj()`、`extract_prompt_text()`，过滤工作流提示词中的 `ComfyUI temp xxx 00001.png` 等文件名
- 补齐格式下拉、合集/返回、高级设置等中英文词条（`gallery_i18n.js`、`translations/danbooru_translations.js`）

### 验证
- `node --check web/gallery/danbooru_gallery/danbooru_gallery.js`、`node --check web/gallery/global/gallery_i18n.js`、`node --check web/gallery/global/translations/danbooru_translations.js` 通过
- `python -m py_compile gallery/danbooru_gallery/pixiv_gallery.py` 通过
- 转换抽测：NAI 画师串（含裸画师 `ratatatat74` / `mx2j`、无权重 `::...::` 块、负权重标签）在 Anima / 光辉 / 无画师三种模式下输出符合预期

---

## 1.0.37（已发布）：其他设置里的画廊开关改为下拉菜单

> 提交 `58cf181`，已发布到 Comfy Registry。

### 变更
- 「其他设置 → 启用高级下拉菜单」由开关按钮改为下拉菜单，选项为「启用高级下拉菜单」和「ComfyUI 原生弹窗」
- 选择后继续写入 `localStorage.MA_GALLERY_ENABLED`（`1` / `0`），保存逻辑与重启生效提示不变；补齐中文 / English 词条

### 验证
- `node --check web/ma_power_lora.js` 通过

---

## 1.0.36（已发布）：触发词分组管理、节点互跳定位与右键菜单视口适配

> 提交 `8975b5d`，已发布到 Comfy Registry。

### 新增
- 触发词右键面板重做（`web/ma_power_lora.js`）：
  - 支持搜索、逐个启用/屏蔽、整组开关、「只用这套」和全部启用/屏蔽；菜单限制在可视区域内，内容过长时可滚动，按 Esc 关闭
  - 单个触发词右键同样弹出管理面板，不再直接切换整行状态
  - 左键点击触发词按钮快速屏蔽/恢复整行触发词，按钮显示启用数量、部分屏蔽或已屏蔽状态
  - 优先按双分隔符或空行分组；缺少明确分隔时尝试识别同一词干的多套服装/款式标记，无法确认时保持平铺且不改变原词顺序、不去重
  - 沿用 `triggerEnabled` / `triggerDisabled`；仅当同一个词分布在多个组且状态不同时额外保存 `triggerDisabledAt`，排队时把当前启用的词投影给原后端，工作流仍保留原词
- 节点互跳定位：
  - MA 加载器标题栏原「Super 画廊」按钮改名为「定位到画廊」，点击定位当前画布已有画廊；没有时可按确认新建并定位
  - 画廊节点标题栏 GitHub 图标左侧新增「定位到加载器」，点击定位当前画布的 MA 加载器
  - 存在多个节点时弹出可点击列表，直接点击条目定位；画廊列表显示 `#节点ID`、站源（读取 `properties.sg_ui_state.source_site`）和节点标题，不再需要输入编号
- 右键菜单统一使用视口定位与滚动（底模、预设操作、LoRA 行、添加卡片、文件夹等），滚动不再穿透到画布

### 修复
- 「定位到画廊」「定位到加载器」两个标题栏按钮显式使用白色文字，修复视图缩小时文字变黑的问题
- 「定位到画廊」去掉文字前的图片小图标，仅保留文字

### 验证
- `node --check web/ma_power_lora.js` 通过
- 合并协助者补丁前后文件哈希核对一致，补丁基线 `f35d7e5c…` 与本地一致
- 触发词分组抽测覆盖双分隔符、单触发词、普通逗号和同词干款式标记

---

## 1.0.35（已发布）：新增多站源画廊节点、提示词增强与界面统一

> 提交 `2d0bda5`，已发布到 Comfy Registry。

### 新增
- 新增多站源画廊节点 `lyw-画廊 Super (Danbooru/Gelbooru/Civitai/P站)`（代码位于 `gallery/`、`web/gallery/`）：
  - 内置 Danbooru、Gelbooru、Civitai、P站四个站源，支持搜索、排序、时间范围、分级筛选、工作流筛选、收藏夹、历史记录与分页浏览
  - C 站 API Key 与 MA 加载器共用 `userdata/civitai_key.json`，任一处填写后另一边自动同步
  - 分级选项统一为「全部 / 安全 / 限制」：Danbooru / Gelbooru 改为单选，P 站原「全年龄 / R18」更名为「安全 / 限制」
  - 画廊设置侧边栏整理为「用户（站源已合并）/ NSFW 模糊 / 功能 / 预加载 / 缓存」，移除重复的语言入口
  - NSFW 模糊改为不保留原图细节的双色渐变 SVG（仅取整体平均色），遮挡更彻底、渲染开销更低；设置中去掉重复复选框，支持「默认首次模糊」记忆
- C 站 / P 站工作流卡片支持提示词提取与查看：
  - C 站 `meta.prompt` 为空时，从 `meta.comfy`（对象或 JSON 字符串）提取正向提示词，覆盖 API 图与 UI 工作流，支持 Switch / PreviewAny / StringConcatenate 并过滤 LLM 系统指令
  - P 站后端支持 UI 工作流 Subgraph 实例节点的 `widgets_values_named.text`、带连线覆盖判断的文本节点，以及 API 工作流采样器 positive 链、ComfySwitchNode / PrimitiveBoolean / PreviewAny / StringConcatenate 分支；前端详情增加同样口径的兜底提取
  - C 站 / P 站右键详情显示「提示词」区，并支持「复制提示词」
- P 站工具栏新增「提示词过滤」下拉（仅看提示词 / 不过滤提示词），默认「仅看提示词」；该模式按需并发获取详情，过滤没有可解析提示词的作品，状态保存到节点 `pixiv.promptFilter`
- 全插件界面语言统一跟随 ComfyUI 的 `Comfy.Locale`；「其他设置 → 界面语言」支持中文 / English 并同步写回 `Comfy.Locale`，同时补齐画廊节点、MA 加载器与风格词过滤的英文词条、title 与 tooltip

### 实现与修复
- 语言读取不再使用旧 `MPL_LANG` / `SG_LANG` / `comfyui_global_language` 覆盖项；修复 `gallery_i18n.js` 从英文切回中文时无法恢复原文导致中英混杂的问题，并让画廊同步监听 `mpl-language-changed`
- 画廊节点标题栏只保留右侧 `sg_github` 仓库入口，去掉重复 GitHub 图标
- MA-Loader 提示词解析同步改进：StringConcatenate 过滤 LLM 系统/指令模板；支持 ComfySwitchNode + PrimitiveBoolean 分支、PreviewAny/source 穿透；跳过 ConditioningZeroOut 与已被连线覆盖的旧 widget 缓存
- 合并协作者基于 1.0.34 的补丁（槽位保留、LoRA 家族匹配、重复提示等），保留本地修改

### 验证
- `node --check web/gallery/danbooru_gallery/danbooru_gallery.js`、`node --check web/ma_power_lora.js`、相关 gallery JS 检查通过。
- `python -m py_compile gallery/danbooru_gallery/pixiv_gallery.py` 通过；重启 ComfyUI 正常加载。
- P 站作品 `153750968`（Medusa feet (new style)）详情接口返回 1224 字正向提示词，右键详情正常显示并可复制。
- C 站工作流测试图从 `meta.comfy` 提取 416 字用户正文，未混入 LLM 系统提示词；C 站列表抽样 46 条全部可提取提示词。
- 无头浏览器验证 P 站工具栏存在提示词过滤下拉、默认值正确、右键提示词 1224 字；C 站右键提示词区正常显示。

---

## 1.0.34（已发布）：Civitai Key 统一设置、节点 GitHub 入口与英文提示补齐

> 提交 `8df86be`，已发布到 Comfy Registry。

### 新增
- 「其他设置」与 MA 节点内「设置」弹窗新增「Civitai API Key」标签/设置面板（两者共用同一组件 `mplCreateCivitaiKeyPanel`）：
  - 支持保存与清除本插件自己的 Civitai API Key，界面只回传末 4 位掩码，不回传完整 Key
  - Key 保存到插件 `userdata/mpl_settings.json`（POSIX 下权限 `0o600`，`userdata/` 不进发布包）
  - 读取优先级：本插件保存的 Key → LoRA Manager `settings.json` 里的 `civitai_api_key` → 未配置（匿名访问）
  - 保存/清除即时生效，不需要重启 ComfyUI
- 新增接口 `GET /malora/settings/civitai`（返回 Key 来源、是否已配置、掩码）与 `POST /malora/settings/civitai`（保存或清除，带 `_write_guard` 跨站防护）
- MA 加载器与 Style Filter 节点标题栏右上角新增 GitHub 图标按钮（黑色、向左留出圆角边距），点击在新标签页打开 `https://github.com/shengdaklp99/ComfyUI-lyw-MA-Loader`

### 修复
- 英文界面补齐后端动态返回的错误 / 状态提示兜底翻译：新增 `MPL_BACKEND_RULES_EN` 与 `mplBackendTextEn()`，`mplTranslateText()` 查不到静态词典时用规则翻译后端动态中文；`mplFlash()` / `mplAlert()` 等展示 `message/error/reason/record_warning/pausedResult.message` 的位置统一经过 `mplT()`
- 节点「设置」弹窗底部按钮改为多词英文（`Save Settings` / `Cancel Changes`），避免页面翻译扩展把单字英文按钮回译成中文；中文界面显示「保存设置 / 取消修改」

### 验证
- `node --check web/ma_power_lora.js`、`python -m py_compile nodes/ma_power_lora.py` 通过
- 重启 ComfyUI 后实测 Key 保存、清除、回退 LoRA Manager 与优先级切换正常
- 英文界面（全局「其他设置」与节点「设置 → Civitai API Key」）扫描无中文残留；中文界面文案正常
- 节点标题栏 GitHub 图标位置、黑色渲染与点击跳转实测通过

---

## 1.0.33（已发布）：修复 A1111 参数行内底模名识别

> 提交 `8d41d77`，已发布到 Comfy Registry。

### 问题
- `mplBaseModelsFromMedia` 读取 A1111 / Civitai 文本参数时，只匹配整行以 `Model` / `Checkpoint` / `Base Model` 开头的写法，遇到 `Steps: 15, Model: abc.safetensors, Seed: 42` 这类逗号分隔的同行参数会直接跳过，导致底模解析为空。

### 修复
- 在 A1111 设置行（`Steps: N` 开头）或底模字段行中，按逗号分隔的 `Model / Checkpoint / Base Model` 边界提取模型名，并在下一个 `字段:` 前停止，避免后续 `Seed` 等字段混入；其余解析逻辑保持不变。

### 验证
- `node --check web/ma_power_lora.js` 通过。
- 样例 `Steps: 15, Model: abc.safetensors, Seed: 42` 实测解析为 `abc.safetensors`，与协助者提供的离线验证结果一致。

---

## 1.0.32（已发布）：底模解析、模型缺失查找与外部联动接口

> 提交 `46b841e`，已发布到 Comfy Registry。

### 新增
- 「LORA 串导入」新增底模解析（Checkpoint / UNet）：支持从 API prompt、UI workflow、Civitai `meta.comfy` 外壳及 A1111/Civitai 参数中提取底模，仅展示不加入节点；只有底模没有 LoRA 的 JSON/图片也会放行并显示「已解析底模（无 LoRA）」。
- 缺失查找升级为「模型缺失查找」：除缺失 LoRA 外同时查找缺失底模，复用「模型缺失补全」的候选搜索与类型过滤，按 LoRA / 底模分组展示；底模用橙色标识，本机匹配只展示、不提供替换文本按钮。
- 弹窗布局调整：标题和底部按钮固定，中间候选列表独立滚动，底部按钮滚动时常驻。
- 新增对外联动 API `window.__lywMALoader`：`refreshLocalLoras`、`getLocalLoras`、`resolveLoraName`、`resolveBaseModelName`、`openLoraStringImport`、`parseBaseModels`；`mplOpenTopbarLoraString` 支持 `{ text }` / `{ files }` / 预加载模式。

### 修复
- 缺失查找按钮文案改为「🔗 模型缺失查找 / 🔗 模型缺失查找已就绪」，统计与候选数量同时计入缺失底模。
- 补齐相关英文词典条目，英文界面覆盖底模解析与模型缺失查找的新增文案。

### 验证
- `node --check web/ma_power_lora.js` 通过。

---

## 1.0.31（已发布）：界面语言切换、英文界面补漏与本地匹配修复

> 提交 `59ca71d`，已发布到 Comfy Registry。

### 新增
- 「其他设置 → 界面语言」：`跟随 ComfyUI`（默认）/ `中文` / `English`；切换后同步更新本插件节点标题、端口名、控件标签、tooltip 与节点 DOM 面板。
- 新增 `GET /malora/node_defs` 路由，前端按当前插件语言加载本插件自己的 `nodeDefs.json`。

### 修复
- 英文界面补齐剩余中文文案与中文标点拼接：排序/视图选项、刷新状态、删除图片提示、路径重匹配按钮提示与弹窗；修正 `lgT`/`maT` 与前端词典。
- 为本插件菜单、弹窗和节点面板添加 `tl-no-translate`、`notranslate`、`translate="no"`、`data-magic-i18n="manual"`，避免其他翻译插件把英文文案改写回中文。
- 修复「本地匹配」后 MA 加载器缺失提示仍在、保存后旧文件名仍被写回的问题：原因是只改了 `loraData`，未同步 `lora_stack` 隐藏控件、`properties.lora_data_state` 和 `_mplMissingLoras`；现已在单条本地匹配后立即同步节点状态，保存前再统一同步一次。

### 安全
- 预览图下载仅允许 Civitai HTTPS 域名；`save_lora_file` 仅允许真实 LoRA 权重文件；SDNQ 路径解析统一使用 `folder_paths.get_full_path()`。

### 验证
- `node --check web/ma_power_lora.js`、`py_compile nodes/ma_power_lora.py` 通过；中英文各 65 条回归用例全部通过。
- 无头 Chrome 实测：手动 English 与跟随 ComfyUI 英文模式下面板、菜单、设置、补全/导入/信息管理等弹窗零界面中文；中文模式保持中文。
- 用截图同款缺失文件名和本地候选复测：点击「本地匹配」后 `_mplMissingLoras` 立即清空，`lora_data_state`、`lora_stack` 与序列化工作流均变为新文件名，旧文件名不再残留。

---

## 1.0.30（已发布）：修复 MOSS 提示词还原漏掉触发词

> 提交 `32d0309`，已发布到 Comfy Registry。

### 问题
- `mplMossChains` 从 PNG 内嵌 prompt 还原 MOSS 正向提示词时，原条件 `if (... || it.triggerDisabled) continue;` 把任何 `triggerDisabled` 数组都当成整行关闭；空数组 `[]` 在 JS 中也是真值。
- 单项屏蔽触发词会整行漏掉；旧数据里的字符串 `off/false` 开关、旧式 `folders[].loras` 结构也未按后端 `_active_trigger_text` 规则处理。

### 修复
- 使用 `mplLoraEnabled` 判断行开关，独立判断 `triggerEnabled`（含字符串关闭值），并按 `_active_trigger_text` 口径仅过滤 `triggerDisabled` 中列出的词；无屏蔽项时保留原文。
- 支持旧式 `folders[].loras` + 顶层 `loras` 的结构，不修改模型加载、权重、采样和触发词存储。

### 验证
- `node --check web/ma_power_lora.js` 通过。
- 用修改后的真实 `mplMossChains` 逻辑执行协助者提供的 65 个用例：65/65 全部通过。

---

## 1.0.29（已发布）：修复英文界面加载时 i18n 词典 TDZ 报错

> 提交 `c69a2df`，已发布到 Comfy Registry。

### 问题
- 英文环境下加载 `web/ma_power_lora.js` 时抛出 `ReferenceError: can't access lexical declaration 'MPL_I18N_EN' before initialization`。
- 模块在 `app.registerExtension` 执行前中止，节点只剩原始 `lora_stack` 控件，没有自定义面板和添加按钮。

### 修复
- 将 `MPL_I18N_EN` / `MPL_I18N_TPL` 词典声明块前移到文件顶部（`NODE_NAME` 之后），确保模块顶层 `mplT()` 调用时词典已初始化。

### 验证
- `node --check web/ma_power_lora.js` 通过。
- 本机 Chrome 无头 + CDP 强制 `MPL_LANG=en`，访问运行中的 ComfyUI 8188：0 个运行时异常、0 个 TDZ 报错；节点注册成功、补丁生效，创建节点后自定义面板正常渲染并显示英文文案。

---

## 1.0.28（已发布）：PR #3542 评审修复——路径安全、英文节点定义与界面本地化

> 基座仍是官方 1.0.23。本次改动：后端 `nodes/ma_power_lora.py`、`nodes/llm_style_filter.py`、`core/lm_sidecar.py`、`__init__.py`、`locales/en|zh/nodeDefs.json`；前端 `web/ma_power_lora.js`、`web/ma_path_relink.js`；文档 README / README.en / CHANGELOG。**改后端需重启 ComfyUI**；前端同时 Ctrl+F5。
>
> 版本号已升至 1.0.28，提交 `d457e20`，已发布到 Comfy Registry。

### 一、路径与文件安全加固

- 预设 `save_preset` / `delete_preset` / `rename_preset` 的预设名统一按纯文件名校验（拒绝 `/`、`\`、`..`、盘符前缀、NUL、绝对路径），并用 realpath 确认结果仍在预设目录内；校验先于 `exists` 检查与写删操作。
- `core/lm_sidecar.py`：`preview_url` 只接受位于 LoRA 自己目录（或其所属 LoRA 目录）内的相对图片路径，先做字符串校验再做 realpath 包含校验；写入 sidecar 时也只写相对路径。
- 预设名、sidecar 预览路径、style filter 的 `model_path` 在首次访问文件系统前拒绝网络共享路径（`\\host`、`//host`）、盘符相对路径和含 NUL 的值，避免 Windows 触发 SMB 凭据连接。
- `llm_style_filter` 的 `model_path` 仍允许本地绝对路径以保持功能，但拒绝网络共享与盘符相对路径。

### 二、英文节点定义与界面本地化

- 节点显示名、输入输出名、tooltip、`DESCRIPTION`、`RETURN_NAMES`、`OUTPUT_TOOLTIPS` 和路由返回消息统一改为英文。
- 新增/完善 `locales/en/nodeDefs.json` 与 `locales/zh/nodeDefs.json`；中文界面仍显示中文节点名、端口名与提示（zh 下 `lora_chain_in` 显示为「lora串接受」、`trigger_words` 显示为「触发词」）。
- 面板 UI 文案补全英文词典；语言改为跟随 ComfyUI 的 `Comfy.Locale` 设置，不再使用浏览器 `navigator.language`（保留 `localStorage.MPL_LANG` 调试覆盖）。
- 旧工作流兼容迁移：`lora串接受` → `lora_chain_in`、`触发词输出` → `trigger_words`、`lora串输出` → `lora_chain`，以及 `lyw Style Filter` 的旧输入 `触发词` → `trigger_words`，端口位置与连线保持不变。

### 三、界面调整

- LoRA 路径重匹配的磁铁图标始终保持与顶部一致的灰蓝色，不再因存在缺失项变成黄色/琥珀色；缺失数量保留在悬停提示中。

### 四、验证

- `py_compile`、`node --check`、locale JSON 解析检查全部通过。
- 重启 ComfyUI 加载成功，`/object_info` 中新的节点显示名、输入输出名正确，前端新脚本已生效。
- 提交 `..\evil_probe` 到预设保存/重命名接口被拒绝，预设目录无变化且未产生越界文件。

---

## 1.0.27（已发布）：LoRA 路径重匹配、写接口同源校验、删除进回收站

> 基座仍是官方 1.0.23。本次动到后端：`nodes/ma_power_lora.py`、`image_gallery.py`，另有前端 `web/ma_path_relink.js`（新增）、`web/ma_power_lora.js`（改）。**改后端必须重启 ComfyUI**；前端同时 Ctrl+F5。
>
> 版本号已升至 1.0.27，提交 `c25a06c`，已发布到 Comfy Registry。

### 一、新：LoRA 路径重匹配（`web/ma_path_relink.js`）

来自协作者 `MA-LoRA-Path-Relink-v2`，合并时发现三处必须重做的地方：

- **槽位不能写死**：协作者按 `widgets_values[0]` 取加载栈，但本地节点布局是 `[model, int8_mode, lora_stack, sdnq_mode, adaptive_mode, klein_mode, anima_mode]`，栈在索引 2。按原样会把模型名字符串丢给 `JSON.parse`，一处都修不了。改为按「形状」定位：遍历 `widgets_values`，第一个能被解析成 `[{name, strength}, …]` 形状的数组就是栈
- **写入要整份生效**：先算完所有 pending 再统一写回，中途遇到坏 JSON 就整份不动，避免改一半留下混合状态
- **比较键要归一**：判定「这条路径是否失效」原来要求字符串逐字符相同，而节点里常不带 `.safetensors`、大小写和斜杠方向也可能不同，结果一条都不被判缺失（用户实测「好像也没有隐藏吧」就是这个）。现统一为：斜杠归一 → 小写 → 缺扩展名补 `.safetensors`
- **匹配规则保守**：只做整名归一后相等，不做子串、词干、版本号猜测，不跨扩展名替换。对不上就原样留着并继续标缺失

入口形态几经调整（记录下来避免以后又改回去）：

- 底部「重新匹配」文字按钮 → 顶部工具条 `.mpl-multisel-bar` 右端常驻小图标（20×20 按钮位，图标 18px、stroke 1.5）
- 图标从环形箭头（太像刷新）→ 链环（太常见）→ 磁铁（正置无方头时像字母 U）→ 最终双线轮廓马蹄 + 两端方形极头，路径 `M3.9 3.2V11.3A8.1 8.1 0 0 0 20.1 11.3V3.2H16.2V11.3A4.2 4.2 0 0 1 7.8 11.3V3.2Z`，两条极头横线 `M3.9 6.8H7.8` / `M16.2 6.8H20.1`
- 图标不因「没有缺失」而隐藏，只换颜色：正常灰色，有缺失琥珀色
- 提示从底部一行改为贴图标气泡，再改为向右展开并做视口收拢；关闭条件为 capture 阶段的 `pointerdown` / `wheel` / `keydown` / `blur`，1 秒自动消失（成功、失败、取消、轻提示统一 `ms=1000`，扫描中占位仍为常驻）
- 另有 1.5s 低频兜底轮询：防别的插件重写 `LiteGraph` 的 widget 更新钩子后自动匹配失效

### 二、加固：写 / 删接口的来源校验（`nodes/ma_power_lora.py`、`image_gallery.py`）

aiohttp 的 `request.json()` 不校验 Content-Type，恶意页面可以用 `text/plain` 绕过 CORS 预检直接打本机 8188。新增两道闸门：

- `_origin_allowed()`：带 `Origin` / `Referer` 的请求必须与「这台服务自己的地址」同源，否则 403。基准取 `Host` 与 `X-Forwarded-Host`（浏览器无法伪造成这两个头），因此局域网 IP 访问、SSH 隧道、反向代理域名都正常；没有这两个头的调用（curl、本地脚本、ComfyUI 自家 `fetchApi`）照常放行
- `_write_guard()` 再卡 Content-Type：白名单为 `application/json`、`application/octet-stream`、`image/*`，`text/plain` 等直接 415
- 覆盖 17 个处理函数：`base_model_open_folder`、`previews_repair`、`base_model_save_notes`、`base_model_upload_preview`、`save_preset_meta`、`save_favorites`、`save_lora_notes`、`set_recommended_weight`、`open_lora_folder`、`save_preset`、`delete_preset`、`rename_preset`、`upload_lora_preview`、`save_lora_file`、`delete_lora_complete`、`malora_system_open_url`（`image_gallery.py` 为等价的 `_origin_ok`，只做同源判定，用于 `delete_gallery_image`）
- 读接口（列表、缩略图、图片流）一条都没加，与出图链路无关。实测同源判定 0.539–1.603 µs/次（30 万次平均）

### 三、加固：删除改走回收站

`delete_lora_complete` 里 4 处 `os.remove` 全部换成 `_trash()`：有 `send2trash` 就进系统回收站，不可用时才退回真正删除。Windows 下每文件约 10–30 ms，仅在删除时发生。画廊删除原本就是 `send2trash`，未变。

### 四、回归

- `ast.parse` + `py_compile` 两个 Python 文件均通过；`node --check` 两个 JS 均通过
- 前端所有命中守卫的 POST 调用逐条核对过请求头：JSON 类均为 `application/json`，两处上传为 `file.type || "application/octet-stream"`（落在 `image/*` 白名单），无 `text/plain` 调用
- 路由隔离核对：全仓库 54 条路由前缀只有 `malora`，无 `add_middleware`、无 `app.router` 或 `PromptServer.instance.app` 改写，其他插件与 ComfyUI 核心路由不受影响
- 自测脚本 `ma_path_relink_test.mjs` 14 组用例全过（含仅大小写 / 斜杠 / 缺扩展名不误判、工具条重绘复用同一按钮、无按钮时回落）

---

## 1.0.26（已发布）：弹窗筛选框去重、列表「刷新」、低缩放不渲染面板

> 基座仍是官方 1.0.23。只改前端：`web/load_image_gallery.js`、`web/ma_power_lora.js`，纯前端，Ctrl+F5 即可，不用重启。

### 一、修：模型 / 图片选择弹窗里出现两个「筛选…」

- 原因：弹窗里的筛选框是我们自己建的 `.lyw-lg-filter`；同时 `ComfyUI_JosiaNodes` 的「下拉快速筛选」（`JosiaNodes.ComboQuickFilter`，默认开）会往**菜单根节点** `prepend` 一个类名为 `comfy-context-menu-filter josia-menu-filter`、placeholder 同样是「筛选…」的输入框。我们原来只在 `.lyw-lg-head` 范围内隐藏官方原生框，落在头外的那一个就露出来了
- 处理：`adoptFilter()` 每次收编时把非自己的筛选输入统一 `display:none` + `aria-hidden` + `tabIndex=-1`；`ensureOwnFilter()` 顺带删掉重复的 `.lyw-lg-filter`；CSS 再加一条兜底 `input.comfy-context-menu-filter, input.josia-menu-filter { display:none!important; }`（只作用于 `.lyw-lg-gallery` 菜单）

### 二、新：列表工具条「刷新」（原地更新，不重开菜单）

- 三种视图（缩略图 / 图标 / 文本）、LoRA / 基础模型 / LoadImage 图片菜单都可用；没有节点上下文的菜单不显示按钮
- 数据源 `/object_info/<节点类型>`，取该 widget 的 `input.required[widgetName][0]`（`folder_paths` 的名单缓存按目录 mtime 失效，磁盘增删能被读到），随后写回 `widget.options.values`
- 列表有变化时**原地重建**：清掉旧 `.litemenu-entry` / 卡片区 / 被挪到文档外的 parked 卡片 → 用 LiteGraph 自己的 `ContextMenu.addItem(value, value, options)` 造新条目（点击仍走原生 `inner_onclick`，选中回填与关闭菜单不用自己实现；拿不到菜单实例时退化成手写条目 + 直接写 widget 值）→ 再走打开菜单时同一条构建路径（`addFolderTabs` → `addGallery` / `addModelGallery`）
- 刷新后保留当前目录、筛选词、滚动位置；按钮态：`刷新中…` → `已刷新` / `已是最新` / `刷新失败`

### 三、新：画布缩放 < 22% 时 MA 面板整块不渲染

- 原方案 `filter: blur()` 已废弃：模糊不减少排版与光栅化，还要多做一遍离屏纹理 + 高斯模糊，面板越大越慢
- 现方案：每 250ms 读 `app.canvas.ds.scale`，严格小于 `0.22` 时给 `<html>` 加 `mpl-zoom-hidden`，CSS `html.mpl-zoom-hidden .mpl-embedded-container{display:none!important}` —— 不布局、不绘制、不吃事件，与原生节点低缩放「只剩色块」一致；缩回自动恢复
- 安全前提（已核对）：`display:none` 下 `ResizeObserver` 的 `contentRect.width` 为 0，`_mplGuardLayout` / `_mplApplyNarrowMode` 都有 `<= 0` 提前返回，不会把节点尺寸改坏

### 四、回归

- `node --check` 两个文件均通过
- 手动验证：22% 以上无变化；缩到 20% 面板消失、节点框与连线仍在；回到 28% 内容原样（无重排跳动）；弹窗筛选框只剩一个

---

## 1.0.25（已发布）：脏元数据容错、LoraManager 的 CLIP 权重

> 基座：官方 1.0.23（与 1.0.24 相同，本次没升基座）。只改 `web/ma_power_lora.js`，纯前端，Ctrl+F5 即可，不用重启。
> 前端来自协作者「YOU改 1.15」，已与本地悬浮面板修复做三方合并（base = 1.14，0 冲突）。

### 一、修：「拖图导入 LoRA」报「图里有生成参数，但没找到 LoRA」

- 现象：把带 LoRA 的图拖进「LORA 串导入」，直接弹「图里有生成参数，但没找到 LoRA」，弹窗计数永远是「解析 0 / 本机 0 / 缺失 0」；同一张图在 ComfyUI 图片详情里却能列出 7 条
- 根因：那张图的 PNG `tEXt` 里 `prompt` 含有裸 `NaN`（`"is_changed": [NaN]`），不是合法 JSON。来源是上游机制：节点 `IS_CHANGED` 返回 `float("nan")` → `execution.py` 写回 `prompt[node]["is_changed"]` → `SaveImage` 的 `json.dumps` 默认 `allow_nan=True` 原样写出。Python 读得回来，浏览器 `JSON.parse` 直接 SyntaxError，被 catch 吞掉后返回空数组
- 处理（只改读，不动别人的写）：
  - 新增 `mplFixJsonLiterals()`：字符级状态机，只在字符串字面量之外把裸 `NaN` / `Infinity` / `-Infinity` / `undefined` 换成 `null`；进出字符串切状态、`\` 转义跳位、前一字符是标识符字符时不动，提示词正文里的「NaN」不受影响
  - `mplParseLoose()` 加第三档兜底：原样 parse → 修非法反斜杠 → 修裸字面量，三步都失败才放弃
  - 读元数据入口统一走它：`mplLorasFromJsonText`（本次报错处）、`mplMossChains`（「抓取提示词」同样全空）、`mplMetaParseJson`（原来只修 `\bNaN\b` 不修 `Infinity`）、`fileFamilies`（解析失败会退回空集，导致底座家族隔离失效、近似项跨底座乱配）、workflow 递归 `walk` / `lora_stack` / `boxes`

### 二、顺带修：`Lora Loader (LoraManager)` 的 CLIP 权重被丢掉

- 现象：从带 Lora Manager 节点的图导入，名字和模型权重都对，CLIP 权重全是空，填进 textarea 后变成「跟随模型权重」
- 根因：该节点把 CLIP 权重存在 `clipStrength`，而解析器只认 `clipWeight` / `clip_weight` / `strength_clip` / `text_encoder_weight`
- 处理：`mplLoraEntryFromObject` 的取值链补 `clipStrength`、`clip_strength`（放在 `clipWeight` 之前）

### 三、回归

- 协作者实测：10 张脏图修前全部 0 条 + 报错，修后每张 7 条；`CX001_ROXY_00001_.png`、`DARK_MIKU_00001_.png` 保持 6 条不变；纯底模图（本机无 LoRA）仍为 0 条（正确）
- 本机补充：三方合并后 `node --check` 通过；`mplFixJsonLiterals` / `clipStrength` 与本地 `clampToView` / `saveOnHide` 四组特征同时命中

---

## 1.0.24（已发布）：权重待补角标 + 批量勾选四按钮 + 悬浮面板记住最后位置

> 基座：官方 1.0.23。本版前端来自协作者「YOU改 1.14」，已与本地未提交的悬浮面板修复做三方合并（`web/ma_power_lora.js`，无冲突）。

### 一、信息管理：给「信息已有、只差推荐权重」的条目加角标

- 现象：用户反馈「MA 加载器里已经有信息的 LoRA 为什么还要重新下载」——截图里 157 条全部勾选、全部走「补全所选信息」，其中一大半是早就下载过信息的模型
- 根因：列表那列「已有 / 缺」只看 Lora Manager 是否接管（`metadata[key].lm`，即 sidecar 存在）；而「补全」在它之外多一道判定 `recommended_weight_checked === true` **且** `recommended_weight_ver === 2`，缺一个就算「推荐权重待补」
- 真机数据：253 个 LoRA 里 158 个处于「有信息 + 推荐权重待补」，sidecar 是 LoRA Manager 原生写的（只有 `sha256 / civitai / tags / modelDescription`），没有 12/08 加的那两个标记；其中 39 条甚至已有推荐权重数值（如 `淫纹Succubus Body Tattoos` 0.8、`私处美化 v1` 0.9），照样被判待补
- 处理口径：**不动判定逻辑**（那套是为了给滑块类 LoRA 补「作者推荐范围」，动了会丢能力），只把原因显示出来——「已有」后加紫色角标「权重待补」，悬停说明「勾上再点补全 = 会重新爬一次这个模型，只为补推荐权重」；打开面板的自动勾选与「只选待补」都跳过它们（实测 157 行里 137 个带角标，默认只勾 20 个真缺的）；要补权重仍可手动勾，或用「更新已有信息」模式全量重抓

### 二、批量勾选补齐：全选 / 反选 / 只选待补 / 清空

| 按钮 | 行为 |
|---|---|
| **全选** | 当前范围与筛选结果内全部勾上（含权重待补），并在进度行提示「其中 N 个是信息已有、只补推荐权重，会重新爬一次」 |
| **反选** | 当前可见项取反 |
| **只选待补** | 只勾真正缺信息的，跳过「已有信息仅缺权重」的（防重复下载） |
| **清空** | 全部取消 |

- 四个按钮在加载/运行中统一置灰，不和进行中的任务打架
- 自检：`node --check` 通过；headless Chrome 实测到「157 行 / 137 个角标 / 默认勾 20 / 文案与悬停说明正确」；四个按钮的勾选数这一轮没跑完（验证途中 ComfyUI 后端退出），装包后建议实测：全选应得 157、反选应得 0、「只选待补」应等于真缺条数、清空应得 0

### 三、基座 1.0.20 → 1.0.23（顺带吃到三版上游）

- **1.0.21** = 我们 1.12 的内容转正（12/06~12/07 五轮）：家族隔离按节点化、种子 64 位精度端到端、连线追源多跳、写入后验证、界面显示刷新
- **1.0.22** = 我们 1.13 的两项转正 + 组内行消失：推荐权重列版式重排（外层 82px 固定列 + 内层 `.mpl-rec-pill` 自适应，「荐 0.5~1.5」不再溢出压格子）、`mplSliderFillGeo()` 按 `[min,max]` 算权重 0 的真实位置、改上下限后填充不再跟均值漂
- **1.0.23**：LoRA 编辑窗可拖动、触发词/备注按文件全局（详见下一条）
- 后端 `core/lm_sidecar.py`、`nodes/ma_power_lora.py` 的 sidecar 标记需重启 ComfyUI 才能读到

### 四、本地（未提交）：MA 工具悬浮面板记住最后位置

- 现象：拖动「MA 工具」悬浮面板后，刷新工作流或重启 ComfyUI 会回到默认位置（左 14 / 上 96 附近）
- 根因 1：恢复位置时用写死的 `innerWidth - 250` / `innerHeight - 220` 估算面板尺寸做夹取，而面板实际宽 44（折叠）或约 150（展开），位置被夹偏，看起来像没记住
- 根因 2：位置只在 `pointerup` 存一次，松手事件若被画布/其它层抢走（或拖到一半就切页面），这次移动就完全没落盘
- 修复：
  - 先把面板挂到 body，再用真实 `offsetWidth/offsetHeight` 夹回视口，保存的坐标不会被裁掉
  - 拖动过程中按 120ms 节流落盘，`pointerup` 再补一次；`pagehide` / `visibilitychange(hidden)` / `resize` 也会保存
  - 窗口变小或折叠/展开导致尺寸变化时，只夹回屏内，不再回跳到上一次保存的旧坐标
  - 拖动夹取改为按真实宽高（原来底边只留 40px，面板可大半跑出屏幕）
  - 卸载面板时移除这几处监听，避免残留闭包继续写位置
- 存储仍是 `localStorage`：`MA_FLOAT_PANEL_STATE` / `MA_FLOAT_PANEL_POS`（兼容旧键），刷新或重启都在同一浏览器里恢复
- 自检：`node --check` 通过（纯前端改动，Ctrl+F5 生效）

---

# 详细更新日志

`README.md` / `README.en.md` 里只保留「给别人看的简短公告」（最近三条，更早的折叠）。
更细的改动、排查过程和实测数据记在这里，发布时 README 只抄摘要。

---

## 1.0.23：编辑窗可拖动、触发词/备注按文件全局

### 触发词 / 备注：和推荐权重一样「按文件」、跨工作流统一

- 现象：同一个 LoRA 在两个节点里各写一份触发词/备注，改了一行另一行不动；换工作流打开还是旧快照（截图里 `BW Mistique - Krea2` 一行备注 `+++`、一行空）
- 数据源统一：触发词以 LoRA 同目录 `.txt`（后端 `save_lora_file` 同时写 sidecar `trigger_words`）为准，备注以 sidecar `notes` / `lora_notes.json` 为准
- 新增 `mplApplyTriggerWordsEverywhere(name, words)` / `mplApplyNoteEverywhere(name, note)`：一次改动写进所有 MA 节点的行与文件夹、`MPL_EPHEMERAL_NODES`、预设/收藏夹快照，以及内存 `MPL_LM.info` / `MPL_LM.notes`，然后统一刷新（行/侧栏一起变）
- `mplSyncRecommendedWeightFromInfo` 扩展：打开工作流（`onConfigure`）和加载 LM 信息后，除推荐权重外也按文件对齐触发词与备注
- 手动改过的值记在 `MPL_FILE_FIELD_EDITS`（name→{words, note}），所以「手动清空」不会被旧快照顶回来；没有任何文件级信息时不动行内自定义值
- 接线：编辑窗保存（写 txt 后立即全局同步）、行内备注输入（`onchange`/`onblur` 合并成 `commitNote`）、爬取信息落行（`mplApplyMetadataData` 额外全局写触发词）
- 后端新增 `trigger_words_set` / `notes_set` 标记（写在 sidecar）：手动清空也会留痕，跨重启、跨工作流都能区分「本来没有」和「已清空」，清空同样传播
- `/malora/lora/notes` 写备注时同步落 sidecar（含清空），`/malora/lora/save_lora_file` 写 txt 时顺带置 `trigger_words_set`
- 自检：`node --check` / `py_compile` 通过；前端抽函数单测五种情形（按文件对齐 / 会话内清空 / 无文件信息保留行内值 / 显式清空跨重启传播 / 从未写过不动）；`lm_sidecar` 临时文件实测写入→清空→标记保留
- 注意：`core/lm_sidecar.py`、`nodes/ma_power_lora.py` 有改动，**需重启 ComfyUI** 才能读到标记

### LoRA 编辑窗可拖动且不出屏

- 编辑窗（LoRA 信息/备注/推荐权重那个窗口）可拖动，之前完全不能移动
- 拖动热区放大：标题栏 + 整个窗口的空白处（标签、留白）都能拖，只有输入框/按钮/链接/缩略图上按下不算；缩略图仍可拖入图片替换
- 拖动按实时 offsetWidth/offsetHeight 夹在视口内（四周留 8px）：放得下时整窗不出界，窗口本身比视口大时贴边露出，不会拖到看不见
- 定位统一用 `fixed + left/top`，起点取当前 `getBoundingClientRect()`，从「居中 transform」状态开始拖也不会跳半屏
- 拖完松手会清 `__mplDragMoved`，标题单击复制不会因为拖窗口被误触发
- 新增两个通用函数 `mplClampDialogPos` / `mplAttachDialogDrag`，别的弹窗要拖动直接复用
- 自检：`node --check` 通过（纯前端改动，Ctrl+F5 生效）

---

## 1.0.22：推荐权重范围、滑条 0 点、组内行消失

> 来自协作者 YOU 1.13（基座 1.12）。后端 `nodes/ma_power_lora.py` 与 `core/lm_sidecar.py` 有改动（范围文本独立持久化），**需重启 ComfyUI**。

### 推荐权重列版式：范围药丸不再压到相邻格子

- 现象：`荐 0.5~1.5` 这类范围文本从左到右涌出 48px 固定格，直接盖住右侧触发词按钮，一行里三四个控件挤成一团
- 根因：推荐权重列早期按单值 `荐 0.70` 设计，写死 `flex/max-width: 48px` 且无溢出约束；10px 等宽字体下 10~12 字符需要 66~74px，多出来的部分纯靠视觉溢出
- 修复：列拆两层——外层 82px 固定透明列保证各行药丸竖直对齐、列间不再互相挤压；内层 `.mpl-rec-pill` 按内容自适应（`max-width:100%` + `text-overflow:ellipsis` 兜底）
- 顺带美化：7px 圆角 + 内高光 + 渐变底三态配色（绿=普通推荐、深绿=已等于推荐值可点击套用、琥珀=超出滑条上下限）
- 回归：徽标 DOM 断言升级为版式断言，5 组场景（`-4~4` / `0.70` / `0.5~1.5` / `-1.5~2.5` / 无推荐值）断言列宽 82、药丸不溢出、文本零截断、与触发词间距 6px

### 推荐权重支持范围（滑块 LoRA）

- 旧缺陷：滑块系列 LoRA（如 detail_slider_krea2_loraholic）的推荐权重是范围（`-4.0 to 4.0`、`-6 to +8`、`0.4 to 1.2`），旧解析只认 0~1 单值，要么取到错误单值（`over` 误匹配 "over 1000 failed LoRAs"），要么整个丢弃
- 修复：新增范围提取（严格提示词 + 带符号数字，支持负数与超 1，上限 ±9 防 CFG/steps 误抓）；面板徽标与信息页显示 `荐 -4~4` / `荐 0.4~1.2`；0 基范围（0.4~1.2）保留下限作主值（单击徽标套用下限），双极滑块（-4~4）作展示信息
- 超限提醒：推荐值超出当前滑条上下限（设置 → 布局样式 → 滑条参数，默认 [-2,2]）时徽标琥珀色，悬停提示调高低位置
- 历史垃圾自动清理：提取逻辑版本化（`recommended_weight_ver=2`），旧条目在下次「信息下载 / 一键补全」时自动重查替换

### 滑条 0 点恒定

- 现象：上下限从 `[-2,2]` 改成 `[-2,10]` 后，权重 `1.60` 的填充从轨道 50% 处开始画，而非 0 真正所在的 16.7%
- 根因：填充起点写死 `fill.style.left = "50%"`、宽度 `pct - 50`，把轨道几何中线当成数值 0；另有一处按整条轨道（含左右各 7px 圆点内边距）换算百分比，滑块拖到最左端时圆心与轨道起点对不上
- 修复：新增纯函数 `mplSliderFillGeo(weight, min, max)` → `{zeroPct, pct, leftPct, widthPct, positive}`，0 点取权重 0 在 `[min,max]` 中的真实位置并做 0~100 钳制与非法区间防御；填充、0 刻线、滑块统一用 `calc(7px + (100% - 14px) * k)` 定位、`calc((100% - 14px) * k)` 定宽；拖动与点击落点同样扣掉 7px
- 回归：`_mal_slider_geo_test.js/.sh`（真实 Chrome）数学断言 7 组 + 像素断言 6 组，最大偏差 0.5px 全 PASS

### 紧急修复：点击 LoRA 组后列表行消失

- 现象：点击组标题或折叠箭头触发重绘后，从某一行开始后面的行全部不渲染，看起来像整个组没了（数据未丢）
- 根因：徽标渲染代码定义 `_oob` 却使用 `_outOfBounds`，带推荐权重的行渲染时抛 `ReferenceError`，`renderEmbeddedList` 中途中断
- 修复 + 护栏：变量名统一；文件夹子项与根列表的 `createLoRaRow` 调用都加 try/catch，单行异常降级显示而不截断整个列表
- 回归：新增真实 Chrome 徽标渲染断言（普通权重 / 范围文本 / 超限提醒三态）

### 统一：推荐权重的三个入口 + 记住 + 可编辑（12/08）

- 现象 1：「LoRA 信息管理」批量下载不下来范围，而「爬取信息」「一键补全」能拿到 → 同一条 LoRA 在两个入口结果不一致
- 现象 2：范围没被记住，信息编辑弹窗还显示旧的 `荐 0.50`，保存后不落盘，「重新添加」还是老值
- 根因 1：批量面板默认模式是「更新已有信息」，该分支直接转交 Lora-Manager —— 而 LM 只搬触发词/预览，从不解析作者推荐权重，函数提前 `return` 后本插件再也走不到自己的解析
- 根因 2：判断「要不要去爬推荐权重」只看单值（`saved_rec_w is None`）。于是「只存了范围」的条目被判成待下载（永远在重跑）、「只存单值、范围没抽到」的条目被判成已完成（永远补不到范围）；清单里的 `recommended_weight_available` 也是同一套单值口径
- 修复（后端）：统一口径 `_recommended_weight_needs_fetch()` —— 必须「已检查 + ver 对 + 至少拿到单值或范围文本」才算齐；LM 转交分支在提前返回前补一次 Civitai 解析（与 `fetch_metadata` / 一键补全同一套 `_apply_recommended_weight`）；`_lm_info` 与 `/malora/lora/list` 一并回传范围文本与 checked 状态
- 修复（后端，新增接口）：`GET /malora/lora/info?name=` 单条实时信息；`POST /malora/lora/set_recommended_weight` 手写权重（`0.70` / `0.5~1.5` / `-4~4` / 留空=交回自动解析），写入 ver=2 + checked，`lm_sidecar.write()` 增加 `recommended_weight_clear` 以支持「单值 → 只有范围」时真正删掉旧单值
- 修复（前端）：信息编辑弹窗的「推荐权重」从只读行改为可编辑输入（预填范围或单值，带格式提示），保存时与触发词一起写盘；打开弹窗时实时拉一次该 LoRA 的 sidecar，避免启动时那份 `MPL_LM.info` 缓存过期；批量面板结果行优先显示范围文本；只拿到范围也算「有改动」→ 立即刷新节点行并同步前端缓存；`mplMetadataHasRec` / `mplMergeMetadataFieldStates` 补上范围字段，清单不再反复把范围 LoRA 列为待获取
- 「补全所选信息」也纳入范围判定：新增 `_recommended_weight_differs_from_source()` —— 本地描述里能解析出的权重/范围与已持久化结论不一致（典型是旧版只存单值 `0.5`、作者写的其实是 `0.5~1.5`）时，该 LoRA 算「该重下」而不是「已完成」，勾选后会被重新抓一次；`recommended_weight_stale` 标记随清单下发，「待处理」不再被「已确认/未找到来源」的快捷判定挡掉；`_apply_recommended_weight` 增加 `force`，这类不一致会忽略旧结论强制按来源重解析（只改错的、不会抹掉原本正确的值）
- 统一为「全局值」：推荐权重存在 LoRA 同目录 sidecar，本来就是按文件的。新增 `mplApplyRecommendedWeightEverywhere()`，编辑保存 / 爬取信息拿到范围后，一次同步到所有引用该 LoRA 的副本——各 MA 节点的列表行与文件夹内行、预设里的快照副本、内存 `MPL_LM.info`，然后重绘所有节点列表与侧栏；以前只改被点开的那一条，才会出现「弹窗 0.5~1.5、行还是 0.5~1.4」
- 保存流程改为「先全局同步界面、再落盘」：手输值先本地解析（`mplParseWeightText`，规则与后端 `_parse_weight_input` 一致）并立即上屏，随后 POST 写 sidecar；后端未重启（接口 404）时只弹一次说明，不回滚界面，避免新的 UI 与旧的存储互相打架
- 跨工作流统一：工作流里的 `lora_data_state` 只是「保存那一刻」的快照，会带着旧范围进下一个工作流。新增 `mplSyncRecommendedWeightFromInfo()` / `mplSyncRecommendedWeightAllNodes()`，在 ①LM 信息加载完成后、②每个节点 `onConfigure` 恢复 loraData 之后（`setTimeout 0` 避开加载期）按 sidecar 重新对齐单值/范围/来源；清理快照里的旧范围只在「同版本逻辑且已确认」时才做，避免把正确的手动值误删。这样在 A 工作流改的范围，B 工作流打开时同样是新值
- 清单口径再修（这轮的关键）：`rec_settled` 以前要求「已检查 + ver 对 + 必须拿到值」，结果 ①检查过但确认没有推荐权重的条目每次刷新又变待处理（重复爬），②真正「没检查过」的条目却因为已有单值被当成已完成 → 面板看着像「没几条要处理」。现在 settled 只看「已检查 + ver 对」，值有无交给 stale/空值另行判断；`recommended_weight_available` = 未 settled 或与描述不一致 → 真正把「从没检查过」的都列出来（实测全库 836 个 LoRA：781 条待处理，其中 762 条从未检查过；`krea2` 目录 175 个：120 条待处理）
- 「更新已有信息 / 重新检查来源」这两个强制刷新模式下，推荐权重也一并重解析（`need_rec_fetch` 之前只认版本判定，导致这两个模式刷不出新范围）
- 文案：悬浮工具面板与顶栏 M 菜单里的「设置」改名为「其他设置」（弹窗标题、说明文字、英文 `Other settings` 同步），与 MA 加载器节点自己的「设置」区分开
- 顺带：编辑弹窗打开时单独实时取一次该 LoRA 的 sidecar（`GET /malora/lora/info?name=`），不再吃启动时那份可能过期的 `MPL_LM.info`
- 自检：`node --check` / `py_compile` 通过；权重解析与 sidecar 清除行为用临时文件实测（单值、`0.5~1.5`、`-6~+8`、`0.5-1.5`、非法输入）；范围判定用四组 meta 实测（旧单值+描述范围→需重下、范围一致→不重下、单值一致→不重下、纯范围→不重下）
- 注意：后端有改动，需重启 ComfyUI；纯前端改动 Ctrl+F5 即可

### 模型缺失补全：新增「全部扫描」开关（12/08）

- 默认口径不变：仍然只算真正参与运行的加载器（静音/旁路/没接线/被忽略的不算），不勾选时结果与以前完全一致
- 新增面板底部「全部扫描」复选框（默认不勾）：勾选后把 未加载（行未勾选）、未连线、已忽略（群组忽略 / 行停用）、已静音（含外层子图静音）以及没实例化的子图定义里的模型一起纳入扫描
- 勾选状态写入 `localStorage`（`MA_MISSING_SCAN_ALL`），下次打开面板沿用；切换复选框立即重扫一次
- 实现：`mplCollectCanvasModelRefs(includeMuted, includeAll)` 增加第二参数；`includeAll` 时跳过 `mplNodeLinked` 接线检查、`folder.ignored` 跳过、`mplLoraEnabled` 停用过滤、节点/子图 `mode 2/4` 静音过滤，以及「子图必须已实例化」的限制；面板说明文案随开关切换（勾选时明确写出算进了哪几类）
- 自检：`node --check` 通过（纯前端改动，Ctrl+F5 生效）

### 全部扫描：补齐 WeiLin 等堆叠加载器的停用项（12/08 二修）

- 现象：勾了「全部扫描」，WeiLin LoRA堆里被标成「隐藏」的 LoRA 还是不进列表（用户实测截图）
- 根因：WeiLin 堆的停用项只存在 `temp_lora_str` 里（`hidden: true`），而 `mplLoraEntryFromObject` 里 `mplLoraSlotOn` 无条件把 hidden 过滤掉；`mplWeilinActiveEntries` 也只有单参版本，collect 的两处调用（实时控件 / 序列化补扫）根本没有把 `includeAll` 传下去
- 修复：`mplLoraSlotOn(obj, includeOff)`、`mplLoraEntryFromObject(obj, includeOff)`、`mplLoraStackEntries(value, sink, includeOff)`、`mplWeilinActiveEntries(node, includeOff)` 全链路加开关；collect 的 WeiLin 分支与 `walkNodes` 都传 `includeAll`；条目回传 `off` 标记
- 顺带统一其他加载器的「未启用」判定：新增 `mplWidgetSlotOff(node, widgetName, value)`——
  - rgthree `Power Lora Loader`：动态控件 `lora_N` 的值是 `{on, lora, strength, strengthTwo}`，`on:false` 即停用
  - Comfyroll `CR LoRA Stack` 等：`lora_name_N` 旁边的 `switch_N` 为 `"Off"` 即停用
  - 整块列表（Lora Manager 的 `LORAS` 控件 `{loras:{__value__:[…]}}`、各类 JSON 堆）逐条判断 `active/on/hidden`
  - 默认口径把这些停用项继续排除（结果与以前一致），全部扫描时收进来并带 `off` 标记
- 机制备忘：新增 `docs/LORA_LOADERS.md`，逐条记录 原生 `LoraLoader`、WeiLin、rgthree、Comfyroll、Lora Manager、Easy-Use/ZML 系列、MA 自己的清单存放位置与停用表达，以及改动自检清单
- 自检：`node --check` 通过；把相关函数抽出来跑单测（WeiLin 默认/全部扫描、rgthree `on:false`、Comfyroll `switch=Off`、LoraManager `active:false`、序列化形态），结果符合预期
- 候选搜索：每次渲染生成 `fills` 表（条目 → 本次渲染的候选框）+ `renderList._seq` 序号，旧批按序号退出、在飞的那条搜完回填最新一次渲染的框；重扫（含切「全部扫描」）后新条目立即开搜。并发 12

---

## 1.0.21：种子精度、家族隔离、写入回执与显示刷新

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
