import { maSpace, maFetch, maStore } from "../theme/sg_state.js";
/**
 * C 站画廊 — 原生面板（Super Civitai Panel）
 *
 * 背景：C 站画廊主体是混淆产物，控件是它自己 innerHTML 出来的
 * （`.lywma-civitai-gallery-controls` 里一串 label + select/input/checkbox）。
 * 以前的做法是等它渲染完，再在外面刷一层皮肤：删文字、按文案改胶囊、
 * 压紫色、按结构猜控件 —— 一套启发式，脆且脏。
 *
 * 现在的做法：把它的控件「搬进」本层面板 —— 元素本身不重建（事件、value、
 * disabled 全部原样保留），但结构、标签、顺序、样式全部由我们决定：
 *
 *   .lywma-civitai-gallery-controls.sg-panel      ← 上游当作用域根，保留类名
 *     ├ .sg-row  筛选：分级 / 排序 / 时间 / 底模 / 标签 / 作者 / 刷新
 *     ├ .sg-row  开关：无提示词 / 显示视频 / 图片收藏 / 编辑提示词 / 工作流
 *     └ (上游隐藏的 NSFW 预览按钮，保留在 DOM)
 *   .lywma-civitai-favorites-controls-wrapper.sg-panel  ← 上游用它切收藏模式显隐
 *     ├ .sg-row  收藏标签 / 标签匹配 / 清空
 *     └ 编辑标签（输入框 + 已选标签列表）
 *
 * 上游仍有几处按类名/文案取值，本层一律保留原元素与原类名，只额外加 sg-*：
 *   controls.querySelector("button")            → 刷新（必须在最前）
 *   controls.querySelectorAll(".lywma-civitai-filter") → 全部筛选值
 *   .lywma-civitai-fav-tag-filter-mode-btn.textContent → OR/AND（不能包 span）
 */
import SG_UI, { ICONS, el } from "../theme/sg_ui.js?v=20261213d";
import { installGalleryI18n } from "../global/gallery_i18n.js";
import { bindGrid } from "../theme/sg_grid.js?v=20261213d";
import { setBarStatus } from "../theme/sg_state.js?v=20261213d";
import { civFavSync } from "./civitai_sync.js?v=20261213d";
installGalleryI18n();

const WF_ONLY_KEY = "super_civ_only_workflow";
const AUTHOR_KEY = "super_civ_author_quick";
const MULTIFILTER_KEY = "super_civ_multifilter";

/* 作者搜索生效时，分级 / 时间两栏只置灰禁用，不动下拉的显示值、也不动用户的选择；
   请求层按无限制（nsfw=X / period=AllTime）发，作者浏览就是看这个人的全部作品。 */
const AUTHOR_LOCK = ["nsfw", "period"];

const SELECT_LABELS = {
  nsfw: "分级",
  sort: "排序",
  period: "时间",
  baseModels: "底模",
  tags: "标签",
};
const SELECT_KEYS = Object.keys(SELECT_LABELS);

const CHECK_LABELS = {
  showNoPrompt: "无提示词",
  showVideo: "显示视频",
  showFavorites: "图片收藏",
};

const EXTRA_CSS = `
/* 字段标签（分类/排序/时间/底模/标签/作者）已去掉：下拉按等分撑满整行，
   用 basis:0 + min-width:0，窄节点也不会把行撑破或留出空档。 */
.sg-panel .sg-field--auto{ flex:1 1 0 !important; min-width:0 !important; }
.sg-panel .sg-field--auto > .sg-select{
  flex:1 1 auto !important; width:100% !important; min-width:0 !important; max-width:none !important;
}
/* 行里已经有等分字段时，空白别再和它们抢宽度（否则行尾会吊一段空档） */
.sg-panel .sg-row:has(> .sg-field--auto) > .sg-spacer{ flex:0 0 auto !important; min-width:8px !important; }
/* 面板自身不垫底色：直接露节点画布本色（与 D 站一致） */
.sg-scope.lywma-civitai-gallery-container-wrapper{
  background:transparent !important; background-image:none !important;
  --comfy-menu-secondary-bg:transparent;
  --comfy-menu-bg:transparent;
}
.sg-scope.lywma-civitai-gallery-container-wrapper .lywma-civitai-cardholder,
.sg-scope.lywma-civitai-gallery-container-wrapper .lywma-civitai-card,
.sg-scope.lywma-civitai-gallery-container-wrapper .lywma-civitai-card-fav-tags{
  background:transparent !important; background-color:transparent !important;
}
/* 上游插入的「Displaying the model …」提示条 */
.sg-panel > .lywma-civitai-model-notice{ order:-1; }
/* 收藏模式下上游会把筛选下拉禁用；禁用态由 .sg-* 组件统一表达 */
/* 收藏标签多选：显示层当选择框，箭头让位给胶囊自带的 chevron */
.sg-scope .lywma-civitai-fav-multiselect-tag{ display:inline-flex; align-items:center; min-width:0; }
.sg-scope .lywma-civitai-fav-multiselect-tag-display{
  display:inline-flex !important; align-items:center !important;
  overflow:hidden !important; text-overflow:ellipsis !important; white-space:nowrap !important;
  max-width:220px !important;
}
.sg-scope .lywma-civitai-fav-multiselect-arrow{ display:none !important; }
/* 按用户要求隐藏「收藏标签 / 选择标签」「匹配 AND ×」整行 + 收藏标签编辑区。
   元素留在 DOM 里（上游按类名查询），只是不显示；CSS 兜底保证上游重建 DOM 后依然隐藏。 */
.sg-scope .lywma-civitai-favorites-controls-wrapper .sg-field--fav,
.sg-scope .lywma-civitai-favorites-controls-wrapper .sg-row,
.sg-scope .lywma-civitai-fav-tag-editor{ display:none !important; }
.sg-scope .lywma-civitai-fav-multiselect-tag-dropdown{
  top:calc(100% + 6px) !important; left:0 !important; right:auto !important;
  min-width:180px !important; max-height:240px !important;
  border:0 !important; border-radius:10px !important;
  background:#3a3a3b !important; box-shadow:0 10px 26px rgba(0,0,0,.5) !important;
}
.sg-scope .lywma-civitai-fav-multiselect-tag-dropdown label{
  display:flex !important; align-items:center; gap:8px;
  padding:6px 8px !important; border-radius:7px !important;
  font-size:12px !important; color:#fff !important;
}
.sg-scope .lywma-civitai-fav-multiselect-tag-dropdown label:hover{ background:rgba(255,255,255,.09) !important; }
.sg-scope .lywma-civitai-fav-multiselect-tag-dropdown input[type="checkbox"]{
  -webkit-appearance:none; appearance:none; width:15px; height:15px; margin:0; flex:none;
  border-radius:5px; border:0; background:rgba(255,255,255,.14); position:relative; cursor:pointer;
}
.sg-scope .lywma-civitai-fav-multiselect-tag-dropdown input[type="checkbox"]:checked{ background:#2e6fe6; }
.sg-scope .lywma-civitai-fav-multiselect-tag-dropdown input[type="checkbox"]:checked::after{
  content:""; position:absolute; left:4.6px; top:1.6px; width:4px; height:8px;
  border:solid #fff; border-width:0 1.8px 1.8px 0; transform:rotate(42deg);
}
/* 已选收藏标签的小胶囊 */
.sg-scope .lywma-civitai-fav-tag{
  background:rgba(255,255,255,.12) !important; color:#fff !important;
  border-radius:9px !important; padding:2px 7px !important; font-size:10.5px !important;
  margin:0 !important;
}
.sg-scope .lywma-civitai-fav-tag:hover{ background:rgba(255,255,255,.2) !important; }
.sg-scope .lywma-civitai-fav-tag-editor{
  background:transparent !important; padding:6px 0 0 !important;
  gap:6px !important; align-items:center !important;
}
.sg-scope .lywma-civitai-fav-tag-editor .remove-tag{ color:rgba(255,255,255,.6) !important; font-weight:400 !important; }
/* 缩略图网格：统一由 sg_grid 负责（等缝隙 + 随容器拉伸），这里只把上游
   绝对定位瀑布流留下来的 left/top/宽度脚印压平，让卡片回到正常文档流。 */
.sg-scope .lywma-civitai-cardholder{
  padding:5px 5px 6px !important;
  overflow-y:auto !important; overflow-x:hidden !important;
}
.sg-scope .lywma-civitai-card{
  position:relative !important;
  left:0 !important; top:0 !important;
}
/* 上游用来撑滚动高度的隐形 sizer，在统一网格里只会占格子 */
.sg-scope .lywma-civitai-cardholder-sizer{ display:none !important; }
.sg-scope .lywma-civitai-card img, .sg-scope .lywma-civitai-card video{
  width:100% !important; height:auto !important; max-height:none !important;
}
/* 灯箱停用：只有 200px 缩略图，不弹大图 */
#lywma-global-civitai-lightbox{ display:none !important; }
/* 「按该作者筛选」按钮：已并入左上角按钮行（排在 🔗 后面），不再绝对定位到右上角 */
.sg-scope .lywma-civitai-card{ position:relative; }
.sg-scope .sg-card-author{
  width:22px; height:22px; flex:0 0 22px;
  display:inline-flex !important; align-items:center; justify-content:center; padding:0;
  border:0; border-radius:50%; cursor:pointer;
  background:rgba(0,0,0,0.62); color:#fff;
}
.sg-scope .sg-card-author svg{ width:14px; height:14px; }
.sg-scope .sg-card-author:hover{ background:#2e6fe6; transform:scale(1.1); }
/* 卡片按钮显隐：容器常驻（不随 hover 整体出没），按钮逐个控制透明度——
   只有「已收藏」的 ★ 常驻；未收藏的 ★ 以及其它按钮（模型/链接/工作流/作者）
   仍然 hover 卡片才出现。 */
.sg-scope .lywma-civitai-card .lywma-civitai-card-left-actions{ opacity:1 !important; }
.sg-scope .lywma-civitai-card .lywma-civitai-card-left-actions > .lywma-civitai-card-btn,
.sg-scope .lywma-civitai-card .lywma-civitai-card-left-actions > .sg-card-author{ opacity:0; transition:opacity .2s; }
.sg-scope .lywma-civitai-card .lywma-civitai-card-left-actions > .lywma-civitai-card-btn.favorited{ opacity:1; }
.sg-scope .lywma-civitai-card:hover .lywma-civitai-card-left-actions > .lywma-civitai-card-btn,
.sg-scope .lywma-civitai-card:hover .lywma-civitai-card-left-actions > .sg-card-author{ opacity:1; }
/* 工作流模式改为服务端真实筛选（workflow=1），不再靠 CSS 隐藏卡片 —— 隐藏会留下空白坑 */
/* 卡片图：圆角，无过场 */
.sg-scope .lywma-civitai-card img, .sg-scope .lywma-civitai-card video{ border-radius:8px !important; }
.sg-scope .lywma-civitai-card img{ max-width:100%; }
/* 选中描边贴合：上游 .selected 用 border-color 画描边（宽度继承自卡片基础
   border），而卡片外缘圆角被 sg_grid 的 .sg-gallery-grid > * 钉在 10px、
   图片圆角 8px——描边内缘圆角比图片"方"，四角露缝。
   修法：选中态统一改为 3px 描边 + 外缘圆角 11px（内缘正好 8px = 图片圆角），
   并用 inset shadow 沿内缘补一圈同色，四角无论怎么渲染都严丝合缝。 */
.sg-scope .lywma-civitai-card.selected, .sg-gallery-grid .lywma-civitai-card.selected{
  border: 3px solid #00FFC9 !important;
  border-radius: 11px !important;
  /* inset 圈贴着边框内缘画，半径自动跟随，兜住四角的最后一点缝隙 */
  box-shadow: inset 0 0 0 2px #00FFC9 !important;
}
.sg-scope .lywma-civitai-card.selected img, .sg-gallery-grid .lywma-civitai-card.selected img{
  border-radius:8px !important;
}
/* NSFW 打码交给上游的 .show-nsfw 开关控制（默认开 = 不打码，点 👁️ 才模糊）。
   以前这里用 filter:blur(0px)!important 一律抹平，等于把 👁️ 按钮废掉了。 */
/* 原生工具条在新面板接管之前不显示（没有“超时后强制显示原生工具条”的回退：老面板不允许出现） */
.lywma-civitai-gallery-controls:not(.sg-panel){ visibility:hidden !important; }
/* 右键提示词面板（挂在 body，独立样式，不依赖 .sg-scope 祖先）
   配色与 D 站 .lywma-danbooru-tag-tooltip 一致：#1c1d1f 深灰底 + 细白描边 */
.lywma-civitai-prompt-tip{
  display:none; position:absolute; z-index:10001;
  width:min(520px, 92vw); max-height:70vh; overflow:auto;
  background-color:#1c1d1f !important; background-image:none !important;
  border:1px solid rgba(255,255,255,.14);
  border-radius:6px; box-shadow:0 4px 15px rgba(0,0,0,.7);
  padding:8px; color:#e6e6e6; font-size:12px; line-height:1.45;
}
.lywma-civitai-prompt-tip-bar{ display:flex; justify-content:flex-end; margin-bottom:6px; }
.lywma-civitai-prompt-tip-copy{
  font-size:11px; padding:3px 10px; border-radius:12px; cursor:pointer;
  border:1px solid rgba(255,255,255,.18); background:rgba(255,255,255,.08); color:#e6e6e6;
}
.lywma-civitai-prompt-tip-copy:hover{ background:rgba(255,255,255,.16); }
.lywma-civitai-prompt-tip-label{ font-weight:600; color:#b0b3b8; margin:6px 0 3px; font-size:11px; }
.lywma-civitai-prompt-tip-text{
  margin:0 0 4px; padding:6px 8px; white-space:pre-wrap; word-break:break-word;
  background:rgba(255,255,255,.05); border-radius:6px; font-family:inherit; font-size:12px;
}
.lywma-civitai-prompt-tip-neg{ color:#f0b3b3; }
/* 「历史」浮层以画廊根为定位基准 */
.lywma-civitai-gallery-container-wrapper.sg-scope{ position:relative; }
/* 「C站设置」弹窗：挂在 body 上，不受节点缩放影响 */
.sg-dialog-overlay{
  position:fixed; inset:0; z-index:100000; background:rgba(0,0,0,.45);
  display:flex; align-items:center; justify-content:center;
}
.sg-panel.sg-dialog{
  gap:14px !important; width:420px; max-width:92vw; padding:18px 18px 16px !important;
  border-radius:14px !important; line-height:1.45; box-shadow:0 18px 50px rgba(0,0,0,.6);
}
.sg-civ-set-title{ font-size:14px; color:#fff; font-weight:600; }
.sg-civ-set-section{ display:flex; flex-direction:column; gap:6px; }
.sg-civ-set-hint{ font-size:11px; color:rgba(255,255,255,.5); }
.sg-civ-set-status{ font-size:11.5px; color:#9cc0ff; min-height:14px; }
.sg-panel .sg-civ-set-key{ flex:1 1 auto; }
.sg-civ-set-keybtn{ margin-left:6px; }
/* C站设置：带侧边栏的大设置框 */
.sg-panel.sg-civ-settings-dialog{
  width:820px; max-width:92vw; height:600px; max-height:88vh;
  padding:0 !important; gap:0 !important; overflow:hidden;
  border-radius:12px !important; background:var(--comfy-menu-bg,#2e2e2f) !important;
  border:1px solid var(--input-border-color,rgba(255,255,255,.14));
  box-shadow:0 18px 60px rgba(0,0,0,.6);
}
.sg-civ-settings-head{ display:flex; align-items:center; padding:16px 20px; border-bottom:1px solid var(--input-border-color,rgba(255,255,255,.12)); }
.sg-civ-settings-head h2{ margin:0; font-size:20px; font-weight:600; color:var(--comfy-input-text,#fff); }
.sg-civ-settings-main{ display:flex; flex:1; min-height:0; }
.sg-civ-settings-sidebar{ width:160px; flex-shrink:0; padding:12px 10px; border-right:1px solid var(--input-border-color,rgba(255,255,255,.12)); display:flex; flex-direction:column; gap:4px; overflow-y:auto; }
.sg-civ-settings-sidebtn{ display:flex; align-items:center; gap:8px; width:100%; padding:9px 12px; border:0; border-radius:8px; background:transparent; color:var(--comfy-input-text,#dcdcdc); font-size:13px; cursor:pointer; text-align:left; }
.sg-civ-settings-sidebtn:hover{ background:rgba(255,255,255,.07); }
.sg-civ-settings-sidebtn.active{ background:#4b3d8f; color:#fff; }
.sg-civ-settings-sideicon{ display:inline-flex; width:16px; height:16px; flex:0 0 auto; }
.sg-civ-settings-sideicon svg{ width:16px; height:16px; }
.sg-civ-settings-content{ flex:1; min-width:0; overflow-y:auto; padding:16px 18px; display:flex; flex-direction:column; gap:14px; }
.sg-civ-settings-card{ border:1px solid var(--input-border-color,rgba(255,255,255,.12)); border-radius:8px; padding:14px 16px; background:var(--comfy-input-bg,rgba(255,255,255,.03)); display:flex; flex-direction:column; gap:8px; }
.sg-civ-settings-card h3{ margin:0; font-size:14px; font-weight:500; color:var(--comfy-input-text,#fff); }
.sg-civ-settings-row{ display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.sg-civ-settings-row > label{ font-size:12.5px; color:var(--comfy-input-text,#e2e2e2); }
.sg-civ-settings-num, .sg-civ-settings-select{
  padding:4px 6px; font-size:12px; border-radius:4px;
  background:var(--comfy-menu-bg,#222); color:var(--comfy-input-text,#fff);
  border:1px solid var(--input-border-color,rgba(255,255,255,.18));
}
.sg-civ-settings-num{ width:76px; }
.sg-civ-settings-hint{ font-size:11px; color:var(--comfy-input-text,#aaa); opacity:.65; }
.sg-civ-settings-foot{ display:flex; align-items:center; gap:10px; padding:12px 20px; border-top:1px solid var(--input-border-color,rgba(255,255,255,.12)); }
.sg-civ-settings-save{
  padding:8px 18px; border:0; border-radius:8px; background:#7B68EE; color:#fff;
  font-size:13px; font-weight:600; cursor:pointer;
}
.sg-civ-settings-save:hover{ background:#6a58d8; }
`;
function ensureStyle() {
  SG_UI.ensureStyles();          // 组件层（tokens / 组件类）先就位
  if (document.getElementById("sg-civ-panel-style")) return;
  const s = document.createElement("style");
  s.id = "sg-civ-panel-style";
  s.textContent = EXTRA_CSS;
  (document.head || document.body).appendChild(s);
}

