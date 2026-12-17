// T8: local/adapters（claude / agy / opencode / common / index）のテスト
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RunEvent } from "@ringi/core";
import type { ParseContext, RunSpec } from "../src/local/adapters/types.ts";
import { ADAPTERS } from "../src/local/adapters/index.ts";
import { classifyCommon, parseResetsIn, WORKER_DENY_COMMANDS } from "../src/local/adapters/common.ts";

const START = "2026-10-18T09:00:00.000Z";
const RUN_ID = "run_01J4Q0F7ZC2T8B9D3E5G6H7K8M";

// project_id p1・run_id 固定・seq 0 から・now 固定・model test-model・state {} の ParseContext
function makeCtx(): ParseContext {
  let seq = 0;
  return {
    projectId: "p1",
    runId: RUN_ID,
    nextSeq: () => seq++,
    now: () => START,
    model: "test-model",
    state: {},
  };
}

function fixtureLines(cli: string, name: string): string[] {
  const text = readFileSync(new URL(`fixtures/${cli}/${name}`, import.meta.url), "utf8");
  return text.split("\n").filter((l) => l.trim() !== "");
}

// フィクスチャを1行ずつ parseLine に通し、出たイベントを順に並べる
function parseAll(cli: "claude" | "agy" | "opencode", file: string): RunEvent[] {
  const adapter = ADAPTERS[cli];
  const ctx = makeCtx();
  const events: RunEvent[] = [];
  for (const line of fixtureLines(cli, file)) events.push(...adapter.parseLine(line, ctx));
  return events;
}

// seq と at を除いた主要フィールドだけ比較する
function core(e: RunEvent): object {
  const { seq: _seq, at: _at, ...rest } = e;
  return rest;
}

const base = { project_id: "p1", run_id: RUN_ID };

// build 用の RunSpec（既定は新規・read_only・MCP なし）。over で部分的に上書き
function specOf(over: Partial<RunSpec>): RunSpec {
  return {
    projectId: "p1",
    executionId: RUN_ID,
    cwd: "/work/repo",
    model: "test-model",
    prompt: "PROMPT",
    runDir: "/tmp/ringi-run",
    permissions: { mode: "read_only", writePaths: [], allowTools: [], allowRingiMcp: false },
    ...over,
  };
}

// ケース1
test("claude new-read: run_started / tool_call / tool_result / assistant_text / usage の5件", () => {
  const events = parseAll("claude", "new-read.ndjson");
  assert.deepEqual(events.map(core), [
    { ...base, type: "run_started", runner: "claude", session_id: "97e1c40e-e60d-4b57-b5fe-0a5c235be3b0", model: "claude-haiku-5-5" },
    { ...base, type: "tool_call", tool: "Read", input_summary: '{"file_path":"/work/repo/hello.txt"}' },
    { ...base, type: "tool_result", tool: "Read", ok: true, output_summary: "1\thello ringi\n2\t" },
    { ...base, type: "assistant_text", text: "hello ringi", truncated: false },
    { ...base, type: "usage", usage: { input_tokens: 12476, output_tokens: 124, cache_read_tokens: 28020, cost_usd: 0.002837 } },
  ]);
  assert.deepEqual(ADAPTERS.claude.classifyExit(0, "", events), { kind: "ok" });
});

// ケース2
test("claude resume-denied: 書き込み拒否で tool_result ok false を含む5件", () => {
  const events = parseAll("claude", "resume-denied.ndjson");
  assert.deepEqual(events.map(core), [
    { ...base, type: "run_started", runner: "claude", session_id: "97e1c40e-e60d-4b57-b5fe-0a5c235be3b0", model: "claude-haiku-5-5" },
    { ...base, type: "tool_call", tool: "Write", input_summary: '{"file_path":"/work/repo/out.txt","content":"x"}' },
    {
      ...base,
      type: "tool_result",
      tool: "Write",
      ok: false,
      output_summary: "Claude requested permissions to write to /work/repo/out.txt, but you haven't granted it yet.",
    },
    { ...base, type: "assistant_text", text: "DENIED", truncated: false },
    { ...base, type: "usage", usage: { input_tokens: 12809, output_tokens: 208, cache_read_tokens: 27561, cost_usd: 0.005778010000000001 } },
  ]);
});

