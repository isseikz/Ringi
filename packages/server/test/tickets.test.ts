// T3: control/notifications.ts・control/tickets.ts・errors.ts(ToolError) のテスト
import { test } from "node:test";
import assert from "node:assert/strict";
import { DecideRequest, EscalateInput, FinishRunInput } from "@ringi/core";
import type { Clock } from "../src/clock.ts";
import { PlaneError, ToolError } from "../src/control/errors.ts";
import { EventBus } from "../src/control/bus.ts";
import { openDb } from "../src/control/db.ts";
import { listNotifications, recordNotification } from "../src/control/notifications.ts";
import {
  activeRunId, bulkApprove, decide, escalate, finishRun, getPrecedents, getTicket,
  hasPendingMemos, hasUnappliedDecisions, listTickets, pendingBlockingCount, postMemo,
  remindDue, revokeDecision, takeInjections,
} from "../src/control/tickets.ts";

const START = "2026-10-18T00:00:00Z";
const runA = "run_" + "A".repeat(26); // p1 の実行中ラン
const runB = "run_" + "B".repeat(26); // p2 の実行中ラン

function fixture() {
  const db = openDb(":memory:");
  let t = START;
  const clock: Clock = { now: () => t };
  const bus = new EventBus();
  const insP = db.prepare(
    "INSERT INTO projects (id, display_name, state, state_changed_at, mcp_token_hash, created_at) VALUES (?, ?, 'idle', ?, ?, ?)",
  );
  insP.run("p1", "一部", START, "h1", START);
  insP.run("p2", "二部", START, "h2", START);
  const insR = db.prepare("INSERT INTO runs (id, project_id, cli, mode, started_at) VALUES (?, ?, 'claude', 'new', ?)");
  insR.run(runA, "p1", START);
  insR.run(runB, "p2", START);
  return { db, clock, bus, d: { db, clock, bus }, setTime: (iso: string) => { t = iso; } };
}
type F = ReturnType<typeof fixture>;

const baseEscalate = {
  question: "決済方法を Stripe から Stripe + 銀行振込に変更するか",
  context: "海外ユーザーの決済成功率が低い",
  options: [
    { id: "A", label: "案A: 併用する", pros: [], cons: [] },
    { id: "B", label: "案B: 変更しない", pros: [], cons: [] },
  ],
  recommendation: { option_id: "A", rationale: "成功率の改善が見込める", confidence: "high" as const },
  impact: "project" as const,
  reversible: true,
  blocking: "all" as const,
  precedents_checked: ["1"],
};
const escInput = (over: object = {}) => EscalateInput.parse({ ...baseEscalate, ...over });

// get_precedents を呼んで（＝前提チェックを通してから）稟議を1件起案する
function makeTicket(f: F, projectId: string = "p1", over: object = {}): string {
  getPrecedents(f.d, projectId, { topic: "決済", tags: [], limit: 5 });
  return escalate(f.d, projectId, escInput(over)).ticket_id;
}

const isToolError = (code: string) => (err: unknown) => err instanceof ToolError && err.code === code;
const isPlaneError = (code: string) => (err: unknown) => err instanceof PlaneError && err.code === code;

test("1: escalate は実行中ランがないと no_active_run、get_precedents 前だと precedents_not_checked", () => {
  const f = fixture();
  assert.throws(() => escalate(f.d, "p1", escInput()), isToolError("precedents_not_checked"));
  f.db.prepare("UPDATE runs SET ended_at = ? WHERE id = ?").run(START, runA);
  assert.equal(activeRunId(f.db, "p1"), undefined);
  assert.throws(() => escalate(f.d, "p1", escInput()), isToolError("no_active_run"));
});

