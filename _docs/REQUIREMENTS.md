<!-- この文書は、Claude Docs で書いた要件定義書（2026-10-18 版）を Markdown にしたものです。図2点（全体構成・状態遷移）は取り込んでいません。状態遷移は DESIGN.md を参照してください。 -->

# Ringi 要件定義書（エージェント統括ダッシュボード）

2026-10-18 · 

## 目的とスコープ

複数の開発プロジェクトで並列に動くLLMマルチエージェントを、統括者1人が「判断」に専念して運用できるようにする。既存ツール（Codeman、Omnara、GitHub Agent HQ等）はセッション単位の監視が中心で、判断の構造化・プロジェクト横断の判断キュー・先例の還流・Android TV対応が空白のため、自前で開発する。

- **対象**：ローカルLinux機上の複数プロジェクト。各プロジェクトにPM（Claude Opus または Gemini Argon）とサブエージェント（ローカルQwen、Haiku、Gemini Flash）がいる
- **利用者**：統括者1人（シングルユーザー）
- **主業務**：PMからのエスカレーションへの判断と、進捗の把握
- **スコープ外（当面）**：クラウド配置、マルチテナント、課金、TVクライアント
## 名称・用語と世界観

名称は **Ringi**（日本の稟議制度に由来）、世界観は昭和のオフィスとする。PMが稟議書を起案し、社長（ユーザー）が判子で決裁する。

- 読み：/ˈrɪŋ.ɡi/（gは硬音）。READMEやストアの説明に "named after the Japanese *ringi* approval process" と添える
- コード・設定・APIの識別子は英語のままとし、以下の呼び名は表示名として多言語化（i18n）ファイルに持たせる
- 設定ファイルの `kinds` に `display_name` と `persona`（顔グラフィック）を追加する
**人物と組織**

| システム上の概念 | 表示名（日本語） | 表示名（英語） |
|---|---|---|
| ユーザー | 社長 | President |
| プロジェクト | 〇〇部 | Department |
| PM | 〇〇 部長（稟議書の起案者） | Department Head |
| `explore` | 企画課 | Planning Section |
| `implement` | 開発課 | Development Section |
| `review` | 品質管理課 | Quality Control Section |
| ローカルQwen | 社員 | Staff |
| Haiku・Gemini Flash | 協力会社（外注） | Contractor |
| 一覧画面 | 社員名簿 | Staff Directory |

**仕組みと画面**

| システム上の概念 | 表示名（日本語） | 表示名（英語） |
|---|---|---|
| `escalate` の判断カード | 稟議書 | Ringi request |
| 承認 ／ 却下 | 決裁（判子） ／ 差戻 | Approve ／ Send back |
| 先例DB | 前例集 | Precedents |
| 判断待ちの1日1回の再通知 | 督促 | Reminder |
| `report_progress` | 日報 | Daily report |
| マイルストーン | 工程表 | Schedule |
| `delegate` | 業務指示（社内）／発注（外注） | Assignment ／ Order |
| 判断待ち ／ 判断済み | 未決箱 ／ 既決箱 | Inbox ／ Outbox |
| 自由記述の指示 | 伝言メモ | Memo |
| 新規稟議の通知 | 黒電話が鳴る | Phone call |
| イベントビューア | 業務日誌 | Work log |
| 稟議書のタブ | 基本／経過・成果物・検収・協議記録 | Summary ・ Deliverables ・ Inspection ・ Discussion |

**状態の表示名**

| 状態 | 表示名（日本語） | 表示名（英語） |
|---|---|---|
| `running` | 業務中 | Working |
| `awaiting_decision` | 決裁待ち | Awaiting approval |
| `waiting_quota` | 予算待ち | Out of budget |
| `paused` | 業務停止 | Suspended |
| `stalled` | 連絡途絶 | No contact |
| `failed` | 事故報告 | Incident |
| `done` | 完了 | Completed |

PMのセリフ例：「社長、ご決裁を…！」

## 前提となるシステム構成

ローカル推論はStrata単独で、直列キュー前提で設計する。Ringi・Strata・OpenCodeは同じLinux機で動かすため、相互の接続先はすべてlocalhostとする。

