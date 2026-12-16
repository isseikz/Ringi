// Cloudflare Worker エントリポイント（ADR-055）。
// /api/* と /mcp は Durable Object（RingiPlaneDO）へ、それ以外は SvelteKit SPA（ASSETS）へ振り分ける。
import type { CloudEnv } from "./cf-env.ts";
export { RingiPlaneDO } from "./durable-object.ts";

export default {
  async fetch(request: Request, env: CloudEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/") || url.pathname === "/mcp") {
      const id = env.RINGI_PLANE.idFromName("default");
      const stub = env.RINGI_PLANE.get(id);
      return stub.fetch(request);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Ringi Cloud Worker running. Build @ringi/web to serve the SPA.", { status: 200 });
  },
};
