// 参数写入探针（阶段 2，proto/params.md §6）。
//
// 验证：params.set -> ack(queued) -> ack(pending) -> ack(done)
//       -> 用 raw 通道确认飞控真的把值改成了我们写的那一个。
//
// 用法：node scripts/param-write-probe.mjs [ws://127.0.0.1:8080/ws] [参数名] [目标值]

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const NAME = process.argv[3] || "ATC_RAT_RLL_P";
const TARGET = Number(process.argv[4] || 0.2);

const ws = new WebSocket(url);
const acks = [];
let sent = false;
let echoed = null;
const checks = [];
const rec = (n, ok, d) => { checks.push(ok); console.log((ok ? "[ok]   " : "[FAIL] ") + n + (d ? "  — " + d : "")); };

ws.onerror = (e) => { console.error("[fail]", e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const m = JSON.parse(ev.data);
  if (m.type === "hello" && !sent) {
    sent = true;
    // 顺便订阅 PARAM_VALUE，用飞控自己的回帧做独立验证（不信 ack）
    ws.send(JSON.stringify({ type: "raw.subscribe", names: ["PARAM_VALUE"], max_hz: 50 }));
    setTimeout(() => {
      console.log(`>> params.set ${NAME} = ${TARGET}`);
      ws.send(JSON.stringify({ type: "params.set", name: NAME, value: TARGET }));
    }, 300);
    setTimeout(finish, 6000);
    return;
  }
  if (m.type === "params.ack") {
    acks.push(m);
    console.log("ack:", m.status, m.id, m.name, m.value, m.error ?? "");
  }
  if (m.type === "raw" && m.msg === "PARAM_VALUE") {
    const id = m.fields.param_id;
    if (id === NAME || (typeof id === "string" && id.replace(/\0+$/, "") === NAME)) {
      echoed = m.fields.param_value;
    }
  }
  if (m.type === "error" || m.type === "params.error") {
    console.log("error:", m.code, m.message);
  }
};

function finish() {
  const statuses = acks.map((a) => a.status);
  rec("收到 queued", statuses.includes("queued"), statuses.join(" -> "));
  rec("收到 done", statuses.includes("done"), statuses.join(" -> "));
  const done = acks.find((a) => a.status === "done");
  rec("ack 里的值是写进去的", done !== undefined && Math.abs(done.value - TARGET) < 1e-6, done ? `value=${done.value}` : "无");
  rec("飞控自己的 PARAM_VALUE 也等于目标值", echoed !== null && Math.abs(echoed - TARGET) < 1e-6, echoed === null ? "没收到回帧" : `param_value=${echoed}`);
  const failed = checks.filter((c) => !c).length;
  console.log("---");
  console.log(failed === 0 ? "RESULT: PASS (4/4)" : `RESULT: FAIL (${failed} 条)`);
  try { ws.close(); } catch {}
  process.exit(failed === 0 ? 0 : 1);
}