test("2: escalate は get_precedents 後なら T-0001、次が T-0002。行は pending で body_json に question。通知 new_decision と bus の ticket_created が出る", () => {
  const f = fixture();
  getPrecedents(f.d, "p1", { topic: "決済", tags: [], limit: 5 });
  assert.equal(escalate(f.d, "p1", escInput()).ticket_id, "T-0001");
  assert.equal(escalate(f.d, "p1", escInput({ blocking: "partial" })).ticket_id, "T-0002");

  const row = f.db.prepare("SELECT status, body_json FROM tickets WHERE id = 'T-0001'").get() as
    | { status: string; body_json: string }
    | undefined;
  assert.equal(row?.status, "pending");
  assert.ok(row?.body_json.includes(baseEscalate.question));

  const notifs = listNotifications(f.db);
  assert.equal(notifs.length, 2);
  const n1 = notifs.find((n) => n.ticket_id === "T-0001");
  assert.ok(n1);
  assert.ok(n1.id.startsWith("ntf_"));
  assert.equal(n1.category, "new_decision");
  assert.equal(n1.title, "一部より稟議 T-0001");
  assert.equal(n1.blocking, true);
  assert.equal(n1.project_id, "p1");
  const n2 = notifs.find((n) => n.ticket_id === "T-0002");
  assert.equal(n2?.blocking, false);

  const created = f.bus.since(0).map((e) => e.event).filter((e) => e.type === "ticket_created");
  assert.deepEqual(created, [
    { type: "ticket_created", ticket_id: "T-0001", project_id: "p1" },
    { type: "ticket_created", ticket_id: "T-0002", project_id: "p1" },
  ]);
});

test("3: escalate は推奨案が選択肢にないと invalid_input", () => {
  const f = fixture();
  getPrecedents(f.d, "p1", { topic: "決済", tags: [], limit: 5 });
  const bad = escInput({ recommendation: { option_id: "Z", rationale: "根拠", confidence: "high" } });
  assert.throws(() => escalate(f.d, "p1", bad), isToolError("invalid_input"));
});

test("4: getPrecedents は実行中ランがなくてもエラーにならない。呼ぶと実行中ランの precedents_checked_at が入る", () => {
  const f = fixture();
  const ps = getPrecedents(f.d, "p1", { topic: "決済方法", tags: [], limit: 5 });
  assert.deepEqual(ps, []);
  const run = f.db.prepare("SELECT precedents_checked_at FROM runs WHERE id = ?").get(runA) as
    | { precedents_checked_at: string | null }
    | undefined;
  assert.equal(run?.precedents_checked_at, START);
  f.db.prepare("UPDATE runs SET ended_at = ? WHERE id = ?").run(START, runA);
  assert.doesNotThrow(() => {
    getPrecedents(f.d, "p1", { topic: "決済方法", tags: [], limit: 5 });
  });
});

test("5: decide(approve) で稟議が decided、決裁行と bus の ticket_updated(decided)。3文字以上の語で前例が見つかり、decision は選択肢ラベル＋補足", () => {
  const f = fixture();
  makeTicket(f);
  const req = DecideRequest.parse({ verdict: "approve", option_id: "A", note: "予算範囲で", scope: "project", tags: ["payment"] });
  assert.deepEqual(decide(f.d, "T-0001", req), { projectId: "p1" });

  const t = f.db.prepare("SELECT status FROM tickets WHERE id = 'T-0001'").get() as { status: string } | undefined;
  assert.equal(t?.status, "decided");
  const dec = f.db.prepare("SELECT id, verdict, option_id, note, bulk, tags FROM decisions WHERE ticket_id = 'T-0001'").get() as
    | { id: number; verdict: string; option_id: string; note: string; bulk: number; tags: string }
    | undefined;
  assert.equal(dec?.verdict, "approve");
  assert.equal(dec?.option_id, "A");
  assert.equal(dec?.bulk, 0);
  assert.equal(dec?.tags, '["payment"]');

  const updated = f.bus.since(0).map((e) => e.event).filter((e) => e.type === "ticket_updated");
  assert.deepEqual(updated, [
    { type: "ticket_updated", ticket_id: "T-0001", project_id: "p1", status: "decided" },
  ]);

  const ps = getPrecedents(f.d, "p1", { topic: "決済方法", tags: [], limit: 5 });
  assert.equal(ps.length, 1);
  const p0 = ps[0];
  assert.ok(p0);
  assert.equal(p0.id, String(dec?.id));
  assert.equal(p0.ticket_id, "T-0001");
  assert.equal(p0.question, baseEscalate.question);
  assert.equal(p0.decision, "案A: 併用する。補足：予算範囲で");
  assert.equal(p0.rationale, baseEscalate.recommendation.rationale);
  assert.equal(p0.scope, "project");
});

