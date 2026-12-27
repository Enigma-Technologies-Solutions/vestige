// Signs a finished video with your own wallet: opens a local page that connects it over WalletConnect, asks for one
// signature, then writes a copy carrying the outer codes and checks it. Needs ffmpeg.
// Usage: node scripts/sign-video.mjs [video] [--port 8091] [--no-open]
// Everything runs on this computer. The video never leaves it; the wallet sees only the text it signs.
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, parse, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getAddress } from "ethers";
import { walletOuter } from "../examples/video-beacon/outer.mjs";
import { cleanName, endorse, split, statement } from "../examples/video-beacon/wallet.mjs";
import { lookupName, resolveName, run } from "./video-io.mjs";
import { measure, render } from "./video-stamp.mjs";

const { values: opt, positionals: [given] } = parseArgs({
  allowPositionals: true, allowNegative: true,
  options: { port: { type: "string", default: "8091" }, open: { type: "boolean", default: true } },
});
const PORT = Number(opt.port), ORIGIN = `http://localhost:${PORT}`;
const fail = (m) => {
  console.error(m);
  process.exit(2);
};
if (given && !existsSync(given)) fail("No such file: " + given);
if (spawnSync("ffmpeg", ["-version"]).status !== 0) fail("ffmpeg isn't installed. On a Mac: brew install ffmpeg");

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, "..");
const page = (name) => join(ROOT, "examples", "video-beacon", name), WEB = join(ROOT, "web");
const FILES = {
  "/": page("sign.html"), "/sign.js": page("sign.js"), "/sign.css": page("sign.css"),
  "/vendor/wallet.js": join(WEB, "vendor", "wallet.js"),
  "/assets/favicon.svg": join(WEB, "assets", "favicon.svg"), "/assets/fonts.css": join(WEB, "assets", "fonts.css"),
};
for (const f of readdirSync(join(WEB, "assets", "fonts"))) if (f.endsWith(".woff2")) FILES["/assets/fonts/" + f] = join(WEB, "assets", "fonts", f);
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".mp4": "video/mp4" };
if (!existsSync(FILES["/vendor/wallet.js"]) && spawnSync(process.execPath, [join(HERE, "build-wallet.js")], { stdio: "inherit" }).status !== 0) fail("Couldn't build the WalletConnect bundle");

const temp = mkdtempSync(join(tmpdir(), "vestige-sign-"));
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => process.exit(0));

// One video at a time: { source, name, folder, video, asked, output }.
let job = null, busy = false;

// "clip-signed.mp4", or "clip-signed-2.mp4" and so on: never replaces a file.
function freeName(folder, name) {
  for (let n = 1; ; n++) {
    const path = join(folder, `${parse(name).name}-signed${n > 1 ? "-" + n : ""}.mp4`);
    if (!existsSync(path)) return path;
  }
}

const body = async (req) => {
  let text = "";
  for await (const c of req) if ((text += c).length > 10000) throw new Error("Request too large");
  return JSON.parse(text);
};

