import { galleryTranslateText as maDialogText } from "../global/gallery_i18n.js";
const alert = msg => window.alert(maDialogText(String(msg)));
import { maSpace, maFetch, maStore } from "../theme/sg_state.js";
import "../theme/super_skin.js";
import { installGalleryI18n } from "../global/gallery_i18n.js";
import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
// 画布缩到很小（<22%）时整块面板不渲染，与 D 站共用同一套逻辑
import { installZoomHide } from "../global/zoom_hide.js";
installGalleryI18n();
installZoomHide();
/* 卡片按钮图标：统一换成圆润的白色线性 SVG（currentColor 继承按钮的 #fff）。
   三个常量集中放在这里，便于以后整体替换（图片卡、视频卡共用）。 */
// M1K2 · 画廊内容过滤。分享版不附被屏蔽的提示词原文。
// 规则仅含原长度、候选索引和 SHA-256。正负提示词都按原来的小写子串规则检查。
// 全程同步、本地执行。原有 HTTP 局域网客户端也能工作，不提交用户提示词。
const maGalleryBlocks = [
    [
        9,
        551,
        "473466a5d1390ec1ce9c78d74d9e9b1c8e22bdae6dfc25d2587eb221296da184"
    ],
    [
        7,
        3077,
        "daff83a772d898879e4ae8fe8a2a213ea91b67c826f4a9806a46d82b5eb53cfb"
    ],
    [
        6,
        173,
        "757231adbb2649ea3fc0891a1bc0be3a14932cbf12a2d7e8184ec2f94ebe42d7"
    ],
    [
        45,
        2019,
        "1d77a61f4b1357171fb295eb5a51ca771bf1b83078c871c241cf476a50f10bc0"
    ],
    [
        110,
        2681,
        "f9b28c662239c966f9d0a3aca1132a37f709f0a0956770ebecf46fd33b5b3944"
    ]
].map(([length, bucket, digest]) => {
    let drop = 1;
    for (let i = 0; i < length; i++) drop = Math.imul(drop, 131);
    return {length, bucket, digest, drop};
});

const maGalleryK = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
]);

// 规则均为短 ASCII 串。只对初筛候选计算完整摘要，非 ASCII 窗口不可能命中。
function maGalleryDigest(text) {
    const size = text.length;
    const bytes = new Uint8Array(Math.ceil((size + 9) / 64) * 64);
    for (let i = 0; i < size; i++) {
        const code = text.charCodeAt(i);
        if (code > 127) return null;
        bytes[i] = code;
    }
    bytes[size] = 128;
    const view = new DataView(bytes.buffer);
    view.setUint32(bytes.length - 4, size * 8);
    const h = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
                               0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
    const w = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let offset = 0; offset < bytes.length; offset += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + 4*i);
        for (let i = 16; i < 64; i++) {
            const x = w[i-15], y = w[i-2];
            const s0 = rotr(x,7) ^ rotr(x,18) ^ (x >>> 3);
            const s1 = rotr(y,17) ^ rotr(y,19) ^ (y >>> 10);
            w[i] = w[i-16] + s0 + w[i-7] + s1;
        }
        let [a,b,c,d,e,f,g,t] = h;
        for (let i = 0; i < 64; i++) {
            const u = t + (rotr(e,6) ^ rotr(e,11) ^ rotr(e,25)) + ((e & f) ^ (~e & g)) + maGalleryK[i] + w[i];
            const v = (rotr(a,2) ^ rotr(a,13) ^ rotr(a,22)) + ((a & b) ^ (b & c) ^ (a & c));
            t=g; g=f; f=e; e=(d+u)>>>0;
            d=c; c=b; b=a; a=(u+v)>>>0;
        }
        h[0]+=a; h[1]+=b; h[2]+=c; h[3]+=d;
        h[4]+=e; h[5]+=f; h[6]+=g; h[7]+=t;
    }
    return Array.from(h, n => n.toString(16).padStart(8, '0')).join('');
}

function maGalleryBlocked(text) {
    for (const {length, bucket, digest, drop} of maGalleryBlocks) {
        if (text.length < length) continue;
        let h = 0;
        for (let i = 0; i < text.length; i++) {
            h = (Math.imul(h, 131) + text.charCodeAt(i)) | 0;
            if (i >= length) h = (h - Math.imul(text.charCodeAt(i-length), drop)) | 0;
            if (i+1 < length || (h & 4095) !== bucket) continue;
            if (maGalleryDigest(text.slice(i+1-length, i+1)) === digest) return true;
        }
    }
    return false;
}


const GEM_ICON = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M4.6 3.2h6.8l2.3 3.1L8 13.2 2.3 6.3z"/><path d="M2.3 6.3h11.4M4.6 3.2 6 6.3 8 13.2 10 6.3 11.4 3.2"/></svg>';
const LINK_ICON = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="5" width="7.4" height="6" rx="3"/><rect x="6.4" y="5" width="7.4" height="6" rx="3"/></svg>';
/* 工作流按钮图标：图2的节点连接样式（三个圆角方块用曲线相连，白色圆润描边）。 */
const GIFT_ICON = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.6" width="4.2" height="4.2" rx="1.4"/><rect x="9.8" y="2.6" width="4.2" height="4.2" rx="1.4"/><rect x="9.8" y="9.4" width="4.2" height="4.2" rx="1.4"/><path d="M6.2 4.7h3.6"/><path d="M4.1 6.8v3.1c0 1.2 1 2.2 2.2 2.2h5.5"/></svg>';
const WORKFLOW_ICON = GIFT_ICON;
let activeResourceDownloads = {};
/* 弹窗是全页面共用的（每个画廊节点建节点时都会确保它存在），上面的按钮只能绑定一次。
   以前每建一个画廊节点就再绑一次：点「下载」会同时发起两三个下载任务，把同一个文件写坏。 */
let modalHandlersBound = false;
let pendingDownloadAfterKey = null;   // 因为没填 Key 而没下成的任务，保存 Key 后自动重试
let isPromptEditorPinned = false;
if (typeof maSpace.checkOnLayout === "undefined") {
  maSpace.checkOnLayout = false;
}
const githubPath = new Path2D(
  "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297 24 5.67 18.627.297 12 .297z",
);
function addGitHubIcon(nodeClass, repoUrl) {
  const origOnDrawForeground = nodeClass.prototype.onDrawForeground;
  nodeClass.prototype.onDrawForeground = function (drawCtx) {
    origOnDrawForeground?.apply(this, arguments);
    if (this.flags.collapsed) {
      return;
    }
    const iconSize = 18;
    const iconMargin = 10;
    const iconX = this.size[0] - iconSize - iconMargin;
    const iconY =
      (LiteGraph.NODE_TITLE_HEIGHT - iconSize) / 2 - LiteGraph.NODE_TITLE_HEIGHT;
    this.githubIconRect = [iconX, iconY, iconSize, iconSize];
    drawCtx.save();
    drawCtx.translate(iconX, iconY);
    drawCtx.scale(iconSize / 24, iconSize / 24);
    drawCtx.fillStyle =
      this.mouseOver && this.mouseOver_github_icon ? "#FFFFFF" : "#888888";
    drawCtx.fill(githubPath);
    drawCtx.restore();
  };
  const origOnMouseDown = nodeClass.prototype.onMouseDown;
  nodeClass.prototype.onMouseDown = function (mouseEvt, mousePos, mouseCanvas) {
    if (this.flags.collapsed) {
      return origOnMouseDown?.apply(this, arguments);
    }
    if (this.githubIconRect && mousePos[1] < LiteGraph.NODE_TITLE_HEIGHT) {
      const [iconLeft, iconTop, iconW, iconH] = this.githubIconRect;
      if (
        mousePos[0] > iconLeft &&
        mousePos[0] < iconLeft + iconW &&
        mousePos[1] > iconTop &&
        mousePos[1] < iconTop + iconH
      ) {
        window.open(repoUrl, "_blank");
        return true;
      }
    }
    return origOnMouseDown?.apply(this, arguments);
  };
  const origOnMouseMove = nodeClass.prototype.onMouseMove;
  nodeClass.prototype.onMouseMove = function (moveEvt, movePos, moveCanvas) {
    if (this.flags.collapsed) {
      return origOnMouseMove?.apply(this, arguments);
    }
    if (this.githubIconRect && movePos[1] < LiteGraph.NODE_TITLE_HEIGHT) {
      const [hoverLeft, hoverTop, hoverW, hoverH] = this.githubIconRect;
      const hoveringIcon =
        movePos[0] > hoverLeft &&
        movePos[0] < hoverLeft + hoverW &&
        movePos[1] > hoverTop &&
        movePos[1] < hoverTop + hoverH;
      if (this.mouseOver_github_icon !== hoveringIcon) {
        this.mouseOver_github_icon = hoveringIcon;
        this.setDirtyCanvas(true, false);
      }
    } else if (this.mouseOver_github_icon) {
      this.mouseOver_github_icon = false;
      this.setDirtyCanvas(true, false);
    }
    return origOnMouseMove?.apply(this, arguments);
  };
  const origOnMouseLeave = nodeClass.prototype.onMouseLeave;
  nodeClass.prototype.onMouseLeave = function (leaveIconEvt) {
    if (this.mouseOver_github_icon) {
      this.mouseOver_github_icon = false;
      this.setDirtyCanvas(true, false);
    }
    return origOnMouseLeave?.apply(this, arguments);
  };
}
function setupGlobalUI() {
  if (!document.getElementById("lywma-global-civitai-lightbox")) {
    const lightboxId = "lywma-global-civitai-lightbox";
    const lightboxHtml =
      '\n            <div id="' +
      lightboxId +
      '" class="lightbox-overlay">\n                <button class="lightbox-close">&times;</button>\n                <button class="lightbox-prev">&lt;</button>\n                <button class="lightbox-next">&gt;</button>\n                <div class="lightbox-content">\n                    <img src="" alt="Preview" style="display: none;">\n                    <video src="" controls autoplay loop style="max-width: 95%; max-height: 95%; display: none;"></video>\n                </div>\n                <div class="lightbox-dimensions"></div>\n            </div>';
    const lightboxCss =
      "\n            #" +
      lightboxId +
      " { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background-color: rgba(0, 0, 0, 0.85); display: none; align-items: center; justify-content: center; z-index: 10003; box-sizing: border-box; -webkit-user-select: none; user-select: none; }\n            #" +
      lightboxId +
      " .lightbox-content { position: relative; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; overflow: hidden; }\n            #" +
      lightboxId +
      " img { max-width: 95%; max-height: 95%; object-fit: contain; transition: transform 0.1s ease-out; transform: scale(1) translate(0, 0); cursor: grab; transform-origin: 0 0; }\n            #" +
      lightboxId +
      " img.panning { cursor: grabbing; }\n            #" +
      lightboxId +
      " .lightbox-close { position: absolute; top: 15px; right: 20px; width: 35px; height: 35px; background-color: rgba(0,0,0,0.5); color: #fff; border-radius: 50%; border: 2px solid #fff; font-size: 24px; line-height: 30px; text-align: center; cursor: pointer; z-index: 10002; }\n            #" +
      lightboxId +
      " .lightbox-prev, #" +
      lightboxId +
      " .lightbox-next { position: absolute; top: 50%; transform: translateY(-50%); width: 45px; height: 60px; background-color: rgba(0,0,0,0.4); color: #fff; border: none; font-size: 30px; cursor: pointer; z-index: 10001; transition: background-color 0.2s; }\n            #" +
      lightboxId +
      " .lightbox-prev:hover, #" +
      lightboxId +
      " .lightbox-next:hover { background-color: rgba(0,0,0,0.7); }\n            #" +
      lightboxId +
      " .lightbox-prev { left: 15px; }\n            #" +
      lightboxId +
      " .lightbox-next { right: 15px; }\n            #" +
      lightboxId +
      " [disabled] { display: none; }\n            #" +
      lightboxId +
      " .lightbox-dimensions { position: absolute; bottom: 0px; left: 50%; transform: translateX(-50%); background-color: rgba(0, 0, 0, 0.6); color: #fff; padding: 2px 4px; border-radius: 5px; font-size: 14px; z-index: 10001; }\n        ";
    document.body.insertAdjacentHTML("beforeend", lightboxHtml);
    const lightboxStyleEl = document.createElement("style");
    lightboxStyleEl.textContent = lightboxCss;
    document.head.appendChild(lightboxStyleEl);
  }
  if (!document.getElementById("lywma-global-civitai-resources-modal")) {
    const resourcesModalId = "lywma-global-civitai-resources-modal";
    const resourcesModalHtml =
      '\n            <div id="' +
      resourcesModalId +
      '" class="lywma-civitai-modal-overlay">\n                <div class="lywma-civitai-modal-content">\n                    <button class="lywma-civitai-modal-close">&times;</button>\n                    <h3>Resources Used</h3>\n                    <div class="lywma-civitai-resources-list"></div>\n                </div>\n            </div>';
    document.body.insertAdjacentHTML("beforeend", resourcesModalHtml);
  }
  if (!document.getElementById("lywma-global-civitai-apikey-modal")) {
    const apiKeyModalId = "lywma-global-civitai-apikey-modal";
    const apiKeyModalHtml =
      '\n            <div id="' +
      apiKeyModalId +
      '" class="lywma-civitai-modal-overlay">\n                <div class="lywma-civitai-modal-content">\n                    <button class="lywma-civitai-modal-close">&times;</button>\n                    <h3>Enter Civitai API Key</h3>\n                    <p style="font-size: 0.9em; color: #ccc;">A Civitai API Key is required for downloading. You can get one from your Civitai account settings page.</p>\n                    <input type="text" id="lywma-civitai-apikey-input" placeholder="Paste your API key here..." style="width: 95%; padding: 8px; margin-top: 10px; background-color: #1a1a1a; border: 1px solid #555; color: #fff;">\n                    <button id="lywma-civitai-apikey-save-btn" style="margin-top: 15px; padding: 8px 15px; background-color: #4CAF50; color: white; border: none; border-radius: 5px; cursor: pointer;">Save and Retry Download</button>\n                </div>\n            </div>';
    document.body.insertAdjacentHTML("beforeend", apiKeyModalHtml);
  }
  const modalCss =
    "\n        .lywma-civitai-modal-overlay { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background-color: rgba(0, 0, 0, 0.7); display: none; align-items: center; justify-content: center; z-index: 10001; }\n        #lywma-global-civitai-apikey-modal { z-index: 10010; }\n        .lywma-civitai-modal-content { background-color: #2c2c2c; color: #fff; padding: 20px; border-radius: 10px; width: 90%; max-width: 600px; box-shadow: 0 5px 15px rgba(0,0,0,0.5); position: relative; }\n        .lywma-civitai-modal-close { position: absolute; top: 10px; right: 15px; background: none; border: none; color: #fff; font-size: 24px; cursor: pointer; }\n        .lywma-civitai-resources-list { max-height: 400px; overflow-y: auto; margin-top: 15px; }\n        .lywma-civitai-resource-item { display: flex; align-items: center; justify-content: space-between; padding: 8px; border-bottom: 1px solid #444; }\n        .lywma-civitai-resource-item:last-child { border-bottom: none; }\n        .lywma-civitai-resource-info { display: flex; flex-direction: column; }\n        .lywma-civitai-resource-name { font-weight: bold; word-break: break-all; }\n        .lywma-civitai-resource-type { font-size: 0.8em; color: #aaa; text-transform: capitalize; }\n        .lywma-civitai-resource-download-btn { background-color: #4CAF50; color: white; border: none; padding: 5px 10px; border-radius: 5px; cursor: pointer; transition: background-color 0.2s; flex-shrink: 0; margin-left: 10px; }\n        .lywma-civitai-resource-download-btn:hover { background-color: #45a049; }\n        .lywma-civitai-resource-download-btn:disabled { background-color: #555; cursor: not-allowed; }\n        .lywma-civitai-resource-item .progress-container { display: none; flex-direction: column; flex-grow: 1; margin: 0 10px; }\n        .lywma-civitai-resource-item .progress-bar-bg { width: 100%; height: 10px; background-color: #333; border-radius: 5px; overflow: hidden; margin-bottom: 2px;}\n        .lywma-civitai-resource-item .progress-bar { width: 0%; height: 100%; background-color: #4CAF50; transition: width 0.2s linear; }\n        .lywma-civitai-resource-item .progress-text { font-size: 0.75em; color: #ccc; text-align: center; }\n        .lywma-civitai-resource-cancel-btn { background-color: #d9534f !important; display: none; }\n    ";
  const modalStyleEl = document.createElement("style");
  modalStyleEl.textContent = modalCss;
  document.head.appendChild(modalStyleEl);
  document.querySelectorAll(".lywma-civitai-modal-overlay").forEach((overlayEl) => {
    overlayEl
      .querySelector(".lywma-civitai-modal-close")
      .addEventListener("click", () => (overlayEl.style.display = "none"));
    overlayEl.addEventListener("click", (overlayEvt) => {
      if (overlayEvt.target === overlayEl) {
        overlayEl.style.display = "none";
      }
    });
  });
  if (!document.getElementById("lywma-civitai-prompt-editor-panel")) {
    const promptEditorHtml =
      '\n            <div id="lywma-civitai-prompt-editor-panel" style="display: none;">\n                <div class="prompt-editor-header">\n                    <span>Prompt Editor</span>\n                    <div class="prompt-editor-buttons">\n                        <button class="prompt-editor-pin" title="Pin panel position">📌</button>\n                        <button class="prompt-editor-close" title="Close">&times;</button>\n                    </div>\n                </div>\n                <div class="prompt-editor-content">\n                    <label>Positive Prompt</label>\n                    <textarea id="lywma-civitai-prompt-editor-positive"></textarea>\n                    <label>Negative Prompt</label>\n                    <textarea id="lywma-civitai-prompt-editor-negative"></textarea>\n                </div>\n\n                <div id="lywma-civitai-prompt-editor-history-container" class="prompt-editor-history-section">\n                    </div>                \n                <div class="prompt-editor-replace-section">\n                    <input type="text" id="lywma-civitai-prompt-editor-find" placeholder="Find...">\n                    <input type="text" id="lywma-civitai-prompt-editor-replace" placeholder="Replace with...">\n                    <div class="prompt-editor-button-group">\n                        <button id="lywma-civitai-prompt-editor-replace-btn">Replace all</button>\n                        <button id="lywma-civitai-prompt-editor-clear-history">Clear History</button> \n                    </div>\n                    </div>\n                <div class="prompt-editor-footer">\n                    <button id="lywma-civitai-prompt-editor-save">Save Prompt</button>\n                    <button id="lywma-civitai-prompt-editor-reset" disabled>Reset Prompt</button>\n                </div>\n            </div>\n        ';
    document.body.insertAdjacentHTML("beforeend", promptEditorHtml);
    const promptEditorCss =
      "\n            #lywma-civitai-prompt-editor-panel {\n                position: absolute; width: 300px; background-color: var(--comfy-menu-secondary-bg); border-radius: 8px; z-index: 10000;\n                color: var(--node-text-color); font-family: sans-serif; box-shadow: 0 5px 15px rgba(0,0,0,0.5); display: flex; flex-direction: column;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-header { \n                padding: 8px 12px; background-color: var(--comfy-input-bg); border-radius: 8px 8px 0 0; cursor: move; display: flex; justify-content: space-between; align-items: center; \n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-buttons {\n                display: flex;\n                align-items: center;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-pin {\n                background: none; border: none; color: #ccc; font-size: 16px; cursor: pointer; opacity: 0.5; padding: 0 5px;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-pin.pinned {\n                opacity: 1;\n                color: #FFD700;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-close { \n                background: none; border: none; color: var(--node-text-color); font-size: 20px; cursor: pointer; padding: 0 5px;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-header span { font-weight: bold; }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-content { padding: 12px; display: flex; flex-direction: column; gap: 8px; flex-grow: 1; }\n            #lywma-civitai-prompt-editor-panel label { font-size: 12px; font-weight: bold; }\n            #lywma-civitai-prompt-editor-panel textarea { width: 100%; height: 150px; background-color: #1a1a1a; color: #ccc; border: none; border-radius: 4px; padding: 5px; box-sizing: border-box; resize: vertical; }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-footer { padding: 8px 12px; background-color: var(--comfy-input-bg); border-radius: 0 0 8px 8px; display: flex; justify-content: flex-end; gap: 8px; }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-footer button { padding: 5px 15px; border-radius: 4px; border: none; cursor: pointer; }\n            #lywma-civitai-prompt-editor-panel #lywma-civitai-prompt-editor-save { background-color: #3b82f6; color: white; }\n            #lywma-civitai-prompt-editor-panel #lywma-civitai-prompt-editor-save.saved { background-color: #4CAF50; }\n            #lywma-civitai-prompt-editor-panel #lywma-civitai-prompt-editor-save:disabled { background-color: #555; color: #888; cursor: not-allowed; }\n            #lywma-civitai-prompt-editor-panel #lywma-civitai-prompt-editor-reset:not([disabled]) { background-color: #FFD700; color: #000; }\n            #lywma-civitai-prompt-editor-panel #lywma-civitai-prompt-editor-reset:disabled { background-color: #555; color: #888; cursor: not-allowed; }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-replace-section {\n                padding: 0 12px 12px 12px;\n                display: flex;\n                flex-direction: column;\n                gap: 8px;\n                border-bottom: 1px solid var(--comfy-input-bg);\n                margin-bottom: 8px;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-replace-section input {\n                width: 100%;\n                background-color: #1a1a1a;\n                color: #ccc;\n                border: 1px solid #555;\n                border-radius: 4px;\n                padding: 6px;\n                box-sizing: border-box;\n                font-size: 13px;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-button-group {\n                display: flex;\n                gap: 8px;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-button-group button {\n                flex: 1;\n                padding: 6px 10px;\n                border-radius: 4px;\n                border: none;\n                cursor: pointer;\n                font-weight: bold;\n            }\n            #lywma-civitai-prompt-editor-panel #lywma-civitai-prompt-editor-replace-btn {\n                background-color: #3b82f6;\n                color: white;\n            }\n            #lywma-civitai-prompt-editor-panel #lywma-civitai-prompt-editor-clear-history {\n                background-color: #555;\n                color: #eee;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-replace-section button:hover {\n                background-color: #2563eb;\n            }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-history-section {\n                padding: 0 12px;\n                margin-bottom: 12px;\n                max-height: 120px;\n                overflow-y: auto;\n            }\n            #lywma-civitai-prompt-editor-panel .history-entry {\n                display: flex;\n                align-items: center;\n                margin-bottom: 5px;\n            }\n            #lywma-civitai-prompt-editor-panel .history-item-text {\n                flex-grow: 1;\n                background-color: #2a2a2a;\n                color: #ccc;\n                border: 1px solid #444;\n                border-radius: 4px;\n                padding: 5px 8px;\n                font-size: 12px;\n                cursor: pointer;\n                text-align: left;\n                overflow: hidden;\n                white-space: nowrap;\n                text-overflow: ellipsis;\n            }\n            #lywma-civitai-prompt-editor-panel .history-item-swap {\n                background: none;\n                border: none;\n                color: #aaa;\n                font-size: 16px;\n                cursor: pointer;\n                padding: 0 8px;\n            }\n            #lywma-civitai-prompt-editor-panel #lywma-civitai-prompt-editor-clear-history {\n                background-color: #555;\n                color: #eee;\n            }\n            /* 美化滚动条 */\n            #lywma-civitai-prompt-editor-panel .prompt-editor-history-section::-webkit-scrollbar { width: 6px; }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-history-section::-webkit-scrollbar-track { background: #2c2c2c; }\n            #lywma-civitai-prompt-editor-panel .prompt-editor-history-section::-webkit-scrollbar-thumb { background-color: #555; border-radius: 3px; }\n        ";
    const promptEditorStyleEl = document.createElement("style");
    promptEditorStyleEl.textContent = promptEditorCss;
    document.head.appendChild(promptEditorStyleEl);
    const promptEditorEl = document.getElementById("lywma-civitai-prompt-editor-panel");
    promptEditorEl
      .querySelector(".prompt-editor-close")
      .addEventListener("click", () => {
        promptEditorEl.style.display = "none";
        document.body.dispatchEvent(
          new CustomEvent("lywma-civitai-prompt-editor-closed"),
        );
      });
    const pinBtn = promptEditorEl.querySelector(".prompt-editor-pin");
    pinBtn.addEventListener("click", (pinEvt) => {
      pinEvt.stopPropagation();
      isPromptEditorPinned = !isPromptEditorPinned;
      pinBtn.classList.toggle("pinned", isPromptEditorPinned);
    });
    let dragDx = 0;
    let dragDy = 0;
    let dragLastX = 0;
    let dragLastY = 0;
    const editorHeader = promptEditorEl.querySelector(".prompt-editor-header");
    const onDragStart = (dragEvt) => {
      dragEvt = dragEvt || window.event;
      dragEvt.preventDefault();
      dragLastX = dragEvt.clientX;
      dragLastY = dragEvt.clientY;
      document.addEventListener("mouseup", stopDrag);
      document.addEventListener("mousemove", onDrag);
    };
    editorHeader.addEventListener("mousedown", onDragStart);
    function onDrag(dragMoveEvt) {
      dragMoveEvt = dragMoveEvt || window.event;
      dragMoveEvt.preventDefault();
      dragDx = dragLastX - dragMoveEvt.clientX;
      dragDy = dragLastY - dragMoveEvt.clientY;
      dragLastX = dragMoveEvt.clientX;
      dragLastY = dragMoveEvt.clientY;
      promptEditorEl.style.top = promptEditorEl.offsetTop - dragDy + "px";
      promptEditorEl.style.left = promptEditorEl.offsetLeft - dragDx + "px";
    }
    function stopDrag() {
      document.removeEventListener("mouseup", stopDrag);
      document.removeEventListener("mousemove", onDrag);
    }
  }
}
setupGlobalUI();
/* 分级只有三档，按 Civitai 的 5 个 browsing level 组合：
   全部 = PG + PG-13 + R + X + XXX / 安全 = PG + PG-13 / 限制 = R + X + XXX */
