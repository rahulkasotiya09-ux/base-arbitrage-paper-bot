// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/AaveV3FlashArbV4.sol";

contract AaveV3FlashArbV4ConfigTest is Test {
    address constant PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant CBETH = 0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22;
    address constant UNI_V2 = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address constant BASESWAP = 0x327Df1E6de05895d2ab08513aaDD9313Fe505d86;
    address constant UNI_V3 = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address constant UNI_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant AERO = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address constant AERO_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;
    address constant SLIP = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address constant SLIP_FACTORY = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;
    address constant POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;

    function testBatchConfiguresBaseTokensAndAllSupportedRouterKinds() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        AaveV3FlashArbV4 receiver = new AaveV3FlashArbV4(PROVIDER, address(this), WETH, POOL_MANAGER);
        address[] memory tokens = new address[](3);
        tokens[0] = WETH; tokens[1] = USDC; tokens[2] = CBETH;
        AaveV3FlashArbV4.RouterConfig[] memory routers = new AaveV3FlashArbV4.RouterConfig[](5);
        routers[0] = AaveV3FlashArbV4.RouterConfig(UNI_V2, IV2Router(UNI_V2).factory(), 1);
        routers[1] = AaveV3FlashArbV4.RouterConfig(BASESWAP, IV2Router(BASESWAP).factory(), 1);
        routers[2] = AaveV3FlashArbV4.RouterConfig(UNI_V3, UNI_V3_FACTORY, 2);
        routers[3] = AaveV3FlashArbV4.RouterConfig(AERO, AERO_FACTORY, 4);
        routers[4] = AaveV3FlashArbV4.RouterConfig(SLIP, SLIP_FACTORY, 5);
        receiver.configureBatch(tokens, routers);
        for (uint256 i; i < tokens.length; ++i) assertTrue(receiver.approvedToken(tokens[i]));
        assertEq(receiver.routerType(UNI_V2), 1);
        assertEq(receiver.routerType(BASESWAP), 1);
        assertEq(receiver.routerType(UNI_V3), 2);
        assertEq(receiver.routerType(POOL_MANAGER), 3);
        assertEq(receiver.routerType(AERO), 4);
        assertEq(receiver.routerType(SLIP), 5);
        assertEq(receiver.routerFactory(UNI_V3), UNI_V3_FACTORY);
        assertEq(receiver.routerFactory(AERO), AERO_FACTORY);
        assertEq(receiver.routerFactory(SLIP), SLIP_FACTORY);
    }

    function testBatchConfigRejectsNonOwner() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        AaveV3FlashArbV4 receiver = new AaveV3FlashArbV4(PROVIDER, address(this), WETH, POOL_MANAGER);
        address[] memory tokens = new address[](1); tokens[0] = WETH;
        AaveV3FlashArbV4.RouterConfig[] memory routers = new AaveV3FlashArbV4.RouterConfig[](0);
        vm.prank(address(0xBEEF));
        vm.expectRevert(bytes("NOT_OWNER"));
        receiver.configureBatch(tokens, routers);
    }
}
