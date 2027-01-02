import { maSpace, maFetch, maStore } from "../theme/sg_state.js";
/**
 * Gallery Cache — 浏览器侧 IndexedDB 缓存（C站 / D站画廊共用）
 *
 * 目的：
 *   - 列表 JSON 与视图状态（scrollTop / cursor / page）落盘，刷新浏览器后
 *     24 小时内直接命中，不再重新请求；
 *   - 配合 gallery_view_keeper.js 实现"切工作流回来时同帧恢复、无可见跳转"。
 *
 * 两个 store：
 *   responses: keyPath 'url'  -> { url, body, type, t }   列表响应（24h TTL）
 *   views:     keyPath 'key'  -> { key, scrollTop, cursor, page, savedAt }
 *
 * 参考 ComfyUI-lyw-MA-Loader 的 IndexedDB 模板（web/load_image_gallery.js:1714+）。
 * 本模块不拦截 fetch —— fetch 拦截仍在 gallery_view_keeper.js，那边通过
 * maSpace.GalleryCache 调用这里的 getResponse/putResponse。
 */
(function () {
  "use strict";

  var DB_NAME = "lyw_ma_gallery_cache";
  var DB_VERSION = 2;
  var RESP_STORE = "responses";
  var VIEW_STORE = "views";
  /* 收藏列表独立存储：不和普通画廊列表混在一起。
     收藏缓存带版本号（收藏文件 mtime+size），版本一变整批作废；
     另外最多保留 FAV_MAX_ITEMS 张图的页面数据，超了按时间丢最旧的页。 */
  var FAV_STORE = "favResponses";
  var FAV_MAX_ITEMS = 500;
  var FAV_TTL = 24 * 60 * 60 * 1000;

  /* 缓存张数（统一设置、各站独立计数）：
     跟 sg_feed 共用 maStore 键 danbooru_gallery_cache_limits，由设置面板写入。
        responses store：workflow = 工作流模式列表页，normal = 普通卡片（含作者）
        favResponses store：favorites = 收藏夹列表页
     每类按页面里的卡片张数累计，超过本站该类上限时淘汰本站最旧的页。 */
  var CACHE_LIMITS_KEY = "danbooru_gallery_cache_limits";
  var DEFAULT_CACHE_LIMITS = { history: 100, workflow: 500, favorites: 500, normal: 2000 };
  var cacheLimitsOverride = null;
  function getCacheLimits() {
    var src = cacheLimitsOverride;
    if (!src) {
      try { src = JSON.parse(maStore.getItem(CACHE_LIMITS_KEY) || "null"); } catch (e) { src = null; }
    }
    var out = {};
    for (var k in DEFAULT_CACHE_LIMITS) {
      var n = Math.round(Number(src && src[k]));
      out[k] = (isFinite(n) && n > 0) ? n : DEFAULT_CACHE_LIMITS[k];
    }
    return out;
  }
  function setCacheLimits(v) {
    cacheLimitsOverride = null;
    if (v && typeof v === "object") {
      cacheLimitsOverride = {};
      for (var k in DEFAULT_CACHE_LIMITS) {
        var n = Math.round(Number(v[k]));
        cacheLimitsOverride[k] = (isFinite(n) && n > 0) ? n : DEFAULT_CACHE_LIMITS[k];
      }
    }
  }
  function inferSite(url) {
    var u = String(url || "");
    var m = /[?&]source=([a-z]+)/i.exec(u);
    if (m && /^(danbooru|gelbooru|pixiv|civitai)$/i.test(m[1])) return m[1].toLowerCase();
    if (u.indexOf("/pixiv/") !== -1) return "pixiv";
    if (u.indexOf("/malora_civitai/") !== -1 || u.indexOf("/civitai_gallery/") !== -1) return "civitai";
    if (u.indexOf("/malora_gallery/") !== -1) return "danbooru";
    return "other";
  }
  function inferCat(url, isFav) {
    if (isFav) return "favorites";
    var u = String(url || "");
    if (/[?&]workflow=(1|true|yes)\b/i.test(u)) return "workflow";
    return "normal";
  }
  function countItems(body) {
    try {
      var d = JSON.parse(body);
      if (Array.isArray(d)) return d.length;
      if (d && Array.isArray(d.items)) return d.items.length;
      if (d && Array.isArray(d.posts)) return d.posts.length;
    } catch (e) { /* 非 JSON 计 1 */ }
    return 1;
  }

  var TTL = 24 * 60 * 60 * 1000;     // 24 小时
  var MAX_RESPONSES = 500;           // 响应条数上限
  var MAX_RESP_CHARS = 30 * 1024 * 1024; // 大约 30MB 文本

  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve) {
      if (typeof indexedDB === "undefined") { resolve(null); return; }
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VERSION); }
      catch (e) { resolve(null); return; }

      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(RESP_STORE)) {
          var rs = db.createObjectStore(RESP_STORE, { keyPath: "url" });
          rs.createIndex("t", "t", { unique: false });
        }
        if (!db.objectStoreNames.contains(VIEW_STORE)) {
          db.createObjectStore(VIEW_STORE, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(FAV_STORE)) {
          var fs = db.createObjectStore(FAV_STORE, { keyPath: "url" });
          fs.createIndex("t", "t", { unique: false });
          fs.createIndex("version", "version", { unique: false });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
    });
    return dbPromise;
  }

  function tx(db, store, mode) {
    try { return db.transaction(store, mode).objectStore(store); }
    catch (e) { return null; }
  }

  function getResponse(url) {
    return openDb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        var st = tx(db, RESP_STORE, "readonly");
        if (!st) { resolve(null); return; }
        var rq = st.get(url);
        rq.onsuccess = function () {
          var row = rq.result;
          if (!row || typeof row.t !== "number") { resolve(null); return; }
          if (Date.now() - row.t > TTL) {
            // 过期：顺手删掉
            try { tx(db, RESP_STORE, "readwrite").delete(url); } catch (e) {}
            resolve(null);
            return;
          }
          resolve({ body: row.body, type: row.type, t: row.t, site: row.site, cat: row.cat, items: row.items });
        };
        rq.onerror = function () { resolve(null); };
      });
    }).catch(function () { return null; });
  }

  function trimResponses(db) {
    try {
      var st = tx(db, RESP_STORE, "readonly");
      if (!st) return;
      var sizeRq = st.getAll();
      sizeRq.onsuccess = function () {
        var rows = sizeRq.result || [];
        var count = rows.length;
        var total = rows.reduce(function (s, r) { return s + ((r && r.body && r.body.length) || 0); }, 0);
        var limits = getCacheLimits();
        /* 旧记录没有 site/cat/items：按 URL 和响应体现场推断 */
        rows.forEach(function (r) {
          if (!r.site) r.site = inferSite(r.url);
          if (!r.cat) r.cat = inferCat(r.url, false);
          if (typeof r.items !== "number" || !r.items) r.items = countItems(r.body);
        });
        var victims = [];
        /* 1) 每站每类卡片张数上限（各站独立计数） */
        var buckets = {};
        rows.forEach(function (r) {
          var k = r.site + "|" + r.cat;
          if (!buckets[k]) buckets[k] = [];
          buckets[k].push(r);
        });
        Object.keys(buckets).forEach(function (k) {
          var arr = buckets[k];
          var cat = arr[0].cat;
          var limit = limits[cat] || DEFAULT_CACHE_LIMITS.normal;
          arr.sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
          var sum = 0;
          arr.forEach(function (r) { sum += (r.items || 1); });
          for (var i = 0; i < arr.length - 1 && sum > limit; i++) {
            sum -= (arr[i].items || 1);
            victims.push(arr[i]);
          }
        });
        var victimUrls = {};
        victims.forEach(function (r) { victimUrls[r.url] = 1; });
        /* 2) 总量保护：条数 / 字节超限时，在剩余条目里按 t 升序继续淘汰最旧 */
        var remain = rows.filter(function (r) { return !victimUrls[r.url]; });
        remain.sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
        victims.forEach(function (r) {
          count--;
          total -= (r.body && r.body.length) || 0;
        });
        var ri = 0;
        while ((count > MAX_RESPONSES || total > MAX_RESP_CHARS) && ri < remain.length) {
          var r2 = remain[ri++];
          victims.push(r2);
          count--;
          total -= (r2.body && r2.body.length) || 0;
        }
        if (!victims.length) return;
        var write = tx(db, RESP_STORE, "readwrite");
        if (!write) return;
        var vi = 0;
        function step() {
          if (vi >= victims.length) return;
          var r3 = victims[vi++];
          write.delete(r3.url);
          if (vi % 20 === 0) setTimeout(step, 0); else step();
        }
        step();
      };
      sizeRq.onerror = function () { /* ignore */ };
    } catch (e) { /* ignore */ }
  }

  function putResponse(url, body, type, meta) {
    if (typeof body !== "string") return;
    if (body.length > MAX_RESP_CHARS) return; // 单条过大就不存
    var info = meta || {};
    var site = info.site || inferSite(url);
    var cat = info.cat || inferCat(url, false);
    var items = (typeof info.items === "number" && info.items > 0) ? info.items : countItems(body);
    openDb().then(function (db) {
      if (!db) return;
      try {
        var write = tx(db, RESP_STORE, "readwrite");
        if (!write) return;
        try {
          write.transaction.oncomplete = function () { trimResponses(db); };
        } catch (e2) { /* ignore */ }
        write.put({ url: url, body: body, type: type || "application/json", t: Date.now(), site: site, cat: cat, items: items });
      } catch (e) { /* ignore */ }
    }).catch(function () {});
  }

  /* ---------------- 收藏列表缓存（独立 store，带版本号，上限 500 张） ---------------- */

  /** 取某页收藏列表缓存；版本不一致或过期都当未命中。 */
  function getFavResponse(url, version) {
    return openDb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        var st = tx(db, FAV_STORE, "readonly");
        if (!st) { resolve(null); return; }
        var rq = st.get(url);
        rq.onsuccess = function () {
          var row = rq.result;
          if (!row || typeof row.t !== "number") { resolve(null); return; }
          if (version && row.version !== version) { resolve(null); return; }
          if (Date.now() - row.t > FAV_TTL) {
            try { tx(db, FAV_STORE, "readwrite").delete(url); } catch (e) {}
            resolve(null);
            return;
          }
          resolve({ body: row.body, type: row.type, items: row.items || 0, version: row.version });
        };
        rq.onerror = function () { resolve(null); };
      });
    }).catch(function () { return null; });
  }

  /** 收藏缓存清理：先删其它版本的旧条目，再按「本站」总张数上限丢本站最旧的页。 */
  function trimFavResponses(db, keepVersion) {
    try {
      var st = tx(db, FAV_STORE, "readonly");
      if (!st) return;
      var rq = st.getAll();
      rq.onsuccess = function () {
        var rows = rq.result || [];
        var write = tx(db, FAV_STORE, "readwrite");
        if (!write) return;
        var limits = getCacheLimits();
        var keep = [];
        rows.forEach(function (r) {
          if (keepVersion && r.version !== keepVersion) { write.delete(r.url); return; }
          if (!r.site) r.site = inferSite(r.url);
          if (!r.items) r.items = countItems(r.body);
          keep.push(r);
        });
        /* 各站独立计数：本站累计超过收藏夹上限时，淘汰本站最旧的页（最新一页保留） */
        var buckets = {};
        keep.forEach(function (r) {
          if (!buckets[r.site]) buckets[r.site] = [];
          buckets[r.site].push(r);
        });
        Object.keys(buckets).forEach(function (site) {
          var arr = buckets[site];
          arr.sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
          var total = 0;
          arr.forEach(function (r) { total += (r.items || 0); });
          for (var i = 0; i < arr.length - 1 && total > limits.favorites; i++) {
            write.delete(arr[i].url);
            total -= (arr[i].items || 0);
          }
        });
      };
      rq.onerror = function () { /* ignore */ };
    } catch (e) { /* ignore */ }
  }

  /** 存一页收藏列表：items 是该页图片数，site 是站源，用于各站独立张数上限淘汰。 */
  function putFavResponse(url, body, type, version, items, site) {
    if (!url || typeof body !== "string") return;
    var n = Number(items) || 0;
    var limits = getCacheLimits();
    /* 单页就超过上限（不该发生）：不存，免得把整批缓存挤掉 */
    if (n > limits.favorites) return;
    openDb().then(function (db) {
      if (!db) return;
      try {
        var write = tx(db, FAV_STORE, "readwrite");
        if (!write) return;
        try {
          write.transaction.oncomplete = function () { trimFavResponses(db, version || ""); };
        } catch (e2) { /* ignore */ }
        write.put({
          url: url,
          body: body,
          type: type || "application/json",
          t: Date.now(),
          version: version || "",
          items: n,
          site: site || inferSite(url),
        });
      } catch (e) { /* ignore */ }
    }).catch(function () {});
  }

  function getView(key) {
    return openDb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        var st = tx(db, VIEW_STORE, "readonly");
        if (!st) { resolve(null); return; }
        var rq = st.get(key);
        rq.onsuccess = function () {
          var row = rq.result;
          if (!row || typeof row.savedAt !== "number") { resolve(null); return; }
          if (Date.now() - row.savedAt > TTL) { resolve(null); return; }
          resolve(row);
        };
        rq.onerror = function () { resolve(null); };
      });
    }).catch(function () { return null; });
  }

  function setView(key, view) {
    if (!key) return;
    openDb().then(function (db) {
      if (!db) return;
      try {
        var st = tx(db, VIEW_STORE, "readwrite");
        if (!st) return;
        st.put(Object.assign({}, view, { key: key, savedAt: Date.now() }));
      } catch (e) { /* ignore */ }
    }).catch(function () {});
  }

  function clear() {
    return openDb().then(function (db) {
      if (!db) return;
      [RESP_STORE, VIEW_STORE, FAV_STORE].forEach(function (storeName) {
        try { tx(db, storeName, "readwrite").clear(); } catch (e) {}
      });
    }).catch(function () {});
  }

  function stats() {
    return openDb().then(function (db) {
      if (!db) return { responses: 0, views: 0 };
      function countOf(store) {
        return new Promise(function (resolve) {
          try {
            var rq = tx(db, store, "readonly").count();
            rq.onsuccess = function () { resolve(rq.result || 0); };
            rq.onerror = function () { resolve(0); };
          } catch (e) { resolve(0); }
        });
      }
      return Promise.all([countOf(RESP_STORE), countOf(VIEW_STORE)]).then(function (r) {
        return { responses: r[0], views: r[1] };
      });
    }).catch(function () { return { responses: 0, views: 0 }; });
  }

  /* ---------------------------------------------------------------- */
  /* 图片缓存：Cache API                                               */
  /* ---------------------------------------------------------------- */
  /* <img> 的直接请求无法用 fetch 拦截，所以图片改走 fetch -> Cache API
     -> blob URL。同一 URL 24h 内只下载一次，刷新/切工作流零网络请求。 */
  var IMG_CACHE_NAME = "lyw_ma_gallery_images_v1";
  var imgCachePromise = null;
  var blobUrls = new Map();   // 原始 url -> blob:xxx（同一会话复用，避免重复 createObjectURL）

  function openImgCache() {
    if (imgCachePromise) return imgCachePromise;
    imgCachePromise = (typeof caches !== "undefined")
      ? caches.open(IMG_CACHE_NAME).catch(function () { return null; })
      : Promise.resolve(null);
    return imgCachePromise;
  }

  /** 取图片 blob URL：命中缓存直接返回，未命中 fetch 后写入缓存。
      返回 Promise<string>（blob: URL），失败时 resolve(null)。 */
  function getImage(url) {
    if (!url) return Promise.resolve(null);
    if (blobUrls.has(url)) return Promise.resolve(blobUrls.get(url));
    return openImgCache().then(function (cache) {
      function toBlobUrl(resp) {
        return resp.blob().then(function (blob) {
          var objUrl = URL.createObjectURL(blob);
          blobUrls.set(url, objUrl);
          rememberBlob(url, objUrl);
          return objUrl;
        });
      }
      if (!cache) {
        // 无 Cache API：退化成直接 fetch（至少 blob 化不影响功能）
        return maFetch(url, { mode: "cors" }).then(function (r) {
          return r.ok ? toBlobUrl(r) : null;
        }).catch(function () { return null; });
      }
      return cache.match(url).then(function (hit) {
        if (hit) {
          if (maSpace.__galleryCacheStats) maSpace.__galleryCacheStats.imageHits++;
          return toBlobUrl(hit);
        }
        return maFetch(url, { mode: "cors" }).then(function (resp) {
          if (!resp || !resp.ok) return null;
          if (maSpace.__galleryCacheStats) maSpace.__galleryCacheStats.imageMisses++;
          // 写缓存（克隆，因为 body 只能读一次）
          cache.put(url, resp.clone()).catch(function () {});
          return toBlobUrl(resp);
        }).catch(function () { return null; });
      });
    }).catch(function () { return null; });
  }

  /** 只查不取：命中返回 Response，未命中返回 null（不会发网络请求）。
      给"第二遍直接出图"用：命中就 0 请求，未命中再走原生 src。 */
  function matchImage(url) {
    if (!url) return Promise.resolve(null);
    return openImgCache().then(function (cache) {
      if (!cache) return null;
      return cache.match(url).then(function (hit) {
        if (hit && maSpace.__galleryCacheStats) maSpace.__galleryCacheStats.imageHits++;
        return hit || null;
      });
    }).catch(function () { return null; });
  }

  /* ---- 内存 blob URL 常驻层（切工作流"零延迟"的关键）------------------
     原因：切工作流只重建 DOM，不重新加载 JS 模块。图片字节一旦解码成 blob:
     URL，就一直活在内存里。命中时同步返回，loadImage 可以直接 src=blob:，
     并靠 img.complete 立即显形 —— 完全没有 Cache API/IDB 的异步往返，
     也没有"从无到有慢慢冒出来"。上限控制内存，超限回收最旧的 blob。 */
  var MEM_BLOB_MAX = 1500;
  var memBlobUrls = new Map();   // url -> blob:
  var memBlobSeq = 0;
  /* 图片缓存可调参数（设置 → 缓存）：内存 blob 常驻上限 + Cache API 图片有效期 */
  var IMG_CFG_KEY = "danbooru_gallery_image_cache_cfg";
  var DEFAULT_IMAGE_CFG = { memBlobMax: 1500, ttlHours: 24 };
  var IMG_TTL = 24 * 60 * 60 * 1000;
  function normalizeImageCfg(src) {
    var out = { memBlobMax: DEFAULT_IMAGE_CFG.memBlobMax, ttlHours: DEFAULT_IMAGE_CFG.ttlHours };
    if (src && typeof src === "object") {
      var m = Math.round(Number(src.memBlobMax));
      if (isFinite(m) && m > 0) out.memBlobMax = Math.min(10000, Math.max(100, m));
      var h = Math.round(Number(src.ttlHours));
      if (isFinite(h) && h > 0) out.ttlHours = Math.min(720, Math.max(1, h));
    }
    return out;
  }
  function getImageCacheConfig() {
    return { memBlobMax: MEM_BLOB_MAX, ttlHours: Math.round(IMG_TTL / 3600000) || 24 };
  }
  function trimMemBlobs() {
    while (memBlobUrls.size > MEM_BLOB_MAX) {
      var oldest = memBlobUrls.keys().next().value;
      var dead = memBlobUrls.get(oldest);
      memBlobUrls.delete(oldest);
      if (dead && dead.indexOf("blob:") === 0) {
        try { URL.revokeObjectURL(dead); } catch (e) {}
      }
    }
  }
  function setImageCacheConfig(v) {
    var next = normalizeImageCfg(Object.assign({}, getImageCacheConfig(), v || {}));
    MEM_BLOB_MAX = next.memBlobMax;
    IMG_TTL = next.ttlHours * 60 * 60 * 1000;
    try { maStore.setItem(IMG_CFG_KEY, JSON.stringify(next)); } catch (e) { /* 忽略 */ }
    trimMemBlobs();
    return getImageCacheConfig();
  }
  (function () {
    var saved = null;
    try { saved = JSON.parse(maStore.getItem(IMG_CFG_KEY) || "null"); } catch (e) { saved = null; }
    var init = normalizeImageCfg(saved);
    MEM_BLOB_MAX = init.memBlobMax;
    IMG_TTL = init.ttlHours * 60 * 60 * 1000;
  })();

  function rememberBlob(url, blobUrl) {
    if (!url || !blobUrl) return;
    if (memBlobUrls.has(url)) return;
    memBlobUrls.set(url, blobUrl);
    memBlobSeq++;
    trimMemBlobs();
  }

  /** 同步取已解码的 blob URL；未命中返回 null（不触发任何异步）。 */
  function matchImageBlob(url) {
    if (!url) return null;
    var v = memBlobUrls.get(url);
    if (v && maSpace.__galleryCacheStats) maSpace.__galleryCacheStats.imageHits++;
    return v || null;
  }

  /** sg_feed 的 blobMemo 淘汰某 URL 时通知这里：只有当本层也不再引用时才真正
      revoke，避免"一边 revoke、另一边命中死 URL"导致图片加载失败。 */
  function forgetBlob(url, blobUrl) {
    if (!url) return;
    if (memBlobUrls.get(url) === blobUrl) {
      memBlobUrls.delete(url);
      try { URL.revokeObjectURL(blobUrl); } catch (e) {}
    }
  }

  /** 把已经下载过的图字节写进 Cache API（下次 matchImage 直接命中）。 */
  function putImage(url, resp) {
    if (!url || !resp) return Promise.resolve(false);
    return openImgCache().then(function (cache) {
      if (!cache) return false;
      return cache.put(url, resp.clone()).then(function () {
        if (maSpace.__galleryCacheStats) maSpace.__galleryCacheStats.imageStored =
          (maSpace.__galleryCacheStats.imageStored || 0) + 1;
        return true;
      });
    }).catch(function () { return false; });
  }

  /** 清理图片缓存中超过有效期的条目（Cache API 无原生 TTL，手动扫）。 */
  function pruneImages() {
    return openImgCache().then(function (cache) {
      if (!cache) return 0;
      return cache.keys().then(function (keys) {
        var now = Date.now();
        var removed = 0;
        return Promise.all(keys.map(function (req) {
          return cache.match(req).then(function (resp) {
            var d = resp && resp.headers.get("date");
            var ts = d ? Date.parse(d) : 0;
            if (ts && (now - ts) > IMG_TTL) { return cache.delete(req).then(function(){ removed++; }); }
          }).catch(function () {});
        })).then(function () { return removed; });
      });
    }).catch(function () { return 0; });
  }

  maSpace.GalleryCache = {
    getResponse: getResponse,
    putResponse: putResponse,
    getFavResponse: getFavResponse,
    putFavResponse: putFavResponse,
    getView: getView,
    setView: setView,
    getImage: getImage,
    matchImage: matchImage,
    matchImageBlob: matchImageBlob,
    rememberBlob: rememberBlob,
    forgetBlob: forgetBlob,
    putImage: putImage,
    pruneImages: pruneImages,
    clear: clear,
    stats: stats,
    TTL: TTL,
    FAV_MAX_ITEMS: FAV_MAX_ITEMS,
    getCacheLimits: getCacheLimits,
    setCacheLimits: setCacheLimits,
    getImageCacheConfig: getImageCacheConfig,
    setImageCacheConfig: setImageCacheConfig,
  };

  if (typeof maSpace.__galleryCacheStats === "undefined") {
    maSpace.__galleryCacheStats = { served: 0, stored: 0, viewsRestored: 0, imageHits: 0, imageMisses: 0 };
  } else {
    if (typeof maSpace.__galleryCacheStats.imageHits !== "number") maSpace.__galleryCacheStats.imageHits = 0;
    if (typeof maSpace.__galleryCacheStats.imageMisses !== "number") maSpace.__galleryCacheStats.imageMisses = 0;
  }

  // 空闲时清理过期图片
  if (typeof requestIdleCallback === "function") requestIdleCallback(function () { pruneImages(); });
  else setTimeout(function () { pruneImages(); }, 5000);
})();
