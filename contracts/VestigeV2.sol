// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";

/**
 * @title VestigeV2
 * @notice Verifies that two P-256 keys co-signed a recent block hash and the same 32-byte payload.
 *
 * Differences from Vestige (v1), which stays deployed and unchanged:
 *
 * 1. Payload. The statement carries a `payload` (any bytes32, zero allowed) inside what both parties sign. An
 *    application commits to what the two keys did together, for example the root of a game transcript, so the
 *    on-chain record proves both keys agreed on it. In v1 anything attached to the transaction was unsigned.
 * 2. Cosigner kinds. The cosigner, like the signer, may be a raw P-256 key (`P256`, e.g. an agent's software key or
 *    an unattended device) or a WebAuthn passkey (`WebAuthn`). v1 accepted only passkey cosigners, so software
 *    keys had to imitate an authenticator, including its user-verification flag.
 * 3. One hashing rule. Each party signs a message; the value verified is sha256(message). A WebCrypto key signs the
 *    message bytes (`sign({name: "ECDSA", hash: "SHA-256"}, key, message)`); a passkey uses sha256(message) as its
 *    WebAuthn challenge.
 *
 * What a `Cosigned` event proves: both keys signed after block `blockNumber` existed (its hash is unpredictable),
 * the transaction landed at most `maxAge` blocks later (the signer's own window, inside what it signed), and both
 * signed this exact payload with each other's keys bound in. A `P256` key proves possession of a key, not that a
 * person was present; WebAuthn signatures must carry the user-verification flag.
 *
 * No constructor arguments and no admin: one build deploys to the same CREATE2 address on every chain.
 */
