/**
 * ★ 12-18 LH「外に出さない」の札のある部屋の振り分け (docs/18 §4.9)。
 * 札のある部屋では外の小さいモデル (振り分け)・ディープ・委譲を通さない。答えるのは手元の AI だけ
 */
import { localOnlyRoute, LOCAL_ONLY_DEEP_REFUSED, LOCAL_ONLY_DELEGATION_REFUSED } from '../../src/lh/localOnly.mts';

describe('localOnlyRoute', () => {
  it('ふつうの依頼は手元の AI へ (振り分けの外のモデルには聞かない)', () => {
    expect(localOnlyRoute('今月の売上をまとめて')).toEqual({ kind: 'lh', prompt: '今月の売上をまとめて' });
  });

  it('/light と /light2 は外して手元の AI へ', () => {
    expect(localOnlyRoute('/light 要約して')).toEqual({ kind: 'lh', prompt: '要約して' });
    expect(localOnlyRoute('/light2 要約して')).toEqual({ kind: 'lh', prompt: '要約して' });
  });

  it('★ /deep は断る (ディープは外の AI)', () => {
    expect(localOnlyRoute('/deep 設計して')).toEqual({ kind: 'refuse', message: LOCAL_ONLY_DEEP_REFUSED });
    expect(localOnlyRoute('@アシスタント /deep 設計して')).toEqual({ kind: 'refuse', message: LOCAL_ONLY_DEEP_REFUSED });
  });

  it('★ ほかの部屋への頼み (先頭 %) は断る', () => {
    expect(localOnlyRoute('%営業 まとめて')).toEqual({ kind: 'refuse', message: LOCAL_ONLY_DELEGATION_REFUSED });
    expect(localOnlyRoute('  %営業 まとめて')).toEqual({ kind: 'refuse', message: LOCAL_ONLY_DELEGATION_REFUSED });
  });

  it('「ディープ」という言葉が入っているだけなら手元の AI へ (頼まれていないので断らない)', () => {
    expect(localOnlyRoute('リファクタリングの方針を考えて').kind).toBe('lh');
  });
});
