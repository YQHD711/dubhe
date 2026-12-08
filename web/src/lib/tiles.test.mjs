/**
 * tiles.ts 单测：**URL 现在指向本机代理，不再拼上游模板**。
 *
 * 这条契约很重要：一旦有人（包括未来的我）在 buildTileUrl 里又把上游域名拼回来，
 * 就会绕过 gcsd 的磁盘缓存与并发下载，退回「每次刷新重新下载」，
 * 而且浏览器会重新撞上 CORS / opaque 那两个死结。用测试钉住。
 *
 * 跑法：node --test src/lib/tiles.test.mjs
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOverlayUrl, buildTileUrl } from './tiles.ts';

const base = {
  id: 'amap-road',
  name: '高德',
  urlTemplate: 'https://webrd0{1-4}.is.autonavi.com/appmaptile?x={x}&y={y}&z={z}',
  overlayTemplate: 'https://webst0{1-4}.is.autonavi.com/ov?x={x}&y={y}&z={z}',
  schemeType: 'xyz',
  crs: 'GCJ-02',
  tileScheme: 'xyz',
  confidence: 'high',
  attribution: 'test'
};

test('底图走本机代理，不直连上游', () => {
  const url = buildTileUrl(base, 16, 53980, 24832);
  assert.equal(url, '/tile/amap-road/16/53980/24832');
  assert.ok(!url.includes('autonavi.com'), '不允许再出现上游域名：' + url);
});

test('叠加层带 ov=1，且与底图不同', () => {
  const b = buildTileUrl(base, 3, 1, 2);
  const o = buildOverlayUrl(base, 3, 1, 2);
  assert.equal(o, b + '?ov=1');
});

test('没有 overlayTemplate 的源没有叠加层地址', () => {
  const p = { ...base, overlayTemplate: undefined };
  assert.equal(buildOverlayUrl(p, 3, 1, 2), null);
});

test('provider id 会被转义（防止拼出意料之外的路径）', () => {
  const p = { ...base, id: 'a/b c' };
  assert.equal(buildTileUrl(p, 1, 0, 0), '/tile/a%2Fb%20c/1/0/0');
});

test('同一张瓦片永远是同一个 URL（缓存能命中）', () => {
  const a = buildTileUrl(base, 16, 100, 200);
  for (let i = 0; i < 10; i++) assert.equal(buildTileUrl(base, 16, 100, 200), a);
});
