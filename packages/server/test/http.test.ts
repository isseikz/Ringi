// T7: http/app.ts（REST＋SSE、createApp）と plane.ts に足す設定・購読メソッドのテスト
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import {
  EscalateInput, Job as JobSchema, Metrics as MetricsSchema, Notification as NotificationSchema,
  ProjectConfig, ProjectSummary, RepoCandidate, RunEvent as RunEventSchema, Ticket as TicketSchema,
  WorkerStatus as WorkerStatusSchema, WorkersFile,
} from "@ringi/core";
import type { DomainEvent, RunEvent } from "@ringi/core";
import type { ExecutorCommand } from "../src/control/plane.ts";
import { readToken } from "../src/control/projects.ts";
import { createApp } from "../src/http/app.ts";
import { delegateInput, makeJobsPlane, makePlane, startRunFor } from "./helpers.ts";
import type { PlaneFixture } from "./helpers.ts";

// escalate の妥当な入力（plane.test.ts の baseEscalate と同じ形）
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

/** JSON を送るリクエスト（body を渡さないと本文なし） */
async function req(
  app: Hono, method: string, path: string, body?: unknown, headers?: Record<string, string>,
): Promise<Response> {
  const init: RequestInit = { method, headers: { "Content-Type": "application/json", ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return app.request(path, init);
}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function jsonBody(app: Hono, path: string): Promise<unknown> {
  const res = await app.request(path);
  assert.equal(res.status, 200);
  return res.json();
}

/** status と本文 { error, message } を確かめて本文を返す */
async function expectError(res: Response, status: number, code: string): Promise<Record<string, unknown>> {
  assert.equal(res.status, status);
  const j = await jsonOf(res);
  assert.equal(j["error"], code);
  assert.equal(typeof j["message"], "string");
  return j;
}

/** 200 と本文 { ok: true } を確かめる */
async function expectOk(res: Response): Promise<void> {
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
}

/** ランを起動して get_precedents を呼ぶ（escalate の前提チェックを通す） */
function prepareEscalation(f: PlaneFixture): void {
  startRunFor(f, "p1");
  f.plane.getPrecedents("p1", { topic: "決済", tags: [], limit: 5 });
}

/** 実行中ランに対して稟議を1件起案する（prepareEscalation 後に呼ぶ） */
function escalateNow(f: PlaneFixture, over: object = {}): string {
  return f.plane.escalate("p1", EscalateInput.parse({ ...baseEscalate, ...over })).ticket_id;
}

/** SSE の本文をマーカーを含むまで読み、取り消して読んだ分を返す */
async function readSseUntil(res: Response, marker: string): Promise<string> {
  const body = res.body;
  if (!body) assert.fail("SSE の body がありません");
  const reader = body.getReader();
  const dec = new TextDecoder();
  let text = "";
  while (!text.includes(marker)) {
    const r = await reader.read();
    if (r.done) break;
    text += dec.decode(r.value, { stream: true });
  }
  await reader.cancel();
  return text;
}

test("1: GET /api/projects は p1 の ProjectSummary の配列（ProjectSummary.parse を通る）", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const arr = (await jsonBody(app, "/api/projects")) as unknown[];
  assert.equal(arr.length, 1);
  const p = ProjectSummary.parse(arr[0]);
  assert.equal(p.id, "p1");
  assert.equal(p.display_name, "一部");
  assert.equal(p.state, "idle");
});

test("2: GET /api/projects/nope は 404 で本文 { error: 'not_found', message }", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  await expectError(await app.request("/api/projects/nope"), 404, "not_found");
});

test("3: POST /api/projects/p1/control { action: 'start' } は 200 { ok: true } で FakeExecutor に start_run が出る。{ action: 'jump' } は 400 invalid（issues 空でない）", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  await expectOk(await req(app, "POST", "/api/projects/p1/control", { action: "start" }));
  type StartRun = Extract<ExecutorCommand, { type: "start_run" }>;
  const starts = f.exec.commands.filter((c): c is StartRun => c.type === "start_run" && c.projectId === "p1");
  assert.equal(starts.length, 1);

  const j = await expectError(await req(app, "POST", "/api/projects/p1/control", { action: "jump" }), 400, "invalid");
  assert.ok(Array.isArray(j["issues"]) && j["issues"].length > 0);
});

