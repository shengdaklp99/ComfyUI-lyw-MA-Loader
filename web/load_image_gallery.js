import { app } from "../../scripts/app.js";

function lgMarkNoTranslate(el) {
    try {
        if (el && el.nodeType === 1) {
            el.classList.add("tl-no-translate", "notranslate");
            el.setAttribute("translate", "no");
            el.setAttribute("data-magic-i18n", "manual");
        }
    } catch (e) { /* ignore */ }
    return el;
}

function lgLang() {
    try {
        const override = localStorage.getItem("MPL_LANG");
        if (override === "zh" || override === "en") return override;
    } catch (e) { /* ignore */ }
    try {
        let locale = "";
        const settings = app?.ui?.settings;
        if (settings && typeof settings.getSettingValue === "function") locale = settings.getSettingValue("Comfy.Locale") || "";
        if (!locale) locale = localStorage.getItem("Comfy.Locale") || "";
        if (String(locale).trim().toLowerCase().startsWith("zh")) return "zh";
    } catch (e) { /* ignore */ }
    return "en";
}

const LG_I18N_EN = {
    "筛选…": "Filter…",
    "按名称": "By name",
    "按修改时间": "By modified time",
    "↓ 倒序": "↓ Descending",
    "↑ 正序": "↑ Ascending",
    "视图：缩略图 / 图标 / 文本 · ": "View: Thumbnails / Icons / Text · ",
    "缩略图": "Thumbnails",
    "缩略图网格": "Thumbnail grid",
    "图标": "Icons",
    "单列列表，每行左侧常驻一张小缩略图": "Single-column list with a small thumbnail on the left of each row",
    "文本": "Text",
    "只显示名字，一张缩略图都不加载，速度最快": "Names only, no thumbnails loaded; fastest",
    "刷新": "Refresh",
    "重新扫描这个目录的模型（本地增删文件后点一下即可看到）": "Rescan models in this folder (click after adding/removing local files)",
    "无法刷新": "Cannot refresh",
    "刷新中…": "Refreshing…",
    "列表格式异常": "Invalid list format",
    "已是最新": "Up to date",
    "已刷新": "Refreshed",
    "刷新失败": "Refresh failed",
    "删除此图片": "Delete this image",
};

function lgT(text) {
    if (!text || lgLang() === "zh") return text;
    return LG_I18N_EN[text] || text;
}

const API = "/malora/image_gallery";
const THUMB_WIDTH = 200; // 与 image_gallery.py / nodes/ma_power_lora.py 保持一致，三处共用同一份 wst 文件
const STYLE_ID = "malora-lg-styles";
const MODEL_EXT_RE = /\.(safetensors|ckpt|pt|pth|bin|gguf|onnx|sft)$/i;
const enhanced = new WeakSet();

function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
.litecontextmenu.lyw-lg-gallery{
  display:flex!important;
  flex-direction:column!important;
  gap:0;
  max-width:880px;
  /* LiteGraph 会往内联 style 写一个偏小的 max-height（340px），必须 !important 才压得住，
     不然四行卡片区（366px）会被菜单裁掉一半 */
  max-height:min(84vh,820px)!important;
  overflow:hidden!important;
  overscroll-behavior:contain;
  padding:6px;
  box-sizing:border-box;
}
/* 头部固定、卡片区独立滚动：卡片滚多少都不会出现在选项卡下方。
   高度锁死四行（88×4 + 4 gap ×3 + 2 padding = 366），首屏只加载这四行的图 */
.litecontextmenu.lyw-lg-gallery .lyw-lg-body{
  flex:0 0 auto;
  height:366px;
  width:100%;
  box-sizing:border-box;
  min-height:0;
  display:grid;
  grid-template-columns:repeat(auto-fill,minmax(88px,1fr));
  grid-auto-rows:auto;
  gap:4px;
  align-content:start;
  overflow-y:auto;
  overflow-x:hidden;
  overscroll-behavior:contain;
  padding:2px 0 0;
  scroll-padding-top:4px;
  /* 滚动停在整行上，避免头部下面一直挂着半张卡片 */
  scroll-snap-type:y proximity;
}
.litecontextmenu.lyw-lg-gallery .lyw-lg-body > .litemenu-entry{scroll-snap-align:start;}
.litecontextmenu.lyw-lg-gallery .comfy-context-menu-filter,
.litecontextmenu.lyw-lg-gallery .litemenu-title{grid-column:1/-1;width:100%;}
/* 搜索框 + 目录栏合成一个固定头，卡片区在它下面单独滚动 */
.lyw-lg-head{
  flex:0 0 auto;
  position:static!important;
  z-index:auto;
  display:flex;
  flex-direction:column;
  gap:4px;
  padding:0 0 6px;
  background:#262a31;
}
.lyw-lg-head .comfy-context-menu-filter,
.lyw-lg-head .litemenu-title{
  grid-column:auto;
  width:100%;
  position:static!important;
}
.lyw-lg-head .comfy-context-menu-filter{
  flex:0 0 auto;
  height:auto;
  min-height:32px;
  margin:0;
  box-sizing:border-box;
}
/* 原生搜索框会被别的插件搬走、还可能自己按 textContent 过滤，直接隐藏掉 */
.lyw-lg-head .comfy-context-menu-filter{display:none!important;}
/* 第二个筛选框：JosiaNodes「下拉快速筛选」/ 官方原生框都会用 comfy-context-menu-filter
   这个类再插一个输入框（Josia 的还是 josia-menu-filter）。菜单里已经有我们自己的
   .lyw-lg-filter 了，其它筛选输入一律隐藏，避免并排出现两个「筛选…」 */
