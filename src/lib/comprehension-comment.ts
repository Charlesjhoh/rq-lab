// 이해도 코멘트의 "전체 평가" 문장은 최종 이해도 점수 구간으로 고정 생성한다.
// 예전엔 GPT가 점수와 별개로 summary를 자유롭게 써서, 이해도 20점인데
// "주요 아이디어는 이해했지만…"처럼 점수와 모순되는 코멘트가 저장됐다.
// GPT에게는 "무엇을 기억했고 무엇이 빠졌는지"(detail)만 쓰게 하고, 평가는 여기서 붙인다.
// 점수는 /api/comprehension의 핵심 사건 전달 비율 점수(20 + 80×비율, src/lib/comprehension-scoring.mjs).
export function comprehensionVerdict(score: number): string {
  if (score >= 90) return "이야기의 핵심과 주요 사건을 잘 이해했습니다.";
  if (score >= 75) return "핵심 내용과 일부 세부 내용을 이해했습니다.";
  if (score >= 60) return "핵심 내용을 부분적으로 이해했지만 주요 사건이 많이 빠졌습니다.";
  if (score >= 40) return "이해도가 낮습니다. 단편적인 내용만 기억했습니다.";
  return "이해도가 매우 낮습니다. 내용을 거의 기억하지 못했습니다.";
}

export function buildComprehensionComment(score: number, detail?: string): string {
  const verdict = comprehensionVerdict(score);
  const d = (detail ?? "").trim();
  return d ? `${verdict} ${d}` : verdict;
}
