// Reading video frames through ffmpeg, and QR codes through ZXing. Shared by stamp-video and verify-video.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { FetchRequest, JsonRpcProvider } from "ethers";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { NETWORK, fromHex } from "../examples/video-beacon/codec.mjs";
import { RATE } from "../examples/video-beacon/sound.mjs";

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

/** QR codes in a greyscale image: [{ text, position }]. */
export async function readQR(grey, width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < grey.length; i++) data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = grey[i], (data[i * 4 + 3] = 255);
  const found = await readBarcodes({ data, width, height }, { formats: ["QRCode"], tryHarder: true, maxNumberOfSymbols: 8 });
  return found.filter((r) => r.isValid);
}

async function rpc(method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(NETWORK.rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const { result, error } = await res.json();
      if (error) throw new Error(error.message);
      return result;
    } catch (e) {
      if (attempt === 6) throw new Error("Monad RPC: " + e.message);
      await new Promise((r) => setTimeout(r, 300 * 2 ** attempt * (1 + Math.random())));
    }
  }
}

// At most 5 requests in flight: the public RPC limits bursts.
let active = 0;
const waiting = [];
export async function getBlock(n) {
  if (active >= 5) await new Promise((r) => waiting.push(r));
  else active++;
  try {
    const b = await rpc("eth_getBlockByNumber", ["0x" + n.toString(16), false]);
    return b && { hash: fromHex(b.hash), timestamp: Number(b.timestamp) };
  } finally {
    if (waiting.length) waiting.shift()();
    else active--;
  }
}

/** The sound as mono samples on the video's timeline, or null if the stream index is null. */
export async function readSound(file, stream) {
  if (stream === null) return null;
  const raw = await run("ffmpeg", ["-v", "error", "-i", "file:" + file, "-map", "0:" + stream, "-af", "aresample=async=1:first_pts=0",
    "-ac", "1", "-ar", String(RATE), "-f", "f32le", "-"]);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.length & ~3)));
}

// ENS on Ethereum mainnet, through the first public endpoint that answers.
async function ens(ask) {
  let error;
  for (const url of ["https://ethereum-rpc.publicnode.com", "https://cloudflare-eth.com"]) {
    const req = new FetchRequest(url);
    req.timeout = 10000;
    const provider = new JsonRpcProvider(req, 1, { staticNetwork: true });
    try {
      return await ask(provider);
    } catch (e) {
      error = e;
    } finally {
      provider.destroy();
    }
  }
  throw new Error("ENS lookup failed: " + (error.shortMessage ?? error.message));
}
/** The address an ENS name points to, or null. */
export const resolveName = (name) => ens((p) => p.resolveName(name));
/** The main ENS name of an address, checked in both directions, or null. */
export const lookupName = (address) => ens((p) => p.lookupAddress(address));
