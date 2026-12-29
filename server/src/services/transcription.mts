import { logger } from '../utils/logger.mts';
import { runAsSystem } from '../db/userContext.mts';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * ★ ffmpeg は非同期で待つ (改善ループ 10 回目の D、2026-10-23)。以前は execFileSync で、
 *   20 分の動画の音声抜き出し (数十秒) の間、本体の全員のチャットが止まっていた。
 *   時間切れは、Whisper の上限 (25MB ≒ 20 分) の動画を抜き出すのに十分な長さ。固まった ffmpeg は殺す
 */
const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 5 * 60_000;

/** 一時ファイルを消す。★ 失敗しても投げない (掃除の失敗で、文字起こしの失敗の記録が飛ばないように) */
function removeTempQuietly(p: string | null): void {
  if (!p) return;
  try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (err) {
    logger.warn(`[transcribe] 一時ファイルを消せませんでした: ${p} (${errorText(err)})`);
  }
}
import OpenAI from 'openai';
import { pool } from '../db/pool.mts';
import { formatTranscription } from './formatting.mts';
import { loadGuideline, buildWhisperPrompt, buildGlossary, buildVocabularyTerms, isWhisperPromptHallucination, getTranscriptionMode } from './transcriptionConfig.mts';
import { transcribeAudio } from './sttBackend.mts';
import { fireWebhooks } from './webhook.mts';
import type { Server } from 'socket.io';
import { errorText } from '../utils/logFormat.mts';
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

// #284 (2026-05-25): default を gpt-4o-mini-transcribe に切替。
// 理由: gpt-4o-transcribe は無音/ノイズに「業務無線文を組み立てる幻覚」(= prompt-conditioned
// content hallucination) を出し、既存フィルタ isWhisperPromptHallucination() をすり抜けていた。
// gpt-4o-mini-transcribe は同条件で「prompt をそのまま返す」(= prompt echo) ため、既存フィルタが
// 捕捉して空化できる。3 モデル比較実験 (捏造6件+正常15件) で:
//   - 捏造6/6 が既存フィルタで空化、正常15/15 は誤って空化されず文字起こし継続
//   - トレードオフ: 固有名詞の崩れ方が変わる (mini はカナ/別字になりやすい)、organon 名寄せ+辞書 alias でカバー
// env WHISPER_MODEL で whisper-1 / gpt-4o-transcribe にも切替可能。
// (旧 #217: gpt-4o-transcribe を default 採用していた、whisper-1 比 hallucination 軽減目的)
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'gpt-4o-mini-transcribe';
const MEDIA_ROOT = process.env.MEDIA_ROOT || path.join(import.meta.dirname, '../../../media');

/** messages テーブルの sender 参照行 */
interface SenderRow {
  sender_id: string;
}

export interface TranscribeMessageOptions {
  /** Socket.IO instance (null で emit 抑制、Bot endpoint 用) */
  io?: Server | null;
  roomId?: string | null;
  /** voice_transcriptions の対象 version (#216 retranscribe 用、default=1 で初回 upload と互換) */
  version?: number;
  /** video 入力なら ffmpeg -vn で audio 抽出を強制 */
  isVideo?: boolean;
  /** webhook payload の type ('voice' | 'video' | 'audio') */
  messageType?: string;
}

/**
 * Transcribe a media message (voice / video / audio) using OpenAI Whisper API
 *
 * Video の場合は ffmpeg -vn で audio 抽出 (16kHz mono opus 24k) してから Whisper に送る。
 * Whisper API の 25MB 上限内に大半の動画を収められる。
 *
 * @param messageId
 * @param filePath - MEDIA_ROOT 相対 path
 * @param options
 */
