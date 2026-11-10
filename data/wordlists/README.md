# data/wordlists

지문 난이도 산정용 학년별 영어 단어 목록. 근거와 규칙은 [docs/passage-leveling-theory-2026-11-09.md](../../docs/passage-leveling-theory-2026-11-09.md)에 있다.

- `graded_words.csv`: 최종 목록(28,786단어). `grade` 0 = 유치원, 1~8 = 학년, 9 = 9학년 이상.
- `raw/`: 원천별 추출본. 웹 목록 편집물이 들어 있으니 **내부 채점용으로만 쓰고 외부에 공개하거나 재배포하지 않는다.**

다시 만들기:

```bash
python3 scripts/wordlists/extract_sources.py <원천폴더>
python3 scripts/wordlists/build_graded_wordlist.py
```