const ACTIONS = {
  // The video itself as the body, or nothing to use the file named on the command line.
  async "/measure"(req, url) {
    const corner = url.searchParams.get("corner"), name = url.searchParams.get("name");
    if (!/^[bt][lr]$/.test(corner)) throw new Error("Unknown corner");
    const next = name ? { name: basename(name), folder: join(homedir(), "Downloads"), source: join(temp, "input" + extname(basename(name))) }
      : given ? { name: basename(given), folder: dirname(resolve(given)), source: resolve(given) } : null;
    if (!next) throw new Error("Choose a video first");
    job = null;
    if (name) await pipeline(req, createWriteStream(next.source));
    const video = await measure(next.source, { corner, version: 3 });
    job = { ...next, video };
    return {
      name: next.name, duration: video.duration, segments: video.codes.length, sound: video.sound,
      filmed: video.filmed && {
        codes: video.filmed.codes.length, from: video.filmed.filmed[0], until: video.filmed.filmed[1], blocks: video.filmed.blocks,
        warnings: video.filmed.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`),
      },
    };
  },
  async "/name"(req) {
    return { name: await lookupName(getAddress((await body(req)).address)) };
  },
  async "/statement"(req) {
    if (!job) throw new Error("Choose a video first");
    const { address: raw, name: typed } = await body(req);
    const address = getAddress(raw), name = cleanName(typed);
    if (name) {
      const owner = await resolveName(name);
      if (owner !== address) throw new Error(`${name} points to ${owner ?? "no wallet"}, not to the connected wallet ${address}`);
    }
    job.asked = { name, address, time: Math.floor(Date.now() / 1000) };
    return { text: await statement(job.video.codes, job.asked) };
  },
  async "/finish"(req) {
    if (!job?.asked) throw new Error("Nothing is waiting for a signature");
    const { signature } = await body(req), { codes } = job.video;
    const chunks = split(await endorse(codes, { ...job.asked, signature }), codes.length);
    const output = freeName(job.folder, job.name);
    await render(job.video, codes.map((f) => walletOuter(f, chunks[f.index % chunks.length], chunks.length)), output);
    job.output = output;
    // Read the finished file back with the ordinary verifier, rather than trusting what was just written.
    const check = await new Promise((done) => {
      const p = spawn(process.execPath, [join(HERE, "verify-video.mjs"), output, "--json", "--signer", job.asked.address], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("close", () => {
        try {
          done(JSON.parse(out));
        } catch {
          done({ ok: false, checks: [], notes: [], error: err.trim() || "the check didn't finish" });
        }
      });
    });
    console.log(`${check.ok ? "Signed and checked" : "Signed, but the check FAILED"}: ${output}`);
    return { output, ok: check.ok, error: check.error, signer: job.asked.name || job.asked.address, checks: check.checks, notes: check.notes };
  },
  async "/reveal"() {
    if (!job?.output || process.platform !== "darwin") throw new Error("Can't show the file here");
    await run("open", ["-R", job.output]);
    return {};
  },
};

function sendFile(req, res, file, headers) {
  const size = statSync(file).size, range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  const start = range ? Number(range[1]) : 0, end = Math.min(range?.[2] ? Number(range[2]) : size - 1, size - 1);
  if (start > end) return res.writeHead(416).end();
  res.writeHead(range ? 206 : 200, {
    ...headers, "Content-Type": TYPES[extname(file)], "Content-Length": end - start + 1, "Accept-Ranges": "bytes",
    ...(range && { "Content-Range": `bytes ${start}-${end}/${size}` }),
  });
  if (req.method === "HEAD") return res.end();
  pipeline(createReadStream(file, { start, end }), res).catch(() => {}); // the browser may stop early
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, ORIGIN);
  const json = (status, value) => res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(value));
  // Other websites open in the same browser must not reach this server, directly or through a renamed host.
  if (req.headers.host !== `localhost:${PORT}`) return json(403, { error: "Open " + ORIGIN });
  if (req.method === "POST") {
    if (req.headers.origin !== ORIGIN || !Object.hasOwn(ACTIONS, url.pathname)) return json(403, { error: "Not allowed" });
    const heavy = ["/measure", "/finish"].includes(url.pathname);
    if (heavy && busy) return json(409, { error: "Still working on the last request" });
    if (heavy) busy = true;
    try {
      const result = await ACTIONS[url.pathname](req, url);
      json(200, result);
    } catch (e) {
      json(400, { error: e.shortMessage ?? e.message });
    } finally {
      if (heavy) busy = false;
    }
    return;
  }
  const headers = {
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; connect-src 'self' wss://relay.walletconnect.org wss://relay.walletconnect.com https://*.walletconnect.org https://*.walletconnect.com; frame-src https://verify.walletconnect.org https://verify.walletconnect.com; frame-ancestors 'none'",
  };
  if (!["GET", "HEAD"].includes(req.method)) return json(405, { error: "Not allowed" });
  if (url.pathname === "/given") return json(200, { name: given ? basename(given) : null });
  if (url.pathname === "/result.mp4" && job?.output && existsSync(job.output)) return sendFile(req, res, job.output, headers);
  if (Object.hasOwn(FILES, url.pathname)) return sendFile(req, res, FILES[url.pathname], headers);
  json(404, { error: "Not found" });
});
server.requestTimeout = 0; // large videos
server.on("error", (e) => fail(e.code === "EADDRINUSE" ? `Port ${PORT} is in use; pass --port` : e.message));
server.listen(PORT, "localhost", () => {
  console.log(`Sign a video: ${ORIGIN}\nPress Ctrl+C to stop.`);
  if (opt.open && process.platform === "darwin") spawn("open", [ORIGIN], { stdio: "ignore" });
});
