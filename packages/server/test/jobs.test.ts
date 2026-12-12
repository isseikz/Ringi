// T5: control/jobs.ts（受付・振り分け・終了・再試行・緊急・付け替え）と指標、plane.ts のジョブ部分のテスト
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DomainEvent, JobStatus, RunEvent, Usage } from "@ringi/core";
import { estimateEtaS } from "../src/queue/order.ts";
import { avgDurationS, listJobs, metrics, queuePosition, workerCounts, workerEtaS } from "../src/control/jobs.ts";
import type { ExecutorCommand } from "../src/control/plane.ts";
import { PlaneError, ToolError } from "../src/control/errors.ts";
import { delegateInput, makeJobsPlane, startRunFor, START } from "./helpers.ts";
import type { PlaneFixture } from "./helpers.ts";

const isPlaneError = (code: string) => (err: unknown) => err instanceof PlaneError && err.code === code;
const isToolError = (code: string) => (err: unknown) => err instanceof ToolError && err.code === code;

type StartJobCmd = Extract<ExecutorCommand, { type: "start_job" }>;
type RunCmd = Extract<ExecutorCommand, { type: "start_run" | "resume_with_decision" | "nudge" }>;
type JobUpdated = Extract<DomainEvent, { type: "job_updated" }>;

function startJobCmds(f: PlaneFixture): StartJobCmd[] {
  return f.exec.commands.filter((c): c is StartJobCmd => c.type === "start_job");
}
function lastStartJob(f: PlaneFixture): StartJobCmd {
  const cs = startJobCmds(f);
  const c = cs[cs.length - 1];
  if (!c) throw new Error("start_job コマンドがありません");
  return c;
}
function runCmds(f: PlaneFixture): RunCmd[] {
  return f.exec.commands.filter(
    (c): c is RunCmd => c.type === "start_run" || c.type === "resume_with_decision" || c.type === "nudge",
  );
}

interface JobRow {
  id: string;
  project_id: string;
  run_id: string;
  kind: string;
  worker: string;
  resolved_by: string;
  fallback_reason: string | null;
  config_snapshot_id: number;
  status: JobStatus;
  attempt: number;
  enqueued_at: string;
  urgent_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  pid: number | null;
  failure: string | null;
  worktree_path: string | null;
  branch: string | null;
  input_json: string;
  result_json: string | null;
  passed: number | null;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
}
function jobRow(f: PlaneFixture, id: string): JobRow {
  const r = f.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  if (!r) throw new Error(`jobs 行がありません: ${id}`);
  return { ...r } as unknown as JobRow;
}

function busEvents(f: PlaneFixture): DomainEvent[] {
  return f.bus.since(0).map((e) => e.event);
}
function jobUpdated(f: PlaneFixture, jobId: string): JobUpdated[] {
  return busEvents(f).filter((e): e is JobUpdated => e.type === "job_updated" && e.job_id === jobId);
}
function stateOf(f: PlaneFixture, projectId: string): string {
  const r = f.db.prepare("SELECT state FROM projects WHERE id = ?").get(projectId) as
    | { state: string }
    | undefined;
  if (!r) throw new Error(`projects 行がありません: ${projectId}`);
  return r.state;
}
function usageEvent(projectId: string, jobId: string, seq: number, usage: Usage): RunEvent {
  return { type: "usage", project_id: projectId, job_id: jobId, seq, at: new Date().toISOString(), usage };
}

test("1: delegate は実行中ランがないと no_active_run。未知の種類は unknown_kind、requires の欠落は missing_required（detail に kind と missing）", () => {
  const f = makeJobsPlane();
  assert.throws(() => f.plane.delegate("p1", delegateInput()), isToolError("no_active_run"));

  startRunFor(f, "p1");
  assert.throws(() => f.plane.delegate("p1", delegateInput({ kind: "nope" })), isToolError("unknown_kind"));
  try {
    f.plane.delegate("p1", delegateInput({ kind: "review" })); // review は target_branch が必須
    assert.fail("missing_required で例外が出るはず");
  } catch (err) {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "missing_required");
    assert.deepEqual(err.detail, { kind: "review", missing: ["target_branch"] });
  }
  const n = (f.db.prepare("SELECT count(*) AS n FROM jobs").get() as { n: number }).n;
  assert.equal(n, 0);
});

