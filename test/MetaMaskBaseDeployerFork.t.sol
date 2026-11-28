// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
interface IMetaMaskBaseDeployer {
    function executorAddress() external view returns (address);
}

interface IDeployedArbExecutor {
    function owner() external view returns (address);
    function pool() external view returns (address);
    function poolManager() external view returns (address);
    function approvedToken(address token) external view returns (bool);
    function approvedRouter(address router) external view returns (bool);
    function routerFactory(address router) external view returns (address);
    function routerType(address router) external view returns (uint8);
    function transferOwnership(address newOwner) external;
}

contract MetaMaskBaseDeployerForkTest is Test {
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant CBETH = 0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22;
    address constant WEETH = 0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A;
    address constant WSTETH = 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452;
    address constant GHO = 0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee;
    address constant AERO = 0x940181a94A35A4569E4529A3CDfB74e38FD98631;
    address constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;

    address constant UNISWAP_V2 = 0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24;
    address constant BASESWAP_V2 = 0x327Df1E6de05895d2ab08513aaDD9313Fe505d86;
    address constant UNISWAP_V3 = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address constant UNISWAP_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant AERODROME = 0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43;
    address constant AERODROME_FACTORY = 0x420DD381b31aEf6683db6B902084cB0FFECe40Da;
    address constant SLIPSTREAM = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address constant SLIPSTREAM_FACTORY = 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A;
    address constant V4_POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;

    function _deployHelper() internal returns (address helper) {
        bytes memory creationCode = vm.getCode("script/MetaMaskBaseDeployer.sol:MetaMaskBaseDeployer");
        assembly {
            helper := create(0, add(creationCode, 0x20), mload(creationCode))
        }
        require(helper != address(0), "HELPER_DEPLOYMENT_FAILED");
    }

    function testForkDeploysExecutorAndHandsOwnershipToCallingWallet() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));

        address helper = _deployHelper();
        IDeployedArbExecutor executor = IDeployedArbExecutor(IMetaMaskBaseDeployer(helper).executorAddress());

        assertTrue(address(executor).code.length > 0, "EXECUTOR_NOT_DEPLOYED");
        assertEq(executor.owner(), address(this), "OWNER_HANDOFF_FAILED");
        assertTrue(executor.pool().code.length > 0, "AAVE_POOL_MISSING");
        assertEq(executor.poolManager(), V4_POOL_MANAGER, "WRONG_V4_MANAGER");
        assertTrue(executor.poolManager().code.length > 0, "V4_MANAGER_MISSING");

        address[8] memory tokens = [WETH, USDC, CBETH, WEETH, WSTETH, GHO, AERO, CBBTC];
        for (uint256 i; i < tokens.length; ++i) {
            assertTrue(executor.approvedToken(tokens[i]), "TOKEN_NOT_CONFIGURED");
        }

        assertTrue(executor.approvedRouter(UNISWAP_V2), "UNISWAP_V2_NOT_CONFIGURED");
        assertTrue(executor.approvedRouter(BASESWAP_V2), "BASESWAP_V2_NOT_CONFIGURED");
        assertTrue(executor.approvedRouter(UNISWAP_V3), "UNISWAP_V3_NOT_CONFIGURED");
        assertEq(executor.routerFactory(UNISWAP_V3), UNISWAP_V3_FACTORY, "WRONG_UNISWAP_V3_FACTORY");
        assertTrue(executor.approvedRouter(AERODROME), "AERODROME_NOT_CONFIGURED");
        assertEq(executor.routerFactory(AERODROME), AERODROME_FACTORY, "WRONG_AERODROME_FACTORY");
        assertTrue(executor.approvedRouter(SLIPSTREAM), "SLIPSTREAM_NOT_CONFIGURED");
        assertEq(executor.routerFactory(SLIPSTREAM), SLIPSTREAM_FACTORY, "WRONG_SLIPSTREAM_FACTORY");
        assertTrue(executor.approvedRouter(V4_POOL_MANAGER), "V4_MANAGER_NOT_REGISTERED");
    }

    function testForkDeployedExecutorRejectsNonOwnerConfiguration() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));

        address helper = _deployHelper();
        IDeployedArbExecutor executor = IDeployedArbExecutor(IMetaMaskBaseDeployer(helper).executorAddress());

        vm.prank(address(0xBEEF));
        vm.expectRevert(bytes("NOT_OWNER"));
        executor.transferOwnership(address(0xCAFE));
    }
}
