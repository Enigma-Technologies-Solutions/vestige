const { expect } = require("chai");
const { ethers } = require("ethers");

describe("Video beacon codec", () => {
  let C, fields;
  before(async () => {
    C = await import("../examples/video-beacon/codec.mjs");
    fields = {
      chainId: 10143, blockNumber: 91594434, maxAge: 750, session: ethers.randomBytes(8), ms: 1798314469123, seq: 12,
      hashPrefix: ethers.randomBytes(8), keyTag: ethers.randomBytes(4), signature: ethers.randomBytes(64),
    };
  });

  it("round-trips every field and stays within QR version 7-M", () => {
    const text = C.encode(fields);
    expect(text.length).to.be.at.most(178);
    expect(C.decode(text)).to.deep.equal(fields);
  });

  it("matches the RFC 9285 base45 vector and rejects damaged codes", () => {
    expect(C.base45(Buffer.from("Hello!!"))).to.equal("%69 VD92EX0");
    expect(() => C.decode("hello")).to.throw("Not a Vestige video code");
    expect(() => C.decode(C.encode(fields).slice(0, -2))).to.throw("Unsupported code");
  });

  it("builds VestigeV2's statementMessage", () => {
    const hash = ethers.randomBytes(32);
    const expected = ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint256", "address", "uint256", "bytes32", "uint256", "bytes32"],
      [ethers.id("vestige.statement.v3"), 10143, C.VESTIGE_V2, fields.blockNumber, hash, 750, C.statementPayload(fields)],
    );
    expect(C.toHex(C.statementMessage(fields, hash))).to.equal(expected);
  });
});
