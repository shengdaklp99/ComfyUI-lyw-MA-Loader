import { maSpace } from "./sg_state.js";
/**
 * lyw Super Gallery — 统一网格
 *
 * 两种模式，一套视觉：
 *   · masonry（D 站）：CSS 多列瀑布流。纵向/横向缝隙都只有一个 --sg-gap，
 *     不会像 flex-wrap 那样被"本行最高的那张"撑出空洞；列宽按容器实宽现算，
 *     永远铺满整行、右边缘对齐。
 *   · skin（C 站）：C 站上游自带瀑布流摆位（周期性写 left/top），我们只补
 *     圆角和统一样式，不接管摆位，避免两边互相覆盖。
 *
 * 圆角、等缝隙是两站共同的视觉基线。
 */

const STYLE_ID = "sg-grid-style";

const CSS = `
.sg-gallery-grid{
  --sg-gap:8px;
  --sg-card-min:200px;
  --sg-card-w:200px;
  --sg-cols:4;
  box-sizing:border-box !important;
}
/* —— 共同视觉：圆角 —— */
.sg-gallery-grid > *{
  box-sizing:border-box !important;
  border-radius:10px !important;
  overflow:hidden !important;
}
.sg-gallery-grid > * img,
.sg-gallery-grid > * video{
  display:block !important;
  border-radius:10px !important;
}
/* —— masonry 模式（D 站）：自己就是滚动容器（上游把 scroll 监听听在这层，
   高度 0 + flex 撑开，靠绝对定位子元素撑出可滚区域，补货逻辑不会失效） —— */
.sg-gallery-grid.sg-masonry{
  display:block !important;
  position:relative !important;
  width:100% !important;
  max-width:100% !important;
  height:0 !important;
  flex:1 1 auto !important;
  min-height:0 !important;
  max-height:none !important;
  overflow-y:auto !important;
  overflow-x:hidden !important;
  column-count:auto !important;
  /* 关键：滚动条空间始终预留。空网格(无滚动条)和有内容(有滚动条)的 clientWidth
     因此恒定，列宽不会因滚动条出现/消失而重算 —— 消除"加载瞬间先放大再缩回"。 */
  scrollbar-gutter:stable !important;
}
.sg-gallery-grid.sg-masonry > *{
  display:block !important;
  position:absolute !important;
  left:0 !important;
  top:0 !important;
  width:var(--sg-card-w) !important;
  max-width:var(--sg-card-w) !important;
  min-width:0 !important;
  margin:0 !important;
  float:none !important;
  transform:none !important;
}
.sg-gallery-grid.sg-masonry > * img,
.sg-gallery-grid.sg-masonry > * video{
  width:100% !important;
  height:auto !important;
}
/* —— abs 模式（C 站）：上游容器高度被钉死 + overflow:hidden，用 CSS 多列会被
   横向切成几十列。这里改成完全由我们接管摆位：卡片绝对定位、JS 贪心放进最短列，
   容器高度按最长列写回，父级那层固定高度/裁剪一起中和掉。 —— */
.sg-gallery-grid.sg-abs-grid{
  display:block !important;
  position:relative !important;
  width:100% !important;
  height:100% !important;
  max-height:100% !important;
  min-height:0 !important;
  overflow-y:auto !important;
  overflow-x:hidden !important;
  column-count:auto !important;
  scrollbar-gutter:stable !important; /* 同上：宽度不随滚动条有无而变 */
}
.sg-gallery-grid.sg-abs-grid > *{
  position:absolute !important;
  left:0 !important;
  top:0 !important;
  right:auto !important;
  bottom:auto !important;
  float:none !important;
  margin:0 !important;
  width:var(--sg-card-w) !important;
  max-width:var(--sg-card-w) !important;
  min-width:0 !important;
  transform:none !important;
}
.sg-gallery-grid.sg-abs-grid > * img,
.sg-gallery-grid.sg-abs-grid > * video{
  width:100% !important;
  height:auto !important;
}
/* C 站外壳：当滚动视口，固定回节点可用高度 */
.sg-abs-host{
  height:100% !important;
  max-height:100% !important;
  min-height:0 !important;
  overflow-y:auto !important;
  overflow-x:hidden !important;
}
/* 父级成了滚动视口后，工具条要吸顶，否则一滚就跟着跑掉 */
.sg-abs-host > .lywma-danbooru-controls,
.sg-abs-host > .sg-panel{
  position:sticky !important;
  top:0 !important;
  z-index:6 !important;
}

.sg-gallery-grid.sg-flex-grid{
  display:flex !important;
  flex-wrap:wrap !important;
  align-content:flex-start !important;
  align-items:flex-start !important;
  justify-content:flex-start !important;
  width:100% !important;
  max-width:100% !important;
  height:auto !important;
  max-height:none !important;
  overflow:visible !important;
  gap:var(--sg-gap) !important;
}
.sg-gallery-grid.sg-flex-grid > *{
  flex:0 0 var(--sg-card-w) !important;
  width:var(--sg-card-w) !important;
  max-width:var(--sg-card-w) !important;
  min-width:0 !important;
  margin:0 !important;
  position:relative !important;
  left:auto !important;
  top:auto !important;
}
.sg-gallery-grid.sg-flex-grid > * img,
.sg-gallery-grid.sg-flex-grid > * video{
  width:100% !important;
  height:auto !important;
}
/* 可见区虚拟化：离屏卡片移出渲染树（display:none），用这个占位元素撑住滚动高度。
   绝对定位卡片如果被 display:none 会丢掉可滚高度，所以必须由 spacer 承担总高度。 */
.sg-gallery-grid > .sg-virtual-spacer{
  display:block !important;
  position:relative !important;
  left:0 !important;
  top:0 !important;
  width:1px !important;
  max-width:1px !important;
  min-width:0 !important;
  min-height:0 !important;
  margin:0 !important;
  padding:0 !important;
  border:0 !important;
  visibility:hidden !important;
  pointer-events:none !important;
  transform:none !important;
  z-index:-1 !important;
}
.sg-gallery-grid > .sg-vcard-hidden{
  display:none !important;
}
`;

