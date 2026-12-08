// 假飞控：只实现"机载日志下载"那几条 MAVLink 消息，用来验下载链路。
//
// 用法：
//   node scripts/fake-log-vehicle.mjs [port] [ulg 文件] [bin 文件]
//
// 然后另开一个 gcsd 连上来：
//   gcsd --source tcp:127.0.0.1:5770 --listen 127.0.0.1:8099 --log-dir data/logs
//
// 为什么需要它：LOG_REQUEST_LIST / LOG_REQUEST_DATA 这条协议在真机上验一次要
// 一架飞机 + 一张 SD 卡；而它能被验证的东西（偏移连续、重传去重、分片累加、
// 落盘扩展名看魔数）全是纯字节逻辑。这个假飞控把这些字节喂得**可重复**。
//
// 它只实现：
//   HEARTBEAT(0)            1 Hz 心跳（gcsd 靠它拿 sysid + 认为链路活着）
//   LOG_ENTRY(118)          按 LOG_REQUEST_LIST(117) 回两条日志
//   LOG_DATA(120)           按 LOG_REQUEST_DATA(119) 回 90 字节一片
//   LOG_REQUEST_END(122)    收到就停下（取消/超时收尾）
// 其余消息一律忽略（包括 gcsd 的 COMMAND_LONG 流率设置）。

import { readFileSync } from 'node:fs';
import net from 'node:net';

const port = Number(process.argv[2] || 5770);
const ulgPath = process.argv[3] || 'data/logs/sample.ulg';
// 默认用真 DataFlash 样本的开头：它有 0xA3 0x95 记录头，
// 这样"落盘扩展名看魔数"和"打开产物"两条都能验到（随机字节只能验前者）。
const binPath = process.argv[4] || 'data/logs/sample.bin';

// 两份"机上日志"：id 0 是 ULog（魔数能被落盘端识别），id 1 是 DataFlash 样式
const LOGS = [
  { id: 0, name: 'ulg', bytes: readFileSync(ulgPath).subarray(0, 9000), time_utc: 1_796_724_662 },
  { id: 1, name: 'bin', bytes: readFileSync(binPath).subarray(0, 512), time_utc: 0 }
];

const CRC_EXTRA = { 0: 50, 117: 128, 118: 56, 119: 116, 120: 134, 122: 203 };

/** MAVLink 的 X.25 CRC（含 crc_extra 字节） */
function crc16(buf, extra) {
  let crc = 0xffff;
  const step = (b) => {
    let tmp = (b ^ (crc & 0xff)) & 0xff;
    tmp = (tmp ^ (tmp << 4)) & 0xff;
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
  };
  for (const b of buf) step(b);
  step(extra);
  return crc;
}

let seq = 0;

/** 组一帧 MAVLink v2（本脚本只需要 v2；gcsd 也按 v2 发） */
function frame(msgid, payload) {
  const len = payload.length;
  const hdr = Buffer.from([len, 0, 0, seq & 0xff, 1, 1, msgid & 0xff, (msgid >> 8) & 0xff, 0]);
  seq++;
  const body = Buffer.concat([hdr, Buffer.from(payload)]);
  // CRC 覆盖：len..payload（不含起始字节 0xFD）
  const crc = crc16(body, CRC_EXTRA[msgid]);
  return Buffer.concat([Buffer.from([0xfd]), body, Buffer.from([crc & 0xff, (crc >> 8) & 0xff])]);
}

function heartbeat() {
  const p = Buffer.alloc(9);
  p.writeUInt32LE(0, 0); // custom_mode
  p.writeUInt8(2, 4); // type = MAV_TYPE_QUADROTOR
  p.writeUInt8(3, 5); // autopilot = MAV_AUTOPILOT_ARDUPILOTMEGA
  p.writeUInt8(0, 6); // base_mode
  p.writeUInt8(3, 7); // system_status = STANDBY
  p.writeUInt8(3, 8); // mavlink_version
  return frame(0, p);
}

function logEntry(e, numLogs, lastNum) {
  const p = Buffer.alloc(14);
  p.writeUInt32LE(e.time_utc >>> 0, 0);
  p.writeUInt32LE(e.bytes.length >>> 0, 4);
  p.writeUInt16LE(e.id, 8);
  p.writeUInt16LE(numLogs, 10);
  p.writeUInt16LE(lastNum, 12);
  return frame(118, p);
}

function logData(id, ofs, count, chunk) {
  const p = Buffer.alloc(4 + 2 + 1 + 90);
  p.writeUInt32LE(ofs >>> 0, 0);
  p.writeUInt16LE(id, 4);
  p.writeUInt8(count, 6);
  chunk.copy(p, 7);
  return frame(120, p);
}

net
  .createServer((sock) => {
    console.log('gcsd 已连接');
    const hb = setInterval(() => sock.write(heartbeat()), 1000);
    sock.write(heartbeat());

    let acc = Buffer.alloc(0);
    sock.on('data', (d) => {
      acc = Buffer.concat([acc, d]);
      // 逐帧切（v2 与 v1 都认；gcsd 发的是 v2）
      for (;;) {
        if (acc.length < 8) break;
        const stx = acc[0];
        let total;
        let msgid;
        let payload;
        if (stx === 0xfd) {
          const len = acc[1];
          const signed = (acc[2] & 0x01) !== 0;
          total = 1 + 9 + len + 2 + (signed ? 13 : 0);
          if (acc.length < total) break;
          msgid = acc[7] | (acc[8] << 8) | (acc[9] << 16);
          payload = acc.subarray(10, 10 + len);
        } else if (stx === 0xfe) {
          const len = acc[1];
          total = 1 + 5 + len + 2;
          if (acc.length < total) break;
          msgid = acc[5];
          payload = acc.subarray(6, 6 + len);
        } else {
          acc = acc.subarray(1);
          continue;
        }
        acc = acc.subarray(total);
        onMessage(msgid, payload, sock);
      }
    });

    sock.on('close', () => {
      clearInterval(hb);
      console.log('连接关闭');
    });
    sock.on('error', () => clearInterval(hb));
  })
  .listen(port, '127.0.0.1', () => console.log('假飞控在 tcp:127.0.0.1:' + port + '（两份日志：' +
    LOGS.map((l) => '#' + l.id + ' ' + l.bytes.length + 'B').join('，') + '）'));

function onMessage(msgid, payload, sock) {
  if (msgid === 117) {
    // LOG_REQUEST_LIST：把所有 LOG_ENTRY 一次发完（真飞控也是这么回的）
    const last = LOGS.length - 1;
    for (const e of LOGS) sock.write(logEntry(e, LOGS.length, last));
    return;
  }
  if (msgid === 119) {
    const ofs = payload.readUInt32LE(0);
    const count = payload.readUInt32LE(4);
    const id = payload.readUInt16LE(8);
    const e = LOGS.find((x) => x.id === id);
    if (e === undefined) return;
    const n = Math.min(count, 90, Math.max(0, e.bytes.length - ofs));
    const chunk = e.bytes.subarray(ofs, ofs + n);
    sock.write(logData(id, ofs, n, chunk));
    return;
  }
  if (msgid === 122) {
    console.log('收到 LOG_REQUEST_END');
  }
}
