const { expect } = require("chai");
const { webcrypto } = require("node:crypto");

describe("Video outer codes", () => {
  let O, C, S, analyzeOuter, pair, xy, grid, frames;
  const aspect = 9 / 16, video = Uint8Array.from([9, 9, 9, 9, 1, 2, 3, 4]);
  // A textured scene with a bright square moving across it. `seed` changes the scene. Thumbnails are 27 x 48.
  const scene = (k, seed = 0) => {
    const w = grid.cols * O.FINE, h = grid.rows * O.FINE, rgb = new Uint8Array(w * h * 3);
    for (let r = 0; r < h; r++)
      for (let c = 0; c < w; c++) {
        const lit = r > 20 && r < 24 && c === Math.floor(k / 6) % w, i = (r * w + c) * 3;
        for (let ch = 0; ch < 3; ch++) rgb[i + ch] = lit ? 240 : 40 + ((r * 13 + c * 29 + ch * 17 + seed * 57) % 120);
      }
    return O.toCells(rgb);
  };
  const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id);
  const run = (fs, extra) => analyzeOuter({ frames: fs, grid, aspect, placed: true, sound: tune(0), inner: null, ...extra });
  // Five seconds of shifting harmonics; another seed is another tune.
  const tune = (seed, gain = 0.2) => Float32Array.from({ length: S.RATE * 5 }, (_, i) => {
    const t = i / S.RATE, note = 220 * 2 ** ((Math.floor(t * 6) * (5 + seed * 3) + seed * 4) % 12 / 12);
    return gain * [1, 2, 3, 5, 7].reduce((sum, h) => sum + Math.sin(2 * Math.PI * note * h * t) / (h + ((Math.floor(t * 6) + h + seed) % 3)), 0) / 2;
  });

  before(async () => {
    C = await import("../examples/video-beacon/codec.mjs");
    O = await import("../examples/video-beacon/outer.mjs");
    S = await import("../examples/video-beacon/sound.mjs");
    ({ analyzeOuter } = await import("../examples/video-beacon/analyze-outer.mjs"));
    pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    xy = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey)).slice(1);
    grid = { ...O.gridFor(1080, 1920), boxCol: 6, boxRow: 13 };
    frames = [];
    for (let index = 0; index < 15; index++) {
      const cells = Array.from({ length: 10 }, (_, k) => scene(index * 10 + k)), mean = O.summarize(cells, grid);
      const text = await O.signOuter({
        video, index, total: 15, ms: 333, aspect: 5625, ...grid, innerLink: new Uint8Array(8), innerFirst: 0, innerCount: 0,
        motion: Math.round(mean.motion * 4), print: O.fingerprint(mean, grid, index),
        sound: O.packSound(S.listen(tune(0), index / 3, 1 / 3)),
      }, pair.privateKey, await C.keyTag(xy));
      cells.forEach((c) => frames.push({ cells: c, text }));
    }
  });

  it("accepts the signed picture and names its signer", async () => {
    const r = await run(frames, { signer: C.toHex(xy) });
    expect(failed(r)).to.deep.equal([]);
    expect(r.signer).to.equal(C.toHex(xy));
    expect(failed(await run(frames, { signer: "0x" + "11".repeat(64) }))).to.deep.equal(["expected signer"]);
  });

  it("rejects the codes on another picture, a local change and a brief insert", async () => {
    expect(failed(await run(frames.map((f, k) => ({ ...f, cells: scene(k, 1) }))))).to.deep.equal(["picture matches"]);
    const edited = frames.map((f) => ({ ...f, cells: { ...f.cells, y: f.cells.y.map((v, i) => (i === 200 ? v + 60 : v)) } }));
    expect(failed(await run(edited))).to.deep.equal(["picture matches"]);
    expect(failed(await run(frames.map((f, k) => (k >= 70 && k < 74 ? { ...f, cells: scene(k, 1) } : f))))).to.deep.equal(["picture matches"]);
  });

  it("accepts quieter or slightly shifted sound, and rejects other sound", async () => {
    expect((await run(frames, { sound: tune(0, 0.05) })).ok).to.equal(true);
    const late = new Float32Array(S.RATE * 5);
    late.set(tune(0).subarray(0, -400), 400); // 0.05 s
    expect((await run(frames, { sound: late })).ok).to.equal(true);
    expect(failed(await run(frames, { sound: tune(1) }))).to.deep.equal(["sound matches"]);
    const replaced = tune(0);
    replaced.set(tune(1).subarray(S.RATE * 2, S.RATE * 3), S.RATE * 2);
    const r = await run(frames, { sound: replaced });
    expect(failed(r)).to.deep.equal(["sound matches"]);
    expect(r.checks.find((c) => !c.ok).detail).to.match(/^differs at (1\.7|2\.0) to 3\.[03] s$/);
    const muted = await run(frames, { sound: null });
    expect([muted.ok, muted.sound]).to.deep.equal([true, "removed"]);
  });

  it("rejects missing, reordered and stretched segments", async () => {
    expect(failed(await run(frames.filter((_, k) => k < 60 || k >= 90)))).to.include("complete");
    expect(failed(await run([...frames.slice(30, 60), ...frames.slice(0, 30), ...frames.slice(60)]))).to.include("complete");
    expect(failed(await run(frames.flatMap((f, k) => (k < 30 ? [f, f] : [f]))))).to.include("complete");
  });

  it("counts frames whose code was hidden, and rejects altered codes and framing", async () => {
    expect((await run(frames.map((f, k) => (k % 10 === 4 ? { ...f, text: null } : f)))).ok).to.equal(true);
    expect(failed(await run(frames.map((f, k) => (k > 40 && k < 55 ? { cells: scene(k, 1), text: null } : f))))).to.include("picture matches");
    const raw = C.unbase45(frames[0].text.slice(4));
    raw[40] ^= 16;
    const forged = O.OUTER_PREFIX + C.base45(raw);
    expect(failed(await run(frames.map((f, k) => (k < 10 ? { ...f, text: forged } : f))))).to.include("picture signatures");
    expect(failed(await run(frames, { placed: false }))).to.deep.equal(["framing"]);
  });

  describe("signed by a wallet", () => {
    const { Wallet } = require("ethers");
    const wallet = Wallet.createRandom(), other = Wallet.createRandom(), time = 1798000000;
    let W, codes, signed;
    const resolveName = async (n) => (n === "me.eth" ? wallet.address : null);
    const carry = (fs, texts) => fs.map((f, k) => ({ ...f, text: texts[Math.floor(k / 10)] }));
    const stamp = async (name, by = wallet) => {
      const who = { name, address: by.address, time };
      const chunks = W.split(await W.endorse(codes, { ...who, signature: await by.signMessage(await W.statement(codes, who)) }), codes.length);
      return codes.map((f) => O.walletOuter(f, chunks[f.index % chunks.length], chunks.length));
    };

    before(async () => {
      W = await import("../examples/video-beacon/wallet.mjs");
      codes = frames.filter((_, k) => k % 10 === 0).map((f) => ({ ...O.decodeOuter(f.text), version: 3 }));
      signed = await stamp("me.eth");
    });

    it("names the wallet and its ENS name, in codes no longer than before", async () => {
      const r = await run(carry(frames, signed), { signer: wallet.address, resolveName });
      expect(failed(r)).to.deep.equal([]);
      expect(r.wallet).to.deep.equal({ address: wallet.address, name: "me.eth", time, confirmed: true });
      expect(signed[0].length).to.equal(frames[0].text.length);
      expect((await run(carry(frames, await stamp("")), { resolveName })).wallet.name).to.equal("");
    });

    it("rejects a name that points elsewhere, and only notes one it can't look up", async () => {
      const claimed = carry(frames, await stamp("me.eth", other));
      expect(failed(await run(claimed, { resolveName }))).to.deep.equal(["ENS name"]);
      expect(failed(await run(claimed, { resolveName, signer: wallet.address }))).to.deep.equal(["ENS name", "expected signer"]);
      const offline = await run(carry(frames, signed), { resolveName: async () => { throw new Error("offline"); } });
      expect([offline.ok, offline.wallet.confirmed, offline.notes[0].id]).to.deep.equal([true, undefined, "ENS name"]);
    });

    it("rejects altered, missing, swapped and mixed codes, and another picture", async () => {
      const alter = (text, at) => {
        const raw = C.unbase45(text.slice(4));
        raw[at] ^= 1;
        return "VP3:" + C.base45(raw);
      };
      const end = C.unbase45(signed[0].slice(4)).length;
      for (const at of [40, 34, end - 30]) // sound, motion, signature
        expect(failed(await run(carry(frames, signed.map((t, i) => (i === 4 ? alter(t, at) : t))), { resolveName }))).to.include("wallet signature");
      expect(failed(await run(carry(frames, signed).slice(0, 140), { resolveName }))).to.include("wallet signature");
      const impostor = await stamp("me.eth", other);
      expect(failed(await run(carry(frames, signed.map((t, i) => (i % 2 ? impostor[i] : t))), { resolveName }))).to.include("wallet signature");
      expect(failed(await run(carry(frames, signed.map((t, i) => (i === 3 ? frames[30].text : t))), { resolveName }))).to.include("one video");
      expect(failed(await run(carry(frames.map((_, k) => ({ cells: scene(k, 1) })), signed), { resolveName }))).to.deep.equal(["picture matches"]);
    });

    it("refuses signatures by someone else, odd names and videos too short to carry one", async () => {
      const who = { name: "", address: wallet.address, time };
      const signature = await other.signMessage(await W.statement(codes, who));
      let error;
      await W.endorse(codes, { ...who, signature }).catch((e) => (error = e));
      expect(error.message).to.match(/isn't from/);
      expect(W.cleanName("Me.ETH")).to.equal("me.eth");
      for (const n of ["me", "a b.eth", "x".repeat(120) + ".eth"]) expect(() => W.cleanName(n)).to.throw();
      expect(() => W.split(new Uint8Array(100), 1)).to.throw("too short");
    });
  });
});