/* ===== C站设置 弹窗 ===== */
let civSettingsClose = null;
const CIV_SYNC_LABEL = "同步 C 站个人收藏";

function syncLabel(state) {
  return state.syncing
    ? "同步中…"
    : state.last
      ? state.last.error
        ? "同步失败"
        : "已同步 +" + state.last.added + (state.last.removed ? " -" + state.last.removed : "")
      : "立即同步";
}

/* 再点一次齿轮 = 关闭；弹窗里的每个控件都按 civFavSync 的状态回显，状态变了就重画 */
/* ===== C 站预加载设置（与 D 站同一套 sg_feed 引擎参数） =====
   前端引擎级参数（滚动前瞻/触发距离/触发方式/第几张触发）沿用 D 站的 maStore 键：
   两站共用同一个 sg_feed 模块状态，同一份值才不会互相覆盖。
   后端两项（后台预热张数 / 图片并发数）存 C 站后端 config.json（/malora_civitai/preload_settings）。 */
const CIV_PRELOAD_COUNT_KEY = "super_civ_preload_count";
const SG_SHARED_PRELOAD_KEYS = {
  lookahead: "danbooru_gallery_lookahead_cards",
  margin: "danbooru_gallery_gate_margin",
  mode: "danbooru_gallery_gate_trigger_mode",
  countAt: "danbooru_gallery_count_trigger_at",
  thumb: "danbooru_gallery_thumb_width",
  cacheLimits: "danbooru_gallery_cache_limits",
  imageCacheCfg: "danbooru_gallery_image_cache_cfg",
  thumbCacheSite: "danbooru_gallery_thumb_cache_site_count",
  thumbCacheMaxMb: "danbooru_gallery_thumb_cache_max_mb",
  thumbCacheTtl: "danbooru_gallery_thumb_cache_ttl_hours",
  bigCacheSite: "danbooru_gallery_big_cache_site_count",
  bigCacheMaxMb: "danbooru_gallery_big_cache_max_mb",
  bigCacheTtl: "danbooru_gallery_big_cache_ttl_hours",
  memBlobMax: "danbooru_gallery_browser_mem_blob_max",
  browserCacheTtl: "danbooru_gallery_browser_image_cache_ttl_hours",
};
const CIV_PRELOAD_DEFAULTS = {
  count: 50,
  prewarm: 24,
  concurrency: 32,
  lookahead: 10,
  margin: 1200,
  mode: "distance",
  countAt: 8,
};

function readStoredJson(key, def) {
  try {
    const raw = maStore.getItem(key);
    if (raw == null) return def;
    const parsed = JSON.parse(raw);
    return parsed == null ? def : parsed;
  } catch (e) {
    return def;
  }
}
function writeStoredJson(key, value) {
  try { maStore.setItem(key, JSON.stringify(value)); } catch (e) { /* 忽略 */ }
}
function clampInt(value, min, max, def) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}
function savedPreloadValues() {
  return {
    count: clampInt(readStoredJson(CIV_PRELOAD_COUNT_KEY, CIV_PRELOAD_DEFAULTS.count), 10, 60, 50),
    lookahead: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.lookahead, CIV_PRELOAD_DEFAULTS.lookahead), 0, 40, 10),
    margin: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.margin, CIV_PRELOAD_DEFAULTS.margin), 0, 8000, 1200),
    mode: readStoredJson(SG_SHARED_PRELOAD_KEYS.mode, CIV_PRELOAD_DEFAULTS.mode) === "count" ? "count" : "distance",
    countAt: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.countAt, CIV_PRELOAD_DEFAULTS.countAt), 1, 200, 8),
    prewarm: clampInt(readStoredJson("super_civ_prewarm_count", CIV_PRELOAD_DEFAULTS.prewarm), 0, 120, 24),
    concurrency: clampInt(readStoredJson("super_civ_image_concurrency", CIV_PRELOAD_DEFAULTS.concurrency), 2, 64, 32),
    thumb: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.thumb, 200), 96, 512, 200),
    cacheHistory: clampInt((readStoredJson(SG_SHARED_PRELOAD_KEYS.cacheLimits, null) || {}).history, 10, 5000, 100),
    cacheWorkflow: clampInt((readStoredJson(SG_SHARED_PRELOAD_KEYS.cacheLimits, null) || {}).workflow, 20, 20000, 500),
    cacheFavorites: clampInt((readStoredJson(SG_SHARED_PRELOAD_KEYS.cacheLimits, null) || {}).favorites, 20, 20000, 500),
    cacheCard: clampInt((readStoredJson(SG_SHARED_PRELOAD_KEYS.cacheLimits, null) || {}).normal, 20, 20000, 2000),
    thumbCacheSite: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.thumbCacheSite, 1500), 100, 20000, 1500),
    thumbCacheMaxMb: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.thumbCacheMaxMb, 500), 50, 5000, 500),
    thumbCacheTtl: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.thumbCacheTtl, 24), 1, 720, 24),
    bigCacheSite: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.bigCacheSite, 200), 10, 20000, 200),
    bigCacheMaxMb: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.bigCacheMaxMb, 500), 50, 5000, 500),
    bigCacheTtl: clampInt(readStoredJson(SG_SHARED_PRELOAD_KEYS.bigCacheTtl, 72), 1, 720, 72),
    memBlobMax: clampInt((readStoredJson(SG_SHARED_PRELOAD_KEYS.imageCacheCfg, null) || {}).memBlobMax, 100, 10000, 1500),
    browserCacheTtl: clampInt((readStoredJson(SG_SHARED_PRELOAD_KEYS.imageCacheCfg, null) || {}).ttlHours, 1, 720, 24),
  };
}
let preloadApplyRetries = 0;
function applySavedPreloadToFeed() {
  const feed = maSpace.SGFeed;
  if (!feed) {
    /* sg_feed 可能还没被其它模块载入，稍等重试（最多 20 次，约 16 秒） */
    if (preloadApplyRetries++ < 20) setTimeout(applySavedPreloadToFeed, 800);
    return;
  }
  const v = savedPreloadValues();
  try { feed.setLookaheadCards?.(v.lookahead); } catch (e) { /* 忽略 */ }
  try { feed.setGateRootMargin?.(v.margin); } catch (e) { /* 忽略 */ }
  try { feed.setGateTriggerMode?.(v.mode); } catch (e) { /* 忽略 */ }
  try { feed.setCountTriggerAt?.(v.countAt); } catch (e) { /* 忽略 */ }
  try { feed.setThumbWidth?.(v.thumb); } catch (e) { /* 忽略 */ }
  try { feed.setCacheLimits?.({ history: v.cacheHistory, workflow: v.cacheWorkflow, favorites: v.cacheFavorites, normal: v.cacheCard }); } catch (e) { /* 忽略 */ }
  try { feed.setImageCacheConfig?.({ memBlobMax: v.memBlobMax, ttlHours: v.browserCacheTtl }); } catch (e) { /* 忽略 */ }
}