test("2: delegate は jobs に queued の行を作る（run_id・config_snapshot_id 付き）。すぐ振り分けられて start_job（permissions・prompt に task）、ジョブは running", () => {
  const f = makeJobsPlane();
  const runId = startRunFor(f, "p1");
  const input = delegateInput({ task: "再試行機能を追加する" });
  const out = f.plane.delegate("p1", input);
  assert.match(out.job_id, /^job_/);
  assert.equal(out.resolved_worker, "w1");
  assert.equal(out.resolved_by, "default");
  assert.equal(out.queue_position, 0);
  assert.equal(out.eta_s, estimateEtaS(0, 1, 300, 0));

  const cmd = lastStartJob(f);
  assert.equal(cmd.projectId, "p1");
  assert.equal(cmd.jobId, out.job_id);
  assert.equal(cmd.attempt, 1);
  assert.equal(cmd.worker, "w1");
  assert.equal(cmd.kind, "other");
  assert.equal(cmd.permissions, "read_only");
  assert.deepEqual(cmd.input, input);
  assert.ok(cmd.prompt.includes("再試行機能を追加する"));

  const j = jobRow(f, out.job_id);
  assert.equal(j.status, "running");
  assert.equal(j.project_id, "p1");
  assert.equal(j.run_id, runId);
  assert.ok(j.config_snapshot_id > 0);
  assert.equal(j.attempt, 1);
  assert.equal(j.enqueued_at, START);
  assert.equal(j.started_at, START);
  assert.deepEqual(JSON.parse(j.input_json), input);
  assert.equal(queuePosition(f.db, out.job_id), undefined); // queued でなければ undefined

  const evs = jobUpdated(f, out.job_id);
  assert.deepEqual(evs.map((e) => e.status), ["queued", "running"]);
  assert.equal(evs[0]?.queue_position, 0);
});

test("3: w1（max_parallel 1）に3件 delegate すると1件だけ running、残り2件の queue_position は 0 と 1、2件目の応答の eta_s は estimateEtaS の値", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  // 同じミリ秒の受付は ID（ULID の乱数部）で並ぶので、順序を確かめるため時刻をずらす
  const o1 = f.plane.delegate("p1", delegateInput());
  f.clock.advance(1);
  const o2 = f.plane.delegate("p1", delegateInput());
  f.clock.advance(1);
  const o3 = f.plane.delegate("p1", delegateInput());
  assert.equal(jobRow(f, o1.job_id).status, "running");
  assert.equal(jobRow(f, o2.job_id).status, "queued");
  assert.equal(jobRow(f, o3.job_id).status, "queued");
  assert.equal(startJobCmds(f).length, 1);
  assert.equal(o2.queue_position, 0);
  assert.equal(o3.queue_position, 1);
  assert.equal(o2.eta_s, estimateEtaS(0, 1, avgDurationS(f.db, "w1"), 1));

  const q = listJobs(f.db, { status: "queued" });
  assert.deepEqual(q.map((j) => j.id), [o2.job_id, o3.job_id]);
  assert.deepEqual(q.map((j) => j.queue_position), [0, 1]);
  assert.deepEqual(q.map((j) => j.urgent), [false, false]);
  assert.deepEqual(workerCounts(f.db, "w1"), { queued: 2, running: 1 });
});

