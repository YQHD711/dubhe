// Foxglove WebSocket 协议探针 —— 零依赖，用 node 内置 WebSocket。
//
// 作用：不启动 Foxglove Studio，就验证我们的服务端**符合协议**。
// 它做的事和 Studio 一样：握手 → 收 serverInfo → 收 advertise → subscribe → 收 messageData。
//
// 用法：
//   node scripts/foxglove-probe.mjs [ws://127.0.0.1:8765] [毫秒]
//
// 为什么不用 @foxglove/ws-protocol：那是个客户端库，会把协议细节藏起来；
// 这里要的恰恰是**看见字节**，用来核对 proto/foxglove.md 与 docs/FOXGLOVE.md §6。

const url = process.argv[2] || "ws://127.0.0.1:8765";
const ms = Number(process.argv[3] || 4000);

// ⚠ 子协议名不是 ws-spec.md 里那个 "foxglove.websocket.v1"。
// Foxglove SDK 0.32 用的是 "foxglove.sdk.v1" / "foxglove.sdk.v1.1"
// （见 foxglove-0.32.1/src/websocket/handshake.rs:6-7）。
// 用错了服务端会直接回 400 "Missing expected sec-websocket-protocol header"。
const ws = new WebSocket(url, ["foxglove.sdk.v1", "foxglove.sdk.v1.1"]);
ws.binaryType = "arraybuffer";

const OP = { MESSAGE_DATA: 0x01, TIME: 0x02 };
let serverInfo = null;
const channels = new Map();
const counts = new Map();
let subscribed = false;

ws.onopen = () => console.log("[ok] open, subprotocol =", ws.protocol);

ws.onerror = (e) => {
  console.error("[fail] ws error:", e.message || e.type);
  process.exit(1);
};

ws.onmessage = (ev) => {
  if (typeof ev.data === "string") {
    const m = JSON.parse(ev.data);
    if (m.op === "serverInfo") {
      serverInfo = m;
      console.log("[ok] serverInfo:", JSON.stringify({ name: m.name, capabilities: m.capabilities, sessionId: m.sessionId }));
    } else if (m.op === "advertise") {
      for (const c of m.channels) {
        channels.set(c.id, c);
        console.log(`[ok] advertise channel id=${c.id} topic=${c.topic} encoding=${c.encoding} schemaName=${c.schemaName} schemaEncoding=${c.schemaEncoding ?? "(none)"} schemaLen=${(c.schema || "").length}`);
      }
      if (!subscribed && channels.size > 0) {
        subscribed = true;
        const subs = [...channels.keys()].map((id, i) => ({ id: i + 1, channelId: id }));
        ws.send(JSON.stringify({ op: "subscribe", subscriptions: subs }));
        console.log("[ok] sent subscribe for", subs.length, "channels");
      }
    } else if (m.op === "status") {
      console.log("[ctl] status:", m.level, m.message);
    } else {
      console.log("[ctl] other:", m.op);
    }
    return;
  }

  const v = new DataView(ev.data);
  const opcode = v.getUint8(0);
  if (opcode === OP.MESSAGE_DATA) {
    // 布局见 docs/FOXGLOVE.md §6.4：1B opcode | 4B subscription id | 8B log_time(ns) | payload
    const subId = v.getUint32(1, true);
    const logTime = v.getBigUint64(5, true);
    const payload = new Uint8Array(ev.data, 13);
    counts.set(subId, (counts.get(subId) || 0) + 1);
    if ((counts.get(subId) || 0) <= 2) {
      let preview = "";
      try {
        preview = new TextDecoder().decode(payload).slice(0, 200);
      } catch {
        preview = `<${payload.length} bytes>`;
      }
      console.log(`[data] sub=${subId} log_time=${logTime} (ns) len=${payload.length}`);
      console.log("       " + preview);
    }
  } else if (opcode === OP.TIME) {
    console.log("[data] time:", v.getBigUint64(1, true));
  } else {
    console.log("[data] unknown opcode", opcode);
  }
};

setTimeout(() => {
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  console.log("---");
  console.log("channels advertised:", channels.size);
  console.log("messageData received:", total, JSON.stringify(Object.fromEntries(counts)));
  const ok = serverInfo !== null && channels.size > 0 && total > 0;
  console.log(ok ? "RESULT: PASS" : "RESULT: FAIL");
  try { ws.close(); } catch {}
  process.exit(ok ? 0 : 1);
}, ms);
