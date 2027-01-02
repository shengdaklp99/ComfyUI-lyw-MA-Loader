import { maFetch } from "./sg_state.js";
/**
 * 画廊「历史」视图（两个画廊共用）
 *
 * 语义：记录“运行工作流时真正被加载进该画廊节点”的图，每个节点各自一份，
 * 后端按时间倒序返回、最多 100 条。点开「历史」后，浮层盖住画廊区域，
 * 同排其它选项一律变灰并清掉高亮残留，退出时原样还原。
 *
 * 网格完全复用各自画廊的网格：调用方传入 createGrid()，返回一个已经
 * bindGrid 过的画廊网格容器（D 站 .lywma-danbooru-image-grid / C 站 .lywma-civitai-cardholder），
 * 卡片尺寸、布局、滚动都由画廊自己的网格负责。
 */
import { el } from "./sg_ui.js";

const CSS_ID = "sg-history-css";

const CSS = `
.sg-history-btn.is-active{
  color:#fff !important;
  border-color:rgba(88,166,255,.75) !important;
  background:rgba(58,122,255,.28) !important;
  box-shadow:0 0 0 1px rgba(88,166,255,.5) inset;
}
/* 同排其它控件：激活历史时明确变灰（去色 + 降透明），仍可点击以切换模式 */
.sg-history-peer-dim{
  opacity:.35 !important;
  -webkit-filter:grayscale(.85) !important;
  filter:grayscale(.85) !important;
  transition:opacity .15s, filter .15s;
}
.sg-history-locked{ opacity:.45 !important; pointer-events:none !important; cursor:not-allowed !important; }
/* 激活历史时隐藏背景画廊卡片上的常驻红心，避免它们浮在面板上（双保险）。
   必须用直接子选择器 >：背景 imageGrid 是 root 的直接子元素；历史面板里的网格
   嵌在 .sg-history-panel > .sg-history-slot 里，用后代选择器会连历史卡片自己的按钮一起隐藏。 */
.sg-history-active > .lywma-danbooru-image-grid > .lywma-danbooru-image-wrapper > .lywma-danbooru-image-left-buttons .lywma-danbooru-favorite-button,
.sg-history-active > .lywma-danbooru-image-grid > .lywma-danbooru-image-wrapper > .lywma-danbooru-image-buttons{ opacity:0 !important; }
.sg-history-panel{
  /* 必须完全不透明：收藏夹模式下卡片红心常驻，半透明背景会把它们透出来变成"爱心残留" */
  position:absolute; left:8px; right:8px; bottom:8px; z-index:20;
  display:flex; flex-direction:column; min-height:0;
  border:1px solid rgba(255,255,255,.14); border-radius:10px;
  background:#141419; box-shadow:0 12px 34px rgba(0,0,0,.55);
  overflow:hidden;
}
/* 网格槽：画廊网格（sg-gallery-grid）在这里撑满剩余高度。
   必须 column + flex:1：D 站 masonry 网格靠 height:0 + flex:1 撑开，C 站 abs 网格靠 height:100% */
.sg-history-panel .sg-history-slot{
  flex:1 1 auto; min-height:0; display:flex; flex-direction:column; position:relative;
}
.sg-history-panel .sg-history-slot > .sg-gallery-grid{
  flex:1 1 auto; min-width:0; width:100%;
}
.sg-history-empty{
  position:absolute; inset:0; z-index:2;
  display:flex; align-items:center; justify-content:center;
  color:#8b93a1; font-size:12px; padding:18px; text-align:center; line-height:1.7;
  background:#141419;
}
/* 历史卡片高亮（复用真实卡片，用 outline 不干扰画廊自身边框） */
.sg-history-panel .is-current,
.sg-history-panel > .is-current{ outline:2px solid #4ea1ff; outline-offset:-2px; }
`;

function ensureCss() {
  if (document.getElementById(CSS_ID)) return;
  const style = document.createElement("style");
  style.id = CSS_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

/* 临时诊断：把「历史」的点击/异常送到后端日志，便于在没有控制台的情况下定位 */
function dbg(msg, level) {
  try {
    maFetch("/malora_gallery/logs/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ logs: [{ level: level || "INFO", component: "sg_history", message: String(msg) }] }),
      cache: "no-store",
    }).catch(() => {});
  } catch (e) { /* 忽略 */ }
}

/** 视图切换态：active 相关类名，激活历史时清掉、退出时还原 */
const ACTIVE_CLASSES = ["active", "is-active", "selected"];

