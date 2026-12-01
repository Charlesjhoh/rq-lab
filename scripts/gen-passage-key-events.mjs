/**
 * 지문별 이해도 채점 체크리스트(핵심 사건 목록)를 생성해 data/passage-key-events.json에 고정한다.
 * /api/comprehension이 이 파일을 읽어 채점한다 — src/lib/comprehension-scoring.mjs 참고.
 *
 * 이미 있는 지문은 건드리지 않고(채점 기준이 흔들리지 않게) 새/수정된 지문만 추가한다.
 * 전부 다시 뽑으려면 --all.
 *
 *   node scripts/gen-passage-key-events.mjs [--all]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { passageKey, extractKeyEvents } from "../src/lib/comprehension-scoring.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
for (const line of fs.readFileSync(path.join(ROOT, ".env.local"), "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, "");
}

const OUT = path.join(ROOT, "data", "passage-key-events.json");
const all = process.argv.includes("--all");
const existing = !all && fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : {};

const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const { data: passages, error } = await sb.from("passages").select("id,title,content");
if (error) throw error;

const todo = passages.filter((p) => p.content && !existing[passageKey(p.content)]);
console.log(`passages ${passages.length}, already ${Object.keys(existing).length}, to generate ${todo.length}`);

const out = { ...existing };
let i = 0;
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (i < todo.length) {
      const p = todo[i++];
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const events = await extractKeyEvents(process.env.OPENAI_API_KEY, p.content);
          out[passageKey(p.content)] = { id: p.id, title: p.title ?? null, events };
          break;
        } catch (e) {
          if (attempt === 2) console.error("실패:", p.id, e.message);
        }
      }
    }
  })
);

// 키 순서 고정(diff 안정)
const sorted = Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(OUT, JSON.stringify(sorted, null, 1) + "\n");
console.log(`wrote ${Object.keys(sorted).length} → ${path.relative(ROOT, OUT)}`);
