/**
 * e2e の使い捨ての DB にだけ作る 3 人 (本番・試験の DB には作らない。start-server.mts が DB の名前で止める)
 * ★ パスワードはこの DB の中だけで使う試験の値
 */
export const PORT = process.env.E2E_PORT ?? '3398';
export const BASE = `http://localhost:${PORT}`;

export const A = { login_id: 'e2e-a', display_name: '送る人', password: 'e2e-pass-a-0001' };
export const B = { login_id: 'e2e-b', display_name: '受ける人', password: 'e2e-pass-b-0001' };
export const C = { login_id: 'e2e-c', display_name: '部屋の外の人', password: 'e2e-pass-c-0001' };