| 要素 | 内容 |
|---|---|
| ローカルLLM機 | Ubuntu、i5-12600K、RTX 3060 12GB、RAM 62.6GB |
| ローカル推論 | Strata（`http://127.0.0.1:18080/v1`、OpenAI互換）。Qwen 3.8 Flash Next IQ3_S、コンテキスト128k |
| Strata実測（2026-10-18） | decode 37〜44 tok/s、prefill 約360〜760 tok/s、プレフィックス再利用 約96%、VRAM空き253MiB、RAM使用率99.7% |
| PM | Claude Code（Opus）、Antigravity CLI `agy`（Gemini Argon） |
| サブエージェント | ローカルQwen（OpenCode経由）、Haiku、Gemini Flash |
| ネットワーク | Tailscaleはクライアント（スマホ・PC等）からダッシュボードへの接続だけに使う。マシン内の通信はlocalhost |

両CLIとも、ヘッドレス実行・stream-json出力・セッション再開・MCPクライアントに対応していることを確認済み。

**同一マシン内の接続先**（すべて同じLinux機内。ポートは設定で変更可）

| 接続元 → 接続先 | エンドポイント |
|---|---|
| OpenCode → ゲートウェイ | `http://127.0.0.1:<ゲートウェイのポート>/v1`（`opencode.json` のプロバイダ `baseURL`） |
| ゲートウェイ → Strata | `http://127.0.0.1:18080/v1` |
| PM（Claude Code / agy）→ 統括MCPサーバ | `http://127.0.0.1:<Ringiのポート>/mcp` |
| クライアント → ダッシュボード | Tailscale ServeのHTTPS（tailnet内のみ） |

OpenCodeはStrataに直接つながず、必ずゲートウェイを経由する。プロジェクト別の集計とキュー待ちの計測をゲートウェイで行うため。Strataはループバックで待ち受けていることが前提で、Tailscaleのアドレスにしか応答しない設定なら変更が必要。

## 全体アーキテクチャ（ローカル運用）

ダッシュボードはAPIだけを見て、PMは統括MCPに状態を報告する。PMとワーカーの起動・再開はスーパーバイザだけが行う。

<!-- 埋め込み（）は取り込んでいません -->

ローカル推論はゲートウェイ経由でStrataに流し、プロジェクト別に集計する。HaikuとGemini Flashのワーカーは各社のAPIに直接接続する。

## PM実行方式と状態遷移

PMは「ヘッドレスで1回起動＝1ラン」で動かし、続きはセッション再開で行う。stdinへの常駐（`--input-format stream-json`）は使わない。

|  | Claude Code | Antigravity（agy） |
|---|---|---|
| 新規ラン | `claude -p "<指示>" --output-format stream-json --verbose` | `agy -p "<指示>" --output-format stream-json` |
| 再開 | `--resume <session_id>` | `--conversation <ID>` |
| セッションIDの取得元 | `system/init` イベント | `init` イベント |
| 進捗イベント | `assistant` / `tool_use` → `result` | `step_update` → `result` |
| 権限 | `--allowedTools` / `permissions.allow` | `permissions.allow` / `--add-dir` |
| MCP設定 | `.mcp.json` | `.agents/mcp_config.json`（キーは `serverUrl`） |

両CLIのイベントは共通形式（`run_started` / `tool_call` / `run_finished`）に変換してSQLiteに保存する。

<!-- 埋め込み（）は取り込んでいません -->

ランの終わり方はPMに `finish_run` で明示させる。`continue` なら次のランを自動で起動し、呼ばずに終了したランは `stalled` として扱う。`waiting_quota` と `stalled` からの再開はスーパーバイザが自動で行う。

ヘッドレス実行では、許可されていないツール呼び出しが自動で拒否される。そのためプロジェクトごとに許可リストを用意し、統括MCPツールは `mcp(overseer/*)` で一括許可する。

## 統括MCPツール仕様

PMに公開するツールは6本で、PMは常にローカルのMCPエンドポイントに接続する。送信元のプロジェクトは、PMの自己申告ではなく、接続時のプロジェクト別トークン（ヘッダ）で判定する。

