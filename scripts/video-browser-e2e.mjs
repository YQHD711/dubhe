#!/usr/bin/env node
// scripts/video-browser-e2e.mjs —— RGCS 视频面板真实浏览器端到端验证（零依赖，Node >= 26）。
//
// 流程：
//   1. H.264 素材（复用 G:/RGCS/.tmp/video-test/test.h264，不存在时用 GStreamer 现场生成）
//   2. 启动 scripts/video-test-rtsp.mjs 测试发布器（默认开 Basic 认证，RTSP URL 带凭据）
//   3. 启动 target/debug/gcsd.exe（随机回环端口、随机 token、独立 data-dir；不接飞控）
//   4. 以独立 --user-data-dir 启动系统 Microsoft Edge（--headless=new），经 CDP 驱动：
//      ?layout=<只含 video 面板的布局>&token=<token> → 原生 setter 填 RTSP URL → 真实鼠标点「连接」
//      → 等 video.state=streaming → 采样 Canvas 像素（注入 rAF 探针）+ 读面板 fps/分辨率/codec
//      → 检查 /video/ws 是否带 token 建立、有无未捕获异常 → 真实鼠标点「断开」验证回到 idle、清画布
//      → 再连接一次验证重连。结束后只清理本脚本启动的进程树与临时目录。
//
// 用法（在 rgcs 目录下）：
//   node scripts/video-browser-e2e.mjs                 # 完整跑一遍；成功后删除临时 run 目录
//   node scripts/video-browser-e2e.mjs --keep          # 保留 .tmp/video-e2e/run-*/（日志、report.json、截图）
//   node scripts/video-browser-e2e.mjs --build         # 先 cargo build -p gcsd --offline（默认不构建）
//   node scripts/video-browser-e2e.mjs --no-basic      # RTSP 发布器不开 Basic 认证
//   node scripts/video-browser-e2e.mjs --disable-gpu   # 额外给 Edge 传 --disable-gpu
//   node scripts/video-browser-e2e.mjs --port 18095 --rtsp-port 8577 --debug-port 9333
//   node scripts/video-browser-e2e.mjs --rtsp-url rtsp://127.0.0.1:8578/live --allow-dark --video-size 640x480 --keep
//     外部实时 RTSP 源（真实摄像头低光画面）+ 暗光判定（不要求 colorful）+ 期望画面尺寸 640×480
// 退出码：0 = PASS，1 = FAIL。默认不依赖 web/dist 是否最新——脚本会对比 web/src 最新 mtime 并警告。

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  openSync,
  closeSync,
  statSync,
  readdirSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import net from "node:net";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TMP_ROOT = "G:/RGCS/.tmp/video-e2e";
const H264_PREFERRED = "G:/RGCS/.tmp/video-test/test.h264";
const GST_LAUNCH =
  "C:/Program Files/gstreamer/1.0/msvc_x86_64/bin/gst-launch-1.0.exe";
const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

function usage() {
  console.log(
    "用法: node scripts/video-browser-e2e.mjs [--keep] [--build] [--no-basic] [--disable-gpu] [--port N] [--rtsp-port N] [--debug-port N] [--rtsp-url URL] [--allow-dark] [--video-size WxH] [--help]",
  );
  console.log(
    "  --keep          保留本次 run 目录（日志 / report.json / screenshot.png）",
  );
  console.log("  --build         启动前执行 cargo build -p gcsd --offline");
  console.log("  --no-basic      测试发布器不启用 Basic 认证");
  console.log("  --rtsp-url URL  使用外部实时 RTSP 源（如摄像头转码流），不启动内置测试发布器");
  console.log(
    "  --allow-dark    暗光/单色真实摄像头模式：不要求 colorful 帧，改用有效解码内容判定（readErrors=0、sampled 足够、latest 颜色数/非黑比例达标）",
  );
  console.log(
    "  --video-size WxH 期望的原始视频/画布尺寸（默认 640x360；真实摄像头 640x480 时传 640x480）",
  );
  console.log(
    "  --disable-gpu   给 Edge 额外传 --disable-gpu（默认不传，保留默认软/硬件解码选择）",
  );
  console.log("  --port N        gcsd HTTP/WS 端口（默认随机空闲端口）");
  console.log("  --rtsp-port N   测试 RTSP 发布器端口（默认随机空闲端口）");
  console.log("  --debug-port N  Edge CDP 调试端口（默认随机空闲端口）");
  console.log("  --help          显示本帮助");
}

function argValue(name, def) {
  const i = process.argv.indexOf("--" + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? def : v;
}
function hasFlag(name) {
  return process.argv.includes("--" + name);
}
if (hasFlag("help") || process.argv.includes("-h")) {
  usage();
  process.exit(0);
}

const KEEP = hasFlag("keep");
const BUILD = hasFlag("build");
const BASIC = !hasFlag("no-basic");
const DISABLE_GPU = hasFlag("disable-gpu");
// --allow-dark：仅影响“画面是否有效上屏/重连后是否重新出画”的像素判定；彩色模式（默认）判定保持原样。
const DARK = hasFlag("allow-dark");
// --video-size WxH：替换脚本内原本硬编码的 640×360 期望（面板显示尺寸、canvas、探针 dims）。
const VIDEO_SIZE_RAW = argValue("video-size", "640x360");
const SIZE_MATCH = /^(\d+)\s*[xX×]\s*(\d+)$/.exec(String(VIDEO_SIZE_RAW).trim());
if (!SIZE_MATCH) {
  console.error(
    "无效的 --video-size: " +
      VIDEO_SIZE_RAW +
      "（期望 WxH，例如 640x360 或 640x480）",
  );
  process.exit(2);
}
const VIDEO_W = Number(SIZE_MATCH[1]);
const VIDEO_H = Number(SIZE_MATCH[2]);
if (!(VIDEO_W >= 2 && VIDEO_H >= 2 && VIDEO_W <= 7680 && VIDEO_H <= 4320)) {
  console.error("无效的 --video-size 尺寸: " + VIDEO_SIZE_RAW);
  process.exit(2);
}
const EXPECTED_SIZE = VIDEO_W + "×" + VIDEO_H;

// 暗光模式专用：画面“有有效解码内容”的判定（不要求 colorful，不修改探针原始统计）。
//   - 非均匀/有少量非黑像素：latest.distinctColors >= 2 且 latest.nonBlackRatio > 0；或
//   - 颜色层次足够：latest.distinctColors >= 8（纯暗灰渐变可能 nonBlack 很少但仍属有效画面）；
//   - 读取的 latest 必须是本次期望尺寸的画面。
function darkFrameValid(latest) {
  if (!latest) return false;
  if (latest.w !== VIDEO_W || latest.h !== VIDEO_H) return false;
  const nonUniformWithLight =
    latest.distinctColors >= 2 && latest.nonBlackRatio > 0;
  const richEnough = latest.distinctColors >= 8;
  return nonUniformWithLight || richEnough;
}
const DARK_RULE_TEXT =
  "readErrors===0 && sampled>=10 && latest " +
  EXPECTED_SIZE +
  " && ((distinctColors>=2 && nonBlackRatio>0) || distinctColors>=8)";
const COLOR_RULE_TEXT =
  "readErrors===0 && latest.colorful===true && colorful>=10 && sampled>=10";

function log(msg) {
  console.log("[video-browser-e2e] " + msg);
}
function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}
function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch (e) {
    return String(v);
  }
}
function redact(text) {
  return String(text)
    .replace(/token=([^&\s'"<>]+)/gi, "token=***")
    .replace(/(rtsps?:\/\/)([^/@\s]+)@/gi, "$1***:***@");
}

// ---------------------------------------------------------------------------
// 进程与端口工具
// ---------------------------------------------------------------------------
function startProc(name, cmd, args, logPath, opts) {
  const fd = openSync(logPath, "a");
  const child = spawn(
    cmd,
    args,
    Object.assign({}, opts || {}, {
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    }),
  );
  closeSync(fd);
  child.__e2e = {
    name: name,
    logPath: logPath,
    exited: false,
    code: null,
    signal: null,
    error: null,
  };
  child.on("exit", function (code, signal) {
    child.__e2e.exited = true;
    child.__e2e.code = code;
    child.__e2e.signal = signal;
  });
  child.on("error", function (err) {
    child.__e2e.error = err;
  });
  return child;
}

function logTail(path, maxLines) {
  try {
    const lines = readFileSync(path, "utf8")
      .split(/\r?\n/)
      .filter(function (l) {
        return l.trim() !== "";
      });
    return lines.slice(-maxLines).join("\n");
  } catch (e) {
    return "(无法读取日志 " + path + ": " + e.message + ")";
  }
}

function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      timeout: 10000,
      windowsHide: true,
    });
  } catch (e) {
    /* ignore */
  }
}

function waitExit(child, ms) {
  return new Promise(function (res) {
    if (!child || child.__e2e.exited || child.exitCode !== null)
      return res(true);
    let done = false;
    const t = setTimeout(function () {
      if (!done) {
        done = true;
        res(false);
      }
    }, ms);
    child.once("exit", function () {
      if (!done) {
        done = true;
        clearTimeout(t);
        res(true);
      }
    });
  });
}

