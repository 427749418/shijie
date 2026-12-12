// 在 interview-site 目录运行 node tools/check-cet.cjs。只检查已构建的 dist。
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
const out = path.join(root, "preview/cet");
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
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "study-cet-check-"));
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


  const progress = async day => (await state()).cet?.[day] || {};
  const jump = i => '[data-cet="jump"][data-i="' + i + '"]';
  const pick = value => '[data-cet="pick"][data-value="' + value + '"]';
  const answerSet = u => u.quiz.map(q => q.correct);
  const home = "#app[data-page=today] .daily-english";
  const map = '#app[data-page="cet-map"]';
  const essay = '[data-cet-text="essay"]', trans = '[data-cet-text="trans"]';
  const submit = '[data-cet="submit"]', retry = '[data-cet="retry"]';
  const self = '[data-cet="self"]', check = '[data-cet-check]';
  const player = '.cet-player [data-en="playall"]';
  const screenshot = async name => {
    await page.evaluate(() => window.scrollTo({top:0, behavior:"instant"}));
    await shot(name);
  };
  const goto = async (route, selector) => {
    const hash = "#/" + route;
    if (new URL(page.url()).hash !== hash) {
      const prev = await at(".view").elementHandle();
      await page.evaluate(url => { location.hash = url; }, hash);
      await page.waitForFunction(old => !old.isConnected, prev);
      await prev.dispose();
    }
    await wait(selector);
  };
  const cetStep = (day, stage, selector = "#app[data-page=cet]") =>
    goto("cet/" + day + "?step=" + stage, selector);
  const hasGrade = day => page.waitForFunction(day => {
    const r = JSON.parse(localStorage.getItem("study.v1") || "{}").cet?.[day];
    return !!r?.graded && location.hash.includes("step=2");
  },day);
  const offline = async flag => {
    await ctx.setOffline(flag);
    await page.waitForFunction(flag => navigator.onLine !== flag,flag);
  };
  const reload = async (selector, noNetwork=false) => {
    const nav=await page.reload({waitUntil:"domcontentloaded"});
    if (noNetwork) assert(nav?.fromServiceWorker(), "断网刷新应使用离线包");
    await wait(selector);
  };
  const sync = async day => {
    const pushed=page.waitForResponse(r => r.url()===origin+"/api/state" &&
      r.request().method()==="PUT" && r.ok(),{timeout:15000});
    await offline(false);
    await pushed;
    const res=await ctx.request.get(origin+"/api/state");
    assert.equal(res.status(),200);
    const saved=(await res.json()).state;
    assert.deepEqual(saved.cet[day].answers, (await progress(day)).answers);
    assert(saved.cet[day].done);
    assert.deepEqual(saved.cet[1].first,(await progress(1)).first);
  };
  const checkPhrases = async day => {
    const prefix="c"+day+"_";
    const entries=Object.entries((await state()).phrases||{}).filter(([k])=>k.startsWith(prefix));
    assert.deepEqual(entries.map(([k])=>k).sort(),Array.from({length:5},(_,j)=>prefix+j));
    assert(entries.every(([,card])=>Number.isFinite(card.at) && card.at>0));
    return Object.fromEntries(entries);
  };
  async function choose(u,i,value) {
    const where=at(jump(i)).first();
    if (await where.isVisible() && await where.isEnabled()) await click(jump(i));
    await click(pick(value));
    await page.waitForFunction(({day,i,value})=>
      JSON.parse(localStorage.getItem("study.v1") || "{}").cet?.[day]?.answers?.[i]===value,
      {day:u.day,i,value});
  }
  async function fillQuiz(u,firstIndex=0) {
    for(let i=firstIndex;i<u.quiz.length;i++) {
      if((await progress(u.day)).answers?.[i]!==u.quiz[i].correct) await choose(u,i,u.quiz[i].correct);
    }
    assert.deepEqual((await progress(u.day)).answers,answerSet(u));
    await click(submit);
    await hasGrade(u.day);
    assert((await progress(u.day)).done, "全部正确后应标为完成");
    await checkPhrases(u.day);
  }
  // 记录 Web Audio 实际解码、开始调度的首段，不修改时长或绕过播放器。
  await page.addInitScript(() => {
    window.__cetValidClip=false;
    const start=AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start=function(...args){
      const result=start.apply(this,args);
      if(this.buffer?.duration>0.1 && this.buffer.getChannelData(0).some(x=>Math.abs(x)>0.001))
        window.__cetValidClip=true;
      return result;
    };
  });
  async function playNews(u){
    await wait(".cet-player");
    const shown=(await at(".view").innerText()).replace(/\s+/g," ");
    for(const p of [...u.paras,...u.translations])
      assert(!shown.includes(p.slice(0,35)), "听力未交卷即显示原文或翻译");
    await click(player);
    await page.waitForFunction(()=>window.__cetValidClip);
  }
  mark("核验匿名访问限制、28 天课程与离线音频");
  const anon=await fetch(origin+"/data/cet-02.json",{headers:{"X-Requested-With":"studyapp"},redirect:"manual"});
  assert.equal(anon.status,401);
  await anon.body?.cancel();
  await page.goto(origin+"/#/today");
  await wait(home);
  await page.waitForFunction(()=>!!navigator.serviceWorker?.controller,null,{timeout:18000});
  const units=await page.evaluate(()=>window.APP_DATA.cet);
  assert.equal(units.length,28);
  const unit=day=>units[day-1];
  let clips=0;
  for(let day=1;day<=units.length;day++){
    const u=unit(day);
    assert.equal(u.day,day);
    assert.equal(u.words.length,5);
    const bytes=fs.readFileSync(path.join(root,"dist/data/cet-"+String(day).padStart(2,"0")+".json"));
    assert.equal(createHash("sha256").update(bytes).digest("hex").slice(0,12),u.sound);
    const pack=JSON.parse(bytes.toString("utf8"));
    const lines=u.kind==="write"?[...u.model,u.ref]:u.paras.map(p=>
      p.replace(/\{\{(\d+)\}\}/g,(_,n)=>u.bank[u.quiz[n-1].correct]));
    if(["news","talk","conversation"].includes(u.kind))lines.push(...u.quiz.map(q=>q.q));
    const keys=new Set([...lines,...u.words.map(w=>w[0]),u.focus[0],u.speak]);
    assert.deepEqual(Object.keys(pack).sort(),[...keys].sort());
    for(const key of keys){
      const buf=Buffer.from(pack[key],"base64");
      assert(buf.length>200 && buf[0]===0xff && (buf[1]&0xe0)===0xe0,"损坏的音频片段，第 "+day+" 天");
    }
    clips+=keys.size;
  }
  mark("首页默认四级，手动切换入门和四级，课程计划可访问");
  await screenshot("01-首页");
  await click(home);
  await page.waitForURL(url=>/^#\/cet\/1(?:\?step=0)?$/.test(url.hash));
  await wait("#app[data-page=cet]");
  await screenshot("02-仔细阅读");
  await goto("cet-map",map);
  await screenshot("03-四级计划");
  await click('[data-cet="level"][data-level="basic"]');
  await wait('#app[data-page="english"],#app[data-page="english-map"]');
  await goto("today",home);
  await click(home);
  await wait('#app[data-page="english"]');
  await click('[data-cet="level"][data-level="cet"]');
  await wait('#app[data-page="cet"],#app[data-page="cet-map"]');
  await goto("today",home);
  await click(home);
  await wait('#app[data-page="cet"]');


  mark("仔细阅读，错一题交卷、刷新续作、保留首答与原复习排期");
  const read=unit(1), first=answerSet(read);
  first[0]=(first[0]+1)%4;
  await cetStep(1,1,pick(first[0]));
  await choose(read,0,first[0]);
  await screenshot("04-阅读作答");
  await reload(jump(0));
  assert.equal((await progress(1)).answers[0],first[0]);
  assert(!(await progress(1)).done);
  assert(!(await state()).phrases?.c1_0,"交卷前不应提前排期");
  for(let i=1;i<first.length;i++)await choose(read,i,first[i]);
  assert.deepEqual((await progress(1)).answers,first);
  await click(submit);
  await hasGrade(1);
  await wait(retry);
  assert(!(await progress(1)).done,"有错题时仍需订正");
  assert.deepEqual((await progress(1)).first,first);
  const scheduled=await checkPhrases(1);
  await screenshot("05-首答解析");
  await click(retry);
  await wait(pick(read.quiz[0].correct));
  await fillQuiz(read);
  assert.deepEqual((await progress(1)).first,first,"订正不得覆盖首次答案");
  assert.deepEqual(await checkPhrases(1),scheduled,"重做不得重置已排期的五个词组");
  await screenshot("06-完成订正");

  mark("听力交卷前隐藏原文，在线与断网播放首段，断网作答后恢复同步");
  await cetStep(2,0,".cet-player");
  await screenshot("07-短篇新闻");
  await playNews(unit(2));
  await offline(true);
  await reload(".cet-player",true);
  await playNews(unit(2));
  await cetStep(2,1,jump(0));
  await choose(unit(2),0,unit(2).quiz[0].correct);
  await reload(jump(0),true);
  assert.equal((await progress(2)).answers[0],unit(2).quiz[0].correct);
  await fillQuiz(unit(2),1);
  await screenshot("08-离线听力讲解");
  await sync(2);

  mark("320 像素窄屏，选词填空与长篇阅读段落匹配全部交卷");
  await page.setViewportSize({width:320,height:700});
  for(const [day,label] of [[3,"选词填空"],[6,"段落匹配"]]){
    const u=unit(day);
    assert.equal(u.quiz.length,10);
    await cetStep(day,0);
    await screenshot((day===3?"09":"11")+"-窄屏"+label);
    await cetStep(day,1,jump(0));
    await screenshot((day===3?"10":"12")+"-窄屏"+label+"答题");
    await fillQuiz(u);
    assert.deepEqual((await progress(day)).first,answerSet(u));
    await fits(label+"讲解");
  }

  mark("作文与段落翻译，草稿保留、字数及三项自评要求");
  await page.setViewportSize({width:390,height:844});
  const write=unit(7);
  for (const [stage,selector,text,name] of [
    [0,essay,write.model.join(" "),"13-四级写作"],
    [1,trans,write.ref,"14-汉译英"],
  ]) {
    await cetStep(7,stage,selector);
    const field=at(selector);
    await field.fill("A short draft.");
    await field.blur();
    if(await at(self).first().isVisible() && await at(self).first().isEnabled()) await click(self);
    assert(!(await progress(7)).done,"空白或过短的答案不得通过");
    await field.fill(text);
    await field.blur();
    await reload(selector);
    assert.equal(await field.inputValue(),text,"刷新前后草稿必须一致");
    await screenshot(name);
    assert.equal(await at(check).count(),3,"每项任务要有三个自评条件");
    for(let i=0;i<3;i++){
      const box=at(check).nth(i);
      if(!(await box.isChecked()))await box.evaluate(el=>el.click());
      assert(await box.isChecked(),"自评状态未更新");
    }
    await click(self);
    if(stage===0)assert(!(await progress(7)).done,"只完成作文时不应完成整课");
  }
  await page.waitForFunction(()=>JSON.parse(localStorage.getItem("study.v1")).cet?.["7"]?.done);
  await checkPhrases(7);
  await goto("cet-map",map);
  await screenshot("15-已学进度");
  assert.deepEqual((await progress(1)).first,first);
  mark("四级书影与入门记录隔离，重练保留首答和完成状态");
  await goto("shelf/1",".media-card.book");
  assert((await at(".view").innerText()).includes("The Gift of the Magi"));
  await click(".media-card.book [data-en=media]");
  assert((await state()).shelf.c3.done && !(await state()).shelf["3"]);
  await cetStep(1,2,'[data-cet="practice"]');
  await click('[data-cet="practice"]');
  await wait(".cet-passage");
  await cetStep(1,1,pick(first[0]));
  for(let i=0;i<first.length;i++)await choose(read,i,first[i]);
  await click(submit);
  await hasGrade(1);
  await wait(retry);
  assert((await progress(1)).done && (await progress(1)).needsReview);
  assert.deepEqual((await progress(1)).first,first);
  assert.deepEqual(await checkPhrases(1),scheduled);
  await goto("cet-map/retry",map);
  assert.equal(await at('.unit-row[href="#/cet/1"]').count(),1);
  mark("进度报告区分听读，四级词组到期后可以听音、翻面和排期");
  await goto("report",".cet-summary");
  const report=await at(".cet-summary .figures b").allTextContents();
  assert.deepEqual(report,["5 / 28","24 / 25","3 / 3"]);
  await page.clock.setFixedTime(new Date(scheduled.c1_0.at+100));
  await goto("phrases",'[data-en="flip"]');
  await click('[data-en="flip"]');
  assert((await at(".flashcard").innerText()).includes(read.words[0][0]));
  await click('[data-en="rate"][data-index="2"]');
  assert((await state()).phrases.c1_0.at>scheduled.c1_0.at+100);
  assert.deepEqual(faults,[], "页面报错或发起站外请求");
  console.log("通过  28 课、"+clips+" 个语音片段，四级阅读、听力、选词、匹配、写译、难度切换与离线。截图目录 "+out);
}

test().catch(err => {
  // 不打印请求头、页面内容和表单输入。临时服务和浏览器由 finally 清理。
  const message = err.name === "AssertionError" ? err.message.split("\n")[0] : err.name;
  console.error("失败  " + step + "  " + message + "  " + (err.stack?.match(/check-cet\.cjs:\d+:\d+/)?.[0] || ""));
  process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close().catch(() => {});
  if (server?.pid && server.exitCode === null && !server.signalCode) {
    const done = once(server, "exit").catch(() => {});
    server.kill();
    await Promise.race([done, sleep(3000, undefined, { ref: false })]);
  }
  if (temp && path.dirname(temp) === os.tmpdir() && path.basename(temp).startsWith("study-cet-check-")) {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
