import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9460;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,820',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/wpa-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64('map'))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(17000);
// 上传一个含 178 的任务
await ev(ws, `(() => { const w=new WebSocket('ws://127.0.0.1:8080/ws'); w.onopen=()=>{ const items=[
  {seq:1,command:16,frame:6,lat:47.39836,lon:8.54573,alt:50},
  {seq:2,command:178,frame:6,lat:0,lon:0,alt:0,param1:8}
]; setTimeout(()=>w.send(JSON.stringify({type:'mission.upload',items})),800);}; return true; })()`);
await sleep(9000);
// 下载回来 + 开编辑 + 选第 1 个航点
await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(function(x){return x.textContent.trim()==='下载'}); if(b) b.click(); return true; })()");
await sleep(4000);
await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(function(x){return x.textContent.trim()==='编辑'}); if(b) b.click(); return true; })()");
await sleep(1200);
await ev(ws, "(() => { var r=document.querySelector('.wl-row'); if(r) r.click(); return !!r; })()");
await sleep(2500);
const info = await ev(ws, "(() => { var card=document.querySelector('.wp-card') || document.querySelector('[class*=card]'); var sel=document.querySelector('select'); var opts=sel ? [...sel.querySelectorAll('optgroup')].map(function(g){return g.label+':'+[...g.children].map(function(o){return o.value}).join(',')}) : []; return { hasCard: !!card, groups: opts }; })()");
console.log(JSON.stringify(info, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/wp-action.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
