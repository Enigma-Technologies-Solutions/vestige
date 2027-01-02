// Signs and checks videos inside a browser, away from the page's own thread. Frames are read and written by the
// browser's own codecs (WebCodecs, through Mediabunny); QR codes are read by ZXing's WebAssembly. The video is never
// sent anywhere: this file only fetches blocks and ENS names. Bundled by scripts/build-video.mjs.
import { ALL_FORMATS, AudioSampleSink, BlobSource, BufferSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink, Input, Mp4OutputFormat, Output, VideoSample, VideoSampleSink, VideoSampleSource, canEncodeVideo } from "mediabunny";
import { getAddress } from "ethers";
import { prepareZXingModule } from "zxing-wasm/reader";
import { analyze } from "./analyze.mjs";
import { analyzeOuter } from "./analyze-outer.mjs";
import { getBlock, lookupName, resolveName } from "./chain.mjs";
import { PREFIX } from "./codec.mjs";
import { rateFor, unchecked } from "./coverage.mjs";
import { FINE, FPS, PER_SEGMENT, isOuter, toCells, walletOuter } from "./outer.mjs";
import { readQR } from "./qr.mjs";
import { judge, locate } from "./report.mjs";
import { RATE } from "./sound.mjs";
import { boxOf, drawCode, gridIn, plan } from "./stamp.mjs";
import { tracksOf } from "./tracks.mjs";
import { cleanName, endorse, split, statement } from "./wallet.mjs";

const MAX_SECONDS = 180; // the finished file is held in memory
const SCAN = 3; // look for codes anywhere in the frame every third frame, ten times a second

const zxing = prepareZXingModule({ overrides: { locateFile: () => new URL("/vendor/zxing_reader.wasm", self.location.href).href }, fireImmediately: true });
zxing.catch(() => {}); // reported when first used

// ---- Reading ----

async function open(blob) {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  if (!(await input.canRead())) throw new Error("This doesn't look like a video file");
  const video = await input.getPrimaryVideoTrack();
  if (!video) throw new Error("There is no video in this file");
  if (!(await video.canDecode())) throw new Error("This browser can't read this kind of video. Try Chrome or Safari on a Mac, or convert it to H.264 first.");
  const width = Math.floor(video.displayWidth / 2) * 2, height = Math.floor(video.displayHeight / 2) * 2;
  // Frames before zero were trimmed off in the camera app: players skip them.
  const start = Math.max(0, await video.getFirstTimestamp()), seconds = (await video.computeDuration()) - start;
  if (seconds > MAX_SECONDS) throw new Error(`This page handles videos up to ${MAX_SECONDS / 60} minutes. Use the command-line tools for longer ones.`);
  // Phones often store a second, spatial sound track that browsers can't read.
  const sounds = [], all = await input.getAudioTracks();
  for (const t of all) if (t.codec && (await t.canDecode())) sounds.push(t);
  return { input, blob, video, all, readable: sounds.length, width, height, start, seconds, audio: sounds.find((t) => t.codec === "aac") ?? sounds[0] ?? null };
}

// Left on the GPU: Chrome converts HDR frames about twenty times slower on a canvas meant for reading.
const canvas = (w, h) => new OffscreenCanvas(w, h).getContext("2d");

/** Calls each(ctx, i) with the frame on show at each tick, upright and in SDR colours. */
async function eachFrame(v, rate, each) {
  const ctx = canvas(v.width, v.height), count = Math.max(1, Math.round(v.seconds * rate));
  const ticks = Array.from({ length: count }, (_, i) => v.start + (i + 0.5) / rate);
  let i = 0;
  for await (const sample of new VideoSampleSink(v.video).samplesAtTimestamps(ticks)) {
    try {
      sample?.draw(ctx, 0, 0, v.width, v.height); // a gap leaves the frame before it
    } finally {
      sample?.close();
    }
    if ((await each(ctx, i++, count)) === false) return;
  }
}

function grey({ data }) {
  const out = new Uint8Array(data.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = (data[i * 4] * 77 + data[i * 4 + 1] * 150 + data[i * 4 + 2] * 29) >> 8;
  return out;
}

// To the format every site and player expects: BT.709, limited range, one colour sample per four pixels.
function toI420({ data }, W, H) {
  const out = new Uint8Array((W * H * 3) / 2), u = W * H, v = u + (W * H) / 4;
  for (let i = 0, p = 0; i < u; i++, p += 4) out[i] = 16.5 + 0.18259 * data[p] + 0.61423 * data[p + 1] + 0.06201 * data[p + 2];
  for (let y = 0, k = 0; y < H; y += 2)
    for (let x = 0, p = y * W * 4, q = p + W * 4; x < W; x += 2, p += 8, q += 8, k++) {
      const r = data[p] + data[p + 4] + data[q] + data[q + 4], g = data[p + 1] + data[p + 5] + data[q + 1] + data[q + 5], b = data[p + 2] + data[p + 6] + data[q + 2] + data[q + 6];
      out[u + k] = 128.5 + (-0.10064 * r - 0.33857 * g + 0.43922 * b) / 4;
      out[v + k] = 128.5 + (0.43922 * r - 0.39894 * g - 0.04027 * b) / 4;
    }
  return out;
}
const BT709 = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false };

