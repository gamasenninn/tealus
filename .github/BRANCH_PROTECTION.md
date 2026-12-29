# Branch Protection 適用手順

`main` ブランチへの保護ルール定義。**リポを Public 化した直後** に適用する。

## 背景

GitHub Free プランでは Private リポに Branch protection を設定できない（`Upgrade to GitHub Pro or make this repository public to enable this feature.`）。
Tealus は v0.1.0 公開前まで Private のため、公開時に Public 化と同時に保護を有効化する。

## 設定内容

[`branch-protection.json`](./branch-protection.json) を参照。要点:

- ★ 2026-12-03 (製品評価の再評価 1、小野さん「この流れでよい」): **Pull Request は必須にしない。代わりに CI の green を管理者にも効かせる** (`enforce_admins: true`)。
  流れは `npm run push` (scripts/pushWatch.mts): 確かめ用の枝 `ci` に push → CI が緑 → 同じ commit を main へ進める (早送り)。CI が緑でない commit は main に入らない (GitHub が断る)。
  以前は PR 必須 (承認 0) + `enforce_admins: false` で、実際には main へ直 push していたので、CI は入った後に走り、赤い commit が main に入った (12-03 の 13aad65c)
- ✅ CI 9 ジョブ（server-test の RLS なし・あり / client-build / dashboard-build / agent-server-test / courier-test / rtc-server-typecheck / cli-test / upgrade-walk）の green を必須化
  - ★ upgrade-walk (前のタグの DB から上げる道) は 2026-12-03 18:1x に足した (12-03 に 6 回とも緑・1 回 30 秒ほど。小野さん「OK すすめて」)
  - ★ 2026-12-30 (全体監査の 6、#701): e2e (画面の端から端 3 本)・lint・schema-check (migration の印と schema.sql)・docker-build-all (イメージ 4 つを作るだけ) を json に足した。★ GitHub の設定に入れるのは、枝 ci で 4 つとも緑を見てから (下の「保護の設定を変える順」)
- ★ ジョブの名前は matrix の値で決まる (例: `server-test (24, off)`)。matrix を変えたら名前も変わるので、ここと GitHub の設定を合わせて直す (2026-12-02: #673 で server-test に rls の matrix を足してから、必須の `server-test (24)` がどの実行にも無くなっていた)
- ★ 2026-12-06: server-test は 3 つに割って並べる (RLS なし・あり × 3 = 6 本)。必須にするのは、6 本の結果をまとめる `server-test-all` の 1 本 (割る数を変えても、ここと GitHub の設定を直さなくてよい)。
  ★ 保護の設定を変える順: 新しい workflow の commit を枝 `ci` で緑にする → 保護を入れ替える (下の適用コマンド) → main へ進める。先に保護だけ変えると、どの commit も main に入らなくなる
- ✅ Linear history のみ（squash / rebase merge、merge commit 不可）
- ✅ Force push / branch 削除を禁止
- ✅ `enforce_admins: true`: 管理者 (owner) も CI が緑の commit しか main に入れられない。★ 緊急で外すときは GitHub の設定で一時的に false にし、戻す
- ★ 本体班以外の班 (サポート班など) がこのリポに push するときも、`npm run push` を使う (`git push` で main に送ると断られる)

## 適用コマンド

リポを Public 化した直後に以下を実行:

```bash
gh api -X PUT repos/gamasenninn/tealus/branches/main/protection \
  --input .github/branch-protection.json
```

成功すると JSON で現在の保護設定が返る。
失敗（HTTP 403）が出た場合は、リポがまだ Private か、認証トークンの権限不足。

## 確認

```bash
gh api repos/gamasenninn/tealus/branches/main/protection | jq '.required_status_checks.contexts'
# → ["server-test-all", "client-build (24)", ...]
```

## 関連リポ

`tealus-docs` と `tealus-site` には CI が未整備のため、保護を入れる場合は `required_status_checks` を null にした別 JSON を用意する。Public 化のタイミングで判断。

## 関連 Issue

- #178 公開前準備チェックリスト B-4
