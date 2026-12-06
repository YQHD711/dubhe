// token 鉴权验证：局域网友好但必须要有门。
//
// 这是从没被测过的一块——安全机制写了，但没人试过"不带 token 能不能连"。
// 判定标准：
//   1. 不带 token 请求受保护操作 -> 被拒（auth_failed 或静默忽略，不能返回数据）
//   2. 错误 token -> auth_failed
//   3. 正确 token -> hello + 数据
//
// 用法：先 gcsd --listen 0.0.0.0:8080 --token SECRET ...
//       node scripts/auth-probe.mjs ws://127.0.0.1:8080/ws SECRET

const url = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const secret = process.argv[3];
if (!secret) {
  console.error('用法: node scripts/auth-probe.mjs <ws-url> <token>');
  process.exit(2);
}

const checks = [];
const rec = (n, ok, d) => {
  checks.push(ok);
  console.log((ok ? '[ok]   ' : '[FAIL] ') + n + (d ? '  — ' + d : ''));
};

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const boxes = new Map();
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') {
        // 二进制 = 遥测帧，说明通过了鉴权
        for (const [k, fn] of boxes) if (k === 'binary') fn(null);
        return;
      }
      const m = JSON.parse(ev.data);
      for (const [k, fn] of boxes) if (k === m.type) fn(m);
    };
    ws.onerror = () => reject(new Error('ws error'));
    ws.onopen = () =>
      resolve({
        ws,
        once: (type, ms = 2500) =>
          new Promise((res) => {
            const timer = setTimeout(() => res(null), ms);
            boxes.set(type, (m) => {
              clearTimeout(timer);
              boxes.delete(type);
              res(m);
            });
          }),
      });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('=== token 鉴权 ===');

  // ---- 1. 不带 token 直接发受保护请求 ----
  {
    const { ws, once } = await connect();
    ws.send(JSON.stringify({ type: 'params.list' }));
    const r = await once('error', 2000);
    rec('未鉴权的 params.list 被拒', r !== null && r.code === 'auth_failed', r ? r.code : '无响应（可能被静默忽略）');
    ws.close();
    await sleep(300);
  }

  // ---- 2. 错误 token ----
  {
    const { ws, once } = await connect();
    ws.send(JSON.stringify({ type: 'auth', token: 'wrong-token-xyz' }));
    const r = await once('error', 2000);
    rec('错误 token 被拒', r !== null && r.code === 'auth_failed', r ? r.code : '无响应');
    ws.close();
    await sleep(300);
  }

  // ---- 3. 正确 token ----
  {
    const { ws, once } = await connect();
    ws.send(JSON.stringify({ type: 'auth', token: secret }));
    const hello = await once('hello', 3000);
    rec('正确 token 通过鉴权', hello !== null, hello ? 'hello' : '无 hello');
    ws.close();
    await sleep(300);
  }

  const bad = checks.filter((c) => !c).length;
  console.log('---');
  console.log(bad === 0 ? 'RESULT: ALL PASS' : `RESULT: FAIL（${bad} 项）`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('异常:', e.message);
  process.exit(1);
});
