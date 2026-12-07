<script lang="ts">
  /**
   * 把字符串里的 `**粗体**` 渲染成 <strong>。**只支持这一种标记**。
   *
   * 为什么需要它：面板定义与提示文案里到处写了 `**重点**`，
   * 但 Svelte 模板默认按纯文本渲染——**星号会原样显示出来**。
   *
   * **不用 `{@html}`**：那个要用 innerHTML，eslint 会报 XSS 风险，
   * 而且为了渲染一个粗体就去拼 HTML 本来就没必要。
   * 改成把字符串切成若干段，逐段决定包不包 <strong>——
   * 全程走文本节点，注入不进来。
   *
   * 为什么只支持粗体：这些文案都很短，标题/列表/链接在这么窄的提示条里没有意义。
   */
  let { text }: { text: string } = $props();

  interface Seg {
    text: string;
    bold: boolean;
  }

  const segments = $derived(split(text));

  function split(s: string): Seg[] {
    const out: Seg[] = [];
    const re = /\*\*(.+?)\*\*/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) out.push({ text: s.slice(last, m.index), bold: false });
      out.push({ text: m[1]!, bold: true });
      last = m.index + m[0].length;
    }
    if (last < s.length) out.push({ text: s.slice(last), bold: false });
    return out;
  }
</script>

<!-- 用法：<InlineMd text={someString} /> -->
{#each segments as seg, i (i)}{#if seg.bold}<strong>{seg.text}</strong>{:else}{seg.text}{/if}{/each}

<style>
  /* 深色背景上 font-weight:bold 会糊，用亮一档 + 600 更清楚 */
  strong {
    color: inherit;
    font-weight: 600;
    filter: brightness(1.28);
  }
</style>
