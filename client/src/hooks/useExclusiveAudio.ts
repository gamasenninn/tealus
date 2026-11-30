import { useEffect, useRef } from 'react';
import { isAudioHeld, notifyAudioStarted, notifyAudioStopped, subscribeAudioStarted, subscribeAudioSeek, subscribeAudioToggle } from '../utils/audioExclusive';
import type { SeekRequest } from '../utils/audioExclusive';

export interface ExclusiveAudio {
  /** <audio> に挿す ref */
  ref: React.MutableRefObject<HTMLAudioElement | null>;
  /** <audio onPlay={...}> */
  onPlay: () => void;
  /** <audio onPause={...}> */
  onPause: () => void;
}

/**
 * 標準の `<audio controls>` を 同時再生抑制の規約に参加させる (#380)。
 *
 * ```tsx
 * const ex = useExclusiveAudio(media.id);
 * <audio ref={ex.ref} onPlay={ex.onPlay} onPause={ex.onPause} controls src={...} />
 * ```
 *
 * ★ 「なぜ止まったか」を区別するのがこの hook の本体。他の再生に止められた pause で
 *   `voice:stop-continuous` を投げると、**直前に相手が取った Wake Lock を解放**して
 *   しまう (`useVoiceContinuousPlay` が started で取得・stop-continuous で解放するため)。
 *   → 他に止められた直後の pause は 1 回だけ通知を抑止する。
 *
 * @param id 再生単位で一意な識別子 (message id / media id のどちらでもよい)
 */
export function useExclusiveAudio(id: string): ExclusiveAudio {
  const ref = useRef<HTMLAudioElement | null>(null);
  // 他に止められたことによる pause かどうか。pause イベントは非同期に来るのでフラグで渡す
  const pausedByOther = useRef(false);

  useEffect(() => subscribeAudioStarted(id, () => {
    const el = ref.current;
    if (!el) return;
    pausedByOther.current = true;
    el.pause();
  }), [id]);

  // ★ シーク要求 (2026-08-29)。通話履歴の時刻タグ / 10 秒送り・戻し から呼ばれる。
  //   ★ 相対の計算をここに置くのは、currentTime を知っているのが要素を持つ側だから。
  useEffect(() => subscribeAudioSeek(id, (req: SeekRequest) => {
    const el = ref.current;
    if (!el) return;
    const apply = () => {
      // duration は metadata 前だと NaN。★ NaN と比較すると常に false になるので明示的に外す
      const dur = Number.isFinite(el.duration) ? el.duration : Infinity;
      const next = 'to' in req ? req.to : el.currentTime + req.by;
      el.currentTime = Math.min(Math.max(next, 0), dur);
    };
    // preload="metadata" なので通常は読み込み済みだが、開いた直後に押されると 0 のことがある。
    // ★ readyState 0 で currentTime を書いても効かない (実装によっては例外) ので、一度だけ待つ。
    if (el.readyState === 0) el.addEventListener('loadedmetadata', apply, { once: true });
    else apply();
  }), [id]);

  // ★ 外れるときに止める (2026-10-15)。ブラウザは画面から外した <audio> を止めないので、
  //   編集画面で前 / 次に移ると前の音声が鳴り続けた。★ 止めた pause は onPause に来ない (要素が外れた後) ので通知はしない
  // ★★ 2026-10-16: React は外すときに ref を先に null にしてから cleanup を走らせる。ref.current だけを見ると
  //   本物の <audio ref> では何も止まらなかった → 描画のたびに要素を控えておき、それを止める
  const lastEl = useRef<HTMLAudioElement | null>(null);
  useEffect(() => { if (ref.current) lastEl.current = ref.current; });
  useEffect(() => () => { (ref.current ?? lastEl.current)?.pause(); }, []);

  // ★ 再生 / 一時停止の要求 (2026-10-15、通話履歴の編集画面の Ctrl+Space)。
  //   play() を呼ぶと onPlay が走るので、同時再生抑制の規約にもそのまま乗る
  useEffect(() => subscribeAudioToggle(id, () => {
    const el = ref.current;
    if (!el) return;
    if (el.paused) void el.play()?.catch(() => {});   // 自動再生の制限などで断られても投げない
    else el.pause();
  }), [id]);

  return {
    ref,
    onPlay: () => {
      pausedByOther.current = false;
      notifyAudioStarted(id);
    },
    onPause: () => {
      if (pausedByOther.current) {
        pausedByOther.current = false;   // 抑止は 1 回だけ
        return;
      }
      if (!isAudioHeld()) notifyAudioStopped();   // ★ 改善ループ 146: 通話・会話モードが掴んでいる間は離さない
    },
  };
}
