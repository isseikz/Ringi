// 画面の表示名。core の i18n にないもの（ジョブ・稟議の属性）はここに置く
import type { JobStatus, ProjectState } from "@ringi/core";
import { STATE_LABEL, TERMS } from "@ringi/core";

export { STATE_LABEL, TERMS };

export const stateLabel = (s: ProjectState): string => STATE_LABEL[s].ja;

/** 状態ごとに押せる操作（state-machine.ts に合わせる） */
export function actionsFor(s: ProjectState): { action: "start" | "pause" | "resume" | "stop"; label: string }[] {
  const a: { action: "start" | "pause" | "resume" | "stop"; label: string }[] = [];
  if (s === "idle" || s === "done") a.push({ action: "start", label: "開始" });
  if (s === "paused" || s === "failed") a.push({ action: "resume", label: "再開" });
  if (s !== "paused" && s !== "idle" && s !== "done") a.push({ action: "pause", label: "業務停止" });
  if (s !== "idle") a.push({ action: "stop", label: "停止" });
  return a;
}

/** 状態の色の系統（CSS の --tone-*） */
export const STATE_TONE: Record<ProjectState, "quiet" | "go" | "wait" | "warn" | "bad" | "done"> = {
  idle: "quiet",
  running: "go",
  awaiting_decision: "wait",
  waiting_quota: "warn",
  paused: "quiet",
  stalled: "warn",
  failed: "bad",
  done: "done",
};

export const JOB_STATUS: Record<JobStatus, string> = {
  queued: "待ち",
  running: "実行中",
  done: "完了",
  failed: "失敗",
  cancelled: "取消",
};

export const CONFIDENCE: Record<"low" | "mid" | "high", string> = { low: "低", mid: "中", high: "高" };
export const IMPACT: Record<"local" | "project" | "cross_project", string> = {
  local: "局所",
  project: "部全体",
  cross_project: "部をまたぐ",
};

export const NOTIFY_CATEGORY: Record<"new_decision" | "reminder" | "failed" | "completed", string> = {
  new_decision: "稟議",
  reminder: "督促",
  failed: "事故",
  completed: "完了",
};

export const RESOLVED_BY: Record<"by_kind" | "default" | "fallback" | "manual", string> = {
  by_kind: "種類別",
  default: "既定",
  fallback: "迂回",
  manual: "付け替え",
};
