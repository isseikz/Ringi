// ジョブの受付・振り分け・終了・再試行・緊急・付け替えと指標（DESIGN-D4 §7）
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { DelegationResult as DelegationResultSchema, FIXED, Job as JobSchema, Metrics as MetricsSchema } from "@ringi/core";
import type { DelegateInput, DelegateOutput, JobStatus, WorkerStatus } from "@ringi/core";

import type { Clock } from "../clock.ts";
import { newJobId } from "../clock.ts";
import { resolveDelegation } from "../delegation/resolve.ts";
import { estimateEtaS, nextToStart, orderQueue } from "../queue/order.ts";
import type { QueuedJob } from "../queue/order.ts";
import type { EventBus } from "./bus.ts";
import type { ConfigStore } from "./config-store.ts";
import { PlaneError, ToolError } from "./errors.ts";
import { recordNotification } from "./notifications.ts";
import { jobPrompt } from "./prompts.ts";
import type { ExecutorCommand, JobOutcome } from "./plane.ts";

type Job = z.infer<typeof JobSchema>;
type DelegationResult = z.infer<typeof DelegationResultSchema>;
type Metrics = z.infer<typeof MetricsSchema>;

export interface JobDeps {
  db: DatabaseSync;
  clock: Clock;
  bus: EventBus;
  config: ConfigStore;
}

interface QueueRow {
  id: string;
  status: JobStatus;
  enqueued_at: string;
  urgent_at: string | null;
}

function toQueued(r: QueueRow): QueuedJob {
  const q: QueuedJob = { id: r.id, status: r.status, enqueuedAt: r.enqueued_at };
  if (r.urgent_at !== null) q.urgentAt = r.urgent_at;
  return q;
}

