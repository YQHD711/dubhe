/** 文件管理通道（proto/files.md）前端纯逻辑单测。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filesDownloadUrl,
  filesState,
  ingestFilesFrame,
  normalizeRoots,
  requestFilesClean,
  requestFilesDelete,
  requestFilesList,
  requestFilesRename,
  setFilesAvailable,
  setFilesTransport
} from '../src/studio/filesFeed.ts';

test('normalizeRoots：坏条目丢弃、缺字段用安全默认值', () => {
  const roots = normalizeRoots([
    {
      id: 'logs',
      label: '日志',
      path: 'G:/data/logs',
      exists: true,
      writable: true,
      count: 2,
      bytes: 10,
      entries: [{ name: 'a.bin', size: 10, mtime: 123, ext: 'bin', open: true }, { size: 1 }, null]
    },
    { id: '', label: '无 id' },
    null,
    { id: 'tiles', aggregate: true, count: 5, bytes: 99 }
  ]);
  assert.equal(roots.length, 2);
  assert.equal(roots[0].id, 'logs');
  assert.equal(roots[0].entries.length, 1);
  assert.equal(roots[0].entries[0].open, true);
  assert.equal(roots[1].id, 'tiles');
  assert.equal(roots[1].aggregate, true);
  assert.deepEqual(roots[1].entries, []);
});

test('列表请求与 files.list 帧更新状态', () => {
  const sent = [];
  setFilesAvailable(true);
  setFilesTransport((t) => {
    sent.push(JSON.parse(t));
    return true;
  });
  assert.equal(requestFilesList(), true);
  assert.equal(sent[0].type, 'files.list');
  assert.equal(filesState.loading, true);
  assert.equal(
    ingestFilesFrame({
      type: 'files.list',
      roots: [
        {
          id: 'exports',
          label: '导出文件',
          path: 'G:/data/exports',
          exists: true,
          writable: true,
          count: 1,
          bytes: 5,
          entries: [{ name: 'r.txt', size: 5, mtime: 1, ext: 'txt', open: false }]
        }
      ]
    }),
    true
  );
  assert.equal(filesState.received, true);
  assert.equal(filesState.loading, false);
  assert.equal(filesState.roots.length, 1);
  assert.equal(filesState.roots[0].entries[0].name, 'r.txt');
});

test('删除 / 清理 / 重命名请求载荷与应答反馈', () => {
  const sent = [];
  setFilesTransport((t) => {
    sent.push(JSON.parse(t));
    return true;
  });
  requestFilesDelete('logs', ['a.bin', 'b.bin']);
  assert.deepEqual(sent.at(-1), { type: 'files.delete', root: 'logs', names: ['a.bin', 'b.bin'] });
  ingestFilesFrame({
    type: 'files.deleted',
    root: 'logs',
    removed: ['a.bin'],
    failed: [{ name: 'b.bin', reason: '正在解析' }],
    freed: 2048
  });
  assert.match(filesState.note, /已删除 1 个文件/);
  assert.match(filesState.error, /1 个删除失败/);
  assert.deepEqual(sent.at(-1), { type: 'files.list' });

  requestFilesClean('tiles', 0);
  assert.deepEqual(sent.at(-1), { type: 'files.clean', root: 'tiles', days: 0 });
  ingestFilesFrame({ type: 'files.cleaned', root: 'tiles', days: 0, removed: 3, freed: 3072, failed: [] });
  assert.match(filesState.note, /已清理 3 个文件/);
  assert.equal(filesState.busy, false);

  requestFilesRename('logs', 'a.bin', 'b.bin');
  assert.deepEqual(sent.at(-1), { type: 'files.rename', root: 'logs', from: 'a.bin', to: 'b.bin' });
  ingestFilesFrame({ type: 'files.renamed', root: 'logs', from: 'a.bin', to: 'b.bin' });
  assert.match(filesState.note, /a\.bin → b\.bin/);
  assert.deepEqual(sent.at(-1), { type: 'files.list' });

  ingestFilesFrame({ type: 'files.error', code: 'conflict', message: '目标文件已存在：b.bin' });
  assert.match(filesState.error, /目标文件已存在/);
  assert.equal(filesState.busy, false);
  assert.equal(ingestFilesFrame({ type: 'signing.status' }), false);
});

test('filesDownloadUrl：编码文件名并携带 localStorage 里的 token', () => {
  globalThis.localStorage = { getItem: (k) => (k === 'rgcs.token' ? 't&1' : null) };
  const url = filesDownloadUrl('logs', '2026 01 flight.bin');
  assert.ok(url.startsWith('/files/download?'));
  assert.ok(url.includes('root=logs'));
  assert.ok(url.includes('name=2026+01+flight.bin') || url.includes('name=2026%2001%20flight.bin'));
  assert.ok(url.includes('token=t%261'));
  delete globalThis.localStorage;
  assert.ok(!filesDownloadUrl('exports', 'a.txt').includes('token='));
});
