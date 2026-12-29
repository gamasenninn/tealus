/**
 * 管理画面は管理者だけ (全体監査 2026-12-29 の 16、#701)
 * 管理者 A は /admin に入れる (この試しが空振りしていない印)。一般の B は /admin を開いても戻され、管理の口も 403
 * ★ 待ちは画面に出るもの (要素・URL) で待つ。秒数では待たない
 */
import { test, expect } from '@playwright/test';
import { A, B, BASE } from '../accounts.ts';
import { loginOnScreen, apiToken } from '../helpers.ts';

test('★ 管理者は管理画面に入れる', async ({ browser }) => {
  const pa = await loginOnScreen(browser, A);
  await pa.goto('/admin');
  await expect(pa.locator('.admin-tab', { hasText: 'ユーザー' })).toBeVisible();
  await expect(pa.locator('.admin-user-list')).toContainText(B.login_id);
});

test('★ 一般の利用者は管理画面に入れない (画面は戻され、管理の口は 403)', async ({ browser }) => {
  const pb = await loginOnScreen(browser, B);
  await pb.goto('/admin');
  await expect(pb).not.toHaveURL(/\/admin/);
  await expect(pb.locator('.admin-tabs')).toHaveCount(0);

  const b = await apiToken(B);
  const r = await fetch(`${BASE}/api/admin/users`, { headers: { Authorization: `Bearer ${b.token}` } });
  expect(r.status).toBe(403);
});
