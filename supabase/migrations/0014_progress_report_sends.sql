-- 4주 성장 비교 리포트 이메일 발송 이력.
-- Supabase SQL Editor에서 직접 실행하세요 (레포에 마이그레이션 도구가 없어 자동 적용이 안 됩니다).
--
-- 같은 학생의 같은 회차(cycle) 리포트를 실수로 두 번 보내지 않도록 막고, 선생님 화면에
-- "발송됨" 상태를 보여주기 위한 테이블. 재발송은 API에서 force 플래그로만 허용한다.

create table if not exists progress_report_sends (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references auth.users(id),
  sent_by uuid not null references auth.users(id),
  cycle int not null,
  latest_result_id text,
  sent_to text not null,
  provider_message_id text,
  created_at timestamptz not null default now()
);

create index if not exists progress_report_sends_student_idx
  on progress_report_sends(student_id, cycle);

alter table progress_report_sends enable row level security;
-- 정책 없음: service-role 서버 라우트(/api/teacher/progress-report)만 접근.
