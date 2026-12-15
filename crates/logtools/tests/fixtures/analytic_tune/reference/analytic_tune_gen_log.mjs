// Generates a synthetic, valid ArduPilot DataFlash .bin containing SysID (SIDD/SIDS) records
// plus RATE/ANG/ATT/PARM/MSG for AnalyticTune golden reference. FMT definitions are copied
// verbatim from data/logs/apm-copter.bin so the parser sees exactly the firmware layouts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SRC = 'G:/RGCS/nextgcs/data/logs/apm-copter.bin';
const OUT = 'G:/RGCS/nextgcs/crates/logtools/tests/fixtures/analytic_tune/synthetic_sysid.bin';
fs.mkdirSync(path.dirname(OUT), { recursive: true });

// ---- DataFlash FMT definitions copied from the real log ----
const src = fs.readFileSync(SRC);
const fmts = {};
for (let o = 0; o + 89 <= src.length; o++) {
  if (src[o] === 0xa3 && src[o + 1] === 0x95 && src[o + 2] === 0x80) {
    const name = src.subarray(o + 5, o + 9).toString('latin1').replace(/\0/g, '');
    if (!(name in fmts)) fmts[name] = Buffer.from(src.subarray(o, o + 89));
    o += 88;
  }
}
const NEED = ['FMT', 'PARM', 'MSG', 'ATT', 'ANG', 'RATE', 'SIDD', 'SIDS'];
for (const n of NEED) if (!fmts[n]) throw new Error('missing FMT ' + n);
const TYPE = { PARM: 32, MSG: 59, ATT: 72, ANG: 195, RATE: 75, SIDD: 9, SIDS: 10 };

const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; };
const f64b = (v) => { const b = Buffer.alloc(8); b.writeDoubleLE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(Math.round(v))); return b; };
const rec = (type, payload) => Buffer.concat([Buffer.from([0xa3, 0x95, type]), payload]);

// ---- controller / plant parameters (these are also written to PARM) ----
const fround = Math.fround;
const AXES = [
  { name: 'Roll',  sid: 7, prefix: 'RLL', P: fround(0.12),  I: fround(0.12),  D: fround(0.0018), FF: fround(0.02), DFF: fround(0.0002), FLTT: fround(16), FLTE: 0, FLTD: fround(16), ANG: fround(4.5), TC: 0.15, K: 2.79, taus: [0.055, 0.018] },
  { name: 'Pitch', sid: 8, prefix: 'PIT', P: fround(0.11),  I: fround(0.11),  D: fround(0.0016), FF: fround(0.02), DFF: fround(0.0002), FLTT: fround(16), FLTE: 0, FLTD: fround(16), ANG: fround(4.5), TC: 0.15, K: 3.14, taus: [0.050, 0.020] },
  { name: 'Yaw',   sid: 9, prefix: 'YAW', P: fround(0.20),  I: fround(0.20),  D: fround(0.0006), FF: fround(0.0),  DFF: fround(0.0),    FLTT: fround(2.5), FLTE: 0, FLTD: fround(16), ANG: fround(4.5), TC: 0.10, K: 1.92, taus: [0.070, 0.022] },
];
const RUN_START_S = [10, 21, 32];
const RUN_T = 10;
const DT = 1 / 400;
const N = 4000;
const T = RUN_T;

// multisine: integer number of periods in T -> 0.1 Hz grid; 48 log-spaced lines 0.3..120 Hz
const KS = [];
for (let i = 0; i < 48; i++) {
  const f = 0.3 * Math.pow(120 / 0.3, i / 47);
  let k = Math.round(f * 10);
  if (!KS.includes(k)) KS.push(k);
}
const D_AMP = 0.04; // rad/s derivative amplitude per line (attitude command designed so rate excitation is broadband)

