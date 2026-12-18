/**
 * 串口直通 / DShot(BLHeli 4way) 直通前端纯逻辑单测：hex 编解码、接收显示、状态机 ingest、发送封装。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  passthroughState,
  resetPassthroughState,
  setPassthroughTransport,
  ingestPassthroughFrame,
  onPassthroughFrame,
  bytesToHex,
  hexToBytes,
  textToBytes,
  decodeRxText,
  formatRxHex,
  requestSerialOpen,
  requestSerialSend,
  requestSerialClose,
  requestBlheliOpen,
  requestBlheliRequest,
  requestBlheliClose,
  requestEscSerialList,
  requestEscSerialOpen,
  requestEscSerialClose,
  requestEscSerialRequest,
  requestPx4EscOpen,
  requestPx4EscClose,
  requestPx4EscRequest
} from '../src/studio/passthroughFeed.ts';

test('hex 编解码：容错空格、大小写，拒绝奇数长度与非法字符', () => {
  assert.equal(bytesToHex(new Uint8Array([0x24, 0x47, 0x00, 0xff])), '244700ff');
  assert.deepEqual(hexToBytes('24 47 00 ff'), new Uint8Array([0x24, 0x47, 0x00, 0xff]));
  assert.deepEqual(hexToBytes('0A0b'), new Uint8Array([0x0a, 0x0b]));
  assert.equal(hexToBytes('abc'), null);
  assert.equal(hexToBytes('zz'), null);
  assert.deepEqual(textToBytes('PING', '\r\n'), new TextEncoder().encode('PING\r\n'));
});

test('接收显示：文本模式替换控制字符，HEX 模式按 16 字节一行带偏移与 ASCII', () => {
  const bytes = Array.from(new TextEncoder().encode('$GNGGA,1\r\n\u0007'));
  const text = decodeRxText(bytes);
  assert.ok(text.startsWith('$GNGGA,1'));
  assert.ok(text.includes('·'), 'BEL 控制字符被替换');
  const hex = formatRxHex([0x24, 0x47, 0x0d, 0x0a]);
  assert.equal(hex, '000000  24 47 0d 0a                                      |$G..|');
});

test('串口直通状态流：open 清空缓冲、rx 累积并封顶、accepted/denied 更新提示与错误', () => {
  resetPassthroughState();
  passthroughState.rx = [1, 2, 3];
  ingestPassthroughFrame({
    type: 'passthrough.state',
    open: false,
    device: 0,
    baud: 0,
    timeoutMs: 0,
    exclusive: true,
    txBytes: 0,
    rxBytes: 0,
    rxFrames: 0
  });
  assert.equal(passthroughState.rx.length, 3, '从关到关不清缓冲');
  ingestPassthroughFrame({
    type: 'passthrough.state',
    open: true,
    device: 100,
    baud: 115200,
    timeoutMs: 20,
    exclusive: false,
    txBytes: 0,
    rxBytes: 0,
    rxFrames: 0
  });
  assert.equal(passthroughState.serial.open, true);
  assert.equal(passthroughState.serial.device, 100);
  assert.equal(passthroughState.serial.exclusive, false);
  assert.equal(passthroughState.rx.length, 0, '新会话清空接收缓冲');
  ingestPassthroughFrame({ type: 'passthrough.rx', hex: '50494e47', txBytes: 4, rxBytes: 4, rxFrames: 1 });
  ingestPassthroughFrame({ type: 'passthrough.rx', hex: '0d0a', txBytes: 4, rxBytes: 6, rxFrames: 2 });
  assert.deepEqual(passthroughState.rx, [0x50, 0x49, 0x4e, 0x47, 0x0d, 0x0a]);
  assert.equal(passthroughState.serial.rxBytes, 6);
  assert.equal(passthroughState.serial.rxFrames, 2);
  ingestPassthroughFrame({ type: 'passthrough.accepted', bytes: 6, chunks: 1 });
  assert.ok(passthroughState.serialNotice.includes('6 字节'));
  ingestPassthroughFrame({ type: 'passthrough.denied', code: 'not_open', message: '未打开串口直通' });
  assert.equal(passthroughState.serialError, '未打开串口直通');
  ingestPassthroughFrame({ type: 'passthrough.error', code: 'bad_request', message: 'hex 长度必须是偶数' });
  assert.equal(passthroughState.serialError, 'hex 长度必须是偶数');
  assert.equal(passthroughState.blheliError, 'hex 长度必须是偶数');
});

test('BLHeli 状态流：接口查询结果解析、错误 ACK、错误帧与监听器通知', () => {
  resetPassthroughState();
  const seen = [];
  const off = onPassthroughFrame((f) => seen.push(f.type));
  ingestPassthroughFrame({ type: 'blheli.state', open: true, pending: null });
  assert.equal(passthroughState.blheli.open, true);
  passthroughState.blheliBusyId = 1;
  ingestPassthroughFrame({
    type: 'blheli.reply',
    id: 1,
    cmd: 0x31,
    address: 0,
    payloadHex: '6b',
    ack: 0,
    ackText: 'OK',
    ok: true
  });
  assert.equal(passthroughState.blheliInfo.protocolVersion, 107);
  assert.equal(passthroughState.blheliBusyId, null);
  ingestPassthroughFrame({
    type: 'blheli.reply',
    id: 2,
    cmd: 0x32,
    address: 0,
    payloadHex: '0441524455',
    ack: 0,
    ackText: 'OK',
    ok: true
  });
  assert.equal(passthroughState.blheliInfo.interfaceName, 'ARDU');
  ingestPassthroughFrame({
    type: 'blheli.reply',
    id: 3,
    cmd: 0x33,
    address: 0,
    payloadHex: '1405',
    ack: 0,
    ackText: 'OK',
    ok: true
  });
  assert.equal(passthroughState.blheliInfo.firmware, '20.05');
  ingestPassthroughFrame({
    type: 'blheli.reply',
    id: 4,
    cmd: 0x37,
    address: 0,
    payloadHex: '02',
    ack: 0x0f,
    ackText: '一般错误',
    ok: false
  });
  assert.ok(passthroughState.blheliError.includes('一般错误'));
  assert.equal(passthroughState.lastReply?.ok, false);
  ingestPassthroughFrame({ type: 'blheli.error', id: 9, code: 'timeout', message: '等待回复超时（800 ms）' });
  assert.equal(passthroughState.blheliError, '等待回复超时（800 ms）');
  ingestPassthroughFrame({ type: 'blheli.state', open: false, pending: null, reason: 'idle_timeout' });
  assert.equal(passthroughState.blheli.open, false);
  assert.ok(passthroughState.blheliError.includes('空闲超时'));
  off();
  const before = seen.length;
  ingestPassthroughFrame({ type: 'blheli.get' });
  assert.equal(seen.length, before, '取消监听后不再通知');
  assert.ok(seen.includes('blheli.reply'));
});

test('发送封装：生成正确的 WS JSON，请求 id 记录 busyId 并在回复后清除', () => {
  resetPassthroughState();
  const sent = [];
  setPassthroughTransport((text) => {
    sent.push(JSON.parse(text));
    return true;
  });
  assert.equal(requestSerialOpen(100, 115200, 20, false), true);
  assert.deepEqual(sent.pop(), {
    type: 'passthrough.open',
    device: 100,
    baud: 115200,
    timeoutMs: 20,
    exclusive: false
  });
  assert.equal(requestSerialSend(new Uint8Array([0x50, 0x49])), true);
  assert.deepEqual(sent.pop(), { type: 'passthrough.send', hex: '5049' });
  assert.equal(passthroughState.txLog.length, 1);
  assert.equal(requestSerialSend(new Uint8Array()), false, '空数据本地拒绝');
  assert.equal(requestSerialClose(), true);
  assert.deepEqual(sent.pop(), { type: 'passthrough.close' });
  assert.equal(requestBlheliOpen(), true);
  assert.deepEqual(sent.pop(), { type: 'blheli.open' });
  assert.equal(requestBlheliRequest(42, 0x37, 0, '01', 1000), true);
  assert.deepEqual(sent.pop(), {
    type: 'blheli.request',
    id: 42,
    cmd: 0x37,
    address: 0,
    payloadHex: '01',
    timeoutMs: 1000
  });
  assert.equal(passthroughState.blheliBusyId, 42);
  ingestPassthroughFrame({
    type: 'blheli.reply',
    id: 42,
    cmd: 0x37,
    address: 0,
    payloadHex: 'e8b11122',
    ack: 0,
    ackText: 'OK',
    ok: true
  });
  assert.equal(passthroughState.blheliBusyId, null);
  assert.equal(requestBlheliClose(), true);
  assert.deepEqual(sent.pop(), { type: 'blheli.close' });
  setPassthroughTransport(null);
  assert.equal(requestSerialClose(), false, '无传输时返回 false');
});

test('独立串口 4way 状态流：端口列表、打开/关闭、回复与错误按 source 分流', () => {
  resetPassthroughState();
  ingestPassthroughFrame({
    type: 'escserial.ports',
    ports: [
      { name: 'COM7', desc: 'USB 串行设备', kind: 'usb' },
      { name: 'COM9', desc: '', kind: 'bluetooth' }
    ]
  });
  assert.deepEqual(passthroughState.escSerialPorts, [
    { name: 'COM7', desc: 'USB 串行设备', kind: 'usb' },
    { name: 'COM9', desc: '', kind: 'bluetooth' }
  ]);
  ingestPassthroughFrame({
    type: 'blheli.serial.state',
    open: true,
    port: 'COM7',
    baud: 115200,
    pending: { id: 5, cmd: 0x37, address: 0 },
    error: ''
  });
  assert.equal(passthroughState.escSerial.open, true);
  assert.equal(passthroughState.escSerial.port, 'COM7');
  assert.equal(passthroughState.escSerial.baud, 115200);
  assert.equal(passthroughState.blheli.open, false, '不影响链路直通状态');

  // 独立串口的回复不影响链路直通的 busyId / 错误
  passthroughState.blheliBusyId = 99;
  ingestPassthroughFrame({
    type: 'blheli.reply',
    source: 'serial',
    id: 5,
    cmd: 0x37,
    address: 0,
    payloadHex: 'b1e81101',
    ack: 0,
    ackText: 'OK',
    ok: true
  });
  assert.equal(passthroughState.lastReply?.source, 'serial');
  assert.equal(passthroughState.blheliBusyId, 99);
  assert.equal(passthroughState.escSerial.busyId, null);
  // 接口信息（0x31/0x33）由任意来源共用
  ingestPassthroughFrame({
    type: 'blheli.reply',
    source: 'serial',
    id: 6,
    cmd: 0x33,
    address: 0,
    payloadHex: 'f006',
    ack: 0,
    ackText: 'OK',
    ok: true
  });
  assert.equal(passthroughState.blheliInfo.firmware, '240.06');
  // 错误帧按 source 落到独立串口
  ingestPassthroughFrame({
    type: 'blheli.reply',
    source: 'serial',
    id: 7,
    cmd: 0x37,
    address: 0,
    payloadHex: '',
    ack: 0x0f,
    ackText: '一般错误',
    ok: false
  });
  assert.ok(passthroughState.escSerial.error.includes('一般错误'));
  assert.equal(passthroughState.blheliError, '', '链路直通的错误提示不被独立串口污染');
  ingestPassthroughFrame({
    type: 'blheli.error',
    source: 'serial',
    id: 8,
    code: 'timeout',
    message: '等待电调回复超时（1000 ms）'
  });
  assert.equal(passthroughState.escSerial.error, '等待电调回复超时（1000 ms）');
  assert.equal(passthroughState.blheliError, '');
  // 服务端超时后状态帧携带同样的 error（与先到的 blheli.error 一致），提示保留
  ingestPassthroughFrame({
    type: 'blheli.serial.state',
    open: true,
    port: 'COM7',
    baud: 115200,
    pending: null,
    error: '等待电调回复超时（1000 ms）'
  });
  assert.equal(passthroughState.escSerial.error, '等待电调回复超时（1000 ms）');
  // 服务端清空 error（下一条请求开始 / 收到回复 / 关闭）后，空字符串同步清除滞留提示
  ingestPassthroughFrame({
    type: 'blheli.serial.state',
    open: true,
    port: 'COM7',
    baud: 115200,
    pending: { id: 9, cmd: 0x31, address: 0 },
    error: ''
  });
  assert.equal(passthroughState.escSerial.error, '', '服务端空 error 同步清除超时提示');
  ingestPassthroughFrame({
    type: 'blheli.serial.state',
    open: true,
    port: 'COM7',
    baud: 115200,
    pending: null,
    error: '读串口失败'
  });
  assert.equal(passthroughState.escSerial.error, '读串口失败');
  ingestPassthroughFrame({
    type: 'blheli.serial.state',
    open: false,
    port: 'COM7',
    baud: 115200,
    pending: null,
    error: ''
  });
  assert.equal(passthroughState.escSerial.open, false);
  assert.equal(passthroughState.escSerial.pending, null);
});

test('PX4 链路电调状态流：通道状态、启动等待、回复与错误按 source:"px4" 分流', () => {
  resetPassthroughState();
  ingestPassthroughFrame({
    type: 'blheli.px4.state',
    source: 'px4',
    open: true,
    channel: 2,
    settling: true,
    pending: null
  });
  assert.equal(passthroughState.px4Esc.open, true);
  assert.equal(passthroughState.px4Esc.channel, 2);
  assert.equal(passthroughState.px4Esc.settling, true, '打开后先进入约 2 s 的 PX4 启动等待');
  assert.equal(passthroughState.blheli.open, false);
  ingestPassthroughFrame({
    type: 'blheli.reply',
    source: 'px4',
    id: 11,
    cmd: 0x37,
    address: 0,
    payloadHex: 'b1e81101',
    ack: 0,
    ackText: 'OK',
    ok: true
  });
  assert.equal(passthroughState.lastReply?.source, 'px4');
  assert.equal(passthroughState.blheliError, '');
  ingestPassthroughFrame({ type: 'blheli.error', source: 'px4', id: 12, code: 'timeout', message: '等待电调回复超时' });
  assert.equal(passthroughState.px4Esc.error, '等待电调回复超时');
  assert.equal(passthroughState.blheliError, '', 'PX4 错误不写入链路直通的错误提示');
  ingestPassthroughFrame({
    type: 'blheli.px4.state',
    source: 'px4',
    open: true,
    channel: 2,
    settling: false,
    pending: null
  });
  assert.equal(passthroughState.px4Esc.settling, false, '服务端在 ready_at 广播 settling:false');
  assert.equal(passthroughState.px4Esc.error, '等待电调回复超时', '普通状态刷新不清错误提示');
  ingestPassthroughFrame({
    type: 'blheli.px4.state',
    source: 'px4',
    open: false,
    channel: 2,
    pending: null,
    reason: 'closed'
  });
  assert.equal(passthroughState.px4Esc.open, false);
  assert.equal(passthroughState.px4Esc.settling, false, '关闭后不残留启动等待状态');
  // 重新打开时清空错误
  ingestPassthroughFrame({ type: 'blheli.px4.state', source: 'px4', open: true, channel: 0, pending: null });
  assert.equal(passthroughState.px4Esc.error, '');
  assert.equal(passthroughState.px4Esc.channel, 0);
});

test('独立串口 / PX4 请求封装：生成正确的 WS JSON 并记录各自的 busyId', () => {
  resetPassthroughState();
  const sent = [];
  setPassthroughTransport((text) => {
    sent.push(JSON.parse(text));
    return true;
  });
  assert.equal(requestEscSerialList(), true);
  assert.deepEqual(sent.pop(), { type: 'escserial.list' });
  assert.equal(requestEscSerialOpen('COM7', 115200, true), true);
  assert.deepEqual(sent.pop(), { type: 'escserial.open', port: 'COM7', baud: 115200, dtrReset: true });
  assert.equal(requestEscSerialRequest(21, 0x3a, 0x1a00, '', 2500), true);
  assert.deepEqual(sent.pop(), {
    type: 'escserial.request',
    id: 21,
    cmd: 0x3a,
    address: 0x1a00,
    payloadHex: '',
    timeoutMs: 2500
  });
  assert.equal(passthroughState.escSerial.busyId, 21);
  assert.equal(passthroughState.blheliBusyId, null, '独立串口请求不占用链路直通的 busyId');
  ingestPassthroughFrame({
    type: 'blheli.reply',
    source: 'serial',
    id: 21,
    cmd: 0x3a,
    address: 0x1a00,
    payloadHex: '',
    ack: 0x0f,
    ackText: '一般错误',
    ok: false
  });
  assert.equal(passthroughState.escSerial.busyId, null);
  assert.equal(requestEscSerialClose(), true);
  assert.deepEqual(sent.pop(), { type: 'escserial.close' });

  assert.equal(requestPx4EscOpen(3), true);
  assert.deepEqual(sent.pop(), { type: 'blheli.px4.open', channel: 3 });
  assert.equal(requestPx4EscRequest(22, 0x37, 0, '03', 4000), true);
  assert.deepEqual(sent.pop(), {
    type: 'blheli.px4.request',
    id: 22,
    cmd: 0x37,
    address: 0,
    payloadHex: '03',
    timeoutMs: 4000
  });
  assert.equal(passthroughState.px4Esc.busyId, 22);
  ingestPassthroughFrame({
    type: 'blheli.error',
    source: 'px4',
    id: 22,
    code: 'timeout',
    message: '等待电调回复超时（4000 ms，cmd=0x37）'
  });
  assert.equal(passthroughState.px4Esc.busyId, null);
  assert.equal(requestPx4EscClose(), true);
  assert.deepEqual(sent.pop(), { type: 'blheli.px4.close' });
  setPassthroughTransport(null);
  assert.equal(requestEscSerialOpen('COM7', 115200, false), false, '无传输时返回 false');
  assert.equal(requestPx4EscOpen(0), false, '无传输时返回 false');
});
