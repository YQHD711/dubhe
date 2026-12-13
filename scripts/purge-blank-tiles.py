#!/usr/bin/env python3
"""扫瓦片缓存，把上游的「此处无数据」占位图换成 .empty 标记。

判据与 crates/server/src/tiles.rs 的 looks_blank 完全一致：
    缩到 32x32、按 4 bit/通道量化 -> 主色占比 >= 90% 且 色数 <= 6

为什么需要它：早期版本把占位图当正常瓦片存进了磁盘（Esri 的
"Map data not yet available"、Bing 的纯色块）。升级后服务端不会再犯，
但**已经落盘的不会自己消失**；而且 WebView2 的 HTTP 缓存里还有一份副本，
清完这里还要清一次浏览器缓存（或等它过期）。

用法：
    python scripts/purge-blank-tiles.py <tiles 目录>            # 干跑，只统计
    python scripts/purge-blank-tiles.py <tiles 目录> --apply    # 删图 + 写 .empty

依赖 Pillow。Windows 上 tiles 目录通常是
    %APPDATA%\\com.rgcs.gcs\\data\\tiles
"""

import json
import sys
from collections import Counter
from pathlib import Path

from PIL import Image

# 与 Rust 侧 looks_blank 保持同步
TOP_RATIO_MIN = 90   # 主色占比下限（%）
COLOR_MAX = 6        # 量化色数上限


def is_blank(path: Path) -> bool:
    im = Image.open(path).convert('RGB').resize((32, 32))
    q = Counter(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4) for (r, g, b) in im.getdata())
    top = max(q.values())
    return top * 100 >= 32 * 32 * TOP_RATIO_MIN and len(q) <= COLOR_MAX


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    root = Path(sys.argv[1])
    apply = '--apply' in sys.argv
    stats = {'scanned': 0, 'blank': 0, 'deleted': 0, 'marked': 0, 'errors': 0}
    per_site: Counter = Counter()
    for p in root.rglob('*'):
        if not p.is_file() or p.suffix.lower() not in ('.png', '.jpg', '.jpeg', '.webp'):
            continue
        # 叠加层（<y>.ro.png）跳过：注记层大面积透明是正常语义，不是「无数据」。
        # 与 crates/server/src/tiles.rs 里 `!overlay && looks_blank(..)` 保持一致。
        if '.ro.' in p.name:
            continue
        stats['scanned'] += 1
        try:
            blank = is_blank(p)
        except Exception as e:
            stats['errors'] += 1
            print('SKIP', p, e)
            continue
        if not blank:
            continue
        stats['blank'] += 1
        per_site[p.relative_to(root).parts[0]] += 1
        if not apply:
            continue
        stem = p.name
        for ext in ('.png', '.jpg', '.jpeg', '.webp'):
            if stem.lower().endswith(ext):
                stem = stem[: -len(ext)]
                break
        # 与 tiles.rs 的 blank_path 同一命名：<y>.empty / <y>.ro.empty
        p.with_name(stem + '.empty').write_bytes(b'')
        stats['marked'] += 1
        p.unlink()
        stats['deleted'] += 1
    print(json.dumps(stats, ensure_ascii=False))
    if per_site:
        print('每源:', dict(sorted(per_site.items())))
    if not apply and stats['blank'] > 0:
        print('干跑结束。确认无误后加 --apply 真正删除。')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
