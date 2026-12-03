/**
 * 管理画面の鍵 (製品評価 3、2026-12-03。構造レビュー 1 回目の 3)
 * ★ 画面 (client) で直した 2 つを写す: 使っている間に鍵を延ばす (X-Refreshed-Token)・期限切れ (401) でログインに戻す
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getToken, setToken, takeRefreshedToken, setOnUnauthorized, reportStatus, tokenClaims } from '../src/services/session';

const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (id: string, exp: number) => `${b64({ alg: 'HS256' })}.${b64({ id, exp })}.sig`;
const res = (fresh: string | null) => ({ headers: { get: (k: string) => (k === 'X-Refreshed-Token' ? fresh : null) } });

describe('鍵の置き場', () => {
  beforeEach(() => { localStorage.clear(); setOnUnauthorized(null); });

  it('setToken で置き、null で消す (置き場は dashboard_token)', () => {
    setToken('abc');
    expect(getToken()).toBe('abc');
    expect(localStorage.getItem('dashboard_token')).toBe('abc');
    setToken(null);
    expect(getToken()).toBeNull();
  });

  it('tokenClaims は id と exp を読む。形が違えば null', () => {
    expect(tokenClaims(jwt('u1', 100))).toEqual({ id: 'u1', exp: 100 });
    expect(tokenClaims('not-a-jwt')).toBeNull();
  });
});

describe('★ 使っている間に鍵を延ばす (X-Refreshed-Token)', () => {
  beforeEach(() => { localStorage.clear(); });

  it('同じ人で期限が先の鍵なら差し替える', () => {
    setToken(jwt('u1', 100));
    takeRefreshedToken(res(jwt('u1', 200)));
    expect(getToken()).toBe(jwt('u1', 200));
  });

  it('別の人の鍵・期限が前の鍵・空・ヘッダ無しは差し替えない', () => {
    setToken(jwt('u1', 100));
    takeRefreshedToken(res(jwt('u2', 300)));
    takeRefreshedToken(res(jwt('u1', 50)));
    takeRefreshedToken(res(''));
    takeRefreshedToken(res(null));
    expect(getToken()).toBe(jwt('u1', 100));
  });

  it('ログインしていないときは何もしない', () => {
    takeRefreshedToken(res(jwt('u1', 200)));
    expect(getToken()).toBeNull();
  });
});

describe('★ 期限切れ (401) でログインに戻す', () => {
  beforeEach(() => { localStorage.clear(); setOnUnauthorized(null); });

  it('ログイン中の 401 で知らせる', () => {
    const fn = vi.fn();
    setOnUnauthorized(fn);
    setToken(jwt('u1', 100));
    reportStatus(401, '/admin/users');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('ログイン画面での打ち間違い (/auth/login の 401)・ログインしていない・401 以外では知らせない', () => {
    const fn = vi.fn();
    setOnUnauthorized(fn);
    setToken(jwt('u1', 100));
    reportStatus(401, '/auth/login');
    reportStatus(403, '/admin/users');
    reportStatus(500, '/admin/users');
    setToken(null);
    reportStatus(401, '/admin/users');
    expect(fn).not.toHaveBeenCalled();
  });
});
