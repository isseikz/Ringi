// T10: local/executor.ts・main.ts のテスト。偽 CLI（fixtures/fake-cli.mjs）を local.cli 経由で起動する
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { KindsFile, WorkersFile } from "@ringi/core";
import { ProjectConfig } from "@ringi/core";
import type { DelegateInput, PmCli, RunEvent } from "@ringi/core";
import { newJobId, newRunId } from "../src/clock.ts";
import { ConfigStore } from "../src/control/config-store.ts";
import type { ExecutionSink, JobOutcome } from "../src/control/plane.ts";
import { LocalExecutor } from "../src/local/executor.ts";
import type { ExecutorDeps } from "../src/local/executor.ts";
import { ADAPTERS } from "../src/local/adapters/index.ts";
import type { CommandLine, ExitClass } from "../src/local/adapters/types.ts";
import { spawnCli } from "../src/local/process.ts";
import type { LocalSettings } from "../src/local/local-settings.ts";
import { main } from "../src/main.ts";
import { FakeClock, START, delegateInput } from "./helpers.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ringi-t10-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// 偽 CLI（shebang 付き。実行権限を付ける）
const FAKE_CLI = fileURLToPath(new URL("fixtures/fake-cli.mjs", import.meta.url));
chmodSync(FAKE_CLI, 0o755);

/** RINGI_FAKE（JSON）で偽 CLI の振る舞いを決める。stdout は fixtures からの相対パス */
function setFake(cfg: unknown): void {
  process.env.RINGI_FAKE = JSON.stringify(cfg);
}

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" });
}

