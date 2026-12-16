// ControlPlane：設定・稟議・イベント・通知・マルチユーザーを束ね、状態遷移と Effect を実行する。
// DB に触るのはここだけ。node:* に依存せず Node.js と Cloudflare Durable Objects の両方で動く。
import type { z } from "zod";
import {
  DEFAULT_PM_MODELS, DelegationResult as DelegationResultSchema, GetPrecedentsInput, Job as JobSchema,
  Metrics as MetricsSchema, ProjectSummary as ProjectSummarySchema, ReportProgressInput, ROUTES,
} from "@ringi/core";
import type {
  AcceptInvitationRequest, CreateInvitationRequest, DelegateInput, DelegateOutput, EscalateInput,
  FinishRunInput, Invitation, JobStatus, MemberRole, ModelCatalog, Notification, ProjectConfig, ProjectMember,
  ProjectState, RunEvent, RunnerInfo, UpdateProfileRequest, Usage, UserProfile, WorkerStatus, WorkersFile,
} from "@ringi/core";
import type { ExitClass } from "../local/adapters/types.ts";
import type { Clock } from "../clock.ts";
import { newRunId, ulid } from "../clock.ts";
import type { Inject, MachineEvent } from "../supervisor/state-machine.ts";
import { transition } from "../supervisor/state-machine.ts";
import type { Context } from "../supervisor/state-machine.ts";
import type { AuthIdentity } from "./auth.ts";
import type { EventBus } from "./bus.ts";
import type { ConfigCore } from "./config-core.ts";
import { PlaneError, ToolError } from "./errors.ts";
import { listNotifications, recordNotification } from "./notifications.ts";
import {
  delegate as delegateJob, dispatch as dispatchJobsFn, finishJob, getDelegation as getDelegationJobs,
  listJobs as listJobsRows, listWorkers as listWorkersFn, markUrgent as markUrgentJob, metrics as metricsFn,
  reassignJob as reassignJobFn,
} from "./jobs.ts";
import type { JobDeps } from "./jobs.ts";
import { initialPrompt, resumePrompt } from "./prompts.ts";
import { callTool as callToolMcp, toolList as toolListForKinds } from "./mcp-tools.ts";
import type { ToolHost } from "./mcp-tools.ts";
import { hashToken, syncProjectsDb } from "./projects-db.ts";
import { tx, type SqlDatabase } from "./sql.ts";
import {
  activeRunId, bulkApprove, decide as decideTicket, escalate as escalateTicket, finishRun as finishRunTicket,
  getPrecedents as getPrecedentsTicket, getTicket, getTicketStatus, hasPendingMemos, hasUnappliedDecisions,
  listTickets, pendingBlockingCount, postMemo as postMemoTicket, remindDue,
  revokeDecision as revokeDecisionTicket, takeInjections,
} from "./tickets.ts";
import type { DecideReq, Precedent, TicketDeps, TicketListStatus, TicketView } from "./tickets.ts";
import {
  acceptInvitation as acceptInvitationFn, accessibleProjectIds, addProjectMember as addProjectMemberFn,
  authenticateRunner as authenticateRunnerFn, canAccessProject, canManageProject,
  createInvitation as createInvitationFn, createRunner as createRunnerFn, ensureLocalUser as ensureLocalUserFn,
  ensureUser as ensureUserFn, getInvitation as getInvitationFn, listInvitations as listInvitationsFn,
  listProjectMembers as listProjectMembersFn, listRunners as listRunnersFn,
  removeProjectMember as removeProjectMemberFn, setRunnerStatus as setRunnerStatusFn,
  updateProfile as updateProfileFn,
} from "./users.ts";

export type ExecutorCommand =
  | { type: "start_run"; projectId: string; runId: string; prompt: string }
  | { type: "resume_with_decision"; projectId: string; runId: string; sessionId: string; prompt: string }
  | { type: "nudge"; projectId: string; runId: string; sessionId: string; prompt: string }
  | { type: "pause"; projectId: string; runId: string } // SIGINT
  | { type: "cancel"; projectId: string; runId?: string; jobId?: string } // SIGTERM
  | {
      type: "start_job"; projectId: string; jobId: string; attempt: number;
      worker: string; kind: string; permissions: "read_only" | "write_scoped";
      input: DelegateInput; prompt: string;
    };

export interface Executor {
  execute(cmd: ExecutorCommand): void;
}

export type JobFailure = "exit" | "quota" | "auth" | "crash" | "test_failed" | "out_of_scope" | "write_in_read_only";

export interface JobOutcome {
  ok: boolean;
  failure?: JobFailure;
  message?: string;
  summary?: string; // 最後の assistant_text
  branch?: string;
  diffStat?: string;
  testResult?: { passed: boolean; output_tail: string };
  stderrTail?: string; // crash のとき CLI の stderr の末尾 1000 文字
}

/** 実行系 → コントロールプレーンの報告 */
export interface ExecutionSink {
  runStarted(runId: string, pid: number): void;
  runEvents(runId: string, events: RunEvent[]): void; // run_started を含めば session_id を保存
  runExited(runId: string, exitCode: number | null, exit: ExitClass): void;
  jobStarted(jobId: string, pid: number, worktreePath: string, branch?: string): void;
  jobEvents(jobId: string, events: RunEvent[]): void;
  jobFinished(jobId: string, outcome: JobOutcome): void;
}

