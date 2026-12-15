// Real WebTools AnalyticTune reference capture (Edge headless + CDP).
// Serves .tmp/ref-web-filterreview (upstream 6a1e594 AnalyticTune + mirror modules) and uploads
// the synthetic SysID fixture through #fileItem, then reads calc_freq_resp / pred_freq_resp globals.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

const ROOT = 'G:/RGCS/.tmp/ref-web-filterreview';
const FIXTURE = 'G:/RGCS/nextgcs/crates/logtools/tests/fixtures/analytic_tune/synthetic_sysid.bin';
const OUT = 'G:/RGCS/nextgcs/crates/logtools/tests/fixtures/analytic_tune/golden.json';
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8771, CDP = 9341;
const profile = 'G:/RGCS/nextgcs/.tmp/webtools/edge-profile-at';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(ROOT, p);
    if (!file.startsWith(path.resolve(ROOT))) { res.writeHead(403); res.end(); return; }
    const data = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  } catch (e) { res.writeHead(404); res.end('not found: ' + req.url); }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
console.log('server listening', PORT);

const edge = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, '--window-size=1600,1200', '--disable-sync', '--disable-features=msEdgeSyncConfirmationDialog,msEdgeFre', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getTarget() {
  for (let i = 0; i < 80; i++) {
    try { const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json(); const page = list.find((t) => t.type === 'page'); if (page) return page; } catch {}
    await sleep(250);
  }
  throw new Error('CDP not ready');
}
const target = await getTarget();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
let seq = 0; const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); }
  else if (m.method === 'Page.javascriptDialogOpening') { console.log('JS DIALOG:', JSON.stringify(m.params).slice(0, 600)); ws.send(JSON.stringify({ id: ++seq, method: 'Page.handleJavaScriptDialog', params: { accept: true } })); }
  else if (m.method === 'Runtime.exceptionThrown') { console.log('JS EXCEPTION:', JSON.stringify(m.params).slice(0, 1500)); }
});
function send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); }); }
async function ev(expression, awaitPromise = true) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) throw new Error('evaluate failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 2000));
  return r.result ? r.result.value : undefined;
}
await send('Page.enable');
await send('Runtime.enable');

const CASES = [
  { name: 'roll_default', axis: 7, sid_run: 0, use_attitude: false, window_size: 1024, overrides: {} },
  { name: 'roll_attitude_tuned', axis: 7, sid_run: 0, use_attitude: true, window_size: 1024, overrides: {
      ATC_RAT_RLL_P: 0.18, ATC_RAT_RLL_I: 0.16, ATC_RAT_RLL_D: 0.0026, ATC_RAT_RLL_FF: 0.05, ATC_RAT_RLL_D_FF: 0.0005,
      ATC_RAT_RLL_FLTT: 20, ATC_RAT_RLL_FLTE: 20, ATC_RAT_RLL_FLTD: 20, ATC_RAT_RLL_NTF: 1, ATC_RAT_RLL_NEF: 2,
      INS_HNTCH_ENABLE: 1, INS_HNTCH_MODE: 0, INS_HNTCH_FREQ: 55, INS_HNTCH_BW: 25, INS_HNTCH_ATT: 35, INS_HNTCH_HMNCS: 3, INS_HNTCH_OPTS: 0 } },
  { name: 'yaw_attitude_notch', axis: 9, sid_run: 2, use_attitude: true, window_size: 512, overrides: {
      ATC_RAT_YAW_P: 0.26, ATC_RAT_YAW_I: 0.24, ATC_RAT_YAW_D: 0.0012, ATC_RAT_YAW_FF: 0.03, ATC_RAT_YAW_FLTT: 5, ATC_RAT_YAW_FLTD: 12, ATC_RAT_YAW_FLTE: 0,
      PILOT_Y_RATE_TC: 0.08, INS_HNTCH_ENABLE: 1, INS_HNTCH_MODE: 0, INS_HNTCH_FREQ: 40, INS_HNTCH_BW: 20, INS_HNTCH_ATT: 40, INS_HNTCH_HMNCS: 1, INS_HNTCH_OPTS: 1 } },
  { name: 'pitch_default_2048', axis: 8, sid_run: 1, use_attitude: false, window_size: 2048, overrides: {} },
];

