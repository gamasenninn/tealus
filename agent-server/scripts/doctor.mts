/**
 * #438 / #442 doctor の手動の口。★ `npm run doctor` / `npm run doctor -- --probe`
 *
 * ★ 起動時の 1 行と同じ判定を、人が確かめたいときに叩ける形にする。
 * ★★ **既定では外部を叩かない** (#442)。叩くのは `--probe` を付けたときだけで、
 *   叩かなかった経路は `not-probed` と出る (= ★★★ 「確かめて全部だめ」と区別が付く)。
 * ★★★ 値は 1 文字も出さない (指紋のみ)。結果を外部へ送らない。
 *
 * ★★★★ **例外が 1 つある: `ci-status` は既定でも `gh` を叩く** (2026-09-19 に追加)。
 *   ★ 契約を曲げた理由: CI が 14 日 / 51 回 赤のまま誰も気づかなかった。
 *     `--probe` の側に置くと **日々の口に出ない** = 直したいこと (誰も見ない) がそのまま残る。
 *   ★★ 送るものは無い (自分のリポジトリの実行結果を読むだけ)。引けなければ `info` にし、
 *     **「成功」とは書かない** (= 壊れた値は沈黙より悪い)。
 */
import dotenv from 'dotenv';
import { runDoctor, runDeepChecks, formatFindings, type Finding } from '../src/lib/doctor.mts';
// ★ DB / 外部を掴む側は別 module。★★ ここでだけ import する (起動時には載らない)。
import { runDbChecks, runProbeChecks, fetchMediaRefPaths, fetchRoomIds } from '../src/lib/doctorDeep.mts';
// ★ ci-status は **既定で走る唯一の「読みに行く」口**。理由は下の注記。
import { judgeCiStatus, fetchCiRuns } from '../src/lib/doctorCi.mts';
// ★ 索引が本文に追いついているか (#447 系)。★★ repo の file を読むだけ = 外を叩かない
import { checkDocsIndex } from '../src/lib/docsIndex.mts';
// ★ 期限つきの宿題 (#453 系)。★★ ci-status と同じく **既定で gh を叩く** —— 期限の日に
//   鳴らない口は、置いた意味が無いため (★★★ 送るものは無い。引けなければ info)。
import { judgeDueDates, fetchOpenIssues } from '../src/lib/doctorDueDates.mts';
// ★ 最後に成功したバックアップ (2026-10-01)。★★ BACKUP_LOG_DIR があるときだけ、その置き場の file を読む
import { judgeBackup, readLatestBackupLog } from '../src/lib/doctorBackup.mts';
// ★ メディアの総量・空き・常駐のメモリ (2026-10-29)。★★ 手元の file とプロセスを読むだけ = 外を叩かない
import { judgeCapacity, measureMedia, measureFree, measureProcs } from '../src/lib/doctorCapacity.mts';
// ★ DB が指すのにファイルが無い添付 (改善ループ 34)。★★ 在るかを見るだけ = 中身は開かない・外を叩かない
import { judgeMediaRefs, findMissingMedia } from '../src/lib/doctorMediaRefs.mts';
// ★ 構造の見直し 16 (12-14): 2 つの .env で同じはずの値 (JWT_SECRET など) の突き合わせ。値は出さない
import { judgeSharedEnv } from '../src/lib/doctorSharedEnv.mts';
// ★ 構造の見直し 19 (12-14): 消した部屋の AI 設定が残っていないか (数えるだけ)
import { listRoomConfigRoomIds, judgeOrphanRoomConfigs } from '../src/lib/doctorRoomConfigs.mts';
import { WORKSPACE_ROOT } from '../src/config.mts';
import fs from 'node:fs';
import path from 'node:path';

dotenv.config();

const probe = process.argv.includes('--probe');

// ★ メディアの置き場は本体の設定 (server/.env の MEDIA_ROOT、無ければ本体の既定 <repo>/media)。値は出さない
const serverEnvPath = path.join(import.meta.dirname, '..', '..', 'server', '.env');
const serverEnv = fs.existsSync(serverEnvPath) ? dotenv.parse(fs.readFileSync(serverEnvPath)) : {};
// ★ 相対の値は、本体と同じく server/ から解く (本体は server/ で起動する。agent-server/ から解くと別の場所を見て全件「欠け」になる)
const serverDir = path.join(import.meta.dirname, '..', '..', 'server');
const mediaDir = serverEnv.MEDIA_ROOT ? path.resolve(serverDir, serverEnv.MEDIA_ROOT) : path.join(import.meta.dirname, '..', '..', 'media');
const now = new Date();
const mediaRefPaths = await fetchMediaRefPaths(process.env);

const findings: Finding[] = [
  ...runDoctor(process.env),
  ...runDeepChecks(process.env),
  ...judgeSharedEnv(process.env, fs.existsSync(serverEnvPath) ? serverEnv : null),
  ...(await runDbChecks(process.env)),
  judgeCiStatus(await fetchCiRuns(), new Date()),
  judgeDueDates(await fetchOpenIssues(), new Date()),
  await checkDocsIndex(),
  judgeBackup({ dir: process.env.BACKUP_LOG_DIR, ...(process.env.BACKUP_LOG_DIR ? await readLatestBackupLog(process.env.BACKUP_LOG_DIR) : { latest: null }) }, new Date()),
  judgeCapacity({ media: await measureMedia(mediaDir, now), freeBytes: await measureFree(mediaDir), procs: await measureProcs(now) }),
  judgeMediaRefs(mediaRefPaths === null ? null : findMissingMedia(mediaDir, mediaRefPaths)),
  judgeOrphanRoomConfigs(listRoomConfigRoomIds(WORKSPACE_ROOT), await fetchRoomIds(process.env, serverEnv)),
  ...(probe ? await runProbeChecks(process.env) : []),
];

console.log(formatFindings(findings));
if (!probe) {
  // ★ 叩かなかったことを黙らない。★★ 沈黙は「叩いて何も出なかった」と読まれる。
  console.log('[doctor:info] external-reachability\n  ★ この実行では外部を 1 回も叩いていません\n  → `npm run doctor -- --probe` で実測します (★ 一覧を引くだけなのでトークンは消費しません)');
}
// ★ 止めない。warn があっても exit 0 (= 起動を妨げない、という約束と揃える)。
//   ★★ CI から使いたくなったら --strict のような別の口を足す (既定は変えない)。