function makeRng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
function gauss(rng) {
  const u = Math.max(1e-12, rng());
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const NOISE_SIGMA = 0.000001; // rad/s gyro noise

function simulateRun(axis, runIdx, activeAxis) {
  const rng = makeRng(0x51ed + runIdx * 7919 + axis.sid * 131);
  const phi = KS.map(() => rng() * 2 * Math.PI);
  // attitude command (rad), periodic in T; derivative amplitude per line = D_AMP
  const targ = new Float64Array(N);
  const aTCpre = DT / (DT + axis.TC); // LPF_1P at cutoff 1/(2*pi*TC): rc = TC
  for (let n = 0; n < N; n++) {
    let v = 0;
    for (let j = 0; j < KS.length; j++) {
      const w = 2 * Math.PI * KS[j] / N;
      const f = KS[j] / T;
      // pre-emphasise the pilot target so that d(theta_cmd)/dt has D_AMP per line after the TC filter
      const cw = Math.cos(w * DT), sw = Math.sin(w * DT);
      const dre = 1 - (1 - aTCpre) * cw, dim = (1 - aTCpre) * sw;
      const tcGain = aTCpre / Math.hypot(dre, dim);
      const amp = D_AMP / (2 * Math.PI * f * tcGain);
      v += amp * Math.sin(w * n + phi[j]);
    }
    targ[n] = v;
  }
  // filters at control rate 400 Hz (same formulas as AnalyticTune.js LPF_1P)
  const alpha = (fc) => { if (fc <= 0) return 1; const rc = 1 / (2 * Math.PI * fc); return DT / (DT + rc); };
  const aTC = alpha(1 / (2 * Math.PI * axis.TC));
  const aFLTT = alpha(axis.FLTT);
  const aFLTE = axis.FLTE > 0 ? alpha(axis.FLTE) : 1;
  const aFLTD = axis.FLTD > 0 ? alpha(axis.FLTD) : 1;
  // INS gyro biquad at 2000 Hz (DigitalBiquadFilter in AnalyticTune.js)
  const fhi = 2000, sub = 5, dthi = 1 / fhi;
  const cutoff = 32;
  const ohm = Math.tan(Math.PI / (fhi / cutoff));
  const cc = 1 + 2 * Math.cos(Math.PI / 4) * ohm + ohm * ohm;
  const b0 = ohm * ohm / cc, b1 = 2 * b0, b2 = b0;
  const a1 = 2 * (ohm * ohm - 1) / cc, a2 = (1 - 2 * Math.cos(Math.PI / 4) * ohm + ohm * ohm) / cc;
  // plant: K / ((tau1 s + 1)(tau2 s + 1)), exact ZOH per first-order section
  const aP1 = Math.exp(-dthi / axis.taus[0]), aP2 = Math.exp(-dthi / axis.taus[1]);
  const K = axis.K;
  // state
  let tcState = 0, flttState = 0, efState = 0, xState = 0, xPrev = 0, iState = 0;
  let prevThetaCmd = 0, prevRdes = 0;
  let theta = 0, x1 = 0, x2 = 0;
  let bx1 = 0, bx2 = 0, by1 = 0, by2 = 0;
  let gyroFilt = 0;
  const delay = new Array(8).fill(0);
  const out = { targ: new Float64Array(N), rdes: new Float64Array(N), r: new Float64Array(N), rout: new Float64Array(N), att: new Float64Array(N), attDes: new Float64Array(N), gx: new Float64Array(N), gy: new Float64Array(N), gz: new Float64Array(N), thetaCmd: new Float64Array(N) };
  const CYCLES = 3;
  let maxAct = 0, maxRate = 0;
  for (let cyc = 0; cyc < CYCLES; cyc++) {
    for (let n = 0; n < N; n++) {
      // --- 400 Hz controller update ---
      tcState += aTC * (targ[n] - tcState);
      const thetaCmd = tcState;
      const dTheta = (thetaCmd - prevThetaCmd) / DT;
      prevThetaCmd = thetaCmd;
      const rateCmd = axis.ANG * (thetaCmd - theta) + dTheta;
      flttState += aFLTT * (rateCmd - flttState);
      const rdes = flttState;
      const err = rdes - gyroFilt;
      efState += aFLTE * (err - efState);
      const ef = axis.FLTE > 0 ? efState : err;
      const P = axis.P * ef;
      iState += axis.I * DT * ef;
      xState += aFLTD * (ef - xState);
      const x = axis.FLTD > 0 ? xState : ef;
      const D = axis.D * (x - xPrev) / DT;
      xPrev = x;
      const FF = axis.FF * rdes + axis.DFF * (rdes - prevRdes) / DT;
      prevRdes = rdes;
      const actuator = P + iState + D + FF;
      maxAct = Math.max(maxAct, Math.abs(actuator));
      maxRate = Math.max(maxRate, Math.abs(rateCmd));
      // --- 2000 Hz plant / INS filter / attitude integration ---
      let gyroRawLast = 0;
      for (let s = 0; s < sub; s++) {
        const u = delay.shift(); delay.push(actuator);
        x1 = aP1 * x1 + K * (1 - aP1) * u;
        x2 = aP2 * x2 + (1 - aP2) * x1;
        const gyroRaw = x2 + NOISE_SIGMA * gauss(rng);
        // biquad LPF (direct form I): y = b0 x + b1 x1 + b2 x2 - a1 y1 - a2 y2
        const y = b0 * gyroRaw + b1 * bx1 + b2 * bx2 - a1 * by1 - a2 * by2;
        bx2 = bx1; bx1 = gyroRaw; by2 = by1; by1 = y;
        gyroFilt = y;
        theta += gyroFilt * dthi;
        gyroRawLast = gyroRaw;
      }
      if (cyc === CYCLES - 1) {
        out.targ[n] = thetaCmd;
        out.thetaCmd[n] = thetaCmd;
        out.rdes[n] = rdes;
        out.r[n] = gyroFilt;
        out.rout[n] = actuator;
        out.att[n] = theta;
        out.attDes[n] = thetaCmd;
        // each axis is written with its own raw gyro into gx/gy/gz; Targ only for active axis
        out.gx[n] = gyroRawLast; out.gy[n] = gyroRawLast; out.gz[n] = gyroRawLast;
      }
    }
  }
  out.maxAct = maxAct; out.maxRate = maxRate;
  return out;
}

// simulate all axes for all runs
const sim = []; // sim[run][axisIndex]
for (let r = 0; r < 3; r++) {
  sim.push(AXES.map((ax) => simulateRun(ax, r, AXES[r])));
  console.log('run', r, 'axis', AXES[r].name, 'max|act|', AXES.map((_, i) => sim[r][i].maxAct.toFixed(2)).join(','), 'max|ratecmd|', AXES.map((_, i) => sim[r][i].maxRate.toFixed(1)).join(','));
}

// ---- assemble file ----
const chunks = [];
for (const n of NEED) chunks.push(fmts[n]);
// MSG
{
  const msg = Buffer.alloc(64); msg.write('ArduCopter V4.6.2 (analytic-tune-synth)', 'latin1');
  chunks.push(rec(TYPE.MSG, Buffer.concat([u64(0), msg])));
}
// PARM
const PARAMS = [
  ['SCHED_LOOP_RATE', 400], ['FSTRATE_ENABLE', 0], ['FSTRATE_DIV', 1], ['INS_GYRO_RATE', 1], ['INS_GYRO_FILTER', 32],
  ['INS_HNTCH_ENABLE', 0], ['INS_HNTCH_MODE', 0], ['INS_HNTCH_FREQ', 80], ['INS_HNTCH_BW', 40], ['INS_HNTCH_ATT', 40], ['INS_HNTCH_REF', 0], ['INS_HNTCH_FM_RAT', 1], ['INS_HNTCH_HMNCS', 3], ['INS_HNTCH_OPTS', 0],
  ['INS_HNTC2_ENABLE', 0], ['INS_HNTC2_MODE', 0], ['INS_HNTC2_FREQ', 0], ['INS_HNTC2_BW', 0], ['INS_HNTC2_ATT', 0], ['INS_HNTC2_REF', 0], ['INS_HNTC2_FM_RAT', 0], ['INS_HNTC2_HMNCS', 0], ['INS_HNTC2_OPTS', 0],
  ['ATC_INPUT_TC', 0.15], ['PILOT_Y_RATE_TC', 0.10],
  ['ATC_ANG_RLL_P', 4.5], ['ATC_ANG_PIT_P', 4.5], ['ATC_ANG_YAW_P', 4.5],
  ['FILT1_TYPE', 0], ['FILT1_NOTCH_FREQ', 60], ['FILT1_NOTCH_Q', 3], ['FILT1_NOTCH_ATT', 40],
  ['FILT2_TYPE', 0], ['FILT2_NOTCH_FREQ', 80], ['FILT2_NOTCH_Q', 2.5], ['FILT2_NOTCH_ATT', 30],
  ['FILT3_TYPE', 0], ['FILT3_NOTCH_FREQ', 100], ['FILT3_NOTCH_Q', 2], ['FILT3_NOTCH_ATT', 25],
  ['FILT4_TYPE', 0], ['FILT4_NOTCH_FREQ', 0], ['FILT4_NOTCH_Q', 0], ['FILT4_NOTCH_ATT', 0],
  ['FILT5_TYPE', 0], ['FILT5_NOTCH_FREQ', 0], ['FILT5_NOTCH_Q', 0], ['FILT5_NOTCH_ATT', 0],
  ['FILT6_TYPE', 0], ['FILT6_NOTCH_FREQ', 0], ['FILT6_NOTCH_Q', 0], ['FILT6_NOTCH_ATT', 0],
  ['FILT7_TYPE', 0], ['FILT7_NOTCH_FREQ', 0], ['FILT7_NOTCH_Q', 0], ['FILT7_NOTCH_ATT', 0],
  ['FILT8_TYPE', 0], ['FILT8_NOTCH_FREQ', 0], ['FILT8_NOTCH_Q', 0], ['FILT8_NOTCH_ATT', 0],
];
for (const ax of AXES) {
  const p = 'ATC_RAT_' + ax.prefix + '_';
  PARAMS.push([p + 'P', ax.P], [p + 'I', ax.I], [p + 'D', ax.D], [p + 'FF', ax.FF], [p + 'D_FF', ax.DFF], [p + 'FLTT', ax.FLTT], [p + 'FLTE', ax.FLTE], [p + 'FLTD', ax.FLTD], [p + 'NTF', 0], [p + 'NEF', 0]);
}
for (const [name, val] of PARAMS) {
  if (name.length > 16) throw new Error('param name too long: ' + name);
  const nb = Buffer.alloc(16); nb.write(name, 'latin1');
  chunks.push(rec(TYPE.PARM, Buffer.concat([u64(0), nb, f32(fround(val)), f32(fround(val))])));
}
// each run: SIDS + data records
for (let r = 0; r < 3; r++) {
  const startUs = RUN_START_S[r] * 1e6;
  // SIDS: TimeUS, Ax(B), Mag(f), FSt(f), FSp(f), TFin(f), TC(f), TR(f), TFout(f)
  chunks.push(rec(TYPE.SIDS, Buffer.concat([u64(startUs), Buffer.from([AXES[r].sid]), f32(1), f32(0), f32(0), f32(0), f32(0), f32(RUN_T), f32(0)])));
  const run = sim[r];
  for (let n = 0; n < N; n++) {
    const tus = startUs + n * 2500;
    const tsec = tus / 1e6;
    const roll = run[0], pitch = run[1], yaw = run[2];
    // RATE: TimeUS,RDes,R,ROut,PDes,P,POut,YDes,Y,YOut,ADes,A,AOut,AOutSlew (all deg/s)
    chunks.push(rec(TYPE.RATE, Buffer.concat([
      u64(tus),
      f32(roll.rdes[n] / 0.01745), f32(roll.r[n] / 0.01745), f32(roll.rout[n]),
      f32(pitch.rdes[n] / 0.01745), f32(pitch.r[n] / 0.01745), f32(pitch.rout[n]),
      f32(yaw.rdes[n] / 0.01745), f32(yaw.r[n] / 0.01745), f32(yaw.rout[n]),
      f32(0), f32(0), f32(0), f32(0),
    ])));
    // ANG: TimeUS,DesRoll,Roll,DesPitch,Pitch,DesYaw,Yaw,Dt (deg)
    chunks.push(rec(TYPE.ANG, Buffer.concat([
      u64(tus),
      f32(roll.attDes[n] / 0.01745), f32(roll.att[n] / 0.01745),
      f32(pitch.attDes[n] / 0.01745), f32(pitch.att[n] / 0.01745),
      f32(yaw.attDes[n] / 0.01745), f32(yaw.att[n] / 0.01745),
      f32(0.0025),
    ])));
    // ATT: TimeUS,DesRoll,Roll,DesPitch,Pitch,DesYaw,Yaw,AEKF
    chunks.push(rec(TYPE.ATT, Buffer.concat([
      u64(tus),
      f32(roll.attDes[n] / 0.01745), f32(roll.att[n] / 0.01745),
      f32(pitch.attDes[n] / 0.01745), f32(pitch.att[n] / 0.01745),
      f32(yaw.attDes[n] / 0.01745), f32(yaw.att[n] / 0.01745),
      Buffer.from([0]),
    ])));
    // SIDD: TimeUS,Time,Targ,F,Gx,Gy,Gz,Ax,Ay,Az (deg/s for Gx/Gy/Gz; Targ deg -> active axis command)
    const active = run[r];
    chunks.push(rec(TYPE.SIDD, Buffer.concat([
      u64(tus), f32(tsec), f32(active.targ[n] / 0.01745), f32(0),
      f32(roll.gx[n] / 0.01745), f32(pitch.gy[n] / 0.01745), f32(yaw.gz[n] / 0.01745),
      f32(0), f32(0), f32(0),
    ])));
  }
}
const buf = Buffer.concat(chunks);
fs.writeFileSync(OUT, buf);
const sha = crypto.createHash('sha256').update(buf).digest('hex');
console.log('wrote', OUT, buf.length, 'bytes sha256', sha);
const meta = {
  description: 'Synthetic ArduPilot DataFlash Copter SysID log for AnalyticTune golden; not a real flight log (data/logs contains no SIDD/SIDP records).',
  file: 'synthetic_sysid.bin', bytes: buf.length, sha256: sha,
  generator: 'analytic_tune_gen_log.mjs',
  seed: 'deterministic LCG (0x51ed + run*7919 + sid*131)',
  runs: AXES.map((a, i) => ({ run: i, axis: a.name, sid_axis: a.sid, start_s: RUN_START_S[i], logged_samples: N, sample_rate_hz: 400, duration_s: RUN_T })),
  ks: KS, d_amp_rad_s_per_line: D_AMP, gyro_noise_sigma_rad_s: NOISE_SIGMA,
  axes: AXES.map((a) => ({ name: a.name, sid_axis: a.sid, P: a.P, I: a.I, D: a.D, FF: a.FF, D_FF: a.DFF, FLTT: a.FLTT, FLTE: a.FLTE, FLTD: a.FLTD, ANG_P: a.ANG, TC: a.TC, plant_K: a.K, plant_taus: a.taus })),
  environment: { SCHED_LOOP_RATE: 400, INS_GYRO_RATE: 1, GyroSampleRate_effective: 2000, INS_GYRO_FILTER: 32, INS_HNTCH_ENABLE: 0, ATC_INPUT_TC: 0.15, PILOT_Y_RATE_TC: 0.10 },
  note: 'Simulation: 400 Hz outer attitude P + rate PID (same discrete equations as AnalyticTune.js transfer functions), 2000 Hz plant + INS biquad LPF, 3-sample transport delay, periodic multisine attitude target (48 lines, 0.3-120 Hz), 2 warm-up periods before logging. SIDD.Targ = shaped attitude command (theta_cmd); RATE.RDes = FLTT-filtered rate command; SIDD.Gx/Gy/Gz = raw gyro before INS filter; RATE.R/P/Y = INS-filtered gyro.',
};
fs.writeFileSync(path.join(path.dirname(OUT), 'synthetic_meta.json'), JSON.stringify(meta, null, 2));
console.log('meta written');

