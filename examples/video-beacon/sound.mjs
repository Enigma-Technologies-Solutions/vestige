// A fingerprint of a moment of sound that survives lossy re-encoding: whether the energy in each frequency band rises
// or falls against its neighbour, compared with a moment earlier (after Haitsma and Kalker, 2002). Changing the volume
// or the codec leaves most of these signs alone; different sound flips about half of them.
export const RATE = 8000;
export const HOPS = 3; // fingerprints per segment
export const DIFFS = 28; // signs in each
const BANDS = DIFFS + 1, SIZE = 2048, LOW = 200, HIGH = 3600;
export const SILENT = 3; // levels up to this (about -66 dBFS) count as silence

const hann = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE));
const edges = Array.from({ length: BANDS + 1 }, (_, i) => Math.round((LOW * (HIGH / LOW) ** (i / BANDS) * SIZE) / RATE));

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j], re[i]];
  }
  for (let len = 2; len <= n; len <<= 1)
    for (let k = 0; k < len / 2; k++) {
      const c = Math.cos((-2 * Math.PI * k) / len), s = Math.sin((-2 * Math.PI * k) / len);
      for (let i = k; i < n; i += len) {
        const j = i + len / 2, x = re[j] * c - im[j] * s, y = re[j] * s + im[j] * c;
        re[j] = re[i] - x, im[j] = im[i] - y;
        re[i] += x, im[i] += y;
      }
    }
}

// Log energy per band around a moment, in seconds.
function bands(pcm, time) {
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE), start = Math.round(time * RATE) - SIZE / 2;
  for (let i = 0; i < SIZE; i++) re[i] = (pcm[start + i] ?? 0) * hann[i];
  fft(re, im);
  return Array.from({ length: BANDS }, (_, b) => {
    let sum = 1e-9;
    for (let k = edges[b]; k < Math.max(edges[b] + 1, edges[b + 1]); k++) sum += re[k] ** 2 + im[k] ** 2;
    return Math.log(sum);
  });
}

/** pcm: mono samples from -1 to 1 at RATE. level: 0 to 15, in steps of 6 dB. diffs: signed strengths, one per bit. */
export function listen(pcm, from, seconds) {
  let sum = 0;
  const a = Math.max(0, Math.round(from * RATE)), b = Math.min(pcm.length, Math.round((from + seconds) * RATE));
  for (let i = a; i < b; i++) sum += pcm[i] ** 2;
  const db = b > a ? 10 * Math.log10(sum / (b - a) + 1e-10) : -100;
  const diffs = [];
  for (let h = 0; h < HOPS; h++) {
    const at = from + ((h + 0.5) * seconds) / HOPS, now = bands(pcm, at), before = bands(pcm, at - 0.12);
    for (let i = 0; i < DIFFS; i++) diffs.push(now[i] - now[i + 1] - (before[i] - before[i + 1]));
  }
  return { db, level: Math.min(15, Math.max(0, Math.round((db + 84) / 6))), diffs };
}

/** Share of the measured strength that disagrees with the signed bits: near 0 for the same sound, 0.5 for another. */
export function disagreement(diffs, bits) {
  let wrong = 0, all = 0;
  diffs.forEach((d, i) => {
    all += Math.abs(d);
    if (d > 0 !== Boolean(bits[i])) wrong += Math.abs(d);
  });
  return all ? wrong / all : 0;
}
