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
    const grid = host.querySelector(".civitai-cardholder, .danbooru-image-grid");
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
