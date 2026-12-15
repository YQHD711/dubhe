/** 原生分析工具共用：文本导出 / 剪贴板 / .param 解析。 */

export interface ParamLine {
  name: string;
  value: number;
}

/** 解析 `NAME,VALUE` 行（也容忍 = 或空白分隔、注释与空行）；导出始终用 `NAME,VALUE`。 */
export function parseParamText(text: string): ParamLine[] {
  const out: ParamLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('//')) continue;
    const sep = line.includes(',') ? ',' : line.includes('=') ? '=' : null;
    let name = '';
    let valStr = '';
    if (sep !== null) {
      const at = line.indexOf(sep);
      name = line.slice(0, at).trim();
      valStr = line.slice(at + 1).trim();
    } else {
      const m = /^(\S+)\s+([-+0-9.eE]+)$/.exec(line);
      if (!m) continue;
      name = m[1];
      valStr = m[2];
    }
    const value = Number(valStr);
    if (name !== '' && Number.isFinite(value)) out.push({ name, value });
  }
  return out;
}

export function paramTextFromEntries(entries: { name: string; value: number }[]): string {
  return entries.map((e) => `${e.name},${e.value}`).join('\n') + (entries.length > 0 ? '\n' : '');
}

export function downloadText(filename: string, text: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