// For each output pixel along one side: the input pixels it covers, and how much of each.
const spans = (from, to) => Array.from({ length: to }, (_, i) => {
  const a = (i * from) / to, b = ((i + 1) * from) / to, first = Math.floor(a), last = Math.min(from, Math.ceil(b));
  return { first, weights: Array.from({ length: last - first }, (_, k) => (Math.min(b, first + k + 1) - Math.max(a, first + k)) / (b - a)) };
});

/** Shrinks frames by averaging area, as ffmpeg's area scaler does. */
function shrinker(W, H, w, h) {
  const xs = spans(W, w), ys = spans(H, h);
  return ({ data }) => {
    const out = new Float32Array(w * h * 3), row = new Float32Array(w * 3);
    ys.forEach(({ first, weights }, y) => weights.forEach((wy, k) => {
      row.fill(0);
      let base = (first + k) * W * 4;
      for (let x = 0; x < w; x++) {
        const s = xs[x], n = s.weights.length;
        let r = 0, g = 0, b = 0;
        for (let j = 0, p = base + s.first * 4; j < n; j++, p += 4) {
          const m = s.weights[j];
          r += data[p] * m, g += data[p + 1] * m, b += data[p + 2] * m;
        }
        row[x * 3] = r, row[x * 3 + 1] = g, row[x * 3 + 2] = b;
      }
      for (let i = 0, o = y * w * 3; i < row.length; i++) out[o + i] += row[i] * wy;
    }));
    return out;
  };
}

/** The sound as mono samples at sound.mjs's RATE on the video's timeline, or null. */
async function readSound(v) {
  if (!v.audio) return null;
  let rate = 0, mono = null;
  for await (const s of new AudioSampleSink(v.audio).samples()) {
    rate ||= s.sampleRate;
    mono ??= new Float32Array(Math.ceil((v.seconds + 1) * rate));
    const at = Math.round((s.timestamp - v.start) * rate), part = new Float32Array(s.numberOfFrames);
    for (let c = 0; c < s.numberOfChannels; c++) {
      s.copyTo(part, { planeIndex: c, format: "f32-planar" });
      for (let i = Math.max(0, -at); i < part.length && at + i < mono.length; i++) mono[at + i] += part[i] / s.numberOfChannels;
    }
    s.close();
  }
  if (!mono) return null;
  // Windowed-sinc low-pass just under the new Nyquist rate, evaluated at each output sample.
  const step = rate / RATE, half = Math.ceil(16 * step), cut = 0.92 / step, out = new Float32Array(Math.round(v.seconds * RATE));
  const kernel = (d) => (d === 0 ? cut : Math.sin(Math.PI * d * cut) / (Math.PI * d)) * (0.5 + 0.5 * Math.cos((Math.PI * d) / (half + 1)));
  const table = Float32Array.from({ length: (half + 1) * 64 + 1 }, (_, i) => kernel(i / 64));
  for (let n = 0; n < out.length; n++) {
    const centre = n * step;
    let sum = 0;
    for (let i = Math.max(0, Math.ceil(centre - half)); i <= centre + half && i < mono.length; i++) sum += mono[i] * table[Math.round(Math.abs(i - centre) * 64)];
    out[n] = sum;
  }
  return out;
}

// ---- Signing ----

let job = null;

const mp4 = () => new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });

// Adds a sound track to an output that hasn't started, and returns the function that fills it.
async function copySound(from, start, seconds, output) {
  const source = new EncodedAudioPacketSource(from.codec), meta = { decoderConfig: await from.getDecoderConfig() };
  output.addAudioTrack(source);
  return async () => {
    for await (const p of new EncodedPacketSink(from).packets())
      if (p.timestamp >= start - 1e-6 && p.timestamp < start + seconds) await source.add(p.clone({ timestamp: Math.max(0, p.timestamp - start) }), meta);
    source.close();
  };
}

