-- Ringi SQLite スキーマ（v1）
-- 方針：
--  * 設定（種類・ワーカー・工程表）の正本は YAML。DBには「適用時のスナップショット」だけを持つ
--  * 稟議書はメタデータ列と本文（body_json）を分離。将来 body_format='e2e-v1' で本文だけ暗号化
--  * 時刻はすべて ISO 8601（UTC, 'Z'）の TEXT
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE schema_version (version INTEGER NOT NULL);
INSERT INTO schema_version VALUES (1);

-- 部（プロジェクト）と状態遷移の現在値
CREATE TABLE projects (
  id                 TEXT PRIMARY KEY,                 -- slug
  display_name       TEXT NOT NULL,
  state              TEXT NOT NULL DEFAULT 'idle' CHECK (state IN
                       ('idle','running','awaiting_decision','waiting_quota','paused','stalled','failed','done')),
  state_changed_at   TEXT NOT NULL,
  paused_from        TEXT,                             -- paused 前の状態（resume で戻す先の判断材料）
  session_id         TEXT,                             -- PM CLI のセッションID（--resume / --conversation）
  nudge_count        INTEGER NOT NULL DEFAULT 0,       -- 連絡途絶からの催促回数（running でリセット）
  quota_reset_at     TEXT,                             -- waiting_quota の再開予定時刻
  last_report_at     TEXT,
  config_snapshot_id INTEGER REFERENCES config_snapshots(id),
  mcp_token_hash     TEXT NOT NULL UNIQUE,             -- MCP接続トークン（sha256）。送信元判定に使う
  created_at         TEXT NOT NULL
);

-- 状態遷移の履歴（業務日誌・指標用）
CREATE TABLE project_transitions (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  from_state  TEXT NOT NULL,
  to_state    TEXT NOT NULL,
  reason      TEXT NOT NULL,                           -- 例：finish_run(blocked), quota_hit, user_pause
  at          TEXT NOT NULL
);
CREATE INDEX project_transitions_by_project ON project_transitions(project_id, at);

-- 設定スナップショット（設定変更の前後で合格率を比べるため、ジョブから参照）
CREATE TABLE config_snapshots (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL,                           -- 部ごと。実効の種類定義・ワーカー定義・部の設定をまとめて保存
  sha256      TEXT NOT NULL,
  content     TEXT NOT NULL,                           -- 正規化したYAML
  applied_at  TEXT NOT NULL,
  UNIQUE (project_id, sha256)
);

-- PMのラン（1回のヘッドレス起動）
CREATE TABLE runs (
  id              TEXT PRIMARY KEY,                    -- run_<ULID>
  project_id      TEXT NOT NULL REFERENCES projects(id),
  cli             TEXT NOT NULL CHECK (cli IN ('claude','agy')),
  mode            TEXT NOT NULL CHECK (mode IN ('new','resume')),
  inject_kind     TEXT CHECK (inject_kind IN ('decisions','memo','nudge','continue')),
  interrupt_reason TEXT CHECK (interrupt_reason IN ('user','stall')), -- 割り込みの種別（user_pause/user_stop / report_timeout）
  precedents_checked_at TEXT,                          -- get_precedents が呼ばれた時刻（escalate の前提チェック）
  session_id      TEXT,                                -- init イベントで確定
  pid             INTEGER,
  started_at      TEXT NOT NULL,
  ended_at        TEXT,
  exit_code       INTEGER,
  finish_status   TEXT CHECK (finish_status IN ('continue','blocked','done')), -- NULL＝finish_run 未呼出
  finish_summary  TEXT,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  cost_usd        REAL
);
CREATE INDEX runs_by_project ON runs(project_id, started_at);
-- 1部につき実行中のランは常に1本まで
CREATE UNIQUE INDEX runs_one_active ON runs(project_id) WHERE ended_at IS NULL;

-- 委譲ジョブ（業務指示／発注）
CREATE TABLE jobs (
  id                 TEXT PRIMARY KEY,                 -- job_<ULID>
  project_id         TEXT NOT NULL REFERENCES projects(id),
  run_id             TEXT NOT NULL REFERENCES runs(id), -- delegate を呼んだラン
  kind               TEXT NOT NULL,
  worker             TEXT NOT NULL,
  resolved_by        TEXT NOT NULL CHECK (resolved_by IN ('by_kind','default','fallback','manual')),
  fallback_reason    TEXT,
  config_snapshot_id INTEGER NOT NULL REFERENCES config_snapshots(id),
  status             TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
  attempt            INTEGER NOT NULL DEFAULT 1,
  enqueued_at        TEXT NOT NULL,                    -- 先着順の基準
  urgent_at          TEXT,                             -- 社長が緊急指定した時刻（割り込み順の基準）
  started_at         TEXT,
  finished_at        TEXT,
  pid                INTEGER,                             -- ワーカープロセスのPID
  failure            TEXT CHECK (failure IN ('exit','quota','auth','crash','test_failed','out_of_scope','write_in_read_only')),
  worktree_path      TEXT,
  branch             TEXT,
  input_json         TEXT NOT NULL,                    -- DelegateInput
  result_json        TEXT,                             -- DelegationResult の残り
  passed             INTEGER,                          -- 完了条件の合否（0/1、未判定はNULL）
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cost_usd           REAL
);
-- ワーカー別キュー：緊急（urgent_at 順）→ 通常（enqueued_at 順）
CREATE INDEX jobs_queue ON jobs(worker, status, (urgent_at IS NULL), urgent_at, enqueued_at);
CREATE INDEX jobs_by_project ON jobs(project_id, enqueued_at);

