// 画面（packages/web のビルド結果）を配る。API と MCP 以外の GET は SPA なので index.html を返す（DESIGN-D5 §1）
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";

export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../../web/build", import.meta.url));

/** API のルートを登録した後に呼ぶ。root に index.html がなければ何もしない（false を返す） */
export function mountWeb(app: Hono, root: string): boolean {
  if (!existsSync(join(root, "index.html"))) return false;
  const isApi = (p: string) => p === "/mcp" || p.startsWith("/api/") || p === "/api";
  app.use("*", async (c, next) => (isApi(c.req.path) ? next() : serveStatic({ root })(c, next)));
  app.get("*", async (c, next) => (isApi(c.req.path) ? next() : serveStatic({ root, path: "index.html" })(c, next)));
  return true;
}