export interface PlaneDeps {
  db: SqlDatabase;
  clock: Clock;
  config: ConfigCore;
  executor: Executor;
  bus: EventBus;
  /** Node.js ローカル運用時の git リポジトリ検査フック（クラウド時は省略可） */
  verifyRepo?: (repoPath: string) => boolean;
  /** 部同期フック（Node.js 運用ではトークンファイル作成を伴う syncProjects を渡す） */
  syncProjects?: (db: SqlDatabase, config: ConfigCore, clock: Clock) => void;
  /** 設定更新時に呼ばれるフック（クラウド時に接続中 Runner へ config_sync を配る） */
  onConfigChange?: () => void;
  /** 部長の CLI ごとに有効なモデル一覧を返すフック（未指定時は既定カタログ） */
  listModels?: () => ModelCatalog;
}

/** subscribePush の入力。ROUTES.subscribePush.body の型 */
export type PushSubscriptionInput = z.infer<(typeof ROUTES)["subscribePush"]["body"]>;

type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
type Job = z.infer<typeof JobSchema>;
type DelegationResult = z.infer<typeof DelegationResultSchema>;
type Metrics = z.infer<typeof MetricsSchema>;

interface ProjectRow {
  id: string;
  display_name: string;
  state: ProjectState;
  state_changed_at: string;
  last_report_at: string | null;
}

interface RunRow {
  project_id: string;
  finish_status: "continue" | "blocked" | "done" | null;
  interrupt_reason: "user" | "stall" | null;
}

/** ExitClass を状態遷移のイベントに変える（§6.6） */
function exitToEvent(exit: ExitClass, finish: RunRow["finish_status"]): MachineEvent {
  if (exit.kind === "quota") return { type: "quota_hit", resetAt: exit.resetAt };
  if (exit.kind === "auth") return { type: "crashed", message: "auth" };
  if (exit.kind === "crash") return { type: "crashed", message: exit.message };
  if (finish === "continue") return { type: "finish_continue" };
  if (finish === "blocked") return { type: "finish_blocked" };
  if (finish === "done") return { type: "finish_done" };
  return { type: "exited_without_finish" };
}

export class ControlPlane implements ExecutionSink, ToolHost {
  private readonly db: SqlDatabase;
  private readonly clock: Clock;
  private readonly config: ConfigCore;
  private readonly executor: Executor;
  private readonly bus: EventBus;
  private readonly verifyRepoFn: ((repoPath: string) => boolean) | undefined;
  private readonly syncProjectsFn: ((db: SqlDatabase, config: ConfigCore, clock: Clock) => void) | undefined;
  private readonly onConfigChangeFn: (() => void) | undefined;
  private readonly listModelsFn: (() => ModelCatalog) | undefined;
  /** tickets.ts の関数に渡す依存（private フィールドのままだと TicketDeps に渡せないため） */
  private readonly ticketDeps: TicketDeps;
  /** jobs.ts の関数に渡す依存 */
  private readonly jobDeps: JobDeps;
  /** 起動の保留（§2-19）：実行中ランがある間に起動が必要になったら終了まで待つ */
  private readonly pendingLaunches = new Map<string, { mode: "new" | "resume"; inject: Inject | null }>();
  /** トランザクション中に溜めた実行系へのコマンドと project_state イベント。コミット後に流す */
  private cmdQueue: ExecutorCommand[] = [];
  private stateQueue: { project_id: string; from: ProjectState; to: ProjectState; reason: string }[] = [];

  constructor(deps: PlaneDeps) {
    this.db = deps.db;
    this.clock = deps.clock;
    this.config = deps.config;
    this.executor = deps.executor;
    this.bus = deps.bus;
    this.verifyRepoFn = deps.verifyRepo;
    this.syncProjectsFn = deps.syncProjects;
    this.onConfigChangeFn = deps.onConfigChange;
    this.listModelsFn = deps.listModels;
    this.ticketDeps = { db: deps.db, clock: deps.clock, bus: deps.bus };
    this.jobDeps = { db: deps.db, clock: deps.clock, bus: deps.bus, config: deps.config };
  }

  // ── ユーザー・メンバー・招待・ランナー（D7） ──────────

  ensureLocalUser(): UserProfile {
    return ensureLocalUserFn(this.db, this.clock);
  }

  ensureUser(identity: AuthIdentity, adminEmails?: readonly string[]): UserProfile {
    return ensureUserFn(this.db, this.clock, identity, adminEmails ? { adminEmails } : undefined);
  }

  updateProfile(userId: string, req: UpdateProfileRequest): UserProfile {
    return updateProfileFn(this.db, userId, req);
  }

  listProjectMembers(projectId: string, actor?: UserProfile): ProjectMember[] {
    if (actor) this.requireAccess(actor, projectId);
    if (!this.projectRow(projectId)) throw new PlaneError("not_found", `project not found: ${projectId}`);
    return listProjectMembersFn(this.db, projectId);
  }

  addProjectMember(projectId: string, userId: string, role: MemberRole, actor?: UserProfile): ProjectMember {
    if (actor) this.requireManage(actor, projectId);
    return addProjectMemberFn(this.db, this.clock, projectId, userId, role);
  }

  removeProjectMember(projectId: string, userId: string, actor?: UserProfile): void {
    if (actor) this.requireManage(actor, projectId);
    removeProjectMemberFn(this.db, projectId, userId);
  }

  createInvitation(projectId: string, req: CreateInvitationRequest, actor: UserProfile): Invitation {
    this.requireManage(actor, projectId);
    return createInvitationFn(this.db, this.clock, projectId, actor.id, req);
  }

  listInvitations(projectId: string, actor: UserProfile): Invitation[] {
    this.requireManage(actor, projectId);
    return listInvitationsFn(this.db, projectId);
  }

  getInvitation(token: string): Invitation {
    return getInvitationFn(this.db, token);
  }

  acceptInvitation(
    token: string,
    actor: UserProfile,
    req: AcceptInvitationRequest,
  ): { project_id: string; member: ProjectMember } {
    return acceptInvitationFn(this.db, this.clock, token, actor, req);
  }

