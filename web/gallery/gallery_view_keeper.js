/**
 * Gallery View Keeper
 *
 * 画廊节点在工作流切换时会被 ComfyUI 销毁重建，导致重新请求列表并回到顶部。
 * 本扩展按节点稳定 key 记住滚动位置，并缓存列表响应，让切回来时回到原处。
 *
 * 列表响应的缓存与 fetch 拦截已统一收敛到 theme/sg_feed.js（两站共用一份），
 * 本文件只保留"视图（滚动位置）记忆与恢复"。
 */

import { installFetchCache, grantReuse } from "./theme/sg_feed.js";

installFetchCache();

/* ------------------------------------------------------------------ */
/* 队列数据清洗：部分工作流里节点的 properties.aux_id 存成了 null，      */
/* ComfyUI 新版校验要求 string，整张图就直接拒绝提交。这里在提交前把     */
/* null/undefined 的 aux_id 换成空串，别的字段一概不动。                 */
/* ------------------------------------------------------------------ */
(function sanitizePromptPayload() {
    if (window.__sgAuxIdFix || typeof window.fetch !== "function") return;
    window.__sgAuxIdFix = 1;
    const orig = window.fetch;
    window.fetch = function (input, init) {
        try {
            const url = typeof input === "string" ? input : (input && input.url) || "";
            const body = init && typeof init.body === "string" ? init.body : "";
            if (body && /\/prompt(\?|$)/.test(url) && body.charAt(0) === "{") {
                const payload = JSON.parse(body);
                let changed = false;
                const prompt = payload && payload.prompt;
                if (prompt && typeof prompt === "object") {
                    for (const id of Object.keys(prompt)) {
                        const props = prompt[id] && prompt[id].properties;
                        if (props && typeof props === "object" && "aux_id" in props) {
                            if (props.aux_id === null || props.aux_id === undefined) {
                                props.aux_id = "";
                                changed = true;
                            }
                        }
                    }
                }
                if (changed) {
                    return orig.call(this, input, Object.assign({}, init, { body: JSON.stringify(payload) }));
                }
            }
        } catch (e) { /* 解析失败就原样放行 */ }
        return orig.call(this, input, init);
    };
})();

const ADAPTERS = [
    {
        id: "civitai",
        root: ".civitai-cardholder",
        selected: ".civitai-card.selected",
    },
    {
        id: "danbooru",
        root: ".danbooru-image-grid",
        selected: null,
    },
];

/* ------------------------------------------------------------------ */
/* View (scroll) memory                                                */
/* ------------------------------------------------------------------ */

const LS_PREFIX = "gvk.view.";
const VIEW_TTL = 24 * 60 * 60 * 1000;
const viewMemory = new Map();          // key -> { scrollTop, savedAt }
const saveTimers = new Map();          // key -> timer

function idb() {
    return (typeof window !== "undefined") ? window.GalleryCache || null : null;
}



// 同步从 localStorage 预加载：刷新后立刻能拿到位置（不依赖异步 IDB）
(function preloadViews() {
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k || !k.startsWith(LS_PREFIX)) continue;
            const v = JSON.parse(localStorage.getItem(k));
            if (v && typeof v.scrollTop === "number" && Date.now() - (v.savedAt || 0) < VIEW_TTL) {
                viewMemory.set(k.slice(LS_PREFIX.length), v);
            }
        }
    } catch (e) { /* ignore */ }
})();

function saveView(key, scrollTop) {
    if (!key) return;
    const v = { scrollTop: Math.max(0, scrollTop), savedAt: Date.now() };
    viewMemory.set(key, v);
    // 防抖写盘，避免滚动时频繁写 localStorage 造成卡顿
    const prev = saveTimers.get(key);
    if (prev) clearTimeout(prev);
    saveTimers.set(key, setTimeout(() => {
        saveTimers.delete(key);
        try { localStorage.setItem(LS_PREFIX + key, JSON.stringify(v)); } catch (e) {}
        const store = idb();
        if (store && typeof store.setView === "function") store.setView(key, v);
    }, 250));
}

function owningNode(el) {
    const graph = window.app?.graph;
    const nodes = graph?._nodes || graph?.nodes || [];
    for (const node of nodes) {
        for (const widget of (node.widgets || [])) {
            const root = widget?.element;
            if (root && root !== el && root.contains && root.contains(el)) return node;
        }
    }
    return null;
}

