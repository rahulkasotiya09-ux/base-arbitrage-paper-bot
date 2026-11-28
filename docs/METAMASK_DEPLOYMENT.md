# MetaMask deployment (Base)

This procedure does not use or request a wallet private key. The wallet signs the deployment and configuration transactions directly.

## Important status

`AaveV3FlashArbV4` is explicitly marked experimental in its source. The current 11 fork tests do not cover the V4 execution path. Do not enable live trading or fund the executor until V4-specific tests, independent review, deployment verification, and a controlled end-to-end test have passed.

## Prepare

1. Open GitHub Actions → **Prepare Base executor for MetaMask deployment** → **Run workflow** on `main`.
2. Wait for the job to pass. Download the `base-executor-meta-deploy-artifact` artifact and retain it for inspection.
3. Open Remix in MetaMask's in-app browser: https://remix.ethereum.org
4. Create a Solidity file and import the self-contained executor source from:
   https://raw.githubusercontent.com/rahulkasotiya09-ux/base-arbitrage-paper-bot/main/src/AaveV3FlashArbV4.sol
   Use the imported source in Remix; compile with Solidity 0.8.24 or a compatible 0.8.x compiler.
5. In Deploy & Run, select **Injected Provider - MetaMask** and verify the network is **Base Mainnet (chain ID 8453)** and the connected account is the intended owner:
   `0x88073Ad37F9e1cb6E09048c57fAe4A70383D9aBb`.
6. Select `AaveV3FlashArbV4` and deploy with constructor arguments, in order:
   - Aave V3 addresses provider: `0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D`
   - Owner: `0x88073Ad37F9e1cb6E09048c57fAe4A70383D9aBb`
   - WETH: `0x4200000000000000000000000000000000000006`
   - Uniswap V4 PoolManager: `0x498581fF718922c3f8e6A244956aF099B2652b2b`
7. Review the deployment transaction's network, contract creation, and gas in MetaMask before signing. Never share your recovery phrase or private key.

## Configure after deployment

The constructor registers the V4 PoolManager. The new `configureBatch(tokens, routers)` owner function configures all initial tokens and supported non-V4 routers atomically in **one** transaction. Its router tuple format is `(address router, address factory, uint8 kind)`, where kind is 1=V2, 2=V3, 4=Aerodrome, and 5=Slipstream. V4 kind 3 is already registered by the constructor and must not be passed.

Use this exact initial Base configuration in Remix (the router argument is an array of five tuples):

- Tokens: WETH `0x4200000000000000000000000000000000000006`; USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`; cbETH `0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22`; weETH `0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A`; wstETH `0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452`; GHO `0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee`; AERO `0x940181a94A35A4569E4529A3CDfB74e38FD98631`; cbBTC `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf`.
- Router tuples:
  - Uniswap V2: router `0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24`, factory `0x...` (use the router's on-chain `factory()` result), kind `1`.
  - BaseSwap V2: router `0x327Df1E6de05895d2ab08513aaDD9313Fe505d86`, factory `0x...` (use the router's on-chain `factory()` result), kind `1`.
  - Uniswap V3: router `0x2626664c2603336E57B271c5C0b26F421741e481`, factory `0x33128a8fC17869897dcE68Ed026d694621f6FDfD`, kind `2`.
  - Aerodrome: router `0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43`, factory `0x420DD381b31aEf6683db6B902084cB0FFECe40Da`, kind `4`.
  - Slipstream: router `0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5`, factory `0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A`, kind `5`.

For the two V2 factory values, read `factory()` from each router in Remix before submitting; do not guess them. The batch is atomic: if any address or router/factory validation fails, the entire configuration reverts. The contract caps a batch at 32 tokens and 16 routers.

After configuration, verify every allowlist entry, the router type/factory values, owner, Aave pool, and deployed runtime code on BaseScan. Batch configuration reduces the many separate setup transactions to one; it does not make the executor audited or ready for live trading.

## Production remains guarded

Do not change `LIVE_TRADING=false`, the production executor address, or the executor code hash until the deployed bytecode and all configuration have been independently verified and the missing V4 execution tests have passed. Deployment alone does not make the bot live.