function freePort() {
  return new Promise(function (res, rej) {
    const s = net.createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", function () {
      const p = s.address().port;
      s.close(function () {
        res(p);
      });
    });
  });
}
async function distinctFreePorts(n, skip) {
  const out = [];
  const used = new Set(skip || []);
  let guard = 0;
  while (out.length < n && guard++ < 50) {
    const p = await freePort();
    if (!used.has(p)) {
      used.add(p);
      out.push(p);
    }
  }
  if (out.length < n) throw new Error("无法找到足够的空闲端口");
  return out;
}

function probeTcp(port) {
  return new Promise(function (res) {
    const s = net.connect({ host: "127.0.0.1", port: port });
    let done = false;
    const fin = function (v) {
      if (done) return;
      done = true;
      s.destroy();
      res(v);
    };
    s.setTimeout(500);
    s.once("connect", function () {
      fin(true);
    });
    s.once("timeout", function () {
      fin(false);
    });
    s.once("error", function () {
      fin(false);
    });
  });
}

async function waitTcp(port, timeoutMs, label, child) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.__e2e.error)
      throw new Error(label + " 启动失败: " + child.__e2e.error.message);
    if (child && child.__e2e.exited)
      throw new Error(
        label +
          " 提前退出 code=" +
          child.__e2e.code +
          " 日志尾部:\n" +
          logTail(child.__e2e.logPath, 20),
      );
    if (await probeTcp(port)) return;
    await sleep(120);
  }
  throw new Error("等待 " + label + " 端口 " + port + " 就绪超时");
}

async function waitHttp(url, timeoutMs, child, label) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child && child.__e2e.error)
      throw new Error(label + " 启动失败: " + child.__e2e.error.message);
    if (child && child.__e2e.exited)
      throw new Error(
        label +
          " 提前退出 code=" +
          child.__e2e.code +
          " 日志尾部:\n" +
          logTail(child.__e2e.logPath, 20),
      );
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.status > 0) {
        try {
          await r.body?.cancel();
        } catch (e) {
          /* ignore */
        }
        return;
      }
    } catch (e) {
      lastErr = e;
    }
    await sleep(150);
  }
  throw new Error(
    "等待 " +
      label +
      " (" +
      url +
      ") 超时: " +
      (lastErr ? lastErr.message : ""),
  );
}

// ---------------------------------------------------------------------------
// 页面内函数（通过 Function.prototype.toString 发到 Edge 里执行，必须自包含）
// ---------------------------------------------------------------------------
function readPanel() {
  const vp = document.querySelector(".vp");
  if (!vp) return { mounted: false };
  const hdr = vp.querySelector(".hdr");
  const st = vp.querySelector(".st");
  const cv = vp.querySelector('canvas[aria-label="视频画面"]');
  const input = vp.querySelector('input[aria-label="RTSP 视频地址"]');
  const dims = hdr
    ? Array.from(hdr.querySelectorAll(".dim")).map(function (e) {
        return (e.textContent || "").trim();
      })
    : [];
  let codec = "";
  let size = "";
  let fpsText = "";
  for (const t of dims) {
    if (t.indexOf("codec ") === 0) codec = t.slice(6).trim();
    else if (t.indexOf("解码 ") === 0) fpsText = t;
    else if (t === "—" || t.indexOf("×") >= 0) size = t;
  }
  const fpsM = fpsText.match(/([0-9]+)/);
  const btns = Array.from(vp.querySelectorAll("button")).map(function (b) {
    return {
      text: (b.textContent || "").trim(),
      disabled: !!b.disabled,
      cls: String(b.className),
    };
  });
  const warn = Array.from(vp.querySelectorAll(".warn")).map(function (e) {
    return (e.textContent || "").trim();
  });
  const detailEl = vp.querySelector(".detail");
  const overlayEl = vp.querySelector(".overlay");
  let tokenStored = "";
  try {
    tokenStored = localStorage.getItem("rgcs.token") || "";
  } catch (e) {
    tokenStored = "";
  }
  let title = document.title || "";
  return {
    mounted: true,
    state: st ? st.getAttribute("data-state") : null,
    stateText: st ? (st.textContent || "").trim() : "",
    codec: codec,
    size: size,
    fpsText: fpsText,
    fps: fpsM ? Number(fpsM[1]) : null,
    warns: warn,
    detail: detailEl ? (detailEl.textContent || "").trim() : "",
    overlay: overlayEl ? (overlayEl.textContent || "").trim() : "",
    canvas: cv ? { width: cv.width, height: cv.height } : null,
    buttons: btns,
    inputDisabled: input ? !!input.disabled : null,
    inputValue: input ? input.value : "",
    tokenInStorage: tokenStored,
    title: title,
  };
}

function fillInput(value) {
  const input = document.querySelector('input[aria-label="RTSP 视频地址"]');
  if (!input) return { ok: false, why: "input not found" };
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  ).set;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return { ok: true, length: input.value.length, disabled: !!input.disabled };
}

function locateButton(text) {
  const vp = document.querySelector(".vp");
  if (!vp) return null;
  const b = Array.from(vp.querySelectorAll("button")).find(function (x) {
    return (x.textContent || "").trim() === text;
  });
  if (!b) return null;
  b.scrollIntoView({ block: "center", inline: "center" });
  const r = b.getBoundingClientRect();
  return {
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
    width: r.width,
    height: r.height,
    disabled: !!b.disabled,
    text: text,
  };
}

function installProbe() {
  if (window.__videoE2E) {
    window.__videoE2E.S.running = true;
    return true;
  }
  const S = {
    running: true,
    ticks: 0,
    sampled: 0,
    colorful: 0,
    black: 0,
    white: 0,
    readErrors: 0,
    lastReadError: "",
    distinctSignatures: 0,
    firstColorAt: 0,
    lastColorAt: 0,
    dims: [],
    latest: null,
    colorTimeline: [],
  };
  const sigs = new Set();
  window.__videoE2E = {
    S: S,
    stop: function () {
      S.running = false;
    },
  };
  function tick() {
    if (!S.running) return;
    S.ticks++;
    try {
      const cv = document.querySelector('canvas[aria-label="视频画面"]');
      if (cv && cv.width > 1 && cv.height > 1) {
        const ctx = cv.getContext("2d");
        const img = ctx.getImageData(0, 0, cv.width, cv.height);
        const d = img.data;
        const w = cv.width;
        const h = cv.height;
        const n = w * h;
        let nonBlack = 0;
        let nonWhite = 0;
        let sat = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        const colors = new Set();
        let sig = 2166136261 >>> 0;
        const stepX = Math.max(1, Math.floor(w / 20));
        const stepY = Math.max(1, Math.floor(h / 12));
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const r = d[i];
            const g = d[i + 1];
            const b = d[i + 2];
            const mx = Math.max(r, g, b);
            const mn = Math.min(r, g, b);
            if (mx > 24) nonBlack++;
            if (mn < 240) nonWhite++;
            if (mx - mn > 32) sat++;
            sumR += r;
            sumG += g;
            sumB += b;
            colors.add(((r >> 5) << 10) | ((g >> 5) << 5) | (b >> 5));
            if (y % stepY === 0 && x % stepX === 0) {
              sig ^= ((r >> 3) << 16) | ((g >> 3) << 8) | (b >> 3);
              sig = Math.imul(sig, 16777619) >>> 0;
            }
          }
        }
        const meanR = Math.round(sumR / n);
        const meanG = Math.round(sumG / n);
        const meanB = Math.round(sumB / n);
        const nonBlackRatio = nonBlack / n;
        const nonWhiteRatio = nonWhite / n;
        const satRatio = sat / n;
        const colorful =
          nonBlackRatio > 0.2 &&
          nonWhiteRatio > 0.2 &&
          colors.size >= 16 &&
          satRatio > 0.02;
        S.sampled++;
        if (nonBlackRatio < 0.02) S.black++;
        if (nonWhiteRatio < 0.02) S.white++;
        if (colorful) {
          S.colorful++;
          const now = performance.now();
          if (!S.firstColorAt) S.firstColorAt = now;
          S.lastColorAt = now;
          if (
            S.colorTimeline.length < 60 &&
            (!S.lastTimelineAt || now - S.lastTimelineAt >= 250)
          ) {
            S.colorTimeline.push(Math.round(now));
            S.lastTimelineAt = now;
          }
        }
        if (
          !S.dims.some(function (dim) {
            return dim.w === w && dim.h === h;
          })
        )
          S.dims.push({ w: w, h: h });
        sigs.add(sig);
        S.distinctSignatures = sigs.size;
        S.latest = {
          w: w,
          h: h,
          meanR: meanR,
          meanG: meanG,
          meanB: meanB,
          distinctColors: colors.size,
          nonBlackRatio: Number(nonBlackRatio.toFixed(3)),
          nonWhiteRatio: Number(nonWhiteRatio.toFixed(3)),
          satRatio: Number(satRatio.toFixed(3)),
          colorful: colorful,
          sig: sig.toString(16),
        };
      }
    } catch (e) {
      S.readErrors++;
      if (!S.lastReadError) S.lastReadError = String((e && e.message) || e);
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  return true;
}

