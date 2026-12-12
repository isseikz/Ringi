# Ringi 設計 D4（コントロールプレーン・HTTP・CLIアダプタ）

要件は[「Ringi 要件定義書」](REQUIREMENTS.md)、D1〜D3 は [DESIGN.md](DESIGN.md) を前提とする。
D4 では、PM とワーカーを実際に起動し、稟議の起案から決裁・再開までを1プロセスで回せるようにする。

- 範囲：DB 層、稟議・決裁・前例、統括 MCP（HTTP）、REST＋SSE、スーパーバイザ実行系、ジョブキューと worktree、CLI アダプタ 3 種（claude / agy / opencode）
- 範囲外（次回以降）：ゲートウェイ、UI（SvelteKit）、Web Push の送信（通知は DB 記録と SSE まで）

## 1. 社長判断（2026-10-18）

| # | 論点 | 決定 |
| --- | --- | --- |
| P1 | D4 の範囲 | 中核＋HTTP＋アダプタ |
| P2 | PM がジョブ待ちで `finish_run(continue)` を呼んだとき | 状態は `running` のまま再開を保留し、その部のジョブが1件終わったら再開する |
| P3 | `finish_run(blocked)` 後の再開条件 | その部の `blocking=all` の未決稟議がゼロになったら再開（`partial` は待たない） |
| P4 | ワーカー定義の置き場所 | `~/.ringi/workers.yaml` に全部署共通で定義する。各部は ID を参照するだけ |
| P5 | `blocked` で挙げた稟議がすべて `partial` | `finish_run` がツールエラーで拒否し、`continue` を使うよう伝える |
| P6 | opencode の推論先 | Strata（ローカル Qwen）。D4 ではゲートウェイがないため Strata に直接つなぐ（設定値で切り替え） |

## 2. 設計判断（D4 で決めたこと）

| # | 決めたこと | 理由 |
| --- | --- | --- |
| 13 | DB に触るのは `src/control/` だけ。ローカル実行系（`src/local/`）とはコマンドと報告の2つのインターフェースだけで話す | 要件「スーパーバイザは DB を直接触らない」。将来のクラウド分離の境界 |
| 14 | 実行系へのコマンドは `start_run / resume_with_decision / nudge / pause / cancel / start_job` の6語 | 要件の5語に、ワーカー起動の `start_job` を足した |
| 15 | CLI のパス・作業ディレクトリ・許可ツール・MCP トークンはコマンドに載せず、実行系がローカル設定から引く | 要件「ローカル設定にだけ持たせる」 |
| 16 | 時間で起きること（予算待ちの解除・連絡途絶・督促）はタイマーを持たず、`tick(now)` が DB の状態から毎回判定する | 再起動しても失われない。テストで時刻を渡せる |
| 17 | 連絡途絶（`report_timeout`）は PM に SIGINT を送るだけにし、催促ランはそのプロセスが終わってから起動する | 1部1ランの一意制約を守るため |
| 18 | 社長の操作（停止・業務停止）で割り込んだランの終了は、状態遷移に渡さない | 「業務停止の後に勝手に再開した」を防ぐ |
| 19 | 前のランがまだ終わっていないのに起動が必要になったら、終了まで起動を保留する（メモリ内） | 一意制約違反を起こさない |
| 20 | `escalate` は、同じランで `get_precedents` を呼んでいなければ拒否する | 要件「エスカレーション前に必ず呼ばせる」を仕組みで守る |
| 21 | 再開プロンプトには、注入の種類にかかわらず未注入の決裁と伝言メモを必ず全部載せる | 取りこぼしをなくす（DESIGN.md の優先順位は先頭文の選び方として残す） |
| 22 | 前例は決裁時に索引へ入れ、取り消し時に消す | 再開前でも他部が参照できる |
| 23 | ジョブの再試行は最初の受付時刻のまま並び直す | 再試行で後回しにならないように |
| 24 | ワーカーの成果は worktree 上で Ringi がコミットし、ブランチ `ringi/<job_id>` に残す。worktree は毎回消す | 要件「成果はブランチまで」。ディスクを残さない |
| 25 | 読み取り専用の種類で作業ツリーが変わったら `write_in_read_only`、範囲外のファイルが変わったら `out_of_scope` で失敗にする | 要件「誤申告は失敗として表に出る」 |
| 26 | 「停止」はその部の待ち・実行中ジョブを取り消す。「業務停止」はジョブを止めない | 停止は新規セッションからやり直す操作なので |
| 27 | 統括 MCP は SDK を使わず、Streamable HTTP の JSON 応答モード（ステートレス）を自前で実装する | 必要なのは initialize / tools/list / tools/call / ping だけ。zod 4 の `z.toJSONSchema` で入力スキーマを出せる |
| 28 | HTTP は Hono（`@hono/node-server`）。テストは `app.request()` で行い、ポートを開かない | 軽く、SSE の補助がある |
| 29 | DB は `node:sqlite`（Node 22.5+ 同梱、同期 API）。ネイティブ依存を入れない | FTS5 trigram が使えることを確認済み |
| 30 | CLI のイベントに使用量（usage）の種類を足し、ランの終了イベント（`run_finished`）はコントロールプレーンが作る | 終了時に `finish_run` の有無を知っているのはコントロールプレーンだけ |

