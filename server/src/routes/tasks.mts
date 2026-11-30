/**
 * タスク一覧 (docs/16、#661)。
 *   本人の口  /api/tasks       — 自分の一覧を読む・足す・直す・消す
 *   AI の口   /api/bot/tasks   — 頼んだ人 (X-Tealus-Requester) の一覧を読む・足す・直す。★ 済みにしない・消さない (§4.3)
 * 中身は services/taskRepo.mts。テスト: __tests__/integration/tasks.test.mts
 */
import express, { type Request, type Response } from 'express';
import { logger } from '../utils/logger.mts';
import * as E from '../constants/errors.mts';
import { authenticate } from '../middleware/auth.mts';
import { readRequester, requesterOf } from '../services/requesterScope.mts';
import { listTasks, listSharedTasks, getTask, createTask, updateTask, deleteTask, TaskInputError } from '../services/taskRepo.mts';
import { isGuest } from '../utils/permissions.mts';
import { isUuid } from '../utils/uuid.mts';
import { pool } from '../db/pool.mts';

/**
 * ★ お客様 (guest) は使えない (11-27 ブラウザの試験で、お客様の口座でも呼べた)。段階 1 は社員本人の一覧だけ (docs/16 §4.1・§7)。
 *   画面はお客様にボタンを出していないが、口が開いていると一覧を作れてしまう
 */
const GUEST_REFUSED = 'お客様の口座ではタスクを使えません';

function fail(res: Response, err: unknown, where: string): Response {
  if (err instanceof TaskInputError) return res.status(err.status).json({ error: err.message });
  logger.error(`[tasks] ${where} error:`, err);
  return res.status(500).json({ error: E.SERVER_ERROR });
}

const q = (v: unknown) => (typeof v === 'string' ? v : undefined);

// ============================================
// 本人の口
// ============================================
export const router = express.Router();
router.use(authenticate);
router.use((req: Request, res: Response, next) => {
  if (isGuest(req.user)) return res.status(403).json({ error: GUEST_REFUSED });
  next();
});

router.get('/', async (req, res) => {
  try {
    res.json({ tasks: await listTasks(req.user!.id, { status: q(req.query.status), roomId: q(req.query.room_id) }) });
  } catch (err) { fail(res, err, 'list'); }
});

// ★ 共有されたもの (docs/16 §7.1): 自分が入っている部屋の、他人が共有したタスク。見るだけ
router.get('/shared', async (req, res) => {
  try {
    res.json({ tasks: await listSharedTasks([req.user!.id], { roomId: q(req.query.room_id), excludeOwner: req.user!.id }) });
  } catch (err) { fail(res, err, 'shared list'); }
});

router.post('/', async (req, res) => {
  try {
    res.status(201).json({ task: await createTask(req.user!.id, req.user!.id, req.body ?? {}) });
  } catch (err) { fail(res, err, 'create'); }
});

router.patch('/:taskId', async (req, res) => {
  try {
    const task = await updateTask(req.params.taskId, req.user!.id, req.user!.id, req.body ?? {});
    if (!task) return res.status(404).json({ error: 'タスクが見つかりません' });
    res.json({ task });
  } catch (err) { fail(res, err, 'update'); }
});

router.delete('/:taskId', async (req, res) => {
  try {
    if (!(await deleteTask(req.params.taskId, req.user!.id))) return res.status(404).json({ error: 'タスクが見つかりません' });
    res.json({ success: true });   // ★ 204 (本文なし) は画面の api.request が読めない
  } catch (err) { fail(res, err, 'delete'); }
});

// ============================================
// AI の口 (誰の一覧かは頼んだ人で決める)
// ============================================
export const botRouter = express.Router();
botRouter.use(authenticate);
botRouter.use(readRequester);
/**
 * ★ 機械の口座だけ。印 (X-Tealus-Requester) は自己申告なので、人の口座が付けると他人の一覧に書けてしまう
 * ★ 印が無ければ断る (誰の一覧に書くかが決まらない。bot の他の口と違い「印が無ければ今までどおり」にしない)
 */
botRouter.use((req: Request, res: Response, next) => {
  if (!req.user?.is_bot) return res.status(403).json({ error: 'この口は機械の口座だけが使えます' });
  if (!requesterOf(res)) return res.status(400).json({ error: '誰のタスクか (X-Tealus-Requester) が要ります' });
  next();
});

