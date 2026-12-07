import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9457;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 用**旧类型名** def-tuning 造布局，模拟用户存档
const doc = { version:1, name:'old', root:{ kind:'split', id:'s', direction:'row', sizes:[0.25,0.75], children:[
  { kind:'panel', id:'p1', type:'def-tuning', config:{ def:'tuning' } },
  { kind:'panel', id:'p2', type:'pid', config:{} }
] } };
const b64 = Buffer.from(JSON.stringify(doc),'utf8').toString('base64');
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,800',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/alias-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(b64)], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(17000);
const info = await ev(ws, "(() => { var t=document.body.innerText; return { unknown: t.indexOf('未知面板类型') >= 0, merged: t.indexOf('已合并') >= 0, layers: document.querySelectorAll('.lay').length, layerText: [...document.querySelectorAll('.lay')].map(function(b){return b.innerText.replace(/\\s+/g,'')}) }; })()");
console.log(JSON.stringify(info, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/alias-fix.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
