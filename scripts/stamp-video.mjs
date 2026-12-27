// Signs a finished video: adds codes, three a second, that sign the rest of the picture and the sound. Needs ffmpeg.
// Usage: node scripts/stamp-video.mjs <in> <out.mp4> [--corner br|bl|tr|tl] [--key file] [--force]
// The key is a P-256 private key in PEM form, created on first use at ~/.config/vestige/video-key.pem (mode 600).
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { concat, keyTag, toHex } from "../examples/video-beacon/codec.mjs";
import { signOuter } from "../examples/video-beacon/outer.mjs";
import { measure, render } from "./video-stamp.mjs";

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

try {
  const video = await measure(input, { corner: opt.corner, version: 2 });
  for (const c of video.filmed?.checks ?? []) console.log(`${c.ok ? "ok  " : "NOTE"}  filmed codes, ${c.id}: ${c.detail}`);
  if (!video.filmed) console.log("NOTE  no filmed codes found: signing the picture only");
  const texts = await Promise.all(video.codes.map((f) => signOuter(f, key, tag)));
  if (opt.force) rmSync(output, { force: true });
  const px = await render(video, texts, output);
  console.log(`\nSigned ${texts.length} segments of ${output} (${video.grid.cols} x ${video.grid.rows} grid, ${px} px modules)`);
  console.log(`Video    ${toHex(video.codes[0].video)}\nSigner   ${toHex(xy)}`);
  console.log(video.sound ? "The sound is signed too." : "The video has no sound, and is signed as silent.");
} catch (e) {
  fail(e.message);
}
