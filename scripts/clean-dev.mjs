#!/usr/bin/env node
/**
 * RGCS 开发环境磁盘占用报告与清理（Node ESM，零依赖）。
 *
 * 用法：
 *   node scripts/clean-dev.mjs                     只读报告（默认，不删任何文件）
 *   node scripts/clean-dev.mjs --clean             清理安全项：仓库根 *.log、.tmp/、web/dist、
 *                                                  web/.vite、data/tiles、Android 忽略的构建目录
 *   node scripts/clean-dev.mjs --clean --cargo     额外清理 target/、desktop/target/（重新编译较慢）
 *   node scripts/clean-dev.mjs --clean --scratch   额外清理工作区根 ../.tmp（会话探针/临时产物）
 *   node scripts/clean-dev.mjs --clean --all       安全项 + --cargo + --scratch
 *   node scripts/clean-dev.mjs --clean --data-logs 额外清理 data/logs（保留 .gitkeep；可能是飞行日志，明确 opt-in）
 *
 * 其他开关：
 *   --dry-run   与 --clean 同用，只打印将要删除的路径
 *   --json      以 JSON 输出报告（不删文件）
 *   -h, --help  显示帮助
 *
 * 安全约束：
 *   - 只按固定白名单路径操作，不触碰 Git 跟踪文件，不跟随符号链接；
 *   - data/logs 默认不清理、--all 也不包含它，必须显式传 --data-logs；
 *   - 不清理 node_modules（重装成本高、体积有限）。
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(repoRoot, "..");

const USAGE = `用法：node scripts/clean-dev.mjs [--clean] [--cargo] [--scratch] [--all] [--data-logs] [--force-big] [--dry-run] [--json]

  不带 --clean 时只读报告，不删除任何文件。
  --clean        清理安全项：仓库根 *.log、.tmp/、web/dist、web/.vite、data/tiles、Android 构建目录
  --cargo        额外清理 target/ 与 desktop/target/（删除量大，建议用 cargo clean 代替）
  --scratch      额外清理工作区根 ../.tmp（会话临时脚本/探针产物）
  --all          等价于 --clean --cargo --scratch（不含 --data-logs）
  --data-logs    额外清理 data/logs 内容（保留 .gitkeep；可能含真实飞行日志，请确认后再用）
  --force-big    允许单次删除超过 ${5000} 个文件（默认拒绝：大量文件同步删除会卡死机器）
  --dry-run      只打印将删除的路径
  --json         输出 JSON 报告（不删除）
  -h, --help     显示本帮助`;

const rawArgs = process.argv.slice(2);
if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const known = new Set([
  "--clean",
  "--cargo",
  "--scratch",
  "--all",
  "--data-logs",
  "--dry-run",
  "--json",
  "--force-big",
]);
const unknown = rawArgs.filter((arg) => !known.has(arg));
if (unknown.length > 0) {
  console.error("[clean-dev] 无法识别的参数：" + unknown.join(" ") + "\n" + USAGE);
  process.exit(2);
}

const flags = new Set(rawArgs);
const jsonMode = flags.has("--json");
const all = flags.has("--all");
const cleanMode = flags.has("--clean") || all;
const dryRun = flags.has("--dry-run") || jsonMode;
const doCargo = flags.has("--cargo") || all;
const doScratch = flags.has("--scratch") || all;
const doDataLogs = flags.has("--data-logs");
const forceBig = flags.has("--force-big");

function pathSize(p) {
  let bytes = 0;
  let files = 0;
  let dirs = 0;
  function walk(cur) {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        dirs += 1;
        walk(full);
      } else if (ent.isFile()) {
        try {
          bytes += statSync(full).size;
          files += 1;
        } catch {
          // 文件可能在统计期间被其他进程删除，忽略。
        }
      }
    }
  }
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return { bytes: 0, files: 0, dirs: 0 };
    if (st.isFile()) return { bytes: st.size, files: 1, dirs: 0 };
  } catch {
    return null;
  }
  walk(p);
  return { bytes, files, dirs };
}

function fmtBytes(n) {
  if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + " TB";
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + " GB";
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
  return n + " B";
}

const repo = (p) => join(repoRoot, p);
const workspace = (p) => join(workspaceRoot, p);

/** 根目录里散落的调试日志（只认仓库根第一层的 *.log 文件）。 */
function repoSideLogs() {
  let entries = [];
  try {
    entries = readdirSync(repoRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (ent) =>
        ent.isFile() &&
        /\.log$/i.test(ent.name) &&
        !ent.name.startsWith("."),
    )
    .map((ent) => repo(ent.name))
    .filter((full) => {
      try {
        return lstatSync(full).isFile();
      } catch {
        return false;
      }
    });
}

/** 仓库 .tmp 与工作区根 .tmp 的清理目标（清理内容，保留 .tmp 目录本身）。 */
function tmpDirTargets(dir) {
  if (!existsSync(dir)) return [];
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.map((name) => join(dir, name));
}

const workspaceTmpPrefix = workspace(".tmp") + sep;

const dataLogsTargets = () => {
  const dir = repo("data/logs");
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => name !== ".gitkeep")
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
};