const nsfwMapping = {
  "全部 (All)": "all",
  "安全 (PG+PG13)": "safe",
  "限制 (R+X+XXX)": "restricted",
};
/* 老工作流、老 ui_state 里存的还是旧枚举，恢复时先翻译成新三档 */
const nsfwLegacy = {
  None: "safe",
  Soft: "safe",
  Mature: "restricted",
  X: "all",
  Explicit: "restricted",
};
/* 首次安装的默认档：安全（PG + PG-13）。选项顺序仍是 全部 / 安全 / 限制。 */
const nsfwDefault = "safe";
const sortMapping = {
  "最多反应 (Most Reactions)": "Most Reactions",
  "最多收藏 (Most Collected)": "Most Collected",
  "最多评论 (Most Comments)": "Most Comments",
  "最新发布 (Newest)": "Newest",
};
const periodMapping = {
  "所有时间 (AllTime)": "AllTime",
  "最近一年 (Year)": "Year",
  "最近一月 (Month)": "Month",
  "最近一周 (Week)": "Week",
  "今天 (Day)": "Day",
};
const tagMapping = {
  "无-NONE": "",
  "无人-NO HUMANS": "116352",
  "男人-MAN": "5232",
  "女人-WOMAN": "5133",
  "老人-OLD": "2043",
  "Q版-CHIBI": "5191",
  "服装-CLOTHING": "5193",
  "汉服-CHINESE CLOTHES": "110731",
  "盔甲-ARMOR": "5169",
  "翅膀-WINGS": "3622",
  "怪物-MONSTER": "5668",
  "巨物-GIANT": "132433",
  "机器人-ROBOT": "6594",
  "动物-ANIMAL": "111768",
  "猫-CAT": "5132",
  "狗-DOG": "2539",
  "龙-DRAGON": "5499",
  "静物-STILL LIFE": "124666",
  "食物-FOOD": "3915",
  "武器-WEAPON": "111782",
  "车辆聚焦-VEHICLE FOCUS": "162001",
  "火车-TRAIN": "111988",
  "船-SHIP": "23049",
  "户外-OUTDOORS": "111763",
  "城市-CITY": "55",
  "建筑-BUILDING": "111794",
  "房子-HOUSE": "1169",
  "古建-EAST ASIAN ARCHITECTURE": "5768",
  "城堡-CASTLE": "111999",
  "霓虹灯-NEON LIGHTS": "130825",
  "风景-SCENERY": "2309",
  "水-WATER": "666",
  "火-FIRE": "1853",
  "雨-RAIN": "520",
  "雪-SNOW": "16188",
  "闪电-LIGHTNING": "5347",
  "雾气-FOG": "1284",
  "恐怖主题-HORROR (THEME)": "161846",
  "英文文本-ENGLISH TEXT": "161915",
  "摄影-PHOTOGRAPHY": "5241",
  "现实-REALISTIC": "5248",
  "动漫-ANIME": "4",
  "幻想-FANTASY": "5207",
  "科幻-SCIENCE FICTION": "448",
  "剪影-SILHOUETTE": "112184",
  "灰度-GREYSCALE": "1675",
};
const baseModelMapping = {
  All: "",
  "Flux.1 S": "Flux.1 S",
  "Flux.1 D": "Flux.1 D",
  "Flux.1 Krea": "Flux.1 Krea",
  "Flux.1 Kontext": "Flux.1 Kontext",
  "Flux.2 D": "Flux.2 D",
  "Flux.2 Klein 9B": "Flux.2 Klein 9B",
  "Flux.2 Klein 9B-base": "Flux.2 Klein 9B-base",
  "Flux.2 Klein 4B": "Flux.2 Klein 4B",
  "Flux.2 Klein 4B-base": "Flux.2 Klein 4B-base",
  "Flux.3": "Flux.3",
  "Flux.3 Klein": "Flux.3 Klein",
  "Flux.3 Klein-base": "Flux.3 Klein-base",
  "Flux 3 Video": "Flux 3 Video",
  "SD 1.4": "SD 1.4",
  "SD 1.5": "SD 1.5",
  "SD 1.5 LCM": "SD 1.5 LCM",
  "SD 1.5 Hyper": "SD 1.5 Hyper",
  "SD 2.0": "SD 2.0",
  "SD 2.0 768": "SD 2.0 768",
  "SD 2.1": "SD 2.1",
  "SD 2.1 768": "SD 2.1 768",
  "SD 2.1 Unclip": "SD 2.1 Unclip",
  "SD 3": "SD 3",
  "SD 3.5": "SD 3.5",
  "SD 3.5 Large": "SD 3.5 Large",
  "SD 3.5 Large Turbo": "SD 3.5 Large Turbo",
  "SD 3.5 Medium": "SD 3.5 Medium",
  "SDXL 0.9": "SDXL 0.9",
  "SDXL 1.0": "SDXL 1.0",
  "SDXL 1.0 LCM": "SDXL 1.0 LCM",
  "SDXL Lightning": "SDXL Lightning",
  "SDXL Hyper": "SDXL Hyper",
  "SDXL Turbo": "SDXL Turbo",
  "SDXL Distilled": "SDXL Distilled",
  Pony: "Pony",
  "Pony V7": "Pony V7",
  Illustrious: "Illustrious",
  NoobAI: "NoobAI",
  "Wan Video": "Wan Video",
  "Wan Video 1.3B t2v": "Wan Video 1.3B t2v",
  "Wan Video 14B t2v": "Wan Video 14B t2v",
  "Wan Video 14B i2v 480p": "Wan Video 14B i2v 480p",
  "Wan Video 14B i2v 720p": "Wan Video 14B i2v 720p",
  "Wan Video 2.2 TI2V-5B": "Wan Video 2.2 TI2V-5B",
  "Wan Video 2.2 I2V-A14B": "Wan Video 2.2 I2V-A14B",
  "Wan Video 2.2 T2V-A14B": "Wan Video 2.2 T2V-A14B",
  "Wan Video 2.5 T2V": "Wan Video 2.5 T2V",
  "Wan Video 2.5 I2V": "Wan Video 2.5 I2V",
  "Wan Image 2.7": "Wan Image 2.7",
  "Wan Video 2.7": "Wan Video 2.7",
  "Wan Video 3.0": "Wan Video 3.0",
  LTXV: "LTXV",
  LTXV2: "LTXV2",
  "LTXV 2.3": "LTXV 2.3",
  "LTXV 2.5": "LTXV 2.5",
  "Hunyuan 1": "Hunyuan 1",
  "Hunyuan Video": "Hunyuan Video",
  Hunyuan3D: "Hunyuan3D",
  Qwen: "Qwen",
  "Qwen 2": "Qwen 2",
  "Qwen 2.1": "Qwen 2.1",
  "Qwen 3": "Qwen 3",
  HiDream: "HiDream",
  "HiDream-O1": "HiDream-O1",
  "Krea 2": "Krea 2",
  "Krea 2 Turbo": "Krea 2 Turbo",
  "Krea 3": "Krea 3",
  ZImageTurbo: "ZImageTurbo",
  ZImageBase: "ZImageBase",
  "ACE Audio": "ACE Audio",
  "MiniMax Music 3": "MiniMax Music 3",
  Sonilo: "Sonilo",
  YuE2: "YuE2",
  Pixal3D: "Pixal3D",
  PolyGen: "PolyGen",
  "Trellis.2": "Trellis.2",
  Tripo: "Tripo",
  Anima: "Anima",
  AuraFlow: "AuraFlow",
  Boogu: "Boogu",
  Chroma: "Chroma",
  CogVideoX: "CogVideoX",
  Ernie: "Ernie",
  Grok: "Grok",
  HappyHorse: "HappyHorse",
  "Ideogram 4.0": "Ideogram 4.0",
  "Ideogram 4.5": "Ideogram 4.5",
  Imagen4: "Imagen4",
  Kling: "Kling",
  Kolors: "Kolors",
  Lens: "Lens",
  Lumina: "Lumina",
  MAI: "MAI",
  "MOSS Image": "MOSS Image",
  MageFlow: "MageFlow",
  "Ming Image Design 0.1": "Ming Image Design 0.1",
  "Ming Image Design Layer 0.1": "Ming Image Design Layer 0.1",
  "MiniMax H3": "MiniMax H3",
  Mochi: "Mochi",
  "Muse Image": "Muse Image",
  "Nano Banana": "Nano Banana",
  ODOR: "ODOR",
  OpenAI: "OpenAI",
  "PixArt E": "PixArt E",
  "PixArt a": "PixArt a",
  "Playground v2": "Playground v2",
  Reve: "Reve",
  SVD: "SVD",
  "SVD XT": "SVD XT",
  Seedance: "Seedance",
  Seedream: "Seedream",
  "Sora 2": "Sora 2",
  "Stable Cascade": "Stable Cascade",
  Upscaler: "Upscaler",
  "Veo 3": "Veo 3",
  "Vidu Q1": "Vidu Q1",
  Other: "Other",
};
import { civFavSync } from "./civitai_sync.js?v=20261213d";

