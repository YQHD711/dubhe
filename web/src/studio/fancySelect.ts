/**
 * 把页面里所有原生 `<select>` 换成自绘下拉。
 *
 * **为什么是全局增强器，而不是逐个组件改**：
 * 全仓 37 处 select，散在 16 个面板里，逐个换既容易漏，也会让"新加一个面板"
 * 又退回原生控件。Android WebView 弹出的是系统列表 —— 字体比界面大一圈、
 * 配色跟着系统走（浅色主题下是一张白卡），在地面站这种全深色屏上非常刺眼；
 * 而原生弹窗的样式**不受页面 CSS 控制**，只能自己画。
 *
 * 做法：对每个 select 隐藏它、在它旁边插一个同尺寸的按钮，点按钮弹自绘列表，
 * 选完写回 select.value 并派发 change —— **面板里的绑定逻辑一行都不用动**
 * （Svelte 的 bind:value 和 onchange 都是监听 change 事件）。
 *
 * 几个刻意保留的细节：
 *   - 按钮继承 select 的 class，所以 .mini / .src / .lpin 这些尺寸规则照旧生效；
 *   - optgroup 渲染成分组标题（预设列表就靠它分"飞行操作 / 装机与校准…"）；
 *   - 列表行高 40 px —— 手指点得中，比系统列表的 48 px 更紧凑一点；
 *   - 值可能被程序改写（切预设、载入布局、参数回读），所以按钮文字每 300 ms
 *     对一次 selectedIndex 的文本，变了才重绘（比较字符串，成本可以忽略）。
 */

const HIDDEN = 'fsel-hidden';
const READY = 'data-fsel';

let installed = false;

function ensureStyle(): void {
  if (document.getElementById('fsel-style') !== null) return;
  const style = document.createElement('style');
  style.id = 'fsel-style';
  style.textContent = `
    select.${HIDDEN} { display: none !important; }
    .fsel-btn {
      font: inherit;
      font-size: 12px;
      color: #c9d7e2;
      background: #0d1922;
      border: 1px solid #1e2e3d;
      border-radius: 5px;
      padding: 2px 8px;
      min-height: 26px;
      min-width: 56px;
      max-width: 100%;
      text-align: left;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .fsel-btn:hover { border-color: #2b3d4f; }
    /* 顶栏的预设选择：够放下"参数与备份"，但不再像原来那样拉到 260 px */
    .fsel-btn.sel { min-width: 150px; max-width: 210px; height: 26px; }
    /* 地图工具栏的图源：名字很长（"Esri 混合（影像 + 边界地名）（混合）"），截断即可 */
    .fsel-btn.src { max-width: 210px; }
    .fsel-btn:disabled { opacity: 0.5; cursor: default; }
    .fsel-btn.fsel-empty { color: #5d7486; }
    .fsel-backdrop {
      position: fixed; inset: 0; z-index: 9000;
      border: 0; padding: 0; margin: 0; background: #0007; cursor: default;
    }
    .fsel-pop {
      position: fixed; z-index: 9001;
      width: min(340px, calc(100vw - 40px));
      max-height: 62vh;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 6px;
      border-radius: 10px;
      border: 1px solid #24455f;
      background: #0c1822f2;
      box-shadow: 0 16px 48px #000c;
      backdrop-filter: blur(6px);
      display: flex; flex-direction: column; gap: 2px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .fsel-gh {
      padding: 6px 8px 3px;
      font-size: 10px; letter-spacing: 0.06em; color: #5d7486;
    }
    .fsel-opt {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      width: 100%; min-height: 40px; padding: 8px 10px;
      font: inherit; font-size: 13px; text-align: left;
      color: #c9d7e2; background: transparent;
      border: 1px solid transparent; border-radius: 6px; cursor: pointer;
    }
    .fsel-opt:hover { background: #143040; }
    .fsel-opt.on { color: #05130b; background: #35d07f; font-weight: 600; }
    .fsel-opt:disabled { color: #4d6373; cursor: default; }
    .fsel-opt .fsel-tick { color: inherit; }
  `;
  document.head.appendChild(style);
}

interface Entry {
  select: HTMLSelectElement;
  btn: HTMLButtonElement;
  lastLabel: string;
  lastIndex: number;
}

const entries = new Set<Entry>();
let current: { entry: Entry; backdrop: HTMLButtonElement; pop: HTMLDivElement } | null = null;

function labelOf(select: HTMLSelectElement): string {
  const opt = select.selectedIndex >= 0 ? select.options[select.selectedIndex] : undefined;
  return (opt?.text ?? '').trim();
}

function syncButton(entry: Entry): void {
  const label = labelOf(entry.select);
  const idx = entry.select.selectedIndex;
  if (label === entry.lastLabel && idx === entry.lastIndex) return;
  entry.lastLabel = label;
  entry.lastIndex = idx;
  entry.btn.textContent = label === '' ? '—' : label;
  entry.btn.classList.toggle('fsel-empty', label === '');
  entry.btn.disabled = entry.select.disabled;
}

function close(): void {
  if (current === null) return;
  current.backdrop.remove();
  current.pop.remove();
  current = null;
}

