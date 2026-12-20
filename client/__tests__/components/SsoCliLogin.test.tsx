/**
 * コマンドのログインの画面 /sso/cli-login (docs/11 §5.6、2026-12-20 小野さん「①B」)
 * - 押すまで口を呼ばない・押したら返った 127.0.0.1 の URL へ移る
 * - ログインしていなければログイン画面へ (戻ってくる)
 * - 枠の中・形が崩れた URL では口を呼ばない
 * - ★ 返った URL が 127.0.0.1 でなければ移らない (本体の答えを信じすぎない)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';

vi.mock('../../src/services/api', () => ({ api: { getCliLogin: vi.fn() } }));
const authState: { user: unknown; isLoading: boolean } = { user: { id: 'u1' }, isLoading: false };
vi.mock('../../src/stores/authStore', () => ({ useAuthStore: () => authState }));

import { api } from '../../src/services/api';
import SsoCliLogin from '../../src/components/auth/SsoCliLogin';

const getCliLogin = vi.mocked(api.getCliLogin);
const STATE = '0123456789abcdef0123456789abcdef';
const CHALLENGE = 'A'.repeat(42) + 'b';
const PATH = `/sso/cli-login?port=51234&state=${STATE}&challenge=${CHALLENGE}`;
const BACK = `http://127.0.0.1:51234/callback?code=${'c'.repeat(43)}&state=${STATE}`;

function LoginProbe() {
  const loc = useLocation();
  return <div data-testid="login">{loc.pathname + loc.search}</div>;
}

function renderAt(path: string, props: { go?: (u: string) => void; framed?: boolean } = {}) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/sso/cli-login" element={<SsoCliLogin {...props} />} />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SsoCliLogin', () => {
  beforeEach(() => {
    getCliLogin.mockReset();
    authState.user = { id: 'u1' };
    authState.isLoading = false;
  });

  it('★ ログイン済みでも、押すまでは口を呼ばない', () => {
    renderAt(PATH, { go: vi.fn(), framed: false });
    expect(screen.getByRole('button', { name: /コマンドにログインする/ })).toBeInTheDocument();
    expect(screen.getByText(/自分でコマンドを打って開いたページでなければ/)).toBeInTheDocument();
    expect(getCliLogin).not.toHaveBeenCalled();
  });

  it('★ 押したら口を呼び、返った 127.0.0.1 の URL へ移る', async () => {
    getCliLogin.mockResolvedValue({ url: BACK });
    const go = vi.fn();
    renderAt(PATH, { go, framed: false });
    fireEvent.click(screen.getByRole('button', { name: /コマンドにログインする/ }));
    await waitFor(() => expect(go).toHaveBeenCalledWith(BACK));
    expect(getCliLogin).toHaveBeenCalledWith(51234, STATE, CHALLENGE);
  });

  it('★ 返った URL が 127.0.0.1 の決まった形でなければ移らない', async () => {
    getCliLogin.mockResolvedValue({ url: 'https://evil.example.com/callback?code=x' });
    const go = vi.fn();
    renderAt(PATH, { go, framed: false });
    fireEvent.click(screen.getByRole('button', { name: /コマンドにログインする/ }));
    await screen.findByText(/コマンドからもう一度/);
    expect(go).not.toHaveBeenCalled();
  });

  it('★ ログインしていなければ、このページへ戻る印を付けてログイン画面へ', async () => {
    authState.user = null;
    renderAt(PATH, { go: vi.fn(), framed: false });
    const login = await screen.findByTestId('login');
    expect(new URLSearchParams(login.textContent!.split('?')[1]).get('next')).toBe(PATH);
    expect(getCliLogin).not.toHaveBeenCalled();
  });

  it('★ 枠の中ではボタンを出さない', () => {
    renderAt(PATH, { go: vi.fn(), framed: true });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/枠の中では開けません/)).toBeInTheDocument();
  });

  it.each([
    ['port が無い', `/sso/cli-login?state=${STATE}&challenge=${CHALLENGE}`],
    ['port が小さい', `/sso/cli-login?port=80&state=${STATE}&challenge=${CHALLENGE}`],
    ['port が数でない', `/sso/cli-login?port=12ab&state=${STATE}&challenge=${CHALLENGE}`],
    ['state が崩れている', `/sso/cli-login?port=51234&state=XYZ&challenge=${CHALLENGE}`],
    ['challenge が崩れている', `/sso/cli-login?port=51234&state=${STATE}&challenge=short`],
  ])('形が崩れていたらボタンを出さない: %s', (_n, path) => {
    renderAt(path, { go: vi.fn(), framed: false });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/開き方が正しくありません/)).toBeInTheDocument();
  });

  it('口が断ったら案内を出し、移らない', async () => {
    getCliLogin.mockRejectedValue(new Error('コマンドのログインは使えません'));
    const go = vi.fn();
    renderAt(PATH, { go, framed: false });
    fireEvent.click(screen.getByRole('button', { name: /コマンドにログインする/ }));
    await screen.findByText(/コマンドのログインは使えません/);
    expect(go).not.toHaveBeenCalled();
  });
});
