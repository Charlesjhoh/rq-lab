#!/usr/bin/env python3
"""
레벨 기준점(실제 ATOS가 알려진 도서 발췌)으로 채점 모델을 점검한다.

입력: data/anchors/anchors.jsonl (커밋하지 않는 저작권 자료)
      한 줄에 {"title", "author", "atos", "excerpt", "source", "text"}
출력: 도서별 실제 ATOS vs 새 모델 / 기존 공식, 그리고 지표(문장 길이, 평균 학년, 95% 커버리지 학년)

사용법: python3 scripts/wordlists/eval_anchors.py
"""
import json
import os
import statistics
import sys

HERE = os.path.dirname(__file__)
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, ".."))
from score_passages import estimate_ar  # noqa: E402

try:
    from relabel_passages import estimate_center  # 기존 공식(FK+CLI 블렌드)
except Exception:  # textstat 등이 없으면 생략
    estimate_center = None

PATH = os.path.join(HERE, "..", "..", "data", "anchors", "anchors.jsonl")


def main():
    rows = [json.loads(l) for l in open(PATH) if l.strip()]
    rows.sort(key=lambda r: r["atos"])
    print(f"{'title':30} {'ATOS':>5} {'new':>6} {'old':>5} | {'wps':>5} {'meanG':>5} {'cov95':>5} {'words':>5}")
    errs_new, errs_old = [], []
    for r in rows:
        e = estimate_ar(r["text"])
        old = estimate_center(r["text"], len(r["text"].split()))[0] if estimate_center else float("nan")
        errs_new.append(e["ar"] - r["atos"])
        errs_old.append(old - r["atos"])
        print(f"{r['title'][:30]:30} {r['atos']:5.1f} {e['ar']:6.2f} {old:5.1f} | {e['wps']:5.1f} {e['mean_grade']:5.2f} {e['cov95_cont']:5.2f} {e['n_words']:5d}")
    if len(rows) > 1:
        mae = lambda xs: statistics.mean(abs(x) for x in xs)
        print(f"\nMAE new {mae(errs_new):.2f} (bias {statistics.mean(errs_new):+.2f}) | old {mae(errs_old):.2f} (bias {statistics.mean(errs_old):+.2f})  n={len(rows)}")


if __name__ == "__main__":
    main()
