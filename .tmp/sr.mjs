import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9462;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(types){
  const kids = types.map((t,i)=>({kind:'panel',id:'p'+i,type:t}));
  return Buffer.from(JSON.stringify(kids.length===1?{version:1,name:'x',root:kids[0]}:{version:1,name:'x',root:{kind:'split',id:'s',direction:'column',sizes:kids.map(()=>1/kids.length),children:kids}}),'utf8').toString('base64');
}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1100,820',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/sr-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64(['streamrates','log']))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(20000);
const sr = await ev(ws, "(() => { var t=document.body.innerText; var sum=[...document.querySelectorAll('.kv b')].map(function(b){return b.innerText}); var rows=[...document.querySelectorAll('.row .nm')].map(function(b){return b.innerText}); return { hasPanel: t.indexOf('目标 vs 实际') >= 0, sums: sum, groups: rows }; })()");
console.log('流速率面板:', JSON.stringify(sr));
// 日志面板：文件数、日期分组、勾选框
await ev(ws, "(() => { var b=[...document.querySelectorAll('.tab')].find(function(x){return x.textContent.trim()==='文件'}); if(b) b.click(); return true; })()");
await sleep(1500);
const lg = await ev(ws, "(() => { var t=document.body.innerText; return { days: [...document.querySelectorAll('.day')].map(function(d){return d.innerText}), checkboxes: document.querySelectorAll('.frow input[type=checkbox]').length, total: document.querySelector('.sortbar .dim') ? document.querySelector('.sortbar .dim').innerText : null }; })()");
console.log('日志面板:', JSON.stringify(lg));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/c12-c13.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
