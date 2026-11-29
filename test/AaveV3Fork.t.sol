// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/AaveV3FlashArb.sol";

interface IUniswapV2Factory {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}

interface IUniswapV2Pair {
    function sync() external;
}

contract AaveV3ForkTest is Test {
    // Base Mainnet deployments; keep fork tests on the target production chain.
    address constant ADDRESSES_PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant UNISWAP_V2_ROUTER = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address constant BASESWAP_V2_ROUTER = 0x327Df1E6de05895d2ab08513aaDD9313Fe505d86;

    function testForkResolvesLiveAavePoolAndPremium() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        IPoolAddressesProvider provider = IPoolAddressesProvider(ADDRESSES_PROVIDER);
        address poolAddress = provider.getPool();

        assertTrue(poolAddress.code.length > 0, "Aave Pool proxy missing");
        uint128 premium = IAaveV3Pool(poolAddress).FLASHLOAN_PREMIUM_TOTAL();
        assertGt(uint256(premium), 0, "unexpected zero premium; verify governance setting");
    }

    function testReceiverUsesProviderPool() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        AaveV3FlashArb receiver = new AaveV3FlashArb(ADDRESSES_PROVIDER, address(this), WETH);
        assertEq(address(receiver.pool()), IPoolAddressesProvider(ADDRESSES_PROVIDER).getPool());
        assertEq(receiver.owner(), address(this));
    }

    function testForkExecutesProfitableFlashLoanTwoSwapsAndRepays() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));

        AaveV3FlashArb receiver = new AaveV3FlashArb(ADDRESSES_PROVIDER, address(this), WETH);
        address sushiRouter = BASESWAP_V2_ROUTER;

        // Locate the real Base WETH/USDC V2 pairs behind the two router contracts.
        address uniFactory = IV2Router(UNISWAP_V2_ROUTER).factory();
        address sushiFactory = IV2Router(sushiRouter).factory();
        address uniPair = IUniswapV2Factory(uniFactory).getPair(WETH, USDC);
        address sushiPair = IUniswapV2Factory(sushiFactory).getPair(WETH, USDC);
        assertTrue(uniPair.code.length > 0, "Uniswap WETH/USDC pair missing");
        assertTrue(sushiPair.code.length > 0, "Sushi WETH/USDC pair missing");

        // Fund Aave's underlying WETH liquidity on this fork so the test amount is borrowable.
        deal(WETH, address(receiver.pool()), 10 ether);

        // Deterministically create a profitable price spread on this fork only:
        // buy USDC at 3,000 USDC/WETH on Uniswap, then buy WETH at 2,500 USDC/WETH on Sushi.
        deal(WETH, uniPair, 1_000 ether);
        deal(USDC, uniPair, 3_000_000e6);
        IUniswapV2Pair(uniPair).sync();

        deal(WETH, sushiPair, 1_000 ether);
        deal(USDC, sushiPair, 2_500_000e6);
        IUniswapV2Pair(sushiPair).sync();

        receiver.setToken(WETH, true);
        receiver.setToken(USDC, true);
        receiver.setRouter(UNISWAP_V2_ROUTER, true);
        receiver.setRouter(sushiRouter, true);

        uint256 loanAmount = 1 ether;
        uint256 minUsdcOut = 2_900e6;
        uint256 minWethOut = 1.10 ether;
        AaveV3FlashArb.RouteLegacy memory route = AaveV3FlashArb.RouteLegacy({
            intermediateToken: USDC,
            buyRouter: UNISWAP_V2_ROUTER,
            sellRouter: sushiRouter,
            minIntermediateOut: minUsdcOut,
            minFinalOut: minWethOut,
            gasReserveInAsset: 0.005 ether,
            minProfit: 0.01 ether,
            deadline: block.timestamp + 60
        });

        // A pre-existing executor balance must remain untouched.
        deal(WETH, address(receiver), 0.25 ether);
        uint256 balanceBefore = IERC20(WETH).balanceOf(address(receiver));
        uint256 ownerBefore = IERC20(WETH).balanceOf(address(this));
        receiver.start(WETH, loanAmount, route);
        uint256 balanceAfter = IERC20(WETH).balanceOf(address(receiver));
        uint256 ownerAfter = IERC20(WETH).balanceOf(address(this));

        assertEq(balanceAfter, balanceBefore, "pre-existing executor balance was changed");
        assertGe(ownerAfter - ownerBefore, route.gasReserveInAsset + route.minProfit, "earned surplus was not transferred to owner");
        assertEq(IERC20(WETH).allowance(address(receiver), address(receiver.pool())), 0, "unexpected leftover pool allowance");
    }

    function testForkRejectsLosingFlashLoanRoundTrip() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        AaveV3FlashArb receiver = new AaveV3FlashArb(ADDRESSES_PROVIDER, address(this), WETH);
        receiver.setToken(WETH, true);
        receiver.setToken(USDC, true);
        receiver.setRouter(UNISWAP_V2_ROUTER, true);

        AaveV3FlashArb.RouteLegacy memory route = AaveV3FlashArb.RouteLegacy({
            intermediateToken: USDC,
            buyRouter: UNISWAP_V2_ROUTER,
            sellRouter: UNISWAP_V2_ROUTER,
            minIntermediateOut: 1,
            minFinalOut: 1,
            gasReserveInAsset: 1,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        // A round trip through the same AMM pays trading fees twice and must revert.
        vm.expectRevert(bytes("NOT_PROFITABLE"));
        receiver.start(WETH, 0.01 ether, route);
    }


    function testForkLiveReservesRejectSameVenueLossMakingRoundTrip() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        AaveV3FlashArb receiver = new AaveV3FlashArb(ADDRESSES_PROVIDER, address(this), WETH);

        address pair = IUniswapV2Factory(IV2Router(UNISWAP_V2_ROUTER).factory()).getPair(WETH, USDC);
        assertTrue(pair.code.length > 0, "live WETH/USDC pair missing");
        uint256 loanAmount = 0.000001 ether;
        uint256 poolLiquidity = IERC20(WETH).balanceOf(address(receiver.pool()));
        assertGe(poolLiquidity, loanAmount, "Aave WETH liquidity too low for live-state test");

        receiver.setToken(WETH, true);
        receiver.setToken(USDC, true);
        receiver.setRouter(UNISWAP_V2_ROUTER, true);

        // Do not alter pair reserves or balances: use the current Base fork state.
        // Same-pool round trip pays swap fees and must not pass the profit gate.
        AaveV3FlashArb.RouteLegacy memory route = AaveV3FlashArb.RouteLegacy({
            intermediateToken: USDC,
            buyRouter: UNISWAP_V2_ROUTER,
            sellRouter: UNISWAP_V2_ROUTER,
            minIntermediateOut: 1,
            minFinalOut: 1,
            gasReserveInAsset: 1,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        vm.expectRevert(bytes("NOT_PROFITABLE"));
        receiver.start(WETH, loanAmount, route);
    }

    function testCanAssignOwnershipToConfiguredOwnerAddress() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        address smartAccount = address(0xCAFE);
        AaveV3FlashArb receiver = new AaveV3FlashArb(ADDRESSES_PROVIDER, smartAccount, WETH);
        assertEq(receiver.owner(), smartAccount);
        vm.prank(smartAccount);
        receiver.setToken(WETH, true);
        assertTrue(receiver.approvedToken(WETH));
        vm.expectRevert(bytes("NOT_OWNER"));
        receiver.setToken(USDC, true);
    }

    function testOnlyOwnerCanConfigure() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        AaveV3FlashArb receiver = new AaveV3FlashArb(ADDRESSES_PROVIDER, address(this), WETH);
        vm.prank(address(0xBEEF));
        vm.expectRevert(bytes("NOT_OWNER"));
        receiver.setToken(address(0x1234), true);
    }
}