// Adding outer codes to a finished video, in two steps so a wallet can sign in between. Needs ffmpeg.
// Shared by stamp-video.mjs (a local key signs) and sign-video.mjs (a wallet signs).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import qrcode from "qrcode-generator";
import { analyze } from "../examples/video-beacon/analyze.mjs";
import { PREFIX } from "../examples/video-beacon/codec.mjs";
import { BOX, FINE, FPS, PER_SEGMENT, fingerprint, gridFor, innerLink, packSound, summarize, toCells } from "../examples/video-beacon/outer.mjs";
import { listen } from "../examples/video-beacon/sound.mjs";
import { getBlock, probe, rawFrames, readQR, readSound } from "./video-io.mjs";

/**
 * Measures a video: what each code will say (`codes`, unsigned), the result of checking its filmed codes (`filmed`, or
 * null if it has none), and what render() needs. version is the outer code version. corner: br, bl, tr or tl.
 */
export async function measure(input, { corner, version }) {
  const info = await probe(input);
  const { width: W, height: H } = info;
  const grid = gridFor(W, H);
  grid.boxCol = corner[1] === "r" ? grid.cols - BOX : 0;
  grid.boxRow = corner[0] === "b" ? grid.rows - BOX : 0;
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
  if (!cells.length) throw new Error("No frames in the video");

  let filmed = null;
  if (inner.length) {
    filmed = await analyze({ sightings: inner, duration: samples / 10, getBlock });
    if (!filmed.signer || !filmed.session || !filmed.checks[0].ok) throw new Error("The filmed codes aren't valid: " + filmed.checks[0].detail);
  }
  const link = filmed ? await innerLink(filmed.codes[0].key, filmed.codes[0].session) : new Uint8Array(8);

  // A tail shorter than half a segment joins the last one, so every code stays up long enough to read.
  const per = PER_SEGMENT, total = Math.max(1, Math.round(cells.length / per)), video = new Uint8Array(randomBytes(8));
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
      version, video, index, total, ms: Math.round((frames.length / FPS) * 1000), aspect: Math.round((W / H) * 10000), ...grid,
      innerLink: link, innerFirst: first, innerCount: seqs.length ? Math.max(...seqs) - first + 1 : 0,
      motion: Math.min(255, Math.round(mean.motion * 4)), sound: packSound(listen(sound ?? [], from, per / FPS)), print: fingerprint(mean, grid, index),
    });
  }
  return { input, info, grid, prepare, codes, filmed, sound: Boolean(sound), duration: cells.length / FPS };
}

/** Writes the video with a code per segment. texts: one per entry of measure()'s codes. Returns the module size in pixels. */
export async function render({ input, info, grid, prepare }, texts, output) {
  const { width: W, height: H } = info;
  const boxX = Math.floor((grid.boxCol * W) / grid.cols), boxY = Math.floor((grid.boxRow * H) / grid.rows);
  const boxW = Math.ceil(((grid.boxCol + BOX) * W) / grid.cols) - boxX, boxH = Math.ceil(((grid.boxRow + BOX) * H) / grid.rows) - boxY;

  const images = [];
  let modulePx = 0;
  for (const text of texts) {
    const qr = qrcode(0, "L");
    qr.addData(text, "Alphanumeric");
    qr.make();
    const n = qr.getModuleCount(), px = Math.floor(Math.min(boxW, boxH) / (n + 6)); // at least 3 quiet modules a side
    if (px < 2) throw new Error("The video is too small to carry a readable code");
    modulePx = px;
    const img = Buffer.alloc(boxW * boxH, 255), ox = (boxW - n * px) >> 1, oy = (boxH - n * px) >> 1;
    for (let y = 0; y < n * px; y++)
      for (let x = 0; x < n * px; x++) if (qr.isDark(Math.floor(y / px), Math.floor(x / px))) img[(oy + y) * boxW + ox + x] = 0;
    images.push(img);
  }

  const args = ["-v", "error", "-n", "-i", "file:" + input, "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${boxW}x${boxH}`, "-r", `${FPS}/${PER_SEGMENT}`, "-i", "-",
    "-filter_complex", `[0:v:0]${prepare}[v];[1:v]scale=out_range=tv,format=yuv420p[q];[v][q]overlay=${boxX}:${boxY}:eof_action=repeat[o]`,
    "-map", "[o]", ...(info.audio === null ? [] : ["-map", "0:" + info.audio, "-c:a", "aac", "-b:a", "192k"]),
    "-map_metadata", "-1", "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-movflags", "+faststart", "-f", "mp4", output];
  await new Promise((done, bad) => {
    const p = spawn("ffmpeg", args, { stdio: ["pipe", "inherit", "inherit"] });
    p.on("error", bad).on("close", (c) => (c === 0 ? done() : bad(new Error("ffmpeg couldn't write the video"))));
    p.stdin.on("error", () => {}); // reported through the exit code
    p.stdin.end(Buffer.concat(images));
  });
  return modulePx;
}