app.registerExtension({
  name: "LYW.MA.Super.Comfy.CivitaiGallery",
  async beforeRegisterNodeDef(nodeType, nodeData, comfyApp) {
    if (nodeData.name === "SuperCivitaiGalleryNode") {
      const origOnNodeCreated = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function () {
        const origCreated = origOnNodeCreated?.apply(this, arguments);
        if (!this.properties || !this.properties.civitai_gallery_unique_id) {
          if (!this.properties) {
            this.properties = {};
          }
          this.properties.civitai_gallery_unique_id =
            "lywma-civitai-gallery-" + Math.random().toString(36).substring(2, 9);
        }
        const self = this;
        const galleryIdWidget = this.addWidget(
          "hidden_text",
          "civitai_gallery_unique_id_widget",
          this.properties.civitai_gallery_unique_id,
          () => {},
          {},
        );
        galleryIdWidget.serializeValue = () => {
          return self.properties.civitai_gallery_unique_id;
        };
        galleryIdWidget.draw = function (_drawCtx, _drawNode, _drawW, _drawY, _drawH) {};
        galleryIdWidget.computeSize = function (_value) {
          return [0, 0];
        };
        const selectionWidget = this.addWidget(
          "hidden_text",
          "selection_data",
          this.properties.selection_data || "{}",
          () => {},
          {
            multiline: true,
          },
        );
        selectionWidget.serializeValue = () => {
          return self.properties.selection_data || "{}";
        };
        selectionWidget.draw = function (_dCtx, _dNode, _dW, _dY, _dH) {};
        selectionWidget.computeSize = function (_dValue) {
          return [0, 0];
        };
        const rootEl = document.createElement("div");
        /* sg-dom-panel：低缩放时被 zoom_hide.js 整块 display:none 的标记 */
        rootEl.className = "sg-dom-panel";
        const scopeId =
          "lywma-civitai-gallery-" + Math.random().toString(36).substring(2, 9);
        rootEl.id = scopeId;
        rootEl.style.width = "100%";
        rootEl.style.height = "100%";
        rootEl.style.overflow = "hidden";
        rootEl.style.boxSizing = "border-box";
        rootEl.dataset.captureWheel = "true";
        rootEl.addEventListener("wheel", (wheelEvt) => {
          wheelEvt.stopPropagation();
        });
        rootEl.innerHTML =
          "\n                    <style>\n                        #" +
          scopeId +
          " { width: 100%; height: 100%; overflow: hidden; box-sizing: border-box; }\n                        #" +
          scopeId +
          " .lywma-civitai-gallery-container-wrapper { width: 100%; font-family: sans-serif; color: var(--node-text-color); box-sizing: border-box; display: flex; flex-direction: column; height: 100%; overflow: hidden; }\n                        #" +
          scopeId +
          " .lywma-civitai-gallery-controls, #" +
          scopeId +
          " .lywma-civitai-favorites-controls-wrapper { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; align-items: center; flex-shrink: 0; }\n                        #" +
          scopeId +
          " .lywma-civitai-gallery-controls label, #" +
          scopeId +
          " .lywma-civitai-favorites-controls-wrapper label { margin-left: 5px; font-size: 12px; }\n                        #" +
          scopeId +
          " .lywma-civitai-gallery-controls select, #" +
          scopeId +
          " .lywma-civitai-gallery-controls input, #" +
          scopeId +
          " .lywma-civitai-gallery-controls button, #" +
          scopeId +
          " .lywma-civitai-favorites-controls-wrapper input, #" +
          scopeId +
          " .lywma-civitai-favorites-controls-wrapper button { background-color: #333; color: #ccc; border: 1px solid #555; border-radius: 4px; padding: 4px; font-size: 12px; }\n                        #" +
          scopeId +
          " .lywma-civitai-gallery-controls button { cursor: pointer; }\n                        #" +
          scopeId +
          " .lywma-civitai-gallery-controls button:hover { background-color: #444; }\n                        #" +
          scopeId +
          " .lywma-civitai-cardholder { position: relative; overflow-y: auto; overflow-x: hidden; background: #222; padding: 0 5px; border-radius: 5px; flex-grow: 1; min-height: 0; max-height: 100%; width: 100%; height: 0; box-sizing: border-box; }\n                        #" +
          scopeId +
          " .lywma-civitai-card { position: absolute; border: 3px solid transparent; border-radius: 8px; box-sizing: border-box; transition: all 0.2s ease-in-out; background-color: var(--comfy-menu-secondary-bg); overflow: hidden; }\n                        #" +
          scopeId +
          " .lywma-civitai-card.selected { border-color: #00FFC9; }\n                        #" +
          scopeId +
          " .lywma-civitai-card.edit-selected { border-color: #FFD700; box-shadow: 0 0 10px #FFD700; }\n                        #" +
          scopeId +
          " .lywma-civitai-card img, #" +
          scopeId +
          " .lywma-civitai-card video { width: 100%; height: auto; cursor: pointer; border-radius: 5px 5px 0 0; display: block; object-fit: cover; }\n                        #" +
          scopeId +
          " .lywma-civitai-card:hover { transform: translateY(-2px); box-shadow: 0 4px 8px rgba(0,255,201,0.2); }\n                        #" +
          scopeId +
          " .lywma-civitai-cardholder::-webkit-scrollbar { width: 8px; }\n                        #" +
          scopeId +
          " .lywma-civitai-cardholder::-webkit-scrollbar-track { background: #2a2a2a; border-radius: 4px; }\n                        #" +
          scopeId +
          " .lywma-civitai-cardholder::-webkit-scrollbar-thumb { background-color: #555; border-radius: 4px; }\n                        #" +
          scopeId +
          " .lywma-civitai-card-actions { position: absolute; top: 5px; left: 5px; right: 5px; display: flex; gap: 5px; transition: opacity 0.2s; justify-content: space-between;}\n                        #" +
          scopeId +
          " .lywma-civitai-card-actions > .lywma-civitai-card-left-actions { opacity: 0; transition: opacity 0.2s; }\n                        #" +
          scopeId +
          " .lywma-civitai-card:hover .lywma-civitai-card-actions > .lywma-civitai-card-left-actions { opacity: 1; }\n                        #" +
          scopeId +
          " .lywma-civitai-card-btn { width: 22px; height: 22px; background-color: rgba(0,0,0,0.5); color: #fff; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 14px; cursor: pointer; transition: all 0.2s; border: none; padding: 0; }\n                        #" +
          scopeId +
          " .lywma-civitai-card-btn:hover { background-color: rgba(0,0,0,0.8); transform: scale(1.1); }\n                        #" +
          scopeId +
          " .lywma-civitai-card-btn.favorited { color: #FFD700; background-color: rgba(0,0,0,0.5); }\n                        #" +
          scopeId +
          " .lywma-civitai-card-fav-tags { padding: 4px; background: var(--comfy-menu-secondary-bg); border-bottom-left-radius: 5px; border-bottom-right-radius: 5px; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-tag-list { display: flex; flex-wrap: wrap; gap: 3px; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-tag { background-color: #006699; color: #fff; padding: 1px 4px; font-size: 10px; border-radius: 3px; cursor: pointer; display: inline-block; margin: 1px; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-tag:hover { background-color: #0088CC; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-tag-editor { display: none; padding: 5px; background-color: var(--comfy-menu-secondary-bg); border-radius: 4px; margin-top: 0px;}\n                        #" +
          scopeId +
          " .lywma-civitai-fav-tag-editor.visible { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-tag-editor .remove-tag { margin-left: 4px; color: #fdd; cursor: pointer; font-weight: bold; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-multiselect-tag { position: relative; flex-grow: 1; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-multiselect-tag-display { background-color: #333; color: #ccc; border: 1px solid #555; border-radius: 4px; padding: 4px; font-size: 10px; height: 23px; cursor: pointer; display: flex; align-items: center; flex-wrap: wrap; gap: 4px; overflow: hidden; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-multiselect-arrow { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); transition: transform 0.2s ease-in-out; font-size: 10px; pointer-events: none; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-multiselect-arrow.open { transform: translateY(-50%) rotate(180deg); }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-multiselect-tag-dropdown { display: none; position: absolute; top: 100%; left: 0; right: 0; background-color: #222; border: 1px solid #555; border-top: none; max-height: 200px; overflow-y: auto; z-index: 10; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-multiselect-tag-dropdown label { display: block; padding: 2px 5px; cursor: pointer; font-size: 12px; color: #ccc; }\n                        #" +
          scopeId +
          " .lywma-civitai-fav-multiselect-tag-dropdown label:hover { background-color: #444; }\n                        #" +
          scopeId +
          " .lywma-civitai-card.lywma-civitai-card-nsfw.lywma-civitai-has-mosaic img:not(.lywma-civitai-nsfw-mosaic) {\n                            visibility: hidden;\n                        }\n                        #" +
          scopeId +
          " .lywma-civitai-card > .lywma-civitai-nsfw-mosaic {\n                            position: absolute;\n                            left: 0;\n                            top: 0;\n                            width: 100%;\n                            height: auto;\n                            display: none;\n                            border-radius: 5px 5px 0 0;\n                            image-rendering: auto;\n                            pointer-events: none;\n                        }\n                        #" +
          scopeId +
          " .lywma-civitai-card.lywma-civitai-card-nsfw.lywma-civitai-has-mosaic > .lywma-civitai-nsfw-mosaic {\n                            display: block;\n                        }\n                        #" +
          scopeId +
          " .lywma-civitai-cardholder.show-nsfw .lywma-civitai-card.lywma-civitai-card-nsfw.lywma-civitai-has-mosaic img:not(.lywma-civitai-nsfw-mosaic),\n                        #" +
          scopeId +
          " .lywma-civitai-card.lywma-civitai-card-nsfw.lywma-civitai-has-mosaic:hover img:not(.lywma-civitai-nsfw-mosaic) {\n                            visibility: visible;\n                        }\n                        #" +
          scopeId +
          " .lywma-civitai-cardholder.show-nsfw .lywma-civitai-card.lywma-civitai-card-nsfw > .lywma-civitai-nsfw-mosaic,\n                        #" +
          scopeId +
          " .lywma-civitai-card.lywma-civitai-card-nsfw:hover > .lywma-civitai-nsfw-mosaic {\n                            display: none;\n                        }\n                        #" +
          scopeId +
          " .lywma-civitai-card.lywma-civitai-card-nsfw video,\n                        #" +
          scopeId +
          " .lywma-civitai-card.lywma-civitai-card-nsfw.lywma-civitai-nsfw-fallback img {\n                            filter: blur(24px);\n                            transition: filter 0.2s ease;\n                        }\n                        #" +
          scopeId +
          " .lywma-civitai-cardholder.show-nsfw .lywma-civitai-card.lywma-civitai-card-nsfw video,\n                        #" +
          scopeId +
          " .lywma-civitai-cardholder.show-nsfw .lywma-civitai-card.lywma-civitai-card-nsfw.lywma-civitai-nsfw-fallback img {\n                            filter: blur(0px);\n                        }\n                        #" +
          scopeId +
          " .lywma-civitai-card.lywma-civitai-card-nsfw:hover video,\n                        #" +
          scopeId +
          " .lywma-civitai-card.lywma-civitai-card-nsfw.lywma-civitai-nsfw-fallback:hover img {\n                            filter: blur(0px);\n                        }\n                        #" +
          scopeId +
          " .lywma-civitai-nsfw-toggle-btn {\n                            margin-left: 5px;\n                            font-size: 16px;\n                            padding: 2px 6px;\n                            line-height: 1;\n                            background-color: #555;\n                            color: #fff;\n                            cursor: pointer;\n                        }\n                        #" +
          scopeId +
          ' .lywma-civitai-nsfw-toggle-btn.active {\n                            background-color: #3b82f6;\n                            box-shadow: 0 0 5px #3b82f6;\n                        }\n                    </style>\n                    <div class="lywma-civitai-gallery-container-wrapper">\n                        <div class="lywma-civitai-gallery-controls">\n                            <label>NSFW:</label><select class="lywma-civitai-filter" data-filter-key="nsfw">' +
          Object.keys(nsfwMapping)
            .map(
              (nsfwKey) =>
                '<option value="' +
                nsfwMapping[nsfwKey] +
                '"' +
                (nsfwMapping[nsfwKey] === nsfwDefault ? " selected" : "") +
                ">" +
                nsfwKey +
                "</option>",
            )
            .join("") +
          '</select>\n                            <label>Sort:</label><select class="lywma-civitai-filter" data-filter-key="sort">' +
          Object.keys(sortMapping)
            .map(
              (sortKey) =>
                '<option value="' +
                sortMapping[sortKey] +
                '">' +
                sortKey +
                "</option>",
            )
            .join("") +
          '</select>\n                            <label>Period:</label><select class="lywma-civitai-filter" data-filter-key="period">' +
          Object.keys(periodMapping)
            .map(
              (periodKey) =>
                '<option value="' +
                periodMapping[periodKey] +
                '">' +
                periodKey +
                "</option>",
            )
            .join("") +
          '</select>\n                            <label>Base Model:</label><select class="lywma-civitai-filter" data-filter-key="baseModels">' +
          Object.keys(baseModelMapping)
            .map(
              (baseModelKey) =>
                '<option value="' +
                baseModelMapping[baseModelKey] +
                '">' +
                baseModelKey +
                "</option>",
            )
            .join("") +
          '</select>\n                            <label>Tags:</label><select class="lywma-civitai-filter" data-filter-key="tags">' +
          Object.keys(tagMapping)
            .map(
              (tagKey) =>
                '<option value="' +
                tagMapping[tagKey] +
                '">' +
                tagKey +
                "</option>",
            )
            .join("") +
          '</select>\n                            <input type="text" class="lywma-civitai-filter" data-filter-key="username" placeholder="Username">\n                            <label>No Prompt:</label><input class="lywma-civitai-filter" data-filter-key="showNoPrompt" type="checkbox">\n                            <label>Show Video:</label><input class="lywma-civitai-filter" data-filter-key="showVideo" type="checkbox">\n                            <label>Favorites ★:</label><input class="lywma-civitai-filter" data-filter-key="showFavorites" type="checkbox">\n                            <button>🔄 Refresh</button>\n                            <label style="margin-left: 10px; user-select: none;">Edit Prompt:</label><input type="checkbox" class="lywma-civitai-edit-prompt-toggle" style="cursor: pointer;">\n                            <button class="lywma-civitai-nsfw-toggle-btn active" title="Show/Hide NSFW Preview" style="display: none;">👁️</button>\n                        </div>\n                        <div class="lywma-civitai-favorites-controls-wrapper" style="display: none;">\n                             <label>Filter Favs:</label>\n                             <button class="lywma-civitai-fav-tag-filter-mode-btn">OR</button>\n                             <input type="text" class="lywma-civitai-filter" data-filter-key="fav_tags" placeholder="Filter by tags..." style="display:none;">\n                             <div class="lywma-civitai-fav-multiselect-tag">\n                                <div class="lywma-civitai-fav-multiselect-tag-display">Select Tags</div>\n                                <span class="lywma-civitai-fav-multiselect-arrow">▼</span>\n                                <div class="lywma-civitai-fav-multiselect-tag-dropdown"></div>\n                             </div>\n                             <button class="lywma-civitai-fav-clear-tags-btn" title="Clear Tag Filter">✖️</button>\n                             <div class="lywma-civitai-fav-tag-editor">\n                                <label>Edit Tags (<span class="lywma-civitai-fav-edit-count">0</span>):</label> \n                                <input type="text" class="lywma-civitai-fav-tag-editor-input" placeholder="Add tag and press Enter..." style="flex-grow:1;">\n                                <div class="lywma-civitai-fav-tag-editor-list"></div>\n                            </div>\n                        </div>\n                        <div class="lywma-civitai-cardholder show-nsfw"><p>Loading gallery...</p></div>\n                    </div>\n                ';
        this.addDOMWidget("civitai_gallery", "div", rootEl, {});
        this.size = [900, 670];
        this.onConnectionsChange = function (connectionType, slotIndex, isConnected, linkInfo) {
          if (connectionType === 2) {
            const imageOutput = this.outputs.find((output) => output.name === "image");
            if (!imageOutput) {
              return;
            }
            const imageSlotIndex = this.outputs.indexOf(imageOutput);
            if (slotIndex === imageSlotIndex) {
              const foundWidget = this.widgets.find(
                (widget) => widget.name === "selection_data",
              );
              if (foundWidget && foundWidget.value) {
                try {
                  const selection = JSON.parse(foundWidget.value);
                  const hasLinks =
                    this.outputs[imageSlotIndex].links &&
                    this.outputs[imageSlotIndex].links.length > 0;
                  if (selection.download_image !== hasLinks) {
                    selection.download_image = hasLinks;
                    const serializedSelection = JSON.stringify(selection);
                    foundWidget.value = serializedSelection;
                    this.setProperty("selection_data", serializedSelection);
                  }
                } catch (updateErr) {
                  console.error("Civitai Gallery Update Error:", updateErr);
                }
              }
            }
          }
        };
        const cardholder = rootEl.querySelector(".lywma-civitai-cardholder");
        const controls = rootEl.querySelector(".lywma-civitai-gallery-controls");
        const favControls = rootEl.querySelector(
          ".lywma-civitai-favorites-controls-wrapper",
        );
        const tagEditor = favControls.querySelector(".lywma-civitai-fav-tag-editor");
        const tagMultiselect = favControls.querySelector(".lywma-civitai-fav-multiselect-tag");
        const tagDisplay = tagMultiselect.querySelector(
          ".lywma-civitai-fav-multiselect-tag-display",
        );
        const tagDropdown = tagMultiselect.querySelector(
          ".lywma-civitai-fav-multiselect-tag-dropdown",
        );
        const clearTagsBtn = favControls.querySelector(".lywma-civitai-fav-clear-tags-btn");
        const galleryNode = this;
        let isLoading = false;
        let nextPage = null;
        let lastSelectedItem = null;
        let favoriteIds = new Set();
        let favoritesById = {};
        let selectedCards = new Set();
        let linkedFilter = null;
        let linkedFilterBanner = null;
        const promptEditorPanel = document.getElementById("lywma-civitai-prompt-editor-panel");
        const editPromptToggle = rootEl.querySelector(".lywma-civitai-edit-prompt-toggle");
        let promptEditorCleanup = null;
        function openPromptEditor(editorNode, editorItem, editorSavedEntry) {
          if (promptEditorCleanup) {
            promptEditorCleanup();
          }
          const historyKey = "lywma-civitai-prompt-editor-history";
          const readHistory = () => JSON.parse(maStore.getItem(historyKey) || "[]");
          const addHistory = (historyFrom, historyTo) => {
            if (!historyFrom) {
              return;
            }
            let history = readHistory();
            history = history.filter(
              (historyEntry) => historyEntry.from !== historyFrom || historyEntry.to !== historyTo,
            );
            const historyRecord = {
              from: historyFrom,
              to: historyTo,
            };
            history.unshift(historyRecord);
            maStore.setItem(historyKey, JSON.stringify(history.slice(0, 5)));
          };
          const positiveInput = document.getElementById(
            "lywma-civitai-prompt-editor-positive",
          );
          const negativeInput = document.getElementById(
            "lywma-civitai-prompt-editor-negative",
          );
          const resetBtn = document.getElementById("lywma-civitai-prompt-editor-reset");
          const saveBtn = document.getElementById("lywma-civitai-prompt-editor-save");
          const findInput = document.getElementById("lywma-civitai-prompt-editor-find");
          const replaceInput = document.getElementById(
            "lywma-civitai-prompt-editor-replace",
          );
          const replaceBtn = document.getElementById(
            "lywma-civitai-prompt-editor-replace-btn",
          );
          const historyContainer = document.getElementById(
            "lywma-civitai-prompt-editor-history-container",
          );
          const clearHistoryBtn = document.getElementById(
            "lywma-civitai-prompt-editor-clear-history",
          );
          const wasSaved = editorSavedEntry && editorSavedEntry.meta?.prompt_saved;
          const initialPositive = wasSaved
            ? editorSavedEntry.meta.saved_prompt
            : editorItem.meta?.prompt || "";
          const initialNegative = wasSaved
            ? editorSavedEntry.meta.saved_negativePrompt
            : editorItem.meta?.negativePrompt || "";
          const originalPositive = editorItem.meta?.prompt || "";
          const originalNegative = editorItem.meta?.negativePrompt || "";
          positiveInput.value = initialPositive;
          negativeInput.value = initialNegative;
          const editorSelectionWidget = editorNode.widgets.find(
            (editorWidget) => editorWidget.name === "selection_data",
          );
          const renderHistory = () => {
            historyContainer.innerHTML = "";
            const historyList = readHistory();
            if (historyList.length === 0) {
              return;
            }
            historyList.forEach((listedEntry) => {
              const historyRow = document.createElement("div");
              historyRow.className = "history-entry";
              const historyUseBtn = document.createElement("button");
              historyUseBtn.className = "history-item-text";
              historyUseBtn.textContent =
                '"' + listedEntry.from + '" → "' + listedEntry.to + '"';
              historyUseBtn.title =
                "点击使用：\n查找: " + listedEntry.from + "\n替换为: " + listedEntry.to;
              historyUseBtn.onclick = () => {
                findInput.value = listedEntry.from;
                replaceInput.value = listedEntry.to;
              };
              const historySwapBtn = document.createElement("button");
              historySwapBtn.className = "history-item-swap";
              historySwapBtn.innerHTML = "&#x21c4;";
              historySwapBtn.title =
                "点击反向使用：\n查找: " +
                listedEntry.to +
                "\n替换为: " +
                listedEntry.from;
              historySwapBtn.onclick = () => {
                findInput.value = listedEntry.to;
                replaceInput.value = listedEntry.from;
              };
              historyRow.appendChild(historyUseBtn);
              historyRow.appendChild(historySwapBtn);
              historyContainer.appendChild(historyRow);
            });
          };
          function updateEditorButtons() {
            const currentPositive = positiveInput.value;
            const currentNegative = negativeInput.value;
            const editorDirty = currentPositive !== initialPositive || currentNegative !== initialNegative;
            const editorIsOriginal = currentPositive === originalPositive && currentNegative === originalNegative;
            resetBtn.disabled = editorIsOriginal;
            saveBtn.disabled = !editorDirty;
            if (wasSaved && !editorDirty) {
              saveBtn.textContent = "Saved";
              saveBtn.classList.add("saved");
              saveBtn.disabled = true;
            } else {
              saveBtn.textContent = "Save Prompt";
              saveBtn.classList.remove("saved");
            }
          }
          function syncEditorToWidget() {
            if (editorSelectionWidget) {
              try {
                const editorData = JSON.parse(editorSelectionWidget.value);
                if (editorData.item && editorData.item.meta) {
                  editorData.item.meta.prompt = positiveInput.value;
                  editorData.item.meta.negativePrompt = negativeInput.value;
                  const editorSerialized = JSON.stringify(editorData);
                  editorNode.setProperty("selection_data", editorSerialized);
                  editorSelectionWidget.value = editorSerialized;
                }
              } catch (editorErr) {
                console.error("Error updating widget value:", editorErr);
              }
            }
            updateEditorButtons();
          }
          function resetEditorPrompts() {
            positiveInput.value = originalPositive;
            negativeInput.value = originalNegative;
            syncEditorToWidget();
          }
          async function savePromptToFavorite() {
            const updatedItem = JSON.parse(JSON.stringify(editorItem));
            if (!updatedItem.meta) {
              updatedItem.meta = {};
            }
            updatedItem.meta.saved_prompt = positiveInput.value;
            updatedItem.meta.saved_negativePrompt = negativeInput.value;
            updatedItem.meta.prompt_saved = true;
            if (!updatedItem.tags) {
              updatedItem.tags = [];
            }
            const savePayload = {
              item: updatedItem,
            };
            await maFetch("/malora_civitai/add_or_update_favorite", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
              },
              body: JSON.stringify(savePayload),
            });
            maSpace.SGFeed?.invalidateFavoritesVersion?.();
            favoriteIds.add(String(editorItem.id));
            favoritesById[editorItem.id] = updatedItem;
            const itemCard = Array.from(
              cardholder.querySelectorAll(".lywma-civitai-card"),
            ).find((itemCard2) => itemCard2.civitaiItem.id === editorItem.id);
            if (itemCard) {
              const cardFavBtn = itemCard.querySelector(
                '.lywma-civitai-card-btn[title="Toggle Favorite"]',
              );
              if (cardFavBtn) {
                cardFavBtn.classList.add("favorited");
              }
            }
            openPromptEditor(editorNode, editorItem, updatedItem);
          }
          positiveInput.addEventListener("input", syncEditorToWidget);
          negativeInput.addEventListener("input", syncEditorToWidget);
          resetBtn.addEventListener("click", resetEditorPrompts);
          saveBtn.addEventListener("click", savePromptToFavorite);
          promptEditorPanel.style.display = "flex";
          if (!isPromptEditorPinned) {
            const graphCanvas = comfyApp.canvas;
            const nodeBounds = editorNode.getBounding();
            const panelWidth = promptEditorPanel.offsetWidth;
            const canvasRect = graphCanvas.canvas.getBoundingClientRect();
            const canvasScale = graphCanvas.ds.scale;
            const [viewOffsetX, viewOffsetY] = graphCanvas.ds.offset;
            const panelLeft =
              (nodeBounds[0] + viewOffsetX) * canvasScale + canvasRect.left - panelWidth - 10;
            const panelTop = (nodeBounds[1] + viewOffsetY) * canvasScale + canvasRect.top;
            promptEditorPanel.style.left = panelLeft + "px";
            promptEditorPanel.style.top = panelTop + "px";
          }
          updateEditorButtons();
          const buttonTimer = setInterval(() => {
            updateEditorButtons();
          }, 500);
          const doReplace = () => {
            const findText = findInput.value;
            const replaceText = replaceInput.value;
            if (!findText) {
              return;
            }
            const replacePattern = new RegExp(findText, "gi");
            positiveInput.value = positiveInput.value.replace(replacePattern, replaceText);
            negativeInput.value = negativeInput.value.replace(replacePattern, replaceText);
            addHistory(findText, replaceText);
            renderHistory();
            syncEditorToWidget();
          };
          replaceBtn.addEventListener("click", doReplace);
          const clearReplaceHistory = () => {
            maStore.removeItem(historyKey);
            renderHistory();
          };
          clearHistoryBtn.addEventListener("click", clearReplaceHistory);
          renderHistory();
          promptEditorCleanup = () => {
            positiveInput.removeEventListener("input", syncEditorToWidget);
            negativeInput.removeEventListener("input", syncEditorToWidget);
            resetBtn.removeEventListener("click", resetEditorPrompts);
            saveBtn.removeEventListener("click", savePromptToFavorite);
            replaceBtn.removeEventListener("click", doReplace);
            clearHistoryBtn.removeEventListener("click", clearReplaceHistory);
            if (buttonTimer) {
              clearInterval(buttonTimer);
            }
          };
        }
        editPromptToggle.addEventListener("change", () => {
          if (!editPromptToggle.checked) {
            promptEditorPanel.style.display = "none";
            if (promptEditorCleanup) {
              promptEditorCleanup();
              promptEditorCleanup = null;
            }
          }
          saveUiState();
        });
        const onPromptEditorClosed = () => {
          editPromptToggle.checked &&= false;
        };
        document.body.addEventListener("lywma-civitai-prompt-editor-closed", onPromptEditorClosed);
        const saveUiState = async () => {
          const uiState = {};
          controls.querySelectorAll(".lywma-civitai-filter").forEach((filterInput) => {
            const filterKey = filterInput.dataset.filterKey;
            if (filterInput.type === "checkbox") {
              uiState[filterKey] = filterInput.checked;
            } else {
              uiState[filterKey] = filterInput.value;
            }
          });
          uiState.fav_tags = favControls.querySelector(
            '[data-filter-key="fav_tags"]',
          ).value;
          uiState.fav_tag_mode = favControls.querySelector(
            ".lywma-civitai-fav-tag-filter-mode-btn",
          ).textContent;
          uiState.linkedFilter = linkedFilter;
          uiState.lastSelectedItem = lastSelectedItem;
          uiState.showNsfw = nsfwToggleBtn.classList.contains("active");
          /* 用户是否亲手点过 👁️。老状态里没有这个字段，从没点过的按“默认不打码”处理，
             点过的才按保存值恢复（见下面恢复处的说明）。 */
          uiState.showNsfwTouched = nsfwToggleBtn.dataset.sgTouched === "1";
          uiState.editPrompt = editPromptToggle.checked;
          try {
            const uiStatePayload = {
              node_id: galleryNode.id,
              gallery_id: galleryNode.properties.civitai_gallery_unique_id,
              state: uiState,
            };
            await maFetch("/malora_civitai/set_ui_state", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
              },
              body: JSON.stringify(uiStatePayload),
            });
          } catch (saveErr) {
            console.error("CivitaiGallery: Error saving UI state", saveErr);
          }
        };
        const debounce = (debouncedFn, debounceWait) => {
          let debounceTimer;
          return (...debounceArgs) => {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => debouncedFn.apply(this, debounceArgs), debounceWait);
          };
        };
        const layoutCards = () => {
          const targetCardWidth = 150;
          const cardGap = 5;
          const holderWidth = cardholder.clientWidth;
          if (holderWidth === 0) {
            return;
          }
          const columnCount = Math.max(1, Math.round(holderWidth / (targetCardWidth + cardGap)));
          const totalGapWidth = (columnCount - 1) * cardGap;
          const cardWidth = (holderWidth - totalGapWidth) / columnCount;
          const columnHeights = new Array(columnCount).fill(0);
          const allCardEls = Array.from(cardholder.querySelectorAll(".lywma-civitai-card"));
          allCardEls.forEach((sizedCard) => {
            sizedCard.style.width = cardWidth + "px";
          });
          allCardEls.forEach((placedCard) => {
            const shortestHeight = Math.min(...columnHeights);
            const columnIndex = columnHeights.indexOf(shortestHeight);
            placedCard.style.left = columnIndex * (cardWidth + cardGap) + "px";
            placedCard.style.top = shortestHeight + "px";
            columnHeights[columnIndex] += placedCard.offsetHeight + cardGap;
          });
          let holderSizer = cardholder.querySelector(".lywma-civitai-cardholder-sizer");
          if (!holderSizer) {
            holderSizer = document.createElement("div");
            holderSizer.className = "lywma-civitai-cardholder-sizer";
            holderSizer.style.position = "absolute";
            holderSizer.style.width = "1px";
            holderSizer.style.pointerEvents = "none";
            holderSizer.style.visibility = "hidden";
            cardholder.appendChild(holderSizer);
          }
          holderSizer.style.top = Math.max(0, ...columnHeights) + "px";
          holderSizer.style.height = "1px";
          cardholder.style.height = "";
          const checkOnLayout = cardholder.dataset.checkOnLayout === "true";
          if (checkOnLayout) {
            const hasOverflow = cardholder.scrollHeight > cardholder.clientHeight;
            if (!isLoading && nextPage && !hasOverflow) {
              if (cardholder.offsetParent !== null) {
                console.log(
                  "CivitaiGallery: Content does not fill view, loading next page...",
                );
                loadPage(nextPage);
              }
            } else {
              cardholder.dataset.checkOnLayout = "false";
            }
          }
        };
        const relayout = debounce(layoutCards, 50);
        new ResizeObserver(relayout).observe(cardholder);
        const readFilters = () => {
          return {
            nsfw: controls.querySelector('[data-filter-key="nsfw"]').value,
            sort: controls.querySelector('[data-filter-key="sort"]').value,
            period: controls.querySelector('[data-filter-key="period"]').value,
            baseModels:
              controls.querySelector('[data-filter-key="baseModels"]')?.value ||
              "",
            tags: controls.querySelector('[data-filter-key="tags"]').value,
            username: controls.querySelector('[data-filter-key="username"]').value,
            showNoPrompt: controls.querySelector(
              '[data-filter-key="showNoPrompt"]',
            ).checked,
            showVideo: controls.querySelector('[data-filter-key="showVideo"]')
              .checked,
            showFavorites: controls.querySelector(
              '[data-filter-key="showFavorites"]',
            ).checked,
            fav_tags: favControls.querySelector('[data-filter-key="fav_tags"]').value,
            fav_tag_mode: favControls.querySelector(
              ".lywma-civitai-fav-tag-filter-mode-btn",
            ).textContent,
          };
        };
        const onLinkGalleryUpdate = async (linkEvt) => {
          const {
            modelId: linkedModelId,
            modelVersionId: linkedVersionId,
            modelName: linkedModelName,
            versionName: linkedVersionName,
          } = linkEvt.detail;
          if (linkedVersionId) {
            const newLinkedFilter = {
              modelId: linkedModelId,
              modelVersionId: linkedVersionId,
              modelName: linkedModelName,
              versionName: linkedVersionName,
            };
            linkedFilter = newLinkedFilter;
            controls.querySelector('[data-filter-key="username"]').value = "";
            controls.querySelector('[data-filter-key="tags"]').value = "";
            const baseModelSelect = controls.querySelector(
              '[data-filter-key="baseModels"]',
            );
            if (baseModelSelect) {
              baseModelSelect.value = "";
            }
            controls.querySelector('[data-filter-key="showFavorites"]').checked =
              false;
            if (!linkedFilterBanner) {
              linkedFilterBanner = document.createElement("div");
              linkedFilterBanner.style.cssText =
                "width: 100%; margin-bottom: 5px; background-color: #353; padding: 4px; border-radius: 4px; font-size: 12px; order: -1;";
              controls.prepend(linkedFilterBanner);
            }
            linkedFilterBanner.innerHTML =
              "Displaying the model " +
              linkedModelName +
              " (Version: " +
              linkedVersionName +
              ') images... <button style="margin-left: 10px; font-size: 10px; cursor: pointer;">Clear Filter</button>';
            linkedFilterBanner.style.display = "block";
            linkedFilterBanner.querySelector("button").onclick = async () => {
              linkedFilter = null;
              linkedFilterBanner.style.display = "none";
              await saveUiState();
              reloadFavoritesAndState();
            };
            await saveUiState();
            reloadFavoritesAndState();
          }
        };
        document.addEventListener("lywma-civitai-link-gallery-update", onLinkGalleryUpdate);
        const origOnRemoved = this.onRemoved;
        this.onRemoved = function () {
          const editorPanelEl = document.getElementById("lywma-civitai-prompt-editor-panel");
          if (editorPanelEl) {
            editorPanelEl.style.display = "none";
          }
          if (promptEditorCleanup) {
            promptEditorCleanup();
            promptEditorCleanup = null;
          }
          document.body.removeEventListener(
            "lywma-civitai-prompt-editor-closed",
            onPromptEditorClosed,
          );
          document.removeEventListener("lywma-civitai-link-gallery-update", onLinkGalleryUpdate);
          return origOnRemoved?.apply(this, arguments);
        };
        if (!modalHandlersBound) {
        modalHandlersBound = true;
        document
          .getElementById("lywma-civitai-apikey-save-btn")
          .addEventListener("click", async () => {
            const apiKeyModal = document.getElementById(
              "lywma-global-civitai-apikey-modal",
            );
            const apiKeyInput = document.getElementById("lywma-civitai-apikey-input");
            const apiKeyValue = apiKeyInput.value.trim();
            if (!apiKeyValue) {
              alert("Please enter an API key.");
              return;
            }
            try {
              const apiKeyPayload = {
                api_key: apiKeyValue,
              };
              await maFetch("/malora_civitai/save_api_key", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                },
                body: JSON.stringify(apiKeyPayload),
              });
              apiKeyInput.value = "";
              apiKeyModal.style.display = "none";
              if (pendingDownloadAfterKey) {
                const retryJob = pendingDownloadAfterKey;
                pendingDownloadAfterKey = null;
                await startResourceDownload(retryJob);
              }
            } catch (apiKeyErr) {
              alert("Failed to save API key: " + apiKeyErr);
            }
          });
        document
          .getElementById("lywma-global-civitai-resources-modal")
          .addEventListener("click", async (resourcesModalEvt) => {
            if (
              resourcesModalEvt.target.classList.contains(
                "lywma-civitai-resource-download-btn",
              ) &&
              !resourcesModalEvt.target.classList.contains("lywma-civitai-resource-cancel-btn")
            ) {
              const downloadBtnEl = resourcesModalEvt.target;
              if (downloadBtnEl.disabled) {
                return;
              }
              const downloadItemEl = downloadBtnEl.closest(".lywma-civitai-resource-item");
              const downloadJob = {
                versionId: downloadBtnEl.dataset.versionId,
                type: downloadBtnEl.dataset.type,
                itemEl: downloadItemEl,
              };
              startResourceDownload(downloadJob);
            }
          });
        }
        const renderTagEditor = () => {
          tagEditor.querySelector(".lywma-civitai-fav-edit-count").textContent =
            selectedCards.size;
          if (selectedCards.size === 0) {
            tagEditor.classList.remove("visible");
            return;
          }
          const tagEditorList = tagEditor.querySelector(".lywma-civitai-fav-tag-editor-list");
          tagEditorList.innerHTML = "";
          const cardTagLists = Array.from(selectedCards).map(
            (taggedCard) => taggedCard.civitaiItem.tags || [],
          );
          const commonTags = cardTagLists.reduce((tagAcc, otherTags) =>
            tagAcc.filter((keptTag) => (otherTags || []).includes(keptTag)),
          );
          commonTags.forEach((commonTag) => {
            const commonTagEl = document.createElement("span");
            commonTagEl.className = "lywma-civitai-fav-tag";
            commonTagEl.textContent = commonTag;
            const removeTagEl = document.createElement("span");
            removeTagEl.className = "remove-tag";
            removeTagEl.textContent = " ⓧ";
            removeTagEl.onclick = async (removeTagEvt) => {
              removeTagEvt.stopPropagation();
              for (const editingCard of selectedCards) {
                editingCard.civitaiItem.tags = (
                  editingCard.civitaiItem.tags || []
                ).filter((remainingTag) => remainingTag !== commonTag);
                const removeTagPayload = {
                  id: editingCard.civitaiItem.id,
                  tags: editingCard.civitaiItem.tags,
                };
                await maFetch(
                  "/malora_civitai/update_favorite_tags",
                  {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                    },
                    body: JSON.stringify(removeTagPayload),
                  },
                );
                maSpace.SGFeed?.invalidateFavoritesVersion?.();
                renderCardTags(editingCard);
              }
              galleryNode.setDirtyCanvas(true, true);
              setTimeout(() => layoutCards(), 50);
              await loadFavoriteTags();
              renderTagEditor();
            };
            commonTagEl.appendChild(removeTagEl);
            tagEditorList.appendChild(commonTagEl);
          });
          tagEditor.classList.add("visible");
        };
        const renderCardTags = (taggedCardEl) => {
          const cardTagListEl = taggedCardEl.querySelector(".lywma-civitai-fav-tag-list");
          if (!cardTagListEl) {
            return;
          }
          cardTagListEl.innerHTML = "";
          (taggedCardEl.civitaiItem.tags || []).forEach((cardTag) => {
            const cardTagEl = document.createElement("span");
            cardTagEl.className = "lywma-civitai-fav-tag";
            cardTagEl.textContent = cardTag;
            cardTagEl.onclick = (cardTagEvt) => {
              cardTagEvt.stopPropagation();
              const favTagsInput = favControls.querySelector(
                '[data-filter-key="fav_tags"]',
              );
              const selectedTagSet = new Set(favTagsInput.value.split(",").filter(Boolean));
              if (!selectedTagSet.has(cardTag)) {
                selectedTagSet.add(cardTag);
                favTagsInput.value = Array.from(selectedTagSet).join(",");
              }
              const tagCheckbox = tagDropdown.querySelector(
                'input[value="' + cardTag + '"]',
              );
              if (tagCheckbox) {
                tagCheckbox.checked = true;
              }
              applyTagFilter();
            };
            cardTagListEl.appendChild(cardTagEl);
          });
        };
        const applyTagFilter = () => {
          const checkedTags = Array.from(
            tagDropdown.querySelectorAll("input:checked"),
          ).map((tagOptionInput) => tagOptionInput.value);
          favControls.querySelector('[data-filter-key="fav_tags"]').value =
            checkedTags.join(",");
          if (checkedTags.length > 0) {
            tagDisplay.textContent = checkedTags.join(", ");
          } else {
            tagDisplay.textContent = "Select Tags";
          }
          saveUiState();
          reloadFavoritesAndState();
        };
        const loadFavoriteTags = async () => {
          try {
            const tagsResponse = await maFetch(
              "/malora_civitai/get_all_favorite_tags",
            );
            const tagsData = await tagsResponse.json();
            tagDropdown.innerHTML = "";
            if (tagsData.tags) {
              const checkedTagSet = new Set(
                favControls
                  .querySelector('[data-filter-key="fav_tags"]')
                  .value.split(",")
                  .filter(Boolean),
              );
              tagsData.tags.forEach((optionTag) => {
                const optionLabel = document.createElement("label");
                const optionInput = document.createElement("input");
                optionInput.type = "checkbox";
                optionInput.value = optionTag;
                optionInput.checked = checkedTagSet.has(optionTag);
                optionInput.addEventListener("change", applyTagFilter);
                optionLabel.appendChild(optionInput);
                optionLabel.appendChild(document.createTextNode(" " + optionTag));
                tagDropdown.appendChild(optionLabel);
              });
            }
          } catch (tagsErr) {
            console.error("Failed to load favorite tags:", tagsErr);
          }
        };
        favControls
          .querySelector(".lywma-civitai-fav-tag-editor-input")
          .addEventListener("keydown", async (tagInputEvt) => {
            if (
              tagInputEvt.key === "Enter" &&
              tagInputEvt.target.value.trim() &&
              selectedCards.size > 0
            ) {
              tagInputEvt.preventDefault();
              const newTag = tagInputEvt.target.value.trim();
              for (const taggedCard2 of selectedCards) {
                const cardTagSet = new Set(taggedCard2.civitaiItem.tags || []);
                if (!cardTagSet.has(newTag)) {
                  cardTagSet.add(newTag);
                  taggedCard2.civitaiItem.tags = Array.from(cardTagSet);
                  const addTagPayload = {
                    id: taggedCard2.civitaiItem.id,
                    tags: taggedCard2.civitaiItem.tags,
                  };
                  await maFetch(
                    "/malora_civitai/update_favorite_tags",
                    {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                      },
                      body: JSON.stringify(addTagPayload),
                    },
                  );
                  maSpace.SGFeed?.invalidateFavoritesVersion?.();
                  renderCardTags(taggedCard2);
                }
              }
              galleryNode.setDirtyCanvas(true, true);
              setTimeout(() => layoutCards(), 50);
              await loadFavoriteTags();
              renderTagEditor();
              tagInputEvt.target.value = "";
            }
          });
        const loadPage = async (cursor, forceNoCache) => {
          if (isLoading) {
            /* 强制重载（取消收藏后）不能被在途加载吞掉：等它结束再补一次，最多 10 次 */
            if (forceNoCache) {
              loadPage.__forceRetries = (loadPage.__forceRetries || 0) + 1;
              if (loadPage.__forceRetries <= 10) setTimeout(() => loadPage(null, true), 300);
            }
            return;
          }
          loadPage.__forceRetries = 0;
          isLoading = true;
          const filters = readFilters();
          /* 收藏视图按页码分页，游标（字符串）对它无意义：
             从模型画廊切过来时按第一页处理，并清空旧卡片，避免新旧列表拼在一起。 */
          const favoritesFirstPage =
            filters.showFavorites &&
            !(typeof cursor === "number" && cursor > 1);
          if (!cursor || favoritesFirstPage) {
            cardholder.innerHTML = "<p>Loading gallery...</p>";
          }
          const queryParams = new URLSearchParams();
          /* 每批加载张数（首屏）：设置面板的预加载选项，默认 50（原后端写死值） */
          let civBatchLimit = 50;
          try {
            const v = parseInt(maStore.getItem("super_civ_preload_count"), 10);
            if (Number.isFinite(v)) civBatchLimit = Math.min(60, Math.max(10, v));
          } catch (e) { /* 忽略 */ }
          /* 「工作流」模式：让后端只返回带 meta.comfy 的图（服务端过滤 + 多页凑满），
             而不是拉回一整页再靠 CSS 隐藏 —— 后者会在卡片区留下大片空白。 */
          const workflowOnly = maStore.getItem("super_civ_only_workflow") === "1";
          /* 「历史」模式：像收藏夹一样作为画廊数据源，图直接进主网格 */
          const historyOnly = maStore.getItem("super_civ_history_mode") === "1";
          let requestUrl;
          if (historyOnly) {
            /* 历史接口单独取数，走下面的专用解析分支 */
            requestUrl = "__HISTORY_MODE__";
          } else if (linkedFilter && !filters.showFavorites) {
            queryParams.append("modelVersionId", linkedFilter.modelVersionId);
            queryParams.append("sort", filters.sort);
            queryParams.append("period", filters.period);
            queryParams.append("nsfw", filters.nsfw);
            queryParams.append("limit", civBatchLimit);
            if (workflowOnly) queryParams.append("workflow", "1");
            if (filters.baseModels) {
              queryParams.append("baseModels", filters.baseModels);
            }
            if (cursor) {
              queryParams.append("cursor", cursor);
            }
            requestUrl = "/malora_civitai/images?" + queryParams.toString();
          } else {
            if (linkedFilterBanner) {
              linkedFilterBanner.style.display = "none";
            }
            if (filters.showFavorites) {
              queryParams.append("fav_tags", filters.fav_tags);
              queryParams.append("fav_tag_mode", filters.fav_tag_mode);
              /* 页码：从模型画廊切过来时 cursor 可能是游标字符串，不是数字页码 */
              queryParams.append("page", typeof cursor === "number" && cursor > 0 ? cursor : 1);
              queryParams.append("limit", civBatchLimit);
              requestUrl =
                "/malora_civitai/get_favorites_images?" + queryParams.toString();
            } else {
              queryParams.append("nsfw", filters.nsfw);
              queryParams.append("sort", filters.sort);
              queryParams.append("period", filters.period);
              queryParams.append("username", filters.username);
              queryParams.append("limit", civBatchLimit);
              if (workflowOnly) queryParams.append("workflow", "1");
              if (filters.baseModels) {
                queryParams.append("baseModels", filters.baseModels);
              }
              if (filters.tags) {
                queryParams.append("tags", filters.tags);
              }
              if (cursor) {
                queryParams.append("cursor", cursor);
              }
              requestUrl = "/malora_civitai/images?" + queryParams.toString();
            }
          }
          try {
            let responseData;
            if (historyOnly) {
              /* 历史模式：取这个画廊跑工作流时真正加载过的图（最多 100 条，按画廊类型分桶，
                 不依赖节点 uid）。转成图片对象数组，走完全相同的 buildCard → appendChild 链路，
                 复用卡片按钮、图片缓存、网格布局。 */
              /* 历史缓存张数跟统一设置走（maStore 的 danbooru_gallery_cache_limits，各站独立，默认 100） */
              let _histLimit = 100;
              try {
                const _cl = JSON.parse(maStore.getItem("danbooru_gallery_cache_limits") || "null");
                const _n = Math.round(Number(_cl && _cl.history));
                if (isFinite(_n) && _n > 0) _histLimit = Math.min(Math.max(_n, 10), 5000);
              } catch (e) { /* 忽略 */ }
              const historyResponse = await maFetch(
                `/malora_civitai/get_history?limit=${_histLimit}`,
                { cache: "no-store" },
              );
              if (!historyResponse.ok) throw new Error("HTTP error! status: " + historyResponse.status);
              const historyJson = await historyResponse.json();
              responseData = {
                items: ((historyJson && historyJson.items) || []).map((historyFeedEntry) => historyFeedEntry && historyFeedEntry.item).filter(Boolean),
                metadata: null,
              };
              if (!cursor) cardholder.innerHTML = "";
            } else {
              /* forceNoCache：收藏/取消收藏后强制回源（cache:no-store），绕过收藏缓存。
                 平时收藏列表走 sg_feed 的"版本号缓存"：先查 /get_favorites_version，
                 版本没变才命本地缓存，变了自动失效重拉。 */
              const response = await maFetch(
                requestUrl,
                forceNoCache ? { cache: "no-store" } : undefined,
              );
              if (!response.ok) {
                throw new Error("HTTP error! status: " + response.status);
              }
              responseData = await response.json();
              if (!cursor || favoritesFirstPage) {
                cardholder.innerHTML = "";
              }
            }
            const responseItems = responseData.items || [];
            const CIV_NSFW_MOSAIC_CLASS = "lywma-civitai-nsfw-mosaic";
            /* 只取原图整体平均色生成简单双色渐变 SVG（彻底舍弃原图层次），替代实时 CSS blur。 */
            const attachCivitaiNsfwMosaic = (card, img) => {
              if (!card || !img || card.querySelector("." + CIV_NSFW_MOSAIC_CLASS)) return;
              if (!card.classList.contains("lywma-civitai-card-nsfw")) return;
              const nw = img.naturalWidth || 0;
              const nh = img.naturalHeight || 0;
              if (!nw || !nh || !img.parentNode) return;
              let cr = 58, cg = 52, cb = 54;
                try {
                  const c = document.createElement("canvas");
                  c.width = 1;
                  c.height = 1;
                  const ctx = c.getContext("2d", { alpha: false });
                  if (!ctx) throw new Error("no 2d context");
                  ctx.imageSmoothingEnabled = true;
                  ctx.imageSmoothingQuality = "high";
                  const scale = Math.max(1 / nw, 1 / nh);
                  const dw = nw * scale;
                  const dh = nh * scale;
                  ctx.drawImage(img, (1 - dw) / 2, (1 - dh) / 2, dw, dh);
                  const px = ctx.getImageData(0, 0, 1, 1).data;
                  const lum = 0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2];
                  cr = Math.max(0, Math.min(255, (lum + (px[0] - lum) * 0.82) * 0.72));
                  cg = Math.max(0, Math.min(255, (lum + (px[1] - lum) * 0.82) * 0.72));
                  cb = Math.max(0, Math.min(255, (lum + (px[2] - lum) * 0.82) * 0.72));
                } catch (e) { /* 跨域取不到色就用中性暗色渐变 */ }
                const hi = `rgb(${Math.min(255, Math.round(cr * 1.16 + 6))},${Math.min(255, Math.round(cg * 1.16 + 6))},${Math.min(255, Math.round(cb * 1.16 + 6))})`;
                const lo = `rgb(${Math.round(cr * 0.62)},${Math.round(cg * 0.62)},${Math.round(cb * 0.62)})`;
                const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${hi}"/><stop offset="1" stop-color="${lo}"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/></svg>`;
                const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
                const thumb = document.createElement("img");
                thumb.className = CIV_NSFW_MOSAIC_CLASS;
                thumb.alt = "";
                thumb.decoding = "async";
                thumb.draggable = false;
                thumb.src = url;
                img.after(thumb);
                card.classList.add("lywma-civitai-has-mosaic");
                card.classList.remove("lywma-civitai-nsfw-fallback");
            };
            const buildCard = (cardItem, buildOpts) => {
              const currentFilters = readFilters();
              if (!cardItem) {
                return null;
              }
              const skipFilter = !!(buildOpts && buildOpts.skipFilter);
              if (cardItem.type === "video" && !currentFilters.showVideo && !skipFilter) {
                return null;
              }
              if (cardItem.type !== "image" && cardItem.type !== "video") {
                return null;
              }
              const hasPrompt =
                cardItem.meta &&
                cardItem.meta.prompt &&
                cardItem.meta.prompt.trim() !== "";
              /* 工作流模式（服务端已按 meta.comfy 筛过）：不让"无 prompt"过滤
                 再误杀只带 comfy、没 prompt 的图，保证筛出来的都能显示、铺满网格。 */
              const wfMode = maStore.getItem("super_civ_only_workflow") === "1";
              if (!skipFilter && !wfMode && !currentFilters.showNoPrompt && !hasPrompt && !currentFilters.showFavorites) {
                return null;
              }
              if (cardItem.meta) {
                const promptLower = (cardItem.meta.prompt || "").toLowerCase();
                const negativeLower = (cardItem.meta.negativePrompt || "").toLowerCase();
                if (maGalleryBlocked(promptLower) || maGalleryBlocked(negativeLower)) {
                  return null;
                }
              }
              const card = document.createElement("div");
              card.className = "lywma-civitai-card";
              card.civitaiItem = cardItem;
              if (cardItem.browsingLevel >= 4) {
                card.classList.add("lywma-civitai-card-nsfw");
              }
              let mediaEl;
              if (cardItem.type === "video" && cardItem.url) {
                mediaEl = document.createElement("video");
                mediaEl.loop = true;
                mediaEl.muted = true;
                mediaEl.playsinline = true;
                try {
                  let videoSrc;
                  if (cardItem.url.includes("/original=true/")) {
                    let transcodedUrl = cardItem.url.replace(
                      "/original=true/",
                      "/transcode=true,width=450,optimized=true/",
                    );
                    const extIndex = transcodedUrl.lastIndexOf(".");
                    if (extIndex > transcodedUrl.lastIndexOf("/")) {
                      videoSrc = transcodedUrl.substring(0, extIndex) + ".webm";
                    } else {
                      videoSrc = transcodedUrl;
                    }
                  } else {
                    const videoUrl = new URL(cardItem.url);
                    let videoSegments = videoUrl.pathname
                      .split("/")
                      .filter(
                        (videoSegment) =>
                          !videoSegment.startsWith("width=") &&
                          !videoSegment.startsWith("height="),
                      );
                    let videoFile = videoSegments.pop();
                    videoFile =
                      videoFile.substring(0, videoFile.lastIndexOf(".")) + ".webm";
                    const videoPath =
                      videoSegments.join("/") +
                      "/transcode=true,width=450,optimized=true/" +
                      videoFile;
                    videoSrc = new URL(videoUrl.origin + videoPath).toString();
                  }
                  mediaEl.src = videoSrc;
                } catch (videoErr) {
                  mediaEl.src = cardItem.url;
                }
                mediaEl.addEventListener("loadedmetadata", relayout);
              } else {
                mediaEl = document.createElement("img");
                let thumbUrl = cardItem.thumbnail_url || cardItem.url;
                if (!cardItem.thumbnail_url && cardItem.url) {
                  try {
                    if (cardItem.url.includes("/original=true/")) {
                      thumbUrl = cardItem.url.replace(
                        "/original=true/",
                        "/width=320/",
                      );
                    } else {
                      const thumbParsedUrl = new URL(cardItem.url);
                      const thumbParts = thumbParsedUrl.pathname.split("/");
                      const thumbWidthIndex = thumbParts.findIndex((thumbPart) =>
                        thumbPart.startsWith("width="),
                      );
                      if (thumbWidthIndex !== -1) {
                        thumbParts[thumbWidthIndex] = "width=320";
                        thumbParsedUrl.pathname = thumbParts.join("/");
                        thumbUrl = thumbParsedUrl.toString();
                      }
                    }
                  } catch (thumbErr) {
                    thumbUrl = cardItem.url;
                  }
                }
                mediaEl.crossOrigin = "anonymous"; // 允许把缩略图绘制到 canvas 生成马赛克
                mediaEl.src = thumbUrl;
                mediaEl.onload = () => {
                  relayout();
                  attachCivitaiNsfwMosaic(card, mediaEl);
                };
                mediaEl.onerror = () => {
                  if (mediaEl.crossOrigin) {
                    mediaEl.removeAttribute("crossorigin");
                    mediaEl.src = thumbUrl;
                  }
                };
              }
              mediaEl.title = "Click to select";
              mediaEl.loading = "lazy";
              card.appendChild(mediaEl);
              if (mediaEl.tagName === "IMG" && mediaEl.complete && mediaEl.naturalWidth) {
                attachCivitaiNsfwMosaic(card, mediaEl);
              }
              const cardActions = document.createElement("div");
              cardActions.className = "lywma-civitai-card-actions";
              const cardLeftActions = document.createElement("div");
              cardLeftActions.className = "lywma-civitai-card-left-actions";
              cardLeftActions.style.display = "flex";
              cardLeftActions.style.gap = "5px";
              const cardFavButton = document.createElement("button");
              cardFavButton.className = "lywma-civitai-card-btn sg-fav-btn";
              cardFavButton.innerHTML = "★";
              cardFavButton.title = "Toggle Favorite";
              if (favoriteIds.has(String(cardItem.id))) {
                cardFavButton.classList.add("favorited");
              }
              cardFavButton.addEventListener("click", async (favBtnEvt) => {
                favBtnEvt.stopPropagation();
                favBtnEvt.preventDefault();
                const itemId = String(cardItem.id);
                const wasFav = favoriteIds.has(itemId);
                if (wasFav) {
                  favoriteIds.delete(itemId);
                  delete favoritesById[itemId];
                  cardFavButton.classList.remove("favorited");
                } else {
                  favoriteIds.add(itemId);
                  favoritesById[itemId] = cardItem;
                  cardFavButton.classList.add("favorited");
                }
                const togglePayload = {
                  item: cardItem,
                };
                const toggleResponse = await maFetch("/malora_civitai/toggle_favorite", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify(togglePayload),
                });
                /* 开了 C 站收藏同步时，后端会顺手把这次 ★ 写到 C 站收藏夹；
                   写失败了本地收藏照样生效，这里只提醒一声 */
                try {
                  const toggleResult = await toggleResponse.json();
                  if (toggleResult.sync_error) {
                    alert("本地收藏已更新，但未能同步到 C 站：" + toggleResult.sync_error);
                  }
                } catch (toggleError) {}
                /* 收藏变了：作废前端的收藏版本号复用窗口，下一次进收藏视图
                   一定重新查版本，拿最新列表（普通视图里收藏也算）。 */
                maSpace.SGFeed?.invalidateFavoritesVersion?.();
                if (currentFilters.showFavorites) {
                  if (wasFav) {
                    /* 收藏模式下取消收藏：后端已删，强制回源重载，保证该图彻底消失、
                       卡片重新铺满。收藏列表本来就不进 sg_feed 的列表缓存，无需清缓存
                       （也避免顺手把普通模型列表的缓存一起清掉）。 */
                    card.remove();
                    nextPage = null;
                    loadPage(null, true);
                  } else {
                    /* 收藏模式下新增收藏：只刷标签列表是不够的，网格里根本没有这张新图。
                       强制回源重载；后端已按收藏时间倒序，它会出现在最前面。 */
                    loadFavoriteTags();
                    nextPage = null;
                    loadPage(null, true);
                  }
                }
                /* 非收藏模式：取消收藏只把 ★ 变灰，卡片保留（与原来一致）。 */
              });
              cardLeftActions.appendChild(cardFavButton);
              const civitaiResources =
                (cardItem.meta &&
                  (cardItem.meta.civitaiResources || cardItem.meta.resources)) ||
                [];
              if (civitaiResources.length > 0) {
                const findModelsBtn = document.createElement("button");
                findModelsBtn.className = "lywma-civitai-card-btn";
                findModelsBtn.innerHTML = GEM_ICON;
                findModelsBtn.title = "Find Models";
                findModelsBtn.addEventListener("click", (findModelsEvt) => {
                  findModelsEvt.stopPropagation();
                  findModelsEvt.preventDefault();
                  openResourcesModal(civitaiResources);
                });
                cardLeftActions.appendChild(findModelsBtn);
              }
              const openCivitaiBtn = document.createElement("button");
              openCivitaiBtn.className = "lywma-civitai-card-btn";
              openCivitaiBtn.innerHTML = LINK_ICON;
              openCivitaiBtn.title = "Open on Civitai";
              openCivitaiBtn.addEventListener("click", (openCivitaiEvt) => {
                openCivitaiEvt.stopPropagation();
                openCivitaiEvt.preventDefault();
                window.open(
                  "https://civitai.red/images/" + cardItem.id,
                  "_blank",
                );
              });
              cardLeftActions.appendChild(openCivitaiBtn);
              cardActions.appendChild(cardLeftActions);
              const cardRightActions = document.createElement("div");
              cardRightActions.style.display = "flex";
              cardRightActions.style.gap = "5px";
              if (cardItem.meta && cardItem.meta.comfy) {
                const loadWorkflowBtn = document.createElement("button");
                loadWorkflowBtn.className = "lywma-civitai-card-btn sg-wf-btn";
                loadWorkflowBtn.innerHTML = WORKFLOW_ICON;
                loadWorkflowBtn.title = "Load ComfyUI Workflow";
                loadWorkflowBtn.addEventListener("click", (loadWorkflowEvt) => {
                  loadWorkflowEvt.stopPropagation();
                  loadWorkflowEvt.preventDefault();
                  let workflowRaw = cardItem.meta.comfy;
                  if (typeof workflowRaw !== "string") {
                    workflowRaw = JSON.stringify(workflowRaw);
                  }
                  try {
                    let workflowParsed;
                    try {
                      workflowParsed = JSON.parse(workflowRaw);
                    } catch (workflowParseErr) {
                      if (workflowParseErr instanceof SyntaxError) {
                        console.warn(
                          "CivitaiGallery: Initial parse failed, attempting to sanitize and re-parse.",
                          workflowParseErr,
                        );
                        const workflowSanitized = workflowRaw.replace(
                          /:\s*(undefined|NaN)/g,
                          ": null",
                        );
                        workflowParsed = JSON.parse(workflowSanitized);
                      } else {
                        throw workflowParseErr;
                      }
                    }
                    const workflowData = workflowParsed.workflow || workflowParsed;
                    if (
                      typeof workflowData === "object" &&
                      workflowData !== null &&
                      Array.isArray(workflowData.nodes) &&
                      Array.isArray(workflowData.links)
                    ) {
                      comfyApp.loadGraphData(workflowData);
                    } else {
                      throw new Error(
                        "Parsed data does not appear to be a valid ComfyUI workflow.",
                      );
                    }
                  } catch (workflowErr) {
                    alert(
                      "Error parsing or loading ComfyUI workflow: " + workflowErr,
                    );
                    console.error(
                      "Error parsing or loading ComfyUI workflow:",
                      workflowErr,
                      "Raw data:",
                      cardItem.meta.comfy,
                    );
                  }
                });
                cardRightActions.appendChild(loadWorkflowBtn);
              }
              if (cardItem.type === "video" && cardItem.url) {
                const videoCheckPayload = {
                  url: cardItem.url,
                };
                api
                  .fetchApi("/malora_civitai/check_video_workflow", {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                    },
                    body: JSON.stringify(videoCheckPayload),
                  })
                  .then((videoCheckResponse) => videoCheckResponse.json())
                  .then((videoCheckData) => {
                    if (videoCheckData.has_workflow) {
                      const videoWorkflowBtn = document.createElement("button");
                      videoWorkflowBtn.className = "lywma-civitai-card-btn sg-wf-btn";
                      videoWorkflowBtn.innerHTML = WORKFLOW_ICON;
                      videoWorkflowBtn.title = "Load ComfyUI Workflow from Video";
                      videoWorkflowBtn.addEventListener("click", async (videoWorkflowEvt) => {
                        videoWorkflowEvt.stopPropagation();
                        videoWorkflowEvt.preventDefault();
                        /* 临时状态保持原版 emoji */
                        videoWorkflowBtn.textContent = "⏳";
                        try {
                          const videoResponse = await maFetch(
                            "/malora_civitai/get_video_for_workflow?url=" +
                              encodeURIComponent(cardItem.url),
                          );
                          if (!videoResponse.ok) {
                            throw new Error(
                              "Failed to fetch video: " + videoResponse.statusText,
                            );
                          }
                          const videoBlob = await videoResponse.blob();
                          let videoFileName = "video.mp4";
                          try {
                            const videoNameParts = new URL(cardItem.url).pathname.split(
                              "/",
                            );
                            videoFileName = videoNameParts[videoNameParts.length - 1] || videoFileName;
                          } catch (videoNameErr) {}
                          const videoFile2 = new File([videoBlob], videoFileName, {
                            type: videoBlob.type,
                          });
                          comfyApp.handleFile(videoFile2);
                          setTimeout(() => {
                            videoWorkflowBtn.innerHTML = WORKFLOW_ICON;
                          }, 1500);
                        } catch (videoErr2) {
                          console.error(
                            "Failed to load workflow from video:",
                            videoErr2,
                          );
                          alert(
                            "Failed to load workflow from video: " +
                              videoErr2.message,
                          );
                          videoWorkflowBtn.innerHTML = "❌";
                        }
                      });
                      cardRightActions.appendChild(videoWorkflowBtn);
                    }
                  })
                  .catch((videoCheckErr) => {
                    console.error(
                      "CivitaiGallery: Error checking video for workflow:",
                      videoCheckErr,
                    );
                  });
              }
              if (cardItem.type === "video") {
                const playBtn = document.createElement("button");
                playBtn.className = "lywma-civitai-card-btn";
                playBtn.innerHTML = "▶️";
                playBtn.title = "Play Video";
                playBtn.addEventListener("click", (playEvt) => {
                  playEvt.stopPropagation();
                  playEvt.preventDefault();
                  const allCards = Array.from(
                    cardholder.querySelectorAll(".lywma-civitai-card"),
                  );
                  const allItems = allCards.map((listedCard) => listedCard.civitaiItem);
                  const playItem = card.civitaiItem;
                  const playIndex = allItems.findIndex(
                    (listedItem) => listedItem.id === playItem.id,
                  );
                  if (playIndex !== -1) {
                    showMediaAtIndex(playIndex, allItems);
                  }
                });
                cardRightActions.appendChild(playBtn);
              }
              cardActions.appendChild(cardRightActions);
              card.appendChild(cardActions);
              if (currentFilters.showFavorites) {
                const cardFavTagsWrap = document.createElement("div");
                cardFavTagsWrap.className = "lywma-civitai-card-fav-tags";
                const cardFavTagList = document.createElement("div");
                cardFavTagList.className = "lywma-civitai-fav-tag-list";
                cardFavTagsWrap.appendChild(cardFavTagList);
                card.appendChild(cardFavTagsWrap);
                renderCardTags(card);
                /* ✏️ 编辑提示词角标已按用户要求移除 */
              }
              if (cardItem.type === "video") {
                card.addEventListener("mouseenter", (enterEvt) => {
                  const enterVideo = enterEvt.currentTarget.querySelector("video");
                  if (enterVideo) {
                    enterVideo.play();
                  }
                });
                card.addEventListener("mouseleave", (leaveEvt) => {
                  const leaveVideo = leaveEvt.currentTarget.querySelector("video");
                  if (leaveVideo) {
                    leaveVideo.pause();
                  }
                });
              }
              return card;
            };
            /* 暴露给「历史」浮层：用同一个构造器渲染历史卡片，按钮/交互与正常图完全一致 */
            try { maSpace.__sgCivitaiBuildCard = buildCard; } catch (e) { /* 忽略 */ }
            responseItems.forEach((pageItem) => {
              /* 历史模式：不过滤（历史图可能没有 prompt/视频标记），直接用真实卡片渲染 */
              const pageCard = buildCard(pageItem, historyOnly ? { skipFilter: true } : undefined);
              if (pageCard) {
                cardholder.appendChild(pageCard);
                if (lastSelectedItem && lastSelectedItem.id === pageItem.id) {
                  pageCard.classList.add("selected");
                }
              }
            });
            const isFirstPage = !cursor || (filters.showFavorites && cursor === 1);
            if (isFirstPage) {
              cardholder.dataset.checkOnLayout = "true";
            }
            if (!cursor && lastSelectedItem && !cardholder.querySelector(".selected")) {
              const existingCard = Array.from(
                cardholder.querySelectorAll(".lywma-civitai-card"),
              ).find((existingCard2) => existingCard2.civitaiItem.id === lastSelectedItem.id);
              if (existingCard) {
                existingCard.classList.add("selected");
              } else {
                const restoredCard = buildCard(lastSelectedItem);
                if (restoredCard) {
                  restoredCard.classList.add("selected");
                  cardholder.prepend(restoredCard);
                }
              }
            }
            requestAnimationFrame(relayout);
            if (historyOnly) {
              /* 历史不分页：禁用游标，避免滚动时继续拉普通图库 */
              nextPage = null;
            } else if (filters.showFavorites) {
              const pageMetadata = responseData.metadata;
              if (pageMetadata && pageMetadata.currentPage < pageMetadata.totalPages) {
                nextPage = pageMetadata.currentPage + 1;
              } else {
                nextPage = null;
              }
            } else {
              nextPage = responseData.metadata?.nextCursor;
            }
          } catch (loadErr) {
            /* 首屏失败才整块显示错误；往后翻页失败只记日志，已加载的卡片保留 */
            if (cursor && !(filters.showFavorites && cursor === 1)) {
              console.error("CivitaiGallery: 加载下一页失败:", loadErr);
            } else {
              cardholder.innerHTML =
                '<p style="color:red;">Error: ' + loadErr.message + "</p>";
            }
          } finally {
            isLoading = false;
          }
        };
        /* 「工作流」开关：服务端真实筛选，切换后从头重新拉数据（清空游标），
           让卡片按筛选结果重新铺满网格。panel 侧派发 sg-workflow-change。 */
        rootEl.addEventListener("sg-workflow-change", () => {
          nextPage = null;
          loadPage(null);
        });
        /* 「历史」模式开关：同工作流模式，切换后清空游标从头重新拉数据 */
        rootEl.addEventListener("sg-history-change", () => {
          nextPage = null;
          loadPage(null);
        });
        const pollDownloadProgress = (pollVersionId, pollTaskId, pollItemEl) => {
          const pollDownloadBtn = pollItemEl.querySelector(
            ".lywma-civitai-resource-download-btn:not(.lywma-civitai-resource-cancel-btn)",
          );
          const pollCancelBtn = pollItemEl.querySelector(".lywma-civitai-resource-cancel-btn");
          const pollProgressWrap = pollItemEl.querySelector(".progress-container");
          const pollProgressBar = pollItemEl.querySelector(".progress-bar");
          const pollProgressText = pollItemEl.querySelector(".progress-text");
          const pollIntervalId = setInterval(async () => {
            try {
              const pollResponse = await maFetch(
                "/malora_civitai/download_progress?task_id=" + pollTaskId,
              );
              if (!pollResponse.ok) {
                throw new Error("HTTP error! status: " + pollResponse.status);
              }
              const pollData = await pollResponse.json();
              if (
                pollData.status === "downloading" ||
                pollData.status === "cancelling"
              ) {
                const pollPercent =
                  pollData.total_size > 0
                    ? ((pollData.progress / pollData.total_size) * 100).toFixed(1)
                    : 0;
                pollProgressBar.style.width = pollPercent + "%";
                const pollDoneMb = (pollData.progress / 1024 / 1024).toFixed(2);
                const pollTotalMb = (pollData.total_size / 1024 / 1024).toFixed(2);
                pollProgressText.textContent =
                  pollData.status === "cancelling"
                    ? "Cancelling..."
                    : pollPercent + "% (" + pollDoneMb + "MB / " + pollTotalMb + "MB)";
              } else {
                clearInterval(pollIntervalId);
                if (activeResourceDownloads[pollVersionId]) {
                  delete activeResourceDownloads[pollVersionId];
                }
                pollProgressWrap.style.display = "none";
                pollCancelBtn.style.display = "none";
                pollDownloadBtn.style.display = "inline-block";
                pollDownloadBtn.disabled = true;
                if (pollData.status === "completed") {
                  pollDownloadBtn.textContent = "Done";
                  pollDownloadBtn.style.backgroundColor = "#555";
                } else if (pollData.status === "cancelled") {
                  pollDownloadBtn.textContent = "Cancelled";
                  pollDownloadBtn.style.backgroundColor = "#d9534f";
                  setTimeout(() => {
                    pollDownloadBtn.textContent = "Download";
                    pollDownloadBtn.style.backgroundColor = "";
                    pollDownloadBtn.disabled = false;
                  }, 2000);
                } else {
                  pollDownloadBtn.textContent = "Error";
                  pollDownloadBtn.style.backgroundColor = "#d9534f";
                }
              }
            } catch (pollErr) {
              console.error("Error polling progress:", pollErr);
              clearInterval(pollIntervalId);
              if (activeResourceDownloads[pollVersionId]) {
                delete activeResourceDownloads[pollVersionId];
              }
              pollProgressWrap.style.display = "none";
              pollCancelBtn.style.display = "none";
              pollDownloadBtn.style.display = "inline-block";
              pollDownloadBtn.disabled = false;
              pollDownloadBtn.textContent = "Error";
              pollDownloadBtn.style.backgroundColor = "#d9534f";
            }
          }, 1000);
          return pollIntervalId;
        };
        const startResourceDownload = async ({
          versionId: downloadVersionId,
          type: downloadType,
          itemEl: downloadEl,
        }) => {
          const downloadButton = downloadEl.querySelector(
            ".lywma-civitai-resource-download-btn:not(.lywma-civitai-resource-cancel-btn)",
          );
          const cancelButton = downloadEl.querySelector(".lywma-civitai-resource-cancel-btn");
          const progressWrap = downloadEl.querySelector(".progress-container");
          downloadButton.style.display = "none";
          cancelButton.style.display = "inline-block";
          progressWrap.style.display = "flex";
          try {
            const downloadPayload = {
              version_id: downloadVersionId,
              type: downloadType,
            };
            const downloadResponse = await maFetch(
              "/malora_civitai/download_model",
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                },
                body: JSON.stringify(downloadPayload),
              },
            );
            if (downloadResponse.status === 401) {
              document.getElementById(
                "lywma-global-civitai-apikey-modal",
              ).style.display = "flex";
              pendingDownloadAfterKey = {
                versionId: downloadVersionId,
                type: downloadType,
                itemEl: downloadEl,
              };
              downloadButton.style.display = "inline-block";
              cancelButton.style.display = "none";
              progressWrap.style.display = "none";
              return;
            }
            const downloadData = await downloadResponse.json();
            if (downloadData.status === "starting") {
              const downloadTaskId = downloadData.task_id;
              const downloadInterval = pollDownloadProgress(downloadVersionId, downloadTaskId, downloadEl);
              const downloadRecord = {
                taskId: downloadTaskId,
                intervalId: downloadInterval,
              };
              activeResourceDownloads[downloadVersionId] = downloadRecord;
              cancelButton.onclick = async () => {
                const cancelPayload = {
                  task_id: downloadTaskId,
                };
                await maFetch("/malora_civitai/cancel_download", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify(cancelPayload),
                });
              };
            } else if (downloadData.status === "already_exists") {
              downloadButton.textContent = "Exists";
              downloadButton.style.backgroundColor = "#555";
              downloadButton.disabled = true;
              downloadButton.style.display = "inline-block";
              cancelButton.style.display = "none";
              progressWrap.style.display = "none";
            } else {
              throw new Error(downloadData.message || "Failed to start download.");
            }
          } catch (downloadErr) {
            console.error("Download initiation failed:", downloadErr);
            downloadButton.textContent = "Error";
            downloadButton.style.backgroundColor = "#d9534f";
            downloadButton.style.display = "inline-block";
            cancelButton.style.display = "none";
            progressWrap.style.display = "none";
          }
        };
        const openResourcesModal = async (resources) => {
          const resourcesModal = document.getElementById(
            "lywma-global-civitai-resources-modal",
          );
          const resourcesListEl = resourcesModal.querySelector(".lywma-civitai-resources-list");
          resourcesListEl.innerHTML = "<p>Checking file status...</p>";
          resourcesModal.style.display = "flex";
          try {
            const resourceInfoPayload = {
              resources: resources,
            };
            const resourceInfoResponse = await maFetch(
              "/malora_civitai/get_resource_info",
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                },
                body: JSON.stringify(resourceInfoPayload),
              },
            );
            const resourceInfoData = await resourceInfoResponse.json();
            resourcesListEl.innerHTML = "";
            if (!resourceInfoData || resourceInfoData.length === 0) {
              resourcesListEl.innerHTML = "<p>No resources found in metadata.</p>";
            } else {
              resourceInfoData.forEach((resourceInfo) => {
                const resourceItemEl = document.createElement("div");
                resourceItemEl.className = "lywma-civitai-resource-item";
                const resourceName =
                  resourceInfo.modelName ||
                  resourceInfo.name ||
                  "Version ID: " + resourceInfo.modelVersionId;
                const resourceType = resourceInfo.modelType || resourceInfo.type || "Unknown";
                const resourceSizeText = resourceInfo.fileSizeKB
                  ? (resourceInfo.fileSizeKB / 1024).toFixed(2) + " MB"
                  : "N/A";
                const resourceDateText = resourceInfo.publishedAt
                  ? new Date(resourceInfo.publishedAt).toLocaleDateString()
                  : "N/A";
                let downloadButtonHtml = "";
                let cancelButtonHtml =
                  '<button class="lywma-civitai-resource-download-btn lywma-civitai-resource-cancel-btn">Cancel</button>';
                if (resourceInfo.modelVersionId) {
                  if (resourceInfo.exists) {
                    downloadButtonHtml =
                      '<button class="lywma-civitai-resource-download-btn" disabled style="background-color: #555;">Exists</button>';
                  } else {
                    downloadButtonHtml =
                      '<button class="lywma-civitai-resource-download-btn" data-version-id="' +
                      resourceInfo.modelVersionId +
                      '" data-type="' +
                      resourceType +
                      '">Download</button>';
                  }
                }
                resourceItemEl.innerHTML =
                  '\n                                    <div class="lywma-civitai-resource-info">\n                                        <span class="lywma-civitai-resource-name">' +
                  resourceName +
                  '</span>\n                                        <span class="lywma-civitai-resource-type">\n                                            ' +
                  resourceType +
                  '\n                                            <span style="font-size: 0.9em; color: #ccc; margin-left: 10px;">\n                                                Created: ' +
                  resourceDateText +
                  '\n                                            </span>\n                                            <span style="font-size: 0.9em; color: #ccc; margin-left: 10px;">\n                                                ' +
                  resourceSizeText +
                  '\n                                            </span>\n                                        </span>\n                                    </div>\n                                    <div class="progress-container">\n                                        <div class="progress-bar-bg"><div class="progress-bar"></div></div>\n                                        <span class="progress-text">0%</span>\n                                    </div>\n                                    ' +
                  downloadButtonHtml +
                  "\n                                    " +
                  cancelButtonHtml +
                  "\n                                ";
                resourcesListEl.appendChild(resourceItemEl);
                const resourceVersionId = resourceInfo.modelVersionId;
                if (resourceVersionId) {
                  const activeDownload = activeResourceDownloads[resourceVersionId];
                  if (activeDownload && activeDownload.taskId) {
                    const resourceDownloadBtn = resourceItemEl.querySelector(
                      ".lywma-civitai-resource-download-btn:not(.lywma-civitai-resource-cancel-btn)",
                    );
                    const resourceCancelBtn = resourceItemEl.querySelector(
                      ".lywma-civitai-resource-cancel-btn",
                    );
                    const resourceProgressWrap = resourceItemEl.querySelector(".progress-container");
                    resourceDownloadBtn.style.display = "none";
                    resourceCancelBtn.style.display = "inline-block";
                    resourceProgressWrap.style.display = "flex";
                    resourceCancelBtn.onclick = async () => {
                      const resourceCancelPayload = {
                        task_id: activeDownload.taskId,
                      };
                      await maFetch("/malora_civitai/cancel_download", {
                        method: "POST",
                        headers: {
                          "Content-Type": "application/json",
                        },
                        body: JSON.stringify(resourceCancelPayload),
                      });
                    };
                    if (activeDownload.intervalId) {
                      clearInterval(activeDownload.intervalId);
                    }
                    activeDownload.intervalId = pollDownloadProgress(resourceVersionId, activeDownload.taskId, resourceItemEl);
                  }
                }
              });
            }
          } catch (resourceInfoErr) {
            resourcesListEl.innerHTML =
              '<p style="color:red;">Error checking file status: ' +
              resourceInfoErr.message +
              "</p>";
          }
        };
        cardholder.addEventListener("click", async (clickEvt) => {
          if (
            clickEvt.target.tagName !== "IMG" &&
            clickEvt.target.tagName !== "VIDEO"
          ) {
            return;
          }
          const clickedCard = clickEvt.target.parentElement;
          if (!clickedCard.classList.contains("lywma-civitai-card")) {
            return;
          }
          clickEvt.preventDefault();
          clickEvt.stopPropagation();
          const previouslySelected = cardholder.querySelector(".selected");
          if (previouslySelected) {
            previouslySelected.classList.remove("selected");
          }
          clickedCard.classList.add("selected");
          const clickedItem = clickedCard.civitaiItem;
          lastSelectedItem = clickedItem;
          const clickedFavEntry = favoritesById[clickedItem.id];
          const clickedPromptSaved = clickedFavEntry && clickedFavEntry.meta?.prompt_saved;
          const clickedSelectionItem = JSON.parse(JSON.stringify(clickedItem));
          if (clickedPromptSaved) {
            if (!clickedSelectionItem.meta) {
              clickedSelectionItem.meta = {};
            }
            clickedSelectionItem.meta.prompt = clickedFavEntry.meta.saved_prompt;
            clickedSelectionItem.meta.negativePrompt = clickedFavEntry.meta.saved_negativePrompt;
          }
          const clickedImageOutput = galleryNode.outputs.find(
            (clickedOutput) => clickedOutput.name === "image",
          );
          const clickedImageConnected =
            !!clickedImageOutput && !!clickedImageOutput.links && !!(clickedImageOutput.links.length > 0);
          const clickedSelection = {
            item: clickedSelectionItem,
            download_image: clickedImageConnected,
          };
          const clickedSelection2 = clickedSelection;
          const clickedSerialized = JSON.stringify(clickedSelection2);
          this.setProperty("selection_data", clickedSerialized);
          const clickedWidget = this.widgets.find(
            (clickedWidget2) => clickedWidget2.name === "selection_data",
          );
          if (clickedWidget) {
            clickedWidget.value = clickedSerialized;
          }
          saveUiState();
          if (editPromptToggle.checked) {
            openPromptEditor(this, clickedItem, clickedFavEntry);
          }
        });
        /* 双击卡片看大图已按用户要求取消（大图模式早就不要了）：不再绑定 dblclick，
           灯箱也不会被打开。下面 setupGlobalUI 建的灯箱 DOM 和 showMediaAtIndex 仅为
           视频播放按钮保留，面板层的 disableLightbox() 还会再兜一道。 */
        const reloadFavoritesAndState = async (forceReload) => {
          try {
            const favoritesResponse = await maFetch(
              "/malora_civitai/get_all_favorites_data",
              { cache: "no-store" },
            );
            const favoritesData = await favoritesResponse.json();
            favoritesById = favoritesData;
            favoriteIds = new Set(Object.keys(favoritesData));
          } catch (favoritesErr) {
            console.error("Error fetching favorites list", favoritesErr);
            favoriteIds = new Set();
            favoritesById = {};
          }
          try {
            const uiStateResponse = await maFetch(
              "/malora_civitai/get_ui_state?node_id=" +
                galleryNode.id +
                "&gallery_id=" +
                galleryNode.properties.civitai_gallery_unique_id,
            );
            const savedState = await uiStateResponse.json();
            if (savedState && Object.keys(savedState).length > 0) {
              controls.querySelectorAll(".lywma-civitai-filter").forEach((stateInput) => {
                const stateKey = stateInput.dataset.filterKey;
                if (stateKey in savedState) {
                  if (stateInput.type === "checkbox") {
                    stateInput.checked = savedState[stateKey];
                  } else if (stateKey === "nsfw") {
                    const savedNsfw =
                      nsfwLegacy[savedState[stateKey]] || savedState[stateKey];
                    stateInput.value = Object.values(nsfwMapping).includes(
                      savedNsfw,
                    )
                      ? savedNsfw
                      : nsfwDefault;
                  } else {
                    stateInput.value = savedState[stateKey];
                  }
                }
              });
              const stateFavTagsInput = favControls.querySelector(
                '[data-filter-key="fav_tags"]',
              );
              if ("fav_tags" in savedState) {
                stateFavTagsInput.value = savedState.fav_tags;
              }
              const stateModeBtn = favControls.querySelector(
                ".lywma-civitai-fav-tag-filter-mode-btn",
              );
              if ("fav_tag_mode" in savedState) {
                stateModeBtn.textContent = savedState.fav_tag_mode;
              }
              if (savedState.linkedFilter) {
                linkedFilter = savedState.linkedFilter;
                const { modelName: stateModelName, versionName: stateVersionName } = linkedFilter;
                if (!linkedFilterBanner) {
                  linkedFilterBanner = document.createElement("div");
                  linkedFilterBanner.style.cssText =
                    "width: 100%; margin-bottom: 5px; background-color: #353; padding: 4px; border-radius: 4px; font-size: 12px; order: -1;";
                  controls.prepend(linkedFilterBanner);
                }
                linkedFilterBanner.innerHTML =
                  "Displaying the model " +
                  stateModelName +
                  " (Version: " +
                  stateVersionName +
                  ') images... <button style="margin-left: 10px; font-size: 10px; cursor: pointer;">Clear Filter</button>';
                linkedFilterBanner.style.display = "block";
                linkedFilterBanner.querySelector("button").onclick = async () => {
                  linkedFilter = null;
                  linkedFilterBanner.style.display = "none";
                  await saveUiState();
                  reloadFavoritesAndState();
                };
              } else {
                linkedFilter = null;
                if (linkedFilterBanner) {
                  linkedFilterBanner.style.display = "none";
                }
              }
              /* NSFW 预览开关：默认不打码（按钮初始就带 active）。
                 只有用户亲手点过 👁️（showNsfwTouched）才按保存值恢复；
                 老状态没有这个字段，说明从来没点过，直接按新默认走，
                 不会因为旧的 showNsfw:false 又被打回模糊。 */
              const nsfwPreviewOn = savedState.showNsfwTouched
                ? !!savedState.showNsfw
                : true;
              nsfwToggleBtn.classList.toggle("active", nsfwPreviewOn);
              cardholder.classList.toggle("show-nsfw", nsfwPreviewOn);
              if ("editPrompt" in savedState) {
                editPromptToggle.checked = savedState.editPrompt;
              }
              if (savedState.lastSelectedItem) {
                lastSelectedItem = savedState.lastSelectedItem;
                const stateFavEntry = favoritesById[lastSelectedItem.id];
                const statePromptSaved = stateFavEntry && stateFavEntry.meta?.prompt_saved;
                const stateSelectionItem = JSON.parse(JSON.stringify(lastSelectedItem));
                if (statePromptSaved) {
                  if (!stateSelectionItem.meta) {
                    stateSelectionItem.meta = {};
                  }
                  stateSelectionItem.meta.prompt = stateFavEntry.meta.saved_prompt;
                  stateSelectionItem.meta.negativePrompt = stateFavEntry.meta.saved_negativePrompt;
                }
                const stateImageOutput = galleryNode.outputs.find(
                  (stateOutput) => stateOutput.name === "image",
                );
                const stateImageConnected =
                  !!stateImageOutput && !!stateImageOutput.links && !!(stateImageOutput.links.length > 0);
                const stateSelection = {
                  item: stateSelectionItem,
                  download_image: stateImageConnected,
                };
                const stateSelection2 = stateSelection;
                const stateSerialized = JSON.stringify(stateSelection2);
                galleryNode.setProperty("selection_data", stateSerialized);
                const stateWidget = galleryNode.widgets.find(
                  (stateWidget2) => stateWidget2.name === "selection_data",
                );
                if (stateWidget) {
                  stateWidget.value = stateSerialized;
                }
              } else {
                lastSelectedItem = null;
              }
            }
          } catch (restoreErr) {
            console.error("CivitaiGallery: Error restoring UI state", restoreErr);
          }
          const showFavoritesInput = controls.querySelector(
            '[data-filter-key="showFavorites"]',
          );
          if (showFavoritesInput.checked) {
            favControls.style.display = "flex";
            controls
              .querySelectorAll("select, input[type=text]")
              .forEach((favModeInput) => (favModeInput.disabled = true));
            await loadFavoriteTags();
            const favModeTags = Array.from(
              tagDropdown.querySelectorAll("input:checked"),
            ).map((favModeInput2) => favModeInput2.value);
            if (favModeTags.length > 0) {
              tagDisplay.textContent = favModeTags.join(", ");
            } else {
              tagDisplay.textContent = "Select Tags";
            }
          } else {
            favControls.style.display = "none";
            controls
              .querySelectorAll("select, input[type=text]")
              .forEach((normalModeInput) => (normalModeInput.disabled = false));
          }
          nextPage = null;
          /* 刷新按钮传 force：真回源。收藏模式在 loadPage 内部反正也会强制回源。 */
          loadPage(null, !!forceReload);
        };
        const refreshBtn = controls.querySelector("button");
        /* C 站个人收藏同步：按钮放在「刷新」之后（刷新按钮是按第一个 button 取的，别插到它前面）。
           只有在设置里开了同步才显示；点一下强制回源拉一次，结果显示在按钮上。 */
        const syncFavoritesBtn = document.createElement("button");
        syncFavoritesBtn.className = "lywma-civitai-fav-sync-btn";
        syncFavoritesBtn.title =
          "从 Civitai 账户拉取图片收藏，合并到本地收藏（只增不删）";
        syncFavoritesBtn.style.display = "none";
        refreshBtn.insertAdjacentElement("afterend", syncFavoritesBtn);
        let syncWasRunning = false;
        const renderSyncState = (state) => {
          syncFavoritesBtn.style.display = state.enabled ? "" : "none";
          syncFavoritesBtn.textContent = state.syncing
            ? "☁ 同步中…"
            : state.last
              ? state.last.error
                ? "☁ 同步失败"
                : "☁ 已同步 +" +
                  state.last.added +
                  (state.last.removed ? " -" + state.last.removed : "")
              : "☁ 同步C站收藏";
          /* 同步刚结束且成功（点按钮 / 设置里刚开启 都算）：重载一次，
             收藏页里直接出现新收藏，普通页里的 ★ 状态也跟着更新 */
          const finished = syncWasRunning && !state.syncing && state.last && !state.last.error;
          syncWasRunning = state.syncing;
          if (finished) {
            reloadFavoritesAndState();
          }
        };
        renderSyncState(civFavSync);
        civFavSync.subscribers.add(renderSyncState);
        syncFavoritesBtn.onclick = () => {
          civFavSync.sync();
        };
        const onRemovedBeforeSync = this.onRemoved;
        this.onRemoved = function () {
          civFavSync.subscribers.delete(renderSyncState);
          document.removeEventListener("click", closeTagDropdownOnOutsideClick);
          document.removeEventListener("keydown", onEscapeKey);
          return onRemovedBeforeSync?.apply(this, arguments);
        };
        const nsfwToggleBtn = controls.querySelector(".lywma-civitai-nsfw-toggle-btn");
        refreshBtn.onclick = () => {
          saveUiState();
          reloadFavoritesAndState(true);
        };
        nsfwToggleBtn.onclick = () => {
          const nsfwShown = nsfwToggleBtn.classList.toggle("active");
          cardholder.classList.toggle("show-nsfw", nsfwShown);
          nsfwToggleBtn.dataset.sgTouched = "1"; // 亲手点过：以后按保存值恢复
          saveUiState();
        };
        controls.querySelectorAll(".lywma-civitai-filter").forEach((changeInput) =>
          changeInput.addEventListener("change", () => {
            saveUiState();
            reloadFavoritesAndState();
          }),
        );
        favControls
          .querySelector(".lywma-civitai-fav-tag-filter-mode-btn")
          .addEventListener("click", (modeBtnEvt) => {
            modeBtnEvt.target.textContent =
              modeBtnEvt.target.textContent === "OR" ? "AND" : "OR";
            saveUiState();
            reloadFavoritesAndState();
          });
        clearTagsBtn.addEventListener("click", () => {
          tagDropdown
            .querySelectorAll("input:checked")
            .forEach((clearedCheckbox) => (clearedCheckbox.checked = false));
          applyTagFilter();
        });
        const multiselectArrow = tagMultiselect.querySelector(".lywma-civitai-fav-multiselect-arrow");
        tagDisplay.addEventListener("click", () => {
          const dropdownOpen = tagDropdown.style.display === "block";
          tagDropdown.style.display = dropdownOpen ? "none" : "block";
          multiselectArrow.classList.toggle("open", !dropdownOpen);
        });
        const closeTagDropdownOnOutsideClick = (outsideEvt) => {
          if (!tagMultiselect.contains(outsideEvt.target)) {
            tagDropdown.style.display = "none";
            multiselectArrow.classList.remove("open");
          }
        };
        document.addEventListener("click", closeTagDropdownOnOutsideClick);
        const onEscapeKey = (keyEvt) => {
          if (keyEvt.key === "Escape") {
            if (selectedCards.size > 0) {
              cardholder
                .querySelectorAll(".edit-selected")
                .forEach((editSelectedEl) => editSelectedEl.classList.remove("edit-selected"));
              selectedCards.clear();
              renderTagEditor();
            }
          }
        };
        document.addEventListener("keydown", onEscapeKey);
        cardholder.onscroll = () => {
          if (
            cardholder.scrollTop + cardholder.clientHeight >= cardholder.scrollHeight - 200 &&
            !isLoading &&
            nextPage
          ) {
            loadPage(nextPage);
          }
        };
        setTimeout(() => reloadFavoritesAndState(), 1);
        this.onResize = function (newSize) {
          const minHeight = 670;
          const minWidth = 510;
          if (newSize[1] < minHeight) {
            newSize[1] = minHeight;
          }
          if (newSize[0] < minWidth) {
            newSize[0] = minWidth;
          }
          if (rootEl) {
            const vueNodesMode = Boolean(
              window.LiteGraph?.vueNodesMode || comfyApp?.canvas?.vueNodesMode,
            );
            if (vueNodesMode) {
              let topOffset = rootEl.offsetTop;
              const titleShift = 40;
              if (topOffset < 20) {
                topOffset += titleShift;
              }
              const bottomPadding = 20;
              const galleryHeight = newSize[1] - topOffset - bottomPadding;
              rootEl.style.height = Math.max(100, galleryHeight) + "px";
              rootEl.style.width = "100%";
            } else {
              const titleHeight = window.LiteGraph?.NODE_TITLE_HEIGHT || 30;
              const slotHeight = window.LiteGraph?.NODE_SLOT_HEIGHT || 20;
              const inputCount = (this.inputs && this.inputs.length) || 0;
              const outputCount = (this.outputs && this.outputs.length) || 0;
              const slotCount = Math.max(inputCount, outputCount);
              const slotsHeight = slotCount * slotHeight;
              const chromeHeight = titleHeight + slotsHeight;
              const bottomMargin = 15;
              const galleryHeight2 = newSize[1] - chromeHeight - bottomMargin;
              rootEl.style.height = Math.max(100, galleryHeight2) + "px";
              rootEl.style.width = "100%";
            }
          }
        };
        this.onResize(this.size);
        requestAnimationFrame(() => {
          if (this.onResize) {
            this.onResize(this.size);
          }
        });
        return origCreated;
      };
      /* GitHub 图标已按用户要求移除 */
    }
  },
});
const lightbox = document.getElementById("lywma-global-civitai-lightbox");
const lightboxImg = lightbox.querySelector("img");
const lightboxVideo = lightbox.querySelector("video");
const prevButton = lightbox.querySelector(".lightbox-prev");
const nextButton = lightbox.querySelector(".lightbox-next");
let scale = 1;
let panning = false;
let pointX = 0;
let pointY = 0;
let start = {
  x: 0,
  y: 0,
};
let lightboxMediaList = [];
let lightboxCurrentIndex = -1;
function setTransform() {
  lightboxImg.style.transform =
    "translate(" + pointX + "px, " + pointY + "px) scale(" + scale + ")";
}
function resetLightboxState() {
  scale = 1;
  pointX = 0;
  pointY = 0;
  setTransform();
}
function showMediaAtIndex(mediaIndex, mediaList) {
  lightboxMediaList = mediaList;
  if (mediaIndex < 0 || mediaIndex >= lightboxMediaList.length) {
    return;
  }
  lightboxCurrentIndex = mediaIndex;
  const mediaItem = lightboxMediaList[mediaIndex];
  resetLightboxState();
  lightbox.style.display = "flex";
  if (mediaItem.type === "video") {
    lightboxImg.style.display = "none";
    lightboxVideo.style.display = "block";
    lightboxVideo.src = mediaItem.url;
  } else {
    lightboxVideo.style.display = "none";
    lightboxImg.style.display = "block";
    lightboxImg.src = mediaItem.url;
  }
  const dimensionsEl = lightbox.querySelector(".lightbox-dimensions");
  if (mediaItem.width && mediaItem.height) {
    dimensionsEl.textContent = mediaItem.width + " x " + mediaItem.height;
    dimensionsEl.style.display = "block";
  } else {
    dimensionsEl.style.display = "none";
  }
  prevButton.disabled = lightboxCurrentIndex === 0;
  nextButton.disabled = lightboxCurrentIndex === lightboxMediaList.length - 1;
}
prevButton.addEventListener("click", () =>
  showMediaAtIndex(lightboxCurrentIndex - 1, lightboxMediaList),
);
nextButton.addEventListener("click", () =>
  showMediaAtIndex(lightboxCurrentIndex + 1, lightboxMediaList),
);
lightboxImg.addEventListener("mousedown", (panStartEvt) => {
  panStartEvt.preventDefault();
  panning = true;
  lightboxImg.classList.add("panning");
  start = {
    x: panStartEvt.clientX - pointX,
    y: panStartEvt.clientY - pointY,
  };
});
window.addEventListener("mouseup", () => {
  panning = false;
  lightboxImg.classList.remove("panning");
});
window.addEventListener("mousemove", (panMoveEvt) => {
  if (!panning) {
    return;
  }
  panMoveEvt.preventDefault();
  pointX = panMoveEvt.clientX - start.x;
  pointY = panMoveEvt.clientY - start.y;
  setTransform();
});
lightbox.addEventListener("wheel", (wheelEvt2) => {
  if (lightboxImg.style.display === "none") {
    return;
  }
  wheelEvt2.preventDefault();
  const imageRect = lightboxImg.getBoundingClientRect();
  const wheelDelta = -wheelEvt2.deltaY;
  const previousScale = scale;
  scale *= wheelDelta > 0 ? 1.1 : 1 / 1.1;
  scale = Math.max(0.2, Math.min(scale, 15));
  const wheelX = wheelEvt2.clientX - imageRect.left;
  const wheelY = wheelEvt2.clientY - imageRect.top;
  pointX += wheelX * (1 - scale / previousScale);
  pointY += wheelY * (1 - scale / previousScale);
  setTransform();
});
const closeLightbox = () => {
  lightbox.style.display = "none";
  lightboxImg.src = "";
  lightboxVideo.pause();
  lightboxVideo.src = "";
};
lightbox
  .querySelector(".lightbox-close")
  .addEventListener("click", closeLightbox);
