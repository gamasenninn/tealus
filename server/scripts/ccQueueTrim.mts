/**
 * 受け箱 (~/.tealus/cc-queue) の古い便を、手で流して片付ける (2026-12-06。自動では動かない)。
 *
 *   cd server
 *   npm run cc-queue:trim                         # 見るだけ (何も変えない)。班ごとに、何件消えるかを出す
 *   npm run cc-queue:trim -- --apply              # 実際に片付ける
 *   npm run cc-queue:trim -- --days 180 --keep 500
 *   npm run cc-queue:trim -- --retire tealus-dev,herdrtest --apply   # 使っていない受け箱を _retired-YYYYMMDD へ移す (消さない)
 *
 * 消すのは「--days 日より前」「その班が読み終えた位置より前」「新しい --keep 件に入らない」が全部そろった便だけ。
 * 読み終えた位置の印 (.last_processed-<班>) が無い受け箱は 1 行も消さない (別の PC の班は印が手元に無いので、ここに入る)。
 * ★ --retire の前に: 別の PC の班は、印がこの PC に無くても受け箱を使っている (配達役の名簿にも載らない)。
 *   移す前に、班の一覧 (memory・設計書) と、本体の記録にその班が取りに来た跡が無いかを見ること。
 *   2026-12-07 に、別の PC から取りに来ている班の受け箱を移してしまい、本体の記録に 6 秒ごとの警告が出続けた (戻した)
 * 決まりの中身は src/services/cc/ccQueueTrimPlan.mts。本体は動かしたままでよい
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planTrim, trimFile } from '../src/services/cc/ccQueueTrimPlan.mts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const positive = (name: string, fallback: number) => {
  const raw = value(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) { console.error(`--${name} は 1 以上の整数で指定してください: ${raw}`); process.exit(2); }
  return n;
};

const dir = value('dir') || process.env.CC_QUEUE_DIR || path.join(os.homedir(), '.tealus', 'cc-queue');
const days = positive('days', 90);
const keepNewest = positive('keep', 200);
const apply = flag('apply');
const retire = (value('retire') || '').split(',').map((s) => s.trim()).filter(Boolean);
const now = Date.now();

if (!fs.existsSync(dir)) { console.error(`受け箱の場所がありません: ${dir}`); process.exit(2); }
const projects = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -'.jsonl'.length)).sort();
const watermarkOf = (project: string): string | null => {
  try { return fs.readFileSync(path.join(dir, `.last_processed-${project}`), 'utf8').trim() || null; } catch { return null; }
};
const dayOf = (line: string | undefined): string => {
  try { return String((JSON.parse(line ?? '') as { created_at?: string }).created_at ?? '').slice(0, 10) || '-'; } catch { return '-'; }
};

console.log(`受け箱: ${dir}`);
console.log(`決まり: ${days} 日より前・読み終えた位置より前・新しい ${keepNewest} 件は残す ${apply ? '★ 実際に片付けます' : '(見るだけ。片付けるには --apply)'}`);
console.log('');
let failed = false;
let totalDropped = 0;
for (const project of projects) {
  if (retire.includes(project)) continue;
  const file = path.join(dir, `${project}.jsonl`);
  const opts = { now, days, keepNewest, watermarkId: watermarkOf(project) };
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
    const plan = planTrim(lines, opts);
    const dropped = apply && plan.drop.length > 0 ? trimFile(file, opts).dropped : plan.drop.length;
    totalDropped += dropped;
    const note = plan.reason ? `消さない (${plan.reason})` : dropped === 0 ? '消す便なし' : `${apply ? '消した' : '消える'} ${dropped} 件 → 残り ${lines.length - dropped} 件`;
    console.log(`  ${project.padEnd(16)} ${String(lines.length).padStart(5)} 件  いちばん古い便 ${dayOf(lines[0])}  ${note}`);
  } catch (err) {
    failed = true;
    console.error(`  ${project.padEnd(16)} 失敗: ${err instanceof Error ? err.message : String(err)}`);
  }
}
console.log('');
console.log(`${apply ? '消した' : '消える'}便: 合わせて ${totalDropped} 件`);

if (retire.length > 0) {
  const stamp = new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  const dest = path.join(dir, `_retired-${stamp}`);
  console.log('');
  console.log('  ★ 別の PC の班は、印がここに無くても受け箱を使っています。移す前に、その班が取りに来ていないかを確かめてください');
  for (const project of retire) {
    const file = path.join(dir, `${project}.jsonl`);
    if (!/^[A-Za-z0-9_-]+$/.test(project) || !fs.existsSync(file)) { failed = true; console.error(`  ${project}: 受け箱がありません`); continue; }
    // 読み終えた位置の印がある = いま使っている班かもしれない。まちがって移すと便が届かなくなるので断る
    if (watermarkOf(project)) { failed = true; console.error(`  ${project}: 読み終えた位置の印があるので移しません (使っている班の受け箱に見えます)`); continue; }
    if (!apply) { console.log(`  ${project}: ${path.basename(dest)} へ移します (見るだけ。--apply で実行)`); continue; }
    try {
      fs.mkdirSync(dest, { recursive: true });
      fs.renameSync(file, path.join(dest, `${project}.jsonl`));
      console.log(`  ${project}: ${path.basename(dest)} へ移しました`);
    } catch (err) {
      failed = true;
      console.error(`  ${project}: 移せませんでした: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
process.exit(failed ? 1 : 0);
