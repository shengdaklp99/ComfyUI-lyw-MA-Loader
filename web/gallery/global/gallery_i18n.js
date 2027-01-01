/**
 * Gallery i18n (default English, follows ComfyUI Locale, MPL_LANG override).
 * Translates gallery UI chrome only; artwork titles/tags/prompts are data and are never touched.
 */
export const GALLERY_I18N_EN = {
  "关闭": "Close",
  "图片源地址": "Source page",
  "在新标签页打开该图片的 Civitai 源地址": "Open this image's Civitai source page in a new tab",
  "缺少图片 ID，无法打开源地址": "Missing image ID; cannot open source page",
  "MA加载器解析": "Parse with MA Loader",
  "打开 lyw-MA-Loader 的「LORA 串导入」并自动解析这些 LoRA": "Open lyw-MA-Loader's LoRA String Import and parse these LoRAs automatically",
  "使用到的模型": "Models used",
  "正在查询模型信息…": "Looking up model info…",
  "未检测到 lyw-MA-Loader 插件（或版本过旧）": "lyw-MA-Loader plugin not detected (or version is too old)",
  "没有查到模型资源信息": "No model resource information found",
  "已安装": "Installed",
  "本地文件：": "Local file: ",
  "取消": "Cancel",
  "取消下载": "Cancel download",
  "重试下载": "Retry download",
  "需要 C站 API Key": "Civitai API Key required",
  "启动下载失败": "Failed to start download",
  "取消中…": "Cancelling…",
  "已取消": "Cancelled",
  "下载失败": "Download failed",
  "未知模型": "Unknown model",
  "在 Civitai 打开该模型原址：": "Open this model on Civitai: ",
  "从 Civitai 下载到本地模型目录": "Download from Civitai to the local models folder",
  "未查到": "Not found",
  "后端没查到该资源的模型版本信息，暂时无法下载": "Backend could not find model version info for this resource; download is unavailable",
  "权重 ": "Weights ",
  "基础模型": "Base model",
  "LoRA 模型": "LoRA model",
  "其他资源": "Other resources",
  "把这张图的工作流交给 lyw-MA-Loader 的「LORA 串导入」自动解析（没有工作流时用 LoRA 串）": "Send this image's workflow to lyw-MA-Loader's LoRA String Import for automatic parsing (falls back to the LoRA string when no workflow exists)",
  "这张图没有工作流 / LoRA 资源可导入": "This image has no workflow or LoRA resources to import",
  "查询模型资源失败：": "Failed to query model resources: ",
  "[Queue] 已安装画廊入队前数据准备钩子": "[Queue] Gallery pre-queue data preparation hook installed",
  "请求失败": "Request failed",
  "C站": "Civitai",
  "P站": "Pixiv",
  "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。": "If this is hard to understand, copy the details to an AI and ask it to explain them in plain language.",
  "网络、代理、DNS、站点限流或站点拦截都可能导致这类失败。": "Network, proxy, DNS, site rate limits, or site blocking can all cause this kind of failure.",
  "如果只在 Gelbooru 失败，当前 IP 质量或站点反爬策略的可能性更高。": "If only Gelbooru fails, your current IP reputation or the site's anti-bot policy is more likely the cause.",
  "稍等一会儿再试，避免连续刷新触发限流。": "Wait a moment before retrying to avoid triggering rate limits.",
  "确认浏览器或代理可以打开对应站点。": "Make sure your browser or proxy can open the site.",
  "如果在用收藏功能，检查 User ID/API Key 是否正确。": "If you use favorites, check that your User ID / API Key are correct.",
  "可能原因": "Possible causes",
  "可以尝试": "Things to try",
  "原始异常详情（给 AI 看）": "Raw error details (for AI)",
  "网络检测失败:": "Network check failed: ",
  "网络检测失败": "Network check failed",
  "浏览器到 ComfyUI 后端的请求失败，或后端网络检测接口异常。": "The browser failed to reach the ComfyUI backend, or the backend network check endpoint failed.",
  "刷新页面后重试。": "Refresh the page and try again.",
  "确认 ComfyUI 后端仍在运行。": "Make sure the ComfyUI backend is still running.",
  "，熔断进入长冷却": ", circuit breaker entered a long cooldown",
  "加载用户认证信息失败:": "Failed to load user credentials: ",
  "保存用户认证信息失败:": "Failed to save user credentials: ",
  "网络错误": "Network error",
  "自动加载暂时停止：网络连续失败，30 秒后会自动重试，或点刷新立即重试": "Auto-load paused after repeated network failures. It will retry in 30 seconds, or click Refresh to retry now",
  "找不到 C 站图片数据，无法收藏": "Civitai image data not found; cannot favorite",
  "收藏操作失败：": "Favorite action failed: ",
  "成功": "Success",
  "已取消收藏": "Removed from favorites",
  "本地收藏已更新，但未能同步到 C 站：": "Local favorites updated, but failed to sync to Civitai: ",
  "C站收藏失败:": "Civitai favorite failed: ",
  "找不到 P站作品数据，无法收藏": "Pixiv artwork data not found; cannot favorite",
  "本地收藏已更新，但未能同步到 Pixiv 云端收藏：": "Local favorites updated, but failed to sync to Pixiv cloud favorites: ",
  "P站收藏失败:": "Pixiv favorite failed: ",
  "已收藏，无需重复操作": "Already favorited",
  "未知错误": "Unknown error",
  "认证": "Authentication",
  "\\n\\n是否打开设置？": "\n\nOpen settings?",
  "添加收藏失败:": "Failed to add favorite: ",
  "收藏请求失败": "Favorite request failed",
  "浏览器请求 ComfyUI 后端失败，或 ComfyUI 后端无法访问目标站点。": "The browser failed to reach the ComfyUI backend, or the backend cannot reach the target site.",
  "检查网络、代理和防火墙。": "Check your network, proxy, and firewall.",
  "取消收藏成功": "Removed from favorites",
  "移除收藏失败:": "Failed to remove favorite: ",
  "取消收藏请求失败": "Remove-favorite request failed",
  "收藏列表读取失败": "Failed to read favorites list",
  "加载收藏列表失败:": "Failed to load favorites list: ",
  "加载语言设置失败:": "Failed to load language setting: ",
  "保存语言设置失败:": "Failed to save language setting: ",
  "P站 (Pixiv)": "Pixiv",
  "C站作者 (username)": "Civitai creator (username)",
  "P站作者名 / ID": "Pixiv artist name / ID",
  "作者名": "Author",
  "按 C站作者(username)筛选": "Filter by Civitai creator (username)",
  "按 P站作者名或作者 ID 筛选": "Filter by Pixiv artist name or ID",
  "按作者筛选：填 Danbooru / Gelbooru 的作者 tag 名": "Filter by author: enter a Danbooru / Gelbooru artist tag",
  "NSFW 模糊：已开启（点击关闭）": "NSFW blur: on (click to turn off)",
  "NSFW 模糊：已关闭（点击开启）": "NSFW blur: off (click to turn on)",
  "中文": "中文",
  "NSFW 模糊": "NSFW blur",
  "仅对 NSFW 分级（可疑、露骨等）的卡片模糊；普通、敏感、安全、全年龄卡片保持清晰。用面板设置按钮左侧的眼睛按钮随时开关；关闭模糊后即恢复原图。": "Only blur cards rated NSFW (questionable, explicit, etc.); general, sensitive, safe, and all-ages cards stay clear. Toggle anytime with the eye button next to the panel Settings button; turning blur off restores the original image.",
  "默认首次模糊": "Blur on first load",
  "新用户默认开启。开启后，刷新浏览器或重启 ComfyUI 时，节点卡片默认开启 NSFW 模糊；关闭则按最后一次的开关状态恢复。": "On by default for new users. When enabled, NSFW blur starts on after refreshing the browser or restarting ComfyUI; when disabled, the last toggle state is restored.",
  "预加载": "Preload",
  "每批加载张数（首屏）：": "Images per batch (first screen):",
  "后台预热张数：": "Background prewarm count:",
  "（0=关闭预热；新图越多建议越大）": "(0 = disable prewarm; use a larger value when there are many new images)",
  "图片并发数：": "Image concurrency:",
  "（建议 16~32，改后需等当前图片请求结束）": "(16–32 recommended; takes effect after current image requests finish)",
  "取图尺寸(px)：": "Image fetch size (px):",
  "（所有站源统一：下载缩略图的像素宽度，不是网格格子大小；越大越清晰越慢，默认 200，改后新加载的图生效）": "(Shared by all sources: pixel width of downloaded thumbnails, not grid cell size. Larger is sharper but slower; default 200. Applies to newly loaded images.)",
  "历史缓存张数：": "History cache count:",
  "（各站各存多少条历史，默认 100）": "(History entries kept per source; default 100)",
  "工作流缓存张数：": "Workflow cache count:",
  "（各站工作流模式列表页可缓存多少张，默认 500）": "(Images cached per source in Workflow mode; default 500)",
  "收藏夹缓存张数：": "Favorites cache count:",
  "（各站收藏夹列表页可缓存多少张，默认 500）": "(Images cached per source in Favorites mode; default 500)",
  "普通卡片缓存张数：": "Regular card cache count:",
  "（各站普通列表含作者筛选可缓存多少张，默认 2000）": "(Images cached per source for regular lists and author filters; default 2000)",
  "每站缩略图张数上限：": "Thumbnail limit per source:",
  "（C/D/G/P + other 各站独立，默认 1500 张/站）": "(C/D/G/P + other are tracked independently; default 1500 per source)",
  "全部缩略图总容量兜底(MB)：": "Total thumbnail capacity cap (MB):",
  "（磁盘总量超过后按最旧优先淘汰，默认 500 MB）": "(Oldest thumbnails are evicted when the disk limit is exceeded; default 500 MB)",
  "缩略图有效期(小时)：": "Thumbnail TTL (hours):",
  "（超过后重新取图，默认 24 小时）": "(Refetched after expiry; default 24 hours)",
  "每站大图张数上限：": "Large image limit per source:",
  "（C/D/G/P + other 各站独立，默认 200 张/站）": "(C/D/G/P + other are tracked independently; default 200 per source)",
  "全部大图总容量上限(MB)：": "Total large image capacity cap (MB):",
  "（超过后按最旧优先淘汰，默认 500 MB）": "(Oldest images are evicted when the limit is exceeded; default 500 MB)",
  "大图有效期(小时)：": "Large image TTL (hours):",
  "（超过后重新取图，默认 72 小时）": "(Refetched after expiry; default 72 hours)",
  "内存 blob 常驻上限(张)：": "In-memory blob cache limit (images):",
  "（切工作流零等待的内存层，超限回收最旧，默认 1500 张）": "(Zero-wait memory cache for workflow switching; oldest are evicted when exceeded; default 1500 images)",
  "浏览器图片缓存有效期(小时)：": "Browser image cache TTL (hours):",
  "（Cache API 仅按有效期清理，不按张数限制，默认 24 小时）": "(Cache API cleans by TTL only, not by count; default 24 hours)",
  "缓存": "Cache",
  "列表 / 历史缓存张数": "List / history cache count",
  "所有站源统一设置，各站单独计数、互不挤占": "Shared setting for all sources; each source counts independently without evicting others",
  "后台缩略图缓存": "Backend thumbnail cache",
  "所有站源共用同一套缩略图磁盘缓存（与放大镜大图缓存分开）": "All sources share one thumbnail disk cache (separate from the lightbox large image cache)",
  "放大镜大图缓存": "Lightbox large image cache",
  "点击卡片放大镜查看大图时专用，独立磁盘目录前缀，与缩略图分开计数 / 容量 / 有效期": "Used only when opening the lightbox; separate disk prefix, count, capacity, and TTL from thumbnails",
  "浏览器端图片缓存": "Browser image cache",
  "浏览器内存 / Cache API 层的图片缓存": "Image cache in browser memory / Cache API",
  "滚动前瞻张数：": "Scroll lookahead images:",
  "（滚到某张时提前下载后面 N 张，0=关闭）": "(Prefetch the next N images when scrolling to a card; 0 = off)",
  "预加载触发距离(px)：": "Preload trigger distance (px):",
  "（越大越早开始加载图片，越占带宽；按张数模式下无效）": "(Larger starts loading earlier and uses more bandwidth; ignored in count mode)",
  "触发方式：": "Trigger mode:",
  "按距离(px)": "By distance (px)",
  "按张数(滚过第M张)": "By count (after image M)",
  "滚过第几张触发：": "Trigger after image:",
  "（滚动进入视口的图累计到第 M 张后，才开始提前下载后面 N 张）": "(Start prefetching the next N images after M images have scrolled into view)",
  "G站防重复：": "Gelbooru deduplication:",
  "关闭（可使用2个tag）": "Off (up to 2 tags)",
  "开启（限1个tag）": "On (1 tag max)",
  "开启·已配密钥（多tag可用）": "On with API key (multiple tags allowed)",
  "启用全局日志：": "Enable global logging:",
  "C站 · 收藏同步与 API": "Civitai · Favorites sync and API",
  "同步中…": "Syncing…",
  "同步失败": "Sync failed",
  "已同步 +": "Synced +",
  "立即同步": "Sync now",
  "同步 C 站个人收藏": "Sync Civitai favorites",
  "粘贴 Civitai API Key": "Paste Civitai API Key",
  "保存": "Save",
  "同步的 C 站收藏夹": "Civitai favorites collection to sync",
  "默认自动：优先用名为「图片收藏」的那个，没有就用第一个。": "Auto by default: prefer the collection named \"图片收藏\", otherwise use the first one.",
  "立刻和 C 站收藏夹对一次账": "Sync with Civitai favorites now",
  "上传本地收藏": "Upload local favorites",
  "把画廊里还没进 C 站收藏夹的图片上传上去": "Upload images from the gallery that are not in the Civitai favorites yet",
  "已保存 Key（留空则沿用，重新粘贴可覆盖）": "API Key saved (leave blank to keep it; paste a new key to replace)",
  "尚未保存 Key：在 civitai.com 账户设置的 API Keys 里生成": "No API Key saved yet: create one in your civitai.com account settings under API Keys",
  "自动（当前：": "Auto (current: ",
  "无": "None",
  "上传本地收藏（": "Upload local favorites (",
  " 张）": " images)",
  "本地收藏已全部上传": "All local favorites uploaded",
  "保存中…": "Saving…",
  "请先保存 Civitai API Key": "Save a Civitai API Key first",
  "已开启同步": "Sync enabled",
  "已关闭同步": "Sync disabled",
  "保存失败：": "Save failed: ",
  "请先粘贴 API Key": "Paste an API Key first",
  "API Key 已保存": "API Key saved",
  "已保存": "Saved",
  "同步失败：": "Sync failed: ",
  "同步完成 +": "Sync complete +",
  "已上传 ": "Uploaded ",
  " 张": "",
  "，跳过 ": ", skipped ",
  "，失败 ": ", failed ",
  "上传失败：": "Upload failed: ",
  "同步规则：① 点 ★ = 收藏到本地 + C站；② 打开「图片收藏」或点「立即同步」拉取 C站收藏夹；③ 只会对账已关联 C站的图。": "Sync rules: ① Click ★ = save locally + on Civitai; ② Open the Civitai favorites page or click Sync now to pull Civitai favorites; ③ Only images linked to Civitai are reconciled.",
  "P站 · Pixiv (aitag.win)": "Pixiv (aitag.win)",
  "数据源：aitag.win 的 Pixiv AI 作品聚合（非 pixiv 官方接口）。图床与 Pixiv 原图由本机后端经系统代理取图，原图加载失败会自动回退图床预览。P站收藏可通过下方一键 Pixiv 授权登录同步到官方云端收藏；未授权时保存在本地（pixiv_favorites.json）。": "Data source: aitag.win Pixiv AI artwork aggregation (not the official Pixiv API). Images and Pixiv originals are fetched by the local backend through the system proxy; failed originals fall back to the image host preview. Pixiv favorites can sync to official cloud favorites via one-click Pixiv authorization below; without authorization they stay local (pixiv_favorites.json).",
  "Pixiv 云端收藏（官方收藏夹）": "Pixiv cloud favorites (official)",
  "点击「一键授权登录 Pixiv」会用默认浏览器打开 Pixiv 授权页，在浏览器里点一次授权即可自动保存令牌，之后无需再填。授权后：点 ★ 收藏/取消会同步写入 Pixiv 官方收藏；「立即同步」可把云端收藏与本地收藏双向对齐。令牌仅保存在本机后端 settings.json。": "Click \"Authorize with Pixiv\" to open the Pixiv authorization page in your default browser. Approve once and the token is saved automatically. After authorization, ★ favorites/unfavorites sync to official Pixiv favorites, and Sync now reconciles cloud and local favorites both ways. The token is stored only in the local backend settings.json.",
  "一键授权登录 Pixiv": "Authorize with Pixiv",
  "刷新状态": "Refresh status",
  "退出授权": "Sign out",
  "收藏可见性：": "Favorite visibility:",
  "公开（默认）": "Public (default)",
  "私密（不公开到个人主页）": "Private (hidden from profile)",
  "状态：正在检测 Pixiv 授权状态...": "Status: checking Pixiv authorization...",
  "点此手动打开 Pixiv 授权页": "Open the Pixiv authorization page manually",
  "粘贴浏览器地址栏里的回调地址或 code": "Paste the callback URL or code from the browser address bar",
  "提交": "Submit",
  "授权没有自动完成？手动粘贴回调地址 / 授权码": "Authorization didn't finish automatically? Paste the callback URL / code manually",
  " · 官方授权": " · Official authorization",
  "重新授权登录": "Reauthorize",
  "状态：已打开 Pixiv 授权页，等待浏览器完成授权...": "Status: opened the Pixiv authorization page; waiting for browser approval...",
  "状态：Pixiv 授权异常：": "Status: Pixiv authorization error: ",
  "登录态无效，请重新授权": "Invalid login state; please reauthorize",
  "状态：尚未授权 Pixiv 云端收藏": "Status: Pixiv cloud favorites not authorized",
  "状态：读取 Pixiv 授权状态失败：": "Status: failed to read Pixiv authorization status: ",
  "Pixiv 授权成功，已开启云端收藏同步": "Pixiv authorized; cloud favorites sync enabled",
  "状态：等待授权超时，请重新点击「一键授权登录 Pixiv」；若浏览器已授权，可展开下方手动粘贴回调地址": "Status: authorization timed out. Click Authorize with Pixiv again; if the browser already approved, expand below to paste the callback URL manually.",
  "状态：正在启动 Pixiv 授权登录...": "Status: starting Pixiv authorization...",
  "状态：启动授权失败：": "Status: failed to start authorization: ",
  "启动 Pixiv 授权失败：": "Failed to start Pixiv authorization: ",
  "状态：已用默认浏览器打开 Pixiv 授权页，请在浏览器中完成登录并授权...": "Status: opened the Pixiv authorization page in your default browser; please sign in and authorize there...",
  "状态：未能自动拉起默认浏览器，请点击下方链接打开 Pixiv 授权页...": "Status: could not open the default browser automatically. Click the link below to open the Pixiv authorization page...",
  "退出 Pixiv 授权？退出后收藏不再同步到 Pixiv 云端，本地收藏保留。": "Sign out of Pixiv? Favorites will stop syncing to Pixiv cloud; local favorites are kept.",
  "已退出 Pixiv 授权（本地收藏保留）": "Signed out of Pixiv (local favorites kept)",
  "退出授权失败：": "Sign-out failed: ",
  "保存收藏可见性失败：": "Failed to save favorite visibility: ",
  "已设为私密收藏": "Favorites set to private",
  "已设为公开收藏": "Favorites set to public",
  "请粘贴回调地址或授权码": "Please paste the callback URL or authorization code",
  "状态：正在用回调地址换取 Pixiv 令牌...": "Status: exchanging the callback URL for a Pixiv token...",
  "状态：授权码兑换失败：": "Status: authorization code exchange failed: ",
  "Pixiv 授权码兑换失败：": "Pixiv authorization code exchange failed: ",
  "Pixiv 授权成功": "Pixiv authorization succeeded",
  "状态：正在同步 Pixiv 云收藏与本地收藏...": "Status: syncing Pixiv cloud favorites with local favorites...",
  "状态：同步失败：": "Status: sync failed: ",
  "Pixiv 云端收藏同步失败：": "Pixiv cloud favorites sync failed: ",
  "状态：": "Status: ",
  "Pixiv 云端收藏同步完成：": "Pixiv cloud favorites sync complete: ",
  "缓存说明：列表走后端 10 分钟内存缓存 + 浏览器 24h 列表缓存（点刷新会强制回源）；作品详情 / 提示词缓存 30 分钟；缩略图 200px WebP 落盘共享缓存。": "Cache notes: lists use a 10-minute backend memory cache + 24-hour browser list cache (Refresh forces a reload); artwork details / prompts are cached for 30 minutes; thumbnails use a shared 200px WebP disk cache.",
  "功能": "Features",
  "站源": "Source",
  "保存认证信息失败": "Failed to save credentials",
  "结束时间不能早于开始时间。": "End time cannot be earlier than start time.",
  "起始页码必须是大于0的整数。": "Starting page must be an integer greater than 0.",
  "加载UI设置失败:": "Failed to load UI settings: ",
  "保存UI设置失败:": "Failed to save UI settings: ",
  "加载黑名单失败:": "Failed to load blacklist: ",
  "保存黑名单失败:": "Failed to save blacklist: ",
  "加载提示词过滤设置失败:": "Failed to load prompt filter settings: ",
  "保存提示词过滤设置失败:": "Failed to save prompt filter settings: ",
  "无法连接 P站 后端接口": "Cannot connect to the Pixiv backend API",
  "P站请求失败": "Pixiv request failed",
  "缺少作品 ID": "Missing artwork ID",
  "详情为空": "Details are empty",
  "网络错误已隐藏: 网络连接失败 - 无法连接到Danbooru服务器，请检查网络连接": "Network error hidden: connection failed — cannot reach the Danbooru server; check your network",
  "网络连接失败": "Network connection failed",
  "网络不稳定": "Network unstable",
  "开启去重时仅支持 1 个 tag（游标占用名额），其余 tag 将被忽略；如需多 tag 请配置密钥后选“开启·已配密钥”": "Deduplication only supports 1 tag (the cursor takes the slot); remaining tags are ignored. For multiple tags, configure an API key and choose \"On with API key\"",
  "搜索只考虑前两个tag，第三个及后续tag将被忽略": "Search only uses the first two tags; the third and later tags are ignored",
  "响应解析失败": "Failed to parse response",
  "后端可能返回了非 JSON 错误页、半截响应，或请求被代理/站点中间层改写。": "The backend may have returned a non-JSON error page, a truncated response, or the request was rewritten by a proxy or site middleware.",
  "刷新后重试。": "Refresh and try again.",
  "如果持续出现，请查看 ComfyUI 控制台日志。": "If this keeps happening, check the ComfyUI console log.",
  "这一批没取到": "No images in this batch",
  "没有更多了": "No more results",
  "图库请求失败": "Gallery request failed",
  "浏览器请求 ComfyUI 后端失败，或前端处理响应时出现异常。": "The browser failed to reach the ComfyUI backend, or the frontend failed while processing the response.",
  "查看浏览器控制台和 ComfyUI 控制台日志。": "Check the browser console and ComfyUI console logs.",
  "[fetchAndRender] 加载失败，保留已有内容:": "[fetchAndRender] Load failed; keeping existing content: ",
  "加载失败": "Failed to load",
  "已从服务器获取原始标签，请再次点击重置。": "Original tags fetched from the server; click Reset again.",
  "未能获取原始标签，请检查网络或稍后重试。": "Could not fetch original tags; check your network or try again later.",
  "这张图没有可用的图片地址": "This image has no usable image URL",
  "大图加载失败": "Failed to load large image",
  "提示词": "Prompt",
  "该作品未附带可解析的提示词": "This artwork has no parseable prompt",
  "复制标签": "Copy tags",
  "已复制": "Copied",
  "复制提示词": "Copy prompt",
  "复制 P站作品的正向提示词": "Copy the positive prompt of this Pixiv artwork",
  "打开图片源地址": "Open source page",
  "按作者筛选": "Filter by author",
  "这张图没有作者标签": "This image has no artist tag",
  "查看大图": "View large image",
  "button[aria-label=\"新建空白工作流\"]": "button[aria-label=\"New blank workflow\"]",
  "查找模型": "Find models",
  "在新工作流中打开 ComfyUI 工作流": "Open ComfyUI workflow in a new workflow",
  "已在新工作流中打开": "Opened in a new workflow",
  "当前 ComfyUI 不支持直接载入工作流": "This ComfyUI version cannot load workflows directly",
  "该工作流数据格式不正确": "Invalid workflow data format",
  "载入工作流失败: ": "Failed to load workflow: ",
  "MA加载器解析：把这张图的工作流交给 lyw-MA-Loader 的「LORA 串导入」自动解析 LoRA": "Parse with MA Loader: send this image's workflow to lyw-MA-Loader's LoRA String Import to parse LoRAs automatically",
  "打开 MA加载器解析 失败: ": "Failed to open MA Loader parsing: ",
  "获取 P站作品详情失败：": "Failed to get Pixiv artwork details: ",
  "该作品没有可用的 ComfyUI 工作流数据": "This artwork has no usable ComfyUI workflow data",
  "当前 ComfyUI 不支持载入画布工作流": "This ComfyUI version cannot load canvas workflows",
  "当前 ComfyUI 不支持直接载入 API 工作流": "This ComfyUI version cannot load API workflows directly",
  "MA加载器解析：把作品的工作流（和左上角工作流按钮同一份）交给 lyw-MA-Loader 自动解析 LoRA": "Parse with MA Loader: send the artwork's workflow (same as the top-left workflow button) to lyw-MA-Loader to parse LoRAs automatically",
  "该作品的工作流/提示词里没有 LoRA 信息": "No LoRA information found in this artwork's workflow/prompt",
  "清空作者筛选": "Clear author filter",
  "默认排序": "Default sorting",
  "排行榜": "Rankings",
  "热度": "Popularity",
  "收藏数": "Favorites",
  "最新": "Newest",
  "评分": "Score",
  "最近更新": "Recently updated",
  "随机": "Random",
  "所有时间": "All time",
  "今天": "Today",
  "最近一周": "Last week",
  "最近一月": "Last month",
  "最近一年": "Last year",
  "排序：按热度 / 收藏数 / 最新等重排（站点相关语法，不写进搜索框）": "Sort: reorder by popularity / favorites / newest (site-specific syntax, not added to the search box)",
  "时间：只看最近一段时间（等价于在筛选里设定起始时间）": "Time: only show recent items (equivalent to setting a start time in filters)",
  "收藏夹模式下不启用时间筛选": "Time filter is not available in favorites mode",
  "作者查询时不启用时间筛选": "Time filter is not available in author search",
  "收藏夹模式下不启用分级筛选": "Rating filter is not available in favorites mode",
  "作者查询时不启用分级筛选": "Rating filter is not available in author search",
  "全部": "All",
  "安全": "Safe",
  "限制": "Restricted",
  "最多反应": "Most reactions",
  "最多收藏": "Most favorited",
  "最多评论": "Most commented",
  "最新发布": "Newest",
  "无-NONE": "NONE",
  "无人-NO HUMANS": "NO HUMANS",
  "男人-MAN": "MAN",
  "女人-WOMAN": "WOMAN",
  "老人-OLD": "OLD",
  "Q版-CHIBI": "CHIBI",
  "服装-CLOTHING": "CLOTHING",
  "汉服-CHINESE CLOTHES": "CHINESE CLOTHES",
  "盔甲-ARMOR": "ARMOR",
  "翅膀-WINGS": "WINGS",
  "怪物-MONSTER": "MONSTER",
  "巨物-GIANT": "GIANT",
  "机器人-ROBOT": "ROBOT",
  "动物-ANIMAL": "ANIMAL",
  "猫-CAT": "CAT",
  "狗-DOG": "DOG",
  "龙-DRAGON": "DRAGON",
  "静物-STILL LIFE": "STILL LIFE",
  "食物-FOOD": "FOOD",
  "武器-WEAPON": "WEAPON",
  "车辆聚焦-VEHICLE FOCUS": "VEHICLE FOCUS",
  "火车-TRAIN": "TRAIN",
  "船-SHIP": "SHIP",
  "户外-OUTDOORS": "OUTDOORS",
  "城市-CITY": "CITY",
  "建筑-BUILDING": "BUILDING",
  "房子-HOUSE": "HOUSE",
  "古建-EAST ASIAN ARCHITECTURE": "EAST ASIAN ARCHITECTURE",
  "城堡-CASTLE": "CASTLE",
  "霓虹灯-NEON LIGHTS": "NEON LIGHTS",
  "风景-SCENERY": "SCENERY",
  "水-WATER": "WATER",
  "火-FIRE": "FIRE",
  "雨-RAIN": "RAIN",
  "雪-SNOW": "SNOW",
  "闪电-LIGHTNING": "LIGHTNING",
  "雾气-FOG": "FOG",
  "恐怖主题-HORROR": "HORROR",
  "英文文本-ENGLISH TEXT": "ENGLISH TEXT",
  "摄影-PHOTOGRAPHY": "PHOTOGRAPHY",
  "现实-REALISTIC": "REALISTIC",
  "动漫-ANIME": "ANIME",
  "幻想-FANTASY": "FANTASY",
  "科幻-SCIENCE FICTION": "SCIENCE FICTION",
  "剪影-SILHOUETTE": "SILHOUETTE",
  "灰度-GREYSCALE": "GREYSCALE",
  "仅看提示词": "Prompt only",
  "不过滤提示词": "No prompt filter",
  "提示词过滤：仅看提示词 / 不过滤提示词": "Prompt filter: prompt only / no prompt filter",
  "无转换": "No conversion",
  "转为 Anima 格式": "Convert to Anima format",
  "转为光辉格式": "Convert to Illustrious format",
  "无画师": "No artists",
  "张": " images",
  "点击展开合集": "Click to expand collection",
  "返回封面": "Back to cover",
  "格式：无转换（保留原始提示词）；转为 Anima 格式（NAI/光辉/小马 → Anima）；转为光辉格式（NAI/Anima/小马 → 光辉）；无画师（去除提示词里的画师）": "Format: No conversion (keep original prompt); Convert to Anima format (NAI / Illustrious / Pony → Anima); Convert to Illustrious format (NAI / Anima / Pony → Illustrious); No artists (remove artist tags)",
  "搜索 Civitai 图片，如 1girl, landscape": "Search Civitai images, e.g. 1girl, landscape",
  "清空搜索": "Clear search",
  "工作流": "Workflow",
  "只显示带可加载工作流的图片（服务端筛选）": "Show only images with loadable workflows (server-side filter)",
  "月榜排行": "Monthly ranking",
  "全年龄": "All ages",
  "全部时间": "All time",
  "更早（历史归档）": "Earlier (archive)",
  "本月排行": "This month",
  "更早月份": "Earlier months",
  "P站排序：最新发布 / 月榜排行": "Pixiv sorting: newest / monthly ranking",
  "P站时间范围": "Pixiv time range",
  "月榜时间范围（本月 / 历史月份 / 更早）": "Monthly ranking range (this month / past months / earlier)",
  "最新作品时间范围（全部 / 今年 / 本季度 / 更早）": "Newest artworks range (all / this year / this quarter / earlier)",
  "P站分级筛选：全部 / 全年龄 / R-18": "Pixiv rating filter: all / all ages / R-18",
  "只显示带可加载工作流的作品（P站 AI_type=ComfyUI）": "Show only artworks with loadable workflows (Pixiv AI_type=ComfyUI)",
  "搜索 P站作品：标签 / 标题 / 作者，如 崩坏星穹铁道 或 CreamChoco": "Search Pixiv artworks by tag / title / artist, e.g. Honkai: Star Rail or CreamChoco",
  "历史记录缺少图片数据": "History record is missing image data",
  "找不到选择数据控件": "Selection data control not found",
  "历史": "History",
  "显示当前选中的图片（点击跳转）": "Show the currently selected image (click to jump)",
  "显示当前选中的图片": "Show the currently selected image",
  "图库初始化失败，请检查控制台日志。": "Gallery initialization failed; check the console log.",
  "全部 (All)": "All",
  "安全 (PG+PG13)": "Safe (PG+PG13)",
  "限制 (R+X+XXX)": "Restricted (R+X+XXX)",
  "最多反应 (Most Reactions)": "Most Reactions",
  "最多收藏 (Most Collected)": "Most Collected",
  "最多评论 (Most Comments)": "Most Comments",
  "最新发布 (Newest)": "Newest",
  "所有时间 (AllTime)": "All Time",
  "最近一年 (Year)": "Last Year",
  "最近一月 (Month)": "Last Month",
  "最近一周 (Week)": "Last Week",
  "今天 (Day)": "Today",
  "恐怖主题-HORROR (THEME)": "HORROR (THEME)",
  "点击使用：\\n查找: ": "Click to use:\nFind: ",
  "\\n替换为: ": "\nReplace with: ",
  "点击反向使用：\\n查找: ": "Click to reverse:\nFind: ",
  "CivitaiGallery: 加载下一页失败:": "CivitaiGallery: failed to load next page: ",
  "从 Civitai 账户拉取图片收藏，合并到本地收藏（只增不删）": "Pull image favorites from your Civitai account and merge them into local favorites (add-only)",
  "☁ 同步中…": "☁ Syncing…",
  "☁ 同步失败": "☁ Sync failed",
  "☁ 已同步 +": "☁ Synced +",
  "☁ 同步C站收藏": "☁ Sync Civitai favorites",
  "正向提示词": "Positive prompt",
  "反向提示词": "Negative prompt",
  "图片": "Image",
  "信息": "Info",
  "lyw-C 站图片画廊": "lyw-Civitai Gallery",
  "[SuperGallery] C站面板接管失败:": "[SuperGallery] Failed to attach Civitai panel: ",
  "分级": "Rating",
  "排序": "Sort",
  "时间": "Time",
  "底模": "Base model",
  "标签": "Tags",
  "无提示词": "No prompt",
  "显示视频": "Show videos",
  "图片收藏": "Image favorites",
  "开启后与 C 站的图片收藏夹保持同步": "Keep favorites in sync with your Civitai collection when enabled",
  "CivitaiGallery: 保存同步开关失败": "CivitaiGallery: failed to save sync toggle",
  "CivitaiGallery: 保存 API Key 失败": "CivitaiGallery: failed to save API Key",
  "CivitaiGallery: 保存收藏夹选择失败": "CivitaiGallery: failed to save collection selection",
  " 张到 C 站": " to Civitai",
  " 张已失效的": " expired",
  "上传中…": "Uploading…",
  "同步规则：": "Sync rules:",
  "① 点 ★ = 收藏到本地 + C 站；取消 ★ = 两边都移出。": "① Click ★ = favorite locally + on Civitai; unstar = remove from both.",
  "② 打开「图片收藏」页或点「立即同步」：拉取 C 站收藏夹，C 站新加的补到本地，C 站移出的本地也删。": "② Open Image favorites or click Sync now: pulls the Civitai collection; new Civitai favorites are added locally, removed ones are deleted locally.",
  "③ 只对账「已关联 C 站」的图：开启同步之前收藏在本地的图，上传之前不会被同步删除。": "③ Only images linked to Civitai are reconciled: local favorites from before sync was enabled are not deleted by sync before upload.",
  "10~60；每次拉取的条数": "10–60; images fetched per request",
  "0=关闭预热；新图越多建议越大": "0 = disable prewarm; use a larger value when there are many new images",
  "2~64，建议 16~32": "2–64; 16–32 recommended",
  "所有站源统一：下载缩略图的像素宽度；越大越清晰越慢，默认 200": "Shared by all sources: pixel width of downloaded thumbnails; larger is sharper but slower; default 200",
  "滚到某张时提前下载后面 N 张，0=关闭": "Prefetch the next N images when scrolling to a card; 0 = off",
  "越大越早开始加载图片，越占带宽；按张数模式下无效": "Larger starts loading earlier and uses more bandwidth; ignored in count mode",
  "滚动进入视口的图累计到第 M 张后，才开始提前下载后面 N 张": "Start prefetching the next N images after M images have scrolled into view",
  "缓存张数（所有站源统一设置，各站单独计数、互不挤占）": "Cache counts (shared setting for all sources; each source counts independently without evicting others)",
  "各站各存多少条历史，默认 100": "History entries kept per source; default 100",
  "各站工作流列表页缓存多少张，默认 500": "Images cached per source in Workflow mode; default 500",
  "各站收藏夹列表页缓存多少张，默认 500": "Images cached per source in Favorites mode; default 500",
  "各站普通列表（含作者）缓存多少张，默认 2000": "Images cached per source for regular lists (including authors); default 2000",
  "后台缩略图缓存（所有站源共用同一套磁盘缓存）": "Backend thumbnail cache (one shared disk cache for all sources)",
  "C/D/G/P + other 各站独立，默认 1500 张/站": "C/D/G/P + other tracked independently; default 1500 per source",
  "超过后按最旧优先淘汰，默认 500 MB": "Oldest are evicted when exceeded; default 500 MB",
  "超过后重新取图，默认 24 小时": "Refetched after expiry; default 24 hours",
  "放大镜大图缓存（查看大图专用的独立磁盘缓存，与缩略图分开计数/容量/有效期）": "Lightbox large image cache (separate disk cache for large views; independent count/capacity/TTL from thumbnails)",
  "C/D/G/P + other 各站独立，默认 200 张/站": "C/D/G/P + other tracked independently; default 200 per source",
  "超过后重新取图，默认 72 小时": "Refetched after expiry; default 72 hours",
  "切工作流零等待的内存层，超限回收最旧，默认 1500 张": "Zero-wait memory cache for workflow switching; oldest are evicted when exceeded; default 1500 images",
  "Cache API 仅按有效期清理，不按张数限制，默认 24 小时": "Cache API cleans by TTL only, not by count; default 24 hours",
  "已保存本地；后端未生效（需重启 ComfyUI）：": "Saved locally; backend not applied yet (restart ComfyUI required): ",
  "C 站暂无此分区的设置。": "No settings in this section for Civitai.",
  "通用": "General",
  "用户": "Account",
  "内容": "Content",
  "界面": "Interface",
  "C站设置": "Civitai settings",
  "所有": "All",
  "找不到画廊节点": "Gallery node not found",
  "作者搜索：此项已锁定（按无限制请求）": "Author search: this option is locked (requested unrestricted)",
  "刷新": "Refresh",
  "只显示带可加载工作流的图片（服务端筛选，自动铺满网格）": "Show only images with loadable workflows (server-side filter; auto-fills the grid)",
  "多重筛选：开启后「图片收藏」「工作流」「作者」可同时生效；关闭则三选一互斥": "Multi-filter: when on, Image favorites, Workflow, and Author can all apply at once; when off they are mutually exclusive",
  "多重筛选✓": "Multi-filter ✓",
  "多重筛选": "Multi-filter",
  "历史：这个节点跑工作流时加载过的图（最多 100 条）": "History: images loaded by this node when running workflows (up to 100, newest first)",
  "选择收藏标签": "Select favorite tags",
  "标签匹配方式：任一 / 全部": "Tag matching: any / all",
  "清除标签筛选": "Clear tag filter",
  "收藏标签": "Favorite tags",
  "匹配": "Match",
  "编辑标签 (": "Edit tags (",
  "输入标签后回车": "Type a tag and press Enter",
  "清除筛选": "Clear filters",
  "选择标签": "Select tags",
  "加载中…": "Loading…",
  "复制": "Copy",
  "负向提示词": "Negative prompt",
  "CivitaiGallery: 读取 C 站设置失败": "CivitaiGallery: failed to read Civitai settings",
  "请先在下方保存 Civitai API Key": "Save a Civitai API Key below first",
  "保存失败（": "Save failed (",
  "D站": "Danbooru",
  "滚过第几张": "After image #",
  "当前页": "Current page",
  "历史：这个节点运行工作流时加载过的图（按时间倒序，最多 100 条）": "History: images loaded by this node when running workflows (newest first, up to 100)",
  "点击设为当前图": "Click to set as current image",
  "还没有记录。跑一次工作流后，这里会按时间倒序列出这个节点加载过的图（最多 100 条）。": "No history yet. Run a workflow once and images loaded by this node will appear here in reverse chronological order (up to 100).",
  "读取中…": "Loading…",
  "没有结果": "No results",
  "最多下载": "Most downloaded",
  "最旧": "Oldest",
  "一天": "1 day",
  "一周": "1 week",
  "近一周": "Past week",
  "一月": "1 month",
  "近一月": "Past month",
  "一年": "1 year",
  "软色情": "Questionable",
  "无限制": "Explicit",
  "色情": "NSFW",
  "Tags (最多2个, 例如: 1girl, blue_eyes) - 第三个及后续tag将被忽略...": "Tags (Max 2, e.g., 1girl, blue_eyes) - Third and subsequent tags will be ignored...",
  "类别": "Categories",
  "格式": "Formatting",
  "选择图片和标签来源站点": "Select image and tag source",
  "当前来源不支持收藏夹功能": "Favorites are not supported for this source",
  "全部内容": "All content",
  "Gelbooru: Display all site content，开启后显示更多边缘内容": "Gelbooru: Display all site content, enabling more fringe results",
  "普通": "General",
  "敏感": "Sensitive",
  "可疑": "Questionable",
  "露骨": "Explicit",
  "画师": "Artist",
  "版权": "Copyright",
  "角色": "Character",
  "元数据": "Meta",
  "_ -> 空格": "_ -> space",
  "设置": "Settings",
  "语言": "Language",
  "黑名单": "Blacklist",
  "下载原图": "Download Original",
  "收藏": "Favorite",
  "取消收藏": "Unfavorite",
  "收藏夹": "Favorites",
  "用户认证": "User Authentication",
  "用户名": "Username",
  "请输入您的Danbooru用户名和API Key来使用收藏功能": "Please enter your Danbooru username and API Key to use favorite features",
  "输入您的Danbooru用户名": "Enter your Danbooru username",
  "输入您的API Key": "Enter your API Key",
  "Gelbooru API 需要 User ID 和 API Key；可在 Gelbooru 账户选项中获取": "Gelbooru API requires User ID and API Key; get them from Gelbooru account options",
  "输入 Gelbooru User ID": "Enter Gelbooru User ID",
  "输入 Gelbooru API Key": "Enter Gelbooru API Key",
  "请先在设置中配置用户名和API Key": "Please configure username and API Key in settings first",
  "如何获取API Key？": "How to get API Key?",
  "点击查看如何获取Danbooru API Key和用户名": "Click to see how to get Danbooru API Key and username",
  "语言设置": "Language Settings",
  "黑名单设置": "Blacklist Settings",
  "提示词过滤设置": "Prompt Filter Settings",
  "启用提示词过滤": "Enable Prompt Filter",
  "从输出的提示词中移除指定的标签，每行一个标签": "Remove specified tags from output prompts, one tag per line",
  "输入要过滤的标签，每行一个...\n例如：\nwatermark\nsample_watermark\nweibo_username": "Enter tags to filter, one per line...\nExample:\nwatermark\nsample_watermark\nweibo_username",
  "界面设置": "UI Settings",
  "自动补全设置": "Autocomplete Settings",
  "启用自动补全": "Enable Autocomplete",
  "在输入标签时显示建议": "Show suggestions while typing tags",
  "最大补全数量": "Max Results",
  "悬浮提示设置": "Tooltip Settings",
  "启用悬浮提示": "Enable Tooltip",
  "鼠标悬停在图片上时显示详细信息": "Show details when hovering over an image",
  "加载中...": "Loading...",
  "未找到结果": "No results found.",
  "每行一个标签，这些标签的图片将被过滤掉": "Each line contains one tag, images with these tags will be filtered out",
  "输入要屏蔽的标签，每行一个...\n例如：\nloli\nshota\nexplicit": "Enter tags to blacklist, one per line...\nExample:\nloli\nshota\nexplicit",
  "保存失败，请重试": "Save failed, please try again",
  "按图片分级过滤 (全部 / 安全 / 限制)": "Filter by image rating (All / Safe / Restricted)",
    "P站分级筛选：全部 / 安全 / 限制": "Pixiv rating filter: All / Safe / Restricted",
    "按图片分级过滤 (General, Sensitive, Questionable, Explicit)": "Filter by image rating (General, Sensitive, Questionable, Explicit)",
  "选择输出中包含的标签类别 (Artist, Copyright, Character, General, Meta)": "Select which tag categories to include in output (Artist, Copyright, Character, General, Meta)",
  "输出标签的文本格式选项 (转义括号, 替换下划线)": "Text formatting options for output tags (escape brackets, replace underscores)",
  "切换排行榜 (order:rank)": "Toggle Ranking (order:rank)",
  "语言切换": "Language Switch",
  "详细信息": "Details",
  "上传时间": "Uploaded",
  "分辨率": "Resolution",
  "社交链接": "Social Links",
  "访问GitHub项目页面": "Visit GitHub repository",
  "加入Discord服务器": "Join Discord server",
  "放大镜设置": "Magnifier Settings",
  "大图模式：": "Large image mode:",
  "大图（一段 · 仅快速阶段）": "Large image (one-stage, fast preview only)",
  "原图（二段 · 后台升级官方原尺寸）": "Original (two-stage, upgrade to official original size)",
  "点击卡片上的放大镜查看大图的方式：大图=只加载快速阶段（D/G sample、C 720px、P 540px）；原图=先显示快速图，后台再升级各站官方原图原尺寸（不缩放、不限尺寸）": "How the magnifier loads the big image: Large image = fast stage only (D/G sample, C 720px, P 540px); Original = show fast preview first, then upgrade to each site's official original at full size (no scaling or size limit)",
  "编辑模式": "Edit Mode",
  "编辑提示词": "Edit Prompt",
  "搜索": "Search",
  "删除": "Delete",
  "添加标签": "Add Tag",
  "重置标签": "Reset Tags",
  "已编辑": "Edited",
  "标签已复制到剪贴板！": "Tags copied to clipboard!",
  "复制标签失败。": "Failed to copy tags.",
  "没有可复制的标签。": "No tags to copy.",
  "导入设置": "Import Settings",
  "导出设置": "Export Settings",
  "设置已成功导入！": "Settings imported successfully!",
  "设置已成功导出！": "Settings exported successfully!",
  "导入设置失败，文件格式错误。": "Failed to import settings, invalid file format.",
  "设置已保存！": "Settings saved!",
  "筛选": "Filter",
  "筛选图像": "Filter images",
  "按时间范围筛选": "Filter by Time Range",
  "开始时间": "Start Time",
  "结束时间": "End Time",
  "按起始页码筛选": "Filter by Start Page",
  "起始页码": "Start Page",
  "应用": "Apply",
  "重置": "Reset",
  "筛选已生效": "Filter is active",
  "总页数": "Total Pages",
  "翻页": "Pagination",
  "上一页": "Previous Page",
  "下一页": "Next Page",
  "页码": "Page Number",
  "跳转": "Go",
  "请输入大于 0 的整数页码": "Enter a positive integer page number",
  "找不到所选图片数据": "Selected post data is unavailable",
  "无法取得所选 Gelbooru 图片的原图或精确标签": "Could not load the original image or exact tags for the selected Gelbooru post",
  "图片准备失败，本次工作流未入队": "Image preparation failed; the workflow was not queued",
  "选择模式设置": "Selection Mode Settings",
  "启用多选模式后，可以同时选中多张图片": "When multi-select mode is enabled, you can select multiple images",
  "启用多选模式": "Enable Multi-Select",
  "清除选择": "Clear Selection",
  "已选择 {count} 张": "{count} selected",
  "常规": "General",
  "来源": "Sources",
  "历史记录": "History",
  "作者": "Author",
  "未命名": "Unnamed",
  "保存设置": "Save Settings",
  "取消修改": "Cancel Changes",
  "其他": "Other",
  "清空选择": "Clear selection",
  "滤镜": "Filters",
  "写实风格": "Realistic style",
  "动漫风格": "Anime style",
  "今年": "This year",
  "本季度": "This quarter"
};

