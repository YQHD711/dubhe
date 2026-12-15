/**
 * logFeed QGC Logs 只读接入（log.qgc.list / log.qgc.open）前端状态机单测。
 *
 * logFeed 是模块级单例，所以本文件内的用例按注册顺序串行执行；每个用例
 * 都显式装好/拆掉 transport，不依赖上一个用例留下的传输状态。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseControlFrame } from '../src/lib/decode.ts';
import {
  ingestLogFrame,
  logState,
  openQgcLog,
  requestParams,
  requestQgcList,
  setLogTransport
} from '../src/studio/logFeed.ts';

/** 装一个假链路：记录发出去的 JSON。 */
function wire(reply = true) {
  const sent = [];
  setLogTransport((text) => {
    sent.push(JSON.parse(text));
    return reply;
  });
  return sent;
}

/** 编成 JSON 再走真正的 parseControlFrame，模拟服务端来的控制帧。 */
function frame(obj) {
  const f = parseControlFrame(JSON.stringify(obj));
  assert.ok(f !== null);
  return f;
}

const entry = (name, size = 100, mtime = 1700000000000) => ({ name, size, mtime });

function listFrame(obj = {}) {
  return frame({
    type: 'log.qgc.list',
    available: true,
    directory: 'C:\\Users\\test\\Documents\\QGroundControl\\Logs',
    entries: [],
    ...obj
  });
}

test('初始状态：logState.qgc 字段齐全且不加载', () => {
  assert.deepEqual(logState.qgc, {
    loading: false,
    loaded: false,
    available: false,
    directory: '',
    entries: [],
    error: ''
  });
});

test('requestQgcList：无 transport 不抛异常、写 error 返回 false；连上后补发一次', () => {
  setLogTransport(null);
  logState.qgc = {
    loading: false,
    loaded: false,
    available: false,
    directory: '',
    entries: [],
    error: ''
  };
  logState.error = '';
  assert.equal(requestQgcList(), false);
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.error, '没有可用的连接');
  assert.match(logState.error, /没有可用的连接/);
  assert.equal(logState.qgc.loaded, false, '未收到列表响应，loaded 仍为 false');

  // 链路就绪：待发的列表请求自动补一次。
  const sent = wire(true);
  assert.deepEqual(sent.at(-1), { type: 'log.qgc.list' });
  assert.equal(logState.qgc.loading, true);
  assert.equal(logState.qgc.error, '', '补发时清掉无连接提示');
});

test('log.qgc.list：.ulg 与 .bin 一并填充 available/directory/entries，清 loading/error，返回 true', () => {
  wire(true);
  logState.qgc.error = '旧错误';
  assert.equal(requestQgcList(), true);
  assert.equal(logState.qgc.loading, true);
  assert.equal(logState.qgc.error, '');
  const f = listFrame({
    directory: 'G:\\QGC\\Logs',
    entries: [
      entry('2026-05-27 18-30-14.bin', 3887104, 1700000003000),
      entry('new.ulg', 2048, 1700000002000),
      entry('old.ulg', 1024, 1700000001000)
    ]
  });
  assert.equal(f.type, 'log.qgc.list');
  assert.equal(ingestLogFrame(f), true);
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.loaded, true);
  assert.equal(logState.qgc.available, true);
  assert.equal(logState.qgc.directory, 'G:\\QGC\\Logs');
  assert.deepEqual(logState.qgc.entries, [
    { name: '2026-05-27 18-30-14.bin', size: 3887104, mtime: 1700000003000 },
    { name: 'new.ulg', size: 2048, mtime: 1700000002000 },
    { name: 'old.ulg', size: 1024, mtime: 1700000001000 }
  ]);
  assert.equal(logState.qgc.entries[0].kind, undefined, 'entries 不带 kind；格式由 log.opened 判定');
  assert.equal(logState.qgc.error, '');
  assert.equal(logState.error, '');
});

test('log.qgc.list：目录不存在映射为 available:false + 空列表（不是错误）', () => {
  wire(true);
  requestQgcList();
  const f = listFrame({ available: false, directory: 'C:\\missing', entries: [] });
  assert.equal(ingestLogFrame(f), true);
  assert.equal(logState.qgc.available, false);
  assert.equal(logState.qgc.loaded, true);
  assert.equal(logState.qgc.directory, 'C:\\missing');
  assert.deepEqual(logState.qgc.entries, []);
  assert.equal(logState.qgc.error, '');
});

