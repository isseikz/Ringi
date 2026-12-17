// LocalExecutor：ExecutorCommand を実行し、ExecutionSink へ報告する（DESIGN-D4.md §9.4）
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { RunEvent, Runner } from "@ringi/core";
import type { Clock } from "../clock.ts";
import type { ConfigCore } from "../control/config-core.ts";
import type { ExecutionSink, Executor, ExecutorCommand, JobFailure, JobOutcome } from "../control/plane.ts";
import { readToken } from "../control/projects.ts";
import type { CliAdapter, CommandLine, ParseContext, RunSpec } from "./adapters/types.ts";
import { WORKER_READ_COMMANDS } from "./adapters/common.ts";
import { runAcceptance } from "./acceptance.ts";
import { expandTilde } from "./local-settings.ts";
import type { LocalSettings } from "./local-settings.ts";
import { spawnCli } from "./process.ts";
import type { Handle } from "./process.ts";
import {
  addWorktree, changedFiles, commitAll, diffStat, ensureExcluded,
  headCommit, outOfScope, removeWorktree,
} from "./worktree.ts";

export interface ExecutorDeps {
  home: string;
  sink: ExecutionSink;
  config: ConfigCore;
  local: LocalSettings;
  adapters: Record<Runner, CliAdapter>;
  spawn?: typeof spawnCli;
  clock: Clock;
}

type PmRunCmd = Extract<ExecutorCommand, { type: "start_run" | "resume_with_decision" | "nudge" }>;
type StartJobCmd = Extract<ExecutorCommand, { type: "start_job" }>;

/** 最後の assistant_text の text（summary）。なければ undefined */
function lastAssistantText(events: RunEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "assistant_text") return e.text;
  }
  return undefined;
}

export class LocalExecutor implements Executor {
  private readonly deps: ExecutorDeps;
  private readonly spawnFn: typeof spawnCli;
  /** 実行中の PM ラン（runId → ハンドル）。終了で消す */
  private readonly runs = new Map<string, Handle>();
  /** 実行中のジョブ（jobId → ハンドル）。終了で消す */
  private readonly jobs = new Map<string, Handle>();
  /** cancel 済みのジョブ。終了時に jobFinished を報告しない */
  private readonly cancelledJobs = new Set<string>();
  /** execute が起こした非同期処理。idle() がこれを待つ */
  private readonly inFlight = new Set<Promise<void>>();

  constructor(deps: ExecutorDeps) {
    this.deps = deps;
    this.spawnFn = deps.spawn ?? spawnCli;
  }

  execute(cmd: ExecutorCommand): void {
    switch (cmd.type) {
      case "start_run":
      case "resume_with_decision":
      case "nudge":
        this.track(this.runPm(cmd));
        break;
      case "pause":
        this.runs.get(cmd.runId)?.interrupt();
        break;
      case "cancel":
        if (cmd.runId !== undefined) this.runs.get(cmd.runId)?.kill();
        if (cmd.jobId !== undefined) {
          this.cancelledJobs.add(cmd.jobId);
          this.jobs.get(cmd.jobId)?.kill();
        }
        break;
      case "start_job":
        this.track(this.runJob(cmd));
        break;
    }
  }

  /** 実行中の PM ラン ID 一覧（Runner 接続時の整合性確認用） */
  activeRunIds(): string[] {
    return [...this.runs.keys()];
  }