const lightboxContent = lightbox.querySelector(".lightbox-content");
lightboxContent.addEventListener("click", (lightboxClickEvt) => {
  if (lightboxClickEvt.target !== lightboxImg && lightboxClickEvt.target !== lightboxVideo) {
    closeLightbox();
  }
});
window.addEventListener("keydown", (lightboxKeyEvt) => {
  if (lightbox.style.display !== "flex") {
    return;
  }
  if (lightboxKeyEvt.key === "ArrowLeft") {
    lightboxKeyEvt.preventDefault();
    prevButton.click();
  } else if (lightboxKeyEvt.key === "ArrowRight") {
    lightboxKeyEvt.preventDefault();
    nextButton.click();
  } else if (lightboxKeyEvt.key === "Escape") {
    lightboxKeyEvt.preventDefault();
    closeLightbox();
  }
});
/* ==========================================================================
   C 站画廊 — 面板装配
   ---------------------------------------------------------------------------
   这一层只做三件事：
     1. 把节点里真实的面板建起来（civitai_panel.js）；
     2. 画布上的槽位文字改成中文（画布是 canvas 绘制，只能用 fillText 拦）；
     3. 让画廊 widget 在缩小视图时也不被 ComfyUI 隐藏。
   不再有：删标签文字、按文案做胶囊、压紫色、按结构猜控件 —— 那些启发式
   已经随旧皮肤一起删掉了，面板结构就是 civitai_panel.js 里的两行 DOM。
   ========================================================================== */
