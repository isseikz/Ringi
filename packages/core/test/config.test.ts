import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { ProjectConfig, WorkersFile, validateProjectRefs } from "../src/config.ts";

const dir = new URL("../../../examples/config/", import.meta.url);
const load = (rel: string) => parse(readFileSync(new URL(rel, dir), "utf8"));
const workers = () => WorkersFile.parse(load("workers.yaml")).workers;
const stepfret = () => ProjectConfig.parse(load("projects/stepfret.yaml"));

test("workers.yaml が WorkersFile を通り、3ワーカーがある", () => {
  const f = WorkersFile.parse(load("workers.yaml"));
  assert.deepEqual(Object.keys(f.workers).sort(), ["gemini-flash", "haiku", "local-qwen"]);
  assert.equal(f.workers["local-qwen"]?.model, "strata/qwen3.8-flash-next-iq3_s");
});

test("stepfret.yaml が ProjectConfig を通り、参照チェックの問題は空", () => {
  assert.deepEqual(validateProjectRefs(stepfret(), workers()), []);
});

test("by_kind の未知ワーカーは path 付きで報告される", () => {
  const cfg = stepfret();
  cfg.delegation.by_kind.review = "nobody";
  assert.deepEqual(validateProjectRefs(cfg, workers()), [
    { path: ["delegation", "by_kind", "review"], message: "unknown worker: nobody" },
  ]);
});

test("default と fallback の問題は default → fallback の順で返る", () => {
  const cfg = stepfret();
  cfg.delegation.default = "ghost-a";
  const rule = cfg.delegation.fallback[0];
  assert.ok(rule);
  rule.to = "ghost-b";
  assert.deepEqual(validateProjectRefs(cfg, workers()), [
    { path: ["delegation", "default"], message: "unknown worker: ghost-a" },
    { path: ["delegation", "fallback", 0, "to"], message: "unknown worker: ghost-b" },
  ]);
});

test("ProjectConfig は delegation.workers がなくても通る", () => {
  const raw = load("projects/stepfret.yaml");
  delete raw.delegation.workers;
  assert.equal(ProjectConfig.safeParse(raw).success, true);
});

// ---- T11: git.merge_approval と worktree_setup ----

/** 最小の部の設定の生データ（git・worktree_setup を足して確かめる） */
const minimalRaw = () => ({
  project: "p1",
  display_name: "一部",
  repo_path: "/tmp/ringi-test/p1",
  pm: { cli: "claude", model: "opus" },
  delegation: { default: "w1" },
});

test("T11-1: git を省くと merge_approval は true。base_branch だけでも true。merge_approval: false を読める", () => {
  const noGit = ProjectConfig.parse(minimalRaw());
  assert.equal(noGit.git.merge_approval, true);
  assert.equal(noGit.git.base_branch, "main");
  assert.equal(noGit.git.pull_request, false);

  const dev = ProjectConfig.parse({ ...minimalRaw(), git: { base_branch: "dev" } });
  assert.equal(dev.git.base_branch, "dev");
  assert.equal(dev.git.merge_approval, true);

  const noApproval = ProjectConfig.parse({ ...minimalRaw(), git: { merge_approval: false } });
  assert.equal(noApproval.git.merge_approval, false);
});

test("T11-2: worktree_setup は省略できる。文字列を読める。空文字は検証エラー", () => {
  assert.equal(ProjectConfig.parse(minimalRaw()).worktree_setup, undefined);
  assert.equal(ProjectConfig.parse({ ...minimalRaw(), worktree_setup: "npm ci" }).worktree_setup, "npm ci");
  assert.equal(ProjectConfig.safeParse({ ...minimalRaw(), worktree_setup: "" }).success, false);
});

// ---- T14: workers.allow_commands ----

test("T14-1: workers を省くと workers.allow_commands は []。有効なコマンドは通る", () => {
  assert.deepEqual(ProjectConfig.parse(minimalRaw()).workers.allow_commands, []);
  const ok = ProjectConfig.parse({ ...minimalRaw(), workers: { allow_commands: ["cmake", "core/build/", "git add"] } });
  assert.deepEqual(ok.workers.allow_commands, ["cmake", "core/build/", "git add"]);
});

test("T14-1: 空文字・* を含む・先頭空白・末尾空白の allow_commands は検証エラー", () => {
  for (const bad of ["", "git *", " ls", "ls "]) {
    assert.equal(
      ProjectConfig.safeParse({ ...minimalRaw(), workers: { allow_commands: [bad] } }).success,
      false,
      `通らないはずが通った: ${JSON.stringify(bad)}`,
    );
  }
});

// ---- T15: workers.path（ADR-052） ----

test("T15-1: workers を省くと workers.path は []。workers: { path: [...] } は通り、allow_commands は []", () => {
  assert.deepEqual(ProjectConfig.parse(minimalRaw()).workers.path, []);

  const ok = ProjectConfig.parse({
    ...minimalRaw(),
    workers: { path: ["~/.emsdk/upstream/emscripten", "/opt/bin"] },
  });
  assert.deepEqual(ok.workers.path, ["~/.emsdk/upstream/emscripten", "/opt/bin"]);
  assert.deepEqual(ok.workers.allow_commands, []);
});

test("T15-1: workers.path の空文字は検証エラー", () => {
  assert.equal(
    ProjectConfig.safeParse({ ...minimalRaw(), workers: { path: [""] } }).success,
    false,
    "path: [\"\"] が通ってしまった",
  );
});
