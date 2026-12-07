import { spawn } from 'node:child_process';
const port = 9421;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,800',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/sw-' + port + '-' + Date.now(),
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
await sleep(14000);
// 进入编辑模式（若未进入），然后模拟在下拉里切到 def-battery
await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('编辑布局')); if(b) b.click(); return true; })()");
await sleep(1500);
const before = await ev(ws, "(() => { var s=document.querySelector('.mini'); return s ? { present: true, value: s.value, options: [...s.options].length, groups: [...s.querySelectorAll('optgroup')].map(g=>g.label) } : {present:false}; })()");
console.log('编辑前:', JSON.stringify(before));
// 设成 def-battery 并派发 change
const r1 = await ev(ws, "(() => { var s=document.querySelector('.mini'); if(!s) return 'no-select'; var opt=[...s.options].find(o=>o.value==='def-battery'); if(!opt) return 'no-option'; s.value='def-battery'; s.dispatchEvent(new Event('change',{bubbles:true})); return 'set'; })()");
console.log('切换到 def-battery:', r1);
await sleep(2500);
const after = await ev(ws, "(() => { var s=document.querySelector('.mini'); var t=document.body.innerText; return { selectValue: s ? s.value : null, deflock: document.querySelector('.deflock') ? document.querySelector('.deflock').innerText : null, firstItem: document.querySelector('.item') ? document.querySelector('.item').innerText.split(String.fromCharCode(10))[0] : null, hasBatt: t.indexOf('BATT_MONITOR') >= 0 }; })()");
console.log('切换后:', JSON.stringify(after, null, 1));
ws.close(); try{proc.kill();}catch{}
