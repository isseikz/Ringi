// T4: control/plane.ts（ControlPlane の中核：イベント処理・ランの起動と終了・tick・recover）のテスト
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecideRequest, EscalateInput, ProjectConfig } from "@ringi/core";
import type { DomainEvent, ProjectState, RunEvent } from "@ringi/core";
import type { ExitClass } from "../src/local/adapters/types.ts";
import { ControlPlane } from "../src/control/plane.ts";
import type { ExecutorCommand } from "../src/control/plane.ts";
import { PlaneError } from "../src/control/errors.ts";
import { listNotifications } from "../src/control/notifications.ts";
import { escalate, getPrecedents, hasPendingMemos } from "../src/control/tickets.ts";
import { FakeExecutor, makePlane, sessionEvent, START } from "./helpers.ts";
import type { PlaneFixture } from "./helpers.ts";

const isPlaneError = (code: string) => (err: unknown) => err instanceof PlaneError && err.code === code;

type RunCmd = Extract<ExecutorCommand, { type: "start_run" | "resume_with_decision" | "nudge" }>;

function runCmds(f: PlaneFixture): RunCmd[] {
  return f.exec.commands.filter(
    (c): c is RunCmd => c.type === "start_run" || c.type === "resume_with_decision" || c.type === "nudge",
  );
}
function lastRunCmd(f: PlaneFixture): RunCmd {
  const cs = runCmds(f);
  const c = cs[cs.length - 1];
  if (!c) throw new Error("run 起動コマンドがありません");
  return c;
}
function lastCmdOf<T extends RunCmd["type"]>(f: PlaneFixture, type: T): Extract<RunCmd, { type: T }> {
  const c = lastRunCmd(f);
  if (c.type !== type) throw new Error(`最後の run 起動コマンドが ${type} ではなく ${c.type} です`);
  return c as Extract<RunCmd, { type: T }>;
}

function stateOf(f: PlaneFixture): ProjectState {
  const r = f.db.prepare("SELECT state FROM projects WHERE id = 'p1'").get() as { state: ProjectState } | undefined;
  if (!r) throw new Error("projects 行がありません");
  return r.state;
}

type StateEvent = Extract<DomainEvent, { type: "project_state" }>;
function stateEvents(f: PlaneFixture): StateEvent[] {
  return f.bus.since(0).map((e) => e.event).filter((e): e is StateEvent => e.type === "project_state");
}

/** control start → run_started を送る → runId を返す */
function startRun(f: PlaneFixture, sessionId = "sess-1"): string {
  f.plane.control("p1", "start");
  const cmd = lastRunCmd(f);
  f.plane.runEvents(cmd.runId, [sessionEvent("p1", cmd.runId, sessionId)]);
  return cmd.runId;
}

/** finish_status を直接 UPDATE（finish_run 相当）してから runExited を呼ぶ */
function endRun(
  f: PlaneFixture,
  runId: string,
  over: { finish?: "continue" | "blocked" | "done"; summary?: string; exit?: ExitClass; exitCode?: number | null } = {},
): void {
  if (over.finish) {
    f.db.prepare("UPDATE runs SET finish_status = ?, finish_summary = ? WHERE id = ?").run(
      over.finish, over.summary ?? "しめくくり", runId,
    );
  }
  f.plane.runExited(runId, over.exitCode ?? 0, over.exit ?? { kind: "ok" });
}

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

/** 実行中ランに対して blocking=all の稟議を1件起案する（get_precedents で前提チェックを通してから） */
function makeTicket(f: PlaneFixture, over: object = {}): string {
  getPrecedents(f, "p1", { topic: "決済", tags: [], limit: 5 });
  return escalate(f, "p1", EscalateInput.parse({ ...baseEscalate, ...over })).ticket_id;
}