test("4: POST /api/projects/p1/memos は memo_id を返す。text が空は 400 invalid", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const res = await req(app, "POST", "/api/projects/p1/memos", { text: "レビューを先にやること" });
  assert.equal(res.status, 200);
  const memoId = (await jsonOf(res))["memo_id"];
  assert.equal(typeof memoId, "string");
  assert.notEqual(memoId, "");

  await expectError(await req(app, "POST", "/api/projects/p1/memos", { text: "" }), 400, "invalid");
});

test("5: GET / PUT /api/projects/p1/config：by_kind を変えると snapshot_id が変わり GET に反映される。未知のワーカーは 400。パスの id と cfg.project が違うのは 400", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const got = ProjectConfig.parse(await jsonBody(app, "/api/projects/p1/config"));
  assert.equal(got.project, "p1");

  const put1 = await req(app, "PUT", "/api/projects/p1/config", {
    ...got, delegation: { ...got.delegation, by_kind: { review: "haiku" } },
  });
  assert.equal(put1.status, 200);
  const s1 = String((await jsonOf(put1))["snapshot_id"]);
  assert.ok(s1.length > 0);

  const got2 = ProjectConfig.parse(await jsonBody(app, "/api/projects/p1/config"));
  assert.equal(got2.delegation.by_kind["review"], "haiku");

  const put2 = await req(app, "PUT", "/api/projects/p1/config", {
    ...got, delegation: { ...got.delegation, by_kind: { review: "gemini-flash" } },
  });
  assert.equal(put2.status, 200);
  const s2 = String((await jsonOf(put2))["snapshot_id"]);
  assert.notEqual(s1, s2);

  await expectError(
    await req(app, "PUT", "/api/projects/p1/config", { ...got, delegation: { ...got.delegation, default: "ghost" } }),
    400, "invalid",
  );
  await expectError(await req(app, "PUT", "/api/projects/p1/config", { ...got, project: "p9" }), 400, "invalid");
});

test("6: GET / PUT /api/workers/config：使用中（p1 の default）のワーカーを消すと 400。新しいワーカーを足すと GET /api/workers に出る", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const wf = WorkersFile.parse(await jsonBody(app, "/api/workers/config"));
  assert.ok("local-qwen" in wf.workers);

  const { "local-qwen": _drop, ...without } = wf.workers;
  await expectError(await req(app, "PUT", "/api/workers/config", { workers: without }), 400, "invalid");

  const added = {
    workers: { ...wf.workers, "w-new": { runner: "opencode", model: "model-new", max_parallel: 1, billing: "internal" as const } },
  };
  await expectOk(await req(app, "PUT", "/api/workers/config", added));

  const arr = (await jsonBody(app, "/api/workers")) as unknown[];
  const ids = arr.map((w) => WorkerStatusSchema.parse(w).id);
  assert.ok(ids.includes("w-new"));
});

test("7: 稟議：GET /api/tickets（status で絞る）、GET /api/tickets/:id、POST decision（approve）は 200、2回目は 409、DELETE decision は 200 で pending に戻る、存在しない ID は 404", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  prepareEscalation(f);
  const tid = escalateNow(f);
  assert.equal(tid, "T-0001");

  const pend = (await jsonBody(app, "/api/tickets?status=pending")) as unknown[];
  assert.equal(pend.length, 1);
  assert.equal(TicketSchema.parse(pend[0]).meta.id, "T-0001");
  const decided = (await jsonBody(app, "/api/tickets?status=decided")) as unknown[];
  assert.deepEqual(decided, []);

  const one = TicketSchema.parse(await jsonBody(app, `/api/tickets/${tid}`));
  assert.equal(one.meta.status, "pending");

  const decision = { verdict: "approve", option_id: "A" };
  await expectOk(await req(app, "POST", `/api/tickets/${tid}/decision`, decision));
  await expectError(await req(app, "POST", `/api/tickets/${tid}/decision`, decision), 409, "conflict");

  await expectOk(await req(app, "DELETE", `/api/tickets/${tid}/decision`));
  const back = TicketSchema.parse(await jsonBody(app, `/api/tickets/${tid}`));
  assert.equal(back.meta.status, "pending");

  await expectError(await app.request("/api/tickets/T-9999"), 404, "not_found");
});

