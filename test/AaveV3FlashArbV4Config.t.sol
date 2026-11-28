// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/AaveV3FlashArbV4.sol";

/// @notice Base-fork tests for the current multi-venue executor's deployment
///         configuration. These tests do not claim to validate profitable swaps.
contract AaveV3FlashArbV4ConfigTest is Test {
    address constant PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address constant EXPECTED_POOL = 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant CBETH = 0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22;
    address constant WEETH = 0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A;
    address constant WSTETH = 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452;
    address constant GHO = 0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee;
    address constant AERO = 0x940181a94A35A4569E4529A3CDfB74e38FD98631;
    address constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;

    address constant UNI_V2 = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address constant BASESWAP_V2 = 0x327Df1E6de05895d2ab08513aaDD9313Fe505d86;
    address constant UNI_V3 = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address constant UNI_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant AERO_ROUTER = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address constant AERO_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;
    address constant SLIP_ROUTER = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address constant SLIP_FACTORY = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;
    address constant V4_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;

    function setUp() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
    }

    function _newExecutor() internal returns (AaveV3FlashArbV4) {
        return new AaveV3FlashArbV4(PROVIDER, address(this), WETH, V4_MANAGER);
    }

    function testConstructorResolvesExpectedBaseDependencies() public {
        AaveV3FlashArbV4 executor = _newExecutor();
        assertEq(address(executor.pool()), EXPECTED_POOL, "wrong Aave pool");
        assertEq(address(executor.poolManager()), V4_MANAGER, "wrong V4 manager");
        assertEq(executor.owner(), address(this), "wrong owner");
        assertTrue(executor.approvedRouter(V4_MANAGER), "V4 manager not enabled");
        assertEq(executor.routerType(V4_MANAGER), 3, "wrong V4 router type");
    }

    function testOwnerCanRegisterEveryConfiguredBaseVenueAndToken() public {
        AaveV3FlashArbV4 executor = _newExecutor();

        address[8] memory tokens = [WETH, USDC, CBETH, WEETH, WSTETH, GHO, AERO, CBBTC];
        for (uint256 i; i < tokens.length; ++i) {
            executor.setToken(tokens[i], true);
            assertTrue(executor.approvedToken(tokens[i]), "token registration failed");
        }

        executor.setRouter(UNI_V2, true);
        executor.setRouter(BASESWAP_V2, true);
        executor.setV3Router(UNI_V3, UNI_V3_FACTORY, true);
        executor.setAerodromeRouter(AERO_ROUTER, AERO_FACTORY, true);
        executor.setSlipstreamRouter(SLIP_ROUTER, SLIP_FACTORY, true);

        assertTrue(executor.approvedRouter(UNI_V2), "Uniswap V2 missing");
        assertTrue(executor.approvedRouter(BASESWAP_V2), "BaseSwap V2 missing");
        assertTrue(executor.approvedRouter(UNI_V3), "Uniswap V3 missing");
        assertTrue(executor.approvedRouter(AERO_ROUTER), "Aerodrome missing");
        assertTrue(executor.approvedRouter(SLIP_ROUTER), "Slipstream missing");
        assertEq(executor.routerType(UNI_V2), 1);
        assertEq(executor.routerType(BASESWAP_V2), 1);
        assertEq(executor.routerType(UNI_V3), 2);
        assertEq(executor.routerType(V4_MANAGER), 3);
        assertEq(executor.routerType(AERO_ROUTER), 4);
        assertEq(executor.routerType(SLIP_ROUTER), 5);
        assertEq(executor.routerFactory(UNI_V3), UNI_V3_FACTORY);
        assertEq(executor.routerFactory(AERO_ROUTER), AERO_FACTORY);
        assertEq(executor.routerFactory(SLIP_ROUTER), SLIP_FACTORY);
    }

    function testNonOwnerCannotRegisterVenueOrToken() public {
        AaveV3FlashArbV4 executor = _newExecutor();
        vm.prank(address(0xBEEF));
        vm.expectRevert(bytes("NOT_OWNER"));
        executor.setToken(USDC, true);
    }
}
