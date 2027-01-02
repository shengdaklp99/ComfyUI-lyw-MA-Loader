/**
 * lyw Super Gallery — 统一加载状态
 *
 * 两个画廊的"加载中 / 没结果 / 出错"都用同一套 DOM 与样式，只差放在哪：
 *   · 网格内：statusHTML(kind, text) 插进网格（D 站）；
 *   · 网格上方：setBarStatus(host, kind, text) 常驻一条状态栏（C 站）。
 */

const STYLE_ID = "sg-state-style";

const CSS = `
.sg-statusbar{
  display:flex; align-items:center; justify-content:center; gap:8px;
  width:100%; margin:0; padding:12px 0 8px;
  color:rgba(255,255,255,.62); font-size:12px; line-height:1.3;
  text-align:center;
}
/* 放进 flex 网格时独占整行，不被当成一张卡片 */
.sg-gallery-grid > .sg-statusbar{ flex:1 0 100% !important; max-width:none !important; width:auto !important; }
.sg-statusbar__ring{
  width:14px; height:14px; flex:none; border-radius:50%;
  border:2px solid rgba(255,255,255,.16); border-top-color:#2e6fe6;
  animation:sg-status-spin .8s linear infinite;
}
@keyframes sg-status-spin{ to{ transform:rotate(360deg); } }
.sg-statusbar[data-kind="empty"]{ color:rgba(255,255,255,.5); }
.sg-statusbar[data-kind="empty"] .sg-statusbar__ring,
.sg-statusbar[data-kind="error"] .sg-statusbar__ring{ display:none; }
.sg-statusbar[data-kind="error"]{ color:#ff8a8a; }
.sg-statusbar[hidden]{ display:none !important; }
`;

export function ensureStateStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = CSS;
  (document.head || document.body).appendChild(s);
}

const KIND_DEFAULT_TEXT = { loading: "加载中…", empty: "没有结果", error: "加载失败" };

/** 生成网格内状态条 HTML（可附加兼容类名，供旧选择器继续命中） */
export function statusHTML(kind, text, extraClass = "") {
  ensureStateStyles();
  const label = text || KIND_DEFAULT_TEXT[kind] || "";
  const cls = `sg-statusbar${extraClass ? " " + extraClass : ""}`;
  return `<div class="${cls}" data-kind="${kind}"><span class="sg-statusbar__ring"></span><span class="sg-statusbar__text">${label}</span></div>`;
}

/** 面板级常驻状态条：插在网格前面，kind=null 时隐藏 */
export function setBarStatus(host, kind, text) {
  if (!host) return null;
  ensureStateStyles();
  let bar = host.querySelector(":scope > .sg-statusbar");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "sg-statusbar";
    const grid = host.querySelector(".lywma-civitai-cardholder, .lywma-danbooru-image-grid");
    host.insertBefore(bar, grid || null);
  }
  if (!kind) {
    bar.hidden = true;
    return bar;
  }
  bar.hidden = false;
  bar.dataset.kind = kind;
  bar.innerHTML = "";
  const ring = document.createElement("span");
  ring.className = "sg-statusbar__ring";
  const label = document.createElement("span");
  label.className = "sg-statusbar__text";
  label.textContent = text || KIND_DEFAULT_TEXT[kind] || "";
  bar.append(ring, label);
  return bar;
}

export default { ensureStateStyles, statusHTML, setBarStatus };

// 内嵌画廊单独保存状态和请求中间件，不改网页全局函数。
import { api as lywApi } from "/scripts/api.js";
const storeKey = key => key === "Comfy.Locale" ? key : "lyw.ma.gallery." + key;
export const maStore = Object.freeze({
  getItem: key => globalThis.localStorage.getItem(storeKey(key)),
  setItem: (key, value) => globalThis.localStorage.setItem(storeKey(key), value),
  removeItem: key => { if (key !== "Comfy.Locale") globalThis.localStorage.removeItem(storeKey(key)); }
});
export const maSpace = Object.create(null);
maSpace.fetch = (input, init) => {
  if (typeof input === "string" && /^\/malora_(?:gallery|civitai)\//.test(input)) {
    return lywApi.fetchApi(input, init);
  }
  return globalThis.fetch(input, init);
};
export const maFetch = (input, init) => maSpace.fetch(input, init);

// 仅过滤画廊控件中的结构化凭据字段和 URL 参数，正负词、标签与正文原样保留。
const privateField = /^(?:(?:danbooru|gelbooru|civitai|pixiv)[_-]?)?(?:api[_-]?key|auth(?:orization)?|access[_-]?token|refresh[_-]?token|api[_-]?token|token|password|cookie|phpsessid|session[_-]?id|client[_-]?secret|secret|signature|x-amz-(?:signature|security-token|credential))$/i;
function cleanLink(value, depth = 0) {
  if (typeof value !== "string" || !value || depth > 2) return value;
  const plain = value.replace(/^((?:https?:)?\/\/)[^/?#]*@/i, "$1");
  const start = plain.indexOf("?");
  if (start < 0) return plain;
  const fragment = plain.indexOf("#", start);
  const tail = fragment >= 0 ? plain.slice(fragment) : "";
  const fields = plain.slice(start + 1, fragment < 0 ? undefined : fragment).split("&");
  const kept = [];
  for (const field of fields) {
    const i = field.indexOf("=");
    const key = i < 0 ? field : field.slice(0, i);
    try {
      const name = decodeURIComponent(key);
      if (privateField.test(name)) continue;
      if (/^(?:url|src|image_url|preview_url)$/i.test(name) && i >= 0) {
        const nested = decodeURIComponent(field.slice(i+1));
        const safe = cleanLink(nested, depth+1);
        if (safe !== nested) { kept.push(key + "=" + encodeURIComponent(safe)); continue; }
      }
    } catch (_) { /* 无法解码的不相关字段照旧 */ }
    kept.push(field);
  }
  return plain.slice(0, start) + (kept.length ? "?" + kept.join("&") : "") + tail;
}
export function cleanGalleryValue(value, key = "") {
  if (value === null || typeof value !== "object") {
    return /(?:url|uri|src)$/i.test(key) ? cleanLink(value) : value;
  }
  if (Array.isArray(value)) return value.map(v => cleanGalleryValue(v));
  const next = Object.create(null);
  for (const [k,v] of Object.entries(value)) {
    if (!privateField.test(k)) next[k] = cleanGalleryValue(v, k);
  }
  return next;
}
export function guardSelection(widget) {
  if (!widget || widget.name !== "selection_data") return;
  const desc = Object.getOwnPropertyDescriptor(widget, "value");
  const clean = v => {
    if (typeof v !== "string") return cleanGalleryValue(v);
    if (!/(?:api[_-]?key|token|password|cookie|phpsessid|auth|session[_-]?id|signature|secret|credential|%[0-9a-f]{2}|@)/i.test(v)) return v;
    try {
      const obj = JSON.parse(v);
      const scrubbed = cleanGalleryValue(obj);
      return JSON.stringify(obj) === JSON.stringify(scrubbed) ? v : JSON.stringify(scrubbed);
    } catch (_) { return v; }
  };
  if (desc && desc.configurable && "value" in desc && desc.writable) {
    let v = clean(desc.value);
    Object.defineProperty(widget, "value", { configurable: true, enumerable: desc.enumerable, get: () => v, set: x => { v = clean(x); } });
  }
  const old = widget.serializeValue;
  widget.serializeValue = function(...args) {
    const v = typeof old === "function" ? old.apply(this,args) : this.value;
    return v && typeof v.then === "function" ? v.then(clean) : clean(v);
  };
}