test("4: 部をまたいだ先着順：p1 と p2 が交互に delegate したとき、enqueued_at 順に起動される", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  startRunFor(f, "p2");
  const a = f.plane.delegate("p1", delegateInput()).job_id;
  f.clock.advance(1000);
  const b = f.plane.delegate("p2", delegateInput()).job_id;
  f.clock.advance(1000);
  const c = f.plane.delegate("p1", delegateInput()).job_id;
  assert.equal(jobRow(f, a).status, "running");
  assert.equal(jobRow(f, b).status, "queued");
  assert.equal(jobRow(f, c).status, "queued");

  f.plane.jobFinished(a, { ok: true, summary: "完了" });
  assert.equal(lastStartJob(f).jobId, b); // b の方が enqueued_at が古い
  assert.equal(jobRow(f, b).status, "running");
  assert.equal(jobRow(f, c).status, "queued");
});

test("5: jobFinished(ok) → done、passed 1、result_json。続けて次の queued が起動する。bus に job_updated", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  const j2 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobStarted(j1, 4321, "/tmp/wt-j1", "ringi/j1");
  f.plane.jobFinished(j1, {
    ok: true, summary: "実装した", branch: "ringi/j1", diffStat: "2 files changed",
    testResult: { passed: true, output_tail: "OK" },
  });

  const j = jobRow(f, j1);
  assert.equal(j.status, "done");
  assert.equal(j.passed, 1);
  assert.equal(j.finished_at, START);
  assert.deepEqual(JSON.parse(j.result_json ?? "null"), {
    summary: "実装した", branch: "ringi/j1", diffStat: "2 files changed",
    testResult: { passed: true, output_tail: "OK" },
  });

  assert.equal(lastStartJob(f).jobId, j2);
  assert.equal(jobRow(f, j2).status, "running");
  const evs = jobUpdated(f, j1);
  assert.equal(evs[evs.length - 1]?.status, "done");
  const res = busEvents(f).filter((e) => e.type === "resource" && e.worker === "w1");
  assert.ok(res.length > 0);
});

test("6: jobFinished(ok=false) の1回目は queued に戻り attempt 2、started_at・pid・worktree_path・branch・failure を消す。enqueued_at は元のままなので後から来たジョブより先に起動される", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobStarted(j1, 111, "/tmp/wt", "ringi/j1");
  f.clock.advance(5000);
  const j2 = f.plane.delegate("p1", delegateInput()).job_id;
  const enqueuedBefore = jobRow(f, j1).enqueued_at;

  f.plane.jobFinished(j1, { ok: false, failure: "exit", message: "終了コード1" });
  const j = jobRow(f, j1);
  // queued に戻った直後に w1 の空きへ再び振り分けられるので running（started_at は再起動の時刻）
  assert.equal(j.status, "running");
  assert.equal(j.attempt, 2);
  assert.equal(j.enqueued_at, enqueuedBefore);
  assert.equal(j.started_at, f.clock.now());
  assert.equal(j.pid, null);
  assert.equal(j.worktree_path, null);
  assert.equal(j.branch, null);
  assert.equal(j.failure, null);

  assert.equal(lastStartJob(f).jobId, j1); // §2-23：最初の受付時刻のまま再試行が先
  assert.equal(lastStartJob(f).attempt, 2);
  assert.equal(jobRow(f, j2).status, "queued");
});

test("7: 2回目の失敗は failed、passed 0、failure 記録。通知 failed（title は <部名>の業務指示が失敗しました、body は <kind>：<failure> — <message>、job_id 付き、blocking false）", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobFinished(j1, { ok: false, failure: "exit", message: "終了コード1" }); // 再試行で running に戻る
  f.plane.jobFinished(j1, { ok: false, failure: "exit", message: "終了コード1" });

  const j = jobRow(f, j1);
  assert.equal(j.status, "failed");
  assert.equal(j.passed, 0);
  assert.equal(j.failure, "exit");
  assert.equal(j.attempt, 2);
  assert.equal(j.finished_at, START);

  const n = f.db.prepare(
    "SELECT category, blocking, project_id, job_id, title, body FROM notifications WHERE job_id = ?",
  ).get(j1) as object | undefined;
  assert.ok(n);
  assert.deepEqual({ ...n }, {
    category: "failed",
    blocking: 0,
    project_id: "p1",
    job_id: j1,
    title: "一部の業務指示が失敗しました",
    body: "other：exit — 終了コード1",
  });
});