  listRunners(actor?: UserProfile): RunnerInfo[] {
    if (actor) this.requireAdmin(actor);
    return listRunnersFn(this.db);
  }

  createRunner(name: string, actor?: UserProfile): { runner: RunnerInfo; token: string } {
    if (actor) this.requireAdmin(actor);
    return createRunnerFn(this.db, this.clock, name);
  }

  authenticateRunner(token: string): RunnerInfo | undefined {
    return authenticateRunnerFn(this.db, token);
  }

  setRunnerStatus(runnerId: string, status: "online" | "offline"): void {
    setRunnerStatusFn(this.db, this.clock, runnerId, status);
  }

  exportConfigAll(): ReturnType<ConfigCore["exportAll"]> {
    return this.config.exportAll();
  }

  /** SSE 購読時にユーザーが閲覧可能な部 ID の集合（admin は null＝制限なし） */
  accessibleProjectsFor(actor?: UserProfile): Set<string> | null {
    return actor ? accessibleProjectIds(this.db, actor) : null;
  }

  private requireAdmin(actor: UserProfile): void {
    if (!actor.is_admin) throw new PlaneError("forbidden", "admin permission required");
  }

  private requireManage(actor: UserProfile, projectId: string): void {
    if (!canManageProject(this.db, actor, projectId)) {
      throw new PlaneError("forbidden", `manage permission required for project: ${projectId}`);
    }
  }

  private requireAccess(actor: UserProfile, projectId: string): void {
    if (!canAccessProject(this.db, actor, projectId)) {
      throw new PlaneError("forbidden", `access denied for project: ${projectId}`);
    }
  }

  // ── 部 ────────────────────────────────────────────────

  listProjects(actor?: UserProfile): ProjectSummary[] {
    const allowed = actor ? accessibleProjectIds(this.db, actor) : null;
    const out: ProjectSummary[] = [];
    for (const id of this.config.projectIds()) {
      if (allowed && !allowed.has(id)) continue;
      const row = this.projectRow(id);
      if (row) out.push(this.summary(row));
    }
    return out;
  }

  getProject(id: string, actor?: UserProfile): ProjectSummary {
    const row = this.projectRow(id);
    if (!row || !this.config.project(id)) throw new PlaneError("not_found", `project not found: ${id}`);
    if (actor) this.requireAccess(actor, id);
    return this.summary(row);
  }

  control(id: string, action: "start" | "pause" | "resume" | "stop", actor?: UserProfile): void {
    if (!this.projectRow(id)) throw new PlaneError("not_found", `project not found: ${id}`);
    if (actor) this.requireManage(actor, id);
    const ev: MachineEvent =
      action === "start" ? { type: "start" }
        : action === "pause" ? { type: "user_pause" }
          : action === "resume" ? { type: "user_resume" }
            : { type: "user_stop" };
    this.handleEvent(id, ev);
  }

  postMemo(id: string, text: string, actor?: UserProfile): { memo_id: string } {
    if (actor) this.requireAccess(actor, id);
    return postMemoTicket(this.ticketDeps, id, text, actor);
  }

  // ── 設定と push 購読（§8.1・T7） ──────────────────────

  getConfig(id: string, actor?: UserProfile): ProjectConfig {
    const cfg = this.config.project(id);
    if (!cfg) throw new PlaneError("not_found", `project not found: ${id}`);
    if (actor) this.requireManage(actor, id);
    return cfg;
  }

  listModels(): ModelCatalog {
    return this.listModelsFn?.() ?? {
      claude: [...DEFAULT_PM_MODELS.claude],
      agy: [...DEFAULT_PM_MODELS.agy],
      source: "default",
    };
  }

  private validatePmModel(cfg: ProjectConfig): void {
    const catalog = this.listModels();
    const allowed = catalog[cfg.pm.cli];
    if (!allowed.some((m) => m.id === cfg.pm.model)) {
      throw new PlaneError(
        "invalid",
        `unknown model for ${cfg.pm.cli}: ${cfg.pm.model} (allowed: ${allowed.map((m) => m.id).join(", ")})`,
      );
    }
  }

  /** 部の設定を更新して行とスナップショットを同期し、config_snapshot_id を返す。未知の id は新しい部として受け付ける */
  putConfig(id: string, cfg: ProjectConfig, actor?: UserProfile): { snapshot_id: string } {
    const prev = this.config.project(id);
    if (actor) {
      if (prev) this.requireManage(actor, id);
      else this.requireAdmin(actor);
    }
    if (cfg.project !== id) {
      throw new PlaneError("invalid", `project id mismatch: path ${id}, config ${cfg.project}`);
    }
    this.validatePmModel(cfg);
    this.config.putProject(cfg);
    this.resyncProjects();
    // 部長の CLI（claude ↔ agy）を切り替えた場合はセッション互換性がないためリセットする
    if (prev && prev.pm.cli !== cfg.pm.cli) {
      this.db.prepare("UPDATE projects SET session_id = NULL WHERE id = ?").run(id);
    }
    return { snapshot_id: this.currentSnapshotId(id) };
  }

  /** 新しい部を作る。既存の部は上書きしない。作った部は idle */
  createProject(cfg: ProjectConfig, actor?: UserProfile): { project_id: string; snapshot_id: string } {
    if (actor) this.requireAdmin(actor);
    if (this.config.project(cfg.project)) {
      throw new PlaneError("conflict", `project already exists: ${cfg.project}`);
    }
    const norm = (p: string): string => (p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p);
    for (const id of this.config.projectIds()) {
      const other = this.config.project(id);
      if (other && norm(other.repo_path) === norm(cfg.repo_path)) {
        throw new PlaneError("conflict", `repo_path already used by ${id}`);
      }
    }
    if (this.verifyRepoFn && !this.verifyRepoFn(cfg.repo_path)) {
      throw new PlaneError("invalid", `repo_path is not a git repository: ${cfg.repo_path}`);
    }
    this.validatePmModel(cfg);
    this.config.putProject(cfg);
    this.resyncProjects();
    if (actor) {
      addProjectMemberFn(this.db, this.clock, cfg.project, actor.id, "owner");
    }
    return { project_id: cfg.project, snapshot_id: this.currentSnapshotId(cfg.project) };
  }