test("1: control start で状態 running、start_run コマンド（prompt に部名）、runs に mode new の行、project_transitions に1行、bus に project_state", () => {
  const f = makePlane();
  f.plane.control("p1", "start");
  assert.equal(stateOf(f), "running");
  assert.equal(f.exec.commands.length, 1);
  const cmd = lastCmdOf(f, "start_run");
  assert.equal(cmd.projectId, "p1");
  assert.ok(cmd.prompt.includes("一部"));

  const run = f.db.prepare(
    "SELECT id, cli, mode, inject_kind, started_at, ended_at FROM runs WHERE project_id = 'p1'",
  ).get() as
    | { id: string; cli: string; mode: string; inject_kind: string | null; started_at: string; ended_at: string | null }
    | undefined;
  assert.ok(run);
  assert.match(run.id, /^run_/);
  assert.equal(run.cli, "claude");
  assert.equal(run.mode, "new");
  assert.equal(run.inject_kind, null);
  assert.equal(Date.parse(run.started_at), Date.parse(START));
  assert.equal(run.ended_at, null);

  const tr = f.db.prepare(
    "SELECT from_state, to_state, reason FROM project_transitions WHERE project_id = 'p1'",
  ).all() as unknown as { from_state: string; to_state: string; reason: string }[];
  assert.deepEqual(tr.map((r) => ({ ...r })), [{ from_state: "idle", to_state: "running", reason: "start" }]);
  assert.deepEqual(stateEvents(f), [
    { type: "project_state", project_id: "p1", from: "idle", to: "running", reason: "start" },
  ]);
});

test("2: 存在しない部への control は not_found", () => {
  const f = makePlane();
  assert.throws(() => f.plane.control("p9", "start"), isPlaneError("not_found"));
  assert.throws(() => f.plane.control("p9", "stop"), isPlaneError("not_found"));
});

test("3: run_started で runs と projects に session_id が入る。getRunEvents は seq 昇順で返し afterSeq で絞れる。イベントごとに bus へ run_event", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-42");
  const p = f.db.prepare("SELECT session_id FROM projects WHERE id = 'p1'").get() as
    { session_id: string | null } | undefined;
  assert.equal(p?.session_id, "sess-42");
  const r = f.db.prepare("SELECT session_id FROM runs WHERE id = ?").get(runId) as
    { session_id: string | null } | undefined;
  assert.equal(r?.session_id, "sess-42");

  const e2: RunEvent = {
    type: "assistant_text", project_id: "p1", run_id: runId, seq: 1, at: f.clock.now(),
    text: "作業を始めます", truncated: false,
  };
  f.plane.runEvents(runId, [e2]);
  const evs = f.plane.getRunEvents(runId);
  assert.deepEqual(evs.map((e: RunEvent) => e.seq), [0, 1]);
  assert.deepEqual(evs[1], e2);
  assert.deepEqual(f.plane.getRunEvents(runId, 0).map((e: RunEvent) => e.seq), [1]);

  const runEvs = f.bus.since(0).map((e) => e.event).filter((e) => e.type === "run_event");
  assert.equal(runEvs.length, 2);
});

test("4: finish_status continue で終了 → resume_with_decision（sessionId 付き、prompt に continue 文）。run_finished イベントは finish_called true・exit_code・seq は最大+1", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  endRun(f, runId, { finish: "continue", summary: "次は実装" });
  assert.equal(stateOf(f), "running");

  const cmd = lastCmdOf(f, "resume_with_decision");
  assert.equal(cmd.sessionId, "sess-1");
  assert.ok(cmd.prompt.includes("前回の続きから作業を再開してください"));

  const fin = f.plane.getRunEvents(runId).find((e: RunEvent) => e.type === "run_finished");
  assert.ok(fin && fin.type === "run_finished");
  assert.equal(fin.finish_called, true);
  assert.equal(fin.exit_code, 0);
  assert.equal(fin.seq, 1);

  const run2 = f.db.prepare(
    "SELECT mode, inject_kind FROM runs WHERE project_id = 'p1' AND ended_at IS NULL",
  ).get() as { mode: string; inject_kind: string | null } | undefined;
  assert.equal(run2?.mode, "resume");
  assert.equal(run2?.inject_kind, "continue");
});

test("5: finish_status なしで終了 → stalled、nudge コマンド（sessionId 付き、prompt に催促文）、nudge_count 1", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  endRun(f, runId);
  assert.equal(stateOf(f), "stalled");
  const cmd = lastCmdOf(f, "nudge");
  assert.equal(cmd.sessionId, "sess-1");
  assert.ok(cmd.prompt.includes("連絡が途絶えています"));
  const p = f.db.prepare("SELECT nudge_count FROM projects WHERE id = 'p1'").get() as
    { nudge_count: number } | undefined;
  assert.equal(p?.nudge_count, 1);
});

