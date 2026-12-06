import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// 为什么 dev/preview 都配 proxy：验收要在 iPad 上用局域网 IP 打开 dev server，
// 而生产环境下 /ws 由反向代理（nginx/caddy）转给 127.0.0.1:8080。
// ws: true 是必须的——Vite 默认只代理 HTTP，不代理 Upgrade 请求。
const proxy = {
  '/ws': {
    target: 'ws://127.0.0.1:8080',
    ws: true,
    changeOrigin: true
  }
};

export default defineConfig({
  plugins: [svelte()],
  server: {
    port: 5173,
    strictPort: true,
    // 监听 0.0.0.0：iPad 必须用局域网 IP 直连，127.0.0.1 是够不着的（PITFALLS F4）
    host: true,
    proxy
  },
  preview: {
    port: 5173,
    strictPort: true,
    host: true,
    proxy
  },
  build: {
    target: 'es2022',
    sourcemap: true
  }
});
