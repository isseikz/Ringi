# Ringi 設計メモ（D1〜D3）

要件は[「Ringi 要件定義書」](REQUIREMENTS.md)を正とする。このメモは、コードだけでは読み取りにくい振る舞いと、
要件定義の後に設計段階で決めた事項を残す。

## 構成

```
packages/
  core/     zod の型（共通・設定・稟議書・MCP・イベント・API）と表示名。Web・将来の Android と共有
    src/common.ts   ID・状態などの列挙
    src/config.ts   kinds.yaml / projects/<id>.yaml のスキーマと検証
    src/ticket.ts   稟議書（メタデータ／本文を分離）と決裁
    src/mcp.ts      統括MCPツール6本の入出力、delegate の説明文生成
    src/events.ts   共通イベント（業務日誌）、SSE のドメインイベント、通知
    src/api.ts      REST ルート表（OpenAPI 生成の元）
    src/i18n.ts     昭和オフィスの表示名（日英）、決裁の注入文
  server/
    db/schema.sql                 SQLite スキーマ v1
    src/adapters/types.ts         CLIアダプタ（claude / agy / opencode）のインターフェース
    src/supervisor/state-machine.ts  部の状態遷移（純粋関数）
    src/queue/order.ts            ワーカー別キューの並び順・待ち見積り
    src/delegation/resolve.ts     delegate の割り当て解決
examples/config/                  設定ファイルの例（~/.ringi/ に置く）
```

検証：`npm run typecheck` / `npm test`（Node 22 の型ストリップで実行）

## データの正本

| データ | 正本 | DB の扱い |
| --- | --- | --- |
| 種類・ワーカー・割り当て・工程表 | YAML（`~/.ringi/`） | 適用時のスナップショット（`config_snapshots`）。ジョブがどの設定で割り当てられたかを残し、設定変更の前後で合格率を比べる |
| 稟議書・決裁・前例 | DB | 本文は `body_json` に分離。前例検索は FTS5（trigram、日本語を分かち書きなしで検索） |
| 状態遷移 | DB（`projects.state`） | 履歴は `project_transitions` |

## 同一マシン内の接続先

Ringi・Strata・OpenCode は同じ Linux 機で動かすので、マシン内の接続はすべて localhost にする。
Tailscale を使うのは、クライアントからダッシュボードへの接続だけ。

| 接続元 → 接続先 | エンドポイント |
| --- | --- |
| OpenCode → ゲートウェイ | `http://127.0.0.1:<ゲートウェイのポート>/v1`（`opencode.json` のプロバイダ `baseURL`） |
| ゲートウェイ → Strata | `http://127.0.0.1:18080/v1` |
| PM（Claude Code / agy）→ 統括MCP | `http://127.0.0.1:<Ringiのポート>/mcp` |
| クライアント → ダッシュボード | Tailscale Serve の HTTPS（tailnet 内のみ） |

- OpenCode は Strata に直接つながず、必ずゲートウェイを経由する（部署別の集計とキュー待ちの計測のため）
- Ringi 自体の待ち受けは 127.0.0.1 のみ。外部公開は Tailscale Serve に任せる
- Strata がループバックで待ち受けていることが前提。Tailscale のアドレスにしか応答しない設定なら変更が必要

## スーパーバイザの動き

1. イベントを受ける（プロセス終了、MCP の `finish_run`、タイマー、社長の操作）
2. `transition(state, event, context)` で次の状態と Effect を得る
3. 状態と遷移履歴を1トランザクションで保存してから Effect を実行する（起動・割り込み・予約・通知）
4. Effect の結果（起動したラン、プロセスの終了）を次のイベントとして戻す

**ランの終わり方の判定**：プロセス終了時に、そのランで `finish_run` が呼ばれていればその status を、
呼ばれていなければ `exited_without_finish` を状態遷移に渡す。`ExitClass` が quota / auth / crash の場合は
そちらを優先する。

**再開時の注入の優先順位**：決裁 → 伝言メモ → 指定値（continue / nudge）。
決裁と伝言メモが両方ある場合は、決裁文の後ろにメモを続けて1つのプロンプトにする。
注入したランのIDを `tickets.applied_run_id` / `memos.consumed_run_id` に記録し、その時点で稟議書は `applied`（取り消し不可）になる。

## 設計段階で決めた事項

[ADR.md](ADR.md)（ADR-001〜012）で管理する。

| # | 決めたこと | 理由 |
| --- | --- | --- |
| 1 | 1部につき実行中の PM ランは1本まで（DB の一意制約で保証） | 同じセッションの二重再開を防ぐ |
| 2 | PM ラン自体はキューに入れず即起動する。キューはワーカーのジョブだけ | 先着順・緊急割り込みの要件は委譲ジョブが対象。PM の待ちは利用上限（予算待ち）で扱う |
| 3 | 連絡途絶からの自動催促は2回まで。超えたら事故報告（failed）として通知 | 催促の無限ループを防ぐ |
| 4 | 業務停止は実行中の PM に SIGINT を送る。セッションは残るので再開時は `--resume` | 停止中に進まないことを保証しつつ、文脈を失わない |
| 5 | 再開時に未決の blocking 稟議が残っていれば、決裁待ちに戻す | 業務停止中に決裁が揃っても勝手に動かない（要件の「社長が操作する」に合わせた） |
| 6 | 「停止」は idle に戻す。再び「開始」で新規セッション | 一時停止（セッション維持）と区別する |
| 7 | 利用上限のリセット時刻が取れない場合は一定間隔で再試行 | CLI の出力形式に依存しない |
| 8 | 種類 `other` は必須。`implement` は既定で `acceptance.test_command` と `scope.paths` を必須にする | 書き込み権限を渡す以上、範囲と検証手段を明示させる |
| 9 | fallback は最初に一致した1件だけ適用（連鎖しない） | 割り当て結果を予測しやすくする |
| 10 | 決裁は取り消し時に削除せず `revoked_at` を入れる。有効な決裁は1件（部分一意インデックス） | 決裁件数（成功指標）と履歴を正しく残す |
| 11 | 差戻には補足（note）を必須にする | 差戻の理由がないとPMが同じ稟議を出し直す |
| 12 | Claude Code の PM では Task ツールを常に禁止する | 委譲を delegate に一本化し、設定による割り当てを確実に効かせる |

## 次の設計（D4〜D6）で決めること

- ゲートウェイ：Strata の `queued` / `live` を読むか、自前でキューイングするか（直列処理の待ち時間を正確に測るため）
- アダプタ実装：claude / agy の stream-json の実物を1件ずつ採取し、`parseLine` のテストデータにする
- opencode：`opencode run` の JSON 出力・`--model`・セッション継続の可否（不可なら `opencode serve`）
- worktree の作成・削除のタイミングと、ジョブ失敗時のブランチの扱い
- 画面：スマホの未決箱と稟議書画面から
