// ダッシュボード向けの REST＋SSE（§8.1・D7）。ルートは core の api.ts の ROUTES 表から起こす。
// 認証は AuthProvider に委譲（既定は NoAuthProvider＝従来のローカル単一プロセス運用）。
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Context } from "hono";
import type { z } from "zod";
import { ROUTES } from "@ringi/core";
import type { DomainEvent, RepoCandidate, UserProfile } from "@ringi/core";
import { NoAuthProvider, type AuthProvider } from "../control/auth.ts";
import type { BlobStore } from "../control/blob-store.ts";
import type { EventBus } from "../control/bus.ts";
import { PlaneError } from "../control/errors.ts";
import type { PlaneErrorCode } from "../control/errors.ts";
import type { ControlPlane } from "../control/plane.ts";
import { mountMcp, type McpOptions } from "./mcp-endpoint.ts";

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

class UnauthorizedError extends Error {
  constructor() {
    super("unauthorized");
    this.name = "UnauthorizedError";
  }
}

export interface CreateAppOptions {
  heartbeatMs?: number;
  listRepos?: () => RepoCandidate[];
  auth?: AuthProvider;
  adminEmails?: readonly string[];
  blobs?: BlobStore;
  mcp?: McpOptions;
}

function eventProjectId(ev: DomainEvent): string | null {
  switch (ev.type) {
    case "project_state":
    case "ticket_created":
    case "ticket_updated":
    case "job_updated":
    case "progress_reported":
      return ev.project_id;
    case "run_event":
      return ev.event.project_id;
    case "resource":
      return null;
  }
}

