import pg from 'pg';
import { logger } from '../utils/logger.mts';
import fs from 'node:fs';
import { currentUserId, isUnaccountedNoUser } from './userContext.mts';

export const pool = new pg.Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'tealus',
  user: process.env.DB_USER || 'tealus',
  password: process.env.DB_PASSWORD || 'tealus_dev',
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// ★ 待機中の接続が切られたとき (DB の再起動など) の知らせを受け止める (2026-09-28)。
//   受け止める処理が無いと「処理されなかった例外」になる。切れた接続は束から外れ、次の要求で張り直される
pool.on('error', (err) => {
  logger.warn(`[db] 待機中の接続が切れました (次の要求で張り直します): ${err.message}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// #673 RLS (docs/17 §3.2・§3.3)
// RLS_CONTEXT=1 のときだけ (既定は切る = 今までどおり 1 つの口座で、何も変わらない):
//  - 今の利用者がいる (REST の authenticate・socket のイベントの中) → 接続を借りるたびに app.current_user_id を載せ、返すときに消す
//  - 要求の外 (トリガー・見張り・タイマー・起動時の処理) と runAsSystem の中 → DB_SYSTEM_USER の束 (BYPASSRLS)
//  - 要求の中なのに利用者が無い (認証の前の口) → 本体用の口座で「誰でもない」= 鍵のある表は何も見えない (閉じる側)
// ─────────────────────────────────────────────────────────────────────────────
/** RLS の鍵がある表 (migration 053)。★ テスト (rlsNoUserWarn) が DB の実物と突き合わせる。migration で鍵を足したらここにも足す */
export const RLS_TABLES: ReadonlySet<string> = new Set([
  'agent_contexts', 'deleted_message_contents', 'heartbeats', 'line_message_links', 'link_previews', 'message_edits',
  'message_media', 'message_reactions', 'message_tags', 'messages', 'prompt_pins', 'push_subscriptions',
  'room_members', 'room_read_cursors', 'rooms', 'tags', 'tasks', 'user_stamp_usage', 'voice_transcriptions', 'webhooks',
]);

export type RoleFlags = { rolsuper: boolean; rolbypassrls: boolean } | null;
/** 本体用と人のいない仕事用の口座の権限を読む (RLS_CONTEXT=1 のときだけ。それ以外は null)。★ 12-03 見直し A-2、services/dbRoleCheck.mts が使う */
export let readDbRoles: (() => Promise<{ app: RoleFlags; system: RoleFlags }>) | null = null;

if (process.env.RLS_CONTEXT === '1') {
  // ★ 人のいない仕事の口座が無いと、トリガーや文字起こしが黙って 0 行になる。起動で止める
  if (!process.env.DB_SYSTEM_USER) throw new Error('RLS_CONTEXT=1 には DB_SYSTEM_USER (人のいない仕事用の口座) が要ります (docs/17 §3.1)');
  const systemPool = process.env.DB_SYSTEM_USER
    ? new pg.Pool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME || 'tealus',
      user: process.env.DB_SYSTEM_USER,
      password: process.env.DB_SYSTEM_PASSWORD,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 2000,
    })
    : null;
  systemPool?.on('error', (err) => logger.warn(`[db] system の接続が切れました: ${err.message}`));

  // ★ 2026-12-03 見直し A-1: 「誰でもない」で鍵のある表に当たる・接続を借りる (= トランザクション) のは、ほぼ必ず入口の載せ忘れ。
  //   LINE の投稿 (約 1 日) と /media の判定 (#601) がこの形で黙って効かず、記録は debug だけだった。形ごとに 1 回 warn する。
  //   認証の前に users を読むのは正しい (鍵が無い) ので鳴らさない
  const warnedShapes = new Set<string>();
  const warnNoUser = (sql: string, short: string) => {
    const words = new Set(sql.toLowerCase().split(/[^a-z_]+/));
    const tables = sql === '(connect)' ? ['(接続を借りた)'] : [...RLS_TABLES].filter((t) => words.has(t));
    if (tables.length === 0) return;
    // ★ 改善ループ 148: debug も鍵のある表に当たったときだけ。以前は表を見ずに毎回書き、認証のたびの users の 1 文で
    //   本番の記録の半分 (1 日 3 万行台) が埋まっていた
    logger.debug(`[rls] 要求の中・利用者なし (閉じる側で流す): ${short}`);
    const where = sql === '(connect)' ? (new Error().stack ?? '').split(/\r?\n/).slice(3, 6).map((l) => l.trim()).join(' < ') : short;
    if (warnedShapes.has(where)) return;
    warnedShapes.add(where);
    logger.warn(`[rls] 要求の中なのに利用者が無いまま ${tables.join('・')} に当たりました。RLS では 0 行・書き込み拒否になります (入口で利用者を載せるか runAsSystem、docs/17 §3.3): ${where}`);
  };

  // docs/17 §3.3・§7: どの口座で流れたかを記録する (RLS_USAGE_LOG=ファイル のときだけ。テストを「RLS を通ったか」で数える)
  const usageLog = process.env.RLS_USAGE_LOG;
  const seen = new Set<string>();
  const note = (kind: 'U' | 'S' | 'X', sql: unknown) => {
    const short = String(sql).replace(/\s+/g, ' ').slice(0, 80);
    if (kind === 'X') warnNoUser(String(sql), short);
    if (!usageLog) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const st = (globalThis as any).expect?.getState?.() ?? {};
    const key = [kind, st.testPath ?? '', st.currentTestName ?? '', kind === 'X' ? short : ''].join('\t');
    if (seen.has(key)) return;
    seen.add(key);
    fs.appendFileSync(usageLog, key + '\n');
  };
  const sqlOf = (args: unknown[]) => (typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p = pool as any;
  const rawConnect = p.connect.bind(pool);
  const rawQuery = p.query.bind(pool);
  const rawEnd = p.end.bind(pool);

  const connectAsUser = async (uid: string): Promise<pg.PoolClient> => {
    const client: pg.PoolClient = await rawConnect();
    try {
      await client.query("SELECT set_config('app.current_user_id', $1, false)", [uid]);
    } catch (err) {
      client.release(err as Error);
      throw err;
    }
    const release = client.release.bind(client);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).release = (err?: Error | boolean) => {
      if (err) return release(err);
      // ★ 束に戻す前に消す (次に借りる人・人のいない仕事に前の人が残らない)
      // ★ 12-03 見直し A-6 (12-15 実物で確かめた): 取引を開いたまま返されると、消す set_config がその取引の中で走り、
      //   取引ごと次の人へ渡る (戻れば消した値も戻る)。消すのと同じ 1 往復で「取引の中か」を見て (取引の中なら now() は取引の始まりの時刻)、
      //   中なら ROLLBACK してから消し直す。★ いつも ROLLBACK を送らない: 取引が無いと DB の記録に毎回 WARNING が 1 行出る
      const CLEAR = "SELECT set_config('app.current_user_id', '', false)";
      client.query<{ in_tx: boolean }>(`${CLEAR}, now() <> statement_timestamp() AS in_tx`).then(
        (r) => (r.rows[0]?.in_tx
          ? client.query(`ROLLBACK; ${CLEAR}`).then(() => release(), (e: Error) => release(e))
          : release()),
        (e: Error) => release(e),   // 壊れた取引の中など → 接続ごと捨てる
      );
    };
    return client;
  };

  p.connect = (cb?: unknown) => {
    if (typeof cb === 'function') return rawConnect(cb);   // pg の内部 (query) が使う形
    const uid = currentUserId();
    if (uid) { note('U', ''); return connectAsUser(uid); }
    // ★ docs/17 §3.3: 要求の中なのに利用者が無い (認証の前の口) → 本体用の口座で「誰でもない」= 鍵のある表は何も見えない (閉じる側に倒す)
    if (isUnaccountedNoUser()) { note('X', '(connect)'); return rawConnect(); }
    note('S', '(connect)');
    return systemPool ? systemPool.connect() : rawConnect();
  };

  p.query = (...args: unknown[]) => {
    if (typeof args[args.length - 1] === 'function') return rawQuery(...args);
    const uid = currentUserId();
    note(uid ? 'U' : isUnaccountedNoUser() ? 'X' : 'S', sqlOf(args));
    if (!uid && isUnaccountedNoUser()) return rawQuery(...args);   // 閉じる側 (上と同じ)
    if (!uid) return systemPool ? (systemPool.query as (...a: unknown[]) => unknown)(...args) : rawQuery(...args);
    return (async () => {
      const client = await connectAsUser(uid);
      try {
        return await (client.query as (...a: unknown[]) => unknown)(...args);
      } finally {
        client.release();
      }
    })();
  };

  const ROLE_SQL = 'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user';
  const flags = async (q: (sql: string) => Promise<{ rows: Array<{ rolsuper: boolean; rolbypassrls: boolean }> }>): Promise<RoleFlags> => {
    try { return (await q(ROLE_SQL)).rows[0] ?? null; } catch { return null; }
  };
  readDbRoles = async () => ({
    app: await flags((sql) => rawQuery(sql)),
    system: systemPool ? await flags((sql) => systemPool.query(sql)) : null,
  });

  p.end = async () => {
    await Promise.all([rawEnd(), systemPool?.end()]);
  };
}