test("8: 取り消し済み（cancelled）のジョブへの jobFinished は何もしない（状態も result_json もコマンドも bus も変わらない）", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.db.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(START, j1);
  const nCmd = startJobCmds(f).length;

  f.plane.jobFinished(j1, { ok: true, summary: "x" });
  const j = jobRow(f, j1);
  assert.equal(j.status, "cancelled");
  assert.equal(j.passed, null);
  assert.equal(j.result_json, null);
  assert.equal(startJobCmds(f).length, nCmd);
  assert.equal(jobUpdated(f, j1).filter((e) => e.status === "done").length, 0);
});

test("9: job_settled：PM のランが finish_run(continue) で終わってもジョブ待ちで running のまま（起動コマンドなし）。ジョブが done になると resume_with_decision が出る", () => {
  const f = makeJobsPlane();
  const runId = startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;

  f.db.prepare("UPDATE runs SET finish_status = 'continue', finish_summary = '作業中' WHERE id = ?").run(runId);
  f.plane.runExited(runId, 0, { kind: "ok" });
  assert.equal(stateOf(f, "p1"), "running"); // waiting_jobs で状態は変わらない
  assert.equal(runCmds(f).length, 1);        // 新しいランの起動なし

  f.plane.jobFinished(j1, { ok: true, summary: "完了" });
  const resumes = runCmds(f).filter((c) => c.type === "resume_with_decision");
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0]?.sessionId, "sess-1");
});

test("10: ラン実行中にジョブが done になっても新しいランは起動しない（job_settled は ignored）", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobFinished(j1, { ok: true, summary: "完了" });
  assert.equal(jobRow(f, j1).status, "done");
  assert.equal(runCmds(f).length, 1); // start_run のまま
  assert.equal(stateOf(f, "p1"), "running");
});

test("11: fallback：w1 の待ち見込みが 600 秒を超えると w2 に回り resolved_by fallback と fallback_reason が入る", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  for (let i = 0; i < 3; i++) f.plane.delegate("p1", delegateInput()); // w1: running 1・queued 2
  assert.ok(workerEtaS(f.db, f.config, "w1") > 600);

  const out = f.plane.delegate("p1", delegateInput());
  assert.equal(out.resolved_worker, "w2");
  assert.equal(out.resolved_by, "fallback");
  assert.ok(out.fallback_reason);
  assert.ok(out.fallback_reason.includes("w1"));
  assert.equal(out.eta_s, estimateEtaS(0, 2, 300, 0));

  const j = jobRow(f, out.job_id);
  assert.equal(j.worker, "w2");
  assert.equal(j.resolved_by, "fallback");
  assert.equal(j.fallback_reason, out.fallback_reason);
  assert.equal(j.status, "running"); // w2 は空いているのですぐ起動
});

test("12: markUrgent：queued の中で先頭になり、空きが出たとき先に起動される。running のジョブは conflict、存在しない ID は not_found", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.clock.advance(1000);
  const j2 = f.plane.delegate("p1", delegateInput()).job_id;
  f.clock.advance(1000);
  const j3 = f.plane.delegate("p1", delegateInput()).job_id;

  f.plane.markUrgent(j3);
  assert.notEqual(jobRow(f, j3).urgent_at, null);
  assert.throws(() => f.plane.markUrgent(j1), isPlaneError("conflict"));
  assert.throws(() => f.plane.markUrgent(`job_${"0".repeat(26)}`), isPlaneError("not_found"));

  const q = f.plane.listJobs({ status: "queued" });
  assert.deepEqual(q.map((j) => j.id), [j3, j2]); // 緊急が先頭
  assert.deepEqual(q.map((j) => j.urgent), [true, false]);

  f.plane.jobFinished(j1, { ok: true, summary: "完了" });
  assert.equal(lastStartJob(f).jobId, j3); // 空きには緊急が先
  assert.equal(jobRow(f, j2).status, "queued");
});

