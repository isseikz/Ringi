// Node.js 向けの部同期（トークンファイルの読み書きを含む）。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../clock.ts";
import type { ConfigCore } from "./config-core.ts";
import { randomToken } from "./crypto.ts";
import { PlaneError } from "./errors.ts";
import { hashToken, saveSnapshot, syncProjectsDb } from "./projects-db.ts";
import type { SqlDatabase } from "./sql.ts";

export { hashToken, saveSnapshot, syncProjectsDb };

/** トークンファイルを読む（前後の空白を除く）。なければ not_found */
export function readToken(home: string, projectId: string): string {
  try {
    return readFileSync(join(home, "tokens", `${projectId}.token`), "utf8").trim();
  } catch {
    throw new PlaneError("not_found", `token not found: ${projectId}`);
  }
}

/** 設定にある部ごとにトークンファイル・projects 行・スナップショットを同期する */
export function syncProjects(db: SqlDatabase, config: ConfigCore, clock: Clock, home: string): void {
  syncProjectsDb(db, config, clock, (id) => {
    const tokenFile = join(home, "tokens", `${id}.token`);
    try {
      return readFileSync(tokenFile, "utf8").trim();
    } catch {
      const token = randomToken(24);
      mkdirSync(join(home, "tokens"), { recursive: true });
      writeFileSync(tokenFile, token, { mode: 0o600 });
      return token;
    }
  });
}
