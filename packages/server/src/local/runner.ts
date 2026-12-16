// Ringi Local Runner（ADR-060）：
// 自宅マシンで動き、クラウド ControlPlane へ外向き WebSocket で接続する。
// ローカル 127.0.0.1 に MCP プロキシを立て、PM CLI の MCP 呼び出しと添付画像アップロードを中継する。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { RepoCandidate, RunEvent } from "@ringi/core";
import { systemClock, type Clock } from "../clock.ts";
import { ConfigCore, DEFAULT_KINDS, DEFAULT_WORKERS } from "../control/config-core.ts";
import { randomToken } from "../control/crypto.ts";
import type { ExecutionSink, Executor, JobOutcome } from "../control/plane.ts";
import type { RunnerClientMessage, RunnerServerMessage, SinkMethod } from "../control/runner-protocol.ts";
import { ADAPTERS } from "./adapters/index.ts";
import type { ExitClass } from "./adapters/types.ts";
import { resolveEscalateAttachments, type UploadBlobFn } from "./attachments.ts";
import { LocalExecutor } from "./executor.ts";
import { loadLocalSettings, type LocalSettings } from "./local-settings.ts";
import { discoverPmModels } from "./models.ts";
import { listRepos } from "./repos.ts";

export interface RunnerTransport {
  send(data: string): void;
  close(): void;
}

export interface LocalRunnerOptions {
  home: string;
  cloudUrl: string;
  runnerToken: string;
  local?: LocalSettings;
  clock?: Clock;
  /** テスト用：WebSocket の代わりにインメモリ・カスタムトランスポートを差し込む */
  createTransport?: (handlers: {
    onOpen: () => void;
    onMessage: (data: string) => void;
    onClose: () => void;
  }) => RunnerTransport;
  /** テスト用：LocalExecutor の差し替え */
  executorFactory?: (deps: { config: ConfigCore; sink: ExecutionSink }) => Executor & { shutdown?(): Promise<void> };
  /** テスト用：画像アップロード関数の差し替え */
  uploadBlob?: UploadBlobFn;
  /** ローカル MCP プロキシの待ち受けポート（0 で空きポート自動割当） */
  mcpPort?: number;
  /** 接続状態ログ出力フック（CLI 実行時用） */
  onLog?: (msg: string) => void;
}

export interface LocalRunnerHandle {
  readonly mcpUrl: string;
  readonly mcpApp: Hono;
  close(): Promise<void>;
}

function toWsUrl(cloudUrl: string, token: string): string {
  const base = cloudUrl.replace(/\/$/, "");
  const wsBase = base.startsWith("https://")
    ? "wss://" + base.slice("https://".length)
    : base.startsWith("http://")
      ? "ws://" + base.slice("http://".length)
      : base;
  return `${wsBase}/api/runner/ws?token=${encodeURIComponent(token)}`;
}

/** クラウド同期された部のローカル MCP トークンを ~/.ringi/tokens/<id>.token に用意し、token → projectId 表を返す */
function ensureLocalTokens(home: string, projectIds: string[]): Map<string, string> {
  const map = new Map<string, string>();
  const dir = join(home, "tokens");
  mkdirSync(dir, { recursive: true });
  for (const id of projectIds) {
    const file = join(dir, `${id}.token`);
    let tok: string;
    try {
      tok = readFileSync(file, "utf8").trim();
    } catch {
      tok = randomToken(24);
      writeFileSync(file, tok, { mode: 0o600 });
    }
    map.set(tok, id);
  }
  return map;
}

