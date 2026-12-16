// ダッシュボード／将来のAndroidクライアント向け REST＋SSE。
// このルート表から OpenAPI を生成する（Kotlin のコード生成にも使う）。ブラウザ専用の仕組みには依存しない。
import { z } from "zod";
import {
  IsoDateTime, JobId, JobStatus, KindId, ProjectId, ProjectState, Runner, RunId, TicketId, UserId, WorkerId,
} from "./common.ts";
import { Milestone, ProjectConfig, WorkersFile } from "./config.ts";
import { ModelCatalog } from "./models.ts";
import { DecideRequest, Decision, TicketBody, TicketMeta, TicketStamp } from "./ticket.ts";
import { Notification, RunEvent } from "./events.ts";
import {
  AcceptInvitationRequest, CreateInvitationRequest, Invitation, ProjectMember, RunnerInfo,
  UpdateProfileRequest, UserProfile,
} from "./user.ts";

export const ProjectSummary = z.object({
  id: ProjectId,
  display_name: z.string(),
  state: ProjectState,
  state_changed_at: IsoDateTime,
  pending_tickets: z.number().int(),
  blocking_tickets: z.number().int(),
  milestones: z.array(Milestone.extend({ done: z.number().int(), total: z.number().int() })),
  last_report_at: IsoDateTime.optional(),
  /** 直近の PM ラン（業務日誌の取得用） */
  last_run_id: RunId.optional(),
});

/** 部の新設で選べるリポジトリ（ADR-050） */
export const RepoCandidate = z.object({
  path: z.string(), // 絶対パス（末尾の / なし）
  name: z.string(), // ディレクトリ名
  branch: z.string().optional(), // .git/HEAD が "ref: refs/heads/<x>" のときの <x>
  updated_at: IsoDateTime,
  used_by: ProjectId.optional(), // この repo_path を使っている部
});
export type RepoCandidate = z.infer<typeof RepoCandidate>;

export const TicketApprover = z.object({
  user_id: UserId,
  display_name: z.string(),
  stamp_text: z.string(),
});
export type TicketApprover = z.infer<typeof TicketApprover>;

export const Ticket = z.object({
  meta: TicketMeta,
  body: TicketBody,
  decision: Decision.optional(),
  stamps: z.array(TicketStamp).optional(),
  approvers: z.array(TicketApprover).optional(),
});

export const Job = z.object({
  id: JobId,
  project_id: ProjectId,
  kind: KindId,
  worker: WorkerId,
  resolved_by: z.enum(["by_kind", "default", "fallback", "manual"]),
  status: JobStatus,
  urgent: z.boolean(),
  queue_position: z.number().int().optional(),
  enqueued_at: IsoDateTime,
  attempt: z.number().int(),
});

export const Metrics = z.object({
  /** 成功指標：全部署合計の決裁件数／日 と 並列稼働部署数 の推移 */
  daily: z.array(z.object({ date: z.string(), decisions: z.number().int(), active_projects: z.number().int() })),
  /** 種類×ワーカー表 */
  kind_worker: z.array(z.object({
    project_id: ProjectId, kind: KindId, worker: WorkerId,
    jobs: z.number().int(), pass_rate: z.number(), avg_wait_s: z.number(), cost_usd: z.number(),
  })),
});

/** ワーカー別のキュー状況（GET /api/workers） */
export const WorkerStatus = z.object({
  id: WorkerId, runner: Runner, model: z.string(), billing: z.enum(["internal", "contractor"]),
  max_parallel: z.number().int(), queued: z.number().int(), running: z.number().int(), eta_s: z.number().int(),
});
export type WorkerStatus = z.infer<typeof WorkerStatus>;

const Ok = z.object({ ok: z.literal(true) });

type Route = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  summary: string;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
};