test("8: POST /api/tickets/bulk-approve は reversible かつ confidence=high のだけ approved、残りは rejected（存在しない ID も rejected）", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  prepareEscalation(f);
  const t1 = escalateNow(f);
  const t2 = escalateNow(f, {
    recommendation: { option_id: "A", rationale: "成功率の改善が見込める", confidence: "low" },
  });

  const res = await req(app, "POST", "/api/tickets/bulk-approve", { ticket_ids: [t1, t2, "T-9999"] });
  assert.equal(res.status, 200);
  const j = await jsonOf(res);
  assert.deepEqual(j["approved"], [t1]);
  assert.deepEqual(j["rejected"], [t2, "T-9999"]);
});

test("9: GET /api/jobs?status=queued は待ちの1件だけ。POST /api/jobs/:id/urgent と POST /api/jobs/:id/reassign（body.worker）は 200 { ok: true }", async () => {
  const f = makeJobsPlane();
  const app = createApp(f.plane, f.bus);
  startRunFor(f, "p1");
  const o1 = f.plane.delegate("p1", delegateInput()); // w1（max_parallel 1）で即 running
  const o2 = f.plane.delegate("p1", delegateInput()); // 2件目は queued

  const queued = (await jsonBody(app, "/api/jobs?status=queued")) as unknown[];
  assert.equal(queued.length, 1);
  const q = JobSchema.parse(queued[0]);
  assert.equal(q.id, o2.job_id);
  assert.equal(q.status, "queued");

  await expectOk(await req(app, "POST", `/api/jobs/${o2.job_id}/urgent`));
  await expectOk(await req(app, "POST", `/api/jobs/${o2.job_id}/reassign`, { worker: "w2" }));

  const all = (await jsonBody(app, "/api/jobs")) as unknown[];
  assert.equal(all.length, 2);
  for (const j of all) JobSchema.parse(j);
});

test("10: GET /api/runs/:id/events?after_seq=0 は seq が 0 を超える分だけ（RunEvent スキーマを通る）。after_seq なしは全件", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const runId = startRunFor(f, "p1"); // run_started（seq 0）が1件入っている
  const ev: RunEvent = {
    type: "assistant_text", project_id: "p1", run_id: runId, seq: 1,
    at: new Date().toISOString(), text: "実装を検討中", truncated: false,
  };
  f.plane.runEvents(runId, [ev]);

  const arr = (await jsonBody(app, `/api/runs/${runId}/events?after_seq=0`)) as unknown[];
  assert.equal(arr.length, 1);
  assert.equal(RunEventSchema.parse(arr[0]).type, "assistant_text");

  const all = (await jsonBody(app, `/api/runs/${runId}/events`)) as unknown[];
  assert.equal(all.length, 2);
});

test("11: GET /api/metrics と GET /api/notifications が各スキーマを通る（稟議起案で new_decision の通知が残る）", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  prepareEscalation(f);
  escalateNow(f);

  const m = MetricsSchema.parse(await jsonBody(app, "/api/metrics"));
  assert.ok(Array.isArray(m.daily));
  assert.ok(Array.isArray(m.kind_worker));

  const ns = (await jsonBody(app, "/api/notifications")) as unknown[];
  assert.ok(ns.length >= 1);
  const cats = ns.map((n) => NotificationSchema.parse(n).category);
  assert.ok(cats.includes("new_decision"));
});

test("12: POST /api/push/subscriptions：同じ endpoint を2回送ると同じ subscription_id が返り keys_json が更新される。endpoint が URL でないのは 400", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const endpoint = "https://push.example.com/endpoints/abc123";
  const r1 = await req(app, "POST", "/api/push/subscriptions", {
    transport: "webpush", endpoint, keys: { p256dh: "key-1", auth: "auth-1" },
  });
  assert.equal(r1.status, 200);
  const id1 = String((await jsonOf(r1))["subscription_id"]);
  assert.match(id1, /^sub_[0-9A-HJKMNP-TV-Z]{26}$/);

  const r2 = await req(app, "POST", "/api/push/subscriptions", {
    transport: "webpush", endpoint, keys: { p256dh: "key-2", auth: "auth-2" },
  });
  assert.equal(r2.status, 200);
  assert.equal(String((await jsonOf(r2))["subscription_id"]), id1);

  const row = f.db.prepare("SELECT keys_json FROM push_subscriptions WHERE endpoint = ?").get(endpoint) as
    | { keys_json: string | null }
    | undefined;
  assert.ok(row);
  assert.ok(row.keys_json !== null && row.keys_json.includes("key-2"));

  await expectError(
    await req(app, "POST", "/api/push/subscriptions", {
      transport: "webpush", endpoint: "not a url", keys: { p256dh: "k", auth: "a" },
    }),
    400, "invalid",
  );
});

