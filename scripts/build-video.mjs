// Bundles the video page's worker (examples/video-beacon/worker.mjs) into web/vendor, with ZXing's WebAssembly beside it.
// Usage: node scripts/build-video.mjs
import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), ".."), vendor = join(root, "web", "vendor");
await build({
  entryPoints: [join(root, "examples", "video-beacon", "worker.mjs")], outfile: join(vendor, "video-worker.js"),
  bundle: true, minify: true, format: "iife", platform: "browser", target: "es2022", legalComments: "linked", logLevel: "warning",
});
copyFileSync(createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm"), join(vendor, "zxing_reader.wasm"));
console.log(`Wrote ${relative(process.cwd(), join(vendor, "video-worker.js"))} and zxing_reader.wasm`);
