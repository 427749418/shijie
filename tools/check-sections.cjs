// 在 interview-site 目录运行 node tools/check-sections.cjs。只检查已构建的 dist。
// 使用站点服务的临时副本和一次性凭据，既不读取真实登录信息，也不改用户进度。
"use strict";

const assert = require("node:assert/strict");
const { randomBytes, scryptSync } = require("node:crypto");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const root = path.resolve(__dirname, "..");
const { chromium } = require(path.join(root, "node_modules/playwright-core"));
const out = path.join(root, "preview/sections");
const ip = "127.0.0.1";
const chrome = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  path.join(os.homedir(), "AppData/Local/Google/Chrome/Application/chrome.exe"),
].find(fs.existsSync);

let server, browser, temp, step = "准备测试环境";
const mark = text => { step = text; console.log("检查  " + text); };
async function localSite() {
  assert(chrome, "本机缺少 Chrome 或 Edge");
  assert(fs.existsSync(path.join(root, "dist/index.html")), "请先运行 build.py");
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "study-sections-check-"));
  const salt = randomBytes(16);
  const secret = randomBytes(24).toString("hex");
  const params = { N: 16384, r: 8, p: 1 };
  const hash = scryptSync(secret, salt, 32, params).toString("hex");
  fs.copyFileSync(path.join(root, "server.mjs"), path.join(temp, "server.mjs"));
  fs.writeFileSync(path.join(temp, "auth.json"), JSON.stringify({ ...params, salt: salt.toString("hex"), hash }), { mode: 0o600 });
  const reserved = net.createServer();
  reserved.listen(0, ip);
  await once(reserved, "listening");
  const port = reserved.address().port;
  await new Promise(resolve => reserved.close(resolve));
  server = spawn(process.execPath, ["server.mjs", path.join(root, "dist")], {
    cwd: temp, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, HOST: ip, PORT: String(port), DATA_DIR: path.join(temp, "state"), BASE_PATH: "" },
  });
  // 等自己的子进程确认监听。若临时端口被抢占，绝不向未知进程提交表单。
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("临时站点启动超时")), 10000);
    const stop = () => { clearTimeout(timeout); reject(Error("临时站点未启动")); };
    server.once("error", stop);
    server.once("exit", stop);
    server.stdout.on("data", data => {
      if (!String(data).includes(ip + ":" + port)) return;
      clearTimeout(timeout);
      server.removeListener("exit", stop);
      resolve();
    });
  });
  return { origin: "http://" + ip + ":" + port, secret };
}

