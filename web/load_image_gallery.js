import { app } from "../../scripts/app.js";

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
/* 这批图已经在浏览器缓存里：不淡入，直接显示，像资源管理器那样「一打开就有」 */
.litecontextmenu.lyw-lg-gallery[data-lyw-warm="1"] .lyw-lg-thumb{
  opacity:1;
  transition:none;
}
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
  padding:3px 4px 4px;
  color:#fff;
  background:linear-gradient(transparent,rgba(0,0,0,.5) 26%,rgba(0,0,0,.94));
  font-size:10px;
  line-height:1.25;
  pointer-events:none;
  max-height:3.6em;
  overflow:hidden;
  word-break:break-word;
}
/* 文字走伪元素渲染：DOM 里没有文本节点，其它插件给模型名插「📂 子目录」的
   改动就落不到卡片上，名字永远是干净的 lora 名 */
.lyw-lg-label::after{
  content:attr(data-text);
  display:-webkit-box;
  -webkit-box-orient:vertical;
  -webkit-line-clamp:2;
  overflow:hidden;
  text-overflow:ellipsis;
  max-height:2.5em;
}
/* 选中态：亮绿粗边。用 border 而不是 outline —— 卡片是 overflow:hidden + 圆角，
   outline 会被圆角裁掉大半，border 属于元素自身、一定整条可见。
   缩略图卡片保留 4px；文本模式行高只有 30px，4px 一圈像被框死，单独降到 2px */
.litecontextmenu .litemenu-entry.lyw-lg-selected{
  border:4px solid #33f0c8!important;
  box-sizing:border-box!important;
  border-radius:8px!important;
  outline:none!important;
  box-shadow:none!important;
  background:transparent!important;
  z-index:2;
}
.litecontextmenu.lyw-lg-gallery[data-lyw-mode="text"] .litemenu-entry.lyw-lg-selected{
  border-width:2px!important;
  border-style:solid!important;
  border-color:#33f0c8!important;
}
.litecontextmenu .litemenu-entry.lyw-lg-selected .lyw-lg-label{
  background:none!important;
  text-shadow:0 1px 3px rgba(0,0,0,.95);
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
    const cols = Math.max(1, Math.floor((body.clientWidth + 4) / CARD_STEP));
    root.__lywEnd = Math.min(all.length, (root.__lywEnd || 0) + cols * 5);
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
        try { target.scrollIntoView({ block: "center", inline: "nearest" }); } catch (error) { /* ignore */ }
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
    input.placeholder = "筛选…";
    input.spellcheck = false;
    input.autocomplete = "off";
    const row = head.querySelector(".lyw-lg-toprow");
    if (row) row.insertBefore(input, row.firstChild);
    else head.insertBefore(input, head.querySelector(".lyw-lg-tabs") || null);
    root.__lywFilter = input;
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
        document.body.appendChild(peek);
    }
    peek.__lywEntry = entry;
    peek.__lywRoot = menuRoot || entry.closest(".litecontextmenu") || entry.parentNode;
    const store = loadVersionStore();
    const version = store[file] ? String(store[file]) : undefined;
    const url = thumbUrl(file, version);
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
    [["name", "按名称"], ["mtime", "按修改时间"]].forEach(([value, label]) => {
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
        order.textContent = (root.__lywSort || loadSortConfig()).desc ? "↓ 倒序" : "↑ 正序";
    };
    paintOrder();

    const mode = document.createElement("button");
    mode.type = "button";
    mode.className = "lyw-lg-mode";
    const paintMode = () => {
        mode.textContent = root.dataset.lywMode === "text" ? "文本模式" : "缩略图模式";
    };
    paintMode();
    // 这类目录只有文本模式，按钮留着只会点出一墙灰块
    if (root.dataset.lywThumbable === "0") mode.style.display = "none";

    const restart = () => {
        const body = root.querySelector(".lyw-lg-body");
        if (body) body.scrollTop = 0;
        root.__lywEnd = FIRST_PAGE;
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
    mode.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        setViewMode(root, root.dataset.lywMode === "text" ? "thumb" : "text");
        paintMode();
    });

    tools.append(sort, order, mode);
    row.appendChild(tools);
    return tools;
}

