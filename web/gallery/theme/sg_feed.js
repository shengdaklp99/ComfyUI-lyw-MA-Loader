/**
 * lyw Super Gallery — 统一数据层（sg_feed）
 *
 * 一份引擎，两个画廊共用：
 *
 *  1) 列表请求：单飞去重（同 URL 并发只发一次）+ 内存 LRU + IndexedDB 24h
 *     （IndexedDB 部分复用 global/gallery_cache.js 的 GalleryCache）
 *  2) 缩略图：统一 200px、统一走本地 /image_proxy（服务端共享 py/shared/thumb_cache
 *     的 200px WebP 磁盘缓存）+ 统一客户端 Cache API blob（GalleryCache.getImage）
 *     + 统一的“先隐形、解码完同帧显形”显形节奏
 *  3) 站点差异只保留在 SITES 表里（接口正则 / 代理前缀 / 宽度 / 游标字段），
 *     两个画廊的机制不再各写一套
 *
 * 不改上游业务：C 站混淆主体照旧调 fetch，被这里拦截；D 站源码照旧拿数据，
 * 只是请求与图片都换成本模块的同一条链路。
 */

/* ------------------------------------------------------------------ */
/* 构建标记：控制台 window.__LYW_SG_BUILD 可一眼核对浏览器是否加载到最新前端 */
/* ------------------------------------------------------------------ */
export const SG_BUILD = "20261222-0140-pixiv-cache-fix";
if (typeof window !== "undefined") {
  try { window.__LYW_SG_BUILD = SG_BUILD; } catch (e) { /* 忽略 */ }
}

/* ------------------------------------------------------------------ */
/* 站点表                                                              */
/* ------------------------------------------------------------------ */

export const SITES = {
  civitai: {
    id: "civitai",
    label: "C站",
    listRe: [
      /\/super_civitai_gallery\/(?:images|get_favorites_images)\?/,
      /\/civitai_gallery\/(?:images|get_favorites_images)\?/,
    ],
    proxy: "/super_civitai_gallery/image_proxy",
    thumbWidth: 200,
    /* 缩略图取图通路：
       "proxy"  = 走本地 /image_proxy（服务端 200px WebP 磁盘缓存、复用连接、走系统代理）
       "direct" = 浏览器直连图床（走系统代理），客户端 Cache API 缓存
       服务端现在会读系统代理并复用一个 ClientSession，取图比浏览器直连稳定得多，
       还能落盘共享；代理异常时 loadImage 会自动回退直连。 */
    thumbVia: "proxy",
    /* Civitai 风格分页：metadata.nextCursor */
    nextCursor: (data) => (data && data.metadata && data.metadata.nextCursor) || null,
  },
  danbooru: {
    id: "danbooru",
    label: "D站",
    listRe: [/\/danbooru_gallery\/posts\?/],
    proxy: "/danbooru_gallery/image_proxy",
    thumbWidth: 200,
    thumbVia: "proxy",
    /* 页码制：有没有下一页由前端按返回条数判断，这里给 null */
    nextCursor: () => null,
  },
  pixiv: {
    id: "pixiv",
    label: "P站",
    /* aitag.win 聚合：普通列表 works + 本地收藏列表；两者都是页码制 JSON */
    listRe: [
      /\/danbooru_gallery\/pixiv\/works\?/,
      /\/danbooru_gallery\/pixiv\/get_favorites_images\?/,
    ],
    /* 图床（ai-img.*）必须带 Referer、Pixiv 原图（i.pximg.net）必须走系统代理，
       只有后端 image_proxy 同时满足这两点；客户端直连一定 403 / 超时 */
    proxy: "/danbooru_gallery/image_proxy",
    thumbWidth: 200,
    thumbVia: "proxy",
    nextCursor: () => null,
  },
};

const SITE_LIST = [SITES.civitai, SITES.danbooru, SITES.pixiv];

/* 通用「缩略图取图尺寸（px）」：C/D/G/P 所有站源统一走这一个宽度——
   前端 thumbUrl / loadImage / 预取，后端预热，全都取同一个值。
   存 localStorage 的 danbooru_gallery_thumb_width（D 站设置面板写入，C 站面板也读写同一个键），
   改后只影响之后新取图的卡片；已缓存的旧宽度文件按 url|width 分开存放，互不干扰。 */
export const DEFAULT_THUMB_WIDTH = 200;
export const THUMB_WIDTH_MIN = 96;
export const THUMB_WIDTH_MAX = 512;
const THUMB_WIDTH_KEY = "danbooru_gallery_thumb_width";
function normalizeThumbWidth(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(THUMB_WIDTH_MAX, Math.max(THUMB_WIDTH_MIN, n));
}
let thumbWidthOverride = 0;
try {
  if (typeof localStorage !== "undefined") {
    thumbWidthOverride = normalizeThumbWidth(JSON.parse(localStorage.getItem(THUMB_WIDTH_KEY) || "null")) || 0;
  }
} catch (e) { thumbWidthOverride = 0; }

/** 设置通用缩略图尺寸（px，96~512）；传入非法值回退默认 200。 */
export function setThumbWidth(v) {
  const n = normalizeThumbWidth(v) || DEFAULT_THUMB_WIDTH;
  thumbWidthOverride = n;
  try { if (typeof localStorage !== "undefined") localStorage.setItem(THUMB_WIDTH_KEY, JSON.stringify(n)); } catch (e) { /* 忽略 */ }
  return n;
}

/** 当前生效的通用缩略图尺寸（px）。 */
export function getThumbWidth() {
  return thumbWidthOverride || DEFAULT_THUMB_WIDTH;
}

/* 通用「大图取图尺寸（px）」：点卡片上的放大镜查看大图时，向各站代理要这个宽度的图。
   默认 2048（大屏也能清晰显示），可调 200~2048；存 localStorage（danbooru_gallery_big_width_v2）。
   用 v2 键：旧版默认 500px 会把 D/G 放大镜永远压成 500px，升级后直接回到新的默认值。 */
export const DEFAULT_BIG_WIDTH = 2048;
export const BIG_WIDTH_MIN = 200;
export const BIG_WIDTH_MAX = 2048;
const BIG_WIDTH_KEY = "danbooru_gallery_big_width_v2";
function normalizeBigWidth(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(BIG_WIDTH_MAX, Math.max(BIG_WIDTH_MIN, n));
}
let bigWidthOverride = 0;
try {
  if (typeof localStorage !== "undefined") {
    bigWidthOverride = normalizeBigWidth(JSON.parse(localStorage.getItem(BIG_WIDTH_KEY) || "null")) || 0;
  }
} catch (e) { bigWidthOverride = 0; }

/** 设置大图取图尺寸（px，200~2048）；传入非法值回退默认 2048。 */
export function setBigImageWidth(v) {
  const n = normalizeBigWidth(v) || DEFAULT_BIG_WIDTH;
  bigWidthOverride = n;
  try { if (typeof localStorage !== "undefined") localStorage.setItem(BIG_WIDTH_KEY, JSON.stringify(n)); } catch (e) { /* 忽略 */ }
  return n;
}

/** 当前生效的大图取图尺寸（px）。已改为下拉模式后固定 2048，
    忽略旧版 localStorage 里可能残留的 500 等值，避免快速大图被再次压成 500px。 */
export function getBigImageWidth() {
  return DEFAULT_BIG_WIDTH;
}

/* 放大镜模式（下拉选项，默认 fast 一段）：
   - fast    ：只加载快速阶段大图（D/G 约 850px sample、C 720px、P 540px），不后台升级
   - original：两段式，先快速显示，后台再升级各站官方原图原尺寸（后端不缩放） */
export const BIG_IMAGE_MODE_KEY = "danbooru_gallery_big_mode";
let bigImageMode = "fast";
try {
  if (typeof localStorage !== "undefined") {
    bigImageMode = localStorage.getItem(BIG_IMAGE_MODE_KEY) === "original" ? "original" : "fast";
  }
} catch (e) { bigImageMode = "fast"; }

