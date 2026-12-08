export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin, requireRole } from '@/lib/supabase-admin';
import { canAccessStudent } from '@/lib/teacher-access';
import { buildProgressReport } from '@/lib/progress-report';
import { isEmailConfigured, renderProgressReportEmail, sendEmail } from '@/lib/progress-report-email';

const RESULT_COLUMNS =
  'id, created_at, wpm, accuracy, comprehension, final_ar, pronunciation_accuracy, reading_level, tested_level, ai_comment';

// GET: 발송 이력 + 메일 설정 여부 (리포트 숫자 자체는 클라이언트가 이미 가진 결과로 계산)
export async function GET(req: NextRequest) {
  const auth = await requireRole(req.headers.get('Authorization'), ['teacher', 'manager']);
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const userId = req.nextUrl.searchParams.get('userId');
  if (!userId) return NextResponse.json({ error: 'userId가 필요합니다.' }, { status: 400 });
  if (!(await canAccessStudent(auth.role, auth.user.id, userId))) {
    return NextResponse.json({ error: '접근 권한이 없습니다.' }, { status: 403 });
  }

  const { data: sends, error } = await supabaseAdmin
    .from('progress_report_sends')
    .select('cycle, sent_to, created_at')
    .eq('student_id', userId)
    .order('created_at', { ascending: false });

  return NextResponse.json({
    emailConfigured: isEmailConfigured(),
    sends: sends || [],
    // 마이그레이션 0014 미적용이면 이력 조회만 실패 — 화면은 계속 동작하게 둔다.
    historyAvailable: !error,
  });
}

// POST: { userId, force? } — 해당 학생의 최신 회차 비교 리포트를 등록된 이메일로 발송
export async function POST(req: NextRequest) {
  const auth = await requireRole(req.headers.get('Authorization'), ['teacher', 'manager']);
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = await req.json().catch(() => ({}));
  const userId: string | undefined = body?.userId;
  const force = body?.force === true;
  if (!userId) return NextResponse.json({ error: 'userId가 필요합니다.' }, { status: 400 });
  if (!(await canAccessStudent(auth.role, auth.user.id, userId))) {
    return NextResponse.json({ error: '접근 권한이 없습니다.' }, { status: 403 });
  }

  if (!isEmailConfigured()) {
    return NextResponse.json(
      { error: '메일 발송이 아직 설정되지 않았습니다. (RESEND_API_KEY / PROGRESS_REPORT_FROM)' },
      { status: 503 }
    );
  }

  const [{ data: student }, { data: teacher }, { data: results, error: resultsError }] = await Promise.all([
    supabaseAdmin.from('profiles').select('student_name, email').eq('id', userId).maybeSingle(),
    supabaseAdmin.from('profiles').select('display_name').eq('id', auth.user.id).maybeSingle(),
    supabaseAdmin.from('reading_results').select(RESULT_COLUMNS).eq('user_id', userId),
  ]);

  if (resultsError) return NextResponse.json({ error: resultsError.message }, { status: 500 });
  if (!student?.email) {
    return NextResponse.json({ error: '이 학생 계정에 등록된 이메일이 없습니다.' }, { status: 400 });
  }

  const report = buildProgressReport(results || []);
  if (!report.latest) {
    return NextResponse.json({ error: '아직 비교할 테스트 결과가 없습니다.' }, { status: 400 });
  }

  if (!force) {
    const { data: prior } = await supabaseAdmin
      .from('progress_report_sends')
      .select('created_at')
      .eq('student_id', userId)
      .eq('cycle', report.latest.cycle)
      .limit(1)
      .maybeSingle();
    if (prior) {
      return NextResponse.json(
        { error: `${report.latest.weekLabel} 리포트는 이미 발송했습니다.`, alreadySent: true },
        { status: 409 }
      );
    }
  }

  const { subject, html } = renderProgressReportEmail({
    studentName: student.student_name || '학생',
    teacherName: teacher?.display_name ?? null,
    report,
  });

  let messageId: string | null;
  try {
    messageId = await sendEmail(student.email, subject, html);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }

  const { error: logError } = await supabaseAdmin.from('progress_report_sends').insert({
    student_id: userId,
    sent_by: auth.user.id,
    cycle: report.latest.cycle,
    latest_result_id: String(report.latest.result.id),
    sent_to: student.email,
    provider_message_id: messageId,
  });
  if (logError) console.error('progress_report_sends insert failed:', logError.message);

  return NextResponse.json({ ok: true, sentTo: student.email, cycle: report.latest.cycle });
}