/**
 * @param {object} opts
 * @param {HTMLElement} opts.insertInto  胶囊按钮所在行
 * @param {HTMLElement} opts.anchor      胶囊插在它前面（可为空=追加到行尾）
 * @param {HTMLElement} opts.root        画廊根容器（浮层挂这里，需可定位）
 * @param {HTMLElement} opts.offsetEl    浮层顶边参照（工具栏），用于避开它
 * @param {() => Promise<Array>} opts.fetchEntries  取历史（返回 [{ts,item}]）
 * @param {(entry) => void} opts.applyEntry         点击卡片：设成节点当前图
 * @param {() => Array<HTMLElement>} opts.collectLocks 激活时要禁用的元素
 * @param {() => Array<HTMLElement>} [opts.peerEls]   同排要变灰的控件
 * @param {() => string|number} [opts.currentId]    当前选中图 id，用于高亮
 * @param {(item, entry) => HTMLElement} [opts.buildCard] 用画廊真实卡片构造器渲染一张历史卡
 * @param {() => HTMLElement} [opts.createGrid]      返回一个已 bindGrid 的画廊网格容器
 */
export function createHistoryView(opts) {
  ensureCss();
  const { insertInto, anchor, root, offsetEl, fetchEntries, applyEntry, collectLocks, currentId, buildCard, createGrid } = opts;

  const btn = el("button", {
    type: "button",
    className: "sg-btn sg-btn--sm sg-history-btn",
    title: "历史：这个节点运行工作流时加载过的图（按时间倒序，最多 100 条）",
    textContent: "历史",
    style: { flex: "0 0 auto" },
  });
  if (insertInto) anchor ? insertInto.insertBefore(btn, anchor) : insertInto.append(btn);

  // 无头部：面板里只有一个网格槽（画廊自己的网格）+ 空状态覆盖层
  const panel = el("div", { className: "sg-history-panel", style: { display: "none" } });
  const slot = el("div", { className: "sg-history-slot" });
  let gridEl;
  try { gridEl = typeof createGrid === "function" ? createGrid() : null; } catch (e) { gridEl = null; }
  if (!gridEl) gridEl = el("div", { className: "sg-history-grid" });
  slot.appendChild(gridEl);
  const emptyEl = el("div", { className: "sg-history-empty", style: { display: "none" } });
  panel.appendChild(slot);
  panel.appendChild(emptyEl);
  if (root) root.append(panel);

  let open = false;
  const locked = new Map();   // 被禁用的控件：原状态
  const dimmed = new Map();   // 被变灰/清高亮的同排控件：原状态

  function placePanel() {
    const base = (root.getBoundingClientRect && root.getBoundingClientRect()) || { top: 0 };
    const el2 = offsetEl && offsetEl.getBoundingClientRect ? offsetEl.getBoundingClientRect() : null;
    const top = el2 ? Math.max(0, el2.bottom - base.top + 6) : 8;
    panel.style.top = `${Math.round(top)}px`;
  }

  /* 同排的所有可交互控件：优先用 peerEls()，再补上按钮所在行的其它按钮/输入。 */
  function rowPeers() {
    const out = [];
    try { (opts.peerEls && opts.peerEls() || []).forEach((e) => e && out.push(e)); } catch (e) { /* 忽略 */ }
    const row = btn.parentElement;
    if (row) {
      Array.from(row.children).forEach((c) => {
        if (c === btn) return;
        if (/^(BUTTON|INPUT|SELECT|LABEL)$/.test(c.tagName)) out.push(c);
        Array.from(c.querySelectorAll ? c.querySelectorAll("button,input,select") : []).forEach((k) => {
          if (k !== btn) out.push(k);
        });
      });
    }
    return out;
  }

  function dimAll() {
    dimmed.clear();
    for (const node of rowPeers()) {
      if (!node || dimmed.has(node)) continue;
      const st = {
        cls: (node.className || "").toString(),
        opacity: node.style ? node.style.opacity : "",
        filter: node.style ? node.style.filter : "",
      };
      dimmed.set(node, st);
      ACTIVE_CLASSES.forEach((c) => node.classList && node.classList.remove(c));
      node.classList && node.classList.add("sg-history-peer-dim");
    }
  }

  function undimAll() {
    for (const [node, st] of dimmed) {
      try {
        if (node.className !== undefined) node.className = st.cls;
        if (node.style) { node.style.opacity = st.opacity; node.style.filter = st.filter; }
      } catch (e) { /* 忽略 */ }
    }
    dimmed.clear();
  }

  function lockAll() {
    locked.clear();
    let els = [];
    try { els = collectLocks() || []; } catch (e) { els = []; }
    for (const node of els) {
      if (!node || locked.has(node)) continue;
      locked.set(node, { disabled: node.disabled });
      try { node.disabled = true; } catch (e) { /* 非控件元素忽略 */ }
      node.classList && node.classList.add("sg-history-locked");
      const wrap = (node.closest && node.closest("label")) || null;
      if (wrap && wrap !== node && !locked.has(wrap)) {
        locked.set(wrap, { disabled: wrap.disabled, isWrap: true });
        wrap.classList.add("sg-history-locked");
      }
    }
  }

  function unlockAll() {
    for (const [node, st] of locked) {
      try { if (!st.isWrap) node.disabled = st.disabled; } catch (e) { /* 忽略 */ }
      node.classList && node.classList.remove("sg-history-locked");
    }
    locked.clear();
  }

  /* 用画廊真实卡片构造器渲染；没有构造器时退回一张简单卡片 */
  function buildItemCard(item, entry) {
    if (typeof buildCard === "function") {
      try {
        const card = buildCard(item, entry);
        if (card) return card;
      } catch (e) { console.error("[history] buildCard failed", e); }
    }
    const raw = item.url || item.preview_url || item.image_url || item.sample_url || "";
    const card = el("div", { className: "sg-history-card", title: "点击设为当前图" });
    if (raw) {
      const img = el("img", { loading: "lazy", src: raw, alt: "" });
      img.addEventListener("error", () => { img.style.visibility = "hidden"; });
      card.append(img);
    }
    const d = new Date((Number(entry.ts) || 0) * 1000);
    const ts = Number.isNaN(d.getTime()) ? "" :
      `${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`;
    card.append(el("div", { className: "sg-history-tag", textContent: ts }));
    return card;
  }

  function render(entries) {
    gridEl.textContent = "";
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) {
      emptyEl.style.display = "flex";
      emptyEl.textContent = "还没有记录。跑一次工作流后，这里会按时间倒序列出这个节点加载过的图（最多 100 条）。";
      return;
    }
    emptyEl.style.display = "none";
    const curId = String((currentId && currentId()) || "");
    list.forEach((entry) => {
      const item = (entry && entry.item) || {};
      const card = buildItemCard(item, entry);
      if (curId && String(item.id || item.post_id || "") === curId) card.classList.add("is-current");
      // 复用真实卡片时，卡片自己已处理“设为当前图”，这里不再重复应用
      if (typeof buildCard !== "function") {
        card.addEventListener("click", (ev) => {
          if (ev.target.closest("button")) return;
          try { applyEntry(entry); } catch (e) { console.error("[history] apply failed", e); }
        });
      }
      gridEl.appendChild(card);
      // 图片加载后高度会变，复用画廊自己的重排入口再排一次
      const img = card.querySelector("img, video");
      if (img && typeof gridEl.__sgRelayout === "function") {
        img.addEventListener("load", () => gridEl.__sgRelayout(), { once: true });
      }
    });
    // 卡片插入后主动重排一次：bindGrid 初次绑定时网格还没连到 DOM（layoutAbs 会 early-return），
    // 所以尺寸(--sg-card-w)可能还是 CSS 默认值，必须在这里按真实容器宽度重算，才能和正常画廊一致。
    if (typeof gridEl.__sgRelayout === "function") gridEl.__sgRelayout();
  }

  async function load() {
    emptyEl.style.display = "none";
    emptyEl.textContent = "读取中…";
    // 读取中先显示一次，成功 render 会隐藏；失败则留在空状态上提示
    emptyEl.style.display = "flex";
    try {
      const entries = await fetchEntries();
      render(entries);
    } catch (e) {
      console.error("[history] fetch failed", e);
      emptyEl.style.display = "flex";
      emptyEl.textContent = `历史读取失败：${e && e.message ? e.message : e}`;
    }
  }

  /* 同排的模式按钮：不锁死，只变灰；点它们 = 切换到那个模式（历史自动退出） */
  const peerBound = new WeakSet();
  function peers() {
    try { return rowPeers(); } catch (e) { return []; }
  }
  function bindPeers() {
    peers().forEach((p) => {
      if (!p || peerBound.has(p)) return;
      peerBound.add(p);
      const leave = () => { if (open) hide(); };
      p.addEventListener("pointerdown", leave, true);
      p.addEventListener("focusin", leave, true);
      p.addEventListener("change", leave, true);
    });
  }

  function show() {
    if (open) return;
    try {
      open = true;
      btn.classList.add("is-active");
      if (root) root.classList.add("sg-history-active");
      placePanel();
      panel.style.display = "flex";
      bindPeers();
      dimAll();
      lockAll();
      load();
    } catch (e) {
      dbg(`show ERR ${(e && e.stack) || e}`, "ERROR");
      open = false;
      btn.classList.remove("is-active");
      if (root) root.classList.remove("sg-history-active");
      undimAll();
      unlockAll();
      try { panel.style.display = "none"; } catch (e2) { /* 忽略 */ }
    }
  }

  function hide() {
    if (!open) return;
    open = false;
    btn.classList.remove("is-active");
    if (root) root.classList.remove("sg-history-active");
    undimAll();
    unlockAll();
    panel.style.display = "none";
  }

  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (open) hide();
    else show();
  });

  /* 节点被缩放/移动/工具栏换行时，浮层顶边跟着工具栏走 */
  const onResize = () => { if (open) placePanel(); };
  window.addEventListener("resize", onResize);

  return {
    button: btn,
    isOpen: () => open,
    open: show,
    close: hide,
    reload: load,
    grid: gridEl,
    destroy: () => {
      hide();
      window.removeEventListener("resize", onResize);
      if (panel.parentElement) panel.remove();
      if (btn.parentElement) btn.remove();
    },
  };
}

export default createHistoryView;
