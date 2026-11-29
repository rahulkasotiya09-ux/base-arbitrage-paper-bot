// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/AaveV3FlashArbV4.sol";

interface IV4TestFactory {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}
interface IV4TestPair {
    function sync() external;
}

contract AaveV3FlashArbV4ForkTest is Test {
    address constant PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant UNIV2 = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address constant BASESWAP = 0x327Df1E6de05895d2ab08513aaDD9313Fe505d86;
    address constant UNIV3 = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address constant UNIV3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant AERO = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address constant AERO_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;
    address constant SLIPSTREAM = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address constant SLIPSTREAM_FACTORY = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;
    address constant V4_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;

    function _newExecutor() internal returns (AaveV3FlashArbV4) {
        return new AaveV3FlashArbV4(PROVIDER, address(this), WETH, V4_MANAGER);
    }

    function testForkRegistersAllConfiguredVenueTypes() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        AaveV3FlashArbV4 receiver = _newExecutor();

        receiver.setRouter(UNIV2, true);
        receiver.setRouter(BASESWAP, true);
        receiver.setV3Router(UNIV3, UNIV3_FACTORY, true);
        receiver.setAerodromeRouter(AERO, AERO_FACTORY, true);
        receiver.setSlipstreamRouter(SLIPSTREAM, SLIPSTREAM_FACTORY, true);

        assertTrue(receiver.approvedRouter(UNIV2));
        assertTrue(receiver.approvedRouter(BASESWAP));
        assertTrue(receiver.approvedRouter(UNIV3));
        assertTrue(receiver.approvedRouter(AERO));
        assertTrue(receiver.approvedRouter(SLIPSTREAM));
        assertTrue(receiver.approvedRouter(V4_MANAGER));
        assertEq(receiver.routerFactory(UNIV3), UNIV3_FACTORY);
        assertEq(receiver.routerFactory(AERO), AERO_FACTORY);
        assertEq(receiver.routerFactory(SLIPSTREAM), SLIPSTREAM_FACTORY);
        // Uniswap V4 is a singleton PoolManager, so it intentionally has no factory mapping.
        assertEq(receiver.routerFactory(V4_MANAGER), address(0));
        assertEq(receiver.routerType(V4_MANAGER), 3);
    }

    function testForkPaysOwnerAndPreservesPreexistingExecutorBalance() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        AaveV3FlashArbV4 receiver = _newExecutor();
        address uniFactory = IV2Router(UNIV2).factory();
        address baseFactory = IV2Router(BASESWAP).factory();
        address uniPair = IV4TestFactory(uniFactory).getPair(WETH, USDC);
        address basePair = IV4TestFactory(baseFactory).getPair(WETH, USDC);
        assertTrue(uniPair.code.length > 0, "Uniswap WETH/USDC pair missing");
        assertTrue(basePair.code.length > 0, "BaseSwap WETH/USDC pair missing");

        deal(WETH, address(receiver.pool()), 10 ether);
        deal(WETH, uniPair, 1_000 ether);
        deal(USDC, uniPair, 3_000_000e6);
        IV4TestPair(uniPair).sync();
        deal(WETH, basePair, 1_000 ether);
        deal(USDC, basePair, 2_500_000e6);
        IV4TestPair(basePair).sync();

        receiver.setToken(WETH, true);
        receiver.setToken(USDC, true);
        receiver.setRouter(UNIV2, true);
        receiver.setRouter(BASESWAP, true);

        AaveV3FlashArbV4.RouteLegacy memory route = AaveV3FlashArbV4.RouteLegacy({
            intermediateToken: USDC,
            buyRouter: UNIV2,
            sellRouter: BASESWAP,
            minIntermediateOut: 2_900e6,
            minFinalOut: 1.10 ether,
            gasReserveInAsset: 0.005 ether,
            minProfit: 0.01 ether,
            deadline: block.timestamp + 60
        });
        deal(WETH, address(receiver), 0.25 ether);
        uint256 executorBefore = IERC20(WETH).balanceOf(address(receiver));
        uint256 ownerBefore = IERC20(WETH).balanceOf(address(this));

        receiver.start(WETH, 1 ether, route);

        assertEq(IERC20(WETH).balanceOf(address(receiver)), executorBefore, "pre-existing executor balance changed");
        assertGe(IERC20(WETH).balanceOf(address(this)) - ownerBefore, 0.015 ether, "cycle profit was not paid to owner");
        assertEq(IERC20(WETH).allowance(address(receiver), address(receiver.pool())), 0, "Aave allowance not cleared");
    }
}
