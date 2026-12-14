#!/usr/bin/env node
// scripts/video-test-rtsp.mjs —— 极简 RTSP-over-TCP 测试发布器（仅用于端到端验证 proto/video.md 的拉流后端）。
//
// 零依赖：把一个 H.264 Annex-B 文件拆成 NAL / 访问单元，按 RFC 6184 打成 RTP（单 NAL + FU-A），
// 经 RTSP interleaved TCP（channel 0）循环发送。支持 OPTIONS / DESCRIBE / SETUP / PLAY /
// GET_PARAMETER / TEARDOWN，可选 Basic 认证（--user / --pass）。
//
// 用法：
//   node scripts/video-test-rtsp.mjs --h264 G:/RGCS/.tmp/video-test/test.h264 --port 8554 [--path /live] [--fps 15] [--user u --pass p]
// 然后向 gcsd 发 video.configure：rtsp://[u:p@]127.0.0.1:8554/live

import fs from 'node:fs';
import net from 'node:net';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const H264_FILE = String(arg('h264', 'G:/RGCS/.tmp/video-test/test.h264'));
const PORT = Number(arg('port', 8554));
const HOST = String(arg('host', '127.0.0.1'));
const STREAM_PATH = String(arg('path', '/live'));
const FPS = Math.max(1, Number(arg('fps', 15)));
const USER = arg('user', null);
const PASS = arg('pass', null);
const MTU = Math.max(200, Number(arg('mtu', 1200)));
const VERBOSE = !!arg('verbose', false);

// ---- Annex-B → NAL 列表 ----
function splitAnnexB(buf) {
  const nals = [];
  let i = 0;
  let start = -1;
  const starts = [];
  while (i + 2 < buf.length) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) {
        starts.push({ pos: i, len: 3 });
        i += 3;
        continue;
      }
      if (i + 3 < buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) {
        starts.push({ pos: i, len: 4 });
        i += 4;
        continue;
      }
    }
    i++;
  }
  for (let k = 0; k < starts.length; k++) {
    start = starts[k].pos + starts[k].len;
    const end = k + 1 < starts.length ? starts[k + 1].pos : buf.length;
    // 去掉尾部零填充（Annex-B 允许 trailing_zero_8bits）
    let e = end;
    while (e > start && buf[e - 1] === 0) e--;
    if (e > start) nals.push(buf.subarray(start, e));
  }
  return nals;
}

// ---- NAL → 访问单元 ----
// 规则：遇到 VCL NAL（1..5）时，如果当前 AU 已经含 VCL，就先收尾；非 VCL（SPS/PPS/SEI/AUD…）挂到下一个 VCL 上。
function buildAccessUnits(nals) {
  const units = [];
  let cur = [];
  let hasVcl = false;
  const flush = () => {
    if (cur.length) units.push(cur);
    cur = [];
    hasVcl = false;
  };
  for (const nal of nals) {
    const type = nal[0] & 0x1f;
    const isVcl = type >= 1 && type <= 5;
    if (isVcl && hasVcl) flush();
    cur.push(nal);
    if (isVcl) hasVcl = true;
  }
  flush();
  return units.map((nalus) => ({
    nalus,
    keyframe: nalus.some((n) => (n[0] & 0x1f) === 5),
  }));
}

const raw = fs.readFileSync(H264_FILE);
const nals = splitAnnexB(raw);
const units = buildAccessUnits(nals).filter((u) => u.nalus.some((n) => { const t = n[0] & 0x1f; return t >= 1 && t <= 5; }));
const typeCount = {};
for (const n of nals) { const t = n[0] & 0x1f; typeCount[t] = (typeCount[t] || 0) + 1; }
if (!units.length) {
  console.error('H.264 文件里没有找到 VCL NAL:', H264_FILE);
  process.exit(1);
}
console.log(`[rtsp-test] ${H264_FILE}: ${raw.length} bytes, ${nals.length} NALs, ${units.length} AUs, types=${JSON.stringify(typeCount)}, keyframes=${units.filter((u) => u.keyframe).length}`);

