// 在 interview-site 目录运行 node tools/check-lessons.cjs。只检查已构建的 dist。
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
const out = path.join(root, "preview/new");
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
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "study-lesson-check-"));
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
  const wait = selector => at(selector).first().waitFor({ state: "visible" });
  const click = async selector => {
    await wait(selector);
    await at(selector).first().evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await at(selector).first().click();
  };
  const tab = route => click('.tabbar a[href="#/' + route + '"]');
  const state = () => page.evaluate(() => JSON.parse(localStorage.getItem("study.v1") || "{}"));
  const fits = async label => {
    const size = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      content: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth),
    }));
    assert(size.content <= size.width + 1, label + " 横向溢出 " + size.content + " / " + size.width);
    assert(Math.abs(size.width - page.viewportSize().width) <= 2, label + " 视口宽度不匹配");
  };
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready);
    await fits(name);
    await page.screenshot({ path: path.join(out, name + ".png"), animations: "disabled", caret: "hide" });
  };
  const home = async () => {
    await tab("today");
    await wait(".hero .go");
  };
  mark("今日、换课和按内容搜索");
  await page.goto(origin + "/#/today");
  await wait(".hero .go");
  await page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 18000 });
  await shot("01-今日");
  const unit = await page.evaluate(() => window.APP_DATA.courses.find(item => item.id === "jv-02"));
  assert(unit && unit.quiz.length === 3 && unit.recall.length === 2, "缺少线程池课或题目数量异常");
  await click('.hero .go');
  await wait(".lesson blockquote");
  assert.notEqual(await at(".lesson h1").innerText(), unit.title, "首次课程应能切换到 Java 专题");
  await tab("courses");
  await wait("#filter-lessons");
  const count = await at("#tracks .unit-row").count();
  assert(count >= 3);
  await shot("02-课程");
  await click('.segments a[href="#/courses/java"]');
  await wait('.segments a.on[href="#/courses/java"]');
  assert.equal(await at("#tracks .track-card").count(), 1);
  const size = await at("#tracks .unit-row").count();
  assert(size < count);
  await at("#filter-lessons").fill("不存在的章节-xy999");
  assert.equal(await at("#tracks .unit-row").count(), 0);
  await at("#filter-lessons").fill("线程池");
  const unitLink = '.unit-row[href="#/learn/jv-02"]';
  await wait(unitLink);
  assert((await at("#tracks .unit-row").count()) < size);
  await click(unitLink);
  await wait(".lesson blockquote");
  assert.equal(await at(".lesson h1").innerText(), unit.title);
  assert.equal(await at(".lesson blockquote").textContent(), unit.hook);
  await shot("03-原理");
  mark("推演、实践笔记、参考答案与刷新续学");
  await click('.lesson-next a[href$="step=1"]');
  await wait(".lesson .trap");
  assert.equal(await at(".lesson pre code").textContent(), unit.example.code);
  await shot("04-推演");
  await click('.lesson-next a[href$="step=2"]');
  const note = 'textarea[data-note="jv-02"]';
  const text = "10 个线程，每项 500 毫秒，理想吞吐为每秒 20 项。\n先验证排队时间，再核对下游容量。";
  await at(note).fill(text);
  await click(".solution summary");
  await wait(".solution[open] p");
  assert.equal(await at(".solution p").textContent(), unit.challenge.answer);
  await shot("05-实践");
  await page.reload();
  await wait(note);
  assert.equal(await at(note).inputValue(), text);
  await home();
  assert.equal(await at(".hero .go").getAttribute("href"), "#/learn/jv-02");
  await click(".hero .go");
  await wait(note);
  assert.equal(await at(note).inputValue(), text);

  mark("三题错一道、保留首次得分、只重练错题");
  await click('.lesson-next a[href="#/quiz/jv-02"]');
  async function answer(i, right) {
    const q = unit.quiz[i];
    await wait(".question .answer");
    assert.equal(await at(".question h1").textContent(), q.q);
    const choice = right ? q.correct : (q.correct + 1) % q.options.length;
    await click('.answer[data-k="' + choice + '"]');
    await wait(".feedback." + (right ? "right" : "miss"));
    assert.equal(await at(".feedback p").textContent(), q.why);
    assert.equal(await at(".answer.right").getAttribute("data-k"), String(q.correct));
    assert.equal(await at(".answer:enabled").count(), 0);
  }
  const next = () => click('[data-do="next-question"]');
  await answer(0, true); await next();
  await answer(1, false);
  await shot("06-错题反馈");
  await page.reload();
  await wait(".feedback.miss");
  assert.equal(await at(".question h1").textContent(), unit.quiz[1].q);
  await next(); await answer(2, true); await next();
  await wait(".finished");
  const first = (await state()).study[unit.id];
  assert.deepEqual(first.wrong, [1]);
  assert.equal(first.first, 2);
  assert.equal(first.passed, false);
  await click('[data-do="redo"]');
  await answer(1, true);
  assert.equal(await at('[data-do="next-question"]').textContent(), "查看结果");
  await next();
  await wait(".finished");
  assert((await at(".finished h1").textContent()).includes("通过"));
  const record = await state();
  const pass = record.study[unit.id];
  assert.equal(pass.passed, true);
  assert.deepEqual(pass.wrong, []);
  assert.deepEqual([pass.first, pass.tries, pass.hits, pass.total], [2, 2, 3, 4]);
  assert.equal(record.checkins.length, 1);
  const nextDay = new Date(Date.parse(pass.day + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
  for (const i of [0, 1]) {
    const c = record.cards[unit.id + "-r" + i];
    assert(c && c.b === 1, "重复做题不应覆盖卡片");
    if (i===0) assert(Math.abs(c.at-c.t-600000)<1000, "错题需间隔 10 分钟主动回忆");
    else assert.equal(c.d,nextDay, "第二张回忆卡应安排在次日");
  }
  await shot("07-通过");
  mark("主动回忆、翻面、评分和归入错题");
  await tab("cards");
  await click('a[href="#/errors"]');
  await wait('#app[data-page="errors"]');
  assert.equal(await at('[data-do="redo"]').count(), 0);
  await tab("cards");
  const card = await page.evaluate(() => APP_DATA.cards.find(c => c.id === "jv-02-r0"));
  assert(card && card.lesson === unit.id);
  await click('a[href="#/cards/deck/' + card.deck + '"]');
  await click('a[href="#/card/' + card.id + '"]');
  await wait(".flash-q");
  assert.equal(await at(".flash-q").textContent(), unit.recall[0].q);
  assert.equal(await at(".flash-a").count(), 0);
  await click(".flashcard");
  await wait(".flash-a");
  assert((await at(".flash-a").textContent()).includes(unit.recall[0].a.split("\n")[0]));
  await shot("08-回忆卡");
  await click('[data-act="rate"][data-grade="0"]');
  await wait('#app[data-page="deck"]');
  assert.equal((await state()).cards[card.id].b, 0);
  await tab("cards");
  await click('a[href="#/cards/wrong"]');
  await wait('a[href="#/card/' + card.id + '"]');
  mark("互动实验：改变输入，验证图表数值与重置");
  await tab("courses");
  await click('a[href="#/labs"]');
  await click('a[href="#/lab/jv-02"]');
  const slider = at('.slider input[type="range"]').first();
  const labValue = async () => parseFloat(await at(".chart-value b").innerText());
  assert.equal(await labValue(), 80);
  const x0 = await at("#chart circle").getAttribute("cx");
  await slider.press("ArrowRight");
  assert.equal(await labValue(), 90);
  assert.notEqual(await at("#chart circle").getAttribute("cx"), x0);
  assert((await at("#result").textContent()).includes("10.0"));
  assert.equal((await state()).study[unit.id].lab, true);
  await shot("09-线程池实验");
  await click('[data-do="reset-lab"]');
  assert.equal(await labValue(), 80);
  await click('.crumb a[href="#/labs"]');
  await click('a[href="#/lab/nn-02"]');
  const lr = at('.slider input[type="range"]').first();
  for (let i = 0; i < 5; i++) await lr.press("ArrowRight");
  assert.equal(await lr.inputValue(), "0.5");
  assert.equal(await labValue(), 0);
  await shot("10-梯度下降");

  mark("学习报告、笔记、主题、进度同步");
  await tab("me");
  await click('a[href="#/report"]');
  await wait(".hist .column");
  assert.equal(await at(".hist .column").count(), 7);
  assert.match(await at('a[href="#/errors"]').innerText(), /75%/);
  assert.match(await at('a[href="#/cards/wrong"]').innerText(), /1\s*张/);
  assert.match(await at(".path-tile.java").innerText(), /1\s*\//);
  await shot("11-学习报告");
  await click('a[href="#/notes"]');
  await wait(".entry-note p");
  assert.equal(await at(".entry-note p").textContent(), text);
  await tab("me");
  await click('[data-act="theme"]');
  await wait('html[data-theme="dark"]');
  await click('[data-act="sync"]');
  await page.waitForFunction(() => document.querySelector("#sync-note")?.textContent.startsWith("已同步"));
  const saved = (await (await ctx.request.get(origin + "/api/state")).json()).state;
  assert.equal(saved.notes[unit.id].value, text);
  assert(saved.study[unit.id].passed && saved.study["nn-02"].lab);
  await home();
  await page.reload();
  await wait('.hero .go');
  assert.equal(await at("html").getAttribute("data-theme"), "dark");
  assert.equal((await state()).study[unit.id].passed, true);
  assert.notEqual(await at(".hero .go").getAttribute("href"), "#/learn/jv-02");
  await shot("12-深色今日");

  mark("记忆保持率、每日上限、逐题排期和忘记后回忆");
  await click('a[href="#/memory"]');
  await wait(".routine");
  await click('[data-do="retention"][data-k="95"]');
  await click('[data-do="quota"][data-k="5"]');
  assert.equal((await state()).prefs.retention.value,95);
  assert.equal((await state()).prefs.daily.value,5);
  await shot("17-记忆计划");
  await click('a[href="#/calendar"]');
  await wait('a[href="#/card/jv-02-r0"]');
  await click('a[href="#/card/jv-02-r0"]');
  await click('.curve summary');
  await wait('.curve[open] .chart');
  assert((await at(".curve .chart").boundingBox()).height > 95);
  await shot("18-记忆曲线");
  await page.evaluate(()=>{const orig=Date.now;Date.now=()=>orig()+65000;});
  await home();
  await wait('.first-review');
  await click('.first-review');
  await wait('.flash-q');
  assert.equal(await at('.flash-q').textContent(),unit.recall[0].q);
  await at('#recall-draft').fill('用自己的话解释');
  await click('.flashcard');
  assert.equal(await at('#recall-draft').inputValue(),'用自己的话解释');
  await click('[data-act="rate"][data-grade="2"]');
  await page.reload();
  await home();
  mark("320 像素窄屏与桌面布局");
  await page.setViewportSize({ width: 320, height: 690 });
  await shot("13-窄屏");
  await tab("courses");
  await wait(unitLink);
  await fits("窄屏课程");
  await click(unitLink);
  await click('.lesson-next a[href$="step=1"]');
  await wait(".lesson pre code");
  await fits("窄屏代码");
  await tab("me");
  await click('[data-act="theme"]');
  await wait('html[data-theme="light"]');
  await page.setViewportSize({ width: 1366, height: 930 });
  await home();
  await shot("14-桌面今日");
  await tab("courses");
  await wait(unitLink);
  await shot("15-桌面课程");
  await click(unitLink);
  await wait(".lesson h1");
  await fits("桌面精读");

  mark("离线重载，查看精读并修改笔记，重新联网后同步");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await ctx.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  const offline = await page.reload({ waitUntil: "domcontentloaded" });
  assert(offline && offline.fromServiceWorker(), "断网时未从离线缓存加载");
  await wait(".lesson h1");
  assert.equal(await at(".lesson h1").textContent(), unit.title);
  await click('.lesson-steps a[href$="step=2"]');
  await wait(note);
  assert.equal(await at(note).inputValue(), text);
  await at(note).fill(text + "\n离线补充：控制队列上限。");
  await page.reload({ waitUntil: "domcontentloaded" });
  await wait(note);
  assert.match(await at(note).inputValue(), /离线补充/);
  const pushed = page.waitForResponse(r => r.url() === origin + "/api/state" && r.request().method() === "PUT" && r.ok());
  await ctx.setOffline(false);
  await pushed;
  assert.match((await (await ctx.request.get(origin + "/api/state")).json()).state.notes[unit.id].value, /离线补充/);
  assert.deepEqual(faults, [], "出现未捕获的页面异常或外站请求");
  console.log("通过  课程、重练、回忆卡、实验、报告、离线与同步。截图目录 " + out);
}

test().catch(err => {
  // 不打印请求头、页面内容和表单输入。临时服务和浏览器由 finally 清理。
  const message = err.name === "AssertionError" ? err.message.split("\n")[0] : err.name;
  console.error("失败  " + step + "  " + message + "  " + (err.stack?.match(/check-lessons\.cjs:\d+:\d+/)?.[0] || ""));
  process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close().catch(() => {});
  if (server?.pid && server.exitCode === null && !server.signalCode) {
    const done = once(server, "exit").catch(() => {});
    server.kill();
    await Promise.race([done, sleep(3000, undefined, { ref: false })]);
  }
  if (temp && path.dirname(temp) === os.tmpdir() && path.basename(temp).startsWith("study-lesson-check-")) {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
