import { maSpace } from "../theme/sg_state.js";
/* ============================================================================
 * 画布低缩放时不再渲染画廊的 DOM 面板（C 站 / D 站共用）
 *
 * 画布缩到很小（默认严格小于 22%）时，画廊面板本来只剩"缩到看不清的卡片墙"，
 * 却照样要排版、绘制、命中测试：几百张卡片、缩略图、渐变阴影一样不少。
 * ComfyUI 原生节点在这个缩放级别干脆不画细节（只剩色块），DOM 面板要等价，
 * 就得让它真的不参与渲染 —— display:none 之后不布局、不绘制、不吃事件，
 * 浏览器连几何都不用算，是真正的零成本，而不是"换一种方式画"。
 * （别用 filter: blur() 代替：它只是把同一块内容按原尺寸再画一遍 + 模糊，更贵。）
 *
 * 用法：面板根节点加 sg-dom-panel 类，然后在入口处调一次 installZoomHide()。
 * 缩放只在 250ms 的轮询里看一眼，跨阈值时才 toggle 一次 class，不参与每帧逻辑。
 *
 * 开关（浏览器控制台，刷新生效）：
 *   maSpace.__LYW_SG_ZOOM_HIDE = false        关闭本功能
 *   maSpace.__LYW_SG_ZOOM_HIDE_LIMIT = 0.22   阈值（严格小于才收起面板）
 * ========================================================================== */
"use strict";

const FLAG = "__LYW_SG_ZOOM_HIDE__";
const HTML_CLASS = "sg-zoom-hidden";
const PANEL_CLASS = "sg-dom-panel";
const STYLE_ID = "sg-zoom-hide-styles";
const DEFAULT_LIMIT = 0.22;

/* 面板本体隐藏之外，还要把前端给 DOM widget 套的那层空壳一起隐藏：
   只 display:none 内层面板的话，外壳 .dom-widget 仍留在画布上，
   是一块透明的、会吃掉拖拽事件的方块。 */
const CSS =
    "html." + HTML_CLASS + " ." + PANEL_CLASS + " { display: none !important; }\n" +
    "html." + HTML_CLASS + " .dom-widget:has(> ." + PANEL_CLASS + ") { display: none !important; pointer-events: none !important; }\n";

function limit() {
    const v = Number(maSpace.__LYW_SG_ZOOM_HIDE_LIMIT);
    return Number.isFinite(v) && v > 0 && v < 1 ? v : DEFAULT_LIMIT;
}

function currentScale() {
    try {
        const s = window.app?.canvas?.ds?.scale;
        return typeof s === "number" && Number.isFinite(s) ? s : 1;
    } catch (e) {
        return 1;
    }
}

function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement("style");
    s.id = STYLE_ID;
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
}

let state = null;

function apply() {
    const want = maSpace.__LYW_SG_ZOOM_HIDE !== false && currentScale() < limit();
    if (want === state) return; // 只在跨阈值时动一次 DOM
    /* 用户正在面板里输入（搜索框）时别把面板抽走，否则直接失焦。
       保持原状态，等失焦后的下一次轮询再收。 */
    if (want) {
        const a = document.activeElement;
        if (a && a.closest && a.closest("." + PANEL_CLASS)) return;
    }
    state = want;
    try {
        document.documentElement.classList.toggle(HTML_CLASS, want);
    } catch (e) {
        /* 忽略 */
    }
}

function boot() {
    ensureStyle();
    apply();
    // 缩放会从滚轮、工具栏按钮、适应窗口等多条路径改，250ms 看一眼最省也最稳
    setInterval(apply, 250);
}

export function installZoomHide() {
    if (typeof document === "undefined" || maSpace[FLAG]) return;
    maSpace[FLAG] = true;
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", boot, { once: true });
    } else {
        boot();
    }
}

export default installZoomHide;