export function setBigImageMode(v) {
  bigImageMode = v === "original" ? "original" : "fast";
  try { if (typeof localStorage !== "undefined") localStorage.setItem(BIG_IMAGE_MODE_KEY, bigImageMode); } catch (e) { /* 忽略 */ }
  return bigImageMode;
}

export function getBigImageMode() {
  return bigImageMode === "original" ? "original" : "fast";
}

/* ------------------------------------------------------------------ */
/* 缓存张数（统一设置、各站独立计数）                                    */
/* ------------------------------------------------------------------ */
/* 四类缓存各有一个张数上限，所有站源共用同一组设置值，但每个站各自计数、
   各自淘汰，互不挤占：
     history   = 历史（后端 history_<站>.json，由后端 ui_settings 控制）
     workflow  = 工作流模式列表页缓存（URL 带 workflow=1 的响应）
     favorites = 收藏夹列表页缓存（独立 favResponses 存储）
     normal    = 普通卡片列表页缓存（含作者筛选；其它所有列表响应）
   列表响应缓存按「页里有多少张卡」累计，超过该站该类上限就按时间淘汰最旧的页。 */
const CACHE_LIMITS_KEY = "danbooru_gallery_cache_limits";
export const DEFAULT_CACHE_LIMITS = { history: 100, workflow: 500, favorites: 500, normal: 2000 };
const CACHE_LIMIT_RANGES = { history: [10, 5000], workflow: [20, 20000], favorites: [20, 20000], normal: [20, 20000] };
function normalizeCacheLimits(src) {
  const out = Object.assign({}, DEFAULT_CACHE_LIMITS);
  for (const k of Object.keys(out)) {
    const rg = CACHE_LIMIT_RANGES[k];
    const n = Math.round(Number(src && src[k]));
    if (Number.isFinite(n) && n > 0) out[k] = Math.min(rg[1], Math.max(rg[0], n));
  }
  return out;
}
let cacheLimits = (function () {
  try {
    if (typeof localStorage !== "undefined") {
      return normalizeCacheLimits(JSON.parse(localStorage.getItem(CACHE_LIMITS_KEY) || "null"));
    }
  } catch (e) { /* 忽略 */ }
  return Object.assign({}, DEFAULT_CACHE_LIMITS);
})();
export function getCacheLimits() { return Object.assign({}, cacheLimits); }
export function setCacheLimits(v) {
  cacheLimits = normalizeCacheLimits(v);
  try { if (typeof localStorage !== "undefined") localStorage.setItem(CACHE_LIMITS_KEY, JSON.stringify(cacheLimits)); } catch (e) { /* 忽略 */ }
  try { const s = idb(); if (s && typeof s.setCacheLimits === "function") s.setCacheLimits(cacheLimits); } catch (e) { /* 忽略 */ }
  trimResponseMemory();
  trimFavMemory();
  return Object.assign({}, cacheLimits);
}
/* 图片缓存可调参数：内存 blob 常驻上限 + 浏览器 Cache API 图片有效期 */
export function setImageCacheConfig(v) {
  try {
    if (typeof window !== "undefined" && window.GalleryCache && typeof window.GalleryCache.setImageCacheConfig === "function") {
      return window.GalleryCache.setImageCacheConfig(v);
    }
  } catch (e) { /* 忽略 */ }
  return null;
}
export function getImageCacheConfig() {
  try {
    if (typeof window !== "undefined" && window.GalleryCache && typeof window.GalleryCache.getImageCacheConfig === "function") {
      return window.GalleryCache.getImageCacheConfig();
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

/* 站源 key：C/D/G/P 分开计数（D 站接口带 source=danbooru|gelbooru 时再细分 G/D） */
function cacheSiteKey(url) {
  const site = detectSite(url);
  let key = site ? site.id : "other";
  try {
    const src = new URL(url, "http://sg.local").searchParams.get("source");
    if (src && /^(danbooru|gelbooru|pixiv|civitai)$/i.test(src)) key = src.toLowerCase();
  } catch (e) { /* 忽略 */ }
  return key;
}

/* 响应归到哪类缓存：收藏夹 / 工作流模式 / 普通卡片（含作者） */
function cacheCategory(url) {
  if (isFavoritesList(url)) return "favorites";
  try {
    const wf = (new URL(url, "http://sg.local").searchParams.get("workflow") || "").toLowerCase();
    if (wf === "1" || wf === "true" || wf === "yes") return "workflow";
  } catch (e) { /* 忽略 */ }
  return "normal";
}

function countResponseItems(body) {
  try {
    const d = JSON.parse(body);
    if (Array.isArray(d)) return d.length;
    if (d && Array.isArray(d.items)) return d.items.length;
    if (d && Array.isArray(d.posts)) return d.posts.length;
  } catch (e) { /* 非 JSON 计 1 */ }
  return 1;
}

/* C 站服务端代理探测：服务端能取到图（会读系统代理 + 复用连接 + 落盘）才切到 proxy 通路，
   否则保持直连——不然每张图都要先等一次服务端超时才回退，反而更慢。 */
const CIV_PROXY_FLAG = "sg_civ_proxy_ok";
const CIV_PROXY_BAD = "sg_civ_proxy_bad";
const CIV_PROXY_TTL = 6 * 60 * 60 * 1000;
const CIV_PROXY_BAD_TTL = 10 * 60 * 1000;
let civProbeDone = false;

/* 代理通路刚失败过（10 分钟内）就先直连，别每张图都先撞一次墙 */
function civProxyRecentBad() {
  try { return Number(localStorage.getItem(CIV_PROXY_BAD) || 0) > Date.now() - CIV_PROXY_BAD_TTL; } catch (e) { return false; }
}

if (civProxyRecentBad()) SITES.civitai.thumbVia = "direct";

export function markCivProxyBad() {
  try { localStorage.setItem(CIV_PROXY_BAD, String(Date.now())); localStorage.removeItem(CIV_PROXY_FLAG); } catch (e) { /* 忽略 */ }
  SITES.civitai.thumbVia = "direct";
}

function probeCivProxy(sampleUrl) {
  if (civProbeDone || SITES.civitai.thumbVia === "proxy" || !sampleUrl) return;
  civProbeDone = true;
  let ctrl = null;
  let timer = 0;
  try { ctrl = new AbortController(); timer = setTimeout(() => ctrl.abort(), 2500); } catch (e) { /* 忽略 */ }
  fetch(`/super_civitai_gallery/image_proxy?url=${encodeURIComponent(sampleUrl)}&w=64`, ctrl ? { signal: ctrl.signal } : undefined)
    .then((r) => {
      if (r && r.ok) {
        SITES.civitai.thumbVia = "proxy";
        try { localStorage.setItem(CIV_PROXY_FLAG, String(Date.now())); } catch (e) { /* 忽略 */ }
      }
    })
    .catch(() => {})
    .finally(() => { if (timer) clearTimeout(timer); });
}

export function detectSite(url) {
  if (typeof url !== "string") return null;
  for (const site of SITE_LIST) {
    if (site.listRe.some((re) => re.test(url))) return site;
  }
  return null;
}

export function isListApi(url) {
  return !!detectSite(url);
}

/* ------------------------------------------------------------------ */
/* 缩略图 URL：统一 200px + 统一代理                                    */
/* ------------------------------------------------------------------ */

const CIVITAI_HOSTS = ["image.civitai.com", "image.civitai.work"];
const CIVITAI_TRANSFORM_RE = /\/original=(?:true|false)\//;
const CIVITAI_WIDTH_RE = /\/width=\d+\//;

/** Civitai CDN 地址归一到目标宽度（不动动图 / 签名直链）。
 *  返回归一后的 CDN 地址；非 Civitai 地址原样返回。 */
export function normalizeCdnUrl(url, width = 200) {
  if (typeof url !== "string") return url;
  const isCivitai = CIVITAI_HOSTS.some((h) => url.indexOf(`https://${h}/`) === 0);
  if (!isCivitai) return url;
  if (url.indexOf("/anim=") !== -1) return url;
  if (url.indexOf("orchestration.civitai.com") !== -1) return url;
  if (!CIVITAI_TRANSFORM_RE.test(url) && !CIVITAI_WIDTH_RE.test(url)) return url;
  return url
    .replace(CIVITAI_TRANSFORM_RE, `/width=${width}/`)
    .replace(CIVITAI_WIDTH_RE, `/width=${width}/`);
}

/** 图片 → 本地代理地址。两站同一个函数，只是前缀不同。 */
export function thumbUrl(siteId, url, width) {
  const site = typeof siteId === "string" ? SITES[siteId] : siteId;
  if (!site || typeof url !== "string" || !url) return "";
  if (url.startsWith("blob:") || url.startsWith("data:")) return url;
  if (url.indexOf(site.proxy) !== -1) return url;
  // pixiv-cdn:// 是 P站 的稳定缓存键，必须包进代理 URL 交给后端解析，
  // 不能当普通非 http URL 原样返回（那样 img.src 会拿到非法地址）。
  const isCanonical = /^pixiv-cdn:\/\//i.test(url);
  if (!/^https?:\/\//i.test(url) && !isCanonical) return url;
  const w = Number(width) || getThumbWidth() || site.thumbWidth;
  const inner = site.id === "civitai" ? normalizeCdnUrl(url, w) : url;
  return `${site.proxy}?url=${encodeURIComponent(inner)}&w=${w}`;
}

/* ------------------------------------------------------------------ */
/* 统一显形节奏（两站同一套类名与动画）                                  */
/* ------------------------------------------------------------------ */

const STYLE_ID = "sg-feed-style";

const CSS = `
.sg-img-pending{opacity:0 !important;transition:none !important}
.sg-img-ready{opacity:1 !important;transition:none !important}
.sg-img-failed{opacity:1 !important}
/* 占位高度：未加载的图先占 3:4 的框，避免"没图→行高塌陷→整页都算可见" */
img.sg-img-pending{ aspect-ratio: 3 / 4; height: auto !important; }
`;

export function ensureFeedStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = CSS;
  (document.head || document.body).appendChild(s);
}

/* ------------------------------------------------------------------ */
/* 图片加载：可见性门控 → Cache API → blob                              */
/* ------------------------------------------------------------------ */
/* 同一会话里已载入过的图：直接写 src，零等待 */
const blobMemo = new Map();
const BLOB_MEMO_MAX = 1500;   // 与 GalleryCache 内存层一致，避免过早淘汰导致图片加载失败

function memoSet(url, blobUrl) {
  if (!url || !blobUrl) return;
  const prev = blobMemo.get(url);
  if (prev === blobUrl) return;
  blobMemo.delete(url);
  blobMemo.set(url, blobUrl);
  while (blobMemo.size > BLOB_MEMO_MAX) {
    const oldest = blobMemo.keys().next().value;
    if (oldest === undefined) break;
    const dead = blobMemo.get(oldest);
    blobMemo.delete(oldest);
    /* 不在这里 revoke：同一个 blob URL 可能仍被 gallery_cache.js 的内存层引用。
       由 GalleryCache.forgetBlob() 统一在两边都不再引用时释放，避免
       "这边 revoke、那边命中死 URL"导致图片全部加载失败。 */
    const gc = typeof window !== "undefined" ? window.GalleryCache : null;
    if (gc && typeof gc.forgetBlob === "function") gc.forgetBlob(oldest, dead);
  }
}

/* 命中 Cache API 就直接 blob 出图；未命中才走原生 src，并在 load 后把字节
   写进 Cache API —— 这样第二遍（刷新 / 切工作流）永远是 0 网络请求。 */
function cacheStore(url) {
  const gc = typeof window !== "undefined" ? window.GalleryCache : null;
  if (!gc || typeof gc.putImage !== "function") return;
  if (!url || !/^https?:/i.test(url)) return;
  typesafeFetch(url).then((resp) => {
    if (resp && resp.ok) gc.putImage(url, resp);
  }).catch(() => { /* 忽略 */ });
}

function typesafeFetch(url) {
  try {
    /* force-cache：优先用浏览器已有副本，不额外打网络 */
    return window.fetch(url, { cache: "force-cache", credentials: "same-origin" });
  } catch (e) {
    return Promise.resolve(null);
  }
}

/* ------------------------------------------------------------------ */
/* 首批配额 + 视口放行（两站完全相同的一套）                            */
/* ------------------------------------------------------------------ */
/* 每来一批列表结果，只立刻放行前 FIRST_BATCH 张（= 首屏），
   其余的必须先滚到视口附近才拿 src —— 这样首屏请求数被硬性压在 20 以内，
   与站点无关，C 站 D 站同一套规则。 */

export const FIRST_BATCH = 20;
let immediateLeft = FIRST_BATCH;
let releasedInViewCount = 0;   // count 模式：累计进入视口而放行的张数
let gateObserver = null;
const gateQueued = new Set();

/** 新一批列表结果到达（或刷新）时重置首批额度。 */
export function resetImageBudget(n = FIRST_BATCH) {
  immediateLeft = Number(n) > 0 ? Number(n) : FIRST_BATCH;
  releasedInViewCount = 0; // count 模式下"滚过第几张"随新列表重新计数
}

/** 当前还剩多少"立即放行"额度（调试/统计用）。 */
export function imageBudgetLeft() {
  return immediateLeft;
}

/* --- 顺序前瞻：再往前多放 N 张 ---------------------------------------- */
/* 只看 rootMargin 的几何门控有两个毛病：
     ① 它是"多少像素"，缩略图一高一矮，换算出来的张数完全不一样；
     ② 瀑布流里同一屏的卡片高度不齐，几何边界总是在最矮的那一列先到。
   所以再叠一条按"张数"的前瞻：门控队列里的图按创建顺序（= 列表顺序）排队，
   某一批因为进入 1200px 范围被放行时，顺手把它后面 LOOKAHEAD_CARDS 张也一起
   放行 —— 效果就是"滚到第 k 张，第 k+10 张已经在下了"，而且只加不减：
   前瞻放行过的图不再参与几何判定，不会连锁把整页都拉下来。

   运行时可覆盖：window.__SG_LOOKAHEAD_CARDS = 10（0 = 关闭前瞻）。 */
export const LOOKAHEAD_CARDS = 10;
let lookaheadCards = LOOKAHEAD_CARDS;
const gateOrder = [];          // 门控队列，按创建顺序（含已放行的墓碑位）

export function setLookaheadCards(n) {
  const v = Number(n);
  lookaheadCards = Number.isFinite(v) && v >= 0 ? Math.floor(v) : LOOKAHEAD_CARDS;
  return lookaheadCards;
}

/** 当前生效的前瞻张数（window 覆盖优先）。 */
export function getLookaheadCards() {
  if (typeof window !== "undefined") {
    const v = Number(window.__SG_LOOKAHEAD_CARDS);
    if (Number.isFinite(v) && v >= 0) return Math.floor(v);
  }
  return lookaheadCards;
}

/* 几何门控的"滚到附近才算进入视口"距离（像素）。默认 1200px。
   设置面板的"触发距离"可改；改值会重建 observer 并把排队中的图重新挂上。
   window.__SG_GATE_ROOT_MARGIN 可运行时覆盖。 */
export const DEFAULT_GATE_ROOT_MARGIN_PX = 1200;
let gateRootMarginPx = DEFAULT_GATE_ROOT_MARGIN_PX;

/** 当前生效的门控触发距离（像素，window 覆盖优先）。 */
export function getGateRootMargin() {
  if (typeof window !== "undefined") {
    const v = Number(window.__SG_GATE_ROOT_MARGIN);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return gateRootMarginPx;
}

/** 重建门控 observer（rootMargin 是创建时定死的，改设置必须重建），
    并把仍在排队（未放行）的图重新挂上，避免改完设置后旧图失联。 */
function rebuildGateObserver() {
  if (!gateObserver) return;
  try { gateObserver.disconnect(); } catch (e) { /* 忽略 */ }
  gateObserver = null;
  const obs = getGateObserver();
  if (obs) gateQueued.forEach((img) => { try { obs.observe(img); } catch (e) { /* 忽略 */ } });
}

/** 设置门控触发距离（像素）；变化时重建 observer 让新值立即生效。 */
export function setGateRootMargin(px) {
  const v = Number(px);
  gateRootMarginPx = Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_GATE_ROOT_MARGIN_PX;
  rebuildGateObserver();
  return gateRootMarginPx;
}

/* --- 触发模式：距离(px) or 张数(M) ------------------------------------ */
/* distance（默认）：图片进入视口外 N 像素即放行并前瞻，靠距离控制"多早"。
   count：严格进视口才放行，且只有滚到第 M 张以后才开始前瞻放行后面 N 张
          —— 即"滚过第 M 张才触发"，不受滚动距离影响，只按张数算。
   window.__SG_GATE_TRIGGER_MODE / __SG_COUNT_TRIGGER_AT 可运行时覆盖。 */
export const DEFAULT_COUNT_TRIGGER_AT = 8;
let gateTriggerMode = "distance";   // "distance" | "count"
let countTriggerAt = DEFAULT_COUNT_TRIGGER_AT;

export function getGateTriggerMode() {
  if (typeof window !== "undefined") {
    const v = String(window.__SG_GATE_TRIGGER_MODE || "").toLowerCase();
    if (v === "distance" || v === "count") return v;
  }
  return gateTriggerMode;
}

export function setGateTriggerMode(mode) {
  const v = String(mode).toLowerCase();
  gateTriggerMode = v === "count" ? "count" : "distance";
  rebuildGateObserver(); // 两种模式 rootMargin 不同，必须重建
  return gateTriggerMode;
}

/** 当前生效的"滚到第几张才触发前瞻"（1-based 张数）。 */
export function getCountTriggerAt() {
  if (typeof window !== "undefined") {
    const v = Number(window.__SG_COUNT_TRIGGER_AT);
    if (Number.isFinite(v) && v >= 0) return Math.floor(v);
  }
  return countTriggerAt;
}

export function setCountTriggerAt(n) {
  const v = Number(n);
  countTriggerAt = Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_COUNT_TRIGGER_AT;
  return countTriggerAt;
}

/** 排进前瞻队列（同一张图只登记一次）。 */
function enqueueGateOrder(img) {
  if (!img || typeof img.__sgGateIdx === "number") return;
  img.__sgGateIdx = gateOrder.length;
  gateOrder.push(img);
}

/** 放行一张（幂等）：解绑观察器 → 执行它的 assign。返回是否真的放行了。 */
function releaseGate(img) {
  if (!img || img.__sgGateReleased) return false;
  img.__sgGateReleased = true;
  gateQueued.delete(img);
  try { if (gateObserver) gateObserver.unobserve(img); } catch (e) { /* 忽略 */ }
  const run = img.__sgGateRun;
  img.__sgGateRun = null;
  if (typeof run !== "function") return false;
  try { run(); } catch (e) { /* 忽略 */ }
  return true;
}

/** 从 startIdx 之后按顺序放行最多 n 张（跳过已放行的墓碑位）。 */
function releaseAheadFromIndex(startIdx) {
  const n = getLookaheadCards();
  if (n <= 0 || startIdx < 0) return 0;
  let done = 0;
  for (let i = startIdx + 1; i < gateOrder.length && done < n; i++) {
    const next = gateOrder[i];
    if (!next || next.__sgGateReleased) continue;
    if (releaseGate(next)) done++;
  }
  pruneGateOrder();
  return done;
}

/* 队列只增不减会一直堆墓碑位：超过阈值就压实一次，索引重排（放行的已经解绑，
   墓碑位没有保留价值）。 */
function pruneGateOrder() {
  if (gateOrder.length <= 400) return;
  const alive = gateOrder.filter((img) => img && !img.__sgGateReleased);
  gateOrder.length = 0;
  for (let i = 0; i < alive.length; i++) {
    alive[i].__sgGateIdx = i;
    gateOrder.push(alive[i]);
  }
}

function getGateObserver() {
  if (gateObserver) return gateObserver;
  if (typeof IntersectionObserver !== "function") return null;
  const isCount = getGateTriggerMode() === "count";
  // distance 模式用可调的"触发距离"；count 模式严格进视口(0px)才放行，靠张数触发前瞻。
  const margin = isCount ? 0 : getGateRootMargin();
  gateObserver = new IntersectionObserver(
    (entries) => {
      /* 同一批 entries 只做一次前瞻：以本批里最大的序号为基准往后放 N 张，
         否则一批 5 个同时进入视口就会各放大 10 张，一屏冒出 50 个新请求。 */
      let maxIdx = -1;
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const img = e.target;
        if (!releaseGate(img)) continue;
        releasedInViewCount++;
        const idx = img.__sgGateIdx;
        if (typeof idx === "number" && idx > maxIdx) maxIdx = idx;
      }
      if (maxIdx < 0) { pruneGateOrder(); return; }
      if (isCount && releasedInViewCount < getCountTriggerAt()) {
        // 还没滚过第 M 张：只放行进入视口的图，前瞻暂不启动
        return;
      }
      releaseAheadFromIndex(maxIdx);
    },
    { root: null, rootMargin: `${margin}px 0px ${margin}px 0px`, threshold: 0 }
  );
  return gateObserver;
}

function reveal(img) {
  if (!img || img.__sgFeedShown) return;
  img.__sgFeedShown = true;
  img.classList.remove("sg-img-pending");
  img.classList.add("sg-img-ready");
}

function fail(img, opts) {
  if (!img || img.__sgFeedFailed) return;
  img.__sgFeedFailed = true;
  img.classList.remove("sg-img-pending");
  img.classList.add("sg-img-failed");
  try { opts && typeof opts.onError === "function" && opts.onError(img); } catch (e) { /* 忽略 */ }
}

/**
 * 统一缩略图加载（两站同一份）。
 *
 * 默认走浏览器原生懒加载：只设 src + loading="lazy"，由浏览器按视口决定何时
 * 发请求 —— 首屏只下真正在视野里的那些图，滚到才下后面的；没有 JS 队列、
 * 没有 JS 节流，代理/CDN 的 Cache-Control 让看过的图直接命中磁盘缓存。
 *
 * opts.cacheApi === true 时才改走 Cache API → blob 的强缓存路径（会把整张图
 * 读进内存，图多时反而慢，默认不开）。
 *
 * @param {HTMLImageElement} img
 * @param {{site:string|object, url:string, width?:number, directUrl?:string,
 *          cacheApi?:boolean, onError?:Function}} opts
 * @returns {Promise<string|null>} 最终写入的 src
 */
export function loadImage(img, opts) {
  if (!img || !opts || !opts.url) return Promise.resolve(null);
  ensureFeedStyles();

  const site = typeof opts.site === "string" ? SITES[opts.site] : opts.site;
  const width = Number(opts.width) || getThumbWidth() || (site ? site.thumbWidth : DEFAULT_THUMB_WIDTH);
  const key = `${site ? site.id : "?"}|${width}|${opts.url}`;

  /* 幂等：同一张图同一参数不重复接管 */
  if (img.__sgFeedKey === key) return img.__sgFeedPromise || Promise.resolve(img.src);
  img.__sgFeedKey = key;
  img.__sgFeedShown = false;
  img.__sgFeedFailed = false;
  /* 重试/换 URL 时重新参与门控：不清这两个标记的话，上一轮已放行的图
     会被 releaseGate 当成"已放行"，永远不会再 assign，图就永远不出来了。 */
  img.__sgGateReleased = false;
  img.__sgGateIdx = undefined;
  img.classList.add("sg-img-pending");
  img.classList.remove("sg-img-ready", "sg-img-failed");
  try { img.decoding = "async"; } catch (e) { /* 忽略 */ }
  try { img.loading = 'lazy'; } catch (e) { /* 忽略 */ }

  const proxy = thumbUrl(site, opts.url, width);
  // pixiv-cdn:// 是后端解析的规范缓存键，浏览器无法直连，只能走代理，
  // 不能当 direct 兜底（否则失败时会把非法 URL 塞进 img.src）。
  const isCanonical = /^pixiv-cdn:\/\//i.test(String(opts.url || ""));
  const direct =
    opts.directUrl ||
    (isCanonical ? null
      : (site && site.id === "civitai" ? normalizeCdnUrl(opts.url, width) : opts.url));

  /* 通路选择：站点能力声明 + 运行时强制开关 */
  const forced = (typeof window !== "undefined" && window.__SG_FORCE_PROXY) || {};
  const viaProxy = !!(site && (forced[site.id] === true || (site.thumbVia !== "direct" && forced[site.id] !== false))) || isCanonical;
  const primary = viaProxy || !direct ? proxy : direct;
  const secondary = primary === proxy ? direct : proxy;

  const abs = (u) => {
    if (!u || typeof u !== "string") return u;
    if (!u.startsWith("/")) return u;
    try { return new URL(u, location.href).href; } catch (e) { return u; }
  };
  const primaryAbs = abs(primary);
  const secondaryAbs = abs(secondary);

  let settle;
  const p = new Promise((resolve) => { settle = resolve; });

  const apply = (src, storeUrl) => {
    img.addEventListener("load", () => {
      reveal(img);
      if (storeUrl) cacheStore(storeUrl);
    }, { once: true });
    img.addEventListener("error", () => {
      /* 主通路失败 → 备用通路兜底（仅一次） */
      if (src !== secondaryAbs && secondaryAbs && img.__sgFeedKey === key) {
        if (site && site.id === "civitai" && viaProxy) markCivProxyBad();
        img.setAttribute("src", secondaryAbs);
        return;
      }
      fail(img, opts);
    }, { once: true });
    img.setAttribute("src", src);
    /* 同步路径（内存 blob / 已缓存）在 src= 之后常常立刻 complete=true，
       但 load 事件要等下一个事件循环。这里在设完 src 后直接显形，省掉这一拍。 */
    if (img.complete && img.naturalWidth) {
      reveal(img);
      if (storeUrl) cacheStore(storeUrl);
    }
    settle(src);
  };

  /* ① 本会话已经看过：直接出图，不走任何异步路径 */
  const memo = blobMemo.get(primaryAbs);
  if (memo) {
    apply(memo);
    img.__sgFeedPromise = p;
    return p;
  }

  /* ①.2 内存常驻 blob（gallery_cache.js 的 matchImageBlob）：
         切工作流只重建 DOM、不重载模块，blob: URL 一直有效。同步命中 →
         同步 src=，配合下面 apply 里的 img.complete 即时 reveal，
         完全没有 Cache API/IDB 的异步往返——这就是"本地缓存零延迟"。 */
  const gc0 = typeof window !== "undefined" ? window.GalleryCache : null;
  const memBlob = gc0 && typeof gc0.matchImageBlob === "function"
    ? gc0.matchImageBlob(primaryAbs) : null;
  if (memBlob) {
    apply(memBlob);
    img.__sgFeedPromise = p;
    return p;
  }

  /* ①.5 上次已经下载过：从 Cache API 读本地字节 → blob，0 网络请求。
         未命中才走原生 src，成功加载后回写缓存。 */
  const cacheFirst = (fallbackSrc) => {
    const gc = typeof window !== "undefined" ? window.GalleryCache : null;
    const url = primaryAbs;
    if (!gc || typeof gc.matchImage !== "function" || !url || !/^https?:/i.test(url)) {
      apply(fallbackSrc || url, url);
      return;
    }
    gc.matchImage(url).then((hit) => {
      if (img.__sgFeedKey !== key || img.__sgFeedShown) return;
      if (!hit) {
        apply(fallbackSrc || url, url);
        return;
      }
      return hit.blob().then((blob) => {
        if (img.__sgFeedKey !== key || img.__sgFeedShown) return;
        const objUrl = URL.createObjectURL(blob);
        memoSet(url, objUrl);
        /* 同时登记进常驻内存层，下次切工作流走同步命中 */
        if (gc0 && typeof gc0.rememberBlob === "function") gc0.rememberBlob(url, objUrl);
        apply(objUrl);
      }).catch(() => apply(fallbackSrc || url, url));
    }).catch(() => apply(fallbackSrc || url, url));
  };

  /* ② 首批配额 + 视口放行（默认，两站同一套） */
  if (opts.cacheApi !== true) {
    try { img.loading = "lazy"; } catch (e) { /* 忽略 */ }
    const assign = () => cacheFirst(primaryAbs || secondaryAbs);
    if (immediateLeft > 0 || opts.gate === false) {
      if (immediateLeft > 0) immediateLeft--;
      assign();
    } else {
      const io = getGateObserver();
      if (!io) {
        assign();
      } else if (img.isConnected) {
        img.__sgGateRun = assign;
        gateQueued.add(img);
        enqueueGateOrder(img);
        io.observe(img);
      } else {
        /* 还在离线 DOM 里：等挂上树再交给观察器（上限 2 秒后直接放行） */
        img.__sgGateRun = assign;
        gateQueued.add(img);
        enqueueGateOrder(img);
        let tries = 0;
        const hook = () => {
          if (img.isConnected) { io.observe(img); return; }
          if (++tries < 40) { setTimeout(hook, 50); return; }
          gateQueued.delete(img);
          img.__sgGateRun = null;
          img.__sgGateReleased = true;   // 直接放行也算出队，别留在前瞻队列里挡位
          assign();
        };
        hook();
      }
    }
    img.__sgFeedPromise = p;
    return p;
  }

  /* ③ 显式要求 Cache API 强缓存时才走 blob（会驻留内存） */
  const store = typeof window !== "undefined" ? window.GalleryCache : null;
  if (store && typeof store.getImage === "function" && primaryAbs && !primaryAbs.startsWith("data:")) {
    store
      .getImage(primaryAbs)
      .then((blobUrl) => {
        if (blobUrl) memoSet(primaryAbs, blobUrl);
        apply(blobUrl || primaryAbs, blobUrl ? null : primaryAbs);
      })
      .catch(() => apply(primaryAbs, primaryAbs));
  } else {
    apply(primaryAbs || secondaryAbs, primaryAbs);
  }

  img.__sgFeedPromise = p;
  return p;
}
/* ------------------------------------------------------------------ */
/* 列表请求缓存：单飞 + 内存 LRU + IndexedDB                            */
/* ------------------------------------------------------------------ */

/* 切回工作流时会一次性补货到之前的滚动深度（第 1..N 页连续 fetch）。
   内存缓存放大到 64 页，配合 grantReuse 的整批重放，让这条补货链全部命中内存、
   不用逐页走 IndexedDB 往返——这是"切回 C站慢很多"的主要来源之一。 */
const MEM_MAX_ENTRIES = 64;
const MEM_MAX_CHARS = 24 * 1000 * 1000;
const REUSE_WINDOW_MS = 20000;

/* 原生 fetch：拦截层内部一律走它，避免自己调自己造成单飞死锁 */
const nativeFetch = typeof window !== "undefined" && typeof window.fetch === "function"
  ? window.fetch.bind(window)
  : null;

const memory = new Map();        // url -> { body, type }
const inflight = new Map();      // url -> Promise<Response>
const reuseBudget = new Map();   // url -> until(ms)
let memChars = 0;

export const stats = { served: 0, stored: 0, idbServed: 0, inflightJoined: 0 };

function idb() {
  return (typeof window !== "undefined" && window.GalleryCache) || null;
}

function remember(url, body, type, meta) {
  const prev = memory.get(url);
  if (prev) memChars -= prev.body.length;
  memory.delete(url);
  const info = meta || {
    site: cacheSiteKey(url),
    cat: cacheCategory(url),
    items: countResponseItems(body),
  };
  memory.set(url, { body, type, site: info.site, cat: info.cat, items: info.items });
  memChars += body.length;
  while (memory.size > MEM_MAX_ENTRIES || memChars > MEM_MAX_CHARS) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memChars -= memory.get(oldest).body.length;
    memory.delete(oldest);
  }
  trimResponseMemory();
  const store = idb();
  if (store && typeof store.putResponse === "function") store.putResponse(url, body, type, info);
}

/* 内存响应缓存：按「站源|类别」分别累计卡片张数，各自超限淘汰各自最旧的页 */
function trimResponseMemory() {
  try {
    const buckets = new Map();
    for (const [u, r] of memory) {
      const k = `${r.site || "other"}|${r.cat || "normal"}`;
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push([u, r]);
    }
    for (const arr of buckets.values()) {
      const cat = arr[0][1].cat || "normal";
      const limit = cacheLimits[cat] || DEFAULT_CACHE_LIMITS.normal;
      let total = 0;
      for (const [, r] of arr) total += (r.items || 1);
      for (let i = 0; i < arr.length - 1 && total > limit; i++) {
        const [u, r] = arr[i];
        total -= (r.items || 1);
        memChars -= r.body.length;
        memory.delete(u);
      }
    }
  } catch (e) { /* 忽略 */ }
}

/** 工作流切回来时给"同一批 URL"开 15 秒重放窗口（一次性） */
export function grantReuse() {
  const until = Date.now() + REUSE_WINDOW_MS;
  for (const url of memory.keys()) reuseBudget.set(url, until);
}

function asResponse(body, type) {
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": type || "application/json" },
  });
}