  getWorkersConfig(actor?: UserProfile): WorkersFile {
    if (actor) this.requireAdmin(actor);
    return { workers: this.config.workers() };
  }

  putWorkersConfig(file: WorkersFile, actor?: UserProfile): void {
    if (actor) this.requireAdmin(actor);
    this.config.putWorkers(file);
    this.resyncProjects();
  }

  /** endpoint が同じなら keys_json を更新して同じ id を返す（upsert） */
  subscribePush(input: PushSubscriptionInput): { subscription_id: string } {
    const keysJson = input.transport === "webpush" ? JSON.stringify(input.keys) : null;
    const existing = this.db.prepare("SELECT id FROM push_subscriptions WHERE endpoint = ?").get(input.endpoint) as
      | { id: string }
      | undefined;
    if (existing) {
      this.db.prepare("UPDATE push_subscriptions SET transport = ?, keys_json = ? WHERE id = ?")
        .run(input.transport, keysJson, existing.id);
      return { subscription_id: existing.id };
    }
    const id = "sub_" + ulid(Date.parse(this.clock.now()));
    this.db.prepare(
      "INSERT INTO push_subscriptions (id, transport, endpoint, keys_json, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, input.transport, input.endpoint, keysJson, this.clock.now());
    return { subscription_id: id };
  }

  // ── 稟議 ──────────────────────────────────────────────

  listTickets(q: { status?: TicketListStatus; project_id?: string }, actor?: UserProfile): TicketView[] {
    const allowed = actor ? accessibleProjectIds(this.db, actor) : null;
    return listTickets(this.db, q, allowed);
  }

  getTicket(id: string, actor?: UserProfile): TicketView {
    const t = getTicket(this.db, id);
    if (actor) this.requireAccess(actor, t.meta.project_id);
    return t;
  }

  decide(id: string, req: DecideReq, actor?: UserProfile): void {
    if (actor) {
      const t = getTicket(this.db, id);
      this.requireAccess(actor, t.meta.project_id);
    }
    const r = decideTicket(this.ticketDeps, id, req, actor);
    if (getTicketStatus(this.db, id) === "decided" && pendingBlockingCount(this.db, r.projectId) === 0) {
      this.handleEvent(r.projectId, { type: "decisions_ready" });
    }
  }

  revokeDecision(id: string, actor?: UserProfile): void {
    if (actor) {
      const t = getTicket(this.db, id);
      this.requireAccess(actor, t.meta.project_id);
    }
    revokeDecisionTicket(this.ticketDeps, id, actor);
  }

  bulkApprove(ids: string[], actor?: UserProfile): { approved: string[]; rejected: string[] } {
    const allowed = actor ? accessibleProjectIds(this.db, actor) : null;
    const r = bulkApprove(this.ticketDeps, ids, actor, allowed);
    for (const projectId of r.projectIds) {
      if (pendingBlockingCount(this.db, projectId) === 0) this.handleEvent(projectId, { type: "decisions_ready" });
    }
    return { approved: r.approved, rejected: r.rejected };
  }

  // ── ジョブ ────────────────────────────────────────────

  listJobs(q: { worker?: string; status?: JobStatus }, actor?: UserProfile): Job[] {
    if (actor) this.requireAdmin(actor);
    return listJobsRows(this.db, q);
  }

  markUrgent(jobId: string, actor?: UserProfile): void {
    if (actor) this.requireAdmin(actor);
    markUrgentJob(this.jobDeps, jobId);
    this.dispatchJobs();
  }

  reassignJob(jobId: string, worker: string, actor?: UserProfile): void {
    if (actor) this.requireAdmin(actor);
    reassignJobFn(this.jobDeps, jobId, worker);
    this.dispatchJobs();
  }

  listWorkers(actor?: UserProfile): WorkerStatus[] {
    if (actor) this.requireAdmin(actor);
    return listWorkersFn(this.db, this.config);
  }

  metrics(actor?: UserProfile): Metrics {
    if (actor) this.requireAdmin(actor);
    return metricsFn(this.db);
  }

  /** MCP 用（T6）。受付後、続けて振り分ける */
  delegate(projectId: string, input: DelegateInput): DelegateOutput {
    const out = tx(this.db, () => delegateJob(this.jobDeps, projectId, input));
    this.dispatchJobs();
    return out;
  }

  getDelegation(projectId: string, jobIds: string[]): DelegationResult[] {
    return getDelegationJobs(this.db, projectId, jobIds);
  }

  // ── 統括 MCP（§6.9・T6） ──────────────────────────────

  reportProgress(projectId: string, input: z.infer<typeof ReportProgressInput>): void {
    const runId = activeRunId(this.db, projectId);
    if (!runId) throw new ToolError("no_active_run", "no active run");
    const cfg = this.config.project(projectId);
    if (!cfg?.milestones.some((m) => m.number === input.milestone)) {
      throw new ToolError("unknown_milestone", `unknown milestone: ${input.milestone}`);
    }
    const now = this.clock.now();
    this.db.prepare(
      "INSERT INTO progress_reports (project_id, run_id, milestone, status, done, next, blockers, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      projectId, runId, input.milestone, input.status,
      JSON.stringify(input.done), JSON.stringify(input.next), JSON.stringify(input.blockers), now,
    );
    this.db.prepare("UPDATE projects SET last_report_at = ? WHERE id = ?").run(now, projectId);
    this.bus.publish({ type: "progress_reported", project_id: projectId, milestone: input.milestone, status: input.status });
  }

  escalate(projectId: string, input: EscalateInput): { ticket_id: string } {
    const policy = this.config.project(projectId)?.approval_policy ?? "important_all";
    return escalateTicket(this.ticketDeps, projectId, input, policy);
  }

  getPrecedents(projectId: string, input: z.infer<typeof GetPrecedentsInput>): Precedent[] {
    return getPrecedentsTicket(this.ticketDeps, projectId, input);
  }

  finishRun(projectId: string, input: FinishRunInput): void {
    finishRunTicket(this.ticketDeps, projectId, input);
  }

  /** トークンの sha256 が一致する部の ID。設定にない部は null */
  authenticate(bearerToken: string): string | null {
    const row = this.db.prepare("SELECT id FROM projects WHERE mcp_token_hash = ?").get(hashToken(bearerToken)) as
      | { id: string }
      | undefined;
    if (!row || !this.config.project(row.id)) return null;
    return row.id;
  }

  callTool(projectId: string, name: string, args: unknown): ReturnType<typeof callToolMcp> {
    return callToolMcp(this, projectId, name, args);
  }

  toolList(projectId: string): ReturnType<typeof toolListForKinds> {
    return toolListForKinds(this.config.effectiveKinds(projectId));
  }

  /** 振り分け（§7.2）。tx の中で dispatch を呼び、コミット後にコマンドを送る */
  private dispatchJobs(): void {
    const cmds = tx(this.db, () => dispatchJobsFn(this.jobDeps));
    for (const c of cmds) this.executor.execute(c);
  }

  // ── 実行系からの報告（ジョブの分） ────────────────────

  jobStarted(jobId: string, pid: number, worktreePath: string, branch?: string): void {
    this.db.prepare("UPDATE jobs SET pid = ?, worktree_path = ?, branch = ? WHERE id = ? AND status = 'running'")
      .run(pid, worktreePath, branch ?? null, jobId);
  }

  jobEvents(jobId: string, events: RunEvent[]): void {
    tx(this.db, () => {
      const job = this.db.prepare("SELECT project_id FROM jobs WHERE id = ?").get(jobId) as
        | { project_id: string }
        | undefined;
      if (!job) return; // 知らない jobId は何もしない
      for (const ev of events) {
        this.db.prepare(
          "INSERT INTO events (project_id, job_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(job.project_id, jobId, ev.seq, ev.type, ev.at, JSON.stringify(ev));
        this.bus.publish({ type: "run_event", event: ev });
      }
    });
  }

  jobFinished(jobId: string, outcome: JobOutcome): void {
    const r = tx(this.db, () => finishJob(this.jobDeps, jobId, outcome));
    if (r !== undefined && r.settled) this.handleEvent(r.projectId, { type: "job_settled" });
    this.dispatchJobs();
  }

  // ── そのほかの読み出し ────────────────────────────────

  /** seq 昇順。afterSeq を strictly 超えるものだけ */
  getRunEvents(runId: string, afterSeq?: number, actor?: UserProfile): RunEvent[] {
    if (actor) {
      const run = this.db.prepare("SELECT project_id FROM runs WHERE id = ?").get(runId) as
        | { project_id: string }
        | undefined;
      if (run) this.requireAccess(actor, run.project_id);
      else if (!actor.is_admin) throw new PlaneError("forbidden", "access denied");
    }
    const rows = (afterSeq === undefined
      ? this.db.prepare("SELECT payload FROM events WHERE run_id = ? ORDER BY seq ASC").all(runId)
      : this.db.prepare("SELECT payload FROM events WHERE run_id = ? AND seq > ? ORDER BY seq ASC").all(runId, afterSeq)
    ) as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload) as RunEvent);
  }

