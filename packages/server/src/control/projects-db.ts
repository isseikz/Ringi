// 部（プロジェクト）の DB 同期（node:fs に依存しない純粋層。ADR-055・ADR-057）。
import type { Clock } from "../clock.ts";
import type { ConfigCore } from "./config-core.ts";
import { randomToken, sha256Hex } from "./crypto.ts";
import { tx, type SqlDatabase } from "./sql.ts";

export function hashToken(token: string): string {
  return sha256Hex(token);
}

/** 同じ (project_id, sha256) の行があればその ID、なければ作って ID を返す */
export function saveSnapshot(db: SqlDatabase, projectId: string, content: string, clock: Clock): number {
  const sha = sha256Hex(content);
  const existing = db.prepare("SELECT id FROM config_snapshots WHERE project_id = ? AND sha256 = ?").get(projectId, sha) as
    | { id: number }
    | undefined;
  if (existing) return existing.id;
  const info = db
    .prepare("INSERT INTO config_snapshots (project_id, sha256, content, applied_at) VALUES (?, ?, ?, ?)")
    .run(projectId, sha, content, clock.now());
  return Number(info.lastInsertRowid);
}

/**
 * 設定にある部ごとに projects 行・スナップショットを同期する。
 * tokenResolver があればそのトークンのハッシュを使い、なければ新規部に対してランダムトークンのハッシュを振る。
 */
export function syncProjectsDb(
  db: SqlDatabase,
  config: ConfigCore,
  clock: Clock,
  tokenResolver?: (projectId: string) => string,
): void {
  for (const id of config.projectIds()) {
    const cfg = config.project(id);
    if (!cfg) continue;

    tx(db, () => {
      const now = clock.now();
      const exists = db.prepare("SELECT id, mcp_token_hash FROM projects WHERE id = ?").get(id) as
        | { id: string; mcp_token_hash: string }
        | undefined;
      if (!exists) {
        const token = tokenResolver ? tokenResolver(id) : randomToken(24);
        db.prepare(
          "INSERT INTO projects (id, display_name, state, state_changed_at, mcp_token_hash, created_at) VALUES (?, ?, 'idle', ?, ?, ?)",
        ).run(id, cfg.display_name, now, hashToken(token), now);
      } else if (tokenResolver) {
        const token = tokenResolver(id);
        db.prepare("UPDATE projects SET display_name = ?, mcp_token_hash = ? WHERE id = ?").run(
          cfg.display_name,
          hashToken(token),
          id,
        );
      } else {
        db.prepare("UPDATE projects SET display_name = ? WHERE id = ?").run(cfg.display_name, id);
      }
      const snapId = saveSnapshot(db, id, config.snapshotYaml(id), clock);
      db.prepare("UPDATE projects SET config_snapshot_id = ? WHERE id = ?").run(snapId, id);
    });
  }
}
