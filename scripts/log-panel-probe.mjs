// 日志面板的真实交互验收：打开一份真机日志 → 看曲线 → 看分析，全程走 CDP。
//
// 为什么不能只截图：截图证明「画出来了」，不证明「点开后拿到的是对的数据」。
// 这里用 CDP 点真实的按钮，然后把界面上的文字读回来比对。
//
// 用法：node scripts/log-panel-probe.mjs [base-url] [port] [文件关键词] [--shot=路径]

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const base = process.argv[2] || 'http://127.0.0.1:8099/';
const port = Number(process.argv[3] || 9345);
const want = process.argv[4] || 'sample.bin';
const shotArg = process.argv.find((a) => a.startsWith('--shot='));
const shot = shotArg ? shotArg.slice('--shot='.length) : '';
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 只放一个日志面板的布局（与 ui-smoke.mjs 同一个编码方式）
const layout = { version: 1, name: 'probe-log', root: { kind: 'panel', id: 'p1', type: 'log' } };
const layoutB64 = Buffer.from(JSON.stringify(layout), 'utf8').toString('base64');
const url = base + '?layout=' + encodeURIComponent(layoutB64);

const proc = spawn(
  EDGE,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--window-size=1280,860',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + process.env.TEMP + '/log-panel-probe-' + port,
    url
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

const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};

let captured = false;

const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});
await rpc(ws, 'Runtime.enable');
await sleep(3500);

// ---- 1. 面板渲染 ----
const hasPanel = await evaluate(ws, "document.body.innerText.includes('日志分析')");
rec('日志面板已渲染', hasPanel === true);

// ---- 2. 文件列表里有目标文件 ----
const files = await evaluate(
  ws,
  "Array.from(document.querySelectorAll('.frow .item .nm')).map(e => e.textContent.trim())"
);
rec('文件列表非空', Array.isArray(files) && files.length > 0, (files || []).length + ' 个');
const hit = (files || []).includes(want);
rec('列表里有 ' + want, hit);

