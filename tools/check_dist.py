# -*- coding: utf-8 -*-
"""检查构建结果是不是一个完整的 App。用法：python tools/check_dist.py"""
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
DIST = Path(__file__).resolve().parents[1] / "dist"
problems = []

shell = (DIST / "index.html").read_text(encoding="utf-8")
for needle in ('id="app"', 'rel="manifest"', "data/app-data.js", "assets/app.js", "assets/app.css"):
    if needle not in shell:
        problems.append(f"index.html 里缺少 {needle}")

text = (DIST / "data" / "app-data.js").read_text(encoding="utf-8").removeprefix("window.APP_DATA = ").rstrip().rstrip(";")
data = json.loads(text)
docs, cards, plan = data["docs"], data["cards"], data["plan"]
if len(docs) != 8:
    problems.append(f"文档应为 8 份，实际 {len(docs)}")
if len(plan["days"]) != 28:
    problems.append(f"计划应为 28 天，实际 {len(plan['days'])}")
english = data.get("english", [])
if [u.get("day") for u in english] != list(range(1, 29)):
    problems.append("英语课程须按第 1 至 28 天排列")
for unit in english:
    path = DIST / "data" / f"en-{unit['day']:02}.json"
    if not path.is_file() or path.read_bytes() != (DIST.parent / "audio" / path.name).read_bytes():
        problems.append(f"缺少音频或音频内容不匹配 {path.name}")
if [u["day"] for u in data.get("cet",[])] != list(range(1,29)):
    problems.append("四级英语日程缺课")
for unit in data.get("cet",[]):
    path = DIST / "data" / f"cet-{unit['day']:02}.json"
    if not path.is_file() or path.read_bytes() != (DIST.parent / "audio" / path.name).read_bytes():
        problems.append(f"四级录音缺失或版本错误 {path.name}")
if sum(len(unit.get("transfer", [])) for unit in data.get("courses", [])) != 90:
    problems.append("需包含 90 道间隔测试题")
ids = set()
for card in cards:
    if card["id"] in ids:
        problems.append(f"卡片 id 重复：{card['id']}")
    ids.add(card["id"])
    if not card["a"].strip():
        problems.append(f"卡片没有要点：{card['id']} {card['q'][:20]}")
    if card["deck"] not in data["decks"]:
        problems.append(f"卡片指向不存在的卡组：{card['id']}")
    if card["doc"] not in {d["slug"] for d in docs}:
        problems.append(f"卡片指向不存在的文档：{card['id']}")
for d in docs:
    path = DIST / "data" / f"{d['slug']}.html"
    if not path.exists():
        problems.append(f"缺少文档正文：{d['slug']}")
        continue
    body = path.read_text(encoding="utf-8")
    plain = re.sub(r"<pre.*?</pre>|<code>.*?</code>", "", body, flags=re.S)
    plain = re.sub(r"<[^>]+>", "\n", plain)
    for line in plain.split("\n"):
        t = line.strip()
        if "**" in t or t.startswith(("| ", "[ ]", "```", "# ", "- ")):
            problems.append(f"{d['slug']} 里有没转换的标记：{t[:40]}")
    if not (DIST / "data" / f"{d['slug']}.toc.json").exists():
        problems.append(f"缺少小节目录：{d['slug']}")
for name in ("manifest.webmanifest", "sw.js", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "404.html", "robots.txt"):
    if not (DIST / name).exists():
        problems.append(f"缺少 {name}")
if "__VERSION__" in (DIST / "sw.js").read_text(encoding="utf-8"):
    problems.append("sw.js 的版本号没有替换")
# 脚本和样式的地址带版本号，且和离线缓存里记的是同一个版本
if "__V__" in shell:
    problems.append("index.html 里还有没替换的 __V__")
shell_v = {m.group(1) for m in re.finditer(r"\?v=([0-9a-f]+)", shell)}
sw_v = re.search(r'var VERSION = "([0-9a-f]+)"', (DIST / "sw.js").read_text(encoding="utf-8"))
if len(shell_v) != 1 or not sw_v or shell_v != {sw_v.group(1)}:
    problems.append(f"版本号对不上：页面 {sorted(shell_v)}，离线缓存 {sw_v and sw_v.group(1)}")
for name in ("assets/style.css", "assets/app.css", "assets/pygments.css", "assets/theme.js", "assets/app.js", "data/app-data.js"):
    if f"{name}?v=" not in shell:
        problems.append(f"index.html 里的 {name} 没带版本号")
for icon in json.loads((DIST / "manifest.webmanifest").read_text(encoding="utf-8"))["icons"]:
    if not (DIST / icon["src"]).exists():
        problems.append(f"清单里的图标不存在：{icon['src']}")

print(f"文档 {len(docs)} 份，卡片 {len(cards)} 张（{len(data['decks'])} 个卡组），计划 {len(plan['days'])} 天")
for problem in problems[:20]:
    print("  ! " + problem)
print("问题数：", len(problems))
sys.exit(1 if problems else 0)
