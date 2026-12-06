// 日志分析通道探针（proto/log.md）。
// 用法：node scripts/log-probe.mjs [ws://127.0.0.1:8080/ws] [文件名]

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const file = process.argv[3] || "sample.bin";
const ws = new WebSocket(url);
const checks = [];
const rec = (n, ok, d) => { checks.push(ok); console.log((ok ? "[ok]   " : "[FAIL] ") + n + (d ? "  — " + d : "")); };

let opened = null;
let seriesData = null;
let files = null;
let phase = "list";

ws.onopen = () => {
  console.log(">> log.list");
  ws.send(JSON.stringify({ type: "log.list" }));
};

ws.onerror = (e) => { console.error("[fail]", e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const m = JSON.parse(ev.data);

  if (m.type === "log.files") {
    files = m.files;
    rec("log.list 返回文件", files.length > 0, `${files.length} 个`);
    if (files.length > 0) {
      console.log("   " + files.slice(0, 3).map((f) => `${f.name} (${(f.size / 1048576).toFixed(2)} MB)`).join(", "));
      phase = "open";
      ws.send(JSON.stringify({ type: "log.open", path: file }));
    } else {
      finish();
    }
    return;
  }

  if (m.type === "log.opened") {
    opened = m;
    rec("log.open 解析成功", m.records > 0, `${m.records} 记录 / ${m.kinds} 种消息 / ${m.parse_ms} ms`);
    const att = m.messages.find((x) => x.name === "ATT");
    rec("有 ATT 消息", att !== undefined, att ? `${att.count} 条，字段 ${att.fields.join(",")}` : "无");
    if (att) {
      phase = "series";
      ws.send(JSON.stringify({ type: "log.series", msg: "ATT", fields: ["Roll", "Pitch"], max_points: 500 }));
    } else {
      finish();
    }
    return;
  }

  if (m.type === "log.series.data") {
    seriesData = m;
    const n = m.series.reduce((a, s) => a + s.points.length, 0);
    rec("log.series 返回曲线", m.series.length === 2 && n > 0,
      `${m.series.length} 条曲线 / ${n} 点 / downsampled=${m.downsampled}`);
    for (const s of m.series) {
      const p = s.points;
      if (p.length > 1) {
        console.log(`   ${s.field}: 首 ${p[0][1].toFixed(2)} -> 末 ${p[p.length - 1][1].toFixed(2)}（t ${p[0][0]}..${p[p.length - 1][0]} us）`);
      }
    }
    finish();
    return;
  }

  if (m.type === "log.error") {
    rec("无错误", false, m.code + ": " + m.message);
    finish();
  }
};

function finish() {
  const bad = checks.filter((c) => !c).length;
  console.log("---");
  console.log(bad === 0 ? "RESULT: PASS" : `RESULT: FAIL（${bad} 条）`);
  try { ws.close(); } catch {}
  process.exit(bad === 0 ? 0 : 1);
}

setTimeout(() => { console.error("超时"); process.exit(1); }, 15000);
