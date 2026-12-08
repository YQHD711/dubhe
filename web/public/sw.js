/**
 * 自杀式 Service Worker。
 *
 * 瓦片缓存已经搬到 gcsd 的磁盘上（crates/server/src/tiles.rs），浏览器这边不再需要 SW。
 * 但**已经把旧 SW 装进浏览器的用户**不会因为文件被删就解脱：注册仍然有效，旧实例
 * 会继续拦请求。所以这里保留一个只做善后的 SW：
 *   1. 清掉旧版本的瓦片缓存（CacheStorage）；
 *   2. 注销自己；
 *   3. 让所有受控页面重新加载（此时已经没有 SW 拦截，一切走网络/本机代理）。
 *
 * 这是 SW 的标准退役姿势 —— 直接删文件只会让旧实例变成幽灵。
 */

const LEGACY_PREFIXES = ['rgcs-tiles:', 'rgcs-tiles-v1'];

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (LEGACY_PREFIXES.some((p) => name.startsWith(p))) {
          await caches.delete(name);
        }
      }
      await self.registration.unregister();
      const clients = await self.clients.matchAll({ type: 'window' });
      for (const c of clients) {
        // reload 会拿到不再被 SW 拦截的页面；不 reload 的话旧页面仍由本实例托管
        c.navigate(c.url).catch(() => undefined);
      }
    })()
  );
});

// 不注册 fetch 监听：这一版什么都不拦，等页面刷新后彻底退出。