export function ensureGridStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = CSS;
  (document.head || document.body).appendChild(s);
}

function num(el, prop, fallback) {
  const v = parseFloat(getComputedStyle(el).getPropertyValue(prop));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** 按容器实宽算列数 / 列宽，写进 --sg-cols 与 --sg-card-w */
export function layoutGrid(el) {
  if (!el || !el.isConnected) return;
  const gap = num(el, "--sg-gap", 8);
  const min = num(el, "--sg-card-min", 200);
  const cs = getComputedStyle(el);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  /* 多列容器如果只写 width:100%，父级又是按内容撑宽的 flex，宽度会互相
     顶起来（实测能撑到 2700px、算出 12 列）。所以这里量父级实宽，钉死像素宽。 */
  const parent = el.parentElement;
  const base = (parent && parent.clientWidth) || el.clientWidth;
  const avail = base - padL - padR;
  if (avail <= 0) return;
  /* 容器是 border-box：宽度要写成"父级宽"，avail 只用来算列——否则内边距会
     把最后一行挤掉一列（实测 670 容器 + 5px 内边距 → 第三列被折到下一行） */
  el.style.setProperty("width", `${base.toFixed(2)}px`, "important");
  const cols = Math.max(1, Math.floor((avail + gap) / (min + gap)));
  const w = Math.max(1, (avail - (cols - 1) * gap) / cols - 0.05);
  el.style.setProperty("--sg-cols", String(cols));
  el.style.setProperty("--sg-card-w", `${w.toFixed(2)}px`);
}

/**
 * 给容器挂上统一网格（幂等）
 * @param {HTMLElement} el
 * @param {string} extraClass
 * @param {{mode?: "masonry"|"skin"}} opts  masonry=我们自己摆；skin=只补视觉
 */
/* —— C 站：绝对定位瀑布流 —— */
/* C 站外层：让紧邻的那层当滚动视口（高度锁回 100%），不要往上放开，
   否则内容会直接溢出到画布上被裁掉。 */
function openAncestors(el) {
  const wrap = el.parentElement;
  if (!wrap || wrap === document.body) return;
  /* 每次布局都写一遍：卡片列表刷新时父级可能被重建，缓存 class 会失效。
     上游自己也在这层写 !important，样式表里加类压不住，直接上 inline。 */
  if (wrap.__sgHosted && wrap.style.getPropertyValue("overflow-y")) return;
  wrap.__sgHosted = true;
  wrap.classList.add("sg-abs-host");
  wrap.style.setProperty("height", "100%", "important");
  wrap.style.setProperty("max-height", "100%", "important");
  wrap.style.setProperty("min-height", "0", "important");
  wrap.style.setProperty("overflow-y", "auto", "important");
  wrap.style.setProperty("overflow-x", "hidden", "important");
}

/* 卡片高度：绝对定位的卡片里 <img> 高度是 auto，未加载时量出来是 0，
   所以不能靠 getBoundingClientRect。改成"给 img 钉 aspect-ratio"，
   高度就完全由列宽 + 图片比例决定，稳定可算。 */
function imgRatio(img) {
  const nw = img.naturalWidth || 0;
  const nh = img.naturalHeight || 0;
  if (nw > 0 && nh > 0) {
    img.style.setProperty("aspect-ratio", `${nw} / ${nh}`, "important");
    img.style.setProperty("height", "auto", "important");
    return nw / nh;
  }
  return 0;
}

function cardHeight(card, colW) {
  const img = card.querySelector("img, video");
  const ratio = (img && imgRatio(img)) || 0;
  const imgH = ratio > 0 ? colW / ratio : colW * 0.75;
  /* 文字/按钮等非图片部分：卡片在绝对定位下自身的 scrollHeight 里就是
     图 + 文字的总高，减去图占的那部分即可 */
  const total = card.scrollHeight || 0;
  const extra = Math.max(0, total - imgH);
  return imgH + extra;
}

/** 合并重排：图片逐个加载会连着触发，60ms 内的多次请求只跑一次 */
function scheduleAbs(el, scroller) {
  if (el.__sgAbsT) return;
  el.__sgAbsT = setTimeout(() => {
    el.__sgAbsT = null;
    layoutAbs(el, scroller);
    /* 兜底：图片/样式到位后高度可能还会变一次，900ms 后再对一次就收工，
       多次调用会被同一个 timer 合并掉 */
    clearTimeout(el.__sgSettle2);
    el.__sgSettle2 = setTimeout(() => layoutAbs(el, scroller), 900);
  }, 60);
}

function getVirtualCardKids(el) {
  return Array.from(el.children).filter((k) => k.nodeType === 1 && !k.classList.contains("sg-virtual-spacer"));
}

const virtualGrids = new Set();

/* 画布平移/缩放后，节点在屏幕上的位置变了，但内部滚动条没动：
   需要主动重算一次屏幕可见区。这里按 80ms 合并，避免拖动画布时每帧读布局。 */
let canvasCullTimer = 0;
function scheduleCanvasViewportCull() {
  if (canvasCullTimer) return;
  canvasCullTimer = setTimeout(() => {
    canvasCullTimer = 0;
    for (const el of virtualGrids) {
      if (!el.isConnected) { virtualGrids.delete(el); continue; }
      try { sgApplyVirtualCulling(el, el.__sgVirtualScroller || false); } catch (e) { /* 忽略 */ }
    }
  }, 80);
}
(function installCanvasViewportCull() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (maSpace.__sgCanvasViewportCullInstalled) return;
  maSpace.__sgCanvasViewportCullInstalled = 1;
  if (maSpace.__LYW_SG_CANVAS_VIEWPORT_CULL === false) return;
  const INTERACTIVE_SEL = "input,textarea,select,button,[contenteditable='true'],.dom-widget,.litecontextmenu,.comfy-modal,.p-dialog,.sg-panel,.sg-toast,.litegraph.litecontextmenu";
  const isCanvasBackground = (target) => target instanceof Element && !target.closest(INTERACTIVE_SEL);
  let down = null;
  window.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    if (!isCanvasBackground(e.target)) { down = null; return; }
    down = { id: e.pointerId, x: e.clientX, y: e.clientY, btn: e.button };
  }, { capture: true, passive: true });
  window.addEventListener("pointermove", (e) => {
    if (!down || e.pointerId !== down.id) return;
    if (!(e.buttons & (1 << down.btn))) { down = null; return; }
    if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 3) {
      if (virtualGrids.size) scheduleCanvasViewportCull();
    }
  }, { capture: true, passive: true });
  const release = () => {
    if (!down) return;
    down = null;
    if (virtualGrids.size) setTimeout(scheduleCanvasViewportCull, 90);
  };
  window.addEventListener("pointerup", release, { capture: true, passive: true });
  window.addEventListener("pointercancel", release, { capture: true, passive: true });
  window.addEventListener("wheel", (e) => {
    if (!isCanvasBackground(e.target)) return;
    if (virtualGrids.size) scheduleCanvasViewportCull();
  }, { capture: true, passive: true });
})();

