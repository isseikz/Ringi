// 起動処理（DESIGN-D4.md §9.5）：設定と DB を開き、plane と executor を繋いで HTTP で待ち受ける
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { systemClock } from "./clock.ts";
import { EventBus } from "./control/bus.ts";
import { ConfigStore } from "./control/config-store.ts";
import { openDb } from "./control/db.ts";
import { ControlPlane } from "./control/plane.ts";
import { syncProjects } from "./control/projects.ts";
import { createApp } from "./http/app.ts";
import { DEFAULT_WEB_ROOT, mountWeb } from "./http/web.ts";
import { ADAPTERS } from "./local/adapters/index.ts";
import { resolveEscalateAttachments } from "./local/attachments.ts";
import { LocalExecutor } from "./local/executor.ts";
import { FsBlobStore } from "./local/fs-blob-store.ts";
import { loadLocalSettings } from "./local/local-settings.ts";
import { discoverPmModels } from "./local/models.ts";
import { listRepos } from "./local/repos.ts";

export async function main(env?: NodeJS.ProcessEnv): Promise<{ close(): Promise<void>; port: number; hosts: string[] }> {
  const e = env ?? process.env;
  const home = e.RINGI_HOME ?? join(homedir(), ".ringi");
  const clock = systemClock;
  const config = ConfigStore.load(home);
  const local = loadLocalSettings(home);
  const db = openDb(join(home, "ringi.db"));
  const bus = new EventBus();
  const blobs = new FsBlobStore(join(home, "blobs"));

  // plane と executor は互いに参照するので、executor は後から埋める
  let executor!: LocalExecutor;
  const plane = new ControlPlane({
    db,
    clock,
    config,
    executor: { execute: (c) => executor.execute(c) },
    bus,
    verifyRepo: (p) => existsSync(join(p, ".git")),
    syncProjects: (d, c, clk) => syncProjects(d, c, clk, home),
    listModels: () => discoverPmModels({ agyBin: local.cli.agy }),
  });
  executor = new LocalExecutor({ home, sink: plane, config, local, adapters: ADAPTERS, clock });

  syncProjects(db, config, clock, home);
  plane.ensureLocalUser();
  plane.recover();
  const timer = setInterval(() => plane.tick(), 30_000);

  const app = createApp(plane, bus, {
    blobs,
    listRepos: () => listRepos(local.repo_roots, config.projectIds().flatMap((id) => config.project(id) ?? [])),
    mcp: {
      preprocessToolArgs: async (projectId, toolName, args) => {
        if (toolName !== "escalate") return args;
        return resolveEscalateAttachments(config.project(projectId)?.repo_path, args, (data, ct) => blobs.put(data, ct));
      },
    },
  });
  mountWeb(app, e.RINGI_WEB_ROOT ?? DEFAULT_WEB_ROOT);
  const servers = local.hosts.map((hostname) => serve({ fetch: app.fetch, hostname, port: local.port }));
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          if (server.listening) return resolve();
          server.once("listening", () => resolve());
          server.once("error", reject);
        }),
    ),
  );

  return {
    port: local.port,
    hosts: local.hosts,
    close: async () => {
      clearInterval(timer);
      // SSE の接続が開いたままだと close が終わらないので、接続も閉じる
      await Promise.all(
        servers.map((server) => {
          const closing = new Promise<void>((resolve) => server.close(() => resolve()));
          if ("closeAllConnections" in server) server.closeAllConnections();
          return closing;
        }),
      );
      await executor.shutdown();
      db.close();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const app = await main();
  for (const h of app.hosts) console.log(`Ringi listening on http://${h}:${app.port}`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void app.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
