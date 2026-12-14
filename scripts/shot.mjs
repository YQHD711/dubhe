#!/usr/bin/env node
/**
 * 用 Edge 无头模式给指定布局截一张图。
 *
 * 为什么需要：面板的显示问题（挤压、溢出、只画半幅）在代码里看不出来，
 * 而人肉截图-贴图的往返太慢。Edge 自带 --headless --screenshot，
 * 不需要 puppeteer 那一整套依赖。
 *
 * 用法：
 *   node scripts/shot.mjs <panelType> [宽x高] [输出名]
 *   node scripts/shot.mjs map 390x844 map-phone
 *   node scripts/shot.mjs hud 1280x800 hud-desktop
 */
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const EDGE =
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const BASE = process.env.SHOT_BASE || "http://127.0.0.1:8080";

const type = process.argv[2] || "map";
const [w, h] = (process.argv[3] || "390x844").split("x").map(Number);
const name = process.argv[4] || type + "-" + w + "x" + h;
const out = resolve("G:/RGCS/.tmp/shots/" + name + ".png");
mkdirSync(dirname(out), { recursive: true });

let config = {};
try {
  config = JSON.parse(process.env.SHOT_CONFIG || "{}");
} catch {
  console.error("SHOT_CONFIG 不是合法 JSON");
  process.exit(2);
}
const layout = {
  version: 1,
  name: "shot",
  root: { kind: "panel", id: "n1", type, config },
};
const b64 = Buffer.from(JSON.stringify(layout), "utf8").toString("base64url");
const url = BASE + "/?layout=" + b64 + (process.env.SHOT_QUERY || "");

const args = [
  "--headless=new",
  "--disable-gpu",
  "--force-device-scale-factor=1",
  "--hide-scrollbars",
  "--no-first-run",
  // 系统里装了代理时，无头 Edge 会把 ws://127.0.0.1 也交给代理，结果是页面永远停在
  // "reconnecting"、截图里一片"等待数据" —— 看起来像面板坏了，其实是图没连上。
  // 这不是猜的：同一份代码在加这两行之前 100% 复现，加了就正常。
  "--no-proxy-server",
  "--proxy-bypass-list=*",
  "--user-data-dir=" + resolve("G:/RGCS/.tmp/edge-profile"),
  "--window-size=" + w + "," + h,
  "--virtual-time-budget=12000",
  "--screenshot=" + out,
  url,
];
const r = spawnSync(EDGE, args, { encoding: "utf8", timeout: 120000 });
if (r.status !== 0) {
  console.log(
    "edge 退出码 " + r.status + "\n" + (r.stderr || "").slice(0, 500),
  );
}
console.log(out);