## 3. 構成

```
packages/core/src/
  config.ts          + WorkersFile、ProjectConfig から delegation.workers を削除、validateProjectRefs
  events.ts          + RunEvent に "usage"
  api.ts             + listWorkers / getWorkersConfig / putWorkersConfig
packages/server/src/
  supervisor/state-machine.ts   （既存）ジョブ待ちと割り込みの変更（§5）
  queue/order.ts                （既存）
  delegation/resolve.ts         （既存）WorkerDef を workers.yaml から受け取る
  clock.ts                      Clock と ID 生成
  control/                      コントロールプレーン。DB に触るのはここだけ
    db.ts                       openDb, tx
    config-store.ts             設定の読み込み・保存・スナップショット・トークン
    bus.ts                      DomainEvent のバス（SSE の再送用リングバッファ）
    prompts.ts                  PM／ワーカーへのプロンプト生成（純粋関数）
    tickets.ts                  稟議・決裁・前例・伝言メモ
    notifications.ts            通知の記録
    jobs.ts                     ジョブの記録・キュー・振り分け・再試行
    plane.ts                    ControlPlane：上を束ね、状態遷移と Effect を実行する
    mcp-tools.ts                統括 MCP ツール6本の処理
    errors.ts                   PlaneError
  local/                        ローカル実行系（将来もこの機械に残る）
    adapters/claude.ts, agy.ts, opencode.ts, index.ts
    process.ts                  CLI プロセスの起動・行分割・割り込み
    worktree.ts                 git worktree の作成・コミット・削除
    acceptance.ts               完了条件（test_command）の実行
    executor.ts                 LocalExecutor：コマンドを受けて PM／ワーカーを動かす
    local-settings.ts           ~/.ringi/local.yaml（CLI のパス、推論先、MCP の URL）
  http/
    app.ts                      REST＋SSE（Hono）
    mcp-endpoint.ts             /mcp（JSON-RPC 2.0）
  main.ts                       配線と起動
```

### 境界

```
            REST/SSE                    /mcp (Bearer トークン)
 クライアント ───▶ http/app.ts ◀────── PM（claude / agy）
                     │                    │
                     ▼                    ▼
              ┌──────────── ControlPlane（control/）───────────┐
              │ 状態遷移・稟議・ジョブ・通知・SQLite            │
              └───────┬───────────────────────▲───────────────┘
        ExecutorCommand│                       │ExecutionSink（報告）
                       ▼                       │
              ┌──────── LocalExecutor（local/）─┴──────────────┐
              │ アダプタ・プロセス・worktree・test_command       │
              └────────────────────────────────────────────────┘
```

```ts
// control/plane.ts から export
export type ExecutorCommand =
  | { type: "start_run"; projectId: string; runId: string; prompt: string }
  | { type: "resume_with_decision"; projectId: string; runId: string; sessionId: string; prompt: string }
  | { type: "nudge"; projectId: string; runId: string; sessionId: string; prompt: string }
  | { type: "pause"; projectId: string; runId: string }                       // SIGINT
  | { type: "cancel"; projectId: string; runId?: string; jobId?: string }      // SIGTERM
  | {
      type: "start_job"; projectId: string; jobId: string; attempt: number;
      worker: string; kind: string; permissions: "read_only" | "write_scoped";
      input: DelegateInput; prompt: string;
    };

export interface Executor { execute(cmd: ExecutorCommand): void }

export type JobFailure = "exit" | "quota" | "auth" | "crash" | "test_failed" | "out_of_scope" | "write_in_read_only";
export interface JobOutcome {
  ok: boolean;
  failure?: JobFailure;
  message?: string;
  summary?: string;        // 最後の assistant_text
  branch?: string;
  diffStat?: string;
  testResult?: { passed: boolean; output_tail: string };
}

/** 実行系 → コントロールプレーンの報告 */
export interface ExecutionSink {
  runStarted(runId: string, pid: number): void;
  runEvents(runId: string, events: RunEvent[]): void;     // run_started を含めば session_id を保存
  runExited(runId: string, exitCode: number | null, exit: ExitClass): void;
  jobStarted(jobId: string, pid: number, worktreePath: string, branch?: string): void;
  jobEvents(jobId: string, events: RunEvent[]): void;
  jobFinished(jobId: string, outcome: JobOutcome): void;
}
```

`resume_with_decision` は決裁・伝言メモ・continue のどれを注入する場合にも使う（中身はプロンプトで区別）。

## 4. 設定ファイル

置き場所は `RINGI_HOME`（既定 `~/.ringi`）。

