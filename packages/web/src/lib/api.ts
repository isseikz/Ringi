// REST の呼び出し（core の api.ts の ROUTES に対応）。失敗は ApiError にまとめる
import type { z } from "zod";
import type {
  AcceptInvitationRequest, CreateInvitationRequest, Invitation, Job as JobSchema, Metrics as MetricsSchema,
  ModelCatalog, Notification, ProjectConfig, ProjectMember, ProjectSummary as ProjectSummarySchema,
  RepoCandidate as RepoCandidateSchema, RunEvent, RunnerInfo, Ticket as TicketSchema,
  UpdateProfileRequest, UserProfile, WorkerStatus, WorkersFile,
} from "@ringi/core";

export type Ticket = z.infer<typeof TicketSchema>;
export type Job = z.infer<typeof JobSchema>;
export type Metrics = z.infer<typeof MetricsSchema>;
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type RepoCandidate = z.infer<typeof RepoCandidateSchema>;
export type {
  AcceptInvitationRequest, CreateInvitationRequest, Invitation, ModelCatalog, Notification, ProjectConfig,
  ProjectMember, RunEvent, RunnerInfo, UpdateProfileRequest, UserProfile, WorkerStatus, WorkersFile,
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data as { error?: string; message?: string };
    throw new ApiError(res.status, e.error ?? "error", e.message ?? `${res.status} ${res.statusText}`);
  }
  return data as T;
}

const q = (o: Record<string, string | undefined>): string => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};
const id = encodeURIComponent;

export type Action = "start" | "pause" | "resume" | "stop";
export type DecideBody = {
  verdict: "approve" | "send_back";
  option_id?: string;
  note?: string;
  scope?: "project" | "global";
  tags?: string[];
};

export const api = {
  me: () => call<{ user: UserProfile; auth_mode: "none" | "external" }>("GET", "/api/me"),
  updateMe: (body: UpdateProfileRequest) => call<UserProfile>("PUT", "/api/me", body),
  projects: () => call<ProjectSummary[]>("GET", "/api/projects"),
  project: (p: string) => call<ProjectSummary>("GET", `/api/projects/${id(p)}`),
  control: (p: string, action: Action) => call<{ ok: true }>("POST", `/api/projects/${id(p)}/control`, { action }),
  memo: (p: string, text: string) => call<{ memo_id: string }>("POST", `/api/projects/${id(p)}/memos`, { text }),
  config: (p: string) => call<ProjectConfig>("GET", `/api/projects/${id(p)}/config`),
  putConfig: (p: string, cfg: unknown) => call<{ snapshot_id: string }>("PUT", `/api/projects/${id(p)}/config`, cfg),
  repos: () => call<RepoCandidate[]>("GET", "/api/repos"),
  models: () => call<ModelCatalog>("GET", "/api/models"),
  createProject: (cfg: unknown) => call<{ project_id: string; snapshot_id: string }>("POST", "/api/projects", cfg),
  projectMembers: (p: string) => call<ProjectMember[]>("GET", `/api/projects/${id(p)}/members`),
  removeProjectMember: (p: string, userId: string) =>
    call<{ ok: true }>("DELETE", `/api/projects/${id(p)}/members/${id(userId)}`),
  invitations: (p: string) => call<Invitation[]>("GET", `/api/projects/${id(p)}/invitations`),
  createInvitation: (p: string, body: Partial<CreateInvitationRequest> = {}) =>
    call<Invitation>("POST", `/api/projects/${id(p)}/invitations`, body),
  invitation: (token: string) => call<Invitation>("GET", `/api/invitations/${id(token)}`),
  acceptInvitation: (token: string, body: AcceptInvitationRequest = {}) =>
    call<{ project_id: string; member: ProjectMember }>("POST", `/api/invitations/${id(token)}/accept`, body),
  tickets: (o: { status?: "pending" | "signing" | "decided" | "applied" | "inbox"; project_id?: string } = {}) =>
    call<Ticket[]>("GET", `/api/tickets${q(o)}`),
  ticket: (t: string) => call<Ticket>("GET", `/api/tickets/${id(t)}`),
  decide: (t: string, body: DecideBody) => call<{ ok: true }>("POST", `/api/tickets/${id(t)}/decision`, body),
  revoke: (t: string) => call<{ ok: true }>("DELETE", `/api/tickets/${id(t)}/decision`),
  bulkApprove: (ids: string[]) =>
    call<{ approved: string[]; rejected: string[] }>("POST", "/api/tickets/bulk-approve", { ticket_ids: ids }),
  jobs: (o: { worker?: string; status?: string } = {}) => call<Job[]>("GET", `/api/jobs${q(o)}`),
  urgent: (j: string) => call<{ ok: true }>("POST", `/api/jobs/${id(j)}/urgent`),
  reassign: (j: string, worker: string) => call<{ ok: true }>("POST", `/api/jobs/${id(j)}/reassign`, { worker }),
  workers: () => call<WorkerStatus[]>("GET", "/api/workers"),
  workersConfig: () => call<WorkersFile>("GET", "/api/workers/config"),
  putWorkersConfig: (w: unknown) => call<{ ok: true }>("PUT", "/api/workers/config", w),
  runners: () => call<RunnerInfo[]>("GET", "/api/runners"),
  createRunner: (name: string) => call<{ runner: RunnerInfo; token: string }>("POST", "/api/runners", { name }),
  runEvents: (r: string, after?: number) =>
    call<RunEvent[]>("GET", `/api/runs/${id(r)}/events${q({ after_seq: after === undefined ? undefined : String(after) })}`),
  metrics: () => call<Metrics>("GET", "/api/metrics"),
  notifications: () => call<Notification[]>("GET", "/api/notifications"),
};