  listNotifications(actor?: UserProfile): Notification[] {
    const allowed = actor ? accessibleProjectIds(this.db, actor) : null;
    return listNotifications(this.db, 100, allowed);
  }

  // ── 実行系からの報告（ランの分） ──────────────────────

  runStarted(runId: string, pid: number): void {
    this.db.prepare("UPDATE runs SET pid = ? WHERE id = ?").run(pid, runId);
  }

  runEvents(runId: string, events: RunEvent[]): void {
    tx(this.db, () => {
      const run = this.db.prepare("SELECT project_id FROM runs WHERE id = ?").get(runId) as
        { project_id: string } | undefined;
      if (!run) return; // 知らない runId は何もしない
      for (const ev of events) {
        this.db.prepare(
          "INSERT INTO events (project_id, run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(run.project_id, runId, ev.seq, ev.type, ev.at, JSON.stringify(ev));
        if (ev.type === "run_started") {
          this.db.prepare("UPDATE runs SET session_id = ? WHERE id = ?").run(ev.session_id, runId);
          this.db.prepare("UPDATE projects SET session_id = ? WHERE id = ?").run(ev.session_id, run.project_id);
        }
        this.bus.publish({ type: "run_event", event: ev });
      }
    });
  }

  runExited(runId: string, exitCode: number | null, exit: ExitClass): void {
    tx(this.db, () => {
      const run = this.db.prepare(
        "SELECT project_id, finish_status, interrupt_reason FROM runs WHERE id = ?",
      ).get(runId) as RunRow | undefined;
      if (!run) return; // 知らない runId は何もしない
      const now = this.clock.now();
      const sum = this.sumUsage(runId);
      this.db.prepare(
        "UPDATE runs SET ended_at = ?, exit_code = ?, input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?",
      ).run(now, exitCode, sum.input_tokens, sum.output_tokens, sum.cost_usd, runId);
      const usage: Usage = {
        input_tokens: sum.input_tokens,
        output_tokens: sum.output_tokens,
        cache_read_tokens: sum.cache_read_tokens,
        ...(sum.cost_usd !== null ? { cost_usd: sum.cost_usd } : {}),
      };

      // run_finished はコントロールプレーンが作る（§2-30）。seq はそのランの最大 seq + 1
      const maxSeq = (this.db.prepare("SELECT max(seq) AS m FROM events WHERE run_id = ?").get(runId) as
        | { m: number | null }
        | undefined)?.m;
      const finished: RunEvent = {
        type: "run_finished",
        project_id: run.project_id,
        run_id: runId,
        seq: (maxSeq ?? -1) + 1,
        at: now,
        exit_code: exitCode,
        usage,
        finish_called: run.finish_status !== null,
      };
      this.db.prepare(
        "INSERT INTO events (project_id, run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(finished.project_id, runId, finished.seq, finished.type, finished.at, JSON.stringify(finished));
      this.bus.publish({ type: "run_event", event: finished });

      // 社長の操作で割り込んだランの終了は状態遷移に渡さない（§2-18）
      if (run.interrupt_reason !== "user") {
        this.handleEventInner(run.project_id, exitToEvent(exit, run.finish_status));
      }
      // 保留中の起動（§5）。handleEvent が起動した場合は保留を捨てる
      const pend = this.pendingLaunches.get(run.project_id);
      if (pend !== undefined) {
        this.pendingLaunches.delete(run.project_id);
        if (activeRunId(this.db, run.project_id) === undefined) {
          this.launchRun(run.project_id, pend.mode, pend.inject);
        }
      }
    });
    this.commitSideEffects();
  }

  // ── 時間と復元 ────────────────────────────────────────

  tick(): void {
    const now = this.clock.now();
    const nowMs = Date.parse(now);
    // 1. 予算待ちの解除
    const quotaRows = this.db.prepare(
      "SELECT id FROM projects WHERE state = 'waiting_quota' AND quota_reset_at IS NOT NULL AND quota_reset_at <= ?",
    ).all(now) as { id: string }[];
    for (const p of quotaRows) this.handleEvent(p.id, { type: "quota_reset" });
    // 2. 連絡途絶（max(ラン開始, last_report_at) + stall_timeout_min）
    const stallRows = this.db.prepare(
      "SELECT r.project_id AS project_id, r.started_at AS started_at, p.last_report_at AS last_report_at" +
        " FROM runs AS r JOIN projects AS p ON p.id = r.project_id" +
        " WHERE r.ended_at IS NULL AND r.interrupt_reason IS NULL",
    ).all() as { project_id: string; started_at: string; last_report_at: string | null }[];
    for (const r of stallRows) {
      const timeoutMin = this.config.project(r.project_id)?.stall_timeout_min ?? 30;
      const base = Math.max(Date.parse(r.started_at), r.last_report_at === null ? 0 : Date.parse(r.last_report_at));
      if (base + timeoutMin * 60_000 <= nowMs) this.handleEvent(r.project_id, { type: "report_timeout" });
    }
    // 3. 決裁待ちの督促
    remindDue(this.ticketDeps);
    // 4. ジョブの振り分け
    this.dispatchJobs();
  }

  recover(): void {
    const rows = this.db.prepare(
      "SELECT id FROM runs WHERE ended_at IS NULL ORDER BY started_at ASC",
    ).all() as { id: string }[];
    for (const r of rows) this.runExited(r.id, null, { kind: "ok" });
    // 実行中に切れたジョブを待ちに戻す（attempt はそのまま）。振り分けで再び起動される
    this.db.prepare(
      "UPDATE jobs SET status = 'queued', started_at = NULL, pid = NULL, worktree_path = NULL, branch = NULL" +
        " WHERE status = 'running'",
    ).run();
    this.dispatchJobs();
  }

  /**
   * ランナー接続時（hello）に、DB 上は実行中だが実際にはランナーに存在しないランを整理・再起動する。
   * ランナー未接続時に「開始」や「停止」が押されて取り残されたランの詰まりを防ぐ。
   */
  reconcileRunnerRuns(activeRunIds: readonly string[]): void {
    const alive = new Set(activeRunIds);
    const rows = this.db.prepare(
      "SELECT r.id, r.project_id, r.pid, r.interrupt_reason, p.state, p.session_id" +
        " FROM runs AS r JOIN projects AS p ON p.id = r.project_id" +
        " WHERE r.ended_at IS NULL ORDER BY r.started_at ASC",
    ).all() as {
      id: string;
      project_id: string;
      pid: number | null;
      interrupt_reason: "user" | "stall" | null;
      state: ProjectState;
      session_id: string | null;
    }[];
    const now = this.clock.now();
    for (const r of rows) {
      if (alive.has(r.id)) continue;
      if (r.pid === null && r.interrupt_reason === null && r.state === "running") {
        // ランナー未接続時に開始されて未起動のまま残っていたラン → 閉じて即座に新しいランを起動する
        tx(this.db, () => {
          this.db.prepare("UPDATE runs SET ended_at = ? WHERE id = ?").run(now, r.id);
          this.launchRun(r.project_id, r.session_id ? "resume" : "new", r.session_id ? "continue" : null);
        });
        this.commitSideEffects();
      } else {
        this.runExited(r.id, null, { kind: "ok" });
      }
    }
    this.dispatchJobs();
  }

  // ── 内部 ─────────────────────────────────────────────

  private projectRow(id: string): ProjectRow | undefined {
    return this.db.prepare(
      "SELECT id, display_name, state, state_changed_at, last_report_at FROM projects WHERE id = ?",
    ).get(id) as ProjectRow | undefined;
  }

  /** 設定更新後に行（display_name）・トークン・スナップショットを同期し直す（新しい部も含む） */
  private resyncProjects(): void {
    if (this.syncProjectsFn) {
      this.syncProjectsFn(this.db, this.config, this.clock);
    } else {
      syncProjectsDb(this.db, this.config, this.clock);
    }
    this.onConfigChangeFn?.();
  }

  private currentSnapshotId(id: string): string {
    const row = this.db.prepare("SELECT config_snapshot_id AS s FROM projects WHERE id = ?").get(id) as
      | { s: number | null }
      | undefined;
    if (row === undefined || row.s === null) throw new PlaneError("not_found", `project not found: ${id}`);
    return String(row.s);
  }

  private summary(row: ProjectRow): ProjectSummary {
    const cfg = this.config.project(row.id);
    const pending = (this.db.prepare("SELECT count(*) AS n FROM tickets WHERE project_id = ? AND status IN ('pending', 'signing')")
      .get(row.id) as { n: number }).n;
    const blocking = (this.db.prepare(
      "SELECT count(*) AS n FROM tickets WHERE project_id = ? AND status IN ('pending', 'signing') AND blocking = 'all'",
    ).get(row.id) as { n: number }).n;
    const milestones = (cfg?.milestones ?? []).map((m) => {
      const items = (cfg?.work_items ?? []).filter((w) => w.milestone === m.number);
      return { ...m, done: items.filter((w) => w.state === "closed").length, total: items.length };
    });
    const s: ProjectSummary = {
      id: row.id,
      display_name: row.display_name,
      state: row.state,
      state_changed_at: row.state_changed_at,
      pending_tickets: pending,
      blocking_tickets: blocking,
      milestones,
    };
    if (row.last_report_at !== null) s.last_report_at = row.last_report_at;
    const run = this.db.prepare("SELECT id FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT 1").get(row.id) as
      | { id: string }
      | undefined;
    if (run !== undefined) s.last_run_id = run.id;
    return ProjectSummarySchema.parse(s);
  }

  /** そのランの usage イベントの合計。cost_usd を持つイベントがなければ cost_usd は null */
  private sumUsage(runId: string): {
    input_tokens: number; output_tokens: number; cache_read_tokens: number; cost_usd: number | null;
  } {
    const rows = this.db.prepare("SELECT payload FROM events WHERE run_id = ? AND type = 'usage'")
      .all(runId) as { payload: string }[];
    let input = 0;
    let output = 0;
    let cache = 0;
    let cost: number | null = null;
    for (const r of rows) {
      const u = (JSON.parse(r.payload) as { usage: Usage }).usage;
      input += u.input_tokens;
      output += u.output_tokens;
      cache += u.cache_read_tokens;
      if (u.cost_usd !== undefined) cost = (cost ?? 0) + u.cost_usd;
    }
    return { input_tokens: input, output_tokens: output, cache_read_tokens: cache, cost_usd: cost };
  }

  /** handleEvent（トップレベルから呼ばれる方）。コミット後にコマンドと project_state を流す */
  private handleEvent(projectId: string, ev: MachineEvent): void {
    const top = !this.db.isTransaction;
    tx(this.db, () => {
      this.handleEventInner(projectId, ev);
    });
    if (top) this.commitSideEffects();
  }

  private commitSideEffects(): void {
    const cmds = this.cmdQueue;
    this.cmdQueue = [];
    for (const c of cmds) this.executor.execute(c);
    const evs = this.stateQueue;
    this.stateQueue = [];
    for (const e of evs) this.bus.publish({ type: "project_state", ...e });
  }

  /** §6.4。トランザクションの中で読む・遷移・Effect 実行。外側トランザクションがあればそこに合流する */
  private handleEventInner(projectId: string, ev: MachineEvent): void {
    const row = this.projectRow(projectId);
    if (!row) throw new PlaneError("not_found", `project not found: ${projectId}`);
    const now = this.clock.now();
    const ctx: Context = {
      pendingBlockingTickets: pendingBlockingCount(this.db, projectId),
      hasUnappliedDecisions: hasUnappliedDecisions(this.db, projectId),
      hasPendingMemos: hasPendingMemos(this.db, projectId),
      nudgeCount: (this.db.prepare("SELECT nudge_count FROM projects WHERE id = ?").get(projectId) as
        { nudge_count: number }).nudge_count,
      maxNudges: 2,
      activeRun: activeRunId(this.db, projectId) !== undefined,
      outstandingJobs: (this.db.prepare(
        "SELECT count(*) AS n FROM jobs WHERE project_id = ? AND status IN ('queued', 'running')",
      ).get(projectId) as { n: number }).n,
      quotaRetryAt: new Date(Date.parse(now) + 30 * 60_000).toISOString(),
    };
    const pausedFrom = (this.db.prepare("SELECT paused_from FROM projects WHERE id = ?").get(projectId) as
      { paused_from: ProjectState | null }).paused_from;
    if (pausedFrom !== null) ctx.pausedFrom = pausedFrom;

    const tr = transition(row.state, ev, ctx);
    if (tr.effects.length === 0 && (tr.reason.startsWith("ignored:") || tr.reason === "pause_ignored")) return;

    if (tr.next !== row.state) {
      if (tr.next === "paused") {
        this.db.prepare("UPDATE projects SET state = ?, state_changed_at = ?, paused_from = ? WHERE id = ?")
          .run(tr.next, now, row.state, projectId);
      } else if (row.state === "paused") {
        this.db.prepare("UPDATE projects SET state = ?, state_changed_at = ?, paused_from = NULL WHERE id = ?")
          .run(tr.next, now, projectId);
      } else {
        this.db.prepare("UPDATE projects SET state = ?, state_changed_at = ? WHERE id = ?")
          .run(tr.next, now, projectId);
      }
    }
    this.db.prepare(
      "INSERT INTO project_transitions (project_id, from_state, to_state, reason, at) VALUES (?, ?, ?, ?, ?)",
    ).run(projectId, row.state, tr.next, tr.reason, now);

    for (const eff of tr.effects) {
      switch (eff.type) {
        case "reset_nudges":
          this.db.prepare("UPDATE projects SET nudge_count = 0 WHERE id = ?").run(projectId);
          break;
        case "schedule":
          this.db.prepare("UPDATE projects SET quota_reset_at = ? WHERE id = ?").run(eff.at, projectId);
          break;
        case "notify": {
          if (eff.category === "completed") {
            const last = this.db.prepare(
              "SELECT finish_summary FROM runs WHERE project_id = ? ORDER BY started_at DESC, id DESC LIMIT 1",
            ).get(projectId) as { finish_summary: string | null } | undefined;
            recordNotification(this.db, this.clock, {
              category: "completed", blocking: false, project_id: projectId,
              title: `${row.display_name}の業務が完了しました`, body: last?.finish_summary ?? "",
            });
          } else {
            recordNotification(this.db, this.clock, {
              category: "failed", blocking: false, project_id: projectId,
              title: `${row.display_name}で問題が発生しました`, body: tr.reason,
            });
          }
          break;
        }
        case "interrupt_run": {
          const runId = activeRunId(this.db, projectId);
          if (runId === undefined) break;
          const reason = ev.type === "report_timeout" ? "stall" : "user";
          this.db.prepare("UPDATE runs SET interrupt_reason = ? WHERE id = ?").run(reason, runId);
          this.cmdQueue.push({ type: "pause", projectId, runId });
          break;
        }
        case "launch": {
          // 実行中ランがあれば終了まで保留（§2-19）。後から来た起動で上書きする
          if (activeRunId(this.db, projectId) !== undefined) {
            this.pendingLaunches.set(projectId, { mode: eff.mode, inject: eff.inject });
          } else {
            this.launchRun(projectId, eff.mode, eff.inject);
          }
          break;
        }
      }
    }

    if (ev.type === "user_stop") {
      // 停止はセッションを切り、待ち・実行中ジョブを取り消す（§2-26）。保留中の起動も捨てる
      this.pendingLaunches.delete(projectId);
      this.db.prepare("UPDATE projects SET session_id = NULL WHERE id = ?").run(projectId);
      // まだランナー上でプロセス起動されていないラン（pid IS NULL）はその場で閉じる
      this.db.prepare("UPDATE runs SET ended_at = ? WHERE project_id = ? AND ended_at IS NULL AND pid IS NULL")
        .run(now, projectId);
      const jobs = this.db.prepare(
        "SELECT id, worker, status FROM jobs WHERE project_id = ? AND status IN ('queued', 'running')",
      ).all(projectId) as { id: string; worker: string; status: string }[];
      for (const j of jobs) {
        this.db.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(now, j.id);
        if (j.status === "running") this.cmdQueue.push({ type: "cancel", projectId, jobId: j.id });
        this.bus.publish({ type: "job_updated", job_id: j.id, project_id: projectId, worker: j.worker, status: "cancelled" });
      }
    }

    if (tr.next !== row.state || tr.effects.length > 0) {
      this.stateQueue.push({ project_id: projectId, from: row.state, to: tr.next, reason: tr.reason });
    }
  }

  /** ランの起動（§6.5）。トランザクションの中で呼ばれる */
  private launchRun(projectId: string, mode: "new" | "resume", inject: Inject | null): void {
    const cfg = this.config.project(projectId);
    if (!cfg) throw new PlaneError("not_found", `project not found: ${projectId}`);
    const p = this.db.prepare("SELECT session_id FROM projects WHERE id = ?").get(projectId) as
      { session_id: string | null };
    let m = mode;
    if (m === "resume" && p.session_id === null) m = "new"; // resume できないなら new として扱う
    const runId = newRunId(this.clock);
    this.db.prepare(
      "INSERT INTO runs (id, project_id, cli, mode, inject_kind, started_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(runId, projectId, cfg.pm.cli, m, m === "new" ? null : inject, this.clock.now());
    if (inject === "nudge") {
      this.db.prepare("UPDATE projects SET nudge_count = nudge_count + 1 WHERE id = ?").run(projectId);
    }
    // 未注入の決裁・伝言メモは注入の種類にかかわらず必ず載せる（§2-21）
    const inj = takeInjections(this.ticketDeps, projectId, runId);
    let prompt: string;
    if (m === "new") {
      prompt = initialPrompt({
        displayName: cfg.display_name,
        milestones: cfg.milestones,
        baseBranch: cfg.git.base_branch,
        mergeApproval: cfg.git.merge_approval,
      });
      if (inj.decisions.length > 0 || inj.memos.length > 0) {
        prompt += "\n\n" + resumePrompt({ inject: "memo", decisions: inj.decisions, memos: inj.memos });
      }
    } else {
      prompt = resumePrompt({ inject: inject ?? "continue", decisions: inj.decisions, memos: inj.memos });
    }
    if (m === "new") {
      this.cmdQueue.push({ type: "start_run", projectId, runId, prompt });
    } else {
      const sessionId = p.session_id;
      if (sessionId === null) return; // 上で new に切り替わっているので来ない
      if (inject === "nudge") this.cmdQueue.push({ type: "nudge", projectId, runId, sessionId, prompt });
      else this.cmdQueue.push({ type: "resume_with_decision", projectId, runId, sessionId, prompt });
    }
  }
}
