// The parts of checking a video that don't depend on how its frames are read. Pure logic.
import { BOX, decodeOuter } from "./outer.mjs";

/** Where the outer codes sit. reads: readQR() results of whole frames, outer codes only. Null if none decodes. */
export function locate(reads, W, H) {
  const code = reads.map((r) => { try { return { r, g: decodeOuter(r.text) }; } catch { return null; } }).find(Boolean);
  if (!code) return null;
  const { r, g } = code, even = (n) => Math.floor(n / 2) * 2;
  const x = even((g.boxCol * W) / g.cols), y = even((g.boxRow * H) / g.rows), w = even((BOX * W) / g.cols), h = even((BOX * H) / g.rows);
  const p = Object.values(r.position).filter((q) => typeof q === "object"), mid = (k) => p.reduce((s, q) => s + q[k], 0) / p.length;
  const across = Math.max(...p.map((q) => q.x)) - Math.min(...p.map((q) => q.x));
  const placed = Math.abs(mid("x") - x - w / 2) < W * 0.02 && Math.abs(mid("y") - y - h / 2) < H * 0.02 && across > w * 0.6 && across < w;
  return { grid: g, box: { x, y, w, h }, placed };
}

// Cuts and gaps in the filmed codes are the author's own edits once the author has signed the finished picture.
const EDITS = ["no edits", "codes throughout"];

/** The verdict from analyze() (null if no filmed codes were read) and analyzeOuter() (null if there are no outer codes). */
export function judge(filmed, picture) {
  const notes = [...(picture?.notes ?? [])], checks = [...(picture?.checks ?? [])];
  for (const c of filmed?.checks ?? []) (picture && EDITS.includes(c.id) && !c.ok ? notes : checks).push(c);
  return { ok: Boolean(picture) && checks.every((c) => c.ok), checks, notes };
}
