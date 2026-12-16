/**
 * logFeed QGroundControl/Logs 接入（log.qgc.list / log.qgc.open / log.delete source:"qgc"）
 * 与 kind 嗅探字段（log.files entries kind）前端状态机单测。
 *
 * logFeed 是模块级单例，所以本文件内的用例按注册顺序串行执行；每个用例
 * 都显式装好/拆掉 transport，不依赖上一个用例留下的传输状态。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseControlFrame } from '../src/lib/decode.ts';
import {
  importFile,
  ingestLogFrame,
  logState,
  openQgcLog,
  requestDelete,
  requestParams,
  requestList,
  requestQgcDelete,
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

/** 默认按扩展名给一个 kind（真实值由服务端嗅探；这里只用于断言状态机原样保留）。 */
const entry = (name, size = 100, mtime = 1700000000000, kind = name.endsWith('.bin') ? 'dataflash' : 'ulog') => ({
  name,
  size,
  mtime,
  kind
});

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
    { name: '2026-05-27 18-30-14.bin', size: 3887104, mtime: 1700000003000, kind: 'dataflash' },
    { name: 'new.ulg', size: 2048, mtime: 1700000002000, kind: 'ulog' },
    { name: 'old.ulg', size: 1024, mtime: 1700000001000, kind: 'ulog' }
  ]);
  assert.equal(logState.qgc.entries[0].kind, 'dataflash', 'entries.kind 由服务端按内容魔数嗅探并原样保留');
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
      { name: 'badKind.bin', size: 1, mtime: 2, kind: 123 },
      { name: 'extra.ulg', size: 5, mtime: 6, kind: 'tlog', extra: true }
    ]
  });
  assert.equal(ingestLogFrame(f), true);
  assert.equal(logState.qgc.available, false, 'available 只认严格 true');
  assert.equal(logState.qgc.directory, '', '非字符串 directory 回落空串');
  assert.deepEqual(logState.qgc.entries, [
    { name: 'ok.ulg', size: 10, mtime: 20, kind: 'ulog' },
    { name: 'ap.bin', size: 30, mtime: 40, kind: 'dataflash' },
    { name: 'noSize.ulg', size: 0, mtime: 0, kind: '' },
    { name: 'badKind.bin', size: 1, mtime: 2, kind: '' },
    { name: 'extra.ulg', size: 5, mtime: 6, kind: 'tlog' }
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
  const f = frame({ type: 'log.error', code: 'forbidden', message: '路径越出 PX4 日志目录' });
  assert.equal(ingestLogFrame(f), true);
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.error, 'forbidden：路径越出 PX4 日志目录');
  assert.match(logState.error, /forbidden/);
  assert.equal(logState.qgc.entries.length, 1);
  assert.equal(logState.qgc.entries[0].name, 'keep.ulg');
  assert.equal(logState.qgc.loaded, true);
});

