import { fftInPlace, hann, magnitudeSpectrum } from '../web/src/render/fft.ts';
function assert(cond, msg) { if (!cond) { console.log('FAIL: ' + msg); process.exit(1); } }
const n = 1024, fs = 200;
const w = hann(n);

const sig = new Float64Array(n);
for (let i = 0; i < n; i++) sig[i] = Math.sin(2 * Math.PI * 10 * i / fs);
const mag = magnitudeSpectrum(sig, w);
let peakIdx = 1;
for (let k = 1; k < mag.length; k++) if (mag[k] > mag[peakIdx]) peakIdx = k;
console.log('峰值 ' + (peakIdx*fs/n).toFixed(2) + ' Hz  幅度 ' + mag[peakIdx].toFixed(4));
assert(Math.abs(peakIdx*fs/n - 10) < 0.5, '峰值频率');
assert(Math.abs(mag[peakIdx] - 1.0) < 0.1, '幅度约 1.0');

const sig25 = new Float64Array(n);
for (let i = 0; i < n; i++) sig25[i] = 0.25 * Math.sin(2 * Math.PI * 10 * i / fs);
const mag25 = magnitudeSpectrum(sig25, w);
console.log('0.25 输入 -> 谱峰 ' + mag25[peakIdx].toFixed(4));
assert(Math.abs(mag25[peakIdx] - 0.25) < 0.03, '线性');

const sig2 = new Float64Array(n);
for (let i = 0; i < n; i++) sig2[i] = 0.5*Math.sin(2*Math.PI*10*i/fs) + 2.0*Math.sin(2*Math.PI*40*i/fs);
const mag2 = magnitudeSpectrum(sig2, w);
const m40 = mag2[Math.round(40*n/fs)];
console.log('双音 40Hz=' + m40.toFixed(3));
assert(Math.abs(m40 - 2.0) < 0.2, '2.0 幅度读出 2.0');

const mag3 = magnitudeSpectrum(new Float64Array(n).fill(2.0), w);
console.log('DC bin0=' + mag3[0].toFixed(4) + '  bin1=' + mag3[1].toFixed(4) + '  bin2=' + mag3[2].toFixed(4));
assert(Math.abs(mag3[0] - 2.0) < 0.05, 'DC 约 2.0');
console.log('（bin1/bin2 非零是 Hann 窗的主瓣宽度，不是算法错）');

let threw = false;
try { fftInPlace(new Float64Array(100), new Float64Array(100)); } catch { threw = true; }
assert(threw, '非 2 的幂抛错');

const t0 = performance.now();
for (let i = 0; i < 100; i++) magnitudeSpectrum(sig, w);
console.log('1024 点 FFT x100 = ' + (performance.now() - t0).toFixed(1) + ' ms');
console.log('全部通过');