test("13: 壊れた JSON の body は 400 で本文 { error: 'invalid', issues: [] }", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const res = await app.request("/api/projects/p1/control", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{ 壊れた JSON",
  });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "invalid", issues: [] });
});

test("14: SSE：bus に2件 publish してから Last-Event-ID: 1 で接続すると2件目が id: 2 と event: <type> 付きで届き、1件目は届かない。?last_event_id=0 なら両方届く", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus, { heartbeatMs: 60000 });
  const ev1: DomainEvent = { type: "project_state", project_id: "p1", from: "idle", to: "running", reason: "first-event" };
  const ev2: DomainEvent = { type: "ticket_created", ticket_id: "T-0001", project_id: "p1" };
  assert.equal(f.bus.publish(ev1), 1);
  assert.equal(f.bus.publish(ev2), 2);

  const res = await app.request("/api/events", { headers: { "Last-Event-ID": "1" } });
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("content-type")?.startsWith("text/event-stream"));
  const text = await readSseUntil(res, "id: 2");
  assert.ok(text.includes("event: ticket_created"));
  assert.ok(text.includes('"ticket_created"')); // data 行の JSON
  assert.ok(!text.includes("first-event"));
  assert.ok(!text.includes("id: 1"));

  const text2 = await readSseUntil(await app.request("/api/events?last_event_id=0"), "id: 2");
  assert.ok(text2.includes("id: 1"));
  assert.ok(text2.includes("event: project_state"));
});

test("15: /mcp も createApp のアプリで動く（initialize が通って serverInfo.name が ringi）", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const token = readToken(f.home, "p1");
  const res = await req(app, "POST", "/mcp", {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pm", version: "0" } },
  }, { Authorization: `Bearer ${token}` });
  assert.equal(res.status, 200);
  const j = (await res.json()) as { result?: { serverInfo?: { name?: string } } };
  assert.equal(j.result?.serverInfo?.name, "ringi");
});

// ---- T12: POST /api/projects（部の新設） ----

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

test("T12-6: POST /api/projects で新しい部 p2 を作ると 200 で本文の project_id が p2。続けて GET /api/projects/p2 が 200。同じ本文をもう一度送ると 409 conflict。project が 'Bad ID' の body は 400 invalid", async () => {
  const f = makePlane();
  const app = createApp(f.plane, f.bus);
  const body = {
    project: "p2",
    display_name: "二部",
    repo_path: makeGitRepo(),
    pm: { cli: "claude", model: "opus", allow_tools: [] },
    git: { base_branch: "main", pull_request: false, merge_approval: true },
    delegation: { default: "local-qwen", by_kind: {}, fallback: [] },
    kinds_override: {},
    stall_timeout_min: 30,
    milestones: [],
    work_items: [],
  };

  const res = await req(app, "POST", "/api/projects", body);
  assert.equal(res.status, 200);
  assert.equal((await jsonOf(res))["project_id"], "p2");

  const got = await app.request("/api/projects/p2");
  assert.equal(got.status, 200);

  await expectError(await req(app, "POST", "/api/projects", body), 409, "conflict");
  await expectError(await req(app, "POST", "/api/projects", { ...body, project: "Bad ID" }), 400, "invalid");
});

// ---- T13: GET /api/repos ----

test("T13-6: GET /api/repos は opts.listRepos の配列をそのまま返す（RepoCandidate を通る）。listRepos がない createApp は 200 で []", async () => {
  const f = makePlane();
  const candidate = {
    path: "/home/t/Projects/ringi",
    name: "ringi",
    branch: "main",
    updated_at: "2026-10-18T09:00:00.000Z",
    used_by: "p1",
  };
  RepoCandidate.parse(candidate);
  const app = createApp(f.plane, f.bus, { listRepos: () => [candidate] });
  const res = await app.request("/api/repos");
  assert.equal(res.status, 200);
  const arr = (await res.json()) as unknown[];
  assert.equal(arr.length, 1);
  const got = RepoCandidate.parse(arr[0]);
  assert.equal(got.path, "/home/t/Projects/ringi");
  assert.equal(got.name, "ringi");
  assert.equal(got.branch, "main");
  assert.equal(got.updated_at, "2026-10-18T09:00:00.000Z");
  assert.equal(got.used_by, "p1");

  const app2 = createApp(f.plane, f.bus);
  assert.deepEqual(await jsonBody(app2, "/api/repos"), []);
});

