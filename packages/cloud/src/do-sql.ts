// Cloudflare SQLite-backed Durable Objects 向けの SqlDatabase アダプタ（ADR-055）。
import type { SqlDatabase, SqlRunResult, SqlStatement } from "@ringi/server/control/sql";
import type { DoStorageLike } from "./cf-env.ts";

export function createDoSqlDatabase(storage: DoStorageLike): SqlDatabase {
  const isInsertRe = /^\s*insert\b/i;
  let inTx = false;

  const prepare = (sql: string): SqlStatement => ({
    get(...params: unknown[]): unknown {
      const rows = storage.sql.exec(sql, ...params).toArray();
      return rows[0];
    },
    all(...params: unknown[]): unknown[] {
      return storage.sql.exec(sql, ...params).toArray();
    },
    run(...params: unknown[]): SqlRunResult {
      const cursor = storage.sql.exec(sql, ...params);
      const changes = cursor.rowsWritten;
      let lastInsertRowid = 0;
      if (isInsertRe.test(sql)) {
        const row = storage.sql.exec("SELECT last_insert_rowid() AS id").one() as { id: number | bigint };
        lastInsertRowid = Number(row.id);
      }
      return { changes, lastInsertRowid };
    },
  });

  return {
    get isTransaction(): boolean {
      return inTx;
    },
    exec(sql: string): void {
      storage.sql.exec(sql);
    },
    prepare,
    transaction<T>(fn: () => T): T {
      // Cloudflare DO の storage.transactionSync は再入（入れ子）不可のため外側のトランザクションに合流させる
      if (inTx) return fn();
      inTx = true;
      try {
        return storage.transactionSync(fn);
      } finally {
        inTx = false;
      }
    },
  };
}
