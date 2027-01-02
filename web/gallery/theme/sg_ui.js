import { maSpace } from "./sg_state.js";
/**
 * lyw Super Gallery — 面板组件层（SG_UI）
 *
 * 定位：两个画廊的「面板」都由这里真实构建，不再是给旧面板套一层皮肤。
 *   - 视觉：唯一的 token 来源 + 组件类（.sg-panel / .sg-row / .sg-field / .sg-btn ...）
 *   - 结构：builder 生成真正的 DOM（label 与控件成对、开关就是带 checkbox 的胶囊）
 *   - 行为：只负责建 DOM 与显隐，不碰请求、缓存、筛选逻辑
 *
 * 对上游（C 站混淆主体）的控件采用「搬进来」策略：把原生 select/input/button
 * 交给 addField()/adopt()，只加类、换位置，元素本身不重建，所以上游挂在它们
 * 身上的事件、value、disabled 全部原样保留。
 *
 * 一个例外必须写 !important：C 站把样式写在 #随机ID 作用域里（
 * `#id .lywma-civitai-gallery-controls select{...}`，特异性 1-1-1），任何类选择器都
 * 压不过它。只对这批「借来的控件」用 !important，其余全部普通级联。
 */

export const SG = {
  /* 设计 token（深灰底 + 浅灰实心胶囊 + 蓝开启态） */
  tokens: {
    bg: '#2e2e2f',
    ctl: '#4c4c4c',
    ctlHover: '#585858',
    ctlPress: '#636363',
    on: '#2e6fe6',
    onHover: '#2b64cf',
    ink: '#ffffff',
    dim: 'rgba(255,255,255,.55)',
    field: 'rgba(255,255,255,.07)',
    fieldLine: 'rgba(255,255,255,.06)',
  },
};

const CHEVRON =
  "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8' viewBox='0 0 10 10' fill='none'><path d='M2 3.8L5 6.8L8 3.8' stroke='white' stroke-opacity='.55' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/></svg>\")";

/* ===== 图标 ===== */
export const ICONS = {
  refresh: '<svg viewBox="0 0 16 16" fill="none"><path d="M13 8a5 5 0 1 1-1.7-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M13 2.4v3.1h-3.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  search: '<svg viewBox="0 0 16 16" fill="none"><circle cx="7" cy="7" r="4.2" stroke="currentColor" stroke-width="1.5"/><path d="M10.4 10.4L13.5 13.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  close: '<svg viewBox="0 0 16 16" fill="none"><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  chevron: '<svg viewBox="0 0 16 16" fill="none"><path d="M4 6.5l4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  filter: '<svg viewBox="0 0 16 16" fill="none"><path d="M2.5 4h11M4.5 8h7M6.5 12h3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  settings: '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="2.2" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.8v1.6M8 12.6v1.6M2.2 8h1.6M12.2 8h1.6M4.1 4.1l1.1 1.1M10.8 10.8l1.1 1.1M11.9 4.1l-1.1 1.1M5.2 10.8l-1.1 1.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  star: '<svg viewBox="0 0 16 16" fill="none"><path d="M8 1.9l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.7l-3.8 2 .7-4.3-3.1-3 4.3-.6L8 1.9z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>',
  eye: '<svg viewBox="0 0 16 16" fill="none"><path d="M1.6 8S4 3.8 8 3.8 14.4 8 14.4 8 12 12.2 8 12.2 1.6 8 1.6 8z" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="1.9" stroke="currentColor" stroke-width="1.4"/></svg>',
  image: '<svg viewBox="0 0 16 16" fill="none"><rect x="2.2" y="3" width="11.6" height="10" rx="1.6" stroke="currentColor" stroke-width="1.4"/><path d="M2.6 11l3-3 2.4 2.4 2-1.8 3.4 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  user: '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="5.6" r="2.6" stroke="currentColor" stroke-width="1.4"/><path d="M2.8 13.6c0-2.6 2.3-4.2 5.2-4.2s5.2 1.6 5.2 4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  external: '<svg viewBox="0 0 16 16" fill="none"><path d="M6.4 3.4H3.2v9.4h9.4V9.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M8.8 3.2h4v4M12.8 3.2L8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

/* ===== DOM 小工具 ===== */
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  const { className, text, html, dataset, style, textContent, ...rest } = props || {};
  if (className) node.className = className;
  if (textContent != null) node.textContent = textContent;
  if (text != null) node.textContent = text;
  if (html != null) node.innerHTML = html;
  if (dataset) Object.assign(node.dataset, dataset);
  if (style) Object.assign(node.style, style);
  for (const [k, v] of Object.entries(rest)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'for') node.htmlFor = v;
    else node.setAttribute(k, v === true ? '1' : String(v));
  }
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}
const $ = (sel, root = document) => root.querySelector(sel);

