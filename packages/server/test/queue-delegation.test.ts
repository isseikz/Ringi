import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { DelegateInput, KindsFile, ProjectConfig, WorkersFile, validateProjectRefs } from "@ringi/core";
import { nextToStart, orderQueue } from "../src/queue/order.ts";
import { effectiveKinds, resolveDelegation } from "../src/delegation/resolve.ts";

const root = new URL("../../../examples/config/", import.meta.url);
const kinds = KindsFile.parse(parse(readFileSync(new URL("kinds.yaml", root), "utf8"))).kinds;
const cfg = ProjectConfig.parse(parse(readFileSync(new URL("projects/stepfret.yaml", root), "utf8")));
const k = effectiveKinds(kinds, cfg);

test("例の設定ファイルがスキーマを通る", () => {
  assert.equal(cfg.delegation.by_kind.implement, "local-qwen");
  assert.ok("other" in kinds);
});

test("存在しないワーカーを参照する設定は validateProjectRefs が問題を返す", () => {
  const workers = WorkersFile.parse(parse(readFileSync(new URL("workers.yaml", root), "utf8"))).workers;
  const bad = structuredClone(cfg);
  bad.delegation.by_kind.review = "nobody";
  assert.deepEqual(validateProjectRefs(bad, workers), [
    { path: ["delegation", "by_kind", "review"], message: "unknown worker: nobody" },
  ]);
});

test("キュー：先着順、緊急は実行中の次に割り込む", () => {
  const jobs = [
    { id: "a", status: "running" as const, enqueuedAt: "2026-10-18T01:00:00Z" },
    { id: "b", status: "queued" as const, enqueuedAt: "2026-10-18T02:00:00Z" },
    { id: "c", status: "queued" as const, enqueuedAt: "2026-10-18T03:00:00Z" },
    { id: "d", status: "queued" as const, enqueuedAt: "2026-10-18T04:00:00Z", urgentAt: "2026-10-18T05:00:00Z" },
  ];
  assert.deepEqual(orderQueue(jobs).map((j) => j.id), ["d", "b", "c"]);
  assert.deepEqual(nextToStart(jobs, 1).map((j) => j.id), []);        // 実行中は止めない
  assert.deepEqual(nextToStart(jobs, 2).map((j) => j.id), ["d"]);
});

const input = (over: object) => DelegateInput.parse({
  task: "t", context: "c", acceptance: { criteria: ["passes"] }, scope: { paths: [] }, ...over,
});

test("by_kind で割り当て、必須項目がなければ差し戻し", () => {
  const ok = resolveDelegation(input({ kind: "explore" }), k, cfg, () => ({ etaS: 0 }));
  assert.ok(ok.ok && ok.worker === "haiku" && ok.resolvedBy === "by_kind" && ok.permissions === "read_only");
  const ng = resolveDelegation(input({ kind: "implement" }), k, cfg, () => ({ etaS: 0 }));
  assert.ok(!ng.ok && ng.error === "missing_required");
  if (!ng.ok) assert.deepEqual(ng.missing, ["acceptance.test_command", "scope.paths"]);
});

test("ローカルの待ちが長ければ fallback で外注へ", () => {
  const r = resolveDelegation(
    input({ kind: "implement", acceptance: { criteria: ["x"], test_command: "npm test" }, scope: { paths: ["src/"] } }),
    k, cfg, (w) => ({ etaS: w === "local-qwen" ? 900 : 0 }),
  );
  assert.ok(r.ok && r.worker === "gemini-flash" && r.resolvedBy === "fallback");
});

test("by_kind にない種類は default", () => {
  const r = resolveDelegation(input({ kind: "other" }), k, cfg, () => ({ etaS: 0 }));
  assert.ok(r.ok && r.worker === "local-qwen" && r.resolvedBy === "default");
});

test("未定義の種類は差し戻し", () => {
  const r = resolveDelegation(input({ kind: "deploy" }), k, cfg, () => ({ etaS: 0 }));
  assert.ok(!r.ok && r.error === "unknown_kind");
});
