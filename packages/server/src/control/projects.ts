// 部（プロジェクト）の DB 同期。設定（YAML）を正本に projects 表とトークンファイルを作る
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Clock } from "../clock.ts";
import type { ConfigStore } from "./config-store.ts";
import { tx } from "./db.ts";
import { PlaneError } from "./errors.ts";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** トークンファイルを読む（前後の空白を除く）。なければ not_found */
export function readToken(home: string, projectId: string): string {
  try {
    return readFileSync(join(home, "tokens", `${projectId}.token`), "utf8").trim();
  } catch {
    throw new PlaneError("not_found", `token not found: ${projectId}`);
  }
}

/** 同じ (project_id, sha256) の行があればその ID、なければ作って ID を返す */
export function saveSnapshot(db: DatabaseSync, projectId: string, content: string, clock: Clock): number {
  const sha = createHash("sha256").update(content).digest("hex");
  const existing = db.prepare("SELECT id FROM config_snapshots WHERE project_id = ? AND sha256 = ?").get(projectId, sha) as
    | { id: number }
    | undefined;
  if (existing) return existing.id;
  const info = db
    .prepare("INSERT INTO config_snapshots (project_id, sha256, content, applied_at) VALUES (?, ?, ?, ?)")
    .run(projectId, sha, content, clock.now());
  return Number(info.lastInsertRowid);
}

/** 設定にある部ごとにトークン・projects 行・スナップショットを同期する。設定から消えた部の行は消さない */
export function syncProjects(db: DatabaseSync, config: ConfigStore, clock: Clock, home: string): void {
  for (const id of config.projectIds()) {
    const cfg = config.project(id);
    if (!cfg) continue;

    const tokenFile = join(home, "tokens", `${id}.token`);
    let token: string;
    try {
      token = readFileSync(tokenFile, "utf8").trim();
    } catch {
      token = randomBytes(24).toString("base64url");
      mkdirSync(join(home, "tokens"), { recursive: true });
      writeFileSync(tokenFile, token, { mode: 0o600 });
    }

    // 行とスナップショットの食い違いを防ぐため、部ごとの書き込みは1トランザクションにする
    tx(db, () => {
      const now = clock.now();
      const exists = db.prepare("SELECT id FROM projects WHERE id = ?").get(id);
      if (!exists) {
        db.prepare(
          "INSERT INTO projects (id, display_name, state, state_changed_at, mcp_token_hash, created_at) VALUES (?, ?, 'idle', ?, ?, ?)",
        ).run(id, cfg.display_name, now, hashToken(token), now);
      } else {
        // 状態（state など）は触らない
        db.prepare("UPDATE projects SET display_name = ?, mcp_token_hash = ? WHERE id = ?").run(
          cfg.display_name,
          hashToken(token),
          id,
        );
      }
      const snapId = saveSnapshot(db, id, config.snapshotYaml(id), clock);
      db.prepare("UPDATE projects SET config_snapshot_id = ? WHERE id = ?").run(snapId, id);
    });
  }
}
