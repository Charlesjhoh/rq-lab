#!/usr/bin/env python3
"""
학년별 단어 목록 원천 자료를 (source, grade, word) 형태의 CSV로 추출한다.

원천 파일(HTML/PDF/xlsx/rda)은 저장소 밖 작업 폴더에 내려받아 두고, 그 경로를 인자로 넘긴다.
추출 결과는 data/wordlists/raw/<source>.csv 로 저장된다(저장소에 포함).

원천 자료와 내려받은 위치 (2026-11-09 기준):
  - Dolch 220 (학년 구분 포함): github.com/trinker/qdapDictionaries data/Leveled_Dolch.rda
  - Fry 1000 Instant Words:     github.com/trinker/qdapDictionaries data/Fry_1000.rda
  - 영어 이름 목록(고유명사 판별용): github.com/trinker/qdapDictionaries data/NAMES.rda
  - SpellQuiz 학년별 철자 목록 G1~G8: spellquiz.com/words/<N>th-grade-spelling-words
  - Flocabulary 학년별 어휘 목록 G1~G8: flocabulary.com/<N>th-grade-vocabulary-word-list/
  - K12Reader 학년별 철자 마스터 목록 G2~G3 (PDF): k12reader.com/spelling/...master...pdf
  - 읽기 습득연령(print AoA) 규준: osf.io/ch48r (Brysbaert 외 2025)
      "AI Generated Print AoA Estimates for Kuperman et al. (2012).xlsx"  (Kuperman 원자료 AoA 포함, 2.8만 단어)
      "Crowdsourced Print AoA Estimates for Earlier Acquired Vocabulary (Study 1).xlsx" (1.1만 단어)
  - Dale-Chall 3,000 easy words: textstat 패키지에 포함된 resources/en/easy_words.txt

필요 패키지(가상환경 권장): pyreadr pandas openpyxl pypdf textstat

사용법:
  python3 scripts/wordlists/extract_sources.py <원천파일_폴더>
    폴더 구조: <폴더>/{Leveled_Dolch,Fry_1000,NAMES}.rda
              <폴더>/aoa_kup_print_ai.xlsx, <폴더>/aoa_print_crowd_s1.xlsx
              <폴더>/web/g/sqG{1..8}.html, floG{1..8}.html, k12G{2,3}.pdf
              <폴더>/kr/kice.pdf  (한국 교육과정 기본 어휘, extract_kr_curriculum 참고)
"""
import csv
import os
import re
import sys
from html.parser import HTMLParser

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "data", "wordlists", "raw")

WORD_RE = re.compile(r"^[a-z][a-z'\-]*$")


class _Text(HTMLParser):
    BLOCK = {"p", "li", "tr", "br", "h1", "h2", "h3", "h4", "div", "td", "span", "a"}

    def __init__(self):
        super().__init__()
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "noscript"):
            self.skip += 1
        if tag in self.BLOCK:
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript"):
            self.skip -= 1
        if tag in self.BLOCK:
            self.out.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)


def html_lines(path):
    p = _Text()
    with open(path, encoding="utf-8", errors="ignore") as f:
        p.feed(f.read())
    return [ln.strip() for ln in "".join(p.out).split("\n") if ln.strip()]


def clean(w):
    w = w.strip().lower().replace("’", "'")
    return w if WORD_RE.match(w) else None