/* ------------------------------------------------------------------ */
/* 下一页预取（两站同一策略）                                           */
/* ------------------------------------------------------------------ */

let autoPrefetch = true;
const PREFETCH_START_DELAY = 2000;   // 首屏渲染完再悄悄预取，别跟首屏抢带宽
const PREFETCH_STEP_DELAY = 500;
const prefetched = new Set();        // 已预取过的 URL（去重）
const prefetchedFrom = new Set();    // 已经为哪个"当前页"预取过（同一页的重复响应只预取一次）
const prefetching = new Set();       // 正在预取中的 URL
const pendingNext = new Map();       // siteId -> 待预取的下一页（合并重复，只留最后一条）
let prefetchArmed = false;
let prefetchTimer = 0;

export function setAutoPrefetch(on) {
  autoPrefetch = !!on;
}

function nextPageUrl(site, url, data) {
  const cursor = site && site.nextCursor ? site.nextCursor(data) : null;
  if (!cursor) return null;
  try {
    const u = new URL(url, location.href);
    u.searchParams.set("cursor", cursor);
    return u.pathname + u.search;
  } catch (e) { return null; }
}

/* 一次只排一页：同一站多个响应（首屏重复挂载、缓存命中）只会合并成最后一条，
   不会像之前那样每个响应各开一条链，把整条流都拉下来 */
