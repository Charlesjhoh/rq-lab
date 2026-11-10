#!/usr/bin/env python3
"""
data/wordlists/raw/*.csv 를 합쳐 단어별 학년(grade) 목록 data/wordlists/graded_words.csv 를 만든다.

학년 결정 규칙 (근거는 docs/passage-leveling-theory-2026-11-09.md 3장):

1. 목록 근거(list_grade): 미국 교육용 학년별 목록에 실린 학년.
   - dolch(Pre-K~3), fry(1~4, 빈도 순위로 배정), k12reader(2~3), spellquiz(1~8), flocabulary(2~8)
   - 한 단어가 여러 목록에 있으면 중앙값을 쓴다(한 사이트의 튀는 배정을 완화).
2. 습득연령 근거(aoa_grade): 읽기 습득연령(print AoA) → 학년 환산.
   - 크라우드 측정값(crowd_read_aoa)과 AI 추정값(ai_read_aoa)의 평균을 쓴다(있는 것만).
     크라우드 값 단독은 잡음이 커서(예: grandmother 8.2세 vs AI 5.1세) 평균이 더 안정적이었다
     — 학년 목록과의 상관이 크라우드 우선 0.71 → 평균 0.75로 올랐다.
   - 환산식 grade = AoA − 4 : 위 학년 목록과 AoA가 둘 다 있는 단어 3,956개로 평균·표준편차를
     맞춘 선형식(실측 1.01 × AoA − 4.05를 반올림). 단순 "AoA − 5(초1=6세)" 는 실제 교육 목록보다
     1학년 남짓 낮게 나와서 쓰지 않았다.
3. 두 근거가 다 있으면 평균, 하나만 있으면 그 값.
4. Dale-Chall 3,000 easy words(미국 4학년 80%가 아는 단어)에 있으면 상한을 4학년으로 둔다.
5. 0 = 유치원/Pre-K, 1~8 = 해당 학년, 9 = 9학년 이상.

참고 컬럼 kr_level (elem/mid/high/빈칸): 2022 개정 영어과 교육과정 기본 어휘 단계.
학년(grade) 계산에는 쓰지 않는다 — 미국 원어민 학년과 척도가 달라 섞으면 레벨이 흐려진다.

사용법: python3 scripts/wordlists/build_graded_wordlist.py
"""
import csv
import math
import os
import statistics

BASE = os.path.join(os.path.dirname(__file__), "..", "..", "data", "wordlists")
RAW = os.path.join(BASE, "raw")
LIST_SOURCES = ["dolch", "fry", "k12reader", "spellquiz", "flocabulary"]
AOA_A, AOA_B = 1.0, -4.0
DALE_CHALL_CAP = 4
MAX_GRADE = 9


def aoa_to_grade(aoa):
    return AOA_A * aoa + AOA_B


def read(name):
    with open(os.path.join(RAW, name + ".csv")) as f:
        return list(csv.DictReader(f))


def round_half_up(x):
    return int(math.floor(x + 0.5))


def main():
    lists = {}
    for s in LIST_SOURCES:
        for r in read(s):
            lists.setdefault(r["word"], []).append((s, int(r["grade"])))
    aoa = {}
    for r in read("aoa"):
        vals = {k: float(r[k]) for k in ("crowd_read_aoa", "ai_read_aoa") if r[k]}
        if vals:
            src = "+".join(k.split("_")[0] for k in vals)
            aoa[r["word"]] = (round(sum(vals.values()) / len(vals), 2), src)
    dale = {r["word"] for r in read("dale_chall")}
    # 괄호 속 파생어(form* → informal, formation)는 단계를 물려받아 오해를 부르므로 표제어만 쓴다
    kr = {r["word"]: r["kr_level"] for r in read("kr_curriculum") if r["derived"] == "0"}

    words = sorted(set(lists) | set(aoa) | dale)
    out = []
    for w in words:
        lg = statistics.median(g for _, g in lists[w]) if w in lists else None
        ag = aoa_to_grade(aoa[w][0]) if w in aoa else None
        parts = [x for x in (lg, ag) if x is not None]
        if not parts:
            # Dale-Chall에만 있는 단어(굴절형 등): 4학년 이하로만 알 수 있으므로 상한값을 쓴다
            est = float(DALE_CHALL_CAP)
        else:
            est = sum(parts) / len(parts)
        if w in dale:
            est = min(est, DALE_CHALL_CAP)
        grade = max(0, min(MAX_GRADE, round_half_up(est)))
        out.append({
            "word": w,
            "grade": grade,
            "grade_est": round(est, 2),
            "list_grade": "" if lg is None else lg,
            "aoa_grade": "" if ag is None else round(ag, 2),
            "read_aoa": "" if w not in aoa else aoa[w][0],
            "aoa_source": "" if w not in aoa else aoa[w][1],
            "dale_chall": int(w in dale),
            "lists": ";".join(f"{s}:{g}" for s, g in lists.get(w, [])),
            "kr_level": kr.get(w, ""),
        })

    path = os.path.join(BASE, "graded_words.csv")
    with open(path, "w", newline="") as f:
        wr = csv.DictWriter(f, fieldnames=list(out[0].keys()))
        wr.writeheader()
        wr.writerows(out)

    counts = {}
    for r in out:
        counts[r["grade"]] = counts.get(r["grade"], 0) + 1
    print(f"{len(out)} words → {path}")
    missing = sorted(set(kr) - set(words))
    print(f"kr_curriculum words without a US grade (not added): {len(missing)} e.g. {missing[:15]}")
    print("grade counts:", " ".join(f"G{g}:{counts[g]}" for g in sorted(counts)))
    cum = 0
    print("cumulative:", end=" ")
    for g in sorted(counts):
        cum += counts[g]
        print(f"≤G{g}:{cum}", end=" ")
    print()


if __name__ == "__main__":
    main()
