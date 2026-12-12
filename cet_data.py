"""One source of truth for practice passages and their offline voice keys."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LISTEN = {"news", "conversation", "talk"}

def load_cet(partial=False):
    units = []
    for name in ("read", "listen", "bank", "write"):
        path = ROOT / "lessons" / f"cet-{name}.json"
        if partial and not path.exists():
            continue
        units.extend(json.loads(path.read_text(encoding="utf-8-sig")))
    units.sort(key=lambda u: u["day"])
    if not partial:
        assert [u["day"] for u in units] == list(range(1, 29))
    return units

def complete_text(u):
    if u["kind"] == "write":
        return [*u["model"], u["ref"]]
    if u["kind"] != "bank":
        return u["paras"]
    def solution(m):
        return u["bank"][u["quiz"][int(m[1])-1]["correct"]]
    return [re.sub(r"\{\{(\d+)\}\}", solution, p) for p in u["paras"]]

def audio_lines(u):
    lines = complete_text(u) + [w[0] for w in u["words"]] + [u["focus"][0], u["speak"]]
    if u["kind"] in LISTEN:
        lines.extend(q["q"] for q in u["quiz"])
    assert all(0 < len(line.strip()) < 1100 and not re.search(r"[<>\u4e00-\u9fff]",line) for line in lines), u["day"]
    return list(dict.fromkeys(lines))

def validate_cet(units):
    kinds = ["read","news","bank","conversation","read","match","write",
             "read","news","bank","conversation","read","match","write",
             "read","talk","bank","conversation","read","match","write",
             "read","talk","bank","talk","read","match","write"]
    assert [u["kind"] for u in units] == kinds
    assert len({u["en"] for u in units}) == 28
    for u in units:
        day,k=u["day"],u["kind"]
        assert all(u[f].strip() for f in ("title","en","tip","speak")),day
        assert len(u["focus"])==3 and all(u["focus"]),day
        assert len(u["words"])==len({w[0].lower() for w in u["words"]})==5,day
        assert all(len(w)==2 and all(w) for w in u["words"]),day
        assert u["focus"][0] in " ".join(complete_text(u)),("focus",day)
        if k=="write":
            assert 120<=len(" ".join(u["model"]).split())<=180 and len(u["ref"])>180,day
            assert 140<=len(re.findall(r"[\u4e00-\u9fff]",u["cn"]))<=160,day
            assert all(len(u[f])==3 for f in ("tips","checks")),day
            continue
        quiz=u["quiz"]
        if k in LISTEN:
            assert len(u["translations"])==len(u["paras"]) and 2<=len(quiz)<=4,day
        elif k=="read":
            assert len(quiz)==5 and len(" ".join(u["paras"]).split())>=295,day
        else:
            assert len(quiz)==10,day
        if k=="bank":
            assert len(u["bank"])==len(set(u["bank"]))==15,day
            assert len({q["correct"] for q in quiz})==10,day
            assert re.findall(r"\{\{(\d+)\}\}"," ".join(u["paras"]))==list(map(str,range(1,11))),day
        if k=="match":
            assert 10<=len(u["paras"])<=15 and len(" ".join(u["paras"]).split())>=620,day
        for q in quiz:
            if k in LISTEN or k=="read":
                assert len(q["options"])==len(set(q["options"]))==4,day
            n=15 if k=="bank" else len(u["paras"]) if k=="match" else 4
            assert type(q["correct"]) is int and 0<=q["correct"]<n and q["why"].strip() and q["q"].strip(),day

if __name__=="__main__":
    data=load_cet()
    validate_cet(data)
    print(len(data),"lessons,",sum(len(u.get("quiz",[])) for u in data),"questions,",
          sum(len(audio_lines(u)) for u in data),"audio clips")
