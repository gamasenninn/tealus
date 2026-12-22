/**
 * Light backend dynamic loader (#292)
 *
 * AGENT_LIGHT_BACKEND env (= config.AGENT_LIGHT_BACKEND) で指定された backend を
 * dynamic require し、統一 processLight contract で返す。
 *
 * 既知 alias: 'v1' (= @openai/agents SDK) / 'v2' (= codex-sdk)
 * 自作 backend: 絶対 path で指定、processLight export 義務 (= contract)
 *
 * 不正値 / file 不在 / export なし は既定の 'v2' に落とし、log error に残す。
 * ★ 12-22 (docs/18 §8 の 12、fable 監査 28 周目): 前は 'v1' に黙って (warn で) 落ちていた。'LH' の打ち間違いで外の AI (v1) が答えるので、
 *   名前は大文字・前後の空白を無視して読み、知らない値は本番の既定 (config の 'v2') に合わせ、error で目立たせる
 * agent-server 起動を止めない (= production stability 担保、Deep agent DEEP_CODEX_AVAILABLE
 * detect + fallback pattern と整合)。
 */
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { logger } from '../lib/logger.mts';
import { processLight as processLightV1 } from './light.mts';
import { processLight as processLightV2 } from './lightV2.mts';
import { errorText } from '../lib/logFormat.mts';

// 自作 backend (絶対 path 指定) は実行時まで path が決まらない CJS module のことがあるため、
// 従来通り require() で同期解決する。ESM (.mts) 環境では グローバル require が無いので
// createRequire で明示的に用意する (= 挙動は旧 CommonJS require() と同一、CJS 専用の制約も同じ)。
const require = createRequire(import.meta.url);

/** 指定が無い・読めないときに使う backend (config.AGENT_LIGHT_BACKEND の既定と同じ) */
const DEFAULT_BACKEND = 'v2';

export const KNOWN_BACKENDS: Record<string, string> = {
  v1: '../agents/light',
  v2: '../agents/lightV2',
  // ★ 12-18 LH の手元の AI (docs/18 §7.3 ①)。256GB の Mac が届くまで本番では使わない (既定は v2 のまま)
  lh: '../lh/localBackend',
};

/** 既知 alias → static import 済み処理関数 の解決 table (require の代わりに直接参照) */
const KNOWN_BACKEND_IMPLS: Record<string, LightProcessFn> = {
  v1: processLightV1,
  v2: processLightV2,
  // 重い部品を起動時に読まないよう、呼ばれたときに読む
  lh: async (args) => (await import('../lh/localBackend.mts')).processLightLH(args),
};

/**
 * Light backend の統一 contract。各 backend (light.mts / lightV2.mts / 自作) は
 * 互いに micro に異なる引数形状を持つため、method シグネチャ (bivariant) で許容する。
 */
export interface LightBackendArgs {
  roomId: string;
  prompt: string;
  workspacePath?: string;
  agentId?: string;
  sessionId?: string;
  mcpServers?: unknown[];
  suppressAutoPost?: boolean;
  /** 言葉の表 (organon と語彙) を載せるか。書かなければ載せる。v2 だけが見る (lib/knowledgeNeed.mts) */
  knowledge?: boolean;
  /** そのうち社内 DB 用の表 (organon) も載せるか。書かなければ載せる。v2 だけが見る */
  dbKnowledge?: boolean;
  /** ★ 12-20 LH のスキル (docs/18 §4.10): 頼んだ人が書いた問い (組み立てる前の素の文)。スキルを選ぶのに使う。v2 は見ない */
  question?: string;
}

// method シグネチャとして定義し、抽出することで bivariant な引数チェックにする
// (= light.mts / lightV2.mts / 自作 backend、互いに微妙に異なる引数形状を許容するため)
interface LightProcessFnHolder {
  fn(args: LightBackendArgs): Promise<unknown>;
}
export type LightProcessFn = LightProcessFnHolder['fn'];

export interface LightBackend {
  name: string;
  processLight: LightProcessFn;
}

interface CustomBackendModule {
  processLight?: unknown;
}

let cached: LightBackend | null = null;

/**
 * Backend を解決して { name, processLight } を返す。
 * 同 spec で 2 回目以降は cache を返す (= require cost 削減)。
 *
 * @param backendSpec - 'v1' | 'v2' | absolute path | undefined
 */
export function loadLightBackend(backendSpec: string | undefined): LightBackend {
  if (cached) return cached;
  const spec = (backendSpec || DEFAULT_BACKEND).trim();
  const alias = spec.toLowerCase();

  // 1. 既知 alias
  if (Object.hasOwn(KNOWN_BACKEND_IMPLS, alias)) {
    cached = { name: alias, processLight: KNOWN_BACKEND_IMPLS[alias] };
    logger.info(`[LightBackend] resolved alias '${alias}' → ${KNOWN_BACKENDS[alias]}`);
    return cached;
  }

  // 2. 絶対 path (自作 agent)
  if (path.isAbsolute(spec)) {
    if (!fs.existsSync(spec)) {
      logger.error(`[LightBackend] file not found: '${spec}', fallback to '${DEFAULT_BACKEND}'`);
      return loadLightBackend(DEFAULT_BACKEND);
    }
    try {
      const mod = require(spec) as CustomBackendModule;
      if (typeof mod.processLight !== 'function') {
        logger.error(`[LightBackend] '${spec}' missing processLight export, fallback to '${DEFAULT_BACKEND}'`);
        return loadLightBackend(DEFAULT_BACKEND);
      }
      cached = { name: spec, processLight: mod.processLight as LightProcessFn };
      logger.info(`[LightBackend] resolved custom path '${spec}'`);
      return cached;
    } catch (err) {
      const message = errorText(err);
      logger.error(`[LightBackend] require failed for '${spec}': ${message}, fallback to '${DEFAULT_BACKEND}'`);
      return loadLightBackend(DEFAULT_BACKEND);
    }
  }

  // 3. 知らない値は既定へ (error で記録)
  logger.error(`[LightBackend] unknown spec '${spec}', fallback to '${DEFAULT_BACKEND}' (known: ${Object.keys(KNOWN_BACKENDS).join(',')})`);
  return loadLightBackend(DEFAULT_BACKEND);
}

/**
 * Test 用 cache reset (= jest.resetModules() と組み合わせて使用)
 */
export function resetForTest(): void {
  cached = null;
}