const AI_NO_SHARE = 'AI は共有の印を付けたり外したりできません (何を共有するかは本人が決めます)。共有したほうがよさそうなら、ひとこと (note) に書いてください';
// ★ 頼んだ人がお客様なら断る (お客様の一覧に AI が書かない)。印の人が居ないとき・無効・機械の口座も断る (改善ループ 146・147)
botRouter.use(async (_req: Request, res: Response, next) => {
  try {
    const { rows } = await pool.query<{ role: string; is_active: boolean; is_bot: boolean }>(
      'SELECT role, is_active, is_bot FROM users WHERE id = $1', [requesterOf(res)]);
    // ★ 改善ループ 147: 頼んだ人が居ないときも断る (足すときに owner の外部キーで 500 だった。一覧は空で返っていた)
    if (!rows[0]) return res.status(403).json({ error: '頼んだ人が見つかりません' });
    if (isGuest(rows[0])) return res.status(403).json({ error: GUEST_REFUSED });
    // ★ 改善ループ 146: 頼んだ人が無効にした口座・機械の口座なら断る (タスクは人のもの。以前は role しか見ていなかった)
    if (!rows[0].is_active || rows[0].is_bot) return res.status(403).json({ error: '頼んだ人の一覧には書けません (無効な口座か機械の口座です)' });
    next();
  } catch (err) { fail(res, err, 'bot requester'); }
});

/**
 * ★ 部屋の共有タスク (docs/16 §8-8 の 3、11-30 利用者「見せる (読むだけ)」)。部屋の指定が要る。
 *   AI と頼んだ人の両方がその部屋にいるときだけ (AI の答えを通して、頼んだ人の入っていない部屋の中身を見せない)
 *   ★ 頼んだ人の確かめ (お客様・無効・機械を断る) の後に置く
 */
botRouter.get('/shared', async (req, res) => {
  const roomId = q(req.query.room_id);
  if (!roomId) return res.status(400).json({ error: 'どの部屋の共有タスクか (room_id) が要ります' });
  if (!isUuid(roomId)) return res.status(400).json({ error: 'room_id が ID の形ではありません' });
  try {
    const { rows } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM room_members WHERE room_id = $1 AND user_id = ANY($2::uuid[])',
      [roomId, [req.user!.id, requesterOf(res)]]);
    if (rows[0].n < 2) return res.status(403).json({ error: 'この部屋の共有タスクは読めません (AI と頼んだ人の両方がその部屋にいるときだけ)' });
    res.json({ tasks: await listSharedTasks([req.user!.id, requesterOf(res)!], { roomId }) });
  } catch (err) { fail(res, err, 'bot shared list'); }
});

botRouter.get('/', async (req, res) => {
  try {
    res.json({ tasks: await listTasks(requesterOf(res)!, { status: q(req.query.status), roomId: q(req.query.room_id) }) });
  } catch (err) { fail(res, err, 'bot list'); }
});

const AI_NO_HOLD = 'AI は保留に入れたり出したりできません (保留にするかは本人が決めます)。保留にしたほうがよさそうなら、ひとこと (note) に書いてください';

botRouter.post('/', async (req, res) => {
  try {
    const { status: _ignored, ai_suggests_done: _ai, ...input } = (req.body ?? {}) as Record<string, unknown>;   // 足すときは open から
    if (input.section === 'held') return res.status(400).json({ error: AI_NO_HOLD });
    if (input.shared !== undefined) return res.status(400).json({ error: AI_NO_SHARE });
    res.status(201).json({ task: await createTask(requesterOf(res)!, req.user!.id, input) });
  } catch (err) { fail(res, err, 'bot create'); }
});

botRouter.patch('/:taskId', async (req, res) => {
  try {
    if ((req.body ?? {}).status !== undefined) {
      return res.status(400).json({ error: 'AI は状態を変えられません。済んだと思ったら ai_suggests_done: true を付けてください (済みにするのは本人)' });
    }
    // ★ 共有は人の判断 (docs/16 §7.1 の 3、11-30)
    if ((req.body ?? {}).shared !== undefined) return res.status(400).json({ error: AI_NO_SHARE });
    // ★ 保留は人の判断 (docs/16 §4.2、11-28)。AI は保留に入れない・保留から出さない
    const section = (req.body ?? {}).section;
    if (section === 'held') return res.status(400).json({ error: AI_NO_HOLD });
    if (section !== undefined) {
      const cur = await getTask(req.params.taskId, requesterOf(res)!);
      if (cur?.section === 'held') return res.status(400).json({ error: AI_NO_HOLD });
    }
    const task = await updateTask(req.params.taskId, requesterOf(res)!, req.user!.id, req.body ?? {});
    if (!task) return res.status(404).json({ error: 'タスクが見つかりません' });
    res.json({ task });
  } catch (err) { fail(res, err, 'bot update'); }
});
