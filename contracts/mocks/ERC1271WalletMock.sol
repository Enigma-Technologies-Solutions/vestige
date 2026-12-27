// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev Test-only smart contract wallet: accepts its owner's signature, or misbehaves on request.
contract ERC1271WalletMock {
    address public owner;
    uint256 public mode; // 0 honest, 1 wrong magic value, 2 reverts, 3 returns nothing

    constructor(address owner_) {
        owner = owner_;
    }

    function setOwner(address owner_) external {
        owner = owner_;
    }

    function setMode(uint256 mode_) external {
        mode = mode_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (mode == 1) return 0xffffffff;
        require(mode != 2, "refused");
        if (mode == 3) {
            assembly {
                return(0, 0)
            }
        }
        return ECDSA.recoverCalldata(hash, signature) == owner ? this.isValidSignature.selector : bytes4(0xffffffff);
    }
}
