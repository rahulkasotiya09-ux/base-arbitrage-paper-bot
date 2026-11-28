// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/AaveV3FlashArbV4.sol";

contract V4MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "BALANCE");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "ALLOWANCE");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        require(balanceOf[from] >= amount, "BALANCE");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract V4MockAavePool {
    function FLASHLOAN_PREMIUM_TOTAL() external pure returns (uint128) { return 0; }
    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16)
        external
    {
        require(V4MockToken(asset).transfer(receiver, amount), "LOAN_TRANSFER");
        require(
            AaveV3FlashArbV4(receiver).executeOperation(asset, amount, 0, receiver, params),
            "CALLBACK"
        );
        require(V4MockToken(asset).transferFrom(receiver, address(this), amount), "REPAY");
    }
}

contract V4MockProvider {
    address public immutable pool;
    constructor(address pool_) { pool = pool_; }
    function getPool() external view returns (address) { return pool; }
}

contract V4MockPoolManager {
    mapping(address => uint256) private syncedBalance;

    function unlock(bytes calldata data) external returns (bytes memory) {
        return IUnlockCallback(msg.sender).unlockCallback(data);
    }

    function swap(
        IV4PoolManager.PoolKey memory key,
        IV4PoolManager.SwapParams memory params,
        bytes calldata
    ) external pure returns (int256) {
        uint256 amountIn = uint256(-params.amountSpecified);
        uint256 amountOut = amountIn * 11 / 10;
        int128 d0;
        int128 d1;
        if (params.zeroForOne) {
            d0 = -int128(int256(amountIn));
            d1 = int128(int256(amountOut));
        } else {
            d0 = int128(int256(amountOut));
            d1 = -int128(int256(amountIn));
        }
        key; // Pool key is accepted to mirror the PoolManager interface.
        return (int256(d0) << 128) | int256(uint256(uint128(d1)));
    }

    function sync(address currency) external {
        syncedBalance[currency] = V4MockToken(currency).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        // In this ERC20-only mock, the executor transfers the input after sync.
        // The most recently synced currency is resolved by the test's single active swap.
        return 0;
    }

    function take(address currency, address to, uint256 amount) external {
        require(V4MockToken(currency).transfer(to, amount), "TAKE");
    }
}

contract V4MockPoolManagerSettlement is V4MockPoolManager {
    address private syncedCurrency;
    function sync(address currency) external {
        syncedCurrency = currency;
        syncedBalance[currency] = V4MockToken(currency).balanceOf(address(this));
    }
    function settle() external payable returns (uint256 paid) {
        paid = V4MockToken(syncedCurrency).balanceOf(address(this)) - syncedBalance[syncedCurrency];
    }
}

contract AaveV3FlashArbV4MockIntegrationTest is Test {
    uint24 constant FEE = 500;
    int24 constant TICK_SPACING = 10;

    V4MockToken private asset;
    V4MockToken private intermediate;
    V4MockAavePool private aavePool;
    V4MockProvider private provider;
    V4MockPoolManagerSettlement private manager;
    AaveV3FlashArbV4 private executor;

    function setUp() public {
        asset = new V4MockToken();
        intermediate = new V4MockToken();
        aavePool = new V4MockAavePool();
        provider = new V4MockProvider(address(aavePool));
        manager = new V4MockPoolManagerSettlement();
        executor = new AaveV3FlashArbV4(
            address(provider), address(this), address(asset), address(manager)
        );

        asset.mint(address(aavePool), 100 ether);
        asset.mint(address(manager), 100 ether);
        intermediate.mint(address(manager), 100 ether);
        executor.setToken(address(asset), true);
        executor.setToken(address(intermediate), true);
    }

    function _route(uint256 minFinalOut)
        private view returns (AaveV3FlashArbV4.RouteV4 memory)
    {
        return AaveV3FlashArbV4.RouteV4({
            intermediateToken: address(intermediate),
            buyRouter: address(manager),
            sellRouter: address(manager),
            minIntermediateOut: 1.1 ether,
            minFinalOut: minFinalOut,
            buyFee: FEE,
            sellFee: FEE,
            buyTickSpacing: TICK_SPACING,
            sellTickSpacing: TICK_SPACING,
            gasReserveInAsset: 0.001 ether,
            minProfit: 0.01 ether,
            deadline: block.timestamp + 60
        });
    }

    function testFullV4UnlockSwapSettlementAndAaveRepaymentFlow() public {
        uint256 beforeBalance = asset.balanceOf(address(executor));
        executor.startV4(address(asset), 1 ether, _route(1.21 ether));

        assertGe(
            asset.balanceOf(address(executor)),
            beforeBalance + 0.001 ether + 0.01 ether,
            "profit and gas reserve not retained"
        );
        assertEq(asset.allowance(address(executor), address(aavePool)), 0, "Aave allowance not cleared");
        assertEq(asset.balanceOf(address(aavePool)), 100 ether, "Aave principal not repaid");
    }

    function testV4FlowRevertsWhenSecondLegMinimumOutputIsTooHigh() public {
        vm.expectRevert(bytes("V4_MIN_OUT"));
        executor.startV4(address(asset), 1 ether, _route(1.22 ether));
    }
}
