const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, mine, setCode, setStorageAt } = require("@nomicfoundation/hardhat-network-helpers");
const crypto = require("node:crypto");
const { N, generateKey, sign, webauthnAssert } = require("./helpers/p256");

const MAX_AGE = 32;
const P256 = 0;
const WEBAUTHN = 1;
const SECP256K1 = 2;
const ERC1271 = 3;
const KINDS = ["P256", "WebAuthn", "Secp256k1", "ERC1271"];
const isWallet = (kind) => kind >= SECP256K1;
const coder = ethers.AbiCoder.defaultAbiCoder();
const sha256 = (data) => "0x" + crypto.createHash("sha256").update(data).digest("hex");
const ZERO = ethers.ZeroHash;

// Client-side encodings; the first test checks they match the contract's view functions.
async function statementMessage(vestige, blockNumber, blockHash, maxAge, payload) {
  const { chainId } = await ethers.provider.getNetwork();
  return coder.encode(
    ["bytes32", "uint256", "address", "uint256", "bytes32", "uint256", "bytes32"],
    [ethers.id("vestige.statement.v4"), chainId, await vestige.getAddress(), blockNumber, blockHash, maxAge, payload],
  );
}

const cosignMessage = (digest, key) =>
  coder.encode(["bytes32", "bytes32", "bytes32", "bytes32"], [ethers.id("vestige.cosign.v3"), digest, key.x, key.y]);

const encodeAuth = (a) =>
  coder.encode(
    ["bytes32", "bytes32", "uint256", "uint256", "bytes", "string"],
    [a.r, a.s, a.challengeIndex, a.typeIndex, a.authenticatorData, a.clientDataJSON],
  );

const FIELDS = [
  { name: "blockNumber", type: "uint256" },
  { name: "blockHash", type: "bytes32" },
  { name: "maxAge", type: "uint256" },
  { name: "payload", type: "bytes32" },
];
const STATEMENT_TYPES = { Statement: FIELDS };
const COSIGN_TYPES = { Cosign: [...FIELDS, { name: "signerX", type: "bytes32" }, { name: "signerY", type: "bytes32" }] };
const domain = async (vestige) => ({
  name: "Vestige",
  version: "3",
  chainId: (await ethers.provider.getNetwork()).chainId,
  verifyingContract: await vestige.getAddress(),
});

const addressKey = (address) => ({ x: ethers.zeroPadValue(address, 32), y: ZERO });

// A key of each kind, as { pub, ... }. ERC1271 is a mock wallet contract owned by a fresh account.
async function makeKey(kind) {
  if (!isWallet(kind)) return generateKey();
  const wallet = ethers.Wallet.createRandom();
  if (kind === SECP256K1) return { wallet, pub: addressKey(wallet.address) };
  const contract = await (await ethers.getContractFactory("ERC1271WalletMock")).deploy(wallet.address);
  return { wallet, contract, pub: addressKey(await contract.getAddress()) };
}

// One party's signature. Wallets sign typed data; WebCrypto signs the message; a passkey asserts over sha256(message).
async function signAs(kind, key, message, typed, assertOpts) {
  if (isWallet(kind)) return { key: key.pub, kind, signature: await key.wallet.signTypedData(typed.domain, typed.types, typed.value) };
  if (kind === P256) {
    const { r, s } = sign(key.privateKey, ethers.getBytes(message));
    return { key: key.pub, kind, signature: ethers.concat([r, s]) };
  }
  return { key: key.pub, kind, signature: encodeAuth(webauthnAssert(key.privateKey, sha256(ethers.getBytes(message)), assertOpts)) };
}

async function makeCosign(vestige, signerKey, cosignerKey, opts = {}) {
  const signerKind = opts.signerKind ?? P256;
  const cosignerKind = opts.cosignerKind ?? P256;
  const latest = await ethers.provider.getBlock("latest");
  const blockNumber = opts.blockNumber ?? latest.number;
  const blockHash = opts.blockHash ?? (await ethers.provider.getBlock(blockNumber)).hash;
  const maxAge = opts.maxAge ?? MAX_AGE;
  const payload = opts.payload ?? ethers.id("transcript-root");
  const target = opts.target ?? vestige;
  const value = { blockNumber, blockHash, maxAge, payload };

  const message = await statementMessage(target, blockNumber, blockHash, maxAge, payload);
  const digest = sha256(ethers.getBytes(message));
  const signer = await signAs(signerKind, signerKey, message, { domain: await domain(target), types: STATEMENT_TYPES, value }, opts.signerAssert);

  const cosigned = opts.cosignedPayload ?? payload;
  const cosignedDigest = sha256(ethers.getBytes(await statementMessage(vestige, blockNumber, blockHash, maxAge, cosigned)));
  const boundTo = opts.cosignFor ?? signerKey.pub;
  const typed = {
    domain: await domain(opts.cosignTarget ?? vestige),
    types: COSIGN_TYPES,
    value: { ...value, payload: cosigned, signerX: boundTo.x, signerY: boundTo.y },
  };
  const cosigner = await signAs(cosignerKind, cosignerKey, cosignMessage(cosignedDigest, boundTo), typed, opts.assert);
  return { statement: { signer, blockNumber, blockHash, maxAge, payload }, cosigner, digest };
}

