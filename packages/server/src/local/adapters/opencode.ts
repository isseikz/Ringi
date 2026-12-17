// opencode CLI アダプタ（--format json）。行の対応表は DESIGN-D4.md §9.1
import type { RunEvent } from "@ringi/core";
import type { CliAdapter, CommandLine, ExitClass, ParseContext, RunSpec } from "./types.ts";
import { baseFields, classifyCommon, cut, parseJsonLine, textEvent, WORKER_DENY_COMMANDS } from "./common.ts";

/** 長さの上限で切れた応答の error の message の接頭辞（classifyExit で crash にする） */
const LENGTH_PREFIX = "応答が長さの上限で切れた";

function parseLine(line: string, ctx: ParseContext): RunEvent[] {
  const obj = parseJsonLine(line);
  if (!obj) return [];
  const events: RunEvent[] = [];
  // sessionID を最初に見た行で run_started を先に出す（1回だけ）
  if (typeof obj.sessionID === "string" && ctx.state.started !== true) {
    ctx.state.started = true;
    events.push({
      ...baseFields(ctx), type: "run_started", runner: "opencode",
      session_id: obj.sessionID, model: ctx.model,
    });
  }
  const part = obj.part as Record<string, unknown> | undefined;
  switch (obj.type) {
    case "text":
      if (part && typeof part.text === "string") events.push(textEvent(ctx, part.text));
      return events;
    case "tool_use": {
      if (!part) return events;
      const state = part.state as Record<string, unknown> | undefined;
      events.push({
        ...baseFields(ctx), type: "tool_call", tool: String(part.tool ?? "unknown"),
        input_summary: cut(JSON.stringify(state?.input ?? {}), 200),
      });
      events.push({
        ...baseFields(ctx), type: "tool_result", tool: String(part.tool ?? "unknown"),
        ok: state?.status === "completed",
        output_summary: cut(String(state?.output ?? ""), 200),
      });
      return events;
    }
    case "step_finish": {
      const tokens = part?.tokens as Record<string, number | undefined> | undefined;
      const cache = tokens?.cache as Record<string, number | undefined> | undefined;
      if (tokens) {
        const input = tokens.input ?? 0;
        const cacheRead = cache?.read ?? 0;
        const usageFields: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cost_usd?: number } = {
          input_tokens: input,
          output_tokens: tokens.output ?? 0,
          cache_read_tokens: cacheRead,
        };
        if (typeof part?.cost === "number") usageFields.cost_usd = part.cost;
        events.push({ ...baseFields(ctx), type: "usage", usage: usageFields });
        // 長さの上限で切れた応答は usage に加えて error を出す（classifyExit で crash にする）
        if (part?.reason === "length") {
          events.push({
            ...baseFields(ctx), type: "error", class: "other",
            message: `${LENGTH_PREFIX}（入力 ${input + cacheRead} トークン）`,
          });
        }
      }
      return events;
    }
    case "error": {
      const errObj = obj.error as Record<string, unknown> | undefined;
      const errData = errObj?.data as Record<string, unknown> | undefined;
      const message =
        (part && typeof part.message === "string" && part.message) ||
        (errData && typeof errData.message === "string" && errData.message) ||
        (errObj && typeof errObj.message === "string" && errObj.message) ||
        (typeof obj.message === "string" && obj.message) ||
        (errObj && typeof errObj.name === "string" && errObj.name) ||
        "opencode error";
      events.push({ ...baseFields(ctx), type: "error", class: "other", message: cut(message, 1000) });
      return events;
    }
    default:
      return events; // step_start などはこの行では run_started だけ
  }
}

function build(spec: RunSpec): CommandLine {
  // 権限は専用のエージェントに書く。最上位の permission はグローバルの設定とキーごとに重なり、順が崩れる（ADR-053）
  const args = ["run", "--format", "json", "-m", spec.model, "--agent", "ringi"];
  if (spec.resumeSessionId !== undefined) args.push("--session", spec.resumeSessionId);
  args.push(spec.prompt);
  const permission: Record<string, unknown> = { webfetch: "deny" };
  if (spec.permissions.mode === "read_only") {
    permission.edit = "deny";
    permission.bash = "deny";
  } else {
    permission.edit = "allow";
    // opencode は後ろのルールが勝つ。* deny → allowTools → allowCommands → deny コマンドの順で並べる
    const bash: Record<string, string> = { "*": "deny" };
    for (const t of spec.permissions.allowTools) bash[t] = "allow";
    const allowCommands = spec.permissions.allowCommands ?? [];
    for (const c of allowCommands) {
      if (c.endsWith("/")) bash[`${c}*`] = "allow";
      else {
        bash[c] = "allow";
        bash[`${c} *`] = "allow";
      }
    }
    if (allowCommands.length > 0) {
      for (const d of WORKER_DENY_COMMANDS) {
        bash[d] = "deny";
        bash[`${d} *`] = "deny";
      }
    }
    permission.bash = bash;
  }
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    compaction: { auto: true },
    agent: { ringi: { mode: "primary", description: "Ringi のワーカー", permission } },
  };
  if (spec.inferenceBaseUrl !== undefined) {
    const provider = spec.model.split("/")[0]!;
    config.provider = { [provider]: { options: { baseURL: spec.inferenceBaseUrl } } };
  }
  const path = `${spec.runDir}/opencode.json`;
  return {
    cmd: "opencode",
    args,
    env: { OPENCODE_CONFIG: path },
    files: [{ path, content: JSON.stringify(config, null, 2) }],
  };
}

/** 共通の終了分類に加え、長さの上限で切れた error があれば exit 0 でも crash にする */
function classifyExit(exitCode: number | null, stderrTail: string, events: RunEvent[]): ExitClass {
  const base = classifyCommon(exitCode, stderrTail, events);
  if (base.kind === "ok") {
    for (const e of events) {
      if (e.type === "error" && e.message.startsWith(LENGTH_PREFIX)) return { kind: "crash", message: e.message };
    }
  }
  return base;
}

export const opencodeAdapter: CliAdapter = {
  runner: "opencode",
  build,
  parseLine,
  classifyExit,
};
