// 統括 MCP エンドポイント。SDK は使わず、Streamable HTTP の JSON 応答モード（ステートレス）を自前で実装する（§2-27・§8.2）。
// SSE は使わない。Mcp-Session-Id は発行しない。送信元部は Bearer トークンで決める。
import type { Hono } from "hono";
import type { ControlPlane } from "../control/plane.ts";

/** サーバの版 */
export const MCP_VERSION: string = "0.1.0";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"];

type RpcId = number | string | null;

function rpcError(id: RpcId, code: number, message: string): object {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function idOf(rec: Record<string, unknown>): RpcId {
  const id = rec["id"];
  return typeof id === "string" || typeof id === "number" ? id : null;
}

export function mountMcp(app: Hono, plane: ControlPlane): void {
  app.get("/mcp", (c) => c.json({ error: "method_not_allowed" }, 405));
  app.delete("/mcp", (c) => c.json({ error: "method_not_allowed" }, 405));

  app.post("/mcp", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
    const projectId = token !== "" ? plane.authenticate(token) : null;
    if (projectId === null) return c.json({ error: "unauthorized" }, 401);

    let msg: unknown;
    try {
      msg = JSON.parse(await c.req.text());
    } catch {
      return c.json(rpcError(null, -32700, "Parse error"));
    }
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
      return c.json(rpcError(null, -32600, "Invalid Request"));
    }
    const rec = msg as Record<string, unknown>;
    if (rec["jsonrpc"] !== "2.0" || typeof rec["method"] !== "string") {
      return c.json(rpcError(idOf(rec), -32600, "Invalid Request"));
    }
    // id がないのは通知。202 で本文なし（notifications/initialized 以外も同じ）
    if (!("id" in rec) || rec["id"] === undefined) return c.body(null, 202);
    const id = idOf(rec);
    const method = rec["method"] as string;
    const params = typeof rec["params"] === "object" && rec["params"] !== null
      ? rec["params"] as Record<string, unknown>
      : {};

    try {
      switch (method) {
        case "initialize": {
          const req = typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "";
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(req) ? req : "2025-06-18";
          return c.json({
            jsonrpc: "2.0", id,
            result: {
              protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "ringi", version: MCP_VERSION },
            },
          });
        }
        case "ping":
          return c.json({ jsonrpc: "2.0", id, result: {} });
        case "tools/list":
          return c.json({ jsonrpc: "2.0", id, result: { tools: plane.toolList(projectId) } });
        case "tools/call": {
          const name = params["name"];
          if (typeof name !== "string") return c.json(rpcError(id, -32602, "Invalid params"));
          const r = plane.callTool(projectId, name, params["arguments"]);
          const body = r.ok
            ? r.output
            : { error: r.error, message: r.message, ...(r.detail !== undefined ? { detail: r.detail } : {}) };
          return c.json({
            jsonrpc: "2.0", id,
            result: {
              content: [{ type: "text", text: JSON.stringify(body) }],
              structuredContent: body,
              isError: !r.ok,
            },
          });
        }
        default:
          return c.json(rpcError(id, -32601, "Method not found"));
      }
    } catch {
      return c.json(rpcError(id, -32603, "Internal error"));
    }
  });
}