/* 再点一次齿轮 = 关闭；弹窗里的每个控件都按 civFavSync 的状态回显，状态变了就重画 */
function openCivSettings() {
  if (civSettingsClose) {
    civSettingsClose();
    return;
  }
  ensureStyle();
  const status = el("span", { className: "sg-civ-set-status" });
  let statusTimer = 0;
  const say = (text) => {
    status.textContent = text;
    clearTimeout(statusTimer);
    if (text) statusTimer = setTimeout(() => (status.textContent = ""), 5000);
  };

  /* ---------- 用户分区：原有同步设置 ---------- */
  const sw = el("input", { type: "checkbox" });
  const swWrap = SG_UI.check(CIV_SYNC_LABEL, {
    input: sw,
    title: "开启后与 C 站的图片收藏夹保持同步",
  });
  sw.addEventListener("change", async () => {
    say("保存中…");
    try {
      await civFavSync.setEnabled(sw.checked);
      say(sw.checked ? "已开启同步" : "已关闭同步");
    } catch (e) {
      console.error("CivitaiGallery: 保存同步开关失败", e);
      status.textContent = e.message;
      render(civFavSync);
    }
  });

  const keyInput = SG_UI.input({
    type: "password",
    placeholder: "粘贴 Civitai API Key",
    grow: true,
    className: "sg-civ-set-key",
  });
  const keyBtn = SG_UI.btn({ text: "保存", small: true, className: "sg-civ-set-keybtn" });
  const keyHint = el("span", { className: "sg-civ-set-hint" });
  keyBtn.addEventListener("click", async () => {
    const key = keyInput.value.trim();
    if (!key) {
      say("请先粘贴 API Key");
      return;
    }
    say("保存中…");
    try {
      const res = await civFavSync.save({
        sync_enabled: civFavSync.enabled,
        api_key: key,
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      keyInput.value = "";
      await civFavSync.load();
      say("API Key 已保存");
    } catch (e) {
      console.error("CivitaiGallery: 保存 API Key 失败", e);
      say("保存失败：" + e.message);
    }
  });
  keyInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      keyBtn.click();
    }
  });

  const colSel = SG_UI.select({ className: "sg-civ-set-col" });
  const colField = SG_UI.field("同步的 C 站收藏夹", colSel, { grow: true, className: "sg-civ-set-colfield" });
  const colHint = el("span", {
    className: "sg-civ-set-hint",
    text: "默认自动：优先用名为「图片收藏」的那个，没有就用第一个。",
  });
  colSel.addEventListener("change", async () => {
    say("保存中…");
    try {
      await civFavSync.save({
        sync_enabled: civFavSync.enabled,
        collection_id: colSel.value,
      });
      await civFavSync.load();
      say("已保存");
    } catch (e) {
      console.error("CivitaiGallery: 保存收藏夹选择失败", e);
      say("保存失败：" + e.message);
    }
  });

  const syncNow = SG_UI.btn({
    text: "立即同步",
    small: true,
    title: "立刻和 C 站收藏夹对一次账",
    onClick: () => civFavSync.sync(),
  });
  const uploadNow = SG_UI.btn({
    text: "上传本地收藏",
    small: true,
    title: "把画廊里还没进 C 站收藏夹的图片上传上去",
    onClick: async () => {
      const r = await civFavSync.upload();
      if (!r) return;
      say(r.error
        ? "上传失败：" + r.error
        : "已上传 " + r.uploaded + " 张到 C 站" +
          (r.skipped ? "，跳过 " + r.skipped + " 张已失效的" : "") +
          (r.failed ? "，失败 " + r.failed + " 张" : ""));
    },
  });

  const render = (state) => {
    sw.checked = state.enabled;
    swWrap.classList.toggle("is-on", state.enabled);
    keyHint.textContent = state.hasKey
      ? "已保存 Key（留空则沿用，重新粘贴可覆盖）"
      : "尚未保存 Key：在 civitai.com 账户设置的 API Keys 里生成";
    const many = state.collections.length > 1;
    colField.hidden = !many;
    colHint.hidden = !many;
    if (many) {
      const cur = state.collectionId ? String(state.collectionId) : "";
      colSel.textContent = "";
      colSel.append(el("option", { value: "", text: "自动（当前：" + (state.collectionName || "无") + "）" }));
      for (const c of state.collections) {
        colSel.append(el("option", { value: String(c.id), text: c.name + " (" + c.id + ")" }));
      }
      colSel.value = cur;
    }
    syncNow.hidden = !state.enabled;
    syncNow.textContent = syncLabel(state);
    uploadNow.hidden = !state.enabled;
    uploadNow.disabled = !!state.syncing;
    uploadNow.textContent = state.uploading
      ? "上传中…"
      : state.localPending
        ? "上传本地收藏（" + state.localPending + " 张）"
        : "本地收藏已全部上传";
  };

  const userCards = [
    el("div", { className: "sg-civ-settings-card" }, [
      swWrap,
      el("span", { className: "sg-civ-set-hint", text: "同步规则：" }),
      el("span", { className: "sg-civ-set-hint", text: "① 点 ★ = 收藏到本地 + C 站；取消 ★ = 两边都移出。" }),
      el("span", { className: "sg-civ-set-hint", text: "② 打开「图片收藏」页或点「立即同步」：拉取 C 站收藏夹，C 站新加的补到本地，C 站移出的本地也删。" }),
      el("span", { className: "sg-civ-set-hint", text: "③ 只对账「已关联 C 站」的图：开启同步之前收藏在本地的图，上传之前不会被同步删除。" }),
    ]),
    el("div", { className: "sg-civ-settings-card" }, [
      el("div", { className: "sg-civ-settings-row" }, [keyInput, keyBtn]),
      keyHint,
    ]),
    el("div", { className: "sg-civ-settings-card" }, [colField, colHint]),
    el("div", { className: "sg-civ-settings-card" }, [
      el("div", { className: "sg-civ-settings-row" }, [uploadNow, SG_UI.spacer(), syncNow]),
    ]),
  ];

  /* ---------- 预加载分区 ---------- */
  const savedVals = savedPreloadValues();
  const numInput = (value, min, max, step) => el("input", {
    type: "number",
    className: "sg-civ-settings-num",
    min: String(min),
    max: String(max),
    step: String(step || 1),
    value: String(value),
  });
  const kvRow = (labelText, control, hintText) => el("div", { className: "sg-civ-settings-row" }, [
    el("label", { text: labelText }),
    control,
    hintText ? el("span", { className: "sg-civ-settings-hint", text: hintText }) : null,
  ]);

  const preloadCountInput = numInput(savedVals.count, 10, 60);
  const prewarmCountInput = numInput(savedVals.prewarm, 0, 120);
  const imageConcurrencyInput = numInput(savedVals.concurrency, 2, 64);
  const thumbWidthInput = numInput(savedVals.thumb, 96, 512, 20);
  const cacheHistoryInput = numInput(savedVals.cacheHistory, 10, 5000, 10);
  const cacheWorkflowInput = numInput(savedVals.cacheWorkflow, 20, 20000, 10);
  const cacheFavoritesInput = numInput(savedVals.cacheFavorites, 20, 20000, 10);
  const cacheCardInput = numInput(savedVals.cacheCard, 20, 20000, 10);
  const thumbCacheSiteInput = numInput(savedVals.thumbCacheSite, 100, 20000, 100);
  const thumbCacheMaxMbInput = numInput(savedVals.thumbCacheMaxMb, 50, 5000, 50);
  const thumbCacheTtlInput = numInput(savedVals.thumbCacheTtl, 1, 720);
  const bigCacheSiteInput = numInput(savedVals.bigCacheSite, 10, 20000, 10);
  const bigCacheMaxMbInput = numInput(savedVals.bigCacheMaxMb, 50, 5000, 50);
  const bigCacheTtlInput = numInput(savedVals.bigCacheTtl, 1, 720);
  const memBlobMaxInput = numInput(savedVals.memBlobMax, 100, 10000, 100);
  const browserCacheTtlInput = numInput(savedVals.browserCacheTtl, 1, 720);
  const lookaheadInput = numInput(savedVals.lookahead, 0, 40);
  const gateMarginInput = numInput(savedVals.margin, 0, 8000, 200);
  const countTriggerInput = numInput(savedVals.countAt, 1, 200);
  const triggerModeSelect = el("select", { className: "sg-civ-settings-select" }, [
    el("option", { value: "distance", text: "按距离(px)" }),
    el("option", { value: "count", text: "按张数(滚过第M张)" }),
  ]);
  triggerModeSelect.value = savedVals.mode;

  const syncTriggerModeUI = () => {
    const isCount = triggerModeSelect.value === "count";
    gateMarginInput.disabled = isCount;
    countTriggerInput.disabled = !isCount;
  };
  triggerModeSelect.addEventListener("change", syncTriggerModeUI);
  syncTriggerModeUI();

  /* 后台两项：以后端 config.json 为准，打开弹窗时读一次回显 */
  maFetch("/malora_civitai/preload_settings")
    .then((r) => r.json())
    .then((d) => {
      if (!d || d.status !== "success") return;
      if (d.prewarm_count !== undefined) {
        prewarmCountInput.value = String(clampInt(d.prewarm_count, 0, 120, 24));
      }
      if (d.image_concurrency !== undefined) {
        imageConcurrencyInput.value = String(clampInt(d.image_concurrency, 2, 64, 32));
      }
    })
    .catch(() => { /* 后端未更新/未重启时保持本地缓存值 */ });

  const preloadCard = el("div", { className: "sg-civ-settings-card" }, [
    el("h3", { text: "预加载" }),
    kvRow("每批加载张数（首屏）：", preloadCountInput, "10~60；每次拉取的条数"),
    kvRow("后台预热张数：", prewarmCountInput, "0=关闭预热；新图越多建议越大"),
    kvRow("图片并发数：", imageConcurrencyInput, "2~64，建议 16~32"),
    kvRow("取图尺寸(px)：", thumbWidthInput, "所有站源统一：下载缩略图的像素宽度；越大越清晰越慢，默认 200"),
    kvRow("滚动前瞻张数：", lookaheadInput, "滚到某张时提前下载后面 N 张，0=关闭"),
    kvRow("预加载触发距离(px)：", gateMarginInput, "越大越早开始加载图片，越占带宽；按张数模式下无效"),
    kvRow("触发方式：", triggerModeSelect, ""),
    kvRow("滚过第几张触发：", countTriggerInput, "滚动进入视口的图累计到第 M 张后，才开始提前下载后面 N 张"),
  ]);
  const cacheCard = el("div", { className: "sg-civ-settings-card" }, [
    el("h3", { text: "缓存" }),
    el("h4", { text: "缓存张数（所有站源统一设置，各站单独计数、互不挤占）", className: "sg-civ-settings-hint" }),
    kvRow("历史缓存张数：", cacheHistoryInput, "各站各存多少条历史，默认 100"),
    kvRow("工作流缓存张数：", cacheWorkflowInput, "各站工作流列表页缓存多少张，默认 500"),
    kvRow("收藏夹缓存张数：", cacheFavoritesInput, "各站收藏夹列表页缓存多少张，默认 500"),
    kvRow("普通卡片缓存张数：", cacheCardInput, "各站普通列表（含作者）缓存多少张，默认 2000"),
    el("h4", { text: "后台缩略图缓存（所有站源共用同一套磁盘缓存）", className: "sg-civ-settings-hint" }),
    kvRow("每站缩略图张数上限：", thumbCacheSiteInput, "C/D/G/P + other 各站独立，默认 1500 张/站"),
    kvRow("全部缩略图总容量兜底(MB)：", thumbCacheMaxMbInput, "超过后按最旧优先淘汰，默认 500 MB"),
    kvRow("缩略图有效期(小时)：", thumbCacheTtlInput, "超过后重新取图，默认 24 小时"),
    el("h4", { text: "放大镜大图缓存（查看大图专用的独立磁盘缓存，与缩略图分开计数/容量/有效期）", className: "sg-civ-settings-hint" }),
    kvRow("每站大图张数上限：", bigCacheSiteInput, "C/D/G/P + other 各站独立，默认 200 张/站"),
    kvRow("全部大图总容量上限(MB)：", bigCacheMaxMbInput, "超过后按最旧优先淘汰，默认 500 MB"),
    kvRow("大图有效期(小时)：", bigCacheTtlInput, "超过后重新取图，默认 72 小时"),
    el("h4", { text: "浏览器端图片缓存", className: "sg-civ-settings-hint" }),
    kvRow("内存 blob 常驻上限(张)：", memBlobMaxInput, "切工作流零等待的内存层，超限回收最旧，默认 1500 张"),
    kvRow("浏览器图片缓存有效期(小时)：", browserCacheTtlInput, "Cache API 仅按有效期清理，不按张数限制，默认 24 小时"),
  ]);

  async function savePreload() {
    const count = clampInt(preloadCountInput.value, 10, 60, 50);
    const prewarm = clampInt(prewarmCountInput.value, 0, 120, 24);
    const concurrency = clampInt(imageConcurrencyInput.value, 2, 64, 32);
    const thumb = clampInt(thumbWidthInput.value, 96, 512, 200);
    const cacheHistory = clampInt(cacheHistoryInput.value, 10, 5000, 100);
    const cacheWorkflow = clampInt(cacheWorkflowInput.value, 20, 20000, 500);
    const cacheFavorites = clampInt(cacheFavoritesInput.value, 20, 20000, 500);
    const cacheCard = clampInt(cacheCardInput.value, 20, 20000, 2000);
    const thumbCacheSite = clampInt(thumbCacheSiteInput.value, 100, 20000, 1500);
    const thumbCacheMaxMb = clampInt(thumbCacheMaxMbInput.value, 50, 5000, 500);
    const thumbCacheTtl = clampInt(thumbCacheTtlInput.value, 1, 720, 24);
    const bigCacheSite = clampInt(bigCacheSiteInput.value, 10, 20000, 200);
    const bigCacheMaxMb = clampInt(bigCacheMaxMbInput.value, 50, 5000, 500);
    const bigCacheTtl = clampInt(bigCacheTtlInput.value, 1, 720, 72);
    const memBlobMax = clampInt(memBlobMaxInput.value, 100, 10000, 1500);
    const browserCacheTtl = clampInt(browserCacheTtlInput.value, 1, 720, 24);
    const lookahead = clampInt(lookaheadInput.value, 0, 40, 10);
    const margin = clampInt(gateMarginInput.value, 0, 8000, 1200);
    const mode = triggerModeSelect.value === "count" ? "count" : "distance";
    const countAt = clampInt(countTriggerInput.value, 1, 200, 8);

    preloadCountInput.value = String(count);
    prewarmCountInput.value = String(prewarm);
    imageConcurrencyInput.value = String(concurrency);
    thumbWidthInput.value = String(thumb);
    cacheHistoryInput.value = String(cacheHistory);
    cacheWorkflowInput.value = String(cacheWorkflow);
    cacheFavoritesInput.value = String(cacheFavorites);
    cacheCardInput.value = String(cacheCard);
    thumbCacheSiteInput.value = String(thumbCacheSite);
    thumbCacheMaxMbInput.value = String(thumbCacheMaxMb);
    thumbCacheTtlInput.value = String(thumbCacheTtl);
    bigCacheSiteInput.value = String(bigCacheSite);
    bigCacheMaxMbInput.value = String(bigCacheMaxMb);
    bigCacheTtlInput.value = String(bigCacheTtl);
    memBlobMaxInput.value = String(memBlobMax);
    browserCacheTtlInput.value = String(browserCacheTtl);
    lookaheadInput.value = String(lookahead);
    gateMarginInput.value = String(margin);
    countTriggerInput.value = String(countAt);

    writeStoredJson(CIV_PRELOAD_COUNT_KEY, count);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.lookahead, lookahead);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.margin, margin);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.mode, mode);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.countAt, countAt);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.thumb, thumb);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.cacheLimits, { history: cacheHistory, workflow: cacheWorkflow, favorites: cacheFavorites, normal: cacheCard });
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.thumbCacheSite, thumbCacheSite);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.thumbCacheMaxMb, thumbCacheMaxMb);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.thumbCacheTtl, thumbCacheTtl);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.bigCacheSite, bigCacheSite);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.bigCacheMaxMb, bigCacheMaxMb);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.bigCacheTtl, bigCacheTtl);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.memBlobMax, memBlobMax);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.browserCacheTtl, browserCacheTtl);
    writeStoredJson(SG_SHARED_PRELOAD_KEYS.imageCacheCfg, { memBlobMax: memBlobMax, ttlHours: browserCacheTtl });
    /* 历史张数后端也要用（记录时裁剪）：把 4 项同步进 ui_settings（先读后合并，避免覆盖其它设置） */
    (async () => {
      try {
        const j = await (await maFetch("/malora_gallery/ui_settings")).json();
        const body = Object.assign({}, j.settings || {}, {
          cache_history_count: cacheHistory, cache_workflow_count: cacheWorkflow,
          cache_favorites_count: cacheFavorites, cache_card_count: cacheCard,
          thumb_cache_site_count: thumbCacheSite, thumb_cache_max_mb: thumbCacheMaxMb,
          thumb_cache_ttl_hours: thumbCacheTtl,
          big_cache_site_count: bigCacheSite, big_cache_max_mb: bigCacheMaxMb,
          big_cache_ttl_hours: bigCacheTtl,
          browser_mem_blob_max: memBlobMax,
          browser_image_cache_ttl_hours: browserCacheTtl,
        });
        await maFetch("/malora_gallery/ui_settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      } catch (e) { /* 忽略 */ }
    })();
    writeStoredJson("super_civ_prewarm_count", prewarm);
    writeStoredJson("super_civ_image_concurrency", concurrency);

    const feed = maSpace.SGFeed;
    try { feed?.setLookaheadCards?.(lookahead); } catch (e) { /* 忽略 */ }
    try { feed?.setGateRootMargin?.(margin); } catch (e) { /* 忽略 */ }
    try { feed?.setGateTriggerMode?.(mode); } catch (e) { /* 忽略 */ }
    try { feed?.setCountTriggerAt?.(countAt); } catch (e) { /* 忽略 */ }
    try { feed?.setThumbWidth?.(thumb); } catch (e) { /* 忽略 */ }
    try { feed?.setCacheLimits?.({ history: cacheHistory, workflow: cacheWorkflow, favorites: cacheFavorites, normal: cacheCard }); } catch (e) { /* 忽略 */ }
    try { feed?.setImageCacheConfig?.({ memBlobMax: memBlobMax, ttlHours: browserCacheTtl }); } catch (e) { /* 忽略 */ }

    try {
      const response = await maFetch("/malora_civitai/preload_settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prewarm_count: prewarm, image_concurrency: concurrency }),
      });
      const data = await response.json();
      if (!response.ok || !data || data.status !== "success") {
        throw new Error((data && data.message) || ("HTTP " + response.status));
      }
      say("已保存");
    } catch (e) {
      say("已保存本地；后端未生效（需重启 ComfyUI）：" + (e && e.message ? e.message : e));
    }
  }

  /* ---------- 侧边栏大对话框骨架 ---------- */
  const sidebar = el("div", { className: "sg-civ-settings-sidebar" });
  const content = el("div", { className: "sg-civ-settings-content" });
  const placeholderSection = (title) => el("div", { className: "sg-civ-settings-card" }, [
    el("h3", { text: title }),
    el("span", { className: "sg-civ-settings-hint", text: "C 站暂无此分区的设置。" }),
  ]);
  const sections = {
    general: { title: "通用", icon: ICONS.settings, elements: [placeholderSection("通用")] },
    user: { title: "用户", icon: ICONS.user, elements: userCards },
    content: { title: "内容", icon: ICONS.image, elements: [placeholderSection("内容")] },
    prompt: { title: "提示词", icon: ICONS.filter, elements: [placeholderSection("提示词")] },
    ui: { title: "界面", icon: ICONS.eye, elements: [placeholderSection("界面")] },
    preload: { title: "预加载", icon: ICONS.refresh, elements: [preloadCard] },
    cache: { title: "缓存", icon: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>', elements: [cacheCard] },
  };
  const setActiveSection = (key) => {
    sidebar.querySelectorAll(".sg-civ-settings-sidebtn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.key === key);
    });
    content.innerHTML = "";
    const sec = sections[key];
    if (sec && sec.elements.length) sec.elements.forEach((node) => content.appendChild(node));
  };
  Object.keys(sections).forEach((key) => {
    const sec = sections[key];
    const btn = el("button", {
      type: "button",
      className: "sg-civ-settings-sidebtn",
      dataset: { key },
      onClick: () => setActiveSection(key),
    }, [
      el("span", { className: "sg-civ-settings-sideicon", html: sec.icon }),
      el("span", { text: sec.title }),
    ]);
    sidebar.appendChild(btn);
  });
  setActiveSection("user");

  const closeBtn = SG_UI.iconBtn(ICONS.close, "关闭");
  const head = el("div", { className: "sg-civ-settings-head" }, [
    el("h2", { text: "C站设置" }),
    SG_UI.spacer(),
    closeBtn,
  ]);
  const saveBtn = el("button", { type: "button", className: "sg-civ-settings-save", text: "保存" });
  const closeFooterBtn = SG_UI.btn({ text: "关闭" });
  const foot = el("div", { className: "sg-civ-settings-foot" }, [
    status,
    SG_UI.spacer(),
    closeFooterBtn,
    saveBtn,
  ]);
  const box = SG_UI.panel([
    head,
    el("div", { className: "sg-civ-settings-main" }, [sidebar, content]),
    foot,
  ], { className: "sg-civ-settings-dialog" });
  const overlay = el("div", { className: "sg-dialog-overlay" }, [box]);

  const onKey = (ev) => {
    if (ev.key === "Escape") close();
  };
  const onBackdrop = (ev) => {
    if (ev.target === overlay) close();
  };
  overlay.addEventListener("mousedown", onBackdrop);
  document.addEventListener("keydown", onKey);
  function close() {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
    civFavSync.subscribers.delete(render);
    clearTimeout(statusTimer);
    if (civSettingsClose === close) civSettingsClose = null;
  }
  closeBtn.addEventListener("click", close);
  closeFooterBtn.addEventListener("click", close);
  saveBtn.addEventListener("click", savePreload);
  civSettingsClose = close;
  civFavSync.subscribers.add(render);
  render(civFavSync);
  (document.body || document.documentElement).append(overlay);
  // 打开时按后端刷新一次（设置可能已被别处改过）
  civFavSync.load();
}

