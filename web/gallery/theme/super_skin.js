import { maSpace, cleanGalleryValue } from "./sg_state.js";
import { app } from "/scripts/app.js";

/* ===== 参数兜底 =====
   画廊下拉的中文文案有时被直接当成查询参数发出去（sort=最多反应），
   Civitai 只认英文枚举，会 400 → 节点里显示 500。这里在请求发出前翻译回来。 */
const SG_PARAM_MAP = {
  sort: {
    '最多反应': 'Most Reactions', '最多收藏': 'Most Collected', '最多评论': 'Most Comments',
    '最多下载': 'Most Downloaded', '最新': 'Newest', '最旧': 'Oldest', '随机': 'Random',
  },
  period: {
    '今天': 'Day', '一天': 'Day', '一周': 'Week', '近一周': 'Week',
    '一月': 'Month', '最近一月': 'Month', '近一月': 'Month',
    '一年': 'Year', '所有时间': 'AllTime', '全部时间': 'AllTime',
  },
  nsfw: { '安全': 'None', '软色情': 'Soft', '无限制': 'X', '色情': 'Explicit' },
};
(function patchGalleryFetch() {
  if (maSpace.__lywSGFetchPatched) return;
  maSpace.__lywSGFetchPatched = true;
  const orig = maSpace.fetch;
  maSpace.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url);
      if (url && url.includes('/malora_civitai/images')) {
        const u = new URL(url, location.origin);
        let dirty = false;
        for (const [k, map] of Object.entries(SG_PARAM_MAP)) {
          const v = u.searchParams.get(k);
          if (v && map[v]) { u.searchParams.set(k, map[v]); dirty = true; }
        }
        // Civitai 的 username 只允许字母/数字/下划线，带点、空格、中文都会 400 → 前端这里先洗一遍
        if (u.searchParams.has('username')) {
          const raw = u.searchParams.get('username') || '';
          const clean = raw.trim().replace(/[^A-Za-z0-9_]/g, '');
          if (clean !== raw) {
            if (clean) u.searchParams.set('username', clean);
            else u.searchParams.delete('username');
            dirty = true;
          }
        }
        if (dirty) {
          const next = u.pathname + '?' + u.searchParams.toString();
          return orig.call(this, next, init);
        }
      }
    } catch (e) { /* 兜底失败就原样发 */ }
    return orig.call(this, input, init);
  };
})();

/**
 * lyw Super Gallery — 主题基座
 *
 * 这里只剩两件与「面板长什么样」无关的事：
 *   1. 两个画廊的根容器永远透明，露出节点画布本色（首帧就不闪底色）；
 *   2. 节点底色统一成 #2E2E2F。
 *
 * 面板的结构与样式已经搬到 js/theme/sg_ui.js —— 那边才是唯一的视觉来源。
 */
(function () {
  if (maSpace.__lywSGBase) return;
  maSpace.__lywSGBase = true;

  const CSS = `
  .lywma-civitai-gallery-container-wrapper,
  .lywma-danbooru-gallery{
    background:transparent !important;
    background-image:none !important;
    border:0 !important;
    border-radius:0 !important;
    box-shadow:none !important;
    color:#fff;
    font-family:"SF Pro Text","Segoe UI Variable Text","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif;
  }
  /* 上游把加载态铺成 #222 / --comfy-menu-secondary-bg 的层，统一透明 */
  .lywma-civitai-gallery-container-wrapper{
    --comfy-menu-secondary-bg:transparent;
    --comfy-menu-bg:transparent;
  }
  `;

  function ensureBaseStyle() {
    if (document.getElementById('sg-base-style')) return;
    const s = document.createElement('style');
    s.id = 'sg-base-style';
    s.textContent = CSS;
    (document.head || document.body).appendChild(s);
  }
  ensureBaseStyle();
})();

/* ===== 节点底色 =====
   ComfyUI 节点背景由画布绘制，CSS 改不到，只能改 node.bgcolor。
   新建和载入存档都重刷一遍，保证两个画廊都是同一块深灰。 */
const SG_NODE_TYPES = new Set(["SuperCivitaiGalleryNode", "SuperGalleryNode"]);
const SG_NODE_BG = "#2e2e2f";
const SG_NODE_TITLE = "#3a3a3b";

/* ===== 标题栏 GitHub 图标 =====
   固定放在节点标题栏右上角，所有站源共用，不随站源切换变化。 */
