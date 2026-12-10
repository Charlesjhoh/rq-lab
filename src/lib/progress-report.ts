// 베타 테스터 대상 "4주 간격 성장 비교 리포트" 계산 로직.
//
// 광고에서 "4주마다 테스트를 보고 결과를 비교해서 알려준다"고 약속했기 때문에, 학생의 응시
// 기록을 4주(28일) 단위 회차로 나눈 뒤 회차별 대표 결과를 비교한다.
//
// - 기준(0회차): 신뢰할 만한(좌절 판정이 아닌) 첫 결과. 좌절 결과는 "지문이 안 맞았다"는
//   신호일 뿐 실력이 아니므로 기준점으로 삼지 않는다(pickReliableLatest와 같은 철학).
// - n회차: 기준일 + 28·n일 ~ 기준일 + 28·(n+1)일 사이 응시 결과 중 가장 최근의 신뢰 결과.
//   0회차만 예외적으로 "첫 결과"를 대표값으로 쓴다(그게 출발점이니까).
// - 비교: 최신 회차 vs 기준, 최신 회차 vs 직전 회차.
//
// 클라이언트(선생님 대시보드, /report)와 서버(이메일 발송) 양쪽에서 같은 숫자를 보여줘야
// 해서 순수 함수로만 구성한다 — supabase 등 I/O 의존성 없음.


export const CYCLE_DAYS = 28;
const DAY_MS = 24 * 60 * 60 * 1000;
// 4주차가 되기 며칠 전부터 "테스트 볼 때"로 안내한다 — 정확히 28일째에만 볼 수 있으면
// 주말/학원 일정과 안 맞는 경우가 많다.
const DUE_SOON_DAYS = 3;

export type ProgressResult = {
  id: string;
  created_at: string;
  wpm: number;
  accuracy: number;
  comprehension: number;
  final_ar?: number | null;
  pronunciation_accuracy?: number | null;
  reading_level?: string | null;
  tested_level?: string | null;
};

export type MetricKey = "final_ar" | "wpm" | "accuracy" | "pronunciation_accuracy" | "comprehension";

export const PROGRESS_METRICS: { key: MetricKey; label: string; unit: string; digits: number }[] = [
  { key: "final_ar", label: "AR 레벨", unit: "", digits: 1 },
  { key: "wpm", label: "읽기 속도", unit: " WPM", digits: 0 },
  { key: "accuracy", label: "읽기 정확도", unit: "%", digits: 0 },
  { key: "pronunciation_accuracy", label: "발음 정확도", unit: "%", digits: 0 },
  { key: "comprehension", label: "이해도", unit: "%", digits: 0 },
];

export type Checkpoint<T extends ProgressResult = ProgressResult> = {
  cycle: number; // 0 = 기준
  weekLabel: string; // "기준", "4주차", "8주차" ...
  result: T;
  testCount: number; // 해당 회차에 응시한 전체 횟수(좌절 포함)
};

export type MetricDelta = {
  key: MetricKey;
  label: string;
  unit: string;
  digits: number;
  baseline: number | null;
  previous: number | null;
  latest: number | null;
  sinceBaseline: number | null;
  sincePrevious: number | null;
};

export type DueStatus =
  | { kind: "no_baseline" } // 아직 신뢰 가능한 결과 없음 → 첫 테스트 필요
  | { kind: "waiting"; nextCycle: number; dueDate: string; daysLeft: number }
  | { kind: "due"; nextCycle: number; dueDate: string; daysLeft: number } // 곧/지금 볼 때
  | { kind: "overdue"; nextCycle: number; dueDate: string; daysOverdue: number };

export type ProgressReport<T extends ProgressResult = ProgressResult> = {
  baseline: Checkpoint<T> | null;
  checkpoints: Checkpoint<T>[];
  latest: Checkpoint<T> | null;
  previous: Checkpoint<T> | null;
  deltas: MetricDelta[];
  due: DueStatus;
  hasComparison: boolean; // 기준 이후 회차가 하나라도 있어야 비교 가능
};