function viewKey(el, adapter) {
    const node = owningNode(el);
    if (!node) return null;
    /* 优先 C站自带的稳定 unique_id（会随工作流序列化保存）。 */
    const uid = node.properties && node.properties.civitai_gallery_unique_id;
    if (uid) return `${adapter.id}|${node.type}|${uid}`;
    /* D站没有 unique_id。node.id 在同一工作流里是稳定的（重载仍是 "283" 等），
       用它做键即可；sg_history_uid 若工作流还没保存过会在 F5 后重新随机，
       拿它当 key 反而会让滚动记忆对不上，所以不用。跨工作流撞号导致的旧快照
       回放由 paintOverlay 的内容身份守卫（snapMatches）挡住。 */
    if (node.id !== undefined && node.id !== null) return `${adapter.id}|${node.type}|${node.id}`;
    let gen = "gvk-" + Math.random().toString(36).slice(2, 10);
    return `${adapter.id}|${node.type}|${gen}`;
}

function revealSelected(el, adapter) {
    if (!adapter.selected) return;
    const startedAt = Date.now();
    const tick = () => {
        if (!el.isConnected) return;
        const card = el.querySelector(adapter.selected);
        if (card) {
            const box = el.getBoundingClientRect();
            const rect = card.getBoundingClientRect();
            if (!(rect.top >= box.top - 2 && rect.bottom <= box.bottom + 2)) {
                if (rect.top < box.top) el.scrollTop += rect.top - box.top - 4;
                else el.scrollTop += Math.min(rect.bottom - box.bottom + 4, rect.top - box.top);
            }
            return;
        }
        if (Date.now() - startedAt < 15000) setTimeout(tick, 300);
    };
    setTimeout(tick, 300);
}

/* ------------------------------------------------------------------ */
/* 可见区快照：记录视口内每张图的 src 与相对位置，切回直接逐张贴出      */
/* ------------------------------------------------------------------ */
/* 为什么必须"盖住"：切回工作流后，网格会在 0/60/200/600/1500ms 多轮重排
   （等图片尺寸、等容器宽度收敛成多列）。这段期间真容器可见的话，就会看到
   D站缝隙里图片在动、C站从窄到宽"展开"。
   做法：在容器还 attached 时（滚动/定时）采集"可见区那些图的 src + 相对容器
   的位置"，连同 scrollTop、rect、底色按 key 存下来；切回先把真容器
   visibility:hidden，用这些图按"视口相对坐标"逐张贴一个固定覆盖层；
   等布局稳定 + 首屏图加载完，同一帧撤覆盖层 + 揭示。
   注意：这里刻意不用 cloneNode + translateY —— 实测那条路会把卡片裁到框外，
   覆盖层看着在 DOM 里却只见底色。逐图绝对定位没有坐标换算，所见即所得。 */
const SNAP_TTL = 3 * 60 * 1000;
const snapshots = new Map();      // key -> { tiles, scrollTop, rect, bg, savedAt }
const SNAP_NODE_SITES = { SuperCivitaiGalleryNode: "civitai", SuperGalleryNode: "danbooru" };

/* 记录画布最近是否在被拖动/缩放：拖动期间跳过视图快照的全量 getBoundingClientRect 扫描，
   避免几十毫秒一次的强制布局和画布每帧平移抢主线程。 */
(function trackCanvasBusy() {
    if (typeof window === "undefined" || window.__sgCanvasBusyTracked) return;
    window.__sgCanvasBusyTracked = 1;
    const mark = () => { window.__sgCanvasBusyUntil = performance.now() + 160; };
    for (const evt of ["pointerdown", "pointermove", "wheel", "touchmove"]) {
        window.addEventListener(evt, mark, { passive: true, capture: true });
    }
})();

function solidBg(el) {
    try {
        let n = el;
        for (let i = 0; i < 4 && n; i++, n = n.parentElement) {
            const c = getComputedStyle(n).backgroundColor;
            if (c && c !== "rgba(0, 0, 0, 0)" && c !== "transparent") return c;
        }
    } catch (e) { /* 忽略 */ }
    return "#2e2e2f";
}

