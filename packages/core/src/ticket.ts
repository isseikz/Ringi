// 稟議書（判断カード）と決裁。
// メタデータ（サーバが読む）と本文（将来E2E暗号化の対象）を型のレベルで分けておく。
import { z } from "zod";
import { IsoDateTime, ProjectId, RunId, TicketId } from "./common.ts";

export const Confidence = z.enum(["low", "mid", "high"]);
export const Impact = z.enum(["local", "project", "cross_project"]);
export const Blocking = z.enum(["all", "partial"]);

/**
 * pending  : 決裁待ち（未決箱）
 * decided  : 決裁済み・まだPMに渡していない（この間だけ取り消し可。取り消すと pending に戻る）
 * applied  : 再開時にPMへ注入済み（既決箱）。以後の変更は伝言メモで上書きする
 */
export const TicketStatus = z.enum(["pending", "decided", "applied"]);
export type TicketStatus = z.infer<typeof TicketStatus>;

/** サーバが平文で読む必要のある項目だけ */
export const TicketMeta = z.object({
  id: TicketId,
  project_id: ProjectId,
  run_id: RunId,                 // 起案したラン
  status: TicketStatus,
  blocking: Blocking,            // all は未決箱の最上位
  impact: Impact,
  reversible: z.boolean(),
  confidence: Confidence,        // 一括承認の判定（reversible && high）に使うのでメタ側
  deadline: IsoDateTime.optional(), // 期限切れでも自動決裁しない。表示のみ
  created_at: IsoDateTime,
  last_reminded_at: IsoDateTime.optional(), // 督促（1日1回）の基準
});
export type TicketMeta = z.infer<typeof TicketMeta>;

export const TicketOption = z.object({
  id: z.string().regex(/^[A-Z]$/),   // A, B, C …
  label: z.string().min(1),
  pros: z.array(z.string()).default([]),
  cons: z.array(z.string()).default([]),
  cost: z.string().optional(),
  risk: z.string().optional(),
});

/** 本文。将来はこの部分だけを端末の鍵で暗号化する */
export const TicketBody = z.object({
  question: z.string().min(1),
  context: z.string().min(1),
  options: z.array(TicketOption).min(2).max(6),
  recommendation: z.object({
    option_id: z.string(),
    rationale: z.string().min(1),
  }),
  precedents_checked: z.array(z.string()),
  /** precedents_checked が空のときの理由（必須） */
  no_precedent_reason: z.string().optional(),
}).superRefine((b, ctx) => {
  if (!b.options.some((o) => o.id === b.recommendation.option_id)) {
    ctx.addIssue({ code: "custom", path: ["recommendation", "option_id"], message: "not in options" });
  }
  if (b.precedents_checked.length === 0 && !b.no_precedent_reason) {
    ctx.addIssue({ code: "custom", path: ["no_precedent_reason"], message: "required when no precedents were checked" });
  }
});
export type TicketBody = z.infer<typeof TicketBody>;

/** 本文の保存形式。ローカル運用では plain のみ */
export const BodyEnvelope = z.discriminatedUnion("format", [
  z.object({ format: z.literal("plain"), body: TicketBody }),
  z.object({ format: z.literal("e2e-v1"), ciphertext: z.string(), key_id: z.string() }), // 仕様のみ
]);

/** 決裁（社長の判断）。scope=global は「全体に適用」＝他部の前例集にも載る */
export const DecisionFields = z.object({
  ticket_id: TicketId,
  verdict: z.enum(["approve", "send_back"]),       // 決裁 ／ 差戻
  option_id: z.string().optional(),                // approve のとき選んだ選択肢
  note: z.string().optional(),                     // 補足（再開時の注入文に入る）
  scope: z.enum(["project", "global"]).default("project"),
  tags: z.array(z.string()).default([]),
  decided_at: IsoDateTime,
  /** クラウド分離時に有効化する端末署名（ローカルでは未検証） */
  signature: z.object({ key_id: z.string(), sig: z.string() }).optional(),
});

const checkDecision = (d: { verdict: "approve" | "send_back"; option_id?: string | undefined; note?: string | undefined }, ctx: z.RefinementCtx) => {
  if (d.verdict === "approve" && !d.option_id) {
    ctx.addIssue({ code: "custom", path: ["option_id"], message: "required for approve" });
  }
  if (d.verdict === "send_back" && !d.note) {
    ctx.addIssue({ code: "custom", path: ["note"], message: "send_back needs a note" });
  }
};

export const Decision = DecisionFields.superRefine(checkDecision);
export type Decision = z.infer<typeof Decision>;

/** API の決裁リクエスト（ticket_id はパス、decided_at はサーバが付ける） */
export const DecideRequest = DecisionFields.omit({ ticket_id: true, decided_at: true }).superRefine(checkDecision);

/** 一括承認の対象にできるか */
export const isBulkApprovable = (m: TicketMeta) =>
  m.status === "pending" && m.reversible && m.confidence === "high";
