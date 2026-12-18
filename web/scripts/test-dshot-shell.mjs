/**
 * PX4 dshot 模块 nsh 用法识别单测：新旧固件用法块分类（v1.18 modern / v1.17 / v1.16 / 无用法块 / 流式截断）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { detectDshotShellCaps, isModernDshotShell, emptyDshotShellCaps } from '../src/studio/dshotShell.ts';

const MODERN = `dshot esc_info -m 1
WARN  [dshot] unrecognized flag
Usage: dshot <command> [arguments...]
Commands:
  start
  telemetry     Enable Telemetry on a UART
   -d <val>    UART device
  values: <device>
  [-x]        Swap RX/TX pins
  stop
  status        print status info
nsh> `;

const V116 = `Usage: dshot <command> [arguments...]
Commands:
  start
  telemetry     Enable Telemetry on a UART
   -d <val>    UART device
  reverse       Reverse motor direction
   -m <val>    Motor index (1-based, default=all)
  save          Save current settings
  beep1         Send Beep pattern 1
  esc_info      Request ESC information
   -m <val>    Motor index (1-based)
  stop
  status        print status info
nsh> `;

const V117 = `Usage: dshot <command> [arguments...]
Commands:
  start
  telemetry     Enable Telemetry on a UART
   -d <val>    UART device
  reverse       Reverse motor direction
   -m <val>    Motor index (1-based, default=all)
  normal        Normal motor direction
  stop
  status        print status info
nsh> `;

test('v1.18 用法块：只识别出 start/telemetry/stop/status，无旧子命令', () => {
  const caps = detectDshotShellCaps(MODERN);
  assert.deepEqual(caps, { detected: true, legacyCommands: false, escInfo: false, status: true });
  assert.equal(isModernDshotShell(caps), true);
});

test('v1.16 用法块：含 reverse/beep1/esc_info', () => {
  const caps = detectDshotShellCaps(V116);
  assert.equal(caps.detected, true);
  assert.equal(caps.legacyCommands, true);
  assert.equal(caps.escInfo, true);
  assert.equal(caps.status, true);
  assert.equal(isModernDshotShell(caps), false);
});

test('v1.17 用法块：有 reverse/normal 但不再列出 esc_info', () => {
  const caps = detectDshotShellCaps(V117);
  assert.equal(caps.detected, true);
  assert.equal(caps.legacyCommands, true);
  assert.equal(caps.escInfo, false);
  assert.equal(isModernDshotShell(caps), false);
});

test('没有用法块 / 空文本 / 流式中途：保持未识别', () => {
  assert.deepEqual(detectDshotShellCaps(''), emptyDshotShellCaps());
  assert.equal(detectDshotShellCaps('dshot status\nINFO [dshot] ok\nnsh> ').detected, false);
  const partial = MODERN.slice(0, MODERN.indexOf('stop'));
  assert.equal(detectDshotShellCaps(partial).detected, false);
  assert.equal(isModernDshotShell(emptyDshotShellCaps()), false);
});

test('取最后一次 Usage 块（旧输出后出现新用法块时以新为准）', () => {
  const combined = V116 + '\ndshot beep1 -m 1\n' + MODERN;
  const caps = detectDshotShellCaps(combined);
  assert.equal(caps.detected, true);
  assert.equal(caps.legacyCommands, false);
  assert.equal(caps.escInfo, false);
  assert.equal(isModernDshotShell(caps), true);
});
