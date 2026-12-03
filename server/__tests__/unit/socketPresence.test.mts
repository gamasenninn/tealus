/**
 * オンラインの人の台帳 (socket/presence.mts) と、socket の import の輪を作らないこと (構造レビュー 1 回目の 5、2026-12-03)
 *
 * ★ 以前は台帳が socket/index.mts にあり、通話の部品 (handlers/call.mts) がそこから getOnlineUserIds を取っていた。
 *   index は call を import するので輪になる。関数の中で使うので今は動くが、「手元で通り CI で落ちる」import の輪と同じ形
 */
import fs from 'node:fs';
import path from 'node:path';
import { addOnlineSocket, removeOnlineSocket, getOnlineUserIds, resetPresenceForTest } from '../../src/socket/presence.mts';

const socketDir = path.join(import.meta.dirname, '..', '..', 'src', 'socket');

describe('オンラインの人の台帳', () => {
  beforeEach(() => resetPresenceForTest());

  it('1 本目の socket で「新しくオンライン」、2 本目では言わない', () => {
    expect(addOnlineSocket('u1', 's1')).toBe(true);
    expect(addOnlineSocket('u1', 's2')).toBe(false);
    expect(getOnlineUserIds()).toEqual(['u1']);
  });

  it('最後の socket が切れたときだけ「オフライン」', () => {
    addOnlineSocket('u1', 's1');
    addOnlineSocket('u1', 's2');
    expect(removeOnlineSocket('u1', 's1')).toBe(false);
    expect(getOnlineUserIds()).toEqual(['u1']);
    expect(removeOnlineSocket('u1', 's2')).toBe(true);
    expect(getOnlineUserIds()).toEqual([]);
  });

  it('知らない人・知らない socket を消しても何も起きない', () => {
    expect(removeOnlineSocket('nobody', 'sx')).toBe(false);
    addOnlineSocket('u1', 's1');
    expect(removeOnlineSocket('u1', 'other')).toBe(false);
    expect(getOnlineUserIds()).toEqual(['u1']);
  });
});

describe('socket の import の輪', () => {
  it('★ socket/handlers の部品は socket/index.mts を import しない (index が handlers を import するので輪になる)', () => {
    const handlersDir = path.join(socketDir, 'handlers');
    const offenders = fs.readdirSync(handlersDir)
      .filter((f) => f.endsWith('.mts'))
      .filter((f) => /from '\.\.\/index\.mts'/.test(fs.readFileSync(path.join(handlersDir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('★ 台帳を持つのは presence.mts の 1 か所 (index に Map を戻さない)', () => {
    const index = fs.readFileSync(path.join(socketDir, 'index.mts'), 'utf8');
    expect(index).not.toMatch(/const onlineUsers = new Map/);
  });
});
