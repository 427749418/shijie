# -*- coding: utf-8 -*-
"""把 ../output 里的学习和面试文档构建成学习 App 的静态文件（dist/）。

App 是一个单页应用（assets/app.js）：五个页签，正文按需从 data/ 加载，可离线，可安装到手机桌面。
登录和进度同步在 server.mjs 里。这里负责产出：
  index.html            App 外壳
  data/app-data.js      文档清单、卡组、记忆卡片、28 天计划
  data/<文档>.html      每份文档的正文片段；data/<文档>.toc.json 是它的小节目录
  data/search.json      全站搜索用
  sw.js、manifest、图标  安装与离线
用法：python build.py
"""
import datetime
import hashlib
import html
import json
import re
import shutil
from pathlib import Path

import markdown
from pygments.formatters import HtmlFormatter

import content_data

ROOT = Path(__file__).resolve().parent
DOCS = ROOT / "docs"
DIST = ROOT / "dist"
ASSETS = ROOT / "assets"
SITE_TITLE = "拾阶 · 英语、Java 与 AI 学习室"
GROUPS = ["学习计划", "题库", "专项教学"]

# 文件名, 路径名, 栏目, 一句话简介, 短标题。按阅读顺序排列。
PAGES = [
    ('study-plan-java-ai.md', 'study-plan-java-ai', '精读笔记', '最后一个名额，谁能报名？、从等待预算反推线程池容量、从 GC 曲线定位谁留住了对象、沿调用链找出 Spring 事务边界、用联合索引把翻页成本降下来、在两个事务里重放最后一份库存', 'Java 进阶 · 从并发到故障定位'),
    ('java-practice.md', 'java-practice', '精读笔记', '为什么删完缓存，旧价格又回来了？、消息收到两次，积分只加一次、手写 LRU，读一次也会改变顺序、二分查找，找到第一条达标记录、滑动窗口，找出连续三分钟的峰值、手写限流器，消除跨秒突发', 'Java 进阶 · 工程实践'),
    ('neural-basics.md', 'neural-basics', '精读笔记', '神经元怎样学出排队拐点、手算一次梯度下降、读懂张量形状和批处理、跑通一次 PyTorch 参数更新、拆穿验证集里的高分假象、看两条曲线，决定何时停训', '深度学习 · 训练基础'),
    ('neural-practice.md', 'neural-practice', '精读笔记', '从 Embedding 到相似度排序、手算注意力，把检索和生成串起来、拆开 Transformer 的残差和归一化、冻结编码器，训练工单分类头、用 F1 给少数类选择阈值、把分类器交给 Java 前的回归验收', '深度学习 · 实验复盘'),
    ('ai-basics.md', 'ai-basics', '精读笔记', '让证据留在同一段、关键词与向量如何合并、权限过滤与召回率', 'AI 工程 · 设计决策'),
    ('ai-practice.md', 'ai-practice', '精读笔记', '给检索系统做体检、让回答带着可靠出处、问数之前，先对齐口径', 'AI 工程 · 典型问题'),
    ('project.md', 'project', '题库', '30 个技术场景。先提出假设，再核对参考思路。', '项目复盘练习'),
    ('program.md', 'program', '学习计划', '从分类实验到模型评估，每周六个可验证的任务。', '八周 AI 学习计划'),
]

e = html.escape
FENCE_OR_CODE = re.compile(r"```.*?```|`[^`\n]*`", re.S)
LIST_ITEM = re.compile(r"^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$")
DOC_LINK = re.compile(r"`([^`\n]+\.md)`")


def slugify(value, separator="-"):
    """标题转成锚点 id：保留中文，其余符号换成连字符。"""
    return re.sub(r"[\W]+", separator, value.strip()).strip(separator) or "section"


