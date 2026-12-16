# Ringi 設計 D7（マルチユーザー・クラウド分離）

要件は[「Ringi 要件定義書」](REQUIREMENTS.md)、D4〜D6 は [DESIGN-D4.md](DESIGN-D4.md)・[DESIGN-D5.md](DESIGN-D5.md)・[DESIGN-D6.md](DESIGN-D6.md) を前提とする。
D7 では、ホスト（エンジニア）が自宅 PC で実行系を動かしつつ、招待された一般ユーザー（家族・仲間など）がブラウザで Google ログインするだけで共同開発に参加できる構成へ拡張する。

- 範囲：
  - 抽象境界（`SqlAdapter` / `BlobStore` / `AuthProvider` / `ConfigStore` の DB 正本化）
  - スキーマ v2（ユーザー・部メンバー・招待・連名押印・設定・ランナー）
  - マルチユーザー決裁（連名押印：`pending` → `signing` → `decided` → `applied`）
  - 稟議書の添付（画像・プレビューURL）と PM プロンプトの非エンジニア向け調整
  - WebSocket Local Runner ＋ ローカル `/mcp` 中継
  - Cloudflare Workers ＋ SQLite-backed Durable Objects ＋ R2 パッケージ（`packages/cloud`）
  - Web UI（個人ハンコ・複数決裁枠・招待リンク発行/参加・権限別表示・添付画像/プレビュー表示）
- 互換性：従来の Node.js ローカル単一プロセス運用（無認証シングルユーザーモード・既存テスト）は維持する。

## 1. 全体構成

```
ブラウザ (SvelteKit SPA)
   │ HTTPS (招待リンク / 操作 / WebSocket or SSE)
   ▼
Cloudflare Access（Googleログイン / OTP）
   │ Cf-Access-Jwt-Assertion
   ▼
Cloudflare Worker（packages/cloud：Hono + Static Assets + AuthProvider）
   │ REST / WS                     ├── R2（稟議書の添付画像）
   ▼
Durable Object（ControlPlane + SQLite(FTS5) + WS Hub + alarm(tick)）
   ▲
   │ 外向き WebSocket（Runner トークン、ポート開放・Tailscale 不要）
   │
Ringi Local Runner（自宅PC：local.yaml + LocalExecutor + Local MCP Proxy）
   │
   ├── 127.0.0.1:<port>/mcp ◀── PM CLI（claude / agy）
   └── ワーカー CLI（opencode / claude / agy）＋ Git worktree
```

## 2. 設計判断（ADR-055〜062）

詳細は [ADR.md](ADR.md) を参照。

| ADR | 決めたこと |
| --- | --- |
| 055 | クラウド分離は Cloudflare Workers ＋ SQLite-backed Durable Objects ＋ R2 |
| 056 | 認証は外部サービス（Cloudflare Access）に委譲し、認可（招待・部メンバー）は Ringi DB で管理 |
| 057 | クラウド分離後の設定（種類・ワーカー・部）の正本は DB に置き、`local.yaml` だけローカルに残す |
| 058 | 複数人決裁は「連名押印（回覧方式）」。2人目以降は1人目の案に賛成印か差戻の2択 |
| 059 | 部の決裁ポリシー `approval_policy` は `any` / `all` / `important_all` の3種 |
| 060 | Local Runner は外向き WebSocket で接続し、ローカル `/mcp` を中継しつつ添付画像をアップロード |
| 061 | 稟議書に画像・プレビューURL添付（`attachments`）と非エンジニア向けプロンプト指針を追加 |
| 062 | 決裁机（D6）にユーザーごとのハンコ文字（`stamp_text`）と複数決裁枠を追加 |

## 3. 抽象境界（Node.js と Cloudflare Workers の両立）

