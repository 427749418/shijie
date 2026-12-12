// 在 interview-site 目录运行 node tools/check-transfer.cjs。只检查已构建的 dist。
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
const out = path.join(root, "preview/transfer");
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
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "study-transfer-check-"));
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
  // 仅替换页面时钟。浏览器的网络、事件及后端会话仍用真实时间。
  const DAY = 86400000, start = Date.parse("2026-12-12T15:30:00+08:00");
  const clock = time => page.clock.setFixedTime(new Date(time));
  const op = action => '[data-do="' + action + '"]';
  const pick = index => click(op("pick") + '[data-k="' + index + '"]');
  const submit = sure => click(op("submit-choice") + '[data-k="' + Number(sure) + '"]');
  const baseline = async () => (await state()).prefs?.baseline?.value;
  const result = async () => (await state()).transfer?.["nn-01"];
  const correct = q => q.correct;
  const wrong = q => (q.correct + 1) % q.options.length;
  const go = async route => {
    const value = "#/" + route;
    if ((await page.evaluate(() => location.hash)) === value) await page.reload();
    else await page.evaluate(v => { location.hash = v; }, value);
    await wait('#app[data-page="' + route.split("/")[0] + '"]');
  };
  const text = async (selector, needle) => {
    await wait(selector);
    assert((await at(selector).first().textContent()).includes(needle), "文案不符 " + selector + " / " + needle);
  };
  const order = () => at(op("pick")).evaluateAll(list => list.map(el => Number(el.dataset.k)));
  async function showTrial(q) {
    await text(".question.delayed h1", q.q);
    assert.equal(await at(op("pick")).count(), q.options.length);
    assert.equal(await at(".feedback").count(), 0);
    assert.equal(await at(op("submit-choice") + ":disabled").count(), 2);
    const ids = await order();
    assert.deepEqual(ids.slice().sort(), q.options.map((_, i) => i).sort());
    assert.deepEqual(await at(op("pick") + " b").allTextContents(), ids.map(i => q.options[i]));
    await fits("未作答");
    return ids;
  }
  async function feedback(q, hit) {
    await text(".feedback." + (hit ? "right" : "miss"), q.why);
    await text(".feedback", q.options[q.correct]);
    assert.equal(await at(op("pick")).count(), 0);
    await fits("答后反馈");
  }

  mark("空进度摸底，选项可修改，未提交时不显示正误");
  await clock(start);
  await page.goto(origin + "/#/today");
  await page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 18000 });
  const { bank, lesson } = await page.evaluate(() => ({
    bank: window.APP_DATA.diagnosis,
    lesson: window.APP_DATA.courses.find(u => u.id === "nn-01"),
  }));
  assert.equal(bank?.length, 12, "需先构建两组摸底题");
  assert.equal(lesson?.transfer?.length, 3, "nn-01 缺少迁移题");
  const trials = lesson.transfer;
  assert.equal(new Set(trials.map(q => q.q)).size, 3);
  assert(trials.every(t => lesson.quiz.every(q => q.q !== t.q)), "换题不得直接重复随堂题");
  await click('a[href="#/diagnosis"]');
  await showTrial(bank[0]);
  await pick(correct(bank[0]));
  await pick(wrong(bank[0]));
  assert.equal(await at(".answer.selected").count(), 1);
  assert.equal(await at(".answer.selected").getAttribute("data-k"), String(wrong(bank[0])));
  assert.equal(await at(op("submit-choice") + ":enabled").count(), 2);
  assert.equal(await at(".feedback").count(), 0);
  assert.equal((await baseline())?.answers?.length || 0, 0);
  await shot("01-摸底待提交");
  await submit(true);
  await feedback(bank[0], false);
  await page.reload();
  await feedback(bank[0], false);
  assert.equal((await baseline()).answers.length, 1);
  assert.equal((await baseline()).answers[0].sure, true);
  await shot("02-反馈恢复");
  await click(op("continue-screening"));

  mark("错配把握度、薄弱课推荐、轮换题组");
  for (let i = 1; i < 6; i++) {
    await showTrial(bank[i]);
    if (i === 2) await click(op("pass-choice"));
    else { await pick(correct(bank[i])); await submit(i !== 1); }
    await feedback(bank[i], i !== 2);
    if (i === 1) await text(".feedback", "不够确定");
    if (i === 2) await text(".feedback", "没想起来");
    await click(op("continue-screening"));
  }
  await text(".summary-stat", "4 / 6");
  await text(".view", "有把握却答错 1 题");
  await text(".view", "不确定但答对 1 题");
  assert.equal(await at(".diag-score").count(), 3);
  assert.equal(await at(".view a.step-row").first().getAttribute("href"), "#/learn/" + bank[0].unit);
  assert.equal((await baseline()).answers.length, 6);
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot("03-摸底结果");
  await click("details.solution:last-of-type summary");
  await click(op("reset-screening"));
  await showTrial(bank[6]);
  assert.notEqual(bank[6].q, bank[0].q);
  assert.equal((await baseline()).set, 1);
  assert.equal((await baseline()).answers.length, 0);

  mark("实做随堂题，未通过与通过后满 24 小时前均不可提前进入");
  const route = "transfer/nn-01";
  await go(route);
  await text(".view", "请先通过");
  assert.equal(await at(op("pick")).count(), 0);
  await go("quiz/nn-01");
  for (const q of lesson.quiz) {
    await text(".question h1", q.q);
    await click(op("answer") + '[data-k="' + q.correct + '"]');
    await wait(".feedback.right");
    await click(op("next-question"));
  }
  await wait(".finished");
  const completed = await state();
  assert.equal(completed.study[lesson.id].passed, true);
  assert.equal(completed.study[lesson.id].passedAt, start);
  const memory = completed.cards;
  assert(memory["nn-01-r0"], "课程没有生成主动回忆卡");
  await go("retain");
  await wait(".retain-intro");
  await shot("04-换题排期");
  await clock(start + DAY - 1);
  await go(route);
  await wait(".summary-next");
  assert.equal(await at(op("pick")).count(), 0);
  assert(!(await at(".view").textContent()).includes(trials[0].q), "首轮未到期却提前展示了题干");
  await page.setViewportSize({ width: 320, height: 690 });
  await fits("窄屏排期");
  const due = async (day, stage) => {
    await clock(start + day * DAY);
    await go("retain");
    await wait(".retain-intro");
    await fits("320 宽换题列表");
    await click('a[href="#/' + route + '"]');
    return showTrial(trials[stage]);
  };
  async function commit(stage, answer, sure, day, nextStage, nextDay) {
    const q = trials[stage];
    const prior = (await result())?.history?.length || 0;
    await pick(answer);
    assert.equal((await result())?.history?.length || 0, prior);
    await submit(sure);
    await feedback(q, answer === q.correct);
    const r = await result();
    assert.equal(r.stage, nextStage);
    assert.equal(r.at, nextDay === null ? 0 : start + nextDay * DAY);
    assert.equal(r.history.length, prior + 1);
    const last = r.history.at(-1);
    assert.deepEqual([last.stage, last.answer, last.sure, last.advance, last.at],
      [stage, answer, sure, nextStage > stage, start + day * DAY]);
    assert.equal(await at(".milestones .complete").count(), nextStage);
  }
  mark("首次答错不得晋级，次日同关换选项顺序，首答不得被重试覆盖");
  const firstOrder = await due(1, 0);
  await shot("05-窄屏换题");
  await commit(0, wrong(trials[0]), true, 1, 0, 2);
  await text(".summary-next", "明天再试");
  await page.reload();
  await feedback(trials[0], false);
  await clock(start + 2 * DAY - 1);
  await go(route);
  await wait(".summary-next");
  assert.equal(await at(op("pick")).count(), 0);
  const retryOrder = await due(2, 0);
  assert.notEqual(firstOrder.indexOf(trials[0].correct), retryOrder.indexOf(trials[0].correct));
  await commit(0, correct(trials[0]), true, 2, 1, 5);
  assert.equal((await result()).first[0].ok, false);
  await clock(start + 5 * DAY - 1);
  await go(route);
  await wait(".summary-next");
  assert(!(await at(".view").textContent()).includes(trials[1].q));
  assert.equal(await at(op("pick")).count(), 0);

  mark("猜对仍需复习，次日确认后再等 7 天");
  await due(5, 1);
  await commit(1, correct(trials[1]), false, 5, 1, 6);
  await text(".feedback", "不够确定");
  await text(".summary-next", "明天再试");
  await shot("06-猜对不晋级");
  await due(6, 1);
  await commit(1, correct(trials[1]), true, 6, 2, 13);
  await clock(start + 13 * DAY - 1);
  await go(route);
  await wait(".summary-next");
  assert(!(await at(".view").textContent()).includes(trials[2].q));
  assert.equal(await at(op("pick")).count(), 0);

  mark("离线完成最后一关，离线刷新和重新联网回传");
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await ctx.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await due(13, 2);
  await commit(2, correct(trials[2]), true, 13, 3, null);
  const offline = await page.reload({ waitUntil: "domcontentloaded" });
  assert(offline?.fromServiceWorker(), "断网时未命中离线包");
  await text(".summary-next", "三轮检验已全部通过");
  await fits("窄屏完成态");
  const final = await result();
  assert.deepEqual(final.first.map(x => [x.ok, x.sure]), [[false, true], [true, false], [true, true]]);
  assert.deepEqual([final.missed, final.history.length], [1, 5]);
  assert.deepEqual((await state()).cards, memory, "延迟检验不应改变 FSRS 记录");
  const pushed = page.waitForResponse(r => r.url() === origin + "/api/state" && r.request().method() === "PUT" && r.ok());
  await ctx.setOffline(false);
  await pushed;
  const stored = (await (await ctx.request.get(origin + "/api/state")).json()).state;
  assert.equal(stored.transfer[lesson.id].stage, 3);
  assert.equal(stored.transfer[lesson.id].history.length, 5);

  mark("学习报告分别核对随堂与换题首答，排除重练次数");
  await go("retain");
  await text(".summary-stat", "1 /");
  await text(".view", "三轮已通过");
  await click('a[href="#/report"]');
  await wait(".evidence-grid");
  const stats = await at(".evidence-grid > div").evaluateAll(rows => rows.map(row =>
    ["span", "b", "small"].map(tag => row.querySelector(tag).textContent.trim())));
  assert.deepEqual(stats, [["随堂首答", "100%", "3 / 3 题"], ["换题首答", "67%", "2 / 3 题"]]);
  await text(".evidence", "有把握却答错 1 次");
  await fits("窄屏报告");
  await page.setViewportSize({ width: 390, height: 844 });
  await at(".evidence").evaluate(el => el.scrollIntoView({ block: "start", behavior: "instant" }));
  await shot("07-首答报告");
  await clock(start + 30 * DAY);
  await go(route);
  await text(".summary-next", "三轮检验已全部通过");
  assert.equal(await at(op("pick")).count(), 0);
  assert.deepEqual(faults, [], "页面报错或向站外发起请求");
  console.log("通过  摸底、换题、信心标记、间隔、统计与离线恢复。截图目录 " + out);
}

test().catch(err => {
  // 不打印请求头、页面内容和表单输入。临时服务和浏览器由 finally 清理。
  const message = err.name === "AssertionError" ? err.message.split("\n")[0] : err.name;
  console.error("失败  " + step + "  " + message + "  " + (err.stack?.match(/check-transfer\.cjs:\d+:\d+/)?.[0] || ""));
  process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close().catch(() => {});
  if (server?.pid && server.exitCode === null && !server.signalCode) {
    const done = once(server, "exit").catch(() => {});
    server.kill();
    await Promise.race([done, sleep(3000, undefined, { ref: false })]);
  }
  if (temp && path.dirname(temp) === os.tmpdir() && path.basename(temp).startsWith("study-transfer-check-")) {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