const CJK_RE = /[\u4e00-\u9fff]/;
const LEGACY_LANG_KEYS = ["MPL_LANG", "SG_LANG"];
const SKIP_SELECTOR = [
  ".danbooru-tooltip-prompt-text",
  ".danbooru-tooltip-prompt-section",
  ".danbooru-tooltip-tags",
  ".danbooru-tooltip-tags-wrapper",
  ".danbooru-tooltip-tag",
  ".danbooru-clickable-tag",
  ".danbooru-tag-hint-display",
  ".danbooru-tag-tooltip",
  ".danbooru-layered-error-details",
  ".danbooru-author-input",
  ".notranslate",
  "[translate=\"no\"]",
  "[data-no-i18n]",
  "script",
  "style",
  "textarea",
  "code",
  "pre"
].join(",");
const ROOT_SELECTOR = [
  ".danbooru-gallery",
  ".civitai-gallery",
  "#mce-toast-container",
  "[class^=\"danbooru-\"]",
  "[class*=\" danbooru-\"]",
  "[class^=\"civitai-\"]",
  "[class*=\" civitai-\"]"
].join(",");
const ATTRS = ["title", "placeholder", "aria-label"];
const PATTERNS = [
  [/^状态：(.*)$/s, (m) => "Status: " + translateCore(m[1])],
  [/^Pixiv 云端收藏同步完成：(.*)$/s, (m) => "Pixiv cloud favorites sync complete: " + translateCore(m[1])],
  [/^Pixiv 授权码兑换失败：(.*)$/s, (m) => "Pixiv authorization code exchange failed: " + translateCore(m[1])],
  [/^已上传 (\d+) 张到 C 站，跳过 (\d+) 张已失效的，失败 (\d+) 张$/, (m) => `Uploaded ${m[1]} to Civitai, skipped ${m[2]} expired, failed ${m[3]}`],
  [/^已上传 (\d+) 张，跳过 (\d+) 张，失败 (\d+) 张$/, (m) => `Uploaded ${m[1]}, skipped ${m[2]}, failed ${m[3]}`],
  [/^已同步 \+(\d+)$/, (m) => `Synced +${m[1]}`],
  [/^☁ 已同步 \+(\d+)$/, (m) => `☁ Synced +${m[1]}`],
  [/^同步完成 \+(\d+)$/, (m) => `Sync complete +${m[1]}`],
  [/^上传本地收藏（(\d+) 张）$/, (m) => `Upload local favorites (${m[1]} images)`],
  [/^自动（当前：(.*?)）$/, (m) => `Auto (current: ${translateCore(m[1])})`],
  [/^编辑标签 \((\d+)\)$/, (m) => `Edit tags (${m[1]})`],
  [/^保存失败（(.*)）$/s, (m) => `Save failed (${translateCore(m[1])})`],
  [/^今年 (\d{4})$/, (m) => `This year ${m[1]}`],
  [/^本季度 Q(\d)$/, (m) => `This quarter Q${m[1]}`],
  [/^(\d+) 张$/, (m) => `${m[1]} images`]
];

