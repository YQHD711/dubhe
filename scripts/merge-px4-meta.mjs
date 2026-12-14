#!/usr/bin/env node
/**
 * 把 PX4 1.15 元数据里的**枚举/位掩码定义**补回 1.18 的那份文件。
 *
 * ## 为什么需要这个脚本
 *
 * 2026-12-13 把 `data/px4-parameters.xml` 换成 1.18 的时候，新文件里
 * `<values>` / `<bitmask>` 一个都没有（10706 条枚举值全丢），`default=` /
 * `boolean=` 属性也没了。后果在界面上一眼可见：
 *
 *   面板上每个枚举参数都渲染成一句「该参数没有枚举定义」，
 *   既不显示当前值也没法改（参数面板里则只剩一句英文说明）。
 *
 * 上游能拿到的 1.18 文件（px4-travis S3 的 `Firmware/master/parameters.xml`）
 * 至今仍是 1.15 的内容，所以**拿不到带枚举的 1.18 官方文件**。
 *
 * 这里的做法是**按名字嫁接**：
 *   * 参数名、类型、说明、单位、量程 —— 保留 1.18 的（更新的那份）；
 *   * `<values>` / `<bitmask>` / `default` / `boolean` / `<reboot_required>`
 *     —— 从 1.15 按名字搬过来。
 *
 * ## 这么做的风险与边界
 *
 * 枚举值本身在 1.15 → 1.18 之间变化很小，但不是零：真改过的那些，界面会显示
 * 旧标签。所以脚本**不做无条件覆盖**：
 *
 *   1. 只在该参数在 1.18 里**没有** `<values>` 时才补（已有的一律不动）；
 *   2. `type` 两边不一致时跳过并报出来（类型变了说明参数语义变了）；
 *   3. 打印每个被补的参数条数，方便人工抽查关键项。
 *
 * 拿到真正的带枚举 1.18 文件后，**直接替换 data/px4-parameters.xml 即可**，
 * 本脚本不需要再跑（它的产物就是那个文件的修好版）。
 *
 * 跑法：`node scripts/merge-px4-meta.mjs [--check]`
 *   --check 只统计不写盘（用于 CI / 复核当前文件的枚举覆盖率）
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TARGET = join(root, "data", "px4-parameters.xml");
const SOURCE = join(root, "data", "px4-parameters-1.15.xml.bak");
const checkOnly = process.argv.includes("--check");

/** 一个 <parameter> 块的字段数（用于判定"这份文件有枚举吗"） */
function countOf(xml, needle) {
  return xml.split(needle).length - 1;
}

if (!existsSync(SOURCE)) {
  console.error(
    "找不到 " + SOURCE + "（这是 1.15 的完整元数据，枚举定义的来源）",
  );
  process.exit(2);
}

const src = readFileSync(SOURCE, "utf8");
const dst = readFileSync(TARGET, "utf8");

/** 从 XML 里取出每个 <parameter> 块：返回 name → { attrs, block } */
function params(xml) {
  const out = new Map();
  const re = /<parameter\s+([^>]*?)>([\s\S]*?)<\/parameter>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1];
    const name = /name="([^"]+)"/.exec(attrs)?.[1];
    if (name === undefined) continue;
    out.set(name, { attrs, block: m[2] });
  }
  return out;
}

const from = params(src);
const to = params(dst);

// 1.15 里能搬的东西
function pick({ attrs, block }) {
  const values = /<values>([\s\S]*?)<\/values>/.exec(block)?.[0] ?? "";
  const bitmask = /<bitmask>([\s\S]*?)<\/bitmask>/.exec(block)?.[0] ?? "";
  const reboot =
    /<reboot_required>([\s\S]*?)<\/reboot_required>/.exec(block)?.[0] ?? "";
  const def = /\bdefault="([^"]*)"/.exec(attrs)?.[0] ?? "";
  const bool = /\bboolean="([^"]*)"/.exec(attrs)?.[0] ?? "";
  const type = /\btype="([^"]*)"/.exec(attrs)?.[1] ?? "";
  return { values, bitmask, reboot, def, bool, type };
}

let filled = 0;
let skippedType = 0;
let already = 0;
const typeMismatch = [];
let enumCount = 0;

/** 逐块重写目标文件；用函数式 replace 只在需要时改动，其余字节原样保留 */
const out = dst.replace(
  /<parameter\s+([^>]*?)>([\s\S]*?)<\/parameter>/g,
  (whole, attrs, block) => {
    const name = /name="([^"]+)"/.exec(attrs)?.[1];
    if (name === undefined) return whole;
    const s = from.get(name);
    if (s === undefined) return whole; // 1.18 新增的参数：没有可搬的定义，保持原样
    if (/<values>/.test(block)) {
      already++;
      return whole;
    }
    const p = pick(s);
    if (
      p.type !== "" &&
      p.type !== (/\btype="([^"]*)"/.exec(attrs)?.[1] ?? "")
    ) {
      skippedType++;
      typeMismatch.push(
        name +
          "（1.15: " +
          p.type +
          " / 1.18: " +
          (/\btype="([^"]*)"/.exec(attrs)?.[1] ?? "?") +
          "）",
      );
      return whole;
    }
    if (p.values === "" && p.bitmask === "" && p.def === "" && p.reboot === "")
      return whole;

    // 属性补在前面（default 必须在 type 之前？不必，XML 属性无序）
    let newAttrs = attrs;
    if (p.def !== "" && !/\bdefault="/.test(newAttrs))
      newAttrs = p.def + " " + newAttrs;
    if (p.bool !== "" && !/\bboolean="/.test(newAttrs))
      newAttrs = p.bool + " " + newAttrs;

    // 子元素追加到块尾
    let newBlock = block;
    if (p.values !== "") {
      // 说明里那句「Values:」是生成器的残留，补上枚举之后就把它去掉
      newBlock = newBlock.replace(/\n?Values:\s*<\/long_desc>/, "</long_desc>");
      newBlock = newBlock.replace(/\s*$/, "\n      " + p.values + "\n    ");
      enumCount += countOf(p.values, "<value ");
    }
    if (p.bitmask !== "")
      newBlock = newBlock.replace(/\s*$/, "\n      " + p.bitmask + "\n    ");
    if (p.reboot !== "")
      newBlock = newBlock.replace(/\s*$/, "\n      " + p.reboot + "\n    ");

    filled++;
    return "<parameter " + newAttrs + ">" + newBlock + "</parameter>";
  },
);

console.log("参数：1.18 " + to.size + " 条 / 1.15 " + from.size + " 条");
console.log(
  "补上枚举/默认值：" + filled + " 条（枚举值 " + enumCount + " 个）",
);
console.log("本来就有枚举：" + already + " 条");
if (skippedType > 0) {
  console.log("因类型不同跳过：" + skippedType + " 条");
  for (const t of typeMismatch.slice(0, 20)) console.log("   " + t);
}

if (checkOnly) {
  const have = countOf(dst, "<value ");
  console.log(
    "当前文件里的枚举值：" +
      have +
      " 个" +
      (have === 0 ? "（枚举下拉全都不可用）" : ""),
  );
  process.exit(0);
}

if (filled === 0) {
  console.log("没有需要补的，文件保持不变。");
  process.exit(0);
}

writeFileSync(TARGET, out);
console.log("已写入 " + TARGET);
console.log("之后要**重启 gcsd**（元数据只在启动时加载一次）。");
