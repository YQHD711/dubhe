// 通用命令通道探针（proto/command.md）。
//
// 验证：白名单内的命令能被接受并拿到 ACK；白名单外的一律 forbidden。
//
// 用法：node scripts/command-probe.mjs [ws://127.0.0.1:8080/ws]

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const ws = new WebSocket(url);
const checks = [];
const rec = (n, ok, d) => { checks.push(ok); console.log((ok ? "[ok]   " : "[FAIL] ") + n + (d ? "  — " + d : "")); };
let phase = 0;
let ack = null;
let forbidden = null;

ws.onopen = () => console.log("open");
ws.onerror = (e) => { console.error("[fail]", e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const m = JSON.parse(ev.data);

  if (m.type === "hello" && phase === 0) {
    phase = 1;
    // 白名单外：DO_FLIGHTTERMINATION(185) —— 必须被拒
    ws.send(JSON.stringify({ type: "command.send", command: 185 }));
    // 白名单内：DO_SET_HOME(179)，副作用最小
    setTimeout(() => {
      console.log(">> command.send 179 (DO_SET_HOME, param1=1)");
      ws.send(JSON.stringify({ type: "command.send", command: 179, param1: 1 }));
    }, 400);
    setTimeout(finish, 9000);
    return;
  }

  if (m.type === "command.error" && m.command === undefined && phase === 1) {
    forbidden = m;
    return;
  }
  if (m.type === "command.queued") {
    console.log("   queued id=" + m.id);
    return;
  }
  if (m.type === "command.ack") {
    ack = m;
    console.log("   ack command=" + m.command + " result=" + m.result);
  }
};

function finish() {
  rec("白名单外的命令被拒", forbidden !== null, forbidden ? forbidden.code + ": " + forbidden.message : "没有拒绝");
  rec("白名单内的命令拿到 ACK", ack !== null, ack ? `command=${ack.command} result=${ack.result}` : "无 ACK");
  // 注意：**不要求 result===0**。飞控因为业务状态（未解锁/EKF 未就绪）拒绝命令是正常的，
  // 通道的职责是"把真实结果传回来"，不是"让命令成功"。MAV_RESULT: 0=ACCEPTED 4=FAILED。
  const names = { 0: "ACCEPTED", 1: "TEMPORARILY_REJECTED", 2: "DENIED", 3: "UNSUPPORTED", 4: "FAILED", 5: "IN_PROGRESS", 6: "CANCELLED" };
  rec("ACK 带回了真实的 MAV_RESULT", ack !== null && ack.result in names,
    ack ? `${ack.result} = ${names[ack.result]}` : "无");
  const bad = checks.filter((c) => !c).length;
  console.log("---");
  console.log(bad === 0 ? "RESULT: PASS" : `RESULT: FAIL（${bad} 条）`);
  try { ws.close(); } catch {}
  process.exit(bad === 0 ? 0 : 1);
}