export const ROUTES = {
  listProjects: { method: "GET", path: "/api/projects", summary: "部の一覧", response: z.array(ProjectSummary) },
  getProject: { method: "GET", path: "/api/projects/{id}", summary: "部の詳細", response: ProjectSummary },
  controlProject: {
    method: "POST", path: "/api/projects/{id}/control", summary: "業務停止・再開・停止",
    body: z.object({ action: z.enum(["pause", "resume", "stop", "start"]) }), response: Ok,
  },
  postMemo: {
    method: "POST", path: "/api/projects/{id}/memos", summary: "伝言メモ（次ランの冒頭に注入）",
    body: z.object({ text: z.string().min(1).max(4000) }), response: z.object({ memo_id: z.string() }),
  },
  getConfig: { method: "GET", path: "/api/projects/{id}/config", summary: "設定の取得", response: ProjectConfig },
  putConfig: {
    method: "PUT", path: "/api/projects/{id}/config", summary: "設定の更新（次のdelegateから適用）",
    body: ProjectConfig, response: z.object({ snapshot_id: z.string() }),
  },
  createProject: {
    method: "POST", path: "/api/projects", summary: "部の新設",
    body: ProjectConfig, response: z.object({ project_id: ProjectId, snapshot_id: z.string() }),
  },
  listRepos: { method: "GET", path: "/api/repos", summary: "部の新設で選べるリポジトリ", response: z.array(RepoCandidate) },
  listModels: { method: "GET", path: "/api/models", summary: "部長の CLI ごとに選べるモデル一覧", response: ModelCatalog },
  listTickets: {
    method: "GET", path: "/api/tickets", summary: "未決箱／既決箱",
    query: z.object({ status: z.enum(["pending", "signing", "decided", "applied", "inbox"]).optional(), project_id: ProjectId.optional() }),
    response: z.array(Ticket),
  },
  getTicket: { method: "GET", path: "/api/tickets/{id}", summary: "稟議書", response: Ticket },
  decide: {
    method: "POST", path: "/api/tickets/{id}/decision", summary: "決裁・差戻",
    body: DecideRequest, response: Ok,
  },
  revokeDecision: { method: "DELETE", path: "/api/tickets/{id}/decision", summary: "決裁の取り消し（再開前のみ）", response: Ok },
  bulkApprove: {
    method: "POST", path: "/api/tickets/bulk-approve", summary: "推奨案で一括決裁（reversible かつ confidence=high のみ）",
    body: z.object({ ticket_ids: z.array(TicketId).min(1) }),
    response: z.object({ approved: z.array(TicketId), rejected: z.array(TicketId) }),
  },
  listJobs: {
    method: "GET", path: "/api/jobs", summary: "業務指示・発注の一覧",
    query: z.object({ worker: WorkerId.optional(), status: JobStatus.optional() }), response: z.array(Job),
  },
  markUrgent: { method: "POST", path: "/api/jobs/{id}/urgent", summary: "緊急指定（社長のみ）", response: Ok },
  reassignJob: {
    method: "POST", path: "/api/jobs/{id}/reassign", summary: "待ちジョブの付け替え",
    body: z.object({ worker: WorkerId }), response: Ok,
  },
  listWorkers: { method: "GET", path: "/api/workers", summary: "ワーカー別のキュー", response: z.array(WorkerStatus) },
  getWorkersConfig: { method: "GET", path: "/api/workers/config", summary: "ワーカー定義の取得", response: WorkersFile },
  putWorkersConfig: {
    method: "PUT", path: "/api/workers/config", summary: "ワーカー定義の更新（次のdelegateから適用）",
    body: WorkersFile, response: Ok,
  },
  runEvents: {
    method: "GET", path: "/api/runs/{id}/events", summary: "業務日誌",
    query: z.object({ after_seq: z.coerce.number().int().optional() }), response: z.array(RunEvent),
  },
  metrics: { method: "GET", path: "/api/metrics", summary: "成功指標・種類×ワーカー表", response: Metrics },
  listNotifications: { method: "GET", path: "/api/notifications", summary: "通知履歴", response: z.array(Notification) },
  subscribePush: {
    method: "POST", path: "/api/push/subscriptions", summary: "通知の購読（transport で送信経路を選ぶ）",
    body: z.discriminatedUnion("transport", [
      z.object({ transport: z.literal("webpush"), endpoint: z.url(), keys: z.object({ p256dh: z.string(), auth: z.string() }) }),
      z.object({ transport: z.literal("unifiedpush"), endpoint: z.url() }), // 将来のAndroid用
    ]),
    response: z.object({ subscription_id: z.string() }),
  },
  events: { method: "GET", path: "/api/events", summary: "SSE（DomainEvent）。Last-Event-ID で再接続", response: z.string() },
  getMe: {
    method: "GET", path: "/api/me", summary: "ログイン中のユーザー情報",
    response: z.object({ user: UserProfile, auth_mode: z.enum(["none", "external"]) }),
  },
  updateMe: {
    method: "PUT", path: "/api/me", summary: "自分のプロフィール・ハンコ文字の更新",
    body: UpdateProfileRequest, response: UserProfile,
  },
  listProjectMembers: {
    method: "GET", path: "/api/projects/{id}/members", summary: "部のメンバー一覧",
    response: z.array(ProjectMember),
  },
  removeProjectMember: {
    method: "DELETE", path: "/api/projects/{id}/members/{userId}", summary: "部のメンバー削除",
    response: Ok,
  },
  listInvitations: {
    method: "GET", path: "/api/projects/{id}/invitations", summary: "部の招待一覧",
    response: z.array(Invitation),
  },
  createInvitation: {
    method: "POST", path: "/api/projects/{id}/invitations", summary: "部の招待リンク発行",
    body: CreateInvitationRequest, response: Invitation,
  },
  getInvitation: {
    method: "GET", path: "/api/invitations/{token}", summary: "招待情報の確認",
    response: Invitation,
  },
  acceptInvitation: {
    method: "POST", path: "/api/invitations/{token}/accept", summary: "招待の承諾と参加",
    body: AcceptInvitationRequest, response: z.object({ project_id: ProjectId, member: ProjectMember }),
  },
  listRunners: {
    method: "GET", path: "/api/runners", summary: "接続ランナー一覧",
    response: z.array(RunnerInfo),
  },
  createRunner: {
    method: "POST", path: "/api/runners", summary: "ランナートークンの発行",
    body: z.object({ name: z.string().min(1).max(64) }),
    response: z.object({ runner: RunnerInfo, token: z.string() }),
  },
} satisfies Record<string, Route>;