/* 只让当前滚动视口附近（上下各 600px 余量）的卡片留在渲染树里。
   一个节点通常几十上百张卡片，但用户一眼只看得到 10~20 张；
   把远处卡片 display:none 后，拖动画布时浏览器不再为它们做布局/合成。
   画布缩放/拖动后，还会把范围收窄到「画布屏幕可见区 ∩ 滚动视口」，
   节点被放大到超出屏幕或只露出一部分时，屏幕外的卡片也不参与绘制。 */
function sgApplyVirtualCulling(el, scroller) {
  if (!el || !el.isConnected) return;
  const kids = getVirtualCardKids(el);
  if (!kids.length) return;
  let sc = el;
  const host = !scroller ? el.closest(".sg-abs-host") : null;
  if (host && host.scrollHeight > host.clientHeight + 10) sc = host;
  else if (el.scrollHeight > el.clientHeight + 10) sc = el;
  else if (host) sc = host;
  const sr = sc.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  /* el 自己就是滚动容器时，卡片 top 本来就相对它的滚动内容，不需要再加 scrollTop；
     只有滚动发生在父级 .sg-abs-host 上时，才换算 el 在父级滚动内容里的起点。 */
  const elTopInSc = (sc === el) ? 0 : ((er.top - sr.top) + sc.scrollTop);
  const overscan = 600;
  let viewTop = 0;
  let viewBottom = sc.clientHeight;
  /* 屏幕可见区换算成滚动容器内部坐标（画布缩放后 sr.height != clientHeight）。 */
  try {
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (vw > 0 && vh > 0 && sr.height > 0 && sc.clientHeight > 0) {
      const margin = 160;
      const interTop = Math.max(sr.top, -margin);
      const interBottom = Math.min(sr.bottom, vh + margin);
      const k = sc.clientHeight / sr.height;
      const bTop = sc.clientTop || 0;
      viewTop = Math.max(0, (interTop - sr.top - bTop) * k);
      viewBottom = Math.min(sc.clientHeight, (interBottom - sr.top - bTop) * k);
      if (viewBottom < viewTop) { viewTop = 0; viewBottom = 0; }
    }
  } catch (e) { /* 回退到完整滚动视口 */ }
  const minY = sc.scrollTop - elTopInSc + viewTop - overscan;
  const maxY = sc.scrollTop - elTopInSc + viewBottom + overscan;
  for (const card of kids) {
    const y = card.__sgY;
    let visible;
    if (y == null) {
      visible = true;
    } else {
      const h = card.__sgH || 400;
      visible = (y + h >= minY) && (y <= maxY);
    }
    const hidden = card.classList.contains("sg-vcard-hidden");
    if (hidden !== !visible) card.classList.toggle("sg-vcard-hidden", !visible);
  }
}