async function test() {
  const { origin, secret } = await localSite();
  fs.mkdirSync(out, { recursive: true });
  browser = await chromium.launch({
    executablePath: chrome, headless: true,
    args: ["--disable-background-networking", "--disable-sync", "--no-first-run", "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true,
    locale: "zh-CN", timezoneId: "Asia/Shanghai", colorScheme: "light", reducedMotion: "reduce",
  });
  // 用同一浏览器上下文的请求客户端登录，不在页面填入或截取凭据。
  const response = await ctx.request.post(origin + "/login", {
    form: { password: secret, next: "/" }, maxRedirects: 0, timeout: 9000,
  });
  assert.equal(response.status(), 303);
  assert.equal(response.headers().location, "/", "临时登录失败");
  const page = await ctx.newPage();
  page.setDefaultTimeout(8500);
  const faults = [];
  page.on("pageerror", err => faults.push(err.name));
  page.on("request", req => {
    if (/^https?:/.test(req.url()) && new URL(req.url()).origin !== origin) faults.push("外站请求");
  });
  const at = selector => page.locator(selector);
  const routes = {
    english: /^#\/cet\/(?:[1-9]|1\d|2[0-8])(?:\?step=[0-3])?$/,
    java: /^#\/courses\/java$/,
    neural: /^#\/courses\/neural$/,
    applied: /^#\/courses\/applied$/,
    review: /^#\/review$/,
    shelf: /^#\/shelf(?:\/[1-4])?$/,
  };
  const ids = Object.keys(routes);
  const home = at('.tabbar a[href="#/today"]');
  const trigger = at(".tabbar button[data-switch]");
  const panel = at(".switch-panel:visible");
  const main = at("main.view");
  const visible = el => el.waitFor({ state: "visible" });
  const closed = () => panel.waitFor({ state: "hidden" });
  const fits = async label => {
    const size = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      content: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth),
    }));
    assert(size.content <= size.width + 1, label + " 存在横向溢出 " + size.content + " / " + size.width);
    assert(Math.abs(size.width - page.viewportSize().width) <= 2, label + " 视口宽度不匹配");
  };
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready);
    await fits(name);
    await page.screenshot({ path: path.join(out, name + ".png"), animations: "disabled", caret: "hide" });
  };
  async function inspectGrid(container) {
    const grid = container.locator(".section-grid:visible");
    await visible(grid);
    const found = await grid.locator("a[data-section]:visible").evaluateAll(links =>
      links.map(a => a.dataset.section).sort());
    assert.deepEqual(found, ids.slice().sort(), "板块入口有遗漏或重复");
    const obscured=await grid.locator('a[data-section]').evaluateAll(items=>items.some(item=>{
      const b=item.getBoundingClientRect();
      return b.top<0||b.bottom>innerHeight||!item.contains(document.elementFromPoint(b.x+b.width/2,b.bottom-3));
    }));
    assert(!obscured,'有入口被导航栏挡住或需要下滚');
    return grid;
  }
  async function openPanel() {
    await trigger.click();
    await visible(panel);
    await fits("切换面板");
    return inspectGrid(panel);
  }
  async function go(grid, key) {
    const link = grid.locator('a[data-section="' + key + '"]');
    await link.click();
    await page.waitForURL(url => url.origin === origin && routes[key].test(url.hash));
    await closed();
    const name = ["java", "neural", "applied"].includes(key) ? "courses" : key==="english"?"cet":key;
    await visible(at('#app[data-page="' + name + '"]'));
    await visible(home);
    await visible(trigger);
    await fits(key);
    if (name === "courses") {
      await visible(main.locator('.track-intro[data-section="'+key+'"]'));
      const expected = await page.evaluate(track => window.APP_DATA.courses
        .filter(u => u.track === track).map(u => u.id), key);
      const actual = await main.locator('#tracks a.unit-row[href^="#/learn/"]')
        .evaluateAll(links => links.map(a => a.hash.split("/")[2].split("?")[0]));
      assert(expected.length > 0 && actual.length > 0, key + " 课程为空");
      assert.deepEqual(actual.slice().sort(), expected.slice().sort(), key + " 课程与入口不符");
    } else if (key === "review") {
      await visible(main.locator('a[href="#/phrases"]').first());
      await visible(main.locator('a[href="#/retain"]').first());
      await visible(main.locator('a[href^="#/cards"],a[href="#/memory"]').first());
    } else if (key === "english") {
      await visible(main.locator(".lesson-steps"));
    } else {
      await visible(main.locator(".media-card.book"));
      await visible(main.locator(".media-card.film"));
    }
  }
  async function returnHome() {
    await home.click();
    await visible(at('#app[data-page="today"]'));
    await closed();
    return inspectGrid(main);
  }

  mark("首次打开根路径和今日页均有六个学习入口");
  await page.goto(origin + "/");
  await inspectGrid(main);
  await page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 18000 });
  await page.goto(origin + "/#/today");
  await inspectGrid(main);
  for (const [width, height, tag] of [[390, 844, "01-手机"], [320, 640, "02-窄屏"], [1280, 860, "03-桌面"]]) {
    mark(width + " 像素首页直达六个板块，逐项验证底部返回");
    await page.setViewportSize({ width, height });
    await shot(tag + "-首页");
    for (const key of ids) {
      await go(await inspectGrid(main), key);
      if (key === "review") await shot(tag + "-复习");
      if (key === "java") await shot(tag + "-Java");
      await returnHome();
    }
    mark(width + " 像素内页切换，无需返回首页");
    await go(await inspectGrid(main), "shelf");
    for (const key of ids) {
      const grid = await openPanel();
      if (key === "java") await shot(tag + "-面板");
      await go(grid, key);
    }
    await returnHome();
  }

  mark("AI 周计划、讲义、视频与文档、移动端和桌面同步");
  await page.setViewportSize({width:390,height:844});
  await main.locator(".ai-start").click();
  await visible(main.locator(".ai-page"));
  await page.screenshot({path:path.join(out,"ai-program.png")});
  const program=JSON.parse(fs.readFileSync(path.join(root,"lessons/ai-program.json"),"utf8"));
  for(const [i,w] of program.entries()){
    await main.locator(".ai-weeks a").nth(i).click();
    await visible(main.locator('[aria-current="page"][href="#/ai-plan/'+(i+1)+'"]'));
    assert.equal(await main.locator(".ai-heading h1").innerText(),w.title);
    assert.deepEqual(await main.locator(".ai-resource").evaluateAll(ls=>ls.map(a=>a.href)),[...w.videos,...w.docs].map(x=>x[1]));
    assert.equal(await main.locator("[data-ai-check]").count(),6);
    await main.locator(".ai-guide summary").click();
    assert((await main.locator(".ai-guide").innerText()).includes(w.answer));
    assert.deepEqual(await main.locator(".unit-row").evaluateAll(ls=>ls.map(a=>a.hash)),w.ids.map(k=>"#/learn/"+k));
    await page.setViewportSize({width:320,height:670});
    await fits("AI周计划"+i);
  }
  await main.locator(".ai-weeks a").first().click();
  await visible(main.locator('[aria-current="page"][href="#/ai-plan/1"]'));
  const sent=page.waitForResponse(r=>r.url().endsWith("/api/state")&&r.request().method()==="PUT"&&r.request().postDataJSON()?.state?.prefs?.["ai8-log1"]?.value==="试验<1>"&&r.ok());
  await main.locator("[data-ai-check]").first().check();
  await main.locator("[data-ai-log]").fill("试验<1>");
  await sent;
  const desktop=await browser.newContext({storageState:{cookies:await ctx.cookies(),origins:[]}});
  const second=await desktop.newPage();
  await second.goto(origin+"/#/ai-plan/1");
  await second.waitForFunction(()=>document.querySelector('[data-ai-log]')?.value==='试验<1>',null,{timeout:8500});
  assert(await second.locator("[data-ai-check]").first().isChecked());
  await desktop.close();
  await ctx.setOffline(true);
  await page.reload({waitUntil:"domcontentloaded"});
  await visible(main.locator(".ai-guide"));
  assert.equal(await main.locator("[data-ai-log]").inputValue(),"试验<1>");
  await main.locator("[data-ai-check]").first().uncheck();
  await ctx.setOffline(false);
  await main.locator(".unit-row").first().click();
  await visible(main.locator(".lesson"));
  await openPanel();
  await panel.locator(".ai-start").click();
  await visible(main.locator(".ai-page"));
  await returnHome();
  mark("已选但未提交的摸底题，按 Escape 关闭板块面板后原样保留");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/#/diagnosis");
  const choice = main.locator('[data-do="pick"][data-k="1"]');
  await choice.click();
  const selected = main.locator('[data-do="pick"][aria-pressed="true"]');
  await visible(selected);
  const question = await main.locator(".question h1").innerText();
  const hash = new URL(page.url()).hash;
  await openPanel();
  await page.keyboard.press("Escape");
  await closed();
  assert.equal(new URL(page.url()).hash, hash);
  assert.equal(await main.locator(".question h1").innerText(), question);
  assert.equal(await selected.getAttribute("data-k"), "1");
  assert(await main.locator('[data-do="submit-choice"][data-k="1"]').isEnabled());
  await returnHome();

  mark("跨板块后分别续学专业课，按返回键只收起选择面板");
  await go(await inspectGrid(main),"java");
  const row=main.locator("#tracks a.unit-row").nth(1);
  const unit=await row.getAttribute("href");
  await row.click();
  await main.locator('.lesson-steps a').nth(1).click();
  await visible(main.locator('.lesson-steps a.on[href$="step=1"]'));
  await go(await openPanel(),"neural");
  await main.locator("#tracks a.unit-row").first().click();
  await visible(main.locator(".lesson"));
  await go(await openPanel(),"java");
  assert.equal(await main.locator(".track-intro a").getAttribute("href"),unit);
  await main.locator(".track-intro a").click();
  await visible(main.locator('.lesson-steps a.on[href$="step=1"]'));
  await openPanel();
  await page.goBack();
  await closed();
  await visible(main.locator('.lesson-steps a.on[href$="step=1"]'));
  await returnHome();

  mark("断网刷新后仍能选板块、跨板块切换和回首页");
  await ctx.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  const nav = await page.reload({ waitUntil: "domcontentloaded" });
  assert(nav?.fromServiceWorker(), "断网刷新没有使用离线缓存");
  await go(await inspectGrid(main), "java");
  await go(await openPanel(), "english");
  await go(await openPanel(), "review");
  await go(await openPanel(), "neural");
  await shot("04-离线切换");
  await returnHome();
  assert.deepEqual(faults, [], "页面报错或发起站外请求");
  console.log("通过  六个板块、页内切换、答题保留、离线、小屏和桌面。截图目录 " + out);
}

test().catch(err => {
  // 不打印请求头、页面内容和表单输入。临时服务和浏览器由 finally 清理。
  const message = err.name === "AssertionError" ? err.message.split("\n")[0] : err.name;
  console.error("失败  " + step + "  " + message + "  " + (err.stack?.match(/check-sections\.cjs:\d+:\d+/)?.[0] || ""));
  process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close().catch(() => {});
  if (server?.pid && server.exitCode === null && !server.signalCode) {
    const done = once(server, "exit").catch(() => {});
    server.kill();
    await Promise.race([done, sleep(3000, undefined, { ref: false })]);
  }
  if (temp && path.dirname(temp) === os.tmpdir() && path.basename(temp).startsWith("study-sections-check-")) {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
