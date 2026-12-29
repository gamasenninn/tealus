/**
 * e2e の試しで共通に使う手 (画面のログイン・口のトークン)
 */
import type { Browser, Page } from '@playwright/test';
import { BASE } from './accounts.ts';

export const PHONE = { viewport: { width: 420, height: 860 } };

/** 画面のログインから入る (ログイン画面を抜けるまで待つ) */
export async function loginOnScreen(browser: Browser, u: { login_id: string; password: string }): Promise<Page> {
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.fill('#login_id', u.login_id);
  await page.fill('input[type=password]', u.password);
  await page.locator('form').evaluate((f: HTMLFormElement) => f.requestSubmit());
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));
  return page;
}

/** 口 (HTTP) でログインしてトークンを取る (画面の範囲外の下ごしらえ用) */
export async function apiToken(u: { login_id: string; password: string }): Promise<{ token: string; id: string }> {
  const r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u) });
  const j = await r.json();
  return { token: j.token, id: j.user.id };
}