function readProbe() {
  const P = window.__videoE2E;
  if (!P) return null;
  const S = P.S;
  return {
    running: S.running,
    ticks: S.ticks,
    sampled: S.sampled,
    colorful: S.colorful,
    black: S.black,
    white: S.white,
    readErrors: S.readErrors,
    lastReadError: S.lastReadError || "",
    distinctSignatures: S.distinctSignatures,
    firstColorAt: S.firstColorAt,
    lastColorAt: S.lastColorAt,
    dims: S.dims,
    latest: S.latest,
    colorTimelineSpanMs:
      S.colorTimeline.length >= 2
        ? S.colorTimeline[S.colorTimeline.length - 1] - S.colorTimeline[0]
        : 0,
    colorSamples: S.colorTimeline.length,
  };
}

// ---------------------------------------------------------------------------
// 极简 CDP 客户端（Node 全局 WebSocket）
// ---------------------------------------------------------------------------
class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.ws = null;
    this.closed = false;
  }
  open() {
    const self = this;
    return new Promise(function (res, rej) {
      const ws = new WebSocket(self.url);
      self.ws = ws;
      let settled = false;
      const timer = setTimeout(function () {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch (e) {
            /* ignore */
          }
          rej(new Error("CDP 连接超时"));
        }
      }, 15000);
      ws.addEventListener("open", function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res();
      });
      ws.addEventListener("error", function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rej(new Error("CDP WebSocket 连接错误"));
      });
      ws.addEventListener("message", function (ev) {
        self._onMessage(ev.data);
      });
      ws.addEventListener("close", function () {
        self.closed = true;
        for (const p of self.pending.values())
          p.rej(new Error("CDP 连接已关闭（等待 " + p.method + "）"));
        self.pending.clear();
      });
    });
  }
  _onMessage(data) {
    let text;
    if (typeof data === "string") text = data;
    else if (data instanceof ArrayBuffer)
      text = Buffer.from(data).toString("utf8");
    else if (ArrayBuffer.isView(data))
      text = Buffer.from(
        data.buffer,
        data.byteOffset,
        data.byteLength,
      ).toString("utf8");
    else text = String(data);
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error)
        p.rej(
          new Error(
            p.method +
              ": " +
              (msg.error.message || "CDP error " + msg.error.code),
          ),
        );
      else p.res(msg.result || {});
      return;
    }
    if (msg.method) {
      const list = this.handlers.get(msg.method);
      if (list)
        for (const fn of list) {
          try {
            fn(msg.params || {});
          } catch (e) {
            /* ignore handler error */
          }
        }
    }
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params) {
    const self = this;
    const id = ++this.nextId;
    return new Promise(function (res, rej) {
      if (self.closed || !self.ws) return rej(new Error("CDP 未连接"));
      self.pending.set(id, { res: res, rej: rej, method: method });
      try {
        self.ws.send(
          JSON.stringify({ id: id, method: method, params: params || {} }),
        );
      } catch (e) {
        self.pending.delete(id);
        rej(e);
      }
    });
  }
  close() {
    try {
      this.ws && this.ws.close();
    } catch (e) {
      /* ignore */
    }
  }
}

let cdp = null;
async function evalInPage(expr) {
  const r = await cdp.send("Runtime.evaluate", {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    const desc =
      (d.exception && (d.exception.description || d.exception.value)) ||
      d.text ||
      "unknown";
    throw new Error("页面内求值抛错: " + String(desc).split("\n")[0]);
  }
  return r.result ? r.result.value : undefined;
}
function callPage(fn, arg) {
  return evalInPage(
    "(" +
      fn.toString() +
      ")(" +
      (arg === undefined ? "" : JSON.stringify(arg)) +
      ")",
  );
}
function hitTest(pt) {
  const el = document.elementFromPoint(pt.x, pt.y);
  if (!el) return null;
  return {
    tag: el.tagName,
    cls: String(el.className || ""),
    text: (el.textContent || "").trim().slice(0, 24),
    matches: (el.textContent || "").trim() === pt.text,
  };
}
async function clickButtonReal(text) {
  const p = await callPage(locateButton, text);
  if (!p) throw new Error("找不到按钮「" + text + "」");
  if (p.disabled) throw new Error("按钮「" + text + "」处于 disabled 状态");
  if (!(p.width >= 2 && p.height >= 2))
    throw new Error("按钮「" + text + "」没有可见尺寸: " + safeJson(p));
  const hit = await callPage(hitTest, { x: p.x, y: p.y, text: text });
  if (!hit || !hit.matches)
    throw new Error(
      "按钮「" +
        text +
        "」中心点被其他元素遮挡/命中失败: " +
        safeJson({ p: p, hit: hit }),
    );
  try {
    await cdp.send("Page.bringToFront");
  } catch (e) {
    /* 旧版本可能不支持 */
  }
  const base = { x: p.x, y: p.y, button: "left", clickCount: 1 };
  await cdp.send(
    "Input.dispatchMouseEvent",
    Object.assign({ type: "mouseMoved", x: p.x, y: p.y }, {}),
  );
  await cdp.send(
    "Input.dispatchMouseEvent",
    Object.assign({ type: "mousePressed", buttons: 1 }, base),
  );
  await cdp.send(
    "Input.dispatchMouseEvent",
    Object.assign({ type: "mouseReleased", buttons: 0 }, base),
  );
  return Object.assign({}, p, { hit: hit });
}

async function waitFor(label, fn, timeoutMs, intervalMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  let lastVal;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      lastVal = v;
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs || 150);
  }
  let detail = "";
  if (lastErr) detail += " err=" + lastErr.message;
  if (lastVal !== undefined && lastVal !== null && lastVal !== false)
    detail += " last=" + safeJson(lastVal).slice(0, 600);
  throw new Error("等待超时: " + label + detail);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
let edgeChild = null;
let gcsdChild = null;
let rtspChild = null;
let runDir = "";
const checks = [];
const evidence = {};
const consoleErrors = [];
const logErrors = [];
const exceptions = [];
const rawSockets = [];
const rawFrames = [];
const closedRequestIds = new Set();
let fatal = null;
let resultsPrinted = false;

function check(name, ok, detail) {
  checks.push({
    name: name,
    ok: !!ok,
    detail: detail === undefined ? "" : detail,
  });
  log((ok ? "[ok]   " : "[FAIL] ") + name + (detail ? " — " + detail : ""));
}
function videoRelated(text) {
  return /video|VideoDecoder|VideoFrame|EncodedVideoChunk|WebCodecs|RTSP|rtsp|解码|video\/ws/i.test(
    text,
  );
}
function collectErrors() {
  const all = [];
  for (const e of exceptions)
    all.push({ kind: "exception", text: redact(e.text) });
  for (const e of consoleErrors)
    all.push({ kind: "console." + e.type, text: redact(e.text) });
  for (const e of logErrors)
    all.push({
      kind: "log." + e.source,
      text: redact(e.text) + (e.url ? " @ " + redact(e.url) : ""),
    });
  return all;
}

async function snapshotPanel() {
  try {
    const p = await callPage(readPanel);
    delete p.inputValue;
    delete p.tokenInStorage;
    return p;
  } catch (e) {
    return { snapshotError: e.message };
  }
}
async function snapshotProbe() {
  try {
    return await callPage(readProbe);
  } catch (e) {
    return { snapshotError: e.message };
  }
}

