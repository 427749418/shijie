// 带登录密码的网站与学习 App 后端（零依赖）。
// 用法：node server.mjs <网站目录>        环境变量 PORT 默认 3000；DATA_DIR 是学习进度的保存目录，默认是本程序旁的 state 文件夹
// 密码只以 scrypt 哈希存在同目录的 auth.json 里（用 tools/set-password.mjs 生成）。
// 登录成功后发一个 HttpOnly 的会话 Cookie；没有有效会话时，除样式、脚本等公开文件外的任何地址都只返回登录页。
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = "拾阶 · 英语、Java 与 AI 学习室";
const root = resolve(process.argv[2] ?? "dist");
const port = Number(process.env.PORT ?? 3000);
const DATA_DIR = resolve(process.env.DATA_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "state"));   // 学习进度保存在这里
let auth;
try {
  auth = JSON.parse(await readFile(new URL("./auth.json", import.meta.url), "utf8"));
} catch {
  console.error("读不到 auth.json：先运行 node tools/set-password.mjs 生成登录密码");
  process.exit(1);
}

// 反向代理把站点挂在子路径下时设置，例如 /study；挂在域名根下就留空。
const BASE = (process.env.BASE_PATH ?? "").replace(/\/+$/, "");
if (BASE && !/^\/[^\s"'#?\\]*$/.test(BASE)) {
  console.error(`BASE_PATH 不合法：${BASE}`);
  process.exit(1);
}

const COOKIE = "site_session";
const SESSION_TTL = 30 * 24 * 3600 * 1000;   // 会话有效期，访问即续期
const WINDOW = 10 * 60 * 1000;               // 登录失败次数的统计窗口
const MAX_FAILS = 5;                         // 同一来源在窗口内最多失败几次
const LOGIN_DELAY = 400;                     // 每次登录至少耗时，限制整体尝试频率
const STATE_MAX = 512 * 1024;                // 学习进度最多允许多大
const PUBLIC = new Set([
  "/assets/style.css", "/assets/app.css", "/assets/pygments.css", "/assets/app.js", "/assets/theme.js",
  "/robots.txt", "/favicon.svg", "/manifest.webmanifest", "/sw.js", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png",
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const BASE_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Frame-Options": "DENY",
};

const sessions = new Map();                  // 会话令牌 -> 过期时间（存在内存里，服务重启后需要重新登录）
const fails = new Map();                     // 来源 -> 失败时间列表

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function clientIp(req) {
  // 取最后一项：它是紧挨着本服务的那层代理加上的，客户端自己伪造的值排在前面
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) return xff.split(",").pop().trim();
  return req.socket.remoteAddress ?? "unknown";
}

function safeNext(value) {
  // 登录后只跳回本站内的地址
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") ? value : "/";
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.resume();                        // 把剩下的内容读完，连接还能用来回一个错误
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function verify(password) {
  if (typeof password !== "string" || password.length === 0 || password.length > 200) return false;
  const want = Buffer.from(auth.hash, "hex");
  const got = scryptSync(password, Buffer.from(auth.salt, "hex"), want.length, { N: auth.N, r: auth.r, p: auth.p });
  return want.length === got.length && timingSafeEqual(want, got);
}

function blocked(ip) {
  const now = Date.now();
  const recent = (list) => list.filter((t) => now - t < WINDOW);
  fails.set(ip, recent(fails.get(ip) ?? []));
  if (fails.get(ip).length >= MAX_FAILS) return true;
  for (const [key, list] of fails) if (!recent(list).length) fails.delete(key);
  return false;
}

function sessionToken(req) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === COOKIE) return part.slice(at + 1).trim();
  }
  return null;
}

function authenticated(req) {
  const token = sessionToken(req);
  if (!token) return false;
  const until = sessions.get(token);
  if (until === undefined) return false;
  if (until < Date.now()) {
    sessions.delete(token);
    return false;
  }
  sessions.set(token, Date.now() + SESSION_TTL);
  return true;
}

function sendHtml(res, status, body, headOnly = false) {
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(body) });
  res.end(headOnly ? undefined : body);
}

function redirect(res, status, location, secure) {
  res.writeHead(status, { ...BASE_HEADERS, "Cache-Control": "no-store", Location: location });
  res.end();
}

function sendText(res, status, message) {
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(message);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

// 学习进度：整份 JSON 存在 DATA_DIR/state.json 里；先写临时文件再改名，避免写一半留下坏文件
async function apiState(req, res, method) {
  const file = join(DATA_DIR, "state.json");
  let saved = { rev: 0, state: null };
  try {
    saved = JSON.parse(await readFile(file, "utf8"));
  } catch {
    /* 还没有保存过 */
  }
  if (method === "GET") return sendJson(res, 200, { rev: saved.rev ?? 0, state: saved.state ?? null });

  let body;
  try {
    body = JSON.parse(await readBody(req, STATE_MAX));
  } catch (err) {
    const tooLarge = err.message === "body too large";
    return sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? "too_large" : "bad_request" });
  }
  if (!body || typeof body !== "object" || !body.state || typeof body.state !== "object" || Array.isArray(body.state)) {
    return sendJson(res, 400, { error: "bad_request" });
  }
  const next = { rev: (saved.rev ?? 0) + 1, savedAt: new Date().toISOString(), state: body.state };
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(next));
  await rename(`${file}.tmp`, file);
  return sendJson(res, 200, { ok: true, rev: next.rev });
}

