// 稟議・決裁・前例・伝言メモ・督促。状態遷移（decisions_ready 等）は呼ばず、
// 必要な部を戻り値で返す（ControlPlane が受け取って処理する）
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import {
  DecideRequest, FIXED, isBulkApprovable, TicketBody,
  Precedent as PrecedentSchema, Ticket as TicketSchema,
  type Decision, type EscalateInput, type FinishRunInput, type TicketBody as TicketBodyT,
  type TicketMeta, type TicketStatus,
} from "@ringi/core";
import type { Clock } from "../clock.ts";
import type { EventBus } from "./bus.ts";
import { tx } from "./db.ts";
import { PlaneError, ToolError } from "./errors.ts";
import { recordNotification } from "./notifications.ts";

export interface TicketDeps {
  db: DatabaseSync;
  clock: Clock;
  bus: EventBus;
}

/** DecideRequest.parse 済みの形（scope・tags は default 込み） */
export type DecideReq = z.infer<typeof DecideRequest>;

export type Precedent = z.infer<typeof PrecedentSchema>;

export type TicketView = z.infer<typeof TicketSchema>;

interface TicketRow {
  id: string;
  project_id: string;
  run_id: string;
  status: TicketStatus;
  blocking: "all" | "partial";
  impact: "local" | "project" | "cross_project";
  reversible: number;
  confidence: "low" | "mid" | "high";
  deadline: string | null;
  created_at: string;
  last_reminded_at: string | null;
  body_json: string;
}

interface DecRow {
  ticket_id: string;
  verdict: "approve" | "send_back";
  option_id: string | null;
  note: string | null;
  scope: "project" | "global";
  tags: string;
  decided_at: string;
  signature: string | null;
}

const TICKET_COLS =
  "id, project_id, run_id, status, blocking, impact, reversible, confidence, deadline, created_at, last_reminded_at, body_json";

function getTicketRow(db: DatabaseSync, id: string): TicketRow | undefined {
  return db.prepare(`SELECT ${TICKET_COLS} FROM tickets WHERE id = ?`).get(id) as TicketRow | undefined;
}

function toMeta(r: TicketRow): TicketMeta {
  const m: TicketMeta = {
    id: r.id,
    project_id: r.project_id,
    run_id: r.run_id,
    status: r.status,
    blocking: r.blocking,
    impact: r.impact,
    reversible: r.reversible === 1,
    confidence: r.confidence,
    created_at: r.created_at,
  };
  if (r.deadline !== null) m.deadline = r.deadline;
  if (r.last_reminded_at !== null) m.last_reminded_at = r.last_reminded_at;
  return m;
}

function toDecision(r: DecRow): Decision {
  const d: Decision = {
    ticket_id: r.ticket_id,
    verdict: r.verdict,
    scope: r.scope,
    tags: JSON.parse(r.tags) as string[],
    decided_at: r.decided_at,
  };
  if (r.option_id !== null) d.option_id = r.option_id;
  if (r.note !== null) d.note = r.note;
  if (r.signature !== null) d.signature = JSON.parse(r.signature) as { key_id: string; sig: string };
  return d;
}

function toTicket(db: DatabaseSync, r: TicketRow): TicketView {
  const out: TicketView = { meta: toMeta(r), body: JSON.parse(r.body_json) as TicketBodyT };
  const dec = db.prepare(
    "SELECT ticket_id, verdict, option_id, note, scope, tags, decided_at, signature FROM decisions WHERE ticket_id = ? AND revoked_at IS NULL",
  ).get(r.id) as DecRow | undefined;
  if (dec) out.decision = toDecision(dec);
  return out;
}

function displayName(db: DatabaseSync, projectId: string): string {
  const p = db.prepare("SELECT display_name FROM projects WHERE id = ?").get(projectId) as
    | { display_name: string }
    | undefined;
  return p?.display_name ?? projectId;
}

/** 実行中ラン（ended_at IS NULL）の ID */
export function activeRunId(db: DatabaseSync, projectId: string): string | undefined {
  const r = db.prepare("SELECT id FROM runs WHERE project_id = ? AND ended_at IS NULL").get(projectId) as
    | { id: string }
    | undefined;
  return r?.id;
}