function maybePrefetch(url, body) {
  if (!autoPrefetch) return;
  if (prefetching.has(url)) return;
  const site = detectSite(url);
  if (!site || typeof site.nextCursor !== "function") return;
  let data;
  try { data = JSON.parse(body); } catch (e) { return; }
  if (site.id === "civitai") {
    const first = (data.items || [])[0];
    const raw = first && (first.url || first.image || first.sample_url || first.file_url);
    probeCivProxy(raw ? normalizeCdnUrl(raw, 64) : null);
  }
  const next = nextPageUrl(site, url, data);
  if (!next) return;
  if (prefetched.has(next)) return;      // 这一页已经取过或正在取
  if (prefetchedFrom.has(url)) return;    // 同一页的重复响应，不再预取第二次
  prefetchedFrom.add(url);
  if (prefetchedFrom.size > 300) prefetchedFrom.clear();
  pendingNext.set(site.id, next);
  schedulePrefetch();
}

function schedulePrefetch() {
  if (prefetchTimer) return;
  const delay = prefetchArmed ? PREFETCH_STEP_DELAY : PREFETCH_START_DELAY;
  prefetchArmed = true;
  prefetchTimer = setTimeout(runPrefetch, delay);
}

function runPrefetch() {
  prefetchTimer = 0;
  if (!autoPrefetch || !pendingNext.size) return;
  if (prefetching.size >= 1) { schedulePrefetch(); return; }   // 上一页还没回来，排队
  const [siteId, url] = pendingNext.entries().next().value;
  pendingNext.delete(siteId);
  const site = SITES[siteId];
  if (!site || prefetched.has(url)) { schedulePrefetch(); return; }
  prefetched.add(url);
  prefetching.add(url);
  fetchCached(url, { cache: "no-store" }, { silent: true })
    .then((res) => (res && res.ok ? res.clone().text().catch(() => null) : null))
    .then((body) => {
      if (!body) return;
      let data;
      try { data = JSON.parse(body); } catch (e) { return; }
      warmImages(site, data.items || []);
    })
    .catch(() => {})
    .finally(() => {
      prefetching.delete(url);
      if (prefetched.size > 300) prefetched.clear();
      if (pendingNext.size) schedulePrefetch();
    });
}