/** そのワーカーの done / failed の直近20件の平均所要秒。実績がなければ 300 */
export function avgDurationS(db: DatabaseSync, worker: string): number {
  const rows = db.prepare(
    "SELECT started_at, finished_at FROM jobs" +
      " WHERE worker = ? AND status IN ('done', 'failed')" +
      " AND started_at IS NOT NULL AND finished_at IS NOT NULL" +
      " ORDER BY finished_at DESC LIMIT 20",
  ).all(worker) as { started_at: string; finished_at: string }[];
  if (rows.length === 0) return 300;
  let sum = 0;
  for (const r of rows) sum += (Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000;
  return sum / rows.length;
}

export function workerCounts(db: DatabaseSync, worker: string): { queued: number; running: number } {
  const queued = (db.prepare("SELECT count(*) AS n FROM jobs WHERE worker = ? AND status = 'queued'")
    .get(worker) as { n: number }).n;
  const running = (db.prepare("SELECT count(*) AS n FROM jobs WHERE worker = ? AND status = 'running'")
    .get(worker) as { n: number }).n;
  return { queued, running };
}

/** いまそのワーカーに積んだ場合の待ち見込み。ワーカーが設定になければ 0 */
export function workerEtaS(db: DatabaseSync, config: ConfigStore, worker: string): number {
  const def = config.workers()[worker];
  if (!def) return 0;
  const c = workerCounts(db, worker);
  return estimateEtaS(c.queued, def.max_parallel, avgDurationS(db, worker), c.running);
}

/** queued のジョブのキュー位置（0 始まり）。queued でなければ undefined */
export function queuePosition(db: DatabaseSync, jobId: string): number | undefined {
  const self = db.prepare("SELECT worker, status FROM jobs WHERE id = ?").get(jobId) as
    | { worker: string; status: JobStatus }
    | undefined;
  if (!self || self.status !== "queued") return undefined;
  const rows = db.prepare(
    "SELECT id, status, enqueued_at, urgent_at FROM jobs WHERE worker = ? AND status = 'queued'",
  ).all(self.worker) as unknown as QueueRow[];
  return orderQueue(rows.map(toQueued)).findIndex((j) => j.id === jobId);
}

// ── 受付（§7.1）─────────────────────────────────────────

export function delegate(d: JobDeps, projectId: string, input: DelegateInput): DelegateOutput {
  const { db, clock, bus, config } = d;
  const run = db.prepare("SELECT id FROM runs WHERE project_id = ? AND ended_at IS NULL").get(projectId) as
    | { id: string }
    | undefined;
  if (!run) throw new ToolError("no_active_run", "no active run");
  const cfg = config.project(projectId);
  if (!cfg) throw new PlaneError("not_found", `project not found: ${projectId}`);

  const res = resolveDelegation(
    input, config.effectiveKinds(projectId), cfg, (w) => ({ etaS: workerEtaS(db, config, w) }),
  );
  if (!res.ok) throw new ToolError(res.error, `${res.error}: ${res.kind}`, { kind: res.kind, missing: res.missing });

  const snapshotId = (db.prepare("SELECT config_snapshot_id AS s FROM projects WHERE id = ?").get(projectId) as
    { s: number | null }).s;
  const now = clock.now();
  const id = newJobId(clock);
  db.prepare(
    "INSERT INTO jobs (id, project_id, run_id, kind, worker, resolved_by, fallback_reason, config_snapshot_id," +
      " status, attempt, enqueued_at, input_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 1, ?, ?)",
  ).run(id, projectId, run.id, res.kind, res.worker, res.resolvedBy, res.fallbackReason ?? null,
    snapshotId, now, JSON.stringify(input));

  const pos = queuePosition(db, id) ?? 0;
  bus.publish({ type: "job_updated", job_id: id, project_id: projectId, worker: res.worker, status: "queued", queue_position: pos });
  const maxParallel = config.workers()[res.worker]?.max_parallel ?? 1;
  const counts = workerCounts(db, res.worker);
  const etaS = estimateEtaS(pos, maxParallel, avgDurationS(db, res.worker), counts.running);
  const out: DelegateOutput = {
    job_id: id, resolved_worker: res.worker, resolved_by: res.resolvedBy, queue_position: pos, eta_s: etaS,
  };
  if (res.fallbackReason !== undefined) out.fallback_reason = res.fallbackReason;
  return out;
}

// ── 振り分け（§7.2）─────────────────────────────────────

export function dispatch(d: JobDeps): ExecutorCommand[] {
  const { db, clock, bus, config } = d;
  const now = clock.now();
  const cmds: ExecutorCommand[] = [];
  for (const [worker, def] of Object.entries(config.workers())) {
    const rows = db.prepare(
      "SELECT id, project_id, kind, status, attempt, enqueued_at, urgent_at, input_json FROM jobs" +
        " WHERE worker = ? AND status IN ('queued', 'running')",
    ).all(worker) as {
      id: string; project_id: string; kind: string; status: JobStatus; attempt: number;
      enqueued_at: string; urgent_at: string | null; input_json: string;
    }[];
    const jobs = rows.map((r) => ({ ...toQueued(r), project_id: r.project_id, kind: r.kind, input_json: r.input_json, attempt: r.attempt }));
    const picked = nextToStart(jobs, def.max_parallel);
    if (picked.length === 0) continue; // 設定にないワーカーは来ない。空かない queued は触らない
    for (const j of picked) {
      db.prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?").run(now, j.id);
      const input = JSON.parse(j.input_json) as DelegateInput;
      cmds.push({
        type: "start_job", projectId: j.project_id, jobId: j.id, attempt: j.attempt,
        worker, kind: j.kind,
        permissions: config.effectiveKinds(j.project_id)[j.kind]?.permissions ?? "read_only",
        input, prompt: jobPrompt(input),
      });
      bus.publish({ type: "job_updated", job_id: j.id, project_id: j.project_id, worker, status: "running" });
    }
    const c = workerCounts(db, worker);
    bus.publish({ type: "resource", worker, queued: c.queued, running: c.running, eta_s: workerEtaS(db, config, worker) });
  }
  return cmds;
}

// ── 終了（§7.3）─────────────────────────────────────────

export function finishJob(
  d: JobDeps, jobId: string, outcome: JobOutcome,
): { projectId: string; settled: boolean } | undefined {
  const { db, clock, bus, config } = d;
  const row = db.prepare(
    "SELECT id, project_id, kind, worker, status, attempt, result_json FROM jobs WHERE id = ?",
  ).get(jobId) as { id: string; project_id: string; kind: string; worker: string; status: JobStatus; attempt: number; result_json: string | null } | undefined;
  if (!row || row.status !== "running") return undefined; // 知らない・running でない（取り消し済み等）

  const now = clock.now();
  const usageRows = db.prepare("SELECT payload FROM events WHERE job_id = ? AND type = 'usage'")
    .all(jobId) as { payload: string }[];
  let inputTokens = 0;
  let outputTokens = 0;
  let cost: number | null = null;
  for (const r of usageRows) {
    const u = (JSON.parse(r.payload) as {
      usage: { input_tokens: number; output_tokens: number; cost_usd?: number };
    }).usage;
    inputTokens += u.input_tokens;
    outputTokens += u.output_tokens;
    if (u.cost_usd !== undefined) cost = (cost ?? 0) + u.cost_usd;
  }

  // 前の試行で保存された previous_attempts を読み、試行の記録を数え上げる
  const prevAttempts = row.result_json !== null
    ? (JSON.parse(row.result_json) as { previous_attempts?: unknown[] }).previous_attempts
    : undefined;
  const previousAttempts: unknown[] = Array.isArray(prevAttempts) ? prevAttempts : [];

  const result: Record<string, unknown> = {};
  if (outcome.summary !== undefined) result.summary = outcome.summary;
  if (outcome.message !== undefined) result.message = outcome.message;
  if (outcome.branch !== undefined) result.branch = outcome.branch;
  if (outcome.diffStat !== undefined) result.diffStat = outcome.diffStat;
  if (outcome.testResult !== undefined) result.testResult = outcome.testResult;
  if (outcome.stderrTail !== undefined) result.stderrTail = outcome.stderrTail;

  // 置き去りにする試行の記録（getDelegation の previous_attempts と同じ snake_case で保存する）
  const attemptRecord: Record<string, unknown> = { attempt: row.attempt, failure: outcome.failure ?? "unknown" };
  if (outcome.message !== undefined) attemptRecord.message = outcome.message;
  if (outcome.summary !== undefined) attemptRecord.summary = outcome.summary;
  if (outcome.testResult !== undefined) attemptRecord.test_result = outcome.testResult;
  if (outcome.stderrTail !== undefined) attemptRecord.stderr_tail = outcome.stderrTail;

  let status: JobStatus;
  if (outcome.ok) {
    status = "done";
    if (previousAttempts.length > 0) result.previous_attempts = previousAttempts;
    const resultJson = Object.keys(result).length > 0 ? JSON.stringify(result) : null;
    db.prepare(
      "UPDATE jobs SET status = 'done', passed = 1, finished_at = ?, result_json = ?," +
        " input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?",
    ).run(now, resultJson, inputTokens, outputTokens, cost, jobId);
  } else if (row.attempt < 1 + FIXED.jobRetryLimit) {
    // 再試行：受付時刻のまま並び直す（§2-23）。今回の試行を previous_attempts に足して残す
    status = "queued";
    result.previous_attempts = [...previousAttempts, attemptRecord];
    const resultJson = Object.keys(result).length > 0 ? JSON.stringify(result) : null;
    db.prepare(
      "UPDATE jobs SET status = 'queued', attempt = attempt + 1, started_at = NULL, pid = NULL," +
        " worktree_path = NULL, branch = NULL, failure = NULL, result_json = ?," +
        " input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?",
    ).run(resultJson, inputTokens, outputTokens, cost, jobId);
  } else {
    status = "failed";
    if (previousAttempts.length > 0) result.previous_attempts = previousAttempts;
    const resultJson = Object.keys(result).length > 0 ? JSON.stringify(result) : null;
    db.prepare(
      "UPDATE jobs SET status = 'failed', passed = 0, failure = ?, finished_at = ?, result_json = ?," +
        " input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?",
    ).run(outcome.failure ?? null, now, resultJson, inputTokens, outputTokens, cost, jobId);
    const displayName = (db.prepare("SELECT display_name FROM projects WHERE id = ?").get(row.project_id) as
      | { display_name: string }
      | undefined)?.display_name ?? row.project_id;
    let body = `${row.kind}：${outcome.failure ?? ""}`;
    if (outcome.message !== undefined) body += ` — ${outcome.message}`;
    recordNotification(db, clock, {
      category: "failed", blocking: false, project_id: row.project_id, job_id: jobId,
      title: `${displayName}の業務指示が失敗しました`, body,
    });
  }

  bus.publish({ type: "job_updated", job_id: jobId, project_id: row.project_id, worker: row.worker, status });
  const c = workerCounts(db, row.worker);
  bus.publish({ type: "resource", worker: row.worker, queued: c.queued, running: c.running, eta_s: workerEtaS(db, config, row.worker) });
  return { projectId: row.project_id, settled: status === "done" || status === "failed" };
}

// ── 社長の操作（§7.4）───────────────────────────────────

function requireQueued(db: DatabaseSync, jobId: string): { project_id: string; worker: string } {
  const row = db.prepare("SELECT project_id, worker, status FROM jobs WHERE id = ?").get(jobId) as
    | { project_id: string; worker: string; status: JobStatus }
    | undefined;
  if (!row) throw new PlaneError("not_found", `job not found: ${jobId}`);
  if (row.status !== "queued") throw new PlaneError("conflict", `job not queued: ${jobId}`);
  return row;
}

export function markUrgent(d: JobDeps, jobId: string): void {
  const row = requireQueued(d.db, jobId);
  d.db.prepare("UPDATE jobs SET urgent_at = ? WHERE id = ?").run(d.clock.now(), jobId);
  d.bus.publish({ type: "job_updated", job_id: jobId, project_id: row.project_id, worker: row.worker, status: "queued" });
}

export function reassignJob(d: JobDeps, jobId: string, worker: string): void {
  const row = requireQueued(d.db, jobId);
  if (d.config.workers()[worker] === undefined) throw new PlaneError("invalid", `unknown worker: ${worker}`);
  d.db.prepare("UPDATE jobs SET worker = ?, resolved_by = 'manual', fallback_reason = NULL WHERE id = ?")
    .run(worker, jobId);
  d.bus.publish({ type: "job_updated", job_id: jobId, project_id: row.project_id, worker, status: "queued" });
}

// ── 読み出し ────────────────────────────────────────────

export function listJobs(db: DatabaseSync, q: { worker?: string; status?: JobStatus }): Job[] {
  const where: string[] = [];
  const params: string[] = [];
  if (q.worker !== undefined) { where.push("worker = ?"); params.push(q.worker); }
  if (q.status !== undefined) { where.push("status = ?"); params.push(q.status); }
  const rows = db.prepare(
    "SELECT id, project_id, kind, worker, resolved_by, status, attempt, enqueued_at, urgent_at FROM jobs" +
      (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY (urgent_at IS NULL), urgent_at, enqueued_at, id",
  ).all(...params) as {
    id: string; project_id: string; kind: string; worker: string;
    resolved_by: "by_kind" | "default" | "fallback" | "manual";
    status: JobStatus; attempt: number; enqueued_at: string; urgent_at: string | null;
  }[];

  // queued の位置はワーカーごとに orderQueue（緊急が先頭、次に受付順）
  const queuedByWorker = new Map<string, QueuedJob[]>();
  for (const r of rows) {
    if (r.status !== "queued") continue;
    const list = queuedByWorker.get(r.worker) ?? [];
    list.push(toQueued(r));
    queuedByWorker.set(r.worker, list);
  }
  const positions = new Map<string, number>();
  for (const list of queuedByWorker.values()) {
    orderQueue(list).forEach((j, i) => positions.set(j.id, i));
  }

  return rows.map((r) => {
    const job: Job = {
      id: r.id, project_id: r.project_id, kind: r.kind, worker: r.worker,
      resolved_by: r.resolved_by, status: r.status, urgent: r.urgent_at !== null,
      enqueued_at: r.enqueued_at, attempt: r.attempt,
    };
    if (r.status === "queued") job.queue_position = positions.get(r.id) ?? 0;
    return job;
  });
}

export function getDelegation(db: DatabaseSync, projectId: string, jobIds: string[]): DelegationResult[] {
  const out: DelegationResult[] = [];
  for (const id of jobIds) {
    const r = db.prepare(
      "SELECT id, status, worker, attempt, failure, result_json FROM jobs WHERE id = ? AND project_id = ?",
    ).get(id, projectId) as {
      id: string; status: JobStatus; worker: string; attempt: number;
      failure: string | null; result_json: string | null;
    } | undefined;
    if (!r) continue; // 他部・存在しない ID は省く
    const res: DelegationResult = { job_id: r.id, status: r.status, worker: r.worker, attempt: r.attempt };
    const pj = r.result_json !== null
      ? JSON.parse(r.result_json) as {
        summary?: string; message?: string; branch?: string; diffStat?: string;
        testResult?: { passed: boolean; output_tail: string };
        stderrTail?: string;
        previous_attempts?: DelegationResult["previous_attempts"];
      }
      : {};
    if (pj.branch !== undefined) res.branch = pj.branch;
    if (pj.diffStat !== undefined) res.diff_stat = pj.diffStat;
    if (pj.testResult !== undefined) res.test_result = pj.testResult;
    if (pj.summary !== undefined) res.summary = pj.summary;
    else if (r.status === "failed") {
      let s = `失敗（${r.failure ?? ""}）`;
      if (pj.message !== undefined) s += `：${pj.message}`;
      res.summary = s;
    }
    if (r.failure !== null) res.failure = r.failure;
    if (pj.message !== undefined) res.message = pj.message;
    if (pj.stderrTail !== undefined) res.stderr_tail = pj.stderrTail;
    if (pj.previous_attempts !== undefined && pj.previous_attempts.length > 0) res.previous_attempts = pj.previous_attempts;
    out.push(res);
  }
  return out;
}

export function listWorkers(db: DatabaseSync, config: ConfigStore): WorkerStatus[] {
  const defs = config.workers();
  const out: WorkerStatus[] = [];
  for (const id of Object.keys(defs).sort()) {
    const def = defs[id];
    if (!def) continue;
    const c = workerCounts(db, id);
    out.push({
      id, runner: def.runner, model: def.model, billing: def.billing,
      max_parallel: def.max_parallel, queued: c.queued, running: c.running,
      eta_s: workerEtaS(db, config, id),
    });
  }
  return out;
}

export function metrics(db: DatabaseSync): Metrics {
  // node:sqlite の行は null プロトタイプなので普通のオブジェクトに写す
  const daily = (db.prepare("SELECT date, decisions, active_projects FROM daily_metrics").all() as {
    date: string; decisions: number; active_projects: number;
  }[]).map((r) => ({ ...r }));

  const rows = db.prepare(
    "SELECT project_id, kind, worker, enqueued_at, started_at, passed, cost_usd FROM jobs" +
      " WHERE status IN ('done', 'failed')",
  ).all() as {
    project_id: string; kind: string; worker: string; enqueued_at: string;
    started_at: string | null; passed: number | null; cost_usd: number | null;
  }[];
  interface Agg { jobs: number; passed: number; waitSum: number; cost: number }
  const groups = new Map<string, { project_id: string; kind: string; worker: string; agg: Agg }>();
  for (const r of rows) {
    const key = `${r.project_id}\u0000${r.kind}\u0000${r.worker}`;
    let g = groups.get(key);
    if (!g) {
      g = { project_id: r.project_id, kind: r.kind, worker: r.worker, agg: { jobs: 0, passed: 0, waitSum: 0, cost: 0 } };
      groups.set(key, g);
    }
    g.agg.jobs += 1;
    if (r.passed === 1) g.agg.passed += 1;
    if (r.started_at !== null) g.agg.waitSum += (Date.parse(r.started_at) - Date.parse(r.enqueued_at)) / 1000;
    if (r.cost_usd !== null) g.agg.cost += r.cost_usd;
  }
  const kindWorker = [...groups.values()]
    .sort((a, b) => a.project_id.localeCompare(b.project_id) || a.kind.localeCompare(b.kind) || a.worker.localeCompare(b.worker))
    .map((g) => ({
      project_id: g.project_id, kind: g.kind, worker: g.worker,
      jobs: g.agg.jobs, pass_rate: g.agg.passed / g.agg.jobs,
      avg_wait_s: g.agg.waitSum / g.agg.jobs, cost_usd: g.agg.cost,
    }));
  return { daily, kind_worker: kindWorker };
}
