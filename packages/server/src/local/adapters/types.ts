// CLIアダプタのインターフェース。claude / agy / opencode の違いはここで吸収し、
// スーパーバイザは共通イベント（RunEvent）と ExitClass だけを見る。
import type { PermissionMode, ProjectId, Runner, RunEvent } from "@ringi/core";

/** 種類（kind）とPM設定から組み立てる権限。CLIごとの書式への変換はアダプタの責務 */
export interface PermissionProfile {
  mode: PermissionMode;            // read_only / write_scoped
  writePaths: string[];            // write_scoped のとき書き込みを許すパス（worktree 内の相対）
  allowTools: string[];            // 追加で許可するツール（CLIの書式のまま）
  /** ワーカーに許す bash コマンドの前方一致。Ringi の書式で、アダプタが変換する。なければ [] */
  allowCommands?: string[];
  /** 統括MCPツールは常に一括許可（claude: mcp__ringi__*, agy: mcp(ringi/*)） */
  allowRingiMcp: boolean;
}

export interface RunSpec {
  projectId: ProjectId;
  /** run_<ULID> または job_<ULID> */
  executionId: string;
  cwd: string;                     // PMはリポジトリ、ワーカーは worktree
  model: string;
  prompt: string;                  // 新規は指示、再開は注入文（決裁・伝言メモ・催促）
  resumeSessionId?: string;        // あれば再開
  permissions: PermissionProfile;
  /** ローカルの統括MCPエンドポイント。ワーカーには渡さない（PMだけが使う） */
  mcp?: { url: string; token: string };
  /** opencode などで推論先をゲートウェイに向ける場合（プロバイダ設定に書く値） */
  inferenceBaseUrl?: string;
  /** 設定ファイルを書き出す絶対パス（home/run/<runId>） */
  runDir: string;
}

export interface CommandLine {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  /** 起動前に書き出す設定ファイル（例：.mcp.json, .agents/mcp_config.json, opencode.json） */
  files: { path: string; content: string }[];
}

/** プロセス終了の分類。状態遷移のイベントに直結する */
export type ExitClass =
  | { kind: "ok" }                                  // 正常終了（finish_run の有無は別途見る）
  | { kind: "quota"; resetAt?: string }             // 利用上限 → waiting_quota
  | { kind: "auth" }                                // 認証切れ → failed（社長の対応が必要）
  | { kind: "crash"; message: string };             // その他 → failed

export interface ParseContext {
  projectId: ProjectId;
  runId?: string;
  jobId?: string;
  nextSeq: () => number;
  now: () => string;
  model: string;                   // 起動時に指定したモデル（stream-json に載らない CLI 用）
  /** 実行ごとの作業領域（tool_use_id → ツール名の対応など） */
  state: Record<string, unknown>;
}

export interface CliAdapter {
  readonly runner: Runner;
  build(spec: RunSpec): CommandLine;
  /** stream-json（NDJSON）の1行を共通イベントに変換。未知の行は [] を返して捨てる */
  parseLine(line: string, ctx: ParseContext): RunEvent[];
  classifyExit(exitCode: number | null, stderrTail: string, events: RunEvent[]): ExitClass;
}

// 各アダプタの実装（行の対応・build の引数）は DESIGN-D4.md §9.1 の表参照。