/* ===== 样式（唯一来源） ===== */
const CSS = `
.sg-panel{
  --sg-bg:#2e2e2f; --sg-ctl:#4c4c4c; --sg-ctl-hover:#585858; --sg-ctl-press:#636363;
  --sg-on:#2e6fe6; --sg-on-hover:#2b64cf;
  --sg-ink:#fff; --sg-dim:rgba(255,255,255,.55);
  --sg-field:rgba(255,255,255,.07); --sg-field-line:rgba(255,255,255,.06);
  display:flex; flex-direction:column; gap:8px !important; flex-wrap:nowrap !important;
  box-sizing:border-box;
  width:100%; color:var(--sg-ink);
  /* 卡片区是独立滚动层，会从下面滚过工具条，所以必须有不透明底色兜住 */
  background:var(--sg-bg) !important;
  /* 面板是定位元素，本身会形成层叠上下文：这里必须比卡片高
     （卡片 hover/选中最高到 z-index 11），否则面板里的下拉浮层
     即使写了 z-index:1001 也只在这个上下文内生效，会被卡片盖住。 */
  position:relative; z-index:30;
  font-family:"SF Pro Text","Segoe UI Variable Text","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;
  font-size:11.5px; line-height:1;
}
.sg-panel *{ box-sizing:border-box; }
/* 上游会给 <label> 加 margin/字号，开关胶囊自己带，别叠 */
.sg-panel .sg-check{ margin:0 !important; }

/* 一行 = 一个逻辑区；不换行，靠 .sg-spacer 把右侧动作推到行尾 */
.sg-row{ display:flex; align-items:center; gap:8px; width:100%; min-width:0; flex-wrap:nowrap; }
.sg-row--wrap{ flex-wrap:wrap; }
.sg-spacer{ flex:1 1 auto; min-width:8px; }
.sg-vline{ width:1px; height:16px; background:rgba(255,255,255,.1); flex:0 0 auto; }

/* 字段 = 标签 + 控件；窄节点时整体允许收缩，不许把行撑破 */
.sg-field{ display:inline-flex; align-items:center; gap:6px; min-width:0; flex:0 1 auto; }
.sg-field--grow{ flex:1 1 auto; min-width:110px; }
.sg-field > select, .sg-field > input{ min-width:0; }
.sg-field > .sg-label{ font-size:11px; color:var(--sg-dim); white-space:nowrap; user-select:none; }
/* 组件级显隐：组件规则普遍带 !important（压上游 ID 选择器），[hidden] 必须同权重 */
.sg-field[hidden], .sg-btn[hidden], .sg-input[hidden], .sg-select[hidden], .sg-check[hidden]{ display:none !important; }

/* 按钮：实心浅灰胶囊 */
.sg-btn{
  height:28px !important; min-height:28px !important; padding:0 12px !important;
  display:inline-flex !important; align-items:center !important; justify-content:center !important;
  gap:6px !important; flex:0 0 auto !important; width:auto !important; min-width:0 !important;
  border:0 !important; border-radius:14px !important; background:var(--sg-ctl) !important;
  color:var(--sg-ink) !important; font-size:11.5px !important; font-weight:500 !important;
  line-height:1 !important; white-space:nowrap !important; cursor:pointer !important;
  box-shadow:none !important; transition:background .12s ease, color .12s ease !important;
  user-select:none;
}
.sg-btn:hover{ background:var(--sg-ctl-hover) !important; }
.sg-btn:active{ background:var(--sg-ctl-press) !important; }
.sg-btn.is-active, .sg-btn.active{ background:var(--sg-on) !important; color:#fff !important; font-weight:600 !important; }
.sg-btn.is-active:hover, .sg-btn.active:hover{ background:var(--sg-on-hover) !important; }
.sg-btn:disabled{ opacity:.42 !important; cursor:not-allowed !important; }
.sg-btn svg{ width:14px !important; height:14px !important; flex:none; margin:0 !important; }
.sg-btn .arrow-down{ transition:transform .2s ease; }
.sg-btn.open .arrow-down{ transform:rotate(180deg); }
.sg-btn .sg-btn__text{ display:inline-block; }

/* 图标按钮：28×28 方块 */
.sg-btn--icon{ width:28px !important; min-width:28px !important; padding:0 !important; border-radius:9px !important; }
.sg-btn--sm{ height:24px !important; min-height:24px !important; padding:0 9px !important; font-size:11px !important; border-radius:12px !important; }

/* 下拉：胶囊 + 只显示值 */
.sg-select{
  height:28px !important; min-height:28px !important;
  padding:0 26px 0 12px !important; margin:0 !important;
  border:0 !important; border-radius:14px !important;
  background-color:var(--sg-ctl) !important;
  background-image:${CHEVRON} !important;
  background-repeat:no-repeat !important; background-position:right 9px center !important;
  color:var(--sg-ink) !important; font-size:11.5px !important; font-weight:500 !important;
  -webkit-appearance:none !important; appearance:none !important;
  box-shadow:none !important; outline:none !important; cursor:pointer !important;
  flex:0 1 auto !important; width:auto !important; min-width:56px !important; max-width:168px !important;
  text-overflow:ellipsis !important;
}
.sg-select:hover{ background-color:var(--sg-ctl-hover) !important; }
.sg-select:disabled{ opacity:.42 !important; cursor:not-allowed !important; }
.sg-select option{ background:#3a3a3b; color:#fff; }
/* 自绘下拉菜单：文字左内边距与按钮完全相同，避免系统原生弹层在不同文字长度下对齐不一致 */
.sg-custom-select-menu{
  position:fixed; box-sizing:border-box; padding:0; margin:0;
  background:#3a3a3b; border:1px solid #77777a; border-radius:0;
  box-shadow:0 8px 22px rgba(0,0,0,.5);
  overflow-y:auto; overflow-x:hidden; z-index:1000000;
  font-family:"SF Pro Text","Segoe UI Variable Text","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;
  user-select:none;
}
.sg-custom-select-option{
  height:24px; line-height:24px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
  cursor:pointer; color:#fff; background:transparent; box-sizing:border-box;
}
.sg-custom-select-option:hover, .sg-custom-select-option.is-active{ background:#4c4c4c; }
.sg-custom-select-option.is-selected{ background:#6ba8e8; color:#111; }
.sg-custom-select-option.is-disabled{ opacity:.45; cursor:not-allowed; }

/* 文本输入：深一档的凹槽 */
.sg-input{
  height:28px !important; min-height:28px !important; padding:0 11px !important; margin:0 !important;
  border:0 !important; border-radius:9px !important;
  background:var(--sg-field) !important; color:#fff !important;
  font-size:12px !important; outline:none !important;
  box-shadow:inset 0 0 0 1px var(--sg-field-line) !important;
  flex:0 0 auto !important; width:auto !important; min-width:0 !important;
}
.sg-input::placeholder{ color:rgba(255,255,255,.38) !important; }
.sg-input:focus{ box-shadow:inset 0 0 0 1px rgba(255,255,255,.34),0 0 0 3px rgba(255,255,255,.05) !important; }
.sg-input--grow{ flex:1 1 auto !important; width:100% !important; }
/* 生长字段里的输入框要真的铺满（默认 .sg-input 是定宽不伸） */
.sg-field--grow .sg-input{ flex:1 1 auto !important; width:100% !important; }
/* 行里已经有生长字段时，剩下的空白全给字段，不再和 spacer 平分 */
.sg-row:has(> .sg-field--grow) > .sg-spacer{ flex:0 0 auto !important; min-width:8px !important; }
/* 页码这类定宽输入 */
.sg-input--page{ width:58px !important; flex:0 0 auto !important; text-align:center; padding:0 6px !important; }

/* 开关胶囊：整颗可点，checkbox 本体隐形 */
.sg-check{
  position:relative; display:inline-flex !important; align-items:center; gap:6px;
  height:28px !important; padding:0 12px !important; border-radius:14px !important;
  background:var(--sg-ctl) !important; color:var(--sg-ink) !important;
  font-size:11.5px !important; line-height:1 !important; white-space:nowrap !important;
  cursor:pointer !important; user-select:none; flex:0 0 auto !important;
  box-shadow:none !important; transition:background .12s ease !important;
}
.sg-check:hover{ background:var(--sg-ctl-hover) !important; }
.sg-check > input[type="checkbox"]{
  position:absolute !important; inset:0 !important; width:100% !important; height:100% !important;
  margin:0 !important; opacity:0 !important; cursor:pointer !important; z-index:2;
  -webkit-appearance:none !important; appearance:none !important;
}
.sg-check.is-on, .sg-check:has(> input[type="checkbox"]:checked){
  background:var(--sg-on) !important; font-weight:600 !important;
}
.sg-check.is-on:hover, .sg-check:has(> input[type="checkbox"]:checked):hover{ background:var(--sg-on-hover) !important; }
.sg-check svg{ width:14px; height:14px; flex:none; }

/* 自定义下拉（多选菜单）：按钮 + 浮层 */
.sg-dropdown{ position:relative; display:inline-flex; flex:0 0 auto; }
.sg-menu{
  position:absolute; top:calc(100% + 6px); left:0; z-index:1001;
  min-width:160px; max-width:260px; max-height:280px; overflow-y:auto;
  padding:6px; border-radius:10px;
  background:#3a3a3b; box-shadow:0 10px 26px rgba(0,0,0,.5);
  color:#fff; font-size:12px;
  visibility:hidden; opacity:0; transform:translateY(-6px);
  transition:visibility .16s, opacity .16s, transform .16s ease-out;
}
.sg-menu.show, .sg-menu.is-open{ visibility:visible; opacity:1; transform:translateY(0); }
.sg-menu__item{
  display:flex; align-items:center; gap:8px; padding:6px 8px; border-radius:7px;
  cursor:pointer; white-space:nowrap;
}
.sg-menu__item:hover{ background:rgba(255,255,255,.09); }
.sg-menu__item label{ margin:0; cursor:pointer; user-select:none; font-size:12px; color:#fff; }
.sg-checkbox{
  -webkit-appearance:none; appearance:none; width:15px; height:15px; margin:0; flex:none;
  border-radius:5px; border:0; background:rgba(255,255,255,.14); cursor:pointer; position:relative;
}
.sg-checkbox:checked{ background:var(--sg-on); }
.sg-checkbox:checked::after{
  content:''; position:absolute; left:4.6px; top:1.6px; width:4px; height:8px;
  border:solid #fff; border-width:0 1.8px 1.8px 0; transform:rotate(42deg);
}
.sg-checkbox:focus-visible{ outline:2px solid rgba(255,255,255,.5); outline-offset:1px; }

/* 底部状态条 */
.sg-status{
  display:flex; align-items:center; gap:4px; padding:3px 4px;
  border-radius:12px; background:rgba(18,18,18,.84);
  box-shadow:0 4px 14px rgba(0,0,0,.35);
  color:#fff;
}
.sg-status .sg-btn{ background:transparent !important; }
.sg-status .sg-btn:hover{ background:rgba(255,255,255,.12) !important; }
.sg-badge{ font-size:11px; color:var(--sg-dim); padding:0 6px; white-space:nowrap; }
.sg-badge--strong{ color:#fff; font-weight:600; }

/* 节点/容器：透明露出画布本色 */
.sg-scope{ background:transparent !important; background-image:none !important; }
.sg-scope ::-webkit-scrollbar{ width:8px; height:8px; }
.sg-scope ::-webkit-scrollbar-thumb{ background:rgba(255,255,255,.18); border-radius:8px; }
.sg-scope ::-webkit-scrollbar-track{ background:transparent; }

/* 只读提示条（上游插入的 "Displaying the model …"） */
.sg-panel > .sg-notice{
  width:100%; padding:0 12px; height:28px; display:flex; align-items:center; gap:8px;
  border-radius:9px; background:rgba(46,111,230,.16);
  color:#cfe0ff; font-size:11.5px;
}
`;