| ツール | 役割 |
|---|---|
| `report_progress` | マイルストーン番号を指定して、進捗を構造化して報告する |
| `escalate` | 判断カードを発行する |
| `get_precedents` | 過去の判断（先例）を参照する。エスカレーション前に必ず呼ばせる |
| `finish_run` | ランの終わり方（continue / blocked / done）を明示する |
| `delegate` | サブエージェントに作業を委譲する（非同期） |
| `get_delegation` | 委譲ジョブの状態と結果を取得する |

```ts
report_progress({
  milestone: number,          // プロジェクト設定のマイルストーン番号
  status: "on_track" | "at_risk" | "blocked",
  done: string[], next: string[], blockers?: string[]
})

escalate({
  question: string, context: string,
  options: { id: string, label: string, pros: string[], cons: string[], cost?: string, risk?: string }[],
  recommendation: { option_id: string, rationale: string, confidence: "low" | "mid" | "high" },
  impact: "local" | "project" | "cross_project",
  reversible: boolean,
  blocking: "all" | "partial",
  deadline?: string,              // ISO 8601。期限切れでも自動判断しない
  precedents_checked: string[]
}) → { ticket_id }

get_precedents({ topic: string, tags?: string[] }) → { id, question, decision, rationale, decided_at }[]

finish_run({ status: "continue" | "blocked" | "done", summary: string, ticket_ids?: string[] })

delegate({
  kind?: string,                  // 候補と説明はプロジェクト設定から自動生成
  task: string, context: string,
  acceptance: string[], scope: { paths: string[] }
}) → { job_id, resolved_worker, fallback_reason?, queue_position, eta_s }

get_delegation({ job_ids: string[] })
  → { job_id, status: "queued" | "running" | "done" | "failed", branch?, diff_stat?, summary?, test_result? }[]
```

PMは委譲先を選べない（`worker` 引数なし）。緊急指定もPMからは付けられない。

## 委譲と種類別割り当て

委譲の経路は `delegate` の1本だけとし、委譲先はPMが申告した種類からプロジェクト設定に従って統括側が決める。

- Claude Code標準のサブエージェント起動（Taskツール）は、PM側の権限設定で拒否する
- HaikuもOpenCodeも、worktree上でヘッドレス実行する別プロセスのジョブとして扱う
- URLの設定は各ワーカーのプロバイダ設定にだけ書く。`ANTHROPIC_BASE_URL` は変更しない
- 種類は単なるラベルではなく、ワーカー・権限・必須項目を一体で決める契約とする
設定はリポジトリ外（`~/.overseer/projects/<id>.yaml`）に置き、PMからは書き込めないようにする。ダッシュボードのPC画面から編集できる。

```yaml
kinds:
  explore:   { description: "読んで調べ報告する。変更しない", permissions: read_only, requires: [] }
  implement: { description: "指定範囲を変更しテストで検証する", permissions: write_scoped, requires: [acceptance.test_command] }
  review:    { description: "差分を読み問題点を指摘する", permissions: read_only, requires: [target_branch] }
  other:     { description: "上記以外", permissions: read_only }

projects:
  stepfret:
    pm: { cli: claude, model: opus }
    git: { pull_request: true }
    delegation:
      default: local-qwen
      workers:
        local-qwen:   { runner: opencode, model: strata/qwen3.8-flash-next, max_parallel: 1 }
        haiku:        { runner: claude, model: haiku, max_parallel: 3 }
        gemini-flash: { runner: agy, model: gemini-3.8-flash, max_parallel: 2 }
      by_kind: { explore: haiku, implement: local-qwen, review: haiku }
      fallback:
        - when: { worker: local-qwen, queue_eta_s_over: 600 }
          to: gemini-flash
```

**割り当ての解決順**

1. 種類の必須項目を検証する。不足していれば差し戻す
2. `by_kind` でワーカーを決める。該当がなければ `default`
3. `fallback` の条件に該当すれば退避先に切り替える
4. 種類の権限プロファイルでワーカーを起動する
**誤申告への対策**

- 種類の候補と説明は、MCPツールの定義に設定から自動で埋め込む
- 読み取り専用の種類で書き込みが必要な作業をすると、失敗として表に出る
- `other` の多用はダッシュボードで検知し、種類定義の見直しにつなげる
**失敗時**：同じワーカーで1回リトライし、それでも失敗ならPMに返す。

**設定変更**：次の `delegate` 呼び出しから適用する。実行中のジョブはそのまま続行する。