const SG_REPO_URL = "https://github.com/shengdaklp99/ComfyUI-lyw-MA-Loader";
function sgAddRepoTitleButton(node) {
  if (!node || typeof node.addTitleButton !== "function") return;
  try {
    const buttons = Array.isArray(node.title_buttons) ? node.title_buttons : [];
    // 合并进 MA-Loader 后 ma_power_lora.js 也会给该节点加 GitHub 按钮，任一已存在就不再重复添加
    if (buttons.some((b) => b && (b.name === "sg_github" || b.name === "mpl_github"))) return;
    const btn = node.addTitleButton({
      name: "sg_github",
      text: String.fromCodePoint(0xe9b5), // PrimeIcons pi-github
      fontSize: 17,
      height: 20,
      fgColor: "#dbe7f0",
      xOffset: -10, // 往左移一点，避免贴着节点右上圆角
    });
    let githubHover = false;
    if (btn && typeof btn.draw === "function") {
      // 与其他标题栏图标统一：默认冷白灰，悬停纯白。
      const origDraw = btn.draw.bind(btn);
      btn.draw = function (ctx, x, y) {
        if (!this.visible) return;
        const prevFill = ctx.fillStyle;
        ctx.fillStyle = githubHover ? "#ffffff" : "#dbe7f0";
        origDraw(ctx, x, y);
        ctx.fillStyle = prevFill;
      };
      const prevMove = node.onMouseMove, prevLeave = node.onMouseLeave;
      node.onMouseMove = function (e, pos, canvas) {
        const r = prevMove?.apply(this, arguments), el = canvas?.canvas;
        const inside = !!(el && !this.flags?.collapsed && pos && btn.isPointInside?.(pos[0], pos[1]));
        if (inside !== githubHover) {
          githubHover = inside;
          node.setDirtyCanvas?.(true, true);
        }
        return r;
      };
      node.onMouseLeave = function () {
        if (githubHover) {
          githubHover = false;
          node.setDirtyCanvas?.(true, true);
        }
        return prevLeave?.apply(this, arguments);
      };
    }
    const origTitleButtonClick = node.onTitleButtonClick;
    node.onTitleButtonClick = function (button) {
      if (button && button.name === "sg_github") {
        window.open(SG_REPO_URL, "_blank", "noopener,noreferrer");
        return;
      }
      return origTitleButtonClick ? origTitleButtonClick.apply(this, arguments) : undefined;
    };
  } catch (e) { /* 标题栏接口不可用时忽略 */ }
}

/* 创建节点时 ComfyUI 会先套一层模板配色，所以不能只改一次：
   立刻改、下一帧再改、稍后再兜一次，才不会被模板配色盖回去。 */
function paintNodeBg(node) {
  if (!node) return;
  const cls = node.comfyClass || node.type;
  if (!SG_NODE_TYPES.has(cls)) return;
  let changed = false;
  if (node.bgcolor !== SG_NODE_BG) { node.bgcolor = SG_NODE_BG; changed = true; }
  if (node.color !== SG_NODE_TITLE) { node.color = SG_NODE_TITLE; changed = true; }
  if (changed) node.setDirtyCanvas?.(true, false);
}
function paintNodeBgSoon(node) {
  paintNodeBg(node);
  requestAnimationFrame(() => paintNodeBg(node));
  setTimeout(() => paintNodeBg(node), 120);
  setTimeout(() => paintNodeBg(node), 600);
}
/* 画廊的 DOM widget 不能被缩放隐藏：ComfyUI 默认在缩小到一定程度后
   把 node.widgets[i].options.hideOnZoom 的 widget 收起（C 站上游就是 true），
   结果缩到 62% 面板整块消失，而 D 站（false）照常显示。
   统一压成 false，并在建节点的几个时间点各刷一次（widget 是后加的）。 */
function keepDomWidgetsVisible(node) {
  if (!node) return;
  for (const w of (node.widgets || [])) {
    if (!w) continue;
    if (!w.options) w.options = {};
    if (w.options.hideOnZoom !== false) w.options.hideOnZoom = false;
  }
}
function keepDomWidgetsVisibleSoon(node) {
  keepDomWidgetsVisible(node);
  requestAnimationFrame(() => keepDomWidgetsVisible(node));
  setTimeout(() => keepDomWidgetsVisible(node), 120);
  setTimeout(() => keepDomWidgetsVisible(node), 600);
}

app.registerExtension({
  name: "LYW.MA.SuperGallery.SkinColors",
  nodeCreated(node) {
    paintNodeBgSoon(node);
    const cls = node && (node.comfyClass || node.type);
    if (SG_NODE_TYPES.has(cls)) {
      sgAddRepoTitleButton(node);
      keepDomWidgetsVisibleSoon(node);
      /* Manager 的 nodeCreated 可能排在我们之后，等它写完再清一次 */
      dropNullAuxId(node);
      setTimeout(() => dropNullAuxId(node), 0);
      setTimeout(() => dropNullAuxId(node), 300);
    }
  },
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (!SG_NODE_TYPES.has(nodeData.name)) return;
    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      sgAddRepoTitleButton(this);
      return onNodeCreated?.apply(this, arguments);
    };
    const onConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = onConfigure?.apply(this, arguments);
      paintNodeBgSoon(this);
      dropNullAuxId(this);
      return r;
    };
    /* ComfyUI-Manager 会给自定义节点写 properties.aux_id（本插件不在注册表里 → null），
       0.46 的服务端校验要求 string，一张图就整单被拒。存盘/复制前直接不写这个字段。 */
    const onSerialize = nodeType.prototype.onSerialize;
    nodeType.prototype.onSerialize = function (o) {
      dropNullAuxId(this);
      if (o && o.properties && "aux_id" in o.properties && o.properties.aux_id == null) {
        delete o.properties.aux_id;
      }
      const result = onSerialize?.apply(this, arguments);
      if (o?.properties) {
        const p = cleanGalleryValue(o.properties);
        if (p.aux_id == null) delete p.aux_id;
        o.properties = p;
      }
      return result;
    };
  },
});

function dropNullAuxId(node) {
  const props = node && node.properties;
  if (props && "aux_id" in props && (props.aux_id === null || props.aux_id === undefined)) {
    delete props.aux_id;
  }
}
