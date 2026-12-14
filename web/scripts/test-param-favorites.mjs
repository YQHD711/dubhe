/**
 * 参数收藏存储（src/lib/paramFavorites.ts）的单元测试。
 *
 * 覆盖：空初始、toggle 添加/移除、规范化/大小写不敏感、持久化往返、损坏 JSON /
 * 非数组 / 非字符串项容错、getItem/setItem 抛异常时的内存降级，以及 localStorage
 * 不可访问时自动降级。跑法：node --test scripts/test-param-favorites.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PARAM_FAVORITES_KEY,
  normalizeParamName,
  parseFavorites,
  listFavorites,
  isFavorite,
  toggleFavorite,
  loadFavorites,
  saveFavorites,
  createParamFavoritesStore
} from '../src/lib/paramFavorites.ts';

/** 可注入故障的内存 Storage 替身（只实现 getItem/setItem）。 */
class FakeStorage {
  constructor(initial = {}) {
    this.data = new Map(Object.entries(initial));
    this.getItemCalls = 0;
    this.setItemCalls = 0;
    this.throwOnGet = false;
    this.throwOnSet = false;
  }
  getItem(key) {
    this.getItemCalls++;
    if (this.throwOnGet) throw new Error('getItem 被拒绝');
    return this.data.has(key) ? this.data.get(key) : null;
  }
  setItem(key, value) {
    this.setItemCalls++;
    if (this.throwOnSet) throw new Error('setItem 被拒绝（配额/隐私模式）');
    this.data.set(key, String(value));
  }
}

test('存储 key 使用 rgcs. 前缀；规范化 = 去首尾空白 + 大写', () => {
  assert.equal(PARAM_FAVORITES_KEY, 'rgcs.paramFavorites');
  assert.ok(PARAM_FAVORITES_KEY.startsWith('rgcs.'));
  assert.equal(normalizeParamName('  atc_rat_rll_p \n'), 'ATC_RAT_RLL_P');
  assert.equal(normalizeParamName('Batt_Capacity'), 'BATT_CAPACITY');
  assert.equal(normalizeParamName('   '), '');
});

test('初始为空：空存储读取为空集合，且读取不会写存储', () => {
  const storage = new FakeStorage();
  assert.deepEqual(loadFavorites(storage), new Set());
  const store = createParamFavoritesStore(storage);
  assert.deepEqual(store.load(), new Set());
  assert.deepEqual(store.list(), []);
  assert.equal(store.isFavorite('ATC_RAT_RLL_P'), false);
  assert.equal(storage.setItemCalls, 0, '只读加载不应产生写入');
  assert.equal(storage.data.size, 0);
});

test('纯函数 toggle 添加/移除，返回新集合且不修改输入', () => {
  const original = new Set();
  const added = toggleFavorite(original, ' atc_rat_rll_p ');
  assert.equal(original.size, 0, '输入集合保持不变');
  assert.deepEqual([...added], ['ATC_RAT_RLL_P']);
  assert.notEqual(added, original);

  const again = toggleFavorite(added, 'ATC_RAT_RLL_P');
  assert.equal(added.size, 1, '再次 toggle 不应修改之前的集合');
  assert.equal(again.size, 0, '已收藏则移除');

  // 大小写不敏感：用小写名字也能移除
  const readded = toggleFavorite(again, 'BATT_CAPACITY');
  const removedByLower = toggleFavorite(readded, ' batt_capacity ');
  assert.equal(removedByLower.size, 0);
});

test('isFavorite 大小写不敏感；list 规范化、去重、稳定排序', () => {
  const names = [' batt_capacity ', 'ATC_RAT_RLL_P', 'atc_rat_rll_p', '', '   ', 'GPS_TYPE'];
  const listed = listFavorites(names);
  assert.deepEqual(listed, ['ATC_RAT_RLL_P', 'BATT_CAPACITY', 'GPS_TYPE']);
  assert.equal(isFavorite(new Set(listed), 'batt_capacity'), true);
  assert.equal(isFavorite(listed, ' atc_rat_rll_p '), true);
  assert.equal(isFavorite(listed, 'NOT_THERE'), false);
  assert.equal(isFavorite(listed, ''), false);
});

test('无效名字（空串/纯空白）不改变名单', () => {
  const names = toggleFavorite(['BATT_CAPACITY'], '   ');
  assert.deepEqual([...names], ['BATT_CAPACITY']);
  assert.equal(isFavorite(names, '   '), false);
  assert.deepEqual([...parseFavorites('["", "   ", 5]')], []);

  const storage = new FakeStorage();
  const store = createParamFavoritesStore(storage);
  assert.deepEqual([...store.toggle('')], []);
  assert.deepEqual([...store.toggle('  \t ')], []);
  assert.deepEqual(store.list(), []);
});

test('持久化往返：toggle 写入 localStorage，key 为 rgcs.paramFavorites，新实例可读回', () => {
  const storage = new FakeStorage();
  const a = createParamFavoritesStore(storage);
  assert.deepEqual(a.load(), new Set());
  a.toggle('batt_capacity');
  a.toggle('  atc_rat_rll_p  ');
  assert.equal(storage.setItemCalls, 2);
  assert.equal(
    storage.getItem(PARAM_FAVORITES_KEY),
    JSON.stringify(['ATC_RAT_RLL_P', 'BATT_CAPACITY']),
    '落盘的是规范化且稳定排序的 JSON 数组'
  );

  const b = createParamFavoritesStore(storage);
  assert.deepEqual(b.load(), new Set(['ATC_RAT_RLL_P', 'BATT_CAPACITY']));
  assert.equal(b.isFavorite('batt_capacity'), true);
  assert.deepEqual(b.list(), ['ATC_RAT_RLL_P', 'BATT_CAPACITY']);

  // 取消收藏也要落盘，第三个实例读到移除后的名单
  b.toggle('ATC_RAT_RLL_P');
  const c = createParamFavoritesStore(storage);
  assert.deepEqual(c.load(), new Set(['BATT_CAPACITY']));
  assert.equal(loadFavorites(storage).has('ATC_RAT_RLL_P'), false);
});

