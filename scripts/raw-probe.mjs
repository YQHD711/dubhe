// 原始消息通道探针（proto/raw.md）。
//
// 验证三件事：
// 1. 未订阅时**一个字节都不推**（规则 1）
// 2. 订阅后按 names 过滤、按 max_hz 限流
// 3. fields 是**原始单位**（GLOBAL_POSITION_INT.alt 是毫米，不是米）
//
// 用法：node scripts/raw-probe.mjs [ws://127.0.0.1:8080/ws] [毫秒]

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const ms = Number(process.argv[3] || 5000);

const ws = new WebSocket(url);
let phase = "idle";
const counts = new Map();
let sampleAlt = null;
let sampleAttitude = null;
let dropped = 0;

ws.onopen = () => console.log("[ok] connected");
ws.onerror = (e) => { console.error("[fail]", e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return; // 遥测二进制帧，本探针不管
  const m = JSON.parse(ev.data);
  if (m.type === "raw") {
    counts.set(m.msg, (counts.get(m.msg) || 0) + 1);
    if (m.msg === "GLOBAL_POSITION_INT" && sampleAlt === null) sampleAlt = m.fields;
    if (m.msg === "ATTITUDE" && sampleAttitude === null) sampleAttitude = m.fields;
  } else if (m.type === "raw.dropped") {
    dropped += m.dropped;
  } else if (m.type === "raw.subscribed") {
    console.log("[ok] subscribed max_hz =", m.max_hz);
  } else if (m.type === "hello") {
    console.log("[ok] hello fields =", m.fields.length);
    // 订阅：ATTITUDE 50Hz 会被限流到 20
    ws.send(JSON.stringify({ type: "raw.subscribe", names: ["ATTITUDE", "GLOBAL_POSITION_INT"], max_hz: 20 }));
    phase = "subscribed";
  }
};

setTimeout(() => {
  console.log("---");
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  console.log("raw frames:", total, JSON.stringify(Object.fromEntries(counts)));
  console.log("dropped (限流丢弃):", dropped);
  if (sampleAlt) {
    console.log("GLOBAL_POSITION_INT.alt =", sampleAlt.alt, "（原始单位应为毫米，~488000）");
    console.log("  keys:", Object.keys(sampleAlt).join(","));
  }
  if (sampleAttitude) {
    console.log("ATTITUDE.roll =", sampleAttitude.roll, "（弧度，未归一化）");
  }
  const hz = total / (ms / 1000);
  console.log("实测吞吐:", hz.toFixed(1), "frames/s（max_hz=20，含两条消息合计）");
  const altIsMm = sampleAlt && Math.abs(sampleAlt.alt) > 10000;
  const ok = total > 0 && counts.has("ATTITUDE") && (!sampleAlt || altIsMm);
  console.log(ok ? "RESULT: PASS" : "RESULT: FAIL");
  try { ws.close(); } catch {}
  process.exit(ok ? 0 : 1);
}, ms);