function loginPage(next, error) {
  const message = { password: "密码不正确。", limited: "尝试次数过多，请 10 分钟后再试。" }[error] ?? "";
  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>登录 · ${SITE}</title>
<link rel="icon" href="${BASE}/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${BASE}/assets/style.css">
<script src="${BASE}/assets/theme.js"></script>
</head>
<body class="login-body">
<main class="login-wrap">
  <form class="login-card" method="post" action="${BASE}/login">
    <div class="login-brand"><span class="brand-mark"></span>${SITE}</div>
    <p class="login-lead">这是私人学习资料，输入密码后查看。</p>
    ${message ? `<p class="login-error" role="alert">${message}</p>` : ""}
    <label class="login-label" for="password">访问密码</label>
    <input class="login-input" id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <button class="btn" type="submit">进入</button>
  </form>
</main>
</body>
</html>`;
}

async function login(req, res, secure) {
  const ip = clientIp(req);
  let form;
  try {
    form = new URLSearchParams(await readBody(req, 4096));
  } catch {
    return sendText(res, 400, "Bad Request");
  }
  const next = safeNext(form.get("next"));
  const back = (code) => redirect(res, 303, `${BASE}/login?error=${code}${next === "/" ? "" : "&next=" + encodeURIComponent(next)}`, secure);
  if (blocked(ip)) return back("limited");
  await sleep(LOGIN_DELAY);
  if (!verify(form.get("password") ?? "")) {
    fails.set(ip, [...(fails.get(ip) ?? []), Date.now()]);
    return back("password");
  }
  fails.delete(ip);
  const now = Date.now();
  for (const [token, until] of sessions) if (until < now) sessions.delete(token);
  const token = randomBytes(32).toString("hex");
  sessions.set(token, now + SESSION_TTL);
  res.writeHead(303, {
    ...BASE_HEADERS,
    "Cache-Control": "no-store",
    "Set-Cookie": `${COOKIE}=${token}; Path=${BASE}/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}${secure ? "; Secure" : ""}`,
    Location: `${BASE}${next}`,
  });
  res.end();
}

async function logout(req, res, secure) {
  const token = sessionToken(req);
  if (token) sessions.delete(token);
  try {
    await readBody(req, 4096);
  } catch {
    /* 没有请求体或请求体异常都不影响退出 */
  }
  res.writeHead(303, {
    ...BASE_HEADERS,
    "Cache-Control": "no-store",
    "Set-Cookie": `${COOKIE}=; Path=${BASE}/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`,
    Location: `${BASE}/login`,
  });
  res.end();
}

async function fileAt(path) {
  try {
    const info = await stat(path);
    return info.isFile() ? { path, size: info.size } : undefined;
  } catch {
    return undefined;
  }
}

// /page → page、page.html、page/index.html
async function resolveFile(urlPath) {
  const rel = normalize(urlPath).replace(/^[/\\]+/, "");
  const base = join(root, rel);
  if (base !== root && !base.startsWith(root + sep)) return undefined;   // 不允许访问网站目录之外的文件
  return (await fileAt(base)) ?? (await fileAt(`${base}.html`)) ?? (await fileAt(join(base, "index.html")));
}

function sendFile(req, res, file, cache, status = 200, extra) {
  res.writeHead(status, {
    ...BASE_HEADERS,
    ...(extra || {}),
    "Content-Type": MIME[extname(file.path).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": file.size,
    "Cache-Control": cache,
  });
  if (req.method === "HEAD") return res.end();
  createReadStream(file.path).pipe(res);
}

async function handle(req, res) {
  const url = new URL(req.url ?? "/", "http://localhost");
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, "Bad Request");
  }
  const secure = (req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";

  if (req.method === "POST" && path === "/login") return login(req, res, secure);
  if (req.method === "POST" && path === "/logout") return logout(req, res, secure);

  // App 里的请求都带 x-requested-with 头：登录失效时回 401，而不是把登录页当成数据返回
  const isAjax = req.headers["x-requested-with"] === "studyapp";
  if (path.startsWith("/api/")) {
    if (!authenticated(req)) return sendJson(res, 401, { error: "unauthorized" });
    if (path === "/api/state" && (req.method === "GET" || req.method === "PUT")) return apiState(req, res, req.method);
    return sendJson(res, 404, { error: "not_found" });
  }
  if (req.method !== "GET" && req.method !== "HEAD") return sendText(res, 405, "Method Not Allowed");

  if (PUBLIC.has(path)) {
    const file = await fileAt(join(root, path));
    return file ? sendFile(req, res, file, "public, max-age=3600") : sendText(res, 404, "Not Found");
  }
  if (!authenticated(req)) {
    // App 里的请求在登录失效时要拿到 401，好重新登录；但退出登录后跳到 /login 的那次请求除外，它就该拿到登录页
    if (isAjax && path !== "/login") return sendJson(res, 401, { error: "unauthorized" });
    // 登录页要记住登录后回去的地址：深链接就是当前地址；/login 自己则看地址参数里的 next（登录失败跳回来时带着）
    const next = safeNext(path === "/login" ? url.searchParams.get("next") : path);
    return sendHtml(res, 200, loginPage(next, url.searchParams.get("error")), req.method === "HEAD");
  }
  if (path === "/login") return redirect(res, 303, `${BASE}/`, secure);

  const file = await resolveFile(path);
  if (file) {
    // 给 App 外壳打一个标记，离线缓存凭它区分“外壳”和“登录失效后返回的登录页”
    const shell = file.path === join(root, "index.html") ? { "X-Study-Shell": "1" } : undefined;
    return sendFile(req, res, file, "no-store", 200, shell);
  }
  const notFound = await fileAt(join(root, "404.html"));
  return notFound ? sendFile(req, res, notFound, "no-store", 404) : sendText(res, 404, "Not Found");
}

createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) sendText(res, 500, "Internal Server Error");
    else res.destroy();
  });
}).listen(port, process.env.HOST ?? "127.0.0.1", () => {
  console.log(`serving ${root} on ${process.env.HOST ?? "127.0.0.1"}:${port} (login required)`);
});
