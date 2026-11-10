#!/usr/bin/env python3
"""
지문 AR 레벨 추정과 전수 재라벨링 리포트 (dry-run 전용, DB를 쓰지 않는다).

모델 (근거: docs/passage-leveling-theory-2026-11-09.md 7.3절)
  A (주 모델)   AR = -4.607 + 2.469·ln(문장당 단어) + 0.981·(95% 커버리지 학년)
  B (교차 확인) AR = -8.889 + 2.375·ln(문장당 단어) + 1.851·(단어당 글자 수)
  - 계수는 실제 ATOS가 알려진 도서 15권(발췌 31개, AR 0.7~6.8)에 맞췄다.
    scripts/wordlists/fit_anchor_model.py로 다시 계산할 수 있다.
  - 도서 단위 교차검증(leave-one-book-out) 평균 오차: A 0.39 (AR 4.2 이하 0.43), B 0.54.
  - 라벨에는 A만 쓴다. |A - B| > 1이면 '검토 필요'로 표시한다.
    (B는 단어 목록과 무관한 신호라, 목록에 없는 전문어·고유명사가 많은 지문을 잡아낸다.)
  - 하한 0.5: 문장이 아주 짧으면(2~3단어) 로그 항 때문에 0 근처까지 떨어진다.
  - 상한 9.0: 기준 도서가 6.8까지라 7 이상은 외삽. 8.5 이상은 'AR9+'(라벨 범위 밖)로 본다.

라벨 규칙 (기존 relabel_passages.py와 같은 폭)
  center = A를 0.1 단위로 반올림,  ar_min = center - 0.2,  ar_max = center + 0.2

길이 규칙 (7.2절)
  레벨별 허용 단어 수 LENGTH_BANDS. 라벨은 난이도대로 붙이고, 길이는 출제 시점에
  선택 레벨의 범위로 거른다(StepTestClient). 범위 밖 지문은 '줄이기/늘리기' 대상으로 표시.

사용법:
  python3 scripts/wordlists/score_passages.py "text..."                  # 지문 하나
  python3 scripts/wordlists/score_passages.py --json passages.json --csv out.csv
      passages.json: [{id, title, content, word_count, ar_min, ar_max}, ...]  (운영 DB 읽기 결과)
"""
import argparse
import csv
import json
import math
import os
import sys
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(__file__))
from lexical_profile import profile  # noqa: E402

A_COEF = (-4.607, 2.469, 0.981)   # intercept, ln(wps), cov95_cont
B_COEF = (-8.889, 2.375, 1.851)   # intercept, ln(wps), cpw
AR_FLOOR = 0.5
AR_CAP = 9.0
AR9_FROM = 8.5
FLAG_GAP = 1.0
HALF_WIDTH = 0.2

# 레벨별 허용 단어 수 (하한·상한 모두 단조 증가). 7.2절.
LENGTH_BANDS = {
    1: (20, 40), 2: (60, 100), 3: (90, 140), 4: (110, 170),
    5: (130, 200), 6: (150, 220), 7: (170, 250), 8: (190, 280),
}

# 출제 코드의 후보 창 (StepTestClient.loadPassage): ar_max >= L - 0.4 AND ar_min <= L + 0.3
LOWER_RANGE = 0.4
UPPER_RANGE = 0.3
TEST_LEVELS = (1, 2, 3, 4)


def _clamp(x):
    return max(AR_FLOOR, min(AR_CAP, x))


def estimate_ar(text):
    p = profile(text)
    lw = math.log(max(p["wps"], 1.0))
    a = _clamp(A_COEF[0] + A_COEF[1] * lw + A_COEF[2] * p["cov95_cont"])
    b = _clamp(B_COEF[0] + B_COEF[1] * lw + B_COEF[2] * p["cpw"])
    return {
        "ar": round(a, 2),
        "ar_b": round(b, 2),
        "review": abs(a - b) > FLAG_GAP,
        "cov95_cont": round(p["cov95_cont"], 2),
        "wps": round(p["wps"], 1),
        "cpw": round(p["cpw"], 2),
        "n_words": p["n_words"],
        "mean_grade": round(p["mean_grade"] or 0, 2),
        "pct_le_level": p["pct_le"],
        "hard_words": p["hard_words"],
        "offlist_words": p["offlist_words"],
        "kr_le_mid": round(p["kr_le_mid"], 2),
        "kr_outside": p["kr_outside"],
    }


def level_of(ar):
    """정수 레벨 1~8, 8.5 이상은 9(AR9+)."""
    if ar >= AR9_FROM:
        return 9
    return max(1, min(8, int(ar + 0.5)))


