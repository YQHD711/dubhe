# rgcs Web（HUD 前端）

Vite 7 + Svelte 5 + TypeScript(strict)。帧协议见 [../proto/frames.md](../proto/frames.md)，前端只消费、不定义协议。

## 怎么起 dev

```bash
cd web
pnpm install        # 首次；pnpm 11 需 allowBuilds 放行 esbuild，已写进 pnpm-workspace.yaml
pnpm dev            # http://127.0.0.1:5173，监听 0.0.0.0 便于 iPad 用局域网 IP 直连
```

`/ws` 由 Vite 代理到 `ws://127.0.0.1:8080`（见 `vite.config.ts` 的 `proxy.ws: true`）；后端没起时页面显示 `disconnected`，不会白屏。

## 没有离线数据源

合成数据源（`?mock=1`）已于 2026-12-14 删除：它造出来的遥测不是飞控真值，
用它验收只能证明「界面在假数据下不崩」，证明不了「在真飞控语义下是对的」。

需要数据时请让后端连真实链路：

```bash
# SITL（ArduPilot 自带，或 Mission Planner 安装目录里的 ArduCopter.exe）
gcsd --source tcp:127.0.0.1:5760 --listen 127.0.0.1:8080 --web web/dist

# 或回放一段录制的日志（不需要飞控）
gcsd --source file:data/logs/sample.tlog --listen 127.0.0.1:8080 --web web/dist
```

想指向别的后端：`?ws=ws://192.168.1.20:8080/ws`。

## 怎么跑 smoke

```bash
pnpm smoke                      # = node scripts/smoke.mjs，Node 22.6+ 原生类型剥离，直接跑 decode.ts
pnpm build && pnpm check        # 产物 + svelte-check 类型检查（0 error 才算过）
pnpm lint                       # eslint（svelte + ts 规则）
pnpm format && pnpm format:check
```

smoke 覆盖：手工按 frames.md 偏移拼字节解 3 字段、小端、未知 id 忽略、截断/坏 magic 返回 null、脏标记语义、编解码 round-trip、控制帧 hello/status/stats/error/pong 与降级。