/** git init -q -b main して README.md と src/a.ts で最初のコミットを作ったリポジトリ */
function initRepo(): string {
  const dir = tempDir();
  git(["init", "-q", "-b", "main", dir]);
  writeFileSync(join(dir, "README.md"), "hello\n");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  git(["-C", dir, "add", "-A"]);
  git(["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
  return dir;
}

/** 呼び出しを記録するだけの偽 sink */
class RecordingSink implements ExecutionSink {
  readonly runStartedCalls: { runId: string; pid: number }[] = [];
  readonly runEventsCalls: { runId: string; events: RunEvent[] }[] = [];
  readonly runExitedCalls: { runId: string; exitCode: number | null; exit: ExitClass }[] = [];
  readonly jobStartedCalls: { jobId: string; pid: number; path: string; branch?: string }[] = [];
  readonly jobEventsCalls: { jobId: string; events: RunEvent[] }[] = [];
  readonly jobFinishedCalls: { jobId: string; outcome: JobOutcome }[] = [];

  runStarted(runId: string, pid: number): void {
    this.runStartedCalls.push({ runId, pid });
  }
  runEvents(runId: string, events: RunEvent[]): void {
    this.runEventsCalls.push({ runId, events });
  }
  runExited(runId: string, exitCode: number | null, exit: ExitClass): void {
    this.runExitedCalls.push({ runId, exitCode, exit });
  }
  jobStarted(jobId: string, pid: number, path: string, branch?: string): void {
    this.jobStartedCalls.push({ jobId, pid, path, branch });
  }
  jobEvents(jobId: string, events: RunEvent[]): void {
    this.jobEventsCalls.push({ jobId, events });
  }
  jobFinished(jobId: string, outcome: JobOutcome): void {
    this.jobFinishedCalls.push({ jobId, outcome });
  }
}

/** spawnCli を包んで、渡された CommandLine と stdout 行を記録する */
interface Capture {
  cl: CommandLine;
  cwd: string;
  lines: string[];
}
function makeCapturingSpawn(captured: Capture[]): typeof spawnCli {
  return (cl, cwd, on) => {
    const cap: Capture = { cl, cwd, lines: [] };
    captured.push(cap);
    return spawnCli(cl, cwd, {
      line: (l) => {
        cap.lines.push(l);
        on.line(l);
      },
      exit: (code, stderrTail) => on.exit(code, stderrTail),
    });
  };
}

async function waitFor(pred: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 判別共用体を type で絞る（TS が自動では絞れないので as で返す） */
function evOf<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((e) => e.type === type) as Extract<RunEvent, { type: T }>[];
}

const EXAMPLES = new URL("../../../examples/config/", import.meta.url);
const KINDS = KindsFile.parse(parse(readFileSync(new URL("kinds.yaml", EXAMPLES), "utf8"))).kinds;
const WORKERS = WorkersFile.parse({
  workers: {
    w1: { runner: "claude", model: "haiku", max_parallel: 1, billing: "internal" },
    woc: { runner: "opencode", model: "strata/qwen3.8-flash-next-iq3_s", max_parallel: 1, billing: "internal" },
  },
}).workers;

interface Fixture {
  exec: LocalExecutor;
  sink: RecordingSink;
  home: string;
  repo: string;
  clock: FakeClock;
  captured: Capture[];
}

/** 部 p1（repo は一時ディレクトリの git リポジトリ、トークン付き）と LocalExecutor を作る */
function makeFixture(opts?: { pmCli?: PmCli; inferenceBaseUrl?: string; worktreeSetup?: string; workerAllowCommands?: string[]; workerPath?: string[]; sink?: RecordingSink }): Fixture {
  const home = tempDir();
  const repo = initRepo();
  mkdirSync(join(home, "tokens"), { recursive: true });
  writeFileSync(join(home, "tokens", "p1.token"), "tok-123\n");
  const project = ProjectConfig.parse({
    project: "p1",
    display_name: "一部",
    repo_path: repo,
    pm: { cli: opts?.pmCli ?? "claude", model: "opus", allow_tools: [] },
    git: { base_branch: "main", pull_request: false, merge_approval: true },
    delegation: { default: "w1", by_kind: {}, fallback: [] },
    kinds_override: {},
    stall_timeout_min: 30,
    milestones: [],
    work_items: [],
    ...(opts?.worktreeSetup !== undefined ? { worktree_setup: opts.worktreeSetup } : {}),
    ...(opts?.workerAllowCommands !== undefined || opts?.workerPath !== undefined
      ? {
          workers: {
            allow_commands: opts?.workerAllowCommands ?? [],
            path: opts?.workerPath ?? [],
          },
        }
      : {}),
  });
  const config = ConfigStore.fromObjects({ kinds: KINDS, workers: WORKERS, projects: [project], home });
  const local: LocalSettings = {
    cli: { claude: FAKE_CLI, agy: FAKE_CLI, opencode: FAKE_CLI },
    port: 8737,
    hosts: ["127.0.0.1"],
    acceptance_timeout_s: 30,
    mcp_url: "http://127.0.0.1:8737/mcp",
    ...(opts?.inferenceBaseUrl !== undefined ? { inference_base_url: opts.inferenceBaseUrl } : {}),
  };
  const sink = opts?.sink ?? new RecordingSink();
  const captured: Capture[] = [];
  const clock = new FakeClock(START);
  const deps: ExecutorDeps = { home, sink, config, local, adapters: ADAPTERS, spawn: makeCapturingSpawn(captured), clock };
  return { exec: new LocalExecutor(deps), sink, home, repo, clock, captured };
}

// ---- 1〜5. PM ラン ----

test("start_run（claude）: new-read.ndjson を出して exit 0 → runStarted・runEvents（run_started 含む）・runExited(0, ok)。--mcp-config と run/<runId>/mcp.json が引数。run ディレクトリは消える", async () => {
  const f = makeFixture();
  const argsFile = join(tempDir(), "args.json");
  setFake({ stdout: "claude/new-read.ndjson", argsFile });
  const runId = newRunId(f.clock);

  f.exec.execute({ type: "start_run", projectId: "p1", runId, prompt: "始めろ" });
  await f.exec.idle();

  assert.equal(f.sink.runStartedCalls.length, 1);
  const started = f.sink.runStartedCalls[0];
  assert.ok(started);
  assert.equal(started.runId, runId);
  assert.ok(started.pid > 0);

  assert.equal(f.sink.runEventsCalls.length >= 1, true);
  const events = f.sink.runEventsCalls.flatMap((c) => c.events);
  assert.equal(events[0]?.seq, 0);
  const rs = evOf(events, "run_started")[0];
  assert.ok(rs);
  assert.equal(rs.session_id, "97e1c40e-e60d-4b57-b5fe-0a5c235be3b0");
  assert.ok(evOf(events, "assistant_text").some((e) => e.text === "hello ringi"));

  assert.equal(f.sink.runExitedCalls.length, 1);
  const ex = f.sink.runExitedCalls[0];
  assert.ok(ex);
  assert.equal(ex.runId, runId);
  assert.equal(ex.exitCode, 0);
  assert.equal(ex.exit.kind, "ok");

  const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
  assert.ok(args.includes("--mcp-config"), `--mcp-config がない: ${JSON.stringify(args)}`);
  assert.ok(args.includes(join(f.home, "run", runId, "mcp.json")), `mcp.json のパスがない: ${JSON.stringify(args)}`);
  assert.ok(!existsSync(join(f.home, "run", runId)), "run ディレクトリが残っている");
});

test("resume_with_decision: 引数に --resume <sessionId> が入る", async () => {
  const f = makeFixture();
  const argsFile = join(tempDir(), "args.json");
  setFake({ lines: ["not-json"], argsFile });
  const runId = newRunId(f.clock);

  f.exec.execute({ type: "resume_with_decision", projectId: "p1", runId, sessionId: "sess-42", prompt: "承認済み" });
  await f.exec.idle();

  const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
  assert.ok(args.includes("--resume"), `--resume がない: ${JSON.stringify(args)}`);
  assert.ok(args.includes("sess-42"), `sessionId がない: ${JSON.stringify(args)}`);
  assert.equal(f.sink.runExitedCalls[0]?.exit.kind, "ok");
});

test("start_run（agy）: 起動前に .git/info/exclude へ .agents/ を追記する", async () => {
  const f = makeFixture({ pmCli: "agy" });
  setFake({ lines: ["not-json"] });
  const runId = newRunId(f.clock);

  f.exec.execute({ type: "start_run", projectId: "p1", runId, prompt: "始めろ" });
  await f.exec.idle();

  const exclude = readFileSync(join(f.repo, ".git", "info", "exclude"), "utf8");
  assert.ok(exclude.split("\n").includes(".agents/"), `exclude に .agents/ がない: ${JSON.stringify(exclude)}`);
});

test("pause: sleepMs 中に pause を送ると runExited の exitCode が 130", async () => {
  const f = makeFixture();
  setFake({ lines: ["ready"], sleepMs: 5000 });
  const runId = newRunId(f.clock);

  f.exec.execute({ type: "start_run", projectId: "p1", runId, prompt: "始めろ" });
  await waitFor(() => f.captured[0]?.lines.includes("ready") ?? false, "偽 CLI の ready 出力");
  f.exec.execute({ type: "pause", projectId: "p1", runId });
  await f.exec.idle();

  assert.equal(f.sink.runExitedCalls.length, 1);
  const ex = f.sink.runExitedCalls[0];
  assert.ok(ex);
  assert.equal(ex.runId, runId);
  assert.equal(ex.exitCode, 130);
});

test("start_run（agy）: exit 3 と quota.stderr.txt 相当の stderr → runExited の exitClass が quota", async () => {
  const f = makeFixture({ pmCli: "agy" });
  const stderr = readFileSync(new URL("fixtures/agy/quota.stderr.txt", import.meta.url), "utf8");
  setFake({ stderr, exit: 3 });
  const runId = newRunId(f.clock);

  f.exec.execute({ type: "start_run", projectId: "p1", runId, prompt: "始めろ" });
  await f.exec.idle();

  assert.equal(f.sink.runExitedCalls.length, 1);
  const ex = f.sink.runExitedCalls[0];
  assert.ok(ex);
  assert.equal(ex.exitCode, 3);
  assert.equal(ex.exit.kind, "quota");
});

// ---- 6〜12. ジョブ ----

/** start_job コマンドの組み立て（w1=claude・woc=opencode） */
function jobCmd(
  jobId: string,
  over?: { worker?: string; permissions?: "read_only" | "write_scoped"; input?: Partial<DelegateInput> },
) {
  return {
    type: "start_job" as const,
    projectId: "p1",
    jobId,
    attempt: 1,
    worker: over?.worker ?? "w1",
    kind: "implement",
    permissions: over?.permissions ?? "write_scoped",
    input: delegateInput({ kind: "implement", scope: { paths: ["src/"] }, ...over?.input }),
    prompt: "src/a.ts を直せ",
  };
}

test("start_job（write_scoped・scope src/・src/a.ts を書く）: jobStarted（branch ringi/<jobId>）・jobFinished(ok) と branch・diffStat。worktree は消え、ブランチにコミットがある", async () => {
  const f = makeFixture();
  setFake({ write: [{ path: "src/a.ts", content: "export const a = 42;\n" }] });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId));
  await f.exec.idle();

  const started = f.sink.jobStartedCalls[0];
  assert.ok(started);
  assert.equal(started.jobId, jobId);
  assert.ok(started.pid > 0);
  assert.equal(started.path, join(f.home, "worktrees", "p1", jobId));
  assert.equal(started.branch, `ringi/${jobId}`);

  assert.equal(f.sink.jobFinishedCalls.length, 1);
  const done = f.sink.jobFinishedCalls[0];
  assert.ok(done);
  assert.equal(done.jobId, jobId);
  assert.equal(done.outcome.ok, true);
  assert.equal(done.outcome.branch, `ringi/${jobId}`);
  assert.match(done.outcome.diffStat ?? "", /src\/a\.ts/);

  assert.ok(!existsSync(started.path), "worktree が残っている");
  assert.match(git(["-C", f.repo, "branch", "--list", `ringi/${jobId}`]), /ringi\//);
  const subject = git(["-C", f.repo, "log", "-1", "--format=%s", `ringi/${jobId}`]).trim();
  assert.ok(subject.startsWith(`ringi: ${jobId}`), `コミットメッセージが違う: ${subject}`);
});

test("start_job（read_only・偽 CLI がファイルを書く）: jobFinished が write_in_read_only で失敗。message にファイル名。worktree は消える", async () => {
  const f = makeFixture();
  setFake({ write: [{ path: "src/a.ts", content: "x\n" }] });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId, { permissions: "read_only" }));
  await f.exec.idle();

  assert.equal(f.sink.jobFinishedCalls.length, 1);
  const done = f.sink.jobFinishedCalls[0];
  assert.ok(done);
  assert.equal(done.outcome.ok, false);
  assert.equal(done.outcome.failure, "write_in_read_only");
  assert.match(done.outcome.message ?? "", /src\/a\.ts/);
  assert.ok(!existsSync(join(f.home, "worktrees", "p1", jobId)), "worktree が残っている");
});

