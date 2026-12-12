// 部（プロジェクト）単位の状態遷移。副作用は持たず、次の状態と「やること（Effect）」を返す純粋関数。
// スーパーバイザは Effect を実行し、その結果を再びイベントとして入れる。
import type { ProjectState } from "@ringi/core";

export type Inject = "decisions" | "memo" | "nudge" | "continue";

export type MachineEvent =
  | { type: "start" }                                  // 社長が業務開始（idle / done から）
  | { type: "finish_continue" }                        // finish_run(continue)
  | { type: "finish_blocked" }                         // finish_run(blocked)
  | { type: "finish_done" }                            // finish_run(done)
  | { type: "exited_without_finish" }                  // finish_run を呼ばずに正常終了
  | { type: "report_timeout" }                         // stall_timeout_min 日報なし（ラン実行中）
  | { type: "job_settled" }                            // その部のジョブが done / failed / cancelled になった
  | { type: "quota_hit"; resetAt?: string }            // 利用上限
  | { type: "quota_reset" }                            // リセット時刻到来
  | { type: "crashed"; message: string }               // 異常終了・認証切れ
  | { type: "decisions_ready" }                        // 待っていた稟議がすべて決裁された
  | { type: "user_pause" }
  | { type: "user_resume" }
  | { type: "user_stop" };

export type Effect =
  | { type: "launch"; mode: "new" | "resume"; inject: Inject | null }
  | { type: "interrupt_run" }                          // 実行中のPMプロセスに SIGINT（セッションは残る）
  | { type: "schedule"; at: string; event: MachineEvent }
  | { type: "notify"; category: "failed" | "completed" }
  | { type: "reset_nudges" };

export interface Context {
  /** 未決の blocking 稟議の件数（decided / applied 以外で、その部の blocking=all） */
  pendingBlockingTickets: number;
  /** 未注入の決裁があるか */
  hasUnappliedDecisions: boolean;
  /** 未注入の伝言メモがあるか */
  hasPendingMemos: boolean;
  nudgeCount: number;
  /** 連絡途絶からの自動催促の上限。超えたら failed（事故報告） */
  maxNudges: number;
  /** 実行中の PM ランがある */
  activeRun: boolean;
  /** その部の queued / running のジョブ数 */
  outstandingJobs: number;
  /** paused に入る前の状態 */
  pausedFrom?: ProjectState;
  /** quota のリセット時刻が不明なときの再試行間隔 */
  quotaRetryAt: string;
}

export interface Transition {
  next: ProjectState;
  effects: Effect[];
  reason: string;
}

/** 再開時に何を注入するか（優先：決裁 → 伝言メモ → 指定値） */
function resumeInject(ctx: Context, fallback: Inject): Inject {
  if (ctx.hasUnappliedDecisions) return "decisions";
  if (ctx.hasPendingMemos) return "memo";
  return fallback;
}

const stay = (s: ProjectState, reason: string): Transition => ({ next: s, effects: [], reason });

/** ランの結果として届くイベント */
const RUN_OUTCOMES = new Set<MachineEvent["type"]>([
  "finish_continue", "finish_blocked", "finish_done",
  "exited_without_finish", "report_timeout", "quota_hit", "crashed",
]);