/* 预热下一批的缩略图：低优先、小批量、慢慢来，避免和正在显示的图抢带宽 */
const warmed = new Set();
const warmQueue = [];
let warmPumping = false;

function warmImages(site, items, n = 8) {
  if (!Array.isArray(items) || !items.length) return;
  const w = getThumbWidth() || site.thumbWidth || DEFAULT_THUMB_WIDTH;
  for (const it of items.slice(0, n)) {
    const raw = (it && (it.url || it.image || it.sample_url || it.preview_file_url || it.file_url)) || "";
    if (!raw || typeof raw !== "string") continue;
    /* 关键：必须预热 loadImage 真正会请求的那个 URL（本地代理地址）。
       以前预热的是原始 CDN 地址，和 loadImage 用的 /image_proxy?... key 对不上，
       等于白预热——浏览器真正取图时还是要冷拉一次。现在统一走 thumbUrl()。 */
    const u = thumbUrl(site, raw, w);
    if (!u || warmed.has(u)) continue;
    warmed.add(u);
    warmQueue.push(u);
  }
  while (warmed.size > 600) warmed.delete(warmed.values().next().value);
  while (warmQueue.length > 24) warmQueue.shift();
  pumpWarm();
}

function pumpWarm() {
  if (warmPumping) return;
  warmPumping = true;
  const step = () => {
    if (!warmQueue.length) { warmPumping = false; return; }
    const batch = warmQueue.splice(0, 2);
    for (const u of batch) {
      try {
        const img = new Image();
        img.decoding = "async";
        img.src = u;
      } catch (e) { /* 忽略 */ }
    }
    setTimeout(step, 300);
  };
  setTimeout(step, PREFETCH_STEP_DELAY);
}