/* 采集可见区图片（容器 attached 时调用）。坐标为"相对容器视口"的像素。 */
function captureTiles(el, key) {
    if (!el.isConnected) return;
    if (document.hidden || performance.now() < (window.__sgCanvasBusyUntil || 0)) return;
    let r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const tiles = [];
    const imgs = el.querySelectorAll("img:not(.sg-nsfw-blur-thumb):not(.civitai-nsfw-mosaic)");
    for (const img of imgs) {
        const src = img.currentSrc || img.src;
        if (!src || (!src.startsWith("blob:") && !/^https?:/i.test(src))) continue;
        const ir = img.getBoundingClientRect();
        if (ir.width < 4 || ir.height < 4) continue;
        /* 只留与容器视口相交的图 */
        if (ir.bottom <= r.top || ir.top >= r.bottom) continue;
        /* 圆角照抄该图当前渲染值：C站 8px、D站 10px，覆盖层若写死会
           在撤层瞬间看到圆角跳变。坐标不取整，避免撤层时卡片挪动零点几像素。 */
        let radius = "10px";
        try { radius = getComputedStyle(img).borderRadius || radius; } catch (e) { /* 忽略 */ }
        /* C站 NSFW 卡片：隐藏状态现在也是预生成的 5px 马赛克缩略图。
           覆盖层优先贴这张缩略图，避免切工作流时先清晰后马赛克。 */
        const civCard = img.closest(".civitai-card.civitai-card-nsfw");
        const civHolder = img.closest(".civitai-cardholder");
        const civConcealed = !!(civCard && civHolder
            && !civHolder.classList.contains("show-nsfw")
            && !civCard.matches(":hover"));
        if (civConcealed) {
            const thumb = civCard.querySelector("img.civitai-nsfw-mosaic");
            const thumbSrc = thumb && (thumb.currentSrc || thumb.src);
            if (thumbSrc) {
                tiles.push({
                    src: thumbSrc,
                    x: ir.left - r.left,
                    y: ir.top - r.top,
                    w: ir.width,
                    h: ir.height,
                    radius,
                    mosaic: true,
                    blur: false,
                });
                continue;
            }
            if (civCard.classList.contains("civitai-nsfw-fallback")) {
                tiles.push({
                    src,
                    x: ir.left - r.left,
                    y: ir.top - r.top,
                    w: ir.width,
                    h: ir.height,
                    radius,
                    mosaic: false,
                    blur: true,
                });
                continue;
            }
        }
        /* NSFW 模糊中的卡片：快照覆盖层也必须保持模糊，且按卡片内框裁切，
           否则切回工作流时先在覆盖层里露出清晰原图，几百毫秒后撤层才变模糊。 */
        const blurCard = img.closest(".danbooru-image-wrapper.sg-nsfw-blur-item");
        const galleryRoot = img.closest(".danbooru-gallery");
        const isBlurred = !!(blurCard && galleryRoot && !galleryRoot.classList.contains("sg-nsfw-blur-off"));
        if (isBlurred) {
            const cr = blurCard.getBoundingClientRect();
            if (cr.bottom <= r.top || cr.top >= r.bottom) continue;
            let bw = 3;
            try { bw = parseFloat(getComputedStyle(blurCard).borderTopWidth) || 0; } catch (e) { /* 忽略 */ }
            /* 模糊卡片现在显示的是预生成的 5px 马赛克缩略图。快照也直接贴这张缩略图，
               和真实卡片保持一致；只有极少数还没生成缩略图时才退回 CSS 模糊。 */
            const thumb = blurCard.querySelector("img.sg-nsfw-blur-thumb");
            const thumbSrc = thumb && (thumb.currentSrc || thumb.src);
            tiles.push({
                src: thumbSrc || src,
                x: cr.left - r.left + bw,
                y: cr.top - r.top + bw,
                w: Math.max(1, cr.width - bw * 2),
                h: Math.max(1, cr.height - bw * 2),
                radius: "10px",
                mosaic: !!thumbSrc,
                blur: !thumbSrc,
            });
            continue;
        }
        tiles.push({
            src,
            x: ir.left - r.left,
            y: ir.top - r.top,
            w: ir.width,
            h: ir.height,
            radius,
        });
    }
    /* 记录当前可见图片的「身份签名」：前几张图的 src（去掉 blob: 前缀差异）。
       覆盖层回放前会比对当前网格的首屏图身份，不一致就放弃回放——否则切工作流/
       换源/搜索后，节点 id 恰好相同，就会把上一次的旧图贴到第一张卡上，
       表现为「预加载时第一张闪一下别的图」。 */
    const identity = [];
    for (const img of imgs) {
        const src = img.currentSrc || img.src;
        if (!src) continue;
        /* blob: URL 每次刷新都重新生成，不能直接比；用其对应的稳定锚点：
           data-src / 代理 URL 参数里的原始 url。取不到就用 post-id 之类的卡片键。 */
        const card = img.closest(".danbooru-image-wrapper, .civitai-card") || img.parentElement;
        const stable = (card && (card.dataset.postId || card.dataset.id || card.dataset.versionId))
            || img.getAttribute("data-src") || "";
        identity.push(stable || src);
        if (identity.length >= 8) break;
    }
    snapshots.set(key, {
        tiles,
        identity,
        scrollTop: el.scrollTop,
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        bg: solidBg(el),
        savedAt: Date.now(),
    });
    while (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value);
}

