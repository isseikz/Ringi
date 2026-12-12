// T2: control/bus.ts・control/prompts.ts のテスト
import { test } from "node:test";
import assert from "node:assert/strict";
import { DelegateInput, decisionInjection } from "@ringi/core";
import type { DomainEvent, Milestone } from "@ringi/core";
import { EventBus } from "../src/control/bus.ts";
import { initialPrompt, jobPrompt, resumePrompt } from "../src/control/prompts.ts";

const ev = (milestone: number): DomainEvent => ({
  type: "progress_reported",
  project_id: "stepfret",
  milestone,
  status: "on_track",
});

const CONTINUE_SENT = "前回の続きから作業を再開してください。委譲したジョブの結果は get_delegation で確認できます。";
const NUDGE_SENT = "連絡が途絶えています。report_progress で現状を報告し、ランの最後に必ず finish_run を呼んでください。";

test("publish の連番は 1, 2, 3。since(1) は 2 と 3 を古い順に返す", () => {
  const bus = new EventBus();
  assert.equal(bus.publish(ev(1)), 1);
  assert.equal(bus.publish(ev(2)), 2);
  assert.equal(bus.publish(ev(3)), 3);
  assert.deepEqual(bus.since(1).map((e) => e.id), [2, 3]);
});

test("容量 2 で 3 件 publish すると古いものは捨てられ since(0) は 2 件（2 と 3）", () => {
  const bus = new EventBus(2);
  bus.publish(ev(1));
  bus.publish(ev(2));
  bus.publish(ev(3));
  const got = bus.since(0);
  assert.equal(got.length, 2);
  assert.deepEqual(got.map((e) => e.id), [2, 3]);
});

test("subscribe した関数は publish で呼ばれ、解除後は呼ばれない", () => {
  const bus = new EventBus();
  const seen: { id: number; type: string }[] = [];
  const unsubscribe = bus.subscribe((id, e) => {
    seen.push({ id, type: e.type });
  });
  bus.publish(ev(1));
  assert.deepEqual(seen, [{ id: 1, type: "progress_reported" }]);
  unsubscribe();
  bus.publish(ev(2));
  assert.equal(seen.length, 1);
});

test("initialPrompt に必要な語とマイルストーン（期限つき）を含む。なしなら 工程表：未設定", () => {
  const ms1: Milestone = { number: 1, title: "MVP: 声部別再生", due_on: "2026-11-30T00:00:00Z", state: "open" };
  const ms2: Milestone = { number: 2, title: "検証完了", state: "open" };
  const s = initialPrompt({ displayName: "Stepfret部", milestones: [ms1, ms2] });
  for (const w of ["Stepfret部", "delegate", "get_precedents", "escalate", "report_progress", "finish_run", "finish_run(blocked)"]) {
    assert.ok(s.includes(w), `「${w}」がない`);
  }
  assert.ok(s.includes("#1 MVP: 声部別再生（期限 2026-11-30）"), `期限つきマイルストーンがない: ${s}`);
  assert.ok(s.includes("#2 検証完了"));
  const empty = initialPrompt({ displayName: "Stepfret部", milestones: [] });
  assert.ok(empty.includes("工程表：未設定"));
});

// ---- T11: initialPrompt の「進め方」と「ヘッドレスの決まり」 ----

test("T11-3: baseBranch・mergeApproval を渡さない initialPrompt に ringi/<job_id>・target_branch・git merge --no-ff・取り込みの前に escalate・main・finish_run(continue)・バックグラウンドを含む", () => {
  const s = initialPrompt({ displayName: "Stepfret部", milestones: [] });
  for (const w of [
    "ringi/<job_id>",
    "target_branch",
    "git merge --no-ff",
    "取り込みの前に escalate",
    "main",
    "finish_run(continue)",
    "バックグラウンド",
  ]) {
    assert.ok(s.includes(w), `「${w}」がない: ${s}`);
  }
});

test("T11-4: mergeApproval false・baseBranch dev → 「git merge --no-ff ringi/<job_id> で dev に取り込み」を含み、「取り込みの前に escalate」を含まない", () => {
  const s = initialPrompt({ displayName: "Stepfret部", milestones: [], baseBranch: "dev", mergeApproval: false });
  assert.ok(s.includes("git merge --no-ff ringi/<job_id> で dev に取り込み"), `dev への取り込み行がない: ${s}`);
  assert.ok(!s.includes("取り込みの前に escalate"), `escalate の取り込み行が入っている: ${s}`);
});

test("resumePrompt：決裁2件（逆順で渡す）＋メモ1件 → 先頭文なし、決裁は ID 順、決裁の後にメモ段落", () => {
  const d1 = { ticket_id: "T-0001", verdict: "approve" as const, option_label: "案A" };
  const d2 = { ticket_id: "T-0002", verdict: "send_back" as const, note: "予算超過" };
  const s = resumePrompt({ inject: "decisions", decisions: [d2, d1], memos: ["明日10時に報告"] });
  const paras = s.split("\n\n");
  assert.equal(paras.length, 2);
  const [dec, memo] = paras as [string, string];
  assert.equal(dec, [decisionInjection(d1), decisionInjection(d2)].join("\n"));
  assert.equal(memo, "社長からの伝言：明日10時に報告");
});

test("resumePrompt：nudge でメモあり → nudge 文の後にメモ段落（メモは渡された順）", () => {
  const s = resumePrompt({ inject: "nudge", decisions: [], memos: ["a を先に", "b を後に"] });
  const paras = s.split("\n\n");
  assert.equal(paras.length, 2);
  const [head, memo] = paras as [string, string];
  assert.equal(head, NUDGE_SENT);
  assert.equal(memo, "社長からの伝言：a を先に\n社長からの伝言：b を後に");
});

test("resumePrompt：inject が decisions で決裁もメモも空なら continue 文だけ", () => {
  const s = resumePrompt({ inject: "decisions", decisions: [], memos: [] });
  assert.equal(s, CONTINUE_SENT);
});

test("jobPrompt は task・背景・完了条件の箇条書き・test_command・範囲・対象ブランチを含む", () => {
  const input = DelegateInput.parse({
    kind: "implement",
    task: "再生エンジンの実装",
    context: "声部別再生のMVPを作る",
    acceptance: { criteria: ["npm test が通る", "LRC をパースできる"], test_command: "npm test" },
    scope: { paths: ["src/audio", "src/lrc"] },
    target_branch: "feature/mvp",
  });
  const s = jobPrompt(input);
  assert.ok(s.includes("再生エンジンの実装"));
  assert.ok(s.includes("背景：声部別再生のMVPを作る"));
  assert.ok(s.includes("完了条件："));
  assert.ok(s.includes("- npm test が通る"));
  assert.ok(s.includes("- LRC をパースできる"));
  assert.ok(s.includes("最後に次のコマンドが成功すること：npm test"));
  assert.match(s, /変更してよい範囲：src\/audio,\s?src\/lrc（この範囲外は変更しない）/);
  assert.ok(s.includes("対象ブランチ：feature/mvp"));
});

test("jobPrompt：test_command・scope.paths がなければそれらの行がない", () => {
  const input = DelegateInput.parse({
    kind: "explore",
    task: "呼び出し元を洗い出す",
    context: "リファクタリングの準備",
    acceptance: { criteria: ["一覧を報告する"] },
    scope: {},
  });
  const s = jobPrompt(input);
  assert.ok(s.includes("- 一覧を報告する"));
  assert.ok(!s.includes("最後に次のコマンドが成功すること"));
  assert.ok(!s.includes("変更してよい範囲"));
  assert.ok(!s.includes("対象ブランチ"));
});
