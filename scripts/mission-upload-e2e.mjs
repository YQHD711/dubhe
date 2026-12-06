// 任务上传 → 下载 → 逐点比对（阶段 3 的验收：坐标必须 int32 精确相等）。
//
// 用法：node scripts/mission-upload-e2e.mjs [ws://127.0.0.1:8080/ws]

const url = process.argv[2] || "ws://127.0.0.1:8080/ws";
const ws = new WebSocket(url);

// 两组坐标，刻意选在 1e-7 度边界上：如果实现里用了 floor 而不是向零截断，
// 或者前端自己乘了 1e7，往返后就会差 1 个单位。
const UPLOAD = [
  { lat: 47.3977419, lon: 8.5455939, alt: 50.0, command: 16, frame: 6 },
  { lat: 47.3980001, lon: 8.5460009, alt: 60.0, command: 16, frame: 6 }
];

const EXPECT_INT = UPLOAD.map((w) => [Math.trunc(w.lat * 1e7), Math.trunc(w.lon * 1e7)]);

let phase = "idle";
let uploadDone = false;
let downloaded = null;
const log = [];

ws.onerror = (e) => { console.error("[fail]", e.message || e.type); process.exit(1); };

ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const m = JSON.parse(ev.data);

  if (m.type === "hello" && phase === "idle") {
    phase = "uploading";
    console.log(">> mission.upload", UPLOAD.length, "条");
    ws.send(JSON.stringify({ type: "mission.upload", items: UPLOAD }));
    return;
  }

  if (m.type === "mission.progress") {
    log.push(`progress ${m.dir} ${m.received}/${m.total} ${m.stage}`);
    if (m.dir === "upload" && m.stage === "done" && !uploadDone) {
      uploadDone = true;
      console.log("   上传完成，开始下载比对");
      phase = "downloading";
      ws.send(JSON.stringify({ type: "mission.download" }));
    }
    return;
  }

  if (m.type === "mission.items" && phase === "downloading") {
    downloaded = m.items;
    setTimeout(finish, 300);
    return;
  }

  if (m.type === "mission.error") {
    console.error("error:", m.code, m.message);
  }
};

function finish() {
  console.log("---");
  for (const l of log.slice(0, 12)) console.log("  " + l);
  if (downloaded === null) {
    console.log("RESULT: FAIL（没拿到下载结果）");
    process.exit(1);
  }
  console.log(`下载回 ${downloaded.length} 条（期望 ${UPLOAD.length + 1}：seq=0 是 home 占位）`);
  let bad = 0;
  // ArduPilot 的 index 0 是 home（不允许写入），真实航点从 seq=1 开始
  const offset = downloaded.length === UPLOAD.length + 1 ? 1 : 0;
  console.log(`比对起点 seq=${offset}`);
  const n = Math.min(downloaded.length - offset, UPLOAD.length);
  for (let i = 0; i < n; i++) {
    const d = downloaded[i + offset];
    const got = [Math.trunc(d.lat * 1e7), Math.trunc(d.lon * 1e7)];
    const want = EXPECT_INT[i];
    const same = got[0] === want[0] && got[1] === want[1];
    const altSame = Math.abs(d.alt - UPLOAD[i].alt) < 1e-3;
    if (!same || !altSame) bad++;
    console.log(
      `${same && altSame ? "[ok]  " : "[FAIL]"} 上传#${i} (${want[0]},${want[1]}) -> 下载#${i + offset} (${got[0]},${got[1]}) alt ${d.alt}`
    );
  }
  if (downloaded.length !== UPLOAD.length + 1) {
    console.log(`[FAIL] 条数不对：上传 ${UPLOAD.length}，下载 ${downloaded.length}（期望 +${1} 条 home）`);
    bad++;
  }
  console.log(bad === 0 ? "RESULT: PASS（坐标 int32 精确相等）" : `RESULT: FAIL（${bad} 条不一致）`);
  try { ws.close(); } catch {}
  process.exit(bad === 0 ? 0 : 1);
}

setTimeout(() => { console.error("超时"); process.exit(1); }, 20000);