function bindVirtualScroll(el, scroller) {
  el.__sgVirtualScroller = scroller;
  virtualGrids.add(el);
  if (el.__sgVirtualBound) return;
  el.__sgVirtualBound = true;
  const onScroll = () => {
    if (el.__sgVRaf) return;
    el.__sgVRaf = requestAnimationFrame(() => {
      el.__sgVRaf = 0;
      sgApplyVirtualCulling(el, scroller);
    });
  };
  el.addEventListener("scroll", onScroll, { passive: true });
  const host = el.closest(".sg-abs-host");
  if (host) host.addEventListener("scroll", onScroll, { passive: true });
}

export function layoutAbs(el, scroller = false) {
  if (!el || !el.isConnected) return;
  const gap = num(el, "--sg-gap", 8);
  const min = num(el, "--sg-card-min", 200);
  const cs = getComputedStyle(el);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  /* 两站都由卡片容器自己当滚动容器（上游的补货监听挂在这层）。
     宽度来源不同：D 站容器宽度就是自己的 clientWidth；C 站上游那层是 flex 自适应，
     用自己宽度会越算越窄，取"节点 DOM 容器"和父级里更宽的那个。 */
  let base;
  if (scroller) {
    base = el.clientWidth || 0;
  } else {
    const parentW = (el.parentElement && el.parentElement.clientWidth) || 0;
    const widget = el.closest(".dom-widget");
    const widgetW = (widget && widget.clientWidth) || 0;
    base = parentW >= 320 ? parentW : Math.max(parentW, widgetW);
  }
  const width = base;
  const avail = width - padL - padR;
  if (avail <= 0) return;
  const cols = Math.max(1, Math.floor((avail + gap) / (min + gap)));
  const colW = (avail - (cols - 1) * gap) / cols - 0.05;
  el.style.setProperty("--sg-cols", String(cols));
  el.style.setProperty("--sg-card-w", `${colW.toFixed(2)}px`);

  const kids = getVirtualCardKids(el);
  /* 先只定宽、量真实高度：绝对定位的卡片一旦宽度确定，offsetHeight 就是它
     最终的高度（含文字），比按图片比例估算准，能消掉 2~5px 的缝隙误差。
     量完摆、摆完再量一遍，位置把图片尺寸顶变过一次的话就再收敛一轮（最多 3 轮），
     否则会残留一处几十上百像素的缝。 */
  let pending = 0;
  const measure = () => kids.map((card) => {
    const own = card.offsetHeight || 0;
    const img = card.querySelector("img, video");
    /* 占位条/骨架这类没有图也不是卡片的节点，高度 0，别让它占掉一整列 */
    if (own <= 8 && !img) return 0;
    if (own > 8) {
      card.__sgH = own;
      return own;
    }
    /* 已隐藏（display:none）的卡片 offsetHeight=0：图片尺寸已知时用比例重算，
       否则复用上次记录的卡片高度，保证瀑布流摆位不因虚拟化而乱。 */
    if (img && img.naturalWidth && img.naturalHeight) {
      const h = cardHeight(card, colW);
      if (h > 8) card.__sgH = h;
      return h;
    }
    if (card.__sgH > 8) return card.__sgH;
    const fallback = cardHeight(card, colW);
    if (fallback > 8) card.__sgH = fallback;
    return fallback;
  });
  let heights = measure();
  /* 列数变了才允许重排列归属；否则每张卡固定待在自己那列 */
  if (el.__sgCols !== cols) {
    el.__sgCols = cols;
    for (const card of kids) card.__sgLane = undefined;
    el.__sgSig = "";
  }
  const sig = `${cols}|${kids.length}|${heights.map((h) => Math.round(h)).join(",")}`;
  if (el.__sgSig === sig) return; // 高度和数量都没变，位置已经是最终的，不必再摆
  el.__sgSig = sig;
  /* 列归属一旦定下来就不再改：新卡补进当前最短的列，老卡永远待在自己那列。
     否则每来一张新图，全部卡片都可能换列，看起来就是"整片重排"。 */
  for (let pass = 0; pass < 3; pass++) {
    const colH = new Array(cols).fill(0);
    for (let i = 0; i < kids.length; i++) {
      const card = kids[i];
      const img = card.querySelector("img, video");
      let lane = card.__sgLane;
      if (lane === undefined || lane >= cols) {
        lane = 0;
        for (let j = 1; j < cols; j++) if (colH[j] < colH[lane] - 0.5) lane = j;
        card.__sgLane = lane;
      }
      const x = lane * (colW + gap);
      const y = colH[lane];
      /* 位置没变就不要写，减少无谓的样式失效与回流 */
      if (Math.abs((card.__sgX ?? -1) - x) > 0.5) {
        card.style.setProperty("left", `${x.toFixed(2)}px`, "important");
        card.__sgX = x;
      }
      if (Math.abs((card.__sgY ?? -1) - y) > 0.5) {
        card.style.setProperty("top", `${y.toFixed(2)}px`, "important");
        card.__sgY = y;
      }
      if (img && !img.__sgRadius) {
        img.__sgRadius = 1;
        img.style.setProperty("border-radius", "10px", "important");
      }
      if (!card.__sgLocked) {
        card.__sgLocked = 1;
        /* 上游会周期性往卡片上写 left/top（它自己的瀑布流摆位）。用普通赋值写
           会把我们带 !important 的值降级成普通级，随后被我们样式表里的 left:0
           顶掉 —— 表现就是全部卡片摞在第一列。这里直接把这几个属性的 setter
           变成空操作，位置只走我们自己的 setProperty。 */
        for (const prop of ["left", "top", "position"]) {
          const d = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, prop);
          if (!d || !d.set) continue;
          Object.defineProperty(card.style, prop, {
            configurable: true,
            get() { return d.get.call(this); },
            set() { /* 忽略上游写入 */ },
          });
        }
      }
      colH[lane] = y + heights[i] + gap;
      if (!card.__sgLoadHooked) {
        card.__sgLoadHooked = true;
        if (img) {
          const relayout = () => scheduleAbs(el, scroller);
          img.addEventListener("load", relayout, { once: true });
          img.addEventListener("loadedmetadata", relayout, { once: true });
        }
      }
    }
    const fresh = measure();
    let drift = false;
    for (let i = 0; i < fresh.length; i++) if (Math.abs(fresh[i] - heights[i]) > 1) { drift = true; break; }
    el.__sgColH = colH;
    if (!drift) break;
    heights = fresh;
  }
  for (const card of kids) {
    const img = card.querySelector("img, video");
    if (img && !img.complete) pending++;
  }
  const colH = el.__sgColH || [0];
  const total = Math.max(0, Math.max(...colH) - gap);
  /* 两站都是滚动容器：可滚区域由绝对定位卡片自己撑出来，容器高度交给 CSS
     （D 站 height:0 + flex，C 站 height:100%），不再写死总高度 */
  el.__sgTotal = total;
  /* 更新滚动占位元素高度，然后按当前滚动位置做可见区裁剪 */
  let spacer = null;
  for (const k of el.children) {
    if (k.classList && k.classList.contains("sg-virtual-spacer")) { spacer = k; break; }
  }
  if (!spacer) {
    spacer = document.createElement("div");
    spacer.className = "sg-virtual-spacer";
    el.appendChild(spacer);
  }
  spacer.style.setProperty("height", `${Math.max(total, 1)}px`, "important");
  sgApplyVirtualCulling(el, scroller);
  /* 图片还在路上就再补算一次，但最多补 3 轮，别变成无限重排 */
  if (pending > 0) {
    el.__sgPendTries = (el.__sgPendTries || 0) + 1;
    if (el.__sgPendTries <= 3) {
      clearTimeout(el.__sgGridPend);
      el.__sgGridPend = setTimeout(() => layoutAbs(el, scroller), 350);
    }
  } else if (el.__sgWasPending) {
    /* 上一轮还有图没到，这一轮全齐了 → 再精确对一次就收工 */
    el.__sgWasPending = 0;
    clearTimeout(el.__sgGridPend);
    el.__sgGridPend = setTimeout(() => layoutAbs(el, scroller), 80);
    return;
  }
  if (pending > 0) el.__sgWasPending = 1;
  /* 收尾再对一次：图片陆续到位后高度会变，最后统一校正一遍就彻底稳定 */
  if (!el.__sgSettle) {
    el.__sgSettle = 1;
    [900, 2200].forEach((t) => setTimeout(() => layoutAbs(el, scroller), t));
  }
}