export function createApp(
  plane: ControlPlane,
  bus: EventBus,
  opts?: CreateAppOptions,
): Hono {
  const app = new Hono();
  const heartbeatMs = opts?.heartbeatMs ?? 25000;
  const auth: AuthProvider = opts?.auth ?? new NoAuthProvider();
  const adminEmails = opts?.adminEmails;
  const blobs = opts?.blobs;

  async function resolveActor(c: Context): Promise<UserProfile> {
    if (auth.mode === "none") return plane.ensureLocalUser();
    const identity = await auth.authenticate(c.req.raw);
    if (!identity) throw new UnauthorizedError();
    return plane.ensureUser(identity, adminEmails);
  }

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
        if (e instanceof UnauthorizedError) return c.json({ error: "unauthorized", message: "login required" }, 401);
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

  /** 認証済みユーザーを渡して JSON を返す */
  const authed = (fn: (c: Context, actor: UserProfile) => unknown | Promise<unknown>) =>
    handle(async (c) => {
      const actor = await resolveActor(c);
      return c.json(await fn(c, actor));
    });

  /** 認証済みユーザーを渡して { ok: true } を返す */
  const authedOk = (fn: (c: Context, actor: UserProfile) => void | Promise<void>) =>
    handle(async (c) => {
      const actor = await resolveActor(c);
      await fn(c, actor);
      return c.json({ ok: true });
    });

  const idOf = (c: Context): string => c.req.param("id") ?? "";

  // ── ユーザー・招待（D7） ──────────────────────────────
  app.get("/api/me", authed((_, actor) => ({ user: actor, auth_mode: auth.mode })));
  app.put("/api/me", authed(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.updateMe.body);
    return plane.updateProfile(actor.id, body);
  }));
  app.get("/api/invitations/:token", authed((c) => plane.getInvitation(c.req.param("token") ?? "")));
  app.post("/api/invitations/:token/accept", authed(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.acceptInvitation.body);
    return plane.acceptInvitation(c.req.param("token") ?? "", actor, body);
  }));

  // ── 部 ────────────────────────────────────────────────
  app.get("/api/projects", authed((_, actor) => plane.listProjects(actor)));
  app.get("/api/repos", authed((_, actor) => {
    if (!actor.is_admin) throw new PlaneError("forbidden", "admin permission required");
    return opts?.listRepos?.() ?? [];
  }));
  app.get("/api/models", authed(() => plane.listModels()));
  app.get("/api/projects/:id", authed((c, actor) => plane.getProject(idOf(c), actor)));
  app.post("/api/projects/:id/control", authedOk(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.controlProject.body);
    plane.control(idOf(c), body.action, actor);
  }));
  app.post("/api/projects/:id/memos", authed(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.postMemo.body);
    return plane.postMemo(idOf(c), body.text, actor);
  }));
  app.get("/api/projects/:id/config", authed((c, actor) => plane.getConfig(idOf(c), actor)));
  app.put("/api/projects/:id/config", authed(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.putConfig.body);
    return plane.putConfig(idOf(c), body, actor);
  }));
  app.post("/api/projects", authed(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.createProject.body);
    return plane.createProject(body, actor);
  }));
  app.get("/api/projects/:id/members", authed((c, actor) => plane.listProjectMembers(idOf(c), actor)));
  app.delete("/api/projects/:id/members/:userId", authedOk((c, actor) => {
    plane.removeProjectMember(idOf(c), c.req.param("userId") ?? "", actor);
  }));
  app.get("/api/projects/:id/invitations", authed((c, actor) => plane.listInvitations(idOf(c), actor)));
  app.post("/api/projects/:id/invitations", authed(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.createInvitation.body);
    return plane.createInvitation(idOf(c), body, actor);
  }));

  // ── 稟議 ──────────────────────────────────────────────
  app.get("/api/tickets", authed((c, actor) => plane.listTickets(queryOf(c, ROUTES.listTickets.query), actor)));
  app.post("/api/tickets/bulk-approve", authed(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.bulkApprove.body);
    return plane.bulkApprove(body.ticket_ids, actor);
  }));
  app.get("/api/tickets/:id", authed((c, actor) => plane.getTicket(idOf(c), actor)));
  app.post("/api/tickets/:id/decision", authedOk(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.decide.body);
    plane.decide(idOf(c), body, actor);
  }));
  app.delete("/api/tickets/:id/decision", authedOk((c, actor) => plane.revokeDecision(idOf(c), actor)));

  // ── ジョブとワーカー ──────────────────────────────────
  app.get("/api/jobs", authed((c, actor) => plane.listJobs(queryOf(c, ROUTES.listJobs.query), actor)));
  app.post("/api/jobs/:id/urgent", authedOk((c, actor) => plane.markUrgent(idOf(c), actor)));
  app.post("/api/jobs/:id/reassign", authedOk(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.reassignJob.body);
    plane.reassignJob(idOf(c), body.worker, actor);
  }));
  app.get("/api/workers", authed((_, actor) => plane.listWorkers(actor)));
  app.get("/api/workers/config", authed((_, actor) => plane.getWorkersConfig(actor)));
  app.put("/api/workers/config", authedOk(async (c, actor) => {
    plane.putWorkersConfig(await bodyOf(c, ROUTES.putWorkersConfig.body), actor);
  }));

  // ── ランナー・添付画像（D7） ──────────────────────────
  app.get("/api/runners", authed((_, actor) => plane.listRunners(actor)));
  app.post("/api/runners", authed(async (c, actor) => {
    const body = await bodyOf(c, ROUTES.createRunner.body);
    return plane.createRunner(body.name, actor);
  }));

  app.post("/api/runner/blobs", handle(async (c) => {
    if (!blobs) return c.json({ error: "not_found", message: "blob storage not configured" }, 404);
    const hdr = c.req.header("Authorization") ?? "";
    const token = hdr.startsWith("Bearer ") ? hdr.slice("Bearer ".length) : "";
    if (!token || !plane.authenticateRunner(token)) {
      return c.json({ error: "unauthorized", message: "invalid runner token" }, 401);
    }
    const contentType = c.req.header("Content-Type") ?? "application/octet-stream";
    const data = new Uint8Array(await c.req.arrayBuffer());
    if (data.byteLength === 0) return c.json({ error: "invalid", message: "empty body" }, 400);
    if (data.byteLength > 10 * 1024 * 1024) return c.json({ error: "invalid", message: "blob too large (max 10MB)" }, 400);
    return c.json(await blobs.put(data, contentType));
  }));

  app.get("/api/blobs/:id", handle(async (c) => {
    await resolveActor(c);
    if (!blobs) return c.json({ error: "not_found", message: "blob storage not configured" }, 404);
    const entry = await blobs.get(idOf(c));
    if (!entry) return c.json({ error: "not_found", message: "blob not found" }, 404);
    return new Response(new Uint8Array(entry.data), {
      status: 200,
      headers: {
        "Content-Type": entry.contentType,
        "Cache-Control": "private, max-age=31536000, immutable",
      },
    });
  }));

  // ── そのほかの読み出し ────────────────────────────────
  app.get("/api/runs/:id/events", authed((c, actor) =>
    plane.getRunEvents(idOf(c), queryOf(c, ROUTES.runEvents.query).after_seq, actor)));
  app.get("/api/metrics", authed((_, actor) => plane.metrics(actor)));
  app.get("/api/notifications", authed((_, actor) => plane.listNotifications(actor)));
  app.post("/api/push/subscriptions", authed(async (c) => {
    const body = await bodyOf(c, ROUTES.subscribePush.body);
    return plane.subscribePush(body);
  }));

  // ── SSE（§8.1） ──────────────────────────────────────
  app.get("/api/events", async (c) => {
    let actor: UserProfile;
    try {
      actor = await resolveActor(c);
    } catch (e) {
      if (e instanceof UnauthorizedError) return c.json({ error: "unauthorized", message: "login required" }, 401);
      throw e;
    }
    const allowed = plane.accessibleProjectsFor(actor);
    const visible = (ev: DomainEvent): boolean => {
      if (allowed === null) return true;
      const pid = eventProjectId(ev);
      return pid !== null && allowed.has(pid);
    };

    return streamSSE(c, async (stream) => {
      const hdr = c.req.header("Last-Event-ID");
      const q = c.req.query("last_event_id");
      const start = Number(hdr ?? q ?? "0") || 0;
      let chain: Promise<void> = Promise.resolve();
      const send = (id: number, ev: DomainEvent): void => {
        if (!visible(ev)) return;
        chain = chain.then(() => stream.writeSSE({ id: String(id), event: ev.type, data: JSON.stringify(ev) }));
      };
      for (const e of bus.since(start)) send(e.id, e.event);
      const unsub = bus.subscribe((id, ev) => send(id, ev));
      const timer = setInterval(() => {
        chain = chain.then(() => stream.write(": ping\n\n").then(() => undefined));
      }, heartbeatMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref(): void }).unref();
      }
      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(timer);
          unsub();
          resolve();
        });
      });
      clearInterval(timer);
      unsub();
    });
  });

  mountMcp(app, plane, opts?.mcp);
  return app;
}
