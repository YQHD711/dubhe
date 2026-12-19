/** 面板组件不得直接依赖其他面板组件；跨面板状态应通过 feed/store 暴露。 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const panels = join(root, 'web/src/studio/panels');
const files = [];
// These are intentional compound panels: the parent only switches among standalone subpanels.
const allowedComposition = new Set([
  'CalibPanel.svelte->AccelCalibPanel.svelte',
  'CalibPanel.svelte->CompassCalibPanel.svelte',
  'FirmwarePanel.svelte->DfuPanel.svelte',
]);

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.svelte')) files.push(path);
  }
}

walk(panels);
const violations = [];
for (const file of files) {
  const src = readFileSync(file, 'utf8');
  for (const match of src.matchAll(/from\s+['"]([^'"]+\.svelte)['"]/g)) {
    const target = resolve(dirname(file), match[1]);
    if (target.startsWith(`${panels}${process.platform === 'win32' ? '\\' : '/'}`)
      && target !== file
      && /Panel\.svelte$/.test(target)
      && !allowedComposition.has(`${file.split(/[\\/]/).at(-1)}->${target.split(/[\\/]/).at(-1)}`)) {
      violations.push(`${relative(root, file)} imports ${relative(root, target)}`);
    }
  }
}

if (violations.length) {
  console.error(`发现面板之间的直接依赖（请移到 studio feed/store 或共享组件）：\n${violations.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`面板边界检查通过（${files.length} 个 Svelte 文件）`);
}
