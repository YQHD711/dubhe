import { spawn } from 'node:child_process';
const port = 9423;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,800',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/lg-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64('def-motor-test'))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable');
await rpc(ws,'Page.enable');
await rpc(ws,'Log.enable');
await sleep(14000);
// 监听 console.error 与 exception
await ev(ws, "window.__logs=[]; ['error','warn'].forEach(k=>{const o=console[k]; console[k]=function(...a){window.__logs.push(k+': '+a.map(String).join(' ')); o.apply(console,a);};}); window.__err=null; window.addEventListener('error', e => window.__err = String(e.message)); true");
await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('编辑布局')); if(b) b.click(); return true; })()");
await sleep(1500);
const SEL = 'select[title=\"换面板类型\"]';
// 在 select 上装一个临时监听，确认 change 事件真的到了
await ev(ws, "(() => { var s=document.querySelector('" + SEL + "'); window.__changeFired=0; s.addEventListener('change', ()=>{window.__changeFired++;}); return !!s; })()");
const r1 = await ev(ws, "(() => { var s=document.querySelector('" + SEL + "'); s.value='def-battery'; s.dispatchEvent(new Event('change',{bubbles:true})); return s.value; })()");
await sleep(2000);
console.log('设置后 select.value =', r1);
console.log('change 事件触发次数:', await ev(ws, 'window.__changeFired'));
console.log('错误日志:', JSON.stringify(await ev(ws, 'window.__logs')));
console.log('未捕获错误:', await ev(ws, 'window.__err'));
console.log('面板现在:', await ev(ws, "(() => ({ lock: document.querySelector('.deflock') ? document.querySelector('.deflock').innerText : null, first: document.querySelector('.item') ? document.querySelector('.item').innerText.split(String.fromCharCode(10))[0] : null }))()"));
console.log('localStorage 里的 layout:', await ev(ws, "(() => { for (var i=0;i<localStorage.length;i++){ var k=localStorage.key(i); if(k.indexOf('layout')>=0) return k + ' => ' + localStorage.getItem(k).slice(0,160); } return null; })()"));
ws.close(); try{proc.kill();}catch{}