const ANDROID_BUILD_PATHS = [
  "desktop/gen/android/build",
  "desktop/gen/android/.gradle",
  "desktop/gen/android/app/build",
  "desktop/gen/android/app/src/main/assets",
  "desktop/gen/android/app/src/main/jniLibs",
  "desktop/gen/android/.tauri",
  "desktop/gen/schemas",
];

/**
 * 每类：{ id, label, paths() 返回待清理的具体路径（文件或目录）, inCleanDefault, hint }
 * 清理时：目录整删；文件按清单删除；报告时所有路径的体积合并显示。
 */
const CATEGORIES = [
  {
    id: "cargo",
    label: "Cargo 构建产物（target/、desktop/target/）",
    hint: "--cargo",
    defaultClean: false,
    paths: () => [repo("target"), repo("desktop/target")].filter(existsSync),
  },
  {
    id: "scratch",
    label: "临时目录（仓库 .tmp/、工作区根 ../.tmp）",
    hint: doScratch ? "--scratch：含工作区根 ../.tmp" : "清理仓库 .tmp/；工作区根 ../.tmp 需 --scratch",
    defaultClean: true,
    paths: () => {
      const targets = [];
      for (const dir of [repo(".tmp"), workspace(".tmp")]) {
        if (dir === repoRoot || dir === workspaceRoot) continue;
        targets.push(...tmpDirTargets(dir));
      }
      return targets;
    },
  },
  {
    id: "logs",
    label: "仓库根散落的调试日志（*.log）",
    hint: "默认清理",
    defaultClean: true,
    paths: () => repoSideLogs(),
  },
  {
    id: "web",
    label: "前端构建产物（web/dist、web/.vite）",
    hint: "默认清理，pnpm build 可再生",
    defaultClean: true,
    paths: () => [repo("web/dist"), repo("web/.vite")].filter(existsSync),
  },
  {
    id: "data-cache",
    label: "瓦片缓存（data/tiles，可重新下载）",
    hint: "默认清理",
    defaultClean: true,
    paths: () => [repo("data/tiles")].filter(existsSync),
  },
  {
    id: "android",
    label: "Android / Tauri 忽略的构建目录（desktop/gen/...）",
    hint: "默认清理",
    defaultClean: true,
    paths: () => ANDROID_BUILD_PATHS.map(repo).filter(existsSync),
  },
  {
    id: "data-logs",
    label: "本机日志库（data/logs，保留 .gitkeep）",
    hint: "--data-logs（可能是真实飞行日志，默认不动）",
    defaultClean: false,
    paths: () => dataLogsTargets(),
  },
];

// 每个清理目标记录一条，供报告与删除复用。
const report = [];
for (const cat of CATEGORIES) {
  const paths = cat.paths();
  let bytes = 0;
  let files = 0;
  const items = [];
  for (const p of paths) {
    const info = pathSize(p);
    if (!info) continue;
    bytes += info.bytes;
    files += info.files;
    items.push({ path: p, bytes: info.bytes, files: info.files });
  }
  report.push({ id: cat.id, label: cat.label, hint: cat.hint, bytes, files, items });
}

const totalBytes = report.reduce((sum, item) => sum + item.bytes, 0);