async function transcribeMessage__inner(
  messageId: string,
  filePath: string,
  options: TranscribeMessageOptions = {},
): Promise<string | null> {
  const {
    io = null,
    roomId = null,
    version = 1,
    isVideo = false,
    messageType = 'voice',
  } = options;
  const fullPath = path.join(MEDIA_ROOT, filePath);
  let tempPath: string | null = null;

  try {
    // Update status to transcribing
    await pool.query(
      `UPDATE voice_transcriptions SET status = 'transcribing' WHERE message_id = $1 AND version = $2`,
      [messageId, version]
    );

    // Notify clients (io が null の場合 emit skip = Bot endpoint 経由など headless 経路)
    if (io && roomId) {
      io.to(roomId).emit('voice:status', { message_id: messageId, status: 'transcribing' });
    }

    let inputPath = fullPath;
    let ext: string;

    if (isVideo) {
      // Video: ffmpeg -vn で audio 抽出 (Whisper API 25MB 上限対策)
      // mp3 VBR -q:a 4 ≈ 128kbps、1 時間で ~58MB だが Whisper API は最大 25MB なので
      // ~20 分動画まで対応。長尺は将来 chunk 分割で対応 (out of scope for Phase 1)。
      // codec=mp3 で Windows ffmpeg 標準ビルド互換 (libopus は build-dependent)
      tempPath = path.join(path.dirname(fullPath), `tealus-stt-${messageId}-v${version}.mp3`);
      try {
        // ★ #561 引数は配列で渡す (コマンドを 1 本の文字列に組み立てない。thumbnail.mts と同じ)
        await execFileAsync(
          'ffmpeg', ['-i', fullPath, '-y', '-vn', '-ar', '16000', '-ac', '1', '-q:a', '4', tempPath],
          { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }  // 失敗時は e.stderr に残る (debug 用)
        );
        inputPath = tempPath;
        ext = 'mp3';
        const audioSize = fs.statSync(tempPath).size;
        logger.info(`[transcribe] video audio extracted: ${path.basename(tempPath)} (${audioSize} bytes)`);
        if (audioSize > 25 * 1024 * 1024) {
          throw new Error(`Extracted audio (${(audioSize / 1024 / 1024).toFixed(1)}MB) exceeds Whisper API 25MB limit. Video too long, chunk split needed (future work).`);
        }
      } catch (e) {
        removeTempQuietly(tempPath);   // ★ 殺した直後の ffmpeg がまだ掴んでいると Windows で EBUSY。元のエラーを上書きしない
        tempPath = null;
        const message = errorText(e);
        const stderrRaw = (e as { stderr?: Buffer | string }).stderr;
        const stderr = stderrRaw ? stderrRaw.toString() : '';
        const stderrTail = stderr ? `\nffmpeg stderr (last 500 chars): ${stderr.slice(-500)}` : '';
        throw new Error(`ffmpeg video → audio extraction failed: ${message}${stderrTail}`);
      }
    } else {
      // Voice / Audio: detect format, fallback to mp3 conversion if unknown
      // file-type は ESM 専用 package のため動的 import を維持 (Jest の CJS transform で静的 import が壊れる)
      const { fileTypeFromFile } = await import('file-type');
      const fileInfo = await fileTypeFromFile(fullPath);
      ext = fileInfo ? fileInfo.ext : path.extname(fullPath).replace('.', '') || 'webm';
      const whisperFormats = ['flac', 'm4a', 'mp3', 'mp4', 'mpeg', 'mpga', 'oga', 'ogg', 'wav', 'webm'];
      if (!whisperFormats.includes(ext)) ext = 'webm';

      if (!fileInfo) {
        tempPath = fullPath + '.converted.mp3';
        try {
          await execFileAsync('ffmpeg', ['-i', fullPath, '-y', '-q:a', '2', tempPath], { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });   // ★ #561
          inputPath = tempPath;
          ext = 'mp3';
        } catch (e) {
          removeTempQuietly(tempPath);   // ★ 殺した直後の ffmpeg がまだ掴んでいると Windows で EBUSY。元のエラーを上書きしない
          tempPath = null;
        }
      }
    }

    // 音声 -> raw text。★ 2 軸を直交させる (Day48):
    //   軸1 補正ステージ = TRANSCRIPTION_MODE: legacy(vocab-inject + 現行整形、出力完全同一=後方互換)
    //                                         / organon(vocab-inject 無し + organon 補正段)
    //   軸2 STT エンジン = STT_BACKEND: openai(Whisper、既定・GPU不要) / local(Qwen) / 将来の別エンジン
    // → organon 補正段は STT エンジンに依存せず効く (Exp9: Whisper生 + organon補正 = legacy比 +3)。
    //   Qwen は「訂正可能な誤り方」で更に上を取る品質アップグレード (Exp6)、GPU があれば STT_BACKEND=local。
    //   organon は「音響stageのbias」でなく「補正stageの知識源」で効かせるので vocab prompt / glossary は渡さない。
    //   ★ 例外 (#424): gemini backend だけは organon モードでも vocabTerms (音響段語彙) を渡す。
    //     2026-09-07 実測 (37 便): 語彙なし 47% / 語彙 286 語 85% / 現行 50% — +35pt は全部
    //     音響段語彙から来ており、補正段では構造的に届かない (崩れが正当な語になると補正段は触れない)。
    //     openai / local 経路の挙動は従来どおり (vocabTerms は gemini 分岐しか読まない)。
    const guideline = loadGuideline();
    const mode = getTranscriptionMode();
    const isOrganon = mode === 'organon';
    const whisperPrompt = isOrganon ? null : buildWhisperPrompt(guideline, WHISPER_MODEL);
    let rawText = await transcribeAudio({
      inputPath,
      ext,
      whisperPrompt,
      model: WHISPER_MODEL,
      glossary: isOrganon ? '' : buildGlossary(guideline),
      vocabTerms: buildVocabularyTerms(guideline),   // ★ モード無関係 (上の例外コメント参照)
      videoAudio: isVideo,                           // ★ 動画抽出音声は gemini 対象外 (#424、未測定)
      // backend は指定しない = 両モードとも STT_BACKEND env を尊重 (軸2 を独立させる)。
      openaiClient: openai,
    });
    const trimmedRaw = rawText.trim();

    // Bug 1 fix: Whisper prompt hallucination 検出 (#269 follow-up、5/12 user 発見)
    // 無音 / ノイズ / 短すぎる発話で Whisper が prompt を echo して返す既知挙動。
    // raw_text が prompt 自体 / 冒頭部分と一致なら effective empty として扱う。
    if (isWhisperPromptHallucination(trimmedRaw, whisperPrompt)) {
      logger.info(`[transcribe] Whisper prompt hallucination detected: raw_text matched prompt for message ${messageId} (raw="${trimmedRaw.slice(0, 50)}...")`);
      rawText = '';
    }

    // Save raw_text (effective、hallucination の場合は空)
    await pool.query(
      `UPDATE voice_transcriptions SET raw_text = $1 WHERE message_id = $2 AND version = $3`,
      [rawText, messageId, version]
    );

    // Notify clients with raw text while formatting continues
    emitVoiceTranscription(io, roomId, {
      message_id: messageId,
      status: 'formatting',
      raw_text: rawText,
    });

    // Cleanup temp file
    removeTempQuietly(tempPath);   // ★ 殺した直後の ffmpeg がまだ掴んでいると Windows で EBUSY。元のエラーを上書きしない
    tempPath = null;

    // Bug 2 fix: 短い raw_text の AI 整形 skip (#269 follow-up、5/12 user 発見)
    // AI 整形 (gpt-4o-mini) が短い / 断片的な raw_text を「意味なし」と判断して
    // 空文字を返してしまう挙動が観測された。例 (架空): "甲さん、乙です。" → ""
    // 短い raw_text は raw_text そのまま formatted_text として採用、AI 整形 skip。
    const MIN_FORMATTING_LENGTH = 10;
    if (!rawText) {
      // hallucination または genuinely empty → status='done', formatted_text=''
      await pool.query(
        `UPDATE voice_transcriptions SET status = 'done', formatted_text = '' WHERE message_id = $1 AND version = $2`,
        [messageId, version]
      );
      emitVoiceTranscription(io, roomId, {
        message_id: messageId, status: 'done',
        raw_text: '', formatted_text: '', version,
      });
    } else if (rawText.length < MIN_FORMATTING_LENGTH) {
      // 短い: AI 整形 skip、raw_text を formatted_text に採用
      logger.info(`[transcribe] short raw_text (${rawText.length} chars), skipping AI formatting for message ${messageId}`);   // 文字起こしの全文は書かない (改善ループ 155)
      // ★ docs/15 §3.5: 聞き違いの機械の直しは formatted_text の側だけ (raw_text はそのまま残す)
      const formattedText = fixFormattedText(messageId, rawText);
      await pool.query(
        `UPDATE voice_transcriptions SET status = 'done', formatted_text = $1 WHERE message_id = $2 AND version = $3`,
        [formattedText, messageId, version]
      );
      emitVoiceTranscription(io, roomId, {
        message_id: messageId, status: 'done',
        raw_text: rawText, formatted_text: formattedText, version,
      });
      // Webhook (roomId なしなら fire skip)
      if (roomId) {
        const msgRes = await pool.query<SenderRow>('SELECT sender_id FROM messages WHERE id = $1', [messageId]);
        fireWebhooks('voice.transcription_completed', roomId, {
          room: { id: roomId },
          message: { id: messageId, type: messageType, sender: { id: msgRes.rows[0]?.sender_id } },
          transcription: { raw_text: rawText, formatted_text: formattedText },
        });
      }
    } else {
      // 通常: AI formatting (mode を渡す: organon なら organon 補正段、legacy なら現行整形)
      await formatTranscription(messageId, rawText, io, roomId, version, messageType, mode);
    }

    return rawText;
  } catch (err) {
    logger.error('Transcription error:', err);
    // Cleanup temp file on error
    removeTempQuietly(tempPath);   // ★ 殺した直後の ffmpeg がまだ掴んでいると Windows で EBUSY。元のエラーを上書きしない

    await pool.query(
      `UPDATE voice_transcriptions SET status = 'error' WHERE message_id = $1 AND version = $2`,
      [messageId, version]
    );

    if (io && roomId) {
      io.to(roomId).emit('voice:status', { message_id: messageId, status: 'error' });
    }

    return null;
  }
}

/**
 * Legacy alias for transcribeMessage (voice 専用 signature 互換、既存 call site 用)
 * 新規 caller は transcribeMessage を直接使うこと。
 */
async function transcribeVoiceMessage__inner(
  messageId: string,
  filePath: string,
  io: Server | null | undefined,
  roomId: string | null,
  version: number = 1,
): Promise<string | null> {
  return transcribeMessage(messageId, filePath, { io, roomId, version, isVideo: false, messageType: 'voice' });
}

// ─── #673 RLS (docs/17 §3.4): 他人の行を読む・書く知らせは、人のいない仕事の口座で流す ───
export function transcribeMessage(...args: Parameters<typeof transcribeMessage__inner>): ReturnType<typeof transcribeMessage__inner> { return runAsSystem(() => transcribeMessage__inner(...args)); }
export function transcribeVoiceMessage(...args: Parameters<typeof transcribeVoiceMessage__inner>): ReturnType<typeof transcribeVoiceMessage__inner> { return runAsSystem(() => transcribeVoiceMessage__inner(...args)); }