// ---- RTP 打包 ----
const PT = 96;
const SSRC = 0x12345678;
let seq = (Math.random() * 65535) | 0;
let rtpTs = (Math.random() * 0x7fffffff) | 0;
const TS_STEP = Math.round(90000 / FPS);
const SESSION_ID = String((Math.random() * 1e9) | 0).padStart(9, '0');
const SERVER_IP = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;

function rtpHeader(marker, ts) {
  const h = Buffer.alloc(12);
  h[0] = 0x80; // V=2, P=0, X=0, CC=0
  h[1] = (marker ? 0x80 : 0) | PT;
  h.writeUInt16BE(seq & 0xffff, 2);
  seq = (seq + 1) & 0xffff;
  h.writeUInt32BE(ts >>> 0, 4);
  h.writeUInt32BE(SSRC >>> 0, 8);
  return h;
}

// 返回一组 RTP 包；最后一个带 marker。
function packetizeAu(au, ts) {
  const packets = [];
  // SPS(7)/PPS(8)/SEI(6)/AUD(9) 等非 VCL NAL 以小包原样发送（单 NAL 包）；
  // VCL NAL（1..5）超过 MTU 时用 FU-A 分片。
  for (const nal of au.nalus) {
    const type = nal[0] & 0x1f;
    const isVcl = type >= 1 && type <= 5;
    if (!isVcl || nal.length <= MTU) {
      packets.push(Buffer.concat([rtpHeader(false, ts), nal]));
      continue;
    }
    const indicator = (nal[0] & 0xe0) | 28;
    const body = nal.subarray(1);
    const fragSize = MTU - 2;
    for (let off = 0; off < body.length; off += fragSize) {
      const chunk = body.subarray(off, Math.min(off + fragSize, body.length));
      let fu = type;
      if (off === 0) fu |= 0x80;
      if (off + chunk.length >= body.length) fu |= 0x40;
      packets.push(Buffer.concat([rtpHeader(false, ts), Buffer.from([indicator, fu]), chunk]));
    }
  }
  if (packets.length) packets[packets.length - 1][1] |= 0x80; // marker：AU 的最后一个 RTP 包
  return packets;
}

function interleaved(channel, payload) {
  const h = Buffer.alloc(4);
  h[0] = 0x24;
  h[1] = channel;
  h.writeUInt16BE(payload.length, 2);
  return Buffer.concat([h, payload]);
}

// ---- RTSP 服务 ----
function authOk(req) {
  if (USER === null && PASS === null) return true;
  const h = req.headers.authorization || '';
  const m = /^Basic\s+(.+)$/i.exec(h);
  if (!m) return false;
  const got = Buffer.from(m[1], 'base64').toString('utf8');
  return got === `${USER ?? ''}:${PASS ?? ''}`;
}

function response(cseq, status, headers, body = Buffer.alloc(0)) {
  let text = `RTSP/1.0 ${status}\r\nCSeq: ${cseq}\r\nServer: rgcs-video-test-rtsp\r\n`;
  for (const [k, v] of Object.entries(headers || {})) text += `${k}: ${v}\r\n`;
  if (body.length) text += `Content-Length: ${body.length}\r\n`;
  return Buffer.concat([Buffer.from(text + '\r\n', 'latin1'), body]);
}