/* ===== 统一自绘 select 下拉（原生弹层无法稳定控制左内边距） ===== */
let sgSelectMenuState = null;

function closeSgSelectMenu() {
  const st = sgSelectMenuState;
  if (!st) return;
  sgSelectMenuState = null;
  try { st.menu.remove(); } catch (e) { /* 忽略 */ }
  try { st.select.classList.remove('sg-select-open'); } catch (e) { /* 忽略 */ }
  document.removeEventListener('pointerdown', st.onDocDown, true);
  document.removeEventListener('keydown', st.onKey, true);
  window.removeEventListener('resize', st.onClose, true);
  window.removeEventListener('scroll', st.onScroll, true);
}

function openSgSelectMenu(select) {
  if (!select || select.disabled) return;
  if (sgSelectMenuState && sgSelectMenuState.select === select) {
    closeSgSelectMenu();
    return;
  }
  closeSgSelectMenu();
  const rect = select.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const cs = getComputedStyle(select);
  const scale = select.offsetHeight > 0 ? rect.height / select.offsetHeight : 1;
  const safeScale = scale > 0.1 ? scale : 1;
  const menu = document.createElement('div');
  menu.className = 'sg-custom-select-menu';
  menu.setAttribute('role', 'listbox');
  menu.style.left = `${rect.left}px`;
  menu.style.top = `${rect.bottom + 2}px`;
  menu.style.minWidth = `${rect.width / safeScale}px`;
  menu.style.maxWidth = `${Math.max(120, ((window.innerWidth || 1280) - rect.left - 8) / safeScale)}px`;
  menu.style.maxHeight = `${Math.max(80, ((window.innerHeight || 900) - rect.bottom - 12) / safeScale)}px`;
  menu.style.transformOrigin = 'top left';
  if (Math.abs(safeScale - 1) > 0.001) menu.style.transform = `scale(${safeScale})`;
  menu.style.fontSize = cs.fontSize || '11.5px';
  menu.style.fontFamily = cs.fontFamily || '';
  menu.style.fontWeight = cs.fontWeight || '500';
  const padLeft = parseFloat(cs.paddingLeft) || 12;
  const padRight = parseFloat(cs.paddingRight) || 12;

  const items = [];
  Array.from(select.options || []).forEach((opt) => {
    const item = document.createElement('div');
    item.className = 'sg-custom-select-option';
    item.setAttribute('role', 'option');
    item.textContent = opt.textContent;
    item.style.padding = `0 ${padRight}px 0 ${padLeft}px`;
    if (opt.value === select.value) {
      item.classList.add('is-selected');
      item.setAttribute('aria-selected', 'true');
    }
    if (opt.disabled) item.classList.add('is-disabled');
    item.addEventListener('pointerdown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
    item.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (opt.disabled) return;
      const changed = select.value !== opt.value;
      select.value = opt.value;
      closeSgSelectMenu();
      try { select.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      if (changed) {
        try { select.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { /* 忽略 */ }
      }
    });
    items.push(item);
    menu.appendChild(item);
  });

  (document.body || document.documentElement).appendChild(menu);
  select.classList.add('sg-select-open');
  const st = {
    select, menu, items,
    onClose: () => closeSgSelectMenu(),
    onScroll: (ev) => { if (!menu.contains(ev.target)) closeSgSelectMenu(); },
    onDocDown: (ev) => {
      if (menu.contains(ev.target) || ev.target === select) return;
      closeSgSelectMenu();
    },
    onKey: (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault(); ev.stopPropagation(); closeSgSelectMenu();
        try { select.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(ev.key)) return;
      ev.preventDefault(); ev.stopPropagation();
      if (st.activeIndex < 0) st.activeIndex = items.findIndex((it) => it.classList.contains('is-selected'));
      if (ev.key === 'ArrowDown') st.activeIndex = Math.min(items.length - 1, st.activeIndex < 0 ? 0 : st.activeIndex + 1);
      else if (ev.key === 'ArrowUp') st.activeIndex = Math.max(0, st.activeIndex < 0 ? 0 : st.activeIndex - 1);
      if (ev.key === 'Enter' || ev.key === ' ') {
        if (st.activeIndex >= 0 && items[st.activeIndex]) items[st.activeIndex].click();
        else closeSgSelectMenu();
        return;
      }
      items.forEach((it, i) => it.classList.toggle('is-active', i === st.activeIndex));
      if (items[st.activeIndex]) {
        try { items[st.activeIndex].scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
      }
    },
  };
  st.activeIndex = items.findIndex((it) => it.classList.contains('is-selected'));
  sgSelectMenuState = st;
  document.addEventListener('pointerdown', st.onDocDown, true);
  document.addEventListener('keydown', st.onKey, true);
  window.addEventListener('resize', st.onClose, true);
  window.addEventListener('scroll', st.onScroll, true);
}

function installSgCustomSelect() {
  if (maSpace.__sgCustomSelectInstalled) return;
  maSpace.__sgCustomSelectInstalled = true;
  document.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    const target = ev.target;
    const select = target && target.closest ? target.closest('select.sg-select') : null;
    if (!select || select.disabled) return;
    ev.preventDefault();
    ev.stopPropagation();
    try { select.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    openSgSelectMenu(select);
  }, true);
  document.addEventListener('keydown', (ev) => {
    if (sgSelectMenuState) return;
    const target = ev.target;
    const select = target && target.closest ? target.closest('select.sg-select') : null;
    if (!select || select.disabled) return;
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(ev.key)) {
      ev.preventDefault();
      ev.stopPropagation();
      openSgSelectMenu(select);
    }
  }, true);
}