const qs = (root, key) => root.querySelector(`[data-filter-key="${key}"]`);
const textOf = (node) => (node?.textContent || "").replace(/\s+/g, "").trim();

/* 上游的选项文案是「安全 (None)」这种「中文 + 英文枚举」，
   面板里只显示中文，英文枚举仍留在 option.value 里发给后端。 */
/* OR/AND 按钮守卫：上游只认 textContent === "OR"，页面别处的文本改写会让它失准 */
function normalizeMode(btn) {
  if (!btn || btn.dataset.sgModeGuard === "1") return;
  btn.dataset.sgModeGuard = "1";
  const fix = () => {
    const t = (btn.textContent || "").trim().toUpperCase();
    if (t !== "OR" && t !== "AND") btn.textContent = "OR";
  };
  fix();
  btn.addEventListener("click", fix, true);
  try {
    new MutationObserver(fix).observe(btn, { childList: true, characterData: true, subtree: true });
  } catch (_) { /* 环境不支持就只靠点击前纠正 */ }
}

/* 上游会在首帧之后重新灌一遍 option（比如底模列表），文案回到英文，
   下一次换肤再翻成中文 —— 用户看到的就是"先英文再中文"跳一下。
   这里直接盯住每个 select 的子节点，新 option 一落地就立刻中文化。 */
