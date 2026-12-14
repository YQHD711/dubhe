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
  },
  // 视频独立 WebSocket（Rust 媒体网关推二进制帧）；dev/preview 代理必须单独配。
  '/video/ws': {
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
    // APK 构建时用 RGCS_NO_SOURCEMAP=1 关掉 sourcemap：
    // Android 端把 web/dist 整块编进 .so（desktop/src/lib.rs 的 include_dir），
    // 2.7 MB 的 .map 会原样进包，而移动端本来就用不上它。
    // 不用 process.env 直接读：本仓的 tsconfig 不带 Node 类型，svelte-check 会报
    // "Cannot find name 'process'"。从 globalThis 上取一次就够了。
    sourcemap:
      (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.RGCS_NO_SOURCEMAP ===
      '1'
        ? false
        : true
  }
});
