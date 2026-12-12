// 統括 MCP ツール6本の入力検証と ToolHost への振り分け（DESIGN-D4 §6.9）。
// 送信元部はトークンで決まるため projectId は引数で受け取る。エラーは { ok:false, ... } に写す。
import { z } from "zod";
import {
  buildDelegateToolDescription, DelegationResult as DelegationResultSchema,
  GetDelegationInput, GetPrecedentsInput, ReportProgressInput, TOOLS,
} from "@ringi/core";
import type {
  DelegateInput, DelegateOutput, EscalateInput, FinishRunInput, KindDef,
} from "@ringi/core";
import { PlaneError, ToolError } from "./errors.ts";
import type { Precedent } from "./tickets.ts";

type DelegationResult = z.infer<typeof DelegationResultSchema>;

export type ToolResult =
  | { ok: true; output: unknown }
  | { ok: false; error: string; message: string; detail?: unknown };

/** ControlPlane が実装する（plane.ts）。呼ぶ側は callTool 経由でしか使わない */
export interface ToolHost {
  reportProgress(projectId: string, input: z.infer<typeof ReportProgressInput>): void;
  escalate(projectId: string, input: EscalateInput): { ticket_id: string };
  getPrecedents(projectId: string, input: z.infer<typeof GetPrecedentsInput>): Precedent[];
  finishRun(projectId: string, input: FinishRunInput): void;
  delegate(projectId: string, input: DelegateInput): DelegateOutput;
  getDelegation(projectId: string, jobIds: string[]): DelegationResult[];
}

export function callTool(host: ToolHost, projectId: string, name: string, args: unknown): ToolResult {
  if (!(name in TOOLS)) return { ok: false, error: "unknown_tool", message: `unknown tool: ${name}` };
  const parsed = TOOLS[name as keyof typeof TOOLS].input.safeParse(args ?? {});
  if (!parsed.success) {
    return { ok: false, error: "invalid_input", message: "invalid input", detail: parsed.error.issues };
  }
  try {
    switch (name) {
      case "report_progress":
        host.reportProgress(projectId, parsed.data as z.infer<typeof ReportProgressInput>);
        return { ok: true, output: { ok: true } };
      case "escalate":
        return { ok: true, output: host.escalate(projectId, parsed.data as EscalateInput) };
      case "get_precedents":
        return {
          ok: true,
          output: { precedents: host.getPrecedents(projectId, parsed.data as z.infer<typeof GetPrecedentsInput>) },
        };
      case "finish_run":
        host.finishRun(projectId, parsed.data as FinishRunInput);
        return { ok: true, output: { ok: true } };
      case "delegate":
        return { ok: true, output: host.delegate(projectId, parsed.data as DelegateInput) };
      default:
        return {
          ok: true,
          output: { jobs: host.getDelegation(projectId, (parsed.data as z.infer<typeof GetDelegationInput>).job_ids) },
        };
    }
  } catch (e) {
    if (e instanceof ToolError) {
      const r: { ok: false; error: string; message: string; detail?: unknown } = {
        ok: false, error: e.code, message: e.message,
      };
      if (e.detail !== undefined) r.detail = e.detail;
      return r;
    }
    if (e instanceof PlaneError) return { ok: false, error: e.code, message: e.message };
    throw e;
  }
}

/** tools/list 用。TOOLS の定義順に6本。delegate の説明は実効の種類定義から作る */
export function toolList(kinds: Record<string, KindDef>): { name: string; description: string; inputSchema: object }[] {
  const descriptions: Record<string, string> = {
    report_progress: "日報。マイルストーン番号・状況・やったこと・次にやることを報告する。",
    escalate: "稟議を起案して社長の判断を仰ぐ。必ず先に get_precedents で前例を調べること。",
    get_precedents: "過去の決裁（前例）を検索する。エスカレーションの前に必ず呼ぶ。",
    finish_run: "このランを終える。continue（続きあり）・blocked（稟議待ち、ticket_ids 必須）・done（全工程完了）。ランの最後に必ず呼ぶ。",
    delegate: buildDelegateToolDescription(kinds),
    get_delegation: "委譲したジョブの状態と結果を取得する。",
  };
  return (Object.keys(TOOLS) as (keyof typeof TOOLS)[]).map((name) => ({
    name,
    description: descriptions[name] ?? "",
    inputSchema: z.toJSONSchema(TOOLS[name].input, { io: "input" }),
  }));
}
