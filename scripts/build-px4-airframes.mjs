/**
 * 生成 PX4 机架表：`web/src/lib/px4Airframes.generated.ts`
 *
 * ## 数据来源
 *
 * QGroundControl 随程序分发的 `AirframeFactMetaData.xml`（它自己也是从 PX4 固件的
 * `airframes.xml` 来的）。和 QGC 用同一份上游数据，所以 `SYS_AUTOSTART` 解析出的
 * 机架名与类型和 QGC 一致。
 *
 * 为什么不直接读 PX4 仓库的 `init.d/airframes/*.init`：那是两百多个散文件，
 * 机架名要靠注释解析；QGC 已经把它们汇总成一份 XML，并且就是地面站实际用的那份。
 *
 * 注意这份表只管**机架身份**（名称 / 类型 / 输出用途）。电机几何与旋向不在这里 ——
 * PX4 把它们放在 `CA_ROTORn_*` 参数里，由面板直接从飞控读，见 `lib/airframe.ts`。
 *
 * ## 用法
 *
 *   node scripts/build-px4-airframes.mjs            # 重新生成
 *   node scripts/build-px4-airframes.mjs --check    # 校验现有文件是否与上游一致
 *
 * 生成物要提交进仓库：离线环境不能指望每次启动都联网。
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const OUT = join(root, 'web/src/lib/px4Airframes.generated.ts');
const SRC =
  'https://raw.githubusercontent.com/mavlink/qgroundcontrol/master/src/AutoPilotPlugins/PX4/AirframeFactMetaData.xml';

const checkOnly = process.argv.includes('--check');

const xml = await (await fetch(SRC)).text();

/** 极简 XML 取值：这份文件结构固定，不需要引入解析库 */
function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

const airframes = {};
for (const gm of xml.matchAll(/<airframe_group\s+([^>]*)>([\s\S]*?)<\/airframe_group>/g)) {
  const group = attrs(`<airframe_group ${gm[1]}>`);
  for (const am of gm[2].matchAll(/<airframe\s+([^>]*)>([\s\S]*?)<\/airframe>/g)) {
    const a = attrs(`<airframe ${am[1]}>`);
    const body = am[2];
    const id = Number(a.id);
    if (!Number.isFinite(id)) continue;
    const type = /<type>([^<]*)<\/type>/.exec(body)?.[1]?.trim() ?? group.name;
    const cls = /<class>([^<]*)<\/class>/.exec(body)?.[1]?.trim() ?? '';
    // <output name="Motor1">…</output>：这个输出接的是什么（多轴机架通常没有）
    const outputs = {};
    for (const om of body.matchAll(/<output\s+name="([^"]+)">([\s\S]*?)<\/output>/g)) {
      outputs[om[1].trim()] = om[2].trim();
    }
    airframes[id] = {
      name: a.name,
      type,
      class: cls,
      ...(Object.keys(outputs).length > 0 ? { outputs } : {})
    };
  }
}

const ids = Object.keys(airframes);
if (ids.length < 40) throw new Error(`只解析出 ${ids.length} 个机架，上游格式可能变了`);

const header = [
  '// 自动生成，勿手改。来源见 scripts/build-px4-airframes.mjs',
  'export interface Px4AirframeMeta {',
  '  name: string;',
  '  /** 机架类型（QGC 用它选图；也是判断多轴/固定翼的依据） */',
  '  type: string;',
  '  class: string;',
  '  /** 这个输出接的是什么（多数多轴机架没有） */',
  '  outputs?: Record<string, string>;',
  '}',
  ''
].join('\n');

const body =
  header +
  '\n' +
  `export const PX4_AIRFRAME_SOURCE = ${JSON.stringify(SRC)};\n\n` +
  `export const PX4_AIRFRAMES: Record<number, Px4AirframeMeta> = ${JSON.stringify(airframes)};\n`;

if (checkOnly) {
  if (!existsSync(OUT)) {
    console.error('[fail] 生成物不存在，先跑一次不带 --check 的生成');
    process.exit(1);
  }
  if (readFileSync(OUT, 'utf8') !== body) {
    console.error('[fail] px4Airframes.generated.ts 与上游不一致，重新生成并提交');
    process.exit(1);
  }
  console.log(`[ok] PX4 机架表与上游一致（${ids.length} 个）`);
} else {
  writeFileSync(OUT, body);
  console.log(`已生成 ${OUT}（${ids.length} 个机架）`);
}
