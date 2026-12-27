// Checks a signed video: the outer codes against the picture, and the filmed codes against Monad testnet. Needs ffmpeg.
// Usage: node scripts/verify-video.mjs <video> [--signer name.eth|0x…] [--fps 10] [--json] [--codes]
// --signer is who must have signed: an ENS name, a wallet address, or the public key stamp-video prints.
// Exits 0 when the picture is verified, 1 when it isn't, 2 when the video couldn't be read.
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { analyze } from "../examples/video-beacon/analyze.mjs";
import { analyzeOuter } from "../examples/video-beacon/analyze-outer.mjs";
import { PREFIX } from "../examples/video-beacon/codec.mjs";
import { BOX, FINE, FPS, decodeOuter, isOuter, toCells } from "../examples/video-beacon/outer.mjs";
import { getBlock, probe, rawFrames, readQR, readSound, resolveName } from "./video-io.mjs";

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { signer: { type: "string" }, fps: { type: "string", default: "10" }, json: { type: "boolean" }, codes: { type: "boolean" } },
});
const fail = (message) => {
  console.error(message);
  process.exit(2);
};
const file = positionals[0], fps = Number(opt.fps);
if (!file || !(fps > 0)) fail("Usage: node scripts/verify-video.mjs <video> [--signer name.eth|0x…] [--fps 10] [--json] [--codes]");
if (!existsSync(file)) fail("No such file: " + file);
let signer = opt.signer;
if (signer && !/^0x([0-9a-f]{40}|[0-9a-f]{128})$/i.test(signer)) {
  if (!signer.includes(".")) fail("--signer takes an ENS name, a wallet address or a full public key");
  signer = await resolveName(signer).catch((e) => fail(`Couldn't look up ${opt.signer}: ${e.message}`));
  if (!signer) fail(opt.signer + " points to no wallet");
}

const { width: W, height: H, audio } = await probe(file).catch((e) => fail(e.code === "ENOENT" ? "ffmpeg isn't installed" : e.message));

// Pass 1: every code anywhere in the frame.
async function readCodes() {
  const inner = [], outer = [];
  let count = 0;
  for await (const f of rawFrames(file, `fps=${fps}`, "gray", W * H)) {
    for (const r of await readQR(f, W, H)) {
      if (r.text.startsWith(PREFIX)) inner.push({ time: count / fps, text: r.text });
      if (isOuter(r.text)) outer.push(r);
    }
    count++;
  }
  return { inner, outer, count, duration: count / fps };
}

// Pass 2, only when there are outer codes: each frame's thumbnail, and the code in the signed box at that moment.
async function readPicture(outer) {
  const code = outer.map((r) => { try { return { r, g: decodeOuter(r.text) }; } catch { return null; } }).find(Boolean);
  if (!code) return null;
  const { r, g } = code, even = (n) => Math.floor(n / 2) * 2;
  const x = even((g.boxCol * W) / g.cols), y = even((g.boxRow * H) / g.rows), w = even((BOX * W) / g.cols), h = even((BOX * H) / g.rows);
  const p = Object.values(r.position).filter((q) => typeof q === "object"), mid = (k) => p.reduce((s, q) => s + q[k], 0) / p.length;
  const across = Math.max(...p.map((q) => q.x)) - Math.min(...p.map((q) => q.x));
  const placed = Math.abs(mid("x") - x - w / 2) < W * 0.02 && Math.abs(mid("y") - y - h / 2) < H * 0.02 && across > w * 0.6 && across < w;
  const texts = [], cells = [];
  let sound = null;
  await Promise.all([
    (async () => (sound = await readSound(file, audio)))(),
    (async () => {
      for await (const f of rawFrames(file, `fps=${FPS},crop=${w}:${h}:${x}:${y},scale=iw*2:-1`, "gray", w * h * 4))
        texts.push((await readQR(f, w * 2, h * 2)).find((q) => isOuter(q.text))?.text ?? null);
    })(),
    (async () => {
      for await (const f of rawFrames(file, `fps=${FPS},scale=${g.cols * FINE}:${g.rows * FINE}:flags=area`, "rgb24", g.cols * g.rows * FINE ** 2 * 3)) cells.push(toCells(f));
    })(),
  ]);
  return { frames: cells.map((c, i) => ({ cells: c, text: texts[i] ?? null })), grid: g, aspect: W / H, placed, sound };
}