/* 切走时最后一次落盘（滚动位置 + 若有几何就再采一次图）。 */
function takeSnapshot(el) {
    const key = el.getAttribute("data-gvk-key");
    if (!key) return;
    const st = el.scrollTop;
    const prev = viewMemory.get(key);
    if (st > 0 || !prev || prev.scrollTop <= 0) {
        try { localStorage.setItem(LS_PREFIX + key, JSON.stringify({ scrollTop: st, savedAt: Date.now() })); } catch (e) {}
        viewMemory.set(key, { scrollTop: st, savedAt: Date.now() });
    }
    /* 被摘除中几何可能已归零：优先用滚动时存的 __gvkRect 兜底 */
    if (!el.getBoundingClientRect().width && el.__gvkRect) {
        const snap = snapshots.get(key);
        if (snap) snap.scrollTop = st;
        return;
    }
    captureTiles(el, key);
}

let snapCssInjected = false;
function ensureSnapCss() {
    if (snapCssInjected || typeof document === "undefined") return;
    snapCssInjected = true;
    const s = document.createElement("style");
    s.id = "sg-snap-style";
    /* 克隆快照可能带着原容器/图片的 visibility:hidden、opacity:0（例如原容器
       当时正被 view keeper 隐藏、或图片还在 pending 态）。覆盖层是死的静态
       画面，必须强制全部可见，否则会出现"覆盖层在 DOM 里却白屏"。 */
    s.textContent = `
.sg-snap,.sg-snap *{visibility:visible !important;animation:none !important;transition:none !important;}
.sg-snap img{opacity:1 !important;}
.sg-snap .sg-img-pending{opacity:1 !important;}
/* 覆盖层显示期间，隐藏同节点里的"加载中/没结果/出错"状态栏——否则它插在
   网格上方把网格推下去，会露出一条空白（切回 C站时的可见缺陷）。 */
.sg-overlay-hidden .sg-statusbar{display:none !important;}
`;
    (document.head || document.documentElement).appendChild(s);
}

/* 当前网格前几张图的「身份签名」，口径与 captureTiles 里 identity 一致。 */
function currentIdentity(el) {
    const out = [];
    const imgs = el.querySelectorAll("img:not(.sg-nsfw-blur-thumb):not(.civitai-nsfw-mosaic)");
    for (const img of imgs) {
        const src = img.currentSrc || img.src;
        if (!src) continue;
        const card = img.closest(".danbooru-image-wrapper, .civitai-card") || img.parentElement;
        const stable = (card && (card.dataset.postId || card.dataset.id || card.dataset.versionId))
            || img.getAttribute("data-src") || "";
        out.push(stable || src);
        if (out.length >= 8) break;
    }
    return out;
}

/* 快照身份是否仍与当前网格一致：只要首屏图身份对不上，就说明是另一批内容
   （切了工作流 / 换源 / 搜索），此时绝不回放旧图覆盖层。 */
function snapMatches(el, snap) {
    if (!snap.identity || !snap.identity.length) return true;  // 老快照无签名字段，放行兼容
    const cur = currentIdentity(el);
    if (!cur.length) return true;  // 当前还没渲染出图，交给后续 layout 收敛判断
    const n = Math.min(snap.identity.length, cur.length);
    for (let i = 0; i < n; i++) if (snap.identity[i] !== cur[i]) return false;
    return true;
}

