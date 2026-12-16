// T6: control/mcp-tools.ts・plane.ts（authenticate/callTool/toolList/reportProgress）・http/mcp-endpoint.ts のテスト
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import type { z } from "zod";
import { DelegationResult as DelegationResultSchema } from "@ringi/core";
import type { DelegateOutput, DomainEvent, ProjectConfig } from "@ringi/core";
import { PlaneError, ToolError } from "../src/control/errors.ts";
import { readToken } from "../src/control/projects.ts";
import type { Precedent } from "../src/control/tickets.ts";
import type { ExecutorCommand } from "../src/control/plane.ts";
import { callTool } from "../src/control/mcp-tools.ts";
import type { ToolHost } from "../src/control/mcp-tools.ts";
import { MCP_VERSION, mountMcp } from "../src/http/mcp-endpoint.ts";
import { delegateInput, makeJobsPlane, makePlane, startRunFor, START } from "./helpers.ts";
import type { PlaneFixture } from "./helpers.ts";

type DelegationResult = z.infer<typeof DelegationResultSchema>;

interface RpcJson {
  jsonrpc: string;
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}
interface ToolCallRes {
  content: { type: string; text: string }[];
  structuredContent: Record<string, unknown>;
  isError: boolean;
}
interface ProgressRow {
  id: number;
  project_id: string;
  run_id: string;
  milestone: number;
  status: string;
  done: string;
  next: string;
  blockers: string;
  at: string;
}

// マイルストーン 1 を設定に持つ部 p1（report_progress の milestone 検査用）
const P1_MS: ProjectConfig = {
  project: "p1",
  display_name: "一部",
  repo_path: "/tmp/ringi-test/p1",
  pm: { cli: "claude", model: "opus", allow_tools: [] },
  git: { base_branch: "main", pull_request: false, merge_approval: true },
  workers: { allow_commands: [], path: [] },
  delegation: { default: "local-qwen", by_kind: {}, fallback: [] },
  kinds_override: {},
  stall_timeout_min: 30,
  approval_policy: "important_all",
  milestones: [{ number: 1, title: "M1", state: "open" }],
  work_items: [],
};

// escalate の妥当な入力（tickets.test.ts の baseEscalate と同じ形）
const escArgs = {
  question: "決済方法を Stripe から Stripe + 銀行振込に変更するか",
  context: "海外ユーザーの決済成功率が低い",
  options: [
    { id: "A", label: "案A: 併用する", pros: [], cons: [] },
    { id: "B", label: "案B: 変更しない", pros: [], cons: [] },
  ],
  recommendation: { option_id: "A", rationale: "成功率の改善が見込める", confidence: "high" },
  impact: "project",
  reversible: true,
  blocking: "all",
  precedents_checked: ["1"],
};

function mount(f: PlaneFixture): Hono {
  const app = new Hono();
  mountMcp(app, f.plane);
  return app;
}

async function postMcp(app: Hono, body: string, token?: string): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return app.request("/mcp", { method: "POST", headers, body });
}

/** POST して 200 と application/json を確かめて JSON-RPC 応答を返す */
async function rpc(app: Hono, token: string, body: unknown): Promise<RpcJson> {
  const res = await postMcp(app, typeof body === "string" ? body : JSON.stringify(body), token);
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("content-type")?.startsWith("application/json"));
  return (await res.json()) as RpcJson;
}

/** tools/call。structuredContent と isError を返す。content[0].text が本体の JSON と一致ことも確かめる */
async function callRpc(app: Hono, token: string, name: string, args: unknown): Promise<ToolCallRes> {
  const j = await rpc(app, token, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name, arguments: args } });
  assert.equal(j.error, undefined);
  const r = j.result as unknown as ToolCallRes;
  const c0 = r.content[0];
  assert.ok(c0);
  assert.equal(c0.type, "text");
  assert.deepEqual(JSON.parse(c0.text), r.structuredContent);
  return r;
}

