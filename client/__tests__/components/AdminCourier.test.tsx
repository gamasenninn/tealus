/**
 * 管理画面「AIの班」(2026-11-20 利用者判断「A でつくって」、docs/12 §7)
 * ★ 配達役の鼓動を班ごとに並べる: 班 / 状態 (日本語) / 新着 / いつから。problem は上に目立たせる
 * ★ 鼓動が 5 分以上来ていなければ「配達役が止まっているかもしれない」と出す (古い一覧を今の様子と読ませない)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({ getAdminCourier: vi.fn() }));
vi.mock('../../src/services/api', () => ({ api }));

import CourierStatus from '../../src/components/admin/CourierStatus';

const NOW = new Date('2026-11-20T01:00:00Z').getTime();

describe('AIの班', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  // ★ 改善ループ 156: 鼓動の中身は送った側の自己申告。形の違う行で画面ごと落ちていた
  it('★ 形の違う鼓動 (班の中身が無い・problem が文字でない) が混ざっても落ちず、読める行だけを出す', async () => {
    api.getAdminCourier.mockResolvedValue({ couriers: [{
      user_id: 'c9', display_name: '形の違う送り主', last_seen: new Date(NOW - 30_000).toISOString(),
      info: { bridges: { x: null, y: 'idle', lp: { state: 'idle', pending: 0 } }, problem: { a: 1 } },
    }] });
    render(<CourierStatus />);
    expect(await screen.findByText('lp')).toBeTruthy();
    expect(screen.queryByText('x')).toBeNull();
    expect(document.body.textContent).not.toContain('object Object');
  });

  it('★ 班ごとに状態を日本語で、新着と「いつから」を並べる。problem を上に出す', async () => {
    api.getAdminCourier.mockResolvedValue({ couriers: [{
      user_id: 'c1', display_name: '配達役', last_seen: new Date(NOW - 30_000).toISOString(),
      info: {
        bridges: {
          lp: { state: 'idle', pending: 0, since: new Date(NOW - 3 * 3600_000).toISOString() },
          ontology: { state: 'blocked', pending: 2, since: new Date(NOW - 12 * 60_000).toISOString() },
        },
        problem: 'ontology が確認待ちのまま 12 分 (新着 2 件)',
      },
    }] });
    render(<CourierStatus />);
    expect(await screen.findByText('ontology')).toBeTruthy();
    expect(screen.getByText('待っている')).toBeTruthy();
    expect(screen.getByText('確認待ち')).toBeTruthy();
    expect(screen.getByText('12 分前から')).toBeTruthy();
    expect(screen.getByText('3 時間前から')).toBeTruthy();
    expect(screen.getByText(/ontology が確認待ちのまま 12 分/)).toBeTruthy();
  });

  it('★ 鼓動が 5 分以上来ていなければ、配達役が止まっているかもしれないと出す', async () => {
    api.getAdminCourier.mockResolvedValue({ couriers: [{
      user_id: 'c1', display_name: '配達役', last_seen: new Date(NOW - 8 * 60_000).toISOString(),
      info: { bridges: { lp: { state: 'idle', pending: 0 } } },
    }] });
    render(<CourierStatus />);
    expect(await screen.findByText(/配達役が止まっているかもしれません/)).toBeTruthy();
  });

  it('★ 状態の始まりが配達役の起動と同じなら「○時より前から」(それより前は覚えていない。2026-11-20 lp が起動から 2 時間に見えた)', async () => {
    const started = new Date(NOW - 165 * 60_000).toISOString();   // 配達役の起動 (時刻は表示の形だけ確かめる)
    api.getAdminCourier.mockResolvedValue({ couriers: [{
      user_id: 'c1', display_name: '配達役', last_seen: new Date(NOW - 30_000).toISOString(),
      info: { started_at: started, bridges: {
        lp: { state: 'idle', pending: 0, since: new Date(new Date(started).getTime() + 20).toISOString() },
        ontology: { state: 'idle', pending: 0, since: new Date(NOW - 53 * 60_000).toISOString() },
      } },
    }] });
    render(<CourierStatus />);
    expect(await screen.findByText(/より前から/)).toBeTruthy();
    expect(screen.getByText('53 分前から')).toBeTruthy();
    expect(screen.getByText('この状態はいつから')).toBeTruthy();
  });

  it('★ 確認待ちの班にだけ、開き方 (herdr → その班 → 答える → Ctrl+B → q) を出す (2026-11-20 小野さん承認、docs/13 §4.4)', async () => {
    api.getAdminCourier.mockResolvedValue({ couriers: [{
      user_id: 'c1', display_name: '配達役', last_seen: new Date(NOW - 30_000).toISOString(),
      info: { bridges: {
        lp: { state: 'idle', pending: 0 },
        ontology: { state: 'blocked', pending: 1 },
      } },
    }] });
    render(<CourierStatus />);
    const howto = await screen.findAllByText(/Ctrl\+B → q/);
    expect(howto).toHaveLength(1);
    expect(howto[0].textContent).toMatch(/herdr/);
    expect(howto[0].textContent).toMatch(/ontology/);
  });

  it('配達役の鼓動がまだ無ければ、そう書く', async () => {
    api.getAdminCourier.mockResolvedValue({ couriers: [] });
    render(<CourierStatus />);
    expect(await screen.findByText(/配達役の鼓動がまだありません/)).toBeTruthy();
  });
});
