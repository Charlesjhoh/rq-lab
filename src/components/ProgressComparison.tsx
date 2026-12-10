"use client";

import { useState } from "react";
import { CalendarClock, TrendingUp, ArrowUpRight, ArrowDownRight, Minus } from "lucide-react";
import {
  buildProgressReport,
  dueLabel,
  formatDelta,
  formatKstDate,
  formatMetric,
  keyCheckpoints,
  summarizeProgress,
  type ProgressResult,
} from "@/lib/progress-report";

type Props = {
  results: ProgressResult[];
  // 선생님 화면에서 발송 버튼 등 추가 액션을 끼워 넣기 위한 슬롯
  actions?: React.ReactNode;
  audience?: "teacher" | "parent";
};

function DeltaBadge({ value, digits }: { value: number | null; digits: number }) {
  if (value == null) return <span className="text-slate-300">-</span>;
  const text = formatDelta(value, digits);
  const up = text.startsWith("+");
  const flat = text === "±0";
  const cls = flat ? "text-slate-500" : up ? "text-emerald-600" : "text-rose-600";
  const Icon = flat ? Minus : up ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={`inline-flex items-center gap-0.5 font-semibold tabular-nums ${cls}`}>
      <Icon className="h-3.5 w-3.5" aria-hidden={true} />
      {text}
    </span>
  );
}

export default function ProgressComparison({ results, actions, audience = "teacher" }: Props) {
  const [showAll, setShowAll] = useState(false);
  const report = buildProgressReport(results);
  const columns = showAll ? report.checkpoints : keyCheckpoints(report.checkpoints);
  const canExpand = report.checkpoints.length > keyCheckpoints(report.checkpoints).length;
  const due = report.due;
  const dueCls =
    due.kind === "overdue"
      ? "bg-rose-100 text-rose-700"
      : due.kind === "due" || due.kind === "no_baseline"
      ? "bg-amber-100 text-amber-800"
      : "bg-slate-100 text-slate-600";

  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-5 py-4">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <TrendingUp className="h-4 w-4 text-indigo-500" aria-hidden={true} />
          4주 성장 비교 리포트
        </h3>
        <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium ${dueCls}`}>
          <CalendarClock className="h-3 w-3" aria-hidden={true} />
          {dueLabel(due)}
          {due.kind !== "no_baseline" && ` (${formatKstDate(due.dueDate)})`}
        </span>
      </div>

      <div className="px-5 py-4">
        <p className="text-sm leading-relaxed text-slate-700">{summarizeProgress(report)}</p>

        {report.checkpoints.length > 0 && (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[420px] text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-xs text-slate-500">
                  <th className="whitespace-nowrap py-2 text-left font-medium">항목</th>
                  {columns.map((c) => (
                    <th key={c.cycle} className="whitespace-nowrap py-2 pl-5 text-right font-medium">
                      {c.weekLabel}
                      <div className="font-normal text-slate-400">{formatKstDate(c.result.created_at)}</div>
                    </th>
                  ))}
                  {report.hasComparison && <th className="whitespace-nowrap py-2 pl-5 text-right font-medium">기준 대비</th>}
                  {report.checkpoints.length >= 3 && <th className="whitespace-nowrap py-2 pl-5 text-right font-medium">직전 대비</th>}
                </tr>
              </thead>
              <tbody>
                {report.deltas.map((d) => (
                  <tr key={d.key} className="border-b border-slate-50 last:border-0">
                    <td className="whitespace-nowrap py-2 text-slate-600">{d.label}</td>
                    {columns.map((c) => {
                      const v = c.result[d.key];
                      return (
                        <td key={c.cycle} className="whitespace-nowrap py-2 pl-5 text-right tabular-nums text-slate-900">
                          {formatMetric(typeof v === "number" ? v : null, d.digits, d.unit)}
                        </td>
                      );
                    })}
                    {report.hasComparison && (
                      <td className="whitespace-nowrap py-2 pl-5 text-right">
                        <DeltaBadge value={d.sinceBaseline} digits={d.digits} />
                      </td>
                    )}
                    {report.checkpoints.length >= 3 && (
                      <td className="whitespace-nowrap py-2 pl-5 text-right">
                        <DeltaBadge value={d.sincePrevious} digits={d.digits} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {canExpand && (
          <button
            type="button"
            onClick={() => setShowAll(!showAll)}
            className="mt-2 text-xs font-semibold text-indigo-600 hover:text-indigo-700"
          >
            {showAll ? "간단히 보기" : `전체 회차 보기 (${report.checkpoints.length}회)`}
          </button>
        )}

        <p className="mt-3 text-xs leading-relaxed text-slate-400">
          {audience === "teacher"
            ? "첫 테스트를 기준으로 4주(28일)마다 회차를 나눠, 회차별 가장 최근의 신뢰 가능한 결과를 비교합니다. 지문이 너무 어려웠던(좌절) 결과는 비교에서 제외됩니다."
            : "첫 테스트를 기준으로 4주마다 결과를 비교해 드립니다. 지문이 너무 어려웠던 결과는 비교에서 제외됩니다."}
        </p>

        {actions && <div className="mt-4">{actions}</div>}
      </div>
    </div>
  );
}
