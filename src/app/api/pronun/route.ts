export const runtime = "nodejs";

import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/supabase-admin";
import { checkTestEligibility } from "@/lib/test-eligibility";

// -s / -es / -ed 로 끝나 보이지만 굴절 어미가 아닌 흔한 단어들. 어미 누락 감지에서 제외.
// (음소 점수 게이트가 1차 필터라 목록은 짧게만 유지)
const SUFFIX_LOOKALIKES = new Set([
  "this", "his", "was", "has", "yes", "its", "less", "goes", "does", "across",
  "bread", "instead", "ahead", "afraid", "said", "toward", "world",
]);

// 소리가 같아 아이가 "틀리게 읽은" 게 아닌데도 전사가 갈리는 쌍. 치환 판정에서 제외.
const HOMOPHONE_PAIRS = new Set(
  [
    ["their", "there"], ["their", "theyre"], ["there", "theyre"],
    ["to", "too"], ["to", "two"], ["too", "two"], ["your", "youre"],
    ["here", "hear"], ["no", "know"], ["for", "four"], ["be", "bee"],
    ["by", "buy"], ["by", "bye"], ["one", "won"], ["threw", "through"],
    ["knew", "new"], ["right", "write"], ["hour", "our"], ["sea", "see"],
    ["son", "sun"], ["ate", "eight"], ["wait", "weight"], ["would", "wood"],
    ["hole", "whole"], ["made", "maid"], ["mail", "male"], ["plain", "plane"],
    ["road", "rode"], ["some", "sum"], ["tail", "tale"], ["way", "weigh"],
    ["week", "weak"], ["blew", "blue"], ["flour", "flower"], ["bare", "bear"],
    ["pair", "pear"], ["deer", "dear"], ["meat", "meet"], ["hi", "high"],
    ["night", "knight"], ["piece", "peace"], ["seen", "scene"],
  ].map(([a, b]) => [a, b].sort().join("|"))
);
const isHomophone = (a: string, b: string) =>
  HOMOPHONE_PAIRS.has([a, b].sort().join("|"));

// 원문 없이 순수 받아쓰기를 한 번 더 돌려(2차 패스) 그 전사본을 "교차검증 신호"로 쓴다.
// 원문 편향 STT가 정규화로 지워버리는 치환·삽입·어미 누락을 되살린다.
// read당 Azure STT 요금이 2배라 기본 off — Vercel 환경변수로 켠다.
// off면 응답 JSON은 기존과 100% 동일(아래 병합 로직이 전부 no-op).
const SECOND_PASS = process.env.PRONUN_SECOND_PASS === "1";

// "-ed / -s 굴절 어미가 붙은 것으로 보이는 단어"인가. (음소 게이트가 1차 필터라 느슨해도 됨)
function looksInflectedWord(w: string): boolean {
  if (SUFFIX_LOOKALIKES.has(w)) return false;
  const endsEd = w.length >= 4 && /ed$/.test(w);
  const endsInflectionalS =
    w.length >= 4 && /s$/.test(w) && !/(?:ss|us|is)$/.test(w);
  return endsEd || endsInflectionalS;
}

// full 이 got 에서 굴절 어미만 뺀 형태인가 (barked→bark, chased→chase, plays→play).
// 2차 패스가 굴절 원문 단어를 어간으로 전사했을 때 = 어미 누락 신호.
function isStemDrop(full: string, got: string): boolean {
  if (full === got || !looksInflectedWord(full)) return false;
  return (
    full === got + "s" ||
    full === got + "es" ||
    full === got + "ed" ||
    full === got + "d" ||
    (full.endsWith("ied") && got === full.slice(0, -3) + "y")
  );
}

type AlignOp = { t: "match" | "del" | "ins"; ref?: number; sp?: number };

// 원문 단어열 ↔ 전사 단어열 LCS 정렬. match/del/ins 연산 시퀀스와 매칭된 원문 인덱스 집합.
function align(ref: string[], spk: string[]): {
  ops: AlignOp[];
  matchedRefIdx: Set<number>;
} {
  const R = ref.length;
  const S = spk.length;
  const dp: number[][] = Array.from({ length: R + 1 }, () =>
    new Array(S + 1).fill(0)
  );
  for (let i = R - 1; i >= 0; i--) {
    for (let k = S - 1; k >= 0; k--) {
      dp[i][k] =
        ref[i] === spk[k]
          ? dp[i + 1][k + 1] + 1
          : Math.max(dp[i + 1][k], dp[i][k + 1]);
    }
  }
  const ops: AlignOp[] = [];
  const matchedRefIdx = new Set<number>();
  let i = 0;
  let k = 0;
  while (i < R || k < S) {
    if (i < R && k < S && ref[i] === spk[k]) {
      matchedRefIdx.add(i);
      ops.push({ t: "match", ref: i, sp: k });
      i++;
      k++;
    } else if (k >= S || (i < R && dp[i + 1][k] >= dp[i][k + 1])) {
      ops.push({ t: "del", ref: i });
      i++;
    } else {
      ops.push({ t: "ins", sp: k });
      k++;
    }
  }
  return { ops, matchedRefIdx };
}

