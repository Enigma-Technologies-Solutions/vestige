// The outer code: added after editing, three a second. Each signs a thumbnail of everything in the picture except the
// code's own box, and a fingerprint of the sound, so a code only fits the moment it was made for.
//
// Bytes: version 1 ‖ video id 8 ‖ index 2 ‖ total 2 ‖ segment ms 2 ‖ aspect 2 ‖ cols 1 ‖ rows 1 ‖ box col 1 ‖ box row 1 ‖
//        inner link 8 ‖ inner first 4 ‖ inner count 1 ‖ motion 1 ‖ sound 11 ‖ picture (varies) ‖ tail 68
// Tail, version 2 (each code signed by a P-256 key): key tag 4 ‖ signature 64
// Tail, version 3 (one wallet signature for the whole video, see wallet.mjs): chunk count 1 ‖ chunk 67
import { p256 } from "@noble/curves/nist.js";
import { base45, unbase45, concat, fromHex, keyTag, lowS, toHex } from "./codec.mjs";
import { DIFFS, HOPS } from "./sound.mjs";

const PREFIXES = { "VP2:": 2, "VP3:": 3 };
export const isOuter = (text) => text.slice(0, 4) in PREFIXES;
export const FPS = 30; // the rate at which thumbnails are averaged
export const PER_SEGMENT = 10; // frames, so three codes a second
export const FINE = 3; // fine cells along each side of a grid cell
export const BOX = 3; // the code's box, in grid cells each way
const HEAD = 35, SOUND = 11, TAIL = 68;
export const CHUNK = TAIL - 1; // bytes of a wallet endorsement per code
const DOMAIN = new TextEncoder().encode("vestige.video.segment.v2");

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

// Per-cell luma and chroma (BT.601 weights, 0 to 255) of an RGB thumbnail.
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
// Thumbnails are fine: FINE × cols by FINE × rows cells.
export function summarize(frames, g) {
  const w = g.cols * FINE, n = w * g.rows * FINE;
  const mean = { y: new Float32Array(n), cb: new Float32Array(n), cr: new Float32Array(n) };
  for (const f of frames) for (const k of ["y", "cb", "cr"]) for (let i = 0; i < n; i++) mean[k][i] += f[k][i] / frames.length;
  let motion = 0;
  for (const f of frames) {
    let sum = 0, count = 0;
    for (let i = 0; i < n; i++)
      if (!inBox(g, Math.floor((i % w) / FINE), Math.floor(i / w / FINE))) sum += Math.abs(f.y[i] - mean.y[i]), count++;
    motion = Math.max(motion, sum / count);
  }
  return { ...mean, motion };
}

// What is signed, as [value, bin edges]:
// - brightness of each grid cell, in 16 steps;
// - how a third of its fine cells differ from it, in 8 uneven steps, tightest near zero. Three codes cover them all;
// - colour of each 2 × 2 block of cells, in 16 steps: Cb in even codes, Cr in odd ones.
const LUMA = Array.from({ length: 15 }, (_, i) => (i + 1) * 16);
const CHROMA = Array.from({ length: 15 }, (_, i) => 64 + (i + 1) * 8);
const DETAIL = [-40, -20, -8, 0, 8, 20, 40];
function values(mean, g, index) {
  const w = g.cols * FINE, out = [];
  const average = (plane, c, r) => {
    let sum = 0;
    for (let j = 0; j < FINE; j++) for (let i = 0; i < FINE; i++) sum += plane[(r * FINE + j) * w + c * FINE + i];
    return sum / FINE ** 2;
  };
  for (let r = 0; r < g.rows; r++)
    for (let c = 0; c < g.cols; c++) {
      if (inBox(g, c, r)) continue;
      const whole = average(mean.y, c, r);
      out.push({ kind: "luma", v: whole, edges: LUMA, bits: 4, c, r });
      for (let j = 0; j < FINE; j++)
        for (let i = 0; i < FINE; i++)
          if ((i + j) % FINE === index % FINE)
            out.push({ kind: "detail", v: mean.y[(r * FINE + j) * w + c * FINE + i] - whole, edges: DETAIL, bits: 3, c: c + i / FINE, r: r + j / FINE });
    }
  const plane = index % 2 ? mean.cr : mean.cb;
  for (let r = 0; r < g.rows; r += 2)
    for (let c = 0; c < g.cols; c += 2) {
      let sum = 0, n = 0;
      for (const [cc, rr] of [[c, r], [c + 1, r], [c, r + 1], [c + 1, r + 1]])
        if (cc < g.cols && rr < g.rows && !inBox(g, cc, rr)) sum += average(plane, cc, rr), n++;
      if (n) out.push({ kind: "chroma", v: sum / n, edges: CHROMA, bits: 4, c, r });
    }
  return out;
}

