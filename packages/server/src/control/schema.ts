// SQLite スキーマ（v2）と自動初期化・v1→v2 マイグレーション。
// Cloudflare Workers でも readFileSync なしで初期化できるよう文字列として埋め込む（ADR-055）。
import type { SqlDatabase } from "./sql.ts";

export const SCHEMA_VERSION = 2;

export const SCHEMA_SQL = `
CREATE TABLE schema_version (version INTEGER NOT NULL);
INSERT INTO schema_version VALUES (2);

CREATE TABLE projects (
  id                 TEXT PRIMARY KEY,
  display_name       TEXT NOT NULL,
  state              TEXT NOT NULL DEFAULT 'idle' CHECK (state IN
                       ('idle','running','awaiting_decision','waiting_quota','paused','stalled','failed','done')),
  state_changed_at   TEXT NOT NULL,
  paused_from        TEXT,
  session_id         TEXT,
  nudge_count        INTEGER NOT NULL DEFAULT 0,
  quota_reset_at     TEXT,
  last_report_at     TEXT,
  config_snapshot_id INTEGER REFERENCES config_snapshots(id),
  mcp_token_hash     TEXT NOT NULL UNIQUE,
  created_at         TEXT NOT NULL
);

CREATE TABLE project_transitions (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  from_state  TEXT NOT NULL,
  to_state    TEXT NOT NULL,
  reason      TEXT NOT NULL,
  at          TEXT NOT NULL
);
CREATE INDEX project_transitions_by_project ON project_transitions(project_id, at);

CREATE TABLE config_snapshots (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  content     TEXT NOT NULL,
  applied_at  TEXT NOT NULL,
  UNIQUE (project_id, sha256)
);

CREATE TABLE runs (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id),
  cli             TEXT NOT NULL CHECK (cli IN ('claude','agy')),
  mode            TEXT NOT NULL CHECK (mode IN ('new','resume')),
  inject_kind     TEXT CHECK (inject_kind IN ('decisions','memo','nudge','continue')),
  interrupt_reason TEXT CHECK (interrupt_reason IN ('user','stall')),
  precedents_checked_at TEXT,
  session_id      TEXT,
  pid             INTEGER,
  started_at      TEXT NOT NULL,
  ended_at        TEXT,
  exit_code       INTEGER,
  finish_status   TEXT CHECK (finish_status IN ('continue','blocked','done')),
  finish_summary  TEXT,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  cost_usd        REAL
);
CREATE INDEX runs_by_project ON runs(project_id, started_at);
CREATE UNIQUE INDEX runs_one_active ON runs(project_id) WHERE ended_at IS NULL;

CREATE TABLE jobs (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id),
  run_id             TEXT NOT NULL REFERENCES runs(id),
  kind               TEXT NOT NULL,
  worker             TEXT NOT NULL,
  resolved_by        TEXT NOT NULL CHECK (resolved_by IN ('by_kind','default','fallback','manual')),
  fallback_reason    TEXT,
  config_snapshot_id INTEGER NOT NULL REFERENCES config_snapshots(id),
  status             TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
  attempt            INTEGER NOT NULL DEFAULT 1,
  enqueued_at        TEXT NOT NULL,
  urgent_at          TEXT,
  started_at         TEXT,
  finished_at        TEXT,
  pid                INTEGER,
  failure            TEXT CHECK (failure IN ('exit','quota','auth','crash','test_failed','out_of_scope','write_in_read_only')),
  worktree_path      TEXT,
  branch             TEXT,
  input_json         TEXT NOT NULL,
  result_json        TEXT,
  passed             INTEGER,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cost_usd           REAL
);
CREATE INDEX jobs_queue ON jobs(worker, status, (urgent_at IS NULL), urgent_at, enqueued_at);
CREATE INDEX jobs_by_project ON jobs(project_id, enqueued_at);

CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  run_id      TEXT REFERENCES runs(id),
  job_id      TEXT REFERENCES jobs(id),
  seq         INTEGER NOT NULL,
  type        TEXT NOT NULL,
  at          TEXT NOT NULL,
  payload     TEXT NOT NULL,
  CHECK ((run_id IS NULL) <> (job_id IS NULL))
);
CREATE INDEX events_by_run ON events(run_id, seq) WHERE run_id IS NOT NULL;
CREATE INDEX events_by_job ON events(job_id, seq) WHERE job_id IS NOT NULL;

CREATE TABLE users (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  stamp_text   TEXT NOT NULL,
  role_title   TEXT NOT NULL DEFAULT '',
  is_admin     INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0,1)),
  created_at   TEXT NOT NULL
);

CREATE TABLE project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner','approver')),
  joined_at  TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_by_user ON project_members(user_id);

CREATE TABLE invitations (
  token       TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('owner','approver')),
  created_by  TEXT NOT NULL REFERENCES users(id),
  expires_at  TEXT NOT NULL,
  used_by     TEXT REFERENCES users(id),
  used_at     TEXT
);
CREATE INDEX invitations_by_project ON invitations(project_id);

CREATE TABLE tickets (
  id                 TEXT PRIMARY KEY,
  seq                INTEGER NOT NULL UNIQUE,
  project_id         TEXT NOT NULL REFERENCES projects(id),
  run_id             TEXT NOT NULL REFERENCES runs(id),
  status             TEXT NOT NULL CHECK (status IN ('pending','signing','decided','applied')),
  blocking           TEXT NOT NULL CHECK (blocking IN ('all','partial')),
  impact             TEXT NOT NULL CHECK (impact IN ('local','project','cross_project')),
  reversible         INTEGER NOT NULL CHECK (reversible IN (0,1)),
  confidence         TEXT NOT NULL CHECK (confidence IN ('low','mid','high')),
  deadline           TEXT,
  created_at         TEXT NOT NULL,
  last_reminded_at   TEXT,
  body_format        TEXT NOT NULL DEFAULT 'plain' CHECK (body_format IN ('plain','e2e-v1')),
  body_json          TEXT NOT NULL,
  applied_run_id     TEXT REFERENCES runs(id),
  required_approvers INTEGER NOT NULL DEFAULT 1,
  approval_policy    TEXT NOT NULL DEFAULT 'important_all'
);
CREATE INDEX tickets_inbox ON tickets(status, (blocking = 'all') DESC, created_at);
CREATE INDEX tickets_by_project ON tickets(project_id, status);

CREATE TABLE ticket_stamps (
  id          INTEGER PRIMARY KEY,
  ticket_id   TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id),
  option_id   TEXT NOT NULL,
  note        TEXT,
  stamped_at  TEXT NOT NULL,
  revoked_at  TEXT
);
CREATE UNIQUE INDEX ticket_stamps_one_active ON ticket_stamps(ticket_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX ticket_stamps_by_ticket ON ticket_stamps(ticket_id);

CREATE TABLE decisions (
  id          INTEGER PRIMARY KEY,
  ticket_id   TEXT NOT NULL REFERENCES tickets(id),
  project_id  TEXT NOT NULL REFERENCES projects(id),
  verdict     TEXT NOT NULL CHECK (verdict IN ('approve','send_back')),
  option_id   TEXT,
  note        TEXT,
  scope       TEXT NOT NULL DEFAULT 'project' CHECK (scope IN ('project','global')),
  tags        TEXT NOT NULL DEFAULT '[]',
  bulk        INTEGER NOT NULL DEFAULT 0,
  decided_at  TEXT NOT NULL,
  decided_by  TEXT,
  revoked_at  TEXT,
  signature   TEXT,
  CHECK (verdict <> 'approve' OR option_id IS NOT NULL)
);
CREATE UNIQUE INDEX decisions_one_active ON decisions(ticket_id) WHERE revoked_at IS NULL;

CREATE VIRTUAL TABLE precedents_fts USING fts5(
  question, decision_text, rationale, tags,
  decision_id UNINDEXED, project_id UNINDEXED, scope UNINDEXED,
  tokenize = 'trigram'
);

CREATE TABLE progress_reports (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  run_id      TEXT NOT NULL REFERENCES runs(id),
  milestone   INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('on_track','at_risk','blocked')),
  done        TEXT NOT NULL,
  next        TEXT NOT NULL,
  blockers    TEXT NOT NULL DEFAULT '[]',
  at          TEXT NOT NULL
);
CREATE INDEX progress_by_project ON progress_reports(project_id, at);

CREATE TABLE memos (
  id               INTEGER PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(id),
  text             TEXT NOT NULL,
  author_id        TEXT,
  created_at       TEXT NOT NULL,
  consumed_run_id  TEXT REFERENCES runs(id)
);
CREATE INDEX memos_pending ON memos(project_id) WHERE consumed_run_id IS NULL;

CREATE TABLE notifications (
  id          TEXT PRIMARY KEY,
  category    TEXT NOT NULL CHECK (category IN ('new_decision','reminder','failed','completed')),
  blocking    INTEGER NOT NULL CHECK (blocking IN (0,1)),
  project_id  TEXT NOT NULL REFERENCES projects(id),
  ticket_id   TEXT REFERENCES tickets(id),
  job_id      TEXT REFERENCES jobs(id),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE push_subscriptions (
  id          TEXT PRIMARY KEY,
  transport   TEXT NOT NULL CHECK (transport IN ('webpush','unifiedpush')),
  endpoint    TEXT NOT NULL UNIQUE,
  keys_json   TEXT,
  created_at  TEXT NOT NULL,
  last_ok_at  TEXT,
  failures    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE notification_deliveries (
  notification_id  TEXT NOT NULL REFERENCES notifications(id),
  subscription_id  TEXT NOT NULL REFERENCES push_subscriptions(id),
  status           TEXT NOT NULL CHECK (status IN ('sent','failed')),
  at               TEXT NOT NULL,
  PRIMARY KEY (notification_id, subscription_id)
);

CREATE TABLE gateway_requests (
  id              INTEGER PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id),
  job_id          TEXT REFERENCES jobs(id),
  model           TEXT NOT NULL,
  prompt_tokens   INTEGER NOT NULL,
  reused_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL,
  queue_wait_ms   INTEGER NOT NULL,
  duration_ms     INTEGER NOT NULL,
  status          INTEGER NOT NULL,
  at              TEXT NOT NULL
);
CREATE INDEX gateway_by_project ON gateway_requests(project_id, at);

CREATE TABLE configs (
  key          TEXT PRIMARY KEY,
  yaml_content TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE runners (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  status       TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online','offline')),
  last_seen_at TEXT,
  created_at   TEXT NOT NULL
);

CREATE VIEW daily_metrics AS
WITH d AS (
  SELECT substr(decided_at, 1, 10) AS date, count(*) AS decisions
  FROM decisions WHERE revoked_at IS NULL GROUP BY 1
), a AS (
  SELECT substr(started_at, 1, 10) AS date, count(DISTINCT project_id) AS active_projects
  FROM runs GROUP BY 1
)
SELECT a.date, coalesce(d.decisions, 0) AS decisions, a.active_projects
FROM a LEFT JOIN d USING (date)
ORDER BY a.date;
`;