test("6: finish_status blocked で終了 → awaiting_decision。blocking=all の稟議を decide すると decisions_ready で resume（prompt に決裁文）、稟議は applied", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  const tid = makeTicket(f);
  endRun(f, runId, { finish: "blocked", summary: "判断待ち" });
  assert.equal(stateOf(f), "awaiting_decision");

  f.plane.decide(tid, DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  assert.equal(stateOf(f), "running");
  const cmd = lastCmdOf(f, "resume_with_decision");
  assert.ok(cmd.prompt.includes(`稟議 ${tid}：選択肢「案A: 併用する」で決裁。`));

  const t = f.db.prepare("SELECT status, applied_run_id FROM tickets WHERE id = ?").get(tid) as
    { status: string; applied_run_id: string | null } | undefined;
  assert.equal(t?.status, "applied");
  assert.equal(t?.applied_run_id, cmd.runId);
});

test("7: blocking=all の稟議が2件のとき、1件決裁しただけでは再開しない（状態は awaiting_decision のまま、コマンド増なし）。2件目で再開", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  const t1 = makeTicket(f);
  const t2 = makeTicket(f);
  endRun(f, runId, { finish: "blocked", summary: "判断待ち" });
  const n = f.exec.commands.length;
  f.plane.decide(t1, DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  assert.equal(stateOf(f), "awaiting_decision");
  assert.equal(f.exec.commands.length, n);
  f.plane.decide(t2, DecideRequest.parse({ verdict: "approve", option_id: "A" }));
  assert.equal(stateOf(f), "running");
  assert.equal(f.exec.commands.length, n + 1);
});

test("8: 実行中に pause で pause コマンドと interrupt_reason user、状態 paused（paused_from は running）。その後ランが終わっても状態遷移せずコマンドも増えない", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  f.plane.control("p1", "pause");
  assert.equal(stateOf(f), "paused");
  const pause = f.exec.commands.find((c) => c.type === "pause");
  assert.ok(pause && pause.type === "pause" && pause.runId === runId);
  const run = f.db.prepare("SELECT interrupt_reason FROM runs WHERE id = ?").get(runId) as
    { interrupt_reason: string | null } | undefined;
  assert.equal(run?.interrupt_reason, "user");
  const p = f.db.prepare("SELECT paused_from FROM projects WHERE id = 'p1'").get() as
    { paused_from: string | null } | undefined;
  assert.equal(p?.paused_from, "running");

  const n = f.exec.commands.length;
  endRun(f, runId, { finish: "continue" });
  assert.equal(stateOf(f), "paused");
  assert.equal(f.exec.commands.length, n);
});

test("9: paused から resume したとき前のランがまだ終わっていなければ起動を保留し、終了後に resume コマンド（sessionId 付き）が出る", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  f.plane.control("p1", "pause");
  f.plane.control("p1", "resume");
  assert.equal(stateOf(f), "running");
  assert.equal(runCmds(f).length, 1); // start_run のまま。resume は保留

  endRun(f, runId);
  const cmd = lastCmdOf(f, "resume_with_decision");
  assert.equal(cmd.sessionId, "sess-1");
  assert.ok(cmd.prompt.includes("前回の続きから作業を再開してください"));
});

