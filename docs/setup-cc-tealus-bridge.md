# Claude Code ↔ Tealus 双方向連携 — セットアップ手順

このドキュメントは、Claude Code session を **Tealus の一員として双方向に動かす**ための統合セットアップ手順です。

## 双方向の連携とは

| 方向 | 仕組み | 用途 |
|---|---|---|
| **Outbound** (Claude Code → Tealus) | [tealus-mcp](https://github.com/gamasenninn/tealus-mcp) 経由で Bot API を MCP ツール化 | session から `mcp__tealus__send_message` 等で Tealus に送信、検索、ルーム作成・削除など |
| **Inbound** (Tealus → Claude Code) | cc-tealus bridge ([#213](https://github.com/gamasenninn/tealus/issues/213) Phase A、file beacon + 受け取り方 4 通り: Monitor / HTTP / PaneDeck / 配達役) | Tealus 上の `@cc-{project}` mention で session を起こす |

両方をセットアップすると、Claude Code session が **Tealus 上の能動的なメンバー**として振る舞えるようになります。「session が Tealus でメッセージを書く」「Tealus でユーザーが session を呼ぶ」が両方 1 つの操作 fabric として機能します。

> ★ **2026-12-02 から受け付けは設定によらず本体だけ**です (agent-server の古い受け付けを消した。`CC_INTAKE` は要りません)。agent-server が無くても CC ブリッジが使えます ([#650](https://github.com/gamasenninn/tealus/issues/650)、docs/14)。
> この文書の「agent-server」は本体と読み替えてください:
> - `CC_SKIP_SENDER_IDS` などの `CC_*` は `server/.env` に、別名は `server/config/cc-aliases.json` に置く (agent-server 側に残っていると本体の起動ログに warn が出ます)
> - `[cc-queue] Routed @cc-...` は本体のログに出る。受け箱のファイル・1 行の形・URL (`/agent-api/cc-queue/...`) は同じ
> - ★ 本体と agent-server を**同じ版**で上げる (古い agent-server は `CC_INTAKE=server` が無いと受け箱に書きます。本体は札で書き合いを止め、起動ログに warn を出します)

```
┌──────────────────────────────────────────────────────────────────┐
│                                                                  │
│   Outbound (この文書 Part 1)                                      │
│     Claude Code session                                          │
│         ↓ tealus-mcp (MCP tool 22 個、v0.21.0)                    │
│     Tealus Bot API                                               │
│         ↓                                                        │
│     Tealus DB / room broadcast                                   │
│                                                                  │
│   Inbound (この文書 Part 2、#213 Phase A)                          │
│     Tealus メッセージ送信                                          │
│         ↓ webhook                                                │
│     agent-server                                                 │
│         ↓ @cc-{project} mention を filter                        │
│     ~/.tealus/cc-queue/{project}.jsonl に append                 │
│         ↓                                                        │
│     受け取り方 A/B: session 自身の Monitor (`tail -F` / HTTP)     │
│     受け取り方 C:   PaneDeck のトリガーがペインに一文を送る (#484)  │
│         ↓ wake-up                                                │
│     auto_level (L1/L2/L3) に従って応答                            │
│                                                                  │
└──────────────────────────────────────────────────────────────────┘
```

**所要時間**: 10-15 分 (前提セットアップが済んでいれば)

**前提**:
- Tealus 本体 + agent-server が起動中 (README クイックスタート + [`docs/setup-ai-agent.md`](./setup-ai-agent.md) 完了)
- Claude Code がインストール済 (`claude` CLI で起動できる)
- agent-server bot ユーザが Tealus に存在する (`/admin` で確認可)

---

# Part 1: Outbound — tealus-mcp で Claude Code から Tealus へ送信できるように

## ステップ 1A. Bot ユーザを準備する (~2 分)

tealus-mcp は Tealus 上の **bot ユーザのアカウントで API を呼ぶ**ため、専用 bot ユーザが必要です。

### 既存の AI_AGENT bot を流用する場合 (推奨)

setup-ai-agent.md で作った agent-server bot をそのまま使えます。`agent-server/.env` の `TEALUS_BOT_ID` と `TEALUS_BOT_PASS` を memo:

```bash
grep -E "TEALUS_(BOT_ID|BOT_PASS)" agent-server/.env
```

### Claude Code 専用 bot を別に作る場合

agent-server bot とは別の bot ユーザを Tealus 管理画面 (`/admin`) で作成し、login_id とパスワードを記録します。**Claude Code session を独立した「メンバー」として識別したい場合**はこちら。今日 (2026-05-02) 時点では同一 bot 流用で問題なし。

> ★ **作るときに「AIエージェント」の印を入れる** (`is_bot`。役割は `user` のままでよい)。印が無いと人として扱われ、
> ルームトリガーの材料に数えられる・`join_room` が断られる・その bot 自身が通知の宛先に数えられ、見張りが「通知の宛先が 0 本の人」と誤報する。
> (投稿の通知は bot の印ではなくルームの「機械の投稿も通知する」設定で決まるので、印が無くても全員へ飛ぶわけではない)
> 動きはするので、印の付け忘れには気づきにくい (2026-11-05 改善ループ 39)。新しい班の立ち上げ全体は [§新しい班の立ち上げと片づけ](#新しい班の立ち上げと片づけ)。

## ステップ 2A. Claude Code に tealus-mcp を登録する (~3 分)

Claude Code の MCP 設定ファイル (`~/.claude.json` または同等の場所) に以下を追加:

```json
{
  "mcpServers": {
    "tealus": {
      "command": "npx",
      "args": ["-y", "github:gamasenninn/tealus-mcp#v0.22.0"],
      "env": {
        "TEALUS_API_URL": "http://localhost:3000",
        "TEALUS_USER_ID": "AI_AGENT",
        "TEALUS_PASSWORD": "your-bot-password"
      }
    }
  }
}
```

各環境変数:

| 変数 | 必須 | 説明 |
|---|---|---|
| `TEALUS_API_URL` | × | Tealus サーバの URL (default: `http://localhost:3000`) |
| `TEALUS_USER_ID` | ○ | bot ユーザの login_id (旧 `TEALUS_BOT_ID` も互換) |
| `TEALUS_PASSWORD` | ○ | bot ユーザのパスワード (旧 `TEALUS_BOT_PASS` も互換) |

> 💡 **`npx -y github:gamasenninn/tealus-mcp`** は GitHub repo から直接 pull する方式 (npm registry 非経由)。初回起動時に取得 → 以後は npm キャッシュから起動。最新版 (v0.7.0 時点) を強制 pull したい場合は `npx clear-npx-cache` 後に Claude Code 再起動。

> ⚠️ **`gamasenninn` 名義の GitHub repo を信頼する前提**で `-y` flag を付けています。社内運用で source を完全に固定したい場合は repo を fork → 自社 GitHub URL に書き換えてください。

## ステップ 3A. Claude Code を再起動 (~1 分)

設定ファイル変更後、MCP server を pickup させるため Claude Code を再起動:

```bash
# 現在の session を Ctrl+C で停止 → 再起動
claude
```

## ステップ 4A. 動作確認 — outbound (~1 分)

Claude Code session 内で:

```
@tealus list_rooms
```

または直接 tool 呼び出し:

```
mcp__tealus__list_rooms を実行
```

参加中の Tealus ルーム一覧が返ってきたら成功 ✅。

メッセージ送信もテスト:

```
mcp__tealus__send_message で room_id=<実際の room id>、content="hello from Claude Code" を送信
```

Tealus 上で当該ルームに bot からの「hello from Claude Code」が見えれば outbound 完了。

## ステップ 5A. (任意) HTTP transport で接続する — cross-machine 構成 (v0.12.0+) 🌟

採用者環境で **agent-server (Tealus 本体) と Claude Code が別マシン** に居る場合、stdio transport は使えない (child process spawn が成立しない)。代わりに **HTTP transport** を使う ([#264](https://github.com/gamasenninn/tealus/issues/264) Phase 1 alpha、tealus-mcp v0.12.0+)。

### 構成

```
[Claude Code (マシン A)]              [Tealus サーバ (マシン B)]
  ~/.claude.json                          port 3000 (Tealus 本体)
  mcpServers:                             ┌──────────────────┐
    tealus:                               │ /mcp proxy       │
      url: https://<host>/mcp             │   ↓              │
      headers:                            │ port 3200        │
        Authorization: Bearer <JWT> ────► │ tealus-mcp HTTP  │
                                          └──────────────────┘
```

JWT_SECRET は **Tealus 本体 server / agent-server / tealus-mcp の 3 process で完全同値** にする (proxy で pass-through、検証は tealus-mcp 側で fail-fast 401)。

### 5A-1. Tealus host で tealus-mcp HTTP server を起動

Tealus 本体と同マシンで tealus-mcp を **HTTP mode** で立ち上げる:

```bash
cd /path/to/tealus-mcp     # repo を clone してから
npm install

# .env を作成 (.env.example をコピー)
cp .env.example .env
# .env を編集して以下を埋める:
#   TEALUS_USER_ID=<bot user id>
#   TEALUS_PASSWORD=<bot password>
#   JWT_SECRET=<Tealus 本体と同値>
#   MCP_HTTP_PORT=3200

# HTTP mode で起動
node src/index.js --transport=http
```

期待出力:

```
[tealus-mcp] HTTP transport listening on :3200
[tealus-mcp] POST /mcp (JWT required), GET /health (no auth)
```

production 運用では systemd / docker compose / pm2 等で daemonize 推奨。

### 5A-2. Tealus 本体側で `/mcp` proxy が動いているか確認

Tealus 本体 server (port 3000) は `/mcp/*` を内部 port 3200 に転送する proxy を持つ ([#264](https://github.com/gamasenninn/tealus/issues/264))。reachability check:

```bash
curl http://<tealus-host>:3000/mcp/health
# 期待: {"status":"ok","transport":"http","server":"tealus-mcp"}
```

### 5A-3. JWT を発行 (Claude Code config 用)

Tealus 本体と同じ `JWT_SECRET` を使って、長寿命 JWT を発行 (例: 30 日 expiry):

```bash
cd /path/to/tealus-mcp
node -e "require('dotenv').config(); console.log(require('jsonwebtoken').sign({userId:'claude-code-mcp'}, process.env.JWT_SECRET, {expiresIn:'30d'}))"
```

出力された JWT (eyJ... の長い文字列) をコピー。

### 5A-4. `~/.claude.json` に url-based entry を追加

ステップ 2A の stdio entry **に加えて**、HTTP 用 entry を並列追加 (project 単位の `mcpServers` block):

```json
{
  "projects": {
    "C:/path/to/your/project": {
      "mcpServers": {
        "tealus": {
          "type": "stdio",
          "command": "npx",
          "args": ["-y", "github:gamasenninn/tealus-mcp#v0.22.0"],
          "env": { "TEALUS_API_URL": "...", "TEALUS_USER_ID": "...", "TEALUS_PASSWORD": "..." }
        },
        "tealus-http": {
          "type": "http",
          "url": "https://<your-tealus-host>/mcp",
          "headers": {
            "Authorization": "Bearer <ステップ 5A-3 で発行した JWT>"
          }
        }
      }
    }
  }
}
```

> 💡 既存 stdio entry を残したまま並列追加すれば、両 transport を比較しながら dogfood 可能。HTTP path に切り替え完了したら stdio entry を削除する流れ。

### 5A-5. Claude Code を再起動して動作確認

```bash
claude  # 既存 session を Ctrl+C → 再起動
```

session 内で:

```
/mcp
```

server 一覧に **`tealus-http · ✔ connected · 18 tools`** と表示されれば成功 (**数は tealus-mcp の版で変わる**。18 は v0.14.8 時点)。実呼び出し:

```
@tealus-http list_rooms を使って参加 room を一覧して
```

stdio (`@tealus list_rooms`) と同じ結果が返れば transport 透明性が確認できる (Phase 1 alpha 動作確認の頂点)。

### 5A 注意事項

- **scope**: Phase 1 alpha は HTTP request/response (tools 呼び出し) のみ。Tealus → Claude Code への mention 通知 (cc-tealus bridge wake-up) は **stdio + file beacon 経路に依存** (Part 2 参照)。Phase 2 で SSE event broker (server-push wake-up) が乗るまで、**HTTP + cc-tealus 併用構成** が当面の現実解。
- **stdio との関係**: stdio は v0.12.0+ でも維持、既存採用者環境は無変更で動く。HTTP は **opt-in** (`--transport=http` flag、JWT_SECRET 設定)。
- **公開**: tealus host を public expose する場合は HTTPS / reverse proxy (nginx 等) で TLS 終端必須。`<JWT>` は適切な expiry で運用、漏洩時は `JWT_SECRET` rotate で全 token 失効。
- **詳細**: [tealus-mcp README v0.12.x](https://github.com/gamasenninn/tealus-mcp#http-transport-リモート利用-v0120) 参照。

## 提供される MCP tool (22 個 + 設定したときだけ出る send_file)

[tealus-mcp v0.21.0 時点](https://github.com/gamasenninn/tealus-mcp)。★ タスクの道具 3 つは v0.19.0 から。班の `.mcp.json` が古い版に固定されていると出ない (改善ループ 139 で 19 個の班を見つけた)。**ツール数は版で変わる**ので、`/mcp` の表示と食い違うときは自分の tealus-mcp の版を確認すること:

| Tool | 用途 |
|---|---|
| `send_message` | ルームにテキストメッセージ送信 |
| `send_image` | ルームに画像送信 (base64) |
| `generate_and_send_image` | 画像を生成して送信 |
| `send_text_as_file` | 長文をファイルとして送信 |
| `send_file` | 手元のファイルをパス指定でそのまま添付 (v0.18.0〜)。★ `TEALUS_FILE_ROOT` を設定したときだけ出る。そのフォルダの中だけ・「.」で始まるもの・鍵らしい名前は断る。誰でも話しかけられる AI (agent-server) には設定しない |
| `send_form` | 選択式フォームを送信 |
| `get_messages` | ルームのメッセージ履歴取得。voice transcription は default で `formatted_text` のみ inline (`include_raw=true` / `include_transcription=false` で verbosity 制御、v0.7.0〜) |
| `get_message_media` | メッセージのメディア取得 (画像は AI 直接視認可、音声は文字起こし優先) |
| `get_message_edit_history` | メッセージの編集履歴を取得。`text_content` = 本文そのもの (部分置換の元はこちら)、`current_content` = 今の全文 (音声・動画は最新の文字起こし) |
| `edit_message` | 既存メッセージの本文を直す (v0.15.0〜、[#394](https://github.com/gamasenninn/tealus/issues/394)) |
| `transcribe_media` | 音声メッセージと動画の文字起こし (添付の音声ファイルは不可。`force_retranscribe` で cache を無視) |
| `read_document` | 添付ドキュメントの読み取り |
| `search_messages` | キーワード / タグ / 期間 / 発言者でメッセージ全文検索 |
| `list_tags` | ルームのタグ一覧 |
| `mark_tag_done` | メッセージのタグ完了状態 (is_done) 更新 |
| `create_room` | 新しいグループルーム作成 (bot は admin で自動追加) |
| `delete_room` | グループルーム削除 (creator + solo member のみ) |
| `list_rooms` | 参加中ルーム一覧 |
| `join_room` | ルームに参加 |
| `mark_read` | 既読化 (本体 11-29 以降: 部屋ごとに、渡した中でいちばん新しい投稿まで進める。`count` は実際に効いた件数) |
| `list_tasks` | 頼んだ人のタスク一覧 (docs/16)。区分に保留 (`held`) もある |
| `add_task` | タスクを足す (部屋・元の投稿・期限。保留には入れられない) |
| `update_task` | タスクを直す (済み・保留の出し入れは人だけ)。`task_id` は ID でも画面の番号 (12 など) でもよい。部屋を外すときは `room_id: ""` (本体 11-29 以降・v0.21.0 の説明に書いてある) |

詳細は [tealus-mcp README](https://github.com/gamasenninn/tealus-mcp#readme) 参照。

---

# Part 2: Inbound — cc-tealus bridge で Tealus から Claude Code へ wake-up できるように

このパートは [#213](https://github.com/gamasenninn/tealus/issues/213) Phase A の実装。「Tealus 上で `@cc-{project}` mention されると、Claude Code session が wake up する」仕組み (★ 届くまでの秒数は測っていない。2026-11-30 に「ミリ秒単位」の言い方を外した)。

## ステップ 1B. agent-server を最新に上げる (~1 分)

cc-queue 機能は **Tealus v0.2.x の agent-server 以降**で利用可能。

```bash
cd ~/tealus
git pull origin main
cd agent-server && npm install
```

すでに最新を pull していれば skip。

agent-server を再起動:

```bash
cd agent-server
npm start
```

起動ログに以下が出ていれば OK (`#213` related の error が無いこと):

```
Agent Server started on port 4000
[Bot Login] Logged in as AI_AGENT
```

> ★ **ゲスト (`users.role = 'guest'`) の投稿は配送しません** (#491)。cc の先は社内の作業用セッションで、ゲストの原則「招かれた部屋の外には触れない」(#282) の外側にあたるためです。断った便は agent-server のログに `ゲストの便のため配送していません` と残ります。
> 届く便の `sender` には送り主の権限 (`role`: admin / user / guest) が載ります (本体が webhook を送る入口で付ける)。

### ステップ 1.5B: 自己ループ防止の env 設定 (任意、defense in depth)

> 💡 **#215 (2026-05-02) 以降**、cc-tealus は `@cc-{project}` を **メッセージの先頭** にある場合のみ match する仕様になりました。AI reply は本文中で mention を引用しても、先頭ではないため自然に skip されます。**この env 設定は基本不要**です。
>
> ただし「文中 mention まで含めて strict に防御したい」場合の defense in depth として、以下の env 設定が利用可能です。

`agent-server/.env` に **`CC_SKIP_SENDER_IDS`** (CSV) を設定すると、指定した sender bot user の UUID からの mention は先頭マッチング判定の前に skip されます。

#### 1.5B-1. Claude Code session の bot user UUID を確認

Part 1 で outbound 確認した時の `mcp__tealus__send_message` レスポンスから `sender_id` を取得:

```json
{
  "message": {
    "id": "...",
    "sender_id": "b3e292d6-1953-4389-9fba-7e56421a2aef",
    ...
  }
}
```

この `sender_id` の UUID をメモします。

#### 1.5B-2. agent-server/.env に追記

`agent-server/.env` の末尾に:

```bash
# cc-queue (Claude Code routing、#213 Phase A) — self-loop prevention
CC_SKIP_SENDER_IDS=b3e292d6-1953-4389-9fba-7e56421a2aef
```

複数 cc bot がある場合は CSV で:

```bash
CC_SKIP_SENDER_IDS=uuid-1,uuid-2,uuid-3
```

#### 1.5B-3. agent-server を再起動

env は process 起動時に読み込まれるため、再起動が必要:

```
Ctrl+C   ← 停止
npm start   ← 再起動
```

#### 1.5B-4. 動作確認

設定が効いているか確認するには:

1. Tealus に `@cc-{project} test` 投稿 (Claude Code session が wake up する想定)
2. session から reply を投稿 (本文に `@cc-{project}` を含めて test)
3. `tail ~/.tealus/cc-queue/{project}.jsonl` で確認 → **自分の reply が含まれていなければ skip 成功** ✅

---

## ステップ 2B. プロジェクト側に cc-tealus 設定を作る (~2 分)

Claude Code を使いたいプロジェクトのルートで:

```bash
cd ~/your-project
cp .claude/cc-tealus.json.example .claude/cc-tealus.json
```

> 💡 `.claude/cc-tealus.json.example` がプロジェクトに無い場合は手動作成。Tealus 本体 repo にあるサンプルをコピーしてください。

`.claude/cc-tealus.json` を編集:

```json
{
  "project_name": "tealus",
  "auto_level": "L2",
  "queue_path": "~/.tealus/cc-queue/tealus.jsonl",
  "catch_up_policy": "ask"
}
```

各フィールドの意味:

| field | 役割 | 値の選び方 |
|---|---|---|
| **project_name** | file beacon の suffix (`{project}.jsonl`) | プロジェクト識別子。**英小文字 / 数字 / ハイフン**のみ。例: `"tealus"`、`"life-line"` |
| **auto_level** | 応答の自動化度合い | **`"L2"` 推奨** (suggest reply、user が承認/編集)。`"L1"` = 通知のみ、`"L3"` = 自動 reply (信頼できる FAQ 等のみ) |
| **queue_path** | file beacon の path | default は `~/.tealus/cc-queue/{project_name}.jsonl`。明示しても OK |
| **catch_up_policy** | session 起動時の未処理メッセージ扱い | **`"ask"` 推奨** (interactive 提示)。`"all"` / `"skip"` / `"recent:4h"` 等も指定可 |

> ⚠️ `.claude/cc-tealus.json` は **gitignore 推奨**。プロジェクトごとに user が個別に作る (Tealus 本体 repo の `.gitignore` には追加済)。

---

## ステップ 3B. Tealus に Bot をルームに参加させる (~1 分)

やりとりするルームに、**2 つのアカウント**が要ります。

| アカウント | 何のために | 居ないと |
|---|---|---|
| **その班の bot** (ステップ 1A) | 班が返事を投稿する | 返事が 403 で断られる |
| **agent-server の Bot** (アシスタント) | 「cc-x に届きました」の受付表示・アシスタントの返事 | 受付表示が出ない。★ **`@cc-x` の配達そのものは届く** (配達はルームの在室を見る前に走る、`agent-server/src/webhook/handler.mts`) |

★ **班の bot をルームに入れるのは人の仕事**です。bot は人を招待できず (★ 例外は「社外の窓口」の口座が自分の作った部屋に社員を足すときだけ、docs/02 `is_external_contact`)、`join_room` はルーム ID が要りますが、
`list_rooms` には**自分が入っていないルームは出ません**。管理者がメンバー一覧から追加するか、ルーム ID を班に渡してください。

agent-server の Bot の詳細は [`docs/setup-ai-agent.md`](./setup-ai-agent.md) ステップ 6 参照。

> 💡 Part 1 の tealus-mcp で `mcp__tealus__join_room` を Claude Code から実行することでも参加可能 (ルーム ID が分かっている場合)。

---

## ステップ 3.5B. listen-tealus skill ファイルを配置 (~1 分)

`/listen-tealus` を実行できるようにするには、skill 定義を Claude Code が読める場所に置く必要があります。

> 💡 **これは「インストール」ではなくただの**ファイルコピーです。Claude Code の skill は `npm install` 等のパッケージ管理ではなく、特定の場所にあるファイルを起動時に scan する仕組み。

★ **skill は `<name>/SKILL.md` というディレクトリ形式で置きます。** flat な `<name>.md` は**読み込まれません** (置いても `/listen-tealus` が出てこない)。

Claude Code は以下 2 つの場所を skill として scan:

| 場所 | scope |
|---|---|
| `~/.claude/skills/<name>/SKILL.md` | **ユーザー単位** (どのプロジェクトでも有効、推奨) |
| `<project>/.claude/skills/<name>/SKILL.md` | **プロジェクト単位** (そのディレクトリで `claude` 起動時のみ有効) |

### 案 A: ユーザー単位で配置 (推奨)

```bash
mkdir -p ~/.claude/skills/
cp -r ~/tealus/.claude/skills/listen-tealus ~/.claude/skills/
```

これで全プロジェクトの Claude Code session で `/listen-tealus` が使えるようになります。

### 案 B: プロジェクト単位で配置

特定プロジェクトでのみ使いたい場合:

```bash
mkdir -p ~/your-project/.claude/skills/
cp -r ~/tealus/.claude/skills/listen-tealus ~/your-project/.claude/skills/
```

### 案 C: repo を clone していない場合 (別マシンなど)

Tealus repo を持っていないマシンでは、skill 定義を GitHub から直接取ってきます:

```bash
mkdir -p ~/.claude/skills/listen-tealus
curl -sL https://raw.githubusercontent.com/gamasenninn/tealus/main/.claude/skills/listen-tealus/SKILL.md   -o ~/.claude/skills/listen-tealus/SKILL.md
```

> 💡 **Tealus repo 自身**で使う場合は `.claude/skills/listen-tealus/SKILL.md` が既に commit 済 = **この step は skip**。`cd ~/tealus && claude` で起動するだけで `/listen-tealus` が使える状態です。

### 動作確認

```bash
cd ~/your-project   # or ~/tealus
claude
```

session 内で:

```
利用可能な skill 一覧
```

返ってきた一覧に `listen-tealus` があれば配置成功 ✅。

---

## ステップ 4B. Claude Code session を起動 + listen-tealus skill 実行 (~1 分)

```bash
cd ~/your-project
claude
```

session 内で以下のように頼む:

```
/listen-tealus
```

または skill を invoke しなくても:

```
listen-tealus skill を実行して、Tealus からの mention を待機して
```

私 (Claude) が:

1. `.claude/cc-tealus.json` を読む
2. catch-up 確認 (未処理あれば policy に従い対応)
3. `tail --pid=$$ -n 0 -F ~/.tealus/cc-queue/tealus.jsonl` を Monitor で arm (★ Monitor は最長 30 分で切れるので、切れたら張り直す。`--pid=$$` は Windows で切れた後に tail が残るのを防ぐ)
4. 「🟢 Tealus listening (project: tealus, auto_level: L2)」と報告

これで session は **新着 mention で起こされる状態**に入ります。user は別の作業をしててもいいし、session を雑談に使ってもいい。

---

## ステップ 5B. 動作確認 — inbound (~1 分)

別の Tealus ユーザーから (or 自分の別 user で) どこかのルーム (Bot が参加してる room) で投稿:

```
@cc-tealus これ進捗教えて
```

> ⚠️ **重要**: `@cc-{project}` は **メッセージの先頭** に書いてください (#215 以降の仕様)。例えば `これ見て @cc-tealus` のような文中 mention は **無効** です (改行直後の `@cc-{project}` は OK、行頭扱い)。

Claude Code session に通知が出れば成功 ✅ (届くまでの秒数は測っていません。1 分たっても出なければトラブルシュートへ):

```
📨 新着 from 田中太郎 (room: 開発)
   "@cc-tealus これ進捗教えて"

[reply 案]
   v0.2.1 release 完了、#212 monitoring 中、#213 Phase A 実装中...

[OK] [編集] [スキップ]
```

session が L2 で reply 案を作り、`OK` で送信されるとき、内部的には Part 1 で setup した `mcp__tealus__send_message` が使われます。**Outbound と Inbound が 1 cycle で繋がる瞬間** です。

---

## 受け取り方は 4 通り (#484・docs/12)

agent-server が書くのは `~/.tealus/cc-queue/{project}.jsonl` の 1 行だけで、**誰が・どうやって受け手を起こすか**は受け手側で選びます。

| | 受け取り方 | 起こす者 | 向いている場面 |
|---|---|---|---|
| A | `listen-tealus` (file mode) | session 自身の Monitor (`tail -F`) | 同じマシン。PaneDeck を使わない |
| B | `listen-tealus` (http mode) | session 自身の Monitor (接続コマンド) | 別マシン ([`setup-cc-remote.md`](setup-cc-remote.md)) |
| **C** | **PaneDeck のペイン** + `handle-tealus` | **PaneDeck のトリガー** | PaneDeck でペインを並べて動かしている |
| **D** | **herdr の中の Claude** + `handle-tealus` | **配達役** (`courier/`、[docs/12](12_配達役設計.md)) | 本体と同じ機械で、画面を開かずに班を動かしたい (2026-11-19〜 LP班・オントロジー本班) |

★★ **どれを選ぶか (2026-12-04)**
- 本体と**同じ機械**で班を動かす → **D (配達役) が標準**。本体の運用者のところでは全班がこれで動いています。PaneDeck を使っているなら C
- **別の機械**の Claude Code → **B** ([`setup-cc-remote.md`](setup-cc-remote.md))
- A は 1 つの session を試しに動かすときだけ (30 分で切れる、下を参照)
- Syncthing で受け箱を写す手順 ([`setup-cross-machine-syncthing.md`](setup-cross-machine-syncthing.md)) は B ができる前の繋ぎです。新しく入れるなら B を使ってください

★ **A/B の弱さは「起こす仕組みが session の寿命に預けられている」こと**です。Monitor は最長 30 分で黙って切れ、張り直しを忘れると受け手が黙って耳を失います (2026-09-20 に 7 時間、誰も待っていなかった)。C は起こす仕組みを、ペインと同じだけ生きている PaneDeck の 1 か所に移します。**落ちるときはツールバーに理由が出る** (黙らない)。

★★ **1 つの queue を起こす者は 1 人だけ。** 同じ queue を A と C の両方で受けると、watermark (どこまで処理したか) が 1 つしかないので、片方が進めた位置をもう片方が「処理済み」として飛ばします (2026-10-04 に実際に起きた)。**班ごとにどちらか 1 つ**に決めてください。班どうしで混ざっているのは構いません。

### 受け取り方 C: PaneDeck のペインで受ける

**1. PaneDeck の `settings.json` にトリガーを足す** ([PaneDeck README の triggers](https://github.com/gamasenninn/panedeck#telling-a-pane-that-a-file-grew-triggers))

```json
"triggers": [{
  "watch": "C:/Users/me/.tealus/cc-queue/tealus-apps.jsonl",
  "pane":  { "title": "tealus-apps" },
  "send":  "Tealus に新着 {count} 件（最新 id={id}）。handle-tealus で queue を読んで対応して。"
}]
```

- `pane.title` はペインの題 (ダブルクリックで変えられる)。**同じ題のペインが 2 つあると送らずにツールバーで知らせます**
- ★★ **`send` に本文 (`{content}` など) を入れないこと。** PaneDeck が送る文は、受け手には **user が打ったもの**として入ります。本文を差し込むと、`@cc-x` を書ける人なら誰でも user として指示できることになります。**ID だけを送り、本文は受け手が MCP で取りに行きます** — そうすれば本文は「道具が返したデータ」として届きます
- 作業中のペインには送らず、手が空いたときに **まとめて 1 通**で送ります (中断しない代わりに遅れる)
- PaneDeck を閉じていた間の行も、次に開いたときに届きます (どこまで送ったかを保存している)

**2. ペインの中では `handle-tealus` を使い、Monitor は張らない**

`handle-tealus` は `listen-tealus` から「待つ」半分を抜いた skill です。**扱う手順 (catch-up / 1 件ごとの振る舞い / watermark) は `listen-tealus` の該当の節を読みに行く**ので、手順の本体は 1 か所にしかありません。

★ **ペインの中で `listen-tealus` を実行しないこと** (Monitor を張ってしまい、上の「起こす者は 1 人」が崩れる)。張ってしまったら `TaskStop` で止めます。

**3. 別マシンの班は、接続コマンドを PaneDeck の service で常駐させる**

http mode の接続コマンドは、受け取った便を `~/.claude/.cc-stream-{project}.ndjson` に追記しています。これを PaneDeck の [`services`](https://github.com/gamasenninn/panedeck#keeping-a-command-running-services) で動かし、トリガーにそのファイルを見させれば、**同じマシンの班と同じ形**になります (30 分の期限が消え、接続の異常は Claude を起こさずに PaneDeck のログに出る)。

接続コマンドはスクリプト `.claude/skills/listen-tealus/cc-stream.sh` にもなっています (設定値を引数で受ける):

```json
"services": [{
  "name": "tealus-feed",
  "command": "env CC_STREAM_GIVE_UP=3 sh ~/.claude/skills/listen-tealus/cc-stream.sh tealus-apps https://tealus.example.com https://tealus.example.com/agent-api/cc-queue ~/.tealus/cc-auth.json",
  "restart": "always"
}],
"triggers": [{
  "watch": "~/.claude/.cc-stream-tealus-apps.ndjson",
  "pane":  { "title": "tealus-apps" },
  "send":  "Tealus に新着 {count} 件（最新 id={id}）。handle-tealus で queue を読んで対応して。"
}]
```

★ **この service を動かしている project では、同じマシンで `listen-tealus` (Monitor) を張らないこと** (2026-11-14 改善ループ 52・53)。接続コマンドは「持ち主の札」(`~/.claude/.cc-stream-{project}.owner`) を書き、後から張った方が勝つ作りなので、張ると service のループが「新しい待ち受けに替わった」と 1 行出して終わり、PaneDeck が上げ直すと今度は Monitor 側が終わる (止め合う)。札は、Monitor の期限 (30 分) で張り直すたびに古いループが残って増える穴 (別マシンで 22 本) をふさぐためのもの

★ `~` が展開されるかは PaneDeck の設定の読み方によるので、動かないときは絶対パスで書いてください。

★ **`CC_STREAM_GIVE_UP=3` を付ける。** 接続コマンドは既定では永久に粘ります (Claude Code の Monitor には起こし直す者がいないため)。PaneDeck の service の中で粘ると「つながっていないのにプロセスは生きている」になり、静かな日と見分けが付きません。付けると、想定外の切断が続けて 3 回で終わり、PaneDeck が待ち時間を延ばしながら起こし直して、**ツールバーに再起動の回数が出ます** (PaneDeck 班の依頼と実測、2026-10-05)。

★ 接続コマンドの出力をペインへ直接流さず、**必ずファイルを挟む**こと。受け取った直後に PaneDeck が落ちても、行がファイルに残るためです。

★ この形 (別マシン × PaneDeck) は、まだ試験していません (#484 のチェックリスト)。

### 受け取り方 D: herdr の中の Claude に配達役が届ける

設計と「作らないもの」は [docs/12](12_配達役設計.md)。ここは**班を 1 つ足す手順**だけ (2026-11-19 にオントロジー本班を足したときの手順をそのまま書いた。改善ループ 95)。

1. **班の bot と部屋** — 上の「新しい班の立ち上げ」の 1〜3 と同じ。パスワードは作ってすぐ班のフォルダの `.mcp.json` にだけ書く
2. **班のフォルダ**
   - git が無ければ `git init` して今の中身を 1 回記録する (配達役で動く Claude はファイルを書き換えうる。戻し先を先に作る)。
     `.gitignore` に `.mcp.json`・`.env`・`.claude/settings.local.json` を入れる
   - `.mcp.json` に tealus-mcp (★ 版を `#vX.Y.Z` で固定)。パス指定の添付 (`send_file`、v0.18.0〜) を使わせるなら `TEALUS_FILE_ROOT` にそのフォルダ
   - `.claude/cc-tealus.json` (project_name・auto_level)。`.claude/settings.local.json` に `enabledMcpjsonServers: ["tealus"]` と前もって許す道具
   - ★ **前もって許す道具を広げる (Edit・Write・Bash など) のは、その機械の利用者が自分で書く。** 別の Claude に広い権限を渡す操作は、AI が書こうとすると安全確認で止められる (2026-11-19)
3. **herdr に workspace と Claude** — `herdr workspace create --cwd <フォルダ> --label <班> --no-focus` → `herdr agent start <班> --kind claude --pane <ペイン> [-- --resume <会話の id>]`
   - ★ **初めて開くフォルダは「このフォルダを信頼しますか」で止まる。** これは承認なので、利用者が `herdr` を開いて答える (AI は答えない)
   - ★ Git Bash から `herdr agent prompt <班> "/exit"` を打つと、`/exit` がパスと見なされて `C:/Program Files/Git/exit` に化ける。`MSYS_NO_PATHCONV=1` を付ける
4. **配達役に登録** — `~/.tealus/courier/bridges.json` に `{ "project", "adapter": "herdr", "agent", "enabled": true, "dry_run": false }`。
   まず `dry_run` を省いて (= 空回し) 様子を見てもよい。配達役を起こし直すと読み込む (★ 止めるのは配達役の番号だけ。`lock-*.json` に pid がある)
   - ★ **最初の起動**: `cd courier && npm install && npm start`。Windows ならログオン時の自動起動 `courier/scripts/start.ps1` が同じことをする (Linux・Mac は systemd / launchd などで `npm start` を起こす)
   - 読む環境変数 (どれも任意。`.env` は読まないので起動する側で渡す): `COURIER_DIR` (既定 `~/.tealus/courier`) / `CC_QUEUE_DIR` (既定 `~/.tealus/cc-queue`、本体の `CC_QUEUE_DIR` と同じ場所にする) / `COURIER_DRY_RUN=1` (全部空回し) / `HERDR_BIN` (既定 `herdr`)
5. **起動時に戻す** — `~/.tealus/herdr-agents.json` に `{ "agent", "label", "cwd", "resume" }`。ログオン時の自動起動 (`courier/scripts/start.ps1`) が、
   居ない Claude を同じ会話の続きで起こし直す (herdr はサーバを起こし直すと workspace は戻すが Claude は戻さない)
6. **試しの便** — 班の部屋で `@cc-<班>` を 1 通。`~/.tealus/courier/events-YYYYMMDD.jsonl` に `delivered`、部屋に班の返事が来れば終わり。
   管理画面「AIの班」に班が並ぶ

★ 様子を見るときは `herdr agent list` / `herdr agent read <班>` (つながずに読む)。`herdr` で画面につないだら **Ctrl+C を押さない** (中の Claude が止まって消える)。閉じるのは窓の × でよい

### 「届けた」と「処理した」は別

PaneDeck が知れるのは「ペインに送った」までです。**処理したかどうかは、受け手が watermark を進めたかで決まります** (A/B と同じ)。返すつもりで失敗した便は watermark を進めないので、次に起こされたときに残っています。

---

## 返し方の決まり (どの受け取り方でも同じ)

同報への返し方・mention の書き方・`@cc-` を付けるかどうかの決まりは、**tealus MCP の案内文 (instructions) にあります** (tealus-mcp v0.16.0 以降)。MCP の案内文は、つないだ session が最初に必ず読むものなので、**受け取り方にもエージェントの種類にも依らずに届きます**。

- 本文: [tealus-mcp `src/instructions.js`](https://github.com/gamasenninn/tealus-mcp/blob/main/src/instructions.js) — ★ **決まりの真実はここ 1 か所**。ほかの場所 (この文書・skill) は要約を持たず、ここを指すだけにします (2 か所に置くと片方だけ直して食い違う)
- 以前は `listen-tealus` の skill の中にだけあり、skill を使わない受け手 (C のペインや、別のエージェント) には届かない形でした (#484)
- ★ v0.15.0 以前の tealus-mcp には案内文がありません。古い版を pin している環境は、pin を上げて **Claude Code をフル再起動**してください (in-app reload では stdio の子プロセスが残る)


---

# Part 3: 統合動作確認 — 1 cycle 全部回す

両方向が動いている状態で、以下を試して 1 cycle 完走できれば setup 完了:

1. **Tealus 上で Bot 参加ルームに投稿**: `@cc-tealus 今日のテスト案件、AI 班連絡で軽く議論しといて`
2. **Claude Code session が wake up**
3. **session が文脈を理解** (現在の git 状態 / 開いた issue 等を踏まえて reply 案生成)
4. **L2 で user 確認** → OK
5. **session が `mcp__tealus__send_message` で AI 班連絡ルームに自動投稿**
6. Tealus 上で AI 班連絡に「[本体班] @ドキュメント班 ...」のような broadcast が現れる
7. session が必要に応じて `mcp__tealus__create_room` で新ルーム編成、`mcp__tealus__mark_tag_done` で TODO 完了マーク等を能動的に実行

これで **「Claude Code が Tealus 上の能動的なメンバー」** として動く状態が確立します。

# 新しい班の立ち上げと片づけ

2026-11-02 に新しい班 (EC班) を立ち上げたとき、手順に無い所で 2 回詰まった (同じ名前のルームが 2 つできた・
作った人がいなくなったルームを誰も消せなかった #643)。立ち上げと片づけを 1 か所にまとめる (改善ループ 39)。

**立ち上げ**

1. **班の bot を作る** — 管理画面で「AIエージェント」の印を入れて作る (ステップ 1A の ★)
2. **ルームを作る前に、同じ名前のルームが無いか人に聞く** — ★ bot の `list_rooms` は自分が入っているルームしか返さない。
   人が先に作ったルームは bot からは見えない (「無いから作る」が最善手に見えてしまう)。管理者が作るか、作ったルームの ID を班に渡す
3. **班の bot と agent-server の Bot をルームに入れる** — 班の bot は人が入れる (ステップ 3B)
4. **班のディレクトリに受け取りの設定を置く** — `.claude/cc-tealus.json` (ステップ 2B)。MCP の登録はステップ 2A
5. **最初の 1 通は `@cc-{project}` を手で打つ** — 投稿欄の `@` 候補に `cc-{project}` が出るのは、受け取り口
   (`~/.tealus/cc-queue/{project}.jsonl`) が一度できたあと。候補に無いのは設定漏れではない

**片づけ** (班をやめるとき)

1. ★ **ルームを消すなら最初に** — 消せるのは作った人だけで、作った人が 1 人だけ残っているときだけ (#643)。
   他のメンバーを退会させてから、作った人が消す。作った人が班の bot なら、2 の前にやる (無効にした後は消せない)
2. 班の bot を管理画面で無効にする
3. ★ **受け取り口を退避する** — `~/.tealus/cc-queue/{project}.jsonl` と `.last_processed-{project}` を別の場所へ。
   ★ 残すと、`@` 候補に `cc-{project}` が出続け、投げても「届きました」と表示される (受け取る人はもういない)。
   候補はアカウントの有効・無効ではなく、受け取り口のファイル名から作っている (`agent-server/src/routes/agent.mts`)

# トラブルシュート

## Outbound 系 (tealus-mcp)

### Q. `@tealus list_rooms` で「tool が見つからない」と言われる

→ MCP server の登録ミス。確認順:

1. `~/.claude.json` (or 設定ファイル) の JSON が valid か (構文エラーで全 MCP が読まれない可能性)
2. `mcpServers.tealus.command` が `npx`、`args` が `["-y", "github:gamasenninn/tealus-mcp#vX.Y.Z"]` か (★ 版を付ける。付けないと npx の手元の写し次第で版が決まる)
3. Claude Code を再起動したか (設定変更は再起動必須)
4. `npx clear-npx-cache` 後に再起動 (古い tealus-mcp が cache されてる可能性)

### Q. `Bot login failed` のエラー

→ `TEALUS_USER_ID` / `TEALUS_PASSWORD` が間違っているか、Tealus server が起動してない。確認:

```bash
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"login_id":"AI_AGENT","password":"your-bot-password"}'
```

`token` が返れば credentials OK、404 / 401 なら password 確認。`Connection refused` なら Tealus server が起動してない。

### Q. v0.7.0 の新 flag (`include_raw` / `include_transcription`) が使えない

→ npx の cache が古い v0.6.0 を使っている可能性。`npx clear-npx-cache` 後に Claude Code 再起動。

## Inbound 系 (cc-tealus bridge)

### Q. `/listen-tealus` skill が見つからない / 認識されない

→ skill 定義が Claude Code の scan 対象パスに置かれていない。確認:

```bash
# ユーザー単位 (推奨)
ls ~/.claude/skills/listen-tealus/SKILL.md

# プロジェクト単位
ls .claude/skills/listen-tealus/SKILL.md
```

★ **`~/.claude/skills/listen-tealus.md` のような flat なファイルは読み込まれません。** ディレクトリ形式 (`listen-tealus/SKILL.md`) である必要があります。

どちらも無ければステップ 3.5B を実施。配置後は **Claude Code を再起動**して下さい (起動時に scan するため)。

### Q. 自分の reply で自分が再 wake する (無限ループ前段)

→ #215 以降は **メッセージ先頭マッチング**で自然 skip されるはず。それでも起きる場合は **`CC_SKIP_SENDER_IDS` env 未設定**が原因。ステップ 1.5B を実施してください。

確認方法:

```bash
tail -n 5 ~/.tealus/cc-queue/{project}.jsonl
```

自分の bot UUID (sender_id) が末尾に append されてたら fix 必要。env 設定 + agent-server 再起動後、同じ操作で **自分の reply が file に append されない**ことを確認。

### Q. mention 投稿しても session が反応しない

確認順:

1. **agent-server のログ (`CC_INTAKE=server` なら本体のログ) に `[cc-queue] Routed @cc-...` が出ているか**
   - YES → file beacon は書けてる、問題は Claude Code 側
   - NO → agent-server が webhook を受信していないか、project 名が typo
2. **`~/.tealus/cc-queue/{project}.jsonl` に行が追加されているか**
   - `tail -n 5 ~/.tealus/cc-queue/tealus.jsonl`
3. **Monitor が armed か**: Claude Code session で TaskList を実行
4. **agent-server bot が当該ルームに参加しているか**: 参加してないと webhook が agent-server に届かない (ステップ 3B 参照)

### Q. 過去のメッセージが大量に再生される

`.last_processed-{project_name}` watermark file を `~/.tealus/cc-queue/` 以下に置いて msg.id を書き込んでください。session が catch-up 時に参照します。

または `catch_up_policy` を `"skip"` に変更で startup 時に全 skip。

### Q. project_name の規約は?

- 英小文字 / 数字 / ハイフン: `tealus`、`life-line`、`my-prototype-2`
- NG: 大文字、`_` (underscore)、空白、日本語

### Q. 別 PC で動かしている場合は?

**[#214](https://github.com/gamasenninn/tealus/issues/214) で対応済み。** file beacon の代わりに HTTP で起床通知を受け取れます (共有ストレージの mount は不要になりました)。

`~/.tealus/cc-queue/` は受け付けるプロセス (agent-server、`CC_INTAKE=server` なら本体) のあるマシンにしか無いので、別 PC では `.claude/cc-tealus.json` に `queue_path` ではなく `stream_url` を書きます:

```json
{
  "project_name": "tealus",
  "auto_level": "L2",
  "stream_url": "https://tealus.example.com/agent-api/cc-queue",
  "auth_file": "~/.tealus/cc-auth.json"
}
```

**手順の全体は [`setup-cc-remote.md`](setup-cc-remote.md) にあります。** そのドキュメントは Claude Code 自身が読んで実行できる形で書いてあるので、別 PC では repo を clone せず、CC に URL を 1 本渡すだけで済みます:

```
https://raw.githubusercontent.com/gamasenninn/tealus/main/docs/setup-cc-remote.md を読んでセットアップして
```

> 💡 **なぜ別 PC で動かすのか**: 利便性ではなく**隔離**です。同一ホストだと、`@cc-*` に反応する AI が本番 DB・メディア・`server/.env` の秘密鍵に原理的に手が届きます。別マシンなら届くのは HTTP API 越しの権限だけになります。

### Q. `@cc-tealus` 以外の自然な mention 名で呼びたい (例: `@Claude`)

[#263](https://github.com/gamasenninn/tealus/issues/263) で追加した **alias 機能** を使う。`agent-server/config/cc-aliases.json` (`CC_INTAKE=server` なら `server/config/cc-aliases.json`) に entry を追加:

```json
{
  "aliases": [
    { "mention": "AI", "project": "tealus" },
    { "mention": "Helper", "project": "proj1" }
  ]
}
```

各 entry:
- `mention`: chat で使う display name (例: "AI")。★ **投稿の名義 (Claude Code の表示名) と同じ語は避ける** —— `@Claude` が「Claude 名義の班」宛てなのか別名の宛て先なのか、読む人に分からない (本番の `@Claude` は 2026-11-01 に外した)。case-insensitive、word boundary で誤 match 回避
- `project`: 書込先 cc-queue project (= jsonl ファイル名)

**特徴**:
- code 変更不要、config file 編集だけで alias 追加可能
- agent-server 再起動で反映 (★ 読み直す口は無い。2026-11-02 確認)
- 行頭 only、`@cc-{project}` と同 stance (#215 自己ループ防止と整合)
- bot user (`is_bot=true`) を Tealus 側に作成して mention picker に表示させる必要あり (alias は単に dispatcher の routing rule、bot user 自体は別途登録)

---

# 関連

## 設計 / 実装

- 設計議論 / Phase A 仕様: [#213](https://github.com/gamasenninn/tealus/issues/213)
- 先頭マッチング (#215) self-loop 防止: [#215](https://github.com/gamasenninn/tealus/issues/215)
- transcription verbosity 制御 (v0.7.0): [#219](https://github.com/gamasenninn/tealus/issues/219) / [tealus-mcp #1](https://github.com/gamasenninn/tealus-mcp/issues/1)
- Phase B 展望 (multi-session lock / network-aware 等): [#214](https://github.com/gamasenninn/tealus/issues/214)

## 内部実装

- 本体の cc-queue: `server/src/services/cc/` (ccQueue・ccAddress・ccSubscribers・ccWriter・ccIntake) + `server/src/routes/ccQueue.mts`
  - ★ agent-server の cc-queue (`webhook/ccQueue.mts` など) は 2026-12-02 に消した (docs/14 §12 の 5)
- listen-tealus skill: `.claude/skills/listen-tealus/SKILL.md` (http の接続コマンドは同じディレクトリの `cc-stream.sh` にも。食い違いはテストが落とす)
- handle-tealus skill (PaneDeck のペイン用、受け取り方 C): `.claude/skills/handle-tealus/SKILL.md`
- 返し方の決まり: [tealus-mcp `src/instructions.js`](https://github.com/gamasenninn/tealus-mcp/blob/main/src/instructions.js) (v0.16.0+)
- 設定 schema: `.claude/cc-tealus.json` (`.json.example` から copy)

## 外部 repo

- [tealus-mcp](https://github.com/gamasenninn/tealus-mcp) — MCP package
- [tealus-mcp v0.7.0 release](https://github.com/gamasenninn/tealus-mcp/releases/tag/v0.7.0)

問題が解決しない場合は [Issue を立ててください](https://github.com/gamasenninn/tealus/issues/new) — 同じ問題に当たる他のユーザーの参考になります 🌱
