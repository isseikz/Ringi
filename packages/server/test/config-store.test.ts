// T2: control/config-store.ts・control/projects.ts のテスト（examples/config を一時ディレクトリにコピーして使う）
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { ProjectConfig } from "@ringi/core";
import { systemClock } from "../src/clock.ts";
import { openDb } from "../src/control/db.ts";
import { ConfigError, ConfigStore } from "../src/control/config-store.ts";
import { PlaneError } from "../src/control/errors.ts";
import { hashToken, readToken, syncProjects } from "../src/control/projects.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ringi-t2-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const EXAMPLES = fileURLToPath(new URL("../../../examples/config", import.meta.url));

/** examples/config を home にコピーした一時ディレクトリを作る */
function exampleHome(): string {
  const home = tempDir();
  mkdirSync(join(home, "projects"), { recursive: true });
  copyFileSync(join(EXAMPLES, "kinds.yaml"), join(home, "kinds.yaml"));
  copyFileSync(join(EXAMPLES, "workers.yaml"), join(home, "workers.yaml"));
  copyFileSync(join(EXAMPLES, "projects", "stepfret.yaml"), join(home, "projects", "stepfret.yaml"));
  return home;
}

function stepfretPath(home: string): string {
  return join(home, "projects", "stepfret.yaml");
}

/** 部の設定の by_kind.review を差し替えたコピー */
function withReview(cfg: ProjectConfig, worker: string): ProjectConfig {
  return { ...cfg, delegation: { ...cfg.delegation, by_kind: { ...cfg.delegation.by_kind, review: worker } } };
}

function snapshotCount(db: ReturnType<typeof openDb>): number {
  const r = db.prepare("SELECT count(*) AS n FROM config_snapshots").get() as { n: number };
  return r.n;
}

test("load で例の設定が読める。projectIds は [stepfret]、worker(haiku).runner は claude", () => {
  const store = ConfigStore.load(exampleHome());
  assert.deepEqual(store.projectIds(), ["stepfret"]);
  assert.equal(store.worker("haiku")?.runner, "claude");
  assert.ok(store.kinds()["implement"]);
  assert.ok(store.effectiveKinds("stepfret")["explore"]);
});

test("未知のワーカーを参照する部の YAML は ConfigError。issues に file と path がある", () => {
  const home = exampleHome();
  writeFileSync(stepfretPath(home), readFileSync(stepfretPath(home), "utf8").replace("explore: haiku", "explore: ghost"));
  let err: unknown;
  try {
    ConfigStore.load(home);
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof ConfigError);
  const issue = err.issues.find((i) => i.file === "projects/stepfret.yaml");
  assert.ok(issue, `issues に projects/stepfret.yaml がない: ${JSON.stringify(err.issues)}`);
  assert.match(issue.message, /ghost/);
  assert.ok(issue.path.includes("delegation"));
  assert.ok(issue.path.includes("by_kind"));
});

test("ファイル名と project が違うと ConfigError（message: project id must match file name）", () => {
  const home = exampleHome();
  const content = readFileSync(stepfretPath(home), "utf8");
  rmSync(stepfretPath(home));
  writeFileSync(join(home, "projects", "renamed.yaml"), content);
  let err: unknown;
  try {
    ConfigStore.load(home);
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof ConfigError);
  const issue = err.issues.find((i) => i.message === "project id must match file name");
  assert.ok(issue, `issues に不一致の問題がない: ${JSON.stringify(err.issues)}`);
  assert.equal(issue.file, "projects/renamed.yaml");
});

test("putProject で by_kind を変えるとメモリとファイルの両方が変わる", () => {
  const home = exampleHome();
  const store = ConfigStore.load(home);
  const cfg = store.project("stepfret");
  assert.ok(cfg);
  store.putProject(withReview(cfg, "local-qwen"));
  assert.equal(store.project("stepfret")?.delegation.by_kind["review"], "local-qwen");
  const reloaded = ConfigStore.load(home);
  assert.equal(reloaded.project("stepfret")?.delegation.by_kind["review"], "local-qwen");
});