test("1: Authorization がない・トークンが違う POST /mcp は 401 で本文 { error: 'unauthorized' }", async () => {
  const f = makePlane();
  const app = mount(f);
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  let res = await postMcp(app, ping);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
  res = await postMcp(app, ping, "wrong-token");
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("2: initialize は要求の版が 2025-03-26 ならその版、1999-01-01 なら 2025-06-18。capabilities.tools と serverInfo（ringi / MCP_VERSION）", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  const init = (protocolVersion: string) => ({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion, capabilities: {}, clientInfo: { name: "pm", version: "0" } },
  });
  for (const [req, expected] of [["2025-03-26", "2025-03-26"], ["1999-01-01", "2025-06-18"]] as const) {
    const j = await rpc(app, token, init(req));
    const r = j.result as { protocolVersion: string; capabilities: Record<string, unknown>; serverInfo: { name: string; version: string } };
    assert.equal(r.protocolVersion, expected);
    assert.ok("tools" in r.capabilities);
    assert.equal(r.serverInfo.name, "ringi");
    assert.equal(r.serverInfo.version, MCP_VERSION);
  }
  assert.equal(MCP_VERSION, "0.1.0");
});

test("3: notifications/initialized（id なしの通知）は 202 で本文なし。他の通知も同じ", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  for (const method of ["notifications/initialized", "notifications/cancelled"]) {
    const res = await postMcp(app, JSON.stringify({ jsonrpc: "2.0", method }), token);
    assert.equal(res.status, 202);
    assert.equal(await res.text(), "");
  }
});

test("4: ping は result {}", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  const j = await rpc(app, token, { jsonrpc: "2.0", id: 2, method: "ping" });
  assert.equal(j.id, 2);
  assert.deepEqual(j.result, {});
});

test("5: tools/list は 6 本を TOOLS の定義順。delegate の description に kinds.yaml の種類 ID が入り、inputSchema の properties に task がある", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  const j = await rpc(app, token, { jsonrpc: "2.0", id: 3, method: "tools/list" });
  const r = j.result as { tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] };
  assert.deepEqual(r.tools.map((t) => t.name), [
    "report_progress", "escalate", "get_precedents", "finish_run", "delegate", "get_delegation",
  ]);
  const desc = new Map(r.tools.map((t) => [t.name, t.description]));
  assert.equal(desc.get("report_progress"), "日報。マイルストーン番号・状況・やったこと・次にやることを報告する。");
  assert.equal(desc.get("escalate"), "稟議を起案して社長の判断を仰ぐ。必ず先に get_precedents で前例を調べること。");
  assert.equal(desc.get("get_precedents"), "過去の決裁（前例）を検索する。エスカレーションの前に必ず呼ぶ。");
  assert.equal(desc.get("finish_run"), "このランを終える。continue（続きあり）・blocked（稟議待ち、ticket_ids 必須）・done（全工程完了）。ランの最後に必ず呼ぶ。");
  assert.equal(desc.get("get_delegation"), "委譲したジョブの状態と結果を取得する。");
  const del = r.tools.find((t) => t.name === "delegate");
  assert.ok(del);
  for (const kind of ["explore", "implement", "review", "other"]) {
    assert.ok(del.description.includes(kind), `delegate の description に ${kind} がない`);
  }
  const props = del.inputSchema["properties"] as Record<string, unknown> | undefined;
  assert.ok(props !== undefined && "task" in props);
});

test("6: 未知のメソッドは -32601、壊れた JSON は -32700、jsonrpc がないのは -32600（id は残る）、配列は -32600（id は null）", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  const j1 = await rpc(app, token, { jsonrpc: "2.0", id: 4, method: "no/such_method" });
  assert.equal(j1.error?.code, -32601);
  assert.equal(j1.id, 4);
  const res = await postMcp(app, "{ これは壊れた JSON", token);
  assert.equal(res.status, 200);
  const j2 = (await res.json()) as RpcJson;
  assert.equal(j2.error?.code, -32700);
  assert.equal(j2.id, null);
  const j3 = await rpc(app, token, { id: 7, method: "ping" });
  assert.equal(j3.error?.code, -32600);
  assert.equal(j3.id, 7);
  const j4 = await rpc(app, token, [{ jsonrpc: "2.0", id: 8, method: "ping" }]);
  assert.equal(j4.error?.code, -32600);
  assert.equal(j4.id, null);
});