## 判断・エスカレーション要件

判断はすべて人間が下し、期限が過ぎても自動判断しない。

| 項目 | 要件 |
|---|---|
| 判断待ち中のPM | 判断に依存しない作業があれば続ける。なければ `finish_run(blocked)` で終了し、セッションを開いたままにしない |
| 判断後 | スーパーバイザが判断内容を注入してセッションを再開する |
| 期限切れ | 待ち続ける。自動承認はしない |
| 判断の取り消し | 再開前なら取り消し可。再開後はユーザー指示（次ランの冒頭メモ）で上書きする |
| 先例 | 判断は先例DBに登録する。適用範囲はプロジェクト単位。「全体に適用」フラグで他プロジェクトと共有 |
| インボックスの並び | `blocking: all` を最上位に置く |
| 一括承認 | `reversible: true` かつ `confidence: high` のカードは、推奨案をまとめて承認できる |

**判断カードの保存形式**：将来のE2E暗号化に備え、サーバが読む必要のあるメタデータ（期限、ブロック度、プロジェクトID、状態）と、本文（質問、選択肢、文脈、推奨）を分けて保存する。判断への端末署名は仕様のみ定義し、ローカル運用では検証しない。

**再開時の注入例**：「判断 #123：選択肢B（〇〇）を採用。補足：△△は今回スコープ外。この判断に従って作業を再開してください。」

## キューと優先度

全プロジェクト共通の先着順で処理し、プロジェクト間に優先度の差は付けない。

- **キューの単位**：ワーカーごとに1本（ローカルQwen、Haiku、Gemini Flash）。同時実行数は各ワーカーの `max_parallel` で制限する
- **緊急指定**：ユーザーだけがダッシュボードから付けられる。PMは付けられない
- **緊急時の割り込み**：実行中のジョブは止めず、その次の順番に割り込む（非プリエンプティブ）
- **判断直後のラン**：通常の先着順で扱う。ユーザーが緊急指定した場合だけ割り込む
- **手動の付け替え**：キュー内の待ちジョブは、ユーザーが別ワーカーへ移せる（その場限りの上書き）
- **利用上限**：上限に達したPMは `waiting_quota` で待機し、リセット時刻に再開する
- **コスト上限**：設けない。集計と表示のみ行う
## 進捗・マイルストーン

マイルストーンはユーザーがプロジェクト設定で定義し、書式はGitHub Milestoneに合わせる。将来、GitHub Milestoneに置き換えられるようにするため。

```yaml
milestones:
  - number: 1
    title: "MVP: 声部別再生"
    description: "…"
    due_on: "2026-11-30T00:00:00Z"
    state: open            # open | closed
work_items:
  - { title: "alphaTex パーサ", milestone: 1, state: closed }
  - { title: "再生エンジン",    milestone: 1, state: open }
```

- **進捗率**：GitHubと同じく、マイルストーンに紐づく作業項目の「完了数／総数」で数える
- **PMからの報告**：`report_progress` でマイルストーン番号を指定する
- **報告が途絶えた場合**：一定時間 `report_progress` がなければ `stalled` と表示し、催促付きでPMを再開する
## ダッシュボードとクライアント要件

UIはSvelteKitのPWAで作り、画面サイズごとに役割を分ける。TVは後回しにし、Androidアプリが将来のクライアントになることをAPI設計で考慮する。

| 端末 | 役割 | 時期 |
|---|---|---|
| スマホ 6.5" | 判断インボックス専用。片手で承認・却下・選択 | 初期 |
| タブレット 8.3" | インボックス＋判断材料（差分・PMの根拠）の2ペイン | 初期 |
| PC 32" | 全プロジェクトの俯瞰、資源ビュー、設定編集、イベントビューア | 初期 |
| Android TV 19" | ステータスボード＋DPADで推奨案の承認・保留 | 後回し |

**ユーザーからの操作**

- プロジェクト単位の一時停止・再開・停止
- 自由記述の指示：次ランの冒頭に注入するメモとして受け付ける
- 緊急指定、キュー内ジョブの付け替え
- プロジェクト設定（委譲・マイルストーン・PR作成）の編集
**表示**

