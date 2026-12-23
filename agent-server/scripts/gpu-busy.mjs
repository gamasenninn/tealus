#!/usr/bin/env node
/**
 * ★ 12-23 GPU を Whisper と分け合う札を置く・外す (docs/18 §6.12)
 *
 *   node C:/app/tealus/agent-server/scripts/gpu-busy.mjs on  <名前> [見せる名前]   札を置き、手元の AI (router) に載っているモデルを降ろさせる
 *     見せる名前は、札がある間に /lh を頼んだ人への断りの文に出る (例: 議事録の文字起こし)。無ければ <名前>
 *   node C:/app/tealus/agent-server/scripts/gpu-busy.mjs off <名前>   札を外す (モデルは次の頼みで勝手に載る)
 *   node C:/app/tealus/agent-server/scripts/gpu-busy.mjs status       効いている札を見る
 *
 * 札は ~/.tealus/gpu-busy/<名前>.json ({name, since})。名前ごとに 1 枚 (議事録と取り込みが重なっても互いの札を消さない)。
 * router に届かなくても札は置く (降ろせなかったことだけ言う)。3 時間を越えた札は LH が無視する。
 * 札を読む側は src/lh/gpuBusy.mts (形を変えるときは両方)。部品は Node の標準だけ
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = process.env.LH_GPU_BUSY_DIR?.trim() || path.join(os.homedir(), '.tealus', 'gpu-busy');
const router = (process.env.LH_GPU_ROUTER_URL?.trim() || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const [cmd, name, label] = process.argv.slice(2);

function die(msg) { console.error(`gpu-busy: ${msg}`); process.exit(2); }
function checkName() { if (!name || !/^[A-Za-z0-9_-]{1,40}$/.test(name)) die('名前は英数字・- ・_ で 40 字まで (例: v2m)'); }

async function unloadAll() {
  try {
    const r = await fetch(`${router}/models`, { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    // ★ 監査 44 周目の任意: router でない llama-server は形が違う。形が違えば「降ろせたか分からない」と言う
    if (!r.ok || !Array.isArray(j.data) || !j.data.every((m) => typeof m?.status?.value === 'string')) {
      console.log(`手元の AI (${router}) が router の形で答えないので、降ろせたか分かりません (札は置きました)`);
      return;
    }
    const loaded = j.data.filter((m) => m.status.value !== 'unloaded').map((m) => m.id);
    const failed = [];
    for (const id of loaded) {
      const u = await fetch(`${router}/models/unload`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: id }), signal: AbortSignal.timeout(30000) });
      if (!u.ok) failed.push(`${id} (${u.status})`);
    }
    if (failed.length) console.log(`降ろせなかったモデルがあります: ${failed.join(', ')} (札は置きました)`);
    else console.log(loaded.length ? `手元の AI のモデルを降ろしました: ${loaded.join(', ')}` : '手元の AI に載っているモデルはありません');
  } catch (err) {
    console.log(`手元の AI (${router}) に届かないので、降ろしていません (札は置きました): ${err instanceof Error ? err.message : String(err)}`);
  }
}

if (cmd === 'on') {
  checkName();
  fs.mkdirSync(dir, { recursive: true });
  const shown = label?.trim().slice(0, 40);
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ name, since: new Date().toISOString(), ...(shown ? { label: shown } : {}) }));
  console.log(`札を置きました: ${name}`);
  await unloadAll();
} else if (cmd === 'off') {
  checkName();
  fs.rmSync(path.join(dir, `${name}.json`), { force: true });
  console.log(`札を外しました: ${name}`);
} else if (cmd === 'status') {
  let files = [];
  try { files = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { /* 無い */ }
  if (!files.length) console.log('札はありません');
  for (const f of files) console.log(`${f}: ${fs.readFileSync(path.join(dir, f), 'utf8')}`);
} else {
  die('使い方: gpu-busy.mjs on <名前> | off <名前> | status');
}