| ファイル | 内容 | 書き込み |
| --- | --- | --- |
| `kinds.yaml` | 種類（既存） | 手編集 |
| `workers.yaml` | ワーカー定義（P4）。`workers: { <id>: WorkerDef }` | ダッシュボード |
| `projects/<id>.yaml` | 部の設定。`delegation` は `default / by_kind / fallback` のみ。`git.merge_approval`（取り込み前の稟議、既定 true。ADR-044）、`worktree_setup`（ジョブの worktree の準備コマンド、任意。ADR-045） | ダッシュボード |
| `local.yaml`（任意） | `cli: { claude, agy, opencode }`（実行ファイルのパス）、`inference_base_url`、`mcp_url`、`port`、`hosts`（待ち受けアドレス、既定 `[127.0.0.1]`。ADR-041）、`repo_roots`（部の新設で候補に出すリポジトリの親ディレクトリ、既定 `[~/Projects]`。ADR-050） | 手編集 |
| `tokens/<id>.token` | MCP 接続トークン（平文、0600）。DB にはハッシュ | 自動生成 |
| `ringi.db` | SQLite | 自動 |
| `run/<run_id>/` | CLI に渡す設定ファイル（mcp.json など） | 自動 |
| `worktrees/<project>/<job_id>/` | ジョブの作業ツリー（終わったら消す） | 自動 |

- 部の設定とワーカー定義の食い違い（存在しないワーカーの参照）は `validateProjectRefs(cfg, workers)` が検出し、読み込み・保存を拒否する
- 設定のスナップショットは部ごとに、割り当てを決める3つ（実効の種類定義・ワーカー定義・部の設定）を1つの YAML にまとめて保存する。`config_snapshots.project_id` は常に部の ID

## 5. 状態遷移の変更

`Context` に2項目、`MachineEvent` に1種類を足す。

```ts
interface Context {
  // 既存の項目に加えて
  activeRun: boolean;        // 実行中の PM ランがある
  outstandingJobs: number;   // その部の queued / running のジョブ数
}
type MachineEvent = /* 既存 */ | { type: "job_settled" };   // その部のジョブが done / failed / cancelled になった
```

| 状態 | イベント | 条件 | 次の状態 | Effect | reason |
| --- | --- | --- | --- | --- | --- |
| running | finish_continue | outstandingJobs > 0 | running | reset_nudges | `finish_run(continue):waiting_jobs` |
| running | finish_continue | outstandingJobs = 0 | running | reset_nudges, launch(resume, 注入) | `finish_run(continue)`（既存） |
| running | job_settled | !activeRun | running | launch(resume, resumeInject(continue)) | `job_settled` |
| running | job_settled | activeRun | running | なし | `ignored:job_settled` |
| running / stalled | report_timeout | nudgeCount < maxNudges | stalled | interrupt_run のみ | `report_timeout` |
| running / stalled | report_timeout | nudgeCount ≥ maxNudges | failed | interrupt_run, notify(failed) | `report_timeout:nudge_limit`（既存） |
| 任意 | user_pause / user_stop | activeRun のときだけ | （既存どおり） | interrupt_run | 既存 |

- `report_timeout` で割り込んだランが終わると `exited_without_finish` が届き、既存の規則で催促ラン（stalled＋launch nudge）になる
- `user_pause` / `user_stop` の割り込みは、状態ではなく `activeRun` で決める（ジョブ待ちの running にはプロセスがない）
- それ以外の既存の振る舞いとテストは変えない

## 6. コントロールプレーン

### 6.1 共通

```ts
// clock.ts
export interface Clock { now(): string }                // ISO 8601 UTC（…Z）
export const systemClock: Clock;
export function ulid(nowMs: number, rand?: () => number): string;   // 26文字 Crockford Base32
export const newRunId: (c: Clock) => string;   // "run_" + ulid
export const newJobId: (c: Clock) => string;   // "job_" + ulid

// control/errors.ts
export class PlaneError extends Error {
  constructor(public code: "not_found" | "conflict" | "invalid" | "forbidden", message: string) {}
}
```

```ts
// control/db.ts
export function openDb(file: string): DatabaseSync;   // ":memory:" 可。schema_version がなければ schema.sql を流す
export function tx<T>(db: DatabaseSync, fn: () => T): T;   // BEGIN IMMEDIATE / COMMIT / ROLLBACK
```

### 6.2 DB スキーマの変更（v1 を直接修正。未リリースのため移行は不要）

| テーブル | 変更 |
| --- | --- |
| runs | `+ interrupt_reason TEXT CHECK (IN ('user','stall'))`、`+ precedents_checked_at TEXT`、`inject_kind` はそのまま |
| jobs | `+ pid INTEGER`、`+ failure TEXT`（JobFailure） |
| projects | `+ display_name` は既存。変更なし |
| config_snapshots | `project_id` を NOT NULL に |
| events | type に `usage` が入る（CHECK なし。変更不要） |

### 6.3 ControlPlane の公開 API