/* 给某个容器贴它自己的快照覆盖层。返回 true 表示贴上了。 */
function paintOverlay(el, key) {
    if (el.__gvkOverlay) return true;
    const snap = snapshots.get(key);
    if (!snap || !snap.tiles || !snap.tiles.length || Date.now() - snap.savedAt > SNAP_TTL) return false;
    if (!snapMatches(el, snap)) return false;  // 内容变了：不贴旧图，直接显示真容器
    ensureSnapCss();

    const box = document.createElement("div");
    box.className = "sg-snap";
    box.style.cssText =
        "position:fixed;overflow:hidden;pointer-events:none;z-index:40;border-radius:6px;background:" + snap.bg + ";";

    /* 每张图按"相对容器的像素坐标"直接绝对定位（tiles 采集时已是容器相对坐标，
       不随滚动偏移），和真容器可见区域一一对应，没有 translate 裁剪问题。 */
    for (const t of snap.tiles) {
        if (t.mosaic) {
            const tile = document.createElement("div");
            tile.style.cssText =
                `position:absolute;left:${t.x}px;top:${t.y}px;width:${t.w}px;height:${t.h}px;` +
                `overflow:hidden;border-radius:${t.radius || "10px"};`;
            const img = document.createElement("img");
            img.src = t.src;
            img.style.cssText =
                `position:absolute;left:0;top:0;width:100%;height:100%;object-fit:cover;` +
                `image-rendering:auto;border-radius:${t.radius || "10px"};` +
                `opacity:1 !important;visibility:visible !important;`;
            tile.appendChild(img);
            box.appendChild(tile);
            continue;
        }
        if (t.blur) {
            const tile = document.createElement("div");
            tile.style.cssText =
                `position:absolute;left:${t.x}px;top:${t.y}px;width:${t.w}px;height:${t.h}px;` +
                `overflow:hidden;border-radius:${t.radius || "10px"};`;
            const img = document.createElement("img");
            img.src = t.src;
            img.style.cssText =
                `position:absolute;left:0;top:0;width:100%;height:100%;object-fit:cover;` +
                `filter:blur(30px) brightness(0.72) saturate(0.82);transform:scale(1.18);` +
                `opacity:1 !important;visibility:visible !important;`;
            tile.appendChild(img);
            box.appendChild(tile);
            continue;
        }
        const img = document.createElement("img");
        img.src = t.src;
        img.style.cssText =
            `position:absolute;left:${t.x}px;top:${t.y}px;width:${t.w}px;height:${t.h}px;` +
            `object-fit:cover;border-radius:${t.radius || "10px"};opacity:1 !important;visibility:visible !important;`;
        box.appendChild(img);
    }
    document.body.appendChild(box);

    /* C站"加载中…"状态栏会在切回瞬间插到网格上方，把网格往下推、自己露一条空白。
       覆盖层是按"无状态栏时"的位置采集的，所以这里给"节点 DOM 根"挂一个类，用 CSS
       隐藏其内部所有 .sg-statusbar（包括覆盖层显示期间 syncStatus 才新插入的那条），
       撤覆盖层时再摘掉这个类。直接挂到 dom-widget 根最稳，不依赖状态栏此刻是否存在。 */
    const host = el.closest(".dom-widget") || el.parentElement || el;
    host.classList.add("sg-overlay-hidden");

    const place = (r) => {
        box.style.left = r.left + "px";
        box.style.top = r.top + "px";
        box.style.width = r.width + "px";
        box.style.height = r.height + "px";
    };
    place(snap.rect);

    const ov = { box, el, raf: 0, timer: 0, place, host, goneAt: 0 };
    el.__gvkOverlay = ov;
    /* 跟随：只读这一个元素的 rect，不做全文档扫描。
       元素一旦被摘除（切工作流会销毁重建画廊节点），这个 position:fixed 的
       覆盖层就不能再留在 body 上，否则会定格在原地变成"残影"。这里在检测到
       宿主持续失联后自撤。留一点宽限是有意的：画廊搭 DOM 时可能 remove+append
       同一个容器，那种同帧内的短暂失联 rAF 根本观察不到，不会被误撤。 */
    const follow = () => {
        if (el.__gvkOverlay !== ov) return;
        if (!el.isConnected) {
            if (!ov.goneAt) ov.goneAt = Date.now();
            else if (Date.now() - ov.goneAt > 200) { endOverlay(el); return; }
        } else {
            ov.goneAt = 0;
            const r = el.getBoundingClientRect();
            if (r.width && r.height) place(r);
        }
        ov.raf = requestAnimationFrame(follow);
    };
    ov.raf = requestAnimationFrame(follow);
    /* 硬兜底：4s 无论如何撤掉，绝不让覆盖层永久停留 */
    ov.timer = setTimeout(() => { if (el.__gvkOverlay === ov) endOverlay(el); }, 4000);
    return true;
}

