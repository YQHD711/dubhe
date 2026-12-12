import { mount } from 'svelte';
import App from './App.svelte';
import { startFancySelect } from './studio/fancySelect';

const target = document.getElementById('app');
if (target === null) {
  // index.html 被改坏时不要静默白屏，至少在控制台留下线索
  throw new Error('#app 容器不存在，检查 index.html');
}

// 不再注册 Service Worker：
// 瓦片缓存已经搬到 gcsd 的磁盘上（crates/server/src/tiles.rs），浏览器只跟
// 127.0.0.1 打交道。原来那套 SW 方案要跟 CORS、opaque 响应、版本更新、
// 浏览器配额四条线同时周旋，而它解决的问题（跨域缓存）在后端根本不存在。

// 全局接管原生 <select>：Android WebView 弹的系统列表不受 CSS 控制，
// 深色地面站里会突然冒出一张白卡。挂载前先启动，避免首帧闪一下原生控件。
startFancySelect();

const app = mount(App, { target });

export default app;