.litecontextmenu.lyw-lg-gallery input.comfy-context-menu-filter,
.litecontextmenu.lyw-lg-gallery input.josia-menu-filter{display:none!important;}
/* 筛选框 + 排序工具条挤在同一行：筛选自己占满剩余宽度，按钮贴在它右边 */
.lyw-lg-toprow{
  display:flex;
  align-items:center;
  gap:6px;
  width:100%;
  box-sizing:border-box;
}
/* 自己的筛选框：样式对齐原生，行为完全由本插件控制 */
.lyw-lg-head .lyw-lg-filter{
  flex:1 1 auto;
  width:auto!important;
  min-width:90px;
  box-sizing:border-box;
  height:26px;
  min-height:26px;
  margin:0;
  padding:0 8px;
  border:1px solid rgba(255,255,255,.22);
  border-radius:6px;
  background:#1b1f26;
  color:#e8ebf0;
  font:inherit;
  font-size:12px;
  outline:none;
}
.lyw-lg-head .lyw-lg-filter::placeholder{color:#7b8494;}
.lyw-lg-head .lyw-lg-filter:focus{border-color:#60a5fa;}
.lyw-lg-tabs{
  grid-column:auto;
  display:flex;
  flex-direction:column;
  gap:4px;
  padding:2px 0 7px;
  border-bottom:1px solid rgba(255,255,255,.14);
  position:static!important;
  background:transparent;
  box-shadow:none;
}
.lyw-lg-tab-row{
  display:flex;
  flex-wrap:wrap;
  gap:4px;
}
.lyw-lg-tab-row + .lyw-lg-tab-row{
  margin-left:2px;
  padding-left:8px;
  border-left:1px solid rgba(255,255,255,.16);
}
.lyw-lg-tab{
  padding:3px 9px;
  border:0;
  border-radius:5px;
  background:rgba(255,255,255,.08);
  color:#ddd;
  cursor:pointer;
  font:12px/1.4 system-ui,"Microsoft YaHei",sans-serif;
  text-transform:none!important;
}
/* 标签文字由伪元素渲染，DOM 里没有文本节点：
   目录名保持原样（flux 不会被别的插件改成 Flux），也给外部改写留不下口子 */
.lyw-lg-tab::after{
  content:attr(data-label);
  display:inline-block;
  text-transform:none!important;
  font:inherit;
}
.lyw-lg-tab:hover{background:rgba(255,255,255,.16);color:#fff;}
.lyw-lg-tab.is-active{background:#3b82f6;color:#fff;}
.litecontextmenu.lyw-lg-gallery{
  /* 滚动定位时把吸顶头的高度让出来，选中的卡片不会藏在目录栏下面 */
  scroll-padding-top:76px;
}
.litecontextmenu.lyw-lg-gallery .litemenu-entry.lyw-lg-entry{
  position:relative;
  width:auto!important;
  height:88px!important;
  min-height:0!important;
  padding:0!important;
  margin:0!important;
  overflow:hidden;
  border-radius:6px;
  background:#383e47;
  font-size:0!important;
  line-height:0!important;
  /* 一屏一百多张卡片，只渲染视野内的，省掉大量绘制时间 */
  content-visibility:auto;
  contain-intrinsic-size:auto 88px;
}
.litecontextmenu.lyw-lg-gallery .litemenu-entry.lyw-lg-entry:hover{
  outline:1px solid rgba(96,165,250,.8);
}
.lyw-lg-thumb{
  display:block;
  width:100%;
  height:100%;
  object-fit:cover;
  pointer-events:none;
  opacity:0;
}
/* 图解码完成才显示：中间不给"先空白再出图"的那一帧，卡片不会闪
   也不要淡入过渡 —— 一百多张同时渐变，看着就是整片闪一下 */
.lyw-lg-thumb.is-ready{opacity:1;}
/* 卡片先占位、但整张隐形：等封面 onload/解码好，卡片和图同一帧出现。
   不给转圈、不给淡入 —— 一百多张一起渐变就是整片闪一下。 */
/* pending 只让「等封面 decode 再露面」的缩略图/图标模式隐身。
   文本模式走同一套加载机制（也挂图、也预解码），但文字必须立刻可见，
   所以它不参与 pending 隐身 —— 这是文本模式不会「黑底很久」的关键。 */
.litecontextmenu.lyw-lg-gallery:not([data-lyw-mode="text"]) .litemenu-entry.lyw-lg-entry[data-lyw-pending="1"]{
  visibility:hidden!important;
}
/* 注意：这里不要给 [data-lyw-warm="1"] 强制 opacity:1。
   图还没 decode 就显示，就是「一排深色底 → 图」的黑闪；统一等 is-ready。 */
.litecontextmenu.lyw-lg-gallery .litemenu-entry.lyw-lg-model-entry{
  display:flex!important;
  align-items:flex-end;
  font-size:10px!important;
  line-height:1.15!important;
  border-radius:8px!important;
  /* 不再靠父级 overflow 裁圆角：几十张卡片同时建裁剪层很贵，
     圆角交给缩略图和文字层各自处理 */
  overflow:visible;
}
.litecontextmenu.lyw-lg-gallery .lyw-lg-model-entry .lyw-lg-thumb{
  position:absolute;
  inset:0;
  z-index:0;
  border-radius:8px;
}
.lyw-lg-label{
  position:relative;
  z-index:3;
  width:100%;
  padding:3px 5px 4px;
  color:#fff;
  /* 70% 透明黑底：亮封面上名字也不再糊，比原来的上下渐变清楚 */
  background:rgba(0,0,0,.7);
  border-radius:0 0 8px 8px;
  font-size:10px;
  line-height:1.25;
  pointer-events:none;
  /* 固定三行高度 + 顶对齐：短名字从第一行开始排，整排卡片的上沿看起来才平整 */
  height:calc(3.75em + 7px);
  box-sizing:border-box;
  display:flex;
  align-items:flex-start;
  overflow:hidden;
  word-break:break-word;
}
/* 文字走伪元素渲染：DOM 里没有文本节点，其它插件给模型名插「📂 子目录」的
   改动就落不到卡片上，名字永远是干净的 lora 名 */
.lyw-lg-label::after{
  content:attr(data-text);
  display:-webkit-box;
  -webkit-box-orient:vertical;
  -webkit-line-clamp:3;
  overflow:hidden;
  text-overflow:ellipsis;
  width:100%;
  max-height:3.75em;
}
/* 选中态：缩略图卡片用亮绿 2px 边框。用 border 而不是 outline ——
   卡片是 overflow:hidden + 圆角，outline 会被圆角裁掉大半，border 属于元素自身、一定整条可见。
   普通下拉菜单（CLIP 的 device、采样器这类）完全不动，交给 ComfyUI 原生选中样式。 */
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="thumb"] .litemenu-entry.lyw-lg-selected{
  border:2px solid #33f0c8!important;
  box-sizing:border-box!important;
  border-radius:8px!important;
  outline:none!important;
  box-shadow:none!important;
  background:transparent!important;
  z-index:2;
}
/* 图标 / 文本模式：同样 2px，不把整行框死 */
.litecontextmenu.lyw-lg-gallery:not([data-lyw-mode="thumb"]) .litemenu-entry.lyw-lg-selected{
  border:2px solid #33f0c8!important;
  box-sizing:border-box!important;
  border-radius:6px!important;
  outline:none!important;
  box-shadow:none!important;
  background:transparent!important;
}
.litecontextmenu .litemenu-entry.lyw-lg-selected .lyw-lg-label{
  background:none!important;
  text-shadow:0 1px 3px rgba(0,0,0,.95);
}
/* 缩略图模式下选中项也保留 70% 黑底，否则亮封面上名字会看不清 */
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="thumb"] .litemenu-entry.lyw-lg-selected .lyw-lg-label{
  background:rgba(0,0,0,.7)!important;
  text-shadow:none;
}
.litecontextmenu.lyw-lg-gallery .litemenu-entry.lyw-lg-entry[data-lyw-noimg="1"]{
  background:#383e47;
}
/* 工具条：排序 / 倒序 / 缩略图·文本模式 */
.lyw-lg-tools{
  display:flex;
  align-items:center;
  gap:6px;
  padding:1px 0 0;
}
.lyw-lg-tools select,
.lyw-lg-tools button{
  height:26px;
  padding:0 6px;
  border:1px solid rgba(255,255,255,.16);
  border-radius:4px;
  background:#2b3038;
  color:#cbd5e1;
  font-size:11px;
  line-height:24px;
  cursor:pointer;
  white-space:nowrap;
}
.lyw-lg-tools select{max-width:104px;}
.lyw-lg-tools button:hover,
.lyw-lg-tools select:hover{background:#343b45;color:#fff;}
/* 视图选择：缩略图 / 图标 / 文本 三个独立按钮，当前模式高亮 */
.lyw-lg-modes{
  display:flex;
  align-items:center;
  gap:3px;
}
.lyw-lg-modes .lyw-lg-mode-btn{
  height:26px;
  padding:0 7px;
  border:1px solid rgba(255,255,255,.16);
  border-radius:4px;
  background:#2b3038;
  color:#cbd5e1;
  font-size:11px;
  line-height:24px;
  cursor:pointer;
  white-space:nowrap;
}
.lyw-lg-modes .lyw-lg-mode-btn:hover{background:#343b45;color:#fff;}
.lyw-lg-modes .lyw-lg-mode-btn.is-active{
  background:#3b4a68;
  border-color:rgba(108,140,255,.75);
  color:#fff;
  box-shadow:inset 0 0 0 1px rgba(108,140,255,.25);
}
/* 文本模式：只有名字，一张缩略图都不加载，速度最快 */
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="text"] .lyw-lg-body{
  /* 跟着菜单的剩余空间走，别自己定高：菜单本身有高度上限，撑出去的部分会被裁掉，
     滚动条也跟着看不见。flex:1 1 0 在固定高容器里就是「填满剩下的」。 */
  flex:1 1 0%;
  min-height:0;
  /* 跟缩略图四行一样高（366）：两种模式切换时菜单高度不会跳 */
  max-height:366px;
  height:auto;
  display:flex;
  flex-direction:column;
  gap:4px;
  padding:4px 0 6px;
  overflow-y:auto;
  scroll-snap-type:none;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="text"] .litemenu-entry.lyw-lg-entry{
  height:30px!important;
  min-height:30px!important;
  flex:0 0 auto;
  width:100%!important;
  border-radius:4px;
  background:#2b3038;
  display:flex;
  align-items:center;
  contain-intrinsic-size:auto 30px;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="text"] .litemenu-entry.lyw-lg-entry:hover{
  background:#37404b;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="text"] .lyw-lg-thumb{display:none!important;}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="text"] .lyw-lg-label{
  position:static;
  flex:1 1 auto;
  width:100%;
  box-sizing:border-box;
  padding:0 10px;
  background:none!important;
  font-size:12px!important;
  line-height:30px;
  max-height:30px;
  text-align:left;
  text-shadow:none;
  white-space:nowrap;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="text"] .lyw-lg-label::after{
  display:block;
  -webkit-line-clamp:1;
  max-height:30px;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  text-align:left;
}
/* 图标模式：单列列表，但每行最左边常驻一张小缩略图（对标文本模式的可读性 + 缩略图模式的辨识度） */
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="icon"] .lyw-lg-body{
  flex:1 1 0%;
  min-height:0;
  max-height:366px;
  height:auto;
  display:flex;
  flex-direction:column;
  gap:4px;
  padding:4px 0 6px;
  overflow-y:auto;
  scroll-snap-type:none;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="icon"] .litemenu-entry.lyw-lg-entry{
  height:40px!important;
  min-height:40px!important;
  flex:0 0 auto;
  width:100%!important;
  border-radius:5px;
  background:#2b3038;
  display:flex!important;
  align-items:center;
  gap:8px;
  padding:0 8px 0 4px!important;
  box-sizing:border-box;
  contain-intrinsic-size:auto 40px;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="icon"] .litemenu-entry.lyw-lg-entry:hover{
  background:#37404b;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="icon"] .lyw-lg-thumb{
  position:static!important;
  inset:auto!important;
  flex:0 0 32px;
  width:32px;
  height:32px;
  border-radius:4px;
  object-fit:cover;
  opacity:0;
}
/* 图标模式也等解码好再露，不做「空方块 → 图」 */
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="icon"] .lyw-lg-thumb.is-ready{opacity:1;}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="icon"] .lyw-lg-label{
  position:static;
  flex:1 1 auto;
  width:auto;
  min-width:0;
  height:auto;
  max-height:none;
  box-sizing:border-box;
  padding:0;
  background:none!important;
  border-radius:0;
  font-size:12px!important;
  line-height:1.3;
  text-align:left;
  text-shadow:none;
  display:block;
  overflow:hidden;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="icon"] .lyw-lg-label::after{
  display:-webkit-box;
  -webkit-box-orient:vertical;
  -webkit-line-clamp:2;
  max-height:2.6em;
  white-space:normal;
  overflow:hidden;
  text-overflow:ellipsis;
  text-align:left;
  width:100%;
}
/* 文本模式下鼠标悬停才看的缩略图浮层 */
.lyw-lg-peek{
  position:fixed;
  z-index:99999;
  width:132px;
  height:132px;
  border-radius:6px;
  background:#20242b center/cover no-repeat;
  border:1px solid rgba(255,255,255,.22);
  box-shadow:0 6px 22px rgba(0,0,0,.55);
  pointer-events:none;
}
.lyw-lg-del{
  position:absolute;
  z-index:2;
  top:3px;
  right:3px;
  width:18px;
  height:18px;
  padding:0;
  border:0;
  border-radius:50%;
  background:rgba(190,35,35,.88);
  color:#fff;
  cursor:pointer;
  display:flex;
  align-items:center;
  justify-content:center;
  font:13px/1 system-ui,sans-serif!important;
}
.lyw-lg-del:hover{background:#e33;}
.litecontextmenu.lyw-lg-gallery .litemenu-entry.lyw-lg-entry[data-lyw-show="0"]{
  display:none!important;
}
`;
    document.head.appendChild(style);
}

// 把鼠标位置换算成画布坐标，用于判断「点的是节点里的哪一行」
function canvasPointFromEvent(event) {
    if (!event) return null;
    if (typeof event.canvasX === "number" && typeof event.canvasY === "number") {
        return { x: event.canvasX, y: event.canvasY };
    }
    const canvas = app?.canvas || window.LGraphCanvas?.active_canvas;
    let clientX = event.clientX;
    let clientY = event.clientY;
    if (typeof clientX !== "number") clientX = event.x;
    if (typeof clientY !== "number") clientY = event.y;
    if (typeof clientX !== "number" || typeof clientY !== "number") return null;
    const rect = canvas?.canvas?.getBoundingClientRect?.();
    if (!rect) return null;
    const scale = canvas.ds?.scale || 1;
    const offset = canvas.ds?.offset || [0, 0];
    return {
        x: (clientX - rect.left) / scale - offset[0],
        y: (clientY - rect.top) / scale - offset[1],
    };
}

// 多 LoRA 节点（rgthree Power Lora Loader 等）里，点哪一行的齿轮/名字就改哪一行。
// widget 的 y 是节点内坐标，拿点击点反推最近的那一行即可。
function valueOfClickedRow(node, point) {
    if (!node || !Array.isArray(node.widgets) || !point) return null;
    if (typeof node.pos?.[1] !== "number") return null;
    const localY = point.y - node.pos[1];
    let best = null;
    let bestDist = Infinity;
    node.widgets.forEach((widget) => {
        const value = widget?.value;
        if (!value || typeof value !== "object" || typeof value.lora !== "string" || !value.lora) return;
        if (typeof widget.y !== "number") return;
        const center = widget.y + (widget.height || 20) / 2;
        const dist = Math.abs(center - localY);
        if (dist < bestDist) {
            bestDist = dist;
            best = value.lora;
        }
    });
    return bestDist <= 16 ? best : null;
}

function nodeFromEvent(event) {
    const canvas = app?.canvas || window.LGraphCanvas?.active_canvas;
    const graph = canvas?.graph;
    if (!event || !graph) return null;
    const at = (x, y) => graph.getNodeOnPos?.(x, y) || canvas.getNodeAtPos?.(x, y) || null;
    if (typeof event.canvasX === "number" && typeof event.canvasY === "number") {
        return at(event.canvasX, event.canvasY);
    }
    const point = canvasPointFromEvent(event);
    if (!point) return null;
    return at(point.x, point.y);
}

function currentComboContext(entries, values, nodeHint) {
    const canvas = app?.canvas || window.LGraphCanvas?.active_canvas;
    const candidates = [
        nodeHint,
        canvas?.current_node,
        window.LGraphCanvas?.active_canvas?.current_node,
        canvas?.selected_nodes?.values?.().next?.().value,
    ].filter(Boolean);
    const normalized = values.map(normalizedModelValue);
    for (const node of candidates) {
        const widgets = node.widgets || [];
        let widget = widgets.find((item) => {
            const list = item?.options?.values;
            return Array.isArray(list) &&
                list.length === values.length &&
                list.every((value, index) => normalizedModelValue(value) === normalized[index]);
        });
        if (!widget && /^LoadImage/.test(String(node.type || node.comfyClass || ""))) {
            widget = widgets.find((item) => item?.name === "image" || item?.name === "mask");
        }
        if (!widget) {
            const looseSet = new Set(normalized.map(looseModelKey).filter(Boolean));
            widget = widgets.find((item) => {
                const value = item?.value;
                if (!value || typeof value !== "object" || typeof value.lora !== "string") return false;
                return looseSet.has(looseModelKey(value.lora));
            });
        }
        // 有些节点（例如 rgthree 的自定义 lora 行）值不是 lora 字段，直接用
        // 节点上任意 widget / widgets_values 里的模型文件名反查菜单项
        if (!widget) {
            const current = resolveCurrentEntry(entries, null, node);
            if (current) {
                const probe = widgets.find((item) => {
                    if (!item || item.value === undefined) return false;
                    return normalizedModelValue(item.value) &&
                        normalizedModelValue(item.value).split("/").pop() === normalizedModelValue(entryText(current)).split("/").pop();
                });
                widget = probe || null;
                if (current) return { node, widget };
            }
        }
        if (widget) return { node, widget };
    }
    return null;
}

function entryText(entry) {
    const datasetValue = String(entry.dataset?.value || "").trim();
    if (datasetValue) return datasetValue;
    const title = String(entry.title || "").trim();
    if (title) return title;
    const value = entry.value;
    if (typeof value === "string") return value;
    if (value && typeof value === "object") {
        if (typeof value.rgthree_originalValue === "string" && value.rgthree_originalValue.trim()) {
            return value.rgthree_originalValue;
        }
        if (typeof value.title === "string" && value.title.includes(".")) {
            return value.title;
        }
    }
    return entry.dataset.value || "";
}

function folderOf(value) {
    const parts = String(value || "").replace(/\\/g, "/").split("/").filter(Boolean);
    return parts.length > 1 ? parts.slice(0, -1).join("/") : "Root";
}

function modelFileName(value) {
    const parts = String(value || "").replace(/\\/g, "/").split("/").filter(Boolean);
    return (parts.pop() || "").replace(MODEL_EXT_RE, "");
}

// 卡片上只显示模型名：去掉目录、扩展名、名字里的 emoji 装饰和多余空白，
// 避免「📂 Z\xxx」这类前缀被误读成文件夹路径。
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}]/gu;
function modelDisplayName(value) {
    const name = modelFileName(value)
        .replace(EMOJI_RE, " ")
        .replace(/\s{2,}/g, " ")
        .trim();
    return name || modelFileName(value);
}

// 会话级预览存在性缓存：同一份文件只探测一次，404 过的下次直接给占位，
// 避免每次打开菜单都重发上百个必然失败的请求（那才是「闪」的来源）。
// 但「没有预览」这个结论只认 5 分钟——之后你补了封面图，它会重新去拿。
const previewState = new Map();
const NO_PREVIEW_TTL = 5 * 60 * 1000;

function hasNoPreview(file) {
    const stamp = previewState.get(file);
    if (!stamp) return false;
    if (Date.now() - stamp < NO_PREVIEW_TTL) return true;
    previewState.delete(file);
    return false;
}

function markNoPreview(file) {
    previewState.set(file, Date.now());
}

function normalizedModelValue(value) {
    if (value && typeof value === "object") {
        if (typeof value.lora === "string") value = value.lora;
        else if (typeof value.rgthree_originalValue === "string") value = value.rgthree_originalValue;
        else if (typeof value.value === "string") value = value.value;
    }
    return String(value ?? "").replace(/\\/g, "/").trim().toLowerCase();
}

// 从节点上收集所有可能表示「当前模型」的值：普通 combo 的字符串、rgthree 那种
// {lora: "krea2/xxx.safetensors"} 对象、以及节点保存的 widgets_values。
function collectNodeModelValues(node) {
    const out = [];
    const push = (value) => {
        if (typeof value === "string") {
            if (value.trim()) out.push(value.trim());
            return;
        }
        if (!value || typeof value !== "object") return;
        for (const key of ["lora", "lora_name", "rgthree_originalValue", "value", "name"]) {
            if (typeof value[key] === "string" && value[key].trim()) out.push(value[key].trim());
        }
    };
    for (const widget of node?.widgets || []) push(widget?.value);
    for (const value of node?.widgets_values || []) push(value);
    return out;
}

// 有些节点把子目录并进文件名写成「krea2_xxx」，和菜单里的「krea2/xxx.safetensors」
// 字面对不上，用去掉分隔符、扩展名和符号后的 key 再比一次。
function looseModelKey(value) {
    return normalizedModelValue(value)
        .replace(MODEL_EXT_RE, "")
        .replace(/[^0-9a-z\u3400-\u9fff]+/g, "");
}

// 找出菜单里「当前已选中」的那一项。不只看 widget.value —— rgthree 的 lora 行
// 是自定义 widget（值是对象），子目录里的模型名字还可能和菜单文本差一层前缀，
// 所以按「完全一致 → 去掉目录后文件名一致 → 归一化 key 一致」三级兜底。
function resolveCurrentEntry(entries, widget, node, preferred) {
    const candidates = [];
    if (preferred) candidates.push(normalizedModelValue(preferred));
    if (widget && widget.value !== undefined) candidates.push(normalizedModelValue(widget.value));
    for (const value of collectNodeModelValues(node)) candidates.push(normalizedModelValue(value));
    const texts = entries.map((entry) => normalizedModelValue(entryText(entry)));
    for (const candidate of candidates) {
        if (!candidate) continue;
        const exact = entries.find((entry, index) => texts[index] === candidate);
        if (exact) return exact;
        const file = candidate.split("/").pop();
        if (file) {
            const byFile = entries.find((entry, index) => texts[index].split("/").pop() === file);
            if (byFile) return byFile;
        }
        const loose = looseModelKey(candidate);
        if (loose) {
            const byLoose = entries.find((entry, index) => looseModelKey(texts[index]) === loose);
            if (byLoose) return byLoose;
        }
    }
    return null;
}

// 卡片是网格排布，位置可以按行列直接算出来。
// 用 scrollIntoView 定位会逼浏览器把 800 多张被 content-visibility 跳过的卡片
// 全部渲染一遍才能算出目标位置，那一下就是打开菜单时卡半秒的原因。
const CARD_STEP = 92;   // 88px 卡片 + 4px gap

// 快滚到底了就再建一页。判断用「离底还剩多少像素」，不依赖行高估算，稳。
function growGalleryWindow(root) {
    const body = root.querySelector(".lyw-lg-body");
    const all = root.__lywAll;
    if (!body || !all || !all.length) return;
    if ((root.__lywEnd || 0) >= all.length) return;
    const remain = body.scrollHeight - body.clientHeight - body.scrollTop;
    if (remain > body.clientHeight * 2) return;
    // 重排会再抛出 scroll 事件，若不节流就会「加一批 → 再触发 → 再加一批」，
    // 一路把所有行一次建完（文本模式实测会从 14 行瞬间涨到 149 行，卡一下）。
    // 合并成两次 grow 之间至少隔 120ms；期间来了新请求就延迟重试，不会漏加载。
    const now = performance.now();
    if (now - (root.__lywGrowAt || 0) < 120) {
        if (!root.__lywGrowTimer) {
            root.__lywGrowTimer = setTimeout(() => {
                root.__lywGrowTimer = 0;
                growGalleryWindow(root);
            }, 120);
        }
        return;
    }
    root.__lywGrowAt = now;
    // 图标 / 文本是单列：按「行」补十来行就够一屏；缩略图网格才按列算。
    const mode = root.dataset.lywMode;
    let step;
    if (mode === "text" || mode === "icon") {
        step = 12;
    } else {
        const cols = Math.max(1, Math.floor((body.clientWidth + 4) / CARD_STEP));
        step = cols * 5;
    }
    root.__lywEnd = Math.min(all.length, (root.__lywEnd || 0) + step);
    syncGalleryBody(root, all.slice(0, root.__lywEnd));
}

// 选中项必须落在两行可视区里：先确保它已经被建出来挂着，再算行号滚过去
function ensureGalleryWindow(root, target) {
    const all = root.__lywAll;
    if (!all || !target) return;
    const index = all.indexOf(target);
    if (index < 0) return;
    if (index >= (root.__lywEnd || 0)) {
        root.__lywEnd = Math.min(all.length, index + 12);
        syncGalleryBody(root, all.slice(0, root.__lywEnd));
    }
}

function scrollToEntry(root, target) {
    const body = root.querySelector(".lyw-lg-body");
    if (!body) {
        // 模型菜单：卡片区要到 addModelGallery 才建，这一步绝不 scrollIntoView ——
        // 它会让菜单里 836 个原生条目整排做一次布局，白花 40ms 左右；
        // 卡片区建好后 refreshSelection 会再定位一次。
        // 图片菜单（LoadImage）本来就没有卡片区，仍然用原生 scrollIntoView。
        if (root.dataset.lywKind === "image") {
            try { target.scrollIntoView({ block: "center", inline: "nearest" }); } catch (error) { /* ignore */ }
        }
        return;
    }
    ensureGalleryWindow(root, target);
    // 文本模式是单列、行高 30+4，跟卡片的 92 步长完全不同，得单独算。
    // 必须整行对齐（34 的整数倍），否则选中项上面会挂着半张被裁的卡片
    if (root.dataset.lywMode === "text") {
        const rowIndex = Array.prototype.indexOf.call(body.children, target);
        if (rowIndex < 0) return;
        const goal = Math.max(0, rowIndex * 34);
        if (Math.abs(body.scrollTop - goal) > 2) body.scrollTop = goal;
        return;
    }
    // 图标模式也是单列，但行高 40+4：整行对齐，别让选中行上沿挂半张图
    if (root.dataset.lywMode === "icon") {
        const rowIndex = Array.prototype.indexOf.call(body.children, target);
        if (rowIndex < 0) return;
        const goal = Math.max(0, rowIndex * 44);
        if (Math.abs(body.scrollTop - goal) > 2) body.scrollTop = goal;
        return;
    }
    const index = Array.prototype.indexOf.call(body.children, target);
    if (index < 0) return;
    const cols = Math.max(1, Math.floor((body.clientWidth + 4) / CARD_STEP));
    const row = Math.floor(index / cols);
    // 可视区只有两行，把目标行贴到第二行偏上一点，保证它整张露出来
    const goal = Math.max(0, row * CARD_STEP - CARD_STEP * 0.35);
    if (Math.abs(body.scrollTop - goal) > 2) {
        try { body.scrollTo({ top: goal, behavior: "auto" }); } catch (error) { body.scrollTop = goal; }
    }
}

function revealSelectedEntry(root, entries, widget, node, preferred) {
    const target = resolveCurrentEntry(entries, widget, node, preferred);
    if (!target) return;
    entries.forEach((entry) => entry.classList.remove("lyw-lg-selected"));
    target.classList.add("lyw-lg-selected");
    scrollToEntry(root, target);
}

// ComfyUI 有时在菜单显示之后才把搜索框插进来，所以这里单独做一次「收编」：
// 把搜索框挪进吸顶头，保证它和目录栏一起粘在顶部，不会被卡片盖住或反过来盖住卡片。
function adoptFilter(root) {
    // 别的插件（JosiaNodes 的「下拉快速筛选」等）会往同一个菜单里再塞一个筛选输入，
    // 类名还跟官方的一样。这里统一收口：只留我们自己的那个，其余直接隐藏。
    root.querySelectorAll("input.comfy-context-menu-filter, input.josia-menu-filter").forEach((el) => {
        if (el === root.__lywFilter) return;
        el.style.display = "none";
        el.setAttribute("aria-hidden", "true");
        el.tabIndex = -1;
    });
    const head = root.querySelector(".lyw-lg-head");
    if (!head) return;
    // 标题也收进头部，否则它会留在滚动区外面、跟搜索框挤在一起
    const title = root.querySelector(".litemenu-title");
    if (title && title.parentNode !== head) head.insertBefore(title, head.firstChild);
    const filter = root.querySelector(".comfy-context-menu-filter");
    if (!filter) return;
    // 原生框是隐藏的占位，位置只影响观感，跟着自己那个筛选框走
    const row = head.querySelector(".lyw-lg-toprow");
    const anchor = row || head.querySelector(".lyw-lg-tabs") || null;
    if (filter.parentNode === anchor && anchor) return;
    if (row) row.insertBefore(filter, row.firstChild);
    else head.insertBefore(filter, anchor);
}

// 把菜单自带的搜索框收进一个吸顶容器，目录栏也放进去。
// 分两层各自 sticky 时 top 偏移算不准，会互相压住、卡片文字也会漏到上面来。
// 原生搜索框会被别的插件（JosiaNodes 之类）搬来搬去，位置和事件都不稳，
// 我们自己建一个输入框放在头部，原生那个隐藏掉，筛选完全自己控制。
function ensureOwnFilter(root, head) {
    if (root.__lywFilter && root.__lywFilter.isConnected) return root.__lywFilter;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "lyw-lg-filter";
    input.placeholder = lgT("筛选…");
    input.spellcheck = false;
    input.autocomplete = "off";
    const row = head.querySelector(".lyw-lg-toprow");
    if (row) row.insertBefore(input, row.firstChild);
    else head.insertBefore(input, head.querySelector(".lyw-lg-tabs") || null);
    root.__lywFilter = input;
    // 同一个菜单里可能残留上一次建的筛选框（头部被重建 / 别处克隆节点）：只留这一个
    root.querySelectorAll(".lyw-lg-filter").forEach((el) => { if (el !== input) el.remove(); });
    // 在最外层（window 捕获阶段）就把这个输入框的事件截住。
    // 菜单搜索是 ComfyUI 和别的插件也在盯的东西，按键一旦冒到 document，
    // 它们会拿同一份输入再把整张菜单过滤一遍，输入就会一顿一顿的。
    if (!window.__lywFilterTrap) {
        window.__lywFilterTrap = true;
        ["input", "keyup", "keydown", "search"].forEach((type) => {
            window.addEventListener(type, (event) => {
                const target = event.target;
                if (!target || !target.classList || !target.classList.contains("lyw-lg-filter")) return;
                try { event.stopPropagation(); } catch (error) { /* ignore */ }
                if (type === "input") {
                    const rootEl = target.closest?.(".litecontextmenu");
                    try { rootEl?.__lywApplyLater?.(); } catch (error) { /* ignore */ }
                }
            }, true);
        });
    }
    return input;
}

function ensureHeader(root) {
    const existing = root.querySelector(".lyw-lg-head");
    if (existing) return existing;
    const head = document.createElement("div");
    head.className = "lyw-lg-head";
    const filter = root.querySelector(".comfy-context-menu-filter");
    const title = root.querySelector(".litemenu-title");
    if (filter && filter.parentNode) {
        filter.parentNode.insertBefore(head, filter);
        head.appendChild(filter);
    } else if (title && title.parentNode) {
        title.parentNode.insertBefore(head, title.nextSibling);
    } else {
        root.insertBefore(head, root.firstChild);
    }
    return head;
}

function hidePeek() {
    const el = document.querySelector(".lyw-lg-peek");
    if (el) el.remove();
}

// 文本模式的浮层是挂在 document.body 上的固定层，菜单被关掉时不会自己退场
// （选完模型菜单直接销毁，pointerleave 根本没机会触发，图就一直挂在那儿）。
// 这里挂一组兜底：菜单里的行已经不在文档里、点了别处、滚动、失焦，都立刻收掉。
if (!window.__lywPeekGuard) {
    window.__lywPeekGuard = true;
    const reap = () => {
        const peek = document.querySelector(".lyw-lg-peek");
        if (!peek) return;
        // 只看「菜单还在不在」。行元素会被列表重排、分页重建成新节点，
        // 用行元素判断会把正常悬停误杀（缩略图一闪就没了）。
        const root = peek.__lywRoot;
        if (!root || !root.isConnected) hidePeek();
    };
    window.addEventListener("pointerdown", reap, true);
    window.addEventListener("wheel", reap, true);
    window.addEventListener("keydown", reap, true);
    window.addEventListener("blur", reap, true);
    document.addEventListener("visibilitychange", reap, true);
    // 菜单被「替换模型」或别的方式直接移除时没有任何事件，用 MutationObserver 盯着菜单本身，
    // 比定时器准，也不会因为列表分行重排就误杀浮层。
    try {
        const observer = new MutationObserver(() => {
            if (document.querySelector(".lyw-lg-peek")) reap();
        });
        observer.observe(document.body, { childList: true, subtree: true });
    } catch (error) { /* ignore */ }
}

function showPeek(entry, menuRoot) {
    const file = String(entry?.dataset?.value || "").trim();
    if (!file) return;
    // 这张本来就没图：什么都别弹，屏幕上干干净净（以前会挂一块写着“无预览”的黑框）
    if (hasNoPreview(file)) { hidePeek(); return; }
    let peek = document.querySelector(".lyw-lg-peek");
    if (!peek) {
        peek = document.createElement("div");
        peek.className = "lyw-lg-peek";
        document.body.appendChild(lgMarkNoTranslate(peek));
    }
    peek.__lywEntry = entry;
    peek.__lywRoot = menuRoot || entry.closest(".litecontextmenu") || entry.parentNode;
    const store = loadVersionStore();
    const version = store[file] ? String(store[file]) : undefined;
    // 悬停浮层优先用批量缓存的 data URI：零请求、和卡片同一张图
    const url = thumbDataCache.get(thumbKey(file)) || thumbUrl(file, version);
    const rect = entry.getBoundingClientRect();
    const size = 132;
    let left = rect.right + 10;
    if (left + size > window.innerWidth - 8) left = Math.max(8, rect.left - size - 10);
    let top = rect.top - 48;
    if (top + size > window.innerHeight - 8) top = window.innerHeight - size - 8;
    if (top < 8) top = 8;
    peek.style.left = `${left}px`;
    peek.style.top = `${top}px`;
    if (peek.__lywUrl !== url) {
        // 接口 404 时 background 不会报错，浮层就是个空黑框 —— 那就等于白弹一次。
        // 这里先用离屏图探一下，失败直接收掉浮层并记住“这个没图”，下次悬停不再闪。
        peek.__lywUrl = url;
        peek.style.backgroundImage = `url("${url}")`;
        const probe = new Image();
        probe.onerror = () => {
            if (peek.__lywUrl !== url) return;
            markNoPreview(file);
            peek.style.backgroundImage = "none";
            hidePeek();
        };
        probe.src = url;
    }
}

// 文本模式里鼠标扫过一行才去拉这一张缩略图，一次只有一个请求
function bindGalleryPeek(root, body) {
    if (!body || body.__lywPeekBound) return;
    body.__lywPeekBound = true;
    const entryAt = (event) => {
        const t = event.target;
        if (!(t instanceof Element)) return null;
        const entry = t.closest(".litemenu-entry.lyw-lg-entry");
        return entry && body.contains(entry) ? entry : null;
    };
    body.addEventListener("pointerover", (event) => {
        if (root.dataset.lywMode !== "text") return;
        const entry = entryAt(event);
        if (!entry) { hidePeek(); return; }
        showPeek(entry, root);
    });
    // 浮层是 body 上的独立节点，任何兜底清理都可能把它收掉；指针只要还在行上，
    // 移动一下就应该立刻重新出现，所以这里用 pointermove 做「自愈」。
    body.addEventListener("pointermove", (event) => {
        if (root.dataset.lywMode !== "text") return;
        const now = Date.now();
        if (root.__lywPeekStamp && now - root.__lywPeekStamp < 120) return;
        const entry = entryAt(event);
        if (!entry) return;
        const peek = document.querySelector(".lyw-lg-peek");
        if (peek && peek.__lywEntry === entry && peek.isConnected) return;
        root.__lywPeekStamp = now;
        showPeek(entry, root);
    });
    body.addEventListener("pointerleave", hidePeek);
    body.addEventListener("scroll", hidePeek, { passive: true });
}

// 排序只影响「顺序和显示顺序」，不改任何 dataset，别的地方按 entries 原序也能对上
function applySortOrder(root, list) {
    const config = root.__lywSort || loadSortConfig();
    root.__lywSort = config;
    const versions = loadVersionStore();
    const nameOf = (entry) => {
        const file = String(entry.dataset.value || "");
        const base = file.split(/[\\/]/).pop() || file;
        return base.replace(/\.(safetensors|ckpt|pt|bin)$/i, "").toLowerCase();
    };
    list.sort((a, b) => {
        let diff;
        if (config.key === "mtime") {
            const ta = Number(versions[String(a.dataset.value || "")] || 0);
            const tb = Number(versions[String(b.dataset.value || "")] || 0);
            diff = ta - tb;
            if (!diff) diff = nameOf(a).localeCompare(nameOf(b), "zh-CN");
        } else {
            diff = nameOf(a).localeCompare(nameOf(b), "zh-CN");
        }
        return config.desc ? -diff : diff;
    });
    return list;
}

function ensureTools(root, head) {
    let tools = head.querySelector(".lyw-lg-tools");
    // 不支持缩略图的模型目录（CLIP / VAE / ControlNet…）固定文本模式
    if (root.dataset.lywThumbable === "0") root.dataset.lywMode = "text";
    if (!root.dataset.lywMode) root.dataset.lywMode = loadViewMode(root.dataset.lywKind);
    // 筛选框和这几个按钮排成一行：筛选占满剩余宽度，按钮贴在它右边
    let row = head.querySelector(".lyw-lg-toprow");
    if (!row) {
        row = document.createElement("div");
        row.className = "lyw-lg-toprow";
        const tabs = head.querySelector(".lyw-lg-tabs");
        head.insertBefore(row, tabs || null);
        const filter = head.querySelector(".lyw-lg-filter");
        if (filter) row.appendChild(filter);
    }
    if (tools) {
        if (tools.parentNode !== row) row.appendChild(tools);
        return tools;
    }
    if (tools) return tools;
    tools = document.createElement("div");
    tools.className = "lyw-lg-tools";

    const sort = document.createElement("select");
    sort.className = "lyw-lg-sort";
    [["name", lgT("按名称")], ["mtime", lgT("按修改时间")]].forEach(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        sort.appendChild(option);
    });
    sort.value = (root.__lywSort || loadSortConfig()).key;

    const order = document.createElement("button");
    order.type = "button";
    order.className = "lyw-lg-order";
    const paintOrder = () => {
        order.textContent = (root.__lywSort || loadSortConfig()).desc ? lgT("↓ 倒序") : lgT("↑ 正序");
    };
    paintOrder();

    // 三种视图各一个独立按钮：缩略图 / 图标 / 文本。
    // 不再用「循环按钮 + 图标切换按钮」：直接点哪个就是哪个，状态记在 localStorage。
    const modes = document.createElement("div");
    modes.className = "lyw-lg-modes";
    // 悬停就能看到当前加载的是哪一版前端脚本（排查缓存/加载问题用，不刷控制台也能看）
    modes.title = lgT("视图：缩略图 / 图标 / 文本 · ") + (window.__lywBuildTag || "lyw-gallery");
    const modeButtons = new Map();
    const paintModes = () => {
        const current = root.dataset.lywMode;
        const locked = root.dataset.lywThumbable === "0";
        modeButtons.forEach((button, key) => {
            const active = key === current;
            button.classList.toggle("is-active", active);
            button.setAttribute("aria-pressed", active ? "true" : "false");
            // 不支持缩略图的目录（CLIP / VAE / ControlNet…）：只留「文本」
            button.style.display = (locked && key !== "text") ? "none" : "";
        });
    };
    [
        ["thumb", lgT("缩略图"), lgT("缩略图网格")],
        ["icon", lgT("图标"), lgT("单列列表，每行左侧常驻一张小缩略图")],
        ["text", lgT("文本"), lgT("只显示名字，一张缩略图都不加载，速度最快")],
    ].forEach(([key, label, tip]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "lyw-lg-mode-btn";
        button.dataset.mode = key;
        button.textContent = label;
        button.title = tip;
        button.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (root.dataset.lywThumbable === "0" && key !== "text") return;
            setViewMode(root, key);
            paintModes();
        });
        modeButtons.set(key, button);
        modes.appendChild(button);
    });
    paintModes();

    const restart = () => {
        const body = root.querySelector(".lyw-lg-body");
        if (body) body.scrollTop = 0;
        root.__lywEnd = pageWindow(root);
        hidePeek();
        try { root.__lywApplyLater?.(); } catch (error) { /* ignore */ }
        setTimeout(() => { try { root.__lywRevealSel?.(); } catch (error) { /* ignore */ } }, 90);
    };

    sort.addEventListener("change", () => {
        root.__lywSort = { key: sort.value, desc: (root.__lywSort || loadSortConfig()).desc };
        saveSortConfig(root.__lywSort);
        restart();
    });
    order.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        root.__lywSort = { key: (root.__lywSort || loadSortConfig()).key, desc: !(root.__lywSort || loadSortConfig()).desc };
        saveSortConfig(root.__lywSort);
        paintOrder();
        restart();
    });
    tools.append(sort, order, modes);
    // 「刷新」：重新读一次磁盘上的模型列表（本地新增/改名/删除后点这里，不用重开菜单）
    const refreshList = document.createElement("button");
    refreshList.type = "button";
    refreshList.className = "lyw-lg-refresh";
    refreshList.textContent = lgT("刷新");
    refreshList.title = lgT("重新扫描这个目录的模型（本地增删文件后点一下即可看到）");
    refreshList.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        refreshComboList(root, refreshList);
    });
    tools.appendChild(refreshList);
    // 没有节点/widget 上下文的菜单（比如分组菜单）没法去问后端，按钮直接不显示
    const ctx0 = root.__lywComboCtx;
    if (!ctx0 || !ctx0.node || !ctx0.widget || !ctx0.widget.name) refreshList.style.display = "none";
    row.appendChild(tools);
    return tools;
}

// 重建列表条目：把旧条目连卡片一起清掉，再用 LiteGraph 自己的 addItem 造新条目。
// 用 addItem 而不是手写 div，是因为它挂的还是原生 inner_onclick（选中、回填 widget、
// 关菜单都由它做），我们不用去模仿；只有拿不到菜单实例时才退化成手写条目。
function rebuildComboEntries(root, values) {
    root.querySelectorAll(".lyw-lg-body > *").forEach((el) => el.remove());
    // 目录外的卡片会被挪到游离容器里，这里一并清掉，否则旧名字会留在内存里
    if (root.__lywPark) root.__lywPark.textContent = "";
    root.querySelectorAll(".litemenu-entry").forEach((el) => el.remove());
    const last = window.__lywLastListMenu || {};
    const instance = last.instance && last.instance.root === root ? last.instance : null;
    const options = last.options || null;
    const entries = [];
    if (instance && typeof instance.addItem === "function" && options) {
        values.forEach((value) => {
            try {
                entries.push(instance.addItem(value, value, options));
            } catch (error) { /* 单条失败不影响其它条目 */ }
        });
    }
    if (entries.length) return entries;
    // 退化路径：菜单实例丢了（比如这个菜单不是我们 hook 到的那个）
    const ctx = root.__lywComboCtx || {};
    const widget = ctx.widget || null;
    const node = ctx.node || null;
    values.forEach((value) => {
        const entry = document.createElement("div");
        entry.className = "litemenu-entry";
        entry.dataset.value = String(value);
        entry.textContent = String(value);
        entry.addEventListener("click", (event) => {
            if (widget) {
                const prev = widget.value;
                widget.value = value;
                try { widget.callback?.(value, app.canvas, node, [0, 0], event); } catch (error) { /* ignore */ }
                try { node?.onWidgetChanged?.(widget.name, value, prev, widget); } catch (error) { /* ignore */ }
                try { app.graph?.setDirtyCanvas?.(true, true); } catch (error) { /* ignore */ }
            }
            try { last.instance?.close?.(event); } catch (error) { /* ignore */ }
        });
        root.appendChild(entry);
        entries.push(entry);
    });
    return entries;
}

// 重新读一次当前 combo 的模型列表，并把列表内容原地换新（不关菜单、不重开）。
// 数据源是 ComfyUI 的 /object_info：folder_paths 的名单缓存按目录 mtime 失效，
// 所以磁盘上新增/删除的文件能被读出来，不需要重启 ComfyUI。
// 换新走打开菜单时同一条构建路径（目录栏 → 卡片 / 图片），目录和滚动位置尽量保留。
async function refreshComboList(root, button) {
    if (!button || button.dataset.busy) return;
    const ctx = root.__lywComboCtx || {};
    const node = ctx.node || null;
    const widget = ctx.widget || null;
    const type = node && (node.type || node.comfyClass);
    const name = widget && widget.name;
    const refreshLabel = lgT("刷新");
    let label = refreshLabel;
    if (!type || !name) {
        button.textContent = lgT("无法刷新");
        setTimeout(() => { button.textContent = refreshLabel; }, 1500);
        return;
    }
    button.dataset.busy = "1";
    button.disabled = true;
    button.textContent = lgT("刷新中…");
    const prevFolder = root.dataset.lywFolder || "Root";
    const prevTerm = root.__lywFilter ? root.__lywFilter.value : "";
    const prevBody = root.querySelector(".lyw-lg-body");
    const prevScroll = prevBody ? prevBody.scrollTop : 0;
    try {
        const response = await fetch("/object_info/" + encodeURIComponent(String(type)), { cache: "no-store" });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const info = await response.json();
        const defs = info && info[String(type)];
        const spec = (defs && ((defs.input && defs.input.required && defs.input.required[String(name)])
            || (defs.input && defs.input.optional && defs.input.optional[String(name)]))) || null;
        const first = spec && spec[0];
        const raw = Array.isArray(first) ? first : (Array.isArray(first && first.options) ? first.options : null);
        if (!Array.isArray(raw)) throw new Error(lgT("列表格式异常"));
        const fresh = raw.filter((value) => typeof value === "string");
        const before = Array.isArray(widget.options && widget.options.values) ? widget.options.values : [];
        const changed = fresh.length !== before.length || fresh.some((value, index) => value !== before[index]);
        // 先更新 widget 自己的名单：下次点开这份下拉也是新列表
        if (!widget.options) widget.options = {};
        widget.options.values = fresh.slice();
        if (!changed) {
            label = lgT("已是最新");
        } else {
            const entries = rebuildComboEntries(root, fresh);
            // 清掉上一轮的构建状态，让下面这条路径当「首次构建」重跑
            root.__lywApplied = false;
            root.__lywEnd = 0;
            root.dataset.lywMode = root.dataset.lywThumbable === "0" ? "text" : (root.dataset.lywMode || loadViewMode("model"));
            root.__lywText = root.dataset.lywMode === "text";
            addFolderTabs(root, entries, widget, node, ctx.preferred || null);
            if (ctx.isImage) addGallery(root, entries, fresh, node, widget);
            else if (ctx.isModel) addModelGallery(root, entries, fresh);
            // 列表变了但用户还停在原来的目录：切回去，不要把人踢回 Root
            if (prevFolder && root.dataset.lywFolder !== prevFolder) {
                try { root.__lywSetFolder?.(prevFolder); } catch (error) { /* ignore */ }
            }
            // 筛选词也留着：setFolder 会把它清空，否则用户刚搜的内容刷新后就没了
            if (prevTerm && root.__lywFilter) {
                root.__lywFilter.value = prevTerm;
                try { root.__lywApplyLater?.(); } catch (error) { /* ignore */ }
            }
            const body = root.querySelector(".lyw-lg-body");
            if (body && prevScroll) body.scrollTop = prevScroll;
            label = lgT("已刷新");
        }
    } catch (error) {
        noteLywError(error, "refresh");
        label = lgT("刷新失败");
    } finally {
        delete button.dataset.busy;
        button.disabled = false;
        button.textContent = label;
        if (label !== refreshLabel) setTimeout(() => { if (!button.dataset.busy) button.textContent = refreshLabel; }, 1600);
    }
}

function setViewMode(root, mode) {
    // 固定文本模式的目录：任何入口（按钮、残留快捷键）都不许切到缩略图/图标
    if (root.dataset.lywThumbable === "0") return;
    const next = mode === "text" ? "text" : (mode === "icon" ? "icon" : "thumb");
    root.dataset.lywMode = next;
    saveViewMode(next);
    hidePeek();
    const body = root.querySelector(".lyw-lg-body");
    if (body) body.scrollTop = 0;
    root.__lywEnd = pageWindow(root);
    // 三种模式共用同一套加载/缓存机制：文本模式只是把 img 交给 CSS display:none、
    // 改由 hover 浮层显示（浮层复用同一张图）。所以这里不再分叉：
    // 不 removeAttribute("src")（会让 armed 标记残留、图再也补不上），
    // 缺 src 的卡片统一清掉 armed/arming 让 hydrate 补挂。
    root.__lywText = next === "text";
    root.querySelectorAll(".lyw-lg-thumb").forEach((img) => {
        if (img.getAttribute("src")) return;
        try { delete img.dataset.armed; delete img.dataset.arming; } catch (error) { /* ignore */ }
    });
    try { scheduleHydrate(root); } catch (error) { /* ignore */ }
    try { root.__lywApplyLater?.(); } catch (error) { /* ignore */ }
    setTimeout(() => { try { root.__lywRevealSel?.(); } catch (error) { /* ignore */ } }, 90);
}

function addFolderTabs(root, entries, widget, node, preferred) {
    // 改造期间先把菜单摘出文档：836 个条目逐个写 dataset / 搬位置不会触发样式与布局，
    // 全部就绪后再放回原位。同一个任务内浏览器还没画，用户看不到任何变化。
    const hudParent = root.parentNode;
    const hudNext = root.nextSibling;
    if (hudParent) hudParent.removeChild(root);
    const reattachHud = () => {
        if (!hudParent || root.parentNode === hudParent) return;
        if (hudNext && hudNext.parentNode === hudParent) hudParent.insertBefore(root, hudNext);
        else hudParent.appendChild(root);
    };
    try {
    const tree = { name: "Root", path: "Root", children: new Map() };
    let hasFolders = false;
    const __treeT0 = performance.now();
    entries.forEach((entry) => {
        const folder = folderOf(entryText(entry));
        entry.dataset.lywFolder = folder;
        if (!entry.dataset.lywKey) entry.dataset.lywKey = String(entryText(entry)).toLowerCase();
        if (folder === "Root") return;
        hasFolders = true;
        let branch = tree;
        let prefix = "";
        for (const part of folder.split("/").filter(Boolean)) {
            prefix = prefix ? prefix + "/" + part : part;
            let child = branch.children.get(part);
            if (!child) {
                child = { name: part, path: prefix, children: new Map() };
                branch.children.set(part, child);
            }
            branch = child;
        }
    });
    root.__lywPerf = root.__lywPerf || {};
    root.__lywPerf.tree = Math.round(performance.now() - __treeT0);
    if (!hasFolders) {
        reattachHud();
        return;
    }

    const findNode = (path) => {
        if (!path || path === "Root") return tree;
        let branch = tree;
        for (const part of path.split("/")) {
            branch = branch.children.get(part);
            if (!branch) return null;
        }
        return branch;
    };

    root.querySelector(".lyw-lg-tabs")?.remove();
    const tabs = document.createElement("div");
    tabs.className = "lyw-lg-tabs";
    const head = ensureHeader(root);
    head.appendChild(tabs);
    ensureOwnFilter(root, head);
    ensureTools(root, head);
    // 搜索框：用自己的那个，原生框被隐藏、只做值同步兼容
    const getTerm = () => String(root.__lywFilter?.value || "").trim().toLowerCase();
    const syncNativeFilter = () => {
        const native = root.querySelector(".comfy-context-menu-filter");
        if (native && root.__lywFilter && native.value !== root.__lywFilter.value) {
            native.value = root.__lywFilter.value;
        }
    };

    // 没有已选模型时停回 Root，不要默认跳到「列表第一项所在的目录」
    const currentEntry = resolveCurrentEntry(entries, widget, node, preferred);
    let activeFolder = currentEntry ? folderOf(entryText(currentEntry)) : "Root";
    if (!findNode(activeFolder)) activeFolder = "Root";

    const applyVisibility = () => {
        adoptFilter(root);
        const term = getTerm();
        const inFolder = [];
        entries.forEach((entry) => {
            // 搜索只在当前目录里找：卡片区和目录锁死，搜索期间不做任何 DOM 增删，
            // 只改 data-lyw-show 让 CSS 显隐，所以敲键盘不会重排，也不会闪
            if (entry.dataset.lywFolder !== activeFolder) {
                entry.dataset.lywShow = "0";
                return;
            }
            inFolder.push(entry);
            let hit = true;
            if (term) {
                // 搜索键在 paintModelEntry 里已经算好，这里只做一次朴素比较
                const key = entry.dataset.lywKey || entryText(entry).toLowerCase();
                hit = key.includes(term) || String(entry.dataset.lywPath || "").includes(term);
            }
            entry.dataset.lywShow = hit ? "1" : "0";
        });
        root.dataset.lywFolder = activeFolder;
        // 卡片区内容只由目录决定，且顺序和 entries 一致，
        // 否则每次重算都会被判定为「不一样」而整批重排，菜单就会闪一下。
        // 只挂前 __lywEnd 张，滚动区只有两行高，剩下的滚到眼前再挂。
        root.__lywAll = inFolder;
        applySortOrder(root, inFolder);
        let limit = Math.min(inFolder.length, Math.max(pageWindow(root), root.__lywEnd || 0));
        if (term) {
            // 搜索命中的卡片可能排在第 100 位，得挂到它那儿才看得见；
            // 没命中的卡片由 data-lyw-show=0 的 CSS 隐藏，不额外占位置
            let lastHit = -1;
            inFolder.forEach((entry, index) => {
                if (entry.dataset.lywShow === "1") lastHit = index;
            });
            limit = Math.min(inFolder.length, Math.max(pageWindow(root), lastHit + 1));
        }
        syncGalleryBody(root, inFolder.slice(0, limit));
        // 搜索只是把已经在 DOM 里的卡片显隐，图早就挂过了，不需要重新挂一遍
        if (!term) scheduleHydrate(root);
    };

    const makeTab = (label, folder, active) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "lyw-lg-tab" + (active ? " is-active" : "");
        button.dataset.folder = folder;
        button.dataset.label = label;
        button.textContent = "";
        const activate = (event) => {
            event.preventDefault();
            event.stopPropagation();
            setFolder(folder);
        };
        button.addEventListener("pointerdown", activate);
        button.addEventListener("pointerup", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        button.addEventListener("click", activate);
        return button;
    };

    const renderTabs = () => {
        tabs.textContent = "";
        const parts = activeFolder === "Root" ? [] : activeFolder.split("/");
        const rows = [{ node: tree, depth: 0 }];
        let node = tree;
        for (let index = 0; index < parts.length; index += 1) {
            node = node.children.get(parts[index]);
            if (!node) break;
            rows.push({ node, depth: index + 1 });
        }
        rows.forEach(({ node: current, depth }) => {
            const row = document.createElement("div");
            row.className = "lyw-lg-tab-row";
            if (depth === 0) row.appendChild(makeTab("Root", "Root", parts.length === 0));
            Array.from(current.children.values())
                .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
                .forEach((child) => {
                    const active = depth < parts.length && parts[depth] === child.name;
                    row.appendChild(makeTab(child.name, child.path, active));
                });
            if (row.children.length) tabs.appendChild(row);
        });
        root.dataset.lywFolder = activeFolder;
    };

    const setFolder = (folder) => {
        // 目录没变、卡片已经建过：什么都能不动。
        // 打开菜单时会连着调好几次 setFolder（初始一次、定位选中项一次、260ms 兜底一次），
        // 每次都把滚动归零再重建，用户看到的就是「先停在顶部，然后整片跳一下」。
        const same = folder === activeFolder && root.__lywApplied && root.querySelector(".lyw-lg-body");
        activeFolder = folder;
        if (root.__lywFilter && root.__lywFilter.value) root.__lywFilter.value = "";
        syncNativeFilter();
        renderTabs();
        if (same && !root.__lywForceApply) return;
        // 先归零再重算：否则新目录会按上一个目录的滚动位置去建卡片
        const body = root.querySelector(".lyw-lg-body");
        if (body) body.scrollTop = 0;
        root.__lywEnd = pageWindow(root);
        root.__lywApplied = true;
        applyVisibility();
    };
    root.__lywForceSetFolder = (folder) => {
        root.__lywForceApply = true;
        setFolder(folder);
        root.__lywForceApply = false;
    };

    // 一个字符会同时触发 input / keyup / search，合并成一次过滤，避免重复重排
    root.__lywApplyLater = () => {
        if (root.__lywSearchTimer) clearTimeout(root.__lywSearchTimer);
        root.__lywSearchTimer = setTimeout(() => {
            root.__lywSearchTimer = 0;
            syncNativeFilter();
            applyVisibility();
        }, 60);
    };
    // 原生搜索框仍然拦一下：它自己的匹配按 textContent 判定，会把卡片全判成不匹配
    if (!root.__lywSearchHook) {
        root.__lywSearchHook = true;
        const blockNative = (event) => {
            const target = event.target;
            if (!target || !target.classList?.contains("comfy-context-menu-filter")) return;
            try { event.stopPropagation(); } catch (error) { /* ignore */ }
        };
        root.addEventListener("input", blockNative, true);
        root.addEventListener("search", blockNative, true);
    }
    // 原生搜索框可能晚一步插进来，补一次收编（它会被隐藏，只当占位）
    // 注意这里不要再 applyVisibility：打开后 120ms 再整排一次，
    // 排序/窗口一变化卡片就会整片换位，用户看到的就是「打开瞬间重排一次」
    setTimeout(() => adoptFilter(root), 0);
    setTimeout(() => adoptFilter(root), 120);
    root.__lywSetFolder = (folder) => {
        if (findNode(folder)) setFolder(folder);
    };
    const __setT0 = performance.now();
    setFolder(activeFolder);
    root.__lywPerf = root.__lywPerf || {};
    root.__lywPerf.apply = Math.round(performance.now() - __setT0);
    // 定位选中项要读真实的滚动区尺寸，先放回文档再量
    reattachHud();
    revealSelectedEntry(root, entries, widget, node, preferred);
    // 切排序 / 切模式之后卡片被重排过，选中项可能被 park 到文档外，
    // 这里留个重新定位的钩子，重排完再跑一次，保证高亮和滚动都还在
    root.__lywRevealSel = () => {
        try { revealSelectedEntry(root, entries, widget, node, preferred); } catch (error) { /* ignore */ }
    };
    } finally {
        // 任何一步出错也要把菜单放回文档，不能让它留在游离状态里
        reattachHud();
    }
}

async function deleteImage(file, entry, node, widget) {
    try {
        const response = await fetch(`${API}/delete`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ file }),
        });
        if (!response.ok) return;
    } catch (error) {
        return;
    }

    entry.remove();
    const values = widget.options?.values;
    if (Array.isArray(values)) {
        const index = values.indexOf(file);
        if (index >= 0) values.splice(index, 1);
    }
    if (widget.value === file) {
        const next = Array.isArray(values) && values.length ? values[0] : "";
        widget.value = next;
        widget.callback?.(next);
    }
    const index = (node.widgets || []).indexOf(widget);
    if (index >= 0 && Array.isArray(node.widgets_values)) node.widgets_values[index] = widget.value;
    node.setDirtyCanvas?.(true, true);
    try { app.graph?.setDirtyCanvas?.(true, true); } catch (error) { /* ignore */ }
}

function addGallery(root, entries, values, node, widget) {
    const type = String(node.type || node.comfyClass || "");
    if (!/^LoadImage/.test(type)) return;
    if (type === "LoadImageMask" && values.some((value) => ["alpha", "red", "green", "blue"].includes(value))) {
        return;
    }

    root.classList.add("lyw-lg-gallery");
        lgMarkNoTranslate(root);
    entries.forEach((entry, index) => {
        const file = values[index];
        if (typeof file !== "string" || !file) return;
        entry.classList.add("lyw-lg-entry");
        entry.title = file;

        const image = document.createElement("img");
        image.className = "lyw-lg-thumb";
        image.loading = "lazy";
        image.decoding = "async";
        image.src = `${API}/thumbnail?file=${encodeURIComponent(file)}`;
        image.addEventListener("load", () => image.classList.add("is-ready"));
        image.addEventListener("error", () => image.remove());
        entry.prepend(image);

        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "lyw-lg-del";
        remove.textContent = "×";
        remove.title = lgT("删除此图片");
        remove.addEventListener("pointerdown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        remove.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            void deleteImage(file, entry, node, widget);
        });
        entry.appendChild(remove);
    });
}

function isModelMenu(values) {
    const strings = values.filter((value) => typeof value === "string" && value.trim());
    if (!strings.length) return false;
    const models = strings.filter((value) => MODEL_EXT_RE.test(value.trim())).length;
    return models >= Math.max(1, Math.ceil(strings.length * 0.6));
}

// 只有「基础模型（checkpoint / UNet）」和「LoRA」这两种有封面的模型才给缩略图模式，
// 别的（CLIP、VAE、ControlNet、放大模型…）一律固定文本模式 ——
// Civitai 上根本没有它们的封面，开了缩略图模式只会是一墙灰块。
function allowThumbMode(widget, node) {
    const value = widget?.value;
    if (value && typeof value === "object" && typeof value.lora === "string") return true;
    const name = String(widget?.name || "").toLowerCase();
    if (name) {
        if (/lora/.test(name)) return true;
        return /^(ckpt_name|ckpt|unet_name|unet|checkpoint|diffusion_model|base_model)/.test(name);
    }
    // widget 认不出来（rgthree 那种一行一个 LoRA 的节点）就退回节点类型判断
    return /lora|ckpt|checkpoint|unet|diffusion|base.?model/i.test(String(node?.type || node?.comfyClass || ""));
}

// 只有 LoRA 才走「添加/替换 LoRA」那套批量缩略图缓存：
// 那个接口只认 LoRA（checkpoint / UNet 会返回 null），
// 基础模型仍然走 /malora/lora/image → 旧 model_thumbnail 的 URL 路线。
function isLoraMenu(widget, node) {
    const value = widget?.value;
    if (value && typeof value === "object" && typeof value.lora === "string") return true;
    const name = String(widget?.name || "").toLowerCase();
    if (name) return /lora/.test(name);
    return /lora/i.test(String(node?.type || node?.comfyClass || ""));
}

function loraCacheMode(entry) {
    return entry?.closest?.(".lyw-lg-gallery")?.dataset.lywThumbCache === "1";
}

// 卡片文字只写进 dataset，由 CSS ::after 用 content:attr(data-text) 渲染。
// 这样 DOM 里不存在文本节点，别的插件（例如 JosiaNodes 的模型文件夹着色）
// 就无法往模型名中间插「📂 子目录」，名字始终是纯净的 lora 名。
function paintModelEntry(entry, file) {
    const name = modelDisplayName(file);
    // 不写 entry.title：两个界面翻译插件都在盯 title / 文本节点，
    // 800 多个文件名会被逐条送进它们的分段匹配（每次都要重排全量词条），
    // 输入框那一下就卡在这里。目录 tab 用 dataset.value 推，不需要 title。
    entry.dataset.lywKey = name.toLowerCase();
    entry.dataset.lywPath = String(file).replace(/\\/g, "/").toLowerCase();
    const label = entry.querySelector(".lyw-lg-label");
    if (label) label.dataset.text = name;
}

function thumbUrl(file, version, legacy) {
    // 本机补丁（12/03）：默认走 MA-Loader 的单图路由（wst 200px webp + 3 天 max-age + ETag），
    // 和节点侧画廊共用同一份磁盘缓存文件。
    // 关键：不带任何版本参数时 URL 是**稳定**的（和 MA 加载器节点里用的地址完全一样），
    // 浏览器直接命中缓存，过期了也只发一次 304。只有明确要强制换图时才加 v=xxx。
    // legacy=true 才回退到旧的 image_gallery 路由（它那套是 immutable 一年，换封面刷不掉）。
    const path = legacy
        ? `${API}/model_thumbnail?file=${encodeURIComponent(file)}&w=${THUMB_WIDTH}`
        : `/malora/lora/image?name=${encodeURIComponent(file)}&w=${THUMB_WIDTH}`;
    return version ? `${path}&v=${encodeURIComponent(version)}` : path;
}

// 排序方式与视图模式都记在 localStorage，下次打开还是上次那样
const SORT_KEY = "lyw-lg-sort";
const MODE_KEY = "lyw-lg-mode";

function loadSortConfig() {
    try {
        const raw = JSON.parse(localStorage.getItem(SORT_KEY) || "null");
        if (raw && (raw.key === "name" || raw.key === "mtime")) {
            return { key: raw.key, desc: !!raw.desc };
        }
    } catch (error) { /* ignore */ }
    return { key: "name", desc: false };
}

function saveSortConfig(config) {
    try { localStorage.setItem(SORT_KEY, JSON.stringify(config)); } catch (error) { /* ignore */ }
}

// 默认模式：模型列表给文本模式（新装插件的人第一次打开就是纯文字，最快也最不容易
// 踩到没封面的灰块）；选图（LoadImage）本来就是挑图，默认给缩略图。
// 用户自己点过切换才会写进 localStorage，之后按他选的来。
function loadViewMode(kind) {
    try {
        const saved = localStorage.getItem(MODE_KEY);
        if (saved === "thumb" || saved === "text" || saved === "icon") return saved;
    } catch (error) { /* ignore */ }
    return kind === "image" ? "thumb" : "text";
}

function saveViewMode(mode) {
    // 三种视图都记住：缩略图网格 / 图标列表（左小图）/ 纯文本
    try {
        localStorage.setItem(MODE_KEY, mode === "text" ? "text" : (mode === "icon" ? "icon" : "thumb"));
    } catch (error) { /* ignore */ }
}

// 记住每个模型上次用的缩略图版本，存 localStorage。
// 第二次起打开菜单能直接用「和上次一模一样」的 URL，
// 浏览器那边是 30 天 immutable 缓存，等于零请求、零下载。
const VERSION_KEY = "lyw-lg-thumb-versions";
let versionStore = null;
let versionSaveTimer = 0;

function loadVersionStore() {
    if (versionStore) return versionStore;
    try {
        const raw = localStorage.getItem(VERSION_KEY);
        const data = raw ? JSON.parse(raw) : {};
        versionStore = data && typeof data === "object" ? data : {};
    } catch (error) {
        versionStore = {};
    }
    return versionStore;
}

function rememberVersion(file, version) {
    const store = loadVersionStore();
    if (version === null) store[file] = 0;
    else if (version) store[file] = version;
    else return;
    if (versionSaveTimer) return;
    versionSaveTimer = setTimeout(() => {
        versionSaveTimer = 0;
        try { localStorage.setItem(VERSION_KEY, JSON.stringify(versionStore)); } catch (error) { /* ignore */ }
    }, 600);
}

function armModelThumb(entry, file, version) {
    delete entry.__lywQueued;
    const image = entry.querySelector(".lyw-lg-thumb");
    if (!image || image.dataset.armed === "1") return;
    delete image.dataset.arming;
    if (hasNoPreview(file)) {
        image.remove();
        entry.dataset.lywNoimg = "1";
        return;
    }
    image.dataset.armed = "1";
    // 地址和 MA 加载器节点里用的是**同一个**（不带 v=、不带会话时间戳），
    // 所以浏览器缓存、wst 文件、并发连接全都共用一份。以前每次刷新都编一个
    // s<会话>-<epoch> 的 URL，等于刷新后整目录重下一次 —— 那就是「比 MA 加载器慢」的原因。
    // 换封面不走这里，走 invalidate/版本校正，那时才带 v= 强制换地址。
    image.dataset.version = version ? String(version) : "";
    image.dataset.lywSrcMode = "lora";
    if (!image.classList.contains("is-ready")) pendEntry(entry);
    image.src = thumbUrl(file);
    settleThumb(image);
}
let thumbEpoch = 0;

// 等像素真正解码好再显示：decoding=async 时 load 事件先到、位图还没就绪，
// 那一帧画出来是空的，接着又出现图 —— 就是打开菜单时看到的那下闪。
function addReady(image) {
    if (!image) return;
    try { image.classList.add("is-ready"); } catch (error) { /* ignore */ }
    unpendEntry(image.closest?.(".litemenu-entry.lyw-lg-entry"));
}

function settleThumb(image) {
    if (!image) return;
    const done = () => addReady(image);
    // 位图已经在浏览器图片缓存里（提前 decode 过 / 同会话第二次打开）：
    // complete 同步为 true，卡片直接同帧显示，不经过任何异步等待。
    if (image.complete && image.naturalWidth) {
        done();
        return;
    }
    // 没缓存命中时仍等 decode：位图解码完成才不会有「空白一帧」
    if (typeof image.decode === "function" && image.getAttribute("src")) {
        image.decode().then(done).catch(() => {
            if (image.complete && image.naturalWidth) done();
        });
        return;
    }
    image.addEventListener("load", done, { once: true });
}

// 卡片先占位不显示：图解码好才跟卡片一起露面，不会有「黑块/空格 → 图」这一下。
// 800ms 安全阀：后端慢或图坏了也不能让卡片一直隐形。
function pendEntry(entry) {
    if (!entry) return;
    entry.dataset.lywPending = "1";
    if (entry.__lywPendTimer) clearTimeout(entry.__lywPendTimer);
    entry.__lywPendTimer = setTimeout(() => {
        entry.__lywPendTimer = 0;
        delete entry.dataset.lywPending;
    }, 800);
}

function unpendEntry(entry) {
    if (!entry) return;
    delete entry.dataset.lywPending;
    if (entry.__lywPendTimer) {
        clearTimeout(entry.__lywPendTimer);
        entry.__lywPendTimer = 0;
    }
}

// 换地址（版本变了/封面更新）时不把卡片先清空：新图先在离屏预载，
// 载好了才把 src 换过去（此时是浏览器缓存命中，不会出现空白帧）。
function swapThumbSrc(image, url) {
    if (!image) return;
    if (!image.classList.contains("is-ready")) {
        image.src = url;
        settleThumb(image);
        return;
    }
    const probe = new Image();
    probe.decoding = "async";
    probe.onload = () => {
        image.src = url;
        // 换地址后同样等 decode，避免「新图还没解码 → 一帧空白」
        settleThumb(image);
    };
    probe.onerror = () => { /* 没下到就保留旧图，不闪 */ };
    probe.src = url;
}

// ---- 缩略图缓存：直接复用「添加/替换 LoRA」那套（ma_power_lora.js）----
// 同一份 IndexedDB（ma_power_lora_thumbs / thumbs）、同一个批量接口 /malora/lora/thumbs、
// 同样的 key（<名字，反斜杠归一成 />|<宽>），并且共用**同一个内存 Map**。
// ma_power_lora.js 在模块顶层把缓存挂到 window.__mplThumbStore；
// 这里优先读写它 —— 弹窗里刚取到的图，画廊下一次打开当场命中，不用等刷新回填。
// 万一那个模块没加载（只开了画廊），退回本地 Map + 自己读写 IndexedDB。
const THUMB_DB = "ma_power_lora_thumbs";
const THUMB_STORE = "thumbs";
const THUMB_MAX = 400;          // 和 MA 加载器一致，约几十 MB，满了按时间淘汰
const THUMB_BATCH = 16;         // 一次最多 16 张：几十张 base64 一起塞进 DOM 会卡主线程
const localThumbCache = new Map(); // 兜底：`<name>|200` -> dataURI | null(确认无预览)
const thumbPending = new Map();    // 正在请求的 key，避免重复入队

function sharedThumbStore() {
    const store = window.__mplThumbStore;
    return store && typeof store.has === "function" ? store : null;
}

// 和 Map 同接口的适配层：有共享缓存就用共享的，没有就用本地那份。
const thumbDataCache = {
    has(key) { const store = sharedThumbStore(); return store ? store.has(key) : localThumbCache.has(key); },
    get(key) { const store = sharedThumbStore(); return store ? store.get(key) : localThumbCache.get(key); },
    set(key, value) {
        const store = sharedThumbStore();
        if (store) store.set(key, value); else localThumbCache.set(key, value);
        return thumbDataCache;
    },
    delete(key) {
        const store = sharedThumbStore();
        if (store) store.delete(key);
        return localThumbCache.delete(key);
    },
    keys() { const store = sharedThumbStore(); return store ? store.keys() : localThumbCache.keys(); },
    clear() {
        const store = sharedThumbStore();
        if (store) store.clear();
        localThumbCache.clear();
    },
    get size() { const store = sharedThumbStore(); return store ? store.size : localThumbCache.size; },
};
let thumbDb = null;
let thumbReady = null;
let thumbCacheLoaded = false;
let thumbQueue = [];
let thumbFlushTimer = 0;
let thumbFlushing = false;

function thumbKey(file) {
    return String(file || "").replace(/\\/g, "/") + "|" + THUMB_WIDTH;
}

function thumbOpenDb() {
    if (thumbDb) return Promise.resolve(thumbDb);
    if (!window.indexedDB) return Promise.resolve(null);
    return new Promise((resolve) => {
        let req;
        try { req = indexedDB.open(THUMB_DB, 1); } catch (error) { return resolve(null); }
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(THUMB_STORE)) {
                const st = db.createObjectStore(THUMB_STORE, { keyPath: "key" });
                st.createIndex("t", "t", { unique: false });
            }
        };
        req.onsuccess = () => { thumbDb = req.result; resolve(thumbDb); };
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
    });
}

// 把持久缓存灌进内存 Map。几百条 data URI 一次同步灌会卡主线程，
// 所以按 40 条一片、片间让出事件循环（和 MA 加载器那边的做法一致）。
// 有共享缓存时直接等它回填：它写的正是画廊要读的那份 Map，一次就够。
function thumbHydrate() {
    if (!thumbReady) {
        const store = sharedThumbStore();
        if (store) {
            thumbReady = (async () => {
                try {
                    await store.hydrate();
                } catch (error) { /* ignore */ } finally {
                    thumbCacheLoaded = true;
                }
            })();
            return thumbReady;
        }
        thumbReady = (async () => {
            try {
                const db = await thumbOpenDb();
                if (!db) return;
                const rows = await new Promise((resolve) => {
                    const tx = db.transaction(THUMB_STORE, "readonly");
                    const rq = tx.objectStore(THUMB_STORE).getAll();
                    rq.onsuccess = () => resolve(rq.result || []);
                    rq.onerror = () => resolve([]);
                });
                const suffix = "|" + THUMB_WIDTH;
                await new Promise((resolve) => {
                    let i = 0;
                    const step = () => {
                        const end = Math.min(i + 40, rows.length);
                        for (; i < end; i += 1) {
                            const row = rows[i];
                            if (!row || !row.key || !row.d) continue;
                            if (!String(row.key).endsWith(suffix)) continue;
                            if (!localThumbCache.has(row.key)) localThumbCache.set(row.key, row.d);
                        }
                        if (i < rows.length) setTimeout(step, 0);
                        else resolve();
                    };
                    step();
                });
            } catch (error) { /* ignore */ } finally {
                thumbCacheLoaded = true;
            }
        })();
    }
    return thumbReady;
}

function thumbTrim(db, need) {
    if (need <= 0) return Promise.resolve(0);
    return new Promise((resolve) => {
        let removed = 0;
        try {
            const tx = db.transaction(THUMB_STORE, "readwrite");
            const idx = tx.objectStore(THUMB_STORE).index("t");
            const rq = idx.openCursor();
            rq.onsuccess = () => {
                const cur = rq.result;
                if (!cur || removed >= need) { resolve(removed); return; }
                cur.delete();
                removed += 1;
                cur.continue();
            };
            rq.onerror = () => resolve(removed);
        } catch (error) { resolve(removed); }
    });
}

function thumbPersist(entries) {
    const list = (entries || []).filter((item) => item && item.d && item.key);
    if (!list.length) return;
    void (async () => {
        try {
            const db = await thumbOpenDb();
            if (!db) return;
            const count = await new Promise((resolve) => {
                const tx = db.transaction(THUMB_STORE, "readonly");
                const rq = tx.objectStore(THUMB_STORE).count();
                rq.onsuccess = () => resolve(rq.result || 0);
                rq.onerror = () => resolve(0);
            });
            const over = count + list.length - THUMB_MAX;
            if (over > 0) await thumbTrim(db, over);
            const tx = db.transaction(THUMB_STORE, "readwrite");
            const store = tx.objectStore(THUMB_STORE);
            const now = Date.now();
            for (const item of list) store.put({ key: item.key, d: item.d, t: now });
        } catch (error) { /* ignore */ }
    })();
}

function thumbForget(keys) {
    const list = Array.from(keys || []);
    if (!list.length) return;
    for (const key of list) {
        thumbDataCache.delete(key);
        thumbPending.delete(key);
    }
    void (async () => {
        try {
            const db = await thumbOpenDb();
            if (!db) return;
            const tx = db.transaction(THUMB_STORE, "readwrite");
            const store = tx.objectStore(THUMB_STORE);
            list.forEach((key) => store.delete(key));
        } catch (error) { /* ignore */ }
    })();
}

function applyBatch(entry, file, dataUri) {
    const image = entry.querySelector(".lyw-lg-thumb");
    if (!image) return;
    delete entry.__lywQueued;
    delete image.dataset.arming;
    const key = thumbKey(file);
    if (!dataUri) {
        thumbDataCache.set(key, null);
        if (!image.classList.contains("is-ready")) {
            image.remove();
            entry.dataset.lywNoimg = "1";
            unpendEntry(entry);
        }
        return;
    }
    // 这张图已经挂过地址了：绝不再换 src。
    // 换一次 src 浏览器就要丢掉旧帧重新解码，卡片会闪一下。
    if (image.dataset.armed === "1") {
        thumbDataCache.set(key, dataUri);
        return;
    }
    thumbDataCache.set(key, dataUri);
    image.dataset.armed = "1";
    image.dataset.lywSrcMode = "batch";
    // 命中缓存也不提前把卡片放出来：data URI 也要解码，
    // 先显示就是「一排深色底 → 图」的黑闪。统一等 decode 完成，
    // 图片和卡片同一帧出现（数据在内存里时 decode 只是微任务，肉眼无延迟）。
    if (!image.classList.contains("is-ready")) pendEntry(entry);
    image.src = dataUri;
    settleThumb(image);
}

// 一次请求拿一批 data URI（服务端 10 路并发解码，一个往返带回整屏）
// 有共享缓存时直接调它那套（同一个接口、pending 去重、IndexedDB 落盘全都共用），
// 画廊自己不再发第二个请求，也不会在两边各存一份。
async function loadThumbBatch(names) {
    if (!names.length) return false;
    const store = sharedThumbStore();
    if (store) {
        let ok = false;
        try { ok = await store.load(names, THUMB_WIDTH); } catch (error) { ok = false; }
        if (ok) {
            // 共享缓存里拿到的同时抄一份到本地兜底 Map（模块被卸载/重载时不至于全丢）
            for (const name of names) {
                const key = thumbKey(name);
                if (store.has(key)) localThumbCache.set(key, store.get(key));
            }
        }
        return ok;
    }
    try {
        const response = await fetch("/malora/lora/thumbs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ names, w: THUMB_WIDTH }),
        });
        if (!response.ok) return false;
        const data = await response.json();
        if (!data || typeof data !== "object") return false;
        const persist = [];
        for (const name of names) {
            const item = data[name];
            const uri = (item && item.d) ? item.d : null;
            const key = thumbKey(name);
            localThumbCache.set(key, uri);
            if (uri) persist.push({ key, d: uri });
        }
        if (persist.length) thumbPersist(persist);
        return true;
    } catch (error) {
        return false;
    }
}

// ---- 空闲预热：把常用目录的缩略图提前 decode 好 ----
// 浏览器对同一个 data URI 会复用已解码位图（第二次 complete 同步为 true、decode 0ms），
// 所以提前 decode 过的目录，打开菜单那一帧图就在 —— 既没有黑块，也不用等整扇图。
const FOLDER_KEY = "lyw-lg-folders";
const PREDECODE_MAX = 128;           // 最多保活 128 张位图（约 20–30MB）
const predecodedThumbs = new Map();  // key -> Image（保活，防止位图被回收）

function rememberFolderChoice(folder) {
    if (!folder) return;
    try {
        const raw = JSON.parse(localStorage.getItem(FOLDER_KEY) || "[]");
        const list = (Array.isArray(raw) ? raw : []).filter((item) => typeof item === "string" && item && item !== folder);
        list.unshift(folder);
        localStorage.setItem(FOLDER_KEY, JSON.stringify(list.slice(0, 4)));
    } catch (error) { /* ignore */ }
}

function predecodeOne(key) {
    if (!key || predecodedThumbs.has(key)) return;
    const uri = thumbDataCache.get(key);
    // 只预热 data URI；null（无预览）和 URL 都不需要
    if (typeof uri !== "string" || !uri.startsWith("data:")) return;
    const image = new Image();
    image.decoding = "async";
    image.src = uri;
    try { image.decode?.().catch(() => { /* ignore */ }); } catch (error) { /* ignore */ }
    predecodedThumbs.set(key, image);
    // 超量就丢最旧的，保住一段窗口的位图即可
    while (predecodedThumbs.size > PREDECODE_MAX) {
        const oldest = predecodedThumbs.keys().next().value;
        if (oldest === undefined) break;
        predecodedThumbs.delete(oldest);
    }
}

// 工作流里当前已选的 LoRA 所在目录（最可能被点的那些），优先预热
function currentWidgetFolders() {
    const out = [];
    try {
        for (const node of window.app?.graph?._nodes || []) {
            for (const widget of node?.widgets || []) {
                let value = widget?.value;
                if (value && typeof value === "object") value = value.lora || value.value || value.rgthree_originalValue;
                if (typeof value !== "string" || !MODEL_EXT_RE.test(value)) continue;
                const folder = folderOf(value);
                if (folder && !out.includes(folder)) out.push(folder);
                if (out.length >= 2) return out;
            }
        }
    } catch (error) { /* ignore */ }
    return out;
}

// 最近打开过的目录 + 当前已选 LoRA 的目录，各取前 32 张提前解码
function predecodeRecentFolders() {
    let folders = [];
    try {
        const raw = JSON.parse(localStorage.getItem(FOLDER_KEY) || "[]");
        folders = (Array.isArray(raw) ? raw : []).filter((item) => typeof item === "string" && item);
    } catch (error) { folders = []; }
    for (const folder of currentWidgetFolders().reverse()) {
        if (!folders.includes(folder)) folders.unshift(folder);
    }
    const suffix = "|" + THUMB_WIDTH;
    const keys = Array.from(thumbDataCache.keys())
        .filter((key) => String(key).endsWith(suffix) && typeof thumbDataCache.get(key) === "string");
    const queue = [];
    if (!folders.length) {
        // 第一次用（还没记录过目录）：按内存顺序预热前 32 张。
        // MA 弹窗的空闲预热是先 krea2，所以这里通常正好覆盖常用的 krea2 首屏。
        queue.push(...keys.slice(0, 32));
    }
    for (const folder of folders) {
        const prefix = folder === "Root" ? "" : folder.replace(/\\/g, "/") + "/";
        let picked = 0;
        for (const key of keys) {
            const name = String(key).slice(0, -suffix.length);
            const hit = prefix ? name.startsWith(prefix) : !name.includes("/");
            if (!hit) continue;
            queue.push(key);
            picked += 1;
            if (picked >= 32) break;
        }
        if (queue.length >= PREDECODE_MAX) break;
    }
    let index = 0;
    try {
        window.__lywPredecode = { runs: ((window.__lywPredecode?.runs || 0) + 1), queued: queue.length, decoded: 0, at: Math.round(performance.now()) };
    } catch (error) { /* ignore */ }
    const step = () => {
        const end = Math.min(index + 4, queue.length);
        for (; index < end; index += 1) {
            predecodeOne(queue[index]);
            try { if (window.__lywPredecode) window.__lywPredecode.decoded += 1; } catch (error) { /* ignore */ }
        }
        if (index < queue.length) {
            if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(step, { timeout: 400 });
            else setTimeout(step, 16);
        }
    };
    step();
}

function scheduleThumbFlush() {
    if (thumbFlushTimer) return;
    thumbFlushTimer = setTimeout(() => {
        thumbFlushTimer = 0;
        void flushThumbQueue();
    }, 0);
}

async function flushThumbQueue() {
    if (thumbFlushing) return;
    thumbFlushing = true;
    try {
        // 第一次出图前给缓存回填一次机会（最多 250ms），否则存了几百张也等于白存
        if (!thumbCacheLoaded) {
            thumbHydrate();
            try {
                await Promise.race([
                    thumbReady || Promise.resolve(),
                    new Promise((resolve) => setTimeout(resolve, 250)),
                ]);
            } catch (error) { /* ignore */ }
        }
        while (thumbQueue.length) {
            const batch = thumbQueue.splice(0, THUMB_BATCH);
            const need = [];
            batch.forEach((item) => {
                const key = thumbKey(item.file);
                if (thumbDataCache.has(key)) {
                    applyBatch(item.entry, item.file, thumbDataCache.get(key));
                    return;
                }
                if (thumbPending.has(key)) return;
                thumbPending.set(key, 1);
                need.push(item.file);
            });
            if (need.length) {
                const ok = await loadThumbBatch(need);
                need.forEach((name) => thumbPending.delete(thumbKey(name)));
                batch.forEach((item) => {
                    if (!item.entry.isConnected) return;
                    const key = thumbKey(item.file);
                    if (thumbDataCache.has(key)) {
                        // 接口回的就是当前最新图：直接贴（含「确认无预览」的 null）
                        if (item.entry.dataset.lywNoimg === "1") delete item.entry.dataset.lywNoimg;
                        applyBatch(item.entry, item.file, thumbDataCache.get(key));
                    } else if (!ok) {
                        // 批量接口不可用（后端还没热重启之类）：退回逐张 URL，不空着
                        armModelThumb(item.entry, item.file);
                    } else {
                        // 接口正常但没返回这一项：服务端不认这个名字，走单图路由兜底
                        armModelThumb(item.entry, item.file);
                    }
                });
            }
            // 一批贴完让出主线程：下一批几毫秒后再来，别把一百多张 base64 一次压上去
            if (thumbQueue.length) await new Promise((resolve) => setTimeout(resolve, 0));
        }
    } finally {
        thumbFlushing = false;
    }
}
function hydrateBatch() { /* 旧的 thumb_batch 分支已停用，统一走 /malora/lora/thumbs */ }

// 只加载「当前目录 + 屏幕内」的卡片，滚下去再补，别一上来就抓 147 张。
// 取图走批量队列：16 张一轮，一次往返带回整屏的 data URI。
function enqueueThumb(entry, file) {
    const image = entry.querySelector(".lyw-lg-thumb");
    if (!image || image.dataset.armed === "1" || image.dataset.arming === "1") return;
    // 文本模式和图标模式走同一套加载机制（图由 CSS 隐藏、hover 浮层复用同一张），
    // 所以这里不再跳过 text —— 否则 hover 时图还没进缓存，浮层要现等。
    // 非 LoRA（checkpoint / UNet…）：批量接口不认这些名字，
    // 直接挂单图路由（它的 error 分支会退回 model_thumbnail），别去批量里换一堆 null。
    if (!loraCacheMode(entry)) {
        armModelThumb(entry, file);
        return;
    }
    const key = thumbKey(file);
    // 共享缓存（和「添加/替换 LoRA」同一个内存 Map）里有：同步贴，连请求都不用发
    if (thumbDataCache.has(key)) {
        applyBatch(entry, file, thumbDataCache.get(key));
        return;
    }
    if (entry.__lywQueued) return;
    entry.__lywQueued = true;
    image.dataset.arming = "1";
    thumbQueue.push({ entry, file });
    scheduleThumbFlush();
}

const thumbObserver = new IntersectionObserver((records) => {
    records.forEach((record) => {
        if (!record.isIntersecting) return;
        thumbObserver.unobserve(record.target);
        const file = String(record.target.dataset.value || "").trim();
        if (!file) return;
        enqueueThumb(record.target, file);   // 文本 / 图标 / 缩略图三种模式同样懒加载
    });
}, { rootMargin: "220px" });

// 目录级「已经进浏览器缓存」标记。命中后就不再走批量接口，
// 直接给 img 挂 URL —— 浏览器命中 immutable 缓存，等于瞬间出图，
// 这才是「资源管理器那种没有加载感」的效果。目录文件增删、封面换版本都会让标记失效。
const WARM_KEY = "lyw-lg-warm";
let warmStore = null;
let warmSaveTimer = 0;

function loadWarmStore() {
    if (warmStore) return warmStore;
    try {
        const raw = localStorage.getItem(WARM_KEY);
        const data = raw ? JSON.parse(raw) : {};
        warmStore = data && typeof data === "object" ? data : {};
    } catch (error) {
        warmStore = {};
    }
    return warmStore;
}

function sigOf(list) {
    let hash = 0;
    const text = list.join("|");
    for (let i = 0; i < text.length; i += 1) {
        hash = (hash * 31 + text.charCodeAt(i)) % 2147483647;
    }
    return `${list.length}-${hash}`;
}

function markWarm(folder, files) {
    if (!folder || !files || !files.length) return;
    const store = loadWarmStore();
    store[folder] = { sig: sigOf(files), n: files.length };
    if (warmSaveTimer) return;
    warmSaveTimer = setTimeout(() => {
        warmSaveTimer = 0;
        try { localStorage.setItem(WARM_KEY, JSON.stringify(warmStore)); } catch (error) { /* ignore */ }
    }, 500);
}

// 打开菜单的过程中「已挂出来的卡片」会分批变多（67 → 102 这样），
// 严格按签名比对必然对不上，于是每次都走冷路径重新拉图。
// 所以改成「同一个目录 + 数量差不太多」就算热：缓存里有图就够，
// 个别没预取到的卡片走 URL 请求补上，不会再退化成一排黑卡。
function isWarmFolder(folder, files) {
    const value = loadWarmStore()[folder];
    if (!value) return false;
    let storedSig = "";
    let storedN = 0;
    if (typeof value === "string") {
        storedSig = value;
        storedN = parseInt(value.split("-")[0], 10) || 0;
    } else if (typeof value === "object") {
        storedSig = String(value.sig || "");
        storedN = Number(value.n) || 0;
    }
    const sig = sigOf(files);
    if (storedSig === sig) return true;
    if (!storedN || !files.length) return false;
    const ratio = files.length / storedN;
    return ratio >= 0.6 && ratio <= 1.7;
}

// 批量接口只负责「第一次」把图贴出来，同时在后台把这些 URL 逐个塞进浏览器缓存；
// 下次打开同一目录就直接走 URL，缓存命中，没有网络往返也就没有加载感。
const PREFETCH_BATCH = 4;

function prefetchThumbUrls(root, items, sigFiles) {
    const folder = root?.__lywFolder || "";
    if (!folder || !items.length) return;
    // 只有 LoRA 菜单能共用这套批量缓存；checkpoint / UNet 的批量接口永远返回 null，
    // 预取只会白跑请求，所以直接跳过（它们走单图 URL + model_thumbnail）。
    if (root?.dataset.lywThumbCache !== "1") return;
    // 正在搜索时不预取：那时候想看的是筛出来的几张，
    // 把整目录几十张图一次性拉进解码队列反而会卡住输入
    if (root?.querySelector?.(".lyw-lg-filter")?.value?.trim()) return;
    // 同一目录同一批文件不要重复预取：hydrateThumbs 一帧里可能被触发好几次
    const sig = folder + "|" + sigOf(items.map((item) => item.file));
    if (root.__lywPrefetchSig === sig) return;
    root.__lywPrefetchSig = sig;
    let index = 0;
    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        markWarm(folder, sigFiles && sigFiles.length ? sigFiles : items.map((item) => item.file));
    };
    // 预热也走同一套批量接口：拿到的 data URI 会写进内存 + IndexedDB，
    // 和「添加/替换 LoRA」那边共用，滚到哪张都是瞬间出图。
    const names = items
        .map((item) => item.file)
        .filter((file) => file && !thumbDataCache.has(thumbKey(file)));
    const pump = async () => {
        if (finished) return;
        const slice = names.slice(index, index + 8);
        index += 8;
        if (slice.length) {
            try {
                await Promise.race([
                    loadThumbBatch(slice),
                    new Promise((resolve) => setTimeout(resolve, 4000)),
                ]);
            } catch (error) { /* ignore */ }
        }
        if (index >= names.length) {
            setTimeout(finish, 400);
            return;
        }
        setTimeout(pump, 150);
    };
    // 别和首屏抢带宽：菜单揭开后 900ms 再开始啃整目录
    setTimeout(pump, 900);
    // 兜底：别让个别慢图把标记一直拖着
    setTimeout(finish, 6000);
}

// 滚轮自己转。实测：wheel 事件在 document → <html> 之间就被别的插件 stopPropagation 掉了，
// 挂在 .lyw-lg-body 上的监听永远收不到（真实滚轮和合成事件都一样），所以只能挂在 document
// 的捕获阶段（最外层，先于任何人的冒泡拦截），命中菜单卡片区才自己滚。
function bindGalleryWheel() {
    if (window.__lywWheelGlobal) return;
    window.__lywWheelGlobal = true;
    document.addEventListener("wheel", (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const body = target.closest(".lyw-lg-body");
        if (!body) return;
        const max = body.scrollHeight - body.clientHeight;
        if (max <= 0) return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.deltaMode === 0 ? event.deltaY : event.deltaY * 88;
        body.scrollTop = Math.max(0, Math.min(max, body.scrollTop + step));
    }, { capture: true, passive: false });
}

// 卡片区只挂「当前要显示的」那几十张；其余挪到游离容器，不参与布局。
// 一次把整批移动做成一次 DOM 替换，避免逐张 append 触发多轮重排。
// 滚到尾部再建后面那些卡片。scroll 事件是 body 自己发的，不受 wheel 那段拦截影响。
function bindGalleryScroll(root, body) {
    if (!body || body.__lywScrollBound) return;
    body.__lywScrollBound = true;
    body.addEventListener("scroll", () => { growGalleryWindow(root); }, { passive: true });
}

function syncGalleryBody(root, shown) {
    const body = root.querySelector(".lyw-lg-body");
    bindGalleryWheel();
    bindGalleryScroll(root, body);
    bindGalleryPeek(root, body);
    if (!body) return;
    const park = root.__lywPark || (root.__lywPark = document.createElement("div"));
    const current = Array.from(body.children);
    // 常见情况是「往下多挂几张」：头部不动，只在尾部追加入，绝不做整批替换
    if (current.length <= shown.length && current.every((el, index) => el === shown[index])) {
        if (current.length === shown.length) return;
        const fragment = document.createDocumentFragment();
        shown.slice(current.length).forEach((entry) => {
            buildModelCard(entry, entry.dataset.value, root.dataset.lywMode);
            fragment.appendChild(entry);
        });
        body.appendChild(fragment);
        try { scheduleHydrate(root); } catch (error) { /* ignore */ }
        return;
    }
    if (current.length === shown.length && current.every((el, index) => el === shown[index])) return;
    const shownSet = new Set(shown);
    current.forEach((el) => {
        if (!shownSet.has(el)) park.appendChild(el);
    });
    const fragment = document.createDocumentFragment();
    shown.forEach((entry) => {
        buildModelCard(entry, entry.dataset.value, root.dataset.lywMode);
        fragment.appendChild(entry);
    });
    body.replaceChildren(fragment);
    try { scheduleHydrate(root); } catch (error) { /* ignore */ }
}

const VIEW_MARGIN = 220;

// 先把所有位置一次读完，再统一去挂图片地址。
// 边读边写会让浏览器反复重排整页（800 多张卡片的时候一次重排就是几十毫秒，
// 几十张卡读下来能堆到半秒以上，这就是筛选时卡顿的来源）。
function measureEntries(items) {
    return items.map(({ entry, file }) => ({
        entry,
        file: file || String(entry.dataset.value || "").trim(),
        rect: entry.getBoundingClientRect(),
    }));
}

function hydrateThumbs(root) {
    // 文本模式也走和图标模式一样的预取/预热（img 由 CSS 隐藏，hover 浮层复用），
    // 所以这里不再提前 return。
    // 目录签名只用「这一屏所有卡片」来算，不掺「有没有预览图」的结果，
    // 否则第一次探测出的无图项会让签名每次都变，缓存标记永远打不稳。
    const allFiles = [];
    root.querySelectorAll?.('.litemenu-entry[data-lyw-show="1"]').forEach((entry) => {
        const file = String(entry.dataset.value || "").trim();
        if (file) allFiles.push(file);
    });
    if (!allFiles.length) return;
    const folder = root.querySelector('.litemenu-entry[data-lyw-show="1"]')?.dataset.lywFolder || "Root";
    root.__lywFolder = folder;
    const warmed = isWarmFolder(folder, allFiles);
    // 这个标记要在这里就落下去：下面可能因为「所有卡都已经 armed」提前 return，
    // 标记落晚一步，armGalleryReveal 就以为没缓存、直接揭开一排空卡
    if (warmed) root.dataset.lywWarm = "1";

    const wanted = [];
    root.querySelectorAll?.('.litemenu-entry[data-lyw-show="1"]').forEach((entry) => {
        const image = entry.querySelector(".lyw-lg-thumb");
        if (!image || image.dataset.armed === "1" || image.dataset.arming === "1") return;
        const file = String(entry.dataset.value || "").trim();
        if (!file) return;
        if (hasNoPreview(file)) {
            image.remove();
            entry.dataset.lywNoimg = "1";
            return;
        }
        wanted.push({ entry, file, image });
    });
    // 首屏卡片在 addModelGallery 里建卡时就已经贴图（命中缓存直接可见、没命中挂 URL），
    // 所以这里通常没有 wanted；但「目录已热」标记和后台预热仍然要照常落下去。
    const schedulePrefetch = () => {
        setTimeout(() => markWarm(folder, allFiles), 400);
        const prefetch = allFiles.slice(0, 120).map((file) => ({ file }));
        setTimeout(() => {
            try { prefetchThumbUrls(root, prefetch, allFiles); } catch (error) { /* ignore */ }
        }, 900);
    };
    if (!wanted.length) {
        schedulePrefetch();
        return;
    }

    if (warmed) {
        root.dataset.lywWarm = "1";
        // 首屏（已经建出来的这些卡）直接贴图，不走 IntersectionObserver：
        // 内存/IndexedDB 里有的同步贴，没有的进批量队列一次带回。
        const body = root.querySelector(".lyw-lg-body");
        const onStage = new Set(body ? Array.from(body.children) : []);
        wanted.forEach(({ entry, file }) => {
            if (!onStage.has(entry)) {
                thumbObserver.observe(entry);
                return;
            }
            enqueueThumb(entry, file);
        });
        schedulePrefetch();
        return;
    }

    // 缩略图模式与图标模式统一走「添加/替换 LoRA」那套批量 data URI 缓存。
    // 首屏卡片直接入队（一批 16 张，一次往返），视口外的交给 IntersectionObserver。
    const body = root.querySelector(".lyw-lg-body");
    const onStage = new Set(body ? Array.from(body.children) : []);
    wanted.forEach(({ entry, file }) => {
        if (!onStage.has(entry)) {
            thumbObserver.observe(entry);
            return;
        }
        enqueueThumb(entry, file);
    });
    schedulePrefetch();
}

// 版本号后台校正：发现换了封面 / 之前没有现在有了，才换 URL 重下。
function reconcileThumbs(root) {
    const files = [];
    root.querySelectorAll?.('.litemenu-entry[data-lyw-show="1"]').forEach((entry) => {
        const file = String(entry.dataset.value || "").trim();
        if (file) files.push(file);
    });
    if (!files.length) return;
    const known = loadVersionStore();
    fetch(`${API}/model_versions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files }),
    })
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null)
        .then((versions) => {
            if (!versions || typeof versions !== "object") return;
            root.querySelectorAll?.('.litemenu-entry[data-lyw-show="1"]').forEach((entry) => {
                const file = String(entry.dataset.value || "").trim();
                if (!file) return;
                const has = Object.prototype.hasOwnProperty.call(versions, file);
                const version = has ? versions[file] : null;
                if (has && version === null) {
                    rememberVersion(file, null);
                    markNoPreview(file);
                    return;
                }
                if (!version) return;
                const previous = known[file];
                rememberVersion(file, version);
                if (previous && String(previous) === String(version)) return;
                // 三种模式都挂图（文本模式的 img 由 CSS 隐藏、hover 浮层复用），
                // 所以换封面后一律把图补回来，文本模式的 hover 图也不会停留在旧封面。
                const image = entry.querySelector(".lyw-lg-thumb");
                if (!image || entry.dataset.lywNoimg === "1") {
                    restoreEntryThumb(entry, file, version);
                    return;
                }
                // 首次见面：图已经贴出来了，就别为「记一个版本号」再换一次 src
                // （换地址 = 重新解码 = 卡片闪一下）。版本号存着，下次打开直接用。
                if (!previous && image.classList.contains("is-ready")) return;
                restoreEntryThumb(entry, file, version);
            });
        })
        .catch(() => { /* ignore */ });
}