if (hit) {
  // ---- 3. 点开它（点真按钮，不是调内部函数） ----
  await evaluate(
    ws,
    "(function(){var n=Array.from(document.querySelectorAll('.frow .item .nm')).find(e=>e.textContent.trim()===" +
      JSON.stringify(want) +
      ");if(n){n.closest('button').click();return true}return false})()"
  );
  await sleep(2000);

  const state = await evaluate(
    ws,
    "({path:(document.querySelector('.lp .tag')||{}).textContent||'',badge:(document.querySelector('.lp .badge')||{}).textContent||'',kv:(document.querySelector('.lp .kv')||{}).textContent||'',chips:document.querySelectorAll('.chip').length,msgRows:document.querySelectorAll('.side .item.on').length})"
  );
  rec('打开后显示文件名', state.path.includes(want), state.path);
  rec('显示格式徽标', state.badge.length > 0, state.badge);
  rec('显示记录/参数统计', /记录/.test(state.kv), state.kv);
  rec('自动选中消息并列出字段', state.chips > 0, state.chips + ' 个字段 chip');

  // ---- 4. 点「分析」 ----
  const clicked = await evaluate(
    ws,
    "(function(){var b=Array.from(document.querySelectorAll('button')).find(e=>e.textContent.trim()==='分析');if(b){b.click();return true}return false})()"
  );
  rec('找到并点击「分析」', clicked === true);
  await sleep(2500);

  const an = await evaluate(
    ws,
    "({cards:Array.from(document.querySelectorAll('.cards .cv')).map(e=>e.textContent.trim()),labels:Array.from(document.querySelectorAll('.slabel')).map(e=>e.textContent.trim()),checks:document.querySelectorAll('.check').length,events:document.querySelectorAll('.ev').length,fw:(document.querySelector('.lp .fw')||{}).textContent||'',modes:document.querySelectorAll('.mode').length})"
  );
  rec('分析视图有固件版本', an.fw.length > 0, an.fw);
  rec('五张概要卡都有值', an.cards.length === 5, an.cards.join(' | '));
  rec('检查/事件区块在', an.labels.some((l) => l.includes('检查')) && an.labels.some((l) => l.includes('事件')), an.labels.join(' / '));
  rec('模式变化已列出', an.modes > 0, an.modes + ' 段');
  console.log('   概要卡:', an.cards.join(' | '));
  console.log('   检查项:', an.checks, '条；事件:', an.events, '条');
}

  // ---- 5. 框选放大（这一项是用户报的那个 bug 的回归钉）----
  // 先切回曲线视图（分析视图会盖住 canvas）
  await evaluate(
    ws,
    "(function(){var b=Array.from(document.querySelectorAll('button')).find(e=>e.textContent.trim()==='分析'&&e.classList.contains('on'));if(b){b.click();return true}return false})()"
  );
  await sleep(600);

  const before = await evaluate(
    ws,
    "({range:(document.querySelector('.lp .fields .dim')||{}).textContent||'',rect:(function(){var c=document.querySelector('.lp canvas');if(!c)return null;var r=c.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}})()})"
  );
  const parseRange = (s) => {
    const m = /([0-9.]+)–([0-9.]+)/.exec(s || '');
    return m ? [Number(m[1]), Number(m[2])] : null;
  };
  const r0 = parseRange(before.range);
  rec('曲线视图显示视图范围', r0 !== null && r0[1] > r0[0], before.range);

  if (r0 !== null && before.rect !== null) {
    const rect = before.rect;
    // 在 canvas 中间拖一条 1/3 宽的水平选区（绘图区在左右各有 46px 边距）
    const y = Math.round(rect.y + rect.h / 2);
    // 选日志**开头那段有数据的**区域（这份日志中段是空的，放大到空段没意义）
    const xa = Math.round(rect.x + rect.w * 0.02);
    const xb = Math.round(rect.x + rect.w * 0.09);
    await rpc(ws, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: xa, y, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 6; i++) {
      await rpc(ws, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(xa + ((xb - xa) * i) / 6),
        y,
        button: 'left',
        buttons: 1
      });
    }
    await rpc(ws, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: xb, y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(700);

    const after = await evaluate(ws, "(document.querySelector('.lp .fields .dim')||{}).textContent||''");
    const r1 = parseRange(after);
    rec('框选后视图范围变窄（真的放大了）', r1 !== null && r1[1] - r1[0] < (r0[1] - r0[0]) * 0.9, before.range + ' -> ' + after);
    if (r1 !== null) {
      // 选区是 7% 宽，允许 ±3% 的误差（边距与像素取整）
      const frac = (r1[1] - r1[0]) / (r0[1] - r0[0]);
      rec('放大倍率与选区宽度相符', Math.abs(frac - 0.07) < 0.03, '跨度比 ' + frac.toFixed(2));
      // 选区中心应当落在框选的位置上。用像素换算成比例再比，
      // 不能假设选区在中间——绘图区左右各有 46px 边距，画布 2% 处其实是 0.5%。
      const plotLeft = rect.x + 46;
      const plotW = Math.max(10, rect.w - 92);
      const fA = (xa - plotLeft) / plotW;
      const fB = (xb - plotLeft) / plotW;
      const wantMid = (fA + fB) / 2;
      const mid = (r1[0] + r1[1]) / 2;
      const midFrac = (mid - r0[0]) / (r0[1] - r0[0]);
      rec('放大后停在框选的位置', Math.abs(midFrac - wantMid) < 0.03, '中心在 ' + (midFrac * 100).toFixed(1) + '%（期望 ' + (wantMid * 100).toFixed(1) + '%）');

      // ---- 按视口重新取数：放大后必须是**原始采样**（downsampled=false），
      //      而不是全览那次抽稀的结果。这是"抽稀越放越稀"那个问题的回归钉。
      await sleep(900);
      const vs = await evaluate(ws, "({downsampled:window.__rgcsLog.downsampled, counts:window.__rgcsLog.series.map(function(s){return s.count}), window:window.__rgcsLog.series.length})");
      const pts = (vs.counts || []).reduce(function(a, b) { return a + b; }, 0);
      rec('放大后按视口重新取数（原始采样）', vs.downsampled === false, 'downsampled=' + vs.downsampled + ' 点=' + pts);
      rec('放大后窗口里有点', pts > 50, pts + ' 点');
    }

    // 截图：**放大状态**（这才是用户报障时想看到的那个状态）
    if (shot !== '') {
      const img0 = await rpc(ws, 'Page.captureScreenshot', { format: 'png' });
      writeFileSync(shot, Buffer.from(img0.data, 'base64'));
      console.log('截图（放大后）:', shot);
      captured = true;
    }

    // 双击复位
    await rpc(ws, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(rect.x + rect.w / 2), y, button: 'left', buttons: 1, clickCount: 1 });
    await rpc(ws, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(rect.x + rect.w / 2), y, button: 'left', buttons: 0, clickCount: 1 });
    await rpc(ws, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(rect.x + rect.w / 2), y, button: 'left', buttons: 1, clickCount: 2 });
    await rpc(ws, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(rect.x + rect.w / 2), y, button: 'left', buttons: 0, clickCount: 2 });
    await sleep(600);
    const resetText = await evaluate(ws, "(document.querySelector('.lp .fields .dim')||{}).textContent||''");
    const r2 = parseRange(resetText);
    rec('双击回到全览', r2 !== null && Math.abs(r2[1] - r2[0] - (r0[1] - r0[0])) < 0.2, resetText);
  }
