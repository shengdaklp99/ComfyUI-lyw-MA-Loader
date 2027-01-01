import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

function maMarkNoTranslate(el) {
    try {
        if (el && el.nodeType === 1) {
            el.classList.add("tl-no-translate", "notranslate");
            el.setAttribute("translate", "no");
            el.setAttribute("data-magic-i18n", "manual");
        }
    } catch (e) { /* ignore */ }
    return el;
}

function maLang() {
    try {
        try { localStorage.removeItem("MPL_LANG"); localStorage.removeItem("SG_LANG"); } catch (e) { /* ignore */ }
        let locale = "";
        const settings = app?.ui?.settings;
        if (settings && typeof settings.getSettingValue === "function") locale = settings.getSettingValue("Comfy.Locale") || "";
        if (!locale) locale = localStorage.getItem("Comfy.Locale") || "";
        if (String(locale).trim().toLowerCase().startsWith("zh")) return "zh";
    } catch (e) { /* ignore */ }
    return "en";
}

const MA_I18N_EN = {
    "正在扫描本地 LoRA…": "Scanning local LoRAs…",
    "缺失的 LoRA\n": "Missing LoRA\n",
    "\n输入候选编号或完整相对路径（含扩展名）。留空跳过，取消则放弃本轮。": "\nEnter a candidate number or full relative path with extension. Leave empty to skip; Cancel aborts this pass.",
    "已取消本轮匹配": "Match pass cancelled",
    "已重新匹配 ": "Rematched ",
    " 行，跳过 ": " row(s), skipped ",
    " 个路径。保存工作流后生效到文件。": " path(s). Save the workflow to persist the changes.",
    "重新匹配未完成，请检查 LoRA 列表与控制台。": "Rematch did not finish; check the LoRA list and console.",
    "还有 ": "",
    " 行指向本机不存在的 LoRA。点这里重新扫描并手动指定": " row(s) point to LoRAs missing on this machine. Click to rescan and pick manually.",
    "重新扫描本地 LoRA，修复移动后的路径；重名时手动选择": "Rescan local LoRAs to repair moved paths; choose manually when names collide",
    "重新匹配缺失 LoRA": "Rematch missing LoRA",
};

function maT(text) {
    if (!text || maLang() === "zh") return text;
    return Object.prototype.hasOwnProperty.call(MA_I18N_EN, text) ? MA_I18N_EN[text] : text;
}

// 只消费 MA 自己的相对路径名字，不外发任何路径信息。
// 合并自协作者 MA-LoRA-Path-Relink v2，按本地节点布局改造：
// 本地 MA 节点的 widgets_values 是 [model, ..., lora_stack, int8_mode, ...]，
// 加载栈不在 0 号槽位，所以这里按「哪些槽位真的长得像加载栈」来定位，不写死索引。
const TYPE = "MAPowerLoraLoader";
const MODEL_EXT = /\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i;
const array = value => Array.isArray(value) ? value : [];
const pathKey = value => value.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/^\.\//, "");
const basename = value => pathKey(value).split("/").pop();
// 比对用的键：斜杠统一 + 小写。大小写与斜杠方向差异不该被当成「文件不存在」
const nameKey = value => pathKey(String(value || "")).toLowerCase();
const isMA = node => (node?.type || node?.constructor?.type) === TYPE;
let busy = false;

// 加载栈的形状：数组，或带 folders / loras 数组的对象
function isStackShape(value) {
    if (Array.isArray(value)) return true;
    return !!value && typeof value === "object"
        && (Array.isArray(value.folders) || Array.isArray(value.loras));
}

