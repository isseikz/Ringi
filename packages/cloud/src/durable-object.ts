// RingiPlaneDO：Cloudflare SQLite-backed Durable Object 上で動く ControlPlane（ADR-055・ADR-060）。
import type { Hono } from "hono";
import { systemClock, type Clock } from "@ringi/server/clock";
import { HeaderAuthProvider, NoAuthProvider, type AuthProvider } from "@ringi/server/control/auth";
import { MemoryBlobStore, type BlobStore } from "@ringi/server/control/blob-store";
import { EventBus } from "@ringi/server/control/bus";
import { ConfigCore } from "@ringi/server/control/config-core";
import { ControlPlane } from "@ringi/server/control/plane";
import { syncProjectsDb } from "@ringi/server/control/projects-db";
import { RemoteRunnerHub } from "@ringi/server/control/runner-protocol";
import { initSchema } from "@ringi/server/control/schema";
import { createApp } from "@ringi/server/http/app";
import { CloudflareAccessAuthProvider } from "./cf-access-auth.ts";
import type { CfWebSocket, CloudEnv, DoStateLike } from "./cf-env.ts";
import { createDoSqlDatabase } from "./do-sql.ts";
import { R2BlobStore } from "./r2-blob-store.ts";

const ALARM_INTERVAL_MS = 30_000;

export interface RingiPlaneDOOptions {
  clock?: Clock;
  auth?: AuthProvider;
  blobs?: BlobStore;
}

function buildAuthProvider(env: CloudEnv): AuthProvider {
  const mode = (env.RINGI_AUTH_MODE ?? "cloudflare-access").toLowerCase();
  if (mode === "none") return new NoAuthProvider();
  if (mode === "header") return new HeaderAuthProvider();
  if (env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD) {
    return new CloudflareAccessAuthProvider({
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
      aud: env.CF_ACCESS_AUD,
    });
  }
  // 本番モードで Access 未設定のまま誤公開されないよう fail-closed にする
  return {
    mode: "external",
    authenticate: async () => null,
  };
}

export class RingiPlaneDO {
  private readonly ctx: DoStateLike;
  private readonly env: CloudEnv;
  private readonly clock: Clock;
  private readonly auth: AuthProvider;
  private readonly blobs: BlobStore;
  private readonly plane: ControlPlane;
  private readonly bus: EventBus;
  private readonly hub: RemoteRunnerHub;
  private readonly app: Hono;

  constructor(ctx: DoStateLike, env: CloudEnv, opts?: RingiPlaneDOOptions) {
    this.ctx = ctx;
    this.env = env;
    this.clock = opts?.clock ?? systemClock;
    this.auth = opts?.auth ?? buildAuthProvider(env);
    this.blobs = opts?.blobs ?? (env.RINGI_BLOBS ? new R2BlobStore(env.RINGI_BLOBS) : new MemoryBlobStore());

    const db = createDoSqlDatabase(ctx.storage);
    initSchema(db);
    const config = ConfigCore.fromDb(db, this.clock);
    this.bus = new EventBus();
    this.hub = new RemoteRunnerHub();
    this.plane = new ControlPlane({
      db,
      clock: this.clock,
      config,
      executor: this.hub,
      bus: this.bus,
      onConfigChange: () => this.hub.broadcastConfig(),
      listModels: () => this.hub.models(),
    });
    this.hub.attachPlane(this.plane);
    syncProjectsDb(db, config, this.clock);

    // Hibernation から復帰した既存の Runner WebSocket をハブへ再登録する
    for (const ws of ctx.getWebSockets()) {
      const runnerId = ctx.getTags(ws)[0];
      if (runnerId) {
        this.hub.connect({ runnerId, send: (d) => ws.send(d) });
      }
    }

    const adminEmails = (env.RINGI_ADMIN_EMAILS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    this.app = createApp(this.plane, this.bus, {
      auth: this.auth,
      ...(adminEmails.length > 0 ? { adminEmails } : {}),
      blobs: this.blobs,
      listRepos: () => this.hub.repos(),
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/runner/ws") {
      return this.handleRunnerWs(request, url);
    }
    await this.ensureAlarm();
    return this.app.fetch(request);
  }

  async alarm(): Promise<void> {
    this.plane.tick();
    await this.ctx.storage.setAlarm(Date.parse(this.clock.now()) + ALARM_INTERVAL_MS);
  }

  async webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): Promise<void> {
    const runnerId = this.ctx.getTags(ws)[0];
    if (!runnerId) return;
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    await this.hub.handleClientMessage(runnerId, text);
  }

  async webSocketClose(ws: CfWebSocket): Promise<void> {
    const runnerId = this.ctx.getTags(ws)[0];
    if (runnerId) this.hub.disconnect(runnerId);
  }

  async webSocketError(ws: CfWebSocket): Promise<void> {
    const runnerId = this.ctx.getTags(ws)[0];
    if (runnerId) this.hub.disconnect(runnerId);
  }

  private async ensureAlarm(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) {
      await this.ctx.storage.setAlarm(Date.parse(this.clock.now()) + ALARM_INTERVAL_MS);
    }
  }

  private handleRunnerWs(request: Request, url: URL): Response {
    const authHdr = request.headers.get("Authorization") ?? "";
    const bearer = authHdr.startsWith("Bearer ") ? authHdr.slice("Bearer ".length) : "";
    const token = bearer || url.searchParams.get("token") || "";
    const runner = token ? this.plane.authenticateRunner(token) : undefined;
    if (!runner) {
      return new Response(JSON.stringify({ error: "unauthorized", message: "invalid runner token" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(JSON.stringify({ error: "invalid", message: "expected websocket upgrade" }), {
        status: 426,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Cloudflare Workers ランタイムの WebSocketPair を使用
    const PairCtor = (globalThis as unknown as { WebSocketPair: new () => { 0: CfWebSocket; 1: CfWebSocket } }).WebSocketPair;
    const pair = new PairCtor();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [runner.id]);
    this.hub.connect({ runnerId: runner.id, send: (d) => server.send(d) });
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }
}
