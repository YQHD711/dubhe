# rgcs Web（HUD 前端）

Vite 7 + Svelte 5 + TypeScript(strict)。帧协议见 [../proto/frames.md](../proto/frames.md)，前端只消费、不定义协议。

## 怎么起 dev

```bash
cd web
pnpm install        # 首次；pnpm 11 需 allowBuilds 放行 esbuild，已写进 pnpm-workspace.yaml
pnpm dev            # http://127.0.0.1:5173，监听 0.0.0.0 便于 iPad 用局域网 IP 直连
```

`/ws` 由 Vite 代理到 `ws://127.0.0.1:8080`（见 `vite.config.ts` 的 `proxy.ws: true`）；后端没起时页面显示 `disconnected`，不会白屏。

## 离线验收（?mock=1）

浏览器打开 `http://127.0.0.1:5173/?mock=1`：内置 30 Hz 合成源（正弦 roll/pitch/yaw/alt/speed），**同样走 encodeTelemetryFrame → 解码 → 双缓冲**，不是直接写数组，所以验的是真实解码路径。这也就是 iPad 上验 HUD 帧率（顶部 `HUD xx fps`，要求 ≥30）的最快方式。想指向别的后端：`?ws=ws://192.168.1.20:8080/ws`。

## 怎么跑 smoke

```bash
pnpm smoke                      # = node scripts/smoke.mjs，Node 22.6+ 原生类型剥离，直接跑 decode.ts
pnpm build && pnpm check        # 产物 + svelte-check 类型检查（0 error 才算过）
pnpm lint                       # eslint（svelte + ts 规则）
pnpm format && pnpm format:check
```

smoke 覆盖：手工按 frames.md 偏移拼字节解 3 字段、小端、未知 id 忽略、截断/坏 magic 返回 null、脏标记语义、编解码 round-trip、控制帧 hello/status/stats/error/pong 与降级。
