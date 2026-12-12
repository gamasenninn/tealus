import { getIo } from '../io-registry.mts';
import { logger } from '../utils/logger.mts';
import * as E from '../constants/errors.mts';
import express from 'express';
import type { Request, Response } from 'express';
import { pool } from '../db/pool.mts';
import { authenticate } from '../middleware/auth.mts';
import { learnFromEdit } from '../services/dictionaryLearner.mts';
import { transcribeVoiceMessage } from '../services/transcription.mts';
import { isUuid, badIdMessage } from '../utils/uuid.mts';
import { isGuest, canEditTranscription } from '../utils/permissions.mts';
import { MAX_CONTENT_LENGTH, contentTooLongMessage } from '../services/messageTypes.mts';
import { errorText } from '../utils/logFormat.mts';
import { emitVoiceTranscription } from '../services/voiceTranscriptionEvent.mts';
import { insertTranscriptionVersion } from '../services/transcriptionVersions.mts';
import { isRoomMember } from '../services/roomMembership.mts';
import { getLatestTranscription } from '../services/transcriptionLatest.mts';

export const router = express.Router({ mergeParams: true });

// ★ #543 メッセージの ID の形を、どの口でも最初に確かめる (壊れた ID は DB の変換で落ちて 500 になっていた)
router.use((req, res, next) => {
  const id = (req.params as { id?: string }).id;
  if (!isUuid(id)) { res.status(400).json({ error: badIdMessage(String(id)) }); return; }
  next();
});

/** messages + rooms JOIN で編集権限判定に使う行 */
interface VoiceMessageRow {
  sender_id: string;
  room_id: string;
  allow_member_transcription_edit: boolean;
  sender_is_bot: boolean;
}

/**
 * 手直し (PUT) とやり直し (retranscribe) の前置き: 音声があるか・今その部屋にいるか・直してよい人か。
 * ★ リファクタリングループ 4 (11-30): 以前は同じ問い合わせと確かめを 2 か所に写していた (判定の関数だけ 1 つにしてあった)。
 *   断りの文面は口ごとの言葉 (verb) だけ変える
 */
async function loadEditableVoice(messageId: string, user: NonNullable<Request['user']>, verb: '編集' | '再文字起こし'):
  Promise<{ room_id: string } | { status: 403 | 404; error: string }> {
  const msgResult = await pool.query<VoiceMessageRow>(
    // ★ #522 消した音声は「無い」と同じに扱う (手直し・やり直しで消した後も中身を作れていた)
    'SELECT m.sender_id, m.room_id, r.allow_member_transcription_edit, COALESCE(su.is_bot, false) AS sender_is_bot FROM messages m JOIN rooms r ON r.id = m.room_id LEFT JOIN users su ON su.id = m.sender_id WHERE m.id = $1 AND m.type = $2 AND NOT m.is_deleted',
    [messageId, 'voice']
  );
  if (msgResult.rows.length === 0) return { status: 404, error: 'メッセージが見つかりません' };
  const { sender_id, room_id, allow_member_transcription_edit, sender_is_bot } = msgResult.rows[0];

  // ★ 送り手本人も、今その部屋のメンバーのときだけ (2026-10-02、利用者判断)。
  //   以前は送り手なら部屋を抜けた後も直せた (履歴は読めないのに)。文字の投稿の編集 (requireMember) と揃える
  if (!(await isRoomMember(room_id, user.id))) return { status: 403, error: `ルームメンバーのみ${verb}できます` };

  // 送り手以外は、ルームの設定でメンバーの編集が許されているときだけ
  // ★ ただし機械 (is_bot) が送った音声はメンバーなら直せる (2026-10-24 小野さん判断、docs/02。送り手が機械だと誰も直せなかった)
  // ★ ゲストは機械の音声でも直せない (セキュリティチェックループの L、2026-10-27)。ゲストの原則「招かれた部屋の中だけ」(#282) の上でも、
  //   直した文は辞書の自己成長と手直しの台帳に流れるため
  // ★ ゲストは部屋の設定がオンでも、他の人の音声を直せない (2026-10-27 小野さん判断、L の続き)。
  //   L は設定がオフの部屋だけで、オンの部屋ではゲストが誰の分でも直せた (辞書と台帳に流れる理由はオンでも同じ)
  // ★ 判定は canEditTranscription 1 つ (改善ループ 68)
  if (!canEditTranscription({ isOwn: sender_id === user.id, isGuest: isGuest(user), allowMemberEdit: !!allow_member_transcription_edit, senderIsBot: !!sender_is_bot })) {
    return { status: 403, error: `送信者のみ${verb}できます` };
  }
  return { room_id };
}

