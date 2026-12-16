// 共通イベント。CLIごとの stream-json をアダプタがこの形に変換して保存する（業務日誌の元データ）。
// 加えて、ダッシュボードへSSEで流すドメインイベントを定義する。
import { z } from "zod";
import {
  IsoDateTime, JobId, JobStatus, ProjectId, ProjectState, Runner, RunId, TicketId, WorkerId,
} from "./common.ts";

export const Usage = z.object({
  input_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
  cache_read_tokens: z.number().int().min(0).default(0),
  cost_usd: z.number().min(0).optional(),   // CLIが返す場合のみ
});
export type Usage = z.infer<typeof Usage>;

const base = {
  project_id: ProjectId,
  run_id: RunId.optional(),   // PMのラン
  job_id: JobId.optional(),   // ワーカーのジョブ（どちらか一方）
  seq: z.number().int().min(0),
  at: IsoDateTime,
};

/** ラン／ジョブ内のイベント（業務日誌） */
export const RunEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("run_started"), runner: Runner, session_id: z.string(), model: z.string() }),
  z.object({ ...base, type: z.literal("assistant_text"), text: z.string(), truncated: z.boolean() }),
  z.object({ ...base, type: z.literal("tool_call"), tool: z.string(), input_summary: z.string() }),
  z.object({ ...base, type: z.literal("tool_result"), tool: z.string(), ok: z.boolean(), output_summary: z.string() }),
  z.object({ ...base, type: z.literal("usage"), usage: Usage }),
  z.object({
    ...base, type: z.literal("run_finished"),
    exit_code: z.number().int().nullable(),
    usage: Usage.optional(),
    /** finish_run が呼ばれたか（呼ばれずに終われば stalled） */
    finish_called: z.boolean(),
  }),
  z.object({
    ...base, type: z.literal("error"),
    class: z.enum(["quota", "auth", "crash", "parse", "other"]),
    message: z.string(),
    retry_at: IsoDateTime.optional(),       // quota のときのリセット時刻
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;

/** ダッシュボードへのSSE（/api/events）。id は単調増加で Last-Event-ID 再接続に使う */
export const DomainEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("project_state"), project_id: ProjectId, from: ProjectState, to: ProjectState, reason: z.string() }),
  z.object({ type: z.literal("ticket_created"), ticket_id: TicketId, project_id: ProjectId }),
  z.object({ type: z.literal("ticket_updated"), ticket_id: TicketId, project_id: ProjectId, status: z.enum(["pending", "signing", "decided", "applied"]) }),
  z.object({ type: z.literal("job_updated"), job_id: JobId, project_id: ProjectId, worker: WorkerId, status: JobStatus, queue_position: z.number().int().optional() }),
  z.object({ type: z.literal("progress_reported"), project_id: ProjectId, milestone: z.number().int(), status: z.enum(["on_track", "at_risk", "blocked"]) }),
  z.object({ type: z.literal("run_event"), event: RunEvent }),   // 業務日誌の実況（購読時のみ）
  z.object({ type: z.literal("resource"), worker: WorkerId, queued: z.number().int(), running: z.number().int(), eta_s: z.number().int() }),
]);
export type DomainEvent = z.infer<typeof DomainEvent>;

/** 通知。サーバは抑制しない。抑制はクライアントが category と blocking で決める */
export const NotificationCategory = z.enum(["new_decision", "reminder", "failed", "completed"]);
export const Notification = z.object({
  id: z.string(),
  category: NotificationCategory,
  blocking: z.boolean(),
  project_id: ProjectId,
  ticket_id: TicketId.optional(),
  job_id: JobId.optional(),
  title: z.string(),        // 例：「Stepfret部 橘部長より稟議」
  body: z.string(),         // 本文は短く（E2E化後は件名のみ）
  created_at: IsoDateTime,
});
export type Notification = z.infer<typeof Notification>;