let currentLang = "en";
let installed = false;
let observer = null;
let scheduled = false;
const pendingRoots = new Set();
const origText = new WeakMap();
const origAttrs = new WeakMap();

function hasCJK(s) {
  return typeof s === "string" && CJK_RE.test(s);
}

function normalizeLang(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return "";
  return s.startsWith("zh") ? "zh" : "en";
}

export function galleryResolveLanguage() {
  // 当前语言只跟随 ComfyUI 的 Comfy.Locale；清掉旧版遗留的独立语言覆盖，避免和 ComfyUI 设置不一致
  for (const k of LEGACY_LANG_KEYS) {
    try { localStorage.removeItem(k); } catch (e) { /* ignore */ }
  }
  try {
    let locale = "";
    const a = (typeof app !== "undefined" && app) ? app : null;
    const settings = a && a.ui && a.ui.settings;
    if (settings && typeof settings.getSettingValue === "function") {
      locale = settings.getSettingValue("Comfy.Locale") || "";
    }
    if (!locale) {
      try { locale = localStorage.getItem("Comfy.Locale") || ""; } catch (e) { /* ignore */ }
    }
    const l = normalizeLang(locale);
    if (l) return l;
  } catch (e) { /* ignore */ }
  return "en";
}

function translateCore(text) {
  if (!hasCJK(text)) return text;
  const hit = GALLERY_I18N_EN[text];
  if (hit !== undefined) return hit;
  for (const [re, fn] of PATTERNS) {
    const m = text.match(re);
    if (m) {
      const out = fn(m);
      if (out !== undefined && out !== null && !hasCJK(out)) return out;
    }
  }
  // dynamic prefix like "状态：原因" / "xxx失败：原因"
  const idx = text.search(/[：:]/);
  if (idx > 0) {
    const head = text.slice(0, idx).trim();
    const tail = text.slice(idx + 1).trim();
    const h = GALLERY_I18N_EN[head] || GALLERY_I18N_EN[head + "："] || "";
    if (h) {
      const t = tail ? translateCore(tail) : "";
      return h + (t ? (h.endsWith(" ") ? t : ": " + t) : "");
    }
  }
  return text;
}

