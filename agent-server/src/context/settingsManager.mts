/**
 * エージェント設定マネージャー
 * config/settings.json を読み込んで提供
 */
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../lib/logger.mts';
import { keepPrevious } from '../lib/keepPrevious.mts';
import { errorText } from '../lib/logFormat.mts';

// AGENT_CONFIG_DIR env で override 可能 (test isolation 用、production では unset で default)
const CONFIG_DIR = process.env.AGENT_CONFIG_DIR || path.join(import.meta.dirname, '..', '..', 'config');
const SETTINGS_PATH = path.join(CONFIG_DIR, 'settings.json');

export interface AgentSettings {
  max_turns?: number;
  [key: string]: unknown;
}

let settings: AgentSettings = {};

/**
 * settings.json を読み込む
 */
export function loadSettings(): void {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) as AgentSettings;
      logger.info(`Settings loaded: ${Object.keys(settings).length} keys`);
    } else {
      settings = {};
      logger.info('No settings.json found, using defaults');
    }
  } catch (err) {
    logger.error(`Failed to load settings: ${errorText(err)}`);
    settings = {};
  }
}

/**
 * 設定値を取得（未設定ならデフォルト値）
 */
export function getSetting<T>(key: string, defaultValue: T): T {
  const value = settings[key];
  if (value === undefined || value === null || value === '') return defaultValue;
  return value as T;
}

/**
 * 全設定を取得
 */
export function getAllSettings(): AgentSettings {
  return { ...settings };
}

/**
 * 設定を保存
 */
export function saveSettings(newSettings: AgentSettings): void {
  settings = { ...newSettings };
  const dir = path.dirname(SETTINGS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const next = JSON.stringify(settings, null, 2) + '\n';
  keepPrevious(SETTINGS_PATH, next);   // ★ 前の版を 1 つ残す (2026-10-30 小野さん判断 1)
  fs.writeFileSync(SETTINGS_PATH, next);
  logger.info('Settings saved');
}
