const { expect } = require("chai");
const { webcrypto } = require("node:crypto");

describe("Video beacon analysis", () => {
  let C, analyze, pair, xy, session, clip;
  const T0 = 1798314469;
  const bytes = (seed) => Uint8Array.from({ length: 32 }, (_, i) => (seed * 31 + i * 7) & 255);
  const getBlock = async (n) => ({ hash: bytes(n), timestamp: T0 + (n - 1000) - 1 });

  async function sign(i, over = {}, key = pair.privateKey, tag) {
    const f = { chainId: 10143, blockNumber: 1000 + i, maxAge: C.MAX_AGE, session, ms: (T0 + i) * 1000, seq: i + 1, ...over };
    const sig = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, C.statementMessage(f, bytes(f.blockNumber)));
    return { ...f, hashPrefix: bytes(f.blockNumber).slice(0, 8), keyTag: tag ?? (await C.keyTag(xy)), signature: C.lowS(new Uint8Array(sig)) };
  }
  const run = (sightings, extra) => analyze({ sightings, duration: sightings.at(-1).time + 0.1, getBlock, ...extra });
  const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id);
  // Drops [from, to) and closes the gap, as an editor would.
  const cut = (from, to) => clip.filter((s) => s.time < from || s.time >= to).map((s) => (s.time >= to ? { ...s, time: s.time - (to - from) } : s));

  before(async () => {
    C = await import("../examples/video-beacon/codec.mjs");
    ({ analyze } = await import("../examples/video-beacon/analyze.mjs"));
    pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    xy = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey)).slice(1);
    session = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    clip = [];
    // A new code each second, sampled at 10 fps; filming starts 0.9 s into the first one.
    for (let i = 0; i < 12; i++) {
      const text = C.encode(await sign(i));
      for (let k = i ? 0 : 9; k < 10; k++) clip.push({ time: (i * 10 + k - 9) / 10, text });
    }
  });

  it("accepts an untouched clip and recovers the full key", async () => {
    const r = await run(clip);
    expect(failed(r)).to.deep.equal([]);
    expect(r.signer).to.equal(C.toHex(xy));
    expect((await run(clip, { signer: C.toHex(xy) })).ok).to.equal(true);
    expect(failed(await run(clip, { signer: "0x" + "11".repeat(64) }))).to.deep.equal(["expected signer"]);
  });

  it("checks each code against the network it names, and rejects a mix", async () => {
    const asked = new Set(), ask = (n, chainId) => (asked.add(chainId), getBlock(n));
    const on = async (chainOf) => {
      const texts = await Promise.all(Array.from({ length: 12 }, async (_, i) => C.encode(await sign(i, { chainId: chainOf(i) }))));
      return clip.map((s) => ({ ...s, text: texts[C.decode(s.text).seq - 1] }));
    };
    const main = await run(await on(() => 143), { getBlock: ask });
    expect(failed(main)).to.deep.equal([]);
    expect(main.network).to.equal("Monad mainnet");
    expect([...asked]).to.deep.equal([143]);
    expect((await run(clip)).network).to.equal("Monad testnet");
    expect(failed(await run(await on((i) => (i < 6 ? 143 : 10143))))).to.deep.equal(["one network"]);
    expect(failed(await run(await on(() => 1)))).to.include("signatures");
  });

  it("tolerates codes it couldn't read", async () => {
    const r = await run(clip.filter((s) => s.time < 4.1 || s.time >= 5.1));
    expect(r.ok).to.equal(true);
    expect(r.missed).to.have.length(1);
  });

  it("doesn't mistake a code that was read late for an edit", async () => {
    // Code 6 is on show from 5.1 s but only readable from 5.9 s; the last code only at its end.
    const late = clip.filter((s) => !(s.time >= 5.1 && s.time < 5.9) && !(s.time >= 11.1 && s.time < 11.95 && s.time < clip.at(-1).time));
    expect((await run(late)).ok).to.equal(true);
  });

  it("detects cuts, speed changes, freezes and reversal", async () => {
    expect(failed(await run(cut(3.1, 6.1)))).to.deep.equal(["no edits"]);
    expect(failed(await run(clip.map((s) => ({ ...s, time: s.time / 1.2 }))))).to.deep.equal(["no edits"]);
    expect(failed(await run(clip.map((s) => (s.time > 5 ? { ...s, time: s.time + 2 } : s))))).to.deep.equal(["no edits"]);
    const end = clip.at(-1).time;
    expect(failed(await run(clip.map((s) => ({ ...s, time: end - s.time })).reverse()))).to.include("no edits");
  });

  it("rejects altered fields, false block hashes and a second signer", async () => {
    const swap = (text) => [...clip.slice(0, 40), { time: 3.95, text }, ...clip.slice(40)];
    const c = C.decode(clip[35].text);
    expect(failed(await run(swap(C.encode({ ...c, ms: c.ms + 1 }))))).to.include("signatures");
    expect(failed(await run(swap(C.encode({ ...c, hashPrefix: new Uint8Array(8) }))))).to.include("signatures");
    const other = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    expect(failed(await run(swap(C.encode(await sign(4, {}, other.privateKey)))))).to.include("signatures");
    const otherXY = new Uint8Array(await webcrypto.subtle.exportKey("raw", other.publicKey)).slice(1);
    expect(failed(await run(swap(C.encode(await sign(4, {}, other.privateKey, await C.keyTag(otherXY))))))).to.include("one signer");
  });

  it("fails when there are no codes, or they stop partway", async () => {
    expect((await analyze({ sightings: [], duration: 5, getBlock })).ok).to.equal(false);
    expect(failed(await run(clip, { duration: 30 }))).to.deep.equal(["codes throughout"]);
  });
});