function setViewMode(root, mode) {
    // 固定文本模式的目录：任何入口（按钮、残留快捷键）都不许切到缩略图
    if (root.dataset.lywThumbable === "0") return;
    const next = mode === "text" ? "text" : "thumb";
    root.dataset.lywMode = next;
    saveViewMode(next);
    hidePeek();
    const body = root.querySelector(".lyw-lg-body");
    if (body) body.scrollTop = 0;
    root.__lywEnd = FIRST_PAGE;
    if (next === "text") {
        // 文本模式连解码都不要：DOM 里的 img 交给 CSS display:none 藏掉。
        // 别去 removeAttribute("src")——之前就是这么做的，切回来图全变成破图：
        // armed 标记还在、src 却是空的，hydrate 一看 armed=1 直接跳过，永远补不上。
        root.__lywText = true;
    } else {
        root.__lywText = false;
        // 兜底：确实没有 src 的卡片把 armed/arming 清掉，让 hydrate 重新挂一次
        root.querySelectorAll(".lyw-lg-thumb").forEach((img) => {
            if (img.getAttribute("src")) return;
            try { delete img.dataset.armed; delete img.dataset.arming; } catch (error) { /* ignore */ }
        });
        try { scheduleHydrate(root); } catch (error) { /* ignore */ }
    }
    try { root.__lywApplyLater?.(); } catch (error) { /* ignore */ }
    setTimeout(() => { try { root.__lywRevealSel?.(); } catch (error) { /* ignore */ } }, 90);
}

