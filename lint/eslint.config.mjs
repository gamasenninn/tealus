// lint の決まりは base.mjs (docs/05 §6)。各包みの `npm run lint` (node ../lint/run.mjs) が -c でこれを渡す。
// ★ 包みの側に eslint.config.mjs を置かない: 包みから lint/ を import すると「包みの外を読むのは shared/ だけ」(server の sharedDir.test) に反する
import path from 'node:path';
import { config } from './base.mjs';

export default config({ react: path.basename(process.cwd()) === 'client' });