// 卡片的图节点可能已经因为「确认无图」被摘掉了，这里重新挂一张上去。
// 版本号变了 URL 就变，浏览器不会拿旧缓存。
function restoreEntryThumb(entry, file, version) {
    if (!entry) return;
    let image = entry.querySelector(".lyw-lg-thumb");
    if (!image) {
        image = document.createElement("img");
        image.className = "lyw-lg-thumb";
        image.loading = "eager";
        image.decoding = "async";
        image.addEventListener("load", () => settleThumb(image));
        image.addEventListener("error", () => {
            markNoPreview(file);
            entry.dataset.lywNoimg = "1";
            unpendEntry(entry);
            image.remove();
        });
        const label = entry.querySelector(".lyw-lg-label");
        if (label) entry.insertBefore(image, label);
        else entry.appendChild(image);
    }
    delete entry.dataset.lywNoimg;
    thumbForget([thumbKey(file)]);
    image.dataset.armed = "1";
    image.dataset.version = version ? String(version) : "";
    image.dataset.lywSrcMode = "lora";
    const url = thumbUrl(file, version);
    if (image.classList.contains("is-ready")) {
        // 旧图还在：新图预载好再换，中间不留空白帧
        swapThumbSrc(image, url);
        return;
    }
    pendEntry(entry);
    image.dataset.lywRetry = ""; // 重新给的地址，允许再走一次旧路由兜底
    image.src = url;
    settleThumb(image);
}