test('log.qgc.list：坏 entries 逐项跳过，缺字段给安全默认值', () => {
  wire(true);
  requestQgcList();
  const f = listFrame({
    available: 'yes',
    directory: 123,
    entries: [
      entry('ok.ulg', 10, 20),
      entry('ap.bin', 30, 40),
      null,
      { name: '', size: 1, mtime: 1 },
      { name: 'noSize.ulg', size: 'bad', mtime: null },
      { name: 'extra.ulg', size: 5, mtime: 6, extra: true }
    ]
  });
  assert.equal(ingestLogFrame(f), true);
  assert.equal(logState.qgc.available, false, 'available 只认严格 true');
  assert.equal(logState.qgc.directory, '', '非字符串 directory 回落空串');
  assert.deepEqual(logState.qgc.entries, [
    { name: 'ok.ulg', size: 10, mtime: 20 },
    { name: 'ap.bin', size: 30, mtime: 40 },
    { name: 'noSize.ulg', size: 0, mtime: 0 },
    { name: 'extra.ulg', size: 5, mtime: 6 }
  ]);
});

test('openQgcLog：同步发帧，log.opened 更新 path/kind 且保留 qgc 列表', () => {
  const sent = wire(true);
  requestQgcList();
  ingestLogFrame(listFrame({ entries: [entry('flight.ulg')] }));
  assert.equal(logState.qgc.entries.length, 1);
  logState.error = '旧错误';
  logState.loading = false;
  logState.analysis = { kind: 'dataflash' };

  assert.equal(openQgcLog('flight.ulg'), true);
  assert.deepEqual(sent.at(-1), { type: 'log.qgc.open', name: 'flight.ulg' });
  assert.equal(logState.qgc.loading, true);
  assert.equal(logState.loading, true);
  assert.equal(logState.error, '');
  assert.equal(logState.analysis, null, '打开新日志先清掉旧分析结果');

  assert.equal(
    ingestLogFrame(
      frame({
        type: 'log.opened',
        path: 'flight.ulg',
        kind: 'ulog',
        autopilot: 'PX4',
        records: 120,
        formats: 10,
        kinds: 4,
        params: 2,
        duration_s: 12.5,
        parse_ms: 3,
        messages: [{ name: 'vehicle_attitude', count: 5, fields: ['q[0]'] }],
        truncated_tail: false,
        source: 'qgc'
      })
    ),
    true
  );
  assert.equal(logState.path, 'flight.ulg');
  assert.equal(logState.kind, 'ulog');
  assert.equal(logState.loading, false);
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.error, '');
  assert.equal(logState.qgc.entries.length, 1, '打开成功后不能清掉 qgc 列表');
  assert.equal(logState.qgc.entries[0].name, 'flight.ulg');
  assert.equal(logState.qgc.loaded, true);
  assert.equal(logState.qgc.available, true);
});

test('openQgcLog .bin：log.opened 按魔数给 kind=dataflash/autopilot=ArduPilot，仍保留 .bin/.ulg 列表', () => {
  const sent = wire(true);
  const apName = '2026-05-27 18-30-14.bin';
  requestQgcList();
  ingestLogFrame(listFrame({ entries: [entry(apName, 3887104, 1700000003000), entry('flight.ulg')] }));
  assert.equal(logState.qgc.entries.length, 2);

  assert.equal(openQgcLog(apName), true);
  assert.deepEqual(sent.at(-1), { type: 'log.qgc.open', name: apName });
  assert.equal(logState.qgc.loading, true);
  assert.equal(logState.loading, true);

  assert.equal(
    ingestLogFrame(
      frame({
        type: 'log.opened',
        path: apName,
        kind: 'dataflash',
        autopilot: 'ArduPilot',
        records: 200312,
        formats: 80,
        kinds: 40,
        params: 1200,
        duration_s: 300.5,
        parse_ms: 25,
        messages: [],
        truncated_tail: false,
        source: 'qgc'
      })
    ),
    true
  );
  assert.equal(logState.path, apName);
  assert.equal(logState.kind, 'dataflash', '真实格式以服务端按魔数解析的 kind 为准');
  assert.equal(logState.autopilot, 'ArduPilot');
  assert.equal(logState.loading, false);
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.error, '');
  assert.deepEqual(
    logState.qgc.entries.map((e) => e.name),
    [apName, 'flight.ulg'],
    '打开 .bin 后 .bin/.ulg 条目都保留'
  );
});

