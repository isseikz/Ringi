// SQLite の接続とトランザクション。スキーマは初回だけ db/schema.sql を流す
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  const has = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'",
  ).get() as { n: number } | undefined;
  if (!has?.n) {
    db.exec(readFileSync(new URL("../../db/schema.sql", import.meta.url), "utf8"));
  }
  return db;
}

/** BEGIN IMMEDIATE → fn → COMMIT。例外時は ROLLBACK して投げ直す。入れ子は外側に従う */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