export function galleryTranslateText(text, lang = currentLang) {
  if (lang !== "en" || typeof text !== "string" || !hasCJK(text)) return text;
  return translateCore(text);
}

export function galleryT(text) {
  return galleryTranslateText(text, currentLang);
}

function translateTextNode(node) {
  const cur = node.nodeValue;
  if (!cur) return;
  if (currentLang !== "en") {
    const orig = origText.get(node);
    if (orig !== undefined && cur !== orig) node.nodeValue = orig;
    return;
  }
  if (!hasCJK(cur)) return;
  const parent = node.parentElement;
  if (!parent || parent.closest(SKIP_SELECTOR)) return;
  const m = cur.match(/^(\s*)([\s\S]*?)(\s*)$/);
  const core = m ? m[2] : cur;
  if (!hasCJK(core)) return;
  const trans = translateCore(core);
  if (trans === core) return;
  if (!origText.has(node)) origText.set(node, cur);
  node.nodeValue = (m ? m[1] : "") + trans + (m ? m[3] : "");
}

function translateAttrs(el) {
  if (!(el instanceof Element)) return;
  if (el.closest(SKIP_SELECTOR)) return;
  for (const attr of ATTRS) {
    const val = el.getAttribute(attr);
    const map = origAttrs.get(el);
    if (currentLang !== "en") {
      if (map && map.has(attr)) el.setAttribute(attr, map.get(attr));
      continue;
    }
    if (!val || !hasCJK(val)) continue;
    const trans = translateCore(val);
    if (trans === val) continue;
    if (!map) { const m = new Map(); origAttrs.set(el, m); m.set(attr, val); }
    else if (!map.has(attr)) map.set(attr, val);
    el.setAttribute(attr, trans);
  }
}