/**
 * PUT /api/messages/:id/transcription
 * Edit transcription text (sender only)
 */
router.put('/', authenticate, async (req, res) => {
  const messageId = req.params.id as string;   // 親ルーターの :id (mergeParams。単一なので常に string)
  const userId = req.user!.id;
  const { text } = req.body;

  if (!text || !text.trim()) {
    return res.status(400).json({ error: 'テキストは必須です' });
  }
  // ★ 本文と同じ上限 (改善ループ 17 回目)。手直しは台帳 (message_edits) と辞書の自己成長に流れる
  if (typeof text === 'string' && text.length > MAX_CONTENT_LENGTH) return res.status(400).json({ error: contentTooLongMessage(text.length) });

  try {
    const gate = await loadEditableVoice(messageId, req.user!, '編集');
    if ('error' in gate) return res.status(gate.status).json({ error: gate.error });
    const { room_id } = gate;

    // Get raw_text + prior formatted_text from latest version
    const latestRow = await getLatestTranscription(messageId);
    const rawText = latestRow?.raw_text || '';
    const priorFormatted = latestRow?.formatted_text || '';

    // ★ 最新の版と同じ文なら版を積まない (2026-10-16)。積むと edited_by が付き、
    //   「人が直した」印 (手直しの台帳・辞書の学習・宛名の候補) を無変更の保存が作る。
    //   画面 (VoiceEditModal) も同じ文なら送らないが、表示が古いまま保存されると届く (30 日で 4 件)
    if (latestRow && priorFormatted.trim() === text.trim()) {
      // ★ 返す列は前と同じ (message_id・version・raw_text・formatted_text・status)。同じ行をもう一度引いていたのをやめた
      return res.json({ transcription: latestRow });
    }

    // 新しい版を積む (版の数え方は services/transcriptionVersions の 1 か所)
    const transcription = await insertTranscriptionVersion(messageId, { status: 'done', editedBy: userId, rawText, formattedText: text.trim() });

    // #327 自己成長: 人間編集(AI版→人間版)から garble→term を学習し辞書テーブルを育てる。
    // fire-and-forget（応答をブロックしない・失敗は編集を妨げない）。
    learnFromEdit({ priorFormatted, newFormatted: text.trim() })
      // 発火を常に記録 (learned=0 でも「届いた+ゲート棄却」と「不発」を log で区別する)
      // ★ #371 棄却は理由別に出す。1 つのカウンタでは「何を直せば拾えるか」が読めない
      //   (実測: 抽出 146 のうち 118 = 80.8% が gate-rejected だが内訳が不明だった)
      .then((r) => {
        const by = r.gateRejectedBy;
        const detail = r.gateRejected
          ? ` (モーラ数 ${by.moras} / 音韻 ${by.phonetic} / term不在 ${by.noTerm})`
          : '';
        logger.info(`[dictionary] edit ${messageId}: extracted ${r.extracted} → +${r.promoted} active / +${r.pending} pending / ${r.gateRejected} gate-rejected${detail}`);
        // ★ 件数だけでは「読み誤りで落ちたか、本当に音が遠いか」が区別できない (#371)。
        //   実例: 終礼 を pykakasi が「おわりれい」と訓読みし、修繕(しゅうぜん) との距離が
        //   1.00 になって棄却。正しい「しゅうれい」なら 0.50 = ちょうど通過だった。
        for (const x of r.gateRejections) {
          const metric = x.reason === 'moras' ? `${x.moras} モーラ` : `距離 ${x.distance.toFixed(2)}`;
          logger.info(`[dictionary] gate-reject ${x.reason}: 「${x.garble}」(${x.garbleReading}) → 「${x.term}」(${x.termReading}) ${metric}`);
        }
        // ★ 受理側も同じ粒度で残す (#371)。棄却だけだと「絞りを足したら何を失うか」が測れず、
        //   片側の数字だけで「N 件消える」と言うことになる。term のモーラ数まで出すのは、
        //   実測で棄却の 44% が 2 モーラの term への誤ペアだったため (絞りの費用をここで測る)。
        for (const x of r.accepted) {
          logger.info(`[dictionary] gate-accept ${x.status}: 「${x.garble}」(${x.garbleReading}) → 「${x.term}」(${x.termReading}) 距離 ${x.distance.toFixed(2)} / term ${x.termMoras} モーラ`);
        }
      })
      .catch((err: unknown) => logger.warn(`[dictionary] learnFromEdit failed for ${messageId}: ${errorText(err)}`));

    // Broadcast update
    emitVoiceTranscription(getIo(), room_id, {
      message_id: String(messageId),
      status: 'done',
      raw_text: rawText,
      formatted_text: text.trim(),
      version: transcription.version,
    });

    res.json({ transcription });
  } catch (err) {
    logger.error('Transcription edit error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/** 編集履歴 1 行 (users JOIN で編集者名付き) */
interface TranscriptionHistoryRow {
  message_id: string;
  version: number;
  raw_text: string | null;
  formatted_text: string | null;
  status: string;
  edited_by: string | null;
  created_at: Date;
  edited_by_name: string | null;
}

/**
 * GET /api/messages/:id/transcription/history
 * Get transcription edit history (room members only)
 */
router.get('/history', authenticate, async (req, res) => {
  const messageId = req.params.id;
  const userId = req.user!.id;

  try {
    // Check message exists and user is room member
    const msgResult = await pool.query<{ room_id: string }>(
      // ★ #522 消した音声の履歴は返さない (メンバーなら誰でも読めるので、消した中身を読む口になっていた)
      'SELECT room_id FROM messages WHERE id = $1 AND NOT is_deleted',
      [messageId]
    );
    if (msgResult.rows.length === 0) {
      return res.status(404).json({ error: 'メッセージが見つかりません' });
    }

    if (!(await isRoomMember(msgResult.rows[0].room_id, userId))) {
      return res.status(403).json({ error: 'このルームにアクセスする権限がありません' });
    }

    const result = await pool.query<TranscriptionHistoryRow>(
      `SELECT vt.message_id, vt.version, vt.raw_text, vt.formatted_text, vt.status, vt.edited_by, vt.created_at,
              u.display_name AS edited_by_name
       FROM voice_transcriptions vt
       LEFT JOIN users u ON u.id = vt.edited_by
       WHERE vt.message_id = $1
       ORDER BY vt.version DESC`,
      [messageId]
    );

    res.json({ history: result.rows });
  } catch (err) {
    logger.error('Transcription history error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});

/**
 * POST /api/messages/:id/transcription/retranscribe
 * Retry transcription (creates new version with status='pending')
 * #216: Whisper 失敗時の再実行機能
 */
router.post('/retranscribe', authenticate, async (req: Request, res: Response) => {
  // 親ルーターの :id (mergeParams)。express 5 の型は string | string[] だが単一パラメータなので常に string
  const messageId = req.params.id as string;
  const userId = req.user!.id;

  try {
    // 手直し (PUT) と同じ確かめ (loadEditableVoice)
    const gate = await loadEditableVoice(messageId, req.user!, '再文字起こし');
    if ('error' in gate) return res.status(gate.status).json({ error: gate.error });
    const { room_id } = gate;

    // Get audio file path from message_media
    const mediaResult = await pool.query<{ file_path: string }>(
      'SELECT file_path FROM message_media WHERE message_id = $1 LIMIT 1',
      [messageId]
    );
    if (mediaResult.rows.length === 0) {
      return res.status(404).json({ error: '音声ファイルが見つかりません' });
    }
    const filePath = mediaResult.rows[0].file_path;

    // ★ 改善ループ 160: 最新の版がまだ途中なら断る (押し直しで外部の文字起こしが並び、版の順も乱れる)。
    //   10 分以上途中のままの版は止まったとみなす (やり直しは失敗から戻るための口なので、止まった版で塞がない)
    const busy = await pool.query(
      `SELECT 1 FROM voice_transcriptions
        WHERE message_id = $1 AND version = (SELECT max(version) FROM voice_transcriptions WHERE message_id = $1)
          AND status IN ('pending', 'transcribing', 'formatting') AND created_at > now() - interval '10 minutes'`,
      [messageId],
    );
    if (busy.rows.length > 0) return res.status(409).json({ error: 'いま文字起こしの途中です。終わってからやり直してください' });

    // 新しい版を pending で積む (edited_by = 頼んだ人)
    const newVersion = (await insertTranscriptionVersion(messageId, { status: 'pending', editedBy: userId })).version;

    // Respond immediately (async transcription kicks off)
    res.status(202).json({
      message_id: messageId,
      version: newVersion,
      status: 'pending',
    });

    // Async transcription on the new version
    const io = getIo();
    transcribeVoiceMessage(messageId, filePath, io, room_id, newVersion).catch(err => {
      logger.error('Retranscribe error:', err);
    });
  } catch (err) {
    logger.error('Retranscribe error:', err);
    res.status(500).json({ error: E.SERVER_ERROR });
  }
});
