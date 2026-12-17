// 3アダプタ共通の小さな部品（seq/at 付きのイベント生成と終了分類）
import type { RunEvent } from "@ringi/core";
import type { ExitClass, ParseContext } from "./types.ts";

/** 書き込みのある課のワーカーに常に許す、読むだけのコマンド（ADR-051） */
export const WORKER_READ_COMMANDS = ["git status", "git log", "git diff", "git show", "ls", "pwd"];
/** どの部でもワーカーに許さないコマンド。allowCommands より優先する */
export const WORKER_DENY_COMMANDS = ["git push", "sudo", "curl", "wget", "rm -rf"];

export function baseFields(ctx: ParseContext): { project_id: string; run_id?: string; job_id?: string; seq: number; at: string } {
  const f: { project_id: string; run_id?: string; job_id?: string; seq: number; at: string } = {
    project_id: ctx.projectId,
    seq: ctx.nextSeq(),
    at: ctx.now(),
  };
  if (ctx.runId !== undefined) f.run_id = ctx.runId;
  if (ctx.jobId !== undefined) f.job_id = ctx.jobId;
  return f;
}

/** 1行の JSON オブジェクト。空行・JSON でない行・オブジェクトでないものは undefined */
export function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const t = line.trim();
  if (t === "") return undefined;
  try {
    const v = JSON.parse(t) as unknown;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // JSON でない行は捨てる
  }
  return undefined;
}

/** 先頭 n 文字に切る */
export function cut(s: string, n: number): string {
  return s.slice(0, n);
}

/** assistant_text イベント。4000 字を超えたら切って truncated: true */
export function textEvent(ctx: ParseContext, text: string): RunEvent {
  const truncated = text.length > 4000;
  return { ...baseFields(ctx), type: "assistant_text", text: cut(text, 4000), truncated };
}

/** message（と任意で status）から error の種類を判定。quota を auth より先に見る */
export function errorClassOf(message: string, status?: number | null): "quota" | "auth" | "other" {
  if (status === 429 || /quota|rate limit|usage limit|RESOURCE_EXHAUSTED|429/i.test(message)) return "quota";
  if (status === 401 || status === 403 || /unauthorized|login|auth/i.test(message)) return "auth";
  return "other";
}

/** "Resets in 134h27m33s"（h / m / s は省略可）を now に足した ISO 文字列。なければ undefined */
export function parseResetsIn(message: string, now: string): string | undefined {
  const m = /Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i.exec(message);
  if (!m) return undefined;
  const [, h, min, s] = m;
  if (h === undefined && min === undefined && s === undefined) return undefined;
  const ms = (Number(h ?? 0) * 3600 + Number(min ?? 0) * 60 + Number(s ?? 0)) * 1000;
  return new Date(new Date(now).getTime() + ms).toISOString();
}

/** イベントと終了コードから ExitClass を決める（DESIGN-D4.md §9.1） */
export function classifyCommon(exitCode: number | null, stderrTail: string, events: RunEvent[]): ExitClass {
  for (const e of events) {
    if (e.type === "error" && e.class === "quota") {
      return e.retry_at !== undefined ? { kind: "quota", resetAt: e.retry_at } : { kind: "quota" };
    }
  }
  for (const e of events) {
    if (e.type === "error" && e.class === "auth") return { kind: "auth" };
  }
  if (exitCode === 0) return { kind: "ok" };
  const cls = errorClassOf(stderrTail);
  if (cls === "quota") return { kind: "quota" };
  if (cls === "auth") return { kind: "auth" };
  const lines = stderrTail.split("\n").filter((l) => l.trim() !== "");
  const last = lines.length > 0 ? lines[lines.length - 1]! : undefined;
  let eventErr: string | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "error" && e.message.trim() !== "") {
      eventErr = e.message;
      break;
    }
  }
  return { kind: "crash", message: last ?? eventErr ?? `exit ${exitCode}` };
}
