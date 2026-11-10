#!/usr/bin/env python3
"""
새로 쓴 지문 후보를 합격선으로 검사한다 (생성 루프의 검사 단계, DB를 쓰지 않는다).

입력 JSON: [{"level": 1, "title": "...", "keywords": [...], "content": "..."}, ...]

합격선 (docs/passage-leveling-theory-2026-11-09.md 7.5, 길이는 7.2 초안 범위)
  - 모델 A가 목표 창 안: 이웃 레벨의 출제 창과 겹치지 않는 구간
      (출제 창: center ∈ [L-0.6, L+0.5]. 목표 창은 그 안에서 이웃 창과 겹치는 부분을 뺀 범위)
  - 단어 수가 레벨 범위 안 (LENGTH_BANDS)
  - 모델 A가 B보다 1 넘게 높지 않음 (A − B ≤ 1)
      A만 높으면 목록에 없는 단어(의성어·고유명사 등)가 커버리지를 끌어올렸을 가능성이 크다.
      반대 방향(B가 높음)은 backpack·kitchen처럼 길지만 쉬운 단어 때문인 경우가 대부분이라 막지 않는다(7.3).
  - 기존 지문·다른 후보와 내용이 겹치지 않음 (단어 집합 Jaccard < 0.5)

사용법:
  python3 scripts/wordlists/check_candidates.py candidates.json [--existing passages.json]
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(__file__))
from score_passages import LENGTH_BANDS, estimate_ar  # noqa: E402

# 레벨 L의 목표 창 (center 기준). 시험 창 [L-0.6, L+0.5]에서 이웃 레벨 창과 겹치는 부분을 뺐다.
TARGET = {1: (0.6, 1.3), 2: (1.6, 2.3), 3: (2.6, 3.3), 4: (3.6, 4.3),
          5: (4.6, 5.3), 6: (5.6, 6.3), 7: (6.6, 7.3), 8: (7.6, 8.3)}
JACCARD_MAX = 0.5


def wordset(t):
    return set(re.findall(r"[a-z']+", t.lower()))


def jaccard(a, b):
    return len(a & b) / max(1, len(a | b))


def check(cands, existing):
    ex_sets = [(p.get("id"), wordset(p["content"])) for p in existing]
    seen = []
    results = []
    for i, c in enumerate(cands):
        L = c["level"]
        e = estimate_ar(c["content"])
        wc = len(c["content"].split())
        lo, hi = TARGET[L]
        blo, bhi = LENGTH_BANDS[L]
        center = round(e["ar"], 1)
        ws = wordset(c["content"])
        sim = max([jaccard(ws, s) for _, s in ex_sets + seen] or [0])
        problems = []
        if center < lo:
            problems.append(f"too easy ({center} < {lo})")
        if center > hi:
            problems.append(f"too hard ({center} > {hi})")
        if wc < blo:
            problems.append(f"too short ({wc} < {blo})")
        if wc > bhi:
            problems.append(f"too long ({wc} > {bhi})")
        if e["ar"] - e["ar_b"] > 1.0:
            problems.append(f"A >> B (B={e['ar_b']}): check offlist words {e['offlist_words'][:5]}")
        if sim >= JACCARD_MAX:
            problems.append(f"similar to existing (J={sim:.2f})")
        seen.append((f"cand{i}", ws))
        results.append({**c, "ar": e["ar"], "center": center, "word_count": wc, "wps": e["wps"],
                        "cov95": e["cov95_cont"], "ar_b": e["ar_b"], "max_sim": round(sim, 2),
                        "hard_words": e["hard_words"][:6], "ok": not problems, "problems": problems})
    return results


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("candidates")
    ap.add_argument("--existing")
    ap.add_argument("--out")
    a = ap.parse_args()
    cands = json.load(open(a.candidates))
    existing = json.load(open(a.existing)) if a.existing else []
    res = check(cands, existing)
    for i, r in enumerate(res):
        mark = "OK  " if r["ok"] else "FAIL"
        print(f"{i:3} {mark} AR{r['level']} A={r['center']:<4} wc={r['word_count']:<3} wps={r['wps']:<4} c95={r['cov95']:<4} "
              f"{(r['title'] or '')[:28]:28} {'; '.join(r['problems'])}  {' '.join(r['hard_words']) if not r['ok'] else ''}")
    by = {}
    for r in res:
        by.setdefault(r["level"], [0, 0])[0 if r["ok"] else 1] += 1
    print("\n" + "  ".join(f"AR{L}: ok {v[0]} / fail {v[1]}" for L, v in sorted(by.items())))
    if a.out:
        json.dump(res, open(a.out, "w"), ensure_ascii=False, indent=1)
