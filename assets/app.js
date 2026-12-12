/* 拾阶。进度先存在本机，联网时和服务器同步。 */
(function () {
  "use strict";
  var doc = document, root = doc.documentElement, app = doc.getElementById("app");
  var DATA = window.APP_DATA || { docs: [], decks: {}, cards: [], plan: { weeks: [], days: [] } };
  var DOCS = DATA.docs, DECKS = DATA.decks, PLAN = DATA.plan, CARDS = DATA.cards;
  var CARD = {}, DOC = {}, GROUPS = [];
  CARDS.forEach(function (c) { CARD[c.id] = c; });
  DOCS.forEach(function (d) { DOC[d.slug] = d; });
  Object.keys(DECKS).forEach(function (id) { if (GROUPS.indexOf(DECKS[id].group) === -1) GROUPS.push(DECKS[id].group); });
  var AJAX = { "X-Requested-With": "studyapp" };
  const M=window.StudyMemory;
  const targetRate=()=>[85,90,95].includes(S.prefs?.retention?.value)?S.prefs.retention.value:90;
  const dayOf=t=>iso(new Date(t));
  const relative=t=>M.dueText(t-Date.now());
  const quota=()=>[5,10,15,20].includes(S.prefs?.daily?.value)?S.prefs.daily.value:10;
  const learnedToday=()=>CARDS.filter(c=>S.cards[c.id]?.newAt && dayOf(S.cards[c.id].newAt)===today()).length;
  const allowance=()=>Math.max(0,quota()-learnedToday());
  var VIEWS = {};                                // 页面：名称 -> { html, mount }
  var SESSION = null, MOCK = null, SINGLE = { revealed: false }, READER = null, deferredPrompt = null;

  // ---------- 小工具 ----------
  function $(sel, el) { return (el || doc).querySelector(sel); }
  function $$(sel, el) { return Array.prototype.slice.call((el || doc).querySelectorAll(sel)); }
  function esc(text) {
    return String(text).replace(/[&<>"]/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch];
    });
  }
  function paras(text) { return String(text || "").split("\n").map(function (p) { return "<p>" + esc(p) + "</p>"; }).join(""); }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function iso(date) { return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()); }
  function today() { return iso(new Date()); }
  function addDays(day, n) { var d = new Date(day + "T00:00:00"); d.setDate(d.getDate() + n); return iso(d); }
  function shuffle(list) {
    var a = list.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1)), t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }
  function toast(message) {
    var el = doc.createElement("div");
    el.className = "toast";
    el.textContent = message;
    doc.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 2300);
  }
  var ICONS = {
    today: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    docs: '<path d="M4 5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 0-2 2z"/><path d="M4 19a2 2 0 0 1 2-2h13"/>',
    cards: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/>',
    mock: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l3 2M9 2h6"/>',
    me: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    chevron: '<path d="M9 6l6 6-6 6"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>'
  };
  function icon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + "</svg>";
  }

  // ---------- 进度：先存在本机 ----------
  var KEY = "study.v1";
  function blank() { return { start: null, checks: {}, plan: {}, checkins: [], cards: {}, mock: [], pos: {}, u: {}, study: {}, notes: {}, prefs: {}, ticks: {}, transfer: {}, visits: {}, taskEdits: {}, english: {}, cet: {}, phrases: {}, shelf: {} }; }
  function load() {
    try {
      var value = JSON.parse(localStorage.getItem(KEY));
      return value && typeof value === "object" ? Object.assign(blank(), value) : blank();
    } catch (e) {
      return blank();
    }
  }
  var S = load();
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch (e) {
      /* 存不下（例如隐私模式）就只在本次有效 */
    }
  }
  function touch(key) { S.u[key] = Date.now(); save(); syncNote="等待同步…";queueSync(); }

  // ---------- 和服务器同步 ----------
  var syncTimer = null, syncing = false, syncNote = "正在同步…";
  function request(method, url, body) {
    return fetch(url, {
      method: method,
      credentials: "same-origin",
      headers: body ? Object.assign({ "Content-Type": "application/json" }, AJAX) : AJAX,
      body: body ? JSON.stringify(body) : undefined
    }).then(function (res) {
      if (res.status === 401) { location.reload(); throw new Error("登录已失效"); }    // 让服务器把登录页显示出来
      return res;
    });
  }
  function showSync() { var el = document.getElementById("sync-note"); if (el) el.textContent = syncNote; }
  function queueSync() { clearTimeout(syncTimer); syncTimer = setTimeout(push, 1500); }
  // 每次同步都是先取再写回：先把服务器上的进度合并进来，再整体写回去。
  // 另一台设备刚同步过的进度，不会被我这边还没刷新的旧状态盖掉。
  function push() {
    if (syncing) { syncNote="正在同步…";showSync();queueSync();return Promise.resolve(); }
    if (!navigator.onLine) { syncNote = "离线，进度先存在本机"; showSync(); return Promise.resolve(); }
    syncing = true;
    syncNote = "正在同步…"; showSync();
    return request("GET", "api/state").then(function (res) {if(!res.ok)throw Error();return res.json(); }).then(function (remote) {
      if (remote.state && typeof remote.state === "object" && merge(remote.state)) {
        save();
        if (!["doc","learn","quiz","mock-run","session","notes","lab","card"].includes(ROUTE.name) && !document.activeElement.matches("textarea,input")) {
          const y=scrollY;render();window.scrollTo({top:y,behavior:"instant"});
        }          // 正在读资料时不重画页面，免得跳回顶部
      }
      return request("PUT", "api/state", { state: S });
    }).then(function (res) { if(!res.ok)throw Error();return res.json(); })
      .then(function () { syncNote = "已同步 " + new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }); })
      .catch(function () { syncNote = "这次没同步上，稍后自动重试"; setTimeout(push, 15000); })
      .then(function () { syncing = false; showSync(); });
  }
  window.addEventListener("online", function () { push(); });

  function union(a, b) { return Array.from(new Set([].concat(a || [], b || []))); }
  function adjustReviewTarget(target,now,editedAt=Infinity) {
    if(![85,90,95].includes(target))return false;
    let changed=false;
    for(const records of [S.cards,S.phrases]){
      for(const [id,r] of Object.entries(records)){
        if(!r||editedAt<=r.t)continue;
        const next=M.retarget(r,target,now);
        if(next===r)continue;
        records[id]=records===S.cards?{...next,d:dayOf(next.at)}:next;
        changed=true;
      }
    }
    return changed;
  }
  function merge(remote) {
    // 勾选、打卡这类“只增不减”的记录取并集；带时间戳的（卡片评分、阅读位置）取较新的那个
    var changed = false;
    ["checks", "plan"].forEach(function (name) {
      Object.keys(remote[name] || {}).forEach(function (k) {
        var merged = union(S[name][k], remote[name][k]);
        if (merged.length > (S[name][k] || []).length) { S[name][k] = merged; changed = true; }
      });
    });
    var checkins = union(S.checkins, remote.checkins);
    if (checkins.length > S.checkins.length) { S.checkins = checkins; changed = true; }
    Object.keys(remote.cards || {}).forEach(function (id) {
      if (CARD[id] && (!S.cards[id] || (remote.cards[id].t || 0) > (S.cards[id].t || 0))) { S.cards[id] = remote.cards[id]; changed = true; }
    });
    var mock = {};
    S.mock.concat(remote.mock || []).forEach(function (m) { if (m && m.id && !mock[m.id]) mock[m.id] = m; });
    var mergedMock = Object.keys(mock).sort().map(function (id) { return mock[id]; }).slice(-60);
    if (mergedMock.length > S.mock.length || (mergedMock.length===60 && mergedMock[59].id!==S.mock[59]?.id)) { S.mock = mergedMock; changed = true; }
    Object.keys(remote.pos || {}).forEach(function (slug) {
      if ((remote.pos[slug] || 0) > (S.pos[slug] || 0)) { S.pos[slug] = remote.pos[slug]; changed = true; }
    });
    ["study","notes","prefs","ticks","transfer","visits","taskEdits","english","cet","phrases","shelf"].forEach(function(name) {
      Object.entries(remote[name] || {}).forEach(function(pair) {
        var k=pair[0], record=pair[1];
        if (!/^[a-z0-9][a-z0-9_-]{0,80}$/i.test(k) || !record || !Number.isFinite(record.t)) return;
        if (!Object.prototype.hasOwnProperty.call(S[name],k) || record.t > S[name][k].t) {
          S[name][k]=record; changed=true;
        }
      });
    });
    // 旧计划用并集合并，取消勾选会被另一个设备的旧值恢复。记录每项最近一次操作。
    for (const [key,edit] of Object.entries(S.taskEdits)) {
      const [day,i]=key.split('_');
      if(!/^[0-9]+_[0-3]$/.test(key)||!edit)continue;
      const was=S.plan[day]||[];
      if(was.includes(+i)!==!!edit.on){
        S.plan[day]=edit.on?was.concat(+i):was.filter(v=>v!==+i);
        changed=true;
      }
    }
    const target=S.prefs?.retention;
    if (target && adjustReviewTarget(target.value,Date.now(),target.t))changed=true;
    if (remote.start && (!S.start || ((remote.u||{}).start || 0) > (S.u.start || 0)) && remote.start !== S.start) { S.start = remote.start; S.u.start = (remote.u||{}).start || 0; changed = true; }
    return changed;
  }

  // ---------- 路由与渲染 ----------
  var ROUTE = { name: "today", arg: "", q: {} }, navCount = 0;
  function parse() {
    var hash = location.hash || "";
    if (hash.indexOf("#/") !== 0) return { name: "today", arg: "", q: {} };
    var parts = hash.slice(2).split("?"), seg = parts[0].split("/"), q = {}, name = seg[0] || "today", arg = seg[1] || "";
    new URLSearchParams(parts.slice(1).join("?")).forEach(function(value,key){q[key]=value;});
    if (name === "cards" && arg) { name = arg; arg = seg[2] || ""; }       // cards/session、cards/deck/<卡组>、cards/wrong
    if (name === "mock" && arg === "run") { name = "mock-run"; arg = ""; }
    return { name: name, arg: arg, q: q };
  }
  function tabOf(name) {
    if (["english","english-map","cet","cet-map","shelf","phrases","doc","docs"].includes(name))return "switch";
    if (["review","memory","calendar","diagnosis","retain","transfer"].includes(name))return "cards";
    if (name==="report")return "me";
    if (["mock-run","mock","errors"].includes(name)) return "cards";
    if (["courses","learn","quiz","lab","labs","ai-plan"].includes(name)) return "courses";
    if (name==="notes") return "me";
    if (["deck", "session", "wrong", "card"].indexOf(name) !== -1) return "cards";
    return ["today", "docs", "cards", "mock", "me"].indexOf(name) !== -1 ? name : "today";
  }
  function tabbar(name) {
    var tabs = [["today", "首页"], ["courses", "课程"], ["switch", "板块"], ["cards", "练习"], ["me", "我的"]];
    return '<nav class="tabbar" aria-label="主导航">' + tabs.map(function (t) {
      const active=tabOf(name)===t[0];
      if(t[0]==='switch')return '<button type="button" class="tab switch-command'+(active?' active':'')+'" data-switch aria-haspopup="dialog" aria-expanded="false">'+icon('switch')+'<span>板块</span></button>';
      return '<a class="tab' + (active ? ' active' : '') + '"'+(active?' aria-current="page"':'')+' href="#/' + t[0] + '">' + icon(t[0]) + "<span>" + t[1] + "</span></a>";
    }).join("") + "</nav>";
  }
  function render() {
    ROUTE = parse();
    if(ROUTE.name==='english'&&!ROUTE.arg&&useCet()){
      history.replaceState(null,'',cetPath(cetNext()));ROUTE=parse();
    }
    READER = null;
    var view = Object.hasOwn(VIEWS,ROUTE.name) ? VIEWS[ROUTE.name] : VIEWS.today;
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });     // 切页直接回到顶部；网页样式里的平滑滚动在这里只会让人看到页面在滑
    app.classList.remove("boot");
    app.dataset.page=ROUTE.name;
    app.innerHTML = '<main class="view">' + view.html(ROUTE) + "</main>" + tabbar(ROUTE.name);
    $$("[data-w]").forEach(function (el) { el.style.width = el.dataset.w + "%"; });
    if (view.mount) view.mount(ROUTE);
    studyMounted();
    englishMounted();
  }
  window.addEventListener("hashchange", function () {
    navCount++;
    var next = parse();
    if (next.name === "session") SESSION = null;      // 从别处点“开始复习”进来，总是开一轮新的
    if (next.name === "mock-run" && ROUTE.name !== "mock-run") MOCK = null;
    if (next.name === "card") SINGLE = {revealed:false};
    render();
  });
  function back(fallback) { if (navCount > 1) history.back(); else location.hash = fallback; }
  function flow() {
    return ROUTE.name === "session" ? SESSION : ROUTE.name === "mock-run" ? MOCK : ROUTE.name === "card" ? SINGLE : null;
  }

  // ---------- 今日 ----------
  function dayNumber(date) {
    var start = S.start || S.checkins[0];
    if (!start) return 0;
    var n = Math.round((new Date(date + "T00:00:00") - new Date(start + "T00:00:00")) / 86400000) + 1;
    return Math.min(n, 28);
  }
  function streak(date) {
    var set = {};
    S.checkins.forEach(function (d) { set[d] = true; });
    var cursor = set[date] ? date : addDays(date, -1), n = 0;
    while (set[cursor]) { n++; cursor = addDays(cursor, -1); }
    return n;
  }
  function deckCards(deck) {
    var list = deck ? CARDS.filter(function (c) { return c.deck === deck; }) : CARDS, t = today();
    var out = { all: list, due: [], fresh: [], wrong: [], mastered: [] };
    list.forEach(function (c) {
      var r = S.cards[c.id];
      if (!r) out.fresh.push(c);
      else if (M.due(r) <= Date.now()) out.due.push(c);
      if (r && r.b === 0) out.wrong.push(c);
      if (r && r.b >= 4) out.mastered.push(c);
    });
    return out;
  }
  function planCard(day) {
    var d = PLAN.days[day - 1], done = S.plan[day] || [];
    var items = [["上午 · 基础", d.am], ["下午 · 练习", d.pm], ["晚上 · 专项", d.ev], ["当天考核", d.goal]];
    return '<section class="card"><div class="card-head"><h2>第 ' + day + " 天</h2><span class=\"muted\">" + esc(PLAN.weeks[Math.floor((day - 1) / 7)]) + "</span></div>" +
      items.map(function (item, i) {
        var on = done.indexOf(i) !== -1;
        return '<label class="check-item' + (on ? " done" : "") + '"><input type="checkbox" data-role="plan" data-day="' + day + '" data-i="' + i + '"' + (on ? " checked" : "") +
          '><div><div class="check-label">' + item[0] + '</div><div class="check-text">' + esc(item[1]) + "</div></div></label>";
      }).join("") + "</section>";
  }
  // ---------- 资料 ----------
  var SEARCH = null;
  function loadSearch() {
    if (SEARCH) return Promise.resolve(SEARCH);
    return request("GET", "data/search.json").then(function (res) { return res.json(); }).then(function (data) { SEARCH = data; return data; });
  }
  function docRow(d, snippet) {
    var ratio = S.pos[d.slug] || 0;
    return '<a class="row" href="#/doc/' + d.slug + '"><div class="row-main"><div class="row-title">' + esc(d.title) + '</div><div class="row-sub">' + snippet +
      '</div><div class="row-meta">约 ' + d.minutes + " 分钟 · " + (ratio >= 0.98 ? "已读完" : ratio > 0 ? Math.round(ratio * 100) + "% 已读" : "未读") +
      '</div><div class="bar"><i data-w="' + Math.round(ratio * 100) + '"></i></div></div>' + icon("chevron") + "</a>";
  }
  function docList(query) {
    if (!query) {
      return DOCS.map(function (d) { return d.group; }).filter(function (g, i, a) { return a.indexOf(g) === i; }).map(function (g) {
        return "<h2>" + esc(g) + "</h2>" + DOCS.filter(function (d) { return d.group === g; }).map(function (d) { return docRow(d, esc(d.summary)); }).join("");
      }).join("");
    }
    var terms = query.toLowerCase().split(/\s+/).filter(Boolean), first = terms[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    var hits = SEARCH.filter(function (e) {
      var hay = (e.t + " " + e.c).toLowerCase();
      return terms.every(function (term) { return hay.indexOf(term) !== -1; });
    }).map(function (e) {
      var at = e.c.toLowerCase().indexOf(terms[0]), start = Math.max(0, at - 24);
      var snippet = esc(e.c.slice(start, start + 70)).replace(new RegExp(first, "i"), "<mark>$&</mark>");
      return docRow(DOC[e.s], (start > 0 ? "…" : "") + snippet + "…");
    });
    return hits.length ? "<h2>找到 " + hits.length + " 处</h2>" + hits.join("") : '<section class="card"><p>没有找到“' + esc(query) + "”。</p></section>";
  }
  VIEWS.docs = {
    html: function () {
      return '<header class="page-head"><div><div class="page-title">资料</div><div class="page-sub">' + DOCS.length + ' 份文档，打开过的可以离线看</div></div></header>' +
        '<div class="search-box">' + icon("search") + '<input type="search" data-role="doc-search" placeholder="搜索全部资料" autocomplete="off"></div><div id="doc-list">' + docList("") + "</div>";
    },
    mount: function () {
      var timer, list = $("#doc-list");
      $('input[data-role="doc-search"]').addEventListener("input", function (ev) {
        var query = ev.target.value.trim();
        clearTimeout(timer);
        timer = setTimeout(function () {
          var paint = function () {
            list.innerHTML = docList(query);
            $$("[data-w]", list).forEach(function (el) { el.style.width = el.dataset.w + "%"; });
          };
          if (!query) return paint();
          loadSearch().then(paint).catch(function () { list.innerHTML = '<section class="card"><p>搜索索引没加载出来。</p></section>'; });
        }, 160);
      });
    }
  };

  // ---------- 阅读 ----------
  var FRAG = {};
  function loadDoc(slug) {
    if (FRAG[slug]) return Promise.resolve(FRAG[slug]);
    return request("GET", "data/" + slug + ".html").then(function (res) {
      if (!res.ok) throw new Error("加载失败");
      return res.text();
    }).then(function (text) { FRAG[slug] = text; return text; });
  }
  function bindTasks(slug, box) {
    $$("input[data-task]", box).forEach(function (input) {
      var id = input.dataset.task, on = (S.checks[slug] || []).indexOf(id) !== -1;
      input.checked = on;
      input.closest("li").classList.toggle("done", on);
      input.addEventListener("change", function () {
        var list = (S.checks[slug] || []).filter(function (x) { return x !== id; });
        if (input.checked) list.push(id);
        S.checks[slug] = list;
        touch("checks");
        input.closest("li").classList.toggle("done", input.checked);
      });
    });
  }
  function jumpTo(box, phrase) {
    var nodes = box.querySelectorAll("h2, h3, h4, p, li, td, th, pre"), hit = nodes[0];
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].textContent.indexOf(phrase) !== -1) { hit = nodes[i]; break; }
    }
    if (hit) { hit.scrollIntoView({ block: "start" }); hit.classList.add("hit"); }
  }
  VIEWS.doc = {
    html: function (r) {
      var d = DOC[r.arg];
      if (!d) return '<section class="card"><p>没有这份资料。</p><a class="link" href="#/docs">返回资料列表</a></section>';
      return '<div class="reader-bar"><button data-act="back">返回</button><div class="reader-title">' + esc(d.title) +
        '</div><button data-act="toc">目录</button></div><div class="reader-progress"><i id="reader-bar"></i></div><div id="reader" class="reader loading">加载中…</div>' +
        '<div class="backdrop hidden" id="toc-backdrop"></div><div class="sheet" id="toc-sheet"></div>';
    },
    mount: function (r) {
      var slug = r.arg, box = $("#reader");
      if (!DOC[slug]) return;
      READER = { slug: slug, bar: $("#reader-bar") };
      loadDoc(slug).then(function (text) {
        box.classList.remove("loading");
        box.innerHTML = '<article class="content">' + text + "</article>";
        bindTasks(slug, box);
        // 资料里的链接：指向别的文档的走 App 路由；指向本页小节的直接滚动（不能改地址栏，否则会被当成切换页面）
        $$("a[href]", box).forEach(function (a) {
          a.addEventListener("click", function (ev) {
            var href = a.getAttribute("href") || "";
            if (href.charAt(0) === "#") {
              ev.preventDefault();
              var target = doc.getElementById(decodeURIComponent(href.slice(1)));
              if (target) target.scrollIntoView({ block: "start" });
            } else if (href.slice(-5) === ".html" && DOC[href.slice(0, -5)]) {
              ev.preventDefault();
              location.hash = "#/doc/" + href.slice(0, -5);
            }
          });
        });
        if (r.q.q) return jumpTo(box, r.q.q);
        var ratio = S.pos[slug] || 0;
        if (ratio > 0.03) window.scrollTo({ top: ratio * (doc.documentElement.scrollHeight - window.innerHeight), behavior: "instant" });
      }).catch(function () {
        box.classList.remove("loading");
        box.innerHTML = '<section class="card"><p>这份资料没加载出来：现在离线，而且之前没打开过它。</p><button class="btn small plain" data-act="retry">重试</button></section>';
      });
    }
  };
  var scrollTick = false;
  window.addEventListener("scroll", function () {
    if (!READER || scrollTick) return;
    scrollTick = true;
    requestAnimationFrame(function () {
      scrollTick = false;
      var max = doc.documentElement.scrollHeight - window.innerHeight, ratio = max > 60 ? Math.min(1, window.scrollY / max) : 1;
      if (READER.bar) READER.bar.style.width = ratio * 100 + "%";
      if (ratio > (S.pos[READER.slug] || 0) + 0.02 || (ratio >= 1 && S.pos[READER.slug] !== 1)) { S.pos[READER.slug] = ratio; touch("pos"); }
    });
  }, { passive: true });

  // ---------- 自测：记忆卡片 ----------
  function startSession(mode,deck) {
    const s=deckCards(deck||""),now=Date.now();
    let queue;
    if(mode==="new")queue=shuffle(s.fresh).slice(0,allowance());
    else if(mode==="extra")queue=shuffle(s.fresh).slice(0,5);
    else queue=(mode==="wrong"?s.wrong.filter(c=>M.due(S.cards[c.id])<=now):s.due)
        .sort((a,b)=>M.order(S.cards[a.id],S.cards[b.id],now)).slice(0,15);
    SESSION={queue:queue.map(c=>c.id),done:0,revealed:false,count:[0,0,0,0],mode,deck};
    return queue.length>0;
  }
  function grade(id,g){
    const now=Date.now(),r=M.grade(S.cards[id],Number(g),now,targetRate());
    r.d=dayOf(r.at);r.day=today();S.cards[id]=r;touch("cards");
    if(!S.checkins.includes(today())){S.checkins.push(today());if(!S.start){S.start=today();S.u.start=now;}touch("checkins");}
  }
  function rateRow(show,mock){
    if(!show)return "";
    if(mock)return '<div class="rate-row mock-rate"><button class="rate again" data-act="mock-grade" data-grade="0">没答好</button><button class="rate good" data-act="mock-grade" data-grade="2">答对了</button></div>';
    const id=ROUTE.name==="card"?ROUTE.arg:SESSION.queue[0],now=Date.now();
    return '<p class="rate-guide">先对照答案。完全没想起来选「忘了」，费力但答对才选「困难」。</p><div class="rate-row adaptive">'+
      ["忘了","困难","记得","轻松"].map((label,i)=>{
        const at=M.grade(S.cards[id],i,now,targetRate()).at;
        return '<button class="rate '+["again","fuzzy","good","easy"][i]+'" data-act="rate" data-grade="'+i+'">'+label+'<small>'+M.dueText(at-now)+'</small></button>';
      }).join('')+'</div>';
  }
  function cardOf(c, revealed) {
    return '<div class="flashcard" data-act="reveal"><div class="flash-tag">' + esc(DECKS[c.deck].name) + '</div><div class="flash-q">' + esc(c.q) + "</div>" +
      (revealed ? '<div class="flash-a">' + paras(c.a) + "</div>" : '<div class="flash-hint">先在心里回答，再点卡片看要点</div>') + "</div>";
  }
  function sourceLink(c) {
    if(c.lesson) return '<a class="link" href="#/learn/'+esc(c.lesson)+'">回到精读课看原理与案例</a>';
    return '<a class="link" href="#/doc/' + c.doc + "?q=" + encodeURIComponent(c.find) + '">查看原文</a>';
  }
  function notice(text, href, label) {
    return '<section class="card"><p>' + text + '</p>' + (href ? '<a class="btn small plain" href="' + href + '">' + label + "</a>" : "") + "</section>";
  }
  VIEWS.session = {
    html: function (r) {
      if (!SESSION && !startSession(r.q.mode || "review", r.q.deck)) {
        return restPanel(r.q.deck);
      }
      if (!SESSION.queue.length && !SESSION.done) return restPanel(r.q.deck);
      if (!SESSION.queue.length) {
        var c = SESSION.count;
        return head('这一轮完成','共看了 '+SESSION.done+' 张')+
          '<div class="stat-row"><div class="stat"><b>'+(c[2]+c[3])+'</b><span>记得或轻松</span></div><div class="stat"><b>'+c[1]+'</b><span>困难</span></div><div class="stat"><b>'+c[0]+'</b><span>忘了</span></div></div>'+restPanel(r.q.deck);
      }
      var card = CARD[SESSION.queue[0]], total = SESSION.done + SESSION.queue.length;
      return '<div class="session-head"><span>已看 ' + SESSION.done + " · 还剩 " + SESSION.queue.length + '</span><a href="#/cards">结束</a></div>' +
        '<div class="progress"><i data-w="' + Math.round(SESSION.done / total * 100) + '"></i></div>' + cardOf(card, SESSION.revealed) + rateRow(SESSION.revealed) + sourceLink(card);
    }
  };
  function deckRow(id) {
    var s = deckCards(id);
    return '<a class="row" href="#/cards/deck/' + id + '"><div class="row-main"><div class="row-title">' + esc(DECKS[id].name) + '</div><div class="row-sub">共 ' + s.all.length +
      " 张 · 待复习 " + s.due.length + " · 没学过 " + s.fresh.length + " · 已掌握 " + s.mastered.length +
      '</div><div class="bar"><i data-w="' + Math.round(s.mastered.length / s.all.length * 100) + '"></i></div></div>' + icon("chevron") + "</a>";
  }
  VIEWS.cards = {
    html: function () {
      var s = deckCards("");
      var out = '<header class="page-head"><div><div class="page-title">自测</div><div class="page-sub">看题，心里回答，对照要点，给自己打分</div></div></header>';
      out += '<div class="stat-row"><div class="stat' + (s.due.length ? " emphasis" : "") + '"><b>' + s.due.length + '</b><span>待复习</span></div><div class="stat"><b>' + s.fresh.length +
        '</b><span>没学过</span></div><div class="stat"><b>' + s.mastered.length + "</b><span>已掌握</span></div></div>";
      out += '<div class="button-row">' + (s.due.length ? '<a class="btn ghost" href="#/cards/session?mode=review">开始复习（' + s.due.length + " 张）</a>" : "") +
        (s.fresh.length && allowance() ? '<a class="btn ghost" href="#/cards/session?mode=new">学 ' + Math.min(allowance(),s.fresh.length) + ' 张新卡</a>' : "") +
        (s.wrong.length ? '<a class="btn ghost" href="#/cards/wrong">错题本（' + s.wrong.length + "）</a>" : "") + "</div>";
      out += GROUPS.map(function (g) {
        return "<h2>" + esc(g) + "</h2>" + Object.keys(DECKS).filter(function (id) { return DECKS[id].group === g; }).map(deckRow).join("");
      }).join("");
      return out;
    }
  };
  VIEWS.deck = {
    html: function (r) {
      var meta = DECKS[r.arg];
      if (!meta) return notice("没有这个卡组。", "#/cards", "回自测");
      var s = deckCards(r.arg);
      var out = '<div class="session-head"><a href="#/cards" class="link">回自测</a></div><header class="page-head"><div><div class="page-title">' + esc(meta.name) + '</div><div class="page-sub">共 ' +
        s.all.length + " 张 · 待复习 " + s.due.length + " · 没学过 " + s.fresh.length + " · 已掌握 " + s.mastered.length + "</div></div></header>";
      out += '<div class="button-row">' + (s.due.length ? '<a class="btn ghost" href="#/cards/session?mode=review&deck=' + r.arg + '">复习到期的（' + s.due.length + "）</a>" : "") +
        (s.fresh.length && allowance() ? '<a class="btn ghost" href="#/cards/session?mode=new&deck=' + r.arg + '">学 ' + Math.min(allowance(),s.fresh.length) + ' 张新卡</a>' : "") +
        (s.wrong.length ? '<a class="btn ghost" href="#/cards/session?mode=wrong&deck=' + r.arg + '">过错题（' + s.wrong.length + "）</a>" : "") + "</div>";
      out += s.all.map(function (c) {
        var r2 = S.cards[c.id], state = !r2 ? "没学过" : r2.b === 0 ? "不会" : r2.b >= 4 ? "已掌握" : "下次 · " + relative(M.due(r2));
        return '<a class="row" href="#/card/' + c.id + '"><div class="row-main"><div class="row-title">' + esc(c.q) + '</div><div class="row-meta">' + state + "</div></div>" + icon("chevron") + "</a>";
      }).join("");
      return out;
    }
  };
  VIEWS.wrong = {
    html: function () {
      var list = deckCards("").wrong;
      return '<header class="page-head"><div><div class="page-title">错题本</div><div class="page-sub">打过“不会”的卡片都在这里</div></div></header>' +
        (list.length ? wrongPanel(list) : notice("错题本是空的。")) +
        list.map(function (c) {
          return '<a class="row" href="#/card/' + c.id + '"><div class="row-main"><div class="row-title">' + esc(c.q) + '</div><div class="row-meta">' + esc(DECKS[c.deck].name) + "</div></div>" + icon("chevron") + "</a>";
        }).join("");
    }
  };
  VIEWS.card = {
    html: function (r) {
      var c = CARD[r.arg];
      if (!c) return notice("没有这张卡片。", "#/cards", "回自测");
      return '<div class="session-head"><a href="#/cards" class="link" data-act="back">返回</a></div>' + cardOf(c, SINGLE.revealed) + rateRow(SINGLE.revealed) + sourceLink(c);
    }
  };

  // ---------- 模拟面试 ----------
  var SCENES = {
    s1: { name: "场景一 · 项目深挖", tip: "对着简历上的项目连追三层", decks: ["project", "case"] },
    s2: { name: "场景二 · 基础原理", tip: "高频题快问快答", decks: ["zh-java", "zh-concur", "zh-spring", "zh-mysql", "zh-redis", "zh-mq", "zh-linux", "hand", "concur", "lesson-java"] },
    s3: { name: "场景三 · AI 应用与设计", tip: "现场设计，追问失败情况", decks: ["ai", "design", "lead", "lesson-applied", "lesson-neural"] }
  };
  function mockStart(scene, n) {
    var pool = CARDS.filter(function (c) { return SCENES[scene].decks.indexOf(c.deck) !== -1; });
    MOCK = { scene: scene, ids: shuffle(pool).slice(0, n).map(function (c) { return c.id; }), i: 0, revealed: false, ok: 0, wrong: [] };
    return MOCK.ids.length > 0;
  }
  VIEWS.mock = {
    html: function () {
      var n = +(localStorage.getItem("study.mockN") || 5);
      var out = '<header class="page-head"><div><div class="page-title">模拟面试</div><div class="page-sub">随机抽题，逐题口述，再对照要点自评</div></div></header>';
      out += '<div class="choice-row pick">' + [5, 8, 10].map(function (k) {
        return '<a class="choice' + (k === n ? " on" : "") + '" href="#/mock" data-act="mock-n" data-n="' + k + '"><b>' + k + " 题</b></a>";
      }).join("") + "</div>";
      out += '<div class="choice-row">' + Object.keys(SCENES).map(function (id) {
        return '<a class="choice" href="#/mock/run?scene=' + id + "&n=" + n + '"><b>' + esc(SCENES[id].name) + "</b><span>" + esc(SCENES[id].tip) + "</span></a>";
      }).join("") + "</div>";
      if (S.mock.length) {
        out += "<h2>最近的记录</h2><section class=\"card\"><ul class=\"history\">" + S.mock.slice(-8).reverse().map(function (m) {
          return "<li><span>" + esc(SCENES[m.s] ? SCENES[m.s].name : "模拟") + " · 答对 " + m.ok + " / " + m.n + '</span><span class="muted">' +
            new Date(+m.id).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) + "</span></li>";
        }).join("") + "</ul></section>";
      }
      return out;
    }
  };
  VIEWS["mock-run"] = {
    html: function (r) {
      if (r.q.scene && !Object.hasOwn(SCENES,r.q.scene))return notice("场景不存在","#/mock","返回");
      if (!MOCK && !mockStart(r.q.scene || "s1", Math.min(10, +r.q.n || 5))) return notice("抽不出题。", "#/mock", "回模拟面试");
      var total = MOCK.ids.length, scene = esc(SCENES[MOCK.scene].name);
      if (MOCK.i >= total) {
        return '<header class="page-head"><div><div class="page-title">这场的结果</div><div class="page-sub">' + scene + " · 答对 " + MOCK.ok + " / " + total +
          '</div></div></header><div class="progress"><i data-w="' + Math.round(MOCK.ok / total * 100) + '"></i></div>' +
          (MOCK.wrong.length ? "<h2>没答好的（已经加进错题本）</h2>" + MOCK.wrong.map(function (c) {
            return '<a class="row" href="#/card/' + c.id + '"><div class="row-main"><div class="row-title">' + esc(c.q) + '</div><div class="row-meta">' + esc(DECKS[c.deck].name) + "</div></div>" +
              icon("chevron") + "</a>";
          }).join("") : '<section class="card"><p>全部答对了。</p></section>') +
          '<div class="button-row"><a class="btn ghost" href="#/mock">再来一场</a><a class="btn plain" href="#/cards">回自测</a></div>';
      }
      var card = CARD[MOCK.ids[MOCK.i]];
      return '<div class="session-head"><span>第 ' + (MOCK.i + 1) + " / " + total + " 题 · " + scene + '</span><a href="#/mock">结束</a></div>' +
        '<div class="progress"><i data-w="' + Math.round(MOCK.i / total * 100) + '"></i></div>' + cardOf(card, MOCK.revealed) + rateRow(MOCK.revealed, true);
    }
  };

  // ---------- 我的 ----------
  window.addEventListener("beforeinstallprompt", function (ev) { ev.preventDefault(); deferredPrompt = ev; });
  VIEWS.me = {
    html: function () {
      var dark = root.dataset.theme === "dark";
      return '<header class="page-head"><div><div class="page-title">我的</div><div class="page-sub">进度先存在本机，联网时和服务器同步</div></div></header>' +
        '<section class="card"><h2>同步</h2><p class="muted" id="sync-note">' + esc(syncNote) + '</p><div class="button-row"><button class="btn plain" data-act="sync">立即同步</button></div></section>' +
        '<section class="card"><h2>学习计划</h2><div class="setting-row"><span>第 1 天从哪天算</span><input type="date" data-role="plan-start" value="' + esc(S.start || "") +
        '"></div><div class="setting-row"><span>已经打卡 ' + S.checkins.length + ' 天</span><button class="btn small plain" data-act="plan-today">从今天重新开始</button></div></section>' +
        '<section class="card"><h2>离线内容</h2><p>打开过的资料会自动存下来。全部下载后，没有网络也能看。</p><div class="button-row"><button class="btn plain" data-act="download-all">下载全部资料（' +
        DOCS.length + ' 份）</button></div><p class="muted" id="download-status"></p></section>' +
        '<section class="card"><h2>装到手机桌面</h2><p>Android 请在浏览器菜单选择安装应用。iPhone 用 Safari 打开，点“分享”，再点“添加到主屏幕”。</p>' +
        (deferredPrompt ? '<div class="button-row"><button class="btn ghost" data-act="install">安装</button></div>' : "") + "</section>" +
        '<section class="card"><h2>外观</h2><div class="setting-row"><span>深浅色</span><button class="btn small plain" data-act="theme">切到' + (dark ? "浅色" : "深色") + "</button></div></section>" +
        '<section class="card"><h2>数据</h2><p>进度是一个 JSON 文件，可以导出来备份，也可以导入到另一台设备（导入时和本机进度合并）。</p><div class="button-row"><button class="btn plain" data-act="export">导出进度</button>' +
        '<label class="btn plain">导入进度<input type="file" data-role="import" accept="application/json,.json" class="hidden"></label></div></section>' +
        '<section class="card"><h2>账号</h2><p>退出会清掉这台设备上离线缓存的资料，进度保留。</p><button class="btn danger" data-act="logout">退出登录</button></section>';
    }
  };

  // ---------- 操作 ----------
  var ACTIONS = {
    checkin: function () {
      var t = today();
      if (S.checkins.indexOf(t) === -1) {
        S.checkins.push(t);
        if (!S.start) { S.start = t; S.u.start = Date.now(); }
        touch("checkins");
        toast("打卡成功，连续 " + streak(t) + " 天");
      }
      render();
    },
    back: function (el, ev) { ev.preventDefault(); back(el.dataset.fallback || "#/docs"); },
    retry: function () { delete FRAG[ROUTE.arg]; render(); },
    again: function () { SESSION = null; render(); },
    reveal: function () {
      var f = flow();
      if (!f || f.revealed) return;
      f.revealed = true;
      render();
    },
    rate: function (el) {
      if (ROUTE.name === "card" && SINGLE.revealed) { grade(ROUTE.arg, el.dataset.grade); return back("#/cards"); }
      if (!SESSION || !SESSION.revealed) return;
      var id = SESSION.queue.shift(), g = el.dataset.grade;
      grade(id, g);
      SESSION.count[+g] += 1;
      SESSION.done += 1;
      SESSION.text = ""; SESSION.revealed = false;
      render();
    },
    toc: async function () {
      var sheet = $("#toc-sheet"), backdrop = $("#toc-backdrop"), slug = ROUTE.arg;
      if (sheet.classList.contains("open")) { sheet.classList.remove("open"); backdrop.classList.add("hidden"); return; }
      if (!sheet.innerHTML) {
        try {
          var toc = await request("GET", "data/" + slug + ".toc.json").then(function (res) { return res.json(); });
          sheet.innerHTML = toc.map(function (h) { return '<a class="l' + h.level + '" href="#' + esc(h.id) + '">' + esc(h.text) + "</a>"; }).join("") || '<a href="#top">（这份资料没有小节目录）</a>';
        } catch (e) {
          return toast("目录没加载出来");
        }
        $$("a", sheet).forEach(function (a) {
          a.addEventListener("click", function (ev) {
            ev.preventDefault();
            ACTIONS.toc();
            var target = doc.getElementById(decodeURIComponent((a.getAttribute("href") || "").slice(1)));
            if (target) target.scrollIntoView({ block: "start" });
          });
        });
      }
      sheet.classList.add("open");
      backdrop.classList.remove("hidden");
    },
    "mock-n": function (el) { localStorage.setItem("study.mockN", el.dataset.n); render(); },
    "mock-grade": function (el) {
      if (!MOCK || !MOCK.revealed) return;
      var card = CARD[MOCK.ids[MOCK.i]];
      if (el.dataset.grade === "2") MOCK.ok += 1;
      else { MOCK.wrong.push(card); grade(card.id, "0"); }                 // 没答好的进错题本
      MOCK.i += 1;
      MOCK.revealed = false;
      if (MOCK.i >= MOCK.ids.length) { S.mock.push({ id: String(Date.now()), s: MOCK.scene, n: MOCK.ids.length, ok: MOCK.ok }); touch("mock"); }
      render();
    },
    sync: function () { toast("正在同步…"); push(); },
    "plan-today": function () { S.start = today(); S.u.start = Date.now(); touch("start"); render(); toast("计划从今天重新开始"); },
    theme: function () {
      var dark = root.dataset.theme !== "dark";
      root.dataset.theme = dark ? "dark" : "light";
      try { localStorage.setItem("theme", dark ? "dark" : "light"); } catch (e) { /* 忽略 */ }
      var meta = doc.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", dark ? "#12241f" : "#185b49");
      render();
    },
    install: async function () {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
    },
    "download-all": async function (el) {
      var status = $("#download-status");
      if (!("caches" in window) || !("serviceWorker" in navigator)) { status.textContent = "这个浏览器不支持离线缓存。"; return; }
      if (!navigator.onLine) { status.textContent = "请联网后下载资料。"; return; }
      if (el.disabled || ACTIONS["download-all"].controller) return;
      el.disabled = true;
      var controller = ACTIONS["download-all"].controller = new AbortController();
      var scope = new URL("./", location.href), failed = 0;
      status.textContent = "正在检查离线功能…";
      try {
        var reg = await navigator.serviceWorker.getRegistration(scope.href);
        if (!reg || reg.scope !== scope.href || !reg.active) { status.textContent = "离线功能尚未就绪，请稍后再试。"; return; }
        var cache = await caches.open("study-" + encodeURIComponent(scope.pathname) + ":data");
        async function download(name) {
          var req = new Request(new URL("data/" + name, scope).href, {
            headers: AJAX, credentials: "same-origin", cache: "reload", signal: controller.signal
          });
          var response = await fetch(req);
          if (response.status === 401) {
            controller.abort();
            location.reload();
            throw new Error("登录已失效");
          }
          var type = name.endsWith(".json") ? "application/json" : "text/html";
          var mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
          if (response.status !== 200 || response.redirected || mime !== type || controller.signal.aborted) throw new Error("资料未下载");
          await cache.put(req, response);
        }
        for (var i = 0; i < DOCS.length; i++) {
          var slug = DOCS[i].slug;
          try { await Promise.all([download(slug + ".html"), download(slug + ".toc.json")]); }
          catch (err) { if (controller.signal.aborted) return; failed++; }
          status.textContent = "已处理 " + (i + 1) + " / " + DOCS.length + " 份资料";
        }
        try { await download("search.json"); }
        catch (err) { if (controller.signal.aborted) return; failed++; }
        status.textContent = failed ? "部分资料或索引下载失败，请联网重试。" : "全部资料已下载，离线也能看。";
      } catch (err) {
        status.textContent = "无法保存离线资料，请检查网络和设备存储空间。";
      } finally {
        ACTIONS["download-all"].controller = null;
        el.disabled = false;
      }
    },
    export: function () {
      if (/ShijieAndroid\//.test(navigator.userAgent)) {
        save();
        try {
          if (localStorage.getItem(KEY) !== JSON.stringify(S)) throw new Error("进度未保存");
        } catch (err) { toast("无法保存当前进度，请检查设备存储空间。"); return; }
        location.href = "shijie://export-progress";
        return;
      }
      var blob = new Blob([JSON.stringify(S, null, 1)], { type: "application/json" }), url = URL.createObjectURL(blob), a = doc.createElement("a");
      a.href = url;
      a.download = "学习进度-" + today() + ".json";
      doc.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    },
    logout: async function (el) {
      if (el.disabled) return;
      if (!navigator.onLine) { toast("当前离线，尚未退出。请联网后重试。"); return; }
      el.disabled = true;
      var scope = new URL("./", location.href), login = new URL("login", scope);
      var controller = new AbortController(), timeout = setTimeout(function () { controller.abort(); }, 15000);
      try {
        var response = await fetch(new URL("logout", scope).href, {
          method: "POST", headers: AJAX, credentials: "same-origin", signal: controller.signal
        });
        if (!response.ok || !response.redirected || response.url !== login.href) throw new Error("退出未确认");
      } catch (err) {
        el.disabled = false;
        toast("未能确认退出，请联网后重试。");
        return;
      } finally { clearTimeout(timeout); }
      clearTimeout(syncTimer);
      if (ACTIONS["download-all"].controller) ACTIONS["download-all"].controller.abort();
      try {
        if ("serviceWorker" in navigator) {
          var reg = await navigator.serviceWorker.getRegistration(scope.href);
          if (reg && reg.scope === scope.href) await reg.unregister();
        }
      } catch (err) { /* 即使无法注销 worker，也继续清除资料。 */ }
      try {
        if ("caches" in window) {
          var prefix = "study-" + encodeURIComponent(scope.pathname) + ":";
          var keys = (await caches.keys()).filter(function (name) { return name.startsWith(prefix); });
          await Promise.all(keys.map(function (name) { return caches.delete(name); }));
        }
      } catch (err) {
        window.alert("已退出，未能完全清除离线资料。共用设备请在系统中清理此应用的站点数据。");
      }
      location.replace(login.href);
    }
  };

  app.addEventListener("click", function (ev) {
    var el = ev.target.closest("[data-act]");
    var act = el && ACTIONS[el.dataset.act];
    if (act && Object.hasOwn(ACTIONS,el.dataset.act)) act(el, ev);
  });
  app.addEventListener("change", function (ev) {
    var el = ev.target;
    if (el.matches('input[data-role="plan"]')) {
      var day = el.dataset.day, i = +el.dataset.i, list = (S.plan[day] || []).filter(function (x) { return x !== i; });
      if (el.checked) list.push(i);
      S.plan[day] = list;
      S.taskEdits[day+"_"+i]={on:el.checked,t:Date.now()};
      touch("plan");
      el.closest(".check-item").classList.toggle("done", el.checked);
    } else if (el.matches('input[data-role="plan-start"]')) {
      S.start = el.value || today();
      touch("start");
    } else if (el.matches('input[data-role="import"]')) {
      var file = el.files && el.files[0];
      if (!file) return;
      if(file.size>512000){toast("进度文件超过同步上限");el.value="";return;}
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var imported = JSON.parse(reader.result);
          if (!imported || typeof imported !== "object" || typeof imported.cards !== "object") throw new Error("格式不对");
          const copy=JSON.stringify(S);
          try {
            merge(imported);
            if(new Blob([JSON.stringify({state:S})]).size>512000) throw Error("too large");
          } catch(e) { S=JSON.parse(copy); throw e; }                                                    // 和本机进度合并，不覆盖
          save();
          push();
          render();
          toast("导入成功");
        } catch (e) {
          toast("这个文件不是进度文件");
        }
      };
      reader.readAsText(file);
    }
  });

  // @study-module
  // ---------- 启动 ----------
  var hadController = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(function () { /* 离线缓存用不了时，联网照常使用 */ });
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (!hadController) { hadController = true; return; }   // 第一次装上离线缓存，不用刷新
      location.reload();                                       // 以后有新版本，刷新一次拿到新外壳
    });
  }
  render();
  push();
})();