function fromReuseBudget(url) {
  const until = reuseBudget.get(url);
  if (!until || until < Date.now()) return null;
  const hit = memory.get(url);
  if (!hit) return null;
  reuseBudget.delete(url);
  memory.delete(url);
  memory.set(url, hit);   // 提到最近使用
  return asResponse(hit.body, hit.type);
}

function fromIdb(url) {
  const store = idb();
  if (!store || typeof store.getResponse !== "function") return Promise.resolve(null);
  return store
    .getResponse(url)
    .then((row) => {
      if (!row) return null;
      stats.idbServed++;
      remember(url, row.body, row.type, row.site ? { site: row.site, cat: row.cat || cacheCategory(url), items: row.items || 1 } : null);
      return { body: row.body, type: row.type };   // 返回数据而非 Response，供多调用方各建一份
    })
    .catch(() => null);
}

/* ------------------------------------------------------------------ */
/* 收藏列表缓存（带版本号，独立于普通列表缓存）                          */
/* ------------------------------------------------------------------ */
/* 收藏是本地数据，会随收藏/取消随时变化，不能像普通列表那样无脑缓存 24h。
   但收藏越多、整份文件越大，每页响应的解析也越重；所以保留缓存，用服务端
   给的"收藏文件版本号"当钥匙：版本没变才命中，变了自动失效重拉。缓存存储
   独立（favResponses），不跟普通画廊列表混在一起；总数上限 500 张图，超了
   按时间丢最旧的页。 */

