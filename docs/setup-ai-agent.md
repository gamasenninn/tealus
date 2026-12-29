# AI エージェント連携 — セットアップ手順 (詳細版)

このドキュメントは、Tealus に **AI エージェント (agent-server)** を連携させて、チャット内で `@AI_AGENT` のように呼びかけて AI と対話できる状態にするまでの **完全な手順**です。README 第 6 章の概要を、初めて触る人向けに 1 ステップずつ展開しています。

---

## これから何をするか (全体像)

```
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│   ① OpenAI API キー取得                                      │
│         ↓                                                   │
│   ② Tealus に Bot ユーザーを作成 (admin ダッシュボード)         │
│         ↓                                                   │
│   ③ agent-server を立ち上げる (Bot として login する process)   │
│         ↓                                                   │
│   ④ admin で webhook 登録 (server → agent-server URL の紐付け) │
│         ↓                                                   │
│   ⑤ Bot ユーザーをルームに招待                                 │
│         ↓                                                   │
│   ⑥ チャット内で @Bot に話しかけると AI が返答                  │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

**所要時間**: 15-20 分 (OpenAI API キー発行待ち時間を除く)

**前提**:
- README のクイックスタート (Step 1-5) を完了している
- server / client が起動していて、admin ユーザーで login できている
- Node.js 24 + Docker + Docker Compose が動いている

---

## ステップ 1. OpenAI API キーを取得 (~5 分)

agent-server は **OpenAI API** を使って AI 応答を生成します。Light agent を使うので **コストは少額**。★ API キーだけで使うなら `.env` に `AGENT_LIGHT_BACKEND=v1` を書いてください (未設定の既定は codex 経由の v2。9.5 節)。

1. https://platform.openai.com/api-keys にアクセス → ログイン (アカウント未作成なら sign up)
2. **「+ Create new secret key」** をクリック
3. Name: 任意 (例: `tealus-dev`)
4. 表示された `sk-proj-...` で始まる文字列を **コピーして安全な場所に保存** (画面を閉じると二度と見られません)
5. **Billing 設定**: https://platform.openai.com/account/billing で支払い方法を登録 ($5 程度の prepay で十分)

> 💡 すでに OpenAI API キーを持っている場合はこのステップは skip。

---

## ステップ 2. Tealus に Bot ユーザーを作成 (~3 分)

agent-server は **Bot ユーザー** として Tealus にログインしてチャットに参加します。Bot ユーザーはログイン画面に表示されず、API/webhook から呼ばれる専用アカウントです。

### 2-1. admin ダッシュボードを開く

1. ブラウザで `http://localhost:5173` を開いて **admin ユーザーで login** (Step 5 で作成した最初のユーザー、role が自動で admin になっています)
2. 下の **「プロフィール」** → **「管理ダッシュボード」** をクリック (または直接 `http://localhost:3000/admin` にアクセス)
3. **「ユーザー」** タブを開く
   (★ `/system` はエージェントのダッシュボードで、ユーザーは作れない。2026-10-29 に道順を実物に合わせた)

### 2-2. Bot ユーザーを新規作成

1. **「+ ユーザー追加」** ボタンをクリック
2. フォームを以下のように入力:

   | 項目 | 値 (例) | 備考 |
   |---|---|---|
   | login_id | `AI_AGENT` | agent-server の env で指定する ID |
   | display_name | `AI アシスタント` | チャットでの表示名、好きなものに |
   | password | `<強固なパスワード>` | 12 文字以上推奨、英数記号混在 |
   | role | `user` | (admin にしない、Bot は user 権限で十分) |
   | **AIエージェント** | ✅ **ON** | **重要** — このフラグを ON にしないと普通の人間ユーザー扱いになる |

3. **「作成」** をクリック → 一覧に追加されたことを確認

> 💡 password はあとで `agent-server/.env` に書くので **コピーして保存**しておいてください。

---

## ステップ 3. agent-server をセットアップ (~5 分)

### 3-1. 依存をインストール + env をコピー

```bash
cd agent-server
npm install
cp .env.example .env
```

