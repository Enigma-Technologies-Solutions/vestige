const { expect } = require("chai");

describe("Video file coverage", () => {
  let rateFor, unchecked, tracksOf;
  const steady = (fps, n) => Array.from({ length: n }, (_, i) => i / fps);
  before(async () => {
    ({ rateFor, unchecked } = await import("../examples/video-beacon/coverage.mjs"));
    ({ tracksOf } = await import("../examples/video-beacon/tracks.mjs"));
  });

  it("looks often enough to see every frame", () => {
    for (const [fps, rate] of [[24, 30], [25, 30], [29.97, 30], [30, 30], [50, 60], [59.94, 60], [60, 60], [120, 120], [240, 240]])
      expect(rateFor(steady(fps, fps * 5), 5), fps + " fps").to.equal(rate);
    // Rounded to milliseconds, as WebM stores them.
    expect(rateFor(steady(30, 300).map((t) => Math.round(t * 1000) / 1000), 10)).to.equal(30);
  });

  it("can't be dodged by frames placed between looks", () => {
    // Frames alternate so that looking 30 times a second only ever meets every other one.
    const times = [];
    for (let t = 0, i = 0; t < 5; i++) times.push(t), (t += i % 2 ? 0.0332 : 0.0334);
    const seenAt = (rate) => new Set(Array.from({ length: 5 * rate }, (_, i) => times.findLastIndex((t) => t <= (i + 0.5) / rate))).size;
    expect(seenAt(rateFor(times, 5))).to.equal(times.length);
    // Players stop on the last frame, so it counts even if it is brief.
    expect(rateFor([...steady(30, 150), 4.992], 5)).to.equal(120);
    const brief = steady(30, 150).flatMap((t) => [t, t + 0.0005]);
    expect(rateFor(brief, 5)).to.equal(null);
  });

  it("names whatever else a player could show or play", () => {
    const fine = { tracks: { video: 1, audio: 1 }, unreadable: false, picture: { from: 0, until: 10 }, sound: { from: -0.02, until: 10.1 }, rate: 30 };
    expect(unchecked(fine)).to.deep.equal([]);
    expect(unchecked({ ...fine, tracks: { video: 1, audio: 0 }, sound: null })).to.deep.equal([]);
    for (const [change, reason] of [[{ tracks: { video: 1, audio: 2 } }, /2 sound tracks/], [{ tracks: { video: 2, audio: 1 } }, /2 pictures/],
      [{ unreadable: true }, /can't be read/], [{ sound: { from: -6, until: 10 } }, /before or after/], [{ sound: { from: 0, until: 17 } }, /before or after/], [{ rate: null }, /too brief/]])
      expect(unchecked({ ...fine, ...change })).to.have.length(1).and.match(reason);
  });

  it("counts the tracks of an MP4, also those a browser can't play", async () => {
    const box = (type, ...inside) => {
      const body = Buffer.concat(inside), head = Buffer.alloc(8);
      head.writeUInt32BE(body.length + 8);
      head.write(type, 4, "latin1");
      return Buffer.concat([head, body]);
    };
    const track = (kind) => box("trak", box("mdia", box("hdlr", Buffer.alloc(8), Buffer.from(kind, "latin1"), Buffer.alloc(12))));
    const file = new Blob([box("ftyp", Buffer.from("isom0000")), box("mdat", Buffer.alloc(50)), box("moov", track("vide"), track("soun"), track("soun"), track("sbtl"))]);
    expect(await tracksOf(file)).to.deep.equal({ video: 1, audio: 2, others: 1 });
    expect(await tracksOf(new Blob(["not a video at all"]))).to.equal(null);
  });
});
