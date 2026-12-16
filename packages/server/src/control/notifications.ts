// 通知の記録と読み出し。サーバは抑制しない（抑制はクライアントが category と blocking で決める）
import type { Notification } from "@ringi/core";
import { ulid, type Clock } from "../clock.ts";
import type { SqlDatabase } from "./sql.ts";

export interface NotifyInput {
  category: "new_decision" | "reminder" | "failed" | "completed";
  blocking: boolean;
  project_id: string;
  ticket_id?: string;
  job_id?: string;
  title: string;
  body: string;
}

interface NotifRow {
  id: string;
  category: "new_decision" | "reminder" | "failed" | "completed";
  blocking: number;
  project_id: string;
  ticket_id: string | null;
  job_id: string | null;
  title: string;
  body: string;
  created_at: string;
}

const NOTIF_COLS = "id, category, blocking, project_id, ticket_id, job_id, title, body, created_at";

function toNotification(r: NotifRow): Notification {
  const n: Notification = {
    id: r.id,
    category: r.category,
    blocking: r.blocking === 1,
    project_id: r.project_id,
    title: r.title,
    body: r.body,
    created_at: r.created_at,
  };
  if (r.ticket_id !== null) n.ticket_id = r.ticket_id;
  if (r.job_id !== null) n.job_id = r.job_id;
  return n;
}

export function recordNotification(db: SqlDatabase, clock: Clock, n: NotifyInput): Notification {
  const now = clock.now();
  const id = "ntf_" + ulid(Date.parse(now));
  db.prepare(
    "INSERT INTO notifications (id, category, blocking, project_id, ticket_id, job_id, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, n.category, n.blocking ? 1 : 0, n.project_id, n.ticket_id ?? null, n.job_id ?? null, n.title, n.body, now);
  const out: Notification = {
    id,
    category: n.category,
    blocking: n.blocking,
    project_id: n.project_id,
    title: n.title,
    body: n.body,
    created_at: now,
  };
  if (n.ticket_id !== undefined) out.ticket_id = n.ticket_id;
  if (n.job_id !== undefined) out.job_id = n.job_id;
  return out;
}

/** 新しい順（created_at 降順、同じなら id 降順）。既定 100 件。projectIds 指定時はその部のみ */
export function listNotifications(
  db: SqlDatabase,
  limit: number = 100,
  projectIds?: ReadonlySet<string> | null,
): Notification[] {
  if (projectIds) {
    const ids = [...projectIds];
    if (ids.length === 0) return [];
    const ph = ids.map(() => "?").join(", ");
    const rows = db.prepare(
      `SELECT ${NOTIF_COLS} FROM notifications WHERE project_id IN (${ph}) ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(...ids, limit) as unknown as NotifRow[];
    return rows.map(toNotification);
  }
  const rows = db.prepare(
    `SELECT ${NOTIF_COLS} FROM notifications ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).all(limit) as unknown as NotifRow[];
  return rows.map(toNotification);
}
