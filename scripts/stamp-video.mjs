// Signs a finished video: adds codes, three a second, that sign the rest of the picture and the sound. Needs ffmpeg.
// Usage: node scripts/stamp-video.mjs <in> <out.mp4> [--corner br|bl|tr|tl] [--key file] [--force]
// The key is a P-256 private key in PEM form, created on first use at ~/.config/vestige/video-key.pem (mode 600).
import { spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import qrcode from "qrcode-generator";
import { analyze } from "../examples/video-beacon/analyze.mjs";
import { PREFIX, concat, keyTag, toHex } from "../examples/video-beacon/codec.mjs";
import { BOX, FINE, FPS, PER_SEGMENT, fingerprint, gridFor, innerLink, packSound, signOuter, summarize, toCells } from "../examples/video-beacon/outer.mjs";
import { listen } from "../examples/video-beacon/sound.mjs";
import { getBlock, probe, rawFrames, readQR, readSound } from "./video-io.mjs";

const { values: opt, positionals: [input, output] } = parseArgs({
  allowPositionals: true,
  options: {
    corner: { type: "string", default: "br" }, force: { type: "boolean" },
    key: { type: "string", default: join(homedir(), ".config", "vestige", "video-key.pem") },
  },
});
const fail = (m) => {
  console.error(m);
  process.exit(2);
};
if (!input || !output || !/^[bt][lr]$/.test(opt.corner)) fail("Usage: node scripts/stamp-video.mjs <in> <out.mp4> [--corner br|bl|tr|tl] [--key file] [--force]");
if (!existsSync(input)) fail("No such file: " + input);
if (resolve(input) === resolve(output)) fail("The output must be a different file");
if (existsSync(output) && !opt.force) fail(output + " exists; pass --force to replace it");

if (!existsSync(opt.key)) {
  mkdirSync(dirname(opt.key), { recursive: true, mode: 0o700 });
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  writeFileSync(opt.key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  console.log("Created a new signing key: " + opt.key);
}
const pem = createPrivateKey(readFileSync(opt.key));
const jwk = createPublicKey(pem).export({ format: "jwk" });
if (jwk.crv !== "P-256") fail("The key must be P-256");
const xy = concat(Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url"));
const tag = await keyTag(xy);
const key = await crypto.subtle.importKey("pkcs8", pem.export({ type: "pkcs8", format: "der" }), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);

const info = await probe(input);
const { width: W, height: H } = info;
const grid = gridFor(W, H);
grid.boxCol = opt.corner[1] === "r" ? grid.cols - BOX : 0;
grid.boxRow = opt.corner[0] === "b" ? grid.rows - BOX : 0;
// Fingerprints are taken after this conversion, so they describe the picture viewers get.
const sdr = "scale=out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1";
const prepare = `fps=${info.rate > 60 ? 60 : info.rateText},${sdr}`;

const cells = [];
const inner = [];
let samples = 0, sound = null;
await Promise.all([
  (async () => (sound = await readSound(input, info.audio)))(),
  (async () => {
    for await (const f of rawFrames(input, `${prepare},fps=${FPS},scale=${grid.cols * FINE}:${grid.rows * FINE}:flags=area`, "rgb24", grid.cols * grid.rows * FINE ** 2 * 3))
      cells.push(toCells(f));
  })(),
  (async () => {
    for await (const f of rawFrames(input, `${prepare},fps=10`, "gray", W * H)) {
      for (const r of await readQR(f, W, H)) if (r.text.startsWith(PREFIX)) inner.push({ time: samples / 10, text: r.text });
      samples++;
    }
  })(),
]);
if (!cells.length) fail("No frames in the video");

let filmed = null;
if (inner.length) {
  filmed = await analyze({ sightings: inner, duration: samples / 10, getBlock });
  for (const c of filmed.checks) console.log(`${c.ok ? "ok  " : "NOTE"}  filmed codes, ${c.id}: ${c.detail}`);
  if (!filmed.signer || !filmed.session || !filmed.checks[0].ok) fail("The filmed codes aren't valid, so this video wasn't signed.");
} else console.log("NOTE  no filmed codes found: signing the picture only");
const link = filmed ? await innerLink(filmed.codes[0].key, filmed.codes[0].session) : new Uint8Array(8);

// A tail shorter than half a segment joins the last one, so every code stays up long enough to read.
const per = PER_SEGMENT, total = Math.max(1, Math.round(cells.length / per)), video = new Uint8Array(randomBytes(8));
if (total > 65535) fail("The video is too long");
const boxX = Math.floor((grid.boxCol * W) / grid.cols), boxY = Math.floor((grid.boxRow * H) / grid.rows);
const boxW = Math.ceil(((grid.boxCol + BOX) * W) / grid.cols) - boxX, boxH = Math.ceil(((grid.boxRow + BOX) * H) / grid.rows) - boxY;

const images = [];
let modulePx = 0;
for (let index = 0; index < total; index++) {
  const last = index === total - 1, frames = cells.slice(index * per, last ? undefined : (index + 1) * per);
  const from = (index * per) / FPS, until = from + frames.length / FPS;
  // From the code on show as the segment starts to the one on show as it ends, so a code caught mid-change is covered.
  const codes = filmed?.codes ?? [], start = codes.findLast((c) => c.from <= from) ?? codes[0], end = codes.find((c) => c.until >= until) ?? codes.at(-1);
  const seqs = codes.length ? [start.seq, end.seq] : [];
  const mean = summarize(frames, grid), first = seqs.length ? Math.min(...seqs) : 0;
  const text = await signOuter({
    video, index, total, ms: Math.round((frames.length / FPS) * 1000), aspect: Math.round((W / H) * 10000), ...grid,
    innerLink: link, innerFirst: first, innerCount: seqs.length ? Math.max(...seqs) - first + 1 : 0,
    motion: Math.min(255, Math.round(mean.motion * 4)), sound: packSound(listen(sound ?? [], from, per / FPS)), print: fingerprint(mean, grid, index),
  }, key, tag);
  const qr = qrcode(0, "L");
  qr.addData(text, "Alphanumeric");
  qr.make();
  const n = qr.getModuleCount(), px = Math.floor(Math.min(boxW, boxH) / (n + 6)); // at least 3 quiet modules a side
  if (px < 2) fail("The video is too small to carry a readable code");
  modulePx = px;
  const img = Buffer.alloc(boxW * boxH, 255), ox = (boxW - n * px) >> 1, oy = (boxH - n * px) >> 1;
  for (let y = 0; y < n * px; y++)
    for (let x = 0; x < n * px; x++) if (qr.isDark(Math.floor(y / px), Math.floor(x / px))) img[(oy + y) * boxW + ox + x] = 0;
  images.push(img);
}

const args = ["-v", "error", "-y", "-i", "file:" + input, "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${boxW}x${boxH}`, "-r", `${FPS}/${PER_SEGMENT}`, "-i", "-",
  "-filter_complex", `[0:v:0]${prepare}[v];[1:v]scale=out_range=tv,format=yuv420p[q];[v][q]overlay=${boxX}:${boxY}:eof_action=repeat[o]`,
  "-map", "[o]", ...(info.audio === null ? [] : ["-map", "0:" + info.audio, "-c:a", "aac", "-b:a", "192k"]),
  "-map_metadata", "-1", "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p",
  "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-movflags", "+faststart", "-f", "mp4", output];
await new Promise((done, bad) => {
  const p = spawn("ffmpeg", args, { stdio: ["pipe", "inherit", "inherit"] });
  p.on("error", bad).on("close", (c) => (c === 0 ? done() : bad(new Error("ffmpeg couldn't write the video"))));
  p.stdin.on("error", () => {}); // reported through the exit code
  p.stdin.end(Buffer.concat(images));
}).catch((e) => fail(e.message));

console.log(`\nSigned ${total} segments of ${output} (${grid.cols} x ${grid.rows} grid, ${modulePx} px modules)`);
console.log(`Video    ${toHex(video)}\nSigner   ${toHex(xy)}`);
console.log(sound ? "The sound is signed too." : "The video has no sound, and is signed as silent.");
