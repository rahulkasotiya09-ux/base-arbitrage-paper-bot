// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/AaveV3FlashArbV4.sol";

/// @dev Exposes only the internal pure V4 delta validator for isolated tests.
///      This does not pretend to simulate PoolManager execution or liquidity.
contract V4DeltaHarness is AaveV3FlashArbV4 {
    constructor() AaveV3FlashArbV4(
        0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D,
        address(this),
        0x4200000000000000000000000000000000000006,
        0x498581fF718922c3f8e6A244956aF099B2652b2b
    ) {}

    function validateDelta(int256 packed, bool zeroForOne, uint256 amountIn, uint256 minOut)
        external pure returns (uint256)
    {
        return _validateV4SwapDelta(packed, zeroForOne, amountIn, minOut);
    }
}

contract AaveV3FlashArbV4ExecutionGuardsTest is Test {
    address constant PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant V4_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;

    function setUp() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
    }

    function _pack(int128 delta0, int128 delta1) internal pure returns (int256) {
        return (int256(delta0) << 128) | int256(uint256(uint128(delta1)));
    }

    function testV4DeltaAcceptsExactInputAndMinimumOutputZeroForOne() public {
        V4DeltaHarness harness = new V4DeltaHarness();
        assertEq(harness.validateDelta(_pack(-100, 125), true, 100, 120), 125);
    }

    function testV4DeltaAcceptsExactInputAndMinimumOutputOneForZero() public {
        V4DeltaHarness harness = new V4DeltaHarness();
        assertEq(harness.validateDelta(_pack(125, -100), false, 100, 120), 125);
    }

    function testV4DeltaRejectsWrongInputAmount() public {
        V4DeltaHarness harness = new V4DeltaHarness();
        vm.expectRevert(bytes("V4_BAD_INPUT_DELTA"));
        harness.validateDelta(_pack(-99, 125), true, 100, 120);
    }

    function testV4DeltaRejectsNonPositiveOutput() public {
        V4DeltaHarness harness = new V4DeltaHarness();
        vm.expectRevert(bytes("E18"));
        harness.validateDelta(_pack(-100, -125), true, 100, 1);
    }

    function testV4DeltaRejectsOutputBelowMinimum() public {
        V4DeltaHarness harness = new V4DeltaHarness();
        vm.expectRevert(bytes("V4_MIN_OUT"));
        harness.validateDelta(_pack(-100, 119), true, 100, 120);
    }

    function testUnlockCallbackRejectsCallsNotFromPoolManager() public {
        AaveV3FlashArbV4 executor = new AaveV3FlashArbV4(
            PROVIDER, address(this), WETH, V4_MANAGER
        );
        vm.expectRevert(bytes("E10"));
        executor.unlockCallback(bytes(""));
    }
}
