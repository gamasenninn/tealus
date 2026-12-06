/**
 * スタンプ生成 (改善ループ 155)。
 * ★ 続けて 2 回押すと生成が 2 回走った (画像の生成は費用がかかる)。
 * ★ できあがりの知らせ (socket) が届かないと「生成中...」のまま戻らなかった。
 */
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const generateStampPack = vi.fn();
vi.mock('../../src/services/api', () => ({ api: { generateStampPack: (...a: unknown[]) => generateStampPack(...a) } }));
vi.mock('../../src/services/socket', () => ({ getSocket: () => ({ on: vi.fn(), off: vi.fn() }) }));

import StampGenerator from '../../src/components/stamp/StampGenerator';

const open = () => render(
  <MemoryRouter initialEntries={['/rooms/R1']}>
    <Routes><Route path="/rooms/:roomId" element={<StampGenerator onClose={() => {}} />} /></Routes>
  </MemoryRouter>,
);
const start = () => {
  const input = document.querySelector('textarea, input[type="text"], input:not([type])') as HTMLInputElement | HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: 'ねこ' } });
  return screen.getAllByRole('button').find((b) => /生成|作成|作る/.test(b.textContent || ''))!;
};

describe('StampGenerator (改善ループ 155)', () => {
  beforeEach(() => { generateStampPack.mockReset().mockResolvedValue({}); });
  afterEach(() => { vi.useRealTimers(); });

  it('★ 続けて 2 回押しても、生成は 1 回だけ', async () => {
    open();
    const button = start();
    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => { await Promise.resolve(); });
    expect(generateStampPack).toHaveBeenCalledTimes(1);
  });

  it('★ できあがりの知らせが 5 分届かなければ、「生成中」をやめて一覧で確かめるよう案内する', async () => {
    vi.useFakeTimers();
    open();
    fireEvent.click(start());
    await act(async () => { await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(5 * 60 * 1000 + 10); });
    expect(screen.getByText(/時間がかかっています/)).toBeTruthy();
  });
});
