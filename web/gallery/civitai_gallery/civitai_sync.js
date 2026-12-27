/**
 * C 站「图片收藏」同步 — 状态层
 *
 * 单独成文件的原因：它被画廊主体（civitai_gallery.js）和面板（civitai_panel.js）共用，
 * 以前放在主体里、由面板跨文件 import，浏览器缓存新旧版本混用时（新面板 + 旧主体）
 * 会因为找不到导出而让整个面板模块加载失败，露出老面板。
 */
import { api } from "/scripts/api.js";
import { installGalleryI18n } from "../global/gallery_i18n.js";
installGalleryI18n();

/* --- C 站「图片收藏」同步 ----------------------------------------------------
   设置界面在 civitai_panel.js 的「C站设置」弹窗（工具条上的齿轮）里，这里只管状态与请求。
   调用方：civitai_gallery.js（画廊卡片上的同步按钮）、civitai_panel.js（设置弹窗）。
   浏览器的 civitai 登录态在 ComfyUI 里用不了（不同源、Cookie 读不到），所以必须用 API Key。 */
export const civFavSync = {
  enabled: false,
  hasKey: false,
  collections: [],      // C 站账户下自己的图片收藏夹 [{id, name}]
  collectionId: null,   // 设置里明确选过的收藏夹；null = 自动
  collectionName: "",
  localPending: 0,      // 本地还没上传到 C 站收藏夹的图片数
  syncing: false,
  last: null,           // 上次同步结果 {added, removed, error}
  uploadResult: null,   // 上次上传结果 {uploaded, skipped, failed, error}
  uploading: false,
  subscribers: new Set(),
  _emit() {
    for (const fn of this.subscribers) {
      try {
        fn(this);
      } catch (e) {
        /* 单个订阅者出错不影响其它订阅者 */
      }
    }
  },
  /* 状态以后端 config.json 为准：每次打开弹窗 / 保存后都重新拉一遍 */
  async load() {
    try {
      const res = await api.fetchApi(
        "/super_civitai_gallery/get_sync_settings",
        { cache: "no-store" },
      );
      const data = await res.json();
      this.enabled = !!data.sync_enabled;
      this.hasKey = !!data.has_api_key;
      this.collections = data.collections || [];
      this.collectionId = data.collection_id || null;
      this.collectionName = data.collection || "";
      this.localPending = data.local_pending || 0;
    } catch (e) {
      console.error("CivitaiGallery: 读取 C 站设置失败", e);
    }
    this._emit();
    return this;
  },
  save(body) {
    return api.fetchApi("/super_civitai_gallery/save_sync_settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  },
  /* 开 / 关同步；失败时抛错（没 Key 时后端拒绝开启） */
  async setEnabled(on) {
    const res = await this.save({ sync_enabled: !!on });
    if (!res.ok) {
      let reason = "HTTP " + res.status;
      try {
        reason = (await res.json()).reason || reason;
      } catch (e) {
        /* 保留 HTTP 状态码 */
      }
      throw new Error(
        reason === "API_KEY_MISSING" ? "请先在下方保存 Civitai API Key" : "保存失败（" + reason + "）",
      );
    }
    await this.load();
    // 刚开启：立刻对一次账，结果通过订阅者显示在同步按钮 / 弹窗上
    if (on) {
      this.sync();
    }
    return true;
  },
  /* 上传本地收藏：把画廊里还没进 C 站收藏夹的图补上去（只在设置弹窗里手动点）。
     借用 syncing 状态：结束后订阅者会像同步结束那样重载列表 */
  async upload() {
    if (this.syncing) {
      return null;
    }
    this.syncing = true;
    this.uploading = true;
    this._emit();
    let result;
    try {
      const res = await api.fetchApi(
        "/super_civitai_gallery/upload_local_favorites",
        { method: "POST" },
      );
      const data = await res.json();
      result = res.ok
        ? data
        : { uploaded: 0, skipped: 0, failed: 0, error: (data && data.reason) || "HTTP " + res.status };
    } catch (e) {
      result = { uploaded: 0, skipped: 0, failed: 0, error: String(e) };
    }
    this.uploadResult = result;
    if (!result.error) {
      this.last = { added: result.uploaded, removed: 0, error: null };
    }
    await this.load();
    this.uploading = false;
    this.syncing = false;
    this._emit();
    return result;
  },
  async sync() {
    if (this.syncing) {
      return null;
    }
    this.syncing = true;
    this._emit();
    try {
      const res = await api.fetchApi(
        "/super_civitai_gallery/sync_civitai_favorites",
        { method: "POST" },
      );
      const data = await res.json();
      this.last = res.ok
        ? data
        : { added: 0, removed: 0, error: (data && data.reason) || "HTTP " + res.status };
    } catch (e) {
      this.last = { added: 0, removed: 0, error: String(e) };
    }
    this.syncing = false;
    this._emit();
    return this.last;
  },
};
civFavSync.load();
