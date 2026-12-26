// Checks the codes read from a video. Pure logic: reading frames and fetching blocks are passed in, so tests need neither.
import { p256 } from "@noble/curves/nist.js";
import { NETWORK, MAX_AGE, decode, statementMessage, keyTag, toHex } from "./codec.mjs";

// How far a step between two codes may differ between the video's clock and the phone's before it counts as an edit.
// Honest steps differ by the RPC and drawing delay plus one sampled frame.
export const STEP_TOLERANCE = 0.75;
// Longest stretch of video without a new code.
export const MAX_SILENCE = 4;
const BLOCK_AGE_LIMIT = 10; // seconds from a block's timestamp to the phone's clock when it signed

const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// The public key (x ‖ y) behind a code's signature, or null if neither candidate matches the code's key tag.
async function recoverKey(code, blockHash) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", statementMessage(code, blockHash)));
  for (const bit of [0, 1]) {
    try {
      const sig = p256.Signature.fromCompact(code.signature).addRecoveryBit(bit);
      const key = sig.recoverPublicKey(digest).toRawBytes(false).slice(1);
      if (sameBytes(await keyTag(key), code.keyTag)) return key;
    } catch {}
  }
  return null;
}

/**
 * sightings: [{ time, text }], one per frame where a beacon code was read, in video order.
 * getBlock: async (number) => ({ hash: Uint8Array, timestamp: seconds }) or null when the chain has no such block.
 * signer: expected public key as 0x + 128 hex digits (x ‖ y), optional.
 */
export async function analyze({ sightings, duration, getBlock, signer }) {
  const codes = [];
  for (const s of sightings) {
    const last = codes.at(-1);
    if (last?.text === s.text) last.until = s.time;
    else codes.push({ text: s.text, from: s.time, until: s.time });
  }

  await Promise.all(codes.map(async (c) => {
    try {
      Object.assign(c, decode(c.text));
    } catch (e) {
      return void (c.problem = e.message);
    }
    if (c.chainId !== NETWORK.chainId) return void (c.problem = "different chain: " + c.chainId);
    if (c.maxAge !== MAX_AGE) return void (c.problem = "unexpected window: " + c.maxAge);
    const block = await getBlock(c.blockNumber);
    if (!block) return void (c.problem = "block not found on chain");
    if (!sameBytes(block.hash.slice(0, 8), c.hashPrefix)) return void (c.problem = "block hash differs from the chain");
    c.blockAge = c.ms / 1000 - block.timestamp;
    c.key = await recoverKey(c, block.hash);
    if (!c.key) c.problem = "signature doesn't match";
  }));

  const checks = [];
  const check = (id, ok, detail) => checks.push({ id, ok, detail });
  const good = codes.filter((c) => !c.problem), bad = codes.filter((c) => c.problem);
  const at = (t) => t.toFixed(1) + " s";

  check("signatures", good.length > 0 && !bad.length,
    !codes.length ? "no beacon codes found"
      : bad.length ? bad.map((c) => `at ${at(c.from)}: ${c.problem}`).join("; ")
        : `${good.length} codes, each signed over a real block hash`);
  if (!good.length) return { ok: false, checks, edits: [], codes, signer: null };

  const keys = new Set(good.map((c) => toHex(c.key))), sessions = new Set(good.map((c) => toHex(c.session)));
  const [key] = keys;
  check("one signer", keys.size === 1 && sessions.size === 1, `${keys.size} key(s), ${sessions.size} session(s)`);
  // The key tag is only 4 bytes, so naming the signer needs the full key.
  if (signer) check("expected signer", keys.size === 1 && key === signer.toLowerCase(), key === signer.toLowerCase() ? "matches" : "a different key signed");

  const late = good.filter((c) => c.blockAge < -2 || c.blockAge > BLOCK_AGE_LIMIT);
  const ages = good.map((c) => c.blockAge);
  check("fresh blocks", !late.length, `signed ${Math.min(...ages).toFixed(1)} to ${Math.max(...ages).toFixed(1)} s after each block, by the phone's clock`);

  const edits = [];
  const missed = [];
  for (let i = 1; i < good.length; i++) {
    const a = good[i - 1], b = good[i];
    const video = b.from - a.from, phone = (b.ms - a.ms) / 1000;
    if (b.seq <= a.seq) edits.push({ at: b.from, detail: `code ${a.seq} is followed by ${b.seq}: repeated or reordered` });
    else {
      for (let n = a.seq + 1; n < b.seq; n++) missed.push(n);
      // The first code was already on show when filming began, so its step looks short by an unknown part of one code.
      const partial = i === 1 && b.seq === a.seq + 1;
      if (!partial && phone - video > STEP_TOLERANCE) edits.push({ at: b.from, detail: `${(phone - video).toFixed(1)} s missing (cut or sped up)` });
      else if (video - phone > STEP_TOLERANCE) edits.push({ at: b.from, detail: `${(video - phone).toFixed(1)} s added (slowed, frozen or inserted)` });
    }
  }
  const first = good[0], last = good.at(-1), base = good[1] ?? first; // the first code whose arrival was filmed
  const videoSpan = last.from - base.from, phoneSpan = (last.ms - base.ms) / 1000;
  // Small speed changes stay under the step tolerance, but add up over the clip.
  const drift = phoneSpan - videoSpan;
  const speed = videoSpan > 0 ? phoneSpan / videoSpan : null;
  if (!edits.length && Math.abs(drift) > STEP_TOLERANCE) edits.push({ at: base.from, detail: `the clip runs at ${speed.toFixed(2)}x speed` });
  check("no edits", good.length > 2 && !edits.length,
    good.length < 3 ? "too few codes to tell"
      : edits.length ? edits.map((e) => `at ${at(e.at)}: ${e.detail}`).join("; ")
        : `${videoSpan.toFixed(1)} s of video, ${phoneSpan.toFixed(1)} s on the phone's clock`);

  const marks = [0, ...good.map((c) => c.from), duration];
  const silence = Math.max(...marks.slice(1).map((t, i) => t - marks[i]));
  check("codes throughout", silence <= MAX_SILENCE, `longest stretch without a new code: ${silence.toFixed(1)} s`);

  return {
    ok: checks.every((c) => c.ok), checks, edits, missed, codes, signer: keys.size === 1 ? key : null,
    session: sessions.size === 1 ? toHex(first.session) : null, speed,
    blocks: [first.blockNumber, last.blockNumber], filmed: [new Date(first.ms), new Date(last.ms)],
  };
}
