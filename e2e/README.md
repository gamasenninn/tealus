# 画面の端から端のテスト (Playwright)

2026-12-03 に作った (製品評価の再評価の 2 の続き)。本物のブラウザで、ログイン画面から入り、投稿 → 別の人の画面に出る → 既読が返る、までを通す。
同じ流れを口 (HTTP・socket) で見るのは `server/__tests__/socket/journey.test.mts`。こちらは画面のコード (client) まで通ったかを見る。

## 通すもの

- A・B が画面のログインから入る
- A の投稿が、B の一覧に開き直さずに未読 1 で出る
- B が開くと、A の画面の投稿に「既読1」が出る。B の一覧の未読は消える
- A が開き直してもログインが続き、投稿が残っている
- 部屋に入っていない C の一覧には出ない
- (2026-12-30、#701 で 3 本に) `room.spec.ts`: 画面で部屋を作り、メンバーの窓で C を足す → C の一覧に出る / `admin.spec.ts`: 管理者は管理画面に入れ、一般の B は戻される (管理の口も 403)。待ちは画面に出るもので待ち、秒数では待たない

通さないもの: 音声・通話・プッシュ通知・LINE・AI・iPhone の Safari (ブラウザは Chrome 系の 1 つだけ)。

## 作り

- `start-server.mts` が migrate してから本体を起こす (Playwright の webServer)。★ DB の名前が `e2e` で始まらなければ断る。作業場所は `e2e/` なので `server/.env` (本番の設定) を読まない。HOME・MEDIA_ROOT は一時フォルダ、外へ出る鍵 (文字起こし・LINE・プッシュなど) は渡さない
- `seed.ts` が 3 人を本物の口で作る (最初の登録 → 管理者が 2 人を作る → 最初のパスワードを変える)
- 画面は `client/dist` を配る。CI では先にビルドする。手元では今の dist をそのまま使う (★ 手元の dist は本番に出ている画面そのもの。ビルドし直すと本番に出る)

## 手元で流す

使い捨ての Postgres を立ててから:

```bash
docker run -d --name tealus_e2e_local -p 127.0.0.1:5440:5432 -e POSTGRES_USER=e2e -e POSTGRES_PASSWORD=e2e-local -e POSTGRES_DB=e2e postgres:16-alpine
cd e2e && npm ci && npx playwright install chromium
DB_HOST=127.0.0.1 DB_PORT=5440 DB_NAME=e2e DB_USER=e2e DB_PASSWORD=e2e-local npx playwright test
docker rm -f tealus_e2e_local   # 終わったら
```

本体は 3398 番で起きる (`E2E_PORT` で変えられる)。

## 確かめたこと

- 作ったとき、本体の既読の配り (socket と HTTP の 2 か所) をわざと止めると、「既読1」の所で落ちることを確かめた
- CI の `e2e` の仕事は、まだ必須のチェックではない。何回か緑が続いたら必須に入れるか、小野さんに聞く
- ★ 2026-12-30 (#701): `.github/branch-protection.json` の必須に足した (GitHub の設定に入れるのは枝 ci で緑を見てから)。落ちたら artifact `e2e-trace` の trace を `npx playwright show-trace` で開く
