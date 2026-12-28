// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";

/**
 * @title VestigeV3
 * @notice Verifies that two keys co-signed a recent block hash and the same 32-byte payload. Either key may be a
 * P-256 key, a passkey, a blockchain wallet (secp256k1) or a smart contract wallet (ERC-1271).
 *
 * Differences from VestigeV2, which stays deployed and unchanged:
 *
 * 1. Wallet kinds. `Secp256k1` and `ERC1271` parties are identified by an address, held in the key as
 *    `x = address, y = 0`. Any mix of kinds is accepted.
 * 2. Typed data for wallets. Wallet parties sign EIP-712 data (`Statement` or `Cosign`, domain "Vestige" version "3")
 *    that spells out every field, because wallets show it to their owner and generally refuse raw hashes. `P256` and
 *    `WebAuthn` parties sign the same facts encoded as in V2, under new tags.
 *
 * What a `Cosigned` event proves: both parties signed after block `blockNumber` existed (its hash is unpredictable),
 * the transaction landed at most `maxAge` blocks later (the signer's own window, inside what it signed), and both
 * signed this exact payload with the signer's identity bound into the cosignature.
 *
 * What it depends on: `P256` and `Secp256k1` prove possession of a key, not that a person was present; WebAuthn
 * signatures must carry the user-verification flag. For `ERC1271` the contract at the address decides what counts as
 * a signature, at the time of the call. It may accept anything, and may later change its mind, so such a party is
 * worth exactly as much as that contract's code. Wallets not deployed yet (ERC-6492) are not supported.
 *
 * An externally owned account that delegates to code (EIP-7702) can be valid as either wallet kind. Its record is the
 * same either way, but whoever submits first picks the kind the event shows.
 *
 * No constructor arguments and no admin: one build deploys to the same CREATE2 address on every chain.
 */
