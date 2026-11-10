#!/usr/bin/env python3
"""
지문 하나의 어휘·구문 프로파일을 계산한다 (data/wordlists/graded_words.csv 기반).

산출 지표:
  n_words, n_sent, wps(문장당 단어수), cpw(단어당 글자수)
  mean_grade      : 목록에 있는 단어들의 평균 학년 (ATOS의 'average vocabulary grade level'에 해당)
  p90_grade       : 단어 학년의 90퍼센타일 (지문에서 '어려운 꼬리'가 얼마나 높은지)
  cov95_grade     : 단어의 95%가 이 학년 이하가 되는 최소 학년 (Hu & Nation 2000 '최소 이해' 기준)
  cov98_grade     : 단어의 98%가 이 학년 이하가 되는 최소 학년 ('적정 이해' 기준)
  cov95_cont/cov90_cont : 95%/90% 커버리지 학년의 연속값(학년 사이 선형 보간)
  pct_le[g]       : 학년 g 이하 단어 비율 (g=0..9)
  offlist         : 목록에 없는 단어 비율 (이름·숫자 제외 후)
  hard_words      : 학년이 높은 단어 상위 목록 (지문 수정 시 참고)
  [참고용 — 레벨 산정에는 쓰지 않음] 한국 교육과정 기본 어휘 기준
  kr_elem         : 초등 권장 어휘 비율
  kr_le_mid       : 초등+중학 권장 어휘 비율
  kr_outside      : 기본 어휘 3,000 밖 단어 목록

규칙:
  - 고유명사: 문장 첫 단어가 아닌데 대문자로 시작하거나, 영어 이름 목록에 있는 대문자 단어는 제외한다.
    (예전 Dale-Chall 시도가 이름을 '어려운 단어'로 세어 실패한 문제를 피하기 위함)
  - 숫자는 제외한다.
  - 굴절형은 원형으로 찾는다 (lemminflect가 있으면 사용, 없으면 간단한 접미사 규칙).
  - 축약형(don't, I'll)은 앞부분으로, 소유격('s)은 떼고 찾는다. 하이픈 복합어는 구성 단어 중 높은 학년.
  - 목록에 없는 단어(offlist)는 평균에서 빼고, 커버리지 계산에서는 '9학년 이상'으로 취급한다.

사용법 (모듈):  from lexical_profile import profile;  profile("Some text ...")
사용법 (CLI):   python3 scripts/wordlists/lexical_profile.py "text..."   또는  < file.txt
"""
import csv
import os
import re
import sys

BASE = os.path.join(os.path.dirname(__file__), "..", "..", "data", "wordlists")
OFFLIST_GRADE = 9

try:
    from lemminflect import getAllLemmas
except ImportError:  # 선택 의존성
    getAllLemmas = None

_GRADES = None
_NAMES = None
_KR = None


def _load():
    global _GRADES, _NAMES, _KR
    if _GRADES is None:
        with open(os.path.join(BASE, "graded_words.csv")) as f:
            rows = list(csv.DictReader(f))
        _GRADES = {r["word"]: int(r["grade"]) for r in rows}
        # 토큰 대조용이므로 교육과정에 괄호로 실린 파생·굴절형(her, an, disabled 등)까지 포함
        with open(os.path.join(BASE, "raw", "kr_curriculum.csv")) as f:
            order = {"elem": 0, "mid": 1, "high": 2}
            _KR = {}
            for r in csv.DictReader(f):
                if r["word"] not in _KR or order[r["kr_level"]] < order[_KR[r["word"]]]:
                    _KR[r["word"]] = r["kr_level"]
        with open(os.path.join(BASE, "raw", "names.csv")) as f:
            _NAMES = {r["name"] for r in csv.DictReader(f)}
    return _GRADES, _NAMES


SENT_RE = re.compile(r"[^.!?]+(?:[.!?]+[\"'”’)]*|$)")
TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z'’\-]*|\d+(?:[.,]\d+)*")
CONTRACTIONS = {"won't": "will", "can't": "can", "shan't": "shall", "ain't": "be"}
# 교육과정 목록은 대명사 격변화를 따로 싣지 않으므로 기본형으로 돌려 찾는다
PRONOUNS = {"me": "i", "my": "i", "mine": "i", "myself": "i", "us": "we", "our": "we", "ours": "we",
            "your": "you", "yours": "you", "him": "he", "his": "he", "her": "she", "hers": "she",
            "its": "it", "them": "they", "their": "they", "theirs": "they"}