test("6: decide は存在しない ID なら not_found、2回目は conflict、選択肢にない option_id は invalid", () => {
  const f = fixture();
  makeTicket(f);
  const req = DecideRequest.parse({ verdict: "approve", option_id: "A" });
  assert.throws(() => decide(f.d, "T-9999", req), isPlaneError("not_found"));
  decide(f.d, "T-0001", req);
  assert.throws(() => decide(f.d, "T-0001", req), isPlaneError("conflict"));
  makeTicket(f); // T-0002
  const bad = DecideRequest.parse({ verdict: "approve", option_id: "Z" });
  assert.throws(() => decide(f.d, "T-0002", bad), isPlaneError("invalid"));
});

test("7: decide(send_back) の前例の decision は「差戻。補足：<note>」", () => {
  const f = fixture();
  makeTicket(f);
  decide(f.d, "T-0001", DecideRequest.parse({ verdict: "send_back", note: "もっと比較して" }));
  const ps = getPrecedents(f.d, "p1", { topic: "決済方法", tags: [], limit: 5 });
  const p0 = ps[0];
  assert.ok(p0);
  assert.equal(p0.decision, "差戻。補足：もっと比較して");
});

test("8: getPrecedents は他部の project 前例が出ず global は出る。tags で絞れ、limit が効き、2文字の topic でも LIKE で見つかる", () => {
  const f = fixture();
  makeTicket(f, "p1", { question: "決済方法を変更するか" }); // T-0001 p1 project
  decide(f.d, "T-0001", DecideRequest.parse({ verdict: "approve", option_id: "A", tags: ["payment"] }));
  makeTicket(f, "p2", { question: "決済方針を刷新するか" }); // T-0002 p2 project
  decide(f.d, "T-0002", DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  makeTicket(f, "p2", { question: "決済手段を追加するか" }); // T-0003 p2 global
  decide(f.d, "T-0003", DecideRequest.parse({ verdict: "approve", option_id: "A", scope: "global", tags: ["ux"] }));

  const own = getPrecedents(f.d, "p1", { topic: "決済方法", tags: [], limit: 5 });
  assert.deepEqual(own.map((p) => p.ticket_id), ["T-0001"]);
  const visible = getPrecedents(f.d, "p1", { topic: "決済", tags: [], limit: 5 });
  assert.deepEqual(visible.map((p) => p.ticket_id).sort(), ["T-0001", "T-0003"]);
  const tagged = getPrecedents(f.d, "p1", { topic: "決済", tags: ["ux"], limit: 5 });
  assert.deepEqual(tagged.map((p) => p.ticket_id), ["T-0003"]);
  const limited = getPrecedents(f.d, "p1", { topic: "決済", tags: [], limit: 1 });
  assert.equal(limited.length, 1);
});

test("9: revokeDecision で pending に戻り前例から消える。applied の稟議は conflict", () => {
  const f = fixture();
  makeTicket(f);
  decide(f.d, "T-0001", DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  assert.deepEqual(revokeDecision(f.d, "T-0001"), { projectId: "p1" });
  const t = f.db.prepare("SELECT status FROM tickets WHERE id = 'T-0001'").get() as { status: string } | undefined;
  assert.equal(t?.status, "pending");
  assert.deepEqual(getPrecedents(f.d, "p1", { topic: "決済方法", tags: [], limit: 5 }), []);

  makeTicket(f); // T-0002
  decide(f.d, "T-0002", DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  f.db.prepare("UPDATE tickets SET status = 'applied' WHERE id = 'T-0002'").run();
  assert.throws(() => revokeDecision(f.d, "T-0002"), isPlaneError("conflict"));
});

test("10: pendingBlockingCount は blocking=all の pending だけ数える（partial と decided は数えない）", () => {
  const f = fixture();
  makeTicket(f);                                     // T-0001 p1 all pending
  makeTicket(f, "p1", { blocking: "partial" });      // T-0002 p1 partial pending
  makeTicket(f);                                     // T-0003 p1 all pending
  decide(f.d, "T-0003", DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  assert.equal(pendingBlockingCount(f.db, "p1"), 1);
  assert.equal(pendingBlockingCount(f.db, "p2"), 0);
});

test("11: bulkApprove は条件を満たすものだけ approved（決裁行は bulk=1 で推奨案）。confidence=low と存在しない ID は rejected。projectIds は重複なし", () => {
  const f = fixture();
  makeTicket(f); // T-0001 p1 条件満たす
  makeTicket(f, "p1", { recommendation: { option_id: "A", rationale: "根拠", confidence: "low" } }); // T-0002
  makeTicket(f, "p2", { reversible: false }); // T-0003
  makeTicket(f, "p2"); // T-0004 p2 条件満たす
  const r = bulkApprove(f.d, ["T-0001", "T-0002", "T-0003", "T-9999", "T-0004"]);
  assert.deepEqual(r.approved, ["T-0001", "T-0004"]);
  assert.deepEqual(r.rejected, ["T-0002", "T-0003", "T-9999"]);
  assert.deepEqual(r.projectIds, ["p1", "p2"]);
  const d1 = f.db.prepare("SELECT bulk, option_id, scope, tags FROM decisions WHERE ticket_id = 'T-0001'").get() as
    | { bulk: number; option_id: string; scope: string; tags: string }
    | undefined;
  assert.equal(d1?.bulk, 1);
  assert.equal(d1?.option_id, "A");
  assert.equal(d1?.scope, "project");
  assert.equal(d1?.tags, "[]");
});

test("12: listTickets は blocking=all が先、同じなら古い順。status と project_id で絞れ、decision が付く", () => {
  const f = fixture();
  makeTicket(f, "p1", { blocking: "partial" }); // T-0001 created START
  f.setTime("2026-10-18T02:00:00Z");
  makeTicket(f, "p1"); // T-0002 all 02:00
  f.setTime("2026-10-18T01:30:00Z");
  makeTicket(f, "p2"); // T-0003 all 01:30
  decide(f.d, "T-0002", DecideRequest.parse({ verdict: "approve", option_id: "A" }));

  assert.deepEqual(listTickets(f.db, {}).map((t) => t.meta.id), ["T-0003", "T-0002", "T-0001"]);
  assert.deepEqual(listTickets(f.db, { project_id: "p2" }).map((t) => t.meta.id), ["T-0003"]);
  assert.deepEqual(listTickets(f.db, { status: "decided" }).map((t) => t.meta.id), ["T-0002"]);

  const t2 = getTicket(f.db, "T-0002");
  assert.equal(t2.meta.reversible, true);
  assert.equal(t2.body.question, baseEscalate.question);
  assert.ok(!("deadline" in t2.meta));
  assert.equal(t2.decision?.verdict, "approve");
  assert.equal(t2.decision?.option_id, "A");
  assert.throws(() => getTicket(f.db, "T-9999"), isPlaneError("not_found"));
});

test("13: takeInjections は decided の稟議が ID 順に返り applied と applied_run_id になる。メモは作成順に返り consumed になり、2回目は空", () => {
  const f = fixture();
  makeTicket(f); // T-0001
  makeTicket(f); // T-0002
  decide(f.d, "T-0002", DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  decide(f.d, "T-0001", DecideRequest.parse({ verdict: "send_back", note: "再検討" }));
  assert.equal(hasUnappliedDecisions(f.db, "p1"), true);
  postMemo(f.d, "p1", "a を先に");
  postMemo(f.d, "p1", "b を後に");
  assert.equal(hasPendingMemos(f.db, "p1"), true);
  assert.throws(() => postMemo(f.d, "p9", "x"), isPlaneError("not_found"));

  const r = takeInjections(f.d, "p1", runA);
  assert.deepEqual(r.decisions, [
    { ticket_id: "T-0001", verdict: "send_back", note: "再検討" },
    { ticket_id: "T-0002", verdict: "approve", option_label: "案A: 併用する" },
  ]);
  assert.deepEqual(r.memos, ["a を先に", "b を後に"]);
  const t = f.db.prepare("SELECT status, applied_run_id FROM tickets WHERE id = 'T-0001'").get() as
    | { status: string; applied_run_id: string | null }
    | undefined;
  assert.equal(t?.status, "applied");
  assert.equal(t?.applied_run_id, runA);

  assert.deepEqual(takeInjections(f.d, "p1", runA), { decisions: [], memos: [] });
  assert.equal(hasUnappliedDecisions(f.db, "p1"), false);
  assert.equal(hasPendingMemos(f.db, "p1"), false);
});

test("14: finishRun はランがないと no_active_run。他部の稟議を含むと unknown_ticket。partial だけ・applied だけだと no_blocking_ticket。正しければ finish_status が入り2回目で上書き", () => {
  const f = fixture();
  makeTicket(f);                                // T-0001 p1 all pending
  makeTicket(f, "p1", { blocking: "partial" }); // T-0002 p1 partial pending
  makeTicket(f, "p2");                          // T-0003 p2 all pending

  f.db.prepare("UPDATE runs SET ended_at = ? WHERE id = ?").run(START, runA);
  const blocked = (ticket_ids: string[]) =>
    FinishRunInput.parse({ status: "blocked", summary: "判断待ち", ticket_ids });
  assert.throws(() => finishRun(f.d, "p1", blocked(["T-0001"])), isToolError("no_active_run"));
  f.db.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(runA);

  try {
    finishRun(f.d, "p1", blocked(["T-0001", "T-0003"]));
    assert.fail("unknown_ticket で例外になるはず");
  } catch (err) {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "unknown_ticket");
    assert.deepEqual(err.detail, { ticket_ids: ["T-0003"] });
  }
  assert.throws(() => finishRun(f.d, "p1", blocked(["T-0002"])), isToolError("no_blocking_ticket"));
  decide(f.d, "T-0001", DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  f.db.prepare("UPDATE tickets SET status = 'applied' WHERE id = 'T-0001'").run();
  assert.throws(() => finishRun(f.d, "p1", blocked(["T-0001"])), isToolError("no_blocking_ticket"));

  makeTicket(f); // T-0004 p1 all pending
  finishRun(f.d, "p1", blocked(["T-0002", "T-0004"]));
  const get = () =>
    f.db.prepare("SELECT finish_status, finish_summary FROM runs WHERE id = ?").get(runA) as
      | { finish_status: string; finish_summary: string }
      | undefined;
  assert.deepEqual({ ...get() }, { finish_status: "blocked", finish_summary: "判断待ち" });
  finishRun(f.d, "p1", FinishRunInput.parse({ status: "continue", summary: "続き" }));
  assert.deepEqual({ ...get() }, { finish_status: "continue", finish_summary: "続き" });
});

test("15: remindDue は作成から23時間では0件、24時間で1件（通知 reminder）。直後にもう一度呼ぶと0件", () => {
  const f = fixture();
  makeTicket(f);
  f.setTime("2026-10-18T23:00:00Z");
  assert.equal(remindDue(f.d), 0);
  f.setTime("2026-10-19T00:00:00Z");
  assert.equal(remindDue(f.d), 1);
  const n = listNotifications(f.db).find((x) => x.category === "reminder");
  assert.ok(n);
  assert.equal(n.ticket_id, "T-0001");
  assert.equal(n.title, "一部の稟議 T-0001 が決裁待ちです");
  assert.equal(n.blocking, true);
  assert.equal(remindDue(f.d), 0);
  const row = f.db.prepare("SELECT last_reminded_at FROM tickets WHERE id = 'T-0001'").get() as
    | { last_reminded_at: string | null }
    | undefined;
  assert.equal(row?.last_reminded_at, "2026-10-19T00:00:00Z");
});

test("16: listNotifications は新しい順で、ticket_id のないものはキーがない", () => {
  const f = fixture();
  recordNotification(f.db, f.clock, { category: "completed", blocking: false, project_id: "p1", title: "古い", body: "b" });
  f.setTime("2026-10-18T05:00:00Z");
  recordNotification(f.db, f.clock, { category: "failed", blocking: false, project_id: "p1", title: "新しい", body: "b" });
  const ns = listNotifications(f.db);
  assert.deepEqual(ns.map((n) => n.title), ["新しい", "古い"]);
  const first = ns[0];
  assert.ok(first);
  assert.ok(first.id.startsWith("ntf_"));
  assert.equal(first.created_at, "2026-10-18T05:00:00Z");
  assert.ok(!("ticket_id" in first));
  assert.ok(!("job_id" in first));
  assert.deepEqual(listNotifications(f.db, 1).map((n) => n.title), ["新しい"]);
});
