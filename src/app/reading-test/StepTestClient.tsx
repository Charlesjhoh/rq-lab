"use client";

import { useEffect, useRef, useState } from "react";
import { blobToPCM16kMono, pcmToWav } from "@/app/components/utilsAudio";
import { supabase } from "@/lib/supabase-client";
import { buildComprehensionComment } from "@/lib/comprehension-comment";
import { useSearchParams, useRouter } from "next/navigation";
import {
  BookOpen,
  Mic,
  Square,
  Play,
  RotateCcw,
  Send,
  Sparkles,
  Timer,
  Gauge,
  Target,
  Brain,
  TrendingUp,
  AlertCircle,
  CheckCircle2,
  Rocket,
} from "lucide-react";

/* ---------------- AR 계산 ----------------
 * WPM(읽기 속도)으로 산출한 "속도가 시사하는 레벨"(speedAR)을 1차 신호로 삼는다.
 * 정확도/이해도는 레벨을 가르는 스위치가 아니라, 그 속도를 얼마나 신뢰할지 정하는
 * 연속 가중치(trust)로만 쓰인다. 지문 자체의 난이도(passages.ar_min/ar_max)는 하드
 * 게이트가 아니라, trust가 낮을 때 되돌아갈 사전정보(textCenter)로만 작동한다.
 *
 * trust가 낮은 상태에서 speedAR이 textCenter보다 높으면 초과분을 trust만큼만 인정한다
 * (2026-08-09 재설계 이전의 "쉬운 지문을 빨리 읽으면 이해도와 무관하게 고득점" 버그가
 * 재발하지 않도록). speedAR이 textCenter보다 낮으면 속도를 그대로 신뢰한다.
 * 마지막으로 이해도가 낮으면 두 경우 모두 AR을 직접 감점한다(MAX_COMPREHENSION_PENALTY).
 */

// wpm↔AR 벤치마크 곡선의 앵커 포인트 (양방향 조회에 재사용)
const WPM_AR_POINTS: [number, number][] = [
  [10, 0.8],
  [20, 1.0],
  [30, 1.2],
  [40, 1.5],
  [60, 1.8],
  [80, 2.0],
  [120, 3.0],
  [150, 4.0],
  [180, 5.0],
];

