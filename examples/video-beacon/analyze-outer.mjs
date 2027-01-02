// Checks the outer codes of a signed video against its picture and sound. Pure logic, like analyze.mjs.
import { FPS, PER_SEGMENT, decodeOuter, innerLink, mismatch, outerKey, summarize, unpackSound } from "./outer.mjs";
import { SILENT, disagreement, listen } from "./sound.mjs";
import { toHex } from "./codec.mjs";
import { readEndorsement } from "./wallet.mjs";

// Honest re-encodes down to 360p measured at most about half of these.
// Limits on how far a cell may lie outside its signed step (0 to 255 scale), on motion, and on sound.
export const LIMITS = { luma: 10, chroma: 4, detail: 14, mean: 0.6, motion: 2, sound: 0.3, level: 9 };
const LENGTH_TOLERANCE = 0.1; // seconds a segment may run long or short

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * frames: [{ text, cells }], `rate` a second: the outer code read in that frame (or null) and its thumbnail.
 * grid: { cols, rows, boxCol, boxRow }, from the first outer code. aspect: the video's width / height.
 * placed: whether the code sits where it says it does.
 * unchecked: reasons the file holds more than what is compared here, see coverage.mjs.
 * sound: mono samples at sound.mjs's RATE, or null if the file has no sound.
 * inner: the result of analyze(), or null if no filmed codes were read.
 * signer: who must have signed: a P-256 public key (0x + 128 hex digits) or a wallet address, optional.
 * resolveName: async (ENS name) => address or null; throws when it can't tell.
 */
