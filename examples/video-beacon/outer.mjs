// The outer code: added after editing, one per segment of the finished video. It signs a coarse thumbnail of
// everything in the picture except the code's own box, so a code only fits the video it was made for.
//
// Bytes: version 1 ‖ video id 8 ‖ index 2 ‖ total 2 ‖ segment ms 2 ‖ aspect 2 ‖ cols 1 ‖ rows 1 ‖ box col 1 ‖ box row 1 ‖
//        inner link 8 ‖ inner first 4 ‖ inner count 1 ‖ motion 1 ‖ fingerprint (varies) ‖ key tag 4 ‖ signature 64
import { p256 } from "@noble/curves/nist.js";
import { base45, unbase45, concat, fromHex, keyTag, lowS, toHex } from "./codec.mjs";

export const OUTER_PREFIX = "VP1:";
export const SEGMENT = 1; // seconds
export const FPS = 30; // the rate at which thumbnails are averaged
export const BOX = 3; // the code's box, in grid cells each way
const VERSION = 1, HEAD = 35, TAIL = 68;
const DOMAIN = new TextEncoder().encode("vestige.video.segment.v1");

const uint = (v, size) => fromHex(BigInt(v).toString(16).padStart(size * 2, "0"));
const num = (b) => Number(BigInt(toHex(b)));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));

// ---- Grid ----

// About 144 roughly square cells, whatever the shape: 9 × 16 for a portrait phone video.
export function gridFor(width, height) {
  const side = (r) => Math.min(24, Math.max(6, Math.round(12 * Math.sqrt(r))));
  return { cols: side(width / height), rows: side(height / width) };
}
export const inBox = (g, col, row) => col >= g.boxCol && col < g.boxCol + BOX && row >= g.boxRow && row < g.boxRow + BOX;

// Per-cell luma and chroma (BT.601 weights, 0 to 255) of a cols × rows RGB thumbnail.
export function toCells(rgb) {
  const n = rgb.length / 3, y = new Float32Array(n), cb = new Float32Array(n), cr = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2];
    y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    cb[i] = 128 + (b - y[i]) * 0.564;
    cr[i] = 128 + (r - y[i]) * 0.713;
  }
  return { y, cb, cr };
}

// Mean thumbnail over a segment, and how far its frames stray from that mean (so a brief insert or a still shows).
export function summarize(frames, g) {
  const n = g.cols * g.rows, mean = { y: new Float32Array(n), cb: new Float32Array(n), cr: new Float32Array(n) };
  for (const f of frames) for (const k of ["y", "cb", "cr"]) for (let i = 0; i < n; i++) mean[k][i] += f[k][i] / frames.length;
  let motion = 0;
  for (const f of frames) {
    let sum = 0, count = 0;
    for (let i = 0; i < n; i++) if (!inBox(g, i % g.cols, Math.floor(i / g.cols))) sum += Math.abs(f.y[i] - mean.y[i]), count++;
    motion = Math.max(motion, sum / count);
  }
  return { ...mean, motion };
}

// What is signed: luma for each cell in 16 steps of 16, then Cb and Cr for each 2 × 2 block in 16 steps of 8.
function values(mean, g) {
  const out = [];
  for (let r = 0; r < g.rows; r++)
    for (let c = 0; c < g.cols; c++)
      if (!inBox(g, c, r)) out.push({ v: mean.y[r * g.cols + c], base: 0, step: 16, kind: "luma", c, r });
  for (const kind of ["cb", "cr"])
    for (let r = 0; r < g.rows; r += 2)
      for (let c = 0; c < g.cols; c += 2) {
        let sum = 0, n = 0;
        for (const [cc, rr] of [[c, r], [c + 1, r], [c, r + 1], [c + 1, r + 1]])
          if (cc < g.cols && rr < g.rows && !inBox(g, cc, rr)) sum += mean[kind][rr * g.cols + cc], n++;
        if (n) out.push({ v: sum / n, base: 64, step: 8, kind, c, r });
      }
  return out;
}

