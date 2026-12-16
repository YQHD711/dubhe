#!/usr/bin/env node
/**
 * MCP 服务的端到端探针。
 *
 * 逐个调用全部工具，打印「HTTP / isError / 耗时 / 结果摘要」。
 * 为什么要它：MCP 工具错了不会让 gcsd 崩，只会让外部 agent 拿到一句
 * "not supported" —— 而人从浏览器上看不出区别。这条脚本把每个工具的
 * 真实返回摊开，改完协议层跑一遍就知道有没有回归。
 *
 * 用法：node scripts/mcp-probe.mjs [http://127.0.0.1:8080] [token]
 */
const BASE = process.argv[2] ?? 'http://127.0.0.1:8080';
const TOKEN = process.argv[3] ?? '';

async function rpc(body) {
  const t0 = performance.now();
  const res = await fetch(BASE + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(TOKEN ? { 'x-gcs-token': TOKEN } : {}) },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  const ms = Math.round(performance.now() - t0);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON（比如被静态兜底成 index.html）也要能看到 */
  }
  return { status: res.status, ms, json, text };
}

const cases = [
  ['state.snapshot', {}],
  ['link.status', {}],
  ['vehicle.info', {}],
  ['param.search', { query: 'rll', limit: 3 }],
  ['param.get', { names: ['ATC_ANG_RLL_P', 'MC_ROLL_P', 'NOT_A_PARAM'] }],
  // P0.1：进度与主动同步。param.sync 可能耗时（最多 timeout_s 秒）；链路未连/离线时
  // 返回 isError=true 属预期（见下方 'optional' 标记）。
  ['param.progress', {}],
  ['param.sync', { timeout_s: 2 }, 'optional'],
  ['param.set', { name: 'ATC_ANG_RLL_P', value: 4.5 }],
  ['log.list', {}],
  ['log.brief', { path: 'data/logs/apm-copter.bin' }],
  ['log.series', { path: 'data/logs/apm-copter.bin', msg: 'ATT', field: 'Roll', t0: 350, t1: 352 }],
  ['tuning.analyze', { log: 'data/logs/apm-copter.bin', firmware: 'ardupilot' }],
  ['link.disconnect', {}],
  ['link.connect', { source: 'tcp:127.0.0.1:5760' }],
  // P0.2：危险工具（任何级别）第一次调用都应返回 confirm_required（isError=false）。
  ['command.send', { command: 176, param1: 0 }],
  ['guided.goto', { lat: 47.3977, lon: 8.5456, alt_m: 10 }],
  ['actuator.test', { function: 1001, value: 0.05, timeout_s: 2 }],
  // 安全动作（无需令牌）：无链路/回放时 isError=true 属预期；有链路时返回
  // no_active_tests / cancel_requested。
  ['actuator.stop_all', {}, 'optional'],
  ['cancel_command', {}, 'optional'],
  // 15 个原生分析工具：空 params 取工具默认值；需要日志的传样本（.bin / PX4 .ulg）。
  ['analysis.magfit', { path: 'data/logs/apm-copter.bin', params: {} }],
  ['analysis.filter_review', { path: 'data/logs/apm-copter.bin', params: {} }],
  ['analysis.pid_review', { path: 'data/logs/apm-copter.bin', params: {} }],
  ['analysis.filter_tool', { params: {} }],
  ['analysis.hardware_report', { path: 'data/logs/apm-copter.bin', params: {} }],
  ['analysis.log_finder', { params: {} }],
  ['analysis.stream_stats', { path: 'data/logs/apm-copter.bin', params: {} }],
  ['analysis.rotation_check', { params: {} }],
  ['analysis.scurve_tool', { params: {} }],
  ['analysis.kinematic_tool', { params: {} }],
  ['analysis.airspeed_fit', { path: 'data/logs/apm-copter.bin', params: {} }],
  ['analysis.geofence_generator', { params: {} }],
  ['analysis.thrust_expo', { params: {} }],
  ['analysis.analytic_tune', { path: 'data/logs/apm-copter.bin', params: {} }],
  ['analysis.px4_review', { path: 'data/logs/px4-log40.ulg', params: {} }]
];

const init = await rpc({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
if (init.status !== 200) {
  console.log('initialize 失败：HTTP ' + init.status + ' ' + init.text.slice(0, 200));
  process.exit(1);
}
const list = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const tools = list.json?.result?.tools ?? [];
console.log('server  ' + (init.json?.result?.serverInfo?.name ?? '?') + '  protocol ' + (init.json?.result?.protocolVersion ?? '?'));
console.log('tools   ' + tools.length + ' 个：' + tools.map((t) => t.name).join(', ') + '\n');

const pad = (s, n) => (s + ' '.repeat(n)).slice(0, n);
console.log(pad('tool', 18) + pad('http', 6) + pad('err', 5) + pad('ms', 7) + '结果摘要');
let bad = 0;
let optional = 0;

// 第三项为 'optional' 的案例：结果随环境而变（例如无链路时安全动作报错属预期），
// 不计入 bad，只在摘要里标注。
for (const [name, args, mode] of cases) {
  const r = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
  const c = r.json?.result?.content?.[0]?.text ?? r.text;
  const isErr = r.json?.result?.isError === true;
  const errNow = isErr || r.status !== 200;
  if (mode === 'optional') {
    if (errNow) optional++;
  } else if (errNow) bad++;
  let brief = String(c).replace(/\s+/g, ' ').slice(0, 110);
  console.log(pad(name, 18) + pad(String(r.status), 6) + pad(isErr ? 'Y' : '.', 5) + pad(String(r.ms), 7) + (mode === 'optional' && errNow ? '[按环境可接受] ' : '') + brief);
}

console.log(
  '\n' + (cases.length - bad - optional) + '/' + cases.length + ' 严格案例未报错；' +
  optional + ' 个可接受的环境相关错误（optional）；' + bad + ' 个意外错误'
);