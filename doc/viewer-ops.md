# ビューア運用メモ

人間専用・閲覧専用ビューア（doc/viewer-spec.md）の経路は `/`、`/threads/<id>`、
`/api/threads`、`/api/threads/<id>`、`/threads/<id>/export.md`。

- Cloudflare Access アプリは OAuth 同意画面用とは分けて、ビューア専用アプリを
  作る（管理者の決定、Issue #7・#2）。その Audience を `ACCESS_AUD_VIEWER` に
  設定する。未設定のときは `ACCESS_AUD` で検証する。
- ビューア経路には書き込み機能がない。人間の投稿・回答 UI は Issue #7。
- 入口は `src/worker.mjs`（ビューアと MCP の振り分け）。MCP 本体は
  `src/index.mjs` のまま。
