import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // ★ テストの道具 (製品評価 3、2026-12-03。#462 で見送っていたのを入れた)。localStorage・fetch・atob を使うので jsdom
  test: { environment: 'jsdom', include: ['__tests__/**/*.test.{ts,tsx}'] },
  base: '/system/',
  server: {
    port: 5174,
    proxy: {
      '/api': 'http://localhost:3000',
      '/agent-api': {
        target: 'http://localhost:4000',
        rewrite: (path) => path.replace(/^\/agent-api/, ''),
      },
      '/media': 'http://localhost:3000',
      '/socket.io': {
        target: 'http://localhost:3000',
        ws: true,
      },
    },
  },
});
