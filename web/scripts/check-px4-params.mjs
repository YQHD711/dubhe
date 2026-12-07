/**
 * 校验「PX4 参数名表」里的每一个名字都真实存在于真机导出的参数清单中。
 *
 * ## 为什么要有这个测试
 *
 * 接 PX4 时最容易犯的错不是逻辑错，而是**凭记忆写一个不存在的参数名**：
 * 界面上什么都不会报错，只会永远显示「—」，然后在真机上被当成"飞控坏了"。
 * 参数名只有一份事实来源 —— data/px4-params-1.18.txt（真机 PX4 1.18.0-rc，
 * 串口 COM14:57600 导出的 1200 个参数），所以这里逐条对照。
 *
 * 检查的东西：
 *   1. src/lib/paramNames.ts 里所有 PX4_* 导出中的参数名（规则见该文件顶部约定）；
 *   2. panels/defs/*.json 里 px4Groups 的 param / cond.param / requires[].param /
 *      conflicts[].param；
 *   3. 反向检查：ArduPilot 的代表名不许出现在 PX4 表里（防止"两边混用"）；
 *   4. 每个 PX4 表都非空（防止"看起来支持了、其实表是空的"）。
 *
 * 跑法：
 *   cd web && node scripts/check-px4-params.mjs        （或 pnpm test:px4-params）
 *   cd web && node --test scripts/check-px4-params.mjs （作为 node:test 用例）
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as tables from '../src/lib/paramNames.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const paramFile = resolve(webRoot, '..', 'data', 'px4-params-1.18.txt');

/** 事实来源：真机导出的参数名集合 */
function knownNames() {
  const j = JSON.parse(readFileSync(paramFile, 'utf8'));
  if (!Array.isArray(j.names)) throw new Error(paramFile + ' 里没有 names 数组');
  return new Set(j.names);
}

/**
 * 参数名可能出现的字段名（与 src/lib/paramNames.ts 顶部约定一致）。
 * **只收这几个字段**：label/hint/注释里的字符串是文案，不是参数名。
 */
const NAME_KEYS = ['name', 'fn', 'min', 'max', 'dis', 'cent', 'param'];

/**
 * 递归收集一个导出里的所有参数名。
 * 返回 [{ name, where }]，where 是"在哪个导出、哪个字段"的路径，报错时能直接定位。
 */
function collect(value, path, out, inArray = false) {
  if (typeof value === 'string') {
    // 纯字符串数组：约定里允许（目前没用到），也按参数名检查。
    // **只有"数组元素"才算**——对象的 label/hint 也是字符串，那是文案不是参数名。
    if (inArray) out.push({ name: value, where: path });
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => collect(v, path + '[' + i + ']', out, true));
    return out;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (NAME_KEYS.includes(k) && typeof v === 'string') {
        out.push({ name: v, where: path + '.' + k });
      } else {
        collect(v, path + '.' + k, out);
      }
    }
  }
  return out;
}

/** 收集 paramNames.ts 里所有 PX4_* 导出的参数名 */
function collectFromTables() {
  const out = [];
  for (const [key, value] of Object.entries(tables)) {
    if (!key.startsWith('PX4_')) continue;
    if (Array.isArray(value) && value.length === 0) {
      throw new Error(key + ' 是空表（写了导出但没有参数，等于没支持）');
    }
    // 单个字符串导出（例如 PX4_FENCE_HOR）也算参数名
    if (typeof value === 'string') {
      out.push({ name: value, where: key });
      continue;
    }
    collect(value, key, out);
  }
  return out;
}

/** 收集 defs/*.json 里 px4Groups 的参数名 */
function collectFromDefs() {
  const dir = join(webRoot, 'src', 'studio', 'panels', 'defs');
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  const out = [];
  const panels = [];
  for (const f of files) {
    const def = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    if (def.px4Groups === undefined) continue;
    panels.push(f);
    const where = f + ' px4Groups';
    (def.px4Groups ?? []).forEach((g, gi) => {
      if (g.generator !== undefined) {
        throw new Error(where + '[' + gi + '] 用了 generator：PX4 分组暂不支持生成器（先约定命名规则再加）');
      }
      (g.items ?? []).forEach((it, ii) => {
        const at = where + '[' + gi + '].items[' + ii + ']';
        if (typeof it.param !== 'string') {
          throw new Error(at + ' 没有 param');
        }
        out.push({ name: it.param, where: at + '.param' });
        for (const r of it.requires ?? []) out.push({ name: r.param, where: at + '.requires.param' });
        for (const r of it.conflicts ?? []) out.push({ name: r.param, where: at + '.conflicts.param' });
        if (it.cond !== undefined) out.push({ name: it.cond.param, where: at + '.cond.param' });
      });
    });
  }
  return { names: out, panels };
}