// The sound as the signed file will hold it: the same packets, not encoded again, from the first whole one after the
// start. It is this copy that gets measured, because its first moments decode slightly differently from the original.
async function soundCopy(v) {
  if (!v.audio) return null;
  const output = mp4();
  if (!output.format.getSupportedAudioCodecs().includes(v.audio.codec)) throw new Error("The sound is in a format MP4 can't hold: " + v.audio.codec);
  const copy = await copySound(v.audio, v.start, v.seconds, output);
  await output.start();
  await copy();
  await output.finalize();
  return new Input({ source: new BufferSource(output.target.buffer), formats: ALL_FORMATS }).getPrimaryAudioTrack();
}

async function measure({ file, corner }, progress) {
  job = null;
  const v = await open(file), grid = gridIn(v.width, v.height, corner);
  await zxing;
  const shrink = shrinker(v.width, v.height, grid.cols * FINE, grid.rows * FINE), cells = [], inner = [];
  const audio = await soundCopy(v);
  const [sound] = await Promise.all([readSound({ audio, start: 0, seconds: v.seconds }), eachFrame(v, FPS, async (ctx, i, count) => {
    const image = ctx.getImageData(0, 0, v.width, v.height);
    cells.push(toCells(shrink(image)));
    if (i % SCAN === 0)
      for (const r of await readQR(grey(image), v.width, v.height)) if (r.text.startsWith(PREFIX)) inner.push({ time: i / FPS, text: r.text });
    progress(i / count);
  })]);
  const { codes, filmed } = await plan({ cells, inner, duration: cells.length / FPS, sound, grid, aspect: v.width / v.height, version: 3, getBlock });
  job = { v, audio, grid, codes };
  return {
    duration: cells.length / FPS, segments: codes.length, sound: Boolean(sound),
    filmed: filmed && { codes: filmed.codes.length, from: filmed.filmed[0], network: filmed.network, blocks: filmed.blocks,
      warnings: filmed.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`) },
  };
}

async function makeStatement({ address: raw, name: typed }) {
  const address = getAddress(raw), name = cleanName(typed);
  if (name) {
    const owner = await resolveName(name);
    if (owner !== address) throw new Error(`${name} points to ${owner ?? "no wallet"}, not to the connected wallet ${address}`);
  }
  job.asked = { name, address, time: Math.floor(Date.now() / 1000) };
  return { text: await statement(job.codes, job.asked) };
}

async function write({ v, audio, grid }, texts, progress) {
  const { averagePacketRate } = await v.video.computePacketStats(200);
  const rate = averagePacketRate > 45 ? 60 : 30, bitrate = Math.min(60e6, Math.round(v.width * v.height * rate * 0.3));
  if (!(await canEncodeVideo("avc", { width: v.width, height: v.height, bitrate }))) throw new Error("This browser can't write H.264 video at this size. Try Chrome or Safari on a Mac.");
  const output = mp4();
  const { width: W, height: H } = v, box = boxOf(grid, W, H), pictures = texts.map((t) => drawCode(t, box).img);
  const picture = new VideoSampleSource({ codec: "avc", bitrate, keyFrameInterval: 2 });
  output.addVideoTrack(picture, { frameRate: rate });
  const copy = audio && (await copySound(audio, 0, v.seconds, output));
  await output.start();
  await Promise.all([
    (async () => {
      await eachFrame(v, rate, async (from, i, count) => {
        const image = from.getImageData(0, 0, W, H), code = pictures[Math.min(texts.length - 1, Math.floor((i * FPS) / rate / PER_SEGMENT))];
        for (let y = 0; y < box.h; y++)
          for (let x = 0, p = ((box.y + y) * W + box.x) * 4; x < box.w; x++, p += 4) image.data[p] = image.data[p + 1] = image.data[p + 2] = code[y * box.w + x];
        const sample = new VideoSample(toI420(image, W, H), { format: "I420", codedWidth: W, codedHeight: H, timestamp: i / rate, duration: 1 / rate, colorSpace: BT709 });
        await picture.add(sample);
        sample.close();
        progress(i / count);
      });
      picture.close();
    })(),
    copy?.(),
  ]);
  await output.finalize();
  return new Blob([output.target.buffer], { type: "video/mp4" });
}

async function finish({ signature }, progress) {
  const { codes, asked } = job, chunks = split(await endorse(codes, { ...asked, signature }), codes.length);
  const file = await write(job, codes.map((f) => walletOuter(f, chunks[f.index % chunks.length], chunks.length)), (x) => progress(x * 0.5, "Writing the signed video"));
  // Read the finished file back as any viewer would, rather than trusting what was just written.
  const report = await verify({ file, signer: asked.address }, (x) => progress(0.5 + x * 0.5, "Checking the signed video"));
  return { file, report };
}

// ---- Checking ----

/** How often to look so that no frame is missed, and what in the file can't be compared. */
async function coverage(v) {
  const times = [], until = v.start + v.seconds;
  for await (const p of new EncodedPacketSink(v.video).packets(undefined, undefined, { metadataOnly: true }))
    if (p.timestamp + p.duration > v.start + 1e-3) times.push(Math.max(0, p.timestamp - v.start));
  const rate = rateFor(times, v.seconds), held = (await tracksOf(v.blob)) ?? { video: (await v.input.getVideoTracks()).length, audio: v.all.length };
  const sound = v.audio && { from: await v.audio.getFirstTimestamp(), until: await v.audio.computeDuration() };
  return { rate: rate ?? FPS, unchecked: unchecked({ tracks: held, unreadable: v.readable < held.audio, picture: { from: v.start, until }, sound, rate }) };
}

async function verify({ file, signer }, progress) {
  if (signer && !/^0x([0-9a-f]{40}|[0-9a-f]{128})$/i.test(signer)) {
    const name = signer;
    signer = await resolveName(cleanName(name));
    if (!signer) throw new Error(name + " points to no wallet");
  }
  const v = await open(file), { width: W, height: H } = v, { rate, unchecked } = await coverage(v), every = (SCAN * rate) / FPS;
  await zxing;
  const scan = async (image, time, inner, outer) => {
    for (const r of await readQR(grey(image), W, H)) {
      if (r.text.startsWith(PREFIX)) inner.push({ time, text: r.text });
      if (isOuter(r.text)) outer.push(r);
    }
  };
  // Find the outer code first: it says where to look and how to divide the picture.
  let inner = [], place = null, count = 0;
  const outer = [];
  await eachFrame(v, FPS / SCAN, async (ctx, i, n) => {
    count = n;
    await scan(ctx.getImageData(0, 0, W, H), (i * SCAN) / FPS, inner, outer);
    if (outer.length) place = locate(outer, W, H);
    progress((i / n) * 0.3);
    if (place) return false;
  });
  let picture = null, sound = null;
  const duration = count / (FPS / SCAN), frames = [];
  if (place) {
    const { grid: g, box: b } = place, shrink = shrinker(W, H, g.cols * FINE, g.rows * FINE), big = canvas(b.w * 2, b.h * 2);
    inner = [];
    [sound] = await Promise.all([readSound(v), eachFrame(v, rate, async (ctx, i, n) => {
      const image = ctx.getImageData(0, 0, W, H);
      if (i % every === 0) await scan(image, i / rate, inner, []);
      big.drawImage(ctx.canvas, b.x, b.y, b.w, b.h, 0, 0, b.w * 2, b.h * 2);
      const text = (await readQR(grey(big.getImageData(0, 0, b.w * 2, b.h * 2)), b.w * 2, b.h * 2)).find((q) => isOuter(q.text))?.text ?? null;
      frames.push({ cells: toCells(shrink(image)), text });
      progress(0.3 + (i / n) * 0.7);
    })]);
  }
  const filmed = inner.length ? await analyze({ sightings: inner, duration, getBlock }) : null;
  if (frames.some((f) => f.text)) picture = await analyzeOuter({ frames, grid: place.grid, aspect: W / H, placed: place.placed, sound, inner: filmed, signer, resolveName, rate, unchecked });
  const { ok, checks, notes } = judge(filmed, picture);
  const fits = (picture?.segments ?? []).filter((s) => s.fit), most = (k) => Math.max(0, ...fits.map((s) => s.fit[k]));
  return {
    ok, checks, notes, duration, signed: Boolean(picture), wallet: picture?.wallet ?? null, key: picture?.wallet ? null : picture?.signer ?? null,
    filmed: filmed?.signer ? { from: filmed.filmed[0], until: filmed.filmed[1], network: filmed.network, blocks: filmed.blocks } : null, unreadable: picture?.filmed === "unreadable",
    worst: { luma: most("luma"), chroma: most("chroma"), detail: most("detail"), motion: most("motion"), mean: most("mean"), sound: Math.max(0, ...(picture?.segments ?? []).map((s) => s.sound?.wrong ?? 0)) },
  };
}

// ---- Messages: { id, task, args } in; { id, progress, stage }, { id, result } or { id, error } out ----

const TASKS = { measure, statement: makeStatement, finish, verify, name: async ({ address }) => ({ name: await lookupName(getAddress(address)) }) };
self.onmessage = async ({ data: { id, task, args } }) => {
  let last = 0;
  const progress = (value, stage) => {
    if (performance.now() - last > 100) (last = performance.now()), self.postMessage({ id, progress: value, stage });
  };
  try {
    self.postMessage({ id, result: await TASKS[task](args, progress) });
  } catch (e) {
    self.postMessage({ id, error: e.shortMessage ?? e.message ?? String(e) });
  }
};