// 别的界面（基础模型页、LoRA 爬取信息、补封面）更新了封面之后，
// 把画廊这边的会话缓存、记住的版本号一起作废，否则卡片还是旧图或灰块。
function galleryInvalidate(files) {
    const list = (Array.isArray(files) ? files : (files ? [files] : []))
        .map((file) => String(file || "").trim())
        .filter(Boolean);
    const keys = list.map(normalizedModelValue);
    const all = !keys.length;

    previewState.clear();
    const forgotten = [];
    for (const key of Array.from(thumbDataCache.keys())) {
        if (all) { forgotten.push(key); continue; }
        const name = String(key).split("|")[0];
        const tails = keys.map((item) => item.split("/").pop()).filter(Boolean);
        if (keys.some((item) => name === item || name.endsWith("/" + item) || item.endsWith("/" + name))
            || tails.some((tail) => name === tail || name.endsWith("/" + tail))) {
            forgotten.push(key);
        }
    }
    thumbForget(forgotten);
    thumbEpoch += 1;

    const store = loadVersionStore();
    Object.keys(store).forEach((key) => {
        if (all || keys.includes(normalizedModelValue(key))) delete store[key];
    });
    try { localStorage.setItem(VERSION_KEY, JSON.stringify(store)); } catch (error) { /* ignore */ }

    document.querySelectorAll(".litemenu-entry.lyw-lg-entry").forEach((entry) => {
        const file = String(entry.dataset.value || "").trim();
        if (!file) return;
        if (!all && !keys.includes(normalizedModelValue(file))) return;
        // 缓存已作废：重新入队走批量接口，拿回来的就是最新封面
        delete entry.dataset.lywNoimg;
        delete entry.__lywQueued;
        const image = entry.querySelector(".lyw-lg-thumb");
        if (image) {
            delete image.dataset.armed;
            delete image.dataset.arming;
        }
        enqueueThumb(entry, file);
    });
}