/* 撤掉某容器自己的覆盖层 + 揭示它（同帧完成） */
function endOverlay(el) {
    const ov = el.__gvkOverlay;
    if (ov) {
        el.__gvkOverlay = null;
        if (ov.raf) { try { cancelAnimationFrame(ov.raf); } catch (e) {} }
        if (ov.timer) { try { clearTimeout(ov.timer); } catch (e) {} }
        try { ov.box.remove(); } catch (e) {}
        /* 恢复状态栏：摘掉 host 上的隐藏类 */
        try { if (ov.host) ov.host.classList.remove("sg-overlay-hidden"); } catch (e) {}
    }
    if (el.getAttribute("data-gvk-snap-hidden") === "1") {
        el.style.visibility = "";
        el.removeAttribute("data-gvk-snap-hidden");
    }
}

/* 真容器出现后：把它藏起来，等布局就绪再露出来（当前策略已改为不隐藏容器，
   覆盖层独立贴在上方；这两个函数保留供兜底路径使用，正常流程不调用）。 */

/* 布局是否已经"安定"，判定标准（避免看到 0/60/200/600/1500ms 多轮重排）：
   1) 首屏可见图片全部加载完（naturalWidth>0）；
   2) 首屏可见卡片的位置签名与上一次采样相同（连续稳定）。
   屏外图片还在加载无所谓——它们不影响首屏，也不会再挪动首屏卡片。 */
function visibleCardSig(el) {
    const r = el.getBoundingClientRect();
    const cards = [];
    for (const c of el.children) {
        const cr = c.getBoundingClientRect();
        if (cr.bottom < r.top || cr.top > r.bottom) continue;   // 视口外
        if (cr.width < 4) continue;
        cards.push(c);
        if (cards.length >= 10) break;
    }
    let sig = "";
    let imgsReady = true;
    for (const c of cards) {
        const cr = c.getBoundingClientRect();
        sig += Math.round(cr.left) + "," + Math.round(cr.top) + ";";
        const img = c.querySelector("img");
        if (img && !(img.complete && img.naturalWidth > 0)) imgsReady = false;
    }
    return { sig, imgsReady, count: cards.length };
}

function layoutSettled(el, prevSig) {
    const vs = visibleCardSig(el);
    /* 一张可见卡都没有：可能还没渲染，未安定 */
    if (!vs.count) return { ready: false, sig: undefined, imgsReady: false };
    const stable = prevSig !== undefined && prevSig === vs.sig;
    return { ready: stable && vs.imgsReady, sig: vs.sig, imgsReady: vs.imgsReady };
}

/**
 * 恢复位置 + 无缝揭示。
 *
 * 流程：
 *   1) 贴完整快照覆盖层（切回瞬间就看到旧画面），真容器 visibility:hidden；
 *   2) 短定时器把 scrollTop 瞬时顶到存档位置（无滚动动画）；
 *   3) 轮询布局签名：连续稳定且首屏图加载完 → 同一帧撤覆盖层 + 揭示容器。
 *   4) 硬兜底 2.5s：无论如何都揭示，绝不允许永久空白。
 * 用户主动滚动则立即放弃恢复并揭示。
 */
