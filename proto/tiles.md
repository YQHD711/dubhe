# 瓦片代理与磁盘缓存（`/tile/*`）

> 实现：`crates/server/src/tiles.rs`
> 数据源：`data/providers.yaml`（与前端 `providers.ts` 读同一份）
>
> 这份文档只写**契约**：路径、字段、缓存规则、调度语义。

## 1. 为什么在后端

浏览器里做瓦片缓存有三个平台限制，不是实现水平问题：

| 限制 | 后果 |
|---|---|
| 第三方瓦片不给 `Access-Control-Allow-Origin` | 前端只能拿到 **opaque response**：能显示、能塞进 CacheStorage，但**读不出字节**，无法统计/校验/二次组织 |
| CacheStorage 属于浏览器配额 | 用户清一次浏览器数据就全没了，程序层面没有「保证不丢」的手段 |
| 同源 HTTP/1.1 限制 6 连接 | 一屏 40 张瓦片只能 6 个 6 个地来；优先级调度权在浏览器手里 |

后端没有这三条限制：并发自己定、缓存落磁盘、优先级自己排。

## 2. 取瓦片

```text
GET /tile/{provider}/{z}/{x}/{y}[?ov=1]
```

| 参数 | 说明 |
|---|---|
| `provider` | `data/providers.yaml` 里的 `id` |
| `z` | 0..=22（越界直接 400，不去上游） |
| `x`,`y` | 必须在 `0..2^z` 内（同样 400） |
| `ov=1` | 叠加层（混合图的透明注记）。源没有 `overlay_template` 时 404 |

**前端只交标准 xyz**。子域 `{1-4}`、`tile_scheme: tms` 的 y 翻转、必应的 `{quadkey}`
全在后端填。坐标系差异只存在一处，不可能出现「两边各翻一次」的偏移。

响应头：

```text
Content-Type: image/png | image/jpeg | image/webp
Cache-Control: public, max-age=604800, immutable
```

命中磁盘是**几毫秒**（实测 5~8 ms，含进程内读取）；未命中要等上游，实测 57~160 ms。

失败回 502 + `max-age=30`：浏览器 30 秒内不再问同一张，避免对着坏链接疯狂重试。

### 2.1 「此处无数据」回 404（不是 200 + 灰图）

上游对**没有覆盖**的区域不返回错误码，而是回 200 + 一张写着
`Map data not yet available` 的灰底占位图（Esri），或一张纯色块（Bing 的
`#f0e0e0`）。把它当正常瓦片存下来有两个后果：界面上是一片灰块；而且**永久缓存**
（命中磁盘就不再回源）。

所以下载时先判一次内容（`looks_blank`）：

> 缩到 32×32、按 4 bit/通道量化后统计 —— **主色占比 ≥ 90% 且 色数 ≤ 6**。

命中则**不落盘**，改在同一个位置写一个 0 字节的 `<y>.empty` 标记，并回 **404**。
404 是给前端的「这一格没图」信号：`web/src/render/map.ts` 的父层兜底会退回
z-1 / z-2 / z-3 找一张已解码的父瓦片**放大铺上** —— 分辨率低一点，但不是灰块。

实测判据的余量（同一批 3262 张缓存，见 `docs/PITFALLS.md` E11）：

| 样本 | 主色占比 | 量化色数 | 判定 |
|---|---|---|---|
| Esri 占位图 | 94.3% | 3 | 无数据 |
| Bing 纯色块（159 B） | 100% | 1 | 无数据 |
| 城区卫星图 | 16.3% | 96 | 有数据 |
| 海面卫星图 | 29.2% | 97 | 有数据 |
| 高德路网（白底） | 76.2% | 25 | 有数据 |

标记文件与瓦片同 TTL：过期后重新回源问一次（万一那块地方后来补了数据），
有数据就把标记撤掉。`/tiles/stats` 的 `blank` 计数就是「上游承认没数据」的次数，
`total` 里不含 `.empty`（它不是瓦片）。

## 3. 缓存布局

```text
data/tiles/<provider>/<z>/<x>/<y>.<ext>       底图
data/tiles/<provider>/<z>/<x>/<y>.ro.<ext>    叠加层（ro = raster overlay）
data/tiles/<provider>/<z>/<x>/<y>.empty       「此处无数据」标记（0 字节，见 2.1）
data/tiles/.epoch                             手动刷新标记
```

`ext` 取自上游 URL 的扩展名（png/jpg/webp），只用来回 `Content-Type`。

这个布局本身就是「按来源 × 分辨率 × 区域」：目录层级就是这三个维度。
清某个源、清某个等级都只是删一棵子树。

## 4. 新鲜度与更新

| 机制 | 行为 |
|---|---|
| TTL | 14 天。**stale-while-revalidate**：先返回旧图，同时后台重下，用户看不到空窗 |
| `POST /tiles/refresh` | 刷新 `.epoch` 的 mtime，比它旧的文件视为过期（不清空） |
| `POST /tiles/clear` | 删除所有源目录，返回删掉的张数 |
| 上游返回非 `image/*` | **拒绝落盘**。很多 CDN 的错误页是 200 + HTML，存下来就是一张长期有效的坏图 |
| 上游返回占位图 | **拒绝落盘**，写 `.empty` 标记并回 404（见 2.1）。灰块一刻都不该进缓存 |

写盘用「临时文件 + rename」：并发下两个请求同时写同一个 `y.png` 会写出半截 PNG，
而半截 PNG 会被长期缓存成「图裂」。

## 5. 优先级调度（预取）

```json
POST /tiles/prefetch
{ "provider": "amap-road", "z": 16, "tiles": [[53980, 24832, 0], [53981, 24832, 12]] }
```

`tiles` 每项是 `[x, y, priority]`，**priority 越小越急**，由渲染层按「瓦片中心到屏幕中心的距离」
算出来（0 = 正中，100 ≈ 屏幕对角）。后端按 priority 排序后并发下载。

要点：

* 一次最多 128 张；超出部分忽略；
* 队列满时 `try_send` 直接丢 —— 预取是可选优化，**不能把正常取图拖慢**；
* 与 `GET /tile/*` 共用同一个信号量（16 许可），所以预取只填空档；
* 预取**不返回图片**：图片仍走 `GET /tile/*`，浏览器看到的是普通 img 请求。

## 6. 统计

```json
GET /tiles/stats
{
  "total": 67, "bytes": 1196681,
  "sources": [
    { "site": "esri-world-imagery", "tiles": 61,
      "levels": [{ "z": 16, "tiles": 37 }, { "z": 17, "tiles": 16 }] }
  ],
  "hits": 1, "misses": 33, "failed": 2, "prefetched": 43
}
```

`hits/misses/failed/prefetched` 是**本次进程**的累计值（原子计数，重启归零）；
`total/bytes/sources` 是磁盘现状。

## 7. 并发模型

* 下载：`Semaphore(16)`。16 是「比浏览器同源 6 条高、又不至于被 CDN 限速」的位置。
* HTTP 连接：**全进程一个 `ureq::Agent`**（带连接池）。
  早期每张瓦片新建 Agent，等于每张重做 TCP+TLS 握手，实测首张 8.5 秒；复用后 57~160 ms。
* 下载本身是同步的（ureq + 文件 IO），跑在 `spawn_blocking` 里，不占 async worker。
