"use client";

import "./globals.css";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase-client";
import { useEffect, useState } from "react";
import { BookOpen, FileText, LogOut, LogIn, Wallet, Users, BarChart3, School, TrendingUp } from "lucide-react";
import Footer from "./components/Footer";

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();

  const [userId, setUserId] = useState<string | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [teacherApproved, setTeacherApproved] = useState(false);

  const handleLogout = async () => {
    await supabase.auth.signOut();
    setUserId(null);
    setRole(null);
    setTeacherApproved(false);
    router.replace("/login");
  };

  const loadRole = async (uid: string) => {
    const { data } = await supabase.from("profiles").select("role, teacher_status").eq("id", uid).maybeSingle();
    setRole(data?.role || null);
    setTeacherApproved(data?.teacher_status === "approved");
  };

useEffect(() => {
  const getSession = async () => {
    const { data } = await supabase.auth.getSession();
    const session = data.session;

    if (session?.user) {
      setUserId(session.user.id);
      loadRole(session.user.id);
    }
  };

  getSession();

  // 🔥 로그인 상태 변화 감지 (이거 중요)
  const { data: listener } = supabase.auth.onAuthStateChange(
    (_event, session) => {
      if (session?.user) {
        setUserId(session.user.id);
        loadRole(session.user.id);
      } else {
        setUserId(null);
        setRole(null);
      }
    }
  );

  return () => {
    listener.subscription.unsubscribe();
  };
}, []);
  return (
    <html lang="en" className="bg-slate-50">
      <head>
        <title>Read English Better · 영어 리딩 AI 분석</title>
        <meta name="description" content="Read English Better — 영어 리딩 AI 분석. 영어 읽기 테스트와 발음·유창성 분석 리포트." />
        <meta property="og:site_name" content="Read English Better" />
        <meta property="og:title" content="Read English Better · 영어 리딩 AI 분석" />
      </head>
      <body className="bg-slate-50">
        {/* 상단 바 */}
        <header className="sticky top-0 z-50 border-b border-slate-200 bg-white/80 backdrop-blur-md">
          <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4 sm:px-6">
            <button
              onClick={() => router.push("/")}
              className="flex shrink-0 items-center gap-2.5"
            >
              <span className="hidden h-9 w-9 items-center justify-center rounded-xl bg-slate-900 text-white sm:flex">
                <BookOpen className="h-5 w-5" aria-hidden={true} />
              </span>
              <span className="flex flex-col items-start whitespace-nowrap leading-tight">
                <span className="text-sm font-semibold tracking-tight text-slate-900 sm:text-base">
                  Read English Better
                </span>
                <span className="text-[11px] font-medium text-slate-500 sm:text-xs">영어 리딩 AI 분석</span>
              </span>
            </button>

            <nav className="flex min-w-0 items-center gap-1 overflow-x-auto whitespace-nowrap sm:gap-2 [&>button]:shrink-0">
              <button
                onClick={() => {
                  if (!userId) {
                    router.push("/login");
                    return;
                  }
                  router.push(`/report?user_id=${userId}`);
                }}
                className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
              >
                <FileText className="h-4 w-4" aria-hidden={true} />
                리포트
              </button>

              <button
                onClick={() => router.push(userId ? "/growth" : "/login")}
                className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
              >
                <TrendingUp className="h-4 w-4" aria-hidden={true} />
                성장 리포트
              </button>

              {userId && (
                <button
                  onClick={() => router.push("/mypage")}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
                >
                  <Wallet className="h-4 w-4" aria-hidden={true} />
                  마이페이지
                </button>
              )}

              {(role === "manager" || (role === "teacher" && teacherApproved)) && (
                <button
                  onClick={() => router.push("/teacher")}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
                >
                  <Users className="h-4 w-4" aria-hidden={true} />
                  선생님
                </button>
              )}

              {role === "teacher" && teacherApproved && (
                <button
                  onClick={() => router.push("/teacher/classes")}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
                >
                  <School className="h-4 w-4" aria-hidden={true} />
                  클래스 관리
                </button>
              )}

              {role === "teacher" && !teacherApproved && (
                <button
                  onClick={() => router.push("/teacher/pending")}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium text-amber-600 transition-colors hover:bg-amber-50"
                >
                  <Users className="h-4 w-4" aria-hidden={true} />
                  승인 대기 중
                </button>
              )}

              {role === "manager" && (
                <button
                  onClick={() => router.push("/manager")}
                  className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
                >
                  <BarChart3 className="h-4 w-4" aria-hidden={true} />
                  매니저
                </button>
              )}

              {userId ? (
                <button
                  onClick={handleLogout}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900"
                >
                  <LogOut className="h-4 w-4" aria-hidden={true} />
                  로그아웃
                </button>
              ) : (
                <button
                  onClick={() => router.push("/login")}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-700"
                >
                  <LogIn className="h-4 w-4" aria-hidden={true} />
                  로그인
                </button>
              )}
            </nav>
          </div>
        </header>

        {/* 기존 페이지 */}
        {children}

        <Footer />
      </body>
    </html>
  );
}
