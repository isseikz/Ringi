// 共通のID・列挙型。コード上の識別子は英語、表示名は i18n.ts に置く。
import { z } from "zod";

/** プロジェクトID（＝部）。設定ファイル名・URL・トークンに使うので slug に限定 */
export const ProjectId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
export type ProjectId = z.infer<typeof ProjectId>;

/** 種類ID（explore / implement / review / other …）。定義は設定ファイル側 */
export const KindId = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
export type KindId = z.infer<typeof KindId>;

/** ワーカーID（local-qwen / haiku / gemini-flash …）。定義は設定ファイル側 */
export const WorkerId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export type WorkerId = z.infer<typeof WorkerId>;

/** 稟議書ID。表示は T-0003 形式（全体連番） */
export const TicketId = z.string().regex(/^T-\d{4,}$/);
export type TicketId = z.infer<typeof TicketId>;

export const RunId = z.string().regex(/^run_[0-9A-HJKMNP-TV-Z]{26}$/); // ULID
export const JobId = z.string().regex(/^job_[0-9A-HJKMNP-TV-Z]{26}$/);
export type RunId = z.infer<typeof RunId>;
export type JobId = z.infer<typeof JobId>;

export const IsoDateTime = z.iso.datetime({ offset: true });

/** PMとして動かすCLI */
export const PmCli = z.enum(["claude", "agy"]);
export type PmCli = z.infer<typeof PmCli>;

/** ワーカーを動かすランナー */
export const Runner = z.enum(["claude", "agy", "opencode"]);
export type Runner = z.infer<typeof Runner>;

/** 種類に連動する権限プロファイル */
export const PermissionMode = z.enum(["read_only", "write_scoped"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

/** プロジェクト（部）の状態。表示名：業務中・決裁待ち・予算待ち… */
export const ProjectState = z.enum([
  "idle",
  "running",
  "awaiting_decision",
  "waiting_quota",
  "paused",
  "stalled",
  "failed",
  "done",
]);
export type ProjectState = z.infer<typeof ProjectState>;

export const JobStatus = z.enum(["queued", "running", "done", "failed", "cancelled"]);
export type JobStatus = z.infer<typeof JobStatus>;

/** 表示名（日英） */
export const DisplayName = z.object({ ja: z.string().min(1), en: z.string().min(1) });
export type DisplayName = z.infer<typeof DisplayName>;

/** ユーザーID（ローカル既定は usr_local、通常は usr_<ULID>） */
export const UserId = z.string().min(1).max(64);
export type UserId = z.infer<typeof UserId>;

/** 部の決裁ポリシー（ADR-059） */
export const ApprovalPolicy = z.enum(["any", "all", "important_all"]);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicy>;

/** 部のメンバー権限（ADR-056） */
export const MemberRole = z.enum(["owner", "approver"]);
export type MemberRole = z.infer<typeof MemberRole>;
