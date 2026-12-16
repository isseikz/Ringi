// PMに公開する統括MCPツール6本の入出力。
// 送信元プロジェクトは接続トークンで判定するため、入力に project_id は含めない。
import { z } from "zod";
import { IsoDateTime, JobId, JobStatus, KindId, TicketId, WorkerId } from "./common.ts";
import { Blocking, Confidence, Impact, TicketBody } from "./ticket.ts";

// ── report_progress（日報） ─────────────────────────────
export const ReportProgressInput = z.object({
  milestone: z.number().int().positive(),
  status: z.enum(["on_track", "at_risk", "blocked"]),
  done: z.array(z.string()),
  next: z.array(z.string()),
  blockers: z.array(z.string()).default([]),
});
export const ReportProgressOutput = z.object({ ok: z.literal(true) });

// ── escalate（稟議書の起案） ────────────────────────────
export const EscalateAttachmentInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("image"),
    /** リポジトリ内の相対パス（ローカル実行系／Runner がアップロードして url に差し替える） */
    path: z.string().min(1).optional(),
    /** 既にアップロード済みの画像 URL */
    url: z.string().min(1).optional(),
    caption: z.string().optional(),
  }).refine((a) => Boolean(a.path || a.url), { message: "path or url is required" }),
  z.object({
    kind: z.literal("preview_url"),
    url: z.url(),
    caption: z.string().optional(),
  }),
]);
export type EscalateAttachmentInput = z.infer<typeof EscalateAttachmentInput>;

export const EscalateInput = z.object({
  question: TicketBody.shape.question,
  context: TicketBody.shape.context,
  options: TicketBody.shape.options,
  recommendation: z.object({
    option_id: z.string(),
    rationale: z.string().min(1),
    confidence: Confidence,
  }),
  impact: Impact,
  reversible: z.boolean(),
  blocking: Blocking,
  deadline: IsoDateTime.optional(),
  precedents_checked: z.array(z.string()),
  no_precedent_reason: z.string().optional(),
  attachments: z.array(EscalateAttachmentInput).optional(),
});
export type EscalateInput = z.infer<typeof EscalateInput>;
export const EscalateOutput = z.object({ ticket_id: TicketId });

// ── get_precedents（前例集） ────────────────────────────
export const GetPrecedentsInput = z.object({
  topic: z.string().min(1),
  tags: z.array(z.string()).default([]),
  limit: z.number().int().min(1).max(20).default(5),
});
export const Precedent = z.object({
  id: z.string(),                // 決裁ID
  ticket_id: TicketId,
  question: z.string(),
  decision: z.string(),          // 採用した選択肢のラベル＋補足
  rationale: z.string(),
  scope: z.enum(["project", "global"]),
  decided_at: IsoDateTime,
});
export const GetPrecedentsOutput = z.object({ precedents: z.array(Precedent) });

// ── finish_run（ランの終わり方を明示） ──────────────────
export const FinishRunInput = z.object({
  status: z.enum(["continue", "blocked", "done"]),
  summary: z.string().min(1),
  ticket_ids: z.array(TicketId).default([]),
}).refine((f) => f.status !== "blocked" || f.ticket_ids.length > 0, {
  message: "blocked requires ticket_ids", path: ["ticket_ids"],
});
export type FinishRunInput = z.infer<typeof FinishRunInput>;
export const FinishRunOutput = z.object({ ok: z.literal(true) });

// ── delegate（業務指示／発注） ──────────────────────────
// kind の候補と説明文は実行時に設定から生成して tool description に埋め込む（buildDelegateToolDescription）。
// PMは委譲先（worker）も緊急指定も渡せない。
export const DelegateInput = z.object({
  kind: KindId.default("other"),
  task: z.string().min(1),
  context: z.string().min(1),     // ワーカーとは文脈が共有されないので明示させる
  acceptance: z.object({
    criteria: z.array(z.string().min(1)).min(1),
    test_command: z.string().optional(),
  }),
  scope: z.object({ paths: z.array(z.string()).default([]) }),
  target_branch: z.string().optional(), // review などで使う
});
export type DelegateInput = z.infer<typeof DelegateInput>;
export const DelegateOutput = z.object({
  job_id: JobId,
  resolved_worker: WorkerId,
  resolved_by: z.enum(["by_kind", "default", "fallback"]),
  fallback_reason: z.string().optional(),
  queue_position: z.number().int().min(0),
  eta_s: z.number().int().min(0),
});
export type DelegateOutput = z.infer<typeof DelegateOutput>;

/** 必須項目の不足は差し戻し（MCPのツールエラーとして返す） */
export const DelegateRejection = z.object({
  error: z.literal("missing_required"),
  kind: KindId,
  missing: z.array(z.string()),
});

// ── get_delegation ─────────────────────────────────────
export const GetDelegationInput = z.object({ job_ids: z.array(JobId).min(1).max(20) });
/** 再試行で置き去りにされた試行の記録。failure は必須、ほかは値があるものだけ */
export const PreviousAttempt = z.object({
  attempt: z.number().int().min(1),
  failure: z.string(),
  message: z.string().optional(),
  summary: z.string().optional(),
  test_result: z.object({ passed: z.boolean(), output_tail: z.string() }).optional(),
  stderr_tail: z.string().optional(),
});
export const DelegationResult = z.object({
  job_id: JobId,
  status: JobStatus,
  worker: WorkerId,
  attempt: z.number().int().min(1),
  branch: z.string().optional(),
  diff_stat: z.string().optional(),
  summary: z.string().optional(),
  test_result: z.object({ passed: z.boolean(), output_tail: z.string() }).optional(),
  failure: z.string().optional(),
  message: z.string().optional(),
  stderr_tail: z.string().optional(),
  previous_attempts: z.array(PreviousAttempt).optional(),
});
export const GetDelegationOutput = z.object({ jobs: z.array(DelegationResult) });

/** ツール一覧（MCPサーバの登録とドキュメント生成で共用） */
export const TOOLS = {
  report_progress: { input: ReportProgressInput, output: ReportProgressOutput },
  escalate: { input: EscalateInput, output: EscalateOutput },
  get_precedents: { input: GetPrecedentsInput, output: GetPrecedentsOutput },
  finish_run: { input: FinishRunInput, output: FinishRunOutput },
  delegate: { input: DelegateInput, output: DelegateOutput },
  get_delegation: { input: GetDelegationInput, output: GetDelegationOutput },
} as const;
export type ToolName = keyof typeof TOOLS;

/** delegate の説明文を種類定義から生成する（指示書と割り当てが食い違わないように） */
export function buildDelegateToolDescription(
  kinds: Record<string, { description: string; examples: string[]; requires: string[] }>,
): string {
  const lines = Object.entries(kinds).map(([id, k]) => {
    const req = k.requires.length ? ` 必須: ${k.requires.join(", ")}` : "";
    const ex = k.examples.length ? ` 例: ${k.examples.join(" / ")}` : "";
    return `- ${id}: ${k.description}.${req}${ex}`;
  });
  return [
    "作業を委譲する。委譲先は設定で決まるため指定できない。kind は次から選ぶこと:",
    ...lines,
    "結果は非同期。get_delegation で確認し、待つ作業がなければ finish_run(continue) で一度終える。",
  ].join("\n");
}
