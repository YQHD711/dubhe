// 限速安全删除：只接受本仓库/工作区、系统回收站与系统临时目录下的路径，逐文件删除并在批间
// 停顿，避免一次性递归删除大量文件占满磁盘 I/O 导致整机卡顿。不经过回收站（直接 unlink）。
//
// 用法：node scripts/safe-remove.mjs <path> [path...]
//   可选 --batch <n>（每批文件数，默认 120）、--pause <ms>（批间停顿，默认 25）
//        --contents（只删目录内容，保留目录本身）
import { chmodSync, existsSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const workspaceRoot = resolve(repoRoot, "..");
const ALLOWED_BASES = [repoRoot, workspaceRoot, tmpdir()];
const isRecycleBin = (p) => /^[A-Z]:\\\$RECYCLE\.BIN(\\|$)/i.test(p);
const args = process.argv.slice(2);
let batchSize = 120;
let pauseMs = 25;
let contentsOnly = false;
const targets = [];
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--batch") batchSize = Math.max(1, Number.parseInt(args[++i] ?? "120", 10) || 120);
  else if (a === "--pause") pauseMs = Math.max(0, Number.parseInt(args[++i] ?? "25", 10) || 0);
  else if (a === "--contents") contentsOnly = true;
  else if (a === "-h" || a === "--help") {
    console.log("用法：node scripts/safe-remove.mjs <绝对路径>... [--contents] [--batch n] [--pause ms]");
    console.log("  --contents  只删除目录内容，保留目录本身（适合临时目录/回收站 SID 目录）");
    process.exit(0);
  } else targets.push(resolve(a));
}
if (targets.length === 0) {
  console.error("需要至少一个路径");
  process.exit(2);
}
for (const t of targets) {
  const norm = t.replace(/\//g, "\\");
  const ok =
    isRecycleBin(norm) ||
    ALLOWED_BASES.some((base) => {
      const b = base.replace(/\//g, "\\").replace(/\\+$/, "").toUpperCase();
      const n = norm.replace(/\\+$/, "").toUpperCase();
      return n === b || n.startsWith(b + "\\");
    });
  if (!ok) {
    console.error(`[safe-remove] 拒绝越界路径：${t}`);
    process.exit(2);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let files = 0;
let dirs = 0;
let failed = 0;
let sinceBatch = 0;
let lastReport = Date.now();
const started = Date.now();

async function tick() {
  sinceBatch += 1;
  if (sinceBatch >= batchSize) {
    sinceBatch = 0;
    await sleep(pauseMs);
  }
  const now = Date.now();
  if (now - lastReport >= 5000) {
    lastReport = now;
    const sec = ((now - started) / 1000).toFixed(0);
    console.log(`[safe-remove] ${files} 文件 / ${dirs} 目录 已删，用时 ${sec}s，失败 ${failed}`);
  }
}

function tryRemove(path, isDir) {
  try {
    if (isDir) rmdirSync(path);
    else unlinkSync(path);
    return true;
  } catch {
    // 只读/占用：去只读位后重试一次
    try {
      chmodSync(path, 0o666);
      if (isDir) rmdirSync(path);
      else unlinkSync(path);
      return true;
    } catch (err) {
      failed += 1;
      if (failed <= 20) console.error(`[safe-remove] 失败 ${path}: ${err && err.code ? err.code : err}`);
      return false;
    }
  }
}

async function removeTree(root) {
  if (!existsSync(root)) {
    console.log(`[safe-remove] 不存在，跳过：${root}`);
    return;
  }
  // 栈元素：{ path, visited }；visited=true 表示子项已处理，可以删目录本身。
  const stack = [{ path: root, visited: false }];
  while (stack.length > 0) {
    const cur = stack.pop();
    let st;
    try {
      st = lstatSync(cur.path);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || st.isFile()) {
      if (tryRemove(cur.path, false)) files += 1;
      await tick();
      continue;
    }
    if (!cur.visited) {
      stack.push({ path: cur.path, visited: true });
      let names;
      try {
        names = readdirSync(cur.path);
      } catch {
        continue;
      }
      for (const name of names) stack.push({ path: cur.path + sep + name, visited: false });
      continue;
    }
    if (tryRemove(cur.path, true)) dirs += 1;
    await tick();
  }
}

for (const t of targets) {
  let paths = [t];
  if (contentsOnly) {
    paths = [];
    if (existsSync(t)) {
      try {
        for (const name of readdirSync(t)) paths.push(t + sep + name);
      } catch (err) {
        console.error(`[safe-remove] 无法读取目录 ${t}: ${err && err.code ? err.code : err}`);
      }
    } else {
      console.log(`[safe-remove] 不存在，跳过：${t}`);
    }
  }
  for (const p of paths) {
    console.log(`[safe-remove] 开始：${p}`);
    await removeTree(p);
  }
}

const sec = ((Date.now() - started) / 1000).toFixed(1);
console.log(`[safe-remove] 完成：删除 ${files} 个文件、${dirs} 个目录，失败 ${failed}，用时 ${sec}s`);
process.exit(failed > 0 ? 1 : 0);
