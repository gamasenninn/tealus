import { logger } from '../utils/logger.mts';
import OpenAI from 'openai';
import { pool } from '../db/pool.mts';
import { loadGuideline, buildFormattingExtension, isMetaEmptyLiteral, getTranscriptionMode, buildOrganonCorrectionPrompt, getCorrectionModel, completionParams, videoTranscriptLooksCut, VIDEO_CUT_NOTE } from './transcriptionConfig.mts';
import { fireWebhooks } from './webhook.mts';
import { loadRoomExamplesDetailed, type LoadedRoomExamples } from './roomExamples.mts';
import type { Server } from 'socket.io';
import { emitVoiceTranscription } from './voiceTranscriptionEvent.mts';
import { fixFormattedText } from './heardFix.mts';

// ★ 時間切れはこちらで決める (改善ループ 10 回目の F)。SDK の既定は 10 分 × やり直し 2 回 = 最長 30 分で、
//   相手が固まると音声が「文字起こし中」のまま残っていた
// ★ 鍵の行が無くても起動する (2026-10-29 改善ループ 24 回目)。undefined だと SDK が import の時点で投げ、本体が起動しなかった。
//   空文字なら作るだけは通り、使ったときに失敗する (= 文字起こしが止まるだけ、.env.example の約束どおり)
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY ?? '',
  timeout: 120_000,
  maxRetries: 1,
});

const BASE_SYSTEM_PROMPT = `あなたは音声文字起こしテキストを自然な日本語に整形するアシスタントです。
以下のルールに従ってください：
- 意味を変えずに読みやすく整える
- 句読点を適切に補う
- 明らかな誤字脱字を修正する
- フィラー（えーと、あのー等）を除去する
- 元の話者の意図やニュアンスを保つ
- 過度な修飾や追加はしない
- 整形後のテキストのみを返す（説明や注釈は不要）
- 質問文はそのまま質問文として整形する（質問に回答してはいけない）
- あなたの役割は文章の整形のみ。内容への応答や補足は一切しない
- **絶対禁止**: 空文字、「空文字」「空文字列」「(空)」「内容なし」「無音」「empty」「null」「none」等のメタ表現を返してはならない。
  入力に何らかの content があれば必ず整形して返すこと。短い / 断片的な入力でも、その内容を尊重して整形する。
  「意味がない」「整形対象外」と判断して空文字やメタ表現を返してはならない。`;

function buildSystemPrompt(): string {
  const extension = buildFormattingExtension(loadGuideline());
  return extension ? `${BASE_SYSTEM_PROMPT}\n${extension}` : BASE_SYSTEM_PROMPT;
}

/**
 * 整形段の system prompt を mode で選択する (TRANSCRIPTION_MODE スパイク、Day48)。
 *   legacy  : 現行の汎用整形 + 組織固有語彙リスト (buildSystemPrompt)。出力互換。
 *   organon : organon を「補正の知識源」として使う専用 prompt (buildOrganonCorrectionPrompt)。
 *             ★ 指示はモデルの系統ごと (luna 系は別の指示)。ORGANON_AI_MODEL を替えれば指示も一緒に替わる
 */
function systemPromptForMode(mode: ReturnType<typeof getTranscriptionMode>, model: string, roomExamples: string = ''): string {
  return mode === 'organon'
    ? roomExamples + buildOrganonCorrectionPrompt(loadGuideline(), model)
    : buildSystemPrompt();
}

/**
 * 部屋の「人が直した例」(docs/15)。organon モードで TRANSCRIPTION_ROOM_EXAMPLES=1 のときだけ読む。
 * ★ 既定 OFF。OFF なら null、例が無い部屋・読み込み失敗のときは文が '' (= 指示は今と同じ)
 */
async function roomExamplesFor(mode: ReturnType<typeof getTranscriptionMode>, roomId: string | null): Promise<LoadedRoomExamples | null> {
  if (mode !== 'organon' || !roomId || process.env.TRANSCRIPTION_ROOM_EXAMPLES !== '1') return null;
  const terms = (loadGuideline().vocabulary || []).map((v) => v.term).filter(Boolean);
  return loadRoomExamplesDetailed(roomId, terms);
}

/** messages テーブルの sender 参照行 */
interface SenderRow {
  sender_id: string;
}

/**
 * Format transcribed text using AI
 * Runs asynchronously after transcription completes
 *
 * @param messageId
 * @param rawText
 * @param io - Socket.IO instance (nullable、Bot endpoint 経由など headless 経路で skip emit)
 * @param roomId
 * @param version
 * @param messageType - webhook fire 時の type ('voice' | 'video' | 'audio')
 */