```ts
export interface PlaneDeps {
  db: DatabaseSync;
  clock: Clock;
  config: ConfigStore;           // config-store.ts
  executor: Executor;
  bus: EventBus;
}
export class ControlPlane implements ExecutionSink {
  constructor(deps: PlaneDeps);
  // 部
  listProjects(): ProjectSummary[];
  getProject(id: string): ProjectSummary;                         // なければ not_found
  control(id: string, action: "start" | "pause" | "resume" | "stop"): void;
  postMemo(id: string, text: string): { memo_id: string };
  // 稟議
  listTickets(q: { status?: TicketStatus; project_id?: string }): Ticket[];
  getTicket(id: string): Ticket;
  decide(id: string, req: DecideRequest): void;
  revokeDecision(id: string): void;
  bulkApprove(ids: string[]): { approved: string[]; rejected: string[] };
  // ジョブ
  listJobs(q: { worker?: string; status?: JobStatus }): Job[];
  markUrgent(jobId: string): void;
  reassignJob(jobId: string, worker: string): void;
  listWorkers(): WorkerStatus[];                                   // §8
  // そのほか
  getRunEvents(runId: string, afterSeq?: number): RunEvent[];     // ExecutionSink.runEvents と名前が重なるため get を付ける
  metrics(): Metrics;
  listNotifications(): Notification[];
  subscribePush(sub: PushSubscriptionInput): { subscription_id: string };
  // MCP
  authenticate(bearerToken: string): string | null;                // projectId
  callTool(projectId: string, name: ToolName, args: unknown): ToolResult;
  toolList(projectId: string): { name: string; description: string; inputSchema: object }[];
  // 時間と復元
  tick(): void;
  recover(): void;
  // ExecutionSink の6メソッド
}
export type ToolResult = { ok: true; output: unknown } | { ok: false; error: string; message: string; detail?: unknown };
```

### 6.4 イベント処理（`handleEvent`、内部）

1. トランザクション内で部の行と Context を読む
   - `pendingBlockingTickets`：その部の `blocking='all' AND status='pending'` の件数
   - `hasUnappliedDecisions`：`status='decided'` があるか
   - `hasPendingMemos`、`nudgeCount`、`pausedFrom`、`activeRun`、`outstandingJobs`
   - `maxNudges = 2`、`quotaRetryAt = now + 30 分`
2. `transition()` を呼ぶ。状態が変わったか Effect があれば、`projects.state` と `project_transitions` を更新する（`ignored:*` で Effect なしなら何も書かない）
3. Effect を同じトランザクション内で DB に反映し、実行系へのコマンドを溜める
   - `reset_nudges` → `nudge_count = 0`
   - `schedule` → `quota_reset_at = at`
   - `notify` → 通知を記録（completed / failed、blocking=false）
   - `interrupt_run` → 実行中ランに `interrupt_reason`（`report_timeout` なら `stall`、それ以外は `user`）を入れ、`pause` コマンド
   - `launch` → 実行中ランがあれば保留（§2-19）。なければ §6.5
   - `paused` に入るときは `paused_from` に元の状態を入れる
   - `user_stop` のときは `session_id = NULL` にし、その部の queued ジョブを cancelled、running ジョブに `cancel` コマンド
4. コミット後にコマンドを送り、`project_state` を bus に流す

### 6.5 ランの起動

1. `runs` に行を作る（`mode`、`inject_kind`、`cli` は部の設定）。`inject='nudge'` なら `nudge_count += 1`
2. プロンプトを作る（§6.7）。未注入の決裁（`status='decided'`）の稟議に `status='applied'`・`applied_run_id`、未注入メモに `consumed_run_id` を入れる
3. コマンド：`mode='new'` → `start_run`、`inject='nudge'` → `nudge`、それ以外 → `resume_with_decision`（`sessionId` は `projects.session_id`）
4. resume が必要なのに `session_id` がない場合は `start_run` に切り替える

### 6.6 ランの終了（`runExited`）

1. `runs.ended_at / exit_code`、使用量（その実行の `usage` イベントの合計）を記録し、`run_finished` イベント（`finish_called = finish_status IS NOT NULL`）を保存する
2. `interrupt_reason='user'` なら状態遷移に渡さない
3. それ以外はイベントに変換して `handleEvent`：`quota` → `quota_hit(resetAt)`、`auth` → `crashed("auth")`、`crash` → `crashed(message)`、`ok` で `finish_status` あり → `finish_<status>`、なし → `exited_without_finish`
4. その部に保留中の起動があれば実行する（§6.5）

### 6.7 プロンプト（`control/prompts.ts`、純粋関数、日本語固定）

```ts
export function initialPrompt(p: { displayName: string; milestones: Milestone[] }): string;
export function resumePrompt(p: {
  inject: "decisions" | "memo" | "nudge" | "continue";
  decisions: { ticket_id: string; verdict: "approve" | "send_back"; option_label?: string; note?: string }[];
  memos: string[];
}): string;
export function jobPrompt(input: DelegateInput): string;
```

- `initialPrompt`：部長としての役割、6ツールの使い方の要点（委譲は delegate だけ、エスカレーション前に get_precedents、ランの最後に必ず finish_run、判断待ちで他に作業がなければ finish_run(blocked)）、工程表（マイルストーン番号・タイトル・期限）
- `resumePrompt`：先頭文（nudge／continue のときだけ）＋ 決裁文（`decisionInjection` を稟議 ID 順に改行で連結）＋ 伝言メモ（`社長からの伝言：<text>` を作成順）。決裁とメモがどちらも空で inject が decisions／memo なら continue の先頭文を使う
  - continue：`前回の続きから作業を再開してください。委譲したジョブの結果は get_delegation で確認できます。`
  - nudge：`連絡が途絶えています。report_progress で現状を報告し、ランの最後に必ず finish_run を呼んでください。`