export function bindGrid(el, extraClass = "", opts = {}) {
  if (!el) return false;
  ensureGridStyles();
  const mode = opts.mode || "masonry";
  el.classList.add("sg-gallery-grid");
  if (extraClass) el.classList.add(extraClass);
  el.classList.add(mode === "flex" ? "sg-flex-grid" : mode === "abs" ? "sg-abs-grid" : "sg-masonry");

  /* D 站（masonry）与 C 站（abs）用同一套绝对定位摆位，区别只在谁是滚动容器 */
  if (mode === "masonry" || mode === "abs") {
    const scroller = mode === "masonry";
    // 暴露一个统一重排入口，供历史浮层等动态填充卡片的场景在 render 后主动调用
    el.__sgRelayout = () => layoutAbs(el, scroller);
    /* 已经绑过同一种模式就直接放行，别每次面板刷新都全量重排一遍 */
    if (el.__sgGridMode === mode && el.__sgGridObs) return true;
    el.__sgGridMode = mode;
    layoutAbs(el, scroller);
    bindVirtualScroll(el, scroller);
    if (!el.__sgGridObs) {
      const ro = new ResizeObserver(() => scheduleAbs(el, scroller));
      ro.observe(scroller ? el : (el.closest(".dom-widget") || el.parentElement || el));
      el.__sgGridRO = ro;
      const mo = new MutationObserver((recs) => {
        /* 新增卡片必须「这一帧（绘制前）」就摆位：卡片 CSS 是
           position:absolute;left:0;top:0，在 layoutAbs 跑之前所有新卡都叠在
           左上角 (0,0)，DOM 靠后的盖住第一张卡——预加载/翻页加卡时就会看到
           「第一张位置闪一下别的图」。之前走 scheduleAbs 有 60ms 防抖，这段
           窗口足以被看到。删除/其它变更仍走 60ms 防抖（图片加载重排保持合并）。 */
        let hasAdded = false;
        for (const r of recs) {
          if (r.addedNodes && r.addedNodes.length) { hasAdded = true; break; }
        }
        if (hasAdded) layoutAbs(el, scroller);
        else scheduleAbs(el, scroller);
      });
      mo.observe(el, { childList: true });
      el.__sgGridObs = mo;
      /* 上游偶尔会整段重写卡片的 style 属性（cssText / setAttribute），把我们带
         !important 的 left/top 一起抹掉，结果全摞到第一列。这里盯住 style 变化，
         发现被抹掉就立刻（同一帧内、绘制之前）写回去。 */
      const so = new MutationObserver((recs) => {
        for (const r of recs) {
          const c = r.target;
          if (!c || c.__sgX == null) continue;
          if (c.style.getPropertyValue("left") !== `${c.__sgX}px` || c.style.getPropertyPriority("left") !== "important") {
            c.style.setProperty("left", `${c.__sgX}px`, "important");
          }
          if (c.style.getPropertyValue("top") !== `${c.__sgY}px` || c.style.getPropertyPriority("top") !== "important") {
            c.style.setProperty("top", `${c.__sgY}px`, "important");
          }
        }
      });
      so.observe(el, { attributes: true, subtree: true, attributeFilter: ["style"] });
      el.__sgStyleObs = so;
      [0, 60, 200, 600, 1500].forEach((t) => setTimeout(() => scheduleAbs(el, scroller), t));
    }
    return true;
  }

  if (mode === "flex") {
    openAncestors(el);
    layoutGrid(el);
    if (!el.__sgGridRO) {
      const ro = new ResizeObserver(() => layoutGrid(el));
      /* 我们用 px 钉死了容器宽，盯自己就收不到"父级变宽"的通知 —— 必须盯父级 */
      ro.observe(el.parentElement || el);
      el.__sgGridRO = ro;
      [0, 60, 200, 600, 1500].forEach((t) => setTimeout(() => layoutGrid(el), t));
    }
    return true;
  }

  layoutGrid(el);
  if (!el.__sgGridRO) {
    const ro = new ResizeObserver(() => layoutGrid(el));
    ro.observe(el.parentElement || el);
    el.__sgGridRO = ro;
    [0, 60, 200, 600, 1500].forEach((t) => setTimeout(() => layoutGrid(el), t));
  }
  return true;
}

export function unbindGrid(el) {
  if (!el) return;
  virtualGrids.delete(el);
  el.__sgGridRO?.disconnect();
  el.__sgGridRO = null;
}

export default { ensureGridStyles, layoutGrid, bindGrid, unbindGrid };