function parseSlot(raw) {
    if (typeof raw === "string") {
        if (!raw) return { empty: true };
        try {
            const value = JSON.parse(raw);
            return isStackShape(value) ? { value, text: true } : { other: true };
        } catch {
            // 像 JSON 却解析不出来：可能是坏掉的加载栈，按「不可信」处理
            return /^\s*[[{]/.test(raw) ? { broken: true } : { other: true };
        }
    }
    if (raw == null) return { empty: true };
    return isStackShape(raw) ? { value: raw, text: false } : { other: true };
}

export function makeIndex(files) {
    const exact = new Set();      // 清单原样字符串（历史接口用）
    const byKey = new Map();      // 归一化键 → 清单里的原样字符串
    const names = new Map();      // basename（小写）→ 原样字符串[]
    for (const file of array(files)) {
        if (typeof file !== "string" || !basename(file)) continue;
        exact.add(file);
        const key = nameKey(file);
        if (byKey.has(key)) continue;
        byKey.set(key, file);
        const name = basename(file).toLowerCase();
        if (!names.has(name)) names.set(name, []);
        names.get(name).push(file);
    }
    // 清单里的精确落点；老数据常不带扩展名，补 .safetensors 再找一次
    function resolve(old) {
        const key = nameKey(old);
        if (!key) return "";
        const hit = byKey.get(key);
        if (hit) return hit;
        if (!MODEL_EXT.test(key)) return byKey.get(key + ".safetensors") || "";
        return "";
    }
    function lookup(old) {
        if (typeof old !== "string" || !old.trim()) return { target: old };
        const hit = resolve(old);
        if (hit) return { target: hit };
        const candidates = names.get(basename(old).toLowerCase()) || [];
        const alone = candidates.filter(p => nameKey(p) === nameKey(old));
        if (alone.length === 1) return { target: alone[0] };
        // 不做子串、词干、版本号、跨扩展名的猜测：只剩一个同名同扩展名的才认
        if (candidates.length === 1 && basename(candidates[0]) === basename(old)) return { target: candidates[0] };
        return { candidates };
    }
    return { exact, byKey, resolve, lookup };
}

// 当前这份「本机 LoRA 清单」的索引：修引用、判断按钮要不要出现都用它。
// 每次调用都重建（几百个名字，一次 Set+Map 的开销可以忽略），
// 免得清单被原地改过（push/替换）之后还拿着旧索引判断。
let libraryIndex = makeIndex([]);
function adopt(files) {
    libraryIndex = makeIndex(files);
    return libraryIndex;
}
// 已在本机清单里的名字不算缺失。判定和修复用同一套规则：
// 斜杠方向、大小写、老数据缺 .safetensors 后缀都算「其实是有的」。
function inLibrary(name) {
    if (typeof name !== "string" || !name) return true;
    return !!libraryIndex.resolve(name);
}

// 这个节点里还有多少行指向清单里不存在的文件 —— 有才需要「重新匹配」按钮
function unresolvedRows(node) {
    if (!isMA(node) || !node.loraData || !libraryIndex.byKey.size) return [];
    return rows(node.loraData).filter(row => typeof row?.name === "string" && row.name && !inLibrary(row.name));
}

function rows(data) {
    if (Array.isArray(data)) return data.flatMap(x => Array.isArray(x?.loras) ? x.loras : [x]);
    return [...array(data?.loras), ...array(data?.folders).flatMap(f => array(f?.loras))];
}

function changeRows(data, resolve) {
    let changes = 0;
    for (const row of rows(data)) {
        if (!row || typeof row.name !== "string") continue;
        const next = resolve(row.name);
        if (!next || next === row.name) continue;
        row.name = next;
        changes++;
    }
    return changes;
}

// 先把所有槽位都算完再一起写：任一处是坏掉的加载栈，整份快照原样不动。
export function repairSnapshot(node, index) {
    if (!isMA(node) || !index?.exact?.size) return 0;
    const named = node.widgets_values_named;
    const widget = node.widgets_values;
    const slots = [];
    if (node.properties && node.properties.lora_data_state != null) slots.push([node.properties, "lora_data_state"]);
    if (named && named.lora_stack != null) slots.push([named, "lora_stack"]);
    if (Array.isArray(widget)) {
        widget.forEach((value, indexPosition) => {
            if (value != null) slots.push([widget, indexPosition]);
        });
    } else if (widget != null && widget !== "") {
        slots.push([node, "widgets_values"]);
    }
    const pending = [];
    for (const [owner, key] of slots) {
        const parsed = parseSlot(owner[key]);
        if (parsed.empty || parsed.other) continue;
        if (parsed.broken) return 0;
        if (changeRows(parsed.value, name => index.lookup(name).target))
            pending.push([owner, key, parsed.text ? JSON.stringify(parsed.value) : parsed.value]);
    }
    for (const [owner, key, value] of pending) owner[key] = value;
    return pending.length;
}

async function scan(force = false) {
    const resp = await api.fetchApi("/malora/lora/list" + (force ? "?rescan=1" : ""));
    if (resp.ok === false) throw new Error("LoRA list HTTP " + resp.status);
    const files = (await resp.json())?.files;
    const index = adopt(files);
    if (!index.exact.size) throw new Error("Empty LoRA list");
    return index;
}

export function repairLive(node, index, choices = new Map()) {
    if (!isMA(node) || !node.loraData || typeof node.updateWidget !== "function") return 0;
    const count = changeRows(node.loraData, name => {
        const manual = choices.get(name);
        return index.lookup(name).target || index.resolve(manual) || null;
    });
    if (count) {
        node.updateWidget();
        node.renderEmbeddedList?.();
        node.graph?.setDirtyCanvas?.(true, true);
    }
    syncRelinkButton(node);
    return count;
}

// 侧栏只改内存引用，不批量写回服务器；要持久化走 MA 原有的保存。
export function repairSidebar(sidebar, index) {
    if (!sidebar || !index?.exact?.size) return 0;
    let count = 0;
    const resolve = name => index.lookup(name).target;
    for (const preset of Object.values(sidebar.presets || {}))
        count += changeRows(preset, resolve);
    for (const coll of array(sidebar.favorites)) {
        const list = array(coll?.items);
        list.forEach((old, i) => {
            if (typeof old !== "string") return;
            const next = resolve(old);
            if (next && next !== old) { list[i] = next; count++; }
        });
    }
    return count;
}

// 侧栏入口：顺手把清单索引换成最新的（按钮显隐也依赖它）
export function syncSidebar(sidebar, files) {
    const index = adopt(files);
    if (!index.exact.size) return 0;
    return repairSidebar(sidebar, index);
}

export function onLibraryRefresh(files, sidebar, nodes) {
    // updateWidget 里会再触发一次官方缺失模型扫描，可能绕回来再进这里；加个闸防止递归
    if (busy) return;
    const index = adopt(files);
    if (!index.exact.size) return;
    busy = true;
    try {
        repairSidebar(sidebar, index);
        for (const node of array(nodes)) repairLive(node, index);
    } finally {
        busy = false;
    }
}

// 轻提示：不阻塞界面（没有浮层容器时退回 alert）
function notify(text) {
    try {
        const box = document.createElement("div");
        box.textContent = text;
        box.style.cssText = "position:fixed;left:50%;bottom:56px;transform:translateX(-50%);" +
            "z-index:100000;padding:8px 14px;border-radius:6px;font-size:12px;line-height:1.5;" +
            "background:#1f2229;color:#e5e7eb;border:1px solid #3b4250;" +
            "box-shadow:0 6px 20px rgba(0,0,0,.45);max-width:70vw;pointer-events:none;";
        document.body.appendChild(maMarkNoTranslate(box));
        setTimeout(() => box.remove(), 1000);
    } catch {
        try { window.alert(text); } catch { /* ignore */ }
    }
}

// 结果提示：贴在图标右边弹一句话，不跑到屏幕底部去（按钮在顶部条最右侧）
const bubbleOf = new WeakMap();
const liveBubbles = new Set();

// 点空白画布 / 拖动画布 / 滚轮 / 按键盘 / 切窗口，都把它收掉：
// 这是一次性反馈，不该一直挂在画布上挡视线。
function dismissBubbles() {
    for (const bubble of liveBubbles) {
        clearTimeout(bubble.__lywTipTimer);
        bubble.remove();
    }
    liveBubbles.clear();
}
let dismissInstalled = false;
function installBubbleDismiss() {
    if (dismissInstalled || typeof document === "undefined") return;
    dismissInstalled = true;
    const onDown = ev => {
        const target = ev?.target;
        // 点的是图标本身：交给点击逻辑重新出气泡，这里不动
        if (target?.closest?.(".ma-path-relink")) return;
        dismissBubbles();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("wheel", dismissBubbles, { capture: true, passive: true });
    document.addEventListener("keydown", dismissBubbles, true);
    window.addEventListener("blur", dismissBubbles);
}

function bubbleFor(node) {
    const btn = buttonOf.get(node);
    let bubble = bubbleOf.get(node);
    if (bubble?.isConnected) { placeBubble(bubble, btn); return bubble; }
    installBubbleDismiss();
    bubble = document.createElement("div");
    bubble.className = "ma-path-relink-tip";
    bubble.style.cssText = "position:fixed;z-index:100000;max-width:240px;padding:6px 10px;"
        + "border-radius:8px;font-size:11.5px;line-height:1.5;color:#e5e7eb;background:#1f2229;"
        + "border:1px solid #3b4250;box-shadow:0 8px 24px rgba(0,0,0,.5);"
        + "pointer-events:none;white-space:normal;";
    document.body.appendChild(maMarkNoTranslate(bubble));
    bubbleOf.set(node, bubble);
    liveBubbles.add(bubble);
    placeBubble(bubble, btn);
    return bubble;
}
function placeBubble(bubble, btn) {
    if (!btn?.getBoundingClientRect) return;
    const rect = btn.getBoundingClientRect();
    const gap = 10;
    const maxW = 240;
    // 默认贴在图标右边、文字向右长；右边塞不下就收回来，保证整句都在屏幕里
    let left = rect.right + gap;
    if (left + maxW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - maxW - 8);
    bubble.style.setProperty("left", Math.round(left) + "px");
    bubble.style.setProperty("right", "auto");
    bubble.style.setProperty("top", Math.round(rect.top + rect.height / 2) + "px");
    bubble.style.setProperty("transform", "translateY(-50%)");
}
// ms=0 表示不自动收（扫描过程中先占住这条气泡，结束时换成结果）
function tip(node, text, ms = 1000) {
    try {
        if (!buttonOf.get(node) || !document.body) throw new Error("no button");
        const bubble = bubbleFor(node);
        bubble.textContent = text;
        clearTimeout(bubble.__lywTipTimer);
        // 扫描中那条兜一个上限，万一中途抛在奇怪的地方也不会永久留在画布上
        bubble.__lywTipTimer = setTimeout(() => {
            liveBubbles.delete(bubble);
            bubble.remove();
        }, ms || 60000);
        return;
    } catch (e) { /* 没有按钮（右键菜单入口）就退回屏幕中下方的轻提示 */ }
    notify(text);
}

async function rematch(node) {
    try {
        tip(node, maT("正在扫描本地 LoRA…"), 0);
        const index = await scan(true);
        const choices = new Map();
        const missing = new Set(rows(node.loraData).map(r => r?.name).filter(Boolean));
        let skipped = 0;
        for (const old of missing) {
            const { target, candidates } = index.lookup(old);
            if (target) continue;
            const menu = candidates.slice(0, 12).map((p, i) => (i + 1) + ". " + p).join("\n");
            const answer = window.prompt(
                maT("缺失的 LoRA\n") + old + "\n" + menu +
                maT("\n输入候选编号或完整相对路径（含扩展名）。留空跳过，取消则放弃本轮。"), "");
            if (answer === null) { tip(node, maT("已取消本轮匹配")); return; }
            const input = answer.trim();
            const dest = /^[1-9]\d*$/.test(input) && Number(input) <= 12
                ? candidates[Number(input) - 1] : input;
            if (index.resolve(dest)) choices.set(old, index.resolve(dest));
            else skipped++;
        }
        const count = repairLive(node, index, choices);
        tip(node, maT("已重新匹配 ") + count + maT(" 行，跳过 ") + skipped + maT(" 个路径。保存工作流后生效到文件。"));
    } catch (err) {
        console.warn("[MA] LoRA rematch", err);
        tip(node, maT("重新匹配未完成，请检查 LoRA 列表与控制台。"));
    }
}

// 顶部小图标：常驻，不隐藏，始终保持与顶部一致的灰蓝色（缺失数量只在 tooltip 提示，不变黄色）。
// 磁铁 = 把 LoRA 名字吸回本机实际文件。整枚图标一条 evenodd 路径画成：
// 外轮廓（圆角极头）− 中间 U 形开口 − 圆头 U 形凹槽，三段子路径互相咬合而不是叠着盖上去。
const RELINK_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">'
    + '<path fill="currentColor" fill-rule="evenodd" d="'
    + 'M4 5.2A1.2 1.2 0 0 1 5.2 4H18.8A1.2 1.2 0 0 1 20 5.2V11.64A8 8 0 0 1 4 11.64Z'
    + 'M9.33 11.64A2.67 2.67 0 0 0 14.67 11.64V5.2A1.2 1.2 0 0 1 15.87 4H8.13A1.2 1.2 0 0 1 9.33 5.2Z'
    + 'M5.6 9.335A1.065 1.065 0 0 1 7.73 9.335V11.64A4.27 4.27 0 0 0 16.27 11.64V9.335A1.065 1.065 0 0 1 18.4 9.335V11.64A6.4 6.4 0 0 1 5.6 11.64Z'
    + '"/></svg>';

const buttonOf = new WeakMap();

function headerBarOf(node) {
    return node?.listContainer?.querySelector?.(".mpl-multisel-bar") || null;
}

function createRelinkButton(node) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ma-path-relink";
    btn.innerHTML = RELINK_ICON;
    btn.style.cssText = "display:inline-flex;align-items:center;justify-content:center;"
        + "width:24px;height:24px;flex:0 0 auto;margin-left:4px;margin-right:-3px;padding:0;"
        + "border-radius:7px;border:1px solid transparent;background:transparent;"
        + "cursor:pointer;transition:background-color .14s ease, color .14s ease, border-color .14s ease;";
    btn.onclick = async event => {
        event.stopPropagation();
        if (btn.disabled) return;
        btn.disabled = true;
        try { await rematch(node); } finally { btn.disabled = false; }
    };
    btn.addEventListener("pointerdown", e => e.stopPropagation());
    btn.addEventListener("mousedown", e => e.stopPropagation());
    return btn;
}

// 顶部工具条每次整表重绘都会重建，这里允许把同一个按钮搬进新条里
export function attachHeaderButton(node, bar) {
    const target = bar || headerBarOf(node);
    if (!target) return false;
    let btn = buttonOf.get(node);
    if (!btn) {
        btn = createRelinkButton(node);
        buttonOf.set(node, btn);
    }
    if (btn.parentNode !== target) target.appendChild(btn);
    syncRelinkButton(node);
    return true;
}

function syncRelinkButton(node) {
    const btn = buttonOf.get(node);
    if (!btn) return;
    const left = unresolvedRows(node);
    const key = String(left.length);
    if (btn.dataset.state === key) return;
    btn.dataset.state = key;
    // 常态使用 Apple HIG 次级标签灰；悬停/按下交给 CSS 做柔和填充反馈
    btn.style.setProperty("color", "#a1a1a6", "important");
    btn.style.setProperty("background", "transparent", "important");
    btn.style.setProperty("border-color", "transparent", "important");
    btn.title = maLang() === "en"
        ? (left.length > 0 ? left.length + maT(" 行指向本机不存在的 LoRA。点这里重新扫描并手动指定") : maT("重新扫描本地 LoRA，修复移动后的路径；重名时手动选择"))
        : (left.length > 0 ? maT("还有 ") + left.length + maT(" 行指向本机不存在的 LoRA。点这里重新扫描并手动指定") : maT("重新扫描本地 LoRA，修复移动后的路径；重名时手动选择"));
}

// 悬浮显示：鼠标移上去给一点底色反馈（顶部条里只有一个 20px 的小图标）
function hoverCss() {
    return ".ma-path-relink:hover{background:rgba(255,255,255,0.09)!important;"
        + "border-color:rgba(255,255,255,0.10)!important;color:#f5f5f7!important;}"
        + ".ma-path-relink:active{background:rgba(255,255,255,0.14)!important;transform:scale(0.94);}"
        + ".ma-path-relink:focus-visible{outline:2px solid #0a84ff!important;outline-offset:1px;}"
        + ".ma-path-relink svg{display:block;pointer-events:none;}";
}
let styleEl = null;
function ensureRelinkStyle() {
    if (styleEl && styleEl.isConnected) return;
    try {
        styleEl = document.createElement("style");
        styleEl.id = "lyw-ma-path-relink-style";
        styleEl.textContent = hoverCss();
        (document.head || document.body).appendChild(styleEl);
    } catch { /* 自测环境没有 head，忽略 */ }
}

function mountRelinkButton(node, attempts = 0) {
    if (buttonOf.has(node) && headerBarOf(node)) { attachHeaderButton(node); hookUpdateWidget(node); return; }
    const bar = headerBarOf(node);
    if (!bar) {
        // listContainer / 顶栏还没建出来：等它出现（最多约 4.5s）
        if (attempts < 30) setTimeout(() => mountRelinkButton(node, attempts + 1), 150);
        return;
    }
    ensureRelinkStyle();
    attachHeaderButton(node, bar);
    // 节点数据变化都走 updateWidget：选完模型、增删 LoRA、换工作流都会经过它。
    // 这里只是「顺手」钩一层，钩子被插件后面重写也不会影响结果——
    // 下面还有一次低频兜底检查（见 installRelinkWatch）。
    hookUpdateWidget(node);
}

// 有的入口会在 nodeCreated 之后重新给 updateWidget 赋值（插件自己也会包一层），
// 钩子会因此失效。用「包装标记 + 低频兜底」两层保证显隐状态最终是对的。
function hookUpdateWidget(node) {
    if (typeof node.updateWidget !== "function" || node.__lywRelinkWrapped === node.updateWidget) return;
    const original = node.updateWidget;
    const wrapped = function (...args) {
        const result = original.apply(this, args);
        try { syncRelinkButton(this); } catch (error) { /* ignore */ }
        return result;
    };
    wrapped.__lywRelinkWrap = true;
    node.__lywRelinkWrapped = wrapped;
    node.updateWidget = wrapped;
}

let watchInstalled = false;
function installRelinkWatch() {
    if (watchInstalled) return;
    watchInstalled = true;
    const timer = setInterval(() => {
        // 只对挂了按钮的节点做，判断本身是几次 Map 查找，开销可以忽略
        for (const node of array(app?.graph?._nodes)) {
            if (!buttonOf.has(node)) continue;
            const btn = buttonOf.get(node);
            // 顶部工具条整表重绘会把按钮带走，这里补挂回去
            if (!btn.isConnected) attachHeaderButton(node);
            hookUpdateWidget(node);
            try { syncRelinkButton(node); } catch (error) { /* ignore */ }
        }
    }, 1500);
    // Node 里跑自测时不要因为这个定时器挂住进程（浏览器里没有 unref，忽略即可）
    timer?.unref?.();
}

const registered = Symbol.for("lyw.ma.pathRelink.registered");
if (!globalThis[registered]) {
    app.registerExtension({
        name: "lyw.ma.pathRelink",
        nodeCreated(node) {
            if (isMA(node)) { mountRelinkButton(node); installRelinkWatch(); }
        },
        // 打开工作流时拿到的是序列化数据（纯 JSON），在节点建出来之前把路径修好
        async beforeConfigureGraph(graphData) {
            const nodes = array(graphData?.nodes).filter(isMA);
            if (!nodes.length) return;
            try {
                const index = await scan();
                for (const node of nodes) repairSnapshot(node, index);
            } catch (err) { console.warn("[MA] LoRA path check skipped", err); }
        },
        beforeRegisterNodeDef(type, def) {
            if (def?.name !== TYPE) return;
            const original = type.prototype.getExtraMenuOptions;
            type.prototype.getExtraMenuOptions = function (canvas, options) {
                const result = original?.apply(this, arguments);
                const menuLabel = maT("重新匹配缺失 LoRA");
                if (Array.isArray(options) && !options.some(o => o?.content === menuLabel || o?.content === "重新匹配缺失 LoRA")) {
                    options.push({
                        content: menuLabel,
                        callback: () => rematch(this)
                    });
                }
                return result;
            };
        }
    });
    globalThis[registered] = true;
}