test("7: GET /mcp と DELETE /mcp は 405", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  const auth = { Authorization: `Bearer ${token}` };
  assert.equal((await app.request("/mcp", { method: "GET", headers: auth })).status, 405);
  assert.equal((await app.request("/mcp", { method: "DELETE", headers: auth })).status, 405);
});

test("8: tools/call report_progress はランがないと isError で no_active_run。ランがあれば ok で progress_reports に1行・last_report_at が入り bus に progress_reported。未知のマイルストーンは unknown_milestone", async () => {
  const f = makePlane({ projects: [P1_MS] });
  const app = mount(f);
  const token = readToken(f.home, "p1");
  const args = { milestone: 1, status: "on_track", done: ["ログインを作った"], next: ["テストを書く"], blockers: [] };
  let r = await callRpc(app, token, "report_progress", args);
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent["error"], "no_active_run");

  const runId = startRunFor(f, "p1");
  r = await callRpc(app, token, "report_progress", args);
  assert.equal(r.isError, false);
  assert.deepEqual(r.structuredContent, { ok: true });

  const rows = f.db.prepare("SELECT * FROM progress_reports").all() as unknown as ProgressRow[];
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.ok(row);
  assert.equal(row.project_id, "p1");
  assert.equal(row.run_id, runId);
  assert.equal(row.milestone, 1);
  assert.equal(row.status, "on_track");
  assert.equal(row.done, '["ログインを作った"]');
  assert.equal(row.next, '["テストを書く"]');
  assert.equal(row.blockers, "[]");
  assert.equal(row.at, START);

  const p = f.db.prepare("SELECT last_report_at FROM projects WHERE id = 'p1'").get() as
    | { last_report_at: string | null }
    | undefined;
  assert.equal(p?.last_report_at, START);

  type ProgressReported = Extract<DomainEvent, { type: "progress_reported" }>;
  const evs = f.bus
    .since(0)
    .map((e) => e.event)
    .filter((e): e is ProgressReported => e.type === "progress_reported");
  assert.deepEqual(evs, [{ type: "progress_reported", project_id: "p1", milestone: 1, status: "on_track" }]);

  r = await callRpc(app, token, "report_progress", { ...args, milestone: 99 });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent["error"], "unknown_milestone");
});

test("9: tools/call escalate は get_precedents の前なら isError で precedents_not_checked、後なら ok で ticket_id が返る", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  startRunFor(f, "p1");
  let r = await callRpc(app, token, "escalate", escArgs);
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent["error"], "precedents_not_checked");
  r = await callRpc(app, token, "get_precedents", { topic: "決済方法" });
  assert.equal(r.isError, false);
  assert.deepEqual(r.structuredContent, { precedents: [] });
  r = await callRpc(app, token, "escalate", escArgs);
  assert.equal(r.isError, false);
  assert.equal(r.structuredContent["ticket_id"], "T-0001");
});

test("10: tools/call の入力が不正だと isError で error invalid_input、detail に issues が入る", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  const r = await callRpc(app, token, "report_progress", { milestone: 0, status: "on_track", done: [], next: [] });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent["error"], "invalid_input");
  assert.equal(r.structuredContent["message"], "invalid input");
  const detail = r.structuredContent["detail"];
  assert.ok(Array.isArray(detail) && detail.length > 0);
});

test("11: tools/call finish_run(blocked) で ticket_ids が空だと invalid_input", async () => {
  const f = makePlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  const r = await callRpc(app, token, "finish_run", { status: "blocked", summary: "判断待ち", ticket_ids: [] });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent["error"], "invalid_input");
});

test("12: tools/call delegate は job_id を返し FakeExecutor に start_job が出る。get_delegation でそのジョブが見える", async () => {
  const f = makeJobsPlane();
  const app = mount(f);
  const token = readToken(f.home, "p1");
  startRunFor(f, "p1");
  const r = await callRpc(app, token, "delegate", delegateInput());
  assert.equal(r.isError, false);
  const jobId = r.structuredContent["job_id"];
  assert.equal(typeof jobId, "string");
  assert.match(String(jobId), /^job_/);
  assert.equal(r.structuredContent["resolved_worker"], "w1");

  type StartJobCmd = Extract<ExecutorCommand, { type: "start_job" }>;
  const startJobs = f.exec.commands.filter((c): c is StartJobCmd => c.type === "start_job");
  assert.equal(startJobs.length, 1);
  assert.equal(startJobs[0]?.jobId, jobId);

  const r2 = await callRpc(app, token, "get_delegation", { job_ids: [jobId] });
  assert.equal(r2.isError, false);
  const jobs = r2.structuredContent["jobs"] as DelegationResult[];
  assert.equal(jobs.length, 1);
  const j0 = jobs[0];
  assert.ok(j0);
  assert.equal(j0.job_id, jobId);
  assert.equal(j0.status, "running");
  assert.equal(j0.worker, "w1");
  assert.equal(j0.attempt, 1);
});

