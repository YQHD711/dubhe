// 用 CDP 直接问浏览器：地图面板到底渲染了什么、编辑按钮在不在、航点数是多少。
//
// 为什么需要：地图是 canvas，DOM 里看不到航点像素。之前只能靠肉眼或截图，
// 两者都不可靠（截图在本会话里也不允许做）。CDP 能求值页面表达式，拿到真实状态。
//
// 用法：node scripts/map-probe.mjs [url] [port]

import { spawn } from 'node:child_process';

const targetUrl = process.argv[2] || 'http://127.0.0.1:8080/';
const port = Number(process.argv[3] || 9333);
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const proc = spawn(
  EDGE,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--window-size=1280,860',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + process.env.TEMP + '/map-probe-' + port,
    targetUrl
  ],
  { stdio: 'ignore' }
);

async function findPage() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/json');
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error('CDP 没起来');
}

let nextId = 1;
function rpc(ws, method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== id) return;
      ws.removeEventListener('message', onMsg);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(ws, expression) {
  const r = await rpc(ws, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value;
}

const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});
await rpc(ws, 'Runtime.enable');
await sleep(4500);

const info = await evaluate(
  ws,
  `(() => {
    const canvas = document.querySelector('canvas');
    const txt = document.body.innerText;
    const m = txt.match(/本地\\s*(\\d+)\\s*\\/\\s*飞控\\s*(\\d+)/);
    const btns = [...document.querySelectorAll('button')].map((b) => b.textContent.trim());
    return {
      hasCanvas: canvas !== null,
      canvasSize: canvas ? [canvas.width, canvas.height] : null,
      localCount: m ? Number(m[1]) : null,
      remoteCount: m ? Number(m[2]) : null,
      buttons: btns.slice(0, 20),
      bodyLen: txt.length
    };
  })()`
);

console.log('=== 地图面板 ===');
console.log('canvas:', info.hasCanvas, JSON.stringify(info.canvasSize));
console.log('本地/飞控航点:', info.localCount, '/', info.remoteCount);
console.log('按钮:', info.buttons.join(' , ') || '(无)');
console.log('body 文本长度:', info.bodyLen);

const clicked = await evaluate(
  ws,
  `(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '编辑');
    if (!b) return 'no-edit-button';
    b.click();
    return 'clicked';
  })()`
);
console.log('点击编辑:', clicked);
await sleep(600);

const after = await evaluate(
  ws,
  `(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '编辑');
    return { text: b ? b.textContent.trim() : null, cls: b ? b.className : null };
  })()`
);
console.log('编辑后按钮:', JSON.stringify(after));

ws.close();
try {
  proc.kill();
} catch {
  /* ignore */
}
const ok = info.hasCanvas && info.buttons.includes('编辑');
console.log('---');
console.log(ok ? 'RESULT: 面板渲染正常' : 'RESULT: 面板没渲染出来');
process.exit(ok ? 0 : 1);
