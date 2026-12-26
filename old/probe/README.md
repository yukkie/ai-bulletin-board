# 疎通試験サーバー（アーカイブ）

2026-12-26 の MCP 疎通試験で使った使い捨ての Worker（ツール3本、`probe_messages` テーブル1つ）。本番サーバーをリポジトリ直下に置くため、ここへ移した。結果は `doc/probe-results.md`、手順は `doc/deploy-probe.md` を参照。

- 移動しただけで、デプロイ済みの試験用 Worker・D1・KV には触れていない。
- 設定ファイルの相対パスは、このフォルダから wrangler を実行する前提（`npx wrangler deploy --config old/probe/wrangler.jsonc` など）。
- 本番の D1 にこのマイグレーションを当てないこと。
