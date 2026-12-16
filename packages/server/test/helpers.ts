// T4 以降の ControlPlane テスト共通のヘルパー。FakeExecutor・FakeClock・makePlane・sessionEvent
import { after } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parse } from "yaml";
import { KindsFile, WorkersFile } from "@ringi/core";
import type { DelegateInput, ProjectConfig, RunEvent } from "@ringi/core";
import type { Clock } from "../src/clock.ts";
import { EventBus } from "../src/control/bus.ts";
import { ConfigStore } from "../src/control/config-store.ts";
import { openDb } from "../src/control/db.ts";
import { syncProjects } from "../src/control/projects.ts";
import { ControlPlane } from "../src/control/plane.ts";
import type { Executor, ExecutorCommand } from "../src/control/plane.ts";

/** makePlane の開始時刻 */
export const START = "2026-10-18T09:00:00.000Z";

export class FakeClock implements Clock {
  private t: number;
  constructor(iso: string) {
    this.t = Date.parse(iso);
  }
  now(): string {
    return new Date(this.t).toISOString();
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(iso: string): void {
    this.t = Date.parse(iso);
  }
}

export class FakeExecutor implements Executor {
  commands: ExecutorCommand[] = [];
  execute(cmd: ExecutorCommand): void {
    this.commands.push(cmd);
  }
}

const EXAMPLES = new URL("../../../examples/config/", import.meta.url);

const DEFAULT_PROJECT: ProjectConfig = {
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
  milestones: [],
  work_items: [],
};

export interface PlaneFixture {
  plane: ControlPlane;
  db: DatabaseSync;
  clock: FakeClock;
  exec: FakeExecutor;
  bus: EventBus;
  config: ConfigStore;
  home: string;
}

const homes: string[] = [];

// テストファイルの終了時に makePlane が作った一時ディレクトリを全部消す
after(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

/** openDb(":memory:") + examples/config の kinds/workers + 既定の部 p1（cli claude）で ControlPlane を作る */
export function makePlane(opts?: { projects?: ProjectConfig[] }): PlaneFixture {
  const db = openDb(":memory:");
  const clock = new FakeClock(START);
  const bus = new EventBus();
  const exec = new FakeExecutor();
  const kinds = KindsFile.parse(parse(readFileSync(new URL("kinds.yaml", EXAMPLES), "utf8"))).kinds;
  const workers = WorkersFile.parse(parse(readFileSync(new URL("workers.yaml", EXAMPLES), "utf8"))).workers;
  const home = mkdtempSync(join(tmpdir(), "ringi-plane-"));
  homes.push(home);
  const config = ConfigStore.fromObjects({
    kinds,
    workers,
    projects: opts?.projects ?? [DEFAULT_PROJECT],
    home,
  });
  syncProjects(db, config, clock, home);
  const plane = new ControlPlane({
    db,
    clock,
    config,
    executor: exec,
    bus,
    verifyRepo: (p) => existsSync(join(p, ".git")),
    syncProjects: (d, c, clk) => syncProjects(d, c, clk, home),
  });
  return { plane, db, clock, exec, bus, config, home };
}

/** jobs テスト用の部の設定（default w1、by_kind review→w2、fallback w1 の待ち見込み 600 秒超→w2） */
function jobsProject(id: string, displayName: string): ProjectConfig {
  return {
    ...DEFAULT_PROJECT,
    project: id,
    display_name: displayName,
    delegation: {
      default: "w1",
      by_kind: { review: "w2" },
      fallback: [{ when: { worker: "w1", queue_eta_s_over: 600 }, to: "w2" }],
    },
  };
}

/** T5 のテスト共通の設定：ワーカー w1（max_parallel 1）・w2（max_parallel 2）、部 p1（一部）・p2（二部） */
export function makeJobsPlane(): PlaneFixture {
  const f = makePlane({ projects: [jobsProject("p1", "一部"), jobsProject("p2", "二部")] });
  f.config.putWorkers(WorkersFile.parse({
    workers: {
      w1: { runner: "opencode", model: "model-a", max_parallel: 1, billing: "internal" },
      w2: { runner: "claude", model: "model-b", max_parallel: 2, billing: "contractor" },
    },
  }));
  return f;
}

/** control(start) して出た start_run の runId を返す（run_started も送る） */
export function startRunFor(h: PlaneFixture, projectId: string): string {
  h.plane.control(projectId, "start");
  const cmds = h.exec.commands.filter(
    (c): c is Extract<ExecutorCommand, { type: "start_run" }> => c.type === "start_run" && c.projectId === projectId,
  );
  const cmd = cmds[cmds.length - 1];
  if (!cmd) throw new Error(`${projectId} に対する start_run コマンドがありません`);
  h.plane.runEvents(cmd.runId, [sessionEvent(projectId, cmd.runId, "sess-1")]);
  return cmd.runId;
}

/** DelegateInput のサンプル（kind other、criteria 1件）。over で部分的に上書き */
export function delegateInput(over?: Partial<DelegateInput>): DelegateInput {
  return {
    kind: "other",
    task: "タスクを実行する",
    context: "リリースに必要",
    acceptance: { criteria: ["テストが通ること"] },
    scope: { paths: [] },
    ...over,
  };
}

/** run_started イベント（session_id を運ぶ） */
export function sessionEvent(projectId: string, runId: string, sessionId: string): RunEvent {
  return {
    type: "run_started",
    project_id: projectId,
    run_id: runId,
    seq: 0,
    at: new Date().toISOString(),
    runner: "claude",
    session_id: sessionId,
    model: "opus",
  };
}
