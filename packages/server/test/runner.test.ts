// D7 M3 テスト：RemoteRunnerHub ⇄ Local Runner のコマンド・報告・設定同期・ローカル MCP 中継・画像添付
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import type { ProjectConfig } from "@ringi/core";
import { MemoryBlobStore } from "../src/control/blob-store.ts";
import { EventBus } from "../src/control/bus.ts";
import { ConfigCore } from "../src/control/config-core.ts";
import { openDb } from "../src/control/db.ts";
import { ControlPlane, type ExecutionSink, type ExecutorCommand } from "../src/control/plane.ts";
import { syncProjectsDb } from "../src/control/projects-db.ts";
import { RemoteRunnerHub } from "../src/control/runner-protocol.ts";
import { startLocalRunner } from "../src/local/runner.ts";
import { FakeClock, sessionEvent, START } from "./helpers.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ringi-rnr-"));
  dirs.push(d);
  return d;
}

test("RemoteRunnerHub と LocalRunner が config_sync・cmd・sink・ローカル MCP 中継（画像添付込み）を往復できる", async () => {
  const repoDir = tempDir();
  writeFileSync(join(repoDir, "screen.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  const runnerHome = tempDir();

  const db = openDb(":memory:");
  const clock = new FakeClock(START);
  const bus = new EventBus();
  const config = ConfigCore.fromDb(db, clock);
  const project: ProjectConfig = {
    project: "game",
    display_name: "ゲーム部",
    repo_path: repoDir,
    pm: { cli: "claude", model: "opus", allow_tools: [] },
    git: { base_branch: "main", pull_request: false, merge_approval: true },
    workers: { allow_commands: [], path: [] },
    delegation: { default: "local-qwen", by_kind: {}, fallback: [] },
    kinds_override: {},
    stall_timeout_min: 30,
    approval_policy: "important_all",
    milestones: [{ number: 1, title: "プロトタイプ", state: "open" }],
    work_items: [],
  };
  config.putProject(project);
  syncProjectsDb(db, config, clock);

  const hub = new RemoteRunnerHub();
  const plane = new ControlPlane({
    db,
    clock,
    config,
    executor: hub,
    bus,
    onConfigChange: () => hub.broadcastConfig(),
  });
  hub.attachPlane(plane);

  const { runner: runnerInfo, token } = plane.createRunner("home-linux");
  assert.equal(plane.authenticateRunner(token)?.id, runnerInfo.id);

  const blobs = new MemoryBlobStore();
  const receivedCmds: ExecutorCommand[] = [];
  let capturedSink!: ExecutionSink;

  const runner = await startLocalRunner({
    home: runnerHome,
    cloudUrl: "https://ringi.example.com",
    runnerToken: token,
    mcpPort: -1, // テストでは mcpApp.request() を直接呼ぶ
    clock,
    uploadBlob: (data, ct) => blobs.put(data, ct),
    executorFactory: ({ sink }) => {
      capturedSink = sink;
      return {
        execute: (cmd) => {
          receivedCmds.push(cmd);
        },
      };
    },
    createTransport: (handlers) => {
      hub.connect({
        runnerId: runnerInfo.id,
        send: (data) => handlers.onMessage(data),
      });
      queueMicrotask(() => handlers.onOpen());
      return {
        send: (data) => {
          void hub.handleClientMessage(runnerInfo.id, data);
        },
        close: () => hub.disconnect(runnerInfo.id),
      };
    },
  });

  // 接続完了・config_sync でローカル MCP トークンが生成される
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(plane.listRunners()[0]?.status, "online");
  const localToken = readFileSync(join(runnerHome, "tokens", "game.token"), "utf8").trim();
  assert.ok(localToken.length > 10);

  // ControlPlane で部を開始 → cmd が Local Runner に届く
  plane.control("game", "start");
  assert.equal(receivedCmds.length, 1);
  assert.equal(receivedCmds[0]?.type, "start_run");
  const runId = (receivedCmds[0] as Extract<ExecutorCommand, { type: "start_run" }>).runId;

  // Local Runner の sink から runStarted / runEvents を報告 → ControlPlane に届く
  capturedSink.runStarted(runId, 12345);
  capturedSink.runEvents(runId, [sessionEvent("game", runId, "sess-cloud-1")]);
  await new Promise((r) => setTimeout(r, 10));

  // PM がローカル MCP プロキシへ get_precedents → escalate（画像添付つき）を送る
  const callMcp = async (method: string, params?: unknown) => {
    const res = await runner.mcpApp.request("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${localToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
  };

  const pRes = await callMcp("tools/call", { name: "get_precedents", arguments: { topic: "タイトル" } });
  assert.equal(pRes.result?.isError, false);

  const eRes = await callMcp("tools/call", {
    name: "escalate",
    arguments: {
      question: "タイトル画面これでよい？",
      context: "スクショを確認してほしい",
      options: [
        { id: "A", label: "このまま進める" },
        { id: "B", label: "色を変える" },
      ],
      recommendation: { option_id: "A", rationale: "見やすい", confidence: "high" },
      impact: "project",
      reversible: true,
      blocking: "all",
      precedents_checked: [],
      no_precedent_reason: "初回",
      attachments: [
        { kind: "image", path: "screen.png", caption: "モック" },
        { kind: "preview_url", url: "https://example.com/play", caption: "試遊" },
      ],
    },
  });
  assert.equal(eRes.result?.isError, false);
  const ticketId = eRes.result?.structuredContent?.["ticket_id"] as string;
  assert.equal(ticketId, "T-0001");

  // ControlPlane 側に添付 URL（/api/blobs/...）と preview_url が保存されている
  const ticket = plane.getTicket(ticketId);
  assert.equal(ticket.body.attachments?.length, 2);
  assert.ok(ticket.body.attachments?.[0]?.kind === "image");
  assert.ok(ticket.body.attachments?.[0]?.url.startsWith("/api/blobs/"));

  await runner.close();
  assert.equal(plane.listRunners()[0]?.status, "offline");
  db.close();
});

test("ランナー未接続時に開始・停止された未起動ラン（pid=NULL）が、ランナー接続時の reconcile で自動解消・起動される", async () => {
  const db = openDb(":memory:");
  const clock = new FakeClock(START);
  const bus = new EventBus();
  const config = ConfigCore.fromDb(db, clock);
  config.putProject({
    project: "game",
    display_name: "ゲーム部",
    repo_path: "/tmp/game",
    pm: { cli: "claude", model: "opus", allow_tools: [] },
    git: { base_branch: "main", pull_request: false, merge_approval: true },
    workers: { allow_commands: [], path: [] },
    delegation: { default: "local-qwen", by_kind: {}, fallback: [] },
    kinds_override: {},
    stall_timeout_min: 30,
    approval_policy: "important_all",
    milestones: [],
    work_items: [],
  });
  syncProjectsDb(db, config, clock);

  // 1) ランナー未接続のまま「開始」→ DB に pid=NULL のランが残る
  const hub1 = new RemoteRunnerHub();
  const plane1 = new ControlPlane({ db, clock, config, executor: hub1, bus });
  hub1.attachPlane(plane1);
  plane1.control("game", "start");

  // 2) DO が再起動して pendingCmds が消えた状態を再現し、そこへランナーが接続して hello(activeRunIds: [])
  const hub2 = new RemoteRunnerHub();
  const plane2 = new ControlPlane({ db, clock, config, executor: hub2, bus });
  hub2.attachPlane(plane2);
  const { runner: rInfo } = plane2.createRunner("home");
  const sent: string[] = [];
  hub2.connect({ runnerId: rInfo.id, send: (d) => sent.push(d) });
  await hub2.handleClientMessage(rInfo.id, JSON.stringify({ type: "hello", activeRunIds: [] }));

  // 自動で未起動ランを閉じて新しい start_run が送られる
  const cmds = sent.map((s) => JSON.parse(s) as { type: string; command?: { type: string } }).filter((m) => m.type === "cmd");
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0]?.command?.type, "start_run");

  // 3) ランナー未接続時に「停止」しても pid=NULL のランはその場で閉じられ、次の「開始」が詰まらない
  hub2.disconnect(rInfo.id);
  plane2.control("game", "stop");
  const openRuns = db.prepare("SELECT count(*) AS n FROM runs WHERE ended_at IS NULL").get() as { n: number };
  assert.equal(openRuns.n, 0);
  db.close();
});
