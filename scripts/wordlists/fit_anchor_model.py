#!/usr/bin/env python3
"""
기준 도서(실제 ATOS가 알려진 책 발췌)로 AR 추정식의 계수를 맞추고, 도서 단위 교차검증 오차를 낸다.

입력: data/anchors/anchors.jsonl (저작권 자료라 커밋하지 않음, .gitignore 처리)
      한 줄에 {"title", "author", "atos", "excerpt", "source", "text"}
      한 책에서 여러 발췌를 넣어도 된다. 제목이 같으면 같은 책으로 묶는다.

모델
  A (주 모델): AR = a0 + a1·ln(문장당 단어) + a2·(95% 커버리지 학년)
  B (교차 확인): AR = b0 + b1·ln(문장당 단어) + b2·(단어당 글자 수)
      단어 목록과 무관한 독립 신호. A와 크게 어긋나는 지문을 '검토 필요'로 표시하는 데만 쓴다.
      (textstat의 Coleman-Liau를 쓰면 교차검증 오차가 0.43까지 내려가지만 외부 의존성이 생겨서,
       프로파일러 토큰 기준 단어 길이로 대신했다. 이 경우 0.54.)

가중치: 책마다 합이 1이 되게(발췌가 많은 책이 식을 끌고 가지 않도록) 가중 최소제곱.
검증:   책 하나를 통째로 빼고 나머지로 맞춘 식으로 그 책을 예측(leave-one-book-out).
        책 예측값 = 그 책 발췌 예측의 평균. 책 단위 ATOS와 비교한다.

사용법: python3 scripts/wordlists/fit_anchor_model.py
출력된 FULL 계수를 score_passages.py의 A_COEF / B_COEF에 옮긴다.
"""
import json
import math
import os
import re
import sys

import numpy as np

HERE = os.path.dirname(__file__)
sys.path.insert(0, HERE)
from lexical_profile import profile  # noqa: E402

PATH = os.path.join(HERE, "..", "..", "data", "anchors", "anchors.jsonl")


def features(text):
    p = profile(text)
    return {"lwps": math.log(max(p["wps"], 1.0)), "c95": p["cov95_cont"], "cpw": p["cpw"]}


def wls(X, y, w):
    sw = np.sqrt(w)
    return np.linalg.lstsq(X * sw[:, None], y * sw, rcond=None)[0]


def main():
    rows = [json.loads(l) for l in open(PATH) if l.strip()]
    books = [re.sub(r"\s*\(.*", "", r["title"]) for r in rows]
    y = np.array([r["atos"] for r in rows])
    feats = [features(r["text"]) for r in rows]
    cnt = {b: books.count(b) for b in books}
    w = np.array([1 / cnt[b] for b in books])
    models = {"A": ["lwps", "c95"], "B": ["lwps", "cpw"]}
    X = {m: np.array([[1] + [f[c] for c in cols] for f in feats]) for m, cols in models.items()}

    print(f"{len(set(books))} books, {len(rows)} excerpts\n")
    print(f"{'book':34} {'ATOS':>4} {'A':>5} {'B':>5} {'n':>2}")
    errs = {"A": [], "B": [], "AB": []}
    low = {"A": [], "B": [], "AB": []}
    for b in sorted(set(books), key=lambda b: y[books.index(b)]):
        tr = np.array([x != b for x in books])
        te = ~tr
        pred = {}
        for m in models:
            coef = wls(X[m][tr], y[tr], w[tr])
            pred[m] = float(np.mean(X[m][te] @ coef))
        pred["AB"] = (pred["A"] + pred["B"]) / 2
        t = y[te][0]
        for m in errs:
            errs[m].append(pred[m] - t)
            if t <= 4.2:
                low[m].append(pred[m] - t)
        print(f"{b[:34]:34} {t:4.1f} {pred['A']:5.2f} {pred['B']:5.2f} {int(te.sum()):2d}")

    print("\nleave-one-book-out")
    for m in errs:
        e, l = np.array(errs[m]), np.array(low[m])
        print(f"  {m:2}  MAE {np.abs(e).mean():.2f}  (AR<=4.2: MAE {np.abs(l).mean():.2f}, bias {l.mean():+.2f})")
    print("\nFULL coefficients (all books)")
    for m in models:
        print(f"  {m}: {np.round(wls(X[m], y, w), 3).tolist()}  # [intercept] + {models[m]}")


if __name__ == "__main__":
    main()
