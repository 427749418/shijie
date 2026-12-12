/* 拾阶离线缓存。所有请求及缓存都按部署前缀隔离，登录和进度同步只走网络。 */
var VERSION = "__VERSION__";
var V = "?v=" + VERSION;
var BASE = new URL(".", self.registration.scope);
var SCOPE = BASE.pathname;
var PREFIX = "study-" + encodeURIComponent(SCOPE) + ":";
var SHELL_PREFIX = PREFIX + "shell-";
var SHELL_CACHE = SHELL_PREFIX + VERSION;
var DATA_CACHE = PREFIX + "data";
var INDEX = new URL("index.html", BASE).href;
var SHELL = [
  "index.html", "manifest.webmanifest", "favicon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png",
  "assets/style.css" + V, "assets/app.css" + V, "assets/theme.js" + V, "assets/pygments.css" + V,
  "assets/app.js" + V, "data/app-data.js" + V,
];

function localPath(req) {
  var url = new URL(req.url);
  return url.origin === BASE.origin && url.pathname.startsWith(SCOPE) ? url.pathname.slice(SCOPE.length) : null;
}

function documentData(path) {
  return /^data\/(?:[a-z0-9-]+\.(?:html|toc\.json)|search\.json|(?:en|cet)-\d{2}\.json)$/.test(path);
}

function valid(res, path) {
  if (!res || res.status !== 200 || res.redirected) return false;
  var mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (path === "index.html") return mime === "text/html" && res.headers.get("x-study-shell") === "1";
  if (/\.js$/.test(path)) return mime === "application/javascript" || mime === "text/javascript";
  if (/\.json$/.test(path)) return mime === "application/json";
  if (/\.html$/.test(path)) return mime === "text/html";
  if (/\.css$/.test(path)) return mime === "text/css";
  if (/\.png$/.test(path)) return mime === "image/png";
  if (/\.svg$/.test(path)) return mime === "image/svg+xml";
  if (path === "manifest.webmanifest") return mime === "application/manifest+json" || mime === "application/json";
  return false;
}

self.addEventListener("install", function (event) {
  event.waitUntil((async function () {
    // 未登录时普通请求也可能拿到 200 登录页。先验证整套响应再启用此版本。
    var entries = await Promise.all(SHELL.map(async function (name) {
      var url = new URL(name, BASE);
      var res = await fetch(url.href, {
        cache: "reload", credentials: "same-origin", headers: { "X-Requested-With": "studyapp" }
      });
      if (!valid(res, url.pathname.slice(SCOPE.length))) throw new Error("学习站尚未登录或文件不可用");
      return [url.href, res];
    }));
    var cache = await caches.open(SHELL_CACHE);
    await Promise.all(entries.map(function (entry) { return cache.put(entry[0], entry[1]); }));
    await self.skipWaiting();
  })());
});

// 老版本未区分部署前缀。仅迁移本路径的正文与目录，其余路径的缓存原样保留。
async function migrateLegacy(name) {
  var old = await caches.open(name);
  var files = await old.keys();
  for (var req of files) {
    var path = localPath(req);
    if (path === null) continue;
    if (name === "study-data") {
      if (!documentData(path)) continue;
      var res = await old.match(req);
      if (valid(res, path)) {
        var data = await caches.open(DATA_CACHE);
        if (!(await data.match(req))) await data.put(req, res);
      }
    } else if (path !== "" && !SHELL.some(function (file) { return file.split("?")[0] === path; })) continue;
    await old.delete(req);
  }
  if (!(await old.keys()).length) await caches.delete(name);
}

self.addEventListener("activate", function (event) {
  event.waitUntil((async function () {
    for (var key of await caches.keys()) {
      if (key.startsWith(SHELL_PREFIX) && key !== SHELL_CACHE) await caches.delete(key);
      if (key === "study-data" || /^study-shell-[a-f0-9]{10}$/.test(key)) {
        try { await migrateLegacy(key); } catch (_) { /* 旧缓存迁移失败不影响新页面 */ }
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var path = localPath(req);
  if (path === null || path === "login" || path === "logout" || path.startsWith("api/")) return;
  if (path === "" || path === "index.html") {
    event.respondWith(networkFirst(req, "index.html", SHELL_CACHE, INDEX));
    return;
  }
  if (req.mode === "navigate") return;
  if (documentData(path)) {
    // 用户点“下载全部资料”时由页面等到写入完成再显示结果。
    if (req.headers.get("x-requested-with") === "studyapp" && req.cache !== "reload") {
      if (/^data\/(?:en|cet)-\d{2}\.json$/.test(path)) {
        event.respondWith((async function(){
          const hit=await caches.match(req,{cacheName:DATA_CACHE});
          return valid(hit,path)?hit:networkFirst(req,path,DATA_CACHE,req);
        })());
      } else event.respondWith(networkFirst(req, path, DATA_CACHE, req));
    }
    return;
  }
  if (SHELL.includes(path + new URL(req.url).search)) event.respondWith(cacheFirst(req, path));
});

async function networkFirst(req, path, name, key) {
  var fresh;
  try { fresh = await fetch(req); }
  catch (err) {
    var hit = await caches.match(key, { cacheName: name });
    if (valid(hit, path)) return hit;
    throw err;
  }
  if (valid(fresh, path)) {
    try {
      // 更新发布时，旧 worker 不可将新版 HTML 配给旧版脚本。
      if (path !== "index.html" || (await fresh.clone().text()).includes("data/app-data.js" + V)) {
        await (await caches.open(name)).put(key, fresh.clone());
      }
    } catch (_) { /* 存储空间不足时仍能在线使用 */ }
  } else if (path === "index.html" && fresh.status === 200 && !fresh.headers.has("x-study-shell")) {
    // 会话失效并已回到登录页。删除私人离线副本；重新登录后 App 会再次注册。
    await Promise.all((await caches.keys()).filter(function (k) { return k.startsWith(PREFIX); })
      .map(function (k) { return caches.delete(k); }));
    await self.registration.unregister();
  }
  return fresh;
}

async function cacheFirst(req, path) {
  var cache = await caches.open(SHELL_CACHE);
  var hit = await cache.match(req);
  if (valid(hit, path)) return hit;
  var res = await fetch(req);
  if (valid(res, path)) {
    try { await cache.put(req, res.clone()); } catch (_) { /* 不阻塞在线加载 */ }
  }
  return res;
}