import civitaiPanel from "./civitai_panel.js?v=20261213d";
(function () {
  if (maSpace.__lywCivPanelBooted) {
    return;
  }
  maSpace.__lywCivPanelBooted = true;

  /* ComfyUI 默认会按缩放隐藏 DOM widget（options.hideOnZoom），画廊要常显 */
  function patchGalleryZoomWidgets() {
    try {
      const clear = (node) => {
        if (!node) {
          return;
        }
        const isGallery =
          node.comfyClass === "SuperCivitaiGalleryNode" ||
          node.type === "SuperCivitaiGalleryNode";
        if (!isGallery) {
          return;
        }
        for (const w of node.widgets || []) {
          if (w?.element && w.options && w.options.hideOnZoom) {
            w.options.hideOnZoom = false;
          }
        }
      };
      (window.app?.graph?._nodes || []).forEach(clear);
      const graph = window.app?.graph;
      if (graph && !graph.__sgZoomHooked) {
        graph.__sgZoomHooked = true;
        const orig = graph.onNodeAdded;
        graph.onNodeAdded = function (node) {
          try {
            clear(node);
          } catch (e) {
            /* 忽略 */
          }
          return orig?.apply(this, arguments);
        };
      }
    } catch (e) {
      /* 忽略 */
    }
  }
  /* 老面板兜底：上游原生控件在换上新面板（.sg-panel）之前一律不显示。
     以前面板模块一旦加载失败（多半是浏览器缓存新旧文件混用），原生控件就会露出来；
     现在最坏情况是工具条暂时空白，并在控制台报错，而不是回到老面板。 */
  function hideNativePanel() {
    if (document.getElementById("sg-civ-native-guard")) return;
    const style = document.createElement("style");
    style.id = "sg-civ-native-guard";
    style.textContent =
      ".lywma-civitai-gallery-controls:not(.sg-panel){visibility:hidden !important}" +
      ".lywma-civitai-favorites-controls-wrapper:not(.sg-panel){visibility:hidden !important}";
    (document.head || document.body).appendChild(style);
  }

  /* 面板没接管成功时反复重试（上游偶尔会重建控件），别让空白工具条一直留着 */
  function retryMount() {
    if (maSpace.__sgCivPanelRetry) return;
    maSpace.__sgCivPanelRetry = setInterval(() => {
      let pending = false;
      document.querySelectorAll(".lywma-civitai-gallery-container-wrapper").forEach((root) => {
        const c = root.querySelector(".lywma-civitai-gallery-controls");
        if (!c) return;
        if (c.classList.contains("sg-panel")) return;
        pending = true;
        try {
          civitaiPanel.mount(root);
        } catch (e) {
          console.error("[SuperGallery] C站面板接管失败:", e);
        }
      });
      if (!pending) {
        clearInterval(maSpace.__sgCivPanelRetry);
        maSpace.__sgCivPanelRetry = 0;
      }
    }, 700);
  }

  function boot() {
    // 插槽名由自己的节点本地化，不覆盖全局画布的方法。
    patchGalleryZoomWidgets();
    hideNativePanel();
    civitaiPanel.boot();
    retryMount();
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, {
      once: true,
    });
  } else {
    boot();
  }
})();

