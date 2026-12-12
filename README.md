# Ringi

複数の開発プロジェクトで動く LLM マルチエージェントを、社長（ユーザー）が稟議書の決裁だけで統括するためのダッシュボード。
名前は日本の稟議制度（*ringi*, /ˈrɪŋ.ɡi/）に由来する。

- 要件：[Ringi 要件定義書](_docs/REQUIREMENTS.md)
- 設計：[_docs/DESIGN.md](_docs/DESIGN.md)（D1〜D3）、[_docs/DESIGN-D4.md](_docs/DESIGN-D4.md)（D4）
- 文書一覧：[_docs/](_docs/README.md)

```sh
npm install
npm run typecheck
npm test
```

## 注意

- **現状のまま（as is）で提供します。** 動作の保証はなく、使用に伴ういかなる責任も負いません（[LICENSE](LICENSE)）。
- **サーバーに認証はありません。** 待ち受けアドレスは `local.yaml` の `hosts` で決まり、既定は `127.0.0.1` です。`0.0.0.0` などで公開すると、到達できる誰もが操作できます。Tailscale のような閉じたネットワークの中だけで使ってください。
- 個人の環境で使うために作ったもので、ほかの環境での動作は確かめていません。

## ライセンス

[MIT License](LICENSE)。コピーや派生物には、著作権表示（クレジット）とライセンス文を含めてください。

Named after the Japanese *ringi* approval process.