function watchSelectLabels(root, controls, select) {
  if (!select || select.__sgTidyWatched) return;
  select.__sgTidyWatched = true;
  try {
    new MutationObserver(() => {
      tidyOptions(select);
      applyFilterMirror(root, controls);
    }).observe(select, { childList: true, subtree: true, characterData: true });
  } catch (e) { /* 环境不支持就算了 */ }
}

/* 下拉选项的英文 → 中文：
   上游的 option 文案先是英文（All / None / Most Reactions …），它是异步翻译的，
   所以会看到"先英文再中文"跳一下。这里用一份本地词表，英文一出现就地换成中文；
   同时把上游最终的中文记下来（key = 下拉键|value），下次（含新模型名）直接复用。 */
const OPT_LABEL_KEY = "sg_civ_opt_labels";
const OPT_LABEL_SEED = {
  nsfw: { all: "全部", safe: "安全", restricted: "限制" },
  sort: { "Most Reactions": "最多反应", "Most Collected": "最多收藏", "Most Comments": "最多评论", Newest: "最新发布" },
  period: { AllTime: "所有时间", Year: "最近一年", Month: "最近一月", Week: "最近一周", Day: "今天" },
  baseModels: { "": "所有", All: "所有" },
  tags: { "": "无" },
};

function readOptLabels() {
  try { return JSON.parse(maStore.getItem(OPT_LABEL_KEY) || "{}"); } catch (e) { return {}; }
}
function writeOptLabels(map) {
  try { maStore.setItem(OPT_LABEL_KEY, JSON.stringify(map)); } catch (e) { /* 忽略 */ }
}

function tidyOptions(select) {
  if (!select || !select.options) return;
  const CJK = /[\u3400-\u9fff]/;
  const key = select.dataset ? select.dataset.filterKey || "" : "";
  const learned = readOptLabels();
  const seed = OPT_LABEL_SEED[key] || {};
  let dirty = false;
  for (const opt of select.options) {
    let t = (opt.textContent || "").trim();
    /* “安全 (None)” → “安全” */
    const m = /^(.+?)\s*\(([A-Za-z][^)]*)\)\s*$/.exec(t);
    if (m) t = m[1].trim();
    /* “无人-NO HUMANS” / “无-NONE” → “无人” / “无”（只剥中文后面的英文注释，纯英文选项不动） */
    const g = /^(.+?)\s*-\s*[A-Za-z][A-Za-z0-9 \-–&'’.]*$/.exec(t);
    if (g && CJK.test(g[1])) t = g[1].trim();

    if (t && !CJK.test(t)) {
      /* 还是英文：本地词表 / 种子表里查中文，查到立刻换 */
      const lk = key + "|" + opt.value;
      const hit = learned[lk] || seed[opt.value] || seed[t];
      if (hit) t = hit;
    } else if (t && CJK.test(t)) {
      /* 上游给出中文了：记下来（含新出现的模型名），下次不用再等它翻 */
      const lk = key + "|" + opt.value;
      if (learned[lk] !== t) { learned[lk] = t; dirty = true; }
    }
    if (t && t !== opt.textContent) opt.textContent = t;
  }
  if (dirty) writeOptLabels(learned);
}

/* ===== 筛选记忆 ===== */
/* 上游的筛选值来自 /get_ui_state（异步），首帧只能按默认值画 —— 那就是"闪一下"。
   这里在本地留一份镜像：用户改过就记下来，下次首帧直接把镜像写回控件，
   之后上游异步回来再写一遍同样的值，视觉上不再变动。 */
const FILTER_MIRROR_KEY = "sg_civ_filter_mirror";

function scopeId(root) {
  const host = root.closest("[data-node-id]") || root.closest(".lg-node") || root.closest("[data-id]");
  if (!host) return "g";
  return host.getAttribute("data-node-id") || host.getAttribute("data-id") || host.id || "g";
}

function readMirror(root) {
  try {
    const all = JSON.parse(maStore.getItem(FILTER_MIRROR_KEY) || "{}");
    /* __last 是"上一次用户设定"，跨节点/跨工作流都成立；节点 id 每次加载都会变，
       所以按 id 存的只当补充。 */
    return all.__last || all[scopeId(root)] || {};
  } catch (e) { return {}; }
}

function snapshotFilters(controls) {
  const snap = {};
  for (const el of controls.querySelectorAll(".lywma-civitai-filter")) {
    const key = el.dataset.filterKey;
    if (!key) continue;
    if (el.tagName === "SELECT") snap[key] = el.value;
    else if (el.type === "checkbox") snap[key] = el.checked;
  }
  return snap;
}

function applyFilterMirror(root, controls) {
  const saved = readMirror(root);
  if (!saved || !Object.keys(saved).length) return;
  for (const el of controls.querySelectorAll(".lywma-civitai-filter")) {
    const key = el.dataset.filterKey;
    if (!key || !(key in saved)) continue;
    if (el.tagName === "SELECT") {
      const v = saved[key];
      if (v !== undefined && Array.from(el.options).some((o) => o.value === v)) el.value = v;
    } else if (el.type === "checkbox") {
      el.checked = Boolean(saved[key]);
    }
  }
}

function watchFilterMirror(root, controls) {
  if (controls.__sgMirrorWatched) return;
  controls.__sgMirrorWatched = true;
  const save = () => {
    try {
      const all = JSON.parse(maStore.getItem(FILTER_MIRROR_KEY) || "{}");
      const snap = snapshotFilters(controls);
      all[scopeId(root)] = snap;
      all.__last = snap;
      maStore.setItem(FILTER_MIRROR_KEY, JSON.stringify(all));
    } catch (e) { /* 忽略 */ }
  };
  controls.addEventListener("change", save, true);
  /* 用户改过才有 change；只是"打开过"，值是由上游 /get_ui_state 异步写进来的，
     所以等它落定（约 2.5s）再存一份，并在页面要关/切走时补存一次。 */
  setTimeout(save, 2500);
  if (!maSpace.__sgMirrorUnloadHooked) {
    maSpace.__sgMirrorUnloadHooked = true;
    window.addEventListener("pagehide", () => {
      document.querySelectorAll(".lywma-civitai-gallery-controls").forEach((c) => {
        try { c.__sgMirrorSave?.(); } catch (e) { /* 忽略 */ }
      });
    });
  }
  controls.__sgMirrorSave = save;
}

/* 上游首帧之后会去 /get_ui_state 拉真实筛选值。把这次响应顺手记进镜像，
   这样连"第一次打开"也能在下一帧就按记忆态画，不用等用户改过一次。 */
function hookUiStateMirror() {
  if (maSpace.__sgUiStateHooked || typeof maSpace.fetch !== "function") return;
  maSpace.__sgUiStateHooked = true;
  const orig = maSpace.fetch;
  maSpace.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const p = orig.apply(this, arguments);
    if (url.indexOf("/get_ui_state") !== -1 && p && typeof p.then === "function") {
      p.then((res) => {
        try {
          res.clone().json().then((data) => {
            if (!data || typeof data !== "object") return;
            const keys = ["nsfw", "sort", "period", "baseModels", "tags", "showFavorites", "showNoPrompt", "showVideo"];
            const snap = {};
            for (const k of keys) if (k in data) snap[k] = data[k];
            if (!Object.keys(snap).length) return;
            const all = JSON.parse(maStore.getItem(FILTER_MIRROR_KEY) || "{}");
            all.__last = { ...(all.__last || {}), ...snap };
            maStore.setItem(FILTER_MIRROR_KEY, JSON.stringify(all));
          }).catch(() => {});
        } catch (e) { /* 忽略 */ }
      }).catch(() => {});
    }
    return p;
  };
}

/* 多重筛选（收藏 × 作者等组合）：开启后收藏请求注入 username 参数，
   后端 get_favorites_images 会按作者过滤。上游收藏分支本身不带 username，
   只能在 fetch 层补。 */
function installMultifilterFetchHook() {
  if (maSpace.__sgMultiFilterHooked || typeof maSpace.fetch !== "function") return;
  maSpace.__sgMultiFilterHooked = true;
  const orig = maSpace.fetch;
  maSpace.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (url.indexOf("get_favorites_images") !== -1
          && maStore.getItem(MULTIFILTER_KEY) === "1") {
        /* 扫描所有画廊节点的作者输入，取最后一个非空值。
           （单节点场景取到的一定是它；多节点时各节点收藏相同，作者过滤取
           任一非空输入都比丢掉强。） */
        let user = "";
        document.querySelectorAll('[data-filter-key="username"]').forEach((inp) => {
          const v = (inp.value || "").trim();
          if (v) user = v;
        });
        if (user && url.indexOf("username=") === -1) {
          const sep = url.indexOf("?") === -1 ? "?" : "&";
          const newUrl = `${url}${sep}username=${encodeURIComponent(user)}`;
          return orig.call(this, newUrl, init);
        }
      }
    } catch (e) { /* 注入失败按原请求放行 */ }
    return orig.apply(this, arguments);
  };
}

/* 作者模式的兜底：界面只负责置灰，真正按无限制取数在这里做 ——
   带 username 的图片请求统一改写成 nsfw=all（全部 5 档）、period=AllTime（下拉显示值不动）；
   另外 /get_ui_state 回写值后，把禁用态再锁一遍，避免上游重置控件。 */
