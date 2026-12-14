/**
 * 同じ部屋を何日も開いたままにすると、投稿の一覧が際限なく伸びた (12-13 フォーム 3)
 *
 * ★ 一番下を見ているときだけ、新しい 300 件に縮める (hooks/useMessageScroll が呼ぶ)。
 *   上へ戻れば、残りは今までどおり読み足す (hasMore を true に戻す)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readSrc } from './helpers/srcFiles';

vi.mock('../src/services/api', () => ({ api: { getMessages: vi.fn(), getMessagesAfter: vi.fn() } }));

import { useMessageStore, MAX_LIVE_MESSAGES } from '../src/stores/messageStore';

const m = (n: number) => ({ id: `m${n}`, room_id: 'r1', sender_id: 'u1', content: `${n}`, type: 'text', created_at: '2026-12-13T00:00:00Z' }) as never;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => m(from + i));

describe('messageStore.trimToLatest', () => {
  beforeEach(() => {
    useMessageStore.setState({ roomId: 'r1', messages: [], hasMore: false, hasNewer: false, isLoading: false } as never);
  });

  it('上限は 300 件', () => { expect(MAX_LIVE_MESSAGES).toBe(300); });

  it('★ 上限を超えたら新しい方を残し、古い方は読み足せるようにする', () => {
    useMessageStore.setState({ messages: range(1, 305) } as never);
    useMessageStore.getState().trimToLatest();
    const s = useMessageStore.getState();
    expect(s.messages).toHaveLength(300);
    expect(s.messages[0].id).toBe('m6');
    expect(s.messages[299].id).toBe('m305');
    expect(s.hasMore).toBe(true);
  });

  it('上限以下なら何もしない', () => {
    useMessageStore.setState({ messages: range(1, 300), hasMore: false } as never);
    useMessageStore.getState().trimToLatest();
    expect(useMessageStore.getState().messages).toHaveLength(300);
    expect(useMessageStore.getState().hasMore).toBe(false);
  });

  it('★ 一番下を見ていて新着を追いかけたときに縮める (上を読んでいる間は縮めない)', () => {
    const src = readSrc('hooks/useMessageScroll.ts');
    expect(src).toMatch(/pinToBottom\(\);[\s\S]{0,400}trimToLatest\(\)/);
  });
});