let read, filmed, picture = null;
try {
  read = await readCodes();
  filmed = await analyze({ sightings: read.inner, duration: read.duration, getBlock });
  const frames = read.outer.length ? await readPicture(read.outer) : null;
  if (frames?.frames.some((f) => f.text)) picture = await analyzeOuter({ ...frames, inner: read.inner.length ? filmed : null, signer, resolveName });
} catch (e) {
  fail(e.message);
}

// Cuts and gaps in the filmed codes are the author's own edits once the author has signed the finished picture.
const EDITS = ["no edits", "codes throughout"];
const notes = [...(picture?.notes ?? [])], checks = [...(picture?.checks ?? [])];
if (read.inner.length) for (const c of filmed.checks) (picture && EDITS.includes(c.id) && !c.ok ? notes : checks).push(c);
const ok = Boolean(picture) && checks.every((c) => c.ok);

if (opt.json) {
  console.log(JSON.stringify({
    file, duration: read.duration, ok, signer: picture?.signer ?? null, wallet: picture?.wallet ?? null, video: picture?.video ?? null, checks, notes,
    segments: picture?.segments.map(({ from, problem, code, fit, sound }) => ({ from, problem, index: code?.index, ...fit, sound })),
    filmed: { blocks: filmed.blocks, times: filmed.filmed, session: filmed.session, phone: filmed.signer,
      codes: filmed.codes.map(({ from, until, seq, blockNumber, ms, problem }) => ({ from, until, seq, blockNumber, ms, problem })) },
  }, null, 2));
} else {
  console.log(`${file}\n${read.duration.toFixed(1)} s\n`);
  if (opt.codes) {
    for (const c of filmed.codes) console.log(`  ${c.from.toFixed(1).padStart(6)} s  filmed code ${c.seq ?? "?"}  block ${c.blockNumber ?? "?"}  ${c.problem ?? "ok"}`);
    console.log();
  }
  for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.id}: ${c.detail}`);
  for (const c of notes) console.log(`NOTE  ${c.id === "no edits" ? "the filmed codes show an edit" : c.id === "codes throughout" ? "some filmed codes are absent or unreadable" : c.id}: ${c.detail}`);
  if (filmed.signer) console.log(`\nFilmed   ${filmed.filmed.map((d) => d.toISOString()).join(" to ")} (phone's clock)\nBlocks   ${filmed.blocks.join(" to ")}`);
  if (picture?.signer) console.log(`${filmed.signer ? "" : "\n"}Video    ${picture.video}\nSigner   ${picture.wallet?.confirmed ? picture.wallet.name + "  " : ""}${picture.wallet?.address ?? picture.signer}`);
  console.log();
  if (ok) {
    console.log(`VERIFIED: ${picture.sound === "checked" ? "this picture and sound are" : "this picture is"} what ${picture.wallet?.confirmed ? picture.wallet.name : "the signer"} signed.` + (opt.signer || picture.wallet?.confirmed ? "" : " Pass --signer to require a known signer."));
    if (picture.filmed === "unreadable") console.log("The filmed codes are too small to read here, so the filming time isn't confirmed.");
    console.log("Not covered: changes too small or faint for the signed thumbnails.");
  } else if (!picture) console.log(`NOT VERIFIED: nobody has signed this picture.${read.inner.length ? " Filmed codes alone could be copied from another video." : ""}`);
  else console.log("NOT VERIFIED: see the failed checks.");
}
process.exitCode = ok ? 0 : 1;