contract VestigeV3 {
    enum SignatureKind {
        P256, // raw ECDSA-P256 over sha256(message), low-s
        WebAuthn, // WebAuthn assertion whose challenge is sha256(message)
        Secp256k1, // ECDSA-secp256k1 over the EIP-712 hash, low-s: any externally owned account
        ERC1271 // smart contract wallet: isValidSignature(EIP-712 hash, signature)
    }

    /// @dev A P-256 point, or `x = address, y = 0` for the wallet kinds (y = 0 is on no P-256 point).
    struct PublicKey {
        bytes32 x;
        bytes32 y;
    }

    /// @dev `signature` is `r ‖ s` (64 bytes) for `P256`, or the flat ABI encoding of a `WebAuthn.WebAuthnAuth`
    /// (`abi.encode(r, s, challengeIndex, typeIndex, authenticatorData, clientDataJSON)`) for `WebAuthn`,
    /// `r ‖ s ‖ v` (65 bytes, v = 27 or 28) for `Secp256k1`, or whatever the wallet expects for `ERC1271`.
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

    bytes32 public constant STATEMENT_TAG = keccak256("vestige.statement.v4");
    bytes32 public constant COSIGN_TAG = keccak256("vestige.cosign.v3");

    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant STATEMENT_TYPEHASH =
        keccak256("Statement(uint256 blockNumber,bytes32 blockHash,uint256 maxAge,bytes32 payload)");
    /// @dev `signerX` and `signerY` are the signer's `PublicKey`.
    bytes32 public constant COSIGN_TYPEHASH = keccak256(
        "Cosign(uint256 blockNumber,bytes32 blockHash,uint256 maxAge,bytes32 payload,bytes32 signerX,bytes32 signerY)"
    );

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
    error MalformedKey();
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
        bytes32 signerHash = _isWallet(statement.signer.kind)
            ? statementTypedHash(n, statement.blockHash, maxAge, statement.payload)
            : digest;
        if (!_verify(statement.signer, signerHash)) revert InvalidSignerSignature();
        bytes32 cosignerHash = _isWallet(cosigner.kind)
            ? cosignTypedHash(n, statement.blockHash, maxAge, statement.payload, statement.signer.key)
            : cosignChallenge(digest, statement.signer.key);
        if (!_verify(cosigner, cosignerHash)) revert InvalidCosignerSignature();

        cosignId = keccak256(abi.encode(digest, statement.signer.key, cosigner.key));
    }

    /// @notice Bytes a `P256` or `WebAuthn` signer signs. Domain-separated by chain and contract; includes the
    /// signer's window and the payload so neither can be changed after signing.
    function statementMessage(uint256 blockNumber, bytes32 blockHash, uint256 maxAge, bytes32 payload)
        public
        view
        returns (bytes memory)
    {
        return abi.encode(STATEMENT_TAG, block.chainid, address(this), blockNumber, blockHash, maxAge, payload);
    }

    /// @notice sha256(statementMessage): the P-256 message hash, or the WebAuthn challenge for a passkey signer. Also
    /// identifies the statement inside `cosignId`, whatever kinds the parties are.
    function statementDigest(uint256 blockNumber, bytes32 blockHash, uint256 maxAge, bytes32 payload)
        public
        view
        returns (bytes32)
    {
        return sha256(statementMessage(blockNumber, blockHash, maxAge, payload));
    }

    /// @notice Bytes a `P256` or `WebAuthn` cosigner signs. Binds the statement digest (and so the payload) and the signer's key rather
    /// than the signer's signature bytes, which are non-deterministic and malleable. The tag differs from the
    /// statement's, so one party's signature can never pass as the other's.
    function cosignMessage(bytes32 digest, PublicKey calldata signer) public pure returns (bytes memory) {
        return abi.encode(COSIGN_TAG, digest, signer);
    }

    /// @notice sha256(cosignMessage): the P-256 message hash, or the WebAuthn challenge for a passkey cosigner.
    function cosignChallenge(bytes32 digest, PublicKey calldata signer) public pure returns (bytes32) {
        return sha256(cosignMessage(digest, signer));
    }

    /// @notice EIP-712 domain separator: name "Vestige", version "3", this chain and this contract.
    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Vestige"), keccak256("3"), block.chainid, address(this))
        );
    }

    /// @notice EIP-712 hash a `Secp256k1` or `ERC1271` signer signs.
    function statementTypedHash(uint256 blockNumber, bytes32 blockHash, uint256 maxAge, bytes32 payload)
        public
        view
        returns (bytes32)
    {
        return MessageHashUtils.toTypedDataHash(
            domainSeparator(), keccak256(abi.encode(STATEMENT_TYPEHASH, blockNumber, blockHash, maxAge, payload))
        );
    }

    /// @notice EIP-712 hash a `Secp256k1` or `ERC1271` cosigner signs. Carries the statement's fields rather than its
    /// digest so a wallet can show them; the type differs from the statement's, so roles cannot be swapped.
    function cosignTypedHash(
        uint256 blockNumber,
        bytes32 blockHash,
        uint256 maxAge,
        bytes32 payload,
        PublicKey calldata signer
    ) public view returns (bytes32) {
        return MessageHashUtils.toTypedDataHash(
            domainSeparator(),
            keccak256(abi.encode(COSIGN_TYPEHASH, blockNumber, blockHash, maxAge, payload, signer.x, signer.y))
        );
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

    function _isWallet(SignatureKind kind) private pure returns (bool) {
        return kind == SignatureKind.Secp256k1 || kind == SignatureKind.ERC1271;
    }

    /// @dev The address in a wallet key. One address has one encoding, so it cannot pass as two different keys.
    function _wallet(PublicKey calldata key) private pure returns (address) {
        uint256 x = uint256(key.x);
        if (x == 0 || x > type(uint160).max || key.y != 0) revert MalformedKey();
        return address(uint160(x));
    }

    function _verify(Signature calldata sig, bytes32 hash) private view returns (bool) {
        bytes calldata signature = sig.signature;
        if (sig.kind == SignatureKind.P256) {
            if (signature.length != 64) revert MalformedSignature();
            return P256.verify(hash, bytes32(signature[:32]), bytes32(signature[32:]), sig.key.x, sig.key.y);
        }
        if (sig.kind == SignatureKind.Secp256k1) {
            address wallet = _wallet(sig.key);
            if (signature.length != 65) revert MalformedSignature();
            (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(hash, signature);
            return err == ECDSA.RecoverError.NoError && recovered == wallet;
        }
        if (sig.kind == SignatureKind.ERC1271) {
            return SignatureChecker.isValidERC1271SignatureNowCalldata(_wallet(sig.key), hash, signature);
        }
        (bool ok, WebAuthn.WebAuthnAuth calldata auth) = WebAuthn.tryDecodeAuth(signature);
        if (!ok) revert MalformedSignature();
        return WebAuthn.verify(abi.encodePacked(hash), auth, sig.key.x, sig.key.y, REQUIRE_USER_VERIFICATION);
    }
}
