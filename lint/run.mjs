#!/usr/bin/env node
/**
 * 各包みの `npm run lint` の入口。eslint はこの包み (lint/) にだけ入れてある (base.mjs の注)。
 * 包みの中で `node ../lint/run.mjs` と呼ぶと、lint/eslint.config.mjs で今いるフォルダを見る (client なら react-hooks も)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const bin = path.join(here, 'node_modules', 'eslint', 'bin', 'eslint.js');
if (!fs.existsSync(bin)) {
  console.error(`lint の道具が入っていません。先に: npm ci --prefix ${path.relative(process.cwd(), here) || '.'}`);
  process.exit(2);
}
const r = spawnSync(process.execPath, [bin, '-c', path.join(here, 'eslint.config.mjs'), '.', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
