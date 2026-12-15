// Compute expected metrics (RGCS AnalyticTune extension) from the real WebTools reference curves.
// Mirrors the Rust metric definitions in crates/logtools/src/analytic_tune.rs (band 0.5..30 Hz).
import fs from 'node:fs';
const P = 'G:/RGCS/nextgcs/crates/logtools/tests/fixtures/analytic_tune/golden_fw.json';
const g = JSON.parse(fs.readFileSync(P, 'utf8'));
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const r6 = (x) => fin(x) ? Math.round(x * 1e6) / 1e6 : null;
const LO = 0.5, HI = 30.0;
const inb = (f) => f >= LO && f <= HI;

function lowFreq(mag, freq) { for (let i = 0; i < mag.length; i++) if (inb(freq[i]) && fin(mag[i])) return r6(mag[i]); return null; }
function peak(mag, freq) {
  let p = -Infinity, pf = null;
  for (let i = 0; i < mag.length; i++) if (inb(freq[i]) && fin(mag[i]) && mag[i] > p) { p = mag[i]; pf = freq[i]; }
  return { peak_gain_db: r6(fin(p) ? p : NaN), peak_freq_hz: r6(pf) };
}
function bandwidth(mag, freq) {
  let ref = null, prev = -1;
  for (let i = 0; i < mag.length; i++) {
    if (!inb(freq[i]) || !fin(mag[i])) continue;
    if (ref === null) { ref = mag[i]; prev = i; continue; }
    if (mag[i] <= ref - 3.0) {
      if (prev < 0 || mag[prev] <= ref - 3.0) return null;
      const t = (ref - 3.0 - mag[prev]) / (mag[i] - mag[prev]);
      return r6(freq[prev] * Math.pow(freq[i] / freq[prev], t));
    }
    prev = i;
  }
  return null;
}
function unwrap(phase) {
  const out = []; let prev = null, acc = 0;
  for (const p of phase) {
    if (!fin(p)) { out.push(NaN); continue; }
    if (prev === null) acc = p; else { let d = p - prev; while (d > 180) d -= 360; while (d < -180) d += 360; acc += d; }
    prev = p; out.push(acc);
  }
  return out;
}
function margins(ol, freq, Lm) {
  const mag = [], ph = [];
  for (let i = 0; i < Math.min(Lm, ol.mag_db.length, ol.phase_deg.length); i++) { mag.push(ol.mag_db[i]); ph.push(ol.phase_deg[i]); }
  let v = 0; while (v < mag.length && fin(mag[v]) && fin(ph[v])) v++;
  const res = { crossover_hz: null, phase_margin_deg: null, phase_crossover_hz: null, gain_margin_db: null, low_freq_gain_db: lowFreq(mag, freq) };
  if (v < 2) return res;
  const u = unwrap(ph.slice(0, v));
  // limit to metric band (0.5..30 Hz): only crossings between two in-band finite bins count
  let first = -1, last = -1;
  for (let i = 0; i < v; i++) { if (inb(freq[i])) { if (first < 0) first = i; last = i; } }
  if (first < 0 || last <= first) return res;
  for (let i = first + 1; i <= last; i++) {
    if (mag[i-1] >= 0 && mag[i] < 0) {
      const t = (0 - mag[i-1]) / (mag[i] - mag[i-1]);
      const f = freq[i-1] * Math.pow(freq[i] / freq[i-1], t);
      let pm = 180 + (u[i-1] + t * (u[i] - u[i-1])); while (pm > 180) pm -= 360; while (pm <= -180) pm += 360;
      res.crossover_hz = r6(f); res.phase_margin_deg = r6(pm); break;
    }
  }
  for (let i = first + 1; i <= last; i++) {
    if (u[i-1] > -180 && u[i] <= -180) {
      const t = (-180 - u[i-1]) / (u[i] - u[i-1]);
      const f = freq[i-1] * Math.pow(freq[i] / freq[i-1], t);
      const mc = mag[i-1] + t * (mag[i] - mag[i-1]);
      res.phase_crossover_hz = r6(f); res.gain_margin_db = r6(-mc); break;
    }
  }
  return res;
}
function coherenceStats(coh, freq, thr) {
  let sum = 0, n = 0, low = 0, total = 0;
  for (let i = 0; i < freq.length; i++) {
    if (freq[i] < 0.5 || freq[i] > 20.0) continue;
    total++; if (fin(coh[i])) { sum += coh[i]; n++; if (coh[i] < thr) low++; }
  }
  return { mean: n ? r6(sum / n) : null, low_bins: low, bins: total };
}
function fit(meas, pred, freq, coh, Lm) {
  let s = 0, n = 0;
  for (let i = 0; i < Lm; i++) {
    if (freq[i] < 0.5 || freq[i] > 20.0) continue;
    if (!fin(meas[i]) || !fin(pred[i]) || !fin(coh[i]) || coh[i] < 0.5) continue;
    const d = meas[i] - pred[i]; s += d * d; n++;
  }
  return { rms_error_db: n ? r6(Math.sqrt(s / n)) : null, bins: n };
}

