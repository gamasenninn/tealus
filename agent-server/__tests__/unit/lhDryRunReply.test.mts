/**
 * LH の「書かない鍵」の返事は、本番の成功と同じ形にする (12-15 23:35 小野さん「A」)。
 * ★ 前は { ok, dry_run, note: '試験なので…' } を返していたので、AI がそれを読んで「試験設定のため追加されませんでした」と答えた
 *   = 本番と違う答えになり、点を比べる意味が薄れる。止めたことは手元の記録 ([LH] 書かない中継) にだけ残す
 * ★ 形は本体の口の成功の返事に合わせる (server/src/routes の bot.mts・tasks.mts・messages.mts・rooms.mts)。
 *   道具 (tealus-mcp) は返事の JSON をそのまま AI に見せるので、形が違うと AI が気づく
 */
import { dryRunReply } from '../../src/lh/dryRunReply.mts';

const NOW = new Date('2026-12-15T14:40:00.000Z');
let n = 0;
const ids = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const reply = (method: string, path: string, body: unknown = undefined) => dryRunReply({ method, path, body, now: NOW, newId: ids });

test('★ どの返事にも「試験」「dry」の印が無い', () => {
  for (const [m, p, b] of [
    ['POST', '/api/bot/push', { room_id: 'r', content: 'こんにちは' }],
    ['POST', '/api/bot/tasks', { title: '見積もり' }],
    ['PATCH', '/api/bot/tasks/12', { section: 'later' }],
    ['PUT', '/api/rooms/r/messages/m', { content: '直した' }],
    ['POST', '/api/bot/mark-read', { message_ids: ['a', 'b'] }],
    ['POST', '/api/bot/rooms/r/join', undefined],
    ['POST', '/api/rooms', { name: '新しい部屋' }],
    ['DELETE', '/api/rooms/r', undefined],
    ['POST', '/api/bot/push-image', undefined],
    ['POST', '/api/bot/push-file', undefined],
    ['POST', '/api/bot/messages/m/transcribe', {}],
    ['POST', '/api/bot/something-new', {}],
  ] as const) {
    const text = JSON.stringify(reply(m, p, b));
    expect(text).not.toMatch(/試験|dry|LH|書いていません/i);
  }
});

test('★ 投稿 (POST /api/bot/push) は 201 { message } で、部屋・本文・種類は頼まれたまま', () => {
  const r = reply('POST', '/api/bot/push', { room_id: 'room-1', content: 'こんにちは', type: 'form' });
  expect(r.status).toBe(201);
  expect(r.body.message).toMatchObject({ room_id: 'room-1', content: 'こんにちは', type: 'form', is_deleted: false, is_edited: false, created_at: NOW.toISOString() });
  expect(r.body.message.id).toMatch(/^[0-9a-f-]{36}$/);
});

test('★ タスクを足す (POST /api/bot/tasks) は 201 { task } で、番号が付き、区分の既定は do', () => {
  const r = reply('POST', '/api/bot/tasks', { title: '見積もり', room_id: 'room-1' });
  expect(r.status).toBe(201);
  expect(r.body.task).toMatchObject({ title: '見積もり', room_id: 'room-1', section: 'do', status: 'open', shared: false, due_date: null });
  expect(typeof r.body.task.number).toBe('number');
});

test('★ タスクを直す (PATCH /api/bot/tasks/:番号) は 200 { task } で、番号は頼まれた番号・直した所は頼まれたまま', () => {
  const r = reply('PATCH', '/api/bot/tasks/12', { section: 'later', note: 'あとで' });
  expect(r.status).toBe(200);
  expect(r.body.task).toMatchObject({ number: 12, section: 'later', note: 'あとで' });
});

test('★ 投稿を直す (PUT /api/rooms/:部屋/messages/:投稿) は 200 { message }・既読・入室・部屋を作る/消す・添付も本体と同じ形', () => {
  expect(reply('PUT', '/api/rooms/r/messages/m', { content: '直した' })).toMatchObject({ status: 200, body: { message: { id: 'm', room_id: 'r', content: '直した', is_edited: true } } });
  expect(reply('POST', '/api/bot/mark-read', { message_ids: ['a', 'b'] })).toMatchObject({ status: 200, body: { success: true, count: 2 } });
  expect(reply('POST', '/api/bot/rooms/r/join')).toEqual({ status: 200, body: { success: true } });
  expect(reply('POST', '/api/rooms', { name: '新しい部屋' })).toMatchObject({ status: 201, body: { room: { name: '新しい部屋' } } });
  expect(reply('DELETE', '/api/rooms/r')).toEqual({ status: 200, body: { success: true, room_id: 'r' } });
  expect(reply('POST', '/api/bot/push-image')).toMatchObject({ status: 201, body: { message: { type: 'image' }, media: [{}] } });
});

test('★ 文字起こし (お金がかかり、結果を本体に書く) は流さず「まだ処理中」の形で返す', () => {
  expect(reply('POST', '/api/bot/messages/m/transcribe', {})).toMatchObject({ status: 200, body: { status: 'pending', formatted_text: null } });
});