- `jobPrompt`：task、context、完了条件（箇条書き）、test_command（あれば「最後にこのコマンドが通ること」）、scope.paths（write のとき「この範囲外は変更しない」）、target_branch

### 6.8 稟議・決裁・前例（`control/tickets.ts`）

- **escalate**（MCP）：実行中ランが必要（なければ `no_active_run`）。そのランで `get_precedents` 未呼び出しなら `precedents_not_checked`。入力は `EscalateInput` で検証し、本文は `TicketBody` でも検証する。ID は全体連番 `T-0001`（`seq = max+1`、4桁ゼロ埋め、それ以上は桁が増える）。通知 `new_decision`（blocking = `blocking==='all'`、title `<部名>より稟議 <ID>`、body は question の先頭80字）、bus に `ticket_created`
- **decide**：`pending` 以外は `conflict`。approve の `option_id` は本文の選択肢にあること（なければ `invalid`）。`decisions` に行を作り、稟議を `decided` に、前例の索引に入れる、bus に `ticket_updated`。その部が `awaiting_decision` で `pendingBlockingTickets` が 0 になったら `decisions_ready`
- **revokeDecision**：`decided` 以外は `conflict`（`applied` は取り消せない）。`revoked_at` を入れ、稟議を `pending` に戻し、索引から消す
- **bulkApprove**：`isBulkApprovable` を満たすものだけ、推奨案で `bulk=1` の決裁。満たさないもの・存在しないものは `rejected`。最後に部ごとに `decisions_ready` を判定
- **前例の索引**：`precedents_fts` に question、decision_text（`<選択肢ラベル>` か `差戻`、補足があれば `。補足：<note>` を続ける）、rationale（本文の recommendation.rationale）、tags（空白区切り）
- **get_precedents**（MCP）：自部の前例と `scope='global'` の前例が対象。topic を空白で分け、3文字以上の語を `"…"` で囲んで OR で FTS 検索（bm25 順）。3文字以上の語がなければ question の LIKE 検索。tags があれば tags 列の一致で絞る。`limit` 件。呼ばれたら実行中ランの `precedents_checked_at` を入れる
- **postMemo**：`memos` に行を作る。状態遷移は起こさない

### 6.9 MCP ツール（`control/mcp-tools.ts`）

すべての入力は core の zod スキーマで検証し、失敗は `{ ok:false, error:"invalid_input", detail: issues }`。プロジェクトはトークンで決まる。

| ツール | 処理 | エラー |
| --- | --- | --- |
| report_progress | 日報を記録、`last_report_at = now`、bus に `progress_reported` | `unknown_milestone`、`no_active_run` |
| escalate | §6.8 | `no_active_run`、`precedents_not_checked` |
| get_precedents | §6.8 | — |
| finish_run | 実行中ランの `finish_status / finish_summary` を記録（2回目は上書き）。blocked のとき ticket_ids はすべて自部の稟議で、うち少なくとも1件が `blocking='all'` かつ `applied` でないこと（P5） | `no_active_run`、`unknown_ticket`、`no_blocking_ticket` |
| delegate | §7.1 | `unknown_kind`、`missing_required`（`missing` を detail に） |
| get_delegation | 自部のジョブだけ返す。他部・存在しない ID は結果から省く | — |

`toolList(projectId)` の delegate の description は `buildDelegateToolDescription(実効の種類定義)`。inputSchema は `z.toJSONSchema(schema, { io: "input" })`。

### 6.10 時間処理（`tick()`）と復元（`recover()`）

`tick()` は main が30秒ごとに呼ぶ。

1. `waiting_quota` で `quota_reset_at <= now` → `quota_reset`
2. 実行中ランがあり `interrupt_reason` が空の部で、`max(ラン開始, last_report_at) + stall_timeout_min <= now` → `report_timeout`
3. `pending` の稟議で `(last_reminded_at ?? created_at) + 24h <= now` → 通知 `reminder`、`last_reminded_at = now`
4. ジョブの振り分け（§7.2）

`recover()` は起動時に1回呼ぶ。

1. `ended_at IS NULL` のランを全部 `runExited(runId, null, { kind: "ok" })` と同じ扱いで閉じる（interrupt_reason が user なら状態遷移なし。finish_status があればそれ、なければ exited_without_finish）
2. `running` のジョブを `queued` に戻す（attempt はそのまま）
3. ジョブの振り分け

## 7. ジョブ

### 7.1 受付（delegate）

1. `resolveDelegation(input, 実効の種類, 部の設定, load)`。`load(worker).etaS` は「いま積んだ場合の待ち見込み」
2. `jobs` に queued で作る（`config_snapshot_id` は部の最新スナップショット、`input_json`）
3. bus に `job_updated`。応答の `queue_position` は自分より前の queued 件数、`eta_s` は `estimateEtaS(position, max_parallel, 平均所要, running数)`。平均所要はそのワーカーの直近20件の done/failed の `finished_at - started_at` の平均、実績がなければ 300 秒
4. 振り分け（§7.2）

### 7.2 振り分け（`dispatch()`）

ワーカーごとに全部署の queued / running を集め、`nextToStart(jobs, max_parallel)` の分だけ `running`・`started_at` にして `start_job` を送る（`permissions` は種類の定義、`prompt` は `jobPrompt`）。

