// DSL 面板的真实写入验收：把面板里定义的参数真的写进飞控，并确认飞控回帧。
//
// 为什么要单独一个脚本：headless 浏览器点不了按钮（而且 virtual-time 会触发看门狗），
// 但"DSL 要写的这些参数，后端能不能正确写进去"是可以脱离 UI 验证的。
//
// 用法：node scripts/dsl-write-e2e.mjs [ws://127.0.0.1:8080/ws]

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const ws = new WebSocket(url);

// 与 panels/defs/*.json 对应的四个参数，覆盖 enum / number / bitmask / bool
const CASES = [
  { name: "BATT_CAPACITY", value: 3300, why: "number + 范围" },
  { name: "BATT_MONITOR", value: 0, why: "enum（联动条件用它）" },
  { name: "FS_THR_ENABLE", value: 1, why: "enum" },
  { name: "FS_OPTIONS", value: 3, why: "bitmask（bit0+bit1）" }
];

const results = [];
let idx = 0;
let pendingId = null;
let done = false;

const isParamValue = (m) =>
  m.type === "raw" && m.msg === "PARAM_VALUE" && typeof m.fields?.param_id === "string";

ws.onerror = (e) => { console.error("[fail]", e.message || e.type); process.exit(1); };

function next() {
  if (idx >= CASES.length) return finish();
  const c = CASES[idx];
  console.log(`>> ${c.name} = ${c.value}  (${c.why})`);
  ws.send(JSON.stringify({ type: "params.set", name: c.name, value: c.value }));
  setTimeout(() => {
    if (pendingId !== null) {
      results.push({ ...c, ok: false, detail: "超时" });
      pendingId = null;
      idx++;
      next();
    }
  }, 5000);
}

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const m = JSON.parse(ev.data);

  if (m.type === "hello" && !done) {
    done = true;
    ws.send(JSON.stringify({ type: "raw.subscribe", names: ["PARAM_VALUE"], max_hz: 50 }));
    setTimeout(next, 400);
    return;
  }

  if (m.type === "params.ack" && m.status === "queued") {
    pendingId = m.id;
    return;
  }

  if (m.type === "params.ack" && (m.status === "done" || m.status === "failed")) {
    if (pendingId === null || m.id !== pendingId) return;
    const c = CASES[idx];
    results.push({ ...c, ok: m.status === "done", detail: m.error ?? `飞控回值 ${m.value}` });
    console.log(`   ${m.status}  ${m.error ?? m.value}`);
    pendingId = null;
    idx++;
    setTimeout(next, 200);
    return;
  }

  // 独立的飞控回帧（不只信 ack）
  if (isParamValue(m)) {
    const name = m.fields.param_id.replace(/\0+$/, "");
    const r = results.find((x) => x.name === name && x.echo === undefined);
    if (r) r.echo = m.fields.param_value;
  }
};

function finish() {
  console.log("---");
  let bad = 0;
  for (const r of results) {
    const echoOk = r.echo === undefined || Math.abs(r.echo - r.value) < 1e-4;
    const ok = r.ok && echoOk;
    if (!ok) bad++;
    console.log(
      `${ok ? "[ok]  " : "[FAIL]"} ${r.name} = ${r.value}  ${r.detail}` +
        (r.echo !== undefined ? `  (飞控回帧 ${r.echo})` : "  (未收到回帧，仅靠 ack)")
    );
  }
  console.log(bad === 0 ? `RESULT: PASS (${results.length}/${results.length})` : `RESULT: FAIL (${bad} 条)`);
  try { ws.close(); } catch {}
  process.exit(bad === 0 ? 0 : 1);
}