/* ============================================================================
 * Civitai 图片加载瘦身（本插件内置补丁，纯前端、无后端改动）
 *
 * Civitai 图片接口返回的 url 全是 /original=true/ 原图。实测同一张图：
 *   341KB → width=450 后 119KB；17MB → 172KB；4.6MB → 134KB（省 97%～99%）。
 * 卡片只有 200～300px 宽，一屏 40～50 张原图 = 上百 MB 下载 + 几十 MB/张的
 * 位图解码，这就是"打开久、二次加载慢、滚轮预加载迟钝"的根因。
 *
 * 这里在图片地址进入浏览器之前把变换段（original= / width=xxx）统一换成
 * /width=200/，再统一交给 theme/sg_feed.js：本地 /image_proxy（服务端 200px
 * WebP 磁盘缓存，与 D 站共用 py/shared/thumb_cache）+ 客户端 Cache API blob。
 * 两个画廊从此是同一条图片链路，宽度一致、缓存一致、显形节奏一致。
 * 宽高比不变，布局不受影响。全部图片统一 200px，不设大图模式。
 * 动图/视频（/anim=true/）、非 Civitai 图床的地址一律不动；
 * orchestration.civitai.com 的签名直链无法改写，保持原样。
 *
 * 开关（浏览器控制台，刷新生效）：
 *   maSpace.__LYW_SG_IMG_REWRITE = false       关闭补丁
 *   maSpace.__LYW_SG_IMG_WIDTH = 200           统一图片宽度
 * ========================================================================== */
