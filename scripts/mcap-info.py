#!/usr/bin/env python3
"""检查一个 MCAP 文件的结构与内容（不依赖 mcap CLI）。

为什么不用 `mcap info`：Python 的 `mcap` 包**没有** `-m` 入口，
`python -m mcap` 会报 "No module named mcap.__main__"。
这个脚本直接用 `mcap.reader` API，等价于 `mcap info` + `mcap cat | head`。

用法：
    python scripts/mcap-info.py <file.mcap> [--n 5] [--json]

依赖：pip install mcap
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone

try:
    from mcap.reader import make_reader
except ImportError:  # pragma: no cover
    sys.exit("缺少依赖：pip install mcap")


def ts_ns_to_iso(ns: int) -> str:
    return datetime.fromtimestamp(ns / 1e9, tz=timezone.utc).isoformat()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("path")
    ap.add_argument("--n", type=int, default=5, help="每条通道最多打印几条（默认 5）")
    ap.add_argument("--json", action="store_true", help="以 JSON 输出（便于 CI 断言）")
    args = ap.parse_args()

    with open(args.path, "rb") as f:
        reader = make_reader(f)
        summary = reader.get_summary()
        stats = summary.statistics if summary else None
        channels = list(summary.channels.values()) if summary and summary.channels else []
        schemas = list(summary.schemas.values()) if summary and summary.schemas else []

        result = {
            "path": args.path,
            "message_count": stats.message_count if stats else None,
            "channel_message_counts": (
                {str(k): v for k, v in stats.channel_message_counts.items()} if stats else {}
            ),
            "channels": [
                {
                    "id": c.id,
                    "topic": c.topic,
                    "message_encoding": c.message_encoding,
                    "schema_id": c.schema_id,
                }
                for c in channels
            ],
            "schemas": [{"id": s.id, "name": s.name, "encoding": s.encoding} for s in schemas],
            "samples": {},
        }

        per_channel: dict[str, int] = {}
        first: dict[str, int] = {}
        last: dict[str, int] = {}
        for _schema, channel, message in reader.iter_messages():
            topic = channel.topic
            per_channel[topic] = per_channel.get(topic, 0) + 1
            first.setdefault(topic, message.log_time)
            last[topic] = message.log_time
            samples = result["samples"].setdefault(topic, [])
            if len(samples) < args.n:
                try:
                    samples.append(json.loads(message.data))
                except Exception:
                    samples.append({"__raw_len": len(message.data)})

        result["per_channel"] = per_channel
        result["time_range"] = {
            t: {"first": ts_ns_to_iso(first[t]), "last": ts_ns_to_iso(last[t])} for t in first
        }

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 0

    print(f"文件: {result['path']}")
    print(f"消息总数: {result['message_count']}")
    print(f"通道数: {len(result['channels'])}  schema 数: {len(result['schemas'])}")
    for c in result["channels"]:
        n = per_channel.get(c["topic"], 0)
        rng = result["time_range"].get(c["topic"], {})
        print(f"  [{c['id']}] {c['topic']}  encoding={c['message_encoding']}  msgs={n}")
        if rng:
            print(f"      {rng['first']} → {rng['last']}")
    for topic, samples in result["samples"].items():
        print(f"--- {topic} 前 {len(samples)} 条 ---")
        for s in samples:
            line = json.dumps(s, ensure_ascii=False)
            print("   " + (line[:300] + "…" if len(line) > 300 else line))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
