// REST の呼び出し（core の api.ts の ROUTES に対応）。失敗は ApiError にまとめる
import type { z } from "zod";
import type {
  Job as JobSchema, Metrics as MetricsSchema, Notification, ProjectConfig, ProjectSummary as ProjectSummarySchema, RepoCandidate as RepoCandidateSchema,
  RunEvent, Ticket as TicketSchema, WorkerStatus, WorkersFile,
} from "@ringi/core";

export type Ticket = z.infer<typeof TicketSchema>;
export type Job = z.infer<typeof JobSchema>;
export type Metrics = z.infer<typeof MetricsSchema>;
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type RepoCandidate = z.infer<typeof RepoCandidateSchema>;
export type { Notification, ProjectConfig, RunEvent, WorkerStatus, WorkersFile };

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
  projects: () => call<ProjectSummary[]>("GET", "/api/projects"),
  project: (p: string) => call<ProjectSummary>("GET", `/api/projects/${id(p)}`),
  control: (p: string, action: Action) => call<{ ok: true }>("POST", `/api/projects/${id(p)}/control`, { action }),
  memo: (p: string, text: string) => call<{ memo_id: string }>("POST", `/api/projects/${id(p)}/memos`, { text }),
  config: (p: string) => call<ProjectConfig>("GET", `/api/projects/${id(p)}/config`),
  putConfig: (p: string, cfg: unknown) => call<{ snapshot_id: string }>("PUT", `/api/projects/${id(p)}/config`, cfg),
  repos: () => call<RepoCandidate[]>("GET", "/api/repos"),
  createProject: (cfg: unknown) => call<{ project_id: string; snapshot_id: string }>("POST", "/api/projects", cfg),
  tickets: (o: { status?: "pending" | "decided" | "applied"; project_id?: string } = {}) =>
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
  runEvents: (r: string, after?: number) =>
    call<RunEvent[]>("GET", `/api/runs/${id(r)}/events${q({ after_seq: after === undefined ? undefined : String(after) })}`),
  metrics: () => call<Metrics>("GET", "/api/metrics"),
  notifications: () => call<Notification[]>("GET", "/api/notifications"),
};
