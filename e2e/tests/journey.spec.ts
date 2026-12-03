/**
 * 画面の端から端の 1 本 (2026-12-03、製品評価の再評価の 2 の続き。小野さん「この案でいいよ」)
 * ログイン画面から入る → 投稿 → 別の人の画面に開き直さずに出る・一覧に未読 1 → 読む → 送った人に「既読1」
 * → 開き直してもログインが続く → 部屋の外の人の一覧には出ない
 *
 * ★ server/__tests__/socket/journey.test.mts は同じ流れを口 (HTTP・socket) で確かめている。ここは本物のブラウザで、
 *   画面のコード (client) まで通ったかを見る (一覧の同期・既読の表示は画面の側で壊れることがある)
 * ★ 通さないもの: 音声・通話・プッシュ・LINE・AI・iPhone の Safari (README)
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { A, B, C, BASE } from '../accounts.ts';

const PHONE = { viewport: { width: 420, height: 860 } };

async function loginOnScreen(browser: Browser, u: { login_id: string; password: string }): Promise<Page> {
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.fill('#login_id', u.login_id);
  await page.fill('input[type=password]', u.password);
  await page.locator('form').evaluate((f: HTMLFormElement) => f.requestSubmit());
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));
  return page;
}

async function apiToken(u: { login_id: string; password: string }): Promise<{ token: string; id: string }> {
  const r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u) });
  const j = await r.json();
  return { token: j.token, id: j.user.id };
}

test('★ 2 人が部屋で話し、既読が送った人に返る。部屋の外の人には見えない', async ({ browser }) => {
  // 部屋は A が作り、B を入れる (部屋を作る画面は今回の範囲外なので口で作る)
  const a = await apiToken(A);
  const b = await apiToken(B);
  const roomName = `e2e の部屋 ${Date.now()}`;
  const made = await fetch(`${BASE}/api/rooms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}` },
    body: JSON.stringify({ name: roomName, member_ids: [b.id] }),
  });
  expect(made.status).toBe(201);
  const roomId = (await made.json()).room.id as string;

  // 1. 2 人とも画面のログインから入る。B はトークの一覧を開いて待つ
  const pa = await loginOnScreen(browser, A);
  const pb = await loginOnScreen(browser, B);
  await pb.goto('/talk');
  const bRow = pb.locator('.room-item', { hasText: roomName });
  await expect(bRow).toBeVisible();
  await expect(bRow.locator('.room-unread')).toHaveCount(0);

  // 2. A が部屋を開いて投稿する
  await pa.goto(`/rooms/${roomId}`);
  const text = `通しのテスト ${Date.now()}`;
  await pa.locator('.message-input-text').fill(text);
  await pa.locator('.message-input-send').click();
  const mine = pa.locator('[data-msg-id]', { hasText: text });
  await expect(mine).toBeVisible();

  // 3. B の一覧に、開き直さずに未読 1 が付く (一覧の同期は画面の側の仕事)
  await expect(bRow.locator('.room-unread')).toHaveText('1');

  // 4. B が部屋を開くと投稿が見え、A の画面の自分の投稿に「既読1」が出る
  await bRow.click();
  await expect(pb.locator('[data-msg-id]', { hasText: text })).toBeVisible();
  await expect(mine.locator('.bubble-read')).toHaveText(/既読\s*1/);

  // 5. B が一覧に戻ると未読は消えている
  await pb.goto('/talk');
  await expect(pb.locator('.room-item', { hasText: roomName }).locator('.room-unread')).toHaveCount(0);

  // 6. A が開き直してもログインが続き、投稿も残っている
  await pa.reload();
  await expect(pa).not.toHaveURL(/\/login/);
  await expect(pa.locator('[data-msg-id]', { hasText: text })).toBeVisible();

  // 7. 部屋の外の C の一覧には、その部屋が出ない (ほかの部屋が出るまで待ってから数える)
  const pc = await loginOnScreen(browser, C);
  await pc.goto('/talk');
  await pc.waitForLoadState('networkidle');
  await expect(pc.locator('.room-item', { hasText: roomName })).toHaveCount(0);
});