function installAuthorUnlimitedHook() {
  if (maSpace.__sgAuthorUnlimitedHooked || typeof maSpace.fetch !== "function") return;
  maSpace.__sgAuthorUnlimitedHooked = true;
  const orig = maSpace.fetch;
  const relock = () => {
    document.querySelectorAll(".lywma-civitai-gallery-controls").forEach((c) => {
      if (c.classList.contains("sg-panel")) syncAuthorLock(c);
    });
  };
  maSpace.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (url.indexOf("/get_ui_state") !== -1) {
      setTimeout(relock, 0);
      setTimeout(relock, 800);
    }
    if (url.indexOf("/malora_civitai/images") !== -1) {
      try {
        const u = new URL(url, location.href);
        if ((u.searchParams.get("username") || "").trim()) {
          if (u.searchParams.has("nsfw")) u.searchParams.set("nsfw", "all");
          if (u.searchParams.has("period")) u.searchParams.set("period", "AllTime");
          return orig.call(this, u.pathname + u.search, init);
        }
      } catch (e) { /* 解析失败按原请求放行 */ }
    }
    return orig.apply(this, arguments);
  };
}

/* ===== 工具条 ===== */

/* ——— 「历史」用的节点定位/选中写回 ———
   本层只操作 DOM，需要 node 时按「哪个节点的 DOM 里含这个 root」反查；
   写选择的方式与上游点击卡片完全一致：properties.selection_data + 隐藏 widget。 */
function findGalleryNode(root) {
  const nodes = (window.app && window.app.graph && window.app.graph._nodes) || [];
  for (const n of nodes) {
    if (!n || !n.widgets) continue;
    for (const w of n.widgets) {
      if (w && w.element && (w.element === root || w.element.contains(root))) return n;
    }
  }
  /* 兜底：个别版本 DOM widget 不挂 element，用节点的 domElement 反查 */
  for (const n of nodes) {
    if (n && n.domElement && n.domElement.contains && n.domElement.contains(root)) return n;
  }
  return null;
}

function readSelectedItem(node) {
  try {
    const raw = node && node.properties && node.properties.selection_data;
    if (!raw) return null;
    return (JSON.parse(raw) || {}).item || null;
  } catch (e) {
    return null;
  }
}

function applyHistoryEntry(root, entry) {
  const node = findGalleryNode(root);
  if (!node) throw new Error("找不到画廊节点");
  const item = entry && entry.item;
  if (!item || item.id === undefined) throw new Error("历史记录缺少图片数据");
  const out = (node.outputs || []).find((o) => o.name === "image");
  const download = !!(out && out.links && out.links.length > 0);
  const payload = JSON.stringify({ item, download_image: download });
  node.setProperty("selection_data", payload);
  const widget = (node.widgets || []).find((w) => w.name === "selection_data");
  if (widget) {
    widget.value = payload;
    try { widget.callback && widget.callback(); } catch (e) { /* 忽略 */ }
  }
  try { window.app.graph.setDirtyCanvas(true, true); } catch (e) { /* 忽略 */ }
}

function syncAuthorLock(controls) {
  /* 作者模式：分级 / 时间只置灰禁用，显示值和用户选择一律不动；
     退出作者模式时按「上游原本是否禁用」还原。 */
  const username = qs(controls, "username");
  const on = !!(username && username.value.trim());
  for (const key of AUTHOR_LOCK) {
    const node = qs(controls, key);
    if (!node || node.tagName !== "SELECT") continue;
    if (on) {
      if (!node.__sgAuthorLocked) {
        node.__sgAuthorLocked = true;
        node.__sgPrevDisabled = node.disabled;
      }
      node.disabled = true;
      node.title = "作者搜索：此项已锁定（按无限制请求）";
    } else if (node.__sgAuthorLocked) {
      node.__sgAuthorLocked = false;
      node.disabled = !!node.__sgPrevDisabled;
      node.title = SELECT_LABELS[key];
      node.__sgPrevDisabled = false;
    }
  }
}

