import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// 开发服务器配置：未启用 VITE_MOCK 时代理 /api、/legacy 与 WebSocket 到本机后端 3010
const useMock = process.env.VITE_MOCK === '1' || process.env.VITE_MOCK === 'true';
const backendOrigin = 'http://127.0.0.1:3010';

const proxyEntry = {
  target: backendOrigin,
  changeOrigin: true,
  ws: true,
  // 后端严格校验 Origin 与公开来源一致，本地跨端口开发代理将 Origin 改写为本机后端来源
  headers: {
    origin: backendOrigin,
  },
};

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    fs: {
      allow: ['..'],
    },
    proxy: useMock
      ? undefined
      : {
          '/api': proxyEntry,
          '/legacy': proxyEntry,
          '/ws': proxyEntry,
        },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
  },
});