const FAV_MAX_ITEMS = 500;
const FAV_VERSION_TTL = 2000;   /* 版本号 2 秒内复用：连翻几页不重复查 */

function isFavoritesList(url) {
  return typeof url === "string" && url.indexOf("get_favorites_images") !== -1;
}

let favVersion = "";
let favVersionAt = 0;
let favVersionInflight = null;

function getFavoritesVersion(force, requestUrl) {
  const now = Date.now();
  if (!force && favVersion && now - favVersionAt < FAV_VERSION_TTL) {
    return Promise.resolve(favVersion);
  }
  if (!force && favVersionInflight) return favVersionInflight;
  /* 版本接口地址从收藏列表地址推导：兼容 ComfyUI 挂在子路径（/comfy/...）的情况 */
  const versionUrl = String(requestUrl || "").replace(
    /get_favorites_images(\?.*)?$/,
    "get_favorites_version",
  );
  const p = nativeFetch(versionUrl || "/super_civitai_gallery/get_favorites_version", { cache: "no-store" })
    .then((r) => (r && r.ok ? r.json() : null))
    .then((d) => {
      if (d && typeof d.version === "string" && d.version) {
        favVersion = d.version;
        favVersionAt = Date.now();
        return favVersion;
      }
      /* 查不到版本就不敢用缓存：返回空串 = 本次强制回源 */
      favVersionAt = 0;
      return "";
    })
    .catch(() => { favVersionAt = 0; return ""; });
  favVersionInflight = p;
  const clear = () => { if (favVersionInflight === p) favVersionInflight = null; };
  p.then(clear, clear);
  return p;
}

/** 收藏被收藏/取消/改标签后调用：下次一定重新查版本，避免 2 秒复用窗口内拿旧版本。 */
export function invalidateFavoritesVersion() {
  favVersion = "";
  favVersionAt = 0;
}

/* 内存层：URL -> { body, type, items, version }；按总张数 ≤ 500 淘汰最旧页 */
const favMemory = new Map();
let favMemItems = 0;

function favMemGet(url, version) {
  const row = favMemory.get(url);
  if (!row || !version || row.version !== version) return null;
  favMemory.delete(url);
  favMemory.set(url, row);   // 提到最近使用
  return row;
}

function favMemPut(url, row) {
  const prev = favMemory.get(url);
  if (prev) { favMemItems -= prev.items || 0; favMemory.delete(url); }
  if (!row.site) row.site = cacheSiteKey(url);
  favMemory.set(url, row);
  favMemItems += row.items || 0;
  /* 只保留同一版本的页：旧版本留着只会白占额度 */
  for (const [k, r] of favMemory) {
    if (r.version !== row.version) {
      favMemItems -= r.items || 0;
      favMemory.delete(k);
    }
  }
  trimFavMemory();
}

/* 收藏夹内存缓存：各站单独计数，本站超限淘汰本站最旧的页（最新的那页至少保留） */
function trimFavMemory() {
  try {
    const buckets = new Map();
    for (const [u, r] of favMemory) {
      const k = r.site || cacheSiteKey(u);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push([u, r]);
    }
    const limit = cacheLimits.favorites || DEFAULT_CACHE_LIMITS.favorites;
    for (const arr of buckets.values()) {
      let total = 0;
      for (const [, r] of arr) total += (r.items || 0);
      for (let i = 0; i < arr.length - 1 && total > limit; i++) {
        const [u, r] = arr[i];
        total -= (r.items || 0);
        favMemItems -= (r.items || 0);
        favMemory.delete(u);
      }
    }
  } catch (e) { /* 忽略 */ }
}

/** 收藏列表：先查版本 → 版本没变才用缓存（内存 → IndexedDB），否则回源。 */
function favoritesCached(url, init) {
  const force = !!(init && init.cache === "no-store");
  /* 「多重筛选」开启且填了作者时，面板会在 fetch 层往收藏请求注入 username；
     这个参数不在 URL 里，缓存分不清不同作者的结果，干脆绕过缓存。 */
  const filtered = multifilterAuthorActive();
  return getFavoritesVersion(force, url).then((version) => {
    if (!force && !filtered && version) {
      const mem = favMemGet(url, version);
      if (mem) { stats.served++; return asResponse(mem.body, mem.type); }
    }
    const store = idb();
    const readIdb =
      !force && !filtered && version && store && typeof store.getFavResponse === "function"
        ? store.getFavResponse(url, version)
        : Promise.resolve(null);
    return readIdb.then((row) => {
      if (row) {
        stats.idbServed++;
        favMemPut(url, row);
        return asResponse(row.body, row.type);
      }
      return nativeFetch(url, init).then((response) => {
        if (!response || !response.ok) return asResponse("{}", "application/json");
        const type = (response.headers && response.headers.get("content-type")) || "application/json";
        return response.text().then((body) => {
          let rowVersion = version;
          let items = 0;
          try {
            const data = JSON.parse(body);
            items = Array.isArray(data.items) ? data.items.length : 0;
            const v = data && data.metadata && data.metadata.favVersion;
            if (typeof v === "string" && v) rowVersion = v;
          } catch (e) { /* 不是 JSON 就不进缓存 */ }
          if (!filtered && rowVersion && items <= (cacheLimits.favorites || FAV_MAX_ITEMS)) {
            /* 响应里的版本和刚查到的版本对不上（收藏在两次请求间被改过）：
               按响应版本存，并作废版本复用窗口，下一次重新查，避免按旧版本命中。 */
            if (version && rowVersion !== version) favVersionAt = 0;
            const row2 = { body, type, items, version: rowVersion, site: cacheSiteKey(url) };
            favMemPut(url, row2);
            if (store && typeof store.putFavResponse === "function") {
              store.putFavResponse(url, body, type, rowVersion, items, row2.site);
            }
          }
          stats.stored++;
          return asResponse(body, type);
        });
      });
    });
  });
}

/** 面板的「多重筛选」是否正在给收藏请求注入作者过滤（与 civitai_panel.js 约定）。 */
function multifilterAuthorActive() {
  try {
    if (typeof document === "undefined" || typeof localStorage === "undefined") return false;
    if (localStorage.getItem("super_civ_multifilter") !== "1") return false;
    return Array.from(document.querySelectorAll('[data-filter-key="username"]'))
      .some((el) => (el.value || "").trim() !== "");
  } catch (e) { return false; }
}

/** 调试用：当前收藏缓存里有多少页 / 多少张。 */
export function favoritesCacheStats() {
  return { items: favMemItems, pages: favMemory.size, version: favVersion };
}

