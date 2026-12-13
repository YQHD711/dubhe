/**
 * 把服务端下发的参数元数据在**进入内存时**本地化一次。
 *
 * 为什么在入口做、而不是在每处渲染时做：
 *   1. 39 个面板里到处写 `enumZh(...)` 迟早漏一处，漏掉的那处就还是英文；
 *   2. 本地化一次后，面板、详情、下拉、导出全走同一份数据；
 *   3. 原文不会丢——每个被替换的字段都留了 `*_en`，随时可以对照/回退。
 *
 * 只在**收到帧时**执行（每参数一次），不在渲染热路径上。
 */

import type { ParamMetaItem } from '../decode';
import { enumZh } from './enums';
import { nameZh } from './glossary';
import { docZh } from './docs';

/** 单条元数据的本地化（无副作用，返回新对象） */
export function localizeMeta(m: ParamMetaItem): ParamMetaItem {
  const out: ParamMetaItem = { ...m };

  if (typeof m.human_name === 'string' && m.human_name !== '') {
    const zh = nameZh(m.human_name);
    if (zh !== m.human_name) {
      out.human_name = zh;
      out.human_name_en = m.human_name;
    }
  }

  if (Array.isArray(m.values) && m.values.length > 0) {
    out.values = m.values.map((v) => {
      const zh = enumZh(v.text);
      return zh === v.text ? v : { value: v.value, text: zh, text_en: v.text };
    });
  }

  if (Array.isArray(m.bitmask) && m.bitmask.length > 0) {
    out.bitmask = m.bitmask.map((b) => {
      const zh = enumZh(b.text);
      return zh === b.text ? b : { bit: b.bit, text: zh, text_en: b.text };
    });
  }

  // 完整说明（pdef documentation / PX4 long_desc）：只做整句查表，
  // 查不到就保持原文 —— 原文永远留在 documentation_en，供 EN 模式与对照。
  if (typeof m.documentation === 'string' && m.documentation !== '') {
    const zh = docZh(m.documentation);
    if (zh !== m.documentation) {
      out.documentation = zh;
      out.documentation_en = m.documentation;
    }
  }

  return out;
}
