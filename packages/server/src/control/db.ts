// Node.js 向けの SQLite 接続（node:sqlite）。スキーマ初期化と v1→v2 移行を自動で行う。
import { DatabaseSync } from "node:sqlite";
import { initSchema } from "./schema.ts";
import { tx, type SqlDatabase, type SqlRunResult, type SqlStatement } from "./sql.ts";

export { initSchema, tx };
export type { SqlDatabase, SqlRunResult, SqlStatement };

export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  initSchema(db);
  return db;
}