function startKeeping(el, adapter, knownKey) {
    if (!el.isConnected) return;
    /* key 必须由 arm() 传下来：画廊搭 DOM 时会把容器挪来挪去，等这里再
       用 owningNode() 重算，节点可能已经不在 widget 里 → 算成 null。
       用传入的 key，再退到 DOM 上已写的标记。 */
    const key = knownKey || el.getAttribute("data-gvk-key") || viewKey(el, adapter);
    if (key) el.setAttribute("data-gvk-key", key);

    let restoring = false;

    el.addEventListener("scroll", () => {
        if (!key) return;
        const r = el.getBoundingClientRect();
        if (r.width && r.height) el.__gvkRect = { left: r.left, top: r.top, width: r.width, height: r.height };
        if (restoring) return;   // 程序顶位期间的 scroll 事件不算用户操作
        /* 画廊重建（切走/筛选）时会先把内容清空，scrollTop 瞬间归零；
           这不是用户滚动，别用它覆盖真实位置。 */
        if (el.scrollTop === 0 && (viewMemory.get(key)?.scrollTop || 0) > 0) return;
        saveView(key, el.scrollTop);
        /* 滚动后节流刷新快照，保证切走时贴的是最新可见区 */
        if (!el.__gvkCapT) {
            el.__gvkCapT = setTimeout(() => { el.__gvkCapT = null; if (key) captureTiles(el, key); }, 350);
        }
    }, { passive: true });

    /* 定期采集，兜住"完全不滚动就切走"的情况 */
    if (key && !el.__gvkCapTimer) {
        el.__gvkCapTimer = setInterval(() => {
            if (!el.isConnected) { clearInterval(el.__gvkCapTimer); el.__gvkCapTimer = 0; return; }
            captureTiles(el, key);
        }, 1600);
    }

    const saved = key != null ? (viewMemory.get(key)?.scrollTop) : undefined;
    const hasSaved = saved != null && saved > 0;

    /* 关键改变：不再隐藏真容器。真容器从第一帧就可见（所以绝没有"等 1 秒才
       显示"的空白）；覆盖层只是贴在上面挡住 layoutAbs 那几轮重排（D站缝隙闪图、
       C站展开）。布局安定后撤掉覆盖层，露出真容器。覆盖层失败也不影响可见性。 */
    const covered = key ? paintOverlay(el, key) : false;
    /* 若 arm 阶段预先藏过状态栏，但这里没能贴出覆盖层，立即恢复（避免状态栏永久消失） */
    if (!covered && el.__gvkArmHiddenHost) {
        el.__gvkArmHiddenHost.classList.remove("sg-overlay-hidden");
        el.__gvkArmHiddenHost = null;
    }

    restoring = true;
    const startedAt = Date.now();
    let prevSig;
    let revealed = false;
    let stableHits = 0;
    let growMax = 0;
    let lastGrowAt = startedAt;
    /* 用户主动滚动（滚轮/触摸）→ 立刻放弃恢复并揭示，不抢滚动控制权 */
    const cancelRestore = () => {
        if (!restoring) return;
        restoring = false;
        revealed = true;
        endOverlay(el);
    };
    el.addEventListener("wheel", cancelRestore, { passive: true });
    el.addEventListener("touchstart", cancelRestore, { passive: true });
    const tick = () => {
        /* 元素已被摘除（切工作流）：覆盖层是 body 上的 fixed 元素，不会随宿主
           一起消失。这里必须同步撤层，否则定格的网格就是"残影"。 */
        if (!el.isConnected) { endOverlay(el); return; }
        if (revealed) return;
        /* 顶位：瞬时赋值，无滚动动画。每帧都顶到当前可达的最大位置，
           内容变高时自然继续往下追。
           刷新浏览器后没有内存快照（covered=false），以前这里会立刻收工，
           导致 saved 还不可达时恢复直接失效、停在最上层 —— 现在统一按
           「存档位置是否已可达」判定收工，内容没加载够就贴底让画廊自己续拉。 */
        let savedReached = !hasSaved;
        if (hasSaved) {
            const max = el.scrollHeight - el.clientHeight;
            if (max > 2) {
                const desired = Math.min(saved, max);
                if (el.scrollTop !== desired) el.scrollTop = desired;
                if (max > growMax + 2) { growMax = max; lastGrowAt = Date.now(); }
            }
            savedReached = max >= saved - 2;
        }
        /* 内容身份校验：覆盖层贴出时网格可能还是空的，等真网格渲染出图后，
           一旦发现首屏图身份和快照对不上（切了工作流 / 换源 / 搜索），
           立刻撤掉旧图覆盖层——否则第一张会闪一下上一次的旧图。 */
        if (covered && el.__gvkOverlay) {
            const snapNow = snapshots.get(key);
            if (snapNow && !snapMatches(el, snapNow) && currentIdentity(el).length) {
                endOverlay(el);
                revealed = true;
                restoring = false;
                return;
            }
        }
        const st = layoutSettled(el, prevSig);
        if (st.sig !== undefined && st.sig === prevSig && st.imgsReady) stableHits++;
        else stableHits = 0;
        prevSig = st.sig;
        const elapsed = Date.now() - startedAt;
        /* 覆盖层：至少 300ms（越过 layoutAbs 前几轮重排）+ 连续 3 次位置稳定且
           首屏图就绪，才撤。布局没安定就硬撤会看到卡片挪动/圆角跳变，所以
           兜底放宽到 2.4s（真容器本来就可见，撤晚只是覆盖层多留一会儿）。
           没覆盖层则布局条件立即满足。 */
        const settleOK = stableHits >= 3 && elapsed >= 300;
        const layoutOK = !covered || settleOK || elapsed > 2400;
        /* 恢复条件：存档位置已可达；或内容 6s 不再变高（已到底/接口结束）；
           或硬兜底 20s 无论如何收工，绝不死循环。 */
        const stalled = savedReached || (growMax === 0 ? elapsed > 6000 : Date.now() - lastGrowAt > 6000);
        const restoreOK = !hasSaved || savedReached || elapsed > 20000 || (covered && elapsed > 2400 && stalled);
        if (layoutOK && restoreOK) {
            revealed = true;
            restoring = false;
            if (hasSaved) {
                const max = el.scrollHeight - el.clientHeight;
                if (max > 2) saveView(key, Math.min(Math.max(el.scrollTop, 0), saved));
            }
            endOverlay(el);   // 撤覆盖层（真容器一直在，无空白）
            return;
        }
        setTimeout(tick, 40);
    };
    tick();
    if (!covered && !hasSaved) revealSelected(el, adapter);
}

