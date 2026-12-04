import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_NAME = "MAPowerLoraLoader";

// 本机补丁（12/03）：修复引用/本地匹配【不需要】请求更新（app.refreshComboInNodes）。
// 它会重新拉一遍 /object_info 并整图重建 combo —— 慢，而且每调一次弹一对「更新/已请求更新 → 已更新/节点定义已更新」。
// 红框（缺失模型高亮）由 app.refreshMissingModels({reloadDefs:false}) 单独负责，不重载节点定义也能消，
// 所以这里彻底不再调用 refreshComboInNodes（保留一个手动兜底，仅供节点确实新增了模型文件时用）。
function mplReloadNodeDefsManually() {
    try { if (typeof app.refreshComboInNodes === "function") app.refreshComboInNodes(); } catch (e) { /* 旧版本没有这个函数 */ }
}

// 本机补丁：链接统一用「系统默认浏览器」打开 + 复制按钮
async function mplOpenInDefaultBrowser(url) {
    try {
        const resp = await api.fetchApi("/malora/system/open_url", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url }),
        });
        const d = await resp.json();
        if (!d.success) throw new Error(d.error || "打开失败");
    } catch (e) {
        // 后端不可用时（如 ComfyUI 未重启），退回当前浏览器新标签，保证能用
        window.open(url, "_blank", "noopener");
    }
}
function mplMakeLinkButton(label, url, primary) {
    const a = document.createElement("button");
    a.textContent = label;
    a.title = url;
    a.style.cssText = "border:1px solid " + (primary ? "#4a6ca8" : "#3a4054") +
        ";border-radius:4px;background:" + (primary ? "#1c2740" : "#222838") +
        ";color:#9fc0ff;font-size:11px;padding:2px 7px;cursor:pointer;font-weight:700;";
    a.onclick = (e) => { e.stopPropagation(); void mplOpenInDefaultBrowser(url); };
    return a;
}
// 本机补丁：精确的 LoRA 名字 → RED 站候选搜索
// 要点：①整串 query 会被 RED 的模糊匹配拆词（"NV KR2 Kimokawa" 只按 "nv" 命中一堆无关），
//       必须取最有辨识度的 token 单搜；②按底座/名字/标签做本地评分，优先 Krea 2 同底座，
//       过滤只沾通用词（krea2/style/lora）的噪声。
const MPL_GENERIC_LORA_WORDS = new Set([
    "krea", "krea2", "krea 2", "krea2turbo", "style", "lora", "model", "base", "v1", "v2", "v3",
    "epoch", "c1", "st", "safetensors", "anime", "the", "and", "for", "il", "xl",
    "moss", "flux", "illustrious", "noobai", "sd", "sdxl", "turbo", "rank", "fp16", "fp8",
]);
// 标题与文件名完全无关时的别名（HOCF_000001925 ↔ Impasto）
const MPL_ALIAS = { hocf: "Impasto 2.5D" };

// 基础模型家族：LoRA 基本不跨家族通用。搜索候选、本地匹配都先过这一层；
// XL 系（SDXL / Illustrious(光辉) / NoobAI / Pony）视为同一家族；认不出家族的双方都不拦。
const MPL_FAMILY_RULES = [
    ["krea2", /(?:^|[\s/._-])krea[\s._-]*2|(?:^|[\s/._-])k2(?:$|[\s/._-])|quan[\s._-]*k2|kroma/],
    ["anima", /(?:^|[\s/._-])anima(?:$|[\s/._-])/],
    ["flux", /flux|kontext/],
    ["sdxl", /sdxl|illustrious|光辉|noob[\s._-]*ai|pony|(?:^|[\s/._-])xl(?:$|[\s/._-])/],
    ["sd15", /(?:^|[\s/._-])sd[\s._-]*1[._]?5/],
    ["moss", /(?:^|[\s/._-])moss(?:$|[\s/._-])/],
    ["qwen", /qwen/],
    ["hidream", /hidream/],
    ["chroma", /chroma/],
    ["wan", /(?:^|[\s/._-])wan(?:2|[\s._-]*(?:video|2\b)|$|[\s/._-])/],
];
function mplBaseFamilies(text) {
    const s = String(text || "").toLowerCase().replace(/\\/g, "/").replace(/[()[\]{}]+/g, " ");
    const out = new Set();
    if (!s) return out;
    MPL_FAMILY_RULES.forEach(([id, re]) => { if (re.test(s)) out.add(id); });
    return out;
}
function mplFamiliesCompatible(target, cand) {
    if (!target || !target.size || !cand || !cand.size) return true;
    for (const f of target) if (cand.has(f)) return true;
    return false;
}
function mplMergeFamilies(dst, src) {
    const out = new Set(dst || []);
    (src || []).forEach(f => out.add(f));
    return out;
}
// 从工作流 / API prompt 里找底模加载节点（checkpoint / unet / diffusion），推断这套工作流的底座家族
function mplFamiliesFromWorkflow(data) {
    const fams = new Set();
    if (!data || typeof data !== "object") return fams;
    const nodes = Array.isArray(data.nodes) ? data.nodes : Object.values(data);
    (nodes || []).forEach(n => {
        if (!n || typeof n !== "object") return;
        const t = String(n.class_type || n.type || "");
        if (!/(checkpoint|unet|diffusion)/i.test(t)) return;
        const texts = [];
        const inputs = n.inputs;
        if (inputs && typeof inputs === "object") {
            Object.values(inputs).forEach(v => {
                if (typeof v === "string") texts.push(v);
                else if (Array.isArray(v) && typeof v[0] === "string" && !/^\d+$/.test(v[0])) texts.push(v[0]);
            });
        }
        if (Array.isArray(n.widgets_values)) n.widgets_values.forEach(v => { if (typeof v === "string") texts.push(v); });
        else if (typeof n.widgets_values === "string") texts.push(n.widgets_values);
        texts.forEach(tx => mplBaseFamilies(tx).forEach(f => fams.add(f)));
    });
    return fams;
}
function mplLoraSearchQueries(name) {
    // RED /api/v1/models?query= 是【标题子串匹配】不是文件名匹配：
    // 搜整串文件名往往 0 命中，必须拆成标题里可能出现的词根/中文序号。
    let base = String(name || "").split(/[/\\]/).pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "")
        .replace(/\s*(c1|ep|epoch|st|rank|r)\s*-?\s*\d+\s*$/i, "")
        .replace(/[_-]+/g, " ")
        .trim();
    const qs = [];
    const push = (x) => { x = String(x || "").trim(); if (x && qs.indexOf(x) < 0) qs.push(x); };
    // 1) 中文序号：其五 → 其五 / nai5其五（贴合标题写法）
    (base.match(/其[一二三四五六七八九十]/g) || []).forEach(seq => {
        push(seq); if (/nai\s*5/i.test(base)) push("nai5" + seq);
    });
    // 2) 英文单词常硬拼在一起（oneobsessionMOSSSFTV1），先按大小写/数字边界拆开
    const split = base
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/([A-Za-z])(\d)/g, "$1 $2")
        .trim()
        .replace(/\s+(sft|bf16|fp16|fp8|int8|int4|turbo|diff|v\d+)\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
    const runs = (split.match(/[A-Za-z]{3,}/g) || []).filter(r => !MPL_GENERIC_LORA_WORDS.has(r.toLowerCase()));
    // 2b) 短语查询放最前（命中率最高）：C站标题普遍带空格（"Word1 Word2"），文件名连写
    //     "Word1Word2" 用连写串永远子串匹配不到，必须把大小写拆词后带空格拼回去再查。
    push(split);
    if (runs.length >= 2) push(runs.slice(0, 2).join(" "));
    if (runs.length >= 3) push(runs.slice(0, 3).join(" "));
    runs.forEach(r => { if (r.length <= 12) push(r); });
    for (let i = 0; i < runs.length - 1; i++) {
        const a = runs[i].toLowerCase(), b = runs[i + 1].toLowerCase();
        if (!MPL_GENERIC_LORA_WORDS.has(a) && !MPL_GENERIC_LORA_WORDS.has(b)) push(a + b);
    }
    // 2c) 连写变体兜底：个别标题/文件名就是无空格写法，把整串去掉分隔符再试一次
    push(split.replace(/\s+/g, ""));
    // 2d) 中英混排：纯中文片段单独成词——标题常只带中文部分，混在整串里搜不到
    (base.match(/[\u4e00-\u9fff]{2,}/g) || []).forEach(zh => { if (zh.length >= 2 && zh.length <= 8) push(zh); });
    // 3) 辨识 token（最长两个，含中文）
    const tokens = split.split(/[\s()（）]+/).filter(t => t.length >= 2 && !MPL_GENERIC_LORA_WORDS.has(t.toLowerCase()));
    tokens.sort((a, b) => b.length - a.length);
    tokens.slice(0, 2).forEach(push);
    // 3b) 已知别名 / 长数字串兜底
    Object.keys(MPL_ALIAS).forEach(k => { if (base.toLowerCase().indexOf(k) >= 0) push(MPL_ALIAS[k]); });
    (base.match(/\b\d{5,}\b/g) || []).slice(0, 1).forEach(push);
    // 3c) 词根截断压轴（Lzzyv → Lzzy/Lzz，命中标题 LzzyHale）
    runs.forEach(r => { if (r.length >= 5) push(r.slice(0, 4)); if (r.length >= 6) push(r.slice(0, 3)); });
    push(base);
    // 短语在前、兜底在后；上限放宽到 14，防止重要查询被截断（各条是并行请求，不拖总耗时）
    return qs.slice(0, 14);
}
function mplStripVersion(s) {
    return String(s || "").replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "")
        .replace(/\s*(c1|ep|epoch|st|rank|r)\s*-?\s*\d+\s*$/i, "").replace(/[_-]+/g, " ").trim();
}
function mplNormFile(s) {
    return String(s || "").toLowerCase().replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "")
        .replace(/[_\-\.\s()（）\[\]+]+/g, "");
}
// 本机补丁：各站手动搜索的词——只去路径和 .safetensors 后缀，保留版本号/词根。
// RED/C站/魔塔/抱脸的搜索框都按标题匹配，带后缀会 0 结果（实测某文件名带 .safetensors=0，去后缀=1）。
function mplSiteSearchTerm(name) {
    return String(name || "").replace(/\\/g, "/").split("/").pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "").trim();
}
// 本机补丁（12/02）：缺失模型「批量替换引用」面板
// 扫所有工作流/预设里对 oldName 的引用 → 列出清单勾选 → 勾选后调后端替换（自动备份）。
// 解决官方「一键修复」提示"需手动确认"却不给入口的问题。
// 注意：磁盘替换不会自动改当前画布内存里的节点，画布同步由 mplFixCanvasRefs 单独做。
function mplCanvasRefsFor(oldName) {
    // 找当前画布（含子图）里所有 widget 值 = oldName 的节点/widget，返回 [{node, widget}]
    const out = [];
    const norm = (s) => String(s || "").replace(/\\/g, "/").trim().toLowerCase();
    const t = norm(oldName);
    if (!t) return out;
    let graphs = [];
    try { graphs = mplAllGraphs() || []; } catch (e) { graphs = []; }
    graphs.forEach(g => {
        const nodes = g && (g._nodes || g.nodes) || [];
        nodes.forEach(n => {
            (n.widgets || []).forEach(w => {
                if (w && typeof w.value === "string" && norm(w.value) === t) out.push({ node: n, widget: w });
            });
        });
    });
    return out;
}
// 本机补丁（12/02 CDP 实测补）：rgthree "Power Lora Loader" 这类自定义控件的 value 是对象
// {on, lora, strength}——官方 applyRefs 只写"字符串值控件"，对象型控件永远修不到（applied:0 的根因）。
// 这里对单条 ref 做对象深替换，并同步 widgets_values（序列化/保存用的是它）。
function mplFixRefValueDeep(ref, oldName, newName) {
    let changed = 0;
    const norm = (s) => String(s == null ? "" : s).replace(/\\/g, "/").replace(/\/+/g, "/");
    const oN = norm(oldName);
    const isOld = (s) => typeof s === "string" && (s === oldName || norm(s) === oN);
    const fixObj = (o) => {
        if (!o || typeof o !== "object") return;
        if (Array.isArray(o)) { o.forEach(fixObj); return; }
        for (const k of Object.keys(o)) {
            const v = o[k];
            if (isOld(v)) { o[k] = newName; changed += 1; }
            else if (v && typeof v === "object") fixObj(v);
        }
    };
    try {
        const w = ref.widgetObj;
        if (w && w.value && typeof w.value === "object") {
            fixObj(w.value);
            // rgthree 序列化时把对象数组存进 node.widgets_values，一并同步，否则保存后旧名又回来
            const n = ref.node;
            const idx = n && (n.widgets || []).indexOf(w);
            if (idx >= 0 && Array.isArray(n.widgets_values) && n.widgets_values[idx] != null) {
                fixObj(n.widgets_values[idx]);
            }
        }
    } catch (e) { /* 结构不符就交给官方路径处理 */ }
    return changed;
}
// 本机补丁（12/02 CDP 实测）：按名字重新收集画布上的活引用。
// 面板 it.refs 是扫描时刻快照且不含静音项——rgthree 控件出现晚/被旁路的引用会漏掉
// （真机实测 4 条只修掉 2 条），修复入口必须用这里的活引用，绝不能用快照。
function mplFreshRefsFor(name) {
    const eq = (a, b) => String(a || "").replace(/\\/g, "/").trim().toLowerCase() === String(b || "").replace(/\\/g, "/").trim().toLowerCase();
    try { return (mplCollectCanvasModelRefs(true) || []).filter(r => eq(r.name, name)); }
    catch (e) { return []; }
}
// 对象值深替换：rgthree {on,lora,strength} 这类对象型控件值，把其中所有
// 等于 oldName 的字符串换成 newName，返回替换处数
function mplFixObjDeep(obj, oldName, newName) {
    let changed = 0;
    const norm = (s) => String(s == null ? "" : s).replace(/\\/g, "/").replace(/\/+/g, "/");
    const oN = norm(oldName);
    const isOld = (s) => typeof s === "string" && (s === oldName || norm(s) === oN);
    const walk = (o) => {
        if (!o || typeof o !== "object") return;
        if (Array.isArray(o)) { o.forEach(walk); return; }
        for (const k of Object.keys(o)) {
            const v = o[k];
            if (isOld(v)) { o[k] = newName; changed += 1; }
            else if (v && typeof v === "object") walk(v);
        }
    };
    walk(obj);
    return changed;
}
// 本机补丁（12/02）：图级兜底清扫——不依赖 refs 定位，直接扫所有活节点，
// 把引用旧名的值全部写掉。覆盖：字符串控件/串(子串替换)/WeiLin element/
// 对象型控件(rgthree)/widgets_values 里的字符串和对象/MA加载器 loraData。
// 解决「未能定位节点」(ref.node=null) 导致画布修复 applied=0 的问题。
function mplFixRefSweepGraph(oldName, newName) {
    if (!oldName || !newName || oldName === newName) return 0;
    const norm = (s) => String(s == null ? "" : s).replace(/\\/g, "/").replace(/\/+/g, "/");
    const oN = norm(oldName);
    let changed = 0;
    let graphs = [];
    try { graphs = mplAllGraphs() || []; } catch (e) { graphs = []; }
    graphs.forEach(g => {
        ((g && (g._nodes || g.nodes)) || []).forEach(n => {
            if (!n) return;
            // ① 字符串控件/串/element/widgets_values 字符串（官方工具，含子串与转义处理）
            if (/weilin/i.test(String(n.type || ""))) {
                // WeiLin 堆必须走结构化改写，通用 sweep 会破坏 JSON 转义（会让条目在下次打开时整批消失）
                changed += mplFixWeilinNode(n, oldName, newName);
                (n.widgets || []).forEach((w, idx) => {
                    if (w && w.value && typeof w.value === "object") {
                        changed += mplFixObjDeep(w.value, oldName, newName);
                        if (idx >= 0 && Array.isArray(n.widgets_values) && n.widgets_values[idx] != null) {
                            changed += mplFixObjDeep(n.widgets_values[idx], oldName, newName);
                        }
                    }
                });
                try {
                    (n.loraData?.loras || []).forEach(it => {
                        if (it && typeof it.name === "string" && (it.name === oldName || norm(it.name) === oN)) { it.name = newName; changed += 1; }
                    });
                } catch (e) {}
                return;
            }
            changed += mplReplaceNameEverywhere(n, oldName, newName);
            // ② 对象型控件值（rgthree 等）+ 对应 widgets_values 槽位
            (n.widgets || []).forEach((w, idx) => {
                if (w && w.value && typeof w.value === "object") {
                    changed += mplFixObjDeep(w.value, oldName, newName);
                    if (idx >= 0 && Array.isArray(n.widgets_values) && n.widgets_values[idx] != null) {
                        changed += mplFixObjDeep(n.widgets_values[idx], oldName, newName);
                    }
                }
            });
            // ③ widgets_values 里没实例化对应的对象项（空壳节点/延迟控件）
            if (Array.isArray(n.widgets_values)) {
                n.widgets_values.forEach(v => { if (v && typeof v === "object") changed += mplFixObjDeep(v, oldName, newName); });
            }
            // ④ MA 加载器的 loraData 内存对象（maItem）——串改了之后内存要同步
            try {
                (n.loraData?.loras || []).forEach(it => {
                    if (it && typeof it.name === "string" && (it.name === oldName || norm(it.name) === oN)) { it.name = newName; changed += 1; }
                });
                (n.loraData?.folders || []).forEach(f => (f?.loras || []).forEach(it => {
                    if (it && typeof it.name === "string" && (it.name === oldName || norm(it.name) === oN)) { it.name = newName; changed += 1; }
                }));
            } catch (e) {}
        });
    });
    if (changed) {
        try { app?.graph?.setDirtyCanvas?.(true, true); } catch (e) {}
        // 不再请求更新节点定义：值改成已存在的本地文件后，红框由 refreshMissingModels 收尾时统一消掉
    }
    return changed;
}
// WeiLin 堆的整段改写：按结构改字段再整体 stringify，绝不往 JSON 文本里直接塞反斜杠路径
// （直接塞会把 JSON 弄成非法转义，下次打开整堆 LoRA 全部解析失败 → 面板里消失）
function mplRewriteLoraStackText(text, oldName, newName) {
    const obj = mplParseLoose(text);
    if (!obj || typeof obj !== "object") return null;
    const keyOf = (s) => String(s == null ? "" : s).replace(/\\/g, "/").replace(/\/+/g, "/");
    const target = keyOf(oldName);
    let hits = 0;
    const fix = (e) => {
        if (!e || typeof e !== "object") return;
        ["name", "lora", "lora_name", "loraName", "display_name", "displayName"].forEach(k => {
            const v = e[k];
            if (typeof v === "string" && (v === oldName || keyOf(v) === target)) { e[k] = newName; hits += 1; }
        });
        ["loras", "folders"].forEach(k => {
            const v = e[k];
            if (Array.isArray(v)) v.forEach(x => Array.isArray(x?.loras) ? x.loras.forEach(fix) : fix(x));
        });
    };
    Array.isArray(obj) ? obj.forEach(fix) : fix(obj);
    if (!hits) return null;
    return { text: JSON.stringify(obj), count: hits };
}
function mplRewriteWeilinStacks(node, oldName, newName) {
    if (!node || !oldName || !newName || oldName === newName) return 0;
    let n = 0;
    const done = (w, idx) => {
        if (!w || (w.name !== "lora_str" && w.name !== "temp_lora_str")) return;
        const val = mplReadWidget(w);
        if (typeof val !== "string" || !val.trim()) return;
        const res = mplRewriteLoraStackText(val, oldName, newName);
        if (!res) return;
        mplWriteWidget(w, res.text);
        if (Array.isArray(node.widgets_values) && idx >= 0 && typeof node.widgets_values[idx] === "string") {
            node.widgets_values[idx] = res.text;
        }
        n += res.count;
    };
    (node.widgets || []).forEach((w, idx) => done(w, idx));
    // 控件清单里没实例化出来的槽位
    if (Array.isArray(node.widgets_values)) {
        node.widgets_values.forEach((v, idx) => {
            if (typeof v !== "string" || !v.trim().startsWith("[")) return;
            const res = mplRewriteLoraStackText(v, oldName, newName);
            if (res) { node.widgets_values[idx] = res.text; n += res.count; }
        });
    }
    return n;
}

// WeiLin 节点专用修复：堆字段按结构改（不碰 JSON 文本里的反斜杠），其余文本控件再做普通替换。
// 通用 mplReplaceNameEverywhere 会把新路径原样塞进 JSON 字符串 → 非法转义 → 下次整堆解析失败。
function mplFixWeilinNode(node, oldName, newName) {
    if (!node || !oldName || !newName || oldName === newName) return 0;
    let n = mplRewriteWeilinStacks(node, oldName, newName);
    const keyOf = (s) => String(s == null ? "" : s).replace(/\\/g, "/").replace(/\/+/g, "/");
    const oNorm = keyOf(oldName);
    (node.widgets || []).forEach((w) => {
        if (!w || w.name === "lora_str" || w.name === "temp_lora_str") return;
        if (typeof w.value !== "string" || !w.value) return;
        const v = w.value;
        if (v.indexOf(oldName) < 0 && keyOf(v).indexOf(oNorm) < 0) return;
        const nv = v.split(oldName).join(newName);
        if (nv !== v) { mplWriteWidget(w, nv); n += 1; }
    });
    return n;
}

function mplFixCanvasRefs(oldName, newName) {
    const refs = mplCanvasRefsFor(oldName);
    refs.forEach(({ node, widget }) => {
        widget.value = newName;
        try { if (typeof widget.callback === "function") widget.callback(newName); } catch (e) { /* 忽略回调异常 */ }
        try { if (typeof node.onPropertyChanged === "function") node.onPropertyChanged(widget.name || "", newName); } catch (e) { /* 忽略 */ }
    });
    if (refs.length) {
        try { app.graph.setDirtyCanvas(true, true); } catch (e) { /* 忽略 */ }
        // 不再请求更新节点定义（那是「更新/已请求更新」通知和整图重建的源头）：
        // 值已是本机存在的文件，红框由收尾时的 refreshMissingModels(reloadDefs:false) 单独消掉
    }
    return refs.length;
}
async function mplOpenRefsReplacePanel(oldName, newName, onDone, canvasCtx) {
    // canvasCtx = { count, apply }（由缺失面板调用点提供）：
    //   count = 当前画布里对 oldName 的官方引用数（it.refs.length，含 LORA串/子图定义）
    //   apply = async() => 实际修好的处数 —— 走官方 applyRefs + mplAfterRepair 写入链
    //   （通用 widget.value 扫描在真实图里抓不到 MA LORA串/子图定义里的引用，CDP 实测证实，弃用）
    // 遮罩
    document.querySelectorAll(".mpl-refs-overlay").forEach(e => e.remove());
    const ov = document.createElement("div");
    ov.className = "mpl-refs-overlay";
    ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.65);z-index:10040;display:flex;align-items:center;justify-content:center;";
    const box = document.createElement("div");
    box.style.cssText = "background:#1e1f26;border:1px solid #3b3d49;border-radius:12px;padding:16px 18px;width:min(720px,92vw);max-height:82vh;overflow:auto;color:#e8e8ee;font:13px system-ui,sans-serif;box-shadow:0 18px 50px rgba(0,0,0,.65);";
    const h = document.createElement("div");
    h.textContent = "批量替换引用";
    h.style.cssText = "font-size:15px;font-weight:700;margin-bottom:8px;color:#f2f3f7;";
    box.appendChild(h);
    const sub = document.createElement("div");
    sub.textContent = "旧名：" + oldName + "\n新名：" + newName;
    sub.style.cssText = "color:#9aa3b2;font-size:12px;margin-bottom:10px;white-space:pre-wrap;word-break:break-all;line-height:1.5;";
    box.appendChild(sub);
    const list = document.createElement("div");
    list.style.cssText = "margin:8px 0;min-height:60px;";
    list.textContent = "正在扫描所有工作流和预设…";
    list.style.color = "#9aa3b2";
    box.appendChild(list);
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;align-items:center;margin-top:12px;flex-wrap:wrap;";
    const cancel = document.createElement("button");
    cancel.textContent = "取消";
    cancel.style.cssText = "padding:5px 14px;border:1px solid #555;border-radius:6px;background:#2a2d38;color:#eee;cursor:pointer;";
    const go = document.createElement("button");
    go.textContent = "替换选中项";
    go.style.cssText = "padding:5px 14px;border:1px solid #3ddc84;border-radius:6px;background:#1f3d2b;color:#7dffab;cursor:pointer;font-weight:700;";
    go.disabled = true;
    row.append(cancel, go);
    box.appendChild(row);
    ov.appendChild(box);
    document.body.appendChild(ov);
    cancel.onclick = () => ov.remove();
    ov.addEventListener("click", (e) => { if (e.target === ov) ov.remove(); });

    // 本机补丁：扫描源不止磁盘——当前画布（内存）里的官方引用也要列出来。
    // 否则磁盘替换完后画布还报错，弹窗却说"找不到"，用户无从下手。
    const canvasCount = (canvasCtx && typeof canvasCtx.count === "number") ? canvasCtx.count : 0;

    let found = [];
    let scanFailed = false;
    try {
        const resp = await api.fetchApi("/malora/lora/scan_refs", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ names: [oldName] }),
        });
        const data = await resp.json();
        if (!data.success) throw new Error(data.error || "扫描失败");
        found = data.files || [];
    } catch (e) {
        // 磁盘扫描失败不再直接 return：画布条目照样要给（实时性优先）
        scanFailed = true;
    }
    if (canvasCount) {
        found = found.slice(); // 避免动后端返回的数组
        found.unshift({
            label: "当前画布",
            file: "__canvas__",
            rel: "画布里的引用（LORA串/子图/节点控件，修复后自动清错误标记并保存工作流）",
            count: canvasCount,
            paths: [],
        });
    }
    list.innerHTML = "";
    if (!found.length) {
        const none = document.createElement("div");
        none.textContent = scanFailed
            ? "扫描失败，且当前画布上没有引用旧名的节点。"
            : "没有在任何工作流/预设/当前画布里找到这个旧名字的引用（可能已经修好了）。";
        none.style.cssText = "color:#9aa3b2;" + (scanFailed ? "color:#ff9a9a;" : "");
        list.appendChild(none);
        void mplAlert("扫描失败：" + (scanFailed ? "后端接口异常（检查 ComfyUI 是否重启过）" : "无引用"));
        return;
    }
    const head = document.createElement("div");
    head.textContent = "找到 " + found.reduce((s, f) => s + f.count, 0) + " 处引用，勾选要替换的："
        + (scanFailed ? "\n⚠ 磁盘扫描失败，下面只列出了画布里的引用。" : "");
    head.style.cssText = "color:#d8d8de;margin-bottom:6px;white-space:pre-wrap;";
    list.appendChild(head);
    found.forEach(f => {
        const lab = document.createElement("label");
        lab.style.cssText = "display:flex;align-items:center;gap:8px;padding:5px 7px;border-top:1px solid #2a2d38;cursor:pointer;"
            + (f.file === "__canvas__" ? "background:#1c2740;border-radius:6px;margin-top:4px;" : "");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = true;
        cb.dataset.file = f.file;
        const tx = document.createElement("span");
        tx.textContent = "[" + f.label + "] " + f.rel + "  (" + f.count + " 处)";
        tx.style.cssText = (f.file === "__canvas__" ? "color:#9fc0ff;" : "color:#a9f7c3;") + "font-size:12px;word-break:break-all;";
        lab.append(cb, tx);
        list.appendChild(lab);
    });
    go.disabled = false;
    go.onclick = async () => {
        const picked = Array.from(list.querySelectorAll("input[type=checkbox]:checked")).map(cb => cb.dataset.file);
        if (!picked.length) { void mplAlert("没有勾选任何项"); return; }
        go.disabled = true;
        go.textContent = "替换中…";
        try {
            // 画布条目：走官方写入链（maItem/widgetObj/JSON堆 三条路径 + 清错误 + 重算缺失 + 保存）
            const fixCanvas = picked.includes("__canvas__");
            const files = picked.filter(f => f !== "__canvas__");
            let data = { success: true, total: 0, changed: [], backup: "" };
            let canvasFixed = 0;
            if (files.length) {
                const resp = await api.fetchApi("/malora/lora/replace_refs", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ pairs: [{ old: oldName, new: newName }], files }),
                });
                data = await resp.json();
                if (!data.success) throw new Error(data.error || "替换失败");
            }
            if (fixCanvas && canvasCtx && typeof canvasCtx.apply === "function") {
                canvasFixed = await canvasCtx.apply();
            }
            const bad = (data.changed || []).filter(d => d.error);
            const ok = (data.changed || []).filter(d => !d.error);
            let msg = [];
            if (files.length) {
                msg.push("磁盘已替换 " + data.total + " 处引用（" + ok.length + " 个文件）。" + (data.backup ? "\n备份在：" + data.backup : ""));
                if (bad.length) msg.push("失败 " + bad.length + " 个：" + bad.map(b => b.error).join("; "));
            }
            if (fixCanvas) {
                msg.push(canvasFixed
                    ? "当前画布上的 " + canvasFixed + " 处引用已同步修复，红框会消失，面板会自动重扫。"
                    : "⚠ 画布条目勾选了但没能写入（值可能只在未实例化的子图定义里）。磁盘文件已替换成功；请点「重新扫描」，若还报缺失，打开那个子图后再对本条执行一次替换。");
            }
            void mplAlert(msg.join("\n\n"));
            ov.remove();
            if (typeof onDone === "function") onDone(data, canvasFixed);
        } catch (e) {
            go.disabled = false;
            go.textContent = "替换选中项";
            void mplAlert("替换失败：" + (e.message || e));
        }
    };
}
function mplFileSimilarity(t, f) {
    if (!t || !f) return 0;
    if (t === f) return 100;
    const mn = Math.min(t.length, f.length), mx = Math.max(t.length, f.length);
    if ((f.indexOf(t) >= 0 || t.indexOf(f) >= 0) && mn / mx >= 0.55) return 90;
    const bg = (s) => { const r = new Set(); for (let i = 0; i < s.length - 1; i++) r.add(s.slice(i, i + 2)); return r; };
    const a = bg(t), b = bg(f); let it = 0;
    a.forEach(x => { if (b.has(x)) it++; });
    return Math.round(it / Math.max(1, a.size + b.size - it) * 92 * (mn / mx));
}
// 在所有版本的所有文件里，挑和缺失文件名最像的那个（C站列表接口直接带 files[].name）
function mplCollectBestFile(m, tNorm) {
    let best = { sim: 0, file: "", ver: null, vname: "", vtype: "", baseModel: "" };
    (m.modelVersions || []).forEach(v => (v.files || []).forEach(f => {
        const sim = mplFileSimilarity(tNorm, mplNormFile(f.name));
        if (sim > best.sim) best = { sim, file: f.name, ver: v.id, vname: String(v.name || ""), vtype: String(v.type || ""), baseModel: v.baseModel || "" };
    }));
    return best;
}
async function mplSearchLoraCandidates(name, contextFamilies, preArch) {
    const queries = mplLoraSearchQueries(name);
    const tNorm = mplNormFile(mplStripVersion(String(name || "").split(/[/\\]/).pop()));
    // 目标底座家族：文件名里能认出的 + 调用方给的上下文（画布底模 / 导入来源工作流）
    const targetFams = mplBaseFamilies(name);
    (contextFamilies || []).forEach(f => targetFams.add(f));
    const all = new Map();
    // 本机补丁：放宽回退池——严格结果为 0 时按相似度给前五让用户自己跳转核对（自动化，不让用户手动搜）
    const loose = new Map();
    const creators = new Set();
    const addModels = (models, tag) => (models || []).forEach(m => {
        let bf = mplCollectBestFile(m, tNorm);
        // 标题命中保底：本地名被加过前缀/改过名（尤其是中文抬头）时，文件名可能对不上，
        // 但模型标题里往往保留着原名主体——标题包含缺失名主体（≥3 字符）就给 70 分入榜
        try {
            const tCompact = String(tNorm || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
            const titleCompact = String(m.name || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
            if (tCompact.length >= 3 && titleCompact.indexOf(tCompact) >= 0 && bf.sim < 70) bf.sim = 70;
        } catch (e) {}
        // 跨底座家族的候选直接丢弃（XL/光辉等同一家族互通；任一方认不出则不拦）
        const candFams = mplBaseFamilies([m.name, bf.baseModel, bf.file, bf.vname, (m.tags || []).join(" ")].join(" "));
        const famOk = mplFamiliesCompatible(targetFams, candFams);
        {
            const prevL = loose.get(m.id);
            if (!prevL || bf.sim > prevL.sim) loose.set(m.id, { m, bf, crossFamily: !famOk, sim: bf.sim });
        }
        if (!famOk) return;
        // 作者反查命中的权重略高，但仍以文件名相似度为主
        const score = bf.sim + (tag && tag !== "search" ? 2 : 0);
        const prev = all.get(m.id);
        if (!prev || score > prev.score) {
            const versions = Array.isArray(m.modelVersions) ? m.modelVersions : [];
            const types = versions.map(v => String(v.type || "").toLowerCase());
            all.set(m.id, {
                id: m.id, name: m.name, score,
                sim: bf.sim / 100,
                matchedFile: bf.file,
                // 兼容本地面板字段：文件名 / 版本名 / 版本号
                fileName: bf.file, versionName: bf.vname, versionId: bf.ver,
                baseModel: bf.baseModel, creator: (m.creator || {}).username, tag,
                // 类型以「实际命中文件的版本」为准，避免同一模型多类型版本时按错类型过滤
                type: (bf.vtype || types.find(t => t) || String(m.type || "LoRA")).toLowerCase(),
                mtype: String(m.type || ""),
                red: "https://civitai.red/models/" + m.id,
                civitai: "https://civitai.com/models/" + m.id,
                // 直下需要浏览器里登录过 RED 站；未锁定版本时退回模型页
                download: bf.ver ? ("https://civitai.red/api/download/models/" + bf.ver) : "",
            });
        }
    });
    // ① 先查 CivArchive（civitaiarchive.com）：它支持按【文件名】检索（C站/RED 只按标题），
    //    命中同名文件就是 100%，而且它的 sha256 页里带 model_id / model_version_id，
    //    把域名换成 civitai.red 就是 RED 的模型页，所以命中就直接给候选，后面链路不用再跑。
    //    该站没有 CORS，只能走本机后端代理（Python 侧要带系统代理，后端已处理）。
    // 速度：档案站查询和 RED 的「整串名」查询互不依赖，这里同时发出。
    //    档案站命中就直接返回（RED 那次结果丢弃），没命中时 RED 结果已经在手里，
    //    不用再等一个往返 —— 总耗时变成两者的较大值，而不是相加。
    const fetchUrl = async (url) => {
        // 单条请求 8 秒超时，别让一个卡住的查询拖死整个面板
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 8000);
        try {
            const r = await fetch(url, { signal: ctl.signal });
            return ((await r.json()).items) || [];
        } catch (e) { return []; }
        finally { clearTimeout(timer); }
    };
    const fetchModels = (q, limit) =>
        fetchUrl("https://civitai.red/api/v1/models?query=" + encodeURIComponent(q) + "&limit=" + limit);
    const fullQuery = String(name || "").split(/[/\\]/).pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "").replace(/[_-]+/g, " ").trim();
    // preArch：面板已经用批量接口把这一批的档案站结果一次拿回来了，
    // 这时不再逐条发请求（浏览器对同一主机只有 6 个并发连接，逐条发会被卡成好几批）
    const hasPre = Array.isArray(preArch);
    const archiveRowsP = hasPre ? Promise.resolve(preArch) : (async () => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 18000);
        try {
            const r = await fetch("/malora/lora/archive_search", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name, families: Array.from(targetFams) }), signal: ctl.signal,
            });
            const j = await r.json();
            return (j && j.items) || [];
        } catch (e) { return []; }
        finally { clearTimeout(timer); }
    })();
    // RED 只在「档案站没命中」时才需要；但完全等档案站回来再发，miss 时又要多等一个往返。
    // 折中：档案站 1.2s 内就命中且非空，就不发 RED（省掉一次无用请求，面板 15 条能少发十几发）；
    // 超时或空结果立刻发，miss 路径仍然是重叠的。
    const redFullP = (async () => {
        if (hasPre && preArch.length) return [];   // 批量结果已有命中，不用打 RED
        let archItems = null;
        archiveRowsP.then(v => { archItems = v; });
        await Promise.race([archiveRowsP, new Promise(r => setTimeout(r, 1200))]);
        if (archItems && archItems.length) return [];
        return fetchModels(fullQuery, 100);
    })();
    const archiveRows = await archiveRowsP;
    const archCands = [];
    for (const a of archiveRows) {
        // 底座先在名字/底座字段上判一次：同名但底座不同基本不是同一个东西，直接跳过
        const candFams = mplBaseFamilies([a.name, a.baseModel, a.fileName].join(" "));
        if (!mplFamiliesCompatible(targetFams, candFams)) continue;
        archCands.push({
            id: "ca:" + (a.sha256 || a.fileName), name: a.name || a.fileName,
            score: a.approx ? 40 : (a.relaxed ? 72 : 102),
            // 后端给的 sim 已是真实相似度（hex 别名命中会按文件名差异打分），照实用；
            // 只有在后端确实没给（旧缓存 / 老接口）时才退回近似值——不能给 1，
            // 否则同一模型的不同版本文件会全标 100%，最像的那条也就看不出来了。
            sim: Number.isFinite(Number(a.sim))
                ? Number(a.sim)
                : (a.approx ? 0.6 : (a.relaxed ? 0.95 : 0.99)),
            looseMatch: !!a.relaxed, approx: !!a.approx, matchedFile: a.fileName,
            fileName: a.fileName, versionName: a.versionName || "", versionId: a.versionId,
            baseModel: a.baseModel, creator: a.username, tag: "archive", archivePage: a.pageUrl || "",
            type: String(a.type || "LORA").toLowerCase(), mtype: String(a.type || "LORA"),
            red: a.red || a.pageUrl || "",
            civitai: String(a.red || "").replace("civitai.red", "civitai.com"),
            download: a.download || "",
        });
    }
    // 档案站是按文件名检索，同系列/同前缀会返回好几件作品；只给最像的那一条，
    // 多列几条「长得像但不是同一个模型」的候选容易让人当成不同版本
    if (archCands.length) {
        archCands.sort((a, b) => (Number(b.sim) || 0) - (Number(a.sim) || 0));
        return archCands.slice(0, 1);
    }
    // ② 档案站没有精确同名，再走 C站/RED 标题搜索（整串名那次已经在上面并行跑完了）
    const bestSim = () => Math.max(0, ...Array.from(all.values()).map(x => Number(x.sim) || 0));
    const absorb = (items) => {
        addModels(items, "search");
        items.forEach(m => { if ((m.creator || {}).username) creators.add(m.creator.username); });
    };
    absorb(await redFullP);
    // 关键：limit=10 时热门词（deepseek 这种标题里带它的模型很多）根本轮不到目标模型 ——
    // 实测同一台机器上 query=deepseek&limit=10/20 都返回不到「Krea2 deepseek 蓝色大肥鱼」，
    // 拉到 limit=30 才出现。所以「整串名 + 前两个词根」都用 30 条；整串名已并行发过。
    // 词根查询和「同作者反查」互不依赖，一起发出、谁先回来先吸收（原来是一段一段串行等）。
    const roots = Array.from(new Set([fullQuery].concat(queries.slice(0, 2)))).filter(Boolean)
        .filter(q => q !== fullQuery);
    const rootsP = roots.length
        ? Promise.all(roots.map(q => fetchModels(q, 100)))
        : Promise.resolve([]);
    const users = Array.from(creators).slice(0, 3);
    const authorP = users.length
        ? Promise.all(users.map(u =>
            fetchUrl("https://civitai.red/api/v1/models?username=" + encodeURIComponent(u) + "&limit=100&sort=Newest")))
        : Promise.resolve([]);
    (await rootsP).forEach(items => absorb(items));
    // 作者反查：标题与文件名无关时（HOCF↔Impasto），同作者作品里可能藏着目标文件
    (await authorP).forEach(models => addModels(models, "author"));
    if (bestSim() < 1) {
        const rest = queries.slice(2, 8);
        const packs = await Promise.all(rest.map(q => fetchModels(q, 100)));
        packs.forEach(items => absorb(items));
    }
    // 按相似度百分比排前五；百分比相同的只留分数最高的那条（同百分比重复候选没有意义）
    const seenPct = new Set();
    const out = [];
    Array.from(all.values()).sort((a, b) => b.score - a.score)
        .filter(x => x.score >= 62)
        .forEach(x => {
            const pct = Math.round((x.sim || 0) * 100);
            if (seenPct.has(pct)) return;
            seenPct.add(pct);
            out.push(x);
        });
    if (out.length) return out.slice(0, 5);
    // 本机补丁：严格搜索 0 命中（串作者改过名/加了中文抬头等）→ 自动放宽：
    // 相似度较高且同底座家族的前五（跨家族/完全不像的不列），标「放宽」让用户自己核对
    const LOOSE_SIM_FLOOR = 40;
    const seenPct2 = new Set();
    const looseOut = [];
    Array.from(loose.values()).sort((a, b) => b.sim - a.sim).forEach(L => {
        if (L.crossFamily || L.sim < LOOSE_SIM_FLOOR) return;
        const bf = L.bf, m = L.m;
        const versions = Array.isArray(m.modelVersions) ? m.modelVersions : [];
        const types = versions.map(v => String(v.type || "").toLowerCase());
        const cand = {
            id: m.id, name: m.name, score: L.sim,
            sim: L.sim / 100,
            matchedFile: bf.file, fileName: bf.file, versionName: bf.vname, versionId: bf.ver,
            baseModel: bf.baseModel, creator: (m.creator || {}).username, tag: "放宽",
            type: (bf.vtype || types.find(t => t) || String(m.type || "LoRA")).toLowerCase(),
            mtype: String(m.type || ""),
            red: "https://civitai.red/models/" + m.id,
            civitai: "https://civitai.com/models/" + m.id,
            download: bf.ver ? ("https://civitai.red/api/download/models/" + bf.ver) : "",
            looseMatch: true,
        };
        const pct = Math.round(cand.sim * 100);
        if (seenPct2.has(pct)) return;
        seenPct2.add(pct);
        looseOut.push(cand);
    });
    return looseOut.slice(0, 5);
}

// 注：曾经试过「C站/RED 没有 100% 时去 CivArchive/抱脸 自动补一条」，
// 实测基本命中不到同名文件、还拖慢搜索，已按用户要求撤掉，只保留面板底部的手动「各站搜索」入口。


// 两个 LoRA 名字的相似度（0~1）：给面板里的「百分比」用，按字符 bigram 做 Dice 系数。
// 不套用本机匹配那套「关键片段命中 / 头部加权」的算法——那套是用来做唯一性判定的，
// 拿来算百分比会出现「只命中一个 token 也 100%」的假高分；这里保持“名字整体像不像”的口径。
function mplNameSimilarity(a, b) {
    const norm = (v) => String(v || "")
        .replace(/\\/g, "/").split("/").pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "")
        .toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
    const A = norm(a), B = norm(b);
    if (!A || !B) return 0;
    return mplBigramScore(mplBigramProfile(A), mplBigramProfile(B));
}
function mplMakeCopyButton(url) {
    const b = document.createElement("button");
    b.textContent = "📋";
    b.title = "复制此链接（可自己粘贴到任意浏览器）\n" + url;
    b.style.cssText = "border:1px solid #3a4054;border-radius:4px;background:#222838;color:#b9c6e8;font-size:11px;padding:2px 6px;cursor:pointer;";
    b.onclick = async (e) => {
        e.stopPropagation();
        try { await navigator.clipboard.writeText(url); b.textContent = "✓"; }
        catch (err) {
            const ta = document.createElement("textarea");
            ta.value = url; ta.style.position = "fixed"; ta.style.opacity = "0";
            document.body.appendChild(ta); ta.select();
            try { document.execCommand("copy"); b.textContent = "✓"; } catch (e2) {}
            ta.remove();
        }
        setTimeout(() => { b.textContent = "📋"; }, 1200);
    };
    return b;
}

// 缺失模型补全 / LORA 串导入 / 选择匹配 三处共用的候选行：
// 相似度优先用搜索算出的「文件名相似度」（0~1），旧候选没有就退回名字相似度；
// 按钮统一为 直下（能锁定版本时）/ RED站或C站 / 复制。
function mplCandidateSim(c, rawName) {
    const sim = Number(c && c.sim);
    if (Number.isFinite(sim)) return sim;
    return mplNameSimilarity(rawName, (c && (c.fileName || c.versionName || c.name)) || "");
}
function mplBuildCandidateRow(c, opts) {
    const o = opts || {};
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;gap:10px;padding:5px 0;border-top:1px solid #2a2d38;";
    const left = document.createElement("div");
    left.style.cssText = "flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;";
    const topLine = document.createElement("div");
    topLine.style.cssText = "display:flex;align-items:baseline;gap:6px;min-width:0;";
    const sim = c && !c.error ? mplCandidateSim(c, o.rawName || c.name || "") : 0;
    const simPct = Math.round(sim * 100);
    const pct = document.createElement("span");
    pct.textContent = (o.star ? "★" : "") + (c && c.error ? "--" : simPct + "%");
    pct.style.cssText = (c && !c.error && simPct >= 100)
        // 100% 统一金色徽标；不到 100% 用紫色文字（与来源标签的颜色区分）
        ? "flex:0 0 auto;font-weight:800;font-size:12px;color:#ffd479;background:#332a12;border:1px solid #c9a23f;border-radius:5px;padding:1px 7px;letter-spacing:.3px;box-shadow:0 0 8px rgba(201,162,63,.35);"
        : "flex:0 0 auto;font-weight:700;font-size:12px;color:" + (c && c.error ? "#8b93a3" : "#c6a9ff") + ";";
    pct.title = c && c.error ? "" : "候选下载文件名与缺失名字的相似度（按整个文件名逐字比对，只有完全同名才是 100%；★ 为最相近）";
    const title = document.createElement("span");
    title.textContent = c && c.error
        ? ("读取失败: " + c.error)
        : ("（" + ((c && c.name) || "?") + (c && c.type ? " [" + String(c.type).replace(/^lora$/i, "LoRA") + "]" : "") + "）");
    title.style.cssText = "flex:0 1 auto;min-width:0;max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:"
        + (c && c.error ? "#ef8a98" : "#c9cbd6") + ";";
    title.title = c && c.error ? String(c.error) : String((c && c.name) || "");
    // 和「本地匹配」区分：网络候选统一用蓝色标签；档案站（CivArchive）命中是文件名维度，单独标金色
    const netTag = document.createElement("span");
    const isArchive = !!(c && c.tag === "archive");
    const isApprox = !!(c && c.approx);
    if (isApprox) {
        netTag.textContent = isArchive ? "档案站·近似" : "近似";
        netTag.title = "精确同名和放宽都没命中，这是按最有辨识度的关键词搜出来的近似项（可能跨底座/不同版本）——只供参考，请点开模型页自己核对";
        netTag.style.cssText = "flex:0 0 auto;font-weight:700;font-size:11px;color:#b8c4e8;background:#232838;border:1px dashed #5a6a92;border-radius:4px;padding:0 5px;line-height:16px;";
    } else {
        if (c && c.looseMatch) {
            netTag.textContent = "放宽";
            netTag.title = "严格搜索没有结果，这是自动放宽后相似度较高且同底座家族的候选——仅供参考，请点 RED站/C站 打开模型页自己核对是否同款";
        } else netTag.title = "";
        netTag.textContent = isArchive ? (c.looseMatch ? "档案站·放宽" : "档案站") : (c && c.looseMatch ? "放宽" : "网络");
        netTag.style.cssText = isArchive
            ? "flex:0 0 auto;font-weight:700;font-size:11px;color:#ffd479;background:#332a12;border:1px solid #c9a23f;border-radius:4px;padding:0 5px;line-height:16px;"
            : "flex:0 0 auto;font-weight:700;font-size:11px;color:#9fc0ff;background:#1c2740;border:1px solid #4a6ca8;border-radius:4px;padding:0 5px;line-height:16px;";
    }
    topLine.append(netTag, pct, title);
    if (!c || c.error) {
        left.appendChild(topLine);
        row.appendChild(left);
        return row;
    }
    const ver = c.versionName || (c.versionId ? ("v" + c.versionId) : "");
    const fileName = document.createElement("div");
    fileName.textContent = (c.fileName ? ("文件名: " + c.fileName) : "文件名：点开模型页可见")
        + (ver ? ("　· 版本: " + ver) : "");
    fileName.style.cssText = "font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:"
        + (simPct >= 100 ? "#cfe0ff" : c.fileName ? "#9fc0ff" : "#7f8794") + ";";
    fileName.title = (c.fileName || "") + (ver ? ("  [" + ver + "]") : "");
    left.append(topLine, fileName);
    row.appendChild(left);
    const primary = c.red || c.civitai || c.url || "";
    // 直下：直接用系统浏览器下载（复用 RED 站登录态）
    if (c.download) {
        const dl = mplMakeLinkButton("直下", c.download, true);
        dl.title = "直接用浏览器下载（浏览器里需登录过 RED 站）";
        row.appendChild(dl);
    }
    const a1 = mplMakeLinkButton(c.red ? "RED站" : "C站", primary, true);
    a1.title = "优先用 RED 站打开" + (c.civitai ? "；C站同 ID：" + c.civitai : "");
    row.append(a1, mplMakeCopyButton(primary));
    return row;
}

// 下载入口面板里的「本地已有」提示：只显示一条（解析器已限制 ≥70% 才给候选）
function mplBuildLocalInfoRow(local, onFix) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;gap:8px;padding:5px 0;flex-wrap:wrap;";
    const tag = document.createElement("span");
    tag.textContent = local.approxLocal ? "本地近似" : "本地";
    tag.title = local.approxLocal
        ? "本机名字最像的文件（词重叠度高，但不是精确同名，也不是自动匹配结果）——自己核对是不是同一个"
        : "本机已有同名/高相似文件";
    tag.style.cssText = local.approxLocal
        ? "flex:0 0 auto;font-weight:700;font-size:11px;color:#9fb8a8;background:#1b2620;border:1px dashed #4e6a58;border-radius:4px;padding:0 5px;line-height:16px;"
        : "flex:0 0 auto;font-weight:700;font-size:11px;color:#7dffab;background:#12351f;border:1px solid #3ddc84;border-radius:4px;padding:0 5px;line-height:16px;";
    const simPct = local.exact ? 100 : (Number.isFinite(local.sim) ? Math.round(local.sim * 100) : null);
    const pct = document.createElement("span");
    pct.textContent = simPct === null ? "近似" : (simPct >= 100 ? "100%" : ("★" + simPct + "%"));
    pct.style.cssText = (simPct !== null && simPct >= 100)
        ? "flex:0 0 auto;font-weight:800;font-size:12px;color:#ffd479;background:#332a12;border:1px solid #c9a23f;border-radius:5px;padding:1px 7px;letter-spacing:.3px;box-shadow:0 0 8px rgba(201,162,63,.35);"
        : "flex:0 0 auto;font-weight:700;font-size:12px;color:#c6a9ff;";
    const txt = document.createElement("span");
    txt.textContent = local.name;
    txt.style.cssText = "flex:1 1 200px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#a9f7c3;font-size:12px;";
    txt.title = local.name;
    row.append(tag, pct, txt);
    // 有修复回调（缺失 LoRA 面板）时给一个「本地匹配」按钮：
    // 把这个缺失名字换成上面的本地文件，权重不动
    if (typeof onFix === "function") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "本地匹配";
        btn.title = local.exact
            ? "把引用换成这个本地文件（权重不变）"
            : "这是近似匹配（不是同名文件），改之前请自己确认一下";
        btn.style.cssText = "flex:0 0 auto;border:1px solid #3ddc84;border-radius:5px;background:#1f3d2b;color:#7dffab;font-size:11.5px;font-weight:700;padding:2px 9px;cursor:pointer;";
        btn.onclick = (e) => {
            e.stopPropagation();
            try { onFix(local.name); } catch (err) { console.warn("[MA Loader] 本地匹配失败:", err); }
            btn.textContent = "已替换";
            btn.disabled = true;
            btn.style.opacity = "0.65";
            btn.style.cursor = "default";
        };
        row.append(btn);
    }
    return row;
}

// 近似候选只在「确实什么都没有」时才给：网络已有精确/放宽命中，
// 或本机已有 ≥70% 的匹配，就把近似那条撤掉——不然它会跟更像的结果并列，反而误导。
function mplDropApproxWhenBetterCands(cands, local) {
    const list = cands || [];
    if (!list.length) return list;
    const strongLocal = !!(local && (local.exact || (Number.isFinite(local.sim) && local.sim >= 0.7)));
    const hasRealNet = list.some(c => c && !c.error && !c.approx && mplCandidateSim(c, "") >= 0.7);
    if (!strongLocal && !hasRealNet) return list;
    return list.filter(c => !(c && c.approx));
}

// 加入节点前：有未定位 LoRA 才弹；返回 'links' / 'add' / null(取消)
function mplConfirmMissingLinks(count) {
    return new Promise((resolve) => {
        document.querySelectorAll(".mpl-confirm-missing-overlay").forEach(e => e.remove());
        const ov = document.createElement("div");
        ov.className = "mpl-confirm-missing-overlay";
        ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10080;display:flex;align-items:center;justify-content:center;";
        const box = document.createElement("div");
        box.style.cssText = "width:min(460px,92vw);background:#1e1f26;border:1px solid #3b3d49;border-radius:12px;padding:16px 18px;color:#e8e8ee;font:13px system-ui,sans-serif;box-shadow:0 18px 50px rgba(0,0,0,.65);";
        const h = document.createElement("div");
        h.textContent = "还有 " + count + " 个 LoRA 本机未找到";
        h.style.cssText = "font-size:15px;font-weight:700;color:#f2f3f7;margin-bottom:8px;";
        const p = document.createElement("div");
        p.textContent = "先查找下载入口，还是直接确认加入？直接加入的话，运行时这些 LoRA 会提示缺模型。";
        p.style.cssText = "color:#9aa3b2;font-size:12.5px;line-height:1.6;margin-bottom:14px;";
        const row = document.createElement("div");
        row.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";
        const linksBtn = document.createElement("button");
        linksBtn.type = "button"; linksBtn.textContent = "查找缺失 LoRA 链接";
        linksBtn.style.cssText = "padding:6px 14px;border-radius:7px;border:1px solid #4a6ca8;background:#1c2740;color:#9fc0ff;cursor:pointer;font-size:12.5px;font-weight:600;";
        // 确认加入：金色，放在查找缺失链接的右边
        const addBtn = document.createElement("button");
        addBtn.type = "button"; addBtn.textContent = "确认加入";
        addBtn.style.cssText = "padding:6px 14px;border-radius:7px;border:1px solid #c9a23f;background:#332a12;color:#ffd479;cursor:pointer;font-size:12.5px;font-weight:700;";
        const done = (v) => {
            document.removeEventListener("keydown", onKey, true);
            ov.remove();
            resolve(v);
        };
        linksBtn.onclick = () => done("links");
        addBtn.onclick = () => done("add");
        const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(null); } };
        row.append(linksBtn, addBtn);
        box.append(h, p, row);
        ov.appendChild(box);
        ov.addEventListener("click", (e) => { if (e.target === ov) done(null); });
        document.body.appendChild(ov);
        document.addEventListener("keydown", onKey, true);
    });
}

// ---------------------------------------------------------------------------
// Debug switch (frontend)
// ---------------------------------------------------------------------------
// 用途：在浏览器端打印诊断日志，排查「旧工作流污染」「隐藏 widget 注入」「模式字段错位」等问题。
//
// 开启方式（任选其一）：
// 1) 浏览器控制台执行并刷新页面：
//    localStorage.setItem('MAGIC_ASSISTANT_DEBUG', '1'); location.reload();
// 2) URL 参数（临时）：在 ComfyUI 页面地址后追加：
//    ?MAGIC_ASSISTANT_DEBUG=1
// 3) 代码临时开启：在控制台执行：
//    window.MAGIC_ASSISTANT_DEBUG = true
//
// 关闭方式：
//    localStorage.removeItem('MAGIC_ASSISTANT_DEBUG'); location.reload();
//
// 注意：开启后会打印较多日志，建议仅在排障期间启用。
const MPL_DEBUG_KEY = "MAGIC_ASSISTANT_DEBUG";
function mplIsDebugEnabled() {
    try {
        if (window.MAGIC_ASSISTANT_DEBUG === true) return true;
        const qs = new URLSearchParams(window.location.search || "");
        const qv = (qs.get(MPL_DEBUG_KEY) || "").trim().toLowerCase();
        if (["1", "true", "yes", "y", "on"].includes(qv)) return true;
        const lv = (localStorage.getItem(MPL_DEBUG_KEY) || "").trim().toLowerCase();
        return ["1", "true", "yes", "y", "on"].includes(lv);
    } catch (e) {
        return false;
    }
}
function mplDebugLog(...args) {
    if (mplIsDebugEnabled()) console.log("[MagicAssistant DEBUG]", ...args);
}

// 全局LoRA图片缓存（类似参考代码的loraImages）
let loraImagesCache = {};
let loraNamesCache = null;
let loraNamesOptionsCache = [];
// LORA 串导入的来源底座家族（来自导入的工作流/图片元数据），手动改文本时清空
let _mplStringImportFams = null;
let loraNamesLoadPromise = null;

// 统一的线性 SVG 图标库（stroke=currentColor，跟随文字色，风格统一）
const MPL_ICONS = {
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    download: '<path d="M12 3v12"/><polyline points="6 11 12 17 18 11"/><line x1="4" y1="21" x2="20" y2="21"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    folderPlus: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/>',
    folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>',
    close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>',
    refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    target: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
    palette: '<circle cx="13.5" cy="6.5" r="1"/><circle cx="17.5" cy="10.5" r="1"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="6.5" cy="12.5" r="1"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>',
    grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
    list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    tag: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>',
    sort: '<polyline points="7 4 7 20"/><polyline points="3 8 7 4 11 8"/><polyline points="17 20 17 4"/><polyline points="21 16 17 20 13 16"/>',
    chevronDown: '<polyline points="6 9 12 15 18 9"/>',
    chevronRight: '<polyline points="9 18 15 12 9 6"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z"/><circle cx="12" cy="12" r="3"/>',
    eyeCute: '<ellipse cx="12" cy="12" rx="9" ry="6.2"/><circle cx="12" cy="12" r="2.8"/>',
    /* 已忽略态：圈里只剩一道斜杠（去掉眼睛本体） */
    slashOnly: '<line x1="2.8" y1="2.8" x2="21.2" y2="21.2"/>',
    eyeOff: '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>',
    paste: '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/>'
};
function mplIcon(name, size) {
    const body = MPL_ICONS[name];
    if (!body) return "";
    const s = size || 16;
    return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-3px;flex:0 0 auto;">${body}</svg>`;
}

function mplIsMaNode(node) {
    return !!node && (node.type === NODE_NAME || node.constructor?.type === NODE_NAME);
}
function mplMaNodes() {
    return (app?.graph?._nodes || []).filter(mplIsMaNode);
}
function mplPickTopbarMaNode() {
    const selected = app?.canvas?.selected_nodes;
    const selectedNodes = selected instanceof Map ? [...selected.values()] : Object.values(selected || {});
    return selectedNodes.find(mplIsMaNode) || mplMaNodes()[0] || null;
}
function mplOpenTopbarLoraModal() {
    let node = mplPickTopbarMaNode();
    if (!node) {
        // 画布上没有加载器节点时，用一个不入图的临时实例承载弹窗：
        // 页面照样能浏览/搜索/看信息，点「添加」时会把它真正放进画布
        try {
            node = LiteGraph.createNode(NODE_NAME);
            if (node && !node.loraData) node.loraData = { loras: [], folders: [] };
            if (node) node.__mplEphemeral = true;
        } catch (e) {
            node = null;
        }
    }
    if (!node) {
        void mplAlert("无法打开 LoRA 列表");
        return;
    }
    node.showAddLoraModal({ fromTopbar: true, targetNodeId: node.id });
}

// 顶栏 M 菜单里的「LORA 串导入」：和 LoRA 模型一样，画布没有 MA 加载器时用临时实例撑着，
// 加入节点时再把它真正放进画布中央。
function mplOpenTopbarLoraString() {
    _mplStringImportFams = null;   // 每次打开都从干净状态开始，等导入文件时再推断底座家族
    const maNodes = mplMaNodes();
    let node = mplPickTopbarMaNode();
    if (!node) {
        try {
            node = LiteGraph.createNode(NODE_NAME);
            if (node && !node.loraData) node.loraData = { loras: [], folders: [] };
            if (node) node.__mplEphemeral = true;
        } catch (e) {
            node = null;
        }
    }
    if (!node) {
        void mplAlert("无法打开 LORA 串导入");
        return;
    }
    if (node.__mplEphemeral && typeof node.updateWidget === "function") {
        const origUpdate = node.updateWidget.bind(node);
        node.updateWidget = function(...args) {
            const r = origUpdate(...args);
            mplPlaceEphemeralNode(node);
            return r;
        };
    }
    // 画布上有多个 MA 加载器时，弹窗里给出「添加到哪个加载器」下拉
    const targets = maNodes.indexOf(node) >= 0 ? maNodes.slice() : (maNodes.length ? maNodes.concat([node]) : [node]);
    node.showLoraStringModal({ targets: targets.length > 1 ? targets : null });
}

// 画布上没有 MA 加载器时，顶栏弹窗是用一个「不入图」的临时实例撑着的。
// 用户点「添加」就把这个实例真正放进画布（落在视口中央），选中它。
function mplPlaceEphemeralNode(node) {
    if (!node || node.__mplEphemeral !== true) return node;
    const graph = app && app.graph;
    if (!graph) return node;
    try {
        let cx = 0;
        let cy = 0;
        try {
            const canvas = app.canvas;
            // 屏幕像素 → 画布坐标：(pos + offset) * scale = screen，反过来解一次。
            // 不要用 convertOffsetToCanvas：它按 canvas 内部像素（含 DPR）算，
            // 结果会偏到左边半屏，新节点就跑到视野外了。
            const el = canvas?.canvas || canvas?.el;
            const rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            const scale = canvas?.ds?.scale || 1;
            const offset = canvas?.ds?.offset || [0, 0];
            const screenCx = rect ? rect.width / 2 : 450;
            const screenCy = rect ? rect.height / 2 : 300;
            cx = screenCx / scale - offset[0];
            cy = screenCy / scale - offset[1];
        } catch (e) { /* ignore */ }
        const size = node.size || [360, 240];
        node.pos = [Math.round(cx - size[0] / 2), Math.round(cy - size[1] / 2)];
        node.id = -1;
        delete node.__mplEphemeral;
        graph.add(node);
        try { app.canvas?.selectNode?.(node); } catch (e) { /* ignore */ }
        try { node.setDirtyCanvas?.(true, true); } catch (e) { /* ignore */ }
        try { graph.setDirtyCanvas?.(true, true); } catch (e) { /* ignore */ }
        mplFlash("已添加 MA 加载器到画布", 2400);
        return node;
    } catch (error) {
        console.error("[MA Loader] 把临时节点放进画布失败:", error);
        node.__mplEphemeral = true;
        return node;
    }
}

// ===== 顶栏 M 菜单里的「缺失模型补全」 =====
// 扫画布上所有真正参与运行的加载器（静音/旁路、没接下游、MA 里被忽略或未勾选的不算），
// 把本地缺的模型按类型分类列出，每个只给 1 条 RED/C站候选 + 各站手动搜索。
const MPL_MISSING_WIN_KEY = "MA_MISSING_WIN";
const MPL_MODEL_FOLDER_MAP = {
    lora_name: "loras",
    ckpt_name: "checkpoints",
    unet_name: "diffusion_models",
    clip_name: "text_encoders",
    clip_name1: "text_encoders",
    clip_name2: "text_encoders",
    clip_name3: "text_encoders",
    vae_name: "vae",
    control_net_name: "controlnet",
    upscale_model_name: "upscale_models",
    clip_vision_name: "clip_vision",
    style_model_name: "style_models",
};
const MPL_FOLDER_KIND = {
    loras: "LoRA",
    checkpoints: "Checkpoint",
    diffusion_models: "UNet",
    text_encoders: "CLIP",
    vae: "VAE",
    controlnet: "ControlNet",
    upscale_models: "放大模型",
    clip_vision: "CLIP Vision",
    style_models: "Style",
};
const MPL_KIND_ORDER = ["LoRA", "Checkpoint", "UNet", "CLIP", "VAE", "ControlNet", "放大模型", "CLIP Vision", "Style"];
const _mplModelListCache = {}; // folder -> Set(归一化后的相对路径)
const _mplModelRawCache = {};  // folder -> 原始相对路径数组（本地候选要拿到真实大小写，方便直接修复）
let _mplAllModelRaw = [];

const MPL_MODEL_EXT_RE = /\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i;
let _mplAllModelSet = null;        // 所有模型目录的并集，用于「不认识的控件」兜底判断
let _mplFolderNames = null;

function mplModelKey(name) {
    return String(name || "").replace(/\\/g, "/").trim().toLowerCase();
}

// 本机补丁（12/03）：找出「同名文件在别的子目录」的情况——别人的工作流目录结构不一样时，
// 引用里的相对路径对不上本机，但文件其实在（比如 krea2\xxx.safetensors 被写成 vvvv\xxx.safetensors）。
// 返回本机真实相对路径；一个都对不上时返回 null（那就是真缺失）。
function mplAltModelPath(name, folder) {
    const raw = String(name || "").trim();
    if (!raw) return null;
    const list = (folder && _mplModelRawCache[folder]) || [];
    if (!list.length) return null;
    const key = mplModelKey(raw);
    if (list.some(n => mplModelKey(n) === key)) return null;      // 精确存在，不算路径问题
    const base = key.split("/").pop();
    const cand = list.filter(n => mplModelKey(n).split("/").pop() === base);
    if (!cand.length) return null;
    // 有多个同名文件时只给「最可能是它的那个」：优先末级目录名一致的
    const dir = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "";
    const sameDir = cand.filter(n => mplModelKey(n).slice(0, Math.max(0, mplModelKey(n).lastIndexOf("/"))) === dir);
    if (sameDir.length === 1) return sameDir[0];
    return cand.length === 1 ? cand[0] : null;
}

function mplLooksLikeModelFile(v) {
    return typeof v === "string" && MPL_MODEL_EXT_RE.test(v.trim()) && v.trim().toLowerCase() !== "none";
}

// 把控件值（可能是字符串、对象、数组或 JSON 字符串）里的模型文件名全掏出来
function mplDeepModelStrings(value, out, depth = 0) {
    if (depth > 4 || value == null) return out;
    if (typeof value === "string") {
        const s = value.trim();
        if (mplLooksLikeModelFile(s)) { out.push(s); return out; }
        if ((s.startsWith("[") || s.startsWith("{")) && s.length < 400000) {
            try { mplDeepModelStrings(JSON.parse(s), out, depth + 1); } catch (e) {}
        }
        return out;
    }
    if (Array.isArray(value)) { value.forEach(v => mplDeepModelStrings(v, out, depth + 1)); return out; }
    if (typeof value === "object") {
        if (mplLooksLikeModelFile(value.name)) out.push(value.name);
        if (mplLooksLikeModelFile(value.lora)) out.push(value.lora);
        Object.values(value).forEach(v => mplDeepModelStrings(v, out, depth + 1));
    }
    return out;
}

// 控件名/路径里看不出来是哪类模型时，按关键字猜（ZML 这类堆叠加载器的控件名千奇百怪）
function mplGuessKind(widgetName, value) {
    const s = (String(widgetName || "") + " " + String(value || "")).toLowerCase();
    if (/control/.test(s)) return "ControlNet";
    if (/upscale|esrgan/.test(s)) return "放大模型";
    if (/clip[_\s]?vision/.test(s)) return "CLIP Vision";
    if (/vae/.test(s)) return "VAE";
    if (/lora|lyco/.test(s)) return "LoRA";
    if (/ckpt|checkpoint/.test(s)) return "Checkpoint";
    if (/unet|diffusion/.test(s)) return "UNet";
    if (/clip|text[_\s]?encoder|t5|llm/.test(s)) return "CLIP";
    return "其他模型";
}

async function mplLoadAllModels() {
    if (_mplAllModelSet) return _mplAllModelSet;
    const set = new Set();
    try {
        const resp = await fetch("/models");
        const folders = await resp.json();
        _mplFolderNames = Array.isArray(folders) ? folders : [];
        const lists = await Promise.all(_mplFolderNames.map(async f => {
            try {
                const r = await fetch("/models/" + encodeURIComponent(f));
                return await r.json();
            } catch (e) { return []; }
        }));
        lists.forEach((list, i) => {
            const folder = _mplFolderNames[i];
            const raw = Array.isArray(list) ? list : [];
            _mplModelRawCache[folder] = raw.filter(n => MPL_MODEL_EXT_RE.test(String(n || "")));
            _mplModelListCache[folder] = new Set(raw.map(mplModelKey));
            _mplModelListCache[folder].forEach(n => set.add(n));
            raw.forEach(n => {
                if (!MPL_MODEL_EXT_RE.test(String(n || ""))) return;
                if (!_mplAllModelRaw.includes(n)) _mplAllModelRaw.push(n);
            });
        });
    } catch (e) {
        console.warn("[MA Loader] 读取模型总表失败:", e);
    }
    _mplAllModelSet = set;
    return set;
}

async function mplLoadModelFolder(folder) {
    if (_mplModelListCache[folder]) return _mplModelListCache[folder];
    const set = new Set();
    try {
        const resp = await fetch("/models/" + encodeURIComponent(folder));
        const list = await resp.json();
        const raw = Array.isArray(list) ? list : [];
        _mplModelRawCache[folder] = raw.filter(n => MPL_MODEL_EXT_RE.test(String(n || "")));
        raw.forEach(n => set.add(mplModelKey(n)));
    } catch (e) {
        console.warn("[MA Loader] 读取模型目录失败:", folder, e);
    }
    _mplModelListCache[folder] = set;
    return set;
}

// 本地候选：直接复用「LORA串导入」里那套模糊匹配（bigram + 关键片段打分，
// 0.83 以上直接认定、0.50 以上给建议），比单纯字符相似度靠谱。
// 唯一不同：这里按缺失模型所在的目录找，避免把别的目录里的同名文件当候选。
// 缺失面板的本地候选：直接复用 LORA 串导入的解析器，保证两处判定口径一致。
// - 精确命中（同路径，或同名文件在别的子目录）→ exact，可一键修复
// - 解析器自动认定的近似文件 → 给出该文件，sim 为可信度，需要用户点按钮确认
// - 只是候选里最像的 → 给出最高分候选，sim 同理，同样需要用户确认
function mplBestLocalMatch(name, rawList, contextFamilies) {
    const w = String(name || "").trim();
    if (!w) return null;
    const list = (rawList || []).filter(Boolean);
    if (!list.length) return null;
    try {
        // 本机补丁：取多个候选（默认 top1，这里要 top5 供面板勾选）
        const r = mplResolveLoraFileName(w, list, contextFamilies, 5);
        if (r && r.found && !r.fuzzy) {
            return { name: r.name, sim: 1, exact: true, all: [{ name: r.name, sim: 1, exact: true }] };
        }
        const cands = (r && r.candidates) || [];
        if (cands.length) {
            const all = cands.map(c => ({ name: c.name, sim: Math.max(0, Math.min(0.99, c.score)), exact: false }));
            const top = all[0];
            return { name: top.name, sim: top.sim, exact: false, fuzzy: !!(r && r.fuzzy), all };
        }
        if (r && r.found && r.fuzzy && r.name) {
            return { name: r.name, sim: null, exact: false, fuzzy: true, all: [{ name: r.name, sim: null, exact: false }] };
        }
    } catch (e) {
        console.warn("[MA Loader] 本地匹配失败:", e);
    }
    return null;
}

// 精度词：只对「底座 / CLIP」做兼容放宽——能跑 fp8 的显卡一定能跑 int8，
// 反过来 int8 的卡不一定支持 fp8，所以只允许 fp8 → int8 这一个方向。
const MPL_QUANT_WORDS = new Set([
    "fp8", "fp8scaled", "fp8e4m3fn", "mxfp8", "nvfp4", "fp4", "fp16", "fp32", "bf16",
    "int8", "int4", "q8", "q4", "convrot", "scaled", "gguf",
]);
function mplQuantOf(name) {
    const toks = String(name || "").replace(/\\/g, "/").split("/").pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "")
        .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([0-9])([A-Za-z])/g, "$1 $2")
        .toLowerCase().split(/[^a-z0-9]+/);
    const order = [
        ["mxfp8", "mxfp8"], ["nvfp4", "nvfp4"], ["fp4", "fp4"], ["int4", "int4"],
        ["fp16", "fp16"], ["bf16", "bf16"], ["fp32", "fp32"],
        ["int8", "int8"], ["fp8", "fp8"], ["fp8scaled", "fp8"], ["fp8e4m3fn", "fp8"],
    ];
    for (const [word, cls] of order) if (toks.includes(word)) return cls;
    return "";   // scaled / convrot / gguf 只是打包方式，不算精度
}
function mplQuantCompatible(target, cand) {
    if (!target || !cand) return true;             // 任一边没精度词就不限制
    if (target === cand) return true;
    // 只放宽「高精度 → int8」：int8 是所有卡都能跑的兜底格式，
    // fp8 / mxfp8 / nvfp4 这些新格式的卡必然也能跑 int8；反过来不行
    if (cand === "int8" && (target === "fp8" || target === "mxfp8" || target === "nvfp4")) return true;
    return false;
}

// 底座 / CLIP 用的停用词：只去掉发布渠道、后缀这类纯噪音。
// 注意不能沿用 LoRA 那张表——那张表里有 krea2 / turbo / fp8，底模正是靠这些词区分具体版本的
// （krea2_turbo_fp8_scaled vs krea2_turbo_nvfp4 全靠 turbo/精度词对齐）。
const MPL_BASE_GENERIC_WORDS = new Set([
    "safetensors", "ckpt", "pt", "pth", "bin", "gguf", "model", "base", "the", "and", "for",
    "official", "comfy", "org", "comfyanonymous", "raw", "lora",
]);
// 本地近似：精确匹配 / 同家族匹配都失败时，按词重叠给最像的几个本地文件。
// 只做「提示」用途（红色名字旁边列出来让你自己看），不会自动替换引用。
// opts.quantSwap=true（只给底座 / CLIP 模型用）：比词时忽略精度词，并按 fp8≈int8 单向放宽。
function mplApproxLocalMatches(name, rawList, contextFamilies, n, opts) {
    const quantSwap = !!(opts && opts.quantSwap);
    const stem = (v) => String(v || "").replace(/\\/g, "/").split("/").pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
    const stop = quantSwap ? MPL_BASE_GENERIC_WORDS : MPL_GENERIC_LORA_WORDS;
    const toks = (v) => stem(v)
        .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([0-9])([A-Za-z])/g, "$1 $2")
        .toLowerCase().split(/[^a-z0-9]+/)
        .filter(t => t.length >= 2 && !stop.has(t));
    const stripQuant = (set) => {
        if (!quantSwap) return set;
        const s = new Set(set);
        MPL_QUANT_WORDS.forEach(q => s.delete(q));
        return s;
    };
    const tq = quantSwap ? mplQuantOf(name) : "";
    const tset = stripQuant(new Set(toks(name)));
    if (!tset.size) return [];
    // 同身份判定：把精度词、渠道词、打包词都拿掉后，两个名字剩下的词完全一样
    //（krea2_turbo_fp8_scaled 与 krea2_turbo_int8_convrot 去掉精度后都是 krea2_turbo，
    //  就是同一个官方底模的不同量化格式）→ 直接算近似，且排最前
    const identKey = (set) => Array.from(set).sort().join("|");
    const tkey = quantSwap ? identKey(tset) : "";
    const tf = contextFamilies && contextFamilies.size ? contextFamilies : null;
    const out = [];
    (rawList || []).forEach((f) => {
        if (!f) return;
        if (quantSwap && !mplQuantCompatible(tq, mplQuantOf(f))) return;   // int8 想拿 fp8 顶替不算近似
        const fset = stripQuant(new Set(toks(f)));
        let shared = 0;
        fset.forEach(t => { if (tset.has(t)) shared++; });
        if (!shared) return;
        const sameIdent = !!(tkey && identKey(fset) === tkey) ? 1 : 0;
        const fams = mplBaseFamilies(f);
        const sameFam = (tf && fams.size && Array.from(tf).some(x => fams.has(x))) ? 1 : 0;
        const dice = (2 * shared) / (tset.size + fset.size);
        out.push({ name: f, sim: Math.min(0.6, dice), exact: false, approxLocal: true,
                   _k: [sameIdent, sameFam, shared, dice] });
    });
    out.sort((a, b) => b._k[0] - a._k[0] || b._k[1] - a._k[1] || b._k[2] - a._k[2] || b._k[3] - a._k[3]);
    return out.slice(0, n || 2);
}

function mplModelMissing(name, set) {
    const key = mplModelKey(name);
    if (!key || !/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i.test(key)) return false;
    if (set.has(key)) return false;
    // 和 ComfyUI 的解析口径对齐：folder_paths.get_full_path 只是把控件值当作
    // 「相对模型根目录的路径」直接拼，不会拿裸文件名或路径后缀去子目录里搜索。
    // 所以模型在 krea2/ 下、控件里只写文件名（或前缀写错）时，运行就是找不到，
    // 这里也必须按精确路径判定，否则会漏报。
    return true;
}

// ===== 缺失模型「一键修复」记录 =====
// 只作日志/排查用，不再参与任何自动改写：刷新后不自动重放（用户要求撤销该机制）。
const MPL_FIXMAP_KEY = "MA_MISSING_FIXMAP";

function mplFixMapLoad() {
    try { return JSON.parse(localStorage.getItem(MPL_FIXMAP_KEY) || "{}") || {}; } catch (e) { return {}; }
}

// 在节点所有字符串里替换名字（JSON 串按结构改，避免转义错乱）
function mplReplaceNameEverywhere(node, oldName, newName) {
    let changed = 0;
    // 名称里的目录分隔符可能一边是 \ 一边是 /，比较时统一
    const norm = (v) => String(v == null ? "" : v).replace(/\\/g, "/").replace(/\/+/g, "/");
    const oldNorm = norm(oldName);
    const same = (v) => typeof v === "string" && (v === oldName || norm(v) === oldNorm);
    const fixJson = (s) => {
        let data = null;
        try { data = JSON.parse(s); } catch (e) { return null; }
        let hits = 0;
        const walk = (o) => {
            if (Array.isArray(o)) { o.forEach(walk); return; }
            if (!o || typeof o !== "object") return;
            if (same(o.name)) { o.name = newName; hits += 1; }
            if (same(o.lora)) { o.lora = newName; hits += 1; }
            Object.values(o).forEach(walk);
        };
        walk(data);
        return hits ? { text: JSON.stringify(data), hits } : null;
    };
    const fix = (s) => {
        if (typeof s !== "string") return s;
        const t = s.trim();
        // JSON 文本里反斜杠会被转义（"vvvv\\\\Krea..."），不能用 indexOf 先拦；
        // 必须解析后按 value 比较，否则 Windows 路径永远对不上
        if (t.startsWith("[") || t.startsWith("{")) {
            const r = fixJson(s);
            if (r) { changed += r.hits; return r.text; }
        }
        if (s.indexOf(oldName) >= 0) {
            // 已经修过：newName 常把 oldName 当后缀（krea2\file），
            // 再替换就会变成 krea2\krea2\file —— 每次刷新叠一层目录的根因
            if (s.indexOf(newName) >= 0) {
                // 但当前值若已经是「同目录重复多次 + 旧文件名」的坏值，收敛成正确路径一次
                const segs = s.replace(/\\/g, "/").trim().split("/");
                const oldBase = oldName.replace(/\\/g, "/").split("/").pop();
                if (segs.length > 2 && segs[segs.length - 1] === oldBase
                    && segs.slice(0, -1).every(p => p === segs[0])) {
                    changed += 1;
                    return newName;
                }
                return s;
            }
            changed += 1;
            return s.split(oldName).join(newName);
        }
        // 分隔符写法不一致时按归一化再试一次
        if (oldNorm && norm(s).indexOf(oldNorm) >= 0) {
            const pattern = oldNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\//g, "[\\\\/]+");
            changed += 1;
            return s.replace(new RegExp(pattern, "g"), newName);
        }
        return s;
    };
    (node.widgets || []).forEach(w => {
        if (typeof w?.value !== "string") return;
        const next = fix(w.value);
        w.value = next;
        // WeiLin 这类节点把真实数据放在 textarea 的 value 上，只改 widget.value
        // 不会同步回去；这里一并写 element，触发它自己的通知机制
        try {
            const el = w.element;
            if (el && typeof el.value === "string" && el.value !== next
                && (el.value.indexOf(oldName) >= 0 || (oldNorm && norm(el.value).indexOf(oldNorm) >= 0))) {
                el.value = next;
            }
        } catch (e) {}
    });
    if (Array.isArray(node.widgets_values)) {
        for (let i = 0; i < node.widgets_values.length; i++) node.widgets_values[i] = fix(node.widgets_values[i]);
    } else if (typeof node.widgets_values === "string") {
        node.widgets_values = fix(node.widgets_values);
    }
    return changed;
}

function mplNodeHasDownstream(node) {
    return (node?.outputs || []).some(o => {
        if (!o) return false;
        if (Array.isArray(o.links)) return o.links.length > 0;
        return typeof o.links === "number" ? o.links >= 0 : false;
    });
}

// 节点是否「在用」：没静音/旁路，且至少有一根线（进线或出线）—— 和 Sidebar-Manager 的缺失模型面板一个口径
// lenient=true 时忽略静音/旁路（面板勾了「含静音/旁路」时用）
function mplNodeLinked(node, lenient) {
    if (!node) return false;
    if (!lenient && (node.mode === 2 || node.mode === 4)) return false;
    const ins = node.inputs || [];
    const outs = node.outputs || [];
    return ins.some(i => i && i.link != null)
        || outs.some(o => o && ((Array.isArray(o.links) && o.links.length) || o.link != null));
}

// 画布里所有图：主图 + 子图。子图在不同前端版本里可能挂在 root.subgraphs、root._subgraphs，
// 或者只挂在节点自己身上（node.subgraph）——三处都收，谁有就用谁
function mplAllGraphs() {
    const graphs = [];
    const seen = new Set();
    const push = (g) => {
        if (!g || seen.has(g)) return false;
        seen.add(g); graphs.push(g);
        return true;
    };
    const root = app?.graph;
    push(root);
    const harvest = (g) => {
        ["subgraphs", "_subgraphs"].forEach(k => {
            let m = null;
            try { m = g?.[k]; } catch (e) { return; }
            if (!m) return;
            try {
                if (typeof m.values === "function") { for (const x of m.values()) { if (push(x)) harvest(x); } }
                else if (Array.isArray(m)) m.forEach(x => { if (push(x)) harvest(x); });
                else if (typeof m === "object") Object.values(m).forEach(x => { if (x && x._nodes && push(x)) harvest(x); });
            } catch (e) {}
        });
        (g?._nodes || []).forEach(node => {
            let sub = null;
            try { sub = node?.subgraph || null; } catch (e) {}
            if (sub && push(sub)) harvest(sub);
        });
    };
    harvest(root);
    return graphs;
}

// 子图 graph -> 外层持有它的那个节点（定位时先打开子图，再选里面那个节点）
function mplSubgraphOwners() {
    const map = new Map();
    const walk = (graph) => {
        (graph?._nodes || []).forEach(node => {
            let sub = null;
            try { sub = node.subgraph || (typeof node.isSubgraphNode === "function" && node.isSubgraphNode() ? node.subgraph : null); } catch (e) {}
            if (!sub) return;
            map.set(sub, node);
            walk(sub);
        });
    };
    walk(app?.graph);
    return map;
}

// 组件值里可选清单：值本身就在候选清单里说明是合法的（不是缺失）
function mplWidgetValues(widget) {
    let values = widget?.options?.values;
    if (typeof values === "function") { try { values = values(); } catch (e) { return null; } }
    return Array.isArray(values) && values.length ? values : null;
}
function mplReadWidget(widget) {
    try { if (widget?.options?.getValue) { const v = widget.options.getValue(); if (v !== undefined) return v; } } catch (e) {}
    return widget?.value;
}
function mplWriteWidget(widget, value) {
    try { if (widget?.options?.setValue) widget.options.setValue(value); } catch (e) {}
    widget.value = value;
}

// 把「未保存改动」记进前端的工作流草稿（changeTracker）。
// 这一条是关键：ComfyUI 刷新后能恢复临时工作流，靠的是 activeWorkflow.changeTracker 的
// canvasState 快照；只改 widget.value 而不 captureCanvasState()，草稿里还是旧值，
// 刷新就退回修复前——这也是之前「临时工作流修复后失效」的真正原因。
function mplCaptureDraft() {
    try {
        const wf = app?.extensionManager?.workflow?.activeWorkflow;
        if (wf && wf.changeTracker && typeof wf.changeTracker.captureCanvasState === "function") {
            wf.changeTracker.captureCanvasState();
        }
    } catch (e) { /* 版本没有这个 API 就算了 */ }
}

function mplCollectCanvasModelRefs(includeMuted) {
    const refs = [];
    const add = (name, kind, node, folder, extra) => {
        const n = String(name || "").trim();
        if (!n || !mplLooksLikeModelFile(n)) return;
        // 「--preview.safetensors」这类占位符不是真模型
        if (n.replace(/\\/g, "/").split("/").pop().startsWith("--")) return;
        refs.push({ name: n, kind, node, folder: folder || null, ...(extra || {}) });
    };
    const owners = mplSubgraphOwners();
    const allGs = mplAllGraphs();
    allGs.forEach(graph => {
        const owner = owners.get(graph) || null;   // 在子图里：外层子图节点静音/旁路也算不用
        if (!includeMuted && owner && (owner.mode === 2 || owner.mode === 4)) return;
        (graph?._nodes || []).forEach(node => {
            if (!mplNodeLinked(node, includeMuted)) return;
            if (node.type === NODE_NAME || node.constructor?.type === NODE_NAME) {
                (node.loraData?.loras || []).forEach(it => { if (mplLoraEnabled(it)) add(it.name, "LoRA", node, "loras", { maItem: it, owner, graph }); });
                (node.loraData?.folders || []).forEach(f => {
                    if (f && f.ignored) return;                        // 被忽略的群组不参与加载
                    (f?.loras || []).forEach(it => { if (mplLoraEnabled(it)) add(it.name, "LoRA", node, "loras", { maItem: it, owner, graph }); });
                });
            }
            // WeiLin 这类 LoRA 堆：只认生效清单（去掉了 hidden=true 的停用项）
            if (/weilin/i.test(String(node.type || ""))) {
                const ents = mplWeilinActiveEntries(node);
                if (ents.length) {
                    ents.forEach(it => {
                        // 有些堆只把「不带扩展名的显示名」留在内存里；LoRA 文件在 ComfyUI 里都是 .safetensors，
                        // 补上扩展名再交给磁盘清单判定，否则会被 add() 的「不是模型文件」过滤掉。
                        // 注意：这里绝不做「裸名 → 子目录」的自动还原——前缀写错（少 krea2\）本身就是一条坏引用，
                        // 还原掉就再也报不出来了（ComfyUI 按精确路径取，少前缀运行时就是找不到）。
                        let nm = String(it.name || "").trim();
                        if (nm && !mplLooksLikeModelFile(nm)) nm += ".safetensors";
                        add(nm, "LoRA", node, "loras", { owner, graph });
                    });
                    return;   // 已按生效清单处理，别再让通用控件扫描把 temp_lora_str 的停用项算进来
                }
            }
            // 控件值：认识的控件名走精确目录，其余从值里掏文件名再按控件名/节点名猜类型
            // 注意：子图里被「暴露到外层」的控件会带 hidden=true，但它照样参与运行，不能跳过
            (node.widgets || []).forEach(w => {
                const wn = String(w?.name || "");
                if (/^__mpl_/i.test(wn)) return;
                // WeiLin 的完整堆（temp_lora_str）含没启用的副本，永远不作为生效模型来源
                if (wn === "temp_lora_str") return;
                const value = mplReadWidget(w);
                const found = mplDeepModelStrings(value, []);
                if (!found.length) return;
                const whole = typeof value === "string" ? value.trim() : "";
                // 只用控件名 + 节点类型判断模型类别，不掺节点标题（标题经常被复制节点后忘了改）
                const label = [wn, node.type].filter(Boolean).join(" ");
                let folder = MPL_MODEL_FOLDER_MAP[wn];
                if (!folder && /^lora_name(_\d+)?$/i.test(wn)) folder = "loras";
                found.forEach(rawName => {
                    // 本机补丁（12/03）：以前这里只要「下拉选项里存在这个名字」就判为合法直接跳过，
                    // 结果修复/重载之后选项表可能比磁盘新或比磁盘旧，真缺的文件反而永远扫不出来。
                    // 现在一律交给磁盘清单（mplModelMissing）判定，不再信任控件的 options。
                    const kind = folder ? (MPL_FOLDER_KIND[folder] || folder) : mplGuessKind(label, rawName);
                    add(rawName, kind, node, folder || null, {
                        owner, graph, widgetName: wn, widgetObj: w, muted: node.mode === 2 || node.mode === 4 || (owner && (owner.mode === 2 || owner.mode === 4)),
                        writable: typeof value === "string" && whole === String(rawName).trim(),
                    });
                });
            });
            // 控件名是空壳的老节点：值都在 widgets_values 里，兜底
            if (!(node.widgets || []).length && Array.isArray(node.widgets_values)) {
                mplDeepModelStrings(node.widgets_values, []).forEach(name =>
                    add(name, mplGuessKind(String(node.type || ""), name), node, null, { owner, graph }));
            }
        });
    });
    // 兜底：序列化数据里再扫一遍（子图定义、某些控件还没实例化出来的节点，只在 widgets_values 里留值）
    // 按「模型文件名」去重：同一个文件已经扫到过就不重复列
    const seenNames = new Set(refs.map(r => mplModelKey(r.name)));
    const findLive = (id) => {
        // 本机补丁（12/02 真机实测）：本版 ComfyUI 节点 id 有 string/number 两种形态，
        // 严格 === 比对失败 → ref 标成「未能定位节点」(node=null) → 修复写入链全跳过。
        // 统一转字符串比对。
        let hit = null;
        allGs.forEach(g => { if (hit) return; try { const n = (g._nodes || []).find(x => x && String(x.id) === String(id)); if (n) hit = n; } catch (e) {} });
        return hit;
    };
    const walkNodes = (nodeList, ownerHint) => {
        (nodeList || []).forEach(jn => {
            if (!jn || jn.mode === 2 || jn.mode === 4) return;
            const live = findLive(jn.id);
            if (live && (live.widgets || []).length) return;   // 已实例化的上面已经扫过
            // WeiLin 堆：不能按原始 JSON 深扫（temp_lora_str 里全是停用副本），只收生效项
            if (/weilin/i.test(String(jn.type || ""))) {
                mplWeilinActiveEntries({ widgets_values: jn.widgets_values }).forEach(e => {
                    const key = mplModelKey(e.name);
                    if (seenNames.has(key)) return;
                    seenNames.add(key);
                    add(e.name, "LoRA", live, "loras", { owner: ownerHint || null });
                });
                return;
            }
            const ws = Array.isArray(jn.widgets_values) ? jn.widgets_values : [jn.widgets_values];
            const names = mplDeepModelStrings(ws, []);
            if (!names.length) return;
            names.forEach(nm => {
                const key = mplModelKey(nm);
                if (seenNames.has(key)) return;
                // 本机补丁（12/03）：不再用「下拉选项里有这个名字」当合法依据——
                // 选项表可能比磁盘新（模型被删/改名）或比磁盘旧，都会让真缺失的条目被漏掉。
                // 真正合法性只由磁盘清单判定（scan 里的 mplModelMissing）。
                seenNames.add(key);
                add(nm, mplGuessKind(String(jn.type || ""), nm), live, null, { owner: ownerHint || null });
            });
        });
    };
    try {
        const data = app?.graph?.serialize ? app.graph.serialize() : null;
        if (data) {
            walkNodes(data.nodes);
            // 子图定义只在「这个子图确实挂在画布上、且外层没被旁路/静音」时才补扫，
            // 否则会把画布里根本没参与的子图里的模型也算进来（误报）
            const subs = data?.definitions?.subgraphs || data?.subgraphs || [];
            (Array.isArray(subs) ? subs : []).forEach(sg => {
                if (!sg) return;
                const live = allGs.find(g => g && (g.id === sg.id || g.subgraphId === sg.id));
                if (!live) return;
                const owner = owners.get(live) || null;
                if (owner && (owner.mode === 2 || owner.mode === 4)) return;
                walkNodes(sg.nodes, owner);
            });
        }
    } catch (e) { console.warn("[MA Loader] 序列化补扫失败:", e); }
    return refs;
}

function mplFocusNode(node) {
    if (!node || !app?.canvas) return;
    try {
        (app.graph?._nodes || []).forEach(n => { n.selected = false; });
        node.selected = true;
        app.canvas.centerOnNode(node);
        app.canvas.setDirty(true, true);
    } catch (e) { console.warn("[MA Loader] 定位节点失败:", e); }
}

// 定位一个引用：子图里的节点先打开子图，再选中里面的节点（学 Sidebar-Manager 的做法）
function mplFocusRef(ref) {
    const node = ref?.node;
    if (!node) return;
    const sub = ref.graph && ref.owner ? ref.graph : (ref.owner?.subgraph || null);
    if (sub && app?.canvas?.openSubgraph) {
        try {
            app.canvas.openSubgraph(sub, ref.owner);
            setTimeout(() => {
                try {
                    app.canvas.centerOnNode(node);
                    app.canvas.selectNode ? app.canvas.selectNode(node, false) : (node.selected = true);
                    app.canvas.setDirty(true, true);
                } catch (e) {}
            }, 200);
            return;
        } catch (e) {}
    }
    mplFocusNode(node);
}

function mplMissingWinPos() {
    try {
        const raw = JSON.parse(localStorage.getItem(MPL_MISSING_WIN_KEY) || "null");
        if (raw && Number.isFinite(raw.left) && Number.isFinite(raw.top)) return raw;
    } catch (e) {}
    return null;
}

// 调试钩子（控制台排查用）
try {
    window.__mplMissingDebug = {
        refs: mplCollectCanvasModelRefs, missing: mplModelMissing, folders: mplLoadModelFolder,
        // 本机补丁（12/02）：画布引用查找/同步修复（批量替换引用用），挂出来供控制台实测
        canvasRefs: mplCanvasRefsFor, fixCanvas: mplFixCanvasRefs,
        writeWidget: mplWriteWidget, replaceEverywhere: mplReplaceNameEverywhere,
        fixRefValueDeep: mplFixRefValueDeep,
        sweepGraph: mplFixRefSweepGraph,
        // 一键诊断：画布里子图到底长什么样（给用户贴控制台用）
        dump: () => {
            const root = app?.graph;
            const out = { hasRoot: !!root, nodes: (root?._nodes || []).length, rootSubgraphs: typeof root?.subgraphs,
                rootSubgraphSize: root?.subgraphs && root.subgraphs.size, inner: [] };
            try { out.keys = Object.keys(root || {}).filter(k => /sub/i.test(k)); } catch (e) {}
            (root?._nodes || []).forEach(n => {
                if (!n) return;
                const sub = n.subgraph || null;
                let isSub = false;
                try { isSub = !!(n.isSubgraphNode && n.isSubgraphNode()); } catch (e) {}
                if (sub || isSub) out.inner.push({ title: n.title, type: n.type, mode: n.mode, hasSubgraph: !!sub,
                    innerNodes: sub ? (sub._nodes || []).length : -1,
                    widgets: (n.widgets || []).map(w => [w.name, mplReadWidget(w), !!w.hidden]) });
            });
            return out;
        },
    };
} catch (e) {}
try { window.__mplOpenPanel = mplOpenMissingModelsPanel; } catch (e) {}
function mplOpenMissingModelsPanel() {
    document.querySelectorAll(".mpl-missing-models-overlay").forEach(e => e.remove());
    const ov = document.createElement("div");
    ov.className = "mpl-missing-models-overlay";
    ov.style.cssText = "position:fixed;inset:0;background:transparent;z-index:10020;pointer-events:none;";
    const box = document.createElement("div");
    const saved = mplMissingWinPos();
    const w0 = (saved && Number.isFinite(saved.w) ? saved.w : 780);
    const h0 = (saved && Number.isFinite(saved.h) ? saved.h : 560);
    const l0 = saved ? saved.left : Math.max(16, Math.round((window.innerWidth - w0) / 2));
    const t0 = saved ? saved.top : Math.max(16, Math.round((window.innerHeight - h0) / 2));
    box.style.cssText = `position:fixed;left:${l0}px;top:${t0}px;width:${w0}px;height:${h0}px;min-width:520px;min-height:320px;`
        + "background:#1e1f26;border:1px solid #3b3d49;border-radius:12px;color:#e8e8ee;font:13px system-ui,sans-serif;"
        + "box-shadow:0 18px 50px rgba(0,0,0,.65);display:flex;flex-direction:column;overflow:hidden;resize:both;pointer-events:auto;";

    // —— 标题栏（可拖动，位置记住）——
    const head = document.createElement("div");
    head.style.cssText = "padding:12px 16px 8px;border-bottom:1px solid #2f313c;cursor:move;user-select:none;flex:0 0 auto;";
    const titleEl = document.createElement("div");
    titleEl.textContent = "缺失模型补全";
    titleEl.style.cssText = "font-size:15px;font-weight:700;color:#f2f3f7;";
    const subEl = document.createElement("div");
    subEl.textContent = "正在扫描画布…";
    subEl.style.cssText = "color:#9aa3b2;font-size:12px;margin-top:4px;line-height:1.5;";
    head.append(titleEl, subEl);

    let drag = null;
    head.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        drag = { x: e.clientX - box.offsetLeft, y: e.clientY - box.offsetTop };
        e.preventDefault();
    });
    const onMove = (e) => {
        if (!drag) return;
        const left = Math.max(8, Math.min(e.clientX - drag.x, window.innerWidth - 120));
        const top = Math.max(8, Math.min(e.clientY - drag.y, window.innerHeight - 80));
        box.style.left = left + "px";
        box.style.top = top + "px";
    };
    const saveWin = () => {
        try {
            localStorage.setItem(MPL_MISSING_WIN_KEY, JSON.stringify({
                left: box.offsetLeft, top: box.offsetTop, w: box.offsetWidth, h: box.offsetHeight,
            }));
        } catch (e) {}
    };
    const onUp = () => {
        if (drag) { drag = null; saveWin(); }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    // 用 resize:both 拉伸：结束后记一次尺寸
    box.addEventListener("mouseup", saveWin);

    // —— 分类标签 ——
    const tabs = document.createElement("div");
    tabs.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;padding:8px 16px;border-bottom:1px solid #2f313c;flex:0 0 auto;";

    // —— 列表 ——
    const list = document.createElement("div");
    list.style.cssText = "flex:1 1 auto;overflow:auto;padding:10px 16px;";
    // —— 底部 ——
    const foot = document.createElement("div");
    foot.style.cssText = "display:flex;justify-content:flex-end;gap:8px;padding:8px 16px;border-top:1px solid #2f313c;flex:0 0 auto;";
    const refresh = document.createElement("button");
    refresh.textContent = "重新扫描";
    refresh.style.cssText = "padding:5px 12px;border:1px solid #4a6ca8;border-radius:6px;background:#1c2740;color:#9fc0ff;cursor:pointer;";
    // 诊断：把扫描口径与每个判定的结果摊开（排查「该报缺失却没报」）
    const diagBtn = document.createElement("button");
    diagBtn.type = "button";
    diagBtn.textContent = "诊断";
    diagBtn.title = "列出每个模型引用的判定、以及没被计入扫描的模型值（静音/旁路/没接线/占位名）";
    diagBtn.style.cssText = "padding:5px 12px;border:1px solid #6b5aa8;border-radius:6px;background:#241c40;color:#bda8ff;cursor:pointer;";
    const close = document.createElement("button");
    close.textContent = "关闭";
    close.style.cssText = "padding:5px 14px;border:1px solid #555;border-radius:6px;background:#2a2d38;color:#eee;cursor:pointer;";
    // 本机补丁（12/03）：关窗时把「本地匹配/一键修复」攒下的改动统一收尾一次（有失败项则不落盘）
    close.onclick = async () => {
        try { if (pendingFix.refs || pendingFix.errors) await flushPendingFix(); } catch (e) { console.warn("[MA Loader] 收尾失败:", e); }
        saveWin();
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        ov.remove();
    };
    const fixAllBtn = document.createElement("button");
    fixAllBtn.type = "button";
    fixAllBtn.textContent = "一键修复引用";
    fixAllBtn.title = "把所有本地有 100% 同名文件的引用一次性换成那个文件";
    fixAllBtn.style.cssText = "margin-right:auto;padding:5px 12px;border:1px solid #3ddc84;border-radius:6px;background:#1f3d2b;color:#7dffab;font-weight:700;cursor:pointer;";
    fixAllBtn.onclick = () => fixAllLocal();
    foot.append(fixAllBtn, diagBtn, refresh, close);
    box.append(head, tabs, list, foot);
    ov.appendChild(box);
    document.body.appendChild(ov);
    // 点空白不关窗：只有「关闭」按钮才关
    ov.addEventListener("click", (e) => e.stopPropagation());

    let activeTab = "全部";
    let allItems = [];
    let canvasBaseFams = new Set();   // 画布底模家族，扫描时更新，搜索候选时按它过滤

    const renderTabs = () => {
        const counts = { "全部": allItems.length };
        allItems.forEach(it => { counts[it.kind] = (counts[it.kind] || 0) + 1; });
        tabs.innerHTML = "";
        ["全部"].concat(MPL_KIND_ORDER.filter(k => counts[k])).forEach(k => {
            if (k !== "全部" && !counts[k]) return;
            const b = document.createElement("button");
            b.textContent = k + " " + (counts[k] || 0);
            const on = k === activeTab;
            b.style.cssText = "padding:4px 10px;border-radius:6px;font-size:12px;cursor:pointer;border:1px solid "
                + (on ? "#4a6ca8" : "#3a3c47") + ";background:" + (on ? "#1c2740" : "transparent")
                + ";color:" + (on ? "#9fc0ff" : "#9aa3b2") + ";";
            b.onclick = () => { activeTab = k; renderTabs(); renderList(); };
            tabs.appendChild(b);
        });
    };

    const makeSearchButtons = (rawName) => {
        const sr = document.createElement("div");
        sr.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0 1px;margin-top:4px;";
        const sl = document.createElement("span");
        sl.textContent = "各站搜索：";
        sl.style.cssText = "color:#8b93a3;font-size:11px;";
        sr.appendChild(sl);
        const eq = encodeURIComponent(mplSiteSearchTerm(rawName));
        [
            ["RED/C站", "https://civitai.red/search/models?query=" + eq],
            ["魔塔", "https://www.modelscope.cn/models?name=" + eq],
            ["抱脸", "https://huggingface.co/models?search=" + eq],
            ["civarchive", "https://civitaiarchive.com/search?q=" + eq],
        ].forEach(([label, href]) => {
            sr.appendChild(mplMakeLinkButton(label, href, false));
            sr.appendChild(mplMakeCopyButton(href));
        });
        return sr;
    };

    // 每个缺失项从自己的模型目录取本机文件列表（Checkpoint 只跟 Checkpoint 比，UNet 只跟 UNet 比）
    const localListFor = (it) => {
        const f = (it && it.refs && it.refs[0] && it.refs[0].folder) || "";
        return f ? (_mplModelRawCache[f] || []) : (_mplAllModelRaw || []);
    };

    // 底座 / CLIP 的「本地近似」是常驻的：有没有网络候选都显示，
    // 只有本机已经匹配上（it.local 有值）时不再画（那些 local 行已经给出结论了）
    const appendLocalNear = (container, rawName, rawList, kind, localMatched, it) => {
        const isAdapter = /lora|lycoris|locon|dora/i.test(String(kind || ""));
        if (isAdapter || localMatched) return;
        const nm = mplHexAlias(rawName) || rawName;   // 十六进制串先还原成真名再比
        try {
            const near = mplApproxLocalMatches(nm, rawList || [], canvasBaseFams, 1, { quantSwap: true });
            near.forEach(l => container.appendChild(mplBuildLocalInfoRow(l, it ? (name) => {
                // 近似项也能一键改：临时把它当成「本地候选」，复用同一条修复链
                it.local = { name, sim: l.sim, exact: false, approxLocal: true, all: [{ name, sim: l.sim, exact: false }] };
                applyLocalFix(it);
            } : undefined)));
        } catch (e) { /* ignore */ }
    };

    const renderCandidateRow = (container, rawName, cand, noteText, rawList, kind, localMatched, it) => {
        const isAdapter = /lora|lycoris|locon|dora/i.test(String(kind || ""));
        if (!cand) {
            const none = document.createElement("div");
            none.textContent = noteText || "未找到候选（可尝试用更短的名字在 RED/C站 手动搜）";
            none.style.cssText = "color:#9aa3b2;font-size:12px;";
            container.appendChild(none);
            // 本机近似：名字最像的本地文件（只提示，不自动替换）
            // 底座 / CLIP 允许精度放宽：要 fp8 的卡一定能跑 int8，所以本地 int8 版也算近似
            try {
                const nearName = mplHexAlias(rawName) || rawName;
                const near = mplApproxLocalMatches(nearName, rawList || [], canvasBaseFams, 1, { quantSwap: !isAdapter });
                near.forEach(l => container.appendChild(mplBuildLocalInfoRow(l, (!isAdapter && it) ? (name) => {
                    it.local = { name, sim: l.sim, exact: false, approxLocal: true, all: [{ name, sim: l.sim, exact: false }] };
                    applyLocalFix(it);
                } : undefined)));
            } catch (e) { /* ignore */ }
            return;
        }
        container.appendChild(mplBuildCandidateRow(cand, { rawName, star: true }));
    };

    // 把节点里所有字符串里出现的旧名字替换成新名字（LoRA 堆这类：值存成一整段 JSON/字符串）
    const replaceInNodeStrings = (node, oldName, newName) => {
        let changed = 0;
        const replaceJson = (s) => {
            let data = null;
            try { data = JSON.parse(s); } catch (e) { return null; }
            let hits = 0;
            const walk = (o) => {
                if (Array.isArray(o)) { o.forEach(walk); return; }
                if (!o || typeof o !== "object") return;
                if (typeof o.name === "string" && o.name === oldName) { o.name = newName; hits += 1; }
                if (typeof o.lora === "string" && o.lora === oldName) { o.lora = newName; hits += 1; }
                Object.values(o).forEach(walk);
            };
            walk(data);
            return hits ? { text: JSON.stringify(data), hits } : null;
        };
        const fix = (s) => {
            if (typeof s !== "string" || s.indexOf(oldName) < 0) return s;
            const t = s.trim();
            if (t.startsWith("[") || t.startsWith("{")) {
                const r = replaceJson(s);
                if (r) { changed += r.hits; return r.text; }
            }
            if (s.indexOf(newName) >= 0) return s;   // 已修过，别重复加目录前缀
            changed += 1;
            return s.split(oldName).join(newName);
        };
        (node.widgets || []).forEach(w => {
            if (typeof w?.value === "string") w.value = fix(w.value);
        });
        if (Array.isArray(node.widgets_values)) {
            for (let i = 0; i < node.widgets_values.length; i++) node.widgets_values[i] = fix(node.widgets_values[i]);
        } else if (typeof node.widgets_values === "string") {
            node.widgets_values = fix(node.widgets_values);
        }
        return changed;
    };

    // 真正改值这一段抽出来，单条修复和「一键修复全部」共用
    const applyRefs = (it) => {
        let applied = 0;
        (it.refs || []).forEach(r => {
            if (r.maItem) { r.maItem.name = it.local.name; applied += 1; return; }
            if (r.writable && r.widgetObj) {
                mplWriteWidget(r.widgetObj, it.local.name);
                // 同步 widgets_values，序列化/保存时用的就是它
                try {
                    const ws = r.node?.widgets || [];
                    const idx = ws.indexOf(r.widgetObj);
                    if (idx >= 0 && Array.isArray(r.node?.widgets_values)) r.node.widgets_values[idx] = it.local.name;
                } catch (e) {}
                try {
                    const val = r.node?.widgets_values && !Array.isArray(r.node.widgets_values) ? r.node.widgets_values : null;
                    if (typeof val === "string" && val.indexOf(r.name) >= 0) r.node.widgets_values = val.split(r.name).join(it.local.name);
                } catch (e) {}
                applied += 1;
                return;
            }
            // 值藏在 JSON/堆里：整段按结构替换
            if (r.node) {
                // WeiLin 堆走结构化改写（保持 JSON 合法）；其余节点走通用 sweep
                applied += mplFixWeilinNode(r.node, r.name, it.local.name);
                if (!/weilin/i.test(String(r.node.type || ""))) {
                    applied += mplReplaceNameEverywhere(r.node, r.name, it.local.name);
                }
            }
        });
        if (applied) { /* 不再写 fix map：撤销自动重放机制，记录仅保留历史 */ }
        return applied;
    };
    // 改完要通知前端重算（右上角缺模型的提示才会消失），并让工作流进入「已修改」状态
    const touchGraph = (nodes) => {
        const list = (nodes || []).filter(Boolean);
        try { list.forEach(n => n?.setDirtyCanvas?.(true, true)); } catch (e) {}
        try { app?.graph?.setDirtyCanvas?.(true, true); } catch (e) {}
        try { list.forEach(n => n?.onWidgetChanged?.(null, null, n)); } catch (e) {}
        try { app?.graph?.change?.(); } catch (e) {}
        try { app?.canvas?.draw?.(); } catch (e) {}
    };

    // ===== 和 Sidebar-Manager 一样的「修完就真干净」三件套 =====
    // ① 把这个节点的错误标记清掉（前端右上角「发现 N 个问题」就是读这些）
    const mplClearNodeErrors = (node) => {
        try { node.has_errors = false; node.errors = null; if (node.flags) node.flags.has_errors = false; } catch (e) {}
        try {
            const errs = app?.lastNodeErrors;
            if (errs && typeof errs === "object" && node && Object.prototype.hasOwnProperty.call(errs, node.id)) delete errs[node.id];
        } catch (e) {}
        try { node?.setDirtyCanvas?.(true, true); } catch (e) {}
    };
    // ② 让 ComfyUI 自己去重新算一遍「缺失模型」清单（面板顶部横幅、节点红框都靠它刷新）
    const mplRefreshMissingModels = async () => {
        try {
            if (app && typeof app.refreshMissingModels === "function") {
                await app.refreshMissingModels({ silent: true, reloadDefs: false });
            }
        } catch (e) {}
    };
    // ③ 直接走工作流 store 保存，把改好的名字落到磁盘（这样 Ctrl+F5 刷新后还在）
    const mplPersistWorkflow = async () => {
        const manager = app?.extensionManager?.workflow;
        const workflow = manager?.activeWorkflow;
        if (!manager || !workflow || typeof manager.saveWorkflow !== "function") return false;
        try {
            workflow.changeTracker?.prepareForSave?.();
            await manager.saveWorkflow(workflow);
            return true;
        } catch (e) { console.warn("[MA Loader] 保存工作流失败:", e); return false; }
    };
    // 一次修复完统一收尾：清错误 → 重算缺失 → 保存
    const mplAfterRepair = async (nodes) => {
        (nodes || []).forEach(mplClearNodeErrors);
        touchGraph(nodes);
        await mplRefreshMissingModels();
        touchGraph(nodes);
        await mplPersistWorkflow();
        mplCaptureDraft();
        try { app?.graph?.change?.(); app?.canvas?.setDirty?.(true, true); } catch (e) {}
    };
    // 批量修复的延迟收尾：逐个改值时不再每条都「重算缺失 + 保存工作流」——
    // 15 个条目会存 15 次工作流、弹 15 次完成提示，又慢又吵。改成只在最后统一收尾一次。
    const pendingFix = { nodes: new Set(), refs: 0, errors: 0 };
    const flushPendingFix = async () => {
        const refs = pendingFix.refs, errs = pendingFix.errors, nodes = Array.from(pendingFix.nodes);
        pendingFix.nodes.clear(); pendingFix.refs = 0; pendingFix.errors = 0;
        if (!refs) {
            if (errs) subEl.textContent = "修复没改成（" + errs + " 处节点值改不动），已取消保存，画布保持原样。";
            return 0;
        }
        if (errs) {
            // 有失败项：只清错误标记，不落盘（避免把「修了一半」写进工作流）
            (nodes).forEach(mplClearNodeErrors);
            try { app?.graph?.change?.(); app?.canvas?.setDirty?.(true, true); } catch (e) {}
            subEl.textContent = "已改好 " + refs + " 处，但有 " + errs + " 处失败，为安全起见没有保存工作流（画布改动仍在，可重试）。";
            return refs;
        }
        await mplAfterRepair(nodes);   // 一次收尾：清错误 → 重算缺失（红框消失）→ 保存工作流
        mplCaptureDraft();             // 把改动记进浏览器草稿：临时工作流刷新后也能恢复
        return refs;
    };
    // 本机补丁（12/02）：三条修复入口（本地匹配/一键修复/批量替换）统一的完整修复链——
    // 活引用 → 对象控件深替换 → 官方写入链 → 图级兜底清扫 → 清错误标记 → 重算缺失（红框消失）→ 保存工作流。
    // applied=0 时绝不保存（防止画布旧名写回磁盘复活）。
    // opts.defer=true：只改节点值、把收尾留给 flushPendingFix（批量场景用它，省掉 N 次保存/重扫）
    const fixItemEverywhere = async (it, opts) => {
        const defer = !!(opts && opts.defer);
        const refsNow = mplFreshRefsFor(it.name);   // 执行时刻的活引用，不是快照
        let applied = 0;
        refsNow.forEach(r => { applied += mplFixRefValueDeep(r, it.name, it.local.name); });
        applied += applyRefs({ name: it.name, local: it.local, refs: refsNow });
        applied += mplFixRefSweepGraph(it.name, it.local.name);
        if (applied > 0) {
            const nodes = refsNow.map(r => r.node).filter(Boolean);
            if (defer) {
                nodes.forEach(n => pendingFix.nodes.add(n));
                pendingFix.refs += applied;
            } else {
                await mplAfterRepair(nodes);
            }
        } else {
            pendingFix.errors += 1;
        }
        return applied;
    };
const applyLocalFix = async (it) => {
        // 单个「本地匹配」也走延迟收尾：点一下只改值，关闭面板/点重新扫描时统一保存一次
        const applied = await fixItemEverywhere(it, { defer: true });
        if (applied) {
            it.local = null;
            it.cand = undefined;
            it._candBox = null;
            const idx = allItems.indexOf(it);
            if (idx >= 0) allItems.splice(idx, 1);
            renderTabs();
            renderList();
            subEl.textContent = "已把 " + (applied) + " 处指向改成本地文件（关闭面板时统一保存），还剩 " + allItems.length + " 个缺失模型。";
        } else {
            subEl.textContent = "这个节点的值没法直接改（不是普通控件），请手动在节点里选本地同名文件，或用「批量替换引用」。";
        }
    }
    const fixAllLocal = async () => {
        if (!allItems.length) { subEl.textContent = "没有缺失模型。"; return; }
        const targets = allItems.filter(it => it.local && it.local.exact);
        if (!targets.length) {
            const nearName = allItems.filter(it => it.local).length;
            subEl.textContent = "没有可一键修复的项：本地没有文件名完全一样的文件"
                + (nearName ? "（有 " + nearName + " 个只是名字相似，点它那行的「本地匹配」手动确认）" : "")
                + "。";
            return;
        }
        const done = [];
        let fixedRefs = 0, failed = 0;
        subEl.textContent = "正在批量修复 0/" + targets.length + "…";
        let i = 0;
        for (const it of targets) {
            // 只改节点值（延迟收尾），不再每条都保存+重扫
            const applied = await fixItemEverywhere(it, { defer: true });
            if (applied) { fixedRefs += applied; done.push(it); } else { failed += 1; }
            i += 1;
            subEl.textContent = "正在批量修复 " + i + "/" + targets.length + "…";
        }
        allItems = allItems.filter(it => done.indexOf(it) < 0);
        // 不在修复过程中做任何重算/保存/节点定义刷新：全部攒着，等「关闭」或「重新扫描」时统一处理一次
        renderTabs();
        renderList();
        const nearLeft = allItems.filter(it => it.local).length;
        subEl.textContent = "已改好 " + done.length + " 个模型（" + fixedRefs + " 处引用）"
            + (failed ? "，" + failed + " 个节点改不动请手动处理" : "")
            + "；还剩 " + allItems.length + " 个缺失模型"
            + (nearLeft ? "，其中 " + nearLeft + " 个是名字相似但不同名，需手动确认" : "")
            + "。关闭面板时统一更新（只保存一次、只刷一次节点定义）。";
    }
    // 本地候选：直接用本机已有文件替换掉缺失的名字（用户确认像就用这个）
    ;

    // 一键修复：只处理「模型文件名 100% 一样」的项（只是目录写错/名字带了子目录），和节点标题无关
    // 名字不一样（只是相似，最高 99%）不自动替换，避免把 kirazuriAnima… 硬配到 anima-base 这类改错
    ;

    const renderLocalRow = (container, it) => {
        if (!it.local) return;
        const simPct = Number.isFinite(it.local.sim) ? Math.round(it.local.sim * 100) : null;
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:8px;padding:5px 0;flex-wrap:wrap;";
        const pct = document.createElement("span");
        pct.textContent = it.local.exact ? "100%" : (simPct === null ? "近似" : ("★" + simPct + "%"));
        // 100% 统一金色徽标；不到 100% 用紫色文字
        pct.style.cssText = it.local.exact
            ? "flex:0 0 auto;font-weight:800;font-size:12px;color:#ffd479;background:#332a12;border:1px solid #c9a23f;border-radius:5px;padding:1px 7px;letter-spacing:.3px;box-shadow:0 0 8px rgba(201,162,63,.35);"
            : "flex:0 0 auto;font-weight:700;font-size:12px;color:#c6a9ff;";
        // 和「网络」候选区分：本地匹配统一用绿色标签
        const localTag = document.createElement("span");
        localTag.textContent = "本地";
        localTag.style.cssText = "flex:0 0 auto;font-weight:700;font-size:11px;color:#7dffab;background:#12351f;border:1px solid #3ddc84;border-radius:4px;padding:0 5px;line-height:16px;";
        // 本机补丁：多个本地候选时给下拉框，用户勾选哪个作为修复目标（选完直接改 it.local.name 供 applyRefs 用）
        const allC = (it.local.all && it.local.all.length > 1) ? it.local.all : null;
        let txt;
        if (allC) {
            const sel = document.createElement("select");
            sel.style.cssText = "flex:1 1 260px;min-width:0;background:#14251c;color:#a9f7c3;border:1px solid #3ddc84;border-radius:4px;font-size:12px;padding:2px 4px;";
            allC.forEach((c, idx) => {
                const opt = document.createElement("option");
                opt.value = c.name;
                opt.textContent = (idx === 0 ? "★" : "  ") + c.name + (Number.isFinite(c.sim) ? "  [" + Math.round(c.sim * 100) + "%]" : "");
                sel.appendChild(opt);
            });
            sel.onchange = (e) => { e.stopPropagation(); it.local.name = sel.value; it.local.sim = (allC.find(c => c.name === sel.value) || {}).sim; };
            sel.title = "本机找到多个相似文件，勾选要用来修复的那个（★为最相似）";
            txt = sel;
        } else {
            txt = document.createElement("span");
            txt.textContent = it.local.name;
            txt.style.cssText = "flex:1 1 200px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#a9f7c3;font-size:12px;";
            txt.title = it.local.name;
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "本地匹配";
        btn.style.cssText = "flex:0 0 auto;border:1px solid #3ddc84;border-radius:5px;background:#1f3d2b;color:#7dffab;font-size:11.5px;font-weight:700;padding:2px 9px;cursor:pointer;";
        btn.title = it.local.exact
            ? "把这个加载器的模型名改成上面的本地文件"
            : "这是近似匹配（不是同名文件），改之前请自己确认一下";
        btn.onclick = (e) => { e.stopPropagation(); applyLocalFix(it); };
        row.append(localTag, pct, txt);
        if ((it.refs || []).some(r => r.maItem || (r.writable && r.widgetObj) || r.node)) row.append(btn);
        // 本机补丁：无论能否定位节点，都给「批量替换引用」入口（扫所有工作流/预设，勾选后批量改）
        const refsBtn = document.createElement("button");
        refsBtn.type = "button";
        refsBtn.textContent = "批量替换引用";
        refsBtn.style.cssText = "flex:0 0 auto;border:1px solid #c9a23f;border-radius:5px;background:#332a12;color:#ffd479;font-size:11.5px;font-weight:700;padding:2px 9px;cursor:pointer;";
        refsBtn.title = "扫描所有工作流和预设里对这个旧名字的引用，列出清单让你勾选后批量替换（自动备份）";
        refsBtn.onclick = (e) => {
            e.stopPropagation();
            // 本机补丁：画布条目走官方写入链——applyRefs 支持 maItem(LORA串)/widgetObj(控件)/
            // JSON堆 三条写入路径，mplAfterRepair 清错误标记+重算缺失+重绘+保存工作流store。
            // 关键（CDP 真机实测定案）：it.refs 是「扫描时刻」的快照且不含静音项，rgthree 这类
            // 控件出现晚/被旁路的引用会漏掉——真机实测 4 条只修掉 2 条。所以 count 和 apply
            // 都必须【点击/执行时刻重新收集 refs】，绝不用快照。
            const freshRefs = () => mplFreshRefsFor(it.name);
            const canvasCtx = {
                count: freshRefs().length,
                apply: async () => {
                    const refsNow = freshRefs();   // 执行时刻的活引用，不是快照
                    // ① 对象型控件（rgthree Power Lora Loader 等）官方写不进去，先深替换
                    let applied = 0;
                    refsNow.forEach(r => { applied += mplFixRefValueDeep(r, it.name, it.local.name); });
                    // ② 其余走官方写入链（maItem(LORA串)/字符串控件/JSON堆）
                    applied += applyRefs({ name: it.name, local: it.local, refs: refsNow });
                    // ③ 图级兜底清扫：不依赖 refs 定位，扫所有活节点的全部值形状——
                    // 「未能定位节点」(ref.node=null) 的引用靠这一步兜住（真机实测 applied=0 的根因）
                    applied += mplFixRefSweepGraph(it.name, it.local.name);
                    // ④ 一处都没修到时绝不保存工作流：画布还留着旧名，落盘会把刚替换好的
                    // 磁盘文件又写回旧名（替换→复活→再替换的恶性循环根源）
                    if (applied > 0) {
                        const nodes = refsNow.map(r => r.node).filter(Boolean);
                        await mplAfterRepair(nodes);
                    }
                    return applied;
                },
            };
            // 不管替换了什么（磁盘/画布），完成后都实时重扫面板（等价自动点「重新扫描」），
            // 画布上已修好的条目会立刻从面板消失，而不是等用户手动刷
            const rescanNow = () => {
                try {
                    Object.keys(_mplModelListCache).forEach(k => delete _mplModelListCache[k]);
                    Object.keys(_mplModelRawCache).forEach(k => delete _mplModelRawCache[k]);
                    _mplAllModelSet = null;
                    _mplAllModelRaw = [];
                    _mplFolderNames = null;
                    allItems = [];
                    scan();
                } catch (err) { /* 面板已关闭等情况忽略 */ }
            };
            void mplOpenRefsReplacePanel(it.name, it.local.name, () => rescanNow(), canvasCtx);
        };
        row.append(refsBtn);
        container.appendChild(row);
    };

    const renderList = () => {
        list.innerHTML = "";
        const shown = allItems.filter(it => activeTab === "全部" || it.kind === activeTab);
        if (!shown.length) {
            const none = document.createElement("div");
            none.textContent = allItems.length ? "这个分类下没有缺失模型" : "画布上没有缺失的模型 🎉";
            none.style.cssText = "color:#9aa3b2;padding:10px 0;";
            list.appendChild(none);
            return;
        }
        shown.forEach(it => {
            const g = document.createElement("div");
            g.style.cssText = "border:1px solid #353844;border-radius:8px;padding:8px 10px;margin-bottom:8px;";
            const nm = document.createElement("div");
            nm.textContent = it.name + (it.kind && it.kind !== "LoRA" ? "   [" + it.kind + "]" : "");
            nm.style.cssText = "font-weight:700;color:#ef8a98;margin-bottom:4px;word-break:break-all;";
            g.appendChild(nm);
            // 路径不对的条目不再单独加黄色提示条（用户要求别多一行说明）：
            // 它本来就以「本地 100% + 本地匹配」的形式出现在行里，一键修复会一起对齐路径。
            // 用到的节点（点一下定位，不关窗）
            const nd = document.createElement("div");
            nd.style.cssText = "font-size:11.5px;color:#8b93a3;margin-bottom:6px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;";
            const lb = document.createElement("span");
            lb.textContent = "节点：";
            nd.appendChild(lb);
            it.nodes.forEach(ref => {
                const n = ref.node || {};
                const a = document.createElement("a");
                a.textContent = ref.node ? (n.title || n.type || "节点") : "见工作流参数（未能定位节点）";
                a.href = "#";
                a.style.cssText = "color:#7fb2ff;text-decoration:underline;cursor:pointer;";
                a.title = ref.owner ? "在子图里：点一下会打开子图并选中它" : "定位到画布上的这个节点";
                a.onclick = (e) => { e.preventDefault(); e.stopPropagation(); mplFocusRef(ref); };
                nd.appendChild(a);
            });
            g.appendChild(nd);
            renderLocalRow(g, it);
            const candBox = document.createElement("div");
            candBox.textContent = "搜索中…";
            candBox.style.cssText = "color:#9aa3b2;font-size:12px;";
            g.appendChild(candBox);
            g.appendChild(makeSearchButtons(it.name));
            list.appendChild(g);
            it._candBox = candBox;
        });
        // 复用已算好的结果，没算的去搜（并发 6 个：单个请求基本是网络等待，放宽能明显缩短整屏耗时）
        const queue = shown.filter(it => it.cands !== undefined && it._candBox);
        queue.forEach(it => {
            it._candBox.textContent = "";
            const top = (it.cands || []).slice(0, 1);   // 只给最像的那一条网络候选
            if (top.length) {
                top.forEach(c => renderCandidateRow(it._candBox, it.name, c, undefined, undefined, it.kind, !!it.local, it));
                appendLocalNear(it._candBox, it.name, localListFor(it), it.kind, !!it.local, it);
            } else renderCandidateRow(it._candBox, it.name, null, undefined, localListFor(it), it.kind, false, it);
        });
        const need = shown.filter(it => it.cands === undefined);
        if (need.length && !renderList._running) {
            renderList._running = true;
            (async () => {
                // 逐条渲染：某一条搜完就立刻填它自己的候选框，不再等同一批里最慢的那条
                // （原来按 6 个一批 Promise.all 完再整体刷新，整批要等最慢的一个）
                const fill = (it) => {
                    const box = it._candBox;
                    if (!box) return;
                    box.textContent = "";
                    const top = (it.cands || []).slice(0, 1);   // 只给最像的那一条网络候选
                    if (top.length) {
                        top.forEach(c => renderCandidateRow(box, it.name, c, undefined, undefined, it.kind, !!it.local, it));
                        appendLocalNear(box, it.name, localListFor(it), it.kind, !!it.local, it);
                    } else renderCandidateRow(box, it.name, null, it._quotaHint, localListFor(it), it.kind, false, it);
                };
                const searchOne = async (it, preArch) => {
                    try {
                        // 非 LoRA 的类型只认同类模型（C站模型页类型），避免拿 LoRA 结果冒充
                        const wantTypes = { LoRA: ["lora", "locon", "dora"], Checkpoint: ["checkpoint"],
                                            UNet: ["checkpoint", "unet"], ControlNet: ["controlnet"],
                                            "放大模型": ["upscale"], Style: ["style"] }[it.kind] || [];
                        if (!wantTypes.length) { it.cands = []; return; }
                        const list = (await mplSearchLoraCandidates(mplHexAlias(it.name) || it.name, canvasBaseFams, preArch) || []).filter(c => !c.error);
                        // 每个缺失项只留最像的那一条：同系列/相近名字的其它候选一律不列，
                        // 否则几条 60% 上下的「长得像」会让人误以为是同一模型的不同版本
                        const filtered = list.filter(c => wantTypes.some(t =>
                            String(c.type || "").toLowerCase().includes(t) ||
                            String(c.mtype || "").toLowerCase().includes(t)))
                            .sort((a, b) => mplCandidateSim(b, it.name) - mplCandidateSim(a, it.name));
                        it.cands = mplDropApproxWhenBetterCands(filtered.slice(0, 1), it.local);
                    } catch (e) { it.cands = []; }
                    finally { fill(it); }
                };
                // 档案站这一批一次取回：浏览器对同一主机（127.0.0.1:8188）只有 6 个并发连接，
                // 逐条发会被卡成 15/6≈3 批，每批 ~3s 就是 9s 的来源；批量接口里本机线程池并发查，
                // 15 条 ≈ 单条耗时（一次往返）。RED 兜底仍是逐条发。
                let batch = {};
                let batchQuota = null;
                try {
                    const ctl = new AbortController();
                    const timer = setTimeout(() => ctl.abort(), 25000);
                    const r = await fetch("/malora/lora/archive_search_batch", {
                        method: "POST", headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            names: need.map(it => it.name),
                            families: Array.from(canvasBaseFams || []),
                        }),
                        signal: ctl.signal,
                    });
                    const j = await r.json();
                    batch = (j && j.items) || {};
                    batchQuota = (j && j.quota) || null;
                    clearTimeout(timer);
                } catch (e) { batch = {}; }
                let cursor = 0;
                const worker = async () => {
                    while (cursor < need.length) {
                        const it = need[cursor++];
                        const pre = Array.isArray(batch[it.name]) ? batch[it.name] : undefined;
                        // 档案站配额打满时不能把「没查成」说成「没这个模型」：
                        // 队列照走 RED 兜底，空结果处标注真实原因
                        if (pre && !pre.length && batchQuota && batchQuota.blocked) {
                            const mins = Math.max(1, Math.round((batchQuota.waitSec || 0) / 60));
                            it._quotaHint = `档案站接口配额已满（约 ${mins} 分钟后恢复），本条只查了 RED`;
                        }
                        await searchOne(it, pre);
                    }
                };
                await Promise.all(Array.from({ length: Math.min(12, need.length) }, worker));
                renderList._running = false;
            })();
        }
    };

    // 面板抬头always带一行扫描统计：出问题时光看截图就能判断是「引用没扫到」还是「判定/候选出错」
    const mplScanStatText = (refCount) => {
        try {
            const d = window.__mplScanDebug || {};
            const g = d.graphs != null ? d.graphs : mplAllGraphs().length;
            return "　·　扫描：图 " + g + " / 引用 " + (refCount || 0) + " / 命中缺失 " + allItems.length;
        } catch (e) { return ""; }
    };

    const scan = async () => {
        subEl.textContent = "正在扫描画布…";
        list.innerHTML = "";
        refresh.disabled = true;
        // 先把 loras 清单拉到（cookie 里有缓存时 0 次请求）：WeiLin 堆里只留裸名时要靠它还原真实路径
        try { await mplLoadModelFolder("loras"); } catch (e) {}
        // 每次打开面板先把旧的修复映射重放一遍：刷新后没落盘的临时工作流也能恢复到修好的状态
        // （force：面板是用户主动打开的，这里重放是可见的；页面加载时的自动重放受开关控制）
        // 打开面板时不再重放任何历史修复：修复只由用户当次操作触发
        const refs = mplCollectCanvasModelRefs(false);
        // 画布底模家族：从 checkpoint / UNet 加载器推断，用来筛掉跨家族的本地/下载候选
        const baseFams = canvasBaseFams = new Set();
        refs.forEach(r => {
            if (r.folder !== "checkpoints" && r.folder !== "diffusion_models") return;
            mplBaseFamilies(r.name).forEach(f => baseFams.add(f));
        });
        const folders = [...new Set(refs.filter(r => r.folder).map(r => r.folder))];
        const sets = {};
        await Promise.all(folders.map(async f => { sets[f] = await mplLoadModelFolder(f); }));
        // 有不认识控件名的情况（ZML 堆之类）→ 用所有模型目录的并集兜底，避免误报
        const needUnion = refs.some(r => !r.folder);
        const union = needUnion ? await mplLoadAllModels() : null;
        const groups = new Map();
        refs.forEach(r => {
            const set = r.folder ? sets[r.folder] : union;
            if (!set || !mplModelMissing(r.name, set)) return;
            const key = r.kind + "|" + mplModelKey(r.name);
            if (!groups.has(key)) {
                const rawList = r.folder ? (_mplModelRawCache[r.folder] || []) : _mplAllModelRaw;
                // 同名文件在别的子目录里 → 不是缺文件，是「路径不对」（别人工作流的目录结构不同）
                const altPath = mplAltModelPath(r.name, r.folder);
                let local = mplBestLocalMatch(r.name, rawList, baseFams);
                if (altPath && (!local || !local.exact)) {
                    // 有确切同名文件就直接当 100% 本地匹配，让「本地匹配/一键修复」能一键把路径对齐
                    local = { name: altPath, sim: 1, exact: true, all: [{ name: altPath, sim: 1 }] };
                }
                groups.set(key, {
                    name: r.name, kind: r.kind, nodes: [], refs: [], cand: undefined,
                    local, altPath, pathBroken: !!altPath,
                });
            }
            const g = groups.get(key);
            if (!g.nodes.some(x => x.node === r.node && x.owner === (r.owner || null))) g.nodes.push(r);
            g.refs.push(r);
        });
        const sortItems = (a, b) => {
            const ka = MPL_KIND_ORDER.indexOf(a.kind), kb = MPL_KIND_ORDER.indexOf(b.kind);
            return (ka < 0 ? 99 : ka) - (kb < 0 ? 99 : kb) || a.name.localeCompare(b.name);
        };
        allItems = [...groups.values()].sort(sortItems);
        // 双保险（12/03 实测：画布扫描只认出 1 个，ComfyUI 顶栏却报 8 个问题）：
        // 官方缺失清单永远合并进来，不再只在「自己扫到 0 个」时才用。
        // 我们自己的 refs 收集依赖节点是否接线/控件值形状，容易整类漏掉（如成排的 LoraLoaderModelOnly）；
        // 官方那份是驱动红框的，权威性更高，直接当补充来源。
        let officialNote = "";
        window.__mplScanDebug = { graphs: mplAllGraphs().length, refs: refs.length, itemsByRefs: allItems.length };
        try {
            const res = typeof app?.refreshMissingModels === "function"
                ? await app.refreshMissingModels({ reloadDefs: false, silent: true })
                : null;
            const cands = (res && Array.isArray(res.confirmedCandidates) ? res.confirmedCandidates : [])
                .filter(c => c && c.isMissing === true && c.name && mplLooksLikeModelFile(c.name));
            const findNode = (id) => {
                let hit = null;
                mplAllGraphs().forEach(g => { (g?._nodes || []).forEach(n => { if (!hit && String(n.id) === String(id)) hit = n; }); });
                return hit;
            };
            let added = 0;
            // 同一份模型在两个来源里 kind 可能不一样（自己按控件猜成 UNet、官方按节点类型给 UNet），
            // 分组键里带 kind 会导致同一个文件重复两行 → 先按「模型名」查重
            const byName = new Map();
            groups.forEach(g => { const k = mplModelKey(g.name); if (k && !byName.has(k)) byName.set(k, g); });
            cands.forEach(c => {
                const nk = mplModelKey(c.name);
                const exist = byName.get(nk);
                if (exist) {
                    // 已有行：只补节点/引用，不再新建分组
                    const node = findNode(c.nodeId);
                    if (node && !exist.nodes.some(x => x.node === node)) {
                        exist.nodes.push({ node, owner: null });
                        exist.refs.push({ node, folder: MPL_MODEL_FOLDER_MAP[c.widgetName] || null, kind: exist.kind, name: c.name, official: true });
                    }
                    return;
                }
                const key = "Model|" + nk;
                if (groups.has(key)) return;
                const node = findNode(c.nodeId);
                const folder = MPL_MODEL_FOLDER_MAP[c.widgetName] || null;
                const rawList = folder ? (_mplModelRawCache[folder] || []) : _mplAllModelRaw;
                const altPath = folder ? mplAltModelPath(c.name, folder) : null;
                const kind = mplGuessKind([c.widgetName, c.nodeType].filter(Boolean).join(" "), c.name);
                let local = mplBestLocalMatch(c.name, rawList, baseFams);
                if (altPath && (!local || !local.exact)) {
                    local = { name: altPath, sim: 1, exact: true, all: [{ name: altPath, sim: 1 }] };
                }
                const g = {
                    name: c.name,
                    kind,
                    nodes: node ? [{ node, owner: null }] : [],
                    refs: node ? [{ node, folder, kind, name: c.name, official: true }] : [],
                    cand: undefined,
                    local, altPath, pathBroken: !!altPath,
                };
                groups.set(key, g);
                byName.set(nk, g);
                added += 1;
            });
            if (added) {
                allItems = [...groups.values()].sort(sortItems);
                officialNote = "（其中 " + added + " 个是画布扫描没算到、从 ComfyUI 官方缺失清单补进来的，同样可一键修复）";
            }
            window.__mplScanDebug.officialMissing = cands.length;
            window.__mplScanDebug.officialAdded = added;
        } catch (e) { console.warn("[MA Loader] 官方缺失清单核对失败:", e); }
        const scopeNote = "只算真正参与运行的加载器，子图里的也算，静音/旁路/没接线的/被忽略的不算；候选已按底模家族筛选（XL/光辉同系）";
        subEl.textContent = allItems.length
            ? "画布上缺 " + allItems.length + " 个模型（" + scopeNote + "）。每个只给 1 条候选。" + officialNote + mplScanStatText(refs.length)
            : "画布上没有缺失的模型 🎉（本次扫到 " + refs.length + " 个模型引用；若你确认还缺，点「重新扫描」或按 Ctrl+F5 再试）" + mplScanStatText(refs.length);
        refresh.disabled = false;
        renderTabs();
        renderList();
    };

    refresh.onclick = async () => {
        // 重扫前先把「本地匹配」攒下的改动收尾，否则重扫会把未保存的改动直接冲掉
        try { if (pendingFix.refs || pendingFix.errors) await flushPendingFix(); } catch (e) { console.warn("[MA Loader] 收尾失败:", e); }
        Object.keys(_mplModelListCache).forEach(k => delete _mplModelListCache[k]);
        Object.keys(_mplModelRawCache).forEach(k => delete _mplModelRawCache[k]);
        _mplAllModelSet = null;
        _mplAllModelRaw = [];
        _mplFolderNames = null;
        allItems = [];
        scan();
    };
    // 诊断：把扫描口径、每个引用的判定、以及「没被计入」的模型值全摊开
    diagBtn.onclick = async () => {
        subEl.textContent = "正在诊断…";
        const out = [];
        const graphs = mplAllGraphs();
        let nodeTotal = 0, nodeLinked = 0;
        graphs.forEach(g => { (g?._nodes || []).forEach(n => { nodeTotal++; if (mplNodeLinked(n, false)) nodeLinked++; }); });
        const refs = mplCollectCanvasModelRefs(false);
        const folders = [...new Set(refs.filter(r => r.folder).map(r => r.folder))];
        let union = null;
        try { union = await mplLoadAllModels(); } catch (e) {}
        try { await mplLoadModelFolder("loras"); } catch (e) {}
        const sets = {};
        await Promise.all(folders.map(async f => { sets[f] = await mplLoadModelFolder(f); }));
        out.push("图 " + graphs.length + "个 / 节点 " + nodeTotal + " / 计入运行 " + nodeLinked + " / 模型引用 " + refs.length);
        refs.forEach(r => {
            const set = r.folder ? sets[r.folder] : union;
            const alt = set ? mplAltModelPath(r.name, r.folder) : null;
            const miss = !set ? "无清单"
                : alt ? ("路径≠→" + alt)
                : (mplModelMissing(r.name, set) ? "缺★" : "有");
            out.push("[" + miss + "] " + r.kind + " · " + (r.folder || "?") + " · " + r.name + " · 清单" + (set ? set.size : 0));
        });
        const seen = new Set(refs.map(r => (r.node ? String(r.node.id) : "?") + "|" + mplModelKey(r.name)));
        graphs.forEach(g => (g?._nodes || []).forEach(n => {
            (n.widgets || []).forEach(w => {
                mplDeepModelStrings(mplReadWidget(w), []).forEach(nm => {
                    if (!mplLooksLikeModelFile(nm)) return;
                    if (seen.has(String(n.id) + "|" + mplModelKey(nm))) return;
                    out.push("[没计入] " + n.type + "#" + n.id + " · " + (w.name || "?") + " · " + nm
                        + " · mode=" + n.mode + " linked=" + mplNodeLinked(n, false));
                });
            });
            if (!(n.widgets || []).length && Array.isArray(n.widgets_values)) {
                mplDeepModelStrings(n.widgets_values, []).forEach(nm => {
                    if (!mplLooksLikeModelFile(nm)) return;
                    if (seen.has(String(n.id) + "|" + mplModelKey(nm))) return;
                    out.push("[没计入·values] " + n.type + "#" + n.id + " · " + nm + " · mode=" + n.mode + " linked=" + mplNodeLinked(n, false));
                });
            }
        }));
        list.innerHTML = "";
        const pre = document.createElement("pre");
        pre.style.cssText = "margin:0;white-space:pre-wrap;word-break:break-all;font:11.5px/1.55 ui-monospace,Consolas,monospace;color:#c8cad6;";
        pre.textContent = out.join("\n");
        list.appendChild(pre);
        subEl.textContent = "诊断完成：共 " + out.length + " 行（★=判定缺失）。截图或复制这些行发我。";
    };
    scan();
}

// ===== 顶栏 M 图标菜单：基础模型 / LoRA 模型 / LORA串导入 / 缺失模型补全 / 设置 =====
let _mplTopbarMenu = null;

function mplCloseTopbarMenu() {
    if (_mplTopbarMenu && _mplTopbarMenu.parentNode) _mplTopbarMenu.remove();
    _mplTopbarMenu = null;
    document.removeEventListener("mousedown", _mplTopbarMenuOutside, true);
    document.removeEventListener("pointerdown", _mplTopbarMenuOutside, true);
    window.removeEventListener("blur", mplCloseTopbarMenu);
    window.removeEventListener("resize", mplCloseTopbarMenu);
}
function _mplTopbarMenuOutside(ev) {
    if (!_mplTopbarMenu) return;
    if (_mplTopbarMenu.contains(ev.target)) return;
    if (ev.target && ev.target.closest && ev.target.closest("#mpl-topbar-btn")) return;
    mplCloseTopbarMenu();
}

function mplOpenTopbarMenu(anchor) {
    mplCloseTopbarMenu();
    const menu = document.createElement("div");
    menu.style.cssText = "position:fixed;z-index:10050;min-width:212px;background:#1e1f26;border:1px solid #3b3c46;border-radius:10px;box-shadow:0 14px 36px rgba(0,0,0,.55);padding:5px;color:#e8e8ee;font-size:12.5px;";
    const rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
    let left = rect ? rect.left : 20;
    let top = rect ? rect.bottom + 6 : 60;
    left = Math.max(8, Math.min(left, window.innerWidth - 230));
    top = Math.max(8, Math.min(top, window.innerHeight - 190));
    menu.style.left = left + "px";
    menu.style.top = top + "px";

    const item = (icon, title, desc, color, onClick) => {
        const accent = color || "#8fa6ff";
        const row = document.createElement("button");
        row.type = "button";
        row.style.cssText = "display:flex;align-items:center;gap:9px;width:100%;padding:8px 9px;background:transparent;border:none;border-radius:7px;color:#e8e8ee;cursor:pointer;text-align:left;";
        row.onmouseenter = () => { row.style.background = "#2a2c36"; };
        row.onmouseleave = () => { row.style.background = "transparent"; };
        const iconBox = document.createElement("span");
        iconBox.innerHTML = mplIcon(icon, 16);
        iconBox.style.cssText = "display:inline-flex;color:" + accent + ";flex:0 0 16px;";
        const textBox = document.createElement("span");
        textBox.style.cssText = "display:flex;flex-direction:column;min-width:0;";
        const titleEl = document.createElement("span");
        titleEl.textContent = title;
        titleEl.style.cssText = "font-weight:600;font-size:12.5px;color:" + accent + ";";
        const descEl = document.createElement("span");
        descEl.textContent = desc;
        descEl.style.cssText = "color:#8b8d9b;font-size:11px;";
        textBox.appendChild(titleEl);
        textBox.appendChild(descEl);
        row.appendChild(iconBox);
        row.appendChild(textBox);
        row.onclick = (e) => {
            e.stopPropagation();
            mplCloseTopbarMenu();
            onClick();
        };
        menu.appendChild(row);
        return row;
    };

    item("layers", "基础模型", "Checkpoint / Diffusion 清单与信息", "#8fa6ff", () => mplShowBaseModelsPage());
    item("grid", "LoRA 模型", "浏览、添加或替换 LoRA", "#8fe3d2", () => mplOpenTopbarLoraModal());
    item("paste", "LORA串导入", "粘贴 <lora:名称:M:C> 串，或拖入图片/工作流", "#c6a9ff", () => mplOpenTopbarLoraString());
    item("download", "缺失模型补全", "扫画布上真正在用的加载器，逐个给下载候选", "#ffd479", () => mplOpenMissingModelsPanel());
    item("settings", "设置", "画廊、筛选与视图开关", "#9aa3b2", () => mplShowManagerSettings());

    document.body.appendChild(menu);
    _mplTopbarMenu = menu;
    setTimeout(() => {
        // 只挂 mousedown 不够：LiteGraph 的 canvas 在 pointerdown 里就 preventDefault，
        // 后续的 mousedown 兼容事件不会发出来，于是点空白画布关不掉这个菜单。
        // pointerdown 补上，capture 阶段先于 canvas 处理。
        document.addEventListener("pointerdown", _mplTopbarMenuOutside, true);
        document.addEventListener("mousedown", _mplTopbarMenuOutside, true);
        window.addEventListener("blur", mplCloseTopbarMenu);
        window.addEventListener("resize", mplCloseTopbarMenu);
    }, 0);
}

// ===== 画廊开关（设置页唯一项）=====
function mplGalleryEnabled() {
    try {
        const v = localStorage.getItem("MA_GALLERY_ENABLED");
        return v === null ? true : v === "1";
    } catch (e) { return true; }
}
function mplSetGalleryEnabled(on) {
    try { localStorage.setItem("MA_GALLERY_ENABLED", on ? "1" : "0"); } catch (e) {}
}

function mplShowManagerSettings() {
    const existing = document.getElementById("mpl-settings-page");
    if (existing) { existing.remove(); return; }
    const overlay = document.createElement("div");
    overlay.id = "mpl-settings-page";
    overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:10060;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;";
    overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };

    const box = document.createElement("div");
    box.style.cssText = "width:520px;max-width:96vw;background:#1e1f26;border:1px solid #3b3c46;border-radius:12px;overflow:hidden;box-shadow:0 20px 52px rgba(0,0,0,.6);color:#e8e8ee;";

    const head = document.createElement("div");
    head.style.cssText = "display:flex;align-items:center;gap:9px;padding:12px 16px;border-bottom:1px solid #3b3c46;";
    const iconBox = document.createElement("span");
    iconBox.innerHTML = mplIcon("settings", 16);
    iconBox.style.cssText = "display:inline-flex;color:#8fa6ff;";
    const title = document.createElement("div");
    title.textContent = "设置";
    title.style.cssText = "flex:1;font-size:14px;font-weight:600;";
    const closeX = document.createElement("button");
    closeX.type = "button";
    closeX.textContent = "×";
    closeX.style.cssText = "background:transparent;border:none;color:#8b8d9b;font-size:20px;line-height:1;cursor:pointer;padding:0 4px;";
    closeX.onclick = () => overlay.remove();
    head.appendChild(iconBox);
    head.appendChild(title);
    head.appendChild(closeX);

    const body = document.createElement("div");
    body.style.cssText = "padding:16px;display:flex;flex-direction:column;gap:14px;";

    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:flex-start;gap:14px;";
    const left = document.createElement("div");
    left.style.cssText = "flex:1;min-width:0;";
    const rowTitle = document.createElement("div");
    rowTitle.textContent = "启用画廊";
    rowTitle.style.cssText = "font-size:13px;font-weight:600;margin-bottom:4px;";
    const rowDesc = document.createElement("div");
    rowDesc.textContent = "开启后，模型选择使用插件自带的图片画廊界面；关闭则回落到 ComfyUI 原生 LoRA 选择弹窗，适合不习惯画廊的人。";
    rowDesc.style.cssText = "font-size:11.5px;color:#8b8d9b;line-height:1.6;";
    left.appendChild(rowTitle);
    left.appendChild(rowDesc);

    let enabled = mplGalleryEnabled();
    const switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.style.cssText = "flex:0 0 auto;width:46px;height:24px;border-radius:12px;border:none;cursor:pointer;position:relative;transition:background .15s;margin-top:2px;";
    const knob = document.createElement("span");
    knob.style.cssText = "position:absolute;top:2px;width:20px;height:20px;border-radius:50%;background:#fff;transition:left .15s;";
    switchBtn.appendChild(knob);
    const paintSwitch = () => {
        switchBtn.style.background = enabled ? "#6c8cff" : "#454856";
        knob.style.left = enabled ? "24px" : "2px";
    };
    paintSwitch();
    switchBtn.onclick = () => {
        enabled = !enabled;
        mplSetGalleryEnabled(enabled);
        paintSwitch();
        note.textContent = "已保存。刷新页面（Ctrl+F5）后生效。";
        note.style.color = "#ffd166";
    };
    row.appendChild(left);
    row.appendChild(switchBtn);
    body.appendChild(row);

    const note = document.createElement("div");
    note.textContent = "修改后需要刷新页面（Ctrl+F5）才会生效。";
    note.style.cssText = "font-size:11.5px;color:#8b8d9b;";
    body.appendChild(note);

    const foot = document.createElement("div");
    foot.style.cssText = "display:flex;justify-content:flex-end;padding:10px 16px;border-top:1px solid #3b3c46;";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "关闭";
    closeBtn.style.cssText = "padding:7px 16px;background:#2c2e38;border:1px solid #3b3c46;border-radius:8px;color:#c8cad6;font-size:12.5px;cursor:pointer;";
    closeBtn.onclick = async () => {
        // 关窗前把「本地匹配」攒下的改动一次性收尾（只保存一次）；有失败项就不落盘
        try { if (pendingFix.refs || pendingFix.errors) await flushPendingFix(); } catch (e) { console.warn("[MA Loader] 收尾失败:", e); }
        overlay.remove();
    };
    foot.appendChild(closeBtn);

    box.appendChild(head);
    box.appendChild(body);
    box.appendChild(foot);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
}

// ===== 基础模型独立页（Checkpoint / Diffusion）=====
// 与「LoRA 模型」弹窗完全分开：自己的数据、自己的搜索/排序/路径栈，
// 数据来自插件自建接口 /malora/base_models/list（读模型同目录的 sidecar）。
const MPL_BASE_PAGE = {
    dialog: null,
    loaded: false,
    loading: null,
    byKey: new Map(),
    tree: {},
    root: [],
    path: [],
    sortMode: "name",
    sortDir: "desc",
    grid: null,
    observer: null,
    queue: [],
    flushing: false,
    timer: null,
};

function mplBasePageStateLoad() {
    try {
        const raw = localStorage.getItem("MA_BASE_PAGE_STATE");
        return raw ? (JSON.parse(raw) || {}) : {};
    } catch (e) { return {}; }
}
function mplBasePageStateSave() {
    const st = MPL_BASE_PAGE;
    try {
        localStorage.setItem("MA_BASE_PAGE_STATE", JSON.stringify({
            path: st.path || [],
            sortMode: st.sortMode,
            sortDir: st.sortDir
        }));
    } catch (e) {}
}
// 恢复的目录如果已经被删掉/改名，就退回根目录
function mplBasePathValid(path) {
    const st = MPL_BASE_PAGE;
    let node = { files: st.root, folders: st.tree };
    for (const name of path || []) {
        const child = node.folders && node.folders[name];
        if (!child) return false;
        node = child;
    }
    return true;
}

function mplBaseFolderNode() {
    const st = MPL_BASE_PAGE;
    if (!st.path.length) return { files: st.root, folders: st.tree };
    let node = { files: st.root, folders: st.tree };
    for (const name of st.path) {
        const child = node.folders[name];
        if (!child) return { files: [], folders: {} };
        node = child;
    }
    return { files: node.files || [], folders: node.folders || {} };
}
function mplBaseAddNode(tree, parts, key) {
    if (!parts.length) return;
    const head = parts[0];
    tree[head] = tree[head] || { files: [], folders: {} };
    if (parts.length === 1) tree[head].files.push(key);
    else mplBaseAddNode(tree[head].folders, parts.slice(1), key);
}
function mplBuildBaseIndex(items) {
    const st = MPL_BASE_PAGE;
    st.byKey.clear();
    st.tree = {};
    st.root = [];
    for (const item of items || []) {
        if (!item || !item.file_path || st.byKey.has(item.file_path)) continue;
        st.byKey.set(item.file_path, item);
        const folder = String(item.folder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (!folder) st.root.push(item.file_path);
        else mplBaseAddNode(st.tree, folder.split("/").filter(Boolean), item.file_path);
    }
}
function mplLoadBaseList(force) {
    const st = MPL_BASE_PAGE;
    if (!force && st.loaded) return Promise.resolve();
    if (st.loading) return st.loading;
    st.loading = (async () => {
        try {
            const resp = await api.fetchApi("/malora/base_models/list" + (force ? "?force=1" : ""));
            const data = await resp.json();
            if (data && data.error) throw new Error(data.error);
            mplBuildBaseIndex((data && data.items) || []);
            if (force) mplThumbDropNulls();
            st.loaded = true;
        } catch (e) {
            console.warn("[MA Loader] 基础模型列表读取失败:", e);
            mplBuildBaseIndex([]);
        } finally {
            st.loading = null;
        }
    })();
    return st.loading;
}
function mplBaseNameOf(key) {
    const item = MPL_BASE_PAGE.byKey.get(key);
    if (!item) return String(key).split(/[/\\]/).pop();
    // 排序也按文件名，跟卡片上看到的一致
    return item.file_name || item.model_name || String(key).split(/[/\\]/).pop();
}
function mplBasePreviewPath(item) {
    if (!item) return "";
    if (item.preview_path) return String(item.preview_path).replace(/\\/g, "/");
    const url = item.preview_url || "";
    if (!url) return "";
    if (!String(url).includes("?")) return String(url).replace(/\\/g, "/");
    try {
        const q = String(url).indexOf("?");
        return new URLSearchParams(q >= 0 ? String(url).slice(q + 1) : "").get("path") || "";
    } catch (e) { return ""; }
}
function mplBaseSortKeys(keys) {
    const st = MPL_BASE_PAGE;
    const arr = (keys || []).slice();
    const val = (key) => {
        const item = st.byKey.get(key) || {};
        return st.sortMode === "time" ? Number(item.modified || 0) : String(mplBaseNameOf(key)).toLowerCase();
    };
    arr.sort((a, b) => {
        const x = val(a), y = val(b);
        if (x === y) return 0;
        const r = (x < y) ? -1 : 1;
        return st.sortDir === "desc" ? -r : r;
    });
    return arr;
}

// 视口懒加载：只给进入视口的卡片拉缩略图，按 40 张一批走批量接口
function mplBaseFlushThumbQueue() {
    const st = MPL_BASE_PAGE;
    if (st.flushing || !st.queue.length) return;
    st.flushing = true;
    (async () => {
        try {
            while (st.queue.length) {
                const batch = st.queue.splice(0, 40);
                const need = [];
                for (const item of batch) {
                    const key = mplThumbKey(item.name, item.w);
                    if (!MPL_THUMB_MEM.has(key)) need.push(item.name);
                }
                if (need.length) await mplLoadThumbs(need, batch[0].w || 200, "base");
                for (const item of batch) {
                    if (!item.img || !item.img.isConnected) continue;
                    const key = mplThumbKey(item.name, item.w);
                    const cached = MPL_THUMB_MEM.get(key);
                    if (item.spinner) item.spinner.remove();
                    if (MPL_THUMB_MEM.has(key) && cached) {
                        item.img.src = cached;
                        item.img.style.opacity = "1";
                    } else {
                        item.img.style.display = "none";
                        if (item.imgBox && !item.imgBox.querySelector(".mpl-noimg")) {
                            const fb = document.createElement("div");
                            fb.className = "mpl-noimg";
                            fb.textContent = "No Image";
                            fb.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;background:#252525;";
                            item.imgBox.appendChild(fb);
                        }
                    }
                }
            }
        } finally {
            st.flushing = false;
            if (st.queue.length) mplBaseFlushThumbQueue();
        }
    })();
}
function mplBaseObserver() {
    const st = MPL_BASE_PAGE;
    if (st.observer) return st.observer;
    st.observer = new IntersectionObserver((entries) => {
        let queued = false;
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const el = entry.target;
            st.observer.unobserve(el);
            // URL 模式（和 LoRA 弹窗一致）：进视口才挂 src，浏览器自己缓存
            const urlItem = el.__lywUrlThumb;
            if (urlItem) {
                delete el.__lywUrlThumb;
                urlItem.img.src = urlItem.url;
                continue;
            }
            const item = el.__lywThumbItem;
            if (!item) continue;
            st.queue.push(item);
            queued = true;
        }
        if (queued) mplBaseFlushThumbQueue();
    }, { root: st.grid, rootMargin: "240px 0px" });
    return st.observer;
}

function mplBaseCard(key) {
    const st = MPL_BASE_PAGE;
    const item = st.byKey.get(key);
    if (!item) return null;
    const card = document.createElement("div");
    card.style.cssText = "position:relative;border-radius:9px;overflow:hidden;background:#252730;border:1px solid #3b3c46;cursor:pointer;aspect-ratio:3/4;transition:border-color .13s,box-shadow .13s,opacity .12s;opacity:0;";
    const imgBox = document.createElement("div");
    imgBox.style.cssText = "position:absolute;inset:0;background:#111;";
    const img = document.createElement("img");
    img.style.cssText = "width:100%;height:100%;object-fit:cover;opacity:0;transition:none;display:block;";
    img.decoding = "async";
    // 封面解码好之前卡片保持透明，避免「黑块 → 图」的闪烁
    const reveal = () => { img.style.opacity = "1"; card.style.opacity = "1"; };
    img.onload = reveal;
    imgBox.appendChild(img);

    const previewPath = mplBasePreviewPath(item);
    if (!previewPath) {
        const fb = document.createElement("div");
        fb.className = "mpl-noimg";
        fb.textContent = "No Image";
        fb.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;background:#252525;";
        imgBox.appendChild(fb);
        img.style.display = "none";
        card.style.opacity = "1";
    } else {
        img.onerror = () => {
            img.style.display = "none";
            if (!imgBox.querySelector(".mpl-noimg")) {
                const fb = document.createElement("div");
                fb.className = "mpl-noimg";
                fb.textContent = "No Image";
                fb.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;background:#252525;";
                imgBox.appendChild(fb);
            }
            card.style.opacity = "1";
        };
        img.fetchPriority = "high";
        img.src = api.apiURL(`/malora/base_models/image?path=${encodeURIComponent(previewPath)}&w=200`);
        if (img.complete && img.naturalWidth > 0) reveal();
        else setTimeout(() => { card.style.opacity = "1"; }, 400);
    }

    const nameBox = document.createElement("div");
    // 卡片上显示文件名（模型页标题名只在信息窗里当参考）
    nameBox.textContent = item.file_name || item.model_name || "";
    nameBox.title = (item.file_name || "") + (item.model_name && item.model_name !== item.file_name ? "  ·  " + item.model_name : "") + (item.base_model ? "  ·  " + item.base_model : "");
    nameBox.style.cssText = "position:absolute;bottom:0;left:0;width:100%;padding:4px 6px;font-size:11px;color:#eee;background:rgba(0,0,0,.82);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box;z-index:1;text-align:center;";

    card.onmouseenter = () => { card.style.borderColor = "rgba(108,140,255,.55)"; card.style.boxShadow = "0 0 0 2px rgba(108,140,255,.18)"; };
    card.onmouseleave = () => { card.style.borderColor = "#3b3c46"; card.style.boxShadow = "none"; };
    card.onclick = () => mplShowBaseModelInfo(item);
    card.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        mplBaseContextMenu(item, e);
    };

    card.appendChild(imgBox);
    card.appendChild(nameBox);
    return card;
}

// 基础模型信息窗：布局对齐 LoRA 信息窗（左图 + 右侧可复制字段 + 底部按钮），
// 但没有推荐权重/触发词/备注，也没有「删除模型」。
function mplBaseCopyText(text) {
    const value = String(text == null ? "" : text);
    const fallback = () => {
        const ta = document.createElement("textarea");
        ta.value = value;
        ta.style.cssText = "position:fixed;left:-9999px;top:0;";
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand("copy"); mplFlash("已复制"); } catch (e) { mplFlash("复制失败"); }
        ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(() => mplFlash("已复制"), fallback);
    } else fallback();
}

function mplBaseCivitaiUrl(item) {
    if (!item) return "";
    const modelId = Number(item.civitai_model_id || 0);
    const versionId = Number(item.civitai_version_id || 0);
    if (!modelId) return "";
    return "https://civitai.com/models/" + modelId + (versionId ? ("?modelVersionId=" + versionId) : "");
}

// 让后端在系统文件管理器里打开目录并选中该模型（浏览器自己没这个权限）
async function mplRevealBaseModel(path) {
    if (!path) return;
    try {
        const resp = await api.fetchApi("/malora/base_models/open_folder", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: path })
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data && data.status === "success") return;
        mplFlash("打开失败：" + ((data && data.message) || ("HTTP " + resp.status)), 3600);
    } catch (error) {
        mplFlash("打开失败：" + (error && error.message ? error.message : error), 3600);
    }
}

// 基础模型卡片的右键菜单：单条爬取信息 / 打开 Civitai / 定位文件夹 / 复制路径
function mplBaseContextMenu(item, ev) {
    if (!item) return;
    const menu = document.createElement("div");
    menu.style.cssText = "position:fixed;min-width:186px;background:#23242c;border:1px solid #41434f;border-radius:9px;padding:5px;box-shadow:0 12px 32px rgba(0,0,0,.55);z-index:10130;font-size:12.5px;color:#dfe2ea;";
    const mk = (text, fn, disabled) => {
        const row = document.createElement("div");
        row.textContent = text;
        row.style.cssText = "padding:7px 10px;border-radius:6px;cursor:" + (disabled ? "default" : "pointer") + ";opacity:" + (disabled ? ".42" : "1") + ";white-space:nowrap;";
        if (!disabled) {
            row.onmouseenter = () => { row.style.background = "#32343f"; };
            row.onmouseleave = () => { row.style.background = "transparent"; };
            row.onclick = () => { close(); fn(); };
        }
        menu.appendChild(row);
        return row;
    };
    mk("爬取信息", () => mplFetchBaseInfoOne(item));
    mk(item.preview_path ? "替换封面（本地图片）" : "上传封面（本地图片）", () => mplPickBasePreview(item));
    const civitaiUrl = mplBaseCivitaiUrl(item);
    mk("在 Civitai 查看", () => { window.open(civitaiUrl, "_blank", "noopener"); }, !civitaiUrl);
    mk("打开所在文件夹", () => mplRevealBaseModel(item.file_path));
    mk("复制文件路径", () => mplBaseCopyText(item.file_path || ""));

    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    let left = ev.clientX, top = ev.clientY;
    if (left + rect.width > window.innerWidth - 6) left = window.innerWidth - rect.width - 6;
    if (top + rect.height > window.innerHeight - 6) top = window.innerHeight - rect.height - 6;
    menu.style.left = Math.max(6, left) + "px";
    menu.style.top = Math.max(6, top) + "px";
    const close = () => {
        menu.remove();
        document.removeEventListener("mousedown", outside, true);
        window.removeEventListener("blur", close);
    };
    const outside = (e) => { if (!menu.contains(e.target)) close(); };
    setTimeout(() => document.addEventListener("mousedown", outside, true), 0);
    window.addEventListener("blur", close);
}

// 单条爬取：抓完顺手刷新卡片，免得还要手动点「刷新」
async function mplFetchBaseInfoOne(item) {
    if (!item || !item.file_path) return;
    const tip = mplFlash("正在爬取： " + (item.file_name || ""), 60000);
    try {
        const res = await mplFetchBaseInfoBatch([item.file_path]);
        const r = res.results[item.file_path];
        tip.remove();
        if (r && r.success) {
            mplFlash("已获取：" + (r.model_name || "") + (r.matched_by === "search" ? "（按名字匹配，请核对）" : ""), 3600);
            mplThumbDropNulls();
            mplNotifyPreviewUpdated(item.file_path);
            await mplLoadBaseList(true);
            if (!mplBasePathValid(MPL_BASE_PAGE.path)) MPL_BASE_PAGE.path = [];
            mplRenderBasePage();
        } else {
            mplFlash("没找到：" + ((r && r.error) || "Civitai 上没有这个模型"), 4600);
            await mplLoadBaseList(true);
            mplRenderBasePage();
        }
    } catch (error) {
        tip.remove();
        mplFlash("爬取失败：" + (error && error.message ? error.message : error), 4000);
    }
}

// 基础模型封面：手动上传/替换（信息窗和卡片右键菜单共用一套）
async function mplUploadBasePreviewFile(item, file) {
    if (!item || !item.file_path || !file) return null;
    if (!/^image\//i.test(file.type || "")) {
        void mplAlert("请选择图片文件");
        return null;
    }
    const buf = await file.arrayBuffer();
    const resp = await api.fetchApi(`/malora/base_models/upload_preview?path=${encodeURIComponent(item.file_path)}`, {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: buf,
    });
    const rj = await resp.json().catch(() => ({}));
    if (!resp.ok || rj.success === false) throw new Error(rj.error || ("HTTP " + resp.status));
    // 本页缓存 + 画廊（模型选择弹窗）的旧图、旧版本号一起作废
    mplNotifyPreviewUpdated(item.file_path);
    if (rj.preview) item.preview_path = rj.preview;
    // URL 模式：封面路径不变时浏览器会拿三天缓存，必须给这两个 key 打时间戳
    mplBumpImage(item.file_path);
    if (item.preview_path) mplBumpImage(item.preview_path);
    await mplLoadBaseList(true);
    if (MPL_BASE_PAGE.dialog) mplRenderBasePage();
    return item.preview_path;
}

function mplPickBasePreview(item) {
    if (!item || !item.file_path) return;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = async () => {
        const f = input.files && input.files[0];
        if (!f) return;
        try {
            await mplUploadBasePreviewFile(item, f);
            mplFlash("封面已更新", 2400);
        } catch (e) {
            void mplAlert("上传封面失败: " + (e && e.message ? e.message : e));
        }
    };
    input.click();
}

function mplShowBaseModelInfo(item) {
    const overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:10100;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;";
    overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
    const box = document.createElement("div");
    box.style.cssText = "width:760px;max-width:100%;max-height:100%;background:#1e1f26;border:1px solid #3b3c46;border-radius:12px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 24px 60px rgba(0,0,0,.55);color:#e8e8ee;";
    const head = document.createElement("div");
    head.style.cssText = "display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid #3b3c46;";
    const titleEl = document.createElement("div");
    // 有 Civitai 信息就显示模型页标题名，没有就退回文件名
    const civitaiTitle = item.civitai_name || (item.from_civitai ? (item.model_name || "") : "");
    const titleText = (civitaiTitle && civitaiTitle !== item.file_name) ? civitaiTitle : (item.file_name || item.model_name || "基础模型");
    titleEl.textContent = titleText;
    titleEl.title = titleText;
    titleEl.style.cssText = "flex:1;font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    const closeX = document.createElement("button");
    closeX.type = "button";
    closeX.textContent = "×";
    closeX.style.cssText = "background:transparent;border:none;color:#8b8d9b;font-size:20px;line-height:1;cursor:pointer;padding:0 4px;";
    closeX.onclick = () => overlay.remove();
    head.appendChild(titleEl);
    head.appendChild(closeX);
    box.appendChild(head);

    const body = document.createElement("div");
    body.style.cssText = "display:flex;gap:18px;padding:18px;overflow:auto;";

    // 左：预览图，比例对齐 LoRA 窗口；没有图时这里就是上传入口（和「添加/替换 LoRA」一样）
    const imgWrap = document.createElement("div");
    imgWrap.style.cssText = "flex:0 0 186px;height:186px;background:#111;border-radius:10px;overflow:hidden;display:flex;align-items:center;justify-content:center;color:#7f8496;font-size:12px;border:1px dashed #43454f;position:relative;cursor:pointer;text-align:center;white-space:pre-line;line-height:1.7;";
    imgWrap.title = "点击选择图片，或把图片拖到这里上传封面";
    const emptyHint = () => { imgWrap.textContent = item.preview_path ? "点击或拖入图片\n替换封面" : "点击或拖入图片\n上传封面"; };
    const paintPreview = () => {
        const path = mplBasePreviewPath(item);
        if (!path) { emptyHint(); return; }
        imgWrap.textContent = "";
        imgWrap.replaceChildren();
        const im = document.createElement("img");
        im.style.cssText = "width:100%;height:100%;object-fit:cover;";
        im.onerror = () => { emptyHint(); };
        // 同样走浏览器缓存；换封面时带 &t= 时间戳，避免三天内看到旧图
        im.src = api.apiURL(`/malora/base_models/image?path=${encodeURIComponent(path)}&w=320${mplBustSuffix(path)}`);
        imgWrap.appendChild(im);
    };
    paintPreview();

    const baseFileInput = document.createElement("input");
    baseFileInput.type = "file";
    baseFileInput.accept = "image/*";
    baseFileInput.style.display = "none";
    const uploadBasePreview = async (file) => {
        if (!file) return;
        if (!/^image\//i.test(file.type || "")) {
            void mplAlert("请选择图片文件");
            return;
        }
        imgWrap.textContent = "上传中…";
        try {
            await mplUploadBasePreviewFile(item, file);
            paintPreview();
            mplFlash("封面已更新", 2400);
        } catch (e) {
            emptyHint();
            void mplAlert("上传封面失败: " + (e && e.message ? e.message : e));
        }
    };
    imgWrap.onclick = () => baseFileInput.click();
    baseFileInput.onchange = () => {
        const f = baseFileInput.files && baseFileInput.files[0];
        baseFileInput.value = "";
        if (f) void uploadBasePreview(f);
    };
    imgWrap.ondragover = (e) => {
        e.preventDefault();
        e.stopPropagation();
        imgWrap.style.borderColor = "var(--ma-accent, #6c8cff)";
        imgWrap.style.background = "rgba(108,140,255,0.12)";
    };
    imgWrap.ondragleave = () => {
        imgWrap.style.borderColor = "#43454f";
        imgWrap.style.background = "#111";
    };
    imgWrap.ondrop = (e) => {
        e.preventDefault();
        e.stopPropagation();
        imgWrap.style.borderColor = "#43454f";
        imgWrap.style.background = "#111";
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) void uploadBasePreview(f);
    };

    // 右：label + 只读输入框 + 右侧按钮（复制 / 在资源管理器里定位）
    const fields = document.createElement("div");
    fields.style.cssText = "flex:1;min-width:0;display:flex;flex-direction:column;gap:11px;font-size:12.5px;color:#cfd3de;";
    const row = (label, value, action) => {
        if (value === undefined || value === null || value === "") return;
        const text = String(value);
        const r = document.createElement("div");
        r.style.cssText = "display:flex;align-items:center;gap:10px;";
        const l = document.createElement("span");
        l.textContent = label;
        l.style.cssText = "flex:0 0 62px;color:#8b8d9b;";
        const v = document.createElement("input");
        v.type = "text";
        v.value = text;
        v.readOnly = true;
        v.title = text;
        v.style.cssText = "flex:1;min-width:0;padding:7px 10px;background:#252730;border:1px solid #3b3c46;border-radius:8px;color:#e6e8f0;font-size:12.5px;outline:none;";
        v.onfocus = () => v.select();
        const cp = document.createElement("button");
        cp.type = "button";
        const baseStyle = "flex:0 0 30px;height:30px;display:flex;align-items:center;justify-content:center;background:#2c2e38;border:1px solid #3b3c46;border-radius:7px;color:#9aa0b2;cursor:pointer;";
        if (action === "reveal") {
            cp.innerHTML = mplIcon("folder", 14);
            cp.title = "在资源管理器中打开并选中该模型";
            cp.style.cssText = baseStyle;
            cp.onclick = () => mplRevealBaseModel(item.file_path);
        } else {
            cp.innerHTML = mplIcon("copy", 14);
            cp.title = "复制";
            cp.style.cssText = baseStyle;
            cp.onclick = () => mplBaseCopyText(text);
        }
        r.appendChild(l);
        r.appendChild(v);
        r.appendChild(cp);
        fields.appendChild(r);
    };
    row("文件名", item.file_name);
    row("位置", item.file_path ? item.file_path.replace(/[/\\][^/\\]+$/, "") + "/" : (item.folder || ""), "reveal");
    row("基础模型", item.base_model || "未知");

    // 备注：可编辑，失焦或回车即保存（写进 sidecar 的 notes，并推给 LoRA Manager）
    const notesRow = document.createElement("div");
    notesRow.style.cssText = "display:flex;align-items:center;gap:10px;";
    const notesLabel = document.createElement("span");
    notesLabel.textContent = "备注";
    notesLabel.style.cssText = "flex:0 0 62px;color:#8b8d9b;";
    const notesInput = document.createElement("textarea");
    notesInput.value = item.notes || "";
    notesInput.rows = 2;
    notesInput.placeholder = "点击填写备注，会写进 sidecar，LoRA Manager 同步";
    notesInput.style.cssText = "flex:1;min-width:0;resize:vertical;padding:7px 10px;background:#252730;border:1px solid #4a4d5c;border-radius:8px;color:#e6e8f0;font-size:12.5px;font-family:inherit;line-height:1.5;outline:none;";
    notesInput.onfocus = () => { notesInput.style.borderColor = "#2f6fe4"; };
    let notesSaved = item.notes || "";
    let notesBusy = false;
    const saveNotes = async () => {
        if (notesBusy) return;
        const value = notesInput.value;
        if (value === notesSaved) { notesInput.style.borderColor = "#4a4d5c"; return; }
        if (!item.file_path) return;
        notesBusy = true;
        notesInput.style.borderColor = "#8b8d9b";
        try {
            const resp = await api.fetchApi("/malora/base_models/save_notes", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path: item.file_path, notes: value })
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data && data.success) {
                notesSaved = value;
                item.notes = value;
                notesInput.style.borderColor = "#4a4d5c";
                mplFlash(data.lm_sync ? "备注已保存（LoRA Manager 已同步）" : "备注已保存");
            } else {
                notesInput.style.borderColor = "#c9a26b";
                mplFlash("备注保存失败：" + ((data && data.error) || ("HTTP " + resp.status)), 4000);
            }
        } catch (error) {
            notesInput.style.borderColor = "#c9a26b";
            mplFlash("备注保存失败：" + (error && error.message ? error.message : error), 4000);
        } finally {
            notesBusy = false;
        }
    };
    notesInput.onblur = saveNotes;
    notesInput.onkeydown = (e) => {
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); notesInput.blur(); }
    };
    notesRow.appendChild(notesLabel);
    notesRow.appendChild(notesInput);
    fields.appendChild(notesRow);

    const stateNote = document.createElement("div");
    stateNote.style.cssText = "margin-top:2px;color:#6f7482;font-size:11.5px;line-height:1.6;";
    if (item.unmatched || item.skip_civitai) {
        stateNote.textContent = "Civitai 上没有这个模型（hash 和按名搜索都没找到，多半不是 C 站发布的）。已记录，批量下载时会跳过它。";
        stateNote.style.color = "#7d818f";
    } else if (item.matched_by === "search") {
        stateNote.textContent = "文件 hash 在 Civitai 上找不到（这个文件被再量化/合并过），信息是按文件名匹配同名模型页得来的，请核对一眼。";
        stateNote.style.color = "#8fb2e0";
    } else {
        stateNote.textContent = item.from_civitai
            ? "信息来自 Civitai，已写入同名 sidecar（与 Lora Manager 通用）。"
            : "还没有 Civitai 信息，点右下角「爬取信息」下载。";
    }
    fields.appendChild(stateNote);

    body.appendChild(imgWrap);
    body.appendChild(baseFileInput);
    body.appendChild(fields);
    box.appendChild(body);

    const foot = document.createElement("div");
    foot.style.cssText = "display:flex;align-items:center;gap:9px;padding:12px 18px;border-top:1px solid #3b3c46;background:#1b1c23;";
    const civitaiBtn = document.createElement("button");
    civitaiBtn.type = "button";
    civitaiBtn.textContent = "在 Civitai 查看";
    civitaiBtn.style.cssText = "padding:8px 16px;background:#242630;border:1px solid #3b3c46;border-radius:8px;color:#cdd0dc;font-size:12.5px;cursor:pointer;";
    const civitaiUrl = mplBaseCivitaiUrl(item);
    civitaiBtn.onclick = () => {
        if (!civitaiUrl) { mplFlash("这个模型还没有 Civitai 信息"); return; }
        window.open(civitaiUrl, "_blank", "noopener");
    };
    if (!civitaiUrl) {
        civitaiBtn.disabled = true;
        civitaiBtn.style.opacity = "0.45";
        civitaiBtn.style.cursor = "default";
        civitaiBtn.title = "还没有 Civitai 信息";
    }
    const spacer = document.createElement("div");
    spacer.style.cssText = "flex:1;";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "取消";
    cancelBtn.style.cssText = "padding:8px 20px;background:#2c2e38;border:1px solid #3b3c46;border-radius:8px;color:#cdd0dc;font-size:12.5px;cursor:pointer;";
    cancelBtn.onclick = () => overlay.remove();
    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.textContent = item.from_civitai ? "重新爬取信息" : "爬取信息";
    dlBtn.style.cssText = "padding:8px 20px;background:#2f6fe4;border:1px solid #3b7ff0;border-radius:8px;color:#fff;font-size:12.5px;cursor:pointer;font-weight:600;";
    dlBtn.onclick = async () => {
        if (!item.file_path) return;
        const label = dlBtn.textContent;
        dlBtn.disabled = true;
        dlBtn.style.opacity = "0.7";
        dlBtn.textContent = "爬取中…";
        try {
            const { ok, results } = await mplFetchBaseInfoBatch([item.file_path]);
            const entry = results[item.file_path] || {};
            if (ok) {
                mplFlash("信息已写入 sidecar");
                mplNotifyPreviewUpdated(item.file_path);
                await mplLoadBaseList(true);
                if (MPL_BASE_PAGE.dialog) mplRenderBasePage();
                overlay.remove();
            } else {
                mplFlash("下载失败：" + (entry.error || "没有拿到 Civitai 信息"), 4000);
            }
        } catch (error) {
            mplFlash("下载失败：" + (error && error.message ? error.message : error), 4000);
        } finally {
            dlBtn.disabled = false;
            dlBtn.style.opacity = "";
            dlBtn.textContent = label;
        }
    };
    foot.appendChild(civitaiBtn);
    foot.appendChild(spacer);
    foot.appendChild(cancelBtn);
    foot.appendChild(dlBtn);
    box.appendChild(foot);

    overlay.appendChild(box);
    document.body.appendChild(overlay);
}

function mplRenderBasePage() {
    const st = MPL_BASE_PAGE;
    if (!st.dialog || !st.grid) return;
    const searchInput = st.dialog.querySelector(".mpl-base-search");
    const filter = (searchInput && searchInput.value || "").trim().toLowerCase();
    const folder = mplBaseFolderNode();

    // 路径条
    const pathBox = st.dialog.querySelector(".mpl-base-path");
    if (pathBox) {
        pathBox.replaceChildren();
        const chip = (text, onClick, active) => {
            const b = document.createElement("button");
            b.type = "button";
            b.textContent = text;
            b.style.cssText = "padding:4px 9px;border-radius:7px;border:1px solid " + (active ? "#6c8cff" : "#3b3c46") +
                ";background:" + (active ? "#2a3050" : "#23252d") + ";color:" + (active ? "#dbe3ff" : "#b9bcc9") +
                ";font-size:11.5px;cursor:pointer;white-space:nowrap;";
            if (onClick) b.onclick = onClick;
            pathBox.appendChild(b);
            return b;
        };
        const sep = () => {
            const s = document.createElement("span");
            s.textContent = "›";
            s.style.cssText = "color:#5c6070;font-size:11px;";
            pathBox.appendChild(s);
        };
        chip("🏠 根目录", () => { st.path = []; mplRenderBasePage(); }, st.path.length === 0);
        st.path.forEach((name, index) => {
            sep();
            chip(name, () => { st.path = st.path.slice(0, index + 1); mplRenderBasePage(); }, index === st.path.length - 1);
        });
    }

    const countEl = st.dialog.querySelector(".mpl-base-count");
    if (countEl) {
        countEl.textContent = filter ? "" : `本层 ${(folder.files || []).length} 个模型 · ${Object.keys(folder.folders || {}).length} 个文件夹`;
    }

    if (st.observer) st.observer.disconnect();
    st.queue.length = 0;
    st.grid.replaceChildren();

    const allKeys = () => {
        if (!filter) return null;
        const out = [];
        const prefix = st.path.join("/");
        for (const [key, item] of st.byKey) {
            const f = String(item.folder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
            if (prefix && f !== prefix && !f.startsWith(prefix + "/")) continue;
            const text = [item.model_name, item.file_name, item.folder, item.base_model, item.civitai_name,
                Array.isArray(item.tags) ? item.tags.join(" ") : ""].join(" ").toLowerCase();
            if (text.includes(filter)) out.push(key);
        }
        return out;
    };

    if (filter) {
        const hits = mplBaseSortKeys(allKeys() || []);
        if (countEl) countEl.textContent = hits.length ? `找到 ${hits.length} 个模型` : "没有匹配的基础模型";
        if (!hits.length) {
            const empty = document.createElement("div");
            empty.textContent = "没有匹配的基础模型";
            empty.style.cssText = "grid-column:1/-1;color:#6f7482;font-size:12.5px;padding:24px 0;text-align:center;";
            st.grid.appendChild(empty);
        }
        hits.forEach(key => { const card = mplBaseCard(key); if (card) st.grid.appendChild(card); });
        mplBasePageStateSave();
        mplUpdateBaseDownloadLabel();
        return;
    }

    const folderNames = mplBaseSortKeys(Object.keys(folder.folders || {}));
    folderNames.forEach(name => {
        const tile = document.createElement("div");
        tile.style.cssText = "position:relative;border-radius:9px;background:#2a2b34;border:1px solid #3b3c46;cursor:pointer;aspect-ratio:3/4;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;transition:border-color .13s;";
        const icon = document.createElement("div");
        icon.innerHTML = mplIcon("folder", 38);
        icon.style.cssText = "color:#6c8cff;opacity:.85;display:flex;";
        const label = document.createElement("div");
        label.textContent = name;
        label.style.cssText = "color:#eee;font-size:11px;max-width:100%;padding:0 6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        tile.appendChild(icon);
        tile.appendChild(label);
        tile.onmouseenter = () => { tile.style.borderColor = "rgba(108,140,255,.55)"; };
        tile.onmouseleave = () => { tile.style.borderColor = "#3b3c46"; };
        tile.onclick = () => { st.path.push(name); mplRenderBasePage(); };
        st.grid.appendChild(tile);
    });
    mplBaseSortKeys(folder.files || []).forEach(key => {
        const card = mplBaseCard(key);
        if (card) st.grid.appendChild(card);
    });
    mplBasePageStateSave();
    mplUpdateBaseDownloadLabel();
}

// 「下载信息」按钮上标出还有多少个模型缺信息（全库统计，不是当前目录）
function mplUpdateBaseDownloadLabel() {
    const st = MPL_BASE_PAGE;
    if (!st.dlBtn || st.downloadBusy) return;
    let missing = 0;
    st.byKey.forEach((it) => {
        if (!it || !it.file_path) return;
        if (it.unmatched || it.skip_civitai) return;
        if (!it.from_civitai || !it.preview_path) missing++;
    });
    st.dlBtn.textContent = missing ? `下载信息 (${missing})` : "下载信息";
}

function mplFlash(text, ms) {
    const tip = document.createElement("div");
    tip.style.cssText = "position:fixed;left:50%;top:20px;transform:translateX(-50%);z-index:10120;background:#2b2b2b;border:1px solid #4a515a;color:#e8e8ee;padding:10px 16px;border-radius:8px;font-size:13px;box-shadow:0 6px 24px rgba(0,0,0,.6);";
    tip.textContent = text;
    document.body.appendChild(tip);
    setTimeout(() => tip.remove(), ms || 2400);
    return tip;
}

// 基础模型的 Civitai 信息抓取走插件自建接口，不依赖 Lora Manager。
async function mplFetchBaseInfoBatch(paths) {
    const resp = await api.fetchApi("/malora/base_models/fetch_info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths })
    });
    if (!(resp && resp.ok)) throw new Error("HTTP " + (resp && resp.status));
    const data = await resp.json();
    const results = (data && data.results) || {};
    let ok = 0;
    let fail = 0;
    paths.forEach(p => {
        const r = results[p];
        if (r && r.success) ok++;
        else fail++;
    });
    return { ok: ok, fail: fail, results: results };
}

function mplShowBaseModelsPage() {
    const st = MPL_BASE_PAGE;
    if (st.dialog && st.dialog.isConnected) {
        st.dialog.style.zIndex = "10040";
        return;
    }
    const dialog = document.createElement("div");
    dialog.style.cssText = "position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:900px;max-width:96vw;height:760px;max-height:90vh;background:#1a1b22;border:1px solid #3b3c46;border-radius:12px;display:flex;flex-direction:column;overflow:hidden;z-index:10040;box-shadow:0 24px 60px rgba(0,0,0,.6);color:#e8e8ee;";

    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;gap:9px;padding:11px 14px;border-bottom:1px solid #3b3c46;background:#1e1f26;";
    const icon = document.createElement("span");
    icon.innerHTML = mplIcon("layers", 16);
    icon.style.cssText = "display:inline-flex;color:#8fa6ff;";
    const title = document.createElement("div");
    title.textContent = "基础模型";
    title.style.cssText = "font-size:14px;font-weight:600;";
    const countEl = document.createElement("div");
    countEl.className = "mpl-base-count";
    countEl.style.cssText = "flex:1;color:#8b8d9b;font-size:11.5px;";
    const closeX = document.createElement("button");
    closeX.type = "button";
    closeX.textContent = "×";
    closeX.style.cssText = "background:transparent;border:none;color:#8b8d9b;font-size:20px;line-height:1;cursor:pointer;padding:0 4px;";
    closeX.onclick = () => { dialog.remove(); st.dialog = null; st.grid = null; if (st.observer) { st.observer.disconnect(); st.observer = null; } };
    header.appendChild(icon);
    header.appendChild(title);
    header.appendChild(countEl);
    header.appendChild(closeX);

    const toolbar = document.createElement("div");
    toolbar.style.cssText = "display:flex;align-items:center;gap:8px;padding:9px 14px;border-bottom:1px solid #3b3c46;background:#1a1b22;flex-wrap:wrap;";
    const btnStyle = "padding:6px 10px;background:#2c2e38;border:1px solid #3b3c46;border-radius:8px;color:#c8cad6;font-size:12px;cursor:pointer;";
    const sortSelect = document.createElement("select");
    sortSelect.style.cssText = btnStyle;
    [["name", "按名称"], ["time", "按修改时间"]].forEach(([v, t]) => {
        const o = document.createElement("option");
        o.value = v; o.textContent = t;
        if (st.sortMode === v) o.selected = true;
        sortSelect.appendChild(o);
    });
    sortSelect.onchange = () => { st.sortMode = sortSelect.value; mplRenderBasePage(); };
    const dirBtn = document.createElement("button");
    dirBtn.type = "button";
    dirBtn.style.cssText = btnStyle;
    dirBtn.textContent = st.sortDir === "desc" ? "↓ 倒序" : "↑ 正序";
    dirBtn.onclick = () => {
        st.sortDir = st.sortDir === "desc" ? "asc" : "desc";
        dirBtn.textContent = st.sortDir === "desc" ? "↓ 倒序" : "↑ 正序";
        mplRenderBasePage();
    };
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.style.cssText = btnStyle;
    refreshBtn.textContent = "刷新";
    refreshBtn.onclick = async () => {
        refreshBtn.disabled = true;
        await mplLoadBaseList(true);
        // 刷新只重扫数据，不重置当前位置（位置无效时才退回根目录）
        if (!mplBasePathValid(st.path)) st.path = [];
        // 上一轮取图失败的记录清掉，否则刷新后还是一片 No Image / 黑块
        mplThumbDropNulls();
        // 手动刷新常常是因为在外面换了封面：画廊那边一起作废
        mplNotifyPreviewUpdated(null);
        refreshBtn.disabled = false;
        st.loaded = true;
        mplRenderBasePage();
    };
    const searchInput = document.createElement("input");
    searchInput.className = "mpl-base-search";
    searchInput.type = "search";
    searchInput.placeholder = "🔍 搜索基础模型（含子目录）...";
    searchInput.style.cssText = "flex:1;min-width:200px;padding:6px 10px;background:#252730;border:1px solid #3b3c46;border-radius:8px;color:#e8e8ee;font-size:12px;outline:none;";
    searchInput.oninput = () => mplRenderBasePage();
    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.style.cssText = btnStyle;
    dlBtn.textContent = "下载信息";
    dlBtn.title = "为所有缺少 Civitai 信息的模型下载信息与预览（含全部子目录）";
    dlBtn.onclick = async () => {
        // 全部库内缺失项，不只是当前目录
        const targets = [];
        st.byKey.forEach((it) => {
            if (!it || !it.file_path) return;
            // hash 查不到、按名也搜不到的（多半不是 Civitai 上的模型），记过就永久跳过
            if (it.unmatched || it.skip_civitai) return;
            if (!it.from_civitai || !it.preview_path) targets.push(it.file_path);
        });
        if (!targets.length) {
            mplFlash("所有基础模型的信息都已齐全");
            return;
        }
        dlBtn.disabled = true;
        dlBtn.style.opacity = "0.65";
        st.downloadBusy = true;
        let ok = 0;
        let fail = 0;
        const CHUNK = 6;
        try {
            for (let i = 0; i < targets.length; i += CHUNK) {
                const slice = targets.slice(i, i + CHUNK);
                dlBtn.textContent = `下载中… ${i}/${targets.length}`;
                const res = await mplFetchBaseInfoBatch(slice);
                ok += res.ok;
                fail += res.fail;
                // 每批结束就刷新进度提示，长任务不至于像卡死
                dlBtn.textContent = `下载中… ${Math.min(i + CHUNK, targets.length)}/${targets.length}`;
            }
            mplFlash(`下载完成：成功 ${ok}，失败 ${fail}`, 3600);
            mplNotifyPreviewUpdated(targets);
            await mplLoadBaseList(true);
            if (!mplBasePathValid(st.path)) st.path = [];
            st.loaded = true;
            mplRenderBasePage();
        } catch (error) {
            mplFlash("下载中断：" + (error && error.message ? error.message : error) + `（已完成 ${ok} 个）`, 4200);
            try { await mplLoadBaseList(true); mplRenderBasePage(); } catch (e2) {}
        } finally {
            dlBtn.disabled = false;
            dlBtn.style.opacity = "";
            st.downloadBusy = false;
            mplRenderBasePage();
        }
    };
    st.dlBtn = dlBtn;
    toolbar.appendChild(sortSelect);
    toolbar.appendChild(dirBtn);
    toolbar.appendChild(refreshBtn);
    toolbar.appendChild(dlBtn);
    toolbar.appendChild(searchInput);

    const pathBar = document.createElement("div");
    pathBar.className = "mpl-base-path";
    pathBar.style.cssText = "display:flex;align-items:center;gap:5px;padding:8px 14px;border-bottom:1px solid #3b3c46;flex-wrap:wrap;background:#1a1b22;min-height:36px;";

    const grid = document.createElement("div");
    // grid-auto-rows: max-content 必须留着：卡片靠 aspect-ratio 撑高度，
    // 行高用 auto 时 Chrome 会按内容算成 ~72px，卡片比行高很多 → 上下行重叠。
    grid.style.cssText = "flex:1;overflow:auto;padding:12px;display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));grid-auto-rows:max-content;gap:10px;align-content:start;background:#1a1b22;";

    dialog.appendChild(header);
    dialog.appendChild(toolbar);
    dialog.appendChild(pathBar);
    dialog.appendChild(grid);
    document.body.appendChild(dialog);

    st.dialog = dialog;
    st.grid = grid;
    st.observer = null;
    // 恢复上次浏览位置与排序偏好
    const saved = mplBasePageStateLoad();
    st.path = Array.isArray(saved.path) ? saved.path.slice() : [];
    st.sortMode = saved.sortMode === "time" ? "time" : "name";
    st.sortDir = saved.sortDir === "desc" ? "desc" : (saved.sortDir === "asc" ? "asc" : st.sortDir);

    mplLoadBaseList(false).then(() => {
        if (st.path.length && !mplBasePathValid(st.path)) st.path = [];
        mplRenderBasePage();
        st.loaded = true;
    });
    mplRenderBasePage();

    // 打开就能直接打字搜索
    const focusSearch = () => {
        if (!searchInput.isConnected) return;
        searchInput.focus();
    };
    focusSearch();
    setTimeout(focusSearch, 30);
    setTimeout(focusSearch, 200);
}

function mplTopbarIcon() {
    return `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor"
        stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="5"/>
        <path d="M3 8h18" opacity=".45"/>
        <path d="M7.5 17V10.2L12 14l4.5-3.8V17" stroke-width="2.1"/>
        <circle cx="18.8" cy="5.5" r="1.8" fill="#ffd166" stroke="none"/>
    </svg>`;
}
function mplMountTopbarButton() {
    if (document.getElementById("mpl-topbar-btn")) return true;
    // 前端 1.59 起：图标按钮统一在 action-bar-buttons 这一行里；
    // legacy-topbar-container 是单独一行的容器（挂进去会掉到第二排）
    const group = document.querySelector('[data-testid="action-bar-buttons"]')
        || document.querySelector(".actionbar-container .flex.h-full.shrink-0.items-center.gap-1")
        || document.querySelector('[data-testid="legacy-topbar-container"]')
        || document.querySelector(".actionbar-container");
    if (!group) return false;
    const btn = document.createElement("button");
    btn.id = "mpl-topbar-btn";
    btn.type = "button";
    btn.title = "MA LoRA 管理器：添加 / 替换 LoRA";
    btn.setAttribute("aria-label", "MA LoRA 管理器");
    btn.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:34px;height:32px;padding:0;border:none;border-radius:8px;background:transparent;color:inherit;cursor:pointer;transition:background .15s,transform .15s;";
    btn.onmouseenter = () => { btn.style.background = "rgba(108,140,255,0.18)"; btn.style.transform = "translateY(-1px)"; };
    btn.onmouseleave = () => { btn.style.background = "transparent"; btn.style.transform = ""; };
    btn.innerHTML = mplTopbarIcon();
    btn.onclick = (e) => {
        e.stopPropagation();
        if (_mplTopbarMenu) { mplCloseTopbarMenu(); return; }
        mplOpenTopbarMenu(btn);
    };
    group.appendChild(btn);
    return true;
}

// 颜色来源模式：跟随全局（global）/ 独立固定（custom）。切换只改 UI，确定时写入对象持久化
function mplColorModeSwitch(parent, initial, onChange) {
    let mode = initial === "custom" ? "custom" : "global";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;gap:6px;margin-bottom:10px;";
    const lab = document.createElement("span");
    lab.textContent = "颜色来源";
    lab.style.cssText = "font-size:12px;color:#a9adc0;min-width:100px;";
    row.appendChild(lab);
    const mk = (key, text, tip) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = text;
        b.title = tip;
        b.style.cssText = "padding:4px 12px;border-radius:6px;font-size:12px;cursor:pointer;border:1px solid #454856;";
        b.onclick = () => {
            if (mode === key) return;
            mode = key; paint(); onChange(mode);
        };
        row.appendChild(b);
        return b;
    };
    const bGlobal = mk("global", "跟随全局", "改动全局默认颜色时，本条会一起变化");
    const bCustom = mk("custom", "独立固定", "本条使用自己的颜色，不受全局改动影响");
    function paint() {
        const follow = mode === "global";
        bGlobal.style.background = follow ? "#6c8cff" : "#2c2e38";
        bGlobal.style.color = follow ? "#fff" : "#c8cad6";
        bGlobal.style.borderColor = follow ? "#6c8cff" : "#454856";
        bCustom.style.background = follow ? "#2c2e38" : "#6c8cff";
        bCustom.style.color = follow ? "#c8cad6" : "#fff";
        bCustom.style.borderColor = follow ? "#454856" : "#6c8cff";
    }
    paint();
    parent.appendChild(row);
    return { getMode: () => mode };
}


function mplNormalizeLoraName(name) {
    return String(name || "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}
function mplClampWeight(v) {
    return Math.max(-10, Math.min(10, Math.round(parseFloat(v) * 100) / 100));
}
function mplLoraWeight(l) {
    const w = parseFloat(l && l.weight);
    return Number.isFinite(w) ? w : 1;
}
function mplClipFollowsWeight(l) {
    if (!l) return true;
    if (typeof l.clipFollow === "boolean") return l.clipFollow;
    const c = parseFloat(l.clipWeight);
    return !Number.isFinite(c) || Math.abs(c - mplLoraWeight(l)) < 0.005;
}
function mplClipWeightValue(l) {
    const c = parseFloat(l && l.clipWeight);
    return Number.isFinite(c) ? c : mplLoraWeight(l);
}
function mplSyncClipWeight(l) {
    if (l && mplClipFollowsWeight(l)) l.clipWeight = mplLoraWeight(l);
}
function mplSetCustomClipWeight(l, v) {
    const n = parseFloat(v);
    if (!l || !Number.isFinite(n)) return false;
    l.clipFollow = false;
    l.clipWeight = mplClampWeight(n);
    return true;
}
function mplToggleClipFollow(l) {
    if (!l) return true;
    const follow = !mplClipFollowsWeight(l);
    l.clipFollow = follow;
    if (follow) mplSyncClipWeight(l);
    return follow;
}
function mplParseCssColor(value) {
    const m = String(value || "").trim().match(/^rgba?\(([^)]+)\)$/i);
    if (!m) return null;
    const p = m[1].split(",").map(v => parseFloat(v.trim()));
    if (p.length < 3 || p.slice(0, 3).some(v => !Number.isFinite(v))) return null;
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}
function mplFolderDropColors(el) {
    for (let node = el; node; node = node.parentElement) {
        const c = mplParseCssColor(getComputedStyle(node).backgroundColor);
        if (!c || c.a < 0.35) continue;
        const lum = (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
        return lum > 0.55
            ? { color: "#0b57d0", glow: "rgba(11,87,208,0.45)" }
            : { color: "#ffd166", glow: "rgba(255,209,102,0.48)" };
    }
    return { color: "#ffd166", glow: "rgba(255,209,102,0.48)" };
}
function mplUpdateClipBadgeUI(el, l) {
    if (!el || !l) return;
    mplSyncClipWeight(l);
    const follow = mplClipFollowsWeight(l);
    const cw = mplClipWeightValue(l);
    el.textContent = "C " + cw.toFixed(2);
    el.dataset.mode = follow ? "follow" : "custom";
    const baseStyle = "flex:0 0 56px;width:56px;min-width:56px;height:20px;box-sizing:border-box;padding:2px 4px;border-radius:4px;text-align:center;font:11px Consolas,monospace;line-height:14px;cursor:pointer;";
    if (follow) {
        el.title = `CLIP 权重 ${cw.toFixed(2)}（跟随模型权重）\n右键切换为自定义`;
        el.style.cssText = baseStyle + "border:1px solid #4b3f6b;background:#2a2440;color:#c6a9ff;";
    } else {
        el.title = `CLIP 权重 ${cw.toFixed(2)}（自定义）\n左键修改 / 右键恢复跟随模型权重`;
        el.style.cssText = baseStyle + "border:1px solid #3aa6a1;background:#173a3a;color:#8fe3d2;";
    }
}

// ===== LORA 串解析：兼容「LORA 应用」的 <lora:名称:模型权重:CLIP权重> 格式 =====
// 名称可能只是裸文件名，而本机 LoRA 在子目录里；这里按 basename 自动补全为完整相对路径。
const MPL_LORA_MATCH_CACHE = new WeakMap();
// 已经成功显示过的缩略图 URL：点行重绘时直接显示，避免其他有图行集体闪一下
const MPL_LORA_THUMB_LOADED = new Set();
const MPL_LORA_FAMILY_PREFIX = /^(?:krea[\s._-]*2|k2|anima|sdxl|xl|pony|illustrious|noob(?:ai)?)(?:[\s._-]+|(?=[A-Z]))/i;
function mplStripLoraFamilyPrefix(value) {
    let s = String(value || "");
    for (let i = 0; i < 2; i++) {
        const next = s.replace(MPL_LORA_FAMILY_PREFIX, "");
        if (next === s) break;
        s = next;
    }
    return s;
}
function mplLoraNameVariants(value) {
    const base = String(value || "").replace(/\\/g, "/").split("/").pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "").trim();
    const trim = (s) => s.replace(/^[\s._-]+|[\s._-]+$/g, "");
    const clean = trim(base);
    const noPrefix = trim(mplStripLoraFamilyPrefix(clean));
    return [...new Set([clean, noPrefix].filter(Boolean))];
}
function mplLoraCompactVariants(value) {
    const variants = mplLoraNameVariants(value)
        .map(s => s.toLowerCase().replace(/[\s._-]+/g, ""))
        .filter(Boolean);
    const confusable = variants.map(s => s.replace(/[1il]/g, "1").replace(/[0o]/g, "0"));
    return [...new Set([...variants, ...confusable])];
}
function mplBigramProfile(text) {
    const map = new Map();
    for (let i = 0; i < text.length - 1; i++) {
        const g = text.slice(i, i + 2);
        map.set(g, (map.get(g) || 0) + 1);
    }
    return { text, map, total: Math.max(0, text.length - 1) };
}
function mplBigramScore(a, b) {
    if (!a || !b || !a.total || !b.total) return a?.text === b?.text ? 1 : 0;
    if (a.text === b.text) return 1;
    const [small, large] = a.map.size <= b.map.size ? [a, b] : [b, a];
    let overlap = 0;
    for (const [g, count] of small.map) {
        const other = large.map.get(g);
        if (other) overlap += Math.min(count, other);
    }
    return (2 * overlap) / (a.total + b.total);
}
function mplLoraHeadText(value) {
    // 名字「开头」的那部分（去掉目录前缀、通用词与尾部备注）：这部分才是真正的模型名
    return mplLoraTokens(value).slice(0, 2).join("");
}
function mplLoraFuzzyEntries(list) {
    const cached = MPL_LORA_MATCH_CACHE.get(list);
    if (cached && cached.length === list.length) return cached.entries;
    const entries = list.map(name => ({
        name,
        profiles: mplLoraCompactVariants(name).map(mplBigramProfile),
        compact: (mplLoraCompactVariants(name)[0] || ""),
        head: mplBigramProfile(mplLoraHeadText(name)),
        fams: mplBaseFamilies(name),
    }));
    MPL_LORA_MATCH_CACHE.set(list, { length: list.length, entries });
    return entries;
}
// 文件名里的「有辨识度」片段：≥3 个字母/数字，去掉 krea/loras/style/preview 这类通用词。
// 用来补 bigram 相似度的短板 —— 例如「MGWR: M87 - v1.0」对 m87_lora_v1、
// 「电影镜头zy_cinematic」对 zy_Cinematic_Shot_K2，字符相似度不高但关键片段能对上。
const MPL_LORA_STOP_TOKENS = new Set([
    "krea", "krea2", "k2", "k1", "lora", "loras", "lyco", "style", "sytle", "styles",
    "model", "models", "preview", "safetensors", "the", "and", "for", "with", "from",
    "v1", "v2", "v3", "v4", "c1", "c2", "st", "ep", "epoch", "final", "new", "test", "v10",
    "ai", "xl", "sd", "hd", "4k", "8k", "2d", "3d", "anime", "detail", "slider",
]);
function mplLoraTokens(value) {
    const base = String(value || "").replace(/\\/g, "/").split("/").pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
    const raw = (base.toLowerCase().match(/[a-z0-9]+/g) || []);
    return raw
        .filter(t => /[a-z]/.test(t))   // 纯数字（3000 / 8000 这类）没有辨识度，丢掉
        .filter(t => !/^(?:st|c|v|s|ep|iter|step)\d+$/.test(t))  // st3000 / c16000 这类训练步数不算特征
        .filter(t => t.length >= 3 || (t.length === 2 && /^[a-z]+$/.test(t)))
        .filter(t => !MPL_LORA_STOP_TOKENS.has(t));
}
function mplLoraTokenScore(tokens, compact) {
    if (!tokens.length || !compact) return { score: 0, hits: 0, tokLen: 0, tokens: [] };
    const hitTokens = tokens.filter(t => compact.indexOf(t) >= 0);
    if (!hitTokens.length) return { score: 0, hits: 0, tokLen: 0, tokens: [] };
    return {
        score: hitTokens.length / tokens.length,
        hits: hitTokens.length,
        tokLen: hitTokens.reduce((m, t) => Math.max(m, t.length), 0),
        tokens: hitTokens,
    };
}

// 下载器（迅雷之类）把中文文件名写成 UTF-8 十六进制串，ASCII 部分保持原样：
//   E794B5E5BDB1E5B883E5B180E9.ZjWx.safetensors  →  电影布局
//   E38090KREA2E6B7B7E59088…E883.ZDXH            →  【KREA2混合风格】朦
// 每个中文 = 3 字节 = 6 位 hex，夹着的 ASCII（KREA2 等）原样保留。
// 这种名字在本地和站上都永远匹配不到，解码后拿真名去匹配才对得上。
function mplHexAlias(raw) {
    const name = String(raw || "").replace(/\\/g, "/").split("/").pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
    const isCJK = (ch) => {
        const o = ch.codePointAt(0);
        return (o >= 0x4e00 && o <= 0x9fff) || (o >= 0x3000 && o <= 0x303f) || (o >= 0xff00 && o <= 0xffef);
    };
    const dec = new TextDecoder("utf-8", { fatal: true }); // strict：3 字节必须完整合法
    const out = [];
    let i = 0;
    while (i < name.length) {
        const seg = name.substr(i, 6);
        if (/^[0-9A-Fa-f]{6}$/.test(seg)) {
            try {
                const bytes = new Uint8Array(3);
                for (let k = 0; k < 3; k++) bytes[k] = parseInt(seg.substr(k * 2, 2), 16);
                const ch = dec.decode(bytes);
                if ([...ch].length === 1 && isCJK(ch)) {
                    out.push(ch);
                    i += 6;
                    continue;
                }
            } catch (e) { /* 不是完整中文的 3 字节，当普通字符 */ }
        }
        out.push(name[i]);
        i += 1;
    }
    let text = out.join("");
    // 没解出中文就返回空（普通英文文件名 / 哈希不误伤）
    if (![...text].some(isCJK)) return "";
    // 剥掉尾部残留：下载器随机后缀（.ZDXH / .ZjWx）和截断的半截 hex
    text = text.replace(/\.[A-Za-z0-9]+$/, "").replace(/[0-9A-Fa-f]{1,6}$/, "");
    return text.trim();
}

function mplResolveLoraFileName(raw, options, contextFamilies, candLimit) {
    let wanted = String(raw || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
    const hexAlias = mplHexAlias(wanted);
    if (hexAlias) wanted = hexAlias;   // 十六进制串还原成中文真名再匹配
    if (!wanted) return { name: "", found: false };
    const norm = (s) => String(s || "").replace(/\\/g, "/").replace(/^\.\//, "")
        .toLowerCase().replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
    const list = Array.isArray(options) ? options : loraNamesOptionsCache;
    const target = norm(wanted);
    const base = target.split("/").pop();
    // 目标底座家族：文件名 + 调用方上下文（如画布底模、导入来源工作流）
    const targetFams = mplBaseFamilies(wanted);
    (contextFamilies || []).forEach(f => targetFams.add(f));
    if (Array.isArray(list) && list.length) {
        const exact = list.find(f => norm(f) === target);
        if (exact) return { name: exact, found: true };
        // 十六进制改名只解出了原名的一段（电影布局 ← E794B5…），本地真名里包含它就认
        if (hexAlias) {
            const inc = list.find(f => norm(f).includes(hexAlias.toLowerCase()));
            if (inc) return { name: inc, found: true };
        }
        // 同名文件可能在多个子目录：优先与引用同一目录的，其次同底座家族，最后取路径最短
        const byBaseHits = list.filter(f => norm(f).split("/").pop() === base);
        if (byBaseHits.length) {
            const dir = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
            const sameDir = dir ? byBaseHits.find(f => {
                const nf = norm(f);
                if (!nf.includes("/")) return false;
                const fdir = nf.slice(0, nf.lastIndexOf("/"));
                // 引用里可能只写了作者/分类前缀（fengge\xxx），本地实际在 krea2\fengge\ 下
                return fdir === dir || fdir.endsWith("/" + dir);
            }) : null;
            const famHits = targetFams.size
                ? byBaseHits.filter(f => mplFamiliesCompatible(targetFams, mplBaseFamilies(f)))
                : [];
            const pool = famHits.length ? famHits : byBaseHits;
            const pick = (sameDir && pool.indexOf(sameDir) >= 0 ? sameDir : null)
                || pool.slice().sort((a, b) => a.length - b.length)[0];
            return { name: pick, found: true };
        }

        const targetProfiles = mplLoraCompactVariants(wanted).map(mplBigramProfile);
        const targetHead = mplBigramProfile(mplLoraHeadText(wanted));
        const targetTokens = mplLoraTokens(wanted);
        const CAND_FLOOR = 0.70;   // 本地匹配只认 70% 以上
        const AUTO_FLOOR = 0.83;   // 字符相似度达到这里就直接认定为本机文件
        let best = null;
        const candidates = [];
        for (const entry of mplLoraFuzzyEntries(list)) {
            // 跨底座家族的本地文件不参与相似匹配（例如缺 krea2 的不要 anima 的）
            if (!mplFamiliesCompatible(targetFams, entry.fams)) continue;
            let fullBigram = 0;
            for (const a of targetProfiles) {
                for (const b of entry.profiles) fullBigram = Math.max(fullBigram, mplBigramScore(a, b));
            }
            // 开头那段（真正的模型名）权重远大于尾部备注（c1-st3000、style 之类）：
            // 名字对不上、只是尾巴撞了的不该排在前面
            const headBigram = mplBigramScore(targetHead, entry.head);
            const bigram = targetHead.total > 0 && entry.head.total > 0
                ? 0.72 * headBigram + 0.28 * fullBigram
                : fullBigram;
            const tok = mplLoraTokenScore(targetTokens, entry.compact);
            const rec = {
                name: entry.name,
                score: Math.max(bigram, tok.score),
                bigram,
                hits: tok.hits,
                tokLen: tok.tokLen,
                digitHit: tok.tokens.some(t => /[0-9]/.test(t) && t.length >= 3),
            };
            if (rec.score < CAND_FLOOR) continue;
            candidates.push(rec);
            if (!best || rec.score > best.score
                || (rec.score === best.score && (rec.hits > best.hits
                    || (rec.hits === best.hits && (rec.tokLen > best.tokLen
                        || (rec.tokLen === best.tokLen && rec.bigram > best.bigram)))))) {
                best = rec;
            }
        }
        const topCandidates = (limit) => candidates
            .slice()
            .sort((a, b) => b.score - a.score || b.hits - a.hits || b.tokLen - a.tokLen || b.bigram - a.bigram)
            .filter(c => c.score >= Math.max(CAND_FLOOR, (best ? best.score : 1) - 0.20))
            .slice(0, limit)
            .map(c => ({ name: c.name, score: c.score }));
        if (best) {
            // 关键片段命中 ≥2 个（例如 zy + cinematic）视为可信；
            // 只命中 1 个但带数字的片段（MGWR/M87 里的 m87）也够独特，直接认定；
            // 纯靠字符相似度认定的，要求至少有 1 个关键片段对上（houtei99 对 houtei9 这种
            // 只是名字长得像、其实是另一个文件的情况，只给建议不自动替换）
            const auto = (best.bigram >= AUTO_FLOOR && best.hits >= 1)
                || best.bigram >= 0.95
                || (best.hits >= 2 && best.score >= 0.5)
                || (best.hits === 1 && best.digitHit && targetTokens.length <= 2);
            if (auto) {
                return { name: best.name, found: true, fuzzy: true, candidates: topCandidates(candLimit || 1) };
            }
            return { name: wanted, found: false, candidates: topCandidates(candLimit || 1) };
        }
    }
    return { name: wanted, found: false };
}

function mplParseLoraString(text, options, families) {
    const src = String(text || "");
    const out = [];
    const seen = new Set();
    const clampW = (v) => Math.max(-10, Math.min(10, Math.round(v * 100) / 100));
    const push = (rawName, rawW, rawC) => {
        let resolved = mplResolveLoraFileName(rawName, options, families);
        // 占位名（-- preview 这类）：画布上同一条目的真名在 display_name 里，用真名再解析一次，
        // 解析不到本地文件也至少显示真名，别把「--preview」当成模型名
        if (!resolved.found && mplLooksLikePlaceholderLora(rawName)) {
            let alias = null;
            try { alias = mplCanvasLoraAliases().get(mplNormalizeLoraName(rawName)) || null; } catch (e) { alias = null; }
            if (!alias) {
                // 路径里的名字是占位，但目录名可能不是：拿目录 + 真名的组合再试（Krea2专用/xxx）
                alias = null;
            }
            if (alias) {
                const r2 = mplResolveLoraFileName(alias, options, families);
                resolved = {
                    name: (r2 && r2.found && r2.name) ? r2.name : alias,
                    found: !!(r2 && r2.found),
                    fuzzy: !!(r2 && r2.fuzzy),
                    candidates: (r2 && r2.candidates) || [],
                };
            }
        }
        const key = resolved.name.toLowerCase();
        if (!resolved.name || seen.has(key)) return;
        seen.add(key);
        const wNum = parseFloat(rawW);
        const cNum = parseFloat(rawC);
        const mw = Number.isFinite(wNum) ? clampW(wNum) : 1;
        const explicitClip = rawC !== undefined && String(rawC).trim() !== "";
        const cw = Number.isFinite(cNum) ? clampW(cNum) : mw;
        const clipFollow = !explicitClip || Math.abs(cw - mw) < 0.005;
        out.push({
            name: resolved.name,
            weight: mw,
            clipWeight: clipFollow ? mw : cw,
            clipFollow,
            enabled: true,
            tags: "",
            note: "",
            triggerWords: "",
            _found: resolved.found,
            _rawName: rawName,
            _fuzzy: !!resolved.fuzzy,
            _matchCandidates: resolved.candidates || [],
        });
    };
    const re = /<lora:([^:>]+)(?::([^:>]+))?(?::([^:>]+))?>/gi;
    let m;
    while ((m = re.exec(src)) !== null) push(m[1], m[2], m[3]);
    if (!out.length) {
        // 兜底：没有 <lora:...> 时，按行/逗号接受「名称:模型权重:CLIP权重」
        src.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean).forEach(line => {
            const parts = line.split(":").map(s => s.trim());
            push(parts[0], parts[1], parts[2]);
        });
    }
    return out;
}

// ===== 从图片元数据 / 工作流 JSON 里抽 LoRA（用于「LORA 串导入」）=====
// 参考 ComfyMediaViewer 的解析口径：按节点类型、槽位字段、<lora:…> 标签三条路走，
// 只收「真的启用」的槽位，最后统一成 <lora:名称:模型权重:CLIP权重>。
const MPL_LORA_FILE_RE = /\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i;
const MPL_LORA_PLACEHOLDERS = ["none", "null", "nil", "undefined", "nan", "-", ""];

function mplNumOrNull(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string" && value.trim() !== "") {
        const n = parseFloat(value);
        return Number.isFinite(n) ? n : null;
    }
    return null;
}

function mplIsRealLoraName(value) {
    const s = String(value == null ? "" : value).trim();
    return !!s && MPL_LORA_PLACEHOLDERS.indexOf(s.toLowerCase()) < 0;
}

function mplLoraSlotOn(obj) {
    for (const key of ["on", "enabled", "active", "switch"]) {
        if (!(key in obj)) continue;
        const v = obj[key];
        if (v === false || v === 0) return false;
        if (typeof v === "string" && /^(false|0|off|no)$/i.test(v.trim())) return false;
    }
    // WeiLin 堆 / 部分堆叠节点用 hidden=true 表示「在堆里但没生效」
    const hidden = obj.hidden;
    if (hidden === true || hidden === 1) return false;
    if (typeof hidden === "string" && /^(true|1|yes|on)$/i.test(hidden.trim())) return false;
    return true;
}

function mplLoraEntryFromObject(obj) {
    if (!obj || typeof obj !== "object") return null;
    // WeiLin 堆的 lora 是带扩展名的完整路径，name 只是去扩展名的显示名，优先用 lora
    // 本机补丁（12/03）：节点实例化后，控件内存里可能只剩 {name:"…"（不带扩展名）} 这一份，
    // 这时要回头找带扩展名的字段（display_name / lora），否则整条 LoRA 引用会被「不是模型文件」过滤掉，
    // 表现就是「缺失面板一个 LoRA 都扫不出来」。
    const fileField = obj.lora || obj.lora_name || obj.loraName;
    let rawName = fileField;
    if (!(typeof rawName === "string" && mplLooksLikeModelFile(rawName.trim()))) {
        rawName = ["display_name", "displayName", "lora", "lora_name", "loraName", "name"]
            .map(k => obj[k])
            .find(v => typeof v === "string" && mplLooksLikeModelFile(v.trim()))
            || fileField
            || obj.name;
    }
    if (!mplIsRealLoraName(rawName)) return null;
    if (!mplLoraSlotOn(obj)) return null;
    const weight = mplNumOrNull(obj.strength_model != null ? obj.strength_model
        : obj.strengthModel != null ? obj.strengthModel
        : obj.strength != null ? obj.strength
        : obj.weight != null ? obj.weight : obj.weight_model);
    const clip = mplNumOrNull(obj.strength_clip != null ? obj.strength_clip
        : obj.strengthClip != null ? obj.strengthClip
        : obj.text_encoder_weight != null ? obj.text_encoder_weight
        : obj.textEncoderWeight != null ? obj.textEncoderWeight
        : obj.clipWeight != null ? obj.clipWeight : obj.clip_weight);
    // 别名：lora 字段常被写成占位名（如 --preview），真正的模型名在 display_name 里
    const alt = [];
    ["display_name", "displayName", "name"].forEach((key) => {
        const v = obj[key];
        if (typeof v === "string" && v.trim() && v.trim() !== String(rawName).trim()) alt.push(v.trim());
    });
    return { name: String(rawName).trim(), weight, clipWeight: clip, alt };
}

function mplLoraTagsInText(text) {
    const out = [];
    if (typeof text !== "string" || !text) return out;
    const re = /<lora:([^:>]+)(?::([^:>]+))?(?::([^:>]+))?>/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
        const name = String(m[1] || "").trim();
        if (!mplIsRealLoraName(name)) continue;
        out.push({ name, weight: mplNumOrNull(m[2]), clipWeight: mplNumOrNull(m[3]) });
    }
    return out;
}

// Civitai-Saver / A1111 出图的参数里没有 <lora:…> 标签，LoRA 名字只出现在哈希行：
//   Hashes: {"LORA:krea2\\light_c1-st7000.safetensors":"09bac46241", ...}
//   Lora hashes: "foo: 1111, bar: 2222"
// 权重这时读不到，统一按 1.00 处理（后面照常按本机文件补全路径与近似匹配）。
function mplLorasFromHashesText(text) {
    const out = [];
    if (typeof text !== "string" || !text) return out;
    const push = (name) => {
        const n = String(name || "").trim()
            .replace(/^LORA:/i, "")
            .replace(/\\\\/g, "\\")
            .replace(/^["']|["']$/g, "");
        if (!mplIsRealLoraName(n)) return;
        out.push({ name: n, weight: 1.0, clipWeight: null });
    };
    const jsonMatch = text.match(/Hashes\s*:\s*\{[^{}]*\}/i);
    if (jsonMatch) {
        try {
            const obj = JSON.parse(jsonMatch[0].replace(/^Hashes\s*:\s*/i, ""));
            Object.keys(obj || {}).forEach((k) => { if (/^LORA:/i.test(k)) push(k); });
        } catch (e) { /* ignore */ }
    }
    const legacy = text.match(/Lora hashes\s*:\s*"([^"]*)"/i);
    if (legacy) {
        legacy[1].split(/[,;]/).forEach((pair) => {
            const idx = pair.lastIndexOf(":");
            push(idx > 0 ? pair.slice(0, idx) : pair);
        });
    }
    return out;
}

// 宽松 JSON 解析：WeiLin 堆的字符串里常出现 `krea2\xxx` 这种「单个反斜杠」的非法转义
// （官方 replace 直接往 JSON 文本里塞新名字就会这样），严格 JSON.parse 会整段报错、
// 结果就是一整堆 LoRA 从面板里凭空消失。这里把非法反斜杠补成合法转义再解析。
function mplFixJsonEscapes(s) {
    let out = "";
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c !== "\\") { out += c; continue; }
        const nx = s[i + 1];
        if (nx === undefined) { out += "\\\\"; continue; }
        if (nx === "\\" || nx === '"' || nx === "/" || nx === "b" || nx === "f" || nx === "n" || nx === "r" || nx === "t") {
            out += c + nx; i++; continue;
        }
        if (nx === "u" && /^[0-9a-fA-F]{4}$/.test(s.substr(i + 2, 4))) { out += c + nx; i++; continue; }
        out += "\\\\";   // krea2\(Krea 2)… 这种单反斜杠非法转义补成 \\
    }
    return out;
}
function mplParseLoose(s) {
    if (typeof s !== "string" || !s.trim()) return null;
    try { return JSON.parse(s); } catch (e) { /* 继续尝试修复 */ }
    try { return JSON.parse(mplFixJsonEscapes(s)); } catch (e) { /* 兜底返回 null */ }
    return null;
}

function mplLoraStackEntries(value, sink) {
    if (typeof value === "string") {
        const s = value.trim();
        if (!s.startsWith("[") && !s.startsWith("{")) return;
        value = mplParseLoose(s);
        if (!value) return;
    }
    if (Array.isArray(value)) {
        value.forEach((item) => { const e = mplLoraEntryFromObject(item); if (e) sink(e); });
        return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value.__value__)) mplLoraStackEntries(value.__value__, sink);
    if (Array.isArray(value.folders)) {
        value.folders.forEach((folder) => {
            if (folder && Array.isArray(folder.loras)) mplLoraStackEntries(folder.loras, sink);
        });
    }
    if (Array.isArray(value.loras)) mplLoraStackEntries(value.loras, sink);
}

// 占位名 → 真实名 的别名表：WeiLin 堆里偶尔把 lora 字段写成「-- preview.safetensors」这种
// 占位路径，真正的模型名存在 display_name 里（列表里显示成「MGWR: M87 - v1.0」那种）。
// 导入 LORA 串时靠它把占位名换回真名，否则面板里只能看到一个没信息量的 " --preview"。
let MPL_CANVAS_ALIAS_CACHE = null;
function mplCanvasLoraAliases() {
    if (MPL_CANVAS_ALIAS_CACHE) return MPL_CANVAS_ALIAS_CACHE;
    const map = new Map();
    try {
        mplAllGraphs().forEach(g => {
            (g?._nodes || []).forEach(n => {
                if (!/weilin/i.test(String(n?.type || ""))) return;
                (mplWeilinActiveEntries(n) || []).forEach(e => {
                    const alias = (e.alt || []).map(a => String(a || "").trim())
                        .find(a => a && !/^--/.test(a) && !mplLooksLikePlaceholderLora(a));
                    if (!alias) return;
                    const key = mplNormalizeLoraName(e.name);
                    if (key && !map.has(key)) map.set(key, alias);
                });
            });
        });
    } catch (e) { /* 画布还没准备好就算了 */ }
    MPL_CANVAS_ALIAS_CACHE = map;
    return map;
}
function mplLooksLikePlaceholderLora(name) {
    const base = String(name || "").replace(/\\/g, "/").split("/").pop().replace(MPL_LORA_FILE_RE, "").trim();
    return /^-+$/.test(base) || /^-+\s*preview$/i.test(base) || /^preview$/i.test(base);
}

// WeiLin 堆：lora_str 是真正生效的清单，temp_lora_str 是编辑器里的完整堆（hidden=true = 没启用）。
// 两个字段谁在前会随前端版本/序列化顺序变化，所以不按位置挑，统一解析后只留启用项并去重。
function mplWeilinActiveEntries(node) {
    const out = [];
    const seen = new Set();
    const parsed = [];
    let foundNamed = false;
    (node?.widgets || []).forEach(w => {
        if (!w || (w.name !== "lora_str" && w.name !== "temp_lora_str")) return;
        foundNamed = true;
        mplLoraStackEntries(mplReadWidget(w), (e) => parsed.push(e));
    });
    // 本机补丁（12/03）：控件的实时对象可能只剩「改过之后的子集」（修复引用后实测会丢条），
    // 序列化里的 widgets_values 往往还保留着完整清单 —— 两份都收，按名字去重，宁可多扫不要漏。
    {
        // 不再只取 wv[0]/wv[1]：不同 WeiLin 版本把生效清单放在 wv[2]/wv[3]，按位置取会整段漏掉
        const wv = node?.widgets_values;
        const arr = Array.isArray(wv) ? wv : [wv];
        arr.forEach(v => {
            if (typeof v === "string" && v.trim()) mplLoraStackEntries(v, (e) => parsed.push(e));
            else if (v && typeof v === "object") mplLoraStackEntries(v, (e) => parsed.push(e));
        });
    }
    parsed.forEach(e => {
        const k = mplModelKey(e.name);
        if (!k || seen.has(k)) return;
        seen.add(k);
        out.push(e);
    });
    return out;
}

// API 格式（prompt）：每个节点 class_type + inputs
function mplLorasFromApiPrompt(prompt) {
    const out = [];
    if (!prompt || typeof prompt !== "object" || Array.isArray(prompt)) return out;
    // 本机补丁（对齐 CMV/工作流口径）：API prompt 里也可能同时存着几套 LoRA 串，
    // 其中不少节点根本没接进采样链=草稿/废节点。从采样器沿 inputs 反向追溯可达集合，
    // 只收可达的 LoRA 节点——否则同一张图 workflow 分支得 6 个、API 分支得 27 个。
    const apiReachable = (() => {
        const byId = new Map();
        Object.entries(prompt).forEach(([id, n]) => { if (n) byId.set(String(id), n); });
        const starts = Object.entries(prompt)
            .filter(([, n]) => n && /sampler|ksampler/i.test(String(n.class_type || "")))
            .map(([id]) => String(id));
        if (!starts.length) return null;
        const seen = new Set();
        const stack = starts.slice();
        while (stack.length) {
            const id = stack.pop();
            if (seen.has(id)) continue;
            const n = byId.get(id);
            if (!n) continue;
            seen.add(id);
            Object.values(n.inputs || {}).forEach((v) => {
                if (Array.isArray(v) && typeof v[0] === "string" && !seen.has(v[0])) stack.push(v[0]);
            });
        }
        return seen;
    })();
    for (const [nodeId, node] of Object.entries(prompt)) {
        if (!node || typeof node !== "object" || Array.isArray(node)) continue;
        const ct = String(node.class_type || "").toLowerCase();
        const inputs = node.inputs && typeof node.inputs === "object" ? node.inputs : {};
        const isLoraNode = ct.indexOf("lora") >= 0 && ct.indexOf("trigger") < 0;
        // 没接进采样链的 LoRA 节点不导入；文本类节点仍照常扫 <lora:> 标签
        // 只有 WeiLin 堆这种 UI-only 组件放行（API 可达链里不出现，但它的 lora_str 是真实生效清单）
        if (isLoraNode && apiReachable && !apiReachable.has(String(nodeId))
            && !/weilin/i.test(ct)) continue;
        if (isLoraNode) {
            ["loras", "lora_stack", "lora_list", "lora串", "lora_data"].forEach((key) => {
                if (key in inputs) mplLoraStackEntries(inputs[key], (e) => out.push(e));
            });
            // WeiLinPromptUI 的 Lora 堆：lora_str 是真正生效的清单（hidden=true 表示没启用的），
            // temp_lora_str 是编辑器里的完整堆（含未启用副本），只在 lora_str 为空时兜底
            if ("lora_str" in inputs) {
                const active = [];
                mplLoraStackEntries(inputs.lora_str, (e) => active.push(e));
                if (active.length) {
                    active.forEach((e) => out.push(e));
                } else if ("temp_lora_str" in inputs) {
                    mplLoraStackEntries(inputs.temp_lora_str, (e) => out.push(e));
                }
            } else if ("temp_lora_str" in inputs) {
                mplLoraStackEntries(inputs.temp_lora_str, (e) => out.push(e));
            }
            Object.keys(inputs).forEach((key) => {
                const val = inputs[key];
                if (/^lora(_\d+)?$/i.test(key) && val && typeof val === "object") {
                    const e = mplLoraEntryFromObject(val);
                    if (e) out.push(e);
                }
            });
            const slots = {};
            Object.keys(inputs).forEach((key) => {
                const val = inputs[key];
                const m = /^lora_name(_\d+)?$/i.exec(key);
                if (m && typeof val === "string") {
                    if (!mplIsRealLoraName(val)) return;
                    const sfx = m[1] || "";
                    const on = inputs["lora_switch" + sfx] != null ? inputs["lora_switch" + sfx]
                        : inputs["switch" + sfx] != null ? inputs["switch" + sfx] : inputs["enabled" + sfx];
                    if (on === false || (typeof on === "string" && /^(false|0|off)$/i.test(on.trim()))) return;
                    out.push({
                        name: val.trim(),
                        weight: mplNumOrNull(inputs["strength_model" + sfx]),
                        clipWeight: mplNumOrNull(inputs["strength_clip" + sfx]),
                    });
                    return;
                }
                const dm = /^loras?\.(\d+)\.(lora_name|name|strength|strength_model|strength_clip|enabled|on)$/i.exec(key);
                if (dm) {
                    slots[dm[1]] = slots[dm[1]] || {};
                    slots[dm[1]][dm[2].toLowerCase()] = val;
                }
            });
            Object.keys(slots).forEach((idx) => {
                const e = mplLoraEntryFromObject(slots[idx]);
                if (e) out.push(e);
            });
        }
        // 提示词/语法槽位里的 <lora:…>：只扫 lora 相关键与文本编码节点的 text
        Object.keys(inputs).forEach((key) => {
            const val = inputs[key];
            if (typeof val !== "string" || val.indexOf("<lora:") < 0) return;
            const keyLooksLora = /lora|lyco|wlr/i.test(key);
            const nodeLooksText = ct.indexOf("textencode") >= 0 || ct.indexOf("prompt") >= 0 || ct.indexOf("clip") >= 0;
            if (!keyLooksLora && !nodeLooksText) return;
            mplLoraTagsInText(val).forEach((e) => out.push(e));
        });
    }
    return out;
}

// UI 格式（workflow）：nodes[].type + widgets_values
// 顺便算一遍「哪些节点真的接进了采样链」：静音(2)/忽略旁路(4) 的节点不生效，
// 没接进采样器的 LoRA 节点也等于白加，都不该被导入。
function mplWorkflowReachable(wf) {
    const nodes = Array.isArray(wf && wf.nodes) ? wf.nodes : [];
    const links = Array.isArray(wf && wf.links) ? wf.links : [];
    if (!nodes.length || !links.length) return null;
    const byId = new Map();
    nodes.forEach((n) => { if (n && n.id != null) byId.set(String(n.id), n); });
    const incoming = new Map();
    let validLinks = 0;
    links.forEach((l) => {
        if (!Array.isArray(l) || l.length < 5) return;
        const src = String(l[1]), dst = String(l[3]);
        if (!incoming.has(dst)) incoming.set(dst, []);
        incoming.get(dst).push(src);
        validLinks += 1;
    });
    // 连线格式认不出（老版本对象形态等）时不做连通性判断，宁可多读也别漏读
    if (!validLinks) return null;
    const starts = nodes
        .filter((n) => n && n.id != null && n.mode !== 2 && n.mode !== 4 && /sampler/i.test(String(n.type || "")))
        .map((n) => String(n.id));
    if (!starts.length) return null;
    const seen = new Set();
    const stack = starts.slice();
    while (stack.length) {
        const id = stack.pop();
        if (seen.has(id)) continue;
        const node = byId.get(id);
        if (!node) continue;
        if (node.mode === 4) {
            // 忽略（旁路）：自己不生效，但上游仍然串过去
            (incoming.get(id) || []).forEach((src) => { if (!seen.has(src)) stack.push(src); });
            continue;
        }
        if (node.mode === 2) continue; // 静音：链路断在这里
        seen.add(id);
        (incoming.get(id) || []).forEach((src) => { if (!seen.has(src)) stack.push(src); });
    }
    return seen;
}

function mplLorasFromWorkflow(wf) {
    const out = [];
    if (!wf || typeof wf !== "object" || !Array.isArray(wf.nodes)) return out;
    const reachable = mplWorkflowReachable(wf);
    const looksLikeFile = (s) => MPL_LORA_FILE_RE.test(String(s).trim());
    const walk = (val) => {
        if (typeof val === "string") {
            const s = val.trim();
            if (s.startsWith("[") || s.startsWith("{")) {
                let parsed = null;
                try { parsed = JSON.parse(s); } catch (e) { parsed = null; }
                if (parsed) { walk(parsed); return; }
            }
            mplLoraTagsInText(val).forEach((e) => out.push(e));
            return;
        }
        if (Array.isArray(val)) {
            for (let i = 0; i < val.length; i++) {
                const item = val[i];
                if (item && typeof item === "object") {
                    if (Array.isArray(item.loras) || Array.isArray(item.folders)) { walk(item); continue; }
                    const e = mplLoraEntryFromObject(item);
                    if (e) out.push(e); else walk(item);
                    continue;
                }
                if (typeof item === "string") {
                    const s = item.trim();
                    if (s.startsWith("{") || s.startsWith("[")) { walk(item); continue; }
                }
                if (typeof item !== "string" || !mplIsRealLoraName(item)) continue;
                const weight = mplNumOrNull(val[i + 1]);
                if (!looksLikeFile(item) && weight === null) continue;
                if (typeof val[i - 1] === "boolean" && val[i - 1] === false) continue;
                const clip = mplNumOrNull(val[i + 2]);
                out.push({ name: item.trim(), weight, clipWeight: clip });
                i += clip !== null ? 2 : weight !== null ? 1 : 0;
            }
            return;
        }
        if (val && typeof val === "object") Object.values(val).forEach(walk);
    };
    wf.nodes.forEach((node) => {
        if (!node || typeof node !== "object") return;
        // 静音 / 忽略（旁路）的节点不生效，别导入它的 LoRA
        if (node.mode === 2 || node.mode === 4) return;
        const type = String(node.type || "").toLowerCase();
        if (type.indexOf("lora") < 0 || type.indexOf("trigger") >= 0) return;
        const isWeiLin = /weilin/i.test(type);
        if (isWeiLin) {
            // WeiLinPromptUI 的 Lora 堆：lora_str=生效清单，temp_lora_str=编辑器完整堆（含 hidden=true 的停用项）。
            // 序列化顺序可能变，统一解析后只留启用项并去重
            mplWeilinActiveEntries({ widgets_values: node.widgets_values }).forEach((e) => out.push(e));
            return;
        }
        // 没接进采样链的 LoRA 节点不导入（含 Lora Loader (LoraManager) 这种：
        // 图里常留着没接线的备用堆，mode 是 0 但输出根本没进采样器，不是实际加载的）。
        if (reachable && node.id != null && !reachable.has(String(node.id))) return;
        walk(node.widgets_values);
    });
    return out;
}

function mplLorasFromJsonText(text) {
    let data = null;
    try { data = JSON.parse(String(text || "")); } catch (e) { return []; }
    const fromApi = mplLorasFromApiPrompt(data);
    const fromWf = mplLorasFromWorkflow(data);
    // 本机补丁：API prompt 分支带采样链可达性过滤（与看图插件口径一致，只含真正生效的 LoRA），
    // workflow 分支会因草稿/未接线的 LoraManager 节点多读出一批（实测 6 个 → 27 个）。
    // 但两边取并集：WeiLin 堆是 UI-only 节点，API 可达性里本来就不出现，按「只保留 API 出现过的名字」
    // 会把 WeiLin 堆独有的 LoRA（如 Krea2专用/krea2_houtei99_sytle_c1-st3000）整条丢掉。
    // 草稿节点由 mplLorasFromWorkflow 自己的 mode / 连通性过滤处理，这里不再交集。
    return mplMergeLoraEntries([].concat(fromApi, fromWf));
}

function mplMergeLoraEntries(list) {
    const seen = new Map();
    (list || []).forEach((e) => {
        if (!e || !mplIsRealLoraName(e.name)) return;
        const key = String(e.name).toLowerCase();
        if (!seen.has(key)) {
            seen.set(key, {
                name: String(e.name).trim(), weight: e.weight, clipWeight: e.clipWeight,
                alt: Array.isArray(e.alt) ? e.alt.slice() : [],
            });
            return;
        }
        const cur = seen.get(key);
        if (cur.weight === null && e.weight !== null) cur.weight = e.weight;
        if (cur.clipWeight === null && e.clipWeight !== null) cur.clipWeight = e.clipWeight;
        if (Array.isArray(e.alt)) e.alt.forEach((a) => { if (cur.alt.indexOf(a) < 0) cur.alt.push(a); });
    });
    return Array.from(seen.values());
}

// 统一输出 <lora:名称:模型权重:CLIP权重>，两位小数；没有 CLIP 权重时跟随模型权重
function mplFormatLoraString(entries) {
    const fix = (v) => Number(Math.max(-10, Math.min(10, v))).toFixed(2);
    return (entries || []).map((e) => {
        const wNum = mplNumOrNull(e.weight);
        const cNum = mplNumOrNull(e.clipWeight);
        const weight = wNum === null ? 1 : wNum;
        const clip = cNum === null ? weight : cNum;
        const name = String(e.name || "").replace(/[<>:]/g, "").replace(/\\/g, "/").trim();
        return `<lora:${name}:${fix(weight)}:${fix(clip)}>`;
    }).join(" ");
}

// 唯一的「是否启用」判定：只有显式 false / 0 / "false" 等才算停用，缺省一律启用。
// 所有 UI 判断和序列化都必须走这里，避免两套语义（!enabled vs !== false）打架。
function mplLoraEnabled(item) {
    if (!item) return false;
    const v = item.enabled;
    if (v === undefined || v === null) return true;
    if (typeof v === "string") return !["false", "0", "no", "off", ""].includes(v.trim().toLowerCase());
    return v !== false && v !== 0;
}
// 把整个 loraData 里的 enabled 规范成严格布尔（新增/拖入/预设/旧工作流的所有入口都收敛到这里）
let MPL_LAST_REPAIRS = 0;
function mplNormalizeLoraData(data) {
    MPL_LAST_REPAIRS = 0;
    if (!data || typeof data !== "object") return data;
    const fix = (l) => {
        if (!l || typeof l !== "object") return;
        if (typeof l.enabled !== "boolean") MPL_LAST_REPAIRS++;
        l.enabled = mplLoraEnabled(l);
        if (l.note === undefined) l.note = "";
        if (l.triggerWords === undefined) l.triggerWords = "";
        const w = parseFloat(l.weight);
        const c = parseFloat(l.clipWeight);
        const baseW = Number.isFinite(w) ? w : 1;
        if (!Number.isFinite(c)) {
            l.clipWeight = baseW;
            MPL_LAST_REPAIRS++;
        }
        if (typeof l.clipFollow !== "boolean") {
            l.clipFollow = Math.abs(parseFloat(l.clipWeight) - baseW) < 0.005;
            MPL_LAST_REPAIRS++;
        }
        if (l.clipFollow) l.clipWeight = baseW;
    };
    (Array.isArray(data.loras) ? data.loras : []).forEach(fix);
    (Array.isArray(data.folders) ? data.folders : []).forEach(f => {
        if (!f) return;
        if (!Array.isArray(f.loras)) f.loras = [];
        f.loras.forEach(fix);
    });
    return data;
}

// 预览图按需刷新：爬取到新图后给这张卡片/行加时间戳，绕过浏览器缓存
const MPL_IMG_BUST = new Map();
function mplBumpImage(name) {
    if (name) MPL_IMG_BUST.set(String(name), Date.now());
    mplThumbDrop(name); // 缩略图内存缓存同步作废，否则重开弹窗还是旧图
}
function mplBustSuffix(name) {
    const t = MPL_IMG_BUST.get(String(name || ""));
    return t ? "&t=" + t : "";
}

// ---- 缩略图批量缓存（对齐画廊侧那套：批量拿 data URI → 内存 Map → 直接贴图）----
// 逐张 <img src> 会撞浏览器同域 6 并发上限，一屏 30 张要排 5 轮，
// 每轮都在等服务端现场解码原图；改成「一次请求带回一批」后只等一轮。
const MPL_THUMB_WIDTH = 200;                       // 与 image_gallery.py 的 THUMB_WIDTH 一致，共用同一份 wst 文件
const MPL_THUMB_MEM = new Map();                   // `<name>|<w>` -> dataURI | null(确认无预览图)
const MPL_THUMB_PENDING = new Map();               // 正在请求中的 key，避免重复入队
const MPL_THUMB_QUEUE = [];                        // 等批量加载的卡片
let mplThumbFlushing = false;

// ---- 缩略图持久化（IndexedDB）：跨刷新复用 data URI，热启动不用再等后端现生成 ----
const MPL_THUMB_DB = "ma_power_lora_thumbs";
const MPL_THUMB_STORE = "thumbs";
const MPL_THUMB_MAX = 400;                         // 约几十 MB，避免无限增长
const MPL_THUMB_BATCH = 16;                        // 一次最多 16 张，和画廊 BATCH_MAX 对齐：
                                                   // 一次塞几十张 base64 进 <img>，主线程解码会卡住，越加载越慢
let _mplThumbDb = null;
let mplThumbsReady = null;
let mplThumbsDone = false;   // 缓存回填是否已完成（首次出图前要等它，否则整屏都按 miss 去打后端）

function mplThumbOpenDb() {
    if (_mplThumbDb) return Promise.resolve(_mplThumbDb);
    if (!window.indexedDB) return Promise.resolve(null);
    return new Promise((resolve) => {
        let req;
        try { req = indexedDB.open(MPL_THUMB_DB, 1); } catch (e) { return resolve(null); }
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(MPL_THUMB_STORE)) {
                const st = db.createObjectStore(MPL_THUMB_STORE, { keyPath: "key" });
                st.createIndex("t", "t", { unique: false });
            }
        };
        req.onsuccess = () => { _mplThumbDb = req.result; resolve(_mplThumbDb); };
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
    });
}
function mplThumbsHydrate() {
    if (!mplThumbsReady) {
        mplThumbsReady = (async () => {
            try {
                const db = await mplThumbOpenDb();
                if (!db) return;
                const rows = await new Promise((resolve) => {
                    const tx = db.transaction(MPL_THUMB_STORE, "readonly");
                    const rq = tx.objectStore(MPL_THUMB_STORE).getAll();
                    rq.onsuccess = () => resolve(rq.result || []);
                    rq.onerror = () => resolve([]);
                });
                // 分片填充：几百条 data URI 一次同步灌进 Map，会把主线程卡住一两百毫秒，
                // 正好压在弹窗首屏渲染上，看起来就像「缓存不起作用」。
                await new Promise((resolve) => {
                    let i = 0;
                    const step = () => {
                        const end = Math.min(i + 40, rows.length);
                        for (; i < end; i++) {
                            const row = rows[i];
                            if (row && row.d && row.key && !MPL_THUMB_MEM.has(row.key)) MPL_THUMB_MEM.set(row.key, row.d);
                        }
                        if (i < rows.length) setTimeout(step, 0);
                        else resolve();
                    };
                    step();
                });
            } catch (e) { /* ignore */ }
            finally { mplThumbsDone = true; }
        })();
    }
    return mplThumbsReady;
}
function mplThumbsTrim(db, need) {
    // 满了就按 t 索引删最旧的，而不是停止写入：
    // 以前 count>=上限直接 return，缓存一旦满就永久冻结，之后新模型每次冷启动都要重打后端。
    if (need <= 0) return Promise.resolve(0);
    return new Promise((resolve) => {
        let removed = 0;
        try {
            const tx = db.transaction(MPL_THUMB_STORE, "readwrite");
            const idx = tx.objectStore(MPL_THUMB_STORE).index("t");
            const rq = idx.openCursor();
            rq.onsuccess = () => {
                const cur = rq.result;
                if (!cur || removed >= need) { resolve(removed); return; }
                cur.delete();
                removed += 1;
                cur.continue();
            };
            rq.onerror = () => resolve(removed);
        } catch (e) { resolve(removed); }
    });
}
function mplThumbsPersist(entries) {
    const list = (entries || []).filter(e => e && e.d && e.key);
    if (!list.length) return;
    void (async () => {
        try {
            const db = await mplThumbOpenDb();
            if (!db) return;
            const count = await new Promise((resolve) => {
                const tx = db.transaction(MPL_THUMB_STORE, "readonly");
                const rq = tx.objectStore(MPL_THUMB_STORE).count();
                rq.onsuccess = () => resolve(rq.result || 0);
                rq.onerror = () => resolve(0);
            });
            const over = count + list.length - MPL_THUMB_MAX;
            if (over > 0) await mplThumbsTrim(db, over);
            const tx = db.transaction(MPL_THUMB_STORE, "readwrite");
            const st = tx.objectStore(MPL_THUMB_STORE);
            const now = Date.now();
            for (const e of list) st.put({ key: e.key, d: e.d, t: now });
        } catch (e) { /* ignore */ }
    })();
}
function mplThumbsForget(predicate) {
    void (async () => {
        try {
            const db = await mplThumbOpenDb();
            if (!db) return;
            const keys = await new Promise((resolve) => {
                const tx = db.transaction(MPL_THUMB_STORE, "readonly");
                const rq = tx.objectStore(MPL_THUMB_STORE).getAllKeys();
                rq.onsuccess = () => resolve(rq.result || []);
                rq.onerror = () => resolve([]);
            });
            const doomed = keys.filter(k => predicate(String(k)));
            if (!doomed.length) return;
            const tx = db.transaction(MPL_THUMB_STORE, "readwrite");
            const st = tx.objectStore(MPL_THUMB_STORE);
            doomed.forEach(k => st.delete(k));
        } catch (e) { /* ignore */ }
    })();
}

function mplThumbKey(name, w) {
    return String(name || "").replace(/\\/g, "/") + "|" + (w || MPL_THUMB_WIDTH);
}
function mplThumbDrop(name) {
    const prefix = String(name || "").replace(/\\/g, "/") + "|";
    const removed = [];
    for (const key of Array.from(MPL_THUMB_MEM.keys())) {
        if (key.startsWith(prefix)) { MPL_THUMB_MEM.delete(key); removed.push(key); }
    }
    if (removed.length) mplThumbsForget(k => removed.indexOf(k) >= 0);
}
// 清掉「确认无图」的 null 缓存，让重试有机会重新取图（刷新/爬取信息后调用）
function mplThumbDropNulls() {
    for (const [key, value] of Array.from(MPL_THUMB_MEM.entries())) {
        if (!value) MPL_THUMB_MEM.delete(key);
    }
}
// 封面/信息更新之后：本页的缩略图缓存全作废，并让 LoRA 选择弹窗（画廊）也丢掉旧图和版本号。
// 两边读的是同一份 preview 文件，不通知的话画廊那边还是灰块或者旧图。
function mplNotifyPreviewUpdated(paths) {
    try {
        const list = (Array.isArray(paths) ? paths : (paths ? [paths] : []))
            .map((path) => String(path || "").trim())
            .filter(Boolean);
        const norm = (value) => String(value || "").replace(/\\/g, "/").toLowerCase();
        if (!list.length) {
            MPL_THUMB_MEM.clear();
            MPL_THUMB_PENDING.clear();
            mplThumbsForget(() => true);
        } else {
            const keys = list.map(norm);
            const tails = keys.map((key) => key.split("/").pop()).filter(Boolean);
            const removed = [];
            for (const key of Array.from(MPL_THUMB_MEM.keys())) {
                const name = norm(key.split("|")[0]);
                const hit = keys.some((k) => name === k || name.endsWith("/" + k) || k.endsWith("/" + name))
                    || tails.some((tail) => name === tail || name.endsWith("/" + tail));
                if (!hit) continue;
                MPL_THUMB_MEM.delete(key);
                MPL_THUMB_PENDING.delete(key);
                removed.push(key);
            }
            if (removed.length) mplThumbsForget(k => removed.indexOf(k) >= 0);
        }
        if (typeof window.__lywGalleryInvalidate === "function") {
            window.__lywGalleryInvalidate(list);
        }
    } catch (error) { /* ignore */ }
}
function mplQueueThumb(item) {
    if (!item || !item.name) return;
    MPL_THUMB_QUEUE.push(item);
}
async function mplLoadThumbs(names, w, kind) {
    const need = [];
    for (const name of names) {
        const key = mplThumbKey(name, w);
        if (MPL_THUMB_MEM.has(key) || MPL_THUMB_PENDING.has(key)) continue;
        MPL_THUMB_PENDING.set(key, 1);
        need.push(name);
    }
    if (!need.length) return true;
    let ok = true;
    try {
        // kind="base" 走基础模型接口（参数是预览图绝对路径），否则走 lora 接口
        const url = kind === "base" ? "/malora/base_models/thumbs" : "/malora/lora/thumbs";
        const body = kind === "base" ? { paths: need, w } : { names: need, w };
        const resp = await api.fetchApi(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!resp.ok) throw new Error("http " + resp.status);
        const data = await resp.json();
        const toPersist = [];
        for (const name of need) {
            const item = data ? data[name] : null;
            const uri = (item && item.d) ? item.d : null;
            MPL_THUMB_MEM.set(mplThumbKey(name, w), uri);
            if (uri) toPersist.push({ key: mplThumbKey(name, w), d: uri });
        }
        if (toPersist.length) {
            mplThumbsPersist(toPersist);
            // 通知画廊：新缩略图进缓存了，可以在空闲时提前解码（它用的是同一份 Map）
            try { window.dispatchEvent(new CustomEvent("mpl-thumbs-updated")); } catch (e) { /* ignore */ }
        }
    } catch (e) {
        // 后端还没热重启 / 接口不存在：不写缓存，让调用方回退到逐张 <img src>，
        // 否则会整屏显示 No Image（比慢更糟）
        ok = false;
    } finally {
        for (const name of need) MPL_THUMB_PENDING.delete(mplThumbKey(name, w));
    }
    return ok;
}
async function mplFlushThumbQueue() {
    if (mplThumbFlushing || !MPL_THUMB_QUEUE.length) return;
    mplThumbFlushing = true;
    try {
        // 第一次出图前先给缓存回填一次机会（最多 300ms）：
        // 以前没等，弹窗刚打开时 DB 还没读完，整屏都按 miss 去打后端，存了几百张也等于白存。
        if (!mplThumbsDone) {
            mplThumbsHydrate();
            try {
                await Promise.race([
                    mplThumbsReady || Promise.resolve(),
                    new Promise((resolve) => setTimeout(resolve, 300)),
                ]);
            } catch (e) { /* ignore */ }
        }
        // 缓存回填在 setup 里已启动；这里不再等待，免得 IndexedDB 阻塞首屏
        while (MPL_THUMB_QUEUE.length) {
            const batch = MPL_THUMB_QUEUE.splice(0, MPL_THUMB_BATCH);
            const w = batch[0].w || MPL_THUMB_WIDTH;
            // 按来源分组：lora 卡片和基础模型卡片走两个不同的批量接口
            const groups = new Map();
            for (const item of batch) {
                const key = mplThumbKey(item.name, item.w);
                if (MPL_THUMB_MEM.has(key)) continue;
                const kind = item.kind || "lora";
                if (!groups.has(kind)) groups.set(kind, []);
                groups.get(kind).push(item.name);
            }
            for (const [kind, names] of groups) {
                if (names.length) await mplLoadThumbs(names, w, kind);
            }
            for (const item of batch) {
                if (!item.img || !item.img.isConnected) continue; // 卡片已被重新渲染掉
                const key = mplThumbKey(item.name, item.w);
                const cached = MPL_THUMB_MEM.get(key);
                if (MPL_THUMB_MEM.has(key)) {
                    if (cached) {
                        item.img.src = cached;
                        item.img.style.opacity = "1";
                        if (item.spinner) item.spinner.remove();
                    } else {
                        item.img.style.display = "none";
                        if (item.spinner) item.spinner.remove();
                        if (item.imgBox && !item.imgBox.querySelector(".mpl-noimg")) {
                            const fallback = document.createElement("div");
                            fallback.className = "mpl-noimg";
                            fallback.innerHTML = "No Image";
                            fallback.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;background:#252525;";
                            item.imgBox.appendChild(fallback);
                        }
                    }
                } else if ((item.kind || "lora") === "lora") {
                    // 批量接口不可用：退回原来的一张一请求（后端还没重启时也能正常看图）
                    item.img.src = api.apiURL(`/malora/lora/image?name=${encodeURIComponent(item.name)}&w=${item.w}${mplBustSuffix(item.name)}`);
                } else {
                    // 基础模型批量接口暂不可用（例：Python 改完还没重启），
                    // 落到 No Image，不要把转圈一直留在屏幕上
                    item.img.style.display = "none";
                    if (item.spinner) item.spinner.remove();
                    if (item.imgBox && !item.imgBox.querySelector(".mpl-noimg")) {
                        const fallback = document.createElement("div");
                        fallback.className = "mpl-noimg";
                        fallback.innerHTML = "No Image";
                        fallback.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;background:#252525;";
                        item.imgBox.appendChild(fallback);
                    }
                }
            }
            // 一批贴完就把主线程让出去：队列里还有几张、下一批几毫秒后再来，
            // 不然一次 140 张（≈1.5 MB base64）会连 JSON 解析带解码一起压死首屏。
            if (MPL_THUMB_QUEUE.length) await new Promise((resolve) => setTimeout(resolve, 0));
        }
    } finally {
        mplThumbFlushing = false;
    }
}

// ---- 把「添加/替换 LoRA」这套缩略图缓存暴露给画廊等其它界面 ----
// 关键点：画廊直接复用**同一个内存 Map**（不是自己再拷一份），
// 所以弹窗里刚取到的图，画廊下一次打开当场就命中，不用等刷新后从 IndexedDB 回填。
// 键统一走 mplThumbKey（<名字，反斜杠归一成 /> | <宽>），宽默认 200，与 wst 文件共用。
window.__mplThumbStore = {
    width: MPL_THUMB_WIDTH,
    key: mplThumbKey,
    has: (key) => MPL_THUMB_MEM.has(key),
    get: (key) => MPL_THUMB_MEM.get(key),
    set: (key, value) => { MPL_THUMB_MEM.set(key, value); return value; },
    delete: (key) => MPL_THUMB_MEM.delete(key),
    keys: () => MPL_THUMB_MEM.keys(),
    clear: () => MPL_THUMB_MEM.clear(),
    get size() { return MPL_THUMB_MEM.size; },
    // 批量取 LoRA 缩略图：内部自带 pending 去重 + IndexedDB 持久化
    load: (names, w) => mplLoadThumbs(names, w || MPL_THUMB_WIDTH, "lora"),
    hydrate: () => mplThumbsHydrate(),
    done: () => mplThumbsDone,
    dropNulls: () => mplThumbDropNulls(),
};

// 侧边栏全局数据（预设分类 + 收藏夹），所有节点共享同一份
const MPL_SIDEBAR = {
    loaded: false,
    loading: null,
    presets: {},
    categories: [],
    assignments: {},
    preset_order: [],
    favorites: [],
};
// 侧栏分组的展开/折叠状态（全局记忆，刷新后保持）
const MPL_SIDE_OPEN = (() => {
    try {
        const o = JSON.parse(localStorage.getItem("MPL_SIDE_OPEN") || "{}");
        return (o && typeof o === "object") ? o : {};
    } catch (e) { return {}; }
})();
function mplSaveSideOpen(obj) {
    try { localStorage.setItem("MPL_SIDE_OPEN", JSON.stringify(obj || {})); } catch (e) {}
}

async function mplLoadSidebar(force) {
    if (!force && MPL_SIDEBAR.loaded) return MPL_SIDEBAR;
    if (MPL_SIDEBAR.loading) return MPL_SIDEBAR.loading;
    MPL_SIDEBAR.loading = (async () => {
        try {
            const [pRes, mRes, fRes] = await Promise.all([
                api.fetchApi("/malora/lora/get_presets").then(r => r.json()).catch(() => ({})),
                api.fetchApi("/malora/lora/preset_meta").then(r => r.json()).catch(() => ({})),
                api.fetchApi("/malora/lora/favorites").then(r => r.json()).catch(() => ({})),
            ]);
            MPL_SIDEBAR.presets = (pRes && pRes.presets) || {};
            MPL_SIDEBAR.categories = Array.isArray(mRes && mRes.categories) ? mRes.categories : [];
            MPL_SIDEBAR.assignments = (mRes && mRes.assignments) || {};
            MPL_SIDEBAR.preset_order = Array.isArray(mRes && mRes.preset_order) ? mRes.preset_order : [];
            MPL_SIDEBAR.favorites = Array.isArray(fRes && fRes.collections) ? fRes.collections : [];
            MPL_SIDEBAR.loaded = true;
        } catch (e) {
            console.warn("[MA Loader] 侧栏数据加载失败:", e);
        } finally {
            MPL_SIDEBAR.loading = null;
        }
        return MPL_SIDEBAR;
    })();
    return MPL_SIDEBAR.loading;
}
async function mplSavePresetMeta() {
    try {
        await api.fetchApi("/malora/lora/preset_meta", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                categories: MPL_SIDEBAR.categories,
                assignments: MPL_SIDEBAR.assignments,
                preset_order: MPL_SIDEBAR.preset_order,
            }),
        });
    } catch (e) { console.warn("[MA Loader] 保存预设分类失败:", e); }
}
async function mplSaveFavorites() {
    try {
        await api.fetchApi("/malora/lora/favorites", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ collections: MPL_SIDEBAR.favorites }),
        });
    } catch (e) { console.warn("[MA Loader] 保存收藏夹失败:", e); }
}
function mplRefreshAllSidebars() {
    (app?.graph?._nodes || []).forEach(n => {
        if (n && typeof n._renderSidebar === "function") n._renderSidebar();
    });
}

// ===================== 页面内弹窗（替代 window.prompt / confirm / alert） =====================
// ComfyUI 桌面端（Electron）不实现 window.prompt：调用时直接抛
// "prompt() is and will not be supported"，confirm 也直接返回 false。
// 于是「新建预设分类 / 新建收藏夹 / 拖文件夹存预设 / 点数字改权重」这些操作点了没反应。
// 这里统一换成页面内弹窗，浏览器 / 桌面端行为一致。
function mplDialog(opts = {}) {
    const {
        title = "",
        message = "",
        defaultValue = null,
        placeholder = "",
        okText = "确定",
        cancelText = "取消",
        danger = false,
        withInput = true,
    } = opts;

    return new Promise((resolve) => {
        document.querySelectorAll(".mpl-dialog-overlay").forEach(el => el.remove());

        const overlay = document.createElement("div");
        overlay.className = "mpl-dialog-overlay";
        overlay.style.cssText = "position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.62);" +
            "display:flex;align-items:center;justify-content:center;";

        const box = document.createElement("div");
        box.className = "mpl-dialog";
        box.style.cssText = "box-sizing:border-box;width:min(420px,92vw);background:#1e1f26;" +
            "border:1px solid #3b3d49;border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.72);" +
            "color:#e8e8ee;font:13px/1.55 sans-serif;padding:16px 18px 14px;";

        let input = null;
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            document.removeEventListener("keydown", onKey, true);
            overlay.remove();
            resolve(value);
        };
        const onKey = (e) => {
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(null); }
            else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); finish(withInput ? (input ? input.value : "") : true); }
        };

        if (title) {
            const head = document.createElement("div");
            head.textContent = title;
            head.style.cssText = "font-size:14px;font-weight:700;color:#f2f3f7;margin-bottom:10px;";
            box.appendChild(head);
        }
        if (message) {
            const msg = document.createElement("div");
            msg.textContent = message;
            msg.style.cssText = "font-size:12.5px;color:#a9b0c0;white-space:pre-wrap;word-break:break-word;margin-bottom:12px;";
            box.appendChild(msg);
        }
        if (withInput) {
            input = document.createElement("input");
            input.type = "text";
            input.value = defaultValue == null ? "" : String(defaultValue);
            if (placeholder) input.placeholder = placeholder;
            input.style.cssText = "box-sizing:border-box;width:100%;background:#15161c;border:1px solid #3b3d49;" +
                "border-radius:8px;color:#e8e8ee;padding:8px 10px;font-size:13px;outline:none;";
            input.addEventListener("focus", () => { input.style.borderColor = "#6c8cff"; });
            input.addEventListener("blur", () => { input.style.borderColor = "#3b3d49"; });
            box.appendChild(input);
        }

        const row = document.createElement("div");
        row.style.cssText = "display:flex;justify-content:flex-end;gap:8px;margin-top:14px;";
        const mkBtn = (text, primary, isDanger) => {
            const b = document.createElement("button");
            b.type = "button";
            b.textContent = text;
            b.style.cssText = "padding:6px 14px;border-radius:8px;font-size:12.5px;cursor:pointer;border:1px solid " +
                (primary ? (isDanger ? "#ef6b7d" : "#6c8cff") : "#3b3d49") + ";background:" +
                (primary ? (isDanger ? "#ef6b7d" : "#6c8cff") : "#26272d") + ";color:" +
                (primary ? "#fff" : "#c8cad6") + ";";
            return b;
        };
        if (cancelText) {
            const cancel = mkBtn(cancelText, false, false);
            cancel.onclick = () => finish(null);
            row.appendChild(cancel);
        }
        const ok = mkBtn(okText, true, danger);
        ok.onclick = () => finish(withInput ? (input ? input.value : "") : true);
        row.appendChild(ok);
        box.appendChild(row);

        ["pointerdown", "mousedown", "click", "dblclick", "wheel"].forEach(ev => {
            overlay.addEventListener(ev, (e) => e.stopPropagation(), { passive: ev === "wheel" });
        });
        overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) finish(null); });

        overlay.appendChild(box);
        document.body.appendChild(overlay);
        document.addEventListener("keydown", onKey, true);
        setTimeout(() => {
            if (input) { try { input.focus(); input.select(); } catch (e) {} }
            else { try { ok.focus(); } catch (e) {} }
        }, 30);
    });
}

// 返回输入的字符串；取消返回 null（与 window.prompt 语义一致）
function mplAsk(title, defaultValue = "", opts = {}) {
    return mplDialog(Object.assign({ title, defaultValue, withInput: true }, opts));
}
// 返回 true / false
function mplConfirm(message, opts = {}) {
    return mplDialog(Object.assign({ title: "请确认", message, withInput: false, okText: "确定" }, opts))
        .then(v => v !== null);
}
// 只提示，不返回值
function mplAlert(message, title = "提示") {
    return mplDialog({ title, message, withInput: false, okText: "知道了", cancelText: "" }).then(() => undefined);
}

// 点数字就地改值：在数值旁边弹一个迷你输入框（比整屏弹窗更顺手）
function mplEditValueAt(anchorEl, currentValue, opts = {}) {
    const { label = "", width = 92 } = opts;
    return new Promise((resolve) => {
        document.querySelectorAll(".mpl-inline-edit").forEach(el => el.remove());

        const wrap = document.createElement("div");
        wrap.className = "mpl-inline-edit";
        wrap.style.cssText = "position:fixed;z-index:10060;display:flex;align-items:center;gap:6px;" +
            "padding:6px 8px;background:#1e1f26;border:1px solid #6c8cff;border-radius:9px;" +
            "box-shadow:0 12px 30px rgba(0,0,0,.65);font:12px/1.2 sans-serif;color:#e8e8ee;";

        if (label) {
            const lab = document.createElement("span");
            lab.textContent = label;
            lab.style.cssText = "color:#9aa3b2;white-space:nowrap;";
            wrap.appendChild(lab);
        }
        const input = document.createElement("input");
        input.type = "text";
        input.value = currentValue == null ? "" : String(currentValue);
        input.style.cssText = "width:" + width + "px;box-sizing:border-box;background:#15161c;border:1px solid #3b3d49;" +
            "border-radius:6px;color:#e8e8ee;padding:4px 6px;font-size:12px;text-align:center;outline:none;";
        wrap.appendChild(input);

        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            document.removeEventListener("keydown", onKey, true);
            document.removeEventListener("mousedown", onDown, true);
            wrap.remove();
            resolve(value);
        };
        const onKey = (e) => {
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(null); }
            else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); finish(input.value); }
        };
        const onDown = (e) => { if (!wrap.contains(e.target)) finish(null); };

        document.body.appendChild(wrap);

        try {
            const r = anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null;
            const w = wrap.offsetWidth || 140;
            const h = wrap.offsetHeight || 34;
            let left = r ? r.left + r.width / 2 - w / 2 : window.innerWidth / 2 - w / 2;
            let top = r ? r.bottom + 6 : window.innerHeight / 2;
            if (r && top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
            left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
            wrap.style.left = left + "px";
            wrap.style.top = top + "px";
        } catch (e) {}

        ["pointerdown", "mousedown", "click", "dblclick"].forEach(ev => {
            wrap.addEventListener(ev, (e) => e.stopPropagation());
        });
        document.addEventListener("keydown", onKey, true);
        setTimeout(() => document.addEventListener("mousedown", onDown, true), 0);
        setTimeout(() => { try { input.focus(); input.select(); } catch (e) {} }, 20);
    });
}
function mplBuildSidebarBackup() {
    return {
        format: "lyw-ma-loader-presets-favorites",
        version: 1,
        exported_at: new Date().toISOString(),
        presets: JSON.parse(JSON.stringify(MPL_SIDEBAR.presets || {})),
        categories: JSON.parse(JSON.stringify(MPL_SIDEBAR.categories || [])),
        assignments: JSON.parse(JSON.stringify(MPL_SIDEBAR.assignments || {})),
        preset_order: JSON.parse(JSON.stringify(MPL_SIDEBAR.preset_order || [])),
        favorites: JSON.parse(JSON.stringify(MPL_SIDEBAR.favorites || [])),
    };
}
function mplDownloadJson(filename, data) {
    const text = JSON.stringify(data, null, 2);
    const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function mplNormalizeSidebarImport(payload) {
    if (!payload || typeof payload !== "object") throw new Error("文件内容不是有效的 JSON 对象");
    const rawPresets = payload.presets && typeof payload.presets === "object" && !Array.isArray(payload.presets)
        ? payload.presets : null;
    if (!rawPresets) throw new Error("文件里没有 presets 字段");
    const presets = {};
    Object.keys(rawPresets).forEach(name => {
        const key = String(name || "").trim();
        if (!key || !rawPresets[name] || typeof rawPresets[name] !== "object") return;
        presets[key] = JSON.parse(JSON.stringify(rawPresets[name]));
    });
    const rawFavorites = Array.isArray(payload.favorites)
        ? payload.favorites
        : (Array.isArray(payload.favorites?.collections) ? payload.favorites.collections : []);
    const cats = Array.isArray(payload.categories) ? payload.categories : [];
    const asg = payload.assignments && typeof payload.assignments === "object" && !Array.isArray(payload.assignments)
        ? payload.assignments : {};
    const order = Array.isArray(payload.preset_order) ? payload.preset_order : [];
    return {
        presets,
        categories: cats.map(x => String(x)).filter(Boolean),
        assignments: Object.fromEntries(Object.entries(asg).map(([k, v]) => [String(k), String(v || "")])),
        preset_order: order.map(x => String(x)).filter(Boolean),
        favorites: JSON.parse(JSON.stringify(rawFavorites)),
    };
}
async function mplImportSidebarBackup(payload) {
    const data = mplNormalizeSidebarImport(payload);
    const currentNames = Object.keys(MPL_SIDEBAR.presets || {});
    for (const name of currentNames) {
        try {
            await api.fetchApi("/malora/lora/delete_preset", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name }),
            });
        } catch (e) {}
    }
    for (const [name, content] of Object.entries(data.presets)) {
        const resp = await api.fetchApi("/malora/lora/save_preset", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, content }),
        });
        const rj = await resp.json().catch(() => ({}));
        if (rj && rj.status === "error") throw new Error(rj.message || `保存预设 ${name} 失败`);
    }
    MPL_SIDEBAR.presets = data.presets;
    MPL_SIDEBAR.categories = data.categories;
    MPL_SIDEBAR.assignments = data.assignments;
    MPL_SIDEBAR.preset_order = data.preset_order;
    MPL_SIDEBAR.favorites = data.favorites;
    await mplSavePresetMeta();
    await mplSaveFavorites();
    await mplLoadSidebar(true);
    mplRefreshAllSidebars();
    return Object.keys(data.presets).length;
}

// ---------- Lora-Manager 标题/备注 + 按文件名记忆的备注 ----------
const MPL_LM = { info: {}, notes: {}, paths: {}, loaded: false, loading: null };
async function mplLoadExtraInfo(force) {
    if (!force && MPL_LM.loaded) return MPL_LM;
    if (MPL_LM.loading) return MPL_LM.loading;
    MPL_LM.loading = (async () => {
        try {
            const [iRes, nRes, pRes] = await Promise.all([
                api.fetchApi("/malora/lora/lm_info").then(r => r.json()).catch(() => ({})),
                api.fetchApi("/malora/lora/notes").then(r => r.json()).catch(() => ({})),
                api.fetchApi("/malora/lora/paths").then(r => r.json()).catch(() => ({})),
            ]);
            MPL_LM.info = (iRes && iRes.info) || {};
            MPL_LM.notes = (nRes && nRes.notes) || {};
            MPL_LM.paths = (pRes && pRes.paths) || {};
            MPL_LM.loaded = true;
            mplDecorateAllNames();
        } catch (e) { console.warn("[MA Loader] 读取 LoRA 标题/备注失败:", e); }
        finally { MPL_LM.loading = null; }
        return MPL_LM;
    })();
    return MPL_LM.loading;
}
function mplPathFor(name) {
    if (!name) return "";
    const variants = [String(name), String(name).replace(/\\/g, "/"), String(name).replace(/\//g, "\\")];
    for (const v of variants) if (MPL_LM.paths[v]) return MPL_LM.paths[v];
    return "";
}
function mplLmEntry(name) {
    if (!name) return {};
    const variants = [String(name), String(name).replace(/\\/g, "/"), String(name).replace(/\//g, "\\")];
    for (const v of variants) if (MPL_LM.info[v]) return MPL_LM.info[v];
    return {};
}
function mplTitleFor(name) {
    return String(mplLmEntry(name).title || "").trim();
}
// 搜索：匹配文件名/路径/标题；多词时每个词都要命中（顺序无关）
function mplLoraMatchesText(name, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return true;
    const raw = `${name}\n${mplTitleFor(name)}`.toLowerCase();
    if (raw.includes(q)) return true;
    const hay = raw.replace(/[_\-\\/.]+/g, " ");
    return q.split(/\s+/).filter(Boolean).every(tok => hay.includes(tok));
}
function mplNoteFor(name) {
    const variants = [String(name || ""), String(name || "").replace(/\\/g, "/"), String(name || "").replace(/\//g, "\\")];
    for (const v of variants) {
        const own = MPL_LM.notes[v];
        if (own !== undefined && String(own).trim()) return String(own);
    }
    return String(mplLmEntry(name).notes || "").trim();
}
async function mplSetNote(name, note, previous) {
    if (!name) return;
    const value = String(note || "");
    // 只有真正改动过才写；单纯点进备注框再失焦（空->空）不清掉记忆
    if (!value.trim() && !(previous && String(previous).trim())) return;
    if (value.trim()) MPL_LM.notes[name] = value;
    else delete MPL_LM.notes[name];
    try {
        await api.fetchApi("/malora/lora/notes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, note: value }),
        });
    } catch (e) { console.warn("[MA Loader] 保存备注失败:", e); }
}
function mplDecorateName(el, name) {
    if (!el) return;
    const t = mplTitleFor(name);
    el.title = t ? `${name}\n标题：${t}` : name;
}
function mplDecorateAllNames() {
    document.querySelectorAll(".mpl-lora-name[data-lora]").forEach(el => mplDecorateName(el, el.dataset.lora));
}
function mplDecorateNewLora(l) {
    if (!l) return l;
    if (!l.note) l.note = mplNoteFor(l.name) || "";
    const key = mplMetadataNameKey(l.name);
    let info = mplLmEntry(l.name);
    if (!info || !Object.keys(info).length) info = MPL_LM.info?.[l.name] || MPL_LM.info?.[key] || null;
    if (!info && MPL_LM.info) {
        for (const [name, entry] of Object.entries(MPL_LM.info)) {
            if (mplMetadataNameKey(name) === key) { info = entry; break; }
        }
    }
    const infoWords = String(info?.trigger_words || info?.triggerWords || "").trim();
    if (!String(l.tags || "").trim() && !String(l.triggerWords || "").trim() && infoWords) {
        l.tags = infoWords;
        l.triggerWords = infoWords;
    } else if (String(l.tags || "").trim()) l.triggerWords = l.tags;
    else if (String(l.triggerWords || "").trim()) l.tags = l.triggerWords;
    const rec = Number(info?.recommended_weight);
    if ((l.recommendedWeight === undefined || l.recommendedWeight === null) &&
        Number.isFinite(rec) && rec > 0 && rec <= 1) {
        l.recommendedWeight = rec;
        l.recommendedWeightSource = info?.recommended_weight_source || "作者推荐";
    }
    return l;
}
void mplLoadExtraInfo();

function mplPresetFolders(content) {
    if (!content) return [];
    if (Array.isArray(content)) return content.filter(f => f && Array.isArray(f.loras));
    if (Array.isArray(content.folders)) return content.folders.filter(f => f && Array.isArray(f.loras));
    if (Array.isArray(content.loras)) return [{ name: "预设", loras: content.loras }];
    return [];
}

function mplCollectConfiguredLoraNames(node) {
    const names = [];
    const collect = (items) => (items || []).forEach(item => {
        if (item && mplLoraEnabled(item) && item.name) names.push(String(item.name));
    });
    collect(node?.loraData?.loras);
    (node?.loraData?.folders || []).forEach(folder => collect(folder?.loras));

    // Old workflows may not have lora_data_state yet; read the hidden widget
    // as a compatibility fallback.
    if (names.length === 0) {
        try {
            const raw = node?._stackWidget?.value ?? node?.widgets_values?.[2];
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            collect(Array.isArray(parsed) ? parsed : parsed?.loras);
        } catch (e) { /* ignore malformed legacy data */ }
    }
    return [...new Set(names.filter(Boolean))];
}

function mplUpdateMissingLoraState(node) {
    if (!node || !loraNamesCache) return;
    const missing = mplCollectConfiguredLoraNames(node)
        .filter(name => !loraNamesCache.has(mplNormalizeLoraName(name)));
    node._mplMissingLoras = missing;
    node.setDirtyCanvas?.(true, true);
}

function mplSyncModelValidationWidgets(node) {
    if (!node || node.type !== NODE_NAME) return;
    const configured = mplCollectConfiguredLoraNames(node);
    node._mplModelValidationWidgets ||= [];

    configured.forEach((name, index) => {
        const widgetName = "__mpl_lora_model_" + index;
        let widget = node._mplModelValidationWidgets[index];
        if (!widget) {
            widget = node.addWidget("combo", widgetName, name, () => {}, {
                values: loraNamesOptionsCache,
                serialize: false,
            });
            widget.hidden = true;
            widget.serialize = false;
            widget.options.hidden = true;
            widget.options.serialize = false;
            widget.computeSize = () => [0, 0];
            node._mplModelValidationWidgets[index] = widget;
        }
        widget.options.values = loraNamesOptionsCache;
        widget.value = name;
    });

    // Disable stale validation widgets after a LoRA is deleted from the stack.
    for (let index = configured.length; index < node._mplModelValidationWidgets.length; index++) {
        const widget = node._mplModelValidationWidgets[index];
        if (!widget) continue;
        widget.options.values = [];
        widget.value = "";
    }
}

function mplSetLoraNameList(files) {
    loraNamesOptionsCache = Array.isArray(files) ? files : [];
    loraNamesCache = new Set(loraNamesOptionsCache.map(mplNormalizeLoraName));
    mplRefreshMissingLoraStates();
    mplRefreshOfficialMissingModels();
}

function mplRefreshOfficialMissingModels() {
    if (!loraNamesCache) return;
    if (typeof app?.refreshMissingModels !== "function") return;
    void app.refreshMissingModels({ silent: false, reloadDefs: false }).catch(error => {
        console.warn("[MagicPowerLora] 官方模型扫描失败:", error);
    });
}

function mplRefreshMissingLoraStates() {
    const nodes = app?.graph?._nodes || [];
    nodes.forEach(node => {
        if (node?.type === NODE_NAME || node?.constructor?.type === NODE_NAME) {
            mplUpdateMissingLoraState(node);
            mplSyncModelValidationWidgets(node);
        }
    });
}

async function loadLoraNameList() {
    if (loraNamesLoadPromise) return loraNamesLoadPromise;
    loraNamesLoadPromise = (async () => {
        try {
            const resp = await api.fetchApi("/malora/lora/list");
            const data = await resp.json();
            mplSetLoraNameList(data?.files);
        } catch (e) {
            // A failed scan must not mark every node missing.
            loraNamesCache = null;
            console.warn("[MagicPowerLora] LoRA文件列表检查失败:", e);
        } finally {
            loraNamesLoadPromise = null;
        }
    })();
    return loraNamesLoadPromise;
}

// 本机列表「实扫」：不能拿页面加载时那份 loraNamesOptionsCache 当准。
// 用户刚下载/移动进 loras 目录的模型，浏览器这边还是旧名单，面板会把它判成缺失。
// 网络候选照旧走缓存；本地必须重新读取（并清掉 ComfyUI 侧的目录缓存，rescan=1）。
let mplRescanLoraPromise = null;
async function mplRescanLoraNames() {
    if (mplRescanLoraPromise) return mplRescanLoraPromise;
    mplRescanLoraPromise = (async () => {
        try {
            const resp = await api.fetchApi("/malora/lora/list?rescan=1");
            const data = await resp.json();
            const files = Array.isArray(data?.files) ? data.files : null;
            if (!files) return null;
            mplSetLoraNameList(files);
            // 本地候选/近似用的是各目录总表，一起作废，下次按新目录读
            Object.keys(_mplModelListCache).forEach(k => delete _mplModelListCache[k]);
            Object.keys(_mplModelRawCache).forEach(k => delete _mplModelRawCache[k]);
            _mplAllModelSet = null;
            _mplAllModelRaw.length = 0;
            _mplFolderNames = null;
            return files;
        } catch (e) {
            console.warn("[MA Loader] 重扫本机 LoRA 列表失败:", e);
            return null;
        } finally {
            mplRescanLoraPromise = null;
        }
    })();
    return mplRescanLoraPromise;
}

// 加载所有LoRA图片列表（类似参考代码的loadImageList）
async function loadLoraImageList() {
    try {
        const resp = await api.fetchApi("/malora/lora/images");
        loraImagesCache = await resp.json();
        mplDebugLog("LoRA图片列表已加载，共", Object.keys(loraImagesCache).length, "个LoRA");
    } catch (e) {
        console.error("[MagicPowerLora] 加载LoRA图片列表时出错:", e);
        loraImagesCache = {};
    }
}

// 初始化时加载图片列表
loadLoraImageList();
// 同步加载工作流缺失检测所需的 LoRA 文件名列表
loadLoraNameList();

// ---------------------------------------------------------------------------
// 全局单例 LoRA 悬停预览浮层
// ---------------------------------------------------------------------------
// 为什么是单例：之前每个 row 各自 new 一个 position:fixed 的 .mpl-lora-preview，
// 依赖各自 mouseleave 清理。一旦重绘/拖拽/快速跨越子元素导致 mouseleave 漏触发，
// 这个 fixed 大图就永久残留在 document.body 上，盖住整个节点内容区 —— 就是
// “一张图把节点铺满”的现象。改为全局唯一浮层后，任何时刻最多一个，
// 且用 document 级 pointermove 判定离开 + 统一 teardown()，杜绝残留。
const MA_LoraPreview = (() => {
    let div = null;         // 唯一浮层元素
    let timer = null;       // 延迟显示定时器
    let activeRow = null;   // 当前触发元素
    let boundDocMove = false;
    let driftTimer = null;  // 显示期间的漂移自检（事件驱动，不再开定时器心跳）

    function teardown() {
        if (timer) { clearTimeout(timer); timer = null; }
        if (driftTimer) { clearTimeout(driftTimer); driftTimer = null; }
        if (div) { div.remove(); div = null; }
        activeRow = null;
    }

    // 显示后只做事件驱动的自检：行被移除、或被重绘替换时立刻收掉浮层。
    // 以前这里是 250ms 的 setInterval，每个可见浮层常驻一条定时器，纯后台开销。
    function checkDrift() {
        driftTimer = null;
        if (!div) return;
        if (!activeRow || !activeRow.isConnected || !document.body.contains(activeRow)) teardown();
    }

    function onDocPointerMove() {
        if (!div || driftTimer) return;
        driftTimer = setTimeout(checkDrift, 120);
    }

    // 全局兜底：任何滚动/缩放/节点删除/窗口变化都强制清理，避免固定浮层悬挂
    function installGlobalGuards() {
        if (boundDocMove) return;
        boundDocMove = true;
        // 只有“滚动的不是当前行所在的滚动容器”时才关闭。
        // 以前任何 scroll 都直接 teardown，鼠标停在行上滚一下列表，预览就闪没了。
        window.addEventListener("scroll", (e) => {
            if (!activeRow) { teardown(); return; }
            const t = e.target;
            if (!t || t === window || t === document || typeof t.contains !== "function" || !t.contains(activeRow)) {
                teardown();
            }
        }, true);
        window.addEventListener("resize", teardown, true);
        // pointerleave 只挂 documentElement 且不捕获：子元素被重绘替换时冒出的
        // leave 事件曾会误伤刚弹出的浮层，这是“预览时有时无”的根因之一。
        document.documentElement.addEventListener("pointerleave", teardown);
        window.addEventListener("blur", teardown);
        document.addEventListener("pointermove", onDocPointerMove, { passive: true });
        // 切后台标签也收掉
        document.addEventListener("visibilitychange", () => { if (document.hidden) teardown(); });
    }

    function place(rect) {
        if (!div) return;
        // 用浮层真实尺寸（而不是写死的 300×300）判断是否越界，
        // 宽图/窄图贴边时都不会被错误地推开或截在屏幕外
        const pw = div.offsetWidth || 300;
        const ph = div.offsetHeight || 300;
        const margin = 10;
        let left = rect.right + margin;
        let top = rect.top;
        if (left + pw > window.innerWidth) left = rect.left - pw - margin;
        if (top + ph > window.innerHeight) top = window.innerHeight - ph - margin;
        left = Math.max(margin, left);
        top = Math.max(margin, top);
        div.style.left = left + "px";
        div.style.top = top + "px";
    }

    function bindRowHover(row, lora) {
        installGlobalGuards();
        row.onmouseenter = () => {
            if (timer) { clearTimeout(timer); timer = null; }
            teardown();
            activeRow = row;
            timer = setTimeout(() => {
                timer = null;
                // 若期间已离开该行，不显示
                if (activeRow !== row || !row.isConnected) { activeRow = null; return; }
                // 双保险：即便有历史残留也先清
                document.querySelectorAll(".mpl-lora-preview").forEach(p => p.remove());
                div = document.createElement("div");
                div.className = "mpl-lora-preview";
                div.style.cssText =
                    "position:fixed;z-index:10000;background:#2a2a2a;border:2px solid #555;" +
                    "border-radius:4px;padding:8px;box-shadow:0 4px 12px rgba(0,0,0,0.8);" +
                    "pointer-events:none;max-width:300px;max-height:300px;display:block;";
                const img = document.createElement("img");
                img.style.cssText = "max-width:300px;max-height:300px;object-fit:contain;display:block;";
                img.decoding = "async";
                const safeName = encodeURIComponent(lora.name);
                // 走缩略图接口（后端 WebP 缓存），不再每次都取原图 + t=Date.now()
                // 绕过缓存：以前每次悬停等于重新下载并解码一张全尺寸图
                img.src = api.apiURL(`/malora/lora/image?name=${safeName}&w=320${mplBustSuffix(lora.name)}`);
                img.onload = () => {
                    if (div && activeRow === row && row.isConnected) place(row.getBoundingClientRect());
                };
                img.onerror = () => {
                    if (div) div.innerHTML = `<div style="padding:20px;color:#888;text-align:center;">${mplT("无预览图")}</div>`;
                };
                div.appendChild(img);
                document.body.appendChild(div);
                place(row.getBoundingClientRect());
            }, 300);
        };
        row.onmouseleave = () => {
            // 行被重绘替换时，旧行迟到的 leave 不该把新行刚弹出的浮层关掉
            if (activeRow !== row) return;
            if (timer) { clearTimeout(timer); timer = null; }
            teardown();
        };
    }

    return { bindRowHover, teardown, _getDiv: () => div };
})();

// 统一的“清理全部预览”入口：供 render/modal 关闭/节点删除等调用
function mplClearLoraPreview() {
    try { MA_LoraPreview.teardown(); } catch (e) {}
    try { document.querySelectorAll(".mpl-lora-preview").forEach(p => p.remove()); } catch (e) {}
}

// ---------------------------------------------------------------------------
// i18n helpers
// ---------------------------------------------------------------------------
// 内置英文词典：中文系统保持原文，其它系统一律显示英文（不依赖其它插件）
const MPL_I18N_EN = {
    "添加": "Add",
    "群组": "Group",
    "空预设": "Empty Preset",
    "下载": "Download",
    "信息下载": "Info Download",
    "颜色": "Colors",
    "设置": "Settings",
    "预设分类": "Preset categories",
    "LORA收藏夹": "LoRA Favorites",
    "LORA串导入": "LoRA String Import",
    "触发词总开关：": "Trigger master: ",
    "开": "ON",
    "关": "OFF",
    "LoRA 信息管理": "LoRA Info Manager",
    "Lora Manager 已有该模型的完整信息": "Lora Manager already has complete info for this model",
    "Lora Manager 里还没有该模型的完整信息，需要下载": "Lora Manager has no complete info for this model yet; download required",
    "下载中…": "Downloading…",
    "下载任务失败": "Download task failed",
    "下载范围": "Download scope",
    "人工确认所选缺项暂不在线补全，不检查来源。可用“恢复自动补全”撤销。": "Manually confirmed missing items are not auto-filled and their sources are not checked. Use “Restore auto-fill” to undo.",
    "仅重试当前可见且勾选的失败项，沿用上次处理方式和失败字段。": "Retry only visible selected failed items, reusing the previous mode and failed fields.",
    "会覆盖所选模型的已有信息文件，节点权重和自定义触发词保持不变。": "Overwrites existing info files of selected models; node weights and custom trigger words stay unchanged.",
    "信息状态筛选": "Info status filter",
    "信息类型：": "Info types: ",
    "共享信息文件：": "Shared info file: ",
    "关闭": "Close",
    "准备就绪": "Ready",
    "包含子目录": "Include subfolders",
    "处理方式": "Processing mode",
    "失败原因：": "Failure reason: ",
    "将更新已有信息的 LoRA：": "LoRAs whose existing info will be updated: ",
    "将更新的已有信息项：": "Existing info items to update: ",
    "开始爬取": "Start fetching",
    "所选 LoRA：": "Selected LoRAs: ",
    "所选信息无需处理。": "No processing needed for the selected items.",
    "搜索文件名、路径或标题…": "Search file name, path or title…",
    "整理标记保存失败": "Failed to save review marks",
    "整理标记处理失败：": "Failed to process review marks: ",
    "整理标记未全部完成，请查看结果。": "Review marks were not fully applied; check the results.",
    "无预览图": "No preview",
    "更新已有信息确认": "Confirm updating existing info",
    "未收到此项的处理结果": "No result received for this item",
    "本地目录": "Local folder",
    "来源请求受限，已暂停后续处理：": "Source requests are rate-limited; remaining processing paused: ",
    "根目录": "Root folder",
    "检查记录未保存：": "Check record not saved: ",
    "正在停止：等待当前文件处理完成…": "Stopping: waiting for the current file to finish…",
    "正在读取本地 LoRA 列表…": "Reading local LoRA list…",
    "爬取失败": "Fetch failed",
    "节点文件夹：": "Node folders: ",
    "请求失败": "Request failed",
    "读取本地 LoRA 列表失败": "Failed to read local LoRA list",
    "选中项包含共享信息文件的同名模型，请每组只选择一个。": "Selection contains models sharing one info file; pick only one per group.",
    "预览图像": "Preview image",
};

// 语言判定：只有中文系统用中文，其它系统一律英文。可用 localStorage MPL_LANG 手动覆盖。
function mplGetCurrentLanguage() {
    try {
        const override = localStorage.getItem("MPL_LANG");
        if (override === "zh" || override === "en") return override;
    } catch (e) { /* ignore */ }
    try {
        const nav = String(navigator.language || (navigator.languages && navigator.languages[0]) || "").toLowerCase();
        return nav.startsWith("zh") ? "zh" : "en";
    } catch (e) {
        return "zh";
    }
}

function mplTranslateText(text, lang) {
    if (!text || lang === "zh") return text;
    return MPL_I18N_EN[text] || text;
}

function mplT(text) {
    return mplTranslateText(text, mplGetCurrentLanguage());
}

let mplMetadataModal = null;

function mplMetadataNameKey(name) {
    return String(name || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function mplCollectMetadataNames(node, scope = "node", localFiles = []) {
    let items;
    if (scope === "all") {
        items = localFiles.map(name => ({ name }));
    } else if (scope.startsWith("folder:")) {
        items = node?.loraData?.folders?.[Number(scope.slice(7))]?.loras || [];
    } else {
        items = [
            ...(node?.loraData?.loras || []),
            ...(node?.loraData?.folders || []).flatMap(folder => folder?.loras || []),
        ];
    }
    const seen = new Set();
    return items.reduce((names, item) => {
        const name = typeof item?.name === "string" ? item.name : "";
        const key = mplMetadataNameKey(name);
        if (key && !seen.has(key)) {
            seen.add(key);
            names.push(name);
        }
        return names;
    }, []);
}

// tags 是生成与行内显示读取的字段，triggerWords 供爬取界面使用；写触发词时两者同步
function mplSplitTriggerWords(value) {
    return String(value == null ? "" : value)
        .split(/[\r\n,，;；]+/)
        .map(s => s.trim())
        .filter(Boolean);
}
function mplTriggerDisabledList(lora) {
    if (!lora || !Array.isArray(lora.triggerDisabled)) return [];
    return lora.triggerDisabled.map(s => String(s).trim()).filter(Boolean);
}
function mplSameTriggerWord(a, b) {
    return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}
function mplIsTriggerWordDisabled(lora, word) {
    return mplTriggerDisabledList(lora).some(x => mplSameTriggerWord(x, word));
}
function mplTriggerEffectivelyDisabled(lora, word) {
    return !lora || lora.triggerEnabled === false || mplIsTriggerWordDisabled(lora, word);
}
function mplSetTriggerWordEnabled(lora, word, enabled) {
    if (!lora) return;
    const words = mplSplitTriggerWords(lora.tags || lora.triggerWords);
    if (!words.length) return;
    const target = words.find(w => mplSameTriggerWord(w, word)) || word;
    let disabled = mplTriggerDisabledList(lora);
    if (enabled) {
        if (lora.triggerEnabled === false) {
            lora.triggerEnabled = true;
            disabled = words.filter(w => !mplSameTriggerWord(w, target));
        } else {
            disabled = disabled.filter(w => !mplSameTriggerWord(w, target));
        }
    } else {
        if (lora.triggerEnabled !== false) {
            const has = disabled.some(w => mplSameTriggerWord(w, target));
            if (!has) disabled.push(target);
        }
    }
    lora.triggerDisabled = disabled;
}
function mplSetTriggerWords(lora, value) {
    if (!lora) return;
    const v = String(value == null ? "" : value).trim();
    const words = mplSplitTriggerWords(v);
    if (Array.isArray(lora.triggerDisabled) && lora.triggerDisabled.length) {
        lora.triggerDisabled = lora.triggerDisabled.filter(w => words.some(x => mplSameTriggerWord(x, w)));
    }
    lora.tags = v;
    lora.triggerWords = v;
}

function mplApplyMetadataData(node, name, data) {
    const key = mplMetadataNameKey(name);
    let changed = false;
    const incoming = typeof data?.triggerWords === "string" ? data.triggerWords.trim() : "";
    const recWeight = (typeof data?.recommendedWeight === "number" && data.recommendedWeight > 0 && data.recommendedWeight <= 1)
        ? data.recommendedWeight : null;
    const recSource = typeof data?.recommendedWeightSource === "string" ? data.recommendedWeightSource : "";
    if (!incoming && recWeight === null) return false;
    const items = [
        ...(node?.loraData?.loras || []),
        ...(node?.loraData?.folders || []).flatMap(folder => folder?.loras || []),
    ];
    for (const item of items) {
        if (mplMetadataNameKey(item?.name) !== key) continue;
        let itemChanged = false;
        if (incoming && (String(item.tags || "") !== incoming || String(item.triggerWords || "") !== incoming)) {
            mplSetTriggerWords(item, incoming);
            itemChanged = true;
        }
        if (recWeight !== null) {
            if (item.recommendedWeight !== recWeight) { item.recommendedWeight = recWeight; itemChanged = true; }
            if (item.recommendedWeightSource !== recSource) { item.recommendedWeightSource = recSource; itemChanged = true; }
        }
        if (itemChanged) changed = true;
    }
    return changed;
}

function mplMetadataTypes(settings) {
    return ["txt", "json", "image"].filter(type => settings[`download_${type}`]);
}

function mplMetadataFieldState(name, type, metadata = {}, fieldStates = {}) {
    const key = mplMetadataNameKey(name);
    const recorded = fieldStates[key]?.[type] || {};
    if (["invalid", "local_error"].includes(recorded.state)) return { ...recorded, needs_fetch: false };
    if (metadata[key]?.[type] === true) return { ...recorded, state: "present", needs_fetch: false };
    if (recorded.state && recorded.state !== "present") {
        return { ...recorded, needs_fetch: ["missing", "error"].includes(recorded.state) && recorded.needs_fetch !== false };
    }
    return { state: "missing", needs_fetch: true };
}

// 已确认拿不到信息的终态（与后端跳过集合一致）：未找到/未提供/未提取/不支持/已整理
const MPL_METADATA_SETTLED_STATES = ["not_found", "unavailable", "unresolved", "unsupported", "user_skipped"];

// 已无更多来源可拿：所有类型都是「已有」或终态，且至少有一项是终态。
// 这类条目再补全只会得到「已跳过/无需重复处理」，归入「未找到来源」单独一类。
function mplMetadataAllSettled(name, settings, metadata = {}, fieldStates = {}) {
    const types = mplMetadataTypes(settings);
    if (!types.length) return false;
    if (mplMetadataRecNeeded(name, settings, metadata)) return false;
    let hasSettled = false;
    const done = types.every(type => {
        const state = mplMetadataFieldState(name, type, metadata, fieldStates).state;
        if (MPL_METADATA_SETTLED_STATES.includes(state)) { hasSettled = true; return true; }
        return state === "present";
    });
    return done && hasSettled;
}

function mplMetadataRequestedTypes(name, settings, metadata = null, fieldStates = {}) {
    const types = mplMetadataTypes(settings);
    if (settings.local_action) {
        return types.filter(type => {
            const field = mplMetadataFieldState(name, type, metadata || {}, fieldStates);
            if (settings.local_action === "adopt") {
                return !field.local_reviewed && !["present", "invalid", "local_error"].includes(field.state);
            }
            return field.local_reviewed === true || field.state === "user_skipped";
        });
    }
    const retry = settings.retry_types?.[mplMetadataNameKey(name)];
    const requested = Array.isArray(retry) ? types.filter(type => retry.includes(type)) : types;
    if (!metadata) return requested;
    // Lora-Manager 里还没有完整信息时，统一交给 LM 下载：本地已有 .txt/.jpeg
    // 不能算「已处理」，否则 LM 界面会一直不显示，两边不同步。
    // 已进入终态（未找到/未提供/已整理等）的条目，只有重新检查/更新时才会再尝试
    const retrySettled = settings.force_refresh === true || settings.update_existing === true;
    // 已确认无更多来源（其余项已有、缺失项均已终态）：直接跳过，不发请求也就不会出现「已跳过」行
    if (!retrySettled && mplMetadataAllSettled(name, settings, metadata || {}, fieldStates)) return [];
    if (!settings.update_existing && !mplMetadataHasLm(name, metadata)) {
        return requested.filter(type => {
            const field = mplMetadataFieldState(name, type, metadata, fieldStates);
            if (["invalid", "local_error"].includes(field.state)) return false;
            return retrySettled || !MPL_METADATA_SETTLED_STATES.includes(field.state);
        });
    }
    return requested.filter(type => {
        const field = mplMetadataFieldState(name, type, metadata, fieldStates);
        if (settings.update_existing) return field.state !== "local_error";
        if (["present", "invalid", "local_error"].includes(field.state)) return false;
        // 终态：单独归类，默认补全时跳过
        if (MPL_METADATA_SETTLED_STATES.includes(field.state)) return retrySettled;
        return settings.force_refresh === true || field.needs_fetch === true;
    });
}

// 该 LoRA 是否已被 Lora-Manager 接管（有 sidecar 即算已有信息）
function mplMetadataHasLm(name, metadata) {
    return !!(metadata && metadata[mplMetadataNameKey(name)]?.lm);
}

function mplMetadataHasRec(name, metadata) {
    const value = metadata?.[mplMetadataNameKey(name)]?.recommended_weight;
    return typeof value === "number" && value > 0;
}

function mplMetadataRecNeeded(name, settings, metadata) {
    const entry = metadata?.[mplMetadataNameKey(name)];
    if (settings.download_rec === false || !entry || mplMetadataHasRec(name, metadata)) return false;
    return entry.recommended_weight_available === true;
}

function mplMetadataNeeds(name, settings, metadata, fieldStates = {}) {
    // 以 Lora Manager 是否已有完整记录为准；「更新已有信息」模式下全部可选
    if (settings.update_existing) return true;
    // 已确认拿不到信息的单独归类，补全时不再纳入
    if (settings.force_refresh !== true && mplMetadataAllSettled(name, settings, metadata, fieldStates)) return false;
    return !mplMetadataHasLm(name, metadata) || mplMetadataRecNeeded(name, settings, metadata);
}

function mplMetadataFailureDetails(result, typeLabels) {
    const failedTypes = Array.isArray(result.failed) && result.failed.length
        ? result.failed
        : result.status === "error" ? result.requested_types || [] : [];
    return failedTypes.map(type => {
        const field = result.field_states?.[type] || {};
        const reason = field.last_error || field.reason;
        return reason ? { type, label: typeLabels[`download_${type}`] || type, reason } : null;
    }).filter(Boolean);
}

function mplMetadataLocalIssues(name, settings, metadata, fieldStates = {}) {
    return mplMetadataTypes(settings).some(type => ["invalid", "local_error"].includes(mplMetadataFieldState(name, type, metadata, fieldStates).state));
}

function mplMergeMetadataFieldStates(name, result, metadata, fieldStates, requestedTypes = []) {
    const key = mplMetadataNameKey(name);
    metadata[key] ||= {};
    fieldStates[key] ||= {};
    const requested = new Set(requestedTypes);
    for (const type of result.saved || []) {
        metadata[key][type] = true;
        fieldStates[key][type] = { state: "present", needs_fetch: false };
    }
    const updates = result.field_states || Object.fromEntries((result.unavailable || []).map(type => [type, { state: "unavailable", needs_fetch: false }]));
    for (const [type, update] of Object.entries(updates)) {
        if (!requested.has(type) || !update || typeof update !== "object") continue;
        const previous = fieldStates[key][type];
        if (update.state === "present") metadata[key][type] = true;
        if (["invalid", "local_error"].includes(update.state)) {
            fieldStates[key][type] = { ...previous, ...update, needs_fetch: false };
        } else if (metadata[key][type] === true) {
            fieldStates[key][type] = { ...update, state: "present", needs_fetch: false };
        } else if (update.state === "error" && ["unavailable", "not_found", "unresolved", "unsupported", "user_skipped"].includes(previous?.state)) {
            fieldStates[key][type] = { ...previous, last_error: update.reason, last_attempt_at: update.checked_at };
        } else {
            fieldStates[key][type] = { ...previous, ...update };
        }
    }
}

function mplFilterMetadataNames(names, filters, settings, metadata, fieldStates = {}) {
    const search = String(filters.search || "").trim().toLowerCase();
    return names.filter(name => {
        const key = mplMetadataNameKey(name);
        const directory = key.split("/").slice(0, -1).join("/");
        if (filters.directory === "." && !filters.recursive && directory) return false;
        if (filters.directory && filters.directory !== ".") {
            if (directory !== filters.directory && !(filters.recursive && directory.startsWith(filters.directory + "/"))) return false;
        }
        if (search && !mplLoraMatchesText(name, search)) return false;
        // 有搜索词时不受「仅看待处理」等状态筛选影响，确保搜得到
        if (search) return true;
        const mode = filters.status || (filters.onlyMissing ? "pending" : "all");
        if (mode === "not_found") return mplMetadataAllSettled(name, settings, metadata, fieldStates);
        if (mode === "local_missing") return mplMetadataNeeds(name, settings, metadata, fieldStates);
        if (mode === "pending" && settings.local_action) return mplMetadataNeeds(name, settings, metadata, fieldStates);
        return mode !== "pending" || mplMetadataNeeds(name, settings, metadata, fieldStates) || mplMetadataLocalIssues(name, settings, metadata, fieldStates);
    });
}

function mplMetadataPreflight(names, selected, settings, metadata, fieldStates = {}) {
    const selectedNames = names.filter(name => selected.has(mplMetadataNameKey(name)));
    const actionableNames = selectedNames.filter(name => mplMetadataNeeds(name, settings, metadata, fieldStates));
    const issues = selectedNames.filter(name => mplMetadataLocalIssues(name, settings, metadata, fieldStates)).length;
    const notFound = selectedNames.filter(name => mplMetadataAllSettled(name, settings, metadata, fieldStates)).length;
    const complete = selectedNames.filter(name => !mplMetadataNeeds(name, settings, metadata, fieldStates) && !mplMetadataLocalIssues(name, settings, metadata, fieldStates) && !mplMetadataAllSettled(name, settings, metadata, fieldStates)).length;
    return { scoped: names.length, selected: selectedNames.length, need: actionableNames.length, complete, issues, notFound, names: selectedNames, actionableNames };
}

function mplMetadataHasSharedSelection(names, sharedInfo) {
    const selected = new Set(names.map(mplMetadataNameKey));
    return names.some(name => {
        const group = sharedInfo[mplMetadataNameKey(name)] || [];
        return new Set([name, ...group].map(mplMetadataNameKey).filter(key => selected.has(key))).size > 1;
    });
}

function mplMetadataGraphNodes(origin) {
    const nodes = (app?.graph?._nodes || []).filter(node => node?.type === NODE_NAME || node?.constructor?.type === NODE_NAME);
    return [...new Set([origin, ...nodes])];
}

async function mplRunMetadataQueue(names, settings, state, onProgress, metadata = null, fieldStates = {}) {
    const results = [];
    state.running = true;
    state.pauseResult = null;
    let stopped = false;
    let completed = 0;
    try {
        const runOne = async (name) => {
            if (state.cancelRequested || stopped) return;
            onProgress({ current: name, completed, total: names.length });
            let result;
            let requestedTypes = mplMetadataRequestedTypes(name, settings, metadata, fieldStates);
            if (!requestedTypes.length && mplMetadataRecNeeded(name, settings, metadata)) requestedTypes = ["rec"];
            if (!requestedTypes.length) { completed++; return; }
            try {
                const response = await api.fetchApi("/malora/lora/fetch_metadata", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        lora_name: name,
                        options: {
                            ...Object.fromEntries(["txt", "json", "image"].map(type => [`download_${type}`, requestedTypes.includes(type)])),
                            download_rec: settings.download_rec !== false,
                        },
                        save_path_mode: settings.save_path,
                        overwrite: settings.overwrite === true,
                        force_refresh: settings.force_refresh === true,
                        ...(settings.update_existing === true ? { update_existing: true } : {}),
                    }),
                });
                result = await response.json();
                if (!response.ok || !["success", "skipped", "checked", "empty", "not_found", "partial", "error"].includes(result?.status)) {
                    result = { ...result, status: "error", message: result?.message || `${mplT("请求失败")} (${response.status})` };
                }
            } catch (error) {
                result = { status: "error", message: error.message || String(error) };
            }
            const confirmedEmpty = !result.saved?.length && requestedTypes.every(type => result.field_states?.[type] ? ["unavailable", "unresolved", "unsupported"].includes(result.field_states[type].state) : result.unavailable?.includes(type));
            const sourceNotFound = !result.saved?.length && requestedTypes.every(type => result.field_states?.[type]?.state === "not_found");
            let status = result.status;
            if (["success", "skipped", "empty"].includes(status)) {
                if (sourceNotFound) status = "not_found";
                else if (confirmedEmpty || status === "empty") status = "checked";
            }
            const entry = { ...result, status, name, requested_types: requestedTypes };
            results.push(entry);
            completed++;
            onProgress({ current: name, completed, total: names.length, result: entry });
            if (entry.stop_queue) {
                state.pauseResult = entry;
                stopped = true;
            }
        };
        // 并发抓取（每条独立请求），并发上限 3
        let cursor = 0;
        const worker = async () => {
            while (!state.cancelRequested && !stopped && cursor < names.length) {
                const name = names[cursor++];
                await runOne(name);
            }
        };
        await Promise.all(Array.from({ length: Math.min(3, names.length) }, () => worker()));
        // 队列跑完，把抓到新预览的 LoRA 在画廊那边也刷新一遍
        mplNotifyPreviewUpdated(names);
        return results;
    } finally {
        state.running = false;
    }
}

/** 与「添加 Lora」弹窗相同的目录树（用于检测范围导航） */
function buildMplFolderTree(allFiles) {
    const folderTree = {};
    const rootFiles = [];
    (allFiles || []).forEach(file => {
        const parts = file.split(/[/\\]/);
        if (parts.length === 1) {
            rootFiles.push(file);
        } else {
            let current = folderTree;
            for (let i = 0; i < parts.length - 1; i++) {
                const folderName = parts[i];
                if (!current[folderName]) {
                    current[folderName] = { files: [], folders: {} };
                }
                if (i === parts.length - 2) {
                    current[folderName].files.push(file);
                } else {
                    if (!current[folderName].folders) {
                        current[folderName].folders = {};
                    }
                    current = current[folderName].folders;
                }
            }
        }
    });
    return { folderTree, rootFiles };
}

function mplGetSubfolderNames(folderTree, pathParts) {
    let map = folderTree;
    for (const p of pathParts) {
        if (!map[p] || !map[p].folders) return [];
        map = map[p].folders;
    }
    return Object.keys(map).sort();
}

app.registerExtension({
    name: "MA.Power.Lora",
    setup() {
        void mplThumbsHydrate();   // 跨刷新的缩略图缓存，越早恢复越好
        let timer = 0;
        const schedule = () => {
            if (timer) return;
            timer = setTimeout(() => {
                timer = 0;
                mplMountTopbarButton();
            }, 0);
        };
        const observer = new MutationObserver(schedule);
        observer.observe(document.body, { childList: true, subtree: true });
        schedule();
        // （已撤销）刷新/加载工作流后自动重放历史修复：会让别人的工作流一打开就被静默改值，用户要求去掉
        // 空闲预热「添加/替换 LoRA」弹窗的缩略图：弹窗本身建卡片很快，
        // 冷启动慢在后端第一次现场生成缩略图。这里在页面空闲时提前塞进内存缓存，
        // 用户点开弹窗时直接命中，和画廊的热启动一样快。
        setTimeout(() => {
            const warm = async () => {
                try {
                    const resp = await api.fetchApi("/models/loras");
                    const list = await resp.json();
                    if (!Array.isArray(list) || !list.length) return;
                    // 优先预热用户当前在用的 krea2 目录，再补其他目录，最多 80 张
                    const preferred = list.filter(n => /^krea2[\/\\]/i.test(n));
                    const names = preferred.concat(list.filter(n => !/^krea2[\/\\]/i.test(n))).slice(0, 80);
                    if (names.length) await mplLoadThumbs(names, MPL_THUMB_WIDTH, "lora");
                } catch (e) { /* 预热失败不影响功能 */ }
            };
            if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(warm, { timeout: 8000 });
            else warm();
        }, 4500);
    },
    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData.name === NODE_NAME) {
            const MPL_MIN_W = 640; //设置强力lora加载器节点的最小宽高（双栏：左预设/收藏 + 右列表）
            const MPL_MIN_H = 350;

            // 覆盖 computeSize：强制最小尺寸（ComfyUI 前端会调用此方法）
            const origComputeSize = nodeType.prototype.computeSize;
            nodeType.prototype.computeSize = function() {
                const result = origComputeSize ? origComputeSize.apply(this, arguments) : (this.size || [MPL_MIN_W, MPL_MIN_H]);
                // 根据 layoutSettings 计算动态最小宽度
                // 箭头模式控件约 80px，滑条模式约 sliderWidth + 46px
                // 额外加 20px padding 确保按钮完全显示
                let dynMinW = MPL_MIN_W + 20;
                if (this.layoutSettings && this.layoutSettings.weightStyle === "slider") {
                    const sw = this.layoutSettings.sliderWidth ?? 110;
                    const sv = this.layoutSettings.showWeightValue !== false ? 46 : 0;
                    dynMinW = Math.max(MPL_MIN_W + 20, MPL_MIN_W + 20 + Math.max(0, sw + sv - 60));
                }
                // 关键：必须把当前尺寸也算进去。ComfyUI 在点击/应用预设后会重算尺寸并重设节点，
                // 只取 min(计算值, 下限) 会把用户已经拉宽的节点打回下限宽度，侧栏占比骤增、列表被挤没。
                const curW = Array.isArray(this.size) ? (Number(this.size[0]) || 0) : 0;
                const curH = Array.isArray(this.size) ? (Number(this.size[1]) || 0) : 0;
                const w = Math.max(curW, Array.isArray(result) ? result[0] : MPL_MIN_W, dynMinW);
                const h = Math.max(curH, Array.isArray(result) ? result[1] : MPL_MIN_H, MPL_MIN_H);
                return [w, h];
            };

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                const r = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;
                
                if (!this.loraData) {
                    this.loraData = { folders: [], loras: [] };
                }
                if (!this.loraData.loras) this.loraData.loras = [];
                if (!this.loraData.folders) this.loraData.folders = [];

                if (!this.widgets) this.widgets = [];
                let stackWidget = this.widgets.find(w => w.name === "lora_stack");
                if (!stackWidget) {
                    stackWidget = this.addWidget("text", "lora_stack", "[]", () => {}, {});
                }
                // 完全隐藏widget（参考zml代码的方式）
                stackWidget.hidden = true;
                stackWidget.computeSize = () => [0, 0];
                // 移除 lora_stack 的输入端口（防止用户误连接）
                const stackInputIdx = this.inputs?.findIndex(i => i.name === "lora_stack");
                if (stackInputIdx >= 0) {
                    this.removeInput(stackInputIdx);
                }

                // INT8 模式占位（向后兼容）：ComfyUI 官方已在 model_patcher.py 提供 INT8 等量化
                // 权重的 LoRA 支持，不再需要自定义模式。此处仅保留同名 widget 占位，避免旧工作流
                // 的 widgets_values 索引错位；其值固定为 "none"，本节点完全忽略。
                let int8ModeWidget = this.widgets.find(w => w.name === "int8_mode");
                if (!int8ModeWidget) {
                    int8ModeWidget = this.addWidget("text", "int8_mode", "none", () => {}, {});
                }
                int8ModeWidget.hidden = true;
                int8ModeWidget.computeSize = () => [0, 0];
                int8ModeWidget.value = "none"; // 强制覆盖任何旧值
                this._int8ModeWidget = int8ModeWidget;

                // SDNQ 模式设置（隐藏的 widget）
                let sdnqModeWidget = this.widgets.find(w => w.name === "sdnq_mode");
                if (!sdnqModeWidget) {
                    sdnqModeWidget = this.addWidget("text", "sdnq_mode", "none", () => {}, {});
                }
                sdnqModeWidget.hidden = true;
                sdnqModeWidget.computeSize = () => [0, 0];
                this._sdnqModeWidget = sdnqModeWidget;

                // 自适应模式设置（隐藏的 widget）
                let adaptiveModeWidget = this.widgets.find(w => w.name === "adaptive_mode");
                if (!adaptiveModeWidget) {
                    adaptiveModeWidget = this.addWidget("text", "adaptive_mode", "false", () => {}, {});
                }
                adaptiveModeWidget.hidden = true;
                adaptiveModeWidget.computeSize = () => [0, 0];
                this._adaptiveModeWidget = adaptiveModeWidget;

                // Klein 模式设置（隐藏的 widget）
                let kleinModeWidget = this.widgets.find(w => w.name === "klein_mode");
                if (!kleinModeWidget) {
                    kleinModeWidget = this.addWidget("text", "klein_mode", "auto", () => {}, {});
                }
                kleinModeWidget.hidden = true;
                kleinModeWidget.computeSize = () => [0, 0];
                this._kleinModeWidget = kleinModeWidget;

                // Anima 2.9B 模式设置（隐藏的 widget）：none 关闭 / auto 自动检测 40 层 Anima / anima 强制 28→40 层转换
                let animaModeWidget = this.widgets.find(w => w.name === "anima_mode");
                if (!animaModeWidget) {
                    animaModeWidget = this.addWidget("text", "anima_mode", "none", () => {}, {});
                }
                animaModeWidget.hidden = true;
                animaModeWidget.computeSize = () => [0, 0];
                this._animaModeWidget = animaModeWidget;

                // 初始化 SDNQ 模式（从属性中读取）
                if (this.sdnqMode === undefined) {
                    this.sdnqMode = this.properties["sdnq_mode"] || "none";
                }
                // 初始化自适应模式（从属性中读取）
                // 注意：不能用 `if (!this.adaptiveMode)`，否则 false 会被当作“未初始化”
                if (this.adaptiveMode === undefined) {
                    this.adaptiveMode = this.properties["adaptive_mode"] === true || this.properties["adaptive_mode"] === "true";
                }

                // 初始化 Klein 模式（从属性中读取）
                if (this.kleinMode === undefined) {
                    this.kleinMode = this.properties["klein_mode"] || "auto";
                }

                // 初始化 Anima 2.9B 模式（从属性中读取）
                if (this.animaMode === undefined) {
                    this.animaMode = this.properties["anima_mode"] || "none";
                }

                // 初始化布局设置（权重控件样式等）
                if (!this.layoutSettings) {
                    const saved = this.properties["layout_settings"];
                    const defaults = {
                        weightStyle: "slider",
                        sliderStep: 0.05,
                        sliderMin: -2,
                        sliderMax: 2,
                        sliderWidth: 110,
                        showWeightValue: true,
                        snapToZero: true,
                        hideClip: true,
                        hideRecWeight: false,   // 本机补丁：恢复1.0.6默认显示推荐权重列（上游1.0.15默认true隐藏）
                    };
                    this.layoutSettings = (saved && typeof saved === "object")
                        ? Object.assign({}, defaults, saved)
                        : defaults;
                }

                // 初始化颜色设置（选中态颜色）
                if (!this.colorSettings) {
                    const savedColors = this.properties["color_settings"];
                    const colorDefaults = { selectBg: "#2b3b5e", selectBar: "#6c8cff", selectText: "#eef1ff" };
                    this.colorSettings = (savedColors && typeof savedColors === "object")
                        ? Object.assign({}, colorDefaults, savedColors)
                        : colorDefaults;
                }

                // 初始化文件夹全局默认颜色（外卡片背景 / 里标题栏 / 左侧色条）
                if (!this.folderColorSettings) {
                    const savedFolderColors = this.properties["folder_color_settings"];
                    const folderColorDefaults = { outer: "", inner: "", bar: "", ignore: "", normal: "", loaded: "" };
                    this.folderColorSettings = (savedFolderColors && typeof savedFolderColors === "object")
                        ? Object.assign({}, folderColorDefaults, savedFolderColors)
                        : folderColorDefaults;
                }

                this._stackWidget = stackWidget;

                // 根据 layoutSettings 计算最小宽度（滑条模式需要更宽）
                // 额外加 20px padding 确保按钮完全显示
                const computeMinWidth = (layout) => {
                    if (layout && layout.weightStyle === "slider") {
                        const sw = layout.sliderWidth ?? 110;
                        const sv = layout.showWeightValue !== false ? 46 : 0;
                        return Math.max(MPL_MIN_W + 20, MPL_MIN_W + 20 + Math.max(0, sw + sv - 60));
                    }
                    return MPL_MIN_W + 20;
                };
                const initMinW = computeMinWidth(this.layoutSettings);
                this.size = [Math.max(initMinW, MPL_MIN_W), MPL_MIN_H];
                this.minWidth = initMinW;
                this.minHeight = MPL_MIN_H;

                // onResize：用户拖拽调整时强制不小于最小尺寸
                this.onResize = function(size) {
                    if (size && size[0] !== undefined && size[1] !== undefined) {
                        const curMinW = computeMinWidth(this.layoutSettings);
                        size[0] = Math.max(size[0], curMinW);
                        size[1] = Math.max(size[1], MPL_MIN_H);
                        // ComfyUI 新版按 (widget.width ?? node.width) 给 DOM 覆盖层算宽度：
                        // 一旦显式给 widget.width 赋值，界面就锁死在该宽度、不再跟随节点，
                        // 表现为节点被拉宽后界面仍停在旧宽度、名字和权重被挤没。
                        // 保持 null，让前端始终用 node.width 自动铺满。
                        if (this._mplDomWidget) {
                            this._mplDomWidget.width = null;
                        }
                    }
                };

                this.createDOMInterface();
                // addDOMWidget registers its resize hook after this node's
                // hook. Calling it once here keeps the DOM widget aligned
                // when a saved workflow restores a different node size.
                this._mplSyncDOMLayout?.();
                // 多时机延迟同步 + ResizeObserver：保证首次启动/刚创建工作流时 DOM widget 即正确铺开
                this._mplScheduleLayoutSync?.();
                return r;
            };

            // 🌟 1. 创建 DOM 界面（使用 addDOMWidget，自动跟随节点缩放）
            nodeType.prototype.createDOMInterface = function() {
                if(this.embeddedDiv) return;

                this.embeddedDiv = document.createElement("div");
                this.embeddedDiv.className = "mpl-embedded-container notranslate";
                this.embeddedDiv.setAttribute("translate", "no");
                
                // 🛑 核心修复：全域事件拦截 🛑
                // 必须配合 CSS 中的 pointer-events: auto 才能生效
                
                // A. 拦截滚轮 (防止缩放画布)
                this.embeddedDiv.addEventListener("wheel", (e) => { 
                    e.stopPropagation(); 
                    // 如果列表滚到底了，也不要传给画布
                }, { passive: false });

                // B. 拦截点击 (防止移动画布)
                // 注意：pointermove 和 pointerup 不能 stopPropagation，否则会阻止 document 上的滑块拖动监听器
                const stopProp = (e) => { e.stopPropagation(); };
                this.embeddedDiv.addEventListener("pointerdown", stopProp);
                this.embeddedDiv.addEventListener("mousedown", stopProp);
                this.embeddedDiv.addEventListener("click", stopProp);
                this.embeddedDiv.addEventListener("dblclick", stopProp);

                // --- 列表容器 ---
                this.listContainer = document.createElement("div");
                this.listContainer.className = "mpl-list-scroll";
                
                // 拖拽文件进入的处理
                this.listContainer.ondragover = (e) => e.preventDefault();
                this.listContainer.ondrop = (e) => {
                    e.preventDefault();
                    try {
                        const data = JSON.parse(e.dataTransfer.getData("text/plain"));
                        // 从左栏拖入：预设 → 新建文件夹；收藏 → 添加 LoRA
                        if (data && (data.kind === 'mpl-preset' || data.kind === 'mpl-favorite')) {
                            this._mplNativeDropAt = Date.now();
                            this._mplApplySidePayload(data, this._mplComputeDropTarget(e.clientX, e.clientY));
                            return;
                        }
                        // 拖到列表空白处：把该 LoRA 放到根列表末尾（保持“拖出文件夹”可用）
                        if (data && (data.type === 'sort' || data.type === 'top')) {
                            e.stopPropagation();
                            // 文件夹标题空白处拖动：按鼠标落点插到最近的卡片/行前或后
                            if (data.type === 'top' && typeof data.tok === 'string' && data.tok.startsWith('f:')) {
                                const drop = this._mplComputeTopDropTarget(e.clientX, e.clientY);
                                if (drop && drop.tok && drop.tok !== data.tok) {
                                    this._mplPlaceToken(data.tok, drop.tok, drop.after);
                                } else {
                                    const tl = this._topLayout || [];
                                    const ti = tl.indexOf(data.tok);
                                    if (ti >= 0) tl.splice(ti, 1);
                                    tl.push(data.tok);
                                }
                                this._currentTopDrag = null;
                                this.renderEmbeddedList();
                                this.updateWidget();
                                return;
                            }
                            let item = null;
                            if (data.type === 'top' && typeof data.tok === 'string' && data.tok.startsWith('l:')) {
                                const uid = data.tok.slice(2);
                                item = (this.loraData.loras || []).find(l => this._uidFor(l) === uid) || null;
                                if (!item) {
                                    for (const f of (this.loraData.folders || [])) {
                                        item = (f.loras || []).find(l => this._uidFor(l) === uid) || null;
                                        if (item) break;
                                    }
                                }
                            } else if (data.type === 'sort' && data.sourceLIdx !== undefined) {
                                if (data.sourceType === 'root') item = (this.loraData.loras || [])[data.sourceLIdx] || null;
                                else if (data.sourceType === 'folder') {
                                    const f = (this.loraData.folders || [])[data.sourceFIdx];
                                    item = f ? (f.loras || [])[data.sourceLIdx] : null;
                                }
                            }
                            if (!item) return;
                            const topDrop = this._mplComputeTopDropTarget(e.clientX, e.clientY);
                            const movedTok = "l:" + this._uidFor(item);
                            if (!(this.loraData.loras || []).includes(item)) {
                                // 从文件夹移出到根列表
                                for (const f of (this.loraData.folders || [])) {
                                    const i = (f.loras || []).indexOf(item);
                                    if (i >= 0) { f.loras.splice(i, 1); break; }
                                }
                                this.loraData.loras.push(item);
                            }
                            if (topDrop && topDrop.tok && topDrop.tok !== movedTok) {
                                this._mplPlaceToken(movedTok, topDrop.tok, topDrop.after);
                            } else {
                                const tl = this._topLayout || [];
                                const i = tl.indexOf(movedTok);
                                if (i >= 0) tl.splice(i, 1);
                                tl.push(movedTok);
                            }
                            this._currentTopDrag = null;
                            this._currentSortDrag = null;
                            this.renderEmbeddedList();
                            this.updateWidget();
                            return;
                        }
                        if (data.type === 'folder') {
                            // 检查索引有效性
                            if (data.fIdx >= 0 && data.fIdx < this.loraData.folders.length) {
                            const srcFolder = this.loraData.folders[data.fIdx];
                                if (data.lIdx >= 0 && data.lIdx < srcFolder.loras.length) {
                                    // 深拷贝避免引用问题
                                    const loraItem = JSON.parse(JSON.stringify(srcFolder.loras[data.lIdx]));
                            srcFolder.loras.splice(data.lIdx, 1);
                            this.loraData.loras.push(loraItem);
                            this.renderEmbeddedList();
                            this.updateWidget(); 
                        }
                            }
                        }
                    } catch(err) {
                        console.error("拖拽到根列表错误:", err);
                    }
                };

                this.embeddedDiv.appendChild(this.mainSplit = document.createElement("div"));
                this.mainSplit.className = "mpl-main-split";
                this.sidebarEl = this._buildSidebar();
                this.mainSplit.appendChild(this.sidebarEl);

                this.mainPane = document.createElement("div");
                this.mainPane.className = "mpl-main-pane";
                this.mainPane.appendChild(this.listContainer);
                this.mainSplit.appendChild(this.mainPane);

                // --- Klein 模式提示 Banner（检测到 Klein 模型但未启用对应模式时显示）---
                this._kleinBannerEl = null;
                this._updateKleinBanner();

                // --- 底部按钮区 ---
                const footer = document.createElement("div");
                footer.className = "mpl-footer";
                
                const createBtn = (iconName, txt, cls, cb) => {
                    const b = document.createElement("button");
                    b.innerHTML = mplIcon(iconName, 15) + (txt ? '<span>' + txt + '</span>' : "");
                    b.className = cls; b.onclick = cb; return b;
                };
                footer.append(
                    createBtn("plus", mplT("添加"), "mpl-btn-add", () => this.showAddLoraModal()),
                    createBtn("paste", "LORA串导入", "mpl-btn-lorastring", () => this.showLoraStringModal()),
                    createBtn("folderPlus", mplT("空预设"), "mpl-btn-preset", () => this.addFolder()),
                    createBtn("download", mplT("信息下载"), "mpl-btn-metadata", () => this.showBatchMetadataModal()),
                    createBtn("refresh", "一键补全", "mpl-btn-metadata", () => this.fetchAllLoraMetadata()),
                    createBtn("palette", mplT("颜色"), "mpl-btn-icon", () => this.showColorPresetModal()),
                    createBtn("settings", mplT("设置"), "mpl-btn-icon", () => this.showSettingsModal())
                );
                this.mainPane.appendChild(footer);

                // 使用 addDOMWidget 将 UI 添加到节点内部，自动跟随节点缩放
                this._mplDomWidget = this.addDOMWidget("mpl_ui", "div", this.embeddedDiv, {
                    serialize: false,
                    hideOnZoom: false,
                });

                this.injectStyles();
                this.renderEmbeddedList();
                this.updateWidget(); 
                this._mplInstallLayoutGuard();
            };

            nodeType.prototype._mplSyncDOMLayout = function() {
                if (!this.embeddedDiv) return;
                this.embeddedDiv.style.width = "100%";
                this.embeddedDiv.style.maxWidth = "none";
                this.embeddedDiv.style.boxSizing = "border-box";
                // 关键：不要钉死 widget.width。前端用 (widget.width ?? node.width)，
                // 有值就锁死、界面无法跟随节点拉宽；置空才能始终按节点宽度铺满。
                if (this._mplDomWidget) {
                    this._mplDomWidget.width = null;
                }
                // The frontend positions DOM widgets from node.size during
                // the resize callback; saved workflows do not always invoke
                // that callback after configure().
                if (this._mplDomWidget?.options?.afterResize) {
                    this._mplDomWidget.options.afterResize.call(this._mplDomWidget, this);
                }
                this.onResize?.(this.size);
                this.setDirtyCanvas?.(true, true);
                this._mplApplyNarrowMode();
            };

            nodeType.prototype._mplGuardLayout = function() {
                // 折叠状态下不参与布局纠正：折叠的节点既不显示也无需铺开，
                // 这里继续跑只会白白触发 setSize/setDirtyCanvas
                if (!this.embeddedDiv || this._mplGuardBusy || this.flags?.collapsed) return;
                this._mplGuardBusy = true;
                try {
                    const minW = this.minWidth || (MPL_MIN_W + 20);
                    let changed = false;
                    const sw = Number(this.size?.[0]);
                    const sh = Number(this.size?.[1]);
                    if (Number.isFinite(sw) && sw > 0 && sw < minW - 0.5) {
                        const h = Math.max(Number.isFinite(sh) ? sh : 0, MPL_MIN_H);
                        this.size[0] = minW;
                        this.size[1] = h;
                        try { this.setSize?.([minW, h]); } catch (e) {}
                        changed = true;
                    }
                    const w = this._mplDomWidget;
                    // 只有“确实被外部写入了宽度、且宽度和节点宽度差得较多”才重绘，
                    // 否则每次扫描都 setDirtyCanvas，等于整个画布反复重画
                    if (w && w.width != null) {
                        const prevW = Number(w.width);
                        // 前端读的是 width 属性本身：能删就删（回到 node.width），删不掉才置空
                        if (Object.prototype.hasOwnProperty.call(w, "width")) {
                            try { delete w.width; } catch (e) { w.width = null; }
                        } else {
                            w.width = null;
                        }
                        if (!Number.isFinite(prevW) || !Number.isFinite(sw) || Math.abs(prevW - sw) > 2) changed = true;
                    }
                    if (changed) this.setDirtyCanvas?.(true, true);
                    this._mplApplyNarrowMode();
                } finally {
                    this._mplGuardBusy = false;
                }
            };

            nodeType.prototype._mplApplyNarrowMode = function() {
                if (!this.embeddedDiv) return;
                const w = this.embeddedDiv.clientWidth || 0;
                if (!w) return;
                const cls = this.embeddedDiv.classList;
                const narrow = w < 520;
                const tiny = w < 340;
                if (narrow !== cls.contains("mpl-narrow")) cls.toggle("mpl-narrow", narrow);
                if (tiny !== cls.contains("mpl-tiny")) cls.toggle("mpl-tiny", tiny);
            };

            nodeType.prototype._mplInstallLayoutGuard = function() {
                if (this._mplGuardInstalled) return;
                this._mplGuardInstalled = true;
                // 不再用 600ms setInterval：那会让每个节点在后台永久跑一条定时器，
                // 每次都判布局/可能 setDirtyCanvas，是拖动画布卡顿的主要来源。
                // 现在完全事件驱动：onResize、onConfigure、_mplScheduleLayoutSync 的延迟同步，
                // 以及文件末尾的全局 pointerup 扫描（节流 200ms）都会调 _mplGuardLayout。
            };

            // 多次延迟同步，确保「今天第一次启动」时 DOM widget 也能正确铺开（无需手动刷新）
            nodeType.prototype._mplScheduleLayoutSync = function() {
                if (this._mplLayoutSyncTimers) {
                    this._mplLayoutSyncTimers.forEach(t => clearTimeout(t));
                }
                this._mplLayoutSyncTimers = [];
                const run = () => {
                    try { this._mplSyncDOMLayout(); } catch (e) {}
                    try { this._mplRefreshStatusBar(); } catch (e) {}
                };
                [0, 50, 150, 350, 800].forEach(ms => {
                    this._mplLayoutSyncTimers.push(setTimeout(run, ms));
                });
                // ResizeObserver：浏览器首帧布局后若节点宽度已知但 DOM widget 宽度为 0，自动纠正
                if (!this._mplResizeObserver && typeof ResizeObserver !== "undefined" && this.embeddedDiv) {
                    try {
                        this._mplResizeObserver = new ResizeObserver((entries) => {
                            if (!this.size?.[0]) return;
                            if (this.flags?.collapsed) return;
                            // 读 contentRect 取整，并且宽度没实际变化（≤1px）就直接返回：
                            // 以前只要回调就 setDirtyCanvas，等于持续把整张画布重画
                            const rectW = entries?.[0]?.contentRect ? Math.round(entries[0].contentRect.width) : 0;
                            if (rectW <= 0) return;
                            if (this._mplLastObservedWidth && Math.abs(rectW - this._mplLastObservedWidth) <= 1) return;
                            this._mplLastObservedWidth = rectW;
                            // 前端按 (widget.width ?? node.width) 算界面宽度。只要 widget.width
                            // 有值，界面就被锁死、无法跟随节点；这里把它清空，确保界面
                            // 永远按 node.width 铺满。若曾经被外部写入，也会被这里纠正。
                            if (this._mplDomWidget && this._mplDomWidget.width != null) {
                                this._mplDomWidget.width = null;
                                this.setDirtyCanvas?.(true, true);
                            }
                        });
                        this._mplResizeObserver.observe(this.embeddedDiv);
                    } catch (e) {}
                }
            };

            // 🌟 2. 使用 addDOMWidget 后，不需要手动计算位置和大小，UI会自动跟随节点缩放

            // ================= 左侧栏：预设分类 + 收藏夹 =================
            nodeType.prototype._buildSidebar = function() {
                const side = document.createElement("div");
                side.className = "mpl-sidebar";
                const mkSection = (title, onAdd, addTitle) => {
                    const sec = document.createElement("div");
                    sec.className = "mpl-side-section";
                    const head = document.createElement("div");
                    head.className = "mpl-side-head";
                    const lab = document.createElement("span");
                    lab.textContent = title;
                    const add = document.createElement("button");
                    add.type = "button";
                    add.className = "mpl-side-add";
                    add.textContent = "+";
                    add.title = addTitle;
                    add.addEventListener("pointerdown", (e) => e.stopPropagation());
                    add.onclick = (e) => { e.stopPropagation(); onAdd(); };
                    head.appendChild(lab);
                    head.appendChild(add);
                    const list = document.createElement("div");
                    list.className = "mpl-side-list";
                    sec.appendChild(head);
                    sec.appendChild(list);
                    return { sec, list };
                };
                const presets = mkSection(mplT("预设分类"), () => this._mplNewPresetCategory(), "新建预设分类");
                const favors = mkSection(mplT("LORA收藏夹"), () => this._mplNewFavoriteCollection(), "新建收藏夹");
                presets.sec.classList.add("mpl-side-section-presets");
                favors.sec.classList.add("mpl-side-section-favors");
                presets.list.addEventListener("dragover", (e) => e.preventDefault());
                presets.list.addEventListener("drop", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this._mplDropFolderAsPreset(e, "");
                });
                favors.list.addEventListener("dragover", (e) => e.preventDefault());
                favors.list.addEventListener("drop", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this._mplDropLoraLoose(e);
                });
                side.appendChild(presets.sec);
                side.appendChild(favors.sec);
                this._presetListEl = presets.list;
                this._favListEl = favors.list;
                void mplLoadSidebar().then(() => mplRefreshAllSidebars());
                return side;
            };

            nodeType.prototype._mplSideGroup = function(opts) {
                const { label, count, key, defaultOpen, onDrop, onContext } = opts;
                const open = MPL_SIDE_OPEN;
                const isOpen = open[key] !== undefined ? open[key] : !!defaultOpen;
                const row = document.createElement("div");
                row.className = "mpl-side-group";
                const caret = document.createElement("span");
                caret.className = "mpl-side-caret";
                caret.textContent = isOpen ? "▾" : "▸";
                const name = document.createElement("span");
                name.className = "mpl-side-name";
                name.textContent = label;
                name.title = label;
                const badge = document.createElement("span");
                badge.className = "mpl-side-count";
                badge.textContent = String(count);
                row.append(caret, name, badge);
                row.onclick = (e) => {
                    e.stopPropagation();
                    open[key] = !isOpen;
                    mplSaveSideOpen(open);
                    mplRefreshAllSidebars();
                };
                if (onContext) {
                    row.oncontextmenu = (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onContext(e);
                    };
                }
                const wrap = document.createElement("div");
                wrap.className = "mpl-side-group-wrap";
                if (opts.groupKey) wrap.dataset.mplGroup = opts.groupKey;
                wrap.appendChild(row);
                if (isOpen && opts.items && opts.items.length) {
                    const box = document.createElement("div");
                    box.className = "mpl-side-items";
                    opts.items.forEach(it => box.appendChild(this._mplSideItem(it)));
                    wrap.appendChild(box);
                }
                if (onDrop) {
                    // 整个分组（含展开的条目区域）都是投放目标
                    wrap.addEventListener("dragover", (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        row.classList.add("mpl-side-drop");
                    });
                    wrap.addEventListener("dragleave", (e) => {
                        if (wrap.contains(e.relatedTarget)) return;
                        row.classList.remove("mpl-side-drop");
                    });
                    wrap.addEventListener("drop", (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        row.classList.remove("mpl-side-drop");
                        onDrop(e);
                    });
                }
                return wrap;
            };

            nodeType.prototype._mplSideItem = function(it) {
                const el = document.createElement("div");
                el.className = "mpl-side-item";
                el.textContent = it.label;
                el.title = it.title || it.label;
                if (it.kind) {
                    el.dataset.mplKind = it.kind;
                    el.dataset.mplName = (it.payload && it.payload.name) || "";
                }
                // 左栏条目统一用指针拖拽（节点 DOM 里原生 HTML5 拖拽不稳定）
                this._mplBindSideItemPointerDrag(el, it);
                if (it.onClick) {
                    el.onclick = (e) => {
                        e.stopPropagation();
                        if (Date.now() < (this._mplSideClickBlock || 0)) return;
                        it.onClick();
                    };
                }
                if (it.onContext) {
                    el.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); it.onContext(e); };
                }
                return el;
            };

            nodeType.prototype._renderSidebar = function() {
                if (!this._presetListEl || !this._favListEl) return;
                const st = MPL_SIDEBAR;

                // ---------- 预设 ----------
                this._presetListEl.innerHTML = "";
                const allPresetNames = Object.keys(st.presets);
                // 按全局保存的顺序排列，未记录的预设排在后面
                const presetNames = [];
                (st.preset_order || []).forEach(n => { if (allPresetNames.includes(n)) presetNames.push(n); });
                allPresetNames.forEach(n => { if (!presetNames.includes(n)) presetNames.push(n); });
                const catSet = new Set(st.categories);
                const groups = st.categories.map(c => ({ name: c, items: [] }));
                const byName = new Map(groups.map(g => [g.name, g]));
                const uncat = [];
                presetNames.forEach(n => {
                    const c = st.assignments[n];
                    if (c && byName.has(c)) byName.get(c).items.push(n);
                    else uncat.push(n);
                });
                const presetItem = (n) => ({
                    label: n,
                    title: n + "（拖到右侧可生成文件夹，单击直接放入节点）",
                    kind: "preset",
                    payload: { kind: "mpl-preset", name: n },
                    onClick: () => this._mplApplyPreset(n),
                    onContext: (e) => this._mplPresetMenu(n, e.clientX, e.clientY),
                });
                this._presetListEl.appendChild(this._mplSideGroup({
                    label: "全部分类", count: presetNames.length, key: "preset:all", defaultOpen: false, groupKey: "all:presets",
                    items: presetNames.map(presetItem),
                }));
                const dropIntoCategory = (category) => (e) => this._mplDropFolderAsPreset(e, category);
                groups.forEach(g => {
                    this._presetListEl.appendChild(this._mplSideGroup({
                        label: g.name, count: g.items.length, key: "preset:cat:" + g.name, defaultOpen: true, groupKey: "cat:" + g.name,
                        items: g.items.map(presetItem),
                        onDrop: dropIntoCategory(g.name),
                        onContext: (e) => this._mplCategoryMenu(e, g.name, true),
                    }));
                });
                this._presetListEl.appendChild(this._mplSideGroup({
                    label: "未分类", count: uncat.length, key: "preset:uncat", defaultOpen: true, groupKey: "cat:",
                    items: uncat.map(presetItem),
                    onDrop: dropIntoCategory(""),
                }));

                // ---------- 收藏夹 ----------
                this._favListEl.innerHTML = "";
                const allItems = [];
                const seen = new Set();
                st.favorites.forEach(c => (c.items || []).forEach(n => {
                    if (!seen.has(n)) { seen.add(n); allItems.push({ n, c: c.name }); }
                }));
                const favItem = (n, cname) => ({
                    label: n.replace(/^.*[\\/]/, ""),
                    title: n + (cname ? "（" + cname + "）" : ""),
                    kind: "favorite",
                    payload: { kind: "mpl-favorite", name: n },
                    onClick: () => this._mplAddLoraByName(n),
                    onContext: cname ? () => this._mplRemoveFavorite(n, cname) : null,
                });
                this._favListEl.appendChild(this._mplSideGroup({
                    label: "全部收藏夹", count: allItems.length, key: "fav:all", defaultOpen: false, groupKey: "all:fav",
                    items: allItems.map(x => favItem(x.n, "")),
                }));
                st.favorites.forEach(c => {
                    this._favListEl.appendChild(this._mplSideGroup({
                        label: c.name, count: (c.items || []).length, key: "fav:col:" + c.name, defaultOpen: true, groupKey: "fav:" + c.name,
                        items: (c.items || []).map(n => favItem(n, c.name)),
                        onDrop: (e) => this._mplDropLoraIntoFavorite(e, c.name),
                        onContext: (e) => this._mplFavoriteMenu(e, c.name),
                    }));
                });
            };

            // 计算左栏条目拖到右侧列表时的落点：行内按上下半区精确插入，文件夹处并入该组
            nodeType.prototype._mplComputeDropTarget = function(x, y) {
                const el = document.elementFromPoint(x, y);
                if (!el || !el.closest(".mpl-list-scroll")) return null;
                const rowEl = el.closest(".mpl-lora-row");
                const folderEl = el.closest(".mpl-folder-row");
                if (rowEl) {
                    if (folderEl) {
                        const fIdx = parseInt(folderEl.dataset.fidx, 10);
                        const folder = (this.loraData.folders || [])[fIdx];
                        if (!folder) return null;
                        const rows = Array.from(folderEl.querySelectorAll(":scope > .mpl-lora-row"));
                        const lIdx = rows.indexOf(rowEl);
                        const r = rowEl.getBoundingClientRect();
                        return { kind: "folder", fIdx, lIdx: lIdx < 0 ? (folder.loras || []).length : lIdx, after: y > r.top + r.height / 2, token: "f:" + this._uidFor(folder) };
                    }
                    // 根行按 _topLayout 的 l: 顺序渲染，DOM 下标直接对应 token
                    const rows = Array.from(this.listContainer.querySelectorAll(":scope > .mpl-lora-row"));
                    const idx = rows.indexOf(rowEl);
                    const lTokens = (this._topLayout || []).filter(t => String(t).startsWith("l:"));
                    const token = idx >= 0 ? lTokens[idx] : null;
                    const r = rowEl.getBoundingClientRect();
                    return { kind: "root", idx: idx < 0 ? 0 : idx, after: y > r.top + r.height / 2, token: token || null };
                }
                if (folderEl) {
                    // 落在文件夹头部或组内空白：并入该文件夹末尾
                    const fIdx = parseInt(folderEl.dataset.fidx, 10);
                    const folder = (this.loraData.folders || [])[fIdx];
                    if (!folder) return null;
                    return { kind: "folder", fIdx, lIdx: (folder.loras || []).length, after: false, token: "f:" + this._uidFor(folder) };
                }
                return { kind: "end" };
            };

            // 顶层元素（文件夹卡片/散装行）对应的 _topLayout token
            nodeType.prototype._mplTopTokenForEl = function(el) {
                if (!el) return null;
                if (el.classList.contains("mpl-folder-row")) {
                    const f = (this.loraData.folders || [])[parseInt(el.dataset.fidx, 10)];
                    return f ? "f:" + this._uidFor(f) : null;
                }
                if (el.classList.contains("mpl-lora-row") && this.listContainer && el.parentElement === this.listContainer) {
                    const rows = Array.from(this.listContainer.querySelectorAll(":scope > .mpl-lora-row"));
                    const lTokens = (this._topLayout || []).filter(t => String(t).startsWith("l:"));
                    const idx = rows.indexOf(el);
                    return idx >= 0 && lTokens[idx] ? lTokens[idx] : null;
                }
                return null;
            };

            // 计算顶层排序落点：鼠标压在某卡片/行上按其上下半区，压在空隙则按最近卡片的边界
            nodeType.prototype._mplComputeTopDropTarget = function(x, y) {
                const el = document.elementFromPoint(x, y);
                if (!el || !el.closest(".mpl-list-scroll")) return null;
                const folderEl = el.closest(".mpl-folder-row");
                if (folderEl) {
                    const tok = this._mplTopTokenForEl(folderEl);
                    if (tok) {
                        const r = folderEl.getBoundingClientRect();
                        return { tok, after: y > r.top + r.height / 2 };
                    }
                }
                const rowEl = el.closest(".mpl-lora-row");
                if (rowEl && rowEl.parentElement === this.listContainer) {
                    const tok = this._mplTopTokenForEl(rowEl);
                    if (tok) {
                        const r = rowEl.getBoundingClientRect();
                        return { tok, after: y > r.top + r.height / 2 };
                    }
                }
                // 落在群组之间的空隙：找最近的上/下元素，插到它们之间
                const kids = Array.from(this.listContainer.children).filter(k =>
                    k.classList.contains("mpl-folder-row") || k.classList.contains("mpl-lora-row"));
                for (const k of kids) {
                    const r = k.getBoundingClientRect();
                    if (y < r.top) {
                        const tok = this._mplTopTokenForEl(k);
                        if (tok) return { tok, after: false };
                    } else if (y <= r.bottom) {
                        const tok = this._mplTopTokenForEl(k);
                        if (tok) return { tok, after: y > r.top + r.height / 2 };
                    }
                }
                return null;
            };

            // 文件夹头部上下边缘：拖 LoRA 时插到该文件夹前/后；中间仍拖入文件夹
            nodeType.prototype._mplFolderHeaderDropEdge = function(fDiv, y) {
                const header = fDiv?.querySelector(":scope > .mpl-folder-header");
                const r = (header || fDiv)?.getBoundingClientRect();
                if (!r) return "";
                const band = Math.min(14, Math.max(8, r.height * 0.35));
                if (y <= r.top + band) return "before";
                if (y >= r.bottom - band) return "after";
                return "";
            };

            nodeType.prototype._mplApplySidePayload = function(payload, drop) {
                if (!payload) return;
                if (payload.kind === "mpl-preset") this._mplApplyPreset(payload.name, drop);
                else if (payload.kind === "mpl-favorite") this._mplAddLoraByName(payload.name, drop);
            };

            // 指针拖拽兜底：不依赖浏览器原生 dragstart/drop，拖到右侧列表或左栏分组都能识别
            nodeType.prototype._mplSideReorder = function(it, intent) {
                const name = it.payload.name;
                if (!intent || !intent.name || intent.name === name) return;
                if (it.kind === "favorite") {
                    const src = MPL_SIDEBAR.favorites.find(c => (c.items || []).includes(name));
                    const tgt = MPL_SIDEBAR.favorites.find(c => (c.items || []).includes(intent.name));
                    if (!src || !tgt) return;
                    src.items = src.items.filter(x => x !== name);
                    const idx = tgt.items.indexOf(intent.name);
                    tgt.items.splice(intent.after ? idx + 1 : idx, 0, name);
                    mplSaveFavorites().then(() => mplRefreshAllSidebars());
                } else if (it.kind === "preset") {
                    const all = Object.keys(MPL_SIDEBAR.presets);
                    const order = (MPL_SIDEBAR.preset_order || []).filter(n => all.includes(n));
                    all.forEach(n => { if (!order.includes(n)) order.push(n); });
                    if (!order.includes(name) || !order.includes(intent.name)) return;
                    const next = order.filter(n => n !== name);
                    const idx = next.indexOf(intent.name);
                    next.splice(intent.after ? idx + 1 : idx, 0, name);
                    MPL_SIDEBAR.preset_order = next;
                    mplSavePresetMeta().then(() => mplRefreshAllSidebars());
                }
            };

            // 指针拖拽：拖到右侧=添加/生成，拖到分类/收藏夹=归类，拖到同列表条目=排序
            nodeType.prototype._mplBindSideItemPointerDrag = function(el, it) {
                if (!it || !it.payload) return;
                el.addEventListener("pointerdown", (e) => {
                    if (e.button !== 0) return;
                    const startX = e.clientX, startY = e.clientY;
                    let ghost = null, active = false, marked = null, markedCls = null;
                    const clearMark = () => {
                        if (marked) {
                            marked.style.removeProperty("border-top");
                            marked.style.removeProperty("border-bottom");
                            marked = null;
                        }
                        if (markedCls) { markedCls.classList.remove("mpl-top-drop-active"); markedCls = null; }
                    };
                    const intentAt = (x, y) => {
                        clearMark();
                        const t = document.elementFromPoint(x, y);
                        if (!t) return null;
                        if (t.closest(".mpl-list-scroll")) {
                            // 右侧列表落点：行内画上下插入线，文件夹高亮表示并入
                            const drop = this._mplComputeDropTarget(x, y);
                            const rowEl = t.closest(".mpl-lora-row");
                            if (rowEl) {
                                const r = rowEl.getBoundingClientRect();
                                const side = y > r.top + r.height / 2 ? "border-bottom" : "border-top";
                                rowEl.style.setProperty(side, "2px solid #6c8cff", "important");
                                marked = rowEl;
                            } else {
                                const folderEl = t.closest(".mpl-folder-row");
                                if (folderEl) { folderEl.classList.add("mpl-top-drop-active"); markedCls = folderEl; }
                            }
                            return { type: "list", drop };
                        }
                        const itemEl = t.closest(".mpl-side-item");
                        if (itemEl && itemEl !== el) {
                            const r = itemEl.getBoundingClientRect();
                            const after = y > r.top + r.height / 2;
                            itemEl.style[after ? "borderBottom" : "borderTop"] = "2px solid #6c8cff";
                            marked = itemEl;
                            return {
                                type: "reorder",
                                name: itemEl.dataset.mplName,
                                kind: itemEl.dataset.mplKind,
                                after,
                            };
                        }
                        const groupRow = t.closest(".mpl-side-group");
                        const wrap = t.closest(".mpl-side-group-wrap");
                        const gkey = wrap && wrap.dataset ? wrap.dataset.mplGroup : null;
                        if (groupRow && gkey) return { type: "group", key: gkey };
                        return null;
                    };
                    const move = (ev) => {
                        if (!active) {
                            if (Math.abs(ev.clientX - startX) < 6 && Math.abs(ev.clientY - startY) < 6) return;
                            active = true;
                            ghost = document.createElement("div");
                            ghost.textContent = it.label || it.payload.name || "";
                            ghost.style.cssText = "position:fixed;z-index:10090;pointer-events:none;background:rgba(30,31,38,0.96);border:1px solid #6c8cff;color:#e8e8ee;padding:3px 8px;border-radius:6px;font-size:11px;max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 6px 18px rgba(0,0,0,0.5);";
                            document.body.appendChild(ghost);
                        }
                        ghost.style.left = (ev.clientX + 12) + "px";
                        ghost.style.top = (ev.clientY + 12) + "px";
                        intentAt(ev.clientX, ev.clientY);
                    };
                    const cleanup = () => {
                        clearMark();
                        window.removeEventListener("pointermove", move, true);
                        window.removeEventListener("pointerup", onUp, true);
                        window.removeEventListener("pointercancel", onCancel, true);
                        if (ghost) { ghost.remove(); ghost = null; }
                    };
                    const onCancel = () => cleanup();
                    const onUp = (ev) => {
                        const intent = intentAt(ev.clientX, ev.clientY);
                        cleanup();
                        if (!active) return;
                        // 拖拽后短时间内屏蔽 click，避免放手时误触“加进节点”
                        this._mplSideClickBlock = Date.now() + 350;
                        if (this._mplNativeDropAt && Date.now() - this._mplNativeDropAt < 600) return;
                        if (!intent) return;
                        if (intent.type === "list") {
                            this._mplApplySidePayload(it.payload, intent.drop);
                        } else if (intent.type === "reorder" && intent.kind === it.kind) {
                            this._mplSideReorder(it, intent);
                        } else if (intent.type === "group") {
                            const gkey = intent.key;
                            if (it.payload.kind === "mpl-preset" && gkey.startsWith("cat:")) {
                                const cat = gkey.slice(4);
                                if (cat) MPL_SIDEBAR.assignments[it.payload.name] = cat;
                                else delete MPL_SIDEBAR.assignments[it.payload.name];
                                mplSavePresetMeta().then(() => mplRefreshAllSidebars());
                            } else if (it.payload.kind === "mpl-favorite" && gkey.startsWith("fav:")) {
                                const col = MPL_SIDEBAR.favorites.find(c => c.name === gkey.slice(4));
                                if (col) {
                                    col.items = col.items || [];
                                    if (!col.items.includes(it.payload.name)) {
                                        col.items.push(it.payload.name);
                                        mplSaveFavorites().then(() => mplRefreshAllSidebars());
                                    }
                                }
                            }
                        }
                    };
                    window.addEventListener("pointermove", move, true);
                    window.addEventListener("pointerup", onUp, true);
                    window.addEventListener("pointercancel", onCancel, true);
                });
            };

            nodeType.prototype._mplSideMenu = function(x, y, items) {
                const old = document.querySelector(".mpl-ctx-menu");
                if (old) old.remove();
                const menu = document.createElement("div");
                menu.className = "mpl-ctx-menu";
                menu.style.cssText = "position:fixed;z-index:10030;background:#1e1f26;border:1px solid #3b3c46;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,0.55);padding:5px;min-width:150px;font-size:13px;color:#e8e8ee;";
                menu.style.left = x + "px";
                menu.style.top = y + "px";
                const close = () => { menu.remove(); document.removeEventListener("mousedown", onDown, true); };
                const onDown = (ev) => { if (!menu.contains(ev.target)) close(); };
                items.forEach(it => {
                    const row = document.createElement("div");
                    row.style.cssText = "padding:7px 11px;border-radius:7px;cursor:pointer;white-space:nowrap;" + (it.danger ? "color:#ef6b7d;" : "color:#d6d8e0;");
                    row.textContent = it.label;
                    row.onmouseenter = () => row.style.background = it.danger ? "rgba(239,107,125,0.14)" : "rgba(108,140,255,0.16)";
                    row.onmouseleave = () => row.style.background = "transparent";
                    row.onclick = (ev) => { ev.stopPropagation(); close(); it.fn(); };
                    menu.appendChild(row);
                });
                document.body.appendChild(menu);
                const r = menu.getBoundingClientRect();
                if (r.right > window.innerWidth) menu.style.left = (window.innerWidth - r.width - 6) + "px";
                if (r.bottom > window.innerHeight) menu.style.top = (window.innerHeight - r.height - 6) + "px";
                setTimeout(() => document.addEventListener("mousedown", onDown, true), 0);
            };

            // ---------- 预设操作 ----------
            nodeType.prototype._mplApplyPreset = function(name, drop) {
                const folders = mplPresetFolders(MPL_SIDEBAR.presets[name]);
                if (!folders.length) { void mplAlert("该预设没有可用的 LoRA"); return; }
                const added = [];
                folders.forEach(f => {
                    const copy = JSON.parse(JSON.stringify(f));
                    delete copy._uid;
                    copy.name = copy.name || name;
                    (copy.loras || []).forEach(l => { delete l._uid; l.enabled = mplLoraEnabled(l); });
                    this.loraData.folders.push(copy);
                    added.push(copy);
                });
                // 拖到列表落点时，把新文件夹按顺序插到该位置；否则保持追加到末尾
                const refTok = drop && drop.token;
                if (refTok && Array.isArray(this._topLayout) && added.length) {
                    let ref = refTok, after = !!drop.after;
                    added.forEach(f => {
                        const tok = "f:" + this._uidFor(f);
                        this._mplPlaceToken(tok, ref, after);
                        ref = tok; after = true;
                    });
                }
                this.renderEmbeddedList();
                this.updateWidget();
            };

            nodeType.prototype._mplPresetMenu = function(name, x, y) {
                this._mplSideMenu(x || 200, y || 200, [{
                    label: "重命名预设", fn: async () => {
                        const nn = await mplAsk("重命名预设", name, { message: "输入新的预设名称：" });
                        if (!nn || !nn.trim() || nn.trim() === name) return;
                        const newName = nn.trim();
                        try {
                            const resp = await api.fetchApi("/malora/lora/rename_preset", {
                                method: "POST", headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ old: name, new: newName }),
                            });
                            const rj = await resp.json();
                            if (!rj || rj.status !== "success") {
                                await mplAlert("重命名失败：" + ((rj && rj.message) || "未知错误"));
                                return;
                            }
                            await mplLoadSidebar(true);
                            mplRefreshAllSidebars();
                        } catch (e) {
                            await mplAlert("重命名失败：" + e);
                        }
                    }
                }, {
                    label: "删除预设：" + name, danger: true, fn: async () => {
                        if (!(await mplConfirm(`确定删除预设 "${name}" 吗？`, { danger: true, okText: "删除" }))) return;
                        await api.fetchApi("/malora/lora/delete_preset", {
                            method: "POST", headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ name }),
                        }).catch(() => {});
                        delete MPL_SIDEBAR.presets[name];
                        delete MPL_SIDEBAR.assignments[name];
                        await mplLoadSidebar(true);
                        mplRefreshAllSidebars();
                    }
                }]);
            };

            nodeType.prototype._mplDropFolderAsPreset = async function(e, category) {
                // 拖一个已有预设到分类：移动分类
                let presetName = "";
                try {
                    const rawPreset = e.dataTransfer.getData("text/plain");
                    if (rawPreset) {
                        const pj = JSON.parse(rawPreset);
                        if (pj && pj.kind === "mpl-preset") presetName = pj.name || "";
                    }
                } catch (_) {}
                if (presetName) {
                    if (category) MPL_SIDEBAR.assignments[presetName] = category;
                    else delete MPL_SIDEBAR.assignments[presetName];
                    mplSavePresetMeta().then(() => mplRefreshAllSidebars());
                    return;
                }

                let tok = "";
                try {
                    const raw = e.dataTransfer.getData("application/x-mpl-folder");
                    if (raw) tok = JSON.parse(raw).tok || "";
                } catch (_) {}
                if (!tok) return;
                const uid = String(tok).slice(2);
                const folder = (this.loraData.folders || []).find(f => this._uidFor(f) === uid);
                if (!folder) return;
                const def = folder.name || "预设";
                const name = await mplAsk("保存为预设", def, {
                    message: category ? `保存到分类「${category}」，预设名称：` : "预设名称：",
                });
                if (!name || !name.trim()) return;
                const content = { folders: [JSON.parse(JSON.stringify(folder))] };
                delete content.folders[0]._uid;
                (content.folders[0].loras || []).forEach(l => delete l._uid);
                api.fetchApi("/malora/lora/save_preset", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ name, content, category }),
                }).then(() => mplLoadSidebar(true)).then(() => mplRefreshAllSidebars())
                  .catch((err) => mplAlert("保存预设失败: " + err));
            };

            nodeType.prototype._mplNewPresetCategory = async function() {
                const name = await mplAsk("新建预设分类", "", { message: "给这个分类起个名字：" });
                if (!name || !name.trim()) return;
                const n = name.trim();
                if (!MPL_SIDEBAR.categories.includes(n)) MPL_SIDEBAR.categories.push(n);
                mplSavePresetMeta().then(() => mplRefreshAllSidebars());
            };

            // ===== LORA 串导入：<lora:名称:模型权重:CLIP权重> =====
            // 解析后逐行显示「名字 + M/C 两个权重」，直接加入节点。
            nodeType.prototype.showLoraStringModal = function(modalOptions) {
                const opts = modalOptions || {};
                const targetNodes = (Array.isArray(opts.targets) ? opts.targets : []).filter(
                    (n) => n && typeof n === "object");
                const old = document.querySelector(".mpl-lorastring-overlay");
                if (old) old.remove();
                MPL_CANVAS_ALIAS_CACHE = null;   // 每次打开重新扫一遍画布上的占位名别名

                const overlay = document.createElement("div");
                overlay.className = "mpl-lorastring-overlay";
                overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:10025;display:flex;align-items:center;justify-content:center;";
                const dlg = document.createElement("div");
                dlg.className = "mpl-lorastring-dialog";
                dlg.style.cssText = "background:#1e1f26;border:1px solid #3b3d49;border-radius:12px;padding:18px 20px;width:min(780px,92vw);max-height:86vh;display:flex;flex-direction:column;box-shadow:0 18px 50px rgba(0,0,0,.65);color:#e8e8ee;font-size:13px;";
                const head = document.createElement("div");
                head.textContent = "LORA 串导入（模型权重 / CLIP 权重）";
                head.style.cssText = "font-size:16px;font-weight:700;color:#f2f3f7;margin-bottom:12px;cursor:move;user-select:none;";
                const body = document.createElement("div");
                body.style.cssText = "min-height:0;display:flex;flex-direction:column;gap:10px;";

                const tip = document.createElement("div");
                tip.textContent = "整段粘贴 <lora:名称:模型权重:CLIP权重> 即可；名称会按本机 LoRA 文件自动补全路径。单击 M / C 可改权重。";
                tip.style.cssText = "color:#929ca9;font-size:12px;line-height:1.5;";
                body.appendChild(tip);

                // 拖入 / 选择带 LoRA 信息的图片或工作流 JSON，自动填成 <lora:名称:模型权重:CLIP权重>
                const drop = document.createElement("div");
                drop.className = "mpl-lorastring-drop";
                drop.style.cssText = "display:flex;align-items:center;gap:12px;padding:18px 18px;min-height:88px;box-sizing:border-box;border:2px dashed rgba(108,140,255,.55);border-radius:10px;background:#1b1d27;color:#9aa3b2;font-size:12px;line-height:1.5;cursor:pointer;transition:border-color .15s,background .15s,box-shadow .15s;";
                const dropIcon = document.createElement("span");
                dropIcon.textContent = "⇪";
                dropIcon.style.cssText = "font-size:28px;color:#8b9bff;line-height:1;";
                const dropText = document.createElement("span");
                dropText.textContent = "拖入带 LoRA 信息的图片（PNG / WebP / JPG）或工作流 .json，点这里也能选文件";
                dropText.style.cssText = "flex:1;min-width:0;font-size:14px;font-weight:700;color:#e7ebfa;line-height:1.6;letter-spacing:.2px;";
                const dropStatus = document.createElement("span");
                dropStatus.style.cssText = "color:#9aa3b2;font-size:12px;font-weight:600;white-space:nowrap;";
                drop.append(dropIcon, dropText, dropStatus);
                const fileInput = document.createElement("input");
                fileInput.type = "file";
                fileInput.multiple = true;
                fileInput.accept = ".png,.webp,.jpg,.jpeg,.json,image/png,image/webp,image/jpeg,application/json";
                fileInput.style.display = "none";
                body.append(drop, fileInput);

                const ta = document.createElement("textarea");
                ta.style.cssText = "width:100%;height:108px;resize:vertical;background:#15161c;border:1px solid #3b3d49;border-radius:8px;color:#dfe3f2;font:12px/1.6 Consolas,monospace;padding:10px;box-sizing:border-box;";
                ta.placeholder = "<lora:wlop_c1-st4000:0.40:0.40> <lora:light_c1-st2000:0.40:1.00>";
                body.appendChild(ta);

                const nameRow = document.createElement("div");
                nameRow.style.cssText = "display:flex;gap:8px;align-items:center;flex-wrap:wrap;";
                const nameLab = document.createElement("span");
                nameLab.textContent = "预设名称";
                nameLab.style.cssText = "color:#929ca9;";
                const nameInput = document.createElement("input");
                nameInput.type = "text";
                nameInput.value = "LORA串";
                nameInput.style.cssText = "flex:1;min-width:150px;background:#15161c;border:1px solid #3b3d49;border-radius:7px;color:#e8e8ee;padding:6px 9px;";
                nameRow.append(nameLab, nameInput);
                body.appendChild(nameRow);

                // 画布上有多个 MA 加载器时：选「加入节点」要加到哪一个
                let targetSel = null;
                const targetList = targetNodes.length > 1 ? targetNodes : null;
                if (targetList) {
                    const targetRow = document.createElement("div");
                    targetRow.style.cssText = "display:flex;gap:8px;align-items:center;flex-wrap:wrap;";
                    const targetLab = document.createElement("span");
                    targetLab.textContent = "添加到";
                    targetLab.style.cssText = "color:#929ca9;";
                    const sel = document.createElement("select");
                    sel.style.cssText = "flex:1;min-width:180px;background:#15161c;border:1px solid #3b3d49;border-radius:7px;color:#e8e8ee;padding:6px 9px;";
                    targetList.forEach((n, i) => {
                        const op = document.createElement("option");
                        // LiteGraph 的 pos 是 Float32Array（不是普通数组），Array.isArray 判断会落空
                        const pos = n.pos && n.pos.length >= 2 ? [Number(n.pos[0]), Number(n.pos[1])] : null;
                        const nm = String(n.title || "").trim();
                        const groups = ((n.loraData && n.loraData.folders) || []).length;
                        op.value = String(i);
                        op.textContent = "MA 加载器 #" + (n.id == null ? "?" : n.id)
                            + (nm ? "（" + nm + "）" : "")
                            + (groups ? "　已有 " + groups + " 组" : "")
                            + (pos ? "　位置 " + Math.round(pos[0]) + "," + Math.round(pos[1]) : "");
                        if (n === this) op.selected = true;
                        sel.appendChild(op);
                    });
                    // 选中的目标若还是「不入图」的临时实例，加入时会自动落到画布中央
                    sel.onchange = () => {
                        const pick = targetList[Number(sel.value)];
                        if (pick && pick.__mplEphemeral && typeof pick.updateWidget === "function"
                            && !pick.__mplEphemeralHooked) {
                            const origUpdate = pick.updateWidget.bind(pick);
                            pick.updateWidget = function(...args) {
                                const r = origUpdate(...args);
                                mplPlaceEphemeralNode(pick);
                                return r;
                            };
                            pick.__mplEphemeralHooked = true;
                        }
                    };
                    targetSel = sel;
                    targetRow.append(targetLab, sel);
                    body.appendChild(targetRow);
                }

                const countRow = document.createElement("div");
                countRow.style.cssText = "display:flex;align-items:center;gap:8px;min-height:22px;";
                const count = document.createElement("span");
                count.style.cssText = "color:#9aa3b2;font-size:12px;flex:1;min-width:0;";
                // 本机补丁：缺失 LoRA 一键抓 C站/RED站链接按钮（放在统计文字同行右侧空白处）
                const findLinksBtn = document.createElement("button");
                findLinksBtn.textContent = "🔗 查找缺失 LoRA 链接";
                findLinksBtn.title = "对本机未定位的 LoRA 自动搜索 C站/RED站，按 LoRA 分组给出链接，点开即可下载";
                findLinksBtn.style.cssText = "flex:none;padding:3px 8px;border:1px solid #4a6ca8;border-radius:5px;background:#1c2740;color:#9fc0ff;font:11px system-ui,sans-serif;cursor:pointer;white-space:nowrap;";
                findLinksBtn.style.display = "none";  // 有缺失时才显示
                countRow.appendChild(count);
                countRow.appendChild(findLinksBtn);
                body.appendChild(countRow);

                const list = document.createElement("div");
                list.style.cssText = "flex:1 1 auto;min-height:80px;max-height:38vh;overflow:auto;background:#16171d;border:1px solid #33353f;border-radius:8px;padding:6px;";
                body.appendChild(list);

                let parsed = [];
                const render = () => {
                    list.innerHTML = "";
                    parsed.forEach((it) => {
                        const row = document.createElement("div");
                        row.style.cssText = "display:flex;align-items:center;gap:8px;padding:4px 6px;border-bottom:1px solid #282a33;";
                        const chk = document.createElement("input");
                        chk.type = "checkbox"; chk.checked = it.enabled;
                        chk.addEventListener("pointerdown", e => e.stopPropagation());
                        chk.onchange = () => { it.enabled = chk.checked; };
                        const nm = document.createElement("span");
                        nm.textContent = (it.name.split(/[/\\]/).pop() || it.name).replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
                        nm.title = it._fuzzy ? `${it._rawName} → ${it.name}` : it.name;
                        nm.style.cssText = "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:" + (it._found ? (it._fuzzy ? "#f0b46e" : "#e8e8ee") : "#ef8a98") + ";";
                        const mkWeight = (label, value, key, color) => {
                            const el = document.createElement("span");
                            el.className = "mpl-lorastring-weight";
                            el.textContent = label + " " + Number(value).toFixed(2);
                            el.title = key === "clipWeight"
                                ? (mplClipFollowsWeight(it) ? "CLIP 跟随模型权重\n右键改为自定义" : "CLIP 自定义权重\n右键恢复跟随")
                                : "单击修改模型权重";
                            el.style.cssText = "color:" + color + ";min-width:60px;text-align:right;cursor:pointer;";
                            el.onclick = async () => {
                                const v = await mplEditValueAt(el, value, { label: key === "weight" ? "M" : "C" });
                                if (v === null) return;
                                if (key === "weight") {
                                    const n = parseFloat(v);
                                    if (!Number.isFinite(n)) return;
                                    it.weight = mplClampWeight(n);
                                    mplSyncClipWeight(it);
                                } else {
                                    mplSetCustomClipWeight(it, v);
                                }
                                render();
                            };
                            if (key === "clipWeight") {
                                el.oncontextmenu = (e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    mplToggleClipFollow(it);
                                    render();
                                };
                            }
                            return el;
                        };
                        row.append(chk, nm,
                            mkWeight("M", it.weight, "weight", "#9fc0ff"),
                            mkWeight("C", it.clipWeight, "clipWeight", mplClipFollowsWeight(it) ? "#c6a9ff" : "#8fe3d2"));
                        list.appendChild(row);
                    });
                    const ok = parsed.filter(x => x._found).length;
                    const miss = missingNow().length;
                    count.textContent = "解析 " + parsed.length + " · 本机 " + ok + " · 缺失 " + miss +
                        (miss ? "（未定位保留，运行时提示缺失）" : "");
                    // 有未定位的 LoRA 才显示「查找链接」按钮
                    findLinksBtn.style.display = miss > 0 ? "" : "none";
                };
                // —— 缺失链接搜索：拖入/粘贴后自动预取，点按钮直接打开 ——
                const prefetch = { key: null, running: false, done: false, promise: null, results: [] };
                const missingNow = () => parsed.filter(x => x.enabled !== false && !x._found);
                const missingKeyOf = (list) => list.map(x => (x._rawName || "") + "|" + x.name).join("\u0001");
                const searchMissingList = async (missing) => {
                    const results = [];
                    const searchOne = async (item) => {
                        const rawName = item._rawName || item.alt?.[0] || item.name;
                        // 十六进制串（E794B5… .ZjWx.safetensors）先还原成中文真名再查/再比
                        const queryName = mplHexAlias(rawName) || rawName;
                        let candidates = [];
                        try {
                            candidates = await mplSearchLoraCandidates(queryName, _mplStringImportFams);
                        } catch (e) {
                            candidates = [{ error: String(e?.message || e) }];
                        }
                        // 只查 C站/RED（其他站实测很难命中同名文件，不再自动补第 4 条）
                        // 本地近似：只有「网络完全没有候选」时才算（纯本地比对，不发请求）；
                        // 底座/CLIP 面板才是常驻，LoRA 这边不给固定近似，避免跟更像的候选并列
                        let localNear = [];
                        if (!candidates.length || candidates.every(c => c && c.error)) {
                            const localList = (loraNamesOptionsCache && loraNamesOptionsCache.length)
                                ? loraNamesOptionsCache : (_mplModelRawCache["loras"] || []);
                            try { localNear = mplApproxLocalMatches(queryName, localList, _mplStringImportFams, 1); }
                            catch (e) { localNear = []; }
                        }
                        return { name: item.name, raw: rawName, query: queryName, candidates, localNear };
                    };
                    // 每个缺失 LoRA 独立搜索；同时跑 6 个，别一条一条排队
                    for (let i = 0; i < missing.length; i += 6) {
                        const rs = await Promise.all(missing.slice(i, i + 6).map(searchOne));
                        rs.forEach(r => results.push(r));
                    }
                    return results;
                };
                const ensureMissingResults = () => {
                    const missing = missingNow();
                    if (!missing.length) return Promise.resolve([]);
                    const key = missingKeyOf(missing);
                    if (prefetch.done && prefetch.key === key) return Promise.resolve(prefetch.results);
                    if (prefetch.running && prefetch.key === key) return prefetch.promise;
                    prefetch.key = key;
                    prefetch.running = true;
                    prefetch.done = false;
                    prefetch.promise = searchMissingList(missing).then((res) => {
                        if (prefetch.key === key) {
                            prefetch.results = res;
                            prefetch.done = true;
                            prefetch.running = false;
                        }
                        return res;
                    }).catch(() => {
                        if (prefetch.key === key) prefetch.running = false;
                        return [];
                    });
                    return prefetch.promise;
                };
                let prefetchTimer = null;
                const schedulePrefetch = () => {
                    if (prefetchTimer) clearTimeout(prefetchTimer);
                    prefetchTimer = setTimeout(() => {
                        prefetchTimer = null;
                        if (missingNow().length) void ensureMissingResults();
                    }, 600);
                };
                const parseAndRender = () => {
                    parsed = mplParseLoraString(ta.value, undefined, _mplStringImportFams);
                    render();
                    schedulePrefetch();
                };
                // 重扫后重算「本机/缺失」但保留用户勾选状态
                const reparseKeepEnabled = () => {
                    const prevEnabled = new Map(parsed.map(x => [x.name, x.enabled]));
                    parsed = mplParseLoraString(ta.value, undefined, _mplStringImportFams);
                    parsed.forEach(x => { if (prevEnabled.has(x.name)) x.enabled = prevEnabled.get(x.name); });
                    render();
                };
                // 手动改文本时不再沿用上一次导入文件推断出的底座家族
                ta.addEventListener("input", () => { _mplStringImportFams = null; parseAndRender(); });
                parseAndRender();
                // 打开面板先用已有名单渲染（不卡界面），随后实扫一遍本机：
                // 刚下载/移动进 loras 目录的模型不会一直挂在「缺失」里
                void mplRescanLoraNames().then((files) => {
                    if (!files) return;
                    reparseKeepEnabled();
                    schedulePrefetch();
                });

                // 本机补丁：点击「查找缺失 LoRA 链接」→ 对每个未定位的 LoRA 抓 C站/RED站候选链接
                // RED 站 API 支持 CORS(*)，前端可直接 fetch；C站链接用同一 model id 拼出。
                // 结果面板：按 LoRA 分组，本地匹配 + 一条网络候选
                const openMissingLinksOverlay = (results, count, opts) => {
                    const o = opts || {};
                    document.querySelectorAll(".mpl-missing-links-overlay").forEach(e => e.remove());
                    const ov = document.createElement("div");
                    ov.className = "mpl-missing-links-overlay";
                    ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.65);z-index:10030;display:flex;align-items:center;justify-content:center;";
                    const box = document.createElement("div");
                    box.style.cssText = "background:#1e1f26;border:1px solid #3b3d49;border-radius:12px;padding:16px 18px;width:min(820px,92vw);max-height:82vh;overflow:auto;color:#e8e8ee;font:13px system-ui,sans-serif;box-shadow:0 18px 50px rgba(0,0,0,.65);";
                    const h = document.createElement("div");
                    h.textContent = "缺失 LoRA 下载入口（本机未定位 " + count + " 个）";
                    h.style.cssText = "font-size:15px;font-weight:700;margin-bottom:10px;color:#f2f3f7;";
                    box.appendChild(h);
                    const hint = document.createElement("div");
                    hint.textContent = "下面是候选：百分比是候选下载文件名与缺失 LoRA 名字的相似度（按整个文件名逐字比对，只有文件名完全一致才是 100%；同一系列的不同作品会明显更低），后面是实际下载文件名。先查档案站（civitaiarchive.com）的精确同名文件——它按文件名检索，命中给 RED 模型页；档案站没有才回落到 C站/RED 标题搜索（文件名 100% 命中即停）。跨底座家族的候选已过滤（XL/光辉视为同系，文件名里能认出底座时优先按它筛）。按相似度只留最像的 1 条（其它相近名字不再列）。「直下」直接用浏览器下载（浏览器里需登录过 RED 站），下载后放回本机重新导入即可自动定位。";
                    hint.style.cssText = "color:#9aa3b2;font-size:12px;margin-bottom:12px;line-height:1.5;";
                    box.appendChild(hint);
                    const stemOf = (v) => String(v || "").replace(/\\/g, "/").split("/").pop()
                        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
                    // 「本地匹配」：把这个缺失名字在下面的 LORA 串里整体换成该本地文件，
                    // 权重/CLIP 权重原样保留（<lora:旧名:1.00:1.00> → <lora:新名:1.00:1.00>）
                    const applyLocalFixInString = (rawName, localName) => {
                        const variants = Array.from(new Set([String(rawName || ""), stemOf(rawName)]))
                            .filter(Boolean).sort((a, b) => b.length - a.length);
                        let text = ta.value, changed = 0;
                        variants.forEach((v) => {
                            if (!text.includes(v)) return;
                            const esc = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                            const re = new RegExp("(<lora:)" + esc + "(?=[:>])", "gi");
                            const hits = text.match(re);
                            if (hits) {
                                text = text.replace(re, "<lora:" + localName.replace(/\$/g, "$$$$"));
                                changed += hits.length;
                            }
                        });
                        if (changed) { ta.value = text; parseAndRender(); }
                        return changed;
                    };
                    results.forEach(r => {
                        const g = document.createElement("div");
                        g.style.cssText = "border:1px solid #353844;border-radius:8px;padding:8px 10px;margin-bottom:8px;";
                        const nm = document.createElement("div");
                        nm.textContent = (r.query && r.query !== r.name) ? (r.name + "  →  " + r.query) : r.name;
                        nm.style.cssText = "font-weight:700;color:#ef8a98;margin-bottom:6px;word-break:break-all;";
                        g.appendChild(nm);
                        // 本机已有：≥70% 才显示，只给一条
                        const localList = (loraNamesOptionsCache && loraNamesOptionsCache.length)
                            ? loraNamesOptionsCache : (_mplModelRawCache["loras"] || []);
                        const localHit = mplBestLocalMatch(r.raw || r.name, localList, _mplStringImportFams);
                        if (localHit) g.appendChild(mplBuildLocalInfoRow(localHit, (n) => {
                            const cnt = applyLocalFixInString(r.raw || r.name, n);
                            if (!cnt) void mplAlert("文本里没找到「" + (r.raw || r.name) + "」，请手动改");
                        }));
                        const cands = mplDropApproxWhenBetterCands((r.candidates || []).map(c => Object.assign({}, c, {
                            _sim: c.error ? 0 : mplCandidateSim(c, r.query || r.raw || r.name),
                        })).sort((a, b) => (b._sim || 0) - (a._sim || 0) || (b.score || 0) - (a.score || 0))
                            .slice(0, 5), localHit);   // 按相似度排序取前 5 条；本机已有更像的就撤掉近似
                        // 本地近似：只在「网络没有候选 + 本机也没有匹配」时给一条（LoRA 不做固定近似）
                        const nearRows = localHit ? [] : (r.localNear || []);
                        const appendNear = () => nearRows.forEach(l => g.appendChild(mplBuildLocalInfoRow(l, (n) => {
                            const cnt = applyLocalFixInString(r.raw || r.name, n);
                            if (!cnt) void mplAlert("文本里没找到「" + (r.raw || r.name) + "」，请手动改");
                        })));
                        if (!cands.length) {
                            const none = document.createElement("div");
                            none.textContent = localHit
                                ? "网络没有更贴近的候选（上面那条本地匹配已经更像，直接用它即可）"
                                : "未找到候选（可尝试用更短的名字在 RED/C站 手动搜）";
                            none.style.cssText = "color:#9aa3b2;font-size:12px;";
                            g.appendChild(none);
                            appendNear();
                        }
                        cands.forEach(c => {
                            g.appendChild(mplBuildCandidateRow(c, { rawName: r.raw || r.name, star: true }));
                        });
                        // 常用站点搜索入口（零依赖，点开直接按名字搜）
                        const sr = document.createElement("div");
                        sr.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0 1px;border-top:1px dashed #3a3d4a;margin-top:4px;";
                        const sl = document.createElement("span");
                        sl.textContent = "各站搜索：";
                        sl.style.cssText = "color:#8b93a3;font-size:11px;";
                        sr.appendChild(sl);
                        // 各站搜索是手动入口：只去 .safetensors 后缀和路径，保留版本号/词根
                        const eq = encodeURIComponent(mplSiteSearchTerm(r.raw || r.name));
                        [
                            ["RED/C站", "https://civitai.red/search/models?query=" + eq],
                            ["魔塔", "https://www.modelscope.cn/models?name=" + eq],
                            ["抱脸", "https://huggingface.co/models?search=" + eq],
                            ["civarchive", "https://civitaiarchive.com/search?q=" + eq],
                        ].forEach(([label, href]) => {
                            sr.appendChild(mplMakeLinkButton(label, href, false));
                            sr.appendChild(mplMakeCopyButton(href));
                        });
                        g.appendChild(sr);
                        box.appendChild(g);
                    });
                    // 底部：左下「关闭」（回到确认界面）；加入流程里右下还有金色「确认加入」
                    const foot = document.createElement("div");
                    foot.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;";
                    const close = document.createElement("button");
                    close.textContent = "关闭";
                    close.style.cssText = "padding:5px 14px;border:1px solid #555;border-radius:6px;background:#2a2d38;color:#eee;cursor:pointer;";
                    const back = () => { ov.remove(); if (typeof o.onClose === "function") o.onClose(); };
                    close.onclick = back;
                    foot.appendChild(close);
                    if (typeof o.onAdd === "function") {
                        const add = document.createElement("button");
                        add.type = "button";
                        add.textContent = "确认加入";
                        add.style.cssText = "padding:6px 16px;border-radius:7px;border:1px solid #c9a23f;background:#332a12;color:#ffd479;cursor:pointer;font-size:12.5px;font-weight:700;";
                        add.onclick = () => { ov.remove(); o.onAdd(); };
                        foot.appendChild(add);
                    }
                    box.appendChild(foot);
                    ov.appendChild(box);
                    ov.addEventListener("click", (e) => { if (e.target === ov) back(); });
                    document.body.appendChild(ov);
                };
                findLinksBtn.onclick = async () => {
                    findLinksBtn.disabled = true;
                    const oldTxt = findLinksBtn.textContent;
                    // 先实扫本机再判定缺失：下载完放回目录、但面板还没重新识别的情况很常见，
                    // 不重扫会把已经下好的模型也拉去搜网（网络候选本身仍走缓存）
                    findLinksBtn.textContent = "检查本机…";
                    await mplRescanLoraNames();
                    reparseKeepEnabled();
                    const missing = missingNow();
                    if (!missing.length) {
                        findLinksBtn.disabled = false;
                        findLinksBtn.textContent = oldTxt;
                        void mplAlert("本机已经都有：刚下载的 LoRA 已被识别，没有未定位的项");
                        return;
                    }
                    findLinksBtn.textContent = prefetch.done ? "打开…" : "搜索中…";
                    const results = await ensureMissingResults();
                    findLinksBtn.disabled = false;
                    findLinksBtn.textContent = oldTxt;
                    if (!results.length) { void mplAlert("没有可显示的结果"); return; }
                    // 这里预览时也提供金色「确认加入」：直接写入节点并关闭导入窗口
                    openMissingLinksOverlay(results, missing.length, {
                        onAdd: async () => {
                            const items = await collect();
                            if (!items) return;
                            const target = targetSel ? targetList[Number(targetSel.value)] : this;
                            addToNode(nameInput.value.trim() || "LORA串", items, target);
                            close();
                        },
                    });
                };

                // —— 拖入/选择文件 → 解析出 LoRA 串 ——
                // 从导入内容里推断底座家族（checkpoint / UNet 名字）
                const fileFamilies = (raw) => {
                    if (!raw) return new Set();
                    try { return mplFamiliesFromWorkflow(typeof raw === "string" ? JSON.parse(raw) : raw); }
                    catch (e) { return new Set(); }
                };
                const entriesFromFile = async (file) => {
                    const fname = String(file.name || "");
                    if (/\.json$/i.test(fname) || file.type === "application/json") {
                        const text = await file.text();
                        const entries = mplLorasFromJsonText(text);
                        if (!entries.length) throw new Error("JSON 里没找到 LoRA 节点或 <lora:…> 标签");
                        return { entries, fams: fileFamilies(text) };
                    }
                    const resp = await fetch("/malora/lora/string/media_meta", { method: "POST", body: file });
                    const data = await resp.json().catch(() => ({}));
                    if (!data.success) throw new Error(data.error || "读取图片元数据失败");
                    const entries = [];
                    // 本机补丁：prompt(API格式) 带采样链可达性过滤，只含真正生效的 LoRA；
                    // workflow 里有草稿/未接线节点，独立解析会多出一堆（实测 6→27）。
                    // 两者同时存在时只信 prompt 分支（workflow 仅在 prompt 缺失时兜底），
                    // 避免把废弃节点的 LoRA 混进来。
                    const apiEntries = data.prompt ? mplLorasFromJsonText(data.prompt) : [];
                    if (apiEntries.length) {
                        entries.push(...apiEntries);
                    } else if (data.workflow) {
                        entries.push(...mplLorasFromJsonText(data.workflow));
                    }
                    if (data.parameters) {
                        entries.push(...mplLoraTagsInText(data.parameters));
                        // Civitai-Saver / A1111 出的图只有哈希行，没有 <lora:…> 标签
                        entries.push(...mplLorasFromHashesText(data.parameters));
                    }
                    if (!entries.length) throw new Error("图里有生成参数，但没找到 LoRA");
                    const fams = fileFamilies(data.prompt || data.workflow);
                    return { entries, fams };
                };
                const applyFiles = async (files) => {
                    const list = Array.from(files || []).filter(Boolean);
                    if (!list.length) return;
                    _mplStringImportFams = null;
                    dropStatus.textContent = "解析中…";
                    const collected = [];
                    const importFams = new Set();
                    const errors = [];
                    for (const file of list) {
                        try {
                            const r = await entriesFromFile(file);
                            collected.push(...r.entries);
                            (r.fams || []).forEach(f => importFams.add(f));
                        } catch (e) {
                            errors.push(`${file.name || "文件"}：${(e && e.message) || e}`);
                        }
                    }
                    const merged = mplMergeLoraEntries(collected);
                    if (!merged.length) {
                        dropStatus.textContent = "";
                        void mplAlert(errors.length ? errors.join("\n") : "没找到 LoRA 信息");
                        return;
                    }
                    _mplStringImportFams = importFams.size ? importFams : null;
                    // 先按本机文件归一一次：不同目录别名（krea2\ 与 Krea2专用\）指向同一个
                    // 本地文件时合并成一条，textarea 里的条数和下面「解析到 N 个」保持一致。
                    // 占位名（--preview 这类）再退到 display_name 别名去找本地文件。
                    const resolved = mplMergeLoraEntries(merged.map((e) => {
                        const tries = [e.name].concat(Array.isArray(e.alt) ? e.alt : []).filter(Boolean);
                        let picked = null;
                        for (const cand of tries) {
                            let r = null;
                            try { r = mplResolveLoraFileName(cand, undefined, importFams); } catch (err) { r = null; }
                            if (r && (r.found || (r.candidates && r.candidates.length))) {
                                picked = { name: r.found ? r.name : cand, score: r.found ? 1 : 0 };
                                break;
                            }
                        }
                        return { name: (picked && picked.name) || e.name, weight: e.weight, clipWeight: e.clipWeight };
                    }));
                    ta.value = mplFormatLoraString(resolved);
                    if (nameInput.dataset.mplAuto !== "0" && list.length === 1) {
                        nameInput.value = String(list[0].name || "").replace(/\.[^.]+$/, "") || "LORA串";
                    }
                    parseAndRender();
                    dropStatus.textContent = `已解析 ${resolved.length} 个`;
                    if (errors.length) void mplAlert(errors.join("\n"));
                };
                const setDropActive = (on) => {
                    drop.style.borderColor = on ? "#8ea2ff" : "rgba(108,140,255,.55)";
                    drop.style.background = on ? "#26304d" : "#1b1d27";
                    drop.style.boxShadow = on ? "0 0 0 3px rgba(108,140,255,.28) inset" : "none";
                };
                drop.addEventListener("click", () => fileInput.click());
                nameInput.addEventListener("input", () => { nameInput.dataset.mplAuto = "0"; });
                fileInput.addEventListener("change", () => {
                    const files = Array.from(fileInput.files || []);
                    fileInput.value = "";
                    void applyFiles(files);
                });
                // 拖入判定扩大：拖到下面的文本框也算拖入，同样解析
                const bindDropTarget = (el) => {
                    ["dragenter", "dragover"].forEach((ev) => {
                        el.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); setDropActive(true); });
                    });
                    ["dragleave", "dragend"].forEach((ev) => {
                        el.addEventListener(ev, (e) => { e.preventDefault(); setDropActive(false); });
                    });
                    el.addEventListener("drop", (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setDropActive(false);
                        void applyFiles(e.dataTransfer && e.dataTransfer.files);
                    });
                };
                bindDropTarget(drop);
                bindDropTarget(ta);

                const btns = document.createElement("div");
                btns.style.cssText = "display:flex;gap:8px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap;";
                const mkBtn = (text, primary, fn) => {
                    const b = document.createElement("button");
                    b.type = "button"; b.textContent = text;
                    b.style.cssText = "padding:7px 15px;border-radius:7px;border:1px solid " + (primary ? "#6c8cff" : "#3b3d49") +
                        ";background:" + (primary ? "#6c8cff" : "#272932") + ";color:" + (primary ? "#fff" : "#d6d8e0") +
                        ";cursor:pointer;font-size:12.5px;font-weight:600;";
                    b.onclick = fn; return b;
                };
                const collect = async () => {
                    const items = parsed.filter(x => x.enabled).map(x => {
                        const c = Object.assign({}, x);
                        delete c._found;
                        delete c._rawName;
                        delete c._fuzzy;
                        delete c._matchCandidates;
                        return mplDecorateNewLora(c);
                    });
                    if (!items.length) { void mplAlert("没有可加入的 LoRA"); return null; }
                    return items;
                };
                const addToNode = (presetName, items, target) => {
                    const tn = target || this;
                    if (!tn.loraData) tn.loraData = { folders: [], loras: [] };
                    if (!Array.isArray(tn.loraData.folders)) tn.loraData.folders = [];
                    tn.loraData.folders.push({ name: presetName, loras: items });
                    tn.renderEmbeddedList(); tn.updateWidget();
                    // 选中的是画布外的临时实例时才需要落地（上面已挂 updateWidget 钩子），
                    // 正常节点只要重绘并让画布刷新
                    try { tn.setDirtyCanvas?.(true, true); } catch (e) { /* ignore */ }
                    try { tn.graph?.setDirtyCanvas?.(true, true); } catch (e) { /* ignore */ }
                };
                btns.appendChild(mkBtn("取消", false, () => close()));
                btns.appendChild(mkBtn("加入节点", true, async () => {
                    const items = await collect(); if (!items) return;
                    const presetName = nameInput.value.trim() || "LORA串";
                    const target = targetSel ? targetList[Number(targetSel.value)] : this;
                    const missing = missingNow();
                    // 真正写入节点 / 预设只在确认后执行
                    const doAdd = () => { addToNode(presetName, items, target); close(); };
                    if (!missing.length) { doAdd(); return; }
                    const ask = async () => {
                        const choice = await mplConfirmMissingLinks(missing.length);
                        if (choice === "add") { doAdd(); return; }
                        if (choice !== "links") return;   // 取消：留在导入窗口
                        const results = await ensureMissingResults();
                        openMissingLinksOverlay(results, missing.length, {
                            onClose: () => { void ask(); },   // 关闭下载面板 → 回到确认界面
                            onAdd: doAdd,                    // 下载面板右下角「确认加入」
                        });
                    };
                    await ask();
                }));
                body.appendChild(btns);
                dlg.append(head, body);
                overlay.appendChild(dlg);
                document.body.appendChild(overlay);
                // 拖放判定扩到整个弹窗：虚线框、文本框、预设名、结果列表、按钮之间的空白，全算投放区。
                // 以前只有虚线框和文本框收文件，落在别处只闪一下提示；现在整块弹窗都能接，
                // 并且照样拦住事件不穿透到画布（否则图会被当作「拖入画布」加载）
                const hintDropZone = () => {
                    drop.style.borderColor = "#f0a64e";
                    drop.style.background = "#2a2418";
                    drop.style.boxShadow = "0 0 0 3px rgba(240,166,78,.22) inset";
                    clearTimeout(overlay.__maHintTimer);
                    overlay.__maHintTimer = setTimeout(() => setDropActive(false), 900);
                };
                const panelDrag = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const types = e.dataTransfer && e.dataTransfer.types;
                    const hasFiles = !!(types && Array.from(types).some(t => t === "Files"));
                    if (e.type === "drop") {
                        setDropActive(false);
                        const files = (e.dataTransfer && e.dataTransfer.files) || [];
                        if (files.length) void applyFiles(files);
                        return;
                    }
                    if (hasFiles) setDropActive(true);
                };
                ["dragenter", "dragover", "dragleave", "dragend", "drop"].forEach((ev) => {
                    dlg.addEventListener(ev, panelDrag);
                });
                // 弹窗外那圈遮罩也吞掉，避免图直接落到画布上
                ["dragover", "drop"].forEach((ev) => {
                    overlay.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); });
                });
                // 记住上次拖动后的窗口位置（localStorage），首次打开仍居中
                const WINPOS_KEY = "MA_LORA_STRING_WIN";
                const saveWinPos = () => {
                    try {
                        const r = dlg.getBoundingClientRect();
                        localStorage.setItem(WINPOS_KEY, JSON.stringify({ left: r.left, top: r.top, w: r.width, h: r.height }));
                    } catch (e) {}
                };
                dlg.__maSaveWinPos = saveWinPos;
                try {
                    const p = JSON.parse(localStorage.getItem(WINPOS_KEY) || "null");
                    if (p && typeof p.left === "number" && typeof p.top === "number") {
                        dlg.style.position = "fixed";
                        dlg.style.margin = "0";
                        dlg.style.transform = "none";
                        dlg.style.right = "";
                        dlg.style.bottom = "";
                        dlg.style.left = Math.max(0, Math.min(p.left, window.innerWidth - 120)) + "px";
                        dlg.style.top = Math.max(0, Math.min(p.top, window.innerHeight - 60)) + "px";
                    }
                } catch (e) {}
                this.makeDialogDraggable(dlg, head);
                ["pointerdown", "pointerup", "mousedown", "mouseup"].forEach(ev =>
                    dlg.addEventListener(ev, e => e.stopPropagation()));
                // 只有「取消」「加入节点」「Esc」关窗；点画布空白 / 弹窗外不关，
                // 免得编辑途中手滑点空把已经填好的内容弄丢。
                const close = () => {
                    try { saveWinPos(); } catch (e) {}
                    document.removeEventListener("keydown", onKey, true);
                    overlay.remove();
                };
                const onKey = (e) => {
                    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
                };
                document.addEventListener("keydown", onKey, true);
                setTimeout(() => { try { ta.focus(); } catch (e) {} }, 100);
            };

            nodeType.prototype._mplCategoryMenu = function(e, name, isCat) {
                const idx = MPL_SIDEBAR.categories.indexOf(name);
                const items = [{
                    label: "重命名分类", fn: async () => {
                        const nn = await mplAsk("重命名分类", name, { message: "输入新的分类名称：" });
                        if (!nn || !nn.trim()) return;
                        const v = nn.trim();
                        MPL_SIDEBAR.categories[idx] = v;
                        Object.keys(MPL_SIDEBAR.assignments).forEach(k => {
                            if (MPL_SIDEBAR.assignments[k] === name) MPL_SIDEBAR.assignments[k] = v;
                        });
                        mplSavePresetMeta().then(() => mplRefreshAllSidebars());
                    }
                }, {
                    label: "删除分类（预设保留在未分类）", danger: true, fn: async () => {
                        if (!(await mplConfirm(`删除分类 "${name}"？分类里的预设会移到「未分类」。`, { danger: true, okText: "删除" }))) return;
                        MPL_SIDEBAR.categories.splice(idx, 1);
                        Object.keys(MPL_SIDEBAR.assignments).forEach(k => {
                            if (MPL_SIDEBAR.assignments[k] === name) delete MPL_SIDEBAR.assignments[k];
                        });
                        mplSavePresetMeta().then(() => mplRefreshAllSidebars());
                    }
                }];
                this._mplSideMenu(e.clientX, e.clientY, items);
            };

            // ---------- 收藏夹操作 ----------
            nodeType.prototype._mplAddLoraByName = function(name, drop) {
                if (!name) return;
                // 允许同一个 LoRA 重复加入（右侧列表需要多份同一 LoRA 的场景）
                const lora = mplDecorateNewLora({
                    name, weight: 1.0, enabled: true, tags: "", note: "", triggerWords: "",
                });
                // 拖到文件夹内：按落点插进该组
                if (drop && drop.kind === "folder") {
                    const folder = (this.loraData.folders || [])[drop.fIdx];
                    if (folder) {
                        folder.loras = folder.loras || [];
                        const at = Math.max(0, Math.min(folder.loras.length, (drop.lIdx || 0) + (drop.after ? 1 : 0)));
                        folder.loras.splice(at, 0, lora);
                        folder.collapsed = false;
                        this.renderEmbeddedList();
                        this.updateWidget();
                        return;
                    }
                }
                this.loraData.loras.push(lora);
                // 拖到根列表某行处：按落点插到该行前/后
                if (drop && drop.token && Array.isArray(this._topLayout)) {
                    this._mplPlaceToken("l:" + this._uidFor(lora), drop.token, !!drop.after);
                }
                this.renderEmbeddedList();
                this.updateWidget();
            };

            nodeType.prototype._mplDropLoraIntoFavorite = function(e, collectionName) {
                let name = "";
                try {
                    const raw = e.dataTransfer.getData("application/x-mpl-lora");
                    if (raw) name = JSON.parse(raw).name || "";
                } catch (_) {}
                if (!name) return;
                const col = MPL_SIDEBAR.favorites.find(c => c.name === collectionName);
                if (!col) return;
                col.items = col.items || [];
                if (!col.items.includes(name)) {
                    col.items.push(name);
                    mplSaveFavorites().then(() => mplRefreshAllSidebars());
                }
            };

            nodeType.prototype._mplRemoveFavorite = function(name, collectionName) {
                const col = MPL_SIDEBAR.favorites.find(c => c.name === collectionName);
                if (!col) return;
                col.items = (col.items || []).filter(n => n !== name);
                mplSaveFavorites().then(() => mplRefreshAllSidebars());
            };

            nodeType.prototype._mplDropLoraLoose = function(e) {
                let name = "";
                try {
                    const raw = e.dataTransfer.getData("application/x-mpl-lora");
                    if (raw) name = JSON.parse(raw).name || "";
                } catch (_) {}
                if (!name) return;
                const addTo = (col) => {
                    col.items = col.items || [];
                    if (!col.items.includes(name)) {
                        col.items.push(name);
                        mplSaveFavorites().then(() => mplRefreshAllSidebars());
                    }
                };
                const cols = MPL_SIDEBAR.favorites;
                if (cols.length === 0) {
                    const col = { name: "我的收藏", items: [] };
                    MPL_SIDEBAR.favorites.push(col);
                    addTo(col);
                } else if (cols.length === 1) {
                    addTo(cols[0]);
                } else {
                    this._mplSideMenu(e.clientX, e.clientY, cols.map(c => ({
                        label: "收藏到：" + c.name,
                        fn: () => addTo(c),
                    })));
                }
            };

            nodeType.prototype._mplNewFavoriteCollection = async function() {
                const name = await mplAsk("新建收藏夹", "", { message: "给这个收藏夹起个名字：" });
                if (!name || !name.trim()) return;
                const n = name.trim();
                if (!MPL_SIDEBAR.favorites.some(c => c.name === n)) {
                    MPL_SIDEBAR.favorites.push({ name: n, items: [] });
                }
                mplSaveFavorites().then(() => mplRefreshAllSidebars());
            };

            nodeType.prototype._mplFavoriteMenu = function(e, name) {
                const items = [{
                    label: "重命名收藏夹", fn: async () => {
                        const nn = await mplAsk("重命名收藏夹", name, { message: "输入新的收藏夹名称：" });
                        if (!nn || !nn.trim()) return;
                        const col = MPL_SIDEBAR.favorites.find(c => c.name === name);
                        if (col) col.name = nn.trim();
                        mplSaveFavorites().then(() => mplRefreshAllSidebars());
                    }
                }, {
                    label: "删除收藏夹", danger: true, fn: async () => {
                        if (!(await mplConfirm(`删除收藏夹 "${name}"？`, { danger: true, okText: "删除" }))) return;
                        MPL_SIDEBAR.favorites = MPL_SIDEBAR.favorites.filter(c => c.name !== name);
                        mplSaveFavorites().then(() => mplRefreshAllSidebars());
                    }
                }];
                this._mplSideMenu(e.clientX, e.clientY, items);
            };

            // 🌟 3. 注入 CSS (修复的重点)
            nodeType.prototype.injectStyles = function() {
                // 注意：不能用通用的 "mpl-styles"。ComfyUI-Magic-Assistant 自带一份同源旧版
                // magic_power_lora.js，同样注入 id="mpl-styles" 但 CSS 里没有 .mpl-lora-thumb
                // 等新规则；谁先加载谁占坑，另一个直接 return，导致缩略图按原图尺寸铺满列表。
                // 用独立 id 让两套样式共存，互不影响。
                if(document.getElementById("mpl-styles-ma-loader")) return;
                const s = document.createElement("style");
                s.id = "mpl-styles-ma-loader";
                s.innerHTML = `
                    /* 🛑 关键修改：pointer-events 必须为 auto，否则鼠标事件会直接穿透到底下的画布 */
                    .mpl-embedded-container { 
                        display: flex; 
                        flex-direction: column; 
                        background: #2a2a2a; 
                        border-radius: 0 0 8px 8px; 
                        border: 1px solid #444; 
                        border-top: 1px solid #555; 
                        pointer-events: auto;  /* 👈 改这里：之前是 none，导致无法拦截事件 */
                        overflow: hidden; 
                        box-sizing: border-box; 
                        font-family: sans-serif; 
                        font-size: 12px; 
                        width: 100%;
                        min-height: 200px;
                        /* 布局/样式隔离：面板内部的重排不再向外传染，拖动画布时省掉大量无效回流。
                           故意不加 paint（会裁剪、并让内部固定定位失效），只做 layout + style。 */
                        contain: layout style;
                    }
                    .mpl-list-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 5px; background: #222; pointer-events: auto; contain: layout style; }
                    /* ===== 双栏布局：左侧预设分类 + 收藏夹，右侧 LoRA 列表 ===== */
                    .mpl-main-split { display: flex; flex: 1 1 auto; min-height: 0; }
                    .mpl-main-pane { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
                    .mpl-sidebar {
                        flex: 0 0 158px; width: 158px; display: flex; flex-direction: column;
                        min-height: 0; background: #1b1c21; border-right: 1px solid #3a3b42;
                    }
                    .mpl-side-section { display: flex; flex-direction: column; min-height: 0; flex: 1 1 50%; }
                    .mpl-side-section + .mpl-side-section { border-top: 1px solid #3a3b42; }
                    .mpl-side-head {
                        flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between;
                        padding: 4px 6px; background: #26272d; color: #aab0bf;
                        font-size: 11px; font-weight: 600; letter-spacing: .02em;
                    }
                    .mpl-side-add {
                        width: 18px; height: 18px; line-height: 15px; padding: 0; border: 1px solid #3b3c46;
                        background: #1e1f26; color: #c8cad6; border-radius: 5px; cursor: pointer; font-size: 13px;
                    }
                    .mpl-side-add:hover { border-color: rgba(108,140,255,0.6); color: #cfd8ff; }
                    .mpl-side-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 3px; }
                    .mpl-side-list::-webkit-scrollbar { width: 6px; }
                    .mpl-side-list::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.18); border-radius: 4px; }
                    .mpl-side-group {
                        display: flex; align-items: center; gap: 3px; padding: 2px 4px; border-radius: 5px;
                        cursor: pointer; color: #c8cad6; font-size: 11.5px; user-select: none;
                    }
                    .mpl-side-group:hover { background: rgba(108,140,255,0.14); }
                    .mpl-side-group.mpl-side-drop { outline: 1px dashed #6c8cff; background: rgba(108,140,255,0.2); }
                    .mpl-side-caret { width: 10px; flex: 0 0 10px; color: #8b8d9b; font-size: 10px; }
                    .mpl-side-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
                    .mpl-side-count {
                        flex: 0 0 auto; min-width: 16px; text-align: center; padding: 0 4px; border-radius: 8px;
                        background: rgba(255,255,255,0.08); color: #9aa3b2; font-size: 10px; line-height: 14px;
                    }
                    .mpl-side-items { margin: 0 0 2px 10px; border-left: 1px solid #33353c; padding-left: 4px; }
                    .mpl-side-item {
                        padding: 2px 5px; border-radius: 4px; font-size: 11px; color: #b9bdc9; cursor: grab;
                        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
                        user-select: none; -webkit-user-select: none;
                    }
                    .mpl-side-item:hover { background: rgba(108,140,255,0.18); color: #eef1ff; }
                    .mpl-footer { height: 36px; background: #2e2e2e; border-top: 1px solid #333; display: flex; align-items: center; padding: 0 5px; gap: 5px; pointer-events: auto; }
                    .mpl-folder-row { background: #383838; margin-bottom: 4px; border-radius: 4px; overflow: hidden; border: 1px solid #444; border-left: 3px solid #5a6b7c; }
                    .mpl-folder-row.drag-over { border: 2px dashed var(--mpl-folder-drop-color, #ffd166); box-shadow: 0 0 0 2px var(--mpl-folder-drop-glow, rgba(255,209,102,0.48)); }
                    .mpl-folder-header { 
                        padding: 4px 6px; 
                        color: #eee; 
                        cursor: pointer; 
                        display: flex; 
                        align-items: center; 
                        font-weight: bold; 
                        background: #404040; 
                        font-size: 13px;
                        min-height: 28px;
                    }
                    .mpl-folder-title { margin-left: 5px; border-bottom: 1px dashed transparent; flex: 0 0 auto; max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
                    .mpl-folder-title:hover { color: #64b5f6; border-color: #666; }
                    .mpl-folder-controls { 
                        display: flex; 
                        align-items: center; 
                        gap: 4px; 
                        margin-left: auto; 
                    }
                    .mpl-lora-row { display: flex; align-items: center; gap: 5px; padding: 4px; background: #2b2b2b; border-bottom: 1px solid #333; cursor: pointer; border-left: 3px solid transparent; transition: background .12s, border-color .12s; }
                    .mpl-lora-row.root-item { background: #222; border: 1px solid #333; margin-bottom: 2px; }
                    .mpl-lora-row:hover { background: #343434; }
                    .mpl-lora-row.mpl-selected { background: #2f4f6f !important; border-left: 3px solid #4aa3ff; }
                    .mpl-lora-row.mpl-disabled { opacity: 0.5; }
                    .mpl-lora-row.mpl-disabled .mpl-lora-name { color: #888; }
                    .mpl-lora-thumb { width: 34px; height: 34px; flex-shrink: 0; border-radius: 4px; overflow: hidden; background: #151515; border: 1px solid #3a3a3a; display: flex; align-items: center; justify-content: center; cursor: default; }
                    .mpl-lora-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
                    .mpl-lora-thumb.mpl-lora-thumb-empty { background: #202020; }
                    .mpl-lora-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; margin-left: auto; }
                    .mpl-trigger-btn { max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: #33384a; border: 1px solid #4a5568; color: #c9d4e2; border-radius: 4px; font-size: 11px; height: 24px; padding: 0 8px; cursor: pointer; transition: background-color .15s, border-color .15s, color .15s; }
                    .mpl-trigger-btn:hover { border-color: #6b8cae; color: #eaf3ff; }
                    .mpl-trigger-btn.mpl-trigger-off { background: #3a3436; color: #9a8f8f; border-color: #574a4d; }
                    .mpl-trigger-btn.mpl-trigger-empty { color: #888; font-style: italic; }
                    .mpl-img-preview-overlay { animation: mplFadeIn .15s ease; }
                    @keyframes mplFadeIn { from { opacity: 0; } to { opacity: 1; } }
                    .mpl-lora-name { flex: 1; min-width: 100px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: #ccc; }
                    .mpl-note-input { flex: 1; min-width: 80px; padding: 4px 8px; background: #1a1a1a; border: 1px solid #555; border-radius: 3px; color: #fff; font-size: 12px; }
                    .mpl-weight-container { display: flex; align-items: center; background: #333; border-radius: 3px; border: 1px solid #555; overflow: hidden; }
                    .mpl-weight-display { min-width: 50px; padding: 4px 8px; text-align: center; color: #fff; font-size: 12px; user-select: none; background: #2a2a2a; cursor: pointer; }
                    .mpl-weight-display:hover { background: #333; }
                    .mpl-btn-add { flex: 1; background: #2196F3; border: none; color: white; border-radius: 3px; height: 26px; cursor: pointer; font-size: 12px; }
                    .mpl-btn-metadata { flex: 1; background: #00897b; border: none; color: white; border-radius: 3px; height: 26px; cursor: pointer; font-size: 12px; white-space: nowrap; }
                    .mpl-btn-metadata:hover { background: #009688; }
                    .mpl-btn-icon { 
                        min-width: 40px; 
                        height: 26px; 
                        background: #333; 
                        border: 1px solid #555; 
                        color: #ccc; 
                        border-radius: 3px; 
                        cursor: pointer; 
                        font-size: 12px;
                        padding: 0 8px;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                    }
                    .mpl-btn-icon:hover {
                        background: #444;
                        border-color: #666;
                        color: white;
                    }
                    .mpl-mini-input { width: 40px; background: #1a1a1a; border: 1px solid #555; color: white; text-align: center; border-radius: 3px; }
                    .mpl-mini-btn { 
                        background: #333; 
                        border: 1px solid #555; 
                        cursor: pointer; 
                        color: #ccc; 
                        padding: 4px 8px; 
                        border-radius: 4px;
                        font-size: 14px;
                        width: 28px;
                        height: 24px;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        transition: background-color .2s, border-color .2s, color .2s;
                    }
                    .mpl-mini-btn:hover { 
                        background: #444; 
                        color: white; 
                        border-color: #666;
                    }
                    .mpl-mini-btn.del:hover { 
                        background: #f44336; 
                        color: white; 
                        border-color: #f44336;
                    }
                    .mpl-mini-btn.edit { 
                        background: #2196F3; 
                        color: white; 
                        border-color: #2196F3;
                    }
                    .mpl-mini-btn.edit:hover { 
                        background: #42A5F5; 
                        border-color: #42A5F5;
                    }
                    .mpl-mini-btn.tag { 
                        background: #333; 
                        color: #888;
                    }
                    .mpl-mini-btn.tag.active { 
                        color: #4CAF50; 
                    }
                    .mpl-mini-btn.tag:hover { 
                        color: #4CAF50; 
                    }
                    .mpl-lora-preview { display: none; }
                    .mpl-metadata-dialog {
                        position: fixed; z-index: 9999; display: flex; flex-direction: column;
                        width: 820px; height: 600px; max-width: calc(100vw - 40px); max-height: calc(100vh - 56px);
                        min-width: min(660px, calc(100vw - 40px)); min-height: min(420px, calc(100vh - 56px));
                        background: #191b22; color: #dce1e7; border: 1px solid #2c3040; border-radius: 12px;
                        box-shadow: 0 24px 60px rgba(0,0,0,.6), 0 2px 8px rgba(0,0,0,.4); overflow: hidden; resize: both;
                        box-sizing: border-box; font: 12px/1.45 sans-serif; outline: none;
                    }
                    .mpl-metadata-dialog *, .mpl-metadata-dialog *::before, .mpl-metadata-dialog *::after { box-sizing: border-box; }
                    .mpl-metadata-header { display: flex; align-items: center; gap: 10px; padding: 11px 14px; background: #1f2230; border-bottom: 1px solid #2c3040; flex-shrink: 0; cursor: move; }
                    .mpl-metadata-title { font-size: 14px; font-weight: 600; flex: 1; }
                    .mpl-metadata-lm { display: inline-block; margin-left: 6px; padding: 0 5px; font-size: 10px; line-height: 14px; border-radius: 6px; background: rgba(108,140,255,.18); color: #b9c6ff; vertical-align: middle; font-weight: 600; }
                    .mpl-metadata-header-icon { color: #8cbcf0; font-size: 16px; }
                    .mpl-metadata-close { width: 25px; height: 25px; padding: 0 !important; font-size: 18px !important; background: transparent !important; border-color: transparent !important; }
                    .mpl-metadata-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
                    .mpl-metadata-filters { padding: 11px 14px; display: flex; flex-direction: column; gap: 8px; border-bottom: 1px solid #2c3040; background: #1c1f27; flex-shrink: 0; }
                    .mpl-metadata-filter-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
                    .mpl-metadata-field { display: flex; align-items: center; gap: 7px; min-width: 0; }
                    .mpl-metadata-field > span { color: #929ca9; white-space: nowrap; font-size: 11px; }
                    .mpl-metadata-scope { width: 230px; flex-shrink: 0; }
                    .mpl-metadata-directory { flex: 1; min-width: 100px; }
                    .mpl-metadata-dialog select, .mpl-metadata-dialog input[type=search] {
                        min-width: 0; width: 100%; height: 30px; margin: 0; padding: 4px 8px;
                        color: #dce1e7; background: #191c21; border: 1px solid #424954; border-radius: 5px;
                        font: inherit; outline: none;
                    }
                    .mpl-metadata-dialog select:focus, .mpl-metadata-dialog input[type=search]:focus { border-color: #659cd4; }
                    .mpl-metadata-dialog input[type=checkbox] { width: 13px; height: 13px; margin: 0; accent-color: #70a8df; flex-shrink: 0; }
                    .mpl-metadata-check { display: flex; align-items: center; gap: 6px; cursor: pointer; white-space: nowrap; font-size: 11px; }
                    .mpl-metadata-dialog .mpl-metadata-search-row { flex-wrap: wrap; }
                    .mpl-metadata-dialog .mpl-metadata-search-row input.mpl-metadata-search { flex: 1 1 260px; width: auto; min-width: min(220px, 100%); max-width: 100%; }
                    .mpl-metadata-dialog .mpl-metadata-search-row select.mpl-metadata-status-filter { flex: 0 0 150px; width: 150px; min-width: 130px; max-width: 100%; }
                    .mpl-metadata-dialog .mpl-metadata-search-row .mpl-metadata-refresh { flex: 0 0 auto; width: auto; }
                    .mpl-metadata-workspace { display: grid; grid-template-columns: 190px minmax(0,1fr); flex: 1; min-height: 0; }
                    .mpl-metadata-settings { padding: 12px; border-right: 1px solid #2c3040; background: #1c1f27; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
                    .mpl-metadata-setting-group { display: flex; flex-direction: column; gap: 7px; }
                    .mpl-metadata-caption { color: #929ca9; font-size: 11px; font-weight: 600; }
                    .mpl-metadata-types { display: flex; flex-direction: column; gap: 6px; }
                    .mpl-metadata-type { display: flex; align-items: center; gap: 7px; padding: 6px 8px; border: 1px solid #3b424c; border-radius: 5px; background: #292e35; cursor: pointer; font-size: 11px; }
                    .mpl-metadata-type:has(input:checked) { border-color: #527aa2; background: #2b3542; color: #c3ddf6; }
                    .mpl-metadata-mode-help { font-size: 11px; color: #97a2b0; line-height: 1.6; }
                    .mpl-metadata-library { min-width: 0; min-height: 0; padding: 10px 12px 0; display: flex; flex-direction: column; gap: 8px; }
                    .mpl-metadata-selection { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex-shrink: 0; }
                    .mpl-metadata-counts { margin-left: auto; display: flex; align-items: center; gap: 9px; color: #93a3b6; font-size: 10px; flex-wrap: wrap; }
                    .mpl-metadata-hint { color: #83909f; font-size: 10px; line-height: 1.5; flex-shrink: 0; }
                    .mpl-metadata-warning { color: #e3b46f; font-size: 11px; white-space: pre-wrap; max-height: 65px; overflow: auto; flex-shrink: 0; }
                    .mpl-metadata-warning:empty { display: none; }
                    .mpl-metadata-inventory { flex: 1; min-height: 100px; overflow: auto; overscroll-behavior: contain; border: 1px solid #3a424d; border-radius: 6px; background: #1d2025; }
                    .mpl-metadata-table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 11px; }
                    .mpl-metadata-table thead { position: sticky; top: 0; z-index: 1; background: #2b3139; color: #a6b1be; }
                    .mpl-metadata-table th { padding: 8px 7px; text-align: left; font-weight: 500; white-space: nowrap; }
                    .mpl-metadata-table td { padding: 7px; border-bottom: 1px solid #2c323a; vertical-align: middle; }
                    .mpl-metadata-table tr:has(input:checked) { background: #24303d; }
                    .mpl-metadata-table tbody tr:hover { background: #2a333f; }
                    .mpl-metadata-file { overflow: hidden; }
                    .mpl-metadata-file-name { color: #dde5ee; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
                    .mpl-metadata-file-path { color: #788797; font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 1px; }
                    .mpl-metadata-status { display: inline-block; padding: 2px 5px; border-radius: 4px; font-size: 10px; white-space: nowrap; }
                    .mpl-metadata-present { color: #93c8b5; background: #263c36; }
                    .mpl-metadata-missing { color: #dcb774; background: #413824; }
                    .mpl-metadata-unavailable { color: #9da7b2; background: #30353c; }
                    .mpl-metadata-progress { padding: 9px 14px; border-top: 1px solid #2c3040; display: flex; align-items: center; gap: 10px; background: #1c1f27; flex-shrink: 0; }
                    .mpl-metadata-progress-text { width: 125px; min-width: 0; font-size: 11px; color: #9eafc2; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
                    .mpl-metadata-progress-row { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
                    .mpl-metadata-progress progress { flex: 1; min-width: 0; width: 100%; height: 6px; accent-color: #72a9df; }
                    .mpl-metadata-progress-count { color: #a4b2c2; font-size: 10px; white-space: nowrap; }
                    .mpl-metadata-current { color: #8693a3; font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 180px; }
                    .mpl-metadata-results { flex-shrink: 0; margin-bottom: 8px; color: #98a7b9; font-size: 11px; }
                    .mpl-metadata-results summary { cursor: pointer; padding: 5px 0; }
                    .mpl-metadata-stats { display: flex; flex-wrap: wrap; gap: 9px; font-size: 10px; padding-bottom: 5px; }
                    .mpl-metadata-result-list { max-height: 105px; overflow-y: auto; overscroll-behavior: contain; font-size: 10px; }
                    .mpl-metadata-result { padding: 7px 0; border-bottom: 1px solid #343c46; overflow-wrap: anywhere; }
                    .mpl-metadata-result-title { display: flex; align-items: baseline; gap: 7px; color: #becad8; }
                    .mpl-metadata-result-status { color: #93c8b5; white-space: nowrap; }
                    .mpl-metadata-result-status-error { color: #e3b46f; }
                    .mpl-metadata-result-message { color: #8d9cad; margin-top: 3px; white-space: pre-wrap; }
                    .mpl-metadata-footer { padding: 10px 14px; border-top: 1px solid #2c3040; display: flex; align-items: center; gap: 7px; flex-shrink: 0; }
                    .mpl-metadata-footer-spacer { flex: 1; }
                    .mpl-metadata-dialog button { padding: 5px 9px; margin: 0; border: 1px solid #434d5b; border-radius: 5px; background: #2c333d; color: #becad8; cursor: pointer; font: 11px/1.45 sans-serif; white-space: nowrap; }
                    .mpl-metadata-dialog button:hover:not(:disabled) { background: #394353; border-color: #5f7793; color: #eef4fb; }
                    .mpl-metadata-dialog button:disabled { opacity: .4; cursor: default; }
                    .mpl-metadata-dialog .mpl-metadata-primary { background: #3c77ad; border-color: #568aba; color: white; padding: 6px 16px; }
                    .mpl-metadata-dialog .mpl-metadata-primary:hover:not(:disabled) { background: #4988c2; }
                    @media (max-width: 720px) {
                        .mpl-metadata-workspace { grid-template-columns: 155px minmax(0,1fr); }
                        .mpl-metadata-scope { width: 190px; }
                        .mpl-metadata-filter-row { flex-wrap: wrap; }
                        .mpl-metadata-counts { margin-left: 0; }
                        .mpl-metadata-current { display: none; }
                    }
                    .mpl-spinner { position:absolute; top:50%; left:50%; transform:translate(-50%,-50%); width:20px; height:20px; border:2px solid #333; border-top:2px solid #fff; border-radius:50%; animation:mpl-spin 1s linear infinite; }
                    @keyframes mpl-spin { 0% { transform:translate(-50%,-50%) rotate(0deg); } 100% { transform:translate(-50%,-50%) rotate(360deg); } }

                    /* ===================== MA-SKIN : PromptFavorites 风格换肤（纯CSS覆盖） ===================== */
                    .mpl-embedded-container {
                        --ma-panel-bg: #1e1f26;
                        --ma-surface: #2a2b34;
                        --ma-surface-raised: #33343e;
                        --ma-text: #e8e8ee;
                        --ma-muted: #8b8d9b;
                        --ma-border: #3b3c46;
                        --ma-accent: #6c8cff;
                        --ma-accent-soft: rgba(108,140,255,0.16);
                        --ma-danger: #ef6b7d;
                        --ma-warn: #f2b95e;
                        --ma-success: #6fcf97;
                        background: var(--ma-panel-bg) !important;
                        border: 1px solid var(--ma-border) !important;
                        border-radius: 12px !important;
                        color: var(--ma-text);
                        font-family: system-ui, -apple-system, "Segoe UI", sans-serif !important;
                        box-shadow: inset 0 1px 0 rgba(255,255,255,0.03);
                    }
                    .mpl-list-scroll {
                        background: var(--ma-panel-bg) !important;
                        padding: 8px !important;
                    }
                    /* 文件夹：卡片式容器 + 左侧强调条 */
                    .mpl-folder-row {
                        background: var(--ma-surface) !important;
                        border: 1px solid var(--ma-border) !important;
                        border-left: 3px solid var(--ma-accent) !important;
                        border-radius: 10px !important;
                        margin-bottom: 8px !important;
                        overflow: hidden;
                        box-shadow: 0 1px 3px rgba(0,0,0,0.28);
                    }
                    .mpl-folder-row.drag-over {
                        border: 2px dashed var(--mpl-folder-drop-color, #ffd166) !important;
                        box-shadow: 0 0 0 2px var(--mpl-folder-drop-glow, rgba(255,209,102,0.48)),
                                    0 0 16px var(--mpl-folder-drop-glow, rgba(255,209,102,0.48)) !important;
                    }
                    .mpl-folder-header {
                        background: linear-gradient(180deg, rgba(255,255,255,0.045), transparent) !important;
                        color: var(--ma-text) !important;
                        font-weight: 650 !important;
                        font-size: 12.5px !important;
                        padding: 7px 9px !important;
                        min-height: 34px !important;
                        border-bottom: 1px solid rgba(255,255,255,0.04);
                    }
                    .mpl-folder-title {
                        color: var(--ma-text) !important;
                        font-weight: 650;
                        flex: 0 0 auto !important;
                        max-width: 55% !important;
                    }
                    .mpl-folder-title:hover {
                        color: var(--ma-accent) !important;
                        border-color: var(--ma-border) !important;
                    }
                    /* lora 行：紧凑卡片 + 圆角 + 悬停/选中态 */
                    .mpl-lora-row {
                        background: transparent !important;
                        border: 1px solid transparent !important;
                        border-left: 3px solid transparent !important;
                        border-radius: 8px !important;
                        padding: 3px 6px !important;
                        margin: 1px 0 !important;
                        gap: 4px !important;
                        transition: background .13s ease, border-color .13s ease !important;
                    }
                    .mpl-lora-row.root-item {
                        background: transparent !important;
                        border: 1px solid transparent !important;
                        margin-bottom: 2px !important;
                    }
                    .mpl-lora-row:hover {
                        background: var(--ma-surface-raised) !important;
                        border-color: var(--ma-border) !important;
                    }
                    /* 选中态：紫蓝柔光 + 左侧色条（对齐参考 .pfs-entry.is-selected） */
                    .mpl-lora-row.mpl-selected {
                        background: var(--ma-accent-soft) !important;
                        border-color: rgba(108,140,255,0.42) !important;
                        border-left: 3px solid var(--ma-accent) !important;
                    }
                    .mpl-lora-row.mpl-disabled {
                        opacity: 0.45 !important;
                    }
                    .mpl-lora-row.mpl-disabled .mpl-lora-name {
                        color: var(--ma-muted) !important;
                    }
                    /* 缩略图：圆角 + 边框，对齐参考 .pfs-thumb */
                    .mpl-lora-thumb {
                        width: 30px !important;
                        height: 30px !important;
                        border-radius: 6px !important;
                        border: 1px solid var(--ma-border) !important;
                        background: linear-gradient(135deg, #3a3f52, #23252e) !important;
                        box-shadow: 0 1px 2px rgba(0,0,0,0.3);
                    }
                    .mpl-lora-thumb:hover {
                        border-color: rgba(108,140,255,0.55) !important;
                        box-shadow: 0 0 0 2px var(--ma-accent-soft);
                    }
                    .mpl-lora-thumb.mpl-lora-thumb-empty {
                        background: var(--ma-surface) !important;
                    }
                    /* 图片加载完成前保持透明（容器先按无图状态显示），避免点击重绘时闪底图/破图 */
                    .mpl-lora-thumb img {
                        opacity: 0;
                        transition: opacity .12s ease;
                    }
                    .mpl-lora-name {
                        color: var(--ma-text) !important;
                        font-size: 12px !important;
                        font-weight: 600 !important;
                    }
                    /* 让名称占更多空间，压缩备注/权重区 */
                    .mpl-lora-row .mpl-note-input { max-width: 92px !important; flex: 0 0 92px !important; min-width: 92px !important; }
                    .mpl-lora-name { flex: 1 1 0 !important; min-width: 60px !important; }
                    /* ===== 列对齐：仅名称弹性增长，其余控件固定宽度，使备注/权重/触发词/操作列在行间竖直对齐 ===== */
                    .mpl-lora-row { display: flex !important; align-items: center !important; }
                    .mpl-lora-row .mpl-drag-area { flex: 0 0 10px !important; width: 10px !important; min-width: 0 !important; }
                    .mpl-lora-row .mpl-lora-name { flex: 1 1 0 !important; min-width: 80px !important; }
                    .mpl-lora-name::before {
                        content: attr(data-display-name);
                        display: block;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        white-space: nowrap;
                    }
                    .mpl-trigger-btn::before {
                        content: attr(data-label);
                        display: block;
                        width: 100%;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        white-space: nowrap;
                    }
                    .mpl-trigger-word-label::before {
                        content: attr(data-label);
                        display: block;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        white-space: nowrap;
                    }
                    /* 群组内名字右移一点，与群组标题文字对齐；群组外与缩略图稍微拉开空隙 */
                    .mpl-folder-row .mpl-lora-row .mpl-lora-name { margin-left: 6px !important; }
                    .mpl-lora-row.root-item .mpl-lora-name { margin-left: 5px !important; }
                    .mpl-lora-row .mpl-note-input {
                        flex: 0 0 92px !important; width: 92px !important;
                        max-width: 92px !important; min-width: 92px !important;
                    }
                    .mpl-lora-row .mpl-weight-container { flex: 0 0 auto !important; min-width: 104px !important; }
                    /* 数值区固定宽度，负号不会挤动右侧 CLIP/按钮 */
                    .mpl-lora-row .mpl-weight-container .mpl-weight-display { flex: 0 0 62px !important; width: 62px !important; min-width: 62px !important; text-align: center !important; }
                    .mpl-lora-row .mpl-trigger-btn {
                        flex: 0 0 60px !important; width: 60px !important;
                        max-width: 60px !important; box-sizing: border-box !important;
                        text-align: center !important;
                    }
                    .mpl-lora-row .mpl-lora-rec-weight,
                    .mpl-lora-row .mpl-lora-rec-weight-empty {
                        flex: 0 0 48px !important; width: 48px !important;
                        min-width: 48px !important; max-width: 48px !important;
                        height: 22px !important; box-sizing: border-box !important;
                        display: flex !important; align-items: center !important; justify-content: center !important;
                        line-height: 1 !important; white-space: nowrap !important;
                    }
                    .mpl-lora-row .mpl-lora-rec-weight-empty {
                        visibility: hidden !important; pointer-events: none !important;
                    }
                    .mpl-lora-row .mpl-lora-actions { flex: 0 0 auto !important; margin-left: 4px !important; }
                    /* 备注输入：扁平化 */
                    .mpl-note-input, .mpl-mini-input {
                        background: #191a20 !important;
                        border: 1px solid var(--ma-border) !important;
                        border-radius: 6px !important;
                        color: var(--ma-text) !important;
                        font-size: 11.5px !important;
                        transition: border-color .13s ease, box-shadow .13s ease;
                    }
                    .mpl-note-input:focus, .mpl-mini-input:focus {
                        border-color: var(--ma-accent) !important;
                        box-shadow: 0 0 0 2px var(--ma-accent-soft) !important;
                        outline: 0;
                    }
                    /* 触发词文字按钮：药丸形标签 */
                    .mpl-trigger-btn {
                        background: rgba(108,140,255,0.12) !important;
                        border: 1px solid rgba(108,140,255,0.3) !important;
                        color: #a9b8ff !important;
                        border-radius: 999px !important;
                        font-size: 10.5px !important;
                        height: 22px !important;
                        padding: 0 9px !important;
                    }
                    .mpl-trigger-btn:hover {
                        background: rgba(108,140,255,0.2) !important;
                        color: #cfd8ff !important;
                        border-color: rgba(108,140,255,0.5) !important;
                    }
                    .mpl-trigger-btn.mpl-trigger-off {
                        background: rgba(239,107,125,0.1) !important;
                        border-color: rgba(239,107,125,0.28) !important;
                        color: #e59aa6 !important;
                    }
                    .mpl-trigger-btn.mpl-trigger-empty {
                        color: var(--ma-muted) !important;
                        background: transparent !important;
                        border-style: dashed !important;
                    }
                    /* 权重容器：药丸形 */
                    .mpl-weight-container {
                        background: #191a20 !important;
                        border: 1px solid var(--ma-border) !important;
                        border-radius: 7px !important;
                    }
                    .mpl-weight-display {
                        background: transparent !important;
                        color: var(--ma-text) !important;
                        font-size: 11px !important;
                        font-variant-numeric: tabular-nums;
                    }
                    .mpl-weight-display:hover {
                        background: var(--ma-surface-raised) !important;
                    }
                    /* 图标按钮 */
                    .mpl-mini-btn {
                        background: var(--ma-surface) !important;
                        border: 1px solid var(--ma-border) !important;
                        color: var(--ma-muted) !important;
                        border-radius: 7px !important;
                        transition: background-color .13s ease, border-color .13s ease, color .13s ease !important;
                    }
                    .mpl-mini-btn:hover {
                        color: var(--ma-text) !important;
                        border-color: rgba(108,140,255,0.45) !important;
                        background: var(--ma-surface-raised) !important;
                    }
                    .mpl-mini-btn.edit {
                        background: var(--ma-accent) !important;
                        border-color: transparent !important;
                        color: #fff !important;
                    }
                    .mpl-mini-btn.edit:hover {
                        background: #8098ff !important;
                    }
                    .mpl-mini-btn.del {
                        width: 26px !important;
                        height: 22px !important;
                        padding: 0 !important;
                        font-size: 12px !important;
                        line-height: 1 !important;
                    }
                    .mpl-folder-controls { gap: 5px !important; }
                    .mpl-mini-btn.del:hover {
                        background: var(--ma-danger) !important;
                        border-color: transparent !important;
                        color: #fff !important;
                    }
                    .mpl-mini-btn.tag.active { color: var(--ma-success) !important; }
                    .mpl-mini-btn.tag:hover { color: var(--ma-success) !important; }
                    /* ===== 左侧栏（预设分类 / 收藏夹） ===== */
                    .mpl-sidebar {
                        flex: 0 0 164px !important; width: 164px !important;
                        background: var(--ma-panel-bg) !important;
                        border-right: 1px solid var(--ma-border) !important;
                        padding: 2px 0 !important;
                    }
                    .mpl-side-section + .mpl-side-section { border-top: 1px solid var(--ma-border) !important; }
                    .mpl-side-head {
                        background: transparent !important;
                        color: var(--ma-muted) !important;
                        padding: 7px 9px 5px !important;
                        font-size: 11px !important;
                        font-weight: 700 !important;
                        letter-spacing: .04em !important;
                        border-bottom: 1px solid rgba(255,255,255,0.04);
                    }
                    .mpl-side-add {
                        width: 20px !important; height: 20px !important; line-height: 18px !important;
                        background: var(--ma-surface) !important;
                        border: 1px solid var(--ma-border) !important;
                        color: var(--ma-muted) !important;
                        border-radius: 6px !important;
                        font-size: 14px !important;
                        transition: background-color .13s ease, border-color .13s ease, color .13s ease !important;
                    }
                    .mpl-side-add:hover {
                        background: var(--ma-surface-raised) !important;
                        border-color: rgba(108,140,255,0.55) !important;
                        color: #cfd8ff !important;
                    }
                    .mpl-side-list { padding: 4px 5px !important; }
                    .mpl-side-group {
                        padding: 3px 6px !important;
                        border-radius: 6px !important;
                        color: #c9ccd8 !important;
                        font-size: 11.5px !important;
                        gap: 4px !important;
                    }
                    .mpl-side-group:hover { background: var(--ma-accent-soft) !important; }
                    .mpl-side-caret { color: var(--ma-muted) !important; }
                    .mpl-side-count {
                        background: rgba(108,140,255,0.16) !important;
                        color: #b9c2e8 !important;
                        border-radius: 8px !important;
                        line-height: 14px !important;
                    }
                    .mpl-side-section-presets .mpl-side-head { color: #8ab4ff !important; }
                    .mpl-side-section-favors .mpl-side-head { color: #f5b95f !important; }
                    .mpl-side-section-presets .mpl-side-group { color: #a9c7ff !important; }
                    .mpl-side-section-favors .mpl-side-group { color: #ffd08a !important; }
                    .mpl-side-section-presets .mpl-side-caret { color: #7f9fe8 !important; }
                    .mpl-side-section-favors .mpl-side-caret { color: #e0a84f !important; }
                    .mpl-side-section-presets .mpl-side-count { color: #c3d5ff !important; }
                    .mpl-side-section-favors .mpl-side-count { color: #ffe0a8 !important; background: rgba(242,185,94,0.16) !important; }
                    .mpl-side-items {
                        margin: 1px 0 3px 12px !important;
                        border-left: 1px solid var(--ma-border) !important;
                        padding-left: 5px !important;
                    }
                    .mpl-side-item {
                        padding: 3px 6px !important;
                        border-radius: 5px !important;
                        color: #b9bdc9 !important;
                        font-size: 11px !important;
                    }
                    .mpl-side-item:hover {
                        background: var(--ma-accent-soft) !important;
                        color: var(--ma-text) !important;
                    }
                    /* ===== 行内控件（权重 / 触发词 / 备注 / 小按钮） ===== */
                    .mpl-weight-container {
                        background: var(--ma-surface) !important;
                        border: 1px solid var(--ma-border) !important;
                        border-radius: 7px !important;
                    }
                    .mpl-weight-display {
                        background: transparent !important;
                        color: var(--ma-text) !important;
                        font-size: 11.5px !important;
                        font-variant-numeric: tabular-nums;
                    }
                    .mpl-weight-display:hover { background: rgba(255,255,255,0.06) !important; }
                    .mpl-note-input {
                        background: var(--ma-panel-bg) !important;
                        border: 1px solid var(--ma-border) !important;
                        border-radius: 7px !important;
                        color: var(--ma-text) !important;
                        padding: 3px 7px !important;
                    }
                    .mpl-note-input::placeholder { color: var(--ma-muted) !important; }
                    .mpl-note-input:focus {
                        border-color: rgba(108,140,255,0.6) !important;
                        outline: none !important;
                    }
                    .mpl-trigger-btn {
                        background: var(--ma-surface) !important;
                        border: 1px solid var(--ma-border) !important;
                        border-radius: 7px !important;
                        color: #c9d4e2 !important;
                        height: 24px !important;
                    }
                    .mpl-trigger-btn:hover {
                        border-color: rgba(108,140,255,0.55) !important;
                        color: var(--ma-text) !important;
                    }
                    .mpl-trigger-btn.mpl-trigger-off {
                        background: rgba(239,107,125,0.10) !important;
                        border-color: rgba(239,107,125,0.38) !important;
                        color: #d79aa4 !important;
                    }
                    .mpl-trigger-btn.mpl-trigger-partial {
                        background: rgba(181,140,255,0.12) !important;
                        border-color: rgba(181,140,255,0.45) !important;
                        color: #d9c6ff !important;
                    }
                    .mpl-trigger-btn.mpl-trigger-empty { color: var(--ma-muted) !important; }
                    .mpl-mini-btn {
                        background: var(--ma-surface) !important;
                        border: 1px solid var(--ma-border) !important;
                        border-radius: 7px !important;
                        color: var(--ma-muted) !important;
                        height: 24px !important;
                        transition: background-color .13s ease, border-color .13s ease, color .13s ease !important;
                    }
                    .mpl-mini-btn:hover {
                        background: var(--ma-surface-raised) !important;
                        border-color: rgba(108,140,255,0.45) !important;
                        color: var(--ma-text) !important;
                    }
                    /* ===== 底部按钮区 ===== */
                    .mpl-footer {
                        background: var(--ma-panel-bg) !important;
                        border-top: 1px solid var(--ma-border) !important;
                        height: 42px !important;
                        padding: 6px 8px !important;
                        gap: 6px !important;
                    }
                    .mpl-btn-add {
                        background: var(--ma-accent) !important;
                        border: none !important;
                        color: #fff !important;
                        border-radius: 8px !important;
                        height: 30px !important;
                        font-weight: 600 !important;
                        box-shadow: 0 2px 10px rgba(108,140,255,0.3);
                        transition: background .13s ease;
                    }
                    .mpl-btn-add:hover { background: #8098ff !important; }
                    .mpl-btn-metadata, .mpl-btn-preset, .mpl-btn-lorastring {
                        background: var(--ma-surface) !important;
                        border: 1px solid var(--ma-border) !important;
                        color: var(--ma-text) !important;
                        border-radius: 8px !important;
                        height: 30px !important;
                        font-size: 12px !important;
                        font-weight: 500 !important;
                    }
                    .mpl-btn-metadata:hover, .mpl-btn-preset:hover, .mpl-btn-lorastring:hover {
                        background: var(--ma-surface-raised) !important;
                        border-color: rgba(108,140,255,0.4) !important;
                    }
                    .mpl-btn-icon {
                        background: var(--ma-surface) !important;
                        border: 1px solid var(--ma-border) !important;
                        color: var(--ma-muted) !important;
                        border-radius: 8px !important;
                        height: 30px !important;
                        min-width: 0 !important;
                        padding: 0 10px !important;
                        font-size: 12px !important;
                        font-weight: 500 !important;
                        display: inline-flex !important;
                        align-items: center !important;
                        gap: 4px !important;
                        transition: background-color .13s ease, border-color .13s ease, color .13s ease !important;
                    }
                    .mpl-btn-icon:hover {
                        background: var(--ma-surface-raised) !important;
                        border-color: rgba(108,140,255,0.4) !important;
                        color: var(--ma-text) !important;
                    }
                    /* 行内操作按钮（触发词 / 编辑 / 删除） */
                    .mpl-lora-actions { gap: 5px !important; }
                    .mpl-lora-actions .mpl-mini-btn {
                        width: 24px !important; height: 24px !important;
                        padding: 0 !important;
                        background: transparent !important;
                        border: 1px solid transparent !important;
                        border-radius: 7px !important;
                        color: var(--ma-muted) !important;
                    }
                    .mpl-lora-actions .mpl-mini-btn:hover {
                        background: var(--ma-surface-raised) !important;
                        border-color: var(--ma-border) !important;
                        color: var(--ma-text) !important;
                    }
                    .mpl-lora-actions .mpl-mini-btn.edit {
                        background: transparent !important;
                        color: var(--ma-muted) !important;
                    }
                    .mpl-lora-actions .mpl-mini-btn.edit:hover {
                        color: var(--ma-accent) !important;
                        border-color: rgba(108,140,255,0.45) !important;
                    }
                    .mpl-lora-actions .mpl-mini-btn.del:hover {
                        background: rgba(239,107,125,0.14) !important;
                        border-color: rgba(239,107,125,0.45) !important;
                        color: var(--ma-danger) !important;
                    }
                    /* 底部按钮：添加/预设/下载 更宽，颜色/设置 平分剩余 */
                    .mpl-footer .mpl-btn-add,
                    .mpl-footer .mpl-btn-preset,
                    .mpl-footer .mpl-btn-metadata,
                    .mpl-footer .mpl-btn-lorastring { flex: 1.7 1 0 !important; min-width: 0 !important; }
                    .mpl-footer .mpl-btn-icon { flex: 1 1 0 !important; min-width: 0 !important; }
                    /* LORA 串导入弹窗里的权重标签 */
                    .mpl-lorastring-weight { cursor: pointer; font-family: Consolas, monospace; }
                    .mpl-lorastring-weight:hover { filter: brightness(1.25); }
                    .mpl-footer button {
                        display: inline-flex !important;
                        align-items: center !important;
                        justify-content: center !important;
                        gap: 6px !important;
                        white-space: nowrap !important;
                        overflow: hidden !important;
                    }
                    .mpl-footer button svg { flex: 0 0 auto !important; }
                    .mpl-footer button span {
                        overflow: hidden; text-overflow: ellipsis;
                    }
                    /* 底部按钮挤不下时（窄节点）隐掉图标、收紧内边距，保证 7 个按钮的文字完整 */
                    .mpl-footer { container-type: inline-size; }
                    @container (max-width: 780px) {
                        .mpl-footer button svg { display: none !important; }
                        .mpl-footer button { font-size: 11.5px !important; padding-left: 4px !important; padding-right: 4px !important; gap: 0 !important; }
                    }
                    /* 大图预览遮罩圆角 */
                    .mpl-img-preview-overlay { background: rgba(10,11,16,0.82) !important; }
                    /* 右键菜单（若按通用按钮渲染）统一圆角 */
                    /* 滚动条美化 */
                    .mpl-list-scroll::-webkit-scrollbar { width: 8px; }
                    .mpl-list-scroll::-webkit-scrollbar-thumb {
                        background: rgba(255,255,255,0.14); border-radius: 8px;
                    }
                    .mpl-list-scroll::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.24); }
                    .mpl-list-scroll::-webkit-scrollbar-track { background: transparent; }
                    /* =================== end MA-SKIN =================== */

                    /* ===================== MA-SKIN-ADD : 添加Lora弹窗（参考面板风格） ===================== */
                    .mpl-add-pathchip {
                        display:inline-flex;align-items:center;height:24px;padding:0 10px;
                        border:1px solid #3b3c46;border-radius:999px;background:#2a2b34;
                        color:#c8cad6;font-size:11.5px;cursor:pointer;
                        transition:border-color .13s,background-color .13s,color .13s;
                    }
                    .mpl-add-pathchip:hover { border-color:rgba(108,140,255,0.5); background:rgba(108,140,255,0.14); color:#cfd8ff; }
                    .mpl-add-pathchip.is-active { border-color:rgba(108,140,255,0.5); background:rgba(108,140,255,0.16); color:#6c8cff; }
                    .mpl-add-sep { color:#5a5c68; }
                    .mpl-add-scroll::-webkit-scrollbar { width:9px; }
                    .mpl-add-scroll::-webkit-scrollbar-thumb { background:rgba(255,255,255,0.14); border-radius:8px; }
                    .mpl-add-scroll::-webkit-scrollbar-thumb:hover { background:rgba(255,255,255,0.24); }
                    /* 添加/替换 LoRA 弹窗网格：固定卡片尺寸，防止单张卡片铺满整窗 */
                    .mpl-add-scroll {
                        display: grid !important;
                        grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)) !important;
                        grid-auto-rows: 150px !important;
                        gap: 10px !important;
                        align-content: start !important;
                    }
                    .mpl-add-scroll > * {
                        min-width: 0 !important;
                        min-height: 0 !important;
                        width: 100% !important;
                        height: 100% !important;
                    }
                    /* =================== end MA-SKIN-ADD =================== */

                    /* ===================== MA-COLOR : 颜色可自定义（选中/文件夹/多选态） ===================== */
                    /* 颜色变量挂到容器，设置界面写入这里 */
                    .mpl-lora-row.mpl-selected {
                        background: var(--lora-sel-bg, var(--ma-color-select-bg, var(--ma-accent-soft))) !important;
                        border-color: var(--lora-sel-border, var(--ma-color-select-border, rgba(108,140,255,0.42))) !important;
                        border-left: 3px solid var(--lora-sel-bar, var(--ma-color-select-bar, var(--ma-accent))) !important;
                    }
                    .mpl-lora-row.mpl-selected .mpl-lora-name {
                        color: var(--lora-sel-text, var(--ma-color-select-text, #eef1ff)) !important;
                    }
                    /* 文件夹自定义颜色：
                       --folder-bg      外文件夹颜色（整个卡片背景）
                       --folder-head-bg 里文件夹颜色（标题栏背景）
                       --folder-c       左侧强调色条
                       均支持全局默认回退（--folder-def-* 由 applyFolderColorSettings 写到容器） */
                    .mpl-folder-row {
                        border-left: 4px solid transparent !important;
                        background: var(--folder-bg, var(--folder-def-outer, transparent)) !important;
                    }
                    /* 文件夹左条：仅当该文件夹内有 LoRA 被选中时才显示 */
                    .mpl-folder-row.has-sel {
                        border-left: 4px solid var(--folder-c, var(--folder-def-bar, var(--ma-accent))) !important;
                    }
                    .mpl-folder-row.has-loaded:not(.ignored) > .mpl-folder-header {
                        background: var(--folder-loaded-color, #2f6fc7) !important;
                    }
                    .mpl-folder-ignore {
                        width: 22px !important; height: 22px !important;
                        padding: 0 !important; margin: 0 2px !important;
                        box-sizing: border-box !important;
                        display: inline-flex !important; align-items: center !important; justify-content: center !important;
                        line-height: 0 !important;
                        background: transparent !important;
                        border: 2px solid transparent !important;
                        border-radius: 50% !important;
                        color: var(--folder-normal-color, var(--folder-ignore-color, #8fb8e8)) !important;
                    }
                    /* 未忽略态的眼睛沿用「已忽略」那套绘制：同一支 Lucide 眼睛、同样 14px、同样默认 1.7 线宽，只是不画斜杠 */
                    .mpl-folder-ignore svg { display: block !important; flex: 0 0 auto !important; vertical-align: middle !important; shape-rendering: geometricPrecision !important; }
                    /* 未忽略态也画圆环：环线与内部铺色都取自眼睛自身的颜色，尺寸与「已忽略」的圆底一致 */
                    .mpl-folder-ignore:not(.active) {
                        --_mpl-eye-c: var(--folder-normal-color, var(--folder-ignore-color, #8fb8e8));
                        border-color: color-mix(in srgb, var(--_mpl-eye-c) 75%, transparent) !important;
                        background: color-mix(in srgb, var(--_mpl-eye-c) 26%, transparent) !important;
                    }
                    .mpl-folder-caret svg * { stroke-width: 4 !important; }
                    .mpl-folder-ignore:not(.active):hover {
                        background: color-mix(in srgb, var(--_mpl-eye-c) 40%, transparent) !important;
                        border-color: color-mix(in srgb, var(--_mpl-eye-c) 92%, transparent) !important;
                        color: var(--folder-normal-color, var(--folder-ignore-color, #8fb8e8)) !important;
                    }
                    .mpl-folder-ignore.active:hover {
                        background: color-mix(in srgb, var(--folder-ignore-color, #8fb8e8) 40%, transparent) !important;
                        border-color: var(--folder-ignore-color, rgba(159,200,242,0.72)) !important;
                    }
                    .mpl-folder-ignore.active {
                        background: color-mix(in srgb, var(--folder-ignore-color, #8fb8e8) 30%, transparent) !important;
                        border-color: var(--folder-ignore-color, rgba(159,200,242,0.72)) !important;
                        border-radius: 50% !important;
                        color: var(--folder-ignore-color, #b7dbff) !important;
                    }
                    .mpl-folder-header > input[type="checkbox"] {
                        appearance: none !important; -webkit-appearance: none !important;
                        width: 18px !important; height: 18px !important;
                        box-sizing: border-box !important;
                        border: 2px solid #7f8ca5 !important; border-radius: 5px !important;
                        background: transparent !important; position: relative !important;
                        cursor: pointer !important; flex: 0 0 auto !important;
                    }
                    .mpl-folder-header > input[type="checkbox"]:checked,
                    .mpl-folder-header > input[type="checkbox"]:indeterminate {
                        background: var(--ma-accent, #7f9fe8) !important;
                        border-color: var(--ma-accent, #7f9fe8) !important;
                    }
                    .mpl-folder-header > input[type="checkbox"]:checked::after {
                        content: ""; position: absolute; inset: 1px;
                        background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M3 8.5l3 3 6.5-6.5' fill='none' stroke='%23fff' stroke-width='4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center / 12px 12px no-repeat;
                    }
                    .mpl-folder-header > input[type="checkbox"]:indeterminate::after {
                        content: ""; position: absolute; left: 3px; top: 6px;
                        width: 9px; height: 3px; background: #fff; border-radius: 999px;
                    }
                    .mpl-folder-row.ignored {
                        /* 必须同样是 4px：普通态是 4px 透明实线，这里若用 5px，切换忽略时整行内容会横向错 1px */
                        border-left: 4px dashed var(--folder-ignore-color, #8fb8e8) !important;
                        background: color-mix(in srgb, var(--folder-ignore-color, #8fb8e8) 8%, transparent) !important;
                    }
                    .mpl-folder-row.ignored .mpl-folder-header {
                        background: color-mix(in srgb, var(--folder-ignore-color, #8fb8e8) 15%, transparent) !important;
                        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--folder-ignore-color, #8fb8e8) 35%, transparent) !important;
                    }
                    .mpl-folder-row.ignored .mpl-folder-title,
                    .mpl-folder-row.ignored .mpl-folder-title:hover { color: var(--folder-ignore-color, #9fc8f2) !important; }
                    .mpl-folder-row.ignored .mpl-folder-header input[type="checkbox"] { opacity: .45 !important; }
                    .mpl-folder-row.ignored .mpl-lora-row { opacity: .5 !important; }
                    /* 文件夹内的 LoRA 行左侧缩进，让 LoRA 左条与文件夹左条错开，视觉上分开 */
                    .mpl-folder-row .mpl-lora-row {
                        margin-left: 6px !important;
                    }
                    .mpl-folder-header {
                        background: var(--folder-head-bg, var(--folder-def-inner, linear-gradient(180deg, rgba(255,255,255,0.045), transparent))) !important;
                    }
                    /* 文件夹折叠条自定义（默认用强调色，用户可改） */
                    .mpl-folder-color-swatch {
                        width: 16px; height: 16px; border-radius: 4px; border: 1px solid rgba(255,255,255,0.35);
                        cursor: pointer; margin-right: 2px; flex: 0 0 auto;
                        position: relative; overflow: hidden;
                    }
                    .mpl-folder-color-swatch input[type="color"] {
                        position: absolute; inset: -4px; width: 28px; height: 28px;
                        border: none; padding: 0; background: none; cursor: pointer;
                    }
                    /* 多选计数工具条 */
                    .mpl-multisel-bar {
                        display: none; align-items: center; gap: 8px; flex-wrap: wrap;
                        margin: 2px 2px 4px; padding: 4px 10px; border-radius: 8px;
                        background: rgba(108,140,255,0.12); border: 1px solid rgba(108,140,255,0.32);
                        font-size: 12px; color: #cfd8ff;
                    }
                    .mpl-multisel-bar .mpl-multisel-count { font-weight: 600; color: #fff; }
                    .mpl-multisel-bar button {
                        padding: 3px 10px; font-size: 11.5px; border-radius: 6px; cursor: pointer;
                        background: #2a2b34; border: 1px solid #3b3c46; color: #c8cad6;
                    }
                    .mpl-multisel-bar button:hover { border-color: rgba(108,140,255,0.5); color: #cfd8ff; }
                    .mpl-multisel-bar .mpl-ms-primary { background: #6c8cff; border-color: #6c8cff; color: #fff; }
                    .mpl-ms-status { font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 46%; }
                    .mpl-multisel-bar.mpl-bar-detached {
                        background: rgba(239,107,125,0.10); border-color: rgba(239,107,125,0.45);
                    }
                    /* 设置按钮色块 */
                    .mpl-color-swatch-row { display: flex; align-items: center; gap: 10px; }
                    .mpl-color-swatch-row input[type="color"] {
                        width: 44px; height: 28px; border: 1px solid #555; border-radius: 5px;
                        background: #1a1a1a; cursor: pointer; padding: 1px;
                    }
                    /* =================== end MA-COLOR =================== */
                    /* 顶层拖拽排序高亮 / 插入线 */
                    .mpl-top-drop-active { box-shadow: 0 0 0 2px rgba(108,140,255,0.75) inset !important; border-radius: 8px; }
                    .mpl-top-drop-before { box-shadow: inset 0 4px 0 0 var(--mpl-folder-drop-color, #ffd166) !important; }
                    .mpl-top-drop-after { box-shadow: inset 0 -4px 0 0 var(--mpl-folder-drop-color, #ffd166) !important; }
                    .mpl-insert-line { height: 2px; background: #6c8cff; margin: 2px 4px; border-radius: 2px; }
                    .mpl-narrow .mpl-sidebar { flex: 0 0 92px !important; width: 92px !important; }
                    .mpl-narrow .mpl-side-head { padding: 6px 6px 4px !important; font-size: 10px !important; }
                    .mpl-narrow .mpl-side-group { padding: 2px 4px !important; font-size: 10.5px !important; gap: 2px !important; }
                    .mpl-narrow .mpl-side-count { display: none !important; }
                    .mpl-narrow .mpl-footer { flex-wrap: wrap !important; }
                    .mpl-tiny .mpl-sidebar { display: none !important; }
                `;
                document.head.appendChild(s);
            };

            // --- 数据处理与渲染逻辑 ---
            nodeType.prototype.updateWidget = function() {
                // 记住进入时的节点尺寸：本函数末尾会触发官方缺失模型扫描，
                // 那条链可能重算并压缩节点；这里保证更新只增不减，并把 DOM 宽度钉回节点宽度。
                const _mplSizeW = Array.isArray(this.size) ? Number(this.size[0]) : null;
                const _mplSizeH = Array.isArray(this.size) ? Number(this.size[1]) : null;
                const _mplRestoreSize = () => {
                    if (!Array.isArray(this.size)) return;
                    if (_mplSizeW !== null && Number.isFinite(_mplSizeW) && this.size[0] < _mplSizeW) {
                        this.size[0] = _mplSizeW;
                    }
                    if (_mplSizeH !== null && Number.isFinite(_mplSizeH) && this.size[1] < _mplSizeH) {
                        this.size[1] = _mplSizeH;
                    }
                    this._mplSyncDOMLayout?.();
                };

                // 数据入口统一规范化：无论哪条路径新增/改动 LoRA，写 prompt 前都补齐 enabled
                mplNormalizeLoraData(this.loraData);
                if (MPL_LAST_REPAIRS && mplIsDebugEnabled()) {
                    console.warn(`[MA Loader] 已补全 ${MPL_LAST_REPAIRS} 个 LoRA 的 enabled 字段（来源可能有字段缺失）`);
                }
                if (!this._stackWidget) {
                    this._stackWidget = this.widgets?.find(w => w.name === "lora_stack");
                }
                if (this._stackWidget) {
                    const stack = [];
                    // 总开关关闭时，仅在下发数据里屏蔽触发词，不改动 loraData 里各行的小开关状态
                    const masked = this.triggerMaster === false;
                    const pushLora = (l) => {
                        if (!l || !mplLoraEnabled(l)) return;
                        stack.push(masked ? Object.assign({}, l, { triggerEnabled: false }) : l);
                    };
                    if(this.loraData.folders) {
                        this.loraData.folders.forEach(f => {
                            // 忽略的文件夹：内部 LoRA 不参与加载，但各自的 enabled 勾选状态保持不变
                            if (f.ignored) return;
                            (f.loras || []).forEach(pushLora);
                        });
                    }
                    if(this.loraData.loras) {
                        (this.loraData.loras || []).forEach(pushLora);
                    }
                    this._stackWidget.value = JSON.stringify(stack);
                }
                
                // 更新 SDNQ 模式 widget
                if (!this._sdnqModeWidget) {
                    this._sdnqModeWidget = this.widgets?.find(w => w.name === "sdnq_mode");
                }
                if (this._sdnqModeWidget) {
                    const sdnqMode = this.sdnqMode || this.properties["sdnq_mode"] || "none";
                    this._sdnqModeWidget.value = sdnqMode;
                }

                // 更新自适应模式 widget
                if (!this._adaptiveModeWidget) {
                    this._adaptiveModeWidget = this.widgets?.find(w => w.name === "adaptive_mode");
                }
                const adaptiveBool = this.adaptiveMode === true || this.adaptiveMode === "true"
                    || this.properties["adaptive_mode"] === true || this.properties["adaptive_mode"] === "true";
                if (this._adaptiveModeWidget) {
                    this._adaptiveModeWidget.value = String(adaptiveBool);
                }

                // 更新 Klein 模式 widget
                if (!this._kleinModeWidget) {
                    this._kleinModeWidget = this.widgets?.find(w => w.name === "klein_mode");
                }
                if (this._kleinModeWidget) {
                    const kleinMode = this.kleinMode || this.properties["klein_mode"] || "auto";
                    this._kleinModeWidget.value = kleinMode;
                }

                // 更新 Anima 2.9B 模式 widget
                if (!this._animaModeWidget) {
                    this._animaModeWidget = this.widgets?.find(w => w.name === "anima_mode");
                }
                if (this._animaModeWidget) {
                    const animaMode = this.animaMode || this.properties["anima_mode"] || "none";
                    this._animaModeWidget.value = animaMode;
                }

                this.properties["lora_data_state"] = JSON.stringify(this.loraData);
                // 老版本用 loraData.selected 记录多选；现改为 enabled 即选中，清掉遗留字段
                if (this.loraData.selected) delete this.loraData.selected;
                // 持久化顶层穿插顺序（folder/lora 混排）
                this._syncTopLayout && this._syncTopLayout();
                this.properties["top_layout"] = JSON.stringify(this._topLayout || []);
                this.properties["sdnq_mode"] = this.sdnqMode || "none";
                this.properties["klein_mode"] = this.kleinMode || "auto";
                this.properties["anima_mode"] = this.animaMode || "none";
                // 与隐藏 widget、设置弹窗一致：始终用严格布尔，避免 "false" 字符串导致 !adaptiveMode 误判
                this.adaptiveMode = adaptiveBool;
                this.properties["adaptive_mode"] = adaptiveBool;
                this.properties["trigger_master"] = this.triggerMaster !== false;
                // Re-run ComfyUI's official missing-model pipeline immediately
                // after any LoRA list/widget change.
                mplUpdateMissingLoraState(this);
                mplSyncModelValidationWidgets(this);
                mplRefreshOfficialMissingModels();
                // 立即 + 下一帧 + 稍后各恢复一次，覆盖同步/异步两条尺寸重算路径。
                _mplRestoreSize();
                requestAnimationFrame(_mplRestoreSize);
                setTimeout(_mplRestoreSize, 80);
            };

            // 端口定义以当前节点为准：本版本恢复了 clip 输入/输出（CLIP 权重真正生效）。
            // 旧工作流加载时前端会按保存的数据恢复旧端口，这里按名称重建回当前定义。
            nodeType.prototype._mplRepairLegacyPorts = function() {
                if (!this.inputs) this.inputs = [];
                // 确保 clip 输入存在（旧图保存时可能没有该端口）。
                // addInput 第三参在新版前端是 options 对象，这里只用两参数追加到末尾；
                // 输入按 name 连线和执行，顺序无关。
                if (!this.inputs.some(i => i && i.name === "clip")) {
                    if (typeof this.addInput === "function") {
                        this.addInput("clip", "CLIP");
                    }
                }
                const canonical = [
                    ["model", "MODEL"],
                    ["触发词输出", "STRING"],
                    ["lora串输出", "MAGIC_LORA_CHAIN"],
                    ["clip", "CLIP"],
                ];
                if (!Array.isArray(this.outputs)) return;
                const same = this.outputs.length === canonical.length
                    && this.outputs.every((o, i) => o && o.name === canonical[i][0] && o.type === canonical[i][1]);
                if (same) return;
                if (!this.graph) return;

                // 先记下要保留的连接（按名称），重建后再接回去
                const targets = [];
                this.outputs.forEach((o) => {
                    if (!o || !Array.isArray(o.links)) return;
                    o.links.forEach((id) => {
                        const links = this.graph.links;
                        const L = links && (links[id] || (typeof links.get === "function" ? links.get(id) : null));
                        if (!L) return;
                        targets.push({ name: o.name, target_id: L.target_id, target_slot: L.target_slot });
                    });
                });
                while (this.outputs.length) this.removeOutput(this.outputs.length - 1);
                canonical.forEach(([name, type]) => this.addOutput(name, type));
                if (typeof this.connect === "function") {
                    // 旧端口名映射到新端口名，重命名后连线不丢
                    const renameMap = { "tags_output": "触发词输出" };
                    targets.forEach((t) => {
                        const targetName = renameMap[t.name] || t.name;
                        const idx = canonical.findIndex((c) => c[0] === targetName);
                        if (idx < 0) return; // 旧 clip / lora_preview 输出等：直接丢弃
                        const target = this.graph.getNodeById(t.target_id);
                        if (target) this.connect(idx, target, t.target_slot);
                    });
                }
                this.setDirtyCanvas?.(true, true);
            };

            const onConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function(w) {
                const r = onConfigure ? onConfigure.apply(this, arguments) : undefined;
                
                // 确保lora_stack widget保持隐藏（参考zml代码的方式）
                if (this.widgets) {
                    const stackWidget = this.widgets.find(w => w.name === "lora_stack");
                    if (stackWidget) {
                        stackWidget.hidden = true;
                        stackWidget.computeSize = () => [0, 0];
                    }
                    // 移除 lora_stack 的输入端口（防止用户误连接）
                    const stackInputIdx = this.inputs?.findIndex(i => i.name === "lora_stack");
                    if (stackInputIdx >= 0) {
                        this.removeInput(stackInputIdx);
                    }
                    // 兼容旧工作流的 int8_mode widget（占位隐藏，节点已忽略其值）
                    const int8ModeWidget = this.widgets.find(w => w.name === "int8_mode");
                    if (int8ModeWidget) {
                        int8ModeWidget.hidden = true;
                        int8ModeWidget.computeSize = () => [0, 0];
                        int8ModeWidget.value = "none";
                    }
                    const sdnqModeWidget = this.widgets.find(w => w.name === "sdnq_mode");
                    if (sdnqModeWidget) {
                        sdnqModeWidget.hidden = true;
                        sdnqModeWidget.computeSize = () => [0, 0];
                    }
                    const adaptiveModeWidget = this.widgets.find(w => w.name === "adaptive_mode");
                    if (adaptiveModeWidget) {
                        adaptiveModeWidget.hidden = true;
                        adaptiveModeWidget.computeSize = () => [0, 0];
                    }
                    const kleinModeWidget = this.widgets.find(w => w.name === "klein_mode");
                    if (kleinModeWidget) {
                        kleinModeWidget.hidden = true;
                        kleinModeWidget.computeSize = () => [0, 0];
                    }
                    const animaModeWidget = this.widgets.find(w => w.name === "anima_mode");
                    if (animaModeWidget) {
                        animaModeWidget.hidden = true;
                        animaModeWidget.computeSize = () => [0, 0];
                    }
                }
                
                // 恢复 SDNQ 模式设置
                if (this.properties["sdnq_mode"] !== undefined) {
                    this.sdnqMode = String(this.properties["sdnq_mode"] || "none");
                } else {
                    this.sdnqMode = "none";
                    this.properties["sdnq_mode"] = "none";
                }

                // 恢复自适应模式设置
                if (this.properties["adaptive_mode"] !== undefined) {
                    this.adaptiveMode = this.properties["adaptive_mode"] === true || this.properties["adaptive_mode"] === "true";
                } else {
                    this.adaptiveMode = false;
                    this.properties["adaptive_mode"] = false;
                }
                // 恢复触发词总开关（缺省为开）
                this.triggerMaster = this.properties["trigger_master"] !== false;
                // 恢复 Klein 模式设置
                if (this.properties["klein_mode"] !== undefined) {
                    this.kleinMode = String(this.properties["klein_mode"] || "auto");
                } else {
                    this.kleinMode = "auto";
                    this.properties["klein_mode"] = "auto";
                }
                // 恢复 Anima 2.9B 模式设置（优先隐藏 widget 的 widgets_values，其次 properties）
                const animaWidgetVal = (this.widgets?.find(w => w.name === "anima_mode") || this._animaModeWidget)?.value;
                if (animaWidgetVal !== undefined && animaWidgetVal !== "") {
                    this.animaMode = String(animaWidgetVal);
                } else if (this.properties["anima_mode"] !== undefined) {
                    this.animaMode = String(this.properties["anima_mode"] || "none");
                } else {
                    this.animaMode = "none";
                }
                this.properties["anima_mode"] = this.animaMode;

                // 恢复布局设置（从 properties 读取，确保刷新浏览器后仍生效）
                const layoutDefaults = {
                    weightStyle: "slider",
                    sliderStep: 0.05,
                    sliderMin: -2,
                    sliderMax: 2,
                    sliderWidth: 110,
                    showWeightValue: true,
                    snapToZero: true,
                    hideClip: true,
                    hideRecWeight: false,   // 本机补丁：恢复1.0.6默认显示推荐权重列
                };
                if (this.properties["layout_settings"] && typeof this.properties["layout_settings"] === "object") {
                    this.layoutSettings = Object.assign({}, layoutDefaults, this.properties["layout_settings"]);
                } else {
                    this.layoutSettings = Object.assign({}, layoutDefaults);
                }
                
                if (this.properties["lora_data_state"]) {
                    try { 
                        this.loraData = mplNormalizeLoraData(JSON.parse(this.properties["lora_data_state"]));
                        // 恢复顶层穿插顺序
                        if (this.properties["top_layout"]) {
                            try { this._topLayout = JSON.parse(this.properties["top_layout"]) || []; } catch(e) { this._topLayout = []; }
                        }
                    } catch(e) {}
                } else if (this.widgets_values && this.widgets_values[2]) {
                    try {
                        const stack = JSON.parse(this.widgets_values[2]);
                        this.loraData = { 
                            folders: [], 
                            loras: stack.map(l => ({
                                ...l, 
                                enabled: true, 
                                note: l.note || "",
                                triggerWords: l.triggerWords || "",
                            })) 
                        };
                    } catch(e) {}
                }
                // 兼容旧工作流：旧的 int8_mode widget（widgets_values[3]）保留占位，但其值已被忽略
                // （ComfyUI 官方 model_patcher.py 现在直接处理 INT8/FP8 等量化权重，无需自定义模式）
                if (this.widgets_values && this.widgets_values.length > 3 && this.widgets_values[3] !== undefined && this.widgets_values[3] !== "") {
                    // 不读取 this.widgets_values[3]，仅覆盖占位 widget 的值，确保不污染后续索引
                    if (this._int8ModeWidget) this._int8ModeWidget.value = "none";
                }

                // 从 widgets_values 恢复 SDNQ 模式（如果存在）
                if (this.widgets_values && this.widgets_values.length > 4 && this.widgets_values[4] !== undefined && this.widgets_values[4] !== "") {
                    this.sdnqMode = this.widgets_values[4];
                    this.properties["sdnq_mode"] = this.sdnqMode;
                }

                // 只从 widgets_values 恢复自适应模式（如果存在）
                const wAdaptive = this.widgets_values?.[5];
                const wAdaptiveHasValue = wAdaptive !== undefined && wAdaptive !== "";
                if (this.widgets_values && this.widgets_values.length > 5 && wAdaptiveHasValue) {
                    this.adaptiveMode = wAdaptive === "true" || wAdaptive === true;
                    this.properties["adaptive_mode"] = this.adaptiveMode;
                }

                // 从 widgets_values 恢复 Klein 模式（如果存在）
                const wKlein = this.widgets_values?.[6];
                const wKleinHasValue = wKlein !== undefined && wKlein !== "";
                if (this.widgets_values && this.widgets_values.length > 6 && wKleinHasValue) {
                    this.kleinMode = this.widgets_values[6];
                    this.properties["klein_mode"] = this.kleinMode;
                }

                // 归一化/自动修复旧工作流的模式字段（旧版本可能写入 true/false 等无效值）
                const normalizeSdnq = (v) => v === "sdnq" ? "sdnq" : "none";
                const normalizeKlein = (v) => v === "klein" ? "klein" : (v === "auto" ? "auto" : "none");

                const fixedSdnq = normalizeSdnq(this.sdnqMode ?? this.properties["sdnq_mode"]);
                if (fixedSdnq !== (this.sdnqMode ?? this.properties["sdnq_mode"])) {
                    this.sdnqMode = fixedSdnq;
                    this.properties["sdnq_mode"] = fixedSdnq;
                    if (this._sdnqModeWidget) this._sdnqModeWidget.value = fixedSdnq;
                }

                const fixedKlein = normalizeKlein(this.kleinMode ?? this.properties["klein_mode"]);
                if (fixedKlein !== (this.kleinMode ?? this.properties["klein_mode"])) {
                    this.kleinMode = fixedKlein;
                    this.properties["klein_mode"] = fixedKlein;
                    if (this._kleinModeWidget) this._kleinModeWidget.value = fixedKlein;
                }

                // 自动修复旧工作流：某些旧版本会把 adaptive_mode 错误保存成 true
                // 修复条件：properties 里是 true，但 widgets_values[5] 为空/false（说明不是用户显式选的自适应）
                if ((this.properties["adaptive_mode"] === true || this.properties["adaptive_mode"] === "true")
                    && (!wAdaptiveHasValue || wAdaptive === "false" || wAdaptive === false)) {
                    this.adaptiveMode = false;
                    this.properties["adaptive_mode"] = false;
                    if (this._adaptiveModeWidget) this._adaptiveModeWidget.value = "false";
                }

                // 恢复颜色设置（LoRA 选中色 + 文件夹默认色）：否则重启/重载工作流后颜色被重置
                {
                    const savedColors = this.properties["color_settings"];
                    const colorDefaults = { selectBg: "#2b3b5e", selectBar: "#6c8cff", selectText: "#eef1ff" };
                    this.colorSettings = (savedColors && typeof savedColors === "object")
                        ? Object.assign({}, colorDefaults, savedColors)
                        : colorDefaults;
                    const savedFolderColors = this.properties["folder_color_settings"];
                    const folderColorDefaults = { outer: "", inner: "", bar: "", ignore: "", normal: "", loaded: "" };
                    this.folderColorSettings = (savedFolderColors && typeof savedFolderColors === "object")
                        ? Object.assign({}, folderColorDefaults, savedFolderColors)
                        : folderColorDefaults;
                }

                // 最后统一同步一次，确保 properties / 隐藏 widget 一致并写回工作流
                this.updateWidget?.();
                this.applyColorSettings?.();
                this.applyFolderColorSettings?.();
                {
                    const minW = this.minWidth || (MPL_MIN_W + 20);
                    const curW = Number(this.size?.[0]) || 0;
                    const curH = Number(this.size?.[1]) || 0;
                    if (curW > 0 && (curW < minW - 0.5 || curH < MPL_MIN_H - 0.5)) {
                        this.size[0] = Math.max(curW, minW);
                        this.size[1] = Math.max(curH, MPL_MIN_H);
                    }
                }
                this._mplSyncDOMLayout?.();
                
                setTimeout(() => {
                    this.createDOMInterface();
                    this.renderEmbeddedList();
                    this._updateKleinBanner?.();
                    mplUpdateMissingLoraState(this);
                    mplSyncModelValidationWidgets(this);
                    this._mplSyncDOMLayout?.();
                    this._mplScheduleLayoutSync?.();
                    this._mplGuardLayout?.();
                    this._mplRepairLegacyPorts?.();
                    void loadLoraNameList();
                }, 100);
                return r;
            };

            const onNodeRemoved = nodeType.prototype.onRemoved;
            nodeType.prototype.onRemoved = function() {
                const r = onNodeRemoved ? onNodeRemoved.apply(this, arguments) : undefined;
                // 清理布局同步定时器与 ResizeObserver
                if (this._mplLayoutSyncTimers) {
                    this._mplLayoutSyncTimers.forEach(t => clearTimeout(t));
                    this._mplLayoutSyncTimers = null;
                }
                if (this._mplResizeObserver) {
                    try { this._mplResizeObserver.disconnect(); } catch (e) {}
                    this._mplResizeObserver = null;
                }
                if (this._mplGuardTimer) {
                    clearInterval(this._mplGuardTimer);
                    this._mplGuardTimer = null;
                }
                this._mplGuardInstalled = false;
                this._mplGuardBusy = false;
                // 清理预览图和定时器
                if (this._previewTimeout) {
                    clearTimeout(this._previewTimeout);
                    this._previewTimeout = null;
                }
                if (this._previewDiv) {
                    this._previewDiv.remove();
                    this._previewDiv = null;
                }
                // Removing a node can resolve its missing-LoRA error without
                // touching any widget, so rescan the error record immediately.
                setTimeout(() => mplRefreshOfficialMissingModels(), 0);
                // 额外清理所有预览图（防止遗漏）
                const previews = document.querySelectorAll('.mpl-lora-preview');
                previews.forEach(preview => preview.remove());
                return r;
            };

            // 应用颜色设置到容器（CSS 变量）
            nodeType.prototype.applyColorSettings = function() {
                const c = this.colorSettings || {};
                const root = this.embeddedContainer || (this.listContainer ? this.listContainer.closest(".mpl-embedded-container") : null) || this.listContainer;
                if (!root || !root.style) return;
                if (c.selectBg) root.style.setProperty("--ma-color-select-bg", c.selectBg);
                if (c.selectBar) root.style.setProperty("--ma-color-select-border", c.selectBar + "88");
                if (c.selectBar) root.style.setProperty("--ma-color-select-bar", c.selectBar);
                if (c.selectText) root.style.setProperty("--ma-color-select-text", c.selectText);
            };
            // 全局默认文件夹颜色：写到容器 --folder-def-*（供未单独设置颜色的文件夹回退）
            nodeType.prototype.applyFolderColorSettings = function() {
                const f = this.folderColorSettings || {};
                const root = this.embeddedContainer || (this.listContainer ? this.listContainer.closest(".mpl-embedded-container") : null) || this.listContainer;
                if (!root || !root.style) return;
                if (f.outer) root.style.setProperty("--folder-def-outer", f.outer);
                else root.style.removeProperty("--folder-def-outer");
                if (f.inner) root.style.setProperty("--folder-def-inner", f.inner);
                else root.style.removeProperty("--folder-def-inner");
                if (f.bar) root.style.setProperty("--folder-def-bar", f.bar);
                else root.style.removeProperty("--folder-def-bar");
                if (f.ignore) root.style.setProperty("--folder-ignore-color", f.ignore);
                else root.style.removeProperty("--folder-ignore-color");
                if (f.normal && f.normal !== "#8b8d9b") root.style.setProperty("--folder-normal-color", f.normal);
                else root.style.removeProperty("--folder-normal-color");
                if (f.loaded) root.style.setProperty("--folder-loaded-color", f.loaded);
                else root.style.removeProperty("--folder-loaded-color");
            };
            // =============== 选中状态 = 是否参与加载（容器级 loraData.selected 仅作旧工作流清理） ===============
            nodeType.prototype._ensureMultiSelectState = function() {
                if (!this.loraData.selected || typeof this.loraData.selected !== "object") {
                    this.loraData.selected = {};
                }
                return this.loraData.selected;
            };
            nodeType.prototype._msKey = function(lora) {
                return String((lora && (lora.name || lora.id)) || "");
            };
            // 选中行 = enabled=true，即参与本次加载
            nodeType.prototype._isMultiSelected = function(container, lora) {
                return !!lora && mplLoraEnabled(lora);
            };
            nodeType.prototype._addMultiSelected = function(container, lora) {
                if (lora) lora.enabled = true;
            };
            nodeType.prototype._removeMultiSelected = function(container, lora) {
                if (lora) lora.enabled = false;
            };
            nodeType.prototype._getMultiSelectedLoras = function() {
                const all = [];
                (this.loraData.loras || []).forEach(l => all.push(l));
                (this.loraData.folders || []).forEach(f => {
                    if (f.ignored) return;
                    (f.loras || []).forEach(l => all.push(l));
                });
                return all.filter(l => l && mplLoraEnabled(l));
            };
            nodeType.prototype._clearMultiSelect = function() {
                this.loraData.selected = {};
            };
            // 刷新多选相关 UI（工具条计数 / 文件夹全选框三态），不整表重绘
            nodeType.prototype._refreshMultiSelectUI = function() {
                const n = this._getMultiSelectedLoras().length;
                const bar = this.listContainer && this.listContainer.querySelector(".mpl-multisel-bar");
                if (bar) {
                    bar.style.display = "flex";
                    // 更新状态文案（固定提示，始终显示）
                    const label = bar.querySelector(".mpl-ms-label");
                    if (label) {
                        if (n > 0) {
                            label.innerHTML = '已启用 <span class="mpl-multisel-count">' + n + '</span> 个 LoRA';
                        } else {
                            label.innerHTML = '<span style="color:#8891a8;">未启用（不会加载）</span>';
                        }
                    }
                }
                // 文件夹全选框三态
                if (this.listContainer) {
                    const fRows = this.listContainer.querySelectorAll(".mpl-folder-row");
                    fRows.forEach((fDiv) => {
                        const cb = fDiv.querySelector(':scope > .mpl-folder-header > input[type="checkbox"]');
                        if (!cb) return;
                        const idx = parseInt(fDiv.dataset.fidx, 10);
                        const folder = this.loraData.folders[idx];
                        if (!folder) return;
                        const total = (folder.loras || []).length;
                        const cnt = (folder.loras || []).filter(l => this._isMultiSelected(folder, l)).length;
                        cb.checked = total > 0 && cnt === total;
                        cb.indeterminate = cnt > 0 && cnt < total;
                        // 文件夹左条：有任一 LoRA 被选中才显示
                        if (cnt > 0) fDiv.classList.add("has-sel");
                        else fDiv.classList.remove("has-sel");
                        if (cnt > 0 && !folder.ignored) fDiv.classList.add("has-loaded");
                        else fDiv.classList.remove("has-loaded");
                    });
                }
                if (this.updateWidget) this.updateWidget();
            };
            // 顶部多选工具条
            nodeType.prototype._buildMultiSelectBar = function() {
                const bar = document.createElement("div");
                bar.className = "mpl-multisel-bar";
                const n = this._getMultiSelectedLoras().length;
                bar.style.display = "flex";
                const label = document.createElement("span");
                label.className = "mpl-ms-label";
                if (n > 0) {
                    label.innerHTML = '已启用 <span class="mpl-multisel-count">' + n + '</span> 个 LoRA';
                } else {
                    label.innerHTML = '<span style="color:#8891a8;">未启用（不会加载）</span>';
                }
                bar.appendChild(label);
                // 触发词总开关：只屏蔽/恢复触发词输出，不改动每行小开关的状态
                const masterOn = this.triggerMaster !== false;
                const masterBtn = document.createElement("button");
                masterBtn.type = "button";
                masterBtn.className = "mpl-ms-master";
                masterBtn.innerHTML = mplIcon("tag", 12) + '<span style="margin-left:5px;">' + mplT("触发词总开关：") + (masterOn ? mplT("开") : mplT("关")) + '</span>';
                masterBtn.title = masterOn
                    ? "触发词正在输出。单击屏蔽所有触发词（不影响各行小开关的状态）"
                    : "所有触发词已被屏蔽。单击恢复输出（各行小开关状态保持不变）";
                masterBtn.style.cssText = "margin-left:auto;display:inline-flex;align-items:center;font-size:11px;padding:2px 9px;border-radius:999px;cursor:pointer;white-space:nowrap;" +
                    (masterOn
                        ? "background:rgba(108,140,255,0.16);border:1px solid rgba(108,140,255,0.5);color:#cfd8ff;"
                        : "background:rgba(255,255,255,0.04);border:1px solid #3b3c46;color:#8891a8;");
                masterBtn.onclick = (e) => {
                    e.stopPropagation();
                    this.triggerMaster = (this.triggerMaster === false);
                    this.updateWidget();
                    this.renderEmbeddedList();
                };
                masterBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                bar.appendChild(masterBtn);
                this._mplRefreshStatusBar(bar);
                return bar;
            };

            // 节点是否真的接进工作流（输出有下游 / model 输入有上游）
            nodeType.prototype._mplLinkStatus = function() {
                const outs = this.outputs || [];
                const outCount = (i) => {
                    const o = outs[i];
                    return o && Array.isArray(o.links) ? o.links.length : 0;
                };
                const anyOut = outs.some((o, i) => outCount(i) > 0);
                const modelIn = (this.inputs || []).find(i => i.name === "model");
                const hasModelIn = !!(modelIn && modelIn.link !== null && modelIn.link !== undefined && modelIn.link !== false);
                let peers = 0, activePeer = null;
                try {
                    const same = (app?.graph?._nodes || []).filter(n => n && n !== this && (n.type === NODE_NAME || n.constructor?.type === NODE_NAME));
                    peers = same.length;
                    activePeer = same.find(n => {
                        const mIn = (n.inputs || []).find(i => i.name === "model");
                        const mOut = (n.outputs || [])[0];
                        return !!(mIn && mIn.link != null && mOut && Array.isArray(mOut.links) && mOut.links.length);
                    }) || null;
                } catch (e) {}
                const idText = this.id === undefined ? "" : `#${this.id}`;
                if (!anyOut) {
                    return {
                        text: `⚠ ${idText} 未接入：输出没有任何连线，改动不会执行`,
                        color: "#ff8b8b",
                        detached: true,
                        activePeer,
                        title: "本节点的所有输出都没连到下游，ComfyUI 不会执行它，在这里勾选/取消 LoRA 不会影响出图。" +
                            (peers > 0 ? `画布上还有 ${peers} 个同类加载器，请确认你改的是接到采样器的那个。` : ""),
                    };
                }
                if (!hasModelIn) {
                    return {
                        text: `⚠ ${idText} 未连接 model 输入，无法加载 LoRA`,
                        color: "#ff8b8b",
                        detached: true,
                        activePeer,
                        title: "链末端需要 model 输入才会应用 LoRA；请把上游模型接到本节点的 model 输入。",
                    };
                }
                if (outCount(0) === 0) {
                    return {
                        text: `⚠ ${idText} model 输出未连接，LoRA 不会进采样器`,
                        color: "#ffc266",
                        detached: true,
                        activePeer,
                        title: "本节点的 model 输出没有下游，LoRA 虽然会加载但不会传到采样器。",
                    };
                }
                return {
                    text: idText,
                    color: "#8891a8",
                    detached: false,
                    title: peers > 0 ? `画布上一共有 ${peers + 1} 个同类加载器，本节点已接入工作流。` : "本节点已接入工作流。",
                };
            };

            nodeType.prototype._mplRefreshStatusBar = function(bar) {
                const target = bar || this.listContainer?.querySelector(".mpl-multisel-bar");
                if (!target) return;
                let el = target.querySelector(".mpl-ms-status");
                if (!el) {
                    el = document.createElement("span");
                    el.className = "mpl-ms-status";
                    target.insertBefore(el, target.querySelector(".mpl-ms-master"));
                }
                const st = this._mplLinkStatus();
                el.textContent = st.text;
                el.style.color = st.color;
                el.title = st.title;
                target.classList.toggle("mpl-bar-detached", !!st.detached);

                let jump = target.querySelector(".mpl-ms-jump");
                if (st.detached && st.activePeer) {
                    if (!jump) {
                        jump = document.createElement("button");
                        jump.className = "mpl-ms-jump";
                        jump.type = "button";
                        jump.textContent = "定位生效节点 #" + st.activePeer.id;
                        jump.title = "画布上还有一个已接入工作流的加载器，点这里选中并居中它";
                        jump.style.cssText = "padding:2px 8px;font-size:11px;color:#ffd7d7;border-color:rgba(239,107,125,0.5);";
                        const peer = st.activePeer;
                        jump.onclick = (e) => {
                            e.stopPropagation();
                            try {
                                app.canvas?.centerOnNode?.(peer);
                                if (typeof app.canvas?.selectNode === "function") app.canvas.selectNode(peer);
                                else if (typeof app.canvas?.selectNodes === "function") app.canvas.selectNodes([peer]);
                                app.canvas?.setDirty?.(true, true);
                            } catch (err) {}
                        };
                        jump.addEventListener("pointerdown", (e) => e.stopPropagation());
                        target.insertBefore(jump, target.querySelector(".mpl-ms-master"));
                    }
                    jump.textContent = "定位生效节点 #" + st.activePeer.id;
                } else if (jump) {
                    jump.remove();
                }
            };

            const onConnectionsChangeOrig = nodeType.prototype.onConnectionsChange;
            nodeType.prototype.onConnectionsChange = function() {
                const r = onConnectionsChangeOrig ? onConnectionsChangeOrig.apply(this, arguments) : undefined;
                this._mplRefreshStatusBar();
                return r;
            };

            // ---------- 顶层统一布局（文件夹与散装 LoRA 自由穿插）----------
            // 每个文件夹/散装 lora 用稳定 _uid 标识，_topLayout 记录它们的先后顺序
            nodeType.prototype._uidFor = function(obj) {
                if (!obj._uid) {
                    obj._uid = "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
                }
                return obj._uid;
            };
            // 同步 _topLayout：补齐新对象、清除已删除对象，返回有序 token 列表
            nodeType.prototype._syncTopLayout = function() {
                const folders = this.loraData.folders || [];
                const loras = this.loraData.loras || [];
                if (!Array.isArray(this._topLayout)) this._topLayout = [];
                const valid = new Set();
                folders.forEach(f => valid.add("f:" + this._uidFor(f)));
                loras.forEach(l => valid.add("l:" + this._uidFor(l)));
                // 去除失效 token
                this._topLayout = this._topLayout.filter(tok => valid.has(tok));
                const present = new Set(this._topLayout);
                // 追加缺失（新加的文件夹/散装 lora 默认排到末尾）
                folders.forEach(f => { const k = "f:" + this._uidFor(f); if (!present.has(k)) { this._topLayout.push(k); present.add(k); } });
                loras.forEach(l => { const k = "l:" + this._uidFor(l); if (!present.has(k)) { this._topLayout.push(k); present.add(k); } });
                return this._topLayout;
            };
            // 把某个 token 移动到目标 token 的前/后
            nodeType.prototype._moveTopToken = function(srcTok, dstTok, after) {
                if (!this._topLayout) return;
                const arr = this._topLayout;
                const si = arr.indexOf(srcTok);
                if (si < 0) return;
                arr.splice(si, 1);
                let di = arr.indexOf(dstTok);
                if (di < 0) { arr.push(srcTok); return; }
                if (after) di += 1;
                arr.splice(di, 0, srcTok);
            };
            // 把 token 放到目标 token 前/后（可来自文件夹，先移除再插入）
            nodeType.prototype._mplPlaceToken = function(token, targetToken, after) {
                if (!Array.isArray(this._topLayout)) this._topLayout = [];
                const arr = this._topLayout;
                const si = arr.indexOf(token);
                if (si >= 0) arr.splice(si, 1);
                const di = arr.indexOf(targetToken);
                if (di < 0) { arr.push(token); return; }
                arr.splice(after ? di + 1 : di, 0, token);
            };
            // 在显示布局里把某个 LoRA 移到目标 LoRA 前/后（用于跨文件夹/根列表的精确插入）
            nodeType.prototype._mplInsertLoraByToken = function(movedLora, targetLora, after) {
                if (!movedLora || !targetLora) return;
                this._mplPlaceToken("l:" + this._uidFor(movedLora), "l:" + this._uidFor(targetLora), after);
            };
            // 顶层重排后销毁所有对象的 _uid 缓存？不需要：_uid 稳定即可
            nodeType.prototype.renderEmbeddedList = function() {
                if(!this.listContainer) return;
                mplNormalizeLoraData(this.loraData);
                
                // 清理所有预览图，避免重复显示
                // 走统一入口，顺便把单例内部状态（activeRow / div）一起重置，
                // 否则列表重绘后单例仍以为浮层还在（以前靠 250ms 心跳兜底）
                mplClearLoraPreview();
                
                const container = this.listContainer;
                // 重绘前记住滚动位置，避免点行/刷新后列表跳回顶部
                const _prevScrollTop = container.scrollTop;
                container.innerHTML = "";
                this._listEl = container;

                // 多选：初始化(this.loraData.selected)与顶部工具条
                this._ensureMultiSelectState();
                this.applyColorSettings();
                this.applyFolderColorSettings();
                container.appendChild(this._buildMultiSelectBar());

                // 统一布局渲染：文件夹与散装 LoRA 按 _topLayout 顺序穿插
                const _layout = this._syncTopLayout();
                const _folderByIdx = this.loraData.folders;
                const _rootLoras = this.loraData.loras;

                // 顶层拖拽排序辅助：给行/文件夹头部绑定拖拽，落到某 token 前/后
                const self = this;
                const _mkTopDragHandle = (handleEl, tok, dimEl, extra) => {
                    handleEl.draggable = true;
                    // 用属性赋值覆盖 createLoraRow 里原有的 ondragstart（避免双重触发）
                    handleEl.ondragstart = (e) => {
                        e.stopPropagation();
                        mplClearLoraPreview();
                        e.dataTransfer.setData("text/plain", JSON.stringify({ type: "top", tok: tok }));
                        e.dataTransfer.setData("application/x-top-drag", "true");
                        e.dataTransfer.effectAllowed = "move";
                        if (String(tok).startsWith("f:")) {
                            try { e.dataTransfer.setData("application/x-mpl-folder", JSON.stringify({ tok })); } catch (_) {}
                        }
                        if (extra) {
                            try { e.dataTransfer.setData(extra.mime, JSON.stringify(extra.value)); } catch (_) {}
                        }
                        self._currentTopDrag = tok;
                        if (dimEl) dimEl.style.opacity = "0.4";
                    };
                    handleEl.ondragend = () => {
                        if (dimEl) dimEl.style.opacity = "1";
                        self._currentTopDrag = null;
                        (self._listEl ? self._listEl.querySelectorAll(".mpl-insert-line") : []).forEach(el => el.remove());
                    };
                };
                const _clearTopMark = (el) => el.classList.remove("mpl-top-drop-active", "mpl-top-drop-before", "mpl-top-drop-after");
                const _bindTopDropTarget = (el, tok) => {
                    el.addEventListener("dragover", (e) => {
                        if (!self._currentTopDrag) return;
                        e.preventDefault();
                        _clearTopMark(el);
                        const rect = el.getBoundingClientRect();
                        el.classList.add((e.clientY - rect.top) > rect.height / 2 ? "mpl-top-drop-after" : "mpl-top-drop-before");
                    });
                    el.addEventListener("dragleave", () => _clearTopMark(el));
                    el.addEventListener("drop", (e) => {
                        const raw = e.dataTransfer.getData("text/plain");
                        if (!raw) return;
                        let data; try { data = JSON.parse(raw); } catch (_) { return; }
                        if (!data || data.type !== "top") return;
                        e.preventDefault(); e.stopPropagation();
                        _clearTopMark(el);
                        if (data.tok === tok) { self._currentTopDrag = null; return; }
                        const rect = el.getBoundingClientRect();
                        const after = (e.clientY - rect.top) > rect.height / 2;
                        self._moveTopToken(data.tok, tok, after);
                        self._currentTopDrag = null;
                        self.renderEmbeddedList();
                        self.updateWidget();
                    });
                };

                // 按布局顺序渲染
                _layout.forEach((tok) => {
                    if (tok.startsWith("f:")) {
                        const uid = tok.slice(2);
                        const fIdx = _folderByIdx.findIndex(f => this._uidFor(f) === uid);
                        if (fIdx < 0) return;
                        const folder = _folderByIdx[fIdx];
                        const fDiv = document.createElement("div");
                        fDiv.className = "mpl-folder-row" + (folder.ignored ? " ignored" : "");
                        fDiv.dataset.fidx = String(fIdx);
                        // 文件夹左条：只有本文件夹内有 LoRA 被选中时才显示
                        if ((folder.loras || []).some(l => this._isMultiSelected(folder, l))) {
                            fDiv.classList.add("has-sel");
                            if (!folder.ignored) fDiv.classList.add("has-loaded");
                        }
                        // 独立固定模式才用单条色；跟随全局时忽略，交由 --folder-def-* 统一控制
                        if (folder.colorMode !== "global") {
                            if (folder.color) fDiv.style.setProperty("--folder-c", folder.color);
                            if (folder.bgColor) fDiv.style.setProperty("--folder-bg", folder.bgColor);
                            if (folder.headBg) fDiv.style.setProperty("--folder-head-bg", folder.headBg);
                            if (folder.loadedHeadBg) fDiv.style.setProperty("--folder-loaded-color", folder.loadedHeadBg);
                        }
                        // 右键文件夹菜单（颜色设置：强调条色 + 背景色；重命名；删除）
                        fDiv.oncontextmenu = (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            this.showFolderContextMenu(folder, fDiv, e.clientX, e.clientY);
                        };
                        // 文件夹本体的顶层拖拽（reorder / 或把散装 lora 拖入）都在 folder 自己的 drop 里处理

                        fDiv.ondragenter = () => {
                            const dc = mplFolderDropColors(fDiv);
                            fDiv.style.setProperty("--mpl-folder-drop-color", dc.color);
                            fDiv.style.setProperty("--mpl-folder-drop-glow", dc.glow);
                        };
                        fDiv.ondragover = (e) => {
                            e.preventDefault();
                            fDiv.classList.remove("drag-over", "mpl-top-drop-before", "mpl-top-drop-after");
                            // 拖动文件夹标题时，按卡片上下半区提示将插在前/后
                            if (this._currentTopDrag) {
                                const r = fDiv.getBoundingClientRect();
                                fDiv.classList.add((e.clientY - r.top) > r.height / 2 ? "mpl-top-drop-after" : "mpl-top-drop-before");
                                return;
                            }
                            const isLoraDrag = this._currentSortDrag || e.dataTransfer.types.includes("application/x-sort-drag");
                            const edge = isLoraDrag ? this._mplFolderHeaderDropEdge(fDiv, e.clientY) : "";
                            if (edge) fDiv.classList.add(edge === "before" ? "mpl-top-drop-before" : "mpl-top-drop-after");
                            else fDiv.classList.add("drag-over");
                        };
                        fDiv.ondragleave = () => { fDiv.classList.remove("drag-over", "mpl-top-drop-before", "mpl-top-drop-after"); };
                        fDiv.ondrop = (e) => {
                            e.preventDefault();
                            fDiv.classList.remove("drag-over", "mpl-top-drop-before", "mpl-top-drop-after");
                            try {
                                const data = JSON.parse(e.dataTransfer.getData("text/plain"));
                                if (data) {
                                    const loraEdge = this._mplFolderHeaderDropEdge(fDiv, e.clientY);
                                    const isLoraDrag = data.type === "sort" ||
                                        (data.type === "top" && typeof data.tok === "string" && data.tok.startsWith("l:"));
                                    if (isLoraDrag && loraEdge) {
                                        e.stopPropagation();
                                        let moved = null;
                                        if (data.type === "top") {
                                            const uid = data.tok.slice(2);
                                            moved = (this.loraData.loras || []).find(l => this._uidFor(l) === uid) || null;
                                            if (!moved) {
                                                for (const f of (this.loraData.folders || [])) {
                                                    const i = (f.loras || []).findIndex(l => this._uidFor(l) === uid);
                                                    if (i >= 0) { moved = f.loras[i]; f.loras.splice(i, 1); break; }
                                                }
                                            }
                                        } else if (data.sourceType === "root") {
                                            moved = (this.loraData.loras || [])[data.sourceLIdx] || null;
                                        } else if (data.sourceType === "folder") {
                                            const src = this.loraData.folders[data.sourceFIdx];
                                            if (src && data.sourceLIdx >= 0 && data.sourceLIdx < (src.loras || []).length) {
                                                moved = src.loras[data.sourceLIdx];
                                                src.loras.splice(data.sourceLIdx, 1);
                                            }
                                        }
                                        if (moved) {
                                            if (!(this.loraData.loras || []).includes(moved)) this.loraData.loras.push(moved);
                                            this._mplPlaceToken("l:" + this._uidFor(moved), tok, loraEdge === "after");
                                        }
                                        this._currentTopDrag = null;
                                        this._currentSortDrag = null;
                                        this.renderEmbeddedList();
                                        this.updateWidget();
                                        return;
                                    }
                                }
                                // 顶层拖拽（类型 top）：
                                //  - 源是文件夹 f: → 文件夹间重排（按上下半区插入）
                                //  - 源是散装 lora l: → 把该 lora 拖进本文件夹
                                if (data && data.type === "top" && typeof data.tok === "string") {
                                    e.stopPropagation();
                                    if (data.tok.startsWith("l:")) {
                                        const uid = data.tok.slice(2);
                                        const ri = this.loraData.loras.findIndex(l => this._uidFor(l) === uid);
                                        if (ri >= 0) {
                                            const moved = this.loraData.loras[ri];
                                            this.loraData.loras.splice(ri, 1);
                                            folder.loras.push(moved);
                                            folder.collapsed = false;
                                        }
                                    } else if (data.tok.startsWith("f:") && data.tok !== tok) {
                                        const rect = fDiv.getBoundingClientRect();
                                        const after = (e.clientY - rect.top) > rect.height / 2;
                                        this._moveTopToken(data.tok, tok, after);
                                    }
                                    this._currentTopDrag = null;
                                    this.renderEmbeddedList();
                                    this.updateWidget();
                                    return;
                                }
                                let movedItem = null;
                                if (data.sourceLIdx !== undefined && (data.sourceType === "root" || data.sourceType === "folder")) {
                                    if (data.sourceType === "root") {
                                        const src = this.loraData.loras;
                                        if (data.sourceLIdx >= 0 && data.sourceLIdx < src.length) {
                                            movedItem = src[data.sourceLIdx];
                                            src.splice(data.sourceLIdx, 1);
                                        }
                                    } else {
                                        if (data.sourceFIdx >= 0 && data.sourceFIdx < this.loraData.folders.length) {
                                            const srcFolder = this.loraData.folders[data.sourceFIdx];
                                            if (data.sourceFIdx !== fIdx && data.sourceLIdx >= 0 && data.sourceLIdx < srcFolder.loras.length) {
                                                movedItem = srcFolder.loras[data.sourceLIdx];
                                                srcFolder.loras.splice(data.sourceLIdx, 1);
                                            }
                                        }
                                    }
                                } else if (data.type === "root") {
                                    if (data.lIdx >= 0 && data.lIdx < this.loraData.loras.length) {
                                        movedItem = this.loraData.loras[data.lIdx];
                                        this.loraData.loras.splice(data.lIdx, 1);
                                    }
                                } else if (data.type === "folder") {
                                    if (data.fIdx >= 0 && data.fIdx < this.loraData.folders.length) {
                                        const srcFolder = this.loraData.folders[data.fIdx];
                                        if (data.fIdx !== fIdx && data.lIdx >= 0 && data.lIdx < srcFolder.loras.length) {
                                            movedItem = srcFolder.loras[data.lIdx];
                                            srcFolder.loras.splice(data.lIdx, 1);
                                        }
                                    }
                                }
                                if (movedItem) {
                                    folder.loras.push(movedItem);
                                    folder.collapsed = false;
                                    this.renderEmbeddedList();
                                    this.updateWidget();
                                }
                            } catch (err) {
                                console.error("拖拽到文件夹错误:", err);
                            }
                        };

                        const header = document.createElement("div");
                        header.className = "mpl-folder-header";

                        // 箭头占位已去掉，折叠箭头同时承担顶层排序拖拽，内容直接贴左
                        const collapseIcon = document.createElement("span");
                        collapseIcon.className = "mpl-folder-caret";
                        collapseIcon.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:16px;color:var(--ma-text,#d6d8e0);cursor:pointer;";
                        collapseIcon.innerHTML = mplIcon(folder.collapsed ? 'chevronRight' : 'chevronDown', 17);
                        collapseIcon.onclick = (e) => { e.stopPropagation(); folder.collapsed = !folder.collapsed; this.renderEmbeddedList(); };
                        _mkTopDragHandle(collapseIcon, tok, fDiv);
                        collapseIcon.addEventListener("pointerdown", (e)=>e.stopPropagation());
                        collapseIcon.addEventListener("mousedown", (e)=>e.stopPropagation());

                        const ignoreBtn = document.createElement("button");
                        ignoreBtn.type = "button";
                        ignoreBtn.className = "mpl-mini-btn mpl-folder-ignore" + (folder.ignored ? " active" : "");
                        // 未忽略＝圈里一只完整的眼睛；已忽略＝圈里只剩斜杠（眼睛本体去掉）
                        ignoreBtn.innerHTML = mplIcon(folder.ignored ? "slashOnly" : "eye", 14);
                        ignoreBtn.title = folder.ignored ? "恢复此文件夹（重新参与加载）" : "忽略此文件夹（不参与加载，保留组内勾选状态）";
                        ignoreBtn.onclick = (e) => {
                            e.stopPropagation();
                            folder.ignored = !folder.ignored;
                            this.updateWidget();
                            this.renderEmbeddedList();
                        };
                        ignoreBtn.addEventListener("pointerdown", (e)=>e.stopPropagation());
                        ignoreBtn.addEventListener("mousedown", (e)=>e.stopPropagation());
                        ignoreBtn.addEventListener("click", (e)=>e.stopPropagation());

                        const folderToggle = document.createElement("input");
                        folderToggle.type = "checkbox";
                        const _fLoras = (folder.loras || []);
                        const _fSelCount = _fLoras.filter(l => this._isMultiSelected(folder, l)).length;
                        folderToggle.checked = _fLoras.length > 0 && _fSelCount === _fLoras.length;
                        folderToggle.indeterminate = _fSelCount > 0 && _fSelCount < _fLoras.length;
                        folderToggle.title = "启用/停用此文件夹内的全部 LoRA";
                        folderToggle.style.cssText = "width:16px;height:16px;cursor:pointer;margin-right:4px;margin-left:4px;";
                        folderToggle.onchange = (e) => {
                            e.stopPropagation();
                            const newState = folderToggle.checked;
                            if (folder.loras && folder.loras.length > 0) {
                                folder.loras.forEach(lora => { newState ? this._addMultiSelected(folder, lora) : this._removeMultiSelected(folder, lora); });
                                this.updateWidget();
                                this.renderEmbeddedList();
                            }
                        };
                        folderToggle.addEventListener("pointerdown", (e)=>e.stopPropagation());
                        folderToggle.addEventListener("mousedown", (e)=>e.stopPropagation());
                        folderToggle.addEventListener("click", (e)=>e.stopPropagation());

                        const title = document.createElement("span");
                        title.className = "mpl-folder-title";
                        title.textContent = folder.name;
                        title.title = "左键折叠/展开 · 右键重命名";
                        // 可直接把文件夹名字拖到左栏分类里生成预设
                        title.draggable = true;
                        title.ondragstart = (e) => {
                            e.stopPropagation();
                            try {
                                e.dataTransfer.setData("text/plain", JSON.stringify({ type: "top", tok }));
                                e.dataTransfer.setData("application/x-mpl-folder", JSON.stringify({ tok }));
                                e.dataTransfer.effectAllowed = "copy";
                            } catch (_) {}
                        };
                        // 左键标题与空白区一致：折叠/展开；忽略改由眼睛按钮控制
                        title.onclick = (e) => {
                            e.stopPropagation();
                            folder.collapsed = !folder.collapsed;
                            this.renderEmbeddedList();
                        };

                        // 复选框、折叠箭头、忽略眼睛、标题
                        header.appendChild(folderToggle);
                        header.appendChild(collapseIcon);
                        header.appendChild(ignoreBtn);
                        header.appendChild(title);

                        // 中间空白区：拖动可调整位置，单击仍然折叠/展开
                        const titleSpace = document.createElement("div");
                        titleSpace.className = "mpl-folder-title-space";
                        titleSpace.style.cssText = "flex:1 1 auto; min-width:8px; align-self:stretch; cursor:move;";
                        titleSpace.title = "拖动调整位置；单击折叠/展开";
                        titleSpace.onclick = (e) => {
                            e.stopPropagation();
                            folder.collapsed = !folder.collapsed;
                            this.renderEmbeddedList();
                        };
                        _mkTopDragHandle(titleSpace, tok, fDiv);
                        header.appendChild(titleSpace);

                        const controls = document.createElement("div");
                        controls.className = "mpl-folder-controls";
                        const delBtn = document.createElement("button");
                        delBtn.className = "mpl-mini-btn del";
                        delBtn.innerHTML = mplIcon("close", 13);
                        delBtn.title = "删除文件夹";
                        delBtn.onclick = async (e) => {
                            e.stopPropagation();
                            if (await mplConfirm("Delete folder?", { danger: true, okText: "删除" })) {
                                if (this._previewTimeout) { clearTimeout(this._previewTimeout); this._previewTimeout = null; }
                                if (this._previewDiv) { this._previewDiv.remove(); this._previewDiv = null; }
                                document.querySelectorAll('.mpl-lora-preview').forEach(p => p.remove());
                                this.loraData.folders.splice(fIdx, 1);
                                this.renderEmbeddedList();
                                this.updateWidget();
                            }
                        };
                        delBtn.addEventListener("pointerdown", (e)=>e.stopPropagation());

                        controls.append(delBtn);
                        header.appendChild(controls);

                        header.onclick = (e) => {
                            // 点击文件夹头部中间空白处（非拖拽区/折叠图标/全选/标题/删除按钮）切换折叠
                            if (e.target === header ||
                                (e.target.classList && e.target.classList.contains("mpl-folder-title-space"))) {
                                folder.collapsed = !folder.collapsed;
                                this.renderEmbeddedList();
                            }
                        };
                        fDiv.appendChild(header);

                        if (!folder.collapsed) {
                            folder.loras.forEach((lora, lIdx) => {
                                const row = this.createLoraRow(lora, 'folder', fIdx, lIdx);
                                row.querySelector(".del").onclick = () => {
                                    if (this._previewTimeout) { clearTimeout(this._previewTimeout); this._previewTimeout = null; }
                                    if (this._previewDiv) { this._previewDiv.remove(); this._previewDiv = null; }
                                    document.querySelectorAll('.mpl-lora-preview').forEach(p => p.remove());
                                    folder.loras.splice(lIdx, 1);
                                    this.renderEmbeddedList();
                                    this.updateWidget();
                                };
                                fDiv.appendChild(row);
                            });
                        }
                        container.appendChild(fDiv);
                    } else if (tok.startsWith("l:")) {
                        const uid = tok.slice(2);
                        const lIdx = _rootLoras.findIndex(l => this._uidFor(l) === uid);
                        if (lIdx < 0) return;
                        const lora = _rootLoras[lIdx];
                        const row = this.createLoraRow(lora, 'root', -1, lIdx);
                        row.classList.add("root-item");
                        // 顶层排序：箭头占位已去掉，改由缩略图承担（同时保留拖到左栏收藏）
                        const topHandle = row.querySelector(".mpl-lora-thumb");
                        if (topHandle) { _mkTopDragHandle(topHandle, tok, row, { mime: "application/x-mpl-lora", value: { name: lora.name } }); }
                        _bindTopDropTarget(row, tok);
                        row.querySelector(".del").onclick = () => {
                            if (this._previewTimeout) { clearTimeout(this._previewTimeout); this._previewTimeout = null; }
                            if (this._previewDiv) { this._previewDiv.remove(); this._previewDiv = null; }
                            document.querySelectorAll('.mpl-lora-preview').forEach(p => p.remove());
                            _rootLoras.splice(lIdx, 1);
                            this.renderEmbeddedList();
                            this.updateWidget();
                        };
                        container.appendChild(row);
                    }
                });
                if (_prevScrollTop > 0) container.scrollTop = _prevScrollTop;
            };

            // 通用的弹窗拖拽功能（一比一参考 magic_resolution.js）
            nodeType.prototype.makeDialogDraggable = function(dialog, titleBar) {
                let isDragging = false;
                let offsetX = 0;
                let offsetY = 0;

                titleBar.style.cursor = "move";
                titleBar.style.userSelect = "none";

                const dragStart = (e) => {
                    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' ||
                        e.target.tagName === 'BUTTON' || e.target.closest('button')) {
                        return;
                    }

                    const rect = dialog.getBoundingClientRect();

                    let mouseX, mouseY;
                    if (e.type === "mousedown") {
                        mouseX = e.clientX;
                        mouseY = e.clientY;
                        isDragging = true;
                    } else if (e.type === "touchstart") {
                        mouseX = e.touches[0].clientX;
                        mouseY = e.touches[0].clientY;
                        isDragging = true;
                    } else {
                        return;
                    }

                    offsetX = mouseX - rect.left;
                    offsetY = mouseY - rect.top;

                    e.preventDefault();
                };

                const drag = (e) => {
                    if (!isDragging) return;
                    if (!dialog.isConnected) { dragEnd(); return; }

                    e.preventDefault();

                    let mouseX, mouseY;
                    if (e.type === "mousemove") {
                        mouseX = e.clientX;
                        mouseY = e.clientY;
                    } else if (e.type === "touchmove") {
                        mouseX = e.touches[0].clientX;
                        mouseY = e.touches[0].clientY;
                    } else {
                        return;
                    }

                    let newX = mouseX - offsetX;
                    let newY = mouseY - offsetY;

                    const minX = 0;
                    const minY = 0;
                    const maxX = window.innerWidth - dialog.offsetWidth;
                    const maxY = window.innerHeight - dialog.offsetHeight;
                    newX = Math.max(minX, Math.min(newX, maxX));
                    newY = Math.max(minY, Math.min(newY, maxY));

                    // 一比一参考 magic_resolution.js：清除 top/left/right/bottom，用 transform 定位
                    dialog.style.top = '0px';
                    dialog.style.left = '0px';
                    dialog.style.right = '';
                    dialog.style.bottom = '';

                    // 如果父元素是 flex 居中，需要改父样式
                    const parent = dialog.parentElement;
                    if (parent && parent !== document.body && parent.style.display === 'flex') {
                        parent.style.display = 'block';
                        parent.style.position = 'fixed';
                        parent.style.top = '0';
                        parent.style.left = '0';
                        parent.style.width = '100%';
                        parent.style.height = '100%';
                    }

                    // 确保 dialog 使用 fixed 定位
                    dialog.style.position = 'fixed';

                    // 用 transform 移动
                    dialog.style.transform = `translate(${newX}px, ${newY}px)`;
                };

                const dragEnd = () => {
                    if (!isDragging) { return; }
                    isDragging = false;
                    // 拖拽结束：若弹窗提供了位置保存回调，则记录最后一次位置
                    try {
                        if (typeof dialog.__maSaveWinPos === "function") {
                            // transform 定位结束后，改回 top/left，避免下次读取 rect 偏移
                            const r = dialog.getBoundingClientRect();
                            dialog.style.transform = "";
                            dialog.style.top = r.top + "px";
                            dialog.style.left = r.left + "px";
                            dialog.style.right = "";
                            dialog.style.bottom = "";
                            const parent = dialog.parentElement;
                            if (parent && parent !== document.body &&
                                (parent.style.display === 'flex' || parent.style.position === 'fixed')) {
                                // 还原为普通容器
                                parent.style.display = '';
                                parent.style.position = '';
                                parent.style.top = '';
                                parent.style.left = '';
                                parent.style.width = '';
                                parent.style.height = '';
                            }
                            dialog.__maSaveWinPos();
                        }
                    } catch(e) {}
                };

                titleBar.addEventListener("mousedown", dragStart);
                titleBar.addEventListener("touchstart", dragStart);
                // 用 window 的捕获阶段监听：弹窗内部会对 mousedown/mouseup 做 stopPropagation
                // （防止事件漏到画布），绑在 document 冒泡阶段会收不到 mouseup，导致拖拽松手后
                // isDragging 一直是 true、窗口跟着鼠标跑。捕获阶段先于目标的 stopPropagation 执行。
                window.addEventListener("mousemove", drag, true);
                window.addEventListener("touchmove", drag, true);
                window.addEventListener("mouseup", dragEnd, true);
                window.addEventListener("touchend", dragEnd, true);
                return () => {
                    isDragging = false;
                    titleBar.removeEventListener("mousedown", dragStart);
                    titleBar.removeEventListener("touchstart", dragStart);
                    document.removeEventListener("mousemove", drag);
                    document.removeEventListener("touchmove", drag);
                    document.removeEventListener("mouseup", dragEnd);
                    document.removeEventListener("touchend", dragEnd);
                };
            };

            // --- Klein 模式提示 Banner ---
            nodeType.prototype._updateKleinBanner = function() {
                const container = this.embeddedDiv;
                if (!container) return;

                // 移除旧 banner
                if (this._kleinBannerEl) {
                    this._kleinBannerEl.remove();
                    this._kleinBannerEl = null;
                }

                // 读取当前 klein_mode 设置
                const kleinMode = this.kleinMode
                    ?? this.properties?.klein_mode
                    ?? this._kleinModeWidget?.value
                    ?? "auto";
                const isKleinActive = String(kleinMode).toLowerCase() === "klein";

                // Klein 模式下不需要提示
                if (isKleinActive) return;

                // 检测是否使用了 Klein Loader（通过检查本节点的 model 输入是否连接了 MagicKleinLoader）
                const isKleinModelConnected = this.inputs?.some(input => {
                    if (!input.link) return false;
                    const link = app.graph.links?.[input.link];
                    if (!link) return false;
                    const originNode = app.graph.getNodeById(link.origin_id);
                    return originNode?.type === "MagicKleinLoader";
                });

                if (!isKleinModelConnected) return;

                // 构建 Banner
                const banner = document.createElement("div");
                banner.style.cssText = `
                    background: #1a3a2a;
                    border-left: 3px solid #4CAF50;
                    border-right: 3px solid #4CAF50;
                    padding: 8px 12px;
                    margin: 4px 6px;
                    border-radius: 4px;
                    font-size: 12px;
                    color: #a5d6a7;
                    display: flex;
                    align-items: center;
                    gap: 8px;
                    flex-shrink: 0;
                `;
                banner.innerHTML = `
                    <span style="font-size: 14px;">&#x1F31F;</span>
                    <span style="flex: 1;">
                        已检测到 Klein 模型，请前往 <b>&#x2699;&#xFE0F;设置 &rarr; LoRA 加载模式</b>
                        启用 <b>tonera-Klein-Nunchaku</b> 模式以正确加载 LoRA
                    </span>
                    <button
                        style="background:#2e7d32;border:1px solid #4CAF50;color:#a5d6a7;border-radius:3px;padding:2px 8px;cursor:pointer;font-size:11px;flex-shrink:0;"
                    >前往设置</button>
                `;

                // 前往设置按钮
                banner.querySelector("button").onclick = () => {
                    this.showSettingsModal();
                };

                // 插入到 listContainer 之前（现在是右侧主列内部）
                const listContainer = this.listContainer;
                if (listContainer && listContainer.parentNode) {
                    listContainer.parentNode.insertBefore(banner, listContainer);
                } else if (container) {
                    container.appendChild(banner);
                }

                this._kleinBannerEl = banner;
            };

            nodeType.prototype.showLoraEditModal = async function(lora, type, fIdx, lIdx, filePath) {
                // 先读取本地文件内容
                const loraName = filePath || lora.name;
                let fileContents = {
                    txt: ''
                };
                
                try {
                    // 读取 txt 文件
                    const txtResp = await api.fetchApi('/malora/lora/get_lora_file', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ lora_filename: loraName, file_type: 'txt' })
                    }).catch(() => null);
                    
                    if (txtResp) {
                        const txtData = await txtResp.json();
                        if (txtData.status === 'success' && txtData.content) {
                            fileContents.txt = txtData.content;
                        }
                    }
                } catch (e) {
                    console.error("读取本地文件时出错:", e);
                }
                
                // 创建遮罩层
                const overlay = document.createElement("div");
                overlay.style.cssText = `
                    position: fixed;
                    top: 0;
                    left: 0;
                    width: 100%;
                    height: 100%;
                    /* 拖图遮罩：全屏 backdrop-filter 会让合成器每帧拷贝整张画布再模糊，
                       拖动画布/拖文件时是最大的掉帧源，这里改成纯色遮罩（观感几乎无差） */
                    background: rgba(6, 8, 14, 0.72);
                    z-index: 10001;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                `;
                overlay.addEventListener("dragover", (e) => { e.preventDefault(); });
                overlay.addEventListener("drop", (e) => {
                    const file = e.dataTransfer?.files && e.dataTransfer.files[0];
                    if (!file || !/^image\//i.test(file.type || "")) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const target = app?.canvas?.canvas || document.querySelector("canvas") || document.body;
                    try { overlay.remove(); } catch (err) {}
                    try {
                        target.dispatchEvent(new DragEvent("drop", {
                            bubbles: true,
                            cancelable: true,
                            dataTransfer: e.dataTransfer,
                        }));
                    } catch (err) {
                        console.warn("[MA Loader] 转发工作流图片失败:", err);
                    }
                });
                
                // 创建弹窗
                const dialog = document.createElement("div");
                dialog.setAttribute("data-magic-i18n", "manual");
                dialog.style.cssText = `
                    position: fixed;
                    top: 50%;
                    left: 50%;
                    transform: translate(-50%, -50%);
                    background: #171922;
                    border: 1px solid #2c3040;
                    border-radius: 14px;
                    padding: 22px 24px;
                    width: 680px;
                    min-width: 540px;
                    max-width: 94vw;
                    max-height: 88vh;
                    box-shadow: 0 24px 60px rgba(0,0,0,0.65), 0 2px 8px rgba(0,0,0,0.4);
                    z-index: 10002;
                    display: flex;
                    flex-direction: column;
                    overflow: hidden;
                    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
                    color: #e8e8ee;
                `;
                // 标题栏
                const header = document.createElement("div");
                header.style.cssText = `
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    gap: 10px;
                    margin-bottom: 14px;
                    padding-bottom: 12px;
                    border-bottom: 1px solid #262a34;
                    user-select: none;
                `;
                
                const title = document.createElement("div");
                title.textContent = `编辑 LoRA 内容: ${lora.name.split(/[/\\]/).pop()}`;
                title.style.cssText = `
                    font-size: 16px;
                    font-weight: 700;
                    color: #f2f3f7;
                    letter-spacing: 0.2px;
                    flex: 1;
                    min-width: 0;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                `;
                
                const deleteBtn = document.createElement("button");
                deleteBtn.textContent = "删除";
                deleteBtn.style.cssText = `
                    padding: 6px 14px;
                    background: transparent;
                    border: 1px solid rgba(244, 67, 54, 0.55);
                    color: #ef6b7d;
                    border-radius: 7px;
                    cursor: pointer;
                    font-size: 12.5px;
                    font-weight: 500;
                    transition: background-color .15s, border-color .15s, color .15s;
                    flex: none;
                `;
                deleteBtn.onclick = async () => {
                    if (await mplConfirm("确定要删除这个 LoRA 及其所有相关文件吗？此操作不可恢复！", { danger: true, okText: "删除" })) {
                        try {
                            const response = await api.fetchApi('/malora/lora/delete_lora_complete', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ lora_name: lora.name })
                            });
                            const result = await response.json();
                            
                            if (result.status === 'success') {
                                const deletedLoraName = lora.name;
                                
                                // 立即清理所有预览图（防止残留）
                                if (this._previewTimeout) {
                                    clearTimeout(this._previewTimeout);
                                    this._previewTimeout = null;
                                }
                                if (this._previewDiv) {
                                    this._previewDiv.remove();
                                    this._previewDiv = null;
                                }
                                // 清理所有可能的预览图（防止遗漏）
                                const allPreviews = document.querySelectorAll('.mpl-lora-preview');
                                allPreviews.forEach(preview => preview.remove());
                                
                                // 从节点数据中移除
                                if (type === 'folder' && fIdx >= 0 && lIdx >= 0) {
                                    if (this.loraData.folders[fIdx] && this.loraData.folders[fIdx].loras[lIdx]) {
                                        this.loraData.folders[fIdx].loras.splice(lIdx, 1);
                                    }
                                } else if (type === 'root' && lIdx >= 0) {
                                    if (this.loraData.loras[lIdx]) {
                                        this.loraData.loras.splice(lIdx, 1);
                                    }
                                } else {
                                    const loraName = lora.name;
                                    const rootIdx = this.loraData.loras.findIndex(l => l.name === loraName);
                                    if (rootIdx >= 0) {
                                        this.loraData.loras.splice(rootIdx, 1);
                                    } else {
                                        for (let fi = 0; fi < this.loraData.folders.length; fi++) {
                                            const folder = this.loraData.folders[fi];
                                            const li = folder.loras.findIndex(l => l.name === loraName);
                                            if (li >= 0) {
                                                folder.loras.splice(li, 1);
                                                break;
                                            }
                                        }
                                    }
                                }
                                
                                // 刷新全局图片列表缓存（类似爬取成功后的逻辑）
                                await loadLoraImageList();
                                
                                // 刷新缓存（重新渲染列表）
                                this.renderEmbeddedList();
                                this.updateWidget();
                                
                                // 刷新所有显示该lora图片的地方（虽然已删除，但需要清理缓存）
                                this.refreshLoraImageCache(deletedLoraName);
                                
                                // 如果"添加Lora"窗口打开，重新获取文件列表并渲染
                                if (this._addLoraModal && this._addLoraModal.parentElement && this._refreshFileListFunc) {
                                    // 调用refreshFileList函数重新获取文件列表并渲染
                                    await this._refreshFileListFunc();
                                } else if (this._addLoraModal && this._addLoraModal.parentElement && this._renderContentFunc) {
                                    // 如果没有refreshFileList，至少调用renderContent
                                    this._renderContentFunc();
                                }
                                
                                document.body.removeChild(overlay);
                                void mplAlert(result.message || "删除成功");
                            } else {
                                void mplAlert(result.message || "删除失败");
                            }
                        } catch (error) {
                            console.error("删除LoRA时出错:", error);
                            void mplAlert("删除失败: " + error.message);
                        }
                    }
                };
                deleteBtn.onmouseenter = () => { deleteBtn.style.background = "rgba(244,67,54,0.14)"; };
                deleteBtn.onmouseleave = () => { deleteBtn.style.background = "transparent"; };
                
                header.appendChild(title);
                
                // 双击标题复制标题
                const lmInfo = mplLmEntry(loraName);
                const loraStem = String(loraName).split(/[/\\]/).pop().replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
                const lmTitle = String(lmInfo.title || "").trim();
                title.textContent = lmTitle || loraStem;
                title.style.cssText = "font-size:16px;font-weight:700;color:#f2f3f7;letter-spacing:.2px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";

                const absPath = mplPathFor(loraName);
                const dirPath = absPath
                    ? absPath.replace(/\/[^\/]*$/, "/")
                    : (String(loraName).split(/[/\\]/).slice(0, -1).join("/") ? String(loraName).split(/[/\\]/).slice(0, -1).join("/") + "/" : "");

                const copyText = async (text) => {
                    const val = String(text == null ? "" : text);
                    try {
                        if (navigator.clipboard && navigator.clipboard.writeText) {
                            await navigator.clipboard.writeText(val);
                            return true;
                        }
                    } catch (e) { /* 回退 */ }
                    try {
                        const ta = document.createElement("textarea");
                        ta.value = val;
                        ta.style.cssText = "position:fixed;left:-9999px;top:0;";
                        document.body.appendChild(ta);
                        ta.select();
                        document.execCommand("copy");
                        ta.remove();
                        return true;
                    } catch (e) { return false; }
                };

                // 单击标题复制
                title.style.cursor = "pointer";
                title.title = (lmTitle || loraStem) + "\n单击复制";
                title.onclick = async (e) => {
                    e.stopPropagation();
                    const ok = await copyText(lmTitle || loraStem);
                    const prev = title.textContent;
                    title.textContent = ok ? "✓ 已复制" : "复制失败";
                    setTimeout(() => { title.textContent = prev; }, 900);
                };

                const mkCopyBtn = (getText) => {                    const b = document.createElement("button");
                    b.type = "button";
                    b.title = "复制";
                    b.style.cssText = "flex:none;width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center;background:#20222b;border:1px solid #2f3340;border-radius:6px;color:#8b93a8;cursor:pointer;transition:all .12s;";
                    b.innerHTML = mplIcon("copy", 13) || "⧉";
                    b.onmouseenter = () => { b.style.borderColor = "#5a6da8"; b.style.color = "#c8d2ff"; };
                    b.onmouseleave = () => { b.style.borderColor = "#2f3340"; b.style.color = "#8b93a8"; };
                    b.onclick = async (e) => {
                        e.stopPropagation();
                        const text = typeof getText === "function" ? getText() : getText;
                        const ok = await copyText(text);
                        b.innerHTML = ok ? "✓" : "!";
                        setTimeout(() => { b.innerHTML = mplIcon("copy", 13) || "⧉"; }, 900);
                    };
                    return b;
                };

                const body = document.createElement("div");
                body.style.cssText = "display:flex;gap:14px;flex:1;min-height:0;overflow:auto;padding-right:2px;align-items:flex-start;";

                const thumbPane = document.createElement("div");
                thumbPane.style.cssText = "flex:0 0 136px;width:136px;display:flex;flex-direction:column;gap:6px;";
                const thumbBox = document.createElement("div");
                thumbBox.style.cssText = "position:relative;width:136px;height:180px;border:1px dashed #3b3d49;border-radius:10px;background:#15161c;overflow:hidden;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:border-color .15s,background .15s;";
                thumbBox.title = "点击选择图片，或把图片拖到这里上传";
                const thumbImg = document.createElement("img");
                thumbImg.alt = "";
                thumbImg.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:none;";
                const thumbHint = document.createElement("div");
                thumbHint.textContent = "点击或拖入图片\n上传预览图";
                thumbHint.style.cssText = "padding:12px;text-align:center;color:#8b93a8;font-size:12px;line-height:1.5;white-space:pre-line;pointer-events:none;";
                const thumbStatus = document.createElement("div");
                thumbStatus.style.cssText = "min-height:16px;text-align:center;color:#8b93a8;font-size:11px;";
                const fileInput = document.createElement("input");
                fileInput.type = "file";
                fileInput.accept = "image/png,image/jpeg,image/webp";
                fileInput.style.display = "none";
                thumbBox.append(thumbImg, thumbHint);
                thumbPane.append(thumbBox, thumbStatus, fileInput);

                const refreshThumb = (bust) => {
                    const safe = encodeURIComponent(loraName);
                    // 136×180 的显示框按 2 倍像素取缩略图（WebP 缓存），不再拉原图
                    thumbImg.src = api.apiURL(`/malora/lora/image?name=${safe}&w=272${bust ? "&t=" + Date.now() : mplBustSuffix(loraName)}`);
                };
                thumbImg.onload = () => { thumbImg.style.display = "block"; thumbHint.style.display = "none"; };
                thumbImg.onerror = () => { thumbImg.style.display = "none"; thumbHint.style.display = "block"; };
                const uploadPreview = async (file) => {
                    if (!file) return;
                    if (!/^image\//i.test(file.type || "")) {
                        void mplAlert("请选择图片文件");
                        return;
                    }
                    thumbStatus.textContent = "上传中…";
                    try {
                        const buf = await file.arrayBuffer();
                        const resp = await api.fetchApi(`/malora/lora/upload_preview?name=${encodeURIComponent(loraName)}`, {
                            method: "POST",
                            headers: { "Content-Type": file.type || "application/octet-stream" },
                            body: buf,
                        });
                        const rj = await resp.json().catch(() => ({}));
                        if (!resp.ok || rj.status === "error") throw new Error(rj.message || `HTTP ${resp.status}`);
                        mplBumpImage(loraName);
                        refreshThumb(true);
                        // 换图了：LoRA 选择弹窗（画廊）那边也要丢掉旧图和版本号
                        mplNotifyPreviewUpdated(loraName);
                        thumbStatus.textContent = "已更新";
                        try { this.refreshLoraImageCache?.(loraName); } catch (e) {}
                        this.renderEmbeddedList?.();
                        this.updateWidget?.();
                        setTimeout(() => { if (thumbStatus.textContent === "已更新") thumbStatus.textContent = ""; }, 1600);
                    } catch (e) {
                        thumbStatus.textContent = "上传失败";
                        void mplAlert("上传预览图失败: " + (e?.message || e));
                    }
                };
                thumbBox.onclick = () => fileInput.click();
                fileInput.onchange = () => {
                    const f = fileInput.files && fileInput.files[0];
                    fileInput.value = "";
                    if (f) void uploadPreview(f);
                };
                thumbBox.ondragover = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    thumbBox.style.borderColor = "var(--ma-accent, #6c8cff)";
                    thumbBox.style.background = "rgba(108,140,255,0.12)";
                };
                thumbBox.ondragleave = () => {
                    thumbBox.style.borderColor = "#3b3d49";
                    thumbBox.style.background = "#15161c";
                };
                thumbBox.ondrop = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    thumbBox.style.borderColor = "#3b3d49";
                    thumbBox.style.background = "#15161c";
                    const f = e.dataTransfer?.files && e.dataTransfer.files[0];
                    if (f) void uploadPreview(f);
                };
                refreshThumb(false);

                const formPane = document.createElement("div");
                formPane.style.cssText = "display:flex;flex-direction:column;flex:1;min-width:0;";
                body.append(thumbPane, formPane);

                const infoRow = (label, value, opts = {}) => {
                    const row = document.createElement("div");
                    row.style.cssText = "display:flex;align-items:center;gap:10px;margin-bottom:8px;";
                    const lab = document.createElement("div");
                    lab.textContent = label;
                    lab.style.cssText = "width:64px;flex:none;color:#8b93a8;font-size:12px;";
                    const val = document.createElement("div");
                    val.textContent = value;
                    val.style.cssText = "flex:1;min-width:0;padding:6px 10px;background:#1b1d24;border:1px solid #2c2f3a;border-radius:7px;color:#dfe3ee;font-size:12.5px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
                    if (opts.mono) val.style.fontFamily = "Consolas, 'Courier New', monospace";
                    if (opts.onClick) {
                        val.style.cursor = "pointer";
                        val.title = opts.title || "点击打开";
                        val.onclick = opts.onClick;
                        val.onmouseenter = () => { val.style.borderColor = "#5a6da8"; val.style.background = "#20232d"; };
                        val.onmouseleave = () => { val.style.borderColor = "#2c2f3a"; val.style.background = "#1b1d24"; };
                    }
                    row.appendChild(lab);
                    row.appendChild(val);
                    if (opts.copy !== false) row.appendChild(mkCopyBtn(value));
                    return row;
                };

                const fieldRow = (label, inputEl, copyable) => {
                    const row = document.createElement("div");
                    row.style.cssText = "display:flex;align-items:center;gap:10px;margin-bottom:8px;";
                    const lab = document.createElement("div");
                    lab.textContent = label;
                    lab.style.cssText = "width:64px;flex:none;color:#8b93a8;font-size:12px;";
                    const val = document.createElement("div");
                    val.style.cssText = "flex:1;min-width:0;display:flex;";
                    val.appendChild(inputEl);
                    row.appendChild(lab);
                    row.appendChild(val);
                    if (copyable !== false) row.appendChild(mkCopyBtn(() => inputEl.value));
                    return row;
                };

                // 顶部操作：仅在不在节点中时提供“添加到节点”
                const actions = document.createElement("div");
                actions.style.cssText = "display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap;";
                const addNodeBtn = document.createElement("button");
                addNodeBtn.type = "button";
                addNodeBtn.textContent = "添加到节点";
                addNodeBtn.style.cssText = "padding:6px 13px;background:#6c8cff;border:none;color:#fff;border-radius:7px;cursor:pointer;font-size:12.5px;font-weight:600;";
                addNodeBtn.onmouseenter = () => addNodeBtn.style.background = "#8098ff";
                addNodeBtn.onmouseleave = () => addNodeBtn.style.background = "#6c8cff";
                addNodeBtn.onclick = () => {
                    if (!this.loraData) this.loraData = { loras: [], folders: [] };
                    if (!Array.isArray(this.loraData.loras)) this.loraData.loras = [];
                    const newLora = mplDecorateNewLora({
                        name: loraName, weight: 1.0, enabled: true, tags: "", note: "", triggerWords: "",
                    });
                    const _addRec = Number(lmInfo.recommended_weight);
                    if (Number.isFinite(_addRec) && _addRec > 0 && _addRec <= 1 && newLora.recommendedWeight === undefined) {
                        newLora.recommendedWeight = _addRec;
                        newLora.recommendedWeightSource = lmInfo.recommended_weight_source || "作者推荐";
                    }
                    this.loraData.loras.push(newLora);
                    this.renderEmbeddedList();
                    this.updateWidget();
                };
                actions.appendChild(addNodeBtn);
                const civitaiBtn = document.createElement("button");
                civitaiBtn.type = "button";
                civitaiBtn.textContent = "在 CivitAI 查看";
                civitaiBtn.style.cssText = "padding:6px 13px;background:#20222b;border:1px solid #2f3340;color:#c8cad6;border-radius:7px;cursor:pointer;font-size:12.5px;";
                civitaiBtn.onmouseenter = () => { civitaiBtn.style.borderColor = "#5a6da8"; civitaiBtn.style.color = "#e8ecff"; };
                civitaiBtn.onmouseleave = () => { civitaiBtn.style.borderColor = "#2f3340"; civitaiBtn.style.color = "#c8cad6"; };
                civitaiBtn.onclick = () => { try { this.openLoraCivitai(loraName); } catch (e) { console.warn(e); } };
                actions.appendChild(civitaiBtn);
                formPane.appendChild(actions);

                // 只读信息
                formPane.appendChild(infoRow("文件名", loraStem));
                formPane.appendChild(infoRow("位置", dirPath || "—", {
                    mono: true,
                    title: "点击打开所在文件夹",
                    onClick: () => {
                        api.fetchApi("/malora/lora/open_folder", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ lora_name: loraName }),
                        }).catch((e) => console.warn("[MA Loader] 打开文件夹失败:", e));
                    },
                }));
                formPane.appendChild(infoRow("基础模型", String(lmInfo.base_model || "").trim() || "—"));

                const _infoRecW = Number(lmInfo.recommended_weight);
                const _hasInfoRec = Number.isFinite(_infoRecW) && _infoRecW > 0 && _infoRecW <= 1;
                formPane.appendChild(infoRow("推荐权重", _hasInfoRec ? "荐 " + _infoRecW.toFixed(2) : "—", {
                    copy: false,
                    title: _hasInfoRec ? `作者推荐权重 ${_infoRecW.toFixed(2)}（${lmInfo.recommended_weight_source || "作者推荐"}）` : "未找到作者推荐权重",
                }));

                // 触发词（可编辑）
                const triggerInput = document.createElement("input");
                triggerInput.type = "text";
                triggerInput.value = fileContents.txt || "";
                triggerInput.placeholder = "触发词，多个用逗号分隔";
                triggerInput.style.cssText = "width:100%;padding:6px 10px;background:#15161c;border:1px solid #2f3340;border-radius:7px;color:#e6e8f0;font-size:12.5px;outline:none;box-sizing:border-box;line-height:18px;";
                triggerInput.onfocus = () => triggerInput.style.borderColor = "#2196F3";
                triggerInput.onblur = () => triggerInput.style.borderColor = "#2f3340";
                triggerInput.addEventListener("keydown", (e) => e.stopPropagation());
                triggerInput.addEventListener("pointerdown", (e) => e.stopPropagation());
                formPane.appendChild(fieldRow("触发词", triggerInput));

                // 备注（可编辑）
                const prevNote = String(lora.note || "");
                const noteInput = document.createElement("input");
                noteInput.type = "text";
                noteInput.value = prevNote || mplNoteFor(loraName);
                noteInput.placeholder = "在此添加你的备注...";
                noteInput.style.cssText = triggerInput.style.cssText;
                noteInput.onfocus = () => noteInput.style.borderColor = "#2196F3";
                noteInput.onblur = () => noteInput.style.borderColor = "#2f3340";
                noteInput.addEventListener("keydown", (e) => e.stopPropagation());
                noteInput.addEventListener("pointerdown", (e) => e.stopPropagation());
                formPane.appendChild(fieldRow("附加备注", noteInput, false));

                // 底部按钮
                const buttonContainer = document.createElement("div");
                buttonContainer.style.cssText = "display:flex;gap:10px;justify-content:flex-end;margin-top:14px;padding-top:14px;border-top:1px solid #262a34;";

                const cancelBtn = document.createElement("button");
                cancelBtn.textContent = "取消";
                cancelBtn.style.cssText = "padding:8px 18px;background:#2a2d38;border:1px solid #3a3f4d;color:#cfd3de;border-radius:7px;cursor:pointer;font-size:13px;";
                cancelBtn.onmouseenter = () => { cancelBtn.style.background = "#333744"; };
                cancelBtn.onmouseleave = () => { cancelBtn.style.background = "#2a2d38"; };
                cancelBtn.onclick = () => { document.body.removeChild(overlay); };

                const fetchBtn = document.createElement("button");
                fetchBtn.textContent = "爬取信息";
                fetchBtn.style.cssText = "padding:8px 18px;background:#2196F3;border:none;color:#fff;border-radius:7px;cursor:pointer;font-size:13px;";
                fetchBtn.onmouseenter = () => fetchBtn.style.background = "#42A5F5";
                fetchBtn.onmouseleave = () => fetchBtn.style.background = "#2196F3";
                fetchBtn.onclick = () => { this.showFetchModal(lora, [{ querySelector: () => triggerInput }], overlay); };

                const saveBtn = document.createElement("button");
                saveBtn.textContent = "保存";
                saveBtn.style.cssText = "padding:8px 20px;background:#4CAF50;border:none;color:#fff;border-radius:7px;cursor:pointer;font-size:13px;font-weight:600;";
                saveBtn.onmouseenter = () => saveBtn.style.background = "#5CBF60";
                saveBtn.onmouseleave = () => saveBtn.style.background = "#4CAF50";
                saveBtn.onclick = async () => {
                    try {
                        const text = triggerInput.value;
                        const probe = await api.fetchApi('/malora/lora/probe_save_targets', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ lora_name: loraName })
                        }).then(r => r.json()).catch(() => null);
                        const targets = ["same"];
                        if (probe && probe.magicloradate_files && probe.magicloradate_files.txt) targets.push("magicloradate");
                        const results = [];
                        for (const t of targets) {
                            results.push(await api.fetchApi('/malora/lora/save_lora_file', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ lora_name: loraName, file_type: "txt", content: text, target: t })
                            }).then(r => r.json()));
                        }
                        if (!results.every(r => r && r.status === "success")) {
                            void mplAlert("保存失败：" + results.map(r => (r && r.message) || "未知错误").join("\n"));
                            return;
                        }
                        lora.triggerWords = text;
                        lora.tags = text;
                        const nextNote = noteInput.value;
                        if (nextNote !== prevNote) {
                            lora.note = nextNote;
                            void mplSetNote(loraName, nextNote, prevNote);
                        }
                        if (filePath && fIdx === -1) {
                            const exists = (this.loraData.loras || []).some(l => l && l.name === loraName)
                                || (this.loraData.folders || []).some(f => (f.loras || []).some(l => l && l.name === loraName));
                            if (!exists) {
                                lora.enabled = mplLoraEnabled(lora);
                                if (!lora.weight) lora.weight = 1.0;
                                if (!lora.tags) lora.tags = '';
                                this.loraData.loras.push(lora);
                            }
                        }
                        this.renderEmbeddedList();
                        this.updateWidget();
                        document.body.removeChild(overlay);
                    } catch (error) {
                        console.error("保存LoRA内容时出错:", error);
                        void mplAlert("保存时发生错误：" + error.message);
                    }
                };

                deleteBtn.title = "删除该 LoRA 及其相关文件";
                const footerSpacer = document.createElement("div");
                footerSpacer.style.cssText = "flex:1;";
                buttonContainer.appendChild(deleteBtn);
                buttonContainer.appendChild(footerSpacer);
                buttonContainer.appendChild(cancelBtn);
                buttonContainer.appendChild(fetchBtn);
                buttonContainer.appendChild(saveBtn);

                // 阻止事件冒泡
                const stopProp = (e) => { e.stopPropagation(); };
                dialog.addEventListener("pointerdown", stopProp);
                dialog.addEventListener("pointermove", stopProp);
                dialog.addEventListener("pointerup", stopProp);
                dialog.addEventListener("mousedown", stopProp);
                dialog.addEventListener("wheel", stopProp, { passive: false });

                overlay.onclick = (e) => { if (e.target === overlay) document.body.removeChild(overlay); };
                const handleEsc = (e) => {
                    if (e.key === "Escape") {
                        try { document.body.removeChild(overlay); } catch (err) {}
                        document.removeEventListener("keydown", handleEsc);
                    }
                };
                document.addEventListener("keydown", handleEsc);

                dialog.appendChild(header);
                dialog.appendChild(body);
                dialog.appendChild(buttonContainer);
                overlay.appendChild(dialog);
                document.body.appendChild(overlay);

                setTimeout(() => { try { triggerInput.focus(); } catch (e) {} }, 100);
            };


            // 批量编辑：为选中的多个 LoRA 批量写入触发词(txt)
            nodeType.prototype.showBatchEditModal = async function(fileList) {
                const files = Array.from(fileList || []);
                if (!files.length) { void mplAlert("请先选择要处理的 LoRA"); return; }

                const fetchOverlay = document.createElement("div");
                fetchOverlay.style.cssText = "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.7);z-index:10020;display:flex;align-items:center;justify-content:center;";
                const fetchDialog = document.createElement("div");
                fetchDialog.setAttribute("data-magic-i18n", "manual");
                fetchDialog.style.cssText = "background:#1e1e1e;border:1px solid #3a3a3a;border-radius:12px;padding:24px;min-width:500px;max-width:600px;width:90%;box-shadow:0 12px 40px rgba(0,0,0,0.9);z-index:10021;position:relative;";

                const title = document.createElement("div");
                // 单条爬取（右键「单独爬取」）与批量共用同一个窗口，只换标题措辞
                title.textContent = files.length === 1
                    ? "加载 LoRA 信息"
                    : ("批量加载 LoRA 信息（已选 " + files.length + " 个）");
                title.style.cssText = "font-size:18px;font-weight:600;color:#fff;margin-bottom:12px;padding-bottom:16px;border-bottom:2px solid #333;cursor:move;user-select:none;";
                fetchDialog.appendChild(title);

                // 已选文件清单
                const listBox = document.createElement("div");
                listBox.style.cssText = "max-height:92px;overflow:auto;background:#191a20;border:1px solid #3a3a3a;border-radius:8px;padding:8px 10px;font-size:12px;color:#c8cad6;line-height:1.5;margin-bottom:18px;";
                listBox.textContent = files.map(f => String(f).split(/[\\]/).pop()).join("、");
                fetchDialog.appendChild(listBox);

                // 固定全量下载，不再给选项；信息与 Lora-Manager 互通，LM 已有信息会自动复用
                const infoLine = document.createElement("div");
                infoLine.textContent = "将补全触发词与预览图，并检测作者推荐权重，保存到 LoRA 同目录；与 LoRA Manager 互通，已有信息不会重复下载。";
                infoLine.style.cssText = "font-size:12px;color:#9aa0b5;line-height:1.6;background:#191a20;border:1px solid #3a3a3a;border-radius:6px;padding:8px 10px;margin-bottom:20px;";
                fetchDialog.appendChild(infoLine);

                // 进度行
                const statusLine = document.createElement("div");
                statusLine.style.cssText = "font-size:12px;color:#999;min-height:18px;margin-bottom:6px;";
                fetchDialog.appendChild(statusLine);

                // 按钮区
                const buttonContainer = document.createElement("div");
                buttonContainer.style.cssText = "display:flex;gap:12px;justify-content:flex-end;margin-top:12px;padding-top:20px;border-top:2px solid #2a2a2a;";

                const cancelFetchBtn = document.createElement("button");
                cancelFetchBtn.textContent = "取消";
                cancelFetchBtn.style.cssText = "padding:10px 24px;background:#3a3a3a;border:1px solid #555;color:#fff;border-radius:6px;cursor:pointer;font-size:14px;font-weight:500;transition:all 0.2s;";
                cancelFetchBtn.onmouseenter = () => { cancelFetchBtn.style.background = "#555"; };
                cancelFetchBtn.onmouseleave = () => { cancelFetchBtn.style.background = "#3a3a3a"; };

                const fetchConfirmBtn = document.createElement("button");
                fetchConfirmBtn.textContent = "开始加载";
                fetchConfirmBtn.style.cssText = "padding:10px 24px;background:#4CAF50;border:none;color:white;border-radius:6px;cursor:pointer;font-size:14px;font-weight:500;transition:all 0.2s;";

                buttonContainer.appendChild(cancelFetchBtn);
                buttonContainer.appendChild(fetchConfirmBtn);
                fetchDialog.appendChild(buttonContainer);

                const closeFetch = () => { try { document.body.removeChild(fetchOverlay); } catch (e) {} };
                cancelFetchBtn.onclick = closeFetch;

                for (const ev of ["pointerdown", "pointermove", "pointerup", "mousedown", "wheel", "keydown"]) {
                    fetchDialog.addEventListener(ev, (e) => e.stopPropagation(), ev === "wheel" ? { passive: false } : undefined);
                }
                fetchOverlay.appendChild(fetchDialog);
                document.body.appendChild(fetchOverlay);
                if (this.makeDialogDraggable) this.makeDialogDraggable(fetchDialog, title);

                fetchConfirmBtn.onclick = async () => {
                    const savePathMode = "same_dir";
                    const options = { download_txt: true, download_image: true, download_rec: true };
                    let okCount = 0, failCount = 0, tagCount = 0, recCount = 0, imgCount = 0;
                    const errs = [];
                    fetchConfirmBtn.disabled = true;
                    cancelFetchBtn.disabled = true;
                    fetchConfirmBtn.style.opacity = "0.6";
                    fetchConfirmBtn.textContent = "加载中...";
                    // 并发抓取（每条 LoRA 独立请求），显著缩短批量耗时
                    let doneCount = 0;
                    const runOne = async (f) => {
                        const short = String(f).split(/[\\]/).pop();
                        statusLine.textContent = `加载中 ${Math.min(doneCount + 1, files.length)}/${files.length}：${short}`;
                        try {
                            const response = await api.fetchApi('/malora/lora/fetch_metadata', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    lora_name: f,
                                    options: options,
                                    save_path_mode: savePathMode,
                                    overwrite: false,
                                    force_refresh: true,
                                })
                            });
                            const rj = await response.json();
                            if (!(response.ok || ['success','partial','skipped'].includes(rj && rj.status))) {
                                throw new Error((rj && rj.message) || ('HTTP ' + response.status));
                            }
                            const data = (rj && rj.data) || {};
                            const v = typeof data.triggerWords === "string" ? data.triggerWords.trim() : "";
                            const rw = Number(data.recommendedWeight);
                            const hasRec = Number.isFinite(rw) && rw > 0;
                            if (v || hasRec) mplApplyMetadataData(this, f, data);
                            if (v) tagCount++;
                            if (hasRec) recCount++;
                            mplBumpImage(f);
                            if (this.refreshLoraImageCache) this.refreshLoraImageCache(f);
                            imgCount++;
                            okCount++;
                        } catch (e) {
                            failCount++;
                            errs.push(`${short}: ${e.message}`);
                        } finally {
                            doneCount++;
                        }
                    };
                    let cursor = 0;
                    const worker = async () => {
                        while (cursor < files.length) {
                            const f = files[cursor++];
                            await runOne(f);
                        }
                    };
                    await Promise.all(Array.from({ length: Math.min(3, files.length) }, () => worker()));
                    // 刚抓到的预览图要能立刻出现在 LoRA 选择弹窗里
                    mplNotifyPreviewUpdated(files);
                    statusLine.style.color = "#8b8d9b";
                    statusLine.textContent = `完成：处理 ${okCount} 个（触发词 ${tagCount} 个、推荐权重 ${recCount} 个、预览 ${imgCount} 个），失败 ${failCount} 个`;
                    if (failCount) void mplAlert(`部分失败：` + String.fromCharCode(10) + errs.join(String.fromCharCode(10)));
                    await mplLoadExtraInfo(true);
                    if (this.renderEmbeddedList) this.renderEmbeddedList();
                    if (this.updateWidget) this.updateWidget();
                    // 「添加/替换 LoRA」窗口开着时立即重绘，让刚爬到的预览图马上显示
                    if (this._addLoraModal && this._addLoraModal.isConnected && this._refreshFileListFunc) {
                        try { await this._refreshFileListFunc(); } catch (e) { console.error(e); }
                    }
                    fetchConfirmBtn.disabled = false;
                    cancelFetchBtn.disabled = false;
                    fetchConfirmBtn.style.opacity = "1";
                    fetchConfirmBtn.textContent = "完成";
                    setTimeout(closeFetch, 700);
                };
            };

            nodeType.prototype.fetchAllLoraMetadata = async function() {
                const origin = this;
                if (this._mplFetchAllRunning) { void mplAlert("正在补全中，请稍候…"); return; }
                const graphNodes = mplMetadataGraphNodes(origin);
                const nameToNodes = new Map();
                const names = [];
                for (const target of graphNodes) {
                    for (const name of mplCollectMetadataNames(target)) {
                        const key = mplMetadataNameKey(name);
                        if (!key) continue;
                        if (!nameToNodes.has(key)) { nameToNodes.set(key, new Set()); names.push(name); }
                        nameToNodes.get(key).add(target);
                    }
                }
                if (!names.length) { void mplAlert("当前工作流的 LoRA 组里还没有 LoRA，请先添加"); return; }
                if (!(await mplConfirm(`将强制重新爬取当前工作流中 ${names.length} 个 LoRA 的信息（触发词+预览图），\n并把结果更新到所有已成型组里。\n\n本地自命名、来源查不到的 LoRA 会跳过，保持原样。\n\n开始吗？`, { okText: "开始" }))) return;

                this._mplFetchAllRunning = true;
                const overlay = document.createElement("div");
                overlay.style.cssText = "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.62);z-index:10030;display:flex;align-items:center;justify-content:center;";
                const dlg = document.createElement("div");
                dlg.style.cssText = "background:#1e1e1e;border:1px solid #3a3a3a;border-radius:12px;padding:22px 24px;min-width:440px;max-width:560px;width:90%;box-shadow:0 12px 40px rgba(0,0,0,0.9);color:#e6e8f0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;";
                const ttl = document.createElement("div");
                ttl.textContent = "一键补全成型组信息";
                ttl.style.cssText = "font-size:16px;font-weight:600;margin-bottom:6px;";
                const sub = document.createElement("div");
                sub.textContent = `共 ${names.length} 个 LoRA · 强制重爬并回填到所有组`;
                sub.style.cssText = "font-size:12px;color:#9aa0b5;margin-bottom:16px;";
                const cur = document.createElement("div");
                cur.style.cssText = "font-size:12px;color:#c8cad6;margin-bottom:10px;min-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
                const barWrap = document.createElement("div");
                barWrap.style.cssText = "height:8px;background:#2a2d38;border-radius:4px;overflow:hidden;margin-bottom:10px;";
                const bar = document.createElement("div");
                bar.style.cssText = "height:100%;width:0%;background:#4CAF50;transition:width .15s;";
                barWrap.appendChild(bar);
                const stat = document.createElement("div");
                stat.style.cssText = "font-size:12px;color:#9aa0b5;min-height:18px;";
                const btnRow = document.createElement("div");
                btnRow.style.cssText = "display:flex;justify-content:flex-end;margin-top:16px;padding-top:14px;border-top:1px solid #2a2a2a;";
                const stopBtn = document.createElement("button");
                stopBtn.textContent = "停止";
                stopBtn.type = "button";
                stopBtn.style.cssText = "padding:7px 18px;background:#3a3a3a;border:1px solid #555;color:#fff;border-radius:6px;cursor:pointer;font-size:13px;";
                const closeBtn = document.createElement("button");
                closeBtn.textContent = "关闭";
                closeBtn.type = "button";
                closeBtn.style.cssText = "padding:7px 18px;background:#4CAF50;border:none;color:#fff;border-radius:6px;cursor:pointer;font-size:13px;display:none;";
                btnRow.appendChild(stopBtn); btnRow.appendChild(closeBtn);
                [ttl, sub, cur, barWrap, stat, btnRow].forEach(el => dlg.appendChild(el));
                overlay.appendChild(dlg); document.body.appendChild(overlay);
                for (const ev of ["pointerdown","pointermove","pointerup","mousedown","wheel","keydown"]) {
                    dlg.addEventListener(ev, e => e.stopPropagation(), ev === "wheel" ? { passive: false } : undefined);
                }
                const close = () => { try { document.body.removeChild(overlay); } catch (e) {} };
                closeBtn.onclick = close;

                const settings = {
                    download_txt: true, download_json: true, download_image: true, download_rec: true,
                    save_path: "same_dir", overwrite: true, update_existing: true, force_refresh: true,
                };
                const state = { running: false, cancelRequested: false, pauseResult: null };
                stopBtn.onclick = () => { state.cancelRequested = true; stopBtn.disabled = true; stopBtn.textContent = "停止中…"; cur.textContent = "正在停止，等待当前文件完成…"; };
                let filled = 0, recFilled = 0, notFound = 0, failed = 0;
                const affected = new Set(graphNodes);
                try {
                    const results = await mplRunMetadataQueue(names, settings, state, ({ current, completed, total, result }) => {
                        cur.textContent = `处理中 ${completed}/${total}：${String(current).split(/[\\/]/).pop()}`;
                        bar.style.width = Math.round(completed / Math.max(1, total) * 100) + "%";
                        if (result) {
                            const w = String(result.data?.triggerWords || "").trim();
                            const hasRec = typeof result.data?.recommendedWeight === "number" && result.data.recommendedWeight > 0;
                            if (w || hasRec) {
                                if (w) filled++;
                                if (hasRec) recFilled++;
                                for (const target of (nameToNodes.get(mplMetadataNameKey(result.name)) || [])) {
                                    if (mplApplyMetadataData(target, result.name, result.data)) affected.add(target);
                                }
                                try { mplBumpImage(result.name); } catch (e) {}
                            }
                            if (result.status === "not_found" || result.field_states?.txt?.state === "not_found") notFound++;
                            if (result.status === "error") failed++;
                        }
                    });
                    failed += results.filter(r => r.status === "error").length;
                } catch (e) {
                    failed++;
                    console.warn("[MA Loader] 一键补全异常:", e);
                }

                try { await mplLoadExtraInfo(true); } catch (e) {}
                for (const target of affected) {
                    try {
                        target.updateWidget?.();
                        target.renderEmbeddedList?.();
                        if (target._addLoraModal?.isConnected && target._refreshFileListFunc) { try { await target._refreshFileListFunc(); } catch (e) {} }
                    } catch (e) {}
                }
                bar.style.width = "100%";
                bar.style.background = state.pauseResult ? "#EF6C00" : "#4CAF50";
                const pauseNote = state.pauseResult ? "（来源请求受限，已暂停，可稍后重试）" : "";
                stat.textContent = `完成：触发词 ${filled} 个 · 推荐权重 ${recFilled} 个 · 来源未找到 ${notFound} 个 · 失败 ${failed} 个 ${pauseNote}`;
                cur.textContent = state.cancelRequested ? "已停止" : "已全部处理";
                stopBtn.style.display = "none";
                closeBtn.style.display = "inline-block";
                this._mplFetchAllRunning = false;
            };

            nodeType.prototype.showBatchMetadataModal = function() {
                if (mplMetadataModal?.isConnected) {
                    mplMetadataModal.focus();
                    return;
                }
                const node = this;
                const state = { running: false, cancelRequested: false };
                const results = new Map();
                let localFiles = [];
                let metadata = {};
                let fieldStates = {};
                let sharedInfo = {};
                let visibleNames = [];
                // 基础模型范围：清单来自 LoRA Manager，本身没有触发词，
                // 只下载 Civitai 元信息与预览图（这样两边天然同步）
                let inBaseScope = false;
                let baseScopeFiles = [];
                let baseScopeMap = new Map();   // 相对名 -> LM 的 file_path
                const selected = new Set();
                let selectionTouched = false;
                let inventoryCheckboxes = [];
                let loadingFiles = true;
                let inventoryReady = false;
                let closed = false;
                let lastSettings = null;
                const el = (tag, text, className, parent) => {
                    const element = document.createElement(tag);
                    if (text) element.textContent = mplT(text);
                    if (className) element.className = className;
                    if (parent) parent.appendChild(element);
                    return element;
                };
                const dialog = el("div", "", "mpl-metadata-dialog");
                dialog.style.left = Math.max(20, (window.innerWidth - Math.min(820, window.innerWidth - 40)) / 2) + "px";
                dialog.style.top = Math.max(28, (window.innerHeight - Math.min(600, window.innerHeight - 56)) / 2) + "px";
                dialog.setAttribute("role", "dialog");
                dialog.setAttribute("aria-modal", "false");
                dialog.setAttribute("aria-label", mplT("LoRA 信息管理"));
                dialog.tabIndex = -1;
                const header = el("div", "", "mpl-metadata-header", dialog);
                const _hdrIcon = el("span", "", "mpl-metadata-header-icon", header);
                _hdrIcon.innerHTML = mplIcon("list", 16);
                _hdrIcon.style.cssText = "display:inline-flex;color:#6c8cff;";
                el("div", "LoRA 信息管理", "mpl-metadata-title", header);
                const headerCloseBtn = el("button", "×", "mpl-metadata-close", header);
                headerCloseBtn.type = "button";
                headerCloseBtn.setAttribute("aria-label", mplT("关闭"));
                headerCloseBtn.title = mplT("关闭");
                const body = el("div", "", "mpl-metadata-body", dialog);
                const filters = el("div", "", "mpl-metadata-filters", body);
                const filterRow = el("div", "", "mpl-metadata-filter-row", filters);
                const scopeRow = el("label", "", "mpl-metadata-field mpl-metadata-scope", filterRow);
                el("span", "下载范围", "", scopeRow);
                const scopeSelect = el("select", "", "", scopeRow);
                scopeSelect.setAttribute("aria-label", mplT("下载范围"));
                const addScope = (value, text, translate = true) => {
                    const option = el("option", "", "", scopeSelect);
                    option.value = value;
                    option.textContent = translate ? mplT(text) : text;
                };
                addScope("all", "全部本地 LoRA");
                addScope("node", "当前节点全部 LoRA（含禁用项）");
                addScope("base", "全部本地基础模型（Checkpoint / Diffusion）", false);
                (node.loraData?.folders || []).forEach((folder, index) => {
                    addScope(`folder:${index}`, `${mplT("节点文件夹：")}${folder.name}`, false);
                });
                scopeSelect.value = "all";
                const directoryRow = el("div", "", "mpl-metadata-field mpl-metadata-directory", filterRow);
                el("span", "本地目录", "", directoryRow);
                const directorySelect = el("select", "", "", directoryRow);
                directorySelect.setAttribute("aria-label", mplT("本地目录"));
                const recursiveLabel = el("label", "", "mpl-metadata-check", filterRow);
                const recursiveCheckbox = el("input", "", "", recursiveLabel);
                recursiveCheckbox.type = "checkbox";
                recursiveCheckbox.checked = true;
                recursiveCheckbox.setAttribute("aria-label", mplT("包含子目录"));
                el("span", "包含子目录", "", recursiveLabel);
                const searchRow = el("div", "", "mpl-metadata-filter-row mpl-metadata-search-row", filters);
                const search = el("input", "", "mpl-metadata-search", searchRow);
                search.type = "search";
                search.placeholder = mplT("搜索文件名、路径或标题…");
                search.setAttribute("aria-label", mplT("搜索文件名、路径或标题…"));
                const statusSelect = el("select", "", "mpl-metadata-status-filter", searchRow);
                statusSelect.setAttribute("aria-label", mplT("信息状态筛选"));
                for (const [value, label] of [["pending", "仅看待处理"], ["local_missing", "所有本地缺项"], ["not_found", "未找到来源"], ["all", "全部状态"]]) {
                    const option = el("option", label, "", statusSelect);
                    option.value = value;
                }
                statusSelect.value = "pending";
                const workspace = el("div", "", "mpl-metadata-workspace", body);
                const settingsPanel = el("div", "", "mpl-metadata-settings", workspace);
                const typeLabels = { download_txt: "触发词 (.txt)", download_image: "预览图像" };
                const fixedInfo = el("div", "触发词 (.txt) + 预览图像固定全量下载，并检测作者推荐权重；与 LoRA Manager 互通，已有信息不会重复下载。",
                    "mpl-metadata-hint", settingsPanel);
                fixedInfo.style.cssText = "font-size:12px;color:#9aa0b5;line-height:1.6;";
                const modeRow = el("label", "", "mpl-metadata-setting-group", settingsPanel);
                el("span", "处理方式", "mpl-metadata-caption", modeRow);
                const modeSelect = el("select", "", "", modeRow);
                modeSelect.setAttribute("aria-label", mplT("处理方式"));
                for (const [value, label] of [["missing", "补全所选信息"], ["recheck", "重新检查来源"], ["update", "更新已有信息"]]) {
                    const option = el("option", label, "", modeSelect);
                    option.value = value;
                }
                modeSelect.value = "missing";
                const modeHelp = el("div", "", "mpl-metadata-mode-help", settingsPanel);
                const library = el("div", "", "mpl-metadata-library", workspace);
                const sharedWarning = el("div", "", "mpl-metadata-warning", library);
                const selectionRow = el("div", "", "mpl-metadata-selection", library);
                const selectVisibleBtn = el("button", "选择当前可见项", "", selectionRow);
                const clearSelectionBtn = el("button", "清空选择", "", selectionRow);
                const refreshInventoryBtn = el("button", "刷新列表", "mpl-metadata-refresh", searchRow);
                [selectVisibleBtn, clearSelectionBtn, refreshInventoryBtn].forEach(button => { button.type = "button"; });
                const preflightRow = el("div", "", "mpl-metadata-counts", selectionRow);
                const preflightCounters = {};
                for (const [key, label] of [["scoped", "当前范围"], ["selected", "已勾选"], ["need", "将处理"], ["notFound", "未找到来源"], ["complete", "无需获取"], ["issues", "本地异常"]]) {
                    const stat = el("span", "", "", preflightRow);
                    el("span", label, "", stat);
                    preflightCounters[key] = el("span", "", "", stat);
                    preflightCounters[key].style.marginLeft = "4px";
                }
                el("div", "只有当前范围和筛选结果中勾选的 LoRA 会被处理。", "mpl-metadata-hint", library);
                const inventoryErrors = el("div", "", "mpl-metadata-warning", library);
                const inventoryWrap = el("div", "", "mpl-metadata-inventory", library);
                const inventoryTable = el("table", "", "mpl-metadata-table", inventoryWrap);
                const head = el("thead", "", "", inventoryTable);
                const headRow = el("tr", "", "", head);
                const headCells = {};
                for (const [key, label, width] of [["select", "选择", "42px"], ["file", "LoRA 文件", ""], ["info", "LoRA 信息", "96px"]]) {
                    const cell = el("th", label, "", headRow);
                    if (width) cell.style.width = width;
                    headCells[key] = cell;
                }
                const inventoryBody = el("tbody", "", "", inventoryTable);
                const resultDetails = el("details", "", "mpl-metadata-results", library);
                el("summary", "处理结果", "", resultDetails);
                const stats = el("div", "", "mpl-metadata-stats", resultDetails);
                const resultList = el("div", "", "mpl-metadata-result-list", resultDetails);
                const progressPanel = el("div", "", "mpl-metadata-progress", dialog);
                const phase = el("div", "准备就绪", "mpl-metadata-progress-text", progressPanel);
                phase.setAttribute("aria-live", "polite");
                const progressRow = el("div", "", "mpl-metadata-progress-row", progressPanel);
                const progress = el("progress", "", "", progressRow);
                progress.max = 1;
                progress.value = 0;
                const progressCount = el("span", "", "mpl-metadata-progress-count", progressRow);
                progressCount.textContent = "0 / 0";
                const currentName = el("div", "", "mpl-metadata-current", progressPanel);
                const counters = {};
                const statusLabels = { success: "已补充", checked: "检查完成", reviewed: "已整理", restored: "已恢复", skipped: "已跳过", not_found: "未找到来源", partial: "部分完成", error: "失败" };
                const statusCounts = Object.fromEntries(Object.keys(statusLabels).map(status => [status, 0]));
                for (const [status, label] of Object.entries(statusLabels)) {
                    const stat = el("span", "", "", stats);
                    el("span", label, "", stat);
                    counters[status] = el("span", "", "", stat);
                    counters[status].style.marginLeft = "4px";
                    counters[status].textContent = "0";
                }
                const footer = el("div", "", "mpl-metadata-footer", dialog);
                const closeBtn = el("button", "关闭", "", footer);
                el("div", "", "mpl-metadata-footer-spacer", footer);
                const stopBtn = el("button", "停止后续下载", "", footer);
                const retryBtn = el("button", "重试当前范围失败项", "", footer);
                retryBtn.title = mplT("仅重试当前可见且勾选的失败项，沿用上次处理方式和失败字段。");
                const startBtn = el("button", "开始下载", "mpl-metadata-primary", footer);
                [closeBtn, stopBtn, retryBtn, startBtn].forEach(button => { button.type = "button"; });
                stopBtn.disabled = true;
                retryBtn.disabled = true;
                const readSettings = () => ({
                    download_txt: true,
                    download_image: true,
                    download_rec: true,
                    save_path: "same_dir",
                    overwrite: modeSelect.value === "update",
                    update_existing: modeSelect.value === "update",
                    force_refresh: ["update", "recheck"].includes(modeSelect.value),
                    local_action: ["adopt", "restore"].includes(modeSelect.value) ? modeSelect.value : null,
                });
                const isLocalAction = () => ["adopt", "restore"].includes(modeSelect.value);
                const scopeNames = () => inBaseScope
                    ? baseScopeFiles.slice()
                    : mplCollectMetadataNames(node, scopeSelect.value, localFiles || []);
                const selectedNames = () => mplMetadataPreflight(visibleNames, selected, readSettings(), metadata, fieldStates).actionableNames;
                const retryNames = () => {
                    const visible = new Set(visibleNames.map(mplMetadataNameKey));
                    return Array.from(results.values()).filter(result => selected.has(mplMetadataNameKey(result.name)) && visible.has(mplMetadataNameKey(result.name)) && ["error", "partial"].includes(result.status)).map(result => result.name);
                };
                const updateControls = () => {
                    const busy = state.running || loadingFiles;
                    for (const control of [scopeSelect, modeSelect, directorySelect, recursiveCheckbox, search, statusSelect, selectVisibleBtn, clearSelectionBtn, refreshInventoryBtn]) control.disabled = busy;
                    inventoryCheckboxes.forEach(checkbox => { checkbox.disabled = busy; });
                    const preflight = mplMetadataPreflight(visibleNames, selected, readSettings(), metadata, fieldStates);
                    const hasSharedSelection = !isLocalAction() && mplMetadataHasSharedSelection(preflight.actionableNames, sharedInfo);
                    sharedWarning.textContent = hasSharedSelection ? mplT("选中项包含共享信息文件的同名模型，请每组只选择一个。") : "";
                    startBtn.disabled = busy || !inventoryReady || !preflight.need || hasSharedSelection;
                    retryBtn.disabled = busy || isLocalAction() || !lastSettings || !retryNames().length;
                    stopBtn.disabled = !state.running || state.cancelRequested || state.localReview;
                    closeBtn.disabled = state.running;
                    headerCloseBtn.disabled = state.running;
                    phase.title = phase.textContent;
                    for (const key of Object.keys(preflightCounters)) preflightCounters[key].textContent = loadingFiles ? "…" : String(preflight[key]);
                };
                const autoSelectPending = () => {
                    selected.clear();
                    for (const name of scopeNames()) {
                        const key = mplMetadataNameKey(name);
                        if (!mplMetadataNeeds(name, readSettings(), metadata, fieldStates)) continue;
                        if (!isLocalAction() && (sharedInfo[key] || []).some(sharedName => selected.has(mplMetadataNameKey(sharedName)))) continue;
                        selected.add(key);
                    }
                };
                const _invRenderToken = { n: 0 };
                const renderInventory = () => {
                    const _tok = ++_invRenderToken.n;
                    visibleNames = mplFilterMetadataNames(scopeNames(), {
                        directory: directorySelect.value,
                        recursive: recursiveCheckbox.checked,
                        search: search.value,
                        status: statusSelect.value,
                    }, readSettings(), metadata, fieldStates);
                    inventoryBody.replaceChildren();
                    inventoryCheckboxes = [];
                    const _labels = { present: "已有", missing: "待获取", unavailable: "未提供", not_found: "未匹配", error: "失败", invalid: "不可用", unsupported: "不支持", unresolved: "未提取", local_error: "读取异常", user_skipped: "已整理" };
                    const _typeLabels = { txt: "txt", image: "预览" };
                    let _i = 0;
                    const _buildRow = (name) => {
                        const key = mplMetadataNameKey(name);
                        const row = el("tr", "", "", null);
                        const selectCell = el("td", "", "", row);
                        const checkbox = el("input", "", "", selectCell);
                        checkbox.type = "checkbox";
                        checkbox.checked = selected.has(key);
                        checkbox.setAttribute("data-lora-name", name);
                        checkbox.setAttribute("aria-label", name);
                        checkbox.onchange = () => {
                            selectionTouched = true;
                            if (checkbox.checked) selected.add(key); else selected.delete(key);
                            updateControls();
                        };
                        inventoryCheckboxes.push(checkbox);
                        const nameCell = el("td", "", "mpl-metadata-file", row);
                        nameCell.title = name;
                        const parts = mplMetadataNameKey(name).split("/");
                        const fileName = el("div", "", "mpl-metadata-file-name", nameCell);
                        fileName.textContent = parts.pop();
                        const filePath = el("div", "", "mpl-metadata-file-path", nameCell);
                        filePath.textContent = parts.join("/") || mplT("根目录");
                        if (sharedInfo[key]?.length) filePath.title = `${mplT("共享信息文件：")}${sharedInfo[key].join(", ")}`;
                        // 只看 Lora Manager 是否已有完整信息
                        const hasLm = !!metadata[key]?.lm;
                        const infoCell = el("td", "", "", row);
                        const infoStatus = el("span", hasLm ? "已有" : "缺",
                            "mpl-metadata-status " + (hasLm ? "mpl-metadata-present" : "mpl-metadata-missing"), infoCell);
                        infoStatus.title = hasLm
                            ? mplT("Lora Manager 已有该模型的完整信息")
                            : mplT("Lora Manager 里还没有该模型的完整信息，需要下载");
                        return row;
                    };
                    // 分批渲染：首屏一批直接出，其余用 rAF 逐帧追加，避免大列表卡顿
                    const _BATCH = 100;
                    const _runBatch = () => {
                        if (_tok !== _invRenderToken.n) return;
                        const frag = document.createDocumentFragment();
                        const end = Math.min(_i + _BATCH, visibleNames.length);
                        for (; _i < end; _i++) frag.appendChild(_buildRow(visibleNames[_i]));
                        inventoryBody.appendChild(frag);
                        if (_i < visibleNames.length) requestAnimationFrame(_runBatch);
                        else if (!visibleNames.length) {
                            const row = el("tr", "", "", inventoryBody);
                            const cell = el("td", inBaseScope ? "暂无符合条件的基础模型" : "暂无符合条件的 LoRA", "mpl-metadata-hint", row);
                            cell.style.textAlign = "center";
                            cell.style.padding = "20px";
                            cell.colSpan = 3;
                        }
                    };
                    if (!visibleNames.length) {
                        const row = el("tr", "", "", inventoryBody);
                        const cell = el("td", inBaseScope ? "暂无符合条件的基础模型" : "暂无符合条件的 LoRA", "mpl-metadata-hint", row);
                        cell.style.textAlign = "center";
                        cell.style.padding = "20px";
                        cell.colSpan = 3;
                    } else {
                        _runBatch();
                    }
                    updateControls();
                };
                const saveSettings = () => {
                    if (!selectionTouched) autoSelectPending();
                    renderInventory();
                };
                scopeSelect.onchange = async () => {
                    const wantBase = scopeSelect.value === "base";
                    if (wantBase !== inBaseScope) {
                        setScopeUi(wantBase);
                        selected.clear();
                        selectionTouched = false;
                        clearRunResults();
                        inventoryReady = false;
                        if (wantBase) { await loadBaseScope(); return; }
                        await loadInventory(true);
                        return;
                    }
                    if (!selectionTouched) autoSelectPending();
                    renderInventory();
                };
                directorySelect.onchange = renderInventory;
                recursiveCheckbox.onchange = renderInventory;
                search.oninput = renderInventory;
                statusSelect.onchange = renderInventory;
                const updateModeHelp = () => {
                    const help = {
                        update: ["更新所选类型的现有信息文件（含 .txt）；节点权重和自定义触发词保持不变。", "覆盖所选信息文件，节点设置不变。"],
                        recheck: ["重查未提供、未匹配或未提取的所选字段，保留已有文件和节点设置。", "重查缺项，保留已有内容。"],
                        missing: ["补全未检查或获取失败的所选字段；已确认无内容的字段跳过，保留已有文件和节点设置。", "补全待处理项，已确认空值不重复获取。"],
                        adopt: ["将所选字段标记为用户已整理，普通补全跳过；不检查在线来源，可随时撤销。", "人工标记已整理，不联网。"],
                        restore: ["仅撤销所选字段的人工整理标记，恢复原来的补全判断；不会立即获取在线信息。", "撤销人工标记，不联网。"],
                    }[modeSelect.value];
                    modeHelp.title = mplT(help[0]);
                    modeHelp.textContent = mplT(help[1]);
                    startBtn.textContent = mplT(modeSelect.value === "adopt" ? "保存整理标记" : modeSelect.value === "restore" ? "恢复自动补全" : "开始下载");
                };
                modeSelect.onchange = () => {
                    statusSelect.value = modeSelect.value === "update" ? "all" : modeSelect.value === "recheck" ? "local_missing" : "pending";
                    if (!selectionTouched || isLocalAction()) autoSelectPending();
                    updateModeHelp();
                    renderInventory();
                };
                selectVisibleBtn.onclick = () => {
                    selectionTouched = true;
                    visibleNames.forEach(name => selected.add(mplMetadataNameKey(name)));
                    renderInventory();
                };
                clearSelectionBtn.onclick = () => {
                    selectionTouched = true;
                    selected.clear();
                    renderInventory();
                };
                const loadInventory = async (autoSelect = false, force = false) => {
                    loadingFiles = true;
                    if (!state.running) phase.textContent = mplT("正在读取本地 LoRA 列表…");
                    updateControls();
                    try {
                        const response = await api.fetchApi("/malora/lora/list?include_metadata=true" + (force ? "&force=1" : ""));
                        const data = await response.json();
                        if (!response.ok || data.error || !Array.isArray(data.files)) throw new Error(data.error || data.message || mplT("读取本地 LoRA 列表失败"));
                        if (closed) return;
                        localFiles = data.files;
                        metadata = Object.fromEntries(Object.entries(data.metadata || {}).map(([name, values]) => [mplMetadataNameKey(name), values]));
                        if (data.field_states) fieldStates = Object.fromEntries(Object.entries(data.field_states).map(([name, values]) => [mplMetadataNameKey(name), values]));
                        sharedInfo = Object.fromEntries(Object.entries(data.shared_info || {}).map(([name, group]) => [mplMetadataNameKey(name), group]));
                        inventoryReady = true;
                        mplSetLoraNameList(localFiles);
                        const oldDirectory = directorySelect.value;
                        directorySelect.replaceChildren();
                        for (const [value, label] of [["", "所有目录"], [".", "根目录"]]) {
                            const option = el("option", label, "", directorySelect);
                            option.value = value;
                        }
                        const directories = new Set();
                        for (const name of localFiles) {
                            const parts = mplMetadataNameKey(name).split("/").slice(0, -1);
                            for (let length = 1; length <= parts.length; length++) directories.add(parts.slice(0, length).join("/"));
                        }
                        for (const directory of [...directories].sort((a, b) => a.localeCompare(b))) {
                            const option = el("option", "", "", directorySelect);
                            option.value = directory;
                            option.textContent = directory;
                        }
                        // 记忆上次选中的目录：优先沿用本次会话已选，否则读 localStorage
                        let _savedDir = oldDirectory;
                        if (!_savedDir) {
                            try { _savedDir = localStorage.getItem("MA_META_DIR") || ""; } catch(e) {}
                        }
                        directorySelect.value = [...directorySelect.options].some(option => option.value === _savedDir) ? _savedDir : "";
                        try { localStorage.setItem("MA_META_DIR", directorySelect.value); } catch(e) {}
                        inventoryErrors.replaceChildren();
                        if (Array.isArray(data.errors) && data.errors.length) {
                            el("div", "清单读取异常", "", inventoryErrors);
                            for (const error of data.errors) {
                                const errorLine = el("div", "", "", inventoryErrors);
                                errorLine.textContent = `${error.path || ""}: ${error.error || ""}`;
                            }
                        }
                        if (data.record_warning) {
                            const warning = el("div", "", "", inventoryErrors);
                            warning.textContent = `${mplT("检查记录未保存：")}${data.record_warning}`;
                        }
                        if (autoSelect) autoSelectPending();
                        if (!state.running) phase.textContent = mplT("准备就绪");
                    } catch (error) {
                        inventoryErrors.textContent = `${mplT("读取本地 LoRA 列表失败")}: ${error.message}`;
                        if (!state.running) phase.textContent = mplT("读取本地 LoRA 列表失败");
                    } finally {
                        loadingFiles = false;
                        if (!closed) renderInventory();
                    }
                };
                // 记住用户选中的目录
                directorySelect.addEventListener("change", () => {
                    try { localStorage.setItem("MA_META_DIR", directorySelect.value); } catch(e) {}
                });
                // 基础模型范围：不自己扫目录，直接读 LoRA Manager 的清单，
                // 这样模型信息与 LoRA Manager 通用且同步（预览图也走它的 preview_url）
                const rebuildDirectoryOptions = (files) => {
                    const oldDirectory = directorySelect.value;
                    directorySelect.replaceChildren();
                    for (const [value, label] of [["", "所有目录"], [".", "根目录"]]) {
                        const option = el("option", label, "", directorySelect);
                        option.value = value;
                    }
                    const directories = new Set();
                    for (const name of files) {
                        const parts = mplMetadataNameKey(name).split("/").slice(0, -1);
                        for (let length = 1; length <= parts.length; length++) directories.add(parts.slice(0, length).join("/"));
                    }
                    for (const directory of [...directories].sort((a, b) => a.localeCompare(b))) {
                        const option = el("option", "", "", directorySelect);
                        option.value = directory;
                        option.textContent = directory;
                    }
                    let saved = oldDirectory;
                    if (!saved) { try { saved = localStorage.getItem("MA_META_DIR") || ""; } catch (e) {} }
                    directorySelect.value = [...directorySelect.options].some(option => option.value === saved) ? saved : "";
                    try { localStorage.setItem("MA_META_DIR", directorySelect.value); } catch (e) {}
                };
                const setScopeUi = (isBase) => {
                    inBaseScope = isBase;
                    headCells.file.textContent = mplT(isBase ? "基础模型文件" : "LoRA 文件");
                    headCells.info.textContent = mplT(isBase ? "模型信息" : "LoRA 信息");
                    fixedInfo.textContent = isBase
                        ? mplT("基础模型没有触发词；这里只下载 Civitai 的模型信息与预览图，与 LoRA Manager 同步。")
                        : mplT("触发词 (.txt) + 预览图像固定全量下载，并检测作者推荐权重；与 LoRA Manager 互通，已有信息不会重复下载。");
                    [...modeSelect.options].forEach(option => {
                        option.disabled = isBase && ["adopt", "restore"].includes(option.value);
                    });
                    if (isBase && ["adopt", "restore"].includes(modeSelect.value)) modeSelect.value = "missing";
                };
                const loadBaseScope = async () => {
                    loadingFiles = true;
                    inventoryReady = false;
                    updateControls();
                    phase.textContent = mplT("正在读取基础模型列表…");
                    try {
                        const response = await api.fetchApi("/malora/base_models/list?force=1");
                        const data = await response.json();
                        if (data && data.error) throw new Error(data.error);
                        const items = (data && data.items) || [];
                        if (closed) return;
                        baseScopeFiles = [];
                        baseScopeMap = new Map();
                        const nextMeta = {};
                        const nextStates = {};
                        for (const item of items) {
                            if (!item || !item.file_path) continue;
                            const folder = String(item.folder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
                            const rel = folder ? (folder + "/" + item.file_name) : item.file_name;
                            const key = mplMetadataNameKey(rel);
                            if (baseScopeMap.has(key)) continue;
                            baseScopeMap.set(key, item.file_path);
                            baseScopeFiles.push(rel);
                            const hasPreview = !!(item.preview_path || item.preview_url);
                            nextMeta[key] = {
                                // 基础模型没有触发词，可补的只有「预览图 + Civitai 元信息」，
                                // 所以这里用「有没有预览图」当作已有信息的判据：
                                // NO PREVIEW 的条目默认就进待下载队列
                                lm: hasPreview,
                                image: hasPreview,
                                title: item.model_name,
                                base_model: item.base_model,
                                sub_type: item.sub_type,
                            };
                            nextStates[key] = {
                                txt: { state: "unsupported", needs_fetch: false },
                                json: { state: "unsupported", needs_fetch: false },
                                image: { state: hasPreview ? "present" : "missing", needs_fetch: !hasPreview },
                            };
                        }
                        metadata = nextMeta;
                        fieldStates = nextStates;
                        sharedInfo = {};
                        inventoryReady = true;
                        rebuildDirectoryOptions(baseScopeFiles);
                        selected.clear();
                        selectionTouched = false;
                        autoSelectPending();
                        phase.textContent = `${mplT("基础模型")} ${baseScopeFiles.length} ${mplT("个（与 LoRA Manager 同步）")}`;
                    } catch (error) {
                        inventoryErrors.textContent = `${mplT("读取基础模型列表失败")}: ${error.message}`;
                        phase.textContent = mplT("读取基础模型列表失败");
                    } finally {
                        loadingFiles = false;
                        if (!closed) renderInventory();
                    }
                };
                refreshInventoryBtn.onclick = () => (inBaseScope ? loadBaseScope() : loadInventory(false, true));
                const resultRows = new Map();
                const updateResults = (result) => {
                    const key = mplMetadataNameKey(result.name);
                    const previous = results.get(key);
                    if (previous) statusCounts[previous.status]--;
                    statusCounts[result.status]++;
                    results.set(key, result);
                    let row = resultRows.get(key);
                    if (!row) {
                        row = el("div", "", "mpl-metadata-result", resultList);
                        resultRows.set(key, row);
                    }
                    row.replaceChildren();
                    const rowTitle = el("div", "", "mpl-metadata-result-title", row);
                    el("span", statusLabels[result.status], "mpl-metadata-result-status" + (["error", "partial"].includes(result.status) ? " mpl-metadata-result-status-error" : ""), rowTitle);
                    const name = el("span", "", "", rowTitle);
                    name.textContent = result.name;
                    const message = el("div", "", "mpl-metadata-result-message", row);
                    message.textContent = result.message || "";
                    const recW = result.data?.recommendedWeight;
                    if (typeof recW === "number" && recW > 0) {
                        const recLine = el("div", "", "mpl-metadata-result-message", row);
                        recLine.style.color = "#81c784";
                        recLine.textContent = `作者推荐权重 ${recW.toFixed(2)}${result.data?.recommendedWeightSource ? "（" + result.data.recommendedWeightSource + "）" : ""}，已保存到信息管理`;
                    } else if (result.data?.recommendedWeightSkipped === true) {
                        const recLine = el("div", "", "mpl-metadata-result-message", row);
                        recLine.style.color = "#9aa0b5";
                        recLine.textContent = "该项无作者推荐权重信息，已跳过";
                    }
                    if (result.unavailable?.length) {
                        const unavailable = el("div", "", "mpl-metadata-result-message", row);
                        const explanations = { unavailable: "来源未提供", not_found: "未找到来源", unsupported: "不支持", unresolved: "未提取" };
                        unavailable.textContent = result.unavailable.map(type => `${mplT(typeLabels[`download_${type}`] || type)}: ${mplT(explanations[result.field_states?.[type]?.state] || "来源未提供")}`).join("; ");
                    }
                    const failureDetails = mplMetadataFailureDetails(result, typeLabels)
                        .map(detail => `${mplT(detail.label)}: ${detail.reason}`);
                    if (failureDetails.length) {
                        const failure = el("div", "", "mpl-metadata-result-message mpl-metadata-result-status-error", row);
                        failure.textContent = `${mplT("失败原因：")}${failureDetails.join("; ")}`;
                    }
                    if (result.record_warning) {
                        const warning = el("div", "", "mpl-metadata-warning", row);
                        warning.textContent = `${mplT("检查记录未保存：")}${result.record_warning}`;
                    }
                    for (const status of Object.keys(counters)) {
                        counters[status].textContent = String(statusCounts[status]);
                    }
                    resultDetails.open = true;
                };
                const clearRunResults = () => {
                    results.clear();
                    resultRows.clear();
                    resultList.replaceChildren();
                    for (const status of Object.keys(counters)) {
                        statusCounts[status] = 0;
                        counters[status].textContent = "0";
                    }
                };
                const runLocalReview = async (names, runSettings) => {
                    if (state.running || loadingFiles || !names.length) return;
                    const reviewed = runSettings.local_action === "adopt";
                    const types = mplMetadataTypes(runSettings);
                    state.running = true;
                    state.localReview = true;
                    state.cancelRequested = false;
                    state.pauseResult = null;
                    lastSettings = null;
                    clearRunResults();
                    progress.max = names.length;
                    progress.value = 0;
                    progressCount.textContent = `0 / ${names.length}`;
                    phase.textContent = mplT(reviewed ? "正在保存整理标记…" : "正在恢复自动补全…");
                    updateControls();
                    try {
                        const response = await api.fetchApi("/malora/lora/local_metadata_review", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ lora_names: names, types, reviewed }),
                        });
                        const result = await response.json();
                        if (!["success", "partial", "error"].includes(result?.status) || !Array.isArray(result.updated) || !Array.isArray(result.errors)) {
                            throw new Error(result?.message || `${mplT("请求失败")} (${response.status})`);
                        }
                        const updated = new Set(result.updated.map(mplMetadataNameKey));
                        const errorsByName = new Map();
                        for (const error of result.errors) {
                            const key = mplMetadataNameKey(error.name);
                            const previous = errorsByName.get(key);
                            errorsByName.set(key, [previous, error.error || mplT("整理标记保存失败")].filter(Boolean).join("\n"));
                        }
                        let failed = 0;
                        for (const name of names) {
                            const key = mplMetadataNameKey(name);
                            const error = errorsByName.get(key) || (!updated.has(key) ? result.message || mplT("未收到此项的处理结果") : null);
                            if (error) {
                                failed++;
                                updateResults({ name, status: "error", message: error });
                            } else {
                                updateResults({ name, status: reviewed ? "reviewed" : "restored", message: mplT(reviewed ? "人工整理标记已保存，普通补全跳过所选缺项。" : "人工整理标记已撤销，未获取在线信息。") });
                            }
                        }
                        progress.value = names.length;
                        progressCount.textContent = `${names.length} / ${names.length}`;
                        await loadInventory(false, true);
                        phase.textContent = failed || result.errors.length || !response.ok || result.status === "error"
                            ? mplT("整理标记未全部完成，请查看结果。")
                            : mplT(reviewed ? "整理标记已保存。" : "已恢复自动补全，尚未获取在线信息。");
                    } catch (error) {
                        for (const name of names) updateResults({ name, status: "error", message: error.message || String(error) });
                        phase.textContent = `${mplT("整理标记处理失败：")}${error.message || String(error)}`;
                    } finally {
                        state.running = false;
                        state.localReview = false;
                        currentName.textContent = "";
                        updateControls();
                    }
                };
                const run = async (names, runSettings, clearResults) => {
                    if (state.running || loadingFiles || !names.length) return;
                    state.cancelRequested = false;
                    state.running = true;
                    lastSettings = { ...runSettings };
                    if (clearResults) clearRunResults();
                    phase.textContent = mplT("下载中…");
                    updateControls();
                    const changedNames = new Set();
                    const affectedNodes = new Set([node]);
                    const graphNodes = mplMetadataGraphNodes(node);
                    const referencesByName = new Map();
                    for (const target of graphNodes) {
                        for (const name of mplCollectMetadataNames(target)) {
                            const key = mplMetadataNameKey(name);
                            if (!referencesByName.has(key)) referencesByName.set(key, new Set());
                            referencesByName.get(key).add(target);
                        }
                    }
                    try {
                        await mplRunMetadataQueue(names, runSettings, state, ({ current, completed, total, result }) => {
                            currentName.textContent = current;
                            currentName.title = current;
                            progress.max = total;
                            progress.value = completed;
                            progressCount.textContent = `${completed} / ${total}`;
                            if (result) {
                                mplMergeMetadataFieldStates(result.name, result, metadata, fieldStates, result.requested_types);
                                // 空跑的「已跳过 / 无需重复处理」不写进结果列表，避免和补全结果混在一起
                                const noopSkipped = result.status === "skipped" && !result.saved?.length
                                    && !(result.data && result.data.triggerWords)
                                    && !(result.data && typeof result.data.recommendedWeight === "number");
                                if (!noopSkipped) updateResults(result);
                                const hasRecW = result.data && typeof result.data.recommendedWeight === "number" && result.data.recommendedWeight > 0;
                                if (result.saved?.length || (result.data && result.data.triggerWords) || hasRecW) {
                                    changedNames.add(result.name);
                                    for (const target of referencesByName.get(mplMetadataNameKey(result.name)) || []) {
                                        mplApplyMetadataData(target, result.name, result.data);
                                        affectedNodes.add(target);
                                    }
                                }
                            }
                        }, metadata, fieldStates);
                        state.running = true;
                        if (changedNames.size) {
                            affectedNodes.forEach(target => target.updateWidget());
                            await loadLoraImageList();
                            for (const target of affectedNodes) {
                                target.renderEmbeddedList();
                                if (target._addLoraModal?.isConnected && target._refreshFileListFunc) await target._refreshFileListFunc();
                                changedNames.forEach(name => target.refreshLoraImageCache(name));
                            }
                        }
                        await loadInventory(false, true);
                        if (state.pauseResult) {
                            const retryAfter = state.pauseResult.retry_after;
                            const retryHint = retryAfter == null ? "" : ` ${mplT(/^\d+(\.\d+)?$/.test(String(retryAfter)) ? "重试等待秒数：" : "建议重试时间：")}${retryAfter}`;
                            phase.textContent = `${mplT("来源请求受限，已暂停后续处理：")}${state.pauseResult.message || mplT("请求失败")}${retryHint}`;
                        } else {
                            phase.textContent = mplT(state.cancelRequested ? "已停止，当前文件已处理完成。" : "信息检查与补全完成");
                        }
                    } catch (error) {
                        phase.textContent = `${mplT("下载任务失败")}: ${error.message}`;
                    } finally {
                        state.running = false;
                        currentName.textContent = "";
                        updateControls();
                    }
                };
                // 基础模型的「下载信息」：直接交给 LoRA Manager 去抓 Civitai，
                // 元信息与预览图写进它自己的 cache/metadata，两边天然同步，也没有触发词
                const runBaseFetch = async (names) => {
                    const targets = (names || []).filter(name => baseScopeMap.has(mplMetadataNameKey(name)));
                    if (state.running || !targets.length) return;
                    state.running = true;
                    state.cancelRequested = false;
                    state.pauseResult = null;
                    state.localReview = false;
                    lastSettings = null;
                    clearRunResults();
                    progress.max = targets.length;
                    progress.value = 0;
                    progressCount.textContent = `0 / ${targets.length}`;
                    updateControls();
                    let filled = 0, notFound = 0, failed = 0;
                    try {
                        for (let i = 0; i < targets.length; i++) {
                            if (state.cancelRequested) break;
                            const name = targets[i];
                            const key = mplMetadataNameKey(name);
                            currentName.textContent = name;
                            currentName.title = name;
                            phase.textContent = mplT("正在下载模型信息…");
                            try {
                                // 走插件自建接口（不依赖 LoRA Manager）：算 SHA256 → Civitai by-hash
                                // → 存 <name>.webp 预览 + 写 <name>.metadata.json（与 LM 同格式）
                                const filePath = baseScopeMap.get(key);
                                const response = await api.fetchApi("/malora/base_models/fetch_info", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ paths: [filePath] }),
                                });
                                const payload = await response.json().catch(() => ({}));
                                const result = (payload && payload.results) ? payload.results[filePath] : null;
                                if (response.ok && result && result.success) {
                                    filled++;
                                    metadata[key] = { ...(metadata[key] || {}), lm: true, image: true };
                                    if (fieldStates[key]) fieldStates[key].image = { state: "present", needs_fetch: false };
                                    const detail = result.preview_path
                                        ? mplT("已写入模型信息与预览图")
                                        : mplT("已写入模型信息（来源未提供图片）");
                                    updateResults({ name, status: "success", message: detail + (result.civitai_name ? `：${result.civitai_name}` : "") });
                                } else {
                                    notFound++;
                                    updateResults({ name, status: "not_found", message: (result && result.error) || mplT("未找到该模型的 Civitai 来源") });
                                }
                            } catch (error) {
                                failed++;
                                updateResults({ name, status: "error", message: error.message || String(error) });
                            }
                            progress.value = i + 1;
                            progressCount.textContent = `${i + 1} / ${targets.length}`;
                        }
                        phase.textContent = `${mplT("完成：更新")} ${filled} · ${mplT("未找到来源")} ${notFound} · ${mplT("失败")} ${failed}`;
                        if (state.cancelRequested) phase.textContent = mplT("已停止");
                        await loadBaseScope();
                    } catch (error) {
                        phase.textContent = `${mplT("下载任务失败")}: ${error.message}`;
                    } finally {
                        state.running = false;
                        currentName.textContent = "";
                        updateControls();
                    }
                };
                const startRun = async (names, runSettings, clearResults) => {
                    const snapshot = names.filter(name =>
                    mplMetadataRequestedTypes(name, runSettings, metadata, fieldStates).length ||
                    mplMetadataRecNeeded(name, runSettings, metadata));
                    if (!snapshot.length) {
                        phase.textContent = mplT("所选信息无需处理。");
                        return;
                    }
                    if (runSettings.local_action) {
                        if (runSettings.local_action === "adopt") {
                            const prompt = [
                                `${mplT("所选 LoRA：")}${snapshot.length}`,
                                `${mplT("信息类型：")}${mplMetadataTypes(runSettings).map(type => mplT(typeLabels[`download_${type}`])).join(", ")}`,
                                mplT("人工确认所选缺项暂不在线补全，不检查来源。可用“恢复自动补全”撤销。"),
                            ].join("\n");
                            if (!(await mplConfirm(prompt, { okText: "继续" }))) return;
                        }
                        return runLocalReview(snapshot, runSettings);
                    }
                    if (mplMetadataHasSharedSelection(snapshot, sharedInfo)) {
                        phase.textContent = mplT("选中项包含共享信息文件的同名模型，请每组只选择一个。");
                        return;
                    }
                    if (runSettings.overwrite) {
                        const types = [...new Set(snapshot.flatMap(name => mplMetadataRequestedTypes(name, runSettings, metadata, fieldStates)))];
                        const existingNames = snapshot.filter(name => mplMetadataRequestedTypes(name, runSettings, metadata, fieldStates).some(type => metadata[mplMetadataNameKey(name)]?.[type] || mplMetadataFieldState(name, type, metadata, fieldStates).state === "invalid"));
                        const existingCount = snapshot.reduce((count, name) => count + mplMetadataRequestedTypes(name, runSettings, metadata, fieldStates).filter(type => metadata[mplMetadataNameKey(name)]?.[type] || mplMetadataFieldState(name, type, metadata, fieldStates).state === "invalid").length, 0);
                        const prompt = [
                            mplT("更新已有信息确认"),
                            `${mplT("所选 LoRA：")}${snapshot.length}`,
                            `${mplT("将更新已有信息的 LoRA：")}${existingNames.length}`,
                            `${mplT("将更新的已有信息项：")}${existingCount}`,
                            `${mplT("信息类型：")}${types.map(type => type === "image" ? mplT("预览图像") : `.${type}`).join(", ")}`,
                            mplT("会覆盖所选模型的已有信息文件，节点权重和自定义触发词保持不变。"),
                        ].join("\n");
                        if (!(await mplConfirm(prompt, { okText: "继续" }))) return;
                    }
                    return run(snapshot, runSettings, clearResults);
                };
                startBtn.onclick = () => {
                    saveSettings();
                    if (inBaseScope) return runBaseFetch(selectedNames());
                    return startRun(selectedNames(), readSettings(), true);
                };
                retryBtn.onclick = () => {
                    if (!lastSettings || isLocalAction()) return;
                    const names = retryNames();
                    const retryTypes = {};
                    for (const name of names) {
                        const result = results.get(mplMetadataNameKey(name));
                        const failed = result?.failed;
                        retryTypes[mplMetadataNameKey(name)] = Array.isArray(failed) && failed.length ? failed : result?.requested_types || mplMetadataTypes(lastSettings || {});
                    }
                    return startRun(names, { ...lastSettings, retry_types: retryTypes }, false);
                };
                const stop = () => {
                    if (!state.running || state.localReview) return;
                    state.cancelRequested = true;
                    phase.textContent = mplT("正在停止：等待当前文件处理完成…");
                    updateControls();
                };
                stopBtn.onclick = stop;
                const close = () => {
                    if (state.running) { stop(); return; }
                    closed = true;
                    releaseDrag?.();
                    dialog.remove();
                    if (mplMetadataModal === dialog) mplMetadataModal = null;
                };
                const handleEsc = event => {
                    event.stopPropagation();
                    if (event.key === "Escape" && !closed) { event.preventDefault(); close(); }
                };
                closeBtn.onclick = close;
                headerCloseBtn.onclick = close;
                for (const eventName of ["pointerdown", "pointermove", "pointerup", "mousedown", "wheel"]) {
                    dialog.addEventListener(eventName, event => event.stopPropagation());
                }
                dialog.addEventListener("keydown", handleEsc);
                dialog.addEventListener("keyup", event => event.stopPropagation());
                header.addEventListener("mousedown", event => {
                    if (!event.target.closest("button")) dialog.focus();
                });
                document.body.appendChild(dialog);
                mplMetadataModal = dialog;
                const releaseDrag = node.makeDialogDraggable(dialog, header);
                updateModeHelp();
                updateControls();
                dialog.focus();
                return loadInventory(true);
            };

            nodeType.prototype.showFetchModal = function(lora, contentAreas, parentOverlay) {
                let fetching = false;

                // 创建遮罩层
                const fetchOverlay = document.createElement("div");
                fetchOverlay.style.cssText = `
                    position: fixed;
                    top: 0;
                    left: 0;
                    width: 100%;
                    height: 100%;
                    background: rgba(0, 0, 0, 0.7);
                    z-index: 10003;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                `;
                
                // 创建弹窗
                const fetchDialog = document.createElement("div");
                fetchDialog.setAttribute("data-magic-i18n", "manual");
                fetchDialog.style.cssText = `
                    background: #1e1e1e;
                    border: 1px solid #3a3a3a;
                    border-radius: 12px;
                    padding: 24px;
                    min-width: 500px;
                    max-width: 600px;
                    width: 90%;
                    box-shadow: 0 12px 40px rgba(0,0,0,0.9);
                    z-index: 10004;
                    position: relative;
                `;
                
                // 标题栏（可拖拽）
                const title = document.createElement("div");
                title.textContent = "爬取 LoRA 信息";
                title.style.cssText = `
                    font-size: 18px;
                    font-weight: 600;
                    color: #fff;
                    margin-bottom: 20px;
                    padding-bottom: 16px;
                    border-bottom: 2px solid #333;
                    cursor: move;
                    user-select: none;
                `;
                
                // 固定全量下载，不再给选项；信息与 Lora-Manager 互通，LM 已有信息会自动复用
                const infoLine = document.createElement("div");
                infoLine.textContent = "将补全触发词与预览图，并检测作者推荐权重，保存到 LoRA 同目录；与 LoRA Manager 互通，已有信息不会重复下载。";
                infoLine.style.cssText = "font-size:12px;color:#9aa0b5;line-height:1.6;background:#191a20;border:1px solid #3a3a3a;border-radius:6px;padding:8px 10px;margin-bottom:20px;";

                // 按钮容器
                const buttonContainer = document.createElement("div");
                buttonContainer.style.cssText = `
                    display: flex;
                    gap: 12px;
                    justify-content: flex-end;
                    margin-top: 20px;
                    padding-top: 20px;
                    border-top: 2px solid #2a2a2a;
                `;
                
                // 取消按钮
                const cancelFetchBtn = document.createElement("button");
                cancelFetchBtn.textContent = "取消";
                cancelFetchBtn.style.cssText = `
                    padding: 10px 24px;
                    background: #3a3a3a;
                    border: 1px solid #555;
                    color: #fff;
                    border-radius: 6px;
                    cursor: pointer;
                    font-size: 14px;
                    font-weight: 500;
                    transition: background-color .2s, border-color .2s, color .2s;
                `;
                cancelFetchBtn.onclick = () => {
                    closeFetch();
                };
                cancelFetchBtn.onmouseenter = () => {
                    cancelFetchBtn.style.background = "#555";
                };
                cancelFetchBtn.onmouseleave = () => {
                    cancelFetchBtn.style.background = "#3a3a3a";
                };
                
                // 爬取按钮
                const fetchConfirmBtn = document.createElement("button");
                fetchConfirmBtn.textContent = "开始爬取";
                fetchConfirmBtn.style.cssText = `
                    padding: 10px 24px;
                    background: #4CAF50;
                    border: none;
                    color: white;
                    border-radius: 6px;
                    cursor: pointer;
                    font-size: 14px;
                    font-weight: 500;
                    transition: background-color .2s, border-color .2s, color .2s;
                `;
                fetchConfirmBtn.onclick = async () => {
                    fetching = true;
                    const controls = [cancelFetchBtn];
                    controls.forEach(control => { control.disabled = true; });
                    fetchConfirmBtn.disabled = true;
                    fetchConfirmBtn.textContent = "爬取中...";
                    const editors = ["triggerWords"].map((field, index) => ({ field, textarea: contentAreas[index]?.querySelector('textarea') }));
                    const editorValues = new Map(editors.map(({ field, textarea }) => [field, textarea?.value || ""]));
                    
                    try {
                        const options = { download_txt: true, download_image: true, download_rec: true };
                        const savePathMode = "same_dir";
                        
                        const response = await api.fetchApi('/malora/lora/fetch_metadata', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                lora_name: lora.name,
                                options: options,
                                save_path_mode: savePathMode,
                                overwrite: false,
                                force_refresh: true,
                            })
                        });
                        
                        const result = await response.json();
                        
                        if (response.ok && ['success', 'partial', 'skipped', 'checked', 'empty', 'not_found'].includes(result.status)) {
                            // Fill empty editors only; retain saved content and edits made while fetching.
                            for (const { field, textarea } of editors) {
                                const value = result.data?.[field];
                                if (typeof value !== "string" || !value.trim()) continue;
                                const previous = editorValues.get(field);
                                if (textarea && (previous.trim() || textarea.value !== previous)) continue;
                                if (textarea) textarea.value = value;
                                if (!String(lora[field] || "").trim()) mplSetTriggerWords(lora, value);
                            }

                            const rw = Number(result.data?.recommendedWeight);
                            if (Number.isFinite(rw) && rw > 0) mplApplyMetadataData(this, lora.name, result.data);

                            // 刷新全局图片列表缓存（类似参考代码的loadImageList）
                            await loadLoraImageList();
                            await mplLoadExtraInfo(true);
                            
                            // 刷新缓存（重新渲染列表）
                            this.renderEmbeddedList();
                            this.updateWidget();
                            
                            // 刷新所有显示该lora图片的地方
                            mplBumpImage(lora.name);
                            this.refreshLoraImageCache(lora.name);
                            // 预览图可能刚下下来，LoRA 选择弹窗（画廊）那边同步换新
                            mplNotifyPreviewUpdated(lora.name);
                            
                            // 如果"添加Lora"窗口打开，重新获取文件列表并渲染
                            if (this._addLoraModal && this._addLoraModal.parentElement && this._refreshFileListFunc) {
                                // 调用refreshFileList函数重新获取文件列表并渲染
                                await this._refreshFileListFunc();
                            } else if (this._addLoraModal && this._addLoraModal.parentElement && this._renderContentFunc) {
                                // 如果没有refreshFileList，至少调用renderContent
                                this._renderContentFunc();
                            }
                            
                            fetching = false;
                            closeFetch();
                            const message = result.message || mplT(result.saved?.length ? "信息检查与补全完成" : "已检查，未新增信息。");
                            void mplAlert(message + (result.record_warning ? `\n${mplT("检查记录未保存：")}${result.record_warning}` : ""));
                        } else {
                            void mplAlert((result.message || mplT("爬取失败")) + (result.record_warning ? `\n${mplT("检查记录未保存：")}${result.record_warning}` : ""));
                        }
                    } catch (error) {
                        console.error("爬取元数据时出错:", error);
                        void mplAlert("爬取失败: " + error.message);
                    } finally {
                        fetching = false;
                        controls.forEach(control => { control.disabled = false; });
                        fetchConfirmBtn.disabled = false;
                        fetchConfirmBtn.textContent = mplT("开始爬取");
                    }
                };
                fetchConfirmBtn.onmouseenter = () => {
                    if (!fetchConfirmBtn.disabled) {
                        fetchConfirmBtn.style.background = "#5CBF60";
                    }
                };
                fetchConfirmBtn.onmouseleave = () => {
                    if (!fetchConfirmBtn.disabled) {
                        fetchConfirmBtn.style.background = "#4CAF50";
                    }
                };
                
                buttonContainer.appendChild(cancelFetchBtn);
                buttonContainer.appendChild(fetchConfirmBtn);
                
                // 阻止事件冒泡
                const stopProp = (e) => { e.stopPropagation(); };
                fetchDialog.addEventListener("pointerdown", stopProp);
                fetchDialog.addEventListener("pointermove", stopProp);
                fetchDialog.addEventListener("pointerup", stopProp);
                fetchDialog.addEventListener("mousedown", stopProp);
                
                // 点击遮罩层关闭
                fetchOverlay.onclick = (e) => {
                    if (e.target === fetchOverlay) {
                        closeFetch();
                    }
                };
                
                // ESC键关闭
                const handleEsc = (e) => {
                    if (e.key === "Escape") {
                        closeFetch();
                    }
                };
                const closeFetch = () => {
                    if (fetching) return;
                    fetchOverlay.remove();
                    document.removeEventListener("keydown", handleEsc);
                };
                document.addEventListener("keydown", handleEsc);
                
                // 组装弹窗
                fetchDialog.appendChild(title);
                fetchDialog.appendChild(infoLine);
                fetchDialog.appendChild(buttonContainer);
                fetchOverlay.appendChild(fetchDialog);
                document.body.appendChild(fetchOverlay);
                
                // 使弹窗可拖拽
                this.makeDialogDraggable(fetchDialog, title);
            };

            nodeType.prototype.refreshLoraImageCache = function(loraName) {
                // 生成时间戳来强制刷新缓存
                const timestamp = new Date().getTime();
                const safeName = encodeURIComponent(loraName);
                const newImageUrl = api.apiURL(`/malora/lora/image?name=${safeName}&t=${timestamp}`);
                
                // 刷新"添加Lora"窗口中的图片 - 直接查找所有卡片
                const allCards = document.querySelectorAll('[title]');
                allCards.forEach(card => {
                    const cardTitle = card.title || card.getAttribute('title');
                    if (cardTitle === loraName) {
                        const img = card.querySelector('img');
                        if (img) {
                            const imgBox = img.parentElement;
                            const spinner = imgBox ? imgBox.querySelector('.mpl-spinner') : null;
                            
                            // 显示加载状态
                            if (spinner) {
                                spinner.style.display = 'block';
                            }
                            img.style.opacity = "0";
                            
                            // 强制重新加载图片
                            const tempImg = new Image();
                            tempImg.onload = () => {
                                img.src = newImageUrl;
                                img.style.opacity = "1";
                                if (spinner) {
                                    spinner.remove();
                                }
                            };
                            tempImg.onerror = () => {
                                // 即使加载失败也更新URL，让浏览器重新尝试
                                img.src = newImageUrl;
                                if (spinner) {
                                    spinner.remove();
                                }
                            };
                            tempImg.src = newImageUrl;
                        }
                    }
                });
                
                // 刷新主节点列表中的预览图
                if (this.listContainer) {
                    const rows = this.listContainer.querySelectorAll('.mpl-lora-row');
                    rows.forEach(row => {
                        // 通过查找包含lora名称的元素来匹配
                        const nameElement = row.querySelector('.mpl-lora-name');
                        if (nameElement && (nameElement.dataset.lora === loraName || nameElement.title === loraName)) {
                            // 如果该行有预览图，刷新它
                            const previewDiv = row.querySelector('.mpl-lora-preview');
                            if (previewDiv) {
                                const previewImg = previewDiv.querySelector('img');
                                if (previewImg) {
                                    previewImg.src = newImageUrl;
                                }
                            }
                        }
                    });
                }
                
                // 刷新所有显示该lora图片的img元素（通过查找包含lora名称的图片URL）
                const allImages = document.querySelectorAll('img');
                allImages.forEach(img => {
                    const imgSrc = img.src || '';
                    if (imgSrc.includes('/malora/lora/image')) {
                        // 提取name参数
                        const nameMatch = imgSrc.match(/[?&]name=([^&]+)/);
                        if (nameMatch) {
                            try {
                                const nameParam = decodeURIComponent(nameMatch[1]);
                                if (nameParam === loraName) {
                                    // 更新URL，添加或更新时间戳
                                    const baseUrl = imgSrc.split('&t=')[0].split('?t=')[0];
                                    const separator = baseUrl.includes('?') ? '&' : '?';
                                    img.src = baseUrl + separator + 't=' + timestamp;
                                }
                            } catch (e) {
                                // 如果解码失败，尝试简单匹配
                                if (imgSrc.includes(encodeURIComponent(loraName))) {
                                    const baseUrl = imgSrc.split('&t=')[0].split('?t=')[0];
                                    const separator = baseUrl.includes('?') ? '&' : '?';
                                    img.src = baseUrl + separator + 't=' + timestamp;
                                }
                            }
                        }
                    }
                });
            };

            nodeType.prototype.createLoraRow = function(lora, type, fIdx, lIdx) {
                // 确保lora对象有所有必需字段
                lora.enabled = mplLoraEnabled(lora);
                if (lora.weight === undefined || lora.weight === null) lora.weight = 1.0;
                if (!lora.tags) lora.tags = "";
                if (!lora.note) lora.note = "";
                if (!lora.triggerWords) lora.triggerWords = "";
                if (!lora.name) lora.name = "";
                
                const row = document.createElement("div");
                row.className = "mpl-lora-row";
                row.title = mplLoraEnabled(lora) ? "已启用：参与加载（点击整行停用）" : "未启用：不会参与加载（点击整行启用）";
                if (!mplLoraEnabled(lora)) row.classList.add("mpl-disabled");
                row.dataset.selected = "false";
                // 单条 LoRA 自定义选中色（独立固定模式才启用；跟随全局时忽略单条色）
                if (lora.colorMode !== "global" && lora.color && typeof lora.color === "object") {
                    if (lora.color.bg) row.style.setProperty("--lora-sel-bg", lora.color.bg);
                    if (lora.color.bar) {
                        row.style.setProperty("--lora-sel-bar", lora.color.bar);
                        row.style.setProperty("--lora-sel-border", lora.color.bar + "88");
                    }
                    if (lora.color.text) row.style.setProperty("--lora-sel-text", lora.color.text);
                }
                // 移除row的draggable，改为在空白区域和排序按钮上才允许拖拽
                row.draggable = false;
                
                // 创建一个可拖拽的空白区域（在name和noteInput之间）
                const dragArea = document.createElement("div");
                dragArea.className = "mpl-drag-area";
                dragArea.style.cssText = `
                    flex: 1;
                    min-width: 20px;
                    cursor: move;
                    user-select: none;
                `;
                dragArea.draggable = true;
                dragArea.ondragstart = (e) => {
                    mplClearLoraPreview();
                    const dragInfo = { type: 'sort', sourceType: type, sourceFIdx: fIdx, sourceLIdx: lIdx };
                    e.dataTransfer.setData("text/plain", JSON.stringify(dragInfo));
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("application/x-sort-drag", "true");
                    e.dataTransfer.setData("application/x-sort-source-type", type);
                    try { e.dataTransfer.setData("application/x-mpl-lora", JSON.stringify({ name: lora.name })); } catch (_) {}
                    this._currentSortDrag = dragInfo;
                    row.style.opacity = "0.3";
                };
                dragArea.ondragend = () => { 
                    row.style.opacity = mplLoraEnabled(lora) ? "1" : "0.5"; 
                };
                
                // 添加拖拽排序功能：拖拽到目标lora上方时插入
                row.ondragover = (e) => {
                    e.preventDefault();
                    // 检查是否是排序拖拽（通过节点级别的变量或自定义数据格式）
                    const isSortDrag = e.dataTransfer.types.includes("application/x-sort-drag") || this._currentSortDrag;
                    
                    if (isSortDrag) {
                        // 从节点级别读取拖拽信息（最可靠的方法）
                        const dragInfo = this._currentSortDrag;
                        if (!dragInfo) return;
                        
                        // 任意 lora（root/folder）拖到任意 lora 行都允许插入，显示橙色插入线
                        if (dragInfo.sourceLIdx !== undefined) {
                            const rect = row.getBoundingClientRect();
                            const mouseY = e.clientY - rect.top;
                            const isTopHalf = mouseY < rect.height / 2;
                            if (isTopHalf) {
                                row.style.borderTop = "2px dashed #FF9800";
                                row.style.borderBottom = "none";
                            } else {
                                row.style.borderBottom = "2px dashed #FF9800";
                                row.style.borderTop = "none";
                            }
                            return;
                        }
                        // 如果是文件夹排序到lora，不显示特效，直接返回
                        return;
                    }
                    
                    // 非排序拖拽：不显示特效（移动操作由文件夹的ondrop处理）
                    row.style.borderTop = "none";
                    row.style.borderBottom = "";
                };
                
                row.ondragleave = () => {
                    row.style.borderTop = "none";
                    row.style.borderBottom = "";
                    // 清除拖拽信息（如果拖拽离开）
                    // 注意：这里不清除_currentSortDrag，因为可能只是暂时离开，ondragend会清除
                };
                
                row.ondrop = (e) => {
                    e.preventDefault();
                    row.style.borderTop = "none";
                    row.style.borderBottom = "";
                    
                    try {
                        const dragData = e.dataTransfer.getData("text/plain");
                        if (!dragData) {
                            // 清除拖拽信息
                            this._currentSortDrag = null;
                            return;
                        }
                        
                        const data = JSON.parse(dragData);
                        // 清除拖拽信息
                        this._currentSortDrag = null;
                        
                        // 顶层拖拽（拖拽手柄）落到某一行：按落点精确插入，而不是追加到容器末尾
                        if (data.type === 'top' && typeof data.tok === 'string' && data.tok.startsWith('l:')) {
                            e.preventDefault();
                            e.stopPropagation();
                            const uid = data.tok.slice(2);
                            let srcArr = this.loraData.loras;
                            let srcIdx = (srcArr || []).findIndex(l => this._uidFor(l) === uid);
                            if (srcIdx < 0) {
                                srcArr = null;
                                for (const f of (this.loraData.folders || [])) {
                                    const i = (f.loras || []).findIndex(l => this._uidFor(l) === uid);
                                    if (i >= 0) { srcArr = f.loras; srcIdx = i; break; }
                                }
                            }
                            if (!srcArr || srcIdx < 0) return;
                            const targetArr = (type === 'folder') ? this.loraData.folders[fIdx].loras : this.loraData.loras;
                            if (!targetArr) return;
                            const rect = row.getBoundingClientRect();
                            const after = (e.clientY - rect.top) >= rect.height / 2;
                            const item = srcArr[srcIdx];
                            const fromRoot = (srcArr === this.loraData.loras);
                            srcArr.splice(srcIdx, 1);
                            if (srcArr === targetArr) {
                                let at = srcArr.indexOf(lora);
                                if (at < 0) at = srcArr.length;
                                srcArr.splice(after ? at + 1 : at, 0, item);
                            } else {
                                const idx = Math.max(0, Math.min(after ? lIdx + 1 : lIdx, targetArr.length));
                                targetArr.splice(idx, 0, item);
                            }
                            if (targetArr === this.loraData.loras) {
                                this._mplInsertLoraByToken(item, lora, after);
                            } else if (fromRoot) {
                                // 从根列表移入文件夹：不再占顶层位置
                                const tok = "l:" + this._uidFor(item);
                                const tl = this._topLayout || [];
                                const ti = tl.indexOf(tok);
                                if (ti >= 0) tl.splice(ti, 1);
                            }
                            if (type === 'folder' && this.loraData.folders[fIdx]) this.loraData.folders[fIdx].collapsed = false;
                            this._currentTopDrag = null;
                            this.renderEmbeddedList();
                            this.updateWidget();
                            return;
                        }

                        // 拖动群组标题空白处，落到散装行：按落点插到该行前/后
                        if (data.type === 'top' && typeof data.tok === 'string' && data.tok.startsWith('f:') && type === 'root') {
                            e.preventDefault();
                            e.stopPropagation();
                            const rect = row.getBoundingClientRect();
                            const after = (e.clientY - rect.top) >= rect.height / 2;
                            this._mplPlaceToken(data.tok, "l:" + this._uidFor(lora), after);
                            this._currentTopDrag = null;
                            this.renderEmbeddedList();
                            this.updateWidget();
                            return;
                        }

                        // 如果是排序拖拽
                        if (data.type === 'sort') {
                            e.stopPropagation();
                            // 统一排序/跨列表移动：任意 lora（root 或 folder）都能拖到任意 lora 行
                            if (data.sourceLIdx !== undefined && (data.sourceType === 'root' || data.sourceType === 'folder')) {
                                // 目标列表（当前行所在）
                                const targetLoras = (type === 'folder') ? this.loraData.folders[fIdx].loras : this.loraData.loras;
                                // 源列表
                                const srcLoras = (data.sourceType === 'folder') ? this.loraData.folders[data.sourceFIdx].loras : this.loraData.loras;
                                if (!srcLoras || !targetLoras) return;
                                const sourceIdx = data.sourceLIdx;
                                const targetIdx = lIdx;
                                // 同列表同位置，不处理
                                if (srcLoras === targetLoras && sourceIdx === targetIdx) return;

                                // 计算插入位置（上/下半区）
                                const rect = row.getBoundingClientRect();
                                const mouseY = e.clientY - rect.top;
                                const isTopHalf = mouseY < rect.height / 2;

                                // 取出要移动的项
                                const targetItem = targetLoras[targetIdx];
                                const movedItem = JSON.parse(JSON.stringify(srcLoras[sourceIdx]));
                                // 从源移除
                                srcLoras.splice(sourceIdx, 1);

                                if (srcLoras === targetLoras) {
                                    // 同一列表：调整插入索引
                                    let insertIdx;
                                    if (sourceIdx < targetIdx) {
                                        insertIdx = isTopHalf ? targetIdx - 1 : targetIdx;
                                    } else {
                                        insertIdx = isTopHalf ? targetIdx : targetIdx + 1;
                                    }
                                    insertIdx = Math.max(0, Math.min(insertIdx, targetLoras.length));
                                    targetLoras.splice(insertIdx, 0, movedItem);
                                    // 根列表的显示顺序由顶层布局决定，需同步位置
                                    if (targetLoras === this.loraData.loras && targetItem) {
                                        this._mplInsertLoraByToken(movedItem, targetItem, !isTopHalf);
                                    }
                                } else {
                                    // 跨列表：插入到目标位置，并同步顶层显示顺序
                                    let insertIdx = isTopHalf ? targetIdx : targetIdx + 1;
                                    insertIdx = Math.max(0, Math.min(insertIdx, targetLoras.length));
                                    targetLoras.splice(insertIdx, 0, movedItem);
                                    if (targetLoras === this.loraData.loras && targetItem) {
                                        this._mplInsertLoraByToken(movedItem, targetItem, !isTopHalf);
                                    } else if (srcLoras === this.loraData.loras) {
                                        const tok = "l:" + this._uidFor(movedItem);
                                        const tl = this._topLayout || [];
                                        const ti = tl.indexOf(tok);
                                        if (ti >= 0) tl.splice(ti, 1);
                                    }
                                }
                                this.renderEmbeddedList();
                                this.updateWidget();
                                return;
                            }
                            if (data.sourceType === type && 
                                (type === 'root' || (type === 'folder' && data.sourceFIdx === fIdx))) {
                                
                                const loras = type === 'folder' ? this.loraData.folders[fIdx].loras : this.loraData.loras;
                                const sourceIdx = data.sourceLIdx;
                                const targetIdx = lIdx;
                                
                                // 如果源和目标相同，不处理
                                if (sourceIdx === targetIdx) return;
                                
                                // 获取要移动的项（深拷贝）
                                const movedItem = JSON.parse(JSON.stringify(loras[sourceIdx]));
                                
                                // 计算鼠标位置，判断是向上还是向下插入
                                const rect = row.getBoundingClientRect();
                                const mouseY = e.clientY - rect.top;
                                const isTopHalf = mouseY < rect.height / 2;
                                
                                // 计算目标插入位置
                                let insertIdx;
                                if (sourceIdx < targetIdx) {
                                    // 向下移动：如果插入到上半部分，插入到targetIdx；如果插入到下半部分，插入到targetIdx+1
                                    insertIdx = isTopHalf ? targetIdx : targetIdx + 1;
                                } else {
                                    // 向上移动：如果插入到上半部分，插入到targetIdx；如果插入到下半部分，插入到targetIdx+1
                                    insertIdx = isTopHalf ? targetIdx : targetIdx + 1;
                                }
                                
                                // 先删除源项
                                loras.splice(sourceIdx, 1);
                                
                                // 如果删除后目标索引发生变化，需要调整
                                if (sourceIdx < targetIdx) {
                                    // 源在目标之前，删除后目标索引已经减1
                                    if (!isTopHalf) {
                                        insertIdx = targetIdx; // 向下插入，目标索引已减1
                                    } else {
                                        insertIdx = targetIdx - 1; // 向上插入
                                    }
                                } else {
                                    // 源在目标之后，删除后目标索引不变
                                    insertIdx = isTopHalf ? targetIdx : targetIdx + 1;
                                }
                                
                                // 确保索引有效
                                insertIdx = Math.max(0, Math.min(insertIdx, loras.length));
                                
                                // 插入到目标位置
                                loras.splice(insertIdx, 0, movedItem);
                                
                                this.renderEmbeddedList();
                                this.updateWidget();
                                return;
                            }
                            
                            // 不允许文件夹和lora之间互相排序，只允许同类型之间排序
                            return; // 排序拖拽处理完毕，不继续处理
                        }
                        
                        // 原有的拖拽到文件夹逻辑保持不变
                        // （这里会被文件夹的ondrop处理，所以不需要在这里处理）
                    } catch(err) {
                        console.error("拖拽排序错误:", err);
                    }
                };

                // 选中行 = 参与加载：高亮即 enabled，点行切换启用/停用
                const setSelected = (on) => {
                    row.dataset.selected = on ? "true" : "false";
                    if (on) row.classList.add("mpl-selected");
                    else row.classList.remove("mpl-selected");
                };
                // 同步初始高亮（渲染时若已启用）
                if (this._isMultiSelected(this.loraData, lora)) setSelected(true);

                // 点击 lora 行（非交互元素）切换是否加载
                row.onclick = (e) => {
                    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'BUTTON' ||
                        e.target.classList.contains('mpl-mini-btn') ||
                        e.target.classList.contains('mpl-mini-input') ||
                        e.target.closest('.mpl-mini-btn') ||
                        e.target.closest('.mpl-mini-input') ||
                        e.target.closest('.mpl-lora-actions') ||
                        e.target === noteInput || e.target.closest('.mpl-mini-input') ||
                        e.target.closest('.mpl-trigger-btn') ||
                        e.target === weightContainer || e.target.closest('.mpl-weight-container')) {
                        return;
                    }
                    lora.enabled = !mplLoraEnabled(lora);
                    // 只更新这一行的状态，不再整表重绘：避免其他行的缩略图跟着闪一下
                    const _on = mplLoraEnabled(lora);
                    setSelected(_on);
                    row.classList.toggle("mpl-disabled", !_on);
                    row.title = _on ? "已启用：参与加载（点击整行停用）" : "未启用：不会参与加载（点击整行启用）";
                    try {
                        const lab = this.listContainer && this.listContainer.querySelector(".mpl-ms-label");
                        if (lab) {
                            const _n = this._getMultiSelectedLoras().length;
                            lab.innerHTML = _n > 0
                                ? '已启用 <span class="mpl-multisel-count">' + _n + '</span> 个 LoRA'
                                : '<span style="color:#8891a8;">未启用（不会加载）</span>';
                        }
                    } catch (e) {}
                    this.updateWidget();
                };

                // 添加鼠标悬停事件：显示缩略图预览
                // 采用「全局单例浮层」管理：所有节点/所有行共享同一个 fixed 浮层，
                // 通过容器级 pointermove 检测是否已离开触发元素来关闭，
                // 不再依赖每行各自的 mouseleave（那会在重绘/拖拽/快速跨越时漏触发，
                // 导致 fixed 大图永久残留在 body 上盖住节点 —— 即“一张图铺满节点”的根因）。
                MA_LoraPreview.bindRowHover(row, lora);

                // 略缩图（放在 lora 最左侧），点击可打开预览
                const thumb = document.createElement("div");
                // 先按「无图」状态渲染，图片 onload 后才淡入：
                // 无预览的 LoRA 点击重绘时，避免先闪一下底色/破图
                thumb.className = "mpl-lora-thumb mpl-lora-thumb-empty";
                const thumbImg = document.createElement("img");
                const safeThumbName = encodeURIComponent(lora.name);
                // 34px 的列表小图标没必要下载原图：w=72 直接走后端 WebP 缩略图缓存，
                // 并写死属性尺寸，图片到达前不会把行高撑开
                thumbImg.width = 34;
                thumbImg.height = 34;
                thumbImg.loading = "lazy";
                thumbImg.decoding = "async";
                const thumbUrl = api.apiURL(`/malora/lora/image?name=${safeThumbName}&w=72${mplBustSuffix(lora.name)}`);
                thumbImg.src = thumbUrl;
                // 之前已经加载成功过的图，直接按“有图”状态渲染，不再走 empty→淡入，
                // 否则点任意一行触发整表重绘时，其他有图的行会一起闪
                if (MPL_LORA_THUMB_LOADED.has(thumbUrl)) {
                    thumb.classList.remove("mpl-lora-thumb-empty");
                    thumbImg.style.opacity = "1";
                }
                thumbImg.onload = () => {
                    MPL_LORA_THUMB_LOADED.add(thumbUrl);
                    thumb.classList.remove("mpl-lora-thumb-empty");
                    thumbImg.style.opacity = "1";
                };
                thumbImg.onerror = () => { thumbImg.remove(); };
                thumb.appendChild(thumbImg);
                thumb.title = lora.name;
                thumb.addEventListener("pointerdown", (e)=>e.stopPropagation());
                thumb.addEventListener("mousedown", (e)=>e.stopPropagation());

                // 箭头占位已去掉：行内排序拖拽由名字与空白区承担
                const name = document.createElement("div");
                name.className = "mpl-lora-name notranslate";
                name.setAttribute("translate", "no");
                // 提取文件名（隐藏路径），保留完整路径在title中
                const displayName = (lora.name.split(/[/\\]/).pop() || lora.name).replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
                name.dataset.displayName = displayName;
                name.setAttribute("aria-label", displayName);
                name.dataset.lora = lora.name;
                mplDecorateName(name, lora.name);
                // name区域也可以拖拽
                name.draggable = true;
                name.style.cursor = "move";
                name.ondragstart = (e) => {
                    mplClearLoraPreview();
                    const info = { type: "sort", sourceType: type, sourceFIdx: fIdx, sourceLIdx: lIdx };
                    e.dataTransfer.setData("text/plain", JSON.stringify(info));
                    e.dataTransfer.setData("application/x-sort-drag", "true");
                    try { e.dataTransfer.setData("application/x-mpl-lora", JSON.stringify({ name: lora.name })); } catch (_) {}
                    e.dataTransfer.effectAllowed = "move";
                    this._currentSortDrag = info;
                    row.style.opacity = "0.3";
                };
                name.ondragend = () => { 
                    this._currentSortDrag = null;
                    row.style.opacity = mplLoraEnabled(lora) ? "1" : "0.5"; 
                };

                // 备注输入框
                if (!lora.note) lora.note = "";
                const noteInput = document.createElement("input");
                noteInput.type = "text";
                noteInput.className = "mpl-note-input";
                noteInput.value = lora.note || "";
                noteInput.placeholder = "备注...";
                noteInput.style.cssText = `
                    flex: 1;
                    min-width: 80px;
                    padding: 4px 8px;
                    background: #1a1a1a;
                    border: 1px solid #555;
                    border-radius: 3px;
                    color: #fff;
                    font-size: 12px;
                `;
                noteInput.onchange = () => {
                    const previous = lora.note || "";
                    lora.note = noteInput.value;
                    void mplSetNote(lora.name, lora.note, previous);
                    this.updateWidget();
                };
                noteInput.onblur = () => {
                    if (lora.note === noteInput.value) return;
                    const previous = lora.note || "";
                    lora.note = noteInput.value;
                    void mplSetNote(lora.name, lora.note, previous);
                    this.updateWidget();
                };
                noteInput.addEventListener("keydown", (e)=>e.stopPropagation());
                noteInput.addEventListener("pointerdown", (e)=>e.stopPropagation());
                noteInput.addEventListener("mousedown", (e)=>e.stopPropagation());

                let clipBadge = null;
                let recBadge = null;
                const refreshClipBadge = () => mplUpdateClipBadgeUI(clipBadge, lora);
                const syncClipWithWeight = () => {
                    mplSyncClipWeight(lora);
                    refreshClipBadge();
                };

                // 权重调节器（带左右箭头按钮）
                const weightContainer = document.createElement("div");
                weightContainer.className = "mpl-weight-container";
                weightContainer.style.cssText = `
                    display: flex;
                    align-items: center;
                    background: #333;
                    border-radius: 3px;
                    border: 1px solid #555;
                    overflow: hidden;
                `;
                
                // 左箭头按钮（减少）
                const decreaseBtn = document.createElement("button");
                decreaseBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>';
                decreaseBtn.style.cssText = `
                    width: 18px;
                    height: 18px;
                    background: #444;
                    border: none;
                    color: #ccc;
                    cursor: pointer;
                    font-size: 8px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    padding: 0;
                `;
                decreaseBtn.onclick = (e) => {
                    e.stopPropagation();
                    lora.weight = Math.max(-10, parseFloat((lora.weight - 0.01).toFixed(2)));
                    syncClipWithWeight();
                    weightDisplay.textContent = lora.weight.toFixed(2);
                    this.updateWidget();
                };
                decreaseBtn.onmouseenter = () => decreaseBtn.style.background = "#555";
                decreaseBtn.onmouseleave = () => decreaseBtn.style.background = "#444";
                decreaseBtn.addEventListener("pointerdown", (e)=>e.stopPropagation());
                
                // 权重显示
                const weightDisplay = document.createElement("div");
                weightDisplay.className = "mpl-weight-display";
                weightDisplay.textContent = parseFloat(lora.weight).toFixed(2);
                weightDisplay.style.cssText = `
                    flex: 1 1 auto;
                    min-width: 45px;
                    padding: 2px 6px;
                    text-align: center;
                    color: #fff;
                    font-size: 11px;
                    user-select: none;
                    background: #2a2a2a;
                    height: 18px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                `;
                weightDisplay.onclick = async (e) => {
                    e.stopPropagation();
                    const newVal = await mplEditValueAt(weightDisplay, lora.weight, { label: "权重" });
                    if (newVal !== null) {
                        const numVal = parseFloat(newVal);
                        if (!isNaN(numVal)) {
                            lora.weight = Math.max(-10, Math.min(10, numVal));
                            syncClipWithWeight();
                            weightDisplay.textContent = lora.weight.toFixed(2);
                            this.updateWidget();
                        }
                    }
                };
                
                // 右箭头按钮（增加）
                const increaseBtn = document.createElement("button");
                increaseBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>';
                increaseBtn.style.cssText = `
                    width: 18px;
                    height: 18px;
                    background: #444;
                    border: none;
                    color: #ccc;
                    cursor: pointer;
                    font-size: 8px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    padding: 0;
                `;
                increaseBtn.onclick = (e) => {
                    e.stopPropagation();
                    lora.weight = Math.min(10, parseFloat((lora.weight + 0.01).toFixed(2)));
                    syncClipWithWeight();
                    weightDisplay.textContent = lora.weight.toFixed(2);
                    this.updateWidget();
                };
                increaseBtn.onmouseenter = () => increaseBtn.style.background = "#555";
                increaseBtn.onmouseleave = () => increaseBtn.style.background = "#444";
                increaseBtn.addEventListener("pointerdown", (e)=>e.stopPropagation());
                
                weightContainer.appendChild(decreaseBtn);
                weightContainer.appendChild(weightDisplay);
                weightContainer.appendChild(increaseBtn);

                // ========== 滑条模式（追加在箭头模式之后） ==========
                const layoutCfg = this.layoutSettings || { weightStyle: "slider" };
                if (layoutCfg.weightStyle === "slider") {
                    // 清空箭头模式的子元素
                    while (weightContainer.firstChild) weightContainer.removeChild(weightContainer.firstChild);

                    const sliderMin = layoutCfg.sliderMin ?? -2;
                    const sliderMax = layoutCfg.sliderMax ?? 2;
                    const sliderWidth = layoutCfg.sliderWidth ?? 110;
                    const sliderStep = layoutCfg.sliderStep ?? 0.05;
                    const showValue = layoutCfg.showWeightValue !== false;
                    const snapToZero = layoutCfg.snapToZero !== false;

                    // 给 weightContainer 设置固定宽度，防止被 row 的 flex 布局挤压
                    weightContainer.style.flexShrink = "0";
                    weightContainer.style.width = (sliderWidth + (showValue ? 46 : 0)) + "px";

                    // 滑条更新函数
                    const applySliderWeight = (newVal) => {
                        const clamped = Math.max(sliderMin, Math.min(sliderMax, newVal));
                        lora.weight = parseFloat(clamped.toFixed(2));
                        syncClipWithWeight();
                        updateSliderUI();
                        this.updateWidget();
                    };

                    // 滑条轨道
                    const track = document.createElement("div");
                    track.style.cssText = `
                        position: relative;
                        flex: 1 1 0;
                        min-width: 0;
                        height: 20px;
                        background: transparent;
                        cursor: pointer;
                        display: flex;
                        align-items: center;
                        padding: 0 7px;
                        box-sizing: border-box;
                    `;

                    const rail = document.createElement("div");
                    rail.style.cssText = `
                        position: absolute;
                        left: 7px;
                        right: 7px;
                        top: 50%;
                        height: 4px;
                        transform: translateY(-50%);
                        background: #31343f;
                        border-radius: 3px;
                        pointer-events: none;
                    `;
                    track.appendChild(rail);

                    const zeroLine = document.createElement("div");
                    zeroLine.style.cssText = `
                        position: absolute;
                        left: 50%;
                        top: 5px;
                        bottom: 5px;
                        width: 1px;
                        background: #4a4e5c;
                        pointer-events: none;
                    `;
                    track.appendChild(zeroLine);

                    const fill = document.createElement("div");
                    fill.style.cssText = `
                        position: absolute;
                        top: 8px;
                        height: 4px;
                        background: linear-gradient(90deg,#6c8cff,#8fa6ff);
                        border-radius: 3px;
                        pointer-events: none;
                    `;
                    track.appendChild(fill);

                    const thumb = document.createElement("div");
                    thumb.style.cssText = `
                        position: absolute;
                        top: 50%;
                        width: 12px;
                        height: 16px;
                        background: #e8ecff;
                        border: 1px solid #6c8cff;
                        border-radius: 5px;
                        transform: translate(-50%, -50%);
                        cursor: grab;
                        pointer-events: none;
                        box-shadow: 0 1px 4px rgba(0,0,0,0.55), 0 0 0 2px rgba(108,140,255,0.18);
                    `;
                    track.appendChild(thumb);

                    const valueDisplay = document.createElement("div");
                    valueDisplay.className = "mpl-weight-display";
                    valueDisplay.textContent = parseFloat(lora.weight).toFixed(2);
                    valueDisplay.style.cssText = `
                        min-width: 40px;
                        padding: 2px 5px;
                        text-align: center;
                        color: #e3e7f5;
                        font-size: 11.5px;
                        user-select: none;
                        background: transparent;
                        font-variant-numeric: tabular-nums;
                        height: 20px;
                        display: ${showValue ? "flex" : "none"};
                        align-items: center;
                        justify-content: center;
                        cursor: pointer;
                        border-left: 1px solid #444;
                        flex-shrink: 0;
                    `;
                    valueDisplay.onclick = async (e) => {
                        e.stopPropagation();
                        const newVal = await mplEditValueAt(valueDisplay, lora.weight, { label: "权重" });
                        if (newVal !== null) {
                            const numVal = parseFloat(newVal);
                            if (!isNaN(numVal)) {
                                applySliderWeight(numVal);
                            }
                        }
                    };

                    const valueToPercent = (v) => {
                        const range = sliderMax - sliderMin;
                        if (range === 0) return 50;
                        return ((v - sliderMin) / range) * 100;
                    };
                    const percentToValue = (pct) => {
                        const range = sliderMax - sliderMin;
                        return sliderMin + (pct / 100) * range;
                    };

                    const updateSliderUI = () => {
                        const pct = Math.max(0, Math.min(100, valueToPercent(lora.weight)));
                        thumb.style.left = pct + "%";
                        if (lora.weight >= 0) {
                            fill.style.left = "50%";
                            fill.style.width = (pct - 50) + "%";
                            fill.style.background = "linear-gradient(90deg,#6c8cff,#8fa6ff)";
                        } else {
                            fill.style.left = pct + "%";
                            fill.style.width = (50 - pct) + "%";
                            fill.style.background = "linear-gradient(90deg,#ff9aa8,#ef6b7d)";
                        }
                        valueDisplay.textContent = lora.weight.toFixed(2);
                    };

                    let isDragging = false;
                    const onPointerMove = (e) => {
                        if (!isDragging) return;
                        const rect = track.getBoundingClientRect();
                        const pct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
                        let newVal = percentToValue(pct);
                        if (snapToZero && Math.abs(newVal) < 0.02) newVal = 0;
                        newVal = Math.round(newVal / sliderStep) * sliderStep;
                        applySliderWeight(newVal);
                    };
                    const onPointerUp = () => {
                        isDragging = false;
                        document.removeEventListener("pointermove", onPointerMove);
                        document.removeEventListener("pointerup", onPointerUp);
                    };

                    track.addEventListener("pointerdown", (e) => {
                        e.stopPropagation();
                        isDragging = true;
                        const rect = track.getBoundingClientRect();
                        const pct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
                        let newVal = percentToValue(pct);
                        if (snapToZero && Math.abs(newVal) < 0.02) newVal = 0;
                        newVal = Math.round(newVal / sliderStep) * sliderStep;
                        applySliderWeight(newVal);
                        document.addEventListener("pointermove", onPointerMove);
                        document.addEventListener("pointerup", onPointerUp);
                    });

                    track.addEventListener("wheel", (e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        const delta = e.deltaY > 0 ? -sliderStep : sliderStep;
                        applySliderWeight(lora.weight + delta);
                    }, { passive: false });

                    weightContainer.appendChild(track);
                    weightContainer.appendChild(valueDisplay);
                    updateSliderUI();
                }

                // 触发词按钮：独立开关，只控制触发词是否输出，不影响 LoRA 是否加载
                const tagBtn = document.createElement("button");
                tagBtn.className = "mpl-trigger-btn notranslate";
                tagBtn.setAttribute("translate", "no");
                const _rawTrigText = String(lora.tags || lora.triggerWords || "").trim();
                const _trigWords = mplSplitTriggerWords(_rawTrigText);
                const _activeTrigWords = _trigWords.filter(w => !mplTriggerEffectivelyDisabled(lora, w));
                const _trigText = _activeTrigWords.join(", ");
                const _trigOn = lora.triggerEnabled !== false;
                const _trigOffCount = _trigWords.filter(w => mplTriggerEffectivelyDisabled(lora, w)).length;
                const _trigPartial = _trigWords.length >= 2 && _trigOffCount > 0 && _trigOffCount < _trigWords.length;
                tagBtn.dataset.label = "";
                tagBtn.setAttribute("aria-label", "");
                if (_activeTrigWords.length) {
                    const label = _trigText.length > 12 ? _trigText.slice(0, 12) + "…" : _trigText;
                    tagBtn.dataset.label = label;
                    tagBtn.setAttribute("aria-label", label);
                    if (_trigWords.length >= 2) {
                        const state = _trigPartial ? `部分屏蔽 ${_trigOffCount}/${_trigWords.length}` : "全部启用";
                        tagBtn.title = `【触发词${state}】${_trigText}\n右键选择全部屏蔽或单项屏蔽`;
                    } else {
                        tagBtn.title = `【触发词开】${_trigText}\n右键切换触发词开/关`;
                    }
                } else if (_trigWords.length) {
                    tagBtn.title = `【触发词全部屏蔽】${_trigWords.length} 个已隐藏\n右键选择单项启用或全部启用`;
                } else {
                    // 没有触发词时留空框占位，不显示「触发词」文字；爬取到信息后自动同步
                    tagBtn.classList.add("mpl-trigger-empty");
                    tagBtn.title = "暂无触发词（爬取信息后自动同步）\n右键切换开/关";
                }
                if (!_trigOn || (_trigWords.length && !_activeTrigWords.length)) tagBtn.classList.add("mpl-trigger-off");
                if (_trigPartial) tagBtn.classList.add("mpl-trigger-partial");
                tagBtn.oncontextmenu = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (_trigWords.length >= 2) {
                        this.showTriggerWordMenu(lora, e.clientX, e.clientY);
                        return;
                    }
                    lora.triggerEnabled = (lora.triggerEnabled === false);
                    this.renderEmbeddedList();
                    this.updateWidget();
                };
                tagBtn.addEventListener("pointerdown", (e)=>e.stopPropagation());

                // 编辑按钮（蓝色背景，铅笔图标）
                const editBtn = document.createElement("button");
                editBtn.className = "mpl-mini-btn edit";
                editBtn.innerHTML = mplIcon("edit", 13);
                editBtn.onclick = (e) => {
                    e.stopPropagation();
                    this.showLoraEditModal(lora, type, fIdx, lIdx);
                };
                editBtn.addEventListener("pointerdown", (e)=>e.stopPropagation());

                const del = document.createElement("button");
                del.className = "mpl-mini-btn del";
                del.innerHTML = mplIcon("close", 13);
                del.addEventListener("pointerdown", (e)=>e.stopPropagation());
                
                // 阻止在交互元素上拖拽
                const preventDrag = (e) => {
                    e.stopPropagation();
                    if (e.target === noteInput || 
                        e.target === weightContainer || e.target.closest('.mpl-weight-container') ||
                        e.target === clipBadge || e.target === recBadge || e.target === tagBtn || e.target === editBtn || e.target === del ||
                        (typeof decreaseBtn !== 'undefined' && e.target === decreaseBtn) || (typeof increaseBtn !== 'undefined' && e.target === increaseBtn) || (typeof weightDisplay !== 'undefined' && e.target === weightDisplay)) {
                        e.preventDefault();
                        return false;
                    }
                };
                
                // 为交互元素添加阻止拖拽的事件
                noteInput.addEventListener("dragstart", preventDrag);
                weightContainer.addEventListener("dragstart", preventDrag);
                tagBtn.addEventListener("dragstart", preventDrag);
                editBtn.addEventListener("dragstart", preventDrag);
                del.addEventListener("dragstart", preventDrag);

                // CLIP 权重默认跟随模型权重；右键切换自定义/跟随
                mplSyncClipWeight(lora);
                if (!(this.layoutSettings && this.layoutSettings.hideClip)) {
                    clipBadge = document.createElement("div");
                    clipBadge.className = "mpl-lora-clip-weight";
                    mplUpdateClipBadgeUI(clipBadge, lora);
                    clipBadge.onclick = async (e) => {
                        e.stopPropagation();
                        const v = await mplEditValueAt(clipBadge, lora.clipWeight, { label: "CLIP" });
                        if (v !== null && mplSetCustomClipWeight(lora, v)) {
                            refreshClipBadge();
                            this.updateWidget();
                        }
                    };
                    clipBadge.oncontextmenu = (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        mplToggleClipFollow(lora);
                        refreshClipBadge();
                        this.updateWidget();
                    };
                    clipBadge.addEventListener("pointerdown", e => e.stopPropagation());
                    clipBadge.addEventListener("mousedown", e => e.stopPropagation());
                    clipBadge.addEventListener("dragstart", preventDrag);
                }

                // 推荐权重列：没有推荐值时也保留等宽格子，保证各行竖直对齐
                if (!(this.layoutSettings && this.layoutSettings.hideRecWeight)) {
                    recBadge = document.createElement("div");
                    const _recW = Number(lora.recommendedWeight);
                    const _hasRec = Number.isFinite(_recW) && _recW > 0 && _recW <= 1;
                    if (_hasRec) {
                        recBadge.className = "mpl-lora-rec-weight";
                        const _same = Math.abs(mplLoraWeight(lora) - _recW) < 0.005;
                        recBadge.textContent = "荐 " + _recW.toFixed(2);
                        const _src = lora.recommendedWeightSource || "作者推荐";
                        recBadge.title = "作者推荐权重 " + _recW.toFixed(2) + "（" + _src + "）\n单击套用到模型权重" + (_same ? "\n（当前已是推荐值）" : "");
                        recBadge.style.cssText = "padding:1px 3px;border:1px solid " + (_same ? "#2e6b3e" : "#3f6b4f") + ";border-radius:4px;background:" + (_same ? "#1e3a26" : "#203028") + ";color:" + (_same ? "#8fe0a5" : "#8fd6a5") + ";font:10px Consolas,monospace;cursor:pointer;";
                        recBadge.onclick = (e) => {
                            e.stopPropagation();
                            lora.weight = _recW;
                            mplSyncClipWeight(lora);
                            this.renderEmbeddedList();
                            this.updateWidget();
                        };
                        recBadge.addEventListener("pointerdown", e => e.stopPropagation());
                        recBadge.addEventListener("mousedown", e => e.stopPropagation());
                        recBadge.addEventListener("dragstart", preventDrag);
                    } else {
                        recBadge.className = "mpl-lora-rec-weight mpl-lora-rec-weight-empty";
                        recBadge.style.cssText = "visibility:hidden;pointer-events:none;";
                    }
                }

                // 操作按钮组
                const actions = document.createElement("div");
                actions.className = "mpl-lora-actions";
                actions.append(tagBtn, editBtn, del);

                row.append(thumb, name, dragArea, noteInput, weightContainer, ...(clipBadge ? [clipBadge] : []), ...(recBadge ? [recBadge] : []), actions);

                // 右键上下文菜单：替换 LoRA / 复制 / 组成文件夹 / 爬取信息 / 颜色 / 删除
                row.oncontextmenu = (e) => {
                    // 若在输入框上右键，保留系统菜单
                    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
                    e.preventDefault();
                    e.stopPropagation();
                    this.showLoraRowContextMenu(lora, type, fIdx, lIdx, e.clientX, e.clientY);
                };
                return row;
            };

            // LoRA 颜色设置弹窗（合并：本条颜色 + 全局颜色；单独色优先）
            nodeType.prototype.showLoraColorModal = function(lora) {
                const old = document.querySelector('.mpl-lora-color-overlay');
                if (old) old.remove();
                const DEF = { bg: "#2b3b5e", bar: "#6c8cff", text: "#eef1ff" };
                const overlay = document.createElement("div");
                overlay.className = "mpl-lora-color-overlay";
                overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:10040;display:flex;align-items:center;justify-content:center;";
                const dlg = document.createElement("div");
                dlg.style.cssText = "background:#1e1e1e;border:1px solid #3b3c46;border-radius:12px;padding:18px 20px;min-width:340px;color:#ddd;font-size:13px;box-shadow:0 12px 40px rgba(0,0,0,0.6);";
                const title = document.createElement("div");
                title.textContent = "颜色设置：" + (lora.name || "");
                title.style.cssText = "font-size:14px;font-weight:600;color:#fff;margin-bottom:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:380px;";
                dlg.appendChild(title);

                const cs = this.colorSettings || {};
                const gcur = {
                    bg: cs.selectBg || DEF.bg,
                    bar: cs.selectBar || DEF.bar,
                    text: cs.selectText || DEF.text,
                };
                const hasLocal = !!(lora.color && typeof lora.color === "object");
                const lcur = {
                    bg: (hasLocal && lora.color.bg) || gcur.bg,
                    bar: (hasLocal && lora.color.bar) || gcur.bar,
                    text: (hasLocal && lora.color.text) || gcur.text,
                };
                // 未显式记录过模式的旧数据，按「是否已有单条色」推断
                const initialMode = lora.colorMode || (hasLocal ? "custom" : "global");

                const section = (text, hint) => {
                    const s = document.createElement("div");
                    s.style.cssText = "border:1px solid #383a44;border-radius:8px;padding:10px 12px;margin-bottom:12px;background:#242530;";
                    const h = document.createElement("div");
                    h.textContent = text;
                    h.style.cssText = "font-size:13px;font-weight:600;color:#dfe3ff;margin-bottom:8px;";
                    s.appendChild(h);
                    if (hint) {
                        const p = document.createElement("div");
                        p.textContent = hint;
                        p.style.cssText = "font-size:11px;color:#8b8d9b;margin-bottom:8px;";
                        s.appendChild(p);
                    }
                    dlg.appendChild(s);
                    return s;
                };
                const mkRow = (parent, label, val) => {
                    const w = document.createElement("div");
                    w.style.cssText = "display:flex;align-items:center;gap:10px;margin-bottom:8px;";
                    const l = document.createElement("div");
                    l.textContent = label;
                    l.style.cssText = "color:#ccc;min-width:100px;font-size:12px;";
                    const inp = document.createElement("input");
                    inp.type = "color"; inp.value = val;
                    inp.style.cssText = "width:44px;height:26px;border:1px solid #444;border-radius:5px;background:#2a2a2a;cursor:pointer;";
                    w.appendChild(l); w.appendChild(inp); parent.appendChild(w);
                    return inp;
                };

                // 本条 LoRA 颜色：开关放在区顶部，先声明回调（点击时才访问后面的色块）
                const localSec = section("本条 LoRA 颜色", "选择颜色来源后，下方色块用于「独立固定」模式");
                let applyLoraMode = () => {};
                const modeSwitch = mplColorModeSwitch(localSec, initialMode, (mode) => applyLoraMode(mode));
                const lbg = mkRow(localSec, "选中背景色", lcur.bg);
                const lbar = mkRow(localSec, "左侧色条", lcur.bar);
                const ltext = mkRow(localSec, "文字色", lcur.text);

                const preview = document.createElement("div");
                preview.style.cssText = "padding:7px 9px;border-radius:8px;font-size:12px;font-weight:600;margin:0 0 12px;";
                const renderPreview = () => {
                    preview.style.background = lbg.value;
                    preview.style.borderLeft = "3px solid " + lbar.value;
                    preview.style.color = ltext.value;
                    preview.textContent = "示例 LoRA 行（选中状态）";
                };
                [lbg, lbar, ltext].forEach(i => i.addEventListener("input", renderPreview));
                renderPreview();
                dlg.appendChild(preview);

                // 全局默认颜色
                const globalSec = section("全局默认颜色", "跟随全局的 LoRA 使用此颜色；改动会同步到所有跟随全局的条目");
                const gbg = mkRow(globalSec, "选中背景色", gcur.bg);
                const gbar = mkRow(globalSec, "左侧色条", gcur.bar);
                const gtext = mkRow(globalSec, "文字色", gcur.text);

                // 模式切换：跟随全局时禁用本条色块并跟随全局值；独立固定时启用本条色块
                applyLoraMode = (mode) => {
                    const follow = mode === "global";
                    if (follow) {
                        lbg.value = gbg.value; lbar.value = gbar.value; ltext.value = gtext.value;
                    }
                    [lbg, lbar, ltext].forEach(i => { i.disabled = follow; i.style.opacity = follow ? "0.45" : "1"; });
                    renderPreview();
                };
                applyLoraMode(modeSwitch.getMode());
                // 跟随全局时，改全局色块，本条预览跟着变
                [gbg, gbar, gtext].forEach(i => i.addEventListener("input", () => {
                    if (modeSwitch.getMode() !== "global") return;
                    lbg.value = gbg.value; lbar.value = gbar.value; ltext.value = gtext.value;
                    renderPreview();
                }));

                const btnRow = document.createElement("div");
                btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;";
                const clearBtn = document.createElement("button");
                clearBtn.textContent = "清除本条色";
                clearBtn.style.cssText = "padding:6px 12px;background:#3a3a3a;border:1px solid #555;color:#ddd;border-radius:6px;cursor:pointer;margin-right:auto;";
                clearBtn.onclick = () => {
                    delete lora.color;
                    lora.colorMode = "global";
                    this.renderEmbeddedList(); this.updateWidget();
                    overlay.remove();
                };
                const resetBtn = document.createElement("button");
                resetBtn.textContent = "恢复默认颜色";
                resetBtn.style.cssText = "padding:6px 12px;background:#3a3a3a;border:1px solid #555;color:#ddd;border-radius:6px;cursor:pointer;";
                resetBtn.onclick = () => {
                    gbg.value = DEF.bg; gbar.value = DEF.bar; gtext.value = DEF.text;
                    if (modeSwitch.getMode() === "global") {
                        lbg.value = DEF.bg; lbar.value = DEF.bar; ltext.value = DEF.text;
                        renderPreview();
                    }
                };
                const cancelBtn = document.createElement("button");
                cancelBtn.textContent = "取消";
                cancelBtn.style.cssText = "padding:6px 14px;background:#3a3a3a;border:1px solid #555;color:#ddd;border-radius:6px;cursor:pointer;";
                cancelBtn.onclick = () => overlay.remove();
                const okBtn = document.createElement("button");
                okBtn.textContent = "确定";
                okBtn.style.cssText = "padding:6px 14px;background:#6c8cff;border:none;color:#fff;border-radius:6px;cursor:pointer;font-weight:600;";
                okBtn.onclick = () => {
                    // 模式持久化到对象：跟随全局则不存单条色，独立固定则写入本条色
                    const mode = modeSwitch.getMode();
                    lora.colorMode = mode;
                    if (mode === "custom") {
                        lora.color = { bg: lbg.value, bar: lbar.value, text: ltext.value };
                    } else {
                        delete lora.color;
                    }
                    // 全局色
                    this.colorSettings = { selectBg: gbg.value, selectBar: gbar.value, selectText: gtext.value };
                    this.properties["color_settings"] = this.colorSettings;
                    this.renderEmbeddedList(); this.updateWidget();
                    this.applyColorSettings?.();
                    this.setDirtyCanvas?.(true, true);
                    overlay.remove();
                };
                btnRow.appendChild(clearBtn); btnRow.appendChild(resetBtn); btnRow.appendChild(cancelBtn); btnRow.appendChild(okBtn);
                dlg.appendChild(btnRow);
                overlay.appendChild(dlg);
                overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
                document.body.appendChild(overlay);
            };

            // 文件夹颜色设置弹窗：外文件夹颜色(卡片背景) / 里文件夹颜色(标题栏背景) / 左侧色条，均有单独与全局
            nodeType.prototype.showFolderColorModal = function(folder, fDiv) {
                const old = document.querySelector('.mpl-folder-color-overlay');
                if (old) old.remove();
                const DEF = { outer: "#23252e", inner: "#2c2e3a", bar: "#6c8cff", ignore: "#8fb8e8", normal: "#8fb8e8", loaded: "#2f6fc7" };
                const overlay = document.createElement("div");
                overlay.className = "mpl-folder-color-overlay";
                overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:10040;display:flex;align-items:center;justify-content:center;";
                const dlg = document.createElement("div");
                dlg.style.cssText = "background:#1e1e1e;border:1px solid #3b3c46;border-radius:12px;padding:18px 20px;min-width:360px;color:#ddd;font-size:13px;box-shadow:0 12px 40px rgba(0,0,0,0.6);";
                const title = document.createElement("div");
                title.textContent = "文件夹颜色设置：" + (folder.name || "");
                title.style.cssText = "font-size:14px;font-weight:600;color:#fff;margin-bottom:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:400px;";
                dlg.appendChild(title);

                const gcs = this.folderColorSettings || {};
                const gcur = {
                    outer: gcs.outer || "",
                    inner: gcs.inner || "",
                    bar: gcs.bar || "",
                    ignore: gcs.ignore || "",
                    normal: gcs.normal && gcs.normal !== "#8b8d9b" ? gcs.normal : "",
                    loaded: gcs.loaded || "",
                };
                const hasLocal = !!(folder.color || folder.bgColor || folder.headBg || folder.loadedHeadBg);
                const lcur = {
                    outer: folder.bgColor || gcur.outer || DEF.outer,
                    inner: folder.headBg || gcur.inner || DEF.inner,
                    bar: folder.color || gcur.bar || DEF.bar,
                    loaded: folder.loadedHeadBg || gcur.loaded || DEF.loaded,
                };
                // 未显式记录过模式的旧数据，按「是否已有单条色」推断
                const initialMode = folder.colorMode || (hasLocal ? "custom" : "global");

                const section = (text, hint) => {
                    const s = document.createElement("div");
                    s.style.cssText = "border:1px solid #383a44;border-radius:8px;padding:10px 12px;margin-bottom:12px;background:#242530;";
                    const h = document.createElement("div");
                    h.textContent = text;
                    h.style.cssText = "font-size:13px;font-weight:600;color:#dfe3ff;margin-bottom:8px;";
                    s.appendChild(h);
                    if (hint) {
                        const p = document.createElement("div");
                        p.textContent = hint;
                        p.style.cssText = "font-size:11px;color:#8b8d9b;margin-bottom:8px;";
                        s.appendChild(p);
                    }
                    dlg.appendChild(s);
                    return s;
                };
                const mkRow = (parent, label, val) => {
                    const w = document.createElement("div");
                    w.style.cssText = "display:flex;align-items:center;gap:10px;margin-bottom:8px;";
                    const l = document.createElement("div");
                    l.textContent = label;
                    l.style.cssText = "color:#ccc;min-width:120px;font-size:12px;";
                    const inp = document.createElement("input");
                    inp.type = "color"; inp.value = val;
                    inp.style.cssText = "width:44px;height:26px;border:1px solid #444;border-radius:5px;background:#2a2a2a;cursor:pointer;";
                    const clearBtn = document.createElement("span");
                    clearBtn.textContent = "✕";
                    clearBtn.title = "清除此项单独颜色（回退全局）";
                    clearBtn.style.cssText = "cursor:pointer;color:#8b8d9b;font-size:12px;padding:0 4px;";
                    w.appendChild(l); w.appendChild(inp); w.appendChild(clearBtn); parent.appendChild(w);
                    inp.__clearBtn = clearBtn;
                    clearBtn.onclick = () => { inp.dataset.cleared = "1"; };
                    inp.addEventListener("input", () => { delete inp.dataset.cleared; });
                    return inp;
                };

                const localSec = section("本条文件夹颜色", "选择颜色来源后，下方色块用于「独立固定」模式");
                let applyFolderMode = () => {};
                const modeSwitch = mplColorModeSwitch(localSec, initialMode, (mode) => applyFolderMode(mode));
                const lInner = mkRow(localSec, "无加载标题背景颜色", lcur.inner);
                const lLoaded = mkRow(localSec, "加载时标题背景颜色", lcur.loaded);
                const lOuter = mkRow(localSec, "卡片背景", lcur.outer);
                const lBar = mkRow(localSec, "左侧色条", lcur.bar);

                const preview = document.createElement("div");
                preview.style.cssText = "border-radius:8px;overflow:hidden;margin:0 0 12px;border:1px solid #3b3c46;";
                const ph = document.createElement("div");
                ph.style.cssText = "padding:6px 9px;font-size:12px;font-weight:600;";
                ph.textContent = "文件夹标题";
                const pb = document.createElement("div");
                pb.style.cssText = "padding:8px 9px;font-size:11px;color:#aaa;";
                pb.textContent = "· 内含 LoRA 行区域";
                preview.appendChild(ph); preview.appendChild(pb);
                const renderPreview = () => {
                    preview.style.background = lOuter.value;
                    preview.style.borderLeft = "4px solid " + lBar.value;
                    ph.style.background = lInner.value;
                    ph.style.color = "#eef1ff";
                };
                [lOuter, lInner, lBar, lLoaded].forEach(i => i.addEventListener("input", renderPreview));
                renderPreview();
                dlg.appendChild(preview);

                const globalSec = section("全局默认文件夹颜色", "跟随全局的文件夹使用此颜色；改动会同步到所有跟随全局的文件夹");
                const gInner = mkRow(globalSec, "无加载标题背景颜色", gcur.inner || DEF.inner);
                const gLoaded = mkRow(globalSec, "加载时标题背景颜色", gcur.loaded || DEF.loaded);
                const gOuter = mkRow(globalSec, "卡片背景", gcur.outer || DEF.outer);
                const gBar = mkRow(globalSec, "左侧色条", gcur.bar || DEF.bar);
                const gIgnore = mkRow(globalSec, "忽略时颜色", gcur.ignore || DEF.ignore);
                const gNormal = mkRow(globalSec, "未忽略颜色", gcur.normal || DEF.normal);

                // 模式切换：跟随全局时禁用本条色块并跟随全局值；独立固定时启用本条色块
                applyFolderMode = (mode) => {
                    const follow = mode === "global";
                    if (follow) {
                        lInner.value = gInner.value; lLoaded.value = gLoaded.value; lOuter.value = gOuter.value; lBar.value = gBar.value;
                        [lInner, lLoaded, lOuter, lBar].forEach(i => delete i.dataset.cleared);
                    }
                    [lInner, lLoaded, lOuter, lBar].forEach(i => {
                        i.disabled = follow;
                        i.style.opacity = follow ? "0.45" : "1";
                        if (i.__clearBtn) { i.__clearBtn.style.pointerEvents = follow ? "none" : "auto"; i.__clearBtn.style.opacity = follow ? "0.4" : "1"; }
                    });
                    renderPreview();
                };
                applyFolderMode(modeSwitch.getMode());
                // 跟随全局时，改全局色块，本条预览跟着变
                [gInner, gLoaded, gOuter, gBar].forEach(i => i.addEventListener("input", () => {
                    if (modeSwitch.getMode() !== "global") return;
                    lInner.value = gInner.value; lLoaded.value = gLoaded.value; lOuter.value = gOuter.value; lBar.value = gBar.value;
                    renderPreview();
                }));

                const btnRow = document.createElement("div");
                btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;";
                const clearBtn = document.createElement("button");
                clearBtn.textContent = "清除本条色";
                clearBtn.style.cssText = "padding:6px 12px;background:#3a3a3a;border:1px solid #555;color:#ddd;border-radius:6px;cursor:pointer;margin-right:auto;";
                clearBtn.onclick = () => {
                    delete folder.color; delete folder.bgColor; delete folder.headBg; delete folder.loadedHeadBg;
                    folder.colorMode = "global";
                    this.renderEmbeddedList(); this.updateWidget();
                    overlay.remove();
                };
                const resetBtn = document.createElement("button");
                resetBtn.textContent = "恢复默认颜色";
                resetBtn.style.cssText = "padding:6px 12px;background:#3a3a3a;border:1px solid #555;color:#ddd;border-radius:6px;cursor:pointer;";
                resetBtn.onclick = () => {
                    gOuter.value = DEF.outer; gInner.value = DEF.inner; gBar.value = DEF.bar;
                    gIgnore.value = DEF.ignore; gNormal.value = DEF.normal; gLoaded.value = DEF.loaded;
                    gOuter.dataset.cleared = "1"; gInner.dataset.cleared = "1"; gBar.dataset.cleared = "1";
                    gIgnore.dataset.cleared = "1"; gNormal.dataset.cleared = "1"; gLoaded.dataset.cleared = "1";
                    if (modeSwitch.getMode() === "global") {
                        lOuter.value = DEF.outer; lInner.value = DEF.inner; lLoaded.value = DEF.loaded; lBar.value = DEF.bar;
                        renderPreview();
                    }
                };
                const cancelBtn = document.createElement("button");
                cancelBtn.textContent = "取消";
                cancelBtn.style.cssText = "padding:6px 14px;background:#3a3a3a;border:1px solid #555;color:#ddd;border-radius:6px;cursor:pointer;";
                cancelBtn.onclick = () => overlay.remove();
                const okBtn = document.createElement("button");
                okBtn.textContent = "确定";
                okBtn.style.cssText = "padding:6px 14px;background:#6c8cff;border:none;color:#fff;border-radius:6px;cursor:pointer;font-weight:600;";
                okBtn.onclick = () => {
                    // 模式持久化到对象：跟随全局则不存单条色，独立固定则写入本条色
                    const mode = modeSwitch.getMode();
                    folder.colorMode = mode;
                    if (mode === "custom") {
                        if (lOuter.dataset.cleared) delete folder.bgColor; else folder.bgColor = lOuter.value;
                        if (lInner.dataset.cleared) delete folder.headBg; else folder.headBg = lInner.value;
                        if (lLoaded.dataset.cleared) delete folder.loadedHeadBg; else folder.loadedHeadBg = lLoaded.value;
                        if (lBar.dataset.cleared) delete folder.color; else folder.color = lBar.value;
                    } else {
                        delete folder.color; delete folder.bgColor; delete folder.headBg; delete folder.loadedHeadBg;
                    }
                    // 全局默认（留空/清空则用内置默认）
                    this.folderColorSettings = {
                        outer: gOuter.dataset.cleared ? "" : gOuter.value,
                        inner: gInner.dataset.cleared ? "" : gInner.value,
                        bar: gBar.dataset.cleared ? "" : gBar.value,
                        ignore: gIgnore.dataset.cleared ? "" : gIgnore.value,
                        normal: gNormal.dataset.cleared ? "" : gNormal.value,
                        loaded: gLoaded.dataset.cleared ? "" : gLoaded.value,
                    };
                    this.properties["folder_color_settings"] = this.folderColorSettings;
                    this.renderEmbeddedList(); this.updateWidget();
                    this.applyFolderColorSettings?.();
                    this.setDirtyCanvas?.(true, true);
                    overlay.remove();
                };
                btnRow.appendChild(clearBtn); btnRow.appendChild(resetBtn); btnRow.appendChild(cancelBtn); btnRow.appendChild(okBtn);
                dlg.appendChild(btnRow);
                overlay.appendChild(dlg);
                overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
                document.body.appendChild(overlay);
            };

            // 内置颜色预设（LoRA 选中色 + 文件夹默认色），10 套风格
            // 设计：卡片背景(outer) 很暗低饱和 → 标题栏(inner) 亮一档 → 左条(bar) 高饱和亮色
            //      LoRA 选中底(selectBg) 中等明度、明显区别卡片底 → 选中文字(selectText) 近白亮色
            nodeType.prototype._builtinColorPresets = function() {
                return [
                    { name: "星夜紫蓝", lora: { selectBg: "#3d4d8c", selectBar: "#8ab4ff", selectText: "#f2f6ff" }, folder: { outer: "#1b1e2e", inner: "#272c44", bar: "#6c8cff" } },
                    { name: "极夜青碧", lora: { selectBg: "#0f5148", selectBar: "#3ef0d4", selectText: "#eafffb" }, folder: { outer: "#0c1f1d", inner: "#13322e", bar: "#2fe0c8" } },
                    { name: "暮色玫瑰", lora: { selectBg: "#5c2340", selectBar: "#ff8fc4", selectText: "#fff0f7" }, folder: { outer: "#241019", inner: "#3a1b2a", bar: "#ff7ab6" } },
                    { name: "琥珀暖橙", lora: { selectBg: "#5c3a12", selectBar: "#ffb454", selectText: "#fff6e8" }, folder: { outer: "#241a0c", inner: "#3a2a13", bar: "#ffa94d" } },
                    { name: "森野青绿", lora: { selectBg: "#1f5230", selectBar: "#6ff09a", selectText: "#eafff0" }, folder: { outer: "#101f15", inner: "#1b3322", bar: "#67d98b" } },
                    { name: "深空靛蓝", lora: { selectBg: "#2e2a6e", selectBar: "#9a8bff", selectText: "#f1eeff" }, folder: { outer: "#14132b", inner: "#22204a", bar: "#8aa1ff" } },
                    { name: "赤焰朱红", lora: { selectBg: "#5c1f28", selectBar: "#ff6b78", selectText: "#fff0f1" }, folder: { outer: "#241014", inner: "#3a1b20", bar: "#ff5f6d" } },
                    { name: "薄荷清灰", lora: { selectBg: "#2b4a52", selectBar: "#8fe4ea", selectText: "#f0fdff" }, folder: { outer: "#171f22", inner: "#233036", bar: "#7fd4d8" } },
                    { name: "葡萄奶紫", lora: { selectBg: "#432a66", selectBar: "#c79bff", selectText: "#f8f2ff" }, folder: { outer: "#1d1429", inner: "#2d2040", bar: "#b98bff" } },
                    { name: "石墨单色", lora: { selectBg: "#3c414b", selectBar: "#aeb8c6", selectText: "#fafcff" }, folder: { outer: "#202329", inner: "#2c3037", bar: "#9aa4b2" } },
                ];
            };

            // 读取自定义预设（localStorage，按插件全局）
            nodeType.prototype._loadCustomColorPresets = function() {
                try {
                    const raw = localStorage.getItem("MA_COLOR_PRESETS");
                    const arr = raw ? JSON.parse(raw) : [];
                    return Array.isArray(arr) ? arr : [];
                } catch (e) { return []; }
            };
            nodeType.prototype._saveCustomColorPresets = function(arr) {
                try { localStorage.setItem("MA_COLOR_PRESETS", JSON.stringify(arr)); } catch (e) {}
            };

            // 应用预设：写入 this.colorSettings / folderColorSettings 并落盘、刷新
            nodeType.prototype._applyColorPreset = function(preset) {
                if (!preset) return;
                const l = preset.lora || {};
                const f = preset.folder || {};
                this.colorSettings = {
                    selectBg: l.selectBg || "#2b3b5e",
                    selectBar: l.selectBar || "#6c8cff",
                    selectText: l.selectText || "#eef1ff",
                };
                this.folderColorSettings = {
                    outer: f.outer || "",
                    inner: f.inner || "",
                    bar: f.bar || "",
                    ignore: f.ignore || "",
                    normal: f.normal || "",
                    loaded: f.loaded || "",
                };
                this.properties["color_settings"] = this.colorSettings;
                this.properties["folder_color_settings"] = this.folderColorSettings;
                this.renderEmbeddedList();
                this.updateWidget();
                this.applyColorSettings?.();
                this.applyFolderColorSettings?.();
                this.setDirtyCanvas?.(true, true);
            };

            // 颜色预设弹窗
            nodeType.prototype.showColorPresetModal = function() {
                const old = document.querySelector('.mpl-color-preset-overlay');
                if (old) old.remove();
                const overlay = document.createElement("div");
                overlay.className = "mpl-color-preset-overlay";
                overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:10040;display:flex;align-items:center;justify-content:center;";
                const dlg = document.createElement("div");
                dlg.style.cssText = "background:#1e1e1e;border:1px solid #3b3c46;border-radius:12px;padding:18px 20px;width:520px;max-height:80vh;display:flex;flex-direction:column;color:#ddd;font-size:13px;box-shadow:0 12px 40px rgba(0,0,0,0.6);";

                const title = document.createElement("div");
                title.textContent = "颜色预设";
                title.style.cssText = "font-size:15px;font-weight:600;color:#fff;margin-bottom:4px;";
                const sub = document.createElement("div");
                sub.textContent = "点击套用整套配色（LoRA 选中色 + 文件夹默认色）。可另存当前配色为自定义预设。";
                sub.style.cssText = "font-size:11px;color:#8b8d9b;margin-bottom:12px;";
                dlg.appendChild(title); dlg.appendChild(sub);

                const grid = document.createElement("div");
                grid.style.cssText = "display:grid;grid-template-columns:repeat(2,1fr);gap:10px;overflow:auto;padding-right:4px;flex:1 1 auto;";

                const makeCard = (preset, isCustom, idx) => {
                    const l = preset.lora || {}, f = preset.folder || {};
                    const card = document.createElement("div");
                    card.style.cssText = "border:1px solid #3b3c46;border-radius:9px;overflow:hidden;cursor:pointer;background:#24252d;transition:border-color .12s,transform .08s;";
                    card.onmouseenter = () => card.style.borderColor = "#6c8cff";
                    card.onmouseleave = () => card.style.borderColor = "#3b3c46";
                    // 预览：标题栏 + 卡片 + 一行选中LoRA
                    const pv = document.createElement("div");
                    pv.style.cssText = "background:" + (f.outer || "#23252e") + ";border-left:4px solid " + (f.bar || l.selectBar || "#6c8cff") + ";padding:0;";
                    const ph = document.createElement("div");
                    ph.style.cssText = "padding:5px 8px;font-size:11px;font-weight:600;color:#eef1ff;background:" + (f.inner || "#2c2e3a") + ";";
                    ph.textContent = preset.name;
                    const pl = document.createElement("div");
                    pl.style.cssText = "margin:6px;padding:4px 7px;border-radius:6px;font-size:11px;background:" + (l.selectBg || "#2b3b5e") + ";color:" + (l.selectText || "#eef1ff") + ";border-left:3px solid " + (l.selectBar || "#6c8cff") + ";";
                    pl.textContent = "LoRA 行（选中）";
                    pv.appendChild(ph); pv.appendChild(pl);
                    card.appendChild(pv);

                    const bar = document.createElement("div");
                    bar.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:6px 8px;";
                    const nm = document.createElement("span");
                    nm.textContent = preset.name + (isCustom ? "" : "");
                    nm.style.cssText = "font-size:12px;color:#c8cad6;";
                    bar.appendChild(nm);
                    if (isCustom) {
                        const del = document.createElement("span");
                        del.textContent = "✕";
                        del.title = "删除该自定义预设";
                        del.style.cssText = "cursor:pointer;color:#ef6b7d;font-size:12px;padding:0 4px;";
                        del.onclick = (e) => {
                            e.stopPropagation();
                            const arr = this._loadCustomColorPresets();
                            arr.splice(idx, 1);
                            this._saveCustomColorPresets(arr);
                            overlay.remove();
                            this.showColorPresetModal();
                        };
                        bar.appendChild(del);
                    }
                    card.appendChild(bar);
                    card.onclick = () => { this._applyColorPreset(preset); overlay.remove(); };
                    return card;
                };

                this._builtinColorPresets().forEach(p => grid.appendChild(makeCard(p, false, -1)));
                this._loadCustomColorPresets().forEach((p, i) => grid.appendChild(makeCard(p, true, i)));
                dlg.appendChild(grid);

                const btnRow = document.createElement("div");
                btnRow.style.cssText = "display:flex;justify-content:flex-end;gap:8px;margin-top:12px;flex-wrap:wrap;";
                const saveBtn = document.createElement("button");
                saveBtn.textContent = "另存当前配色为预设";
                saveBtn.style.cssText = "padding:6px 12px;background:#00897b;border:none;color:#fff;border-radius:6px;cursor:pointer;font-weight:600;margin-right:auto;";
                saveBtn.onclick = async () => {
                    const name = await mplAsk("保存配色预设", "我的配色", { message: "给当前配色起个名字：" });
                    if (!name || !name.trim()) return;
                    const cs = this.colorSettings || {};
                    const fs = this.folderColorSettings || {};
                    const preset = {
                        name: name,
                        lora: { selectBg: cs.selectBg || "#2b3b5e", selectBar: cs.selectBar || "#6c8cff", selectText: cs.selectText || "#eef1ff" },
                        folder: { outer: fs.outer || "", inner: fs.inner || "", bar: fs.bar || "", ignore: fs.ignore || "", normal: fs.normal || "", loaded: fs.loaded || "" },
                    };
                    const arr = this._loadCustomColorPresets();
                    arr.push(preset);
                    this._saveCustomColorPresets(arr);
                    overlay.remove();
                    this.showColorPresetModal();
                };
                const closeBtn = document.createElement("button");
                closeBtn.textContent = "关闭";
                closeBtn.style.cssText = "padding:6px 14px;background:#3a3a3a;border:1px solid #555;color:#ddd;border-radius:6px;cursor:pointer;";
                closeBtn.onclick = () => overlay.remove();
                btnRow.appendChild(saveBtn); btnRow.appendChild(closeBtn);
                dlg.appendChild(btnRow);

                overlay.appendChild(dlg);
                overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
                document.body.appendChild(overlay);
            };

            // 该 LoRA 是否位于已被忽略的群组内（忽略组不参与分组/复制）
            nodeType.prototype._mplLoraInIgnoredFolder = function(lora) {
                if (!lora) return false;
                return (this.loraData.folders || []).some(f => f.ignored && (f.loras || []).includes(lora));
            };

            // 把当前选中的（=启用的）LoRA 合成一个新文件夹，保持原来的上下顺序
            nodeType.prototype._mplGroupSelectedIntoFolder = function(fallbackLora) {
                const folders = this.loraData.folders || [];
                const roots = this.loraData.loras || [];
                this._syncTopLayout();
                const layout = this._topLayout.slice();
                const folderByUid = new Map(folders.map(f => [this._uidFor(f), f]));
                const rootByUid = new Map(roots.map(l => [this._uidFor(l), l]));
                const seen = new Set();
                const picked = [];
                layout.forEach(tok => {
                    if (tok.startsWith("l:")) {
                        const l = rootByUid.get(tok.slice(2));
                        if (l && mplLoraEnabled(l) && !seen.has(l)) {
                            seen.add(l);
                            picked.push({ lora: l, containerTok: tok, isRoot: true });
                        }
                    } else if (tok.startsWith("f:")) {
                        const f = folderByUid.get(tok.slice(2));
                        // 已忽略的群组不参与分组
                        if (f && !f.ignored) (f.loras || []).forEach(l => {
                            if (l && mplLoraEnabled(l) && !seen.has(l)) {
                                seen.add(l);
                                picked.push({ lora: l, containerTok: tok, isRoot: false });
                            }
                        });
                    }
                });
                if (!picked.length && fallbackLora) {
                    if (this._mplLoraInIgnoredFolder(fallbackLora)) {
                        void mplAlert("该 LoRA 所在群组已被忽略，不参与分组；请先取消忽略。");
                        return;
                    }
                    const tok = "l:" + this._uidFor(fallbackLora);
                    picked.push({ lora: fallbackLora, containerTok: tok, isRoot: true });
                }
                if (!picked.length) return;

                const pickedSet = new Set(picked.map(p => p.lora));
                const rootTokens = new Set(picked.filter(p => p.isRoot).map(p => p.containerTok));
                const firstTok = picked[0].containerTok;
                const firstOrigIdx = layout.indexOf(firstTok);
                const removedBefore = firstOrigIdx >= 0
                    ? layout.slice(0, firstOrigIdx).filter(t => rootTokens.has(t)).length
                    : 0;

                // 原位置移除（保持数组引用），新文件夹插到第一个选中项原来的位置
                for (let i = roots.length - 1; i >= 0; i--) {
                    if (pickedSet.has(roots[i])) roots.splice(i, 1);
                }
                folders.forEach(f => {
                    if (!Array.isArray(f.loras)) return;
                    for (let i = f.loras.length - 1; i >= 0; i--) {
                        if (pickedSet.has(f.loras[i])) f.loras.splice(i, 1);
                    }
                });

                let num = 1;
                while (folders.some(f => f.name === `新建文件夹${num}`)) num++;
                const folder = {
                    name: `新建文件夹${num}`,
                    collapsed: false,
                    loras: picked.map(p => p.lora),
                };
                folders.push(folder);

                const cleaned = layout.filter(t => !rootTokens.has(t));
                let insertIdx = firstOrigIdx >= 0 ? firstOrigIdx - removedBefore : cleaned.length;
                insertIdx = Math.max(0, Math.min(insertIdx, cleaned.length));
                cleaned.splice(insertIdx, 0, "f:" + this._uidFor(folder));
                this._topLayout = cleaned;

                this.renderEmbeddedList();
                this.updateWidget();
            };

            // 额外群组：把选中（已启用）的 LoRA 按界面顺序各复制一份，放进一个新群组，原条目保留
            nodeType.prototype._mplCopyIntoNewFolder = function(fallbackLora) {
                const folders = this.loraData.folders || [];
                const roots = this.loraData.loras || [];
                this._syncTopLayout();
                const layout = this._topLayout.slice();
                const folderByUid = new Map(folders.map(f => [this._uidFor(f), f]));
                const rootByUid = new Map(roots.map(l => [this._uidFor(l), l]));
                const seen = new Set();
                const picked = [];
                layout.forEach(tok => {
                    if (tok.startsWith("l:")) {
                        const l = rootByUid.get(tok.slice(2));
                        if (l && mplLoraEnabled(l) && !seen.has(l)) { seen.add(l); picked.push({ lora: l, tok }); }
                    } else if (tok.startsWith("f:")) {
                        const f = folderByUid.get(tok.slice(2));
                        // 已忽略的群组不参与额外群组
                        if (f && !f.ignored) (f.loras || []).forEach(l => {
                            if (l && mplLoraEnabled(l) && !seen.has(l)) { seen.add(l); picked.push({ lora: l, tok }); }
                        });
                    }
                });
                if (!picked.length && fallbackLora) {
                    if (this._mplLoraInIgnoredFolder(fallbackLora)) {
                        void mplAlert("该 LoRA 所在群组已被忽略，不参与额外群组；请先取消忽略。");
                        return;
                    }
                    picked.push({ lora: fallbackLora, tok: "l:" + this._uidFor(fallbackLora) });
                }
                if (!picked.length) return;

                let num = 1;
                while (folders.some(f => f.name === `新建文件夹${num}`)) num++;
                const folder = {
                    name: `新建文件夹${num}`,
                    collapsed: false,
                    loras: picked.map(p => {
                        const copy = JSON.parse(JSON.stringify(p.lora));
                        delete copy._uid;
                        copy.enabled = mplLoraEnabled(p.lora);
                        return mplDecorateNewLora(copy);
                    }),
                };
                folders.push(folder);
                // 新群组插到最后一个选中项所在位置的后面，便于紧接着看到
                const arr = this._topLayout;
                const folderTok = "f:" + this._uidFor(folder);
                const di = arr.indexOf(picked[picked.length - 1].tok);
                if (di >= 0) arr.splice(di + 1, 0, folderTok);
                else arr.push(folderTok);

                this.renderEmbeddedList();
                this.updateWidget();
            };

            // 批量复制：按界面上下顺序，把副本统一作为散装行放到文件夹外面（列表末尾）
            nodeType.prototype._mplDuplicateLoras = function(sources) {
                const picked = [...new Set((sources || []).filter(Boolean))];
                if (!picked.length) return;
                if (!Array.isArray(this.loraData.loras)) this.loraData.loras = [];
                const roots = this.loraData.loras;
                const folders = this.loraData.folders || [];
                this._syncTopLayout();

                // 按界面显示顺序收集要复制的项（散装行与文件夹内行混排也保持顺序）
                const rootByUid = new Map(roots.map(l => [this._uidFor(l), l]));
                const folderByUid = new Map(folders.map(f => [this._uidFor(f), f]));
                const wanted = new Set(picked);
                const ordered = [];
                const seen = new Set();
                this._topLayout.forEach(tok => {
                    if (tok.startsWith("l:")) {
                        const l = rootByUid.get(tok.slice(2));
                        if (l && wanted.has(l) && !seen.has(l)) { seen.add(l); ordered.push(l); }
                    } else if (tok.startsWith("f:")) {
                        const f = folderByUid.get(tok.slice(2));
                        if (f) (f.loras || []).forEach(l => {
                            if (wanted.has(l) && !seen.has(l)) { seen.add(l); ordered.push(l); }
                        });
                    }
                });
                picked.forEach(l => { if (!seen.has(l)) ordered.push(l); });
                if (!ordered.length) return;

                // 副本一律追加到散装列表，不进任何文件夹；新 _uid 保证身份独立
                ordered.forEach(l => {
                    const copy = JSON.parse(JSON.stringify(l));
                    delete copy._uid;
                    copy.enabled = mplLoraEnabled(l);
                    mplDecorateNewLora(copy);
                    roots.push(copy);
                });
                this._syncTopLayout();
                this.renderEmbeddedList();
                this.updateWidget();
            };

            nodeType.prototype.showTriggerWordMenu = function(lora, x, y) {
                const old = document.querySelector('.mpl-ctx-menu');
                if (old) old.remove();
                const words = mplSplitTriggerWords(lora?.tags || lora?.triggerWords);
                if (!words.length) return;
                const menu = document.createElement("div");
                menu.className = "mpl-ctx-menu";
                menu.style.cssText = "position:fixed;z-index:10030;background:#1e1f26;border:1px solid #3b3c46;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,0.55);padding:6px;min-width:210px;max-width:300px;font-size:12.5px;color:#e8e8ee;";
                menu.style.left = x + "px";
                menu.style.top = y + "px";

                const head = document.createElement("div");
                head.textContent = `触发词（${words.length} 个）`;
                head.style.cssText = "padding:5px 10px 7px;color:#9aa3b2;border-bottom:1px solid #33353f;margin-bottom:4px;";
                menu.appendChild(head);

                const mkAction = (label, danger, fn) => {
                    const it = document.createElement("div");
                    it.textContent = label;
                    it.style.cssText = "padding:7px 10px;border-radius:7px;cursor:pointer;white-space:nowrap;color:" + (danger ? "#ef6b7d" : "#d6d8e0") + ";";
                    it.onmouseenter = () => it.style.background = danger ? "rgba(239,107,125,0.14)" : "rgba(108,140,255,0.16)";
                    it.onmouseleave = () => it.style.background = "transparent";
                    it.onclick = (ev) => {
                        ev.stopPropagation();
                        menu.remove();
                        fn();
                        this.renderEmbeddedList();
                        this.updateWidget();
                    };
                    menu.appendChild(it);
                };
                mkAction("全部启用", false, () => {
                    lora.triggerEnabled = true;
                    lora.triggerDisabled = [];
                });
                mkAction("全部屏蔽", true, () => {
                    lora.triggerEnabled = false;
                });

                const sep = document.createElement("div");
                sep.style.cssText = "height:1px;background:#33353f;margin:5px 4px;";
                menu.appendChild(sep);

                words.forEach(word => {
                    const row = document.createElement("label");
                    row.style.cssText = "display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:7px;cursor:pointer;color:#d6d8e0;";
                    row.onmouseenter = () => row.style.background = "rgba(108,140,255,0.12)";
                    row.onmouseleave = () => row.style.background = "transparent";
                    const cb = document.createElement("input");
                    cb.type = "checkbox";
                    cb.checked = !mplTriggerEffectivelyDisabled(lora, word);
                    cb.addEventListener("pointerdown", e => e.stopPropagation());
                    cb.onchange = () => {
                        mplSetTriggerWordEnabled(lora, word, cb.checked);
                        this.renderEmbeddedList();
                        this.updateWidget();
                    };
                    const txt = document.createElement("span");
                    txt.className = "mpl-trigger-word-label notranslate";
                    txt.dataset.label = word;
                    txt.setAttribute("translate", "no");
                    txt.setAttribute("aria-label", word);
                    txt.title = word;
                    txt.style.cssText = "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
                    row.append(cb, txt);
                    menu.appendChild(row);
                });

                document.body.appendChild(menu);
                const r = menu.getBoundingClientRect();
                if (r.right > window.innerWidth) menu.style.left = (window.innerWidth - r.width - 6) + "px";
                if (r.bottom > window.innerHeight) menu.style.top = (window.innerHeight - r.height - 6) + "px";
                ["pointerdown", "mousedown", "wheel"].forEach(ev =>
                    menu.addEventListener(ev, e => e.stopPropagation(), { passive: ev === "wheel" }));

                const close = (ev) => {
                    if (menu.contains(ev.target)) return;
                    menu.remove();
                    document.removeEventListener("pointerdown", close, true);
                };
                setTimeout(() => document.addEventListener("pointerdown", close, true), 0);
            };

            nodeType.prototype.showLoraRowContextMenu = function(lora, type, fIdx, lIdx, x, y) {
                const old = document.querySelector('.mpl-ctx-menu');
                if (old) old.remove();
                const menu = document.createElement("div");
                menu.className = "mpl-ctx-menu";
                menu.style.cssText = "position:fixed;z-index:10030;background:#1e1f26;border:1px solid #3b3c46;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,0.55);padding:5px;min-width:158px;font-size:13px;color:#e8e8ee;";
                menu.style.left = x + "px";
                menu.style.top = y + "px";

                const mkItem = (label, fn, danger, icon) => {
                    const it = document.createElement("div");
                    it.style.cssText = "padding:8px 12px;border-radius:7px;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s;display:flex;align-items:center;gap:8px;" + (danger ? "color:#ef6b7d;" : "color:#d6d8e0;");
                    it.innerHTML = (icon ? '<span style="display:inline-flex;opacity:.85;">' + mplIcon(icon, 15) + '</span>' : '') + '<span>' + label + '</span>';
                    it.onmouseenter = () => it.style.background = danger ? "rgba(239,107,125,0.14)" : "rgba(108,140,255,0.16)";
                    it.onmouseleave = () => it.style.background = "transparent";
                    it.onclick = (ev) => { ev.stopPropagation(); menu.remove(); fn(); };
                    menu.appendChild(it);
                    return it;
                };
                mkItem("替换 LoRA", () => {
                    this.showAddLoraModal({ mode: 'replace', replaceTarget: { type, fIdx, lIdx } });
                }, false, 'refresh');
                mkItem("编辑信息", () => {
                    this.showLoraEditModal(lora, type, fIdx, lIdx);
                }, false, 'edit');
                // 选中（=已启用）多条时统一操作多条，否则只操作右键这一条
                const selectedLoras = this._getMultiSelectedLoras();
                const actionLoras = selectedLoras.length > 1 ? selectedLoras : [lora];
                const many = actionLoras.length > 1;
                mkItem(many ? `复制 LoRA（${actionLoras.length} 个）` : "复制 LoRA", () => {
                    this._mplDuplicateLoras(actionLoras);
                }, false, 'copy');
                if (many) {
                    mkItem("单独复制此项", () => {
                        this._mplDuplicateLoras([lora]);
                    }, false, 'copy');
                }
                const selectedCount = selectedLoras.length;
                mkItem(selectedCount ? `组成文件夹（选中 ${selectedCount} 个）` : "组成文件夹", () => {
                    this._mplGroupSelectedIntoFolder(lora);
                }, false, 'folderPlus');
                mkItem(selectedCount ? `额外群组（复制 ${selectedCount} 个）` : "额外群组（复制）", () => {
                    this._mplCopyIntoNewFolder(lora);
                }, false, 'layers');
                const fetchTargets = actionLoras.filter(l => l && l.name).map(l => l.name);
                if (fetchTargets.length) {
                    mkItem(many ? `爬取信息（${fetchTargets.length} 个）` : "爬取信息", () => {
                        this.showBatchEditModal(fetchTargets);
                    }, false, 'download');
                }
                // 选中多条时，仍可只爬右键的这一条
                if (many && lora && lora.name) {
                    mkItem("单独爬取", () => {
                        this.showBatchEditModal([lora.name]);
                    }, false, 'download');
                }
                mkItem("在 Civitai 打开", () => {
                    this.openLoraCivitai(lora && lora.name);
                }, false, 'link');
                mkItem("颜色设置", () => {
                    this.showLoraColorModal(lora);
                }, false, 'palette');
                mkItem("删除", () => {
                    if (type === 'root') this.loraData.loras.splice(lIdx, 1);
                    else if (type === 'folder' && this.loraData.folders[fIdx]) this.loraData.folders[fIdx].loras.splice(lIdx, 1);
                    this.renderEmbeddedList(); this.updateWidget();
                }, true, 'trash');

                document.body.appendChild(menu);
                // 边界修正
                const r = menu.getBoundingClientRect();
                if (r.right > window.innerWidth) menu.style.left = (window.innerWidth - r.width - 6) + "px";
                if (r.bottom > window.innerHeight) menu.style.top = (window.innerHeight - r.height - 6) + "px";

                const closeHandler = (ev) => {
                    if (menu.contains(ev.target)) return;
                    menu.remove();
                    cleanup();
                };
                const cleanup = () => {
                    document.removeEventListener("mousedown", closeHandler, true);
                    document.removeEventListener("pointerdown", closeHandler, true);
                    document.removeEventListener("wheel", closeHandler, true);
                    window.removeEventListener("blur", onBlur);
                    document.removeEventListener("visibilitychange", onVisibility, true);
                };
                // 失焦/切到其它窗口时，菜单直接关闭（而不是只解绑监听导致菜单永远残留）
                const onBlur = () => { if (menu.parentNode) menu.remove(); cleanup(); };
                const onVisibility = () => { if (document.hidden) { if (menu.parentNode) menu.remove(); cleanup(); } };
                setTimeout(() => {
                    document.addEventListener("mousedown", closeHandler, true);
                    document.addEventListener("pointerdown", closeHandler, true);
                    document.addEventListener("wheel", closeHandler, true);
                    window.addEventListener("blur", onBlur);
                    document.addEventListener("visibilitychange", onVisibility, true);
                }, 0);
            };

            // 「添加或替换 LoRA」网格卡片右键菜单
            // 从添加/替换弹窗的卡片打开「编辑信息/触发词」弹窗（右键菜单与旧编辑按钮共用）
            nodeType.prototype._editCardLora = function(f) {
                // 创建临时lora对象用于编辑
                const tempLora = {
                    name: f,
                    enabled: true,
                    weight: 1.0,
                    tags: '',
                    note: '',
                    triggerWords: '',
                };
                // 检查是否已经在节点中
                let existingLora = null;
                let existingType = null;
                let existingFIdx = -1;
                let existingLIdx = -1;

                // 在根loras中查找
                for (let i = 0; i < this.loraData.loras.length; i++) {
                    if (this.loraData.loras[i].name === f) {
                        existingLora = this.loraData.loras[i];
                        existingType = 'root';
                        existingLIdx = i;
                        break;
                    }
                }

                // 在文件夹中查找
                if (!existingLora) {
                    for (let fi = 0; fi < this.loraData.folders.length; fi++) {
                        const folder = this.loraData.folders[fi];
                        for (let li = 0; li < folder.loras.length; li++) {
                            if (folder.loras[li].name === f) {
                                existingLora = folder.loras[li];
                                existingType = 'folder';
                                existingFIdx = fi;
                                existingLIdx = li;
                                break;
                            }
                        }
                        if (existingLora) break;
                    }
                }

                // 如果找到了，使用现有的lora；否则使用临时的
                const loraToEdit = existingLora || tempLora;

                // 打开编辑弹窗
                this.showLoraEditModal(
                    loraToEdit,
                    existingType || 'root',
                    existingFIdx,
                    existingLIdx,
                    f  // 传递文件路径，用于判断是否需要添加
                );
            };

            nodeType.prototype.showAddLoraCardContextMenu = function(loraName, x, y, fetchTargets) {
                const old = document.querySelector('.mpl-ctx-menu');
                if (old) old.remove();
                const menu = document.createElement("div");
                menu.className = "mpl-ctx-menu";
                menu.style.cssText = "position:fixed;z-index:10030;background:#1e1f26;border:1px solid #3b3c46;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,0.55);padding:5px;min-width:170px;font-size:13px;color:#e8e8ee;";
                menu.style.left = x + "px";
                menu.style.top = y + "px";

                const mkItem = (label, fn, danger, icon) => {
                    const it = document.createElement("div");
                    it.style.cssText = "padding:8px 12px;border-radius:7px;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s;display:flex;align-items:center;gap:8px;" + (danger ? "color:#ef6b7d;" : "color:#d6d8e0;");
                    it.innerHTML = (icon ? '<span style="display:inline-flex;opacity:.85;">' + mplIcon(icon, 15) + '</span>' : '') + '<span>' + label + '</span>';
                    it.onmouseenter = () => it.style.background = danger ? "rgba(239,107,125,0.14)" : "rgba(108,140,255,0.16)";
                    it.onmouseleave = () => it.style.background = "transparent";
                    it.onclick = (ev) => { ev.stopPropagation(); menu.remove(); cleanup(); fn(); };
                    menu.appendChild(it);
                    return it;
                };
                const targets = (Array.isArray(fetchTargets) ? fetchTargets : []).filter(Boolean);
                if (targets.length) {
                    mkItem(targets.length > 1 ? `爬取信息（已选 ${targets.length} 个）` : "爬取信息", () => {
                        this.showBatchEditModal(targets);
                    }, false, 'download');
                }
                mkItem("在 Civitai 打开", () => {
                    this.openLoraCivitai(loraName);
                }, false, 'link');
                mkItem("编辑信息/触发词", () => {
                    this._editCardLora(loraName);
                }, false, 'edit');

                document.body.appendChild(menu);
                const r = menu.getBoundingClientRect();
                if (r.right > window.innerWidth) menu.style.left = (window.innerWidth - r.width - 6) + "px";
                if (r.bottom > window.innerHeight) menu.style.top = (window.innerHeight - r.height - 6) + "px";

                const closeHandler = (ev) => {
                    if (menu.contains(ev.target)) return;
                    menu.remove();
                    cleanup();
                };
                const cleanup = () => {
                    document.removeEventListener("mousedown", closeHandler, true);
                    document.removeEventListener("pointerdown", closeHandler, true);
                    document.removeEventListener("wheel", closeHandler, true);
                    window.removeEventListener("blur", onBlur);
                    document.removeEventListener("visibilitychange", onVisibility, true);
                };
                // 失焦/切到其它窗口时，菜单直接关闭（而不是只解绑监听导致菜单永远残留）
                const onBlur = () => { if (menu.parentNode) menu.remove(); cleanup(); };
                const onVisibility = () => { if (document.hidden) { if (menu.parentNode) menu.remove(); cleanup(); } };
                setTimeout(() => {
                    document.addEventListener("mousedown", closeHandler, true);
                    document.addEventListener("pointerdown", closeHandler, true);
                    document.addEventListener("wheel", closeHandler, true);
                    window.addEventListener("blur", onBlur);
                    document.addEventListener("visibilitychange", onVisibility, true);
                }, 0);
            };

            // 按哈希反查 Civitai 模型页并打开
            nodeType.prototype.openLoraCivitai = async function(loraName) {
                const toast = document.createElement("div");
                toast.style.cssText = "position:fixed;left:50%;top:20px;transform:translateX(-50%);z-index:10080;background:#2b2b2b;border:1px solid #4a515a;color:#e8e8ee;padding:10px 16px;border-radius:8px;font-size:13px;box-shadow:0 6px 24px rgba(0,0,0,0.6);";
                toast.textContent = "正在查询 Civitai…";
                document.body.appendChild(toast);
                try {
                    const resp = await api.fetchApi("/malora/lora/civitai_url", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ lora_name: loraName }),
                    });
                    let data = {};
                    try { data = await resp.json(); } catch (e) {}
                    if (data && data.ok && data.url) {
                        toast.textContent = "已打开 Civitai";
                        window.open(data.url, "_blank", "noopener,noreferrer");
                    } else {
                        toast.textContent = "未找到 Civitai 地址：" + ((data && data.error) || ("HTTP " + resp.status));
                    }
                } catch (e) {
                    toast.textContent = "查询失败：" + (e && e.message ? e.message : e);
                }
                setTimeout(() => toast.remove(), 2600);
            };

            // 文件夹右键菜单：左侧强调条色 / 背景色 / 重命名 / 删除
            nodeType.prototype.showFolderContextMenu = function(folder, fDiv, x, y) {
                const old = document.querySelector('.mpl-ctx-menu');
                if (old) old.remove();
                const menu = document.createElement("div");
                menu.className = "mpl-ctx-menu";
                menu.style.cssText = "position:fixed;z-index:10030;background:#1e1f26;border:1px solid #3b3c46;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,0.55);padding:6px;min-width:180px;font-size:13px;color:#e8e8ee;";
                menu.style.left = x + "px";
                menu.style.top = y + "px";

                const mkColorRow = (label, curVal, fallback, onChange, onClear) => {
                    const row = document.createElement("div");
                    row.style.cssText = "display:flex;align-items:center;gap:8px;justify-content:space-between;padding:6px 8px;border-radius:4px;";
                    const lab = document.createElement("span");
                    lab.textContent = label;
                    lab.style.cssText = "color:#c8cad6;";
                    const right = document.createElement("span");
                    right.style.cssText = "display:flex;align-items:center;gap:6px;";
                    const input = document.createElement("input");
                    input.type = "color";
                    input.value = curVal || fallback;
                    input.style.cssText = "width:40px;height:24px;border:1px solid #3b3c46;border-radius:6px;background:#191a20;cursor:pointer;padding:1px;";
                    input.addEventListener("pointerdown", (e)=>e.stopPropagation());
                    input.addEventListener("input", (e) => { onChange(input.value); });
                    const clearBtn = document.createElement("span");
                    clearBtn.textContent = "✕";
                    clearBtn.title = "清除";
                    clearBtn.style.cssText = "cursor:pointer;color:#8b8d9b;font-size:12px;padding:0 3px;";
                    clearBtn.onclick = (ev) => { ev.stopPropagation(); onClear(); };
                    right.appendChild(input);
                    right.appendChild(clearBtn);
                    row.appendChild(lab);
                    row.appendChild(right);
                    return row;
                };


                const mkItem = (label, fn, danger, icon) => {
                    const it = document.createElement("div");
                    it.style.cssText = "padding:8px 10px;border-radius:7px;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s;display:flex;align-items:center;gap:8px;" + (danger ? "color:#ef6b7d;" : "color:#d6d8e0;");
                    it.innerHTML = (icon ? '<span style="display:inline-flex;opacity:.85;">' + mplIcon(icon, 15) + '</span>' : '') + '<span>' + label + '</span>';
                    it.onmouseenter = () => it.style.background = danger ? "rgba(239,107,125,0.14)" : "rgba(108,140,255,0.16)";
                    it.onmouseleave = () => it.style.background = "transparent";
                    it.onclick = (ev) => { ev.stopPropagation(); menu.remove(); fn(); };
                    menu.appendChild(it);
                };
                mkItem("保存为预设组", async () => {
                    const defName = String(folder.name || "预设").trim() || "预设";
                    const oldCat = (MPL_SIDEBAR.assignments && MPL_SIDEBAR.assignments[defName]) || "";
                    const name = await mplAsk("保存为预设组", defName, {
                        message: "保存当前 LORA 组为预设（同名会覆盖更新）" + (oldCat ? "\n当前分类：" + oldCat : ""),
                    });
                    if (!name || !name.trim()) return;
                    const nm = name.trim();
                    const category = (MPL_SIDEBAR.assignments && MPL_SIDEBAR.assignments[nm]) || oldCat || "";
                    const content = { folders: [JSON.parse(JSON.stringify(folder))] };
                    delete content.folders[0]._uid;
                    (content.folders[0].loras || []).forEach(l => delete l._uid);
                    api.fetchApi("/malora/lora/save_preset", {
                        method: "POST", headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ name: nm, content, category }),
                    }).then(r => r.json()).then(res => {
                        if (res && res.status === "error") {
                            void mplAlert("保存预设失败：" + ((res && res.message) || "未知错误"));
                            return;
                        }
                        return mplLoadSidebar(true).then(() => mplRefreshAllSidebars());
                    }).catch(err => void mplAlert("保存预设失败: " + err));
                }, false, 'save');
                mkItem("颜色设置", () => {
                    this.showFolderColorModal(folder, fDiv);
                }, false, 'palette');
                mkItem("重命名", async () => {
                    const newName = await mplAsk("重命名文件夹", folder.name, { message: "输入新的文件夹名称：" });
                    if (newName && newName.trim()) { folder.name = newName.trim(); this.renderEmbeddedList(); this.updateWidget(); }
                }, false, 'edit');
                mkItem("删除文件夹", async () => {
                    if (await mplConfirm("Delete folder?", { danger: true, okText: "删除" })) {
                        if (this._previewTimeout) { clearTimeout(this._previewTimeout); this._previewTimeout = null; }
                        if (this._previewDiv) { this._previewDiv.remove(); this._previewDiv = null; }
                        document.querySelectorAll('.mpl-lora-preview').forEach(p => p.remove());
                        const idx = this.loraData.folders.indexOf(folder);
                        if (idx >= 0) this.loraData.folders.splice(idx, 1);
                        this.renderEmbeddedList();
                        this.updateWidget();
                    }
                }, true, 'trash');

                document.body.appendChild(menu);
                const r = menu.getBoundingClientRect();
                if (r.right > window.innerWidth) menu.style.left = (window.innerWidth - r.width - 6) + "px";
                if (r.bottom > window.innerHeight) menu.style.top = (window.innerHeight - r.height - 6) + "px";

                const closeHandler = (ev) => {
                    if (menu.contains(ev.target)) return;
                    menu.remove();
                    cleanup();
                };
                const cleanup = () => {
                    document.removeEventListener("mousedown", closeHandler, true);
                    document.removeEventListener("pointerdown", closeHandler, true);
                    document.removeEventListener("wheel", closeHandler, true);
                    window.removeEventListener("blur", onBlur);
                    document.removeEventListener("visibilitychange", onVisibility, true);
                };
                // 失焦/切到其它窗口时，菜单直接关闭（而不是只解绑监听导致菜单永远残留）
                const onBlur = () => { if (menu.parentNode) menu.remove(); cleanup(); };
                const onVisibility = () => { if (document.hidden) { if (menu.parentNode) menu.remove(); cleanup(); } };
                setTimeout(() => {
                    document.addEventListener("mousedown", closeHandler, true);
                    document.addEventListener("pointerdown", closeHandler, true);
                    document.addEventListener("wheel", closeHandler, true);
                    window.addEventListener("blur", onBlur);
                    document.addEventListener("visibilitychange", onVisibility, true);
                }, 0);
            };

            // 大图预览（替换旧的 hover 浮动预览，改为点击触发）
            nodeType.prototype.showLoraImagePreview = function(lora) {
                const existing = document.querySelector('.mpl-img-preview-overlay');
                if (existing) existing.remove();
                const overlay = document.createElement("div");
                overlay.className = "mpl-img-preview-overlay";
                overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0.75);z-index:10020;display:flex;align-items:center;justify-content:center;cursor:zoom-out;";
                const img = document.createElement("img");
                // 大图预览需要原分辨率（不加 w），但缓存交给 mplBumpImage 打时间戳：
                // 平时复用浏览器缓存，重新上传预览后才刷新，避免每次打开都重新下载
                img.decoding = "async";
                img.src = api.apiURL(`/malora/lora/image?name=${encodeURIComponent(lora.name)}${mplBustSuffix(lora.name)}`);
                img.style.cssText = "max-width:80vw;max-height:80vh;object-fit:contain;border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,0.8);background:#222;";
                img.onerror = () => { overlay.innerHTML = '<div style="color:#ccc;font-size:16px;">无预览图</div>'; };
                overlay.appendChild(img);
                overlay.onclick = () => overlay.remove();
                document.body.appendChild(overlay);
            };

            nodeType.prototype.addFolder = function() {
                // 获取所有现有文件夹名称
                const existingNames = this.loraData.folders.map(f => f.name);
                
                // 查找所有以"空白文件夹"开头的文件夹，提取编号
                const blankFolderPattern = /^空白文件夹(\d+)$/;
                const blankFolderNumbers = existingNames
                    .map(name => {
                        const match = name.match(blankFolderPattern);
                        return match ? parseInt(match[1], 10) : null;
                    })
                    .filter(num => num !== null)
                    .sort((a, b) => a - b);
                
                // 确定新文件夹的编号
                let newNumber = 1;
                if (blankFolderNumbers.length > 0) {
                    // 找到连续编号中的最大编号
                    let maxNumber = blankFolderNumbers[blankFolderNumbers.length - 1];
                    // 检查是否有缺失的编号（比如有1,2,4，缺失3）
                    for (let i = 1; i <= maxNumber; i++) {
                        if (!blankFolderNumbers.includes(i)) {
                            newNumber = i;
                            break;
                        }
                    }
                    // 如果没有缺失的编号，使用最大编号+1
                    if (newNumber === 1 && blankFolderNumbers.includes(1)) {
                        newNumber = maxNumber + 1;
                    }
                }
                
                // 创建新文件夹名称
                const newFolderName = `空白文件夹${newNumber}`;
                
                // 确保不会重名（双重检查）
                if (!existingNames.includes(newFolderName)) {
                    this.loraData.folders.push({ name: newFolderName, loras: [], collapsed: false });
                    this.renderEmbeddedList();
                    this.updateWidget();
                } else {
                    // 如果意外重名，尝试下一个编号
                    let fallbackNumber = newNumber + 1;
                    while (existingNames.includes(`空白文件夹${fallbackNumber}`)) {
                        fallbackNumber++;
                    }
                    this.loraData.folders.push({ name: `空白文件夹${fallbackNumber}`, loras: [], collapsed: false });
                    this.renderEmbeddedList();
                    this.updateWidget();
                }
            };

            nodeType.prototype.showAddLoraModal = async function(opts) {
                opts = opts || {};
                // 单一窗口：窗口内用「➕ 添加 / 🔁 替换」切换；右键入口带 replaceTarget 时默认进入替换态
                const replaceTarget = opts.replaceTarget || null; // {type, fIdx, lIdx}
                const fromTopbar = opts.fromTopbar === true;
                const targetNodeLabel = String(this.title || this.type || "当前节点");
                try {
                    // 网格卡片图片由 /malora/lora/image?name=...&w= 按需加载，不依赖图片映射表，
                    // 所以这里不再 await loadLoraImageList()，避免打开弹窗被遍历扫描拖慢。
                    
                    // 图片 URL 时间戳只在「上传/爬取新图」时用（MPL_IMG_BUST），这里不再留全局计时变量

                    // 每次打开都实时请求，避免文件重命名后仍显示旧文件名
                    let allFiles = [];
                    let allMtimes = {};
                    {
                        // 30 秒内重开弹窗直接用上次的列表（这一步原来要等 70-90ms），
                        // 超过 30 秒或用户点了「刷新」才重新扫；重命名导致 30 秒内显示旧名可以接受。
                        let cached = null;
                        try { cached = JSON.parse(sessionStorage.getItem("MA_LORA_LIST") || "null"); } catch (e) {}
                        const fresh = cached && Array.isArray(cached.files) && (Date.now() - Number(cached.t || 0)) < 30000;
                        if (fresh) {
                            allFiles = cached.files.slice();
                            allMtimes = cached.mtimes || {};
                        } else {
                            const resp = await api.fetchApi("/malora/lora/list");
                            const data = await resp.json();
                            allFiles = data.files || [];
                            allMtimes = data.mtimes || {};
                            try {
                                nodeType._maListCache = { files: allFiles.slice(), mtimes: allMtimes, t: Date.now() };
                                sessionStorage.setItem("MA_LORA_LIST", JSON.stringify({ files: allFiles, mtimes: allMtimes, t: Date.now() }));
                            } catch (e) {}
                        }
                    }
                    // 保证每个文件都有 mtime 键（缺省 0）
                    allFiles.forEach(f => { if (allMtimes[f] === undefined) allMtimes[f] = 0; });
                    mplSetLoraNameList(allFiles);
                    
                    // 构建文件夹树结构
                    const folderTree = {};
                    const rootFiles = [];
                    allFiles.forEach(file => {
                        const parts = String(file).split(/[/\\]/);
                        if (parts.length === 1) { rootFiles.push(file); return; }
                        let current = folderTree;
                        for (let i = 0; i < parts.length - 1; i++) {
                            const folderName = parts[i];
                            if (!current[folderName]) current[folderName] = { files: [], folders: {} };
                            if (i === parts.length - 2) current[folderName].files.push(file);
                            else {
                                if (!current[folderName].folders) current[folderName].folders = {};
                                current = current[folderName].folders;
                            }
                        }
                    });
                    let currentPath = [];
                    try {
                        const _savedPath = JSON.parse(localStorage.getItem("MA_ADD_LORA_PATH") || "null");
                        if (Array.isArray(_savedPath)) currentPath = _savedPath.slice();
                    } catch (e) {}

                    // ===== 基础模型页（Checkpoint / diffusion_models）=====
                    // 数据不自己扫目录：直接读 LoRA Manager 的 /api/lm/checkpoints/list，
                    // 这样预览图、civitai 信息、基础模型标注天然跟 LoRA Manager 一致。
                    let baseMode = false;
                    let baseLoaded = false;
                    let baseLoading = null;
                    const baseByKey = new Map();   // file_path -> LM 条目
                    let baseTree = {};             // folder 层级
                    let baseRoot = [];             // 根目录下的 file_path
                    let basePath = [];             // 基础模型页自己的路径栈
                    const baseSeg = (item) => String(item && item.folder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
                    const baseNameOf = (key) => {
                        const item = baseByKey.get(key);
                        if (!item) return String(key).split(/[/\\]/).pop();
                        return item.model_name || item.file_name || String(key).split(/[/\\]/).pop();
                    };
                    const baseKeyOf = (item) => item.file_path || (baseSeg(item) + "/" + item.file_name);
                    const addBaseNode = (tree, parts, key) => {
                        if (!parts.length) return;
                        const head = parts[0];
                        tree[head] = tree[head] || { files: [], folders: {} };
                        if (parts.length === 1) tree[head].files.push(key);
                        else addBaseNode(tree[head].folders, parts.slice(1), key);
                    };
                    const buildBaseIndex = (items) => {
                        baseByKey.clear();
                        baseTree = {};
                        baseRoot = [];
                        for (const item of items || []) {
                            if (!item || !item.file_path) continue;
                            const key = baseKeyOf(item);
                            if (baseByKey.has(key)) continue;
                            baseByKey.set(key, item);
                            const folder = baseSeg(item);
                            if (!folder) baseRoot.push(key);
                            else addBaseNode(baseTree, folder.split("/").filter(Boolean), key);
                        }
                    };
                    const loadBaseModels = async (force) => {
                        if (!force && baseLoaded) return;
                        if (baseLoading) return baseLoading;
                        baseLoading = (async () => {
                            try {
                                const resp = await api.fetchApi("/malora/base_models/list" + (force ? "?force=1" : ""));
                                const data = await resp.json();
                                if (data && data.error) throw new Error(data.error);
                                buildBaseIndex((data && data.items) || []);
                                baseLoaded = true;
                            } catch (e) {
                                console.warn("[MA Loader] 基础模型列表读取失败:", e);
                                buildBaseIndex([]);
                            } finally {
                                baseLoading = null;
                            }
                        })();
                        return baseLoading;
                    };
                    // 自建 /malora/base_models/list 直接给预览文件绝对路径（preview_path）；
                    // 兼容旧数据：仍可能拿到 LoRA Manager 那种 /api/lm/previews?path=... 形式
                    const basePreviewPath = (item) => {
                        if (!item) return "";
                        if (item.preview_path) return String(item.preview_path).replace(/\\/g, "/");
                        const url = item.preview_url;
                        if (!url) return "";
                        if (typeof url === "string" && !url.includes("?")) {
                            return url.replace(/\\/g, "/");
                        }
                        try {
                            const q = url.indexOf("?");
                            const params = new URLSearchParams(q >= 0 ? url.slice(q + 1) : "");
                            return params.get("path") || "";
                        } catch (e) {
                            return "";
                        }
                    };

                    let selectedFiles = new Set();
                    let autoAddTag = true;
                    // 待替换目标 + 当前操作模式（右键入口预设为「替换」）
                    let pendingReplace = replaceTarget || null;
                    let actionMode = replaceTarget ? 'replace' : 'add'; // 'add' | 'replace'
                    let sortMode = "name"; // 排序模式：name(按字母) / time(按修改时间)
                    let sortDir = "desc";  // 排序方向：asc(正序) / desc(倒序)
                    try { const _sp = JSON.parse(localStorage.getItem("MA_LORA_SORT")||"null"); if (_sp){ if(_sp.mode) sortMode=_sp.mode; if(_sp.dir) sortDir=_sp.dir; } } catch(e){}
                    const sortPersist = () => { try { localStorage.setItem("MA_LORA_SORT", JSON.stringify({ mode: sortMode, dir: sortDir })); } catch(e){} };
                    
                    const dialog = document.createElement("div");
                    dialog.setAttribute("data-magic-i18n", "manual");
                    // 记住最后一次打开的窗口位置（localStorage），首次打开居中
                    let _dpos = null;
                    try { _dpos = JSON.parse(localStorage.getItem("MA_ADD_LORA_WIN") || "null"); } catch(e) { _dpos = null; }
                    let _dw = 800, _dh = 800, _dl, _dt;
                    if (_dpos && typeof _dpos.w === "number" && typeof _dpos.left === "number") {
                        _dw = _dpos.w; _dh = _dpos.h; _dl = _dpos.left; _dt = _dpos.top;
                    } else {
                        _dw = 800; _dh = 800;
                        _dl = window.innerWidth / 2 - 400;
                        _dt = window.innerHeight / 2 - 400;
                    }
                    _dl = Math.max(0, Math.min(_dl, window.innerWidth - 120));
                    _dt = Math.max(0, Math.min(_dt, window.innerHeight - 80));
                    dialog.style.cssText = `position:fixed;top:${_dt}px;left:${_dl}px;width:${_dw}px;height:${_dh}px;background:#1e1f26;border:1px solid #3b3c46;z-index:9999;display:flex;flex-direction:column;border-radius:14px;box-shadow:0 26px 64px rgba(0,0,0,0.55),0 2px 8px rgba(0,0,0,0.4);font-family: system-ui,-apple-system,"Segoe UI",sans-serif;color:#e8e8ee;overflow:hidden;`;
                    const _saveWinPos = () => {
                        try {
                            const r = dialog.getBoundingClientRect();
                            localStorage.setItem("MA_ADD_LORA_WIN", JSON.stringify({ left: r.left, top: r.top, w: r.width, h: r.height }));
                        } catch(e) {}
                    };
                    dialog.__maSaveWinPos = _saveWinPos;
                    
                    dialog.addEventListener("wheel", (e) => { e.stopPropagation(); }, { passive: false });
                    const stopEvent = (e) => { e.stopPropagation(); };
                    dialog.addEventListener("pointerdown", stopEvent);
                    dialog.addEventListener("pointermove", stopEvent);
                    dialog.addEventListener("pointerup", stopEvent);
                    dialog.addEventListener("mousedown", stopEvent);
                    dialog.addEventListener("keydown", stopEvent);

                    // 标题栏
                    const header = document.createElement("div");
                    header.style.cssText = "padding:12px 16px;border-bottom:1px solid #3b3c46;display:flex;gap:10px;align-items:center;background:linear-gradient(180deg,rgba(255,255,255,0.05),transparent);cursor:move;user-select:none;";
                    
                    const title = document.createElement("div");
                    title.textContent = "添加或替换 LoRA";
                    title.style.cssText = "color:#e8e8ee;font-weight:700;font-size:14.5px;letter-spacing:.01em;white-space:nowrap;flex:1;";
                    
                    header.appendChild(title);
                    dialog.appendChild(header);

                    // 路径导航栏
                    const pathBar = document.createElement("div");
                    pathBar.style.cssText = "padding:9px 16px;border-bottom:1px solid #3b3c46;background:#1e1f26;display:flex;align-items:center;gap:8px;flex-wrap:wrap;";
                    const pathDisplay = document.createElement("div");
                    pathDisplay.style.cssText = "color:#888;font-size:12px;display:flex;gap:4px;align-items:center;flex-wrap:wrap;";
                    const updatePathDisplay = () => {
                        pathDisplay.innerHTML = "";
                        const makeChip = (text, onClick) => {
                            const s = document.createElement("span");
                            s.textContent = text;
                            s.className = "mpl-add-pathchip";
                            s.onclick = onClick;
                            return s;
                        };
                        const go = (depth) => {
                            if (baseMode) basePath = depth === 0 ? [] : basePath.slice(0, depth);
                            else currentPath = depth === 0 ? [] : currentPath.slice(0, depth);
                            renderContent();
                        };
                        pathDisplay.appendChild(makeChip(baseMode ? "🧱 基础模型" : "🏠 根目录", () => go(0)));
                        (baseMode ? basePath : currentPath).forEach((name, index) => {
                            const sep = document.createElement("span");
                            sep.textContent = "›";
                            sep.className = "mpl-add-sep";
                            pathDisplay.appendChild(sep);
                            pathDisplay.appendChild(makeChip(name, () => go(index + 1)));
                        });
                    };

                    // 「基础模型 / LoRA」分段切换：基础模型放在根目录前面（用户要求的位置）
                    const segWrap = document.createElement("div");
                    segWrap.style.cssText = "display:flex;border:1px solid #3b3c46;border-radius:8px;overflow:hidden;flex:0 0 auto;";
                    const mkSegBtn = (text, isBase) => {
                        const b = document.createElement("button");
                        b.type = "button";
                        b.textContent = text;
                        b.style.cssText = "padding:6px 12px;background:transparent;color:#8b8d9b;border:none;cursor:pointer;font-size:12px;font-weight:600;white-space:nowrap;transition:background .13s,color .13s;";
                        b.onclick = async (e) => {
                            e.stopPropagation();
                            if (baseMode === isBase) return;
                            baseMode = isBase;
                            basePath = [];
                            currentPath = [];
                            selectedFiles.clear();
                            syncSeg();
                            updatePathDisplay();
                            applyBaseUi();
                            updateSelectedCount();
                            updateAddBtn();
                            if (baseMode) {
                                renderContent();          // 先显示（可能是空）
                                await loadBaseModels();   // 再拉数据
                                renderContent();
                            } else {
                                renderContent();
                            }
                        };
                        return b;
                    };
                    const baseSegBtn = mkSegBtn("基础模型", true);
                    const loraSegBtn = mkSegBtn("LoRA", false);
                    const syncSeg = () => {
                        baseSegBtn.style.background = baseMode ? "#6c8cff" : "transparent";
                        baseSegBtn.style.color = baseMode ? "#fff" : "#8b8d9b";
                        loraSegBtn.style.background = baseMode ? "transparent" : "#6c8cff";
                        loraSegBtn.style.color = baseMode ? "#8b8d9b" : "#fff";
                    };
                    // 基础模型已拆成独立页面（顶栏 M 菜单进入），这里只保留 LoRA；
                    // 分段控件不再挂载，baseMode 恒为 false
                    syncSeg();
                    pathBar.appendChild(pathDisplay);
                    dialog.appendChild(pathBar);

                    // 搜索和工具栏
                    const toolbar = document.createElement("div");
                    toolbar.style.cssText = "padding:10px 16px;border-bottom:1px solid #3b3c46;background:#1e1f26;display:flex;gap:10px;align-items:center;flex-wrap:wrap;";
                    
                    // 搜索框（缩小）
                    const search = document.createElement("input");
                    search.placeholder = "🔍 搜索当前文件夹（含子文件夹）...";
                    search.style.cssText = "flex:1;min-width:180px;max-width:420px;padding:8px 11px;background:#191a20;color:#e8e8ee;border:1px solid #3b3c46;border-radius:8px;outline:none;font-size:12.5px;transition:border-color .13s,box-shadow .13s;";
                    search.addEventListener("keydown", (e) => { e.stopPropagation(); });
                    search.addEventListener("pointerdown", (e) => { e.stopPropagation(); });
                    
                    // 排序方式选择（按字母 / 按加入时间）
                    const sortContainer = document.createElement("div");
                    sortContainer.style.cssText = "display:flex;align-items:center;gap:6px;";
                    const sortLabel = document.createElement("span");
                    sortLabel.textContent = "排序:";
                    sortLabel.style.cssText = "color:#8b8d9b;font-size:12px;";
                    const sortSelect = document.createElement("select");
                    sortSelect.style.cssText = "padding:8px 10px;background:#191a20;color:#e8e8ee;border:1px solid #3b3c46;border-radius:8px;outline:none;font-size:12px;cursor:pointer;";
                    sortSelect.innerHTML = '<option value="name">按字母</option><option value="time">按修改时间</option>';
                    sortSelect.value = sortMode;
                    const sortDirBtn = document.createElement("button");
                    sortDirBtn.type = "button";
                    sortDirBtn.style.cssText = "padding:8px 10px;background:#191a20;color:#e8e8ee;border:1px solid #3b3c46;border-radius:8px;cursor:pointer;font-size:12px;min-width:70px;transition:border-color .13s;";
                    const _syncSortDirBtn = () => {
                        sortDirBtn.textContent = sortDir === "desc" ? "↓ 倒序" : "↑ 正序";
                    };
                    _syncSortDirBtn();
                    sortDirBtn.onmouseenter = () => { sortDirBtn.style.borderColor = "rgba(108,140,255,0.5)"; };
                    sortDirBtn.onmouseleave = () => { sortDirBtn.style.borderColor = "#3b3c46"; };
                    sortDirBtn.onclick = (e) => {
                        e.stopPropagation();
                        sortDir = (sortDir === "asc") ? "desc" : "asc";
                        sortPersist();
                        _syncSortDirBtn();
                        renderContent();
                    };
                    sortSelect.onchange = () => { sortMode = sortSelect.value; sortPersist(); renderContent(); };
                    sortContainer.appendChild(sortLabel);
                    sortContainer.appendChild(sortSelect);
                    sortContainer.appendChild(sortDirBtn);
                    toolbar.appendChild(sortContainer);

                    // ===== 合并窗口：添加 / 替换 模式切换 =====
                    const modeWrap = document.createElement("div");
                    modeWrap.style.cssText = "display:flex;align-items:center;gap:6px;";
                    const mkModeBtn = (icon, text) => {
                        const b = document.createElement("button");
                        b.type = "button";
                        b.innerHTML = mplIcon(icon, 14) + '<span style="margin-left:5px;">' + text + '</span>';
                        b.style.cssText = "padding:8px 12px;background:transparent;color:#8b8d9b;border:1px solid #3b3c46;border-radius:8px;cursor:pointer;font-size:12px;font-weight:600;white-space:nowrap;transition:all .13s;display:inline-flex;align-items:center;";
                        return b;
                    };
                    const addModeBtn = mkModeBtn("plus", "添加");
                    const replaceModeBtn = mkModeBtn("refresh", "替换");
                    modeWrap.appendChild(addModeBtn);
                    modeWrap.appendChild(replaceModeBtn);
                    toolbar.appendChild(modeWrap);

                    // 替换目标下拉：列出当前节点里已加载的全部 LoRA
                    const replaceTargetWrap = document.createElement("div");
                    replaceTargetWrap.style.cssText = "display:none;align-items:center;gap:6px;";
                    const replaceTargetLabel = document.createElement("span");
                    replaceTargetLabel.textContent = "替换目标:";
                    replaceTargetLabel.style.cssText = "color:#8b8d9b;font-size:12px;white-space:nowrap;";
                    const replaceTargetSelect = document.createElement("select");
                    replaceTargetSelect.style.cssText = "padding:8px 10px;background:#191a20;color:#e8e8ee;border:1px solid #3b3c46;border-radius:8px;outline:none;font-size:12px;cursor:pointer;max-width:260px;";
                    const collectReplaceTargets = () => {
                        const out = [];
                        (this.loraData.loras || []).forEach((l, lIdx) => {
                            out.push({ label: l.name || `(未命名 ${lIdx})`, target: { type: 'root', lIdx } });
                        });
                        (this.loraData.folders || []).forEach((f, fIdx) => {
                            (f.loras || []).forEach((l, lIdx) => {
                                out.push({ label: (f.name ? f.name + " / " : "") + (l.name || `(未命名 ${lIdx})`), target: { type: 'folder', fIdx, lIdx } });
                            });
                        });
                        return out;
                    };
                    const replaceTargets = collectReplaceTargets();
                    replaceTargetSelect.innerHTML = "";
                    if (!replaceTargets.length) {
                        const op = document.createElement("option");
                        op.value = ""; op.textContent = "（节点内暂无 LoRA）";
                        replaceTargetSelect.appendChild(op);
                    } else {
                        replaceTargets.forEach((t, i) => {
                            const op = document.createElement("option");
                            op.value = String(i);
                            op.textContent = t.label;
                            replaceTargetSelect.appendChild(op);
                        });
                        // 右键带入的替换目标 -> 预选
                        if (pendingReplace) {
                            const idx = replaceTargets.findIndex(t =>
                                t.target.type === pendingReplace.type &&
                                t.target.lIdx === pendingReplace.lIdx &&
                                (t.target.fIdx == null || t.target.fIdx === pendingReplace.fIdx));
                            if (idx >= 0) replaceTargetSelect.value = String(idx);
                        }
                    }
                    replaceTargetWrap.appendChild(replaceTargetLabel);
                    replaceTargetWrap.appendChild(replaceTargetSelect);
                    toolbar.appendChild(replaceTargetWrap);

                    const addTargetWrap = document.createElement("div");
                    addTargetWrap.style.cssText = "display:flex;align-items:center;gap:6px;";
                    const addTargetLabel = document.createElement("span");
                    addTargetLabel.textContent = "加入位置:";
                    addTargetLabel.style.cssText = "color:#8b8d9b;font-size:12px;white-space:nowrap;";
                    const addTargetSelect = document.createElement("select");
                    addTargetSelect.style.cssText = "padding:8px 10px;background:#191a20;color:#e8e8ee;border:1px solid #3b3c46;border-radius:8px;outline:none;font-size:12px;cursor:pointer;max-width:250px;";
                    addTargetSelect.title = "添加 LoRA 时归入的节点组或预设组";
                    const buildAddTargetOptions = () => {
                        const prev = addTargetSelect.value;
                        addTargetSelect.innerHTML = "";
                        const mkOpt = (v, t) => {
                            const o = document.createElement("option");
                            o.value = v; o.textContent = t; addTargetSelect.appendChild(o);
                        };
                        mkOpt("root", `📂 ${targetNodeLabel}（不分组）`);
                        (this.loraData.folders || []).forEach((f, i) => {
                            mkOpt("f:" + i, "📁 " + (f.name || ("组 " + (i + 1))) + "（本节点）");
                        });
                        Object.keys(MPL_SIDEBAR.presets || {}).forEach(n => {
                            const cat = (MPL_SIDEBAR.assignments && MPL_SIDEBAR.assignments[n]) || "";
                            mkOpt("p:" + n, "⭐ " + n + (cat ? "（" + cat + "）" : "（预设组）"));
                        });
                        try {
                            const saved = localStorage.getItem("MA_ADD_TARGET") || "root";
                            if ([...addTargetSelect.options].some(o => o.value === saved)) addTargetSelect.value = saved;
                            else if (prev && [...addTargetSelect.options].some(o => o.value === prev)) addTargetSelect.value = prev;
                        } catch (e) {}
                    };
                    buildAddTargetOptions();
                    addTargetSelect.onchange = () => { try { localStorage.setItem("MA_ADD_TARGET", addTargetSelect.value); } catch (e) {} };
                    const jumpToNodeBtn = document.createElement("button");
                    jumpToNodeBtn.type = "button";
                    jumpToNodeBtn.innerHTML = mplIcon("target", 14) + '<span style="margin-left:5px;">定位</span>';
                    jumpToNodeBtn.title = fromTopbar ? `跳转到节点：${targetNodeLabel}` : "仅从顶部 MA 按钮打开时可用";
                    jumpToNodeBtn.disabled = !fromTopbar;
                    jumpToNodeBtn.style.cssText = "height:32px;display:inline-flex;align-items:center;justify-content:center;padding:0 10px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;flex:0 0 auto;transition:background .15s,border-color .15s,color .15s;" +
                        (fromTopbar
                            ? "background:rgba(108,140,255,0.16);border:1px solid rgba(108,140,255,0.5);color:#cfd8ff;"
                            : "background:#272932;border:1px solid #3b3d49;color:#8b93a8;opacity:.4;cursor:default;");
                    jumpToNodeBtn.onmouseenter = () => {
                        if (!fromTopbar) return;
                        jumpToNodeBtn.style.background = "rgba(108,140,255,0.26)";
                        jumpToNodeBtn.style.borderColor = "rgba(108,140,255,0.75)";
                    };
                    jumpToNodeBtn.onmouseleave = () => {
                        if (!fromTopbar) return;
                        jumpToNodeBtn.style.background = "rgba(108,140,255,0.16)";
                        jumpToNodeBtn.style.borderColor = "rgba(108,140,255,0.5)";
                    };
                    jumpToNodeBtn.onclick = (e) => {
                        e.stopPropagation();
                        if (!fromTopbar) return;
                        try {
                            app.canvas?.centerOnNode?.(this);
                            app.canvas?.selectNode?.(this);
                            app.canvas?.setDirty?.(true, true);
                        } catch (err) {}
                    };
                    addTargetWrap.appendChild(addTargetLabel);
                    addTargetWrap.appendChild(addTargetSelect);
                    addTargetWrap.appendChild(jumpToNodeBtn);
                    toolbar.appendChild(addTargetWrap);

                    const resolveAddTarget = () => {
                        const val = addTargetSelect.value || "root";
                        if (val === "root") return this.loraData.loras;
                        if (val.indexOf("f:") === 0) {
                            const idx = parseInt(val.slice(2), 10);
                            let f = (this.loraData.folders || [])[idx];
                            if (!f) { f = { name: "新组", loras: [] }; this.loraData.folders.push(f); }
                            return (f.loras = f.loras || []);
                        }
                        if (val.indexOf("p:") === 0) {
                            const pname = val.slice(2);
                            let f = (this.loraData.folders || []).find(x => x && x.name === pname);
                            if (!f) {
                                let base = [];
                                try {
                                    const pfs = mplPresetFolders(MPL_SIDEBAR.presets[pname]);
                                    const src = pfs.find(x => x.name === pname) || pfs[0];
                                    if (src) base = (src.loras || []).map(l => mplDecorateNewLora(JSON.parse(JSON.stringify(l))));
                                } catch (e) {}
                                f = { name: pname, loras: base };
                                (this.loraData.folders = this.loraData.folders || []).push(f);
                            }
                            return (f.loras = f.loras || []);
                        }
                        return this.loraData.loras;
                    };

                    // 排序辅助：对文件名/文件夹名数组按当前 sortMode + sortDir 排序
                    const mplSortList = (arr) => {
                        const copy = arr.slice();
                        const dir = (sortDir === "asc") ? 1 : -1;
                        if (sortMode === "time") {
                            // 按文件实际修改时间（mtime）；无 mtime（如文件夹）排到末尾
                            copy.sort((a, b) => {
                                const ma = allMtimes[a] || 0;
                                const mb = allMtimes[b] || 0;
                                if (ma !== mb) return (ma - mb) * dir;
                                return String(a).localeCompare(String(b), "zh");
                            });
                        } else {
                            copy.sort((a, b) => String(a).localeCompare(String(b), "zh") * dir);
                        }
                        return copy;
                    };

                    // “自动添加已获取的触发词”默认永久开启（控件已移除）
                    autoAddTag = true;
                    toolbar.appendChild(search);

                    // 刷新：重新扫描 LoRA 目录（本地新拷贝进来的文件无需重开窗口）
                    const refreshBtn = document.createElement("button");
                    refreshBtn.type = "button";
                    refreshBtn.innerHTML = mplIcon("refresh", 14) + '<span style="margin-left:5px;">刷新</span>';
                    refreshBtn.title = "重新扫描 LoRA 目录，显示新加入的本地文件";
                    refreshBtn.style.cssText = "padding:8px 12px;background:#191a20;color:#c8cad6;border:1px solid #3b3c46;border-radius:8px;cursor:pointer;font-size:12px;white-space:nowrap;transition:all .13s;display:inline-flex;align-items:center;";
                    refreshBtn.onmouseenter = () => { if (!refreshBtn.disabled) refreshBtn.style.borderColor = "rgba(108,140,255,0.5)"; };
                    refreshBtn.onmouseleave = () => { refreshBtn.style.borderColor = "#3b3c46"; };
                    refreshBtn.onclick = async (e) => {
                        e.stopPropagation();
                        if (refreshBtn.disabled) return;
                        refreshBtn.disabled = true;
                        const label = refreshBtn.querySelector("span");
                        if (label) label.textContent = "扫描中…";
                        try { await refreshFileList(); }
                        finally {
                            refreshBtn.disabled = false;
                            if (label) label.textContent = "刷新";
                        }
                    };
                    toolbar.appendChild(refreshBtn);
                    dialog.appendChild(toolbar);
                    
                    // 内容区域
                    const content = document.createElement("div");
                    content.className = "mpl-add-scroll";
                    content.style.cssText = "flex:1;overflow-y:auto;padding:12px;background:#1e1f26;display:grid;grid-template-columns:repeat(auto-fill, minmax(112px, 1fr));grid-auto-rows:150px;gap:10px;align-content:start;overscroll-behavior: contain;";
                    dialog.appendChild(content);
                    // 滚到接近底部再建下一批卡片（首屏只建 30 张，切目录才快）
                    content.addEventListener("scroll", () => {
                        if (!_cardLoader) return;
                        if (content.scrollTop + content.clientHeight >= content.scrollHeight - 320) {
                            const fn = _cardLoader;
                            _cardLoader = null;
                            fn();
                        }
                    }, { passive: true });

                    // 视口懒加载（和画廊侧同思路）：滚动区里 149 张卡片一次性建出来没问题，
                    // 但只给「快滚进视野」的那些发缩略图请求，首屏那 20 多张才排在第一批。
                    let _thumbObserver = null;
                    const thumbObserver = () => {
                        if (_thumbObserver) return _thumbObserver;
                        _thumbObserver = new IntersectionObserver((entries) => {
                            let queued = false;
                            for (const entry of entries) {
                                if (!entry.isIntersecting) continue;
                                const el = entry.target;
                                _thumbObserver.unobserve(el);
                                // URL 模式的卡（LoRA / 基础模型）：进了视口才挂 src，
                                // 否则一开窗 100 多张图同时排队，首屏反而被后面那批挤慢。
                                const urlItem = el.__lywUrlThumb;
                                if (urlItem) {
                                    delete el.__lywUrlThumb;
                                    urlItem.img.src = urlItem.url;
                                    continue;
                                }
                                const item = el.__lywThumbItem;
                                if (!item) continue;
                                mplQueueThumb(item);
                                queued = true;
                            }
                            if (queued) mplFlushThumbQueue();
                        }, { root: content, rootMargin: "240px 0px" });
                        return _thumbObserver;
                    };
                    
                    // 底部状态栏
                    const footer = document.createElement("div");
                    footer.style.cssText = "padding:10px 16px;border-top:1px solid #3b3c46;background:#1e1f26;display:flex;align-items:center;justify-content:space-between;";
                    
                    const selectedCount = document.createElement("div");
                    selectedCount.style.cssText = "color:#8b8d9b;font-size:12.5px;";
                    selectedCount.textContent = "已选择 0 个 LoRA";
                    
                    const footerButtons = document.createElement("div");
                    footerButtons.style.cssText = "display:flex;gap:8px;align-items:center;";
                    
                    const addBtn = document.createElement("button");
                    addBtn.textContent = "添加选中 LoRA";
                    addBtn.style.cssText = "padding:8px 16px;background:#6c8cff;border:none;color:#fff;border-radius:8px;cursor:pointer;font-size:12.5px;font-weight:600;box-shadow:0 2px 10px rgba(108,140,255,0.3);transition:background .13s;";
                    addBtn.onmouseenter = () => { if (baseMode) return; addBtn.style.background = "#8098ff"; };
                    addBtn.onmouseleave = () => { if (baseMode) return; addBtn.style.background = "#6c8cff"; };

                    // 基础模型页：没有「添加/替换」概念，把模式切换与目标节点选择都收起来，
                    // 底部主按钮禁掉（用户要求先不点亮）
                    const applyBaseUi = () => {
                        // 顶栏入口在没有 MA 节点时也能打开本页（临时实例，不入图）：
                        // 这时点按钮 = 先把节点放进画布，所以按钮照常可点
                        const ephemeral = this.__mplEphemeral === true;
                        modeWrap.style.display = (baseMode || ephemeral) ? "none" : "flex";
                        addTargetWrap.style.display = (baseMode || ephemeral) ? "none" : "flex";
                        if (baseMode) {
                            replaceTargetWrap.style.display = "none";
                            addBtn.textContent = "基础模型不能添加";
                            addBtn.disabled = true;
                            addBtn.style.background = "#3a3c46";
                            addBtn.style.boxShadow = "none";
                            addBtn.style.cursor = "default";
                            addBtn.style.color = "#8b8d9b";
                        } else if (ephemeral) {
                            // 画布上没有加载器：这个按钮就是「新建一个 MA 加载器」
                            replaceTargetWrap.style.display = "none";
                            addBtn.textContent = "添加 MA 加载器到画布";
                            addBtn.disabled = false;
                            addBtn.style.background = "#6c8cff";
                            addBtn.style.boxShadow = "0 2px 10px rgba(108,140,255,0.3)";
                            addBtn.style.cursor = "pointer";
                            addBtn.style.color = "#fff";
                        } else {
                            addBtn.textContent = "添加选中 LoRA";
                            addBtn.disabled = false;
                            addBtn.style.boxShadow = "0 2px 10px rgba(108,140,255,0.3)";
                            addBtn.style.cursor = "pointer";
                            addBtn.style.color = "#fff";
                            applyModeVisuals();
                        }
                    };
                    
                    const closeBtn = document.createElement("button");
                    closeBtn.textContent = "关闭";
                    closeBtn.style.cssText = "padding:8px 14px;background:transparent;border:1px solid #3b3c46;color:#8b8d9b;border-radius:8px;cursor:pointer;font-size:12.5px;transition:all .13s;";
                    closeBtn.onmouseenter = () => { closeBtn.style.background = "#2a2b34"; closeBtn.style.color = "#e8e8ee"; };
                    closeBtn.onmouseleave = () => { closeBtn.style.background = "transparent"; closeBtn.style.color = "#8b8d9b"; };
                    
                    const applyModeVisuals = () => {
                        const isRep = actionMode === "replace";
                        addModeBtn.style.background = isRep ? "transparent" : "#6c8cff";
                        addModeBtn.style.color = isRep ? "#8b8d9b" : "#fff";
                        addModeBtn.style.borderColor = isRep ? "#3b3c46" : "#6c8cff";
                        replaceModeBtn.style.background = isRep ? "#6c8cff" : "transparent";
                        replaceModeBtn.style.color = isRep ? "#fff" : "#8b8d9b";
                        replaceModeBtn.style.borderColor = isRep ? "#6c8cff" : "#3b3c46";
                        replaceTargetWrap.style.display = isRep ? "flex" : "none";
                    };
                    const updateAddBtn = () => {
                        if (baseMode) { addBtn.textContent = "基础模型不能添加"; return; }
                        if (this.__mplEphemeral === true) { addBtn.textContent = "添加 MA 加载器到画布"; return; }
                        if (actionMode === "replace" && pendingReplace) {
                            addBtn.textContent = selectedFiles.size > 0 ? "确认替换 LoRA" : "选择要替换成的 LoRA";
                        } else if (actionMode === "replace") {
                            addBtn.textContent = "请先在上方选替换目标";
                        } else {
                            addBtn.textContent = "添加选中 LoRA";
                        }
                    };
                    addModeBtn.onclick = (e) => {
                        e.stopPropagation();
                        actionMode = "add";
                        applyModeVisuals(); updateAddBtn();
                    };
                    replaceModeBtn.onclick = (e) => {
                        e.stopPropagation();
                        actionMode = "replace";
                        if (!pendingReplace && replaceTargets.length) {
                            const i = parseInt(replaceTargetSelect.value, 10) || 0;
                            pendingReplace = replaceTargets[i] ? replaceTargets[i].target : null;
                        }
                        applyModeVisuals(); updateAddBtn();
                    };
                    replaceTargetSelect.onchange = () => {
                        const i = parseInt(replaceTargetSelect.value, 10);
                        pendingReplace = replaceTargets[i] ? replaceTargets[i].target : null;
                        if (actionMode !== "replace") { actionMode = "replace"; applyModeVisuals(); }
                        updateAddBtn();
                    };
                    applyModeVisuals();
                    updateAddBtn();
                    footerButtons.appendChild(addBtn);
                    footerButtons.appendChild(closeBtn);
                    footer.appendChild(selectedCount);
                    footer.appendChild(footerButtons);
                    dialog.appendChild(footer);
                    
                    // 创建Lora卡片
                    const createLoraCard = (f) => {
                            const card = document.createElement("div");
                            const isSelected = selectedFiles.has(f);
                            card.style.cssText = `
                                width:100%;
                                height:100%;
                                background:${isSelected ? 'rgba(108,140,255,0.16)' : '#2a2b34'};
                                border-radius:9px;
                                overflow:hidden;
                                cursor:pointer;
                                border:${isSelected ? '2px solid #6c8cff' : '1px solid #3b3c46'};
                                transition:border-color .13s ease, box-shadow .13s ease, background-color .13s ease, opacity .12s ease;
                                opacity:0;
                                position:relative;
                                display:flex;
                                flex-direction:column;
                                box-shadow:${isSelected ? '0 0 0 2px rgba(108,140,255,0.25), 0 4px 14px rgba(108,140,255,0.28)' : 'none'};
                            `;
                            card.title = f;
                            card.dataset.selected = isSelected;
                        
                        // 点击卡片切换选中状态
                        card.onclick = (e) => {
                            e.stopPropagation();
                            const wasSelected = selectedFiles.has(f);
                            if (wasSelected) {
                                selectedFiles.delete(f);
                            } else {
                                selectedFiles.add(f);
                            }
                            // 更新卡片样式
                            const nowSelected = selectedFiles.has(f);
                            card.dataset.selected = nowSelected;
                            card.style.background = nowSelected ? 'rgba(108,140,255,0.16)' : '#2a2b34';
                            card.style.border = nowSelected ? '2px solid #6c8cff' : '1px solid #3b3c46';
                            card.style.boxShadow = nowSelected ? '0 0 0 2px rgba(108,140,255,0.25), 0 4px 14px rgba(108,140,255,0.28)' : 'none';
                            updateSelectedCount();
                            updateAddBtn();
                        };
                        
                        // 右键：爬取信息（已选中多个时批量）/ 打开 Civitai / 编辑信息
                        card.oncontextmenu = (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const targets = selectedFiles.has(f) && selectedFiles.size
                                ? Array.from(selectedFiles)
                                : [f];
                            this.showAddLoraCardContextMenu(f, e.clientX, e.clientY, targets);
                        };

                        card.onmouseover = () => { 
                            if (!selectedFiles.has(f)) {
                                card.style.borderColor = "rgba(108,140,255,0.55)"; 
                                card.style.boxShadow = "0 0 0 2px rgba(108,140,255,0.18)"; 
                            } else {
                                card.style.boxShadow = "0 0 0 2px rgba(108,140,255,0.3), 0 4px 16px rgba(108,140,255,0.35)";
                            }
                        };
                        card.onmouseout = () => { 
                            const isSelected = selectedFiles.has(f);
                            card.style.borderColor = isSelected ? "#6c8cff" : "#3b3c46"; 
                            card.style.boxShadow = isSelected ? "0 0 0 2px rgba(108,140,255,0.25), 0 4px 14px rgba(108,140,255,0.28)" : "none"; 
                        };
                            
                            const imgBox = document.createElement("div");
                            imgBox.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;background:#111;z-index:0;";
                            
                            const img = document.createElement("img");
                            img.style.cssText = "width:100%;height:100%;object-fit:cover;opacity:0;transition:none;display:block;";
                            img.decoding = "async";
                            // 卡片先透明占位，等封面解码好和卡片一起现身。宁可晚 30ms，
                            // 也不让用户看到「黑块 → 图」的闪一下；图在缓存里时这就是同一帧，等价同步。
                            const reveal = () => { img.style.opacity = "1"; card.style.opacity = "1"; };
                        // 内存命中时不建转圈：卡片还没露面，转圈只会白费一层动画
                        const thumbKey = mplThumbKey(f, MPL_THUMB_WIDTH);
                        const hasMem = MPL_THUMB_MEM.has(thumbKey);
                        const cachedThumb = hasMem ? MPL_THUMB_MEM.get(thumbKey) : undefined;
                        img.onload = reveal;
                        img.onerror = () => {
                            img.style.display = "none";
                            if (!imgBox.querySelector(".mpl-noimg")) {
                                const fallback = document.createElement("div");
                                fallback.className = "mpl-noimg";
                                fallback.innerHTML = "No Image";
                                fallback.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;background:#252525;";
                                imgBox.appendChild(fallback);
                            }
                            card.style.opacity = "1";
                        };
                        if (cachedThumb) {
                            img.src = cachedThumb;   // 命中内存：0 请求
                        } else if (hasMem) {
                            // 已知没有预览图（上次请求返回 null）：直接给 No Image，别再等
                            img.style.display = "none";
                            const fallback = document.createElement("div");
                            fallback.className = "mpl-noimg";
                            fallback.innerHTML = "No Image";
                            fallback.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;background:#252525;";
                            imgBox.appendChild(fallback);
                        } else {
                            // 直接挂 URL（浏览器 3 天缓存）：不等 IntersectionObserver，那要多等一帧以上
                            img.fetchPriority = "high";
                            img.src = api.apiURL(`/malora/lora/image?name=${encodeURIComponent(f)}&w=${MPL_THUMB_WIDTH}${mplBustSuffix(f)}`);
                        }
                        imgBox.appendChild(img);
                        if (img.complete && img.naturalWidth > 0) reveal();
                        else if (hasMem) card.style.opacity = "1";
                        // 兜底：图迟迟不来（后端在现生成）也别让卡片永远隐身
                        else setTimeout(() => { card.style.opacity = "1"; }, 400);
                            
                            const nameBox = document.createElement("div");
                            // 名称条：原本带 backdrop-filter:blur(2px)，属于平移时最贵的 CSS，
                            // 改为略深的纯色底（可读性不变）
                            nameBox.style.cssText = "position:absolute;bottom:0;left:0;width:100%;padding:4px 6px;font-size:11px;color:#eee;background:rgba(0,0,0,0.82);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box;z-index:1;text-align:center;";
                        nameBox.textContent = f.split(/[/\\]/).pop().replace(/\.(safetensors|pt|ckpt)$/, "");

                        // 编辑按钮已移到右键菜单（卡片上不再显示编辑按钮）
                        card.appendChild(imgBox);
                        card.appendChild(nameBox);
                        return card;
                    };

                    // ===== 基础模型卡片 =====
                    // 结构跟 LoRA 卡片一致（同一套网格/懒加载），但没有权重、没有触发词，
                    // 也不能「加进节点」；点卡片只是看信息（和 LoRA Manager 里的字段一致）。
                    const baseInfoModal = (item) => {
                        const overlay = document.createElement("div");
                        overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:100000;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;";
                        overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
                        const box = document.createElement("div");
                        box.style.cssText = "width:760px;max-width:100%;max-height:100%;background:#1e1f26;border:1px solid #3b3c46;border-radius:12px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 24px 60px rgba(0,0,0,.55);";
                        const head = document.createElement("div");
                        head.style.cssText = "padding:12px 16px;border-bottom:1px solid #3b3c46;display:flex;align-items:center;gap:10px;";
                        const titleEl = document.createElement("div");
                        titleEl.textContent = item.model_name || item.file_name || "基础模型";
                        titleEl.style.cssText = "flex:1;color:#e8e8ee;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
                        const closeX = document.createElement("button");
                        closeX.type = "button";
                        closeX.innerHTML = mplIcon("close", 16);
                        closeX.style.cssText = "background:transparent;border:none;color:#8b8d9b;cursor:pointer;padding:4px;display:flex;";
                        closeX.onclick = () => overlay.remove();
                        head.appendChild(titleEl);
                        head.appendChild(closeX);

                        const body = document.createElement("div");
                        body.style.cssText = "display:flex;gap:16px;padding:16px;overflow:auto;";
                        const imgWrap = document.createElement("div");
                        imgWrap.style.cssText = "flex:0 0 240px;height:240px;background:#111;border-radius:10px;overflow:hidden;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;";
                        imgWrap.textContent = "No Image";
                        const previewPath = basePreviewPath(item);
                        const tk = previewPath ? mplThumbKey(previewPath, 300) : "";
                        const cached = tk && MPL_THUMB_MEM.has(tk) ? MPL_THUMB_MEM.get(tk) : undefined;
                        if (cached) {
                            const im = document.createElement("img");
                            im.src = cached;
                            im.style.cssText = "width:100%;height:100%;object-fit:cover;";
                            imgWrap.textContent = "";
                            imgWrap.appendChild(im);
                        } else if (previewPath) {
                            mplLoadThumbs([previewPath], 300, "base").then(() => {
                                const d = MPL_THUMB_MEM.get(tk);
                                if (!d) return;
                                const im = document.createElement("img");
                                im.src = d;
                                im.style.cssText = "width:100%;height:100%;object-fit:cover;";
                                imgWrap.textContent = "";
                                imgWrap.appendChild(im);
                            });
                        }

                        const fields = document.createElement("div");
                        fields.style.cssText = "flex:1;min-width:0;display:flex;flex-direction:column;gap:9px;font-size:12.5px;color:#cfd3de;";
                        const row = (label, value) => {
                            if (value === undefined || value === null || value === "") return;
                            const r = document.createElement("div");
                            r.style.cssText = "display:flex;gap:10px;";
                            const l = document.createElement("span");
                            l.textContent = label;
                            l.style.cssText = "flex:0 0 76px;color:#8b8d9b;";
                            const v = document.createElement("span");
                            v.textContent = String(value);
                            v.style.cssText = "flex:1;min-width:0;word-break:break-all;";
                            r.appendChild(l);
                            r.appendChild(v);
                            fields.appendChild(r);
                        };
                        row("文件名", item.file_name);
                        row("位置", item.folder || "(根目录)");
                        row("类型", item.sub_type === "checkpoint" ? "Checkpoint" : (item.sub_type === "diffusion_model" ? "Diffusion Model" : (item.sub_type || "")));
                        row("基础模型", item.base_model);
                        if (item.file_size) row("大小", (Number(item.file_size) / (1024 ** 3)).toFixed(2) + " GB");
                        if (Array.isArray(item.tags) && item.tags.length) row("标签", item.tags.join(", "));
                        if (item.notes) row("备注", item.notes);
                        if (item.civitai_name) row("Civitai", item.civitai_name);
                        else if (item.civitai && (item.civitai.name || item.civitai.model_name)) row("Civitai", item.civitai.name || item.civitai.model_name);
                        if (item.from_civitai) row("信息来源", "Civitai（sidecar 已写入）");
                        row("路径", item.file_path);

                        const note = document.createElement("div");
                        note.textContent = "基础模型没有触发词，也不提供“添加到节点”。";
                        note.style.cssText = "margin-top:4px;color:#6f7482;font-size:11.5px;";

                        body.appendChild(imgWrap);
                        body.appendChild(fields);
                        fields.appendChild(note);
                        box.appendChild(head);
                        box.appendChild(body);
                        overlay.appendChild(box);
                        document.body.appendChild(overlay);
                    };

                    const createBaseCard = (key) => {
                        const item = baseByKey.get(key);
                        if (!item) return null;
                        const card = document.createElement("div");
                        card.style.cssText = "position:relative;border-radius:9px;overflow:hidden;background:#252730;border:1px solid #3b3c46;cursor:pointer;transition:border-color .13s,box-shadow .13s,opacity .12s;opacity:0;";
                        const imgBox = document.createElement("div");
                        imgBox.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;background:#111;z-index:0;";
                        const img = document.createElement("img");
                        img.style.cssText = "width:100%;height:100%;object-fit:cover;opacity:0;transition:none;display:block;";
                        img.decoding = "async";

                        const previewPath = basePreviewPath(item);
                        const showNoImage = () => {
                            img.style.display = "none";
                            if (!imgBox.querySelector(".mpl-noimg")) {
                                const fb = document.createElement("div");
                                fb.className = "mpl-noimg";
                                fb.innerHTML = "No Image";
                                fb.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#444;font-size:12px;background:#252525;";
                                imgBox.appendChild(fb);
                            }
                            card.style.opacity = "1";
                        };
                        // 和 LoRA 卡片一致：封面解码好再连卡片一起出现，中间不露黑块
                        img.onload = () => { img.style.opacity = "1"; card.style.opacity = "1"; };
                        img.onerror = showNoImage;

                        if (!previewPath) {
                            showNoImage();
                        } else {
                            img.fetchPriority = "high";
                            img.src = api.apiURL(`/malora/base_models/image?path=${encodeURIComponent(previewPath)}&w=${MPL_THUMB_WIDTH}`);
                            if (img.complete && img.naturalWidth > 0) img.onload();
                            else setTimeout(() => { card.style.opacity = "1"; }, 400);
                        }

                        // 类型角标（ckpt / dm），跟 LoRA Manager 的分类一致
                        const badge = document.createElement("div");
                        const isCkpt = item.sub_type === "checkpoint";
                        badge.textContent = isCkpt ? "CKPT" : "DM";
                        badge.style.cssText = "position:absolute;top:6px;left:6px;z-index:2;padding:1px 5px;border-radius:5px;font-size:9.5px;font-weight:700;letter-spacing:.4px;background:" +
                            (isCkpt ? "rgba(255,160,80,.85)" : "rgba(108,140,255,.85)") + ";color:#14151a;";

                        const nameBox = document.createElement("div");
                        nameBox.style.cssText = "position:absolute;bottom:0;left:0;width:100%;padding:4px 6px;font-size:11px;color:#eee;background:rgba(0,0,0,0.82);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box;z-index:1;text-align:center;";
                        nameBox.textContent = item.model_name || item.file_name || "";
                        nameBox.title = (item.model_name || "") + (item.base_model ? "  ·  " + item.base_model : "");

                        card.onmouseenter = () => { card.style.borderColor = "rgba(108,140,255,0.55)"; card.style.boxShadow = "0 0 0 2px rgba(108,140,255,0.18)"; };
                        card.onmouseleave = () => { card.style.borderColor = "#3b3c46"; card.style.boxShadow = "none"; };
                        card.onclick = () => baseInfoModal(item);

                        card.appendChild(imgBox);
                        imgBox.appendChild(img);
                        card.appendChild(badge);
                        card.appendChild(nameBox);
                        return card;
                    };
                    
                    // 搜索：匹配文件名（含子文件夹路径）或 LoRA 标题
                    const matchesSearch = (f, filter) => mplLoraMatchesText(f, filter);

                    // 渲染内容
                    // 首屏只建一屏多的卡片，剩下的滚到底再建（照 LoRA Manager 的虚拟滚动思路）：
                    // 以前一次把整个目录 146 张卡 + 146 个 img 建完，切目录那一下全花在这上面。
                    let _renderToken = 0;
                    // 刷新（爬取/重新扫描）时记住滚动位置，用户一滚动就放弃恢复
                    let _pendingScrollTop = null;
                    let _cardLoader = null;   // 下一批卡片的构造函数，滚到底时调用
                    const appendCardsChunked = (taskList, batch = 30) => {
                        const token = ++_renderToken;
                        let idx = 0;
                        const runBatch = () => {
                            if (token !== _renderToken) return; // 已被新的渲染取代
                            const end = Math.min(idx + batch, taskList.length);
                            const frag = document.createDocumentFragment();
                            for (; idx < end; idx++) {
                                const card = taskList[idx]();
                                if (card) frag.appendChild(card);
                            }
                            content.appendChild(frag);
                            mplFlushThumbQueue(); // 这一批一落地就整批发一次请求，不等逐张 <img src>
                            if (_pendingScrollTop != null) {
                                content.scrollTop = _pendingScrollTop;
                                // 还没建够高，达不到原来位置：接着补到位，别让用户看到跳回顶部
                                if (content.scrollTop < _pendingScrollTop - 1 && idx < taskList.length) {
                                    setTimeout(runBatch, 0);
                                    return;
                                }
                            }
                            if (idx < taskList.length) {
                                _cardLoader = runBatch;
                            } else {
                                _cardLoader = null;
                                _pendingScrollTop = null;
                                prefetchRestThumbs();
                            }
                        };
                        runBatch();
                    };

                    // 首屏出图结束后，延迟一点把「本目录还没加载的缩略图」整批拉回内存。
                    // 用户往下滚的时候已经是命中状态，不会再看到转圈。
                    let _prefetchTimer = 0;
                    const prefetchRestThumbs = () => {
                        // LoRA 卡已改成直接挂 URL（loading="lazy"，浏览器自己排队/缓存），
                        // 不再需要把整目录预取进内存；这里留空，基础模型卡仍按视口懒加载。
                        clearTimeout(_prefetchTimer);
                    };
                    // 基础模型的排序键是文件绝对路径，排序值要换成显示名 / 修改时间
                    const sortBaseKeys = (keys) => {
                        const arr = (keys || []).slice();
                        const val = (key) => {
                            const item = baseByKey.get(key) || {};
                            return sortMode === "time" ? Number(item.modified || 0) : String(baseNameOf(key)).toLowerCase();
                        };
                        arr.sort((a, b) => {
                            const x = val(a), y = val(b);
                            if (x === y) return 0;
                            const r = (x < y) ? -1 : 1;
                            return sortDir === "desc" ? -r : r;
                        });
                        return arr;
                    };
                    const getCurrentFolder = () => {
                        if (baseMode) {
                            const stack = basePath;
                            if (stack.length === 0) return { files: baseRoot, folders: baseTree };
                            let node = { files: baseRoot, folders: baseTree };
                            for (const name of stack) {
                                const child = node.folders[name];
                                if (!child) return { files: [], folders: {} };
                                node = child;
                            }
                            return { files: node.files || [], folders: node.folders || {} };
                        }
                        if (currentPath.length === 0) return { files: rootFiles, folders: folderTree };
                        let current = folderTree;
                        for (let i = 0; i < currentPath.length; i++) {
                            const name = currentPath[i];
                            if (!current[name]) return { files: [], folders: {} };
                            if (i === currentPath.length - 1) return { files: current[name].files || [], folders: current[name].folders || {} };
                            current = current[name].folders || {};
                        }
                        return { files: [], folders: {} };
                    };
                    // 当前文件夹及其所有子文件夹下的文件
                    const currentSubtreeFiles = () => {
                        if (baseMode) {
                            const prefix = basePath.join("/");
                            const out = [];
                            for (const [key, item] of baseByKey) {
                                const folder = baseSeg(item);
                                if (!prefix || folder === prefix || folder.startsWith(prefix + "/")) out.push(key);
                            }
                            return out;
                        }
                        const norm = (s) => String(s).replace(/\\/g, "/");
                        if (!currentPath.length) return allFiles.slice();
                        const prefix = norm(currentPath.join("/")) + "/";
                        return allFiles.filter(f => norm(f).startsWith(prefix));
                    };
                    const pathPersist = () => {
                        try { localStorage.setItem("MA_ADD_LORA_PATH", JSON.stringify(currentPath)); } catch (e) {}
                    };
                    const makeFolderCard = (folderName) => {
                        const folderCard = document.createElement("div");
                        folderCard.style.cssText = "width:100%;height:100%;background:#2a2b34;border-radius:9px;overflow:hidden;cursor:pointer;border:1px solid #3b3c46;transition:border-color .13s ease, box-shadow .13s ease;position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;";
                        const folderIcon = document.createElement("div");
                        folderIcon.innerHTML = mplIcon("folder", 40);
                        folderIcon.style.cssText = "margin-bottom:8px;color:#6c8cff;opacity:.85;display:flex;";
                        const folderNameEl = document.createElement("div");
                        folderNameEl.textContent = folderName;
                        folderNameEl.style.cssText = "color:#eee;font-size:11px;text-align:center;padding:0 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:100%;";
                        folderCard.appendChild(folderIcon);
                        folderCard.appendChild(folderNameEl);
                        folderCard.onclick = () => {
                            (baseMode ? basePath : currentPath).push(folderName);
                            renderContent();
                            updatePathDisplay();
                        };
                        folderCard.onmouseover = () => { folderCard.style.borderColor = "rgba(108,140,255,0.55)"; folderCard.style.boxShadow = "0 0 0 2px rgba(108,140,255,0.15)"; };
                        folderCard.onmouseout = () => { folderCard.style.borderColor = "#3b3c46"; folderCard.style.boxShadow = "none"; };
                        return folderCard;
                    };
                    const renderContent = (preserveScroll = false) => {
                        _renderToken++; // 使旧的批次渲染失效
                        _cardLoader = null; // 旧目录还没建完的批次一起作废
                        clearTimeout(_prefetchTimer); // 旧目录的后台补图别再跑了
                        _pendingScrollTop = preserveScroll ? content.scrollTop : null;
                        if (preserveScroll) {
                            // 用户主动滚动/点击时不再强行拉回
                            if (content._scrollAbort) content._scrollAbort.abort();
                            content._scrollAbort = new AbortController();
                            const cancelRestore = () => { _pendingScrollTop = null; };
                            content.addEventListener("wheel", cancelRestore, { passive: true, signal: content._scrollAbort.signal });
                            content.addEventListener("pointerdown", cancelRestore, { signal: content._scrollAbort.signal });
                        }
                        if (_thumbObserver) _thumbObserver.disconnect(); // 旧卡片要清掉了，别让观察器继续盯着它们
                        content.innerHTML = "";
                        pathPersist();
                        const filter = search.value.trim().toLowerCase();
                        search.placeholder = baseMode ? "🔍 搜索基础模型（含子目录）..." : "🔍 搜索当前文件夹（含子文件夹）...";
                        updatePathDisplay();

                        // 基础模型页复用同一套目录/排序/懒加载，只是换了数据源和卡片
                        const sortKeys = baseMode ? sortBaseKeys : mplSortList;
                        const cardOf = baseMode ? ((key) => createBaseCard(key)) : ((f) => createLoraCard(f));
                        const matchOf = baseMode
                            ? ((key) => {
                                const it = baseByKey.get(key) || {};
                                const text = ((it.model_name || "") + " " + (it.file_name || "") + " " + (it.folder || "") + " " + (it.base_model || "")).toLowerCase();
                                return text.includes(filter);
                            })
                            : ((f) => matchesSearch(f, filter));

                        const current = getCurrentFolder();
                        if (filter) {
                            // 搜索：只搜当前文件夹及其子文件夹，直接列文件（不显示文件夹磁贴）
                            const hits = sortKeys(currentSubtreeFiles().filter(matchOf));
                            appendCardsChunked(hits.map(k => () => cardOf(k)));
                            return;
                        }
                        sortKeys(Object.keys(current.folders || {})).forEach(folderName => {
                            content.appendChild(makeFolderCard(folderName));
                        });
                        appendCardsChunked(sortKeys(current.files || []).map(k => () => cardOf(k)));
                    };
                    
                    // 刷新文件列表的函数（用于删除后刷新）
                    const refreshFileList = async () => {
                        try {
                            // 重新获取文件列表
                            const resp = await api.fetchApi("/malora/lora/list");
                            const data = await resp.json();
                            const newAllFiles = data.files || [];
                            // 同步 mtimes
                            allMtimes = data.mtimes || {};
                            newAllFiles.forEach(f => { if (allMtimes[f] === undefined) allMtimes[f] = 0; });
                            mplSetLoraNameList(newAllFiles);

                            const newFolderTree = {};
                            const newRootFiles = [];
                            newAllFiles.forEach(file => {
                                const parts = String(file).split(/[/\\]/);
                                if (parts.length === 1) { newRootFiles.push(file); return; }
                                let current = newFolderTree;
                                for (let i = 0; i < parts.length - 1; i++) {
                                    const folderName = parts[i];
                                    if (!current[folderName]) current[folderName] = { files: [], folders: {} };
                                    if (i === parts.length - 2) current[folderName].files.push(file);
                                    else {
                                        if (!current[folderName].folders) current[folderName].folders = {};
                                        current = current[folderName].folders;
                                    }
                                }
                            });
                            allFiles.length = 0;
                            allFiles.push(...newAllFiles);
                            Object.keys(folderTree).forEach(key => delete folderTree[key]);
                            Object.assign(folderTree, newFolderTree);
                            rootFiles.length = 0;
                            rootFiles.push(...newRootFiles);
                            // 同步刷新缓存
                            nodeType._maListCache = { files: newAllFiles.slice(), mtimes: allMtimes, t: Date.now() };
                            try { sessionStorage.setItem("MA_LORA_LIST", JSON.stringify({ files: newAllFiles, mtimes: allMtimes, t: Date.now() })); } catch(e) {}
                            
                            // 重新渲染（保留当前目录、已选中的卡片和滚动位置）
                            renderContent(true);
                        } catch (e) {
                            console.error("刷新文件列表时出错:", e);
                        }
                    };
                    
                    // 保存renderContent函数引用，以便在爬取成功后可以调用
                    this._renderContentFunc = renderContent;
                    // 保存refreshFileList函数引用，以便在删除后可以调用
                    this._refreshFileListFunc = refreshFileList;
                    this._addLoraModal = dialog;
                    
                    // 更新选中数量
                    const updateSelectedCount = () => {
                        selectedCount.textContent = `已选择 ${selectedFiles.size} 个 LoRA`;
                    };
                    
                    // 搜索功能
                    search.oninput = () => {
                        renderContent();
                    };
                    
                    // 添加按钮（合并窗口：按 actionMode 执行添加或替换）
                    addBtn.onclick = async () => {
                        // 画布上没有加载器（临时实例）：按钮的作用就是新建一个。
                        // 先把节点放进画布，之后照常把选中的 LoRA 加到这个新节点上。
                        if (this.__mplEphemeral === true) {
                            mplPlaceEphemeralNode(this);
                            if (this.__mplEphemeral === true) return;   // 放不进画布就别继续
                            try { applyBaseUi(); updateAddBtn(); } catch (e) { /* ignore */ }
                            if (!selectedFiles.size) {
                                mplFlash("已添加 MA 加载器，接着选中的 LoRA 会加进这个节点", 3600);
                                return;
                            }
                        }
                        if (actionMode === "replace") {
                            if (!pendingReplace) { void mplAlert("请先在上方【替换目标】里选择要替换的 LoRA"); return; }
                            const first = Array.from(selectedFiles)[0];
                            if (!first) { void mplAlert("请选择要替换成的 LoRA"); return; }
                            await this.performReplaceLora(pendingReplace, first);
                            document.body.removeChild(dialog);
                            return;
                        }
                        // 辅助函数：从.log文件中解析preferred weight
                        const parsePreferredWeight = (logContent) => {
                            if (!logContent || !logContent.trim()) return null;
                            try {
                                // 首先尝试作为JSON解析
                                try {
                                    const jsonData = JSON.parse(logContent);
                                    // 查找 preferred weight 字段（支持多种可能的字段名）
                                    const preferredWeight = jsonData["preferred weight"] || 
                                                          jsonData["preferredWeight"] || 
                                                          jsonData["preferred_weight"] ||
                                                          jsonData["weight"];
                                    
                                    if (preferredWeight !== undefined && !isNaN(parseFloat(preferredWeight))) {
                                        const weightValue = parseFloat(preferredWeight);
                                        // 确保权重值在合理范围内 (-10 到 10)
                                        if (weightValue >= -10 && weightValue <= 10) {
                                            return weightValue;
                                        }
                                    }
                                } catch (jsonError) {
                                    // 如果不是JSON格式，尝试使用正则表达式匹配
                                    const weightPattern = /preferred\s+weight[:\s=]+([+-]?\d*\.?\d+)/i;
                                    const match = logContent.match(weightPattern);
                                    if (match && match[1]) {
                                        const weight = parseFloat(match[1]);
                                        if (!isNaN(weight)) {
                                            // 限制权重范围在-10到10之间
                                            return Math.max(-10, Math.min(10, weight));
                                        }
                                    }
                                }
                            } catch (e) {
                                console.error("解析preferred weight时出错:", e);
                            }
                            return null;
                        };
                        
                        // 并行读取所有选中lora的.log文件，获取preferred weight
                        const weightPromises = Array.from(selectedFiles).map(async (fileName) => {
                            try {
                                const response = await api.fetchApi('/malora/lora/get_lora_file', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ lora_filename: fileName, file_type: 'log' })
                                });
                                const result = await response.json();
                                if (result.status === 'success' && result.content) {
                                    const preferredWeight = parsePreferredWeight(result.content);
                                    return { fileName, preferredWeight };
                                }
                            } catch (e) {
                                console.error(`读取${fileName}的log文件时出错:`, e);
                            }
                            return { fileName, preferredWeight: null };
                        });
                        
                        const weightResults = await Promise.all(weightPromises);
                        
                        // 创建weight映射，方便查找
                        const weightMap = new Map();
                        weightResults.forEach(({ fileName, preferredWeight }) => {
                            weightMap.set(fileName, preferredWeight);
                        });
                        
                        // 如果启用了自动添加触发词，需要先读取所有选中lora的.txt文件
                        if (autoAddTag) {
                            // 并行读取所有选中lora的.txt文件
                            const readPromises = Array.from(selectedFiles).map(async (fileName) => {
                                try {
                                    const response = await api.fetchApi('/malora/lora/get_lora_file', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ lora_filename: fileName, file_type: 'txt' })
                                    });
                                    const result = await response.json();
                                    if (result.status === 'success' && result.content) {
                                        return { fileName, tags: result.content.trim() };
                                    }
                                } catch (e) {
                                    console.error(`读取${fileName}的txt文件时出错:`, e);
                                }
                                return { fileName, tags: '' };
                            });
                            
                            const tagResults = await Promise.all(readPromises);
                            
                            // 创建tag映射，方便查找
                            const tagMap = new Map();
                            tagResults.forEach(({ fileName, tags }) => {
                                tagMap.set(fileName, tags);
                            });
                            
                            // 添加lora，使用读取到的tags和preferred weight
                            const addDest = resolveAddTarget();
                            selectedFiles.forEach(fileName => {
                                const preferredWeight = weightMap.get(fileName);
                                addDest.push(mplDecorateNewLora({
                                    name: fileName, 
                                    weight: preferredWeight !== null ? preferredWeight : 1.0, 
                                    enabled: true, 
                                    tags: tagMap.get(fileName) || "", 
                                    note: "" 
                                }));
                            });
                        } else {
                            // 不启用自动添加，直接添加lora，但使用preferred weight
                            const addDest = resolveAddTarget();
                            selectedFiles.forEach(fileName => {
                                const preferredWeight = weightMap.get(fileName);
                                addDest.push(mplDecorateNewLora({
                                    name: fileName, 
                                    weight: preferredWeight !== null ? preferredWeight : 1.0, 
                                    enabled: true, 
                                    tags: "", 
                                    note: "" 
                                }));
                            });
                        }
                        
                                this.renderEmbeddedList();
                                this.updateWidget();
                                document.body.removeChild(dialog);
                            };
                    
                    // 关闭按钮
                    closeBtn.onclick = () => {
                        document.body.removeChild(dialog);
                    };
                    
                    // ESC键关闭
                    const handleEsc = (e) => {
                        if (e.key === "Escape") {
                            document.body.removeChild(dialog);
                            document.removeEventListener("keydown", handleEsc);
                        }
                    };
                    document.addEventListener("keydown", handleEsc);
                    
                    // 先挂载窗口（用户立即看到骨架），再在下一帧渲染卡片，避免点击到出现之间卡顿
                    document.body.appendChild(dialog);

                    // 打开后光标直接落在搜索框，可直接输入搜索
                    // 不用 rAF：后台/隐藏标签页里 rAF 不会触发，setTimeout 更稳
                    const focusSearch = () => {
                        try {
                            if (dialog.isConnected && !dialog.contains(document.activeElement)) search.focus();
                        } catch (e) {}
                    };
                    setTimeout(focusSearch, 0);
                    setTimeout(focusSearch, 150);

                    // 使弹窗可拖拽
                    this.makeDialogDraggable(dialog, header);

                    // 初始渲染放进下一帧，让窗口先绘制出来
                    requestAnimationFrame(() => {
                        try { applyBaseUi(); renderContent(); } catch(e) { console.error(e); }
                    });
                } catch(e) { void mplAlert("Error: "+e); }
            };

            // 替换指定位置 lora 的文件；权重/启用状态保留，触发词/备注/推荐权重按新 LoRA 重新同步
            nodeType.prototype.performReplaceLora = async function(target, newName) {
                if (!target) return;
                let lora = null;
                if (target.type === 'root') {
                    lora = this.loraData.loras[target.lIdx];
                } else if (target.type === 'folder') {
                    const folder = this.loraData.folders[target.fIdx];
                    if (folder) lora = folder.loras[target.lIdx];
                }
                if (!lora) return;
                const keep = {
                    weight: lora.weight,
                    clipWeight: lora.clipWeight,
                    clipFollow: lora.clipFollow,
                    enabled: lora.enabled,
                };
                lora.name = newName;
                lora.tags = "";
                lora.triggerWords = "";
                delete lora.recommendedWeight;
                delete lora.recommendedWeightSource;
                lora.note = "";
                mplDecorateNewLora(lora);
                if (!String(lora.tags || "").trim() || lora.recommendedWeight === undefined) {
                    try {
                        await mplLoadExtraInfo(true);
                        mplDecorateNewLora(lora);
                    } catch (e) {}
                }
                if (!String(lora.tags || "").trim()) {
                    try {
                        const res = await api.fetchApi('/malora/lora/get_lora_file', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ lora_filename: newName, file_type: 'txt' })
                        }).then(r => r.json());
                        if (res && res.status === 'success' && res.content) mplSetTriggerWords(lora, res.content);
                    } catch (e) {}
                }
                Object.assign(lora, keep);
                this.renderEmbeddedList();
                this.updateWidget();
            };

            nodeType.prototype.showLoraDetectModal = async function(opts) {
                opts = opts || {};
                let currentPath = Array.isArray(opts.initialPath) ? opts.initialPath.slice() : [];
                let showAllMode = !!opts.initialShowAll;
                let allFiles = opts.allFiles;
                let folderTree = opts.folderTree;
                try {
                    if (!allFiles || !folderTree) {
                        const resp = await api.fetchApi("/malora/lora/list");
                        const data = await resp.json();
                        allFiles = data.files || [];
                        const built = buildMplFolderTree(allFiles);
                        folderTree = built.folderTree;
                    }

                    // 直接挂 body，不用 overlay（参考 magic_resolution.js 的做法）
                    const dialog = document.createElement("div");
                    dialog.style.cssText = `
                        position: fixed;
                        top: 50%; left: 50%;
                        transform: translate(-50%, -50%);
                        width: min(720px, 96vw);
                        max-height: 88vh;
                        background: #25292d;
                        border: 1px solid #4a515a;
                        border-radius: 8px;
                        box-shadow: 0 8px 32px rgba(0,0,0,0.75);
                        display: flex;
                        flex-direction: column;
                        font-family: sans-serif;
                        color: #e0e0e0;
                        z-index: 10050;
                        overflow: hidden;
                    `;

                    const header = document.createElement("div");
                    header.style.cssText = "padding:12px 16px;border-bottom:1px solid #333;background:#1a1a1a;border-radius:8px 8px 0 0;cursor:move;user-select:none;display:flex;justify-content:space-between;align-items:center;";
                    const title = document.createElement("div");
                    title.textContent = "LoRA 检测（重复 + 更新）";
                    title.style.cssText = "font-weight:bold;font-size:15px;";
                    const closeX = document.createElement("button");
                    closeX.textContent = "✕";
                    closeX.style.cssText = "background:none;border:none;color:#aaa;cursor:pointer;font-size:18px;padding:0 8px;";
                    header.appendChild(title);
                    header.appendChild(closeX);

                    const pathBar = document.createElement("div");
                    pathBar.style.cssText = "padding:8px 16px;border-bottom:1px solid #333;background:#222;display:flex;align-items:center;gap:8px;flex-wrap:wrap;";
                    const allTab = document.createElement("div");
                    allTab.textContent = "全部";
                    allTab.style.cssText = "";
                    const pathDisplay = document.createElement("div");
                    pathDisplay.style.cssText = "color:#888;font-size:12px;display:flex;gap:4px;align-items:center;flex-wrap:wrap;flex:1;";

                    const scopeHint = document.createElement("div");
                    scopeHint.style.cssText = "padding:8px 16px;background:#1e2428;font-size:12px;color:#90caf9;border-bottom:1px solid #333;";

                    const folderRow = document.createElement("div");
                    folderRow.style.cssText = "padding:8px 16px;border-bottom:1px solid #333;background:#1a1a1a;display:flex;flex-wrap:wrap;gap:6px;align-items:center;max-height:100px;overflow-y:auto;";

                    const fmtSize = (n) => {
                        if (n == null) return "";
                        if (n < 1024) return n + " B";
                        if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
                        return (n / 1048576).toFixed(1) + " MB";
                    };
                    const fmtTime = (ts) => {
                        try { return new Date(ts * 1000).toLocaleString(); } catch (_) { return String(ts); }
                    };

                    const updateScopeUI = () => {
                        if (showAllMode) {
                            scopeHint.textContent = "检测范围：全部 LoRA 文件（可能较慢）";
                            allTab.textContent = "取消全部";
                            allTab.style.cssText = ""; allTab.classList.add("is-active");
                            pathDisplay.innerHTML = "";
                            folderRow.innerHTML = "<span style='color:#888;font-size:12px;'>全部模式下可点击下方「开始检测」扫描所有目录。</span>";
                            return;
                        }
                        allTab.textContent = "全部";
                        allTab.style.cssText = "";
                        if (currentPath.length === 0) {
                            scopeHint.textContent = "检测范围：根目录 — 仅 loras 根下的文件（不包含子文件夹内文件）。进入子文件夹可检测该文件夹及其下所有子目录。";
                        } else {
                            scopeHint.textContent = "检测范围：文件夹「" + currentPath.join("/") + "」及其所有子目录内的 LoRA。";
                        }
                        pathDisplay.innerHTML = "";
                        const rootSpan = document.createElement("span");
                        rootSpan.textContent = "根目录";
                        rootSpan.style.cssText = "color:#4CAF50;cursor:pointer;text-decoration:underline;";
                        rootSpan.onclick = () => { showAllMode = false; currentPath = []; updateScopeUI(); };
                        pathDisplay.appendChild(rootSpan);
                        currentPath.forEach((folderName, index) => {
                            const sep = document.createElement("span");
                            sep.textContent = " > ";
                            sep.style.color = "#666";
                            pathDisplay.appendChild(sep);
                            const sp = document.createElement("span");
                            sp.textContent = folderName;
                            sp.style.cssText = "color:#4CAF50;cursor:pointer;text-decoration:underline;";
                            sp.onclick = () => { currentPath = currentPath.slice(0, index + 1); updateScopeUI(); };
                            pathDisplay.appendChild(sp);
                        });
                        folderRow.innerHTML = "";
                        const subs = mplGetSubfolderNames(folderTree, currentPath);
                        if (!subs.length) {
                            const t = document.createElement("span");
                            t.style.cssText = "color:#666;font-size:12px;";
                            t.textContent = "当前层级无子文件夹，可直接开始检测。";
                            folderRow.appendChild(t);
                        } else {
                            subs.forEach(name => {
                                const b = document.createElement("button");
                                b.type = "button";
                                b.innerHTML = mplIcon("folder", 13) + '<span style="margin-left:5px;">' + name + '</span>';
                                b.style.cssText = "padding:4px 10px;background:#333;border:1px solid #555;border-radius:4px;color:#ccc;cursor:pointer;font-size:12px;display:inline-flex;align-items:center;";
                                b.onclick = () => { currentPath = currentPath.concat([name]); updateScopeUI(); };
                                folderRow.appendChild(b);
                            });
                        }
                    };

                    allTab.onclick = () => {
                        if (showAllMode) {
                            showAllMode = false;
                            currentPath = [];
                        } else {
                            showAllMode = true;
                        }
                        updateScopeUI();
                    };

                    pathBar.appendChild(allTab);
                    pathBar.appendChild(pathDisplay);

                    const bodyScroll = document.createElement("div");
                    bodyScroll.style.cssText = "flex:1;overflow-y:auto;padding:12px 16px;display:flex;flex-direction:column;gap:14px;min-height:220px;";

                    const mkSectionTitle = (txt, color) => {
                        const d = document.createElement("div");
                        d.textContent = txt;
                        d.style.cssText = "font-size:13px;font-weight:600;color:" + (color || "#fff") + ";margin-bottom:4px;";
                        return d;
                    };
                    const dupBox = document.createElement("div");
                    dupBox.style.cssText = "min-height:72px;padding:10px;background:#1f2428;border-radius:6px;border:1px solid #444;";
                    dupBox.innerHTML = "<div style='color:#888;font-size:12px;'>点击右下角「开始检测」后显示：内容完全相同（SHA256 一致）的重复 LoRA。</div>";
                    const updBox = document.createElement("div");
                    updBox.style.cssText = "min-height:72px;padding:10px;background:#1f2428;border-radius:6px;border:1px solid #444;";
                    updBox.innerHTML = "<div style='color:#888;font-size:12px;'>点击右下角「检测 LoRA 更新」后，通过 SHA256 查询 Civitai，匹配到则对比本地版本与 Civitai 最新版本号，显示有更新的 LoRA。</div>";

                    bodyScroll.appendChild(mkSectionTitle("① 重复 LoRA（哈希相同）", "#ef9a9a"));
                    bodyScroll.appendChild(dupBox);
                    bodyScroll.appendChild(mkSectionTitle("② LoRA 更新（Civitai）", "#81c784"));
                    bodyScroll.appendChild(updBox);

                    const footer = document.createElement("div");
                    footer.style.cssText = "padding:12px 16px;border-top:1px solid #333;background:#1a1a1a;border-radius:0 0 8px 8px;display:flex;justify-content:flex-end;align-items:center;gap:10px;";

                    const dupBtn = document.createElement("button");
                    dupBtn.type = "button";
                    dupBtn.textContent = "🔍 检测重复 LoRA";
                    dupBtn.style.cssText = "padding:8px 16px;background:#d32f2f;border:none;color:#fff;border-radius:4px;cursor:pointer;font-size:13px;font-weight:600;";

                    const updBtn = document.createElement("button");
                    updBtn.type = "button";
                    updBtn.textContent = "🌐 检测 LoRA 更新";
                    updBtn.style.cssText = "padding:8px 16px;background:#1976D2;border:none;color:#fff;border-radius:4px;cursor:pointer;font-size:13px;font-weight:600;";

                    const allBtn = document.createElement("button");
                    allBtn.type = "button";
                    allBtn.textContent = "🚀 全部检测";
                    allBtn.style.cssText = "padding:8px 16px;background:#4CAF50;border:none;color:#fff;border-radius:4px;cursor:pointer;font-size:13px;font-weight:600;";

                    const parseJsonResp = async (resp) => {
                        const status = resp.status;
                        const text = await resp.text();
                        try {
                            return text ? JSON.parse(text) : null;
                        } catch (je) {
                            const hint = (text || "").replace(/\s+/g, " ").trim().slice(0, 200);
                            throw new Error(
                                (je && je.message ? je.message : String(je)) +
                                (hint ? " · 响应开头: " + hint : "") +
                                " (HTTP " + status + ")"
                            );
                        }
                    };

                    const renderDupResults = (data) => {
                        if (!data || !data.ok) {
                            dupBox.innerHTML = "<div style='color:#f44336;font-size:12px;'>检测失败：" + (data && data.error ? data.error : "未知错误") + "</div>";
                            return;
                        }
                        const summary = "<div style='color:#888;font-size:11px;margin-bottom:8px;'>本次扫描：范围内 " + data.scoped_count + " 个 LoRA 路径，已读取 " + data.scanned + " 个文件。</div>";
                        dupBox.innerHTML = summary;
                        if (!data.duplicates || !data.duplicates.length) {
                            dupBox.innerHTML += "<div style='color:#a5d6a7;font-size:12px;'>未发现内容完全相同的重复文件。</div>";
                        } else {
                            data.duplicates.forEach(g => {
                                const div = document.createElement("div");
                                div.style.cssText = "margin-bottom:10px;padding:8px;background:#332a2a;border-radius:6px;border-left:3px solid #f44336;";
                                const h = document.createElement("div");
                                h.style.cssText = "color:#ffab91;font-size:11px;margin-bottom:6px;word-break:break-all;";
                                h.textContent = "相同 SHA256 · " + (g.hash || "").slice(0, 24) + "…";
                                div.appendChild(h);
                                (g.files || []).forEach(f => {
                                    const row = document.createElement("div");
                                    row.style.cssText = "color:#ccc;font-size:11px;padding:2px 0;word-break:break-all;";
                                    row.textContent = (f.path || "") + "  ·  " + fmtTime(f.mtime) + "  ·  " + fmtSize(f.size);
                                    div.appendChild(row);
                                });
                                dupBox.appendChild(div);
                            });
                        }
                    };

                    const renderUpdResults = (data) => {
                        if (!data || !data.ok) {
                            updBox.innerHTML = "<div style='color:#f44336;font-size:12px;'>检测失败：" + (data && data.error ? data.error : "未知错误") + "</div>";
                            return;
                        }
                        const summary = "<div style='color:#888;font-size:11px;margin-bottom:8px;'>本次扫描：范围内 " + data.scoped_count + " 个 LoRA 路径，已读取 " + data.scanned + " 个文件，查询 Civitai 中…</div>";
                        updBox.innerHTML = summary;
                        if (!data.updates || !data.updates.length) {
                            updBox.innerHTML += "<div style='color:#a5d6a7;font-size:12px;'>所有 LoRA 都已是 Civitai 上的最新版本，或无法在 Civitai 找到匹配记录。</div>";
                        } else {
                            data.updates.forEach(u => {
                                const div = document.createElement("div");
                                div.style.cssText = "margin-bottom:10px;padding:8px;background:#2a332a;border-radius:6px;border-left:3px solid #4CAF50;";
                                const t = document.createElement("div");
                                t.style.cssText = "color:#a5d6a7;font-size:11px;margin-bottom:4px;word-break:break-all;";
                                const lat = (u.latest_label && String(u.latest_label).trim()) ? String(u.latest_label).trim() : ("v" + u.latest_version);
                                const locv = (u.local_label && String(u.local_label).trim()) ? String(u.local_label).trim() : ("v" + u.local_version);
                                t.textContent = (u.model_name || u.path) + "  ·  Civitai 最新: " + lat;
                                div.appendChild(t);
                                const loc = document.createElement("div");
                                loc.style.cssText = "color:#fff;font-size:11px;margin-bottom:2px;";
                                let locText = "本地版本: " + locv + "  ·  文件: " + u.path;
                                if (u.local_base_model) locText += "  ·  Base: " + u.local_base_model;
                                loc.textContent = locText;
                                div.appendChild(loc);
                                div.appendChild(loc);
                                if (u.model_url) {
                                    const lnk = document.createElement("a");
                                    lnk.href = u.model_url;
                                    lnk.target = "_blank";
                                    lnk.style.cssText = "color:#90caf9;font-size:11px;";
                                    lnk.textContent = "在 Civitai 查看 →";
                                    div.appendChild(lnk);
                                }
                                updBox.appendChild(div);
                            });
                        }
                    };

                    const setLoading = (btn, label, loading) => {
                        btn.disabled = loading;
                        btn.textContent = loading ? "处理中…" : label;
                        btn.style.opacity = loading ? "0.7" : "1";
                    };

                    dupBtn.onclick = async () => {
                        setLoading(dupBtn, "🔍 检测重复 LoRA", true);
                        try {
                            const r = await api.fetchApi("/malora/lora/detect_scan", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                    scope: showAllMode ? "all" : "folder",
                                    path: currentPath,
                                }),
                            });
                            renderDupResults(await parseJsonResp(r));
                        } catch (err) {
                            renderDupResults({ ok: false, error: String(err) });
                        } finally {
                            setLoading(dupBtn, "🔍 检测重复 LoRA", false);
                        }
                    };

                    updBtn.onclick = async () => {
                        setLoading(updBtn, "🌐 检测 LoRA 更新", true);
                        try {
                            const r = await api.fetchApi("/malora/lora/update_check", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                    scope: showAllMode ? "all" : "folder",
                                    path: currentPath,
                                }),
                            });
                            renderUpdResults(await parseJsonResp(r));
                        } catch (err) {
                            renderUpdResults({ ok: false, error: String(err) });
                        } finally {
                            setLoading(updBtn, "🌐 检测 LoRA 更新", false);
                        }
                    };

                    allBtn.onclick = async () => {
                        setLoading(allBtn, "🚀 全部检测", true);
                        dupBtn.disabled = true;
                        updBtn.disabled = true;
                        dupBox.innerHTML = "<div style='color:#888;font-size:12px;'>检测中…</div>";
                        updBox.innerHTML = "<div style='color:#888;font-size:12px;'>检测中…</div>";
                        try {
                            const [dupRes, updRes] = await Promise.all([
                                api.fetchApi("/malora/lora/detect_scan", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                        scope: showAllMode ? "all" : "folder",
                                        path: currentPath,
                                    }),
                                }),
                                api.fetchApi("/malora/lora/update_check", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                        scope: showAllMode ? "all" : "folder",
                                        path: currentPath,
                                    }),
                                }),
                            ]);
                            try {
                                renderDupResults(await parseJsonResp(dupRes));
                            } catch (e) {
                                dupBox.innerHTML = "<div style='color:#f44336;font-size:12px;'>重复检测失败：" + e + "</div>";
                            }
                            try {
                                renderUpdResults(await parseJsonResp(updRes));
                            } catch (e) {
                                updBox.innerHTML = "<div style='color:#f44336;font-size:12px;'>更新检测失败：" + e + "</div>";
                            }
                        } catch (err) {
                            dupBox.innerHTML = "<div style='color:#f44336;font-size:12px;'>检测失败：" + err + "</div>";
                            updBox.innerHTML = "<div style='color:#f44336;font-size:12px;'>检测失败：" + err + "</div>";
                        } finally {
                            setLoading(allBtn, "🚀 全部检测", false);
                            dupBtn.disabled = false;
                            updBtn.disabled = false;
                        }
                    };

                    footer.appendChild(dupBtn);
                    footer.appendChild(updBtn);
                    footer.appendChild(allBtn);

                    dialog.appendChild(header);
                    dialog.appendChild(pathBar);
                    dialog.appendChild(scopeHint);
                    dialog.appendChild(folderRow);
                    dialog.appendChild(bodyScroll);
                    dialog.appendChild(footer);
                    document.body.appendChild(dialog);

                    updateScopeUI();

                    // 拖拽实现：与 magic_resolution.js 完全一致的策略
                    // 初始居中用 top/left + transform，拖动时切 top/left，不碰 transform
                    let isDragging = false;
                    let offsetX = 0;
                    let offsetY = 0;
                    let hasMovedToFixed = false; // 只在首次拖动时切换一次

                    const dragStart = (e) => {
                        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' ||
                            e.target.tagName === 'BUTTON' || e.target.closest('button')) {
                            return;
                        }
                        const rect = dialog.getBoundingClientRect();
                        let mouseX, mouseY;
                        if (e.type === "mousedown") {
                            mouseX = e.clientX;
                            mouseY = e.clientY;
                        } else if (e.type === "touchstart") {
                            mouseX = e.touches[0].clientX;
                            mouseY = e.touches[0].clientY;
                        } else {
                            return;
                        }
                        offsetX = mouseX - rect.left;
                        offsetY = mouseY - rect.top;
                        isDragging = true;
                        e.preventDefault();
                    };

                    const drag = (e) => {
                        if (!isDragging) return;
                        e.preventDefault();
                        let mouseX, mouseY;
                        if (e.type === "mousemove") {
                            mouseX = e.clientX;
                            mouseY = e.clientY;
                        } else if (e.type === "touchmove") {
                            mouseX = e.touches[0].clientX;
                            mouseY = e.touches[0].clientY;
                        } else {
                            return;
                        }
                        let newX = mouseX - offsetX;
                        let newY = mouseY - offsetY;

                        const minX = 0;
                        const minY = 0;
                        const maxX = window.innerWidth - dialog.offsetWidth;
                        const maxY = window.innerHeight - dialog.offsetHeight;
                        newX = Math.max(minX, Math.min(newX, maxX));
                        newY = Math.max(minY, Math.min(newY, maxY));

                        // 首次拖动：从居中 transform 切换到 top/left 定位（只执行一次）
                        if (!hasMovedToFixed) {
                            hasMovedToFixed = true;
                            dialog.style.transform = '';
                            dialog.style.top = newY + 'px';
                            dialog.style.left = newX + 'px';
                        } else {
                            dialog.style.top = newY + 'px';
                            dialog.style.left = newX + 'px';
                        }
                    };

                    const dragEnd = () => {
                        isDragging = false;
                    };

                    header.addEventListener("mousedown", dragStart);
                    header.addEventListener("touchstart", dragStart);
                    document.addEventListener("mousemove", drag);
                    document.addEventListener("touchmove", drag);
                    document.addEventListener("mouseup", dragEnd);
                    document.addEventListener("touchend", dragEnd);

                    const escHandler = (e) => {
                        if (e.key !== "Escape" || !dialog.parentNode) return;
                        e.preventDefault();
                        e.stopPropagation();
                        closeDetectModal();
                    };
                    const closeDetectModal = () => {
                        document.removeEventListener("keydown", escHandler, true);
                        document.removeEventListener("mousemove", drag);
                        document.removeEventListener("touchmove", drag);
                        document.removeEventListener("mouseup", dragEnd);
                        document.removeEventListener("touchend", dragEnd);
                        if (dialog.parentNode) document.body.removeChild(dialog);
                    };
                    closeX.onclick = () => closeDetectModal();
                    document.addEventListener("keydown", escHandler, true);
                } catch (e) {
                    void mplAlert("LoRA 检测: " + e);
                }
            };

            nodeType.prototype.saveFolderPreset = async function(folder) {
                const name = await mplAsk("保存为预设", folder.name, { message: "预设名称：" });
                if(!name || !name.trim()) return;
                try {
                    await api.fetchApi("/malora/lora/save_preset", {
                        method: "POST", headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ name, content: { folders: [folder] } })
                    });
                    await mplLoadSidebar(true);
                    this._renderSidebar?.();
                    void mplAlert("预设已保存");
                } catch(e) { void mplAlert(String(e)); }
            };

            nodeType.prototype.showSettingsModal = function() {
                // 从节点 / 属性 / 隐藏 widget 读取并归一化（避免 adaptive_mode 为字符串 "false" 时 !this.adaptiveMode 误判）
                const parseAdaptive = (v) => v === true || v === "true" || v === 1;
                const sdnqRaw = this.sdnqMode ?? this.properties["sdnq_mode"] ?? this._sdnqModeWidget?.value ?? "none";
                const kleinRaw = this.kleinMode ?? this.properties["klein_mode"] ?? this._kleinModeWidget?.value ?? "auto";
                const adaptiveRaw = this.adaptiveMode ?? this.properties["adaptive_mode"] ?? this._adaptiveModeWidget?.value;
                const currentSdnqMode = String(sdnqRaw || "none").toLowerCase();
                const currentKleinMode = String(kleinRaw || "auto").toLowerCase();
                const isAdaptive = parseAdaptive(adaptiveRaw);
                const sdnqOn = currentSdnqMode === "sdnq";
                const kleinOn = currentKleinMode === "klein";
                // 与确定按钮逻辑一致：自适应 > Klein > SDNQ > 默认（标准，与官方 LoraLoader 一致）
                // 注：ComfyUI 官方已在 model_patcher.py 提供 INT8/FP8 等量化权重的 LoRA 支持，
                // 因此本加载器不再需要专门的 INT8 模式选项，默认即可处理 INT8 模型。
                let primaryMode = "default";
                if (isAdaptive) primaryMode = "adaptive";
                else if (kleinOn) primaryMode = "klein";
                else if (sdnqOn) primaryMode = "sdnq";
                
                // 创建遮罩层
                const overlay = document.createElement("div");
                overlay.style.cssText = `
                    position: fixed;
                    top: 0;
                    left: 0;
                    width: 100%;
                    height: 100%;
                    background: rgba(0, 0, 0, 0.5);
                    z-index: 10001;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                `;

                // 创建弹窗（一比一参考 magic_resolution.js：fixed + translate(-50%,-50%) 居中）
                const dialog = document.createElement("div");
                dialog.style.cssText = `
                    position: fixed;
                    top: 50%;
                    left: 50%;
                    transform: translate(-50%, -50%);
                    background: #171922;
                    border: 1px solid #2c3040;
                    border-radius: 14px;
                    padding: 0;
                    width: 640px;
                    max-width: 96vw;
                    max-height: 86vh;
                    box-shadow: 0 24px 60px rgba(0,0,0,.65), 0 2px 8px rgba(0,0,0,.4);
                    z-index: 10002;
                    display: flex;
                    flex-direction: column;
                    overflow: hidden;
                    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
                    color: #e8e8ee;
                `;

                // 标题栏（可拖拽）
                const title = document.createElement("div");
                title.textContent = "设置";
                title.style.cssText = `
                    font-size: 16px;
                    font-weight: 700;
                    color: #f2f3f7;
                    letter-spacing: .2px;
                    padding: 16px 20px;
                    border-bottom: 1px solid #262a34;
                    cursor: move;
                    user-select: none;
                    background: transparent;
                    flex-shrink: 0;
                `;

                // Tab 切换栏
                const tabBar = document.createElement("div");
                tabBar.style.cssText = `
                    display: flex;
                    gap: 6px;
                    padding: 8px 16px 0;
                    background: transparent;
                    border-bottom: 1px solid #262a34;
                    flex-shrink: 0;
                `;
                const tabButtons = {};
                const tabContents = {};
                const tabDefs = [
                    { id: "mode", label: "模式切换" },
                    { id: "layout", label: "布局样式" },
                    { id: "data", label: "预设收藏" },
                ];
                let currentTab = "mode";
                tabDefs.forEach((tab) => {
                    const btn = document.createElement("button");
                    btn.textContent = tab.label;
                    btn.dataset.tab = tab.id;
                    const active = currentTab === tab.id;
                    btn.style.cssText = `
                        flex: 1;
                        padding: 9px 14px;
                        background: ${active ? "#20232d" : "transparent"};
                        border: 1px solid ${active ? "#2f3444" : "transparent"};
                        border-bottom: 2px solid ${active ? "#6c8cff" : "transparent"};
                        color: ${active ? "#e8ecff" : "#8b93a8"};
                        border-radius: 8px 8px 0 0;
                        cursor: pointer;
                        font-size: 13px;
                        font-weight: ${active ? "600" : "500"};
                        transition: background-color .15s, border-color .15s, color .15s;
                    `;
                    btn.onmouseenter = () => {
                        if (currentTab !== tab.id) btn.style.color = "#ccc";
                    };
                    btn.onmouseleave = () => {
                        if (currentTab !== tab.id) btn.style.color = "#888";
                    };
                    btn.onclick = () => {
                        currentTab = tab.id;
                        tabDefs.forEach((t) => {
                            const b = tabButtons[t.id];
                            const c = tabContents[t.id];
                            const isActive = t.id === currentTab;
                            b.style.background = isActive ? "#20232d" : "transparent";
                            b.style.borderColor = isActive ? "#2f3444" : "transparent";
                            b.style.borderBottomColor = isActive ? "#6c8cff" : "transparent";
                            b.style.color = isActive ? "#e8ecff" : "#8b93a8";
                            b.style.fontWeight = isActive ? "600" : "500";
                            c.style.display = isActive ? "block" : "none";
                        });
                    };
                    tabButtons[tab.id] = btn;
                    tabBar.appendChild(btn);
                });

                // 内容区域（可滚动）
                const content = document.createElement("div");
                content.style.cssText = "flex: 1; overflow-y: auto; padding: 18px 20px; min-height: 0;";

                // 按钮容器
                const buttonContainer = document.createElement("div");
                buttonContainer.style.cssText = "display: flex; gap: 10px; justify-content: flex-end; padding: 14px 20px; border-top: 1px solid #262a34; flex-shrink: 0; background: transparent;";

                // 设置项容器
                const settingsContainer = document.createElement("div");
                settingsContainer.style.cssText = "display: flex; flex-direction: column; gap: 20px;";
                
                // ========== LoRA 加载模式 ==========
                const defaultSection = document.createElement("div");
                defaultSection.style.cssText = "display: flex; flex-direction: column; gap: 12px; margin-bottom: 10px;";

                const defaultTitle = document.createElement("div");
                defaultTitle.textContent = "LoRA 加载模式";
                defaultTitle.style.cssText = `
                    font-size: 14px;
                    font-weight: 600;
                    color: #fff;
                    margin-bottom: 8px;
                `;

                const defaultModeContainer = document.createElement("div");
                defaultModeContainer.style.cssText = "display: flex; flex-direction: column; gap: 10px;";

                // 自适应模式（单选按钮，排在最前面）
                const adaptiveMode = document.createElement("label");
                adaptiveMode.style.cssText = "display: flex; align-items: center; gap: 10px; cursor: pointer; padding: 10px 12px; background: #1b1d24; border-radius: 9px; border: 2px solid transparent;";
                const radioAdaptive = document.createElement("input");
                radioAdaptive.type = "radio";
                radioAdaptive.name = "global_mode";
                radioAdaptive.value = "adaptive";
                radioAdaptive.checked = primaryMode === "adaptive";
                radioAdaptive.style.cssText = "width: 18px; height: 18px; cursor: pointer;";
                const labelAdaptive = document.createElement("div");
                labelAdaptive.style.cssText = "flex: 1;";
                const labelAdaptiveTitle = document.createElement("div");
                labelAdaptiveTitle.textContent = "自适应模式";
                labelAdaptiveTitle.style.cssText = "color: #eee; font-size: 13px; font-weight: 500;";
                const labelAdaptiveDesc = document.createElement("div");
                labelAdaptiveDesc.textContent = "自动检测模型类型并选择合适的加载模式（Klein→Nunchaku 原生 API，SDNQ→SDNQ，普通→标准；INT8/FP8 等量化模型走标准模式，由 ComfyUI 官方 model_patcher 自动处理）";
                labelAdaptiveDesc.style.cssText = "color: #888; font-size: 11px; margin-top: 2px;";
                labelAdaptive.appendChild(labelAdaptiveTitle);
                labelAdaptive.appendChild(labelAdaptiveDesc);
                adaptiveMode.appendChild(radioAdaptive);
                adaptiveMode.appendChild(labelAdaptive);

                // 默认模式（标准 LoRA）
                const defaultMode = document.createElement("label");
                defaultMode.style.cssText = "display: flex; align-items: center; gap: 10px; cursor: pointer; padding: 10px 12px; background: #1b1d24; border-radius: 9px; border: 2px solid transparent;";
                const radioDefault = document.createElement("input");
                radioDefault.type = "radio";
                radioDefault.name = "global_mode";
                radioDefault.value = "default";
                radioDefault.checked = primaryMode === "default";
                radioDefault.style.cssText = "width: 18px; height: 18px; cursor: pointer;";
                const labelDefault = document.createElement("div");
                labelDefault.style.cssText = "flex: 1;";
                const labelDefaultTitle = document.createElement("div");
                labelDefaultTitle.textContent = "默认模式（标准 LoRA）";
                labelDefaultTitle.style.cssText = "color: #eee; font-size: 13px; font-weight: 500;";
                const labelDefaultDesc = document.createElement("div");
                labelDefaultDesc.textContent = "使用 ComfyUI 标准 LoRA 加载方式，适用于所有模型类型（官方 model_patcher.py 已原生支持 INT8/FP8/INT4 等量化权重的 LoRA 应用）";
                labelDefaultDesc.style.cssText = "color: #888; font-size: 11px; margin-top: 2px;";
                labelDefault.appendChild(labelDefaultTitle);
                labelDefault.appendChild(labelDefaultDesc);
                defaultMode.appendChild(radioDefault);
                defaultMode.appendChild(labelDefault);
                defaultModeContainer.appendChild(defaultMode);

                // 模式选中状态更新
                const updateModeSelection = () => {
                    // 自适应模式
                    if (radioAdaptive.checked) {
                        adaptiveMode.style.borderColor = "#4CAF50";
                        adaptiveMode.style.background = "#2a3a2a";
                    } else {
                        adaptiveMode.style.borderColor = "transparent";
                        adaptiveMode.style.background = "#333";
                    }
                    // 默认模式
                    if (radioDefault.checked) {
                        defaultMode.style.borderColor = "#5a6da8";
                        defaultMode.style.background = "#1e2436";
                    } else {
                        defaultMode.style.borderColor = "transparent";
                        defaultMode.style.background = "#1b1d24";
                    }
                };

                // 选中自适应模式时，取消其他模式
                radioAdaptive.addEventListener("change", () => {
                    updateModeSelection();
                    if (radioAdaptive.checked) {
                        radioSdnqSdnq.checked = false;
                        radioKleinKlein.checked = false;
                        updateSdnqSelection();
                        updateKleinSelection();
                    }
                });

                // 选中默认模式时，取消其他模式
                radioDefault.addEventListener("change", () => {
                    updateModeSelection();
                    if (radioDefault.checked) {
                        radioSdnqSdnq.checked = false;
                        radioKleinKlein.checked = false;
                        updateSdnqSelection();
                        updateKleinSelection();
                    }
                });
                updateModeSelection();

                defaultSection.appendChild(defaultTitle);
                defaultSection.appendChild(defaultModeContainer);
                settingsContainer.appendChild(defaultSection);

                // 注意：ComfyUI 官方已在 model_patcher.py 提供 INT8/FP8 等量化权重的 LoRA 支持
                // （apply_loras 后调用 comfy.float.stochastic_rounding 把权重舍入到 weight.dtype），
                // 因此本加载器不再需要专门的 INT8 模式选项，默认模式即可正确加载 INT8 LoRA。

                // ========== tonera-Klein-Nunchaku 模式设置区域 ==========
                const kleinSection = document.createElement("div");
                kleinSection.style.cssText = "display: flex; flex-direction: column; gap: 12px;";

                const kleinTitle = document.createElement("div");
                kleinTitle.textContent = "tonera-Klein-Nunchaku LoRA 模式";
                kleinTitle.style.cssText = `
                    font-size: 14px;
                    font-weight: 600;
                    color: #fff;
                    margin-bottom: 8px;
                `;

                const kleinDesc = document.createElement("div");
                kleinDesc.textContent = "专用于 tonera/FLUX.2-klein-9B-Nunchaku 量化模型的原生 LoRA 加载（普通 Klein 模型请用默认模式）";
                kleinDesc.style.cssText = `
                    font-size: 12px;
                    color: #aaa;
                    margin-bottom: 12px;
                    line-height: 1.5;
                `;

                const kleinModeContainer = document.createElement("div");
                kleinModeContainer.style.cssText = "display: flex; flex-direction: column; gap: 10px;";

                // tonera-Klein-Nunchaku 模式（选中时激活）
                const kleinModeKlein = document.createElement("label");
                kleinModeKlein.style.cssText = "display: flex; align-items: center; gap: 10px; cursor: pointer; padding: 10px 12px; background: #1b1d24; border-radius: 9px; border: 2px solid transparent;";
                const radioKleinKlein = document.createElement("input");
                radioKleinKlein.type = "radio";
                radioKleinKlein.name = "klein_mode";
                radioKleinKlein.value = "klein";
                radioKleinKlein.checked = primaryMode === "klein";
                radioKleinKlein.style.cssText = "width: 18px; height: 18px; cursor: pointer;";
                const labelKleinKlein = document.createElement("div");
                labelKleinKlein.style.cssText = "flex: 1;";
                const labelKleinKleinTitle = document.createElement("div");
                labelKleinKleinTitle.textContent = "tonera-Klein-Nunchaku 模式";
                labelKleinKleinTitle.style.cssText = "color: #eee; font-size: 13px; font-weight: 500;";
                const labelKleinKleinDesc = document.createElement("div");
                labelKleinKleinDesc.textContent = "使用 Nunchaku 原生 LoRA API（update_lora_params）加载 tonera FLUX.2-klein-9B-Nunchaku 专用 LoRA";
                labelKleinKleinDesc.style.cssText = "color: #888; font-size: 11px; margin-top: 2px;";
                labelKleinKlein.appendChild(labelKleinKleinTitle);
                labelKleinKlein.appendChild(labelKleinKleinDesc);
                kleinModeKlein.appendChild(radioKleinKlein);
                kleinModeKlein.appendChild(labelKleinKlein);

                // Klein 模式选中状态更新
                const updateKleinSelection = () => {
                    [kleinModeKlein].forEach(mode => {
                        const radio = mode.querySelector('input[type="radio"]');
                        if (radio.checked) {
                            mode.style.borderColor = "#2196F3";
                            mode.style.background = "#2a3a4a";
                        } else {
                            mode.style.borderColor = "transparent";
                            mode.style.background = "#333";
                        }
                    });
                };

                radioKleinKlein.addEventListener("change", () => {
                    updateKleinSelection();
                    // 选择 Klein 模式时取消其他特殊模式
                    if (radioKleinKlein.checked) {
                        radioAdaptive.checked = false;
                        radioDefault.checked = false;
                        radioSdnqSdnq.checked = false;
                        updateModeSelection();
                        updateSdnqSelection();
                    }
                });
                updateKleinSelection();

                kleinModeContainer.appendChild(kleinModeKlein);

                kleinSection.appendChild(kleinTitle);
                kleinSection.appendChild(kleinDesc);
                kleinSection.appendChild(kleinModeContainer);


                // ========== SDNQ 模式设置区域 ==========
                const sdnqSection = document.createElement("div");
                sdnqSection.style.cssText = "display: flex; flex-direction: column; gap: 12px;";

                const sdnqTitle = document.createElement("div");
                sdnqTitle.textContent = "SDNQ LoRA 模式";
                sdnqTitle.style.cssText = `
                    font-size: 14px;
                    font-weight: 600;
                    color: #fff;
                    margin-bottom: 8px;
                `;

                const sdnqDesc = document.createElement("div");
                sdnqDesc.textContent = "选择 SDNQ 量化模型（DiffusionPipeline）的 LoRA 加载方式";
                sdnqDesc.style.cssText = `
                    font-size: 12px;
                    color: #aaa;
                    margin-bottom: 12px;
                    line-height: 1.5;
                `;

                // SDNQ 模式选择容器
                const sdnqModeContainer = document.createElement("div");
                sdnqModeContainer.style.cssText = "display: flex; flex-direction: column; gap: 10px;";

                // SDNQ 模式
                const sdnqModeSdnq = document.createElement("label");
                sdnqModeSdnq.style.cssText = "display: flex; align-items: center; gap: 10px; cursor: pointer; padding: 10px 12px; background: #1b1d24; border-radius: 9px; border: 2px solid transparent;";
                const radioSdnqSdnq = document.createElement("input");
                radioSdnqSdnq.type = "radio";
                radioSdnqSdnq.name = "sdnq_mode";
                radioSdnqSdnq.value = "sdnq";
                radioSdnqSdnq.checked = primaryMode === "sdnq";
                radioSdnqSdnq.style.cssText = "width: 18px; height: 18px; cursor: pointer;";
                const labelSdnqSdnq = document.createElement("div");
                labelSdnqSdnq.style.cssText = "flex: 1;";
                const labelSdnqSdnqTitle = document.createElement("div");
                labelSdnqSdnqTitle.textContent = "SDNQ 模式";
                labelSdnqSdnqTitle.style.cssText = "color: #eee; font-size: 13px; font-weight: 500;";
                const labelSdnqSdnqDesc = document.createElement("div");
                labelSdnqSdnqDesc.textContent = "使用 diffusers PEFT adapter 系统加载 LoRA，支持多个 LoRA 并行应用，适用于 SDNQ 量化模型（DiffusionPipeline）";
                labelSdnqSdnqDesc.style.cssText = "color: #888; font-size: 11px; margin-top: 2px;";
                labelSdnqSdnq.appendChild(labelSdnqSdnqTitle);
                labelSdnqSdnq.appendChild(labelSdnqSdnqDesc);
                sdnqModeSdnq.appendChild(radioSdnqSdnq);
                sdnqModeSdnq.appendChild(labelSdnqSdnq);

                // SDNQ 模式选中状态更新
                const updateSdnqSelection = () => {
                    [sdnqModeSdnq].forEach(mode => {
                        const radio = mode.querySelector('input[type="radio"]');
                        if (radio.checked) {
                            mode.style.borderColor = "#2196F3";
                            mode.style.background = "#2a3a4a";
                        } else {
                            mode.style.borderColor = "transparent";
                            mode.style.background = "#333";
                        }
                    });
                };

                radioSdnqSdnq.addEventListener("change", () => {
                    updateSdnqSelection();
                    // 选择 SDNQ 模式时，取消默认模式、Klein 模式和 Anima 模式
                    if (radioSdnqSdnq.checked) {
                        radioAdaptive.checked = false;
                        radioDefault.checked = false;
                        radioKleinKlein.checked = false;
                        updateModeSelection();
                        updateKleinSelection();
                    }
                });
                updateSdnqSelection();

                sdnqModeContainer.appendChild(sdnqModeSdnq);

                sdnqSection.appendChild(sdnqTitle);
                sdnqSection.appendChild(sdnqDesc);
                sdnqSection.appendChild(sdnqModeContainer);


                // ========== 模式切换 Tab 内容 ==========
                const modeTabContent = document.createElement("div");
                modeTabContent.style.cssText = "display: block;";
                modeTabContent.appendChild(settingsContainer);
                tabContents["mode"] = modeTabContent;

                // ========== 布局样式 Tab 内容 ==========
                const layoutTabContent = document.createElement("div");
                layoutTabContent.style.cssText = "display: none;";
                tabContents["layout"] = layoutTabContent;

                const layoutContainer = document.createElement("div");
                layoutContainer.style.cssText = "display: flex; flex-direction: column; gap: 18px;";

                const layoutTitle = document.createElement("div");
                layoutTitle.textContent = "权重控件样式";
                layoutTitle.style.cssText = "font-size: 14px; font-weight: 600; color: #fff; margin-bottom: 4px;";
                const layoutDesc = document.createElement("div");
                layoutDesc.textContent = "选择 LoRA 列表中权重调节控件的样式。滑条模式下可直接拖动调整权重，数值仍可点击编辑。";
                layoutDesc.style.cssText = "font-size: 12px; color: #aaa; margin-bottom: 12px; line-height: 1.5;";

                const styleSection = document.createElement("div");
                styleSection.style.cssText = "display: flex; flex-direction: column; gap: 10px;";

                const buildStyleOption = (value, label, desc) => {
                    const wrap = document.createElement("label");
                    wrap.style.cssText = "display: flex; align-items: center; gap: 10px; cursor: pointer; padding: 10px 12px; background: #1b1d24; border-radius: 9px; border: 2px solid transparent;";
                    const radio = document.createElement("input");
                    radio.type = "radio";
                    radio.name = "mpl_weight_style";
                    radio.value = value;
                    radio.checked = (this.layoutSettings?.weightStyle || "slider") === value;
                    radio.style.cssText = "width: 18px; height: 18px; cursor: pointer;";
                    const info = document.createElement("div");
                    info.style.cssText = "flex: 1;";
                    const t = document.createElement("div");
                    t.textContent = label;
                    t.style.cssText = "color: #eee; font-size: 13px; font-weight: 500;";
                    const d = document.createElement("div");
                    d.textContent = desc;
                    d.style.cssText = "color: #888; font-size: 11px; margin-top: 2px;";
                    info.appendChild(t);
                    info.appendChild(d);
                    wrap.appendChild(radio);
                    wrap.appendChild(info);
                    return { wrap, radio };
                };

                const styleArrows = buildStyleOption("arrows", "箭头按钮", "左右两个箭头按钮，每次点击 ±0.01；中间数字可点击直接输入。");
                const styleSlider = buildStyleOption("slider", "滑条（默认）", "水平滑条拖动调整权重；右侧显示当前数值，数值仍可点击编辑。");
                styleSection.appendChild(styleArrows.wrap);
                styleSection.appendChild(styleSlider.wrap);

                const sliderParamsSection = document.createElement("div");
                sliderParamsSection.style.cssText = "display: none; flex-direction: column; gap: 10px; padding: 14px; background: #1b1d24; border-radius: 10px; border: 1px solid #2c2f3a;";

                const sliderParamsTitle = document.createElement("div");
                sliderParamsTitle.textContent = "▸ 滑条参数";
                sliderParamsTitle.style.cssText = "color: #fff; font-size: 13px; font-weight: 500; cursor: pointer; user-select: none;";
                sliderParamsSection.appendChild(sliderParamsTitle);

                const sliderParamsBody = document.createElement("div");
                sliderParamsBody.style.cssText = "display: none; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px;";
                sliderParamsSection.appendChild(sliderParamsBody);

                let sliderParamsOpen = false;
                sliderParamsTitle.onclick = () => {
                    sliderParamsOpen = !sliderParamsOpen;
                    sliderParamsBody.style.display = sliderParamsOpen ? "grid" : "none";
                    sliderParamsTitle.textContent = (sliderParamsOpen ? "▾ " : "▸ ") + "滑条参数";
                };

                const buildNumberRow = (labelText, key, min, max, step) => {
                    const row = document.createElement("div");
                    row.style.cssText = "display: flex; align-items: center; gap: 10px;";
                    const lab = document.createElement("div");
                    lab.textContent = labelText;
                    lab.style.cssText = "color: #ccc; font-size: 12px; min-width: 80px;";
                    const input = document.createElement("input");
                    input.type = "number";
                    input.min = String(min);
                    input.max = String(max);
                    input.step = String(step);
                    input.value = String(this.layoutSettings?.[key] ?? 0);
                    input.style.cssText = "flex: 1; padding: 5px 8px; background: #15161c; border: 1px solid #2f3340; border-radius: 6px; color: #e6e8f0; font-size: 12px; outline: none;";
                    row.appendChild(lab);
                    row.appendChild(input);
                    return { row, input };
                };

                const stepRow = buildNumberRow("步长", "sliderStep", 0.01, 1, 0.01);
                const minRow = buildNumberRow("最小值", "sliderMin", -10, 0, 0.1);
                const maxRow = buildNumberRow("最大值", "sliderMax", 0, 10, 0.1);
                const widthRow = buildNumberRow("滑条宽度(px)", "sliderWidth", 60, 300, 5);
                sliderParamsBody.appendChild(stepRow.row);
                sliderParamsBody.appendChild(minRow.row);
                sliderParamsBody.appendChild(maxRow.row);
                sliderParamsBody.appendChild(widthRow.row);

                const buildCheckboxRow = (labelText, key, defaultValue = true) => {
                    const row = document.createElement("label");
                    row.style.cssText = "display: flex; align-items: center; gap: 8px; cursor: pointer; padding: 6px 0;";
                    const cb = document.createElement("input");
                    cb.type = "checkbox";
                    cb.checked = this.layoutSettings?.[key] ?? defaultValue;
                    cb.style.cssText = "width: 16px; height: 16px; cursor: pointer;";
                    const lab = document.createElement("div");
                    lab.textContent = labelText;
                    lab.style.cssText = "color: #ccc; font-size: 12px;";
                    row.appendChild(cb);
                    row.appendChild(lab);
                    return { row, cb };
                };
                const showValueRow = buildCheckboxRow("滑条旁显示当前数值", "showWeightValue");
                const snapRow = buildCheckboxRow("拖动时吸附 0（±0.02 范围内）", "snapToZero");
                const hideClipRow = buildCheckboxRow("隐藏 CLIP 权重列", "hideClip", true);
                const hideRecWeightRow = buildCheckboxRow("隐藏推荐权重列", "hideRecWeight", false);   // 本机补丁：默认显示
                sliderParamsBody.appendChild(showValueRow.row);
                sliderParamsBody.appendChild(snapRow.row);

                const hideRecWeightWrap = document.createElement("div");
                hideRecWeightWrap.style.cssText = "padding: 0 2px;";
                hideRecWeightWrap.appendChild(hideRecWeightRow.row);

                const displaySection = document.createElement("div");
                displaySection.style.cssText = "display: flex; flex-direction: column; gap: 8px; padding: 14px; background: #1b1d24; border-radius: 10px; border: 1px solid #2c2f3a;";
                const displayTitle = document.createElement("div");
                displayTitle.textContent = "列表显示";
                displayTitle.style.cssText = "color: #fff; font-size: 13px; font-weight: 500;";
                displaySection.appendChild(displayTitle);
                displaySection.appendChild(hideClipRow.row);

                const updateStyleSelection = () => {
                    [styleArrows, styleSlider].forEach((s) => {
                        if (s.radio.checked) {
                            s.wrap.style.borderColor = "#5a6da8";
                            s.wrap.style.background = "#1e2436";
                        } else {
                            s.wrap.style.borderColor = "transparent";
                            s.wrap.style.background = "#1b1d24";
                        }
                    });
                    sliderParamsSection.style.display = styleSlider.radio.checked ? "flex" : "none";
                };
                styleArrows.radio.addEventListener("change", updateStyleSelection);
                styleSlider.radio.addEventListener("change", updateStyleSelection);
                updateStyleSelection();

                layoutContainer.appendChild(layoutTitle);
                layoutContainer.appendChild(layoutDesc);
                layoutContainer.appendChild(styleSection);
                layoutContainer.appendChild(sliderParamsSection);
                layoutContainer.appendChild(hideRecWeightWrap);
                layoutContainer.appendChild(displaySection);
                layoutTabContent.appendChild(layoutContainer);

                // ========== 预设收藏 Tab 内容 ==========
                const dataTabContent = document.createElement("div");
                dataTabContent.style.cssText = "display: none;";
                tabContents["data"] = dataTabContent;

                const dataContainer = document.createElement("div");
                dataContainer.style.cssText = "display: flex; flex-direction: column; gap: 14px;";
                const dataTitle = document.createElement("div");
                dataTitle.textContent = "预设与收藏备份";
                dataTitle.style.cssText = "font-size: 14px; font-weight: 600; color: #fff;";
                const dataDesc = document.createElement("div");
                dataDesc.textContent = "导出会把所有预设、分类、排序和收藏夹保存为一个 JSON 文件；导入会用文件内容覆盖当前预设与收藏，导入前会自动下载当前数据备份。";
                dataDesc.style.cssText = "font-size: 12px; color: #aaa; line-height: 1.6;";
                const dataStatus = document.createElement("div");
                dataStatus.style.cssText = "font-size: 12px; color: #8fd6bd; min-height: 18px;";
                const dataButtons = document.createElement("div");
                dataButtons.style.cssText = "display: flex; gap: 10px; flex-wrap: wrap;";
                const mkDataBtn = (text, primary, fn) => {
                    const b = document.createElement("button");
                    b.type = "button";
                    b.textContent = text;
                    b.style.cssText = `padding:8px 16px;border-radius:8px;border:1px solid ${primary ? "#4CAF50" : "#3b3c46"};background:${primary ? "#4CAF50" : "#22242c"};color:#fff;cursor:pointer;font-size:13px;font-weight:600;`;
                    b.onclick = fn;
                    return b;
                };
                const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
                const fileInput = document.createElement("input");
                fileInput.type = "file";
                fileInput.accept = ".json,application/json";
                fileInput.style.display = "none";
                fileInput.onchange = async () => {
                    const file = fileInput.files && fileInput.files[0];
                    if (!file) return;
                    try {
                        const payload = JSON.parse(await file.text());
                        mplNormalizeSidebarImport(payload);
                        await mplLoadSidebar(true);
                        mplDownloadJson(`ma-loader-backup-before-import-${stamp()}.json`, mplBuildSidebarBackup());
                        if (!(await mplConfirm("导入会覆盖当前所有预设与收藏。当前数据已自动下载为备份文件，继续导入吗？", { okText: "继续导入" }))) {
                            dataStatus.textContent = "已取消导入";
                            return;
                        }
                        const count = await mplImportSidebarBackup(payload);
                        const msg = `导入完成：${count} 个预设，${(MPL_SIDEBAR.favorites || []).length} 个收藏夹`;
                        dataStatus.textContent = msg;
                        void mplAlert(msg);
                    } catch (e) {
                        const msg = "导入失败：" + ((e && e.message) || e);
                        dataStatus.textContent = msg;
                        void mplAlert(msg);
                    } finally {
                        fileInput.value = "";
                    }
                };
                dataButtons.appendChild(mkDataBtn("导出预设和收藏", true, async () => {
                    try {
                        await mplLoadSidebar(true);
                        const data = mplBuildSidebarBackup();
                        mplDownloadJson(`ma-loader-presets-favorites-${stamp()}.json`, data);
                        dataStatus.textContent = `已导出 ${Object.keys(data.presets).length} 个预设、${data.favorites.length} 个收藏夹`;
                    } catch (e) {
                        const msg = "导出失败：" + ((e && e.message) || e);
                        dataStatus.textContent = msg;
                        void mplAlert(msg);
                    }
                }));
                dataButtons.appendChild(mkDataBtn("导入预设和收藏", false, () => fileInput.click()));
                dataContainer.append(dataTitle, dataDesc, dataStatus, dataButtons, fileInput);
                dataTabContent.appendChild(dataContainer);

                content.appendChild(modeTabContent);
                content.appendChild(layoutTabContent);
                content.appendChild(dataTabContent);

                // 点击遮罩层关闭
                overlay.onclick = (e) => {
                    if (e.target === overlay) {
                        document.body.removeChild(overlay);
                    }
                };

                // ESC键关闭
                const handleEsc = (e) => {
                    if (e.key === "Escape") {
                        document.body.removeChild(overlay);
                        document.removeEventListener("keydown", handleEsc);
                    }
                };
                document.addEventListener("keydown", handleEsc);

                // 只保留“默认模式（标准 LoRA）”，其余模式不再提供
                radioAdaptive.checked = false;
                radioKleinKlein.checked = false;
                radioSdnqSdnq.checked = false;
                radioDefault.checked = true;
                updateModeSelection();

                // 确定按钮
                const confirmBtn = document.createElement("button");
                confirmBtn.textContent = "确定";
                confirmBtn.style.cssText = "padding:8px 20px;background:#4CAF50;border:none;color:#fff;border-radius:7px;cursor:pointer;font-size:13px;font-weight:600;";
                confirmBtn.onclick = () => {
                    const isAdaptiveSelected = radioAdaptive.checked;
                    const isDefaultSelected = radioDefault.checked;
                    const scope = overlay;
                    let selectedSdnqMode = "none";
                    if (!isDefaultSelected && !isAdaptiveSelected) selectedSdnqMode = scope.querySelector('input[name="sdnq_mode"]:checked')?.value || "none";
                    this.sdnqMode = selectedSdnqMode;
                    this.properties["sdnq_mode"] = selectedSdnqMode;
                    this.adaptiveMode = isAdaptiveSelected;
                    this.properties["adaptive_mode"] = isAdaptiveSelected;
                    let selectedKleinMode = "none";
                    if (!isDefaultSelected && !isAdaptiveSelected) selectedKleinMode = scope.querySelector('input[name="klein_mode"]:checked')?.value || "none";
                    this.kleinMode = selectedKleinMode;
                    this.properties["klein_mode"] = selectedKleinMode;
                    if (this._sdnqModeWidget) this._sdnqModeWidget.value = selectedSdnqMode;
                    if (this._kleinModeWidget) this._kleinModeWidget.value = selectedKleinMode;
                    if (this._adaptiveModeWidget) this._adaptiveModeWidget.value = String(isAdaptiveSelected);

                    // Anima 2.9B 模式（独立于加载模式，仅标准加载路径生效）
                    let selectedAnimaMode = scope.querySelector('input[name="anima_mode"]:checked')?.value || "none";
                    this.animaMode = selectedAnimaMode;
                    this.properties["anima_mode"] = selectedAnimaMode;
                    if (this._animaModeWidget) this._animaModeWidget.value = selectedAnimaMode;

                    // 保存布局设置
                    const selectedStyle = scope.querySelector('input[name="mpl_weight_style"]:checked')?.value || "slider";
                    const newLayout = {
                        weightStyle: selectedStyle,
                        sliderStep: Math.max(0.01, parseFloat(stepRow.input.value) || 0.05),
                        sliderMin: Math.min(0, parseFloat(minRow.input.value) || -2),
                        sliderMax: Math.max(0, parseFloat(maxRow.input.value) || 2),
                        sliderWidth: Math.max(60, Math.min(300, parseInt(widthRow.input.value, 10) || 110)),
                        showWeightValue: showValueRow.cb.checked,
                        snapToZero: snapRow.cb.checked,
                        hideClip: hideClipRow.cb.checked,
                        hideRecWeight: hideRecWeightRow.cb.checked,
                    };
                    if (newLayout.sliderMin >= newLayout.sliderMax) {
                        newLayout.sliderMax = newLayout.sliderMin + 0.1;
                    }
                    this.layoutSettings = newLayout;
                    this.properties["layout_settings"] = newLayout;

                    // 根据布局调整节点最小宽度（仅在用户未手动调大时）
                    // 箭头模式控件宽度约 80px，滑条模式约 sliderWidth + 46px
                    // 额外加 20px padding 确保按钮完全显示
                    const arrowMinW = 490;
                    const sliderMinW = 490 + Math.max(0, (newLayout.sliderWidth ?? 110) + (newLayout.showWeightValue !== false ? 46 : 0) - 60);
                    const targetMinW = newLayout.weightStyle === "slider" ? Math.max(arrowMinW, sliderMinW) : arrowMinW;
                    if (this.minWidth !== undefined && this.minWidth < targetMinW) {
                        this.minWidth = targetMinW;
                    }
                    // 如果当前宽度小于新的最小宽度，自动扩展
                    if (this.size && Array.isArray(this.size) && this.size[0] < targetMinW) {
                        this.size[0] = targetMinW;
                        this.setDirtyCanvas?.(true, true);
                    }

                    this.updateWidget();
                    this._updateKleinBanner?.();
                    this.renderEmbeddedList?.();
                    document.body.removeChild(overlay);
                };

                // 取消按钮
                const cancelBtn = document.createElement("button");
                cancelBtn.textContent = "取消";
                cancelBtn.style.cssText = "padding:8px 18px;background:#2a2d38;border:1px solid #3a3f4d;color:#cfd3de;border-radius:7px;cursor:pointer;font-size:13px;";
                cancelBtn.onclick = () => document.body.removeChild(overlay);

                // 组装弹窗
                buttonContainer.appendChild(cancelBtn);
                buttonContainer.appendChild(confirmBtn);
                dialog.appendChild(title);
                dialog.appendChild(tabBar);
                dialog.appendChild(content);
                dialog.appendChild(buttonContainer);
                overlay.appendChild(dialog);
                document.body.appendChild(overlay);

                // 使弹窗可拖拽
                this.makeDialogDraggable(dialog, title);
            };

            nodeType.prototype.loadPresetModal = async function() {
                // 创建遮罩层
                const overlay = document.createElement("div");
                overlay.style.cssText = `
                    position: fixed;
                    top: 0;
                    left: 0;
                    width: 100%;
                    height: 100%;
                    background: rgba(0, 0, 0, 0.5);
                    z-index: 10001;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                `;
                
                // 创建弹窗
                const dialog = document.createElement("div");
                dialog.style.cssText = `
                    background: #2a2a2a;
                    border: 1px solid #555;
                    border-radius: 8px;
                    min-width: 500px;
                    max-width: 700px;
                    max-height: 600px;
                    box-shadow: 0 8px 25px rgba(0,0,0,0.8);
                    z-index: 10002;
                    display: flex;
                    flex-direction: column;
                `;
                
                // 标题栏
                const header = document.createElement("div");
                header.style.cssText = `
                    padding: 15px 20px;
                    border-bottom: 1px solid #444;
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    background: #1a1a1a;
                    border-radius: 8px 8px 0 0;
                    cursor: move;
                    user-select: none;
                `;
                
                const title = document.createElement("div");
                title.textContent = "LoRA预设";
                title.style.cssText = `
                    font-size: 16px;
                    font-weight: bold;
                    color: #eee;
                    flex: 1;
                `;
                
                const headerButtons = document.createElement("div");
                headerButtons.style.cssText = "display: flex; gap: 10px;";
                
                // 刷新按钮
                const refreshBtn = document.createElement("button");
                refreshBtn.textContent = "刷新";
                refreshBtn.style.cssText = `
                    padding: 6px 12px;
                    background: #444;
                    border: 1px solid #555;
                    color: #ccc;
                    border-radius: 4px;
                    cursor: pointer;
                    font-size: 13px;
                `;
                refreshBtn.onmouseenter = () => refreshBtn.style.background = "#555";
                refreshBtn.onmouseleave = () => refreshBtn.style.background = "#444";
                
                // 关闭按钮
                const closeBtn = document.createElement("button");
                closeBtn.textContent = "✕";
                closeBtn.style.cssText = `
                    width: 28px;
                    height: 28px;
                    background: #444;
                    border: 1px solid #555;
                    color: #ccc;
                    border-radius: 4px;
                    cursor: pointer;
                    font-size: 16px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    padding: 0;
                `;
                closeBtn.onmouseenter = () => closeBtn.style.background = "#555";
                closeBtn.onmouseleave = () => closeBtn.style.background = "#444";
                
                headerButtons.appendChild(refreshBtn);
                headerButtons.appendChild(closeBtn);
                header.appendChild(title);
                header.appendChild(headerButtons);
                
                // 内容区域
                const content = document.createElement("div");
                content.style.cssText = `
                    flex: 1;
                    overflow-y: auto;
                    padding: 10px;
                    min-height: 200px;
                `;
                
                // 加载预设列表的函数
                const loadPresets = async () => {
                    try {
                        content.innerHTML = ""; // 清空内容
                        
                    const r = await api.fetchApi(`/malora/lora/get_presets?t=${Date.now()}`);
                    const d = await r.json();
                        const presets = d.presets || {};
                        const keys = Object.keys(presets);
                        
                        if (!keys.length) {
                            const emptyMsg = document.createElement("div");
                            emptyMsg.textContent = "暂无预设";
                            emptyMsg.style.cssText = `
                                text-align: center;
                                color: #888;
                                padding: 40px;
                                font-size: 14px;
                            `;
                            content.appendChild(emptyMsg);
                            return;
                        }
                        
                        // 创建预设列表
                        keys.forEach(presetName => {
                            const presetData = presets[presetName];
                            
                            // 计算LoRA数量
                            let loraCount = 0;
                            if (presetData.folders) {
                                presetData.folders.forEach(folder => {
                                    if (folder.loras) {
                                        loraCount += folder.loras.length;
                                    }
                                });
                            }
                            
                            const item = document.createElement("div");
                            item.style.cssText = `
                        display: flex; 
                                align-items: center;
                                gap: 10px;
                                padding: 10px;
                                background: #333;
                                border-radius: 4px;
                                margin-bottom: 8px;
                        border: 1px solid #444; 
                            `;
                            
                            // 文件夹图标
                            const folderIcon = document.createElement("span");
                            folderIcon.innerHTML = mplIcon("folder", 18);
                            folderIcon.style.cssText = "display:inline-flex;color:#6c8cff;";
                            
                            // 预设信息
                            const info = document.createElement("div");
                            info.style.cssText = "flex: 1;";
                            
                            const nameText = document.createElement("div");
                            nameText.textContent = `${presetName} (${loraCount}个LoRA)`;
                            nameText.style.cssText = `
                                color: #eee;
                                font-size: 14px;
                                margin-bottom: 2px;
                            `;
                            
                            info.appendChild(nameText);
                            
                            // 按钮容器
                            const buttons = document.createElement("div");
                            buttons.style.cssText = "display: flex; gap: 8px;";
                            
                            // 发送到节点按钮
                            const sendBtn = document.createElement("button");
                            sendBtn.textContent = "发送到节点";
                            sendBtn.style.cssText = `
                                padding: 6px 12px;
                                background: #4CAF50;
                                border: none;
                                color: white;
                                border-radius: 4px;
                                cursor: pointer;
                        font-size: 12px; 
                            `;
                            sendBtn.onmouseenter = () => sendBtn.style.background = "#5CBF60";
                            sendBtn.onmouseleave = () => sendBtn.style.background = "#4CAF50";
                            sendBtn.onclick = () => {
                                if (presetData.folders) {
                                    this.loraData.folders.push(...presetData.folders);
                                    this.renderEmbeddedList();
                                    this.updateWidget();
                                }
                                document.body.removeChild(overlay);
                            };
                            
                            // 删除按钮
                            const deleteBtn = document.createElement("button");
                            deleteBtn.textContent = "删除";
                            deleteBtn.style.cssText = `
                                padding: 6px 12px;
                                background: #f44336;
                                border: none;
                                color: white;
                                border-radius: 4px;
                                cursor: pointer;
                                font-size: 12px;
                            `;
                            deleteBtn.onmouseenter = () => deleteBtn.style.background = "#f55";
                            deleteBtn.onmouseleave = () => deleteBtn.style.background = "#f44336";
                            deleteBtn.onclick = async () => {
                                if (await mplConfirm(`确定要删除预设 "${presetName}" 吗？`, { danger: true, okText: "删除" })) {
                                    try {
                                        await api.fetchApi("/malora/lora/delete_preset", {
                                            method: "POST",
                                            headers: { "Content-Type": "application/json" },
                                            body: JSON.stringify({ name: presetName })
                                        });
                                        // 重新加载列表
                                        await loadPresets();
                                    } catch (e) {
                                        void mplAlert("删除失败: " + e);
                                    }
                                }
                            };
                            
                            buttons.appendChild(sendBtn);
                            buttons.appendChild(deleteBtn);
                            
                            item.appendChild(folderIcon);
                            item.appendChild(info);
                            item.appendChild(buttons);
                            content.appendChild(item);
                        });
                    } catch (e) {
                        const errorMsg = document.createElement("div");
                        errorMsg.textContent = "加载预设失败: " + e;
                        errorMsg.style.cssText = `
                            text-align: center;
                            color: #f44336;
                            padding: 20px;
                            font-size: 14px;
                        `;
                        content.appendChild(errorMsg);
                    }
                };
                
                // 刷新按钮点击事件
                refreshBtn.onclick = () => {
                    loadPresets();
                };
                
                // 关闭按钮点击事件
                const closeModal = () => {
                    document.body.removeChild(overlay);
                };
                closeBtn.onclick = closeModal;
                
                // 点击遮罩层关闭
                overlay.onclick = (e) => {
                    if (e.target === overlay) {
                        closeModal();
                    }
                };
                
                // ESC键关闭
                const handleEsc = (e) => {
                    if (e.key === "Escape") {
                        closeModal();
                        document.removeEventListener("keydown", handleEsc);
                    }
                };
                document.addEventListener("keydown", handleEsc);
                
                // 阻止事件冒泡
                const stopProp = (e) => { e.stopPropagation(); };
                dialog.addEventListener("pointerdown", stopProp);
                dialog.addEventListener("pointermove", stopProp);
                dialog.addEventListener("pointerup", stopProp);
                dialog.addEventListener("mousedown", stopProp);
                dialog.addEventListener("wheel", stopProp, { passive: false });
                
                // 组装弹窗
                dialog.appendChild(header);
                dialog.appendChild(content);
                overlay.appendChild(dialog);
                document.body.appendChild(overlay);
                
                // 使弹窗可拖拽
                this.makeDialogDraggable(dialog, header);
                
                // 加载预设列表
                await loadPresets();
            };

        }
    },
    // 注入「lora串输出已连接」：根据 prompt 中是否有其他【加载器】引用本节点的 lora串输出 判定链末端
    init(app) {
        const LORA_OUTPUT_INDEX = 2; // RETURN_NAMES: model, 触发词输出, lora串输出
        const MODEL_OUTPUT_INDEX = 0;
        // 只有真正会接手加载的下游节点才算「链继续」。调试/预览节点（PreviewAny 等）也吃
        // MAGIC_LORA_CHAIN，但不会加载，若把它们算成下游，本节点就会静默不加载。
        const CHAIN_LOADER_TYPES = new Set(["MAPowerLoraLoader", "MagicPowerLoraLoader"]);
        const originalQueuePrompt = api.queuePrompt;
        api.queuePrompt = async function (index, prompt, ...args) {
            if (prompt && prompt.output && typeof prompt.output === "object") {
                const output = prompt.output;
                // sourceNodeId -> { chain: 消费者集合, model: 消费者集合 }
                const consumers = new Map();
                for (const nodeId of Object.keys(output)) {
                    const inputs = output[nodeId] && output[nodeId].inputs;
                    if (!inputs) continue;
                    for (const key of Object.keys(inputs)) {
                        const val = inputs[key];
                        if (!Array.isArray(val) || val.length < 2) continue;
                        const src = String(val[0]);
                        let entry = consumers.get(src);
                        if (!entry) consumers.set(src, entry = { chain: new Set(), model: new Set() });
                        if (val[1] === LORA_OUTPUT_INDEX) entry.chain.add(String(nodeId));
                        else if (val[1] === MODEL_OUTPUT_INDEX) entry.model.add(String(nodeId));
                    }
                }
                // 注入「lora串输出已连接」（链末端判定）
                for (const nodeId of Object.keys(output)) {
                    const node = output[nodeId];
                    if (!node || node.class_type !== NODE_NAME) continue;
                    if (!node.inputs) node.inputs = {};
                    const entry = consumers.get(String(nodeId));
                    const continues = !!entry && Array.from(entry.chain).some((consumerId) => {
                        const consumer = output[consumerId];
                        // 同时接收本节点 model 输出的下游，一定是链上的加载器
                        if (entry.model.has(consumerId)) return true;
                        return !!consumer && CHAIN_LOADER_TYPES.has(consumer.class_type);
                    });
                    node.inputs["lora串输出已连接"] = continues;
                }
            }
            return originalQueuePrompt.apply(api, [index, prompt, ...args]);
        };
    }
});

if (typeof document !== "undefined" && !window.__MPL_GUARD_POINTER_BOUND__) {
    window.__MPL_GUARD_POINTER_BOUND__ = true;
    let _mplLastGuard = 0;
    document.addEventListener("pointerup", () => {
        const now = Date.now();
        if (now - _mplLastGuard < 200) return;
        _mplLastGuard = now;
        setTimeout(() => {
            try {
                (app?.graph?._nodes || []).forEach(n => {
                    if (n && typeof n._mplGuardLayout === "function") n._mplGuardLayout();
                });
            } catch (e) {}
        }, 30);
    }, true);
}