test("13: p2 のトークンで p1 のジョブを get_delegation しても jobs は空", async () => {
  const f = makeJobsPlane();
  const app = mount(f);
  const token1 = readToken(f.home, "p1");
  startRunFor(f, "p1");
  const r = await callRpc(app, token1, "delegate", delegateInput());
  assert.equal(r.isError, false);
  const jobId = r.structuredContent["job_id"];

  const token2 = readToken(f.home, "p2");
  const r2 = await callRpc(app, token2, "get_delegation", { job_ids: [jobId] });
  assert.equal(r2.isError, false);
  assert.deepEqual(r2.structuredContent, { jobs: [] });
});

/** ToolHost の偽物。呼ばれたメソッド名を calls に積む。throwOn で ToolError / PlaneError を出す */
class FakeHost implements ToolHost {
  calls: string[] = [];
  throwOn: string | null = null;
  reportProgress(): void {
    this.calls.push("report_progress");
  }
  escalate(): { ticket_id: string } {
    this.calls.push("escalate");
    if (this.throwOn === "escalate") throw new ToolError("precedents_not_checked", "call get_precedents before escalate");
    return { ticket_id: "T-0001" };
  }
  getPrecedents(): Precedent[] {
    this.calls.push("get_precedents");
    return [];
  }
  finishRun(): void {
    this.calls.push("finish_run");
  }
  delegate(): DelegateOutput {
    this.calls.push("delegate");
    return { job_id: "job_00000000000000000000000000", resolved_worker: "w1", resolved_by: "default", queue_position: 0, eta_s: 0 };
  }
  getDelegation(): DelegationResult[] {
    this.calls.push("get_delegation");
    if (this.throwOn === "get_delegation") throw new PlaneError("not_found", "no project");
    return [];
  }
}

test("14: callTool 単体：未知のツール名は unknown_tool（host は呼ばれない）。妥当な入力は host を呼んで output を返す。不正入力は invalid_input で detail 付き。ToolError / PlaneError は { ok:false } に写す（detail が undefined ならキーなし）", () => {
  const host = new FakeHost();
  const bad = callTool(host, "p1", "no_such_tool", {});
  if (bad.ok) assert.fail("unknown_tool で ok:false になるはず");
  assert.equal(bad.error, "unknown_tool");
  assert.equal(typeof bad.message, "string");
  assert.ok(!("detail" in bad));
  assert.deepEqual(host.calls, []);

  const okRes = callTool(host, "p1", "report_progress", { milestone: 1, status: "on_track", done: ["a"], next: ["b"] });
  assert.deepEqual(okRes, { ok: true, output: { ok: true } });
  assert.deepEqual(host.calls, ["report_progress"]);

  const inv = callTool(host, "p1", "get_precedents", undefined);
  if (inv.ok) assert.fail("invalid_input で ok:false になるはず");
  assert.equal(inv.error, "invalid_input");
  assert.equal(inv.message, "invalid input");
  assert.ok(Array.isArray(inv.detail));

  host.throwOn = "escalate";
  const te = callTool(host, "p1", "escalate", escArgs);
  if (te.ok) assert.fail("ToolError で ok:false になるはず");
  assert.equal(te.error, "precedents_not_checked");
  assert.equal(te.message, "call get_precedents before escalate");
  assert.ok(!("detail" in te));

  host.throwOn = "get_delegation";
  const pe = callTool(host, "p1", "get_delegation", { job_ids: [`job_${"0".repeat(26)}`] });
  if (pe.ok) assert.fail("PlaneError で ok:false になるはず");
  assert.deepEqual(pe, { ok: false, error: "not_found", message: "no project" });
});
