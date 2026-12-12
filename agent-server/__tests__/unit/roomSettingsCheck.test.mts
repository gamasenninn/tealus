/**
 * 部屋の AI 設定 (room_settings.json) に書いてよい項目と型 (改善ループ 161、2026-12-12)
 *
 * ★ それまでは PUT は「空でない」、PATCH は「オブジェクト」だけを見て、何でもファイルに書いた。
 *   enabled に文字列が入ると AI が黙って止まり、room_id などの名前の項目は一覧の表示を上書きできた。
 * ★ 項目は本番の 46 ファイルと、書く側 (画面・管理画面) の両方で数えた 6 つ。足すときはここにも足す
 *   (足さないと、古い画面の PUT は保存済みの全体を送り返すので 400 になる)
 */
import { checkRoomSettings } from '../../src/lib/roomSettingsCheck.mts';

describe('checkRoomSettings', () => {
  test('★ 本番にある 6 項目の形は通る', () => {
    expect(checkRoomSettings({
      response_mode: 'auto', enabled: true, tts_engine: 'aivis', tts_model_uuid: '', tts_voice: 'v1',
      tts_read_senders: ['353c1076-5241-4542-bca8-9b259c47e5de'],
    }, 'put')).toBeNull();
    for (const m of ['auto', 'all', 'mention', 'off']) expect(checkRoomSettings({ response_mode: m }, 'patch')).toBeNull();
  });

  test('★★ 知らない項目は断る (一覧の列名・__proto__ も)', () => {
    expect(checkRoomSettings({ tts_enabled: true }, 'patch')).toMatch(/tts_enabled/);
    expect(checkRoomSettings({ response_mode: 'auto', enabled: true, room_id: 'x' }, 'put')).toMatch(/room_id/);
    expect(checkRoomSettings(JSON.parse('{"__proto__": {"a": 1}}'), 'patch')).toMatch(/__proto__/);
  });

  test('★★ 型の違いは断る (enabled の文字列は AI を黙って止めていた)', () => {
    expect(checkRoomSettings({ enabled: 'x' }, 'patch')).toMatch(/enabled/);
    expect(checkRoomSettings({ response_mode: 1 }, 'patch')).toMatch(/response_mode/);
    expect(checkRoomSettings({ response_mode: 'sometimes' }, 'patch')).toMatch(/response_mode/);
    expect(checkRoomSettings({ tts_engine: 'other' }, 'patch')).toMatch(/tts_engine/);
    expect(checkRoomSettings({ tts_voice: 3 }, 'patch')).toMatch(/tts_voice/);
    expect(checkRoomSettings({ tts_read_senders: 'u1' }, 'patch')).toMatch(/tts_read_senders/);
    expect(checkRoomSettings({ tts_read_senders: [1] }, 'patch')).toMatch(/tts_read_senders/);
  });

  test('長さと件数に上限', () => {
    expect(checkRoomSettings({ tts_voice: 'x'.repeat(201) }, 'patch')).toMatch(/tts_voice/);
    expect(checkRoomSettings({ tts_read_senders: Array.from({ length: 201 }, (_, i) => `u${i}`) }, 'patch')).toMatch(/tts_read_senders/);
  });

  test('★ PATCH の null は「全体の設定に戻す」なので通す。ただし enabled と response_mode は消せない (消すと AI が止まる)', () => {
    expect(checkRoomSettings({ tts_engine: null, tts_voice: null, tts_model_uuid: null, tts_read_senders: null }, 'patch')).toBeNull();
    expect(checkRoomSettings({ enabled: null }, 'patch')).toMatch(/enabled/);
    expect(checkRoomSettings({ response_mode: null }, 'patch')).toMatch(/response_mode/);
    expect(checkRoomSettings({ tts_voice: null }, 'put')).toMatch(/tts_voice/);
  });

  test('★ PUT (丸ごと置き換え) は enabled と response_mode を必ず含む (無いと AI が黙って止まる。改善ループ 162)', () => {
    expect(checkRoomSettings({}, 'put')).toMatch(/enabled|response_mode/);
    expect(checkRoomSettings({ tts_voice: 'x' }, 'put')).toMatch(/enabled|response_mode/);
    expect(checkRoomSettings({ enabled: true }, 'put')).toMatch(/response_mode/);
    expect(checkRoomSettings({ response_mode: 'auto', enabled: false }, 'put')).toBeNull();
    expect(checkRoomSettings({ tts_voice: 'x' }, 'patch')).toBeNull();   // PATCH は重ねるので要らない
  });

  test('オブジェクトでなければ断る', () => {
    expect(checkRoomSettings(null, 'put')).not.toBeNull();
    expect(checkRoomSettings([1], 'patch')).not.toBeNull();
    expect(checkRoomSettings('x', 'patch')).not.toBeNull();
  });
});