// ケース3
test("claude rate_limit_event status rejected → error（quota、retry_at = resetsAt）", () => {
  const line = '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1792326000}}';
  const events = ADAPTERS.claude.parseLine(line, makeCtx());
  assert.equal(events.length, 1);
  const e = events[0]!;
  assert.equal(e.type, "error");
  if (e.type === "error") {
    assert.equal(e.class, "quota");
    assert.equal(e.retry_at, new Date(1792326000 * 1000).toISOString()); // 2026-10-18T12:20:00.000Z
  }
});

// ケース4
test("agy new-read: run_started / tool_call / tool_result / assistant_text / usage の5件", () => {
  const events = parseAll("agy", "new-read.ndjson");
  assert.equal(events.length, 5);
  assert.deepEqual(core(events[0]!), {
    ...base, type: "run_started", runner: "agy", session_id: "da93d483-5a5f-4cc9-9f1c-c45c3be7fc04", model: "test-model",
  });
  const call = events[1]!;
  assert.equal(call.type, "tool_call");
  if (call.type === "tool_call") {
    assert.equal(call.tool, "view_file");
    assert.ok(call.input_summary.includes("/work/repo/hello.txt"));
  }
  assert.deepEqual(core(events[2]!), { ...base, type: "tool_result", tool: "view_file", ok: true, output_summary: "2 lines, 12 bytes" });
  assert.deepEqual(core(events[3]!), { ...base, type: "assistant_text", text: "hello ringi\n", truncated: false });
  assert.deepEqual(core(events[4]!), { ...base, type: "usage", usage: { input_tokens: 24397, output_tokens: 321, cache_read_tokens: 0 } });
});

// ケース5
test("agy quota: run_started / usage(0,0) / error（quota、retry_at）と classifyExit quota", () => {
  const events = parseAll("agy", "quota.ndjson");
  assert.deepEqual(events.map(core), [
    { ...base, type: "run_started", runner: "agy", session_id: "84f96176-c250-4ee0-baed-ed2ffdd6cbea", model: "test-model" },
    { ...base, type: "usage", usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 } },
    {
      ...base,
      type: "error",
      class: "quota",
      message: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 134h27m33s.",
      retry_at: "2026-10-23T23:27:33.000Z",
    },
  ]);
  const stderr = readFileSync(new URL("fixtures/agy/quota.stderr.txt", import.meta.url), "utf8");
  assert.deepEqual(ADAPTERS.agy.classifyExit(3, stderr, events), { kind: "quota", resetAt: "2026-10-23T23:27:33.000Z" });
});

// ケース6
test("opencode new-read: run_started 先行から usage まで6件", () => {
  const events = parseAll("opencode", "new-read.ndjson");
  assert.deepEqual(events.map(core), [
    { ...base, type: "run_started", runner: "opencode", session_id: "ses_eb19da943ffeo71X8DyFS24LAu", model: "test-model" },
    { ...base, type: "tool_call", tool: "read", input_summary: '{"filePath":"/work/repo/hello.txt"}' },
    {
      ...base,
      type: "tool_result",
      tool: "read",
      ok: true,
      output_summary: "<path>/work/repo/hello.txt</path>\n<type>file</type>\n<content>\n1: hello ringi\n\n(End of file - total 1 lines)\n</content>",
    },
    { ...base, type: "usage", usage: { input_tokens: 11293, output_tokens: 86, cache_read_tokens: 0, cost_usd: 0 } },
    { ...base, type: "assistant_text", text: "hello ringi", truncated: false },
    { ...base, type: "usage", usage: { input_tokens: 11496, output_tokens: 4, cache_read_tokens: 0, cost_usd: 0 } },
  ]);
});

// ケース7
test("3アダプタとも空行・JSONでない行・未知の type は []", () => {
  for (const runner of ["claude", "agy", "opencode"] as const) {
    const adapter = ADAPTERS[runner];
    assert.deepEqual(adapter.parseLine("", makeCtx()), [], `${runner} 空行`);
    assert.deepEqual(adapter.parseLine("not json", makeCtx()), [], `${runner} not json`);
    assert.deepEqual(adapter.parseLine('{"type":"unknown_xyz"}', makeCtx()), [], `${runner} 未知の type`);
  }
});