  /** 実行中の全部の処理が終わるまで待つ（テスト用） */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight]);
    }
  }

  /** 全部の子プロセスに SIGINT を送り、終わるのを待つ */
  async shutdown(): Promise<void> {
    for (const h of [...this.runs.values(), ...this.jobs.values()]) h.interrupt();
    await this.idle();
  }

  private track(p: Promise<void>): void {
    this.inFlight.add(p);
    p.finally(() => this.inFlight.delete(p)).catch(() => undefined);
  }

  /** 起動して行を流し、終了を待つプロミスを返す */
  private spawn(
    cl: CommandLine,
    cwd: string,
    onLine: (line: string) => void,
  ): { handle: Handle; finished: Promise<{ code: number | null; stderr: string }> } {
    let handle!: Handle;
    const finished = new Promise<{ code: number | null; stderr: string }>((resolve) => {
      handle = this.spawnFn(cl, cwd, {
        line: onLine,
        exit: (code, stderrTail) => resolve({ code, stderr: stderrTail }),
      });
    });
    return { handle, finished };
  }

  private makeCtx(projectId: string, execution: { runId?: string; jobId?: string }, model: string): ParseContext {
    let seq = 0;
    return {
      projectId,
      ...execution,
      nextSeq: () => seq++,
      now: () => this.deps.clock.now(),
      model,
      state: {},
    };
  }

  // ── PM ラン ────────────────────────────────────────────

  private async runPm(cmd: PmRunCmd): Promise<void> {
    const { home, sink, config, local } = this.deps;
    const project = config.project(cmd.projectId);
    if (!project) {
      sink.runExited(cmd.runId, null, { kind: "crash", message: `project config not found on runner: ${cmd.projectId}` });
      return;
    }
    const runner = project.pm.cli;
    const adapter = this.deps.adapters[runner];
    const runDir = join(home, "run", cmd.runId);
    const spec: RunSpec = {
      projectId: cmd.projectId,
      executionId: cmd.runId,
      cwd: project.repo_path,
      model: project.pm.model,
      prompt: cmd.prompt,
      ...(cmd.type === "start_run" ? {} : { resumeSessionId: cmd.sessionId }),
      permissions: { mode: "write_scoped", writePaths: [], allowTools: project.pm.allow_tools, allowRingiMcp: true },
      mcp: { url: local.mcp_url, token: readToken(home, cmd.projectId) },
      runDir,
    };
    let exited = false;
    try {
      if (runner === "agy") await ensureExcluded(project.repo_path, ".agents/");
      const cl = adapter.build(spec);
      cl.cmd = local.cli[runner] ?? cl.cmd;
      const events: RunEvent[] = [];
      const ctx = this.makeCtx(cmd.projectId, { runId: cmd.runId }, project.pm.model);
      const { handle, finished } = this.spawn(cl, project.repo_path, (line) => {
        const evs = adapter.parseLine(line, ctx);
        if (evs.length > 0) {
          events.push(...evs);
          sink.runEvents(cmd.runId, evs);
        }
      });
      this.runs.set(cmd.runId, handle);
      sink.runStarted(cmd.runId, handle.pid);
      const { code, stderr } = await finished;
      this.runs.delete(cmd.runId);
      exited = true;
      sink.runExited(cmd.runId, code, adapter.classifyExit(code, stderr, events));
    } catch (e) {
      // 起動前の失敗（トークンが読めない など）も終了として報告し、ランを閉じさせる
      if (!exited) sink.runExited(cmd.runId, null, { kind: "crash", message: e instanceof Error ? e.message : String(e) });
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  }

  // ── ジョブ ─────────────────────────────────────────────

  private async runJob(cmd: StartJobCmd): Promise<void> {
    const { home, sink, config, local } = this.deps;
    const { projectId, jobId } = cmd;
    const project = config.project(projectId);
    const worker = config.worker(cmd.worker);
    if (!project || !worker) {
      sink.jobFinished(jobId, { ok: false, failure: "crash", message: `unknown worker: ${cmd.worker}` });
      return;
    }
    const adapter = this.deps.adapters[worker.runner];
    const wtPath = join(home, "worktrees", projectId, jobId);
    const runDir = join(home, "run", jobId);
    const branch = cmd.permissions === "write_scoped" ? `ringi/${jobId}` : undefined;
    const ref = cmd.kind === "review" && cmd.input.target_branch !== undefined ? cmd.input.target_branch : "HEAD";
    // 部の workers.path を PATH の前に足す（ADR-052）。空なら何も足さない
    const pathEnv = project.workers.path.length > 0
      ? [...project.workers.path.map(expandTilde), process.env.PATH ?? ""].join(":")
      : undefined;
    let outcome: JobOutcome | undefined;
    try {
      await addWorktree(project.repo_path, wtPath, ref, branch);
      const base = await headCommit(wtPath);
      // worktree を作っている間に cancel された（報告はしない。worktree は finally で消す）
      if (this.cancelledJobs.delete(jobId)) return;

      // 準備コマンド（ADR-045）: CLI を起動する前に worktree の中で実行する
      if (project.worktree_setup !== undefined) {
        const setup = await runAcceptance(
          project.worktree_setup,
          wtPath,
          local.acceptance_timeout_s * 1000,
          pathEnv !== undefined ? { PATH: pathEnv } : undefined,
        );
        // 準備の間に cancel されたら何も報告しない
        if (this.cancelledJobs.delete(jobId)) return;
        if (!setup.passed) {
          outcome = {
            ok: false,
            failure: "crash",
            message: `worktree_setup failed: ${setup.output_tail.slice(-500)}`,
          };
          return;
        }
      }

      const testCommand = cmd.permissions === "write_scoped" ? cmd.input.acceptance.test_command : undefined;
      const allowTools: string[] = [];
      if (testCommand !== undefined) {
        if (worker.runner === "claude") allowTools.push(`Bash(${testCommand}:*)`);
        else if (worker.runner === "opencode") allowTools.push(testCommand);
      }
      // 書き込みのある課のワーカーには読むだけのコマンドと部の allow_commands を許す（ADR-051、重複は先に出た順で1つ）
      const allowCommands = cmd.permissions === "write_scoped"
        ? [...new Set([...WORKER_READ_COMMANDS, ...project.workers.allow_commands])]
        : [];
      const spec: RunSpec = {
        projectId,
        executionId: jobId,
        cwd: wtPath,
        model: worker.model,
        prompt: cmd.prompt,
        permissions: { mode: cmd.permissions, writePaths: cmd.input.scope.paths, allowTools, allowCommands, allowRingiMcp: false },
        runDir,
      };
      if (worker.runner === "opencode" && local.inference_base_url !== undefined) {
        spec.inferenceBaseUrl = local.inference_base_url;
      }
      const cl = adapter.build(spec);
      cl.cmd = local.cli[worker.runner] ?? cl.cmd;
      if (pathEnv !== undefined) cl.env = { ...cl.env, PATH: pathEnv };

      const events: RunEvent[] = [];
      let stdoutTail = "";
      const ctx = this.makeCtx(projectId, { jobId }, worker.model);
      const { handle, finished } = this.spawn(cl, wtPath, (line) => {
        if (line.trim() !== "") stdoutTail = (stdoutTail + "\n" + line).slice(-1000);
        const evs = adapter.parseLine(line, ctx);
        if (evs.length > 0) {
          events.push(...evs);
          sink.jobEvents(jobId, evs);
        }
      });
      this.jobs.set(jobId, handle);
      sink.jobStarted(jobId, handle.pid, wtPath, branch);
      const { code, stderr } = await finished;
      this.jobs.delete(jobId);
      // cancel 済みなら jobFinished を報告しない
      if (!this.cancelledJobs.delete(jobId)) {
        const hasErrEvent = events.some((e) => e.type === "error");
        const diagTail = stderr.trim() !== "" ? stderr : (!hasErrEvent && code !== 0 ? stdoutTail : "");
        outcome = await this.finishJob(cmd, adapter, wtPath, base, branch, events, code, diagTail, pathEnv);
      }
    } catch (e) {
      outcome = { ok: false, failure: "crash", message: e instanceof Error ? e.message : String(e) };
    } finally {
      await removeWorktree(project.repo_path, wtPath);
      rmSync(runDir, { recursive: true, force: true });
      // 報告は worktree を消した後にする（jobFinished の中で再試行が同じ jobId を使っても衝突しない）
      if (outcome !== undefined) sink.jobFinished(jobId, outcome);
    }
  }

  /** 終了後の判定と jobFinished の報告（DESIGN-D4.md §9.4 手順6〜8） */
  private async finishJob(
    cmd: StartJobCmd,
    adapter: CliAdapter,
    wtPath: string,
    base: string,
    branch: string | undefined,
    events: RunEvent[],
    code: number | null,
    stderr: string,
    pathEnv?: string,
  ): Promise<JobOutcome> {
    const { local } = this.deps;
    const { jobId } = cmd;
    const summary = lastAssistantText(events);
    const testCommand = cmd.permissions === "write_scoped" ? cmd.input.acceptance.test_command : undefined;
    let failure: { kind: JobFailure; message?: string } | undefined;
    let testResult: { passed: boolean; output_tail: string } | undefined;
    let diff: string | undefined;

    const exitClass = adapter.classifyExit(code, stderr, events);
    if (exitClass.kind !== "ok") {
      failure = {
        kind: exitClass.kind,
        ...(exitClass.kind === "crash" ? { message: exitClass.message } : {}),
      };
    } else {
      const files = await changedFiles(wtPath);
      if (cmd.permissions === "read_only" && files.length > 0) {
        failure = { kind: "write_in_read_only", message: files.slice(0, 5).join(",") };
      } else if (cmd.permissions === "write_scoped" && cmd.input.scope.paths.length > 0) {
        const bad = outOfScope(files, cmd.input.scope.paths);
        if (bad.length > 0) failure = { kind: "out_of_scope", message: bad.slice(0, 5).join(",") };
      }
      if (failure === undefined && cmd.permissions === "write_scoped") {
        await commitAll(wtPath, `ringi: ${jobId} ${cmd.input.task.slice(0, 50)}`);
        diff = await diffStat(wtPath, base);
      }
      if (failure === undefined && testCommand !== undefined) {
        testResult = await runAcceptance(
          testCommand,
          wtPath,
          local.acceptance_timeout_s * 1000,
          pathEnv !== undefined ? { PATH: pathEnv } : undefined,
        );
        if (!testResult.passed) failure = { kind: "test_failed" };
      }
    }

    const outcome: JobOutcome = {
      ok: failure === undefined,
      ...(failure !== undefined
        ? { failure: failure.kind, ...(failure.message !== undefined ? { message: failure.message } : {}) }
        : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(diff !== undefined ? { diffStat: diff } : {}),
      ...(testResult !== undefined ? { testResult } : {}),
      ...(exitClass.kind === "crash" && stderr !== "" ? { stderrTail: stderr.slice(-1000) } : {}),
    };
    return outcome;
  }
}