window.__lywGalleryInvalidate = galleryInvalidate;

function scheduleHydrate(root) {
    if (!root || root.__lywHydrateFrame) return;
    const run = () => {
        root.__lywHydrateFrame = 0;
        try { hydrateThumbs(root); } catch (error) { /* ignore */ }
        // 图来自批量接口的 data URI（与「添加/替换 LoRA」共用的缓存），
        // 不再做「版本校正后换 URL」：那会把同一张图重设一次 src，就是白闪的来源。
        // 封面更新由 MA 加载器那边调 __lywGalleryInvalidate 通知，缓存作废后重新批量取。
    };
    root.__lywHydrateFrame = requestAnimationFrame(run);
}

function refreshModelEntry(entry, fallback) {
    const file = String(entry.dataset?.value || fallback || "").trim();
    if (!file) return;
    paintModelEntry(entry, file);
    delete entry.dataset.lywNoimg;
    delete entry.__lywQueued;
    const image = entry.querySelector(".lyw-lg-thumb");
    if (image) {
        delete image.dataset.armed;
        delete image.dataset.arming;
    }
    enqueueThumb(entry, file);
}

// 首屏只建这么多张卡片，其余的滚到眼前再建。
// 建一张卡 = 2 个 DOM 节点 + 3 个监听 + 一次文字绘制，146 张一次做完要上百毫秒，
// 而屏幕上的滚动区只有两行高，一开始根本用不到那么多。
const FIRST_PAGE = 32;