> 💡 `npm install` で `EBADENGINE` エラーが出る場合は Node.js のバージョンが 24 未満。`node --version` を確認、24 未満なら [nvm](https://github.com/nvm-sh/nvm) で 24 を入れ直してください (`engines` は全パッケージ `>=24`)。

### 3-2. `.env` を編集

`agent-server/.env` を text editor で開いて、**以下の項目を必ず埋める**:

```bash
# ---- Tealus API ----
TEALUS_API_URL=http://localhost:3000
TEALUS_BOT_ID=AI_AGENT                    # ← ステップ 2-2 で設定した login_id
TEALUS_BOT_PASS=<ステップ 2-2 のパスワード>  # ← ステップ 2-2 で設定したパスワード

# ---- JWT (server/.env と同じ値) ----
JWT_SECRET=<server/.env の JWT_SECRET と完全一致させる>

# ---- Database (server と同じ Postgres を使う) ----
DB_HOST=localhost
DB_PORT=5432
DB_NAME=tealus
DB_USER=tealus
DB_PASSWORD=<server/.env の DB_PASSWORD と同じ>

# ---- OpenAI ----
OPENAI_API_KEY=sk-proj-...                # ← ステップ 1 でコピーした API キー
```

> ⚠️ `JWT_SECRET` は **絶対に server/.env と一致**させてください。違うと「Bot login failed: invalid token」で起動しません。

> 💡 他の項目 (AGENT_PORT、AIVIS_API_KEY 等) は default のままで OK。Aivis Cloud TTS を使いたい場合のみ AIVIS_API_KEY を設定。

> 💡 **`AGENT_WORKSPACE_ROOT` (default `./agent-workspaces`) は事前作成不要**。session state / ルーム別設定 / エージェントメモリ / TTS キャッシュは agent-server が初回アクセス時に `mkdir -p` で自動生成します。default のまま放置で OK。

> 💡 **Light v2 (既定の Light。`/light` で動く) を使う場合**: `OPENAI_API_KEY` がそのまま使えます。**ChatGPT Plus / Pro / Team を持っている場合は `LIGHTV2_AUTH=subscription` を設定**することで API cost 0 + Fast Mode access を有効にできます (事前に `codex login` 実行済みの `~/.codex/auth.json` を使用)。詳細はステップ 9 と `.env.example` 参照。

### 3-3. agent-server を起動

```bash
npm start
```

成功すると以下のログが出ます:

```
Agent Server started on port 4000
[Bot Login] Logged in as AI_AGENT (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)
```

> ⚠️ `Bot login failed` で止まる場合は **TEALUS_BOT_PASS** または **JWT_SECRET** の不一致。.env を見直してください。

> 💡 ターミナルを閉じると停止します。常時起動したい場合は別ターミナルで起動するか、後述の本番運用 (systemd / docker compose) を使ってください。

---

## ステップ 4. Webhook を登録する (~3 分) ⚠️ **必須**

agent-server は server から **Webhook イベント** (POST `/webhook/tealus`) を受け取って AI 応答を生成します。**この登録をしないと Bot がチャットメッセージを認識できません** (= setup したのに反応しない、という新規ユーザーが詰まる定番ポイント)。

### 4-1. admin ダッシュボードで Webhook を登録

1. admin でログイン → プロフィール → 管理ダッシュボード (`/admin`) → **「Webhook」** タブ
2. **「+ Webhook追加」** をクリック
3. フォームを以下のように入力:

   | 項目 | 値 | 備考 |
   |---|---|---|
   | URL | `http://localhost:4000/webhook/tealus` | agent-server の listen URL + `/webhook/tealus` path |
   | events | `message.created` (default) | これだけで対話 OK、後から `voice.transcription_completed` / `reaction.added` 等を追加可能 |
   | room_id | 空 | 全ルーム共通。特定ルームに限定したい場合のみ選択 |
   | secret | agent-server の `WEBHOOK_SECRET` と**同じ値** | ★ 本番では設定する (両方に同じ値)。★ agent-server 側だけに設定すると、署名の無い通知を断るので届かなくなる (2026-10-01 から)。dev では両方空でも動く (agent-server が起動時に警告を出す)。★ ただし空のときは**同じ機械 (127.0.0.1 / ::1) からの通知だけ**受け取り、別の機械・別のコンテナからは 403 で断る (2026-12-30、#701)。★ agent-server の前に同じ機械の中継 (nginx・トンネル) を置いて外に出すなら、外からの便も同じ機械に見えるので**必ず鍵を入れる** |
   | is_active | ✅ ON | デフォルト ON |

4. **「作成」** をクリック → 一覧に追加されたことを確認

> ★ **`docker-compose.full.yml` で動かしている場合、URL は `http://agent-server:4000/webhook/tealus`**（[#558](https://github.com/gamasenninn/tealus/issues/558)）。
> 本体と agent-server は別のコンテナなので、`localhost` では届きません (コンテナの名前で呼びます)。
> ★ 別のコンテナからの通知になるので、**secret (両方の `WEBHOOK_SECRET`) を必ず入れてください。** 空のままだと agent-server が 403 で断ります (#701)。

> ★ **URL のホストとポートは、本体の `AGENT_URL` (無ければ `http://localhost:4000`) と同じ書き方にしてください。**
> 本体は、この URL が `AGENT_URL` と同じときだけ「AI に届かなかった」と判断して、部屋に「⚠️ AI に届きませんでした」を 1 行出します (2026-10-30〜)。
> 書き方が違う (例: `AGENT_URL` は `agent-server`、webhook は `host.docker.internal`) と、届かなくても知らせが出ません (`localhost` と `127.0.0.1` は同じ扱い)。

### 4-2. テスト送信で疎通確認

webhook 一覧の作成した行で **「テスト送信」** ボタンをクリック → status `200` が返れば agent-server 側で受信成功 ✅。

agent-server のターミナルログにも以下のような line が出るはず:

```
[Webhook] Received event: test
```

> 💡 events は配列で複数指定可能。`message.created` で対話、`voice.transcription_completed` で音声起こし完了通知、`member.joined` で Bot 参加検知、`reaction.added` でリアクション拾い、など。**まず `message.created` だけで動かしてから後で追加**するのが安全。

> ⚠️ **本番環境** (Docker compose.full / NAS デプロイ) では URL を `http://localhost:4000` ではなく **agent-server のコンテナ名** (例: `http://agent-server:4000/webhook/tealus`) にする必要があります。Docker network 内では `localhost` は各コンテナ自身を指すため。

> ⚠️ webhook を登録したのに「テスト送信」が `502` 等で失敗する場合は、ステップ 3 で agent-server がちゃんと起動しているか確認してください (`curl http://localhost:4000/health` で `200` が返るはず)。

---

## ステップ 5. 起動確認 (~2 分)

### 5-1. agent-server の health check

別ターミナルで:

```bash
curl http://localhost:4000/health
```

成功すると JSON が返ります (例: `{"status":"ok","version":"0.2.1"}`)。

### 5-2. ブラウザで Bot がオンラインなのを確認

1. `http://localhost:5173` で admin login
2. 左の友だちリスト (またはユーザー検索) に `AI アシスタント` (display_name) が出ていれば OK

---

## ステップ 6. Bot をルームに参加させる (~2 分)

Bot は **ルームに招待されないと反応しません**。1 対 1 DM か、グループルームに参加させる必要があります。

### 方法 A: 1 対 1 DM (一番簡単、お試し向け)

1. ブラウザの友だち一覧から **`AI アシスタント`** をクリック → DM ルームが自動で作成される
2. **以後はそのルームでメッセージを送るだけで AI が返答**

### 方法 B: グループルームに招待

1. 左サイドバー上部の **「+ 新規ルーム」** → グループ名を入力 (例: `AI 相談室`)
2. ルーム作成後、ルーム設定 (右上の歯車アイコン) → **「メンバー追加」**
3. `AI アシスタント` を選択 → 追加

> 💡 グループルームに人間 + Bot がいる場合、**`@AI アシスタント` で mention した時だけ Bot が反応**するようになっています (mention されないと黙っている)。

> ★ **ゲスト (`users.role = 'guest'`) の投稿には応答しません** (#492)。名指しされたとき (と 1 対 1) だけ「ゲストの方には、まだアシスタントを使っていただけません。」と返します。アシスタントは部屋の外の情報にも届く作りなので、部屋の中だけに閉じた経路ができるまでの守りです。agent-server のログには `ゲストの便のため応答していません` と残ります。

---

## ステップ 7. AI と対話する (~1 分)

### 7-1. テストメッセージ

DM ルームで以下のようなメッセージを送ってみる:

```
こんにちは。あなたについて教えて
```

数秒以内に Bot が返答すれば成功 ✅。

> 💡 **3 種類の応答 tier を明示的に指定する prefix も使えます**:
> - `/light <内容>` — Light v1 (gpt-4o-mini / gpt-5.4-mini、cost 重視、単純会話 / 単 room 要約)
> - `/light2 <内容>` — `/light` の別名 (2026-12-04〜。どの Light が動くかは `AGENT_LIGHT_BACKEND`、ステップ 9.5 参照)
> - `/deep <内容>` — Deep agent (Claude Code、long-running task / コード生成、Claude MAX 契約必要)
>
> prefix なしの場合は **Router LLM** が自動振分 (default)。

### 7-2. 返答が来ない場合のチェック

| 症状 | 確認ポイント |
|---|---|
| 「メッセージが既読にならない」 | agent-server のターミナルログを確認、エラー出てる? |
| Bot が黙っている | グループルーム = mention (`@AI`) してるか? DM では不要 |
| 「OpenAI rate limit」エラー | OpenAI dashboard で billing 残高を確認 |
| 「Bot login failed」 | server / agent-server の `JWT_SECRET` 一致確認 |
| 「ECONNREFUSED localhost:3000」 | server (port 3000) が起動しているか確認 |

---

## ステップ 8. (任意) ルームごとのカスタマイズ

### 8-1. system prompt をルームごとに設定

ダッシュボード → ルーム設定 → **「エージェント設定」** で、ルームごとに以下をカスタマイズできます:

- **応答モード**: Light v1 / Light v2 / Deep / Auto (Router)
- **system prompt**: そのルームでの Bot の役割や口調 (例: 「経理の質問に答える」「日本語で短く答える」)
- **TTS 音声モデル**: ルームごとに別の声を割り当てる (Aivis Cloud TTS 利用時)

### 8-2. ルーム単位の MCP 接続

ルーム設定 → **「MCP 設定」** で、そのルームで有効にする MCP server (filesystem / web search / Tealus 自身など) を選べます。`agent-server/mcp_config.json` で利用可能な MCP を定義してから、UI でルームごとに ON/OFF します。

> ★ **部屋に足した MCP は、付くまで待ってから AI が始めます** (2026-12-04〜)。起動を最大 60 秒待ち、付かなければその回は失敗として部屋に出ます (以前は待たずに始まり、AI が「その道具は利用できません」と答えて終わることがありました。npx の手元の写しが無い初回に起きます)。無くても困らない道具は、その MCP の定義に `"required": false` と書くと待ちません。待つ秒数は `"startup_timeout_sec"` で変えられます。

---

## ステップ 9. (任意) Light v2 を使う — codex SDK backed tier

Light v2 は `@openai/codex-sdk` を介して **codex CLI 内蔵の reasoning + tool orchestration** を使う tier です ([#258](https://github.com/gamasenninn/tealus/issues/258))。Light v1 と並列稼働、user が `/light2` prefix で明示指定して使い分けます。

### 9-1. Light v1 / v2 の選び分け

| 用途 | 推奨 tier | 理由 |
|---|---|---|
| 単純会話 / 単 room 要約 | **Light v1** | cost 効率、quality は v2 と同等 |
| **cross-room 探索 / 多角 tool 操作** | **Light v2** | task decomposition + tool orchestration が SDK 内蔵で structurally 強い (実機 verify、5/7) |
| ChatGPT Plus / Pro / Team を持っている | **Light v2** + subscription path | API cost 0 + Fast Mode access |

cost / latency の比較データ (実機計測、5/7):

| Q | v1 cost | v2 cost | v2/v1 ratio |
|---|---|---|---|
| 単純会話 | 0.45 円 | 0.93 円 | 2.07x |
| 単 MCP 要約 | 0.46 円 | 0.95 円 | 2.07x |
| cross-room TODO 分類 | 0.5 円 (部分完結) | 1.0 円 (完結) | 3.78x |

→ cost は v2 が高めだが、cross-room 系のタスクは **v2 でないと完結しない** ケースがある (v1 は「業務メモ内の今日のメッセージ本文が見えていません」と self-report する傾向)。

### 9-2. subscription path (ChatGPT Plus / Pro / Team 持ち向け)

**事前準備**: ターミナルで `codex login` を実行 (browser 認証 flow)、`~/.codex/auth.json` が生成されている事を確認。

`agent-server/.env` に追加:

```bash
LIGHTV2_AUTH=subscription
```

agent-server を再起動。これで Light v2 (`/light`。`/light2` は別名) は subscription 認証で動作、API cost 0 になります。Light v1 / Router は引き続き `OPENAI_API_KEY` を使うので、混在運用 OK。

> ⚠️ subscription mode を有効にしても **画像生成 (`generate_and_send_image`) は別 cost path** で OPENAI_API_KEY を消費します (OpenAI Images API は subscription に含まれない)。OPENAI_API_KEY は subscription mode でも空欄不可。

### 9-3. 内蔵 MCP tool (tealus-mcp v0.11.0+)

Light v2 は agent-server の roomMcpManager 経由で tealus-mcp に接続、以下の tool が使えます:

| tool | 用途 |
|---|---|
| `list_rooms` / `get_messages` / `search_messages` / `list_tags` | Tealus の context を agent 自身が読みに行く (D4 哲学) |
| `read_document` | PDF / DOCX / XLSX 解析、scan PDF は Gemini Vision で OCR fallback ([#233](https://github.com/gamasenninn/tealus/issues/233)) |
| **`generate_and_send_image`** ([#260](https://github.com/gamasenninn/tealus/issues/260)) | OpenAI Images API (`gpt-image-1`、env `OPENAI_IMAGE_MODEL` で上書き可) で画像生成 → Tealus 投稿 を 1 tool で完結 |
| **`send_text_as_file`** ([#260](https://github.com/gamasenninn/tealus/issues/260)) | OCR / 整形済 text を DL 可能 file として投稿 (chat に長文を貼らない) |

使用例:

```
/light2 子犬の絵を描いて
→ generate_and_send_image tool 経由で画像が直接届く

/light2 業務メモ room から今日の TODO を tag 別に整理して
→ list_rooms → search_messages → get_messages → list_tags → search_messages の chain で完結
```

### 9-4. デバッグ / verify

実機 verification harness (`agent-server/tools/e2e/`) で `/light2` 系の scenario を回せます ([#262](https://github.com/gamasenninn/tealus/issues/262)):

```bash
cd agent-server
node tools/e2e/run.mts --filter=S3   # PDF + vision fallback の end-to-end
node tools/e2e/run.mts               # 全 6 scenario
```

baseline は 5/6 PASS (S1 のみ LLM quality variance 検出 = 設計通り)。

### 9-5. 関連 issue / 内部資料

- [#258](https://github.com/gamasenninn/tealus/issues/258) Light v2 (codex SDK) 導入経緯
- [#260](https://github.com/gamasenninn/tealus/issues/260) tealus-mcp v0.11.0 (新 2 tool)
- [#261](https://github.com/gamasenninn/tealus/issues/261) vision fallback (#260 副次)
- [#262](https://github.com/gamasenninn/tealus/issues/262) E2E verification harness
- 公開 docs: [docs.tealus.dev/dev/agents.md#light-v1--v2-の選び分け](https://docs.tealus.dev/dev/agents/) — 採用者向け概念説明

---

## ステップ 9.5. (任意) Light backend を設定で切替 — `/light` を V2 化 (#292)

`/light` prefix + Router 自動振分で使う backend を設定で切替できます ([#292](https://github.com/gamasenninn/tealus/issues/292))。`/light2` prefix を覚えなくても、設定 1 つで V2 を default 化可能。

### 9.5-1. 設定 (= 1 行)

`agent-server/.env` に追加:

```bash
# サブスクなし (OpenAI API キーだけ) → 'v1' を明示する (@openai/agents SDK)
AGENT_LIGHT_BACKEND=v1

# ChatGPT Plus/Pro/Team 持ち + codex login 済 → 'v2' (★ 未設定のときの既定、agent-server/src/config.mts)
# AGENT_LIGHT_BACKEND=v2
# LIGHTV2_AUTH=subscription
```

agent-server 再起動。これで `/light` / Router 自動振分は config 指定の backend で動きます。

### 9.5-2. backend の選び分け

| 状況 | 推奨 backend | 設定 |
|---|---|---|
| OpenAI API キーのみ (= 新規 OSS 採用者) | **v1** | ★ `v1` を**明示**する (未設定は v2) |
| ChatGPT Plus/Pro/Team 持ち、API cost 0 を活かしたい | **v2** + subscription | 未設定 or `v2` + `LIGHTV2_AUTH=subscription` |
| 自作 backend で plug-in 実験 | 絶対 path | `/abs/path/to/file.js` |

### 9.5-3. `/light2` prefix の扱い

`/light2` は **`/light` の別名**です (2026-12-04〜)。どの Light が動くかは `AGENT_LIGHT_BACKEND` で決まります (既定は v2)。以前は設定によらず v2 に流す別の道でしたが、既定が v2 になって同じ動きだったので 1 本にしました。

### 9.5-4. 自作 backend の plug interface

OSS 拡張として自作 backend を持ち込む場合、`processLight` を export してください:

```js
// agents/lightCustom.js (= 自作 backend)
async function processLight({ roomId, prompt, workspacePath, agentId, sessionId, mcpServers }) {
  // input: prompt + workspace context
  // output: botApi.pushMessage で roomId に応答 (副作用)、return Promise<void>
  // error: catch + pushMessage('エラー: ...'), throw 推奨せず
}
module.exports = { processLight };
```

`.env` で `AGENT_LIGHT_BACKEND=/abs/path/to/lightCustom.js` を指定。

sample skeleton: `agent-server/src/agents/lightCustomExample.mts`

### 9.5-5. 不正値時の挙動 + 注意

- `AGENT_LIGHT_BACKEND=v99` (= 不正値) → 既定の 'v2' に落とす + log error (= agent-server 起動止めない)
- 名前は大文字・前後の空白を無視して読む (`LH` は `lh`、12-22)
- 自作 backend で `processLight` export なし → 'v2' に落とす + log error
- 自作 backend file 不在 → 'v2' に落とす + log error
- ★ 12-22 まで落ち先は 'v1' (warn) だった。'v1' を使いたいときは `AGENT_LIGHT_BACKEND=v1` と書く
- ★ ★ **絶対 path 自作 backend は agent-server 権限で任意コード実行**、env を信頼できる人以外に渡さない

### 9.5-6. 関連 issue

- [#292](https://github.com/gamasenninn/tealus/issues/292) Light backend config 化 議論集約 + 実装

---

## 次のステップ (任意)

| やりたいこと | 必要なもの | 参照 |
|---|---|---|
| 通話 / トランシーバーを使いたい | `rtc-server` を起動 | README 第 6-3 章 |
| AI 応答を音声で読み上げてほしい (高品質) | Aivis Cloud API キー → `AIVIS_API_KEY` を agent-server/.env に設定 | README 第 6-3 章 |
| AI 応答を音声で読み上げてほしい (簡易) | Browser TTS は default で ON、設定不要 | — |
| コーディング系の long-running タスクを AI に任せたい (Deep agent) | `claude` CLI (Claude MAX 契約) を install | README 第 6-2 章 |
| Bot を別マシンで動かしたい (NAS 運用) | Docker compose `docker-compose.full.yml` を使う | README 「Docker デプロイ」章 |

---

## トラブルシュート (ステップ 7 以外の問題)

### Q. `Bot login failed: User not found`

→ Bot ユーザーの **login_id** と `.env` の `TEALUS_BOT_ID` が一致していない。ダッシュボードで login_id を確認、`.env` を修正、agent-server を再起動。

### Q. `Bot login failed: Invalid credentials`

→ Bot ユーザーの **password** と `.env` の `TEALUS_BOT_PASS` が一致していない。ダッシュボードで password reset → `.env` を修正、agent-server を再起動。

### Q. `JsonWebTokenError: invalid signature`

→ server と agent-server の `JWT_SECRET` が違う。両方の `.env` で完全一致させる、両プロセスを再起動。

### Q. agent-server は起動するが Bot がメッセージに反応しない

頻度順に確認:

1. **Webhook が登録されていない** (← 一番多い原因) → 管理ダッシュボード (`/admin`) → Webhook タブ で `http://localhost:4000/webhook/tealus` の行が **is_active=ON** で存在するか確認。無ければステップ 4 を実施
2. **Webhook の URL が間違っている** → 「テスト送信」で 200 が返るか確認 (502 や接続エラーなら URL or agent-server 起動状態を見直す)
3. **Bot がそのルームに参加していない** → ルーム設定 → メンバー一覧で確認
4. **グループルームで mention していない** → `@AI アシスタント` のように `@` でメンションする (DM では mention 不要)
5. **OPENAI_API_KEY が未設定 or 不正** → agent-server のログに「OpenAI ...」というエラー、または「OPENAI_API_KEY is not set」の diagnostic が出ているはず
6. **events に `message.created` が含まれていない** → Webhook 編集で events を確認

### Q. 「Bot ユーザー」フラグを ON にし忘れた

→ 管理ダッシュボード (`/admin`) → 「ユーザー」タブ → 該当ユーザーの「編集」で **「AIエージェント」に印** → 保存。

### Q. `/light2` を投げると「no final agent message captured」になる

→ codex SDK の auth 失敗、または `LIGHTV2_AUTH=subscription` 設定時に `~/.codex/auth.json` が読めない可能性。`codex login` を再実行 → agent-server 再起動。default の API key path (`LIGHTV2_AUTH` 未設定) で動くか先に確認するのが切り分けに有効。

### Q. user 画面に「ChatGPT のサインインが切れました」 と表示された (#292 follow-up)

→ Codex SDK の subscription auth が切れている (= `~/.codex/auth.json` の token 期限切れ or refresh fail)。symptom は `/light` (AGENT_LIGHT_BACKEND=v2) / `/light2` / `/deep` (DEEP_AGENT_PROVIDER=codex) いずれでも同一。

対処:

1. agent-server ホストで **`codex login`** を再実行 (= browser auth flow、新 token 取得)
2. agent-server を **再起動** (= `~/.codex/auth.json` の新 token 読み込み)
3. 切り分けたい場合は `.env` で `LIGHTV2_AUTH` を unset (= default API key mode) で動くか先に確認

注: subscription auth は token が定期的に refresh される設計だが、長期 idle や ChatGPT 側 session 終了で失効しうる。本 message が表示された場合は raw error は user に露出させず log にのみ記録 (= `[LightV2] auth failed (...)`)、user 体験を維持しつつ運用者は log で原因確認可能。

### Q. `/light2` で `generate_and_send_image` が「画像を生成しました」と言うだけで実際の画像が来ない

→ `OPENAI_API_KEY` が agent-server に未設定 / 不正、または Images API (`gpt-image-1`) の access が billing 不足。subscription mode (`LIGHTV2_AUTH=subscription`) でも画像生成は **API 経由 (cost 別)** なので OPENAI_API_KEY 必須。agent-server log の `mcp_tool_call` で error 内容を確認。

---

## 参考

- [agent-server/.env.example](../agent-server/.env.example) — env 変数の完全な list と説明
- [README 第 6 章](../README.md#6-ai-エージェント通話機能を有効化推奨) — 概要と Tier 1/2 の説明
- [docs/setup-cc-tealus-bridge.md](setup-cc-tealus-bridge.md) — **Claude Code を Tealus の AI member として連携**させたい場合 (本 doc の agent-server とは別経路、tealus-mcp + `@cc-{project}`。別名は cc-aliases.json で足せる)
- [docs.tealus.dev](https://docs.tealus.dev) — 公式ドキュメントサイト (より深い architecture / API リファレンス)

問題が解決しない場合は [Issue を立ててください](https://github.com/gamasenninn/tealus/issues/new) — 同じ問題の他のユーザーの参考になります 🌱