export async function analyzeOuter({ frames, grid, aspect, placed, sound, inner, signer, resolveName, rate = FPS, unchecked = [] }) {
  // A frame whose code can't be read counts towards the segment around it, so blurring a code hides nothing.
  const first = frames.find((f) => f.text);
  const segments = [];
  let text = first?.text;
  frames.forEach((f, i) => {
    text = f.text ?? text;
    if (segments.at(-1)?.text === text) segments.at(-1).cells.push(f.cells);
    else segments.push({ text, from: i / rate, cells: [f.cells] });
  });

  const checks = [];
  const check = (id, ok, detail) => checks.push({ id, ok, detail });
  const at = (s) => s.from.toFixed(1) + " s";
  const list = (xs) => xs.slice(0, 4).join("; ") + (xs.length > 4 ? `; and ${xs.length - 4} more` : "");

  await Promise.all(segments.map(async (s) => {
    try {
      s.code = decodeOuter(s.text);
      if (s.code.version === 2) s.key = await outerKey(s.code);
      if (s.code.version === 2 && !s.key) s.problem = "signature doesn't match";
    } catch (e) {
      s.problem = e.message;
    }
  }));
  const good = segments.filter((s) => !s.problem), bad = segments.filter((s) => s.problem);
  check("picture signatures", good.length > 0 && !bad.length,
    bad.length ? list(bad.map((s) => `at ${at(s)}: ${s.problem}`)) : good[0]?.code.version === 3 ? `${good.length} segments, covered by one wallet signature` : `${good.length} segments, each signed`);
  if (!good.length) return { ok: false, checks, segments, signer: null };

  const head = good[0].code, byWallet = head.version === 3;
  let key = byWallet ? null : toHex(good[0].key);
  const oneKey = good.every((s) => s.code.version === head.version && (byWallet || same(s.key, good[0].key)));
  const constant = good.every(({ code: c }) => same(c.video, head.video) && same(c.innerLink, head.innerLink) &&
    ["version", "total", "aspect", "cols", "rows", "boxCol", "boxRow"].every((k) => c[k] === head[k]));
  check("one video", oneKey && constant, oneKey && constant ? byWallet ? "one video id" : "one key and one video id" : "codes from different videos or signers");

  const found = new Set(good.map((s) => s.code.index));
  const missing = Array.from({ length: Math.min(head.total, 65535) }, (_, i) => i).filter((i) => !found.has(i));
  const disorder = good.filter((s, i) => i && s.code.index !== good[i - 1].code.index + 1);
  const timing = good.filter((s) => Math.abs(s.cells.length / rate - s.code.ms / 1000) > LENGTH_TOLERANCE);
  check("complete", !missing.length && !disorder.length && !timing.length,
    missing.length ? `${missing.length} of ${head.total} segments missing`
      : disorder.length ? `segments out of order at ${list(disorder.map(at))}`
        : timing.length ? `wrong length: ${list(timing.map((s) => `at ${at(s)}, ${(s.cells.length / rate).toFixed(2)} s instead of ${(s.code.ms / 1000).toFixed(2)} s`))}`
          : `all ${head.total} segments, in order`);

  check("whole file", !unchecked.length, unchecked.length ? unchecked.join("; ") : "every frame, and one sound track at most");

  // The wallet signed all the codes together, so its signature can only be checked with every one of them.
  const notes = [];
  let wallet = null;
  if (byWallet) {
    try {
      if (!oneKey || !constant || missing.length || disorder.length || bad.length) throw new Error("can't be checked without every code, unaltered and in order");
      wallet = await readEndorsement(good.map((s) => s.code));
      key = wallet.address.toLowerCase();
      check("wallet signature", true, `${wallet.address} signed at ${new Date(wallet.time * 1000).toISOString()} (their clock)`);
    } catch (e) {
      check("wallet signature", false, e.message);
    }
    if (wallet?.name) {
      try {
        const now = await resolveName(wallet.name);
        wallet.confirmed = now?.toLowerCase() === key;
        check("ENS name", wallet.confirmed, wallet.confirmed ? `${wallet.name} points to that wallet` : `${wallet.name} ${now ? "points to a different wallet, " + now : "points to no wallet"}`);
      } catch {
        notes.push({ id: "ENS name", ok: false, detail: `the wallet claims ${wallet.name}, but that couldn't be looked up` });
      }
    }
  }
  if (signer) {
    const matches = oneKey && key === signer.toLowerCase();
    check("expected signer", matches, matches ? "matches" : key ? `someone else signed: ${key}` : "no valid signature");
  }

  const shape = Math.abs(aspect / (head.aspect / 10000) - 1) < 0.02;
  check("framing", shape && placed, shape && placed ? "same shape, code in its place" : "the picture was cropped, resized unevenly or placed inside another");

  const usable = good.filter((s) => s.code.cols === grid.cols && s.code.rows === grid.rows);
  const kinds = { luma: LIMITS.luma, chroma: LIMITS.chroma, detail: LIMITS.detail };
  for (const s of usable) {
    const mean = summarize(s.cells, s.code), cells = mismatch(mean, s.code, s.code.index, s.code.print);
    s.fit = { mean: cells.reduce((sum, c) => sum + c.error, 0) / cells.length, motion: Math.abs(mean.motion - s.code.motion / 4) };
    for (const kind in kinds) s.fit[kind] = Math.max(...cells.filter((c) => c.kind === kind).map((c) => c.error));
    s.worst = cells.reduce((x, c) => (c.error / kinds[c.kind] > x.error / kinds[x.kind] ? c : x));
    s.off = Object.keys(kinds).some((k) => s.fit[k] > kinds[k]) || s.fit.mean > LIMITS.mean ||
      s.fit.motion > LIMITS.motion + s.code.motion / 12;
  }
  const off = usable.filter((s) => s.off);
  const place = (e, g) => `${["top", "middle", "bottom"][Math.min(2, Math.floor((e.r / g.rows) * 3))]} ${["left", "centre", "right"][Math.min(2, Math.floor((e.c / g.cols) * 3))]}`;
  // Neighbouring segments as one stretch: "5.0 to 6.3 s".
  const stretches = (xs) => {
    const out = [];
    for (const s of xs) {
      const until = s.from + s.cells.length / rate, last = out.at(-1);
      if (last && s.from - last.until < 0.05) last.until = until;
      else out.push({ from: s.from, until, s });
    }
    return out;
  };
  const span = (x) => `${x.from.toFixed(1)} to ${x.until.toFixed(1)} s`;
  check("picture matches", usable.length === good.length && !off.length,
    off.length ? `differs at ` + list(stretches(off).map((x) => `${span(x)} (${place(x.s.worst, x.s.code)})`))
      : usable.length < good.length ? "codes disagree about the grid" : `all ${good.length} segments show what was signed`);

  // Sound: encoders shift it by a few hundredths of a second and may change the volume, both for the whole file.
  const signed = good.map((s) => ({ s, ...unpackSound(s.code.sound) }));
  const audible = signed.filter((x) => x.level > SILENT);
  let heard = "none";
  if (sound) {
    const hear = (x, shift) => listen(sound, x.s.from + shift, PER_SEGMENT / FPS);
    const sample = audible.filter((_, i) => i % Math.ceil(audible.length / 12) === 0);
    let shift = 0, best = Infinity;
    for (let t = -0.12; t < 0.121 && sample.length; t += 0.01) {
      const sum = sample.reduce((n, x) => n + disagreement(hear(x, t).diffs, x.bits), 0);
      if (sum < best) (best = sum), (shift = t);
    }
    for (const x of signed) x.now = hear(x, shift);
    const gains = audible.map((x) => x.now.db - (x.level * 6 - 84)).sort((a, b) => a - b), gain = gains[gains.length >> 1] ?? 0;
    for (const x of signed) {
      x.s.sound = { shift, gain, level: x.level, change: x.now.db - gain - (x.level * 6 - 84), wrong: disagreement(x.now.diffs, x.bits) };
      x.off = x.level > SILENT ? x.s.sound.wrong > LIMITS.sound || Math.abs(x.s.sound.change) > LIMITS.level : x.now.level > SILENT + 1;
    }
    const bad = signed.filter((x) => x.off).map((x) => x.s);
    check("sound matches", !bad.length, bad.length ? "differs at " + list(stretches(bad).map(span)) : audible.length ? "every segment sounds as signed" : "silent, as signed");
    heard = "checked";
  } else if (audible.length) {
    notes.push({ id: "sound", ok: false, detail: "this file has no sound, though the signed video did" });
    heard = "removed";
  }

  // The filmed codes must be the ones the outer codes name. Codes too small to read are reported, not failed.
  const expectsInner = head.innerCount > 0 || head.innerLink.some((x) => x);
  let filmed = "none";
  if (inner?.codes.length) {
    const linked = inner.codes[0].key && inner.session && same(await innerLink(inner.codes[0].key, inner.codes[0].session), head.innerLink);
    const stray = good.filter((s) => {
      const middle = s.from + s.cells.length / rate / 2, { innerFirst: a, innerCount: n } = s.code;
      return inner.codes.some((c) => c.from <= middle && c.until >= middle && (c.seq < a || c.seq >= a + n));
    });
    const ok = Boolean(linked) && !stray.length;
    check("filmed codes belong", ok, ok ? "same phone, session and order as signed" : linked ? `unexpected codes at ${list(stretches(stray).map(span))}` : "not the filmed codes that were signed");
    filmed = "read";
  } else if (expectsInner) filmed = "unreadable";

  return { ok: checks.every((c) => c.ok), checks, notes, segments, signer: oneKey ? key : null, wallet, video: toHex(head.video), filmed, sound: heard };
}