test("13: reassignJob：worker が変わり resolved_by manual、fallback_reason は NULL。w2 に空があればすぐ起動。設定にないワーカーは invalid、running は conflict", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id; // w1 で running
  const j2 = f.plane.delegate("p1", delegateInput()).job_id; // w1 で queued

  f.plane.reassignJob(j2, "w2");
  const j = jobRow(f, j2);
  assert.equal(j.worker, "w2");
  assert.equal(j.resolved_by, "manual");
  assert.equal(j.fallback_reason, null);
  assert.equal(j.status, "running"); // w2（max_parallel 2）は空いている
  const cmd = lastStartJob(f);
  assert.equal(cmd.jobId, j2);
  assert.equal(cmd.worker, "w2");

  assert.throws(() => f.plane.reassignJob(j1, "w2"), isPlaneError("conflict")); // running は付け替え不可
  const j3 = f.plane.delegate("p1", delegateInput()).job_id; // w1 で queued
  assert.throws(() => f.plane.reassignJob(j3, "nope"), isPlaneError("invalid"));
});

test("14: getDelegation：自部のジョブだけ渡された順に返す。他部の ID と存在しない ID は省く。failed で summary がなければ 失敗（<failure>）：<message>", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  startRunFor(f, "p2");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobFinished(j1, { ok: false, failure: "exit", message: "終了コード1" });
  f.plane.jobFinished(j1, { ok: false, failure: "exit", message: "終了コード1" }); // → failed
  const j2 = f.plane.delegate("p2", delegateInput()).job_id; // 他部のジョブ
  f.plane.jobFinished(j2, { ok: true, summary: "他部の完了" }); // w1 を空ける
  const j3 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobFinished(j3, { ok: true, summary: "レビュー済み", branch: "ringi/j3" });

  const got = f.plane.getDelegation("p1", [j1, j2, `job_${"0".repeat(26)}`, j3]);
  assert.deepEqual(got.map((g) => g.job_id), [j1, j3]); // 渡された順、他部と存在しない ID は省く
  assert.equal(got[0]?.status, "failed");
  assert.equal(got[0]?.worker, "w1");
  assert.equal(got[0]?.attempt, 2);
  assert.equal(got[0]?.summary, "失敗（exit）：終了コード1");
  assert.equal(got[1]?.status, "done");
  assert.equal(got[1]?.attempt, 1);
  assert.equal(got[1]?.summary, "レビュー済み");
  assert.equal(got[1]?.branch, "ringi/j3");
});

test("15: listWorkers：設定のワーカーを ID 昇順で queued・running・eta_s を返す", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  for (let i = 0; i < 3; i++) f.plane.delegate("p1", delegateInput()); // w1: running 1・queued 2
  const review = f.plane.delegate("p1", delegateInput({ kind: "review", target_branch: "main" })).job_id; // by_kind で w2

  const ws = f.plane.listWorkers();
  assert.deepEqual(ws.map((w) => ({
    id: w.id, max_parallel: w.max_parallel, queued: w.queued, running: w.running, eta_s: w.eta_s,
  })), [
    { id: "w1", max_parallel: 1, queued: 2, running: 1, eta_s: estimateEtaS(2, 1, 300, 1) },
    { id: "w2", max_parallel: 2, queued: 0, running: 1, eta_s: estimateEtaS(0, 2, 300, 1) },
  ]);
  assert.equal(ws[0]?.runner, "opencode");
  assert.equal(ws[0]?.billing, "internal");
  assert.equal(ws[1]?.model, "model-b");
  assert.equal(jobRow(f, review).status, "running");
});

