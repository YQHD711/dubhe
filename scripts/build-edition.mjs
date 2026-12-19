#!/usr/bin/env node
/**
 * RGCS 三档发行版构建脚本（Node ESM，无第三方依赖）。
 *
 * 用法：node scripts/build-edition.mjs <core|standard|extended> [--web-only] [--rust-only]
 *
 * 唯一真源是仓库根 editions.json：
 *   1. 前端：在 web/ 下以 VITE_EDITION=<id> 执行 pnpm exec vite build（产出 web/dist）
 *   2. 后端：在仓库根执行 cargo build -p gcsd --no-default-features --features edition-<id>
 *      （产出 target/debug/gcsd.exe，非 Windows 为 target/debug/gcsd）
 *
 * --web-only 只构建前端，--rust-only 只构建后端。两个开关都传时视为用法错误。
 * 环境变量原样传递（包括 RGCS_SOURCEMAP=1 时额外产出 sourcemap；默认不产出）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const webDir = join(repoRoot, "web");
const manifestPath = join(repoRoot, "editions.json");

const USAGE =
  "用法：node scripts/build-edition.mjs <core|standard|extended> [--web-only] [--rust-only]";

function fail(message, code = 1) {
  console.error("[build-edition] " + message);
  process.exit(code);
}

const rawArgs = process.argv.slice(2);
if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

let id = null;
let webOnly = false;
let rustOnly = false;
const unknown = [];
for (const arg of rawArgs) {
  if (arg === "--web-only") webOnly = true;
  else if (arg === "--rust-only") rustOnly = true;
  else if (arg.startsWith("-")) unknown.push(arg);
  else if (id === null) id = arg;
  else unknown.push(arg);
}
if (unknown.length > 0)
  fail("无法识别的参数：" + unknown.join(" ") + "\n" + USAGE);
if (id === null) fail("缺少发行版 id\n" + USAGE);
if (webOnly && rustOnly) fail("--web-only 与 --rust-only 只能选一个\n" + USAGE);

let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (err) {
  fail("读取或解析 editions.json 失败：" + String(err));
}
const editions = Array.isArray(manifest.editions) ? manifest.editions : [];
const ids = editions.map((e) => e && e.id).filter((v) => typeof v === "string");
if (!ids.includes(id)) {
  fail('未知发行版 "' + id + '"，editions.json 中可选：' + ids.join(", "));
}

const env = { ...process.env, VITE_EDITION: id };
const isWin = process.platform === "win32";

function run(command, args, cwd) {
  console.log(
    "[build-edition] $ " +
      command +
      " " +
      args.join(" ") +
      "  (cwd: " +
      cwd +
      ")",
  );
  // Windows 上 pnpm / cargo 是 .cmd 包装，需要 shell 才能解析；整条命令以字符串传入，避免 Node 26 的 DEP0190。
  const result = isWin
    ? spawnSync([command, ...args].join(" "), {
        cwd,
        env,
        stdio: "inherit",
        shell: true,
      })
    : spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.error) fail("启动 " + command + " 失败：" + String(result.error));
  if (result.status !== 0) {
    fail(
      command +
        " " +
        args.join(" ") +
        " 退出码 " +
        String(result.status ?? result.signal),
    );
  }
}

const webDist = join(webDir, "dist");
const rustBin = join(repoRoot, "target", "debug", isWin ? "gcsd.exe" : "gcsd");

if (!rustOnly) {
  console.log(
    "[build-edition] 前端：VITE_EDITION=" + id + " pnpm exec vite build",
  );
  run("pnpm", ["exec", "vite", "build"], webDir);
  console.log(
    "[build-edition] 前端产物：" +
      webDist +
      (existsSync(join(webDist, "index.html")) ? "" : "（未找到 index.html）"),
  );
} else {
  console.log("[build-edition] 已跳过前端（--rust-only）");
}

if (!webOnly) {
  console.log(
    "[build-edition] 后端：cargo build -p gcsd --no-default-features --features edition-" +
      id,
  );
  run(
    "cargo",
    [
      "build",
      "-p",
      "gcsd",
      "--no-default-features",
      "--features",
      "edition-" + id,
    ],
    repoRoot,
  );
  console.log(
    "[build-edition] 后端产物：" +
      rustBin +
      (existsSync(rustBin) ? "" : "（未找到，构建可能输出到其它 target 目录）"),
  );
} else {
  console.log("[build-edition] 已跳过后端（--web-only）");
}

console.log("");
console.log("[build-edition] 完成：发行版 " + id);
if (!rustOnly) console.log("  web/dist      -> " + webDist);
if (!webOnly) console.log("  gcsd 可执行文件 -> " + rustBin);