### 7.3 終了（`jobFinished`）

- `ok` → `done`、`passed=1`、`result_json`（summary・branch・diffStat・testResult）
- `ok=false` で `attempt < 1 + FIXED.jobRetryLimit` → `queued` に戻し `attempt+1`（`enqueued_at` は元のまま、`started_at` を消す）
- それ以外 → `failed`、`passed=0`、`failure` を記録、通知 `failed`（job_id 付き、blocking=false）
- `done` / `failed` になったら bus に `job_updated`、その部に `job_settled`、続けて `dispatch()`

### 7.4 社長の操作

- `markUrgent`：queued のみ（それ以外は `conflict`）。`urgent_at = now`
- `reassignJob`：queued のみ。ワーカーが workers.yaml にあること。`worker` を変え `resolved_by='manual'`

## 8. HTTP

### 8.1 REST と SSE（`http/app.ts`）

```ts
export function createApp(plane: ControlPlane, bus: EventBus): Hono;
```

- `ROUTES` の全ルートを実装する。body / query は zod で検証し、失敗は 400 `{ error: "invalid", issues }`
- `PlaneError` → `not_found` 404、`conflict` 409、`invalid` 400、`forbidden` 403。本文は `{ error: code, message }`
- 追加ルート：`GET /api/workers`（`WorkerStatus[]` = `{ id, runner, model, billing, max_parallel, queued, running, eta_s }`）、`GET /api/workers/config`、`PUT /api/workers/config`
- `GET /api/events`：SSE。`Last-Event-ID` ヘッダ（なければ `?last_event_id=`）より後の分をバッファから送ってから、以後をそのまま流す。25秒ごとにコメント行。イベントの `event:` はドメインイベントの `type`、`id:` はバスの連番、`data:` は JSON
- 待ち受けは 127.0.0.1 のみ（main で固定）。認証なし（tailnet と Tailscale Serve に任せる）

```ts
// control/bus.ts
export class EventBus {
  constructor(capacity?: number);                 // 既定 1000
  publish(ev: DomainEvent): number;               // 連番（1から）
  since(id: number): { id: number; event: DomainEvent }[];
  subscribe(fn: (id: number, ev: DomainEvent) => void): () => void;
}
```

### 8.2 統括 MCP（`http/mcp-endpoint.ts`）

- `POST /mcp`。`Authorization: Bearer <token>` を `plane.authenticate` で照合し、だめなら 401
- JSON-RPC 2.0 を1件ずつ処理し、`Content-Type: application/json` で返す（SSE は使わない、`Mcp-Session-Id` も発行しない）
  - `initialize` → `{ protocolVersion: <要求の版が "2025-06-18" か "2025-03-26" ならそれ、ほかは "2025-06-18">, capabilities: { tools: {} }, serverInfo: { name: "ringi", version } }`
  - `notifications/*`（id なし）→ 202、本文なし
  - `ping` → `{}`
  - `tools/list` → `{ tools: plane.toolList(projectId) }`
  - `tools/call` → `callTool` の結果を `{ content: [{ type: "text", text: JSON }], structuredContent?, isError }` に包む（ok なら output、だめなら `{ error, message, detail }`）
  - 未知のメソッド → `-32601`、JSON が壊れている → `-32700`、形が違う → `-32600`
- `GET /mcp` と `DELETE /mcp` → 405

## 9. ローカル実行系

### 9.1 アダプタ（`local/adapters/`）

`adapters/types.ts`（既存）を次のように変える。

- `RunSpec` に `runDir: string`（設定ファイルを書き出す絶対パス）を足す
- `ParseContext` に `model: string` と `state: Record<string, unknown>`（実行ごとの作業領域。tool_use_id → ツール名の対応など）を足す
- `parseLine` は usage を `{ type: "usage", usage }` で出す。`run_finished` は出さない

採取したサンプルは `packages/server/test/fixtures/<cli>/` にある（パスは `/work/repo` に置換済み）。

| 入力行 | claude | agy | opencode |
| --- | --- | --- | --- |
| 開始 | `type=system, subtype=init` → run_started（session_id, model） | `event=init` → run_started（conversation_id, model は ctx.model） | sessionID を最初に見た行で run_started（model は ctx.model） |
| 文章 | `assistant` の content `text` → assistant_text | `step_update` の `step_type=agent_response` で `text_delta` あり → assistant_text | `type=text` → assistant_text |
| ツール呼び出し | `assistant` の content `tool_use` → tool_call（id→名前を state に記録） | `step_type=tool, state=ACTIVE` → tool_call | `type=tool_use` → tool_call と tool_result の2件 |
| ツール結果 | `user` の content `tool_result` → tool_result（ok = !is_error） | `step_type=tool, state=DONE` → tool_result（ok=true、output_summary = tool_info.output）。DONE 以外の終了状態は ok=false | `part.state.status==='completed'` なら ok=true |
| 使用量 | `type=result` → usage（input = input_tokens + cache_creation_input_tokens、cache_read = cache_read_input_tokens、cost_usd = total_cost_usd） | `event=result` → usage | `type=step_finish` → usage（tokens.input / output / cache.read、cost）。複数回出る |
| 上限 | `rate_limit_event` で `status !== "allowed"` → error(quota, retry_at = resetsAt×1000) | `result.status=ERROR` で error 文に `quota` / `RESOURCE_EXHAUSTED` / `429` → error(quota, retry_at = now + "Resets in 134h27m33s") | — |
| 失敗 | `result.is_error=true` → error（401/403・`login`・`auth` を含めば auth、429・`limit` なら quota、ほかは other） | `result.status=ERROR` のそれ以外 → error（auth の判定は claude と同じ語） | `type=error` → error(other) |
| そのほか | 空行・JSON でない行・未知の type は `[]` | 同じ | 同じ |

