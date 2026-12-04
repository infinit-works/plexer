// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./ERC20.sol";

contract AppToken is ERC20 {
    constructor() {}

    function issue(uint256 n) external {
        // decoyMint(n) must never link
        mint(n);
    }
}