// "속도만 봤을 때 시사되는 레벨" (wpm → AR) — 최종 점수의 1차 신호
function wpmIndicatedAR(wpm: number) {
  const capped = Math.min(wpm, WPM_AR_POINTS[WPM_AR_POINTS.length - 1][0]);
  if (capped <= WPM_AR_POINTS[0][0]) return WPM_AR_POINTS[0][1];

  for (let i = 0; i < WPM_AR_POINTS.length - 1; i++) {
    const [wpm0, ar0] = WPM_AR_POINTS[i];
    const [wpm1, ar1] = WPM_AR_POINTS[i + 1];
    if (capped >= wpm0 && capped <= wpm1) {
      return ar0 + ((capped - wpm0) / (wpm1 - wpm0)) * (ar1 - ar0);
    }
  }
  return WPM_AR_POINTS[WPM_AR_POINTS.length - 1][1];
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

// trust 램프 구간 — 50%에서 신뢰도 0, 95%에서 신뢰도 1 (기존 Betts 기반 좌절/독립 경계값 재사용)
const TRUST_LOW = 50;
const TRUST_HIGH = 95;
// 이해도 램프 상한은 90 — 체크리스트 채점(20 + 80×비율)은 사건 4개 지문에서 90 다음이 100이라,
// 95를 상한으로 두면 "사건 하나 부분 전달"만으로도 신뢰도·감점이 붙었다(P3, 2026-12-01).
const COMPREHENSION_TRUST_HIGH = 90;
// trust 바닥값 — 정확도/이해도 중 하나가 완전히 무너져도(trust=0) 속도 신호를 100% 무시하지는
// 않도록 최소한의 인정폭을 남겨둔다. 그렇지 않으면 "빠르고 정확하게 읽었지만 이해도만 낮은" 경우도
// 지문을 아예 못 읽은 경우와 동일하게 취급되어 지나치게 가혹한 결과가 나온다.
const MIN_TRUST = 0.25;
// 이해도 감점 최대폭(AR 절대값). 이해도 90% 이상이면 0, 50% 이하이면 최대폭을 선형으로 깎는다
// (comprehensionTrust와 같은 램프). 2026-11-30 도입 — 이전엔 이해도가 trust로만 쓰여 AR을
// "지문 레벨 쪽으로 끌어당길" 뿐 깎지는 못했고, speedAR < textCenter 구간에선 오히려
// 이해도가 낮을수록 +0.3×(1−trust) 배려분이 커져 AR이 올라가는 역전이 있었다
// (예: 이해도 0 → 2.73, 같은 조건 이해도 100 → 2.64). 그 배려분(MAX_BELOW_LIFT)은 제거.
// 2026-12-01(P3): 0.3으로 줄이는 안도 검토했으나 이해도 20~40인 기록까지 +0.2 올라가
// 저이해도 감점 취지가 무너져 0.5 유지. 대신 램프 상한을 90으로 내려(COMPREHENSION_TRUST_HIGH)
// 이해도 70~89 구간의 과한 2중 감점만 줄였다.
const MAX_COMPREHENSION_PENALTY = 0.5;
// 판정 라벨 하드 게이트(Betts 좌절 기준: 정확도 <90%, 이해도 <50%). 정확도는 아이 음성
// STT 오인식 여유분을 두고 85로 완화. AR 수치에는 영향 없고 reading_level 라벨에만 적용.
const FRUSTRATION_ACCURACY = 85;
const FRUSTRATION_COMPREHENSION = 50;
// "지문 통과" 기준. 2026-12-01 도입. Betts 독립 기준은 정확도 95%+, 이해도 90%+지만
// 아이 음성 STT 오인식 여유로 정확도는 90으로 완화(좌절 기준을 90→85로 완화한 것과 같은 취지;
// 33단어 중 2단어 오인식만으로 94%가 되어 통과를 놓치던 사례).
// 이 기준을 넘으면 (1) AR이 그 지문 하한(ar_min) 아래로 내려가지 않고 (2) 라벨이 independent.
// 이전엔 라벨도 "finalAR vs 지문 범위"로 정해져 속도가 느리면 정확도·이해도 100%여도
// 좌절이 나왔다(예: AR3.4~3.8 지문 98wpm·100/100 → AR 2.45 좌절).
const MASTERY_ACCURACY = 90;
const MASTERY_COMPREHENSION = 90;
// 지문 상한 위로 인정하는 최대폭. 30단어짜리 쉬운 지문을 전력 질주한 속도만으로
// 2~3단계 위 레벨을 추정하지 않도록 제한(예: AR1.7~2.1 지문 174wpm → 4.42).
const MAX_ABOVE_TEXT = 0.7;

type ReadingLevel = "frustration" | "instructional" | "independent";

// 결과를 낼 수 있는 최소 읽기 비율. 예전엔 계산된 finalAR 기준이라 다시 말하기·채점이 다
// 끝난 뒤에야 판정할 수 있었다. 지문 난이도 기준으로 바꿔 읽기 직후 바로 판정한다(P5).
function minCoverageFor(arMin: number, arMax: number) {
  const center = (arMin + arMax) / 2;
  return center < 2 ? 0.2 : center < 3 ? 0.3 : 0.4;
}

type ReadingAnalysis =
  | { ok: true; data: any }
  | { ok: false; status: number; error?: string };

// "AR1"~"AR4" 표기 <-> 레벨 선택 화면의 selectedLevel 값("1.0"~"4.0") 상호 변환용
const LEVEL_TO_SELECT_VALUE: Record<"AR1" | "AR2" | "AR3" | "AR4", string> = {
  AR1: "1.0",
  AR2: "2.0",
  AR3: "3.0",
  AR4: "4.0",
};

const LEVEL_OPTIONS = [
  { value: "1.0", label: "AR 1.0", desc: "입문 단계" },
  { value: "2.0", label: "AR 2.0", desc: "기초 단계" },
  { value: "3.0", label: "AR 3.0", desc: "발전 단계" },
  { value: "4.0", label: "AR 4.0", desc: "심화 단계" },
];

function calculateFinalAR(
  arMin: number,
  arMax: number,
  wpm: number,
  accuracy: number,
  comprehension: number
): { finalAR: number; level: ReadingLevel } {
  const speedAR = wpmIndicatedAR(wpm);
  const textCenter = (arMin + arMax) / 2;

  const accuracyTrust = clamp01((accuracy - TRUST_LOW) / (TRUST_HIGH - TRUST_LOW));
  const comprehensionTrust = clamp01(
    (comprehension - TRUST_LOW) / (COMPREHENSION_TRUST_HIGH - TRUST_LOW)
  );
  // 둘 다 받쳐줘야 신뢰도가 높아짐 — 하나라도 약하면 곱셈으로 확 낮아진다
  // (기존 "accuracy<90 OR comprehension<50" 하드 게이트의 정신을 연속값으로 계승).
  // 다만 곱셈이라 한쪽이 0이면 trust가 통째로 0이 되어버리는 걸 막기 위해 최소 바닥값은 둔다.
  const trust = Math.max(MIN_TRUST, accuracyTrust * comprehensionTrust);

  let baseAR: number;
  if (speedAR >= textCenter) {
    // 속도가 지문 난이도를 앞질렀을 때 — 초과분은 trust만큼만 인정
    baseAR = textCenter + (speedAR - textCenter) * trust;
  } else {
    // 속도가 지문 난이도에 못 미칠 때 — 속도를 그대로 신뢰
    baseAR = speedAR;
  }

  // 이해도 감점 — 두 분기 공통. 이해를 못 했으면 지문 레벨/속도 레벨 아래로 내려간다.
  const comprehensionPenalty = MAX_COMPREHENSION_PENALTY * (1 - comprehensionTrust);

  const mastered = accuracy >= MASTERY_ACCURACY && comprehension >= MASTERY_COMPREHENSION;
  let ar = baseAR - comprehensionPenalty;
  // 지문을 정확히 읽고 이해했다면 속도가 느려도 그 지문 레벨은 된다.
  if (mastered) ar = Math.max(ar, arMin);
  // 지문보다 훨씬 위 레벨은 이 지문 하나로 증명할 수 없다.
  ar = Math.min(ar, arMax + MAX_ABOVE_TEXT);
  const finalAR = Math.max(0.5, Math.min(5.0, ar));

  // 판정 라벨은 Betts 기준(정확도·이해도)으로만 정한다. 속도는 AR 수치에만 반영.
  // 좌절: 정확도 <85(STT 여유 반영) 또는 이해도 <50 / 독립: 정확도 90+ & 이해도 90+ / 나머지 적정.
  const collapsed =
    accuracy < FRUSTRATION_ACCURACY || comprehension < FRUSTRATION_COMPREHENSION;
  const level: ReadingLevel = collapsed
    ? "frustration"
    : mastered
    ? "independent"
    : "instructional";

  return { finalAR, level };
}

const generateParentComment = (
  wpm: number,
  accuracy: number,
  comprehensionScore: number
) => {
  if (comprehensionScore < 60)
    return "읽기 속도는 나쁘지 않지만 이해력이 부족합니다. 요약 훈련이 필요합니다.";
  if (accuracy < 75)
    return "이해는 가능하지만 발음 정확도가 낮습니다. 반복 읽기를 권장합니다.";
  if (wpm > 150 && comprehensionScore >= 80)
    return "속도와 이해가 모두 우수합니다. 상위 레벨 도서로 확장 가능합니다.";
  if (wpm < 90)
    return "정확도는 좋지만 읽기 속도가 느립니다. 짧은 문장 반복 훈련이 필요합니다.";

  return "전반적으로 안정적인 읽기 수준입니다. 현재 레벨에서 반복 읽기를 권장합니다.";
};

type Phase = "ready" | "countdown" | "reading" | "recall" | "result";
type RecallPhase = "idle" | "recording" | "recorded" | "submitting";

export default function StepTestClient({
  user,
  profileId,
}: {
  user: any;
  profileId: string;
}) {
  const searchParams = useSearchParams();
  const level = searchParams.get("level");
  const router = useRouter();

  if (!profileId) {
    console.error("profileId 없음 → 잘못된 접근");
    router.replace("/");
    return null;
  }

  const [feedback, setFeedback] = useState({
    understood: "",
    helpful: "",
    paid: "",
    comment: "",
  });
  const [resultId, setResultId] = useState<string | null>(null);

  const [phase, setPhase] = useState<Phase>("ready");
  const [recallPhase, setRecallPhase] = useState<RecallPhase>("idle");
  const [countdown, setCountdown] = useState(7);

  const [passage, setPassage] = useState<any>(null);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [recallBlob, setRecallBlob] = useState<Blob | null>(null);
  const [finalResult, setFinalResult] = useState<any>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recallRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recallChunksRef = useRef<Blob[]>([]);
  const readingStartRef = useRef<number | null>(null);
  const readingDurationSecRef = useRef<number | null>(null);
  // 읽기 녹음이 끝나자마자 시작한 /api/pronun 분석. 다시 말하기 전에 커버리지를 확인하고(P5),
  // 최종 제출 때 같은 결과를 재사용한다(중복 호출 없음).
  const readingAnalysisRef = useRef<Promise<ReadingAnalysis> | null>(null);
  const [readingCheck, setReadingCheck] = useState<"checking" | "ok">("ok");
  const [selectedLevel, setSelectedLevel] = useState<string | null>(null);
  const [lastPassageId, setLastPassageId] = useState<number | null>(null);
  const [passageReloadKey, setPassageReloadKey] = useState(0);
  // null = 아직 확인 전, 이 값이 나오기 전까지는 막힌 걸로 단정하지 않는다(최종 관문은
  // 어차피 /api/pronun 쪽 서버 체크). 레벨/지문을 고르기도 전, 화면 진입 시점에 미리
  // 확인해서 다 읽고 녹음까지 마친 뒤에야 "오늘 다 썼습니다"라고 뜨는 걸 막는다.
  const [eligibility, setEligibility] = useState<{ allowed: boolean; reason?: string } | null>(null);

  useEffect(() => {
    if (!level) return;
    if (level === "ar2") setSelectedLevel("2.0");
    else if (level === "ar3") setSelectedLevel("3.0");
    else if (level === "ar4") setSelectedLevel("4.0");
  }, [level]);

  useEffect(() => {
    // ready 화면에 들어올 때마다 다시 확인한다. 마운트 시 1회만 체크하면, 결과 화면의
    // "OO 테스트 하기" 버튼으로 페이지 새로고침 없이 연달아 재도전할 때 맨 처음(아직 0회)
    // 체크한 값이 계속 남아있어서 — 이미 오늘 3회를 다 채운 뒤에도 계속 통과돼버렸다.
    if (phase !== "ready") return;

    // 재확인이 끝나기 전까지는 이전(예: 레벨업 재도전 전, 아직 한도 안 찼을 때) 값이 그대로
    // 남아있으면 그 값을 믿고 바로 시작 버튼을 눌러버릴 수 있다 — 새로 확인하는 동안은
    // 반드시 null(확인 중) 상태로 되돌려 시작을 막는다.
    setEligibility(null);
    let active = true;

    const runCheck = async (accessToken: string) => {
      try {
        const res = await fetch("/api/reading-test/check-eligibility", {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const result = await res.json();
        if (active) setEligibility(result);
      } catch {
        // 확인 자체가 실패해도 진행은 막지 않는다 — 실제 제출 시점의 서버 체크가 최종 관문
        if (active) setEligibility({ allowed: true });
      }
    };

    // getSession()을 컴포넌트 마운트 시점에 한 번만 부르면, 페이지를 직접 새로고침했을 때
    // Supabase 클라이언트가 로컬스토리지에서 세션을 아직 복원하기 전이라 토큰이 비어있는
    // 경우가 있었다(그러면 그냥 조용히 통과되어 버림). onAuthStateChange로 세션이 실제로
    // 준비되는 시점을 놓치지 않고 잡는다.
    supabase.auth.getSession().then(({ data }) => {
      if (data.session?.access_token) runCheck(data.session.access_token);
    });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.access_token) runCheck(session.access_token);
    });

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, [phase]);

  useEffect(() => {
    const loadPassage = async () => {
      if (!selectedLevel || !user?.id) return;
      const lvl = parseFloat(selectedLevel);

      // [DEV 전용] ?dbgPassage=<id> 로 특정 지문 고정 (감지 로직 반복 테스트용)
      const dbgId = searchParams.get("dbgPassage");
      if (process.env.NODE_ENV === "development" && dbgId) {
        // id 컬럼 타입(int/uuid)을 모르므로 raw 문자열로 조회 — PostgREST가 알아서 캐스팅
        const { data: forced, error: forcedErr } = await supabase
          .from("passages")
          .select("*")
          .eq("id", dbgId)
          .maybeSingle();
        console.log("[dbgPassage]", dbgId, "→", forced?.id ?? "NOT FOUND", forcedErr ?? "");
        if (forced) {
          setPassage(forced);
          setLastPassageId(forced.id);
          return;
        }
      }

      // 1. 유저가 이미 풀어본 지문(passage) 이력 — 지문(content)별 "가장 최근에 푼 시각"까지
      // 확보한다. 다 풀어본 뒤 매번 전체에서 순수 무작위로 재추첨하면 후보 수가 적을 때 같은
      // 지문이 연달아 몰리기 쉬웠다 — 고갈 후에는 가장 오래전에 푼 지문부터 순환하도록 한다.
      const { data: userHistory } = await supabase
        .from("reading_results")
        .select("reference_text, created_at")
        .eq("user_id", user.id)
        .order("created_at", { ascending: true });

      const lastReadAt = new Map<string, string>();
      (userHistory || []).forEach((h) => {
        if (h.reference_text) lastReadAt.set(h.reference_text, h.created_at);
      });

      // 2. 해당 레벨 근방과 난이도 밴드가 겹치는 지문 조회.
      // 지문마다 [ar_min, ar_max]가 0.4 폭으로 촘촘히(0.1 간격) 깔려 있어서, 선택 레벨
      // 정확히 그 점을 관통하는 지문만 보면(예전 조건) 같은 레벨로 등록된 지문 대부분이
      // 후보에서 빠지고 몇 개만 남아 반복 노출되는 문제가 있었다. 범위를 넓혀 겹치는
      // 지문 전체를 후보로 삼되, 비대칭으로 둔다: 위쪽(선택 레벨보다 어려운 지문)은
      // +0.3까지만 허용해 "1.0을 선택했는데 체감 2.0 지문이 나오는" 문제를 줄이고,
      // 아래쪽(더 쉬운 지문)은 -0.4까지만 허용한다. 한때 -0.7까지 넓혔었는데, 실측해보니
      // 2.0/3.0/4.0 선택 시 후보의 상당수(2.0은 절반)가 실제로는 그보다 한참 쉬운(center가
      // 선택 레벨보다 0.6 이상 낮은) 지문이라 "2.0을 선택했는데 체감 1.0 지문이 나오는" 반대
      // 방향 문제를 낳았다. -0.4로 좁히면 전 레벨에서 그런 사례가 0건이 된다(후보 수는 다소
      // 줄지만 반복 회피 로직이 돌아갈 만큼은 남음).
      const UPPER_RANGE = 0.3;
      const LOWER_RANGE = 0.4;
      // 레벨별 허용 단어 수: 낮은 레벨에 긴 지문, 높은 레벨에 짧은 지문이 나오지 않게 한다.
      // 난이도 라벨(ar_min/ar_max)과 길이는 별개 축이라 출제 시점에 둘 다 건다.
      // 근거·범위: docs/passage-leveling-theory-2026-11-09.md 7.2, 7.6 (scripts/wordlists/score_passages.py와 같은 값)
      const LENGTH_BANDS: Record<number, [number, number]> = {
        1: [20, 40],
        2: [60, 100],
        3: [90, 140],
        4: [110, 170],
      };
      const band = LENGTH_BANDS[Math.round(lvl)];
      let query = supabase
        .from("passages")
        .select("*")
        .gte("ar_max", lvl - LOWER_RANGE)
        .lte("ar_min", lvl + UPPER_RANGE);
      if (band) query = query.gte("word_count", band[0]).lte("word_count", band[1]);
      let { data: allPassages } = await query;
      // 안전장치: 길이 조건으로 후보가 0개가 되면 빈 화면 대신 길이 조건 없이 다시 조회
      if (band && (!allPassages || allPassages.length === 0)) {
        ({ data: allPassages } = await supabase
          .from("passages")
          .select("*")
          .gte("ar_max", lvl - LOWER_RANGE)
          .lte("ar_min", lvl + UPPER_RANGE));
      }

      if (allPassages && allPassages.length > 0) {
        // 3. 이미 풀어본 지문(content 기준)을 제외한 신규 지문만 우선 후보로
        let candidates = allPassages.filter((p) => !lastReadAt.has(p.content));

        // 4. 안 풀어본 지문이 없으면(지문 고갈) 가장 오래전에 푼 지문(들)부터 재활용
        if (candidates.length === 0) {
          const sorted = [...allPassages].sort((a, b) =>
            (lastReadAt.get(a.content) || "").localeCompare(lastReadAt.get(b.content) || "")
          );
          const oldest = lastReadAt.get(sorted[0].content) || "";
          candidates = sorted.filter((p) => (lastReadAt.get(p.content) || "") === oldest);
        }

        // 5. 후보가 여럿이면 바로 직전에 낸 지문과 연달아 겹치지 않게 제외
        if (candidates.length > 1 && lastPassageId) {
          const withoutLast = candidates.filter((p) => p.id !== lastPassageId);
          if (withoutLast.length > 0) candidates = withoutLast;
        }

        // 6. 최종 후보 중 1개 랜덤 추출
        const random = candidates[Math.floor(Math.random() * candidates.length)];
        setPassage(random);
        setLastPassageId(random.id);
      }
    };

    loadPassage();
  }, [selectedLevel, user?.id, passageReloadKey]);

  /* ---------------- 카운트다운 ---------------- */
  useEffect(() => {
    if (phase !== "countdown") return;
    if (countdown === 0) {
      startReadingRecording();
      return;
    }
    const timer = setTimeout(() => setCountdown((p) => p - 1), 1000);
    return () => clearTimeout(timer);
  }, [phase, countdown]);

  /* ---------------- 읽기 분석 (/api/pronun) ---------------- */
  const requestReadingAnalysis = async (blob: Blob, refText: string): Promise<ReadingAnalysis> => {
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const session = sessionData.session;
      const pcmBytes = await blobToPCM16kMono(blob);
      const formData = new FormData();
      formData.append("audio", new Blob([new Uint8Array(pcmBytes)]));
      formData.append("text", refText);
      if (session?.user) formData.append("user_id", session.user.id);

      const res = await fetch("/api/pronun", {
        method: "POST",
        headers: session?.access_token
          ? { Authorization: `Bearer ${session.access_token}` }
          : undefined,
        body: formData,
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        return { ok: false, status: res.status, error: errData.error };
      }
      return { ok: true, data: await res.json() };
    } catch (e) {
      console.error("발음 분석 요청 실패:", e);
      return { ok: false, status: 0 };
    }
  };

  const handleReadingAnalysisError = (a: { status: number; error?: string }) => {
    readingAnalysisRef.current = null;
    setReadingCheck("ok");
    setRecallPhase("idle");
    if (a.status === 403) {
      // 사전 체크(ready 화면 진입 시)를 통과한 뒤 자정을 넘겼거나 다른 탭에서 테스트를
      // 더 본 경우의 마지막 안전장치 — ready 화면의 차단 패널로 돌려보낸다.
      setEligibility({ allowed: false, reason: a.error });
    } else {
      alert(a.error || "발음 분석 실패");
    }
    setPhase("ready");
  };

  // 읽기 시간: 녹음 시작~정지(wall-clock)에서 첫 발화 전 무음과 마지막 단어 뒤 무음을 뺀다.
  // wall-clock을 못 구했을 때의 서버 값(발화 구간 합)은 이미 무음이 빠져 있어 그대로 쓴다.
  const getReadingDurationSec = (d: any) => {
    const wall = readingDurationSecRef.current;
    if (wall == null) return Math.max(1, d.durationSec ?? 1);
    return Math.max(1, wall - (d.leadingSilenceSec ?? 0) - (d.trailingSilenceSec ?? 0));
  };

  const passageRange = () => {
    const fallbackCenter = selectedLevel ? parseFloat(selectedLevel) : 1.0;
    return {
      arMin: passage?.ar_min ?? fallbackCenter - 0.5,
      arMax: passage?.ar_max ?? fallbackCenter + 0.5,
    };
  };

  // 읽기 직후 분석을 시작하고, 커버리지가 모자라면 다시 말하기 전에 돌려보낸다(P5).
  // 예전엔 다시 말하기 녹음 + GPT 채점까지 다 끝난 뒤에야 "읽기가 충분하지 않음"이 떠서
  // 아이가 두 단계를 모두 다시 해야 했다.
  const startReadingCheck = (blob: Blob) => {
    if (!passage?.content) return;
    const refText: string = passage.content;
    const p = requestReadingAnalysis(blob, refText);
    readingAnalysisRef.current = p;
    setReadingCheck("checking");
    p.then((a) => {
      if (readingAnalysisRef.current !== p) return; // 그 사이 새 테스트 시작됨
      if (!a.ok) {
        handleReadingAnalysisError(a);
        return;
      }
      const total = refText.trim().split(/\s+/).length;
      const correct =
        typeof a.data.correctWordCount === "number"
          ? a.data.correctWordCount
          : total - (a.data.wrongWords?.length ?? 0);
      const { arMin, arMax } = passageRange();
      if (Math.min(1, correct / total) < minCoverageFor(arMin, arMax)) {
        readingAnalysisRef.current = null;
        setReadingCheck("ok");
        alert("읽기가 충분하지 않아 결과를 계산할 수 없습니다. 지문을 다시 읽어 주세요.");
        setPhase("ready");
        return;
      }
      setReadingCheck("ok");
    });
  };

  /* ---------------- 읽기 녹음 ---------------- */
  const startReadingRecording = async () => {
    readingAnalysisRef.current = null;
    setPhase("reading");

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const recorder = new MediaRecorder(stream);
    audioChunksRef.current = [];

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      const chunks = audioChunksRef.current;
      if (chunks.length === 0) {
        alert("읽기 녹음 실패");
        return;
      }
      readingDurationSecRef.current = readingStartRef.current
        ? Math.max(1, (Date.now() - readingStartRef.current) / 1000)
        : null;
      const blob = new Blob(chunks, { type: "audio/webm" });
      setAudioBlob(blob);
      stream.getTracks().forEach((t) => t.stop());
      startReadingCheck(blob);
      setPhase("recall");
    };

    recorder.start(100);
    mediaRecorderRef.current = recorder;
    readingStartRef.current = Date.now();

    setTimeout(() => {
      if (mediaRecorderRef.current?.state === "recording") {
        mediaRecorderRef.current.stop();
      }
    }, 60000);
  };

  /* ---------------- 재진술 녹음 ---------------- */
  const startRecallRecording = async () => {
    setRecallPhase("recording");

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const recorder = new MediaRecorder(stream);
    recallChunksRef.current = [];

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) recallChunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      const chunks = recallChunksRef.current;
      if (chunks.length === 0) {
        alert("설명 녹음 실패");
        return;
      }
      const blob = new Blob(chunks, { type: "audio/webm" });
      setRecallBlob(blob);
      stream.getTracks().forEach((t) => t.stop());
      setRecallPhase("recorded");
    };

    recorder.start();
    recallRecorderRef.current = recorder;

    setTimeout(() => {
      if (recallRecorderRef.current?.state === "recording") {
        recallRecorderRef.current.stop();
      }
    }, 60000);
  };

  const submitRecall = async (blob?: Blob) => {
    const finalBlob = blob || recallBlob;
    if (!finalBlob) {
      alert("녹음을 먼저 완료해주세요");
      return;
    }

    setRecallPhase("submitting");
    await runAssessment(finalBlob, audioBlob);
  };

  /* ---------------- 평가 실행 ---------------- */
  const runAssessment = async (
    recallBlobParam: Blob,
    audioBlobParam: Blob | null
  ) => {
    if (!passage || !passage.content) {
      alert("지문이 없습니다");
      return;
    }

    if (!audioBlobParam || !recallBlobParam) {
      alert("녹음 파일이 없습니다");
      return;
    }

    const { data: sessionData } = await supabase.auth.getSession();
    const currentUser = sessionData.session?.user;

    if (!currentUser) {
      router.push("/login");
      return;
    }

    const refText = passage.content;
    const originalWords = refText.trim().split(/\s+/);
    const originalWordCount = originalWords.length;

    // ---------------- 발음 평가 결과 ----------------
    // 읽기 녹음이 끝나자마자 시작해 둔 분석(P5)을 재사용한다. 없으면(예외 경로) 지금 요청.
    const analysis = await (readingAnalysisRef.current ?? requestReadingAnalysis(audioBlobParam, refText));
    if (!analysis.ok) {
      handleReadingAnalysisError(analysis);
      return;
    }
    const pronunData = analysis.data;
    // 서버 durationSec은 Azure가 인식한 발화 구간 길이만 합산해서, 단어 사이 의도적인
    // 정적/쉬는 시간이 통째로 빠져 WPM이 부풀려진다. 녹음 시작~종료 실제 경과 시간(클라이언트
    // wall-clock)을 우선 쓰고, 어떤 이유로든 못 구했을 때만 서버 값으로 대체한다.
    // 다만 "카운트다운이 끝나고 녹음은 시작됐는데 아이가 첫 단어를 말하기 전까지의 무음"은
    // 읽기 속도와 무관하므로, 서버가 Azure의 첫 인식 결과 offset으로 계산해 준 leadingSilenceSec
    // 만큼만 wall-clock에서 덜어낸다(중간 쉬는 시간은 여전히 그대로 반영됨).
    // 마지막 단어 뒤 "정지" 버튼을 누르기까지의 무음(trailingSilenceSec)도 같은 이유로 뺀다 —
    // 30단어 지문은 13초 남짓이라 1~2초 지연만으로 WPM이 10% 넘게 깎였다(P4, 2026-12-01).
    const durationSec = getReadingDurationSec(pronunData);
    const recognizedText = pronunData.recognizedText || "";
    // wrongWords는 못다 읽은 뒷부분까지 포함된 전체 목록 — 점수(WPM/커버리지/정확도) 계산에는
    // 이 값을 그대로 써야 안 읽은 만큼 정확히 감점된다. missedWords는 "실제로 시도했지만 놓친
    // 단어"만 담긴 화면 표시용 목록 — 안 읽은 뒷부분이 통째로 "놓친 단어"로 뜨는 문제 방지.
    const wrongWords = pronunData.wrongWords || [];
    const missedWords = pronunData.missedWords || [];
    const badPronunciations = pronunData.badPronunciations || [];
    // ASR은 -ed/-s 어미를 빼먹어도 원문 단어로 인식해 "놓친 단어"로는 안 잡힌다.
    // 서버가 음소 점수로 따로 판정해 준 어미 누락 단어 목록.
    const endingDrops = pronunData.endingDrops || [];
    // 원문과 다른 단어로 바꿔 읽은 것: [{ from, to }]
    const substitutions = pronunData.substitutions || [];
    // 원문에 없는데 끼워 읽은 단어(2차 패스 전용): [{ word, before }]
    const insertions = pronunData.insertions || [];

    // 실제 일치 단어 수(원문 토큰 기준) 기반 WPM/커버리지/정확도.
    // wrongWords.length로 빼면 안 된다 — 서버가 화면 표시용으로 중복 제거한 "단어 종류" 목록이라,
    // 반복 단어(her, the 등)를 여러 번 놓쳐도 1개로만 잡혀 정답 수가 크게 부풀려진다
    // (2026-11-27: 실제 7단어만 인식됐는데 39단어로 계산돼 WPM 103/정확도 41%로 나왔던 버그).
    // 구버전 서버 응답 대비 폴백만 남긴다.
    const correctWordCount = Math.min(
      originalWordCount,
      Math.max(
        0,
        typeof pronunData.correctWordCount === "number"
          ? pronunData.correctWordCount
          : originalWordCount - wrongWords.length
      )
    );
    const wpm = Math.min(250, Math.round((correctWordCount / durationSec) * 60));
    const readingCoverage = Math.min(1, correctWordCount / originalWordCount);

    // 읽기 정확도 = 원문 토큰 대비 정확히 읽은 비율. 서버 값과 동일한 기준이므로 그대로 쓴다
    // (예전엔 부풀려진 클라이언트 값과 max()를 취해 서버의 올바른 값이 버려졌다).
    const accuracy = Math.max(
      0,
      Math.min(100, Math.round((correctWordCount / originalWordCount) * 100))
    );

    const pronunciationAccuracy = Math.round(
      pronunData.pronunciationAccuracy || accuracy
    );

    // ---------------- 이해도 평가 API 호출 ----------------
    let recallPCM;
    try {
      recallPCM = await blobToPCM16kMono(recallBlobParam);
    } catch (e) {
      alert("음성 변환 실패");
      return;
    }

    const recallForm = new FormData();
    recallForm.append("audio", new Blob([new Uint8Array(recallPCM)]));
    recallForm.append("text", refText);
    recallForm.append("user_id", currentUser.id);
    recallForm.append("wpm", String(wpm));
    recallForm.append("accuracy", String(accuracy));

    const compRes = await fetch("/api/comprehension", {
      method: "POST",
      body: recallForm,
    });

    let compData;
    if (compRes.ok) {
      const text = await compRes.text();
      try {
        compData = JSON.parse(text);
      } catch (e) {
        compData = { score: 0, summary: "분석 결과를 불러오지 못했습니다.", failed: true };
      }
    } else {
      compData = { score: 0, summary: "이해도 분석에 실패했습니다.", failed: true };
    }

    const baseScore = compData.score || 0;
    const recallText = compData.recallText || "";

    // 🔥 [보정 3]: String.filter() 타입 에러 수정 및 안정적 이해도 점수 산출
    const recallWords = recallText.trim().split(/\s+/).filter(Boolean);
    const recallWordCount = recallWords.length;

    let finalScore = baseScore;
    const noRecall = recallWordCount < 3 && recallText.length < 5;

    // 녹음이 미진행된 경우만 0점. (예전엔 4단어 이하면 max(점수×0.8, 50)으로 보정했는데,
    // 짧은 지문을 짧게 정확히 말한 답변은 20% 깎고 엉뚱한 답변은 50점을 보장하는 역효과라 제거.
    // 이해도 채점 자체가 핵심 사건 전달 비율 기반이라 길이 보정이 필요 없다.)
    if (noRecall) {
      finalScore = 0;
    }

    if (isNaN(finalScore)) {
      finalScore = baseScore || 70;
    }

    const comprehensionScore = Math.min(100, Math.round(finalScore));

    // 코멘트의 전체 평가 문장은 위에서 보정까지 끝난 "최종" 점수 구간으로 붙인다
    // (서버 점수 기준이면 짧은 답변 보정 등으로 화면 점수와 어긋날 수 있음).
    // 분석 자체가 실패했으면 실패 메시지를 그대로 보여준다.
    const aiComment = compData.failed
      ? compData.summary
      : noRecall
      ? "다시 말하기 내용이 인식되지 않아 이해도를 평가하지 못했습니다."
      : buildComprehensionComment(comprehensionScore, compData.summary);

    // ---------------- AR 및 최종 지표 계산 ----------------
    // 지문 자체의 난이도(ar_min/ar_max)가 없는 예외 케이스 방어: 선택한 목표 레벨 ±0.5로 대체
    const fallbackCenter = selectedLevel ? parseFloat(selectedLevel) : 1.0;
    const arMin = passage.ar_min ?? fallbackCenter - 0.5;
    const arMax = passage.ar_max ?? fallbackCenter + 0.5;

    const { finalAR, level: readingLevel } = calculateFinalAR(arMin, arMax, wpm, accuracy, comprehensionScore);

    // 커버리지 게이트는 읽기 직후(다시 말하기 전)에 이미 확인한다(P5). 여기는 안전장치.
    if (readingCoverage < minCoverageFor(arMin, arMax)) {
      alert("읽기가 충분하지 않아 결과를 계산할 수 없습니다.");
      setPhase("ready");
      return;
    }

    const safeWpm = isNaN(wpm) ? 0 : wpm;
    const safeAccuracy = isNaN(accuracy) ? 0 : accuracy;

    // currentLevel은 승급/강등 버튼을 눌러야만 갱신되고 레벨 선택 화면에서 직접 고른
    // selectedLevel과는 따로 놀아서(예: 처음부터 AR3을 선택해도 currentLevel은 AR1인 채로
    // 남음) 실제로 이번에 테스트한 레벨은 selectedLevel에서 바로 구한다.
    const testedLevel: "AR1" | "AR2" | "AR3" | "AR4" =
      selectedLevel === "4.0"
        ? "AR4"
        : selectedLevel === "3.0"
        ? "AR3"
        : selectedLevel === "2.0"
        ? "AR2"
        : "AR1";

    // ---------------- DB 저장 ----------------
    const { data: profile } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", currentUser.id)
      .maybeSingle();

    const { data: insertedResult } = await supabase
      .from("reading_results")
      .insert([
        {
          user_id: currentUser.id,
          profile_id: profileId,
          student_id: profile?.student_id,
          wpm: safeWpm,
          accuracy: safeAccuracy,
          pronunciation_accuracy: pronunciationAccuracy,
          comprehension: comprehensionScore,
          final_ar: finalAR,
          reading_level: readingLevel,
          tested_level: testedLevel,
          duration_sec: durationSec,
          spoken_words: correctWordCount,
          total_words: originalWordCount,
          coverage: readingCoverage,
          recognized_text: recognizedText,
          reference_text: refText,
          bad_pronunciations: badPronunciations,
          wrong_words: missedWords,
          ai_score: compData.score ?? 0,
          ai_comment: aiComment || "분석 결과 없음",
          recall_text: recallText,
        },
      ])
      .select()
      .single();

    // 보유 패키지 크레딧이 있으면 자동으로 프리미엄 리포트 잠금 해제 (없으면 조용히 스킵)
    if (insertedResult?.id && sessionData.session?.access_token) {
      fetch("/api/credits/consume", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionData.session.access_token}`,
        },
        body: JSON.stringify({ resultId: insertedResult.id }),
      }).catch((err) => console.error("크레딧 자동 소진 실패:", err));
    }

    // 승급 권유 문턱은 60 — 재테스트 유도가 참여도/마케팅 관점에서 유리하므로 다소
    // 낮춰서 "독립" 판정이 나면 웬만하면 상위 레벨 테스트를 권한다.
    const confidentlyIndependent = readingLevel === "independent" && comprehensionScore >= 60;
    let levelUp: "AR2" | "AR3" | "AR4" | null = null;
    if (confidentlyIndependent) {
      if (testedLevel === "AR1") levelUp = "AR2";
      else if (testedLevel === "AR2") levelUp = "AR3";
      else if (testedLevel === "AR3") levelUp = "AR4";
    }

    // 좌절(frustration) 판정 시 한 단계 낮은 레벨을 권장 (AR1은 최저 단계라 내려갈 곳이 없음).
    // 단, 그 아래 레벨을 예전에 이미 "독립" 판정으로 통과한 적이 있다면 다시 내려가라고
    // 권하지 않는다 — 이미 검증된 레벨로 되돌리는 건 퇴행처럼 느껴지고 도움이 안 된다는
    // 피드백에 따른 것. 이 경우 levelDown을 비워두면 아래쪽 "같은 레벨로 다시 도전하기"
    // 문구가 대신 뜬다.
    const oneLevelBelow: Record<"AR2" | "AR3" | "AR4", "AR1" | "AR2" | "AR3"> = {
      AR2: "AR1",
      AR3: "AR2",
      AR4: "AR3",
    };
    let levelDown: "AR1" | "AR2" | "AR3" | null = null;
    if (readingLevel === "frustration" && testedLevel !== "AR1") {
      const belowLevel = oneLevelBelow[testedLevel as "AR2" | "AR3" | "AR4"];
      const { data: priorPass } = await supabase
        .from("reading_results")
        .select("id")
        .eq("user_id", currentUser.id)
        .eq("tested_level", belowLevel)
        .eq("reading_level", "independent")
        .limit(1)
        .maybeSingle();

      if (!priorPass) {
        levelDown = belowLevel;
      }
    }

    setRecallPhase("idle");
    setFinalResult({
      final_ar: finalAR,
      reading_level: readingLevel,
      levelDown,
      wpm: safeWpm,
      accuracy: safeAccuracy,
      pronunciationAccuracy,
      comprehensionScore,
      durationSec,
      spokenWordCount: correctWordCount,
      originalWordCount,
      readingCoverage,
      ai_comment: aiComment,
      wrong_words: missedWords,
      badPronunciations: badPronunciations,
      endingDrops: endingDrops,
      substitutions: substitutions,
      insertions: insertions,
      plainRecognizedText: pronunData.plainRecognizedText || "",
      levelUp,
    });

    setPhase("result");
  };

  /* ---------------- UI ---------------- */
  return (
    <div className="min-h-screen w-full bg-slate-50 px-4 py-10 sm:py-14">
      <div className="mx-auto w-full max-w-3xl">
        {/* READY */}
        {phase === "ready" && eligibility === null && (
          <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-col items-center gap-3 bg-gradient-to-br from-slate-900 to-slate-800 px-6 py-16 text-center sm:px-10">
              <Sparkles className="h-6 w-6 animate-pulse text-indigo-300" aria-hidden={true} />
              <p className="text-sm text-slate-300">응시 가능 여부 확인 중...</p>
            </div>
          </div>
        )}

        {phase === "ready" && eligibility && !eligibility.allowed && (
          <div className="overflow-hidden rounded-3xl border border-orange-200 bg-white shadow-sm">
            <div className="bg-gradient-to-br from-orange-600 to-orange-500 px-6 py-8 sm:px-10 sm:py-10">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-widest text-orange-100">
                <AlertCircle className="h-4 w-4" aria-hidden={true} />
                Reading Assessment
              </div>
              <h2 className="mt-3 text-2xl font-semibold text-white sm:text-3xl text-balance">
                지금은 테스트를 시작할 수 없어요
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-orange-50">{eligibility.reason}</p>
            </div>
          </div>
        )}

        {phase === "ready" && eligibility && eligibility.allowed && (
          <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
            <div className="bg-gradient-to-br from-slate-900 to-slate-800 px-6 py-8 sm:px-10 sm:py-10">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-widest text-indigo-300">
                <BookOpen className="h-4 w-4" aria-hidden={true} />
                Reading Assessment
              </div>
              <h2 className="mt-3 text-2xl font-semibold text-white sm:text-3xl text-balance">
                레벨을 선택하세요
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-slate-300">
                아이의 현재 읽기 수준에 맞는 AR 레벨을 골라 테스트를 시작합니다.
              </p>
            </div>

            <div className="px-6 py-8 sm:px-10">
              <div className={`grid gap-3 ${selectedLevel ? "" : "sm:grid-cols-4"}`}>
                {LEVEL_OPTIONS.filter((opt) => !selectedLevel || opt.value === selectedLevel).map((opt) => {
                  const active = selectedLevel === opt.value;
                  return (
                    <label
                      key={opt.value}
                      className={`flex cursor-pointer flex-col rounded-2xl border p-4 transition-all ${
                        active
                          ? "border-indigo-500 bg-indigo-50 ring-2 ring-indigo-500/20"
                          : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50"
                      }`}
                    >
                      <input
                        type="radio"
                        name="level"
                        value={opt.value}
                        checked={active}
                        onChange={(e) => {
                          setPassage(null);
                          setSelectedLevel(e.target.value);
                        }}
                        className="sr-only"
                      />
                      <span
                        className={`text-lg font-semibold ${
                          active ? "text-indigo-700" : "text-slate-900"
                        }`}
                      >
                        {opt.label}
                      </span>
                      <span className="mt-1 text-sm text-slate-500">{opt.desc}</span>
                    </label>
                  );
                })}
              </div>

              {selectedLevel && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedLevel(null);
                    setPassage(null);
                  }}
                  className="mt-3 text-sm font-medium text-slate-400 underline-offset-2 transition-colors hover:text-slate-600 hover:underline"
                >
                  다른 레벨 선택하기
                </button>
              )}

              {selectedLevel && !passage && (
                <p className="mt-5 flex items-center gap-2 text-sm text-slate-500">
                  <Sparkles className="h-4 w-4 animate-pulse text-indigo-500" aria-hidden={true} />
                  지문 불러오는 중...
                </p>
              )}

              <button
                onClick={() => {
                  if (!selectedLevel) {
                    alert("레벨을 선택하세요");
                    return;
                  }
                  if (!passage) {
                    alert("지문을 불러오는 중입니다");
                    return;
                  }
                  // 화면 진입 시점에 이미 확인해둔 값. 그 사이 다른 탭에서 테스트를 더
                  // 봤거나 자정을 넘긴 경우를 대비한 마지막 안전장치 — 최종 관문은
                  // 어차피 /api/pronun 쪽 서버 체크.
                  if (eligibility && !eligibility.allowed) {
                    alert(eligibility.reason || "지금은 테스트를 진행할 수 없습니다.");
                    return;
                  }
                  setPhase("countdown");
                }}
                className="mt-8 flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-6 py-4 text-base font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700"
              >
                <Play className="h-5 w-5" aria-hidden={true} />
                시작하기
              </button>
            </div>
          </div>
        )}

        {/* COUNTDOWN */}
        {phase === "countdown" && (
          <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-col items-center bg-gradient-to-br from-slate-900 to-slate-800 px-6 py-12 text-center">
              <p className="text-sm font-medium uppercase tracking-widest text-indigo-300">
                읽을 준비를 하세요
              </p>
              <div className="mt-4 flex h-28 w-28 items-center justify-center rounded-full border-4 border-indigo-500/40 bg-slate-800/60">
                <span className="text-5xl font-bold text-white tabular-nums">{countdown}</span>
              </div>
            </div>
            <blockquote className="px-6 py-8 text-lg leading-relaxed text-slate-700 sm:px-10">
              {passage.content}
            </blockquote>
          </div>
        )}

        {/* READING */}
        {phase === "reading" && (
          <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-col gap-4 border-b border-slate-100 px-6 py-6 sm:flex-row sm:items-center sm:justify-between sm:px-10">
              <h3 className="flex items-center gap-2 text-base font-semibold text-slate-900">
                <span className="flex h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" aria-hidden={true} />
                지문을 읽으세요 · 녹음 중
              </h3>

              <button
                onClick={() => {
                  if (mediaRecorderRef.current?.state === "recording") {
                    mediaRecorderRef.current.stop();
                  }
                }}
                className="flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-slate-800"
              >
                <Square className="h-4 w-4" aria-hidden={true} />
                녹음 종료
              </button>
            </div>

            <blockquote className="px-6 py-8 text-xl leading-relaxed text-slate-800 sm:px-10">
              {passage.content}
            </blockquote>
          </div>
        )}

        {/* RECALL */}
        {phase === "recall" && (
          <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
            <div className="bg-gradient-to-br from-slate-900 to-slate-800 px-6 py-8 sm:px-10">
              {/* 읽기 확인(P5) 중엔 "설명하세요"를 띄우지 않는다 — 버튼도 없는데 지시문이
                  먼저 보여 아이가 바로 말하기 시작하는 오해가 있었다. */}
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-widest text-indigo-300">
                <Brain className="h-4 w-4" aria-hidden={true} />
                {readingCheck === "checking" ? "Checking" : "Recall"}
              </div>
              <h3 className="mt-3 text-xl font-semibold text-white sm:text-2xl text-balance">
                {readingCheck === "checking"
                  ? "읽기를 확인하고 있어요"
                  : "방금 읽은 내용을 설명하세요"}
              </h3>
              {readingCheck === "checking" && (
                <p className="mt-2 text-sm text-slate-300">
                  잠시만 기다려 주세요. 확인이 끝나면 다음 단계를 알려드릴게요.
                </p>
              )}
            </div>

            <div className="flex flex-wrap gap-3 px-6 py-8 sm:px-10">
              {recallPhase === "idle" && readingCheck === "checking" && (
                <p className="flex items-center gap-2 text-sm font-medium text-slate-600">
                  <Sparkles className="h-4 w-4 animate-pulse text-indigo-500" aria-hidden={true} />
                  확인 중...
                </p>
              )}

              {recallPhase === "idle" && readingCheck === "ok" && (
                <button
                  onClick={startRecallRecording}
                  className="flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-indigo-700"
                >
                  <Mic className="h-4 w-4" aria-hidden={true} />
                  설명 시작
                </button>
              )}

              {recallPhase === "recording" && (
                <button
                  onClick={() => recallRecorderRef.current?.stop()}
                  className="flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-slate-800"
                >
                  <Square className="h-4 w-4" aria-hidden={true} />
                  설명 마치기
                </button>
              )}

              {recallPhase === "recorded" && (
                <>
                  <button
                    onClick={startRecallRecording}
                    className="flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-6 py-3 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-50"
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden={true} />
                    다시 녹음
                  </button>
                  <button
                    onClick={() => submitRecall()}
                    className="flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-emerald-700"
                  >
                    <Send className="h-4 w-4" aria-hidden={true} />
                    제출하기
                  </button>
                </>
              )}

              {recallPhase === "submitting" && (
                <p className="flex items-center gap-2 text-sm font-medium text-slate-600">
                  <Sparkles className="h-4 w-4 animate-pulse text-indigo-500" aria-hidden={true} />
                  AI 분석 중...
                </p>
              )}
            </div>
          </div>
        )}

        {/* RESULT */}
        {phase === "result" && finalResult && (
          <div className="space-y-5">
            {process.env.NODE_ENV === "development" && passage && (
              <div className="flex flex-wrap items-center gap-3 text-xs text-slate-400">
                <span>[dev] passage id={passage.id}</span>
                <button
                  type="button"
                  onClick={() => {
                    setFinalResult(null);
                    setCountdown(7);
                    setPhase("ready");
                  }}
                  className="rounded-md border border-slate-300 px-2 py-1 font-medium text-slate-600 hover:bg-slate-100"
                >
                  ↻ 같은 지문 다시 읽기
                </button>
                {/* [dev] STT 비교 실험용: Azure에 보낸 것과 동일한 16k mono WAV + 원문을
                    내려받아 scripts/stt-compare.mjs 로 여러 엔진을 돌려볼 수 있게 한다. */}
                <button
                  type="button"
                  onClick={async () => {
                    if (!audioBlob) return;
                    const pcm = await blobToPCM16kMono(audioBlob);
                    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
                    const base = `reading-p${passage.id}-${stamp}`;
                    const dl = (blob: Blob, name: string) => {
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = name;
                      a.click();
                      URL.revokeObjectURL(url);
                    };
                    dl(new Blob([pcmToWav(pcm)], { type: "audio/wav" }), `${base}.wav`);
                    dl(new Blob([passage.content ?? ""], { type: "text/plain" }), `${base}.txt`);
                  }}
                  className="rounded-md border border-slate-300 px-2 py-1 font-medium text-slate-600 hover:bg-slate-100"
                >
                  ⬇ WAV+원문 저장
                </button>
                {finalResult?.plainRecognizedText && (
                  <span className="w-full text-slate-500">
                    [dev] 2차 전사(순수): {finalResult.plainRecognizedText}
                  </span>
                )}
              </div>
            )}
            <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
              <div className="border-b border-slate-100 px-6 py-6 sm:px-10">
                <h3 className="flex items-center gap-2 text-base font-semibold text-slate-900">
                  <Sparkles className="h-5 w-5 text-indigo-500" aria-hidden={true} />
                  발음 / 이해 피드백
                </h3>

                <div className="mt-3">
                  {finalResult?.ai_comment ? (
                    <p className="rounded-2xl bg-slate-50 p-4 text-sm leading-relaxed text-slate-700">
                      {finalResult.ai_comment}
                    </p>
                  ) : (
                    <p className="text-sm text-slate-400">분석 결과 없음</p>
                  )}
                </div>
              </div>

              <div className="space-y-6 px-6 py-6 sm:px-10">
                {finalResult?.wrong_words?.length > 0 && (
                  <div>
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      <BookOpen className="h-4 w-4 text-indigo-500" aria-hidden={true} />
                      읽기에서 놓친 단어
                    </h3>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {finalResult.wrong_words.map((w: string, i: number) => (
                        <span
                          key={i}
                          className="rounded-full bg-indigo-50 px-3 py-1 text-sm font-medium text-indigo-700"
                        >
                          {w}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {finalResult?.endingDrops?.length > 0 && (
                  <div>
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      <AlertCircle className="h-4 w-4 text-amber-500" aria-hidden={true} />
                      어미(-ed / -s)를 빠뜨린 단어
                    </h3>
                    <p className="mt-1 text-sm text-slate-500">
                      단어는 맞게 읽었지만 끝소리(과거형 -ed, 복수·3인칭 -s)를 흘렸습니다.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {finalResult.endingDrops.slice(0, 5).map((w: string, i: number) => (
                        <span
                          key={i}
                          className="rounded-full bg-amber-50 px-3 py-1 text-sm font-medium text-amber-700"
                        >
                          {w}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {finalResult?.substitutions?.length > 0 && (
                  <div>
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      <AlertCircle className="h-4 w-4 text-rose-500" aria-hidden={true} />
                      다른 단어로 바꿔 읽은 단어
                    </h3>
                    <p className="mt-1 text-sm text-slate-500">
                      원문과 다른 단어로 읽었습니다.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {finalResult.substitutions
                        .slice(0, 5)
                        .map(
                          (
                            s: { from: string; to: string; before?: string },
                            i: number
                          ) => {
                            const ctx = s.before ? `${s.before} ` : "";
                            return (
                              <span
                                key={i}
                                className="rounded-full bg-rose-50 px-3 py-1 text-sm font-medium text-rose-600"
                              >
                                {ctx}
                                {s.from} → {ctx}
                                {s.to}
                              </span>
                            );
                          }
                        )}
                    </div>
                  </div>
                )}

                {finalResult?.insertions?.length > 0 && (
                  <div>
                    <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      <AlertCircle className="h-4 w-4 text-violet-500" aria-hidden={true} />
                      원문에 없는 단어를 넣어 읽은 곳
                    </h3>
                    <p className="mt-1 text-sm text-slate-500">
                      지문에 없는 단어를 끼워 읽었습니다.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {finalResult.insertions
                        .slice(0, 5)
                        .map(
                          (
                            s: { word: string; before?: string },
                            i: number
                          ) => (
                            <span
                              key={i}
                              className="rounded-full bg-violet-50 px-3 py-1 text-sm font-medium text-violet-600"
                            >
                              {s.before ? `${s.before} ` : ""}
                              <span className="font-bold">+{s.word}</span>
                            </span>
                          )
                        )}
                    </div>
                  </div>
                )}

                {finalResult?.wrong_words?.length === 0 &&
                  (finalResult?.endingDrops?.length ?? 0) === 0 &&
                  (finalResult?.substitutions?.length ?? 0) === 0 &&
                  (finalResult?.insertions?.length ?? 0) === 0 && (
                    <div className="flex items-center gap-2 rounded-2xl bg-emerald-50 p-4 text-sm font-medium text-emerald-700">
                      <CheckCircle2 className="h-5 w-5" aria-hidden={true} />
                      읽기와 발음 모두 안정적입니다.
                    </div>
                  )}

                {finalResult && finalResult.levelUp === "AR4" && (
                  <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5">
                    <p className="flex items-center gap-2 font-semibold text-amber-900">
                      <Rocket className="h-5 w-5" aria-hidden={true} />
                      매우 빠르고 정확하게 읽고 있습니다.
                    </p>
                    <p className="mt-1 text-sm leading-relaxed text-amber-800">
                      이 테스트는 기본 수준 확인용입니다. AR 4.0 단계 테스트를 진행해 보세요.
                    </p>

                    <button
                      type="button"
                      onClick={() => {
                        setFinalResult(null);
                        setCountdown(7);
                        setSelectedLevel("4.0");
                        setPhase("ready");
                      }}
                      className="mt-4 flex items-center justify-center gap-2 rounded-xl bg-amber-500 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-amber-600"
                    >
                      AR 4.0 테스트 하기
                    </button>
                  </div>
                )}

                {finalResult && finalResult.levelUp === "AR3" && (
                  <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5">
                    <p className="flex items-center gap-2 font-semibold text-amber-900">
                      <Rocket className="h-5 w-5" aria-hidden={true} />
                      매우 빠르고 정확하게 읽고 있습니다.
                    </p>
                    <p className="mt-1 text-sm leading-relaxed text-amber-800">
                      이 테스트는 기본 수준 확인용입니다. AR 3.0 단계 테스트를 진행해 보세요.
                    </p>

                    <button
                      type="button"
                      onClick={() => {
                        setFinalResult(null);
                        setCountdown(7);
                        setSelectedLevel("3.0");
                        setPhase("ready");
                      }}
                      className="mt-4 flex items-center justify-center gap-2 rounded-xl bg-amber-500 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-amber-600"
                    >
                      AR 3.0 테스트 하기
                    </button>
                  </div>
                )}

                {finalResult && finalResult.levelUp === "AR2" && (
                  <div className="rounded-2xl border border-sky-200 bg-sky-50 p-5">
                    <p className="flex items-center gap-2 font-semibold text-sky-900">
                      <TrendingUp className="h-5 w-5" aria-hidden={true} />
                      읽기 속도가 안정적으로 올라왔습니다.
                    </p>
                    <p className="mt-1 text-sm leading-relaxed text-sky-800">
                      AR 2.0 단계 테스트로 넘어가세요.
                    </p>

                    <button
                      type="button"
                      onClick={() => {
                        setFinalResult(null);
                        setCountdown(7);
                        setSelectedLevel("2.0");
                        setPhase("ready");
                      }}
                      className="mt-4 flex items-center justify-center gap-2 rounded-xl bg-sky-500 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-sky-600"
                    >
                      AR 2.0 테스트 하기
                    </button>
                  </div>
                )}

                {finalResult && finalResult.levelDown && (
                  <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5">
                    <p className="flex items-center gap-2 font-semibold text-rose-900">
                      <AlertCircle className="h-5 w-5" aria-hidden={true} />
                      이번 지문은 아이에게 조금 어려웠어요.
                    </p>
                    <p className="mt-1 text-sm leading-relaxed text-rose-800">
                      {finalResult.levelDown} 단계 테스트로 다시 도전해 보세요. 눈높이에 맞는 지문으로 자신감을 먼저 쌓는 게 좋아요.
                    </p>

                    <button
                      type="button"
                      onClick={() => {
                        setFinalResult(null);
                        setCountdown(7);
                        setSelectedLevel(LEVEL_TO_SELECT_VALUE[finalResult.levelDown as "AR1" | "AR2" | "AR3"]);
                        setPhase("ready");
                      }}
                      className="mt-4 flex items-center justify-center gap-2 rounded-xl bg-rose-500 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-rose-600"
                    >
                      {finalResult.levelDown} 테스트 하기
                    </button>
                  </div>
                )}

                {finalResult &&
                  finalResult.reading_level === "frustration" &&
                  !finalResult.levelDown && (
                    <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5">
                      <p className="flex items-center gap-2 font-semibold text-rose-900">
                        <AlertCircle className="h-5 w-5" aria-hidden={true} />
                        이번 지문은 아이에게 조금 어려웠어요.
                      </p>
                      <p className="mt-1 text-sm leading-relaxed text-rose-800">
                        같은 레벨의 다른 지문으로 다시 연습해 보세요. 반복하다 보면 자연스럽게 편해집니다.
                      </p>

                      <button
                        type="button"
                        onClick={() => {
                          setFinalResult(null);
                          setCountdown(7);
                          setPassage(null);
                          setPassageReloadKey((k) => k + 1);
                          setPhase("ready");
                        }}
                        className="mt-4 flex items-center justify-center gap-2 rounded-xl bg-rose-500 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-rose-600"
                      >
                        같은 레벨로 다시 도전하기
                      </button>
                    </div>
                  )}

                <div className="border-t border-slate-100 pt-6">
                  <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-900">
                    <Gauge className="h-5 w-5 text-indigo-500" aria-hidden={true} />
                    리딩 진단 결과
                  </h2>

                  {!finalResult.levelUp && (
                    <div className="mt-4 flex items-center justify-between rounded-2xl bg-gradient-to-br from-slate-900 to-slate-800 px-6 py-5">
                      <span className="text-sm font-medium uppercase tracking-widest text-indigo-300">
                        AR Level
                      </span>
                      <span className="text-3xl font-bold text-white tabular-nums">
                        {finalResult.final_ar.toFixed(1)}
                      </span>
                    </div>
                  )}

                  <div className="mt-4 grid grid-cols-2 gap-3">
                    <div className="rounded-2xl border border-slate-200 p-4">
                      <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-500">
                        <Timer className="h-4 w-4" aria-hidden={true} />
                        읽기 속도
                      </div>
                      <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                        {finalResult?.wpm ? Math.round(finalResult.wpm) : "-"}
                        <span className="ml-1 text-sm font-normal text-slate-400">WPM</span>
                      </p>
                    </div>
                    <div className="rounded-2xl border border-slate-200 p-4">
                      <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-500">
                        <Target className="h-4 w-4" aria-hidden={true} />
                        읽기 정확도
                      </div>
                      <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                        {finalResult.accuracy ?? "-"}
                        <span className="ml-0.5 text-sm font-normal text-slate-400">%</span>
                      </p>
                    </div>
                    <div className="rounded-2xl border border-slate-200 p-4">
                      <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-500">
                        <Mic className="h-4 w-4" aria-hidden={true} />
                        발음 정확도
                      </div>
                      <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                        {finalResult.pronunciationAccuracy ?? "-"}
                        <span className="ml-0.5 text-sm font-normal text-slate-400">%</span>
                      </p>
                    </div>
                    <div className="rounded-2xl border border-slate-200 p-4">
                      <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-500">
                        <Brain className="h-4 w-4" aria-hidden={true} />
                        이해도
                      </div>
                      <p className="mt-2 text-2xl font-semibold text-slate-900 tabular-nums">
                        {Math.round(finalResult.comprehensionScore)}
                        <span className="ml-0.5 text-sm font-normal text-slate-400">%</span>
                      </p>
                    </div>
                  </div>

                  <p className="mt-4 rounded-2xl bg-slate-50 p-4 text-sm leading-relaxed text-slate-700">
                    {generateParentComment(
                      finalResult.wpm,
                      finalResult.accuracy,
                      finalResult.comprehensionScore
                    )}
                  </p>
                </div>
              </div>
            </div>

            {/* FEEDBACK FORM */}
            <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
              <div className="border-b border-slate-100 px-6 py-5 sm:px-10">
                <p className="text-base font-semibold text-slate-900">설문조사</p>
                <p className="mt-1 text-sm text-slate-500">
                  더 나은 서비스를 위해 의견을 들려주세요.
                </p>
              </div>

              <div className="space-y-5 px-6 py-6 sm:px-10">
                <div>
                  <label className="text-sm font-medium text-slate-700">
                    1. 결과 이해되셨나요?
                  </label>
                  <select
                    onChange={(e) => setFeedback({ ...feedback, understood: e.target.value })}
                    className="mt-2 w-full rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                  >
                    <option value="">선택</option>
                    <option>매우 그렇다</option>
                    <option>보통</option>
                    <option>아니다</option>
                  </select>
                </div>

                <div>
                  <label className="text-sm font-medium text-slate-700">
                    2. 도움이 되었나요?
                  </label>
                  <select
                    onChange={(e) => setFeedback({ ...feedback, helpful: e.target.value })}
                    className="mt-2 w-full rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                  >
                    <option value="">선택</option>
                    <option>매우 그렇다</option>
                    <option>보통</option>
                    <option>아니다</option>
                  </select>
                </div>

                <div>
                  <label className="text-sm font-medium text-slate-700">
                    3. 유료라면 사용할 의향 있으신가요?
                  </label>
                  <select
                    onChange={(e) => setFeedback({ ...feedback, paid: e.target.value })}
                    className="mt-2 w-full rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                  >
                    <option value="">선택</option>
                    <option>있다</option>
                    <option>고민</option>
                    <option>없다</option>
                  </select>
                </div>

                <div>
                  <label className="text-sm font-medium text-slate-700">
                    가장 궁금한 점 1가지만 적어주세요
                  </label>
                  <textarea
                    onChange={(e) => setFeedback({ ...feedback, comment: e.target.value })}
                    className="mt-2 h-24 w-full resize-none rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                  />
                </div>

                <p className="text-xs leading-relaxed text-slate-400">
                  남겨주신 내용 중 상담이 필요해 보이면, 가입하신 계정 이메일로 저희가 상담
                  메일을 보내드립니다.
                </p>

                <button
                  onClick={async () => {
                    const {
                      data: { user: authUser },
                    } = await supabase.auth.getUser();

                    if (!authUser) {
                      alert("로그인이 필요합니다");
                      return;
                    }

                    const { error } = await supabase.from("feedbacks").insert({
                      user_id: authUser.id,
                      result_id: resultId,
                      understood: feedback.understood,
                      helpful: feedback.helpful,
                      paid: feedback.paid,
                      comment: feedback.comment,
                    });

                    if (error) {
                      console.error(error);
                      alert("저장 실패");
                      return;
                    }

                    alert("감사합니다!");
                  }}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-700"
                >
                  <Send className="h-4 w-4" aria-hidden={true} />
                  제출
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}