function scanElement(el) {
  if (!(el instanceof Element)) return;
  translateAttrs(el);
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
  let n = walker.nextNode();
  while (n) {
    if (n.nodeType === Node.TEXT_NODE) translateTextNode(n);
    else if (n.nodeType === Node.ELEMENT_NODE) translateAttrs(n);
    n = walker.nextNode();
  }
}

function flushRoots() {
  scheduled = false;
  const roots = Array.from(pendingRoots);
  pendingRoots.clear();
  for (const root of roots) {
    if (root && root.isConnected) scanElement(root);
  }
}

function scheduleRoot(root) {
  if (!root) return;
  pendingRoots.add(root);
  if (!scheduled) {
    scheduled = true;
    requestAnimationFrame(flushRoots);
  }
}

function findGalleryRoot(node) {
  if (!(node instanceof Element)) node = node && node.parentElement;
  if (!node) return null;
  return node.closest(ROOT_SELECTOR);
}

export function galleryRefreshI18n() {
  if (currentLang !== "en") {
    document.querySelectorAll(ROOT_SELECTOR).forEach(scanElement);
    return;
  }
  document.querySelectorAll(ROOT_SELECTOR).forEach(scanElement);
}

export function gallerySetLanguage(lang) {
  const l = normalizeLang(lang) || "en";
  if (l === currentLang) {
    galleryRefreshI18n();
    return;
  }
  currentLang = l;
  galleryRefreshI18n();
  document.dispatchEvent(new CustomEvent("gallery-language-changed", { detail: { language: l } }));
}