// ── escalate ────────────────────────────────────────────

export function escalate(d: TicketDeps, projectId: string, input: EscalateInput): { ticket_id: string } {
  return tx(d.db, () => {
    const runId = activeRunId(d.db, projectId);
    if (!runId) throw new ToolError("no_active_run", "no active run");
    const run = d.db.prepare("SELECT precedents_checked_at FROM runs WHERE id = ?").get(runId) as
      | { precedents_checked_at: string | null }
      | undefined;
    if (!run?.precedents_checked_at) {
      throw new ToolError("precedents_not_checked", "call get_precedents before escalate");
    }

    const body: Record<string, unknown> = {
      question: input.question,
      context: input.context,
      options: input.options,
      recommendation: { option_id: input.recommendation.option_id, rationale: input.recommendation.rationale },
      precedents_checked: input.precedents_checked,
    };
    if (input.no_precedent_reason !== undefined) body.no_precedent_reason = input.no_precedent_reason;
    const parsed = TicketBody.safeParse(body);
    if (!parsed.success) throw new ToolError("invalid_input", "invalid ticket body", parsed.error.issues);

    const max = d.db.prepare("SELECT max(seq) AS m FROM tickets").get() as { m: number | null } | undefined;
    const seq = (max?.m ?? 0) + 1;
    const id = "T-" + String(seq).padStart(4, "0");
    d.db.prepare(
      "INSERT INTO tickets (id, seq, project_id, run_id, status, blocking, impact, reversible, confidence, deadline, created_at, body_format, body_json) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, 'plain', ?)",
    ).run(
      id, seq, projectId, runId, input.blocking, input.impact,
      input.reversible ? 1 : 0, input.recommendation.confidence, input.deadline ?? null,
      d.clock.now(), JSON.stringify(parsed.data),
    );

    recordNotification(d.db, d.clock, {
      category: "new_decision",
      blocking: input.blocking === "all",
      project_id: projectId,
      ticket_id: id,
      title: `${displayName(d.db, projectId)}より稟議 ${id}`,
      body: input.question.slice(0, 80),
    });
    d.bus.publish({ type: "ticket_created", ticket_id: id, project_id: projectId });
    return { ticket_id: id };
  });
}

// ── get_precedents ──────────────────────────────────────

interface FtsRow {
  question: string;
  decision_text: string;
  rationale: string;
  tags: string;
  decision_id: string;
  scope: "project" | "global";
  ticket_id: string;
  decided_at: string;
}

const FTS_COLS =
  "precedents_fts.question, precedents_fts.decision_text, precedents_fts.rationale, precedents_fts.tags, precedents_fts.decision_id, precedents_fts.scope, tk.id AS ticket_id, dec.decided_at";
const FTS_JOIN =
  "JOIN decisions AS dec ON dec.id = CAST(precedents_fts.decision_id AS INTEGER) JOIN tickets AS tk ON tk.id = dec.ticket_id";

export function getPrecedents(
  d: TicketDeps,
  projectId: string,
  input: { topic: string; tags: string[]; limit: number },
): Precedent[] {
  const runId = activeRunId(d.db, projectId);
  if (runId) d.db.prepare("UPDATE runs SET precedents_checked_at = ? WHERE id = ?").run(d.clock.now(), runId);

  const words = input.topic.split(/[\s ]+/u).filter((w) => w.length >= 3);
  let rows: FtsRow[];
  if (words.length > 0) {
    const match = words.map((w) => `"${w.replaceAll('"', '""')}"`).join(" OR ");
    rows = d.db.prepare(
      `SELECT ${FTS_COLS} FROM precedents_fts ${FTS_JOIN} WHERE precedents_fts MATCH ? AND (precedents_fts.project_id = ? OR precedents_fts.scope = 'global') ORDER BY bm25(precedents_fts)`,
    ).all(match, projectId) as unknown as FtsRow[];
  } else {
    rows = d.db.prepare(
      `SELECT ${FTS_COLS} FROM precedents_fts ${FTS_JOIN} WHERE precedents_fts.question LIKE '%' || ? || '%' AND (precedents_fts.project_id = ? OR precedents_fts.scope = 'global') ORDER BY dec.decided_at DESC`,
    ).all(input.topic.trim(), projectId) as unknown as FtsRow[];
  }

  if (input.tags.length > 0) {
    const wanted = new Set(input.tags);
    rows = rows.filter((r) => r.tags.split(" ").some((t) => wanted.has(t)));
  }
  return rows.slice(0, input.limit).map((r) => ({
    id: String(r.decision_id),
    ticket_id: r.ticket_id,
    question: r.question,
    decision: r.decision_text,
    rationale: r.rationale,
    scope: r.scope,
    decided_at: r.decided_at,
  }));
}