| 境界 | Node.js（ローカル・テスト） | Cloudflare Workers |
| --- | --- | --- |
| `SqlAdapter` | `node:sqlite` (`DatabaseSync`) | DO `ctx.storage.sql` |
| `BlobStore` | ローカルディレクトリ（`~/.ringi/blobs/`） | Cloudflare R2 |
| `AuthProvider` | `NoAuthProvider`（シングルユーザー既定）/ `HeaderAuthProvider`（テスト） | `CloudflareAccessAuthProvider`（JWKS JWT 検証） |
| `Executor` | `LocalExecutor`（直結） | `RemoteRunnerExecutor`（DO WebSocket 経由） |
| `Scheduler` | `setInterval(() => plane.tick())` | DO `alarm()` |

## 4. 認証・認可・招待

- ユーザーは `users` テーブルに持ち、`email` を一意キーとする（`display_name`、`stamp_text`、`role_title`、`is_admin`）。
- 部ごとのメンバーは `project_members(project_id, user_id, role)` で管理（`role`: `'owner' | 'approver'`）。
- 権限：
  - `admin`（最初のユーザーまたは設定された管理者メール）：全部の閲覧・新設・設定変更・ワーカー管理・ジョブ操作・メンバー招待・ランナー管理。
  - 部の `owner`：その部の開始/停止/再開・設定編集・メンバー招待・決裁・メモ。
  - 部の `approver`：所属する部の閲覧・決裁/差戻/自分の押印取消・伝言メモの投稿のみ（他部は不可視、部の制御・設定・ワーカー管理は `403 forbidden`）。
- 招待：
  - `POST /api/projects/:id/invitations` で使い捨て／期限付き招待トークンを発行。
  - 招待リンク（`/?invite=<token>`）を開いてログイン後、初回プロフィール（表示名・ハンコ文字）を入力すると `POST /api/invitations/:token/accept` で `project_members` に登録される。
- ローカル無認証モード（`NoAuthProvider`）：既定のローカル社長ユーザー（`is_admin = 1`）として振る舞い、従来の全機能・全テストと互換性を保つ。

## 5. 連名押印（回覧方式）

- 部の設定 `approval_policy`（既定 `important_all`）：
  - `any`：常に単独決裁。
  - `all`：常に連名押印（その部のメンバー全員が押印して確定）。
  - `important_all`：`reversible === false || impact !== "local"` なら連名押印、それ以外は単独決裁。
  - ※ メンバーが1人以下の部では自動的に単独決裁（必要人数 1）。
- 稟議書の状態：`pending` → `signing` → `decided` → `applied`。
  - `pending` で 1人目が `approve(option_id)` を押印：
    - 必要人数 1 なら即 `decided`（従来どおり `decisions` に記録・前例索引・PM 再開判定）。
    - 必要人数 2 以上なら `ticket_stamps` に記録し、`tickets.status = 'signing'`（案を固定）。
  - `signing` 中：
    - 他の未押印メンバーは、1人目が選んだ `option_id` に賛成印（`approve`）を押すか、`send_back`（理由必須）で差戻す。別の `option_id` を指定した場合は `409 conflict`。
    - 必要全員の押印が揃ったら `decisions` に確定行を作り `status = 'decided'` → PM 再開判定。
    - 誰かが `send_back` を押したら即 `decisions(send_back)` を確定し `status = 'decided'` → PM 再開判定。
    - 1人目が自分の押印を取り消した場合、他に押印者がいなければ `pending` に戻る（別案を選び直せる）。2人目以降の押印者が自分の押印を取り消した場合は `signing` のまま残る。
  - `decided` の取り消し：未注入（`applied` 前）なら従来どおり `pending` に戻る（関連する `ticket_stamps` も取り消し扱い）。
  - 一括承認（`bulkApprove`）：単独決裁かつ `reversible && confidence === 'high'` の `pending` 稟議のみ対象（連名押印が必要な稟議は一括承認対象外）。
  - `pendingBlockingCount`：`blocking = 'all'` かつ `status IN ('pending', 'signing')` を数える。督促（`remindDue`）も `status IN ('pending', 'signing')` を対象とする。

