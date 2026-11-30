/**
 * 投稿に付随する処理を 1 か所から出す入口 (#383 段階 1、2026-10-01)。設計は docs/07 §5.1
 *
 * ★ 付随処理 4 つ (① 配信 / ② 通知 / ③ AI 通知 / ④ リンクプレビュー) は**どれも必須の欄**。
 *   付けないものも `{ kind: 'off', reason }` と理由を書く = 「書いていない」が「付けない」と区別できる
 *   (付け忘れ 3 件は、どれも「経路が増えたときに付随処理が一緒に増えていなかった」形だった)
 * ★ INSERT は各経路に残す (添付・サムネイル・文字起こし・LINE の保存で形が違いすぎる)
 * ★ 送る中身と待ち方は、移す前と同じにする。移す経路ごとに中身を固定するテストを先に足す
 *   (例: __tests__/socket/botMediaPostPayload.test.mts)
 * ★★ 今ある形は、移した経路が使うものだけ。新しい「付ける」形は、
 *   それを使う経路を移すときに、その経路の待ち方 (待つ / 待たない) に合わせて足す
 *   (プレビューの「付ける」形は #1 を移すときに足した、2026-10-02)
 */
import type { Server } from 'socket.io';
import { getIo } from '../io-registry.mts';
import { pushMachinePost, type MachinePost } from './machinePush.mts';
import { fireWebhooks, type WebhookPayload } from './webhook.mts';
import { sendPushToRoomMembers, type PushPayload } from './push.mts';
import { processLinkPreviews } from './linkPreview.mts';
import { ccIntakeCreated, type CcSourceMessage } from './cc/ccIntake.mts';
import { logger } from '../utils/logger.mts';
import { errorText } from '../utils/logFormat.mts';

/** 付けない、と理由つきで書く */
export interface Off {
  kind: 'off';
  reason: string;
}

/**
 * 改善ループ 148 (11-30 承認 4): 通知を何かのあとに鳴らす (今は音声の文字起こし)。
 * gate が '' (文字起こしが空 = 無音) で終われば鳴らさない。それ以外 (中身あり・null・失敗)・上限を過ぎたら鳴らす (落とさない)
 * ★ 待つのは通知だけ。配信・AI 通知は待たない
 */
export interface PushGate { gate?: Promise<unknown>; gateTimeoutMs?: number }
export const PUSH_GATE_TIMEOUT_MS = 30_000;

async function passesGate(g: PushGate): Promise<boolean> {
  if (!g.gate) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), g.gateTimeoutMs ?? PUSH_GATE_TIMEOUT_MS); });
  try {
    const v = await Promise.race([g.gate.catch(() => null), timeout]);
    return v !== '';
  } finally { if (timer) clearTimeout(timer); }
}

export interface PostEffects {
  roomId: string;
  /**
   * 配信とプレビューに使う io。省略すると getIo()。
   * ★ LINE (#13〜#18) は呼び出し側から io を渡す作り (Option D、テストで差し替える) なので、その io をそのまま通す。
   *   null なら配信しない (移す前の LINE の `if (io)` と同じ)
   */
  io?: Server | null;
  /** ① 配信 (`message:new`)。画面の更新と未読の数え直し */
  emit: Record<string, unknown>;
  /**
   * ② 通知
   *   human   … その部屋のメンバーへ鳴らす。★ 待たずに投げる (移す前の #3 と同じ。失敗は記録して続ける)
   *   machine … 部屋の管理者の設定で鳴らすか決まる (#463)。★ 待ってから戻る (移す前と同じ)
   */
  push: ({ kind: 'human'; senderId: string; payload: PushPayload } | { kind: 'machine'; post: MachinePost }) & PushGate | Off;
  /** ③ AI 通知 (`message.created`)。★ 待たずに投げる (移す前の #5 と同じ。fireWebhooks は中で失敗を握る) */
  webhook: { kind: 'on'; payload: WebhookPayload } | Off;
  /**
   * ④ リンクプレビュー。★ 待たずに投げ、失敗は捨てる (移す前の #1 と同じ。processLinkPreviews は中で失敗を記録する)
   *   text は本文そのもの (★ #1 は空白を落とす前の本文を渡している。URL の取り出しには差が出ない)
   */
  preview: { kind: 'on'; messageId: string; text: string } | Off;
}

