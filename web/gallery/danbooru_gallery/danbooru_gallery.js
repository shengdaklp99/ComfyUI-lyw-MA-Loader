import { galleryTranslateText as maDialogText } from "../global/gallery_i18n.js";
const confirm = msg => window.confirm(maDialogText(String(msg)));
import { maSpace, maFetch, maStore, guardSelection, cleanGalleryValue } from "../theme/sg_state.js";
import { app } from "/scripts/app.js";
import { $el } from "/scripts/ui.js";
import { globalAutocompleteCache } from "../global/autocomplete_cache.js";
import { AutocompleteUI } from "../global/autocomplete_ui.js";
import { toastManagerProxy } from "../global/toast_manager.js";
import { globalMultiLanguageManager } from "../global/multi_language.js";
import { installGalleryI18n, galleryResolveLanguage, gallerySetLanguage } from "../global/gallery_i18n.js";
installGalleryI18n();

import { createLogger, loggerClient } from '../global/logger_client.js';
// 主题基座（透明根容器 / 节点底色 / 参数兜底）
import '../theme/super_skin.js';
// 面板组件层：两个画廊的面板都由它构建（tokens + 组件 + builder）
import SG_UI, { ICONS } from '../theme/sg_ui.js';
import { bindGrid, layoutGrid, layoutAbs } from '../theme/sg_grid.js';
import { statusHTML } from '../theme/sg_state.js';
import { loadImage as sgLoadImage, setLookaheadCards as sgSetLookaheadCards, setGateRootMargin as sgSetGateRootMargin, DEFAULT_GATE_ROOT_MARGIN_PX as SG_DEFAULT_MARGIN, setGateTriggerMode as sgSetGateTriggerMode, setCountTriggerAt as sgSetCountTriggerAt, DEFAULT_COUNT_TRIGGER_AT as SG_DEFAULT_COUNT_AT, setThumbWidth as sgSetThumbWidth, setCacheLimits as sgSetCacheLimits, setImageCacheConfig as sgSetImageCacheConfig, getBigImageWidth as sgGetBigImageWidth, getBigImageMode as sgGetBigImageMode, setBigImageMode as sgSetBigImageMode, thumbUrl as sgThumbUrl } from '../theme/sg_feed.js';
// 画布缩到很小（<22%）时整块面板不渲染，与 C 站共用同一套逻辑
import { installZoomHide } from '../global/zoom_hide.js';
SG_UI.ensureStyles();
installZoomHide();

// 创建logger实例
const logger = createLogger('danbooru_gallery');
// 默认关闭画廊的详细控制台日志。
loggerClient.setConsoleOutput(false);

const galleryQueuePreparers = new Map();
let galleryQueueChain = Promise.resolve();

/* P站提示词格式转换（由 P站面板「格式」下拉控制）：
   - anima：NAI / 光辉 / 小马 → Anima（画师 `@name`，权重 `(tag:weight)`）
   - illustrious：NAI / Anima / 小马 → 光辉（画师 `artist:name`，权重 `(tag:weight)`）
   - no_artist：去掉画师标签，其余标签统一标准化输出
   统一处理 NAI `0.8::tag::`、ComfyUI/Anima `(tag:0.8)`、`artist:name`、`@name`、
   下划线转空格（保留 score_*）、括号转义、一个权重块内逗号分隔的多个标签。 */
const sgPixivConvertPrompt = (raw, mode = "none") => {
    const src = String(raw == null ? "" : raw).trim();
    if (!src) return "";
    if (mode === "none") return src;
    const target = (mode === "illustrious" || mode === "no_artist") ? mode : "anima";

    const splitTopCommas = (text) => {
        const out = [];
        let buf = "";
        let depth = 0;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === "\\") { buf += ch; if (i + 1 < text.length) buf += text[++i]; continue; }
            if (ch === "(") depth++;
            else if (ch === ")") depth = Math.max(0, depth - 1);
            if (ch === "," && depth === 0) { out.push(buf); buf = ""; continue; }
            buf += ch;
        }
        out.push(buf);
        return out.map(s => s.trim()).filter(Boolean);
    };
    const isWholeGroup = (text) => {
        if (!text.startsWith("(") || !text.endsWith(")")) return false;
        let depth = 0;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === "\\") { i++; continue; }
            if (ch === "(") depth++;
            else if (ch === ")") {
                depth--;
                if (depth < 0) return false;
                if (depth === 0 && i < text.length - 1) return false;
            }
        }
        return depth === 0;
    };
    /* 顶层扫描：把 `0.8::...::` 权重块展开成带权重的 token，其余按顶层逗号切段 */
    const segments = [];
    {
        let buf = "";
        let depth = 0;
        let i = 0;
        const pushBuf = () => { if (buf.trim()) segments.push({ text: buf }); buf = ""; };
        while (i < src.length) {
            if (depth === 0) {
                const m = /^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*::/.exec(src.slice(i));
                if (m) {
                    const innerStart = i + m[0].length;
                    const close = src.indexOf("::", innerStart);
                    if (close !== -1) {
                        pushBuf();
                        for (const t of splitTopCommas(src.slice(innerStart, close))) {
                            segments.push({ token: t, weight: m[1], weighted: true });
                        }
                        i = close + 2;
                        continue;
                    }
                }
                /* NAI 也有不带数字权重的 `::文本::` 块（默认权重 1），同样剥掉 `::` 拆成普通标签 */
                if (src.startsWith("::", i)) {
                    const innerStart = i + 2;
                    const close = src.indexOf("::", innerStart);
                    if (close !== -1) {
                        pushBuf();
                        for (const t of splitTopCommas(src.slice(innerStart, close))) {
                            segments.push({ token: t, weight: null, weighted: false });
                        }
                        i = close + 2;
                        continue;
                    }
                }
            }
            const ch = src[i];
            if (ch === "\\") { buf += ch; if (i + 1 < src.length) buf += src[++i]; i++; continue; }
            if (ch === "(") depth++;
            else if (ch === ")") depth = Math.max(0, depth - 1);
            if (ch === "," && depth === 0) { pushBuf(); i++; continue; }
            buf += ch;
            i++;
        }
        pushBuf();
    }

    const combineWeight = (a, b) => {
        if (a == null && b == null) return null;
        const av = a == null ? 1 : Number(a);
        const bv = b == null ? 1 : Number(b);
        if (!Number.isFinite(av) || !Number.isFinite(bv)) return b != null ? b : a;
        return av * bv;
    };
    const expandSegment = (seg, inheritedWeight = null) => {
        if (seg.token != null) {
            return [{ token: seg.token, weight: combineWeight(inheritedWeight, seg.weight) }];
        }
        let text = String(seg.text || "").trim();
        let weight = inheritedWeight;
        if (!text) return [];
        while (isWholeGroup(text)) {
            let inner = text.slice(1, -1).trim();
            let groupWeight = null;
            const m = /^(.*):\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*$/.exec(inner);
            if (m) { inner = m[1].trim(); groupWeight = m[2]; }
            else groupWeight = 1.1; // A1111/ComfyUI 裸括号默认 ×1.1
            weight = combineWeight(weight, groupWeight);
            text = inner;
            if (!text) return [];
        }
        const parts = splitTopCommas(text);
        if (parts.length > 1) return parts.flatMap(p => expandSegment({ text: p }, weight));
        return [{ token: text, weight }];
    };

    const entries = [];
    for (const seg of segments) {
        for (const item of expandSegment(seg, null)) {
            let token = String(item.token || "").trim();
            if (!token) continue;
            let isArtist = false;
            if (/^artist\s*:/i.test(token)) {
                isArtist = true;
                token = token.replace(/^artist\s*:\s*/i, "");
            } else if (token.startsWith("@")) {
                isArtist = true;
                token = token.slice(1).trim();
            }
            if (!token) continue;
            entries.push({
                token,
                isArtist,
                weight: item.weight,
                naiWeighted: seg.token != null && seg.weight != null,
            });
        }
    }
    /* NAI 画师串里常有不写 `artist:` 的裸画师（0.2::ratatatat74::、0.8::mx2j::）。
       识别为「连续带数字权重的 NAI 权重块」：其中只要有显式 artist: / @，同一串里
       无空格、权重 <= 1 的裸标签也按画师处理（转为 @画师 / artist:画师，或无画师时删除）。 */
    {
        let i = 0;
        while (i < entries.length) {
            if (!entries[i].naiWeighted) { i++; continue; }
            let j = i;
            while (j < entries.length && entries[j].naiWeighted) j++;
            const run = entries.slice(i, j);
            if (run.some(x => x.isArtist)) {
                for (const x of run) {
                    if (x.isArtist) continue;
                    const w = x.weight == null ? 1 : Number(x.weight);
                    if (!/\s/.test(x.token) && (!Number.isFinite(w) || w <= 1.05)) x.isArtist = true;
                }
            }
            i = j;
        }
    }

    const out = [];
    for (const item of entries) {
        if (target === "no_artist" && item.isArtist) continue;
        let token = item.token;
        // 统一去转义再转义，避免重复反斜杠
        let name = token.replace(/\\([()])/g, "$1");
        if (!/^score_\d+(?:_up)?$/i.test(name) && !/^[\^@_\-.;:]+$/.test(name)) {
            name = name.replace(/_/g, " ");
        }
        name = name.replace(/\s+/g, " ").trim();
        if (!name) continue;
        name = name.replace(/\(/g, "\\(").replace(/\)/g, "\\)");
        let tag = name;
        if (item.isArtist) {
            tag = target === "illustrious" ? `artist:${name}` : `@${name}`;
        }
        const wRaw = item.weight == null ? null : String(item.weight).trim();
        const wNum = wRaw == null ? 1 : Number(wRaw);
        if (wRaw != null && Number.isFinite(wNum) && Math.abs(wNum - 1) < 1e-6) {
            out.push(tag);
        } else if (wRaw != null) {
            const wText = Number.isFinite(wNum) ? String(Number(wNum.toFixed(3))) : wRaw;
            out.push(`(${tag}:${wText})`);
        } else {
            out.push(tag);
        }
    }
    return out.join(", ");
};

/* 面板「格式」下拉公共选项（P站 / D站 / G站共用） */
const sgPromptFormatOptions = [
    ["none", "无转换"],
    ["anima", "转为 Anima 格式"],
    ["illustrious", "转为光辉格式"],
    ["no_artist", "无画师"],
];
const sgPromptFormatTitle = "格式：无转换（保留原始提示词）；转为 Anima 格式（NAI/光辉/小马 → Anima）；转为光辉格式（NAI/Anima/小马 → 光辉）；无画师（去除提示词里的画师）";
/* 旧版默认是 anima，升级后旧节点/旧本地记忆里没带版本号的 anima 视为旧默认，迁到 none */
const SG_PROMPT_FORMAT_REV = 2;

/* D站 / G站提示词格式转换：D/G 的提示词来自 Danbooru/Gelbooru 标签串（下划线分词、画师在 artist 分类里），
   没有 NAI 权重块，也没有 Anima 图片；这里把画师分类标签按目标格式标记并统一转成模型可读的标签串：
   - none：原样保留标签串，不做格式转换
   - anima：画师 → `@name`，其余标签下划线转空格、括号转义
   - illustrious：画师 → `artist:name`，其余同上
   - no_artist：去掉画师标签，其余同上 */
const sgDgConvertPrompt = (entries, mode = "none") => {
    const list = Array.isArray(entries)
        ? entries
        : String(entries == null ? "" : entries).split(",").map(token => ({ token }));
    if (mode === "none") {
        return list.map(ent => String((ent && (ent.token ?? ent.text)) || "").trim()).filter(Boolean).join(", ");
    }
    const target = (mode === "illustrious" || mode === "no_artist") ? mode : "anima";
    const out = [];
    for (const ent of list) {
        let token = String((ent && (ent.token ?? ent.text)) || "").trim();
        if (!token) continue;
        let isArtist = Boolean(ent && ent.isArtist);
        if (/^artist\s*:/i.test(token)) {
            isArtist = true;
            token = token.replace(/^artist\s*:\s*/i, "");
        } else if (token.startsWith("@")) {
            isArtist = true;
            token = token.slice(1).trim();
        }
        if (!token) continue;
        if (target === "no_artist" && isArtist) continue;
        let name = token.replace(/\\([()])/g, "$1");
        name = name.replace(/_/g, " ").replace(/\s+/g, " ").trim();
        if (!name) continue;
        name = name.replace(/\(/g, "\\(").replace(/\)/g, "\\)");
        let tag = name;
        if (isArtist) tag = target === "illustrious" ? `artist:${name}` : `@${name}`;
        out.push(tag);
    }
    return out.join(", ");
};

/* 把 C站图片 meta 里的两份资源清单合并成完整清单（对齐 C站网页「Resources used」的 5 个模型）：
   - meta.civitaiResources：带 modelVersionId 和 weight，但经常只列了部分模型
     （实测某图网页显示 5 个模型，civitaiResources 里只有 3 个 LoRA，少了底模和另一个 LoRA）
   - meta.resources：来自图片元数据，按自身/哈希列出全部用到的模型（name / hash / type），但没有 weight 和 versionId
   做法：以 civitaiResources 为骨架，按「同类型顺序」把 meta.resources 依次配对补上 name/hash；
   对不上的（如底模 checkpoint、没写进 civitaiResources 的 LoRA）补成新条目，交给后端按 hash 反查模型信息。 */
const mergeCivResources = (civMeta, civItem) => {
    const normType = (t) => {
        const s = String(t || "").toLowerCase();
        if (s === "model" || s === "checkpoint" || s === "checkpointmerged") return "checkpoint";
        if (s === "lora" || s === "locon" || s === "dora" || s === "lycoris") return "lora";
        return s;
    };
    /* 老版本列表数据里 meta 可能是 { id, meta:{...} } 两层：统一剥成内层再用 */
    if (civMeta && typeof civMeta === "object" && typeof civMeta.prompt !== "string" && civMeta.meta && typeof civMeta.meta === "object") {
        civMeta = civMeta.meta;
    }
    if (civItem && typeof civItem === "object") {
        const im = civItem.meta;
        if (im && typeof im === "object" && typeof im.prompt !== "string" && im.meta && typeof im.meta === "object") civMeta = im.meta;
    }
    const primary = Array.isArray(civMeta && civMeta.civitaiResources) ? civMeta.civitaiResources.filter(Boolean) : [];
    const extra = Array.isArray(civMeta && civMeta.resources) ? civMeta.resources.filter(Boolean) : [];
    const out = primary.map(r => Object.assign({}, r, { type: normType(r.type || "lora") }));
    const freeByType = new Map();
    out.forEach((r, i) => {
        if (!freeByType.has(r.type)) freeByType.set(r.type, []);
        freeByType.get(r.type).push(i);
    });
    extra.forEach((ex) => {
        const t = normType(ex.type);
        const queue = freeByType.get(t) || [];
        if (queue.length) {
            const target = out[queue.shift()];
            if (!target.name && ex.name) target.name = ex.name;
            if (!target.hash && ex.hash) target.hash = ex.hash;
            return;
        }
        const entry = { type: t };
        if (ex.name) entry.name = ex.name;
        if (ex.hash) entry.hash = ex.hash;
        out.push(entry);
    });
    /* 图片源元数据里的 models（ComfyUI 图片常只有这个，没有 civitaiResources/resources）+ Model（底模展示名）：
       例如 150877828 的 meta.models = ["gonzaLomoKrea2_v50_fp8.safetensors"]、meta.Model = "GonzaLomo Krea 2"。
       图片源信息优先：这里能凑出资源就不需要退回工作流解析。 */
    const modelsList = Array.isArray(civMeta && civMeta.models) ? civMeta.models.filter(Boolean) : [];
    const hasName = (nm) => {
        const stripExt = (s) => String(s || "").replace(/\\/g, "/").split("/").pop().toLowerCase().replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
        const k = stripExt(nm);
        if (!k) return true;
        return out.some((r) => {
            const rn = stripExt((r && (r.name || r.fileName || r.modelName)) || "");
            return rn && rn === k;
        });
    };
    modelsList.forEach((m) => {
        const nm = (typeof m === "string") ? m : (m && (m.name || m.fileName || m.modelName)) || "";
        if (!nm || hasName(nm)) return;
        const explicit = (m && typeof m === "object" && m.type) ? normType(m.type) : "";
        let t = explicit;
        if (!t) {
            const s = String(nm).toLowerCase();
            if (/lora|locon|dora|lycoris/.test(s)) t = "lora";
            else if (/(^|[\\/_.\-])(vae|clip|text[_-]?encoder|t5|umt5)([\\/_.\-]|$)/.test(s)) t = "other";
            else t = "checkpoint";
        }
        out.push({ type: t, name: nm });
    });
    /* meta.additionalResources：C站 外部生成器（COMFY）上传时，除底模外把额外 LoRA 写在这里
       （[{name, type, strength}]，如 151683853 的 VESSAGO-KREA-V1 / Somnium in Somnio）。
       图片源信息优先，直接并进资源清单（strength 映射为弹窗里的权重 weight）。 */
    const addl = Array.isArray(civMeta && civMeta.additionalResources) ? civMeta.additionalResources.filter(Boolean) : [];
    addl.forEach((ar) => {
        const nm = (typeof ar === "string") ? ar : (ar && (ar.name || ar.fileName || ar.modelName)) || "";
        if (!nm || hasName(nm)) return;
        const t = normType((ar && typeof ar === "object" && ar.type) ? ar.type : "lora") || "lora";
        const entry = { type: t, name: nm };
        if (ar && typeof ar === "object") {
            const w = (ar.strength !== undefined) ? ar.strength : ar.weight;
            if (w !== undefined && w !== null) entry.weight = w;
        }
        out.push(entry);
    });
    const modelDisplay = (civMeta && typeof civMeta.Model === "string") ? civMeta.Model.trim() : "";
    if (modelDisplay) {
        const hasCkpt = out.some((r) => {
            const t = String(r.type || "").toLowerCase();
            if (t === "checkpoint" || t === "checkpointmerged" || t === "model" || t === "unet") return true;
            const n = String(r.name || "").toLowerCase();
            return !/lora|locon|dora|lycoris/.test(n) && !/(^|[\\/_.\-])(vae|clip|text[_-]?encoder|t5)([\\/_.\-]|$)/.test(n);
        });
        if (!hasCkpt) out.push({ type: "checkpoint", name: modelDisplay });
    }
    /* 顶层 modelVersionIds（图片关联的 Civitai 模型版本）：很多图 meta 里没有 civitaiResources，
       但这里列了用到的版本号（如 153123976 有 5 个），交给后端按 versionId 反查模型信息 */
    const mvIds = Array.isArray(civItem && civItem.modelVersionIds) ? civItem.modelVersionIds : [];
    const hasMv = new Set(out.map((r) => String(r.modelVersionId || "")).filter(Boolean));
    mvIds.forEach((id) => {
        const sid = String(id || "").trim();
        if (!/^\d+$/.test(sid) || hasMv.has(sid)) return;
        hasMv.add(sid);
        out.push({ type: "model", modelVersionId: sid });
    });
    /* 外部生成器上传的图：meta 是 { id, meta } 新格式且内层只有 steps/prompt 等，没带资源清单，
       但顶层 baseModel 标了底模（如 "Krea 2" → 网页显示 Resources used: Krea 2 Raw CHECKPOINT）。
       只在这种「新格式 meta 且完全无资源」的情况下用 baseModel 兜底，避免给普通无资源图（该显示 M 按钮的）乱加按钮。 */
    const nestedMeta = !!((civItem && civItem.meta && civItem.meta._civ_nested_meta)
        || (civItem && civItem.meta && typeof civItem.meta === "object"
            && typeof civItem.meta.prompt !== "string" && civItem.meta.meta && typeof civItem.meta.meta === "object"));
    const baseModelName = (civItem && typeof civItem.baseModel === "string") ? civItem.baseModel.trim() : "";
    if (!out.length && nestedMeta && baseModelName) {
        out.push({ type: "checkpoint", name: baseModelName, _fromBaseModel: true });
    }
    return out;
};

/* 把 C站卡片的 civMeta.comfy 工作流转成 .json File（交给 MA-Loader「LORA 串导入」解析用）；没有/解析失败返回 null */
const civWorkflowFile = (workflowRaw, imageId) => {
    const parseMaybe = (v) => {
        if (v && typeof v === "object") return v;
        if (typeof v !== "string") return null;
        const s = v.trim();
        if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
        try { return JSON.parse(s.replace(/:\s*(undefined|NaN)/g, ": null")); } catch (e) { return null; }
    };
    try {
        const raw = parseMaybe(workflowRaw);
        if (!raw || typeof raw !== "object") return null;
        // Civitai 的 meta.comfy 是 { prompt, workflow } 外壳（字段有时是 JSON 字符串），
        // workflow 经常是 null：有 UI workflow 用 workflow，否则退回 API prompt（两者 MA-Loader 都能解析）
        let wf = parseMaybe(raw.workflow);
        if (!wf) wf = parseMaybe(raw.prompt);
        if (!wf) wf = raw;
        if (!wf || typeof wf !== "object") return null;
        return new File([JSON.stringify(wf)], `civitai_${imageId || "workflow"}.json`, { type: "application/json" });
    } catch (e) { return null; }
};

/* 从 C站图片的 civMeta.comfy 工作流里拿底模（Checkpoint / UNet）资源条目：
   不在本插件重复实现解析——直接调用 lyw-MA-Loader 的公共接口 window.__lywMALoader.parseBaseModels
   （和 MA「LORA 串导入」弹窗里的底模解析是同一套逻辑）。
   图片源元数据里一个模型都没有、但工作流里有底模时用它兜底，让卡片显示「查找模型」按钮（而不是 M 按钮）。
   返回 [{ type: "checkpoint", name }] */
const civWorkflowBaseResources = (workflowRaw) => {
    if (!workflowRaw) return [];
    const ma = (typeof window !== "undefined" && window.__lywMALoader) || null;
    if (!ma || typeof ma.parseBaseModels !== "function") return [];
    try {
        return (ma.parseBaseModels(workflowRaw) || []).map(b => ({ type: "checkpoint", name: b.name }));
    } catch (e) { return []; }
};

/* C站卡片「查找模型」按钮的结果弹窗：列全「使用到的模型」（底模 + 全部 LoRA），
   - 本地是否已安装：LoRA 交给 lyw-MA-Loader 的本地匹配机制（window.__lywMALoader.resolveLoraName，
     和它的「LORA 串导入」同一套精确/相似度匹配），底模用它的基础模型清单匹配；MA-Loader 没装时退回后端 exists
   - 未安装：显示「下载」按钮（走 C站 后端 download_model / 进度 / 取消，完成后原地变「已安装」）
   - 标题栏「MA加载器」：带 <lora:...> 串打开 lyw-MA-Loader 的「LORA 串导入」弹窗并自动解析 */
const showCivResourcesDialog = async (resources, imageId, workflowRaw) => {
    document.querySelectorAll(".lywma-danbooru-civ-res-overlay").forEach(el => el.remove());
    const dlTimers = [];
    const overlay = $el("div.lywma-danbooru-civ-res-overlay");
    const box = $el("div.lywma-danbooru-civ-res-box");
    const closeBtn = $el("button.lywma-danbooru-civ-res-close", { title: "关闭", textContent: "×" });
    /* 标题栏「图片源地址」：等同卡片上的「打开图片源地址」按钮，直接跳这张图在 Civitai 的图片页 */
    const imgSrcId = imageId ? String(imageId) : "";
    const srcPageBtn = $el("button.lywma-danbooru-civ-res-mabtn.lywma-danbooru-civ-res-srcpage", {
        textContent: "图片源地址",
        title: imgSrcId ? "在新标签页打开该图片的 Civitai 源地址" : "缺少图片 ID，无法打开源地址",
    });
    if (imgSrcId) {
        srcPageBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            try { window.open(`https://civitai.com/images/${imgSrcId}`, "_blank"); } catch (e) { /* ignore */ }
        });
    } else {
        srcPageBtn.disabled = true;
        srcPageBtn.classList.add("disabled");
    }
    const maBtn = $el("button.lywma-danbooru-civ-res-mabtn", {
        textContent: "MA加载器解析",
        title: "打开 lyw-MA-Loader 的「LORA 串导入」并自动解析这些 LoRA",
    });
    const head = $el("div.lywma-danbooru-civ-res-head", {}, [
        $el("span", { textContent: "使用到的模型" }),
        $el("div.lywma-danbooru-civ-res-headbtns", {}, [srcPageBtn, maBtn, closeBtn]),
    ]);
    const list = $el("div.lywma-danbooru-civ-res-list", {}, [$el("div.lywma-danbooru-civ-res-tip", { textContent: "正在查询模型信息…" })]);
    box.append(head, list);
    overlay.append(box);
    document.body.append(overlay);
    /* 弹窗可拖动 + 记忆位置（maStore），且始终限制在视口内不超出屏幕 */
    const CIV_POS_KEY = "danbooru_civ_res_dialog_pos";
    const clampBoxPos = (left, top) => {
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 720;
        const w = box.offsetWidth || 560;
        const h = box.offsetHeight || 320;
        return {
            left: Math.max(0, Math.min(left, Math.max(0, vw - w))),
            top: Math.max(0, Math.min(top, Math.max(0, vh - h))),
        };
    };
    const applyBoxPos = (left, top) => {
        const p = clampBoxPos(left, top);
        box.style.position = "fixed";
        box.style.margin = "0";
        box.style.left = p.left + "px";
        box.style.top = p.top + "px";
        return p;
    };
    let civPosSaved = null;
    try {
        const s = JSON.parse(maStore.getItem(CIV_POS_KEY) || "null");
        if (s && Number.isFinite(s.left) && Number.isFinite(s.top)) {
            civPosSaved = s;
            applyBoxPos(s.left, s.top);
        }
    } catch (e) { /* ignore */ }
    /* 拖动：按住标题栏空白处拖（按钮上按下不触发），松手后记忆位置 */
    let civDrag = null;
    head.style.cursor = "move";
    head.style.userSelect = "none";
    head.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        if (ev.target && ev.target.closest && ev.target.closest("button")) return;
        const rect = box.getBoundingClientRect();
        civDrag = { sx: ev.clientX, sy: ev.clientY, left: rect.left, top: rect.top, pid: ev.pointerId };
        try { head.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
        ev.preventDefault();
    });
    head.addEventListener("pointermove", (ev) => {
        if (!civDrag) return;
        applyBoxPos(civDrag.left + (ev.clientX - civDrag.sx), civDrag.top + (ev.clientY - civDrag.sy));
    });
    const endCivDrag = (ev) => {
        if (!civDrag) return;
        try { head.releasePointerCapture(civDrag.pid); } catch (e) { /* ignore */ }
        civDrag = null;
        try {
            const r = box.getBoundingClientRect();
            maStore.setItem(CIV_POS_KEY, JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top) }));
        } catch (e) { /* ignore */ }
    };
    head.addEventListener("pointerup", endCivDrag);
    head.addEventListener("pointercancel", endCivDrag);
    /* 窗口尺寸变化时把弹窗重新夹回视口内 */
    const onCivResize = () => {
        const r = box.getBoundingClientRect();
        applyBoxPos(r.left, r.top);
    };
    window.addEventListener("resize", onCivResize);
    const onKey = (ev) => { if (ev.key === "Escape") close(); };
    const close = () => {
        document.removeEventListener("keydown", onKey, true);
        window.removeEventListener("resize", onCivResize);
        dlTimers.forEach(id => clearInterval(id));
        dlTimers.length = 0;
        overlay.remove();
        /* 关掉本弹窗时，把还藏在后台预加载的 MA 弹窗一并清掉，避免残留 */
        const preMa = document.querySelector(".mpl-lorastring-overlay");
        if (preMa && preMa.__mplPreloaded === true) preMa.remove();
    };
    document.addEventListener("keydown", onKey, true);
    closeBtn.addEventListener("click", (ev) => { ev.stopPropagation(); close(); });
    overlay.addEventListener("click", (ev) => { if (ev.target === overlay) close(); });

    const ma = (typeof window !== "undefined" && window.__lywMALoader) || null;
    const maResolveLora = (ma && typeof ma.resolveLoraName === "function") ? ma.resolveLoraName.bind(ma) : null;
    const maResolveBase = (ma && typeof ma.resolveBaseModelName === "function") ? ma.resolveBaseModelName.bind(ma) : null;
    const maOpenImport = (ma && typeof ma.openLoraStringImport === "function") ? ma.openLoraStringImport.bind(ma) : null;
    if (!maOpenImport) {
        maBtn.disabled = true;
        maBtn.title = "未检测到 lyw-MA-Loader 插件（或版本过旧）";
        maBtn.classList.add("disabled");
    }
    const isLoraType = (t) => ["lora", "locon", "dora", "lycoris"].indexOf(String(t || "").toLowerCase()) >= 0;
    const isCkptType = (t) => ["checkpoint", "checkpointmerged", "model"].indexOf(String(t || "").toLowerCase()) >= 0;
    const stemOf = (s) => String(s || "").replace(/\\/g, "/").split("/").pop()
        .replace(/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i, "");
    const loraEntries = [];   // 给「MA加载器」按钮拼 <lora:...> 串：{ name, weight }
    const baseModelEntries = [];   // 同一次解析的底模清单（仅展示）：{ name, kind }
    let maRefreshed = false;
    const ensureMaLorasFresh = async () => {
        if (!ma || maRefreshed || typeof ma.refreshLocalLoras !== "function") return;
        maRefreshed = true;
        try { await ma.refreshLocalLoras(); } catch (e) { /* ignore */ }
    };

    const DL_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.6v6.8"/><path d="M4.9 6.6 8 9.7l3.1-3.1"/><path d="M3 12.6h10"/></svg>';
    const fmtW = (v) => {
        const n = parseFloat(v);
        return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "1";
    };

    try {
        /* 模型信息查询 与 MA-Loader 重扫本机名单 并行跑：后者不再排在查询之后拖慢显示 */
        const maRefreshing = ensureMaLorasFresh();
        const resp = await maFetch("/malora_civitai/get_resource_info", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ resources, image_id: imageId || "" }),
        });
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const info = await resp.json();
        const rows = Array.isArray(info) ? info : (info && Array.isArray(info.resources) ? info.resources : []);
        list.textContent = "";
        if (!rows.length) {
            list.append($el("div.lywma-danbooru-civ-res-tip", { textContent: "没有查到模型资源信息" }));
            return;
        }
        await maRefreshing;

        /* 下载完成 / 本地已有 → 在「操作位」里放统一的「已安装」标记 */
        const setInstalled = (slot, localName) => {
            const ctrlEl = slot.parentElement;
            if (ctrlEl) ctrlEl.classList.remove("lywma-danbooru-civ-res-ctrl-busy");
            slot.textContent = "";
            const pill = $el("span.lywma-danbooru-civ-res-state.exists", { textContent: "已安装" });
            if (localName) pill.title = "本地文件：" + localName;
            slot.append(pill);
        };

        const startDownload = async (r, slot, installedHint) => {
            const versionId = r.modelVersionId;
            const rawType = String(r.modelType || r.type || "lora").toLowerCase();
            const dlType = rawType === "model" ? "checkpoint" : rawType;
            const fill = $el("div.lywma-danbooru-civ-res-progfill");
            const txt = $el("span.lywma-danbooru-civ-res-progtxt", { textContent: "0%" });
            const prog = $el("div.lywma-danbooru-civ-res-prog", {}, [$el("div.lywma-danbooru-civ-res-progtrack", {}, [fill]), txt]);
            const cancelBtn = $el("button.lywma-danbooru-civ-res-btn.lywma-danbooru-civ-res-cancel", { textContent: "取消", title: "取消下载" });
            slot.textContent = "";
            if (slot.parentElement) slot.parentElement.classList.add("lywma-danbooru-civ-res-ctrl-busy");
            slot.append(prog, cancelBtn);
            const fail = (msg) => {
                slot.textContent = "";
                if (slot.parentElement) slot.parentElement.classList.add("lywma-danbooru-civ-res-ctrl-busy");
                const err = $el("span.lywma-danbooru-civ-res-state.missing", { textContent: msg });
                const retry = $el("button.lywma-danbooru-civ-res-dlbtn", { title: "重试下载" });
                retry.innerHTML = DL_ICON;
                retry.addEventListener("click", (ev) => { ev.stopPropagation(); startDownload(r, slot, installedHint); });
                slot.append(err, retry);
            };
            try {
                const dlResp = await maFetch("/malora_civitai/download_model", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ version_id: versionId, type: dlType, file_name: r.fileName || "" }),
                });
                if (dlResp.status === 401) throw new Error("需要 C站 API Key");
                const dlData = await dlResp.json();
                if (dlData.status === "already_exists") { setInstalled(slot, installedHint); return; }
                if (dlData.status !== "starting") throw new Error(dlData.message || "启动下载失败");
                const taskId = dlData.task_id;
                cancelBtn.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    maFetch("/malora_civitai/cancel_download", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ task_id: taskId }),
                    }).catch(() => {});
                });
                const timer = setInterval(async () => {
                    try {
                        const pr = await maFetch("/malora_civitai/download_progress?task_id=" + encodeURIComponent(taskId));
                        if (!pr.ok) throw new Error("HTTP " + pr.status);
                        const pd = await pr.json();
                        if (pd.status === "downloading" || pd.status === "cancelling") {
                            const pct = pd.total_size > 0 ? (pd.progress / pd.total_size) * 100 : 0;
                            fill.style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + "%";
                            txt.textContent = pd.status === "cancelling"
                                ? "取消中…"
                                : `${pct.toFixed(0)}% (${(pd.progress / 1048576).toFixed(1)}/${(pd.total_size / 1048576).toFixed(1)}MB)`;
                            return;
                        }
                        clearInterval(timer);
                        if (pd.status === "completed") {
                            /* 下载完：原地变「已安装」，顺手让 MA-Loader 重扫本机 LoRA 名单 */
                            setInstalled(slot, r.fileName || installedHint);
                            try { ma && typeof ma.refreshLocalLoras === "function" && ma.refreshLocalLoras(); } catch (e) { /* ignore */ }
                        } else if (pd.status === "cancelled") {
                            fail("已取消");
                        } else {
                            fail("下载失败");
                        }
                    } catch (e) {
                        clearInterval(timer);
                        fail("下载失败");
                    }
                }, 1000);
                dlTimers.push(timer);
            } catch (e) {
                fail((e && e.message) ? String(e.message).slice(0, 24) : "下载失败");
            }
        };

        /* 按类型分组：基础模型（Checkpoint）/ LoRA 模型 / 其他资源 */
        const buckets = { ckpt: [], lora: [], other: [] };
        const TYPE_LABEL = { checkpoint: "CHECKPOINT", checkpointmerged: "CHECKPOINT", model: "CHECKPOINT", lora: "LORA", locon: "LORA", dora: "LORA", lycoris: "LORA" };

        for (const r of rows) {
            const name = r.modelName || r.name || (r.modelVersionId ? `未知模型（版本 ID ${r.modelVersionId}）` : "未知模型");
            const rType = String(r.modelType || r.type || "").toLowerCase();
            const isLora = isLoraType(rType);
            const vid = r.modelVersionId;
            const srcUrl = r.modelId
                ? `https://civitai.com/models/${r.modelId}${vid ? `?modelVersionId=${vid}` : ""}`
                : (vid ? `https://civitai.com/models?modelVersionId=${vid}` : "");
            const subParts = [];
            if (r.fileName) subParts.push(r.fileName);
            if (r.fileSizeKB) {
                const mb = r.fileSizeKB / 1024;
                subParts.push(mb >= 1024 ? (mb / 1024).toFixed(2) + " GB" : mb.toFixed(1) + " MB");
            }
            /* 模型名：有 Civitai 原址时可点击直接跳到模型页（和 C站 网页的「Resources used」一样） */
            const nameEl = srcUrl
                ? $el("a.lywma-danbooru-civ-res-name", {
                    textContent: name,
                    href: srcUrl,
                    target: "_blank",
                    rel: "noopener",
                    title: "在 Civitai 打开该模型原址：" + srcUrl,
                    onclick: (ev) => ev.stopPropagation(),
                })
                : $el("span.lywma-danbooru-civ-res-name", { textContent: name });
            if (srcUrl) {
                nameEl.style.textDecoration = "underline";
                nameEl.style.textUnderlineOffset = "2px";
                nameEl.style.cursor = "pointer";
            }
            const infoEl = $el("div.lywma-danbooru-civ-res-info", {}, [nameEl]);
            if (subParts.length) infoEl.append($el("span.lywma-danbooru-civ-res-sub", { textContent: subParts.join(" · ") }));

            /* —— 本地匹配：优先走 lyw-MA-Loader 的本地匹配机制，没装 MA-Loader 才用后端 exists —— */
            let installed = !!r.exists;
            let localName = installed ? (r.fileName || "") : "";
            const nameCands = [];
            [r.fileName, r.name, r.modelName].forEach((v) => {
                if (!v) return;
                const s = stemOf(v);
                if (s && nameCands.indexOf(s) < 0) nameCands.push(s);
                if (v && nameCands.indexOf(v) < 0) nameCands.push(v);
            });
            if (!installed && isLora && maResolveLora) {
                for (const c of nameCands) {
                    try {
                        const got = maResolveLora(c);
                        if (got && got.found) { installed = true; localName = got.name || ""; break; }
                    } catch (e) { /* ignore */ }
                }
            } else if (!installed && isCkptType(rType) && maResolveBase) {
                for (const c of nameCands) {
                    try {
                        const got = await maResolveBase(c);
                        if (got && got.found) { installed = true; localName = got.name || ""; break; }
                    } catch (e) { /* ignore */ }
                }
            }

            const weightVal = isLora ? fmtW(r.weight) : "";
            if (isLora) {
                /* 拼 <lora:名字:权重:权重> 给 MA-Loader 用：优先本机已定位到的文件名，其次下载文件名，再次资源名 */
                const loraName = (installed && localName) ? localName : (stemOf(r.fileName) || r.name || r.modelName || "");
                const wNum = parseFloat(r.weight);
                const w = Number.isFinite(wNum) ? Math.max(-10, Math.min(10, Math.round(wNum * 100) / 100)) : 1;
                if (loraName) loraEntries.push({ name: loraName, weight: w });
            } else if (isCkptType(rType) || /unet|diffusion/i.test(rType)) {
                const baseName = r.fileName || r.name || r.modelName || "";
                if (baseName) baseModelEntries.push({ name: baseName, kind: /unet|diffusion/i.test(rType) ? "UNet" : "Checkpoint" });
            }

            /* 右侧：[操作位: 下载圆钮/已安装/进度] [类型标签] [权重框(仅LoRA)] —— 参考 C站 资源清单样式
               （模型名文字本身已可点击跳转 Civitai 原址，不再单列「打开原址」图标） */
            const slot = $el("div.lywma-danbooru-civ-res-slot");
            const ctrl = $el("div.lywma-danbooru-civ-res-ctrl", {}, [slot]);
            if (installed) {
                setInstalled(slot, localName);
            } else if (r.modelVersionId) {
                const dlBtn = $el("button.lywma-danbooru-civ-res-dlbtn", { title: "从 Civitai 下载到本地模型目录" });
                dlBtn.innerHTML = DL_ICON;
                dlBtn.addEventListener("click", (ev) => { ev.stopPropagation(); startDownload(r, slot, r.fileName || ""); });
                slot.append(dlBtn);
            } else {
                slot.append($el("span.lywma-danbooru-civ-res-state.missing", { textContent: "未查到", title: "后端没查到该资源的模型版本信息，暂时无法下载" }));
            }
            const typeLabel = TYPE_LABEL[rType] || (rType ? rType.toUpperCase() : "MODEL");
            const isCkpt = isCkptType(rType);
            ctrl.append($el("span.lywma-danbooru-civ-res-type" + (isCkpt ? ".ckpt" : ""), { textContent: typeLabel }));
            /* 权重框：只有 LoRA 行有；CHECKPOINT 胶囊直接贴行右缘，和权重框右缘对齐 */
            if (isLora) ctrl.append($el("span.lywma-danbooru-civ-res-weight", { textContent: weightVal, title: "权重 " + weightVal }));

            const itemEl = $el("div.lywma-danbooru-civ-res-item", {}, [infoEl, ctrl]);
            if (isLora) buckets.lora.push(itemEl);
            else if (isCkptType(rType)) buckets.ckpt.push(itemEl);
            else buckets.other.push(itemEl);
        }

        /* 分类渲染：基础模型在最上面，其次是 LoRA 模型，最后兜底「其他资源」 */
        const sections = [
            { title: "基础模型", items: buckets.ckpt },
            { title: "LoRA 模型", items: buckets.lora },
            { title: "其他资源", items: buckets.other },
        ];
        sections.forEach((sec) => {
            if (!sec.items.length) return;
            list.append($el("div.lywma-danbooru-civ-res-sec", {}, [
                $el("span.lywma-danbooru-civ-res-secname", { textContent: sec.title }),
                $el("span.lywma-danbooru-civ-res-seccnt", { textContent: String(sec.items.length) }),
            ]));
            sec.items.forEach((el) => list.append(el));
        });

        /* 这张卡片自带的 ComfyUI 工作流（和卡片左上角「在新工作流中打开」按钮取的是同一份 civMeta.comfy）：
           「MA加载器解析」优先用它——包成 .json 文件交给 MA-Loader 自己解析（等同拖入工作流 JSON） */
        const wfFileKey = `wf:civ_${imageId || "x"}`;
        const wfFile = civWorkflowFile(workflowRaw, imageId);
        if (wfFile) {
            maBtn.title = "把这张图的工作流交给 lyw-MA-Loader 的「LORA 串导入」自动解析（没有工作流时用 LoRA 串）";
        }

        /* 「MA加载器」：打开 lyw-MA-Loader 的「LORA 串导入」并自动解析；
           有工作流 → 优先传工作流文件；没有 → 带 <lora:...> 串。
           打开后这个弹窗要关掉（我们的 z-index 比 MA 弹窗高，不关会盖住它） */
        const buildLoraString = () => loraEntries.map(e => `<lora:${e.name}:${e.weight.toFixed(2)}:${e.weight.toFixed(2)}>`).join(" ");
        const fallbackLoraText = buildLoraString();
        const maHasContent = () => !!(wfFile || loraEntries.length);
        /* 弹窗一打开就在后台预加载 MA-Loader 的「LORA 串导入」弹窗（隐藏着先把解析/本机匹配/缺失预搜跑完），
           等用户真想点「MA加载器」时直接显示出来，不再等构建和匹配 */
        if (maOpenImport && maHasContent()) {
            const preloadText = wfFile ? wfFileKey : buildLoraString();
            const kickPreload = () => {
                /* 用户可能已经手动关了弹窗或已经点了 MA 按钮，这时别再预加载 */
                if (!document.body.contains(overlay)) return;
                const oldMa = document.querySelector(".mpl-lorastring-overlay");
                if (oldMa) {
                    if (oldMa.__mplPreloaded !== true) return;   // 用户已经真正打开了 MA 弹窗，不动它
                    if (String(oldMa.__mplPreloadText || "") === preloadText) return;   // 同内容已预加载好
                    oldMa.remove();   // 上一张卡片的旧预加载，换成本卡片的
                }
                try {
                    if (wfFile) maOpenImport({ files: [wfFile], preload: true, preloadKey: wfFileKey, fallbackText: fallbackLoraText, fallbackBaseModels: baseModelEntries });
                    else maOpenImport({ text: preloadText, preload: true, fallbackBaseModels: baseModelEntries });
                } catch (e) { /* ignore */ }
            };
            if (typeof requestIdleCallback === "function") requestIdleCallback(kickPreload, { timeout: 800 });
            else setTimeout(kickPreload, 60);
        }
        maBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (!maOpenImport) return;
            if (!maHasContent()) {
                maBtn.title = "这张图没有工作流 / LoRA 资源可导入";
                return;
            }
            try {
                if (wfFile) maOpenImport({ files: [wfFile], preloadKey: wfFileKey, fallbackText: fallbackLoraText, fallbackBaseModels: baseModelEntries });
                else maOpenImport({ text: buildLoraString(), fallbackBaseModels: baseModelEntries });
            } finally { close(); }
        });
        /* 渲染完成后内容变高，把弹窗重新夹回视口内（避免记忆的位置把弹窗顶出屏幕） */
        {
            const r = box.getBoundingClientRect();
            applyBoxPos(r.left, r.top);
        }
    } catch (e) {
        list.textContent = "";
        list.append($el("div.lywma-danbooru-civ-res-tip", { textContent: "查询模型资源失败：" + (e && e.message ? e.message : e) }));
    }
};

app.registerExtension({
    name: "LYW.MA.SuperGallery.BooruGallery",
    async setup() {
        const originalQueuePrompt = app.queuePrompt;
        const active = node => (node?.mode ?? 0) === 0 && node?.graph &&
            (node.graph === app.graph || node.graph?.getRootGraph?.() === app.graph);
        app.queuePrompt = function (...args) {
            if (![...galleryQueuePreparers.keys()].some(active)) return originalQueuePrompt.apply(this, args);
            const queuedRun = galleryQueueChain.then(async () => {
                const enabledPreparers = Array.from(galleryQueuePreparers.entries())
                    .filter(([node]) => active(node))
                    .map(([, prepare]) => prepare());
                await Promise.all(enabledPreparers);
                return originalQueuePrompt.apply(this, args);
            });
            galleryQueueChain = queuedRun.catch(() => undefined);
            return queuedRun;
        };
        logger.info('[Queue] 已安装画廊入队前数据准备钩子');
    },
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name === "SuperGalleryNode") {
            // 使用全局多语言系统（danbooru命名空间）
            const t = (key) => globalMultiLanguageManager.t(`danbooru.${key}`);

            // 本地存储函数
            const saveToLocalStorage = (key, value) => {
                try {
                    maStore.setItem(`danbooru_gallery_${key}`, JSON.stringify(value));
                } catch (e) {
                    logger.warn(`[Danbooru Gallery] Failed to save to maStore: ${key}`, e);
                }
            };

            const loadFromLocalStorage = (key, defaultValue) => {
                try {
                    const item = maStore.getItem(`danbooru_gallery_${key}`);
                    return item ? JSON.parse(item) : defaultValue;
                } catch (e) {
                    logger.warn(`[Danbooru Gallery] Failed to load from maStore: ${key}`, e);
                    return defaultValue;
                }
            };

            /* NSFW 模糊：默认识别每个面板自己的开关状态；可选在刷新/重启时统一所有面板 */
            const NSFW_BLUR_STORAGE_KEY = "nsfw_blur_enabled";
            const NSFW_BLUR_UNIFY_ON_RELOAD_KEY = "nsfw_blur_unify_on_reload";

            // 比较两个标签字符串是否相同（忽略标签顺序）
            const compareTagStrings = (str1, str2) => {
                // 处理null、undefined和空字符串的情况
                if (!str1 && !str2) return true;
                if (!str1 || !str2) return false;

                // 分割、排序、比较
                const tags1 = str1.trim().split(/\s+/).filter(t => t).sort();
                const tags2 = str2.trim().split(/\s+/).filter(t => t).sort();

                // 数量不同直接返回false
                if (tags1.length !== tags2.length) return false;

                // 逐个比较标签
                return tags1.every((tag, index) => tag === tags2[index]);
            };

            const onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                onNodeCreated?.apply(this, arguments);
                this.setSize([780, 938]);

                // 保存节点实例引用
                const nodeInstance = this;

                // 存储每张图片的原始标签数据，用于重置和编辑状态判断
                const originalPostCache = {};

                // 创建隐藏的 selection_data widget（仍保留用于兼容/回退）
                const selectionWidget = this.addWidget("text", "selection_data", JSON.stringify({}), () => { }, {
                    serialize: true // 确保序列化
                });

                // 确保widget不可见
                if (selectionWidget) {
                    guardSelection(selectionWidget);
                    selectionWidget.computeSize = () => [0, -4]; // 返回0宽度和负高度来隐藏
                    selectionWidget.draw = () => { }; // 覆盖draw方法，不绘制任何内容
                    selectionWidget.type = "hidden"; // 设置为隐藏类型
                    Object.defineProperty(selectionWidget, 'hidden', { value: true, writable: false }); // 标记为隐藏
                }

                // 创建隐藏的 filter_data widget
                const filterWidget = this.addWidget("text", "filter_data", JSON.stringify({ startTime: null, endTime: null, startPage: null }), () => { }, {
                    serialize: true // 确保序列化
                });

                /* 收藏夹模式下「排序 / 时间 / 分级」是否被锁掉（提前声明，fetch 层要读它） */
                let favoritesLocked = null;
                /* P站提示词格式（none / anima / illustrious / no_artist；每个节点独立，控件初始化/节点状态恢复时同步） */
                let pixivPromptFormat = "none";
                /* D/G 站提示词格式（同一套选项，但转换走 Danbooru/Gelbooru 标签串适配） */
                let dgPromptFormat = "none";

                // 确保widget不可见
                if (filterWidget) {
                    filterWidget.computeSize = () => [0, -4];
                    filterWidget.draw = () => { };
                    filterWidget.type = "hidden";
                    Object.defineProperty(filterWidget, 'hidden', { value: true, writable: false });
                }

                /* ===== 节点级 UI 状态（随工作流 node.properties 持久化）=====
                   站源/选项归属于「节点自己」：同一个工作流里的不同节点可以各自选各自的站源，
                   刷新浏览器 / 切换工作流 / 重启 ComfyUI 后按各自 properties 恢复。
                   maStore 只作为新节点的默认值与兜底。 */
                const NODE_STATE_PROP = "sg_ui_state";
                let appReady = false; // initializeApp 完成首次加载后置 true
                const readNodeUiState = () => {
                    try {
                        const st = nodeInstance.properties && nodeInstance.properties[NODE_STATE_PROP];
                        return (st && typeof st === "object") ? st : null;
                    } catch (e) { return null; }
                };
                const writeNodeUiState = (patch) => {
                    try {
                        if (!nodeInstance.properties) nodeInstance.properties = {};
                        const prev = readNodeUiState() || {};
                        nodeInstance.properties[NODE_STATE_PROP] = cleanGalleryValue(Object.assign({}, prev, patch));
                        try { app.graph?.change?.(); } catch (e) { /* 忽略 */ }
                        try { nodeInstance.setDirtyCanvas?.(true, true); } catch (e) { /* 忽略 */ }
                    } catch (e) { /* 忽略 */ }
                };

                /* sg-dom-panel：低缩放时被 zoom_hide.js 整块 display:none 的标记 */
                const container = $el("div.lywma-danbooru-gallery.sg-scope.sg-dom-panel");
                container.style.boxSizing = "border-box";

                // 添加错误显示区域
                const errorDisplay = $el("div.lywma-danbooru-error-display", {
                    style: {
                        display: "none",
                        color: "#dc3545",
                        marginBottom: "10px",
                        padding: "8px 12px",
                        border: "1px solid #dc3545",
                        borderRadius: "4px",
                        backgroundColor: "rgba(220, 53, 69, 0.1)",
                        fontSize: "14px",
                        fontWeight: "500"
                    }
                });
                container.appendChild(errorDisplay);

                // 添加tag提示显示区域
                const tagHintDisplay = $el("div.lywma-danbooru-tag-hint-display", {
                    style: {
                        display: "none",
                        color: "#17a2b8",
                        marginBottom: "5px",
                        padding: "6px 10px",
                        border: "1px solid #17a2b8",
                        borderRadius: "4px",
                        backgroundColor: "rgba(23, 162, 184, 0.1)",
                        fontSize: "13px",
                        fontWeight: "500"
                    }
                });
                container.appendChild(tagHintDisplay);

                let errorDisplayTimer = null;

                const stringifyErrorDetail = (value) => {
                    if (value === null || value === undefined || value === "") return "";
                    if (typeof value === "string") return value;
                    try {
                        return JSON.stringify(value, null, 2);
                    } catch {
                        return String(value);
                    }
                };

                const formatGalleryError = (errorLike, fallbackMessage = "请求失败") => {
                    const source = (() => {
                        try {
                            const s = uiSettings?.source_site || "danbooru";
                            if (s === "gelbooru") return "Gelbooru";
                            if (s === "civitai") return "C站";
                            if (s === "pixiv") return "P站";
                            return "Danbooru";
                        } catch {
                            return "Danbooru";
                        }
                    })();
                    const rawMessage = typeof errorLike === "string"
                        ? errorLike
                        : (errorLike?.error || errorLike?.message || fallbackMessage);
                    const info = errorLike?.error_info;

                    if (info) {
                        return {
                            title: info.title || `${source} 请求失败`,
                            summary: info.summary || rawMessage,
                            causes: Array.isArray(info.causes) ? info.causes : [],
                            suggestions: Array.isArray(info.suggestions) ? info.suggestions : [],
                            tip: info.tip || "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。",
                            details: info.details || {},
                        };
                    }

                    return {
                        title: `${source} 请求失败`,
                        summary: rawMessage,
                        causes: [
                            "网络、代理、DNS、站点限流或站点拦截都可能导致这类失败。",
                            "如果只在 Gelbooru 失败，当前 IP 质量或站点反爬策略的可能性更高。",
                        ],
                        suggestions: [
                            "稍等一会儿再试，避免连续刷新触发限流。",
                            "确认浏览器或代理可以打开对应站点。",
                            "如果在用收藏功能，检查 User ID/API Key 是否正确。",
                        ],
                        tip: "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。",
                        details: {
                            raw_exception: rawMessage,
                        },
                    };
                };

                const buildGalleryErrorElement = (errorLike) => {
                    const info = formatGalleryError(errorLike);
                    const card = $el("div.lywma-danbooru-layered-error");
                    card.appendChild($el("div.lywma-danbooru-layered-error-title", { textContent: info.title }));
                    card.appendChild($el("div.lywma-danbooru-layered-error-summary", { textContent: info.summary }));

                    if (info.causes.length > 0) {
                        const causeList = $el("ul.lywma-danbooru-layered-error-list");
                        info.causes.forEach(item => causeList.appendChild($el("li", { textContent: item })));
                        card.appendChild($el("div.lywma-danbooru-layered-error-section", [
                            $el("div.lywma-danbooru-layered-error-label", { textContent: "可能原因" }),
                            causeList,
                        ]));
                    }

                    if (info.suggestions.length > 0) {
                        const suggestionList = $el("ul.lywma-danbooru-layered-error-list");
                        info.suggestions.forEach(item => suggestionList.appendChild($el("li", { textContent: item })));
                        card.appendChild($el("div.lywma-danbooru-layered-error-section", [
                            $el("div.lywma-danbooru-layered-error-label", { textContent: "可以尝试" }),
                            suggestionList,
                        ]));
                    }

                    const rawDetails = stringifyErrorDetail(info.details);
                    if (rawDetails) {
                        card.appendChild($el("details.lywma-danbooru-layered-error-details", [
                            $el("summary", { textContent: "原始异常详情（给 AI 看）" }),
                            $el("pre", { textContent: rawDetails }),
                        ]));
                    }

                    if (info.tip) {
                        card.appendChild($el("div.lywma-danbooru-layered-error-tip", { textContent: info.tip }));
                    }
                    return card;
                };

                // 显示错误信息的函数
                const showError = (message, persistent = false, anchorElement = null) => {
                    const info = formatGalleryError(message);
                    showToast(info.summary, 'error', anchorElement);

                    if (message?.error_info || persistent) {
                        if (errorDisplayTimer) {
                            clearTimeout(errorDisplayTimer);
                            errorDisplayTimer = null;
                        }
                        errorDisplay.innerHTML = "";
                        errorDisplay.appendChild(buildGalleryErrorElement(message));
                        errorDisplay.style.display = "block";
                        if (!persistent) {
                            errorDisplayTimer = setTimeout(() => {
                                errorDisplay.style.display = "none";
                                errorDisplay.innerHTML = "";
                            }, 12000);
                        }
                    }
                };

                // 清除错误信息的函数
                const clearError = () => {
                    if (errorDisplayTimer) {
                        clearTimeout(errorDisplayTimer);
                        errorDisplayTimer = null;
                    }
                    errorDisplay.innerHTML = "";
                    errorDisplay.style.display = "none";
                };

                // 显示tag提示信息的函数
                const showTagHint = (message, persistent = false) => {
                    tagHintDisplay.textContent = message;
                    tagHintDisplay.style.display = "block";
                    if (!persistent) {
                        // 3秒后自动隐藏
                        setTimeout(() => {
                            tagHintDisplay.style.display = "none";
                        }, 3000);
                    }
                };

                // 清除tag提示信息的函数
                const clearTagHint = () => {
                    tagHintDisplay.style.display = "none";
                };

                // 检查网络连接状态：只在"上次是断的"时才真去探一次（恢复探测）。
                // 正常情况下直接放行 —— 首屏不能被一次上游往返卡住，
                // /posts 请求本身就会把失败暴露出来。
                const NETWORK_CHECK_TTL = 30000;
                const checkNetworkStatus = async () => {
                    if (networkStatus.connected) {
                        networkStatus.lastChecked = Date.now();
                        return true;
                    }
                    if (networkStatus.lastChecked &&
                        (Date.now() - networkStatus.lastChecked) < NETWORK_CHECK_TTL) {
                        return false;
                    }
                    try {
                        const source = uiSettings.source_site || "danbooru";
                        const response = await maFetch(`/malora_gallery/check_network?source=${encodeURIComponent(source)}`);
                        const data = await response.json();
                        const isConnected = data.success && data.connected;
                        const now = Date.now();

                        // 更新网络状态
                        networkStatus.connected = isConnected;
                        networkStatus.lastChecked = now;
                        networkStatus.lastError = isConnected ? null : data;

                        return isConnected;
                    } catch (e) {
                        logger.warn('网络检测失败:', e);
                        networkStatus.connected = false;
                        networkStatus.lastChecked = Date.now();
                        networkStatus.lastError = {
                            error: `网络检测失败：${e.message || e}`,
                            error_info: {
                                title: "网络检测失败",
                                summary: `网络检测失败：${e.message || e}`,
                                causes: ["浏览器到 ComfyUI 后端的请求失败，或后端网络检测接口异常。"],
                                suggestions: ["刷新页面后重试。", "确认 ComfyUI 后端仍在运行。"],
                                tip: "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。",
                                details: { raw_exception: `${e.name || "Error"}: ${e.message || e}` },
                            },
                        };
                        return false;
                    }
                };

                const domWidget = this.addDOMWidget("danbooru_gallery_widget", "div", container, {
                    hideOnZoom: false,
                    onDraw: () => { }
                });

                /* ===== 可选：画布外浮窗（默认关闭，原画布内显示完全不变）=====
                   打开节点上的「画布外浮窗」开关后，才把画廊 container 临时搬到固定浮窗；
                   关闭开关会原样搬回节点 DOM widget，节点大小也恢复。
                   浮窗期间节点仍在工作流里，输出口/提示词输出/选中状态都共用同一份节点数据。
                   完整回滚：恢复 danbooru_gallery.js.bak_float 即可。 */
                let floatEnabled = false;
                let floatHost = null;
                let floatBody = null;
                let floatToggleWidget = null;
                let floatZoomLabel = null;
                let floatScale = 1;
                let loadedFloatLayout = null;
                let floatGeometryReady = false;
                let saveFloatTimer = null;
                let initialContainerParent = container.parentElement || null;
                let savedFloatParent = initialContainerParent;
                let savedFloatNext = null;
                let savedFloatNodeSize = null;
                let savedDomComputeSize = null;
                let savedDomType = null;
                const clampFloatScale = (v) => Math.min(2, Math.max(0.5, Math.round((Number(v) || 1) * 20) / 20));
                const floatStorageKey = () => "sgGalleryFloatLayout.v2." + String(nodeInstance.id ?? "default");
                const readFloatLayout = () => {
                    try {
                        const raw = maStore.getItem(floatStorageKey());
                        if (raw) {
                            const parsed = JSON.parse(raw);
                            if (parsed && typeof parsed === "object") return parsed;
                        }
                    } catch (e) { /* 忽略 */ }
                    try {
                        const legacyScale = parseFloat(maStore.getItem("sgGalleryFloatZoom.v1"));
                        if (Number.isFinite(legacyScale)) return { scale: legacyScale };
                    } catch (e) { /* 忽略 */ }
                    return {};
                };
                const writeFloatLayout = () => {
                    if (!floatHost || !floatEnabled || !floatGeometryReady) return;
                    try {
                        const rect = floatHost.getBoundingClientRect();
                        if (rect.width <= 0 || rect.height <= 0) return;
                        const data = {
                            left: Math.round(rect.left),
                            top: Math.round(rect.top),
                            width: Math.round(rect.width),
                            height: Math.round(rect.height),
                            scale: clampFloatScale(floatScale),
                            nodeWidth: Math.round(savedFloatNodeSize?.[0] || 780),
                            nodeHeight: Math.round(savedFloatNodeSize?.[1] || 938)
                        };
                        loadedFloatLayout = data;
                        maStore.setItem(floatStorageKey(), JSON.stringify(data));
                    } catch (e) { /* 忽略 */ }
                };
                const scheduleSaveFloatLayout = () => {
                    if (!floatGeometryReady) return;
                    clearTimeout(saveFloatTimer);
                    saveFloatTimer = setTimeout(writeFloatLayout, 120);
                };
                /* ===== 浏览位置记忆 =====
                   浮窗与节点内是同一份 DOM，但宽度/列数不同，容器搬家还会把滚动容器重置到顶部。
                   切换时先记下视口顶部的那张卡片，布局重排后再滚回它原来的位置。 */
                const getBrowseGrid = () => {
                    try { return container.querySelector(".lywma-danbooru-image-grid"); } catch (e) { return null; }
                };
                const captureBrowsePosition = () => {
                    try {
                        const grid = getBrowseGrid();
                        if (!grid || !grid.isConnected || grid.clientHeight <= 0 || grid.clientWidth <= 0) return null;
                        /* 全部用滚动容器自己的布局坐标（style.top / scrollTop）来算：
                           画布缩放或浮窗 transform 缩放会改变 getBoundingClientRect，
                           但不影响这里的相对位置，切换前后都能对上。 */
                        const scrollTop = grid.scrollTop;
                        const clientH = grid.clientHeight;
                        let best = null;
                        let bestOffset = 0;
                        for (const card of grid.children) {
                            if (!card || !card.dataset || !card.dataset.postId) continue;
                            const cssTop = parseFloat(card.style.getPropertyValue("top"));
                            const y = Number.isFinite(cssTop) ? cssTop
                                : (Number.isFinite(card.__sgY) ? card.__sgY : NaN);
                            if (!Number.isFinite(y)) continue;
                            const h = card.__sgH || card.offsetHeight || 0;
                            if (y + h <= scrollTop + 1 || y >= scrollTop + clientH - 1) continue;
                            const off = y - scrollTop;
                            if (!best || Math.abs(off) < Math.abs(bestOffset)) {
                                best = card;
                                bestOffset = off;
                            }
                        }
                        const maxScroll = Math.max(0, grid.scrollHeight - grid.clientHeight);
                        if (!best && scrollTop <= 0) return null;
                        return {
                            postId: best ? (best.dataset.postId || "") : "",
                            index: best ? Array.prototype.indexOf.call(grid.children, best) : -1,
                            offsetY: best ? bestOffset : 0,
                            scrollTop,
                            ratio: maxScroll > 0 ? scrollTop / maxScroll : 0,
                        };
                    } catch (e) { return null; }
                };
                let browseRestoreToken = 0;
                let browseRestoreCleanup = null;
                const restoreBrowsePosition = (snap) => {
                    if (!snap) return;
                    const token = ++browseRestoreToken;
                    try { browseRestoreCleanup?.(); } catch (e) { /* 忽略 */ }
                    let stopped = false;
                    const cancel = () => { stopped = true; };
                    /* 用户自己滚动/操作时立刻让位，别和用户抢滚动条 */
                    window.addEventListener("wheel", cancel, { capture: true, passive: true });
                    window.addEventListener("pointerdown", cancel, { capture: true, passive: true });
                    window.addEventListener("touchstart", cancel, { capture: true, passive: true });
                    window.addEventListener("keydown", cancel, { capture: true });
                    const cleanup = () => {
                        window.removeEventListener("wheel", cancel, { capture: true });
                        window.removeEventListener("pointerdown", cancel, { capture: true });
                        window.removeEventListener("touchstart", cancel, { capture: true });
                        window.removeEventListener("keydown", cancel, { capture: true });
                        if (token === browseRestoreToken && browseRestoreCleanup === cleanup) browseRestoreCleanup = null;
                    };
                    browseRestoreCleanup = cleanup;
                    let lastGridW = -1;
                    let lastGridH = -1;
                    const apply = () => {
                        if (stopped || token !== browseRestoreToken) return;
                        const grid = getBrowseGrid();
                        if (!grid || !grid.isConnected || grid.clientWidth <= 0) return;
                        /* 宽度变了列数和卡片位置都要先重算，算完再对滚动位置 */
                        if (grid.clientWidth !== lastGridW || grid.clientHeight !== lastGridH) {
                            lastGridW = grid.clientWidth;
                            lastGridH = grid.clientHeight;
                            try { grid.__sgRelayout?.(); } catch (e) { /* 忽略 */ }
                        }
                        let target = null;
                        if (snap.postId) {
                            try {
                                const escaped = (window.CSS && CSS.escape) ? CSS.escape(String(snap.postId)) : String(snap.postId).replace(/"/g, '\\"');
                                target = grid.querySelector(`.lywma-danbooru-image-wrapper[data-post-id="${escaped}"]`);
                            } catch (e) { target = null; }
                        }
                        if (!target && snap.index >= 0) target = grid.children[snap.index] || null;
                        const maxScroll = Math.max(0, grid.scrollHeight - grid.clientHeight);
                        let desired;
                        if (target) {
                            /* 隐藏卡片 offsetTop 为 0，优先读 sg_grid 写进 style 的 top */
                            const cssTop = parseFloat(target.style.getPropertyValue("top"));
                            const top = Number.isFinite(cssTop) ? cssTop : target.offsetTop;
                            desired = top - (Number(snap.offsetY) || 0);
                        } else {
                            desired = (Number(snap.ratio) || 0) * maxScroll;
                        }
                        desired = Math.max(0, Math.min(desired, maxScroll));
                        if (Math.abs(grid.scrollTop - desired) > 1) {
                            try { grid.scrollTop = desired; } catch (e) { /* 忽略 */ }
                        }
                        try { if (typeof updateCurrentPageIndicator === "function") updateCurrentPageIndicator(); } catch (e) { /* 忽略 */ }
                    };
                    apply();
                    requestAnimationFrame(() => { if (!stopped && token === browseRestoreToken) apply(); });
                    /* 图片加载/观察器重排可能在后面几百毫秒里再来几轮，跟到稳定为止 */
                    for (const delay of [80, 220, 480, 900, 1500]) {
                        setTimeout(() => {
                            if (stopped || token !== browseRestoreToken) return;
                            apply();
                            if (delay === 1500) cleanup();
                        }, delay);
                    }
                };
                /* 从「收藏夹 / 工作流 / 历史 / 作者」模式退出回到普通画廊时：
                   优先定位到进入模式前选中的那张卡片（按它所在的逻辑页跳回来，底部页码也一起恢复），
                   没有选中卡片就回到进入前的浏览位置。 */
                const applyModeReturnRestore = (mem) => {
                    if (!mem) return;
                    try {
                        const grid = getBrowseGrid();
                        if (!grid) return;
                        try { grid.__sgRelayout?.(); } catch (e) { /* 忽略 */ }
                        const findCard = (pid) => {
                            if (!pid) return null;
                            try {
                                const esc = (window.CSS && CSS.escape) ? CSS.escape(String(pid)) : String(pid).replace(/"/g, '\\"');
                                return grid.querySelector(`.lywma-danbooru-image-wrapper[data-post-id="${esc}"]`);
                            } catch (e) { return null; }
                        };
                        const selId = String(mem.selectedPostId || "");
                        const selEl = findCard(selId);
                        if (selEl) {
                            /* 卡片是重建的新 DOM：补上选中样式并同步选择数据（底部页码/兜底跳页一起更新） */
                            if (!uiSettings.multi_select_enabled) {
                                grid.querySelectorAll('.lywma-danbooru-image-wrapper.selected').forEach(w => {
                                    if (w !== selEl) w.classList.remove('selected');
                                });
                            }
                            selEl.classList.add('selected');
                            try { updateSelectionData(); } catch (e) { /* 忽略 */ }
                            restoreBrowsePosition({ postId: selId, index: -1, offsetY: 12, ratio: 0 });
                            return;
                        }
                        const anchor = mem.anchor;
                        if (anchor && (anchor.postId || anchor.index >= 0)) {
                            restoreBrowsePosition({
                                postId: anchor.postId || "",
                                index: anchor.index,
                                offsetY: anchor.offsetY,
                                ratio: anchor.ratio,
                            });
                        }
                    } catch (e) { /* 忽略 */ }
                };
                const applyFloatGeometry = (defaultW, defaultH) => {
                    if (!floatHost) return;
                    const vw = window.innerWidth || 1280;
                    const vh = window.innerHeight || 900;
                    /* 每次打开都重新读一次，避免同一会话里移动过浮窗后重开仍用旧的缓存位置 */
                    loadedFloatLayout = readFloatLayout();
                    const saved = loadedFloatLayout || {};
                    const savedScale = Number(saved.scale);
                    if (Number.isFinite(savedScale)) floatScale = clampFloatScale(savedScale);
                    const rawW = Number(saved.width);
                    const rawH = Number(saved.height);
                    const w = Math.max(420, Math.min(Math.max(420, vw - 20), Math.round(Number.isFinite(rawW) && rawW > 0 ? rawW : defaultW)));
                    const h = Math.max(360, Math.min(Math.max(360, vh - 40), Math.round(Number.isFinite(rawH) && rawH > 0 ? rawH : defaultH)));
                    floatHost.style.width = `${w}px`;
                    floatHost.style.height = `${h}px`;
                    const rawLeft = Number(saved.left);
                    const rawTop = Number(saved.top);
                    if (Number.isFinite(rawLeft) && Number.isFinite(rawTop)) {
                        const left = Math.min(Math.max(0, Math.round(rawLeft)), Math.max(0, vw - Math.min(w, vw)));
                        const top = Math.min(Math.max(0, Math.round(rawTop)), Math.max(0, vh - 34));
                        floatHost.style.left = `${left}px`;
                        floatHost.style.top = `${top}px`;
                        floatHost.style.right = "auto";
                    } else {
                        floatHost.style.left = "";
                        floatHost.style.top = "";
                        floatHost.style.right = "";
                    }
                };
                const syncFloatLayout = () => {
                    if (!floatEnabled || !floatBody) return;
                    const bw = floatBody.clientWidth || 0;
                    const bh = floatBody.clientHeight || 0;
                    if (bw <= 0 || bh <= 0) return;
                    const s = clampFloatScale(floatScale);
                    /* transform 缩放不改变内部布局坐标：容器按 1/s 尺寸排版后再整体放大，
                       这样文字、按钮、卡片等全部 UI 一起等比缩放且不溢出浮窗。 */
                    container.style.position = "absolute";
                    container.style.left = "0px";
                    container.style.top = "0px";
                    container.style.transformOrigin = "0 0";
                    container.style.transform = s === 1 ? "" : `scale(${s})`;
                    container.style.width = `${bw / s}px`;
                    container.style.height = `${bh / s}px`;
                };
                const refreshFloatZoomLabel = () => {
                    if (floatZoomLabel) floatZoomLabel.textContent = `${Math.round(floatScale * 100)}%`;
                };
                const setFloatScale = (next, persist = true) => {
                    const browseSnap = (floatEnabled && floatHost && floatHost.style.display !== "none")
                        ? captureBrowsePosition() : null;
                    floatScale = clampFloatScale(next);
                    refreshFloatZoomLabel();
                    if (persist) scheduleSaveFloatLayout();
                    if (!floatEnabled || !floatHost || floatHost.style.display === "none") return;
                    syncFloatLayout();
                    try { nodeInstance.onResize?.(nodeInstance.size || [780, 938]); } catch (e) { /* 忽略 */ }
                    restoreBrowsePosition(browseSnap);
                    requestAnimationFrame(() => {
                        syncFloatLayout();
                        try { nodeInstance.onResize?.(nodeInstance.size || [780, 938]); } catch (e) { /* 忽略 */ }
                        try { scheduleResizeGrid?.(); } catch (e) { /* 忽略 */ }
                    });
                };
                const ensureFloatHost = () => {
                    if (floatHost) return;
                    loadedFloatLayout = readFloatLayout();
                    if (loadedFloatLayout && loadedFloatLayout.scale != null) {
                        const savedScale = Number(loadedFloatLayout.scale);
                        if (Number.isFinite(savedScale)) floatScale = clampFloatScale(savedScale);
                    }
                    if (!document.getElementById("sg-float-panel-style")) {
                        const styleEl = document.createElement("style");
                        styleEl.id = "sg-float-panel-style";
                        styleEl.textContent = `
                            .sg-float-host{position:fixed;right:20px;top:64px;width:min(820px,calc(100vw - 40px));height:min(900px,calc(100vh - 90px));min-width:420px;min-height:360px;z-index:9000;display:none;flex-direction:column;background:#171717;border:1px solid #3f3f46;border-radius:10px;box-shadow:0 16px 50px rgba(0,0,0,.55);resize:both;overflow:hidden;color:#eee;}
                            .sg-float-head{height:34px;flex:0 0 34px;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 6px 0 12px;background:#27272a;border-bottom:1px solid #3f3f46;font:600 13px system-ui,sans-serif;cursor:move;user-select:none;}
                            .sg-float-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;}
                            .sg-float-tools{display:flex;align-items:center;gap:4px;flex:0 0 auto;cursor:default;}
                            .sg-float-btn{width:24px;height:22px;border:1px solid #52525b;border-radius:4px;background:#18181b;color:#e4e4e7;cursor:pointer;line-height:1;font-size:14px;padding:0;font-family:system-ui,sans-serif;}
                            .sg-float-btn:hover{background:#3f3f46;}
                            .sg-float-zoom-label{width:auto;min-width:48px;font-size:12px;padding:0 4px;}
                            .sg-float-close{width:26px;height:24px;border:0;border-radius:5px;background:transparent;color:#ddd;font-size:18px;line-height:20px;cursor:pointer;}
                            .sg-float-close:hover{background:#ef4444;color:#fff;}
                            .sg-float-body{position:relative;flex:1 1 auto;min-height:0;overflow:hidden;display:flex;}
                            .sg-float-body>.lywma-danbooru-gallery{min-width:0!important;min-height:0!important;box-sizing:border-box;}
                        `;
                        (document.head || document.documentElement).appendChild(styleEl);
                    }
                    floatHost = document.createElement("div");
                    floatHost.className = "sg-float-host";
                    const head = document.createElement("div");
                    head.className = "sg-float-head";
                    const title = document.createElement("div");
                    title.className = "sg-float-title";
                    title.textContent = "画廊浮窗（画布外）";
                    const tools = document.createElement("div");
                    tools.className = "sg-float-tools";
                    const zoomOut = document.createElement("button");
                    zoomOut.className = "sg-float-btn";
                    zoomOut.type = "button";
                    zoomOut.title = "缩小视图（也可在内容区按 Ctrl + 滚轮向下）";
                    zoomOut.textContent = "−";
                    floatZoomLabel = document.createElement("button");
                    floatZoomLabel.className = "sg-float-btn sg-float-zoom-label";
                    floatZoomLabel.type = "button";
                    floatZoomLabel.title = "当前视图倍率，点击恢复 100%；内容区按 Ctrl + 滚轮也可调整倍率";
                    refreshFloatZoomLabel();
                    const zoomIn = document.createElement("button");
                    zoomIn.className = "sg-float-btn";
                    zoomIn.type = "button";
                    zoomIn.title = "放大视图（也可在内容区按 Ctrl + 滚轮向上）";
                    zoomIn.textContent = "+";
                    const close = document.createElement("button");
                    close.className = "sg-float-close";
                    close.type = "button";
                    close.title = "关闭浮窗并回到画布内";
                    close.textContent = "×";
                    zoomOut.addEventListener("click", (ev) => { ev.stopPropagation(); setFloatScale(floatScale - 0.1); });
                    zoomIn.addEventListener("click", (ev) => { ev.stopPropagation(); setFloatScale(floatScale + 0.1); });
                    floatZoomLabel.addEventListener("click", (ev) => { ev.stopPropagation(); setFloatScale(1); });
                    tools.appendChild(zoomOut);
                    tools.appendChild(floatZoomLabel);
                    tools.appendChild(zoomIn);
                    tools.appendChild(close);
                    head.appendChild(title);
                    head.appendChild(tools);
                    floatBody = document.createElement("div");
                    floatBody.className = "sg-float-body";
                    floatHost.appendChild(head);
                    floatHost.appendChild(floatBody);
                    (document.body || document.documentElement).appendChild(floatHost);
                    close.addEventListener("click", (ev) => {
                        ev.stopPropagation();
                        if (floatToggleWidget) {
                            try { floatToggleWidget.value = false; } catch (e) { /* 忽略 */ }
                        }
                        applyFloatMode(false);
                        try { nodeInstance.setDirtyCanvas?.(true, true); } catch (e) { /* 忽略 */ }
                    });
                    /* Ctrl + 滚轮在浮窗内直接缩放整个画廊界面 */
                    floatHost.addEventListener("wheel", (ev) => {
                        if (!ev.ctrlKey) return;
                        ev.preventDefault();
                        ev.stopPropagation();
                        setFloatScale(floatScale + (ev.deltaY < 0 ? 0.1 : -0.1));
                    }, { passive: false });
                    head.addEventListener("pointerdown", (e) => {
                        if (e.target === close || (e.target.closest && e.target.closest(".sg-float-tools"))) return;
                        const rect = floatHost.getBoundingClientRect();
                        const startX = e.clientX;
                        const startY = e.clientY;
                        const onMove = (mv) => {
                            const nx = Math.min(Math.max(0, rect.left + (mv.clientX - startX)), Math.max(0, window.innerWidth - 120));
                            const ny = Math.min(Math.max(0, rect.top + (mv.clientY - startY)), Math.max(0, window.innerHeight - 40));
                            floatHost.style.left = `${nx}px`;
                            floatHost.style.top = `${ny}px`;
                            floatHost.style.right = "auto";
                            scheduleSaveFloatLayout();
                        };
                        const onUp = () => {
                            window.removeEventListener("pointermove", onMove, true);
                            window.removeEventListener("pointerup", onUp, true);
                            writeFloatLayout();
                        };
                        window.addEventListener("pointermove", onMove, true);
                        window.addEventListener("pointerup", onUp, true);
                        e.preventDefault();
                    });
                    try {
                        const ro = new ResizeObserver(() => {
                            if (!floatHost || floatHost.style.display === "none") return;
                            try { nodeInstance.onResize?.(nodeInstance.size || [780, 938]); } catch (e) { /* 忽略 */ }
                            try { scheduleResizeGrid?.(); } catch (e) { /* 忽略 */ }
                            scheduleSaveFloatLayout();
                        });
                        ro.observe(floatBody);
                        nodeInstance.__sgFloatRO = ro;
                    } catch (e) { /* 忽略 */ }
                    nodeInstance.__sgFloatHost = floatHost;
                };
                const applyFloatMode = (on) => {
                    let want = !!on;
                    /* 切换前先记下当前浏览位置：容器搬家 / 列数变化后按它滚回去 */
                    const browseSnap = (want !== floatEnabled) ? captureBrowsePosition() : null;
                    if (want) {
                        if (floatEnabled) return;
                        ensureFloatHost();
                        floatEnabled = true;
                        /* 容器当前父节点优先；DOM widget 重新挂载过时退回创建时记录的父节点 */
                        savedFloatParent = container.parentElement || initialContainerParent || savedFloatParent;
                        if (!savedFloatParent || !savedFloatParent.isConnected) savedFloatParent = initialContainerParent;
                        savedFloatNext = (savedFloatParent && container.parentElement === savedFloatParent) ? container.nextSibling : null;
                        {
                            const curSize = nodeInstance.size;
                            const curIsCollapsedFloat = !!(curSize
                                && Math.abs(curSize[0] - 360) <= 5
                                && Math.abs(curSize[1] - 200) <= 5);
                            const storedForNode = readFloatLayout();
                            const storedW = Number(storedForNode.nodeWidth);
                            const storedH = Number(storedForNode.nodeHeight);
                            if (curSize && curSize[0] >= 120 && curSize[1] >= 80 && !curIsCollapsedFloat) {
                                savedFloatNodeSize = [Math.round(curSize[0]), Math.round(curSize[1])];
                            } else if (Number.isFinite(storedW) && Number.isFinite(storedH) && storedW >= 120 && storedH >= 80) {
                                savedFloatNodeSize = [Math.round(storedW), Math.round(storedH)];
                            } else {
                                savedFloatNodeSize = [780, 938];
                            }
                            /* 浮窗期间节点本身被缩成小卡片，原节点尺寸必须单独持久化，
                               否则浮窗开着时刷新/重启后再关闭只能回到兜底尺寸。 */
                            loadedFloatLayout = Object.assign({}, storedForNode, {
                                nodeWidth: savedFloatNodeSize[0],
                                nodeHeight: savedFloatNodeSize[1]
                            });
                            try { maStore.setItem(floatStorageKey(), JSON.stringify(loadedFloatLayout)); } catch (e) { /* 忽略 */ }
                        }
                        savedDomComputeSize = domWidget ? domWidget.computeSize : null;
                        savedDomType = domWidget ? domWidget.type : null;
                        /* 关键：浮窗期间把原 DOM widget 设为 hidden。
                           ComfyUI 的 DomWidget.vue 在 widgetState.visible 变化时会执行
                           widgetElement.appendChild(widget.element)，若不隐藏，画布重绘/
                           节点进出视口时会把 container 从浮窗里抢回画布，表现为浮窗突然消失。 */
                        try {
                            if (domWidget) {
                                domWidget.type = "hidden";
                                domWidget.computeSize = () => [0, -4];
                            }
                        } catch (e) { /* 忽略 */ }
                        /* 浮窗尺寸/位置优先恢复上次保存的值；没有记录时按节点 78% 大小并限制在窗口内 */
                        try {
                            const defW = Math.max(420, Math.min((window.innerWidth || 1280) - 40, Math.round(savedFloatNodeSize[0] * 0.78)));
                            const defH = Math.max(360, Math.min((window.innerHeight || 900) - 80, Math.round(savedFloatNodeSize[1] * 0.78)));
                            applyFloatGeometry(defW, defH);
                        } catch (e) { /* 忽略 */ }
                        floatBody.appendChild(container);
                        /* 浮窗里的画廊不能被画布低缩放隐藏 */
                        container.classList.remove("sg-dom-panel");
                        container.style.width = "100%";
                        container.style.height = "100%";
                        try { nodeInstance.setSize([360, 200]); } catch (e) { /* 忽略 */ }
                        floatHost.style.display = "flex";
                        try { floatHost.style.zIndex = "9000"; } catch (e) { /* 忽略 */ }
                        syncFloatLayout();
                        refreshFloatZoomLabel();
                        floatGeometryReady = true;
                        /* 同一帧内按浮窗宽度重排并滚回切换前看到的卡片，避免闪回顶部 */
                        try { nodeInstance.onResize?.(nodeInstance.size || [780, 938]); } catch (e) { /* 忽略 */ }
                        restoreBrowsePosition(browseSnap);
                        requestAnimationFrame(() => {
                            syncFloatLayout();
                            try { nodeInstance.onResize?.(nodeInstance.size || [780, 938]); } catch (e) { /* 忽略 */ }
                            try { scheduleResizeGrid?.(); } catch (e) { /* 忽略 */ }
                        });
                    } else {
                        if (!floatEnabled && (!floatHost || floatHost.style.display === "none")) return;
                        if (floatEnabled && floatGeometryReady) {
                            clearTimeout(saveFloatTimer);
                            writeFloatLayout();
                        }
                        floatGeometryReady = false;
                        floatEnabled = false;
                        if (floatHost) floatHost.style.display = "none";
                        container.style.position = "";
                        container.style.left = "";
                        container.style.top = "";
                        container.style.transform = "";
                        container.style.transformOrigin = "";
                        if (savedFloatParent && savedFloatParent.isConnected) {
                            try {
                                if (savedFloatNext && savedFloatNext.parentNode === savedFloatParent) {
                                    savedFloatParent.insertBefore(container, savedFloatNext);
                                } else {
                                    savedFloatParent.appendChild(container);
                                }
                            } catch (e) { /* 忽略 */ }
                        } else if (initialContainerParent && initialContainerParent.isConnected) {
                            try { initialContainerParent.appendChild(container); } catch (e) { /* 忽略 */ }
                        }
                        container.classList.add("sg-dom-panel");
                        container.style.width = "";
                        container.style.height = "";
                        try {
                            if (domWidget) {
                                domWidget.type = savedDomType || "div";
                                /* 关键：原 DOMWidget 默认没有 computeSize，用的是 computeLayoutSize（growable）。
                                   浮窗期间临时挂上的 computeSize 如果恢复时没删掉，会被前端当成固定高度 0 的普通控件，
                                   节点里就只剩顶部一条画廊、下面大片空白。 */
                                if (savedDomComputeSize) domWidget.computeSize = savedDomComputeSize;
                                else {
                                    try { delete domWidget.computeSize; } catch (e) { domWidget.computeSize = undefined; }
                                }
                                /* type 从 hidden 切回后旧 computedHeight 还缓存着浮窗小节点的高度，
                                   不清理的话 DOM widget 外壳只保持两百来像素，画廊下半截被裁掉 */
                                domWidget.computedHeight = undefined;
                            }
                        } catch (e) { /* 忽略 */ }
                        try {
                            if (savedFloatNodeSize) nodeInstance.setSize(savedFloatNodeSize);
                            nodeInstance.computeSize?.();
                            if (savedFloatNodeSize) nodeInstance.setSize(savedFloatNodeSize);
                        } catch (e) { /* 忽略 */ }
                        /* 切回节点后按节点宽度重排，并把浏览位置对回切换前看到的卡片 */
                        try {
                            if (domWidget) domWidget.computedHeight = undefined;
                            nodeInstance.computeSize?.();
                            if (savedFloatNodeSize) nodeInstance.setSize(savedFloatNodeSize);
                            nodeInstance.onResize?.(nodeInstance.size || savedFloatNodeSize || [780, 938]);
                        } catch (e) { /* 忽略 */ }
                        restoreBrowsePosition(browseSnap);
                        requestAnimationFrame(() => {
                            try {
                                if (domWidget) domWidget.computedHeight = undefined;
                                nodeInstance.computeSize?.();
                                if (savedFloatNodeSize) nodeInstance.setSize(savedFloatNodeSize);
                                nodeInstance.onResize?.(nodeInstance.size || savedFloatNodeSize || [780, 938]);
                                scheduleResizeGrid?.();
                                nodeInstance.setDirtyCanvas?.(true, true);
                            } catch (e) { /* 忽略 */ }
                        });
                        setTimeout(() => {
                            try {
                                if (domWidget) domWidget.computedHeight = undefined;
                                if (savedFloatNodeSize) nodeInstance.setSize(savedFloatNodeSize);
                                nodeInstance.onResize?.(nodeInstance.size || savedFloatNodeSize || [780, 938]);
                                scheduleResizeGrid?.();
                                nodeInstance.setDirtyCanvas?.(true, true);
                                app.graph?.change?.();
                            } catch (e) { /* 忽略 */ }
                        }, 80);
                    }
                };
                floatToggleWidget = this.addWidget("toggle", t("canvasFloat"), false, (value) => {
                    if (!!value !== floatEnabled) applyFloatMode(!!value);
                }, { serialize: true });
                /* 开关放在标题栏按钮上（ma_power_lora.js 的 sg_float_panel），节点里的 toggle 只负责序列化 */
                try {
                    floatToggleWidget.computeSize = () => [0, -4];
                    floatToggleWidget.draw = () => { };
                    floatToggleWidget.type = "hidden";
                    Object.defineProperty(floatToggleWidget, "hidden", { value: true, writable: false });
                } catch (e) { /* 忽略 */ }
                nodeInstance.__sgApplyFloatMode = applyFloatMode;
                nodeInstance.__sgFloatToggleWidget = floatToggleWidget;
                nodeInstance.__sgIsFloatEnabled = () => floatEnabled;
                nodeInstance.__sgToggleFloat = () => {
                    const next = !floatEnabled;
                    applyFloatMode(next);
                    if (floatToggleWidget) {
                        try { floatToggleWidget.value = next; } catch (e) { /* 忽略 */ }
                    }
                    try { nodeInstance.setDirtyCanvas?.(true, true); } catch (e) { /* 忽略 */ }
                };


                // 确保在 widget 渲染后调整大小
                setTimeout(() => {
                    this.onResize(this.size);
                }, 10);

                let globalTooltip, globalTooltipTimeout;
                let currentTooltipId = 0; // 用于追踪当前活动的tooltip请求
                /* 每批张数 = 首屏张数：默认 20，由"每批加载张数"设置控制（10~60）。
                   首批只建这么多卡片、只触发这么多图片请求，滚到底附近才取下一批。
                   与 C 站同一首屏口径（C 站走 sg_feed 的首批 20 张配额）。 */
                const sgBatchSize = () => {
                    const v = parseInt(uiSettings.preload_count, 10);
                    return Math.min(60, Math.max(10, Number.isFinite(v) && v > 0 ? v : 20));
                };
                const POSTS_PER_PAGE = 20; /* 兜底常量，实际取数用 sgBatchSize() */
                /* 断线退避 + 熔断：续拉失败后不能立刻重来（上游抖一下就连发几次，
                   全失败会合并成一堆错误卡挡在画廊中间）。
                   - 前 3 次按 2s→4s→8s 退避，应对普通网络抖动；
                   - 连续失败达到 CIRCUIT_BREAK_THRESHOLD 后进入长冷却（30s），
                     期间 maybeLoadMore / 静默预取 / 看门狗都不发请求，避免
                     同一个游标被无限重试、toast 反复弹（"这一批没取到"死循环）；
                   - 冷却结束后放行"一次探活"，成功则清零，失败则再次长冷却；
                   - 手动刷新（reset）立即清零，可随时强制恢复。
                   返回 { delay, tripped }，是否弹 toast 交给 reportFetchFailure。 */
                const CIRCUIT_BREAK_THRESHOLD = 3;
                const CIRCUIT_COOLDOWN_MS = 30000;
                let consecutiveFetchFailures = 0;
                let fetchBackoffUntil = 0;
                let circuitOpen = false;
                let lastFailureToastAt = 0;
                const noteFetchFailure = (reason) => {
                    consecutiveFetchFailures += 1;
                    const tripped = consecutiveFetchFailures >= CIRCUIT_BREAK_THRESHOLD;
                    circuitOpen = tripped;
                    const delay = tripped ? CIRCUIT_COOLDOWN_MS : Math.min(2000 * Math.pow(2, consecutiveFetchFailures - 1), 8000);
                    fetchBackoffUntil = Date.now() + delay;
                    logger.warn(`[backoff] 连续失败 ${consecutiveFetchFailures} 次${tripped ? "，熔断进入长冷却" : ""}，${delay}ms 内暂停取数: ${reason || ""}`);
                    return { delay, tripped };
                };
                const noteFetchSuccess = () => {
                    if (consecutiveFetchFailures > 0 || circuitOpen) logger.info(`[backoff] 取数恢复，失败计数清零`);
                    consecutiveFetchFailures = 0;
                    fetchBackoffUntil = 0;
                    circuitOpen = false;
                };
                const resetFetchBackoff = () => {
                    consecutiveFetchFailures = 0;
                    fetchBackoffUntil = 0;
                    circuitOpen = false;
                    lastFailureToastAt = 0;
                };
                let posts = [], currentPage = 1, isLoading = false, endOfResults = false; // currentPage 指向下一批逻辑页
                /* 历史模式：像收藏夹/作者一样作为画廊的一种模式，历史图直接进主网格 */
                let historyMode = false;
                let currentVisiblePage = 1; // 当前视口中最先可见的页
                let pageWindowStart = 1; // 最近一次重置/跳转的起始页
                let lastPostId = null;
                /* 连续"整批都是重复图"的批次数。热度/收藏数等非 id 排序的结果
                   会随分数变化而漂移，某一批全是旧图不代表真的到底了；攒够
                   连续 N 批全重复才判定到底，避免一次漂移就永久停住。 */
                let consecutiveAllDuplicateBatches = 0;
                const ALL_DUPLICATE_LIMIT = 3;
                const seenPostIds = new Set();
                const postGalleryPages = new WeakMap(); // 重绘卡片时保留其逻辑页归属
                /* 「收藏夹 / 工作流 / 历史 / 作者」模式切换时的浏览位置记忆：
                   - lastSelectedCardLoc：最近选中的卡片和它所在页（底部兜底跳页也靠这条记录）
                   - normalReturnMemory：进入模式按钮前普通视图的页码 / 滚动锚点 / 选中卡片
                   - lastResetWasSpecial：上一次重置加载时是否处于上述模式，用来识别「进入 / 退出模式」 */
                let lastSelectedCardLoc = null;
                let normalReturnMemory = null;
                let lastResetWasSpecial = null;
                let selectionQueueId = 0; // 每次入队递增，确保后端不会复用旧执行结果
                /* 历史按「每个画廊节点各自一份」：需要一个跨刷新/跨会话稳定的 id。
                   关键点：properties 在 onNodeCreated 生成后，会被随后的 configure() 用工作流
                   里保存的 properties 覆盖。因此这里既不只用 onNodeCreated 的时机，而是再挂一个
                   onConfigure，在 configure 之后补回 uid；并通过 getter 每次读取，避免闭包拿到旧值。
                   只要工作流被保存一次，uid 就会随 properties 一起持久化，之后跨刷新稳定。 */
                const ensureHistoryUid = () => {
                    if (!nodeInstance.properties) nodeInstance.properties = {};
                    if (!nodeInstance.properties.sg_history_uid) {
                        nodeInstance.properties.sg_history_uid =
                            'lywma-danbooru-gallery-' + (crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 10));
                    }
                    return nodeInstance.properties.sg_history_uid;
                };
                ensureHistoryUid();
                const getNodeInstanceId = () => ensureHistoryUid();
                /* 由下面的控件创建区赋值：configure() 之后按节点 properties 恢复该节点的站源/选项 */
                let applyNodeUiState = null;
                let snapshotNodeUiState = null;
                // configure()  restore 属性之后可能把 uid 冲掉/换成工作流里保存的值，补一次
                const prevOnConfigure = nodeInstance.onConfigure;
                nodeInstance.onConfigure = function (...args) {
                    const r = prevOnConfigure ? prevOnConfigure.apply(this, args) : undefined;
                    ensureHistoryUid();
                    try {
                        if (typeof applyNodeUiState === "function" && applyNodeUiState()) {
                            // 工作流里读回的节点级站源/选项：应用到界面并按新站源重载
                            updateSourceState();
                            if (appReady) fetchAndRender(true);
                        }
                    } catch (e) { /* 初始化早期（控件未建好）忽略 */ }
                    return r;
                };
                // 标记自己为最后活跃节点（自己节点上的任何交互都更新全局指针）
                const markActive = () => { maSpace.__lastActiveGalleryNodeId = getNodeInstanceId(); };
                /* images 输出口是否连线：没连就只输出提示词，后端不必下载原图（否则每次要 10 秒） */
                const isImagesOutputConnected = () => {
                    try {
                        const out = (nodeInstance.outputs || []).find((o) => o && o.name === "images");
                        return !!(out && out.links && out.links.length > 0);
                    } catch (e) { return true; } // 判断失败按连接处理，保证功能不丢
                };
                let filterState = { startTime: null, endTime: null, startPage: null };
                let userAuth = { username: "", api_key: "", has_auth: false, gelbooru_user_id: "", gelbooru_api_key: "", gelbooru_has_auth: false }; // 用户认证信息
                let userFavorites = []; // 用户收藏列表，确保字符串
                let networkStatus = { connected: true, lastChecked: 0, lastError: null }; // 网络状态跟踪
                let activePostsController = null;
                let postsRequestGeneration = 0;
                const postHydrationRequests = new Map();
                const gelbooruPrefetchQueue = [];
                const gelbooruPrefetchQueuedIds = new Set();
                const gelbooruPrefetchPosts = new WeakMap();
                let gelbooruPrefetchGeneration = 0;
                let gelbooruPrefetchActive = 0;
                let gelbooruPrefetchObserver = null;
                let previousSearchValue = ""; // 跟踪搜索框之前的值，用于检测清空操作

                const normalizePageNumber = (value, fallback = null) => {
                    const parsed = Number(String(value).trim());
                    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
                };
                let temporaryTagEdits = {}; // Keyed by post.id

                // 用户认证管理功能
                const loadUserAuth = async () => {
                    try {
                        const response = await maFetch('/malora_gallery/user_auth');
                        const data = await response.json();
                        if (data?.success) userAuth = data;
                        return data;
                    } catch (e) {
                        logger.warn("加载用户认证信息失败:", e);
                        userAuth = { username: "", api_key: "", has_auth: false, gelbooru_user_id: "", gelbooru_api_key: "", gelbooru_has_auth: false };
                        return userAuth;
                    }
                };

                const saveUserAuth = async (username, api_key, gelbooru_user_id = "", gelbooru_api_key = "", clear_api_key = false, clear_gelbooru_api_key = false) => {
                    const fields = {};
                    if (username !== userAuth.username || api_key || clear_api_key)
                        Object.assign(fields, { username, api_key, clear_api_key });
                    if (gelbooru_user_id !== userAuth.gelbooru_user_id || gelbooru_api_key || clear_gelbooru_api_key)
                        Object.assign(fields, { gelbooru_user_id, gelbooru_api_key, clear_gelbooru_api_key });
                    try {
                        const response = await maFetch('/malora_gallery/user_auth', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                            },
                            body: JSON.stringify(fields)
                        });
                        const data = await response.json();
                        if (data.success) userAuth = data;
                        return data;
                    } catch (e) {
                        logger.warn("保存用户认证信息失败:", e);
                        return { success: false, error: "网络错误" };
                    }
                };

                // 显示提示消息功能
                const showToast = (message, type = 'info', anchorElement = null) => {
                    // 使用全局toast管理器，并根据类型设置对应的等级
                    const toastLevel = getToastLevel(type);
                    const options = anchorElement ? { targetElement: anchorElement } : {};

                    toastManagerProxy.showToast(message, toastLevel, 3000, options);
                };

                /* 统一处理"续拉失败"的提示：
                   - 第一次失败立即弹一条；熔断前最多每 8s 弹一条，避免刷屏；
                   - 熔断（连续失败 3 次）时只弹一条"暂停自动取数"，告诉用户
                     冷却后会自动探活、或点刷新立即重试，而不是没完没了的
                     "这一批没取到，N 秒后自动重试"。 */
                const reportFetchFailure = (result, baseMessage) => {
                    if (!result || typeof result !== "object") {
                        result = { delay: 2000, tripped: false };
                    }
                    const now = Date.now();
                    if (result.tripped) {
                        if (now - lastFailureToastAt >= 2000) {
                            showToast("自动加载暂时停止：网络连续失败，30 秒后会自动重试，或点刷新立即重试", "warning");
                            lastFailureToastAt = now;
                        }
                        return;
                    }
                    if (now - lastFailureToastAt >= 8000) {
                        showToast(`${baseMessage}，${Math.round(result.delay / 1000)} 秒后自动重试`, "error");
                        lastFailureToastAt = now;
                    }
                };

                const currentSource = () => uiSettings.source_site || "danbooru";
                const hasFavoriteAuth = () => {
                    // C站 / P站收藏都存在本地文件，不需要站点认证
                    if (currentSource() === "civitai" || currentSource() === "pixiv") return true;
                    return currentSource() === "gelbooru"
                        ? Boolean(userAuth.gelbooru_has_auth)
                        : Boolean(userAuth.has_auth);
                };
                const currentFavoriteTag = () => {
                    // C站 / P站收藏没有 ordfav:/fav: 这种搜索 token，由 civFavoritesMode / pixivFavoritesMode 控制
                    if (currentSource() === "civitai" || currentSource() === "pixiv") return "";
                    return currentSource() === "gelbooru"
                        ? `fav:${userAuth.gelbooru_user_id || ""}`
                        : `ordfav:${userAuth.username || ""}`;
                };

                /* ===== 作者查找（D 站，逻辑对齐 C 站）=====
                   「历史 / 收藏夹 / 工作流 / 作者」四个模式按钮像单选一样互斥，后选的取消先选的。
                   作者不进搜索框：请求层把作者 tag 拼到 tags 串最前面，
                   这样搜索框保持干净，也不会被「只取前两个 tag」截掉。 */
                /* 作者筛选的存储 key 按站源分开：D/G 用 authorFilterName；C站是 username，用 civAuthorFilterName；P站用 pixivAuthorFilterName */
                function authorStorageKey(source) {
                    const src = source || loadFromLocalStorage('sourceSite', null) || 'danbooru';
                    if (src === 'civitai') return 'civAuthorFilterName';
                    if (src === 'pixiv') return 'pixivAuthorFilterName';
                    return 'authorFilterName';
                }
                let dAuthorName = String(loadFromLocalStorage(authorStorageKey(), '') || '');
                const dMultiOn = () => Boolean(loadFromLocalStorage('multiFilter', false));   // 保留兼容（历史遗留），当前互斥不再依赖它
                /* 显示名 → 站点 tag：空白统一成下划线（两个站的 tag 都是下划线风格） */
                const authorNameToTag = (name) => String(name || '')
                    .trim()
                    .replace(/[,，]+/g, ' ')
                    .split(/\s+/)
                    .filter(Boolean)
                    .join('_');
                const activeAuthorTag = () => {
                    // P站作者是显示名（可含空格），不做 D/G 的下划线转换
                    if (currentSource() === "pixiv") return String(dAuthorName || "").trim();
                    return authorNameToTag(dAuthorName);
                };
                /* 「收藏夹 / 工作流 / 历史 / 作者」四种互斥按钮是否有任意一个开着。
                   模式切换前记下普通视图的浏览位置，退出模式后回到之前选中的卡片。 */
                const inSpecialGalleryMode = () => {
                    try {
                        if (historyMode) return true;
                        const src = currentSource();
                        if (src === "civitai") {
                            if (civFavoritesMode) return true;
                            if (typeof civWfBox !== "undefined" && civWfBox && civWfBox.checked) return true;
                        } else if (src === "pixiv") {
                            if (pixivFavoritesMode) return true;
                            if (typeof pixivWfBox !== "undefined" && pixivWfBox && pixivWfBox.checked) return true;
                        } else {
                            const favTag = currentFavoriteTag();
                            if (hasFavoriteAuth() && favTag && (searchInput?.value || "").includes(favTag)) return true;
                        }
                        if (activeAuthorTag()) return true;
                    } catch (e) { /* 忽略 */ }
                    return false;
                };

                const getToastLevel = (type) => {
                    // 将toast类型映射到全局toast管理器的等级
                    const levelMap = {
                        'success': 'success',
                        'error': 'error',
                        'warning': 'warning',
                        'info': 'info'
                    };
                    return levelMap[type] || 'info';
                };

                // 收藏管理功能
                /* C站收藏：本地 favorites.json + 可选 C站收藏夹同步。
                   走 /malora_civitai/toggle_favorite（需要完整 item），返回 {status:'added'|'removed'}。 */
                const toggleCivitaiFavorite = async (postId, button = null) => {
                    const post = posts.find(p => String(p.id) === String(postId));
                    const item = post && post._civItem;
                    if (!item) {
                        showToast("找不到 C 站图片数据，无法收藏", "warning");
                        return { success: false, error: "missing item" };
                    }
                    if (button) {
                        button.disabled = true;
                        button.dataset.originalHTML = button.innerHTML;
                        button.innerHTML = '<div class="spinner"></div>';
                    }
                    try {
                        const resp = await maFetch("/malora_civitai/toggle_favorite", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ item }),
                        });
                        const data = await resp.json();
                        if (!resp.ok || !data || (data.status !== "added" && data.status !== "removed")) {
                            const msg = (data && (data.message || data.error)) || ("HTTP " + resp.status);
                            showToast("收藏操作失败：" + msg, "error", button);
                            if (button) { button.disabled = false; button.innerHTML = button.dataset.originalHTML || button.innerHTML; }
                            return { success: false, error: msg };
                        }
                        const idStr = String(postId);
                        const added = data.status === "added";
                        if (added) {
                            if (!userFavorites.includes(idStr)) userFavorites.push(idStr);
                        } else {
                            userFavorites = userFavorites.filter(x => x !== idStr);
                        }
                        if (button) {
                            button.disabled = false;
                            if (added) {
                                button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="#FFD700" stroke="#FFD700" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path></svg>`;
                                button.title = t('unfavorite');
                                button.classList.add("favorited");
                            } else {
                                button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path></svg>`;
                                button.title = t('favorite');
                                button.classList.remove("favorited");
                            }
                            showToast(added ? (t('favorite') + '成功') : '已取消收藏', 'success', button);
                        }
                        if (data.sync_error) showToast("本地收藏已更新，但未能同步到 C 站：" + data.sync_error, "warning");
                        return { success: true, status: data.status };
                    } catch (e) {
                        logger.warn("C站收藏失败:", e);
                        if (button) { button.disabled = false; button.innerHTML = button.dataset.originalHTML || button.innerHTML; }
                        showToast("收藏操作失败：" + (e?.message || e), "error");
                        return { success: false, error: String(e) };
                    }
                };
                /* P站收藏：本地 py/malora_gallery/pixiv_favorites.json。
                   走 /malora_gallery/pixiv/toggle_favorite（需要 P站原始 item），返回 {success, status:'added'|'removed'}。 */
                const togglePixivFavorite = async (postId, button = null) => {
                    const post = posts.find(p => String(p.id) === String(postId));
                    /* 优先发原始 _pixivItem；历史卡片 / 缓存旧条目可能没有，直接把整张归一化卡片发给后端，
                       后端 two-way 兼容（post 带 source_site + preview_file_url 时直接存，否则按 raw 归一化）。 */
                    const item = post
                        ? (post._pixivItem || (post.source_site === "pixiv" && post.preview_file_url ? post : null))
                        : null;
                    if (!item) {
                        showToast("找不到 P站作品数据，无法收藏", "warning");
                        return { success: false, error: "missing item" };
                    }
                    const spinHTML = '<div class="spinner"></div>';
                    const starFilled = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="#FFD700" stroke="#FFD700" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path></svg>`;
                    const starEmpty = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path></svg>`;
                    if (button) {
                        button.disabled = true;
                        button.dataset.originalHTML = button.innerHTML;
                        button.innerHTML = spinHTML;
                    }
                    try {
                        const resp = await maFetch("/malora_gallery/pixiv/toggle_favorite", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ item }),
                        });
                        const data = await resp.json().catch(() => null);
                        if (!resp.ok || !data || !data.success || (data.status !== "added" && data.status !== "removed")) {
                            const msg = (data && (data.error || data.message)) || ("HTTP " + resp.status);
                            showToast("收藏操作失败：" + msg, "error", button);
                            if (button) { button.disabled = false; button.innerHTML = button.dataset.originalHTML || button.innerHTML; }
                            return { success: false, error: msg };
                        }
                        const idStr = (post && post.source_site === "pixiv" && post.pixiv_id)
                            ? `px_${post.pixiv_id}`
                            : String(postId);
                        const added = data.status === "added";
                        if (added) {
                            if (!userFavorites.includes(idStr)) userFavorites.push(idStr);
                            /* 多图作品平铺出的多张卡片共用作品收藏状态：一起标记已收藏 */
                            const pages = (post && post.source_site === "pixiv" && post.pixiv_id)
                                ? posts.filter(pp => pp && pp.source_site === "pixiv" && String(pp.pixiv_id || "") === String(post.pixiv_id))
                                : [];
                            for (const pp of pages) pp._favorited = true;
                        } else {
                            userFavorites = userFavorites.filter(x => x !== idStr);
                            const pages = (post && post.source_site === "pixiv" && post.pixiv_id)
                                ? posts.filter(pp => pp && pp.source_site === "pixiv" && String(pp.pixiv_id || "") === String(post.pixiv_id))
                                : [];
                            for (const pp of pages) pp._favorited = false;
                        }
                        if (post) post._favorited = added;
                        if (button) {
                            button.disabled = false;
                            if (added) {
                                button.innerHTML = starFilled;
                                button.title = t('unfavorite');
                                button.classList.add("favorited");
                            } else {
                                button.innerHTML = starEmpty;
                                button.title = t('favorite');
                                button.classList.remove("favorited");
                            }
                        }
                        try { maSpace.SGFeed?.invalidateFavoritesVersion?.(); } catch (e) { /* 忽略 */ }
                        showToast(added ? (t('favorite') + '成功') : '已取消收藏', 'success', button);
                        if (data.cloud_error) showToast("本地收藏已更新，但未能同步到 Pixiv 云端收藏：" + data.cloud_error, "warning");
                        return { success: true, status: data.status };
                    } catch (e) {
                        logger.warn("P站收藏失败:", e);
                        if (button) { button.disabled = false; button.innerHTML = button.dataset.originalHTML || button.innerHTML; }
                        showToast("收藏操作失败：" + (e?.message || e), "error");
                        return { success: false, error: String(e) };
                    }
                };
                const addToFavorites = async (postId, button = null) => {
                    if (currentSource() === "civitai") return toggleCivitaiFavorite(postId, button);
                    if (currentSource() === "pixiv") return togglePixivFavorite(postId, button);
                    if (!hasFavoriteAuth()) {
                        showToast(t('authRequired'), 'warning');
                        return { success: false, error: t('authRequired') };
                    }

                    // 显示加载状态
                    if (button) {
                        button.disabled = true;
                        const originalHTML = button.innerHTML;
                        button.innerHTML = '<div class="spinner"></div>';
                        button.dataset.originalHTML = originalHTML;
                    }

                    try {
                        const response = await maFetch('/malora_gallery/favorites/add', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                            },
                            body: JSON.stringify({ post_id: postId, source: currentSource() })
                        });
                        const data = await response.json();

                        // 恢复按钮状态
                        if (button) {
                            button.disabled = false;
                            if (data.success || data.message === "已收藏，无需重复操作") {
                                button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="#FFD700" stroke="#FFD700" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path>
                                </svg>`;
                                button.title = t('unfavorite');
                                button.classList.add('favorited');
                                if (!userFavorites.includes(String(postId))) {
                                    userFavorites.push(String(postId));
                                }
                                // 显示收藏成功提示
                                showToast(t('favorite') + '成功', 'success', button);
                            } else {
                                button.innerHTML = button.dataset.originalHTML || originalHTML;
                            }
                            delete button.dataset.originalHTML;
                        }

                        if (!data.success) {
                            const rawError = String(data.error || "");
                            let errorMsg = formatGalleryError(data, "未知错误").summary;
                            if (rawError.includes("网络错误")) {
                                showError(data);
                            } else if (rawError.includes("认证") || rawError.includes("401")) {
                                errorMsg = `${errorMsg}\n\n${t('authRequired')}`;
                                if (confirm(errorMsg + "\n\n是否打开设置？")) {
                                    showSettingsDialog();
                                }
                            } else if (rawError.includes("Rate Limited") || rawError.includes("429")) {
                                showError(data);
                            } else {
                                showError(data);
                            }
                        }

                        return data;
                    } catch (e) {
                        logger.warn("添加收藏失败:", e);
                        showError({
                            error: `网络错误 - 无法连接到${currentSource() === "gelbooru" ? "Gelbooru" : "Danbooru"}服务器`,
                            error_info: {
                                title: "收藏请求失败",
                                summary: `网络错误 - 无法连接到${currentSource() === "gelbooru" ? "Gelbooru" : "Danbooru"}服务器`,
                                causes: ["浏览器请求 ComfyUI 后端失败，或 ComfyUI 后端无法访问目标站点。"],
                                suggestions: ["确认 ComfyUI 后端仍在运行。", "检查网络、代理和防火墙。"],
                                tip: "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。",
                                details: { raw_exception: `${e.name || "Error"}: ${e.message || e}` },
                            },
                        });
                        if (button) {
                            button.disabled = false;
                            button.innerHTML = button.dataset.originalHTML || '<svg>...</svg>';  // 恢复
                            delete button.dataset.originalHTML;
                        }
                        return { success: false, error: "网络错误" };
                    }
                };

                const removeFromFavorites = async (postId, button = null) => {
                    if (currentSource() === "civitai") return toggleCivitaiFavorite(postId, button);
                    if (currentSource() === "pixiv") return togglePixivFavorite(postId, button);
                    if (!hasFavoriteAuth()) {
                        showToast(t('authRequired'), 'warning');
                        return { success: false, error: t('authRequired') };
                    }

                    // 显示加载状态
                    if (button) {
                        button.disabled = true;
                        const originalHTML = button.innerHTML;
                        button.innerHTML = '<div class="spinner"></div>';
                        button.dataset.originalHTML = originalHTML;
                    }

                    try {
                        const response = await maFetch('/malora_gallery/favorites/remove', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                            },
                            body: JSON.stringify({ post_id: postId, source: currentSource() })
                        });
                        let data;
                        if (response.status === 204) {
                            // 204 No Content 表示成功，但没有响应体
                            data = { success: true, message: "取消收藏成功" };
                        } else {
                            data = await response.json();
                        }

                        // 恢复按钮状态
                        if (button) {
                            button.disabled = false;
                            if (data.success) {
                                button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path>
                                </svg>`;
                                button.title = t('favorite');
                                button.classList.remove('favorited');
                                const index = userFavorites.indexOf(String(postId));
                                if (index > -1) {
                                    userFavorites.splice(index, 1);
                                }
                                // 显示取消收藏成功提示
                                showToast(t('unfavorite') + '成功', 'success', button);
                            } else {
                                button.innerHTML = button.dataset.originalHTML || originalHTML;
                            }
                            delete button.dataset.originalHTML;
                        }

                        if (!data.success) {
                            const rawError = String(data.error || "");
                            let errorMsg = formatGalleryError(data, "未知错误").summary;
                            if (rawError.includes("网络错误")) {
                                showError(data);
                            } else if (rawError.includes("认证") || rawError.includes("401")) {
                                errorMsg = `${errorMsg}\n\n${t('authRequired')}`;
                                if (confirm(errorMsg + "\n\n是否打开设置？")) {
                                    showSettingsDialog();
                                }
                            } else if (rawError.includes("Rate Limited") || rawError.includes("429")) {
                                showError(data);
                            } else {
                                showError(data);
                            }
                        }

                        return data;
                    } catch (e) {
                        logger.warn("移除收藏失败:", e);
                        showError({
                            error: `网络错误 - 无法连接到${currentSource() === "gelbooru" ? "Gelbooru" : "Danbooru"}服务器`,
                            error_info: {
                                title: "取消收藏请求失败",
                                summary: `网络错误 - 无法连接到${currentSource() === "gelbooru" ? "Gelbooru" : "Danbooru"}服务器`,
                                causes: ["浏览器请求 ComfyUI 后端失败，或 ComfyUI 后端无法访问目标站点。"],
                                suggestions: ["确认 ComfyUI 后端仍在运行。", "检查网络、代理和防火墙。"],
                                tip: "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。",
                                details: { raw_exception: `${e.name || "Error"}: ${e.message || e}` },
                            },
                        });
                        if (button) {
                            button.disabled = false;
                            button.innerHTML = button.dataset.originalHTML || '<svg>...</svg>';
                            delete button.dataset.originalHTML;
                        }
                        return { success: false, error: "网络错误" };
                    }
                };

                const loadFavorites = async (source = currentSource()) => {
                    const requestedSource = source;
                    try {
                        if (requestedSource === "civitai") {
                            // C站收藏存在本地 favorites.json（{id: item}），post id 用 civ_ 前缀
                            const response = await maFetch(`/malora_civitai/get_all_favorites_data`);
                            const data = await response.json();
                            if (requestedSource !== currentSource()) return userFavorites;
                            userFavorites = Object.keys(data || {}).map(id => `civ_${id}`);
                            return userFavorites;
                        }
                        if (requestedSource === "pixiv") {
                            // P站收藏存在本地 pixiv_favorites.json（{work_id: post}），post id 用 px_ 前缀
                            const response = await maFetch(`/malora_gallery/pixiv/get_all_favorites_data`);
                            const data = await response.json();
                            if (requestedSource !== currentSource()) return userFavorites;
                            userFavorites = Object.keys(data || {}).map(id => `px_${id}`);
                            return userFavorites;
                        }
                        const response = await maFetch(`/malora_gallery/favorites?source=${encodeURIComponent(requestedSource)}`);
                        const data = await response.json();
                        // A rapid source switch can leave an older request in flight.
                        // Never let that response replace the new source's favorites.
                        if (requestedSource !== currentSource()) return userFavorites;
                        if (!data.success) {
                            const errorMsg = data.error || "收藏列表读取失败";
                            logger.warn("加载收藏列表失败:", errorMsg);
                            if (hasFavoriteAuth()) {
                                showToast(errorMsg, "warning");
                            }
                            userFavorites = [];
                            return userFavorites;
                        }
                        userFavorites = (data.favorites || []).map(id => String(id));
                        return userFavorites;
                    } catch (e) {
                        logger.warn("加载收藏列表失败:", e);
                        userFavorites = [];
                        return userFavorites;
                    }
                };

                // 语言管理功能：只跟随 ComfyUI 的 Comfy.Locale
                const loadLanguage = async () => {
                    const lang = galleryResolveLanguage();
                    globalMultiLanguageManager.setLanguage(lang, true);
                    gallerySetLanguage(lang);
                };

                const saveLanguage = async (language) => {
                    // 语言只跟随 ComfyUI 的 Comfy.Locale：在画廊里切换时同步修改 ComfyUI 自己的语言设置，不再使用本地覆盖项
                    try {
                        if (language !== 'zh' && language !== 'en') return false;
                        try { maStore.removeItem('MPL_LANG'); maStore.removeItem('SG_LANG'); } catch (e) { /* ignore */ }
                        const uiSettings = (typeof app !== 'undefined' && app && app.ui) ? app.ui.settings : null;
                        if (uiSettings && typeof uiSettings.setSettingValue === 'function') {
                            uiSettings.setSettingValue('Comfy.Locale', language);
                        }
                        try { maStore.setItem('Comfy.Locale', language); } catch (e) { /* ignore */ }
                        return true;
                    } catch (e) {
                        logger.warn("保存语言设置失败:", e);
                        return false;
                    }
                };

                // 更新界面文本
                const updateInterfaceTexts = () => {
                    // 更新搜索框
                    searchInput.placeholder = t('searchPlaceholder');

                    // 更新按钮文本和提示
                    const categoryButton = categoryDropdown.querySelector('.lywma-danbooru-category-button');
                    if (categoryButton) {
                        categoryButton.innerHTML = `${t('categories')} <svg class="arrow-down" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
                        categoryButton.title = t('categoriestooltip');
                    }

                    const formattingButton = formattingDropdown.querySelector('.lywma-danbooru-category-button');
                    if (formattingButton) {
                        formattingButton.innerHTML = `${t('formatting')} <svg class="arrow-down" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
                        formattingButton.title = t('formattingTooltip');
                    }

                    if (ratingSelect) {
                        ratingSelect.title = t('ratingTooltip');
                        ratingSelect.querySelectorAll('option').forEach((opt) => {
                            const key = opt.dataset.ratingKey;
                            if (key) opt.textContent = t(key);
                        });
                    }

                    // 更新类别标签
                    const categoryItems = categoryDropdown.querySelectorAll('.lywma-danbooru-category-item label');
                    const categoryKeys = ['artist', 'copyright', 'character', 'general', 'meta'];
                    categoryItems.forEach((label, index) => {
                        if (categoryKeys[index]) {
                            label.textContent = t(categoryKeys[index]);
                        }
                    });

                    // 更新格式选项
                    const formatItems = formattingDropdown.querySelectorAll('.lywma-danbooru-category-item label');
                    if (formatItems.length >= 2) {
                        formatItems[0].textContent = t('escapeBrackets');
                        formatItems[1].textContent = t('replaceUnderscores');
                    }

                    // 更新按钮tooltip
                    rankingButton.title = t('rankingTooltip');
                    favoritesButton.title = t('favorites');
                    refreshButton.title = t('refreshTooltip');
                    settingsButton.title = t('settings');
                    filterButton.title = t('filterTooltip');
                    paginationControls.setAttribute('aria-label', t('pagination'));
                    previousPageButton.title = t('previousPage');
                    previousPageButton.setAttribute('aria-label', t('previousPage'));
                    nextPageButton.title = t('nextPage');
                    nextPageButton.setAttribute('aria-label', t('nextPage'));
                    pageJumpInput.title = t('pageNumber');
                    pageJumpInput.setAttribute('aria-label', t('pageNumber'));
                    jumpPageButton.textContent = t('jumpToPage');
                    jumpPageButton.title = t('jumpToPage');
                    updatePaginationControls();

                    // 更新排行榜按钮文本
                    const rankingIcon = rankingButton.querySelector('.icon');
                    if (rankingIcon) {
                        rankingButton.innerHTML = rankingIcon.outerHTML + t('ranking');
                    }

                    // 更新收藏夹按钮文本
                    const favoritesIcon = favoritesButton.querySelector('.icon');
                    if (favoritesIcon) {
                        favoritesButton.innerHTML = favoritesIcon.outerHTML + t('favorites');
                    }

                    // 更新加载状态文本
                    const loadingElement = imageGrid.querySelector('.lywma-danbooru-loading');
                    if (loadingElement) {
                        loadingElement.textContent = t('loading');
                    }

                    // 更新侧边栏按钮文本（如果设置对话框已打开）
                    const sidebarButtons = document.querySelectorAll('.sidebar-button');
                    sidebarButtons.forEach(button => {
                        const key = button.dataset.key;
                        if (key) {
                            const titleSpan = button.querySelector('.sidebar-button-title');
                            if (titleSpan) {
                                titleSpan.textContent = t(key + 'Section');
                            }
                        }
                    });
                };

                // 「其他设置 → 界面语言」是统一入口：切换后同步更新画廊的翻译器与界面文案
                try {
                    window.addEventListener('mpl-language-changed', (ev) => {
                        const raw = ev && ev.detail ? ev.detail.lang : '';
                        const lang = (raw === 'zh' || raw === 'en') ? raw : galleryResolveLanguage();
                        globalMultiLanguageManager.setLanguage(lang, true);
                        gallerySetLanguage(lang);
                        try { updateInterfaceTexts(); } catch (e) { /* ignore */ }
                    });
                } catch (e) { /* ignore */ }

                const searchInput = $el("input.lywma-danbooru-search-input.sg-input", { type: "text", placeholder: t('searchPlaceholder'), title: t('searchPlaceholder') });
                const SOURCE_SITES = [
                    { value: "danbooru", label: "Danbooru" },
                    { value: "gelbooru", label: "Gelbooru" },
                    { value: "civitai", label: "Civitai" },
                    { value: "pixiv", label: "P站 (Pixiv)" },
                ];
                const VALID_SOURCES = SOURCE_SITES.map(s => s.value);
                // 首帧就要正确：值一律先按 maStore 里的记忆态渲染，
                // 不要等异步设置回来再 updateSourceState()（那一下就是"闪"）。
                const rememberedSource = (() => {
                    const v = loadFromLocalStorage('sourceSite', null);
                    return VALID_SOURCES.includes(v) ? v : "danbooru";
                })();
                const rememberedDisplayAll = Boolean(loadFromLocalStorage('gelbooruDisplayAllSiteContent', false));
                const sourceSelect = $el("select.lywma-danbooru-source-select.sg-select", {
                    title: t('sourceTooltip')
                }, SOURCE_SITES.map(site => $el("option", {
                    value: site.value,
                    textContent: site.label
                })));
                try { sourceSelect.value = rememberedSource; } catch (e) { /* 忽略 */ }
                const displayAllInputEl = $el("input", { type: "checkbox" });
                displayAllInputEl.checked = rememberedDisplayAll;
                const displayAllSiteContentToggle = $el("label.lywma-danbooru-gelbooru-display-all-toggle.sg-check", {
                    title: t('displayAllSiteContentTooltip')
                }, [
                    displayAllInputEl,
                    $el("span", { textContent: t('displayAllSiteContent') })
                ]);
                /* 用属性而不是 attribute，避免 hidden="false" 反而隐藏 */
                displayAllSiteContentToggle.hidden = rememberedSource !== "gelbooru";
                /* 按站源切换工具栏：C站显示自己的 5 下拉+搜索+工作流控件组，D/G 显示自己的搜索+筛选控件组；
                   站源下拉/刷新/设置始终常驻。用 function 声明提升 + try/catch 兼容早期调用。 */
                function refreshCivitaiControls(source) {
                    try {
                        const isCiv = source === "civitai";
                        const isPixiv = source === "pixiv";
                        const isDG = !isCiv && !isPixiv;
                        if (typeof dgControls !== "undefined" && dgControls) dgControls.style.display = isDG ? "flex" : "none";
                        if (typeof civControls !== "undefined" && civControls) civControls.style.display = isCiv ? "flex" : "none";
                        if (typeof pixivControls !== "undefined" && pixivControls) pixivControls.style.display = isPixiv ? "flex" : "none";
                        // 搜索框也按站源切换（都摆在站源左边）
                        if (typeof dgSearchField !== "undefined" && dgSearchField) dgSearchField.style.display = isDG ? "flex" : "none";
                        if (typeof civSearchField !== "undefined" && civSearchField) civSearchField.style.display = isCiv ? "flex" : "none";
                        if (typeof pixivSearchField !== "undefined" && pixivSearchField) pixivSearchField.style.display = isPixiv ? "flex" : "none";
                        // P站：进站源时顺手拉一次站点配置（可用月份 / 图床地址），只拉一次
                        if (isPixiv && typeof ensurePixivConfig === "function") { try { ensurePixivConfig(); } catch (e) { /* 忽略 */ } }
                        // D/G 专属的「筛选」对话框（起始时间/起始页）对 C站 / P站无意义，隐藏
                        // .sg-btn 有 display:inline-flex !important，用 hidden 属性隐藏
                        if (typeof filterButton !== "undefined" && filterButton) filterButton.hidden = !isDG;
                        // 「工作流」开关：C站 / P站各一个（放在第二行「收藏夹」后面），D/G 下隐藏
                        // .sg-check 有 display:inline-flex !important，必须用 hidden 属性隐藏（CSS 里有 [hidden] 规则）
                        if (typeof civWfCheck !== "undefined" && civWfCheck) civWfCheck.hidden = !isCiv;
                        if (typeof pixivWfCheck !== "undefined" && pixivWfCheck) pixivWfCheck.hidden = !isPixiv;
                        // 作者框在 C站下作为 Civitai username 使用，P站下作为 P站作者名 / ID 使用
                        if (typeof authorInput !== "undefined" && authorInput) {
                            authorInput.placeholder = isCiv ? "C站作者 (username)" : (isPixiv ? "P站作者名 / ID" : "作者名");
                        }
                        if (typeof authorField !== "undefined" && authorField) {
                            authorField.title = isCiv
                                ? "按 C站作者(username)筛选"
                                : (isPixiv
                                    ? "按 P站作者名或作者 ID 筛选"
                                    : "按作者筛选：填 Danbooru / Gelbooru 的作者 tag 名");
                        }
                        // 同步收藏夹按钮 active 状态（C站 / P站是收藏视图开关，D/G 是搜索 token）
                        if (typeof updateFavoritesButtonState !== "undefined") {
                            try { updateFavoritesButtonState(); } catch (e) { /* 定义前忽略 */ }
                        }
                    } catch (e) { /* 初始化早期忽略 */ }
                }
                const updateSourceState = () => {
                    const selectedSource = VALID_SOURCES.includes(uiSettings.source_site) ? uiSettings.source_site : "danbooru";
                    sourceSelect.value = selectedSource;
                    const favoritesDisabled = false;
                    favoritesButton.disabled = favoritesDisabled;
                    favoritesButton.style.opacity = favoritesDisabled ? "0.45" : "";
                    favoritesButton.title = favoritesDisabled ? t('sourceFavoritesUnsupported') : t('favorites');
                    displayAllSiteContentToggle.hidden = selectedSource !== "gelbooru";
                    const displayAllInput = displayAllSiteContentToggle.querySelector("input");
                    if (displayAllInput) {
                        displayAllInput.checked = Boolean(uiSettings.gelbooru_display_all_site_content);
                    }
                    /* Civitai 站点：隐藏 D 站专属的「标签类别/分级」下拉与作者/排行等不适用于 C 站的控件，
                       由 C 站自己的分级/参数下拉代替（见 fetchAndRender 的 civitai 分支与 refreshCivitaiControls）。 */
                    if (typeof refreshCivitaiControls === "function") refreshCivitaiControls(selectedSource);
                };
                const RATING_VALUES = ["general", "sensitive", "questionable", "explicit"];
                const DEFAULT_RATING_VALUES = ["general"]; // D/G 站默认分级：普通
                const TAG_CATEGORY_ORDER = ["artist", "copyright", "character", "general", "meta"];
                const normalizePostRating = (rating) => {
                    const map = { g: "general", s: "sensitive", q: "questionable", e: "explicit" };
                    return map[rating] || rating;
                };
                /* 逐张卡片判断分级（不看当前查询的分级筛选）：
                   P站优先看作品标签里的 R-18 / R-15（防止缓存或旧结构丢了 rating 字段），
                   C站/其他回退 rating / browsingLevel。 */
                const resolvePostRating = (post) => {
                    if (!post || typeof post !== "object") return "";
                    if (post.source_site === "pixiv" || post._pixivItem) {
                        let tags = post.tags ?? post._pixivItem?.tags ?? "";
                        if (typeof tags === "string") {
                            try {
                                const parsed = JSON.parse(tags);
                                if (Array.isArray(parsed)) tags = parsed;
                            } catch (e) { tags = tags.split(/\s+/); }
                        }
                        if (Array.isArray(tags)) {
                            const joined = tags.map(String).join(" ");
                            if (joined.includes("R-18")) return "explicit";
                            if (joined.includes("R-15")) return "questionable";
                        }
                    }
                    let r = normalizePostRating(String(post.rating || "").trim().toLowerCase());
                    if (r && r !== "undefined") return r;
                    const lvlRaw = post.browsingLevel ?? post._civItem?.browsingLevel;
                    if (lvlRaw !== undefined && lvlRaw !== null && lvlRaw !== "") {
                        const lvl = Number(lvlRaw) || 0;
                        if (lvl > 0) return lvl >= 16 ? "explicit" : lvl >= 8 ? "questionable" : lvl >= 4 ? "sensitive" : "general";
                    }
                    return "";
                };
                // D/G 站分级：与 C 站一致的单选三项（安全=普通+敏感，限制=可疑+露骨）
                const RATING_GROUPS = {
                    all: [],
                    safe: ["general", "sensitive"],
                    restricted: ["questionable", "explicit"],
                };
                const RATING_OPTION_KEYS = ["all", "safe", "restricted"];
                const ratingGroupFromValues = (selectedRatings) => {
                    const values = Array.isArray(selectedRatings)
                        ? selectedRatings.filter(v => RATING_VALUES.includes(v))
                        : [];
                    if (values.length === 0 || values.length === RATING_VALUES.length) return "all";
                    const hasSafe = values.some(v => v === "general" || v === "sensitive");
                    const hasRestricted = values.some(v => v === "questionable" || v === "explicit");
                    if (hasSafe && !hasRestricted) return "safe";
                    if (hasRestricted && !hasSafe) return "restricted";
                    return "all";
                };
                const createRatingSelect = () => {
                    const select = $el("select.lywma-danbooru-rating-select.sg-select", { title: t('ratingTooltip') });
                    RATING_OPTION_KEYS.forEach((key) => {
                        select.appendChild($el("option", {
                            value: key,
                            textContent: t(key),
                            dataset: { ratingKey: key }
                        }));
                    });
                    return select;
                };
                const ratingSelect = createRatingSelect();
                const getSelectedRatings = () => [...(RATING_GROUPS[ratingSelect.value] || [])];
                const applySelectedRatings = (selectedRatings = RATING_VALUES) => {
                    ratingSelect.value = ratingGroupFromValues(selectedRatings);
                    saveToLocalStorage('ratingGroup', ratingSelect.value);
                };
                const initRatingSelection = () => {
                    const savedGroup = loadFromLocalStorage('ratingGroup', null);
                    if (savedGroup && RATING_OPTION_KEYS.includes(savedGroup)) {
                        ratingSelect.value = savedGroup;
                        return;
                    }
                    const savedRatingValues = loadFromLocalStorage('ratingValues', null);
                    if (Array.isArray(savedRatingValues) && savedRatingValues.length > 0) {
                        applySelectedRatings(savedRatingValues);
                        return;
                    }
                    const savedRating = loadFromLocalStorage('ratingValue', null);
                    applySelectedRatings((savedRating && RATING_VALUES.includes(savedRating)) ? [savedRating] : DEFAULT_RATING_VALUES);
                };
                initRatingSelection();

                const createCategoryCheckbox = (name, checked = false) => { // Default to false, will be set later
                    const id = `lywma-danbooru-category-${name}`;
                    const checkbox = $el("input", { type: "checkbox", id, name, checked: checked, className: "lywma-danbooru-category-checkbox sg-checkbox" });
                    checkbox.addEventListener('change', async () => {
                        const newSelectedCategories = Array.from(categoryDropdown.querySelectorAll("input:checked")).map(i => i.name);
                        uiSettings.selected_categories = newSelectedCategories;
                        saveToLocalStorage('selectedCategories', newSelectedCategories);
                        await saveUiSettings(uiSettings);
                        updateSelectionData();
                    });
                    return $el("div.lywma-danbooru-category-item.sg-menu__item", [
                        checkbox,
                        $el("label", { htmlFor: id, textContent: t(name) })
                    ]);
                };

                const categoryDropdown = $el("div.lywma-danbooru-category-dropdown.sg-dropdown", [
                    $el("button.lywma-danbooru-category-button.sg-btn", {
                        innerHTML: `${t('categories')} <svg class="arrow-down" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`,
                        title: t('categoriestooltip')
                    }),
                    $el("div.lywma-danbooru-category-list.sg-menu", {}, [
                        createCategoryCheckbox("artist"),
                        createCategoryCheckbox("copyright"),
                        createCategoryCheckbox("character"),
                        createCategoryCheckbox("general"),
                        createCategoryCheckbox("meta")
                    ])
                ]);

                const createFormattingCheckbox = (name, label, checked = true) => {
                    const id = `lywma-danbooru-format-${name}`;
                    const checkbox = $el("input", { type: "checkbox", id, name, checked, className: "lywma-danbooru-format-checkbox sg-checkbox" });
                    checkbox.addEventListener('change', async () => {
                        const newFormattingOptions = {
                            escapeBrackets: formattingDropdown.querySelector('[name="escapeBrackets"]').checked,
                            replaceUnderscores: formattingDropdown.querySelector('[name="replaceUnderscores"]').checked,
                        };
                        uiSettings.formatting = newFormattingOptions;
                        saveToLocalStorage('formatting', newFormattingOptions);
                        await saveUiSettings(uiSettings);
                        updateSelectionData();
                    });
                    return $el("div.lywma-danbooru-category-item.sg-menu__item", [
                        checkbox,
                        $el("label", { htmlFor: id, textContent: label })
                    ]);
                };

                const formattingDropdown = $el("div.lywma-danbooru-formatting-dropdown.lywma-danbooru-category-dropdown.sg-dropdown", [
                    $el("button.lywma-danbooru-category-button.sg-btn", {
                        innerHTML: `${t('formatting')} <svg class="arrow-down" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`,
                        title: t('formattingTooltip')
                    }),
                    $el("div.lywma-danbooru-category-list.sg-menu", {}, [
                        createFormattingCheckbox("escapeBrackets", t('escapeBrackets')),
                        createFormattingCheckbox("replaceUnderscores", t('replaceUnderscores')),
                    ])
                ]);
                formattingDropdown.style.display = "none"; // 旧「格式」勾选项不再展示，改由下方三选项下拉控制

                /* D/G 站「格式」下拉：与 P站同款选项，但转换逻辑走 sgDgConvertPrompt 适配 D/G 标签串 */
                const dgFormatSel = $el("select.dg-format-select.sg-select", { title: sgPromptFormatTitle });
                sgPromptFormatOptions.forEach(([value, label]) => {
                    dgFormatSel.appendChild($el("option", { value, textContent: label }));
                });
                {
                    const stDg = readNodeUiState();
                    const dgState = stDg && stDg.dg ? stDg.dg : null;
                    let nodeFormat = dgState ? dgState.promptFormat : undefined;
                    if (dgState && dgState.promptFormatVersion !== SG_PROMPT_FORMAT_REV && nodeFormat === "anima") nodeFormat = "none";
                    let initFormat = (nodeFormat !== undefined && nodeFormat !== null)
                        ? nodeFormat
                        : (loadFromLocalStorage("dgPromptFormatV2", "none") ?? "none");
                    if (!sgPromptFormatOptions.some(([v]) => v === initFormat)) initFormat = "none";
                    dgPromptFormat = initFormat;
                    dgFormatSel.value = initFormat;
                }
                dgFormatSel.addEventListener("change", () => {
                    dgPromptFormat = dgFormatSel.value;
                    saveToLocalStorage("dgPromptFormatV2", dgPromptFormat);
                    try { if (typeof snapshotNodeUiState === "function") snapshotNodeUiState(); } catch (e) { /* 忽略 */ }
                    try { if (typeof updateSelectionData === "function") updateSelectionData(); } catch (e) { /* 忽略 */ }
                });

                sourceSelect.addEventListener('change', () => {
                    uiSettings.source_site = sourceSelect.value;
                    saveToLocalStorage('sourceSite', uiSettings.source_site);
                    // 切源清空 C站分页状态 / 收藏视图（避免带上一站的游标或视图进新站）
                    civFavoritesMode = false;
                    civCursorStack = [];
                    civNextCursor = null;
                    pixivFavoritesMode = false;
                    /* 排序下拉的选项与语法随站点变化（D 站 order:* / G 站 sort:*） */
                    try { rebuildSortOptions(); } catch (e) { /* 初始化尚未完成时忽略 */ }
                    // 排行榜标签是站点相关的，切源时同步替换，避免沿用另一站的语法导致空列表
                    const currentTokens = splitSearchTokens(searchInput.value);
                    if (currentTokens.some(isRankingToken)) {
                        const expectedToken = rankingTokenForSource();
                        searchInput.value = currentTokens
                            .map(token => (isRankingToken(token) ? expectedToken : token))
                            .join(', ');
                        saveToLocalStorage('searchValue', searchInput.value);
                        updateRankingButtonState();
                    }
                    updateSourceState();
                    if (uiSettings.source_site === "pixiv") {
                        try { ensurePixivConfig(); } catch (e) { /* 初始化早期忽略 */ }
                    }
                    // D/G 的标签自动补全只对 D/G 有意义；C站 / P站下别让补全请求落到 Danbooru 适配器
                    searchAutocomplete.source = (uiSettings.source_site === "civitai" || uiSettings.source_site === "pixiv") ? "danbooru" : uiSettings.source_site;
                    // 作者框按站源分别记忆（D/G 是 author tag，C站是 username）
                    try {
                        dAuthorName = String(loadFromLocalStorage(authorStorageKey(), '') || '');
                        authorInput.value = dAuthorName;
                        authorClearButton.style.display = dAuthorName ? "flex" : "none";
                        authorLocked = Boolean(activeAuthorTag());
                        syncTimeRatingLock();
                    } catch (e) { /* 初始化早期忽略 */ }
                    // Go straight to the useful posts request. A separate
                    // connectivity preflight would add another upstream round
                    // trip, while the posts endpoint already reports failures.
                    networkStatus = { connected: true, lastChecked: Date.now(), lastError: null };
                    posts = [];
                    seenPostIds.clear();
                    lastPostId = null;
                    logger.info(`[sourceChange] 源切换为${uiSettings.source_site}, seenPostIds清空, lastPostId清空`);
                    Object.keys(originalPostCache).forEach(key => delete originalPostCache[key]);
                    temporaryTagEdits = {};
                    updateSelectionData();
                    // Rendering is the critical path. Persistence and favorites
                    // refresh are independent and must not delay the first grid.
                    fetchAndRender(true);
                    void Promise.allSettled([
                        saveUiSettings({ ...uiSettings }),
                        loadFavorites(uiSettings.source_site),
                    ]);
                });

                displayAllSiteContentToggle.querySelector("input").addEventListener('change', async (event) => {
                    uiSettings.gelbooru_display_all_site_content = Boolean(event.target.checked);
                    saveToLocalStorage('gelbooruDisplayAllSiteContent', uiSettings.gelbooru_display_all_site_content);
                    await saveUiSettings(uiSettings);
                    if ((uiSettings.source_site || "danbooru") === "gelbooru") {
                        posts = [];
                        Object.keys(originalPostCache).forEach(key => delete originalPostCache[key]);
                        temporaryTagEdits = {};
                        updateSelectionData();
                        fetchAndRender(true);
                    }
                });

                document.addEventListener("click", (e) => {
                    const dropdowns = [categoryDropdown, formattingDropdown];
                    dropdowns.forEach(dropdown => {
                        const list = dropdown.querySelector(".lywma-danbooru-category-list");
                        const button = dropdown.querySelector(".lywma-danbooru-category-button");

                        if (!button || !list) return;

                        if (!dropdown.contains(e.target)) {
                            list.classList.remove("show");
                            button.classList.remove("open");
                        } else if (e.target.closest(".lywma-danbooru-category-button")) {
                            // Close other dropdowns
                            dropdowns.forEach(otherDropdown => {
                                if (otherDropdown !== dropdown) {
                                    otherDropdown.querySelector(".lywma-danbooru-category-list")?.classList.remove("show");
                                    const otherButton = otherDropdown.querySelector(".lywma-danbooru-category-button");
                                    otherButton?.classList.remove("open");
                                }
                            });
                            list.classList.toggle("show");
                            button.classList.toggle("open");
                        }
                    });
                });

                // 排行榜按钮
                const rankingButton = $el("button.lywma-danbooru-ranking-button.sg-btn", {
                    title: t('rankingTooltip')
                });
                rankingButton.innerHTML = `
                   <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon">
                       <path d="M16 6L19 9L16 12"></path>
                       <path d="M8 12L5 9L8 6"></path>
                       <path d="M12 2V22"></path>
                       <path d="M3 9H21"></path>
                   </svg>
                   ${t('ranking')}`;

                // 收藏夹按钮
                const favoritesButton = $el("button.lywma-danbooru-favorites-button.sg-btn", {
                    title: t('favorites')
                });
                favoritesButton.innerHTML = `
                   <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon">
                       <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path>
                   </svg>
                   ${t('favorites')}`;

                // 导出设置
                const exportSettings = () => {
                    const settingsToExport = {
                        language: globalMultiLanguageManager.getLanguage(),
                        blacklist: currentBlacklist,
                        prompt_filter: {
                            enabled: filterEnabled,
                            tags: currentFilterTags,
                        },
                        ui: {
                            ...uiSettings,
                            source_site: uiSettings.source_site || "danbooru",
                            // Ensure formatting is included from the checkboxes directly
                            formatting: {
                                escapeBrackets: formattingDropdown.querySelector('[name="escapeBrackets"]').checked,
                                replaceUnderscores: formattingDropdown.querySelector('[name="replaceUnderscores"]').checked,
                            }
                        },
                    };

                    const blob = new Blob([JSON.stringify(settingsToExport, null, 2)], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = 'danbooru_gallery_settings.json';
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                    URL.revokeObjectURL(url);

                    showToast(t('exportSuccess'), 'success');
                };

                // 导入设置
                const importSettings = (dialog) => {
                    const input = document.createElement('input');
                    input.type = 'file';
                    input.accept = '.json';
                    input.onchange = (e) => {
                        const file = e.target.files[0];
                        if (!file) return;
                        const reader = new FileReader();
                        reader.onload = async (event) => {
                            try {
                                const s = JSON.parse(event.target.result);

                                const promises = [];
                                if (s.language && i18n[s.language]) {
                                    promises.push(saveLanguage(s.language));
                                }
                                if (Array.isArray(s.blacklist)) {
                                    promises.push(saveBlacklist(s.blacklist));
                                }
                                if (s.prompt_filter && typeof s.prompt_filter.enabled === 'boolean' && Array.isArray(s.prompt_filter.tags)) {
                                    promises.push(saveFilterTags(s.prompt_filter.tags, s.prompt_filter.enabled));
                                }
                                if (s.ui) {
                                    // Merge formatting settings correctly
                                    const newUiSettings = { ...uiSettings, ...s.ui };
                                    if (s.ui.formatting) {
                                        newUiSettings.formatting = { ...uiSettings.formatting, ...s.ui.formatting };
                                    }
                                    promises.push(saveUiSettings(newUiSettings));
                                }

                                const results = await Promise.all(promises);

                                if (results.some(res => res === false)) {
                                    showToast(t('saveFailed'), 'error');
                                    return;
                                }

                                showToast(t('importSuccess'), 'success');
                                dialog.remove();

                                await initializeApp();
                                showSettingsDialog();

                            } catch (error) {
                                logger.error("Failed to import settings:", error);
                                showToast(t('importError'), 'error');
                            }
                        };
                        reader.readAsText(file);
                    };
                    input.click();
                };

                /* ===== NSFW 模糊（默认开启）=====
                   按每张卡片自身的 rating 判断：普通 / 安全 / 全年龄以及 D/G 站的「敏感(sensitive)」保持清晰，
                   其余 NSFW 分级（可疑 / 露骨等）的卡片才模糊；不依赖当前查询筛选的分级。
                   默认每个面板各自记住自己的开关（存节点 properties，刷新/重启后不变）；
                   设置里可选项「刷新/重启时统一所有面板」开启后，启动时统一读取全局保存的开关状态。 */
                let nsfwBlurEnabled = (() => {
                    try {
                        const defaultFirstBlur = Boolean(loadFromLocalStorage(NSFW_BLUR_UNIFY_ON_RELOAD_KEY, true));
                        if (defaultFirstBlur) {
                            // 每个页面会话只在启动时应用一次「默认首次模糊」，之后新加节点/手动切换按最后一次状态走
                            if (!maSpace.__sgNsfwBlurBootApplied) {
                                maSpace.__sgNsfwBlurBootApplied = true;
                                // 初始工作流可能连续创建多个节点：这 2 秒内统一强制开启，避免切工作流时先清后糊
                                maSpace.__sgNsfwBlurBootForceUntil = Date.now() + 2000;
                                saveToLocalStorage(NSFW_BLUR_STORAGE_KEY, true);
                                return true;
                            }
                            return Boolean(loadFromLocalStorage(NSFW_BLUR_STORAGE_KEY, true));
                        }
                        const nodeState = readNodeUiState();
                        if (nodeState && typeof nodeState.nsfw_blur === "boolean") return nodeState.nsfw_blur;
                    } catch (e) { /* 忽略 */ }
                    return Boolean(loadFromLocalStorage(NSFW_BLUR_STORAGE_KEY, true));
                })();
                let nsfwBlurEyeButton = null;
                const NSFW_EYE_OPEN_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon">
                    <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"></path>
                    <circle cx="12" cy="12" r="3"></circle>
                </svg>`;
                const NSFW_EYE_OFF_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon">
                    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path>
                    <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path>
                    <line x1="1" y1="1" x2="23" y2="23"></line>
                </svg>`;
                const applyNsfwBlurState = () => {
                    container.classList.toggle("sg-nsfw-blur-on", nsfwBlurEnabled);
                    // 关闭状态显式标记；CSS 以「未关闭即模糊」为准，避免切换工作流时容器类瞬间缺失导致漏出原图
                    container.classList.toggle("sg-nsfw-blur-off", !nsfwBlurEnabled);
                    if (nsfwBlurEyeButton) {
                        nsfwBlurEyeButton.classList.toggle("active", nsfwBlurEnabled);
                        nsfwBlurEyeButton.innerHTML = nsfwBlurEnabled ? NSFW_EYE_OFF_SVG : NSFW_EYE_OPEN_SVG;
                        nsfwBlurEyeButton.title = nsfwBlurEnabled ? "NSFW 模糊：已开启（点击关闭）" : "NSFW 模糊：已关闭（点击开启）";
                        nsfwBlurEyeButton.setAttribute("aria-pressed", nsfwBlurEnabled ? "true" : "false");
                    }
                };
                const setNsfwBlurEnabled = (enabled, persist = true) => {
                    nsfwBlurEnabled = Boolean(enabled);
                    if (persist) {
                        saveToLocalStorage(NSFW_BLUR_STORAGE_KEY, nsfwBlurEnabled);
                        try { writeNodeUiState({ nsfw_blur: nsfwBlurEnabled }); } catch (e) { /* 忽略 */ }
                    }
                    applyNsfwBlurState();
                };

                // 创建设置页面对话框
                const showSettingsDialog = (initialState = {}) => {
                    const dialog = $el("div.lywma-danbooru-settings-dialog", {
                        style: {
                            position: "fixed",
                            top: "0",
                            left: "0",
                            width: "100%",
                            height: "100%",
                            backgroundColor: "rgba(0, 0, 0, 0.7)",
                            zIndex: "10000",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center"
                        }
                    });

                    
                    const dialogContent = $el("div.lywma-danbooru-settings-dialog-content", {
                        style: {
                            backgroundColor: "var(--comfy-menu-bg)",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "12px",
                            padding: "24px",
                            width: "800px",
                            maxWidth: "90vw",
                            height: "600px",
                            maxHeight: "90vh",
                            boxShadow: "0 8px 32px rgba(0, 0, 0, 0.3)",
                            display: "flex",
                            flexDirection: "column"
                        }
                    });

                    const mainContainer = $el("div", {
                        style: {
                            display: "flex",
                            flex: "1",
                            gap: "20px",
                            overflow: "hidden"
                        }
                    });


                    const sidebar = $el("div.lywma-danbooru-settings-sidebar", {
                        style: {
                            width: "180px",
                            flexShrink: "0",
                            borderRight: "1px solid var(--input-border-color)"
                        }
                    });


                    const scrollContainer = $el("div.lywma-danbooru-settings-scroll-container", {
                        style: {
                            flex: "1",
                            overflowY: "auto",
                            padding: "0 16px"
                        }
                    });

                    const title = $el("h2", {
                        textContent: t('settings'),
                        style: {
                            margin: "0 0 20px 0",
                            color: "var(--comfy-input-text)",
                            fontSize: "1.5em",
                            fontWeight: "600",
                            borderBottom: "2px solid var(--input-border-color)",
                            paddingBottom: "12px"
                        }
                    });

                    // 语言设置部分
                    const languageSection = $el("div.lywma-danbooru-settings-section", {
                        style: {
                            marginBottom: "20px",
                            padding: "16px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "8px",
                            backgroundColor: "var(--comfy-input-bg)"
                        }
                    });

                    const languageTitle = $el("h3", {
                        textContent: t('languageSettings'),
                        style: {
                            margin: "0 0 12px 0",
                            color: "var(--comfy-input-text)",
                            fontSize: "1.1em",
                            fontWeight: "500",
                            display: "flex",
                            alignItems: "center",
                            gap: "8px"
                        }
                    });

                    const languageIcon = $el("span", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="12" cy="12" r="10"></circle>
                            <line x1="2" y1="12" x2="22" y2="12"></line>
                            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path>
                        </svg>`
                    });

                    languageTitle.insertBefore(languageIcon, languageTitle.firstChild);

                    const languageOptions = $el("div", {
                        style: {
                            display: "flex",
                            gap: "12px"
                        }
                    });

                    const createLanguageButton = (lang, text) => {
                        const isActive = globalMultiLanguageManager.getLanguage() === lang;
                        const button = $el("button", {
                            textContent: text,
                            className: `lywma-danbooru-language-select-button ${isActive ? 'active' : ''}`,
                            dataset: { lang: lang } // Store lang in dataset
                        });
                        return button;
                    };

                    const zhButton = createLanguageButton('zh', '中文');
                    const enButton = createLanguageButton('en', 'English');

                    languageOptions.appendChild(zhButton);
                    languageOptions.appendChild(enButton);


                    languageSection.appendChild(languageTitle);
                    languageSection.appendChild(languageOptions);


                    // 黑名单设置部分
                    const blacklistSection = $el("div.lywma-danbooru-settings-section", {
                        style: {
                            marginBottom: "20px",
                            padding: "16px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "8px",
                            backgroundColor: "var(--comfy-input-bg)"
                        }
                    });

                    const blacklistTitle = $el("h3", {
                        textContent: t('blacklistSettings'),
                        style: {
                            margin: "0 0 8px 0",
                            color: "var(--comfy-input-text)",
                            fontSize: "1.1em",
                            fontWeight: "500",
                            display: "flex",
                            alignItems: "center",
                            gap: "8px"
                        }
                    });

                    const blacklistIcon = $el("span", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 6h18l-1.5 14H4.5L3 6z"></path>
                            <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                            <line x1="10" y1="11" x2="10" y2="17"></line>
                            <line x1="14" y1="11" x2="14" y2="17"></line>
                        </svg>`
                    });

                    blacklistTitle.insertBefore(blacklistIcon, blacklistTitle.firstChild);

                    const blacklistDescription = $el("p", {
                        textContent: t('blacklistDescription'),
                        style: {
                            margin: "0 0 12px 0",
                            color: "#888",
                            fontSize: "0.9em"
                        }
                    });

                    const blacklistTextarea = $el("textarea", {
                        placeholder: t('blacklistPlaceholder'),
                        value: initialState.blacklist ?? currentBlacklist.join('\n'),
                        style: {
                            width: "100%",
                            height: "120px",
                            padding: "12px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "6px",
                            backgroundColor: "var(--comfy-menu-bg)",
                            color: "var(--comfy-input-text)",
                            fontSize: "14px",
                            resize: "vertical",
                            fontFamily: "monospace",
                            lineHeight: "1.4"
                        }
                    });

                    blacklistSection.appendChild(blacklistTitle);
                    blacklistSection.appendChild(blacklistDescription);
                    blacklistSection.appendChild(blacklistTextarea);

                    // 提示词过滤设置部分
                    const filterSection = $el("div.lywma-danbooru-settings-section", {
                        style: {
                            marginBottom: "20px",
                            padding: "16px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "8px",
                            backgroundColor: "var(--comfy-input-bg)"
                        }
                    });

                    const filterTitle = $el("h3", {
                        textContent: t('promptFilterSettings'),
                        style: {
                            margin: "0 0 8px 0",
                            color: "var(--comfy-input-text)",
                            fontSize: "1.1em",
                            fontWeight: "500",
                            display: "flex",
                            alignItems: "center",
                            gap: "8px"
                        }
                    });

                    const filterIcon = $el("span", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
                        </svg>`
                    });

                    filterTitle.insertBefore(filterIcon, filterTitle.firstChild);

                    const filterEnableDiv = $el("div", {
                        style: {
                            marginBottom: "12px",
                            display: "flex",
                            alignItems: "center",
                            gap: "8px"
                        }
                    });

                    const filterEnableCheckbox = $el("input", {
                        type: "checkbox",
                        id: "filterEnableCheckbox",
                        checked: initialState.filterEnabled ?? filterEnabled,
                        style: {
                            width: "16px",
                            height: "16px"
                        }
                    });

                    const filterEnableLabel = $el("label", {
                        htmlFor: "filterEnableCheckbox",
                        textContent: t('promptFilterEnable'),
                        style: {
                            cursor: "pointer",
                            color: "var(--comfy-input-text)",
                            fontSize: "0.9em",
                            fontWeight: "500"
                        }
                    });

                    filterEnableDiv.appendChild(filterEnableCheckbox);
                    filterEnableDiv.appendChild(filterEnableLabel);

                    const filterDescription = $el("p", {
                        textContent: t('promptFilterDescription'),
                        style: {
                            margin: "0 0 12px 0",
                            color: "#888",
                            fontSize: "0.9em"
                        }
                    });

                    const filterTextarea = $el("textarea", {
                        placeholder: t('promptFilterPlaceholder'),
                        value: initialState.filterTags ?? currentFilterTags.join('\n'),
                        style: {
                            width: "100%",
                            height: "120px",
                            padding: "12px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "6px",
                            backgroundColor: "var(--comfy-menu-bg)",
                            color: "var(--comfy-input-text)",
                            fontSize: "14px",
                            resize: "vertical",
                            fontFamily: "monospace",
                            lineHeight: "1.4"
                        }
                    });

                    filterSection.appendChild(filterTitle);
                    filterSection.appendChild(filterEnableDiv);
                    filterSection.appendChild(filterDescription);
                    filterSection.appendChild(filterTextarea);

                    // 用户认证设置部分
                    const authSection = $el("div.lywma-danbooru-settings-section", {
                        style: {
                            marginBottom: "20px",
                            padding: "16px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "8px",
                            backgroundColor: "var(--comfy-input-bg)"
                        }
                    });

                    const authTitle = $el("h3", {
                        textContent: t('userAuth'),
                        style: {
                            margin: "0 0 8px 0",
                            color: "var(--comfy-input-text)",
                            fontSize: "1.1em",
                            fontWeight: "500",
                            display: "flex",
                            alignItems: "center",
                            gap: "8px"
                        }
                    });

                    const authIcon = $el("span", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M9 12l2 2 4-4"></path>
                            <path d="M21 12c-1 0-3-1-3-3s2-3 3-3 3 1 3 3-2 3-3 3"></path>
                            <path d="M3 12c1 0 3-1 3-3s-2-3-3-3-3 1-3 3 2 3 3 3"></path>
                            <path d="M12 3v6m0 6v6"></path>
                        </svg>`
                    });

                    authTitle.insertBefore(authIcon, authTitle.firstChild);

                    const authDescription = $el("p", {
                        textContent: t('authDescription'),
                        style: {
                            margin: "0 0 12px 0",
                            color: "#888",
                            fontSize: "0.9em"
                        }
                    });

                    const usernameInput = $el("input", {
                        type: "text",
                        placeholder: t('authPlaceholderUsername'),
                        value: (initialState.username ?? userAuth.username) || "",
                        style: {
                            width: "100%",
                            padding: "8px 12px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "6px",
                            backgroundColor: "var(--comfy-menu-bg)",
                            color: "var(--comfy-input-text)",
                            fontSize: "14px",
                            marginBottom: "8px"
                        }
                    });

                    const apiKeyInput = $el("input", {
                        type: "password",
                        placeholder: userAuth.has_auth ? (galleryResolveLanguage() === 'zh' ? '已保存，留空保留。清空用户名可移除' : 'Saved. Leave blank to keep. Clear username to remove.') : t('authPlaceholderApiKey'),
                        value: (initialState.apiKey ?? userAuth.api_key) || "",
                        style: {
                            width: "100%",
                            padding: "8px 12px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "6px",
                            backgroundColor: "var(--comfy-menu-bg)",
                            color: "var(--comfy-input-text)",
                            fontSize: "14px",
                            marginBottom: "8px"
                        }
                    });

                    const gelbooruAuthDescription = $el("p", {
                        textContent: t('gelbooruAuthDescription'),
                        style: {
                            margin: "12px 0 8px 0",
                            color: "#888",
                            fontSize: "0.9em"
                        }
                    });

                    const gelbooruUserIdInput = $el("input", {
                        type: "text",
                        placeholder: t('gelbooruUserIdPlaceholder'),
                        value: (initialState.gelbooruUserId ?? userAuth.gelbooru_user_id) || "",
                        style: {
                            width: "100%",
                            padding: "8px 12px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "6px",
                            backgroundColor: "var(--comfy-menu-bg)",
                            color: "var(--comfy-input-text)",
                            fontSize: "14px",
                            marginBottom: "8px"
                        }
                    });

                    const gelbooruApiKeyInput = $el("input", {
                        type: "password",
                        placeholder: userAuth.gelbooru_has_auth ? (galleryResolveLanguage() === 'zh' ? '已保存，留空保留。清空用户 ID 可移除' : 'Saved. Leave blank to keep. Clear user ID to remove.') : t('gelbooruApiKeyPlaceholder'),
                        value: (initialState.gelbooruApiKey ?? userAuth.gelbooru_api_key) || "",
                        style: {
                            width: "100%",
                            padding: "8px 12px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "6px",
                            backgroundColor: "var(--comfy-menu-bg)",
                            color: "var(--comfy-input-text)",
                            fontSize: "14px",
                            marginBottom: "8px"
                        }
                    });

                    const apiKeyHelpButton = $el("button", {
                        textContent: t('apiKeyHelp'),
                        title: t('apiKeyTooltip'),
                        style: {
                            padding: "6px 12px",
                            border: "1px solid #5865F2",
                            borderRadius: "4px",
                            backgroundColor: "transparent",
                            color: "#5865F2",
                            cursor: "pointer",
                            fontSize: "12px",
                            fontWeight: "500",
                            transition: "all 0.2s ease"
                        },
                        onclick: () => {
                            window.open('https://danbooru.donmai.us/profile', '_blank');
                        }
                    });

                    authSection.appendChild(authTitle);
                    authSection.appendChild(authDescription);
                    authSection.appendChild(usernameInput);
                    const clearKeyControl = (site, input) => {
                        const box = $el("input", { type: "checkbox" });
                        box.checked = false;
                        const wrap = $el("label", { style: { display: "flex", gap: "6px", alignItems: "center" } }, [box]);
                        wrap.appendChild(document.createTextNode(galleryResolveLanguage() === "zh"
                            ? "保存时清除 " + site + " 密钥" : "Clear " + site + " key on save"));
                        box.addEventListener("change", () => { input.disabled = box.checked; });
                        authSection.appendChild(wrap);
                        return box;
                    };
                    authSection.appendChild(apiKeyInput);
                    const clearD = clearKeyControl("Danbooru", apiKeyInput);
                    authSection.appendChild(gelbooruAuthDescription);
                    authSection.appendChild(gelbooruUserIdInput);
                    authSection.appendChild(gelbooruApiKeyInput);
                    const clearG = clearKeyControl("Gelbooru", gelbooruApiKeyInput);
                    authSection.appendChild(apiKeyHelpButton);

                    // 自动补全设置
                    const autocompleteSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    const autocompleteTitle = $el("h3", { textContent: t('autocompleteSettings'), style: { margin: "0 0 8px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } });
                    const autocompleteDesc = $el("p", { textContent: t('autocompleteEnableDescription'), style: { margin: "0 0 12px 0", color: "#888", fontSize: "0.9em" } });
                    const autocompleteEnableCheckbox = $el("input", { type: "checkbox", id: "autocompleteEnableCheckbox", checked: initialState.autocompleteEnabled ?? uiSettings.autocomplete_enabled, style: { width: "16px", height: "16px" } });
                    autocompleteEnableCheckbox.onchange = (e) => { /* 用户界面中的临时状态，无需处理 */ };
                    const autocompleteEnableLabel = $el("label", { htmlFor: "autocompleteEnableCheckbox", textContent: t('autocompleteEnable'), style: { cursor: "pointer", color: "var(--comfy-input-text)", fontSize: "1em", fontWeight: "500" } });
                    const autocompleteEnableDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px" } }, [autocompleteEnableCheckbox, autocompleteEnableLabel]);

                    // 新增：最大补全数量
                    const autocompleteMaxResultsLabel = $el("label", { htmlFor: "autocompleteMaxResultsInput", textContent: t('autocompleteMaxResults'), style: { color: "var(--comfy-input-text)", fontSize: "0.9em", fontWeight: "500" } });
                    const autocompleteMaxResultsInput = $el("input", {
                        type: "number",
                        id: "autocompleteMaxResultsInput",
                        title: t('autocompleteEnableDescription'),
                        value: (initialState.autocompleteMaxResults ?? uiSettings.autocomplete_max_results) || 20,
                        min: "1",
                        max: "50",
                        style: { width: "60px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const autocompleteMaxResultsDiv = $el("div", { style: { display: "flex", alignItems: "center" } }, [autocompleteMaxResultsLabel, autocompleteMaxResultsInput]);

                    autocompleteSection.appendChild(autocompleteTitle);
                    autocompleteSection.appendChild(autocompleteDesc);
                    autocompleteSection.appendChild(autocompleteEnableDiv);
                    autocompleteSection.appendChild(autocompleteMaxResultsDiv);

                    // 悬浮提示设置
                    /* 「悬浮提示设置」整块已从界面撤下（不再挂进 'ui' 分区），
                       但 tooltipEnableCheckbox 仍保留：保存逻辑要读 .checked，
                       删变量会 ReferenceError；不挂 DOM 后它固定等于已存的设置值。 */
                    const tooltipSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    const tooltipTitle = $el("h3", { textContent: t('tooltipSettings'), style: { margin: "0 0 8px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } });
                    const tooltipDesc = $el("p", { textContent: t('tooltipEnableDescription'), style: { margin: "0 0 12px 0", color: "#888", fontSize: "0.9em" } });
                    const tooltipEnableCheckbox = $el("input", { type: "checkbox", id: "tooltipEnableCheckbox", checked: initialState.tooltipEnabled ?? uiSettings.tooltip_enabled, style: { width: "16px", height: "16px" } });
                    tooltipEnableCheckbox.onchange = (e) => { /* 用户界面中的临时状态，无需处理 */ };
                    const tooltipEnableLabel = $el("label", { htmlFor: "tooltipEnableCheckbox", textContent: t('tooltipEnable'), style: { cursor: "pointer", color: "var(--comfy-input-text)", fontSize: "1em", fontWeight: "500" } });
                    const tooltipEnableDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px" } }, [tooltipEnableCheckbox, tooltipEnableLabel]);
                    tooltipSection.appendChild(tooltipTitle);
                    tooltipSection.appendChild(tooltipDesc);
                    tooltipSection.appendChild(tooltipEnableDiv);

                    // 多选模式设置
                    const selectionModeSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    const selectionModeTitle = $el("h3", { textContent: t('selectionModeSettings'), style: { margin: "0 0 8px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } });
                    const selectionModeDesc = $el("p", { textContent: t('selectionModeDescription'), style: { margin: "0 0 12px 0", color: "#888", fontSize: "0.9em" } });
                    const multiSelectCheckbox = $el("input", { type: "checkbox", id: "multiSelectCheckbox", checked: initialState.multiSelectEnabled ?? uiSettings.multi_select_enabled ?? false, style: { width: "16px", height: "16px" } });
                    multiSelectCheckbox.onchange = (e) => { /* 用户界面中的临时状态，无需处理 */ };
                    const multiSelectLabel = $el("label", { htmlFor: "multiSelectCheckbox", textContent: t('multiSelectEnable'), style: { cursor: "pointer", color: "var(--comfy-input-text)", fontSize: "1em", fontWeight: "500" } });
                    const multiSelectDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px" } }, [multiSelectCheckbox, multiSelectLabel]);
                    selectionModeSection.appendChild(selectionModeTitle);
                    selectionModeSection.appendChild(selectionModeDesc);
                    selectionModeSection.appendChild(multiSelectDiv);

                    // 大图设置：卡片放大镜查看大图时的方式（前端本地设置，默认一段快速图）
                    const bigImageSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    const bigImageTitle = $el("h3", { textContent: t('bigImageSettings'), style: { margin: "0 0 8px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } });
                    const bigImageDesc = $el("p", { textContent: t('bigImageDesc'), style: { margin: "0 0 12px 0", color: "#888", fontSize: "0.9em", lineHeight: "1.6" } });
                    const bigImageModeLabel = $el("label", { htmlFor: "bigImageModeSelect", textContent: t('bigImageMode'), style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const bigImageModeSelect = $el("select", {
                        id: "bigImageModeSelect",
                        style: { padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    }, [
                        $el("option", { value: "fast", textContent: t('bigImageModeFast') }),
                        $el("option", { value: "original", textContent: t('bigImageModeOriginal') }),
                    ]);
                    bigImageModeSelect.value = sgGetBigImageMode() === "original" ? "original" : "fast";
                    const bigImageModeDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } }, [bigImageModeLabel, bigImageModeSelect]);
                    bigImageSection.appendChild(bigImageTitle);
                    bigImageSection.appendChild(bigImageDesc);
                    bigImageSection.appendChild(bigImageModeDiv);

                    // NSFW 模糊设置：按每张卡片自己的分级处理；开关在面板眼睛按钮上
                    const nsfwSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    const nsfwTitle = $el("h3", { textContent: "NSFW 模糊", style: { margin: "0 0 8px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } });
                    const nsfwDesc = $el("p", { textContent: "仅对 NSFW 分级（可疑、露骨等）的卡片模糊；普通、敏感、安全、全年龄卡片保持清晰。用面板设置按钮左侧的眼睛按钮随时开关；关闭模糊后即恢复原图。", style: { margin: "0 0 12px 0", color: "#888", fontSize: "0.9em", lineHeight: "1.6" } });
                    const nsfwDefaultCheckbox = $el("input", { type: "checkbox", id: "nsfwBlurDefaultFirstCheckbox", checked: Boolean(loadFromLocalStorage(NSFW_BLUR_UNIFY_ON_RELOAD_KEY, true)), style: { width: "16px", height: "16px" } });
                    const nsfwDefaultLabel = $el("label", { htmlFor: "nsfwBlurDefaultFirstCheckbox", textContent: "默认首次模糊", style: { cursor: "pointer", color: "var(--comfy-input-text)", fontSize: "1em", fontWeight: "500" } });
                    const nsfwDefaultDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px" } }, [nsfwDefaultCheckbox, nsfwDefaultLabel]);
                    const nsfwDefaultDesc = $el("p", { textContent: "新用户默认开启。开启后，刷新浏览器或重启 ComfyUI 时，节点卡片默认开启 NSFW 模糊；关闭则按最后一次的开关状态恢复。", style: { margin: "6px 0 0 0", color: "#888", fontSize: "0.85em", lineHeight: "1.5" } });
                    nsfwSection.appendChild(nsfwTitle);
                    nsfwSection.appendChild(nsfwDesc);
                    nsfwSection.appendChild(nsfwDefaultDiv);
                    nsfwSection.appendChild(nsfwDefaultDesc);

                    // 预加载设置
                    const preloadSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    const preloadTitle = $el("h3", { textContent: "预加载", style: { margin: "0 0 8px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } });
                    preloadSection.appendChild(preloadTitle);

                    // 每次增加张数
                    const preloadCountLabel = $el("label", { htmlFor: "preloadCountInput", textContent: "每批加载张数（首屏）：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const preloadCountInput = $el("input", {
                        type: "number", id: "preloadCountInput", min: "10", max: "60",
                        value: (initialState.preloadCount !== undefined ? initialState.preloadCount : uiSettings.preload_count) || 20,
                        style: { width: "60px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const preloadCountDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px" } }, [preloadCountLabel, preloadCountInput]);

                    // 图片预热数量：列表返回后后台预下载多少张缩略图（越大越多图提前就绪，越占代理带宽）
                    const prewarmCountLabel = $el("label", { htmlFor: "prewarmCountInput", textContent: "后台预热张数：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const prewarmCountInput = $el("input", {
                        type: "number", id: "prewarmCountInput", min: "0", max: "120",
                        value: (initialState.prewarmCount !== undefined ? initialState.prewarmCount : (uiSettings.prewarm_count !== undefined ? uiSettings.prewarm_count : 24)),
                        style: { width: "60px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const prewarmCountHint = $el("span", { textContent: "（0=关闭预热；新图越多建议越大）", style: { color: "var(--comfy-input-text)", fontSize: "0.8em", opacity: "0.7" } });
                    const prewarmCountDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", flexWrap: "wrap" } }, [prewarmCountLabel, prewarmCountInput, prewarmCountHint]);

                    // 图片代理并发：同时下载多少张图（越大越快，但压满代理可能适得其反）
                    const imageConcurrencyLabel = $el("label", { htmlFor: "imageConcurrencyInput", textContent: "图片并发数：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const imageConcurrencyInput = $el("input", {
                        type: "number", id: "imageConcurrencyInput", min: "2", max: "64",
                        value: (initialState.imageConcurrency !== undefined ? initialState.imageConcurrency : (uiSettings.image_concurrency !== undefined ? uiSettings.image_concurrency : 16)),
                        style: { width: "60px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const imageConcurrencyHint = $el("span", { textContent: "（建议 16~32，改后需等当前图片请求结束）", style: { color: "var(--comfy-input-text)", fontSize: "0.8em", opacity: "0.7" } });
                    const imageConcurrencyDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", flexWrap: "wrap" } }, [imageConcurrencyLabel, imageConcurrencyInput, imageConcurrencyHint]);

                    // 通用缩略图取图尺寸：C/D/G/P 所有站源统一用这个宽度向图站/代理要图（默认 200，96~512）
                    const thumbWidthLabel = $el("label", { htmlFor: "thumbWidthInput", textContent: "取图尺寸(px)：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const thumbWidthInput = $el("input", {
                        type: "number", id: "thumbWidthInput", min: "96", max: "512", step: "20",
                        value: (initialState.thumbWidth !== undefined ? initialState.thumbWidth : (uiSettings.thumb_width !== undefined ? uiSettings.thumb_width : 200)),
                        style: { width: "60px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const thumbWidthHint = $el("span", { textContent: "（所有站源统一：下载缩略图的像素宽度，不是网格格子大小；越大越清晰越慢，默认 200，改后新加载的图生效）", style: { color: "var(--comfy-input-text)", fontSize: "0.8em", opacity: "0.7" } });
                    const thumbWidthDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", flexWrap: "wrap" } }, [thumbWidthLabel, thumbWidthInput, thumbWidthHint]);

                    // 缓存张数（统一设置、各站独立计数）：历史 / 工作流 / 收藏夹 / 普通卡片（含作者）
                    const mkCacheInput = (id, value, min, max) => $el("input", {
                        type: "number", id, min: String(min), max: String(max), step: "10",
                        value: value,
                        style: { width: "72px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const mkCacheRow = (labelText, input, hintText) => {
                        const label = $el("label", { htmlFor: input.id, textContent: labelText, style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                        const hint = $el("span", { textContent: hintText, style: { color: "var(--comfy-input-text)", fontSize: "0.8em", opacity: "0.7" } });
                        return $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px", flexWrap: "wrap" } }, [label, input, hint]);
                    };
                    const cacheHistoryInput = mkCacheInput("cacheHistoryCountInput", (initialState.cacheHistoryCount !== undefined ? initialState.cacheHistoryCount : (uiSettings.cache_history_count !== undefined ? uiSettings.cache_history_count : 100)), 10, 5000);
                    const cacheHistoryDiv = mkCacheRow("历史缓存张数：", cacheHistoryInput, "（各站各存多少条历史，默认 100）");
                    const cacheWorkflowInput = mkCacheInput("cacheWorkflowCountInput", (initialState.cacheWorkflowCount !== undefined ? initialState.cacheWorkflowCount : (uiSettings.cache_workflow_count !== undefined ? uiSettings.cache_workflow_count : 500)), 20, 20000);
                    const cacheWorkflowDiv = mkCacheRow("工作流缓存张数：", cacheWorkflowInput, "（各站工作流模式列表页可缓存多少张，默认 500）");
                    const cacheFavoritesInput = mkCacheInput("cacheFavoritesCountInput", (initialState.cacheFavoritesCount !== undefined ? initialState.cacheFavoritesCount : (uiSettings.cache_favorites_count !== undefined ? uiSettings.cache_favorites_count : 500)), 20, 20000);
                    const cacheFavoritesDiv = mkCacheRow("收藏夹缓存张数：", cacheFavoritesInput, "（各站收藏夹列表页可缓存多少张，默认 500）");
                    const cacheCardInput = mkCacheInput("cacheCardCountInput", (initialState.cacheCardCount !== undefined ? initialState.cacheCardCount : (uiSettings.cache_card_count !== undefined ? uiSettings.cache_card_count : 2000)), 20, 20000);
                    const cacheCardDiv = mkCacheRow("普通卡片缓存张数：", cacheCardInput, "（各站普通列表含作者筛选可缓存多少张，默认 2000）");
                    const thumbCacheSiteInput = mkCacheInput("thumbCacheSiteCountInput", (initialState.thumbCacheSiteCount !== undefined ? initialState.thumbCacheSiteCount : (uiSettings.thumb_cache_site_count !== undefined ? uiSettings.thumb_cache_site_count : 1500)), 100, 20000);
                    const thumbCacheSiteDiv = mkCacheRow("每站缩略图张数上限：", thumbCacheSiteInput, "（C/D/G/P + other 各站独立，默认 1500 张/站）");
                    const thumbCacheMaxMbInput = mkCacheInput("thumbCacheMaxMbInput", (initialState.thumbCacheMaxMb !== undefined ? initialState.thumbCacheMaxMb : (uiSettings.thumb_cache_max_mb !== undefined ? uiSettings.thumb_cache_max_mb : 500)), 50, 5000);
                    const thumbCacheMaxMbDiv = mkCacheRow("全部缩略图总容量兜底(MB)：", thumbCacheMaxMbInput, "（磁盘总量超过后按最旧优先淘汰，默认 500 MB）");
                    const thumbCacheTtlInput = mkCacheInput("thumbCacheTtlInput", (initialState.thumbCacheTtlHours !== undefined ? initialState.thumbCacheTtlHours : (uiSettings.thumb_cache_ttl_hours !== undefined ? uiSettings.thumb_cache_ttl_hours : 24)), 1, 720);
                    const thumbCacheTtlDiv = mkCacheRow("缩略图有效期(小时)：", thumbCacheTtlInput, "（超过后重新取图，默认 24 小时）");
                    const bigCacheSiteInput = mkCacheInput("bigCacheSiteCountInput", (initialState.bigCacheSiteCount !== undefined ? initialState.bigCacheSiteCount : (uiSettings.big_cache_site_count !== undefined ? uiSettings.big_cache_site_count : 200)), 10, 20000);
                    const bigCacheSiteDiv = mkCacheRow("每站大图张数上限：", bigCacheSiteInput, "（C/D/G/P + other 各站独立，默认 200 张/站）");
                    const bigCacheMaxMbInput = mkCacheInput("bigCacheMaxMbInput", (initialState.bigCacheMaxMb !== undefined ? initialState.bigCacheMaxMb : (uiSettings.big_cache_max_mb !== undefined ? uiSettings.big_cache_max_mb : 500)), 50, 5000);
                    const bigCacheMaxMbDiv = mkCacheRow("全部大图总容量上限(MB)：", bigCacheMaxMbInput, "（超过后按最旧优先淘汰，默认 500 MB）");
                    const bigCacheTtlInput = mkCacheInput("bigCacheTtlInput", (initialState.bigCacheTtlHours !== undefined ? initialState.bigCacheTtlHours : (uiSettings.big_cache_ttl_hours !== undefined ? uiSettings.big_cache_ttl_hours : 72)), 1, 720);
                    const bigCacheTtlDiv = mkCacheRow("大图有效期(小时)：", bigCacheTtlInput, "（超过后重新取图，默认 72 小时）");
                    const memBlobMaxInput = mkCacheInput("memBlobMaxInput", (initialState.browserMemBlobMax !== undefined ? initialState.browserMemBlobMax : (uiSettings.browser_mem_blob_max !== undefined ? uiSettings.browser_mem_blob_max : 1500)), 100, 10000);
                    const memBlobMaxDiv = mkCacheRow("内存 blob 常驻上限(张)：", memBlobMaxInput, "（切工作流零等待的内存层，超限回收最旧，默认 1500 张）");
                    const browserCacheTtlInput = mkCacheInput("browserCacheTtlInput", (initialState.browserImageCacheTtlHours !== undefined ? initialState.browserImageCacheTtlHours : (uiSettings.browser_image_cache_ttl_hours !== undefined ? uiSettings.browser_image_cache_ttl_hours : 24)), 1, 720);
                    const browserCacheTtlDiv = mkCacheRow("浏览器图片缓存有效期(小时)：", browserCacheTtlInput, "（Cache API 仅按有效期清理，不按张数限制，默认 24 小时）");

                    /* ===== 「缓存」分区：按用途分类（列表张数 / 缩略图 / 放大镜大图 / 浏览器端）各自成组 ===== */
                    const cacheSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    cacheSection.appendChild($el("h3", { textContent: "缓存", style: { margin: "0 0 12px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } }));
                    const mkCacheGroup = (title, desc, rows) => {
                        const card = $el("div.lywma-danbooru-settings-subcard", {
                            style: {
                                marginBottom: "14px", padding: "12px 14px",
                                border: "1px solid var(--input-border-color)", borderRadius: "8px",
                                backgroundColor: "rgba(255,255,255,0.025)",
                            },
                        });
                        card.appendChild($el("div", { textContent: title, style: { color: "var(--comfy-input-text)", fontSize: "0.95em", fontWeight: "600", marginBottom: desc ? "4px" : "10px" } }));
                        if (desc) card.appendChild($el("div", { textContent: desc, style: { color: "var(--comfy-input-text)", fontSize: "0.8em", opacity: "0.65", marginBottom: "10px", lineHeight: "1.5" } }));
                        rows.forEach((row, idx) => {
                            if (idx === rows.length - 1) row.style.marginBottom = "0";
                            card.appendChild(row);
                        });
                        return card;
                    };
                    cacheSection.appendChild(mkCacheGroup(
                        "列表 / 历史缓存张数",
                        "所有站源统一设置，各站单独计数、互不挤占",
                        [cacheHistoryDiv, cacheWorkflowDiv, cacheFavoritesDiv, cacheCardDiv]
                    ));
                    cacheSection.appendChild(mkCacheGroup(
                        "后台缩略图缓存",
                        "所有站源共用同一套缩略图磁盘缓存（与放大镜大图缓存分开）",
                        [thumbCacheSiteDiv, thumbCacheMaxMbDiv, thumbCacheTtlDiv]
                    ));
                    cacheSection.appendChild(mkCacheGroup(
                        "放大镜大图缓存",
                        "点击卡片放大镜查看大图时专用，独立磁盘目录前缀，与缩略图分开计数 / 容量 / 有效期",
                        [bigCacheSiteDiv, bigCacheMaxMbDiv, bigCacheTtlDiv]
                    ));
                    cacheSection.appendChild(mkCacheGroup(
                        "浏览器端图片缓存",
                        "浏览器内存 / Cache API 层的图片缓存",
                        [memBlobMaxDiv, browserCacheTtlDiv]
                    ));

                    // 滚动前瞻张数：滚到某张图时，顺手提前下载它后面 N 张（0=关闭）
                    const lookaheadLabel = $el("label", { htmlFor: "lookaheadInput", textContent: "滚动前瞻张数：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const lookaheadInput = $el("input", {
                        type: "number", id: "lookaheadInput", min: "0", max: "40",
                        value: (initialState.lookaheadCards !== undefined ? initialState.lookaheadCards : (uiSettings.lookahead_cards !== undefined ? uiSettings.lookahead_cards : 10)),
                        style: { width: "60px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const lookaheadHint = $el("span", { textContent: "（滚到某张时提前下载后面 N 张，0=关闭）", style: { color: "var(--comfy-input-text)", fontSize: "0.8em", opacity: "0.7" } });
                    const lookaheadDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", flexWrap: "wrap" } }, [lookaheadLabel, lookaheadInput, lookaheadHint]);

                    // 前瞻触发距离：图片进入视口外多少像素就算"滚到附近"，开始预下载
                    const gateMarginLabel = $el("label", { htmlFor: "gateMarginInput", textContent: "预加载触发距离(px)：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const gateMarginInput = $el("input", {
                        type: "number", id: "gateMarginInput", min: "0", max: "8000", step: "200",
                        value: (initialState.gateMargin !== undefined ? initialState.gateMargin : (uiSettings.gate_margin !== undefined ? uiSettings.gate_margin : SG_DEFAULT_MARGIN)),
                        style: { width: "80px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const gateMarginHint = $el("span", { textContent: "（越大越早开始加载图片，越占带宽；按张数模式下无效）", style: { color: "var(--comfy-input-text)", fontSize: "0.8em", opacity: "0.7" } });
                    const gateMarginDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", flexWrap: "wrap" } }, [gateMarginLabel, gateMarginInput, gateMarginHint]);

                    // 触发方式：按距离(px) 还是 按张数（滚过第 M 张才触发前瞻）
                    const triggerModeLabel = $el("label", { htmlFor: "triggerModeSelect", textContent: "触发方式：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const triggerModeSelect = $el("select", {
                        id: "triggerModeSelect",
                        style: { padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    }, [
                        $el("option", { value: "distance", textContent: "按距离(px)" }),
                        $el("option", { value: "count", textContent: "按张数(滚过第M张)" }),
                    ]);
                    triggerModeSelect.value = initialState.triggerMode !== undefined ? initialState.triggerMode : (uiSettings.gate_trigger_mode || "distance");
                    const triggerModeDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", flexWrap: "wrap" } }, [triggerModeLabel, triggerModeSelect]);

                    // 滚过第 M 张才触发前瞻（仅按张数模式生效）
                    const countTriggerLabel = $el("label", { htmlFor: "countTriggerInput", textContent: "滚过第几张触发：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const countTriggerInput = $el("input", {
                        type: "number", id: "countTriggerInput", min: "1", max: "200",
                        value: (initialState.countTriggerAt !== undefined ? initialState.countTriggerAt : (uiSettings.count_trigger_at !== undefined ? uiSettings.count_trigger_at : SG_DEFAULT_COUNT_AT)),
                        style: { width: "60px", padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    });
                    const countTriggerHint = $el("span", { textContent: "（滚动进入视口的图累计到第 M 张后，才开始提前下载后面 N 张）", style: { color: "var(--comfy-input-text)", fontSize: "0.8em", opacity: "0.7" } });
                    const countTriggerDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px", flexWrap: "wrap" } }, [countTriggerLabel, countTriggerInput, countTriggerHint]);

                    // 联动：按距离模式禁用"第几张"，按张数模式禁用"触发距离"（保存仍保留各自值）
                    const syncTriggerModeUI = () => {
                        const countOn = triggerModeSelect.value === "count";
                        countTriggerInput.disabled = !countOn;
                        gateMarginInput.disabled = countOn;
                        countTriggerDiv.style.opacity = countOn ? "1" : "0.5";
                        gateMarginDiv.style.opacity = countOn ? "0.5" : "1";
                    };
                    triggerModeSelect.addEventListener("change", syncTriggerModeUI);
                    syncTriggerModeUI();

                    // G站防重复模式
                    const gelbooruDedupLabel = $el("label", { htmlFor: "gelbooruDedupSelect", textContent: "G站防重复：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const gelbooruDedupSelect = $el("select", {
                        id: "gelbooruDedupSelect",
                        style: { padding: '4px', marginLeft: '8px', backgroundColor: 'var(--comfy-menu-bg)', color: 'var(--comfy-input-text)', border: '1px solid var(--input-border-color)', borderRadius: '4px' }
                    }, [
                        $el("option", { value: "off", textContent: "关闭（可使用2个tag）" }),
                        $el("option", { value: "on", textContent: "开启（限1个tag）" }),
                        $el("option", { value: "on_auth", textContent: "开启·已配密钥（多tag可用）" }),
                    ]);
                    gelbooruDedupSelect.value = initialState.gelbooruDedupMode !== undefined ? initialState.gelbooruDedupMode : (uiSettings.gelbooru_dedup_mode || "off");
                    const gelbooruDedupDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px" } }, [gelbooruDedupLabel, gelbooruDedupSelect]);

                    // 全局日志
                    const globalLogLabel = $el("label", { htmlFor: "globalLogCheck", textContent: "启用全局日志：", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } });
                    const globalLogCheck = $el("input", {
                        type: "checkbox", id: "globalLogCheck",
                        checked: initialState.globalLogging !== undefined ? initialState.globalLogging : (uiSettings.global_logging || false),
                        style: { width: "16px", height: "16px" }
                    });
                    const globalLogDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" } }, [globalLogCheck, globalLogLabel]);

                    /* 「G站防重复」和「启用全局日志」两个控件已从设置界面撤下：
       - 控件本身保留（不挂进 DOM），因为下面保存逻辑仍要读它们的值，
         删掉变量会直接 ReferenceError；不挂 DOM 后它们就固定等于已保存的
         uiSettings / maStore 值，等于「保持原状、界面不再暴露」。 */
                    preloadSection.appendChild(preloadCountDiv);
                    preloadSection.appendChild(prewarmCountDiv);
                    preloadSection.appendChild(imageConcurrencyDiv);
                    preloadSection.appendChild(thumbWidthDiv);
                    preloadSection.appendChild(lookaheadDiv);
                    preloadSection.appendChild(gateMarginDiv);
                    preloadSection.appendChild(triggerModeDiv);
                    preloadSection.appendChild(countTriggerDiv);

                    /* ===== C站分区：完整复刻原 C站设置面板「用户」分区的全部功能 =====
                       同步开关 / API Key / 收藏夹选择 / 立即同步 / 上传本地收藏 / 同步规则说明。
                       全部复用 C站后端路由（C站模块仍在 import，路由照常可用），仅在站源=Civitai 时显示。 */
                    const civSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    civSection.appendChild($el("h3", { textContent: "C站 · 收藏同步与 API", style: { margin: "0 0 8px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } }));
                    const civStatus = $el("span", { textContent: "", style: { fontSize: "0.85em", color: "#7B68EE", marginLeft: "8px" } });
                    let civStatusTimer = 0;
                    const civSay = (text) => {
                        civStatus.textContent = text;
                        clearTimeout(civStatusTimer);
                        if (text) civStatusTimer = setTimeout(() => { civStatus.textContent = ""; }, 5000);
                    };
                    civSection.appendChild(civStatus);

                    const CIV_API = "/malora_civitai";
                    const civSave = (body) => maFetch(`${CIV_API}/save_sync_settings`, {
                        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
                    });
                    const civState = { enabled: false, hasKey: false, collections: [], collectionId: null, collectionName: "", localPending: 0, syncing: false, last: null };
                    const civSyncLabelText = () => civState.syncing ? "同步中…" : (civState.last
                        ? (civState.last.error ? "同步失败" : "已同步 +" + civState.last.added + (civState.last.removed ? " -" + civState.last.removed : ""))
                        : "立即同步");

                    // 控件
                    const civSyncCheck = $el("input", { type: "checkbox", style: { width: "16px", height: "16px" } });
                    const civSyncDiv = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", margin: "10px 0" } }, [
                        civSyncCheck, $el("label", { textContent: "同步 C 站个人收藏", style: { color: "var(--comfy-input-text)", fontSize: "0.9em" } }),
                    ]);
                    const civKeyInput = $el("input", { type: "password", placeholder: "粘贴 Civitai API Key", style: { flex: "1", padding: "6px", backgroundColor: "var(--comfy-menu-bg)", color: "var(--comfy-input-text)", border: "1px solid var(--input-border-color)", borderRadius: "4px" } });
                    const civKeyBtn = $el("button", { textContent: "保存", style: { padding: "6px 14px", cursor: "pointer", backgroundColor: "#7B68EE", color: "#fff", border: "none", borderRadius: "4px" } });
                    const civKeyHint = $el("span", { textContent: "", style: { fontSize: "0.8em", opacity: "0.7", color: "var(--comfy-input-text)" } });
                    const civKeyRow = $el("div", { style: { display: "flex", gap: "8px", margin: "10px 0" } }, [civKeyInput, civKeyBtn]);
                    const civColSel = $el("select", { style: { width: "100%", padding: "6px", backgroundColor: "var(--comfy-menu-bg)", color: "var(--comfy-input-text)", border: "1px solid var(--input-border-color)", borderRadius: "4px" } });
                    const civColField = $el("div", { style: { margin: "10px 0" } }, [
                        $el("div", { textContent: "同步的 C 站收藏夹", style: { fontSize: "0.9em", color: "var(--comfy-input-text)", marginBottom: "4px" } }),
                        civColSel,
                        $el("div", { textContent: "默认自动：优先用名为「图片收藏」的那个，没有就用第一个。", style: { fontSize: "0.8em", opacity: "0.7", color: "var(--comfy-input-text)" } }),
                    ]);
                    const civSyncNow = $el("button", { textContent: "立即同步", title: "立刻和 C 站收藏夹对一次账", style: { padding: "6px 14px", cursor: "pointer", backgroundColor: "var(--comfy-menu-bg)", color: "var(--comfy-input-text)", border: "1px solid var(--input-border-color)", borderRadius: "4px" } });
                    const civUploadNow = $el("button", { textContent: "上传本地收藏", title: "把画廊里还没进 C 站收藏夹的图片上传上去", style: { padding: "6px 14px", cursor: "pointer", backgroundColor: "var(--comfy-menu-bg)", color: "var(--comfy-input-text)", border: "1px solid var(--input-border-color)", borderRadius: "4px" } });
                    const civBtnRow = $el("div", { style: { display: "flex", gap: "8px", margin: "12px 0", flexWrap: "wrap" } }, [civUploadNow, civSyncNow]);

                    const civRender = () => {
                        civSyncCheck.checked = civState.enabled;
                        civKeyHint.textContent = civState.hasKey
                            ? "已保存 Key（留空则沿用，重新粘贴可覆盖）"
                            : "尚未保存 Key：在 civitai.com 账户设置的 API Keys 里生成";
                        // 收藏夹下拉：多于一个才显示
                        const many = civState.collections.length > 1;
                        civColField.hidden = !many;
                        if (many) {
                            const cur = civState.collectionId ? String(civState.collectionId) : "";
                            civColSel.textContent = "";
                            civColSel.appendChild($el("option", { value: "", textContent: "自动（当前：" + (civState.collectionName || "无") + "）" }));
                            civState.collections.forEach(c => civColSel.appendChild($el("option", { value: String(c.id), textContent: c.name + " (" + c.id + ")" })));
                            civColSel.value = cur;
                        }
                        civSyncNow.hidden = !civState.enabled;
                        civSyncNow.textContent = civSyncLabelText();
                        civUploadNow.hidden = !civState.enabled;
                        civUploadNow.disabled = !!civState.syncing;
                        civUploadNow.textContent = civState.localPending
                            ? "上传本地收藏（" + civState.localPending + " 张）" : "本地收藏已全部上传";
                    };
                    const civLoad = async () => {
                        try {
                            const r = await maFetch(`${CIV_API}/get_sync_settings`, { cache: "no-store" });
                            const d = await r.json();
                            civState.enabled = !!d.sync_enabled;
                            civState.hasKey = !!d.has_api_key;
                            civState.collections = d.collections || [];
                            civState.collectionId = d.collection_id || null;
                            civState.collectionName = d.collection || "";
                            civState.localPending = d.local_pending || 0;
                        } catch (e) { /* C站后端未启用时忽略 */ }
                        civRender();
                    };

                    civSyncCheck.addEventListener("change", async () => {
                        civSay("保存中…");
                        try {
                            const r = await civSave({ sync_enabled: civSyncCheck.checked });
                            if (!r.ok) {
                                let reason = "HTTP " + r.status;
                                try { reason = (await r.json()).reason || reason; } catch (e) {}
                                throw new Error(reason === "API_KEY_MISSING" ? "请先保存 Civitai API Key" : reason);
                            }
                            await civLoad();
                            civSay(civState.enabled ? "已开启同步" : "已关闭同步");
                            if (civState.enabled) civSyncNow.click();
                        } catch (e) { civSay("保存失败：" + e.message); civRender(); }
                    });
                    const saveCivKey = async () => {
                        const key = civKeyInput.value.trim();
                        if (!key) { civSay("请先粘贴 API Key"); return; }
                        civSay("保存中…");
                        try {
                            const r = await civSave({ sync_enabled: civState.enabled, api_key: key });
                            if (!r.ok) throw new Error("HTTP " + r.status);
                            civKeyInput.value = "";
                            await civLoad();
                            civSay("API Key 已保存");
                        } catch (e) { civSay("保存失败：" + e.message); }
                    };
                    civKeyBtn.addEventListener("click", saveCivKey);
                    const clearC = $el("button", { type: "button", textContent: galleryResolveLanguage() === "zh" ? "清除共享密钥" : "Clear shared key" });
                    civKeyRow.appendChild(clearC);
                    clearC.addEventListener("click", async () => {
                        if (!confirm(galleryResolveLanguage() === "zh" ? "清除画廊与 MA 共享的 Civitai 密钥并关闭收藏同步？" : "Clear the Civitai key shared with MA and turn off sync?")) return;
                        try {
                            const r = await civSave({ sync_enabled: false, clear_api_key: true });
                            if (!r.ok) throw new Error("HTTP " + r.status);
                            civKeyInput.value = "";
                            await civLoad();
                            civSay(galleryResolveLanguage() === "zh" ? "共享密钥已清除" : "Shared key cleared");
                        } catch (e) { civSay("Failed: " + e.message); }
                    });
                    civKeyInput.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); saveCivKey(); } });
                    civColSel.addEventListener("change", async () => {
                        civSay("保存中…");
                        try {
                            await civSave({ sync_enabled: civState.enabled, collection_id: civColSel.value });
                            await civLoad();
                            civSay("已保存");
                        } catch (e) { civSay("保存失败：" + e.message); }
                    });
                    civSyncNow.addEventListener("click", async () => {
                        if (civState.syncing) return;
                        civState.syncing = true; civRender();
                        try {
                            const r = await maFetch(`${CIV_API}/sync_civitai_favorites`, { method: "POST" });
                            const d = await r.json();
                            civState.last = r.ok ? d : { added: 0, removed: 0, error: (d && d.reason) || "HTTP " + r.status };
                            civSay(civState.last.error ? "同步失败：" + civState.last.error : "同步完成 +" + civState.last.added);
                        } catch (e) { civState.last = { added: 0, removed: 0, error: String(e) }; civSay("同步失败：" + e); }
                        civState.syncing = false; await civLoad();
                    });
                    civUploadNow.addEventListener("click", async () => {
                        if (civState.syncing) return;
                        civState.syncing = true; civRender();
                        try {
                            const r = await maFetch(`${CIV_API}/upload_local_favorites`, { method: "POST" });
                            const d = await r.json();
                            if (!r.ok) throw new Error((d && d.reason) || "HTTP " + r.status);
                            civSay("已上传 " + d.uploaded + " 张" + (d.skipped ? "，跳过 " + d.skipped + " 张" : "") + (d.failed ? "，失败 " + d.failed + " 张" : ""));
                        } catch (e) { civSay("上传失败：" + e.message); }
                        civState.syncing = false; await civLoad();
                    });

                    civSection.appendChild(civSyncDiv);
                    civSection.appendChild($el("div", { textContent: "同步规则：① 点 ★ = 收藏到本地 + C站；② 打开「图片收藏」或点「立即同步」拉取 C站收藏夹；③ 只会对账已关联 C站的图。", style: { fontSize: "0.8em", opacity: "0.7", color: "var(--comfy-input-text)", lineHeight: "1.6", marginBottom: "10px" } }));
                    civSection.appendChild(civKeyRow);
                    civSection.appendChild(civKeyHint);
                    civSection.appendChild(civColField);
                    civSection.appendChild(civBtnRow);
                    civLoad(); // 打开时载入状态

                    /* ===== P站分区：Pixiv AI 作品聚合（aitag.win）说明 / 缓存 ===== */
                    const pixivSection = $el("div.lywma-danbooru-settings-section", { style: { marginBottom: "20px", padding: "16px", border: "1px solid var(--input-border-color)", borderRadius: "8px", backgroundColor: "var(--comfy-input-bg)" } });
                    pixivSection.appendChild($el("h3", { textContent: "P站 · Pixiv (aitag.win)", style: { margin: "0 0 8px 0", color: "var(--comfy-input-text)", fontSize: "1.1em", fontWeight: "500" } }));
                    pixivSection.appendChild($el("p", {
                        textContent: "数据源：aitag.win 的 Pixiv AI 作品聚合（非 pixiv 官方接口）。图床与 Pixiv 原图由本机后端经系统代理取图，原图加载失败会自动回退图床预览。P站收藏可通过下方一键 Pixiv 授权登录同步到官方云端收藏；未授权时保存在本地（pixiv_favorites.json）。",
                        style: { margin: "0 0 12px 0", color: "#888", fontSize: "0.85em", lineHeight: "1.6" }
                    }));
                    /* P站官方云端收藏（Pixiv OAuth 一键授权） */
                    pixivSection.appendChild($el("div", { textContent: "Pixiv 云端收藏（官方收藏夹）", style: { color: "var(--comfy-input-text)", fontSize: "0.9em", fontWeight: "500", margin: "12px 0 6px 0" } }));
                    pixivSection.appendChild($el("p", {
                        textContent: "点击「一键授权登录 Pixiv」会用默认浏览器打开 Pixiv 授权页，在浏览器里点一次授权即可自动保存令牌，之后无需再填。授权后：点 ★ 收藏/取消会同步写入 Pixiv 官方收藏；「立即同步」可把云端收藏与本地收藏双向对齐。令牌仅保存在本机后端 settings.json。",
                        style: { margin: "0 0 10px 0", color: "#888", fontSize: "0.8em", lineHeight: "1.6" }
                    }));
                    const mkPixivBtn = (text, primary) => $el("button", {
                        textContent: text,
                        style: { padding: "6px 14px", cursor: "pointer", backgroundColor: primary ? "#7B68EE" : "var(--comfy-menu-bg)", color: primary ? "#fff" : "var(--comfy-input-text)", border: primary ? "none" : "1px solid var(--input-border-color)", borderRadius: "4px", fontSize: "0.85em" }
                    });
                    const pixivOAuthLoginBtn = mkPixivBtn("一键授权登录 Pixiv", true);
                    const pixivCloudSyncBtn = mkPixivBtn("立即同步");
                    const pixivOAuthRefreshBtn = mkPixivBtn("刷新状态");
                    const pixivOAuthLogoutBtn = mkPixivBtn("退出授权");
                    const pixivCloudBtnRow = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } }, [pixivOAuthLoginBtn, pixivCloudSyncBtn, pixivOAuthRefreshBtn]);
                    pixivSection.appendChild(pixivCloudBtnRow);
                    const pixivVisibilityLabel = $el("label", { htmlFor: "pixivVisibilitySelect", textContent: "收藏可见性：", style: { color: "var(--comfy-input-text)", fontSize: "0.85em" } });
                    const pixivVisibilitySelect = $el("select", {
                        id: "pixivVisibilitySelect",
                        style: { padding: "4px 8px", backgroundColor: "var(--comfy-menu-bg)", color: "var(--comfy-input-text)", border: "1px solid var(--input-border-color)", borderRadius: "4px", fontSize: "0.85em" }
                    }, [
                        $el("option", { value: "public", textContent: "公开（默认）" }),
                        $el("option", { value: "private", textContent: "私密（不公开到个人主页）" }),
                    ]);
                    pixivVisibilitySelect.value = "public";
                    const pixivVisibilityRow = $el("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", margin: "8px 0" } }, [pixivVisibilityLabel, pixivVisibilitySelect]);
                    pixivSection.appendChild(pixivVisibilityRow);
                    const pixivCloudStatus = $el("div", { textContent: "状态：正在检测 Pixiv 授权状态...", style: { color: "rgba(255,255,255,0.6)", fontSize: "0.8em", lineHeight: "1.5" } });
                    pixivSection.appendChild(pixivCloudStatus);
                    const pixivOAuthOpenLink = $el("a", {
                        textContent: "点此手动打开 Pixiv 授权页",
                        target: "_blank", rel: "noopener noreferrer", href: "#",
                        style: { display: "none", fontSize: "0.8em", color: "#8ea2ff", margin: "4px 0 0 0" }
                    });
                    pixivSection.appendChild(pixivOAuthOpenLink);
                    /* 极端兜底：浏览器没有自动回调时，手动粘贴回调地址或 code */
                    const pixivOAuthFallbackInput = $el("input", {
                        type: "text", placeholder: "粘贴浏览器地址栏里的回调地址或 code",
                        style: { flex: "1", minWidth: "220px", padding: "4px 8px", backgroundColor: "var(--comfy-menu-bg)", color: "var(--comfy-input-text)", border: "1px solid var(--input-border-color)", borderRadius: "4px", fontSize: "0.8em" }
                    });
                    const pixivOAuthFallbackBtn = mkPixivBtn("提交");
                    pixivOAuthFallbackBtn.style.fontSize = "0.8em";
                    pixivOAuthFallbackBtn.style.padding = "4px 10px";
                    const pixivOAuthFallbackRow = $el("div", { style: { display: "flex", alignItems: "center", gap: "6px", marginTop: "6px", flexWrap: "wrap" } }, [pixivOAuthFallbackInput, pixivOAuthFallbackBtn]);
                    const pixivOAuthFallbackDetails = $el("details", { style: { marginTop: "8px", fontSize: "0.8em", color: "var(--comfy-input-text)", opacity: "0.85" } }, [
                        $el("summary", { textContent: "授权没有自动完成？手动粘贴回调地址 / 授权码", style: { cursor: "pointer", opacity: "0.75" } }),
                        pixivOAuthFallbackRow,
                    ]);
                    pixivSection.appendChild(pixivOAuthFallbackDetails);
                    const setPixivCloudStatus = (text, color) => {
                        pixivCloudStatus.textContent = text;
                        pixivCloudStatus.style.color = color || "rgba(255,255,255,0.6)";
                    };
                    let pixivOAuthPollTimer = null;
                    let pixivOAuthPollDeadline = 0;
                    let pixivVisibilityDirty = false;
                    const stopPixivOAuthPoll = () => {
                        if (pixivOAuthPollTimer) { clearTimeout(pixivOAuthPollTimer); pixivOAuthPollTimer = null; }
                    };
                    const refreshPixivCloudStatus = async (opts = {}) => {
                        try {
                            const r = await maFetch("/malora_gallery/pixiv/cloud_status", { cache: "no-store" });
                            const d = await r.json();
                            if (d && !pixivVisibilityDirty) {
                                pixivVisibilitySelect.value = d.private === true ? "private" : "public";
                            }
                            if (d && d.loggedIn) {
                                stopPixivOAuthPoll();
                                const srcText = d.source === "pixiv_oauth" ? " · 官方授权" : "";
                                setPixivCloudStatus(`状态：已登录 Pixiv${d.userName ? " · " + d.userName : ""}${d.userId ? "（ID " + d.userId + "）" : ""}${srcText}`, "#6fdc8c");
                                pixivOAuthLoginBtn.textContent = "重新授权登录";
                                pixivOAuthLogoutBtn.hidden = false;
                                pixivOAuthLogoutBtn.style.display = "";
                                pixivOAuthOpenLink.style.display = "none";
                            } else if (d && d.pending) {
                                setPixivCloudStatus("状态：已打开 Pixiv 授权页，等待浏览器完成授权...", "#ffb84d");
                            } else if (d && d.configured) {
                                setPixivCloudStatus("状态：Pixiv 授权异常：" + (d.error || "登录态无效，请重新授权"), "#ffb84d");
                            } else {
                                setPixivCloudStatus("状态：尚未授权 Pixiv 云端收藏" + (d && d.error ? "（" + d.error + "）" : ""), "rgba(255,255,255,0.6)");
                                pixivOAuthLoginBtn.textContent = "一键授权登录 Pixiv";
                                pixivOAuthLogoutBtn.style.display = "none";
                            }
                            return d;
                        } catch (e) {
                            setPixivCloudStatus("状态：读取 Pixiv 授权状态失败：" + (e?.message || e), "#ff7b7b");
                            return null;
                        }
                    };
                    const startPixivOAuthPoll = () => {
                        stopPixivOAuthPoll();
                        pixivOAuthPollDeadline = Date.now() + 120000;
                        const tick = async () => {
                            pixivOAuthPollTimer = null;
                            const d = await refreshPixivCloudStatus();
                            if (d && d.loggedIn) {
                                showToast("Pixiv 授权成功，已开启云端收藏同步", "success");
                                try { maSpace.SGFeed?.invalidateFavoritesVersion?.(); } catch (e) { /* 忽略 */ }
                                return;
                            }
                            if (Date.now() >= pixivOAuthPollDeadline) {
                                setPixivCloudStatus("状态：等待授权超时，请重新点击「一键授权登录 Pixiv」；若浏览器已授权，可展开下方手动粘贴回调地址", "#ffb84d");
                                return;
                            }
                            pixivOAuthPollTimer = setTimeout(tick, 1500);
                        };
                        pixivOAuthPollTimer = setTimeout(tick, 1200);
                    };
                    pixivOAuthLoginBtn.onclick = async () => {
                        pixivOAuthLoginBtn.disabled = true;
                        setPixivCloudStatus("状态：正在启动 Pixiv 授权登录...", "rgba(255,255,255,0.6)");
                        try {
                            const r = await maFetch("/malora_gallery/pixiv/oauth/start", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ base: window.location.origin })
                            });
                            const d = await r.json().catch(() => null);
                            if (!r.ok || !d || !d.success || !d.login_url) {
                                const msg = (d && d.error) || ("HTTP " + r.status);
                                setPixivCloudStatus("状态：启动授权失败：" + msg, "#ff7b7b");
                                showToast("启动 Pixiv 授权失败：" + msg, "error");
                                return;
                            }
                            try {
                                pixivOAuthOpenLink.href = d.login_url;
                                pixivOAuthOpenLink.style.display = "inline-block";
                            } catch (e) { /* 忽略 */ }
                            if (d.opened) {
                                setPixivCloudStatus("状态：已用默认浏览器打开 Pixiv 授权页，请在浏览器中完成登录并授权...", "#ffb84d");
                            } else {
                                setPixivCloudStatus("状态：未能自动拉起默认浏览器，请点击下方链接打开 Pixiv 授权页...", "#ffb84d");
                            }
                            startPixivOAuthPoll();
                        } catch (e) {
                            setPixivCloudStatus("状态：启动授权失败：" + (e?.message || e), "#ff7b7b");
                            showToast("启动 Pixiv 授权失败：" + (e?.message || e), "error");
                        } finally {
                            pixivOAuthLoginBtn.disabled = false;
                        }
                    };
                    pixivOAuthRefreshBtn.onclick = async () => {
                        pixivOAuthRefreshBtn.disabled = true;
                        try { await refreshPixivCloudStatus(); } finally { pixivOAuthRefreshBtn.disabled = false; }
                    };
                    pixivOAuthLogoutBtn.onclick = async () => {
                        if (!confirm("退出 Pixiv 授权？退出后收藏不再同步到 Pixiv 云端，本地收藏保留。")) return;
                        pixivOAuthLogoutBtn.disabled = true;
                        try {
                            await maFetch("/malora_gallery/pixiv/oauth/logout", { method: "POST" });
                            await refreshPixivCloudStatus();
                            showToast("已退出 Pixiv 授权（本地收藏保留）", "success");
                        } catch (e) {
                            showToast("退出授权失败：" + (e?.message || e), "error");
                        } finally {
                            pixivOAuthLogoutBtn.disabled = false;
                        }
                    };
                    pixivVisibilitySelect.onchange = async () => {
                        const isPrivate = pixivVisibilitySelect.value === "private";
                        pixivVisibilityDirty = true;
                        pixivVisibilitySelect.disabled = true;
                        try {
                            const r = await maFetch("/malora_gallery/pixiv/cloud_config", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ private: isPrivate })
                            });
                            const d = await r.json().catch(() => null);
                            if (!r.ok || !d || !d.success) {
                                showToast("保存收藏可见性失败：" + ((d && d.error) || ("HTTP " + r.status)), "error");
                            } else {
                                showToast(isPrivate ? "已设为私密收藏" : "已设为公开收藏", "success");
                            }
                        } catch (e) {
                            showToast("保存收藏可见性失败：" + (e?.message || e), "error");
                        } finally {
                            pixivVisibilitySelect.disabled = false;
                            pixivVisibilityDirty = false;
                        }
                    };
                    const submitPixivOAuthFallback = async () => {
                        const raw = pixivOAuthFallbackInput.value.trim();
                        if (!raw) { showToast("请粘贴回调地址或授权码", "warning"); return; }
                        pixivOAuthFallbackBtn.disabled = true;
                        setPixivCloudStatus("状态：正在用回调地址换取 Pixiv 令牌...", "rgba(255,255,255,0.6)");
                        try {
                            const r = await maFetch("/malora_gallery/pixiv/oauth/exchange", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ url: raw })
                            });
                            const d = await r.json().catch(() => null);
                            if (!r.ok || !d || !d.success) {
                                const msg = (d && d.error) || ("HTTP " + r.status);
                                setPixivCloudStatus("状态：授权码兑换失败：" + msg, "#ff7b7b");
                                showToast("Pixiv 授权码兑换失败：" + msg, "error");
                            } else {
                                pixivOAuthFallbackInput.value = "";
                                showToast("Pixiv 授权成功", "success");
                                await refreshPixivCloudStatus();
                            }
                        } catch (e) {
                            setPixivCloudStatus("状态：授权码兑换失败：" + (e?.message || e), "#ff7b7b");
                            showToast("Pixiv 授权码兑换失败：" + (e?.message || e), "error");
                        } finally {
                            pixivOAuthFallbackBtn.disabled = false;
                        }
                    };
                    pixivOAuthFallbackBtn.onclick = submitPixivOAuthFallback;
                    pixivCloudSyncBtn.onclick = async () => {
                        pixivCloudSyncBtn.disabled = true;
                        setPixivCloudStatus("状态：正在同步 Pixiv 云收藏与本地收藏...", "rgba(255,255,255,0.6)");
                        try {
                            const r = await maFetch("/malora_gallery/pixiv/sync_favorites", { method: "POST" });
                            const d = await r.json().catch(() => null);
                            if (!r.ok || !d || !d.success) {
                                const msg = (d && d.error) || ("HTTP " + r.status);
                                setPixivCloudStatus("状态：同步失败：" + msg, "#ff7b7b");
                                showToast("Pixiv 云端收藏同步失败：" + msg, "error");
                            } else {
                                const summary = `云端 ${d.cloud_count} 张，拉取到本地 ${d.pulled} 张，补传云端 ${d.pushed} 张` + (d.failed ? `，失败 ${d.failed} 张` : "");
                                setPixivCloudStatus("状态：" + summary + (d.error ? "（" + d.error + "）" : ""), d.failed ? "#ffb84d" : "#6fdc8c");
                                showToast("Pixiv 云端收藏同步完成：" + summary, d.failed ? "warning" : "success");
                                try { maSpace.SGFeed?.invalidateFavoritesVersion?.(); } catch (e) { /* 忽略 */ }
                                try { await loadFavorites("pixiv"); } catch (e) { /* 忽略 */ }
                                try {
                                    if (uiSettings.source_site === "pixiv" && pixivFavoritesMode) fetchAndRender(true);
                                } catch (e) { /* 忽略 */ }
                            }
                        } catch (e) {
                            setPixivCloudStatus("状态：同步失败：" + (e?.message || e), "#ff7b7b");
                            showToast("Pixiv 云端收藏同步失败：" + (e?.message || e), "error");
                        } finally {
                            pixivCloudSyncBtn.disabled = false;
                        }
                    };
                    refreshPixivCloudStatus();
                    // 关闭设置弹窗时停止轮询
                    dialog.addEventListener("remove", stopPixivOAuthPoll);
                    pixivSection.appendChild($el("div", {
                        textContent: "缓存说明：列表走后端 10 分钟内存缓存 + 浏览器 24h 列表缓存（点刷新会强制回源）；作品详情 / 提示词缓存 30 分钟；缩略图 200px WebP 落盘共享缓存。",
                        style: { fontSize: "0.8em", opacity: "0.7", color: "var(--comfy-input-text)", lineHeight: "1.6", marginTop: "10px" }
                    }));

                    // 创建侧边栏按钮和内容区域的映射
                    // 用户分区放最上面（包含用户认证与各站源设置）；语言统一在 MA-Loader「其他设置 → 界面语言」中调整
                    const sections = {
                        'user': { title: t('userSection'), icon: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>', elements: [authSection, civSection, pixivSection] },
                        'nsfw': { title: "NSFW 模糊", icon: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"></path><circle cx="12" cy="12" r="3"></circle></svg>', elements: [nsfwSection] },
                        /* 内容/提示词/界面 合并为一个「功能」分区，并加入大图设置 */
                        'feature': { title: t('featureSection') || "功能", icon: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l2.4 5.2L20 8.2l-4 3.9.9 5.9L12 15.2 7.1 18l.9-5.9-4-3.9 5.6-1z"></path></svg>', elements: [blacklistSection, filterSection, autocompleteSection, selectionModeSection, bigImageSection] },
                        'preload': { title: "预加载", icon: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>', elements: [preloadSection] },
                        'cache': { title: "缓存", icon: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>', elements: [cacheSection] },
                    };

                    const setActiveSection = (key) => {
                        // 更新按钮样式
                        sidebar.querySelectorAll('.sidebar-button').forEach(btn => {
                            if (btn.dataset.key === key) {
                                btn.classList.add('active');
                            } else {
                                btn.classList.remove('active');
                            }
                        });


                        // 显示对应的内容
                        scrollContainer.innerHTML = '';
                        if (sections[key] && sections[key].elements.length > 0) {
                            sections[key].elements.forEach(el => scrollContainer.appendChild(el));
                        }
                    };

                    // 创建侧边栏按钮：所有设置分区统一常驻显示，不随当前站源增删
                    Object.keys(sections).forEach(key => {
                        const section = sections[key];
                        const button = $el("button.sidebar-button", {
                            dataset: { key: key },
                            onclick: () => setActiveSection(key),
                        });
                        button.appendChild($el("div.sidebar-button-icon", { innerHTML: section.icon }));
                        button.appendChild($el("span.sidebar-button-title", { textContent: section.title }));
                        sidebar.appendChild(button);
                    });

                    // 初始默认打开最上面的「用户」分区
                    setActiveSection('user');

                    // 按钮区域（左侧的 GitHub / Discord 社交按钮已移除，主按钮改为靠右）
                    const buttonContainer = $el("div", {
                        style: {
                            display: "flex",
                            gap: "12px",
                            marginTop: "24px",
                            justifyContent: "flex-end",
                            alignItems: "center"
                        }
                    });

                    // 右侧主要按钮容器
                    const mainButtonsContainer = $el("div", {
                        style: {
                            display: "flex",
                            gap: "12px"
                        }
                    });

                    const importExportButtonStyle = {
                        padding: "10px 20px",
                        border: "1px solid var(--input-border-color)",
                        borderRadius: "6px",
                        backgroundColor: "var(--comfy-input-bg)",
                        color: "var(--comfy-input-text)",
                        cursor: "pointer",
                        fontSize: "14px",
                        fontWeight: "500",
                        transition: "all 0.2s ease"
                    };

                    const importButton = $el("button", {
                        textContent: t('importSettings'),
                        style: importExportButtonStyle,
                        onclick: () => importSettings(dialog)
                    });

                    const exportButton = $el("button", {
                        textContent: t('exportSettings'),
                        style: importExportButtonStyle,
                        onclick: exportSettings
                    });

                    const cancelButton = $el("button", {
                        textContent: t('cancel'),
                        style: {
                            padding: "10px 20px",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "6px",
                            backgroundColor: "var(--comfy-input-bg)",
                            color: "var(--comfy-input-text)",
                            cursor: "pointer",
                            fontSize: "14px",
                            fontWeight: "500",
                            transition: "all 0.2s ease"
                        },
                        onclick: () => closeSettingsDialog()
                    });

                    const saveButton = $el("button", {
                        textContent: t('save'),
                        style: {
                            padding: "10px 20px",
                            border: "2px solid #7B68EE",
                            borderRadius: "6px",
                            backgroundColor: "#7B68EE",
                            color: "white",
                            cursor: "pointer",
                            fontSize: "14px",
                            fontWeight: "600",
                            transition: "all 0.2s ease"
                        },
                        onclick: async () => {
                            const blacklistText = blacklistTextarea.value.trim();
                            const newBlacklist = blacklistText ? blacklistText.split('\n').map(tag => tag.trim()).filter(tag => tag) : [];

                            const filterText = filterTextarea.value.trim();
                            const newFilterTags = filterText ? filterText.split('\n').map(tag => tag.trim()).filter(tag => tag) : [];
                            const newFilterEnabled = filterEnableCheckbox.checked;

                            // 保存用户认证信息
                            const newUsername = usernameInput.value.trim();
                            const newApiKey = apiKeyInput.value.trim();
                            const newGelbooruUserId = gelbooruUserIdInput.value.trim();
                            const newGelbooruApiKey = gelbooruApiKeyInput.value.trim();
                            let authSuccess = true;
                            if (
                                newUsername !== userAuth.username ||
                                Boolean(newApiKey) ||
                                newGelbooruUserId !== userAuth.gelbooru_user_id ||
                                Boolean(newGelbooruApiKey) || clearD.checked || clearG.checked
                            ) {
                                const authResult = await saveUserAuth(newUsername, newApiKey, newGelbooruUserId, newGelbooruApiKey, clearD.checked, clearG.checked);
                                authSuccess = authResult.success;
                                if (authSuccess) {
                                    apiKeyInput.value = ""; gelbooruApiKeyInput.value = "";
                                    await loadFavorites(); // 登录成功后重新加载收藏夹
                                } else {
                                    showToast(authResult.error || "保存认证信息失败", 'error');
                                    return;
                                }
                            }

                            const newAutocompleteEnabled = autocompleteEnableCheckbox.checked;
                            const newTooltipEnabled = tooltipEnableCheckbox.checked;
                            const newAutocompleteMaxResults = parseInt(autocompleteMaxResultsInput.value, 10);
                            const newSelectedCategories = Array.from(categoryDropdown.querySelectorAll("input:checked")).map(i => i.name);
                            const newMultiSelectEnabled = multiSelectCheckbox.checked;
                            // 图片预热/并发：读取输入并夹到合法范围，随 uiSettings 一起提交后端
                            let newPrewarmCount = parseInt(prewarmCountInput.value, 10);
                            if (isNaN(newPrewarmCount)) newPrewarmCount = 24;
                            newPrewarmCount = Math.min(Math.max(newPrewarmCount, 0), 120);
                            let newImageConcurrency = parseInt(imageConcurrencyInput.value, 10);
                            if (isNaN(newImageConcurrency)) newImageConcurrency = 16;
                            newImageConcurrency = Math.min(Math.max(newImageConcurrency, 2), 64);
                            // 通用缩略图尺寸（96~512px）：提交后端（预热/代理默认宽度）并存本地（sg_feed 取图宽度）
                            let newThumbWidth = parseInt(thumbWidthInput.value, 10);
                            if (isNaN(newThumbWidth)) newThumbWidth = 200;
                            newThumbWidth = Math.min(Math.max(newThumbWidth, 96), 512);
                            // 放大镜大图模式（默认 fast 一段快速图 / original 两段升级官方原图）
                            const newBigImageMode = bigImageModeSelect.value === "original" ? "original" : "fast";
                            // 缓存张数：历史 / 工作流 / 收藏夹 / 普通卡片（含作者）
                            const parseIntClamped = (el, def, lo, hi) => {
                                let v = parseInt(el.value, 10);
                                if (isNaN(v)) v = def;
                                return Math.min(Math.max(v, lo), hi);
                            };
                            const newCacheHistory = parseIntClamped(cacheHistoryInput, 100, 10, 5000);
                            const newCacheWorkflow = parseIntClamped(cacheWorkflowInput, 500, 20, 20000);
                            const newCacheFavorites = parseIntClamped(cacheFavoritesInput, 500, 20, 20000);
                            const newCacheCard = parseIntClamped(cacheCardInput, 2000, 20, 20000);
                            // 后台缩略图缓存 / 浏览器图片缓存参数（设置 → 缓存）
                            const newThumbCacheSite = parseIntClamped(thumbCacheSiteInput, 1500, 100, 20000);
                            const newThumbCacheMaxMb = parseIntClamped(thumbCacheMaxMbInput, 500, 50, 5000);
                            const newThumbCacheTtl = parseIntClamped(thumbCacheTtlInput, 24, 1, 720);
                            // 放大镜大图缓存（独立磁盘缓存）
                            const newBigCacheSite = parseIntClamped(bigCacheSiteInput, 200, 10, 20000);
                            const newBigCacheMaxMb = parseIntClamped(bigCacheMaxMbInput, 500, 50, 5000);
                            const newBigCacheTtl = parseIntClamped(bigCacheTtlInput, 72, 1, 720);
                            const newMemBlobMax = parseIntClamped(memBlobMaxInput, 1500, 100, 10000);
                            const newBrowserCacheTtl = parseIntClamped(browserCacheTtlInput, 24, 1, 720);
                            // 滚动前瞻张数（0~40）与触发距离（0~8000px）：前端级设置，存本地并即时应用到 sg_feed
                            let newLookaheadCards = parseInt(lookaheadInput.value, 10);
                            if (isNaN(newLookaheadCards)) newLookaheadCards = 10;
                            newLookaheadCards = Math.min(Math.max(newLookaheadCards, 0), 40);
                            let newGateMargin = parseInt(gateMarginInput.value, 10);
                            if (isNaN(newGateMargin)) newGateMargin = SG_DEFAULT_MARGIN;
                            newGateMargin = Math.min(Math.max(newGateMargin, 0), 8000);
                            const newTriggerMode = triggerModeSelect.value === "count" ? "count" : "distance";
                            let newCountTriggerAt = parseInt(countTriggerInput.value, 10);
                            if (isNaN(newCountTriggerAt)) newCountTriggerAt = SG_DEFAULT_COUNT_AT;
                            newCountTriggerAt = Math.min(Math.max(newCountTriggerAt, 1), 200);

                            const newNsfwDefaultFirst = Boolean(nsfwDefaultCheckbox.checked);

                            // 保存所有设置
                            const [blacklistSuccess, filterSuccess, uiSettingsSuccess] = await Promise.all([
                                saveBlacklist(newBlacklist),
                                saveFilterTags(newFilterTags, newFilterEnabled),
                                saveUiSettings({
                                    autocomplete_enabled: newAutocompleteEnabled,
                                    tooltip_enabled: newTooltipEnabled,
                                    autocomplete_max_results: newAutocompleteMaxResults,
                                    selected_categories: newSelectedCategories,
                                    multi_select_enabled: newMultiSelectEnabled,
                                    source_site: uiSettings.source_site || "danbooru",
                                    gelbooru_display_all_site_content: uiSettings.gelbooru_display_all_site_content || false,
                                    prewarm_count: newPrewarmCount,
                                    image_concurrency: newImageConcurrency,
                                    thumb_width: newThumbWidth,
                                    cache_history_count: newCacheHistory,
                                    cache_workflow_count: newCacheWorkflow,
                                    cache_favorites_count: newCacheFavorites,
                                    cache_card_count: newCacheCard,
                                    thumb_cache_site_count: newThumbCacheSite,
                                    thumb_cache_max_mb: newThumbCacheMaxMb,
                                    thumb_cache_ttl_hours: newThumbCacheTtl,
                                    big_cache_site_count: newBigCacheSite,
                                    big_cache_max_mb: newBigCacheMaxMb,
                                    big_cache_ttl_hours: newBigCacheTtl,
                                    browser_mem_blob_max: newMemBlobMax,
                                    browser_image_cache_ttl_hours: newBrowserCacheTtl
                                })
                            ]);

                            if (blacklistSuccess && filterSuccess && authSuccess && uiSettingsSuccess) {
                                // 同步本地状态
                                currentBlacklist = newBlacklist;
                                currentFilterTags = newFilterTags;
                                filterEnabled = newFilterEnabled;
                                // 对话框里不再改变当前模糊开关，保存时只把当前状态落库
                                setNsfwBlurEnabled(nsfwBlurEnabled, true);
                                saveToLocalStorage(NSFW_BLUR_UNIFY_ON_RELOAD_KEY, newNsfwDefaultFirst);
                                uiSettings.autocomplete_enabled = newAutocompleteEnabled;
                                uiSettings.tooltip_enabled = newTooltipEnabled;
                                uiSettings.autocomplete_max_results = newAutocompleteMaxResults;
                                uiSettings.selected_categories = newSelectedCategories;
                                uiSettings.multi_select_enabled = newMultiSelectEnabled;
                                uiSettings.source_site = sourceSelect.value || uiSettings.source_site || "danbooru";

                                // 保存 preload/dedup/global_logging
                                let newPreloadCount = parseInt(preloadCountInput.value, 10);
                                if (isNaN(newPreloadCount)) newPreloadCount = 20;
                                newPreloadCount = Math.min(Math.max(newPreloadCount, 10), 60);
                                uiSettings.preload_count = newPreloadCount;
                                saveToLocalStorage('preload_count', newPreloadCount);

                                // 后台预热张数（0~120）与图片并发数（2~64）：本地状态同步（值已提交后端）
                                uiSettings.prewarm_count = newPrewarmCount;
                                saveToLocalStorage('prewarm_count', newPrewarmCount);
                                uiSettings.image_concurrency = newImageConcurrency;
                                saveToLocalStorage('image_concurrency', newImageConcurrency);
                                uiSettings.thumb_width = newThumbWidth;
                                saveToLocalStorage('thumb_width', newThumbWidth);
                                sgSetThumbWidth(newThumbWidth);
                                // 放大镜大图模式（前端本地设置，立即生效并记住）
                                sgSetBigImageMode(newBigImageMode);
                                uiSettings.cache_history_count = newCacheHistory;
                                uiSettings.cache_workflow_count = newCacheWorkflow;
                                uiSettings.cache_favorites_count = newCacheFavorites;
                                uiSettings.cache_card_count = newCacheCard;
                                saveToLocalStorage('cache_history_count', newCacheHistory);
                                saveToLocalStorage('cache_workflow_count', newCacheWorkflow);
                                saveToLocalStorage('cache_favorites_count', newCacheFavorites);
                                saveToLocalStorage('cache_card_count', newCacheCard);
                                sgSetCacheLimits({ history: newCacheHistory, workflow: newCacheWorkflow, favorites: newCacheFavorites, normal: newCacheCard });
                                uiSettings.thumb_cache_site_count = newThumbCacheSite;
                                uiSettings.thumb_cache_max_mb = newThumbCacheMaxMb;
                                uiSettings.thumb_cache_ttl_hours = newThumbCacheTtl;
                                uiSettings.big_cache_site_count = newBigCacheSite;
                                uiSettings.big_cache_max_mb = newBigCacheMaxMb;
                                uiSettings.big_cache_ttl_hours = newBigCacheTtl;
                                uiSettings.browser_mem_blob_max = newMemBlobMax;
                                uiSettings.browser_image_cache_ttl_hours = newBrowserCacheTtl;
                                saveToLocalStorage('thumb_cache_site_count', newThumbCacheSite);
                                saveToLocalStorage('thumb_cache_max_mb', newThumbCacheMaxMb);
                                saveToLocalStorage('thumb_cache_ttl_hours', newThumbCacheTtl);
                                saveToLocalStorage('big_cache_site_count', newBigCacheSite);
                                saveToLocalStorage('big_cache_max_mb', newBigCacheMaxMb);
                                saveToLocalStorage('big_cache_ttl_hours', newBigCacheTtl);
                                saveToLocalStorage('browser_mem_blob_max', newMemBlobMax);
                                saveToLocalStorage('browser_image_cache_ttl_hours', newBrowserCacheTtl);
                                sgSetImageCacheConfig({ memBlobMax: newMemBlobMax, ttlHours: newBrowserCacheTtl });
                                logger.info(`[settings] 缓存张数：历史=${newCacheHistory}, 工作流=${newCacheWorkflow}, 收藏夹=${newCacheFavorites}, 普通卡片=${newCacheCard}; 缩略图缓存=${newThumbCacheSite}张/站, ${newThumbCacheMaxMb}MB, ${newThumbCacheTtl}h; 大图缓存=${newBigCacheSite}张/站, ${newBigCacheMaxMb}MB, ${newBigCacheTtl}h; 浏览器缓存=${newMemBlobMax}张, ${newBrowserCacheTtl}h`);

                                // 滚动前瞻 / 触发距离：存本地并即时应用到共享的 sg_feed（C/D 站同一引擎）
                                uiSettings.lookahead_cards = newLookaheadCards;
                                saveToLocalStorage('lookahead_cards', newLookaheadCards);
                                uiSettings.gate_margin = newGateMargin;
                                saveToLocalStorage('gate_margin', newGateMargin);
                                uiSettings.gate_trigger_mode = newTriggerMode;
                                saveToLocalStorage('gate_trigger_mode', newTriggerMode);
                                uiSettings.count_trigger_at = newCountTriggerAt;
                                saveToLocalStorage('count_trigger_at', newCountTriggerAt);
                                sgSetLookaheadCards(newLookaheadCards);
                                sgSetGateRootMargin(newGateMargin);
                                sgSetGateTriggerMode(newTriggerMode);
                                sgSetCountTriggerAt(newCountTriggerAt);
                                logger.info(`[settings] 滚动前瞻=${newLookaheadCards}张, 触发方式=${newTriggerMode}, 触发距离=${newGateMargin}px, 滚过第${newCountTriggerAt}张触发, 预热=${newPrewarmCount}张, 并发=${newImageConcurrency}, 缩略图=${newThumbWidth}px`);

                                const newGelbooruDedupMode = ["off", "on", "on_auth"].includes(gelbooruDedupSelect.value) ? gelbooruDedupSelect.value : "off";
                                uiSettings.gelbooru_dedup_mode = newGelbooruDedupMode;
                                saveToLocalStorage('gelbooru_dedup_mode', newGelbooruDedupMode);
                                logger.info(`[settings] 防重复模式改为: ${newGelbooruDedupMode}, 预加载: ${newPreloadCount}张`);

                                const newGlobalLogging = globalLogCheck.checked;
                                uiSettings.global_logging = newGlobalLogging;
                                saveToLocalStorage('global_logging', newGlobalLogging);
                                loggerClient.setConsoleOutput(newGlobalLogging);
                                updateSelectionData();

                                closeSettingsDialog();
                                showToast(t('saveSuccess'), 'success');

                                // 重新过滤当前已加载的帖子（先退出 P站合集页，保证封面列表回位）
                                try { if (pixivCollectionView) closePixivCollectionView(); } catch (e) { /* 忽略 */ }
                                const filteredPosts = posts.filter(post => !isPostFiltered(post));
                                imageGrid.innerHTML = "";
                                filteredPosts.forEach(post => renderPost(post));
                                restoreSelectionMarks();
                                // posts 必须与 imageGrid 子节点同序一一对应(recycleOldItems 的不变式)，
                                // 重渲染只保留 filteredPosts，故同步回写 posts，避免回收时前缀错位
                                posts.length = 0;
                                posts.push(...filteredPosts);

                                // 如果过滤后帖子太少，自动加载更多
                                if (filteredPosts.length < 20) {
                                    fetchAndRender(false);
                                }
                            } else {
                                showToast(t('saveFailed'), 'error');
                            }
                        }
                    });

                    mainButtonsContainer.appendChild(importButton);
                    mainButtonsContainer.appendChild(exportButton);
                    mainButtonsContainer.appendChild(cancelButton);
                    mainButtonsContainer.appendChild(saveButton);

                    buttonContainer.appendChild(mainButtonsContainer);

                    dialogContent.appendChild(title);
                    mainContainer.appendChild(sidebar);
                    mainContainer.appendChild(scrollContainer);
                    dialogContent.appendChild(mainContainer);
                    dialogContent.appendChild(buttonContainer);

                    dialog.appendChild(dialogContent);

                    // 关闭设置对话框（NSFW 模糊现在的开关只在面板眼睛按钮上，设置里没有实时预览项）
                    const closeSettingsDialog = () => {
                        dialog.remove();
                        document.removeEventListener('keydown', escHandler);
                    };

                    // 点击背景关闭对话框
                    dialog.addEventListener('click', (e) => {
                        if (e.target === dialog) {
                            closeSettingsDialog();
                        }
                    });

                    // ESC键关闭对话框
                    const escHandler = (e) => {
                        if (e.key === 'Escape') {
                            closeSettingsDialog();
                        }
                    };
                    document.addEventListener('keydown', escHandler);

                    document.body.appendChild(dialog);
                    blacklistTextarea.focus();

                    // Add event listeners after all elements are defined
                    dialog.querySelectorAll('.lywma-danbooru-language-select-button').forEach(button => {
                        button.onclick = async () => {
                            const lang = button.dataset.lang;
                            if (globalMultiLanguageManager.getLanguage() === lang) return;

                            // Preserve state
                            const currentState = {
                                blacklist: blacklistTextarea.value,
                                filterTags: filterTextarea.value,
                                filterEnabled: filterEnableCheckbox.checked,
                                username: usernameInput.value,
                                apiKey: apiKeyInput.value,
                                gelbooruUserId: gelbooruUserIdInput.value,
                                gelbooruApiKey: gelbooruApiKeyInput.value,
                                autocompleteEnabled: autocompleteEnableCheckbox.checked,
                                tooltipEnabled: tooltipEnableCheckbox.checked,
                                autocompleteMaxResults: autocompleteMaxResultsInput.value,
                            };

                            const success = await saveLanguage(lang);
                            if (success) {
                                globalMultiLanguageManager.setLanguage(lang);
                                gallerySetLanguage(lang);
                                updateInterfaceTexts(); // Update main UI
                                closeSettingsDialog(); // Close current dialog
                                showSettingsDialog(currentState); // Re-open with new language and preserved state
                            } else {
                                showToast('Failed to save language setting.', 'error');
                            }
                        };
                    });
                };

                // 创建设置按钮
                const settingsButton = $el("button.lywma-danbooru-settings-button.sg-btn.sg-btn--icon", {
                    innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon">
                        <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"></path>
                        <circle cx="12" cy="12" r="3"></circle>
                    </svg>`,
                    title: t('settings'),
                    onclick: () => {
                        showSettingsDialog();
                    }
                });

                // 创建筛选按钮
                const filterButton = $el("button.lywma-danbooru-filter-button.sg-btn.sg-btn--icon", {
                    innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon">
                        <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
                    </svg>`,
                    title: t('filterTooltip'),
                    onclick: () => {
                        showFilterDialog();
                    }
                });

                const nsfwBlurButton = $el("button.lywma-danbooru-nsfw-blur-button.sg-btn.sg-btn--icon", {
                    innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon">
                        <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"></path>
                        <circle cx="12" cy="12" r="3"></circle>
                    </svg>`,
                    title: "NSFW 模糊",
                    onclick: () => setNsfwBlurEnabled(!nsfwBlurEnabled)
                });
                nsfwBlurEyeButton = nsfwBlurButton;
                applyNsfwBlurState();

                const refreshButton = $el("button.lywma-danbooru-refresh-button.sg-btn.sg-btn--icon", {
                    title: t('refreshTooltip')
                });
                refreshButton.innerHTML = `
                   <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon">
                       <polyline points="23 4 23 10 17 10"></polyline>
                       <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
                   </svg>`;

                /* ------------------------------------------------------------
                   刷新按钮的"加载中"外观 + 防闪
                   切回工作流时画廊要按之前的滚动深度补货（第 1..N 页连着拉），
                   这些请求基本都命中 sg_feed 的内存缓存，几十毫秒就回来。
                   原来是一开始就加 "loading" 并 disabled=true（.sg-btn:disabled
                   整体降到 opacity .42），请求一结束又立刻去掉；补货链一页一次，
                   按钮就在"灰一下/亮一下 + 转圈图标反复起停"之间横跳 —— 就是闪烁。
                   这里改成按"持续时间"决定是否显示：
                     · 请求持续超过 LOADING_MIN_MS 才真的变灰转圈（快请求全程零变化）
                     · 变亮后至少维持 LOADING_KEEP_MS，链上紧接着的下一个请求会把
                       这段亮灯续上，所以整条补货链只亮一次、转一次
                   ------------------------------------------------------------ */
                const LOADING_MIN_MS = 220;
                const LOADING_KEEP_MS = 160;
                let refreshLit = false;      // 是否真的显示着加载态
                let refreshLightTimer = 0;   // 延时变亮
                let refreshDarkTimer = 0;    // 延时变灭

                const showRefreshLoading = () => {
                    if (refreshDarkTimer) { clearTimeout(refreshDarkTimer); refreshDarkTimer = 0; }
                    if (refreshLit || refreshLightTimer) return;
                    refreshLightTimer = setTimeout(() => {
                        refreshLightTimer = 0;
                        refreshLit = true;
                        refreshButton.classList.add("loading");
                        refreshButton.disabled = true;
                    }, LOADING_MIN_MS);
                };

                const hideRefreshLoading = () => {
                    if (refreshLightTimer) { clearTimeout(refreshLightTimer); refreshLightTimer = 0; }
                    if (!refreshLit || refreshDarkTimer) return;
                    refreshDarkTimer = setTimeout(() => {
                        refreshDarkTimer = 0;
                        refreshLit = false;
                        refreshButton.classList.remove("loading");
                        refreshButton.disabled = false;
                    }, LOADING_KEEP_MS);
                };


                const imageGrid = $el("div.lywma-danbooru-image-grid");
                /* 与 C 站共用的统一网格：等缝隙 + 随容器拉伸 */
                bindGrid(imageGrid);

                // 创建筛选对话框
                const showFilterDialog = () => {
                    const dialog = $el("div.lywma-danbooru-settings-dialog", {
                        style: {
                            position: "absolute",
                            top: "0",
                            left: "0",
                            width: "100%",
                            height: "100%",
                            backgroundColor: "rgba(0, 0, 0, 0.7)",
                            zIndex: "1000",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center"
                        },
                        onclick: (e) => { if (e.target === dialog) dialog.remove(); }
                    });

                    const content = $el("div.lywma-danbooru-settings-dialog-content", {
                        style: {
                            width: "420px",
                            padding: "20px",
                            backgroundColor: "var(--comfy-menu-bg)",
                            border: "1px solid var(--input-border-color)",
                            borderRadius: "12px",
                            boxShadow: "0 8px 32px rgba(0, 0, 0, 0.3)",
                            display: "flex",
                            flexDirection: "column",
                            gap: "20px",
                            position: "relative", // 确保内容在对话框内
                            zIndex: "1001", // 确保内容在背景之上
                        }
                    });

                    const title = $el("h2", {
                        textContent: t('filter'),
                        style: {
                            margin: "0",
                            color: "var(--comfy-input-text)",
                            fontSize: "1.3em",
                            borderBottom: "1px solid var(--input-border-color)",
                            paddingBottom: "15px"
                        }
                    });

                    const body = $el("div", { style: { display: "flex", flexDirection: "column", gap: "20px" } });

                    // 筛选类型选择
                    const filterType = filterState.startPage ? 'page' : 'time';

                    const createRadio = (name, value, label, checked) => {
                        const radioId = `filter-type-${value}`;
                        const radio = $el("input", { type: "radio", name, value, id: radioId, checked, style: { display: 'none' } });
                        const indicator = $el("span.lywma-danbooru-radio-indicator");
                        const radioLabel = $el("label.lywma-danbooru-radio-label", {
                            htmlFor: radioId,
                            className: checked ? 'checked' : ''
                        }, [
                            indicator,
                            $el("span", { textContent: label, style: { zIndex: '1', position: 'relative' } })
                        ]);

                        // Set initial styles for checked state
                        // The container now IS the label, which contains the hidden radio button.
                        const container = $el("div.lywma-danbooru-radio-button-wrapper", {}, [radio, radioLabel]);

                        return container;
                    };

                    const timeRadio = createRadio("filter-type", "time", t('filterByTime'), filterType === 'time');
                    const pageRadio = createRadio("filter-type", "page", t('filterByPage'), filterType === 'page');

                    const radioGroup = $el("div", {
                        className: "lywma-danbooru-radio-group",
                        style: {
                            display: "flex",
                            justifyContent: "center",
                            alignItems: "center",
                            gap: "20px",
                            margin: "10px 0"
                        }
                    }, [timeRadio, pageRadio]);


                    // 时间范围筛选
                    const timeSection = $el("div.lywma-danbooru-settings-section");
                    const createInputRow = (label, input) => {
                        const row = $el("div.lywma-danbooru-input-row", {}, [
                            $el("label", { textContent: label, style: { color: "#ccc", fontSize: "0.9em", userSelect: "none" } }),
                            input
                        ]);
                        // Make the whole row clickable to open the date/time picker
                        row.addEventListener('click', () => {
                            try {
                                input.showPicker();
                            } catch (e) {
                                logger.warn("input.showPicker() is not supported on this browser.", e);
                            }
                        });
                        return row;
                    };

                    const startTimeInput = $el("input", { type: "datetime-local", id: "startTime", value: filterState.startTime || '' });
                    const endTimeInput = $el("input", { type: "datetime-local", id: "endTime", value: filterState.endTime || '' });

                    timeSection.append(
                        $el("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } }, [
                            createInputRow(t('startTime'), startTimeInput),
                            createInputRow(t('endTime'), endTimeInput)
                        ])
                    );

                    // 起始页码筛选
                    const pageSection = $el("div.lywma-danbooru-settings-section");
                    const startPageInput = $el("input", { type: "number", id: "startPage", min: "1", placeholder: "1", value: filterState.startPage || '' });
                    pageSection.append(
                        createInputRow(t('startPage'), startPageInput)
                    );

                    body.append(radioGroup, timeSection, pageSection);

                    const toggleSections = (type) => {
                        if (type === 'time') {
                            timeSection.style.display = 'block';
                            pageSection.style.display = 'none';
                        } else {
                            timeSection.style.display = 'none';
                            pageSection.style.display = 'block';
                        }
                    };

                    toggleSections(filterType);

                    radioGroup.addEventListener('change', (e) => {
                        if (e.target.name === 'filter-type') {

                            // New robust logic: Iterate through radios and update their labels
                            radioGroup.querySelectorAll('input[type="radio"]').forEach(radio => {
                                const label = radioGroup.querySelector(`label[for="${radio.id}"]`);
                                if (label) {
                                    const indicator = label.querySelector('.lywma-danbooru-radio-indicator');

                                    if (radio.checked) {
                                        label.classList.add('checked');
                                        // FORCE INLINE STYLES FOR DEBUGGING
                                        label.style.setProperty('border-color', '#7B68EE', 'important');
                                        if (indicator) {
                                            indicator.style.setProperty('background-color', '#7B68EE', 'important');
                                            indicator.style.setProperty('border-color', '#7B68EE', 'important');
                                        }
                                    } else {
                                        label.classList.remove('checked');
                                        // CLEAR INLINE STYLES
                                        label.style.borderColor = '';
                                        if (indicator) {
                                            indicator.style.backgroundColor = '';
                                            indicator.style.borderColor = '';
                                        }
                                    }

                                    // Use a timeout to allow the browser to apply styles before we log them
                                    setTimeout(() => {
                                        if (indicator) {
                                        }
                                    }, 0);

                                } else {
                                }
                            });

                            const selectedValue = e.target.value;
                            toggleSections(selectedValue);
                        }
                    });

                    // 按钮
                    const footer = $el("div", { style: { display: "flex", justifyContent: "flex-end", gap: "12px", paddingTop: "15px", borderTop: "1px solid var(--input-border-color)" } });

                    const cancelButton = $el("button.lywma-danbooru-dialog-button--secondary", {
                        textContent: t('cancel'),
                        onclick: () => dialog.remove()
                    });

                    const resetButton = $el("button.lywma-danbooru-dialog-button--secondary", {
                        textContent: t('reset'),
                        onclick: () => {
                            filterState = { startTime: null, endTime: null, startPage: null };
                            saveToLocalStorage('filterData', filterState);
                            filterWidget.value = JSON.stringify(filterState);
                            filterButton.classList.remove('active');
                            dialog.remove();
                            fetchAndRender(true);
                        }
                    });
                    const applyButton = $el("button.lywma-danbooru-dialog-button--primary", {
                        textContent: t('apply'),
                        onclick: () => {
                            const selectedType = radioGroup.querySelector('input[name="filter-type"]:checked').value;

                            if (selectedType === 'time') {
                                const startTime = startTimeInput.value;
                                const endTime = endTimeInput.value;
                                if (startTime && endTime && new Date(startTime) > new Date(endTime)) {
                                    showError("结束时间不能早于开始时间。");
                                    return;
                                }
                                filterState.startTime = startTime || null;
                                filterState.endTime = endTime || null;
                                filterState.startPage = null;
                            } else { // page
                                const startPage = parseInt(startPageInput.value, 10);
                                if (startPageInput.value && (isNaN(startPage) || startPage < 1)) {
                                    showError("起始页码必须是大于0的整数。");
                                    return;
                                }
                                filterState.startTime = null;
                                filterState.endTime = null;
                                filterState.startPage = isNaN(startPage) ? null : startPage;
                            }

                            saveToLocalStorage('filterData', filterState);
                            filterWidget.value = JSON.stringify(filterState);

                            if (filterState.startTime || filterState.endTime || filterState.startPage) {
                                filterButton.classList.add('active');
                            } else {
                                filterButton.classList.remove('active');
                            }

                            dialog.remove();
                            fetchAndRender(true);
                        }
                    });
                    footer.append(cancelButton, resetButton, applyButton);

                    content.append(title, body, footer);
                    dialog.append(content);
                    container.appendChild(dialog);

                    // Manually trigger change event to set initial visual state
                    const initialCheckedRadio = radioGroup.querySelector('input[type="radio"]:checked');
                    if (initialCheckedRadio) {
                        initialCheckedRadio.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                };

                // 黑名单功能
                let currentBlacklist = [];

                // 提示词过滤功能
                let currentFilterTags = [];
                let filterEnabled = true; // 默认开启过滤功能
                // 默认值就直接取 maStore 的记忆态：工具栏第一帧画出来就是
                // 上次的源和"全部内容"状态，不会先闪 Danbooru/隐藏再跳过去。
                const rememberedSourceSite = (() => {
                    const v = loadFromLocalStorage('sourceSite', null);
                    return VALID_SOURCES.includes(v) ? v : "danbooru";
                })();
                let uiSettings = {
                    autocomplete_enabled: true,
                    tooltip_enabled: true,
                    autocomplete_max_results: 20,
                    selected_categories: ["copyright", "character", "general"],
                    multi_select_enabled: false,
                    source_site: rememberedSourceSite,
                    gelbooru_display_all_site_content: Boolean(loadFromLocalStorage('gelbooruDisplayAllSiteContent', false)),
                    formatting: {
                        escapeBrackets: true,
                        replaceUnderscores: true,
                    }
                };

                const loadUiSettings = async () => {
                    try {
                        const response = await maFetch('/malora_gallery/ui_settings');
                        const data = await response.json();
                        if (data.success) {
                            uiSettings = {
                                autocomplete_enabled: data.settings.autocomplete_enabled,
                                tooltip_enabled: data.settings.tooltip_enabled,
                                autocomplete_max_results: data.settings.autocomplete_max_results || 20,
                                selected_categories: data.settings.selected_categories || ["copyright", "character", "general"],
                                multi_select_enabled: data.settings.multi_select_enabled || false,
                                source_site: (() => {
                                    // 本地记忆态优先，避免异步设置回来后把工具栏翻一遍
                                    const v = loadFromLocalStorage('sourceSite', null);
                                    if (VALID_SOURCES.includes(v)) return v;
                                    return VALID_SOURCES.includes(data.settings.source_site) ? data.settings.source_site : "danbooru";
                                })(),
                                gelbooru_display_all_site_content: (() => {
                                    const v = loadFromLocalStorage('gelbooruDisplayAllSiteContent', null);
                                    if (typeof v === "boolean") return v;
                                    return data.settings.gelbooru_display_all_site_content || false;
                                })(),
                                prewarm_count: (() => {
                                    const v = loadFromLocalStorage('prewarm_count', null);
                                    if (v !== null && !isNaN(Number(v))) return Number(v);
                                    return data.settings.prewarm_count !== undefined ? data.settings.prewarm_count : 24;
                                })(),
                                image_concurrency: (() => {
                                    const v = loadFromLocalStorage('image_concurrency', null);
                                    if (v !== null && !isNaN(Number(v))) return Number(v);
                                    return data.settings.image_concurrency !== undefined ? data.settings.image_concurrency : 16;
                                })(),
                                thumb_width: (() => {
                                    const v = loadFromLocalStorage('thumb_width', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 96), 512);
                                    return data.settings.thumb_width !== undefined ? data.settings.thumb_width : 200;
                                })(),
                                cache_history_count: (() => {
                                    const v = loadFromLocalStorage('cache_history_count', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 10), 5000);
                                    return data.settings.cache_history_count !== undefined ? data.settings.cache_history_count : 100;
                                })(),
                                cache_workflow_count: (() => {
                                    const v = loadFromLocalStorage('cache_workflow_count', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 20), 20000);
                                    return data.settings.cache_workflow_count !== undefined ? data.settings.cache_workflow_count : 500;
                                })(),
                                cache_favorites_count: (() => {
                                    const v = loadFromLocalStorage('cache_favorites_count', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 20), 20000);
                                    return data.settings.cache_favorites_count !== undefined ? data.settings.cache_favorites_count : 500;
                                })(),
                                cache_card_count: (() => {
                                    const v = loadFromLocalStorage('cache_card_count', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 20), 20000);
                                    return data.settings.cache_card_count !== undefined ? data.settings.cache_card_count : 2000;
                                })(),
                                thumb_cache_site_count: (() => {
                                    const v = loadFromLocalStorage('thumb_cache_site_count', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 100), 20000);
                                    return data.settings.thumb_cache_site_count !== undefined ? data.settings.thumb_cache_site_count : 1500;
                                })(),
                                thumb_cache_max_mb: (() => {
                                    const v = loadFromLocalStorage('thumb_cache_max_mb', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 50), 5000);
                                    return data.settings.thumb_cache_max_mb !== undefined ? data.settings.thumb_cache_max_mb : 500;
                                })(),
                                thumb_cache_ttl_hours: (() => {
                                    const v = loadFromLocalStorage('thumb_cache_ttl_hours', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 1), 720);
                                    return data.settings.thumb_cache_ttl_hours !== undefined ? data.settings.thumb_cache_ttl_hours : 24;
                                })(),
                                big_cache_site_count: (() => {
                                    const v = loadFromLocalStorage('big_cache_site_count', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 10), 20000);
                                    return data.settings.big_cache_site_count !== undefined ? data.settings.big_cache_site_count : 200;
                                })(),
                                big_cache_max_mb: (() => {
                                    const v = loadFromLocalStorage('big_cache_max_mb', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 50), 5000);
                                    return data.settings.big_cache_max_mb !== undefined ? data.settings.big_cache_max_mb : 500;
                                })(),
                                big_cache_ttl_hours: (() => {
                                    const v = loadFromLocalStorage('big_cache_ttl_hours', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 1), 720);
                                    return data.settings.big_cache_ttl_hours !== undefined ? data.settings.big_cache_ttl_hours : 72;
                                })(),
                                browser_mem_blob_max: (() => {
                                    const v = loadFromLocalStorage('browser_mem_blob_max', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 100), 10000);
                                    return data.settings.browser_mem_blob_max !== undefined ? data.settings.browser_mem_blob_max : 1500;
                                })(),
                                browser_image_cache_ttl_hours: (() => {
                                    const v = loadFromLocalStorage('browser_image_cache_ttl_hours', null);
                                    if (v !== null && !isNaN(Number(v))) return Math.min(Math.max(Number(v), 1), 720);
                                    return data.settings.browser_image_cache_ttl_hours !== undefined ? data.settings.browser_image_cache_ttl_hours : 24;
                                })(),
                                lookahead_cards: (() => {
                                    const v = loadFromLocalStorage('lookahead_cards', null);
                                    if (v !== null && !isNaN(Number(v))) return Number(v);
                                    return 10;
                                })(),
                                gate_margin: (() => {
                                    const v = loadFromLocalStorage('gate_margin', null);
                                    if (v !== null && !isNaN(Number(v))) return Number(v);
                                    return SG_DEFAULT_MARGIN;
                                })(),
                                gate_trigger_mode: loadFromLocalStorage('gate_trigger_mode', 'distance') || 'distance',
                                count_trigger_at: (() => {
                                    const v = loadFromLocalStorage('count_trigger_at', null);
                                    if (v !== null && !isNaN(Number(v))) return Number(v);
                                    return SG_DEFAULT_COUNT_AT;
                                })(),
                                formatting: data.settings.formatting || { escapeBrackets: true, replaceUnderscores: true }
                            };
                        }
                    } catch (e) {
                        logger.warn("加载UI设置失败:", e);
                    }
                };

                const saveUiSettings = async (settings) => {
                    try {
                        const response = await maFetch('/malora_gallery/ui_settings', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(settings)
                        });
                        const data = await response.json();
                        return data.success;
                    } catch (e) {
                        logger.warn("保存UI设置失败:", e);
                        return false;
                    }
                };

                const loadBlacklist = async () => {
                    try {
                        const response = await maFetch('/malora_gallery/blacklist');
                        const data = await response.json();
                        currentBlacklist = data.blacklist || [];
                    } catch (e) {
                        logger.warn("加载黑名单失败:", e);
                        currentBlacklist = [];
                    }
                };

                const saveBlacklist = async (blacklistItems) => {
                    try {
                        const response = await maFetch('/malora_gallery/blacklist', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                            },
                            body: JSON.stringify({ blacklist: blacklistItems })
                        });
                        const data = await response.json();
                        return data.success;
                    } catch (e) {
                        logger.warn("保存黑名单失败:", e);
                        return false;
                    }
                };

                const loadFilterTags = async () => {
                    try {
                        const response = await maFetch('/malora_gallery/filter_tags');
                        const data = await response.json();
                        currentFilterTags = data.filter_tags || [];
                        filterEnabled = data.filter_enabled !== undefined ? data.filter_enabled : true;
                    } catch (e) {
                        logger.warn("加载提示词过滤设置失败:", e);
                        currentFilterTags = [];
                        filterEnabled = true; // 默认开启
                    }
                };

                const saveFilterTags = async (filterTags, enabled) => {
                    try {
                        const response = await maFetch('/malora_gallery/filter_tags', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                            },
                            body: JSON.stringify({ filter_tags: filterTags, filter_enabled: enabled })
                        });
                        const data = await response.json();
                        return data.success;
                    } catch (e) {
                        logger.warn("保存提示词过滤设置失败:", e);
                        return false;
                    }
                };


                // 文件类型过滤函数 - 只允许静态图像
                const isValidImageType = (post) => {
                    // 允许的静态图像文件扩展名
                    const allowedImageExtensions = ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tiff', 'tif'];

                    if (post.source_site === "gelbooru" && post._gelbooru_preview_only) {
                        return true;
                    }

                    // 检查文件扩展名
                    if (post.file_ext) {
                        const fileExt = post.file_ext.toLowerCase();
                        return allowedImageExtensions.includes(fileExt);
                    }

                    // 如果没有file_ext字段，尝试从file_url中提取扩展名
                    if (post.file_url) {
                        const url = post.file_url.toLowerCase();
                        const extMatch = url.match(/\.([^.?#]+)(?:\?|#|$)/);
                        if (extMatch) {
                            const fileExt = extMatch[1];
                            return allowedImageExtensions.includes(fileExt);
                        }
                    }

                    // 如果无法确定文件类型，默认拒绝
                    return false;
                };

                // 本地黑名单过滤函数
                const isPostBlacklisted = (post) => {
                    if (!currentBlacklist || currentBlacklist.length === 0) {
                        return false;
                    }

                    // 获取帖子的所有标签
                    const allTags = [];
                    if (post.tag_string) allTags.push(...post.tag_string.split(' '));
                    if (post.tag_string_artist) allTags.push(...post.tag_string_artist.split(' '));
                    if (post.tag_string_copyright) allTags.push(...post.tag_string_copyright.split(' '));
                    if (post.tag_string_character) allTags.push(...post.tag_string_character.split(' '));
                    if (post.tag_string_general) allTags.push(...post.tag_string_general.split(' '));
                    if (post.tag_string_meta) allTags.push(...post.tag_string_meta.split(' '));

                    // 检查是否包含黑名单中的任何标签
                    for (const blacklistTag of currentBlacklist) {
                        const normalizedBlacklistTag = blacklistTag.trim().toLowerCase();
                        if (normalizedBlacklistTag && allTags.some(tag => tag.toLowerCase() === normalizedBlacklistTag)) {
                            return true;
                        }
                    }
                    return false;
                };

                // 综合过滤函数 - 检查文件类型和黑名单
                const isPostFiltered = (post) => {
                    // 首先检查是否为有效的图像类型
                    if (!isValidImageType(post)) {
                        return true; // 如果不是有效图像类型，则过滤掉
                    }

                    // 然后检查黑名单
                    return isPostBlacklisted(post);
                };

                // 获取单个帖子的原始数据
                const fetchOriginalPost = async (postId, source = uiSettings.source_site || "danbooru") => {
                    try {
                        const params = new URLSearchParams({
                            source,
                            "search[tags]": `id:${postId}`,
                            limit: "1",
                            page: "1",
                        });
                        params.set("gelbooru_display_all_site_content", uiSettings.gelbooru_display_all_site_content ? "1" : "0");
                        if (source === "gelbooru") {
                            params.set("force_public_detail", "1");
                        }
                        const response = await maFetch(`/malora_gallery/posts?${params}`);
                        const contentType = response.headers.get("content-type") || "unknown";
                        let data;
                        try {
                            data = await response.json();
                        } catch (error) {
                            logger.error(
                                `[fetchOriginalPost] 详情接口返回的不是合法 JSON source=${source} postId=${postId} `
                                + `status=${response.status} contentType=${contentType}: ${error?.message || error}`
                            );
                            return null;
                        }

                        if (!response.ok) {
                            logger.error(
                                `[fetchOriginalPost] 详情接口请求失败 source=${source} postId=${postId} `
                                + `status=${response.status} statusText=${response.statusText || "unknown"}`
                            );
                            return null;
                        }

                        if (!Array.isArray(data) || data.length === 0) {
                            logger.error(
                                `[fetchOriginalPost] 详情接口未返回图片 source=${source} postId=${postId} `
                                + `status=${response.status} responseType=${Array.isArray(data) ? "empty_array" : typeof data}`
                            );
                            return null;
                        }

                        return data[0];
                    } catch (error) {
                        logger.error(
                            `[fetchOriginalPost] 详情请求异常 source=${source} postId=${postId}: `
                            + `${error?.message || error}`
                        );
                        return null;
                    }
                };

                // 反向转换函数：将显示格式的标签转换回Danbooru API格式
                const splitTagString = (value) => String(value || "").split(/\s+/).map(tag => tag.trim()).filter(Boolean);

                const hasCategorizedTags = (postData) => Boolean(
                    postData?._tag_categories_complete ||
                    postData?.tag_string_artist ||
                    postData?.tag_string_copyright ||
                    postData?.tag_string_character ||
                    postData?.tag_string_meta
                );

                const hasExactCategorizedTags = (postData) => Boolean(
                    postData?._tag_categories_exact
                );

                const isUsableOriginalUrl = (postData, url) => Boolean(
                    url &&
                    !postData?._gelbooru_preview_only &&
                    !(postData?.source_site === "gelbooru" && postData?.preview_file_url && url === postData.preview_file_url)
                );

                const hydrationRequirementsMet = (postData, { requireTags, requireMedia, requireExactTags }) => {
                    const tagsReady = !requireTags || (
                        hasCategorizedTags(postData) && (!requireExactTags || hasExactCategorizedTags(postData))
                    );
                    const mediaReady = !requireMedia || isUsableOriginalUrl(postData, postData?.file_url);
                    return tagsReady && mediaReady;
                };

                const queueHydrationRequirements = Object.freeze({
                    requireTags: true,
                    requireMedia: true,
                    requireExactTags: true,
                });

                const hydrateGelbooruPost = async (postData, requirements = {}) => {
                    const normalizedRequirements = {
                        requireTags: requirements.requireTags !== false,
                        requireMedia: requirements.requireMedia !== false,
                        requireExactTags: Boolean(requirements.requireExactTags),
                    };
                    if (!postData || postData.source_site !== "gelbooru" || hydrationRequirementsMet(postData, normalizedRequirements)) {
                        if (postData) logger.debug(`[hydrateGelbooruPost] 跳过: id=${postData.id} tags=${hasCategorizedTags(postData)} exact=${hasExactCategorizedTags(postData)} media=${isUsableOriginalUrl(postData, postData?.file_url)}`);
                        return postData;
                    }

                    const cachedPost = originalPostCache[postData.id];
                    if (cachedPost && hydrationRequirementsMet(cachedPost, normalizedRequirements)) {
                        logger.debug(`[hydrateGelbooruPost] 缓存命中: id=${postData.id}`);
                        return originalPostCache[postData.id];
                    }

                    const source = postData.source_site || "gelbooru";
                    const hydrationKey = `${source}:${postData.id}`;
                    const pendingRequest = postHydrationRequests.get(hydrationKey);
                    if (pendingRequest) return pendingRequest;

                    logger.info(`[hydrateGelbooruPost] 需要hydrate: id=${postData.id}`);
                    const hydrationRequest = (async () => {
                        const hydratedPost = await fetchOriginalPost(postData.id, source);
                        if (!hydratedPost) return postData;

                        const mergedPost = { ...postData, ...hydratedPost, _gelbooru_hydrated: true };
                        if ((uiSettings.source_site || "danbooru") === source) {
                            const postIndex = posts.findIndex(p => p.id == postData.id);
                            if (postIndex !== -1) posts[postIndex] = mergedPost;
                            originalPostCache[postData.id] = JSON.parse(JSON.stringify(mergedPost));
                        }
                        return mergedPost;
                    })().finally(() => postHydrationRequests.delete(hydrationKey));

                    postHydrationRequests.set(hydrationKey, hydrationRequest);
                    return hydrationRequest;
                };

                const hydrateGelbooruTooltipPost = (postData) => hydrateGelbooruPost(postData, {
                    requireTags: true,
                    requireMedia: false,
                    requireExactTags: false,
                });
                const hydrateGelbooruEditPost = async (postData) => {
                    if (!postData || postData.source_site !== "gelbooru" || temporaryTagEdits[postData.id]) {
                        return temporaryTagEdits[postData?.id] || postData;
                    }

                    const latestPost = posts.find(p => p.id == postData.id) || originalPostCache[postData.id] || postData;
                    return await hydrateGelbooruPost(latestPost, {
                        requireTags: true,
                        requireMedia: false,
                        requireExactTags: true,
                    });
                };

                const GELBOORU_PREFETCH_QUEUE_LIMIT = 16;
                const GELBOORU_PREFETCH_DELAY_MS = 120;

                const cancelGelbooruPrefetch = () => {
                    gelbooruPrefetchGeneration++;
                    gelbooruPrefetchQueue.length = 0;
                    gelbooruPrefetchQueuedIds.clear();
                    gelbooruPrefetchObserver?.disconnect();
                };

                const runGelbooruPrefetch = async () => {
                    if (gelbooruPrefetchActive > 0 || gelbooruPrefetchQueue.length === 0) return;
                    const item = gelbooruPrefetchQueue.shift();
                    if (!item) return;
                    gelbooruPrefetchActive++;
                    try {
                        await new Promise(resolve => setTimeout(resolve, GELBOORU_PREFETCH_DELAY_MS));
                        if (item.generation !== gelbooruPrefetchGeneration || document.hidden) return;
                        await hydrateGelbooruPost(item.post, {
                            requireTags: true,
                            requireMedia: true,
                            requireExactTags: true,
                        });
                    } catch (error) {
                        logger.debug(`[gelbooruPrefetch] 跳过 id=${item.post?.id}: ${error?.message || error}`);
                    } finally {
                        gelbooruPrefetchQueuedIds.delete(String(item.post?.id));
                        gelbooruPrefetchActive--;
                        if (item.generation === gelbooruPrefetchGeneration) {
                            void runGelbooruPrefetch();
                        }
                    }
                };

                const enqueueGelbooruPrefetch = (postData) => {
                    if (!postData || postData.source_site !== "gelbooru" || document.hidden) return;
                    if (navigator.connection?.saveData) return;
                    const requirements = { requireTags: true, requireMedia: true, requireExactTags: true };
                    if (hydrationRequirementsMet(postData, requirements)) return;
                    const postId = String(postData.id);
                    if (gelbooruPrefetchQueuedIds.has(postId)) return;
                    if (gelbooruPrefetchQueue.length + gelbooruPrefetchActive >= GELBOORU_PREFETCH_QUEUE_LIMIT) return;
                    gelbooruPrefetchQueuedIds.add(postId);
                    gelbooruPrefetchQueue.push({
                        post: postData,
                        generation: gelbooruPrefetchGeneration,
                    });
                    void runGelbooruPrefetch();
                };

                const observeGelbooruPrefetch = (element, postData) => {
                    if (!element || postData?.source_site !== "gelbooru" || typeof IntersectionObserver === "undefined") return;
                    if (!gelbooruPrefetchObserver) {
                        gelbooruPrefetchObserver = new IntersectionObserver((entries) => {
                            entries.forEach((entry) => {
                                if (!entry.isIntersecting) return;
                                gelbooruPrefetchObserver.unobserve(entry.target);
                                enqueueGelbooruPrefetch(gelbooruPrefetchPosts.get(entry.target));
                            });
                        }, { root: imageGrid, rootMargin: "600px 0px", threshold: 0.01 });
                    }
                    gelbooruPrefetchPosts.set(element, postData);
                    gelbooruPrefetchObserver.observe(element);
                };

                const getBestImageUrl = (postData, allowPreviewFallback = true) => {
                    if (!postData) return "";
                    if (isUsableOriginalUrl(postData, postData.file_url)) return postData.file_url;
                    if (isUsableOriginalUrl(postData, postData.large_file_url)) return postData.large_file_url;
                    return allowPreviewFallback ? (postData.preview_file_url || "") : "";
                };

                const getPostWithOriginalMedia = (postData) => {
                    const basePost = temporaryTagEdits[postData.id] || postData;
                    // Callers that require original media hydrate first; this
                    // helper only resolves temporary edits synchronously.
                    return basePost;
                };

                // Build a minimal post object from a saved selection when live
                // hydration fails, so queueing can still carry image + prompt.
                const hydrationFallbackSeed = (selection) => {
                    const seedUrl = selection?.image_url || "";
                    return {
                        id: selection?.post_id,
                        source_site: selection?.source_site || "gelbooru",
                        file_url: seedUrl,
                        large_file_url: seedUrl,
                        preview_file_url: seedUrl,
                        image_url: seedUrl,
                        tag_string: typeof selection?.prompt === "string" ? selection.prompt.replace(/\s*,\s*/g, " ") : "",
                    };
                };

                const proxiedMediaUrl = (url) => `/malora_gallery/image_proxy?url=${encodeURIComponent(url)}`;
                /* C站 CDN 的显示地址通常带 /width=xxx/ 缩放段：下载原图时统一改成 /original=true/ */
                const civitaiOriginalUrl = (url) => {
                    const s = String(url || "").trim();
                    if (!s) return "";
                    try {
                        const u = new URL(s);
                        if (!/(^|\.)civitai\.(com|red)$/i.test(u.hostname)) return s;
                        let done = false;
                        const parts = u.pathname.split("/").map((seg) => {
                            if (!/(?:^|,)(?:width|height|original|fit|quality)=/i.test(seg)) return seg;
                            if (done) return null;
                            done = true;
                            return "original=true";
                        }).filter((x) => x !== null);
                        u.pathname = parts.join("/");
                        return u.toString();
                    } catch (e) {
                        return s.replace(/\/(?:width|height)=\d+[^/]*\//i, "/original=true/");
                    }
                };
                /* 下载原图专用：按站源取官方原图地址（不走预览/采样/缩略图） */
                const getOriginalDownloadUrl = (postData) => {
                    if (!postData) return "";
                    const site = postData.source_site || "gelbooru";
                    if (site === "civitai") {
                        const raw = postData._civItem?.url || postData.file_url || postData.image_url || "";
                        return civitaiOriginalUrl(raw);
                    }
                    if (site === "pixiv") {
                        const idx = Math.max(0, Number(postData._pixivPageIndex) || 0);
                        const origs = Array.isArray(postData.original_urls) ? postData.original_urls.filter(u => typeof u === "string" && /^https?:/i.test(u)) : [];
                        const fromDetail = postData._pixivDetail?.images?.[idx]?.original_url || postData._pixivDetail?.images?.[0]?.original_url || "";
                        const fileU = String(postData.file_url || postData.large_file_url || "");
                        const isAssetThumb = /ai-img\.win/i.test(fileU);
                        return (!isAssetThumb && fileU) || origs[idx] || origs[0] || fromDetail || fileU || "";
                    }
                    // D/G：file_url 是官方原图；large_file_url 只是采样图，只在没有 file_url 时兜底
                    if (isUsableOriginalUrl(postData, postData.file_url)) return postData.file_url;
                    return postData.file_url || postData.large_file_url || "";
                };

                const getImageExtension = (postData, imageUrl) => {
                    if (postData?.file_ext) return postData.file_ext;
                    const match = String(imageUrl || "").toLowerCase().match(/\.([a-z0-9]+)(?:[?#]|$)/);
                    return match ? match[1] : "jpg";
                };

                const getSelectedPromptCategories = () => {
                    const selected = Array.from(categoryDropdown.querySelectorAll("input:checked"))
                        .map(i => i.name)
                        .filter(name => TAG_CATEGORY_ORDER.includes(name));
                    return selected.length > 0 ? selected : [...TAG_CATEGORY_ORDER];
                };

                const buildCategorizedTagLists = (postData) => {
                    const categorizedTags = Object.fromEntries(TAG_CATEGORY_ORDER.map(category => [category, []]));
                    const seen = new Set();

                    const addTag = (category, tag) => {
                        const cleanTag = String(tag || "").trim();
                        if (!cleanTag || seen.has(cleanTag)) return;
                        categorizedTags[category].push(cleanTag);
                        seen.add(cleanTag);
                    };

                    TAG_CATEGORY_ORDER.forEach(category => {
                        splitTagString(postData?.[`tag_string_${category}`]).forEach(tag => addTag(category, tag));
                    });

                    if (Object.values(categorizedTags).every(tags => tags.length === 0)) {
                        splitTagString(postData?.tag_string).forEach(tag => addTag("general", tag));
                    }

                    return categorizedTags;
                };

                const normalizeTagForFilter = (tag) => String(tag || "")
                    .trim()
                    .toLowerCase()
                    .replace(/\\([()])/g, '$1')
                    .replace(/[,\s]+/g, '_')
                    .replace(/^_+|_+$/g, '');

                const getFilterTagSet = () => {
                    if (!filterEnabled || currentFilterTags.length === 0) {
                        return null;
                    }
                    return new Set(currentFilterTags.map(normalizeTagForFilter).filter(Boolean));
                };

                const shouldKeepPromptTag = (tag, filterTagSet) => {
                    if (!filterTagSet) return true;
                    return !filterTagSet.has(normalizeTagForFilter(tag));
                };

                const formatPromptTag = (tag) => {
                    const escapeBrackets = formattingDropdown.querySelector('[name="escapeBrackets"]')?.checked ?? true;
                    const replaceUnderscores = formattingDropdown.querySelector('[name="replaceUnderscores"]')?.checked ?? true;
                    let processedTag = String(tag || "").trim();
                    if (!processedTag) return "";
                    if (replaceUnderscores) {
                        processedTag = processedTag.replace(/_/g, ' ');
                    }
                    if (escapeBrackets) {
                        processedTag = processedTag.replaceAll('(', '\\(').replaceAll(')', '\\)');
                    }
                    return processedTag;
                };

                const convertTagsToApiFormat = (tagsString) => {
                    if (!tagsString) return "";

                    // 只按逗号分割标签，保持空格作为标签名称的一部分
                    const tags = tagsString.split(',').filter(tag => tag.trim() !== '');

                    return tags.map(tag => {
                        let convertedTag = tag.trim();

                        // 1. 反转义括号：\( -> (, \) -> )
                        convertedTag = convertedTag.replace(/\\([()])/g, '$1');

                        // 2. 空格转换为下划线（如果包含空格且不是特殊tag）
                        // 特殊tag通常以冒号开头（如 order:rank, ordfav:username）
                        if (!convertedTag.includes(':')) {
                            convertedTag = convertedTag.replace(/\s+/g, '_');
                        }

                        return convertedTag;
                    }).join(' ');
                };

                let currentTags = ""; // 追踪当前搜索条件，用于决定是否重置游标（搜索条件变化时清空 lastPostId）

                /* ===== Civitai 站源适配 =====
                   C站作为第三个站源接入本画廊：调用 C站后端已有的 /malora_civitai/images
                   接口（带系统代理、NSFW 三档、游标分页），把返回的 item 归一成本画廊统一的 post
                   结构，之后完全复用 D站的去重/过滤/渲染/分页/输出链路。原始 item 挂到 _civItem，
                   供「C站专属按钮」与节点输出使用。 */
                /* ===== ComfyUI 工作流提示词提取（C站 / P站共用） =====
                   部分 C站图片只有 meta.comfy 没有 meta.prompt；P站详情 ai_json 是 UI 工作流
                   （含 Subgraph 实例节点的 widgets_values_named）。取正向正文口径与 MA-Loader 一致：
                   采样器 positive 链优先，支持 Switch / PreviewAny / StringConcatenate（过滤 LLM 系统指令），
                   链上取不到再兜底最长可用文本；负向提示词 / 模型文件名 / JSON 载荷一律跳过。 */
                function sgLooksLikeLlmInstruction(text) {
                    const s = String(text || "").trim();
                    if (!s || s.length < 80) return false;
                    const head = s.slice(0, 1200);
                    if (/^(?:you are|you're)\s+(?:an?\s+)?(?:expert|helpful|professional|creative|senior|ai|assistant|prompt)/i.test(head)) return true;
                    if (/(?:expert\s+)?prompt engineer|text-to-image models?|image[- ]generation prompt|expand the user'?s prompt|follow these rules strictly|think step by step about the request/i.test(head)) return true;
                    if (/^(?:system|system prompt|instructions?)\s*:/i.test(head)) return true;
                    if (/\b(?:do not add new objects|follow these rules|output a single expanded prompt|faithfulness first|practical t2i structure)\b/i.test(head)) return true;
                    return false;
                }
                function sgLooksLikeNegativePrompt(text) {
                    const low = String(text || "").toLowerCase();
                    const hints = ["worst quality", "low quality", "lowres", "bad anatomy", "bad hands",
                        "bad proportions", "ugly", "blurry", "watermark", "negative prompt",
                        "worstquality", "lowquality", "signature", "extra digits", "missing fingers"];
                    return low.length < 1200 && hints.some((h) => low.includes(h));
                }
                function sgLooksLikePayload(text) {
                    const s = String(text || "").trim();
                    if (!s) return true;
                    if (/^[[{]/.test(s)) return true;
                    if (/^\s*<lora:/i.test(s)) return true;
                    if (/\.(?:safetensors|ckpt|pt|pth|bin|gguf|onnx)\b/i.test(s)) return true;
                    /* 图片文件名（如 ComfyUI 放大工作流留下的 `ComfyUI temp kevjk 00001 .png`）不是提示词 */
                    if (s.length <= 240 && !/[\r\n]/.test(s) && /[^\s\\/:*?"<>|][^\r\n]*\.(?:png|jpe?g|webp|gif|bmp|tiff?)\s*$/i.test(s)) return true;
                    if (/^(?:https?:\/\/|[A-Za-z]:[\\/]|\/)/.test(s)) return true;
                    return false;
                }
                function sgParseMaybeJson(value) {
                    if (value && typeof value === "object") return value;
                    if (typeof value !== "string") return null;
                    const s = value.trim();
                    if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
                    try { return JSON.parse(s); } catch (e) { return null; }
                }
                function sgApiPromptLinkId(value) {
                    if (Array.isArray(value) && value.length >= 1 && (typeof value[0] === "string" || typeof value[0] === "number")) return String(value[0]);
                    return null;
                }
                function sgApiPromptBool(api, value, seen, depth) {
                    if (depth > 12) return null;
                    if (typeof value === "boolean") return value;
                    if (typeof value === "string") {
                        const s = value.trim().toLowerCase();
                        if (s === "true" || s === "false") return s === "true";
                        return null;
                    }
                    const lid = sgApiPromptLinkId(value);
                    if (!lid || !api[lid]) return null;
                    seen = seen || {};
                    if (seen[lid]) return null;
                    seen[lid] = 1;
                    const nd = api[lid];
                    const ins = (nd && typeof nd === "object" && nd.inputs && typeof nd.inputs === "object") ? nd.inputs : {};
                    for (const k of ["value", "boolean", "bool", "switch"]) {
                        if (k in ins) {
                            const r = sgApiPromptBool(api, ins[k], seen, depth + 1);
                            if (r !== null && r !== undefined) return r;
                        }
                    }
                    for (const k of Object.keys(ins)) {
                        if (typeof ins[k] === "boolean") return ins[k];
                    }
                    return null;
                }
                function sgApiPromptText(api, nodeId, seen, depth) {
                    if (!nodeId || depth > 16) return "";
                    seen = seen || {};
                    nodeId = String(nodeId);
                    if (seen[nodeId]) return "";
                    seen[nodeId] = 1;
                    const nd = api[nodeId];
                    if (!nd || typeof nd !== "object") return "";
                    const ct = String(nd.class_type || "");
                    const ins = (nd.inputs && typeof nd.inputs === "object") ? nd.inputs : {};
                    if (/ConditioningZeroOut/i.test(ct)) return "";
                    if (/StringConcatenate/i.test(ct)) {
                        const side = (v) => {
                            if (typeof v === "string") return v;
                            const lid = sgApiPromptLinkId(v);
                            return lid ? sgApiPromptText(api, lid, seen, depth + 1) : "";
                        };
                        const parts = [side(ins.string_a), side(ins.string_b)].filter((s) => typeof s === "string" && s.trim());
                        if (!parts.length) return "";
                        const delim = typeof ins.delimiter === "string" ? ins.delimiter : "";
                        const kept = parts.filter((p) => !sgLooksLikeLlmInstruction(p));
                        return (kept.length ? kept : parts).join(delim);
                    }
                    if (/^ShowText/i.test(ct)) {
                        for (const k of ["text_0", "text"]) {
                            if (typeof ins[k] === "string" && ins[k].trim()) return ins[k].trim();
                        }
                    }
                    if (/Switch/i.test(ct) && ("on_true" in ins || "on_false" in ins)) {
                        const sw = sgApiPromptBool(api, ins.switch, null, 0);
                        const pick = sw === false ? ins.on_false : ins.on_true;
                        const lid = sgApiPromptLinkId(pick);
                        if (lid) {
                            const r = sgApiPromptText(api, lid, seen, depth + 1);
                            if (r) return r;
                        }
                        if (sw === null || sw === undefined) {
                            for (const alt of [ins.on_false, ins.on_true]) {
                                const lid2 = sgApiPromptLinkId(alt);
                                if (lid2) {
                                    const r = sgApiPromptText(api, lid2, seen, depth + 1);
                                    if (r) return r;
                                }
                            }
                        }
                        return "";
                    }
                    const PLAIN = ["k2ed_提示词", "k2ed_prompt", "base_prompt", "positive", "text", "text_g",
                        "text_l", "prompt_text", "positive_text", "value", "string", "prompt"];
                    for (const k of PLAIN) {
                        const v = ins[k];
                        if (typeof v === "string" && v.trim()) {
                            const s = v.trim();
                            if (sgLooksLikePayload(s) || sgLooksLikeLlmInstruction(s)) continue;
                            return s;
                        }
                    }
                    const linkKeys = Object.keys(ins).filter((k) => sgApiPromptLinkId(ins[k]));
                    linkKeys.sort((a, b) => ((/text|prompt|cond|string/i.test(b) ? 1 : 0) - (/text|prompt|cond|string/i.test(a) ? 1 : 0)));
                    for (const k of linkKeys) {
                        const r = sgApiPromptText(api, sgApiPromptLinkId(ins[k]), seen, depth + 1);
                        if (r) return r;
                    }
                    return "";
                }
                function sgPickComfyPrompt(candidates) {
                    const good = [];
                    const seen = new Set();
                    for (const c of candidates || []) {
                        if (typeof c !== "string") continue;
                        const s = c.trim();
                        if (s.length < 2 || seen.has(s)) continue;
                        if (sgLooksLikePayload(s) || sgLooksLikeNegativePrompt(s) || sgLooksLikeLlmInstruction(s)) continue;
                        seen.add(s);
                        good.push(s);
                    }
                    if (!good.length) return "";
                    return good.reduce((a, b) => (b.length > a.length ? b : a), "");
                }
                function sgWorkflowPromptFromApi(api) {
                    if (!api || typeof api !== "object" || Array.isArray(api)) return "";
                    const candidates = [];
                    for (const nid of Object.keys(api)) {
                        const nd = api[nid];
                        if (!nd || typeof nd !== "object") continue;
                        const ct = String(nd.class_type || "");
                        const ins = (nd.inputs && typeof nd.inputs === "object") ? nd.inputs : {};
                        if (/^ShowText/i.test(ct)) {
                            for (const k of ["text_0", "text"]) {
                                if (typeof ins[k] === "string" && ins[k].trim()) candidates.push(ins[k].trim());
                            }
                        }
                        const isSampler = /sampl/i.test(ct) || ("positive" in ins && sgApiPromptLinkId(ins.positive));
                        if (isSampler && sgApiPromptLinkId(ins.positive)) {
                            const t = sgApiPromptText(api, sgApiPromptLinkId(ins.positive), {}, 0);
                            if (t && t.trim()) candidates.push(t.trim());
                        }
                    }
                    const picked = sgPickComfyPrompt(candidates);
                    if (picked) return picked;
                    const fallback = [];
                    for (const nid of Object.keys(api)) {
                        const nd = api[nid];
                        if (!nd || typeof nd !== "object") continue;
                        const ins = (nd.inputs && typeof nd.inputs === "object") ? nd.inputs : {};
                        for (const k of Object.keys(ins)) {
                            if (typeof ins[k] === "string" && ins[k].trim().length >= 24) fallback.push(ins[k].trim());
                        }
                    }
                    return sgPickComfyPrompt(fallback);
                }
                function sgWorkflowPromptFromUi(wf) {
                    if (!wf || !Array.isArray(wf.nodes)) return "";
                    const order = ["text", "positive_prompt", "positivePrompt", "positive", "prompt",
                        "base_prompt", "prompt_text", "positive_text", "text_g", "text_l", "value", "string"];
                    const candidates = [];
                    const push = (val) => {
                        if (typeof val !== "string") return;
                        const s = val.trim();
                        if (s.length < 2 || s.length > 20000) return;
                        if (sgLooksLikePayload(s) || sgLooksLikeNegativePrompt(s) || sgLooksLikeLlmInstruction(s)) return;
                        candidates.push(s);
                    };
                    const scanNode = (n) => {
                        if (!n || typeof n !== "object") return;
                        if (n.mode === 2 || n.mode === 4) return;
                        const ntype = String(n.type || "");
                        if (/markdown|note/i.test(ntype)) return;
                        const named = n.widgets_values_named;
                        if (named && typeof named === "object" && !Array.isArray(named)) {
                            let found = false;
                            for (const k of order) {
                                if (typeof named[k] === "string" && named[k].trim()) {
                                    push(named[k]);
                                    found = true;
                                }
                            }
                            if (!found) {
                                for (const k of Object.keys(named)) {
                                    if (/neg|negative|text_\d+/i.test(k)) continue;
                                    const v = named[k];
                                    if (typeof v === "string" && v.trim()) push(v);
                                }
                            }
                            return;
                        }
                        const inputs = Array.isArray(n.inputs) ? n.inputs : [];
                        const textLinked = inputs.some((it) => it && typeof it.name === "string"
                            && /text|prompt|string/i.test(it.name)
                            && it.link !== null && it.link !== undefined && it.link !== "");
                        const wv = n.widgets_values;
                        const isTextNode = /cliptextencode|textencode|text.?encode|prompt|primitive.?string|string|text/i.test(ntype);
                        if (isTextNode && !textLinked) {
                            if (typeof wv === "string") push(wv);
                            else if (Array.isArray(wv)) {
                                for (const v of wv) if (typeof v === "string") push(v);
                            } else if (wv && typeof wv === "object") {
                                for (const k of order) if (typeof wv[k] === "string") push(wv[k]);
                            }
                        }
                        if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(ntype) && Array.isArray(wv)) {
                            for (const v of wv) if (typeof v === "string") push(v);
                        }
                    };
                    wf.nodes.forEach(scanNode);
                    if (!candidates.length && wf.definitions && Array.isArray(wf.definitions.subgraphs)) {
                        for (const sg of wf.definitions.subgraphs) {
                            if (sg && Array.isArray(sg.nodes)) sg.nodes.forEach(scanNode);
                        }
                    }
                    if (!candidates.length) return "";
                    return candidates.reduce((a, b) => (b.length > a.length ? b : a), "");
                }
                function sgPromptFromComfyData(data, depth) {
                    depth = depth || 0;
                    if (data === null || data === undefined || depth > 6) return "";
                    const d = sgParseMaybeJson(data);
                    if (d !== data) {
                        if (d === null) return "";
                        data = d;
                    }
                    if (Array.isArray(data)) {
                        for (const it of data) {
                            const r = sgPromptFromComfyData(it, depth + 1);
                            if (r) return r;
                        }
                        return "";
                    }
                    if (!data || typeof data !== "object") return "";
                    if (Array.isArray(data.nodes)) return sgWorkflowPromptFromUi(data);
                    const keys = Object.keys(data);
                    if (keys.length && keys.some((k) => data[k] && typeof data[k] === "object" && (data[k].class_type || data[k].inputs))
                        && data.prompt === undefined && data.workflow === undefined) {
                        const r = sgWorkflowPromptFromApi(data);
                        if (r) return r;
                    }
                    for (const k of ["prompt", "workflow", "comfy"]) {
                        if (data[k] !== undefined && data[k] !== null) {
                            const r = sgPromptFromComfyData(data[k], depth + 1);
                            if (r) return r;
                        }
                    }
                    return "";
                }
                function sgCivPromptFromItem(item) {
                    const m = (item && item.meta && typeof item.meta === "object") ? item.meta : null;
                    if (!m) return "";
                    const inner = (m.meta && typeof m.meta === "object") ? m.meta : null;
                    const direct = (typeof m.prompt === "string")
                        ? m.prompt.trim()
                        : ((inner && typeof inner.prompt === "string") ? inner.prompt.trim() : "");
                    if (direct) return direct;
                    const comfy = (inner && inner.comfy !== undefined) ? inner.comfy : m.comfy;
                    return comfy !== undefined && comfy !== null ? sgPromptFromComfyData(comfy, 0) : "";
                }

                let civCursorStack = [];          // 游标栈：前进 push，上一页 pop
                let civNextCursor = null;         // 下一页游标
                let civTotalPagesHint = 0;        // 收藏视图的数字总页数（普通视图为 0）
                let civFavoritesMode = false;     // C站「收藏夹」视图开关（对应 /malora_civitai/get_favorites_images）
                let pixivFavoritesMode = false;   // P站「收藏夹」视图开关（对应 /malora_gallery/pixiv/get_favorites_images）

                const normalizeCivitaiItem = (item, idx) => {
                    if (!item || (item.type !== "image" && item.type !== "video")) return null;
                    /* Civitai 列表返回的 meta 有两种形态：扁平 {...prompt} 或两层 { id, meta:{...} }。
                       两层时剥成内层并写回 item.meta，后续提示词 / 资源解析 / 详情都统一按扁平处理 */
                    let meta = item.meta || {};
                    if (meta && typeof meta === "object" && typeof meta.prompt !== "string" && meta.meta && typeof meta.meta === "object") {
                        const nestedMetaRaw = meta;
                        meta = Object.assign({}, meta.meta, { _civ_nested_meta: true });
                        item = Object.assign({}, item, { meta });
                    }
                    const prompt = (typeof meta.prompt === "string" && meta.prompt.trim())
                        ? meta.prompt.trim()
                        : sgCivPromptFromItem(item);
                    const url = item.url || "";
                    let thumb = item.thumbnail_url || url;
                    if (!item.thumbnail_url && url) {
                        try {
                            if (url.includes("/original=true/")) thumb = url.replace("/original=true/", "/width=320/");
                            else {
                                const u = new URL(url);
                                const parts = u.pathname.split("/");
                                const wi = parts.findIndex(p => p.startsWith("width="));
                                if (wi !== -1) { parts[wi] = "width=320"; u.pathname = parts.join("/"); thumb = u.toString(); }
                            }
                        } catch (e) { thumb = url; }
                    }
                    // browsingLevel → D站 rating 近似映射（供 NSFW 分级/打码判断）
                    const lvl = Number(item.browsingLevel || 0);
                    const rating = lvl >= 16 ? "explicit" : lvl >= 8 ? "questionable" : lvl >= 4 ? "sensitive" : "general";
                    return {
                        id: `civ_${item.id}`,
                        source_site: "civitai",
                        file_url: url,
                        large_file_url: url,
                        preview_file_url: thumb,
                        image_url: url,
                        image_width: item.width || 512,
                        image_height: item.height || 512,
                        md5: `civ${item.id}`,
                        rating,
                        tag_string: prompt.replace(/\s*,\s*/g, " ").trim(),
                        file_ext: item.type === "video" ? (item.video?.metadata?.format || "mp4") : "jpg",
                        media_type: item.type,
                        _civItem: item,
                        _civPrompt: prompt,
                    };
                };

                /* 请求 C站列表并归一。返回 { posts, nextCursor, totalPages }。
                   pageDelta>0 表示"跳页"：连续翻游标多次（Civitai 原生仅游标，近似实现）。 */
                const fetchCivitaiPosts = async (signal, pageDelta = 0) => {
                    // 全部读 C站专用控件（这些 const 定义在工具栏区，调用时已初始化）
                    const civNsfw = (typeof civNsfwSel !== "undefined" && civNsfwSel.value) || "safe";
                    const civSort = (typeof civSortSel !== "undefined" && civSortSel.value) || "Most Reactions";
                    const civPeriod = (typeof civPeriodSel !== "undefined" && civPeriodSel.value) || "AllTime";
                    const civBase = (typeof civBaseSel !== "undefined" && civBaseSel.value) || "";
                    const civTagId = (typeof civTagSel !== "undefined" && civTagSel.value) || "";
                    // C站文本搜索：走 Civitai 网站同款语义搜索（后端 /malora_civitai/images?search=...：
                    // tRPC semanticImageSearch.search + 按 imageId 补水 prompt），不是本地过滤。
                    // 收藏视图（本地收藏列表）不支持服务端搜索，仍用下面的提示词本地筛选兜底。
                    const civSearchRaw = (typeof civSearchInput !== "undefined" && civSearchInput.value.trim()) || "";
                    const civSearchTerms = civSearchRaw
                        ? civSearchRaw.toLowerCase().split(/[\s,，]+/).filter(Boolean)
                        : [];
                    const matchesCivSearch = (item) => {
                        if (!civSearchTerms.length) return true;
                        const txt = String((item && item.meta && item.meta.prompt) || "").toLowerCase();
                        return civSearchTerms.every(t => txt.includes(t));
                    };
                    // 作者框在 C站下作为 username
                    let civUsername = "";
                    if (typeof authorInput !== "undefined" && authorInput.value.trim()) {
                        const raw = authorInput.value.trim();
                        const m = /username:([A-Za-z0-9_]+)/.exec(raw) || /^([A-Za-z0-9_]+)$/.exec(raw);
                        civUsername = m ? m[1] : "";
                    }
                    // 工作流开关：只显示带可加载工作流的图（服务端筛选）
                    const civWorkflow = (typeof civWfBox !== "undefined" && civWfBox.checked) ? "1" : "";

                    let cursor = civNextCursor;
                    let totalPages = 0;
                    let lastItems = [];
                    const favMode = civFavoritesMode;
                    const buildParams = (cur) => {
                        if (favMode) {
                            // 收藏视图：数字分页（page），按 username 过滤可选
                            const p = new URLSearchParams({ limit: "60" });
                            p.set("page", String(cur ? (parseInt(cur, 10) || 1) : 1));
                            if (civUsername) p.set("username", civUsername);
                            return p;
                        }
                        const p = new URLSearchParams({
                            nsfw: civNsfw,
                            sort: civSort,
                            period: civPeriod,
                            limit: "60",
                        });
                        if (civBase) p.set("baseModels", civBase);
                        // 标签下拉是数字 ID → tags；文本搜索走后端 search（Civitai 语义搜索）
                        let effectiveTag = civTagId;
                        if (!effectiveTag && civSearchRaw && typeof CIV_TAGS !== "undefined") {
                            // 搜索词精确/近似命中标签下拉 → 直接用该标签 ID（相关性最好）
                            const kw = civSearchRaw.toLowerCase().replace(/[_，,]/g, " ").trim();
                            const hit = CIV_TAGS.find(([label]) => {
                                const l = label.toLowerCase().replace(/\s*[-–—]/g, " ").trim();
                                return l === kw || l.split(/[\s(]/)[0] === kw;
                            });
                            if (hit && hit[1]) effectiveTag = hit[1];
                        }
                        if (effectiveTag && /^\d+$/.test(effectiveTag)) p.set("tags", effectiveTag);
                        if (civSearchRaw) p.set("search", civSearchRaw);
                        if (civUsername) p.set("username", civUsername);
                        if (civWorkflow) p.set("workflow", civWorkflow);
                        if (cur) p.set("cursor", cur);
                        return p;
                    };
                    const buildUrl = (p) => favMode
                        ? `/malora_civitai/get_favorites_images?${p}`
                        : `/malora_civitai/images?${p}`;
                    const fetchOnce = async (cur) => {
                        const resp = await maFetch(buildUrl(buildParams(cur)), { signal });
                        const text = await resp.text();
                        // 被新请求 abort 时必须抛出，交给外层 catch 的 AbortError 分支丢弃本次结果，
                        // 绝不能吞成 {} 继续渲染空列表（快速连改筛选会触发这个竞态）。
                        if (signal && signal.aborted) {
                            const e = new Error("aborted"); e.name = "AbortError"; throw e;
                        }
                        try { return JSON.parse(text); } catch (e) { return {}; }
                    };
                    // 跳页近似：连续翻 cursor/page 多次，最终一批作为结果
                    // 搜索模式下 pageDelta 恒为 0：后端已支持 cursor 续翻（游标内含 mvid），
                    // 一次请求即一页，避免重复请求同一页。
                    const effectiveDelta = (civSearchRaw && !favMode) ? 0 : pageDelta;
                    const civPromptOnly = (typeof civPromptSel !== "undefined" && civPromptSel) ? (civPromptSel.value !== "all") : true;
                    const civItemHasPrompt = (it) => Boolean(String(sgCivPromptFromItem(it) || "").trim());
                    for (let step = 0; step <= effectiveDelta; step++) {
                        let guard = 0;
                        while (true) {
                            let data = await fetchOnce(cursor);
                            let items = Array.isArray(data.items) ? data.items : [];
                            if (favMode) {
                                const meta = data.metadata || {};
                                const cur = Number(meta.currentPage || 1);
                                const tot = Number(meta.totalPages || 0);
                                totalPages = tot;
                                cursor = cur < tot ? String(cur + 1) : null;
                            } else {
                                cursor = (data.metadata && data.metadata.nextCursor) || null;
                                totalPages = Number(data.metadata?.totalPages || 0) || 0;
                            }
                            // 本地提示词筛选仅在收藏视图用（收藏列表不支持服务端搜索）；
                            // 普通视图的文本搜索已由后端 search 参数（语义搜索）处理。
                            if (civSearchTerms.length && favMode) {
                                items = items.filter(matchesCivSearch);
                            }
                            // 「仅看提示词」：过滤掉 meta.prompt 为空的图；整页被滤空时自动顺游标续取下一页（最多 4 次）
                            if (civPromptOnly) {
                                items = items.filter(civItemHasPrompt);
                                if (!items.length && cursor && guard < 4) { guard++; continue; }
                            }
                            lastItems = items;
                            break;
                        }
                        if (step < effectiveDelta && !cursor) break;
                    }
                    civNextCursor = cursor;
                    civTotalPagesHint = totalPages;
                    return { posts: lastItems.map(normalizeCivitaiItem).filter(Boolean), nextCursor: cursor, totalPages };
                };

                /* ===== P站（Pixiv AI 作品聚合，数据源 aitag.win）取数 / 详情 / 提示词 ===== */
                const PIXIV_API = "/malora_gallery/pixiv";
                /* P站列表 URL 的缓存版本号：后端列表策略变化（如接入 show_r18 分级过滤）时 +1，
                   让浏览器 IndexedDB 里按 URL 缓存的旧列表响应失效重拉（后端忽略这个参数）。 */
                const PIXIV_LIST_CACHE_VER = "2";
                const PIXIV_ASSET_BASE_DEFAULT = "https://ai-img.10118899.xyz/";
                const pixivAssetBase = () => {
                    const b = (typeof window !== "undefined" && maSpace.__pixivAssetBase) ? String(maSpace.__pixivAssetBase) : "";
                    return (b || PIXIV_ASSET_BASE_DEFAULT).replace(/\/?$/, "/");
                };
                /* P站缩略图缓存 key 与 CDN host 解耦：把 asset URL 归一成 pixiv-cdn://相对路径。
                   aitag 下发的 asset_base_url 会在后端重启后重拉，域名一换，若直接用完整 URL
                   做缓存 key，浏览器/磁盘缓存全部失效——表现就是「刷新后像没缓存」。
                   这里前端统一产出规范 URL，后端 image_proxy 取图时再解析回真实域名。 */
                const pixivCanonicalAsset = (asset) => {
                    const s = String(asset || "");
                    if (!s.startsWith("http")) return s;
                    const base = pixivAssetBase();
                    if (s.startsWith(base)) return "pixiv-cdn://" + s.slice(base.length).replace(/^\/+/, "");
                    // 域名对不上（base 刚轮换）时，按路径末段 ai-img/<类型>/<uid>/<wid>_p*.webp 归一
                    const m = /\/([^/]+\/[^/]+\/\d+_p\d+\.webp).*$/.exec(s);
                    if (m) return "pixiv-cdn://" + m[1];
                    return s;
                };
                /* 把 aitag.win 的列表项 / 收藏项归一成 lyw 统一 post 结构（与后端 normalize_item 对齐） */
                const normalizePixivPost = (item) => {
                    if (!item || typeof item !== "object") return null;
                    // 已是归一化后的 post（收藏列表 / 历史转换结果）
                    if (item.source_site === "pixiv" && item.preview_file_url) {
                        if (!item.pixiv_id && item.id) item.pixiv_id = String(item.id).replace(/^px_/, "");
                        if (!item.tag_string && Array.isArray(item.tags)) item.tag_string = item.tags.join(" ");
                        if (!item.tag_string_artist) item.tag_string_artist = item.username || "";
                        if (!item.md5) item.md5 = `px${item.pixiv_id}`;
                        if (!item._pixivPrompt && item.prompt) item._pixivPrompt = item.prompt;
                        item._pixivHydrated = Boolean(item._pixivHydrated || item._pixivPrompt);
                        // 后端列表/posts 已带 preview_file_url，这里同样归一成稳定缓存键，
                        // 否则 CDN host 轮换后缓存全失效（与 raw 分支口径一致）。
                        if (!item.preview_file_url.startsWith("pixiv-cdn://")) {
                            item.preview_file_url = pixivCanonicalAsset(item.preview_file_url);
                        }
                        // 收藏视图 / 收藏文件里存的是归一化 post，补一份原始结构，取消收藏 / 再入收藏才能对上后端
                        if (!item._pixivItem) {
                            item._pixivItem = {
                                id: item.pixiv_id,
                                userId: item.userId || "",
                                userName: item.username || "",
                                title: item.title || "",
                                caption: item.caption || "",
                                tags: JSON.stringify(Array.isArray(item.tags) ? item.tags : []),
                                AI_type: item.ai_type || "SD",
                                create_date: item.created_at || "",
                                image_count: item.image_count || 1,
                                total_view: item.total_view || 0,
                                total_bookmarks: item.total_bookmarks || 0,
                                original_urls: JSON.stringify(Array.isArray(item.original_urls) ? item.original_urls : []),
                            };
                        }
                        return item;
                    }
                    const raw = item;
                    const wid = String(raw.id || raw.pixiv_id || "").trim();
                    if (!wid) return null;
                    let tags = raw.tags;
                    if (typeof tags === "string") { try { tags = JSON.parse(tags); } catch (e) { tags = tags.split(/\s*,\s*/); } }
                    tags = Array.isArray(tags) ? tags.map(String).filter(Boolean) : [];
                    let originals = raw.original_urls;
                    if (typeof originals === "string") { try { originals = JSON.parse(originals); } catch (e) { originals = []; } }
                    if (!Array.isArray(originals)) originals = [];
                    originals = originals.filter(u => typeof u === "string" && /^https?:/i.test(u));
                    const original = originals[0] || "";
                    const aiType = String(raw.AI_type || raw.ai_type || "SD").trim() || "SD";
                    const userId = String(raw.userId || raw.userid || "");
                    const assetRaw = (typeof raw.preview_file_url === "string" && raw.preview_file_url.startsWith("http"))
                        ? raw.preview_file_url
                        : `${pixivAssetBase()}${aiType}/${userId}/${wid}_p0.webp`;
                    // 缩略图走规范 key（缓存稳定）；原图下载仍用真实 asset URL
                    const previewAsset = pixivCanonicalAsset(assetRaw);
                    const fileUrl = original || assetRaw;
                    let ext = "webp";
                    const em = /\.([A-Za-z0-9]+)(?:\?|$)/.exec(original);
                    if (em) ext = em[1].toLowerCase();
                    const tagsJoined = tags.join(" ");
                    const rating = tags.some(t => t.includes("R-18")) ? "explicit" : (tags.some(t => t.includes("R-15")) ? "questionable" : "general");
                    const username = String(raw.userName || raw.username || "").trim();
                    return {
                        id: `px_${wid}`,
                        source_site: "pixiv",
                        pixiv_id: wid,
                        userId,
                        username,
                        title: String(raw.title || ""),
                        caption: String(raw.caption || ""),
                        created_at: String(raw.create_date || raw.created_at || ""),
                        ai_type: aiType,
                        total_view: raw.total_view || 0,
                        total_bookmarks: raw.total_bookmarks || 0,
                        image_count: Math.max(1, Number(raw.image_count) || 1),
                        tags,
                        tag_string: tagsJoined,
                        tag_string_general: tagsJoined,
                        tag_string_artist: username,
                        preview_file_url: previewAsset,
                        file_url: fileUrl,
                        large_file_url: fileUrl,
                        image_url: fileUrl,
                        original_urls: originals,
                        image_width: Number(raw.image_width) || 0,
                        image_height: Number(raw.image_height) || 0,
                        md5: `px${wid}`,
                        rating,
                        file_ext: ext,
                        media_type: "image",
                        _pixivItem: raw,
                        _pixivPrompt: "",
                        _pixivHydrated: false,
                    };
                };
                /* 请求 P站列表（最新 / 月榜 / 搜索）或本地收藏列表（pixivFavoritesMode）。
                   支持通用分级过滤（rating = general / questionable / explicit）；
                   上游接口不支持分级参数，由后端按标签过滤。当某一页被全滤空、但上游其实
                   还有数据时，自动往后跳页（最多 10 页），避免「全年龄」一打开就显示空。
                   返回 { posts, totalPages, end, page, nextPage } */
                const fetchPixivPosts = async (signal, page, opts = {}) => {
                    const favMode = !!pixivFavoritesMode;
                    const q = String(opts.q || "").trim();
                    const author = String(opts.author || "").trim();
                    const rating = String(opts.rating || "").trim();
                    const startPage = Math.max(1, parseInt(page, 10) || 1);
                    let curPage = startPage;
                    /* P站「提示词过滤」：列表接口本身不带 prompt，选「仅看提示词」时
                       按需并发取详情（后端 30 分钟缓存 + 前端 _pixivDetailCache），
                       拿到 _pixivPrompt 后过滤掉没有可解析提示词的作品。默认「仅看提示词」，与 C站一致。 */
                    const promptOnly = (typeof pixivPromptSel !== "undefined" && pixivPromptSel)
                        ? (pixivPromptSel.value !== "all")
                        : true;
                    const filterByPrompt = async (list) => {
                        if (!promptOnly || !Array.isArray(list) || !list.length) return list;
                        const pending = list.filter(p => p && !p._pixivHydrated);
                        if (pending.length) {
                            let idx = 0;
                            const worker = async () => {
                                while (idx < pending.length) {
                                    const p = pending[idx++];
                                    if (signal && signal.aborted) return;
                                    try {
                                        if (typeof fetchPixivDetail !== "function") return;
                                        const detail = await fetchPixivDetail(p);
                                        if (signal && signal.aborted) return;
                                        applyPixivDetailToPost(p, detail);
                                    } catch (e) { /* 单张详情失败不拖垮整页 */ }
                                }
                            };
                            await Promise.all(Array.from({ length: Math.min(8, pending.length) }, () => worker()));
                            if (signal && signal.aborted) {
                                const e = new Error("aborted"); e.name = "AbortError"; throw e;
                            }
                        }
                        return list.filter(p => String((p && (p._pixivPrompt || p.prompt)) || "").trim().length > 0);
                    };
                    for (let attempt = 0; attempt < 10; attempt++) {
                        const params = new URLSearchParams({ page: String(curPage), limit: "60" });
                        if (rating) params.set("rating", rating);
                        if (favMode) {
                            if (author) params.set("author", author);
                            if (q) params.set("q", q);
                        } else {
                            params.set("sort", opts.sort || "new");
                            params.set("time_range", opts.timeRange || "all");
                            if (q) params.set("q", q);
                            if (author) params.set("author", author);
                            // P站「工作流」模式：只显示 AI_type=ComfyUI 的作品（后端过滤）
                            if (typeof pixivWfBox !== "undefined" && pixivWfBox && pixivWfBox.checked) params.set("workflow", "1");
                            // 列表策略变更后让旧浏览器缓存（按 URL 存）失效重拉
                            params.set("v", PIXIV_LIST_CACHE_VER);
                        }
                        const url = favMode
                            ? `${PIXIV_API}/get_favorites_images?${params}`
                            : `${PIXIV_API}/works?${params}`;
                        const headers = {};
                        // 只有用户点刷新按钮才强制回源，而且只对第一页带 fresh：
                        // 分级筛选自动跳页时后面这些页仍可复用前/后端缓存，避免一次刷新连打 10 页上游
                        const needFresh = !favMode && !!opts.fresh && attempt === 0;
                        if (needFresh) headers["X-SG-Fresh"] = "1";
                        let resp;
                        try {
                            // 分级参数已经包含在 URL 和后端缓存 key 里，不能再因为 rating 非空就 no-store，
                            // 否则每次刷新都会跳过共享列表缓存层（内存 + IndexedDB）直打上游
                            resp = await maFetch(url, { signal, headers, cache: (favMode || needFresh) ? "no-store" : "default" });
                        } catch (e) {
                            if (e?.name === "AbortError" || (signal && signal.aborted)) throw e;
                            const err = new Error("无法连接 P站 后端接口");
                            err.galleryError = {
                                error: err.message,
                                error_info: {
                                    title: "P站请求失败",
                                    summary: err.message,
                                    causes: ["ComfyUI 后端未启动或 /malora_gallery/pixiv/* 接口未注册。", "网络 / 代理异常。"],
                                    suggestions: ["确认 ComfyUI 正在运行后点刷新重试。", "查看 ComfyUI 控制台日志确认插件加载成功。"],
                                    details: { raw_exception: String(e) },
                                },
                            };
                            throw err;
                        }
                        const text = await resp.text();
                        if (signal && signal.aborted) { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
                        let data = null;
                        try { data = JSON.parse(text); } catch (e) { data = null; }
                        // 注意：共享列表缓存层遇到上游失败会把响应替换成 200 + "{}"，所以这里必须同时校验 items 是数组
                        if (!resp.ok || !data || !Array.isArray(data.items)) {
                            const msg = (data && (data.error || data.message)) || (!resp.ok ? `HTTP ${resp.status}` : "后端返回了空响应（上游接口请求失败或被拦截）");
                            const err = new Error(msg);
                            err.status = resp.status;
                            err.galleryError = (data && data.error_info) ? data : {
                                error: msg,
                                error_info: {
                                    title: "P站数据加载失败",
                                    summary: msg,
                                    causes: ["aitag.win 接口暂时不可用或请求被限流。", "系统代理未启动或该站点被拦截。"],
                                    suggestions: ["检查网络与代理后点刷新重试。", "稍等片刻再试（接口可能有频率限制）。"],
                                    details: { status: resp.status, response_excerpt: String(text || "").slice(0, 500) },
                                },
                            };
                            throw err;
                        }
                        if (favMode) {
                            const meta = data.metadata || {};
                            const totalPages = Number(meta.totalPages || 0) || 0;
                            const posts = (Array.isArray(data.items) ? data.items : []).map(normalizePixivPost).filter(Boolean);
                            // 收藏视图里的每张卡都必然是已收藏：直接标 _favorited，避免星星要等 loadFavorites 回来才亮
                            posts.forEach(p => { p._favorited = true; });
                            const filteredPosts = await filterByPrompt(posts);
                            if (promptOnly && !filteredPosts.length && posts.length && totalPages > 0 && curPage < totalPages) {
                                curPage++;
                                continue;
                            }
                            const end = filteredPosts.length === 0
                                || (totalPages > 0 && curPage >= totalPages)
                                || (totalPages === 0 && posts.length < 60);
                            return { posts: filteredPosts, totalPages, end, page: curPage, nextPage: curPage + 1 };
                        }
                        const totalPages = Number(data.totalPages || 0) || 0;
                        const rawCount = Number(data.raw_count);
                        const upstreamCount = Number.isFinite(rawCount) ? rawCount : (Array.isArray(data.items) ? data.items.length : 0);
                        const posts = (Array.isArray(data.items) ? data.items : []).map(normalizePixivPost).filter(Boolean);
                        // 后端可能已把「过滤后空缺的页」顺带并发聚合了多页：以它覆盖到的最后一页为基准翻下一页
                        const respPage = Math.max(1, parseInt(data.page, 10) || curPage);
                        const respNext = Math.max(respPage + 1, parseInt(data.next_page, 10) || 0);
                        // 评级过滤把这一页滤空了，但上游这页有数据：继续看下一页（后端未聚合时的兜底）
                        const hasMorePages = totalPages > 0 ? respPage < totalPages : upstreamCount >= 60;
                        if (posts.length === 0 && upstreamCount > 0 && hasMorePages) {
                            curPage = respPage + 1;
                            continue;
                        }
                        const filteredPosts = await filterByPrompt(posts);
                        // 提示词过滤把这一页滤空了：按后端给出的下一页继续补页（最多沿用循环的 10 次上限）
                        if (promptOnly && posts.length > 0 && filteredPosts.length === 0 && hasMorePages && attempt < 9) {
                            const nextPage = respNext > respPage ? respNext : (respPage + 1);
                            if (totalPages > 0 && nextPage > totalPages) {
                                return { posts: [], totalPages, end: true, page: respPage, nextPage: nextPage };
                            }
                            curPage = nextPage;
                            continue;
                        }
                        const end = filteredPosts.length === 0
                            || (totalPages > 0 && respPage >= totalPages)
                            || (totalPages === 0 && upstreamCount < 60);
                        return { posts: filteredPosts, totalPages, end, page: respPage, nextPage: respNext };
                    }
                    return { posts: [], totalPages: 0, end: true, page: curPage, nextPage: curPage + 1 };
                };
                /* P站详情 / 提示词：/malora_gallery/pixiv/work/{id}（后端带 30 分钟缓存） */
                const _pixivDetailCache = new Map();
                const fetchPixivDetail = async (postOrId) => {
                    const wid = String((postOrId && (postOrId.pixiv_id || postOrId.id)) || postOrId || "").replace(/^px_/, "");
                    if (!wid) throw new Error("缺少作品 ID");
                    if (_pixivDetailCache.has(wid)) return _pixivDetailCache.get(wid);
                    const resp = await maFetch(`${PIXIV_API}/work/${encodeURIComponent(wid)}`);
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    const d = await resp.json();
                    if (!d || d.error) throw new Error((d && d.error) || "详情为空");
                    _pixivDetailCache.set(wid, d);
                    if (_pixivDetailCache.size > 300) _pixivDetailCache.delete(_pixivDetailCache.keys().next().value);
                    return d;
                };
                const applyPixivDetailToPost = (post, detail) => {
                    if (!post || !detail) return post;
                    post._pixivDetail = detail;
                    const pageIndex = Math.max(0, Number(post._pixivPageIndex) || 0);
                    const imgs = Array.isArray(detail.images) ? detail.images : [];
                    const pageImage = imgs[pageIndex] || imgs[0] || null;
                    /* 提示词：按当前页取 images[pageIndex].prompt（多图作品每页提示词可能不同）；
                       空时再退回 detail.prompt / prompts / 工作流兜底提取。 */
                    let resolvedPixivPrompt = "";
                    const pxPrompt = (v) => {
                        const s = typeof v === "string" ? v.trim() : "";
                        if (!s || sgLooksLikePayload(s)) return "";
                        return s;
                    };
                    if (pageImage) resolvedPixivPrompt = pxPrompt(pageImage.prompt);
                    if (!resolvedPixivPrompt) resolvedPixivPrompt = pxPrompt(detail.prompt);
                    if (!resolvedPixivPrompt && Array.isArray(detail.prompts) && typeof detail.prompts[pageIndex] === "string") {
                        resolvedPixivPrompt = pxPrompt(detail.prompts[pageIndex]);
                    }
                    if (!resolvedPixivPrompt && pageIndex === 0 && Array.isArray(detail.prompts)) {
                        resolvedPixivPrompt = pxPrompt(detail.prompts.find(x => typeof x === "string" && x.trim()));
                    }
                    if (!resolvedPixivPrompt && detail.workflow) {
                        resolvedPixivPrompt = pxPrompt(sgPromptFromComfyData(detail.workflow, 0));
                    }
                    if (!resolvedPixivPrompt && pageImage && pageImage.is_comfy_workflow && pageImage.ai_json) {
                        resolvedPixivPrompt = pxPrompt(sgPromptFromComfyData(pageImage.ai_json, 0));
                    }
                    if (!resolvedPixivPrompt && Array.isArray(detail.images)) {
                        const firstComfy = detail.images.find(im => im && im.is_comfy_workflow && im.ai_json);
                        if (firstComfy) resolvedPixivPrompt = pxPrompt(sgPromptFromComfyData(firstComfy.ai_json, 0));
                    }
                    post._pixivPrompt = resolvedPixivPrompt;
                    post.prompt = resolvedPixivPrompt || "";
                    post._pixivHydrated = true;
                    if (pageImage) {
                        if (pageImage.original_url) {
                            post.file_url = pageImage.original_url;
                            post.large_file_url = pageImage.original_url;
                            post.image_url = pageImage.original_url;
                        }
                        if (!post.preview_file_url && pageImage.asset_url) post.preview_file_url = pageImage.asset_url;
                        if (pageImage.image_type) {
                            post.image_type = pageImage.image_type;
                            if (!post.ai_type) post.ai_type = pageImage.image_type;
                        }
                        if (pageImage.model) post.model = pageImage.model;
                    }
                    if (detail.file_ext) post.file_ext = detail.file_ext;
                    if (Array.isArray(detail.tags) && detail.tags.length) {
                        post.tags = detail.tags;
                        post.tag_string = detail.tags.join(" ");
                        post.tag_string_general = post.tag_string;
                    }
                    if (!post.title && detail.title) post.title = detail.title;
                    if (!post.username && detail.username) post.username = detail.username;
                    if (!post.ai_type && detail.ai_type) post.ai_type = detail.ai_type;
                    if (!post.image_count && detail.image_count) post.image_count = detail.image_count;
                    /* 详情接口是按真实 ai_json 判定的 has_workflow；拿到后回写，校正列表里按 AI_type 预判的结果 */
                    if (typeof detail.has_workflow === "boolean") post.has_workflow = detail.has_workflow;
                    return post;
                };
                /* P站多图作品：把同一个帖子里所有页都爬出来，直接平铺成多张可选卡片
                   （不必再开详情页展开）。列表接口已经带 original_urls / image_count，
                   详情已加载时直接用 images[] 里每页自己的地址和提示词。 */
                const expandPixivPostPages = (post) => {
                    if (!post || post.source_site !== "pixiv") return [post];
                    if (Number(post._pixivPageIndex) > 0) return [post];
                    const detail = post._pixivDetail || null;
                    const detailImages = detail && Array.isArray(detail.images) ? detail.images : [];
                    let originals = Array.isArray(post.original_urls) ? post.original_urls : [];
                    originals = originals.filter(u => typeof u === "string" && /^https?:/i.test(u));
                    let total = Math.max(1, Number(post.image_count) || 1, originals.length, detailImages.length);
                    if (total <= 1) return [post];
                    const wid = String(post.pixiv_id || String(post.id || "").replace(/^px_/, ""));
                    const basePreview = String(post.preview_file_url || "");
                    const baseAssetKey = basePreview.replace(/_p0\.webp(\?.*)?$/i, "");
                    const pages = [];
                    for (let idx = 0; idx < total; idx++) {
                        const dimg = detailImages[idx] || {};
                        const orig = String(dimg.original_url || originals[idx] || "").trim();
                        let preview = "";
                        if (idx === 0) {
                            preview = basePreview;
                        } else if (dimg.asset_url) {
                            preview = (typeof pixivCanonicalAsset === "function") ? pixivCanonicalAsset(dimg.asset_url) : dimg.asset_url;
                        } else if (baseAssetKey && /_p0\.webp/i.test(basePreview)) {
                            preview = baseAssetKey + `_p${idx}.webp`;
                        } else {
                            preview = orig || basePreview;
                        }
                        if (!preview) preview = orig || basePreview;
                        const fileUrl = orig || dimg.asset_url || (idx === 0 ? String(post.file_url || post.image_url || "") : "") || preview;
                        let pagePrompt = "";
                        if (dimg && typeof dimg.prompt === "string") pagePrompt = dimg.prompt.trim();
                        if (!pagePrompt && detail && Array.isArray(detail.prompts) && typeof detail.prompts[idx] === "string") {
                            pagePrompt = detail.prompts[idx].trim();
                        }
                        if (!pagePrompt && detail && typeof detail.prompt === "string") {
                            pagePrompt = detail.prompt.trim();
                        }
                        if (!pagePrompt && idx === 0) pagePrompt = String(post._pixivPrompt || post.prompt || "").trim();
                        let ext = post.file_ext || "webp";
                        const em = /\.([A-Za-z0-9]+)(?:\?|$)/.exec(fileUrl);
                        if (em) ext = em[1].toLowerCase();
                        const page = Object.assign({}, post, {
                            id: idx === 0 ? post.id : `${post.id}_p${idx}`,
                            pixiv_id: wid,
                            preview_file_url: preview,
                            file_url: fileUrl,
                            large_file_url: fileUrl,
                            image_url: fileUrl,
                            md5: `px${wid}_p${idx}`,
                            image_count: total,
                            _pixivPageIndex: idx,
                            _pixivPageCount: total,
                            _pixivPrompt: pagePrompt,
                            _pixivHydrated: Boolean(detail) || (idx === 0 && post._pixivHydrated === true),
                            _pixivDetail: detail,
                            image_type: String(dimg.image_type || post.image_type || ""),
                            model: String(dimg.model || post.model || ""),
                            ai_type: String(dimg.image_type || post.ai_type || ""),
                            file_ext: ext,
                        });
                        if (idx === 0 || pagePrompt) page.prompt = pagePrompt || page.prompt || "";
                        pages.push(page);
                    }
                    return pages;
                };
                const expandPixivPostList = (list) => (Array.isArray(list) ? list : []).flatMap(expandPixivPostPages);
                /* 多图作品默认只显示封面卡；点封面左下角合集徽标时，跳转到只显示该合集所有图片的页面，
                   点页卡左下角「返回封面」回到原来的封面列表（保留原列表 DOM 与滚动位置）。 */
                let pixivCollectionView = null;
                const findPixivCardElement = (postId) => {
                    const target = String(postId);
                    for (const el of imageGrid.children) {
                        if (el && el.dataset && el.dataset.postId === target) return el;
                    }
                    return null;
                };
                const openPixivCollectionView = async (workPost) => {
                    if (!workPost || workPost.source_site !== "pixiv" || pixivCollectionView) return;
                    if (posts.indexOf(workPost) < 0) return;
                    if (!workPost._pixivHydrated) {
                        try { await hydratePixivPost(workPost); } catch (e) { /* 详情失败也能用列表原图 */ }
                    }
                    if (pixivCollectionView || posts.indexOf(workPost) < 0) return; // 等待期间列表被刷新
                    const wid = String(workPost.pixiv_id || String(workPost.id || "").replace(/^px_/, ""));
                    const pagesRaw = expandPixivPostPages(workPost);
                    if (!Array.isArray(pagesRaw) || pagesRaw.length <= 1) return;
                    const pages = pagesRaw.map(p => Object.assign(p, {
                        _pixivExpanded: true,
                        _pixivCollectionView: true,
                        _pixivCollectionId: wid,
                    }));
                    const coverEl = findPixivCardElement(workPost.id);
                    const galleryPage = coverEl && coverEl.dataset ? (coverEl.dataset.galleryPage || null) : null;
                    const wasSelected = !!(coverEl && coverEl.classList.contains("selected"));
                    /* 把原列表的卡片节点先摘下来保存，返回时原样装回去 */
                    const savedPosts = posts;
                    const savedScrollTop = imageGrid.scrollTop || 0;
                    const savedChildren = Array.from(imageGrid.children);
                    for (const el of savedChildren) el.remove();
                    posts = pages;
                    const pageEls = pages.map(p => createPostElement(p, galleryPage));
                    if (pageEls.some(el => !el)) {
                        /* 创建失败就还原原列表 */
                        posts = savedPosts;
                        for (const el of savedChildren) imageGrid.appendChild(el);
                        return;
                    }
                    for (const el of pageEls) imageGrid.appendChild(el);
                    if (wasSelected && pageEls[0]) pageEls[0].classList.add("selected");
                    pixivCollectionView = { wid, workPost, pages, savedPosts, savedChildren, galleryPage, scrollTop: savedScrollTop };
                    imageGrid.__sgSig = "";
                    try { imageGrid.scrollTop = 0; } catch (e) { /* 忽略 */ }
                    try { layoutAbs(imageGrid, true); } catch (e) { /* 布局兜底 */ }
                    try { if (typeof updateSelectionData === "function") updateSelectionData(); } catch (e) { /* 忽略 */ }
                };
                const closePixivCollectionView = () => {
                    const view = pixivCollectionView;
                    if (!view) return;
                    for (const el of Array.from(imageGrid.children)) el.remove();
                    posts = view.savedPosts;
                    for (const el of view.savedChildren) imageGrid.appendChild(el);
                    pixivCollectionView = null;
                    imageGrid.__sgSig = "";
                    try { layoutAbs(imageGrid, true); } catch (e) { /* 布局兜底 */ }
                    try { imageGrid.scrollTop = view.scrollTop; } catch (e) { /* 忽略 */ }
                    try { if (typeof restoreSelectionMarks === "function") restoreSelectionMarks(); } catch (e) { /* 忽略 */ }
                    try { if (typeof updateSelectionData === "function") updateSelectionData(); } catch (e) { /* 忽略 */ }
                };
                const hydratePixivPost = async (post) => {
                    if (!post || post.source_site !== "pixiv" || post._pixivHydrated) return post;
                    try {
                        const detail = await fetchPixivDetail(post);
                        applyPixivDetailToPost(post, detail);
                        if (!post._pixivItem) {
                            post._pixivItem = {
                                id: String(post.pixiv_id || post.id || "").replace(/^px_/, ""),
                                userId: post.userId || "",
                                userName: post.username || detail.username || "",
                                title: post.title || detail.title || "",
                                tags: JSON.stringify(post.tags || detail.tags || []),
                                AI_type: post.ai_type || detail.ai_type || "",
                                create_date: post.created_at || detail.created_at || "",
                                image_count: post.image_count || detail.image_count || 1,
                            };
                        }
                    } catch (e) {
                        logger.warn(`[Pixiv] 详情/提示词加载失败 ${post.id}: ${e?.message || e}`);
                    }
                    return post;
                };

                const fetchAndRender = async (reset = false, startPageOverride = null, opts = {}) => {
                    logger.info(`[fetchAndRender] called reset=${reset} startPageOverride=${startPageOverride} isLoading=${isLoading} endOfResults=${endOfResults}`);
                    if (isLoading) {
                        if (!reset) {
                            logger.warn(`[fetchAndRender] 跳过: isLoading=true`);
                            return;
                        }
                        // A reset (especially a source switch) supersedes the old
                        // request. Abort it instead of dropping the user's action.
                        activePostsController?.abort();
                    }
                    if (endOfResults && !reset) {
                        logger.warn(`[fetchAndRender] 跳过: endOfResults=true`);
                        return;
                    }
                    const requestGeneration = ++postsRequestGeneration;
                    const requestController = new AbortController();
                    activePostsController = requestController;
                    isLoading = true;
                    logger.info(`[fetchAndRender] isLoading=置true 开始加载`);
                    showRefreshLoading();
                    updatePaginationControls();

                    const loadingIndicator = imageGrid.querySelector('.lywma-danbooru-loading');
                    if (!loadingIndicator) {
                        imageGrid.insertAdjacentHTML('beforeend', statusHTML('loading', t('loading'), 'lywma-danbooru-status lywma-danbooru-loading'));
                    }

                    /* 模式按钮（收藏夹/工作流/历史/作者）切换检测：
                       - 进入模式前：记下普通视图的页码、滚动锚点、选中卡片（及它所在页）
                       - 退出模式：按记录把网格拉回那一页，并在渲染完成后滚回选中的卡片
                       - 普通模式下重新搜索/筛选/排序：清掉旧记录 */
                    let modeReturnRestore = null;
                    if (reset) {
                        const nowSpecial = inSpecialGalleryMode();
                        const prevSpecial = lastResetWasSpecial;
                        if (prevSpecial === false && nowSpecial) {
                            const anchor = captureBrowsePosition();
                            const selWrap = imageGrid.querySelector('.lywma-danbooru-image-wrapper.selected');
                            const selPostId = (lastSelectedCardLoc && lastSelectedCardLoc.postId)
                                || (selWrap && selWrap.dataset ? selWrap.dataset.postId : "");
                            const selPage = (lastSelectedCardLoc && lastSelectedCardLoc.page)
                                || (selWrap && selWrap.dataset ? normalizePageNumber(selWrap.dataset.galleryPage, currentVisiblePage) : currentVisiblePage);
                            normalReturnMemory = {
                                source: currentSource(),
                                page: normalizePageNumber(currentVisiblePage, 1),
                                anchor,
                                selectedPostId: selPostId ? String(selPostId) : "",
                                selectedPage: normalizePageNumber(selPage, normalizePageNumber(currentVisiblePage, 1)),
                            };
                        } else if (prevSpecial === true && !nowSpecial) {
                            if (normalReturnMemory && normalReturnMemory.source === currentSource()) {
                                modeReturnRestore = normalReturnMemory;
                            }
                            normalReturnMemory = null;
                        } else if (prevSpecial === false && !nowSpecial) {
                            normalReturnMemory = null;
                        }
                        lastResetWasSpecial = nowSpecial;
                    }

                    if (reset) {
                        cancelGelbooruPrefetch();
                        resetFetchBackoff(); /* 手动刷新/换条件：立即解除熔断，允许重试 */
                        /* 退出模式回来时优先回到之前选中卡片所在的页（底部页码记录的兜底） */
                        const restorePage = modeReturnRestore
                            ? normalizePageNumber(modeReturnRestore.selectedPage, normalizePageNumber(modeReturnRestore.page, 1))
                            : null;
                        const requestedStartPage = restorePage
                            || normalizePageNumber(startPageOverride,
                                (uiSettings.source_site === "civitai" || uiSettings.source_site === "pixiv") ? 1 : normalizePageNumber(filterState.startPage, 1));
                        currentPage = requestedStartPage;
                        currentVisiblePage = requestedStartPage;
                        pageWindowStart = requestedStartPage;
                        const newTags = searchInput.value.trim();
                        logger.info(`[fetchAndRender] reset: tags="${newTags}" currentTags="${currentTags}"`);
                        if (newTags !== currentTags) {
                            logger.info(`[fetchAndRender] 标签变化, 清空seenPostIds和lastPostId`);
                            lastPostId = null;
                            seenPostIds.clear();
                        }
                        currentTags = newTags;

                        posts = [];
                        endOfResults = false;
                        errorCellsBySignature.clear();
                        try { pixivCollectionView = null; } catch (e) { /* 忽略 */ }
                        // reset 始终清空 seenPostIds/lastPostId——否则标签不变时
                        // seenPostIds残留旧ID导致新结果全被过滤, 总是"未找到结果"
                        lastPostId = null;
                        seenPostIds.clear();
                        consecutiveAllDuplicateBatches = 0;
                        logger.info(`[fetchAndRender] reset完成: posts清空, endOfResults=置false, seenPostIds清空`);
                        imageGrid.innerHTML = "";
                        imageGrid.insertAdjacentHTML('beforeend', statusHTML('loading', t('loading'), 'lywma-danbooru-status lywma-danbooru-loading'));
                        imageGrid.scrollTop = 0;
                        updatePaginationControls();
                    }

                    /* ── 历史模式：像收藏夹一样作为画廊数据源，图直接进主网格 ──
                       历史图来自后端 /malora_gallery/history（本节点跑工作流时真正加载过的图），
                       转成 post 后走完全相同的 renderPost → createPostElement 链路，
                       复用卡片按钮、图片缓存、网格布局，不另起浮层。 */
                    if (historyMode) {
                        try {
                            const histSource = uiSettings.source_site || "danbooru";
                            // 历史图要显示“已收藏”红心，得先有收藏列表；平时它是后台异步拉的，
                            // 历史渲染时可能还没到，这里等一次再渲染（60s 内会用已有结果，不重复请求）。
                            if (histSource !== "civitai" && hasFavoriteAuth()) {
                                const favAge = Date.now() - (maSpace.__sgFavAt || 0);
                                if (!userFavorites.length || favAge > 60000) {
                                    try {
                                        if (favAge > 60000) {
                                            await loadFavorites();
                                            maSpace.__sgFavAt = Date.now();
                                        }
                                    } catch (e) { /* 忽略，没列表就显示未收藏 */ }
                                }
                            }
                            // 历史按画廊类型分桶：C站走 C站历史接口，P站走 D站历史接口的 pixiv 桶，D/G 走 D站历史接口
                            // 历史缓存张数跟设置走（各站独立，默认 100）
                            const histLimit = Math.min(Math.max(parseInt(uiSettings.cache_history_count, 10) || 100, 10), 5000);
                            const histUrl = histSource === "civitai"
                                ? `/malora_civitai/get_history?limit=${histLimit}`
                                : (histSource === "pixiv"
                                    ? `/malora_gallery/history?source=pixiv&limit=${histLimit}`
                                    : `/malora_gallery/history?limit=${histLimit}`);
                            const resp = await maFetch(histUrl, { signal: requestController.signal, cache: "no-store" });
                            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                            const j = await resp.json();
                            const entries = (j && j.items) || [];
                            if (requestGeneration !== postsRequestGeneration) return;
                            // 清空主网格，渲染历史图
                            posts = [];
                            try { pixivCollectionView = null; } catch (e) { /* 忽略 */ }
                            seenPostIds.clear();
                            imageGrid.innerHTML = "";
                            /* 关键：清空后立刻按容器实宽算一次列宽（写 --sg-card-w）。
                               否则新卡会先用 CSS 默认 200px 出现、60ms 后才被布局器缩到真实列宽，
                               表现为"加载瞬间网格先放大、再缩回"。 */
                            imageGrid.__sgSig = "";
                            try { layoutAbs(imageGrid, true); } catch (e) { /* 兜底 */ }
                            const histPosts = [];
                            entries.forEach((e) => {
                                const it = e && e.item;
                                if (!it) return;
                                let post;
                                if (histSource === "civitai") {
                                    // 兼容两种 C站历史条目：
                                    //  1) 旧 C 站节点存的原始 civitai item（有 type/url/meta）
                                    //  2) 合并节点存的 selection 记录（有 image_url/prompt/post_id）
                                    if (it.type === "image" || it.type === "video" || it.url || it.meta) {
                                        post = normalizeCivitaiItem(it);
                                    } else if (it.image_url || it.preview_url) {
                                        const sid = String(it.post_id || it.id || "");
                                        const surl = it.image_url || it.preview_url || "";
                                        post = {
                                            id: sid.startsWith("civ_") ? sid : `civ_${sid}`,
                                            source_site: "civitai",
                                            file_url: surl,
                                            large_file_url: surl,
                                            preview_file_url: it.preview_url || surl,
                                            image_url: surl,
                                            image_width: it.image_width || 512,
                                            image_height: it.image_height || 512,
                                            md5: it.md5 || "",
                                            rating: "general",
                                            tag_string: it.prompt || "",
                                            file_ext: "jpg",
                                            _civPrompt: it.prompt || "",
                                        };
                                    }
                                    if (!post) return;
                                    // 选中历史卡片时节点要读 prompt
                                    if (!post.prompt) post.prompt = post._civPrompt || "";
                                    if (!post.post_id) post.post_id = post.id;
                                } else if (histSource === "pixiv") {
                                    // P站历史条目 = selection 记录（post_id / prompt / image_url / preview_url / pixiv_id …）
                                    const rawWid = String(it.pixiv_id || it.post_id || it.id || "").replace(/^px_/, "");
                                    const histPageIdx = Math.max(0, Number(it.page_index) || 0);
                                    const histUid = histPageIdx > 0 ? `${rawWid}_p${histPageIdx}` : rawWid;
                                    const surl = it.image_url || it.preview_url || "";
                                    const preview = it.preview_url || it.image_url || it.url || "";
                                    if (!rawWid || !preview) return;
                                    const tags = Array.isArray(it.tags) ? it.tags.map(String) : [];
                                    post = {
                                        id: `px_${histUid}`,
                                        post_id: `px_${histUid}`,
                                        source_site: "pixiv",
                                        pixiv_id: rawWid,
                                        _pixivPageIndex: histPageIdx,
                                        _pixivPageCount: Number(it.image_count) || 1,
                                        userId: it.userId || "",
                                        username: it.username || "",
                                        title: it.title || "",
                                        ai_type: it.ai_type || "",
                                        created_at: it.created_at || "",
                                        tags,
                                        tag_string: tags.join(" "),
                                        tag_string_general: tags.join(" "),
                                        tag_string_artist: it.username || "",
                                        preview_file_url: preview,
                                        preview_url: preview,
                                        file_url: surl || preview,
                                        large_file_url: surl || preview,
                                        image_url: surl || preview,
                                        /* 历史卡片再「选中 / 入队」时，后端直接读 sel.prompt 出提示词 */
                                        prompt: it.prompt || "",
                                        image_width: it.image_width || 0,
                                        image_height: it.image_height || 0,
                                        md5: `px${histUid}`,
                                        rating: "general",
                                        file_ext: it.file_ext || "webp",
                                        media_type: "image",
                                        _pixivPrompt: it.prompt || "",
                                        _pixivHydrated: true,
                                        _pixivItem: {
                                            id: rawWid,
                                            userId: it.userId || "",
                                            userName: it.username || "",
                                            title: it.title || "",
                                            tags: JSON.stringify(tags),
                                            AI_type: it.ai_type || "",
                                            create_date: it.created_at || "",
                                            image_count: it.image_count || 1,
                                        },
                                    };
                                } else {
                                    post = Object.assign({}, it);
                                    if (!post.id && post.post_id != null) post.id = post.post_id;
                                    if (!post.preview_file_url) {
                                        post.preview_file_url = it.preview_url || it.image_url || it.url || "";
                                    }
                                    if (!post.preview_file_url) return;
                                    /* md5 必须和正常画廊一致，才能命中同一份缩略图缓存。
                                       旧历史记录可能没存 md5，从预览地址的文件名里提取（文件名就是 md5）。 */
                                    if (!post.md5) {
                                        const m = String(post.preview_file_url).match(/([0-9a-f]{32})\.[a-z0-9]+(?:\?|$)/i)
                                            || String(post.image_url || "").match(/([0-9a-f]{32})\.[a-z0-9]+(?:\?|$)/i);
                                        post.md5 = m ? m[1] : String(post.id || "");
                                    }
                                }
                                histPosts.push(post);
                            });
                            posts.push(...histPosts);
                            histPosts.forEach((p) => {
                                const el = createPostElement(p, null, {
                                    historyCard: true,
                                    onHistoryPick: () => applyHistoryEntry({ item: p }),
                                });
                                if (el) imageGrid.appendChild(el);
                            });
                            /* 插入后立即定位：卡片是绝对定位，不排会全都叠在左上角，
                               排一次让它们马上归位（尺寸已由前面的 layoutAbs 定好）。 */
                            try { imageGrid.__sgSig = ""; layoutAbs(imageGrid, true); } catch (e) { /* 兜底 */ }
                            restoreSelectionMarks();
                            if (!histPosts.length) {
                                imageGrid.innerHTML = statusHTML('empty', `还没有记录。跑一次工作流后，这里会列出这个节点加载过的图（最多 ${Math.min(Math.max(parseInt(uiSettings.cache_history_count, 10) || 100, 10), 5000)} 条）。`, 'lywma-danbooru-status');
                            }
                        } catch (e) {
                            logger.warn(`[history] 读取失败: ${e?.message || e}`);
                            imageGrid.innerHTML = statusHTML('empty', `历史读取失败：${e && e.message ? e.message : e}`, 'lywma-danbooru-status');
                        } finally {
                            isLoading = false;
                            endOfResults = true; // 历史不分页
                            if (activePostsController === requestController) activePostsController = null;
                            hideRefreshLoading();
                            updatePaginationControls();
                            updateCurrentPageIndicator();
                        }
                        return;
                    }

                    const requestPage = currentPage;

                    // 网络检查：C站 / P站 走自己的接口，不走 D/G 的 check_network
                    const srcForCheck = uiSettings.source_site || "danbooru";
                    const isNetworkConnected = (srcForCheck === "civitai" || srcForCheck === "pixiv") ? true : await checkNetworkStatus();
                    if (requestGeneration !== postsRequestGeneration) return;
                    if (!isNetworkConnected) {
                        console.log("网络错误已隐藏: 网络连接失败 - 无法连接到Danbooru服务器，请检查网络连接");
                        const networkError = networkStatus.lastError || { error: "网络连接失败" };
                        if (posts.length > 0) {
                            /* 已经有内容：网络自检失败只当一次"这轮没取到"，
                               不置 endOfResults（否则画廊永久停住），也不插错误卡挡图。
                               连续失败由 noteFetchFailure 熔断，避免同一游标无限重试。 */
                            const result = noteFetchFailure(networkError?.error || "网络连接失败");
                            reportFetchFailure(result, "网络不稳定");
                        } else {
                            endOfResults = true;
                            if (reset) {
                                imageGrid.innerHTML = "";
                            }
                            renderErrorCell(networkError, requestPage);
                        }
                        isLoading = false;
                        hideRefreshLoading();
                        const indicator = imageGrid.querySelector('.lywma-danbooru-loading');
                        if (indicator) indicator.remove();
                        updateCurrentPageIndicator();
                        return;
                    } else {
                        clearError();
                    }

                    let parseFailed = false;
                    try {
                        const searchValue = searchInput.value.trim();
                        const tags = searchValue.split(',').filter(tag => tag.trim() !== '');
                        const tagCount = tags.length + (activeAuthorTag() ? 1 : 0);

                        // 按当前来源/去重模式的实际 tag 配额给提示，避免静默截断
                        const _src = uiSettings.source_site || "danbooru";
                        const _dedup = uiSettings.gelbooru_dedup_mode || "off";
                        if (_src === "civitai" || _src === "pixiv") {
                            clearTagHint(); // C站 / P站 没有 D/G 的「只取前两个 tag」限制
                        } else if (_src === "gelbooru" && _dedup === "on" && tagCount > 1) {
                            showTagHint('开启去重时仅支持 1 个 tag（游标占用名额），其余 tag 将被忽略；如需多 tag 请配置密钥后选“开启·已配密钥”', false);
                        } else if (tagCount > 2) {
                            showTagHint('搜索只考虑前两个tag，第三个及后续tag将被忽略', false);
                        } else {
                            clearTagHint();
                        }

                        let apiFormattedTags = convertTagsToApiFormat(searchValue);

                        /* 作者查找是独立筛选层：拼到最前面（前两个 tag 才有配额） */
                        const authorTag = activeAuthorTag();
                        if (authorTag) {
                            apiFormattedTags = `${authorTag} ${apiFormattedTags}`.trim();
                        }

                        /* 排序 token 也在请求层注入（D 站 order:* / G 站 sort:*），不污染搜索框。
                           收藏夹模式下三项锁死，这里一并跳过，避免带旧参数把结果筛空。 */
                        if (sortSelect.value && !favoritesLocked) {
                            apiFormattedTags = `${apiFormattedTags} ${sortSelect.value}`.trim();
                        }

                        // 添加日期筛选
                        if (!favoritesLocked && !authorTag && (filterState.startTime || filterState.endTime)) {
                            const start = filterState.startTime ? new Date(filterState.startTime).toISOString().split('T')[0] : '';
                            const end = filterState.endTime ? new Date(filterState.endTime).toISOString().split('T')[0] : '';
                            apiFormattedTags += ` date:${start}..${end}`;
                        }

                        const src = uiSettings.source_site || "danbooru";
                        const dedup = uiSettings.gelbooru_dedup_mode || "off";
                        const selectedRatings = getSelectedRatings();
                        /* 收藏夹 / 作者模式下分级锁死，这里一并按"全部"发，避免旧勾选把结果筛空 */
                        const sendAll = (favoritesLocked || Boolean(authorTag))
                            ? true
                            : (selectedRatings.length === 0 || selectedRatings.length === RATING_VALUES.length);
                        const ratingForServer = sendAll ? "" : selectedRatings.join(",");
                        const loadLimit = sgBatchSize(); // 1 批/次 = 首屏张数
                        // 游标分页：D站始终用游标；G站仅当 dedup 非 off 时。
                        // G站游标续拉必须回到 pid=0，否则从高页跳转后会叠加页偏移。
                        const useCursor = src === "danbooru" || (src === "gelbooru" && dedup !== "off");
                        const hasCursor = useCursor && Boolean(lastPostId);
                        const gelbooruCursorMode = src === "gelbooru" && dedup !== "off";
                        const apiPage = gelbooruCursorMode && hasCursor ? 1 : requestPage;
                        logger.info(`[fetchAndRender] API参数: src=${src} dedup=${dedup} logicalPage=${requestPage} apiPage=${apiPage} limit=${loadLimit} before_id=${lastPostId} reset=${reset}`);
                        const params = new URLSearchParams({
                            "source": src,
                            "gelbooru_display_all_site_content": uiSettings.gelbooru_display_all_site_content ? "1" : "0",
                            "gelbooru_dedup_mode": dedup,
                            "search[tags]": apiFormattedTags.trim(),
                            "search[rating]": ratingForServer,
                            limit: String(loadLimit),
                            page: String(apiPage),
                        });

                        if (hasCursor) {
                            params.set("before_id", lastPostId);
                            logger.info(`[fetchAndRender] 游标模式: before_id=${lastPostId}`);
                        } else {
                            logger.info(`[fetchAndRender] 无游标: useCursor=${useCursor} lastPostId=${lastPostId}`);
                        }

                        let newPosts;
                        let responseStatus = 200;
                        let rawText = "";
                        let pixNextPage = 0;
                        if (src === "civitai") {
                            /* C站：走自己的后端 API，归一成统一 post 结构。
                               跳页（startPageOverride / 上/下一页）通过 pageDelta 连续翻游标近似。 */
                            // reset 时从第 1 页连续翻到目标页；滚动续拉（非 reset）只需取下一页 1 次
                            const pageDelta = reset ? Math.max(0, (requestPage || 1) - 1) : 0;
                            if (reset) { civCursorStack = []; civNextCursor = null; }
                            try {
                                const civ = await fetchCivitaiPosts(requestController.signal, Math.min(pageDelta, 30));
                                newPosts = civ.posts;
                                // C站无更多游标时标记到底，避免无限续拉
                                if (!civ.nextCursor) endOfResults = true;
                                if (requestGeneration !== postsRequestGeneration) return;
                            } catch (civErr) {
                                if (civErr?.name === "AbortError") throw civErr;
                                logger.warn(`[fetchAndRender] C站取图失败:`, civErr?.message || civErr);
                                parseFailed = true;
                                newPosts = [];
                            }
                        } else if (src === "pixiv") {
                            /* P站：走 /malora_gallery/pixiv/works（最新 / 月榜 / 搜索 / 作者）或收藏列表。
                               每页 60 条，按 page 数字翻页；reset 时带 X-SG-Fresh 让后端跳过 10 分钟列表缓存。
                               分级筛选（通用版「分级」改动）由后端按标签过滤，前端负责自动跳过被滤空的页。 */
                            const pixAuthor = (typeof activeAuthorTag === "function") ? activeAuthorTag() : "";
                            const pixQ = (typeof pixivSearchInput !== "undefined" && pixivSearchInput) ? pixivSearchInput.value.trim() : "";
                            const pixSort = (typeof pixivSortSel !== "undefined" && pixivSortSel) ? pixivSortSel.value : "new";
                            const pixRange = (typeof pixivPeriodSel !== "undefined" && pixivPeriodSel) ? pixivPeriodSel.value : "all";
                            const pixRating = (typeof pixivRatingSel !== "undefined" && pixivRatingSel) ? pixivRatingSel.value : "";
                            try {
                                const pix = await fetchPixivPosts(requestController.signal, requestPage, {
                                    q: pixQ,
                                    sort: pixSort,
                                    timeRange: pixRange,
                                    author: pixAuthor,
                                    rating: pixRating,
                                    // 仅手动刷新按钮（第三参 opts.fresh）强制回源；
                                    // 初始化/切源/切筛选/改设置仍走缓存，否则浏览器刷新永远读不到缓存
                                    fresh: !!(opts && opts.fresh),
                                });
                                if (requestGeneration !== postsRequestGeneration) return;
                                newPosts = pix.posts || [];
                                if (pix.nextPage) pixNextPage = pix.nextPage;
                                if (pix.end) endOfResults = true;
                            } catch (pixErr) {
                                if (pixErr?.name === "AbortError") throw pixErr;
                                logger.warn(`[fetchAndRender] P站取图失败:`, pixErr?.message || pixErr);
                                responseStatus = pixErr?.status || 502;
                                rawText = String(pixErr?.message || pixErr);
                                newPosts = [pixErr?.galleryError || { error: String(pixErr?.message || pixErr) }];
                                // 首屏失败：停在错误卡上，等用户点刷新重试；别让 2s 轮询无限重打坏掉的接口
                                if (reset) endOfResults = true;
                            }
                        } else {
                            const response = await maFetch(`/malora_gallery/posts?${params}`, {
                                signal: requestController.signal,
                            });
                            responseStatus = response.status;
                            logger.info(`[fetchAndRender] 响应: status=${response.status}`);
                            rawText = await response.text();
                            if (requestGeneration !== postsRequestGeneration) return;

                            // 防御性 JSON 解析：后端偶发返回非 JSON（错误页/半截响应），此时不销毁已有内容
                            try {
                                newPosts = JSON.parse(rawText);
                            } catch (parseErr) {
                                logger.warn(`[fetchAndRender] 响应解析失败(status=${response.status})，本次跳过:`, parseErr?.message || parseErr);
                                parseFailed = true;
                                newPosts = [];
                            }
                        }
                        if (!Array.isArray(newPosts)) newPosts = [];

                        if (parseFailed) {
                            const parseError = {
                                error: `响应解析失败(status=${responseStatus})`,
                                error_info: {
                                    title: "响应解析失败",
                                    summary: `服务器返回了无法解析的响应(status=${responseStatus})。`,
                                    causes: ["后端可能返回了非 JSON 错误页、半截响应，或请求被代理/站点中间层改写。"],
                                    suggestions: ["刷新后重试。", "如果持续出现，请查看 ComfyUI 控制台日志。"],
                                    tip: "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。",
                                    details: {
                                        status: responseStatus,
                                        response_excerpt: rawText.slice(0, 800),
                                    },
                                },
                            };
                            if (reset) {
                                imageGrid.innerHTML = "";
                                renderErrorCell(parseError, requestPage);
                                return;
                            }
                            renderErrorCell(parseError, requestPage);
                            return;
                        }

                        // 先分离 error 占位格与正常 post
                        const errorPosts = newPosts.filter(p => p && p.error);
                        const normalRaw = newPosts.filter(p => !p || !p.error);
                        logger.info(`[fetchAndRender] 解析结果: total=${newPosts.length} error=${errorPosts.length} normalRaw=${normalRaw.length}`);

                        // 先去重（仅 cursor/pid 模式，G站 dedup=off 纯翻页不过滤）
                        const isGelbooruDedupOff = src === "pixiv" || (src === "gelbooru" && dedup === "off");
                        let freshRaw;
                        if (isGelbooruDedupOff) {
                            freshRaw = normalRaw;
                            logger.info(`[fetchAndRender] G站dedup=off纯翻页: seenPostIds跳过 normalRaw=${normalRaw.length}`);
                        } else {
                            const beforeCount = seenPostIds.size;
                            freshRaw = normalRaw.filter(p => !seenPostIds.has(String(p.id)));
                            freshRaw.forEach(p => seenPostIds.add(String(p.id)));
                            logger.info(`[fetchAndRender] 去重: seenPostIds从${beforeCount}到${seenPostIds.size} freshRaw=${freshRaw.length}`);
                        }

                        // 对正常格做过滤
                        const filteredPosts = freshRaw.filter(post => !isPostFiltered(post));

                        if (errorPosts.length > 0) {
                            const onlyErrors = normalRaw.length === 0;
                            if (onlyErrors) {
                                if (reset || posts.length === 0) {
                                    /* 首屏就拿不到图：只显示一行轻提示，不再把整块「排查面板」塞进界面 */
                                    const errTitle = formatGalleryError(errorPosts[0]).title || "加载失败";
                                    imageGrid.innerHTML = statusHTML('empty', errTitle + "，请稍后刷新重试", 'lywma-danbooru-status');
                                    endOfResults = true;
                                    return;
                                }
                                /* 已有内容时续拉失败：给轻提示 + 退避，连续失败则熔断长冷却，
                                   到点由 2s 轮询自动探活（不会无限刷同一游标）。 */
                                const result = noteFetchFailure(errorPosts[0]?.error);
                                reportFetchFailure(result, "这一批没取到");
                                return;
                            }
                            logger.warn(`[fetchAndRender] 本批含 ${errorPosts.length} 个错误占位，正常图照渲染，错误占位直接忽略`);
                        }
                        if (normalRaw.length > 0) noteFetchSuccess();

                        if (newPosts.length === 0 && errorPosts.length === 0) {
                            endOfResults = true;
                            logger.info(`[fetchAndRender] → endOfResults=置true (newPosts=0 errorPosts=0)`);
                            if (reset) {
                                imageGrid.innerHTML = statusHTML('empty', t('noResults'), 'lywma-danbooru-status');
                            } else {
                                // 非首次：不销毁已加载内容，只轻提示"到底了"。
                                // 这里不是请求失败，别再套错误卡（错误卡会显示成红色
                                // 「请求失败 + 可能原因」，把"翻到底"误导成网络故障）。
                                showToast("没有更多了", "info");
                            }
                            return;
                        }

                        logger.info(`[fetchAndRender] 过滤后: freshRaw->filteredPosts=${filteredPosts.length}/${freshRaw.length}`);

                        if (filteredPosts.length === 0 && freshRaw.length === 0 && reset && errorPosts.length === 0) {
                            logger.info(`[fetchAndRender] reset无结果, 显示noResults`);
                            imageGrid.innerHTML = statusHTML('empty', t('noResults'), 'lywma-danbooru-status');
                            return;
                        }

                        // 确保即使在 cursor 模式下过滤掉了所有正常图片也能推进游标
                        if (normalRaw.length > 0) {
                            lastPostId = normalRaw[normalRaw.length - 1].id;
                            logger.debug(`[fetchAndRender] 更新lastPostId=${lastPostId}`);
                        } else {
                            logger.warn(`[fetchAndRender] normalRaw为空, lastPostId不变=${lastPostId}`);
                        }

                        // currentPage 表示下一批的逻辑页码；底层游标请求可使用不同的 API 页码。
                        // P站分级过滤可能自动跳过了若干空白页，以它返回的下一页为准。
                        currentPage = (src === "pixiv" && pixNextPage > 0) ? pixNextPage : (requestPage + 1);
                        logger.debug(`[fetchAndRender] next logical page → ${currentPage}`);

                        /* 收藏夹模式下当前页的图本身就是收藏：把它们补进 userFavorites，
                           否则本地收藏列表不全时，切到历史模式这些图会误显示成“未收藏”。 */
                        try {
                            const favTagNow = currentFavoriteTag();
                            const inCivFavView = ((uiSettings.source_site === "civitai") && civFavoritesMode)
                                || ((uiSettings.source_site === "pixiv") && pixivFavoritesMode);
                            if (inCivFavView || (hasFavoriteAuth() && favTagNow && (searchInput.value || "").includes(favTagNow))) {
                                let added = false;
                                for (const p of filteredPosts) {
                                    const pid = String(p && p.id);
                                    if (pid && pid !== "undefined" && !userFavorites.includes(pid)) {
                                        userFavorites.push(pid);
                                        added = true;
                                    }
                                }
                                if (added) maSpace.__sgUserFavoritesDirty = true;
                            }
                        } catch (e) { /* 忽略 */ }

                        posts.push(...filteredPosts);
                        filteredPosts.forEach(post => renderPost(post, requestPage));
                        restoreSelectionMarks();
                        if (modeReturnRestore) {
                            /* 退出模式按钮回到普通视图：滚回进入前选中的卡片 / 浏览位置 */
                            const mem = modeReturnRestore;
                            modeReturnRestore = null;
                            applyModeReturnRestore(mem);
                        }
                        logger.info(`[fetchAndRender] 渲染${filteredPosts.length}张, 总posts=${posts.length}`);

                        // 渲染后回收最老端，维持滑动窗口(浏览多少回收多少)
                        recycleOldItems();

                        // 去重陷阱检测：仅当启用 seenPostIds 过滤时启用（非纯翻页模式）
                        // 热度/收藏数排序结果会漂移，单批全重复不等于到底：攒够连续
                        // ALL_DUPLICATE_LIMIT 批全重复才停，否则只跳过这批继续往后翻。
                        const isDedupOff = src === "pixiv" || (src === "gelbooru" && dedup === "off");
                        if (normalRaw.length > 0 && freshRaw.length > 0) {
                            consecutiveAllDuplicateBatches = 0; // 有新图，重置连续计数
                        }
                        if (!isDedupOff && freshRaw.length === 0 && normalRaw.length > 0 && !reset) {
                            consecutiveAllDuplicateBatches += 1;
                            if (consecutiveAllDuplicateBatches >= ALL_DUPLICATE_LIMIT) {
                                endOfResults = true;
                                logger.warn(`[fetchAndRender] ★去重陷阱触发★ 连续${consecutiveAllDuplicateBatches}批全重复, 判定到底 page=${currentPage}`);
                                return;
                            }
                            logger.warn(`[fetchAndRender] 整批重复(${consecutiveAllDuplicateBatches}/${ALL_DUPLICATE_LIMIT})，继续翻页 page=${currentPage}`);
                        }
                        if (isGelbooruDedupOff) {
                            logger.debug(`[fetchAndRender] G站纯翻页: 跳过去重陷阱`);
                        }

                        // Filter-cascade guard
                        if (filteredPosts.length === 0 && !reset) {
                            logger.warn(`[fetchAndRender] filteredPosts空(非reset), 延迟1.5s后重试`);
                            await new Promise(r => setTimeout(r, 1500));
                        }

                    } catch (e) {
                        if (e?.name === "AbortError" || requestGeneration !== postsRequestGeneration) {
                            logger.debug(`[fetchAndRender] superseded request ignored`);
                            return;
                        }
                        logger.error(`[fetchAndRender] 异常: ${e.message}`);
                        // 首次加载→整屏错误；滚动续拉→保留内容+加错误格
                        const requestError = {
                                error: `请求失败: ${e.message}`,
                                error_info: {
                                    title: "图库请求失败",
                                    summary: `图库请求失败：${e.message}`,
                                    causes: ["浏览器请求 ComfyUI 后端失败，或前端处理响应时出现异常。"],
                                    suggestions: ["刷新页面后重试。", "查看浏览器控制台和 ComfyUI 控制台日志。"],
                                    tip: "看不懂也没关系，把详情复制给 AI 问问，它会帮你翻译成大白话。",
                                    details: { raw_exception: `${e.name || "Error"}: ${e.message || e}` },
                                },
                        };
                        if (reset) {
                            imageGrid.innerHTML = "";
                            renderErrorCell(requestError, requestPage);
                        } else {
                            logger.warn('[fetchAndRender] 加载失败，保留已有内容:', e?.message || e);
                            if (posts.length > 0) {
                                /* 同样不塞错误卡，只提示并退避/熔断重试 */
                                const result = noteFetchFailure(e?.message);
                                reportFetchFailure(result, "加载失败");
                            } else {
                                renderErrorCell(requestError, requestPage);
                            }
                        }
                    } finally {
                        if (requestGeneration !== postsRequestGeneration) return;
                        isLoading = false;
                        if (activePostsController === requestController) activePostsController = null;
                        logger.info(`[fetchAndRender] finally: isLoading=置false endOfResults=${endOfResults} parseFailed=${parseFailed}`);
                        hideRefreshLoading();
                        const indicator = imageGrid.querySelector('.lywma-danbooru-loading');
                        if (indicator) indicator.remove();
                        updateCurrentPageIndicator();
                        // 每次加载完成后检查是否需要补充更多（maybeLoadMore）
                        if (!endOfResults && !parseFailed) {
                            logger.info(`[fetchAndRender] finally → 调用maybeLoadMore`);
                            maybeLoadMore();
                            scheduleIdlePrefetch();
                        } else {
                            logger.warn(`[fetchAndRender] finally → 跳过maybeLoadMore: endOfResults=${endOfResults} parseFailed=${parseFailed}`);
                        }
                    }
                };

                /* C站控件防抖重载：快速连改多个筛选/搜索时，300ms 内的多次触发合并为一次；
                   并立即 abort 正在飞行的旧请求，避免旧请求结果覆盖新请求导致空列表。 */
                let civReloadTimer = 0;
                const scheduleCivReload = () => {
                    const site = uiSettings.source_site;
                    if (site !== "civitai" && site !== "pixiv") return;
                    clearTimeout(civReloadTimer);
                    // 立即取消旧请求（fetchAndRender 内部的 generation 检查也会丢弃旧结果）
                    try { activePostsController?.abort(); } catch (e) { /* 忽略 */ }
                    civReloadTimer = setTimeout(() => fetchAndRender(true), 300);
                };

                /* 补货阈值：前方剩余未看卡片少于此数才取下一批。
                   以前是 preload_count(默认 80) → 一开页就自动连拉 3 页 122 张；
                   现在按批次大小取 1/3（20 张/批 → 6 张，约两行），
                   没滚到底附近绝不提前拉，也不再有"逐页连拉"的雪崩。 */
                const sgBufferTarget = () => Math.max(2, Math.round(sgBatchSize() / 3));

                /* 静默预取：当前这批图都出完之后、用户停手 900ms，悄悄再取一批。
                   这样往下滚时新卡片已经在 DOM 里，图也有大半在缓存，
                   滚动不再"一滚就等"。每批只预取一次，且最多领先 2 批。 */
                let idlePrefetchTimer = 0;
                function cancelIdlePrefetch() { clearTimeout(idlePrefetchTimer); idlePrefetchTimer = 0; }
                function scheduleIdlePrefetch() {
                    cancelIdlePrefetch();
                    if (endOfResults) return;
                    idlePrefetchTimer = setTimeout(() => {
                        idlePrefetchTimer = 0;
                        if (isLoading || endOfResults) return;
                        if (Date.now() < fetchBackoffUntil) return; /* 失败退避中，别抢在轮询前重试 */
                        if (typeof document !== "undefined" && document.hidden) return;
                        if (!imageGrid.isConnected || imageGrid.clientHeight === 0) return;
                        const pendingImgs = imageGrid.querySelectorAll("img.sg-img-pending").length;
                        if (pendingImgs > 0) { scheduleIdlePrefetch(); return; }
                        const ahead = posts.length - Math.floor(posts.length * Math.min(1, (imageGrid.scrollTop + imageGrid.clientHeight) / Math.max(1, imageGrid.scrollHeight)));
                        if (ahead > sgBatchSize() * 2) return; /* 已经领先太多，不预取 */
                        logger.info(`[idlePrefetch] 静默预取一批 ahead=${ahead}`);
                        fetchAndRender(false);
                    }, 900);
                }

                /* 自愈看门狗：如果面板迟迟一个卡片都没有（例如服务端重启把请求掐断、
                   isLoading 卡死、首屏请求被丢弃），5 秒后自动重来一次，最多两次。
                   避免出现"面板一片空白、也不报错、也不加载"的死状态。 */
                let watchdogRetries = 0;
                function armEmptyWatchdog(reset = false) {
                    if (reset) watchdogRetries = 0;
                    setTimeout(() => {
                        if (watchdogRetries >= 2) return;
                        if (isLoading) { armEmptyWatchdog(); return; }
                        if (Date.now() < fetchBackoffUntil) { armEmptyWatchdog(); return; } /* 熔断/退避冷却中，别抢跑 */
                        if (posts.length > 0) return;
                        if (imageGrid.querySelector(".lywma-danbooru-image-wrapper")) return;
                        if (imageGrid.querySelector(".lywma-danbooru-error-cell")) return;
                        /* 节点已从画布摘除（切工作流时旧实例可能还挂着 watchdog）就别再救了，
                           否则旧节点的重试会和新节点的首屏加载叠加，加剧刷新按钮闪烁。 */
                        if (!imageGrid.isConnected) return;
                        watchdogRetries++;
                        logger.warn(`[watchdog] 面板为空且不在加载，自动重试第 ${watchdogRetries} 次`);
                        isLoading = false;
                        fetchAndRender(true);
                    }, 5000);
                }

                const maybeLoadMore = () => {
                    if (pixivCollectionView) return;
                    if (isLoading || endOfResults) {
                        logger.warn(`[maybeLoadMore] 跳过: isLoading=${isLoading} endOfResults=${endOfResults}`);
                        return;
                    }
                    /* 上次失败后的退避期内不重试，避免连续失败把上游/错误卡刷爆 */
                    if (Date.now() < fetchBackoffUntil) {
                        logger.debug(`[maybeLoadMore] 退避中，剩余 ${Math.ceil((fetchBackoffUntil - Date.now()) / 1000)}s`);
                        return;
                    }
                    /* 布局未就绪（切回工作流瞬间容器还没排出版面）时 scrollHeight=0，
                       viewedCount 恒为 0 → aheadBuffer 恒为 0 → 每次轮询都误判"缓冲不足"
                       反复触发 fetchAndRender —— 表现为刷新按钮疯狂闪烁。等真实布局出来再判断。 */
                    if (!imageGrid.isConnected || imageGrid.scrollHeight === 0 || imageGrid.clientHeight === 0) {
                        logger.debug(`[maybeLoadMore] 跳过: 网格未完成布局 (scrollHeight=${imageGrid.scrollHeight})`);
                        return;
                    }
                    const bufferTarget = sgBufferTarget();
                    const scrollH = imageGrid.scrollHeight;
                    let viewedCount = 0;
                    if (scrollH > 0) {
                        const viewedRatio = Math.min(1, (imageGrid.scrollTop + imageGrid.clientHeight) / scrollH);
                        viewedCount = Math.floor(posts.length * viewedRatio);
                    }                    const aheadBuffer = posts.length - viewedCount;
                    logger.info(`[maybeLoadMore] posts=${posts.length} viewedCount=${viewedCount} aheadBuffer=${aheadBuffer} bufferTarget=${bufferTarget}`);
                    if (aheadBuffer < bufferTarget) {
                        logger.info(`[maybeLoadMore] trigger: aheadBuffer=${aheadBuffer}<${bufferTarget}`);
                        setTimeout(() => fetchAndRender(false), 0);
                    } else {
                        logger.debug(`[maybeLoadMore] skip: aheadBuffer=${aheadBuffer}>=${bufferTarget}`);
                    }
                };

                // 2 秒定时轮询检查前方缓冲，不够就自动补货
                // 定时器 id 记到节点上，切走/切回时必须清理：否则旧节点的定时器
                // 仍在跑，新节点又建一个，多个轮询叠加会反复触发 fetchAndRender，
                // 表现为"切回时刷新按钮疯狂闪烁、评分闪成全部"。
                const bufferPollTimer = setInterval(() => {
                    // 多个画廊节点同时存在时，只让当前在视口内的节点检查补货；隐藏/拖出屏幕的节点不白跑
                    if (document.hidden || !imageGrid.isConnected) return;
                    // 正在拖动画布/滚轮缩放时不做补货检查与渲染，避免和每帧平移抢主线程
                    if (performance.now() < (maSpace.__sgCanvasBusyUntil || 0)) return;
                    const gridRect = imageGrid.getBoundingClientRect();
                    if (gridRect.width === 0 || gridRect.height === 0) return;
                    if (gridRect.bottom < -200 || gridRect.top > window.innerHeight + 200
                        || gridRect.right < 0 || gridRect.left > window.innerWidth) return;
                    logger.debug(`[setInterval] tick`);
                    maybeLoadMore();
                }, 2000);
                try { (this.__sgDanIntervals || (this.__sgDanIntervals = [])).push(bufferPollTimer); } catch (e) { /* 忽略 */ }

                const resizeGrid = () => {
                    // 已接入统一网格（sg_grid.js，绝对定位瀑布流）时卡片位置由它自己维护，
                    // 这里再逐张读 img.clientHeight、写 gridRowEnd 只会造成整页强制回流，
                    // 多开几个画廊节点时尤其卡，直接跳过。
                    if (imageGrid.classList.contains("sg-gallery-grid")) return;
                    try {
                        const cs = window.getComputedStyle(imageGrid);
                        const rowGap = parseInt(cs.getPropertyValue('grid-row-gap')) || parseInt(cs.rowGap) || 5;
                        const rowHeight = parseInt(cs.getPropertyValue('grid-auto-rows')) || 1;

                        Array.from(imageGrid.children).forEach((wrapper) => {
                            const img = wrapper.querySelector('img');
                            if (img && img.clientHeight > 0) {
                                const spans = Math.ceil((img.clientHeight + rowGap) / (rowHeight + rowGap));
                                wrapper.style.gridRowEnd = `span ${spans}`;
                            }
                        });
                    } catch (e) {
                        // 计算失败不影响主体流程
                    }
                }

                // Pre-reserve grid space from post dimensions so rate-limited async loads
                // don't cause the waterfall to jump every time an image arrives.
                let cachedColumnWidth = 0;
                const getColumnWidth = () => {
                    if (cachedColumnWidth > 0) return cachedColumnWidth;
                    try {
                        const cs = window.getComputedStyle(imageGrid);
                        const template = cs.gridTemplateColumns;
                        if (template && template !== 'none') {
                            const cols = template.split(' ');
                            const px = parseFloat(cols[0]);
                            if (px > 0) cachedColumnWidth = px;
                        }
                    } catch (e) {}
                    return cachedColumnWidth || 150; // grid 未 layout 时保底 150px
                };
                const computeSpanFromDims = (imgW, imgH) => {
                    const colW = getColumnWidth();
                    if (!colW || !imgW || !imgH) return 0;
                    const cs = window.getComputedStyle(imageGrid);
                    const rowGap = parseInt(cs.gridRowGap) || parseInt(cs.rowGap) || 5;
                    const rowHeight = parseInt(cs.gridAutoRows) || 1;
                    const renderedH = colW * (imgH / imgW);
                    return Math.ceil((renderedH + rowGap) / (rowHeight + rowGap));
                };
                // Coalesce rapid onload calls (rate-limited loads fire 200ms apart; batching
                // to one reflow per frame avoids N² layout work as the page fills in).
                let resizeGridTimer = null;
                const scheduleResizeGrid = () => {
                    if (resizeGridTimer) return;
                    resizeGridTimer = requestAnimationFrame(() => {
                        resizeGridTimer = null;
                        resizeGrid();
                    });
                };

                // DOM 滑动窗口回收：保留最近 ~100 页(4200张)，超出后从最老端回收，
                // "浏览多少回收多少"。posts 数组与 imageGrid 子节点同序一一对应，
                // 必须同步缩短前缀，否则补货比例(maybeLoadMore)和选中查找(Queue)会错位。
                const MAX_KEPT_ITEMS = 6000; // 更大的预取窗口下保留更多卡片，避免回收抖动
                const recycleOldItems = () => {
                    try {
                        const children = imageGrid.children;
                        const overflow = children.length - MAX_KEPT_ITEMS;
                        if (overflow <= 0) return;

                        // 记录回收前、当前视口顶端那个元素的位置，用于事后补偿滚动
                        const gridTop = imageGrid.getBoundingClientRect().top;
                        let anchorEl = null, anchorOffset = 0;
                        for (const c of children) {
                            const r = c.getBoundingClientRect();
                            if (r.bottom - gridTop > 0) { // 第一个底边进入视口的元素
                                anchorEl = c;
                                anchorOffset = r.top - gridTop; // 相对网格顶端的偏移
                                break;
                            }
                        }

                        let removed = 0;
                        // 从最老端逐个回收，遇到视口锚点或选中项即停(保护视口内容与用户选择)
                        while (removed < overflow) {
                            const el = imageGrid.firstElementChild;
                            if (!el || el === anchorEl) break;
                            if (el.classList && el.classList.contains('selected')) break;
                            imageGrid.removeChild(el);
                            removed++;
                        }
                        if (removed <= 0) return;

                        // 同步缩短 posts 前缀，保持与 DOM 对齐
                        posts.splice(0, removed);

                        // 补偿滚动位置：回收后用锚点重新定位，避免视口跳动
                        if (anchorEl && anchorEl.isConnected) {
                            const newTop = anchorEl.getBoundingClientRect().top - imageGrid.getBoundingClientRect().top;
                            imageGrid.scrollTop += (newTop - anchorOffset);
                        }
                        logger.info(`[recycle] 回收${removed}张, 剩余DOM=${imageGrid.children.length} posts=${posts.length}`);
                    } catch (e) {
                        logger.warn(`[recycle] 回收异常: ${e?.message || e}`);
                    }
                };

                const showEditPanel = (post) => {
                    markActive();
                    // 在打开编辑面板时，检查当前图像是否被选中
                    // 强制将当前编辑的图像设置为选中状态，并更新 selectionWidget
                    const currentSelectedElement = imageGrid.querySelector('.lywma-danbooru-image-wrapper.selected');
                    if (currentSelectedElement && currentSelectedElement.dataset.postId && currentSelectedElement.dataset.postId != post.id) { // 检查 dataset.postId 是否存在
                        currentSelectedElement.classList.remove('selected');

                    }
                    const targetWrapper = imageGrid.querySelector(`.lywma-danbooru-image-wrapper[data-post-id="${post.id}"]`);
                    if (targetWrapper) {
                        targetWrapper.classList.add('selected');
                        // 触发一次点击事件来更新 selectionWidget
                        // 注意：这里直接调用 onclick 可能会导致事件冒泡问题，
                        // 更好的方式是直接更新 selectionWidget 的值
                        // targetWrapper.querySelector('img').click();
                        // 而是直接更新 selectionWidget
                        updateSelectionData();
                    }
                    const isPostCurrentlySelected = true; // 因为我们已经强制选中了


                    if (!temporaryTagEdits[post.id]) {
                        // Create a deep copy for editing if it doesn't exist
                        temporaryTagEdits[post.id] = JSON.parse(JSON.stringify(post));
                    }
                    const editablePost = temporaryTagEdits[post.id];

                    // Panel container
                    const panel = $el("div.lywma-danbooru-edit-panel", {
                        style: {
                            position: "fixed", top: "0", left: "0", width: "100%", height: "100%",
                            backgroundColor: "rgba(0, 0, 0, 0.7)", zIndex: "10001",
                            display: "flex", alignItems: "center", justifyContent: "center"
                        }
                    });

                    // Panel content
                    const content = $el("div.lywma-danbooru-edit-panel-content", {
                        style: {
                            backgroundColor: "var(--comfy-menu-bg)", border: "1px solid var(--input-border-color)",
                            borderRadius: "12px", padding: "20px", width: "700px", maxWidth: "90vw",
                            maxHeight: "80vh", display: "flex", flexDirection: "column",
                            boxShadow: "0 8px 32px rgba(0, 0, 0, 0.3)"
                        }
                    });

                    // Title
                    const titleBar = $el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "15px" } }, [
                        $el("h2", { textContent: t('editPanelTitle'), style: { margin: "0", color: "var(--comfy-input-text)", fontSize: "1.3em" } }),
                        $el("button.lywma-danbooru-edit-panel-close-button", {
                            innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`,
                            title: t('close'),
                            onclick: () => closePanel(isPostCurrentlySelected) // 将捕获到的选中状态传递给 closePanel
                        })
                    ]);

                    const tagsContainer = $el("div.lywma-danbooru-edit-tags-container", { style: { overflowY: "auto", flex: "1", paddingRight: "10px" } });

                    const closePanel = async (wasSelectedOnOpen) => { // 接收打开面板时的选中状态
                        panel.remove();
                        const currentPostInArray = posts.find(p => p.id == post.id); // 获取posts数组中最新的post数据
                        if (!currentPostInArray) {
                            return;
                        }

                        // 准备数据，如果被编辑过则使用临时数据
                        let postDataToRender = temporaryTagEdits[post.id];

                        // 获取原始数据，用于比较
                        const originalPost = originalPostCache[post.id];

                        // 检查是否有实际编辑
                        let hasActualEdits = false;
                        if (postDataToRender && originalPost) {
                            const categories = ["artist", "copyright", "character", "general", "meta"];
                            for (const category of categories) {
                                if (!compareTagStrings(originalPost[`tag_string_${category}`], postDataToRender[`tag_string_${category}`])) {
                                    hasActualEdits = true;
                                    break;
                                }
                            }
                            if (!hasActualEdits && !compareTagStrings(originalPost.tag_string, postDataToRender.tag_string)) {
                                hasActualEdits = true;
                            }
                        }

                        if (hasActualEdits) {
                            // 如果有实际编辑，用编辑后的数据更新posts数组
                            const postIndex = posts.findIndex(p => p.id == post.id);
                            if (postIndex !== -1) {
                                posts[postIndex] = JSON.parse(JSON.stringify(postDataToRender)); // 确保深拷贝
                            }
                        } else {
                            // 如果没有实际编辑，清理临时副本
                            temporaryTagEdits[post.id] = undefined;
                            postDataToRender = currentPostInArray; // 确保渲染时使用 posts 数组中的当前数据
                        }

                        // 重新渲染该post
                        const oldPostElement = imageGrid.querySelector(`.lywma-danbooru-image-wrapper[data-post-id="${post.id}"]`);

                        const postIndex = posts.findIndex(p => p.id == post.id);
                        const newPostElement = createPostElement(posts[postIndex], oldPostElement?.dataset.galleryPage); // 使用 posts 数组中的最新数据
                        if (newPostElement) {
                            if (oldPostElement && oldPostElement.parentNode) {
                                oldPostElement.parentNode.replaceChild(newPostElement, oldPostElement);
                            } else {
                                imageGrid.prepend(newPostElement);
                            }
                            resizeGrid();
                            /* 关键修复：新卡是全新 DOM，__sgLane/__sgX/__sgY 全丢，且
                               layoutAbs 会因"列数+数量+高度签名"未变而提前 return
                               （replaceChild 不改变子节点数），导致新卡停在左上角 (0,0)
                               被第一张卡盖住——表现为"关闭编辑弹窗后图片消失"。
                               这里清掉签名并强制重排一次，让新卡归位。 */
                            imageGrid.__sgSig = "";
                            try { layoutAbs(imageGrid, true); } catch (e) { /* 兜底：布局失败不影响主体 */ }
                        } else {
                            /* createPostElement 返回 null（post 数据缺 preview_file_url 等）
                               ——绝不能 remove 旧卡，否则图直接消失。保留原卡。 */
                            if (!oldPostElement) { /* 无旧卡也无新卡，什么都不做 */ }
                        }

                        // 无论是否编辑，如果打开面板时是选中状态，都强制更新selectionWidget和选中样式
                        if (wasSelectedOnOpen) {
                            // 重新给新元素添加选中状态
                            if (newPostElement) {
                                newPostElement.classList.add('selected');

                            }
                            updateSelectionData();
                        } else if (uiSettings.multi_select_enabled) { // 如果打开面板时未选中，则清除所有选中的图像和提示词
                            // 单选模式保留原来选中的卡片，不清空（单选始终要有一张选中）

                            imageGrid.querySelectorAll('.lywma-danbooru-image-wrapper.selected').forEach(w => {

                                w.classList.remove('selected');
                            });
                            if (nodeInstance && nodeInstance.widgets) {
                                const selectionWidget = nodeInstance.widgets.find(w => w.name === "selection_data");
                                if (selectionWidget) {
                                    selectionWidget.value = JSON.stringify({});
                                    selectionWidget.callback();

                                }
                            }
                        }

                        // 重新计算 isTrulyEdited 状态并更新指示器 (这里调用 updateEditedStatus 会基于新的逻辑进行判断)
                        // 注意：这里不再需要手动删除 temporaryTagEdits，因为 updateEditedStatus 会在判断为未编辑时将其设置为 undefined
                        let indicator = newPostElement ? newPostElement.querySelector('.lywma-danbooru-edited-indicator') : null;
                        if (newPostElement) {
                            // 确保 newPostElement 已经添加到 DOM 中，updateEditedStatus 才能找到 indicator
                            // 或者直接传递 isTrulyEdited 状态
                            updateEditedStatus(newPostElement, post.id); // 调用更新函数
                        }
                    };

                    content.appendChild(titleBar);
                    content.appendChild(tagsContainer);

                    // Add a footer for action buttons
                    const editPanelFooter = $el("div", {
                        style: {
                            display: "flex",
                            justifyContent: "flex-end", // Changed to align items to the end (right)
                            alignItems: "center",
                            marginTop: "15px",
                            paddingTop: "15px",
                            borderTop: "1px solid var(--input-border-color)",
                            gap: "10px", // Add some gap between buttons
                        }
                    });

                    // "Copy Tags to Clipboard" button
                    const copyTagsButton = $el("button", {
                        innerHTML: `📋 ${t('copyTags')}`,
                        style: {
                            padding: "8px 15px",
                            border: "1px solid #7B68EE",
                            borderRadius: "6px",
                            backgroundColor: "transparent",
                            color: "#7B68EE",
                            cursor: "pointer",
                            fontSize: "14px",
                            fontWeight: "500",
                            transition: "all 0.2s ease"
                        },
                        onclick: async () => {
                            // Collect selected categories from checkboxes
                            const selectedCategoriesCheckboxes = panel.querySelectorAll('.lywma-danbooru-edit-category-checkbox:checked');
                            const selectedCategoriesToCopy = Array.from(selectedCategoriesCheckboxes).map(cb => cb.name);

                            const postToCopy = temporaryTagEdits[post.id] || post;
                            const formattedTags = buildPromptForPost(postToCopy, selectedCategoriesToCopy);

                            if (formattedTags) {
                                try {
                                    await navigator.clipboard.writeText(formattedTags);
                                    showToast(t('copyTagsSuccess'), 'success', copyTagsButton);
                                } catch (err) {
                                    showToast(t('copyTagsFail'), 'error', copyTagsButton);
                                    logger.error('Failed to copy: ', err);
                                }
                            } else {
                                showToast(t('noTagsToCopy'), 'info', copyTagsButton);
                            }
                        }
                    });
                    editPanelFooter.appendChild(copyTagsButton);

                    // "Reset Tags" button (moved and restyled)
                    const resetTagsButton = $el("button.lywma-danbooru-reset-tags-button", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg> ${t('resetTags')}`,
                        title: t('resetTags'),
                        onclick: async () => {
                            // 1. 从缓存中获取原始post数据
                            const originalPostData = originalPostCache[post.id];

                            if (originalPostData) {
                                // 2. Update posts array with original data
                                const postIndex = posts.findIndex(p => p.id === post.id);
                                if (postIndex !== -1) {
                                    posts[postIndex] = JSON.parse(JSON.stringify(originalPostData)); // 确保深拷贝
                                }

                                // 3. Clear temporaryTagEdits for this post
                                temporaryTagEdits[post.id] = undefined;

                                // 4. Re-render tags in the panel with the original data
                                renderTagsInPanel(tagsContainer, originalPostData, panel);

                                // 5. Update "edited" indicator on the main grid item
                                const wrapperElement = imageGrid.querySelector(`.lywma-danbooru-image-wrapper[data-post-id="${post.id}"]`);
                                if (wrapperElement) {
                                    updateEditedStatus(wrapperElement, originalPostData.id);
                                }

                                // 6. Update selectionWidget if the post is currently selected
                                if (isPostCurrentlySelected) {
                                    updateSelectionData();
                                }
                                showToast(t('resetTags') + '成功', 'success', resetTagsButton);
                            } else {
                                // 如果缓存中没有原始数据，尝试从服务器获取一次
                                const fetchedOriginalPost = await fetchOriginalPost(post.id);
                                if (fetchedOriginalPost) {
                                    originalPostCache[post.id] = JSON.parse(JSON.stringify(fetchedOriginalPost)); // 缓存获取到的数据
                                    // 再次调用自身，以使用缓存中的数据进行重置
                                    showToast('已从服务器获取原始标签，请再次点击重置。', 'info', resetTagsButton);
                                    // 重新渲染面板
                                    renderTagsInPanel(tagsContainer, originalPostCache[post.id], panel);
                                } else {
                                    showError('未能获取原始标签，请检查网络或稍后重试。', false, resetTagsButton);
                                }
                            }
                        }
                    });
                    editPanelFooter.appendChild(resetTagsButton);

                    content.appendChild(editPanelFooter);
                    panel.appendChild(content);

                    // Close panel when clicking background
                    panel.addEventListener('click', (e) => {
                        if (e.target === panel) {
                            closePanel();
                        }
                    });

                    document.body.appendChild(panel);

                    renderTagsInPanel(tagsContainer, editablePost, panel);
                };

                const renderTagsInPanel = async (tagsContainer, postData, panel) => {
                    tagsContainer.innerHTML = ''; // Clear existing tags

                    const createClickableTagSpan = (tag, category, translation = null) => {
                        const displayText = translation ? `${tag} [${translation}]` : tag;
                        const span = $el("span", {
                            textContent: displayText,
                            className: `lywma-danbooru-tooltip-tag lywma-danbooru-clickable-tag tag-category-${category}`,
                        });

                        const removeExistingMenus = () => {
                            document.querySelectorAll('.lywma-danbooru-tag-context-menu').forEach(menu => menu.remove());
                        };

                        span.addEventListener('click', (e) => {
                            e.stopPropagation();
                            removeExistingMenus();

                            const menu = $el("div.lywma-danbooru-tag-context-menu", {
                                style: {
                                    position: 'absolute',
                                    zIndex: '10002',
                                    backgroundColor: 'var(--comfy-menu-bg)',
                                    border: '1px solid var(--input-border-color)',
                                    borderRadius: '6px',
                                    boxShadow: '0 2px 10px rgba(0,0,0,0.3)',
                                    padding: '5px',
                                }
                            });

                            const searchOption = $el("div.lywma-danbooru-context-menu-item", {
                                textContent: '🔍 ' + t('search'),
                                onclick: () => {
                                    const currentVal = searchInput.value.trim();
                                    const apiTag = tag.replace(/\s+/g, '_');
                                    let newValue;
                                    if (currentVal && !/,\s*$/.test(currentVal)) {
                                        newValue = `${currentVal}, ${apiTag}, `;
                                    } else if (currentVal) {
                                        newValue = `${currentVal} ${apiTag}, `;
                                    } else {
                                        newValue = `${apiTag}, `;
                                    }
                                    searchInput.value = newValue;
                                    searchInput.dispatchEvent(new Event('input'));
                                    fetchAndRender(true);
                                    menu.remove();
                                }
                            });

                            const deleteOption = $el("div.lywma-danbooru-context-menu-item", {
                                textContent: '🗑️ ' + t('delete'),
                                onclick: () => {
                                    const tagStringKey = `tag_string_${category}`;
                                    if (postData[tagStringKey]) {
                                        const tags = postData[tagStringKey].split(' ');
                                        const index = tags.indexOf(tag);
                                        if (index > -1) {
                                            tags.splice(index, 1);
                                            postData[tagStringKey] = tags.join(' ');
                                        }
                                    } else if (category === "general" && postData.tag_string) {
                                        const tags = postData.tag_string.split(' ');
                                        const index = tags.indexOf(tag);
                                        if (index > -1) {
                                            tags.splice(index, 1);
                                            postData.tag_string = tags.join(' ');
                                        }
                                    }
                                    // 强制重新渲染以更新状态
                                    renderTagsInPanel(tagsContainer, temporaryTagEdits[postData.id] || postData, panel);
                                    menu.remove();
                                }
                            });

                            menu.appendChild(searchOption);
                            menu.appendChild(deleteOption);

                            document.body.appendChild(menu);

                            const rect = span.getBoundingClientRect();
                            menu.style.left = `${rect.left}px`;
                            menu.style.top = `${rect.bottom + 5}px`;

                            const closeMenuHandler = (event) => {
                                if (!menu.contains(event.target)) {
                                    menu.remove();
                                    document.removeEventListener('click', closeMenuHandler, true);
                                }
                            };
                            document.addEventListener('click', closeMenuHandler, true);
                        });

                        return span;
                    };

                    const categoryOrder = TAG_CATEGORY_ORDER;
                    const categorizedTags = buildCategorizedTagLists(postData);
                    const allTags = Array.from(new Set(categoryOrder.flatMap(cat => categorizedTags[cat]))).filter(Boolean);

                    let translations = {};
                    if (globalMultiLanguageManager.getLanguage() === 'zh' && allTags.length > 0) {
                        try {
                            const response = await maFetch('/malora_gallery/translate_tags_batch', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ tags: allTags })
                            });
                            const data = await response.json();
                            if (data.success) translations = data.translations;
                        } catch (error) { logger.warn("Tag translation failed for edit panel:", error); }
                    }

                    const hasDetails = Boolean(postData.created_at || (postData.image_width && postData.image_height));
                    if (hasDetails) {
                        const detailsSection = $el("div.lywma-danbooru-edit-panel-section.lywma-danbooru-edit-details-section");
                        detailsSection.appendChild($el("div.lywma-danbooru-tooltip-category-header", { textContent: t('details') }));
                        if (postData.created_at) {
                            const date = new Date(postData.created_at);
                            const formattedDate = Number.isNaN(date.getTime())
                                ? String(postData.created_at)
                                : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
                            detailsSection.appendChild($el("div", { textContent: `${t('uploaded')}: ${formattedDate}`, className: "lywma-danbooru-tooltip-upload-date" }));
                        }
                        if (postData.image_width && postData.image_height) {
                            detailsSection.appendChild($el("div", { textContent: `${t('resolution')}: ${postData.image_width}×${postData.image_height}`, className: "lywma-danbooru-tooltip-upload-date" }));
                        }
                        tagsContainer.appendChild(detailsSection);
                    }

                    categoryOrder.forEach(categoryName => {
                        const tags = categorizedTags[categoryName];
                        if (tags.length > 0) {
                            const section = $el("div.lywma-danbooru-edit-panel-section"); // Changed class name for clarity

                            // Add a checkbox for each category in the edit panel
                            const categoryCheckboxId = `edit-panel-category-${categoryName}`;
                            const categoryCheckbox = $el("input", {
                                type: "checkbox",
                                id: categoryCheckboxId,
                                name: categoryName,
                                checked: getSelectedPromptCategories().includes(categoryName),
                                className: "lywma-danbooru-edit-category-checkbox"
                            });
                            const categoryLabel = $el("label", {
                                htmlFor: categoryCheckboxId,
                                textContent: t(categoryName),
                                style: { marginLeft: "5px", fontWeight: "600", color: "#b0b3b8" } // Style to match header
                            });

                            const categoryHeader = $el("div", { style: { display: "flex", alignItems: "center", marginBottom: "4px" } }, [categoryCheckbox, categoryLabel]);
                            section.appendChild(categoryHeader);
                            const tagsWrapper = $el("div.lywma-danbooru-tooltip-tags-wrapper");
                            tags.forEach(tag => {
                                if (!tag) return;
                                const translation = translations[tag];
                                tagsWrapper.appendChild(createClickableTagSpan(tag, categoryName, translation));
                            });

                            // Add "+" button for adding new tags
                            const addButton = $el("button.lywma-danbooru-add-tag-button", {
                                textContent: "+",
                                title: t('addTag'),
                                onclick: (e) => {
                                    e.stopPropagation();
                                    addButton.style.display = 'none'; // Hide the add button

                                    const inputContainer = $el("div.lywma-danbooru-add-tag-container");
                                    const input = $el("input.lywma-danbooru-add-tag-input", { type: "text", placeholder: t('addTag') + "..." });

                                    inputContainer.appendChild(input);
                                    tagsWrapper.appendChild(inputContainer);

                                    input.focus();

                                    // 创建智能补全实例
                                    const tagAutocomplete = new AutocompleteUI({
                                        inputElement: input,
                                        language: globalMultiLanguageManager.getLanguage(),
                                        source: uiSettings.source_site || "danbooru",
                                        maxSuggestions: uiSettings.autocomplete_max_results || 20,
                                        customClass: 'lywma-danbooru-tag-editor-autocomplete',
                                        formatTag: (tag) => {
                                            // 应用格式化设置
                                            let processedTag = tag;
                                            if (uiSettings.formatting && uiSettings.formatting.replaceUnderscores) {
                                                processedTag = processedTag.replace(/_/g, ' ');
                                            }
                                            if (uiSettings.formatting && uiSettings.formatting.escapeBrackets) {
                                                processedTag = processedTag.replaceAll('(', '\\(').replaceAll(')', '\\)');
                                            }
                                            return processedTag;
                                        },
                                        onSelect: (selectedTag) => {
                                            const newTag = selectedTag.trim().replace(/\s/g, '_');
                                            if (newTag) {
                                                const tagStringKey = `tag_string_${categoryName}`;
                                                const currentTags = postData[tagStringKey] ? postData[tagStringKey].split(' ') : [];
                                                if (!currentTags.includes(newTag)) {
                                                    currentTags.push(newTag);
                                                    postData[tagStringKey] = currentTags.join(' ');
                                                }
                                                // 强制重新渲染以更新状态
                                                renderTagsInPanel(tagsContainer, temporaryTagEdits[postData.id] || postData, panel);
                                            }
                                            tagAutocomplete.destroy();
                                            inputContainer.remove();
                                            addButton.style.display = 'inline-flex';
                                        }
                                    });

                                    input.addEventListener('keydown', (e) => {
                                        if (e.key === 'Enter' && input.value.trim()) {
                                            const newTag = input.value.trim().replace(/\s/g, '_');
                                            if (newTag) {
                                                const tagStringKey = `tag_string_${categoryName}`;
                                                const currentTags = postData[tagStringKey] ? postData[tagStringKey].split(' ') : [];
                                                if (!currentTags.includes(newTag)) {
                                                    currentTags.push(newTag);
                                                    postData[tagStringKey] = currentTags.join(' ');
                                                }
                                                renderTagsInPanel(tagsContainer, temporaryTagEdits[postData.id] || postData, panel);
                                            }
                                            tagAutocomplete.destroy();
                                            inputContainer.remove();
                                            addButton.style.display = 'inline-flex';
                                        } else if (e.key === 'Escape') {
                                            tagAutocomplete.destroy();
                                            inputContainer.remove();
                                            addButton.style.display = 'inline-flex';
                                        }
                                    });

                                    const blurHandler = () => {
                                        // 延迟以便点击建议能够注册
                                        setTimeout(() => {
                                            if (!inputContainer.contains(document.activeElement)) {
                                                tagAutocomplete.destroy();
                                                inputContainer.remove();
                                                addButton.style.display = 'inline-flex';
                                            }
                                        }, 200);
                                    };
                                    input.addEventListener('blur', blurHandler);
                                }
                            });
                            tagsWrapper.appendChild(addButton);

                            section.appendChild(tagsWrapper);
                            tagsContainer.appendChild(section);
                        }
                    });

                    // After rendering, check if the post is edited and update the main grid item
                    const postElement = imageGrid.querySelector(`.lywma-danbooru-image-wrapper[data-post-id="${postData.id}"]`);
                    if (postElement) {
                        updateEditedStatus(postElement, postData.id);
                    }
                };

                // 辅助函数：为单个帖子构建提示词
                const buildPromptForPost = (postData, selectedCategoriesOverride = null) => {
                    // C站：提示词就是原始 meta.prompt，不走 D/G 的标签分类/格式化（会破坏括号和逗号）
                    if (postData && postData.source_site === "civitai") {
                        const edited = temporaryTagEdits[postData.id];
                        return String((edited && edited._civPrompt) || postData._civPrompt || postData.tag_string || "");
                    }
                    // P站：提示词来自详情接口解析出的正向提示词（ai_json / prompt_text）；
                    // 作品本身没带提示词时退回标签串，保证节点仍能拿到可用内容。
                    if (postData && postData.source_site === "pixiv") {
                        const edited = temporaryTagEdits[postData.id];
                        const hydrated = (edited && edited._pixivPrompt) || postData._pixivPrompt || postData.prompt || "";
                        let prompt = hydrated
                            ? String(hydrated)
                            : (Array.isArray(postData.tags) ? postData.tags : []).join(", ");
                        prompt = sgPixivConvertPrompt(prompt, pixivPromptFormat);
                        return prompt;
                    }
                    // Synchronous by design: list responses are categorized by
                    // the backend's local index before they reach the UI.
                    const promptPost = temporaryTagEdits[postData.id] || postData;

                    const promptCategories = Array.isArray(selectedCategoriesOverride)
                        ? selectedCategoriesOverride.filter(name => TAG_CATEGORY_ORDER.includes(name))
                        : getSelectedPromptCategories();
                    const categoriesToUse = promptCategories.length > 0 ? promptCategories : [...TAG_CATEGORY_ORDER];
                    const categorizedPromptTags = buildCategorizedTagLists(promptPost);
                    const filterTagSet = getFilterTagSet();

                    const dgEntries = [];
                    for (const category of categoriesToUse) {
                        for (const tag of (categorizedPromptTags[category] || [])) {
                            if (!shouldKeepPromptTag(tag, filterTagSet)) continue;
                            dgEntries.push({ token: tag, isArtist: category === "artist" });
                        }
                    }
                    return sgDgConvertPrompt(dgEntries, dgPromptFormat);
                };

                // 辅助函数：收集所有选中图片的数据并更新 widget
                const updateSelectionData = () => {
                    const selectedWrappers = imageGrid.querySelectorAll('.lywma-danbooru-image-wrapper.selected');
                    const selections = [];

                    for (const wrapper of selectedWrappers) {
                        const postId = wrapper.dataset.postId;
                        const postData = posts.find(p => p.id == postId) || temporaryTagEdits[postId];
                        if (postData) {
                            const prompt = buildPromptForPost(postData);
                            const updatedPostData = posts.find(p => p.id == postId) || temporaryTagEdits[postId] || postData;
                            const mediaPost = getPostWithOriginalMedia(updatedPostData);
                            const imageUrl = getBestImageUrl(mediaPost, false);
                            const sourceSite = updatedPostData.source_site || currentSource();
                            selections.push({
                                post_id: postId,
                                prompt: prompt,
                                image_url: imageUrl,
                                preview_url: updatedPostData.preview_file_url || imageUrl,
                                /* 保存 md5：历史卡片拼预览地址时用它，才能命中正常画廊同一份缩略图缓存 */
                                md5: updatedPostData.md5 || "",
                                image_width: updatedPostData.image_width,
                                image_height: updatedPostData.image_height,
                                /* 记录“加载时刻是否已收藏”：本地收藏列表不全时，历史卡片靠它显示红心 */
                                _favorited: (() => { try { const ft = currentFavoriteTag(); const fk = (sourceSite === "pixiv" && updatedPostData.pixiv_id) ? `px_${updatedPostData.pixiv_id}` : String(postId); return (hasFavoriteAuth() && ft && searchInput.value.includes(ft)) || userFavorites.includes(String(postId)) || userFavorites.includes(fk); } catch (e) { return false; } })(),
                                source_site: sourceSite,
                                _queue_prepared: sourceSite !== "gelbooru" || hydrationRequirementsMet(
                                    updatedPostData,
                                    queueHydrationRequirements,
                                ),
                                ...(sourceSite === "pixiv" ? {
                                    // P站额外字段：历史卡片 / 重新入队时用于复原卡片与提示词
                                    pixiv_id: updatedPostData.pixiv_id || String(postId).replace(/^px_/, ""),
                                    userId: updatedPostData.userId || "",
                                    username: updatedPostData.username || "",
                                    title: updatedPostData.title || "",
                                    ai_type: updatedPostData.ai_type || "",
                                    created_at: updatedPostData.created_at || "",
                                    tags: Array.isArray(updatedPostData.tags) ? updatedPostData.tags : [],
                                    image_count: updatedPostData.image_count || 1,
                                    page_index: Number(updatedPostData._pixivPageIndex) || 0,
                                    file_ext: updatedPostData.file_ext || "webp",
                                } : {}),
                            });
                        }
                    }

                    /* 记住最后选中的卡片和它所在的逻辑页：模式按钮取消后按这条记录回到那张卡，
                       底部「当前页 / 跳转」也用这条页码记录做兜底 */
                    try {
                        if (selectedWrappers.length) {
                            const lastWrap = selectedWrappers[selectedWrappers.length - 1];
                            const lastSel = selections[selections.length - 1] || {};
                            lastSelectedCardLoc = {
                                postId: String(lastWrap.dataset?.postId || lastSel.post_id || ""),
                                page: normalizePageNumber(lastWrap.dataset?.galleryPage, currentVisiblePage),
                            };
                        }
                    } catch (e) { /* 忽略 */ }

                    const selectionData = { selections: selections, nodeId: getNodeInstanceId(), download_image: isImagesOutputConnected() };

                    // 更新 widget（仍保留用于兼容回退）
                    if (nodeInstance && nodeInstance.widgets) {
                        const selectionWidget = nodeInstance.widgets.find(w => w.name === "selection_data");
                        if (selectionWidget) {
                            selectionWidget.value = JSON.stringify(selectionData);
                            selectionWidget.callback();
                        }
                    }

                    // 标记自己为最后活跃
                    markActive();

                    // 更新选中计数显示
                    updateSelectionCount(selections.length);
                };

                const prepareSelectionForQueue = async () => {
                    try {
                        const selectedWrappers = imageGrid.querySelectorAll('.lywma-danbooru-image-wrapper.selected');
                        if (selectedWrappers.length === 0) {
                            let savedSelectionData = {};
                            try {
                                savedSelectionData = JSON.parse(selectionWidget.value || "{}");
                            } catch (error) {
                                logger.warn(`[Queue] 已保存的选择数据无法解析，将按空选择处理: ${error?.message || error}`);
                            }
                            const rawSavedSelections = Array.isArray(savedSelectionData.selections)
                                ? savedSelectionData.selections
                                : [];
                            const savedSelections = await Promise.all(rawSavedSelections.map(async (selection) => {
                                const sourceSite = selection.source_site
                                    || (/gelbooru\.com/i.test(selection.image_url || "") ? "gelbooru" : null)
                                    || (/donmai\.us/i.test(selection.image_url || "") ? "danbooru" : null)
                                    || currentSource();
                                if (sourceSite !== "gelbooru") {
                                    return { ...selection, source_site: sourceSite, _queue_prepared: true };
                                }
                                if (selection._queue_prepared === true && selection.image_url) {
                                    return { ...selection, source_site: sourceSite };
                                }

                                let hydratedPost = null;
                                try {
                                    hydratedPost = await fetchOriginalPost(selection.post_id, sourceSite);
                                } catch (savedHydrationError) {
                                    logger.warn(`[Queue] 已保存选择详情水合异常，降级使用缓存数据 id=${selection.post_id}: ${savedHydrationError?.message || savedHydrationError}`);
                                }
                                if (!hydrationRequirementsMet(hydratedPost, queueHydrationRequirements)) {
                                    logger.warn(`[Queue] 已保存选择详情未完全就绪，降级使用缓存数据 id=${selection.post_id}`);
                                }
                                const resolvedPost = hydratedPost
                                    ? { ...hydrationFallbackSeed(selection), ...hydratedPost }
                                    : hydrationFallbackSeed(selection);
                                const imageUrl = getBestImageUrl(getPostWithOriginalMedia(resolvedPost), true);
                                if (!imageUrl) {
                                    throw new Error(`${t('queueHydrationFailed')}: ${selection.post_id}`);
                                }
                                return {
                                    post_id: selection.post_id,
                                    prompt: typeof selection.prompt === "string"
                                        ? selection.prompt
                                        : buildPromptForPost(resolvedPost),
                                    image_url: imageUrl,
                                    preview_url: resolvedPost.preview_file_url || selection.image_url || imageUrl,
                                    md5: (resolvedPost && resolvedPost.md5) || selection.md5 || "",
                                    image_width: resolvedPost && resolvedPost.image_width || selection.image_width,
                                    image_height: resolvedPost && resolvedPost.image_height || selection.image_height,
                                    _favorited: (selection && selection._favorited === true) || (() => { try { const ft = currentFavoriteTag(); return (hasFavoriteAuth() && ft && searchInput.value.includes(ft)) || userFavorites.includes(String(selection.post_id)); } catch (e) { return false; } })(),
                                    source_site: sourceSite,
                                    _queue_prepared: true,
                                };
                            }));
                            const savedQueueId = Number(savedSelectionData._queue_id);
                            if (Number.isSafeInteger(savedQueueId) && savedQueueId > selectionQueueId) {
                                selectionQueueId = savedQueueId;
                            }
                            selectionQueueId++;
                            selectionWidget.value = JSON.stringify({
                                selections: savedSelections,
                                nodeId: getNodeInstanceId(),
                                download_image: isImagesOutputConnected(),
                                _queue_id: selectionQueueId,
                            });
                            selectionWidget.callback();
                            logger.info(`[Queue] 保留已保存的 ${savedSelections.length} 条选择 nodeId=${getNodeInstanceId()} queueId=${selectionQueueId}`);
                            return;
                        }
                        const selections = (await Promise.all(Array.from(selectedWrappers, async (wrapper) => {
                            const postId = wrapper.dataset.postId;
                            const postData = posts.find(p => p.id == postId) || temporaryTagEdits[postId];
                            if (!postData) {
                                throw new Error(`${t('queuePostMissing')}: ${postId}`);
                            }

                            let effectivePost = postData;
                            // P站：入队前保证提示词 / 原图地址已水合
                            if (postData.source_site === "pixiv" && !postData._pixivHydrated) {
                                await hydratePixivPost(postData);
                            }
                            if (postData.source_site === "gelbooru") {
                                let hydratedPost = postData;
                                try {
                                    hydratedPost = await hydrateGelbooruPost(postData, queueHydrationRequirements);
                                } catch (hydrationError) {
                                    logger.warn(`[Queue] Gelbooru 详情水合异常，降级使用列表页数据 id=${postId}: ${hydrationError?.message || hydrationError}`);
                                    hydratedPost = postData;
                                }
                                if (!hydrationRequirementsMet(hydratedPost, queueHydrationRequirements)) {
                                    logger.warn(`[Queue] Gelbooru 详情未完全就绪，降级使用列表页数据提交 id=${postId} ` +
                                        `tags=${hasCategorizedTags(hydratedPost)} exact=${hasExactCategorizedTags(hydratedPost)} ` +
                                        `media=${isUsableOriginalUrl(hydratedPost, hydratedPost?.file_url)}`);
                                }
                                effectivePost = temporaryTagEdits[postId]
                                    ? { ...hydratedPost, ...temporaryTagEdits[postId] }
                                    : hydratedPost;
                            } else if (temporaryTagEdits[postId]) {
                                effectivePost = temporaryTagEdits[postId];
                            }

                            const prompt = buildPromptForPost(effectivePost);
                            const mediaPost = getPostWithOriginalMedia(effectivePost);
                            const imageUrl = getBestImageUrl(mediaPost, true);
                            if (postData.source_site === "gelbooru" && !imageUrl) {
                                throw new Error(`${t('queueHydrationFailed')}: ${postId}`);
                            }
                            return {
                                post_id: postId,
                                prompt,
                                image_url: imageUrl,
                                preview_url: effectivePost.preview_file_url || postData.preview_file_url || imageUrl,
                                md5: effectivePost.md5 || postData.md5 || "",
                                image_width: effectivePost.image_width || postData.image_width,
                                image_height: effectivePost.image_height || postData.image_height,
                                _favorited: (() => { try { const ft = currentFavoriteTag(); return (hasFavoriteAuth() && ft && searchInput.value.includes(ft)) || userFavorites.includes(String(postId)); } catch (e) { return false; } })(),
                                source_site: postData.source_site || currentSource(),
                                _queue_prepared: true,
                                ...((postData.source_site === "pixiv") ? {
                                    pixiv_id: effectivePost.pixiv_id || String(postId).replace(/^px_/, ""),
                                    userId: effectivePost.userId || "",
                                    username: effectivePost.username || "",
                                    title: effectivePost.title || "",
                                    ai_type: effectivePost.ai_type || "",
                                    created_at: effectivePost.created_at || "",
                                    tags: Array.isArray(effectivePost.tags) ? effectivePost.tags : [],
                                    image_count: effectivePost.image_count || 1,
                                    file_ext: effectivePost.file_ext || "webp",
                                } : {}),
                            };
                        }))).filter(Boolean);

                        selectionQueueId++;
                        const selectionData = {
                            selections,
                            nodeId: getNodeInstanceId(),
                            download_image: isImagesOutputConnected(),
                            _queue_id: selectionQueueId,
                        };
                        selectionWidget.value = JSON.stringify(selectionData);
                        selectionWidget.callback();
                        logger.info(`[Queue] 已准备 ${selections.length} 条 nodeId=${getNodeInstanceId()} queueId=${selectionQueueId}`);
                    } catch (error) {
                        const message = error?.message || String(error);
                        logger.error(`[Queue] 数据准备失败，已阻止本次入队: ${message}`);
                        showToast(`${t('queueBlocked')}: ${message}`, 'error');
                        throw error;
                    }
                };
                galleryQueuePreparers.set(nodeInstance, prepareSelectionForQueue);

                // 辅助函数：更新选中计数显示
                const updateSelectionCount = (count) => {
                    const countBadge = document.querySelector('.lywma-danbooru-selection-count');
                    if (countBadge) {
                        if (count > 0 && uiSettings.multi_select_enabled) {
                            countBadge.textContent = t('selectedCount').replace('{count}', count);
                            countBadge.style.display = 'inline-block';
                        } else {
                            countBadge.style.display = 'none';
                        }
                    }
                    /* 「选中缩略图」按钮：没有选中时置灰 */
                    if (typeof selectionPreviewBtn !== "undefined" && selectionPreviewBtn) {
                        const has = count > 0;
                        selectionPreviewBtn.disabled = !has;
                        selectionPreviewBtn.style.opacity = has ? "1" : ".42";
                    }
                };

                // 辅助函数：清除所有选中（单选模式不允许清空，始终保留一张选中卡片）
                const clearAllSelections = () => {
                    if (!uiSettings.multi_select_enabled) return;
                    imageGrid.querySelectorAll('.lywma-danbooru-image-wrapper.selected').forEach(w => {
                        w.classList.remove('selected');
                    });
                    lastSelectedCardLoc = null;
                    updateSelectionData();
                };

                // 切换工作流后 selection_data 会随节点还原，但卡片是重新渲染的，
                // 选中样式会丢。渲染完一批后按 post_id 重新补上选中标记。
                const restoreSelectionMarks = () => {
                    try {
                        const raw = selectionWidget?.value;
                        if (!raw || raw === "{}") return;
                        let saved;
                        try { saved = JSON.parse(raw); } catch { return; }
                        const selections = Array.isArray(saved?.selections) ? saved.selections : [];
                        const ids = new Set();
                        for (const selection of selections) {
                            if (selection && selection.post_id != null) ids.add(String(selection.post_id));
                        }
                        if (ids.size === 0) return;
                        let marked = 0;
                        imageGrid.querySelectorAll('.lywma-danbooru-image-wrapper').forEach(wrapper => {
                            if (wrapper.classList.contains('selected')) return;
                            const postId = wrapper.dataset?.postId;
                            if (postId && ids.has(String(postId))) {
                                wrapper.classList.add('selected');
                                marked++;
                            }
                        });
                        if (marked > 0) {
                            updateSelectionCount(imageGrid.querySelectorAll('.lywma-danbooru-image-wrapper.selected').length);
                        }
                    } catch (error) {
                        logger.warn(`[selection] 恢复选中标记失败: ${error?.message || error}`);
                    }
                };

                /* 图片宽高记忆：P站列表接口不返回宽高，卡片首次渲染只能按 3:4 占位，
                   等图片加载完再变成真实比例（例如 1:1）会让卡高骤变、整列重排，看起来就是闪烁。
                   这里按缩略图 URL 把首次加载到的真实比例记进 maStore，下次刷新/重建卡片一开始就用真实比例占位。 */
                const SG_IMG_RATIO_KEY = "danbooru_gallery_img_ratios_v1";
                let sgImgRatioMap = null;
                let sgImgRatioSaveTimer = null;
                const loadSgImgRatios = () => {
                    if (sgImgRatioMap) return sgImgRatioMap;
                    try { sgImgRatioMap = JSON.parse(maStore.getItem(SG_IMG_RATIO_KEY) || "{}") || {}; }
                    catch (e) { sgImgRatioMap = {}; }
                    return sgImgRatioMap;
                };
                const getSgImgRatio = (url) => {
                    if (!url) return null;
                    const r = loadSgImgRatios()[url];
                    return Array.isArray(r) && r.length === 2 && r[0] > 0 && r[1] > 0 ? r : null;
                };
                const rememberSgImgRatio = (url, w, h) => {
                    if (!url || !w || !h) return;
                    const map = loadSgImgRatios();
                    const prev = map[url];
                    if (prev && prev[0] === w && prev[1] === h) return;
                    map[url] = [w, h];
                    const keys = Object.keys(map);
                    if (keys.length > 3000) {
                        for (let i = 0; i < keys.length - 3000; i++) delete map[keys[i]];
                    }
                    // 尽快落盘（下一 tick）：原来 600ms 防抖会让「刷新太快」时刚记下的
                    // 比例还没写进 maStore，下次刷新第一张又是 3:4→真实比例的
                    // 高度跳变/闪烁。改成 0ms 合并写：同一批次仍只写一次，但最迟下一个
                    // 事件循环就持久化，远快于人手按 F5 的间隔。
                    if (!sgImgRatioSaveTimer) {
                        sgImgRatioSaveTimer = setTimeout(() => {
                            sgImgRatioSaveTimer = null;
                            try { maStore.setItem(SG_IMG_RATIO_KEY, JSON.stringify(map)); } catch (e) { /* 忽略 */ }
                        }, 0);
                    }
                };

                /* 大图查看（卡片放大镜按钮）：按设置里的「大图分辨率」向各站代理拉图（默认 2048px），
                   弹居中浮层显示；点击任意处 / Esc 关闭。 */
                /* 放大镜大图：按站源挑最合适的源地址：
                   - P站：图床 540px 资源（preview_file_url），代理直接可读且快；原图 i.pximg 常超时/被拦
                   - D/G 站：优先 file_url 原图（large_file_url / sample_url 只是约 500~850px 采样图，
                     拿它当大图会被卡在 500px 永远不清晰），原图失败再退回 large_file_url / preview
                   - C 站：preview_file_url（CDN 地址会被归一成目标宽度） */
                const bigImageSrcCandidates = (post) => {
                    const out = [];
                    const push = (u) => { if (typeof u === "string" && u && !out.includes(u)) out.push(u); };
                    if (!post) return out;
                    /* D 站列表是 Danbooru 原始 post，没有 source_site 字段（null/undefined），
                       不能落到下面的通用分支（那里 preview_file_url 排第一，会把 180px 缩略图当大图）。
                       缺省按 danbooru 处理。 */
                    const site = post.source_site || "danbooru";
                    if (site === "pixiv") {
                        push(post.preview_file_url);
                        push(post.large_file_url);
                        push(post.file_url);
                    } else if (site === "gelbooru" || site === "danbooru") {
                        if (isUsableOriginalUrl(post, post.file_url)) push(post.file_url);
                        if (isUsableOriginalUrl(post, post.large_file_url)) push(post.large_file_url);
                        push(post.preview_file_url);
                    } else {
                        push(post.preview_file_url);
                        push(post._civItem && post._civItem.url);
                        push(post.large_file_url);
                        push(post.file_url);
                    }
                    return out;
                };
                /* 放大镜大图加载计划：
                   模式由「放大镜设置 → 大图模式」控制（默认 fast 一段）：
                   - fast    ：只加载快速阶段大图（D/G 850px sample、C 720px、P 540px）
                   - original：两段式，快速图先显示，再后台升级各站官方原图（不缩放、不限制尺寸）
                   快速阶段：
                     · D/G：large_file_url 采样（约 850px，几十 KB）
                     · C  ：preview_file_url 按 720px 向 Civitai CDN 取（直出大图常要 7~11 秒）
                     · P  ：preview_file_url 图床 540px */
                const bigImageSourcePlan = (post) => {
                    const best = bigImageSrcCandidates(post);
                    const fast = [];
                    const upgrade = [];
                    const originalMode = sgGetBigImageMode() === "original";
                    const site = post && post.source_site ? post.source_site : "danbooru";
                    if (post && (site === "gelbooru" || site === "danbooru")) {
                        if (isUsableOriginalUrl(post, post.large_file_url)) fast.push({ src: post.large_file_url });
                        if (originalMode && isUsableOriginalUrl(post, post.file_url)) upgrade.push({ src: post.file_url, original: true });
                    } else if (post && site === "civitai") {
                        if (typeof post.preview_file_url === "string" && post.preview_file_url) {
                            fast.push({ src: post.preview_file_url, maxWidth: 720 });
                        }
                        if (originalMode) {
                            const orig = (post.file_url || (post._civItem && post._civItem.url) || "").replace(/\/width=\d+\//, "/original=true/");
                            if (orig) upgrade.push({ src: orig, original: true });
                        }
                    } else if (post && site === "pixiv") {
                        /* P站：图床 540px 资源秒显，后台再尝试升级 Pixiv 原图（失败保留 540，不影响已显示） */
                        if (post.preview_file_url) fast.push({ src: post.preview_file_url });
                        if (originalMode) {
                            const addUp = (u) => {
                                if (typeof u === "string" && u && u !== post.preview_file_url && !upgrade.some(e => bigPlanEntrySrc(e) === u)) {
                                    upgrade.push({ src: u, original: true });
                                }
                            };
                            addUp(post.large_file_url);
                            addUp(post.file_url);
                        }
                    }
                    return { fast, best, upgrade };
                };
                const bigPlanEntrySrc = (entry) => (typeof entry === "string" ? entry : (entry && entry.src) || "");
                const bigPlanEntryWidth = (entry, w) => {
                    if (entry && typeof entry === "object" && entry.maxWidth) return Math.min(w, entry.maxWidth);
                    return w;
                };
                /* 放大镜大图专用代理地址：多带一个 big=1，让后端落进独立的大图缓存桶
                   （big_<站点>- 前缀，单独按「放大镜大图缓存」设置的张数/容量/有效期管理） */
                const bigImageProxyUrl = (imgSite, src, w) => {
                    const purl = sgThumbUrl(imgSite, src, w);
                    if (!purl) return "";
                    if (purl.indexOf("?") === -1) return purl;
                    return `${purl}&big=1`;
                };
                /* 官方原图代理地址：带 orig=1 让后端只缓存原始字节、不做任何缩放，保留官方原尺寸 */
                const bigImageOriginalProxyUrl = (imgSite, src) => {
                    const proxy = imgSite === "civitai" ? "/malora_civitai/image_proxy" : "/malora_gallery/image_proxy";
                    return `${proxy}?url=${encodeURIComponent(src)}&orig=1&big=1`;
                };
                const bigPlanEntryUrl = (imgSite, entry, w) => {
                    const src = bigPlanEntrySrc(entry);
                    if (!src) return "";
                    if (entry && typeof entry === "object" && entry.original) return bigImageOriginalProxyUrl(imgSite, src);
                    return bigImageProxyUrl(imgSite, src, bigPlanEntryWidth(entry, w));
                };
                /* 悬停时提前把快速预览图拉进浏览器缓存，点下去直接命中；
                   高清原图不在悬停阶段预取，避免抢连接 / 路过卡片就下载几 MB */
                const prefetchBigImage = (post, imgSite) => {
                    try {
                        const plan = bigImageSourcePlan(post);
                        const entry = plan.fast[0] || plan.best[0];
                        const purl = bigPlanEntryUrl(imgSite, entry, sgGetBigImageWidth());
                        if (!purl) return;
                        /* 直接用浏览器 Image 预取代理地址：走浏览器 HTTP 内存缓存，点击时同地址秒出 */
                        const pre = new Image();
                        try { pre.fetchPriority = "high"; } catch (e) { /* 忽略 */ }
                        pre.src = purl;
                    } catch (e) { /* 忽略 */ }
                };
                /* 后台预取队列：卡片缩略图加载完后，空闲时把可见卡片的快速大图也预热进缓存
                   （限并发 2、低优先级，避免和当前屏缩略图抢连接） */
                const BIG_FAST_PREFETCH_QUEUE_MAX = 24;
                const bigFastPrefetchQueue = [];
                const bigFastPrefetchSeen = new Set();
                let bigFastPrefetchActive = 0;
                const runBigFastPrefetch = () => {
                    while (bigFastPrefetchActive < 2 && bigFastPrefetchQueue.length > 0) {
                        const purl = bigFastPrefetchQueue.shift();
                        bigFastPrefetchActive++;
                        const pre = new Image();
                        try { pre.fetchPriority = "low"; } catch (e) { /* 忽略 */ }
                        const done = () => {
                            bigFastPrefetchActive--;
                            setTimeout(runBigFastPrefetch, 60);
                        };
                        pre.onload = done;
                        pre.onerror = done;
                        pre.src = purl;
                    }
                };
                const enqueueBigFastPrefetch = (post, imgSite) => {
                    try {
                        if (typeof document !== "undefined" && document.hidden) return;
                        const plan = bigImageSourcePlan(post);
                        const entry = plan.fast[0] || plan.best[0];
                        const purl = bigPlanEntryUrl(imgSite, entry, sgGetBigImageWidth());
                        if (!purl) return;
                        if (bigFastPrefetchSeen.has(purl)) return;
                        if (bigFastPrefetchSeen.size > 800) bigFastPrefetchSeen.clear();
                        bigFastPrefetchSeen.add(purl);
                        if (bigFastPrefetchQueue.length >= BIG_FAST_PREFETCH_QUEUE_MAX) return;
                        bigFastPrefetchQueue.push(purl);
                        runBigFastPrefetch();
                    } catch (e) { /* 忽略 */ }
                };
                const openBigImage = (post, imgSite, thumbSrc) => {
                    if (!post) return;
                    const old = document.getElementById("sg-big-image-overlay");
                    if (old) old.remove();
                    const w = sgGetBigImageWidth();
                    const plan = bigImageSourcePlan(post);
                    const srcList = plan.best.length ? plan.best : plan.fast;
                    if (!srcList.length && !plan.fast.length) {
                        showToast("这张图没有可用的图片地址", "warning");
                        return;
                    }
                    const overlay = $el("div", {
                        id: "sg-big-image-overlay",
                        style: {
                            position: "fixed", inset: "0", zIndex: "100000",
                            display: "flex", alignItems: "center", justifyContent: "center",
                            background: "rgba(0,0,0,0.82)", cursor: "zoom-out", padding: "16px",
                        },
                    });
                    const stage = $el("div", {
                        style: { position: "relative", display: "grid", placeItems: "center" },
                    });
                    /* 大图按自然尺寸显示，只限制不超过 94vw / 94vh 和设置里的最大宽度；
                       不再把 CSS 宽度写死成 min(94vw, w)，也不拉伸小图，避免 500px 的糊图被放大 */
                    const imgStyle = {
                        gridArea: "1 / 1", width: "auto", height: "auto",
                        maxWidth: `min(94vw, ${w}px)`, maxHeight: "94vh",
                        borderRadius: "6px", boxShadow: "0 8px 40px rgba(0,0,0,0.6)",
                        display: "block", objectFit: "contain",
                    };
                    /* 先用卡片上已经加载好的缩略图占位，点击瞬间就有图；大图加载完再无缝替换 */
                    const placeholder = thumbSrc ? $el("img", {
                        src: thumbSrc,
                        style: Object.assign({}, imgStyle, {
                            width: `min(94vw, ${w}px)`, maxWidth: "none",
                            filter: "blur(1px)", opacity: "0.9",
                        }),
                    }) : null;
                    const bigImg = $el("img", { style: Object.assign({}, imgStyle, { gridArea: "1 / 1" }), loading: "eager", decoding: "async" });
                    try { bigImg.fetchPriority = "high"; } catch (e) { /* 旧浏览器忽略 */ }
                    const tip = $el("div", {
                        textContent: `加载大图中...（${w}px）`,
                        style: { gridArea: "1 / 1", alignSelf: "end", justifySelf: "center", marginBottom: "8px", padding: "2px 8px", borderRadius: "10px", background: "rgba(0,0,0,0.55)", color: "#ddd", fontSize: "12px", pointerEvents: "none", zIndex: "2" },
                    });
                    const close = () => {
                        document.removeEventListener("keydown", onKey, true);
                        overlay.remove();
                    };
                    const onKey = (ev) => { if (ev.key === "Escape") close(); };
                    overlay.addEventListener("click", close);
                    document.addEventListener("keydown", onKey, true);
                    if (placeholder) stage.appendChild(placeholder);
                    stage.appendChild(bigImg);
                    stage.appendChild(tip);
                    overlay.appendChild(stage);
                    document.body.appendChild(overlay);
                    /* 主源失败自动换下一个候选地址（例如 P站图床失败时退回 pximg 原图）。
                       直接给 <img> 赋各站代理地址（后面带 &w=目标宽度），不走缩略图门控/透明度类，
                       避免大图加载后仍被缩略图加载状态卡住。
                       先显示快速图（D/G 的 sample / C 站的 720px），再把高清版后台加载后无缝替换。 */
                    const fastList = plan.fast;
                    const bestList = plan.best;
                    let shownSrc = "";
                    let shownUrl = "";
                    const finishLoad = () => {
                        tip.remove();
                        if (placeholder && placeholder.parentNode) placeholder.remove();
                    };
                    const loadList = (list, onShown, onFail) => {
                        let idx = 0;
                        const step = () => {
                            if (!overlay.isConnected) return;
                            if (idx >= list.length) { onFail && onFail(); return; }
                            const entry = list[idx++];
                            const src = bigPlanEntrySrc(entry);
                            const purl = bigPlanEntryUrl(imgSite, entry, w);
                            if (!purl) { step(); return; }
                            if (purl === shownUrl) { shownSrc = src; onShown && onShown(); return; }
                            bigImg.onload = () => {
                                shownSrc = src;
                                shownUrl = purl;
                                onShown && onShown();
                            };
                            bigImg.onerror = () => { step(); };
                            bigImg.src = purl;
                            /* 命中浏览器缓存时可能同步已 complete，补一次收尾，避免占位图一直留着 */
                            if (bigImg.complete && bigImg.naturalWidth > 0) {
                                try { bigImg.onload(); } catch (e) { /* 忽略 */ }
                            }
                        };
                        step();
                    };
                    const upgradeBest = () => {
                        const upgradeList = plan.upgrade || [];
                        const tried = new Set();
                        const tryIdx = (i) => {
                            if (!overlay.isConnected || i >= upgradeList.length) return;
                            const entry = upgradeList[i];
                            const src = bigPlanEntrySrc(entry);
                            const purl = bigPlanEntryUrl(imgSite, entry, w);
                            if (!purl) { tryIdx(i + 1); return; }
                            /* 与当前已显示地址相同就跳过，继续试更高档位候选 */
                            if (purl === shownUrl || tried.has(purl)) { tryIdx(i + 1); return; }
                            tried.add(purl);
                            const pre = new Image();
                            try { pre.fetchPriority = "high"; } catch (e) { /* 忽略 */ }
                            pre.onload = () => {
                                if (!overlay.isConnected) return;
                                bigImg.onload = null;
                                bigImg.onerror = null;
                                shownSrc = src;
                                shownUrl = purl;
                                bigImg.src = purl;
                            };
                            pre.onerror = () => { tryIdx(i + 1); };
                            pre.src = purl;
                        };
                        tryIdx(0);
                    };
                    const fastFirstUrl = fastList.length ? bigPlanEntryUrl(imgSite, fastList[0], w) : "";
                    if (fastList.length && fastFirstUrl) {
                        loadList(fastList, () => { finishLoad(); upgradeBest(); }, () => {
                            loadList(bestList, () => finishLoad(), () => { tip.textContent = "大图加载失败"; });
                        });
                    } else {
                        loadList(bestList, () => finishLoad(), () => { tip.textContent = "大图加载失败"; });
                    }
                };

                const SG_NSFW_THUMB_CLASS = "sg-nsfw-blur-thumb";
                /* NSFW 模糊不再对原图实时套 CSS filter（几百张图的 blur 层会让移动画布严重掉帧）：
                   图片加载后只缩成一张很小的模糊底图盖在原图上，原图隐藏。
                   这样静态和拖动时的绘制成本都只剩一张普通小图，开关模糊也只是切换显示。 */
                const attachNsfwBlurThumb = (wrapper, img) => {
                    if (!wrapper || !img) return;
                    if (!wrapper.classList.contains("sg-nsfw-blur-item")) return;
                    if (wrapper.querySelector("." + SG_NSFW_THUMB_CLASS)) return;
                    const nw = img.naturalWidth || 0;
                    const nh = img.naturalHeight || 0;
                    if (!nw || !nh || !img.parentNode) return;
                    // 只从原图取一个整体平均色，生成简单双色渐变 SVG：彻底舍弃原图层次/细节，
// 只剩一点颜色相似度；比小图还轻，运行时只是普通 <img> 的 SVG 渐变。
                    let cr = 58, cg = 52, cb = 54;
                    try {
                        const canvas = document.createElement("canvas");
                        canvas.width = 1;
                        canvas.height = 1;
                        const ctx = canvas.getContext("2d", { alpha: false });
                        if (!ctx) throw new Error("no 2d context");
                        ctx.imageSmoothingEnabled = true;
                        ctx.imageSmoothingQuality = "high";
                        const scale = Math.max(1 / nw, 1 / nh);
                        const dw = nw * scale;
                        const dh = nh * scale;
                        ctx.drawImage(img, (1 - dw) / 2, (1 - dh) / 2, dw, dh);
                        const px = ctx.getImageData(0, 0, 1, 1).data;
                        // 压暗并降饱和，接近原来模糊层的观感
                        const lum = 0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2];
                        cr = Math.max(0, Math.min(255, (lum + (px[0] - lum) * 0.82) * 0.72));
                        cg = Math.max(0, Math.min(255, (lum + (px[1] - lum) * 0.82) * 0.72));
                        cb = Math.max(0, Math.min(255, (lum + (px[2] - lum) * 0.82) * 0.72));
                    } catch (e) { /* 跨域无法取色就用中性暗色渐变，绝不再回退到透露原图的实时模糊 */ }
                    const hi = `rgb(${Math.min(255, Math.round(cr * 1.16 + 6))},${Math.min(255, Math.round(cg * 1.16 + 6))},${Math.min(255, Math.round(cb * 1.16 + 6))})`;
                    const lo = `rgb(${Math.round(cr * 0.62)},${Math.round(cg * 0.62)},${Math.round(cb * 0.62)})`;
                    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${hi}"/><stop offset="1" stop-color="${lo}"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/></svg>`;
                    const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
                    if (!url || url.length < 32) throw new Error("empty thumb");
                    const thumb = document.createElement("img");
                    thumb.className = SG_NSFW_THUMB_CLASS;
                    thumb.alt = "";
                    thumb.decoding = "async";
                    thumb.draggable = false;
                    thumb.src = url;
                    img.after(thumb);
                    wrapper.classList.add("sg-nsfw-has-thumb");
                    wrapper.classList.remove("sg-nsfw-blur-fallback");
                };

                const createPostElement = (post, galleryPage = null, opts = {}) => {
                    // 统一图片链路按站点选 provider：C站走 /malora_civitai/image_proxy（带系统代理），
                    // P站走 /malora_gallery/image_proxy（后端像素级放行 ai-img / pximg 并带各自 Referer），
                    // 其余走 /malora_gallery/image_proxy 的 D/G 路径。
                    const imgSite = post?.source_site === "civitai" ? "civitai" : (post?.source_site === "pixiv" ? "pixiv" : "danbooru");
                    const rememberedPage = post && typeof post === "object" ? postGalleryPages.get(post) : null;
                    const resolvedGalleryPage = normalizePageNumber(galleryPage, normalizePageNumber(rememberedPage, currentVisiblePage));
                    if (post && typeof post === "object") postGalleryPages.set(post, resolvedGalleryPage);

                    // error 占位格：红色边框，直接显示错误文本，占据一个图片格空间
                    if (post && post.error) {
                        const wrapper = $el("div.lywma-danbooru-image-wrapper", {
                            style: { border: '1px solid #ff6b6b', minHeight: '180px', display: 'flex', alignItems: 'stretch', justifyContent: 'stretch', color: '#ff6b6b', fontSize: '0.85em', padding: '8px', textAlign: 'left', background: 'var(--comfy-input-bg)', gridRowEnd: `span ${Math.ceil(180 / 10)}` }
                        });
                        wrapper.classList.add("lywma-danbooru-error-wrapper");
                        wrapper.dataset.postId = `err_${post.pid || post.page || '?'}`;
                        wrapper.dataset.errorCount = String(post.error_count || 1);
                        if (resolvedGalleryPage) wrapper.dataset.galleryPage = String(resolvedGalleryPage);
                        wrapper.appendChild($el("div.lywma-danbooru-error-merge-badge", {
                            textContent: `同类错误已合并 x${post.error_count || 1}`,
                            style: { display: (post.error_count || 1) > 1 ? "block" : "none" }
                        }));
                        wrapper.appendChild(buildGalleryErrorElement(post));
                        return wrapper;
                    }

                    if (!post.id || !post.preview_file_url) return null;

                    const wrapper = $el("div.lywma-danbooru-image-wrapper");
                    wrapper.dataset.postId = post.id; // 显式设置 data-post-id
                    if (resolvedGalleryPage) wrapper.dataset.galleryPage = String(resolvedGalleryPage);
                    /* NSFW 模糊：只模糊这一张卡片本身（按它自己的分级）。
                   普通 / 安全 / 全年龄保持清晰；D/G 站的「敏感(sensitive)」也不算 NSFW，不模糊。 */
                    const postRating = resolvePostRating(post);
                    wrapper.dataset.nsfwRating = postRating || "";
                    const postSite = String(post.source_site || "").toLowerCase();
                    // D 站接口返回的 post 不带 source_site，缺省按 D 站处理
                    const isDGSource = !postSite || postSite === "danbooru" || postSite === "gelbooru";
                    if (postRating && postRating !== "general" && postRating !== "safe"
                        && !(isDGSource && postRating === "sensitive")) {
                        wrapper.classList.add("sg-nsfw-blur-item");
                    }

                    const previewUrl = (post.source_site === "gelbooru" || post.source_site === "civitai" || post.source_site === "pixiv")
                        ? post.preview_file_url
                        : `${post.preview_file_url}?v=${post.md5}`;
                    // P站列表接口不返回宽高；若上次刷新记过真实比例，这里提前取到，
                    // 下面预留格子高度时直接用它——否则即使用 remembered ratio 撑住了 img，
                    // wrapper 的 gridRowEnd 仍是方形估算，图片加载完 resizeGrid 一改照样整列重排闪烁。
                    const savedRatio = (post.source_site === "pixiv" && !(post.image_width && post.image_height))
                        ? getSgImgRatio(previewUrl) : null;

                    // Reserve grid space up-front from the post's real dimensions so the
                    // waterfall is stable before thumbnails finish loading.
                    // 优先级：post 自带宽高 > P站记忆比例 > 列宽方形保底
                    let reservedSpans = 0;
                    if (post.image_width && post.image_height) {
                        reservedSpans = computeSpanFromDims(post.image_width, post.image_height);
                    }
                    if (reservedSpans <= 0 && savedRatio) {
                        reservedSpans = computeSpanFromDims(savedRatio[0], savedRatio[1]);
                    }
                    if (reservedSpans <= 0) {
                        const colW = getColumnWidth();
                        const rowGap = parseInt(window.getComputedStyle(imageGrid).getPropertyValue('grid-row-gap')) || parseInt(window.getComputedStyle(imageGrid).rowGap) || 5;
                        const rowHeight = parseInt(window.getComputedStyle(imageGrid).getPropertyValue('grid-auto-rows')) || 1;
                        reservedSpans = colW > 0 ? Math.ceil((colW + rowGap) / (rowHeight + rowGap)) : 200;
                    }
                    // 历史卡片不需要瀑布流跨行（外层用等宽 grid），跳过 span 让卡片等高
                    if (reservedSpans > 0 && !opts.historyCard) wrapper.style.gridRowEnd = `span ${reservedSpans}`;

                    // 首次创建post元素时，将原始post数据添加到 originalPostCache
                    if (!originalPostCache[post.id]) {
                        originalPostCache[post.id] = JSON.parse(JSON.stringify(post));
                    }

                    // Check and apply edited status on creation
                    updateEditedStatus(wrapper, post.id);

                    const img = $el("img", {
                        className: "sg-img-pending",
                        onload: (evt) => {
                            // 解码完成后同帧显形（无淡入），避免"色块→图"的闪烁
                            const el = evt.target;
                            if (el.naturalWidth && el.naturalHeight) {
                                rememberSgImgRatio(previewUrl, el.naturalWidth, el.naturalHeight);
                            }
                            attachNsfwBlurThumb(wrapper, el);
                            const reveal = () => {
                                el.classList.remove("sg-img-pending");
                                el.classList.add("sg-img-ready");
                            };
                            try {
                                if (el.decode) el.decode().then(reveal, reveal);
                                else reveal();
                            } catch (e) { reveal(); }
                            scheduleResizeGrid(evt);
                            /* 缩略图加载完 250ms 后，低优先级预热这张卡的「快速大图」
                               到浏览器/磁盘缓存：点放大镜时不用再从外部站冷拉 */
                            setTimeout(() => {
                                if (wrapper.isConnected) enqueueBigFastPrefetch(post, imgSite);
                            }, 250);
                        },
                        // 注意：不要在这里写 onerror 重试。统一加载器 sgLoadImage 自己会做
                        // 主通路→备用通路兜底，并只在彻底失败后回调 onError。
                        // 之前两套错误处理同时跑会互相打架：onerror 重置 key 重新发起主通路，
                        // 同时旧监听还在切备用通路，导致卡片在「隐形→显形→报错」之间反复闪烁。
                        onclick: async (e) => {
                            e.stopPropagation();
                            markActive(); // 标记自己为最后活跃节点
                            // 历史卡片：点击 = 把这张图设成节点当前图（不触发常规多选）
                            if (opts.historyCard && typeof opts.onHistoryPick === 'function') {
                                opts.onHistoryPick();
                                return;
                            }
                            const isSelected = wrapper.classList.contains('selected');
                            const isMultiSelectMode = uiSettings.multi_select_enabled;

                            // 单选模式下，先清除所有其他图像的选中状态
                            if (!isMultiSelectMode) {
                                imageGrid.querySelectorAll('.lywma-danbooru-image-wrapper').forEach(w => {
                                    if (w !== wrapper) {
                                        w.classList.remove('selected');
                                    }
                                });
                            }

                            // 切换当前图像的选中状态：
                            // 单选模式始终保留一张选中卡片——再点已选中的卡片不会取消它；
                            // 多选模式才允许点一下选中、再点一下取消。
                            if (!isSelected) {
                                wrapper.classList.add('selected');
                            } else if (isMultiSelectMode) {
                                wrapper.classList.remove('selected');
                            }
                            /* 记住选中卡片（含它所在页）：模式按钮取消回来 / 底部兜底跳页都要用 */
                            try {
                                if (wrapper.classList.contains('selected')) {
                                    lastSelectedCardLoc = {
                                        postId: String(wrapper.dataset?.postId || post.id || ""),
                                        page: normalizePageNumber(wrapper.dataset?.galleryPage, currentVisiblePage),
                                    };
                                } else if (!imageGrid.querySelector('.lywma-danbooru-image-wrapper.selected')) {
                                    lastSelectedCardLoc = null;
                                }
                            } catch (err) { /* 忽略 */ }

                            // 收集所有选中图片的数据并更新 widget
                            updateSelectionData();
                            // The list-page tag string is available immediately.
                            // Fill categorized tags/original media in the background
                            // and refresh the selection once that single detail is ready.
                            if (!isSelected && post.source_site === "gelbooru") {
                                await hydrateGelbooruPost(post, {
                                    requireTags: true,
                                    requireMedia: false,
                                    requireExactTags: false,
                                });
                                if (wrapper.classList.contains('selected')) updateSelectionData();
                            }
                            // P站：选中时取详情拿提示词 + Pixiv 原图地址，取回后刷新一次 selection
                            if (!isSelected && post.source_site === "pixiv" && !post._pixivHydrated) {
                                await hydratePixivPost(post);
                                if (wrapper.classList.contains('selected')) updateSelectionData();
                            }
                        },
                    });

                    // 已知真实比例（上次刷新时记下的）→ 占位阶段就按真实比例撑高，图片加载前后卡高不变，不再抖一下
                    if (savedRatio) {
                        try {
                            img.style.setProperty("aspect-ratio", `${savedRatio[0]} / ${savedRatio[1]}`);
                            img.style.setProperty("height", "auto");
                        } catch (e) { /* 忽略 */ }
                    }

                    // 图片彻底失败（主通路 + 备用通路都失败）才显示错误卡，避免重试竞态造成闪烁
                    const showImageLoadError = () => {
                        if (!wrapper.isConnected) return;
                        wrapper.innerHTML = `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;background:var(--comfy-input-bg);border-radius:4px;padding:8px;gap:6px;">
                            <span style="color:#ff4444;font-size:11px;">加载失败</span>
                            <button style="font-size:10px;padding:2px 8px;border:1px solid #666;border-radius:3px;background:transparent;color:var(--comfy-input-text);cursor:pointer;">刷新</button>
                        </div>`;
                        wrapper.querySelector('button').onclick = () => {
                            const fresh = document.createElement('img');
                            fresh.classList.add("sg-img-pending");
                            if (savedRatio) {
                                fresh.style.setProperty("aspect-ratio", `${savedRatio[0]} / ${savedRatio[1]}`);
                                fresh.style.setProperty("height", "auto");
                            }
                            fresh.onload = (ev) => {
                                const el2 = ev.target;
                                if (el2.naturalWidth && el2.naturalHeight) {
                                    rememberSgImgRatio(previewUrl, el2.naturalWidth, el2.naturalHeight);
                                }
                                attachNsfwBlurThumb(wrapper, el2);
                                const rv = () => { el2.classList.remove("sg-img-pending"); el2.classList.add("sg-img-ready"); };
                                try { if (el2.decode) el2.decode().then(rv, rv); else rv(); } catch (e) { rv(); }
                                scheduleResizeGrid(ev);
                            };
                            wrapper.innerHTML = '';
                            wrapper.appendChild(fresh);
                            sgLoadImage(fresh, { site: imgSite, url: previewUrl, onError: () => showImageLoadError() });
                        };
                    };

                    // 统一图片链路：通用缩略图尺寸的本地代理 + 共享 Cache API（与 C 站同一份实现）
                    sgLoadImage(img, { site: imgSite, url: previewUrl, onError: () => showImageLoadError() });

                    // 创建下载按钮
                    const downloadButton = $el("button.lywma-danbooru-download-button", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                            <polyline points="7 10 12 15 17 10"></polyline>
                            <line x1="12" y1="15" x2="12" y2="3"></line>
                        </svg>`,
                        title: t('download'),
                        onclick: async (e) => {
                            e.stopPropagation(); // 阻止事件冒泡，避免触发图片选择

                            try {
                                // P站：下载前先水合详情，优先拿 Pixiv 原图（拿不到就用图床 WebP）
                                if (post.source_site === "pixiv" && !post._pixivHydrated) {
                                    await hydratePixivPost(post);
                                }
                                const hydratedPost = await hydrateGelbooruPost(post, {
                                    requireTags: false,
                                    requireMedia: true,
                                });
                                const mediaPost = getPostWithOriginalMedia(hydratedPost);
                                const imageUrl = getOriginalDownloadUrl(mediaPost);
                                if (!imageUrl) {
                                    return;
                                }

                                // 通过后端代理下载，避免被 Cloudflare 按 cross-site referer 拦截；
                                // 必须带 orig=1&big=1：否则代理默认按缩略图宽度压成 200px WebP，下载到的不是原图
                                const proxyUrl = (post.source_site === "civitai"
                                    ? `/malora_civitai/image_proxy?url=${encodeURIComponent(imageUrl)}`
                                    : `/malora_gallery/image_proxy?url=${encodeURIComponent(imageUrl)}`) + "&orig=1&big=1";
                                const response = await maFetch(proxyUrl);
                                if (!response.ok) return;
                                const blob = await response.blob();

                                // 文件名/扩展名按源址 URL 与实际响应类型来（不再统一套 danbooru_<id>.jpg）
                                const buildOriginalFileName = () => {
                                    let base = "";
                                    try {
                                        base = decodeURIComponent(new URL(imageUrl, location.href).pathname.split("/").filter(Boolean).pop() || "");
                                    } catch (e) { base = ""; }
                                    base = base.replace(/[\\/:*?"<>|]+/g, "_").trim();
                                    const urlExt = (base.match(/\.([A-Za-z0-9]{2,5})$/i) || [])[1] || "";
                                    const ct = String(response.headers.get("content-type") || "").toLowerCase().split(";")[0].trim();
                                    const ctMap = {
                                        "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp",
                                        "image/gif": "gif", "image/avif": "avif", "image/bmp": "bmp",
                                        "video/mp4": "mp4", "video/webm": "webm",
                                    };
                                    const ext = ctMap[ct] || urlExt.toLowerCase() || getImageExtension(mediaPost, imageUrl) || "jpg";
                                    const normExt = (x) => String(x || "").toLowerCase().replace(/^jpeg$/, "jpg");
                                    if (base && urlExt) {
                                        if (normExt(urlExt) === normExt(ext)) return base;
                                        base = base.replace(/\.[A-Za-z0-9]{2,5}$/i, "");
                                    }
                                    if (!base) base = `${post.source_site || "image"}_${post.id}`;
                                    return `${base}.${ext}`;
                                };
                                const fileName = buildOriginalFileName();
                                const url = window.URL.createObjectURL(blob);

                                const a = document.createElement('a');
                                a.href = url;
                                a.download = fileName;
                                document.body.appendChild(a);
                                a.click();
                                document.body.removeChild(a);
                                window.URL.revokeObjectURL(url);
                            } catch (error) {
                                // 下载失败，静默处理
                            }
                        }
                    });

                    // 使用全局tooltip实例
                    if (!globalTooltip) {
                        globalTooltip = $el("div.lywma-danbooru-tag-tooltip", { style: { display: "none", position: "absolute", zIndex: "10050" } });
                        const tagsContainer = $el("div", { className: "lywma-danbooru-tooltip-tags" });
                        globalTooltip.appendChild(tagsContainer);
                        document.body.appendChild(globalTooltip);
                    }

                    const createTagSpan = (tag, category, translation = null) => {
                        const displayText = translation ? `${tag} [${translation}]` : tag;
                        return $el("span", {
                            textContent: displayText,
                            className: `lywma-danbooru-tooltip-tag tag-category-${category}`,
                        });
                    };

                    let currentClickHandler = null;

                    wrapper.addEventListener("contextmenu", async (e) => {
                        /* 右键弹出详情（替代原 mouseenter 悬浮）。 */
                        e.preventDefault();
                        e.stopPropagation();
                        if (!uiSettings.tooltip_enabled) return;

                        // 生成新的tooltip ID，使之前的异步请求失效
                        currentTooltipId++;
                        const thisTooltipId = currentTooltipId;

                        clearTimeout(globalTooltipTimeout);

                        const tagsContainer = globalTooltip.querySelector('.lywma-danbooru-tooltip-tags');
                        tagsContainer.innerHTML = '';
                        let postForTooltip = await hydrateGelbooruTooltipPost(post);
                        if (post.source_site === "pixiv") {
                            // P站：右键时按需取详情（拿提示词 / 标题 / 统计），已在点击水合过则直接命中缓存
                            postForTooltip = await hydratePixivPost(postForTooltip || post);
                        }
                        if (thisTooltipId !== currentTooltipId) {
                            return;
                        }

                        // Details Section
                        const detailsSection = $el("div.lywma-danbooru-tooltip-section");
                        detailsSection.appendChild($el("div.lywma-danbooru-tooltip-category-header", { textContent: t('details') }));
                        if (postForTooltip.source_site === "pixiv") {
                            if (postForTooltip.title) detailsSection.appendChild($el("div", { textContent: `标题: ${postForTooltip.title}`, className: "lywma-danbooru-tooltip-upload-date" }));
                            if (postForTooltip.username) detailsSection.appendChild($el("div", { textContent: `作者: ${postForTooltip.username}`, className: "lywma-danbooru-tooltip-upload-date" }));
                            if (postForTooltip.ai_type) detailsSection.appendChild($el("div", { textContent: `AI 类型: ${postForTooltip.ai_type}`, className: "lywma-danbooru-tooltip-upload-date" }));
                            detailsSection.appendChild($el("div", {
                                textContent: `浏览 ${postForTooltip.total_view || 0} · 收藏 ${postForTooltip.total_bookmarks || 0} · 共 ${postForTooltip.image_count || 1} 张`,
                                className: "lywma-danbooru-tooltip-upload-date",
                            }));
                        }
                        if (postForTooltip.created_at) {
                            const date = new Date(postForTooltip.created_at);
                            const formattedDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
                            detailsSection.appendChild($el("div", { textContent: `${t('uploaded')}: ${formattedDate}`, className: "lywma-danbooru-tooltip-upload-date" }));
                        }
                        if (postForTooltip.image_width && postForTooltip.image_height) {
                            detailsSection.appendChild($el("div", { textContent: `${t('resolution')}: ${postForTooltip.image_width}×${postForTooltip.image_height}`, className: "lywma-danbooru-tooltip-upload-date" }));
                        }
                        tagsContainer.appendChild(detailsSection);

                        // Tags Processing
                        const categoryOrder = TAG_CATEGORY_ORDER;
                        const categorizedTags = {
                            artist: new Set(),
                            copyright: new Set(),
                            character: new Set(),
                            general: new Set(),
                            meta: new Set()
                        };

                        if (postForTooltip.source_site === "pixiv") {
                            // P站标签本身可含空格（如 R-18），直接按数组归类；作者名也不做空格拆分
                            if (postForTooltip.username) categorizedTags.artist.add(postForTooltip.username);
                            const pixivTagList = Array.isArray(postForTooltip.tags)
                                ? postForTooltip.tags
                                : (postForTooltip.tag_string ? postForTooltip.tag_string.split(' ') : []);
                            pixivTagList.forEach(tg => { const s = String(tg || '').trim(); if (s) categorizedTags.general.add(s); });
                        } else {
                            if (postForTooltip.tag_string_artist) postForTooltip.tag_string_artist.split(' ').forEach(t => categorizedTags.artist.add(t));
                            if (postForTooltip.tag_string_copyright) postForTooltip.tag_string_copyright.split(' ').forEach(t => categorizedTags.copyright.add(t));
                            if (postForTooltip.tag_string_character) postForTooltip.tag_string_character.split(' ').forEach(t => categorizedTags.character.add(t));
                            if (postForTooltip.tag_string_general) postForTooltip.tag_string_general.split(' ').forEach(t => categorizedTags.general.add(t));
                            if (postForTooltip.tag_string_meta) postForTooltip.tag_string_meta.split(' ').forEach(t => categorizedTags.meta.add(t));
                        }

                        // Fallback for older posts or different tag string formats
                        if (Object.values(categorizedTags).every(s => s.size === 0) && postForTooltip.tag_string) {
                            postForTooltip.tag_string.split(' ').forEach(t => categorizedTags.general.add(t));
                        }

                        // 收集所有tags用于批量翻译
                        const allTags = [];
                        categoryOrder.forEach(categoryName => {
                            if (categorizedTags[categoryName].size > 0) {
                                allTags.push(...Array.from(categorizedTags[categoryName]));
                            }
                        });

                        // 批量获取翻译（仅在中文模式下）
                        let translations = {};
                        if (globalMultiLanguageManager.getLanguage() === 'zh') {
                            try {
                                if (allTags.length > 0) {
                                    const response = await maFetch('/malora_gallery/translate_tags_batch', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ tags: allTags })
                                    });
                                    const data = await response.json();
                                    if (data.success) {
                                        translations = data.translations;
                                    }
                                }
                            } catch (error) {
                                // 翻译获取失败，继续显示英文标签
                            }
                        }

                        // 检查tooltip ID是否仍然有效（防止快速切换时显示过期的tooltip）
                        if (thisTooltipId !== currentTooltipId) {
                            return; // 用户已经移动到另一张图片，放弃显示此tooltip
                        }

                        // Render all tag categories with translations
                        categoryOrder.forEach(categoryName => {
                            if (categorizedTags[categoryName].size > 0) {
                                const section = $el("div.lywma-danbooru-tooltip-section");
                                section.appendChild($el("div.lywma-danbooru-tooltip-category-header", { textContent: t(categoryName) }));
                                const tagsWrapper = $el("div.lywma-danbooru-tooltip-tags-wrapper");
                                categorizedTags[categoryName].forEach(tag => {
                                    const translation = translations[tag];
                                    tagsWrapper.appendChild(createTagSpan(tag, categoryName, translation));
                                });
                                section.appendChild(tagsWrapper);
                                tagsContainer.appendChild(section);
                            }
                        });

                        /* P站 / C站：提示词区（右键详情里直接看提示词 + 一键复制）
                           C站部分带工作流的图没有 meta.prompt，这里用 _civPrompt（已从工作流提取）或现场兜底提取。 */
                        let tooltipPromptText = "";
                        if (postForTooltip.source_site === "pixiv") {
                            tooltipPromptText = String(postForTooltip._pixivPrompt || "").trim();
                            tooltipPromptText = sgPixivConvertPrompt(tooltipPromptText, pixivPromptFormat).trim();
                        } else if (postForTooltip.source_site === "civitai") {
                            tooltipPromptText = String(postForTooltip._civPrompt || "").trim();
                            if (!tooltipPromptText) {
                                tooltipPromptText = String(sgCivPromptFromItem(postForTooltip._civItem) || "").trim();
                                if (tooltipPromptText) postForTooltip._civPrompt = tooltipPromptText;
                            }
                        }
                        if (postForTooltip.source_site === "pixiv" || postForTooltip.source_site === "civitai") {
                            const promptSection = $el("div.lywma-danbooru-tooltip-section.lywma-danbooru-tooltip-prompt-section");
                            promptSection.appendChild($el("div.lywma-danbooru-tooltip-category-header", { textContent: "提示词" }));
                            if (tooltipPromptText) {
                                promptSection.appendChild($el("div.lywma-danbooru-tooltip-prompt-text", { textContent: tooltipPromptText }));
                            } else {
                                promptSection.appendChild($el("div.lywma-danbooru-tooltip-prompt-empty", { textContent: "该作品未附带可解析的提示词" }));
                            }
                            tagsContainer.appendChild(promptSection);
                        }

                        /* 复制按钮：复制全部标签（空格=AND 语法，便于直接粘进搜索框） */
                        const copyBar = $el("div.lywma-danbooru-tooltip-copybar");
                        const copyToClipboard = (text) => {
                            try {
                                navigator.clipboard.writeText(text);
                                return true;
                            } catch (err) {
                                try {
                                    const ta = document.createElement("textarea");
                                    ta.value = text; document.body.appendChild(ta); ta.select();
                                    document.execCommand("copy"); document.body.removeChild(ta);
                                    return true;
                                } catch (e2) { return false; }
                            }
                        };
                        const copyBtn = $el("button.lywma-danbooru-tooltip-copy", {
                            textContent: t('copyTags') || "复制标签",
                            title: t('copyTags') || "复制标签",
                        });
                        copyBtn.addEventListener("click", (ev) => {
                            ev.stopPropagation();
                            const all = [];
                            categoryOrder.forEach(cat => categorizedTags[cat].forEach(tg => all.push(tg)));
                            const text = all.join(" ");
                            copyToClipboard(text);
                            copyBtn.textContent = t('copied') || "已复制";
                            setTimeout(() => { copyBtn.textContent = t('copyTags') || "复制标签"; }, 1200);
                        });
                        copyBar.appendChild(copyBtn);
                        if (tooltipPromptText) {
                            const copyPromptBtn = $el("button.lywma-danbooru-tooltip-copy.lywma-danbooru-tooltip-copy-prompt", {
                                textContent: "复制提示词",
                                title: "复制提示词",
                            });
                            copyPromptBtn.addEventListener("click", (ev) => {
                                ev.stopPropagation();
                                copyToClipboard(tooltipPromptText);
                                copyPromptBtn.textContent = "已复制";
                                setTimeout(() => { copyPromptBtn.textContent = "复制提示词"; }, 1200);
                            });
                            copyBar.appendChild(copyPromptBtn);
                        }
                        const oldCopyBar = globalTooltip.querySelector('.lywma-danbooru-tooltip-copybar');
                        if (oldCopyBar) oldCopyBar.remove();
                        globalTooltip.insertBefore(copyBar, globalTooltip.firstChild);

                        globalTooltip.style.display = "block";

                        /* 定位一次（鼠标右侧/下方，越界翻转），不跟随移动 */
                        {
                            const rect = globalTooltip.getBoundingClientRect();
                            const buffer = 15;
                            let newLeft = e.clientX + buffer, newTop = e.clientY + buffer;
                            if (newLeft + rect.width > window.innerWidth) newLeft = e.clientX - rect.width - buffer;
                            if (newTop + rect.height > window.innerHeight) newTop = Math.max(0, e.clientY - rect.height - buffer);
                            globalTooltip.style.left = `${newLeft + window.scrollX}px`;
                            globalTooltip.style.top = `${newTop + window.scrollY}px`;
                        }

                        // 添加点击其他地方隐藏tooltip的保护机制
                        currentClickHandler = (e) => {
                            if (!wrapper.contains(e.target) && !globalTooltip.contains(e.target) && globalTooltip.style.display !== 'none') {
                                globalTooltip.style.display = "none";
                                document.removeEventListener('click', currentClickHandler);
                                currentClickHandler = null;
                            }
                        };

                        // 延迟添加点击监听器，避免立即触发
                        setTimeout(() => {
                            if (currentClickHandler) {
                                document.addEventListener('click', currentClickHandler);
                            }
                        }, 10);
                    });

                    /* 移开自动关闭：鼠标离开面板立即关；离开图片给 260ms 宽限（便于移进面板点复制） */
                    if (!globalTooltip.__gvkLeaveBound) {
                        globalTooltip.__gvkLeaveBound = true;
                        globalTooltip.addEventListener("mouseenter", () => {
                            clearTimeout(globalTooltip.__gvkHideTimer);
                        });
                        globalTooltip.addEventListener("mouseleave", () => {
                            globalTooltip.style.display = "none";
                            if (currentClickHandler) {
                                document.removeEventListener('click', currentClickHandler);
                                currentClickHandler = null;
                            }
                        });
                    }

                    wrapper.addEventListener("mouseleave", () => {
                        // 鼠标离开图片：若没进面板，260ms 后自动关；进入面板会取消这个定时器
                        currentTooltipId++;
                        clearTimeout(globalTooltip.__gvkHideTimer);
                        globalTooltip.__gvkHideTimer = setTimeout(() => {
                            if (globalTooltip.style.display === 'block') {
                                globalTooltip.style.display = "none";
                                if (currentClickHandler) {
                                    document.removeEventListener('click', currentClickHandler);
                                    currentClickHandler = null;
                                }
                            }
                        }, 260);
                    });

                    // 总是创建收藏按钮，无论用户是否登录
                    const currentSearch = searchInput.value.trim();
                    const postFavoriteTag = currentFavoriteTag();
                    const inFavoritesMode = hasFavoriteAuth() && postFavoriteTag && currentSearch.includes(postFavoriteTag);
                    // post._favorited 是历史记录里存下的“加载时刻已收藏”状态；本地收藏列表可能不全，
                    // 所以历史卡片优先用它，避免已收藏的图在历史里显示成未收藏。
                    const postFavKey = (post && post.source_site === "pixiv" && post.pixiv_id) ? `px_${post.pixiv_id}` : String(post.id);
                    const isFavorited = inFavoritesMode || post._favorited === true || userFavorites.includes(String(post.id)) || userFavorites.includes(postFavKey);
                    const favoriteButton = $el("button.lywma-danbooru-favorite-button", {
                        "data-post-id": post.id,
                        innerHTML: isFavorited ?
                            `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="#FFD700" stroke="#FFD700" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path>
                            </svg>` :
                            `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"></path>
                            </svg>`,
                        title: isFavorited ? t('unfavorite') : t('favorite'),
                        /* ⚠ $el 的 className 会整体覆盖标签名里带的类，基础类必须写全，
                           否则未收藏态拿不到 .lywma-danbooru-favorite-button（显隐 CSS 就失效） */
                        className: isFavorited ? 'lywma-danbooru-favorite-button favorited' : 'lywma-danbooru-favorite-button',
                        onclick: async (e) => {
                            e.stopPropagation(); // 阻止事件冒泡，避免触发图片选择

                            // 如果用户未登录，提示登录
                            if (!hasFavoriteAuth()) {
                                showToast(t('authRequired'), 'warning');
                                return;
                            }

                            // 在操作收藏前验证用户名和API Key的有效性

                            const currentlyFavorited = userFavorites.includes(String(post.id)) || userFavorites.includes(postFavKey) || inFavoritesMode
                                || (pixivFavoritesMode && post.source_site === "pixiv");
                            let result;

                            if (currentlyFavorited) {
                                // 取消收藏
                                result = await removeFromFavorites(post.id, favoriteButton);
                                if (result.success) {
                                    // 如果在收藏夹视图中，直接移除元素
                                    const currentSearch = searchInput.value.trim();
                                    if (post.source_site === "civitai") {
                                        if (civFavoritesMode) wrapper.remove();
                                    } else if (post.source_site === "pixiv") {
                                        // P站收藏夹视图：取消收藏后直接移除卡片
                                        if (pixivFavoritesMode) wrapper.remove();
                                    } else if (postFavoriteTag && currentSearch.includes(postFavoriteTag)) {
                                        wrapper.remove();
                                    }
                                }
                            } else {
                                // 添加收藏
                                result = await addToFavorites(post.id, favoriteButton);
                            }

                            // 错误已在函数内处理
                        }
                    });

                    // 创建按钮容器
                    const buttonsContainer = $el("div.lywma-danbooru-image-buttons");

                    // 创建编辑模式按钮
                    const editButton = $el("button.lywma-danbooru-edit-button", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                        </svg>`,
                        title: t('editMode'),
                        onclick: async (e) => {
                            e.stopPropagation();
                            const originalHTML = editButton.innerHTML;
                            editButton.disabled = true;
                            editButton.innerHTML = '<div class="spinner"></div>';
                            try {
                                const postForEdit = await hydrateGelbooruEditPost(post);
                                showEditPanel(postForEdit || post);
                            } catch (error) {
                                logger.warn("[editPanel] hydrate failed:", error);
                                showEditPanel(post);
                            } finally {
                                editButton.disabled = false;
                                editButton.innerHTML = originalHTML;
                            }
                        }
                    });

                    // 大图（查看原图）入口已移除：缩略图固定 200px，不再开新页看大图

                    // 打开图片源地址（Danbooru / Gelbooru 帖子页）
                    const sourceButton = $el("button.lywma-danbooru-source-button", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                            <polyline points="15 3 21 3 21 9"></polyline>
                            <line x1="10" y1="14" x2="21" y2="3"></line>
                        </svg>`,
                        title: t('openSource') || "打开图片源地址",
                        onclick: (e) => {
                            e.stopPropagation();
                            if (post.source_site === "civitai") {
                                const cid = (post._civItem && post._civItem.id) || String(post.id || "").replace(/^civ_/, "");
                                try { window.open(`https://civitai.com/images/${cid}`, "_blank"); } catch (err) { /* 忽略 */ }
                                return;
                            }
                            if (post.source_site === "pixiv") {
                                const wid = post.pixiv_id || String(post.id || "").replace(/^px_/, "");
                                try { window.open(`https://www.pixiv.net/artworks/${wid}`, "_blank"); } catch (err) { /* 忽略 */ }
                                return;
                            }
                            const site = post.source_site === "gelbooru" ? "gelbooru" : "danbooru";
                            const url = site === "gelbooru"
                                ? `https://gelbooru.com/index.php?page=post&s=view&id=${post.id}`
                                : `https://danbooru.donmai.us/posts/${post.id}`;
                            try { window.open(url, "_blank"); } catch (err) { /* 忽略 */ }
                        }
                    });

                    /* 卡片作者按钮（逻辑对齐 C 站）：点一下就把作者填进面板的作者筛选。
                       G 站列表接口不带分类标签，真实作者要等详情水合，所以这里按需取一次。
                       C站作者 = item.username。 */
                    const firstArtistTag = () => {
                        if (post.source_site === "civitai") {
                            return String((post._civItem && post._civItem.username) || "").trim();
                        }
                        if (post.source_site === "pixiv") {
                            return String(post.username || post.tag_string_artist || (post._pixivItem && post._pixivItem.userName) || "").trim();
                        }
                        return String(post.tag_string_artist || "").split(/\s+/).filter(Boolean)[0] || "";
                    };
                    const cardAuthorButton = $el("button.lywma-danbooru-author-button", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
                                <circle cx="12" cy="7" r="4"></circle>
                            </svg>`,
                        title: "按作者筛选",
                        onclick: async (e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            let artistTag = firstArtistTag();
                            if (!artistTag && (post.source_site === "gelbooru")) {
                                const detail = await fetchOriginalPost(post.id, "gelbooru");
                                artistTag = String((detail && detail.tag_string_artist) || "").split(/\s+/).filter(Boolean)[0] || "";
                                if (artistTag) {
                                    post.tag_string_artist = String(detail.tag_string_artist || artistTag);
                                }
                            }
                            if (!artistTag) {
                                showToast("这张图没有作者标签", "warning");
                                return;
                            }
                            const authorDisplay = (post.source_site === "civitai" || post.source_site === "pixiv") ? artistTag : artistTag.replace(/_/g, " ");
                            cardAuthorButton.dataset.artist = artistTag;
                            cardAuthorButton.title = `按作者筛选：${authorDisplay}`;
                            authorDirty = true;
                            authorInput.value = authorDisplay;
                            commitAuthor();
                        }
                    });
                    const postArtistTag = firstArtistTag();
                    if (postArtistTag) {
                        const postArtistDisplay = (post.source_site === "civitai" || post.source_site === "pixiv") ? postArtistTag : postArtistTag.replace(/_/g, " ");
                        cardAuthorButton.dataset.artist = postArtistTag;
                        cardAuthorButton.title = `按作者筛选：${postArtistDisplay}`;
                        if (activeAuthorTag() === postArtistTag) cardAuthorButton.classList.add("active");
                    }

                    /* ♥ 收藏按钮单独放图片左上角：已收藏常驻，未收藏仍悬停才显形 */
                    const leftButtonsContainer = $el("div.lywma-danbooru-image-left-buttons");
                    leftButtonsContainer.appendChild(favoriteButton);

                    // 编辑标签按钮是 D/G 的 tag 体系，C站 / P站不适用，隐藏
                    if (post.source_site !== "civitai" && post.source_site !== "pixiv") buttonsContainer.appendChild(editButton);
                    // 放大镜（查看大图）：所有站源通用，按设置里的分辨率拉图并弹浮层显示（默认 2048px）
                    const bigImageButton = $el("button.lywma-danbooru-big-button", {
                        innerHTML: `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="11" cy="11" r="7"></circle>
                            <line x1="16.5" y1="16.5" x2="21" y2="21"></line>
                        </svg>`,
                        title: t('viewImage') || "查看大图",
                        onclick: async (e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            let targetPost = post;
                            /* G 站列表页可能只有缩略图（preview-only），点大图前先补齐原图地址，
                               否则放大镜只能拿到 150px 缩略图 */
                            if (post.source_site === "gelbooru" && !isUsableOriginalUrl(post, post.file_url)) {
                                try {
                                    targetPost = await hydrateGelbooruPost(post, {
                                        requireTags: false,
                                        requireMedia: true,
                                        requireExactTags: false,
                                    });
                                } catch (err) { /* 水合失败则按现有地址尽力显示 */ }
                            }
                            openBigImage(targetPost, imgSite, img.currentSrc || img.src || "");
                        }
                    });
                    /* 鼠标移到放大镜上立刻预取快速大图（不再等 150ms），点下去直接命中 */
                    bigImageButton.addEventListener("pointerenter", () => {
                        prefetchBigImage(post, imgSite);
                    });
                    buttonsContainer.appendChild(bigImageButton);
                    buttonsContainer.appendChild(downloadButton);
                    if (cardAuthorButton) buttonsContainer.appendChild(cardAuthorButton);
                    buttonsContainer.appendChild(sourceButton);

                    /* 工作流按钮图标（C站 / P站共用）：上下两个实心圆点的简化工作流图形，
                       CSS 里 .lywma-danbooru-civ-wf-btn 负责常驻显示、居中和颜色 */
                    const WF_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><circle cx="8" cy="4.1" r="2.5"/><circle cx="8" cy="11.9" r="2.5"/></svg>';
                    /* 判断一个对象是不是 ComfyUI 的 API 格式工作流（{节点id: {class_type, inputs}}） */
                    const isComfyApiPrompt = (obj) => {
                        try {
                            if (typeof obj === "string") obj = JSON.parse(obj);
                            if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
                            const vals = Object.values(obj).filter(v => v && typeof v === "object");
                            if (!vals.length) return false;
                            const hit = vals.filter(v => typeof v.class_type === "string" && v.inputs && typeof v.inputs === "object" && !Array.isArray(v.inputs)).length;
                            return hit >= Math.max(1, Math.ceil(vals.length / 2));
                        } catch (e) { return false; }
                    };
                    /* aitag 的工作流数据会在节点 map 顶层混入 generation_data 之类的非节点信息；
                       ComfyUI 的 loadApiJson 会把每个顶层键都当节点处理，缺少 class_type 就会在
                       sanitizeNodeName 抛 TypeError 导致载入失败（半截图都不完整）。这里只保留合法节点项。 */
                    const cleanComfyApiPrompt = (obj) => {
                        try {
                            if (typeof obj === "string") obj = JSON.parse(obj);
                            if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
                            const out = {};
                            let n = 0;
                            for (const [k, v] of Object.entries(obj)) {
                                if (!v || typeof v !== "object" || Array.isArray(v)) continue;
                                if (typeof v.class_type !== "string" || !v.class_type.trim()) continue;
                                if (!v.inputs || typeof v.inputs !== "object" || Array.isArray(v.inputs)) continue;
                                out[k] = v;
                                n++;
                            }
                            return n > 0 ? out : null;
                        } catch (e) { return null; }
                    };
                    /* P站作品的 ai_json 有两种格式：
                       1) API 格式：{节点id:{class_type,inputs}}（可能混有 generation_data，需要先 cleanComfyApiPrompt）
                       2) UI/画布格式：{nodes:[...], links:[...], ...}（走 app.loadGraphData）
                       这里统一解析成 { kind: 'api'|'ui', data }，两种都能在新工作流里打开。 */
                    const parseComfyWorkflow = (obj) => {
                        try {
                            if (typeof obj === "string") obj = JSON.parse(obj);
                            if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
                            if (Array.isArray(obj.nodes) && obj.nodes.length
                                && (obj.links === undefined || Array.isArray(obj.links))) {
                                return { kind: "ui", data: obj };
                            }
                            const clean = cleanComfyApiPrompt(obj);
                            if (clean && isComfyApiPrompt(clean)) return { kind: "api", data: clean };
                            return null;
                        } catch (e) { return null; }
                    };
                    /* 在「新工作流标签」里打开，不覆盖当前正在编辑的工作流：
                       先点标签栏的「+ 新建空白工作流」，等新标签激活后，把新标签名当文件名传给 loadFn，
                       ComfyUI 的 loadApiJson / loadGraphData 会直接复用这个新空白标签（不会再新开多余标签）。 */
                    const openWorkflowInNewTab = async (loadFn, fallbackName) => {
                        const d = (typeof document !== "undefined") ? document : null;
                        const getActiveTabBtn = () => d ? d.querySelector('[data-testid="workflow-tab"] button[data-slot="tabs-trigger"][data-state="active"]') : null;
                        const prevBtn = getActiveTabBtn();
                        const prevTitle = prevBtn ? (prevBtn.innerText || "").trim() : "";
                        const plusBtn = d ? (d.querySelector(".new-blank-workflow-button")
                            || d.querySelector('button[aria-label="New Blank Workflow"]')
                            || d.querySelector('button[aria-label="新建空白工作流"]')) : null;
                        let newTitle = "";
                        if (plusBtn) {
                            try { plusBtn.click(); } catch (e) { /* 忽略 */ }
                            const t0 = Date.now();
                            while (Date.now() - t0 < 3000) {
                                await new Promise(r => setTimeout(r, 80));
                                const b = getActiveTabBtn();
                                const title = b ? (b.innerText || "").trim() : "";
                                if (b && b !== prevBtn && title && title !== prevTitle) { newTitle = title; break; }
                            }
                        }
                        if (!newTitle) {
                            /* 没抓到新标签（前端 DOM 结构变化）：仍按原文件名载入，ComfyUI 会自行新建临时工作流 */
                            await loadFn(fallbackName);
                            return;
                        }
                        const fileName = /\.json$/i.test(newTitle) ? newTitle : `${newTitle}.json`;
                        await loadFn(fileName);
                    };

                    /* C站专属按钮：仅在站源=Civitai 的卡片上显示（工作流/模型资源/外链），
                       直接复用 C站后端路由；其余站源保持原样。 */
                    if (post.source_site === "civitai" && post._civItem) {
                        const civItem = post._civItem;
                        const civMeta = civItem.meta || {};
                        const mkCivBtn = (svg, title, onClick) => {
                            const b = $el("button.lywma-danbooru-civ-btn", { title });
                            b.innerHTML = svg;
                            b.addEventListener("click", (ev) => {
                                ev.stopPropagation();
                                ev.preventDefault();
                                onClick();
                            });
                            return b;
                        };
                        const GEM_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M4.6 3.2h6.8l2.3 3.1L8 13.2 2.3 6.3z"/><path d="M2.3 6.3h11.4M4.6 3.2 6 6.3 8 13.2 10 6.3 11.4 3.2"/></svg>';
                        // 外链跳过：通用「打开图片源地址」按钮已对 C站 指向 civitai.com/images/<id>
                        // 模型资源：图片源信息优先——civitaiResources / meta.resources / meta.models + Model（见 mergeCivResources）；
                        // 图片源里一个模型都没有时，才退回从工作流里解析底模（Checkpoint / UNet）
                        let civResources = mergeCivResources(civMeta, civItem);
                        if (!civResources.length && civMeta.comfy) {
                            civResources = civWorkflowBaseResources(civMeta.comfy);
                        }
                        if (civResources.length > 0) {
                            const gemBtn = mkCivBtn(GEM_SVG, "查找模型", () => {
                                const cid = civItem.id || String(post.id || "").replace(/^civ_/, "");
                                showCivResourcesDialog(civResources, cid, civMeta.comfy);
                            });
                            /* 悬停卡片就提前向后端预热（后端 get_resource_info 有 6 小时内存缓存），
                               等真正点开弹窗时直接命中缓存，不用再等 2~3 秒的 Civitai 查询 */
                            let civPrefetched = false;
                            const prefetchCivResources = () => {
                                if (civPrefetched) return;
                                civPrefetched = true;
                                maFetch("/malora_civitai/get_resource_info", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ resources: civResources, image_id: (civItem.id || String(post.id || "").replace(/^civ_/, "")) || "" }),
                                }).catch(() => {});
                            };
                            try { wrapper.addEventListener("mouseenter", prefetchCivResources, { passive: true }); } catch (e) { /* ignore */ }
                            gemBtn.addEventListener("pointerenter", prefetchCivResources);
                            buttonsContainer.appendChild(gemBtn);
                        }
                        // 工作流：meta.comfy 存在才显示；该按钮常驻（不随悬停隐藏），点击在新工作流标签中打开
                        if (civMeta.comfy) {
                            const wfBtn = mkCivBtn(WF_SVG, "在新工作流中打开 ComfyUI 工作流", async () => {
                                try {
                                    let raw = typeof civMeta.comfy === "string" ? civMeta.comfy : JSON.stringify(civMeta.comfy);
                                    raw = raw.replace(/:\s*(undefined|NaN)/g, ": null");
                                    const parsed = JSON.parse(raw);
                                    const wf = parsed.workflow || parsed;
                                    if (wf && Array.isArray(wf.nodes) && Array.isArray(wf.links)) {
                                        if (typeof app !== "undefined" && app && typeof app.loadGraphData === "function") {
                                            await openWorkflowInNewTab(async () => { await app.loadGraphData(wf); }, null);
                                            showToast("已在新工作流中打开", "success");
                                        } else {
                                            showToast("当前 ComfyUI 不支持直接载入工作流", "error");
                                        }
                                    } else {
                                        showToast("该工作流数据格式不正确", "error");
                                    }
                                } catch (e) { showToast("载入工作流失败: " + (e?.message || e), "error"); }
                            });
                            /* 工作流图标常驻：放到左上角收藏星标的右边（左容器不随悬停隐藏，只让该按钮自己常显），
                               右上角容器的其它按钮（下载/作者/外链/模型）保持原来的悬停显隐行为 */
                            wfBtn.classList.add("lywma-danbooru-civ-wf-btn");
                            leftButtonsContainer.appendChild(wfBtn);
                        }
                        /* 有工作流但没有模型资源（没有钻石「查找模型」按钮）的 C站卡片：
                           右上角加一个和 P站一样的「M」——MA加载器解析，把这张图的工作流交给 MA-Loader 自动解析 */
                        if (civMeta.comfy && civResources.length === 0) {
                            const civMa = (typeof window !== "undefined" && window.__lywMALoader) || null;
                            const cid = civItem.id || String(post.id || "").replace(/^civ_/, "");
                            const wfFile = civWorkflowFile(civMeta.comfy, cid);
                            if (civMa && typeof civMa.openLoraStringImport === "function" && wfFile) {
                                const civMaBtn = mkCivBtn("", "MA加载器解析：把这张图的工作流交给 lyw-MA-Loader 的「LORA 串导入」自动解析 LoRA", () => {
                                    try { civMa.openLoraStringImport({ files: [wfFile] }); } catch (e) {
                                        showToast("打开 MA加载器解析 失败: " + (e?.message || e), "error");
                                    }
                                });
                                civMaBtn.classList.add("lywma-danbooru-px-ma-btn");
                                civMaBtn.textContent = "M";
                                buttonsContainer.appendChild(civMaBtn);
                            }
                        }
                    }

                    /* P站：AI_type=ComfyUI 的作品带有 ComfyUI API 工作流（aitag 详情的 ai_json），
                       和 C站一样把工作流按钮常驻放在左上角收藏星标右边；
                       点它时按需拉作品详情，用 app.loadApiJson 把 API 格式工作流载入画布。 */
                    if (post.source_site === "pixiv") {
                        const pxAiType = String(post.ai_type || (post._pixivItem && (post._pixivItem.AI_type || post._pixivItem.ai_type)) || "").toLowerCase();
                        /* 显示规则对齐 C站「有工作流才显示」：
                           列表接口只知道 AI_type，所以 ComfyUI 作品先显示按钮；
                           若详情接口已确认该作品没有真实工作流（has_workflow === false），就不再显示。 */
                        const pxHasWf = post.has_workflow === true || (post.has_workflow !== false && pxAiType === "comfyui");
                        if (pxHasWf) {
                            const wfBtn = $el("button.lywma-danbooru-civ-btn", { title: "在新工作流中打开 ComfyUI 工作流" });
                            wfBtn.innerHTML = WF_SVG;
                            wfBtn.addEventListener("click", async (ev) => {
                                ev.stopPropagation();
                                ev.preventDefault();
                                try {
                                    let detail = post._pixivDetail;
                                    let detailErr = null;
                                    if (!detail) {
                                        try {
                                            detail = await fetchPixivDetail(post);
                                            applyPixivDetailToPost(post, detail);
                                        } catch (e) { detailErr = e; }
                                    }
                                    if (!detail && detailErr) {
                                        showToast("获取 P站作品详情失败：" + (detailErr?.message || detailErr), "error");
                                        return;
                                    }
                                    let wf = detail && detail.workflow ? parseComfyWorkflow(detail.workflow) : null;
                                    if (!wf) {
                                        const imgs = (detail && Array.isArray(detail.images)) ? detail.images : [];
                                        for (const im of imgs) {
                                            const aj = im && im.ai_json;
                                            const parsed = aj ? parseComfyWorkflow(aj) : null;
                                            if (parsed) { wf = parsed; break; }
                                        }
                                    }
                                    if (!wf) {
                                        /* 详情已拿到但确实没有可用工作流：标为 false 并收掉这张卡的按钮，避免一直误显示 */
                                        if (detail) {
                                            post.has_workflow = false;
                                            try { wfBtn.remove(); } catch (e) { /* 忽略 */ }
                                        }
                                        showToast("该作品没有可用的 ComfyUI 工作流数据", "error");
                                        return;
                                    }
                                    const wid = post.pixiv_id || String(post.id || "").replace(/^px_/, "");
                                    await openWorkflowInNewTab(async (fileName) => {
                                        if (wf.kind === "ui") {
                                            if (typeof app === "undefined" || !app || typeof app.loadGraphData !== "function") {
                                                throw new Error("当前 ComfyUI 不支持载入画布工作流");
                                            }
                                            await app.loadGraphData(wf.data);
                                        } else {
                                            if (typeof app === "undefined" || !app || typeof app.loadApiJson !== "function") {
                                                throw new Error("当前 ComfyUI 不支持直接载入 API 工作流");
                                            }
                                            await app.loadApiJson(wf.data, fileName || `pixiv_${wid}.json`);
                                        }
                                    }, `pixiv_${wid}.json`);
                                    showToast("已在新工作流中打开", "success");
                                } catch (e) {
                                    showToast("载入工作流失败: " + (e?.message || e), "error");
                                }
                            });
                            wfBtn.classList.add("lywma-danbooru-civ-wf-btn");
                            leftButtonsContainer.appendChild(wfBtn);
                        }

                        /* P站：MA加载器解析按钮（标志 M）——点击联动打开 lyw-MA-Loader 的「LORA 串导入」。
                           不再把整段提示词塞进去（会把普通的逗号分段都当成 LoRA），而是从作品的 ComfyUI 工作流
                           （ai_json / detail.workflow）里读出真正的 LoRA 加载节点（lora_name + strength_model），
                           拼成 <lora:名字:权重:权重> 串再交给 MA-Loader；工作流里没找到时才退回提示词里的 <lora:...> 标签。
                           只在确认有 LoRA 信息的卡片上显示：带工作流标志的立即显示；
                           其余卡片悬停时拉一次详情，确认有 LoRA 才补上按钮 */
                        const pxMa = (typeof window !== "undefined" && window.__lywMALoader) || null;
                        if (pxMa && typeof pxMa.openLoraStringImport === "function") {
                            const pxStripLoraName = (s) => String(s || "").replace(/\\/g, "/").split("/").pop()
                                .replace(/\.(safetensors|ckpt|pt|pth|bin)$/i, "").trim();
                            const pxClampW = (v) => {
                                const n = parseFloat(v);
                                return Number.isFinite(n) ? Math.max(-10, Math.min(10, Math.round(n * 100) / 100)) : 1;
                            };
                            /* 从一份已解析的工作流里取 LoRA 节点：兼容 API 格式（class_type+inputs）与 UI 格式（nodes+widgets_values） */
                            const pxCollectLorasFromWf = (wf) => {
                                const out = [];
                                const seen = new Set();
                                const push = (rawName, w) => {
                                    const n = pxStripLoraName(rawName);
                                    if (!n) return;
                                    const key = n.toLowerCase();
                                    if (seen.has(key)) return;
                                    seen.add(key);
                                    out.push({ name: n, weight: pxClampW(w) });
                                };
                                const scanInputsObj = (inp) => {
                                    if (!inp || typeof inp !== "object") return;
                                    if (inp.lora_name) push(inp.lora_name, inp.strength_model ?? inp.strength ?? inp.model_strength ?? inp.lora_strength ?? 1);
                                    /* rgthree Power Lora Loader 之类：inputs.lora_1 = { on, lora, strength } */
                                    for (const k of Object.keys(inp)) {
                                        const v = inp[k];
                                        if (v && typeof v === "object" && !Array.isArray(v) && typeof v.lora === "string") {
                                            if (v.on !== false) push(v.lora, v.strength);
                                        }
                                    }
                                };
                                if (!wf || !wf.data) return out;
                                if (wf.kind === "api") {
                                    for (const node of Object.values(wf.data)) {
                                        if (!node || typeof node !== "object") continue;
                                        if (!/lora/i.test(String(node.class_type || ""))) continue;
                                        scanInputsObj(node.inputs);
                                    }
                                } else {
                                    for (const node of (Array.isArray(wf.data.nodes) ? wf.data.nodes : [])) {
                                        if (!node || typeof node !== "object") continue;
                                        if (!/lora/i.test(String(node.type || node.class_type || ""))) continue;
                                        const wv = node.widgets_values;
                                        if (Array.isArray(wv) && typeof wv[0] === "string") {
                                            push(wv[0], wv[1]);
                                        } else if (wv && typeof wv === "object") {
                                            if (Array.isArray(wv)) {
                                                for (const it of wv) {
                                                    if (it && typeof it === "object" && typeof it.lora === "string" && it.on !== false) push(it.lora, it.strength);
                                                }
                                            } else {
                                                scanInputsObj(wv);
                                            }
                                        }
                                    }
                                }
                                return out;
                            };
                            /* 兜底：提示词里显式写着的 <lora:名字:权重[:CLIP权重]> 标签 */
                            const pxCollectLorasFromPrompt = (txt) => {
                                const out = [];
                                const seen = new Set();
                                const re = /<\s*lora\s*:\s*([^:>]+?)\s*(?::\s*([-+]?[0-9.]+))?\s*(?::\s*([-+]?[0-9.]+))?\s*>/gi;
                                let mm;
                                while ((mm = re.exec(String(txt || "")))) {
                                    const n = pxStripLoraName(mm[1]);
                                    if (!n || seen.has(n.toLowerCase())) continue;
                                    seen.add(n.toLowerCase());
                                    out.push({ name: n, weight: pxClampW(mm[2] || mm[3] || 1) });
                                }
                                return out;
                            };
                            /* 汇总该作品所有可用 LoRA：优先工作流（detail.workflow / images[].ai_json），没有才退回提示词标签 */
                            const pxCollectLoras = () => {
                                const detail = post._pixivDetail || null;
                                if (detail) {
                                    const rawWfs = [];
                                    if (detail.workflow) rawWfs.push(detail.workflow);
                                    for (const im of (Array.isArray(detail.images) ? detail.images : [])) {
                                        if (im && im.ai_json) rawWfs.push(im.ai_json);
                                    }
                                    for (const raw of rawWfs) {
                                        const wf = parseComfyWorkflow(raw);
                                        if (!wf) continue;
                                        const got = pxCollectLorasFromWf(wf);
                                        if (got.length) return got;
                                    }
                                }
                                return pxCollectLorasFromPrompt(post._pixivPrompt);
                            };
                            let pxMaBtn = null;
                            const ensurePxMaBtn = () => {
                                if (pxMaBtn) return;
                                pxMaBtn = $el("button.lywma-danbooru-civ-btn.lywma-danbooru-px-ma-btn", {
                                    textContent: "M",
                                    title: "MA加载器解析：把作品的工作流（和左上角工作流按钮同一份）交给 lyw-MA-Loader 自动解析 LoRA",
                                });
                                pxMaBtn.addEventListener("click", async (ev) => {
                                    ev.stopPropagation();
                                    ev.preventDefault();
                                    try {
                                        const wid = post.pixiv_id || String(post.id || "").replace(/^px_/, "");
                                        /* 直接复用左上角「工作流」按钮那套取工作流的逻辑：detail.workflow / images[].ai_json，
                                           拿到后包成 .json 文件交给 MA-Loader 的「LORA 串导入」自己解析（等同拖入工作流 JSON） */
                                        if (!post._pixivDetail) {
                                            try {
                                                const detail = await fetchPixivDetail(post);
                                                applyPixivDetailToPost(post, detail);
                                            } catch (e) { /* ignore */ }
                                        }
                                        const detail = post._pixivDetail || null;
                                        let wfRaw = detail && detail.workflow ? detail.workflow : null;
                                        if (!wfRaw && detail) {
                                            for (const im of (Array.isArray(detail.images) ? detail.images : [])) {
                                                if (im && im.ai_json) { wfRaw = im.ai_json; break; }
                                            }
                                        }
                                        if (wfRaw) {
                                            const wfText = typeof wfRaw === "string" ? wfRaw : JSON.stringify(wfRaw);
                                            pxMa.openLoraStringImport({ files: [new File([wfText], `pixiv_${wid}.json`, { type: "application/json" })] });
                                            return;
                                        }
                                        /* 该作品确实没有工作流：退回从提示词里的 <lora:...> 标签提取 */
                                        const entries = pxCollectLorasFromPrompt(post._pixivPrompt);
                                        if (!entries.length) {
                                            showToast("该作品的工作流/提示词里没有 LoRA 信息", "error");
                                            return;
                                        }
                                        if (typeof pxMa.resolveLoraName === "function") {
                                            for (const e2 of entries) {
                                                try {
                                                    const got = pxMa.resolveLoraName(e2.name);
                                                    if (got && got.found && got.name) e2.name = got.name;
                                                } catch (e) { /* ignore */ }
                                            }
                                        }
                                        const text = entries.map(e2 => `<lora:${e2.name}:${e2.weight.toFixed(2)}:${e2.weight.toFixed(2)}>`).join(" ");
                                        pxMa.openLoraStringImport({ text });
                                    } catch (e) {
                                        showToast("打开 MA加载器解析 失败: " + (e?.message || e), "error");
                                    }
                                });
                                buttonsContainer.appendChild(pxMaBtn);
                            };
                            if (pxHasWf || pxCollectLoras().length > 0) {
                                ensurePxMaBtn();
                            } else if (!post._pixivHydrated) {
                                /* 没有工作流标志的卡片：悬停时探测一次详情，确认工作流/提示词里有 LoRA 再显示 M */
                                let pxLoraProbed = false;
                                const probePixivLora = async () => {
                                    if (pxLoraProbed) return;
                                    pxLoraProbed = true;
                                    try {
                                        const detail = await fetchPixivDetail(post);
                                        applyPixivDetailToPost(post, detail);
                                    } catch (e) { return; }
                                    if (pxCollectLoras().length > 0) ensurePxMaBtn();
                                };
                                try { wrapper.addEventListener("mouseenter", probePixivLora, { passive: true }); } catch (e) { /* ignore */ }
                            }
                        }
                    }

                    wrapper.appendChild(img);
                    if (img.complete && img.naturalWidth) attachNsfwBlurThumb(wrapper, img);
                    wrapper.appendChild(leftButtonsContainer);
                    wrapper.appendChild(buttonsContainer);
                    /* P站多图作品：封面卡左下角显示合集张数（点击展开）；展开后的页卡左下角提供「返回封面」。
                       右下角不再显示 AI 类型角标，类型仍保留在 post.ai_type / image_type 里供内部识别。 */
                    if (post.source_site === "pixiv") {
                        if (post._pixivExpanded) {
                            const backBtn = $el("button.pixiv-collection-back", {
                                type: "button",
                                title: t("backToCover"),
                                innerHTML: `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M10.7 5.3a1 1 0 0 1 0 1.4L7.4 10H19a1 1 0 1 1 0 2H7.4l3.3 3.3a1 1 0 1 1-1.4 1.4l-5-5a1 1 0 0 1 0-1.4l5-5a1 1 0 0 1 1.4 0Z"/></svg><span>${t("backToCover")}</span>`,
                            });
                            backBtn.addEventListener("click", (e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                closePixivCollectionView();
                            });
                            wrapper.appendChild(backBtn);
                        } else {
                            const pxPageCount = Math.max(1, Number(post._pixivPageCount || post.image_count) || 1);
                            if (pxPageCount > 1) {
                                const badge = $el("button.pixiv-collection-badge", {
                                    type: "button",
                                    title: t("collectionExpandTitle"),
                                    innerHTML: `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 18V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2Z"/><circle cx="12" cy="10" r="2"/><path d="m9 18 3-3 3 3"/></svg><span data-px-count>${pxPageCount}</span>`,
                                });
                                badge.addEventListener("click", async (e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    if (badge.dataset.busy) return;
                                    badge.dataset.busy = "1";
                                    badge.style.opacity = "0.7";
                                    try {
                                        await openPixivCollectionView(post);
                                    } finally {
                                        badge.dataset.busy = "";
                                        badge.style.opacity = "";
                                    }
                                });
                                wrapper.appendChild(badge);
                            }
                        }
                    }
                    observeGelbooruPrefetch(wrapper, post);
                    /* 鼠标在卡片上停留 60ms 就先预取放大镜快速大图：从卡片移到按钮再点下去基本已命中 */
                    let cardBigPrefetchTimer = null;
                    const cancelCardBigPrefetch = () => {
                        if (cardBigPrefetchTimer) { clearTimeout(cardBigPrefetchTimer); cardBigPrefetchTimer = null; }
                    };
                    wrapper.addEventListener("pointerenter", () => {
                        if (cardBigPrefetchTimer) return;
                        cardBigPrefetchTimer = setTimeout(() => {
                            cardBigPrefetchTimer = null;
                            prefetchBigImage(post, imgSite);
                        }, 60);
                    });
                    wrapper.addEventListener("pointerleave", cancelCardBigPrefetch);

                    return wrapper;
                };

                const renderPost = (post, galleryPage = null) => {
                    if (post && post.error) {
                        logger.info(`[renderPost] 错误格: "${post.error}" pid=${post.pid || '?'} page=${post.page || '?'}`);
                    } else if (post) {
                        logger.debug(`[renderPost] 正常格: id=${post.id} galleryPage=${galleryPage || '?'}`);
                    }
                    const element = createPostElement(post, galleryPage);
                    if (element) {
                        imageGrid.appendChild(element);
                    }
                };

                // 错误格：渲染的同时 push 进 posts，保持 posts 与 DOM 一一对应
                // （回收逻辑 recycleOldItems 依赖此不变式，否则 splice 会错删真实 post）
                let _errSeq = 0;
                const errorCellsBySignature = new Map();
                const getGalleryErrorSignature = (errObj) => {
                    const info = formatGalleryError(errObj);
                    const details = errObj?.error_info?.details || {};
                    return [
                        info.title,
                        info.summary,
                        details.category || "",
                        details.status_code || "",
                        details.retries_exhausted ? "retries_exhausted" : "",
                    ].join("|");
                };
                const updateErrorCellCount = (entry) => {
                    entry.post.error_count = entry.count;
                    if (!entry.element) return;
                    entry.element.dataset.errorCount = String(entry.count);
                    const badge = entry.element.querySelector(".lywma-danbooru-error-merge-badge");
                    if (badge) {
                        badge.textContent = `同类错误已合并 x${entry.count}`;
                        badge.style.display = entry.count > 1 ? "block" : "none";
                    }
                };
                const renderErrorCell = (errObj, galleryPage = currentVisiblePage) => {
                    /* 失败提示改成轻量 toast，不再在瀑布流里塞整块错误排查面板（会挡住图片） */
                    const info = formatGalleryError(errObj);
                    const signature = getGalleryErrorSignature(errObj);
                    const now = Date.now();
                    const prev = errorCellsBySignature.get(signature);
                    if (prev && now - (prev.at || 0) < 3000) { prev.at = now; return null; }
                    errorCellsBySignature.set(signature, { at: now });
                    showToast(info.summary || info.title || "请求失败", "error");
                    return null;
                };

                const observer = new ResizeObserver(() => {
                    if (imageGrid.classList.contains("sg-gallery-grid")) return;
                    cachedColumnWidth = 0;
                    resizeGrid();
                });
                observer.observe(imageGrid);

                let scrollTimeout;
                imageGrid.addEventListener("scroll", () => {
                    // 补货判断统一收口到 maybeLoadMore，别再维护第二份阈值/比例
                    maybeLoadMore();
                    // Debounced scroll logic for page indicator
                    clearTimeout(scrollTimeout);
                    scrollTimeout = setTimeout(updateCurrentPageIndicator, 150);
                });

                searchInput.addEventListener("keydown", (e) => {
                    if (e.key === "Enter") {
                        saveToLocalStorage('searchValue', searchInput.value.trim());
                        fetchAndRender(true);
                    }
                });
                ratingSelect.addEventListener("change", () => {
                    saveToLocalStorage('ratingGroup', ratingSelect.value);
                    if (favoritesLocked === true) return;   // 收藏夹模式不启用分级
                    if (authorLocked === true) return;      // 作者查询时不启用分级
                    if (globalTooltip) {
                        globalTooltip.style.display = 'none';
                    }
                    fetchAndRender(true); // 保留，因为改变评分需要重新加载
                });
                // 排行榜语法是站点相关的：D站 order:rank，G站 sort:score
                const RANKING_TOKENS = ["order:rank", "sort:score"];
                const isRankingToken = (token) => RANKING_TOKENS.includes(token);
                const rankingTokenForSource = () => (((sourceSelect?.value || uiSettings.source_site || "danbooru") === "gelbooru") ? "sort:score" : "order:rank");
                const splitSearchTokens = (value) => value.split(',').map(token => token.trim()).filter(Boolean);

                // 检查和更新排行榜按钮状态的函数
                const updateRankingButtonState = () => {
                    const hasRanking = splitSearchTokens(searchInput.value).some(isRankingToken);
                    rankingButton.classList.toggle('active', hasRanking);
                };

                // 排行榜按钮点击事件
                rankingButton.addEventListener("click", () => {
                    const tokens = splitSearchTokens(searchInput.value.trim());
                    const hasRanking = tokens.some(isRankingToken);

                    if (hasRanking) {
                        searchInput.value = tokens.filter(token => !isRankingToken(token)).join(', ');
                        rankingButton.classList.remove('active');
                    } else {
                        // 互斥模式（默认）：开排行榜先清掉「收藏夹」「作者」
                        exclusivePick("ranking");
                        /* 排行榜按钮与排序下拉是同一条 order token：用按钮时把下拉复位，避免叠加 */
                        if (sortSelect.value) {
                            sortSelect.value = "";
                            saveToLocalStorage(`sortChoice_${currentSource()}`, "");
                        }
                        const tokensNow = splitSearchTokens(searchInput.value).filter(token => !isRankingToken(token));
                        tokensNow.push(rankingTokenForSource());
                        searchInput.value = tokensNow.join(', ');
                        rankingButton.classList.add('active');
                    }

                    // 刷新图像
                    saveToLocalStorage('searchValue', searchInput.value);
                    fetchAndRender(true);
                });

                // 监听搜索框变化，更新排行榜按钮状态
                /* 收藏夹模式锁：排序 / 时间 / 分级 三项在收藏夹激活时全部失效。
                   控件在下面才创建，这里先占个槽，创建后赋值，调用时判空。 */
                let favoritesControlLock = null;
                /* 作者模式的锁：时间 / 分级 两项失效（看这个作者的全部作品）。
                   控件同样在下面创建，先占槽后赋值。 */
                let authorLocked = false;
                let syncTimeRatingLock = () => {};
                // 更新收藏夹按钮状态
                const updateFavoritesButtonState = () => {
                    // 始终显示收藏夹按钮
                    favoritesButton.style.display = 'flex';

                    // C站：收藏夹按钮 = 收藏视图开关（不走搜索 token）
                    if (currentSource() === "civitai") {
                        favoritesButton.classList.toggle('active', civFavoritesMode);
                        if (favoritesControlLock) favoritesControlLock(false);
                        return;
                    }
                    // P站：同样是收藏视图开关（本地 pixiv_favorites.json，不走搜索 token）
                    if (currentSource() === "pixiv") {
                        favoritesButton.classList.toggle('active', pixivFavoritesMode);
                        if (favoritesControlLock) favoritesControlLock(false);
                        return;
                    }

                    if (!hasFavoriteAuth()) {
                        favoritesButton.classList.remove('active');
                        if (favoritesControlLock) favoritesControlLock(false);
                        return;
                    }

                    const currentValue = searchInput.value.trim();
                    const favTag = currentFavoriteTag();
                    const hasFavs = Boolean(favTag) && currentValue.includes(favTag);
                    if (hasFavs) {
                        favoritesButton.classList.add('active');
                    } else {
                        favoritesButton.classList.remove('active');
                    }
                    if (favoritesControlLock) favoritesControlLock(Boolean(hasFavs));
                };

                // 统一的搜索框输入处理函数
                const handleSearchInput = () => {
                    const currentValue = searchInput.value.trim();
                    if (previousSearchValue !== "" && currentValue === "") {
                        saveToLocalStorage('searchValue', '');
                        // 用户主动清空过搜索 → 记住这个状态，之后刷新/重启不再回填旧词
                        saveToLocalStorage('searchCleared', true);
                        fetchAndRender(true); // 清空搜索框时自动刷新
                    } else if (currentValue !== "") {
                        // 又输入了新词 → 取消"已清空"标记，并记住搜索词（跨会话可用）
                        saveToLocalStorage('searchCleared', false);
                        saveToLocalStorage('searchValue', currentValue);
                    }
                    previousSearchValue = currentValue;
                    updateRankingButtonState();
                    updateFavoritesButtonState();

                    const clearButton = searchContainer.querySelector('.lywma-danbooru-clear-search-button');
                    if (clearButton) {
                        clearButton.style.display = currentValue ? 'block' : 'none';
                    }
                };

                searchInput.addEventListener("input", handleSearchInput);

                // 收藏夹按钮点击事件
                favoritesButton.addEventListener("click", async () => {
                    if (currentSource() === "civitai") {
                        // C站收藏夹：切换收藏视图（走 /malora_civitai/get_favorites_images）
                        civFavoritesMode = !civFavoritesMode;
                        // 互斥：选中「收藏夹」时取消「工作流」和「历史」
                        if (civFavoritesMode) {
                            try { if (typeof exclusivePick === "function") exclusivePick("fav"); } catch (e) { /* 忽略 */ }
                        }
                        updateFavoritesButtonState();
                        fetchAndRender(true);
                        return;
                    }
                    if (currentSource() === "pixiv") {
                        // P站收藏夹：切换收藏视图（走 /malora_gallery/pixiv/get_favorites_images）
                        pixivFavoritesMode = !pixivFavoritesMode;
                        if (pixivFavoritesMode) {
                            try { if (typeof exclusivePick === "function") exclusivePick("fav"); } catch (e) { /* 忽略 */ }
                            // 进入前先同步一次本地收藏 id，保证卡片星星状态正确
                            void loadFavorites("pixiv");
                        }
                        updateFavoritesButtonState();
                        fetchAndRender(true);
                        return;
                    }
                    if (!hasFavoriteAuth()) {
                        showToast(t('authRequired'), 'warning');
                        return;
                    }


                    const favTag = currentFavoriteTag();
                    if (!favTag) {
                        showToast(t('authRequired'), 'warning');
                        return;
                    }
                    let currentValue = searchInput.value.trim();
                    const hasFavs = currentValue.includes(favTag);

                    if (hasFavs) {
                        // 移除收藏夹标签，并清理残留的逗号
                        let newValue = currentValue.replace(new RegExp(`\\s*${favTag}\\s*`), '');
                        // 清理多余的逗号和空格
                        newValue = newValue.replace(/,\s*,/g, ',').replace(/,\s*$/g, '').replace(/^\s*,/g, '').replace(/\s+/g, ' ').trim();
                        searchInput.value = newValue;
                    } else {
                        // 互斥模式（默认）：开收藏夹先清掉「排行榜」「作者」
                        exclusivePick("fav");
                        currentValue = searchInput.value.trim();
                        let newValue;
                        if (currentValue) {
                            // 如果前面已经有内容，用逗号分隔，但检查末尾是否已有逗号（后面可能有空格）
                            const hasTrailingComma = /\s*,\s*$/.test(currentValue);
                            const separator = hasTrailingComma ? ' ' : ', ';
                            newValue = `${currentValue}${separator}${favTag}`;
                        } else {
                            newValue = favTag;
                        }
                        searchInput.value = newValue;
                        // 进入收藏夹模式时，不需要手动加载收藏列表，因为 fetchAndRender 会获取
                    }
                    updateFavoritesButtonState();
                    saveToLocalStorage('searchValue', searchInput.value);
                    fetchAndRender(true);
                });

                /* ===== 作者查找控件（逻辑对齐 C 站） ===== */
                const authorInput = SG_UI.el("input", {
                    className: "lywma-danbooru-author-input sg-input sg-input--grow",
                    type: "text",
                    placeholder: "作者名",
                    title: "按作者筛选：填 Danbooru / Gelbooru 的作者 tag 名",
                    value: dAuthorName
                });
                const authorClearButton = SG_UI.el("button", {
                    className: "sg-author-clear",
                    type: "button",
                    html: ICONS.close,
                    title: "清空作者筛选",
                    style: {
                        position: "absolute", right: "4px", top: "50%", transform: "translateY(-50%)",
                        width: "16px", height: "16px", padding: "0", border: "0", borderRadius: "50%",
                        background: "transparent", color: "rgba(255,255,255,.6)", cursor: "pointer",
                        display: dAuthorName ? "flex" : "none",
                        alignItems: "center", justifyContent: "center"
                    }
                });
                const authorWrap = SG_UI.el("div", {
                    className: "sg-author-wrap",
                    style: { position: "relative", display: "flex", flex: "0 1 96px" }
                }, [authorInput, authorClearButton]);

                /* 模式互斥：历史 / 收藏夹 / 工作流 / 作者 像单选一样互斥（见 exclusivePick） */
                const dropSearchTokens = (predicate) => {
                    const tokens = splitSearchTokens(searchInput.value);
                    const kept = tokens.filter(token => !predicate(token));
                    if (kept.length === tokens.length) return false;
                    searchInput.value = kept.join(', ');
                    saveToLocalStorage('searchValue', searchInput.value);
                    return true;
                };
                const clearAuthorName = () => {
                    if (!dAuthorName && !authorInput.value) return false;
                    dAuthorName = "";
                    authorInput.value = "";
                    saveToLocalStorage(authorStorageKey(currentSource()), "");
                    authorClearButton.style.display = "none";
                    authorLocked = false;
                    syncTimeRatingLock();
                    return true;
                };
                /* ===== 模式互斥：「历史 / 收藏夹 / 工作流 / 作者」四者像单选一样互斥 =====
                   后选中的会取消先选中的（永远互斥，不受任何开关影响）。
                   另：排行榜 token 也一并让位（排序与收藏夹/作者不叠加）。
                   source 取值："fav" | "wf" | "history" | "author" | "ranking"。 */
                let refreshHistoryButton = null;   // 下方 historyButton 定义后赋值，供互斥时刷新按钮高亮
                const exclusivePick = (source) => {
                    // 1) 历史
                    if (source !== "history" && historyMode) {
                        historyMode = false;
                        try { if (refreshHistoryButton) refreshHistoryButton(); } catch (e) { /* 忽略 */ }
                    }
                    // 2) 工作流（C站 / P站各一个，各管各的；程序改 checked 不会触发 change，
                    //    所以这里要手动把 .sg-check 的 is-on 高亮一起摘掉）
                    if (source !== "wf" && currentSource() === "civitai"
                        && typeof civWfBox !== "undefined" && civWfBox && civWfBox.checked) {
                        civWfBox.checked = false;
                        try {
                            saveToLocalStorage(WF_ONLY_KEY, "0");
                            if (typeof civWfCheck !== "undefined" && civWfCheck) civWfCheck.classList.remove("is-on");
                            if (typeof snapshotNodeUiState === "function") snapshotNodeUiState();
                        } catch (e) { /* 忽略 */ }
                    }
                    if (source !== "wf" && currentSource() === "pixiv"
                        && typeof pixivWfBox !== "undefined" && pixivWfBox && pixivWfBox.checked) {
                        pixivWfBox.checked = false;
                        try {
                            saveToLocalStorage(PIXIV_WF_ONLY_KEY, "0");
                            if (typeof pixivWfCheck !== "undefined" && pixivWfCheck) pixivWfCheck.classList.remove("is-on");
                            if (typeof snapshotNodeUiState === "function") snapshotNodeUiState();
                        } catch (e) { /* 忽略 */ }
                    }
                    // 3) 收藏夹（C站 / P站是收藏视图开关，D/G 是搜索 token）
                    if (source !== "fav") {
                        if (civFavoritesMode) {
                            civFavoritesMode = false;
                            updateFavoritesButtonState();
                        }
                        if (pixivFavoritesMode) {
                            pixivFavoritesMode = false;
                            updateFavoritesButtonState();
                        }
                    }
                    // 4) 作者
                    if (source !== "author") clearAuthorName();
                    // 排行榜 token 让位
                    if (source !== "ranking" && dropSearchTokens(isRankingToken)) {
                        updateRankingButtonState();
                    }
                    // D/G 收藏夹 token 让位
                    if (source !== "fav") {
                        const favTag = currentFavoriteTag();
                        if (hasFavoriteAuth() && favTag && dropSearchTokens(token => token === favTag)) {
                            updateFavoritesButtonState();
                        }
                    }
                };

                let authorDirty = false;
                const setAuthorName = (name) => {
                    dAuthorName = String(name || "").trim();
                    authorInput.value = dAuthorName;
                    saveToLocalStorage(authorStorageKey(currentSource()), dAuthorName);
                    authorClearButton.style.display = dAuthorName ? "flex" : "none";
                    /* 作者查询时时间 / 分级灰掉（请求层也不带这两个条件） */
                    authorLocked = Boolean(activeAuthorTag());
                    syncTimeRatingLock();
                };
                const commitAuthor = () => {
                    if (!authorDirty) return;
                    authorDirty = false;
                    /* 互斥模式下：有作者名就取消「排行榜」「收藏夹」；清空则什么都不动 */
                    if (authorInput.value.trim()) exclusivePick("author");
                    setAuthorName(authorInput.value);
                    const tagNow = activeAuthorTag();
                    document.querySelectorAll('.lywma-danbooru-author-button[data-artist]').forEach((btn) => {
                        btn.classList.toggle('active', Boolean(tagNow) && btn.dataset.artist === tagNow);
                    });
                    fetchAndRender(true);
                };

                authorInput.addEventListener("input", () => {
                    authorDirty = true;
                    authorClearButton.style.display = authorInput.value.trim() ? "flex" : "none";
                    if (authorInput.value.trim()) exclusivePick("author");
                });
                authorInput.addEventListener("keydown", (e) => {
                    if (e.key === "Enter") {
                        e.preventDefault();
                        commitAuthor();
                    }
                });
                authorInput.addEventListener("change", () => {
                    /* 失焦即生效：与 C 站「输入作者名直接筛选」一致 */
                    commitAuthor();
                });
                authorClearButton.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    authorInput.value = "";
                    authorDirty = true;
                    commitAuthor();
                    authorInput.focus();
                });

                /* 「多重筛选」开关已移除：第二排的 历史 / 收藏夹 / 工作流 / 作者 固定单选互斥，不再允许叠加。 */

                /* ===== 排序 / 时间（与 C 站同款两个下拉，排在来源站点后面） =====
                   排序是站点相关 token（D 站 order:*，G 站 sort:*），请求层拼接，
                   不进搜索框；时间复用筛选里的起始时间，不额外造语法。 */
                const SORT_TABLES = {
                    danbooru: [
                        ["", "默认排序"],
                        ["order:rank", "排行榜"],
                        ["order:score", "热度"],
                        ["order:favcount", "收藏数"],
                        ["order:id_desc", "最新"]
                    ],
                    gelbooru: [
                        ["", "默认排序"],
                        ["sort:score", "评分"],
                        ["sort:updated", "最近更新"],
                        ["sort:random", "随机"]
                    ]
                };
                const PERIOD_TABLE = [
                    ["", "所有时间"],
                    ["day", "今天"],
                    ["week", "最近一周"],
                    ["month", "最近一月"],
                    ["year", "最近一年"]
                ];
                const sortSelect = $el("select.lywma-danbooru-sort-select.sg-select", {
                    title: "排序：按热度 / 收藏数 / 最新等重排（站点相关语法，不写进搜索框）"
                });
                const periodSelect = $el("select.lywma-danbooru-period-select.sg-select", {
                    title: "时间：只看最近一段时间（等价于在筛选里设定起始时间）"
                });
                function rebuildSortOptions() {
                    const site = currentSource();
                    const table = SORT_TABLES[site] || SORT_TABLES.danbooru;
                    const saved = loadFromLocalStorage(`sortChoice_${site}`, "") || "";
                    sortSelect.textContent = "";
                    for (const [val, label] of table) {
                        sortSelect.appendChild($el("option", { value: val, textContent: label }));
                    }
                    sortSelect.value = table.some(([v]) => v === saved) ? saved : "";
                }
                for (const [val, label] of PERIOD_TABLE) {
                    periodSelect.appendChild($el("option", { value: val, textContent: label }));
                }
                const savedPeriod = loadFromLocalStorage("periodChoice", "") || "";
                periodSelect.value = PERIOD_TABLE.some(([v]) => v === savedPeriod) ? savedPeriod : "";
                rebuildSortOptions();

                const toLocalDatetimeValue = (d) => (
                    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
                    + `T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
                );
                const applyPeriodChoice = (value) => {
                    if (!value) {
                        filterState.startTime = null;
                        filterState.endTime = null;
                    } else {
                        const start = new Date();
                        if (value === "day") start.setHours(0, 0, 0, 0);
                        else if (value === "week") start.setDate(start.getDate() - 7);
                        else if (value === "month") start.setMonth(start.getMonth() - 1);
                        else if (value === "year") start.setFullYear(start.getFullYear() - 1);
                        filterState.startTime = toLocalDatetimeValue(start);
                        filterState.endTime = null;
                    }
                    saveToLocalStorage('filterData', filterState);
                    if (filterWidget) filterWidget.value = JSON.stringify(filterState);
                    if (filterState.startTime || filterState.endTime || filterState.startPage) {
                        filterButton.classList.add('active');
                    } else {
                        filterButton.classList.remove('active');
                    }
                };
                sortSelect.addEventListener("change", () => {
                    saveToLocalStorage(`sortChoice_${currentSource()}`, sortSelect.value);
                    /* 排序下拉和「排行榜」按钮是同一条 order token 的两个入口：
                       动下拉时把按钮写进搜索框的那条摘掉，避免两条排序打架 */
                    if (sortSelect.value) {
                        dropSearchTokens(isRankingToken);
                        updateRankingButtonState();
                        saveToLocalStorage('searchValue', searchInput.value);
                    }
                    fetchAndRender(true);
                });
                periodSelect.addEventListener("change", () => {
                    saveToLocalStorage("periodChoice", periodSelect.value);
                    applyPeriodChoice(periodSelect.value);
                    fetchAndRender(true);
                });

                /* 时间 / 分级的灰锁状态由「收藏夹」「作者」两边共同决定，
                   单独抽出来算，避免一边解禁把另一边需要的禁用态也解掉。 */
                syncTimeRatingLock = () => {
                    const locked = Boolean(favoritesLocked) || Boolean(authorLocked);
                    periodSelect.classList.toggle('sg-select--locked', locked);
                    periodSelect.disabled = locked;
                    periodSelect.title = locked
                        ? (favoritesLocked ? "收藏夹模式下不启用时间筛选" : "作者查询时不启用时间筛选")
                        : "时间：只看最近一段时间（等价于在筛选里设定起始时间）";

                    ratingSelect.classList.toggle('sg-select--locked', locked);
                    ratingSelect.disabled = locked;
                    ratingSelect.title = locked
                        ? (favoritesLocked ? "收藏夹模式下不启用分级筛选" : "作者查询时不启用分级筛选")
                        : t('ratingTooltip');
                };

                favoritesControlLock = (on) => {
                    if (favoritesLocked === on) return;
                    favoritesLocked = on;

                    /* 收藏夹模式下这三项不隐藏，只是灰掉、点不动 */
                    sortSelect.classList.toggle('sg-select--locked', on);
                    sortSelect.disabled = on;
                    /* 时间 / 分级：作者模式也可能同时锁着，交给统一函数判定 */
                    syncTimeRatingLock();

                    if (on) {
                        if (sortSelect.value) {
                            sortSelect.value = "";
                            saveToLocalStorage(`sortChoice_${currentSource()}`, "");
                        }
                        if (periodSelect.value) {
                            periodSelect.value = "";
                            saveToLocalStorage('periodChoice', "");
                            applyPeriodChoice("");
                        }
                        /* 分级只灰掉、不动勾选状态：全选会把按钮标签写成「全部」，
                           把用户原来选的分级名也一起吞掉。请求层已用 favoritesLocked 兜底不发 rating。 */
                    } else {
                        rebuildSortOptions();
                        const savedPeriod = loadFromLocalStorage("periodChoice", "") || "";
                        periodSelect.value = PERIOD_TABLE.some(([v]) => v === savedPeriod) ? savedPeriod : "";
                        applyPeriodChoice(periodSelect.value);
                    }
                };

                refreshButton.addEventListener("click", () => {
                    fetchAndRender(true, currentVisiblePage, { fresh: true });
                });

                const searchContainer = $el("div.lywma-danbooru-search-container");
                const clearButton = $el("button.lywma-danbooru-clear-search-button", {
                    innerHTML: '×',
                    title: t('clearSearch'),
                    style: {
                        display: 'none'
                    },
                    onclick: () => {
                        searchInput.value = '';
                        // 用户主动清空 → 记住，之后刷新/重启不再回填旧词
                        saveToLocalStorage('searchCleared', true);
                        saveToLocalStorage('searchValue', '');
                        searchInput.dispatchEvent(new Event('input'));
                        fetchAndRender(true);
                    }
                });
                searchContainer.appendChild(searchInput);
                searchContainer.appendChild(clearButton);

                // 选中计数徽章（多选模式时显示，置于底部状态栏）
                const selectionCountBadge = $el("span.lywma-danbooru-selection-count.sg-badge.sg-badge--strong", {
                    style: { display: 'none' }
                });

                // 清除全选按钮（多选模式时显示）
                const clearSelectionButton = $el("button.lywma-danbooru-clear-selection.sg-btn.sg-btn--sm", {
                    textContent: t('clearAllSelection'),
                    title: t('clearAllSelection'),
                    hidden: !uiSettings.multi_select_enabled,
                    onclick: () => {
                        clearAllSelections();
                    }
                });

                // 控制区：第一行检索条件 + 行末刷新；第二行模式/开关 + 行末工具。
                // 结构与视觉全部来自 SG_UI（与 C 站同一套组件），这里只排顺序。

                /* ===== C站专用控件（Danbooru/Gelbooru 的排序/时间/分级/类别/格式对 C站无意义）=====
                   切到 C站时显示这一行，隐藏 D/G 的筛选下拉与搜索框。选项值全部是 Civitai 原生枚举。 */
                const CIV_NSFW = [["全部", "all"], ["安全", "safe"], ["限制", "restricted"]];
                const CIV_SORT = [["最多反应", "Most Reactions"], ["最多收藏", "Most Collected"], ["最多评论", "Most Comments"], ["最新发布", "Newest"]];
                const CIV_PERIOD = [["所有时间", "AllTime"], ["最近一年", "Year"], ["最近一月", "Month"], ["最近一周", "Week"], ["今天", "Day"]];
                const CIV_TAGS = [["无-NONE", ""], ["无人-NO HUMANS", "116352"], ["男人-MAN", "5232"], ["女人-WOMAN", "5133"], ["老人-OLD", "2043"], ["Q版-CHIBI", "5191"], ["服装-CLOTHING", "5193"], ["汉服-CHINESE CLOTHES", "110731"], ["盔甲-ARMOR", "5169"], ["翅膀-WINGS", "3622"], ["怪物-MONSTER", "5668"], ["巨物-GIANT", "132433"], ["机器人-ROBOT", "6594"], ["动物-ANIMAL", "111768"], ["猫-CAT", "5132"], ["狗-DOG", "2539"], ["龙-DRAGON", "5499"], ["静物-STILL LIFE", "124666"], ["食物-FOOD", "3915"], ["武器-WEAPON", "111782"], ["车辆聚焦-VEHICLE FOCUS", "162001"], ["火车-TRAIN", "111988"], ["船-SHIP", "23049"], ["户外-OUTDOORS", "111763"], ["城市-CITY", "55"], ["建筑-BUILDING", "111794"], ["房子-HOUSE", "1169"], ["古建-EAST ASIAN ARCHITECTURE", "5768"], ["城堡-CASTLE", "111999"], ["霓虹灯-NEON LIGHTS", "130825"], ["风景-SCENERY", "2309"], ["水-WATER", "666"], ["火-FIRE", "1853"], ["雨-RAIN", "520"], ["雪-SNOW", "16188"], ["闪电-LIGHTNING", "5347"], ["雾气-FOG", "1284"], ["恐怖主题-HORROR", "161846"], ["英文文本-ENGLISH TEXT", "161915"], ["摄影-PHOTOGRAPHY", "5241"], ["现实-REALISTIC", "5248"], ["动漫-ANIME", "4"], ["幻想-FANTASY", "5207"], ["科幻-SCIENCE FICTION", "448"], ["剪影-SILHOUETTE", "112184"], ["灰度-GREYSCALE", "1675"]];
                const CIV_BASE_NAMES = ["Flux.1 S","Flux.1 D","Flux.1 Krea","Flux.1 Kontext","Flux.2 D","Flux.2 Klein 9B","Flux.2 Klein 9B-base","Flux.2 Klein 4B","Flux.2 Klein 4B-base","Flux.3","Flux.3 Klein","Flux.3 Klein-base","Flux 3 Video","SD 1.4","SD 1.5","SD 1.5 LCM","SD 1.5 Hyper","SD 2.0","SD 2.0 768","SD 2.1","SD 2.1 768","SD 2.1 Unclip","SD 3","SD 3.5","SD 3.5 Large","SD 3.5 Large Turbo","SD 3.5 Medium","SDXL 0.9","SDXL 1.0","SDXL 1.0 LCM","SDXL Lightning","SDXL Hyper","SDXL Turbo","SDXL Distilled","Pony","Pony V7","Illustrious","NoobAI","Wan Video","Wan Video 1.3B t2v","Wan Video 14B t2v","Wan Video 14B i2v 480p","Wan Video 14B i2v 720p","Wan Video 2.2 TI2V-5B","Wan Video 2.2 I2V-A14B","Wan Video 2.2 T2V-A14B","Wan Video 2.5 T2V","Wan Video 2.5 I2V","Wan Image 2.7","Wan Video 2.7","Wan Video 3.0","LTXV","LTXV2","LTXV 2.3","LTXV 2.5","Hunyuan 1","Hunyuan Video","Hunyuan3D","Qwen","Qwen 2","Qwen 2.1","Qwen 3","HiDream","HiDream-O1","Krea 2","Krea 2 Turbo","Krea 3","ZImageTurbo","ZImageBase","ACE Audio","MiniMax Music 3","Sonilo","YuE2","Pixal3D","PolyGen","Trellis.2","Tripo","Anima","AuraFlow","Boogu","Chroma","CogVideoX","Ernie","Grok","HappyHorse","Ideogram 4.0","Ideogram 4.5","Imagen4","Kling","Kolors","Lens","Lumina","MAI","MOSS Image","MageFlow","Ming Image Design 0.1","Ming Image Design Layer 0.1","MiniMax H3","Mochi","Muse Image","Nano Banana","ODOR","OpenAI","PixArt E","PixArt a","Playground v2","Reve","SVD","SVD XT","Seedance","Seedream","Sora 2","Stable Cascade","Upscaler","Veo 3","Vidu Q1","Other"];
                const CIV_BASE = [["All", ""], ...CIV_BASE_NAMES.map(n => [n, n])];
                /* C站提示词过滤：默认只显示带提示词的图（列表里 meta.prompt 非空）；可选不过滤 */
                const CIV_PROMPT_FILTER = [["仅看提示词", "prompt"], ["不过滤提示词", "all"]];

                /* C站选项属于「节点自己」：读节点级 properties.sg_ui_state.civ。
                   新节点（还没有节点级状态）一律用默认值 —— 不用全局 maStore，
                   否则别的节点用过的筛选（标签/工作流/时间）会污染到新节点，出现"搜不到结果"。
                   maStore 只在用户主动改动时同步一份，作为该站源的通用记忆，不参与初始化。 */
                const civNodeState = () => {
                    const st = readNodeUiState();
                    return (st && st.civ && typeof st.civ === "object") ? st.civ : null;
                };
                const mkCivSelect = (cls, options, savedKey, def, nodeKey) => {
                    const sel = $el(`select.${cls}.sg-select`, { title: cls });
                    // 选项文案去掉括号及括号里的内容（如「安全 (PG+PG13)」→「安全」），
                    // 中文标签后面的英文注释也去掉（如「女人-WOMAN」→「女人」「Q版-CHIBI」→「Q版」）
                    const cleanLabel = (s) => {
                        let label = String(s).replace(/\s*[（(][^）)]*[）)]/g, "").trim();
                        const m = /^(.+?)\s*-\s*[A-Za-z][A-Za-z0-9 \-–&'’.]*$/.exec(label);
                        if (m && /[\u3400-\u9fff]/.test(m[1])) label = m[1].trim();
                        return label;
                    };
                    options.forEach(([label, value]) => sel.appendChild($el("option", { value, textContent: cleanLabel(label) })));
                    const nodeSt = civNodeState();
                    const nodeVal = nodeSt ? nodeSt[nodeKey] : undefined;
                    let saved = (nodeVal !== undefined && nodeVal !== null) ? nodeVal : def;
                    if (!options.some(([, v]) => v === saved)) saved = def;
                    sel.value = saved;
                    sel.addEventListener("change", () => {
                        saveToLocalStorage(savedKey, sel.value);
                        // 立即把新值写进节点 properties（不等防抖），这样同工作流里
                        // 其它节点新建时读到的是「全局默认」而不是别的节点的当前值。
                        try { if (typeof snapshotNodeUiState === "function") snapshotNodeUiState(); } catch (e) { /* 忽略 */ }
                        scheduleCivReload();
                    });
                    return sel;
                };
                const civNsfwSel = mkCivSelect("civ-nsfw-select", CIV_NSFW, "civNsfw", "safe", "nsfw");
                const civSortSel = mkCivSelect("civ-sort-select", CIV_SORT, "civSort", "Most Reactions", "sort");
                const civPeriodSel = mkCivSelect("civ-period-select", CIV_PERIOD, "civPeriod", "AllTime", "period");
                const civBaseSel = mkCivSelect("civ-base-select", CIV_BASE, "civBase", "", "base");
                const civTagSel = mkCivSelect("civ-tag-select", CIV_TAGS, "civTag", "", "tag");
                const civPromptSel = mkCivSelect("civ-prompt-select", CIV_PROMPT_FILTER, "civPromptFilter", "prompt", "promptFilter");
                civPromptSel.title = "提示词过滤：仅看提示词 / 不过滤提示词";

                /* C站搜索框：走 Civitai 官方全文搜索（后端 /malora_civitai/images?search=...）。
                   输入即存（节点级 + maStore），回车/失焦触发防抖重载（避免连改竞态）。
                   × 清空按钮嵌在输入框内右侧（与 D/G 搜索框同款结构）。 */
                const civSearchInput = $el("input.civ-search-input.lywma-danbooru-search-input.sg-input", { type: "text", placeholder: "搜索 Civitai 图片，如 1girl, landscape" });
                /* C站搜索词的恢复规则与 D/G 一致：
                   存在浏览器 maStore（不随工作流保存/分享），
                   但用户主动清空过就不再自动回填（避免"重启后冒出旧搜索"）。 */
                {
                    const cleared = Boolean(loadFromLocalStorage("civSearchCleared", false));
                    if (cleared) {
                        civSearchInput.value = "";
                        saveToLocalStorage("civSearchValue", "");
                    } else {
                        civSearchInput.value = loadFromLocalStorage("civSearchValue", "") || "";
                    }
                }
                const updateCivSearchClear = () => {
                    civSearchClear.style.display = civSearchInput.value.trim() ? "flex" : "none";
                };
                const runCivSearch = () => {
                    saveToLocalStorage("civSearchValue", civSearchInput.value.trim());
                    scheduleCivReload();
                };
                const civSearchClear = $el("button.lywma-danbooru-clear-search-button", {
                    innerHTML: "×",
                    title: "清空搜索",
                    style: { display: civSearchInput.value.trim() ? "flex" : "none" },
                    onclick: () => {
                        civSearchInput.value = "";
                        // 用户主动清空 → 记住，之后刷新/重启不再回填旧词
                        saveToLocalStorage("civSearchCleared", true);
                        saveToLocalStorage("civSearchValue", "");
                        updateCivSearchClear();
                        runCivSearch();
                    },
                });
                // 键入即存；清空时记 "已清空" 标记
                civSearchInput.addEventListener("input", () => {
                    const v = civSearchInput.value.trim();
                    saveToLocalStorage("civSearchValue", v);
                    saveToLocalStorage("civSearchCleared", v === "");
                    updateCivSearchClear();
                });
                civSearchInput.addEventListener("keydown", (e) => {
                    if (e.key === "Enter") { e.preventDefault(); runCivSearch(); }
                });
                civSearchInput.addEventListener("change", () => runCivSearch());
                const civSearchWrap = $el("div.lywma-danbooru-search-container.civ-search-container", [civSearchInput, civSearchClear]);
                const civSearchField = SG_UI.field("", civSearchWrap, { grow: true });

                // C站工作流开关（只显示带可加载 ComfyUI 工作流的图；服务端筛选）
                // 同样节点级优先：新节点默认关闭（不读全局残留，避免"搜不到结果"）。
                const WF_ONLY_KEY = "super_civ_only_workflow";
                const civWfBox = $el("input", { type: "checkbox", style: { width: "16px", height: "16px" } });
                {
                    const nodeSt = civNodeState();
                    const nodeWf = nodeSt ? nodeSt.wf : undefined;
                    civWfBox.checked = (nodeWf !== undefined && nodeWf !== null)
                        ? (nodeWf === "1")
                        : false;
                }
                civWfBox.addEventListener("change", () => {
                    saveToLocalStorage(WF_ONLY_KEY, civWfBox.checked ? "1" : "0");
                    try { if (typeof snapshotNodeUiState === "function") snapshotNodeUiState(); } catch (e) { /* 忽略 */ }
                    // 互斥：选中「工作流」时取消「收藏夹」和「历史」
                    if (civWfBox.checked) {
                        try { if (typeof exclusivePick === "function") exclusivePick("wf"); } catch (e) { /* 忽略 */ }
                    }
                    scheduleCivReload();
                });
                const civWfCheck = SG_UI.check("工作流", { input: civWfBox, title: "只显示带可加载工作流的图片（服务端筛选）" });

                /* 两套控件组：D/G 组（排序/时间/分级/类别/格式）与 C站组（5下拉 + 工作流）。
                   布局：搜索框在最左（站源左边）→ 站源 → 对应站源的控件组 → 刷新。
                   控件不再均分整行（sg-field 默认 flex:0 1 auto、sg-select 自动宽），避免选项之间出现空白。 */
                const dgSearchField = SG_UI.field('', searchContainer, { grow: true });
                const dgControls = $el("div.lywma-danbooru-dg-controls", {
                    style: { display: "flex", alignItems: "center", gap: "8px", flex: "0 1 auto", minWidth: "0" }
                }, [
                    sortSelect,
                    periodSelect,
                    ratingSelect,
                    categoryDropdown,
                    SG_UI.field("格式", dgFormatSel, {}),
                ]);
                const civControls = $el("div.lywma-danbooru-civ-controls", {
                    style: { display: "flex", alignItems: "center", gap: "8px", flex: "0 1 auto", minWidth: "0" }
                }, [
                    SG_UI.field("", civNsfwSel, {}),
                    SG_UI.field("", civSortSel, {}),
                    SG_UI.field("", civPeriodSel, {}),
                    SG_UI.field("", civBaseSel, {}),
                    SG_UI.field("", civTagSel, {}),
                    SG_UI.field("", civPromptSel, {}),
                ]);

                /* ===== P站（Pixiv AI 作品聚合，数据源 aitag.win）专用控件 =====
                   第一行：搜索框（搜索框在最左，与 D/G、C站同款结构）
                   第二行控件组：排序（最新发布 / 月榜排行）+ 时间范围。
                   - 最新：全部 / 今年 / 本季度 / 更早（aitag 搜索接口只认 all / yYYYY / qYYYYQn / older）
                   - 月榜：本月排行 / 历史月份（取自 aitag /api/config 的 available_months）/ 更早月份
                   与 C站一致：节点级 properties.sg_ui_state.pixiv 优先，新节点用默认值，maStore 仅作兜底记忆。 */
                const pixivNodeState = () => {
                    const st = readNodeUiState();
                    return (st && st.pixiv && typeof st.pixiv === "object") ? st.pixiv : null;
                };
                const PIXIV_YEAR = new Date().getFullYear();
                const PIXIV_QUARTER = Math.floor(new Date().getMonth() / 3) + 1;
                const PIXIV_SORT_OPTS = [["最新发布", "new"], ["月榜排行", "monthly"]];
                const PIXIV_RATING_OPTS = [
                    ["全部", ""],
                    ["安全", "general"],
                    ["限制", "explicit"],
                ];
                /* P站提示词过滤：与 C站同款两项。默认「仅看提示词」，与 C站保持一致；
                   仅看提示词时按需取详情判断提示词是否为空。 */
                const PIXIV_PROMPT_FILTER = [["仅看提示词", "prompt"], ["不过滤提示词", "all"]];
                const PIXIV_NEW_PERIODS = [
                    ["全部时间", "all"],
                    [`今年 ${PIXIV_YEAR}`, `y${PIXIV_YEAR}`],
                    [`本季度 Q${PIXIV_QUARTER}`, `q${PIXIV_YEAR}Q${PIXIV_QUARTER}`],
                    ["更早（历史归档）", "older"],
                ];
                const PIXIV_RANK_PERIODS_BASE = [["本月排行", "all"], ["更早月份", "older"]];
                let pixivMonths = [];
                let pixivConfigLoaded = false;
                const pixivPeriodOptions = (sort) => {
                    if (sort !== "monthly") return PIXIV_NEW_PERIODS;
                    const monthOpts = pixivMonths.map((m) => {
                        const mm = String(m).match(/^(\d{4})-(\d{2})$/);
                        return mm ? [`${mm[1]}年${Number(mm[2])}月`, `m${m}`] : null;
                    }).filter(Boolean);
                    return [PIXIV_RANK_PERIODS_BASE[0], ...monthOpts, PIXIV_RANK_PERIODS_BASE[1]];
                };
                const pixivSortSel = $el("select.pixiv-sort-select.sg-select", { title: "P站排序：最新发布 / 月榜排行" });
                PIXIV_SORT_OPTS.forEach(([label, value]) => pixivSortSel.appendChild($el("option", { value, textContent: label })));
                const pixivPeriodSel = $el("select.pixiv-period-select.sg-select", { title: "P站时间范围" });
                const fillPixivPeriodOptions = (sort, wanted) => {
                    const opts = pixivPeriodOptions(sort);
                    pixivPeriodSel.innerHTML = "";
                    opts.forEach(([label, value]) => pixivPeriodSel.appendChild($el("option", { value, textContent: label })));
                    const want = wanted != null ? wanted : pixivPeriodSel.value;
                    if (opts.some(([, v]) => v === want)) pixivPeriodSel.value = want;
                    else pixivPeriodSel.value = "all";
                    pixivPeriodSel.title = sort === "monthly" ? "月榜时间范围（本月 / 历史月份 / 更早）" : "最新作品时间范围（全部 / 今年 / 本季度 / 更早）";
                };
                /* P站分级筛选（面板上的「分级」下拉）：三项 —— 全部 / 安全 / 限制（分别对应全年龄、R-18）。
                   后端把选择映射成 aitag 的 show_r18 参数（0=安全，1=限制），再本地按标签兜底过滤。 */
                const pixivRatingSel = $el("select.pixiv-rating-select.sg-select", { title: "P站分级筛选：全部 / 安全 / 限制" });
                PIXIV_RATING_OPTS.forEach(([label, value]) => pixivRatingSel.appendChild($el("option", { value, textContent: label })));
                {
                    const nodeStRating = pixivNodeState();
                    const nodeRating = nodeStRating ? nodeStRating.rating : undefined;
                    let initRating = (nodeRating !== undefined && nodeRating !== null)
                        ? nodeRating
                        : (loadFromLocalStorage("pixivRating", "general") ?? "");
                    if (!PIXIV_RATING_OPTS.some(([, v]) => v === initRating)) initRating = "general";
                    pixivRatingSel.value = initRating;
                }
                const pixivPromptSel = $el("select.pixiv-prompt-select.sg-select", { title: "提示词过滤：仅看提示词 / 不过滤提示词" });
                PIXIV_PROMPT_FILTER.forEach(([label, value]) => pixivPromptSel.appendChild($el("option", { value, textContent: label })));
                {
                    const nodeStPrompt = pixivNodeState();
                    const nodePromptFilter = nodeStPrompt ? nodeStPrompt.promptFilter : undefined;
                    let initPromptFilter = (nodePromptFilter !== undefined && nodePromptFilter !== null)
                        ? nodePromptFilter
                        : (loadFromLocalStorage("pixivPromptFilter", "prompt") ?? "prompt");
                    if (!PIXIV_PROMPT_FILTER.some(([, v]) => v === initPromptFilter)) initPromptFilter = "prompt";
                    pixivPromptSel.value = initPromptFilter;
                }
                /* P站提示词格式下拉：放在提示词过滤下拉与刷新按钮之间。
                   选中/右键/复制提示词都会按当前格式输出。 */
                const PIXIV_PROMPT_FORMATS = sgPromptFormatOptions;
                const pixivFormatSel = $el("select.pixiv-format-select.sg-select", {
                    title: sgPromptFormatTitle,
                });
                PIXIV_PROMPT_FORMATS.forEach(([value, label]) => {
                    pixivFormatSel.appendChild($el("option", { value, textContent: label }));
                });
                {
                    const nodeStFormat = pixivNodeState();
                    let nodeFormat = nodeStFormat ? nodeStFormat.promptFormat : undefined;
                    if (nodeStFormat && nodeStFormat.promptFormatVersion !== SG_PROMPT_FORMAT_REV && nodeFormat === "anima") nodeFormat = "none";
                    let initFormat = (nodeFormat !== undefined && nodeFormat !== null)
                        ? nodeFormat
                        : (loadFromLocalStorage("pixivPromptFormatV2", "none") ?? "none");
                    if (!PIXIV_PROMPT_FORMATS.some(([v]) => v === initFormat)) initFormat = "none";
                    pixivPromptFormat = initFormat;
                    pixivFormatSel.value = initFormat;
                }
                pixivFormatSel.addEventListener("change", () => {
                    pixivPromptFormat = pixivFormatSel.value;
                    saveToLocalStorage("pixivPromptFormatV2", pixivPromptFormat);
                    try { if (typeof snapshotNodeUiState === "function") snapshotNodeUiState(); } catch (e) { /* 忽略 */ }
                    try { if (typeof updateSelectionData === "function") updateSelectionData(); } catch (e) { /* 忽略 */ }
                });
                {
                    const nodeSt = pixivNodeState();
                    const nodeSort = nodeSt ? nodeSt.sort : undefined;
                    let initSort = (nodeSort !== undefined && nodeSort !== null) ? nodeSort : "new";
                    if (!PIXIV_SORT_OPTS.some(([, v]) => v === initSort)) initSort = "new";
                    pixivSortSel.value = initSort;
                    const nodePeriod = nodeSt ? nodeSt.period : undefined;
                    fillPixivPeriodOptions(initSort, (nodePeriod !== undefined && nodePeriod !== null) ? nodePeriod : "all");
                }
                /* P站「工作流」开关（只显示带可加载 ComfyUI 工作流的作品，AI_type=ComfyUI）：
                   与 C站同样的勾选，放在第二行「收藏夹」后面；状态存节点 sg_ui_state.pixiv.wf。 */
                const PIXIV_WF_ONLY_KEY = "super_pixiv_only_workflow";
                const pixivWfBox = $el("input", { type: "checkbox", style: { width: "16px", height: "16px" } });
                {
                    const nodeWfSt = pixivNodeState();
                    const nodeWf = nodeWfSt ? nodeWfSt.wf : undefined;
                    pixivWfBox.checked = (nodeWf !== undefined && nodeWf !== null) ? (nodeWf === "1") : false;
                }
                pixivWfBox.addEventListener("change", () => {
                    saveToLocalStorage(PIXIV_WF_ONLY_KEY, pixivWfBox.checked ? "1" : "0");
                    try { if (typeof snapshotNodeUiState === "function") snapshotNodeUiState(); } catch (e) { /* 忽略 */ }
                    // 互斥：选中「工作流」时取消「收藏夹」和「历史」
                    if (pixivWfBox.checked) {
                        try { if (typeof exclusivePick === "function") exclusivePick("wf"); } catch (e) { /* 忽略 */ }
                    }
                    scheduleCivReload();
                });
                const pixivWfCheck = SG_UI.check("工作流", { input: pixivWfBox, title: "只显示带可加载工作流的作品（P站 AI_type=ComfyUI）" });
                const pixivPersistState = () => {
                    saveToLocalStorage("pixivSort", pixivSortSel.value);
                    saveToLocalStorage("pixivPeriod", pixivPeriodSel.value);
                    saveToLocalStorage("pixivRating", pixivRatingSel.value);
                    saveToLocalStorage("pixivPromptFilter", pixivPromptSel.value);
                    try { if (typeof snapshotNodeUiState === "function") snapshotNodeUiState(); } catch (e) { /* 忽略 */ }
                };
                pixivPromptSel.addEventListener("change", () => {
                    pixivPersistState();
                    scheduleCivReload();
                });
                pixivSortSel.addEventListener("change", () => {
                    fillPixivPeriodOptions(pixivSortSel.value, "all");
                    pixivPersistState();
                    scheduleCivReload();
                });
                pixivPeriodSel.addEventListener("change", () => {
                    pixivPersistState();
                    scheduleCivReload();
                });
                pixivRatingSel.addEventListener("change", () => {
                    pixivPersistState();
                    scheduleCivReload();
                });
                /* 拉取 P站站点配置（可用月份等），只拉一次；月榜模式下拿到后重建月份下拉 */
                const ensurePixivConfig = () => {
                    if (pixivConfigLoaded) return;
                    pixivConfigLoaded = true;
                    maFetch("/malora_gallery/pixiv/config", { cache: "no-store" })
                        .then((r) => (r && r.ok ? r.json() : null))
                        .then((d) => {
                            const cfg = d && d.config ? d.config : null;
                            if (cfg && Array.isArray(cfg.available_months)) {
                                pixivMonths = cfg.available_months.map((m) => String(m)).filter((m) => /^\d{4}-\d{2}$/.test(m));
                                if (cfg.asset_base_url) maSpace.__pixivAssetBase = String(cfg.asset_base_url);
                                if (pixivSortSel.value === "monthly") {
                                    fillPixivPeriodOptions("monthly", pixivPeriodSel.value);
                                }
                            }
                        })
                        .catch(() => { pixivConfigLoaded = false; });
                };

                /* P站搜索框：走 aitag.win /api/ai_works_search 的 q 参数（标签 / 标题 / 作者名通搜） */
                const pixivSearchInput = $el("input.pixiv-search-input.lywma-danbooru-search-input.sg-input", { type: "text", placeholder: "搜索 P站作品：标签 / 标题 / 作者，如 崩坏星穹铁道 或 CreamChoco" });
                {
                    const cleared = Boolean(loadFromLocalStorage("pixivSearchCleared", false));
                    if (cleared) {
                        pixivSearchInput.value = "";
                        saveToLocalStorage("pixivSearchValue", "");
                    } else {
                        pixivSearchInput.value = loadFromLocalStorage("pixivSearchValue", "") || "";
                    }
                }
                const pixivSearchClear = $el("button.lywma-danbooru-clear-search-button", {
                    innerHTML: "×",
                    title: "清空搜索",
                    style: { display: pixivSearchInput.value.trim() ? "flex" : "none" },
                    onclick: () => {
                        pixivSearchInput.value = "";
                        saveToLocalStorage("pixivSearchCleared", true);
                        saveToLocalStorage("pixivSearchValue", "");
                        pixivSearchClear.style.display = "none";
                        scheduleCivReload();
                    },
                });
                const updatePixivSearchClear = () => {
                    pixivSearchClear.style.display = pixivSearchInput.value.trim() ? "flex" : "none";
                };
                const runPixivSearch = () => {
                    const v = pixivSearchInput.value.trim();
                    saveToLocalStorage("pixivSearchValue", v);
                    saveToLocalStorage("pixivSearchCleared", v === "");
                    updatePixivSearchClear();
                    scheduleCivReload();
                };
                pixivSearchInput.addEventListener("input", () => {
                    const v = pixivSearchInput.value.trim();
                    saveToLocalStorage("pixivSearchValue", v);
                    saveToLocalStorage("pixivSearchCleared", v === "");
                    updatePixivSearchClear();
                });
                pixivSearchInput.addEventListener("keydown", (e) => {
                    if (e.key === "Enter") { e.preventDefault(); runPixivSearch(); }
                });
                pixivSearchInput.addEventListener("change", () => runPixivSearch());
                const pixivSearchWrap = $el("div.lywma-danbooru-search-container.pixiv-search-container", [pixivSearchInput, pixivSearchClear]);
                const pixivSearchField = SG_UI.field("", pixivSearchWrap, { grow: true });
                const pixivControls = $el("div.lywma-danbooru-pixiv-controls", {
                    style: { display: "flex", alignItems: "center", gap: "8px", flex: "0 1 auto", minWidth: "0" }
                }, [
                    SG_UI.field("", pixivSortSel, {}),
                    SG_UI.field("", pixivPeriodSel, {}),
                    SG_UI.field("", pixivRatingSel, {}),
                    SG_UI.field("", pixivPromptSel, {}),
                    SG_UI.field("格式", pixivFormatSel, {}),
                ]);

                const authorField = SG_UI.field('', authorWrap, { className: "lywma-danbooru-author-field", title: "按作者筛选：填 Danbooru / Gelbooru 的作者 tag 名" });
                const modeRow = SG_UI.row([
                    /* 「排行榜」按钮已撤掉：排序下拉里的「排行榜 order:rank」就是同一件事 */
                    favoritesButton,
                    /* 「工作流」开关（C站 / P站各一个）：放在「收藏夹」后面，按站源显示 */
                    civWfCheck,
                    pixivWfCheck,
                    authorField,
                    displayAllSiteContentToggle,
                    clearSelectionButton,
                    SG_UI.spacer(),
                    filterButton,
                    nsfwBlurButton,
                    settingsButton
                ]);
                container.appendChild($el("div.lywma-danbooru-controls.sg-panel", [
                    SG_UI.row([sourceSelect, dgSearchField, civSearchField, pixivSearchField, dgControls, civControls, pixivControls, SG_UI.spacer(), refreshButton]),
                    modeRow
                ]));
                // 初始显隐（后续由 updateSourceState → refreshCivitaiControls 统一维护）
                {
                    const civNow = uiSettings.source_site === "civitai";
                    const pixivNow = uiSettings.source_site === "pixiv";
                    const dgNow = !civNow && !pixivNow;
                    dgControls.style.display = dgNow ? "flex" : "none";
                    civControls.style.display = civNow ? "flex" : "none";
                    pixivControls.style.display = pixivNow ? "flex" : "none";
                    dgSearchField.style.display = dgNow ? "none" : "flex";
                    civSearchField.style.display = civNow ? "flex" : "none";
                    pixivSearchField.style.display = pixivNow ? "flex" : "none";
                    filterButton.hidden = !dgNow;
                    civWfCheck.hidden = !civNow;
                    pixivWfCheck.hidden = !pixivNow;
                    if (pixivNow) ensurePixivConfig();
                }

                /* ===== 节点级状态：把 properties.sg_ui_state 应用到界面 / 从界面写回 properties ===== */
                applyNodeUiState = () => {
                    const st = readNodeUiState();
                    if (!st) return false;
                    try {
                        /* NSFW 模糊：启动窗口内由「默认首次模糊」统一强制开启；
                           其余时候（切换工作流 / 新建节点）按节点自己保存的开关恢复。 */
                        const nsfwDefaultFirstNow = Boolean(loadFromLocalStorage(NSFW_BLUR_UNIFY_ON_RELOAD_KEY, true));
                        const nsfwBootForcing = nsfwDefaultFirstNow && Date.now() < (maSpace.__sgNsfwBlurBootForceUntil || 0);
                        if (nsfwBootForcing) {
                            setNsfwBlurEnabled(true, false);
                        } else if (typeof st.nsfw_blur === "boolean") {
                            setNsfwBlurEnabled(st.nsfw_blur, false);
                        }
                        if (VALID_SOURCES.includes(st.source_site)) uiSettings.source_site = st.source_site;
                        if (st.civ && typeof st.civ === "object") {
                            const setSel = (sel, v) => {
                                if (v == null) return;
                                if (Array.from(sel.options).some(o => o.value === v)) sel.value = v;
                            };
                            setSel(civNsfwSel, st.civ.nsfw);
                            setSel(civSortSel, st.civ.sort);
                            setSel(civPeriodSel, st.civ.period);
                            setSel(civBaseSel, st.civ.base);
                            setSel(civTagSel, st.civ.tag);
                            setSel(civPromptSel, st.civ.promptFilter);
                            civWfBox.checked = st.civ.wf === "1";
                            try { if (typeof civWfCheck !== "undefined" && civWfCheck) civWfCheck.classList.toggle("is-on", civWfBox.checked); } catch (e) { /* 忽略 */ }
                            /* 搜索词刻意不从节点恢复（旧版本存的也忽略）——
                               搜索是临时输入，不该随工作流带出去，也不该自动回填。 */
                        }
                        if (st.pixiv && typeof st.pixiv === "object") {
                            const setSel = (sel, v) => {
                                if (v == null) return;
                                if (Array.from(sel.options).some(o => o.value === v)) sel.value = v;
                            };
                            setSel(pixivSortSel, st.pixiv.sort);
                            fillPixivPeriodOptions(pixivSortSel.value, st.pixiv.period);
                            setSel(pixivRatingSel, st.pixiv.rating);
                            setSel(pixivPromptSel, st.pixiv.promptFilter);
                            if (st.pixiv.promptFormat !== undefined && st.pixiv.promptFormat !== null) {
                                let v = String(st.pixiv.promptFormat);
                                if (st.pixiv.promptFormatVersion !== SG_PROMPT_FORMAT_REV && v === "anima") v = "none";
                                if (PIXIV_PROMPT_FORMATS.some(([val]) => val === v)) {
                                    pixivPromptFormat = v;
                                    pixivFormatSel.value = v;
                                }
                            }
                            pixivWfBox.checked = st.pixiv.wf === "1";
                            try { if (typeof pixivWfCheck !== "undefined" && pixivWfCheck) pixivWfCheck.classList.toggle("is-on", pixivWfBox.checked); } catch (e) { /* 忽略 */ }
                            /* 搜索词刻意不从节点恢复（与 C站一致） */
                        }
                        if (st.dg && typeof st.dg === "object") {
                            let v = st.dg.promptFormat;
                            if (v !== undefined && v !== null) {
                                v = String(v);
                                if (st.dg.promptFormatVersion !== SG_PROMPT_FORMAT_REV && v === "anima") v = "none";
                                if (sgPromptFormatOptions.some(([val]) => val === v)) {
                                    dgPromptFormat = v;
                                    dgFormatSel.value = dgPromptFormat;
                                }
                            }
                        }
                        /* 旧版本节点里可能存了 dg.search / civ.search，一并忽略并清掉。 */
                        if (st.dg && Object.prototype.hasOwnProperty.call(st.dg, "search")) delete st.dg.search;
                        if (st.civ && Object.prototype.hasOwnProperty.call(st.civ, "search")) delete st.civ.search;
                        if (st.pixiv && Object.prototype.hasOwnProperty.call(st.pixiv, "search")) delete st.pixiv.search;
                        return true;
                    } catch (e) { return false; }
                };
                snapshotNodeUiState = () => {
                    try {
                        /* 只保存「筛选配置」到节点 properties（随工作流保存）：
                           站源 + C站的 分级/排序/时间/底模/标签/工作流开关。
                           搜索词刻意不保存 —— 它是临时输入，不该随工作流分享出去。 */
                        writeNodeUiState({
                            source_site: uiSettings.source_site || "danbooru",
                            nsfw_blur: nsfwBlurEnabled,
                            dg: {
                                promptFormat: dgPromptFormat,
                                promptFormatVersion: SG_PROMPT_FORMAT_REV,
                            },
                            civ: {
                                nsfw: civNsfwSel.value,
                                sort: civSortSel.value,
                                period: civPeriodSel.value,
                                base: civBaseSel.value,
                                tag: civTagSel.value,
                                promptFilter: civPromptSel.value,
                                wf: civWfBox.checked ? "1" : "0",
                            },
                            pixiv: {
                                sort: pixivSortSel.value,
                                period: pixivPeriodSel.value,
                                rating: pixivRatingSel.value,
                                promptFilter: pixivPromptSel.value,
                                promptFormat: pixivPromptFormat,
                                promptFormatVersion: SG_PROMPT_FORMAT_REV,
                                wf: pixivWfBox.checked ? "1" : "0",
                            },
                        });
                    } catch (e) { /* 忽略 */ }
                };
                // 任何控件改动都同步到节点 properties（同一工作流多节点可各自保持自己的站源/选项）
                container.addEventListener("change", snapshotNodeUiState);
                container.addEventListener("input", snapshotNodeUiState);

                /* 「历史」胶囊：放在作者名前面。
                   内容 = 运行工作流时真正加载进这个节点的图（后端记录、按时间倒序）。
                   激活时其余模式/筛选全部禁用，退出时原样还原。 */
                const selectionWidgetOf = () => (nodeInstance.widgets || []).find((w) => w.name === "selection_data");
                const applyHistoryEntry = (entry) => {
                    const sel = entry && entry.item;
                    if (!sel || !sel.image_url) throw new Error("历史记录缺少图片数据");
                    const payload = JSON.stringify({ selections: [sel], nodeId: getNodeInstanceId() });
                    const w = selectionWidgetOf();
                    if (!w) throw new Error("找不到选择数据控件");
                    w.value = payload;
                    try { w.callback && w.callback(); } catch (e) { /* 忽略 */ }
                    try { app.graph.setDirtyCanvas(true, true); } catch (e) { /* 忽略 */ }
                    updateSelectionCount(1);
                };
                /* 「历史」模式胶囊：像收藏夹一样是一种画廊模式，点一下把历史图加载进主网格，
                   再点一下退出回普通模式。不是浮层，不另起网格，卡片/按钮/缓存全部复用。 */
                const historyButton = SG_UI.btn({
                    text: "历史",
                    className: "lywma-danbooru-history-button",
                    title: `历史：这个节点跑工作流时加载过的图（最多 ${Math.min(Math.max(parseInt(uiSettings.cache_history_count, 10) || 100, 10), 5000)} 条）`,
                    small: true,
                });
                const updateHistoryButtonState = () => {
                    historyButton.classList.toggle("is-active", historyMode);
                    historyButton.classList.toggle("active", historyMode);
                };
                refreshHistoryButton = updateHistoryButtonState;
                updateHistoryButtonState();
                const setHistoryMode = (on) => {
                    if (historyMode === on) return;
                    historyMode = on;
                    if (on) {
                        // 进入历史：清掉收藏夹/作者等互斥模式（复用 exclusivePick，不传=fav/ranking/author 全清）
                        exclusivePick("history");
                    } else {
                        // 退出历史：不清别的，交给后续 fetch 走普通模式
                    }
                    updateHistoryButtonState();
                    fetchAndRender(true);
                };
                historyButton.addEventListener("click", () => setHistoryMode(!historyMode));
                if (authorField) modeRow.insertBefore(historyButton, authorField);
                else modeRow.append(historyButton);

                // 🔧 重要：在 searchInput 被添加到 DOM 之后才创建智能补全实例
                // 这样 AutocompleteUI 才能正确获取父元素并将建议容器添加到 DOM
                const searchAutocomplete = new AutocompleteUI({
                    inputElement: searchInput,
                    language: globalMultiLanguageManager.getLanguage(),
                    source: (uiSettings.source_site === "civitai" || uiSettings.source_site === "pixiv") ? "danbooru" : (uiSettings.source_site || "danbooru"),
                    maxSuggestions: uiSettings.autocomplete_max_results || 20,
                    customClass: 'lywma-danbooru-gallery-autocomplete',
                    formatTag: (tag) => {
                        // 应用格式化设置
                        let processedTag = tag;
                        if (uiSettings.formatting && uiSettings.formatting.replaceUnderscores) {
                            processedTag = processedTag.replace(/_/g, ' ');
                        }
                        if (uiSettings.formatting && uiSettings.formatting.escapeBrackets) {
                            processedTag = processedTag.replaceAll('(', '\\(').replaceAll(')', '\\)');
                        }
                        return processedTag;
                    },
                    onSelect: (tag) => {
                        // 选择建议后保存
                        saveToLocalStorage('searchValue', searchInput.value);
                    }
                });
                /* 首帧：作者名从本地恢复时，时间 / 分级同样保持灰锁 */
                authorLocked = Boolean(activeAuthorTag());
                syncTimeRatingLock();
                container.appendChild(imageGrid);

                // 创建底部状态栏容器
                const bottomStatusBar = $el("div.lywma-danbooru-bottom-status", {
                    style: {
                        position: 'absolute',
                        bottom: '10px',
                        left: '10px',
                        right: '10px',
                        zIndex: '20',
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '8px',
                        alignItems: 'center'
                    }
                });

                // 页码指示器与快捷跳页控件
                const pageIndicator = $el("div.lywma-danbooru-page-indicator.sg-badge", {
                    textContent: `${t('currentPage')}: 1`,
                    ariaLive: "polite"
                });
                const previousPageButton = $el("button.lywma-danbooru-page-button.sg-btn.sg-btn--icon.sg-btn--sm", {
                    type: "button",
                    textContent: "‹",
                    title: t('previousPage'),
                    ariaLabel: t('previousPage'),
                    onclick: () => jumpToPage(currentVisiblePage - 1)
                });
                const pageJumpInput = $el("input.lywma-danbooru-page-input.sg-input.sg-input--page", {
                    type: "number",
                    min: "1",
                    step: "1",
                    value: "1",
                    title: t('pageNumber'),
                    ariaLabel: t('pageNumber'),
                    onkeydown: (event) => {
                        if (event.key === "Enter") {
                            event.preventDefault();
                            jumpToPage(pageJumpInput.value);
                        }
                    }
                });
                const jumpPageButton = $el("button.lywma-danbooru-page-jump-button.sg-btn.sg-btn--sm", {
                    type: "button",
                    textContent: t('jumpToPage'),
                    title: t('jumpToPage'),
                    onclick: () => jumpToPage(pageJumpInput.value)
                });
                const nextPageButton = $el("button.lywma-danbooru-page-button.sg-btn.sg-btn--icon.sg-btn--sm", {
                    type: "button",
                    textContent: "›",
                    title: t('nextPage'),
                    ariaLabel: t('nextPage'),
                    onclick: () => jumpToPage(currentVisiblePage + 1)
                });
                const paginationControls = $el("div.lywma-danbooru-pagination-controls.sg-status", {
                    role: "group",
                    ariaLabel: t('pagination')
                }, [previousPageButton, pageIndicator, pageJumpInput, jumpPageButton, nextPageButton]);

                /* 「选中缩略图」按钮：hover 显示当前选中卡片的小图预览，点击跳到该卡片。
                   网格是绝对定位（left/top），所以按卡片的 top 偏移滚动定位。 */
                const selectionPreviewBtn = $el("button.lywma-danbooru-selection-preview-btn.sg-btn.sg-btn--icon.sg-btn--sm", {
                    type: "button",
                    textContent: "🖼",
                    title: "显示当前选中的图片（点击跳转）",
                    ariaLabel: "显示当前选中的图片",
                    disabled: true,
                    style: { opacity: ".42" },
                });
                const selectionPreviewPop = $el("div.lywma-danbooru-selection-preview-pop", {
                    style: {
                        position: 'fixed',
                        display: 'none',
                        zIndex: '10050',
                        padding: '3px',
                        borderRadius: '8px',
                        background: 'rgba(20,20,22,.95)',
                        border: '1px solid rgba(255,255,255,.15)',
                        boxShadow: '0 6px 20px rgba(0,0,0,.55)',
                        pointerEvents: 'none',
                        width: '180px',
                        height: '180px',
                    }
                });
                const selectionPreviewImg = $el("img", {
                    style: { display: 'block', width: '100%', height: '100%', objectFit: 'contain', borderRadius: '6px' }
                });
                selectionPreviewPop.appendChild(selectionPreviewImg);

                /* 找当前选中的卡片（多选时取最后一个，即最新选中的） */
                const findSelectedWrapper = () => {
                    const sel = imageGrid.querySelectorAll('.lywma-danbooru-image-wrapper.selected');
                    return sel.length ? sel[sel.length - 1] : null;
                };
                /* 预览图 URL：优先用 <img> 已加载的 src；图片还没加载完时，
                   退回用 post 的原始预览地址（不依赖懒加载是否完成）。 */
                const selectionPreviewSrc = (wrapper) => {
                    const img = wrapper.querySelector('img');
                    const live = img ? (img.currentSrc || img.getAttribute('src') || '') : '';
                    if (live) return live;
                    const postId = wrapper.dataset?.postId;
                    const post = posts.find(p => String(p.id) === String(postId)) || originalPostCache?.[postId];
                    const url = post && (post.preview_file_url || post.file_url);
                    if (!url) return '';
                    return post.source_site === "civitai"
                        ? `/malora_civitai/image_proxy?url=${encodeURIComponent(url)}`
                        : `/malora_gallery/image_proxy?url=${encodeURIComponent(url)}`;
                };
                const showSelectionPreview = () => {
                    const wrapper = findSelectedWrapper();
                    if (!wrapper) {
                        selectionPreviewPop.style.display = 'none';
                        return;
                    }
                    const src = selectionPreviewSrc(wrapper);
                    if (!src) { selectionPreviewPop.style.display = 'none'; return; }
                    selectionPreviewImg.src = src;
                    // 浮层挂在 body 上，按按钮位置定位（fixed，不受面板 overflow 裁剪）
                    const r = selectionPreviewBtn.getBoundingClientRect();
                    const popH = 190, popW = 186;
                    let top = r.top - popH - 8;
                    if (top < 4) top = r.bottom + 8;   // 上方放不下就改放下方
                    let left = r.left + r.width / 2 - popW / 2;
                    left = Math.max(4, Math.min(left, window.innerWidth - popW - 4));
                    selectionPreviewPop.style.top = `${Math.round(top)}px`;
                    selectionPreviewPop.style.left = `${Math.round(left)}px`;
                    selectionPreviewPop.style.display = 'block';
                };
                const hideSelectionPreview = () => { selectionPreviewPop.style.display = 'none'; };
                selectionPreviewBtn.addEventListener("mouseenter", showSelectionPreview);
                selectionPreviewBtn.addEventListener("mouseleave", hideSelectionPreview);
                selectionPreviewBtn.addEventListener("click", () => {
                    const wrapper = findSelectedWrapper();
                    if (!wrapper) return;
                    // 绝对定位网格：按卡片相对网格的偏移滚动，让它进入视口中部。
                    // 优先用 layoutAbs 写入的 left/top；取不到时用 getBoundingClientRect 相对网格算。
                    let top = parseFloat(wrapper.style.getPropertyValue('top'));
                    let left = parseFloat(wrapper.style.getPropertyValue('left'));
                    if (!Number.isFinite(top) || !Number.isFinite(left)) {
                        const wr = wrapper.getBoundingClientRect();
                        const gr = imageGrid.getBoundingClientRect();
                        top = wr.top - gr.top + imageGrid.scrollTop;
                        left = wr.left - gr.left + imageGrid.scrollLeft;
                    }
                    const targetTop = Math.max(0, top - imageGrid.clientHeight / 3);
                    const targetLeft = Math.max(0, left - imageGrid.clientWidth / 3);
                    try {
                        imageGrid.scrollTo({ top: targetTop, left: targetLeft, behavior: 'smooth' });
                    } catch (e) {
                        imageGrid.scrollTop = targetTop;
                        imageGrid.scrollLeft = targetLeft;
                    }
                    hideSelectionPreview();
                });
                paginationControls.appendChild(selectionPreviewBtn);
                // 预览浮层挂在 body 上（fixed 定位，避免被面板 overflow 裁剪）
                try { document.body.appendChild(selectionPreviewPop); } catch (e) { /* 忽略 */ }

                // 将翻页控件和选择计数器添加到底部状态栏
                bottomStatusBar.appendChild(paginationControls);
                bottomStatusBar.appendChild(selectionCountBadge);
                container.appendChild(bottomStatusBar);

                const insertNewPost = (post) => {
                    const newElement = createPostElement(post, currentVisiblePage);
                    if (newElement) {
                        imageGrid.prepend(newElement);
                        newElement.classList.add('new-item');
                        newElement.addEventListener('animationend', () => newElement.classList.remove('new-item'));
                        resizeGrid();
                    }
                };

                const updateEditedStatus = (wrapperElement, postId) => {
                    const originalPost = originalPostCache[postId]; // 从缓存中获取原始数据
                    const editedPost = temporaryTagEdits[postId];

                    let isTrulyEdited = false;
                    if (editedPost && originalPost) {
                        const categories = ["artist", "copyright", "character", "general", "meta"];
                        const hasCategoryTags = categories.some(cat => originalPost.hasOwnProperty(`tag_string_${cat}`) || editedPost.hasOwnProperty(`tag_string_${cat}`));

                        if (hasCategoryTags) {
                            for (const category of categories) {
                                if (!compareTagStrings(originalPost[`tag_string_${category}`], editedPost[`tag_string_${category}`])) {
                                    isTrulyEdited = true;
                                    break;
                                }
                            }
                        } else {
                            // 如果没有分类标签，检查tag_string是否被编辑
                            if (!compareTagStrings(originalPost.tag_string, editedPost.tag_string)) {
                                isTrulyEdited = true;
                            }
                        }
                    }

                    const indicator = wrapperElement.querySelector('.lywma-danbooru-edited-indicator');

                    if (isTrulyEdited) {
                        if (!indicator) {
                            const newIndicator = $el("div.lywma-danbooru-edited-indicator", { textContent: t('edited') });
                            wrapperElement.appendChild(newIndicator);
                        }
                    } else {
                        if (indicator) {
                            indicator.remove();
                        }
                    }
                    return isTrulyEdited;
                };
                // 初始化功能
                const initializeApp = async () => {
                    try {
                        // Try to load filter state from the widget right before we need it
                        try {
                            if (filterWidget.value) {
                                filterState = JSON.parse(filterWidget.value);
                            }
                        } catch (e) {
                            logger.warn("Danbooru Gallery: Could not parse filter state, using default.", e);
                            filterState = { startTime: null, endTime: null, startPage: null };
                        }


                        let networkConnected = true;

                        await loadUiSettings();

                        // 网络连通性不再在首屏前做预检：check_network 要绕一圈上游站点，
                        // 每次新建节点（= 每次切工作流）都会白白等它 0.3~2s，首屏全灰。
                        // 直接乐观放行，真连不上时 /posts 自己会报错，错误渲染逻辑不变。
                        networkStatus = { connected: true, lastChecked: Date.now(), lastError: null };
                        networkConnected = true;

                        // 语言 / 认证 / 黑名单 / 过滤词 四件事互不依赖，并行拉取；
                        // 串行 await 时每一次本地往返都会叠在首屏前面（切换工作流时
                        // 每建一次节点就要重走一遍，累计就是一眼可见的延迟）。
                        await Promise.all([loadLanguage(), loadUserAuth(), loadBlacklist(), loadFilterTags()]);

                        // 更新界面文本
                        updateInterfaceTexts();

                        // 更新收藏夹按钮状态
                        updateFavoritesButtonState();

                        // 收藏夹走上游接口，实测单次 ~2s，绝不能挡在首屏前面：
                        // 后台拉，回来再刷按钮；60s 内不重复拉。
                        if (networkConnected && hasFavoriteAuth()) {
                            const favAge = Date.now() - (maSpace.__sgFavAt || 0);
                            if (favAge > 60000) {
                                loadFavorites()
                                    .then(() => { maSpace.__sgFavAt = Date.now(); updateFavoritesButtonState(); })
                                    .catch(() => { /* 忽略 */ });
                            }
                        }

                        // 加载UI设置：节点级状态（properties 随工作流保存）优先于全局 maStore 默认值
                        const nodeStateApplied = applyNodeUiState();
                        const savedSourceSite = loadFromLocalStorage('sourceSite', null);
                        if (!nodeStateApplied && savedSourceSite && SOURCE_SITES.some(site => site.value === savedSourceSite)) {
                            uiSettings.source_site = savedSourceSite;
                        }
                        const savedDisplayAllSiteContent = loadFromLocalStorage('gelbooruDisplayAllSiteContent', null);
                        if (typeof savedDisplayAllSiteContent === "boolean") {
                            uiSettings.gelbooru_display_all_site_content = savedDisplayAllSiteContent;
                        }
                        updateSourceState();
                        searchAutocomplete.source = (uiSettings.source_site === "civitai" || uiSettings.source_site === "pixiv") ? "danbooru" : (uiSettings.source_site || "danbooru");
                        if (nodeStateApplied) {
                            // 节点级站源可能和全局默认不同：按节点站源重新拉一次收藏列表/按钮状态
                            loadFavorites(uiSettings.source_site).then(() => updateFavoritesButtonState()).catch(() => { /* 忽略 */ });
                        }

                        /* 搜索词恢复：只在用户「没有主动清空过」时才恢复。
                           用户清空过搜索框（× 或手动删空）→ 记 searchCleared 标记，
                           之后即使浏览器里还留着旧词也不回填，避免"重启后莫名又冒出旧搜索"。
                           搜索词本身存在浏览器 maStore（不随工作流保存/分享）。 */
                        if (!loadFromLocalStorage('searchCleared', false)) {
                            const savedSearch = loadFromLocalStorage('searchValue', null);
                            if (savedSearch !== null && savedSearch !== "") {
                                // 旧版本可能存了另一站的排行语法（如 G站里存了 order:rank），
                                // 加载时按当前站点纠正，否则会一直搜不到图。
                                const savedTokens = splitSearchTokens(savedSearch);
                                searchInput.value = savedTokens.some(isRankingToken)
                                    ? savedTokens.map(token => (isRankingToken(token) ? rankingTokenForSource() : token)).join(', ')
                                    : savedSearch;
                            }
                        } else {
                            searchInput.value = "";
                            saveToLocalStorage('searchValue', '');
                        }

                        initRatingSelection();

                        const savedCategories = loadFromLocalStorage('selectedCategories', null);
                        if (savedCategories) {
                            uiSettings.selected_categories = savedCategories;
                        }
                        const categoryCheckboxes = categoryDropdown.querySelectorAll('.lywma-danbooru-category-checkbox');
                        categoryCheckboxes.forEach(checkbox => {
                            checkbox.checked = uiSettings.selected_categories.includes(checkbox.name);
                        });

                        const savedFormatting = loadFromLocalStorage('formatting', null);
                        if (savedFormatting) {
                            uiSettings.formatting = savedFormatting;
                        }
                        const escapeBracketsCheckbox = formattingDropdown.querySelector('[name="escapeBrackets"]');
                        const replaceUnderscoresCheckbox = formattingDropdown.querySelector('[name="replaceUnderscores"]');
                        if (escapeBracketsCheckbox && uiSettings.formatting) {
                            escapeBracketsCheckbox.checked = uiSettings.formatting.escapeBrackets;
                        }
                        if (replaceUnderscoresCheckbox && uiSettings.formatting) {
                            replaceUnderscoresCheckbox.checked = uiSettings.formatting.replaceUnderscores;
                        }

                        const savedFilterData = loadFromLocalStorage('filterData', null);
                        if (savedFilterData) {
                            filterState = savedFilterData;
                            filterWidget.value = JSON.stringify(filterState);
                        }

                        // 恢复已存储的 preload/dedup/globalLogging（在 loadUiSettings 之后）
                        // 语义为"每批张数 10~60"：任何越界旧值一律夹到区间内，不再回落默认值
                        const savedPreloadCount = loadFromLocalStorage('preload_count', null);
                        if (savedPreloadCount !== null) {
                            const n = parseInt(savedPreloadCount, 10);
                            uiSettings.preload_count = Number.isFinite(n)
                                ? Math.min(Math.max(n, 10), 60)
                                : 20;
                        } else {
                            uiSettings.preload_count = 20;
                        }
                        const savedGelbooruDedupMode = loadFromLocalStorage('gelbooru_dedup_mode', null);
                        if (savedGelbooruDedupMode && ["off", "on", "on_auth"].includes(savedGelbooruDedupMode)) {
                            uiSettings.gelbooru_dedup_mode = savedGelbooruDedupMode;
                        } else {
                            uiSettings.gelbooru_dedup_mode = "off";
                        }
                        const savedGlobalLogging = loadFromLocalStorage('global_logging', null);
                        if (typeof savedGlobalLogging === "boolean") {
                            uiSettings.global_logging = savedGlobalLogging;
                            loggerClient.setConsoleOutput(savedGlobalLogging);
                            logger.info(`[init] 全局日志=${savedGlobalLogging}`);
                        } else {
                            uiSettings.global_logging = false;
                            loggerClient.setConsoleOutput(false);
                            logger.info(`[init] 全局日志=默认关闭`);
                        }

                        // 恢复并应用滚动前瞻 / 触发距离到共享 sg_feed（C/D 站同一引擎）
                        const savedLookahead = loadFromLocalStorage('lookahead_cards', null);
                        const lookaheadVal = savedLookahead !== null && Number.isFinite(parseInt(savedLookahead, 10))
                            ? Math.min(Math.max(parseInt(savedLookahead, 10), 0), 40) : 10;
                        uiSettings.lookahead_cards = lookaheadVal;
                        sgSetLookaheadCards(lookaheadVal);
                        const savedMargin = loadFromLocalStorage('gate_margin', null);
                        const marginVal = savedMargin !== null && Number.isFinite(parseInt(savedMargin, 10))
                            ? Math.min(Math.max(parseInt(savedMargin, 10), 0), 8000) : SG_DEFAULT_MARGIN;
                        uiSettings.gate_margin = marginVal;
                        sgSetGateRootMargin(marginVal);
                        const savedMode = loadFromLocalStorage('gate_trigger_mode', null);
                        const modeVal = savedMode === "count" ? "count" : "distance";
                        uiSettings.gate_trigger_mode = modeVal;
                        sgSetGateTriggerMode(modeVal);
                        const savedCountAt = loadFromLocalStorage('count_trigger_at', null);
                        const countAtVal = savedCountAt !== null && Number.isFinite(parseInt(savedCountAt, 10))
                            ? Math.min(Math.max(parseInt(savedCountAt, 10), 1), 200) : SG_DEFAULT_COUNT_AT;
                        uiSettings.count_trigger_at = countAtVal;
                        sgSetCountTriggerAt(countAtVal);
                        // 通用缩略图尺寸：本地值优先，其次后端 ui_settings 里保存的值，默认 200
                        const savedThumbWidth = loadFromLocalStorage('thumb_width', null);
                        const rawThumbWidth = savedThumbWidth !== null ? parseInt(savedThumbWidth, 10) : parseInt(uiSettings.thumb_width, 10);
                        const thumbWidthVal = Number.isFinite(rawThumbWidth)
                            ? Math.min(Math.max(rawThumbWidth, 96), 512) : 200;
                        uiSettings.thumb_width = thumbWidthVal;
                        sgSetThumbWidth(thumbWidthVal);
                        // 缓存张数：本地值优先，其次后端 ui_settings，最后默认值
                        const readCacheLimit = (lsKey, srvVal, def, lo, hi) => {
                            const raw = loadFromLocalStorage(lsKey, null);
                            const n = parseInt(raw !== null ? raw : srvVal, 10);
                            return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : def;
                        };
                        const cacheHistVal = readCacheLimit('cache_history_count', uiSettings.cache_history_count, 100, 10, 5000);
                        const cacheWfVal = readCacheLimit('cache_workflow_count', uiSettings.cache_workflow_count, 500, 20, 20000);
                        const cacheFavVal = readCacheLimit('cache_favorites_count', uiSettings.cache_favorites_count, 500, 20, 20000);
                        const cacheCardVal = readCacheLimit('cache_card_count', uiSettings.cache_card_count, 2000, 20, 20000);
                        uiSettings.cache_history_count = cacheHistVal;
                        uiSettings.cache_workflow_count = cacheWfVal;
                        uiSettings.cache_favorites_count = cacheFavVal;
                        uiSettings.cache_card_count = cacheCardVal;
                        sgSetCacheLimits({ history: cacheHistVal, workflow: cacheWfVal, favorites: cacheFavVal, normal: cacheCardVal });
                        // 缩略图 / 放大镜大图磁盘缓存（后台由 ui_settings 应用）与浏览器图片缓存参数
                        const thumbCacheSiteVal = readCacheLimit('thumb_cache_site_count', uiSettings.thumb_cache_site_count, 1500, 100, 20000);
                        const thumbCacheMaxMbVal = readCacheLimit('thumb_cache_max_mb', uiSettings.thumb_cache_max_mb, 500, 50, 5000);
                        const thumbCacheTtlVal = readCacheLimit('thumb_cache_ttl_hours', uiSettings.thumb_cache_ttl_hours, 24, 1, 720);
                        const bigCacheSiteVal = readCacheLimit('big_cache_site_count', uiSettings.big_cache_site_count, 200, 10, 20000);
                        const bigCacheMaxMbVal = readCacheLimit('big_cache_max_mb', uiSettings.big_cache_max_mb, 500, 50, 5000);
                        const bigCacheTtlVal = readCacheLimit('big_cache_ttl_hours', uiSettings.big_cache_ttl_hours, 72, 1, 720);
                        const memBlobMaxVal = readCacheLimit('browser_mem_blob_max', uiSettings.browser_mem_blob_max, 1500, 100, 10000);
                        const browserCacheTtlVal = readCacheLimit('browser_image_cache_ttl_hours', uiSettings.browser_image_cache_ttl_hours, 24, 1, 720);
                        uiSettings.thumb_cache_site_count = thumbCacheSiteVal;
                        uiSettings.thumb_cache_max_mb = thumbCacheMaxMbVal;
                        uiSettings.thumb_cache_ttl_hours = thumbCacheTtlVal;
                        uiSettings.big_cache_site_count = bigCacheSiteVal;
                        uiSettings.big_cache_max_mb = bigCacheMaxMbVal;
                        uiSettings.big_cache_ttl_hours = bigCacheTtlVal;
                        uiSettings.browser_mem_blob_max = memBlobMaxVal;
                        uiSettings.browser_image_cache_ttl_hours = browserCacheTtlVal;
                        sgSetImageCacheConfig({ memBlobMax: memBlobMaxVal, ttlHours: browserCacheTtlVal });
                        logger.info(`[init] 滚动前瞻=${lookaheadVal}张, 触发方式=${modeVal}, 触发距离=${marginVal}px, 滚过第${countAtVal}张触发, 缩略图=${thumbWidthVal}px, 缓存张数: 历史=${cacheHistVal} 工作流=${cacheWfVal} 收藏夹=${cacheFavVal} 普通=${cacheCardVal}; 缩略图磁盘=${thumbCacheSiteVal}张/站 ${thumbCacheMaxMbVal}MB ${thumbCacheTtlVal}h; 大图磁盘=${bigCacheSiteVal}张/站 ${bigCacheMaxMbVal}MB ${bigCacheTtlVal}h; 浏览器=${memBlobMaxVal}张 ${browserCacheTtlVal}h`);

                        // 初始化排行榜按钮状态
                        updateRankingButtonState();

                        // 根据加载的 filterState 更新筛选按钮状态
                        if (filterState.startTime || filterState.endTime || filterState.startPage) {
                            filterButton.classList.add('active');
                        } else {
                            filterButton.classList.remove('active');
                        }

                        // 页面加载时直接获取第一页的帖子（先同步 currentTags，否则重置块会因 '' !== 搜索值而清空锚点）
                        currentTags = searchInput.value.trim();
                        logger.info(`[init] 开始首次加载: src=${uiSettings.source_site || "danbooru"} dedup=${uiSettings.gelbooru_dedup_mode || "off"} batch=${sgBatchSize()} tags="${currentTags}"`);
                        fetchAndRender(true);
                        armEmptyWatchdog(true);
                        appReady = true;
                        // 首次初始化：把该节点当前的站源/选项「钉」进 node.properties（随工作流保存），
                        // 之后改别的节点或全局默认都不会再影响它。
                        if (!readNodeUiState()) snapshotNodeUiState();
                        else writeNodeUiState({ nsfw_blur: nsfwBlurEnabled });

                    } catch (error) {
                        logger.error("Danbooru Gallery initialization failed:", error);
                        showError("图库初始化失败，请检查控制台日志。", true);
                    }
                };

                const updatePaginationControls = () => {
                    const page = normalizePageNumber(currentVisiblePage, pageWindowStart);
                    currentVisiblePage = page;
                    pageIndicator.textContent = `${t('currentPage')}: ${page}`;
                    if (document.activeElement !== pageJumpInput) {
                        pageJumpInput.value = String(page);
                    }

                    const controlsDisabled = isLoading;
                    const lastLoadedPage = Math.max(pageWindowStart, currentPage - 1);
                    const atKnownEnd = endOfResults && page >= lastLoadedPage;
                    previousPageButton.disabled = controlsDisabled || page <= 1;
                    nextPageButton.disabled = controlsDisabled || atKnownEnd;
                    pageJumpInput.disabled = controlsDisabled;
                    jumpPageButton.disabled = controlsDisabled;
                };

                const jumpToPage = (value) => {
                    const targetPage = normalizePageNumber(value);
                    if (!targetPage) {
                        showToast(t('invalidPage'), 'warning', pageJumpInput);
                        pageJumpInput.value = String(currentVisiblePage);
                        pageJumpInput.focus();
                        pageJumpInput.select();
                        return;
                    }
                    if (isLoading) return;

                    currentVisiblePage = targetPage;
                    pageWindowStart = targetPage;
                    pageJumpInput.value = String(targetPage);
                    updatePaginationControls();
                    fetchAndRender(true, targetPage);
                };

                const updateCurrentPageIndicator = () => {
                    const gridRect = imageGrid.getBoundingClientRect();
                    const firstVisibleChild = Array.from(imageGrid.children).find(child => {
                        if (!child.dataset.galleryPage) return false;
                        const rect = child.getBoundingClientRect();
                        return rect.bottom > gridRect.top && rect.top < gridRect.bottom;
                    });
                    const visiblePage = normalizePageNumber(firstVisibleChild?.dataset.galleryPage);
                    if (visiblePage) {
                        currentVisiblePage = visiblePage;
                    } else if (posts.length === 0) {
                        currentVisiblePage = pageWindowStart;
                    }
                    updatePaginationControls();
                };

                // 启动应用
                initializeApp();

                this.onResize = (size) => {
                    const [width, height] = size;
                    const floatVisible = !!(floatEnabled && floatHost && floatHost.style.display === "flex");
                    if (floatVisible) syncFloatLayout();
                    const floatZoom = floatVisible ? clampFloatScale(floatScale) : 1;
                    const contentWidth = floatVisible
                        ? Math.max(150, Math.round((floatBody.clientWidth || width) / floatZoom) - 4)
                        : Math.max(150, width - 24);
                    if (floatVisible) {
                        container.style.width = `${Math.max(150, Math.round(floatBody.clientWidth || width) / floatZoom)}px`;
                        container.style.height = `${Math.max(150, Math.round(floatBody.clientHeight || height) / floatZoom)}px`;
                    } else {
                        container.style.width = `${contentWidth}px`;
                    }
                    imageGrid.style.width = "100%";
                    imageGrid.style.boxSizing = "border-box";

                    const controlsHeight = container.querySelector('.lywma-danbooru-controls')?.offsetHeight || 0;
                    if (controlsHeight > 0) {
                        const availHeight = floatVisible
                            ? ((floatBody.clientHeight || height) / floatZoom)
                            : height;
                        imageGrid.style.height = `${Math.max(120, availHeight - controlsHeight - 10)}px`;
                    }

                    cachedColumnWidth = 0;
                    scheduleResizeGrid();
                }
            };

            const onConfigure = nodeType.prototype.onConfigure;
            nodeType.prototype.onConfigure = function () {
                onConfigure?.apply(this, arguments);
                /* 恢复工作流里的浮窗开关状态；延迟到 DOM widget 挂载完再搬 container */
                try {
                    const wantFloat = !!this.__sgFloatToggleWidget?.value;
                    if (typeof this.__sgApplyFloatMode === "function") {
                        setTimeout(() => {
                            try { this.__sgApplyFloatMode(wantFloat); } catch (e) { /* 忽略 */ }
                        }, 0);
                    }
                } catch (e) { /* 忽略 */ }
            };

            const onRemoved = nodeType.prototype.onRemoved;
            nodeType.prototype.onRemoved = function () {
                galleryQueuePreparers.delete(this);
                try { this.__sgFloatRO?.disconnect?.(); this.__sgFloatRO = null; } catch (e) { /* 忽略 */ }
                try { this.__sgFloatHost?.remove?.(); this.__sgFloatHost = null; } catch (e) { /* 忽略 */ }
                /* 清理本节点起的定时器（补货轮询等）。不清的话，切回工作流时
                   旧节点的定时器仍在跑、新节点又建一个，多个轮询叠加会反复
                   触发 fetchAndRender —— 表现为刷新按钮疯狂闪烁、评分闪成"全部"。 */
                try {
                    const timers = this.__sgDanIntervals || [];
                    for (const t of timers) clearInterval(t);
                    this.__sgDanIntervals = [];
                } catch (e) { /* 忽略 */ }
                // 移除所有可能由该节点创建的全局UI元素
                const elementsToRemove = document.querySelectorAll(
                    ".lywma-danbooru-settings-dialog, .lywma-danbooru-edit-panel, .lywma-danbooru-tag-tooltip, .lywma-danbooru-tag-context-menu, .lywma-danbooru-toast, .lywma-danbooru-selection-preview-pop"
                );
                elementsToRemove.forEach(el => el.remove());

                // 调用原始的 onRemoved 方法
                onRemoved?.apply(this, arguments);
            };
        }
    },
});

$el("style", {
    textContent: `
    /* 搜索区：容器只负责定位（补全面板 / 清空按钮），外观由 .sg-input 决定 */
    .lywma-danbooru-search-container {
        position: relative;
        flex: 1 1 auto;
        min-width: 150px;
        display: flex;
        align-items: center;
    }
    .lywma-danbooru-search-input {
        flex: 1 1 auto;
        min-width: 0;
        padding-right: 30px !important;
    }
    .lywma-danbooru-clear-search-button {
        position: absolute;
        right: 4px;
        top: 50%;
        transform: translateY(-50%);
        display: flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        padding: 0;
        border: 0;
        border-radius: 50%;
        background: transparent;
        color: rgba(255, 255, 255, 0.6);
        font-size: 16px;
        line-height: 1;
        cursor: pointer;
        transition: background .12s ease, color .12s ease;
    }
    .lywma-danbooru-clear-search-button:hover {
        background-color: rgba(255, 255, 255, 0.12);
        color: #fff;
    }

    /* 自动补全建议面板（搜索框的下挂浮层，跟面板同一套深灰/胶囊语言） */
    .lywma-danbooru-suggestions-panel,
    .lywma-danbooru-chinese-suggestions-panel {
        display: none;
        position: absolute;
        top: calc(100% + 6px);
        left: 0;
        min-width: 100%;
        max-width: 560px;
        width: auto;
        padding: 6px;
        background-color: #3a3a3b;
        border: 0;
        border-radius: 10px;
        z-index: 1002;
        max-height: 360px;
        overflow-y: auto;
        overflow-x: hidden;
        box-shadow: 0 10px 26px rgba(0, 0, 0, 0.5);
        white-space: nowrap;
        color: #fff;
        font-size: 12px;
    }
    .lywma-danbooru-chinese-suggestions-panel { z-index: 1003; max-height: 280px; }

    .lywma-danbooru-suggestion-item,
    .lywma-danbooru-chinese-suggestion-item {
        padding: 6px 8px;
        border-radius: 7px;
        cursor: pointer;
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        min-width: fit-content;
        transition: background-color .12s ease;
    }
    .lywma-danbooru-suggestion-item:hover,
    .lywma-danbooru-suggestion-item.selected,
    .lywma-danbooru-chinese-suggestion-item:hover,
    .lywma-danbooru-chinese-suggestion-item.selected {
        background-color: rgba(255, 255, 255, 0.09);
    }

    .lywma-danbooru-suggestion-name,
    .lywma-danbooru-suggestion-chinese {
        color: #fff;
        font-weight: 500;
        flex: 1;
        text-overflow: ellipsis;
        overflow: hidden;
        margin-right: 8px;
    }
    .lywma-danbooru-suggestion-chinese { font-weight: 600; }

    .lywma-danbooru-suggestion-count,
    .lywma-danbooru-suggestion-english {
        color: rgba(255, 255, 255, 0.5);
        font-size: 11px;
        flex-shrink: 0;
    }
    /* ===== 面板之外，画廊自身还需要的一点结构样式 =====
       面板本体（行 / 字段 / 按钮 / 开关胶囊 / 下拉菜单 / 状态条）全部由
       js/theme/sg_ui.js 提供；这里只留网格与动画，不再有第二套控件皮肤。 */
    .lywma-danbooru-gallery { width: 100%; display: flex; flex-direction: column; min-height: 200px; position: relative; }
    .lywma-danbooru-controls { margin: 0 0 6px; }
    .lywma-danbooru-source-select { max-width: 132px; }
    .lywma-danbooru-image-wrapper.new-item { animation: fadeInUp 0.5s ease-out; }
    @keyframes fadeInUp { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
    /* 刷新中：只补旋转动画，按钮外观仍归 .sg-btn */
    .lywma-danbooru-refresh-button.loading .icon { animation: spin 1s linear infinite; }
    @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    .spinner { width: 10px; height: 10px; border: 1px solid currentColor; border-top: 1px solid transparent; border-radius: 50%; animation: spin 1s linear infinite; }
    /* 底部状态条里的页码（宽度由 .sg-input--page 统一） */
    .lywma-danbooru-page-indicator { min-width: 74px; text-align: center; }
    /* 网格本体（列宽 / 缝隙 / 换行）由 js/theme/sg_grid.js 统一提供，这里只留滚动外壳 */
    .lywma-danbooru-image-grid { grid-gap: 5px; overflow-y: auto; background: transparent; padding: 5px; border-radius: 4px; flex-grow: 1; height: 0; }
    /* 双类选择器提高优先级：sg_grid.js 的 .sg-gallery-grid > * 用 !important
       把圆角钉在 10px，必须盖过它。外缘 13px - 边框 3px = 内缘 10px，
       正好等于图片圆角，选中描边才贴合。 */
    .sg-gallery-grid .lywma-danbooru-image-wrapper, .lywma-danbooru-image-wrapper {
        grid-row-start: auto;
        border: 3px solid transparent;
        transition: border-color 0.2s, transform 0.2s ease-out, box-shadow 0.2s ease-out;
        border-radius: 13px !important;
        overflow: visible !important;
        position: relative !important; /* Add relative positioning */
        display: block !important;
    }
    .lywma-danbooru-image-wrapper:hover {
        transform: scale(1.05);
        box-shadow: 0 0 15px rgba(88, 101, 242, 0.7); /* 泛光效果 */
        z-index: 10;
        position: relative;
    }
    /* 选中态：与 C 站一致——青绿描边（#00FFC9）、无遮罩无勾选角标 */
    .lywma-danbooru-image-wrapper.selected {
        border-color: #00FFC9;
        box-shadow: 0 0 14px rgba(0, 255, 201, 0.55);
        z-index: 11;
    }
    
    /* 按钮容器，位于右上角 */
    .lywma-danbooru-image-buttons {
        position: absolute;
        top: 3px;
        right: 3px;
        display: flex;
        gap: 2px;
        opacity: 0;
        transform: scale(0.9);
        transition: all 0.2s ease !important;
        z-index: 15;
    }
    
    .lywma-danbooru-image-wrapper:hover .lywma-danbooru-image-buttons {
        opacity: 1;
        transform: scale(1);
    }

    /* 带可加载工作流的 C站卡片：工作流按钮放在左上角收藏星标右边并常驻显示
       （与「已收藏的星标常驻」同一套机制，不影响右上角其它按钮的悬停显隐） */
    .lywma-danbooru-image-left-buttons .lywma-danbooru-civ-wf-btn {
        opacity: 1;
        transform: scale(1);
        color: #a5deff !important;   /* 图标圆点用浅蓝（SVG fill=currentColor） */
        /* 圆底与其它按钮完全一致：沿用通用规则的 rgba(0,0,0,0.5) 半透明黑纱 + 背景模糊 */
        line-height: 0 !important;
        padding: 0 !important;
        box-shadow: none !important;   /* 撤销：圆底外面不要描边 */
        position: relative !important;
    }
    /* 蓝色图标：绝对定位到圆的正中心（不受 flex 基线/行高影响），加一层黑色阴影增加立体感和辨识度 */
    .lywma-danbooru-image-left-buttons .lywma-danbooru-civ-wf-btn > svg {
        position: absolute !important;
        left: 50% !important;
        top: 50% !important;
        display: block !important;
        margin: 0 !important;
        transform: translate(-50%, -50%) !important;
        /* 图标投影改成纯色/描边会更省合成层：每张卡片都套 filter 会在拖动/缩放画布时掉帧 */
        filter: none !important;
    }

    /* P站卡片右上角的「M」按钮（MA加载器解析）：纯字母标志，加粗居中 */
    .lywma-danbooru-image-buttons .lywma-danbooru-px-ma-btn {
        font-weight: 400 !important;
        font-size: 11px !important;
        line-height: 1 !important;
        letter-spacing: 0 !important;
        padding: 0 !important;
        font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        /* 字重细一点，和旁边细线条图标风格统一：用轻微的 -webkit-text-stroke 反而会加粗，这里只用常规字重 */
    }

    /* ♥ 收藏按钮单独放左上角：容器常驻，按钮自己控制显隐——
       已收藏的常驻显示，未收藏的仍跟右上角按钮一样悬停才出现 */
    .lywma-danbooru-image-left-buttons {
        position: absolute;
        top: 3px;
        left: 3px;
        display: flex;
        gap: 2px;
        z-index: 15;
    }
    /* P站合集徽标 / 返回封面按钮：左下角，可点击；不显示 AI 类型角标 */
    .pixiv-collection-badge, .pixiv-collection-back {
        position: absolute;
        bottom: 4px;
        left: 4px;
        z-index: 20;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 3px;
        color: #fff;
        font-size: 10px;
        line-height: 1;
        font-weight: 600;
        padding: 3px 6px 3px 5px;
        border: none;
        border-radius: 4px;
        background: rgba(0, 0, 0, 0.68);
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.55);
        cursor: pointer;
        pointer-events: auto;
        font-family: inherit;
        box-shadow: none;
    }
    .pixiv-collection-badge svg, .pixiv-collection-back svg {
        width: 13px;
        height: 13px;
        display: block;
        flex: 0 0 auto;
    }
    .pixiv-collection-badge span, .pixiv-collection-back span {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        line-height: 1;
        font-variant-numeric: tabular-nums;
        transform: translateY(0.5px);
    }
    .pixiv-collection-badge:hover, .pixiv-collection-back:hover {
        background: rgba(0, 0, 0, 0.84);
    }

    .lywma-danbooru-favorite-button {
        opacity: 0;
        transform: scale(0.9);
        transition: all 0.2s ease !important;
    }

    .lywma-danbooru-image-wrapper:hover .lywma-danbooru-favorite-button,
    .lywma-danbooru-favorite-button.favorited {
        opacity: 1;
        transform: scale(1);
    }

    /* 通用按钮样式（底色与 C 站卡片按钮统一：rgba(0,0,0,.5)，只留一层薄薄的黑纱 */
    .lywma-danbooru-image-buttons button,
    .lywma-danbooru-image-left-buttons button {
        background-color: rgba(0, 0, 0, 0.58) !important;
        color: white !important;
        border: none !important;
        border-radius: 50% !important;
        width: 20px !important;
        height: 20px !important;
        display: flex !important;
        align-items: center !important;
        justify-content: center !important;
        cursor: pointer !important;
        transition: all 0.2s ease !important;
        padding: 0 !important;
        margin: 0 !important;
    }

    .lywma-danbooru-image-buttons button:hover,
    .lywma-danbooru-image-left-buttons button:hover {
        transform: scale(1.1) !important;
        background-color: rgba(123, 104, 238, 0.9) !important; /* 统一使用紫色悬浮效果 */
    }

    /* 收藏按钮特定样式：收藏态用深色底 + 红色心形（底色不要跟着变红，否则红心压在红底上糊成一团） */
    .lywma-danbooru-favorite-button.favorited {
        background-color: rgba(0, 0, 0, 0.5) !important;
        color: #fff !important;
    }

    .lywma-danbooru-favorite-button.favorited:hover {
        background-color: rgba(123, 104, 238, 0.9) !important; /* 统一使用紫色悬浮效果 */
    }

    /* 作者按钮：当前正在按该作者筛选时保持高亮 */
    .lywma-danbooru-author-button.active {
        background-color: rgba(46, 111, 230, 0.9) !important;
    }

    /* 面板「作者」输入：右侧给清空 × 留位（.sg-input 的 padding 带 !important，需在此覆盖） */
    .lywma-danbooru-author-input {
        padding-right: 20px !important;
    }

    /* 统一所有按钮的悬浮样式 */
    .lywma-danbooru-download-button:hover,
    .lywma-danbooru-edit-button:hover {
        background-color: rgba(123, 104, 238, 0.9) !important; /* 统一使用紫色悬浮效果 */
    }

    /* 可点击的tag样式 */
    .lywma-danbooru-clickable-tag {
        cursor: pointer !important;
        transition: transform 0.1s, filter 0.1s !important;
    }
    .lywma-danbooru-clickable-tag:hover {
        transform: scale(1.05) !important;
        filter: brightness(1.2) !important;
    }

    /* 旧的、独立的按钮样式将被上面的新规则取代或覆盖，为了清晰起见，我将删除它们 */
    /* 收藏按钮样式 - 位于右上角最右侧 (旧) */
    .lywma-danbooru-gallery .lywma-danbooru-image-grid .lywma-danbooru-image-wrapper .lywma-danbooru-favorite-button-old {
        position: absolute !important;
        top: 3px !important;
        right: 3px !important;
        bottom: auto !important;
        left: auto !important;
        border: none !important;
        /* Keep this empty or remove it. The styles are now in .lywma-danbooru-image-buttons button */
    }
    
    /* All button styles are now handled by .lywma-danbooru-image-buttons and its children. */
    /* The individual hover/visibility rules are replaced by the container's hover effect. */
    
    .lywma-danbooru-image-grid img {
        width: 100%;
        height: auto;
        cursor: pointer;
        display: block;
    }
    /* NSFW 模糊：开启时把非普通 / 非全年龄 / 非安全分级的缩略图打码，按钮与点击不受影响。
                   注意：D/G 站的「敏感(sensitive)」不算 NSFW，不参与模糊。
       模糊只在卡片内裁切（wrapper 默认 overflow:visible，不能改全局），避免外溢/错位压到隔壁卡片。 */
    .lywma-danbooru-image-wrapper.sg-nsfw-blur-item {
        overflow: hidden !important;
    }
    /* NSFW 模糊卡片：用加载时生成的小尺寸模糊底图盖在原图上，原图隐藏。
       不再给成百上千张原图套 CSS blur 滤镜，移动画布时不会因为大量滤镜层掉帧。
       底图从 24px 放大显示，本身已无细节；关闭模糊时隐藏底图并恢复原图。 */
    .lywma-danbooru-image-wrapper > .sg-nsfw-blur-thumb {
        position: absolute !important;
        left: 0 !important;
        top: 0 !important;
        width: 100% !important;
        height: 100% !important;
        max-width: none !important;
        object-fit: cover !important;
        border-radius: 10px !important;
        pointer-events: none !important;
        display: none !important;
        /* 低清缩略图用浏览器默认平滑放大，不再是硬边方块马赛克：
           看起来是柔和的大片色块，同样不透露原图细节，也不增加运行时开销。 */
        image-rendering: auto !important;
        z-index: 0;
    }
    /* 网格模式有更高优先级的 img { height:auto !important }，会把缩略图按自身
       5px 宽高比撑高，底部短一截露出原图/背景，表现为圆角错位。这里用更高优先级钉满。 */
    .lywma-danbooru-gallery .sg-gallery-grid .lywma-danbooru-image-wrapper > .sg-nsfw-blur-thumb {
        width: 100% !important;
        height: 100% !important;
    }
    .lywma-danbooru-gallery:not(.sg-nsfw-blur-off) .lywma-danbooru-image-wrapper.sg-nsfw-blur-item.sg-nsfw-has-thumb > img:not(.sg-nsfw-blur-thumb) {
        visibility: hidden !important;
    }
    .lywma-danbooru-gallery:not(.sg-nsfw-blur-off) .lywma-danbooru-image-wrapper.sg-nsfw-blur-item.sg-nsfw-has-thumb > .sg-nsfw-blur-thumb {
        display: block !important;
    }
    /* 只有极少数 canvas 无法生成底图时，才退回 CSS 模糊 */
    .lywma-danbooru-gallery:not(.sg-nsfw-blur-off) .lywma-danbooru-image-wrapper.sg-nsfw-blur-item.sg-nsfw-blur-fallback:not(.sg-nsfw-has-thumb) > img:not(.sg-nsfw-blur-thumb) {
        filter: blur(30px) brightness(0.72) saturate(0.82) !important;
        transform: scale(1.18);
        transform-origin: center center;
    }
    /* 状态条（加载中 / 没结果 / 出错）的皮肤由 js/theme/sg_state.js 统一提供 */
    .lywma-danbooru-status.error { color: #ff8a8a; }

    /* 作者名输入框：宽度与 C 站保持一致（96px），不再自己撑宽 */
    .lywma-danbooru-author-field {
        flex: 0 1 96px;
        min-width: 72px;
        max-width: 96px;
    }
    .lywma-danbooru-author-field .sg-input,
    .lywma-danbooru-author-field .lywma-danbooru-author-input {
        width: 100% !important;
        flex: 1 1 auto !important;
    }

    /* 收藏夹模式下灰掉、点不动的三项：排序 / 时间 / 分级。
       三个控件底色本来就是同一个 var(--sg-ctl)，所以这里只降透明度，
       千万别改背景色，否则分级会比另外两个明显偏黑。 */
    .lywma-danbooru-sort-select.sg-select--locked,
    .lywma-danbooru-period-select.sg-select--locked,
    .lywma-danbooru-rating-select.sg-select--locked {
        opacity: 0.42;
        cursor: not-allowed;
        pointer-events: none;
    }
    
        /* New Tooltip Styles */
        @keyframes lywma-danbooru-tooltip-fade-in {
            from { opacity: 0; transform: scale(0.95); }
            to { opacity: 1; transform: scale(1); }
        }
    
        .lywma-danbooru-tag-tooltip {
            background-color: #1c1d1f;
            border: 1px solid rgba(255, 255, 255, 0.14);
            border-radius: 6px;
            box-shadow: 0 4px 15px rgba(0, 0, 0, 0.7);
            padding: 8px;
            max-width: 600px;
            animation: lywma-danbooru-tooltip-fade-in 0.15s ease-out;
            transition: opacity 0.15s, transform 0.15s;
            pointer-events: auto; /* 右键面板需可交互（复制按钮、移开关闭） */
        }

        .lywma-danbooru-tooltip-copybar {
            display: flex; justify-content: flex-end; gap: 6px; margin-bottom: 6px;
        }
        .lywma-danbooru-tooltip-copy {
            font-size: 11px; padding: 3px 10px; border-radius: 12px;
            border: 1px solid rgba(255, 255, 255, 0.18);
            background: rgba(255, 255, 255, 0.08); color: #e6e6e6; cursor: pointer;
        }
        .lywma-danbooru-tooltip-copy:hover { background: rgba(255, 255, 255, 0.16); }
        /* P站：右键详情里的提示词区 + 复制提示词按钮 */
        .lywma-danbooru-tooltip-copy-prompt {
            border-color: rgba(123, 104, 238, 0.55);
            background: rgba(123, 104, 238, 0.18);
        }
        .lywma-danbooru-tooltip-copy-prompt:hover { background: rgba(123, 104, 238, 0.32); }
        .lywma-danbooru-tooltip-prompt-text {
            white-space: pre-wrap;
            word-break: break-word;
            user-select: text;
            max-height: 220px;
            overflow-y: auto;
            font-size: 0.78em;
            line-height: 1.5;
            color: #dfe3ea;
            background: rgba(255, 255, 255, 0.05);
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 6px;
            padding: 6px 8px;
        }
        .lywma-danbooru-tooltip-prompt-empty {
            font-size: 0.8em;
            color: #8d9199;
        }
        /* P站搜索框 / 工具栏控件（与 C站搜索框同款，宽度自适应） */
        .pixiv-search-container { flex: 1 1 200px; min-width: 160px; }
        .lywma-danbooru-pixiv-controls .sg-select { min-width: 96px; }
        .lywma-danbooru-pixiv-controls .pixiv-format-select { width: 136px; }

        .lywma-danbooru-tooltip-tags {
            display: flex;
            flex-direction: column;
            gap: 8px; /* Space between sections */
        }

        .lywma-danbooru-tooltip-section {
            display: flex;
            flex-direction: column;
        }

        .lywma-danbooru-tooltip-upload-date {
            color: #a0a3a8;
            font-size: 0.8em;
            margin-top: 2px;
        }

        .lywma-danbooru-tooltip-category-header {
            font-size: 0.85em;
            font-weight: 600;
            color: #b0b3b8;
            margin-bottom: 4px;
        }

        .lywma-danbooru-tooltip-tags-wrapper {
            display: flex;
            flex-wrap: wrap;
            gap: 4px;
        }
    
        .lywma-danbooru-tooltip-tag {
            font-size: 0.8em;
            font-weight: 500;
            color: white;
            padding: 2px 6px;
            border-radius: 4px;
            cursor: default; /* Change cursor to default */
            transition: none; /* Remove transitions */
        }
    
        .lywma-danbooru-tooltip-tag:hover {
            transform: none; /* Remove hover effect */
            filter: none; /* Remove hover effect */
        }
    
        .lywma-danbooru-tooltip-tag.copied {
            animation: lywma-danbooru-tag-copied-animation 0.6s ease-out;
        }
    
        @keyframes lywma-danbooru-tag-copied-animation {
            0% { transform: scale(1); }
            50% { transform: scale(1.1); background-color: #ffffff; color: #000000; }
            100% { transform: scale(1); }
        }
        
        /* Tag Colors */
        /* Tag Colors based on new categories */
        .lywma-danbooru-tooltip-tag.tag-category-artist { background-color: #FFF3CD; color: #664D03; } /* Artist: Light Yellow */
        .lywma-danbooru-tooltip-tag.tag-category-copyright { background-color: #F8D7DA; color: #58151D; } /* Copyright: Light Pink */
        .lywma-danbooru-tooltip-tag.tag-category-character { background-color: #D4EDDA; color: #155724; } /* Character: Light Green */
        .lywma-danbooru-tooltip-tag.tag-category-general { background-color: #D1ECF1; color: #0C5460; } /* General: Light Blue */
        .lywma-danbooru-tooltip-tag.tag-category-meta { background-color: #F8F9FA; color: #383D41; border: 1px solid #DFE2E5; } /* Meta: Light Grey */

        .lywma-danbooru-layered-error {
            width: 100%;
            color: #ffd8d8;
            line-height: 1.45;
            font-size: 12px;
        }
        .lywma-danbooru-error-wrapper {
            position: relative;
        }
        .lywma-danbooru-error-merge-badge {
            position: absolute;
            top: 6px;
            right: 6px;
            padding: 2px 6px;
            border-radius: 999px;
            background: rgba(255, 107, 107, 0.18);
            border: 1px solid rgba(255, 107, 107, 0.5);
            color: #ffd8d8;
            font-size: 10px;
            font-weight: 700;
            z-index: 1;
        }
        .lywma-danbooru-layered-error-title {
            color: #ffb3b3;
            font-size: 13px;
            font-weight: 700;
            margin-bottom: 6px;
        }
        .lywma-danbooru-layered-error-summary {
            color: #ffffff;
            font-weight: 600;
            margin-bottom: 8px;
        }
        .lywma-danbooru-layered-error-section {
            margin-top: 8px;
        }
        .lywma-danbooru-layered-error-label {
            color: #ffb3b3;
            font-weight: 700;
            margin-bottom: 3px;
        }
        .lywma-danbooru-layered-error-list {
            margin: 0;
            padding-left: 16px;
        }
        .lywma-danbooru-layered-error-list li {
            margin: 2px 0;
        }
        .lywma-danbooru-layered-error-details {
            margin-top: 10px;
            padding: 6px 8px;
            border: 1px solid rgba(255, 107, 107, 0.45);
            border-radius: 6px;
            background: rgba(0, 0, 0, 0.22);
        }
        .lywma-danbooru-layered-error-details summary {
            cursor: pointer;
            color: #ffd0d0;
            font-weight: 600;
        }
        .lywma-danbooru-layered-error-details pre {
            margin: 8px 0 0;
            max-height: 180px;
            overflow: auto;
            white-space: pre-wrap;
            word-break: break-word;
            color: #f5f5f5;
            font-size: 11px;
        }
        .lywma-danbooru-layered-error-tip {
            margin-top: 8px;
            color: #ffe7a3;
            font-size: 11px;
        }
        
        /* 黑名单对话框样式 */
        .lywma-danbooru-blacklist-dialog * { box-sizing: border-box; }
        .lywma-danbooru-blacklist-dialog textarea:focus { outline: 2px solid #7B68EE; }
        .lywma-danbooru-blacklist-dialog button:hover { opacity: 0.9; }
        
        /* 语言切换按钮样式 */
        .lywma-danbooru-language-button {
            flex-grow: 0;
            width: auto;
            aspect-ratio: 1;
            padding: 5px;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background-color 0.2s, transform 0.2s;
        }
        .lywma-danbooru-language-button:hover {
            background-color: var(--comfy-menu-bg);
            transform: scale(1.1);
        }
        .lywma-danbooru-language-button .icon {
            width: 16px;
            height: 16px;
        }
        .lywma-danbooru-language-select-button {
            padding: 8px 16px;
            border: 2px solid var(--input-border-color);
            border-radius: 6px;
            background-color: var(--comfy-input-bg);
            color: var(--comfy-input-text);
            cursor: pointer;
            font-size: 14px;
            font-weight: normal;
            transition: all 0.2s ease;
        }
        .lywma-danbooru-language-select-button.active {
            border-color: #7B68EE;
            background-color: #7B68EE;
            color: white;
            font-weight: 600;
        }
        .lywma-danbooru-language-select-button:hover:not(.active) {
            border-color: #9a8ee8;
            background-color: rgba(123, 104, 238, 0.1);
        }
        /* 设置对话框样式 */
        .lywma-danbooru-settings-dialog * {
            box-sizing: border-box;
        }
        
        .lywma-danbooru-settings-dialog {
            /* backdrop-filter: blur(3px); */
            /* -webkit-backdrop-filter: blur(3px); */
        }
        
        .lywma-danbooru-settings-dialog-content {
            animation: fadeInScale 0.3s ease-out;
        }
        
        @keyframes fadeInScale {
            from {
                opacity: 0;
                transform: scale(0.9);
            }
            to {
                opacity: 1;
                transform: scale(1);
            }
        }
        
        .lywma-danbooru-settings-dialog-content h2 {
            padding: 0 10px 12px 10px !important;
        }

        .lywma-danbooru-settings-section {
            transition: all 0.2s ease;
            box-shadow: 0 1px 3px rgba(0,0,0,0.1);
            margin-bottom: 24px !important;
        }
        
        .lywma-danbooru-settings-section:hover {
            transform: translateY(-2px);
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
        }
        
        .lywma-danbooru-settings-dialog button:hover {
            opacity: 0.9;
            transform: translateY(-1px);
        }
        
        .lywma-danbooru-settings-dialog button:focus {
            outline: 2px solid #7B68EE;
            outline-offset: 2px;
        }
        
        .lywma-danbooru-settings-dialog textarea:focus {
            outline: 2px solid #7B68EE;
            outline-offset: 1px;
        }
        
        .lywma-danbooru-settings-sidebar {
            display: flex;
            flex-direction: column;
            gap: 5px;
            padding-right: 15px;
            border-right: 1px solid var(--input-border-color);
            flex-shrink: 0;
            width: 180px;
            box-sizing: border-box;
            overflow: visible;
        }

        .sidebar-button {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 12px 15px;
            border-radius: 8px;
            cursor: pointer;
            background-color: transparent;
            color: var(--comfy-input-text);
            text-align: left;
            font-size: 14px;
            font-weight: 500;
            transition: background-color 0.2s, color 0.2s;
            width: 100%;
            border: none;
            box-sizing: border-box;
            justify-content: flex-start;
        }

        .sidebar-button.active {
            background-color: rgba(123, 104, 238, 0.2) !important;
            color: #E0E0E0 !important;
            font-weight: 600 !important;
            border: none !important;
            outline: none !important;
        }

        .sidebar-button:hover {
            background-color: rgba(255, 255, 255, 0.1);
        }

        .sidebar-button-icon {
            display: flex;
            align-items: center;
            justify-content: center;
        }

        .sidebar-button svg {
            stroke-width: 2;
        }

        .sidebar-button:focus {
            outline: none;
        }

        /* 设置对话框滚动容器样式 */
        .lywma-danbooru-settings-scroll-container {
            scrollbar-width: thin;
            scrollbar-color: rgba(123, 104, 238, 0.6) transparent;
        }
        
        .lywma-danbooru-settings-scroll-container::-webkit-scrollbar {
            width: 8px;
        }
        
        .lywma-danbooru-settings-scroll-container::-webkit-scrollbar-track {
            background: transparent;
            border-radius: 4px;
        }
        
        .lywma-danbooru-settings-scroll-container::-webkit-scrollbar-thumb {
            background: rgba(123, 104, 238, 0.6);
            border-radius: 4px;
            transition: background 0.2s ease;
        }
        
        .lywma-danbooru-settings-scroll-container::-webkit-scrollbar-thumb:hover {
            background: rgba(123, 104, 238, 0.8);
        }
        
        .lywma-danbooru-settings-dialog button svg {
            flex-shrink: 0;
            transition: transform 0.2s ease;
        }

        /* Toast提示样式 */
        #lywma-danbooru-gallery-toast-container {
            position: fixed;
            top: 20px;
            right: 20px;
            z-index: 999999;
            display: flex;
            flex-direction: column;
            gap: 8px;
            align-items: flex-end;
        }
        .lywma-danbooru-toast {
            padding: 12px 20px;
            border-radius: 6px;
            color: white;
            font-size: 14px;
            font-weight: 500;
            max-width: 300px;
            word-wrap: break-word;
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
            opacity: 0;
            transform: translateX(100%);
            transition: opacity 0.3s ease-out, transform 0.3s ease-out;
        }
        .lywma-danbooru-toast.show {
            opacity: 1;
            transform: translateX(0);
        }

        .lywma-danbooru-toast-success {
            background-color: #28a745;
            border-left: 4px solid #1e7e34;
        }

        .lywma-danbooru-toast-error {
            background-color: #dc3545;
            border-left: 4px solid #bd2130;
        }

        .lywma-danbooru-toast-info {
            background-color: #17a2b8;
            border-left: 4px solid #117a8b;
        }

        @keyframes toastSlideIn {
            from {
                transform: translateX(100%);
                opacity: 0;
            }
            to {
                transform: translateX(0);
                opacity: 1;
            }
        }

        .lywma-danbooru-toast.fade-out {
            animation: toastFadeOut 0.3s ease-out forwards;
        }

        @keyframes toastFadeOut {
            from {
                transform: translateX(0);
                opacity: 1;
            }
            to {
                transform: translateX(100%);
                opacity: 0;
            }
        }

        /* C站卡片「查找模型」结果弹窗 */
        .lywma-danbooru-civ-res-overlay {
            position: fixed;
            inset: 0;
            z-index: 100000;
            background: rgba(0, 0, 0, 0.5);
            display: flex;
            align-items: center;
            justify-content: center;
        }
        .lywma-danbooru-civ-res-box {
            width: min(560px, 94vw);
            max-height: 74vh;
            display: flex;
            flex-direction: column;
            background: #2b2b2d;
            color: #ececec;
            border: 1px solid rgba(255, 255, 255, 0.12);
            border-radius: 12px;
            box-shadow: 0 18px 50px rgba(0, 0, 0, 0.6);
            font-size: 13px;
            overflow: hidden;
        }
        .lywma-danbooru-civ-res-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 12px 16px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            font-weight: 600;
            font-size: 14px;
        }
        .lywma-danbooru-civ-res-close {
            background: transparent;
            border: none;
            color: rgba(255, 255, 255, 0.7);
            font-size: 20px;
            line-height: 1;
            cursor: pointer;
            padding: 0 4px;
            border-radius: 6px;
        }
        .lywma-danbooru-civ-res-close:hover {
            color: #fff;
            background: rgba(255, 255, 255, 0.1);
        }
        .lywma-danbooru-civ-res-list {
            padding: 4px 14px 12px;
            overflow-y: auto;
        }
        .lywma-danbooru-civ-res-tip {
            padding: 14px 6px;
            color: rgba(255, 255, 255, 0.65);
        }
        /* 分类标题：基础模型 / LoRA 模型 / 其他资源 */
        .lywma-danbooru-civ-res-sec {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 12px 2px 4px;
            font-size: 11.5px;
            font-weight: 700;
            letter-spacing: 0.4px;
            color: rgba(255, 255, 255, 0.55);
        }
        .lywma-danbooru-civ-res-seccnt {
            padding: 0 6px;
            border-radius: 999px;
            background: rgba(255, 255, 255, 0.1);
            color: rgba(255, 255, 255, 0.6);
            font-size: 10.5px;
            font-weight: 600;
            line-height: 16px;
        }
        .lywma-danbooru-civ-res-item {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 8px 4px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.06);
        }
        .lywma-danbooru-civ-res-item:last-child {
            border-bottom: none;
        }
        .lywma-danbooru-civ-res-info {
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 2px;
        }
        .lywma-danbooru-civ-res-name {
            font-weight: 600;
            font-size: 13.5px;
            color: #eef2fb;
            word-break: break-all;
            text-decoration: underline;
            text-decoration-color: rgba(238, 242, 251, 0.45);
            text-underline-offset: 3px;
        }
        .lywma-danbooru-civ-res-sub {
            font-size: 11.5px;
            color: rgba(255, 255, 255, 0.55);
            word-break: break-all;
        }
        .lywma-danbooru-civ-res-state {
            flex: 0 0 auto;
            padding: 3px 9px;
            border-radius: 999px;
            font-size: 11px;
            white-space: nowrap;
        }
        .lywma-danbooru-civ-res-state.exists {
            background: rgba(56, 160, 90, 0.25);
            color: #7ee2a0;
        }
        .lywma-danbooru-civ-res-state.missing {
            background: rgba(160, 160, 160, 0.18);
            color: #b9b9b9;
        }
        .lywma-danbooru-civ-res-headbtns {
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .lywma-danbooru-civ-res-mabtn {
            padding: 3px 10px;
            border-radius: 999px;
            border: 1px solid rgba(108, 140, 255, 0.55);
            background: rgba(108, 140, 255, 0.16);
            color: #b9c8ff;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            white-space: nowrap;
        }
        .lywma-danbooru-civ-res-mabtn:hover {
            background: rgba(108, 140, 255, 0.32);
            color: #fff;
        }
        .lywma-danbooru-civ-res-mabtn.disabled,
        .lywma-danbooru-civ-res-mabtn:disabled {
            opacity: 0.45;
            cursor: not-allowed;
        }
        /* 右侧列用 grid 固定列宽：[操作位 58px] [类型胶囊 60px] [权重 28px]，列间隙 8px。
           这样基础模型行（CHECKPOINT 胶囊横跨 类型+权重 两列）和 LoRA 行（胶囊+权重框）的
           下载钮/已安装位置、类型胶囊左缘、权重框右缘全部上下对齐 */
        .lywma-danbooru-civ-res-ctrl {
            flex: 0 0 auto;
            display: grid;
            grid-template-columns: 58px 60px 28px;
            column-gap: 8px;
            align-items: center;
        }
        /* 下载中/失败重试时操作位内容变宽（进度条+取消 / 错误+重试），临时让操作位列自适应宽度 */
        .lywma-danbooru-civ-res-ctrl.lywma-danbooru-civ-res-ctrl-busy {
            grid-template-columns: auto 60px 28px;
        }
        .lywma-danbooru-civ-res-slot {
            display: flex;
            align-items: center;
            justify-content: flex-end;
            gap: 6px;
            min-width: 0;
        }
        /* 圆形下载按钮（参考 C站资源列表的蓝色圆钮） */
        .lywma-danbooru-civ-res-dlbtn {
            width: 26px;
            height: 26px;
            padding: 0;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            border: none;
            border-radius: 50%;
            background: #3f7ef7;
            color: #fff;
            cursor: pointer;
            flex: 0 0 auto;
        }
        .lywma-danbooru-civ-res-dlbtn:hover {
            background: #5b94ff;
        }
        /* 类型标签：参考用户 P 图比例——CHECKPOINT 胶囊保持宽（106px），LORA 胶囊加宽到 60px（原来约 46px），
           每行整体靠右对齐，权重框贴最右，视觉上与 CHECKPOINT 胶囊右缘对齐 */
        .lywma-danbooru-civ-res-type {
            flex: 0 0 auto;
            width: 60px;
            padding: 3px 0;
            box-sizing: border-box;
            text-align: center;
            border-radius: 6px;
            background: #2c4a75;
            color: #8fc2ff;
            font-size: 11px;
            font-weight: 700;
            letter-spacing: 0.3px;
            white-space: nowrap;
            text-transform: uppercase;
        }
        .lywma-danbooru-civ-res-type.ckpt {
            grid-column: 2 / span 2;
            justify-self: stretch;
            width: auto;
            font-size: 10.5px;
        }
        /* 权重方块（LoRA 行右侧，参考 C站 的权重框） */
        .lywma-danbooru-civ-res-weight {
            flex: 0 0 auto;
            width: 28px;
            padding: 3px 0;
            box-sizing: border-box;
            border-radius: 6px;
            background: #383a41;
            color: #e2e4ea;
            font-size: 12px;
            font-weight: 600;
            text-align: center;
            white-space: nowrap;
        }
        .lywma-danbooru-civ-res-btn {
            flex: 0 0 auto;
            padding: 3px 10px;
            border-radius: 7px;
            border: 1px solid #5c86d8;
            background: #35548f;
            color: #e6efff;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            white-space: nowrap;
        }
        .lywma-danbooru-civ-res-btn:hover {
            background: #4569ad;
            border-color: #7ea6f0;
        }
        .lywma-danbooru-civ-res-cancel {
            border-color: #6b4a4a;
            background: #4a2f2f;
            color: #ffd9d9;
        }
        .lywma-danbooru-civ-res-cancel:hover {
            background: #633d3d;
            border-color: #a86a6a;
        }
        .lywma-danbooru-civ-res-prog {
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .lywma-danbooru-civ-res-progtrack {
            width: 70px;
            height: 6px;
            border-radius: 3px;
            background: rgba(255, 255, 255, 0.12);
            overflow: hidden;
        }
        .lywma-danbooru-civ-res-progfill {
            width: 0%;
            height: 100%;
            border-radius: 3px;
            background: #6c8cff;
            transition: width 0.25s linear;
        }
        .lywma-danbooru-civ-res-progtxt {
            font-size: 11px;
            color: rgba(255, 255, 255, 0.65);
            white-space: nowrap;
            min-width: 48px;
        }
        `,
    parent: document.head,
});

$el("style", {
    textContent: `
    /* 编辑面板样式 */
    .lywma-danbooru-edit-panel-content {
        position: relative;
    }
    .lywma-danbooru-edit-panel-close-button {
        background: transparent;
        border: none;
        color: var(--comfy-input-text);
        cursor: pointer;
        padding: 5px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: background-color 0.2s, transform 0.2s;
    }
    .lywma-danbooru-edit-panel-close-button:hover {
        background-color: rgba(255, 255, 255, 0.15);
        transform: rotate(90deg);
    }
    /* Styles for the new copy and reset buttons */
    .lywma-danbooru-edit-panel-content button {
        transition: background-color 0.2s ease, color 0.2s ease, border-color 0.2s ease, transform 0.2s ease;
    }
    .lywma-danbooru-edit-panel-content button:hover {
        background-color: rgba(123, 104, 238, 0.2); /* 统一紫色悬浮效果，增强视觉强度 */
        border-color: #7B68EE;
        color: white; /* 悬浮时文字改为白色，提高对比度 */
        transform: translateY(-2px);
    }
    .lywma-danbooru-edit-panel-content button:active {
        background-color: rgba(123, 104, 238, 0.3); /* 点击时进一步加深 */
        transform: translateY(0);
    }
    .lywma-danbooru-edit-tags-container {
        scrollbar-width: thin;
        scrollbar-color: #555 #333;
    }
    .lywma-danbooru-edit-tags-container::-webkit-scrollbar {
        width: 6px;
    }
    .lywma-danbooru-edit-tags-container::-webkit-scrollbar-track {
        background: #333;
        border-radius: 3px;
    }
    .lywma-danbooru-edit-tags-container::-webkit-scrollbar-thumb {
        background: #555;
        border-radius: 3px;
    }
    .lywma-danbooru-edit-tags-container::-webkit-scrollbar-thumb:hover {
        background: #777;
    }
    `,
    parent: document.head
});

$el("style", {
    textContent: `
    .lywma-danbooru-tag-context-menu {
        /* Styles are set in JS, but we can add basics here */
    }
    .lywma-danbooru-context-menu-item {
        padding: 8px 12px;
        cursor: pointer;
        font-size: 14px;
        border-radius: 4px;
        transition: background-color 0.2s;
    }
    .lywma-danbooru-context-menu-item:hover {
        background-color: rgba(123, 104, 238, 0.3);
    }
    .lywma-danbooru-add-tag-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        border-radius: 50%;
        border: 1px dashed #888;
        color: #888;
        background-color: transparent;
        cursor: pointer;
        font-size: 16px;
        margin-left: 5px;
        transition: all 0.2s;
    }
    .lywma-danbooru-add-tag-button:hover {
        background-color: rgba(123, 104, 238, 0.3);
        color: white;
        border-style: solid;
        border-color: #7B68EE;
    }
    .lywma-danbooru-add-tag-input {
        background-color: var(--comfy-input-bg);
        border: 1px solid #7B68EE;
        color: var(--comfy-input-text);
        border-radius: 4px;
        padding: 2px 6px;
        font-size: 0.8em;
        margin-left: 5px;
        outline: none;
    }
    .lywma-danbooru-reset-tags-button {
        padding: 8px 15px;
        border: 1px solid #7B68EE;
        border-radius: 6px;
        background-color: transparent;
        color: #7B68EE;
        cursor: pointer;
        font-size: 14px;
        font-weight: 500;
        transition: all 0.2s ease;
        display: flex;
        align-items: center;
        gap: 8px;
    }
    .lywma-danbooru-reset-tags-button:hover {
        background-color: rgba(123, 104, 238, 0.2);
        border-color: #7B68EE;
        color: white;
        transform: translateY(-2px);
    }
    .lywma-danbooru-add-tag-container {
        position: relative;
        display: inline-block;
    }
    .lywma-danbooru-add-tag-input {
        background-color: var(--comfy-input-bg);
        border: 1px solid #7B68EE;
        color: var(--comfy-input-text);
        border-radius: 4px;
        padding: 2px 6px;
        font-size: 0.8em;
        outline: none;
        width: 120px;
    }
    /* These panels are now attached to body, so they need absolute positioning relative to viewport */
    .lywma-danbooru-add-tag-container .lywma-danbooru-suggestions-panel,
    .lywma-danbooru-add-tag-container .lywma-danbooru-chinese-suggestions-panel,
    .lywma-danbooru-suggestions-panel, /* Add rule for when it's a direct child of body */
    .lywma-danbooru-chinese-suggestions-panel {
        position: absolute; /* Changed from relative to absolute */
        z-index: 10003; /* Ensure it's on top of the edit panel */
        width: auto;
        min-width: 150px; /* Set a minimum width */
        max-width: 450px; /* Allow it to be wider */
        max-height: 300px;
        overflow-y: auto;
    }
    `,
    parent: document.head
});

$el("style", {
    textContent: `
    .lywma-danbooru-settings-section {
        padding: 16px;
        border: 1px solid var(--input-border-color);
        border-radius: 8px;
        background-color: var(--comfy-input-bg);
    }
    .lywma-danbooru-settings-dialog input[type="datetime-local"],
    .lywma-danbooru-settings-dialog input[type="number"] {
        background-color: var(--comfy-menu-bg);
        color: var(--comfy-input-text);
        border: 1px solid var(--input-border-color);
        border-radius: 4px;
        padding: 8px;
        user-select: none;
    }
    .lywma-danbooru-primary-button {
        padding: 10px 20px;
        border: 2px solid #7B68EE;
        border-radius: 6px;
        background-color: #7B68EE;
        color: white;
        cursor: pointer;
        font-size: 14px;
        font-weight: 600;
        transition: all 0.2s ease;
    }
    .lywma-danbooru-radio-group {
        display: flex;
        justify-content: center;
        align-items: center;
        gap: 20px;
        margin: 10px 0;
    }
    .lywma-danbooru-radio-button-wrapper {
        flex: 0 0 auto;
        min-width: 140px;
    }
    .lywma-danbooru-radio-label {
        padding: 12px 20px;
        cursor: pointer;
        transition: all 0.3s ease;
        background-color: var(--comfy-input-bg);
        color: var(--comfy-input-text);
        border: 2px solid var(--input-border-color);
        border-radius: 8px;
        text-align: center;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        font-weight: 500;
        box-shadow: 0 2px 4px rgba(0, 0, 0, 0.1);
        transform: translateY(0);
        position: relative;
        overflow: hidden;
    }
    .lywma-danbooru-radio-label:hover {
        background-color: rgba(123, 104, 238, 0.1);
        border-color: #7B68EE;
        color: #7B68EE;
        transform: translateY(-2px);
        box-shadow: 0 4px 12px rgba(123, 104, 238, 0.3);
    }
    .lywma-danbooru-settings-dialog .lywma-danbooru-radio-label.checked {
        background-color: transparent;
        color: white;
        border-color: #7B68EE;
        box-shadow: 0 4px 12px rgba(123, 104, 238, 0.4);
        transform: translateY(-1px);
        font-weight: 600;
    }
    .lywma-danbooru-settings-dialog .lywma-danbooru-radio-label.checked::before {
        content: "";
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background-color: #7B68EE;
        z-index: 0;
        transition: transform 0.4s ease;
        transform: scaleX(1);
        transform-origin: left;
    }
    .lywma-danbooru-radio-label::before {
        content: "";
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background-color: #7B68EE;
        z-index: 0;
        transition: transform 0.4s ease;
        transform: scaleX(0);
        transform-origin: right;
    }
    .lywma-danbooru-radio-label:hover::before {
        transform: scaleX(1);
        transform-origin: left;
    }
    .lywma-danbooru-settings-dialog .lywma-danbooru-radio-label.checked:hover::before {
        transform: scaleX(1);
    }
    .lywma-danbooru-settings-dialog .lywma-danbooru-radio-label.checked:hover {
        background-color: transparent;
        color: white;
        border-color: #9a8ee8;
        transform: translateY(-3px);
        box-shadow: 0 6px 16px rgba(123, 104, 238, 0.5);
    }
    .lywma-danbooru-settings-dialog .lywma-danbooru-radio-label.checked:hover::before {
        background-color: #9a8ee8;
    }
    .lywma-danbooru-radio-indicator {
        display: inline-block;
        width: 14px;
        height: 14px;
        border-radius: 50%;
        border: 2px solid #888;
        margin-right: 10px;
        transition: all 0.2s;
        flex-shrink: 0;
        z-index: 1;
        position: relative;
    }
    .lywma-danbooru-radio-label:hover .lywma-danbooru-radio-indicator {
        border-color: #7B68EE;
    }
    .lywma-danbooru-settings-dialog .lywma-danbooru-radio-label.checked .lywma-danbooru-radio-indicator {
        background-color: #7B68EE;
        border-color: #7B68EE;
        position: relative;
    }
    .lywma-danbooru-settings-dialog .lywma-danbooru-radio-label.checked .lywma-danbooru-radio-indicator::before {
        content: "";
        position: absolute;
        top: 50%;
        left: 50%;
        width: 8px;
        height: 8px;
        background-color: white;
        border-radius: 50%;
        transform: translate(-50%, -50%);
        z-index: 1;
    }
   .lywma-danbooru-input-row {
       display: flex;
       justify-content: space-between;
       align-items: center;
       width: 100%;
       padding: 8px;
       border-radius: 6px;
       transition: background-color 0.2s ease;
       cursor: pointer;
       user-select: none;
   }
   .lywma-danbooru-input-row:hover {
       background-color: rgba(255, 255, 255, 0.1);
   }
   .lywma-danbooru-input-row input {
       cursor: pointer;
   }
    .lywma-danbooru-dialog-button--secondary {
       padding: 8px 16px;
       border: 1px solid var(--input-border-color);
       border-radius: 6px;
       background-color: var(--comfy-input-bg);
       color: var(--comfy-input-text);
       cursor: pointer;
       transition: all 0.2s ease;
   }
   .lywma-danbooru-dialog-button--secondary:hover {
       background-color: var(--comfy-menu-bg);
       border-color: #999;
       transform: translateY(-2px);
       box-shadow: 0 2px 4px rgba(0,0,0,0.2);
   }

   .lywma-danbooru-dialog-button--primary {
       padding: 8px 16px;
       border: 1px solid #7B68EE;
       border-radius: 6px;
       background-color: #7B68EE;
       color: white;
       cursor: pointer;
       font-weight: 600;
       transition: all 0.2s ease;
   }
   .lywma-danbooru-dialog-button--primary:hover {
       background-color: #9a8ee8;
       border-color: #9a8ee8;
       transform: translateY(-2px);
       box-shadow: 0 4px 8px rgba(123, 104, 238, 0.3);
   }
    `,
    parent: document.head,
});


$el("style", {
    textContent: `
    /* "已编辑" 提示样式 */
    .lywma-danbooru-edited-indicator {
        position: absolute;
        top: 5px;
        left: 5px;
        background-color: rgba(123, 104, 238, 0.9); /* 紫色背景 */
        color: white;
        padding: 3px 8px;
        font-size: 10px;
        font-weight: bold;
        border-radius: 8px;
        z-index: 15;
        pointer-events: none;
        box-shadow: 0 1px 3px rgba(0,0,0,0.3);
        animation: fadeInDown 0.3s ease-out;
        border: 1px solid rgba(255, 255, 255, 0.2);
    }

    @keyframes fadeInDown {
        from {
            opacity: 0;
            transform: translateY(-10px);
        }
        to {
            opacity: 1;
            transform: translateY(0);
        }
    }
    `,
    parent: document.head
});


