// delegate の割り当て解決。PMが申告した kind から、プロジェクト設定に従って委譲先を決める。
// 解決順：①必須項目の検証（不足は差し戻し） → ②by_kind（なければ default） → ③fallback → ④権限プロファイル
import type { DelegateInput, KindDef, ProjectConfig } from "@ringi/core";

export interface WorkerLoad {
  /** そのワーカーに今積んだ場合の待ち時間見積り（秒） */
  etaS: number;
}

export type Resolution =
  | {
      ok: true;
      kind: string;
      worker: string;
      resolvedBy: "by_kind" | "default" | "fallback";
      fallbackReason?: string;
      permissions: KindDef["permissions"];
    }
  | { ok: false; error: "unknown_kind" | "missing_required"; kind: string; missing: string[] };

/** 共通の種類定義にプロジェクトの上書きを重ねる */
export function effectiveKinds(common: Record<string, KindDef>, cfg: ProjectConfig): Record<string, KindDef> {
  const out: Record<string, KindDef> = { ...common };
  for (const [id, patch] of Object.entries(cfg.kinds_override)) {
    const base = out[id];
    if (base) out[id] = { ...base, ...patch } as KindDef;
  }
  return out;
}

function readPath(input: DelegateInput, path: string): unknown {
  switch (path) {
    case "acceptance.test_command": return input.acceptance.test_command;
    case "target_branch": return input.target_branch;
    case "scope.paths": return input.scope.paths.length ? input.scope.paths : undefined;
    default: return undefined;
  }
}

export function resolveDelegation(
  input: DelegateInput,
  kinds: Record<string, KindDef>,
  cfg: ProjectConfig,
  load: (worker: string) => WorkerLoad,
): Resolution {
  const kind = input.kind;
  const def = kinds[kind];
  if (!def) return { ok: false, error: "unknown_kind", kind, missing: [] };

  const missing = def.requires.filter((p) => {
    const v = readPath(input, p);
    return v === undefined || v === "";
  });
  if (missing.length) return { ok: false, error: "missing_required", kind, missing };

  const byKind = cfg.delegation.by_kind[kind];
  let worker = byKind ?? cfg.delegation.default;
  let resolvedBy: "by_kind" | "default" | "fallback" = byKind ? "by_kind" : "default";
  let fallbackReason: string | undefined;

  // fallback は最初に該当した1件だけ適用（連鎖はしない）
  for (const rule of cfg.delegation.fallback) {
    if (rule.when.worker !== worker) continue;
    const eta = load(worker).etaS;
    if (eta > rule.when.queue_eta_s_over) {
      fallbackReason = `${worker} の待ち見込み ${eta}s が ${rule.when.queue_eta_s_over}s を超過`;
      worker = rule.to;
      resolvedBy = "fallback";
      break;
    }
  }

  return { ok: true, kind, worker, resolvedBy, fallbackReason, permissions: def.permissions };
}
