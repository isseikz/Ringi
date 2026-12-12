// T13: local/repos.ts（リポジトリの候補）のテスト
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RepoCandidate } from "@ringi/core";
import { listRepos } from "../src/local/repos.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ringi-t13-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** mtime を決める ISO 文字列 */
function mt(iso: string): [Date, Date] {
  const d = new Date(iso);
  return [d, d];
}

/** root の直下に git リポジトリ風ディレクトリを作る。head が文字列なら .git/HEAD、false なら .git を gitdir: のファイルにする */
function makeRepo(root: string, name: string, head: string | false): string {
  const dir = join(root, name);
  mkdirSync(dir);
  if (head === false) {
    writeFileSync(join(dir, ".git"), "gitdir: /x\n"); // worktree・submodule の形
    return dir;
  }
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "HEAD"), head);
  return dir;
}

// ---- 1. 候補の絞り込みと path・name・branch ----

test("T13-1: .git があるディレクトリだけ候補。a は branch main、b（detached）と c（.git がファイル）に branch はない", () => {
  const root = tempDir();
  makeRepo(root, "a", "ref: refs/heads/main\n");
  makeRepo(root, "b", "1111111111222222222233333333334444444444\n");
  makeRepo(root, "c", false);
  mkdirSync(join(root, "d")); // .git のないディレクトリ
  writeFileSync(join(root, "e.txt"), "e\n"); // ファイル

  // 並びは更新時刻しだいなので、名前の順にして比べる
  const got = listRepos([root], []).sort((x, y) => x.name.localeCompare(y.name));
  assert.deepEqual(got.map((r) => r.name), ["a", "b", "c"]);
  for (const r of got) RepoCandidate.parse(r);
  assert.deepEqual(got.map((r) => r.path), [join(root, "a"), join(root, "b"), join(root, "c")]);

  const a = got[0];
  const b = got[1];
  const c = got[2];
  assert.ok(a && b && c);
  assert.equal(a.branch, "main");
  assert.equal(b.branch, undefined);
  assert.equal(c.branch, undefined);
});

// ---- 2. updated_at と並び順 ----

test("T13-2: updated_at は .git/index・.git/HEAD・.git の mtime の最大値。並びは新しい順で a、c、b", () => {
  const root = tempDir();
  const a = makeRepo(root, "a", "ref: refs/heads/main\n");
  const b = makeRepo(root, "b", "ref: refs/heads/main\n");
  const c = makeRepo(root, "c", false);

  writeFileSync(join(a, ".git", "index"), "");
  utimesSync(join(a, ".git", "index"), ...mt("2026-01-03T00:00:00.000Z"));
  utimesSync(join(a, ".git", "HEAD"), ...mt("2026-01-01T00:00:00.000Z"));
  utimesSync(join(a, ".git"), ...mt("2026-01-01T00:00:00.000Z"));
  utimesSync(join(b, ".git", "HEAD"), ...mt("2026-01-01T00:00:00.000Z"));
  utimesSync(join(b, ".git"), ...mt("2026-01-01T00:00:00.000Z"));
  utimesSync(join(c, ".git"), ...mt("2026-01-02T00:00:00.000Z")); // .git（ファイル）の mtime

  const got = listRepos([root], []);
  assert.deepEqual(got.map((r) => r.name), ["a", "c", "b"]);
  const first = got[0];
  assert.ok(first);
  assert.equal(first.updated_at, "2026-01-03T00:00:00.000Z");
});

// ---- 3. 存在しない root と重複 ----

test("T13-3: 存在しない root を渡しても例外にならず本物の root の候補だけ。同じ root を2回渡しても重複しない", () => {
  const root = tempDir();
  makeRepo(root, "a", "ref: refs/heads/main\n");
  makeRepo(root, "b", "ref: refs/heads/main\n");
  const missing = join(tempDir(), "no-such-root");

  const got = listRepos([missing, root], []);
  assert.deepEqual(got.map((r) => r.name).sort(), ["a", "b"]);

  const dup = listRepos([root, root], []);
  assert.deepEqual(dup.map((r) => r.name).sort(), ["a", "b"]);
});

// ---- 4. used_by ----

test("T13-4: projects の repo_path（末尾の / を除く）が path と同じ部の ID が used_by。該当のない b にはない", () => {
  const root = tempDir();
  const a = makeRepo(root, "a", "ref: refs/heads/main\n");
  makeRepo(root, "b", "ref: refs/heads/main\n");

  const got = listRepos([root], [{ project: "p1", repo_path: `${a}/` }]);
  assert.equal(got.length, 2);
  const byName = new Map(got.map((r) => [r.name, r]));
  const ca = byName.get("a");
  const cb = byName.get("b");
  assert.ok(ca && cb);
  assert.equal(ca.used_by, "p1");
  assert.equal(cb.used_by, undefined);
});
