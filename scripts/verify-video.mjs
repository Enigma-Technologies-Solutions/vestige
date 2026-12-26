// Reads the beacon codes in a video and checks them against Monad testnet. Needs ffmpeg on the PATH.
// Usage: node scripts/verify-video.mjs <video> [--signer 0x…] [--fps 10] [--json] [--codes]
// Exits 0 when every check passes, 1 when one fails, 2 when the video couldn't be checked.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { analyze } from "../examples/video-beacon/analyze.mjs";
import { NETWORK, PREFIX, fromHex } from "../examples/video-beacon/codec.mjs";

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { signer: { type: "string" }, fps: { type: "string", default: "10" }, json: { type: "boolean" }, codes: { type: "boolean" } },
});
const fail = (message) => {
  console.error(message);
  process.exit(2);
};
const file = positionals[0], fps = Number(opt.fps);
if (!file || !(fps > 0)) fail("Usage: node scripts/verify-video.mjs <video> [--signer 0x…] [--fps 10] [--json] [--codes]");
if (!existsSync(file)) fail("No such file: " + file);
if (opt.signer && !/^0x[0-9a-f]{128}$/i.test(opt.signer)) fail("--signer takes the full public key: 0x and 128 hex digits");

// The package's default is to download its WebAssembly from a CDN; use the installed copy.
const wasm = readFileSync(createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm"));
await prepareZXingModule({
  overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.length) }, fireImmediately: true,
});

// Greyscale frames as PGM: "P5\n<width> <height>\n255\n" then one byte per pixel. ffmpeg applies the rotation.
async function* frames() {
  const ff = spawn("ffmpeg", ["-v", "error", "-i", "file:" + file, "-map", "0:v:0", "-vf", `fps=${fps},format=gray`,
    "-f", "image2pipe", "-c:v", "pgm", "-"], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise((resolve, reject) => ff.on("error", reject).on("close", resolve));
  closed.catch(() => {});
  let chunks = [], size = 0, need = 0;
  for await (const chunk of ff.stdout) {
    chunks.push(chunk);
    size += chunk.length;
    if (size < need) continue;
    let buf = Buffer.concat(chunks);
    for (;;) {
      const head = /^P5\s(\d+)\s(\d+)\s255\s/.exec(buf.toString("latin1", 0, 40));
      need = head ? head[0].length + head[1] * head[2] : 0;
      if (!head || buf.length < need) break;
      yield { width: +head[1], height: +head[2], grey: buf.subarray(head[0].length, need) };
      buf = buf.subarray(need);
    }
    chunks = [buf];
    size = buf.length;
  }
  if ((await closed) !== 0) throw new Error("ffmpeg couldn't read the video");
}

async function readCodes() {
  const sightings = [];
  let count = 0;
  for await (const { width, height, grey } of frames()) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < grey.length; i++) data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = grey[i], (data[i * 4 + 3] = 255);
    const found = await readBarcodes({ data, width, height }, { formats: ["QRCode"], tryHarder: true, maxNumberOfSymbols: 8 });
    for (const r of found) if (r.isValid && r.text.startsWith(PREFIX)) sightings.push({ time: count / fps, text: r.text });
    count++;
  }
  return { sightings, count, duration: count / fps };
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
      const { result, error } = await res.json();
      if (error) throw new Error(error.message);
      return result;
    } catch (e) {
      if (attempt === 4) throw new Error("Monad RPC: " + e.message);
      await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
    }
  }
}
// At most 5 requests in flight: the public RPC limits bursts.
let active = 0;
const waiting = [];
async function getBlock(n) {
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

let read, report;
try {
  read = await readCodes();
  report = await analyze({ ...read, getBlock, signer: opt.signer });
} catch (e) {
  fail(e.code === "ENOENT" ? "ffmpeg isn't installed" : e.message);
}
const framesWithCode = new Set(read.sightings.map((s) => s.time)).size;

if (opt.json) {
  const { codes, ...rest } = report;
  console.log(JSON.stringify({ file, frames: read.count, framesWithCode, duration: read.duration, ...rest,
    codes: codes.map(({ from, until, seq, blockNumber, ms, problem }) => ({ from, until, seq, blockNumber, ms, problem })) }, null, 2));
} else {
  console.log(`${file}\n${read.duration.toFixed(1)} s, code readable in ${framesWithCode} of ${read.count} sampled frames\n`);
  if (opt.codes) {
    for (const c of report.codes)
      console.log(`  ${c.from.toFixed(1).padStart(6)} s  code ${c.seq ?? "?"}  block ${c.blockNumber ?? "?"}  ${c.problem ?? "ok"}`);
    console.log();
  }
  for (const c of report.checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.id}: ${c.detail}`);
  if (report.signer) {
    console.log(`\nBlocks   ${report.blocks.join(" to ")}`);
    console.log(`Filmed   ${report.filmed.map((d) => d.toISOString()).join(" to ")} (phone's clock)`);
    console.log(`Session  ${report.session}`);
    console.log(`Signer   ${report.signer}`);
    if (report.missed.length) console.log(`Unread   codes ${report.missed.join(", ")}`);
  }
  console.log(`\n${report.ok ? "The beacon codes check out." : "The beacon codes do NOT check out."}`);
  if (report.ok && !opt.signer) console.log("Nobody has been named as the signer: pass --signer to require a known key.");
  console.log("Not checked: whether the rest of the picture belongs with these codes. They could be copied from another video.");
}
process.exitCode = report.ok ? 0 : 1;
