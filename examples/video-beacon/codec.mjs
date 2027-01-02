// What one QR code carries, and the VestigeV2 statement its signature covers. Shared by the page and the tests; the
// video parser will use it too. No dependencies.
//
// Bytes (107): version 1 ‖ chain id 4 ‖ block number 6 ‖ max age 2 ‖ session 8 ‖ unix ms 6 ‖ sequence 4 ‖
//              block hash prefix 8 ‖ key tag 4 ‖ signature r ‖ s 64
// Text: "VV1:" + base45, which QR's alphanumeric mode packs tightly: version 7-M, 45 × 45 modules.
//
// Only 8 bytes of the block hash travel in the code. The signature covers all 32, so a reader fetches the block by
// number and any wrong hash fails verification. The public key isn't in the code either: a reader recovers the two
// candidate keys from an ECDSA signature and picks the one the key tag names.

// The chains a beacon can sign blocks of, by chain id. VestigeV2 has the same address on both.
export const NETWORKS = {
  143: { name: "Monad mainnet", rpc: "https://rpc.monad.xyz" },
  10143: { name: "Monad testnet", rpc: "https://testnet-rpc.monad.xyz" },
};
export const VESTIGE_V2 = "0xdD6a58F1c32E433952bd7358FcA1d40E64280cbB";
// The signer's window: how many blocks after the anchor a cosign may still land. About 5 minutes at 0.4 s a block.
export const MAX_AGE = 750;

const VERSION = 1, BYTES = 107;
export const PREFIX = "VV1:";
const STATEMENT_TAG = "0x4b80de21afb18a1cd264f16ddaae284016b09430fb1b513bb632675ab26a03f8"; // keccak256("vestige.statement.v3")
const PAYLOAD_TAG = new TextEncoder().encode("vestigevideo"); // 12 bytes
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export const toHex = (b) => "0x" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (h) => Uint8Array.from(h.replace(/^0x/, "").match(/../g) ?? [], (x) => parseInt(x, 16));
const uint = (v, size) => fromHex(BigInt(v).toString(16).padStart(size * 2, "0"));
const num = (b) => Number(BigInt(toHex(b)));
export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) out.set(p, i), (i += p.length);
  return out;
}

// The statement's 32-byte payload: which recording this is, when the device thinks it is, and which code in the run.
export const statementPayload = ({ session, ms, seq }) => concat(PAYLOAD_TAG, session, uint(ms, 8), uint(seq, 4));

// VestigeV2.statementMessage(): abi.encode(tag, chainId, contract, blockNumber, blockHash, maxAge, payload).
export const statementMessage = (f, blockHash) =>
  concat(fromHex(STATEMENT_TAG), uint(f.chainId, 32), uint(VESTIGE_V2, 32), uint(f.blockNumber, 32), blockHash,
    uint(f.maxAge, 32), statementPayload(f));

// The contract accepts only s <= n/2; WebCrypto produces either half.
export function lowS(rs) {
  const s = BigInt(toHex(rs.slice(32)));
  return s > N / 2n ? concat(rs.slice(0, 32), uint(N - s, 32)) : rs;
}

// First 4 bytes of sha256(x ‖ y).
export const keyTag = async (xy) => new Uint8Array(await crypto.subtle.digest("SHA-256", xy)).slice(0, 4);

export function encode(f) {
  const b = concat(uint(VERSION, 1), uint(f.chainId, 4), uint(f.blockNumber, 6), uint(f.maxAge, 2), f.session,
    uint(f.ms, 6), uint(f.seq, 4), f.hashPrefix, f.keyTag, f.signature);
  if (b.length !== BYTES) throw new Error("Unexpected code length " + b.length);
  return PREFIX + base45(b);
}

export function decode(text) {
  if (!text.startsWith(PREFIX)) throw new Error("Not a Vestige video code");
  const b = unbase45(text.slice(PREFIX.length));
  if (b.length !== BYTES || b[0] !== VERSION) throw new Error("Unsupported code");
  let i = 1;
  const take = (n) => b.slice(i, (i += n));
  return {
    chainId: num(take(4)), blockNumber: num(take(6)), maxAge: num(take(2)), session: take(8), ms: num(take(6)),
    seq: num(take(4)), hashPrefix: take(8), keyTag: take(4), signature: take(64),
  };
}

// Base45, RFC 9285.
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
export function base45(b) {
  let out = "";
  for (let i = 0; i < b.length; i += 2) {
    const pair = i + 1 < b.length;
    let v = pair ? b[i] * 256 + b[i + 1] : b[i];
    for (let k = pair ? 3 : 2; k--; v = Math.floor(v / 45)) out += ALPHABET[v % 45];
  }
  return out;
}
export function unbase45(s) {
  const out = [];
  for (let i = 0; i < s.length; i += 3) {
    const d = [...s.slice(i, i + 3)].map((c) => ALPHABET.indexOf(c));
    const v = d.reduce((sum, x, k) => sum + x * 45 ** k, 0);
    if (d.includes(-1) || d.length < 2 || v > (d.length === 3 ? 65535 : 255)) throw new Error("Invalid base45");
    if (d.length === 3) out.push(v >> 8);
    out.push(v & 255);
  }
  return Uint8Array.from(out);
}
