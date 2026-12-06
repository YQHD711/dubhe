/**
 * 参数通道的合成源（?mock=1）。
 *
 * 为什么要它：参数需要**飞控**（SITL）才有数据，而验收要能把 5855 行虚拟滚动、
 * 30 页元数据、7 帧值刷新这些性能指标测出来。合成源按 proto/params.md 的形状造数据：
 *   - 5855 条元数据 = 30 页 × 200 条（最后页 55），带 documentation（大头就在这里）
 *   - 1370 条值 = 7 帧（195 条/帧）
 *   - params.progress 的 total 在"未知"阶段确实给 0（照抄实测语义）
 *
 * 名字按 ArduPilot 的真实风格造：BATT_ / ATC_ / RC / INS_ / EK2_ … 加一批 libraries 前缀，
 * 这样分组聚类和"只显示有值的"这两个开关都能被真实验证。
 */

import type { ParamsSource } from './paramsFeed';

const META_PAGES = 30;
const PAGE_SIZE = 200;
const TOTAL_META = 5855;
const TOTAL_VALUES = 1370;
const VALUE_CHUNKS = 7;

/** 有值的"机型参数"前缀（1370 条从这些里出） */
const VEHICLE_PREFIXES = [
  'ATC_RAT_RLL',
  'ATC_RAT_PIT',
  'ATC_ANG_RLL',
  'BATT',
  'RC',
  'INS',
  'EK2',
  'SERIAL',
  'FLTMODE',
  'RTL',
  'LAND',
  'WPNAV',
  'MOT',
  'TUNE',
  'GND',
  'CIRCLE',
  'FENCE',
  'LOIT',
  'PSC',
  'SRV'
];

/** 只有元数据、没有值的 libraries 前缀（剩下的 4485 条） */
const LIB_PREFIXES = ['AC_', 'AP_', 'AR_', 'HAL_', 'GCS_', 'Mission', 'Mode', 'OptFlow', 'RangeFinder', 'Terrain'];

const DOC_TAIL =
  '取值范围由固件定义，修改前请确认飞控处于解锁前状态。该参数的默认值随 ArduPilot 版本变化，' +
  '不同机型（Copter/Plane/Rover）含义可能不同，联调时请以飞控实际返回值为准。';

function buildName(i: number, withValue: boolean): string {
  if (withValue) {
    const p = VEHICLE_PREFIXES[i % VEHICLE_PREFIXES.length]!;
    return p + '_' + String(Math.floor(i / VEHICLE_PREFIXES.length)).padStart(2, '0');
  }
  const p = LIB_PREFIXES[i % LIB_PREFIXES.length]!;
  return p + (i % 97) + '_LIB_' + String(i).padStart(4, '0');
}

function makeDoc(name: string): string {
  return name + '：' + DOC_TAIL;
}

export function createMockParamsSource(emit: (json: string) => void): ParamsSource {
  const timers: number[] = [];
  /** 全量名字表（搜索要用） */
  let names: string[] = [];
  let values = new Map<string, number>();

  function buildAll(): void {
    names = [];
    values = new Map();
    for (let i = 0; i < TOTAL_META; i++) {
      const withValue = i < TOTAL_VALUES;
      const name = buildName(i, withValue);
      names.push(name);
      if (withValue) values.set(name, 0.001 * (i % 1000) + 0.01);
    }
  }

  function emitProgress(received: number, total: number, stage: 'idle' | 'fetching' | 'done'): void {
    emit(JSON.stringify({ type: 'params.progress', received, total, stage }));
  }

  function emitJson(obj: unknown): void {
    emit(JSON.stringify(obj));
  }

  function makeMetaPage(page: number, source: string[]): unknown[] {
    const start = page * PAGE_SIZE;
    const out: unknown[] = [];
    const end = Math.min(source.length, start + PAGE_SIZE);
    for (let i = start; i < end; i++) {
      const name = source[i]!;
      const hasValue = values.has(name);
      out.push({
        name,
        vehicle: 'ArduCopter',
        human_name: name.toLowerCase().replace(/_/g, ' ') + ' (合成)',
        documentation: makeDoc(name),
        user: hasValue ? 'Standard' : 'Advanced',
        units: hasValue ? (name.startsWith('BATT') ? 'V' : '') : '',
        range: [0, 1000],
        increment: hasValue ? 0.001 : 0.01
      });
    }
    return out;
  }

  return {
    requestList() {
      for (const t of timers) window.clearTimeout(t);
      timers.length = 0;
      buildAll();
      emitProgress(0, 0, 'fetching'); // total 未知 = 0（照抄契约语义）

      // 30 页，每页 12 ms → 约 360 ms 收完（实测真机 418 ms）
      for (let page = 0; page < META_PAGES; page++) {
        timers.push(
          window.setTimeout(
            () => {
              emitJson({ type: 'params.meta', page, pages: META_PAGES, items: makeMetaPage(page, names) });
              if (page === META_PAGES - 1) emitProgress(TOTAL_VALUES, TOTAL_VALUES, 'done');
            },
            12 * (page + 1)
          )
        );
      }

      // 7 帧值，穿插在前 400 ms 里
      const per = Math.ceil(TOTAL_VALUES / VALUE_CHUNKS);
      for (let chunk = 0; chunk < VALUE_CHUNKS; chunk++) {
        timers.push(
          window.setTimeout(
            () => {
              const items: unknown[] = [];
              const start = chunk * per;
              const end = Math.min(TOTAL_VALUES, start + per);
              for (let i = start; i < end; i++) {
                const name = names[i];
                if (name === undefined) continue;
                items.push({ name, value: values.get(name) ?? 0, type: 9, index: i, count: TOTAL_VALUES });
              }
              emitJson({ type: 'params.values', chunk, chunks: VALUE_CHUNKS, items });
              emitProgress(end, TOTAL_VALUES, end >= TOTAL_VALUES ? 'done' : 'fetching');
            },
            20 * (chunk + 1)
          )
        );
      }
    },

    search(q: string, limit: number) {
      const upper = q.toUpperCase();
      const hits = names.filter((n) => n.toUpperCase().includes(upper));
      const pages = Math.max(1, Math.ceil(hits.length / limit));
      // 服务端真机 1 ms；这里给 1 ms 的定时器，让"搜索耗时"仍然是一个真实测量值
      window.setTimeout(() => {
        emitJson({ type: 'params.meta', page: 0, pages, items: makeMetaPage(0, hits) });
      }, 1);
    },

    stop() {
      for (const t of timers) window.clearTimeout(t);
      timers.length = 0;
    }
  };
}
