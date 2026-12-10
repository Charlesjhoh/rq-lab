"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { TrendingUp, User } from "lucide-react";
import { supabase } from "@/lib/supabase-client";
import GrowthTrendCharts from "@/components/ui/GrowthTrendCharts";
import ProgressComparison from "@/components/ProgressComparison";

type GrowthResult = {
  id: string;
  created_at: string;
  wpm: number;
  accuracy: number;
  comprehension: number;
  final_ar: number;
  pronunciation_accuracy: number | null;
  reading_level: string | null;
};

type Status = "loading" | "logged_out" | "error" | "ready";

function Message({ text, action }: { text: string; action?: { label: string; onClick: () => void } }) {
  return (
    <div className="rounded-3xl border border-slate-200 bg-white px-6 py-10 text-center shadow-sm">
      <p className="text-sm text-slate-600">{text}</p>
      {action && (
        <button
          onClick={action.onClick}
          className="mt-4 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-indigo-700"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

// 본인 성장 기록(4주 비교 + 추이 그래프). 항상 로그인한 본인 기록만 조회한다.
export default function GrowthPage() {
  const router = useRouter();
  const [status, setStatus] = useState<Status>("loading");
  const [results, setResults] = useState<GrowthResult[]>([]);
  const [studentName, setStudentName] = useState<string | null>(null);

  useEffect(() => {
    const load = async () => {
      const { data } = await supabase.auth.getSession();
      const uid = data.session?.user?.id;
      if (!uid) {
        setStatus("logged_out");
        return;
      }

      const [profileRes, resultsRes] = await Promise.all([
        supabase.from("profiles").select("student_name").eq("id", uid).maybeSingle(),
        supabase
          .from("reading_results")
          .select("id, created_at, wpm, accuracy, comprehension, final_ar, pronunciation_accuracy, reading_level")
          .eq("user_id", uid)
          .order("created_at", { ascending: false }),
      ]);

      if (resultsRes.error) {
        console.error("Error loading growth results:", resultsRes.error.message);
        setStatus("error");
        return;
      }
      setStudentName(profileRes.data?.student_name ?? null);
      setResults((resultsRes.data || []) as GrowthResult[]);
      setStatus("ready");
    };

    load().catch((err) => {
      console.error("Error loading growth page:", err);
      setStatus("error");
    });
  }, []);

  return (
    <div className="min-h-screen w-full bg-slate-50 px-4 py-10 sm:py-14">
      <div className="mx-auto w-full max-w-3xl space-y-5">
        <div className="rounded-3xl border border-slate-200 bg-gradient-to-br from-slate-900 to-slate-800 px-6 py-8 shadow-sm sm:px-10">
          <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-widest text-indigo-300">
            <TrendingUp className="h-4 w-4" aria-hidden={true} />
            Growth Report
          </div>
          <h1 className="mt-3 text-2xl font-semibold text-white sm:text-3xl">성장 리포트</h1>
          {studentName && (
            <div className="mt-4 inline-flex items-center gap-2 rounded-full bg-white/10 px-4 py-1.5 text-sm font-medium text-white">
              <User className="h-4 w-4 text-indigo-300" aria-hidden={true} />
              {studentName}
            </div>
          )}
        </div>

        {status === "loading" && <Message text="성장 기록을 불러오고 있습니다..." />}
        {status === "logged_out" && (
          <Message text="로그인이 필요합니다." action={{ label: "로그인하기", onClick: () => router.push("/login") }} />
        )}
        {status === "error" && (
          <Message
            text="성장 기록을 불러오지 못했습니다."
            action={{ label: "다시 시도", onClick: () => window.location.reload() }}
          />
        )}
        {status === "ready" && results.length === 0 && (
          <Message
            text="아직 테스트 기록이 없습니다. 첫 테스트를 보면 4주마다 성장을 비교해 드려요."
            action={{ label: "테스트 시작하기", onClick: () => router.push("/reading-test") }}
          />
        )}
        {status === "ready" && results.length > 0 && (
          <>
            <ProgressComparison results={results} audience="parent" />
            <GrowthTrendCharts results={results} />
          </>
        )}
      </div>
    </div>
  );
}
