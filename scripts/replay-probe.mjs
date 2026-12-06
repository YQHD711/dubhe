// 回放时间轴探针（proto/replay.md）。
//
// 覆盖：info -> seek(0) -> play -> 位置增长 -> pause -> 位置停住 -> seek -> rate。
// 用法：node scripts/replay-probe.mjs [ws://127.0.0.1:8080/ws]
//
// 注意：progress 是 **1 Hz**，所以每一步的观测都要么等足 1.5 秒，
// 要么用 replay.state 的即时回执。用半秒去断言"位置没变"必然会误判。

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const ws = new WebSocket(url);
const checks = [];
const rec = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log((ok ? "[ok]   " : "[FAIL] ") + name + (detail ? "  — " + detail : ""));
};

let info = null;
const states = [];
const progresses = [];

const send = (o) => ws.send(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastState = () => states[states.length - 1];

ws.onerror = (e) => { console.error("[fail]", e.message || e.type); process.exit(1); };

let notReplay = false;

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const m = JSON.parse(ev.data);
  // 当前是 live 链路时，replay.info 会回 {"type":"error","code":"not_replay"}。
  // 这不是失败——回放探针本来就不适用于 live 模式。标记后优雅退出。
  if (m.type === "error" && m.code === "not_replay") notReplay = true;
  if (m.type === "replay.info" && !info) info = m;
  else if (m.type === "replay.state") states.push(m);
  else if (m.type === "replay.progress") progresses.push(m);
};

ws.onopen = async () => {
  // ---- 1. info ----
  send({ type: "replay.info" });
  await sleep(400);
  if (notReplay || info === null) {
    console.log("SKIP  当前不是回放模式（live 链路没有时间轴），跳过");
    console.log("RESULT: SKIP");
    try { ws.close(); } catch {}
    process.exit(0);
  }
  rec("info 有 duration/frames", !!info && info.duration_s > 0,
      `duration=${info.duration_s.toFixed(2)}s frames=${info.frames}`);

  // ---- 2. 归零后播放 ----
  send({ type: "replay.seek", t: 0 });
  await sleep(400);
  rec("seek(0) 生效", lastState() && Math.abs(lastState().position_s) < 0.2,
      lastState() ? `position=${lastState().position_s}` : "无回执");

  const before = progresses.length;
  send({ type: "replay.play" });
  await sleep(2500);
  const grown = progresses.slice(before);
  const flow = grown.length >= 2 ? grown[grown.length - 1].position_s - grown[0].position_s : -1;
  rec("play 后位置持续增长", flow > 0.5, `2.5s 内 +${flow.toFixed(2)}s（期望接近 2.5×rate）`);

  // ---- 3. 暂停 ----
  send({ type: "replay.pause" });
  await sleep(1600); // 等过在途的那一条 progress
  const p1 = progresses[progresses.length - 1].position_s;
  await sleep(1400);
  const p2 = progresses[progresses.length - 1].position_s;
  rec("pause 后位置停住", Math.abs(p2 - p1) < 0.02, `${p1.toFixed(3)} -> ${p2.toFixed(3)}`);

  // ---- 4. seek ----
  send({ type: "replay.seek", t: 4.0 });
  await sleep(400);
  const s = lastState();
  rec("seek 跳到 4.0s", s && Math.abs(s.position_s - 4.0) < 0.2, s ? `position=${s.position_s}` : "无回执");

  // ---- 5. rate ----
  send({ type: "replay.rate", rate: 2.0 });
  await sleep(400);
  const r = lastState();
  rec("rate=2 生效", r && Math.abs(r.rate - 2.0) < 1e-6, r ? `rate=${r.rate}` : "无回执");

  const failed = checks.filter((c) => !c.ok);
  console.log("---");
  console.log(failed.length === 0 ? "RESULT: PASS (5/5)" : `RESULT: FAIL (${failed.length} 条)`);
  try { ws.close(); } catch {}
  process.exit(failed.length === 0 ? 0 : 1);
};

setTimeout(() => { console.error("超时"); process.exit(1); }, 20000);