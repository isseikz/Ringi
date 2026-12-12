import { test } from "node:test";
import assert from "node:assert/strict";
import { transition, type Context } from "../src/supervisor/state-machine.ts";

const ctx = (over: Partial<Context> = {}): Context => ({
  pendingBlockingTickets: 0,
  hasUnappliedDecisions: false,
  hasPendingMemos: false,
  nudgeCount: 0,
  maxNudges: 2,
  activeRun: true,
  outstandingJobs: 0,
  quotaRetryAt: "2026-10-18T10:00:00Z",
  ...over,
});

test("起動 → 業務中", () => {
  const t = transition("idle", { type: "start" }, ctx());
  assert.equal(t.next, "running");
  assert.deepEqual(t.effects[0], { type: "launch", mode: "new", inject: null });
});

test("finish_run(blocked) → 決裁待ち、決裁が揃えば決裁を注入して再開", () => {
  const a = transition("running", { type: "finish_blocked" }, ctx({ pendingBlockingTickets: 1 }));
  assert.equal(a.next, "awaiting_decision");
  const b = transition("awaiting_decision", { type: "decisions_ready" }, ctx({ hasUnappliedDecisions: true }));
  assert.equal(b.next, "running");
  assert.deepEqual(b.effects, [{ type: "launch", mode: "resume", inject: "decisions" }]);
});

test("blocked を出したが既に決裁済みなら待たずに再開", () => {
  const t = transition("running", { type: "finish_blocked" }, ctx({ hasUnappliedDecisions: true }));
  assert.equal(t.next, "running");
});

test("期限切れでも自動決裁しない（決裁待ちは時間経過イベントを無視）", () => {
  assert.equal(transition("awaiting_decision", { type: "report_timeout" }, ctx()).next, "awaiting_decision");
});

test("continue は伝言メモがあればメモを注入", () => {
  const t = transition("running", { type: "finish_continue" }, ctx({ hasPendingMemos: true }));
  assert.ok(t.effects.some((e) => e.type === "launch" && e.inject === "memo"));
});

test("利用上限 → 予算待ち → リセットで再開", () => {
  const a = transition("running", { type: "quota_hit", resetAt: "2026-10-18T12:00:00Z" }, ctx());
  assert.equal(a.next, "waiting_quota");
  assert.deepEqual(a.effects[0], { type: "schedule", at: "2026-10-18T12:00:00Z", event: { type: "quota_reset" } });
  assert.equal(transition("waiting_quota", { type: "quota_reset" }, ctx()).next, "running");
});

test("finish_run を呼ばずに終了 → 連絡途絶・催促付き再開、上限超えで事故報告", () => {
  const a = transition("running", { type: "exited_without_finish" }, ctx());
  assert.equal(a.next, "stalled");
  assert.ok(a.effects.some((e) => e.type === "launch" && e.inject === "nudge"));
  const b = transition("stalled", { type: "exited_without_finish" }, ctx({ nudgeCount: 2 }));
  assert.equal(b.next, "failed");
  assert.ok(b.effects.some((e) => e.type === "notify" && e.category === "failed"));
});

test("催促ランが正常に finish_run したら業務中に戻る", () => {
  assert.equal(transition("stalled", { type: "finish_continue" }, ctx({ nudgeCount: 1 })).next, "running");
});

test("業務停止：実行中なら割り込み、再開時に blocking 稟議が残っていれば決裁待ちへ", () => {
  const a = transition("running", { type: "user_pause" }, ctx());
  assert.equal(a.next, "paused");
  assert.deepEqual(a.effects, [{ type: "interrupt_run" }]);
  assert.equal(transition("paused", { type: "user_resume" }, ctx({ pendingBlockingTickets: 1 })).next, "awaiting_decision");
  assert.equal(transition("paused", { type: "user_resume" }, ctx()).next, "running");
});

test("業務停止中に決裁が揃っても勝手に再開しない", () => {
  assert.equal(transition("paused", { type: "decisions_ready" }, ctx({ hasUnappliedDecisions: true })).next, "paused");
});

test("停止はどの状態からでも idle", () => {
  for (const s of ["running", "awaiting_decision", "waiting_quota", "stalled", "failed"] as const) {
    assert.equal(transition(s, { type: "user_stop" }, ctx()).next, "idle");
  }
});

test("ジョブが残っている間の finish_continue は再開せず reset_nudges だけ", () => {
  const t = transition("running", { type: "finish_continue" }, ctx({ outstandingJobs: 2 }));
  assert.equal(t.next, "running");
  assert.deepEqual(t.effects, [{ type: "reset_nudges" }]);
});

test("ランがない running での job_settled は resume で再開（伝言メモがあれば memo）", () => {
  const a = transition("running", { type: "job_settled" }, ctx({ activeRun: false }));
  assert.equal(a.next, "running");
  assert.deepEqual(a.effects, [{ type: "launch", mode: "resume", inject: "continue" }]);
  const b = transition("running", { type: "job_settled" }, ctx({ activeRun: false, hasPendingMemos: true }));
  assert.deepEqual(b.effects, [{ type: "launch", mode: "resume", inject: "memo" }]);
});

test("ランが実行中の running での job_settled は何もしない", () => {
  const t = transition("running", { type: "job_settled" }, ctx({ activeRun: true }));
  assert.equal(t.next, "running");
  assert.deepEqual(t.effects, []);
});

test("決裁待ちと業務停止中の job_settled は状態が変わらない", () => {
  assert.equal(transition("awaiting_decision", { type: "job_settled" }, ctx({ activeRun: false })).next, "awaiting_decision");
  assert.equal(transition("paused", { type: "job_settled" }, ctx({ activeRun: false })).next, "paused");
});

test("report_timeout（催促未到達）は割り込みだけ、launch は出さない", () => {
  const t = transition("running", { type: "report_timeout" }, ctx({ nudgeCount: 0 }));
  assert.equal(t.next, "stalled");
  assert.deepEqual(t.effects, [{ type: "interrupt_run" }]);
});

test("催促ラン実行中（stalled）の report_timeout も割り込みだけ", () => {
  const t = transition("stalled", { type: "report_timeout" }, ctx({ nudgeCount: 1, maxNudges: 2 }));
  assert.equal(t.next, "stalled");
  assert.deepEqual(t.effects, [{ type: "interrupt_run" }]);
});

test("report_timeout で催促が上限なら事故報告（interrupt_run と notify failed）", () => {
  const t = transition("running", { type: "report_timeout" }, ctx({ nudgeCount: 2, maxNudges: 2 }));
  assert.equal(t.next, "failed");
  assert.deepEqual(t.effects, [{ type: "interrupt_run" }, { type: "notify", category: "failed" }]);
});

test("ランがない running での業務停止・停止は割り込まない", () => {
  const p = transition("running", { type: "user_pause" }, ctx({ activeRun: false }));
  assert.equal(p.next, "paused");
  assert.deepEqual(p.effects, []);
  const s = transition("running", { type: "user_stop" }, ctx({ activeRun: false }));
  assert.equal(s.next, "idle");
  assert.ok(!s.effects.some((e) => e.type === "interrupt_run"));
});

test("催促ラン実行中の stalled での業務停止は interrupt_run を含む", () => {
  const t = transition("stalled", { type: "user_pause" }, ctx({ activeRun: true, nudgeCount: 1 }));
  assert.equal(t.next, "paused");
  assert.ok(t.effects.some((e) => e.type === "interrupt_run"));
});
