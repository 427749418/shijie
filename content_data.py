"""按课程构建项目练习与 28 天复习计划。"""
import json
from pathlib import Path


def units():
    for track in ("java", "neural", "applied"):
        source = Path(__file__).parent / "lessons" / (track + ".json")
        yield from json.loads(source.read_text(encoding="utf-8-sig"))


def build_cards():
    decks = {"project": {"name": "项目复盘", "group": "项目深挖", "doc": "project"}}
    cards = {}
    for u in units():
        cid = "project-" + u["id"]
        q = u["challenge"]
        cards[cid] = {"id": cid, "deck": "project", "doc": "project",
                      "q": q["prompt"], "a": q["answer"], "find": q["prompt"][:12]}
    return cards, decks


def build_plan():
    weeks = ["Java 并发与工程实践", "神经网络与实验", "AI 应用工程", "交叉练习与复盘"]
    courses = list(units())
    days = []
    for index in range(28):
        week, day = divmod(index, 7)
        lesson = courses[[0,1,2,3,4,5,6,12,13,14,15,16,17,18,24,25,26,27,28,29,7,8,9,10,11,19,20,21][index]]
        topics = [lesson["title"]]
        if index in (26, 27):
            topics.append(courses[index-4]["title"])
        days.append({"d": index + 1, "am": "精读 " + "、".join(topics),
                     "pm": lesson["challenge"]["prompt"], "ev": "回忆 " + lesson["recall"][0]["q"],
                     "goal": "独立解释 " + lesson["title"] + "，记录仍需验证的假设。"})
    return {"weeks": weeks, "days": days}
