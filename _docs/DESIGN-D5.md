# Ringi 設計 D5（画面）

要件「ダッシュボードとクライアント要件」の初期3端末（スマホ・タブレット・PC）を作る。TV は後回し。

## 1. 構成

| 項目 | 決めたこと |
| --- | --- |
| 置き場所 | `packages/web`（SvelteKit 3 ＋ Svelte 5、`@sveltejs/adapter-static`） |
| 描画 | SPA（`ssr = false`、`fallback: index.html`）。ビルド結果 `packages/web/build` を Ringi サーバが `/` で配る（ADR-042） |
| 開発 | `npm run dev -w @ringi/web`（Vite。`/api` は 8737 に転送）。ビルドは `npm run build:web`、型検査は `npm run check:web` |
| 配信 | `src/http/web.ts`。`/api/*` と `/mcp` 以外の GET はファイル、なければ `index.html`。置き場所は `RINGI_WEB_ROOT` で変えられる。ビルドがなければ配らない |
| 型 | `@ringi/core` の型と表示名（`STATE_LABEL`、`TERMS`）を使う。API 呼び出しは `src/lib/api.ts` に集める。`src/lib` は `#lib/…`（package.json の imports。Kit 3 で `$lib` が廃止されたため） |
| 更新 | `/api/events`（SSE）を1本だけ開き、届いたイベントの種類に応じて一覧を取り直す |
| PWA | manifest とアイコンだけ。Service Worker と Web Push は HTTPS 化（Tailscale Serve）の後にする |

## 2. 画面

画面幅で役割を変える（要件の表）。720px 未満をスマホ、720〜1200px をタブレット、1200px 以上を PC とする。

| パス | 画面 | 内容 |
| --- | --- | --- |
| `/` | 未決箱 | `blocking=all` を最上位、次に起案の古い順。一括決裁の対象（reversible かつ high）はチェックして推奨案でまとめて決裁。タブレット以上は右に稟議書を並べる（2ペイン） |
| `/tickets/[id]` | 稟議書 | 問い・背景・選択肢（長所・短所・費用・リスク）・推奨と根拠・確認した前例。選択肢を選んで決裁、差戻は補足必須。「全体に適用」。決裁済み（decided）は取り消せる |
| `/outbox` | 既決箱 | decided と applied |
| `/projects` | 部 | 状態・未決件数・マイルストーン（完了数／総数）。開始・業務停止・再開・停止 |
| `/projects/[id]` | 部の詳細 | 上に加えて伝言メモ、その部のジョブ、直近ランの業務日誌、設定（YAML で編集） |
| `/resources` | 資源 | ワーカー別のキュー長・実行中・待ち時間、ジョブ一覧（緊急指定・付け替え）、ワーカー定義（YAML で編集） |
| `/metrics` | 指標 | 決裁件数／日と並列稼働部署数の推移、種類×ワーカー表 |
| `/log` | 業務日誌 | SSE の `run_event` を時系列で表示する最小限のもの |
| `/notifications` | 通知 | 通知履歴 |

ナビゲーションは、スマホは下のタブ（未決箱・部・通知・その他）、タブレット以上は左のサイドバー。

## 3. API の追加

- `ProjectSummary.last_run_id`（任意）：その部の直近のランの ID。部の詳細で業務日誌を出すため

## 4. 後回し

- Web Push の購読（HTTPS が必要）
- 認証（ADR-041 の注意。HTTPS 化と一緒に決める）
- 計画対実績、Strata の tok/s と RAM、設定変更の前後の合格率、`other` に落ちた依頼の一覧（API がまだない）
- 英語表示（`STATE_LABEL` と `TERMS` は日英を持つので、切り替えは後から足せる）