/**
 * **已知存在、但本机导出的清单里没有**的参数。
 *
 * 这类参数的共同点是「按配置动态生成」——飞控上没有对应的硬件或没启用某项功能时，
 * 固件根本不生成它们，所以从真机导出的清单里自然查不到。
 *
 * 加进这张表必须**写明为什么它不出现在清单里**，否则就成了给「凭记忆写参数名」开后门。
 */
const KNOWN_NOT_IN_DUMP = new Map([
  //
  // PX4 的 MAVLink 串口配置：`MAV_n_MODE` / `MAV_n_RATE` / `MAV_n_FORWARD`
  // **只为「已启用的串口」生成**——MAV_INSTANCE 的存在条件是 `MAV_n_CONFIG != 0`。
  // 导出清单的那台飞控 `MAV_0/1/2_CONFIG` 全是 0，所以这三个口一个都没生成。
  // 依据：PX4 参数参考里 Mode/Rate 明确属于 MAVLink 实例参数组。
  ['MAV_0_MODE', 'MAVLink 串口 0 未启用，PX4 不生成该实例的 MODE 参数'],
  ['MAV_0_RATE', 'MAVLink 串口 0 未启用，PX4 不生成该实例的 RATE 参数'],
  ['MAV_0_FORWARD', 'MAVLink 串口 0 未启用，PX4 不生成该实例的 FORWARD 参数'],
  ['MAV_1_MODE', 'MAVLink 串口 1 未启用'],
  ['MAV_1_RATE', 'MAVLink 串口 1 未启用'],
  ['MAV_1_FORWARD', 'MAVLink 串口 1 未启用'],
  ['MAV_2_MODE', 'MAVLink 串口 2 未启用'],
  ['MAV_2_RATE', 'MAVLink 串口 2 未启用'],
  ['MAV_2_FORWARD', 'MAVLink 串口 2 未启用']
]);

test('paramNames.ts 里所有 PX4 参数名都存在于 px4-params-1.18.txt', () => {
  const known = knownNames();
  const names = collectFromTables();
  assert.ok(names.length > 0, '一个 PX4 参数名都没收集到，测试本身就失效了');
  const bad = names.filter((n) => !known.has(n.name) && !KNOWN_NOT_IN_DUMP.has(n.name));
  assert.deepEqual(
    bad.map((n) => n.where + ' → ' + n.name),
    [],
    '下面这些参数名不在 data/px4-params-1.18.txt 里（别凭记忆写参数名；确属「按配置生成」的请加进 KNOWN_NOT_IN_DUMP 并写明理由）'
  );
});

test('defs/*.json 的 px4Groups 里所有参数名都存在', () => {
  const known = knownNames();
  const { names } = collectFromDefs();
  const bad = names.filter((n) => !known.has(n.name) && !KNOWN_NOT_IN_DUMP.has(n.name));
  assert.deepEqual(
    bad.map((n) => n.where + ' → ' + n.name),
    [],
    '下面这些 px4Groups 里的参数名不在 data/px4-params-1.18.txt 里（确属「按配置生成」的请加进 KNOWN_NOT_IN_DUMP 并写明理由）'
  );
});

test('PX4 表里不许出现 ArduPilot 的参数名', () => {
  const px4 = new Set(collectFromTables().map((n) => n.name));
  const mixed = [];
  for (const [use, names] of Object.entries(tables.ARDU_REPRESENTATIVE)) {
    for (const n of names) {
      if (px4.has(n)) mixed.push(use + ' → ' + n);
    }
  }
  assert.deepEqual(mixed, [], 'ArduPilot 的名字被写进了 PX4 表（两边参数体系不通用）');
});

test('每个面板用途在 PX4 上都有落点（表非空）', () => {
  const required = [
    'PX4_PID_RATE',
    'PX4_PID_ANGLE',
    'PX4_PID_POS',
    'PX4_PID_LIMIT',
    'PX4_BATTERY',
    'PX4_FAILSAFE',
    'PX4_FENCE',
    'PX4_RC_MAP',
    'PX4_RC_CALIB',
    'PX4_OUTPUT_CHANNELS',
    'PX4_CAL',
    'PX4_EKF',
    'PX4_AIRSPEED',
    'PX4_PREFLIGHT',
    'PX4_WIZARD'
  ];
  for (const key of required) {
    const v = tables[key];
    // 表可以是数组（按轴分组的列表）或 keyed 对象（按用途取单项）
    const filled = Array.isArray(v) ? v.length > 0 : v !== null && typeof v === 'object' && Object.keys(v).length > 0;
    assert.ok(filled, key + ' 缺失或为空');
  }
});
