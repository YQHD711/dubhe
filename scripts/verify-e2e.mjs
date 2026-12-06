// 端到端冒烟：连 gcsd 的 /ws，验证 hello + 数据帧格式 + 帧率。
// 用法：node scripts/verify-e2e.mjs [url] [秒数]
// 退出码 0 = 通过。

const url = process.argv[2] || 'ws://127.0.0.1:8080/ws';
const seconds = Number(process.argv[3] || 3);

const MAGIC = 0x4e, KIND_TELEMETRY = 0x01;
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';

let hello = null;
const seen = new Map();   // id -> value
let frames = 0, bytes = 0, seqMin = Infinity, seqMax = -Infinity;
let bad = 0;

ws.onopen = () => console.log('[ok] connected', url);
ws.onerror = (e) => { console.error('[fail] ws error', e.message || e); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data === 'string') {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'hello') {
      hello = msg;
      console.log('[ok] hello proto=%d fields=%d server=%s', msg.proto, msg.fields.length, msg.server);
    } else if (msg.type === 'status' || msg.type === 'stats' || msg.type === 'error') {
      console.log('[ctl]', msg.type, JSON.stringify(msg));
    }
    return;
  }
  const v = new DataView(ev.data);
  bytes += ev.data.byteLength;
  if (v.getUint8(0) !== MAGIC) { bad++; return; }
  if (v.getUint8(1) !== KIND_TELEMETRY) { bad++; return; }
  const count = v.getUint16(2, true);
  const seq = v.getUint32(4, true);
  if (ev.data.byteLength !== 12 + count * 6) { bad++; return; }
  seqMin = Math.min(seqMin, seq); seqMax = Math.max(seqMax, seq);
  frames++;
  for (let o = 12, i = 0; i < count; i++, o += 6) {
    const id = v.getUint16(o, true);
    const val = v.getFloat32(o + 2, true);
    seen.set(id, val);
  }
};

setTimeout(() => {
  ws.close();
  const fps = frames / seconds;
  console.log('---');
  console.log('frames=%d in %ss => %s fps, bytes=%d, malformed=%d', frames, seconds, fps.toFixed(1), bytes, bad);
  console.log('seq range %d..%d', seqMin, seqMax);
  const ids = [...seen.keys()].sort((a,b)=>a-b);
  console.log('field ids seen:', ids.join(','));
  const show = (id, name, unit) => console.log('  %s (%s) = %s %s', id, name, seen.has(id) ? seen.get(id).toFixed(4) : 'n/a', unit);
  if (hello) {
    for (const id of [1,2,3,9,10,15,19,21,23,28,36,42]) {
      const f = hello.fields.find(f => f.id === id);
      if (f) show(id, f.name, f.unit);
    }
  }
  const ok = frames > 0 && bad === 0 && seen.size >= 5;
  console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
  process.exit(ok ? 0 : 1);
}, seconds * 1000);
