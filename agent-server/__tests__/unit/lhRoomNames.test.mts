/**
 * LH 12-19 (小野さん「トランシーバー履歴の部屋が読めない」) — 依頼に見える部屋の名前が出てきたら、
 * ハーネスが部屋の一覧と突き合わせて「それは部屋 (room_id …)」と書き添える。
 * ★ Qwen4 は list_rooms を持っているのに呼ばず、今の部屋だけを探して「無い」と答えた
 */
import { mentionedRooms, roomNamesNote } from '../../src/lh/localRun.mts';

const LIST = JSON.stringify({ rooms: [
  { id: 'r-radio', name: 'トランシーバー履歴' },
  { id: 'r-memo', name: '業務メモ' },
  { id: 'r-dm', name: null, partner_display_name: '小野哲' },
  { id: 'r-x', name: 'X' },
  { id: 'r-here', name: '内部エージェント改善' },
] });

describe('mentionedRooms', () => {
  test('★ 質問の行に出てくる部屋の名前を返す', () => {
    const req = '直近の投稿: … 業務メモ …\nユーザーの質問: 今日のトランシーバー履歴をまとめて';
    expect(mentionedRooms(LIST, req)).toEqual([{ id: 'r-radio', name: 'トランシーバー履歴' }]);
  });

  test('質問の行が無ければ依頼全体から探す', () => {
    expect(mentionedRooms(LIST, '業務メモの今日の分を読んで')).toEqual([{ id: 'r-memo', name: '業務メモ' }]);
  });

  test('名前の無い部屋 (1 対 1) と 1 文字の名前は使わない', () => {
    expect(mentionedRooms(LIST, 'X と 小野哲 のやりとり')).toEqual([]);
  });

  test('今の部屋は除く', () => {
    expect(mentionedRooms(LIST, '内部エージェント改善 と 業務メモ', 'r-here')).toEqual([{ id: 'r-memo', name: '業務メモ' }]);
  });

  test('一覧が JSON でなければ空 (落ちない)', () => {
    expect(mentionedRooms('error: 401', 'トランシーバー履歴')).toEqual([]);
  });

  test('roomNamesNote は room_id を添えた資料の節を返す。無ければ空文字', () => {
    const note = roomNamesNote([{ id: 'r-radio', name: 'トランシーバー履歴' }]);
    expect(note).toContain('トランシーバー履歴');
    expect(note).toContain('r-radio');
    expect(note).toContain('get_messages');
    expect(roomNamesNote([])).toBe('');
  });
});