test("16: avgDurationS：実績なしで 300。実績（done / failed の finished_at - started_at）があればその平均", () => {
  const f = makeJobsPlane();
  assert.equal(avgDurationS(f.db, "w1"), 300);
  assert.equal(avgDurationS(f.db, "w2"), 300);

  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.clock.advance(100_000);
  f.plane.jobFinished(j1, { ok: true, summary: "完了" }); // done: 所要 100 秒

  const j2 = f.plane.delegate("p1", delegateInput()).job_id;
  f.clock.advance(300_000);
  f.plane.jobFinished(j2, { ok: false, failure: "exit" }); // 再試行で即再起動（started_at = +400 秒）
  f.clock.advance(200_000);
  f.plane.jobFinished(j2, { ok: false, failure: "exit" }); // failed: 所要 200 秒

  assert.equal(avgDurationS(f.db, "w1"), 150); // (100 + 200) / 2
  assert.equal(avgDurationS(f.db, "w2"), 300);
});

test("17: metrics：kind_worker は done / failed を (project_id, kind, worker) で集計（件数・pass_rate・avg_wait_s・cost_usd、NULL は 0）。daily は daily_metrics ビュー（決裁件数）", () => {
  const f = makeJobsPlane();
  const runId = startRunFor(f, "p1");
  const snap = (f.db.prepare("SELECT config_snapshot_id AS s FROM projects WHERE id = 'p1'").get() as
    { s: number }).s;
  const t0 = Date.parse(START);
  const iso = (ms: number) => new Date(t0 + ms).toISOString();
  const ins = f.db.prepare(
    "INSERT INTO jobs (id, project_id, run_id, kind, worker, resolved_by, config_snapshot_id," +
      " status, attempt, enqueued_at, started_at, finished_at, input_json, passed, cost_usd)" +
      " VALUES (?, ?, ?, ?, ?, 'default', ?, ?, 1, ?, ?, ?, '{}', ?, ?)",
  );
  ins.run(`job_${"1".repeat(26)}`, "p1", runId, "other", "w1", snap, "done",
    iso(0), iso(60_000), iso(200_000), 1, 0.5);
  ins.run(`job_${"2".repeat(26)}`, "p1", runId, "other", "w1", snap, "failed",
    iso(1_000), iso(121_000), iso(300_000), 0, null);
  ins.run(`job_${"3".repeat(26)}`, "p1", runId, "review", "w2", snap, "done",
    iso(2_000), iso(32_000), iso(100_000), 1, 0.2);

  f.db.prepare(
    "INSERT INTO tickets (id, seq, project_id, run_id, status, blocking, impact, reversible, confidence, created_at, body_json)" +
      " VALUES ('T-0001', 1, 'p1', ?, 'decided', 'all', 'project', 1, 'high', ?, '{}')",
  ).run(runId, iso(0));
  f.db.prepare(
    "INSERT INTO decisions (ticket_id, project_id, verdict, option_id, decided_at) VALUES ('T-0001', 'p1', 'approve', 'A', ?)",
  ).run(iso(3_600_000));

  const m = metrics(f.db);
  assert.deepEqual(m.kind_worker, [
    { project_id: "p1", kind: "other", worker: "w1", jobs: 2, pass_rate: 0.5, avg_wait_s: 90, cost_usd: 0.5 },
    { project_id: "p1", kind: "review", worker: "w2", jobs: 1, pass_rate: 1, avg_wait_s: 30, cost_usd: 0.2 },
  ]);
  assert.deepEqual(m.daily, [{ date: "2026-10-18", decisions: 1, active_projects: 1 }]);
});

test("18: recover：running のジョブは queued に戻り（started_at・pid・worktree_path・branch を消す、attempt はそのまま）、振り分けで再び start_job が出る", () => {
  const f = makeJobsPlane();
  const runId = startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobStarted(j1, 555, "/tmp/wt", "ringi/j1");

  f.plane.recover();
  const j = jobRow(f, j1);
  assert.equal(j.attempt, 1);
  assert.equal(j.pid, null);
  assert.equal(j.worktree_path, null);
  assert.equal(j.branch, null);
  assert.equal(j.status, "running"); // 振り分けで再び起動
  assert.equal(startJobCmds(f).filter((c) => c.jobId === j1).length, 2);

  const ended = (f.db.prepare("SELECT ended_at AS e FROM runs WHERE id = ?").get(runId) as { e: string | null }).e;
  assert.notEqual(ended, null); // ランも閉じられている
});