function metricValue(r: ProgressResult | undefined | null, key: MetricKey): number | null {
  if (!r) return null;
  const v = r[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function diff(a: number | null, b: number | null): number | null {
  return a == null || b == null ? null : a - b;
}

export function weekLabel(cycle: number) {
  return cycle === 0 ? "기준" : `${cycle * 4}주차`;
}

export function buildProgressReport<T extends ProgressResult>(
  results: T[],
  now: Date = new Date()
): ProgressReport<T> {
  const asc = [...results].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );
  const baselineResult = asc.find((r) => r.reading_level !== "frustration");

  if (!baselineResult) {
    return {
      baseline: null,
      checkpoints: [],
      latest: null,
      previous: null,
      deltas: [],
      due: { kind: "no_baseline" },
      hasComparison: false,
    };
  }

  const baseTime = new Date(baselineResult.created_at).getTime();
  const byCycle = new Map<number, T[]>();
  for (const r of asc) {
    const t = new Date(r.created_at).getTime();
    if (t < baseTime) continue; // 기준 이전의 좌절 결과는 비교 대상 아님
    const cycle = Math.floor((t - baseTime) / (CYCLE_DAYS * DAY_MS));
    (byCycle.get(cycle) ?? byCycle.set(cycle, []).get(cycle)!).push(r);
  }

  const checkpoints: Checkpoint<T>[] = [];
  for (const cycle of [...byCycle.keys()].sort((a, b) => a - b)) {
    const inCycle = byCycle.get(cycle)!;
    const rep =
      cycle === 0
        ? baselineResult
        : inCycle.slice().reverse().find((r) => r.reading_level !== "frustration");
    // 회차 안에 좌절 결과만 있으면 그 회차는 비교에서 뺀다(레벨 미스매치).
    if (!rep) continue;
    checkpoints.push({ cycle, weekLabel: weekLabel(cycle), result: rep, testCount: inCycle.length });
  }

  const baseline = checkpoints[0];
  const latest = checkpoints[checkpoints.length - 1];
  const previous = checkpoints.length >= 2 ? checkpoints[checkpoints.length - 2] : null;
  const hasComparison = checkpoints.length >= 2;

  const deltas: MetricDelta[] = PROGRESS_METRICS.map((m) => {
    const b = metricValue(baseline.result, m.key);
    const p = metricValue(previous?.result, m.key);
    const l = metricValue(latest.result, m.key);
    return {
      ...m,
      baseline: b,
      previous: p,
      latest: l,
      sinceBaseline: hasComparison ? diff(l, b) : null,
      sincePrevious: previous ? diff(l, p) : null,
    };
  });

  // 다음 테스트 회차: 지금이 속한 회차에 이미 신뢰 가능한 결과가 있으면 다음 회차, 아니면
  // 지금 회차. 좌절 결과만 있는 회차는 "아직 안 본 것"으로 취급해 더 쉬운 레벨 재시험을 유도한다.
  const nowCycle = Math.max(0, Math.floor((now.getTime() - baseTime) / (CYCLE_DAYS * DAY_MS)));
  const lastTestedCycle = latest.cycle;
  const nextCycle = lastTestedCycle >= nowCycle ? lastTestedCycle + 1 : nowCycle;
  const dueTime = baseTime + nextCycle * CYCLE_DAYS * DAY_MS;
  const dueDate = new Date(dueTime).toISOString();
  const daysLeft = Math.ceil((dueTime - now.getTime()) / DAY_MS);

  let due: DueStatus;
  if (daysLeft > DUE_SOON_DAYS) {
    due = { kind: "waiting", nextCycle, dueDate, daysLeft };
  } else if (daysLeft > -7) {
    due = { kind: "due", nextCycle, dueDate, daysLeft };
  } else {
    due = { kind: "overdue", nextCycle, dueDate, daysOverdue: -daysLeft };
  }

  return { baseline, checkpoints, latest, previous, deltas, due, hasComparison };
}

// 회차가 쌓이면 표가 너무 넓어지므로 기본은 기준·직전·최신만 보여준다.
export function keyCheckpoints<T extends ProgressResult>(checkpoints: Checkpoint<T>[]): Checkpoint<T>[] {
  return checkpoints.length <= 3 ? checkpoints : [checkpoints[0], ...checkpoints.slice(-2)];
}

export function formatMetric(v: number | null, digits: number, unit = "") {
  if (v == null) return "-";
  return `${digits ? v.toFixed(digits) : Math.round(v)}${unit}`;
}

export function formatDelta(v: number | null, digits: number) {
  if (v == null) return "-";
  const rounded = digits ? Number(v.toFixed(digits)) : Math.round(v);
  if (rounded === 0) return "±0";
  return `${rounded > 0 ? "+" : ""}${digits ? rounded.toFixed(digits) : rounded}`;
}

export function formatKstDate(iso: string) {
  return new Date(iso).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul" });
}

export function dueLabel(due: DueStatus): string {
  switch (due.kind) {
    case "no_baseline":
      return "첫 테스트 필요";
    case "waiting":
      return `${weekLabel(due.nextCycle)} 테스트 D-${due.daysLeft}`;
    case "due":
      return `${weekLabel(due.nextCycle)} 테스트 시기`;
    case "overdue":
      return `${weekLabel(due.nextCycle)} 테스트 ${due.daysOverdue}일 지남`;
  }
}

// 학부모용 한 줄 요약. 수치를 그대로 읽어주는 수준만 — 해석/처방은 AI 코멘트 몫.
export function summarizeProgress(report: ProgressReport): string {
  if (!report.baseline) return "아직 비교할 기준 테스트가 없습니다.";
  if (!report.hasComparison) {
    return `${formatKstDate(report.baseline.result.created_at)} 기준 테스트를 완료했습니다. 4주 뒤 테스트 결과와 비교해 드립니다.`;
  }
  const get = (k: MetricKey) => report.deltas.find((d) => d.key === k)?.sinceBaseline ?? null;
  const parts: string[] = [];
  const ar = get("final_ar");
  const wpm = get("wpm");
  const comp = get("comprehension");
  if (ar != null && Math.abs(ar) >= 0.1) parts.push(`AR 레벨 ${formatDelta(ar, 1)}`);
  if (wpm != null && Math.abs(wpm) >= 1) parts.push(`읽기 속도 ${formatDelta(wpm, 0)} WPM`);
  if (comp != null && Math.abs(comp) >= 1) parts.push(`이해도 ${formatDelta(comp, 0)}%p`);
  const period = report.latest!.weekLabel;
  if (parts.length === 0) return `기준 테스트 대비 ${period} 결과가 비슷한 수준을 유지하고 있습니다.`;
  return `기준 테스트 대비 ${period}에 ${parts.join(", ")} 변화가 있었습니다.`;
}