test('损坏 JSON / 非数组 / 非字符串项容错：只保留有效字符串名字', () => {
  const invalid = ['{broken json', '', '   ', 'null', '{}', '{"ATC_RAT_RLL_P": true}', '"ATC_RAT_RLL_P"', '42', 'true'];
  for (const raw of invalid) {
    assert.deepEqual(parseFavorites(raw), new Set(), '应忽略非法内容: ' + raw);
  }
  assert.deepEqual(parseFavorites(null), new Set());
  assert.deepEqual(parseFavorites(undefined), new Set());

  const mixed = '["ATC_RAT_RLL_P", 123, null, {}, [], true, " batt_capacity ", "", "   ", "ATC_RAT_RLL_P"]';
  assert.deepEqual(parseFavorites(mixed), new Set(['ATC_RAT_RLL_P', 'BATT_CAPACITY']));

  // 存储里是垃圾时 load 返回空集合、不崩溃；toggle 后写回合法 JSON 可再次读取
  const storage = new FakeStorage({ [PARAM_FAVORITES_KEY]: '{not an array' });
  const store = createParamFavoritesStore(storage);
  assert.deepEqual(store.load(), new Set());
  store.toggle('GPS_TYPE');
  assert.deepEqual(loadFavorites(storage), new Set(['GPS_TYPE']));
});

test('getItem 抛异常：降级为空的内存集合，toggle/isFavorite/list 正常', () => {
  const storage = new FakeStorage({ [PARAM_FAVORITES_KEY]: '["BATT_CAPACITY"]' });
  storage.throwOnGet = true;
  const store = createParamFavoritesStore(storage);
  assert.deepEqual(store.load(), new Set(), '读失败按空收藏处理，不抛出');
  const after = store.toggle('GPS_TYPE');
  assert.deepEqual([...after], ['GPS_TYPE']);
  assert.equal(store.isFavorite('gps_type'), true);
  assert.deepEqual(store.list(), ['GPS_TYPE']);
  store.toggle('GPS_TYPE');
  assert.equal(store.isFavorite('GPS_TYPE'), false);
  assert.deepEqual(store.list(), []);
});

test('setItem 抛异常：内存集合照常工作，下一次 toggle 仍可移除，不崩溃', () => {
  const storage = new FakeStorage();
  storage.throwOnSet = true;
  const store = createParamFavoritesStore(storage);
  assert.deepEqual(store.load(), new Set());
  const on = store.toggle('ATC_RAT_PIT_D');
  assert.deepEqual([...on], ['ATC_RAT_PIT_D']);
  assert.equal(store.isFavorite('atc_rat_pit_d'), true);
  assert.deepEqual(store.list(), ['ATC_RAT_PIT_D']);
  assert.equal(storage.getItem(PARAM_FAVORITES_KEY), null, '写失败时存储里没有内容');

  const off = store.toggle('ATC_RAT_PIT_D');
  assert.equal(off.size, 0);
  assert.equal(store.isFavorite('ATC_RAT_PIT_D'), false);
  assert.equal(saveFavorites(on, storage), false, 'save 以返回值报告持久化失败');
  assert.equal(loadFavorites(storage).size, 0);
});

test('storage 为 null（不可用）：纯内存模式照常添加/移除', () => {
  assert.deepEqual(loadFavorites(null), new Set());
  assert.equal(saveFavorites(['GPS_TYPE'], null), false);
  const store = createParamFavoritesStore(null);
  assert.deepEqual(store.load(), new Set());
  store.toggle('RTL_ALT');
  store.toggle('BATT_CAPACITY');
  assert.deepEqual(store.list(), ['BATT_CAPACITY', 'RTL_ALT']);
  assert.equal(store.isFavorite('rtl_alt'), true);
  store.toggle('RTL_ALT');
  assert.deepEqual(store.list(), ['BATT_CAPACITY']);
});

test('默认探测 localStorage：可用时自动读写，访问器抛异常时自动退化为内存集合', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    // 1) 正常可用的 localStorage：不传 storage 也能持久化
    const fake = new FakeStorage();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => fake });
    const auto = createParamFavoritesStore();
    assert.deepEqual(auto.load(), new Set());
    auto.toggle('EK3_SRC1_YAW');
    assert.equal(fake.getItem(PARAM_FAVORITES_KEY), '["EK3_SRC1_YAW"]');

    // 2) 访问 localStorage 本身就抛 SecurityError（隐私模式/沙箱 iframe）
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      }
    });
    assert.deepEqual(loadFavorites(), new Set());
    const fallback = createParamFavoritesStore();
    assert.deepEqual(fallback.load(), new Set());
    assert.deepEqual([...fallback.toggle('BATT_MONITOR')], ['BATT_MONITOR']);
    assert.equal(fallback.isFavorite('batt_monitor'), true);
    assert.deepEqual(fallback.list(), ['BATT_MONITOR']);
  } finally {
    if (original !== undefined) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});
