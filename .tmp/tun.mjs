import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9405;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1600,1000',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/tun-' + port + '-' + Date.now(),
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
// 每块面板的滚动高度 vs 内容高度——判断是否"挤"
const info = await ev(ws, "(() => { var out=[]; document.querySelectorAll('.body, .scroll, [class*=body]').forEach(function(b){ if (b.scrollHeight > b.clientHeight + 10) out.push({ cls: b.className, sh: b.scrollHeight, ch: b.clientHeight }); }); return { overflow: out.length, detail: out.slice(0,6), items: document.querySelectorAll('.item').length }; })()");
console.log(JSON.stringify(info, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/tuning-preset.png', Buffer.from(shot.data,'base64'));
ws.close();
try { proc.kill(); } catch {}
