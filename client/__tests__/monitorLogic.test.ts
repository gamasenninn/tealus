/**
 * docs/19 モニター画面 — 画面の決まり (流れの行・絞り込み・言葉の拾い方・部屋の色・会話の窓の 60 秒)
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  roomColor, messageKind, matchesFilter, buildTermMatcher, splitByTerms, upsertRow, applyUpdate, removeRow,
  countToday, countRecent, displayText, isTranscribing, createIdleTimer, MAX_ROWS, type MonitorMessage,
  reconcileRows,
} from '../src/components/monitor/monitorLogic';

const msg = (over: Partial<MonitorMessage> = {}): MonitorMessage => ({
  id: 'm1', room_id: 'r1', room_name: '部屋', sender_id: 'u1', sender_display_name: '人', content: 'こんにちは', type: 'text',
  created_at: '2026-12-17T03:00:00.000Z', ...over,
});

describe('部屋の色: 部屋の ID から決める (同じ部屋はいつも同じ色・§9 人が選ぶ設定は作らない)', () => {
  it('同じ ID は同じ色、色は #rrggbb', () => {
    expect(roomColor('abc')).toBe(roomColor('abc'));
    expect(roomColor('abc')).toMatch(/^#[0-9a-f]{6}$/i);
  });
  it('ID が違えばだいたい違う色になる (10 部屋で 5 色以上)', () => {
    const set = new Set(Array.from({ length: 10 }, (_, i) => roomColor(`room-${i}-x`)));
    expect(set.size).toBeGreaterThanOrEqual(5);
  });
});

describe('行の種類の印', () => {
  it('声・写真・班 (@cc- が行頭)・タスク (タグつき)・AI (知っている AI の口座)・ふつう', () => {
    expect(messageKind(msg({ type: 'voice' }))).toBe('voice');
    expect(messageKind(msg({ type: 'image' }))).toBe('img');
    expect(messageKind(msg({ type: 'video' }))).toBe('img');
    expect(messageKind(msg({ content: '前置き\n@cc-tealus 見て' }))).toBe('cc');
    expect(messageKind(msg({ content: '文中の @cc-tealus は起こさない' }))).toBe('text');
    expect(messageKind(msg({ tags: [{ id: 't', name: 'TODO', is_todo: true }] }))).toBe('task');
    expect(messageKind(msg({ tags: [{ id: 't', name: '覚え' }] }))).toBe('text');
    expect(messageKind(msg({ sender_id: 'bot' }), new Set(['bot']))).toBe('ai');
    expect(messageKind(msg({ sender_is_bot: true }))).toBe('ai');
    expect(messageKind(msg())).toBe('text');
  });
  it('絞り込み: すべて は全部、ほかは同じ種類だけ', () => {
    expect(matchesFilter('voice', 'all')).toBe(true);
    expect(matchesFilter('voice', 'voice')).toBe(true);
    expect(matchesFilter('text', 'voice')).toBe(false);
    expect(matchesFilter('img', 'ai')).toBe(false);
  });
});

describe('出す文', () => {
  it('声は文字起こし (整えた方を先)、写真・ファイルは印、本文はそのまま', () => {
    expect(displayText(msg({ type: 'voice', content: null, transcription: { status: 'done', raw_text: 'あ', formatted_text: 'い' } }))).toBe('い');
    expect(displayText(msg({ type: 'voice', content: null, transcription: { status: 'done', raw_text: 'あ', formatted_text: null } }))).toBe('あ');
    expect(displayText(msg({ type: 'image', content: null }))).toBe('[写真]');
    expect(displayText(msg({ type: 'image', content: 'これ' }))).toBe('これ');
    expect(displayText(msg({ content: 'ふつう' }))).toBe('ふつう');
  });
  it('文字起こし中: 声で、まだ済み・失敗でない', () => {
    expect(isTranscribing(msg({ type: 'voice', transcription: { status: 'processing' } }))).toBe(true);
    expect(isTranscribing(msg({ type: 'voice', transcription: { status: 'done' } }))).toBe(false);
    expect(isTranscribing(msg({ type: 'voice', transcription: null }))).toBe(true);
    expect(isTranscribing(msg({ type: 'text' }))).toBe(false);
  });
});

describe('言葉の拾い方 (§3.1: 本文に辞書の言葉と別名がそのまま出ているか)', () => {
  const terms = [
    { id: 'あいう', kind: 'organization', status: '', aliases: ['アイウ'] },
    { id: 'あい', kind: 'role', status: '', aliases: [] },
    { id: 'かき', kind: 'location', status: '', aliases: ['カキ', ''] },
  ];
  const m = buildTermMatcher(terms);
  it('言葉と別名を拾い、言葉の ID にまとめる (重ねて数えない)', () => {
    expect(m.find('アイウとあいうとかき')).toEqual(['あいう', 'かき']);
  });
  it('長い言葉を先に取る (「あいう」の中の「あい」は拾わない)', () => {
    expect(m.find('あいうえお')).toEqual(['あいう']);
    expect(m.find('あいえ')).toEqual(['あい']);
  });
  it('正規表現の記号が入っていても壊れない', () => {
    const m2 = buildTermMatcher([{ id: 'a.b(c', kind: 'role', status: '', aliases: [] }]);
    expect(m2.find('xa.b(cx axbxc')).toEqual(['a.b(c']);
  });
  it('辞書が空なら何も拾わない', () => {
    expect(buildTermMatcher([]).find('なんでも')).toEqual([]);
  });
  it('本文を言葉・mention・ふつうの切れに分ける (印を付けて出すため)', () => {
    expect(splitByTerms('@cc-tealus カキへ', m)).toEqual([
      { kind: 'mention', text: '@cc-tealus' },
      { kind: 'text', text: ' ' },
      { kind: 'term', text: 'カキ', termId: 'かき' },
      { kind: 'text', text: 'へ' },
    ]);
  });
});

describe('流れの行 (新しいものが上・200 で切る・§7)', () => {
  it('上に足し、200 を超えたら古いものを捨てる', () => {
    let rows: MonitorMessage[] = [];
    for (let i = 0; i < MAX_ROWS + 5; i++) rows = upsertRow(rows, msg({ id: `m${i}` }));
    expect(rows).toHaveLength(MAX_ROWS);
    expect(rows[0].id).toBe(`m${MAX_ROWS + 4}`);
    expect(MAX_ROWS).toBe(200);
  });
  it('同じ ID がもう有れば差し替える (つなぎ直しで取り直しても二重にしない)', () => {
    const rows = upsertRow([msg({ id: 'a' }), msg({ id: 'b' })], msg({ id: 'b', content: '新' }));
    expect(rows.map((r) => r.id)).toEqual(['a', 'b']);
    expect(rows[1].content).toBe('新');
  });
  it('直し・消し: 本文を替える / 行を消す', () => {
    const rows = [msg({ id: 'a' })];
    expect(applyUpdate(rows, 'a', (r) => ({ ...r, content: 'x' }))[0].content).toBe('x');
    expect(applyUpdate(rows, 'zz', (r) => ({ ...r, content: 'x' }))).toBe(rows);
    expect(removeRow(rows, 'a')).toEqual([]);
  });
});

describe('ヘッダの数 (この画面が受け取った分で数える)', () => {
  const now = new Date('2026-12-17T12:00:00+09:00');
  const rows = [
    msg({ id: 'a', created_at: '2026-12-17T11:55:00+09:00' }),
    msg({ id: 'b', created_at: '2026-12-17T09:00:00+09:00' }),
    msg({ id: 'c', created_at: '2026-12-16T23:59:00+09:00' }),
  ];
  it('今日 (手元の日付) と直近 10 分', () => {
    expect(countToday(rows, now)).toBe(2);
    expect(countRecent(rows, now, 10 * 60_000)).toBe(1);
  });
});

describe('会話の窓: さわらなければ 60 秒で閉じる (壁の画面なので)', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('60 秒で閉じる・さわると数え直す・止めたら閉じない', () => {
    vi.useFakeTimers();
    const onExpire = vi.fn();
    const t = createIdleTimer(60_000, onExpire);
    t.touch();
    vi.advanceTimersByTime(59_000);
    t.touch();
    vi.advanceTimersByTime(59_000);
    expect(onExpire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(onExpire).toHaveBeenCalledTimes(1);
    t.touch();
    t.stop();
    vi.advanceTimersByTime(120_000);
    expect(onExpire).toHaveBeenCalledTimes(1);
  });
  it('残り秒を返す (輪の表示)', () => {
    vi.useFakeTimers();
    const t = createIdleTimer(60_000, () => {});
    t.touch();
    vi.advanceTimersByTime(15_000);
    expect(t.remainingMs()).toBe(45_000);
    t.stop();
    expect(t.remainingMs()).toBe(0);
  });
});

describe('つなぎ直しで取り直した分をまとめる', () => {
  it('ID で重ねず、新しい順、200 で切る', async () => {
    const { mergeRows } = await import('../src/components/monitor/monitorLogic');
    const cur = [msg({ id: 'b', created_at: '2026-12-17T03:00:02Z' }), msg({ id: 'a', created_at: '2026-12-17T03:00:01Z' })];
    const got = [msg({ id: 'c', created_at: '2026-12-17T03:00:03Z' }), msg({ id: 'b', created_at: '2026-12-17T03:00:02Z', content: '直した' })];
    const r = mergeRows(cur, got);
    expect(r.map((x) => x.id)).toEqual(['c', 'b', 'a']);
    expect(r[1].content).toBe('直した');
  });
});

describe('★ 監査 (6) 1 文字の言葉・別名は当てない (「作業中」の「中」が全部光る)', () => {
  it('1 文字は探さない・2 文字以上は探す', () => {
    const m = buildTermMatcher([{ id: '中', kind: 'k', status: '', aliases: [] }, { id: '言葉イ', kind: 'k', status: '', aliases: ['イ', 'いの別名'] }]);
    expect(m.find('作業中です')).toEqual([]);
    expect(m.find('イと言葉イといの別名')).toEqual(['言葉イ']);
    expect(splitByTerms('作業中', m).every((s) => s.kind === 'text')).toBe(true);
  });
});

describe('★ 監査 (3)(7) reconcileRows: 取り直した一覧と部屋の一覧で、今の行をふるう', () => {
  const at = (sec: number) => new Date(Date.UTC(2026, 11, 17, 0, 0, sec)).toISOString();
  const r = (id: string, room: string, sec: number) => ({ id, room_id: room, room_name: room, sender_id: 'u', type: 'text', content: id, created_at: at(sec) }) as never;
  it('一覧に無い部屋の行を落とす', () => {
    const out = reconcileRows([r('a', 'r1', 1), r('b', 'r2', 2)], [r('a', 'r1', 1)], new Set(['r1']), 80);
    expect(out.map((x: { id: string }) => x.id)).toEqual(['a']);
  });
  it('取り直した範囲 (いちばん古い行より新しい) にあるのに結果に無い行は落とす (切れている間に消された)。範囲より古い行は残す', () => {
    const cur = [r('new', 'r1', 9), r('gone', 'r1', 5), r('old', 'r1', 1)];
    const fetched = [r('new', 'r1', 9), r('mid', 'r1', 4)];
    const out = reconcileRows(cur, fetched, new Set(['r1']), 2);
    expect(out.map((x: { id: string }) => x.id)).toEqual(['new', 'mid', 'old']);
  });
  it('取り直しが上限より少なければ、全部が取り直しの範囲 (結果に無い行は全部落とす)', () => {
    const out = reconcileRows([r('gone', 'r1', 1), r('a', 'r1', 2)], [r('a', 'r1', 2)], new Set(['r1']), 80);
    expect(out.map((x: { id: string }) => x.id)).toEqual(['a']);
  });
});