// ケース8
test("claude: 4000字を超える assistant テキストは 4000字に切られ truncated true", () => {
  const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x".repeat(4500) }] } });
  const events = ADAPTERS.claude.parseLine(line, makeCtx());
  assert.equal(events.length, 1);
  const e = events[0]!;
  assert.equal(e.type, "assistant_text");
  if (e.type === "assistant_text") {
    assert.equal(e.text, "x".repeat(4000));
    assert.equal(e.truncated, true);
  }
});

// ケース9
test("classifyCommon: exit 1 で stderr に 401 Unauthorized → auth", () => {
  assert.deepEqual(classifyCommon(1, "Error: 401 Unauthorized", []), { kind: "auth" });
});
test("classifyCommon: exit 1 で stderr の最後の空でない行 → crash（message boom）", () => {
  assert.deepEqual(classifyCommon(1, "boom\n\n", []), { kind: "crash", message: "boom" });
});
test("classifyCommon: exit 2 で stderr 空 → crash（message exit 2）", () => {
  assert.deepEqual(classifyCommon(2, "", []), { kind: "crash", message: "exit 2" });
});

test("classifyCommon: exit 1 で stderr 空でも error イベントがあればその message を crash に使う", () => {
  const ctx = makeCtx();
  const evs = ADAPTERS.opencode.parseLine(
    JSON.stringify({ type: "error", error: { name: "ProviderModelNotFoundError", data: { message: "Model not found: strata/qwen" } } }),
    ctx,
  );
  assert.deepEqual(classifyCommon(1, "", evs), { kind: "crash", message: "Model not found: strata/qwen" });
});

// ケース10
test("parseResetsIn: Resets in の h / m / s 表記を now に足す。該当なしは undefined", () => {
  assert.equal(parseResetsIn("Resets in 2h", START), "2026-10-18T11:00:00.000Z");
  assert.equal(parseResetsIn("Resets in 45m10s", START), "2026-10-18T09:45:10.000Z");
  assert.equal(parseResetsIn("no reset info here", START), undefined);
});

// ケース11
test("claude build: 新規・read_only・MCP なしは args 完全一致で files 空", () => {
  const cl = ADAPTERS.claude.build(specOf({}));
  assert.equal(cl.cmd, "claude");
  assert.deepEqual(cl.args, [
    "-p", "PROMPT", "--output-format", "stream-json", "--verbose", "--model", "test-model",
    "--allowedTools", "Read,Glob,Grep",
    "--disallowedTools", "Task",
  ]);
  assert.deepEqual(cl.files, []);
  assert.deepEqual(cl.env, {});
});

// ケース12
test("claude build: 再開・write_scoped・MCP ありは args 完全一致で mcp.json の url と Authorization が正しい", () => {
  const cl = ADAPTERS.claude.build(specOf({
    resumeSessionId: "sess-abc",
    permissions: { mode: "write_scoped", writePaths: ["src/", "test"], allowTools: ["Bash(npm test:*)"], allowRingiMcp: true },
    mcp: { url: "http://127.0.0.1:8787/mcp", token: "tok123" },
  }));
  assert.deepEqual(cl.args, [
    "-p", "PROMPT", "--output-format", "stream-json", "--verbose", "--model", "test-model",
    "--resume", "sess-abc",
    "--allowedTools", "Read,Glob,Grep,Edit(src/**),Write(src/**),Edit(test/**),Write(test/**),Bash(npm test:*),mcp__ringi",
    "--disallowedTools", "Task",
    "--mcp-config", "/tmp/ringi-run/mcp.json", "--strict-mcp-config",
  ]);
  assert.equal(cl.files.length, 1);
  const f = cl.files[0]!;
  assert.equal(f.path, "/tmp/ringi-run/mcp.json");
  const parsed = JSON.parse(f.content) as {
    mcpServers: { ringi: { type: string; url: string; headers: Record<string, string> } };
  };
  assert.equal(parsed.mcpServers.ringi.type, "http");
  assert.equal(parsed.mcpServers.ringi.url, "http://127.0.0.1:8787/mcp");
  assert.equal(parsed.mcpServers.ringi.headers.Authorization, "Bearer tok123");
});