// 每页首次建多少张：缩略图网格一屏约 32 张；图标 / 文本是单列，一屏十来行就够了，
// 建多了只是白白多建 DOM（文本模式「变慢」的另一半原因）。
function pageWindow(root, mode) {
    const m = mode || root?.dataset?.lywMode || "thumb";
    return (m === "text" || m === "icon") ? 14 : FIRST_PAGE;
}

function buildModelCard(entry, value, modeHint) {
    if (!entry || entry.__lywBuilt) return;
    const file = String(value || entry.dataset.value || "").trim();
    if (!file) return;
    entry.__lywBuilt = true;
    entry.classList.add("lyw-lg-entry", "lyw-lg-model-entry");
    entry.textContent = "";

    const image = document.createElement("img");
    image.className = "lyw-lg-thumb";
    // 不要 loading="lazy"：外层已经有 IntersectionObserver 做视口懒加载，
    // 再叠一层原生 lazy 会让首屏图白白晚一帧以上（还可能和 pending 互相等）。
    image.loading = "eager";
    image.decoding = "async";
    image.addEventListener("load", () => settleThumb(image));
    image.addEventListener("error", () => {
        // 单图路由（/malora/lora/image）只认 LoRA；碰到 checkpoint 这类值会 404，
        // 这时回退一次旧路由，再失败才判定「没有预览图」
        if (image.dataset.lywSrcMode === "lora" && image.dataset.lywRetry !== "1") {
            image.dataset.lywRetry = "1";
            const stamp = image.dataset.version || undefined;
            image.src = thumbUrl(file, stamp, true);
            return;
        }
        markNoPreview(file);
        entry.dataset.lywNoimg = "1";
        unpendEntry(entry);
        image.remove();
    });

    const label = document.createElement("span");
    label.className = "lyw-lg-label";
    entry.append(image, label);
    // 刚建出来的卡片还没有地址：先隐形占位，等 hydrate 挂上并解码好再露面。
    // 不这样的话，新建卡片会先画一帧灰色空块，下一帧才有图 —— 滚动时那一片闪。
    // 三种模式统一：卡片先 pending，等 img decode 好一起露面。
    // 文本模式的 pending 行不会被 CSS 隐身（只有缩略图/图标模式隐身），
    // 文字立即可见，img 在后台挂着供 hover 浮层复用。
    if (!hasNoPreview(file)) pendEntry(entry);
    paintModelEntry(entry, file);
}