test("start_job（write_scoped・scope src/ に対し docs/x.md を書く）: jobFinished が out_of_scope で失敗。message に docs/x.md", async () => {
  const f = makeFixture();
  setFake({ write: [{ path: "docs/x.md", content: "x\n" }] });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId));
  await f.exec.idle();

  const done = f.sink.jobFinishedCalls[0];
  assert.ok(done);
  assert.equal(done.outcome.ok, false);
  assert.equal(done.outcome.failure, "out_of_scope");
  assert.match(done.outcome.message ?? "", /docs\/x\.md/);
});

test("start_job（test_command test -f src/b.ts）: 書かなければ test_failed と testResult.passed false。書けば ok と testResult.passed true", async () => {
  // src/a.ts は initRepo で最初からあるので、新しく作る src/b.ts で確かめる
  const acceptance = { criteria: ["src/b.ts が存在すること"], test_command: "test -f src/b.ts" };

  // 書かない → test_failed
  {
    const f = makeFixture();
    setFake({});
    const jobId = newJobId(f.clock);
    f.exec.execute(jobCmd(jobId, { input: { acceptance } }));
    await f.exec.idle();

    const done = f.sink.jobFinishedCalls[0];
    assert.ok(done);
    assert.equal(done.outcome.ok, false);
    assert.equal(done.outcome.failure, "test_failed");
    assert.equal(done.outcome.testResult?.passed, false);
  }

  // 書く → ok
  {
    const f = makeFixture();
    setFake({ write: [{ path: "src/b.ts", content: "ok\n" }] });
    const jobId = newJobId(f.clock);
    f.exec.execute(jobCmd(jobId, { input: { acceptance } }));
    await f.exec.idle();

    const done = f.sink.jobFinishedCalls[0];
    assert.ok(done);
    assert.equal(done.outcome.ok, true);
    assert.equal(done.outcome.testResult?.passed, true);
  }
});

