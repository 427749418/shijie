// node tools/check-memory.cjs — 仅用 Node 内置模块和发版用的 FSRS 文件。
// 虚拟时钟、临时卡组和空浏览器外壳，不联网，不访问学习进度。
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

process.env.TZ = 'Asia/Shanghai';
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const midnight = Date.parse('2026-12-10T00:00:00+08:00');
const minute = 60_000, hour = minute * 60, day = hour * 24;
const noop = () => {};
const ctx = vm.createContext({
  now: midnight, addEventListener: noop, setInterval: noop, navigator: {},
  document: {documentElement: {}, getElementById: () => ({addEventListener: noop}), addEventListener: noop},
  localStorage: {getItem: () => null},
});
vm.runInContext([
  'globalThis.window=globalThis;',
  'const RealDate = Date;',
  'globalThis.Date = class extends RealDate {',
  '  constructor(...args) { super(...(args.length ? args : [now])); }',
  '  static now() { return now; }',
  '};',
].join('\n'), ctx);
for (const file of ['vendor/fsrs.js','assets/memory.module']) {
  vm.runInContext(read(file), ctx, {filename: file});
}
const M = ctx.window.StudyMemory;
const {Learning, Review, Relearning} = ctx.StudyFSRS.State;
const [again, hard, good, easy] = [0,1,2,3];
const at = midnight + 20 * hour;
const grade = (r,g,t,target=90) => M.grade(r,g,t,target);
const fresh = (g,t=at) => grade(undefined,g,t);
const repeat = (r,g) => grade(r,g,M.due(r));
const json = x => JSON.parse(JSON.stringify(x));

// 取实际应用的队列和统计函数，跳过 render、service worker 与同步初始化。
// 这可检测排期算法正确、但练习页漏过滤未到期卡或报告误计补练的情况。
const source=read('assets/app.js'), marker=source.indexOf('// @study-module');
assert(marker>0, '请检查 app.js 课程模块的注入点');
vm.runInContext(source.slice(0,marker)+read('assets/study.module')+
  '\nwindow.checkMemory={S,CARDS,ordered,deckCards,retention,startSession,allowance,merge,get session(){return SESSION;}};})();',
  ctx,{filename:'study-memory-ui'});
const ui=ctx.checkMemory;
test('取消计划后合并旧设备勾选，仍保持取消。再次勾选后按时间同步',()=>{
  ui.S.taskEdits={'1_0':{t:12,on:false}};
  ui.merge({plan:{1:[0,1]},taskEdits:{'1_0':{t:10,on:true}}});
  assert.deepEqual(json(ui.S.plan[1]),[1]);
  ui.merge({plan:{1:[0]},taskEdits:{'1_0':{t:14,on:true}}});
  assert.deepEqual(json(ui.S.plan[1]).sort(),[0,1]);
});
test('另一设备提高保持率时一并调整英语词组，保留已到期任务',()=>{
  const r=fresh(easy);
  seed(at+hour,{test:r});
  ui.S.phrases={'1_0':json(r),'1_1':{t:at,at,b:1}};
  ui.merge({prefs:{retention:{t:at+100,value:95}}});
  assert.equal(ui.S.phrases['1_0'].target,95);
  assert.equal(ui.S.phrases['1_0'].at,ui.S.cards.test.at);
  assert(ui.S.phrases['1_0'].at<r.at);
  assert.equal(ui.S.phrases['1_1'].at,at);
});
function seed(now, entries) {
  ctx.now=now;
  ui.CARDS.length=0;
  ui.S.cards={};
  ui.S.prefs={};
  for(const [id,r] of Object.entries(entries)) {
    ui.CARDS.push({id,deck:'test'});
    if(r)ui.S.cards[id]=json(r);
  }
}

test('新卡四档分流，忘了 1 分钟、困难 5 分半、记得 10 分钟、轻松直接长期',()=>{
  assert.equal(M.DAY,day);
  assert.equal(M.due(null),Infinity);
  for(const [g,minutes,box] of [[again,1,0],[hard,5.5,1],[good,10,1]]) {
    const r=fresh(g);
    assert(M.valid(r));
    assert.equal(r.fs.state,Learning);
    assert.equal(M.due(r),at+minutes*minute);
    assert.equal(r.b,box);
    assert.equal(r.failures,Number(g===again));
    assert.equal(r.newAt,at);
    assert.deepEqual(json(r.log),[[at,g,0]]);
  }
  const r=fresh(easy);
  assert.equal(r.fs.state,Review);
  assert.equal(r.b,2);
  assert(M.due(r)>=at+day);
  assert.equal(M.dueText(minute),'1 分钟');
  assert.equal(M.dueText(5.5*minute),'6 分钟');
  assert.equal(M.dueText(0),'现在');
});