function addModelGallery(root, entries, values) {
    // 建卡/搬卡/清文本的过程也先摘出文档，避免 800 多次 dataset 写入和节点移动
    // 每次都触发样式重算；结束后一次性放回原位。
    const mgParent = root.parentNode;
    const mgNext = root.nextSibling;
    if (mgParent) mgParent.removeChild(root);
    const reattachModel = () => {
        if (!mgParent || root.parentNode === mgParent) return;
        if (mgNext && mgNext.parentNode === mgParent) mgParent.insertBefore(root, mgNext);
        else mgParent.appendChild(root);
    };
    try {
    root.classList.add("lyw-lg-gallery");
    // 视图模式先定下来：工具条按钮的文字、卡片要不要建图都看它。
    // 不支持缩略图的目录（CLIP / VAE / ControlNet…）哪怕没有子目录、走不到工具条那段，
    // 也必须在这里就锁成文本模式。
    root.dataset.lywMode = root.dataset.lywThumbable === "0" ? "text" : (root.dataset.lywMode || loadViewMode("model"));
    if (root.dataset.lywMode === "text") root.__lywText = true;
    // 告诉两个界面翻译插件「这块别翻」：
    // ComfyUI-Chinese-Translation 认 tl-no-translate，Magic-Assistant 认 data-magic-i18n=manual。
    // 不挡住的话，卡片一多它们会对整棵菜单树重跑翻译，输入一个字符就卡一秒。
    root.classList.add("tl-no-translate"); // 已有保护
    root.dataset.magicI18n = "manual";
    const head = ensureHeader(root);
    ensureOwnFilter(root, head);
    // 卡片统一搬进独立的滚动容器：头部留在外面，滚动的只有卡片区
    let body = root.querySelector(".lyw-lg-body");
    if (!body) {
        body = document.createElement("div");
        body.className = "lyw-lg-body";
        root.appendChild(body);
    }
    bindGalleryWheel();
    // 滚到底追加下一批：以前只在 syncGalleryBody 里绑，而首次打开不走那条路径，
    // 结果菜单打开后滚到底不再加载（文本模式尤其明显）。这里建好 body 就绑上。
    bindGalleryScroll(root, body);
    // 悬停浮层在菜单建好这一刻就挂上。原来只在 syncGalleryBody 里绑，
    // 而那个函数只有「滚动加载 / 选中项在后面一页」才会走到 —— 菜单一打开、
    // 选中项本来就在首屏时它根本不跑，文本模式于是完全没有悬停缩略图。
    bindGalleryPeek(root, body);
    // 只把当前目录的卡片放进 DOM，其他目录的挪到一个游离容器里。
    // 800 多张卡片一起进 DOM，首帧布局要几百毫秒，菜单就「要等一下才出来」；
    // 实际一次只看得到一个目录，没必要全挂着。
    const active = root.dataset.lywFolder || "Root";
    // 记住最近打开的目录：下次启动时空闲预热这些目录的缩略图，打开菜单即带图
    try { rememberFolderChoice(active); } catch (error) { /* ignore */ }
    const park = root.__lywPark || (root.__lywPark = document.createElement("div"));
    let kept = 0;
    const __loopT0 = performance.now();
    entries.forEach((entry, index) => {
        const value = values[index];
        if (typeof value !== "string" || !value) return;
        // 搜索靠 dataset.lywKey，这个先算好，省得为了搜索把卡片全建出来
        if (!entry.dataset.lywKey) entry.dataset.lywKey = String(value).toLowerCase();
        const folder = entry.dataset.lywFolder || "Root";
        const inFolder = folder === active || folder.startsWith(active + "/");
        entry.dataset.lywShow = inFolder ? "1" : "0";
        if (inFolder && kept < pageWindow(root)) {
            buildModelCard(entry, value, root.dataset.lywMode);
            // 文本模式复用图标模式那套加载机制：同样挂图（共享缓存 / 单图 URL / 预解码），
            // 只是 img 由 CSS 隐藏、改由 hover 浮层显示。这样 hover 时直接命中同一份图，
            // 也不再有「文本模式特殊分支」带来的 pending 黑底。
            const thumbMode = !hasNoPreview(value);
            if (thumbMode) {
                const key = thumbKey(value);
                if (root.dataset.lywThumbCache === "1" && thumbDataCache.has(key)) {
                    // 共享缓存命中（含弹窗里刚取的图）：先挂 src 让浏览器开始解码，
                    // decode 好才和卡片一起露面（不提前显示深色空卡）。
                    applyBatch(entry, value, thumbDataCache.get(key));
                } else {
                    // 冷项 / 非 LoRA：和「添加/替换 LoRA」弹窗一致，立刻挂单图 URL
                    // （本地 wst，3 天 HTTP 缓存 + ETag）。图到一张显示一张，
                    // 不会出现「菜单先出来、卡片区黑着一块等批量接口」。
                    // 后台 prefetch 再把这一批写进共享缓存，下次打开就是 0 请求。
                    armModelThumb(entry, value);
                }
            }
            body.appendChild(entry);
            kept += 1;
            return;
        }
        park.appendChild(entry);
    });
    root.__lywPerf = root.__lywPerf || {};
    root.__lywPerf.loop = Math.round(performance.now() - __loopT0);
    // 清空「还没建卡」的那些条目的文本。LiteGraph 一次性给 800 多个选项建了文本节点，
    // 别的翻译插件（如 ComfyUI-lyw-Fix 的 lc123-zh-fix）会用 MutationObserver
    // 把这些文本逐条走一遍，同步卡主线程 200~300ms —— 表现就是「菜单出来了、
    // 图要顿一下才出来」。清空后它们没有文本可翻（卡片名字仍由 CSS attr(data-text) 画）。
    const __stripT0 = performance.now();
    entries.forEach((entry) => {
        if (entry.__lywBuilt) return;   // 已建卡的里面有 img/label，不能整棵清掉
        entry.textContent = "";
    });
    root.__lywPerf.strip = Math.round(performance.now() - __stripT0);
    // 文本模式绝不能留 pending 行（pending 是给缩略图等 decode 用的，
    // 文本行一直隐身就是「黑底很久、列表才出来」）。防御性清一遍。
    if (root.dataset.lywMode === "text") {
        body.querySelectorAll(".litemenu-entry[data-lyw-pending='1']").forEach((el) => unpendEntry(el));
    }
    root.__lywEnd = kept;
    scheduleHydrate(root);
    // 预热命中时这里 waiting=0，立即返回、零等待；
    // 没赶上预热就最多等 60ms 让首屏图 decode 好，绝不让用户先看到空的深色卡片区。
    // 文本模式里 <img> 根本不加载（CSS 隐藏），绝不能进这个门，否则每次打开都白等。
    if (root.dataset.lywMode !== "text") armThumbReveal(root);
    } finally {
        reattachModel();
    }
}

function enhanceMenu(root, nodeHint, clickPoint) {
    if (enhanced.has(root) || !root.isConnected) return;
    if (!root.classList?.contains("litecontextmenu")) return;

    // 菜单 DOM 一插进来，别处的 MutationObserver 可能抢先把菜单改造完，
    // 这时候 nodeHint / 点击坐标会丢，从「刚刚那一下点击」里补回来。
    const recent = window.__lywLastClick;
    if ((!nodeHint || !clickPoint) && recent && performance.now() - recent.t < 1500) {
        nodeHint = nodeHint || recent.node || null;
        clickPoint = clickPoint || recent.point || null;
    }

    const entries = Array.from(root.querySelectorAll(".litemenu-entry"))
        .filter((entry) => !entry.classList.contains("separator") && entry.dataset.value !== undefined);
    if (entries.length < 2) return;
    const values = entries.map(entryText);
    const context = currentComboContext(entries, values, nodeHint);
    const modelMenu = isModelMenu(values);
    if (!context && !modelMenu) return;

    const node = context?.node || nodeHint;
    // 多 LoRA 节点：以「鼠标点中的那一行」为准，而不是节点里的第一条
    const preferred = valueOfClickedRow(node, clickPoint);

    enhanced.add(root);
    // 分段计时：localStorage.lyw-lg-perf=1 时，控制台会打出每一段花了多少毫秒
    const __t0 = performance.now();
    const __lap = () => Math.round(performance.now() - __t0);
    root.__lywPerf = {};
    try { root.__lywPerf.enhanceAt = Math.round(performance.now() - (root.__lywT0 || performance.now())); } catch (error) { /* ignore */ }
    // 先定「这个菜单能不能用缩略图模式」，工具条（含模式按钮）在建的时候就要看它
    const imageMenu = !!(context && /^LoadImage/.test(String(context.node.type || context.node.comfyClass || "")));
    root.dataset.lywKind = imageMenu ? "image" : "model";
    if (!imageMenu && modelMenu) {
        root.dataset.lywThumbable = allowThumbMode(context?.widget, node) ? "1" : "0";
        // 只有 LoRA 菜单才用「添加/替换 LoRA」的批量缓存（接口只返回 LoRA 封面）
        root.dataset.lywThumbCache = isLoraMenu(context?.widget, node) ? "1" : "0";
    }
    root.__lywPerf.tabs = __lap();
    // 先记下这份菜单属于哪个节点、哪个 widget：工具条建「刷新」按钮时要判断能不能用，
    // 点下去也要拿它去问 /object_info
    root.__lywComboCtx = {
        node: node || null,
        widget: context?.widget || null,
        preferred: preferred || null,
        isImage: imageMenu,
        isModel: modelMenu,
    };
    addFolderTabs(root, entries, context?.widget || null, node, preferred);
    root.__lywPerf.folder = __lap();
    if (imageMenu) {
        addGallery(root, entries, values, context.node, context.widget);
    } else if (modelMenu) {
        addModelGallery(root, entries, values);
    }
    root.__lywPerf.build = __lap();
    if (localStorage.getItem("lyw-lg-perf") === "1") {
        console.debug("[lyw-gallery] build " + JSON.stringify(root.__lywPerf) + " entries=" + entries.length + " values=" + values.length);
    }

    const refreshSelection = () => {
        try {
            // 卡片区现在只挂当前目录，不能再从 DOM 里收集；用构造时那份完整列表，
            // 否则「选中项在别的目录」时会定位失败、目录 tab 也不会自动切过去
            if (!entries.length) return;
            const freshContext = currentComboContext(entries, values, nodeHint);
            const freshNode = freshContext?.node || nodeHint;
            const freshPreferred = preferred || valueOfClickedRow(freshNode, clickPoint);
            const target = resolveCurrentEntry(entries, freshContext?.widget || null, freshNode, freshPreferred);
            if (!target) return;
            root.__lywSetFolder?.(folderOf(entryText(target)));
            revealSelectedEntry(root, entries, freshContext?.widget || null, freshNode, freshPreferred);
        } catch (error) { /* ignore */ }
    };
    // 菜单显示之前由 enhanceWithoutFlash 统一调一次：那一帧网格已经排好，
    // 滚动定位一次性完成，用户不会看到「先停在别处再跳过去」
    root.__lywFinalize = refreshSelection;
    queueMicrotask(refreshSelection);
    // 只在没选中时静默补一次，不做二次滚动，避免看得见的跳动
    setTimeout(() => {
        if (!root.querySelector(".lyw-lg-selected")) refreshSelection();
    }, 260);
}