test("19: jobEvents で保存した usage が jobFinished でジョブの input_tokens / output_tokens / cost_usd に合計される", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobEvents(j1, [
    usageEvent("p1", j1, 0, { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cost_usd: 0.1 }),
    usageEvent("p1", j1, 1, { input_tokens: 2, output_tokens: 3, cache_read_tokens: 0 }),
  ]);
  const evRows = f.db.prepare("SELECT count(*) AS n FROM events WHERE job_id = ?").get(j1) as { n: number };
  assert.equal(evRows.n, 2);
  const runEvents = busEvents(f).filter((e) => e.type === "run_event" && e.event.job_id === j1);
  assert.equal(runEvents.length, 2);

  f.plane.jobFinished(j1, { ok: true, summary: "完了" });
  const j = jobRow(f, j1);
  assert.equal(j.status, "done");
  assert.equal(j.input_tokens, 12);
  assert.equal(j.output_tokens, 8);
  assert.equal(j.cost_usd, 0.1); // cost_usd を持つのは1件だけ
});

// ---- T17: 失敗した試行の記録（previous_attempts・failure・message・stderr_tail） ----

// T17 ケース5
test("T17-5: 1回目 test_failed（summary S1・testResult T1）→ 2回目 crash（message M2・stderrTail E2）で failed。getDelegation は failure crash・message M2・stderr_tail E2・previous_attempts に1回目の試行", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");
  const j1 = f.plane.delegate("p1", delegateInput()).job_id;

  f.plane.jobFinished(j1, {
    ok: false, failure: "test_failed", summary: "S1",
    testResult: { passed: false, output_tail: "T1" },
  }); // 再試行で running に戻る
  f.plane.jobFinished(j1, { ok: false, failure: "crash", message: "M2", stderrTail: "E2" }); // → failed

  const got = f.plane.getDelegation("p1", [j1]);
  assert.equal(got.length, 1);
  const g = got[0];
  assert.ok(g);
  assert.equal(g.status, "failed");
  assert.equal(g.failure, "crash");
  assert.equal(g.message, "M2");
  assert.equal(g.stderr_tail, "E2");
  assert.deepEqual(g.previous_attempts, [
    { attempt: 1, failure: "test_failed", summary: "S1", test_result: { passed: false, output_tail: "T1" } },
  ]);
  assert.equal(g.summary, "失敗（crash）：M2"); // failed で summary がないときの既定の出し方は今のまま
});

// T17 ケース6
test("T17-6: 1回目失敗・2回目 ok → done で previous_attempts の長さは1。1回目で ok なら previous_attempts を返さない", () => {
  const f = makeJobsPlane();
  startRunFor(f, "p1");

  const j1 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobFinished(j1, { ok: false, failure: "exit", message: "M1" }); // 再試行で running に戻る
  f.plane.jobFinished(j1, { ok: true, summary: "完了" });
  const g1 = f.plane.getDelegation("p1", [j1])[0];
  assert.ok(g1);
  assert.equal(g1.status, "done");
  assert.equal(g1.summary, "完了");
  assert.equal(g1.previous_attempts?.length, 1, `previous_attempts の長さが1でない: ${JSON.stringify(g1.previous_attempts)}`);
  assert.deepEqual(g1.previous_attempts?.[0], { attempt: 1, failure: "exit", message: "M1" });

  const j2 = f.plane.delegate("p1", delegateInput()).job_id;
  f.plane.jobFinished(j2, { ok: true, summary: "一回で完了" });
  const g2 = f.plane.getDelegation("p1", [j2])[0];
  assert.ok(g2);
  assert.equal(g2.status, "done");
  assert.equal("previous_attempts" in g2, false, "1回目 ok のジョブに previous_attempts が返っている");
});
