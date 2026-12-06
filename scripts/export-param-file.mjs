// 把当前参数导出成 **Mission Planner / ArduPilot 兼容的 .param 文件**。
//
// 为什么需要：我们自己的备份格式是 JSON（带元信息、便于程序处理），
// 但**给人用/给 MP 用**时，标准格式是每行 `NAME,VALUE`。
// 有了它，用户可以把我们的地面站调好的参数直接拖进 MP 加载。
//
// 用法：node scripts/export-param-file.mjs [输出路径] [ws-url]
//   node scripts/export-param-file.mjs data/out.param

import { writeFileSync } from 'node:fs';

const out = process.argv[2] || 'data/rgcs-params.param';
const URL = process.argv[3] || 'ws://127.0.0.1:8080/ws';

const ws = new WebSocket(URL);
const params = new Map();

const timer = setTimeout(() => {
  console.error('超时：没拿到参数');
  process.exit(1);
}, 20000);

ws.onerror = () => process.exit(1);
ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const m = JSON.parse(ev.data);
  if (m.type === 'hello') { ws.send(JSON.stringify({ type: 'params.list' })); return; }
  if (m.type === 'params.values') {
    for (const it of m.items) params.set(it.name, it.value);
    return;
  }
  if (m.type === 'params.progress' && m.stage === 'done') {
    setTimeout(finish, 300); // 等最后几帧 values
  }
};

function finish() {
  clearTimeout(timer);
  ws.close();
  // FORMAT_VERSION 是 eeprom 格式版本号，不是飞行参数；MP 的导出里也没有它。
  // 带上它会让"与 MP 零差异"的比对永远差一条。
  const names = [...params.keys()].filter((n) => n !== 'FORMAT_VERSION').sort();
  const lines = names.map((n) => `${n},${params.get(n)}`);
  writeFileSync(out, lines.join('\n') + '\n', 'utf8');
  console.log(`已导出 ${names.length} 个参数 -> ${out}`);
  process.exit(0);
}