/* 记录容器当前位置。切走时容器已被摘除、getBoundingClientRect 归零，
   所以必须在还 attached 时记下；否则没滚动过就没 __gvkRect → 没快照。 */
function recordRect(el) {
    if (!el.isConnected) return;
    const r = el.getBoundingClientRect();
    if (r.width && r.height) {
        el.__gvkRect = { left: r.left, top: r.top, width: r.width, height: r.height };
    }
}

function arm(el, adapter) {
    if (el.__gvkArmed) return;
    el.__gvkArmed = true;
    grantReuse();
    const key = viewKey(el, adapter);
    if (key) el.setAttribute("data-gvk-key", key);
    /* 立即 + 间隔记录 rect，保证切走时一定有几何可用 */
    recordRect(el);
    /* 若有可用快照，容器一出现就先藏掉"加载中"状态栏，避免覆盖层贴上之前
       那~100ms 里状态栏露一条空白。若无快照则不藏（那是真实加载状态，该显示）。 */
    if (key) {
        const snap = snapshots.get(key);
        if (snap && snap.tiles && snap.tiles.length && Date.now() - snap.savedAt <= SNAP_TTL) {
            ensureSnapCss();   // 先注入样式（含 .sg-overlay-hidden 隐藏状态栏规则），否则类先加、样式后到会闪一条
            const host = el.closest(".dom-widget") || el.parentElement || el;
            host.classList.add("sg-overlay-hidden");
            el.__gvkArmHiddenHost = host;
        }
    }
    if (!el.__gvkRectTimer) {
        el.__gvkRectTimer = setInterval(() => {
            if (!el.isConnected) { clearInterval(el.__gvkRectTimer); el.__gvkRectTimer = 0; return; }
            recordRect(el);
        }, 600);
    }
    setTimeout(() => startKeeping(el, adapter, key), 0);
}

function scan(root) {
    if (!root || root.nodeType !== 1) return;
    for (const adapter of ADAPTERS) {
        if (root.matches?.(adapter.root)) { arm(root, adapter); continue; }
        if (root.closest?.(adapter.root)) continue;
        root.querySelectorAll?.(adapter.root).forEach((el) => arm(el, adapter));
    }
}

/* 容器出现时由 arm()/startKeeping() 统一处理覆盖层，不再需要 nodeCreated 扩展。 */

if (document.body) scan(document.body);
else document.addEventListener("DOMContentLoaded", () => scan(document.body), { once: true });

new MutationObserver((records) => {
    for (const record of records) {
        for (const node of record.addedNodes) scan(node);
        for (const node of record.removedNodes) {
            if (!node || node.nodeType !== 1) continue;

            for (const adapter of ADAPTERS) {
                if (node.matches?.(adapter.root)) {
                    /* 同步撤掉 body 上的 fixed 覆盖层，避免切工作流留下残影。
                       若只是同帧内 remove+append 的临时挪动（此时已重新 connected），
                       就不撤，交给 follow() 的失联计时兜底。 */
                    if (!node.isConnected) endOverlay(node);
                    takeSnapshot(node);
                    continue;
                }
                node.querySelectorAll?.(adapter.root).forEach((el) => {
                    if (!el.isConnected) endOverlay(el);
                    takeSnapshot(el);
                });
            }

        }
    }
}).observe(document.body || document.documentElement, { childList: true, subtree: true });
