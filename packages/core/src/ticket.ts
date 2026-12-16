// 稟議書（判断カード）と決裁。
// メタデータ（サーバが読む）と本文（将来E2E暗号化の対象）を型のレベルで分けておく。
import { z } from "zod";
import { ApprovalPolicy, IsoDateTime, ProjectId, RunId, TicketId, UserId } from "./common.ts";

export const Confidence = z.enum(["low", "mid", "high"]);
export const Impact = z.enum(["local", "project", "cross_project"]);
export const Blocking = z.enum(["all", "partial"]);

/**
 * pending  : 決裁待ち（未決箱）
 * signing  : 連名押印の回覧中（1人目が案を選び押印済み。残りの賛成印または差戻を待つ）
 * decided  : 決裁済み・まだPMに渡していない（この間だけ取り消し可。取り消すと pending に戻る）
 * applied  : 再開時にPMへ注入済み（既決箱）。以後の変更は伝言メモで上書きする
 */
export const TicketStatus = z.enum(["pending", "signing", "decided", "applied"]);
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
  /** 決裁確定に必要な押印数（1＝単独決裁、2以上＝連名押印） */
  required_approvers: z.number().int().min(1).optional(),
  /** 起案時に適用された部の決裁ポリシー */
  approval_policy: ApprovalPolicy.optional(),
});
export type TicketMeta = z.infer<typeof TicketMeta>;

/** 稟議書に添付する画像・プレビューURL（ADR-061） */
export const TicketAttachment = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("image"), url: z.string().min(1), caption: z.string().optional() }),
  z.object({ kind: z.literal("preview_url"), url: z.url(), caption: z.string().optional() }),
]);
export type TicketAttachment = z.infer<typeof TicketAttachment>;

/** 連名押印の個別ハンコ（ADR-058） */
export const TicketStamp = z.object({
  user_id: UserId,
  display_name: z.string(),
  stamp_text: z.string(),
  option_id: z.string(),
  note: z.string().optional(),
  stamped_at: IsoDateTime,
});
export type TicketStamp = z.infer<typeof TicketStamp>;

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
  /** スクリーンショット・プレビューURL等の添付（ADR-061） */
  attachments: z.array(TicketAttachment).optional(),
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
  decided_by: UserId.optional(),
  decided_by_name: z.string().optional(),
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

/** API の決裁リクエスト（ticket_id・decided_at・decided_by はサーバが付ける） */
export const DecideRequest = DecisionFields.omit({
  ticket_id: true, decided_at: true, decided_by: true, decided_by_name: true,
}).superRefine(checkDecision);

/** 一括承認の対象にできるか（連名押印が必要な稟議は対象外） */
export const isBulkApprovable = (m: TicketMeta) =>
  m.status === "pending" && m.reversible && m.confidence === "high" && (m.required_approvers ?? 1) <= 1;