function pack(items) {
  const out = new Uint8Array(Math.ceil(items.reduce((s, [, bits]) => s + bits, 0) / 8));
  let at = 0;
  for (const [value, bits] of items) for (let b = bits - 1; b >= 0; b--, at++) if ((value >> b) & 1) out[at >> 3] |= 128 >> (at & 7);
  return out;
}
function unpack(bytes, sizes) {
  let at = 0;
  return sizes.map((bits) => {
    let v = 0;
    for (let b = 0; b < bits; b++, at++) v = (v << 1) | ((bytes[at >> 3] >> (7 - (at & 7))) & 1);
    return v;
  });
}

export const fingerprint = (mean, g, index) => pack(values(mean, g, index).map((x) => [x.edges.filter((e) => x.v >= e).length, x.bits]));

// How far each measured value lies outside the step that was signed. 0 is a match.
export function mismatch(mean, g, index, signed) {
  const all = values(mean, g, index), steps = unpack(signed, all.map((x) => x.bits));
  return all.map(({ kind, v, edges, c, r }, i) => ({
    kind, c, r, error: Math.max(0, (edges[steps[i] - 1] ?? -Infinity) - v, v - (edges[steps[i]] ?? Infinity)),
  }));
}

export const packSound = (s) => pack([[s.level, 4], ...s.diffs.map((d) => [d > 0 ? 1 : 0, 1])]);
export function unpackSound(b) {
  const [level, ...bits] = unpack(b, [4, ...Array(HOPS * DIFFS).fill(1)]);
  return { level, bits };
}

// ---- Code ----

export const outerBody = (f) =>
  concat(uint(f.version, 1), f.video, uint(f.index, 2), uint(f.total, 2), uint(f.ms, 2), uint(f.aspect, 2), uint(f.cols, 1),
    uint(f.rows, 1), uint(f.boxCol, 1), uint(f.boxRow, 1), f.innerLink, uint(f.innerFirst, 4), uint(f.innerCount, 1),
    uint(f.motion, 1), f.sound, f.print);

/** key: a WebCrypto P-256 private key; tag: keyTag() of its public key. */
export async function signOuter(f, key, tag) {
  const b = outerBody({ ...f, version: 2 });
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, concat(DOMAIN, b));
  return "VP2:" + base45(concat(b, tag, lowS(new Uint8Array(sig))));
}

/** f.version must be 3. The chunk is part of a wallet endorsement covering every code's body. */
export function walletOuter(f, chunk, chunks) {
  const tail = new Uint8Array(CHUNK);
  tail.set(chunk);
  return "VP3:" + base45(concat(outerBody(f), uint(chunks, 1), tail));
}

export function decodeOuter(text) {
  if (!isOuter(text)) throw new Error("Not an outer code");
  const b = unbase45(text.slice(4)), version = PREFIXES[text.slice(0, 4)];
  if (b.length <= HEAD + SOUND + TAIL || b[0] !== version) throw new Error("Unsupported outer code");
  let i = 1;
  const take = (n) => b.slice(i, (i += n));
  const f = {
    version, video: take(8), index: num(take(2)), total: num(take(2)), ms: num(take(2)), aspect: num(take(2)), cols: num(take(1)),
    rows: num(take(1)), boxCol: num(take(1)), boxRow: num(take(1)), innerLink: take(8), innerFirst: num(take(4)),
    innerCount: num(take(1)), motion: num(take(1)),
  };
  f.sound = take(SOUND);
  f.print = take(b.length - i - TAIL);
  if (version === 2) (f.keyTag = take(4)), (f.signature = take(64));
  else (f.chunks = num(take(1))), (f.chunk = take(CHUNK));
  const n = f.cols * f.rows, plane = new Float32Array(Math.min(n, 400) * FINE ** 2);
  if (f.cols < 6 || f.rows < 6 || n > 400 || f.boxCol + BOX > f.cols || f.boxRow + BOX > f.rows || f.index >= f.total || !f.ms ||
    fingerprint({ y: plane, cb: plane, cr: plane }, f, f.index).length !== f.print.length) throw new Error("Malformed outer code");
  return f;
}

// The public key (x ‖ y) behind a version 2 code, or null.
export async function outerKey(f) {
  const digest = await sha256(concat(DOMAIN, outerBody(f)));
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