test("10: stop で状態 idle、session_id が NULL、queued と running のジョブが cancelled（finished_at 入り）、running だったジョブに cancel コマンド、ジョブごとに bus へ job_updated", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  const snap = f.db.prepare(
    "SELECT id FROM config_snapshots WHERE project_id = 'p1' ORDER BY id DESC LIMIT 1",
  ).get() as { id: number } | undefined;
  assert.ok(snap);
  const jobQ = "job_" + "Q".repeat(26);
  const jobR = "job_" + "R".repeat(26);
  const insJ = f.db.prepare(
    "INSERT INTO jobs (id, project_id, run_id, kind, worker, resolved_by, config_snapshot_id, status, enqueued_at, started_at, input_json) VALUES (?, ?, ?, 'implement', 'local-qwen', 'default', ?, ?, ?, ?, '{}')",
  );
  insJ.run(jobQ, "p1", runId, snap.id, "queued", START, null);
  insJ.run(jobR, "p1", runId, snap.id, "running", START, START);

  f.plane.control("p1", "stop");
  assert.equal(stateOf(f), "idle");
  const p = f.db.prepare("SELECT session_id FROM projects WHERE id = 'p1'").get() as
    { session_id: string | null } | undefined;
  assert.equal(p?.session_id, null);

  const jobs = f.db.prepare("SELECT id, status, finished_at FROM jobs ORDER BY id").all() as
    { id: string; status: string; finished_at: string | null }[];
  assert.deepEqual(jobs.map((j) => [j.id, j.status, j.finished_at !== null]), [
    [jobQ, "cancelled", true],
    [jobR, "cancelled", true],
  ]);

  const cancels = f.exec.commands.filter((c) => c.type === "cancel");
  assert.equal(cancels.length, 1);
  const c0 = cancels[0];
  assert.ok(c0 && c0.type === "cancel");
  assert.equal(c0.jobId, jobR);

  type JobEvent = Extract<DomainEvent, { type: "job_updated" }>;
  const jobUpd = f.bus.since(0).map((e) => e.event).filter((e): e is JobEvent => e.type === "job_updated");
  assert.deepEqual(jobUpd.map((e) => [e.job_id, e.status]).sort(), [
    [jobQ, "cancelled"],
    [jobR, "cancelled"],
  ]);
});

test("11: exit が quota（resetAt あり）→ waiting_quota、quota_reset_at = resetAt。tick は時刻前は何もし、時刻後に resume", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  const resetAt = "2026-10-18T12:00:00.000Z";
  endRun(f, runId, { exitCode: 1, exit: { kind: "quota", resetAt } });
  assert.equal(stateOf(f), "waiting_quota");
  const p = f.db.prepare("SELECT quota_reset_at FROM projects WHERE id = 'p1'").get() as
    { quota_reset_at: string | null } | undefined;
  assert.equal(p?.quota_reset_at, resetAt);

  f.clock.advance(30 * 60_000); // 09:30、resetAt より前
  f.plane.tick();
  assert.equal(stateOf(f), "waiting_quota");
  assert.equal(runCmds(f).length, 1);

  f.clock.set(resetAt);
  f.plane.tick();
  assert.equal(stateOf(f), "running");
  const cmd = lastCmdOf(f, "resume_with_decision");
  assert.equal(cmd.sessionId, "sess-1");
});

test("12: exit が quota（resetAt なし）→ quota_reset_at は now の30分後", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  endRun(f, runId, { exitCode: 1, exit: { kind: "quota" } });
  assert.equal(stateOf(f), "waiting_quota");
  const p = f.db.prepare("SELECT quota_reset_at FROM projects WHERE id = 'p1'").get() as
    { quota_reset_at: string | null } | undefined;
  assert.ok(p?.quota_reset_at);
  assert.equal(Date.parse(p.quota_reset_at), Date.parse(START) + 30 * 60_000);
});

test("13: exit が crash → failed、通知 failed（title に部名、body は transition の reason、blocking false）", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  endRun(f, runId, { exitCode: 1, exit: { kind: "crash", message: "segfault" } });
  assert.equal(stateOf(f), "failed");
  const n = listNotifications(f.db).find((x) => x.category === "failed");
  assert.ok(n);
  assert.equal(n.title, "一部で問題が発生しました");
  assert.equal(n.body, "crashed:segfault");
  assert.equal(n.blocking, false);
});

test("14: finish_status done で終了 → done、通知 completed（title に部名、body は finish_summary）", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  endRun(f, runId, { finish: "done", summary: "リリース完了" });
  assert.equal(stateOf(f), "done");
  const n = listNotifications(f.db).find((x) => x.category === "completed");
  assert.ok(n);
  assert.equal(n.title, "一部の業務が完了しました");
  assert.equal(n.body, "リリース完了");
  assert.equal(n.blocking, false);
});

