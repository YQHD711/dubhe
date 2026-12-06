// 任务下载探针（阶段 3，proto/mission.md §6）。
//
// 用法：node scripts/mission-probe.mjs [ws://127.0.0.1:8080/ws]

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const ws = new WebSocket(url);
let sent = false;
const progress = [];
let items = null;
let error = null;

ws.onerror = (e) => { console.error("[fail]", e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const m = JSON.parse(ev.data);
  if (m.type === "hello" && !sent) {
    sent = true;
    setTimeout(() => {
      console.log(">> mission.download");
      ws.send(JSON.stringify({ type: "mission.download" }));
    }, 300);
    setTimeout(finish, 6000);
    return;
  }
  if (m.type === "mission.progress") progress.push(m);
  if (m.type === "mission.items") items = m;
  if (m.type === "mission.error") error = m;
};

function finish() {
  console.log("---");
  for (const p of progress) {
    console.log(`progress ${p.dir} ${p.received}/${p.total} ${p.stage}`);
  }
  if (error) console.log("error:", error.code, error.message);
  if (items) {
    console.log(`items: ${items.items.length} 条`);
    for (const it of items.items.slice(0, 5)) {
      console.log(`  #${it.seq} cmd=${it.command} frame=${it.frame} (${it.lat.toFixed(7)},${it.lon.toFixed(7)}) alt=${it.alt}`);
    }
  }
  const ok = items !== null && progress.some((p) => p.stage === "done");
  console.log(ok ? "RESULT: PASS（下载流程走通）" : "RESULT: FAIL");
  try { ws.close(); } catch {}
  process.exit(ok ? 0 : 1);
}