/** GET 一个画廊列表接口：命中缓存直接返回 Response，未命中原样请求并回填缓存。 */
export function fetchCached(input, init, opts) {
  const url = typeof input === "string" ? input : input && input.url;
  if (!url || !isListApi(url)) return null;

  /* 新一批列表结果：重置首屏图片额度（两站一致）。
     后台预取（silent）不算新的首屏，别重置——否则预取链每次都把额度
     重置消耗掉，切回时首屏图反而被 IntersectionObserver 卡住不加载。 */
  if (!(opts && opts.silent)) resetImageBudget();

  /* 收藏列表走独立的版本化缓存，不碰普通列表缓存 */
  if (isFavoritesList(url)) return favoritesCached(url, init);

  /* cache:"no-store" = 只跳过读缓存（强制回源），仍走单飞与回填 */
  const skipRead = !!(init && init.cache === "no-store");

  if (!skipRead) {
    const replay = fromReuseBudget(url);
    if (replay) { stats.served++; return Promise.resolve(replay); }
    /* 内存直取：预取过的下一页不用等 IndexedDB 往返，同步就能出 */
    const mem = memory.get(url);
    if (mem) {
      memory.delete(url);
      memory.set(url, mem);   // 提到最近使用
      stats.served++;
      if (!(opts && opts.silent)) maybePrefetch(url, mem.body);  // 命中缓存也要往下续预取
      return Promise.resolve(asResponse(mem.body, mem.type));
    }
  }

  /* 单飞：并发同 URL 只打一次上游。注意必须缓存"响应体数据"而不是 Response
     对象本身——多个调用方各自 .json() 时，共享同一个 Response 会导致
     "body stream already read"。这里 job 解析成 { body, type }，每个调用方
     各自 asResponse() 生成独立 Response。 */
  /* 单飞：并发同 URL 只打一次上游。注意必须缓存"响应体数据"而不是 Response
     对象本身——多个调用方各自 .json() 时，共享同一个 Response 会导致
     "body stream already read"。这里 job 解析成 { body, type }，每个调用方
     各自 asResponse() 生成独立 Response。 */
  const waiting = inflight.get(url);
  if (waiting) {
    stats.inflightJoined++;
    return waiting.then((row) => (row ? asResponse(row.body, row.type) : asResponse("{}", "application/json")));
  }

  const job = (skipRead ? Promise.resolve(null) : fromIdb(url)).then((cached) => {
    if (cached) {
      stats.served++;
      if (!(opts && opts.silent)) maybePrefetch(url, cached.body);
      return cached;   // { body, type }
    }
    return nativeFetch(url, init).then((response) => {
      if (!response || !response.ok) {
        /* 上游失败：尽量把状态/文本交给调用方 */
        return { body: "{}", type: "application/json", failed: true };
      }
      const type = (response.headers && response.headers.get("content-type")) || "application/json";
      return response.text().then((body) => {
        remember(url, body, type);
        if (!(opts && opts.silent)) maybePrefetch(url, body);
        stats.stored++;
        return { body, type };
      });
    });
  });

  inflight.set(url, job);
  const clear = () => inflight.delete(url);
  job.then(clear, clear);
  return job.then((row) => asResponse(row.body, row.type));
}

/** 预取一个列表接口写入缓存（强制回源，结果回填）。 */
export function prefetchList(url) {
  if (!url || !isListApi(url)) return Promise.resolve(false);
  return fetchCached(url, { cache: "no-store" })
    .then((r) => !!(r && r.ok))
    .catch(() => false);
}

/** JSON 便捷入口：统一走缓存，返回解析后的对象。 */
export function getJSON(url, init) {
  const hit = fetchCached(url, init);
  const p = hit || (nativeFetch ? nativeFetch(url, init) : fetch(url, init));
  return p.then((r) => (r && r.ok ? r.json() : null)).catch(() => null);
}

/* ------------------------------------------------------------------ */
/* fetch 拦截安装（两站同一份实现，幂等）                                */
/* ------------------------------------------------------------------ */

let installed = false;

export function installFetchCache() {
  if (installed || typeof window === "undefined" || typeof window.fetch !== "function") return false;
  installed = true;
  const base = nativeFetch || window.fetch.bind(window);
  window.__sgFeedNativeFetch = base;

  window.fetch = function (input, init) {
    let url = "";
    let method = "GET";
    try {
      if (typeof input === "string") url = input;
      else if (input && typeof input.url === "string") { url = input.url; method = input.method || "GET"; }
      if (init && init.method) method = init.method;
    } catch (e) { return nativeFetch(input, init); }

    if (String(method).toUpperCase() !== "GET" || !url || !isListApi(url)) return nativeFetch(input, init);
    return fetchCached(url, init) || nativeFetch(input, init);
  };

  /* 兼容旧统计口径：gallery_view_keeper 时代读的是 __gvkStats */
  if (typeof window.__gvkStats === "undefined") window.__gvkStats = stats;
  if (typeof window.__galleryCacheStats === "undefined") {
    window.__galleryCacheStats = { served: 0, stored: 0, viewsRestored: 0, imageHits: 0, imageMisses: 0 };
  }
  return true;
}

export function resetCaches() {
  memory.clear();
  inflight.clear();
  reuseBudget.clear();
  memChars = 0;
}

/** 让列表缓存整体失效（收藏取消后强制回源，避免旧数据经内存/IndexedDB/自动补货复活）。
    只清「列表响应」与「视图位置」，不碰缩略图（缩略图是独立的 Cache API/blob 缓存）。 */
export function invalidateList() {
  memory.clear();
  inflight.clear();
  reuseBudget.clear();
  memChars = 0;
  const store = idb();
  if (store && typeof store.clear === "function") {
    try { store.clear(); } catch (e) { /* 忽略 */ }
  }
}

export function memoryStats() {
  return { entries: memory.size, chars: memChars, inflight: inflight.size, ...stats };
}

/* 模块加载即安装（gallery_view_keeper 也会调一次，幂等） */
installFetchCache();

if (typeof window !== "undefined") {
  window.SGFeed = {
    SITES,
    detectSite,
    isListApi,
    normalizeCdnUrl,
    thumbUrl,
    loadImage,
    ensureFeedStyles,
    DEFAULT_THUMB_WIDTH,
    setThumbWidth,
    getThumbWidth,
    DEFAULT_CACHE_LIMITS,
    getCacheLimits,
    setCacheLimits,
    setImageCacheConfig,
    getImageCacheConfig,
    FIRST_BATCH,
    resetImageBudget,
    imageBudgetLeft,
    LOOKAHEAD_CARDS,
    setLookaheadCards,
    getLookaheadCards,
    DEFAULT_GATE_ROOT_MARGIN_PX,
    setGateRootMargin,
    getGateRootMargin,
    DEFAULT_COUNT_TRIGGER_AT,
    setGateTriggerMode,
    getGateTriggerMode,
    setCountTriggerAt,
    getCountTriggerAt,
    fetchCached,
    prefetchList,
    setAutoPrefetch,
    getJSON,
    grantReuse,
    installFetchCache,
    invalidateList,
    invalidateFavoritesVersion,
    favoritesCacheStats,
    resetCaches,
    memoryStats,
    stats,
  };
}

export default {
  SITES,
  detectSite,
  isListApi,
  normalizeCdnUrl,
  thumbUrl,
  loadImage,
  ensureFeedStyles,
  DEFAULT_THUMB_WIDTH,
  setThumbWidth,
  getThumbWidth,
  DEFAULT_CACHE_LIMITS,
  getCacheLimits,
  setCacheLimits,
  setImageCacheConfig,
  getImageCacheConfig,
  FIRST_BATCH,
  resetImageBudget,
  imageBudgetLeft,
  LOOKAHEAD_CARDS,
  setLookaheadCards,
  getLookaheadCards,
  DEFAULT_GATE_ROOT_MARGIN_PX,
  setGateRootMargin,
  getGateRootMargin,
  DEFAULT_COUNT_TRIGGER_AT,
  setGateTriggerMode,
  getGateTriggerMode,
  setCountTriggerAt,
  getCountTriggerAt,
  fetchCached,
  prefetchList,
  getJSON,
  grantReuse,
  installFetchCache,
  invalidateFavoritesVersion,
  favoritesCacheStats,
  resetCaches,
  memoryStats,
};