def outside_code(text, fn):
    """只对代码块和行内代码之外的部分应用 fn。"""
    out, last = [], 0
    for m in FENCE_OR_CODE.finditer(text):
        out.append(fn(text[last:m.start()]))
        out.append(m.group(0))
        last = m.end()
    out.append(fn(text[last:]))
    return "".join(out)


def link_docs(text):
    """文档之间互相引用的文件名换成指向对应页面的链接。"""
    def sub(m):
        slug = next((p[1] for p in PAGES if p[0] == m.group(1)), None)
        return f"[《{next(p[4] for p in PAGES if p[0] == m.group(1))}》]({slug}.html)" if slug else m.group(0)
    return DOC_LINK.sub(sub, text)


def normalize_lists(text):
    """列表统一成每层缩进 4 个空格；列表和表格前面缺空行时补一个，否则会被并进上一段。"""
    out, stack, in_code = [], [], False
    for line in text.split("\n"):
        if line.lstrip().startswith("```"):
            in_code = not in_code
            out.append(line)
            continue
        if in_code:
            out.append(line)
            continue
        stripped = line.lstrip()
        indent = len(line) - len(stripped)
        is_row = stripped.startswith("|")
        m = None if is_row else LIST_ITEM.match(line)
        if m:
            if out and out[-1].strip() and not LIST_ITEM.match(out[-1]):
                out.append("")
            if stack and indent > stack[-1]:
                stack.append(indent)
            else:
                while stack and indent < stack[-1]:
                    stack.pop()
                if not stack or indent > stack[-1]:
                    stack.append(indent)
            out.append(" " * (4 * (len(stack) - 1)) + f"{m.group(2)} {m.group(3)}")
        elif is_row:
            if out and out[-1].strip() and not out[-1].lstrip().startswith("|"):
                out.append("")
            out.append(line)
            stack = []
        else:
            if stripped and indent == 0:
                stack = []
            out.append(line)
    return "\n".join(out)