test("15: tick で stall_timeout_min（既定30）を過ぎると report_timeout → pause コマンドと interrupt_reason stall、状態 stalled。そのランが終わると nudge コマンド。last_report_at が新しければ発火しない", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  f.clock.advance(29 * 60_000); // 09:29
  f.plane.tick();
  assert.equal(stateOf(f), "running");
  assert.equal(f.exec.commands.filter((c) => c.type === "pause").length, 0);

  f.clock.advance(60_000); // 09:30 = ラン開始 + 30分
  f.plane.tick();
  assert.equal(stateOf(f), "stalled");
  const pause = f.exec.commands.find((c) => c.type === "pause");
  assert.ok(pause && pause.type === "pause" && pause.runId === runId);
  const run = f.db.prepare("SELECT interrupt_reason FROM runs WHERE id = ?").get(runId) as
    { interrupt_reason: string | null } | undefined;
  assert.equal(run?.interrupt_reason, "stall");

  endRun(f, runId); // 割り込んだランの終了 → 催促ラン
  lastCmdOf(f, "nudge");

  // last_report_at が新しければ発火しない
  const g = makePlane();
  startRun(g, "sess-1");
  g.db.prepare("UPDATE projects SET last_report_at = ? WHERE id = 'p1'").run("2026-10-18T09:25:00.000Z");
  g.clock.advance(54 * 60_000); // 09:54 = 報告 + 29分
  g.plane.tick();
  assert.equal(stateOf(g), "running");
  g.clock.advance(60_000); // 09:55 = 報告 + 30分
  g.plane.tick();
  assert.equal(stateOf(g), "stalled");
});

test("16: tick で催促2回の後に再び連絡途絶すると failed（通知 failed も出る）", () => {
  const f = makePlane();
  let runId = startRun(f, "sess-1");
  for (let i = 0; i < 2; i++) {
    f.clock.advance(30 * 60_000);
    f.plane.tick();        // report_timeout → pause（割り込み）
    endRun(f, runId);      // exited_without_finish → 催促ラン起動
    const cmd = lastCmdOf(f, "nudge");
    runId = cmd.runId;
    f.plane.runEvents(runId, [sessionEvent("p1", runId, "sess-1")]);
  }
  const p = f.db.prepare("SELECT nudge_count FROM projects WHERE id = 'p1'").get() as
    { nudge_count: number } | undefined;
  assert.equal(p?.nudge_count, 2);

  f.clock.advance(30 * 60_000);
  f.plane.tick(); // nudgeCount 2 >= maxNudges 2 → failed
  assert.equal(stateOf(f), "failed");
  const n = listNotifications(f.db).find((x) => x.category === "failed");
  assert.ok(n);
  assert.equal(n.title, "一部で問題が発生しました");
});

test("17: usage イベント2件の合計が runs の input_tokens / output_tokens / cost_usd に入り、run_finished の usage にも入る（cache_read も）", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  const u1: RunEvent = {
    type: "usage", project_id: "p1", run_id: runId, seq: 1, at: f.clock.now(),
    usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 10, cost_usd: 0.5 },
  };
  const u2: RunEvent = {
    type: "usage", project_id: "p1", run_id: runId, seq: 2, at: f.clock.now(),
    usage: { input_tokens: 40, output_tokens: 20, cache_read_tokens: 5, cost_usd: 0.25 },
  };
  f.plane.runEvents(runId, [u1, u2]);
  endRun(f, runId);

  const run = f.db.prepare("SELECT input_tokens, output_tokens, cost_usd FROM runs WHERE id = ?").get(runId) as
    { input_tokens: number; output_tokens: number; cost_usd: number | null } | undefined;
  assert.equal(run?.input_tokens, 140);
  assert.equal(run?.output_tokens, 70);
  assert.equal(run?.cost_usd, 0.75);

  const fin = f.plane.getRunEvents(runId).find((e: RunEvent) => e.type === "run_finished");
  assert.ok(fin && fin.type === "run_finished");
  assert.ok(fin.usage);
  assert.equal(fin.usage.input_tokens, 140);
  assert.equal(fin.usage.output_tokens, 70);
  assert.equal(fin.usage.cache_read_tokens, 15);
  assert.equal(fin.usage.cost_usd, 0.75);
});

