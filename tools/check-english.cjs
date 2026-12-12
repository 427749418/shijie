// 在 interview-site 目录运行 node tools/check-english.cjs。只检查已构建的 dist。
// 使用站点服务的临时副本和一次性凭据，既不读取真实登录信息，也不改用户进度。
"use strict";

const assert = require("node:assert/strict");
const { randomBytes, scryptSync, createHash } = require("node:crypto");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const root = path.resolve(__dirname, "..");
const { chromium } = require(path.join(root, "node_modules/playwright-core"));
const out = path.join(root, "preview/english");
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
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "study-english-check-"));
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
  const en = name => 'button[data-en="' + name + '"]';
  const lineButton = '.en-line button[data-phrase], button.en-line[data-phrase]';
  const answer = (q, choice) => en("answer") + '[data-index="' + q + '"][data-choice="' + choice + '"]';
  const spoke = i => en("spoke") + '[data-index="' + i + '"]';
  const progress = async () => (await state()).english?.["1"] || {};
  const phraseCount = async () => Object.keys((await state()).phrases || {}).length;
  const stepPage = async (route, selector) => {
    const hash = "#/" + route;
    if (new URL(page.url()).hash !== hash) {
      const oldPage = await at(".view").elementHandle();
      await page.evaluate(value => { location.hash = value; }, hash);
      await page.waitForURL(url => url.hash === hash ||
        (/^english\/\d+$/.test(route) && url.hash === hash + "?step=0"));
      await page.waitForFunction(previous => !previous.isConnected, oldPage);
      await oldPage.dispose();
    }
    await wait(selector);
  };
  const resetScroll = () => page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  const onlyText = async text => {
    const content = await at(".view").innerText();
    assert(content.includes(text), "缺少页面内容 " + text);
  };
  async function offlineReload(selector) {
    const nav = await page.reload({ waitUntil: "domcontentloaded" });
    assert(nav?.fromServiceWorker(), "断网刷新没有命中离线包");
    await wait(selector);
  }
  const storedState = async () => {
    const resp = await ctx.request.get(origin + "/api/state");
    assert.equal(resp.status(), 200);
    return (await resp.json()).state;
  };
  // 不替换媒体文件，不伪造成功回调。用浏览器原生 Web Audio 播放并统计有声片段。
  await page.addInitScript(() => {
    const starts = [], ended = [];
    window.__englishAudioTest = { starts, ended };
    const original = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      const buffer = this.buffer;
      const valid = buffer?.duration > 0.1 && buffer.getChannelData(0).some(x => Math.abs(x) > 0.001);
      const i = starts.length;
      this.addEventListener("ended", () => ended.push(i), { once: true });
      const result = original.apply(this, args);
      starts.push({ valid, duration: buffer?.duration || 0 });
      return result;
    };
  });
  const plays = () => page.evaluate(() => window.__englishAudioTest.starts.length);
  async function play(selector, expected, timeout = 30000) {
    const previous = await plays();
    await click(selector);
    await page.waitForFunction(({ previous, expected }) => {
      const test = window.__englishAudioTest;
      return test.starts.length >= previous + expected &&
        test.ended.filter(i => i >= previous).length >= expected;
    }, { previous, expected }, { timeout });
    const clips = await page.evaluate(start => window.__englishAudioTest.starts.slice(start), previous);
    assert.equal(clips.length, expected, "实际播放片段数量不符");
    assert(clips.every(c => c.valid), "未能解码出可听见的 MP3 信号");
    return clips;
  }
  const firstRequests = [];
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.pathname === "/data/en-01.json") {
      firstRequests.push({ version: url.searchParams.get("v"), status: response.status(),
        header: response.request().headers()["x-requested-with"], fromCache: response.fromServiceWorker() });
    }
  });
  mark("检查 28 课及各课音频包，未登录的请求不可读取正文与语音");
  for (const entry of ["app-data.js", "en-01.json"]) {
    const res = await fetch(origin + "/data/" + entry, {
      headers: { "X-Requested-With": "studyapp" }, redirect: "manual",
    });
    assert.equal(res.status, 401);
    await res.body?.cancel();
  }
  await page.goto(origin + "/#/today");
  await wait(".daily-english");
  await page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 18000 });
  const units = await page.evaluate(() => window.APP_DATA.english);
  assert.equal(units?.length, 28, "需先构建完整英语课程");
  const titles = new Set();
  let soundCount = 0;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    assert.equal(unit.day, i + 1);
    assert(unit.title && unit.en && !titles.has(unit.title));
    titles.add(unit.title);
    assert(unit.lines.length >= 5 && unit.lines.length <= 8);
    assert.equal(unit.words.length, 3);
    assert.equal(unit.say.length, 2);
    assert.equal(unit.quiz.length, 2);
    assert(unit.task && unit.frame.includes("___") && unit.sample);
    for (const pair of [...unit.lines, ...unit.words]) assert(pair.length === 2 && pair.every(Boolean));
    for (const round of unit.say) assert(round.length === 4 && round.every(Boolean));
    for (const q of unit.quiz) {
      assert(q.q && q.why && new Set(q.options).size === 3 && q.options.length === 3);
      assert(Number.isInteger(q.correct) && q.correct >= 0 && q.correct < 3);
    }
    assert.match(unit.sound, /^[a-zA-Z0-9_-]+$/);
    const file = path.join(root, "dist", "data", "en-" + String(unit.day).padStart(2, "0") + ".json");
    const blob = fs.readFileSync(file);
    assert.equal(createHash("sha256").update(blob).digest("hex").slice(0, 12), unit.sound);
    const pack = JSON.parse(blob.toString("utf8"));
    const spoken = new Set([...unit.lines.map(row => row[0]), ...unit.words.map(row => row[0]),
      ...unit.say.flatMap(row => [row[0], row[2]]), unit.sample]);
    for (const text of spoken) {
      const audio = Buffer.from(pack[text] || "", "base64");
      assert(audio.length > 200 && audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0,
        "第 " + unit.day + " 天缺少有效的语音片段");
    }
    soundCount += spoken.size;
  }
  const unit = units[0], [q1, q2] = unit.quiz;
  await shot("01-今日英语");
  mark("多邻国跳转后手动记练习和撤销，不自动计分");
  const duo='.en-quick a[href="https://www.duolingo.com/learn"]';
  assert.equal(await at(duo).count(),1);
  assert.equal(await at(".duo-return").isVisible(),false);
  await at(duo).evaluate(a=>a.addEventListener("click",e=>e.preventDefault(),{once:true}));
  await click(duo);
  assert(!(await state()).prefs?.duoDay?.value);
  await click(".duo-return");
  assert.match((await state()).prefs.duoDay.value,/^\d{4}-\d\d-\d\d$/);
  assert(!(await progress()).done);
  mark("今日入口、逐句翻译、单句和全文播放");
  await click(".daily-english");
  await wait('[data-cet="level"][data-level="basic"]');
  await click('[data-cet="level"][data-level="basic"]');
  await page.waitForURL(url => /^#\/english\/1(?:\?step=0)?$/.test(url.hash));
  await wait(lineButton);
  assert.equal(await at(en('warmup')).getAttribute('aria-pressed'),'true');
  await click(en('warmup'));
  assert.equal((await state()).prefs.duoDay.value,"");
  await click(en('speed'));
  assert.equal((await state()).prefs.englishSlow.value,false);
  await click(en('speed'));
  await click('[data-role=echo]');
  assert.equal((await state()).prefs.echo.value,true);
  await click('[data-role=echo]');
  assert.equal(await at(".en-line").count(), unit.lines.length);
  for (const [sentence] of unit.lines) await onlyText(sentence);
  const visibleChinese = () => page.evaluate(s => document.querySelector(".view").innerText.includes(s), unit.lines[0][1]);
  const before = await visibleChinese();
  await click(en("translate"));
  await page.waitForFunction(({ s, before }) => document.querySelector(".view").innerText.includes(s) !== before,
    { s: unit.lines[0][1], before });
  if (before) await click(en("translate"));
  await onlyText(unit.lines[0][1]);
  await resetScroll();
  await shot("02-双语短文");
  const [one] = await play(lineButton, 1);
  const all = await play(en("playall"), unit.lines.length, 60000);
  assert.equal(all[0].duration, one.duration);
  assert(firstRequests.some(r => r.version === String(unit.sound) && r.header === "studyapp" && r.status === 200),
    "第一课未按版本号和登录头取回音频");
  const incomplete = async () => {
    await stepPage("english/1?step=3", "#app[data-page=english]");
    await onlyText(unit.task);
    if (await at(en("finish")).isVisible() && await at(en("finish")).isEnabled()) await click(en("finish"));
    assert(!(await progress()).done, "未满足条件时不应完成课程");
    assert.equal(await phraseCount(), 0, "课程未完成不应加入词组");
  };
  mark("阅读错题重答、保留首次答案，未完成前禁止跳关");
  await incomplete();
  const incorrect = (q1.correct + 1) % 3;
  await stepPage("english/1?step=1", answer(0, incorrect));
  await click(answer(0, incorrect));
  assert.equal((await progress()).answers[0], incorrect);
  assert.equal((await progress()).first[0], incorrect);
  await wait("#en-q0 .en-bad");
  assert.equal(await at("#en-q0 .en-good").count(), 0);
  await shot("03-读后理解");
  await page.reload();
  await wait(answer(0, q1.correct));
  assert.equal((await progress()).answers[0], incorrect);
  await click(answer(0, q1.correct));
  await onlyText(q1.why);
  assert.equal((await progress()).answers[0], q1.correct);
  assert.equal((await progress()).first[0], incorrect);
  await click(answer(1, q2.correct));
  await onlyText(q2.why);
  const expected = [q1.correct, q2.correct], first = [incorrect, q2.correct];
  assert.deepEqual((await progress()).answers, expected);
  assert.deepEqual((await progress()).first, first);
  await incomplete();
  mark("两轮开口练习与个人复述，词组只安排一次");
  await stepPage("english/1?step=2", spoke(0));
  await onlyText(unit.say[0][0]);
  await click(spoke(0));
  assert.equal((await progress()).spoken[0], true);
  await incomplete();
  await stepPage("english/1?step=2", spoke(1));
  await onlyText(unit.say[1][0]);
  await resetScroll();
  await shot("04-对话开口");
  await click(spoke(1));
  assert.deepEqual((await progress()).spoken, [true, true]);
  await stepPage("english/1?step=3", en("finish"));
  await onlyText(unit.task);
  await onlyText(unit.frame);
  await resetScroll();
  await shot("05-个人复述");
  await click(en("finish"));
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("study.v1")).english["1"].done);
  assert.equal(await phraseCount(), 3);
  assert.deepEqual((await progress()).first, first);
  const phraseIds = Object.keys((await state()).phrases).sort();
  const complete = await progress();
  const initial = (await state()).phrases;
  assert.deepEqual(phraseIds, ["1_0", "1_1", "1_2"]);
  assert.deepEqual(phraseIds.map(k => initial[k].at - complete.finished), [600000, 86400000, 86400000]);
  await stepPage("phrases", '#app[data-page="phrases"]');
  assert.equal(await at(en("flip")).count(), 0);
  await page.clock.setFixedTime(new Date(complete.finished + 601000));
  await page.reload();
  await wait(en("flip"));
  await onlyText(unit.words[0][1]);
  await click(en("flip"));
  await onlyText(unit.words[0][0]);
  await shot("06-词组复习");
  await click(en("rate") + '[data-index="2"]');
  assert((await state()).phrases["1_0"].at > complete.finished + 601000);
  await stepPage("report", ".en-summary");
  assert.deepEqual(await at(".en-summary .figures b").allTextContents(), ["1", "50%", "2"]);
  mark("28 天目录、书影音和 320 像素窄屏");
  await stepPage("english-map", '#app[data-page="english-map"]');
  assert.equal(await at('.unit-row[href^="#/english/"]').count(), 28);
  await onlyText(units.at(-1).title);
  await shot("07-英语目录");
  await stepPage("shelf", '#app[data-page="shelf"]');
  assert.equal(await at(".media-card.book").count(), 1);
  assert.equal(await at(".media-card.film").count(), 1);
  assert.equal(await at(".week-pick a").count(), 4);
  assert.equal(await at(".media-card .companion").count(),2);
  await click(".media-card.book .companion");
  await wait(lineButton);
  await onlyText(units[6].title);
  await stepPage("shelf",'#app[data-page="shelf"]');
  assert((await at(".view").innerText()).trim().length > 50, "书影音页面缺少内容");
  await shot("08-书影音");
  await click('.week-pick a[href="#/shelf/4"]');
  await wait('.week-pick a.on[href="#/shelf/4"]');
  await click(en("media") + '[data-index="28"]');
  assert.equal((await state()).shelf["28"].done, true);
  await page.setViewportSize({ width: 320, height: 700 });
  await fits("窄屏书影音");
  await stepPage("english/28", lineButton);
  await onlyText(units.at(-1).lines[0][0]);
  await shot("09-窄屏第28天");
  await stepPage("english/1", lineButton);
  await wait(en("playall"));
  await fits("窄屏第一课");
  mark("断网重载已读文章、离线听读、成绩恢复和补交同步");
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await ctx.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await offlineReload(lineButton);
  await onlyText(unit.lines[0][0]);
  await play(lineButton, 1);
  assert(firstRequests.some(r => r.fromCache && r.status === 200), "离线重载后未取回已缓存音频");
  await stepPage("english/1?step=1", answer(0, q1.correct));
  await offlineReload(answer(1, q2.correct));
  assert.deepEqual((await progress()).answers, expected);
  assert.deepEqual((await progress()).first, first);
  assert((await progress()).done);
  assert.deepEqual(Object.keys((await state()).phrases).sort(), phraseIds);
  // 在离线状态下实际新增第二课记录，避免仅验证已经上传的数据。
  const second = units[1].quiz[0];
  await stepPage("english/2?step=1", answer(0, second.correct));
  await click(answer(0, second.correct));
  await offlineReload(answer(0, second.correct));
  assert.equal((await state()).english["2"].answers[0], second.correct);
  await shot("10-离线进度");
  const pushed = page.waitForResponse(r => r.url() === origin + "/api/state" && r.request().method() === "PUT" && r.ok());
  await ctx.setOffline(false);
  await pushed;
  const synced = await storedState();
  assert.equal(synced.english["2"].answers[0], second.correct);
  assert.deepEqual(synced.english["1"].answers, expected);
  assert.deepEqual(synced.english["1"].first, first);
  assert(synced.english["1"].done);
  assert.deepEqual(Object.keys(synced.phrases).sort(), phraseIds);
  assert.deepEqual(faults, [], "页面报错或发起站外请求");
  console.log("通过  28 课、" + soundCount + " 个语音片段、读听说、错题重答、词组、离线与进度同步。截图目录 " + out);
}

test().catch(err => {
  // 不打印请求头、页面内容和表单输入。临时服务和浏览器由 finally 清理。
  const message = err.name === "AssertionError" ? err.message.split("\n")[0] : err.name;
  console.error("失败  " + step + "  " + message + "  " + (err.stack?.match(/check-english\.cjs:\d+:\d+/)?.[0] || ""));
  process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close().catch(() => {});
  if (server?.pid && server.exitCode === null && !server.signalCode) {
    const done = once(server, "exit").catch(() => {});
    server.kill();
    await Promise.race([done, sleep(3000, undefined, { ref: false })]);
  }
  if (temp && path.dirname(temp) === os.tmpdir() && path.basename(temp).startsWith("study-english-check-")) {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
