// 同期 SQLite インターフェース（ADR-055）。
// Node.js の node:sqlite（DatabaseSync）と Cloudflare Durable Objects（ctx.storage.sql）の両方で使う。

export interface SqlRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface SqlStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): SqlRunResult;
}

export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  readonly isTransaction: boolean;
  /** Durable Objects のように自前の同期トランザクション API がある場合はこちらを使う */
  transaction?<T>(fn: () => T): T;
  close?(): void;
}

/** BEGIN IMMEDIATE → fn → COMMIT。例外時は ROLLBACK して投げ直す。入れ子は外側に従う */
export function tx<T>(db: SqlDatabase, fn: () => T): T {
  if (db.isTransaction) return fn();
  if (db.transaction) return db.transaction(fn);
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