export async function POST(req: NextRequest) {
  const SpeechSDK = await import("microsoft-cognitiveservices-speech-sdk");

  try {
    // Azure Speech 호출은 건당 실비용이 든다 — 응시 자격(소속 선생님 구독 상태,
    // 일일 응시 횟수)을 이 비용 발생 전에 먼저 확인한다.
    const auth = await requireUser(req.headers.get("Authorization"));
    if ("error" in auth) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const eligibility = await checkTestEligibility(auth.user.id);
    if (!eligibility.allowed) {
      return NextResponse.json({ error: eligibility.reason }, { status: 403 });
    }

    const formData = await req.formData();
    const file = formData.get("audio") as File;
    const text = formData.get("text") as string;

    if (!file || !text) {
      return NextResponse.json(
        { error: "Missing audio or reference text" },
        { status: 400 }
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const key = process.env.AZURE_SPEECH_KEY!;
    const region = process.env.AZURE_SPEECH_REGION!;

    const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(key, region);
    speechConfig.speechRecognitionLanguage = "en-US";
    // 아이들은 단어마다 한참 뜸을 들이며 읽는다. 기본 구간 종료 무음(500ms)이면 문장
    // 중간에서 인식이 끊겨 뒷단어가 통째로 누락되고, 그게 "놓친 단어"로 잡힌다.
    // 1.5초로 늘려 읽는 도중의 멈칫거림에 인식이 끊기지 않게 한다.
    speechConfig.setProperty(
      SpeechSDK.PropertyId.Speech_SegmentationSilenceTimeoutMs,
      "1500"
    );

    const pushStream = SpeechSDK.AudioInputStream.createPushStream(
      SpeechSDK.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1)
    );

    const uint8Array = new Uint8Array(buffer);
    pushStream.write(uint8Array.buffer);
    pushStream.close();

    const audioConfig = SpeechSDK.AudioConfig.fromStreamInput(pushStream);
    const recognizer = new SpeechSDK.SpeechRecognizer(speechConfig, audioConfig);

    const paConfig = new SpeechSDK.PronunciationAssessmentConfig(
      text,
      SpeechSDK.PronunciationAssessmentGradingSystem.HundredMark,
      SpeechSDK.PronunciationAssessmentGranularity.Phoneme,
      true
    );

    paConfig.applyTo(recognizer);

    let collectedText = "";
    let finalAccuracy = 0;
    let totalDuration = 0;
    // 연속 인식(continuous)에서 recognized 콜백은 발화 구간마다 여러 번 호출된다.
    // 구간별 accuracyScore를 그때그때 덮어쓰면 "마지막 구간" 점수만 남아, 앞부분을
    // 아무리 틀려도 뒤를 깨끗이 읽으면 높게 나온다. 그래서 두 종류를 다 누적한다:
    //  - segmentAccuracies: 구간 단위 Azure 집계 점수 (Azure 자체 가중치, 덜 뾰족함)
    //  - assessedWordScores: 단어 단위 점수 (엄격함, 오발음 폭주 시 과하게 낮아짐)
    // 최종 발음 점수는 이 둘의 평균으로 잡아 한쪽 편향을 완화한다.
    const segmentAccuracies: number[] = [];
    const assessedWordScores: number[] = [];
    // -ed / -s 어미 누락으로 판정된 단어 -> 마지막 음소 점수. ASR은 어미를 빼먹어도
    // 원문 단어로 인식해버려 "놓친 단어"로는 안 잡히므로 별도로 모은다.
    const endingDropScores = new Map<string, number>();
    // 굴절어 후보의 음소 요약(단어 문자열 키). 2차 패스가 어간으로 전사한 단어를
    // 어미 누락으로 판정할 때 마지막 음소 점수 게이트에 쓴다.
    const phonemeByWord = new Map<string, { last: number; wordScore: number }>();
    // Azure가 인식한 단어를 원문 순서대로 누적. 연속 모드에서는 Omission을 안 내보내므로
    // "빼먹은 단어"는 아래 LCS 전사본 정렬로 잡고, 여기 값은 "읽긴 읽었다"의 근거로만 쓴다.
    const azureWords: { w: string; errorType: string; score: number | null }[] = [];
    // 녹음 시작부터 아이가 실제로 첫 단어를 말하기까지 걸린 무음 구간 — 첫 인식 결과의
    // offset(스트림 시작 기준 오프셋)이 곧 그 길이다. 클라이언트가 wall-clock 기반
    // 소요시간에서 이 값만 빼면, 읽는 도중의 의도적인 쉬는 시간(WPM에 반영되어야 함)은
    // 그대로 두면서 "카운트다운 끝나고 멍하니 있던 시간"만 걷어낼 수 있다.
    let leadingSilenceTicks: number | null = null;
    // 마지막 발화 구간이 끝난 시점(스트림 시작 기준). 녹음 길이 − 이 값 = 마지막 단어 뒤
    // "정지" 버튼을 누르기까지의 무음. 클라이언트가 wall-clock에서 함께 뺀다(P4, 2026-12-01).
    let lastSpeechEndTicks = 0;

    let plainText = "";

    const assessmentPass = new Promise<void>((resolve) => {
      recognizer.recognized = (s, e) => {
        if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech) {
          if (leadingSilenceTicks === null) {
            leadingSilenceTicks = e.result.offset ?? 0;
          }
          collectedText += e.result.text + " ";

          const paResult = SpeechSDK.PronunciationAssessmentResult.fromResult(e.result);
          if (typeof paResult?.accuracyScore === "number") {
            finalAccuracy = paResult.accuracyScore;
            segmentAccuracies.push(paResult.accuracyScore);
          }

          const json = e.result.properties.getProperty(
            SpeechSDK.PropertyId.SpeechServiceResponse_JsonResult
          );

          if (json) {
            try {
              const parsed = JSON.parse(json);
              const words = parsed.NBest?.[0]?.Words || [];

              words.forEach((w: any) => {
                const score = w.PronunciationAssessment?.AccuracyScore;
                const errorType: string = w.PronunciationAssessment?.ErrorType ?? "None";
                const cleanedWord = (w.Word || "").toLowerCase().replace(/[^a-z]/g, "");
                if (cleanedWord.length < 1) return;

                const numericScore = typeof score === "number" ? score : null;
                azureWords.push({ w: cleanedWord, errorType, score: numericScore });

                // Omission(안 읽음) / Insertion(원문에 없는 삽입어)은 원문 발음 채점
                // 대상이 아니다. 특히 Insertion을 넣으면 점수에 안 넣어야 할 단어가 섞인다.
                if (errorType === "Omission" || errorType === "Insertion") return;

                // 전체 발음 정확도 집계용: 시도한 단어의 점수를 모은다.
                // 점수가 안 채워진 심한 오발음(Mispronunciation)은 0점으로 반영한다.
                const effectiveScore =
                  numericScore !== null
                    ? numericScore
                    : errorType === "Mispronunciation"
                    ? 0
                    : null;
                if (effectiveScore !== null) {
                  assessedWordScores.push(effectiveScore);
                }

                // -ed / -s 어미 누락 감지: 어간 음소는 제대로 났는데 마지막 음소
                // (주로 -ed의 /t,d/ 또는 -s의 /s,z/)만 점수가 급락하면 어미를 빠뜨린 것.
                const rawPhonemes = w.Phonemes || w.phonemes || [];
                const phonemeScores: number[] = rawPhonemes
                  .map(
                    (p: any) =>
                      p?.PronunciationAssessment?.AccuracyScore ?? p?.AccuracyScore
                  )
                  .filter((v: unknown): v is number => typeof v === "number");
                // 굴절 어미 후보: -ed 로 끝나거나, -s 로 끝나되 -ss/-us/-is(=-ous 포함)
                // 처럼 굴절이 아닌 어미는 제외.
                const looksInflected = looksInflectedWord(cleanedWord);
                if (
                  looksInflected &&
                  phonemeScores.length >= 3 &&
                  effectiveScore !== null
                ) {
                  const last = phonemeScores[phonemeScores.length - 1];
                  const stem = phonemeScores.slice(0, -1);
                  const stemMean =
                    stem.reduce((sum, v) => sum + v, 0) / stem.length;
                  // 2차 패스 어간 전사 판정에서 쓸 음소 요약을 남긴다 (트리거 여부 무관).
                  if (!phonemeByWord.has(cleanedWord)) {
                    phonemeByWord.set(cleanedWord, {
                      last,
                      wordScore: effectiveScore,
                    });
                  }
                  // 어미를 빼먹으면 끝 음소가 0~50대로 앉는다. 세 경로로 잡는다:
                  //  (a) 어간은 살아있는데(>=45) 끝 음소가 어간보다 20점 이상 낮고 55 미만
                  //      — 단, Azure 단어 총점이 아직 괜찮으면(>=78) 오탐 우려로 보류
                  //  (b) 어간이 확실히 좋은데(>=60) 끝 음소가 거의 0(<12) — 총점 무관하게 확실
                  //  (c) 단어 전체가 낮고(<45) 끝 음소가 최저이자 40 미만 — 어간까지 뭉갠
                  //      상태에서 어미도 빠진 케이스 (badWords 임계값을 낮게 유지하는 대신
                  //      굴절어에 한해 여기서 건진다)
                  const minPh = Math.min(...phonemeScores);
                  const relDrop =
                    stemMean >= 45 &&
                    last < 55 &&
                    last <= stemMean - 20 &&
                    effectiveScore < 78;
                  const hardZero = stemMean >= 60 && last < 12;
                  const mushyEnding =
                    effectiveScore < 45 && last < 40 && last <= minPh;
                  if (relDrop || hardZero || mushyEnding) {
                    endingDropScores.set(
                      cleanedWord,
                      Math.min(endingDropScores.get(cleanedWord) ?? 100, last)
                    );
                  }
                }
              });
            } catch (err) {
              console.error("JSON Parse Error:", err);
            }
          }

          if (typeof e.result?.duration === "number") {
            totalDuration += e.result.duration;
            lastSpeechEndTicks = Math.max(
              lastSpeechEndTicks,
              (e.result.offset ?? 0) + e.result.duration
            );
          }
        }
      };

      recognizer.sessionStopped = () => resolve();
      recognizer.canceled = () => resolve();

      recognizer.startContinuousRecognitionAsync();
    });

    // 2차 패스: 원문(정답지) 없이 순수 받아쓰기. 원문 편향이 없어 아이가 실제로 낸
    // 소리에 더 가깝게 전사된다. 1차와 병렬로 돌려 지연을 늘리지 않는다.
    // 실패해도 plainText="" 로 두면 아래 병합이 전부 no-op → 1차 결과 그대로.
    const plainPass = (async () => {
      if (!SECOND_PASS) return;
      try {
        const plainConfig = SpeechSDK.SpeechConfig.fromSubscription(key, region);
        plainConfig.speechRecognitionLanguage = "en-US";
        plainConfig.setProperty(
          SpeechSDK.PropertyId.Speech_SegmentationSilenceTimeoutMs,
          "1500"
        );
        const plainStream = SpeechSDK.AudioInputStream.createPushStream(
          SpeechSDK.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1)
        );
        plainStream.write(new Uint8Array(buffer).buffer);
        plainStream.close();
        const plainRecognizer = new SpeechSDK.SpeechRecognizer(
          plainConfig,
          SpeechSDK.AudioConfig.fromStreamInput(plainStream)
        );
        await new Promise<void>((resolve) => {
          plainRecognizer.recognized = (_s, e) => {
            if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech) {
              plainText += e.result.text + " ";
            }
          };
          plainRecognizer.sessionStopped = () => resolve();
          plainRecognizer.canceled = () => resolve();
          plainRecognizer.startContinuousRecognitionAsync();
        });
        plainRecognizer.close();
      } catch (err) {
        console.error("[pronun] 2차 패스 실패 — 1차 결과로 폴백:", err);
        plainText = "";
      }
    })();

    await Promise.all([assessmentPass, plainPass]);

    recognizer.close();

    // ---------------- 텍스트 정규화 ----------------
    const normalize = (str: string) =>
      str
        .toLowerCase()
        .replace(/n't/g, " not")
        .replace(/'s/g, " is")
        .replace(/[^a-z\s]/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);

    const refWords = normalize(text);
    const spokenWords = normalize(collectedText);
    // 2차 패스(순수 받아쓰기) 전사본. off거나 실패했으면 빈 배열 → 아래 병합 전부 no-op.
    const plainWords = SECOND_PASS ? normalize(plainText) : [];

    // ---------------- 시퀀스 정렬 (LCS 기반) ----------------
    // 예전 그리디 매칭은 "the/a/and/on/i" 같은 흔한 단어가 뒤쪽의 같은 단어에 잘못
    // 붙으면 포인터가 앞서나가, 그 사이 실제로 읽은 단어들이 전부 "놓친 단어"로 잡혔다.
    // LCS로 최장 공통 부분수열을 구해 원문↔음성을 최적 정렬하고, 그 정렬에서 빠진
    // 원문 단어만 골라낸다.
    const R = refWords.length;
    const { ops, matchedRefIdx } = align(refWords, spokenWords);

    // ---------------- 원문 단어별 "읽었는가" 판정 ----------------
    // 두 신호를 OR로 합친다:
    //  (a) LCS 전사본 정렬에서 매칭됨  (b) Azure가 그 단어를 인식함(오발음 포함)
    // Azure는 연속 모드에서 Omission을 안 주므로 "안 읽음"은 두 신호 모두 없을 때로 본다.
    // 오발음(Mispronunciation)도 "읽긴 읽은 것"이라 커버리지에는 포함한다 — 발음 품질은
    // 아래 발음 정확도 점수에서 따로 반영된다.
    const readRef: boolean[] = new Array(R).fill(false);
    // Azure가 "확실히 제대로 읽었다"(None + 점수 높음)고 본 원문 위치. 아래 치환 판정에서
    // ASR 노이즈(멀쩡히 읽은 단어를 다르게 전사)를 걸러내는 데만 쓴다. 실측: 아이가
    // the를 a로 읽어도 Azure가 62점을 주더라 — 확신 임계값을 72로 올려야 걸러진다.
    const azureGoodRefIdx = new Set<number>();
    {
      let ri = 0;
      for (const aw of azureWords) {
        if (aw.errorType === "Insertion" || aw.errorType === "Omission") continue;
        for (let k = ri; k < Math.min(ri + 10, R); k++) {
          if (refWords[k] === aw.w) {
            readRef[k] = true;
            if (aw.errorType === "None" && (aw.score ?? 0) >= 72) {
              azureGoodRefIdx.add(k);
            }
            ri = k + 1;
            break;
          }
        }
      }
    }
    for (const i of matchedRefIdx) readRef[i] = true;

    // "어디까지 읽었나"의 경계는 LCS 매칭(refWords↔전사본의 최적 정렬)의 마지막 지점만
    // 쓴다. readRef 전체를 쓰면, 아이가 도중에 멈췄을 때 전사본 끝의 흔한 단어("her rock")가
    // 뒤쪽 원문 위치에 잘못 붙어 경계가 꼬리까지 늘어나고, 안 읽은 마지막 문장이 통째로
    // "놓친 단어"로 새어나온다.
    const lastReadRef =
      matchedRefIdx.size > 0 ? Math.max(...matchedRefIdx) : -1;

    // ---------------- 2차 패스(순수 받아쓰기) 정렬 → 교차검증 신호 ----------------
    // plainSubAt:   원문 단어 i 를 2차 전사가 "다른 단어"로 읽음 (i → 그 단어)
    // plainInsertions: 2차 전사에만 있는 단어 (원문상 바로 앞 단어, 삽입 지점의 원문 위치)
    const plainSubAt = new Map<number, string>();
    const plainInsertions: { before: string; word: string; refPos: number }[] = [];
    if (plainWords.length > 0) {
      const { ops: pOps } = align(refWords, plainWords);
      let idx = 0;
      let lastMatchRef = -1;
      while (idx < pOps.length) {
        if (pOps[idx].t === "match") {
          lastMatchRef = pOps[idx].ref!;
          idx++;
          continue;
        }
        const dels: number[] = [];
        const inss: number[] = [];
        while (idx < pOps.length && pOps[idx].t !== "match") {
          if (pOps[idx].t === "del") dels.push(pOps[idx].ref!);
          else inss.push(pOps[idx].sp!);
          idx++;
        }
        const pc = Math.min(dels.length, inss.length);
        for (let p = 0; p < pc; p++) plainSubAt.set(dels[p], plainWords[inss[p]]);
        for (let p = pc; p < inss.length; p++) {
          const before =
            dels.length > pc
              ? refWords[dels[dels.length - 1]]
              : lastMatchRef >= 0
              ? refWords[lastMatchRef]
              : "";
          plainInsertions.push({
            before,
            word: plainWords[inss[p]],
            refPos: dels.length ? dels[dels.length - 1] : lastMatchRef,
          });
        }
      }
    }
    // 2차 전사가 원문 i 를 어간으로 읽었나 (barked→bark = 어미 누락 신호)
    const plainStemDropAt = (i: number): boolean => {
      const got = plainSubAt.get(i);
      return !!got && isStemDrop(refWords[i], got);
    };

    // ---------------- 치환(바꿔 읽은 단어) 판정 ----------------
    // 정렬에서 "연속된 비매칭 블록"을 찾아, 그 안의 del(원문 단어)과 ins(전사 단어)를
    // 순서대로 짝지어 X→Y 치환으로 본다. ASR이 비슷한 발음을 원문 쪽으로 교정해버려
    // 놓치는 경우가 많으므로, 잡히는 건 "확실히 다른 단어로 읽은" 케이스뿐이다.
    const editDist = (a: string, b: string): number => {
      const d = Array.from({ length: a.length + 1 }, (_, x) => [x]);
      for (let y = 0; y <= b.length; y++) d[0][y] = y;
      for (let x = 1; x <= a.length; x++) {
        for (let y = 1; y <= b.length; y++) {
          d[x][y] =
            a[x - 1] === b[y - 1]
              ? d[x - 1][y - 1]
              : 1 + Math.min(d[x - 1][y], d[x][y - 1], d[x - 1][y - 1]);
        }
      }
      return d[a.length][b.length];
    };
    const substitutions: { from: string; to: string; before: string }[] = [];
    const substitutedRefIdx = new Set<number>();
    {
      let idx = 0;
      while (idx < ops.length) {
        if (ops[idx].t === "match") {
          idx++;
          continue;
        }
        const dels: number[] = [];
        const inss: number[] = [];
        while (idx < ops.length && ops[idx].t !== "match") {
          if (ops[idx].t === "del") dels.push(ops[idx].ref!);
          else inss.push(ops[idx].sp!);
          idx++;
        }
        const pairCount = Math.min(dels.length, inss.length);
        for (let p = 0; p < pairCount; p++) {
          const refIdx = dels[p];
          const from = refWords[refIdx];
          // 1차(PA) 전사가 이 자리에 넣은 단어. 단, 2차 순수 전사가 같은 자리를 다른
          // 단어로 읽었으면 그쪽이 "아이가 실제로 낸 소리"에 더 가까우므로 우선한다
          // (1차는 red를 back으로 오전사하기도 함).
          const to = plainSubAt.get(refIdx) ?? spokenWords[inss[p]];
          // 소리가 같은 쌍(their/there)은 아이가 제대로 읽은 것 — 오디오로는 못 잡는다.
          // 짧은 원문 단어가 긴 단어로 튄 건(a→elephant) ASR 노이즈일 확률이 높다.
          // ASR이 한 단어를 둘로 쪼갠 흔적(windowsill→window+sill): 블록에 ins가 더 많고
          // 발화가 원문을 접두/포함할 때만 아티팩트로 본다.
          const tooSimilar = editDist(from, to) <= 1;
          const shortNoise = from.length <= 2 && to.length >= 5;
          const splitArtifact =
            inss.length > dels.length &&
            (to.startsWith(from) || from.startsWith(to));
          // 어간만 읽은 건(plays→play) 치환이 아니라 어미 누락 — 2차 패스가 켜져
          // 어미 누락 보강이 도는 경우에만 여기서 뺀다 (off면 기존 동작 그대로).
          const stemDrop =
            SECOND_PASS && (isStemDrop(from, to) || isStemDrop(to, from));
          if (
            refIdx <= lastReadRef &&
            // Azure가 "잘 읽었다"고 봐도, 2차 순수 전사가 다른 단어로 읽었으면 그 판단을 뒤집는다
            // (문서가 지적한 the→a @62점 케이스). 2차 패스 off면 기존과 동일.
            (!azureGoodRefIdx.has(refIdx) || plainSubAt.has(refIdx)) &&
            !isHomophone(from, to) &&
            !tooSimilar &&
            !shortNoise &&
            !splitArtifact &&
            !stemDrop // 어간만 읽은 건 치환이 아니라 어미 누락 → 아래에서 처리
          ) {
            // 같은 단어(the 등)가 여러 번 나올 때 어느 위치인지 알 수 있게 앞 단어를 붙인다
            substitutions.push({
              from,
              to,
              before: refIdx > 0 ? refWords[refIdx - 1] : "",
            });
            substitutedRefIdx.add(refIdx);
          }
        }
      }
    }

    // ⚠️ 2차 패스 "독립 치환"(PA 정렬은 원문과 매칭됐는데 2차 전사만 다른 단어)은
    // 넣지 않는다. 깨끗이 읽은 단어를 2차 STT가 다르게 받아쓰는 것만으로 "바꿔 읽음"으로
    // 뜨는 오탐이 실측에서 나왔다 (leaves→lived). PA가 자기 정렬에서 이미 del+ins로
    // 잡은 자리만(위 블록) 2차 전사로 보강한다 — 두 엔진이 함께 틀렸을 때만 신뢰.

    // 2차 패스 어미 누락 보강: 2차 전사가 굴절 원문 단어를 어간으로 읽었고(barked→bark)
    // 마지막 음소 점수도 확실히 낮으면(<55) 어미 누락으로 인정 — 음소 3경로가 놓친 것.
    // 임계값을 55로 낮게 잡아 2차 STT의 어간 오전사만으로 뜨는 오탐을 막는다.
    for (let i = 0; i <= lastReadRef && i < R; i++) {
      if (!plainStemDropAt(i)) continue;
      const w = refWords[i];
      if (endingDropScores.has(w) || substitutedRefIdx.has(i)) continue;
      const ph = phonemeByWord.get(w);
      if (ph && ph.last < 55) endingDropScores.set(w, ph.last);
    }

    // wrongWords: 커버리지 계산용 — 안 읽은 단어 전부(못다 읽은 꼬리 포함).
    // missedWords: 화면 표시용 — 마지막으로 읽은 단어 "앞"의 진짜 공백만(꼬리 제외).
    //   치환으로 이미 잡힌 단어는 "놓친"이 아니라 "바꿔 읽은" 것이므로 여기서 뺀다.
    const wrongWords: string[] = [];
    const missedWords: string[] = [];
    for (let i = 0; i < R; i++) {
      if (readRef[i] && !substitutedRefIdx.has(i)) continue;
      wrongWords.push(refWords[i]);
      if (i < lastReadRef && !substitutedRefIdx.has(i)) missedWords.push(refWords[i]);
    }
    // 치환한 단어는 "정확히 읽은 것"이 아니므로 읽기 정확도에서 뺀다.
    const correctReadCount = readRef.filter(
      (r, i) => r && !substitutedRefIdx.has(i)
    ).length;

    // 바꿔 읽은 단어(원문 X → 실제 Y): (앞단어+X→Y) 기준 중복 제거, 최대 6개.
    // 같은 the→a라도 위치가 다르면(to the / watch the) 각각 보여준다.
    const seenSub = new Set<string>();
    const uniqueSubstitutions = substitutions
      .filter((s) => {
        const key = `${s.before}|${s.from}|${s.to}`;
        if (seenSub.has(key)) return false;
        seenSub.add(key);
        return true;
      })
      .slice(0, 6);
    const substitutedWordSet = new Set(uniqueSubstitutions.map((s) => s.from));

    // -ed / -s 어미 누락 단어: 마지막 음소 점수 낮은 순 최대 6개 (치환으로 잡힌 건 제외)
    const uniqueEndingDrops = [...endingDropScores.entries()]
      .sort((a, b) => a[1] - b[1])
      .filter(([w]) => !substitutedWordSet.has(w))
      .slice(0, 6)
      .map(([w]) => w);

    const uniqueWrong = [...new Set(wrongWords)];

    // "놓친 단어" = 읽은 구간 안에서 LCS·Azure 어느 쪽도 잡지 못한 원문 단어.
    // 기능어(the/a/at 등)도 아이가 일부러 건너뛰면 실제 읽기 오류이므로 그대로 노출한다.
    // 단, 1글자(a/i)는 ASR가 워낙 자주 흘려 노이즈라 제외. 어미 누락·치환은 제외.
    const uniqueMissed = [...new Set(missedWords)].filter(
      (w) =>
        w.length >= 2 &&
        !uniqueEndingDrops.includes(w) &&
        !substitutedWordSet.has(w)
    );

    // ---------------- 삽입(원문에 없는 단어를 끼워 읽음) ----------------
    // 2차 패스 전용. 1차(PA)는 삽입어를 대부분 버려서 안 보였다. 오탐 위험이 커서
    // 보수적으로: 3글자 이상, disfluency 아님, 원문에 아예 없는 단어, 읽은 구간 중간.
    const FILLER_WORDS = new Set([
      "um", "uh", "eh", "er", "mm", "hmm", "mhm", "oh", "ah", "aha", "huh", "yeah",
    ]);
    const refWordSet = new Set(refWords);
    const seenIns = new Set<string>();
    const uniqueInsertions = plainInsertions
      .filter(({ word, before, refPos }) => {
        if (word.length < 3 || FILLER_WORDS.has(word)) return false;
        if (refWordSet.has(word)) return false; // 어순 뒤집힘/중복 아티팩트
        if (refPos < 0 || refPos >= lastReadRef) return false; // 문장 중간만
        if (uniqueEndingDrops.includes(word)) return false;
        const key = `${before}|${word}`;
        if (seenIns.has(key)) return false;
        seenIns.add(key);
        return true;
      })
      .map(({ word, before }) => ({ word, before }))
      .slice(0, 3);

    // ---------------- 읽기 정확도 계산 ----------------
    const readingAccuracy =
      refWords.length === 0
        ? 0
        : Math.min(100, Math.round((correctReadCount / refWords.length) * 100));

    // ---------------- 발음 정확도 계산 ----------------
    // (1) 읽은 단어의 발음 품질: 구간 평균과 단어 평균의 평균.
    //     - 구간 평균만 쓰면(과거 버그) 마지막 구간만 남아 과대평가
    //     - 단어 평균만 쓰면 Azure가 아이 목소리에 오발음을 남발할 때 과소평가
    //     둘을 섞어 편향을 줄인다. 데이터가 없으면 마지막 구간 점수 → 읽기 정확도 순 대체.
    const mean = (xs: number[]) =>
      xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
    const segMean = mean(segmentAccuracies);
    const wordMean = mean(assessedWordScores);
    const wordAccuracy =
      segMean !== null && wordMean !== null
        ? (segMean + wordMean) / 2
        : segMean ?? wordMean ?? (finalAccuracy || readingAccuracy);

    // (2) 완성도 보정: Azure accuracyScore는 "생략한 단어"를 감점하지 않으므로,
    //     일부러 건너뛰어도 점수가 유지된다. 실제로 읽은 비율(completeness)로 눌러준다.
    //     선형으로 곱하면 STT 누락까지 과하게 반영되므로 sqrt로 완화한다.
    //     (completeness 0.9 -> x0.95, 0.5 -> x0.71, 0.3 -> x0.55)
    const completeness =
      refWords.length === 0 ? 0 : Math.min(1, correctReadCount / refWords.length);
    const pronunciationScore = Math.max(
      0,
      Math.min(100, Math.round(wordAccuracy * Math.sqrt(completeness)))
    );

    const durationSec = Math.max(1, totalDuration / 10000000);
    const leadingSilenceSec = Math.max(0, (leadingSilenceTicks ?? 0) / 10000000);
    // 업로드된 오디오는 16kHz·16bit·mono raw PCM → 길이 = 바이트 / 32000 초.
    const audioSec = buffer.length / 32000;
    const trailingSilenceSec =
      lastSpeechEndTicks > 0
        ? Math.max(0, audioSec - lastSpeechEndTicks / 10000000)
        : 0;

    // ---------------- OpenAI 코멘트 생성 ----------------
    let pronunciationComment = "";

    if (
      uniqueMissed.length > 0 ||
      uniqueEndingDrops.length > 0 ||
      uniqueSubstitutions.length > 0 ||
      uniqueInsertions.length > 0
    ) {
      const OpenAI = (await import("openai")).default;
      const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY! });

      const prompt = `
      학생의 발음 점수: ${pronunciationScore}점
      놓친 단어: ${uniqueMissed.slice(0, 5).join(", ")}
      -ed / -s 어미를 빠뜨린 단어: ${uniqueEndingDrops.slice(0, 5).join(", ")}
      다른 단어로 바꿔 읽은 것: ${uniqueSubstitutions
        .slice(0, 5)
        .map((s) => `${s.from}→${s.to}`)
        .join(", ")}
      원문에 없는데 끼워 읽은 단어: ${uniqueInsertions
        .slice(0, 5)
        .map((s) => s.word)
        .join(", ")}

      위 결과를 바탕으로 학부모가 이해하기 쉽게 격려와 함께 2~3줄의 학습 가이드를 한국어로 작성해 주세요.
      `;

      try {
        const gptRes = await client.chat.completions.create({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: prompt }],
        });
        pronunciationComment = gptRes.choices[0]?.message?.content || "";
      } catch (e) {
        console.error("OpenAI Error:", e);
      }
    }

    return NextResponse.json({
      accuracy: readingAccuracy,
      pronunciationAccuracy: pronunciationScore,
      pronunciationComment,
      badPronunciations: [],
      endingDrops: uniqueEndingDrops,
      substitutions: uniqueSubstitutions,
      insertions: uniqueInsertions,
      // 점수(WPM/정확도/커버리지) 계산용 — 원문 토큰 기준으로 정확히 읽은 단어 수.
      // wrongWords는 화면 표시용으로 중복 제거된 "단어 종류" 목록이라 개수를 세면 안 된다
      // (her ×7처럼 반복 단어를 놓치면 1개로만 잡혀 정답 수가 크게 부풀려졌던 버그).
      correctWordCount: correctReadCount,
      wrongWords: uniqueWrong,
      missedWords: uniqueMissed,
      durationSec,
      leadingSilenceSec,
      trailingSilenceSec,
      recognizedText: collectedText.trim(),
      plainRecognizedText: SECOND_PASS ? plainText.trim() : "",
    });
  } catch (e: any) {
    console.error("Pronun API Error:", e);
    return NextResponse.json(
      { error: e.message ?? "Unknown error" },
      { status: 500 }
    );
  }
}