async function loadPage() {
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/AnalyticTune/index.html` });
  for (let i = 0; i < 100; i++) {
    try { const ready = await ev(`document.readyState === 'complete' && typeof calculate_freq_resp === 'function' && typeof set_sid_axis === 'function' && typeof sid_sets === 'object'`); if (ready === true) break; } catch {}
    await sleep(200);
  }
  await sleep(1200);
  const doc = await send('DOM.getDocument', { depth: -1, pierce: true });
  const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#fileItem' });
  if (!q.nodeId) throw new Error('file input not found');
  await send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [FIXTURE] });
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    const st = await ev(`(() => { try { return { title: document.title, axes: (typeof sid_sets === 'object' && sid_sets.axis) ? Array.from(sid_sets.axis) : null, runs: (sid_sets && sid_sets.tstart) ? sid_sets.tstart.length : 0, hasLog: typeof log !== 'undefined' && !!log }; } catch (e) { return { err: String(e) }; } })()`);
    if (st && st.title && st.title.startsWith('SysID:') && st.runs === 3) { return st; }
  }
  throw new Error('log load timeout: ' + JSON.stringify(await ev(`({title: document.title, axes: typeof sid_sets === 'object' ? sid_sets.axis : null, tstart: typeof sid_sets === 'object' ? sid_sets.tstart : null})`)));
}

const casesOut = [];
for (const cs of CASES) {
  const loadState = await loadPage();
  console.log('loaded', cs.name, JSON.stringify(loadState));
  const snap = await ev(`(() => {
    const cs = ${JSON.stringify(cs)};
    const $ = (id) => document.getElementById(id);
    for (const [k, v] of Object.entries(cs.overrides)) { const el = $(k); if (!el) throw new Error('missing form control ' + k); el.value = String(v); }
    $('FFTWindow_size').value = String(cs.window_size);
    $('UseAttitude').checked = !!cs.use_attitude;
    set_sid_axis(cs.axis);
    const t0 = (typeof sid_sets === 'object' && sid_sets.tstart) ? Number(sid_sets.tstart[cs.sid_run]) : null;
    const t1 = (typeof sid_sets === 'object' && sid_sets.tend) ? Number(sid_sets.tend[cs.sid_run]) : null;
    $('starttime').value = String(t0); $('endtime').value = String(t1);
    const tStart = performance.now();
    calculate_freq_resp();
    const elapsedMs = performance.now() - tStart;
    const polar = (H) => { const n = H[0].length; const mag = new Array(n), ph = new Array(n); for (let i = 0; i < n; i++) { const p = H[0][i] * H[0][i] + H[1][i] * H[1][i]; mag[i] = 10 * Math.log10(p); ph[i] = Math.atan2(H[1][i], H[0][i]) * 180 / Math.PI; } return { mag_db: mag, phase_deg: ph }; };
    const series = {};
    const add = (name, src) => { series[name] = polar(src); };
    add('bare_ac', calc_freq_resp.bareAC_H); add('rate_ctrl', calc_freq_resp.ratectrl_H); add('att_ctrl', calc_freq_resp.attctrl_H);
    add('pilot_ctrl', calc_freq_resp.pilotctrl_H); add('drb', calc_freq_resp.DRB_H); add('sys_bl', calc_freq_resp.sysbl_H);
    const coh = {};
    coh.bare_ac = Array.from(calc_freq_resp.bareAC_coh); coh.rate_ctrl = Array.from(calc_freq_resp.ratectrl_coh); coh.att_ctrl = Array.from(calc_freq_resp.attctrl_coh);
    coh.pilot_ctrl = Array.from(calc_freq_resp.pilotctrl_coh); coh.drb = Array.from(calc_freq_resp.DRB_coh); coh.sys_bl = Array.from(calc_freq_resp.sysbl_coh);
    const pred = {};
    const add2 = (name, src) => { pred[name] = polar(src); };
    add2('rate_ctrl', pred_freq_resp.ratectrl_H); add2('att_ctrl_ff', pred_freq_resp.attctrl_ff_H); add2('att_ctrl_nff', pred_freq_resp.attctrl_nff_H);
    add2('pilot_ctrl', pred_freq_resp.pilotctrl_H); add2('drb', pred_freq_resp.DRB_H); add2('att_stab', pred_freq_resp.attbl_H);
    add2('rate_stab', pred_freq_resp.ratebl_H); add2('sys_stab', pred_freq_resp.sysbl_H);
    // open loop transfer functions used for stability margins, built with upstream functions from measured H_acft
    const fsr = data_set.FFT.average_sample_rate; const fmax = fsr * 0.5, fstep = fsr / data_set.FFT.window_size;
    const pref = get_rate_param_prefix(); const pr = get_form('SCHED_LOOP_RATE');
    const pidHt = evaluate_transfer_functions([[new PID(pr, get_form(pref + 'P') * aspeed * aspeed, get_form(pref + 'I') * aspeed * aspeed, get_form(pref + 'D') * aspeed * aspeed, get_form(pref + 'FLTE'), get_form(pref + 'FLTD'))]], fmax, fstep, false, false).H_total;
    let pidTot = pidHt;
    const nefN = get_form(pref + 'NEF');
    if (nefN > 0) { const nf = get_form('FILT' + nefN + '_NOTCH_FREQ'); if (nf > 0) { const nh = evaluate_transfer_functions([[new NotchFilterusingQ(pr, nf, get_form('FILT' + nefN + '_NOTCH_Q'), get_form('FILT' + nefN + '_NOTCH_ATT'))]], fmax, fstep, false, false).H_total; pidTot = complex_mul(nh, pidHt); } }
    const insHt = evaluate_transfer_functions([get_filters(get_form('GyroSampleRate'))], fmax, fstep, false, false).H_total;
    // calc_freq_resp.bareAC_H already includes the derivative s when UseAttitude is checked; do not multiply twice.
    const hAc = calc_freq_resp.bareAC_H;
    const Lrate = complex_mul(complex_mul(hAc, pidTot), insHt);
    const angPv = vehicle_type === 'ArduPlane_FW' ? 1 / get_form(get_angle_param_prefix() + 'TCONST') : get_form(get_angle_param_prefix() + 'P');
    const angHt = evaluate_transfer_functions([[new Ang_P(pr, angPv)]], fmax, fstep, false, false).H_total;
    const Latt = complex_mul(pred_freq_resp.ratectrl_H, angHt);
    const open_loop = { rate_ctrl: polar(Lrate), att_ctrl: polar(Latt) };
    const f = data_set.FFT;
    const form = {};
    for (const el of document.querySelectorAll('form input, form select')) { if (el.id) form[el.id] = el.type === 'checkbox' ? el.checked : el.value; }
    const ser = {};
    for (const k of Object.keys(data_set)) { if (k === 'FFT') continue; const a = data_set[k]; ser[k] = { n: a.length, first: Array.from(a.slice(0, 3)), last: Array.from(a.slice(-2)) }; }
    const paramsUsed = {};
    for (const k of ['SCHED_LOOP_RATE','GyroSampleRate','INS_GYRO_FILTER','ATC_INPUT_TC','PILOT_Y_RATE_TC','ATC_ANG_RLL_P','ATC_ANG_PIT_P','ATC_ANG_YAW_P']) paramsUsed[k] = $(k) ? $(k).value : null;
    return {
      reference: {
        freq_hz: Array.from(calc_freq_resp.freq),
        measured: series, coherence: coh, predicted: pred, open_loop,
        fft: { sample_rate: f.average_sample_rate, window_size: f.window_size, num_windows: f.center.length, bins: Array.from(f.bins), correction_linear: f.correction.linear, correction_energy: f.correction.energy },
        time_range: { start_s: t0, end_s: t1 }, axis: page_axis, sid_axis: sid_axis,
        page: { start_input: $('starttime').value, end_input: $('endtime').value, window_size_input: $('FFTWindow_size').value, use_attitude: $('UseAttitude').checked },
        params_used: paramsUsed, form,
        series_info: ser,
        elapsed_ms: elapsedMs,
      },
      calc_plot_mag: Array.from(fft_plot.data[0].y), calc_plot_phase: Array.from(fft_plot_Phase.data[0].y), pred_plot_mag: Array.from(fft_plot.data[1].y), pred_plot_phase: Array.from(fft_plot_Phase.data[1].y),
      plot_names: [fft_plot.data[0].name, fft_plot.data[1].name, fft_plot_Phase.data[0].name, fft_plot_Phase.data[1].name],
    };
  })()`);
  console.log('case', cs.name, 'elapsed_ms', snap.reference.elapsed_ms, 'freq n', snap.reference.freq_hz.length, 'srate', snap.reference.fft.sample_rate, 'nwin', snap.reference.fft.num_windows, 'title', JSON.stringify(loadState.title));
  // sanity: fft_plot rate controller mag should equal measured.rate_ctrl.mag_db (Rate Controller radio default checked)
  const a = snap.calc_plot_mag, b = snap.reference.measured.rate_ctrl.mag_db; let maxd = 0; for (let i = 0; i < a.length; i++) maxd = Math.max(maxd, Math.abs(a[i] - b[i]));
  console.log('  plot[0] vs measured.rate_ctrl mag max diff', maxd, 'names', JSON.stringify(snap.plot_names), 'pred vs measured rate max|diff| dB (0.5-15Hz sample)', (() => { let m = 0; for (let i = 0; i < a.length; i++) { const f = snap.reference.freq_hz[i]; if (f >= 0.5 && f <= 15) m = Math.max(m, Math.abs(snap.pred_plot_mag[i] - b[i])); } return m; })());
  casesOut.push({ name: cs.name, axis: cs.axis, axis_name: loadState.axis || null, sid_run: cs.sid_run, use_attitude: cs.use_attitude, window_size: cs.window_size, overrides: cs.overrides, reference: snap.reference });
}

const fixtureSha = crypto.createHash('sha256').update(fs.readFileSync(FIXTURE)).digest('hex');
const upstreamFile = 'G:/RGCS/.tmp/webtools-upstream/AnalyticTune/AnalyticTune.js';
const upstreamSha = crypto.createHash('sha256').update(fs.readFileSync(upstreamFile)).digest('hex');
const golden = {
  meta: {
    tool: 'analytic_tune',
    source: 'ArduPilot WebTools AnalyticTune @ commit 6a1e594e0d26f7905c6dcdbdbb68e4f529c58e49',
    upstream_files: { 'AnalyticTune/AnalyticTune.js': upstreamSha, 'AnalyticTune/index.html': crypto.createHash('sha256').update(fs.readFileSync('G:/RGCS/.tmp/webtools-upstream/AnalyticTune/index.html')).digest('hex') },
    reference_environment: 'Edge headless + CDP; served .tmp/ref-web-filterreview (upstream AnalyticTune.js + mirror modules/fft.js 4.0.4, JsDataflashParser, plotly); log uploaded via DOM.setFileInputFiles on #fileItem; values read from page globals calc_freq_resp / pred_freq_resp after calculate_freq_resp().',
    fixture: 'synthetic_sysid.bin', fixture_sha256: fixtureSha,
    fixture_note: 'Synthetic valid DataFlash log (see synthetic_meta.json); data/logs contains no SIDD/SIDP records, so no real SysID-mode log exists locally. FMT definitions copied verbatim from data/logs/apm-copter.bin.',
    capture_script: '.tmp/webtools/ref_analytic_tune.mjs',
    generated_at: new Date().toISOString(),
    tolerances: { freq_hz_abs: 1e-9, mag_db_abs: 2e-3, phase_deg_abs: 2e-2, coherence_abs: 1e-4, sample_rate_rel: 1e-12, metric_db_abs: 5e-3, metric_hz_abs: 5e-3 },
    notes: [
      'measured.*: transfer functions estimated from log via Hanning-windowed Welch-style H1 estimator (window 50% overlap); bare_ac=ActInput->GyroRaw (or Att when use_attitude), rate_ctrl=RateTgt->GyroRaw (or Att*s), att_ctrl=AttTgt->Att, pilot_ctrl=PilotInput->Att (Yaw: PilotInput->Rate), drb=DRBin->DRBresp, sys_bl=SysBLInput->SysBLOutput.',
      'predicted.*: closed-loop transfer functions computed by calculate_predicted_TF from measured bare aircraft H and log/overridden controller+filters.',
      'phase_deg is wrapped atan2 in [-180,180] (upstream PID_ScaleWrap default).',
      'mag_db = 10*log10(re^2+im^2); upstream plots 20*log10(|H|). Non-finite would be null in JSON.',
    ],
  },
  cases: casesOut,
};
fs.writeFileSync(OUT, JSON.stringify(golden));
console.log('wrote golden', OUT, fs.statSync(OUT).size, 'bytes; fixture sha', fixtureSha);
try { edge.kill(); } catch {}
server.close();
process.exit(0);