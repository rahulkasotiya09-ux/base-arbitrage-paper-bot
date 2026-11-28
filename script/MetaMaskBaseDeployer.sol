// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../src/AaveV3FlashArbV4.sol";

/// @notice One-transaction Base deployment helper for a connected wallet.
/// @dev The wallet calling deploy() becomes executor owner. No private key is needed in a script.
contract MetaMaskBaseDeployer {
    address internal constant AAVE_PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant CBETH = 0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22;
    address internal constant WEETH = 0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A;
    address internal constant WSTETH = 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452;
    address internal constant GHO = 0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee;
    address internal constant AERO = 0x940181a94A35A4569E4529A3CDfB74e38FD98631;
    address internal constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;

    address internal constant UNISWAP_V2 = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address internal constant BASESWAP_V2 = 0x327Df1E6de05895d2ab08513aaDD9313Fe505d86;
    address internal constant UNISWAP_V3 = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address internal constant UNISWAP_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address internal constant AERODROME = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address internal constant AERODROME_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;
    address internal constant SLIPSTREAM = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address internal constant SLIPSTREAM_FACTORY = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;
    address internal constant V4_POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;

    address public immutable executorAddress;

    event ExecutorDeployed(address indexed executor, address indexed owner);

    /// @dev Deploying this helper itself deploys and configures the executor in the same wallet transaction.
    constructor() {
        AaveV3FlashArbV4 executor = new AaveV3FlashArbV4(
            AAVE_PROVIDER, address(this), WETH, V4_POOL_MANAGER
        );

        executor.setToken(WETH, true);
        executor.setToken(USDC, true);
        executor.setToken(CBETH, true);
        executor.setToken(WEETH, true);
        executor.setToken(WSTETH, true);
        executor.setToken(GHO, true);
        executor.setToken(AERO, true);
        executor.setToken(CBBTC, true);

        executor.setRouter(UNISWAP_V2, true);
        executor.setRouter(BASESWAP_V2, true);
        executor.setV3Router(UNISWAP_V3, UNISWAP_V3_FACTORY, true);
        executor.setAerodromeRouter(AERODROME, AERODROME_FACTORY, true);
        executor.setSlipstreamRouter(SLIPSTREAM, SLIPSTREAM_FACTORY, true);

        executor.transferOwnership(msg.sender);
        require(executor.owner() == msg.sender, "OWNER_HANDOFF_FAILED");
        require(address(executor.pool()).code.length > 0, "AAVE_POOL_MISSING");
        require(address(executor.poolManager()).code.length > 0, "V4_MANAGER_MISSING");
        executorAddress = address(executor);
        emit ExecutorDeployed(executorAddress, msg.sender);
    }
}
