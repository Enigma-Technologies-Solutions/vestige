// Adding outer codes to a finished video, in two steps so a wallet can sign in between. Needs ffmpeg.
// Shared by stamp-video.mjs (a local key signs) and sign-video.mjs (a wallet signs).
import { spawn } from "node:child_process";
import { PREFIX } from "../examples/video-beacon/codec.mjs";
import { FINE, FPS, PER_SEGMENT, toCells } from "../examples/video-beacon/outer.mjs";
import { boxOf, drawCode, gridIn, plan } from "../examples/video-beacon/stamp.mjs";
import { getBlock, probe, rawFrames, readQR, readSound, thumbnail } from "./video-io.mjs";

/**
 * Measures a video: what each code will say (`codes`, unsigned), the result of checking its filmed codes (`filmed`, or
 * null if it has none), and what render() needs. version is the outer code version. corner: br, bl, tr or tl.
 */
export async function measure(input, { corner, version }) {
  const info = await probe(input);
  const { width: W, height: H } = info;
  const grid = gridIn(W, H, corner);
  // Fingerprints are taken after this conversion, so they describe the picture viewers get.
  const sdr = "scale=out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1";
  const prepare = `fps=${info.rate > 60 ? 60 : info.rateText},${sdr}`;

  const cells = [];
  const inner = [];
  let samples = 0, sound = null;
  await Promise.all([
    (async () => (sound = await readSound(input, info.audio)))(),
    (async () => {
      for await (const f of rawFrames(input, `${prepare},fps=${FPS},${thumbnail(grid.cols * FINE, grid.rows * FINE)}`, "rgb24", grid.cols * grid.rows * FINE ** 2 * 3))
        cells.push(toCells(f));
    })(),
    (async () => {
      for await (const f of rawFrames(input, `${prepare},fps=10`, "gray", W * H)) {
        for (const r of await readQR(f, W, H)) if (r.text.startsWith(PREFIX)) inner.push({ time: samples / 10, text: r.text });
        samples++;
      }
    })(),
  ]);
  const { codes, filmed } = await plan({ cells, inner, duration: samples / 10, sound, grid, aspect: W / H, version, getBlock });
  return { input, info, grid, prepare, codes, filmed, sound: Boolean(sound), duration: cells.length / FPS };
}

/** Writes the video with a code per segment. texts: one per entry of measure()'s codes. Returns the module size in pixels. */
export async function render({ input, info, grid, prepare }, texts, output) {
  const box = boxOf(grid, info.width, info.height), drawn = texts.map((t) => drawCode(t, box));
  const args = ["-v", "error", "-n", "-i", "file:" + input, "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${box.w}x${box.h}`, "-r", `${FPS}/${PER_SEGMENT}`, "-i", "-",
    "-filter_complex", `[0:v:0]${prepare}[v];[1:v]scale=out_range=tv,format=yuv420p[q];[v][q]overlay=${box.x}:${box.y}:eof_action=repeat[o]`,
    "-map", "[o]", ...(info.audio === null ? [] : ["-map", "0:" + info.audio, "-c:a", "aac", "-b:a", "192k"]),
    "-map_metadata", "-1", "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-movflags", "+faststart", "-f", "mp4", output];
  await new Promise((done, bad) => {
    const p = spawn("ffmpeg", args, { stdio: ["pipe", "inherit", "inherit"] });
    p.on("error", bad).on("close", (c) => (c === 0 ? done() : bad(new Error("ffmpeg couldn't write the video"))));
    p.stdin.on("error", () => {}); // reported through the exit code
    p.stdin.end(Buffer.concat(drawn.map((d) => d.img)));
  });
  return drawn[0].px;
}
