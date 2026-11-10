#!/usr/bin/env python3
"""
지문 은행 재정비를 운영 DB에 반영한다. 기본은 dry-run이고, --apply를 줘야 실제로 쓴다.
근거: docs/passage-leveling-theory-2026-11-09.md 7.4~7.6

하는 일 (한 번에)
  1. 새 지문 INSERT     data/passage-candidates/new_passages_2026-11-10.json
                        같은 본문이 이미 DB에 있으면 건너뛴다(다시 돌려도 안전).
  2. 기존 지문 재라벨   모델 A(score_passages.estimate_ar)로 ar_min/ar_max = center ∓ 0.2
  3. 중복 삭제          본문이 같은 지문은 가장 먼저 만든 것(created_at)만 남긴다.
                        reading_results는 지문 id가 아니라 본문(reference_text)을 저장하므로 이력은 그대로다.
  4. AR9+ 퇴역          별도 삭제 없이 실제 점수대로 라벨(8.5 이상)만 붙인다.
                        시험 레벨(1~4)의 출제 창에 들어오지 않으므로 노출되지 않고, 되돌리기도 쉽다.

--apply 전에 현재 passages 전체를 data/passage-reports/passages_backup_<시각>.json에 저장한다.

사용법:
  python3 scripts/wordlists/apply_relabel.py            # dry-run: 계획만 출력
  python3 scripts/wordlists/apply_relabel.py --apply    # 운영 DB 반영
필요: .env.local의 NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
"""
import argparse
import datetime
import json
import os
import sys
import urllib.parse
import urllib.request
from collections import Counter

HERE = os.path.dirname(__file__)
ROOT = os.path.join(HERE, "..", "..")
sys.path.insert(0, HERE)
from score_passages import estimate_ar, label_of, level_of, pool_report  # noqa: E402

NEW_PATH = os.path.join(ROOT, "data", "passage-candidates", "new_passages_2026-11-10.json")
REPORT_DIR = os.path.join(ROOT, "data", "passage-reports")


def load_env():
    env = {}
    with open(os.path.join(ROOT, ".env.local")) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"')
    return env


class Rest:
    def __init__(self, env):
        self.base = env["NEXT_PUBLIC_SUPABASE_URL"].rstrip("/") + "/rest/v1/passages"
        key = env["SUPABASE_SERVICE_ROLE_KEY"]
        self.h = {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}

    def _req(self, method, params=None, body=None, prefer="return=minimal"):
        url = self.base + ("?" + urllib.parse.urlencode(params) if params else "")
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers={**self.h, "Prefer": prefer})
        with urllib.request.urlopen(req) as r:
            txt = r.read().decode()
            return json.loads(txt) if txt else None

    def all(self):
        return self._req("GET", {"select": "*", "order": "created_at"}, prefer="")

    def insert(self, rows):
        return self._req("POST", body=rows)

    def update(self, pid, fields):
        return self._req("PATCH", {"id": f"eq.{pid}"}, fields)

    def delete(self, pid):
        return self._req("DELETE", {"id": f"eq.{pid}"})


def plan(live, new):
    # 3. 중복: 본문이 같으면 created_at이 가장 이른 것만 남김 (live는 created_at 순)
    keep, dups = {}, []
    for p in live:
        k = p["content"].strip()
        if k in keep:
            dups.append(p)
        else:
            keep[k] = p
    # 1. 새 지문: 이미 같은 본문이 있으면 제외
    inserts = [n for n in new if n["content"].strip() not in keep]
    # 2·4. 재라벨 (중복으로 지울 지문은 제외)
    updates = []
    for p in keep.values():
        e = estimate_ar(p["content"])
        _, lo, hi = label_of(e["ar"])
        if (p["ar_min"], p["ar_max"]) != (lo, hi):
            updates.append({"id": p["id"], "old": (p["ar_min"], p["ar_max"]), "new": (lo, hi),
                            "level": level_of(e["ar"]), "word_count": p["word_count"], "content": p["content"]})
    return inserts, updates, dups


def simulate(live, inserts, updates, dups):
    dup_ids = {d["id"] for d in dups}
    upd = {u["id"]: u["new"] for u in updates}
    rows = []
    for p in live:
        if p["id"] in dup_ids:
            continue
        lo, hi = upd.get(p["id"], (p["ar_min"], p["ar_max"]))
        rows.append({"content": p["content"], "word_count": p["word_count"],
                     "cur_ar_min": p["ar_min"], "cur_ar_max": p["ar_max"], "new_ar_min": lo, "new_ar_max": hi})
    for n in inserts:
        rows.append({"content": n["content"], "word_count": n["word_count"],
                     "cur_ar_min": -9, "cur_ar_max": -9, "new_ar_min": n["ar_min"], "new_ar_max": n["ar_max"]})
    return pool_report(rows)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    db = Rest(load_env())
    live = db.all()
    new = json.load(open(NEW_PATH))
    inserts, updates, dups = plan(live, new)

    print(f"live passages: {len(live)}")
    print(f"1. insert new: {len(inserts)} (skipped as already present: {len(new) - len(inserts)})  "
          f"by level {dict(sorted(Counter(n['level'] for n in inserts).items()))}")
    print(f"2. relabel: {len(updates)}  by new level {dict(sorted(Counter(u['level'] for u in updates).items()))}")
    print(f"   of which AR9+ (retired by label): {sum(1 for u in updates if u['level'] == 9)}")
    print(f"3. delete duplicates: {len(dups)}")
    for d in dups:
        print(f"   - {d['id']}  {d['content'][:60]!r}")
    print("\npools after (unique contents, label window + length band):")
    for L, v in simulate(live, inserts, updates, dups).items():
        print(f"   AR{L}: {v['new']}")

    if not a.apply:
        print("\n(dry-run: nothing written. Re-run with --apply.)")
        return

    ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    bak = os.path.join(REPORT_DIR, f"passages_backup_{ts}.json")
    json.dump(live, open(bak, "w"), ensure_ascii=False)
    print(f"\nbackup → {bak}")
    if inserts:
        db.insert([{k: n[k] for k in ("title", "keywords", "content", "word_count", "ar_min", "ar_max")} for n in inserts])
        print(f"inserted {len(inserts)}")
    for i, u in enumerate(updates, 1):
        db.update(u["id"], {"ar_min": u["new"][0], "ar_max": u["new"][1]})
    print(f"relabeled {len(updates)}")
    for d in dups:
        db.delete(d["id"])
    print(f"deleted {len(dups)}")
    after = db.all()
    print(f"done. passages now: {len(after)}")


if __name__ == "__main__":
    main()