test('log.qgc.list 失败：log.error 写进 qgc.error、停 loading，保留旧 entries 与 loaded', () => {
  wire(true);
  requestQgcList();
  ingestLogFrame(listFrame({ entries: [entry('keep.ulg')] }));
  assert.equal(requestQgcList(), true);
  assert.equal(logState.qgc.loading, true);
  const f = frame({ type: 'log.error', code: 'forbidden', message: '路径越出 QGC 日志目录' });
  assert.equal(ingestLogFrame(f), true);
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.error, 'forbidden：路径越出 QGC 日志目录');
  assert.match(logState.error, /forbidden/);
  assert.equal(logState.qgc.entries.length, 1);
  assert.equal(logState.qgc.entries[0].name, 'keep.ulg');
  assert.equal(logState.qgc.loaded, true);
});

test('openQgcLog 失败（not_found/bad_format）：qgc.error 落原因、停 loading，不抛异常', () => {
  wire(true);
  assert.equal(openQgcLog('missing.ulg'), true);
  assert.equal(logState.loading, true);
  ingestLogFrame(frame({ type: 'log.error', code: 'not_found', message: 'QGC 日志目录里找不到「missing.ulg」' }));
  assert.equal(logState.loading, false);
  assert.equal(logState.qgc.loading, false);
  assert.match(logState.qgc.error, /not_found/);
  assert.match(logState.qgc.error, /找不到/);

  assert.equal(openQgcLog('broken.ulg'), true);
  ingestLogFrame(frame({ type: 'log.error', code: 'bad_format', message: '文件头不是 ULog 魔数' }));
  assert.equal(logState.qgc.loading, false);
  assert.match(logState.qgc.error, /bad_format/);
  assert.match(logState.qgc.error, /ULog/);
});

test('openQgcLog：无 transport / 空文件名不抛异常、返回 false 并写 error', () => {
  setLogTransport(null);
  logState.qgc.error = '';
  assert.equal(openQgcLog('flight.ulg'), false);
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.error, '没有可用的连接');

  const sent = wire(true);
  const before = sent.length;
  assert.equal(openQgcLog(''), false);
  assert.equal(sent.length, before, '空文件名不发帧');
  assert.equal(logState.qgc.error, '缺少日志文件名');
  assert.equal(logState.qgc.loading, false);
});

test('非 QGC 请求的 log.error 不污染 qgc.error', () => {
  wire(true);
  logState.qgc.error = '';
  requestParams();
  ingestLogFrame(frame({ type: 'log.error', code: 'not_found', message: '没有参数记录' }));
  assert.equal(logState.qgc.error, '');
  assert.equal(logState.qgc.loaded, true);
});

test('断线 setLogTransport(null)：停掉 qgc.loading 并写可读原因，保留 entries', () => {
  wire(true);
  requestQgcList();
  ingestLogFrame(listFrame({ entries: [entry('keep.ulg')] }));
  assert.equal(requestQgcList(), true);
  assert.equal(logState.qgc.loading, true);
  setLogTransport(null);
  assert.equal(logState.qgc.loading, false);
  assert.match(logState.qgc.error, /连接已断开/);
  assert.equal(logState.qgc.entries.length, 1, '断线保留已加载的 QGC 列表');
  assert.equal(logState.qgc.loaded, true);

  // 重连后可以正常刷新列表并清掉断线错误。
  wire(true);
  assert.equal(requestQgcList(), true);
  ingestLogFrame(listFrame({ entries: [entry('fresh.ulg')] }));
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.error, '');
  assert.deepEqual(
    logState.qgc.entries.map((e) => e.name),
    ['fresh.ulg']
  );
});
