/**
 * push して、**その push の CI が終わるまで見る** (2026-09-24)。
 *
 * ★★★★★ なぜ要るか: 2026-09-24 に 5 本 続けて push し、★ **5 本とも赤**だった。
 *   ★★ 気づいたのは 5 時間後、別の用事で `npm run doctor` を引いたとき。
 *   ★★★ `ci-status` の口は 2026-09-19 に「14 日 赤に気づかなかった」から作られたが、
 *      **1 日 1 回 doctor を引いたときしか鳴らない**。push 直後には鳴らない。
 *   ★★★★ 「push したら見る」を **約束でなく手順**にする。
 *
 * ★ `gh run watch` に任せきりにしない —— ★★ 引数なしだと **最新の run** を見るので、
 *   push 直後にまだ run が登録されていないと **1 つ前の (完了済みの) run** を見て
 *   すぐ成功と出る。★★★ だから **HEAD の sha と一致する run** を待ってから見る。
 *
 * ★★ 2026-12-03 (再評価の 1、小野さん「この流れでよい」): main に直接 push しない。
 *   確かめ用の枝 (ci) に push → CI が緑 → 同じ commit を main へ進める。赤なら main は進めない (段取りは scripts/pushPlan.ts)。
 *   以前は main に push してから CI を見ていたので、赤い commit が main に入った (12-03 の 13aad65c)。
 *   GitHub の保護も、管理者にも「CI が緑の commit しか main に入れない」を効かせている (.github/branch-protection.json)
 *   ★ 本番は手元のファイルで動くので、CI の間も手元で動きは確かめられる
 *
 * 使い方: npm run push            (= ci の枝へ push → CI を見る → 緑なら main へ)
 *        npm run push -- --dry   (★ push せず、いまの HEAD の CI だけ見る)
 */
import { execFileSync, execFile } from 'node:child_process';
import { planPush, CI_BRANCH, isProtectionRace, promoteRefspec } from './pushPlan.ts';

const DRY = process.argv.includes('--dry');
const sh = (cmd: string, args: string[]): string =>
  execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true }).trim();

const sha = sh('git', ['rev-parse', 'HEAD']);
let remoteMainSha: string | null = null;
try { remoteMainSha = sh('git', ['ls-remote', 'origin', 'refs/heads/main']).split(/\s/)[0] || null; } catch { /* 引けなければ送る側に倒す */ }
const plan = planPush({ dry: DRY, headSha: sha, remoteMainSha });
if (plan.note === 'up-to-date') console.log('★ GitHub の main はもう HEAD と同じです。CI だけ見ます');
if (plan.pushCi) {
  console.log(`★ git push --force origin ${plan.pushCi.join(' ')}  (確かめ用の枝 ${CI_BRANCH}。main はまだ進めない)`);
  // ★ --force は確かめ用の枝だけ (前に確かめた commit を置き換える)。main には使わない
  console.log(sh('git', ['push', '--force', 'origin', ...plan.pushCi]) || '(push 済み)');
}

console.log(`★★ HEAD ${sha.slice(0, 7)} の CI を待ちます`);

interface Run { databaseId: number; headSha: string; status: string; conclusion: string | null }
const listRuns = (): Run[] => {
  try {
    return JSON.parse(sh('gh', ['run', 'list', '--limit', '10', '--json', 'databaseId,headSha,status,conclusion'])) as Run[];
  } catch {
    return [];          // ★ 引けないことを「成功」にしない。下で待ち続ける
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ★ run が登録されるのを待つ (最大 3 分)。★★ 出てこなければ **黙って成功にしない**
let run: Run | undefined;
for (let i = 0; i < 36 && !run; i++) {
  run = listRuns().find((r) => r.headSha === sha);
  if (!run) await sleep(5000);
}
if (!run) {
  console.error('★★★★ この sha の CI が 3 分たっても現れません。★ 自分で見てください:');
  console.error('  gh run list --limit 5');
  process.exit(2);
}

console.log(`★ run ${run.databaseId} を見ます`);
const watchOnce = () => new Promise<number>((resolve) => {
  const child = execFile('gh', ['run', 'watch', String(run!.databaseId), '--exit-status'],
    { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, () => { /* 出力は下の stdio で流す */ });
  child.stdout?.pipe(process.stdout);
  child.stderr?.pipe(process.stderr);
  child.on('close', (c) => resolve(c ?? 1));
});
/** run の今の状態。引けなければ null */
const runState = (): { status: string; conclusion: string | null } | null => {
  try { return JSON.parse(sh('gh', ['run', 'view', String(run!.databaseId), '--json', 'status,conclusion'])); } catch { return null; }
};
// ★ 12-01: gh run watch は run がまだ走っている途中でも 0 以外で終わることがある (通信の途切れなど)。
//   そのまま「赤い」と出すと、成功した run を失敗と報告する (実際に 1 回あった)。終わったと確かめてから結論を出す
let code = await watchOnce();
for (let i = 0; i < 5 && code !== 0; i++) {
  const st = runState();
  if (st?.status === 'completed') { code = st.conclusion === 'success' ? 0 : 1; break; }
  console.error(`★ watch が途中で終わりました (状態: ${st?.status ?? '引けない'})。見直します`);
  await sleep(5000);
  code = await watchOnce();
}

if (code === 0) {
  console.log('★★★★ CI 成功');
  if (plan.promoteToMain) {
    // ★ 同じ commit を main へ進める (早送り。マージの commit は作らない)。main が先に進んでいたら断られる → 取り込み直してからもう一度
    // ★ 12-03: 緑と出た直後は、GitHub がまだ結果を数え終えておらず保護に断られることがある (GH006)。そのときだけ少し待って打ち直す
    for (let attempt = 1; ; attempt++) {
      try {
        // ★ CI が見た sha を送る (待っている間に手元で commit を足しても、確かめていない commit を送らない)
        console.log(sh('git', ['push', 'origin', promoteRefspec(sha)]) || '(push 済み)');
        console.log(`★★★★ main を ${sha.slice(0, 7)} へ進めました`);
        break;
      } catch (e) {
        const err = e as { stderr?: string; message: string };
        const text = err.stderr ?? err.message;
        if (isProtectionRace(text) && attempt < 6) {
          console.error(`★ 保護に断られました (GitHub がまだ CI の結果を数えていない間合い)。15 秒待って打ち直します (${attempt}/5)`);
          await sleep(15000);
          continue;
        }
        console.error(`★★★★★ CI は緑ですが、main へ進められませんでした:
${text}`);
        console.error('  GitHub の main が先に進んでいるなら: git pull --rebase してから npm run push をもう一度');
        code = 1;
        break;
      }
    }
  }
} else {
  if (plan.promoteToMain) console.error(`★★★★★ main は進めていません (CI が赤)。確かめ用の枝 ${CI_BRANCH} にだけ入っています`);
  console.error('★★★★★ CI が赤いです。★ 失敗した step を出します:');
  try {
    console.error(sh('gh', ['run', 'view', String(run.databaseId), '--log-failed']).slice(-4000));
  } catch {
    console.error(`  gh run view ${run.databaseId} --log-failed`);
  }
}
process.exit(code);
