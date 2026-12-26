const { expect } = require("chai");
const { webcrypto } = require("node:crypto");

describe("Video outer codes", () => {
  let O, C, analyzeOuter, pair, xy, grid, frames;
  const aspect = 9 / 16, video = Uint8Array.from([9, 9, 9, 9, 1, 2, 3, 4]);
  // A textured scene with a bright square moving across it. `seed` changes the scene.
  const scene = (k, seed = 0) => {
    const rgb = new Uint8Array(grid.cols * grid.rows * 3);
    for (let r = 0; r < grid.rows; r++)
      for (let c = 0; c < grid.cols; c++) {
        const lit = r === 7 && c === Math.floor(k / 6) % grid.cols, i = (r * grid.cols + c) * 3;
        for (let ch = 0; ch < 3; ch++) rgb[i + ch] = lit ? 240 : 40 + ((r * 13 + c * 29 + ch * 17 + seed * 57) % 120);
      }
    return O.toCells(rgb);
  };
  const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id);
  const run = (fs, extra) => analyzeOuter({ frames: fs, grid, aspect, placed: true, inner: null, ...extra });

  before(async () => {
    C = await import("../examples/video-beacon/codec.mjs");
    O = await import("../examples/video-beacon/outer.mjs");
    ({ analyzeOuter } = await import("../examples/video-beacon/analyze-outer.mjs"));
    pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    xy = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey)).slice(1);
    grid = { ...O.gridFor(1080, 1920), boxCol: 6, boxRow: 13 };
    frames = [];
    for (let index = 0; index < 5; index++) {
      const cells = Array.from({ length: 30 }, (_, k) => scene(index * 30 + k)), mean = O.summarize(cells, grid);
      const text = await O.signOuter({
        video, index, total: 5, ms: 1000, aspect: 5625, ...grid, innerLink: new Uint8Array(8), innerFirst: 0, innerCount: 0,
        motion: Math.round(mean.motion * 4), print: O.fingerprint(mean, grid),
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
    const edited = frames.map((f) => ({ ...f, cells: { ...f.cells, y: f.cells.y.map((v, i) => (i === 30 ? v + 40 : v)) } }));
    expect(failed(await run(edited))).to.deep.equal(["picture matches"]);
    expect(failed(await run(frames.map((f, k) => (k >= 70 && k < 74 ? { ...f, cells: scene(k, 1) } : f))))).to.deep.equal(["picture matches"]);
  });

  it("rejects missing, reordered and stretched segments", async () => {
    expect(failed(await run(frames.filter((_, k) => k < 60 || k >= 90)))).to.include("complete");
    expect(failed(await run([...frames.slice(30, 60), ...frames.slice(0, 30), ...frames.slice(60)]))).to.include("complete");
    expect(failed(await run(frames.flatMap((f, k) => (k < 30 ? [f, f] : [f]))))).to.include("complete");
  });

  it("counts frames whose code was hidden, and rejects altered codes and framing", async () => {
    expect((await run(frames.map((f, k) => (k % 30 === 12 ? { ...f, text: null } : f)))).ok).to.equal(true);
    expect(failed(await run(frames.map((f, k) => (k > 40 && k < 55 ? { cells: scene(k, 1), text: null } : f))))).to.include("picture matches");
    const raw = C.unbase45(frames[0].text.slice(4));
    raw[40] ^= 16;
    const forged = O.OUTER_PREFIX + C.base45(raw);
    expect(failed(await run(frames.map((f, k) => (k < 30 ? { ...f, text: forged } : f))))).to.include("picture signatures");
    expect(failed(await run(frames, { placed: false }))).to.deep.equal(["framing"]);
  });
});
