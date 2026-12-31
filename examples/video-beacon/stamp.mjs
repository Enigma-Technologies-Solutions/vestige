// What goes into a video's outer codes, and how they are drawn. Pure logic: the caller reads and writes the frames.
import qrcode from "qrcode-generator";
import { analyze } from "./analyze.mjs";
import { BOX, FPS, PER_SEGMENT, fingerprint, gridFor, innerLink, packSound, summarize } from "./outer.mjs";
import { listen } from "./sound.mjs";

/** corner: br, bl, tr or tl. */
export function gridIn(width, height, corner) {
  const grid = gridFor(width, height);
  grid.boxCol = corner[1] === "r" ? grid.cols - BOX : 0;
  grid.boxRow = corner[0] === "b" ? grid.rows - BOX : 0;
  return grid;
}

/**
 * cells: toCells() of each frame, FPS a second. inner: [{ time, text }], the filmed codes seen. sound: samples or null.
 * Returns the unsigned codes, and the check of the filmed ones (null if there are none).
 */
export async function plan({ cells, inner, duration, sound, grid, aspect, version, getBlock }) {
  if (!cells.length) throw new Error("No frames in the video");

  let filmed = null;
  if (inner.length) {
    filmed = await analyze({ sightings: inner, duration, getBlock });
    if (!filmed.signer || !filmed.session || !filmed.checks[0].ok) throw new Error("The filmed codes aren't valid: " + filmed.checks[0].detail);
  }
  const link = filmed ? await innerLink(filmed.codes[0].key, filmed.codes[0].session) : new Uint8Array(8);

  // A tail shorter than half a segment joins the last one, so every code stays up long enough to read.
  const per = PER_SEGMENT, total = Math.max(1, Math.round(cells.length / per)), video = crypto.getRandomValues(new Uint8Array(8));
  if (total > 65535) throw new Error("The video is too long");

  const codes = [];
  for (let index = 0; index < total; index++) {
    const last = index === total - 1, frames = cells.slice(index * per, last ? undefined : (index + 1) * per);
    const from = (index * per) / FPS, until = from + frames.length / FPS;
    // From the code on show as the segment starts to the one on show as it ends, so a code caught mid-change is covered.
    const seen = filmed?.codes ?? [], start = seen.findLast((c) => c.from <= from) ?? seen[0], end = seen.find((c) => c.until >= until) ?? seen.at(-1);
    const seqs = seen.length ? [start.seq, end.seq] : [];
    const mean = summarize(frames, grid), first = seqs.length ? Math.min(...seqs) : 0;
    codes.push({
      version, video, index, total, ms: Math.round((frames.length / FPS) * 1000), aspect: Math.round(aspect * 10000), ...grid,
      innerLink: link, innerFirst: first, innerCount: seqs.length ? Math.max(...seqs) - first + 1 : 0,
      motion: Math.min(255, Math.round(mean.motion * 4)), sound: packSound(listen(sound ?? [], from, per / FPS)), print: fingerprint(mean, grid, index),
    });
  }
  return { codes, filmed };
}

/** The code's box in pixels. */
export function boxOf(grid, W, H) {
  const x = Math.floor((grid.boxCol * W) / grid.cols), y = Math.floor((grid.boxRow * H) / grid.rows);
  return { x, y, w: Math.ceil(((grid.boxCol + BOX) * W) / grid.cols) - x, h: Math.ceil(((grid.boxRow + BOX) * H) / grid.rows) - y };
}

/** A code as greyscale pixels filling its box, and the size of its modules. */
export function drawCode(text, { w, h }) {
  const qr = qrcode(0, "L");
  qr.addData(text, "Alphanumeric");
  qr.make();
  const n = qr.getModuleCount(), px = Math.floor(Math.min(w, h) / (n + 6)); // at least 3 quiet modules a side
  if (px < 2) throw new Error("The video is too small to carry a readable code");
  const img = new Uint8Array(w * h).fill(255), ox = (w - n * px) >> 1, oy = (h - n * px) >> 1;
  for (let y = 0; y < n * px; y++)
    for (let x = 0; x < n * px; x++) if (qr.isDark(Math.floor(y / px), Math.floor(x / px))) img[(oy + y) * w + ox + x] = 0;
  return { img, px };
}