function addFolderTabs(root, entries, widget, node, preferred) {
    const tree = { name: "Root", path: "Root", children: new Map() };
    let hasFolders = false;
    entries.forEach((entry) => {
        const folder = folderOf(entryText(entry));
        entry.dataset.lywFolder = folder;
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
    if (!hasFolders) return;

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
        let limit = Math.min(inFolder.length, Math.max(FIRST_PAGE, root.__lywEnd || 0));
        if (term) {
            // 搜索命中的卡片可能排在第 100 位，得挂到它那儿才看得见；
            // 没命中的卡片由 data-lyw-show=0 的 CSS 隐藏，不额外占位置
            let lastHit = -1;
            inFolder.forEach((entry, index) => {
                if (entry.dataset.lywShow === "1") lastHit = index;
            });
            limit = Math.min(inFolder.length, Math.max(FIRST_PAGE, lastHit + 1));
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
        root.__lywEnd = FIRST_PAGE;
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
    setFolder(activeFolder);
    revealSelectedEntry(root, entries, widget, node, preferred);
    // 切排序 / 切模式之后卡片被重排过，选中项可能被 park 到文档外，
    // 这里留个重新定位的钩子，重排完再跑一次，保证高亮和滚动都还在
    root.__lywRevealSel = () => {
        try { revealSelectedEntry(root, entries, widget, node, preferred); } catch (error) { /* ignore */ }
    };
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
        remove.title = "删除此图片";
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

function thumbUrl(file, version) {
    // 宽度写进 URL：wst 从 96 提到 200 后，旧 URL 在浏览器里是 immutable 缓存，
    // 不换 URL 就永远拿不到新的 200 宽图（后端忽略 w，只按 THUMB_WIDTH 出图）。
    const base = `${API}/model_thumbnail?file=${encodeURIComponent(file)}&w=${THUMB_WIDTH}`;
    return version ? `${base}&v=${encodeURIComponent(version)}` : base;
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
        if (saved === "thumb" || saved === "text") return saved;
    } catch (error) { /* ignore */ }
    return kind === "image" ? "thumb" : "text";
}

function saveViewMode(mode) {
    try { localStorage.setItem(MODE_KEY, mode === "text" ? "text" : "thumb"); } catch (error) { /* ignore */ }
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
    const image = entry.querySelector(".lyw-lg-thumb");
    if (!image || image.dataset.armed === "1") return;
    if (hasNoPreview(file)) {
        image.remove();
        entry.dataset.lywNoimg = "1";
        return;
    }
    image.dataset.armed = "1";
    // 还不知道版本号时（以前没图 / 刚换封面），URL 带上本次会话的时间戳：
    // 否则浏览器会把当年那个 404 或旧图一直当成有效缓存，封面补上了也还是灰块。
    const stamp = version || ("s" + thumbSession + "-" + thumbEpoch);
    image.dataset.version = version ? String(version) : "";
    image.src = thumbUrl(file, stamp);
    settleThumb(image);
}
const thumbSession = Date.now();
let thumbEpoch = 0;

// 等像素真正解码好再显示：decoding=async 时 load 事件先到、位图还没就绪，
// 那一帧画出来是空的，接着又出现图 —— 就是打开菜单时看到的那下闪。
function settleThumb(image) {
    if (!image) return;
    const done = () => {
        try { image.classList.add("is-ready"); } catch (error) { /* ignore */ }
    };
    if (image.complete && image.naturalWidth) {
        done();
        return;
    }
    if (typeof image.decode === "function") {
        image.decode().then(done).catch(done);
        return;
    }
    image.addEventListener("load", done, { once: true });
}

// 先把图挂上（本地记住的版本优先，URL 能和浏览器缓存对上就是零下载），
// 版本号的后台校正不挡路：变了才换 URL 重下。
// 会话内再加一层 data URI 缓存：同一目录来回切，连请求都不用发。
const thumbDataCache = new Map(); // file -> dataURI | null(无预览)
const BATCH_MIN = 8;
const BATCH_MAX = 16;

function applyBatch(entry, file, dataUri) {
    const image = entry.querySelector(".lyw-lg-thumb");
    if (!image) return;
    if (!dataUri) {
        thumbDataCache.set(file, null);
        if (!image.classList.contains("is-ready")) {
            image.remove();
            entry.dataset.lywNoimg = "1";
        }
        return;
    }
    // 这张图已经挂过地址了：绝不再换 src。
    // 换一次 src 浏览器就要丢掉旧帧重新解码，卡片会闪一下（打开菜单时那一下就是这么来的）。
    // 不等 is-ready 再判：图还在下载途中换地址，白闪只会更明显。
    if (image.dataset.armed === "1") {
        thumbDataCache.set(file, dataUri);
        return;
    }
    thumbDataCache.set(file, dataUri);
    image.dataset.armed = "1";
    image.src = dataUri;
    settleThumb(image);
}

function hydrateBatch(wanted) {
    const missing = [];
    const remain = wanted.filter(({ entry, file }) => {
        if (!thumbDataCache.has(file)) return true;
        applyBatch(entry, file, thumbDataCache.get(file));
        return false;
    });
    if (!remain.length) return;
    // 一次最多要 16 张 data URI：再多的话把 base64 一次性塞进 80 个 img 里解码，
    // 主线程会卡住好几百毫秒。剩下的排到下一批，一批一批来。
    // 不能「先给它们挂 URL、回头再换 base64」—— 同一张图被换两次 src 就会闪。
    const batch = remain.slice(0, BATCH_MAX);
    const rest = remain.slice(BATCH_MAX);
    // 先标记「这批已经在取图了」：hydrateThumbs 可能在同一帧里被触发第二次，
    // 不标记的话同一张图会进两个请求、回来被设两次 src，卡片就会闪
    batch.forEach(({ entry }) => {
        const image = entry.querySelector(".lyw-lg-thumb");
        if (image) image.dataset.arming = "1";
    });
    const done = (item) => {
        const image = item.entry.querySelector(".lyw-lg-thumb");
        if (image) delete image.dataset.arming;
    };
    batch.forEach(({ file }) => missing.push(file));
    fetch(`${API}/thumb_batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files: missing }),
    })
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null)
        .then((result) => {
            if (!result || typeof result !== "object") {
                // 批量失败就退回逐张 URL，不让卡片空着
                batch.forEach((item) => {
                    done(item);
                    armModelThumb(item.entry, item.file, undefined);
                });
            } else {
                batch.forEach((item) => {
                    done(item);
                    const has = Object.prototype.hasOwnProperty.call(result, item.file);
                    if (!has) {
                        armModelThumb(item.entry, item.file, undefined);
                        return;
                    }
                    applyBatch(item.entry, item.file, result[item.file]);
                });
            }
            if (rest.length) hydrateBatch(rest);
        })
        .catch(() => {
            batch.forEach((item) => {
                done(item);
                armModelThumb(item.entry, item.file, undefined);
            });
            if (rest.length) hydrateBatch(rest);
        });
}

// 先把图挂上：数量少走单张 URL（能吃到浏览器永久缓存），
// 数量多走一次批量接口（避开 6 并发排队）。
// 另外只加载「当前目录 + 屏幕内」的卡片，滚下去再补，别一上来就抓 147 张。
let thumbQueue = [];
let thumbFlushTimer = 0;

function enqueueThumb(entry, file) {
    const image = entry.querySelector(".lyw-lg-thumb");
    if (!image || image.dataset.armed === "1" || image.dataset.arming === "1") return;
    if (entry.closest?.(".lyw-lg-gallery")?.dataset.lywMode === "text") return;
    thumbQueue.push({ entry, file });
    if (thumbFlushTimer) return;
    thumbFlushTimer = setTimeout(() => {
        thumbFlushTimer = 0;
        const items = thumbQueue.splice(0);
        if (items.length) hydrateBatch(items);
    }, 60);
}

const thumbObserver = new IntersectionObserver((records) => {
    records.forEach((record) => {
        if (!record.isIntersecting) return;
        thumbObserver.unobserve(record.target);
        const file = String(record.target.dataset.value || "").trim();
        if (!file) return;
        const gallery = record.target.closest?.(".lyw-lg-gallery");
        if (gallery?.dataset.lywMode === "text") return;   // 文本模式零图片请求
        if (gallery?.dataset.lywWarm === "1") {
            // 这一目录的图已经在浏览器缓存里：直接挂地址，命中缓存，零等待
            armModelThumb(record.target, file, loadVersionStore()[file] || undefined);
        } else {
            enqueueThumb(record.target, file);
        }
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
    // 正在搜索时不预取：那时候想看的是筛出来的几张，
    // 把整目录几十张图一次性拉进解码队列反而会卡住输入
    if (root?.querySelector?.(".lyw-lg-filter")?.value?.trim()) return;
    // 同一目录同一批文件不要重复预取：hydrateThumbs 一帧里可能被触发好几次
    const sig = folder + "|" + sigOf(items.map((item) => item.file));
    if (root.__lywPrefetchSig === sig) return;
    root.__lywPrefetchSig = sig;
    const store = loadVersionStore();
    let index = 0;
    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        markWarm(folder, sigFiles && sigFiles.length ? sigFiles : items.map((item) => item.file));
    };
    const preloadOne = ({ file }) => {
        if (store[file] === 0) return;
        const probe = new Image();
        probe.decoding = "async";
        probe.src = thumbUrl(file, store[file] ? String(store[file]) : undefined);
    };
    // 分批塞，别一次 80 张图挤在同一帧里解码
    const pump = () => {
        if (finished) return;
        const slice = items.slice(index, index + PREFETCH_BATCH);
        index += PREFETCH_BATCH;
        slice.forEach(preloadOne);
        if (index >= items.length) {
            setTimeout(finish, 400);
            return;
        }
        setTimeout(pump, 150);
    };
    // 别和首屏抢带宽：菜单揭开后 900ms 再开始啃整目录，否则首屏 ready 会被拖慢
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
            buildModelCard(entry, entry.dataset.value);
            fragment.appendChild(entry);
        });
        body.appendChild(fragment);
        return;
    }
    if (current.length === shown.length && current.every((el, index) => el === shown[index])) return;
    const shownSet = new Set(shown);
    current.forEach((el) => {
        if (!shownSet.has(el)) park.appendChild(el);
    });
    const fragment = document.createDocumentFragment();
    shown.forEach((entry) => {
        buildModelCard(entry, entry.dataset.value);
        fragment.appendChild(entry);
    });
    body.replaceChildren(fragment);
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
    if (root.dataset?.lywMode === "text") return;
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
    if (!wanted.length) return;

    if (warmed) {
        root.dataset.lywWarm = "1";
        // 首屏（已经建出来的这些卡）同步挂图，不走 IntersectionObserver：
        // observer 的回调要等下一帧甚至更晚，菜单揭开的瞬间就是一排空卡 ——
        // 用户看到的「黑一下」。这些地址都命中 immutable 缓存，同步挂上只要几毫秒。
        // 视口外的卡片仍旧懒挂（800 多张一次读完布局会白等半秒）。
        const body = root.querySelector(".lyw-lg-body");
        const onStage = new Set(body ? Array.from(body.children) : []);
        const store = loadVersionStore();
        wanted.forEach(({ entry, file }) => {
            if (!onStage.has(entry)) {
                thumbObserver.observe(entry);
                return;
            }
            if (thumbDataCache.has(file)) {
                applyBatch(entry, file, thumbDataCache.get(file));
                return;
            }
            armModelThumb(entry, file, store[file] || undefined);
        });
        return;
    }

    if (wanted.length < BATCH_MIN) {
        wanted.forEach(({ entry, file }) => armModelThumb(entry, file, undefined));
        prefetchThumbUrls(root, wanted, allFiles);
        // 少量卡片直接挂 URL 就算热了：下次打开不该再走批量接口
        setTimeout(() => markWarm(folder, allFiles), 400);
        return;
    }

    root.__lywBatched = true;
    wanted.forEach(({ entry }) => thumbObserver.observe(entry));
    // 首屏这批贴出来就算「目录已热」，不要等整目录几十张预取完
    //（那要好几百毫秒，用户往往在这之前就关掉菜单再开一次，于是又走慢路径）
    setTimeout(() => markWarm(folder, allFiles), 500);
    // 首屏这批贴出来之后，把整个目录的 URL 预取进浏览器缓存，
    // 下次进来就是「打开即显示」
    setTimeout(() => prefetchThumbUrls(root, wanted, allFiles), 300);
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
                // 文本模式：只把版本号记下来（悬停浮层要用），不往行里挂图
                if (root.dataset.lywMode === "text") return;
                // 之前没记住版本（第一次见到 / 缓存被清过），或者卡片还挂着「无图」占位，
                // 都要把图补回来 —— 否则刚给这个模型补了封面，菜单里还是一块灰。
                const image = entry.querySelector(".lyw-lg-thumb");
                if (!image || entry.dataset.lywNoimg === "1") {
                    restoreEntryThumb(entry, file, version);
                    return;
                }
                thumbDataCache.delete(file);
                image.classList.remove("is-ready");
                image.src = thumbUrl(file, version);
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
        image.loading = "lazy";
        image.decoding = "async";
        image.addEventListener("load", () => image.classList.add("is-ready"));
        image.addEventListener("error", () => {
            markNoPreview(file);
            entry.dataset.lywNoimg = "1";
            image.remove();
        });
        const label = entry.querySelector(".lyw-lg-label");
        if (label) entry.insertBefore(image, label);
        else entry.appendChild(image);
    }
    delete entry.dataset.lywNoimg;
    thumbDataCache.delete(file);
    image.classList.remove("is-ready");
    image.dataset.armed = "1";
    image.dataset.version = version ? String(version) : "";
    image.src = thumbUrl(file, version);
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
    thumbDataCache.clear();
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
        // 先用时间戳当版本强行换个 URL 把最新图拉下来，真实的版本号随后由 reconcile 写回
        restoreEntryThumb(entry, file, "r" + Date.now());
    });
}

window.__lywGalleryInvalidate = galleryInvalidate;

function scheduleHydrate(root) {
    if (!root || root.__lywHydrateFrame) return;
    const run = () => {
        root.__lywHydrateFrame = 0;
        try { hydrateThumbs(root); } catch (error) { /* ignore */ }
        // 批量接口返回的就是当前最新图，不用再做版本校正
        if (root.__lywBatched) return;
        // 走浏览器缓存（warm）时 URL 版本已经写死在 src 里，再校正一次只会让图闪一下
        if (root.dataset?.lywWarm === "1") return;
        // 版本校正放后面，绝不挡首屏出图
        setTimeout(() => {
            try { reconcileThumbs(root); } catch (error) { /* ignore */ }
        }, 350);
    };
    root.__lywHydrateFrame = requestAnimationFrame(run);
}

function refreshModelEntry(entry, fallback) {
    const file = String(entry.dataset?.value || fallback || "").trim();
    if (!file) return;
    paintModelEntry(entry, file);
    armModelThumb(entry, file);
}

// 首屏只建这么多张卡片，其余的滚到眼前再建。
// 建一张卡 = 2 个 DOM 节点 + 3 个监听 + 一次文字绘制，146 张一次做完要上百毫秒，
// 而屏幕上的滚动区只有两行高，一开始根本用不到那么多。
const FIRST_PAGE = 32;

function buildModelCard(entry, value) {
    if (!entry || entry.__lywBuilt) return;
    const file = String(value || entry.dataset.value || "").trim();
    if (!file) return;
    entry.__lywBuilt = true;
    entry.classList.add("lyw-lg-entry", "lyw-lg-model-entry");
    entry.textContent = "";

    const image = document.createElement("img");
    image.className = "lyw-lg-thumb";
    image.loading = "lazy";
    image.decoding = "async";
    image.addEventListener("load", () => image.classList.add("is-ready"));
    image.addEventListener("error", () => {
        markNoPreview(file);
        entry.dataset.lywNoimg = "1";
        image.remove();
    });

    const label = document.createElement("span");
    label.className = "lyw-lg-label";
    entry.append(image, label);
    paintModelEntry(entry, file);
}

function addModelGallery(root, entries, values) {
    root.classList.add("lyw-lg-gallery");
    // 视图模式先定下来：工具条按钮的文字、卡片要不要建图都看它。
    // 不支持缩略图的目录（CLIP / VAE / ControlNet…）哪怕没有子目录、走不到工具条那段，
    // 也必须在这里就锁成文本模式。
    root.dataset.lywMode = root.dataset.lywThumbable === "0" ? "text" : (root.dataset.lywMode || loadViewMode("model"));
    if (root.dataset.lywMode === "text") root.__lywText = true;
    // 告诉两个界面翻译插件「这块别翻」：
    // ComfyUI-Chinese-Translation 认 tl-no-translate，Magic-Assistant 认 data-magic-i18n=manual。
    // 不挡住的话，卡片一多它们会对整棵菜单树重跑翻译，输入一个字符就卡一秒。
    root.classList.add("tl-no-translate");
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
    // 悬停浮层在菜单建好这一刻就挂上。原来只在 syncGalleryBody 里绑，
    // 而那个函数只有「滚动加载 / 选中项在后面一页」才会走到 —— 菜单一打开、
    // 选中项本来就在首屏时它根本不跑，文本模式于是完全没有悬停缩略图。
    bindGalleryPeek(root, body);
    // 只把当前目录的卡片放进 DOM，其他目录的挪到一个游离容器里。
    // 800 多张卡片一起进 DOM，首帧布局要几百毫秒，菜单就「要等一下才出来」；
    // 实际一次只看得到一个目录，没必要全挂着。
    const active = root.dataset.lywFolder || "Root";
    const park = root.__lywPark || (root.__lywPark = document.createElement("div"));
    let kept = 0;
    entries.forEach((entry, index) => {
        const value = values[index];
        if (typeof value !== "string" || !value) return;
        // 搜索靠 dataset.lywKey，这个先算好，省得为了搜索把卡片全建出来
        if (!entry.dataset.lywKey) entry.dataset.lywKey = String(value).toLowerCase();
        const folder = entry.dataset.lywFolder || "Root";
        const inFolder = folder === active || folder.startsWith(active + "/");
        entry.dataset.lywShow = inFolder ? "1" : "0";
        if (inFolder && kept < FIRST_PAGE) {
            buildModelCard(entry, value);
            body.appendChild(entry);
            kept += 1;
            return;
        }
        park.appendChild(entry);
    });
    root.__lywEnd = kept;
    scheduleHydrate(root);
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
    // 先定「这个菜单能不能用缩略图模式」，工具条（含模式按钮）在建的时候就要看它
    const imageMenu = !!(context && /^LoadImage/.test(String(context.node.type || context.node.comfyClass || "")));
    root.dataset.lywKind = imageMenu ? "image" : "model";
    if (!imageMenu && modelMenu) {
        root.dataset.lywThumbable = allowThumbMode(context?.widget, node) ? "1" : "0";
    }
    addFolderTabs(root, entries, context?.widget || null, node, preferred);
    if (imageMenu) {
        addGallery(root, entries, values, context.node, context.widget);
    } else if (modelMenu) {
        addModelGallery(root, entries, values);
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

function armGalleryReveal(root) {
    if (!root) return;
    if (root.__lywRevealArmed) return;
    // 普通菜单：直接放行，不藏、不轮询
    if (galleryVerdict(root) === false) return;
    root.__lywRevealArmed = true;
    try { root.style.opacity = "0"; } catch (error) { /* ignore */ }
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
        try { root.style.opacity = ""; root.style.visibility = ""; } catch (error) { /* ignore */ }
        fitHeight();
        // LiteGraph 收尾时可能又把焦点挪走，补一枪
        setTimeout(focusFilter, 90);
    };
    const tick = (attempt) => {
        const body = root.querySelector(".lyw-lg-body");
        if (!body) {
            // 条目插进来了、但压根不是图库（采样器 / CLIP 类型这类长菜单）：立刻揭开
            if (root.querySelector(".litemenu-entry") && galleryVerdict(root) === false) {
                show();
                return;
            }
            // watchMenus 的 MutationObserver 常常比 Proxy 钩子先跑一步：这时候菜单
            // 还是一条原生列表，没有卡片区、没有 data-lyw-show，判断「有没有缓存」会
            // 全部落空，于是立刻揭开 —— 用户看到的就是一排空卡。等改造完成再揭。
            // 还有一点点可能「条目确实还没插进来」，但绝不为此多等：
            // 最多 5 次 × 25ms ≈ 125ms，宁可早揭开也不让菜单卡着不弹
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
        // 先让这一屏的图开始挂：hydrate 平时是下一帧才跑，
        // 揭开的这一帧它往往还没动，所以要在这里同步催一次
        try { hydrateThumbs(root); } catch (error) { /* ignore */ }
        if (root.dataset.lywWarm !== "1") {
            // 没有浏览器缓存可用：等下去也是白等，一帧就揭开（空卡是纯灰，不是黑）
            show();
            return;
        }
        // 有缓存：等首屏这批图真正解码好再揭开，菜单一出现就是满图，
        // 不再先给一排空卡再慢慢变图。最多等 200ms，别把「快」丢掉。
        const imgs = body.querySelectorAll(".lyw-lg-thumb");
        const goal = Math.min(32, Math.max(6, Math.ceil(imgs.length * 0.9)));
        const started = performance.now();
        const waitReady = () => {
            const ready = body.querySelectorAll(".lyw-lg-thumb.is-ready").length;
            if (ready >= goal || performance.now() - started > 200) { show(); return; }
            requestAnimationFrame(waitReady);
        };
        waitReady();
    };
    // 只等一帧，让浏览器先把网格排出来，别白等两帧
    requestAnimationFrame(() => tick(0));
    // 万一帧被浏览器节流（窗口在后台），rAF 可能一直不来，兜底也要揭开
    setTimeout(show, 520);
}

function enhanceWithoutFlash(root, nodeHint, clickPoint) {
    if (!root) return;
    const reveal = () => {
        try { root.__lywFinalize?.(); } catch (error) { /* ignore */ }
        armGalleryReveal(root);
        // 判成「不是图库」时 armGalleryReveal 会直接放行、不会再调 show()：
        // 这里把之前为防闪而压下的透明度还回去，否则菜单会一直透明看不见
        if (!root.__lywRevealArmed) {
            try { root.style.opacity = ""; root.style.visibility = ""; } catch (error) { /* ignore */ }
        }
    };
    // 只有像图库的菜单才值得先藏一帧；普通菜单（采样器 / CLIP 类型）藏一下就是白等
    if (!root.__lywRevealArmed && galleryVerdict(root) !== false) {
        try { root.style.opacity = "0"; } catch (error) { /* ignore */ }
    }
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
            const event = args?.[1]?.event;
            const nodeHint = nodeFromEvent(event);
            const clickPoint = canvasPointFromEvent(event);
            try { window.__lywLastClick = { node: nodeHint, point: clickPoint, t: performance.now() }; } catch (error) { /* ignore */ }
            const menu = Reflect.construct(target, args, newTarget);
            enhanceWithoutFlash(menu?.root, nodeHint, clickPoint);
            return menu;
        },
        apply(target, _thisArg, args) {
            const event = args?.[1]?.event;
            const nodeHint = nodeFromEvent(event);
            const clickPoint = canvasPointFromEvent(event);
            try { window.__lywLastClick = { node: nodeHint, point: clickPoint, t: performance.now() }; } catch (error) { /* ignore */ }
            const menu = Reflect.construct(target, args);
            enhanceWithoutFlash(menu?.root, nodeHint, clickPoint);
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
        window.__lywBuildTag = "gallery-2026-11-28-sharedwst";
        if (!mplGalleryEnabledLocal()) return;
        injectStyles();
        installDomHook();
        installMenuHook();
        watchMenus();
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