// ── 決裁 ────────────────────────────────────────────────

function decisionTextOf(body: TicketBodyT, req: DecideReq): string {
  const base = req.verdict === "send_back"
    ? "差戻"
    : body.options.find((o) => o.id === req.option_id)?.label ?? req.option_id ?? "";
  return req.note ? `${base}。補足：${req.note}` : base;
}

/** 決裁行を作り、稟議を decided にし、前例の索引に入れ、bus に流す。呼び出し側は tx 内 */
function applyDecision(d: TicketDeps, t: TicketRow, body: TicketBodyT, req: DecideReq, bulk: boolean): void {
  const info = d.db.prepare(
    "INSERT INTO decisions (ticket_id, project_id, verdict, option_id, note, scope, tags, bulk, decided_at, signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    t.id, t.project_id, req.verdict, req.option_id ?? null, req.note ?? null,
    req.scope, JSON.stringify(req.tags), bulk ? 1 : 0, d.clock.now(),
    req.signature ? JSON.stringify(req.signature) : null,
  );
  d.db.prepare("UPDATE tickets SET status = 'decided' WHERE id = ?").run(t.id);
  d.db.prepare(
    "INSERT INTO precedents_fts (question, decision_text, rationale, tags, decision_id, project_id, scope) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    body.question, decisionTextOf(body, req), body.recommendation.rationale,
    req.tags.join(" "), String(info.lastInsertRowid), t.project_id, req.scope,
  );
  d.bus.publish({ type: "ticket_updated", ticket_id: t.id, project_id: t.project_id, status: "decided" });
}

export function decide(d: TicketDeps, ticketId: string, req: DecideReq): { projectId: string } {
  return tx(d.db, () => {
    const t = getTicketRow(d.db, ticketId);
    if (!t) throw new PlaneError("not_found", `ticket not found: ${ticketId}`);
    if (t.status !== "pending") throw new PlaneError("conflict", `ticket is not pending: ${ticketId}`);
    const body = JSON.parse(t.body_json) as TicketBodyT;
    if (req.verdict === "approve" && !body.options.some((o) => o.id === req.option_id)) {
      throw new PlaneError("invalid", `option not in ticket: ${req.option_id}`);
    }
    applyDecision(d, t, body, req, false);
    return { projectId: t.project_id };
  });
}

export function revokeDecision(d: TicketDeps, ticketId: string): { projectId: string } {
  return tx(d.db, () => {
    const t = getTicketRow(d.db, ticketId);
    if (!t) throw new PlaneError("not_found", `ticket not found: ${ticketId}`);
    if (t.status !== "decided") throw new PlaneError("conflict", `ticket is not decided: ${ticketId}`);
    const dec = d.db.prepare("SELECT id FROM decisions WHERE ticket_id = ? AND revoked_at IS NULL").get(ticketId) as
      | { id: number }
      | undefined;
    if (!dec) throw new PlaneError("conflict", `no active decision: ${ticketId}`);
    d.db.prepare("UPDATE decisions SET revoked_at = ? WHERE id = ?").run(d.clock.now(), dec.id);
    d.db.prepare("UPDATE tickets SET status = 'pending' WHERE id = ?").run(ticketId);
    d.db.prepare("DELETE FROM precedents_fts WHERE decision_id = ?").run(String(dec.id));
    d.bus.publish({ type: "ticket_updated", ticket_id: ticketId, project_id: t.project_id, status: "pending" });
    return { projectId: t.project_id };
  });
}