- 文字列の要約：`input_summary` は `JSON.stringify(input)` の先頭200字、`output_summary` は先頭200字、`assistant_text` は4000字を超えたら切って `truncated: true`
- `classifyExit(code, stderrTail, events)`：events に quota の error があれば quota（resetAt = retry_at）、auth の error があれば auth、code=0 なら ok、stderr に `quota|rate limit|429|RESOURCE_EXHAUSTED` があれば quota、`unauthorized|401|login|auth` があれば auth、それ以外は crash（message = stderr の最後の空でない行、なければ `exit <code>`）

| build | claude | agy | opencode |
| --- | --- | --- | --- |
| cmd | `claude` | `agy` | `opencode` |
| 新規 | `-p <prompt> --output-format stream-json --verbose --model <m>` | `-p <prompt> --output-format stream-json --model <m>` | `run --format json -m <m> --dir <cwd> <prompt>` |
| 再開 | `--resume <id>` | `--conversation <id>` | `--session <id>` |
| 権限 | `--allowedTools <カンマ区切り> --disallowedTools Task` | `<cwd>/.agents/settings.json` の `permissions.allow`（※要実機確認） | `runDir/opencode.json` の `agent.ringi.permission`（edit・bash。`--agent ringi`、ADR-053）。`compaction.auto: true`（ADR-054）。env `OPENCODE_CONFIG` で渡す（※要実機確認） |
| MCP | `runDir/mcp.json` を書き `--mcp-config <path> --strict-mcp-config`。中身 `{ mcpServers: { ringi: { type: "http", url, headers: { Authorization: "Bearer <token>" } } } }`。許可に `mcp__ringi` | `<cwd>/.agents/mcp_config.json` に `{ mcpServers: { ringi: { serverUrl, headers } } }`。許可に `mcp(ringi/*)` | 使わない（ワーカー専用） |
| 推論先 | — | — | `inferenceBaseUrl` があれば opencode.json の `provider.<model の / より前>.options.baseURL` |

許可ツールの組み立て（claude）：read_only は `Read, Glob, Grep`、write_scoped は加えて `Edit(<p>/**)`, `Write(<p>/**)`（writePaths ごと）。その後に `allowTools` を足す。agy は read_only なら `read_file(*)`、write_scoped なら加えて `write_file(<p>/**)`、`allowTools` はそのまま。opencode は read_only なら `edit: "deny", bash: "deny"`、write_scoped なら `edit: "allow"`、`bash` は `allowTools` を `{ "<cmd>": "allow" }` にし、それ以外 `"*": "deny"`。 ジョブでは `allowCommands`（部の `workers.allow_commands` と読むだけのコマンド、ADR-051）も各 CLI の書式にして足す。

### 9.2 プロセス（`local/process.ts`）

```ts
export interface Handle { pid: number; interrupt(): void; kill(): void; done: Promise<void> }
export function spawnCli(
  cl: CommandLine, cwd: string,
  on: { line(l: string): void; exit(code: number | null, stderrTail: string): void },
): Handle;
```

起動前に `cl.files` を書き出す（親ディレクトリも作る）。stdin は `ignore`（claude は stdin を3秒待つ警告を出すため）。env は `process.env` に `cl.env` を重ねる。stdout を行に分けて渡し、stderr は末尾 4KB を保持する。`interrupt` は SIGINT、`kill` は SIGTERM。

### 9.3 worktree と完了条件（`local/worktree.ts`、`local/acceptance.ts`）

```ts
export async function addWorktree(repo: string, path: string, ref: string, branch?: string): Promise<void>;
  // branch あり: git -C repo worktree add -B <branch> <path> <ref>、なし: --detach
export async function changedFiles(path: string): Promise<string[]>;      // git status --porcelain（未追跡も含む）
export async function commitAll(path: string, message: string): Promise<boolean>;  // 変更がなければ false
export async function diffStat(path: string, base: string): Promise<string>;       // git diff --stat <base>..HEAD
export async function removeWorktree(repo: string, path: string): Promise<void>;   // worktree remove --force
export function outOfScope(files: string[], scope: string[]): string[];   // どの scope の配下でもないファイル
export async function runAcceptance(cmd: string, cwd: string, timeoutMs: number): Promise<{ passed: boolean; output_tail: string }>;
  // sh -c、終了コード 0 で passed、stdout+stderr の末尾 2000 字
```

コミットは `-c user.name=Ringi -c user.email=ringi@localhost` で行う。

### 9.4 LocalExecutor（`local/executor.ts`）