test("18: recover で ended_at IS NULL のランが閉じられ（exit_code NULL）、finish_status がなければ stalled と nudge になる", () => {
  const f = makePlane();
  const runId = startRun(f, "sess-1");
  // 再起動を模して、同じ DB で新しい ControlPlane を作る
  const exec2 = new FakeExecutor();
  const plane2 = new ControlPlane({ db: f.db, clock: f.clock, config: f.config, executor: exec2, bus: f.bus });
  plane2.recover();

  const run = f.db.prepare("SELECT ended_at, exit_code FROM runs WHERE id = ?").get(runId) as
    { ended_at: string | null; exit_code: number | null } | undefined;
  assert.ok(run && run.ended_at !== null);
  assert.equal(run.exit_code, null);
  assert.equal(stateOf(f), "stalled");
  assert.equal(exec2.commands.length, 1);
  const c = exec2.commands[0];
  assert.ok(c && c.type === "nudge");
});

test("19: 知らない runId の runStarted / runEvents / runExited は例外にならず、何も保存しない", () => {
  const f = makePlane();
  const unknown = "run_" + "X".repeat(26);
  assert.doesNotThrow(() => f.plane.runStarted(unknown, 42));
  assert.doesNotThrow(() => f.plane.runEvents(unknown, [sessionEvent("p1", unknown, "sess-x")]));
  assert.doesNotThrow(() => f.plane.runExited(unknown, 0, { kind: "ok" }));
  const n = f.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ?").get(unknown) as
    { n: number } | undefined;
  assert.equal(n?.n, 0);
  assert.equal(f.exec.commands.length, 0);
});

test("20: new で起動するとき未注入の伝言メモがあると prompt に「社長からの伝言：」が入り、メモが consumed になる", () => {
  const f = makePlane();
  f.plane.postMemo("p1", "期限を前倒しにする");
  f.plane.control("p1", "start");
  const cmd = lastCmdOf(f, "start_run");
  assert.ok(cmd.prompt.includes("社長からの伝言：期限を前倒しにする"));
  const m = f.db.prepare("SELECT consumed_run_id FROM memos WHERE project_id = 'p1'").get() as
    { consumed_run_id: string | null } | undefined;
  assert.equal(m?.consumed_run_id, cmd.runId);
  assert.equal(hasPendingMemos(f.db, "p1"), false);
});

test("21: getProject の last_run_id はランがなければなく、開始後はそのランの ID", () => {
  const f = makePlane();
  assert.equal(f.plane.getProject("p1").last_run_id, undefined);
  f.plane.control("p1", "start");
  const run = f.db.prepare("SELECT id FROM runs WHERE project_id = 'p1'").get() as { id: string };
  assert.equal(f.plane.getProject("p1").last_run_id, run.id);
});

// ---- T11: git.merge_approval が start_run の prompt に効く ----

test("T11-5: git.merge_approval: false の部の設定だと start_run の prompt に「取り込みの前に escalate」を含まない。既定の設定では含む", () => {
  const f = makePlane({
    projects: [ProjectConfig.parse({
      project: "p1",
      display_name: "一部",
      repo_path: "/tmp/ringi-test/p1",
      pm: { cli: "claude", model: "opus" },
      git: { base_branch: "main", pull_request: false, merge_approval: false },
      delegation: { default: "local-qwen" },
    })],
  });
  f.plane.control("p1", "start");
  const cmd = lastCmdOf(f, "start_run");
  assert.ok(!cmd.prompt.includes("取り込みの前に escalate"), `merge_approval: false の prompt に escalate 行がある: ${cmd.prompt}`);

  const g = makePlane();
  g.plane.control("p1", "start");
  const cmd2 = lastCmdOf(g, "start_run");
  assert.ok(cmd2.prompt.includes("取り込みの前に escalate"), `既定の設定の prompt に escalate 行がない: ${cmd2.prompt}`);
});

// ---- T12: createProject（部の新設） ----

const repos: string[] = [];

// テストファイルの終了時に一時リポジトリを全部消す
after(() => {
  for (const r of repos) rmSync(r, { recursive: true, force: true });
});