test("start_job（opencode）: opencode.json の provider に inference_base_url が入る。OPENCODE_CONFIG は子プロセスに届く", async () => {
  const url = "http://127.0.0.1:19999/v1";
  const f = makeFixture({ inferenceBaseUrl: url });
  setFake({ lines: ["$OPENCODE_CONFIG"] });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId, { worker: "woc", permissions: "read_only" }));
  await f.exec.idle();

  const cap = f.captured[0];
  assert.ok(cap);
  const cfgPath = cap.cl.env["OPENCODE_CONFIG"];
  assert.ok(cfgPath, "cl.env に OPENCODE_CONFIG がない");
  assert.ok(cap.lines.includes(cfgPath), `子に出た OPENCODE_CONFIG の値が違う: ${JSON.stringify(cap.lines)}`);

  const file = cap.cl.files.find((x) => x.path.endsWith("opencode.json"));
  assert.ok(file, "cl.files に opencode.json がない");
  const cfg = JSON.parse(file.content) as { provider?: Record<string, { options?: { baseURL?: string } }> };
  assert.equal(cfg.provider?.["strata"]?.options?.baseURL, url);
});

test("start_job の実行中に cancel(jobId): jobFinished は呼ばれず、worktree は消える", async () => {
  const f = makeFixture();
  setFake({ lines: ["ready"], sleepMs: 5000 });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId));
  await waitFor(() => f.captured[0]?.lines.includes("ready") ?? false, "偽 CLI の ready 出力");
  f.exec.execute({ type: "cancel", projectId: "p1", jobId });
  await f.exec.idle();

  assert.equal(f.sink.jobFinishedCalls.length, 0, "cancel 後に jobFinished が呼ばれた");
  assert.ok(!existsSync(join(f.home, "worktrees", "p1", jobId)), "worktree が残っている");
});

