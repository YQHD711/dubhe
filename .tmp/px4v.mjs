import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9490;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(types){
  const kids = types.map((t,i)=>({kind:'panel',id:'p'+i,type:t}));
  return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'split',id:'s',direction:'row',sizes:kids.map(()=>1/kids.length),children:kids}}),'utf8').toString('base64');
}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1500,860',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/px4v-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64(['pid','actuators','preflight','def-battery']))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(22000);
const info = await ev(ws, `(() => {
  var t = document.body.innerText;
  var sliders = document.querySelectorAll('input[type=range]').length;
  var aponly = document.querySelectorAll('.aponly').length;
  var p = t.indexOf('PX4') >= 0;
  // 找 PID 面板的层按钮
  var layers = [...document.querySelectorAll('.lay')].map(b=>b.innerText.trim());
  // 找参数行（PID 面板里的 .row）
  var pidRows = [...document.querySelectorAll('.row .nm')].slice(0,10).map(function(x){return x.innerText});
  return { aponly, sliders, layers, pidRows, hasPX4: p };
})()`);
console.log(JSON.stringify(info, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/px4-verify.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
