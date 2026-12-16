// T2: clock.ts・control/db.ts・schema.sql のテスト
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { JobId, RunId } from "@ringi/core";
import { newJobId, newRunId, systemClock, ulid } from "../src/clock.ts";
import { openDb, tx } from "../src/control/db.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ringi-t2-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function columnNames(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.map((r) => r["name"]).filter((n): n is string => typeof n === "string");
}

function tableNames(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return rows.map((r) => r["name"]).filter((n): n is string => typeof n === "string");
}

const projectRow = (id: string) =>
  [id, "テスト部", "idle", "2026-10-18T00:00:00Z", `hash-${id}`, "2026-10-18T00:00:00Z"] as const;
const insertProject =
  "INSERT INTO projects (id, display_name, state, state_changed_at, mcp_token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)";

test("ulid は26文字。newRunId / newJobId は core の RunId / JobId スキーマを通る", () => {
  const u = ulid(Date.parse("2026-10-18T00:00:00Z"));
  assert.equal(u.length, 26);
  assert.match(u, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.ok(RunId.safeParse(newRunId(systemClock)).success);
  assert.ok(JobId.safeParse(newJobId(systemClock)).success);
});

test("ulid は時刻が後のほうが文字列として大きい。同じ時刻・同じ rand なら同じ ulid", () => {
  const a = ulid(1000, () => 0.5);
  const b = ulid(1001, () => 0.5);
  assert.ok(b > a, `${b} > ${a} であるべき`);
  assert.equal(ulid(1000, () => 0.5), a);
});

test("ulid(0, () => 0) は 0 が26個並ぶ", () => {
  assert.equal(ulid(0, () => 0), "0".repeat(26));
});

test("openDb で表ができ schema_version は 2。runs に interrupt_reason、jobs に failure、D7 の表がある", () => {
  const db = openDb(":memory:");
  const tables = tableNames(db);
  for (const t of ["projects", "runs", "jobs", "config_snapshots", "tickets", "precedents_fts", "users", "project_members", "invitations", "ticket_stamps", "configs", "runners"]) {
    assert.ok(tables.includes(t), `表 ${t} がない`);
  }
  const v = db.prepare("SELECT version FROM schema_version").get() as { version: number } | undefined;
  assert.equal(v?.version, 2);
  assert.ok(columnNames(db, "runs").includes("interrupt_reason"));
  assert.ok(columnNames(db, "jobs").includes("failure"));
  db.close();
});

test("一時ファイルの DB を2回 openDb しても例外にならずデータが残る", () => {
  const file = join(tempDir(), "ringi.db");
  const db1 = openDb(file);
  db1.prepare(insertProject).run(...projectRow("p1"));
  db1.close();
  const db2 = openDb(file);
  const row = db2.prepare("SELECT display_name FROM projects WHERE id = ?").get("p1") as
    | { display_name: string }
    | undefined;
  assert.equal(row?.display_name, "テスト部");
  db2.close();
});

test("tx 中の例外で書き込みは取り消される。入れ子の tx は外側と一緒にコミットされる", () => {
  const db = openDb(":memory:");
  const count = () => {
    const r = db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number };
    return r.n;
  };
  assert.throws(() => {
    tx(db, () => {
      db.prepare(insertProject).run(...projectRow("p1"));
      throw new Error("boom");
    });
  }, /boom/);
  assert.equal(count(), 0);

  tx(db, () => {
    db.prepare(insertProject).run(...projectRow("p1"));
    tx(db, () => {
      db.prepare(insertProject).run(...projectRow("p2"));
    });
  });
  assert.equal(count(), 2);

  // 内側の例外は外側まで伝播し、外側ろとも取り消される
  assert.throws(() => {
    tx(db, () => {
      db.prepare(insertProject).run(...projectRow("p3"));
      tx(db, () => {
        db.prepare(insertProject).run(...projectRow("p4"));
        throw new Error("inner");
      });
    });
  }, /inner/);
  assert.equal(count(), 2);
  db.close();
});

test("precedents_fts に日本語の行を入れ、3文字の語で MATCH 検索できる", () => {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO precedents_fts (question, decision_text, rationale, tags, decision_id, project_id, scope) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("決済方法を変更するか", "案Aで決裁", "前例に従う", "payment", "1", "p1", "project");
  const r = db.prepare("SELECT count(*) AS n FROM precedents_fts WHERE precedents_fts MATCH ?").get('"決済方"') as
    | { n: number }
    | undefined;
  assert.ok((r?.n ?? 0) >= 1);
  db.close();
});