export function installGalleryI18n() {
  if (installed) return;
  installed = true;
  for (const k of LEGACY_LANG_KEYS) {
    try { localStorage.removeItem(k); } catch (e) { /* ignore */ }
  }
  currentLang = galleryResolveLanguage();

  // Native dialogs (alert/confirm/prompt) — translate only the message argument.
  try {
    const _alert = window.alert.bind(window);
    window.alert = (msg) => _alert(galleryTranslateText(String(msg)));
    const _confirm = window.confirm.bind(window);
    window.confirm = (msg) => _confirm(galleryTranslateText(String(msg)));
    const _prompt = window.prompt.bind(window);
    window.prompt = (msg, def) => _prompt(galleryTranslateText(String(msg)), def);
  } catch (e) { /* ignore */ }

  observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "childList") {
        for (const n of m.addedNodes) {
          if (n.nodeType === Node.ELEMENT_NODE) {
            const root = findGalleryRoot(n) || (n.matches && n.matches(ROOT_SELECTOR) ? n : (n.querySelector && n.querySelector(ROOT_SELECTOR)));
            if (root) scheduleRoot(root);
          } else if (n.nodeType === Node.TEXT_NODE && n.parentElement) {
            const root = findGalleryRoot(n.parentElement);
            if (root) scheduleRoot(root);
          }
        }
      } else if (m.type === "characterData") {
        const root = findGalleryRoot(m.target.parentElement);
        if (root) scheduleRoot(root);
      } else if (m.type === "attributes") {
        const root = findGalleryRoot(m.target);
        if (root) scheduleRoot(root);
      }
    }
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ATTRS
  });

  document.addEventListener("gallery-language-changed", () => galleryRefreshI18n());
  // MA-Loader「其他设置 → 界面语言」是统一入口：切换后同步刷新画廊界面语言
  try {
    window.addEventListener("mpl-language-changed", (ev) => {
      const lang = ev && ev.detail ? ev.detail.lang : "";
      gallerySetLanguage(lang === "zh" || lang === "en" ? lang : galleryResolveLanguage());
    });
  } catch (e) { /* ignore */ }
  galleryRefreshI18n();
}
