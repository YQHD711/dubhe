// 验证「双击地图加航点」这条链路：编辑模式 -> 双击 -> 本地航点数 +1。
//
// 为什么需要：地图是 canvas，DOM 里看不到任何航点像素，
// 之前在真实浏览器里从未验证过这个交互。用 CDP 派发真实鼠标事件再读 DOM 文本。
//
// 用法：node scripts/map-dblclick-probe.mjs [url]

import { spawn } from 'node:child_process';

const targetUrl = process.argv[2] || 'http://127.0.0.1:8080/';
const port = 9334;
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
    // **每次用新的 profile**：固定 user-data-dir 会让浏览器缓存旧 bundle，
    // 改了前端却测到上一版的行为（这个坑刚踩过：debug getter 明明打了包，页面里却读不到）。
    '--user-data-dir=' + process.env.TEMP + '/map-dbl-' + port + '-' + Date.now(),
    '--disable-application-cache',
    targetUrl
  ],
  { stdio: 'ignore' }
);

async function findPage() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/json');
      const list = await r.json();
      const p = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (p) return p;
    } catch {
      /* 等待 */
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

async function ev(ws, expression) {
  const r = await rpc(ws, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value;
}

const COUNT_EXPR = `(() => {
  const m = document.body.innerText.match(/本地\\s*(\\d+)\\s*\\/\\s*飞控\\s*(\\d+)/);
  return m ? Number(m[1]) : -1;
})()`;

const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});
await rpc(ws, 'Runtime.enable');
await sleep(4500);

const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};

// 1) 进编辑模式
const edit = await ev(
  ws,
  `(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '编辑');
    if (!b) return 'no-button';
    if (!b.className.includes('on')) b.click();
    return b.className.includes('on') ? 'already-on' : 'clicked';
  })()`
);
await sleep(500);
rec('能进入编辑模式', edit !== 'no-button', edit);

const top = await ev(ws, '(() => document.querySelector("header")?.innerText || "(no header)")()');
console.log("顶栏:", JSON.stringify(top));
const before = await ev(ws, COUNT_EXPR);
console.log('双击前本地航点:', before);
const dbg0 = await ev(ws, '(() => (window.__rgcsMap ? window.__rgcsMap.debug : null))()');
console.log('map.debug(前):', JSON.stringify(dbg0));

const rect = await ev(
  ws,
  `(() => {
    const c = document.querySelector('canvas');
    const r = c.getBoundingClientRect();
    return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
  })()`
);

async function dblclick(x, y) {
  // 直接派发 DOM 事件：CDP 的 mousePressed/Released 组合在部分 headless 版本里
  // 不会合成 dblclick，会让我们误判成'双击没触发'。
  await ev(
    ws,
    '(() => {' +
      "const c = document.querySelector('canvas');" +
      'const r = c.getBoundingClientRect();' +
      'const opts = { bubbles: true, cancelable: true, clientX: ' + x + ', clientY: ' + y + ', button: 0 };' +
      "c.dispatchEvent(new MouseEvent('dblclick', opts));" +
      'return { x: c.width, y: c.height };' +
      '})()'
  );
  await sleep(700);
}

await dblclick(rect.x, rect.y);
const after = await ev(ws, COUNT_EXPR);
console.log('双击后本地航点:', after);
const dbg1 = await ev(ws, '(() => (window.__rgcsMap ? window.__rgcsMap.debug : null))()');
console.log('map.debug(后):', JSON.stringify(dbg1));
rec('双击后航点数 +1', after === before + 1, before + ' -> ' + after);

await dblclick(rect.x + 70, rect.y + 50);
const after2 = await ev(ws, COUNT_EXPR);
console.log('第二次双击后:', after2);
rec('能连续添加', after2 === after + 1, after + ' -> ' + after2);

ws.close();
try {
  proc.kill();
} catch {
  /* ignore */
}
const bad = checks.filter((c) => !c).length;
console.log('---');
console.log(bad === 0 ? 'RESULT: ALL PASS' : 'RESULT: FAIL（' + bad + ' 项）');
process.exit(bad === 0 ? 0 : 1);

