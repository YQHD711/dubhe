// 真实时钟截图：`node scripts/shot-live.mjs 10 out.png plot`
//
// 与 `scripts/shot.mjs` 的分工：那个快（虚拟时钟，单次十几秒），这个**准**。
// 只要截图里要判断"链路通没通"就必须用这个 —— 原因见下面。
//
// `scripts/shot.mjs` 用的是 `--headless --screenshot --virtual-time-budget`：
// 虚拟时钟会把 `setTimeout` 全部瞬间跑完，于是 WebSocket 还在握手，页面里的
// 「断线重连」定时器已经空转了几十次 —— 截出来永远是 `reconnecting` + 「等待数据」，
// 看着像面板坏了。这里改成开 remote-debugging，等**真实**秒数再抓图。
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const waitS = Number(process.argv[2] ?? 12);
const out = process.argv[3] ?? "G:/RGCS/.tmp/shots/cdp.png";
const panel = process.argv[4] ?? null;
const port = 9333;

const layout = {
  version: 1,
  name: "cdp",
  root: { kind: "panel", id: "n1", type: panel ?? "plot", config: {} },
};
const b64 = Buffer.from(JSON.stringify(layout), "utf8").toString("base64url");
const url = "http://127.0.0.1:8080/?layout=" + b64;

const edge = spawn(
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-proxy-server",
    "--proxy-bypass-list=*",
    "--remote-debugging-port=" + port,
    "--user-data-dir=G:/RGCS/.tmp/edge-cdp",
    "--window-size=1180,380",
    url,
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json`);
      const list = await r.json();
      const page = list.find(
        (t) => t.type === "page" && t.url.includes("127.0.0.1:8080"),
      );
      if (page) return page;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  throw new Error("拿不到 devtools 目标");
}

const page = await targets();
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m.result);
    pending.delete(m.id);
  }
};
const send = (method, params = {}) =>
  new Promise((res) => {
    const my = ++id;
    pending.set(my, res);
    ws.send(JSON.stringify({ id: my, method, params }));
  });

await new Promise((r) => (ws.onopen = r));
await send("Page.enable");
await sleep(waitS * 1000);

const size = await send("Runtime.evaluate", {
  expression:
    "JSON.stringify({w: document.documentElement.scrollWidth, h: innerHeight})",
  returnByValue: true,
});
const { w, h } = JSON.parse(size.result.value);
await send("Emulation.setDeviceMetricsOverride", {
  width: w,
  height: h,
  deviceScaleFactor: 1,
  mobile: false,
});
const shot = await send("Page.captureScreenshot", { format: "png" });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.from(shot.data, "base64"));
console.log(out, w + "x" + h);

ws.close();
edge.kill();
process.exit(0);