contract VestigeV2 {
    enum SignatureKind {
        P256, // raw ECDSA-P256 over sha256(message), low-s
        WebAuthn // WebAuthn assertion whose challenge is sha256(message)
    }

    struct PublicKey {
        bytes32 x;
        bytes32 y;
    }

    /// @dev `signature` is `r ‖ s` (64 bytes) for `P256`, or the flat ABI encoding of a `WebAuthn.WebAuthnAuth`
    /// (`abi.encode(r, s, challengeIndex, typeIndex, authenticatorData, clientDataJSON)`) for `WebAuthn`.
    struct Signature {
        PublicKey key;
        SignatureKind kind;
        bytes signature;
    }

    /// @dev `maxAge` is the signer's window: the cosign must land at most `maxAge` blocks after `blockNumber`.
    struct Statement {
        Signature signer;
        uint256 blockNumber;
        bytes32 blockHash;
        uint256 maxAge;
        bytes32 payload;
    }

    bytes32 public constant STATEMENT_TAG = keccak256("vestige.statement.v3");
    bytes32 public constant COSIGN_TAG = keccak256("vestige.cosign.v2");

    /// @notice EIP-2935 system contract serving the last 8191 block hashes.
    address public constant HISTORY_STORAGE = 0x0000F90827F1C53a10cb7A02335B175320002935;
    /// @notice Largest window a statement may declare: the EIP-2935 serve window.
    uint256 public constant MAX_AGE_LIMIT = 8191;
    /// @notice WebAuthn signatures (signer or cosigner) must carry the UV (biometric/PIN) flag.
    bool public constant REQUIRE_USER_VERIFICATION = true;

    /// @notice Cosign ids already recorded. One per (statement including payload, signer key, cosigner key).
    mapping(bytes32 cosignId => bool) public recorded;

    event Cosigned(
        bytes32 indexed cosignId,
        bytes32 indexed signerKey,
        bytes32 indexed cosignerKey,
        bytes32 payload,
        uint256 blockNumber,
        bytes32 blockHash,
        uint256 maxAge,
        uint256 age,
        uint8 kinds // signer kind in the low 4 bits, cosigner kind in the high 4 bits
    );

    error InvalidMaxAge(uint256 maxAge);
    error StaleBlock(uint256 blockNumber);
    error BlockHashUnavailable(uint256 blockNumber);
    error BlockHashMismatch();
    error SelfCosign();
    error MalformedSignature();
    error InvalidSignerSignature();
    error InvalidCosignerSignature();
    error AlreadyRecorded(bytes32 cosignId);

    /// @notice Verifies a co-signature and records it on-chain. Anyone may submit; the signatures authorize.
    function cosign(Statement calldata statement, Signature calldata cosigner)
        external
        returns (bytes32 cosignId, uint256 age)
    {
        (cosignId, age) = verify(statement, cosigner);
        if (recorded[cosignId]) revert AlreadyRecorded(cosignId);
        recorded[cosignId] = true;
        emit Cosigned(
            cosignId,
            keyId(statement.signer.key),
            keyId(cosigner.key),
            statement.payload,
            statement.blockNumber,
            statement.blockHash,
            statement.maxAge,
            age,
            uint8(statement.signer.kind) | (uint8(cosigner.kind) << 4)
        );
    }

    /// @notice Verifies a co-signature without recording it. Reverts with the failing check. `age` is how many
    /// blocks after the anchor this call runs; consumers may enforce a tighter window than the signer's.
    function verify(Statement calldata statement, Signature calldata cosigner)
        public
        view
        returns (bytes32 cosignId, uint256 age)
    {
        uint256 n = statement.blockNumber;
        uint256 maxAge = statement.maxAge;
        if (maxAge == 0 || maxAge > MAX_AGE_LIMIT) revert InvalidMaxAge(maxAge);
        if (n >= block.number || block.number - n > maxAge) revert StaleBlock(n);
        age = block.number - n;
        bytes32 anchorHash = _blockHash(n);
        if (anchorHash == bytes32(0)) revert BlockHashUnavailable(n);
        if (anchorHash != statement.blockHash) revert BlockHashMismatch();
        if (keyId(statement.signer.key) == keyId(cosigner.key)) revert SelfCosign();

        bytes32 digest = statementDigest(n, statement.blockHash, maxAge, statement.payload);
        if (!_verify(statement.signer, digest)) revert InvalidSignerSignature();
        if (!_verify(cosigner, cosignChallenge(digest, statement.signer.key))) revert InvalidCosignerSignature();

        cosignId = keccak256(abi.encode(digest, statement.signer.key, cosigner.key));
    }

    /// @notice Bytes the signer signs. Domain-separated by chain and contract; includes the signer's window and the
    /// payload so neither can be changed after signing.
    function statementMessage(uint256 blockNumber, bytes32 blockHash, uint256 maxAge, bytes32 payload)
        public
        view
        returns (bytes memory)
    {
        return abi.encode(STATEMENT_TAG, block.chainid, address(this), blockNumber, blockHash, maxAge, payload);
    }

    /// @notice sha256(statementMessage): the P-256 message hash, or the WebAuthn challenge for a passkey signer.
    function statementDigest(uint256 blockNumber, bytes32 blockHash, uint256 maxAge, bytes32 payload)
        public
        view
        returns (bytes32)
    {
        return sha256(statementMessage(blockNumber, blockHash, maxAge, payload));
    }

    /// @notice Bytes the cosigner signs. Binds the statement digest (and so the payload) and the signer's key rather
    /// than the signer's signature bytes, which are non-deterministic and malleable. The tag differs from the
    /// statement's, so one party's signature can never pass as the other's.
    function cosignMessage(bytes32 digest, PublicKey calldata signer) public pure returns (bytes memory) {
        return abi.encode(COSIGN_TAG, digest, signer);
    }

    /// @notice sha256(cosignMessage): the P-256 message hash, or the WebAuthn challenge for a passkey cosigner.
    function cosignChallenge(bytes32 digest, PublicKey calldata signer) public pure returns (bytes32) {
        return sha256(cosignMessage(digest, signer));
    }

    function keyId(PublicKey calldata key) public pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }

    /// @dev Hash of past block `n`: `blockhash` within 256 blocks, the EIP-2935 history contract beyond.
    /// Zero when neither can serve it (history contract missing or reverting).
    function _blockHash(uint256 n) private view returns (bytes32) {
        if (block.number - n <= 256) return blockhash(n);
        (bool ok, bytes memory data) = HISTORY_STORAGE.staticcall(abi.encode(n));
        return ok && data.length == 32 ? bytes32(data) : bytes32(0);
    }

    function _verify(Signature calldata sig, bytes32 hash) private view returns (bool) {
        bytes calldata signature = sig.signature;
        if (sig.kind == SignatureKind.P256) {
            if (signature.length != 64) revert MalformedSignature();
            return P256.verify(hash, bytes32(signature[:32]), bytes32(signature[32:]), sig.key.x, sig.key.y);
        }
        (bool ok, WebAuthn.WebAuthnAuth calldata auth) = WebAuthn.tryDecodeAuth(signature);
        if (!ok) revert MalformedSignature();
        return WebAuthn.verify(abi.encodePacked(hash), auth, sig.key.x, sig.key.y, REQUIRE_USER_VERIFICATION);
    }
}