export function transition(state: ProjectState, ev: MachineEvent, ctx: Context): Transition {
  // ── 社長の操作は状態を問わず優先 ─────────────────────
  if (ev.type === "user_stop") {
    const effects: Effect[] = ctx.activeRun ? [{ type: "interrupt_run" }] : [];
    return { next: "idle", effects: [...effects, { type: "reset_nudges" }], reason: "user_stop" };
  }
  if (ev.type === "user_pause") {
    if (state === "paused" || state === "idle" || state === "done") return stay(state, "pause_ignored");
    const effects: Effect[] = ctx.activeRun ? [{ type: "interrupt_run" }] : [];
    return { next: "paused", effects, reason: "user_pause" };
  }

  switch (state) {
    case "idle":
    case "done":
      if (ev.type === "start") {
        return { next: "running", effects: [{ type: "launch", mode: "new", inject: null }, { type: "reset_nudges" }], reason: "start" };
      }
      return stay(state, `ignored:${ev.type}`);

    case "running":
      switch (ev.type) {
        case "finish_continue":
          // ジョブが残っている間は再開を保留（P2）。ジョブが1件終わるたびに job_settled が届く
          if (ctx.outstandingJobs > 0) {
            return { next: "running", effects: [{ type: "reset_nudges" }], reason: "finish_run(continue):waiting_jobs" };
          }
          return {
            next: "running",
            effects: [{ type: "reset_nudges" }, { type: "launch", mode: "resume", inject: resumeInject(ctx, "continue") }],
            reason: "finish_run(continue)",
          };
        case "job_settled":
          if (ctx.activeRun) return stay(state, "ignored:job_settled");
          return { next: "running", effects: [{ type: "launch", mode: "resume", inject: resumeInject(ctx, "continue") }], reason: "job_settled" };
        case "finish_blocked":
          // 決裁がすでに揃っていれば（一括決裁など）待たずに再開
          if (ctx.pendingBlockingTickets === 0 && ctx.hasUnappliedDecisions) {
            return { next: "running", effects: [{ type: "launch", mode: "resume", inject: "decisions" }], reason: "finish_run(blocked)+already_decided" };
          }
          return { next: "awaiting_decision", effects: [{ type: "reset_nudges" }], reason: "finish_run(blocked)" };
        case "finish_done":
          return { next: "done", effects: [{ type: "notify", category: "completed" }], reason: "finish_run(done)" };
        case "exited_without_finish": {
          if (ctx.nudgeCount >= ctx.maxNudges) {
            return { next: "failed", effects: [{ type: "notify", category: "failed" }], reason: "exited_without_finish:nudge_limit" };
          }
          // stalled に入り、即座に催促付きで再開する（stalled → running は nudge_sent で戻る）
          return { next: "stalled", effects: [{ type: "launch", mode: "resume", inject: "nudge" }], reason: ev.type };
        }
        case "report_timeout":
          // 割り込みだけ送る。催促ランの起動は、割り込んだランの終了（exited_without_finish）を待ってから
          if (ctx.nudgeCount >= ctx.maxNudges) {
            return { next: "failed", effects: [{ type: "interrupt_run" }, { type: "notify", category: "failed" }], reason: "report_timeout:nudge_limit" };
          }
          return { next: "stalled", effects: [{ type: "interrupt_run" }], reason: ev.type };
        case "quota_hit":
          return {
            next: "waiting_quota",
            effects: [{ type: "schedule", at: ev.resetAt ?? ctx.quotaRetryAt, event: { type: "quota_reset" } }],
            reason: "quota_hit",
          };
        case "crashed":
          return { next: "failed", effects: [{ type: "notify", category: "failed" }], reason: `crashed:${ev.message}` };
        default:
          return stay(state, `ignored:${ev.type}`);
      }

    case "stalled":
      // 催促ラン（inject=nudge）の実行中は stalled のまま表示し、そのランの結果は running と同じ規則で処理する。
      // nudge のランを起動するたびにスーパーバイザが nudgeCount を +1 する。
      if (RUN_OUTCOMES.has(ev.type)) return transition("running", ev, ctx);
      return stay(state, `ignored:${ev.type}`);

    case "awaiting_decision":
      if (ev.type === "decisions_ready") {
        return { next: "running", effects: [{ type: "launch", mode: "resume", inject: "decisions" }], reason: "decisions_ready" };
      }
      return stay(state, `ignored:${ev.type}`);

    case "waiting_quota":
      if (ev.type === "quota_reset") {
        return { next: "running", effects: [{ type: "launch", mode: "resume", inject: resumeInject(ctx, "continue") }], reason: "quota_reset" };
      }
      return stay(state, `ignored:${ev.type}`);

    case "paused":
      if (ev.type === "user_resume") {
        // 決裁待ちのまま止めた場合や、未決の blocking 稟議が残っている場合は決裁待ちへ戻す
        if (ctx.pendingBlockingTickets > 0) {
          return { next: "awaiting_decision", effects: [], reason: "user_resume:still_blocked" };
        }
        return { next: "running", effects: [{ type: "launch", mode: "resume", inject: resumeInject(ctx, "continue") }], reason: "user_resume" };
      }
      return stay(state, `ignored:${ev.type}`);

    case "failed":
      if (ev.type === "user_resume") {
        return {
          next: "running",
          effects: [{ type: "reset_nudges" }, { type: "launch", mode: "resume", inject: resumeInject(ctx, "continue") }],
          reason: "user_resume_after_failure",
        };
      }
      return stay(state, `ignored:${ev.type}`);
  }
}
