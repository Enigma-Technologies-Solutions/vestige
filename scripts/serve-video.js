// Serves the video beacon (examples/video-beacon) on http://localhost for a phone to open through an HTTPS tunnel.
// Only the files listed here are reachable, so the tunnel exposes nothing else.
// Usage: node scripts/serve-video.js [port]
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 8090);
const ROOT = path.join(__dirname, "..");
const page = (name) => path.join(ROOT, "examples", "video-beacon", name);
const FILES = {
  "/": page("index.html"),
  "/app.mjs": page("app.mjs"),
  "/codec.mjs": page("codec.mjs"),
  "/style.css": page("style.css"),
  "/qrcode.js": require.resolve("qrcode-generator"),
  "/assets/favicon.svg": path.join(ROOT, "web", "assets", "favicon.svg"),
  "/assets/fonts.css": path.join(ROOT, "web", "assets", "fonts.css"),
};
const FONTS = path.join(ROOT, "web", "assets", "fonts");
for (const f of fs.readdirSync(FONTS)) if (f.endsWith(".woff2")) FILES["/assets/fonts/" + f] = path.join(FONTS, f);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

http
  .createServer((req, res) => {
    const pathname = req.url.split("?")[0];
    const file = Object.hasOwn(FILES, pathname) ? FILES[pathname] : null;
    if (!file || !["GET", "HEAD"].includes(req.method)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)],
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; connect-src https://rpc.monad.xyz https://testnet-rpc.monad.xyz; frame-ancestors 'none'",
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`Video beacon: http://localhost:${PORT}`);
    console.log(`For a phone:  ngrok http ${PORT}`);
  });
