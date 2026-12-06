
import { spawn } from 'node:child_process';
const port = 9416;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1400,900',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/stab-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/'], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable');
await sleep(12000);
// 循环切换预设，制造持续负载
const ids = ['flight','debug','sensors','planner','log','tuning','safety','setup'];
for (let round = 0; round < 12; round++) {
  const pid = ids[round % ids.length];
  await ev(ws, "(() => { for (const s of document.querySelectorAll('select')) { if ([...s.options].some(o => o.value === '" + pid + "')) { s.value='" + pid + "'; s.dispatchEvent(new Event('change',{bubbles:true})); return 'ok'; } } return 'no'; })()");
  await sleep(4000);
  const info = await ev(ws, "(() => ({ heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize/1048576) : -1, dom: document.querySelectorAll('*').length }))()");
  console.log('round ' + round + ' (' + pid + ')  heap=' + info.heap + 'MB  dom=' + info.dom);
}
ws.close(); try{proc.kill();}catch{}
