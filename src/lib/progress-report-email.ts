// 4주 성장 비교 리포트 이메일 본문 + 발송.
//
// 새 npm 의존성 없이 Resend REST API를 fetch로 직접 호출한다. RESEND_API_KEY /
// PROGRESS_REPORT_FROM이 없으면 발송하지 않고 isEmailConfigured()가 false를 반환 —
// 선생님 화면은 이 경우 "메일 미설정" 안내만 띄우고 리포트 화면 보기는 그대로 동작한다.

import {
  formatDelta,
  formatKstDate,
  formatMetric,
  keyCheckpoints,
  summarizeProgress,
  type ProgressReport,
} from "./progress-report";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://app.readeb.com";

export function isEmailConfigured() {
  return !!process.env.RESEND_API_KEY && !!process.env.PROGRESS_REPORT_FROM;
}

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function renderProgressReportEmail(opts: {
  studentName: string;
  teacherName: string | null;
  report: ProgressReport;
}) {
  const { studentName, teacherName, report } = opts;
  const latest = report.latest!;
  const subject = `[Read English Better] ${studentName} 학생 ${latest.weekLabel} 성장 비교 리포트`;

  const cols = keyCheckpoints(report.checkpoints);
  const head = cols
    .map(
      (c) =>
        `<th style="padding:8px;text-align:right;font-weight:600;color:#475569">${esc(c.weekLabel)}<br><span style="font-weight:400;color:#94a3b8;font-size:12px">${formatKstDate(c.result.created_at)}</span></th>`
    )
    .join("");
  const rows = report.deltas
    .map((d) => {
      const cells = cols
        .map((c) => {
          const v = c.result[d.key];
          return `<td style="padding:8px;text-align:right;color:#0f172a">${formatMetric(typeof v === "number" ? v : null, d.digits, d.unit)}</td>`;
        })
        .join("");
      const delta = formatDelta(d.sinceBaseline, d.digits);
      const color = delta.startsWith("+") ? "#059669" : delta.startsWith("-") && delta !== "-" ? "#e11d48" : "#64748b";
      return `<tr style="border-top:1px solid #f1f5f9"><td style="padding:8px;color:#475569">${esc(d.label)}</td>${cells}<td style="padding:8px;text-align:right;font-weight:700;color:${color}">${delta}</td></tr>`;
    })
    .join("");

  const html = `<!DOCTYPE html><html><body style="margin:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Malgun Gothic',sans-serif">
<div style="max-width:600px;margin:0 auto;padding:24px">
  <div style="background:#0f172a;border-radius:16px;padding:24px;color:#fff">
    <div style="font-size:12px;letter-spacing:2px;color:#a5b4fc">READ ENGLISH BETTER · 4주 성장 리포트</div>
    <div style="font-size:22px;font-weight:700;margin-top:8px">${esc(studentName)} 학생의 ${esc(latest.weekLabel)} 결과</div>
  </div>
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;margin-top:16px">
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334155">${esc(summarizeProgress(report))}</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      <thead><tr><th style="padding:8px;text-align:left;color:#475569">항목</th>${head}<th style="padding:8px;text-align:right;color:#475569">기준 대비</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${
      latest.result && (latest.result as { ai_comment?: string }).ai_comment
        ? `<div style="margin-top:16px;background:#f1f5f9;border-radius:12px;padding:16px;font-size:14px;line-height:1.6;color:#334155"><b>최근 테스트 코멘트</b><br>${esc((latest.result as { ai_comment?: string }).ai_comment!)}</div>`
        : ""
    }
    <a href="${APP_URL}/growth" style="display:inline-block;margin-top:20px;background:#4f46e5;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600;font-size:14px">성장 리포트에서 자세히 보기</a>
    <p style="margin:16px 0 0;font-size:12px;color:#94a3b8;line-height:1.6">첫 테스트를 기준으로 4주마다 결과를 비교합니다. 지문이 너무 어려웠던 결과는 비교에서 제외됩니다.${
      report.due.kind !== "no_baseline" ? ` 다음 테스트 예정일: ${formatKstDate(report.due.dueDate)}` : ""
    }</p>
  </div>
  <p style="text-align:center;font-size:12px;color:#94a3b8;margin-top:16px">${teacherName ? `${esc(teacherName)} 선생님이 보낸 리포트입니다. · ` : ""}Read English Better</p>
</div></body></html>`;

  return { subject, html };
}

export async function sendEmail(to: string, subject: string, html: string) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: process.env.PROGRESS_REPORT_FROM, to: [to], subject, html }),
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`메일 발송 실패 (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { id?: string };
  return data.id ?? null;
}