/** 渡された順に処理する。推奨案で approve（bulk=1、scope=project、tags=[]） */
export function bulkApprove(
  d: TicketDeps,
  ids: string[],
): { approved: string[]; rejected: string[]; projectIds: string[] } {
  return tx(d.db, () => {
    const approved: string[] = [];
    const rejected: string[] = [];
    const projectIds: string[] = [];
    for (const id of ids) {
      const t = getTicketRow(d.db, id);
      if (!t || !isBulkApprovable(toMeta(t))) {
        rejected.push(id);
        continue;
      }
      const body = JSON.parse(t.body_json) as TicketBodyT;
      const req: DecideReq = {
        verdict: "approve",
        option_id: body.recommendation.option_id,
        scope: "project",
        tags: [],
      };
      applyDecision(d, t, body, req, true);
      approved.push(id);
      if (!projectIds.includes(t.project_id)) projectIds.push(t.project_id);
    }
    return { approved, rejected, projectIds };
  });
}

/** blocking='all' かつ pending の件数（decisions_ready の判定に使う） */
export function pendingBlockingCount(db: DatabaseSync, projectId: string): number {
  const r = db.prepare(
    "SELECT count(*) AS n FROM tickets WHERE project_id = ? AND blocking = 'all' AND status = 'pending'",
  ).get(projectId) as { n: number };
  return r.n;
}

// ── 稟議の読み出し ───────────────────────────────────────

export function getTicket(db: DatabaseSync, id: string): TicketView {
  const r = getTicketRow(db, id);
  if (!r) throw new PlaneError("not_found", `ticket not found: ${id}`);
  return toTicket(db, r);
}

