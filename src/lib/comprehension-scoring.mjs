// 이해도 채점 — "핵심 사건 체크리스트" 방식 (2026-11-30 도입)
//
// 예전 방식은 GPT가 다시 말하기 답변을 총평식으로 0~100점 매겼는데, 242건 백테스트에서
//  - 같은 핵심 사건을 담아도 짧은 답변이 15~20점 낮게 나왔고(커버리지 2/3+: 짧은 73 vs 긴 91)
//  - 한국어 음성인식 오류(심어요→씹어요, 싹→쌍)가 섞이면 같은 내용이 45~90점으로 들쭉날쭉했다.
// 프롬프트에 "감점하지 말라"는 지침만 넣으면 전체가 부풀고 무관한 답변까지 점수가 올랐다.
//
// 그래서 GPT에게는 "지문의 핵심 사건마다 전달됐는가(예/아니오)"만 판정시키고,
// 점수는 전달 비율로 코드에서 계산한다 → 길이와 무관하고 일관적이다.
// 핵심 사건 목록은 지문마다 미리 한 번 뽑아 data/passage-key-events.json에 고정한다
// (매번 새로 뽑으면 목록 자체가 흔들려 같은 답변의 점수가 달라짐).
// 목록에 없는 지문(새로 추가된 지문)은 요청 시 즉석 추출로 폴백한다.
//
// 지문 추가/수정 후: node scripts/gen-passage-key-events.mjs

import { createHash } from "node:crypto";

// 지문 본문 → 고정 키 (공백 정규화 후 sha256 앞 16자리)
export function passageKey(text) {
  return createHash("sha256")
    .update(String(text).trim().replace(/\s+/g, " "))
    .digest("hex")
    .slice(0, 16);
}

export const EXTRACT_MODEL = "gpt-4o";
export const JUDGE_MODEL = "gpt-4o";

const EXTRACT_SYSTEM = `
You prepare a grading checklist for an elementary student's oral retelling of an
English children's passage.

List the key events/ideas a good retelling should include, in story order.
- Short passages (under ~40 words): 3-4 items. Longer passages: 4-6 items.
- The first item should capture the main character/situation (the main idea).
- Each item is ONE short, concrete Korean phrase (e.g. "샘이 도서관 책을 잃어버림").
- Do not split one event into several items; do not include minor details.

Return JSON: {"events": string[]}
`;

const JUDGE_SYSTEM = `
A young Korean child read an English passage and then retold it in Korean.
The retelling was transcribed by Korean speech recognition, so expect
mis-recognized words (e.g. 심어요→씹어요, 싹→쌍, 새가→세가, 가방에→아방에),
broken sentences, fillers and repetitions. Read garbled words generously when
the intended meaning is plausible.

For EACH key event in the checklist, answer "yes", "partial" or "no":
- "yes": the retelling conveys the core of this event. Wrong or missing minor
  details (adjectives, colors, names, older vs younger sibling, exact place)
  do NOT matter.
- "partial": only part of the event is conveyed, or it is vague but still
  recognizably this event (e.g. "침대 밑을 찾았다" for "searched the whole room").
- "no": the event is not mentioned, or only generic/unrelated/contradicting
  content is given.
- Each answer must be supported by something the child actually said. Do NOT
  infer or assume events that were not mentioned, even if they would logically
  follow from what was said.
- Brevity, simple wording, grammar and fragmented phrasing never matter.

Return JSON: {"covered": ("yes" | "partial" | "no")[]} — same length and order
as the checklist.
`;

async function chatJSON(apiKey, model, system, user) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("GPT 응답 없음");
  return JSON.parse(content);
}

const MAX_EVENTS = 6;

export async function extractKeyEvents(apiKey, passage) {
  const clean = (j) =>
    Array.isArray(j.events) ? j.events.map((e) => String(e).trim()).filter(Boolean) : [];
  let events = clean(await chatJSON(apiKey, EXTRACT_MODEL, EXTRACT_SYSTEM, passage));
  if (events.length > MAX_EVENTS) {
    // 긴 지문에서 가끔 7~10개를 뽑는다 — 관련 사건을 합쳐 다시 요청
    events = clean(
      await chatJSON(
        apiKey,
        EXTRACT_MODEL,
        EXTRACT_SYSTEM,
        `${passage}\n\n(Return at most ${MAX_EVENTS} items. Merge closely related events.)`
      )
    );
  }
  if (events.length === 0 || events.length > MAX_EVENTS) throw new Error("핵심 사건 추출 실패");
  return events;
}

export async function judgeRecall(apiKey, passage, events, recall) {
  const user = `Passage:\n${passage}\n\nChecklist:\n${events
    .map((e, i) => `${i + 1}. ${e}`)
    .join("\n")}\n\nRetelling (Korean STT):\n${recall}`;
  const j = await chatJSON(apiKey, JUDGE_MODEL, JUDGE_SYSTEM, user);
  if (!Array.isArray(j.covered) || j.covered.length !== events.length) {
    throw new Error("판정 결과 형식 오류");
  }
  // yes=1, partial=0.5, no=0
  return j.covered.map((v) => (v === "yes" || v === true ? 1 : v === "partial" ? 0.5 : 0));
}

// 전달 비율 → 0~100점. covered는 사건별 0 / 0.5(부분) / 1.
// 답변이 있으면 최소 20점(무언가 말하긴 함), 전부 전달하면 100점.
// 사건 4개 지문: 0개 20 / 1개 40 / 2개 60 / 3개 80 / 4개 100 (부분 전달은 그 사이).
// 하위 로직 기준선: <50 좌절 게이트, 50~95 AR 이해도 감점 램프, >=60 레벨업 권유.
export function scoreFromCoverage(covered) {
  if (!covered.length) return 0;
  const ratio = covered.reduce((a, v) => a + Number(v), 0) / covered.length;
  return Math.round(20 + 80 * ratio);
}

// 코멘트 세부 내용 — GPT 자유 문장 대신 체크리스트에서 그대로 만든다(문장 꼬임 방지).
export function coverageDetail(events, covered) {
  const got = events.filter((_, i) => covered[i] === 1);
  const partial = events.filter((_, i) => covered[i] === 0.5);
  const missed = events.filter((_, i) => !covered[i]);
  const parts = [];
  if (got.length) parts.push(`기억한 내용: ${got.join(", ")}.`);
  if (partial.length) parts.push(`일부만 기억한 내용: ${partial.join(", ")}.`);
  if (missed.length) parts.push(`빠진 내용: ${missed.join(", ")}.`);
  return parts.join(" ");
}