-- 共通イベント（業務日誌）。ラン/ジョブのどちらかに属する
CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  run_id      TEXT REFERENCES runs(id),
  job_id      TEXT REFERENCES jobs(id),
  seq         INTEGER NOT NULL,
  type        TEXT NOT NULL,
  at          TEXT NOT NULL,
  payload     TEXT NOT NULL,                           -- RunEvent の JSON
  CHECK ((run_id IS NULL) <> (job_id IS NULL))
);
CREATE INDEX events_by_run ON events(run_id, seq) WHERE run_id IS NOT NULL;
CREATE INDEX events_by_job ON events(job_id, seq) WHERE job_id IS NOT NULL;

-- 稟議書
CREATE TABLE tickets (
  id                TEXT PRIMARY KEY,                  -- T-0003
  seq               INTEGER NOT NULL UNIQUE,           -- 連番の元
  project_id        TEXT NOT NULL REFERENCES projects(id),
  run_id            TEXT NOT NULL REFERENCES runs(id),
  status            TEXT NOT NULL CHECK (status IN ('pending','decided','applied')),
  blocking          TEXT NOT NULL CHECK (blocking IN ('all','partial')),
  impact            TEXT NOT NULL CHECK (impact IN ('local','project','cross_project')),
  reversible        INTEGER NOT NULL CHECK (reversible IN (0,1)),
  confidence        TEXT NOT NULL CHECK (confidence IN ('low','mid','high')),
  deadline          TEXT,
  created_at        TEXT NOT NULL,
  last_reminded_at  TEXT,
  -- 本文（メタデータと分離）
  body_format       TEXT NOT NULL DEFAULT 'plain' CHECK (body_format IN ('plain','e2e-v1')),
  body_json         TEXT NOT NULL,                     -- plain: TicketBody / e2e-v1: {ciphertext,key_id}
  applied_run_id    TEXT REFERENCES runs(id)           -- 決裁を注入して再開したラン
);
-- 未決箱の並び：blocking=all を先頭、次に古い順
CREATE INDEX tickets_inbox ON tickets(status, (blocking = 'all') DESC, created_at);
CREATE INDEX tickets_by_project ON tickets(project_id, status);

-- 決裁（取り消しは revoked_at を入れ、有効な決裁は1件に限る）
CREATE TABLE decisions (
  id          INTEGER PRIMARY KEY,
  ticket_id   TEXT NOT NULL REFERENCES tickets(id),
  project_id  TEXT NOT NULL REFERENCES projects(id),
  verdict     TEXT NOT NULL CHECK (verdict IN ('approve','send_back')),
  option_id   TEXT,
  note        TEXT,
  scope       TEXT NOT NULL DEFAULT 'project' CHECK (scope IN ('project','global')),
  tags        TEXT NOT NULL DEFAULT '[]',              -- JSON 配列
  bulk        INTEGER NOT NULL DEFAULT 0,              -- 一括決裁か
  decided_at  TEXT NOT NULL,
  revoked_at  TEXT,
  signature   TEXT,                                    -- 仕様のみ（ローカルでは未検証）
  CHECK (verdict <> 'approve' OR option_id IS NOT NULL)
);
CREATE UNIQUE INDEX decisions_one_active ON decisions(ticket_id) WHERE revoked_at IS NULL;

-- 前例集の全文検索（ローカルでのみ構築。E2E化後もスーパーバイザ側で索引する）
CREATE VIRTUAL TABLE precedents_fts USING fts5(
  question, decision_text, rationale, tags,
  decision_id UNINDEXED, project_id UNINDEXED, scope UNINDEXED,
  tokenize = 'trigram'                                 -- 日本語を分かち書きなしで検索するため
);

-- 日報
CREATE TABLE progress_reports (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  run_id      TEXT NOT NULL REFERENCES runs(id),
  milestone   INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('on_track','at_risk','blocked')),
  done        TEXT NOT NULL,                           -- JSON 配列
  next        TEXT NOT NULL,
  blockers    TEXT NOT NULL DEFAULT '[]',
  at          TEXT NOT NULL
);
CREATE INDEX progress_by_project ON progress_reports(project_id, at);

-- 伝言メモ（次ランの冒頭に注入。注入したランを記録）
CREATE TABLE memos (
  id               INTEGER PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(id),
  text             TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  consumed_run_id  TEXT REFERENCES runs(id)
);
CREATE INDEX memos_pending ON memos(project_id) WHERE consumed_run_id IS NULL;

-- 通知（抑制しない。送信結果は配信ごとに記録）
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
  keys_json   TEXT,                                    -- webpush のみ
  created_at  TEXT NOT NULL,
  last_ok_at  TEXT,
  failures    INTEGER NOT NULL DEFAULT 0               -- 連続失敗で自動削除（410 Gone は即削除）
);

CREATE TABLE notification_deliveries (
  notification_id  TEXT NOT NULL REFERENCES notifications(id),
  subscription_id  TEXT NOT NULL REFERENCES push_subscriptions(id),
  status           TEXT NOT NULL CHECK (status IN ('sent','failed')),
  at               TEXT NOT NULL,
  PRIMARY KEY (notification_id, subscription_id)
);

-- ゲートウェイ（Strata前段）の記録：プロジェクト別のトークン数と待ち時間
CREATE TABLE gateway_requests (
  id              INTEGER PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id),
  job_id          TEXT REFERENCES jobs(id),
  model           TEXT NOT NULL,
  prompt_tokens   INTEGER NOT NULL,
  reused_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL,
  queue_wait_ms   INTEGER NOT NULL,                    -- Strata の直列キュー待ち
  duration_ms     INTEGER NOT NULL,
  status          INTEGER NOT NULL,                    -- HTTP status
  at              TEXT NOT NULL
);
CREATE INDEX gateway_by_project ON gateway_requests(project_id, at);

-- 成功指標：日次の決裁件数と並列稼働部署数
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