test('10 分钟边界与短期毕业，复习队列不混入未到期卡',()=>{
  const first=fresh(good);
  seed(at+10*minute-1,{test:first,fresh:null});
  assert.equal(ui.startSession('review','test'),false);
  ctx.now++;
  assert.equal(ui.startSession('review','test'),true);
  assert.deepEqual(json(ui.session.queue),['test']);
  const next=repeat(first,good);
  assert.equal(next.fs.state,Review);
  assert.equal(next.fs.reps,2);
  assert.equal(next.newAt,at);
  assert(next.at-next.t>=day);
  assert.equal(next.log.at(-1)[2],0);
});

test('成熟卡遗忘后进错题本，10 分钟后再学，不丢累计次数',()=>{
  const mature=repeat(fresh(easy),easy);
  assert.equal(mature.b,4);
  assert(mature.fs.stability>=14);
  const failed=repeat(mature,again);
  assert.equal(failed.fs.state,Relearning);
  assert.equal(failed.fs.lapses,mature.fs.lapses+1);
  assert.equal(failed.failures,1);
  assert.equal(failed.b,0);
  assert.equal(failed.at-failed.t,10*minute);
  assert(failed.fs.stability<mature.fs.stability);
  seed(failed.at-1,{mistake:failed});
  assert.equal(ui.deckCards('').wrong.length,1);
  assert.equal(ui.startSession('wrong',''),false);
  ctx.now++;
  assert.equal(ui.startSession('wrong',''),true);
  const recovered=repeat(failed,good);
  assert.equal(recovered.fs.state,Review);
  assert.equal(recovered.failures,1);
  assert.equal(recovered.log.at(-1)[2],0);
  seed(recovered.t,{mistake:recovered});
  assert.equal(ui.deckCards('').wrong.length,0);
});

test('隔天统计必须同时满足已到期与满 24 小时，跨午夜和临界前一毫秒均不算',()=>{
  const first=fresh(again,midnight-minute);
  assert.equal(repeat(first,good).log.at(-1)[2],0);
  assert.equal(grade(first,good,first.t+day-1).log.at(-1)[2],0);
  assert.equal(grade(first,good,first.t+day).log.at(-1)[2],1);
  const ahead=fresh(easy);
  assert(ahead.at>at+day);
  assert.equal(grade(ahead,good,at+day).log.at(-1)[2],0);
  seed(at,{same:repeat(fresh(good,at-10*minute),good)});
  assert.deepEqual(json(ui.retention()),{n:0,hits:0,lapses:0,label:'待测'});
  const previous=fresh(again,at-day);
  const missed=grade(previous,again,at);
  seed(at+minute,{
    good:grade(previous,good,at),easy:grade(previous,easy,at),hard:grade(previous,hard,at),
    failedAndRetried:repeat(missed,good),old:grade(fresh(again,at-32*day),easy,at-31*day),
  });
  assert.deepEqual(json(ui.retention()),{n:4,hits:3,lapses:1,label:'75%'});
});

test('提高目标会提前长期卡，按上次评分时刻重算，不推迟已到期卡',()=>{
  const r=fresh(easy),before=JSON.stringify(r);
  const sooner=M.retarget(r,95,at+hour),later=M.retarget(r,85,at+hour);
  assert(sooner.at<r.at && r.at<later.at);
  assert.equal(sooner.target,95);
  assert.equal(sooner.at,at+sooner.fs.scheduled_days*day);
  assert.equal(M.due(sooner),sooner.at);
  assert.equal(sooner.fs.reps,r.fs.reps);
  assert.equal(sooner.fs.stability,r.fs.stability);
  assert.equal(sooner.fs.difficulty,r.fs.difficulty);
  assert.deepEqual(sooner.log,r.log);
  assert.equal(JSON.stringify(r),before);
  assert.equal(M.retarget(r,95,r.at),r);
  assert.equal(M.retarget(r,90,at),r);
  const short=fresh(good);
  assert.equal(M.retarget(short,95,at),short);
  const early=grade(undefined,easy,at,95);
  assert(early.at<r.at);
});

