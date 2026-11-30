/**
 * DB の取引 (BEGIN → fn → COMMIT、失敗したら ROLLBACK) の共通部分。
 *
 * ★ リファクタリングループ 29 (12-01): 取引の定型があちこちに写されていて、ROLLBACK 自体の失敗 (接続が切れた等) を
 *   拾わないものがあった。拾わないと ROLLBACK の失敗の方が投げられ、元のエラーが記録にも応答にも残らない。
 * ★ COMMIT のあとの処理 (配信・通知) は fn の中に入れないこと。入れると、保存できたのに失敗扱いになる
 *   (LINE の投稿で実際にあった、リファクタリングループ 19)
 */
import type pg from 'pg';
import { pool } from './pool.mts';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

/** 取引の中で fn を走らせ、その戻り値を返す。fn が投げたら ROLLBACK して元のエラーを投げる */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>, source: { connect(): Promise<pg.PoolClient> } = pool): Promise<T> {
  const client = await source.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: unknown) => logger.error(`[db] ROLLBACK に失敗 (元のエラーを投げます): ${errorText(e)}`));
    throw err;
  } finally {
    client.release();
  }
}
