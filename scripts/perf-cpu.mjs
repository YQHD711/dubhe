// 用 CDP 的 Performance.getMetrics 测**真实** CPU 占用。
//
// 为什么不用 headless 的 --dump-dom 或外部进程采样：
// 之前用 powershell 采样 chrome 进程 CPU，同一配置连测两次差 8.6 个点（26.9% vs 18.3%），
// 噪声比要测的差异还大。CDP 的 TaskDuration 是浏览器自己累计的主线程忙时间，
// 用它算占比只在**进程内**做除法，不受外部调度干扰。
//
// 用法：node scripts/perf-cpu.mjs [url] [seconds]

import { spawn } from 'node:child_process';

const targetUrl = process.argv[2] || 'http://127.0.0.1:8080/';
const seconds = Number(process.argv[3] || 10);
const port = 9381;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function layoutB64(types) {
  const kids = types.map((t, i) => ({ kind: 'panel', id: 'p' + i, type: t }));
  const root = kids.length === 1 ? kids[0] : {
    kind: 'split', id: 's', direction: 'row',
    sizes: kids.map(() => 1 / kids.length), children: kids
  };
  return Buffer.from(JSON.stringify({ version: 1, name: 'perf', root }), 'utf8').toString('base64');
}

const proc = spawn(
  EDGE,
  [
    '--headless=new',
    // **不加 --disable-gpu**：要测的就是真实浏览器（有硬件合成）下的表现
    '--hide-scrollbars',
    '--window-size=1400,900',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + process.env.TEMP + '/perf-' + port + '-' + Date.now(),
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
      /* 等 */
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

/** 读一次 TaskDuration（秒，累计） */
async function taskDuration(ws) {
  const r = await rpc(ws, 'Performance.getMetrics');
  const m = r.metrics.find((x) => x.name === 'TaskDuration');
  return m ? m.value : NaN;
}

async function measure(ws, panels) {
  // 每次测量前重新加载，避免上一次的缓存/状态污染
  await rpc(ws, 'Page.navigate', { url: targetUrl + '?layout=' + encodeURIComponent(layoutB64(panels)) });
  await sleep(6000); // 等挂载 + 瓦片
  await rpc(ws, 'Performance.enable');
  const t0 = await taskDuration(ws);
  const wall0 = Date.now();
  await sleep(seconds * 1000);
  const t1 = await taskDuration(ws);
  const wall1 = Date.now();
  const busy = t1 - t0;
  const wall = (wall1 - wall0) / 1000;
  return { busy, wall, pct: (busy / wall) * 100 };
}

const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});
await rpc(ws, 'Page.enable');
await rpc(ws, 'Runtime.enable');

const cases = [
  { name: '空白（单面板对照）', panels: ['table'] },
  { name: 'HUD', panels: ['hud'] },
  { name: '地图', panels: ['map'] },
  { name: '曲线', panels: ['plot'] },
  { name: '3D 场景', panels: ['scene3d'] },
  { name: '飞行预设（地图+HUD+状态+动作+曲线）', panels: ['map', 'hud', 'status', 'actions', 'plot'] }
];

console.log('=== 主线程占用率（TaskDuration / 墙钟）===');
console.log('窗口 ' + seconds + ' 秒/项，headless=new，**未禁用 GPU**');
console.log('');
const rows = [];
for (const c of cases) {
  const r = await measure(ws, c.panels);
  rows.push({ ...c, ...r });
  console.log(
    c.name.padEnd(40) +
      r.pct.toFixed(1).padStart(5) + '%   (busy ' + r.busy.toFixed(2) + 's / ' + r.wall.toFixed(1) + 's)'
  );
}

// 同一项连测两次，量化噪声——这是上次踩坑的地方
const base = cases[2];
const a = await measure(ws, base.panels);
const b = await measure(ws, base.panels);
console.log('');
console.log('=== 噪声检查（地图连测两次）===');
console.log('  第一次 ' + a.pct.toFixed(1) + '%   第二次 ' + b.pct.toFixed(1) + '%   差 ' + Math.abs(a.pct - b.pct).toFixed(1) + ' 点');

ws.close();
try {
  proc.kill();
} catch {
  /* ignore */
}