function placePop(entry: Entry, pop: HTMLDivElement): void {
  const r = entry.btn.getBoundingClientRect();
  const margin = 8;
  const width = Math.min(340, window.innerWidth - 40);
  pop.style.width = width + 'px';
  // 左边与按钮对齐，但不出屏
  const left = Math.min(Math.max(margin, r.left), window.innerWidth - width - margin);
  pop.style.left = left + 'px';
  // 优先弹在按钮下方；下面放不下就翻到上方
  pop.style.top = '0px';
  pop.style.visibility = 'hidden';
  const h = Math.min(pop.scrollHeight || 260, window.innerHeight * 0.62);
  const below = window.innerHeight - r.bottom - margin;
  const above = r.top - margin;
  let top: number;
  if (below >= Math.min(h, 160) || below >= above) {
    top = Math.min(r.bottom + 4, window.innerHeight - margin - h);
  } else {
    top = Math.max(margin, r.top - h - 4);
  }
  pop.style.top = Math.max(margin, top) + 'px';
  pop.style.maxHeight = h + 'px';
  pop.style.visibility = '';
}

function open(entry: Entry): void {
  close();
  const select = entry.select;
  const pop = document.createElement('div');
  pop.className = 'fsel-pop';
  pop.setAttribute('role', 'listbox');

  let rendered = 0;
  const addOption = (opt: HTMLOptionElement): void => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fsel-opt' + (opt.selected ? ' on' : '');
    b.disabled = opt.disabled;
    b.setAttribute('role', 'option');
    b.setAttribute('aria-selected', String(opt.selected));
    const span = document.createElement('span');
    span.textContent = opt.text;
    b.appendChild(span);
    if (opt.selected) {
      const tick = document.createElement('span');
      tick.className = 'fsel-tick';
      tick.textContent = '✓';
      b.appendChild(tick);
    }
    b.addEventListener('click', () => {
      select.value = opt.value;
      // Svelte 的 bind:value 与 onchange 都是监听这个事件
      select.dispatchEvent(new Event('change', { bubbles: true }));
      syncButton(entry);
      close();
      entry.btn.focus();
    });
    pop.appendChild(b);
    rendered++;
  };

  for (const child of Array.from(select.children)) {
    if (child instanceof HTMLOptGroupElement) {
      const gh = document.createElement('div');
      gh.className = 'fsel-gh';
      gh.textContent = child.label;
      pop.appendChild(gh);
      for (const o of Array.from(child.children)) {
        if (o instanceof HTMLOptionElement) addOption(o);
      }
    } else if (child instanceof HTMLOptionElement) {
      addOption(child);
    }
  }

  if (rendered === 0) {
    const empty = document.createElement('div');
    empty.className = 'fsel-gh';
    empty.textContent = '（暂无可选项）';
    pop.appendChild(empty);
  }

  const backdrop = document.createElement('button');
  backdrop.type = 'button';
  backdrop.className = 'fsel-backdrop';
  backdrop.setAttribute('aria-label', '关闭');
  backdrop.addEventListener('click', () => close());

  document.body.appendChild(backdrop);
  document.body.appendChild(pop);
  placePop(entry, pop);
  current = { entry, backdrop, pop };

  const on = pop.querySelector<HTMLButtonElement>('.fsel-opt.on');
  on?.scrollIntoView({ block: 'nearest' });
}

function enhance(select: HTMLSelectElement): void {
  if (select.hasAttribute(READY)) return;
  if (select.multiple || select.size > 1) return; // 多选/列表式不动：那不是"下拉"
  select.setAttribute(READY, '1');
  ensureStyle();

  const btn = document.createElement('button');
  btn.type = 'button';
  // 继承原 select 的 class：.mini / .src / .lpin 这些尺寸规则于是照旧生效
  btn.className = ('fsel-btn ' + select.className).trim();
  btn.title = select.title;
  btn.disabled = select.disabled;
  btn.setAttribute('aria-haspopup', 'listbox');

  const entry: Entry = { select, btn, lastLabel: '', lastIndex: -2 };
  syncButton(entry);

  btn.addEventListener('click', () => {
    if (current?.entry === entry) close();
    else open(entry);
  });

  select.classList.add(HIDDEN);
  select.after(btn);
  entries.add(entry);

  // 选项被重新渲染（#each 换数据）时，按钮文字要跟着变
  const mo = new MutationObserver(() => syncButton(entry));
  mo.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'title'] });
}

function scan(): void {
  for (const el of Array.from(document.querySelectorAll<HTMLSelectElement>('select:not([' + READY + '])'))) {
    enhance(el);
  }
}

/** 入口：挂上全局扫描 + 定时对字 */
export function startFancySelect(): void {
  if (installed) return;
  installed = true;
  scan();
  // 面板是动态挂载的（切预设、拆分布局），所以要盯着 DOM
  const domMo = new MutationObserver(() => scan());
  domMo.observe(document.body, { childList: true, subtree: true });

  // 值可能被程序改写（切预设、读回参数），定时对一次文字
  window.setInterval(() => {
    for (const e of entries) {
      if (e.select.isConnected) syncButton(e);
    }
  }, 300);

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') close();
  });
  window.addEventListener('resize', () => close());
}