function buildToolbar(root, controls) {
  if (controls.classList.contains("sg-panel")) return;

  /* 历史按钮的视觉同步函数：提升到函数作用域，供 exclusivePick（在下面各 if 块之外）调用，
     否则 exclusivePick 里访问不到块内的 syncHistoryBtn，历史按钮不会变灰。 */
  let syncHistoryBtn = null;

  /* —— 采集：先把上游控件全部取出来（引用在手，搬家不掉事件） —— */
  const fields = {};
  for (const key of SELECT_KEYS) fields[key] = qs(controls, key);
  const username = qs(controls, "username");
  const noPrompt = qs(controls, "showNoPrompt");
  const showVideo = qs(controls, "showVideo");
  const showFav = qs(controls, "showFavorites");
  const editPrompt = controls.querySelector(".lywma-civitai-edit-prompt-toggle");
  const nsfwToggle = controls.querySelector(".lywma-civitai-nsfw-toggle-btn");
  // 上游在 init 末尾用 querySelector("button") 取刷新按钮，顺序不能变
  const refresh = controls.querySelector("button");
  if (!refresh) return;

  /* —— 第一行：检索条件 —— */
  const filterRow = SG_UI.row();
  for (const key of SELECT_KEYS) {
    const node = fields[key];
    if (!node) continue;
    SG_UI.adopt(node, "sg-select");
    node.title = node.title || SELECT_LABELS[key];
    tidyOptions(node);
    watchSelectLabels(root, controls, node);
    /* 字段名（分类/排序/时间/底模/标签）不再显示，五个下拉均分第一行宽度，不留空档 */
    filterRow.append(SG_UI.field("", node, { className: "sg-field--auto" }));
  }
  filterRow.append(SG_UI.spacer());

  SG_UI.adopt(refresh, "sg-btn sg-btn--icon");
  refresh.innerHTML = ICONS.refresh;
  refresh.title = "刷新";
  filterRow.append(refresh);

  /* 「同步C站收藏」按钮是上游画廊建在刷新按钮后面的（只有开了同步才显示）。
     下面会清空 controls，所以必须先把它搬进行里，否则跟着被清掉。 */
  const syncBtn = controls.querySelector(".lywma-civitai-fav-sync-btn");
  if (syncBtn) {
    SG_UI.adopt(syncBtn, "sg-btn sg-btn--sm sg-civ-sync-btn");
    filterRow.append(syncBtn);
  }
  /* 齿轮：C站设置（同步开关 / API Key / 同步哪个收藏夹） */
  filterRow.append(SG_UI.iconBtn(ICONS.settings, "C站设置", openCivSettings));

  /* —— 第二行：开关 —— */
  const toggleRow = SG_UI.row();
  /* 这三个控件上游要读值（按 .lywma-civitai-filter / .lywma-civitai-edit-prompt-toggle 查询），
     所以不能删节点，只把它们移进隐藏容器：界面不显示，行为保持原样。 */
  const hiddenHolder = document.createElement("div");
  hiddenHolder.className = "sg-hidden-controls";
  hiddenHolder.style.display = "none";
  const HIDDEN_KEYS = new Set(["showNoPrompt", "showVideo"]);
  for (const [key, input] of [["showNoPrompt", noPrompt], ["showVideo", showVideo], ["showFavorites", showFav]]) {
    if (!input) continue;
    SG_UI.adopt(input, "lywma-civitai-filter");
    if (HIDDEN_KEYS.has(key)) { hiddenHolder.append(input); continue; }
    toggleRow.append(SG_UI.check(CHECK_LABELS[key], { input, title: CHECK_LABELS[key] }));
  }
  if (editPrompt) hiddenHolder.append(editPrompt);

  /* 「工作流」是本插件的能力，不是上游控件：自己建，状态存本地 */
  let onlyWorkflow = maStore.getItem(WF_ONLY_KEY) === "1";
  const wfLabel = document.createElement("label");
  const wfBox = document.createElement("input");
  wfBox.type = "checkbox";
  wfBox.className = "sg-only-workflow-checkbox";
  wfBox.checked = onlyWorkflow;
  /* 互斥模式（多重筛选关闭）：图片收藏 / 工作流 / 作者 只能选一项，
     后选的会取消前面选的。激活某项时调用 exclusivePick(source) 清掉其余两项。 */
  const multiOn = () => maStore.getItem(MULTIFILTER_KEY) === "1";
  const fire = (node, type) => node && node.dispatchEvent(new Event(type, { bubbles: true }));
  function exclusivePick(source) {
    /* 历史是一种画廊模式：切到收藏夹/工作流/作者时退出历史（触发上游重载）。
       source==="history" 时保留历史模式本身。 */
    const HISTORY_KEY = "super_civ_history_mode";
    if (source !== "history" && maStore.getItem(HISTORY_KEY) === "1") {
      try { maStore.setItem(HISTORY_KEY, "0"); } catch (e) { /* 忽略 */ }
      // 同步历史按钮变回灰色（否则会残留蓝色高亮）
      try { if (syncHistoryBtn) syncHistoryBtn(); } catch (e) { /* 忽略 */ }
      root.dispatchEvent(new CustomEvent("sg-history-change", { bubbles: true }));
    }
    /* 进入历史是互斥数据源：历史只显示运行时加载过的图，不能和收藏/工作流/作者叠加。
       所以这一步在 multiOn() 之前无条件执行 —— 即使开了多重筛选也要清掉其它模式。 */
    if (source === "history") {
      if (showFav && showFav.checked) { showFav.checked = false; fire(showFav, "change"); }
      if (wfBox.checked) { wfBox.checked = false; fire(wfBox, "change"); }
      if (username && username.value.trim()) {
        username.value = "";
        fire(username, "input"); fire(username, "change");
        fire(username, new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
      return;
    }
    if (multiOn()) return;   // 多重筛选开启：不互斥
    if (source !== "fav" && showFav && showFav.checked) {
      showFav.checked = false; fire(showFav, "change");
    }
    if (source !== "workflow" && wfBox.checked) {
      wfBox.checked = false; fire(wfBox, "change");
    }
    if (source !== "author" && username && username.value.trim()) {
      username.value = "";
      fire(username, "input"); fire(username, "change");
      fire(username, new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
  }

  wfBox.addEventListener("change", () => {
    onlyWorkflow = wfBox.checked;
    try { maStore.setItem(WF_ONLY_KEY, onlyWorkflow ? "1" : "0"); } catch (e) { /* 忽略 */ }
    root.classList.toggle("sg-only-workflow", onlyWorkflow);
    markWorkflowCards(root);
    if (wfBox.checked) exclusivePick("workflow");
    /* 服务端真实筛选：通知上游画廊重新拉数据（workflow=1），而不是本地隐藏。
       这样卡片是"筛后重排、铺满网格"，不会留下空白坑。 */
    root.dispatchEvent(new CustomEvent("sg-workflow-change", { bubbles: true }));
  });

  /* 图片收藏：互斥模式下勾选时，取消「工作流」和「作者」 */
  if (showFav) {
    showFav.addEventListener("change", () => {
      if (showFav.checked) exclusivePick("fav");
    });
  }
  /* 作者输入：互斥模式下输入作者名时，取消「图片收藏」和「工作流」 */
  if (username) {
    username.addEventListener("input", () => {
      if (username.value.trim()) exclusivePick("author");
      syncAuthorLock(controls);
    });
  }
  const wfCheck = SG_UI.check("工作流", { input: wfBox, title: "只显示带可加载工作流的图片（服务端筛选，自动铺满网格）" });
  toggleRow.append(wfCheck);

  /* 作者写在第 2 行：第 1 行留给 5 个筛选下拉，窄节点也不会把文案挤成省略号 */
  if (username) {
    SG_UI.adopt(username, "sg-input");
    username.placeholder = "作者名";
    username.title = "按作者筛选";
    username.style.width = "96px";
    username.style.flex = "0 1 96px";
    /* 输入框内嵌「×」清空按钮：作者搜索一键撤销。空值时隐藏。 */
    const authorWrap = el("div", {
      className: "sg-author-wrap",
      style: { position: "relative", display: "flex", flex: "0 1 96px" },
    });
    username.style.flex = "1 1 auto";
    username.style.width = "100%";
    username.style.paddingRight = "20px";
    const authorClear = el("button", {
      type: "button",
      className: "sg-author-clear",
      title: "清空作者筛选",
      html: ICONS.close,
      style: {
        position: "absolute", right: "4px", top: "50%", transform: "translateY(-50%)",
        width: "16px", height: "16px", padding: "0", border: "0", borderRadius: "50%",
        background: "transparent", color: "rgba(255,255,255,.6)", cursor: "pointer",
        display: "none", alignItems: "center", justifyContent: "center",
      },
      onclick: (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        username.value = "";
        username.dispatchEvent(new Event("input", { bubbles: true }));
        username.dispatchEvent(new Event("change", { bubbles: true }));
        username.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        authorClear.style.display = "none";
        username.focus();
      },
    });
    username.addEventListener("input", () => {
      authorClear.style.display = username.value ? "flex" : "none";
    });
    authorWrap.append(username, authorClear);
    const authorField = SG_UI.field("", authorWrap, { title: "按作者筛选" });
    toggleRow.append(authorField);

    /* 多重筛选开关（放作者输入框右边）：默认关闭=三项互斥；开启=可多选 */
    const multiBtn = el("button", {
      type: "button",
      className: "sg-btn sg-btn--sm sg-multifilter-btn",
      title: "多重筛选：开启后「图片收藏」「工作流」「作者」可同时生效；关闭则三选一互斥",
      style: { flex: "0 0 auto", minWidth: "72px" },
      onclick: () => {
        const on = multiOn();
        maStore.setItem(MULTIFILTER_KEY, on ? "0" : "1");
        updateMultiBtn();
      },
    });
    const updateMultiBtn = () => {
      const on = multiOn();
      multiBtn.classList.toggle("is-active", on);
      multiBtn.textContent = on ? "多重筛选✓" : "多重筛选";
    };
    updateMultiBtn();
    toggleRow.append(multiBtn);

    /* 「历史」模式胶囊：像图片收藏一样是一种画廊模式，点一下把历史图加载进主网格，
       再点一下退出。不是浮层，卡片/按钮/缓存/网格全部复用正常画廊。 */
    const HISTORY_KEY = "super_civ_history_mode";
    const historyBtn = el("button", {
      className: "sg-btn sg-btn--sm sg-history-mode-btn",
      title: "历史：这个节点跑工作流时加载过的图（最多 100 条）",
    });
    historyBtn.textContent = "历史";
    syncHistoryBtn = () => {
      const on = maStore.getItem(HISTORY_KEY) === "1";
      historyBtn.classList.toggle("is-active", on);
      historyBtn.classList.toggle("active", on);
    };
    historyBtn.addEventListener("click", () => {
      const on = maStore.getItem(HISTORY_KEY) !== "1";
      try { maStore.setItem(HISTORY_KEY, on ? "1" : "0"); } catch (e) { /* 忽略 */ }
      if (on) exclusivePick("history");
      syncHistoryBtn();
      // 通知上游画廊按新模式重新拉数据（走 loadPage 的历史分支）
      root.dispatchEvent(new CustomEvent("sg-history-change", { bubbles: true }));
    });
    syncHistoryBtn();
    if (authorField) toggleRow.insertBefore(historyBtn, authorField);
    else toggleRow.append(historyBtn);
  }
  toggleRow.append(SG_UI.spacer());

  /* —— 组装：清空上游那层 div 文字，换成我们的两行 —— */
  controls.textContent = "";
  controls.classList.add("sg-panel");
  controls.append(filterRow, toggleRow, hiddenHolder);
  if (nsfwToggle) controls.append(nsfwToggle);   // 上游按类名取它，保留在 DOM
  root.classList.toggle("sg-only-workflow", onlyWorkflow);

  /* 首帧就把上次的筛选写回去（不等上游 get_ui_state），并开始记录用户改动 */
  applyFilterMirror(root, controls);
  watchFilterMirror(root, controls);
  /* 作者名可能由上游 /get_ui_state 回填（不触发 input 事件），首帧先锁一次，
     再用轻量轮询兜住后续回填/重建；控件脱离文档即自行停表。 */
  syncAuthorLock(controls);
  if (!controls.__sgAuthorWatch) {
    controls.__sgAuthorWatch = setInterval(() => {
      if (!controls.isConnected) {
        clearInterval(controls.__sgAuthorWatch);
        controls.__sgAuthorWatch = 0;
        return;
      }
      syncAuthorLock(controls);
    }, 800);
  }
}

/* ===== 收藏模式那一行 ===== */
function buildFavorites(root, wrapper) {
  if (!wrapper || wrapper.dataset.sgBuilt === "1") return;
  const mode = wrapper.querySelector(".lywma-civitai-fav-tag-filter-mode-btn");
  const multi = wrapper.querySelector(".lywma-civitai-fav-multiselect-tag");
  const clearBtn = wrapper.querySelector(".lywma-civitai-fav-clear-tags-btn");
  const editor = wrapper.querySelector(".lywma-civitai-fav-tag-editor");
  const favTags = qs(wrapper, "fav_tags");
  if (!mode || !multi) return;
  wrapper.dataset.sgBuilt = "1";

  const display = multi.querySelector(".lywma-civitai-fav-multiselect-tag-display");
  const arrow = multi.querySelector(".lywma-civitai-fav-multiselect-arrow");
  if (display) {
    SG_UI.adopt(display, "sg-select");
    display.title = "选择收藏标签";
  }
  if (arrow) arrow.classList.add("lywma-civitai-fav-multiselect-arrow");  // 上游要 toggle 它的 class

  SG_UI.adopt(mode, "sg-btn");
  mode.title = "标签匹配方式：任一 / 全部";
  /* 上游按 textContent === "OR" 判断，且页面里别处的自动翻译会把 "OR" 换成别的词，
     这里把它钉回纯 OR/AND，并在点击捕获阶段先纠正，保证切换逻辑不会走错 */
  normalizeMode(mode);
  if (clearBtn) {
    SG_UI.adopt(clearBtn, "sg-btn sg-btn--icon");
    clearBtn.innerHTML = ICONS.close;
    clearBtn.title = "清除标签筛选";
  }

  const row = SG_UI.row();
  if (multi) row.append(SG_UI.field("收藏标签", multi, { grow: true, className: "sg-field--fav" }));
  row.append(SG_UI.field("匹配", mode));
  if (clearBtn) row.append(clearBtn);
  /* 「收藏标签 / 选择标签」「匹配 AND ×」整行已按用户要求隐藏。
     元素仍保留在 DOM 中（上游会按类名查询它们），只是不显示。 */
  row.style.display = "none";

  wrapper.textContent = "";
  wrapper.classList.add("sg-panel");
  wrapper.append(row);

  /* 编辑标签区：label 换成同款字段标签，计数节点保持原引用 */
  if (editor) {
    const count = editor.querySelector(".lywma-civitai-fav-edit-count");
    const oldLabel = editor.querySelector("label");
    if (oldLabel) {
      const label = el("span", { className: "sg-label" }, ["编辑标签 ("]);
      if (count) label.append(count); else label.append("0");
      label.append(")");
      oldLabel.replaceWith(label);
    }
    const editorInput = editor.querySelector(".lywma-civitai-fav-tag-editor-input");
    if (editorInput) {
      SG_UI.adopt(editorInput, "sg-input sg-input--grow");
      editorInput.placeholder = editorInput.placeholder || "输入标签后回车";
    }
    wrapper.append(editor);
  }
  if (favTags) {
    favTags.style.display = "none";
    wrapper.append(favTags);
  }
}

/* ===== 卡片辅助 ===== */
const AUTHOR_SVG = ICONS.user;

function markWorkflowCards(root) {
  root.querySelectorAll(".lywma-civitai-card").forEach((card) => {
    const has = Array.from(card.querySelectorAll("button, .lywma-civitai-card-btn")).some((btn) => {
      const title = btn.getAttribute("title") || "";
      const text = textOf(btn);
      /* text === "🎁" 兼容旧缓存；新卡片图标已换成 SVG，靠 sg-wf-btn class 与 title 识别。 */
      return text === "🎁" || btn.classList.contains("sg-wf-btn") || /workflow|工作流/i.test(title);
    });
    card.classList.toggle("sg-has-workflow", has);
  });
}

function decorateCards(root) {
  if (maStore.getItem(AUTHOR_KEY) === "0") return;
  root.querySelectorAll(".lywma-civitai-card").forEach((card) => {
    /* 没拿到作者名就先不标记：上游 civitaiItem 可能是异步挂上的，
       observer 下一轮还会再进来重试。标记了却没按钮的卡永远不会再被处理。 */
    if (card.dataset.sgAuthor === "1") return;
    let user = "";
    /* 作者名来源（按优先级）：
       1) 上游卡片数据 card.civitaiItem.username（Civitai API 的上传者字段）
       2) 数据 meta.username（部分接口塞在 meta 里）
       3) DOM 兜底：卡片里的作者链接 / 带 data-username 的节点
       —— 卡片 DOM 本身通常不渲染作者，只靠 3) 会拿不到 → 按钮不出现。 */
    const item = card.civitaiItem;
    user = (item && (item.username || (item.meta && item.meta.username))) || "";
    user = String(user || "").trim();
    if (!user) {
      const link = card.querySelector('a[href*="/user/"]');
      if (link) {
        const m = /\/user\/([^/?#"']+)/.exec(link.getAttribute("href") || "");
        if (m) user = decodeURIComponent(m[1]);
      }
    }
    if (!user) {
      const holder = card.querySelector("[data-username]");
      if (holder) user = holder.getAttribute("data-username") || "";
    }
    if (!user) return;
    card.dataset.sgAuthor = "1";
    const btn = el("button", {
      type: "button",
      className: "sg-card-author",
      title: `按作者筛选：${user}`,
      html: AUTHOR_SVG,
    });
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const controls = root.querySelector(".lywma-civitai-gallery-controls") || root;
      const input = qs(controls, "username");
      if (!input) return;
      const multi = maStore.getItem(MULTIFILTER_KEY) === "1";
      /* 互斥模式（默认）：点作者按钮取消「图片收藏」「工作流」，走普通 author 搜索。
         多重筛选模式：保持它们勾选，fetch 层把作者名注入收藏请求，实现叠加。 */
      if (!multi) {
        const favBox = qs(controls, "showFavorites");
        if (favBox && favBox.checked) { favBox.checked = false; favBox.dispatchEvent(new Event("change", { bubbles: true })); }
        /* 「工作流」不是上游控件，用我们加的 class 精确查询 */
        const wfBoxLocal = controls.querySelector(".sg-only-workflow-checkbox");
        if (maStore.getItem(WF_ONLY_KEY) === "1" && wfBoxLocal) {
          wfBoxLocal.checked = false; wfBoxLocal.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      input.value = user;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      if (multi) {
        const favBox = qs(controls, "showFavorites");
        if (favBox && favBox.checked) {
          setTimeout(() => {
            const rf = controls.querySelector("button");
            if (rf && rf.title === "刷新") rf.click();
          }, 50);
        }
      }
      input.focus();
    });
    /* 作者按钮放进左上角的按钮行，排在 🔗 链接按钮后面（不再单独浮在最右侧）。
       若上游还没建好按钮行，退回挂在卡片上，由 CSS 兜底定位。 */
    const actions = card.querySelector(".lywma-civitai-card-left-actions")
      || card.querySelector(".lywma-civitai-card-actions");
    if (actions) actions.append(btn);
    else card.append(btn);
  });
}

/* 上游会往工具条里 prepend 一条英文提示（"Displaying the model …"），
   就地改成同款提示条；另外把收藏标签占位文案 Select Tags 换成中文。
   只处理这两条已知文案，不做通用翻译。 */
function patchKnownText(root, controls) {
  controls.querySelectorAll(":scope > div").forEach((node) => {
    if (node.dataset.sgNotice === "1") return;
    if (!/Displaying the model|Clear Filter/i.test(node.textContent || "")) return;
    node.dataset.sgNotice = "1";
    node.className = "sg-notice lywma-civitai-model-notice";
    node.style.cssText = "";
    const clear = node.querySelector("button");
    if (clear) {
      clear.className = "sg-btn sg-btn--sm";
      clear.style.marginLeft = "auto";
      clear.textContent = "清除筛选";
    }
    const raw = node.textContent || "";
    const m = /Displaying the model\s+(.+?)\s*\(Version:\s*(.+?)\)\s*images/i.exec(raw);
    if (m) {
      node.textContent = "";
      node.append(el("span", { text: `正在显示模型 ${m[1]}（版本 ${m[2]}）的图片` }));
      if (clear) node.append(clear);
    }
  });

  root.querySelectorAll(".lywma-civitai-fav-multiselect-tag-display").forEach((display) => {
    if ((display.textContent || "").trim() === "Select Tags") display.textContent = "选择标签";
  });
}

/* 面板状态：与 D 站同一套状态条，仅位置不同（C 站放在网格上方） */
function syncStatus(root) {
  const holder = root.querySelector(".lywma-civitai-cardholder");
  if (!holder) return;
  const hasCard = !!holder.querySelector(".lywma-civitai-card");
  if (hasCard) { setBarStatus(root, null); return; }
  const raw = (holder.innerText || "").trim();
  if (/error|failed|失败|出错/i.test(raw)) setBarStatus(root, "error", raw.slice(0, 120) || "加载失败");
  else setBarStatus(root, "loading", "加载中…");
}

/* 灯箱（大图预览）停用。
   上游核心会把 lightbox.style.display 写成 flex，并把原图地址塞进 img/video，
   所以在元素上把这几个写入点变成空操作：既弹不出来，也不会再拉大图。 */
function disableLightbox() {
  const el = document.getElementById("lywma-global-civitai-lightbox");
  if (!el) return false;
  if (el.dataset.sgOff === "1") return true;
  el.dataset.sgOff = "1";
  try {
    Object.defineProperty(el.style, "display", {
      configurable: true,
      get: () => "none",
      set: () => {},
    });
  } catch (_) {
    el.style.setProperty("display", "none", "important");
  }
  el.querySelectorAll("img, video").forEach((media) => {
    try {
      Object.defineProperty(media, "src", { configurable: true, get: () => "", set: () => {} });
      media.removeAttribute("src");
    } catch (_) { /* 个别环境不允许重定义就靠 CSS 隐藏 */ }
  });
  return true;
}

/* ===== 右键提示词面板（C站）=====
   有数据时显示：正向提示词、负向提示词（若有），一个「复制」按钮；
   定位到鼠标旁，鼠标移开面板自动关闭，点击外部也关闭。静态单例，跨卡片复用。 */
let _promptTip = null;
let _promptTipHideTimer = 0;
let _promptTipClickHandler = null;

function ensurePromptTip() {
  if (_promptTip) return _promptTip;
  ensureStyle();
  /* 不带 sg-scope：.sg-scope{ background:transparent !important } 会把面板
     自己的深灰底打穿，露出浅灰半透明、文字发白难读。字体等继承来自 body
     级的全局字体栈（super_skin），不依赖 sg-scope。 */
  const tip = el("div", { className: "lywma-civitai-prompt-tip" });
  const bar = el("div", { className: "lywma-civitai-prompt-tip-bar" });
  const copyBtn = el("button", { type: "button", className: "lywma-civitai-prompt-tip-copy", textContent: "复制" });
  bar.append(copyBtn);
  const body = el("div", { className: "lywma-civitai-prompt-tip-body" });
  tip.append(bar, body);
  document.body.appendChild(tip);

  copyBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const text = tip.__copyText || "";
    try {
      navigator.clipboard.writeText(text);
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
    } catch (e) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand("copy"); document.body.removeChild(ta);
        copyBtn.textContent = "已复制";
        setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
      } catch (e2) { /* 忽略 */ }
    }
  });
  tip.addEventListener("mouseenter", () => clearTimeout(_promptTipHideTimer));
  tip.addEventListener("mouseleave", () => hidePromptTip());
  _promptTip = tip;
  return tip;
}

function hidePromptTip() {
  if (_promptTip) _promptTip.style.display = "none";
  if (_promptTipClickHandler) {
    document.removeEventListener("click", _promptTipClickHandler);
    _promptTipClickHandler = null;
  }
}

function showPromptTip(card, x, y) {
  const item = card && card.civitaiItem;
  const meta = item && item.meta ? item.meta : {};
  const pos = (meta.prompt || "").toString().trim();
  const neg = (meta.negativePrompt || "").toString().trim();
  if (!pos && !neg) return false;
  const tip = ensurePromptTip();
  const body = tip.querySelector(".lywma-civitai-prompt-tip-body");
  body.innerHTML = "";
  if (pos) {
    body.append(el("div", { className: "lywma-civitai-prompt-tip-label", textContent: "正向提示词" }));
    body.append(el("pre", { className: "lywma-civitai-prompt-tip-text", textContent: pos }));
  }
  if (neg) {
    body.append(el("div", { className: "lywma-civitai-prompt-tip-label", textContent: "负向提示词" }));
    body.append(el("pre", { className: "lywma-civitai-prompt-tip-text lywma-civitai-prompt-tip-neg", textContent: neg }));
  }
  tip.__copyText = pos;   // 只复制正向提示词（负向仅供参考，不进剪贴板）
  tip.style.display = "block";
  // 定位到鼠标右侧/下方，越界翻转
  const rect = tip.getBoundingClientRect();
  const buffer = 12;
  let left = x + buffer, top = y + buffer;
  if (left + rect.width > window.innerWidth) left = Math.max(4, x - rect.width - buffer);
  if (top + rect.height > window.innerHeight) top = Math.max(4, y - rect.height - buffer);
  tip.style.left = `${left + window.scrollX}px`;
  tip.style.top = `${top + window.scrollY}px`;

  if (!_promptTipClickHandler) {
    _promptTipClickHandler = (e) => {
      if (_promptTip && !_promptTip.contains(e.target)) hidePromptTip();
    };
    setTimeout(() => {
      if (_promptTipClickHandler) document.addEventListener("click", _promptTipClickHandler);
    }, 10);
  }
  return true;
}

function bindPromptContextMenu(root) {
  if (root.__sgPromptCtxBound) return;
  root.__sgPromptCtxBound = true;
  root.addEventListener("contextmenu", (e) => {
    const card = e.target && e.target.closest ? e.target.closest(".lywma-civitai-card") : null;
    if (!card) return;              // 只接管卡片右键，其它区域保留浏览器默认菜单
    e.preventDefault();
    e.stopPropagation();
    if (!showPromptTip(card, e.clientX, e.clientY)) {
      // 没有提示词数据就不弹（避免空面板）
      hidePromptTip();
    }
  });
}

/* ===== 入口 ===== */
export function mount(root) {
  if (!root) return false;
  ensureStyle();
  const controls = root.querySelector(".lywma-civitai-gallery-controls");
  if (!controls) return false;

  root.classList.add("sg-scope");
  bindPromptContextMenu(root);

  // 自愈：不再用 dataset 一次性标记永久跳过。只要控件还没进入 sg-panel 形态
  // （首次挂载，或上游重建了控件 innerHTML / 切换工作流后丢了 .sg-panel），
  // 就重建一次。这样"原生面板露出来 / 功能失效"的窗口会被下一次 scan/观察修复。
  const needsBuild = !controls.classList.contains("sg-panel");
  if (needsBuild) {
    buildToolbar(root, controls);
    buildFavorites(root, root.querySelector(".lywma-civitai-favorites-controls-wrapper"));
  }
  patchKnownText(root, controls);
  markWorkflowCards(root);
  decorateCards(root);
  /* 卡片区接统一网格（等缝隙 + 拉伸），幂等 */
  const holder = root.querySelector(".lywma-civitai-cardholder");
  /* C 站上游自带瀑布流摆位（周期性写 left/top），我们只补圆角和统一样式，
     不接管摆位，否则两边互相覆盖会摆乱。 */
  if (holder) bindGrid(holder, "sg-scope-grid", { mode: "abs" });
  syncStatus(root);
  if (!disableLightbox()) setTimeout(disableLightbox, 800);
  root.dataset.sgPanelMounted = "1";

  /* 后置变化：上游动态插提示条 / 新卡片 / 收藏模式切换 / 控件被重建 */
  if (!root.__sgPanelObserver) {
    let timer = null;
    const run = () => {
      timer = null;
      if (!root.isConnected) { root.__sgPanelObserver?.disconnect(); return; }
      // 控件若被上游重建（丢了 sg-panel），重新接管，避免露出原生面板
      const c = root.querySelector(".lywma-civitai-gallery-controls");
      if (c && !c.classList.contains("sg-panel")) {
        buildToolbar(root, c);
        buildFavorites(root, root.querySelector(".lywma-civitai-favorites-controls-wrapper"));
      }
      patchKnownText(root, c || controls);
      syncAuthorLock(c || controls);
      markWorkflowCards(root);
      decorateCards(root);
      const h = root.querySelector(".lywma-civitai-cardholder");
      if (h) bindGrid(h, "sg-scope-grid", { mode: "abs" });
      syncStatus(root);
      /* 这一轮自己写进去的 DOM 变更（状态条文案、作者按钮、换肤类名）
         必须当场丢掉，否则 observer 会把自己的写入当成"上游又变了"，
         变成 run → 写 → run 的无限重排。 */
      root.__sgPanelObserver?.takeRecords();
    };
    /* 第一次变化立刻处理（面板刚插进 DOM 的那一瞬间就要换肤，不能等 120ms
       的去抖，否则会先露出上游默认灰底/默认配色）；之后的变化再走去抖。 */
    let firstRun = true;
    root.__sgPanelObserver = new MutationObserver(() => {
      if (timer) return;
      if (firstRun) { firstRun = false; run(); return; }
      timer = setTimeout(run, 120);
    });
    root.__sgPanelObserver.observe(root, { childList: true, subtree: true });
    // 单独盯 controls 自身的 class：万一上游只改了标记（丢了 sg-panel），也能自愈。
    // 只观察这一个元素的属性，不会因为 decorateCards 给大量子节点加类而反馈循环。
    if (!root.__sgPanelClassObserver && controls) {
      root.__sgPanelClassObserver = new MutationObserver(() => {
        if (!controls.isConnected) return;
        if (!controls.classList.contains("sg-panel")) {
          buildToolbar(root, controls);
          buildFavorites(root, root.querySelector(".lywma-civitai-favorites-controls-wrapper"));
        }
      });
      root.__sgPanelClassObserver.observe(controls, { attributes: true, attributeFilter: ["class"] });
    }
  }
  return needsBuild;
}

export function scan() {
  document.querySelectorAll(".lywma-civitai-gallery-container-wrapper").forEach(mount);
}

export function boot() {
  ensureStyle();
  applySavedPreloadToFeed(); /* 启动即把已存的预加载引擎设置（共享 sg_feed）应用上 */
  hookUiStateMirror();
  installMultifilterFetchHook();
  installAuthorUnlimitedHook();
  scan();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scan, { once: true });
    return;
  }
  const mo = new MutationObserver((records) => {
    for (const rec of records) {
      for (const node of rec.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.classList?.contains("lywma-civitai-gallery-container-wrapper")) mount(node);
        else if (node.querySelector?.(".lywma-civitai-gallery-container-wrapper")) {
          node.querySelectorAll(".lywma-civitai-gallery-container-wrapper").forEach(mount);
        }
      }
    }
  });
  mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
  /* 节点是懒挂载的，前 10 秒补几轮 */
  let n = 0;
  const timer = setInterval(() => {
    scan();
    if (++n > 20) clearInterval(timer);
  }, 500);
}

export default { mount, scan, boot };