test("start_job（知らないワーカー）: jobFinished が crash で unknown worker: ghost を出す", async () => {
  const f = makeFixture();
  setFake({});
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId, { worker: "ghost" }));
  await f.exec.idle();

  assert.equal(f.sink.jobFinishedCalls.length, 1);
  const done = f.sink.jobFinishedCalls[0];
  assert.ok(done);
  assert.equal(done.outcome.ok, false);
  assert.equal(done.outcome.failure, "crash");
  assert.equal(done.outcome.message, "unknown worker: ghost");
});

// ---- 13. main ----

/** 127.0.0.1 で空きポートを1つ得る */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address() as AddressInfo;
      s.close(() => resolve(addr.port));
    });
  });
}

test("main: 一時 home に examples/config をコピーし local.yaml に空きポートを書いて起動。GET /api/projects が 200、close できる", async () => {
  const home = tempDir();
  copyFileSync(new URL("kinds.yaml", EXAMPLES), join(home, "kinds.yaml"));
  copyFileSync(new URL("workers.yaml", EXAMPLES), join(home, "workers.yaml"));
  mkdirSync(join(home, "projects"));
  copyFileSync(new URL("projects/stepfret.yaml", EXAMPLES), join(home, "projects", "stepfret.yaml"));
  const port = await freePort();
  writeFileSync(join(home, "local.yaml"), `port: ${port}\n`);

  const app = await main({ RINGI_HOME: home });
  try {
    assert.equal(app.port, port);
    const res = await fetch(`http://127.0.0.1:${port}/api/projects`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as unknown;
    assert.ok(Array.isArray(body), `projects の配列ではない: ${JSON.stringify(body)}`);
  } finally {
    await app.close();
  }
});

// ---- T11: worktree_setup（CLI を起動する前に worktree で実行する準備コマンド） ----

test("T11-6: worktree_setup（pwd > setup.txt）は worktree の中で実行される。setup.txt の中身は worktree のパス。jobFinished は ok", async () => {
  const setupTxt = join(tempDir(), "setup.txt");
  const f = makeFixture({ worktreeSetup: `pwd > ${setupTxt}` });
  setFake({ write: [{ path: "src/a.ts", content: "export const a = 43;\n" }] });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId));
  await f.exec.idle();

  assert.equal(f.sink.jobFinishedCalls.length, 1);
  const done = f.sink.jobFinishedCalls[0];
  assert.ok(done);
  assert.equal(done.outcome.ok, true, `jobFinished が ok でない: ${JSON.stringify(done.outcome)}`);

  const wtPath = join(f.home, "worktrees", "p1", jobId);
  const content = readFileSync(setupTxt, "utf8").trim();
  assert.equal(content, wtPath, `setup.txt の中身が worktree のパスでない: ${content}`);
});