/** .git ディレクトリを作った一時ディレクトリを git リポジトリとして使う */
function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ringi-repo-"));
  repos.push(dir);
  mkdirSync(join(dir, ".git"));
  return dir;
}

/** helpers.ts の makePlane の p1 と同じ形で、project・display_name・repo_path だけ変えた部の設定 */
function projectCfg(id: string, displayName: string, repoPath: string): ProjectConfig {
  return ProjectConfig.parse({
    project: id,
    display_name: displayName,
    repo_path: repoPath,
    pm: { cli: "claude", model: "opus", allow_tools: [] },
    git: { base_branch: "main", pull_request: false, merge_approval: true },
    delegation: { default: "local-qwen", by_kind: {}, fallback: [] },
    kinds_override: {},
    stall_timeout_min: 30,
    milestones: [],
    work_items: [],
  });
}

test("T12-1: createProject で新しい部 p2（repo_path は一時リポジトリ）を作る。戻り値の project_id は p2、snapshot_id は空でない文字列。listProjects に p2 があり state は idle、display_name は設定どおり。tokens/p2.token と projects/p2.yaml ができる", () => {
  const f = makePlane();
  const res = f.plane.createProject(projectCfg("p2", "二部", makeGitRepo()));
  assert.equal(res.project_id, "p2");
  assert.equal(typeof res.snapshot_id, "string");
  assert.ok(res.snapshot_id.length > 0);

  const p2 = f.plane.listProjects().find((p) => p.id === "p2");
  assert.ok(p2);
  assert.equal(p2.state, "idle");
  assert.equal(p2.display_name, "二部");

  assert.ok(existsSync(join(f.home, "tokens", "p2.token")), "tokens/p2.token ができていない");
  assert.ok(existsSync(join(f.home, "projects", "p2.yaml")), "projects/p2.yaml ができていない");
});

test("T12-2: 既存の p1 を createProject すると conflict。p1 の display_name は変わらない", () => {
  const f = makePlane();
  assert.throws(
    () => f.plane.createProject(projectCfg("p1", "改名された部", makeGitRepo())),
    isPlaneError("conflict"),
  );
  assert.equal(f.plane.getConfig("p1").display_name, "一部");
});

test("T12-3: repo_path がほかの部と同じ（p1 の repo_path を一時リポジトリにした）と conflict。末尾に / を付けたパスでも conflict。listProjects に p2 がない", () => {
  const repo = makeGitRepo();
  const f = makePlane({ projects: [projectCfg("p1", "一部", repo)] });
  assert.throws(
    () => f.plane.createProject(projectCfg("p2", "二部", repo)),
    isPlaneError("conflict"),
  );
  assert.throws(
    () => f.plane.createProject(projectCfg("p2", "二部", `${repo}/`)),
    isPlaneError("conflict"),
  );
  assert.ok(!f.plane.listProjects().some((p) => p.id === "p2"));
});

test("T12-4: repo_path が存在しないパス、および .git のないディレクトリだと invalid。listProjects に p2 がなく、projects/p2.yaml もできない", () => {
  const f = makePlane();
  const parent = mkdtempSync(join(tmpdir(), "ringi-repo-"));
  repos.push(parent);
  const noGit = mkdtempSync(join(tmpdir(), "ringi-repo-"));
  repos.push(noGit);

  assert.throws(
    () => f.plane.createProject(projectCfg("p2", "二部", join(parent, "no-such-dir"))),
    isPlaneError("invalid"),
  );
  assert.throws(
    () => f.plane.createProject(projectCfg("p2", "二部", noGit)),
    isPlaneError("invalid"),
  );
  assert.ok(!f.plane.listProjects().some((p) => p.id === "p2"));
  assert.ok(!existsSync(join(f.home, "projects", "p2.yaml")), "失敗したのに projects/p2.yaml ができている");
});

test("T12-5: delegation.default が未知のワーカー ghost だと invalid。listProjects に p2 がない", () => {
  const f = makePlane();
  const cfg = ProjectConfig.parse({ ...projectCfg("p2", "二部", makeGitRepo()), delegation: { default: "ghost" } });
  assert.throws(() => f.plane.createProject(cfg), isPlaneError("invalid"));
  assert.ok(!f.plane.listProjects().some((p) => p.id === "p2"));
});