export function fingerprint(mean, g) {
  const q = values(mean, g).map((x) => Math.min(15, Math.max(0, Math.floor((x.v - x.base) / x.step))));
  return Uint8Array.from({ length: Math.ceil(q.length / 2) }, (_, i) => (q[i * 2] << 4) | (q[i * 2 + 1] ?? 0));
}

// How far each measured value lies outside the step that was signed. 0 is a match.
export function mismatch(mean, g, signed) {
  const errors = values(mean, g).map((x, i) => {
    const q = i % 2 ? signed[i >> 1] & 15 : signed[i >> 1] >> 4;
    const low = q === 0 ? -Infinity : x.base + q * x.step, high = q === 15 ? Infinity : x.base + (q + 1) * x.step;
    return { ...x, error: Math.max(0, low - x.v, x.v - high) };
  });
  const worst = (luma) => errors.filter((e) => (e.kind === "luma") === luma).reduce((a, b) => (b.error > a.error ? b : a));
  return { luma: worst(true), chroma: worst(false), mean: errors.reduce((s, e) => s + e.error, 0) / errors.length };
}

// ---- Code ----

const body = (f) =>
  concat(uint(VERSION, 1), f.video, uint(f.index, 2), uint(f.total, 2), uint(f.ms, 2), uint(f.aspect, 2), uint(f.cols, 1),
    uint(f.rows, 1), uint(f.boxCol, 1), uint(f.boxRow, 1), f.innerLink, uint(f.innerFirst, 4), uint(f.innerCount, 1),
    uint(f.motion, 1), f.print);

/** key: a WebCrypto P-256 private key; tag: keyTag() of its public key. */
export async function signOuter(f, key, tag) {
  const b = body(f);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, concat(DOMAIN, b));
  return OUTER_PREFIX + base45(concat(b, tag, lowS(new Uint8Array(sig))));
}

export function decodeOuter(text) {
  if (!text.startsWith(OUTER_PREFIX)) throw new Error("Not an outer code");
  const b = unbase45(text.slice(OUTER_PREFIX.length));
  if (b.length <= HEAD + TAIL || b[0] !== VERSION) throw new Error("Unsupported outer code");
  let i = 1;
  const take = (n) => b.slice(i, (i += n));
  const f = {
    video: take(8), index: num(take(2)), total: num(take(2)), ms: num(take(2)), aspect: num(take(2)), cols: num(take(1)),
    rows: num(take(1)), boxCol: num(take(1)), boxRow: num(take(1)), innerLink: take(8), innerFirst: num(take(4)),
    innerCount: num(take(1)), motion: num(take(1)),
  };
  f.print = take(b.length - i - TAIL);
  f.keyTag = take(4);
  f.signature = take(64);
  const n = f.cols * f.rows;
  const blank = { y: new Float32Array(n), cb: new Float32Array(n), cr: new Float32Array(n) };
  if (f.cols < 6 || f.rows < 6 || n > 400 || f.boxCol + BOX > f.cols || f.boxRow + BOX > f.rows || f.index >= f.total || !f.ms ||
    fingerprint(blank, f).length !== f.print.length) throw new Error("Malformed outer code");
  return f;
}

// The public key (x ‖ y) behind an outer code, or null.
export async function outerKey(f) {
  const digest = await sha256(concat(DOMAIN, body(f)));
  for (const bit of [0, 1]) {
    try {
      const key = p256.Signature.fromCompact(f.signature).addRecoveryBit(bit).recoverPublicKey(digest).toRawBytes(false).slice(1);
      if (same(await keyTag(key), f.keyTag)) return key;
    } catch {}
  }
  return null;
}

// Ties an outer code to one phone key and recording session.
export const innerLink = async (key, session) => (await sha256(concat(key, session))).slice(0, 8);
