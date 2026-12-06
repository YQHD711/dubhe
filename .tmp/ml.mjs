import { spawn } from 'node:child_process';
const port = 9417;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,900',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/ml-' + port + '-' + Date.now(),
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
await sleep(16000);
for (const t of ['def-motor','def-land']) {
  await rpc(ws,'Page.navigate',{url:'http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64(t))});
  await sleep(4500);
  const s = await ev(ws, "(() => { var it=document.querySelectorAll('.item'); var t2=document.body.innerText; return { items: it.length, groups: document.querySelectorAll('.group').length, absent: (t2.split('该固件无此参数').length-1), hasNote: !!document.querySelector('.pnote'), first: it[0] ? it[0].innerText.split(String.fromCharCode(10))[0] : null }; })()");
  console.log(t.padEnd(12) + JSON.stringify(s));
}
ws.close(); try{proc.kill();}catch{}