export function ensureStyles() {
  if (!document.getElementById('sg-ui-style')) {
    const style = el('style', { id: 'sg-ui-style', textContent: CSS });
    (document.head || document.body).appendChild(style);
  }
  installSgCustomSelect();
}

/* ===== builder ===== */
export function panel(children = [], { className = '', id = '' } = {}) {
  ensureStyles();
  return el('div', { className: `sg-panel ${className}`.trim(), id }, children);
}

export function row(children = [], { wrap = false, className = '' } = {}) {
  return el('div', { className: `sg-row${wrap ? ' sg-row--wrap' : ''} ${className}`.trim() }, children);
}

export function field(labelText, control, { grow = false, className = '', title = '', hidden = false } = {}) {
  const label = labelText ? el('span', { className: 'sg-label', text: labelText }) : null;
  // 用 div 而不是 label：字段里可能嵌着 checkbox / 下拉菜单，
  // 用 label 会把点击转发给第一个可标记控件，误触里面的选项。
  const box = el('div', { className: `sg-field${grow ? ' sg-field--grow' : ''} ${className}`.trim() }, [label, control]);
  if (title) box.title = title;
  if (hidden) box.hidden = true;
  return box;
}

export function spacer() {
  return el('span', { className: 'sg-spacer' });
}

export function input({ placeholder = '', value = '', title = '', grow = true, type = 'text', name = '', className = '' } = {}) {
  return el('input', {
    type,
    className: `sg-input${grow ? ' sg-input--grow' : ''} ${className}`.trim(),
    placeholder,
    value,
    title,
    name,
  });
}