def _suffix_lemmas(w):
    out = []
    for suf, rep in (("ies", "y"), ("ied", "y"), ("ier", "y"), ("iest", "y"), ("es", ""), ("s", ""),
                     ("ed", ""), ("ed", "e"), ("ing", ""), ("ing", "e"), ("er", ""), ("est", ""),
                     ("ly", ""), ("ily", "y")):
        if w.endswith(suf) and len(w) - len(suf) >= 2:
            base = w[: -len(suf)] + rep
            out.append(base)
            if len(base) >= 3 and base[-1] == base[-2]:  # stopped → stopp → stop
                out.append(base[:-1])
    return out


def _normalize(w):
    w = w.lower().replace("’", "'")
    if w in CONTRACTIONS:
        return CONTRACTIONS[w]
    if w.endswith("n't"):  # didn't → did, isn't → is
        return w[:-3]
    if "'" in w:  # I'll → i, Tom's → tom
        return w.split("'")[0]
    return w


def _resolve(w, table, rank, closed_compounds=False):
    """단어 → table에서 찾은 값 목록(하이픈 복합어는 구성 단어별). 하나라도 못 찾으면 빈 목록.
    rank: 후보가 여러 개일 때 가장 작은 값을 고르는 기준(쉬운 쪽으로 해석).
    closed_compounds: 붙여 쓴 복합어(grandmother = grand + mother)를 두 단어로 나눠 찾을지.
      한국 교육과정은 '기본 어휘끼리의 복합어는 기본 어휘로 본다'는 규정이 있어 그 경우에만 켠다."""
    _load()
    w = _normalize(w)
    if not w:
        return []
    if w in PRONOUNS and PRONOUNS[w] in table:
        return [table[PRONOUNS[w]]]
    if "-" in w and w not in table:
        parts = [_resolve(p, table, rank) for p in w.split("-") if p]
        return [p[0] for p in parts] if parts and all(parts) else []
    # 표면형과 원형 후보 중 가장 쉬운 값을 쓴다. 굴절형이 목록에 따로 있으면 AoA가 원형보다
    # 높게 잡히는 경우가 많다(flew G4 vs fly G1, looked G3 vs look G1) — 원형을 알면 읽을 수 있다.
    cands = [w]
    if getAllLemmas:
        for lem in getAllLemmas(w).values():
            cands.extend(lem)
    cands.extend(_suffix_lemmas(w))
    found = [table[c] for c in cands if c in table]
    if found:
        return [min(found, key=rank)]
    if closed_compounds:
        lo = 2 if closed_compounds == "loose" else 3
        for i in range(lo, len(w) - lo + 1):
            a, b = w[:i], w[i:]
            if a in table:
                rb = _resolve(b, table, rank)
                if rb:
                    return [table[a], rb[0]]
    return []


def word_grade(w):
    _load()
    if _normalize(w) in INTERJECTIONS:
        return 1
    # 목록에 없는 붙여 쓴 복합어(onto, throughout, treehouse)는 구성 단어 중 높은 학년으로 본다
    vals = _resolve(w, _GRADES, int, closed_compounds="loose")
    return max(vals) if vals else None


_KR_ORDER = {"elem": 0, "mid": 1, "high": 2}


def word_kr_level(w):
    """참고용: 한국 교육과정 기본 어휘 단계(elem/mid/high) 또는 None. 복합어는 가장 높은 단계."""
    _load()
    vals = _resolve(w, _KR, _KR_ORDER.get, closed_compounds=True)
    return max(vals, key=_KR_ORDER.get) if vals else None


ABBREV_RE = re.compile(r"\b(Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|Mt|vs|etc|e\.g|i\.e)\.", re.I)
ORDINAL_RE = re.compile(r"^(mid-)?\w*(teenth|tieth|hundredth|thousandth)$")


def _protect(text):
    """Mr. / Dr. 같은 약어의 마침표를 문장 끝으로 오인하지 않도록 지운다(약어는 고유명사 취급)."""
    return ABBREV_RE.sub(lambda m: m.group(1).replace(".", ""), text)


INTERJECTIONS = {"yeah", "yes", "hi", "um", "uh", "hmm", "oh", "ooh", "ah", "aha", "ha", "okay", "ok", "wow",
                 "hey", "oops", "ouch", "yay", "huh", "shh", "bye", "nope", "yep"}


