// ControlPlane ⇄ Local Runner 間の WebSocket プロトコルと RemoteRunnerHub（ADR-060）。
// node:* に依存せず Node.js と Cloudflare Durable Objects の両方で使える。
import { DEFAULT_PM_MODELS, type KindDef, type ModelCatalog, type ProjectConfig, type RepoCandidate, type RunEvent, type WorkerDef } from "@ringi/core";
import type { ExitClass } from "../local/adapters/types.ts";
import { handleMcpPayload } from "../http/mcp-endpoint.ts";
import type { ControlPlane, Executor, ExecutorCommand, JobOutcome } from "./plane.ts";

export type SinkMethod = "runStarted" | "runEvents" | "runExited" | "jobStarted" | "jobEvents" | "jobFinished";

/** ControlPlane → Local Runner */
export type RunnerServerMessage =
  | { type: "cmd"; command: ExecutorCommand }
  | { type: "config_sync"; kinds: Record<string, KindDef>; workers: Record<string, WorkerDef>; projects: ProjectConfig[] }
  | { type: "mcp_response"; reqId: string; status: number; body?: unknown }
  | { type: "ping" };

/** Local Runner → ControlPlane */
export type RunnerClientMessage =
  | { type: "hello"; runnerId?: string; name?: string; repos?: RepoCandidate[]; models?: ModelCatalog; activeRunIds?: string[] }
  | { type: "sink"; method: SinkMethod; args: unknown[] }
  | { type: "mcp_request"; reqId: string; projectId: string; rawBody: string }
  | { type: "pong" };

export interface RunnerSocket {
  readonly runnerId: string;
  send(data: string): void;
}

/**
 * クラウド側 ControlPlane に繋がる Local Runner 群を束ねるハブ。
 * Executor を実装しており、ControlPlane からの ExecutorCommand を接続中 Runner へ転送する。
 */
export class RemoteRunnerHub implements Executor {
  private readonly sockets = new Map<string, RunnerSocket>();
  private readonly pendingCmds: ExecutorCommand[] = [];
  private latestRepos: RepoCandidate[] = [];
  private latestModels: ModelCatalog | undefined;
  private plane: ControlPlane | undefined;

  attachPlane(plane: ControlPlane): void {
    this.plane = plane;
  }

  connect(sock: RunnerSocket): void {
    this.sockets.set(sock.runnerId, sock);
    this.plane?.setRunnerStatus(sock.runnerId, "online");
    this.sendConfigSync(sock);
    while (this.pendingCmds.length > 0) {
      const cmd = this.pendingCmds.shift()!;
      this.sendMessage(sock, { type: "cmd", command: cmd });
    }
  }

  disconnect(runnerId: string): void {
    this.sockets.delete(runnerId);
    this.plane?.setRunnerStatus(runnerId, "offline");
  }

  isOnline(): boolean {
    return this.sockets.size > 0;
  }

  repos(): RepoCandidate[] {
    return this.latestRepos;
  }

  models(): ModelCatalog {
    return this.latestModels ?? {
      claude: [...DEFAULT_PM_MODELS.claude],
      agy: [...DEFAULT_PM_MODELS.agy],
      source: "default",
    };
  }

  broadcastConfig(): void {
    for (const sock of this.sockets.values()) this.sendConfigSync(sock);
  }

  execute(cmd: ExecutorCommand): void {
    const first = this.sockets.values().next().value as RunnerSocket | undefined;
    if (!first) {
      this.pendingCmds.push(cmd);
      return;
    }
    this.sendMessage(first, { type: "cmd", command: cmd });
  }

  async handleClientMessage(runnerId: string, raw: string): Promise<void> {
    let msg: RunnerClientMessage;
    try {
      msg = JSON.parse(raw) as RunnerClientMessage;
    } catch {
      return;
    }
    const plane = this.plane;
    if (!plane) return;

    switch (msg.type) {
      case "hello": {
        plane.setRunnerStatus(runnerId, "online");
        if (Array.isArray(msg.repos)) this.latestRepos = msg.repos;
        if (msg.models) this.latestModels = msg.models;
        const sock = this.sockets.get(runnerId);
        if (sock) this.sendConfigSync(sock);
        if (Array.isArray(msg.activeRunIds)) plane.reconcileRunnerRuns(msg.activeRunIds);
        break;
      }
      case "sink": {
        const a = msg.args;
        switch (msg.method) {
          case "runStarted":
            plane.runStarted(a[0] as string, a[1] as number);
            break;
          case "runEvents":
            plane.runEvents(a[0] as string, a[1] as RunEvent[]);
            break;
          case "runExited":
            plane.runExited(a[0] as string, a[1] as number | null, a[2] as ExitClass);
            break;
          case "jobStarted":
            plane.jobStarted(a[0] as string, a[1] as number, a[2] as string, a[3] as string | undefined);
            break;
          case "jobEvents":
            plane.jobEvents(a[0] as string, a[1] as RunEvent[]);
            break;
          case "jobFinished":
            plane.jobFinished(a[0] as string, a[1] as JobOutcome);
            break;
        }
        break;
      }
      case "mcp_request": {
        const sock = this.sockets.get(runnerId);
        if (!sock) return;
        const res = await handleMcpPayload(plane, msg.projectId, msg.rawBody);
        this.sendMessage(sock, {
          type: "mcp_response",
          reqId: msg.reqId,
          status: res.status,
          ...(res.body !== undefined ? { body: res.body } : {}),
        });
        break;
      }
      case "pong":
        plane.setRunnerStatus(runnerId, "online");
        break;
    }
  }

  private sendConfigSync(sock: RunnerSocket): void {
    if (!this.plane) return;
    const all = this.plane.exportConfigAll();
    this.sendMessage(sock, { type: "config_sync", ...all });
  }

  private sendMessage(sock: RunnerSocket, msg: RunnerServerMessage): void {
    sock.send(JSON.stringify(msg));
  }
}
