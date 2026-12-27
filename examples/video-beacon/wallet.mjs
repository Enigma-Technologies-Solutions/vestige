// One wallet signature for a whole video. The wallet signs a short text that names a hash of every outer code; the
// signature then travels inside the codes themselves, split into chunks that repeat, so the picture carries it.
//
// Endorsement: version 1 ‖ unix seconds 6 ‖ address 20 ‖ signature 65 ‖ ENS name (UTF-8, may be empty)
import { ensNormalize, getAddress, verifyMessage } from "ethers";
import { concat, fromHex, toHex } from "./codec.mjs";
import { CHUNK, outerBody } from "./outer.mjs";

const VERSION = 1, FIXED = 92, MAX_NAME = 100;
const DOMAIN = new TextEncoder().encode("vestige.video.wallet.v1");
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));

/** Hash of all of a video's outer codes, in order, without the endorsement they carry. */
export async function videoHash(codes) {
  const each = await Promise.all(codes.map((f) => sha256(outerBody(f))));
  return sha256(concat(DOMAIN, ...each));
}

/** A name in its normal form, or "" for none. Throws on names that aren't valid ENS names. */
export function cleanName(name) {
  if (!name) return "";
  const n = ensNormalize(name);
  if (!n.includes(".") || new TextEncoder().encode(n).length > MAX_NAME) throw new Error("Not a usable ENS name: " + name);
  return n;
}

/** What the wallet shows and signs. */
export async function statement(codes, { name, address, time }) {
  const seconds = codes.reduce((s, f) => s + f.ms, 0) / 1000;
  return [
    "I vouch for this video, signed with Vestige.",
    "",
    `Signer: ${name ? `${name} (${getAddress(address)})` : getAddress(address)}`,
    `Video: ${toHex(codes[0].video)}`,
    `Length: ${seconds.toFixed(1)} s in ${codes.length} segments`,
    `Picture and sound: ${toHex(await videoHash(codes))}`,
    `Signed at: ${new Date(time * 1000).toISOString().replace(".000", "")}`,
    "",
    "This is only a signature. It moves no funds and approves nothing.",
  ].join("\n");
}

const signedBy = (text, signature) => {
  try {
    return verifyMessage(text, signature);
  } catch {
    return null;
  }
};

/** Packs a wallet's signature for embedding. Throws unless the address itself signed (contract wallets can't). */
export async function endorse(codes, { name, address, time, signature }) {
  if (!/^0x[0-9a-f]{130}$/i.test(signature) || signedBy(await statement(codes, { name, address, time }), signature) !== getAddress(address))
    throw new Error("The signature isn't from " + getAddress(address) + ". Smart contract wallets aren't supported yet.");
  const b = new Uint8Array(6);
  new DataView(b.buffer).setUint32(2, time);
  return concat(Uint8Array.of(VERSION), b, fromHex(address), fromHex(signature), new TextEncoder().encode(name));
}

/** The chunks for a video of `total` codes: code i carries chunk i % chunks.length. */
export function split(endorsement, total) {
  const count = Math.ceil(endorsement.length / CHUNK);
  if (count > total) throw new Error("The video is too short to carry a wallet signature");
  return Array.from({ length: count }, (_, i) => endorsement.slice(i * CHUNK, (i + 1) * CHUNK));
}

/** The endorsement in a complete, ordered set of codes: { address, name, time }. Throws with the reason when it isn't valid. */
export async function readEndorsement(codes) {
  const count = codes[0].chunks, parts = [];
  for (const f of codes) {
    const i = f.index % count;
    if (f.chunks !== count || (parts[i] && toHex(parts[i]) !== toHex(f.chunk))) throw new Error("the codes carry different wallet signatures");
    parts[i] = f.chunk;
  }
  if (!count || parts.length !== count || parts.includes(undefined)) throw new Error("the wallet signature is incomplete");
  // Chunks are padded with zeros, which no name contains.
  let b = concat(...parts);
  while (b.length > FIXED && b.at(-1) === 0) b = b.slice(0, -1);
  if (b[0] !== VERSION) throw new Error("unsupported wallet signature");
  const time = new DataView(b.buffer, b.byteOffset).getUint32(3), address = getAddress(toHex(b.slice(7, 27)));
  let name;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(b.slice(FIXED));
    if (cleanName(name) !== name) throw 0;
  } catch {
    throw new Error("the ENS name isn't in its normal form");
  }
  if (signedBy(await statement(codes, { name, address, time }), toHex(b.slice(27, FIXED))) !== address) throw new Error("the wallet didn't sign these codes");
  return { address, name, time };
}
