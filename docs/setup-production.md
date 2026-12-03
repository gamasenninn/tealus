# 本番にする 1 本道 (Docker・チャットだけから始めて足していく)

> 2026-12-03 に書いた (製品評価の再評価の 4)。README は開発モードのクイックスタートと、機能ごとのセットアップの節に分かれていて、
> 「社内で本当に使い始めるまで」が 1 本の道になっていなかった。ここは**その 1 本だけ**を順に書く。細かい説明は各節へのリンクで渡す。
>
> 対象: **社内に Node.js と Docker を触れる人が 1 人いる会社**。Linux のサーバか、Docker の動く NAS を想定 (Windows・Mac でも Docker Desktop で同じ形)。

## 0. 先に決めること

1. **どこまで使うか** — README の「構成と、社外に出るもの」の表。最初は**チャットだけ**で始め、慣れてから足すのがおすすめ (足すのは後からいつでもできる)
2. **アドレスと HTTPS** — スマホのプッシュ通知・マイク・PWA のホーム画面は **HTTPS が必須**。社内の人が開くアドレス (例 `chat.example.co.jp`) と、その証明書をどうするか (Let's Encrypt・社内の CA など)
3. **バックアップの置き場** — DB のダンプとメディア (画像・動画・ファイル) を、サーバとは別の場所へ毎日

## 1. チャットだけで動かす (Postgres + 本体)

```bash
git clone https://github.com/gamasenninn/tealus.git
cd tealus
cp server/.env.example server/.env
```

`server/.env` で**本番に要る 5 つ**を書く (ほかは既定のままでよい):

| 項目 | 書くもの |
|---|---|
| `NODE_ENV` | `production` (★ 本番では `JWT_SECRET` が空だと起動を断る) |
| `JWT_SECRET` | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` の出力 |
| `DB_PASSWORD` | 新しいパスワード。★ `docker-compose.full.yml` の `POSTGRES_PASSWORD` (既定 `tealus_dev`) も**同じ値に書き換える** (最初の起動の前に。後から変えると DB の側も変える手間が要る) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | `npx web-push generate-vapid-keys` の出力 |
| `VAPID_SUBJECT` | **実在する** `mailto:` のアドレスか `https:` の URL (★ 架空のドメインだと iPhone に通知が届かない) |

起動 (★ `postgres server` と名前を指定すると、AI の agent-server は起こさない):

```bash
docker compose -f docker-compose.full.yml up -d postgres server
```

- 本体のコンテナは、起動のたびに先に `migrate` を流す (`server/Dockerfile` の CMD)。手で流す必要はない
- 画面 (client) と管理画面 (dashboard) は、イメージを作るときに一緒にビルドされる
- 最初の管理者を登録する — README「5. 初回ユーザー登録」
- この時点で `http://<サーバ>:3000` で社内から使える (HTTPS はまだ)

## 2. HTTPS を前に置く

- 本体の前に nginx などを置き、`https://<アドレス>` → `http://<サーバ>:3000` へ渡す。WebSocket (`/socket.io/`) も通すこと。設定の例は README「Nginx設定例」
- ★ 外に出すのは本体 (3000 番) だけでよい。agent-server・rtc-server は本体が中で取り次ぐ
- 確かめ: スマホで `https://<アドレス>` を開き、ログイン → ホーム画面に追加 → 通知を許可 → 別の人の投稿で通知が鳴る

## 3. バックアップを毎日

Tealus はバックアップを自分ではしない。**最低限この 2 つを毎日、別の場所へ**:

```bash
# DB (形式は -Fc。戻すときは pg_restore)
docker exec tealus_postgres_prod pg_dump -U tealus -Fc tealus > /backup/tealus-$(date +%Y%m%d).dump
# メディア (docker-compose.full.yml では ./media)
rsync -a ./media/ /backup/media/
```

- cron などで毎日回し、**古いものを消す**決まりも一緒に作る
- ★ **一度は戻す練習をする** (戻せないバックアップは無いのと同じ)。手順は [アップグレードガイド](upgrade-guide.md) の「壊れたときの復元」。RLS を効かせているなら、戻したあとに口座の作り直しと `migrate` が要る (同じ節)

## 4. 足していく (使うときだけ)

| 足すもの | やること | 社外に出るもの |
|---|---|---|
| **音声の文字起こし** | `server/.env` に `OPENAI_API_KEY` (または `STT_BACKEND=gemini` と Gemini の鍵) → `docker compose -f docker-compose.full.yml up -d server` で入れ直し | 音声と文字起こしの文 |
| **AI エージェント** | ① 管理画面で Bot ユーザーを作る (README 6-1) ② `agent-server/.env` を作る (README 6-2) ③ `up -d agent-server` ④ ★ **Webhook を登録する** ([setup-ai-agent.md](setup-ai-agent.md) のステップ 4。**これを忘れると AI が返事をしない**) ⑤ Bot を部屋に入れる | 会話の文・添付の文書 |
| **通話・トランシーバー** | `docker-compose.rtc.yml` を足す (Linux)。UDP 10000〜10100 を開ける。README 6-3 | 読み上げを Aivis Cloud にするなら、その文 |
| **RLS (DB の側でも部屋ごとに絞る)** | 任意。口座を 3 つに分ける。[アップグレードガイド](upgrade-guide.md)「RLS を効かせる (任意)」・[docs/17](17_RLSを効かせる.md) | なし |

## 5. 更新するとき

[アップグレードガイド](upgrade-guide.md) の共通の手順と、上げる先の版の節だけを読む。★ **バックアップを取ってから**、`migrate` を本体の起動より先に (Docker の構成なら起動のときに自動で流れる)。

## このページで扱わないもの

- Docker を使わずに入れる形 (README「セットアップ」の各節)
- 二重化 (2 台で動かす形、[docs/10](10_二重化設計.md) で設計中)
- LINE 連携 ([setup-line-bridge.md](setup-line-bridge.md))・Claude Code との連携 ([setup-cc-tealus-bridge.md](setup-cc-tealus-bridge.md))
