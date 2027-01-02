// The inner code of a vouched-for video: a phone in the shot that signs each recent block and shows it as a QR code.
import { NETWORKS, MAX_AGE, encode, statementMessage, lowS, keyTag, fromHex, toHex } from "./codec.mjs";

const $ = (id) => document.getElementById(id);
const STALE_MS = 4000;
let run = null; // the current run; replaced or cleared to end it
let lock = null;

// ---- Device key: P-256, non-extractable, kept in IndexedDB. One per origin, so a new tunnel URL means a new key. ----

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("vestige-video-beacon", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("keys", mode), req = fn(tx.objectStore("keys"));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onerror = () => reject(tx.error);
    };
  });
}

async function deviceKey() {
  let pair = await idb("readonly", (s) => s.get("device"));
  if (!pair) {
    pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    await idb("readwrite", (s) => s.put(pair, "device"));
  }
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, tag: await keyTag(raw.slice(1)) };
}

// ---- Chain ----

// "finalized" trails Monad's head by about a block, and its hash can't be reorganised away after we sign it.
async function finalizedBlock(chainId) {
  const res = await fetch(NETWORKS[chainId].rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["finalized", false] }),
    signal: AbortSignal.timeout(STALE_MS),
  });
  const { result, error } = await res.json();
  if (!result) throw new Error(error?.message ?? "No block returned");
  return { number: Number(result.number), hash: fromHex(result.hash) };
}

// ---- Drawing: whole device pixels per module, so edges stay sharp on camera ----

function draw(text, tone) {
  const qr = window.qrcode(0, "M");
  qr.addData(text, "Alphanumeric");
  qr.make();
  const modules = qr.getModuleCount(), total = modules + 8; // 4 quiet modules on each side
  const dpr = window.devicePixelRatio || 1;
  const px = Math.max(1, Math.floor(($("frame").clientWidth * dpr) / total));
  const canvas = $("qr"), ctx = canvas.getContext("2d");
  canvas.width = canvas.height = px * total;
  canvas.style.width = canvas.style.height = (px * total) / dpr + "px";
  const grey = Math.round(255 * tone);
  const paper = `rgb(${grey}, ${grey}, ${grey})`;
  $("frame").style.background = paper;
  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  for (let y = 0; y < modules; y++)
    for (let x = 0; x < modules; x++) if (qr.isDark(y, x)) ctx.fillRect((x + 4) * px, (y + 4) * px, px, px);
}

// ---- Running ----

async function refresh(r) {
  const block = await finalizedBlock(r.chainId);
  if (r !== run || block.number <= r.lastBlock) return;
  const f = {
    chainId: r.chainId, blockNumber: block.number, maxAge: MAX_AGE, session: r.session, ms: Date.now(),
    seq: r.seq + 1, hashPrefix: block.hash.slice(0, 8), keyTag: r.key.tag,
  };
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, r.key.privateKey, statementMessage(f, block.hash));
  if (r !== run) return;
  f.signature = lowS(new Uint8Array(sig));
  r.text = encode(f);
  r.seq = f.seq;
  r.lastBlock = block.number;
  r.lastAt = performance.now();
  draw(r.text, r.tone);
  $("qr").dataset.code = r.text; // read by tests
  $("block").textContent = block.number.toLocaleString("en-US");
  $("seq").textContent = r.seq;
}

async function loop(r) {
  while (r === run) {
    const began = performance.now();
    await refresh(r).catch((e) => console.warn("Refresh failed:", e.message));
    await new Promise((done) => setTimeout(done, Math.max(50, r.every - (performance.now() - began))));
  }
}

function clock(r) {
  if (r !== run) return;
  const now = performance.now(), s = Math.floor((now - r.began) / 1000);
  $("elapsed").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  $("stale").hidden = now - r.lastAt < STALE_MS; // never leave an old code on show
  setTimeout(clock, 200, r);
}

async function wake() {
  try {
    lock = await navigator.wakeLock?.request("screen");
  } catch {}
}

$("form").onsubmit = async (e) => {
  e.preventDefault();
  $("error").textContent = "";
  if (!window.isSecureContext) {
    $("error").textContent = "Signing needs a secure page. Open this through https:// or on localhost.";
    return;
  }
  $("start").disabled = true;
  try {
    const options = new FormData($("form")), now = performance.now();
    const r = {
      key: await deviceKey(), session: crypto.getRandomValues(new Uint8Array(8)), seq: 0, lastBlock: 0,
      began: now, lastAt: now, every: Number(options.get("every")), tone: Number(options.get("tone")) / 100,
      chainId: Number(options.get("network")),
    };
    run = r;
    $("setup").hidden = true;
    $("run").hidden = false;
    $("network").textContent = NETWORKS[r.chainId].name + " block";
    $("block").textContent = "…";
    $("seq").textContent = "0";
    $("session").textContent = toHex(r.session).slice(2, 10);
    $("qr").width = $("qr").height = 0;
    wake();
    clock(r);
    loop(r);
  } catch (err) {
    $("error").textContent = "Couldn't start: " + err.message;
  } finally {
    $("start").disabled = false;
  }
};

$("stop").onclick = () => {
  run = null;
  lock?.release();
  $("run").hidden = true;
  $("setup").hidden = false;
};
addEventListener("resize", () => run?.text && draw(run.text, run.tone));
// The system drops the wake lock when the page is hidden.
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && run && wake());
