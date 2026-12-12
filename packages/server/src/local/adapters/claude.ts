// claude CLI アダプタ（stream-json）。行の対応表は DESIGN-D4.md §9.1
import type { RunEvent } from "@ringi/core";
import type { CliAdapter, CommandLine, ParseContext, RunSpec } from "./types.ts";
import { baseFields, classifyCommon, cut, parseJsonLine, errorClassOf, textEvent, WORKER_DENY_COMMANDS } from "./common.ts";

/** tool_result の content（文字列か [{type:"text",text}] を連結） */
function resultContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
      .join("");
  }
  return "";
}

function toolNames(ctx: ParseContext): Record<string, string> {
  if (typeof ctx.state.toolNames !== "object" || ctx.state.toolNames === null) ctx.state.toolNames = {};
  return ctx.state.toolNames as Record<string, string>;
}

function parseLine(line: string, ctx: ParseContext): RunEvent[] {
  const obj = parseJsonLine(line);
  if (!obj) return [];
  switch (obj.type) {
    case "system": {
      if (obj.subtype !== "init") return [];
      return [{
        ...baseFields(ctx), type: "run_started", runner: "claude",
        session_id: String(obj.session_id ?? ""),
        model: typeof obj.model === "string" ? obj.model : ctx.model,
      }];
    }
    case "assistant": {
      const events: RunEvent[] = [];
      const message = obj.message as { content?: unknown } | undefined;
      const content = message?.content;
      if (!Array.isArray(content)) return [];
      for (const raw of content) {
        if (typeof raw !== "object" || raw === null) continue;
        const part = raw as Record<string, unknown>;
        if (part.type === "text" && typeof part.text === "string") {
          events.push(textEvent(ctx, part.text));
        } else if (part.type === "tool_use") {
          const names = toolNames(ctx);
          const name = String(part.name ?? "unknown");
          if (typeof part.id === "string") names[part.id] = name;
          events.push({
            ...baseFields(ctx), type: "tool_call", tool: name,
            input_summary: cut(JSON.stringify(part.input ?? {}), 200),
          });
        }
        // thinking などは []（出さない）
      }
      return events;
    }
    case "user": {
      const events: RunEvent[] = [];
      const message = obj.message as { content?: unknown } | undefined;
      const content = message?.content;
      if (!Array.isArray(content)) return [];
      const names = toolNames(ctx);
      for (const raw of content) {
        if (typeof raw !== "object" || raw === null) continue;
        const part = raw as Record<string, unknown>;
        if (part.type !== "tool_result") continue;
        events.push({
          ...baseFields(ctx), type: "tool_result",
          tool: (typeof part.tool_use_id === "string" ? names[part.tool_use_id] : undefined) ?? "unknown",
          ok: !part.is_error,
          output_summary: cut(resultContentText(part.content), 200),
        });
      }
      return events;
    }
    case "rate_limit_event": {
      const info = obj.rate_limit_info as { status?: string; resetsAt?: number } | undefined;
      if (!info || info.status === "allowed") return [];
      const e: RunEvent = {
        ...baseFields(ctx), type: "error", class: "quota", message: `rate limit ${info.status ?? "rejected"}`,
      };
      if (typeof info.resetsAt === "number") e.retry_at = new Date(info.resetsAt * 1000).toISOString();
      return [e];
    }
    case "result": {
      const events: RunEvent[] = [];
      const u = obj.usage as Record<string, number | undefined> | undefined;
      if (u) {
        const usageFields: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cost_usd?: number } = {
          input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          output_tokens: u.output_tokens ?? 0,
          cache_read_tokens: u.cache_read_input_tokens ?? 0,
        };
        if (typeof obj.total_cost_usd === "number") usageFields.cost_usd = obj.total_cost_usd;
        events.push({ ...baseFields(ctx), type: "usage", usage: usageFields });
      }
      if (obj.is_error) {
        const message = typeof obj.result === "string" ? obj.result : "result error";
        const status = typeof obj.api_error_status === "number" ? obj.api_error_status : undefined;
        events.push({ ...baseFields(ctx), type: "error", class: errorClassOf(message, status), message });
      }
      return events;
    }
    default:
      return [];
  }
}

function build(spec: RunSpec): CommandLine {
  const args = ["-p", spec.prompt, "--output-format", "stream-json", "--verbose", "--model", spec.model];
  if (spec.resumeSessionId !== undefined) args.push("--resume", spec.resumeSessionId);
  const allowed = ["Read", "Glob", "Grep"];
  if (spec.permissions.mode === "write_scoped") {
    for (const p of spec.permissions.writePaths) {
      const p2 = p.replace(/\/+$/, "");
      allowed.push(`Edit(${p2}/**)`, `Write(${p2}/**)`);
    }
  }
  allowed.push(...spec.permissions.allowTools);
  const allowCommands = spec.permissions.mode === "write_scoped" ? spec.permissions.allowCommands ?? [] : [];
  for (const c of allowCommands) {
    allowed.push(c.endsWith("/") ? `Bash(${c}*)` : `Bash(${c}:*)`);
  }
  if (spec.permissions.allowRingiMcp) allowed.push("mcp__ringi");
  const disallowed = allowCommands.length > 0
    ? `Task,${WORKER_DENY_COMMANDS.map((d) => `Bash(${d}:*)`).join(",")}`
    : "Task";
  args.push("--allowedTools", allowed.join(","), "--disallowedTools", disallowed);
  const files: { path: string; content: string }[] = [];
  if (spec.mcp) {
    const path = `${spec.runDir}/mcp.json`;
    args.push("--mcp-config", path, "--strict-mcp-config");
    files.push({
      path,
      content: JSON.stringify({
        mcpServers: { ringi: { type: "http", url: spec.mcp.url, headers: { Authorization: `Bearer ${spec.mcp.token}` } } },
      }, null, 2),
    });
  }
  return { cmd: "claude", args, env: {}, files };
}

export const claudeAdapter: CliAdapter = {
  runner: "claude",
  build,
  parseLine,
  classifyExit: classifyCommon,
};
