/**
 * 12-17 19:34 小野さん OK: 班の便をカード (小さな札) に。稼働中 → 困っているもの → 待機、それぞれ直近で使われた順 (docs/19 §4.5)
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { sortTeams, teamGroup, relTime, type MonitorSummary, type TeamItem } from '../src/components/monitor/cardsLogic';
import { StatusCards } from '../src/components/monitor/StatusCards';
import { CardDetail } from '../src/components/monitor/CardDetail';

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const t = (name: string, state: string, since: string | null, pending = 0): TeamItem => ({ name, state, pending, since });

describe('班の便の並び', () => {
  it('3 段: 稼働中 (届けた・作業中・保留) → 困っているもの → 待機', () => {
    expect(teamGroup(t('a', 'delivered', null))).toBe('active');
    expect(teamGroup(t('a', 'busy', null))).toBe('active');
    expect(teamGroup(t('a', 'held', null))).toBe('active');
    for (const s of ['missing', 'unknown', 'blocked', 'unreadable', 'failed', '?', 'zzz']) expect(teamGroup(t('a', s, null))).toBe('problem');
    expect(teamGroup(t('a', 'idle', null))).toBe('idle');
    expect(teamGroup(t('a', 'ok', null))).toBe('idle');
    // ★ 手が空いているのに新着が残っている = 困っているもの (今の「異常」と同じ判断)
    expect(teamGroup(t('a', 'idle', null, 2))).toBe('problem');
  });
  it('段の中は直近で使われた順。時刻の無いものは段の最後', () => {
    const teams = [
      t('idle-old', 'idle', ago(3000)),
      t('idle-none', 'idle', null),
      t('idle-new', 'idle', ago(5)),
      t('bad', 'blocked', ago(100)),
      t('busy-old', 'busy', ago(30)),
      t('deliv-new', 'delivered', ago(1)),
    ];
    expect(sortTeams(teams).map((x) => x.name)).toEqual(['deliv-new', 'busy-old', 'bad', 'idle-new', 'idle-old', 'idle-none']);
  });
  it('元の配列は変えない・時刻が同じなら名前の順', () => {
    const teams = [t('b', 'idle', ago(5)), t('a', 'idle', ago(5))];
    expect(sortTeams(teams).map((x) => x.name)).toEqual(['a', 'b']);
    expect(teams.map((x) => x.name)).toEqual(['b', 'a']);
  });
  it('古い本体 (since が無い) でも並ぶ', () => {
    const teams = [{ name: 'z', state: 'idle', pending: 0 }, { name: 'y', state: 'busy', pending: 0 }] as TeamItem[];
    expect(sortTeams(teams).map((x) => x.name)).toEqual(['y', 'z']);
  });
});

describe('どれだけ前か', () => {
  it('今・分・時間・日', () => {
    expect(relTime(ago(0), NOW)).toBe('今');
    expect(relTime(new Date(NOW - 30_000).toISOString(), NOW)).toBe('今');
    expect(relTime(ago(3), NOW)).toBe('3 分前');
    expect(relTime(ago(59), NOW)).toBe('59 分前');
    expect(relTime(ago(60), NOW)).toBe('1 時間前');
    expect(relTime(ago(23 * 60 + 59), NOW)).toBe('23 時間前');
    expect(relTime(ago(24 * 60), NOW)).toBe('1 日前');
    expect(relTime(ago(8 * 24 * 60), NOW)).toBe('8 日前');
  });
  it('時刻が無い・読めない・先の時刻 (時計のずれ)', () => {
    expect(relTime(null, NOW)).toBe('');
    expect(relTime(undefined, NOW)).toBe('');
    expect(relTime('きのう', NOW)).toBe('');
    expect(relTime(new Date(NOW + 60_000).toISOString(), NOW)).toBe('今');
  });
});

const summary = (teams: TeamItem[]): MonitorSummary => ({
  viewer: 'admin', health: { core: true, ai: true }, posts: null, voice: null, tasks: null,
  courier: { at: ago(0), pending: teams.reduce((s, x) => s + x.pending, 0), teams },
});
const thirteen = (): TeamItem[] => [
  ...Array.from({ length: 11 }, (_, i) => t(`idle${String(i).padStart(2, '0')}`, 'idle', ago(100 + i))),
  t('worker', 'busy', ago(2)),
  t('stuck', 'failed', ago(50)),
];

describe('札で出す', () => {
  it('カード: 13 班が全部、札になって並ぶ (稼働中・困っているものが先)', () => {
    const { container } = render(<StatusCards summary={summary(thirteen())} aiRuns={new Map()} roomName={() => ''} />);
    const tiles = [...container.querySelectorAll('.team-tile')];
    expect(tiles).toHaveLength(13);
    expect(tiles[0].textContent).toContain('worker');
    expect(tiles[1].textContent).toContain('stuck');
    expect(tiles[0].querySelector('.dot.busy')).not.toBeNull();
    expect(tiles[1].querySelector('.dot.bad')).not.toBeNull();
    expect(tiles[1].className).toContain('bad');   // 困っている札は目立たせる
    expect(screen.queryByText(/ほか \d+ 件/)).toBeNull();
  });
  it('詳細: 札に名前・状態の言葉・どれだけ前か・新着', () => {
    const teams = [t('worker', 'busy', ago(3), 2), t('quiet', 'idle', ago(2 * 24 * 60))];
    const { container } = render(<CardDetail k="courier" summary={summary(teams)} stale={false} aiRuns={new Map()} rows={[]} roomName={() => ''} onRoom={() => {}} onRow={() => {}} onClose={() => {}} now={NOW} />);
    const tiles = [...container.querySelectorAll('.team-tile')];
    expect(tiles.map((x) => x.querySelector('.team-name')!.textContent)).toEqual(['worker', 'quiet']);
    expect(tiles[0].textContent).toContain('作業中');
    expect(tiles[0].textContent).toContain('3 分前');
    expect(tiles[0].textContent).toContain('新着 2');
    expect(tiles[1].textContent).toContain('待機');
    expect(tiles[1].textContent).toContain('2 日前');
  });
});