- 進捗：マイルストーンごとの完了数／総数と、計画対実績
- 資源：ワーカー別のキュー長・待ち時間、Strataの tok/s とRAM余裕、API課金額
- 委譲：プロジェクトごとの種類×ワーカー表（件数・完了条件の合格率・平均待ち時間・コスト）と、`other` に落ちた依頼の一覧
- イベントビューア：stream-jsonの共通イベントを時系列で表示する最小限のもの
- 設定変更の履歴と、その前後の合格率の推移
**API**

- REST＋SSEに統一し、ブラウザ専用の仕組みに依存しない
- 型はzodで定義してOpenAPIを生成する。SvelteKitとAndroid（Kotlinのコード生成）で共有する
- アクセスはTailscaleのtailnet内に限定し、Tailscale ServeでHTTPS化する（PWAとWeb Pushの要件）
## 通知

サーバ側では昼夜を問わず抑制せずに通知し、抑制するかどうかはクライアントが決める。

| 通知の種類（`category`） | 発生タイミング |
|---|---|
| `new_decision` | 判断カードが発行されたとき |
| `reminder` | 判断待ちのカードごとに1日1回（期限の有無にかかわらず固定） |
| `failed` | ラン・委譲ジョブが失敗したとき |
| `completed` | プロジェクトが `done` になったとき |

- ペイロードには `category` と `blocking` を含め、クライアント側で絞り込めるようにする
- 送信経路は抽象化する。初期はWeb Pushのみ実装し、Android向けには後からUnifiedPush（ntfyのセルフホスト）などを追加できる構造にする
## 非機能・将来拡張

当面はローカル単一プロセスで運用し、コントロールプレーンのクラウド分離に備えて境界だけを切っておく。

**非機能要件**

- 実装言語はTypeScript（Node.js）、UIはSvelteKit、DBはSQLite
- systemdのユーザーユニットとして常駐し、再起動後も状態を復元する
- PMとワーカーの権限は許可リスト方式とし、`--dangerously-skip-permissions` は使わない
- Git：ワーカーの成果はworktreeのブランチまでとし、mainへのマージはPMが行う。PR作成の有無はプロジェクト設定で選ぶ
**将来のクラウド分離に備えた制約**

- スーパーバイザはDBを直接触らず、内部インターフェース経由でコントロールプレーンと通信する
- 分離後の接続はローカルからの外向きのみ。クラウドからは、決められた語彙のコマンド（`start_run` / `resume_with_decision` / `nudge` / `pause` / `cancel`）だけを送れる
- CLIのパス・作業ディレクトリ・許可ツールはローカル設定にだけ持たせる
- 判断カードはメタデータと本文を分けて保存する。判断への端末署名は仕様のみ定義する（ローカルでは無効）
## 成功指標

並列運用するプロジェクト数が増えても、全プロジェクト合計の判断件数が増えない状態を目指す。

| 指標 | 目標 |
|---|---|
| 判断件数（全プロジェクト合計／日） | 安定していること |
| 並列運用プロジェクト数 | 多いほどよい |

ダッシュボードには両者の推移を並べて表示する。プロジェクトあたりの判断件数が下がっていれば、先例の還流が効いていると判断できる。

## 採用しないもの・残課題

| 対象 | 判断 | 理由 |
|---|---|---|
| Codeman | 採用しない | PMの状態はMCPで報告させるため、画面監視は不要。Claude以外のCLIでは判断待ちを検知できない |
| Langfuse | 採用しない（後から追加可） | ステップ単位のトレースは統括者の判断には不要。セルフホストは重く、RAMに余裕のないLinux機と同居させにくい |
| `ANTHROPIC_BASE_URL` の差し替え | 採用しない | PM自身の通信まで経路が変わり、委譲先をタスクごとに選べなくなる |
| Taskサブエージェント | 無効化 | プロジェクト設定による割り当てを確実に効かせるため |

**残課題**

1. お使いのOpenCodeの版で、`opencode run` のJSON出力・`--model` 指定・セッション継続が使えるかを確認する
2. Qwen 3.8 Flash Next（IQ3_S）がOpenCodeのツール呼び出しで安定して動くかを、小さなタスクで確認する
3. TV画面の具体的な表示項目を、PC向けビューの完成後に決める
4. SQLiteスキーマとzodによるAPI定義を作成する