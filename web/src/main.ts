import { mount } from 'svelte';
import App from './App.svelte';

const target = document.getElementById('app');
if (target === null) {
  // index.html 被改坏时不要静默白屏，至少在控制台留下线索
  throw new Error('#app 容器不存在，检查 index.html');
}

const app = mount(App, { target });

export default app;
