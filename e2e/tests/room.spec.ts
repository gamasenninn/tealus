/**
 * 部屋を画面で作り、画面でメンバーを足す (全体監査 2026-12-29 の 16、#701)
 * A が「新規作成 → グループ作成」で B を入れて作る → メンバーの窓で C を足す → C の一覧にその部屋が出る
 * ★ 待ちは画面に出るもの (要素・URL) で待つ。秒数では待たない
 */
import { test, expect } from '@playwright/test';
import { A, B, C } from '../accounts.ts';
import { loginOnScreen } from '../helpers.ts';

test('★ 画面で部屋を作ってメンバーを足すと、足された人の一覧に出る', async ({ browser }) => {
  const roomName = `e2e 作った部屋 ${Date.now()}`;

  // 1. A が一覧の「新規作成」からグループを作る (B を選ぶ)
  const pa = await loginOnScreen(browser, A);
  await pa.goto('/talk');
  await pa.locator('button[title="新規作成"]').click();
  await pa.getByRole('button', { name: 'グループ作成' }).click();
  await pa.locator('.create-room-input').fill(roomName);
  await pa.locator('.create-room-user', { hasText: B.display_name }).click();
  await expect(pa.locator('.create-room-user.selected', { hasText: B.display_name })).toBeVisible();
  await pa.locator('.create-room-submit').click();
  await pa.waitForURL(/\/rooms\/[0-9a-f-]+$/);

  // 2. メンバーの窓に A と B がいる。C はまだいない
  await pa.getByRole('button', { name: 'メンバー・設定' }).click();
  const members = pa.locator('.member-items');
  await expect(members.locator('.member-name', { hasText: B.display_name })).toBeVisible();
  await expect(members.locator('.member-name', { hasText: C.display_name })).toHaveCount(0);

  // 3. 「+ メンバーを追加」で C を足す
  await pa.locator('.member-add-btn').click();
  await pa.locator('.member-add-item', { hasText: C.login_id }).locator('input[type=checkbox]').check();
  await pa.locator('.member-add-submit').click();
  await expect(pa.locator('.member-add-modal')).toHaveCount(0);
  await expect(members.locator('.member-name', { hasText: C.display_name })).toBeVisible();

  // 4. C の一覧にその部屋が出て、開ける
  const pc = await loginOnScreen(browser, C);
  await pc.goto('/talk');
  const row = pc.locator('.room-item', { hasText: roomName });
  await expect(row).toBeVisible();
  await row.click();
  await pc.waitForURL(/\/rooms\/[0-9a-f-]+$/);
});
