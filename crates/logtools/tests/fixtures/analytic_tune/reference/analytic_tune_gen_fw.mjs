// Synthetic fixed-wing (ArduPlane_FW) SysID log for AnalyticTune SIDP/SIDD golden reference.
// FMT definitions for PARM/MSG/RATE/SIDD/SIDS are copied from apm-copter.bin; SIDP is defined with the field
// names that AnalyticTune.js load_fw_time_history_data reads (Aile,Elev,Rudd,rdes,pdes,DRll,DPit,Rll,Pit,aspd,eastas).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const SRC = 'G:/RGCS/nextgcs/data/logs/apm-copter.bin';
const OUT = 'G:/RGCS/nextgcs/crates/logtools/tests/fixtures/analytic_tune/synthetic_sysid_fw.bin';
const src = fs.readFileSync(SRC);
const fmts = {};
for (let o = 0; o + 89 <= src.length; o++) {
  if (src[o] === 0xa3 && src[o + 1] === 0x95 && src[o + 2] === 0x80) {
    const name = src.subarray(o + 5, o + 9).toString('latin1').replace(/\0/g, '');
    if (!(name in fmts)) fmts[name] = Buffer.from(src.subarray(o, o + 89));
    o += 88;
  }
}
for (const n of ['FMT', 'PARM', 'MSG', 'SIDD', 'SIDS']) if (!fmts[n]) throw new Error('missing FMT ' + n);
function fmtRecord(type, len, name, fmt, labels) {
  const b = Buffer.alloc(89); b[0] = 0xa3; b[1] = 0x95; b[2] = 0x80; b[3] = type; b[4] = len;
  b.write(name, 5, 'latin1'); b.write(fmt, 9, 'latin1'); b.write(labels, 25, 'latin1'); return b;
}
const sidpFmt = fmtRecord(11, 55, 'SIDP', 'Qffffffffff' + 'f', 'TimeUS,Aile,Elev,Rudd,rdes,pdes,DRll,DPit,Rll,Pit,aspd,eastas');
// format string: Q + 11 f = 12 fields; length = 3 + 8 + 44 = 55
const TYPE = { PARM: 32, MSG: 59, SIDD: 9, SIDS: 10, SIDP: 11 };
const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(Math.round(v))); return b; };
const rec = (type, payload) => Buffer.concat([Buffer.from([0xa3, 0x95, type]), payload]);
const fround = Math.fround;
const P = fround(0.12), I = fround(0.12), D = fround(0.0018), FF = fround(0.02), DFF = fround(0.0002);
const FLTT = fround(16), FLTD = fround(16), FLTE = 0;
const TCONST = 0.25, ASPD = 20.0, E2T = 1.0;
const ANG_P = 1 / TCONST;
const KS = []; for (let i = 0; i < 48; i++) { const f = 0.3 * Math.pow(120 / 0.3, i / 47); let k = Math.round(f * 10); if (!KS.includes(k)) KS.push(k); }
const D_AMP = 0.04, NOISE = 1e-6, RUN_T = 10, DT = 1 / 400, N = 4000;
const K_PLANT = 2.79 / (ASPD * ASPD); // keep loop gain comparable to the copter synthetic case
function makeRng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function gauss(rng) { const u = Math.max(1e-12, rng()); const v = rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
const rng = makeRng(0xf00d); const phi = KS.map(() => rng() * 2 * Math.PI);
const targ = new Float64Array(N);
for (let n = 0; n < N; n++) { let v = 0; for (let j = 0; j < KS.length; j++) { const w = 2 * Math.PI * KS[j] / N; const f = KS[j] / RUN_T; v += (D_AMP / (2 * Math.PI * f)) * Math.sin(w * n + phi[j]); } targ[n] = v; }
const alpha = (fc) => { if (fc <= 0) return 1; const rc = 1 / (2 * Math.PI * fc); return DT / (DT + rc); };
const aFLTT = alpha(FLTT), aFLTD = alpha(FLTD);
const fhi = 2000, sub = 5, dthi = 1 / fhi;
const ohm = Math.tan(Math.PI / (fhi / 32)); const cc = 1 + 2 * Math.cos(Math.PI / 4) * ohm + ohm * ohm;
const b0 = ohm * ohm / cc, b1 = 2 * b0, b2 = b0, a1 = 2 * (ohm * ohm - 1) / cc, a2 = (1 - 2 * Math.cos(Math.PI / 4) * ohm + ohm * ohm) / cc;
const aP1 = Math.exp(-dthi / 0.055), aP2 = Math.exp(-dthi / 0.018);
const kp = P * ASPD * ASPD, ki = I * ASPD * ASPD, kd = D * ASPD * ASPD, kff = FF * ASPD / E2T, kffd = DFF * ASPD / E2T;
let tcState = 0, flttState = 0, efState = 0, xState = 0, xPrev = 0, iState = 0, prevThetaCmd = 0, prevRdes = 0;
let theta = 0, x1 = 0, x2 = 0, bx1 = 0, bx2 = 0, by1 = 0, by2 = 0, gyroFilt = 0;
const delay = new Array(8).fill(0);
const out = { targ: new Float64Array(N), rdes: new Float64Array(N), r: new Float64Array(N), rout: new Float64Array(N), att: new Float64Array(N), attDes: new Float64Array(N), gx: new Float64Array(N) };
let maxAct = 0;
for (let cyc = 0; cyc < 3; cyc++) {
  for (let n = 0; n < N; n++) {
    const thetaCmd = targ[n];
    const dTheta = (thetaCmd - prevThetaCmd) / DT; prevThetaCmd = thetaCmd;
    const rateCmd = ANG_P * (thetaCmd - theta) + dTheta;
    flttState += aFLTT * (rateCmd - flttState); const rdes = flttState;
    const err = rdes - gyroFilt;
    const ef = err;
    const pp = kp * ef; iState += ki * DT * ef; xState += aFLTD * (ef - xState);
    const Dv = kd * (xState - xPrev) / DT; xPrev = xState;
    const FFv = kff * rdes + kffd * (rdes - prevRdes) / DT; prevRdes = rdes;
    const actuator = pp + iState + Dv + FFv; maxAct = Math.max(maxAct, Math.abs(actuator));
    let gyroRawLast = 0;
    for (let s = 0; s < sub; s++) {
      const u = delay.shift(); delay.push(actuator);
      x1 = aP1 * x1 + K_PLANT * (1 - aP1) * u;
      x2 = aP2 * x2 + (1 - aP2) * x1;
      const gyroRaw = x2 + NOISE * gauss(rng);
      const y = b0 * gyroRaw + b1 * bx1 + b2 * bx2 - a1 * by1 - a2 * by2;
      bx2 = bx1; bx1 = gyroRaw; by2 = by1; by1 = y; gyroFilt = y; theta += gyroFilt * dthi; gyroRawLast = gyroRaw;
    }
    if (cyc === 2) { out.targ[n] = thetaCmd; out.rdes[n] = rdes; out.r[n] = gyroFilt; out.rout[n] = actuator; out.att[n] = theta; out.attDes[n] = thetaCmd; out.gx[n] = gyroRawLast; }
  }
}
console.log('fw sim max|act|', maxAct.toFixed(4));
const chunks = [fmts.FMT, fmts.PARM, fmts.MSG, fmts.SIDD, fmts.SIDS, sidpFmt];
// rewrite FMT for FMT? keep copied FMT record; append SIDP format
{ const b = Buffer.alloc(64); b.write('ArduPlane V4.6.2 (analytic-tune-fw-synth)', 'latin1'); chunks.push(rec(TYPE.MSG, Buffer.concat([u64(0), b]))); }
const PARAMS = [
  ['SCHED_LOOP_RATE', 400], ['FSTRATE_ENABLE', 0], ['FSTRATE_DIV', 1], ['INS_GYRO_RATE', 1], ['INS_GYRO_FILTER', 32],
  ['INS_HNTCH_ENABLE', 0], ['INS_HNTCH_MODE', 0], ['INS_HNTCH_FREQ', 80], ['INS_HNTCH_BW', 40], ['INS_HNTCH_ATT', 40], ['INS_HNTCH_REF', 0], ['INS_HNTCH_FM_RAT', 1], ['INS_HNTCH_HMNCS', 3], ['INS_HNTCH_OPTS', 0],
  ['INS_HNTC2_ENABLE', 0], ['INS_HNTC2_MODE', 0], ['INS_HNTC2_FREQ', 0], ['INS_HNTC2_BW', 0], ['INS_HNTC2_ATT', 0], ['INS_HNTC2_REF', 0], ['INS_HNTC2_FM_RAT', 0], ['INS_HNTC2_HMNCS', 0], ['INS_HNTC2_OPTS', 0],
  ['RLL2SRV_TCONST', TCONST], ['PTCH2SRV_TCONST', 0.5], ['YAW2SRV_TCONST', 0.5],
  ['RLL_RATE_P', P], ['RLL_RATE_I', I], ['RLL_RATE_D', D], ['RLL_RATE_FF', FF], ['RLL_RATE_D_FF', DFF], ['RLL_RATE_FLTT', FLTT], ['RLL_RATE_FLTE', FLTE], ['RLL_RATE_FLTD', FLTD], ['RLL_RATE_NTF', 0], ['RLL_RATE_NEF', 0],
  ['PTCH_RATE_P', 0.12], ['PTCH_RATE_I', 0.12], ['PTCH_RATE_D', 0.0018], ['PTCH_RATE_FF', 0.02], ['PTCH_RATE_D_FF', 0.0002], ['PTCH_RATE_FLTT', 16], ['PTCH_RATE_FLTE', 0], ['PTCH_RATE_FLTD', 16], ['PTCH_RATE_NTF', 0], ['PTCH_RATE_NEF', 0],
  ['YAW_RATE_P', 0.2], ['YAW_RATE_I', 0.2], ['YAW_RATE_D', 0.0006], ['YAW_RATE_FF', 0], ['YAW_RATE_D_FF', 0], ['YAW_RATE_FLTT', 2.5], ['YAW_RATE_FLTE', 0], ['YAW_RATE_FLTD', 16], ['YAW_RATE_NTF', 0], ['YAW_RATE_NEF', 0],
];
for (let n = 1; n <= 8; n++) { PARAMS.push([`FILT${n}_TYPE`, 0], [`FILT${n}_NOTCH_FREQ`, 0], [`FILT${n}_NOTCH_Q`, 0], [`FILT${n}_NOTCH_ATT`, 0]); }
for (const [name, val] of PARAMS) { const nb = Buffer.alloc(16); nb.write(name, 'latin1'); chunks.push(rec(TYPE.PARM, Buffer.concat([u64(0), nb, f32(fround(val)), f32(fround(val))]))); }
const startUs = 10 * 1e6;
chunks.push(rec(TYPE.SIDS, Buffer.concat([u64(startUs), Buffer.from([20]), f32(1), f32(0), f32(0), f32(0), f32(0), f32(RUN_T), f32(0)])));
for (let n = 0; n < N; n++) {
  const tus = startUs + n * 2500; const tsec = tus / 1e6;
  const K = 1 / 0.01745;
  // SIDP: TimeUS,Aile,Elev,Rudd,rdes,pdes,DRll,DPit,Rll,Pit,aspd,eastas
  chunks.push(rec(TYPE.SIDP, Buffer.concat([u64(tus), f32(out.rout[n] * K), f32(0), f32(0), f32(out.rdes[n] * K), f32(0), f32(out.attDes[n] * K), f32(0), f32(out.att[n] * K), f32(0), f32(ASPD), f32(E2T)])));
  // SIDD: TimeUS,Time,Targ,F,Gx,Gy,Gz,Ax,Ay,Az
  chunks.push(rec(TYPE.SIDD, Buffer.concat([u64(tus), f32(tsec), f32(out.targ[n] * K), f32(0), f32(out.gx[n] * K), f32(0), f32(0), f32(0), f32(0), f32(0)])));
}
const buf = Buffer.concat(chunks); fs.writeFileSync(OUT, buf);
const sha = crypto.createHash('sha256').update(buf).digest('hex');
console.log('wrote', OUT, buf.length, 'bytes sha256', sha);
const meta = { description: 'Synthetic ArduPlane_FW SysID log for AnalyticTune SIDP/SIDD golden (not a real flight log).', file: 'synthetic_sysid_fw.bin', bytes: buf.length, sha256: sha, generator: 'analytic_tune_gen_fw.mjs', k_plant: K_PLANT, aspeed: ASPD, eas2tas: E2T, rll_rate: { P, I, D, FF, D_FF: DFF, FLTT, FLTE, FLTD }, rll2srv_tconst: TCONST, sidp_format: 'Qfffffffffff', sidp_fields: 'TimeUS,Aile,Elev,Rudd,rdes,pdes,DRll,DPit,Rll,Pit,aspd,eastas', note: 'Same closed-loop simulation as the copter synthetic log, adapted to fixed wing: PID gains scaled by aspeed^2, plant K divided by aspeed^2, no input TC (FW tc_freq=0), angle P=1/TCONST. SIDP.Aile=actuator/0.01745, rdes=rate_cmd/0.01745, DRll/Rll=att/0.01745, SIDD.Targ=theta_cmd/0.01745, Gx=gyro_raw/0.01745, aspd=20, eastas=1.' };
fs.writeFileSync(path.dirname(OUT) + '/synthetic_fw_meta.json', JSON.stringify(meta, null, 2));