/**
 * system メッセージ (#2 通話 / #10 #11 スタンプ / #12 入退室・権限変更 / #12' ボットの参加) の付随処理。
 * ★ 配信だけ。通知・AI 通知・プレビューは**意図して付けない** (docs/07 §3.1「スタンプ・入退室・通話でエージェントが動くのは誤り」)
 */
export const SYSTEM_MESSAGE_EFFECTS: Pick<PostEffects, 'push' | 'webhook' | 'preview'> = {
  push: { kind: 'off', reason: '意図 (docs/07 §3.1)。system メッセージでは鳴らさない' },
  webhook: { kind: 'off', reason: '意図 (docs/07 §3.1)。system メッセージでエージェントが動くのは誤り' },
  preview: { kind: 'off', reason: '意図 (docs/07 §3.1)。system メッセージに URL は入らない' },
};

export async function announcePost(e: PostEffects): Promise<void> {
  const io = e.io === undefined ? getIo() : e.io;
  // ★ push_kind: 画面の中の音をプッシュと同じ判定にそろえるため (docs/07 ②、2026-10-08)。
  //   機械の投稿かは経路ごとに決まる (LINE の文字は human、写真は machine) ので、送り手の is_bot では代わりにならない
  if (io) io.to(e.roomId).emit('message:new', { ...e.emit, push_kind: e.push.kind });
  if (e.push.kind !== 'off' && e.push.gate) {
    // ★ 改善ループ 148: 先に待つものがあれば、待ってから鳴らす (announcePost 自体は待たずに戻る)
    const p = e.push;
    void passesGate(p).then(async (ok) => {
      if (!ok) { logger.info(`push: 文字起こしが空なので鳴らしません room=${e.roomId}`); return; }
      if (p.kind === 'human') await sendPushToRoomMembers(e.roomId, p.senderId, p.payload);
      else await pushMachinePost(p.post);
    }).catch((err: unknown) => logger.warn('Push notification failed: ' + errorText(err)));
  } else if (e.push.kind === 'human') {
    // ★ 待たずに投げ、失敗 (reject) は記録して続ける。★★ 2026-10-02 まで try/catch で、reject は握れていなかった
    //   (sendPushToRoomMembers は async なので同期の例外は出ない)。LINE (#13) は移す前から .catch で捨てていた
    //   Promise.resolve で包むのは、Promise を返さない差し替え (テストの jest.fn()) でも .catch で落ちないため。呼ぶのは同期のまま
    Promise.resolve(sendPushToRoomMembers(e.roomId, e.push.senderId, e.push.payload)).catch((err: unknown) => {
      logger.warn('Push notification failed: ' + (errorText(err)));
    });
  }
  else if (e.push.kind === 'machine') await pushMachinePost(e.push.post);
  if (e.webhook.kind === 'on') {
    // ★ #650 ⑤ CC ブリッジの受け付けは ③ と同じ on/off (docs/14 §4)。CC_INTAKE=server のときだけ動く (それ以外は agent-server が webhook で受ける)。
    //   ★ fireWebhooks より先に写しを渡す (fireWebhooks は payload を後から書き換える)
    const m = e.webhook.payload.message as CcSourceMessage | undefined;
    if (m?.id && m.sender?.id) void ccIntakeCreated(e.roomId, { ...m, sender: { ...m.sender } });
    fireWebhooks('message.created', e.roomId, e.webhook.payload);
  }
  if (e.preview.kind === 'on') processLinkPreviews(e.preview.messageId, e.preview.text, io, e.roomId).catch(() => {});
}