def plain(text):
    """去掉 Markdown 标记，留纯文字，给搜索用。"""
    text = re.sub(r"```.*?```", " ", text, flags=re.S)
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"^\s{0,3}#{1,6}\s*", "", text, flags=re.M)
    text = re.sub(r"^\s*\|?\s*:?-{2,}.*$", "", text, flags=re.M)
    text = re.sub(r"[*_~>|]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def check_tables(text, fname):
    """表格每行的列数不一致时提示，多半是单元格里带了竖线。"""
    width = None
    for no, line in enumerate(text.split("\n"), 1):
        if line.lstrip().startswith("|"):
            n = len(re.findall(r"(?<!\\)\|", re.sub(r"`[^`]*`", "", line)))
            if width is None:
                width = n
            elif n != width:
                print(f"  ! {fname} 第 {no} 行的表格列数不一致（{n}，表头 {width}）")
        else:
            width = None


def new_md():
    return markdown.Markdown(
        extensions=["extra", "toc"],
        extension_configs={
            "toc": {"permalink": False, "toc_depth": "2-3", "slugify": slugify},
            "codehilite": {"guess_lang": False, "pygments_style": "monokai", "css_class": "highlight"},
        },
        output_format="html5",
    )


def postprocess(body):
    body = body.replace("<table>", '<div class="table-wrap"><table>').replace("</table>", "</table></div>")

    def task(m):
        task.n += 1
        return f'<li class="task"><label><input type="checkbox" data-task="{task.n}"> <span>{m.group(1)}</span></label></li>'
    task.n = 0
    body = re.sub(r"<li>\[ \] (.*?)</li>", task, body)

    def heading(m):
        anchor = f'<a class="anchor" href="#{m.group(2)}" aria-label="本节链接">#</a>'
        return f'<h{m.group(1)} id="{m.group(2)}">{m.group(3)}{anchor}</h{m.group(1)}>'
    body = re.sub(r'<h([23]) id="([^"]+)">(.*?)</h\1>', heading, body, flags=re.S)
    return re.sub(r'<a href="(https?://[^"]+)">', r'<a href="\1" target="_blank" rel="noopener noreferrer">', body)


def convert(text):
    """文档 → 正文片段（不含一级标题）和小节目录。"""
    text = link_docs(text)
    text = normalize_lists(text)
    text = outside_code(text, lambda s: s.replace("<", "&lt;"))     # 文档里不使用 HTML，尖括号一律按文字显示
    md = new_md()
    body = postprocess(md.convert(text))
    toc = [{"level": h["level"], "id": h["id"], "text": h["name"]} for h in md.toc_tokens]
    toc += [{"level": c["level"], "id": c["id"], "text": c["name"]} for h in md.toc_tokens for c in h.get("children", [])]
    return re.sub(r"^\s*<h1>.*?</h1>", "", body, count=1).lstrip(), toc


def js_var(name, data):
    """数据写成一个 JS 文件（而不是 JSON），这样本地直接打开文件也能加载。"""
    return f"window.{name} = " + json.dumps(data, ensure_ascii=False).replace("</", "<\\/") + ";\n"


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


SHELL = f"""<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#185b49">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="拾阶">
<title>{SITE_TITLE}</title>
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="icon-192.png">
<link rel="manifest" href="manifest.webmanifest">
<link rel="stylesheet" href="assets/style.css?v=__V__">
<link rel="stylesheet" href="assets/app.css?v=__V__">
<link rel="stylesheet" href="assets/pygments.css?v=__V__">
<script src="assets/theme.js?v=__V__"></script>
</head>
<body>
<div id="app" class="boot">正在打开…</div>
<script src="data/app-data.js?v=__V__"></script>
<script src="assets/app.js?v=__V__"></script>
</body>
</html>
"""

# 这些文件的内容变了，页面里引用它们的地址就跟着变（?v=版本号），浏览器不会拿缓存里的旧脚本去跑新页面
VERSIONED = ("assets/style.css", "assets/app.css", "assets/pygments.css", "assets/theme.js", "assets/app.js", "data/app-data.js")

MANIFEST = {
    "name": SITE_TITLE, "short_name": "拾阶",
    "description": "Java 后端（全栈 + AI 应用）方向的面试准备和自学材料：学习计划、资料、记忆卡片、模拟面试。",
    "lang": "zh-CN", "start_url": "./", "scope": "./", "display": "standalone",
    "background_color": "#f6f7f1", "theme_color": "#185b49",
    "icons": [
        {"src": "icon-192.png", "sizes": "192x192", "type": "image/png"},
        {"src": "icon-512.png", "sizes": "512x512", "type": "image/png"},
        {"src": "icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
    ],
}


def main():
    if DIST.exists() and (DIST.resolve() != ROOT / "dist" or not (DIST / "index.html").exists()):
        raise SystemExit("请确认 dist 为本项目的构建目录")
    if DIST.exists():
        shutil.rmtree(DIST)
    (DIST / "assets").mkdir(parents=True)
    (DIST / "data").mkdir()
    for item in ASSETS.iterdir():
        if item.suffix in (".css", ".js", ".svg", ".png"):
            shutil.copyfile(item, DIST / "assets" / item.name)
    shutil.move(DIST / "assets" / "sw.js", DIST / "sw.js")
    for name in ("favicon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png"):
        shutil.move(DIST / "assets" / name, DIST / name)
    (DIST / "assets" / "pygments.css").write_text(HtmlFormatter(style="monokai").get_style_defs(".content pre"), encoding="utf-8")

    docs, search = [], []
    for fname, slug, group, summary, short in PAGES:
        path = DOCS / fname
        text = path.read_text(encoding="utf-8")
        check_tables(text, fname)
        body, toc = convert(text)
        body_text = plain(text)
        write(DIST / "data" / f"{slug}.html", body)
        (DIST / "data" / f"{slug}.toc.json").write_text(json.dumps(toc, ensure_ascii=False), encoding="utf-8")
        docs.append({"slug": slug, "title": short, "group": group, "summary": summary,
                     "minutes": max(1, round(len(body_text) / 500)), "updated": datetime.date.fromtimestamp(path.stat().st_mtime).isoformat()})
        search.append({"t": short, "s": slug, "g": group, "c": body_text})

    pages_for_track = {"java": ["study-plan-java-ai", "java-practice"], "neural": ["neural-basics","neural-practice"], "applied": ["ai-basics","ai-practice"]}
    courses = []
    cards, decks = content_data.build_cards()
    for track,name in [("neural","深度学习"),("java","Java 进阶"),("applied","AI 工程")]:
        path = ROOT / "lessons" / (track+".json")
        items = json.loads(path.read_text(encoding="utf-8-sig"))
        tests = json.loads((ROOT / "lessons" / ("transfer-"+track+".json")).read_text(encoding="utf-8-sig"))
        if {unit["id"] for unit in items} != set(tests):
            raise ValueError("缺少或多余的迁移测验 · "+track)
        decks["lesson-"+track] = {"name": name+" · 主动回忆","group":"精读课","doc":pages_for_track[track][0]}
        for unit in items:
            assert unit["track"]==track and re.fullmatch(r"[a-z]{2}-[0-9]{2}",unit["id"])
            assert len(unit["explain"])>=3 and len(unit["quiz"])>=3 and len(unit["recall"])>=2
            assert unit["source"]["url"].startswith("https://") and unit["challenge"]["answer"]
            unit["transfer"] = tests[unit["id"]]
            assert len(unit["transfer"])==3
            for q in unit["quiz"]+unit["transfer"]:
                assert len(q["options"])>=3 and 0<=q["correct"]<len(q["options"]) and q["why"]
            for i,r in enumerate(unit["recall"]):
                rid=unit["id"]+"-r"+str(i)
                assert rid not in cards
                cards[rid]={"id":rid,"q":r["q"],"a":r["a"],"deck":"lesson-"+track,"lesson":unit["id"],"doc":pages_for_track[track][int(unit["id"].split("-")[-1])>(3 if track=="applied" else 6)],"find":unit["title"]}
        courses.extend(items)
    assert len({u["id"] for u in courses})==len(courses)
    diagnosis=json.loads((ROOT/"lessons"/"diagnosis.json").read_text(encoding="utf-8-sig"))
    lesson_ids={u["id"] for u in courses}
    assert len(diagnosis)==12 and all(d["unit"] in lesson_ids for d in diagnosis)
    bank=[q for u in courses for q in u["quiz"]+u["transfer"]]+diagnosis
    assert len({q["q"].strip() for q in bank})==len(bank)
    for q in bank:
        assert len(q["options"])==len(set(q["options"]))>=3 and all(o.strip() for o in q["options"])
        assert isinstance(q["correct"],int) and 0<=q["correct"]<len(q["options"]) and q["why"].strip()
    english=[]
    for part in range(1,4):
        english.extend(json.loads((ROOT / "lessons" / f"english-{part:02}.json").read_text(encoding="utf-8-sig")))
    assert [u["day"] for u in english]==list(range(1,29))
    for u in english:
        assert 5<=len(u["lines"])<=10 and len(u["quiz"])==2 and len(u["words"])==3 and len(u["say"])==2
        assert all(len(s)==2 for s in u["lines"]+u["words"]) and all(len(s)==4 for s in u["say"])
        assert all(len(q["options"])==3 and q["correct"] in range(3) and q["why"] for q in u["quiz"])
        clip=f"en-{u['day']:02}.json"
        blob=(ROOT/"audio"/clip).read_bytes()
        phrases={x[0] for x in u["lines"]+u["words"]+u["say"]}|{x[2] for x in u["say"]}|{u["sample"]}
        assert set(json.loads(blob.decode("utf-8-sig")))==phrases
        u["sound"]=hashlib.sha256(blob).hexdigest()[:12]
        (DIST/"data"/clip).write_bytes(blob)
    from cet_data import load_cet, validate_cet, audio_lines
    cet=load_cet()
    validate_cet(cet)
    for u in cet:
        clip=f"cet-{u['day']:02}.json"
        blob=(ROOT/"audio"/clip).read_bytes()
        assert set(json.loads(blob.decode("utf-8")))==set(audio_lines(u)),clip
        u["sound"]=hashlib.sha256(blob).hexdigest()[:12]
        u["bytes"]=len(blob)
        (DIST/"data"/clip).write_bytes(blob)
    # 构建为兼容既有服务器白名单的单一静态包。课程数据仍需登录。
    script=(ASSETS/"app.js").read_text(encoding="utf-8")
    program=json.loads((ROOT/"lessons"/"ai-program.json").read_text(encoding="utf-8"))
    assert len(program)==8
    for w in program:
        assert len(w["tasks"])==6 and all(w["tasks"]) and w["ids"] and set(w["ids"])<=lesson_ids
        assert w["videos"] and w["docs"] and all(w[k] for k in ("title","goal","guide","question","answer"))
        assert all(title and url.startswith("https://") for title,url in w["videos"]+w["docs"])
        assert all(re.fullmatch(r"https://www\.bilibili\.com/video/BV\w{10}/",url) for _,url in w["videos"])
    script=script.replace("  // @study-module", "\n".join((ASSETS/name).read_text(encoding="utf-8") for name in ("study.module","transfer.module","english.module","listening.module","sections.module","cet.module","ai-program.module")))
    write(DIST/"assets"/"app.js",(ROOT/"vendor"/"fsrs.js").read_text(encoding="utf-8")+";\n"+(ASSETS/"memory.module").read_text(encoding="utf-8")+";\n"+script)
    write(DIST/"assets"/"app.css","\n".join((ASSETS/name).read_text(encoding="utf-8") for name in ("app.css","study.theme","transfer.theme","english.theme","sections.theme","cet.theme","ai-program.theme")))

    write(DIST / "data" / "app-data.js", js_var("APP_DATA", {"aiProgram":program,"docs": docs, "courses": courses, "diagnosis": diagnosis, "english": english, "cet": cet, "decks": decks, "cards": list(cards.values()), "plan": content_data.build_plan()}))
    (DIST / "data" / "search.json").write_text(json.dumps(search, ensure_ascii=False), encoding="utf-8")

    digest = hashlib.sha1()
    for name in VERSIONED:
        digest.update((DIST / name).read_bytes())
    for name in ['sw.js','favicon.svg','icon-512.png']:
        digest.update((DIST / name).read_bytes())
    digest.update(SHELL.encode())
    digest.update(str(MANIFEST).encode())
    version = digest.hexdigest()[:10]
    (DIST / "index.html").write_text(SHELL.replace("__V__", version), encoding="utf-8")
    (DIST / "manifest.webmanifest").write_text(json.dumps(MANIFEST, ensure_ascii=False, indent=1), encoding="utf-8")
    (DIST / "404.html").write_text(
        f'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="robots" content="noindex"><title>页面不存在</title>'
        f'<body style="font-family: sans-serif; padding: 40px"><h1>页面不存在</h1><p>地址可能写错了。<a href="./">回首页</a></p></body></html>', encoding="utf-8")
    (DIST / "robots.txt").write_text("User-agent: *\nDisallow: /\n", encoding="utf-8")

    write(DIST / "sw.js", (DIST / "sw.js").read_text(encoding="utf-8").replace("__V__", version).replace("__VERSION__", version))

    print(f"文档 {len(docs)} 份，卡片 {len(cards)} 张，版本 {version}")
    for d in docs:
        print(f'{d["slug"]:22s} {d["minutes"]:3d} 分钟  {d["title"]}')


if __name__ == "__main__":
    main()
