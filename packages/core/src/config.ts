// 設定ファイル（~/.ringi/kinds.yaml・workers.yaml・projects/<id>.yaml）のスキーマ。
// リポジトリ外に置き、PMからは書き込めない。編集はダッシュボード（PC）から。
import { z } from "zod";
import {
  ApprovalPolicy, DisplayName, IsoDateTime, KindId, PermissionMode, PmCli, ProjectId, Runner, WorkerId,
} from "./common.ts";

/** delegate 入力のうち、種類ごとに必須にできる項目（ドット区切りのパス） */
export const RequirablePath = z.enum(["acceptance.test_command", "target_branch", "scope.paths"]);

export const KindDef = z.object({
  description: z.string().min(1),          // MCPツール定義に自動で埋め込まれる
  examples: z.array(z.string()).default([]),
  permissions: PermissionMode,
  requires: z.array(RequirablePath).default([]),
  display_name: DisplayName,               // 例：{ ja: "開発課", en: "Development Section" }
  persona: z.string().optional(),          // 社員名簿の顔グラフィックのアセットID
});
export type KindDef = z.infer<typeof KindDef>;

/** 全プロジェクト共通の種類定義。`other` は必須（どれにも当てはまらない依頼の受け皿） */
export const KindsFile = z.object({
  kinds: z.record(KindId, KindDef),
}).refine((f) => "other" in f.kinds, { message: "kinds.other is required" });
export type KindsFile = z.infer<typeof KindsFile>;

export const WorkerDef = z.object({
  runner: Runner,
  model: z.string().min(1),               // 例：strata/qwen3.8-flash-next, haiku
  max_parallel: z.number().int().min(1).default(1),
  /** 社員（ローカル）か協力会社（外注・課金あり）か。表示とコスト集計に使う */
  billing: z.enum(["internal", "contractor"]),
});
export type WorkerDef = z.infer<typeof WorkerDef>;

/** 全部署共通のワーカー定義（~/.ringi/workers.yaml）。各部は ID を参照するだけ */
export const WorkersFile = z.object({
  workers: z.record(WorkerId, WorkerDef),
});
export type WorkersFile = z.infer<typeof WorkersFile>;

export const FallbackRule = z.object({
  when: z.object({
    worker: WorkerId,
    queue_eta_s_over: z.number().int().positive(),
  }),
  to: WorkerId,
});

/** 書き込みのある課のワーカーに許すコマンド（前方一致、ADR-051）。空・* 含む・前後空白は不可 */
export const WorkerCommand = z.string().regex(/^[^\s*](?:[^*]*[^\s*])?$/);

/** GitHub Milestone に書式を合わせる（将来置き換え可能にするため） */
export const Milestone = z.object({
  number: z.number().int().positive(),
  title: z.string().min(1),
  description: z.string().optional(),
  due_on: IsoDateTime.optional(),
  state: z.enum(["open", "closed"]).default("open"),
});
export type Milestone = z.infer<typeof Milestone>;

/** GitHub Issue 相当。進捗率＝closed / total（マイルストーン単位） */
export const WorkItem = z.object({
  title: z.string().min(1),
  milestone: z.number().int().positive(),
  state: z.enum(["open", "closed"]).default("open"),
});
export type WorkItem = z.infer<typeof WorkItem>;

export const ProjectConfig = z.object({
  project: ProjectId,
  display_name: z.string().min(1),          // 例：「Stepfret部」
  repo_path: z.string().startsWith("/"),
  pm: z.object({
    cli: PmCli,
    model: z.string().min(1),
    persona: z.string().optional(),         // 部長の顔グラフィック
    /** ヘッドレス実行時に許可するツール（CLIの書式のまま渡す） */
    allow_tools: z.array(z.string()).default([]),
  }),
  git: z.object({
    base_branch: z.string().default("main"),
    pull_request: z.boolean().default(false),
    /** 成果の取り込み前に稟議で承認を取るかどうか（ADR-044） */
    merge_approval: z.boolean().default(true),
  }).default({ base_branch: "main", pull_request: false, merge_approval: true }),
  /** ジョブの worktree で CLI の前に実行する準備コマンド（sh -c、ADR-045） */
  worktree_setup: z.string().min(1).optional(),
  /** 書き込みのある課のワーカーに許すコマンド（前方一致、ADR-051） */
  workers: z.object({
    allow_commands: z.array(WorkerCommand).default([]),
    /** ジョブの CLI・worktree_setup・test_command の PATH の前に足すディレクトリ（ADR-052） */
    path: z.array(z.string().min(1)).default([]),
  }).default({ allow_commands: [], path: [] }),
  delegation: z.object({
    default: WorkerId,
    by_kind: z.record(KindId, WorkerId).default({}),
    fallback: z.array(FallbackRule).default([]),
  }),
  /** 共通の種類定義をこのプロジェクトだけ上書きする */
  kinds_override: z.record(KindId, KindDef.partial()).default({}),
  /** report_progress がこの時間なければ stalled（連絡途絶） */
  stall_timeout_min: z.number().int().positive().default(30),
  /** 複数人での決裁ポリシー（ADR-059）。既定 important_all */
  approval_policy: ApprovalPolicy.default("important_all"),
  milestones: z.array(Milestone).default([]),
  work_items: z.array(WorkItem).default([]),
}).superRefine((c, ctx) => {
  const ms = new Set(c.milestones.map((m) => m.number));
  if (ms.size !== c.milestones.length) {
    ctx.addIssue({ code: "custom", path: ["milestones"], message: "duplicate milestone number" });
  }
  c.work_items.forEach((w, i) => {
    if (!ms.has(w.milestone)) {
      ctx.addIssue({ code: "custom", path: ["work_items", i, "milestone"], message: `unknown milestone: ${w.milestone}` });
    }
  });
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

export type RefIssue = { path: (string | number)[]; message: string };

/** 部の設定が参照するワーカーが workers にあるかを調べ、問題の一覧を返す（問題がなければ空配列） */
export function validateProjectRefs(cfg: ProjectConfig, workers: Record<string, WorkerDef>): RefIssue[] {
  const known = new Set(Object.keys(workers));
  const issues: RefIssue[] = [];
  const need = (id: string, path: (string | number)[]) => {
    if (!known.has(id)) issues.push({ path, message: `unknown worker: ${id}` });
  };
  need(cfg.delegation.default, ["delegation", "default"]);
  for (const [k, w] of Object.entries(cfg.delegation.by_kind)) need(w, ["delegation", "by_kind", k]);
  cfg.delegation.fallback.forEach((r, i) => {
    need(r.when.worker, ["delegation", "fallback", i, "when", "worker"]);
    need(r.to, ["delegation", "fallback", i, "to"]);
  });
  return issues;
}

/** 要件で固定した運用値（設定にはしない） */
export const FIXED = {
  /** 決裁待ちの督促は常に1日1回 */
  reminderIntervalHours: 24,
  /** 委譲ジョブの失敗時は同じワーカーで1回だけ再試行し、だめならPMに返す */
  jobRetryLimit: 1,
} as const;