function noteLywError(error, tag) {
    try {
        const bag = window.__lywErr = window.__lywErr || [];
        bag.push((tag ? tag + ": " : "") + String(error && error.stack || error).slice(0, 300));
        if (bag.length > 5) bag.splice(0, bag.length - 5);
    } catch (inner) { /* ignore */ }
}

function watchMenus() {
    const noteError = (error) => noteLywError(error, "menu");
    const scan = (node) => {
        if (!(node instanceof HTMLElement)) return;
        if (node.matches?.(".litecontextmenu")) {
            try { enhanceMenu(node); } catch (error) { noteError(error); }
            armGalleryReveal(node);
        }
        node.querySelectorAll?.(".litecontextmenu").forEach((child) => {
            try { enhanceMenu(child); } catch (error) { noteError(error); }
            armGalleryReveal(child);
        });
    };
    new MutationObserver((records) => {
        for (const record of records) {
            for (const node of record.addedNodes) scan(node);
        }
    }).observe(document.documentElement, { childList: true, subtree: true });
}

function patchDomMethod(proto, name) {
    const original = proto[name];
    if (typeof original !== "function" || original.__lywMenuHook) return;
    const patched = function (...args) {
        const result = original.apply(this, args);
        const nodes = name === "insertAdjacentElement" ? [args[1]] : args;
        for (const node of nodes) {
            if (node instanceof HTMLElement && node.matches?.(".litecontextmenu")) {
                try {
                    node.__lywT0 = node.__lywT0 || performance.now();
                    node.__lywAppendAt = Math.round(performance.now() - node.__lywT0);
                } catch (error) { /* ignore */ }
                try { enhanceMenu(node); } catch (error) { noteLywError(error, "dom"); }
                armGalleryReveal(node);
            }
        }
        return result;
    };
    Object.defineProperty(patched, "__lywMenuHook", { value: true });
    proto[name] = patched;
}

function installDomHook() {
    for (const name of ["appendChild", "insertBefore", "replaceChild"]) {
        patchDomMethod(Node.prototype, name);
    }
    for (const name of ["append", "prepend", "insertAdjacentElement"]) {
        patchDomMethod(Element.prototype, name);
    }
}

// 菜单刚创建时浏览器会先按原生样式把 800 多行文字画出来，改造完才变成卡片网格。
// 单靠 visibility:hidden 藏不住：LiteGraph 自己会写回 inline 样式，而且 MutationObserver
// 常常先于 Proxy 钩子改造菜单。所以统一用 opacity:0 藏，等首屏缩略图真正解码好再揭开，
// 让菜单一出现就是「图已经铺满」的样子，不再先给一片深色空卡。
const IMAGE_FILE_RE = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i;

// 这个菜单会不会被改造成图库？null = 条目还没插进来，判断不了。
// 不是图库的菜单（采样器、CLIP 类型、dtype…）一个像素都不用动 —— 以前不分青红皂白
// 先 opacity:0 藏起来，然后干等 360ms 等一个永远不会出现的卡片区，
// 结果就是所有普通菜单都慢半拍才弹出来。
function galleryVerdict(root) {
    if (root.classList?.contains("lyw-lg-gallery")) return true;
    const entries = root.querySelectorAll?.(".litemenu-entry") || [];
    if (!entries.length) return null;
    const values = Array.from(entries)
        .filter((entry) => !entry.classList.contains("separator") && entry.dataset.value !== undefined)
        .map(entryText)
        .filter(Boolean);
    if (!values.length) return null;
    if (isModelMenu(values)) return true;
    const images = values.filter((value) => IMAGE_FILE_RE.test(value.trim())).length;
    return images >= Math.max(1, Math.ceil(values.length * 0.6));
}

// 万一预解码没赶上（刚启动就点开）：最多等 60ms 让首屏图 decode 好再露菜单，
// 避免先给一块空的深色卡片区。预热命中时 waiting=0，直接返回、零等待。
function armThumbReveal(root) {
    if (!root) return;
    const body = root.querySelector(".lyw-lg-body");
    if (!body) return;
    const countWaiting = () => {
        let waiting = 0;
        body.querySelectorAll(".lyw-lg-entry").forEach((entry) => {
            if (entry.dataset.lywNoimg === "1") return;
            const image = entry.querySelector(".lyw-lg-thumb");
            if (!image || image.classList.contains("is-ready")) return;
            waiting += 1;
        });
        return waiting;
    };
    if (!countWaiting()) return;   // 预解码命中：一帧都不用等
    root.__lywWaitThumbs = true;
    try { root.style.visibility = "hidden"; } catch (error) { /* ignore */ }
    let done = false;
    const finish = () => {
        if (done) return;
        done = true;
        root.__lywWaitThumbs = false;
        try { root.style.visibility = ""; } catch (error) { /* ignore */ }
        try { root.__lywShow?.(); } catch (error) { /* ignore */ }
    };
    const started = performance.now();
    const check = () => {
        if (done) return;
        if (!countWaiting() || performance.now() - started >= 60) { finish(); return; }
        requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
    setTimeout(finish, 120);
}

function armGalleryReveal(root) {
    if (!root) return;
    if (root.__lywRevealArmed) return;
    // 普通菜单：直接放行，不藏、不轮询
    if (galleryVerdict(root) === false) return;
    root.__lywRevealArmed = true;
    // 菜单高度别乱收：把上限压小时，卡片区（四行 366px）会被一起压扁，
    // 打开那一瞬就能看到卡片整片挪位。只有在真的放不下时才收。
    const fitHeight = () => {
        try {
            const rect = root.getBoundingClientRect();
            const avail = window.innerHeight - rect.top - 14;
            if (avail < 520) root.style.setProperty("max-height", Math.max(320, avail) + "px", "important");
        } catch (error) { /* ignore */ }
    };
    // 打开就能直接打字：焦点落在自己的筛选框
    const focusFilter = () => {
        const input = root.querySelector(".lyw-lg-filter");
        if (!input || !input.isConnected) return;
        try { input.focus({ preventScroll: true }); } catch (error) { /* ignore */ }
    };
    const show = () => {
        // 首屏图还在补解码（极少数未预热的情况）：等 armThumbReveal 调回来
        if (root.__lywWaitThumbs) return;
        // 文本模式：卡片行还没建好就绝不揭开，否则会先看到一块纯黑的空 body。
        // 文本行也不该 pending（pending 是给缩略图等 decode 的），一并清掉；
        // 如果 body 还是空的，直接用 __lywAll 现渲染首屏，保证揭开时列表已经在了。
        if (root.dataset.lywMode === "text") {
            const body = root.querySelector(".lyw-lg-body");
            if (body) {
                body.querySelectorAll(".litemenu-entry[data-lyw-pending='1']").forEach((el) => unpendEntry(el));
                if (!body.children.length) {
                    try {
                        const all = root.__lywAll || [];
                        if (all.length) {
                            root.__lywEnd = Math.max(root.__lywEnd || 0, pageWindow(root));
                            syncGalleryBody(root, all.slice(0, root.__lywEnd));
                            body.querySelectorAll(".litemenu-entry[data-lyw-pending='1']").forEach((el) => unpendEntry(el));
                        }
                    } catch (error) { /* ignore */ }
                }
            }
            if (body && !body.children.length) {
                const started = root.__lywTextWaitAt || (root.__lywTextWaitAt = performance.now());
                if (performance.now() - started < 120) {
                    if (!root.__lywTextRetry) {
                        root.__lywTextRetry = setTimeout(() => {
                            root.__lywTextRetry = 0;
                            try { show(); } catch (error) { /* ignore */ }
                        }, 24);
                    }
                    return;
                }
            }
        }
        root.__lywTextWaitAt = 0;
        try { root.style.opacity = ""; root.style.visibility = ""; } catch (error) { /* ignore */ }
        fitHeight();
        // LiteGraph 收尾时可能又把焦点挪走，补一枪
        setTimeout(focusFilter, 90);
        try {
            // 只记第一次揭开：520ms 那个兜底 timer 还会再调一次 show()，
            // 以前它会把真实的 20ms 覆盖成 520ms，看起来像「每次都慢半秒」
            if (root.__lywShownAt == null) {
                const cost = Math.round(performance.now() - (root.__lywT0 || performance.now()));
                root.__lywShownAt = cost;
                window.__lywOpenMs = cost;
                window.__lywOpenLog = (window.__lywOpenLog || []).concat(cost).slice(-20);
                try {
                    window.__lywMenuTiming = Object.assign(window.__lywMenuTiming || {}, {
                        shown: cost,
                        clickToShow: Math.round(performance.now() - (window.__lywLastClick?.t || performance.now())),
                    });
                } catch (error) { /* ignore */ }
                if (localStorage.getItem("lyw-lg-perf") === "1") console.debug("[lyw-gallery] open " + cost + "ms " + JSON.stringify(root.__lywPerf || {}));
            }
        } catch (error) { /* ignore */ }
    };
    // 首屏图就绪后由 armThumbReveal 主动调它（除了清样式，还要做 fitHeight/聚焦）
    root.__lywShow = show;
    const tick = (attempt) => {
        const body = root.querySelector(".lyw-lg-body");
        if (!body) {
            // 条目插进来了、但压根不是图库（采样器 / CLIP 类型这类长菜单）：立刻揭开
            if (root.querySelector(".litemenu-entry") && galleryVerdict(root) === false) {
                show();
                return;
            }
            // 菜单还是一条原生列表、卡片区还没建好：最多等 5 × 25ms ≈ 125ms
            if ((attempt || 0) < 5) setTimeout(() => tick((attempt || 0) + 1), 25);
            else show();
            return;
        }
        fitHeight();
        focusFilter();
        // 先把「滚到选中项」这一步做掉再揭：否则用户先看到顶部那一排，
        // 下一帧才整片跳到选中位置，就是肉眼可见的重排
        if (!root.__lywFinalizedOnce) {
            root.__lywFinalizedOnce = true;
            try { root.__lywFinalize?.(); } catch (error) { /* ignore */ }
        }
        // 不"等首屏图都解码好才显示"：卡片在建立时就已经贴了图，
        // 谁解码好谁露面（pending），菜单本身立刻弹出来 —— 和「添加/替换 LoRA」一致。
        try { hydrateThumbs(root); } catch (error) { /* ignore */ }
        show();
    };
    // 只等一帧，让浏览器先把网格排出来，别白等两帧
    requestAnimationFrame(() => tick(0));
    // 万一帧被浏览器节流（窗口在后台），rAF 可能一直不来，兜底也要揭开
    setTimeout(show, 520);
}

function enhanceWithoutFlash(root, nodeHint, clickPoint) {
    if (!root) return;
    if (!root.__lywT0) {
        try { root.__lywT0 = performance.now(); } catch (error) { /* ignore */ }
    }
    const reveal = () => {
        try { root.__lywFinalize?.(); } catch (error) { /* ignore */ }
        armGalleryReveal(root);
        // 判成「不是图库」时 armGalleryReveal 会直接放行、不会再调 show()：
        // 这里把之前为防闪而压下的透明度还回去，否则菜单会一直透明看不见
        if (!root.__lywRevealArmed) {
            try { root.style.opacity = ""; root.style.visibility = ""; } catch (error) { /* ignore */ }
        }
    };
    // 不藏菜单：改造发生在插入 DOM 的同一个任务里，浏览器还没画，不会先露出原生列表；
    // 先 opacity:0 再等图，等于给每次打开白加几十到几百毫秒。
    if (enhanced.has(root) || root.classList?.contains("lyw-lg-gallery")) {
        // 可能已经被别处的 MutationObserver 抢先改造过，这里补上最后一帧的定位
        requestAnimationFrame(reveal);
        return;
    }
    let done = false;
    const run = () => {
        if (done) return;
        if (!root.isConnected) return;
        done = true;
        try { enhanceMenu(root, nodeHint, clickPoint); } catch (error) { noteLywError(error, "flash"); }
        // 等这一帧把网格排好、滚到选中项之后再显示菜单，
        // 否则会先看到「停在别的目录/顶部」，过一会儿才跳过去。
        requestAnimationFrame(reveal);
    };

    run();
    if (!done) {
        requestAnimationFrame(reveal);
        setTimeout(run, 50);
    }
}

function installMenuHook() {
    const ctor = window.LiteGraph?.ContextMenu;
    if (typeof ctor !== "function" || ctor.__lywGalleryHooked) return;
    const hooked = new Proxy(ctor, {
        construct(target, args, newTarget) {
            const __t0 = performance.now();
            const event = args?.[1]?.event;
            const nodeHint = nodeFromEvent(event);
            const clickPoint = canvasPointFromEvent(event);
            try { window.__lywLastClick = { node: nodeHint, point: clickPoint, t: performance.now() }; } catch (error) { /* ignore */ }
            const menu = Reflect.construct(target, args, newTarget);
            // 记住「最后一次纯字符串列表菜单」的构造参数（values + options + 实例）：
            // 点「刷新」时按同一套参数原地重开菜单，位置与回调都不用重写
            try {
                const listValues = Array.isArray(args?.[0]) ? args[0] : null;
                if (listValues && listValues.length > 1 && listValues.every((value) => typeof value === "string")) {
                    window.__lywLastListMenu = {
                        values: listValues.slice(),
                        options: args?.[1] || null,
                        instance: menu,
                        at: performance.now(),
                    };
                }
            } catch (error) { /* ignore */ }
            const __t1 = performance.now();
            enhanceWithoutFlash(menu?.root, nodeHint, clickPoint);
            const __t2 = performance.now();
            try {
                window.__lywMenuTiming = {
                    values: Array.isArray(args?.[0]) ? args[0].length : null,
                    construct: Math.round(__t1 - __t0),   // LiteGraph 原生建 800+ 条目
                    enhance: Math.round(__t2 - __t1),     // 画廊改造成卡片
                    total: Math.round(__t2 - __t0),
                };
            } catch (error) { /* ignore */ }
            return menu;
        },
        apply(target, _thisArg, args) {
            const __t0 = performance.now();
            const event = args?.[1]?.event;
            const nodeHint = nodeFromEvent(event);
            const clickPoint = canvasPointFromEvent(event);
            try { window.__lywLastClick = { node: nodeHint, point: clickPoint, t: performance.now() }; } catch (error) { /* ignore */ }
            const menu = Reflect.construct(target, args);
            try {
                const listValues = Array.isArray(args?.[0]) ? args[0] : null;
                if (listValues && listValues.length > 1 && listValues.every((value) => typeof value === "string")) {
                    window.__lywLastListMenu = {
                        values: listValues.slice(),
                        options: args?.[1] || null,
                        instance: menu,
                        at: performance.now(),
                    };
                }
            } catch (error) { /* ignore */ }
            const __t1 = performance.now();
            enhanceWithoutFlash(menu?.root, nodeHint, clickPoint);
            const __t2 = performance.now();
            try {
                window.__lywMenuTiming = {
                    values: Array.isArray(args?.[0]) ? args[0].length : null,
                    construct: Math.round(__t1 - __t0),
                    enhance: Math.round(__t2 - __t1),
                    total: Math.round(__t2 - __t0),
                };
            } catch (error) { /* ignore */ }
            return menu;
        },
    });
    Object.defineProperty(hooked, "__lywGalleryHooked", { value: true });
    window.LiteGraph.ContextMenu = hooked;
}

// 画廊开关：插件「设置 → 启用画廊」写入 localStorage。
// 关闭时完全不安装 DOM hook，回落到 ComfyUI 原生的 LoRA 选择弹窗。
function mplGalleryEnabledLocal() {
    try {
        const value = localStorage.getItem("MA_GALLERY_ENABLED");
        return value === null ? true : value === "1";
    } catch (error) {
        return true;
    }
}

app.registerExtension({
    name: "Comfy.lyw.MAImageGallery",
    init() {
        window.__lywBuildTag = "gallery-2026-12-13-refresh2";
        const enabled = mplGalleryEnabledLocal();
        // 版本标记最先打：只要这个模块加载成功就一定能看到，
        // 后面任何一步出错或画廊被设置关掉都不影响这一行。
        // 注意这是**浏览器**控制台（F12 → Console），不是 ComfyUI 的后台窗口。
        try {
            document.documentElement.dataset.lywGalleryBuild = window.__lywBuildTag;
            console.info("%c[lyw-gallery] " + window.__lywBuildTag + "  gallery=" + (enabled ? "on" : "off"),
                "color:#6c8cff;font-weight:600");
        } catch (error) { /* ignore */ }
        if (!enabled) return;
        injectStyles();
        installDomHook();
        installMenuHook();
        watchMenus();
        // 「添加/替换 LoRA」那边新缓存进来一批（空闲预热 / 批量取图）时，
        // 空闲时把它们也解码好，画廊下次打开同样即时出图。
        try {
            let predecodeTimer = 0;
            window.addEventListener("mpl-thumbs-updated", () => {
                if (predecodeTimer) return;
                predecodeTimer = setTimeout(() => {
                    predecodeTimer = 0;
                    try { predecodeRecentFolders(); } catch (error) { /* ignore */ }
                }, 800);
            });
        } catch (error) { /* ignore */ }
        // 先把「添加/替换 LoRA」那份 IndexedDB 缓存回填进内存，第一次打开菜单就能直接命中
        try {
            thumbHydrate()
                .then(() => {
                    // 尽早解码一批；工作流节点/MA 空闲预热可能晚一点，再补两次
                    const warm = () => { try { predecodeRecentFolders(); } catch (error) { /* ignore */ } };
                    setTimeout(warm, 100);
                    setTimeout(warm, 1200);
                    setTimeout(warm, 4000);
                })
                .catch(() => { /* ignore */ });
        } catch (error) { /* ignore */ }
    },
    setup() {
        if (!mplGalleryEnabledLocal()) return;
        installDomHook();
        installMenuHook();
        setTimeout(() => {
            if (!mplGalleryEnabledLocal()) return;
            installDomHook();
            installMenuHook();
        }, 1200);
    },
});













