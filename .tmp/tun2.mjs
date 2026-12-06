import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9406;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1600,1000',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/tun2-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/'], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable');
await rpc(ws,'Page.enable');
await sleep(15000);
await ev(ws, "(() => { for (const s of document.querySelectorAll('select')) { if ([...s.options].some(o => o.value === 'tuning')) { s.value='tuning'; s.dispatchEvent(new Event('change',{bubbles:true})); return 'ok'; } } return 'no'; })()");
await sleep(8000);
// 每个面板：读它 header 上的标题 + body 的 scrollHeight
const info = await ev(ws, "(() => { var out=[]; document.querySelectorAll('.panel, .frame, .pframe').forEach(function(p){ var b=p.querySelector('.body'); if(!b) return; var h=p.innerText.split(String.fromCharCode(10))[0]; out.push({ title: h, sh: b.scrollHeight, ch: b.clientHeight, ratio: +(b.scrollHeight/Math.max(1,b.clientHeight)).toFixed(1) }); }); return out; })()");
console.log(JSON.stringify(info, null, 1));
ws.close();
try { proc.kill(); } catch {}