(function () {
  "use strict";

  var IMG_HOSTS = ["image.civitai.com", "image.civitai.work"];
  var TRANSFORM_RE = /\/original=(?:true|false)\//;
  var HAS_WIDTH_RE = /\/width=\d+\//;
  var PROXY = "/malora_civitai/image_proxy";
  var MARK = "__lywSgImgPatched";
  function intFrom(value, fallback, min, max) {
    var n = Number(value);
    if (!isFinite(n)) {
      return fallback;
    }
    return Math.max(min, Math.min(max, Math.round(n)));
  }
  function smallWidth() {
    // 所有图片统一 200px：网格够清晰，流量最省，不设大图模式
    return intFrom(maSpace.__LYW_SG_IMG_WIDTH, 200, 32, 2048);
  }
  function isCivitaiOriginal(value) {
    if (typeof value !== "string") {
      return false;
    }
    var ok = IMG_HOSTS.some(function (h) {
      return value.indexOf("https://" + h + "/") === 0;
    });
    if (!ok) {
      return false;
    }
    if (value.indexOf("/anim=") !== -1) {
      return false;
    } // 动图不动
    // 已改写成代理 URL 的跳过，避免循环
    if (value.indexOf(PROXY) === 0 || value.indexOf("/" + PROXY) >= 0) {
      return false;
    }
    // 图片（original= 或已有的 width= 都要接管，统一到代理 200px）
    return TRANSFORM_RE.test(value) || HAS_WIDTH_RE.test(value);
  }
  function sizedUrl(original, width) {
    if (!isCivitaiOriginal(original)) {
      return null;
    }
    // 把 original= 或 width=xxx 都归一到 width=<width>，直连 CDN。
    // 图片缓存由 gallery_cache.js 的 Cache API 负责（24h），不走服务端代理。
    return original
      .replace(TRANSFORM_RE, "/width=" + width + "/")
      .replace(HAS_WIDTH_RE, "/width=" + width + "/");
  }
  function widthFor(img) {
    // 不再按显示尺寸升档，统一 200px
    return smallWidth();
  }
  function markImage(img) {
    try {
      if (!img.getAttribute("decoding")) {
        img.setAttribute("decoding", "async");
      }
    } catch (e) {
      /* 忽略 */
    }
  }

  /* 图片未就绪时先隐形（CSS 里 opacity:0），decode() 完成后同帧加 sg-img-ready
     显形（无淡入）。这样图没好时卡片那块什么都不显示（露出节点本色），
     不会出现"色块→图"的闪烁。参考"pendEntry + settleThumb + onload 显形"方案。 */
  function settleImage(img) {
    if (img.__sgShown) {
      return;
    } // 已显形过，不再隐藏（避免重复加载闪一下）
    if (img.__sgArmed) {
      return;
    } // 避免重复挂监听/计时器
    img.__sgArmed = true;
    img.classList.add("sg-img-pending"); // 图没好先隐形
    function show() {
      if (img.__sgShown) {
        return;
      }
      img.__sgShown = true;
      clearTimeout(img.__sgFallbackTimer);
      // 同一帧内：移除隐形、加显形（CSS 已 transition:none，无淡入）
      img.classList.remove("sg-img-pending");
      img.classList.add("sg-img-ready");
    } // 兜底：加载/解码卡住或异常时，最多 3 秒也强制显形，避免永久空白
    img.__sgFallbackTimer = setTimeout(show, 3000);
    // 已就绪（缓存命中且解码完成）直接显形
    if (img.complete && img.naturalWidth) {
      show();
      return;
    }
    // 用 load 事件（可靠；load 触发即图片可渲染）。error 也显形避免空白。
    img.addEventListener("load", show, {
      once: true,
    });
    img.addEventListener("error", show, {
      once: true,
    });
  }

  /* 统一图片链路：交给 theme/sg_feed.js —— 本地 /image_proxy（服务端 200px WebP
     磁盘缓存，与 D 站同一个 thumb_cache 目录）+ 客户端 Cache API blob，
     两站同一套"先隐形、解码完显形"。取不到 feed 时退回直连。 */
  function loadCached(img, url) {
    var feed = maSpace.SGFeed;
    if (feed && typeof feed.loadImage === "function") {
      try {
        feed.loadImage(img, {
          site: "civitai",
          url: url,
          width: smallWidth(),
        });
        markImage(img);
        return;
      } catch (e) {
        /* 落到直连兜底 */
      }
    }
    settleImage(img);
    img.setAttribute("src", url);
  }
  function install() {
    if (maSpace[MARK]) {
      return;
    }
    maSpace[MARK] = true;

    /* 2) 兜底：innerHTML / 模板字符串插入的 <img> */
    var scheduled = false;
    function sweep() {
      scheduled = false;
      if (maSpace.__LYW_SG_IMG_REWRITE === false) {
        return;
      }
      var imgs = document.querySelectorAll(
        '.lywma-civitai-gallery img[src*="image.civitai.com"], .lywma-civitai-gallery img[src*="image.civitai.work"]',
      );
      for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        // 已经交给 sg_feed.loadImage 接管（或正在异步加载）的图直接跳过：
        // 代理 URL 里也含 image.civitai.com 字样，以前每张图都会被重新检查一遍。
        if (img.__sgFeedKey || img.hasAttribute("data-sg-loading")) {
          continue;
        }
        var current = img.getAttribute("src") || "";
        if (isCivitaiOriginal(current)) {
          var sized = sizedUrl(current, widthFor(img));
          if (sized) {
            loadCached(img, sized);
          }
        }
      }
    }
    function queueSweep(delay) {
      if (scheduled) {
        return;
      }
      scheduled = true;
      if (delay) {
        setTimeout(sweep, delay);
      } else if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(sweep);
      } else {
        setTimeout(sweep, 16);
      }
    }
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var record = records[i];
        if (record.type === "attributes") {
          queueSweep(0);
          return;
        }
        var nodes = record.addedNodes || [];
        for (var j = 0; j < nodes.length; j++) {
          var node = nodes[j];
          if (node.nodeType !== 1) {
            continue;
          }
          if (
            node.tagName === "IMG" ||
            (node.querySelector && node.querySelector("img"))
          ) {
            queueSweep(0);
            return;
          }
        }
      }
    });
    function attach() {
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src"],
      });
      queueSweep(0);
    }
    if (document.body) {
      attach();
    } else {
      document.addEventListener("DOMContentLoaded", attach, {
        once: true,
      });
    }
  }
  install();
})();