test('openQgcLog 失败（not_found/bad_format）：qgc.error 落原因、停 loading，不抛异常', () => {
  wire(true);
  assert.equal(openQgcLog('missing.ulg'), true);
  assert.equal(logState.loading, true);
  ingestLogFrame(frame({ type: 'log.error', code: 'not_found', message: 'PX4 日志目录里找不到「missing.ulg」' }));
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

test('decode log.files：entries 的 kind 原样保留（缺省空串），logState.files 可用', () => {
  const f = frame({
    type: 'log.files',
    files: [
      { name: 'ap.bin', size: 11, mtime: 100, kind: 'dataflash' },
      { name: 'px4.ulg', size: 22, mtime: 200, kind: 'ulog' },
      { name: 'legacy.tlog', size: 33, mtime: 300 }
    ]
  });
  assert.equal(f.type, 'log.files');
  assert.equal(f.files[0].kind, 'dataflash');
  assert.equal(f.files[1].kind, 'ulog');
  assert.equal(f.files[2].kind, '', '旧帧缺 kind → 空串（logCatalog 会归为 unknown）');
  ingestLogFrame(f);
  assert.deepEqual(
    logState.files.map((x) => [x.name, x.kind]),
    [
      ['ap.bin', 'dataflash'],
      ['px4.ulg', 'ulog'],
      ['legacy.tlog', '']
    ]
  );
});

test('log.qgc.list：kind 原样保留服务端嗅探结果（伪装扩展名/未知/缺省）', () => {
  wire(true);
  requestQgcList();
  ingestLogFrame(
    listFrame({
      entries: [
        entry('ulog-in-bin.bin', 100, 3000, 'ulog'),
        entry('df-in-ulg.ulg', 200, 2000, 'dataflash'),
        entry('unknown.ulg', 300, 1000, 'unknown'),
        { name: 'legacy.ulg', size: 400, mtime: 500 }
      ]
    })
  );
  assert.deepEqual(
    logState.qgc.entries.map((e) => [e.name, e.kind]),
    [
      ['ulog-in-bin.bin', 'ulog'],
      ['df-in-ulg.ulg', 'dataflash'],
      ['unknown.ulg', 'unknown'],
      ['legacy.ulg', '']
    ]
  );
  assert.equal(logState.qgc.loading, false);
  assert.equal(logState.qgc.error, '');
});

test('requestQgcDelete：发 log.delete+source:qgc；log.deleted source qgc 额外刷新 log.qgc.list', () => {
  const sent = wire(true);
  requestQgcDelete(['2026-05-27 18-30-14.bin', 'flight.ulg']);
  assert.deepEqual(sent.at(-1), {
    type: 'log.delete',
    names: ['2026-05-27 18-30-14.bin', 'flight.ulg'],
    source: 'qgc'
  });
  // decode 必须保留 source（否则 logFeed 无法区分该刷哪个列表）
  const f = frame({
    type: 'log.deleted',
    source: 'qgc',
    removed: ['2026-05-27 18-30-14.bin', 'flight.ulg'],
    failed: []
  });
  assert.equal(f.source, 'qgc');
  logState.error = '旧错误';
  const before = sent.length;
  assert.equal(ingestLogFrame(f), true);
  const after = sent.slice(before).map((x) => x.type);
  assert.deepEqual(after, ['log.list', 'log.qgc.list'], 'QGC 删除后刷新两个列表（已有 log.list 逻辑 + 额外 qgc 列表）');
  assert.equal(logState.error, '');
  assert.equal(logState.lastDeleted, 2);
  assert.equal(logState.qgc.loading, true, 'requestQgcList 已发，等 log.qgc.list 回来');

  // 收到新的 qgc 列表后 loading 结束，删除的条目不再出现
  ingestLogFrame(listFrame({ entries: [entry('keep.ulg')] }));
  assert.equal(logState.qgc.loading, false);
  assert.deepEqual(
    logState.qgc.entries.map((e) => e.name),
    ['keep.ulg']
  );
});

test('requestDelete（app）不带 source；log.deleted 无/非 qgc source 只刷新 log.list，不刷 qgc 列表', () => {
  const sent = wire(true);
  requestDelete(['old.bin']);
  assert.deepEqual(sent.at(-1), { type: 'log.delete', names: ['old.bin'] });
  assert.equal('source' in sent.at(-1), false, 'app 删除帧不带 source，服务端走原 delete_files');
  let before = sent.length;
  const appFrame = frame({ type: 'log.deleted', removed: ['old.bin'], failed: [] });
  assert.equal(appFrame.source, undefined);
  ingestLogFrame(appFrame);
  let after = sent.slice(before).map((x) => x.type);
  assert.deepEqual(after, ['log.list'], 'app 删除仍只发 log.list');
  assert.equal(logState.lastDeleted, 1);

  // 显式 source:'app' 同样不刷 qgc 列表
  before = sent.length;
  const explicitApp = frame({ type: 'log.deleted', source: 'app', removed: [], failed: [] });
  assert.equal(explicitApp.source, 'app');
  ingestLogFrame(explicitApp);
  after = sent.slice(before).map((x) => x.type);
  assert.deepEqual(after, ['log.list']);
  assert.equal(logState.lastDeleted, 0);
});

test('QGC 删除部分失败：保留失败原因到 logState.error，仍刷新 qgc 列表', () => {
  const sent = wire(true);
  requestQgcDelete(['ok.bin', 'flight.ulg']);
  const before = sent.length;
  ingestLogFrame(
    frame({
      type: 'log.deleted',
      source: 'qgc',
      removed: ['ok.bin'],
      failed: [{ name: 'flight.ulg', reason: '文件正在被解析，先关掉它再删' }]
    })
  );
  const after = sent.slice(before).map((x) => x.type);
  assert.deepEqual(after, ['log.list', 'log.qgc.list']);
  assert.equal(logState.lastDeleted, 1);
  assert.match(logState.error, /有 1 个没删掉/);
  assert.match(logState.error, /flight\.ulg/);
  assert.match(logState.error, /文件正在被解析/);
  // 清掉 QGC 列表 loading（本次请求的 log.qgc.list 应答）
  ingestLogFrame(listFrame({ entries: [entry('ok.bin')] }));
  assert.equal(logState.qgc.loading, false);
  // 关键回归：log.deleted 之后紧跟着的 log.files / log.qgc.list 回包不能把失败摘要清掉
  // （否则 UI 顶部 .note.err 在 200ms 快照里始终为空，用户看不到「先关闭再删」）。
  assert.match(logState.error, /文件正在被解析/, 'log.qgc.list 回包不能清掉删除失败摘要');
  ingestLogFrame(frame({ type: 'log.files', files: [] }));
  assert.match(logState.error, /文件正在被解析/, 'log.files 回包不能清掉删除失败摘要');
  assert.match(logState.error, /有 1 个没删掉/);
  // 用户下一次显式刷新（点刷新 / 发起新请求）才清掉旧提示
  assert.equal(requestQgcList(), true);
  assert.equal(logState.error, '');
  ingestLogFrame(listFrame({ entries: [entry('ok.bin')] }));
  assert.equal(logState.qgc.loading, false);
});

test('app 删除失败摘要跨 log.files 回包保留；下一次显式 requestList 才清除', () => {
  const sent = wire(true);
  const before = sent.length;
  ingestLogFrame(
    frame({
      type: 'log.deleted',
      removed: [],
      failed: [{ name: 'open.ulg', reason: '文件正在被解析，先关掉它再删' }]
    })
  );
  assert.deepEqual(
    sent.slice(before).map((x) => x.type),
    ['log.list']
  );
  const failText = logState.error;
  assert.match(failText, /有 1 个没删掉/);
  assert.match(failText, /open\.ulg/);
  assert.match(failText, /文件正在被解析/);
  // 刷新回包到达：摘要保留
  ingestLogFrame(frame({ type: 'log.files', files: [{ name: 'open.ulg', size: 1, mtime: 1, kind: 'ulog' }] }));
  assert.equal(logState.error, failText, 'log.files 回包不能抹掉删除失败摘要');
  // 下一次显式刷新才清
  requestList();
  assert.equal(logState.error, '');
});

test('importFile 失败（HTTP 400）：logState.error 保留原因，后续 log.files 回包不清', async () => {
  wire(true);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 400,
    text: async () => '{"ok":false,"error":"不支持的扩展名 .txt（只收 .bin / .ulg / .tlog / .mcap）"}'
  });
  try {
    const ok = await importFile(new File(['not allowed'], 'bad.txt', { type: 'text/plain' }));
    assert.equal(ok, false);
    assert.match(logState.error, /^导入失败：HTTP 400/);
    assert.match(logState.error, /不支持的扩展名 \.txt/);
    // 之后若收到列表回包（例如别处触发的刷新），也不能清掉导入失败提示
    ingestLogFrame(frame({ type: 'log.files', files: [] }));
    assert.match(logState.error, /^导入失败：HTTP 400/);
    assert.match(logState.error, /不支持的扩展名 \.txt/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('requestQgcDelete：空名单不发帧、不抛异常', () => {
  const sent = wire(true);
  const before = sent.length;
  assert.doesNotThrow(() => requestQgcDelete([]));
  assert.equal(sent.length, before);
});