const server = net.createServer((socket) => {
  socket.setNoDelay(true);
  let buf = Buffer.alloc(0);
  let playing = null;
  let auIndex = 0;
  let dropped = 0;
  const peer = `${socket.remoteAddress}:${socket.remotePort}`;
  if (VERBOSE) console.log('[rtsp-test] connection', peer);

  const stop = () => {
    if (playing) {
      clearInterval(playing);
      playing = null;
    }
  };

  const startPlaying = () => {
    stop();
    let next = Date.now();
    playing = setInterval(() => {
      if (socket.destroyed) return stop();
      // 发送端积压太多就丢掉这一帧（实时流的正常行为）
      if (socket.writableLength > 4 * 1024 * 1024) { dropped++; return; }
      const au = units[auIndex % units.length];
      auIndex++;
      const ts = rtpTs;
      rtpTs = (rtpTs + TS_STEP) >>> 0;
      const packets = packetizeAu(au, ts);
      for (const p of packets) socket.write(interleaved(0, p));
      next += 1000 / FPS;
      if (next < Date.now() - 1000) next = Date.now();
    }, Math.round(1000 / FPS));
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) break;
      const head = buf.subarray(0, end).toString('utf8');
      buf = buf.subarray(end + 4);
      const lines = head.split('\r\n');
      const [method, uri] = lines[0].split(' ');
      const headers = {};
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      const cseq = headers.cseq || '0';
      let bodyLen = Number(headers['content-length'] || 0);
      if (bodyLen > 0) {
        // 测试发布器不消费客户端 body（PLAY 等均无 body）
      }
      if (VERBOSE) console.log('[rtsp-test]', method, uri, 'CSeq', cseq);
      if (!authOk({ headers })) {
        socket.write(response(cseq, '401 Unauthorized', { 'WWW-Authenticate': 'Basic realm="rgcs-video-test"' }));
        continue;
      }
      const base = `rtsp://${SERVER_IP}:${PORT}${STREAM_PATH}/`;
      switch (method) {
        case 'OPTIONS':
          socket.write(response(cseq, '200 OK', { Public: 'OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER' }));
          break;
        case 'DESCRIBE': {
          const sdp = [
            'v=0',
            `o=- ${SESSION_ID} 1 IN IP4 ${SERVER_IP}`,
            's=rgcs video test stream',
            'c=IN IP4 0.0.0.0',
            't=0 0',
            'a=control:*',
            'm=video 0 RTP/AVP 96',
            'a=rtpmap:96 H264/90000',
            'a=fmtp:96 packetization-mode=1;profile-level-id=42E01F',
            'a=control:trackID=0',
            '',
          ].join('\r\n');
          const body = Buffer.from(sdp, 'utf8');
          socket.write(response(cseq, '200 OK', { 'Content-Type': 'application/sdp', 'Content-Base': base }, body));
          break;
        }
        case 'SETUP':
          socket.write(response(cseq, '200 OK', { Session: `${SESSION_ID};timeout=60`, Transport: 'RTP/AVP/TCP;unicast;interleaved=0-1;ssrc=' + SSRC.toString(16).toUpperCase() }));
          break;
        case 'PLAY':
          socket.write(response(cseq, '200 OK', { Session: SESSION_ID, Range: 'npt=0.000-' }));
          startPlaying();
          console.log(`[rtsp-test] PLAY ${peer} → 开始循环推送（${units.length} AU/循环, ${FPS} fps, RTP 端口复用 TCP）`);
          break;
        case 'GET_PARAMETER':
        case 'SET_PARAMETER':
          socket.write(response(cseq, '200 OK', { Session: SESSION_ID }));
          break;
        case 'TEARDOWN':
          stop();
          socket.write(response(cseq, '200 OK', { Session: SESSION_ID }));
          console.log(`[rtsp-test] TEARDOWN ${peer}（累计丢弃积压帧 ${dropped}）`);
          socket.end();
          break;
        default:
          socket.write(response(cseq, '501 Not Implemented', {}));
      }
    }
  });
  socket.on('close', () => { stop(); if (VERBOSE) console.log('[rtsp-test] closed', peer); });
  socket.on('error', (e) => { stop(); if (VERBOSE) console.log('[rtsp-test] socket error', e.message); });
});

server.listen(PORT, HOST, () => {
  console.log(`[rtsp-test] 监听 rtsp://${HOST}:${PORT}${STREAM_PATH}  （认证：${USER === null && PASS === null ? '无' : 'Basic ' + (USER ?? '') + ':***'})`);
  console.log('[rtsp-test] Ctrl+C 退出');
});
process.on('SIGINT', () => { server.close(); process.exit(0); });
