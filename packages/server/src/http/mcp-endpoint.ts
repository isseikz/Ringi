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

export interface McpOptions {
  /** escalate 呼び出し時のローカル画像パス等を事前解決（アップロード）するフック */
  preprocessToolArgs?: (projectId: string, toolName: string, args: unknown) => Promise<unknown>;
}

export interface McpResponse {
  status: 200 | 202;
  body?: unknown;
}

/** JSON-RPC 2.0 メッセージを処理して返す。HTTP /mcp と WebSocket Runner 中継の両方から使う */
export async function handleMcpPayload(
  plane: ControlPlane,
  projectId: string,
  rawText: string,
  opts?: McpOptions,
): Promise<McpResponse> {
  let msg: unknown;
  try {
    msg = JSON.parse(rawText);
  } catch {
    return { status: 200, body: rpcError(null, -32700, "Parse error") };
  }
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
    return { status: 200, body: rpcError(null, -32600, "Invalid Request") };
  }
  const rec = msg as Record<string, unknown>;
  if (rec["jsonrpc"] !== "2.0" || typeof rec["method"] !== "string") {
    return { status: 200, body: rpcError(idOf(rec), -32600, "Invalid Request") };
  }
  // id がないのは通知。202 で本文なし（notifications/initialized 以外も同じ）
  if (!("id" in rec) || rec["id"] === undefined) return { status: 202 };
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
        return {
          status: 200,
          body: {
            jsonrpc: "2.0", id,
            result: {
              protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "ringi", version: MCP_VERSION },
            },
          },
        };
      }
      case "ping":
        return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
      case "tools/list":
        return { status: 200, body: { jsonrpc: "2.0", id, result: { tools: plane.toolList(projectId) } } };
      case "tools/call": {
        const name = params["name"];
        if (typeof name !== "string") return { status: 200, body: rpcError(id, -32602, "Invalid params") };
        const toolArgs = opts?.preprocessToolArgs
          ? await opts.preprocessToolArgs(projectId, name, params["arguments"])
          : params["arguments"];
        const r = plane.callTool(projectId, name, toolArgs);
        const body = r.ok
          ? r.output
          : { error: r.error, message: r.message, ...(r.detail !== undefined ? { detail: r.detail } : {}) };
        return {
          status: 200,
          body: {
            jsonrpc: "2.0", id,
            result: {
              content: [{ type: "text", text: JSON.stringify(body) }],
              structuredContent: body,
              isError: !r.ok,
            },
          },
        };
      }
      default:
        return { status: 200, body: rpcError(id, -32601, "Method not found") };
    }
  } catch {
    return { status: 200, body: rpcError(id, -32603, "Internal error") };
  }
}

export function mountMcp(app: Hono, plane: ControlPlane, opts?: McpOptions): void {
  app.get("/mcp", (c) => c.json({ error: "method_not_allowed" }, 405));
  app.delete("/mcp", (c) => c.json({ error: "method_not_allowed" }, 405));

  app.post("/mcp", async (c) => {
    const auth = c.req.header("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
    const projectId = token !== "" ? plane.authenticate(token) : null;
    if (projectId === null) return c.json({ error: "unauthorized" }, 401);

    const res = await handleMcpPayload(plane, projectId, await c.req.text(), opts);
    if (res.status === 202) return c.body(null, 202);
    return c.json(res.body);
  });
}
