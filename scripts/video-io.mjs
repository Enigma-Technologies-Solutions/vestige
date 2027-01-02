// Reading video frames and sound through ffmpeg, for the command-line tools.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { prepareZXingModule } from "zxing-wasm/reader";
import { rateFor, unchecked } from "../examples/video-beacon/coverage.mjs";
import { RATE } from "../examples/video-beacon/sound.mjs";

export { getBlock, lookupName, resolveName } from "../examples/video-beacon/chain.mjs";
export { readQR } from "../examples/video-beacon/qr.mjs";

// The package's default is to download its WebAssembly from a CDN; use the installed copy.
const wasm = readFileSync(createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm"));
await prepareZXingModule({
  overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.length) }, fireImmediately: true,
});

export async function run(cmd, args) {
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise((resolve, reject) => p.on("error", reject).on("close", resolve));
  closed.catch(() => {});
  const out = [];
  for await (const c of p.stdout) out.push(c);
  if ((await closed) !== 0) throw new Error(cmd + " failed");
  return Buffer.concat(out);
}

/** Size as displayed (rotation applied), frame rate, audio stream index or null, and whether the clip is HDR. */
export async function probe(file) {
  const { streams } = JSON.parse(await run("ffprobe", ["-v", "error", "-show_streams", "-of", "json", "file:" + file]));
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  if (!v) throw new Error("No video stream");
  const turned = Math.abs(v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0) % 180 === 90;
  const [a, b] = v.r_frame_rate.split("/").map(Number);
  const audio = streams.filter((s) => s.codec_type === "audio" && s.codec_name && s.codec_name !== "apple_apac");
  return {
    width: turned ? v.height : v.width, height: turned ? v.width : v.height, rate: a / b, rateText: v.r_frame_rate,
    audio: (audio.find((s) => s.codec_name === "aac") ?? audio[0])?.index ?? null,
    hdr: ["arib-std-b67", "smpte2084"].includes(v.color_transfer),
  };
}

/** How often to look so that no frame is missed, and what in the file can't be compared. */
export async function coverage(file) {
  const { streams, packets } = JSON.parse(await run("ffprobe", ["-v", "error", "-show_streams", "-show_packets", "-select_streams", "V", "-show_entries",
    "stream=index:packet=stream_index,pts_time,duration_time,flags", "-of", "json", "file:" + file]));
  const all = JSON.parse(await run("ffprobe", ["-v", "error", "-show_streams", "-of", "json", "file:" + file])).streams.filter((s) => s.codec_type === "audio");
  const readable = all.filter((s) => s.codec_name && s.codec_name !== "apple_apac"), { audio, rate: usual } = await probe(file);
  const shown = packets.filter((p) => p.stream_index === streams[0].index && !p.flags.includes("D")).map((p) => ({ from: Number(p.pts_time), long: Number(p.duration_time) || 1 / usual }));
  const from = Math.min(...shown.map((p) => p.from)), until = Math.max(...shown.map((p) => p.from + p.long)), heard = all.find((s) => s.index === audio);
  const rate = rateFor(shown.map((p) => p.from - from), until - from), start = Number(heard?.start_time) || 0;
  return { rate: rate ?? 30, unchecked: unchecked({
    tracks: { video: streams.length, audio: all.length }, unreadable: readable.length < all.length, picture: { from, until },
    sound: heard?.duration ? { from: start, until: start + Number(heard.duration) } : null, rate,
  }) };
}

/** Yields fixed-size raw frames from a filter chain ending in the given pixel format. */
export async function* rawFrames(file, filter, format, bytes) {
  const p = spawn("ffmpeg", ["-v", "error", "-i", "file:" + file, "-map", "0:v:0", "-vf", `${filter},format=${format}`,
    "-f", "rawvideo", "-"], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise((resolve, reject) => p.on("error", reject).on("close", resolve));
  closed.catch(() => {});
  let frame = Buffer.alloc(bytes), filled = 0;
  for await (const chunk of p.stdout) {
    for (let i = 0; i < chunk.length; ) {
      const n = Math.min(bytes - filled, chunk.length - i);
      chunk.copy(frame, filled, i, i + n);
      filled += n;
      i += n;
      if (filled === bytes) {
        yield frame;
        frame = Buffer.alloc(bytes);
        filled = 0;
      }
    }
  }
  if ((await closed) !== 0) throw new Error("ffmpeg couldn't read the video");
}

/** Filter that shrinks frames to a w x h thumbnail. To RGB first: in one step, ffmpeg smears strong colours across cells. */
export const thumbnail = (w, h) => `scale=flags=accurate_rnd+full_chroma_int,format=gbrp,scale=${w}:${h}:flags=area`;

/** The sound as mono samples on the video's timeline, or null if the stream index is null. */
export async function readSound(file, stream) {
  if (stream === null) return null;
  const raw = await run("ffmpeg", ["-v", "error", "-i", "file:" + file, "-map", "0:" + stream, "-af", "aresample=async=1:first_pts=0",
    "-ac", "1", "-ar", String(RATE), "-f", "f32le", "-"]);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.length & ~3)));
}
