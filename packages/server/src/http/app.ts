// ダッシュボード向けの REST＋SSE（§8.1）。ルートは core の api.ts の ROUTES 表から起こす。
// 待ち受けアドレスは local.yaml の hosts（ADR-041）。認証なし。
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Context } from "hono";
import type { z } from "zod";
import { ROUTES } from "@ringi/core";
import type { RepoCandidate } from "@ringi/core";
import type { EventBus } from "../control/bus.ts";
import { PlaneError } from "../control/errors.ts";
import type { PlaneErrorCode } from "../control/errors.ts";
import type { ControlPlane } from "../control/plane.ts";
import { mountMcp } from "./mcp-endpoint.ts";

const PLANE_ERROR_STATUS: Record<PlaneErrorCode, 400 | 403 | 404 | 409> = {
  not_found: 404,
  conflict: 409,
  invalid: 400,
  forbidden: 403,
};

/** body・query の検証失敗。HTTP 層で 400 { error: "invalid", issues } に写す */
class InvalidBodyError extends Error {
  readonly issues: unknown[];
  constructor(issues: unknown[]) {
    super("invalid request");
    this.name = "InvalidBodyError";
    this.issues = issues;
  }
}

export function createApp(
  plane: ControlPlane,
  bus: EventBus,
  opts?: { heartbeatMs?: number; listRepos?: () => RepoCandidate[] },
): Hono {
  const app = new Hono();
  const heartbeatMs = opts?.heartbeatMs ?? 25000;

  async function bodyOf<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new InvalidBodyError([]); // JSON として読めない body も invalid
    }
    const r = schema.safeParse(raw);
    if (!r.success) throw invalidOf(r.error.issues);
    return r.data;
  }

  function queryOf<T>(c: Context, schema: z.ZodType<T>): T {
    const r = schema.safeParse(c.req.query());
    if (!r.success) throw invalidOf(r.error.issues);
    return r.data;
  }

  /** 検証失敗。壊れた JSON（issues 空）は message なし、スキーマ失敗は message 付き */
  function invalidOf(issues: unknown[]): InvalidBodyError {
    const e = new InvalidBodyError(issues);
    if (issues.length > 0) {
      e.message = issues.map((i) => {
        const issue = i as { path: (string | number)[]; message: string };
        return `${issue.path.map(String).join(".")}: ${issue.message}`;
      }).join("; ");
    }
    return e;
  }

  /** 例外を { error, message }（PlaneError は code 別の status）にまとめて返す */
  function handle(fn: (c: Context) => Promise<Response>): (c: Context) => Promise<Response> {
    return async (c) => {
      try {
        return await fn(c);
      } catch (e) {
        if (e instanceof InvalidBodyError) {
          return e.issues.length === 0
            ? c.json({ error: "invalid", issues: [] }, 400)
            : c.json({ error: "invalid", message: e.message, issues: e.issues }, 400);
        }
        if (e instanceof PlaneError) return c.json({ error: e.code, message: e.message }, PLANE_ERROR_STATUS[e.code]);
        return c.json({ error: "internal", message: e instanceof Error ? e.message : String(e) }, 500);
      }
    };
  }

  /** 成功時は戻り値をそのまま JSON にする */
  const data = (fn: (c: Context) => unknown | Promise<unknown>) =>
    handle(async (c) => c.json(await fn(c)));
  /** 成功時は { ok: true } */
  const ok = (fn: (c: Context) => void | Promise<void>) =>
    handle(async (c) => {
      await fn(c);
      return c.json({ ok: true });
    });

  const idOf = (c: Context): string => c.req.param("id") ?? "";

  // ── 部 ────────────────────────────────────────────────
  app.get("/api/projects", data(() => plane.listProjects()));
  app.get("/api/repos", data(() => opts?.listRepos?.() ?? []));
  app.get("/api/projects/:id", data((c) => plane.getProject(idOf(c))));
  app.post("/api/projects/:id/control", handle(async (c) => {
    const body = await bodyOf(c, ROUTES.controlProject.body);
    plane.control(idOf(c), body.action);
    return c.json({ ok: true });
  }));
  app.post("/api/projects/:id/memos", handle(async (c) => {
    const body = await bodyOf(c, ROUTES.postMemo.body);
    return c.json(plane.postMemo(idOf(c), body.text));
  }));
  app.get("/api/projects/:id/config", data((c) => plane.getConfig(idOf(c))));
  app.put("/api/projects/:id/config", handle(async (c) => {
    const body = await bodyOf(c, ROUTES.putConfig.body);
    return c.json(plane.putConfig(idOf(c), body));
  }));
  app.post("/api/projects", handle(async (c) => {
    const body = await bodyOf(c, ROUTES.createProject.body);
    return c.json(plane.createProject(body));
  }));

  // ── 稟議 ──────────────────────────────────────────────
  app.get("/api/tickets", data((c) => plane.listTickets(queryOf(c, ROUTES.listTickets.query))));
  app.post("/api/tickets/bulk-approve", handle(async (c) => {
    const body = await bodyOf(c, ROUTES.bulkApprove.body);
    return c.json(plane.bulkApprove(body.ticket_ids));
  }));
  app.get("/api/tickets/:id", data((c) => plane.getTicket(idOf(c))));
  app.post("/api/tickets/:id/decision", handle(async (c) => {
    const body = await bodyOf(c, ROUTES.decide.body);
    plane.decide(idOf(c), body);
    return c.json({ ok: true });
  }));
  app.delete("/api/tickets/:id/decision", ok((c) => plane.revokeDecision(idOf(c))));

  // ── ジョブとワーカー ──────────────────────────────────
  app.get("/api/jobs", data((c) => plane.listJobs(queryOf(c, ROUTES.listJobs.query))));
  app.post("/api/jobs/:id/urgent", ok((c) => plane.markUrgent(idOf(c))));
  app.post("/api/jobs/:id/reassign", handle(async (c) => {
    const body = await bodyOf(c, ROUTES.reassignJob.body);
    plane.reassignJob(idOf(c), body.worker);
    return c.json({ ok: true });
  }));
  app.get("/api/workers", data(() => plane.listWorkers()));
  app.get("/api/workers/config", data(() => plane.getWorkersConfig()));
  app.put("/api/workers/config", ok(async (c) => {
    plane.putWorkersConfig(await bodyOf(c, ROUTES.putWorkersConfig.body));
  }));

  // ── そのほかの読み出し ────────────────────────────────
  app.get("/api/runs/:id/events", data((c) => plane.getRunEvents(idOf(c), queryOf(c, ROUTES.runEvents.query).after_seq)));
  app.get("/api/metrics", data(() => plane.metrics()));
  app.get("/api/notifications", data(() => plane.listNotifications()));
  app.post("/api/push/subscriptions", handle(async (c) => {
    const body = await bodyOf(c, ROUTES.subscribePush.body);
    return c.json(plane.subscribePush(body));
  }));

  // ── SSE（§8.1） ──────────────────────────────────────
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const hdr = c.req.header("Last-Event-ID");
      const q = c.req.query("last_event_id");
      const start = Number(hdr ?? q ?? "0") || 0;
      // バッファの読み出しと購読を同期的に続けて行い、取りこぼし・重複をなくす。書き込みは1本の鎖で順に送る
      let chain: Promise<void> = Promise.resolve();
      const send = (id: number, ev: { type: string }): void => {
        chain = chain.then(() => stream.writeSSE({ id: String(id), event: ev.type, data: JSON.stringify(ev) }));
      };
      for (const e of bus.since(start)) send(e.id, e.event);
      const unsub = bus.subscribe((id, ev) => send(id, ev));
      const timer = setInterval(() => {
        chain = chain.then(() => stream.write(": ping\n\n").then(() => undefined));
      }, heartbeatMs);
      timer.unref();
      // 接続が切れたら購読とハートビートをやめる
      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(timer);
          unsub();
          resolve();
        });
      });
      clearInterval(timer);
      unsub();
    }));

  mountMcp(app, plane);
  return app;
}
