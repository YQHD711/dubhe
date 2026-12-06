// 前后端契约联调（proto/raw.md）。覆盖四条，任意一条不成立就 FAIL。
//
//   ① hello 之后、raw.subscribe 之前，**一条 raw 帧都不该收到**（规则 1：未订阅不推）
//   ② names 为空数组 = 全部消息（应收到多种）
//   ③ raw.dropped 的 window_s 必须是 1
//   ④ fields 是原始单位：GLOBAL_POSITION_INT.alt 是毫米（不是米）
//
// 用法：node scripts/check-raw-contract.mjs [ws://127.0.0.1:8080/ws]

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const ws = new WebSocket(url);

const seen = new Map();
let beforeSubscribe = 0;
let phase = "before-hello";
let droppedFrames = [];
let gpiAlt = null;
const checks = [];

const rec = (name, ok, detail) => {
  checks.push({ name, ok, detail });
  console.log((ok ? "[ok]   " : "[FAIL] ") + name + (detail ? "  — " + detail : ""));
};

ws.onerror = (e) => { console.error("[fail] ws", e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const m = JSON.parse(ev.data);

  if (m.type === "hello") {
    phase = "pre-subscribe";
    // 故意等 1.2 秒不订阅，看服务端是否守规矩
    setTimeout(() => {
      rec("① 未订阅时不推 raw", beforeSubscribe === 0, "收到 " + beforeSubscribe + " 条");
      // 空数组 = 全部消息
      ws.send(JSON.stringify({ type: "raw.subscribe", names: [], max_hz: 8 }));
      phase = "subscribed";
      setTimeout(finish, 4000);
    }, 1200);
    return;
  }

  if (m.type === "raw") {
    if (phase === "pre-subscribe") beforeSubscribe++;
    seen.set(m.msg, (seen.get(m.msg) || 0) + 1);
    if (m.msg === "GLOBAL_POSITION_INT" && gpiAlt === null) gpiAlt = m.fields.alt;
    return;
  }

  if (m.type === "raw.dropped") {
    droppedFrames.push(m);
    return;
  }
};

function finish() {
  rec("② names 空数组 -> 收到多种消息", seen.size >= 2, "种类 " + seen.size + ": " + [...seen.keys()].join(","));
  const ws1 = droppedFrames.every((f) => f.window_s === 1);
  rec("③ raw.dropped.window_s === 1", droppedFrames.length === 0 || ws1, droppedFrames.length + " 帧");
  rec(
    "④ GLOBAL_POSITION_INT.alt 是毫米",
    gpiAlt !== null && Math.abs(gpiAlt) > 10000,
    "alt = " + gpiAlt + "（若为米应约 488）",
  );

  const failed = checks.filter((c) => !c.ok);
  console.log("---");
  console.log(failed.length === 0 ? "RESULT: PASS (4/4)" : "RESULT: FAIL (" + failed.length + " 条不成立)");
  try { ws.close(); } catch {}
  process.exit(failed.length === 0 ? 0 : 1);
}

setTimeout(() => { console.error("超时，强制结束"); process.exit(1); }, 15000);