const MIGRATE_V1_TO_V2_SQL = `
PRAGMA foreign_keys = OFF;

CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  stamp_text   TEXT NOT NULL,
  role_title   TEXT NOT NULL DEFAULT '',
  is_admin     INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0,1)),
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner','approver')),
  joined_at  TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS project_members_by_user ON project_members(user_id);

CREATE TABLE IF NOT EXISTS invitations (
  token       TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('owner','approver')),
  created_by  TEXT NOT NULL REFERENCES users(id),
  expires_at  TEXT NOT NULL,
  used_by     TEXT REFERENCES users(id),
  used_at     TEXT
);
CREATE INDEX IF NOT EXISTS invitations_by_project ON invitations(project_id);

CREATE TABLE tickets_v2 (
  id                 TEXT PRIMARY KEY,
  seq                INTEGER NOT NULL UNIQUE,
  project_id         TEXT NOT NULL REFERENCES projects(id),
  run_id             TEXT NOT NULL REFERENCES runs(id),
  status             TEXT NOT NULL CHECK (status IN ('pending','signing','decided','applied')),
  blocking           TEXT NOT NULL CHECK (blocking IN ('all','partial')),
  impact             TEXT NOT NULL CHECK (impact IN ('local','project','cross_project')),
  reversible         INTEGER NOT NULL CHECK (reversible IN (0,1)),
  confidence         TEXT NOT NULL CHECK (confidence IN ('low','mid','high')),
  deadline           TEXT,
  created_at         TEXT NOT NULL,
  last_reminded_at   TEXT,
  body_format        TEXT NOT NULL DEFAULT 'plain' CHECK (body_format IN ('plain','e2e-v1')),
  body_json          TEXT NOT NULL,
  applied_run_id     TEXT REFERENCES runs(id),
  required_approvers INTEGER NOT NULL DEFAULT 1,
  approval_policy    TEXT NOT NULL DEFAULT 'important_all'
);
INSERT INTO tickets_v2 (
  id, seq, project_id, run_id, status, blocking, impact, reversible, confidence,
  deadline, created_at, last_reminded_at, body_format, body_json, applied_run_id,
  required_approvers, approval_policy
)
SELECT
  id, seq, project_id, run_id, status, blocking, impact, reversible, confidence,
  deadline, created_at, last_reminded_at, body_format, body_json, applied_run_id,
  1, 'important_all'
FROM tickets;
DROP TABLE tickets;
ALTER TABLE tickets_v2 RENAME TO tickets;
CREATE INDEX tickets_inbox ON tickets(status, (blocking = 'all') DESC, created_at);
CREATE INDEX tickets_by_project ON tickets(project_id, status);

CREATE TABLE IF NOT EXISTS ticket_stamps (
  id          INTEGER PRIMARY KEY,
  ticket_id   TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id),
  option_id   TEXT NOT NULL,
  note        TEXT,
  stamped_at  TEXT NOT NULL,
  revoked_at  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ticket_stamps_one_active ON ticket_stamps(ticket_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS ticket_stamps_by_ticket ON ticket_stamps(ticket_id);

ALTER TABLE decisions ADD COLUMN decided_by TEXT;
ALTER TABLE memos ADD COLUMN author_id TEXT;

CREATE TABLE IF NOT EXISTS configs (
  key          TEXT PRIMARY KEY,
  yaml_content TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runners (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  status       TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online','offline')),
  last_seen_at TEXT,
  created_at   TEXT NOT NULL
);

UPDATE schema_version SET version = 2;
PRAGMA foreign_keys = ON;
`;

/** スキーマが存在しなければ v2 を作成し、v1 なら v2 へ移行する */
export function initSchema(db: SqlDatabase): void {
  const has = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'",
  ).get() as { n: number } | undefined;
  if (!has?.n) {
    db.exec(SCHEMA_SQL);
    return;
  }
  const v = db.prepare("SELECT version FROM schema_version").get() as { version: number } | undefined;
  if ((v?.version ?? 0) < 2) {
    db.exec(MIGRATE_V1_TO_V2_SQL);
  }
}
