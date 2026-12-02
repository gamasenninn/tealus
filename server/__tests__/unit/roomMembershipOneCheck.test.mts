/**
 * 「部屋のメンバーか」の yes/no は isRoomMember 1 つで聞く (構造的なレビュー 1 回目の 2、2026-12-02)
 *
 * ★ isRoomMember (services/roomMembership.mts) があるのに、同じ SQL の写しが 11 か所にあった。
 *   写しは片方だけ直る (形の崩れた ID を DB に投げる所と投げない所が混ざっていた)
 * ★ 見るのは「SELECT 1 FROM room_members WHERE room_id = $1 AND user_id = $2」の形だけ。
 *   役割を引く (roomAccess の SELECT role)・JOIN で絞る・抜ける (DELETE) は別の仕事なので数えない
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.join(import.meta.dirname, '../../src');
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.mts') ? [path.join(dir, e.name)] : []);

// ★ 文字列の丸ごと (引用符で始まって終わる) だけ。大きな SQL の中の NOT EXISTS (...) (read.mts) は別の仕事
const YES_NO = /['`]SELECT 1 FROM room_members WHERE room_id = \$1 AND user_id = \$2['`]/;

describe('部屋のメンバーかは isRoomMember 1 つで聞く', () => {
  it('★ 同じ SQL の写しが roomMembership.mts の外に無い', () => {
    const copies = files(SRC)
      .filter((f) => !f.endsWith(path.join('services', 'roomMembership.mts')))
      .filter((f) => YES_NO.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f));
    expect(copies).toEqual([]);
  });
});