def tokens_with_flags(text):
    """(token, is_proper_or_number) 목록

    고유명사 판정:
      - 문장 중간의 대문자 단어
      - 문장 첫 단어라도 ① 같은 지문 안에서 문장 중간에 대문자로 나온 적이 있거나(Dink, Nate)
        ② 이름 목록에 있거나 ③ 단어 목록에 아예 없는 대문자 단어(Connecticut)이면 고유명사로 본다.
    """
    grades, names = _load()
    text = _protect(text)
    sents = [TOKEN_RE.findall(sent) for sent in SENT_RE.findall(text)]
    mid_caps = {_normalize(t) for toks in sents for i, t in enumerate(toks)
                if i > 0 and t[0].isupper() and _normalize(t) != "i"}
    out = []
    for toks in sents:
        for i, t in enumerate(toks):
            low = _normalize(t)
            # 숫자·서수(twentieth)·한 글자 조각('s 등)은 어휘 난이도 계산에서 뺀다
            if t[0].isdigit() or ORDINAL_RE.match(low) or (len(low) == 1 and low not in ("a", "i")):
                out.append((t, True))
                continue
            proper = False
            if t[0].isupper() and low != "i":
                if i > 0:
                    proper = True
                elif (low in mid_caps or low in names or ABBREV_RE.match(t + ".")
                      or (low not in INTERJECTIONS and not _resolve(low, grades, int, closed_compounds="loose"))):
                    proper = True
            out.append((t, proper))
    return out


def _pct(sorted_vals, p):
    if not sorted_vals:
        return None
    k = (len(sorted_vals) - 1) * p
    lo = int(k)
    hi = min(lo + 1, len(sorted_vals) - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (k - lo)


def profile(text):
    toks = tokens_with_flags(text)
    sents = [s for s in SENT_RE.findall(_protect(text)) if TOKEN_RE.search(s)]
    words = [t for t, _ in toks if not t[0].isdigit()]
    n_words = len(words)
    n_sent = max(1, len(sents))
    content = [t for t, skip in toks if not skip]
    kr = [word_kr_level(t) for t in content]
    nk = len(content) or 1
    graded, offlist, hard = [], [], []
    for t in content:
        g = word_grade(t)
        if g is None:
            offlist.append(t.lower())
        else:
            graded.append(g)
            hard.append((g, t.lower()))
    all_g = sorted(graded + [OFFLIST_GRADE] * len(offlist))
    n = len(all_g) or 1

    def cov_grade(p):
        for g in range(0, OFFLIST_GRADE + 1):
            if sum(1 for x in all_g if x <= g) / n >= p:
                return g
        return OFFLIST_GRADE

    def cov_grade_cont(p):
        # 누적 비율이 p에 닿는 학년을 학년 사이에서 선형 보간한 연속값(정수 커버리지 학년의 계단 문제 완화)
        prev = 0.0
        for g in range(0, OFFLIST_GRADE + 1):
            cur = sum(1 for x in all_g if x <= g) / n
            if cur >= p:
                return g - 1 + (p - prev) / (cur - prev) if g > 0 and cur > prev else float(g)
            prev = cur
        return float(OFFLIST_GRADE)

    hard_sorted = sorted(set(hard), reverse=True)
    return {
        "n_words": n_words,
        "n_sent": n_sent,
        "wps": n_words / n_sent,
        "cpw": sum(len(w) for w in words) / max(1, n_words),
        "mean_grade": sum(graded) / len(graded) if graded else None,
        "p90_grade": _pct(all_g, 0.9),
        "cov95_grade": cov_grade(0.95),
        "cov98_grade": cov_grade(0.98),
        "cov95_cont": cov_grade_cont(0.95),
        "cov90_cont": cov_grade_cont(0.90),
        "pct_le": {g: sum(1 for x in all_g if x <= g) / n for g in range(0, OFFLIST_GRADE + 1)},
        "offlist": len(offlist) / n,
        "offlist_words": sorted(set(offlist)),
        "hard_words": [f"{w}(G{g})" for g, w in hard_sorted[:12]],
        "kr_elem": sum(1 for k in kr if k == "elem") / nk,
        "kr_le_mid": sum(1 for k in kr if k in ("elem", "mid")) / nk,
        "kr_outside": sorted({t.lower() for t, k in zip(content, kr) if k is None}),
    }


if __name__ == "__main__":
    text = " ".join(sys.argv[1:]) if len(sys.argv) > 1 else sys.stdin.read()
    p = profile(text)
    for k, v in p.items():
        if k == "pct_le":
            v = " ".join(f"≤G{g}:{x:.0%}" for g, x in v.items())
        elif isinstance(v, float):
            v = round(v, 2)
        print(f"{k:14} {v}")
