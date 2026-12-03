import { create } from 'zustand';
import { api } from '../services/api';
import type { User } from '../services/api';
import { connectSocket, disconnectSocket } from '../services/socket';
import { getToken, setToken, setOnUnauthorized } from '../services/session';

interface AuthState {
  user: User | null;
  isLoading: boolean;
  initialize: () => Promise<void>;
  login: (loginId: string, password: string) => Promise<void>;
  logout: () => void;
}

export const useAuthStore = create<AuthState>()((set, get) => {
  // ★ 期限切れ (401) ならログイン画面に戻す (製品評価 3、2026-12-03)。以前はログイン済みの顔のまま、どの画面も「HTTP 401」を出し続けた
  setOnUnauthorized(() => { if (get().user) get().logout(); });

  return {
    user: null,
    isLoading: true,

    initialize: async () => {
      if (!getToken()) {
        set({ isLoading: false });
        return;
      }
      try {
        const data = await api.getMe();
        if (data.user.role !== 'admin') {
          setToken(null);
          set({ user: null, isLoading: false });
          return;
        }
        connectSocket();
        set({ user: data.user, isLoading: false });
      } catch {
        setToken(null);
        set({ user: null, isLoading: false });
      }
    },

    login: async (loginId, password) => {
      const data = await api.login(loginId, password);
      if (data.user.role !== 'admin') {
        throw new Error('管理者権限が必要です');
      }
      setToken(data.token);
      connectSocket();
      set({ user: data.user });
    },

    logout: () => {
      setToken(null);
      disconnectSocket();
      set({ user: null });
    },
  };
});