const HISTORY_STORAGE = "0x0000F90827F1C53a10cb7A02335B175320002935";
const HISTORY_CODE =
  "0x3373fffffffffffffffffffffffffffffffffffffffe14604657602036036042575f35600143038111604257611fff81430311604257611fff9006545f5260205ff35b5f5ffd5b5f35611fff60014303065500";
async function recordHistory(blockNumber) {
  await setCode(HISTORY_STORAGE, HISTORY_CODE);
  await setStorageAt(HISTORY_STORAGE, blockNumber % 8191, (await ethers.provider.getBlock(blockNumber)).hash);
}

const keyId = (key) => ethers.keccak256(coder.encode(["bytes32", "bytes32"], [key.x, key.y]));

describe("VestigeV3", function () {
  async function deploy() {
    const VestigeV3 = await ethers.getContractFactory("VestigeV3");
    const vestige = await VestigeV3.deploy();
    await mine(2);
    return { VestigeV3, vestige, a: generateKey(), b: generateKey() };
  }

  describe("encoding", function () {
    it("matches client-side statement message, digest and cosign challenge", async function () {
      const { vestige, a } = await loadFixture(deploy);
      const hash = ethers.id("block");
      const payload = ethers.id("payload");
      const message = await statementMessage(vestige, 7, hash, MAX_AGE, payload);
      expect(await vestige.statementMessage(7, hash, MAX_AGE, payload)).to.equal(message);
      const digest = sha256(ethers.getBytes(message));
      expect(await vestige.statementDigest(7, hash, MAX_AGE, payload)).to.equal(digest);
      expect(await vestige.cosignMessage(digest, a.pub)).to.equal(cosignMessage(digest, a.pub));
      expect(await vestige.cosignChallenge(digest, a.pub)).to.equal(sha256(ethers.getBytes(cosignMessage(digest, a.pub))));
    });

    it("matches the EIP-712 hashes a wallet library computes", async function () {
      const { vestige, a } = await loadFixture(deploy);
      const value = { blockNumber: 7, blockHash: ethers.id("block"), maxAge: MAX_AGE, payload: ethers.id("payload") };
      const args = Object.values(value);
      const d = await domain(vestige);
      expect(await vestige.domainSeparator()).to.equal(ethers.TypedDataEncoder.hashDomain(d));
      expect(await vestige.statementTypedHash(...args)).to.equal(ethers.TypedDataEncoder.hash(d, STATEMENT_TYPES, value));
      expect(await vestige.cosignTypedHash(...args, a.pub)).to.equal(
        ethers.TypedDataEncoder.hash(d, COSIGN_TYPES, { ...value, signerX: a.pub.x, signerY: a.pub.y }),
      );
    });
  });

  const pairs = KINDS.flatMap((_, s) => KINDS.map((_, c) => [s, c]));
  for (const [signerKind, cosignerKind] of pairs) {
    describe(`${KINDS[signerKind]} signer, ${KINDS[cosignerKind]} cosigner`, function () {
      it("records the co-signature and emits the payload, window, age and both kinds", async function () {
        const { vestige } = await loadFixture(deploy);
        const [a, b] = [await makeKey(signerKind), await makeKey(cosignerKind)];
        const payload = ethers.id("game-42");
        const { statement, cosigner, digest } = await makeCosign(vestige, a, b, { signerKind, cosignerKind, payload });
        const tx = await vestige.cosign(statement, cosigner);
        const receipt = await tx.wait();
        const age = receipt.blockNumber - statement.blockNumber;
        const cosignId = ethers.keccak256(
          coder.encode(["bytes32", "bytes32", "bytes32", "bytes32", "bytes32"], [digest, a.pub.x, a.pub.y, b.pub.x, b.pub.y]),
        );
        await expect(tx)
          .to.emit(vestige, "Cosigned")
          .withArgs(cosignId, keyId(a.pub), keyId(b.pub), payload, statement.blockNumber, statement.blockHash, MAX_AGE, age, signerKind | (cosignerKind << 4));
        expect(await vestige.recorded(cosignId)).to.equal(true);
        console.log(`      cosign gas: ${receipt.gasUsed} (P256_PRECOMPILE=${process.env.P256_PRECOMPILE ?? "1"})`);
      });

      it("rejects a payload changed after both signed", async function () {
        const { vestige } = await loadFixture(deploy);
        const [a, b] = [await makeKey(signerKind), await makeKey(cosignerKind)];
        const { statement, cosigner } = await makeCosign(vestige, a, b, { signerKind, cosignerKind });
        const forged = { ...statement, payload: ethers.id("other-result") };
        await expect(vestige.cosign(forged, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidSignerSignature");
      });
    });
  }

  describe("payload", function () {
    it("rejects a cosigner who signed a different payload than the signer", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { cosignedPayload: ethers.id("B's version") });
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
    });

    it("records the same keys and block separately for different payloads", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const first = await makeCosign(vestige, a, b, { payload: ethers.id("game-1") });
      const second = await makeCosign(vestige, a, b, { payload: ethers.id("game-2"), blockNumber: first.statement.blockNumber });
      await expect(vestige.cosign(first.statement, first.cosigner)).to.emit(vestige, "Cosigned");
      await expect(vestige.cosign(second.statement, second.cosigner)).to.emit(vestige, "Cosigned");
    });

    it("accepts a zero payload", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { payload: ZERO });
      await expect(vestige.cosign(statement, cosigner)).to.emit(vestige, "Cosigned");
    });
  });

  describe("signatures", function () {
    it("rejects a signer key that is also the cosigner", async function () {
      const { vestige, a } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, a);
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "SelfCosign");
    });

    it("rejects a cosignature bound to a different signer key", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { cosignFor: generateKey().pub });
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
    });

    it("rejects a cosignature submitted under a different cosigner key", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b);
      await expect(vestige.cosign(statement, { ...cosigner, key: generateKey().pub })).to.be.revertedWithCustomError(
        vestige,
        "InvalidCosignerSignature",
      );
    });

    it("rejects the signer's own signature replayed as the cosignature", async function () {
      const { vestige, a } = await loadFixture(deploy);
      const { statement } = await makeCosign(vestige, a, generateKey());
      const c = generateKey();
      // A third key signs the statement message itself (not the cosign message): the tags differ, so it fails.
      const message = await statementMessage(vestige, statement.blockNumber, statement.blockHash, statement.maxAge, statement.payload);
      await expect(vestige.cosign(statement, await signAs(P256, c, message))).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
    });

    it("rejects a high-s signature", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b);
      const r = ethers.dataSlice(cosigner.signature, 0, 32);
      const s = BigInt(ethers.dataSlice(cosigner.signature, 32));
      const high = { ...cosigner, signature: ethers.concat([r, ethers.toBeHex(N - s, 32)]) };
      await expect(vestige.cosign(statement, high)).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
    });

    it("rejects a P256 signature that is not 64 bytes", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b);
      await expect(vestige.cosign(statement, { ...cosigner, signature: "0x1234" })).to.be.revertedWithCustomError(vestige, "MalformedSignature");
    });

    it("rejects a raw signature declared as WebAuthn", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b);
      await expect(vestige.cosign(statement, { ...cosigner, kind: WEBAUTHN })).to.be.revertedWithCustomError(vestige, "MalformedSignature");
    });

    it("requires user verification on a WebAuthn cosigner", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { cosignerKind: WEBAUTHN, assert: { flags: 0x01 } });
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
    });

    it("requires user verification on a WebAuthn signer", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { signerKind: WEBAUTHN, signerAssert: { flags: 0x01 } });
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidSignerSignature");
    });
  });

  for (const kind of [SECP256K1, ERC1271]) {
    describe(`${KINDS[kind]} wallets`, function () {
      async function setup(opts = {}) {
        const { vestige, VestigeV3 } = await loadFixture(deploy);
        const [a, b] = [await makeKey(kind), await makeKey(kind)];
        const target = opts.elsewhere ? await VestigeV3.deploy() : undefined;
        await mine(1);
        const made = await makeCosign(vestige, a, b, {
          signerKind: kind,
          cosignerKind: kind,
          ...(opts.elsewhere === "signer" && { target }),
          ...(opts.elsewhere === "cosigner" && { cosignTarget: target }),
          ...opts,
        });
        return { vestige, a, b, ...made };
      }

      it("rejects another wallet's signature under this address", async function () {
        const { vestige, statement, cosigner } = await setup();
        const other = (await makeKey(kind)).pub;
        await expect(vestige.cosign({ ...statement, signer: { ...statement.signer, key: other } }, cosigner))
          .to.be.revertedWithCustomError(vestige, "InvalidSignerSignature");
        await expect(vestige.cosign(statement, { ...cosigner, key: other }))
          .to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
      });

      it("rejects a cosignature over a different payload or signer", async function () {
        for (const opts of [{ cosignedPayload: ethers.id("other") }, { cosignFor: generateKey().pub }]) {
          const { vestige, statement, cosigner } = await setup(opts);
          await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
        }
      });

      it("rejects signatures made for another deployment", async function () {
        const s = await setup({ elsewhere: "signer" });
        await expect(s.vestige.cosign(s.statement, s.cosigner)).to.be.revertedWithCustomError(s.vestige, "InvalidSignerSignature");
        const c = await setup({ elsewhere: "cosigner" });
        await expect(c.vestige.cosign(c.statement, c.cosigner)).to.be.revertedWithCustomError(c.vestige, "InvalidCosignerSignature");
      });

      it("rejects a statement signature used as the cosignature", async function () {
        const { vestige, b, statement } = await setup();
        const { blockNumber, blockHash, maxAge, payload } = statement;
        const typed = { domain: await domain(vestige), types: STATEMENT_TYPES, value: { blockNumber, blockHash, maxAge, payload } };
        await expect(vestige.cosign(statement, await signAs(kind, b, null, typed)))
          .to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
      });

      it("rejects a window stretched after signing", async function () {
        const { vestige, statement, cosigner } = await setup();
        await expect(vestige.cosign({ ...statement, maxAge: MAX_AGE + 1 }, cosigner))
          .to.be.revertedWithCustomError(vestige, "InvalidSignerSignature");
      });

      it("rejects resubmission and self-cosigning", async function () {
        const { vestige, a, statement, cosigner } = await setup();
        await vestige.cosign(statement, cosigner);
        await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "AlreadyRecorded");
        const self = await makeCosign(vestige, a, a, { signerKind: kind, cosignerKind: kind });
        await expect(vestige.cosign(self.statement, self.cosigner)).to.be.revertedWithCustomError(vestige, "SelfCosign");
      });

      it("rejects keys that are not a plain nonzero address", async function () {
        const { vestige, statement, cosigner } = await setup();
        const { x } = cosigner.key;
        const dirty = ethers.toBeHex(BigInt(x) | (1n << 160n), 32);
        for (const key of [{ x: ZERO, y: ZERO }, { x: dirty, y: ZERO }, { x, y: ethers.toBeHex(1, 32) }])
          await expect(vestige.cosign(statement, { ...cosigner, key })).to.be.revertedWithCustomError(vestige, "MalformedKey");
      });
    });
  }

  describe("Secp256k1 signature format", function () {
    const K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    async function setup() {
      const { vestige, a } = await loadFixture(deploy);
      const b = await makeKey(SECP256K1);
      return { vestige, ...(await makeCosign(vestige, a, b, { cosignerKind: SECP256K1 })) };
    }

    it("rejects a high-s signature", async function () {
      const { vestige, statement, cosigner } = await setup();
      const { r, s, v } = ethers.Signature.from(cosigner.signature);
      const signature = ethers.concat([r, ethers.toBeHex(K1_N - BigInt(s), 32), v === 27 ? "0x1c" : "0x1b"]);
      await expect(vestige.cosign(statement, { ...cosigner, signature })).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
    });

    it("rejects lengths other than 65 bytes, including compact signatures", async function () {
      const { vestige, statement, cosigner } = await setup();
      for (const signature of ["0x", ethers.Signature.from(cosigner.signature).compactSerialized, cosigner.signature + "00"])
        await expect(vestige.cosign(statement, { ...cosigner, signature })).to.be.revertedWithCustomError(vestige, "MalformedSignature");
    });

    it("rejects a signature that recovers to no address", async function () {
      const { vestige, statement, cosigner } = await setup();
      const signature = ethers.dataSlice(cosigner.signature, 0, 64) + "05";
      await expect(vestige.cosign(statement, { ...cosigner, signature })).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
    });

    it("rejects a P-256 key relabelled as a wallet", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b);
      await expect(vestige.cosign(statement, { ...cosigner, kind: SECP256K1 })).to.be.revertedWithCustomError(vestige, "MalformedKey");
    });
  });

  describe("ERC1271 wallet behaviour", function () {
    async function setup() {
      const { vestige, a } = await loadFixture(deploy);
      const b = await makeKey(ERC1271);
      return { vestige, a, b, ...(await makeCosign(vestige, a, b, { cosignerKind: ERC1271 })) };
    }

    it("rejects an address without code", async function () {
      const { vestige, statement, cosigner } = await setup();
      const key = addressKey(ethers.Wallet.createRandom().address);
      await expect(vestige.cosign(statement, { ...cosigner, key })).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
    });

    it("rejects a wallet that reverts or answers with anything but the magic value", async function () {
      const { vestige, b, statement, cosigner } = await setup();
      for (const mode of [1, 2, 3]) {
        await b.contract.setMode(mode);
        await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
      }
    });

    it("follows the wallet's current owner, and keeps what was already recorded", async function () {
      const { vestige, a, b, statement, cosigner } = await setup();
      await mine(1); // verify() runs at head, and the anchor must be behind it
      const [cosignId] = await vestige.verify(statement, cosigner);
      await vestige.cosign(statement, cosigner);
      const later = await makeCosign(vestige, a, b, { cosignerKind: ERC1271, payload: ethers.id("later") });
      await b.contract.setOwner(ethers.Wallet.createRandom().address);
      await expect(vestige.cosign(later.statement, later.cosigner)).to.be.revertedWithCustomError(vestige, "InvalidCosignerSignature");
      expect(await vestige.recorded(cosignId)).to.equal(true);
    });
  });

  describe("replay", function () {
    it("rejects resubmission of the same co-signature", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b);
      await vestige.cosign(statement, cosigner);
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "AlreadyRecorded");
    });

    it("rejects a statement signed for another deployment", async function () {
      const { VestigeV3, vestige, a, b } = await loadFixture(deploy);
      const other = await VestigeV3.deploy();
      await mine(1);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { target: other });
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidSignerSignature");
    });
  });

  describe("window", function () {
    it("enforces a short window the signer declared", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const ok = await makeCosign(vestige, a, b, { maxAge: 3, payload: ethers.id("fast") });
      await expect(vestige.cosign(ok.statement, ok.cosigner)).to.emit(vestige, "Cosigned");
      const late = await makeCosign(vestige, a, b, { maxAge: 3, payload: ethers.id("slow") });
      await mine(3);
      await expect(vestige.cosign(late.statement, late.cosigner)).to.be.revertedWithCustomError(vestige, "StaleBlock");
    });

    it("rejects a window stretched after signing", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { maxAge: 3 });
      await mine(4);
      await expect(vestige.cosign({ ...statement, maxAge: 100 }, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidSignerSignature");
    });

    it("rejects a window outside 1..8191", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      for (const maxAge of [0, 8192]) {
        const { statement, cosigner } = await makeCosign(vestige, a, b, { maxAge });
        await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "InvalidMaxAge");
      }
    });

    it("rejects an anchor that is not yet in the past", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const latest = await ethers.provider.getBlockNumber();
      const { statement, cosigner } = await makeCosign(vestige, a, b, { blockNumber: latest + 1, blockHash: ethers.id("future") });
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "StaleBlock");
    });

    it("rejects a block hash that does not match the chain", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { blockHash: ethers.id("wrong") });
      await expect(vestige.cosign(statement, cosigner)).to.be.revertedWithCustomError(vestige, "BlockHashMismatch");
    });

    it("accepts an anchor older than 256 blocks via the EIP-2935 history contract", async function () {
      const { vestige, a, b } = await loadFixture(deploy);
      const { statement, cosigner } = await makeCosign(vestige, a, b, { maxAge: 400 });
      await recordHistory(statement.blockNumber);
      await mine(300);
      await expect(vestige.cosign(statement, cosigner)).to.emit(vestige, "Cosigned");
    });
  });

  describe("deployment", function () {
    it("takes no constructor arguments and always requires user verification for WebAuthn", async function () {
      const { VestigeV3, vestige } = await loadFixture(deploy);
      expect(VestigeV3.interface.deploy.inputs).to.have.length(0);
      expect(await vestige.REQUIRE_USER_VERIFICATION()).to.equal(true);
    });
  });
});
