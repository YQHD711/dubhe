import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9424;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1000,700',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/md2-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64('def-motor'))], { stdio: 'ignore' });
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
const r = await ev(ws, "(() => { var d=document.querySelector('.danger'); var p=document.querySelector('.pnote'); return { dangerText: d ? d.innerText.replace(/\\s+/g,' ').slice(0,120) : null, hasStarStar: document.body.innerText.indexOf('**') >= 0, strongCount: document.querySelectorAll('.danger strong, .pnote strong').length, fontSize: d ? getComputedStyle(d).fontSize : null, lineHeight: d ? getComputedStyle(d).lineHeight : null, fontFamily: d ? getComputedStyle(d).fontFamily.slice(0,40) : null }; })()");
console.log(JSON.stringify(r, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png', clip: { x:0, y:0, width:1000, height:220, scale:2 }});
writeFileSync('G:/RGCS/.tmp/font-fix.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