def write(name, rows, header=("source", "grade", "word")):
    os.makedirs(OUT_DIR, exist_ok=True)
    seen, uniq = set(), []
    for r in rows:
        key = (r[1], r[2]) if header[0] == "source" else tuple(r)
        if key not in seen:
            seen.add(key)
            uniq.append(r)
    with open(os.path.join(OUT_DIR, name + ".csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(header)
        w.writerows(uniq)
    print(f"{name}: {len(uniq)} rows")


def extract_dolch(src):
    import pyreadr
    df = list(pyreadr.read_r(os.path.join(src, "Leveled_Dolch.rda")).values())[0]
    level = {"pre_primer": 0, "primer": 0, "first_grade": 1, "second_grade": 2, "third_grade": 3}
    write("dolch", [("dolch", level[r.Level], clean(r.Word)) for r in df.itertuples() if clean(r.Word)])


def extract_fry(src):
    # Fry(2000)는 빈도순 100단어 묶음 10개. 학년 대응은 통상적 교수 순서를 따른다:
    # 1~100 → 1학년, 101~300 → 2학년, 301~500 → 3학년, 501~1000 → 4학년.
    # (Fry 본인은 "1~300을 1~2학년, 나머지를 3학년 이후"에 가르칠 것을 권함 — 보수적으로 잡음)
    import pyreadr
    df = list(pyreadr.read_r(os.path.join(src, "Fry_1000.rda")).values())[0]
    rows = []
    for i, w in enumerate(df.iloc[:, 0], start=1):
        g = 1 if i <= 100 else 2 if i <= 300 else 3 if i <= 500 else 4
        if clean(w):
            rows.append(("fry", g, clean(w)))
    write("fry", rows)


def extract_names(src):
    import pyreadr
    df = list(pyreadr.read_r(os.path.join(src, "NAMES.rda")).values())[0]
    write("names", [(n.lower(),) for n in df["name"]], header=("name",))


def extract_spellquiz(src):
    rows = []
    for g in range(1, 9):
        lines = html_lines(os.path.join(src, "web", "g", f"sqG{g}.html"))
        on = False
        for ln in lines:
            if ln.startswith("Spelling List"):
                on = True
                continue
            if ln.startswith("©"):
                break
            if on and ln not in ("Print",):
                w = clean(ln)
                if w:
                    rows.append(("spellquiz", g, w))
    write("spellquiz", rows)


def extract_flocabulary(src):
    # 페이지 설명: "basal reader 등 해당 학년 교재에 나오는 어려운 단어를 분석해 만든 목록" —
    # 즉 그 학년 독자에게 '도전적인' 어휘다. 목록 앞뒤에 "Get printable worksheets" 문구가
    # 두 번 나오므로, 단어를 하나라도 모은 뒤에 나오는 것을 끝으로 본다.
    rows = []
    for g in range(1, 9):
        lines = html_lines(os.path.join(src, "web", "g", f"floG{g}.html"))
        on, n = False, 0
        for ln in lines:
            if re.match(r"^\d+(st|nd|rd|th) Grade Vocabulary Word List$", ln):
                on = True
                continue
            if on and ln.startswith("Get printable"):
                if n:
                    break
                continue
            if on and len(ln.split()) == 1:
                w = clean(ln)
                if w:
                    rows.append(("flocabulary", g, w))
                    n += 1
    write("flocabulary", rows)


def extract_k12reader(src):
    import pypdf
    rows = []
    for g in (2, 3):
        path = os.path.join(src, "web", "g", f"k12G{g}.pdf")
        text = "\n".join(p.extract_text() or "" for p in pypdf.PdfReader(path).pages)
        for m in re.finditer(r"^\s*\d+\.\s*([A-Za-z'’\-]+)\s*$", text, re.M):
            w = clean(m.group(1))
            if w:
                rows.append(("k12reader", g, w))
    write("k12reader", rows)


def extract_aoa(src):
    import openpyxl
    data = {}
    wb = openpyxl.load_workbook(os.path.join(src, "aoa_kup_print_ai.xlsx"), read_only=True)
    for r in list(wb.worksheets[0].iter_rows(values_only=True))[1:]:
        w = clean(str(r[0])) if r[0] else None
        if w:
            data.setdefault(w, {})
            data[w]["kuperman_aoa"] = r[4]
            data[w]["ai_read_aoa"] = r[2]
    wb = openpyxl.load_workbook(os.path.join(src, "aoa_print_crowd_s1.xlsx"), read_only=True)
    for r in list(wb.worksheets[0].iter_rows(values_only=True))[1:]:
        w = clean(str(r[0])) if r[0] else None
        if w:
            data.setdefault(w, {})
            data[w]["crowd_read_aoa"] = r[1]
            if data[w].get("ai_read_aoa") is None:
                data[w]["ai_read_aoa"] = r[11]
    rows = []
    for w, d in sorted(data.items()):
        f = lambda k: "" if d.get(k) in (None, "") else round(float(d[k]), 2)
        rows.append((w, f("crowd_read_aoa"), f("ai_read_aoa"), f("kuperman_aoa")))
    write("aoa", rows, header=("word", "crowd_read_aoa", "ai_read_aoa", "kuperman_aoa"))


def extract_kr_curriculum(src):
    """
    2022 개정 영어과 교육과정 기본 어휘 3,000 (교육부 고시 제2022-33호 별책14 [별표 3]).
    원천: 경기도교육청 게시 KICE 「영어 어휘 검색 프로그램(KICE Word Lister)」 안내서 PDF
          https://www.goe.go.kr/resource/old/BBSMSTR_000000030136/BBS_202307111028067791.pdf
    표기: word* = 초등 권장(800), word** = 중학·고등 공통 권장(1,200), 무표 = 그 밖의 과목(1,000).
    괄호 안 파생어(예: able** (disabled))는 표제어와 같은 단계로, derived=1로 표시한다.
    미국 학년(grade)과는 다른 척도이므로 학년 산정에는 쓰지 않고 참고 컬럼으로만 쓴다.
    """
    import pypdf
    reader = pypdf.PdfReader(os.path.join(src, "kr", "kice.pdf"))
    lines = []
    for page in reader.pages[6:]:
        t = page.extract_text() or ""
        if "기본 어휘 관련 지침" in t:
            break
        for ln in t.split("\n"):
            ln = ln.strip()
            if not ln or re.match(r"^-\s*\d+\s*-$", ln) or ln == "기본 어휘 목록" or re.match(r"^[A-Z]$", ln):
                continue
            # 괄호가 다음 줄로 넘어간 경우 이어 붙인다
            if lines and lines[-1].count("(") > lines[-1].count(")"):
                lines[-1] += " " + ln
            elif ln.startswith("(") and lines:
                lines[-1] += " " + ln
            else:
                lines.append(ln)
    level = {"*": "elem", "**": "mid", "": "high"}
    rows = []
    for ln in lines:
        m = re.match(r"^(.*?)\s*(?:\((.*)\))?$", ln)
        head, derived = m.group(1), m.group(2) or ""
        variants = [v.strip() for v in head.split("/") if v.strip()]
        lvl = None
        for v in variants:
            vm = re.match(r"^([A-Za-z][A-Za-z'.\- ]*?)(\*{0,2})$", v)
            if not vm:
                continue
            lvl = level[vm.group(2)]
            w = clean(vm.group(1))
            if w:
                rows.append((w, lvl, 0))
        if lvl is None:
            continue
        for d in re.split(r"[,/]", derived):
            w = clean(d.strip().rstrip("*"))
            if w:
                rows.append((w, lvl, 1))
    # 같은 단어가 여러 번 나오면 더 이른 단계, 표제어 우선
    order = {"elem": 0, "mid": 1, "high": 2}
    best = {}
    for w, lvl, der in rows:
        if w not in best or (order[lvl], der) < (order[best[w][0]], best[w][1]):
            best[w] = (lvl, der)
    write("kr_curriculum", [(w, l, d) for w, (l, d) in sorted(best.items())],
          header=("word", "kr_level", "derived"))


def extract_dale_chall(_src):
    import textstat
    path = os.path.join(os.path.dirname(textstat.__file__), "resources", "en", "easy_words.txt")
    with open(path) as f:
        words = sorted({clean(w) for w in f if clean(w)})
    write("dale_chall", [(w,) for w in words], header=("word",))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print(__doc__)
        sys.exit(1)
    src = sys.argv[1]
    for fn in (extract_dolch, extract_fry, extract_names, extract_spellquiz,
               extract_flocabulary, extract_k12reader, extract_aoa, extract_dale_chall,
               extract_kr_curriculum):
        fn(src)