// ケース13
test("agy build: 再開・MCP あり・allowRingiMcp は --settings 付きで args 完全一致。settings の allow に Ringi MCP 6本＋ワイルドカード、mcp_config に serverUrl と url", () => {
  const cl = ADAPTERS.agy.build(specOf({
    resumeSessionId: "sess-abc",
    permissions: { mode: "read_only", writePaths: [], allowTools: [], allowRingiMcp: true },
    mcp: { url: "http://127.0.0.1:8787/mcp", token: "tok123" },
  }));
  assert.equal(cl.cmd, "agy");
  assert.deepEqual(cl.args, [
    "-p", "PROMPT", "--output-format", "stream-json", "--model", "test-model",
    "--settings", "/work/repo/.agents/settings.json",
    "--conversation", "sess-abc",
  ]);
  assert.equal(cl.files.length, 2);
  const settings = cl.files.find((f: { path: string; content: string }) => f.path === "/work/repo/.agents/settings.json");
  assert.ok(settings, "settings.json がある");
  const s = JSON.parse(settings.content) as { permissions: { allow: string[] } };
  assert.deepEqual(s.permissions.allow, [
    "read_file(*)",
    "mcp(ringi/*)",
    "mcp(ringi/report_progress)",
    "mcp(ringi/escalate)",
    "mcp(ringi/get_precedents)",
    "mcp(ringi/finish_run)",
    "mcp(ringi/delegate)",
    "mcp(ringi/get_delegation)",
  ]);
  const mcpCfg = cl.files.find((f: { path: string; content: string }) => f.path === "/work/repo/.agents/mcp_config.json");
  assert.ok(mcpCfg, "mcp_config.json がある");
  const m = JSON.parse(mcpCfg.content) as {
    mcpServers: { ringi: { serverUrl: string; headers: Record<string, string> } };
  };
  assert.equal(m.mcpServers.ringi.serverUrl, "http://127.0.0.1:8787/mcp");
  assert.equal(m.mcpServers.ringi.headers.Authorization, "Bearer tok123");
});

// T16 の opencode.json 読み出し用（agent.ringi に権限が移ったため）
type OpencodePermission = { edit?: string; bash?: string | Record<string, string>; webfetch?: string };

/** opencode.json を parse し、agent.ringi の permission を返す。最上位 permission があれば失敗 */
function ringiPermission(f: { content: string }): OpencodePermission {
  const parsed = JSON.parse(f.content) as {
    permission?: unknown;
    agent?: { ringi?: { mode?: string; description?: string; permission?: OpencodePermission } };
  };
  assert.equal("permission" in parsed, false, "最上位に permission がある");
  const ringi = parsed.agent?.ringi;
  assert.ok(ringi, "agent.ringi がない");
  return ringi.permission ?? {};
}

// ケース14（T16: 権限は agent.ringi.permission、--agent ringi を付ける）
test("opencode build: 新規・write_scoped・推論先ありは args 完全一致（--agent ringi）。opencode.json は最上位 permission がなく agent.ringi.permission と provider が正しい", () => {
  const cl = ADAPTERS.opencode.build(specOf({
    model: "strata/qwen",
    permissions: { mode: "write_scoped", writePaths: [], allowTools: ["npm test"], allowRingiMcp: false },
    inferenceBaseUrl: "http://127.0.0.1:9000/v1",
  }));
  assert.equal(cl.cmd, "opencode");
  assert.deepEqual(cl.args, ["run", "--format", "json", "-m", "strata/qwen", "--agent", "ringi", "PROMPT"]);
  assert.deepEqual(cl.env, { OPENCODE_CONFIG: "/tmp/ringi-run/opencode.json" });
  assert.equal(cl.files.length, 1);
  const f = cl.files[0]!;
  assert.equal(f.path, "/tmp/ringi-run/opencode.json");
  const parsed = JSON.parse(f.content) as {
    $schema: string;
    agent?: { ringi?: { mode?: string } };
    provider?: { strata?: { options?: { baseURL?: string } } };
  };
  assert.equal(parsed.$schema, "https://opencode.ai/config.json");
  assert.equal(parsed.agent?.ringi?.mode, "primary");
  const permission = ringiPermission(f);
  assert.equal(permission.edit, "allow");
  assert.deepEqual(permission.bash, { "*": "deny", "npm test": "allow" });
  assert.equal(permission.webfetch, "deny");
  assert.equal(parsed.provider?.strata?.options?.baseURL, "http://127.0.0.1:9000/v1");
});