// ---- 6. 多组叠加：把另一条消息叠到同一张图上 ----
const added = await evaluate(
  ws,
  "(function(){var b=document.querySelectorAll('.side .addbtn'); if(!b.length) return -1; b[b.length-1].click(); return 0})()"
);
await sleep(1800);
const groupCount = await evaluate(ws, "document.querySelectorAll('.gchip').length");
rec('叠一组后图上有两组曲线', groupCount === 2, '组数 ' + groupCount);
const legend = await evaluate(ws, "(document.querySelector('.lp .fields .dim')||{}).textContent||''");
void legend;
rec('叠加按钮存在', added === 0);

// ---- 7. 刷新页面后恢复现场 ----
//
// 注意：用 Page.navigate 回到带 ?layout= 的 URL，而不是 Page.reload。
// 应用会把分享链接里的 layout 摘掉后再存进 localStorage（见 App.svelte 的
// onMount 注释），所以裸 reload 会回落到「飞行」预设布局——那里面没有日志面板，
// 测的就不是「日志现场恢复」而是「布局没了」。
await rpc(ws, 'Page.enable');
await rpc(ws, 'Page.navigate', { url });
await sleep(5500);
const restored = await evaluate(
  ws,
  "({path:(document.querySelector('.lp .tag')||{}).textContent||'',groups:document.querySelectorAll('.gchip').length,chips:document.querySelectorAll('.chip').length})"
);
rec('刷新后自动重新打开上次的日志', restored.path === want, restored.path || '(空)');
rec('刷新后恢复曲线组', restored.groups === 2, restored.groups + ' 组');
rec('刷新后恢复字段选择', restored.chips > 0, restored.chips + ' 个字段 chip');

// ---- 8. 截图（给人工复核；放大那张已在上面截过就跳过） ----
if (shot !== '' && !captured) {
  const img = await rpc(ws, 'Page.captureScreenshot', { format: 'png' });
  writeFileSync(shot, Buffer.from(img.data, 'base64'));
  console.log('截图:', shot);
}

proc.kill();
const bad = checks.filter((c) => !c).length;
console.log('---');
console.log(bad === 0 ? 'RESULT: PASS（' + checks.length + ' 条）' : 'RESULT: FAIL（' + bad + '/' + checks.length + '）');
process.exit(bad === 0 ? 0 : 1);