export async function formatTranscription(
  messageId: string,
  rawText: string,
  io: Server | null | undefined,
  roomId: string | null,
  version: number | null = null,
  messageType: string = 'voice',
  mode: ReturnType<typeof getTranscriptionMode> = getTranscriptionMode(),
): Promise<string | null> {
  // #216: version 指定があれば対象 version、無ければ MAX(version) を使う (旧挙動互換)
  const versionWhereClause = version !== null
    ? 'AND version = $2'
    : 'AND version = (SELECT MAX(version) FROM voice_transcriptions WHERE message_id = $1)';
  try {
    // Update status to formatting
    await pool.query(
      `UPDATE voice_transcriptions SET status = 'formatting' WHERE message_id = $1 ${versionWhereClause}`,
      version !== null ? [messageId, version] : [messageId]
    );

    if (io && roomId) {
      io.to(roomId).emit('voice:status', { message_id: messageId, status: 'formatting' });
    }

    // Call AI API (mode 別モデル + モデル世代別パラメータ)
    const model = getCorrectionModel(mode);
    const loaded = await roomExamplesFor(mode, roomId);
    const roomExamples = loaded?.block || '';
    // ★ docs/15 §3.4: 例を載せた便だけ、どの選び (時刻) の例が載ったかを残す。例の id は選んだときの行にある
    if (loaded && roomExamples) {
      logger.info(`[format] message ${messageId} room ${roomId}: room examples selected ${loaded.selectedAt} (${loaded.count})`);
    }
    const response = await openai.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: systemPromptForMode(mode, model, roomExamples) },
        { role: 'user', content: rawText },
      ],
      ...completionParams(model),
    });

    let formattedText = response.choices[0].message.content!.trim();

    // Defensive layer (Bug 3 fix、#269 follow-up、5/12 user 発見):
    // AI が「空文字」「空文字列」等のメタ literal を返した場合、raw_text に fallback。
    // system prompt で禁止指示しているが、model variance 対策として post-process でも catch。
    if (isMetaEmptyLiteral(formattedText)) {
      logger.warn(`[format] AI returned meta-empty literal "${formattedText}" → fallback to raw_text for message ${messageId}`);
      formattedText = rawText;
    }
    // 完全空文字も raw_text に fallback (raw_text に内容がある場合のみ)
    if (!formattedText && rawText) {
      logger.warn(`[format] AI returned empty string but raw_text has content → fallback to raw_text for message ${messageId}`);
      formattedText = rawText;
    }
    // ★ docs/15 §3.5: organon の「聞き違い」だけを機械で行き先に直す (既定 OFF、raw_text は変えない)
    formattedText = fixFormattedText(messageId, formattedText);
    // ★ 動画の文字起こしが途中で切れていそうなら印を足す (改善ループ 38、小野さん判断 3)。
    //   整形すると自然に締まるので、印が無いと後半が無いことに気づけない
    if (messageType === 'video' && videoTranscriptLooksCut(rawText)) {
      logger.warn(`[format] video transcript looks cut at ${rawText.trim().length} chars (ends mid-sentence) for message ${messageId}`);
      formattedText += VIDEO_CUT_NOTE;
    }

    // Update transcription record (formatted_text + done)
    await pool.query(
      version !== null
        ? `UPDATE voice_transcriptions SET status = 'done', formatted_text = $1 WHERE message_id = $2 AND version = $3`
        : `UPDATE voice_transcriptions SET status = 'done', formatted_text = $1 WHERE message_id = $2 AND version = (
             SELECT MAX(version) FROM voice_transcriptions WHERE message_id = $2
           )`,
      version !== null ? [formattedText, messageId, version] : [formattedText, messageId]
    );

    emitVoiceTranscription(io, roomId, {
      message_id: messageId,
      status: 'done',
      raw_text: rawText,
      formatted_text: formattedText,
      version: version !== null ? version : 1,
    });

    // Webhook: 文字起こし完了通知 (roomId が null の場合 = headless 経路では fire しない)
    if (roomId) {
      const msgResult = await pool.query<SenderRow>('SELECT sender_id FROM messages WHERE id = $1', [messageId]);
      const senderId = msgResult.rows[0]?.sender_id;
      fireWebhooks('voice.transcription_completed', roomId, {
        room: { id: roomId },
        message: { id: messageId, type: messageType, sender: { id: senderId } },
        transcription: { raw_text: rawText, formatted_text: formattedText },
      });
    }

    return formattedText;
  } catch (err) {
    logger.error('Formatting error:', err);

    // Formatting failed — still mark as done with raw_text only
    await pool.query(
      version !== null
        ? `UPDATE voice_transcriptions SET status = 'done' WHERE message_id = $1 AND version = $2`
        : `UPDATE voice_transcriptions SET status = 'done' WHERE message_id = $1 AND version = (
             SELECT MAX(version) FROM voice_transcriptions WHERE message_id = $1
           )`,
      version !== null ? [messageId, version] : [messageId]
    );

    emitVoiceTranscription(io, roomId, {
      message_id: messageId,
      status: 'done',
      raw_text: rawText,
      formatted_text: null,
    });

    // Webhook: 文字起こし完了通知（フォーマット失敗時、roomId なしなら fire skip）
    if (roomId) {
      const msgRes = await pool.query<SenderRow>('SELECT sender_id FROM messages WHERE id = $1', [messageId]);
      fireWebhooks('voice.transcription_completed', roomId, {
        room: { id: roomId },
        message: { id: messageId, type: messageType, sender: { id: msgRes.rows[0]?.sender_id } },
        transcription: { raw_text: rawText, formatted_text: null },
      });
    }

    return null;
  }
}