export function select({ options = [], value = '', title = '', className = '', onChange = null } = {}) {
  const node = el('select', { className: `sg-select ${className}`.trim(), title });
  for (const opt of options) {
    const [val, text] = Array.isArray(opt) ? opt : [opt.value, opt.label];
    node.append(el('option', { value: val, text }));
  }
  if (value) node.value = value;
  if (onChange) node.addEventListener('change', onChange);
  return node;
}

export function btn({ text = '', icon = '', active = false, title = '', className = '', onClick = null, small = false } = {}) {
  const node = el('button', {
    type: 'button',
    className: `sg-btn${small ? ' sg-btn--sm' : ''}${active ? ' is-active' : ''} ${className}`.trim(),
    title: title || text,
    html: `${icon ? `<span class="sg-btn__icon">${icon}</span>` : ''}${text ? `<span class="sg-btn__text">${text}</span>` : ''}`,
  });
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

export function iconBtn(icon, title, onClick = null, { className = '', active = false } = {}) {
  const node = btn({ icon, title, className: `sg-btn--icon ${className}`.trim(), active });
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

/** 文字胶囊开关；传入已存在的 checkbox 时把它搬进来（监听、value 全部保留） */
export function check(text, { checked = false, title = '', onChange = null, input: existing = null } = {}) {
  const box = existing || el('input', { type: 'checkbox' });
  box.type = 'checkbox';
  if (existing == null) box.checked = !!checked;
  const wrap = el('label', { className: 'sg-check', title: title || text }, [box, el('span', { text })]);
  const sync = () => wrap.classList.toggle('is-on', box.checked);
  sync();
  box.addEventListener('change', sync);
  if (onChange) box.addEventListener('change', onChange);
  return wrap;
}

export function dropdown(button, menu, { className = '' } = {}) {
  const wrap = el('div', { className: `sg-dropdown ${className}`.trim() }, [button, menu]);
  return wrap;
}

export function menu(items = [], { className = '' } = {}) {
  return el('div', { className: `sg-menu ${className}`.trim(), role: 'listbox' }, items);
}

export function menuItem(labelNode, checkbox) {
  const box = checkbox || el('input', { type: 'checkbox', className: 'sg-checkbox' });
  if (!box.classList.contains('sg-checkbox')) box.classList.add('sg-checkbox');
  const text = typeof labelNode === 'string' ? el('label', { text: labelNode }) : labelNode;
  return el('div', { className: 'sg-menu__item' }, [box, text]);
}

/**
 * 把上游已有控件直接搬进本层：只加类、不改结构，事件与状态零丢失。
 */
export function adopt(node, className = 'sg-input') {
  if (!node) return node;
  for (const cls of String(className).split(/\s+/).filter(Boolean)) node.classList.add(cls);
  return node;
}

export function notice(text, cls = '') {
  return el('div', { className: `sg-notice ${cls}`.trim(), text });
}

/** 上游在容器里插入的英文提示条（带 Clear Filter 按钮）就地改成同款提示条 */
export function restyleNotice(node) {
  if (!node || node.dataset.sgNotice === '1') return;
  node.dataset.sgNotice = '1';
  node.classList.add('sg-notice');
  node.style.cssText = '';
  const clear = node.querySelector('button');
  if (clear) {
    clear.classList.add('sg-btn', 'sg-btn--sm');
    clear.style.marginLeft = 'auto';
  }
}

export const SG_UI = {
  ensureStyles, panel, row, field, spacer, input, select, btn, iconBtn,
  check, dropdown, menu, menuItem, adopt, notice, restyleNotice, el, ICONS, tokens: SG.tokens,
};

try { installSgCustomSelect(); } catch (e) { /* 忽略 */ }

export default SG_UI;