test("T11-7: worktree_setup が失敗（echo boom; exit 3）→ jobStarted は呼ばれず、jobFinished は crash で message は worktree_setup failed: で始まり boom を含む。worktree は消える", async () => {
  const f = makeFixture({ worktreeSetup: "echo boom; exit 3" });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId));
  await f.exec.idle();

  assert.equal(f.sink.jobStartedCalls.length, 0, "jobStarted が呼ばれた");
  assert.equal(f.sink.jobFinishedCalls.length, 1);
  const done = f.sink.jobFinishedCalls[0];
  assert.ok(done);
  assert.equal(done.outcome.ok, false);
  assert.equal(done.outcome.failure, "crash");
  const message = done.outcome.message ?? "";
  assert.ok(message.startsWith("worktree_setup failed:"), `message が worktree_setup failed: で始まらない: ${message}`);
  assert.ok(message.includes("boom"), `message に boom がない: ${message}`);
  assert.ok(!existsSync(join(f.home, "worktrees", "p1", jobId)), "worktree が残っている");
});

// ---- T14: ワーカーに許すコマンド（部の workers.allow_commands、ADR-051） ----

test("T14-5: 部 workers.allow_commands [cmake, ls] の opencode ワーカー write_scoped ジョブは、opencode.json の agent.ringi.permission.bash に git status *・pwd *・cmake * が allow で入り、ls のキーは1つだけ。同じ部の read_only ジョブは agent.ringi.permission.bash が deny", async () => {
  const f = makeFixture({ workerAllowCommands: ["cmake", "ls"] });
  setFake({});
  const writeJobId = newJobId(f.clock);
  const readJobId = newJobId(f.clock);

  f.exec.execute(jobCmd(writeJobId, { worker: "woc" }));
  await f.exec.idle();
  f.exec.execute(jobCmd(readJobId, { worker: "woc", permissions: "read_only" }));
  await f.exec.idle();

  assert.equal(f.captured.length, 2, `起動した CLI が2つでない: ${f.captured.length}`);

  // write_scoped: 読むだけのコマンド + cmake が allow。ls は重複しない
  const writeCap = f.captured[0];
  assert.ok(writeCap);
  const writeFile = writeCap.cl.files.find((x) => x.path.endsWith("opencode.json"));
  assert.ok(writeFile, "write_scoped の cl.files に opencode.json がない");
  const writeCfg = JSON.parse(writeFile.content) as {
    agent?: { ringi?: { permission?: { bash?: string | Record<string, string> } } };
  };
  const writeBash = writeCfg.agent?.ringi?.permission?.bash;
  assert.equal(typeof writeBash, "object", "write_scoped の agent.ringi.permission.bash がオブジェクトでない");
  const bash = writeBash as Record<string, string>;
  assert.equal(bash["git status *"], "allow", `git status * が allow でない: ${JSON.stringify(bash)}`);
  assert.equal(bash["pwd *"], "allow", `pwd * が allow でない: ${JSON.stringify(bash)}`);
  assert.equal(bash["cmake *"], "allow", `cmake * が allow でない: ${JSON.stringify(bash)}`);
  assert.equal(Object.keys(bash).filter((k) => k === "ls").length, 1, `ls のキーが重複している: ${JSON.stringify(Object.keys(bash))}`);

  // read_only: bash は文字列 deny
  const readCap = f.captured[1];
  assert.ok(readCap);
  const readFile = readCap.cl.files.find((x) => x.path.endsWith("opencode.json"));
  assert.ok(readFile, "read_only の cl.files に opencode.json がない");
  const readCfg = JSON.parse(readFile.content) as {
    agent?: { ringi?: { permission?: { bash?: string | Record<string, string> } } };
  };
  assert.equal(readCfg.agent?.ringi?.permission?.bash, "deny", "read_only の agent.ringi.permission.bash が deny でない");
});