## 6. 添付（画像・プレビューURL）と PM プロンプト

- `TicketAttachment`：`{ kind: "image", url: string, caption?: string }` または `{ kind: "preview_url", url: string, caption?: string }`。
- `EscalateInput.attachments`：PM は `image` のときリポジトリ内相対パス `path` またはアップロード済み `url` を指定できる。
  - Local Runner（またはローカル Node MCP 層）が `path` を読み込んで `BlobStore`（ローカルディスク / R2）へ保存し、`/api/blobs/<id>` の `url` へ変換して `ControlPlane` に渡す。パス・トラバーサル（リポジトリ外）は拒否する。
- `prompts.ts`：`initialPrompt` に「専門用語だけでなくプレイヤー・利用者目線で見た目や体験がどう変わるかを選択肢ごとに明記すること」「UI・見た目・演出に関わる判断は可能な限りスクリーンショットやプレビューURLを添付すること」を追加。
- 伝言メモ：`memos.author_id` を持ち、複数メンバー環境では発言者名つき（例：`花子からの伝言：…`）で PM へ注入する。

## 7. WebSocket Local Runner プロトコル

- 接続：`GET /api/runner/ws`（`Authorization: Bearer <runner_token>`）。
- ControlPlane → Runner：
  - `{ type: "cmd", command: ExecutorCommand }`
  - `{ type: "config_sync", kinds, workers, projects }`（設定変更や接続直後に最新の設定を配信）
  - `{ type: "mcp_response", reqId: string, status: number, body: unknown }`
  - `{ type: "ping" }`
- Runner → ControlPlane：
  - `{ type: "hello", runnerId: string, name: string, repos?: RepoCandidate[] }`
  - `{ type: "sink", method: "runStarted" | "runEvents" | "runExited" | "jobStarted" | "jobEvents" | "jobFinished", args: unknown[] }`
  - `{ type: "mcp_request", reqId: string, token: string, body: unknown }`
  - `{ type: "pong" }`
- 画像アップロード：`POST /api/runner/blobs`（Runner トークン認証、バイナリ本体、`Content-Type`）→ `{ url: "/api/blobs/<id>" }`。
- Runner 切断時：実行中コマンドはローカルで継続し、再接続後に未送信の報告を再送できる設計（初期は指数バックオフで自動再接続）。

## 8. 画面（Web UI）の変更

- プロフィール・招待：
  - `/invite/[token]`（または `/?invite=<token>`）：招待承諾画面（表示名・ハンコ文字の設定）。
  - ヘッダー／メニューに自分の表示名・ハンコ・プロフィール編集（ハンコ文字変更）。
  - 部の詳細画面（管理者・オーナーのみ）：メンバー一覧・招待リンク発行・`approval_policy` 設定。
- 決裁机（D6）：
  - 自分のハンコに `stamp_text` を表示。
  - 連名押印の稟議では、バインダー下にメンバー分の押印枠を並べ、押印済み枠にはその人のハンコ文字を朱色で表示。
  - `signing` 状態で自分が未押印なら、1人目の選択案がロック表示され「〇〇案に賛成印」「差し戻す」が操作できる。
- 稟議書の添付：
  - 画像サムネイル（クリックで拡大モーダル）とプレビューURLボタンを表示。
- 権限別ナビゲーション：
  - 非管理者（`approver`）には「資源」「業務日誌」「部の新設」「部の操作ボタン・設定編集」を非表示（API 側でも 403 で保護）。
- 部長モデルの選択と事後変更：
  - `GET /api/models` が CLI（`claude` / `agy`）ごとの有効モデル一覧を返す（ローカル実行系／Local Runner の `agy models` 実取得結果を優先、未接続時は既定カタログ）。
  - 部の新設と部の詳細（設定タブ）ではプルダウン選択のみとし、サーバ側でも `createProject` / `putConfig` 時に存在しないモデルを `400 invalid` で拒否する。CLI を切り替えた場合は `projects.session_id` を自動でリセットする。