test("putProject に未知のワーカーを渡すと PlaneError(invalid) でファイルは変わらない", () => {
  const home = exampleHome();
  const store = ConfigStore.load(home);
  const before = readFileSync(stepfretPath(home), "utf8");
  const cfg = store.project("stepfret");
  assert.ok(cfg);
  try {
    store.putProject(withReview(cfg, "ghost"));
    assert.fail("PlaneError が throw されるはず");
  } catch (e) {
    assert.ok(e instanceof PlaneError);
    assert.equal(e.code, "invalid");
  }
  assert.equal(readFileSync(stepfretPath(home), "utf8"), before);
});

test("putWorkers で使用中のワーカーを消すと PlaneError(invalid) でメモリも変わらない", () => {
  const store = ConfigStore.load(exampleHome());
  try {
    store.putWorkers({
      workers: {
        haiku: { runner: "claude", model: "haiku", max_parallel: 3, billing: "contractor" },
        "gemini-flash": { runner: "agy", model: "gemini-3.8-flash", max_parallel: 2, billing: "contractor" },
      },
    });
    assert.fail("PlaneError が throw されるはず");
  } catch (e) {
    assert.ok(e instanceof PlaneError);
    assert.equal(e.code, "invalid");
  }
  assert.ok(store.worker("local-qwen"));
});

test("snapshotYaml は同じ設定なら同じ文字列。by_kind を変えると違う文字列", () => {
  const store = ConfigStore.load(exampleHome());
  const s1 = store.snapshotYaml("stepfret");
  const s2 = store.snapshotYaml("stepfret");
  assert.equal(s1, s2);
  const cfg = store.project("stepfret");
  assert.ok(cfg);
  store.putProject(withReview(cfg, "gemini-flash"));
  assert.notEqual(store.snapshotYaml("stepfret"), s1);
});

test("syncProjects：トークンは 0o600 で作られ DB のハッシュと一致。2回呼んでもトークンもスナップショットも増えない", () => {
  const home = exampleHome();
  const db = openDb(join(home, "ringi.db"));
  const config = ConfigStore.load(home);
  syncProjects(db, config, systemClock, home);

  const tokenFile = join(home, "tokens", "stepfret.token");
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  const row = db.prepare("SELECT mcp_token_hash FROM projects WHERE id = ?").get("stepfret") as
    | { mcp_token_hash: string }
    | undefined;
  assert.ok(row);
  assert.equal(row.mcp_token_hash, hashToken(readToken(home, "stepfret")));

  const token1 = readFileSync(tokenFile, "utf8");
  assert.equal(snapshotCount(db), 1);
  syncProjects(db, config, systemClock, home);
  assert.equal(readFileSync(tokenFile, "utf8"), token1);
  assert.equal(snapshotCount(db), 1);
  db.close();
});

test("syncProjects 後に設定を変えて再実行するとスナップショットが1行増え config_snapshot_id が新しい行を指す。state は変わらない", () => {
  const home = exampleHome();
  const db = openDb(join(home, "ringi.db"));
  const config = ConfigStore.load(home);
  syncProjects(db, config, systemClock, home);
  // idle だと「state が変わらない」ことを確かめられないので、running に寄せる
  db.prepare("UPDATE projects SET state = 'running' WHERE id = 'stepfret'").run();

  const cfg = config.project("stepfret");
  assert.ok(cfg);
  config.putProject({ ...cfg, display_name: "Stepfret部（改）" });
  syncProjects(db, config, systemClock, home);

  assert.equal(snapshotCount(db), 2);
  const row = db.prepare("SELECT display_name, state, config_snapshot_id FROM projects WHERE id = ?").get("stepfret") as
    | { display_name: string; state: string; config_snapshot_id: number }
    | undefined;
  assert.ok(row);
  assert.equal(row.state, "running");
  assert.equal(row.display_name, "Stepfret部（改）");
  const newest = db.prepare("SELECT max(id) AS id FROM config_snapshots").get() as { id: number };
  assert.equal(row.config_snapshot_id, newest.id);
  db.close();
});