// ---- T15: workers.path を worktree_setup・CLI・test_command の PATH の前に足す（ADR-052） ----

test("T15-4: workers.path [\"/opt/t15\", \"~/t15\"] の部で、worktree_setup・偽 CLI の $PATH 行・test_command の output_tail のどれもが /opt/t15:<homedir>/t15: で始まる", async () => {
  const setupTxt = join(tempDir(), "setup.txt");
  const f = makeFixture({
    workerPath: ["/opt/t15", "~/t15"],
    worktreeSetup: `printf %s "$PATH" > ${setupTxt}`,
  });
  setFake({ lines: ["$PATH"] });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId, {
    input: { acceptance: { criteria: ["PATH がワーカーのパスで始まること"], test_command: 'printf %s "$PATH"' } },
  }));
  await f.exec.idle();

  const prefix = `/opt/t15:${join(homedir(), "t15")}:`;

  const done = f.sink.jobFinishedCalls[0];
  assert.ok(done);
  assert.equal(done.outcome.ok, true, `jobFinished が ok でない: ${JSON.stringify(done.outcome)}`);

  const setupContent = readFileSync(setupTxt, "utf8");
  assert.ok(setupContent.startsWith(prefix), `setup.txt が ${prefix} で始まらない: ${JSON.stringify(setupContent)}`);

  const cap = f.captured[0];
  assert.ok(cap);
  const pathLine = cap.lines.find((l) => l.startsWith(prefix));
  assert.ok(pathLine, `偽 CLI の出力に ${prefix} で始まる行がない: ${JSON.stringify(cap.lines)}`);

  const tail = done.outcome.testResult?.output_tail ?? "";
  assert.ok(tail.startsWith(prefix), `testResult.output_tail が ${prefix} で始まらない: ${JSON.stringify(tail)}`);
});

test("T15-5: workers.path を省いた同じジョブでは、偽 CLI の $PATH 行が process.env.PATH と同じで /opt/t15 を含まない", async () => {
  const f = makeFixture();
  setFake({ lines: ["$PATH"] });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId, {
    input: { acceptance: { criteria: ["PATH がそのままであること"], test_command: 'printf %s "$PATH"' } },
  }));
  await f.exec.idle();

  const cap = f.captured[0];
  assert.ok(cap);
  const expected = process.env.PATH ?? "";
  assert.ok(cap.lines.includes(expected), `偽 CLI の出力に process.env.PATH の行がない: ${JSON.stringify(cap.lines)}`);
  assert.ok(!cap.lines.some((l) => l.includes("/opt/t15")), `出力に /opt/t15 が入っている: ${JSON.stringify(cap.lines)}`);
});

