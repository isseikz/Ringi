// agy CLI アダプタ（stream-json）。行の対応表は DESIGN-D4.md §9.1
import type { RunEvent } from "@ringi/core";
import type { CliAdapter, CommandLine, ParseContext, RunSpec } from "./types.ts";
import { baseFields, classifyCommon, cut, parseJsonLine, errorClassOf, parseResetsIn, textEvent } from "./common.ts";

function parseLine(line: string, ctx: ParseContext): RunEvent[] {
  const obj = parseJsonLine(line);
  if (!obj) return [];
  switch (obj.event) {
    case "init":
      return [{
        ...baseFields(ctx), type: "run_started", runner: "agy",
        session_id: String(obj.conversation_id ?? ""), model: ctx.model,
      }];
    case "step_update": {
      const su = obj.step_update as Record<string, unknown> | undefined;
      if (!su) return [];
      if (su.step_type === "tool") {
        const tool = String(su.tool_name ?? "unknown");
        const info = su.tool_info as Record<string, unknown> | undefined;
        if (su.state === "ACTIVE") {
          return [{
            ...baseFields(ctx), type: "tool_call", tool,
            input_summary: cut(JSON.stringify(info?.parameters ?? {}), 200),
          }];
        }
        // DONE 以外の終了状態（ERROR / FAILED / CANCELLED など）は ok=false
        return [{
          ...baseFields(ctx), type: "tool_result", tool,
          ok: su.state === "DONE",
          output_summary: cut(String(info?.output ?? ""), 200),
        }];
      }
      if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
        return [textEvent(ctx, su.text_delta)];
      }
      return [];
    }
    case "result": {
      const r = obj.result as Record<string, unknown> | undefined;
      if (!r) return [];
      const events: RunEvent[] = [];
      const u = r.usage as Record<string, number | undefined> | undefined;
      if (u) {
        const usageFields: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cost_usd?: number } = {
          input_tokens: u.input_tokens ?? 0,
          output_tokens: u.output_tokens ?? 0,
          cache_read_tokens: u.cache_read_tokens ?? 0,
        };
        if (typeof u.cost_usd === "number") usageFields.cost_usd = u.cost_usd;
        events.push({ ...baseFields(ctx), type: "usage", usage: usageFields });
      }
      if (r.status === "ERROR") {
        const message = typeof r.error === "string" ? r.error : "result error";
        const cls = errorClassOf(message);
        const retryAt = cls === "quota" ? parseResetsIn(message, ctx.now()) : undefined;
        events.push({ ...baseFields(ctx), type: "error", class: cls, message, ...(retryAt !== undefined ? { retry_at: retryAt } : {}) });
      }
      return events;
    }
    default:
      return [];
  }
}

const RINGI_MCP_ALLOW = [
  "mcp(ringi/*)",
  "mcp(ringi/report_progress)",
  "mcp(ringi/escalate)",
  "mcp(ringi/get_precedents)",
  "mcp(ringi/finish_run)",
  "mcp(ringi/delegate)",
  "mcp(ringi/get_delegation)",
];

function build(spec: RunSpec): CommandLine {
  const settingsPath = `${spec.cwd}/.agents/settings.json`;
  const args = ["-p", spec.prompt, "--output-format", "stream-json", "--model", spec.model, "--settings", settingsPath];
  if (spec.resumeSessionId !== undefined) args.push("--conversation", spec.resumeSessionId);
  const allow: string[] = ["read_file(*)"];
  if (spec.permissions.mode === "write_scoped") {
    for (const p of spec.permissions.writePaths) {
      const p2 = p.replace(/\/+$/, "");
      allow.push(`write_file(${p2}/**)`);
    }
  }
  allow.push(...spec.permissions.allowTools);
  if (spec.permissions.allowRingiMcp) allow.push(...RINGI_MCP_ALLOW);
  const files: { path: string; content: string }[] = [
    {
      path: settingsPath,
      content: JSON.stringify({ permissions: { allow } }, null, 2),
    },
  ];
  if (spec.mcp) {
    files.push({
      path: `${spec.cwd}/.agents/mcp_config.json`,
      content: JSON.stringify({
        mcpServers: {
          ringi: {
            url: spec.mcp.url,
            serverUrl: spec.mcp.url,
            headers: { Authorization: `Bearer ${spec.mcp.token}` },
          },
        },
      }, null, 2),
    });
  }
  return { cmd: "agy", args, env: {}, files };
}

export const agyAdapter: CliAdapter = {
  runner: "agy",
  build,
  parseLine,
  classifyExit: classifyCommon,
};