export async function startLocalRunner(opts: LocalRunnerOptions): Promise<LocalRunnerHandle> {
  const clock = opts.clock ?? systemClock;
  const loaded = opts.local ?? loadLocalSettings(opts.home);
  const mcpPort = opts.mcpPort ?? loaded.port;
  const config = new ConfigCore({ kinds: DEFAULT_KINDS, workers: DEFAULT_WORKERS, projects: new Map(), home: opts.home });
  let tokenToProject = new Map<string, string>();

  const pendingMcp = new Map<string, { resolve: (r: { status: number; body?: unknown }) => void; reject: (e: Error) => void }>();
  let transport: RunnerTransport | null = null;
  let connected = false;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 1000;
  const outboundQueue: string[] = [];

  const sendClient = (msg: RunnerClientMessage): void => {
    const raw = JSON.stringify(msg);
    if (connected && transport) {
      transport.send(raw);
    } else {
      outboundQueue.push(raw);
    }
  };

  const sink: ExecutionSink = {
    runStarted: (runId: string, pid: number) => {
      opts.onLog?.(`PM started: ${runId} (pid=${pid})`);
      sendClient({ type: "sink", method: "runStarted", args: [runId, pid] });
    },
    runEvents: (runId: string, events: RunEvent[]) => sendClient({ type: "sink", method: "runEvents", args: [runId, events] }),
    runExited: (runId: string, exitCode: number | null, exit: ExitClass) => {
      const detail = exit.kind === "crash" ? ` (${exit.message})` : "";
      opts.onLog?.(`PM exited: ${runId} code=${exitCode} kind=${exit.kind}${detail}`);
      sendClient({ type: "sink", method: "runExited", args: [runId, exitCode, exit] });
    },
    jobStarted: (jobId: string, pid: number, worktreePath: string, branch?: string) => {
      opts.onLog?.(`Job started: ${jobId} (pid=${pid})`);
      sendClient({ type: "sink", method: "jobStarted", args: [jobId, pid, worktreePath, branch] });
    },
    jobEvents: (jobId: string, events: RunEvent[]) => sendClient({ type: "sink", method: "jobEvents", args: [jobId, events] }),
    jobFinished: (jobId: string, outcome: JobOutcome) => {
      opts.onLog?.(`Job finished: ${jobId} ok=${outcome.ok}${outcome.failure ? ` failure=${outcome.failure}` : ""}${outcome.message ? ` (${outcome.message})` : ""}`);
      sendClient({ type: "sink", method: "jobFinished", args: [jobId, outcome] });
    },
  };

  // ローカル MCP プロキシ（127.0.0.1 のみ）
  const uploadBlob: UploadBlobFn = opts.uploadBlob ?? (async (data, contentType) => {
    const base = opts.cloudUrl.replace(/\/$/, "");
    const res = await fetch(`${base}/api/runner/blobs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.runnerToken}`,
        "Content-Type": contentType,
      },
      body: new Uint8Array(data),
    });
    if (!res.ok) throw new Error(`blob upload failed: ${res.status}`);
    return (await res.json()) as { url: string };
  });

  const mcpApp = new Hono();
  mcpApp.get("/mcp", (c) => c.json({ error: "method_not_allowed" }, 405));
  mcpApp.delete("/mcp", (c) => c.json({ error: "method_not_allowed" }, 405));
  mcpApp.post("/mcp", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const tok = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
    const projectId = tok ? tokenToProject.get(tok) : undefined;
    if (!projectId) return c.json({ error: "unauthorized" }, 401);

    let rawBody = await c.req.text();
    // escalate 呼び出しにローカル画像パスが含まれていれば、クラウドへアップロードして url に差し替える
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      if (parsed["method"] === "tools/call" && parsed["params"] && typeof parsed["params"] === "object") {
        const params = parsed["params"] as Record<string, unknown>;
        if (params["name"] === "escalate") {
          const repoPath = config.project(projectId)?.repo_path;
          const nextArgs = await resolveEscalateAttachments(repoPath, params["arguments"], uploadBlob);
          rawBody = JSON.stringify({ ...parsed, params: { ...params, arguments: nextArgs } });
        }
      }
    } catch (e) {
      if (e instanceof Error && (e.message.includes("escapes repo root") || e.message.includes("attachment"))) {
        return c.json({ jsonrpc: "2.0", id: null, error: { code: -32602, message: e.message } });
      }
    }

    const reqId = randomToken(12);
    const reply = new Promise<{ status: number; body?: unknown }>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingMcp.delete(reqId);
        reject(new Error("mcp relay timeout"));
      }, 30_000);
      pendingMcp.set(reqId, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });

    sendClient({ type: "mcp_request", reqId, projectId, rawBody });
    try {
      const res = await reply;
      if (res.status === 202) return c.body(null, 202);
      return c.json(res.body);
    } catch (e) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: String(e) } }, 502);
    }
  });

  // ローカル HTTP サーバ起動（ポート指定が >= 0 の場合のみ。テストで mcpApp.request() 直接呼ぶ場合は mcpPort: -1 で省略可）
  let server: ReturnType<typeof serve> | null = null;
  let actualPort = mcpPort;
  if (mcpPort >= 0) {
    server = serve({ fetch: mcpApp.fetch, hostname: "127.0.0.1", port: mcpPort });
    await new Promise<void>((resolve, reject) => {
      if (server!.listening) return resolve();
      server!.once("listening", () => resolve());
      server!.once("error", reject);
    });
    const addr = server.address();
    if (addr && typeof addr === "object") actualPort = addr.port;
  }

  const mcpUrl = `http://127.0.0.1:${actualPort}/mcp`;
  const localForExec: LocalSettings = { ...loaded, mcp_url: mcpUrl };
  const executor = opts.executorFactory
    ? opts.executorFactory({ config, sink })
    : new LocalExecutor({ home: opts.home, sink, config, local: localForExec, adapters: ADAPTERS, clock });

  const handleServerMessage = (raw: string): void => {
    let msg: RunnerServerMessage;
    try {
      msg = JSON.parse(raw) as RunnerServerMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case "config_sync": {
        config.replaceAll({ kinds: msg.kinds, workers: msg.workers, projects: msg.projects });
        tokenToProject = ensureLocalTokens(opts.home, config.projectIds());
        opts.onLog?.(`Config synced: ${msg.projects.length} project(s) [${msg.projects.map((p) => p.project).join(", ")}]`);
        break;
      }
      case "cmd":
        opts.onLog?.(`Received cmd: ${msg.command.type} (${msg.command.projectId})`);
        executor.execute(msg.command);
        break;
      case "mcp_response": {
        const p = pendingMcp.get(msg.reqId);
        if (p) {
          pendingMcp.delete(msg.reqId);
          p.resolve({ status: msg.status, body: msg.body });
        }
        break;
      }
      case "ping":
        sendClient({ type: "pong" });
        break;
    }
  };

  const connect = (): void => {
    if (closed) return;
    const handlers = {
      onOpen: () => {
        connected = true;
        backoffMs = 1000;
        opts.onLog?.(`WebSocket connected to ${opts.cloudUrl}`);
        const repos: RepoCandidate[] = loaded.repo_roots
          ? listRepos(loaded.repo_roots, config.projectIds().flatMap((id) => config.project(id) ?? []))
          : [];
        const models = discoverPmModels({ agyBin: loaded.cli.agy });
        const activeRunIds = "activeRunIds" in executor && typeof executor.activeRunIds === "function"
          ? (executor.activeRunIds as () => string[])()
          : [];
        sendClient({ type: "hello", repos, models, activeRunIds });
        while (outboundQueue.length > 0 && connected && transport) {
          transport.send(outboundQueue.shift()!);
        }
      },
      onMessage: (data: string) => handleServerMessage(data),
      onClose: () => {
        const wasConnected = connected;
        connected = false;
        transport = null;
        if (closed) return;
        opts.onLog?.(
          wasConnected
            ? `WebSocket disconnected. Reconnecting in ${backoffMs / 1000}s...`
            : `WebSocket connection failed (check Cloudflare Access Bypass on /api/runner/* and runner token). Retrying in ${backoffMs / 1000}s...`,
        );
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, backoffMs);
        backoffMs = Math.min(backoffMs * 2, 30_000);
      },
    };

    if (opts.createTransport) {
      transport = opts.createTransport(handlers);
    } else {
      const ws = new WebSocket(toWsUrl(opts.cloudUrl, opts.runnerToken));
      ws.addEventListener("open", handlers.onOpen);
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") handlers.onMessage(ev.data);
      });
      ws.addEventListener("close", handlers.onClose);
      ws.addEventListener("error", () => {
        try { ws.close(); } catch { /* ignore */ }
      });
      transport = {
        send: (d) => ws.send(d),
        close: () => ws.close(),
      };
    }
  };

  connect();

  return {
    mcpUrl,
    mcpApp,
    close: async () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      transport?.close();
      for (const p of pendingMcp.values()) p.reject(new Error("runner closed"));
      pendingMcp.clear();
      if (server) {
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
          if ("closeAllConnections" in server!) server!.closeAllConnections();
        });
      }
      if ("shutdown" in executor && typeof executor.shutdown === "function") {
        await executor.shutdown();
      }
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const home = process.env.RINGI_HOME ?? join(homedir(), ".ringi");
  const local = loadLocalSettings(home);
  const cloudUrl = process.env.RINGI_CLOUD_URL ?? local.cloud_url;
  const runnerToken = process.env.RINGI_RUNNER_TOKEN ?? local.runner_token;
  if (!cloudUrl || !runnerToken) {
    console.error("RINGI_CLOUD_URL と RINGI_RUNNER_TOKEN（または local.yaml の cloud_url / runner_token）を設定してください。");
    process.exit(1);
  }
  const runner = await startLocalRunner({
    home,
    cloudUrl,
    runnerToken,
    local,
    onLog: (m) => console.log(`[ringi-runner] ${m}`),
  });
  console.log(`[ringi-runner] Starting (local MCP proxy: ${runner.mcpUrl}, target: ${cloudUrl})`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void runner.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

export type { SinkMethod };
