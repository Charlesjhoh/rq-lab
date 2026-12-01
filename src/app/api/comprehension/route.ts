export const runtime = "nodejs";

import { NextRequest, NextResponse } from "next/server";
import {
  passageKey,
  extractKeyEvents,
  judgeRecall,
  scoreFromCoverage,
  coverageDetail,
} from "@/lib/comprehension-scoring.mjs";
import KEY_EVENTS from "../../../../data/passage-key-events.json";

// 지문별 고정 체크리스트. 파일에 없는 지문(새로 추가됐는데 스크립트를 아직 안 돌린 경우)은
// 즉석에서 뽑아 인스턴스 메모리에 캐시한다 — 운영에선 scripts/gen-passage-key-events.mjs로
// 파일에 고정해 두는 게 원칙(즉석 추출은 콜드스타트마다 목록이 달라질 수 있음).
const keyEventsFile = KEY_EVENTS as Record<string, { events: string[] }>;
const keyEventsCache = new Map<string, string[]>();
async function getKeyEvents(apiKey: string, passage: string): Promise<string[]> {
  const key = passageKey(passage);
  const fixed = keyEventsFile[key]?.events;
  if (fixed?.length) return fixed;
  const cached = keyEventsCache.get(key);
  if (cached) return cached;
  console.warn("[comprehension] 체크리스트 없는 지문 — 즉석 추출:", key);
  const events = await extractKeyEvents(apiKey, passage);
  keyEventsCache.set(key, events);
  return events;
}

export async function POST(req: NextRequest) {
  const SpeechSDK = await import("microsoft-cognitiveservices-speech-sdk");

  try {
    const formData = await req.formData();
    const file = formData.get("audio") as File;
    const originalText = formData.get("text") as string;

    if (!file || !originalText) {
      return NextResponse.json({ score: 60, comment: "Invalid input" });
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const key = process.env.AZURE_SPEECH_KEY!;
    const region = process.env.AZURE_SPEECH_REGION!;

    const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(key, region);
    speechConfig.speechRecognitionLanguage = "ko-KR";

    // 🔥 Push Stream 생성
    const pushStream = SpeechSDK.AudioInputStream.createPushStream();
    
    const uint8Array = new Uint8Array(buffer);
    pushStream.write(uint8Array.buffer);
    pushStream.close();

    const audioConfig = SpeechSDK.AudioConfig.fromStreamInput(pushStream);

    const recognizer = new SpeechSDK.SpeechRecognizer(
      speechConfig,
      audioConfig
    );

    let collectedText = "";

    // 🔥 Continuous Recognition (완전 안정 버전)
    await new Promise<void>((resolve) => {
      recognizer.recognized = (s, e) => {
        if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech) {
          collectedText += e.result.text + " ";
        }
      };

      recognizer.sessionStopped = () => {
        resolve();
      };

      recognizer.canceled = () => {
        // Azure가 스트림 종료 시 cancel을 보내는 경우가 있음
        resolve();
      };

      recognizer.startContinuousRecognitionAsync();
    });

    recognizer.close();

    const recallText = collectedText.trim();

    // 녹음이 사실상 비었으면 채점하지 않는다(클라이언트가 0점 + "인식되지 않음" 처리).
    if (!recallText || recallText.length < 5) {
      return NextResponse.json({ recallText, score: 0, good: [], bad: [], summary: "" });
    }

    // ---------------- 핵심 사건 체크리스트 채점 ----------------
    // 자세한 배경은 src/lib/comprehension-scoring.mjs 상단 주석 참고.
    const apiKey = process.env.OPENAI_API_KEY!;
    const events = await getKeyEvents(apiKey, originalText);
    // 판정 1회 실패로 아이가 0점을 받지 않도록 한 번 재시도
    const covered = await judgeRecall(apiKey, originalText, events, recallText).catch(() =>
      judgeRecall(apiKey, originalText, events, recallText)
    );
    const score = scoreFromCoverage(covered);

    return NextResponse.json({
      recallText,
      score,
      good: events.filter((_, i) => covered[i] > 0),
      bad: events.filter((_, i) => covered[i] === 0),
      summary: coverageDetail(events, covered),
    });

  } catch (e: any) {
    console.error("Comprehension API error:", e?.message || e);
    return NextResponse.json({
      recallText: "",
      score: 0,
      good: [],
      bad: [],
      summary: "이해도 분석 중 오류가 발생했습니다.",
      failed: true,
    });
  }
}