for (const c of g.cases) {
  const r = c.reference; const Lm = r.freq_hz.length; const freq = r.freq_hz;
  const sl = (a) => a.slice(0, Lm);
  const m = {};
  const mag = (name) => sl(r.predicted[name].mag_db);
  m.metric_band_hz = [LO, HI];
  m.rate_loop = {
    open_loop: margins(r.open_loop.rate_ctrl, freq, Lm),
    closed_loop: { low_freq_gain_db: lowFreq(mag('rate_ctrl'), freq), bandwidth_hz: bandwidth(mag('rate_ctrl'), freq), ...peak(mag('rate_ctrl'), freq) },
  };
  m.att_loop = {
    open_loop: margins(r.open_loop.att_ctrl, freq, Lm),
    closed_loop: { low_freq_gain_db: lowFreq(mag('att_ctrl_ff'), freq), bandwidth_hz: bandwidth(mag('att_ctrl_ff'), freq), ...peak(mag('att_ctrl_ff'), freq) },
  };
  m.disturbance_rejection = { low_freq_gain_db: lowFreq(mag('drb'), freq), ...peak(mag('drb'), freq) };
  m.coherence = { band_hz: [0.5, 20.0], threshold: 0.5, bare_ac: coherenceStats(sl(r.coherence.bare_ac), freq, 0.5), rate_ctrl: coherenceStats(sl(r.coherence.rate_ctrl), freq, 0.5), att_ctrl: coherenceStats(sl(r.coherence.att_ctrl), freq, 0.5) };
  m.fit = { band_hz: [0.5, 20.0], min_coherence: 0.5, rate_ctrl: fit(sl(r.measured.rate_ctrl.mag_db), mag('rate_ctrl'), freq, sl(r.coherence.rate_ctrl), Lm), att_ctrl: fit(sl(r.measured.att_ctrl.mag_db), mag('att_ctrl_ff'), freq, sl(r.coherence.att_ctrl), Lm) };
  c.expected_metrics = m;
  console.log('==', c.name, 'rate', JSON.stringify(m.rate_loop), 'att', JSON.stringify(m.att_loop), 'drb', JSON.stringify(m.disturbance_rejection));
}
g.meta.metrics_spec = {
  note: 'expected_metrics computed in .tmp/webtools/analytic_tune_metrics.mjs from the real WebTools reference curves using the same definitions as Rust; these metrics are an RGCS extension (not shown by WebTools). Band 0.5..30 Hz is a heuristic control-band width; curves still cover 0..Nyquist.',
  definitions: {
    metric_band_hz: 'closed-loop bandwidth/peak/low_freq and open-loop margin crossings only use bins with 0.5 <= f <= 30 Hz.',
    bandwidth_hz: 'first frequency in band where closed-loop |H| falls 3 dB below its first in-band finite value; log-frequency linear interpolation of dB.',
    peak_gain_db: 'maximum |H| over in-band finite bins; peak_freq_hz is its frequency (first on tie).',
    low_freq_gain_db: 'first in-band finite magnitude of the curve.',
    open_loop: 'L_rate = H_acft * PID_rate * INS; L_att = AngP * Ret_rate (upstream calculate_predicted_TF intermediates; open-loop arrays built in the page with upstream functions, stored under reference.open_loop). crossover_hz/phase_margin_deg: first downward 0 dB crossing of |L| in band; PM=180+unwrapped phase (normalized to (-180,180]). phase_crossover_hz/gain_margin_db: first downward crossing of unwrapped phase through -180 deg in band; GM=-|L|dB. Linear interpolation in log-frequency. Null when no crossing in band.',
    coherence: 'mean over bins with 0.5<=f<=20 Hz; low_bins counts finite coherence<0.5.',
    fit: 'RMS dB difference measured vs predicted over 0.5..20 Hz bins with measured coherence>=0.5 (diagnostic only).',
  },
};
fs.writeFileSync(P, JSON.stringify(g));
console.log('updated golden with expected_metrics');