// T16 ケース2: 再開・read_only は --agent ringi と --session が並びどおり入り、agent.ringi.permission.bash は deny
test("opencode build: 再開・read_only は args が run --format json -m <model> --agent ringi --session ses_1 <prompt>。agent.ringi.permission.bash は deny", () => {
  const cl = ADAPTERS.opencode.build(specOf({
    resumeSessionId: "ses_1",
    permissions: { mode: "read_only", writePaths: [], allowTools: [], allowRingiMcp: false },
  }));
  assert.deepEqual(cl.args, [
    "run", "--format", "json", "-m", "test-model",
    "--agent", "ringi",
    "--session", "ses_1",
    "PROMPT",
  ]);
  assert.equal(cl.files.length, 1);
  const f = cl.files[0]!;
  assert.equal(f.path, "/tmp/ringi-run/opencode.json");
  const permission = ringiPermission(f);
  assert.equal(permission.edit, "deny");
  assert.equal(permission.bash, "deny");
  assert.equal(permission.webfetch, "deny");
});

// ケース15（T16: 権限は agent.ringi.permission に移った。期待値は同じ）
test("opencode build: 再開・read_only は --session があり agent.ringi.permission は edit deny / bash deny で provider なし", () => {
  const cl = ADAPTERS.opencode.build(specOf({ resumeSessionId: "sess-xyz" }));
  assert.deepEqual(cl.args, [
    "run", "--format", "json", "-m", "test-model",
    "--agent", "ringi",
    "--session", "sess-xyz",
    "PROMPT",
  ]);
  assert.equal(cl.files.length, 1);
  const f = cl.files[0]!;
  const permission = ringiPermission(f);
  assert.equal(permission.edit, "deny");
  assert.equal(permission.bash, "deny");
  const parsed = JSON.parse(f.content) as { provider?: unknown };
  assert.equal("provider" in parsed, false);
});

// ケース16
test("ADAPTERS: claude / agy / opencode の3つが runner 名と対応して生えている", () => {
  assert.equal(ADAPTERS.claude.runner, "claude");
  assert.equal(ADAPTERS.agy.runner, "agy");
  assert.equal(ADAPTERS.opencode.runner, "opencode");
});

// ---- T14: workers.allow_commands（ADR-051）----

/** args 配列の --flag の直後の値（noUncheckedIndexedAccess 対策） */
function argValue(args: string[], flag: string): string {
  const i = args.indexOf(flag);
  const v = i >= 0 ? args[i + 1] : undefined;
  assert.ok(v !== undefined, `${flag} の値がない: ${JSON.stringify(args)}`);
  return v;
}

/** opencode.json の agent.ringi.permission.bash（文字列かキー順のオブジェクト） */
function opencodeBash(cl: { files: { path: string; content: string }[] }): string | Record<string, string> {
  const f = cl.files.find((x) => x.path.endsWith("opencode.json"));
  assert.ok(f, "opencode.json がない");
  const bash = ringiPermission(f).bash;
  assert.ok(bash !== undefined, "agent.ringi.permission.bash がない");
  return bash;
}

// T14 ケース2（T16: 読み先は agent.ringi.permission.bash。期待値は同じ）
test("T14-2: opencode write_scoped + allowCommands は agent.ringi.permission.bash のキーが * → allowTools → allowCommands → deny の順。値は * と deny コマンド由来が deny でほかが allow", () => {
  const cl = ADAPTERS.opencode.build(specOf({
    permissions: {
      mode: "write_scoped", writePaths: [], allowTools: ["npm test"], allowRingiMcp: false,
      allowCommands: ["cmake", "core/build/"],
    },
  }));
  const bash = opencodeBash(cl);
  assert.equal(typeof bash, "object", "bash がオブジェクトでない");
  const b = bash as Record<string, string>;
  assert.deepEqual(Object.keys(b), [
    "*", "npm test",
    "cmake", "cmake *", "core/build/*",
    "git push", "git push *", "sudo", "sudo *", "curl", "curl *", "wget", "wget *", "rm -rf", "rm -rf *",
  ]);
  const expected: Record<string, string> = { "*": "deny", "npm test": "allow", "cmake": "allow", "cmake *": "allow", "core/build/*": "allow" };
  for (const d of WORKER_DENY_COMMANDS) {
    expected[d] = "deny";
    expected[`${d} *`] = "deny";
  }
  assert.deepEqual(b, expected);
});

