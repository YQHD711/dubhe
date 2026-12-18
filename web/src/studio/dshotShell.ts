/**
 * PX4 `dshot` 模块 nsh 命令集识别（纯函数，便于单测）。
 *
 * 不同 PX4 版本的 `dshot` 模块提供的子命令不同：
 *   - PX4 ≤ 1.16：start / telemetry / stop / status + reverse / normal / save /
 *     3d_on / 3d_off / beep1..5 / esc_info（1.17 起 print_usage 不再列出 esc_info）
 *   - PX4 1.17：仍有 reverse / normal / save / 3d_on / 3d_off / beep1..5，但已移除 esc_info
 *   - PX4 ≥ 1.18（含 main）：只剩 start / telemetry / stop / status
 *
 * 当用户误用旧子命令时，模块会打印 `WARN [dshot] unrecognized flag`（或
 * `unknown command`）并输出 `Usage: dshot <command> [arguments...]` 用法块。
 * 前端解析这段用法块，就能判断当前固件是否还支持旧子命令，从而禁用失效按钮并给出正确指引。
 */

export interface DshotShellCaps {
  /** 在 console 文本中看到过可完整识别的 `Usage: dshot` 用法块 */
  detected: boolean;
  /** 支持旧版电调命令子命令（reverse / normal / save / 3d_on / 3d_off / beep1..5） */
  legacyCommands: boolean;
  /** 支持 `dshot esc_info`（PX4 ≤ 1.16） */
  escInfo: boolean;
  /** 用法块包含 start / telemetry / stop / status 四个基础子命令 */
  status: boolean;
}

const EMPTY_CAPS: DshotShellCaps = {
  detected: false,
  legacyCommands: false,
  escInfo: false,
  status: false
};

const LEGACY_CMD_RE = /^(reverse|normal|save|3d_on|3d_off|beep[1-5])(\s|$)/;
const BASE_CMD_RE = /^(start|telemetry|stop|status)(\s|$)/;

export function emptyDshotShellCaps(): DshotShellCaps {
  return { ...EMPTY_CAPS };
}

/** 从 PX4 shell 文本中识别 `dshot` 模块的命令集；看不到完整用法块时返回 detected:false */
export function detectDshotShellCaps(text: string): DshotShellCaps {
  if (!text) return emptyDshotShellCaps();
  const idx = text.lastIndexOf('Usage: dshot');
  if (idx < 0) return emptyDshotShellCaps();
  let block = text.slice(idx);
  // 用法块到下一个 nsh 提示符（或 msgh / px4 提示符）为止；没有提示符则取到文本结尾
  const prompt = block.search(/\n\s*(?:nsh>|msh>|px4>)/);
  if (prompt >= 0) block = block.slice(0, prompt);

  let legacyCommands = false;
  let escInfo = false;
  const seen = new Set<string>();
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    if (line === 'esc_info' || /^esc_info(\s|$)/.test(line)) {
      escInfo = true;
      continue;
    }
    const legacy = LEGACY_CMD_RE.exec(line);
    if (legacy !== null) {
      legacyCommands = true;
      continue;
    }
    const base = BASE_CMD_RE.exec(line);
    if (base !== null) seen.add(base[1]);
  }

  if (legacyCommands || escInfo) {
    return { detected: true, legacyCommands, escInfo, status: seen.has('status') };
  }
  // 新固件用法块：必须完整看到 start / telemetry / stop / status 才判定，避免流式输出中途误判
  if (seen.has('start') && seen.has('telemetry') && seen.has('stop') && seen.has('status')) {
    return { detected: true, legacyCommands: false, escInfo: false, status: true };
  }
  return emptyDshotShellCaps();
}

/** 已识别为新版 PX4（≥ 1.18）：dshot 模块只剩 start / telemetry / stop / status */
export function isModernDshotShell(caps: DshotShellCaps): boolean {
  return caps.detected && !caps.legacyCommands && !caps.escInfo;
}