def label_of(ar):
    center = round(ar, 1)
    return center, round(max(0.1, center - HALF_WIDTH), 1), round(center + HALF_WIDTH, 1)


def length_fit(level, n_words):
    if level not in LENGTH_BANDS:
        return "n/a"
    lo, hi = LENGTH_BANDS[level]
    if n_words < lo:
        return "short"
    if n_words > hi:
        return "long"
    return "ok"


def served_at(ar_min, ar_max, test_level):
    return ar_max >= test_level - LOWER_RANGE and ar_min <= test_level + UPPER_RANGE


def pool_report(rows):
    """시험 레벨별 출제 후보 수: 현재(라벨만) vs 제안(새 라벨 + 길이 조건). 중복 내용은 1개로 센다."""
    out = {}
    for L in TEST_LEVELS:
        lo, hi = LENGTH_BANDS[L]
        cur = {r["content"] for r in rows if served_at(r["cur_ar_min"], r["cur_ar_max"], L)}
        new_lbl = [r for r in rows if served_at(r["new_ar_min"], r["new_ar_max"], L)]
        new = {r["content"] for r in new_lbl if lo <= r["word_count"] <= hi}
        out[L] = {"current": len(cur), "new_label_only": len({r["content"] for r in new_lbl}), "new": len(new)}
    return out


def report(passages, out_csv):
    rows = []
    seen = {}
    for p in passages:
        e = estimate_ar(p["content"])
        wc = p.get("word_count") or e["n_words"]
        cur = (p["ar_min"] + p["ar_max"]) / 2
        center, lo, hi = label_of(e["ar"])
        lv = level_of(e["ar"])
        dup_of = seen.get(p["content"].strip())
        seen.setdefault(p["content"].strip(), p["id"])
        rows.append({
            "id": p["id"],
            "title": p.get("title") or "",
            "cur_ar_min": p["ar_min"],
            "cur_ar_max": p["ar_max"],
            "cur_center": round(cur, 2),
            "cur_level": level_of(cur),
            "new_ar": e["ar"],
            "new_ar_min": lo,
            "new_ar_max": hi,
            "new_level": lv,
            "diff": round(center - cur, 2),
            "ar_b": e["ar_b"],
            "review": "Y" if e["review"] else "",
            "word_count": wc,
            "length_fit": length_fit(lv, wc),
            "length_band": "%d-%d" % LENGTH_BANDS[lv] if lv in LENGTH_BANDS else "",
            "duplicate_of": dup_of or "",
            "wps": e["wps"],
            "cov95_grade": e["cov95_cont"],
            "cpw": e["cpw"],
            "mean_grade": e["mean_grade"],
            "hard_words": " ".join(e["hard_words"][:8]),
            "offlist_words": " ".join(e["offlist_words"][:8]),
            "kr_elem_mid_pct": e["kr_le_mid"],
            "content": p["content"],
        })
    rows.sort(key=lambda r: (r["new_ar"], str(r["id"])))
    with open(out_csv, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    return rows


def summarize(rows):
    print(f"{len(rows)} passages")
    ct = defaultdict(Counter)
    for r in rows:
        ct[r["cur_level"]][r["new_level"]] += 1
    print("\ncurrent level (row) x new level (col)")
    print("      " + " ".join(f"{c:>4}" for c in range(1, 10)) + "   sum")
    for c in range(1, 10):
        if ct[c]:
            print(f"AR{c:<3} " + " ".join(f"{ct[c][n] or '':>4}" for n in range(1, 10)) + f"  {sum(ct[c].values()):>4}")
    fit = defaultdict(Counter)
    for r in rows:
        if not r["duplicate_of"]:
            fit[r["new_level"]][r["length_fit"]] += 1
    print("\nlength fit by new level (duplicates excluded)")
    for lv in sorted(fit):
        print(f"AR{lv}: " + ", ".join(f"{k} {v}" for k, v in sorted(fit[lv].items())))
    print("\nreview flags:", sum(1 for r in rows if r["review"]), " duplicates:", sum(1 for r in rows if r["duplicate_of"]))
    print("\ntest-level pools (unique contents)")
    for L, v in pool_report(rows).items():
        print(f"AR{L}: current {v['current']:>3} | new labels only {v['new_label_only']:>3} | new labels + length {v['new']:>3}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("text", nargs="*")
    ap.add_argument("--json")
    ap.add_argument("--csv")
    a = ap.parse_args()
    if a.json:
        with open(a.json) as f:
            rows = report(json.load(f), a.csv or "passage_scores.csv")
        summarize(rows)
        print(f"\n→ {a.csv}")
    else:
        e = estimate_ar(" ".join(a.text) if a.text else sys.stdin.read())
        for k, v in e.items():
            print(f"{k:14} {v}")