// T14 ケース3（T16: 読み先は agent.ringi.permission.bash。期待値は同じ）
test("T14-3: opencode read_only は allowCommands を見ない。agent.ringi.permission.bash は文字列 deny", () => {
  const cl = ADAPTERS.opencode.build(specOf({
    permissions: { mode: "read_only", writePaths: [], allowTools: [], allowRingiMcp: false, allowCommands: ["cmake"] },
  }));
  assert.equal(opencodeBash(cl), "deny");
});

// T14 ケース4
test("T14-4: claude write_scoped + allowCommands は allowedTools に Bash(cmake:*) と Bash(core/build/*) が mcp__ringi の前に入り、disallowedTools は Task に deny コマンドが続く", () => {
  const permissions = {
    mode: "write_scoped" as const, writePaths: [], allowTools: ["Bash(npm test:*)"], allowRingiMcp: false,
    allowCommands: ["cmake", "core/build/"],
  };
  const cl = ADAPTERS.claude.build(specOf({ permissions }));
  assert.equal(argValue(cl.args, "--allowedTools"), "Read,Glob,Grep,Bash(npm test:*),Bash(cmake:*),Bash(core/build/*)");
  const denySuffix = WORKER_DENY_COMMANDS.map((d) => `Bash(${d}:*)`).join(",");
  assert.equal(argValue(cl.args, "--disallowedTools"), `Task,${denySuffix}`);
});

// T14 ケース4（read_only 側）
test("T14-4: claude read_only は allowCommands を見ない。allowedTools と disallowedTools は従来どおり", () => {
  const cl = ADAPTERS.claude.build(specOf({
    permissions: {
      mode: "read_only", writePaths: [], allowTools: ["Bash(npm test:*)"], allowRingiMcp: false,
      allowCommands: ["cmake", "core/build/"],
    },
  }));
  assert.equal(argValue(cl.args, "--allowedTools"), "Read,Glob,Grep,Bash(npm test:*)");
  assert.equal(argValue(cl.args, "--disallowedTools"), "Task");
});

// ---- T17: opencode の長さの上限で切れた応答と compaction ----

// 入力 7644 + cache.read 123099 = 130743 トークン
const LENGTH_LINE = JSON.stringify({
  type: "step_finish",
  part: { reason: "length", tokens: { input: 7644, output: 321, cache: { read: 123099 } } },
});
const LENGTH_MESSAGE = "応答が長さの上限で切れた（入力 130743 トークン）";

// T17 ケース7
test("T17-7: opencode の step_finish で part.reason が length なら usage に加え error（class other・message 応答が長さの上限で切れた（入力 130743 トークン））。reason が tool-calls なら usage だけ", () => {
  const events = ADAPTERS.opencode.parseLine(LENGTH_LINE, makeCtx());
  assert.deepEqual(events.map(core), [
    { ...base, type: "usage", usage: { input_tokens: 7644, output_tokens: 321, cache_read_tokens: 123099 } },
    { ...base, type: "error", class: "other", message: LENGTH_MESSAGE },
  ]);

  const other = ADAPTERS.opencode.parseLine(
    JSON.stringify({ type: "step_finish", part: { reason: "tool-calls", tokens: { input: 1, output: 2, cache: { read: 3 } } } }),
    makeCtx(),
  );
  assert.deepEqual(other.map(core), [
    { ...base, type: "usage", usage: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 3 } },
  ]);
});

// T17 ケース8
test("T17-8: opencode の classifyExit(0, \"\", [長さの上限の error]) は crash でその message。classifyExit(0, \"\", []) は ok", () => {
  const events = ADAPTERS.opencode.parseLine(LENGTH_LINE, makeCtx());
  const errs = events.filter((e) => e.type === "error");
  assert.equal(errs.length, 1, `長さの上限の error が1件出ていない: ${JSON.stringify(events.map(core))}`);
  assert.deepEqual(ADAPTERS.opencode.classifyExit(0, "", errs), { kind: "crash", message: LENGTH_MESSAGE });
  assert.deepEqual(ADAPTERS.opencode.classifyExit(0, "", []), { kind: "ok" });
});

// T17 ケース9
test("T17-9: opencode build が書き出す opencode.json の最上位の compaction が { auto: true }", () => {
  const cl = ADAPTERS.opencode.build(specOf({}));
  assert.equal(cl.files.length, 1);
  const f = cl.files[0]!;
  const parsed = JSON.parse(f.content) as { compaction?: { auto?: boolean } };
  assert.deepEqual(parsed.compaction, { auto: true });
});
