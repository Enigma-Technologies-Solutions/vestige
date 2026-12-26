// Checks the outer codes of a signed video against its picture. Pure logic, like analyze.mjs.
import { FPS, decodeOuter, innerLink, mismatch, outerKey, summarize } from "./outer.mjs";
import { toHex } from "./codec.mjs";

// Limits on how far a cell may lie outside its signed step (0 to 255 scale), and on motion.
export const LIMITS = { luma: 10, chroma: 4, mean: 0.8, motion: 2 };
const LENGTH_TOLERANCE = 0.1; // seconds a segment may run long or short

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * frames: [{ text, cells }], one per 1/FPS s: the outer code read in that frame (or null) and its thumbnail.
 * grid: { cols, rows, boxCol, boxRow }, from the first outer code. aspect: the video's width / height.
 * placed: whether the code sits where it says it does.
 * inner: the result of analyze(), or null if no filmed codes were read.
 */
export async function analyzeOuter({ frames, grid, aspect, placed, inner, signer }) {
  // A frame whose code can't be read counts towards the segment around it, so blurring a code hides nothing.
  const first = frames.find((f) => f.text);
  const segments = [];
  let text = first?.text;
  frames.forEach((f, i) => {
    text = f.text ?? text;
    if (segments.at(-1)?.text === text) segments.at(-1).cells.push(f.cells);
    else segments.push({ text, from: i / FPS, cells: [f.cells] });
  });

  const checks = [];
  const check = (id, ok, detail) => checks.push({ id, ok, detail });
  const at = (s) => s.from.toFixed(1) + " s";
  const list = (xs) => xs.slice(0, 4).join("; ") + (xs.length > 4 ? `; and ${xs.length - 4} more` : "");

  await Promise.all(segments.map(async (s) => {
    try {
      s.code = decodeOuter(s.text);
      s.key = await outerKey(s.code);
      if (!s.key) s.problem = "signature doesn't match";
    } catch (e) {
      s.problem = e.message;
    }
  }));
  const good = segments.filter((s) => !s.problem), bad = segments.filter((s) => s.problem);
  check("picture signatures", good.length > 0 && !bad.length,
    bad.length ? list(bad.map((s) => `at ${at(s)}: ${s.problem}`)) : `${good.length} segments, each signed`);
  if (!good.length) return { ok: false, checks, segments, signer: null };

  const head = good[0].code, key = toHex(good[0].key);
  const oneKey = good.every((s) => same(s.key, good[0].key));
  const constant = good.every(({ code: c }) => same(c.video, head.video) && same(c.innerLink, head.innerLink) &&
    ["total", "aspect", "cols", "rows", "boxCol", "boxRow"].every((k) => c[k] === head[k]));
  check("one video", oneKey && constant, oneKey && constant ? "one key and one video id" : "codes from different videos or signers");
  if (signer) check("expected signer", oneKey && key === signer.toLowerCase(), key === signer.toLowerCase() ? "matches" : "a different key signed");

  const found = new Set(good.map((s) => s.code.index));
  const missing = Array.from({ length: Math.min(head.total, 65535) }, (_, i) => i).filter((i) => !found.has(i));
  const disorder = good.filter((s, i) => i && s.code.index !== good[i - 1].code.index + 1);
  const timing = good.filter((s) => Math.abs(s.cells.length / FPS - s.code.ms / 1000) > LENGTH_TOLERANCE);
  check("complete", !missing.length && !disorder.length && !timing.length,
    missing.length ? `${missing.length} of ${head.total} segments missing`
      : disorder.length ? `segments out of order at ${list(disorder.map(at))}`
        : timing.length ? `wrong length: ${list(timing.map((s) => `at ${at(s)}, ${(s.cells.length / FPS).toFixed(2)} s instead of ${(s.code.ms / 1000).toFixed(2)} s`))}`
          : `all ${head.total} segments, in order`);

  const shape = Math.abs(aspect / (head.aspect / 10000) - 1) < 0.02;
  check("framing", shape && placed, shape && placed ? "same shape, code in its place" : "the picture was cropped, resized unevenly or placed inside another");

  const usable = good.filter((s) => s.code.cols === grid.cols && s.code.rows === grid.rows);
  for (const s of usable) {
    const mean = summarize(s.cells, s.code);
    s.fit = { ...mismatch(mean, s.code, s.code.print), motion: Math.abs(mean.motion - s.code.motion / 4) };
    s.motionLimit = LIMITS.motion + s.code.motion / 4 / 3;
  }
  const off = usable.filter((s) => s.fit.luma.error > LIMITS.luma || s.fit.chroma.error > LIMITS.chroma || s.fit.mean > LIMITS.mean || s.fit.motion > s.motionLimit);
  const place = (e, g) => `${["top", "middle", "bottom"][Math.min(2, Math.floor((e.r / g.rows) * 3))]} ${["left", "centre", "right"][Math.min(2, Math.floor((e.c / g.cols) * 3))]}`;
  check("picture matches", usable.length === good.length && !off.length,
    off.length ? `${off.length} of ${good.length} segments differ: ` + list(off.map((s) => `at ${at(s)}, most in the ${place(s.fit.luma.error >= s.fit.chroma.error ? s.fit.luma : s.fit.chroma, s.code)}`))
      : usable.length < good.length ? "codes disagree about the grid" : `all ${good.length} segments show what was signed`);

  // The filmed codes must be the ones the outer codes name. Codes too small to read are reported, not failed.
  const expectsInner = head.innerCount > 0 || head.innerLink.some((x) => x);
  let filmed = "none";
  if (inner?.codes.length) {
    const linked = inner.codes[0].key && inner.session && same(await innerLink(inner.codes[0].key, inner.codes[0].session), head.innerLink);
    const stray = good.filter((s) => {
      const until = s.from + s.cells.length / FPS, { innerFirst: a, innerCount: n } = s.code;
      return inner.codes.some((c) => c.from >= s.from + 0.1 && c.until <= until - 0.1 && (c.seq < a || c.seq >= a + n));
    });
    const ok = Boolean(linked) && !stray.length;
    check("filmed codes belong", ok, ok ? "same phone, session and order as signed" : linked ? `unexpected codes at ${list(stray.map(at))}` : "not the filmed codes that were signed");
    filmed = "read";
  } else if (expectsInner) filmed = "unreadable";

  return { ok: checks.every((c) => c.ok), checks, segments, signer: oneKey ? key : null, video: toHex(head.video), filmed };
}
