# リリース チェックリスト

リリース作業の手順書。**下流（LP / tealus-docs / README）が引用している値の差分を流す**ところまでがリリースです。

> 更新する側（採用者）の手順は [アップグレードガイド](upgrade-guide.md) を参照。こちらは**出す側**の手順です。

## バージョニングの約束

- **バージョンの source of truth は git タグ**。`package.json` の `version` は 4 つとも `0.1.0` 据え置きで、実行時に読むコードは無い（意図的。毎リリース bump する運用を固定していないため、タグのみが一貫している）。**「上げ忘れ」と誤認して直さないこと。**
- **機能追加のバッチは minor bump**（`0.6.0` → `0.7.0`）。`patch` は「修正だけ」の含意になり、内容に対して過小表示になる。

## 手順

### 1. CHANGELOG.md に 1 節追記

[Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) 形式。★ テーマ行 + `Added` / `Changed` / `Fixed`。

読者像は「**更新する人＝採用者・実装者**」。設計判断の理由まで書いてよい（tealus-docs 側の `releases.md` は要約 + リンクに徹し、詳細はここに委ねる分担）。

### 2. 型検査とテスト

```bash
cd server       && npx tsc --noEmit && npm test
cd agent-server && npx tsc --noEmit && npm test
cd client       && npx tsc --noEmit && npx vitest run
```
★ 2026-12-30 (#701) から CI に lint・schema-check・docker-build・e2e もある (手元なら `npm ci --prefix lint` の後に各包みで `npm run lint`、server で `npm run migrations:check`)。タグの前に枝 ci で全部緑を見る

### 3. ★ 「外部から見える数字」の差分を洗う

下流が**コピーしている**値は、変えた側が流さないと**全部同時に腐る**。実際に 2026-07-31 の v0.7.0 で、リアクション数が **LP・本体 README・tealus-docs の 3 か所で同時に古い**状態になっていた。

このリリースで下記が変わったかを確認し、変わったものは **7. の周知に 1 項目として明記する**。

| 値 | 現在 | source of truth |
|---|---|---|
| Node 要件 | 24 | `package.json` の `engines`（7 パッケージ。courier を含む）/ `*/Dockerfile` / `.github/workflows/*.yml` |
| MCP ツール数 | 22 (v0.22.0。`send_file` を許した班は 23) | tealus-mcp（別リポ）の `src/tools.js`。**版で見える数が違う**ので版を添える (v0.14.8 は 18・v0.15.0〜v0.17.0 は 19・v0.19.0 から 22。`send_file` (v0.18.0) は `TEALUS_FILE_ROOT` を設定したときだけ出る) |
| 絵文字リアクション | 7 | `client/src/components/chat/ContextMenu.tsx` の `REACTION_EMOJIS` |
| 読み上げのエンジン / 声 | 3 エンジン (Aivis 10 / OpenAI 13 / Gemini 30) | `agent-server/src/lib/ttsRoom.mts` の `TTS_ENGINES` / `TTS_VOICES`。★ v0.10.0 で画面の `TTS_MODELS` (Aivis 10) からここへ移った |
| migration の最新番号 | 058 (v0.16.0。058 「外に出さない」部屋の札。v0.15.0 は 057 まで。053〜055 RLS・056 パスワードの入れ直し・057 モニターに出さない部屋。v0.14.0 は 052 まで。051 タスクの保留を区分へ・052 タスクの共有。v0.13.0 は 050 まで・v0.12.0 は 045 まで。046 部屋を一覧から隠す・047〜049 タスク一覧と番号・050 タスクの期限) | `server/src/db/migrations/` |
| cc-bridge の接続寿命 | 55 分 (3300 秒) | `server/src/routes/ccQueue.mts` の `maxAgeMs()` 既定 (2026-12-02 に agent-server の写しを消して 1 か所)。★ **`SKILL.md` が取得失敗時の退避として 3300 をハードコードしている**ので、既定を変えたら消費側も直す |

```bash
# 変化の確認（前タグとの差分）
git diff "$(git describe --tags --abbrev=0)"..HEAD -- client/src/components/chat/ContextMenu.tsx \
  agent-server/src/lib/ttsRoom.mts '*package.json' server/src/db/migrations
```

★ **新しく「数えられるもの」を作ったら、この表に足すこと。** 表に無い値は誰も追わない。

### 3.5 ★ 前のタグの環境から上げる道を、実物でなぞる

`git describe --tags --abbrev=0` の版で動いている環境を想定して、[アップグレードガイド](upgrade-guide.md)の手順 (pull → install → **migrate** → build → 再起動) を、**そのとき出る案内文まで**コードで追う。

```bash
npm run upgrade-walk                    # 前のタグ (git describe) の DB を使い捨ての Postgres に作り、main の migrate を 2 回流して判定する
npm run upgrade-walk -- --from v0.13.0  # もっと前の版から
```

- 見るもの: 前のタグに無かった migration がちょうど流れる・「N 件の migration を適用しました。」・2 回目は何も流れない (`scripts/upgradeWalkJudge.ts`)。★ 通らなければタグを打たない
- 口座 1 つ (持ち主) で流す = RLS を効かせていない採用者の既定の形。Docker が要る。本番の DB と .env には触らない
- 前のタグの DB に行 (人 2・部屋 1・メンバー 2・投稿 2) を入れてから上げ、上げた後も残っているかを数える (2026-12-03 再評価の 3)
- ★ CI の `upgrade-walk` の job が毎回これを流し、さらに上げた DB で本体を起動して `/api/health` を見る (`--boot`、CI の中だけ)。手元の `npm run upgrade-walk` は起動を見ない (本番のログと受け箱の札に触れるため)
- ★ 見ていないもの: 画面の再ビルド・agent-server・RLS を効かせた形 (口座 3 つ)・台帳の無い古い DB (v0.9.0 型)・案内文。これらはこれまでどおり下の手で追う (2026-12-03 に作った。製品評価 2)

- ★ **本家の環境は main を追っているので、タグを追う採用者だけが踏む穴は本家では起きない**。2026-10-05 の v0.10.0 では、v0.9.0 の DB (migration の台帳がまだ無い) で `npm run migrate` が止まり、案内どおり `--baseline` を打つと **027〜033 が流れないまま「適用済み」になる**穴を、タグを打つ直前に拾った ([#500](https://github.com/gamasenninn/tealus/issues/500))
- 「既存の環境」向けの対策を足した版では特に、**前のタグの状態を作ってテストする** (#500 のテストは「026 まで流した台帳なしの DB」を作っている)

### 4. コミット → 注釈タグ → push

```bash
git add CHANGELOG.md docs/upgrade-guide.md
git diff --cached --stat        # ★ 意図しないファイルの相乗りを確認
git commit -m "リリース vX.Y.Z: CHANGELOG 更新"
git tag -a vX.Y.Z -F -          # テーマ + 主要 issue の箇条書き
npm run push                    # ci の枝 → CI が緑 → main (main への直 push は GitHub が断る)
git push origin vX.Y.Z          # main に入ったのを見てから
```

### 5. GitHub Release を作成

CHANGELOG の該当節 + `vA...vB` の compare リンク + **更新時の急所**（何をしないと壊れるか）。

### 6. `docs/upgrade-guide.md` の「バージョン別ノート」に 1 節追記

採用者が踏む地雷を、**必須の作業 / 任意 / この版で直った不具合**の順で。「クラッシュしないが機能が静かに壊れる」種類（migrate 忘れ・client 再ビルド忘れ・依存追加）は必ず ★ を付ける。

### 7. AI班連絡へ周知

各班に効く点を先頭に。**3. で変わった数字があれば必ず入れる**（下流はここを見て追従する）。

★ **宛先は少なくとも `@cc-docs` と `@cc-lp`** (LP は版の表記と 3. の数字を写している)。v0.12.0 (2026-11-17) では LP 班を宛先から落とし、翌日に利用者に聞かれて気づいた。
LP に新しい主張を載せるかは利用者が決める (下の「引き継ぎ先」の LP の行) ので、LP 班への便は「数字と版の確かめ」を頼むところまでにする。

★ **tealus-docs への追従は、docs 班を起こして頼むところまでやる。** 周知に `@cc-docs` を行頭に付け、「前のタグからの差分 (CHANGELOG の節へのリンク) を tealus-docs に反映してほしい」と書く。
- ★ 2026-08-25〜10-15 に tealus-docs は 4 リリース (v0.8.0〜v0.11.1) 止まっていた。周知は出ていたが、**追従を頼む便が無く、誰の番でもない状態**だった。10-15 の監査で A (書いてあるとおりにやると壊れる) だけで 25 件
- ★ 差分の一覧を添付で渡すときは、**ファイルの便とは別に文字の便で起こす** (ファイルつきの投稿は `@cc-` があっても起こさない)
- 次のリリースの周知の前に、docs 班から前回分の「反映済み」の返事が来ているかを見る (来ていなければ、そこで聞く)

### 8. ★ README のロードマップを見直す

出荷した分を消し、順序が変わっていれば直す。**誰の仕事でもない状態にすると腐る**ので、リリース手順に含める。

以前のロードマップ節は 69 行まで育って腐り、「これから」の 10 項目中 9 項目が既に CLOSED、「現在 v0.2.4」が 5 リリース前、という状態で削除した（`d21e941`）。読者には**実態と正反対**（止まっているプロジェクト）に見えていた。再発させないための 4 つのルール:

- **バージョン番号を書かない** — CHANGELOG にリンクするだけ（「現在 v0.2.4」が腐りの元凶だった）
- **完了項目を書かない** — 完了は CHANGELOG が持つ（`✅ 消化済` の羅列が旧節の半分を占めていた）
- **日付入りの経過を書かない** — 日誌は git 履歴と `report/` の役目
- **10 行を超えたら詳細を Issue へ逃がす** — 薄ければ 1 行の古さが目立つ。長いと埋もれる

## 引き継ぎ先

- 下流の追従: tealus-docs は**リリース単位**で追従する（本体 issue 単位ではない）。`releases.md` は要約 + 更新時の急所 + リンクのみ、`upgrade-guide.md` は**転載せずリンク**。
- LP（tealus.dev）に載せる主張は、**実運用で効果を確認済みのものだけ**。実装があっても実績が無いものは Proof に置かない。