test('旧版 b/d/t 保留本地自然日，首次重评不虚增新卡和隔天样本',()=>{
  const old={b:4,d:'2026-12-10',t:midnight-day};
  assert(!M.valid(old));
  assert.equal(M.due(old),midnight);
  assert.equal(M.chance(old,midnight),null);
  assert.equal(M.retarget(old,95,at),old);
  seed(midnight-1,{old});
  assert.equal(ui.deckCards('').mastered.length,1);
  assert.equal(ui.deckCards('').due.length,0);
  ctx.now++;
  assert.equal(ui.deckCards('').due.length,1);
  const renewed=grade(old,good,at);
  assert(M.valid(renewed));
  assert.equal(renewed.fs.reps,1);
  assert.equal(renewed.newAt,0);
  assert.equal(renewed.log[0][2],0);
  seed(at,{old:renewed,other:fresh(good)});
  assert.equal(ui.allowance(),9);
  assert.equal(M.due({b:0,d:'invalid',t:at}),0);
  assert.equal(M.due({...old,at:at+hour}),at+hour);
});

test('JSON 往返与预览不污染旧状态，非法日期回退到备用时间',()=>{
  const r=repeat(fresh(good),good);
  const fromDisk=json(r),before=JSON.stringify(r);
  assert(M.valid(fromDisk));
  assert.equal(M.due(fromDisk),r.at);
  assert.equal(M.chance(fromDisk,r.at),M.chance(r,r.at));
  for(const g of [again,hard,good,easy])
    assert.deepEqual(json(repeat(fromDisk,g)),json(repeat(r,g)));
  assert.equal(JSON.stringify(r),before);
  assert.equal(JSON.stringify(fromDisk),before);
  for(const field of ['due','last_review']){
    const broken=json(r);
    broken.fs[field]=null;
    assert(!M.valid(broken));
    assert.equal(M.due(broken),r.at);
    assert(M.valid(repeat(broken,good)));
  }
});

test('到期排序先补练再长期，同组回忆概率低的靠前，混排旧卡仍满足传递性',()=>{
  const now=midnight+30*minute;
  const cards={
    oldWrong:{b:0,d:'2026-12-10',t:midnight-day},
    harder:fresh(again,midnight+minute),
    easier:fresh(good,midnight-hour),
    old:{b:3,d:'2026-12-10',t:midnight-day},
    weak:fresh(easy,midnight-30*day),
    strong:fresh(easy,midnight-10*day),
    future:fresh(good,now),
    fresh:null,
  };
  const expected=['oldWrong','harder','easier','old','weak','strong'];
  for(const key of expected)assert(M.due(cards[key])<=now);
  assert(M.chance(cards.harder,now)<M.chance(cards.easier,now));
  assert(M.chance(cards.weak,now)<M.chance(cards.strong,now));
  for(const [i,a] of expected.entries()){
    assert.equal(M.order(cards[a],cards[a],now),0);
    for(const b of expected.slice(i+1)){
      assert(M.order(cards[a],cards[b],now)<0,a+' 应排在 '+b+' 之前');
      assert(M.order(cards[b],cards[a],now)>0);
    }
  }
  seed(now,Object.fromEntries(Object.entries(cards).reverse()));
  ui.startSession('review','test');
  assert.deepEqual(json(ui.session.queue),expected);
  assert.deepEqual(json(ui.ordered('').map(r=>r.c.id)),expected.concat('future'));
});

test('长期重复评分最多排至 365 天，保留最近 24 条记录，曲线随时间下降',()=>{
  let r=fresh(easy);
  const latest=[];
  for(let i=0;i<32;i++){
    assert(M.valid(r));
    assert(r.fs.scheduled_days<=365 && r.fs.scheduled_days>=1);
    latest.push(r.at);
    r=repeat(json(r),easy);
  }
  assert.equal(r.fs.scheduled_days,365);
  assert.equal(r.log.length,24);
  assert.deepEqual(json(r.log.map(row=>row[0])),latest.slice(-24));
  assert.equal(M.chance(r,r.t-minute),1);
  const expected=M.chance(r,r.t+r.fs.stability*day);
  assert(Math.abs(expected-0.9)<0.001);
  assert(M.chance(r,r.t+day)>M.chance(r,r.t+30*day));
});