// ---- T17: 報告は worktree を消した後、再試行の前の片付け、stderr の末尾 ----

/** jobFinished を呼ぶ時点で先に check を走らせる（worktree が既に消えているはず） */
class FinishCheckSink extends RecordingSink {
  check: (() => void) | undefined;
  jobFinished(jobId: string, outcome: JobOutcome): void {
    this.check?.();
    super.jobFinished(jobId, outcome);
  }
}

// T17 ケース1
test("T17-1: jobFinished を呼ぶ時点で worktree ディレクトリが消えており git worktree list にもそのパスがない。失敗するジョブ（偽 CLI が exit 1）でも同じ", async () => {
  for (const fake of [
    { write: [{ path: "src/a.ts", content: "export const a = 42;\n" }] },
    { exit: 1 },
  ]) {
    const sink = new FinishCheckSink();
    const f = makeFixture({ sink });
    setFake(fake);
    const jobId = newJobId(f.clock);
    const wtPath = join(f.home, "worktrees", "p1", jobId);
    let checked = 0;
    sink.check = () => {
      checked += 1;
      assert.ok(!existsSync(wtPath), `jobFinished の時点で worktree が残っている: ${wtPath}`);
      const list = git(["-C", f.repo, "worktree", "list", "--porcelain"]);
      assert.ok(!list.includes(wtPath), `jobFinished の時点で worktree list にパスがある:\n${list}`);
    };

    f.exec.execute(jobCmd(jobId));
    await f.exec.idle();

    assert.equal(checked, 1, `jobFinished が1回呼ばれていない: ${checked}`);
    assert.equal(f.sink.jobFinishedCalls.length, 1);
  }
});

/** 1回目の jobFinished の中で（同期で）同じ jobId の start_job をもう一度送る（再試行を模す） */
class RetryOnFinishSink extends RecordingSink {
  retry: (() => void) | undefined;
  jobFinished(jobId: string, outcome: JobOutcome): void {
    super.jobFinished(jobId, outcome);
    if (this.jobFinishedCalls.length === 1) this.retry?.();
  }
}

// T17 ケース2
test("T17-2: 1回目の jobFinished の中で同じ jobId の start_job を同期で再送する。2回目の jobFinished は ok で、message に already used by worktree を含まない", async () => {
  const sink = new RetryOnFinishSink();
  // 報告が片付けより前の実装では、1回目の worktree が残ったまま同じブランチで作ろうとして衝突する
  const f = makeFixture({ sink });
  setFake({});
  const jobId = newJobId(f.clock);
  sink.retry = () => f.exec.execute(jobCmd(jobId));

  f.exec.execute(jobCmd(jobId));
  await f.exec.idle();

  assert.equal(f.sink.jobFinishedCalls.length, 2, `jobFinished が2回呼ばれていない: ${f.sink.jobFinishedCalls.length}`);
  const second = f.sink.jobFinishedCalls[1];
  assert.ok(second);
  assert.ok(
    !(second.outcome.message ?? "").includes("already used by worktree"),
    `2回目が worktree の衝突で失敗している: ${JSON.stringify(second.outcome)}`,
  );
  assert.equal(second.outcome.ok, true, `2回目が ok でない: ${JSON.stringify(second.outcome)}`);
});

// T17 ケース3
test("T17-3: 偽 CLI が stderr に line1・boom を書いて exit 1 → jobFinished は crash、message は boom、stderrTail に boom を含む", async () => {
  const f = makeFixture();
  setFake({ stderr: "line1\nboom\n", exit: 1 });
  const jobId = newJobId(f.clock);

  f.exec.execute(jobCmd(jobId));
  await f.exec.idle();

  const done = f.sink.jobFinishedCalls[0];
  assert.ok(done);
  assert.equal(done.outcome.ok, false);
  assert.equal(done.outcome.failure, "crash");
  assert.equal(done.outcome.message, "boom");
  assert.match(done.outcome.stderrTail ?? "", /boom/);
});
