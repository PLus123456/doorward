import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// 开发服务器配置：未启用 VITE_MOCK 时代理 /api、/legacy 与 WebSocket 到本机后端 3010
const useMock = process.env.VITE_MOCK === '1' || process.env.VITE_MOCK === 'true';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    proxy: useMock
      ? undefined
      : {
          '/api': {
            target: 'http://127.0.0.1:3010',
            changeOrigin: true,
            ws: true,
          },
          '/legacy': {
            target: 'http://127.0.0.1:3010',
            changeOrigin: true,
            ws: true,
          },
          '/ws': {
            target: 'http://127.0.0.1:3010',
            changeOrigin: true,
            ws: true,
          },
        },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
  },
});