if (jsonMode) {
  console.log(
    JSON.stringify(
      {
        repoRoot,
        workspaceRoot,
        totalBytes,
        categories: report.map((item) => ({
          ...item,
          items: item.items.map((it) => ({
            ...it,
            relative: relative(workspaceRoot, it.path).replace(/\\/g, "/"),
          })),
        })),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

console.log("[clean-dev] 仓库：" + repoRoot);
console.log("[clean-dev] 开发占用报告（只读，不删文件）：\n");
for (const item of report) {
  console.log(`  ${item.label}`);
  console.log(
    `    ${fmtBytes(item.bytes).padStart(10)}  ${String(item.files).padStart(6)} 个文件  [${item.hint}]`,
  );
  if (item.items.length > 0 && flags.has("--clean")) {
    for (const it of item.items.slice(0, 12)) {
      console.log(
        `      - ${relative(workspaceRoot, it.path).replace(/\\/g, "/")}  (${fmtBytes(it.bytes)})`,
      );
    }
    if (item.items.length > 12) console.log(`      … 及另外 ${item.items.length - 12} 项`);
  }
}
console.log(`\n[clean-dev] 合计：${fmtBytes(totalBytes)}（${report.reduce((s, r) => s + r.files, 0)} 个文件）`);

if (!cleanMode) {
  console.log(
    "\n[clean-dev] 当前为只读报告；清理安全项请加 --clean，连同 Cargo target 与工作区临时目录请加 --all。",
  );
  process.exit(0);
}

// ---------- 清理 ----------
const selected = new Set([
  ...CATEGORIES.filter((cat) => cat.defaultClean).map((cat) => cat.id),
  ...(doCargo ? ["cargo"] : []),
  ...(doDataLogs ? ["data-logs"] : []),
]);

if (doDataLogs) {
  console.log(
    "\n[clean-dev] ⚠ --data-logs 会删除 data/logs 下除 .gitkeep 外的全部文件（可能是真实飞行日志）！",
  );
}

// 安全阀：一次性同步删除大量文件会占满磁盘 I/O、卡死机器。
// 默认单次最多删 5000 个文件；超过则拒绝并提示改用 cargo clean / 分批处理。
const MAX_AUTO_FILES = 5000;
let plannedFiles = 0;
for (const item of report) {
  if (!selected.has(item.id)) continue;
  for (const it of item.items) {
    if (item.id === "scratch" && !doScratch && it.path.startsWith(workspaceTmpPrefix)) continue;
    plannedFiles += it.files;
  }
}
if (!dryRun && plannedFiles > MAX_AUTO_FILES && !forceBig) {
  console.error(
    `[clean-dev] 已拒绝：本次计划删除 ${plannedFiles} 个文件，超过安全上限 ${MAX_AUTO_FILES} 个。\n` +
      "[clean-dev] 大量文件同步删除会卡死电脑。请改用：cargo clean（由 cargo 自行清理 target），\n" +
      "[clean-dev] 或去掉 --cargo / --scratch 只清零散小项；确实要删请加 --force-big（不建议）。",
  );
  process.exit(3);
}

function removeOne(p) {
  try {
    rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
    return true;
  } catch (err) {
    // Windows 只读文件偶尔 EPERM：尝试去掉只读位后重试一次。
    try {
      const st = lstatSync(p);
      if (st.isFile()) {
        chmodSync(p, 0o666);
        rmSync(p, { recursive: true, force: true });
        return true;
      }
    } catch {
      // fall through
    }
    console.error(`[clean-dev] 删除失败：${p}（${err && err.code ? err.code : err}）`);
    return false;
  }
}

let freedBytes = 0;
let freedFiles = 0;
let removedItems = 0;
let failed = 0;

for (const item of report) {
  if (!selected.has(item.id)) continue;
  if (item.items.length === 0) continue;
  console.log(`\n[clean-dev] ${item.label}`);
  for (const it of item.items) {
    const rel = relative(workspaceRoot, it.path).replace(/\\/g, "/");
    // 工作区根 ../.tmp 不在仓库内，只有显式 --scratch / --all 才纳入清理。
    if (item.id === "scratch" && !doScratch && it.path.startsWith(workspaceTmpPrefix)) {
      console.log(`  跳过 ${rel}  (${fmtBytes(it.bytes)})  —— 需显式 --scratch`);
      continue;
    }
    if (dryRun) {
      console.log(`  (dry-run) 将删除 ${rel}  (${fmtBytes(it.bytes)})`);
      freedBytes += it.bytes;
      freedFiles += it.files;
      removedItems += 1;
      continue;
    }
    if (removeOne(it.path)) {
      console.log(`  已删除 ${rel}  (${fmtBytes(it.bytes)})`);
      freedBytes += it.bytes;
      freedFiles += it.files;
      removedItems += 1;
    } else {
      failed += 1;
    }
  }
}

// 保证 .tmp 目录继续存在（有些脚本直接往 .tmp/ 写东西）。
for (const dir of [repo(".tmp")]) {
  if (!existsSync(dir) && !dryRun) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // 忽略
    }
  }
}

console.log(
  `\n[clean-dev] ${dryRun ? "预计释放" : "已释放"} ${fmtBytes(freedBytes)}（${freedFiles} 个文件，${removedItems} 项）` +
    (failed > 0 ? `，${failed} 项失败` : ""),
);
if (!doCargo) console.log("[clean-dev] 提示：加 --cargo 可清理 target/ 与 desktop/target/（重新编译较慢）。");
if (!doScratch && existsSync(workspace(".tmp")))
  console.log("[clean-dev] 提示：工作区根 ../.tmp 仍占用空间，加 --scratch 清理。");
process.exit(failed > 0 ? 1 : 0);
