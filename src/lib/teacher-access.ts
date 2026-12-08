import { supabaseAdmin } from "./supabase-admin";

// 선생님 본인 클래스에 소속된 학생 profile id 목록. 다른 학생 데이터 접근을 막는 권한 체크용.
export async function getTeacherStudentIds(teacherId: string): Promise<string[]> {
  const { data: classes } = await supabaseAdmin
    .from("classes")
    .select("id")
    .eq("teacher_id", teacherId);

  const classIds = (classes || []).map((c) => c.id);
  if (classIds.length === 0) return [];

  const { data: students } = await supabaseAdmin
    .from("profiles")
    .select("id")
    .in("class_id", classIds);

  return (students || []).map((s) => s.id);
}

// teacher는 본인 반 학생만, manager는 전체 허용.
export async function canAccessStudent(role: string, teacherId: string, studentId: string) {
  if (role === "manager") return true;
  return (await getTeacherStudentIds(teacherId)).includes(studentId);
}
