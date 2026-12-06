// 把 Mission Planner 的 ParameterMetaData.xml 转成本项目用的 apm.pdef.xml 格式。
//
// 为什么需要：我们现有的 data/apm.pdef.xml 只有 6092 个参数，
// 而 MP 那份有 18586 个——SERIAL* / SR*_* / EK3_* 这些常见的调参项，
// 我们那份里**一个都没有**（实测 grep 全 0）。
//
// 两种格式：
//   MP:   <Params><ArduCopter2><PARAM><DisplayName/><Description/><Range/><Units/>
//         <Increment/><Values/><Bitmask/><User/></PARAM></ArduCopter2></Params>
//   我们: <paramfile><vehicles><parameters name="ArduCopter">
//         <param humanName name="ArduCopter:PARAM" documentation user><field name="X">v</field></param>
//
// 只做这一个方向的转换。反向不做——我们的格式信息更少。
//
// 用法：node scripts/convert-mp-metadata.mjs <MP的XML> [输出路径]

import { readFileSync, writeFileSync } from 'node:fs';

const src = process.argv[2];
const out = process.argv[3] || 'data/apm.pdef.xml';
if (!src) {
  console.error('用法: node scripts/convert-mp-metadata.mjs <MP的ParameterMetaData.xml> [输出]');
  process.exit(2);
}

const text = readFileSync(src, 'utf8');
const esc = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
// **& 必须最先编码**：否则文本里的 & 会直接进 XML，解析器报
// "entity or character reference not closed"。第一版漏了这一条，改完整个 pdef 都是坏的。
const escAttr = (s) =>
  esc(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

// 取 <ArduCopter2> ... </ArduCopter2> 之间的内容（MP 里按机型分块）
const block = /<ArduCopter2>([\s\S]*?)<\/ArduCopter2>/.exec(text);
if (!block) {
  console.error('没找到 <ArduCopter2> 段');
  process.exit(1);
}
const bodyText = block[1];

// 逐个参数块。参数名只含大写字母/数字/下划线。
const re = /<([A-Z][A-Z0-9_]*)>([\s\S]*?)<\/\1>/g;
const params = [];
let m;
while ((m = re.exec(bodyText)) !== null) {
  const name = m[1];
  const inner = m[2];
  // 跳过嵌套里被我们误捕的（DisplayName 之类不会匹配 [A-Z][A-Z0-9_]* 但保险）
  if (name === 'DisplayName' || name === 'Description') continue;
  const pick = (tag) => {
    const r = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>').exec(inner);
    return r ? esc(r[1].trim()) : null;
  };
  params.push({
    name,
    humanName: pick('DisplayName') ?? name,
    documentation: pick('Description') ?? '',
    user: pick('User') ?? 'Standard',
    units: pick('Units'),
    range: pick('Range'),
    increment: pick('Increment'),
    values: pick('Values'),
    bitmask: pick('Bitmask')
  });
}

console.log('解析到 ' + params.length + ' 个参数');

const lines = [];
lines.push('<?xml version="1.0" encoding="utf-8"?>');
lines.push('<!-- 由 scripts/convert-mp-metadata.mjs 从 Mission Planner 的 ParameterMetaData.xml 转换而来 -->');
lines.push('<!-- 不要手改：改了下次转换会被覆盖。要调整显示层用面板定义里的 bits/label/help 覆盖。 -->');
lines.push('<paramfile>');
lines.push('  <vehicles>');
lines.push('    <parameters name="ArduCopter">');
for (const p of params) {
  const attrs = [
    'humanName="' + escAttr(p.humanName) + '"',
    'name="ArduCopter:' + p.name + '"',
    'documentation="' + escAttr(p.documentation) + '"',
    'user="' + escAttr(p.user) + '"'
  ].join(' ');
  const fields = [];
  if (p.units) fields.push('        <field name="Units">' + escAttr(p.units) + '</field>');
  if (p.range) fields.push('        <field name="Range">' + escAttr(p.range) + '</field>');
  if (p.increment) fields.push('        <field name="Increment">' + escAttr(p.increment) + '</field>');
  // Values/Bitmask 不走 <field>，走下面的 expand() 展开成子元素。
  // **Values/Bitmask 要展开成子元素**，不能留成 "1:a,2:b" 一行。
  // 后端解析的是 ArduPilot 官方 pdef 格式：
  //   <values><value code="1">MAVLink1</value>...</values>
  //   <bitmask><bit code="0">Fast Attitude</bit>...</bitmask>
  // 第一版原样写成了 <field name="Values">，后端解析出来是空数组，
  // 于是界面上所有枚举都显示"无元数据（无法选择）"。
  const expand = (raw, tag, itemTag) => {
    if (!raw) return [];
    const out = ['        <' + tag + '>'];
    // MP 的分隔符是 ","，但值里可能带空格（"1:MAVlink1, 2:MAVLink2"）
    for (const seg of raw.split(',')) {
      const s = seg.trim();
      if (s === '') continue;
      const i = s.indexOf(':');
      if (i <= 0) continue;
      const code = s.slice(0, i).trim();
      const text = s.slice(i + 1).trim();
      if (code === '' || text === '') continue;
      out.push('          <' + itemTag + ' code="' + escAttr(code) + '">' + escAttr(text) + '</' + itemTag + '>');
    }
    out.push('        </' + tag + '>');
    return out.length > 2 ? out : [];
  };
  const valBlock = expand(p.values, 'values', 'value');
  const bitBlock = expand(p.bitmask, 'bitmask', 'bit');

  if (fields.length === 0 && valBlock.length === 0 && bitBlock.length === 0) {
    lines.push('      <param ' + attrs + '/>');
  } else {
    lines.push('      <param ' + attrs + '>');
    lines.push(...fields);
    lines.push(...valBlock);
    lines.push(...bitBlock);
    lines.push('      </param>');
  }
}
lines.push('    </parameters>');
lines.push('  </vehicles>');
lines.push('</paramfile>');

writeFileSync(out, lines.join('\n') + '\n', 'utf8');
console.log('已写入 ' + out);

// 抽查几个关键参数在不在
const check = ['SERIAL0_BAUD', 'SR0_EXTRA1', 'LOG_BITMASK', 'EK3_ENABLE', 'FENCE_TYPE', 'FS_THR_ENABLE'];
console.log('抽查：');
for (const c of check) {
  const found = params.some((p) => p.name === c);
  console.log('  ' + c.padEnd(20) + (found ? '有' : '**无**'));
}
