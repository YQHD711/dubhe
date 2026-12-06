// 检查 DSL 定义里声明的 type 与 pdef 实际提供的信息是否匹配。
//
// 起因：`EK3_PRIMARY` 在 ekf.json 里被写成 `"type": "enum"`，
// 但 pdef 里它只有 `Range 0 2` + `Increment 1`，**没有枚举值**。
// 结果面板显示「该参数没有枚举定义」——用户看到这句会以为参数有问题，
// 实际是**我自己把类型写错了**。
//
// 这类错误 svelte-check 和 pnpm build 都发现不了（JSON 是合法的，类型也对得上界面），
// 只有真跑才会看到那句话。所以写个静态检查。

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const defsDir = process.argv[2] || 'web/src/studio/panels/defs';
const pdefPath = process.argv[3] || 'data/apm.pdef.xml';

const pdef = readFileSync(pdefPath, 'utf8');

/**
 * 从 pdef 里取某个参数的 <values> / <bitmask> 数量。
 *
 * **不能简单地 `[\s\S]{0,4000}?</param>`**：
 * pdef 里有大量自闭合的 `<param ... />`，那样会一路匹配到**下一个**参数的
 * `</param>`，把别人的 values 算到头上。第一版就是这么错的，
 * 报了 14 处不一致，其中多半是跨参数污染。
 *
 * 正确做法：截到下一个 `<param ` 或 `</param>` 为止，取近的那个。
 */
function pdefInfo(name) {
  const start = pdef.indexOf('name="ArduCopter:' + name + '"');
  if (start < 0) return { exists: false, values: 0, bitmask: 0 };
  const from = start;
  const nextParam = pdef.indexOf('<param ', start + 10);
  const nextClose = pdef.indexOf('</param>', start);
  let end = nextClose >= 0 ? nextClose : pdef.length;
  if (nextParam >= 0 && nextParam < end) end = nextParam;
  const body = pdef.slice(from, end);
  return {
    exists: true,
    values: (body.match(/<value code=/g) || []).length,
    bitmask: (body.match(/<bit code=/g) || []).length
  };
}

const problems = [];
/** 不算错但值得看一眼的项 */
const hints = [];
const files = readdirSync(defsDir).filter((f) => f.endsWith('.json'));
let checked = 0;

for (const f of files) {
  const def = JSON.parse(readFileSync(join(defsDir, f), 'utf8'));
  for (const g of def.groups || []) {
    for (const it of g.items || []) {
      if (!it.param || !it.type) continue;
      checked++;
      const info = pdefInfo(it.param);
      if (!info.exists) {
        // 参数不在 pdef 里——airspeed 这类是预期内的，只记不报错
        continue;
      }
      if (it.type === 'enum' && info.values === 0 && !it.values) {
        problems.push({
          file: f,
          param: it.param,
          issue: '声明 enum 但 pdef 没有 <values>，面板也没写 values 覆盖'
        });
      }
      if (it.type === 'number' && info.values > 0 && !it.values) {
        // number 但 pdef 有枚举值：**连续量常见**（如 RTL_CONE_SLOPE 是 0-10 的锥度，
        // pdef 只给了 0/1 两个常用值提示）。这类不算错，单独列成提示。
        hints.push({ file: f, param: it.param });
      }
      if (it.type === 'bitmask' && info.bitmask === 0 && !it.bits) {
        problems.push({
          file: f,
          param: it.param,
          issue: '声明 bitmask 但 pdef 没有 <bitmask> 且面板没写 bits 覆盖'
        });
      }

    }
  }
}

console.log('检查了 ' + files.length + ' 份定义 / ' + checked + ' 项');
if (problems.length === 0) {
  console.log('OK: 类型声明与 pdef 一致');
} else {
  console.log('发现 ' + problems.length + ' 处不一致：');
  for (const p of problems) console.log('  ' + p.file + ' · ' + p.param + '  -> ' + p.issue);
  process.exitCode = 1;
}
if (hints.length > 0) {
  console.log('提示（不判错，连续量常出现）：' + hints.length + ' 处');
  for (const h of hints) console.log('  ' + h.file + ' · ' + h.param);
}