async function main() {
  const startedAt = new Date();
  mkdirSync(TMP_ROOT, { recursive: true });
  runDir = join(
    TMP_ROOT,
    "run-" + startedAt.toISOString().replace(/[:.]/g, "-") + "-" + process.pid,
  );
  mkdirSync(runDir, { recursive: true });
  const profileDir = join(runDir, "edge-profile");
  mkdirSync(profileDir, { recursive: true });

  // ---- Edge 可执行文件 ----
  const EDGE = EDGE_CANDIDATES.find(function (p) {
    return existsSync(p);
  });
  if (!EDGE)
    throw new Error("找不到 Microsoft Edge: " + EDGE_CANDIDATES.join(" | "));
  const edgeFileVersion = (function () {
    try {
      const r = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          "(Get-Item '" +
            EDGE.replace(/'/g, "''") +
            "').VersionInfo.ProductVersion",
        ],
        { encoding: "utf8", timeout: 15000, windowsHide: true },
      );
      return (r.stdout || "").trim();
    } catch (e) {
      return "";
    }
  })();

  // ---- H.264 素材 ----
  let h264 = H264_PREFERRED;
  if (!existsSync(h264) || statSync(h264).size < 1000) {
    log("未找到可复用的 H.264 素材，现场用 GStreamer 生成: " + h264);
    if (!existsSync(GST_LAUNCH))
      throw new Error("缺少 H.264 素材且找不到 GStreamer: " + GST_LAUNCH);
    h264 = join(TMP_ROOT, "generated", "test.h264");
    mkdirSync(dirname(h264), { recursive: true });
    const g = spawnSync(
      GST_LAUNCH,
      [
        "videotestsrc",
        "num-buffers=45",
        "!",
        "video/x-raw,width=640,height=360,framerate=15/1",
        "!",
        "openh264enc",
        "!",
        "h264parse",
        "!",
        "filesink",
        "location=" + h264.replace(/\\/g, "/"),
      ],
      { encoding: "utf8", timeout: 90000, windowsHide: true },
    );
    if (g.status !== 0 || !existsSync(h264) || statSync(h264).size < 1000) {
      throw new Error(
        "GStreamer 生成素材失败 status=" +
          g.status +
          "\n" +
          String(g.stdout || "").slice(-800) +
          "\n" +
          String(g.stderr || "").slice(-800),
      );
    }
  }
  evidence.h264 = { path: h264, bytes: statSync(h264).size };
  log("H.264 素材: " + h264 + " (" + statSync(h264).size + " bytes)");

  // ---- 产物新鲜度提示 ----
  const distIndex = join(REPO_ROOT, "web", "dist", "index.html");
  if (!existsSync(distIndex))
    throw new Error(
      "缺少 web/dist/index.html：请先在 rgcs 下执行 pnpm build",
    );
  let newestSrc = 0;
  let newestSrcFile = "";
  (function walk(dir) {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory()) walk(p);
      else {
        const m = statSync(p).mtimeMs;
        if (m > newestSrc) {
          newestSrc = m;
          newestSrcFile = p;
        }
      }
    }
  })(join(REPO_ROOT, "web", "src"));
  const distM = statSync(distIndex).mtimeMs;
  if (newestSrc > distM)
    log(
      "警告: web/dist 可能旧于 web/src（最新源文件 " +
        newestSrcFile +
        "）；先 pnpm build 才能保证测到最新前端",
    );
  evidence.dist = {
    indexMtime: new Date(distM).toISOString(),
    newestSrcMtime: new Date(newestSrc).toISOString(),
    staleWarning: newestSrc > distM,
  };

  // ---- 端口 ----
  const skip = [];
  const fixedG = argValue("port", null);
  if (fixedG) skip.push(Number(fixedG));
  const fixedR = argValue("rtsp-port", null);
  if (fixedR) skip.push(Number(fixedR));
  const fixedD = argValue("debug-port", null);
  if (fixedD) skip.push(Number(fixedD));
  const free = await distinctFreePorts(3, skip);
  const gcsdPort = fixedG ? Number(fixedG) : free[0];
  const rtspPort = fixedR ? Number(fixedR) : free[1];
  const debugPort = fixedD ? Number(fixedD) : free[2];
  const TOKEN = "e2e-video-" + randomBytes(9).toString("hex");
  const RTSP_USER = "camuser";
  const RTSP_PASS = "cam" + randomBytes(4).toString("hex");
  // --rtsp-url：使用外部已运行的 RTSP 源（如笔记本摄像头实时转码流），不再启动内置测试发布器。
  const externalRtsp = argValue("rtsp-url", null);
  const rtspUrl =
    externalRtsp ||
    (BASIC
      ? "rtsp://" +
        RTSP_USER +
        ":" +
        RTSP_PASS +
        "@127.0.0.1:" +
        rtspPort +
        "/live"
      : "rtsp://127.0.0.1:" + rtspPort + "/live");
  evidence.ports = { gcsd: gcsdPort, rtsp: rtspPort, debug: debugPort };
  evidence.pixelCheck = {
    mode: DARK ? "dark" : "colorful",
    allowDark: DARK,
    expectedSize: EXPECTED_SIZE,
    rule: DARK ? DARK_RULE_TEXT : COLOR_RULE_TEXT,
    externalRtsp: !!externalRtsp,
  };
  log(
    "画面判定模式: " +
      (DARK
        ? "dark（--allow-dark：允许低光/单色真实摄像头画面，不要求 colorful；规则 " +
          DARK_RULE_TEXT +
          "）"
        : "colorful（默认：要求彩条彩色帧，规则 " +
          COLOR_RULE_TEXT +
          "）") +
      " / 期望尺寸 " +
      EXPECTED_SIZE,
  );
  log(
    "端口: gcsd=" +
      gcsdPort +
      " rtsp=" +
      rtspPort +
      " cdp=" +
      debugPort +
      " basic=" +
      BASIC,
  );

  // ---- 测试发布器（外部 RTSP 源时跳过）----
  if (externalRtsp) {
    log("使用外部 RTSP 源: " + redact(rtspUrl));
  } else {
    const rtspArgs = [
      join(REPO_ROOT, "scripts", "video-test-rtsp.mjs"),
      "--h264",
      h264,
      "--port",
      String(rtspPort),
    ];
    if (BASIC) rtspArgs.push("--user", RTSP_USER, "--pass", RTSP_PASS);
    rtspChild = startProc(
      "rtsp-test",
      process.execPath,
      rtspArgs,
      join(runDir, "rtsp.log"),
      { cwd: REPO_ROOT },
    );
    await waitTcp(rtspPort, 15000, "RTSP 测试发布器", rtspChild);
    await sleep(200);
    log("RTSP 测试发布器就绪: " + redact(rtspUrl));
  }

  // ---- gcsd ----
  const gcsdExe = join(REPO_ROOT, "target", "debug", "gcsd.exe");
  if (BUILD) {
    log("--build: cargo build -p gcsd --offline");
    const b = spawnSync("cargo", ["build", "-p", "gcsd", "--offline"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    if (b.status !== 0)
      throw new Error("cargo build -p gcsd 失败 status=" + b.status);
  }
  if (!existsSync(gcsdExe))
    throw new Error(
      "缺少 target/debug/gcsd.exe；请先 cargo build -p gcsd --offline 或加 --build",
    );
  evidence.gcsd = {
    exe: gcsdExe,
    mtime: new Date(statSync(gcsdExe).mtimeMs).toISOString(),
  };
  const gcsdArgs = [
    "--listen",
    "127.0.0.1:" + gcsdPort,
    "--token",
    TOKEN,
    "--data-dir",
    join(runDir, "data"),
    "--web",
    join(REPO_ROOT, "web", "dist"),
    "--no-params",
    "--source",
    "udpin:127.0.0.1:0",
  ];
  gcsdChild = startProc("gcsd", gcsdExe, gcsdArgs, join(runDir, "gcsd.log"), {
    cwd: REPO_ROOT,
  });
  await waitHttp(
    "http://127.0.0.1:" + gcsdPort + "/",
    25000,
    gcsdChild,
    "gcsd",
  );
  log(
    "gcsd 就绪: http://127.0.0.1:" +
      gcsdPort +
      "/（token 已设置，--no-params，独立 data-dir）",
  );

  // ---- Edge ----
  const edgeArgs = [
    "--headless=new",
    "--remote-debugging-port=" + debugPort,
    "--remote-allow-origins=*",
    "--user-data-dir=" + profileDir,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-component-update",
    "--disable-background-networking",
    "--mute-audio",
    "--hide-scrollbars",
    "--window-size=1280,820",
    "--disable-features=msEdgeFirstRunExperience",
  ];
  if (DISABLE_GPU) edgeArgs.push("--disable-gpu");
  edgeArgs.push("about:blank");
  edgeChild = startProc("msedge", EDGE, edgeArgs, join(runDir, "edge.log"), {
    cwd: REPO_ROOT,
  });
  await waitHttp(
    "http://127.0.0.1:" + debugPort + "/json/version",
    30000,
    edgeChild,
    "Edge CDP",
  );
  const versionInfo = await (
    await fetch("http://127.0.0.1:" + debugPort + "/json/version")
  ).json();
  evidence.edge = {
    path: EDGE,
    productVersion: edgeFileVersion,
    browser: versionInfo.Browser || "",
    userAgent: versionInfo["User-Agent"] || "",
    disableGpu: DISABLE_GPU,
    headless: "new",
  };
  log(
    "Edge 已启动: " +
      (versionInfo.Browser || "") +
      " / file " +
      edgeFileVersion +
      " / profile=" +
      profileDir,
  );

  const targets = await (
    await fetch("http://127.0.0.1:" + debugPort + "/json/list")
  ).json();
  const pageTarget = targets.find(function (t) {
    return t.type === "page" && typeof t.webSocketDebuggerUrl === "string";
  });
  if (!pageTarget)
    throw new Error(
      "找不到可用的 Edge page target: " + safeJson(targets).slice(0, 500),
    );
  cdp = new Cdp(pageTarget.webSocketDebuggerUrl);
  await cdp.open();
  evidence.cdp = { targetId: pageTarget.id || "", type: pageTarget.type };

  cdp.on("Runtime.exceptionThrown", function (p) {
    const d = p.exceptionDetails || {};
    const ex = d.exception || {};
    exceptions.push({
      text: String(ex.description || d.text || "unknown"),
      line: d.lineNumber,
      column: d.columnNumber,
      url: d.url || "",
    });
  });
  cdp.on("Runtime.consoleAPICalled", function (p) {
    if (p.type !== "error" && p.type !== "assert") return;
    const text = (p.args || [])
      .map(function (a) {
        return a.value !== undefined
          ? String(a.value)
          : a.description || a.unserializableValue || a.type;
      })
      .join(" ");
    consoleErrors.push({ type: p.type, text: text });
  });
  cdp.on("Log.entryAdded", function (p) {
    const e = p.entry || {};
    if (e.level === "error" || e.level === "warning")
      logErrors.push({
        level: e.level,
        source: e.source || "",
        text: String(e.text || ""),
        url: e.url || "",
      });
  });
  cdp.on("Network.webSocketCreated", function (p) {
    const rec = {
      requestId: p.requestId,
      url: p.url || "",
      redactedUrl: redact(p.url || ""),
    };
    rawSockets.push(rec);
  });
  cdp.on("Network.webSocketClosed", function (p) {
    if (p.requestId) closedRequestIds.add(p.requestId);
  });
  cdp.on("Network.webSocketFrameReceived", function (p) {
    if (!p.response) return;
    const payload = String(p.response.payloadData || "");
    let head = "";
    if (p.response.opcode === 2) {
      try {
        head = Buffer.from(payload.slice(0, 32), "base64")
          .subarray(0, 16)
          .toString("hex");
      } catch (e) {
        head = "";
      }
    }
    rawFrames.push({
      requestId: p.requestId,
      opcode: p.response.opcode,
      base64Len: payload.length,
      head: head,
      t: Date.now(),
    });
  });

  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Log.enable");
  await cdp.send("Network.enable");

  // ---- 打开页面（只含 video 面板的布局 + token）----
  const layout = {
    version: 1,
    name: "video-e2e",
    root: { kind: "panel", id: "v-e2e-1", type: "video", config: {} },
  };
  const layoutB64 = Buffer.from(JSON.stringify(layout), "utf8").toString(
    "base64url",
  );
  const appUrl =
    "http://127.0.0.1:" +
    gcsdPort +
    "/?token=" +
    encodeURIComponent(TOKEN) +
    "&layout=" +
    layoutB64;
  const nav = await cdp.send("Page.navigate", { url: appUrl });
  if (nav.errorText) throw new Error("Page.navigate 失败: " + nav.errorText);
  await waitFor(
    "document.readyState=complete",
    async function () {
      return (await evalInPage("document.readyState")) === "complete";
    },
    20000,
    120,
  );
  await waitFor(
    "VideoPanel 挂载",
    async function () {
      const p = await callPage(readPanel);
      return p && p.mounted;
    },
    20000,
    120,
  );
  const ready = await waitFor(
    "VideoPanel 可用（主 /ws 已连接、input 不再 disabled）",
    async function () {
      const p = await callPage(readPanel);
      return p && p.mounted && p.inputDisabled === false ? p : null;
    },
    25000,
    150,
  );
  evidence.page = {
    title: ready.title,
    controlSocketRawCount: rawSockets.length,
    urlAfterLoad: redact((await evalInPage("location.href")) || ""),
  };

  check(
    "页面加载并挂载 VideoPanel（?layout= base64url）",
    ready.mounted === true && ready.state === "idle",
    "state=" + ready.state + "/" + ready.stateText + " title=" + ready.title,
  );
  check(
    "主 /ws 已连接，token 鉴权通过，视频面板可配置且初始 idle",
    ready.inputDisabled === false,
    "inputDisabled=" +
      ready.inputDisabled +
      " localError=" +
      safeJson(ready.warns),
  );
  check(
    "页面 URL 的 ?token= 已存入 localStorage(rgcs.token)",
    ready.tokenInStorage === TOKEN && ready.tokenInStorage !== "",
    "persisted=" + (ready.tokenInStorage === TOKEN),
  );

  const caps = await evalInPage(
    "(function(){ return { VideoDecoder: typeof window.VideoDecoder, EncodedVideoChunk: typeof window.EncodedVideoChunk, VideoFrame: typeof window.VideoFrame, secureContext: window.isSecureContext === true, crossOriginIsolated: window.crossOriginIsolated === true, ua: navigator.userAgent }; })()",
  );
  evidence.webCodecs = {
    VideoDecoder: caps.VideoDecoder,
    EncodedVideoChunk: caps.EncodedVideoChunk,
    VideoFrame: caps.VideoFrame,
    secureContext: caps.secureContext,
  };
  check(
    "Edge 提供 WebCodecs（VideoDecoder / EncodedVideoChunk / VideoFrame）",
    caps.VideoDecoder === "function" &&
      caps.EncodedVideoChunk === "function" &&
      caps.VideoFrame === "function",
    safeJson(evidence.webCodecs),
  );

  // ---- 安装 rAF Canvas 探针 + 填 RTSP URL ----
  await callPage(installProbe);
  const filled = await callPage(fillInput, rtspUrl);
  check(
    "原生 input.value setter + input 事件填入 RTSP URL",
    filled.ok === true && filled.length === rtspUrl.length,
    "length=" + filled.length + " disabled=" + filled.disabled,
  );
  const connectLoc = await waitFor(
    "「连接」按钮可用",
    async function () {
      const b = await callPage(locateButton, "连接");
      return b && !b.disabled && b.width >= 2 && b.height >= 2 ? b : null;
    },
    5000,
    100,
  );

  // ---- 点「连接」（真实鼠标事件）----
  const clickConnect = await clickButtonReal("连接");
  evidence.connectClick = {
    x: Math.round(clickConnect.x),
    y: Math.round(clickConnect.y),
    width: clickConnect.width,
    height: clickConnect.height,
  };

  await waitFor(
    "video.state → streaming",
    async function () {
      const p = await callPage(readPanel);
      if (p.state === "error" || p.state === "unsupported")
        throw new Error(
          "面板进入 " +
            p.state +
            ": " +
            p.stateText +
            " warns=" +
            safeJson(p.warns) +
            " detail=" +
            p.detail,
        );
      return p.state === "streaming" ? p : null;
    },
    20000,
    120,
  );
  const streamingAt = Date.now();

  // 后端只从关键帧开始给新客户端转发：/video/ws 可能在首个 IDR 之后才建好，需等下一个 IDR
  // （样本 45 帧 @15fps → IDR 周期约 3 秒；真实摄像头 gop-size=15 @15fps → 约 1 秒），
  // 因此先等首帧有效画面上屏（彩色模式：首帧彩色；暗光模式：首帧有有效解码内容），再做 2.8 秒统计。
  const paint = await waitFor(
    DARK
      ? "Canvas 出现首帧有效暗光画面（等待关键帧 + WebCodecs 解码 + 绘制；dark 模式不要求 colorful）"
      : "Canvas 出现首帧彩色画面（等待关键帧 + WebCodecs 解码 + 绘制）",
    async function () {
      const p = await callPage(readPanel);
      if (p.state === "error" || p.state === "unsupported")
        throw new Error(
          "面板进入 " +
            p.state +
            ": " +
            p.stateText +
            " warns=" +
            safeJson(p.warns) +
            " detail=" +
            p.detail,
        );
      const pr = await callPage(readProbe);
      const onCanvas =
        p.canvas && p.canvas.width === VIDEO_W && p.canvas.height === VIDEO_H;
      // 彩色模式（默认）：与原脚本完全一致，要求首个 colorful 采样帧。
      // 暗光模式：readErrors===0 且已有采样，latest 为期望尺寸且满足“有效解码内容”判定（不要求 colorful）。
      const painted = DARK
        ? pr &&
          pr.readErrors === 0 &&
          pr.sampled >= 1 &&
          darkFrameValid(pr.latest)
        : pr && pr.colorful > 0;
      return painted && onCanvas ? { probe: pr, panel: p } : null;
    },
    DARK ? 15000 : 12000,
    120,
  );
  const firstPaintWaitMs = Date.now() - streamingAt;
  const framesBeforeWindow = rawFrames.length;
  evidence.firstPaint = {
    mode: DARK ? "dark" : "colorful",
    waitAfterStreamingMs: firstPaintWaitMs,
    state: paint.panel.state,
    canvas: paint.panel.canvas,
    overlay: paint.panel.overlay,
    colorfulSamples: paint.probe.colorful,
    sampled: paint.probe.sampled,
    latest: paint.probe.latest,
  };
  log(
    (DARK
      ? "首帧有效暗光画面已上屏（streaming 后 " +
        firstPaintWaitMs +
        "ms；sampled=" +
        paint.probe.sampled +
        " colorful=" +
        paint.probe.colorful +
        " distinctColors=" +
        (paint.probe.latest && paint.probe.latest.distinctColors) +
        " nonBlackRatio=" +
        (paint.probe.latest && paint.probe.latest.nonBlackRatio) +
        "），开始 2.8 秒采样…"
      : "首帧彩色画面已上屏（streaming 后 " +
        firstPaintWaitMs +
        "ms），开始 2.8 秒采样…"),
  );

  // ---- 采样 2.8 秒：面板 fps/尺寸/codec + Canvas 像素 ----
  const SERIES_MS = 2800;
  const series = [];
  const t0 = Date.now();
  while (Date.now() - t0 < SERIES_MS) {
    const p = await callPage(readPanel);
    series.push({
      t: Date.now() - t0,
      state: p.state,
      fps: p.fps,
      size: p.size,
      codec: p.codec,
      canvas: p.canvas,
    });
    await sleep(200);
  }
  const last = await callPage(readPanel);
  const probe = await callPage(readProbe);
  const videoReqIds = new Set(
    rawSockets
      .filter(function (s) {
        return /\/video\/ws(\?|$)/.test(s.url);
      })
      .map(function (s) {
        return s.requestId;
      }),
  );
  const vf = rawFrames.filter(function (f) {
    return videoReqIds.has(f.requestId);
  });
  const vfBinary = vf.filter(function (f) {
    return f.opcode === 2;
  });
  const tFirstFrame = vf.length ? vf[0].t : 0;
  evidence.videoFrames = {
    received: vf.length,
    binary: vfBinary.length,
    text: vf.length - vfBinary.length,
    firstAtMsAfterStreaming: tFirstFrame ? tFirstFrame - streamingAt : null,
    configFrames: vfBinary.filter(function (f) {
      return f.head.slice(6, 8) === "01";
    }).length,
    keyFrames: vfBinary.filter(function (f) {
      return (
        f.head.slice(6, 8) === "02" &&
        (parseInt(f.head.slice(8, 10), 16) & 1) === 1
      );
    }).length,
    firstSix: vf.slice(0, 6).map(function (f) {
      return {
        t: f.t - streamingAt,
        opcode: f.opcode,
        base64Len: f.base64Len,
        head: f.head,
      };
    }),
  };
  const nonZeroFps = series.filter(function (s) {
    return s.fps !== null && s.fps > 0;
  });
  const maxFps = series.reduce(function (m, s) {
    return s.fps !== null && s.fps > m ? s.fps : m;
  }, 0);
  const firstNonZero = nonZeroFps.length ? nonZeroFps[0] : null;
  evidence.stream = {
    state: last.state,
    stateText: last.stateText,
    codec: last.codec,
    size: last.size,
    fpsText: last.fpsText,
    fps: last.fps,
    canvas: last.canvas,
    overlay: last.overlay,
    warns: last.warns,
    detail: last.detail,
    buttons: last.buttons,
  };
  evidence.fpsSeries = series;
  evidence.fps = {
    samples: series.length,
    nonzeroSamples: nonZeroFps.length,
    max: maxFps,
    firstNonzeroAtMs: firstNonZero ? firstNonZero.t : null,
    values: series.map(function (s) {
      return s.fps;
    }),
  };
  evidence.probe = probe;

  check(
    "连接后面板状态 streaming（播放中）",
    last.state === "streaming" && last.stateText === "播放中",
    "state=" +
      last.state +
      "/" +
      last.stateText +
      " detail=" +
      safeJson(last.detail) +
      " warns=" +
      safeJson(last.warns),
  );
  check(
    "codec 为 avc1.PPCCLL",
    /^avc1\.[0-9A-Fa-f]{6}$/.test(last.codec || ""),
    "codec=" + last.codec,
  );
  check(
    "面板显示 " + EXPECTED_SIZE + "（服务端 SPS 尺寸）",
    last.size === EXPECTED_SIZE,
    "size=" + last.size,
  );
  check(
    "WebCodecs 解码器尺寸 " + EXPECTED_SIZE + " 已绘制到 canvas",
    !!last.canvas &&
      last.canvas.width === VIDEO_W &&
      last.canvas.height === VIDEO_H,
    "canvas=" + safeJson(last.canvas),
  );
  check(
    "面板解码 fps > 0（2.8 秒内多次非零）",
    nonZeroFps.length >= 2 && maxFps > 0,
    "nonzeroSamples=" +
      nonZeroFps.length +
      "/" +
      series.length +
      " max=" +
      maxFps +
      " values=" +
      safeJson(evidence.fps.values),
  );
  check(
    "无本地/服务端错误横幅（.warn 为空）",
    Array.isArray(last.warns) && last.warns.length === 0,
    "warns=" + safeJson(last.warns) + " detail=" + safeJson(last.detail),
  );
  check(
    "画面已上屏，loading overlay 消失",
    last.overlay === "",
    "overlay=" + safeJson(last.overlay),
  );
  // 两种模式共用同一份原始探针统计（colorful/black/white/distinctColors/meanRGB/... 均如实记录，暗光模式不改写）。
  // 仅“是否算有效上屏画面”的判定分支不同：默认彩色模式保持原断言；--allow-dark 使用暗光判定。
  const colorfulPaintOk =
    !!probe &&
    probe.readErrors === 0 &&
    !!probe.latest &&
    probe.latest.colorful === true &&
    probe.colorful >= 10 &&
    probe.sampled >= 10;
  const darkPaintOk =
    !!probe &&
    probe.readErrors === 0 &&
    probe.sampled >= 10 &&
    !!probe.latest &&
    darkFrameValid(probe.latest);
  const pixelStats = probe && {
    mode: DARK ? "dark" : "colorful",
    sampled: probe.sampled,
    colorful: probe.colorful,
    black: probe.black,
    white: probe.white,
    readErrors: probe.readErrors,
    distinctColors: probe.latest && probe.latest.distinctColors,
    meanRGB: probe.latest && [
      probe.latest.meanR,
      probe.latest.meanG,
      probe.latest.meanB,
    ],
    nonBlackRatio: probe.latest && probe.latest.nonBlackRatio,
    nonWhiteRatio: probe.latest && probe.latest.nonWhiteRatio,
    satRatio: probe.latest && probe.latest.satRatio,
    latestSize:
      probe.latest && { w: probe.latest.w, h: probe.latest.h },
    dims: probe.dims,
    rule: DARK ? DARK_RULE_TEXT : COLOR_RULE_TEXT,
    verdict: DARK ? darkPaintOk : colorfulPaintOk,
  };
  check(
    DARK
      ? "rAF 探针（dark 模式）：Canvas 有有效解码内容（低光/单色，不要求 colorful）"
      : "rAF 探针：Canvas 像素非全黑、非全白、含多种颜色",
    DARK ? darkPaintOk : colorfulPaintOk,
    safeJson(pixelStats),
  );
  check(
    "探针读取的 Canvas 尺寸含 " +
      EXPECTED_SIZE +
      " 且无 getImageData 异常",
    !!probe &&
      probe.readErrors === 0 &&
      probe.dims.some(function (d) {
        return d.w === VIDEO_W && d.h === VIDEO_H;
      }),
    "dims=" +
      safeJson(probe && probe.dims) +
      " readErrors=" +
      (probe && probe.readErrors) +
      " " +
      ((probe && probe.lastReadError) || ""),
  );
  const sig = probe && probe.distinctSignatures;
  check(
    "采样帧的像素签名（静态彩条样本 distinctSignatures 可为 1，仅记录）",
    sig >= 1,
    "distinctSignatures=" +
      sig +
      " sampledFrames=" +
      (probe && probe.sampled) +
      " colorTimelineSpanMs=" +
      (probe && probe.colorTimelineSpanMs),
  );

  const shotBtn = (last.buttons || []).find(function (b) {
    return b.text === "截图";
  });
  const fsBtn = (last.buttons || []).find(function (b) {
    return b.text === "全屏" || b.text === "退出全屏";
  });
  check(
    "有已上屏帧后「截图」按钮存在且可用",
    !!shotBtn && shotBtn.disabled === false,
    safeJson(shotBtn),
  );
  check(
    "「全屏」按钮存在",
    !!fsBtn,
    safeJson(
      fsBtn || {
        missing: true,
        buttons: (last.buttons || []).map(function (b) {
          return b.text + (b.disabled ? "(disabled)" : "");
        }),
      },
    ),
  );

  // ---- 数据面 WebSocket 证据 ----
  const videoSockets = rawSockets.filter(function (s) {
    return /\/video\/ws(\?|$)/.test(s.url);
  });
  const controlSockets = rawSockets.filter(function (s) {
    return /\/ws(\?|$)/.test(s.url) && !/\/video\/ws/.test(s.url);
  });
  evidence.sockets = {
    created: rawSockets.length,
    control: controlSockets.map(function (s) {
      return s.redactedUrl;
    }),
    video: videoSockets.map(function (s) {
      return s.redactedUrl;
    }),
    closedRequestIds: closedRequestIds.size,
  };
  check(
    "数据面 /video/ws 由面板建立，并携带 query token 鉴权",
    videoSockets.length >= 1 &&
      videoSockets.every(function (s) {
        try {
          const u = new URL(s.url);
          return (
            u.pathname === "/video/ws" && u.searchParams.get("token") === TOKEN
          );
        } catch (e) {
          return false;
        }
      }),
    "videoSockets=" +
      videoSockets.length +
      " urls=" +
      safeJson(
        videoSockets.map(function (s) {
          return s.redactedUrl;
        }),
      ),
  );

  // ---- 控制台/未捕获异常 ----
  const errs = collectErrors();
  const videoErrs = errs.filter(function (e) {
    return videoRelated(e.text) || videoRelated(e.url || "");
  });
  evidence.errors = {
    total: errs.length,
    videoRelated: videoErrs.length,
    all: errs.slice(0, 40),
    videoRelatedList: videoErrs,
  };
  check(
    "浏览器控制台无与 video 相关的未捕获异常 / error",
    videoErrs.length === 0,
    "videoRelated=" +
      videoErrs.length +
      " all=" +
      errs.length +
      (errs.length ? " sample=" + safeJson(errs.slice(0, 5)) : ""),
  );

  // ---- 截图（可选证据）----
  let shotPath = "";
  try {
    const cap = await cdp.send("Page.captureScreenshot", { format: "png" });
    if (cap && cap.data) {
      shotPath = join(runDir, "streaming.png");
      writeFileSync(shotPath, Buffer.from(cap.data, "base64"));
      evidence.screenshot = shotPath;
    }
  } catch (e) {
    evidence.screenshotError = e.message;
  }

  // ---- 断开 ----
  const disconnectLoc = await waitFor(
    "「断开」按钮可用",
    async function () {
      const b = await callPage(locateButton, "断开");
      return b && !b.disabled && b.width >= 2 && b.height >= 2 ? b : null;
    },
    5000,
    100,
  );
  const clickDisconnect = await clickButtonReal("断开");
  evidence.disconnectClick = {
    x: Math.round(clickDisconnect.x),
    y: Math.round(clickDisconnect.y),
  };
  await waitFor(
    "video.state → idle",
    async function () {
      const p = await callPage(readPanel);
      return p.state === "idle" ? p : null;
    },
    8000,
    100,
  );
  const idle = await waitFor(
    "断开后画布清空、fps=0、UI 回空闲",
    async function () {
      const p = await callPage(readPanel);
      return p.state === "idle" &&
        p.stateText === "空闲" &&
        p.canvas &&
        p.canvas.width === 1 &&
        p.canvas.height === 1 &&
        p.fps === 0
        ? p
        : null;
    },
    6000,
    100,
  );
  const idleAt = Date.now();
  // 基线必须在画布真正清空（canvas 1×1）之后取：点击「断开」到清空之间旧帧仍在解码/绘制是正常的。
  const probeAtIdleClean = await callPage(readProbe);
  await sleep(1300);
  const idleSettled = await callPage(readPanel);
  const probeAfterIdle = await callPage(readProbe);
  await sleep(200);
  evidence.idle = {
    state: idle.state,
    stateText: idle.stateText,
    canvas: idle.canvas,
    fpsText: idle.fpsText,
    overlay: idle.overlay,
    warns: idle.warns,
    detail: idle.detail,
    buttons: idleSettled.buttons,
    inputDisabled: idleSettled.inputDisabled,
    inputKept: idleSettled.inputValue === rtspUrl,
    tileStillSame: Object.assign({}, idleSettled.canvas),
    afterIdleMs: Date.now() - idleAt,
  };
  const idleShot = (idleSettled.buttons || []).find(function (b) {
    return b.text === "截图";
  });
  const idleConnect = (idleSettled.buttons || []).find(function (b) {
    return b.text === "连接";
  });
  const idleDisconnect = (idleSettled.buttons || []).find(function (b) {
    return b.text === "断开";
  });
  check(
    "点击「断开」后状态回到 idle（空闲）且保持稳定",
    idle.state === "idle" &&
      idleSettled.state === "idle" &&
      idleSettled.stateText === "空闲",
    "state=" + idleSettled.state + "/" + idleSettled.stateText,
  );
  check(
    "断开后旧画面清空（canvas 1×1、解码 0 fps、overlay 提示未连接）",
    idleSettled.canvas.width === 1 &&
      idleSettled.canvas.height === 1 &&
      idleSettled.fps === 0 &&
      /未连接/.test(idleSettled.overlay),
    "canvas=" +
      safeJson(idleSettled.canvas) +
      " fpsText=" +
      safeJson(idleSettled.fpsText) +
      " overlay=" +
      safeJson(idleSettled.overlay),
  );
  check(
    "断开后按钮状态正确：「连接」可用、「断开」禁用、「截图」禁用",
    !!idleConnect &&
      !idleConnect.disabled &&
      !!idleDisconnect &&
      idleDisconnect.disabled &&
      !!idleShot &&
      idleShot.disabled,
    "buttons=" +
      safeJson(
        (idleSettled.buttons || []).map(function (b) {
          return b.text + (b.disabled ? "(disabled)" : "");
        }),
      ),
  );
  const probeDeltaIdle =
    probeAfterIdle && probeAtIdleClean
      ? probeAfterIdle.sampled - probeAtIdleClean.sampled
      : -1;
  check(
    "断开清空后 1.3 秒内不再往画布绘制新帧（探针 sampled 不再增长）",
    probeDeltaIdle === 0,
    "deltaSampled=" +
      probeDeltaIdle +
      " sampledAtClean=" +
      (probeAtIdleClean && probeAtIdleClean.sampled) +
      " totalSampled=" +
      (probeAfterIdle && probeAfterIdle.sampled),
  );
  check(
    "断开后未出现鉴权/本地错误横幅",
    Array.isArray(idleSettled.warns) && idleSettled.warns.length === 0,
    "warns=" + safeJson(idleSettled.warns),
  );

  const closedVideo = videoSockets.filter(function (s) {
    return closedRequestIds.has(s.requestId + "");
  }).length;
  try {
    const deadline = Date.now() + 3000;
    let closedNow = rawSockets.filter(function (s) {
      return (
        /\/video\/ws(\?|$)/.test(s.url) &&
        closedRequestIds.has(s.requestId + "")
      );
    }).length;
    while (closedNow < videoSockets.length && Date.now() < deadline) {
      await sleep(150);
      closedNow = rawSockets.filter(function (s) {
        return (
          /\/video\/ws(\?|$)/.test(s.url) &&
          closedRequestIds.has(s.requestId + "")
        );
      }).length;
    }
    evidence.socketsAfterDisconnect = {
      videoCreated: videoSockets.length,
      videoClosed: closedNow,
      closedRequestIds: closedRequestIds.size,
    };
    check(
      "断开后数据面 /video/ws 由面板主动关闭",
      closedNow >= videoSockets.length && videoSockets.length >= 1,
      "created=" +
        videoSockets.length +
        " closed=" +
        closedNow +
        " closedIds=" +
        closedRequestIds.size,
    );
  } catch (e) {
    check("断开后数据面 /video/ws 由面板主动关闭", false, e.message);
  }

  // ---- 第二次连接（同一页面、不刷新）：验证断开后可恢复 ----
  const baseProbe = await callPage(readProbe);
  const clickConnect2 = await clickButtonReal("连接");
  evidence.reconnectClick = {
    x: Math.round(clickConnect2.x),
    y: Math.round(clickConnect2.y),
  };
  const again = await waitFor(
    "再次连接 → streaming",
    async function () {
      const p = await callPage(readPanel);
      if (p.state === "error" || p.state === "unsupported")
        throw new Error(
          "重连后面板进入 " +
            p.state +
            ": " +
            p.stateText +
            " warns=" +
            safeJson(p.warns) +
            " detail=" +
            p.detail,
        );
      return p.state === "streaming" ? p : null;
    },
    20000,
    120,
  );
  const repaint = await waitFor(
    DARK
      ? "重连后 Canvas 重新绘制有效暗光帧（sampled 增量 + distinctColors/nonBlackRatio）"
      : "重连后 Canvas 重新绘制彩色帧",
    async function () {
      const pr = await callPage(readProbe);
      if (!pr) return null;
      const delta = {
        sampled: pr.sampled - baseProbe.sampled,
        colorful: pr.colorful - baseProbe.colorful,
      };
      if (DARK) {
        // 暗光模式：不要求重连后出现 colorful 帧；要求 readErrors=0、新采样帧数增量 >=10，
        // 且 latest 为期望尺寸并满足暗光有效内容判定（distinctColors / nonBlackRatio）。
        return pr.readErrors === 0 &&
          delta.sampled >= 10 &&
          darkFrameValid(pr.latest)
          ? Object.assign({}, pr, { delta: delta })
          : null;
      }
      return delta.colorful >= 10
        ? Object.assign({}, pr, { delta: delta })
        : null;
    },
    DARK ? 20000 : 15000,
    150,
  );
  await sleep(800);
  const againPanel = await callPage(readPanel);
  const againProbe = await callPage(readProbe);
  evidence.reconnect = {
    mode: DARK ? "dark" : "colorful",
    state: againPanel.state,
    stateText: againPanel.stateText,
    codec: againPanel.codec,
    size: againPanel.size,
    fpsText: againPanel.fpsText,
    fps: againPanel.fps,
    canvas: againPanel.canvas,
    overlay: againPanel.overlay,
    warns: againPanel.warns,
    deltaSampled: againProbe.sampled - baseProbe.sampled,
    deltaColorful: againProbe.colorful - baseProbe.colorful,
    readErrorsAfterRepaint: againProbe.readErrors,
    darkFrameValid: darkFrameValid(againProbe.latest),
    rule: DARK ? DARK_RULE_TEXT : COLOR_RULE_TEXT,
    sampledAfterRepaint: againProbe.sampled,
    latest: againProbe.latest,
    dims: againProbe.dims,
    videoSocketCreated: rawSockets.filter(function (s) {
      return /\/video\/ws(\?|$)/.test(s.url);
    }).length,
  };
  const reconnectCommonOk =
    againPanel.state === "streaming" &&
    !!againPanel.canvas &&
    againPanel.canvas.width === VIDEO_W &&
    againPanel.canvas.height === VIDEO_H &&
    againPanel.overlay === "" &&
    againProbe.sampled - baseProbe.sampled >= 10 &&
    (againPanel.fps || 0) > 0;
  const reconnectPaintOk = DARK
    ? againProbe.readErrors === 0 && darkFrameValid(againProbe.latest)
    : againProbe.colorful - baseProbe.colorful >= 10;
  check(
    DARK
      ? "断开后再次点「连接」：恢复 streaming + 有效暗光画面（不要求 colorful 增量）+ fps>0"
      : "断开后再次点「连接」：恢复 streaming + 彩色画面 + fps>0",
    reconnectCommonOk && reconnectPaintOk,
    "state=" +
      againPanel.state +
      " canvas=" +
      safeJson(againPanel.canvas) +
      " fps=" +
      againPanel.fps +
      " deltaSampled=" +
      (againProbe.sampled - baseProbe.sampled) +
      " deltaColorful=" +
      (againProbe.colorful - baseProbe.colorful) +
      " readErrors=" +
      againProbe.readErrors +
      " distinctColors=" +
      (againProbe.latest && againProbe.latest.distinctColors) +
      " nonBlackRatio=" +
      (againProbe.latest && againProbe.latest.nonBlackRatio) +
      " mode=" +
      (DARK ? "dark" : "colorful"),
  );

  // 收尾：再次断开并确认 idle
  const finalDisconnectLoc = await callPage(locateButton, "断开");
  if (!finalDisconnectLoc || finalDisconnectLoc.disabled)
    throw new Error(
      "重连后「断开」按钮不可用: " + safeJson(finalDisconnectLoc),
    );
  await clickButtonReal("断开");
  const finalIdle = await waitFor(
    "重连后再次断开 → idle",
    async function () {
      const p = await callPage(readPanel);
      return p.state === "idle" &&
        p.canvas &&
        p.canvas.width === 1 &&
        p.canvas.height === 1
        ? p
        : null;
    },
    8000,
    100,
  );
  evidence.finalIdle = {
    state: finalIdle.state,
    stateText: finalIdle.stateText,
    canvas: finalIdle.canvas,
    fpsText: finalIdle.fpsText,
  };
  check(
    "重连后再次断开回到 idle 并清空画布",
    finalIdle.state === "idle" &&
      finalIdle.stateText === "空闲" &&
      finalIdle.canvas.width === 1 &&
      finalIdle.canvas.height === 1,
    "state=" + finalIdle.state + " canvas=" + safeJson(finalIdle.canvas),
  );

  // 最终错误复核（整段流程）
  const errsEnd = collectErrors();
  const videoErrsEnd = errsEnd.filter(function (e) {
    return videoRelated(e.text) || videoRelated(e.url || "");
  });
  evidence.errors = {
    total: errsEnd.length,
    videoRelated: videoErrsEnd.length,
    all: errsEnd.slice(0, 40),
    videoRelatedList: videoErrsEnd,
  };
  check(
    "整段流程浏览器无 video 相关未捕获异常 / error",
    videoErrsEnd.length === 0,
    "videoRelated=" + videoErrsEnd.length + " all=" + errsEnd.length,
  );
}

// ---------------------------------------------------------------------------
// 入口：运行 + 清理 + 摘要
// ---------------------------------------------------------------------------
const startedAtOuter = new Date();
let exitCode = 1;
try {
  await main();
} catch (e) {
  fatal = e;
  log(
    "FATAL: " +
      (e && e.stack ? e.stack.split("\n").slice(0, 6).join("\n") : String(e)),
  );
  if (cdp) {
    const snap = await snapshotPanel();
    const pr = await snapshotProbe();
    if (snap && snap.mounted) {
      evidence.failurePanel = snap;
      log("失败时面板快照: " + safeJson(snap));
    }
    if (pr) {
      evidence.failureProbe = pr;
      log("失败时探针快照: " + safeJson(pr).slice(0, 1200));
    }
  }
}

const passedCount = checks.filter(function (c) {
  return c.ok;
}).length;
const failedCount = checks.filter(function (c) {
  return !c.ok;
}).length;
const passed = !fatal && failedCount === 0 && checks.length > 0;

// 失败时打印日志尾部（清理之前）
if (!passed) {
  if (evidence.videoFrames)
    log("数据面 WS 帧统计: " + safeJson(evidence.videoFrames));
  if (evidence.firstPaint) log("首帧等待: " + safeJson(evidence.firstPaint));
  const errs = collectErrors();
  if (errs.length)
    log("浏览器错误/日志条目（脱敏）: " + safeJson(errs.slice(0, 20)));
  for (const c of [gcsdChild, rtspChild, edgeChild]) {
    if (!c || !c.__e2e) continue;
    const tail = logTail(c.__e2e.logPath, c === edgeChild ? 12 : 20);
    if (tail) log("--- " + c.__e2e.name + " 日志尾部 ---\n" + redact(tail));
  }
}

// 清理：CDP 优雅关 Edge → 超时只杀本脚本启动的 PID 树；再停 gcsd / 发布器
try {
  if (cdp && !cdp.closed)
    await Promise.race([
      cdp.send("Browser.close").catch(function () {}),
      sleep(2500),
    ]);
} catch (e) {
  /* ignore */
}
try {
  if (cdp) cdp.close();
} catch (e) {
  /* ignore */
}
if (edgeChild) {
  const exited = await waitExit(edgeChild, 3500);
  if (!exited) {
    log("Edge 未在 3.5s 内退出，taskkill 本脚本 PID 树 " + edgeChild.pid);
    killTree(edgeChild.pid);
    await waitExit(edgeChild, 3000);
  }
}
if (gcsdChild) {
  killTree(gcsdChild.pid);
  await waitExit(gcsdChild, 3000);
}
if (rtspChild) {
  killTree(rtspChild.pid);
  await waitExit(rtspChild, 3000);
}
await sleep(250);

// 写报告（保留时可见；成功且未 --keep 时随 run 目录一起删除）
const report = {
  timestamp: startedAtOuter.toISOString(),
  ok: passed,
  mode: DARK ? "dark" : "colorful",
  videoSize: EXPECTED_SIZE,
  fatal: fatal ? redact(fatal.message || String(fatal)) : null,
  passedChecks: passedCount,
  failedChecks: failedCount,
  checks: checks,
  evidence: evidence,
};
try {
  writeFileSync(join(runDir, "report.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    join(runDir, "edge-version.txt"),
    JSON.stringify(evidence.edge || {}, null, 2),
  );
} catch (e) {
  log("写 report.json 失败: " + e.message);
}

log("------------------------------------------------------------");
for (const c of checks)
  if (!c.ok) log("[FAIL] " + c.name + (c.detail ? " — " + c.detail : ""));
log(
  "PASS/FAIL 摘要: " +
    passedCount +
    " passed, " +
    failedCount +
    " failed, fatal=" +
    (fatal ? "yes" : "no"),
);
if (evidence.edge)
  log(
    "环境: " +
      evidence.edge.browser +
      " / " +
      evidence.edge.productVersion +
      " / headless=" +
      evidence.edge.headless +
      " / disable-gpu=" +
      evidence.edge.disableGpu,
  );
if (evidence.stream)
  log(
    "观测: state=" +
      evidence.stream.state +
      " codec=" +
      evidence.stream.codec +
      " size=" +
      evidence.stream.size +
      " canvas=" +
      safeJson(evidence.stream.canvas) +
      " fps(max)=" +
      (evidence.fps && evidence.fps.max),
  );
log(
  "画面判定模式: " +
    (DARK ? "dark（--allow-dark）" : "colorful（默认）") +
    " / 期望尺寸 " +
    EXPECTED_SIZE,
);
if (evidence.probe)
  log(
    "像素探针(" +
      (DARK ? "dark" : "colorful") +
      "): sampled=" +
      evidence.probe.sampled +
      " colorful=" +
      evidence.probe.colorful +
      " black=" +
      evidence.probe.black +
      " white=" +
      evidence.probe.white +
      " distinctColors=" +
      (evidence.probe.latest && evidence.probe.latest.distinctColors) +
      " nonBlackRatio=" +
      (evidence.probe.latest && evidence.probe.latest.nonBlackRatio) +
      " nonWhiteRatio=" +
      (evidence.probe.latest && evidence.probe.latest.nonWhiteRatio) +
      " satRatio=" +
      (evidence.probe.latest && evidence.probe.latest.satRatio) +
      " meanRGB=" +
      safeJson(
        evidence.probe.latest && [
          evidence.probe.latest.meanR,
          evidence.probe.latest.meanG,
          evidence.probe.latest.meanB,
        ],
      ) +
      " distinctSignatures=" +
      evidence.probe.distinctSignatures +
      " readErrors=" +
      evidence.probe.readErrors +
      " latestSize=" +
      safeJson(
        evidence.probe.latest && {
          w: evidence.probe.latest.w,
          h: evidence.probe.latest.h,
        },
      ),
  );
if (evidence.videoFrames)
  log("数据面 WS 帧统计: " + safeJson(evidence.videoFrames));
if (evidence.reconnect)
  log(
    "重连(" +
      evidence.reconnect.mode +
      "): state=" +
      evidence.reconnect.state +
      " fps=" +
      evidence.reconnect.fps +
      " deltaSampled=" +
      evidence.reconnect.deltaSampled +
      " deltaColorful=" +
      evidence.reconnect.deltaColorful +
      " distinctColors=" +
      (evidence.reconnect.latest &&
        evidence.reconnect.latest.distinctColors) +
      " nonBlackRatio=" +
      (evidence.reconnect.latest &&
        evidence.reconnect.latest.nonBlackRatio) +
      " readErrors=" +
      evidence.reconnect.readErrorsAfterRepaint,
  );
log("RESULT: " + (passed ? "PASS" : "FAIL"));

if (KEEP) {
  log("保留本次产物: " + runDir);
} else {
  try {
    rmSync(runDir, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 250,
    });
    log("已清理临时目录: " + runDir);
  } catch (e) {
    log(
      "清理临时目录失败（可手动删除，或下次带 --keep 查看）: " +
        runDir +
        " : " +
        e.message,
    );
  }
}
process.exit(passed ? 0 : 1);
