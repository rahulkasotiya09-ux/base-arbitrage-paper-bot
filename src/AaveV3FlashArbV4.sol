// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal interfaces; no external library dependency required.
interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function allowance(address, address) external view returns (uint256);
}

interface IPoolAddressesProvider {
    function getPool() external view returns (address);
}

interface IAaveV3Pool {
    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;

    function FLASHLOAN_PREMIUM_TOTAL() external view returns (uint128);
}

interface IV2Router {
    function factory() external view returns (address);
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

interface IV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface IV3SwapRouter {
    struct ExactInputSingleParams {
        address tokenIn; address tokenOut; uint24 fee; address recipient;
        uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}
interface IAerodromeFactory {
    function getPool(address tokenA, address tokenB, bool stable) external view returns (address);
}
interface IAerodromeRouter {
    struct Route { address from; address to; bool stable; address factory; }
    function defaultFactory() external view returns (address);
    function swapExactTokensForTokens(
        uint256 amountIn, uint256 amountOutMin, Route[] calldata routes, address to, uint256 deadline
    ) external returns (uint256[] memory amounts);
}
interface ISlipstreamFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}
interface ISlipstreamRouter {
    struct ExactInputSingleParams {
        address tokenIn; address tokenOut; int24 tickSpacing; address recipient;
        uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96;
    }
    function factory() external view returns (address);
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IV4PoolManager {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}
interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

/// Compact revert-code map: E01=wrapped-native-only; E02=post-repayment profit; E03=pool allowance; E04-E08=V4 delta/key/callback/settlement; E09=output delta; E10-E13=V4/token approval validation; E14=callback; E15=V2 factory; E16=unknown router; E17-E18=V4 callback/delta; E19=wrapped-native; E20=router allowlist.
// @notice Two-hop V2/V3/V4/Aerodrome/Slipstream Aave flash-arbitrage receiver.
/// @dev Still experimental: use only on a fork until independently audited.
contract AaveV3FlashArbV4 is IUnlockCallback {
    address public immutable owner;
    address public immutable wrappedNative;
    IAaveV3Pool public immutable pool;
    IV4PoolManager public immutable poolManager;

    mapping(address => bool) public approvedToken;
    mapping(address => bool) public approvedRouter;
    mapping(address => address) public routerFactory;
    mapping(address => uint8) public routerType;

    bool private active;
    bool private callbackSeen;
    address private loanAsset;
    uint256 private loanAmount;
    uint256 private startingBalance;
    bool private v4RouteActive;
    bool private multiRouteActive;
    bool private v4UnlockActive;
    bool private v4CallbackSeen;

    struct RouteLegacy {
        address intermediateToken;
        address buyRouter;
        address sellRouter;
        uint256 minIntermediateOut;
        uint256 minFinalOut;
        uint256 gasReserveInAsset;
        uint256 minProfit;
        uint256 deadline;
    }

    struct Route {
        address intermediateToken;
        address buyRouter;
        address sellRouter;
        uint256 minIntermediateOut;
        uint256 minFinalOut;
        uint24 buyFee;
        uint24 sellFee;
        uint256 gasReserveInAsset;
        uint256 minProfit;
        uint256 deadline;
    }

    struct RouteMulti {
        address intermediateToken;
        address buyRouter;
        address sellRouter;
        uint256 minIntermediateOut;
        uint256 minFinalOut;
        uint24 buyFee;
        uint24 sellFee;
        int24 buyTickSpacing;
        int24 sellTickSpacing;
        bool buyStable;
        bool sellStable;
        uint256 gasReserveInAsset;
        uint256 minProfit;
        uint256 deadline;
    }

    struct SwapRequest {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minOut;
        uint256 deadline;
    }

    struct V4SwapData {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minOut;
        uint24 fee;
        int24 tickSpacing;
    }

    struct RouteV4 {
        address intermediateToken;
        address buyRouter;
        address sellRouter;
        uint256 minIntermediateOut;
        uint256 minFinalOut;
        uint24 buyFee;
        uint24 sellFee;
        int24 buyTickSpacing;
        int24 sellTickSpacing;
        uint256 gasReserveInAsset;
        uint256 minProfit;
        uint256 deadline;
    }

    event TokenApproval(address indexed token, bool approved);
    event RouterApproval(address indexed router, bool approved);
    event ArbitrageCompleted(
        address indexed asset,
        address indexed intermediateToken,
        uint256 principal,
        uint256 premium,
        uint256 grossProfit
    );
    event ProfitTransferred(address indexed asset, address indexed recipient, uint256 amount);

    modifier onlyOwner() {
        require(msg.sender == owner, "E21");
        _;
    }

    modifier whenIdle() {
        require(!active, "ACTIVE"E22"BAD_PROVIDER"E23"ZERO_OWNER"E24"E19"E25"E13"E26"BAD_POOL"E27"BAD_TOKEN"E28"BAD_ROUTER"E29"BAD_FACTORY"E30"BAD_V3_ROUTER"E31"BAD_V3_FACTORY"E32"A1"E31"A2"E33"A3"E34"S1"E31"S2"E35"S3"E36"ASSET_NOT_ALLOWED"E37"MID_NOT_ALLOWED"E38"M1"E39"M2"E40"BAD_DEADLINE"E41"E20"E42"NO_CALLBACK"E43"E02"E44"E03"E45"ASSET_NOT_ALLOWED"E37"MID_NOT_ALLOWED"E38"M1"E39"M2"E40"BAD_DEADLINE"E46"E20"E47"NO_CALLBACK"E43"E02"E44"E03"E48"E01"E49"ASSET_NOT_ALLOWED"E50"MID_NOT_ALLOWED"E51"SAME_TOKEN"E41"E20"E52"ZERO_AMOUNT"E53"ZERO_MIN_OUT"E54"ZERO_GAS_RESERVE"E55"ZERO_MIN_PROFIT"E40"BAD_DEADLINE"E56"E02"E44"E03"E57"NO_CALLBACK"E58"ONLY_POOL"E59"BAD_INITIATOR"E60"E14"E61"LOAN_MISMATCH"E62"TOKEN_REVOKED"E63"ROUTER_REVOKED"E64"ROUTE_EXPIRED"E65"TOKEN_REVOKED"E63"ROUTER_REVOKED"E64"ROUTE_EXPIRED"E66"TOKEN_REVOKED"E63"ROUTER_REVOKED"E64"ROUTE_EXPIRED"E67"BALANCE_BELOW_START"E68"PROFIT_TRANSFER_MISMATCH"E69"NOT_PROFITABLE"E70"BAD_V4_MANAGER"E71"E05"E72"BAD_ROUTER"E73"E15"E74"UNSUPPORTED_V3_FEE"E75"V3_POOL_MISSING"E76"A4"E77"A5"E78"S4"E79"S5"E80"S6"E81"E16"E82"A6"E83"A5"E84"A7"E85"A8"E86"A9"E87"AA"E88"S7"E89"S6"E90"S8"E86"S9"E91"SA"E92"BAD_V4_SWAP"E93"E17"E94"E06"E95"E04"E96"E10"E97"E07"E98"E11"E99""E100"V4_BAD_INPUT_DELTA"E101"E18"E102"V4_MIN_OUT"E103"E08"E104"BAD_ROUTER"E105"E16"E106"E15"E107"BAD_V2_SWAP_RESULT"E108"UNSUPPORTED_V3_FEE"E109"V3_POOL_MISSING"E110"BAD_V3_SWAP_RESULT"E111"BAD_INPUT_DELTA"E112"BAD_OUTPUT_DELTA"E113"E09"E114"BAD_TRANSFER"E115"TRANSFER_FAILED"E116"TOKEN_NO_CODE"E117"E12"E118"APPROVE_FAILED"E119"APPROVAL_MISMATCH"E120"BAD_TOKEN"E121"ZERO_TO"E122"TRANSFER_FAILED");
    }
}