```ts
export interface ExecutorDeps {
  home: string;                       // RINGI_HOME
  sink: ExecutionSink;
  config: ConfigStore;                // 部の設定・ワーカー定義（読み取りのみ）
  local: LocalSettings;
  adapters: Record<Runner, CliAdapter>;
  spawn?: typeof spawnCli;            // テストで差し替え
  clock: Clock;
}
export class LocalExecutor implements Executor { constructor(deps: ExecutorDeps) }
```

- PM ラン：cwd = `repo_path`、アダプタ = `pm.cli`、モデル = `pm.model`、権限 = `{ mode: "write_scoped", writePaths: [], allowTools: pm.allow_tools, allowRingiMcp: true }`、MCP = `{ url: local.mcp_url, token: tokens/<id>.token }`、`runDir = home/run/<runId>`
- `pause` は SIGINT、`cancel` は SIGTERM。対象が見つからなければ何もしない
- ジョブ：
  1. worktree を `home/worktrees/<project>/<jobId>` に作る（同じパスが残っていれば先に消す）。ref は review なら `target_branch`、ほかは `HEAD`。write_scoped はブランチ `ringi/<jobId>`、read_only は detach
  2. ワーカー定義のアダプタとモデルで起動（MCP なし、opencode なら `inferenceBaseUrl = local.inference_base_url`）。write_scoped で test_command があれば claude の allowTools に `Bash(<test_command>:*)` を足す
  3. 終了後：exit が ok でなければ失敗（quota / auth / crash）。変更ファイルを見て、read_only で変更あり → `write_in_read_only`、write_scoped で範囲外 → `out_of_scope`。write_scoped はコミットし diffStat を取る。test_command があれば実行し、通らなければ `test_failed`
  4. summary は最後の assistant_text。worktree は必ず消す（ブランチは残す）。消してから `jobFinished` を報告する（再試行が同じ worktree とぶつからないように。ADR-054）
- 同じ部の PM の cwd に `.agents/` を書く場合（agy）、`<repo>/.git/info/exclude` に `.agents/` を追記する（重複は追記しない）

### 9.5 main（`src/main.ts`）

`RINGI_HOME` の設定を読み、DB を開き、部の行とトークンを用意し、`recover()`、30秒ごとの `tick()`、`local.yaml` の `hosts` の各アドレス（既定 `127.0.0.1`）の `<port>`（既定 8737）で待ち受け。SIGTERM で実行中の子プロセスに SIGINT を送ってから終了する。

## 10. テスト方針

- `node:test`。DB は `:memory:`、時刻は差し替え可能な Clock、実行系は記録するだけの FakeExecutor
- アダプタは fixtures の NDJSON を1行ずつ `parseLine` に通して期待イベントと比べる
- worktree は一時ディレクトリに実際に `git init` して確かめる（ネットワーク不要）
- プロセスと LocalExecutor は、fixtures を出力して終わる小さな Node スクリプトを偽 CLI として使う
- HTTP と MCP は `app.request()`。ポートは開かない
- 実際の claude / agy / opencode は起動しない

## 11. 進め方（opencode への依頼）

タスクごとに次の順で進める。各タスクの依頼文は `_docs/tasks/` に置く。

1. opencode がテストだけを書く（実装しない）
2. Claude がテストをレビューする。承認されるまで 1 に戻る
3. opencode が実装し、`npm run typecheck` と `npm test` を全部通す
4. Claude がコードレビューする。指摘がなくなるまで 3 に戻る
5. Claude がコミットする

| タスク | 内容 | 依存 |
| --- | --- | --- |
| T1 | core の変更（workers.yaml、usage イベント、ROUTES 追加）と状態遷移の変更（§5） | — |
| T2 | clock・db・config-store・bus・prompts | T1 |
| T3 | tickets・notifications（稟議・決裁・前例・伝言メモ） | T2 |
| T4 | plane のイベント処理・ランの起動と終了・tick・recover | T3 |
| T5 | jobs（受付・振り分け・終了・再試行・緊急・付け替え）と metrics | T4 |
| T6 | MCP ツールと /mcp | T5 |
| T7 | REST＋SSE | T6 |
| T8 | アダプタ3種 | T1 |
| T9 | process・worktree・acceptance・local-settings | T1 |
| T10 | LocalExecutor・main | T7, T8, T9 |

## 12. ADR と残課題

§1 と §2 の判断、および要件の `overseer` の読み替えは [ADR.md](ADR.md)（ADR-013〜037）で管理する。要件定義書には追記しない。

残課題の状況（2026-10-19）：

- opencode run の JSON 出力・--model・セッション継続 → 解決。v1.18.32 で `--format json`、`-m`、`--session` が使える。ただし Strata 経由ではファイルを1つ読むだけで約4分かかる
- Qwen がツール呼び出しで安定して動くか → 解決。T1〜T10 を通して安定して動いた。制約は2つ：1回の応答は 32k トークンまでなので長いファイルは分けて書かせる。コンテキストは約 131k なので実装はテストを書いたセッションとは別の新しいセッションで行う
- agy は headless で `view_file` が許可なしで通った。書き込み系の許可の書式（`.agents/settings.json`）は D5 で実機確認する