/** blocking=all が先、次に created_at 昇順、次に seq 昇順 */
export function listTickets(db: DatabaseSync, q: { status?: TicketStatus; project_id?: string }): TicketView[] {
  const conds: string[] = [];
  const args: string[] = [];
  if (q.status !== undefined) {
    conds.push("status = ?");
    args.push(q.status);
  }
  if (q.project_id !== undefined) {
    conds.push("project_id = ?");
    args.push(q.project_id);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = db.prepare(
    `SELECT ${TICKET_COLS} FROM tickets ${where} ORDER BY (blocking = 'all') DESC, created_at ASC, seq ASC`,
  ).all(...args) as unknown as TicketRow[];
  return rows.map((r) => toTicket(db, r));
}

// ── 注入する決裁・伝言メモ ───────────────────────────────

export function takeInjections(
  d: TicketDeps,
  projectId: string,
  runId: string,
): {
  decisions: { ticket_id: string; verdict: "approve" | "send_back"; option_label?: string; note?: string }[];
  memos: string[];
} {
  return tx(d.db, () => {
    const rows = d.db.prepare(
      "SELECT t.id, t.body_json, dec.verdict, dec.option_id, dec.note FROM tickets AS t JOIN decisions AS dec ON dec.ticket_id = t.id AND dec.revoked_at IS NULL WHERE t.project_id = ? AND t.status = 'decided' ORDER BY t.id ASC",
    ).all(projectId) as { id: string; body_json: string; verdict: "approve" | "send_back"; option_id: string | null; note: string | null }[];

    const decisions = rows.map((r) => {
      const out: { ticket_id: string; verdict: "approve" | "send_back"; option_label?: string; note?: string } = {
        ticket_id: r.id,
        verdict: r.verdict,
      };
      if (r.verdict === "approve") {
        const body = JSON.parse(r.body_json) as TicketBodyT;
        const label = body.options.find((o) => o.id === r.option_id)?.label;
        if (label !== undefined) out.option_label = label;
      }
      if (r.note !== null) out.note = r.note;
      return out;
    });
    for (const r of rows) {
      d.db.prepare("UPDATE tickets SET status = 'applied', applied_run_id = ? WHERE id = ?").run(runId, r.id);
      d.bus.publish({ type: "ticket_updated", ticket_id: r.id, project_id: projectId, status: "applied" });
    }

    const memoRows = d.db.prepare(
      "SELECT id, text FROM memos WHERE project_id = ? AND consumed_run_id IS NULL ORDER BY id ASC",
    ).all(projectId) as { id: number; text: string }[];
    for (const m of memoRows) d.db.prepare("UPDATE memos SET consumed_run_id = ? WHERE id = ?").run(runId, m.id);
    return { decisions, memos: memoRows.map((m) => m.text) };
  });
}

export function hasUnappliedDecisions(db: DatabaseSync, projectId: string): boolean {
  const r = db.prepare("SELECT count(*) AS n FROM tickets WHERE project_id = ? AND status = 'decided'").get(projectId) as
    | { n: number }
    | undefined;
  return (r?.n ?? 0) > 0;
}

export function hasPendingMemos(db: DatabaseSync, projectId: string): boolean {
  const r = db.prepare("SELECT count(*) AS n FROM memos WHERE project_id = ? AND consumed_run_id IS NULL").get(projectId) as
    | { n: number }
    | undefined;
  return (r?.n ?? 0) > 0;
}

export function postMemo(d: TicketDeps, projectId: string, text: string): { memo_id: string } {
  return tx(d.db, () => {
    const p = d.db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
    if (!p) throw new PlaneError("not_found", `project not found: ${projectId}`);
    const info = d.db.prepare("INSERT INTO memos (project_id, text, created_at) VALUES (?, ?, ?)").run(
      projectId, text, d.clock.now(),
    );
    return { memo_id: String(info.lastInsertRowid) };
  });
}

// ── finish_run の検査と記録 ─────────────────────────────

export function finishRun(d: TicketDeps, projectId: string, input: FinishRunInput): void {
  tx(d.db, () => {
    const runId = activeRunId(d.db, projectId);
    if (!runId) throw new ToolError("no_active_run", "no active run");
    if (input.status === "blocked") {
      const infos = input.ticket_ids.map((id) =>
        d.db.prepare("SELECT project_id, blocking, status FROM tickets WHERE id = ?").get(id) as
          | { project_id: string; blocking: "all" | "partial"; status: TicketStatus }
          | undefined,
      );
      const foreign = input.ticket_ids.filter((_, i) => {
        const t = infos[i];
        return t === undefined || t.project_id !== projectId;
      });
      if (foreign.length > 0) throw new ToolError("unknown_ticket", "unknown ticket_ids", { ticket_ids: foreign });
      // 渡された ticket_ids の中に blocking=all かつ applied でないものが1件以上あること（P5）
      const hasBlocking = infos.some((t) => t !== undefined && t.blocking === "all" && t.status !== "applied");
      if (!hasBlocking) throw new ToolError("no_blocking_ticket", "no blocking ticket to wait for");
    }
    d.db.prepare("UPDATE runs SET finish_status = ?, finish_summary = ? WHERE id = ?").run(
      input.status, input.summary, runId,
    );
  });
}

// ── 督促 ────────────────────────────────────────────────

/** 決裁待ちの稟議に FIXED.reminderIntervalHours 時間ごとに通知 reminder を立てる。通知件数を返す */
export function remindDue(d: TicketDeps): number {
  return tx(d.db, () => {
    const rows = d.db.prepare(
      `SELECT ${TICKET_COLS} FROM tickets WHERE status = 'pending'`,
    ).all() as unknown as TicketRow[];
    const now = d.clock.now();
    const nowMs = Date.parse(now);
    let sent = 0;
    for (const r of rows) {
      const base = Date.parse(r.last_reminded_at ?? r.created_at);
      if (nowMs - base < FIXED.reminderIntervalHours * 3600_000) continue;
      const question = (JSON.parse(r.body_json) as TicketBodyT).question;
      recordNotification(d.db, d.clock, {
        category: "reminder",
        blocking: r.blocking === "all",
        project_id: r.project_id,
        ticket_id: r.id,
        title: `${displayName(d.db, r.project_id)}の稟議 ${r.id} が決裁待ちです`,
        body: question.slice(0, 80),
      });
      d.db.prepare("UPDATE tickets SET last_reminded_at = ? WHERE id = ?").run(now, r.id);
      sent++;
    }
    return sent;
  });
}
