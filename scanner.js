import "dotenv/config";
import fs from "node:fs";
import { ethers } from "ethers";

// Scanner is advisory only; executor independently re-quotes before any simulation.
const cfg = JSON.parse(fs.readFileSync(new URL("./config.json", import.meta.url), "utf8"));
const configuredRpc = process.env.RPC_URL;
if (!configuredRpc) throw new Error("Set RPC_URL in .env (use a trusted Ethereum RPC endpoint).");
// The public mainnet.base.org endpoint is aggressively rate-limited. When it is
// the workflow default, use PublicNode for general reads and retain the configured
// endpoint as a quote fallback. Explicit user-supplied RPC URLs remain preferred.
// Keep the configured Base RPC as the primary executor/preflight provider.
// Quote traffic has independent fallback providers below; do not route contract
// state reads through a different endpoint than the configured execution RPC.
const rpc = configuredRpc;
const provider = new ethers.JsonRpcProvider(rpc, cfg.chainId, { staticNetwork: true, batchMaxCount: 1 });
const scannerWallet = process.env.WALLET_PRIVATE_KEY ? new ethers.Wallet(process.env.WALLET_PRIVATE_KEY, provider) : null;
const scannerExecutor = process.env.EXECUTOR_ADDRESS && scannerWallet ? new ethers.Contract(
  ethers.getAddress(process.env.EXECUTOR_ADDRESS), [
    "function start(address asset,uint256 amount,(address intermediateToken,address buyRouter,address sellRouter,uint256 minIntermediateOut,uint256 minFinalOut,uint256 gasReserveInAsset,uint256 minProfit,uint256 deadline) route)",
    "function startV3(address asset,uint256 amount,(address intermediateToken,address buyRouter,address sellRouter,uint256 minIntermediateOut,uint256 minFinalOut,uint24 buyFee,uint24 sellFee,uint256 gasReserveInAsset,uint256 minProfit,uint256 deadline) route)",
    "function startV4(address asset,uint256 amount,(address intermediateToken,address buyRouter,address sellRouter,uint256 minIntermediateOut,uint256 minFinalOut,uint24 buyFee,uint24 sellFee,int24 buyTickSpacing,int24 sellTickSpacing,uint256 gasReserveInAsset,uint256 minProfit,uint256 deadline) route)",
    "function startMulti(address asset,uint256 amount,(address intermediateToken,address buyRouter,address sellRouter,uint256 minIntermediateOut,uint256 minFinalOut,uint24 buyFee,uint24 sellFee,int24 buyTickSpacing,int24 sellTickSpacing,bool buyStable,bool sellStable,uint256 gasReserveInAsset,uint256 minProfit,uint256 deadline) route)",
    "function contractVersion() view returns (uint256)",
    "function poolManager() view returns (address)",
    "function routerType(address) view returns (uint8)",
    "function routerFactory(address) view returns (address)",
    "function approvedRouter(address) view returns (bool)",
    "function setToken(address token,bool approved)"
  ], scannerWallet) : null;
// Keep quote traffic off a single public RPC. Optional private/provider endpoints can
// be supplied through RPC_FALLBACK_URLS (comma-separated); public Base endpoints are
// defaults so the scanner improves immediately without requiring another secret.
const fallbackRpcUrls = (process.env.RPC_FALLBACK_URLS ??
  "https://base-rpc.publicnode.com")
  .split(",").map(url => url.trim()).filter(Boolean);
const quoteRpcUrls = [...new Set([rpc, ...fallbackRpcUrls, configuredRpc])];
// A worker limit is not an RPC rate limit. Keep up to 100 scan workers,
// but pace each provider independently. PublicNode gets a conservative default;
// Alchemy gets a separately configurable rate so one provider's quota does not
// unnecessarily throttle the others. All values can be overridden in workflow env.
const DEFAULT_RPC_RATE = Number(process.env.RPC_REQUESTS_PER_SECOND ?? 12);
const ALCHEMY_RPC_RATE = Number(process.env.ALCHEMY_RPC_REQUESTS_PER_SECOND ?? 16);
const PUBLICNODE_RPC_RATE = Number(process.env.PUBLICNODE_RPC_REQUESTS_PER_SECOND ?? 10);
function rpcRateForUrl(url) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch {}
  const configured = /alchemy/.test(host) ? ALCHEMY_RPC_RATE
    : /publicnode/.test(host) ? PUBLICNODE_RPC_RATE
    : /llama|1rpc|blastapi|drpc/.test(host) ? Number(process.env.PUBLIC_RPC_REQUESTS_PER_SECOND ?? 3)
    : DEFAULT_RPC_RATE;
  return Number.isFinite(configured) ? Math.max(1, Math.min(100, configured)) : 8;
}
const QUOTE_RPC_TIMEOUT_MS = Number(process.env.QUOTE_RPC_TIMEOUT_MS ?? 8000);
if (!Number.isInteger(QUOTE_RPC_TIMEOUT_MS) || QUOTE_RPC_TIMEOUT_MS < 1000 || QUOTE_RPC_TIMEOUT_MS > 30000) {
  throw new Error("QUOTE_RPC_TIMEOUT_MS must be an integer between 1000 and 30000");
}
class RateLimitedJsonRpcProvider extends ethers.JsonRpcProvider {
  constructor(url, chainId, options, requestsPerSecond, maxInFlightRequests) {
    // ethers' default FetchRequest timeout is much longer than the scanner's
    // quote timeout. A Promise.race alone leaves the underlying HTTP request
    // alive and can keep Node running for minutes after the scan has finished.
    const connection = new ethers.FetchRequest(url);
    connection.timeout = QUOTE_RPC_TIMEOUT_MS;
    super(connection, chainId, options);
    this.requestsPerSecond = requestsPerSecond;
    this.maxInFlightRequests = maxInFlightRequests;
    this.activeRequests = 0;
    this.inFlightWaiters = [];
    this.requestIntervalMs = 1000 / requestsPerSecond;
    this.nextRequestAt = 0;
    this.requestQueue = Promise.resolve();
    this.rateLimitWaitMs = 0;
    this.rpcRequestCount = 0;
  }
  async _send(payload) {
    // Pace starts and cap simultaneous requests separately. A start-rate limit
    // alone can still leave dozens of slow dRPC calls in flight at once.
    if (this.activeRequests >= this.maxInFlightRequests) {
      await new Promise(resolve => this.inFlightWaiters.push(resolve));
    }
    this.activeRequests++;
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    const previous = this.requestQueue;
    this.requestQueue = turn;
    await previous;
    const delay = Math.max(0, this.nextRequestAt - Date.now());
    if (delay > 0) {
      this.rateLimitWaitMs += delay;
      await wait(delay);
    }
    this.nextRequestAt = Date.now() + this.requestIntervalMs;
    this.rpcRequestCount++;
    release();

    // A stalled RPC must not pin a scan worker for minutes. Race each endpoint
    // request against a bounded timeout so quote() can immediately try its next
    // healthy provider. The underlying fetch may finish later, but it cannot
    // block this worker or the provider's rate-limit queue.
    let timeout;
    try {
      return await Promise.race([
        super._send(payload),
        new Promise((_, reject) => {
          timeout = setTimeout(() => {
            const error = new Error(`RPC request timed out after ${QUOTE_RPC_TIMEOUT_MS} ms`);
            error.code = "RPC_TIMEOUT";
            reject(error);
          }, QUOTE_RPC_TIMEOUT_MS);
        })
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
      this.activeRequests--;
      this.inFlightWaiters.shift()?.();
    }
  }
}
const quoteProviders = quoteRpcUrls.map(url => {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch {}
  const maxInFlight = /publicnode/.test(host)
    ? Number(process.env.PUBLICNODE_RPC_MAX_IN_FLIGHT ?? 8)
    : /drpc/.test(host)
      ? Number(process.env.DRPC_RPC_MAX_IN_FLIGHT ?? 4)
      : Number(process.env.RPC_MAX_IN_FLIGHT ?? 6);
  return new RateLimitedJsonRpcProvider(url, cfg.chainId,
    { staticNetwork: true, batchMaxCount: 1 }, rpcRateForUrl(url),
    Number.isInteger(maxInFlight) ? Math.max(1, Math.min(32, maxInFlight)) : 6);
});
// Smooth weighted round-robin: give each RPC a share proportional to its own
// configured request rate. This prevents a 12 req/s PublicNode endpoint from
// receiving the same share as an 18 req/s Alchemy/dRPC endpoint.
function buildQuoteProviderSchedule(providers) {
  const weights = providers.map(provider => Math.max(1, provider.requestsPerSecond));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const current = weights.map(() => 0);
  const schedule = [];
  for (let slot = 0; slot < totalWeight; slot++) {
    let selected = 0;
    for (let i = 0; i < weights.length; i++) {
      current[i] += weights[i];
      if (current[i] > current[selected]) selected = i;
    }
    schedule.push(selected);
    current[selected] -= totalWeight;
  }
  return schedule;
}
const quoteProviderSchedule = buildQuoteProviderSchedule(quoteProviders);
const quoteEndpointStats = quoteRpcUrls.map((url, index) => {
  let host = `custom-rpc-${index + 1}`;
  try { host = new URL(url).hostname; } catch {}
  return { endpoint: host, calls: 0, successes: 0, failures: 0, consecutiveTransientFailures: 0,
    totalLatencyMs: 0, maxLatencyMs: 0, failureKinds: {} };
});
const quoteEndpointCooldownUntil = quoteRpcUrls.map(() => 0);
const quoteEndpointHealthWindows = quoteRpcUrls.map(() => []);
const RPC_ENDPOINT_HEALTH_WINDOW_MS = Number(process.env.RPC_ENDPOINT_HEALTH_WINDOW_MS ?? 30000);
const RPC_ENDPOINT_FAILURE_RATIO = Number(process.env.RPC_ENDPOINT_FAILURE_RATIO ?? 0.08);
const RPC_ENDPOINT_HEALTH_MIN_SAMPLES = Number(process.env.RPC_ENDPOINT_HEALTH_MIN_SAMPLES ?? 20);
function recordQuoteEndpointHealth(index, healthy) {
  const now = Date.now();
  const window = quoteEndpointHealthWindows[index];
  window.push({ at: now, healthy });
  while (window.length && now - window[0].at > RPC_ENDPOINT_HEALTH_WINDOW_MS) window.shift();
  if (window.length < RPC_ENDPOINT_HEALTH_MIN_SAMPLES) return;
  const failures = window.reduce((count, sample) => count + (sample.healthy ? 0 : 1), 0);
  if (failures / window.length >= RPC_ENDPOINT_FAILURE_RATIO) {
    quoteEndpointCooldownUntil[index] = Math.max(
      quoteEndpointCooldownUntil[index], now + Math.max(RPC_ENDPOINT_COOLDOWN_MS, 15000)
    );
    quoteRetryStats.circuitBreaks++;
    quoteEndpointHealthWindows[index].length = 0;
  }
}
const RPC_ENDPOINT_COOLDOWN_MS = Number(process.env.RPC_ENDPOINT_COOLDOWN_MS ?? 8000);
const RPC_VENUE_COOLDOWN_MS = Number(process.env.RPC_VENUE_COOLDOWN_MS ?? 8000);
const quoteRetryStats = { retries: 0, recovered: 0, exhausted: 0, skippedCoolingEndpoints: 0, skippedVenueCoolingEndpoints: 0, circuitBreaks: 0 };
// Isolate venue-specific RPC faults: an endpoint can be healthy for V2 while
// repeatedly failing V3/Slipstream eth_call requests. Keep one endpoint eligible
// per venue whenever possible so discovery coverage is never disabled.
const quoteVenueEndpointTransientFailures = new Map();
const quoteVenueEndpointCooldownUntil = new Map();
const venueEndpointKey = (venueName, endpointIndex) => `${venueName}:${endpointIndex}`;
let quoteProviderCursor = 0;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const V2_ABI = ["function getAmountsOut(uint amountIn,address[] calldata path) view returns (uint[] memory amounts)"];
const V3_QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160,uint32,uint256)"
];
const V4_QUOTER_ABI = [
  "function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)"
];
const V4_STATE_VIEW_ABI = [
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)"
];
const V4_POOL_ID_ABI = ethers.AbiCoder.defaultAbiCoder();
// Cache immutable-per-block V4 pool state so parallel routes do not hammer StateView.
const v4PoolStateCache = new Map();
const v4PreflightStats = { checked: 0, uninitialized: 0, zeroActiveLiquidity: 0, initializedWithLiquidity: 0 };
const quoteFailureSamples = [];
const quoteFailureSampleCounts = new Map();
// Cache Slipstream factory lookups by endpoint, unordered token pair, spacing and block.
// This avoids asking every amount-size quote to rediscover a pool that does not exist.
const slipstreamPoolCache = new Map();
const slipstreamPoolPreflightStats = { checked: 0, found: 0, missing: 0, errors: 0 };
// A deterministic quoter callback failure is tested at several distinct input
// sizes, then cooled for this pool direction and block. This avoids spending the
// remaining amount ladder on a direction that repeatedly returns malformed
// callback data, while leaving the opposite direction and every other venue live.
const slipstreamDirectionFailureCounts = new Map();
const slipstreamDirectionCooldownSkips = { count: 0 };
const AERODROME_ROUTER_ABI = [
  "function getAmountsOut(uint256 amountIn,tuple(address from,address to,bool stable,address factory)[] routes) view returns (uint256[] amounts)"
];
const SLIPSTREAM_QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,int24 tickSpacing,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)"
];
// QuoterV2 and Slipstream quoters use zero as the canonical "no user limit"
// value and apply the pool's directional min/max boundary internally. Supplying
// a hand-computed extreme can hit SPL at edge ticks, so never impose one here.
const SLIPSTREAM_FACTORY_ABI = [
  "function getPool(address tokenA,address tokenB,int24 tickSpacing) view returns (address)"
];
const CL_POOL_STATE_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)",
  "function liquidity() view returns (uint128)"
];
const AAVE_PROVIDER_ABI = [
  "function getPool() view returns (address)",
  "function getPoolDataProvider() view returns (address)"
];
const AAVE_DATA_PROVIDER_ABI = [
  "function getReserveTokensAddresses(address asset) view returns (address aTokenAddress,address stableDebtTokenAddress,address variableDebtTokenAddress)"
];
const AAVE_POOL_ABI = ["function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)"];
const AAVE_RESERVE_ABI = ["function balanceOf(address) view returns (uint256)"];
const AAVE_PROVIDER = cfg.aaveAddressesProvider;
const L1_FEE_ORACLE = "0x420000000000000000000000000000000000000F";
const L1_FEE_IFACE = new ethers.Interface(["function getL1Fee(bytes data) view returns (uint256)"]);
const SCANNER_SLIPPAGE_BPS = BigInt(process.env.SLIPPAGE_BPS ?? "30");
const SCANNER_GAS_BUFFER_BPS = BigInt(process.env.GAS_BUFFER_BPS ?? "20000");
const MAX_QUOTE_AGE_BLOCKS = Number.isInteger(cfg.maxQuoteAgeBlocks) && cfg.maxQuoteAgeBlocks > 0
  ? cfg.maxQuoteAgeBlocks : 5;
const ceilDiv = (n, d) => (n + d - 1n) / d;
let scannerMinimumProfitWeth = 1n;

// The OP Stack GasPriceOracle.getL1Fee expects the unsigned RLP-serialized
// transaction, not just the calldata. Build the exact unsigned transaction
// (nonce, gas limit and fee fields included) so the L1 data fee is neither
// omitted nor understated.
const l1NonceCache = new Map();
async function l1FeeForTx(tx, gasLimit, blockTag, feeData) {
  let pending = l1NonceCache.get(blockTag);
  if (!pending) {
    pending = provider.getTransactionCount(scannerWallet.address, blockTag);
    l1NonceCache.set(blockTag, pending);
    pending.catch(() => l1NonceCache.delete(blockTag));
  }
  const unsigned = ethers.Transaction.from({
    chainId: cfg.chainId, nonce: await pending, to: tx.to, value: tx.value ?? 0n,
    data: tx.data ?? "0x", gasLimit,
    ...(feeData.maxFeePerGas
      ? { type: 2, maxFeePerGas: feeData.maxFeePerGas, maxPriorityFeePerGas: feeData.maxPriorityFeePerGas ?? 0n }
      : { type: 0, gasPrice: feeData.gasPrice })
  }).unsignedSerialized;
  const raw = await provider.call({
    to: L1_FEE_ORACLE, data: L1_FEE_IFACE.encodeFunctionData("getL1Fee", [unsigned])
  }, blockTag);
  return L1_FEE_IFACE.decodeFunctionResult("getL1Fee", raw)[0];
}

async function loadScannerMinimumProfit() {
  if (!cfg.ethUsdFeed || !scannerWallet || !scannerExecutor) throw new Error("Executor credentials/config unavailable for exact fee estimation");
  const feed = new ethers.Contract(cfg.ethUsdFeed, [
    "function decimals() view returns (uint8)", "function description() view returns (string)",
    "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"
  ], provider);
  const [decimals, description, round] = await Promise.all([feed.decimals(), feed.description(), feed.latestRoundData()]);
  const [roundId, answer, , updatedAt, answeredInRound] = round;
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (description.trim().toUpperCase() !== "ETH / USD" || answer <= 0n || updatedAt === 0n ||
      answeredInRound < roundId || now < updatedAt || now - updatedAt > BigInt(cfg.maxEthUsdPriceAgeSeconds ?? 1800))
    throw new Error("ETH/USD feed invalid or stale; refusing scanner profitability estimates");
  const minimumProfitUsdMicros = BigInt(cfg.minProfitUsdMicros ?? (BigInt(cfg.minProfitUsdCents ?? 1) * 10000n));
  if (minimumProfitUsdMicros < 10000n) throw new Error("Minimum net profit must be at least $0.01 USD");
  scannerMinimumProfitWeth = ceilDiv(minimumProfitUsdMicros * 10n ** 18n * 10n ** BigInt(decimals), answer * 1000000n);
}
async function estimateCandidateExecutionFees(c, amountIn, midOut, baseOut, blockTag, feeData) {
  if (!["v2","v3","v4","aerodrome","slipstream"].includes(c.buy.type) ||
      !["v2","v3","v4","aerodrome","slipstream"].includes(c.sell.type))
    throw new Error("Discovery-only route has no matching executor");
  const hasMulti = ["aerodrome","slipstream"].includes(c.buy.type) || ["aerodrome","slipstream"].includes(c.sell.type);
  const hasV4 = c.buy.type === "v4" || c.sell.type === "v4";
  const hasV3 = c.buy.type === "v3" || c.sell.type === "v3";
  const buyFee = Number(c.buyFee?.fee ?? c.buyFee ?? 0);
  const sellFee = Number(c.sellFee?.fee ?? c.sellFee ?? 0);
  const route = {
    intermediateToken: c.midToken.address, buyRouter: c.buy.router, sellRouter: c.sell.router,
    minIntermediateOut: midOut * (10000n-SCANNER_SLIPPAGE_BPS)/10000n,
    minFinalOut: baseOut * (10000n-SCANNER_SLIPPAGE_BPS)/10000n,
    buyFee, sellFee,
    buyTickSpacing: Number(c.buy.type === "slipstream" ? c.buyFee : (c.buyFee?.tickSpacing ?? 0)),
    sellTickSpacing: Number(c.sell.type === "slipstream" ? c.sellFee : (c.sellFee?.tickSpacing ?? 0)),
    buyStable: c.buy.type === "aerodrome" && Boolean(c.buyFee),
    sellStable: c.sell.type === "aerodrome" && Boolean(c.sellFee),
    gasReserveInAsset: 1n, minProfit: scannerMinimumProfitWeth,
    deadline: BigInt(Math.floor(Date.now()/1000)+45)
  };
  const populate = r => hasMulti
    ? scannerExecutor.startMulti.populateTransaction(cfg.tokens.WETH.address, amountIn, r)
    : hasV4
      ? scannerExecutor.startV4.populateTransaction(cfg.tokens.WETH.address, amountIn, r)
      : hasV3
        ? scannerExecutor.startV3.populateTransaction(cfg.tokens.WETH.address, amountIn, r)
        : scannerExecutor.start.populateTransaction(cfg.tokens.WETH.address, amountIn, r);
  const feeFields = feeData.maxFeePerGas
    ? {maxFeePerGas:feeData.maxFeePerGas,maxPriorityFeePerGas:feeData.maxPriorityFeePerGas ?? 0n}
    : {gasPrice:feeData.gasPrice};
  const gasPriceCap = feeData.maxFeePerGas ?? feeData.gasPrice;
  if (!gasPriceCap) throw new Error("Missing gas price");
  let gas=0n,l1Fee=0n,gasLimit=0n,reserve=1n,converged=false;
  for(let i=0;i<12;i++){
    const tx=await populate(route);
    gas=await provider.estimateGas({...tx,from:scannerWallet.address,...feeFields});
    gasLimit=ceilDiv(gas*120n,100n);
    l1Fee=await l1FeeForTx(tx,gasLimit,blockTag,feeData);
    const next=ceilDiv((gasLimit*gasPriceCap+l1Fee)*SCANNER_GAS_BUFFER_BPS,10000n);
    if(next===reserve){converged=true;break;}
    reserve=next; route.gasReserveInAsset=reserve;
  }
  if(!converged) throw new Error("Executor fee reserve did not converge");
  const finalTx=await populate(route);
  const finalGas=await provider.estimateGas({...finalTx,from:scannerWallet.address,...feeFields});
  const finalLimit=ceilDiv(finalGas*120n,100n);
  const finalL1=await l1FeeForTx(finalTx,finalLimit,blockTag,feeData);
  const finalReserve=ceilDiv((finalLimit*gasPriceCap+finalL1)*SCANNER_GAS_BUFFER_BPS,10000n);
  if(finalReserve!==route.gasReserveInAsset) throw new Error("Final calldata fee reserve changed");
  return {gas:finalGas,gasLimit:finalLimit,l2Cost:finalLimit*gasPriceCap,l1Fee:finalL1,reserve:finalReserve,gasPriceCap};
}

// Build venue contracts against each quote endpoint; the primary provider remains
// responsible for the canonical scan block and executor-side verification.
const quoteContracts = quoteProviders.map(quoteProvider => {
  const contracts = new Map();
  for (const venue of cfg.venues) {
    if (venue.type === "v2") contracts.set(venue.name, new ethers.Contract(venue.router, V2_ABI, quoteProvider));
    if (venue.type === "v3") contracts.set(venue.name, new ethers.Contract(venue.quoter, V3_QUOTER_ABI, quoteProvider));
    if (venue.type === "v4") contracts.set(venue.name, new ethers.Contract(venue.quoter, V4_QUOTER_ABI, quoteProvider));
    if (venue.type === "v4") contracts.set(`${venue.name}:stateView`, new ethers.Contract(cfg.v4StateView, V4_STATE_VIEW_ABI, quoteProvider));
    if (venue.type === "aerodrome") contracts.set(venue.name, new ethers.Contract(venue.router, AERODROME_ROUTER_ABI, quoteProvider));
    if (venue.type === "slipstream") {
      contracts.set(venue.name, new ethers.Contract(venue.quoter, SLIPSTREAM_QUOTER_ABI, quoteProvider));
      contracts.set(`${venue.name}:factory`, new ethers.Contract(venue.factory, SLIPSTREAM_FACTORY_ABI, quoteProvider));
    }
  }
  return contracts;
});
const discoveredPath = new URL("./new-token-watchlist.json", import.meta.url);
let discoveredTokens = {};
try {
  const watchlist = JSON.parse(fs.readFileSync(discoveredPath, "utf8"));
  for (const token of (watchlist.tokens ?? []).slice().sort((a, b) => Number(b.liquidityUsd ?? 0) - Number(a.liquidityUsd ?? 0)).slice(0, 225)) {
    if (Number(token.liquidityUsd ?? 0) > 0 &&
        token?.symbol && token?.address && Number.isInteger(token.decimals) &&
        !Object.prototype.hasOwnProperty.call(cfg.tokens, token.symbol)) {
      // Symbols are not unique on-chain. Key discovered assets by symbol + address
      // so unrelated contracts sharing a ticker cannot overwrite one another.
      const tokenAddress = ethers.getAddress(token.address);
      const tokenKey = `${token.symbol}#${tokenAddress.slice(2, 8).toLowerCase()}`;
      discoveredTokens[tokenKey] = {
        symbol: String(token.symbol),
        address: tokenAddress,
        decimals: token.decimals,
        discoveryOnly: false,
        newlyDiscovered: true,
        liquidityUsd: Number(token.liquidityUsd ?? 0)
      };
    }
  }
} catch { /* Discovery may be unavailable; continue with configured tokens. */ }
const allTokens = { ...cfg.tokens, ...discoveredTokens };
// Rotate discovered-token coverage across consecutive GitHub workflow runs.
// Every run still scans all configured core tokens; the full discovered watchlist
// is covered over DISCOVERED_TOKEN_BATCHES runs without dropping any token.
const configuredBatchCount = Number(process.env.DISCOVERED_TOKEN_BATCHES ?? 3);
const DISCOVERED_TOKEN_BATCHES = Number.isInteger(configuredBatchCount)
  ? Math.max(1, Math.min(10, configuredBatchCount)) : 3;
// Rotate by the 10-minute scan slot, not GITHUB_RUN_NUMBER. GitHub increments
// run_number for validation-only push/PR runs too, which previously caused skipped
// or repeated discovery batches. With the 10-minute schedule, three slots cover all
// discovered tokens over 30 minutes. Manual reruns in the same slot are deterministic.
const scanSlot = Math.floor(Date.now() / 600000);
const discoveredBatchIndex = scanSlot % DISCOVERED_TOKEN_BATCHES;
const workflowRunNumber = Number(process.env.GITHUB_RUN_NUMBER ?? 0);
const coreTokenEntries = Object.entries(cfg.tokens);
const discoveredTokenEntries = Object.entries(discoveredTokens)
  .filter((_, index) => index % DISCOVERED_TOKEN_BATCHES === discoveredBatchIndex);
const tokenEntries = [...coreTokenEntries, ...discoveredTokenEntries];
console.log(`Token scan batch ${discoveredBatchIndex + 1}/${DISCOVERED_TOKEN_BATCHES}: ${coreTokenEntries.length} configured + ${discoveredTokenEntries.length}/${Object.keys(discoveredTokens).length} discovered tokens (run #${workflowRunNumber || "local"}).`);
const parse = (n, d) => ethers.parseUnits(String(n), d);

// Test every configured amount size plus the dynamic Aave maximum.
// Arbitrage spreads can appear only within a narrow size range: small sizes may
// be eaten by fixed gas costs, while large sizes suffer price impact. Sampling
// only four points can skip the profitable interval, so preserve all configured
// sizes even when this adds quote work. No profit or execution filter is relaxed.
function adaptiveAmountSamples(amounts) {
  // Evaluate every explicitly configured trade size plus the dynamic Aave
  // maximum. Do not add interpolated midpoints: they multiply every token /
  // venue / fee-tier route task without being part of the user's configured
  // size ladder. No configured size is capped or discarded.
  return [...new Set(amounts.map(String))]
    .filter(value => Number.isFinite(Number(value)) && Number(value) > 0)
    .sort((a, b) => Number(a) - Number(b));
}

const quoteFailureKinds = Object.create(null);
const quoteVenueStats = Object.fromEntries(cfg.venues.map(venue => [venue.name, {
  calls: 0, successes: 0, failures: 0, failureKinds: {}
}]));

async function quote(venue, tokenIn, tokenOut, amountIn, fee, blockTag) {
  if (venue.type === "slipstream") {
    const directionKey = `${blockTag}:${tokenIn.address.toLowerCase()}:${tokenOut.address.toLowerCase()}:${Number(fee)}`;
    if ((slipstreamDirectionFailureCounts.get(directionKey) ?? 0) >= 3) {
      slipstreamDirectionCooldownSkips.count++;
      return null;
    }
  }
  const venueStats = quoteVenueStats[venue.name];
  venueStats.calls++;
  let lastError;
  let slipstreamPoolAddress = null;
  const now = Date.now();
  // Rank fallbacks by observed latency/reliability, but select the primary RPC
  // from a weighted schedule so every healthy configured endpoint receives
  // traffic in proportion to its own safe rate limit.
  const endpointScore = index => {
    const stats = quoteEndpointStats[index];
    const averageLatency = stats.calls ? stats.totalLatencyMs / stats.calls : 0;
    const rateLimited = stats.failureKinds.rpc_rate_limited ?? 0;
    const failureRatio = stats.calls ? stats.failures / stats.calls : 0;
    return averageLatency + rateLimited * 1500 + failureRatio * 5000;
  };
  const rankedEndpoints = Array.from({ length: quoteProviders.length }, (_, index) => index)
    .sort((a, b) => endpointScore(a) - endpointScore(b));
  const scheduledPrimary = quoteProviderSchedule[quoteProviderCursor++ % quoteProviderSchedule.length];
  const endpointOrder = [
    scheduledPrimary,
    ...rankedEndpoints.filter(index => index !== scheduledPrimary)
  ];
  const venueCooldowns = new Map(endpointOrder.map(index => [
    index, quoteVenueEndpointCooldownUntil.get(venueEndpointKey(venue.name, index)) ?? 0
  ]));
  const eligible = endpointOrder.filter(index =>
    quoteEndpointCooldownUntil[index] <= now && venueCooldowns.get(index) <= now);
  const cooling = endpointOrder.filter(index =>
    quoteEndpointCooldownUntil[index] > now || venueCooldowns.get(index) > now)
    .sort((a, b) => Math.max(quoteEndpointCooldownUntil[a], venueCooldowns.get(a)) -
      Math.max(quoteEndpointCooldownUntil[b], venueCooldowns.get(b)));
  quoteRetryStats.skippedCoolingEndpoints += endpointOrder.filter(index => quoteEndpointCooldownUntil[index] > now).length;
  quoteRetryStats.skippedVenueCoolingEndpoints += endpointOrder.filter(index => venueCooldowns.get(index) > now).length;
  // A venue-specific breaker prevents repeated failures on one quoter from
  // penalizing unrelated venues served by the same RPC. Always retain one
  // recovery probe when all endpoints are cooling.
  const providerOrder = eligible.length ? eligible : cooling.slice(0, 1);
  for (let attempt = 0; attempt < providerOrder.length; attempt++) {
    const providerIndex = providerOrder[attempt];
    const endpointStats = quoteEndpointStats[providerIndex];
    const startedAt = Date.now();
    endpointStats.calls++;
    try {
      const contract = quoteContracts[providerIndex].get(venue.name);
      let result;
      if (venue.type === "v2") {
        const amounts = await contract.getAmountsOut(amountIn, [tokenIn.address, tokenOut.address], { blockTag });
        result = amounts[1];
      } else if (venue.type === "v4") {
        if (amountIn > (2n ** 128n - 1n)) throw new Error("Uniswap V4 quote amount exceeds uint128");
        const a = BigInt(tokenIn.address), b = BigInt(tokenOut.address);
        const currency0 = a < b ? tokenIn.address : tokenOut.address;
        const currency1 = a < b ? tokenOut.address : tokenIn.address;
        const poolKey = { currency0, currency1, fee: fee.fee, tickSpacing: fee.tickSpacing, hooks: ethers.ZeroAddress };
        // V4 uses a singleton PoolManager. StateView returns zero sqrtPriceX96
        // for an uninitialized pool; skip it before invoking the Quoter.
        const poolId = ethers.keccak256(V4_POOL_ID_ABI.encode(
          ["address", "address", "uint24", "int24", "address"],
          [currency0, currency1, fee.fee, fee.tickSpacing, ethers.ZeroAddress]
        ));
        const stateKey = `${providerIndex}:${poolId}:${blockTag}`;
        let statePromise = v4PoolStateCache.get(stateKey);
        if (!statePromise) {
          const stateView = quoteContracts[providerIndex].get(`${venue.name}:stateView`);
          statePromise = Promise.all([
            stateView.getSlot0(poolId, { blockTag }),
            stateView.getLiquidity(poolId, { blockTag })
          ]).then(([slot0, liquidity]) => ({ slot0, liquidity }));
          v4PoolStateCache.set(stateKey, statePromise);
          // Do not retain a rejected RPC promise; the next endpoint must be able to retry.
          statePromise.catch(() => v4PoolStateCache.delete(stateKey));
        }
        const { slot0, liquidity } = await statePromise;
        v4PreflightStats.checked++;
        if (slot0.sqrtPriceX96 === 0n) {
          v4PreflightStats.uninitialized++;
          throw new Error("V4_POOL_NOT_INITIALIZED");
        }
        // A zero active-liquidity pool cannot produce an exact-input swap at this tick.
        if (liquidity === 0n) {
          v4PreflightStats.zeroActiveLiquidity++;
          throw new Error("V4_POOL_ZERO_ACTIVE_LIQUIDITY");
        }
        v4PreflightStats.initializedWithLiquidity++;
        const params = { poolKey, zeroForOne: a < b, exactAmount: amountIn, hookData: "0x" };
        const q = await contract.quoteExactInputSingle.staticCall(params, { blockTag });
        result = q.amountOut ?? q[0];
      } else if (venue.type === "aerodrome") {
        const amounts = await contract.getAmountsOut(amountIn, [{
          from: tokenIn.address, to: tokenOut.address, stable: Boolean(fee), factory: venue.factory
        }], { blockTag });
        result = amounts[1];
      } else if (venue.type === "slipstream") {
        const tickSpacing = Number(fee);
        if (!Number.isInteger(tickSpacing) || tickSpacing <= 0 || tickSpacing > 32767) {
          throw new Error("SLIPSTREAM_INVALID_TICK_SPACING");
        }
        const [tokenA, tokenB] = tokenIn.address.toLowerCase() < tokenOut.address.toLowerCase()
          ? [tokenIn.address, tokenOut.address] : [tokenOut.address, tokenIn.address];
        const poolKey = `${providerIndex}:${tokenA.toLowerCase()}:${tokenB.toLowerCase()}:${tickSpacing}:${blockTag}`;
        let poolPromise = slipstreamPoolCache.get(poolKey);
        if (!poolPromise) {
          const factory = quoteContracts[providerIndex].get(`${venue.name}:factory`);
          poolPromise = factory.getPool(tokenA, tokenB, tickSpacing, { blockTag });
          slipstreamPoolCache.set(poolKey, poolPromise);
          poolPromise.catch(() => slipstreamPoolCache.delete(poolKey));
        }
        let poolAddress;
        try {
          poolAddress = await poolPromise;
          slipstreamPoolAddress = poolAddress;
          slipstreamPoolPreflightStats.checked++;
        } catch (error) {
          slipstreamPoolPreflightStats.errors++;
          throw error;
        }
        if (!poolAddress || poolAddress === ethers.ZeroAddress) {
          slipstreamPoolPreflightStats.missing++;
          throw new Error("SLIPSTREAM_POOL_NOT_FOUND");
        }
        slipstreamPoolPreflightStats.found++;
        const q = await contract.quoteExactInputSingle.staticCall({
          tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn,
          tickSpacing, sqrtPriceLimitX96: 0n
        }, { blockTag });
        result = q.amountOut ?? q[0];
      } else {
        const q = await contract.quoteExactInputSingle.staticCall({
          tokenIn: tokenIn.address, tokenOut: tokenOut.address,
          amountIn, fee, sqrtPriceLimitX96: 0n
        }, { blockTag });
        result = q.amountOut ?? q[0];
      }
      const elapsed = Date.now() - startedAt;
      endpointStats.successes++;
      recordQuoteEndpointHealth(providerIndex, true);
      endpointStats.consecutiveTransientFailures = 0;
      quoteVenueEndpointTransientFailures.set(venueEndpointKey(venue.name, providerIndex), 0);
      quoteVenueEndpointCooldownUntil.delete(venueEndpointKey(venue.name, providerIndex));
      endpointStats.totalLatencyMs += elapsed;
      endpointStats.maxLatencyMs = Math.max(endpointStats.maxLatencyMs, elapsed);
      venueStats.successes++;
      if (attempt > 0) quoteRetryStats.recovered++;
      return result;
    } catch (error) {
      const elapsed = Date.now() - startedAt;
      endpointStats.failures++;
      endpointStats.totalLatencyMs += elapsed;
      endpointStats.maxLatencyMs = Math.max(endpointStats.maxLatencyMs, elapsed);
      lastError = error;
      const baseKind = classifyQuoteError(error);
      const kind = venue.type === "slipstream" && /unexpected error/i.test(String(error?.shortMessage ?? error?.reason ?? error?.message ?? error))
        ? "slipstream_quoter_unexpected_error" : baseKind;
      if (kind === "rpc_transient" || kind === "rpc_rate_limited") recordQuoteEndpointHealth(providerIndex, false);
      if (kind === "slipstream_quoter_unexpected_error") {
        const directionKey = `${blockTag}:${tokenIn.address.toLowerCase()}:${tokenOut.address.toLowerCase()}:${Number(fee)}`;
        slipstreamDirectionFailureCounts.set(directionKey, (slipstreamDirectionFailureCounts.get(directionKey) ?? 0) + 1);
      }
      endpointStats.failureKinds[kind] = (endpointStats.failureKinds[kind] ?? 0) + 1;
      const sampleCount = quoteFailureSampleCounts.get(venue.name) ?? 0;
      if (["v3", "v4", "slipstream"].includes(venue.type) && sampleCount < 16) {
        quoteFailureSampleCounts.set(venue.name, sampleCount + 1);
        const rawData = error?.data ?? error?.info?.error?.data ?? error?.error?.data ?? null;
        quoteFailureSamples.push({
          venue: venue.name, tokenIn: tokenIn.symbol ?? tokenIn.address,
          tokenOut: tokenOut.symbol ?? tokenOut.address,
          poolAddress: venue.type === "slipstream" ? slipstreamPoolAddress : null,
          fee: fee?.fee ?? fee,
          tickSpacing: venue.type === "slipstream" ? Number(fee) : (fee?.tickSpacing ?? null),
          amountIn: amountIn.toString(), blockTag, provider: endpointStats.endpoint,
          kind, message: String(error?.shortMessage ?? error?.reason ?? error?.message ?? error).slice(0, 240),
          revertData: typeof rawData === "string" ? rawData.slice(0, 138) : null
        });
      }
      if (kind === "rpc_transient" || kind === "rpc_rate_limited") {
        endpointStats.consecutiveTransientFailures++;
        const venueKey = venueEndpointKey(venue.name, providerIndex);
        const venueFailures = (quoteVenueEndpointTransientFailures.get(venueKey) ?? 0) + 1;
        quoteVenueEndpointTransientFailures.set(venueKey, venueFailures);
        if (venueFailures >= 3) quoteVenueEndpointCooldownUntil.set(venueKey, Date.now() + RPC_VENUE_COOLDOWN_MS);
        if (endpointStats.consecutiveTransientFailures >= 3) {
          quoteEndpointCooldownUntil[providerIndex] = Date.now() + RPC_ENDPOINT_COOLDOWN_MS;
        }
      } else {
        quoteVenueEndpointTransientFailures.set(venueEndpointKey(venue.name, providerIndex), 0);
        endpointStats.consecutiveTransientFailures = 0;
      }
      // Only retry transport/rate-limit failures on another endpoint.
      // A Solidity eth_call revert (including "Unexpected error" and SPL) is
      // deterministic for the same block and calldata; replaying it on every RPC
      // wastes seconds and amplifies provider load without improving coverage.
      const retryable = kind === "rpc_transient" || kind === "rpc_rate_limited";
      if (!retryable) break;
      if (attempt + 1 < quoteProviders.length) {
        quoteRetryStats.retries++;
        await wait(kind === "rpc_rate_limited" ? 250 : kind === "contract_revert" ? 75 : 100);
      }
    }
  }
  const kind = classifyQuoteError(lastError);
  quoteRetryStats.exhausted++;
  quoteFailureKinds[kind] = (quoteFailureKinds[kind] ?? 0) + 1;
  venueStats.failures++;
  venueStats.failureKinds[kind] = (venueStats.failureKinds[kind] ?? 0) + 1;
  return null;
}

const discoveredApprovalReserveCache = new Map();
async function estimateDiscoveredApprovalReserve(tokenAddress, blockTag, feeData) {
  const key = tokenAddress.toLowerCase() + ":" + blockTag;
  if (!discoveredApprovalReserveCache.has(key)) {
    const pending = (async () => {
      if (await scannerExecutor.approvedToken(tokenAddress, { blockTag })) return 0n;
      const tx = await scannerExecutor.setToken.populateTransaction(tokenAddress, true);
      const feeFields = feeData.maxFeePerGas
        ? { maxFeePerGas: feeData.maxFeePerGas, maxPriorityFeePerGas: feeData.maxPriorityFeePerGas ?? 0n }
        : { gasPrice: feeData.gasPrice };
      const gasPriceCap = feeData.maxFeePerGas ?? feeData.gasPrice;
      if (!gasPriceCap) throw new Error("Missing gas price for discovered-token approval estimate");
      const gas = await provider.estimateGas({ ...tx, from: scannerWallet.address, ...feeFields });
      const gasLimit = ceilDiv(gas * 120n, 100n);
      const l1Fee = await l1FeeForTx(tx, gasLimit, blockTag, feeData);
      return ceilDiv((gasLimit * gasPriceCap + l1Fee) * SCANNER_GAS_BUFFER_BPS, 10000n);
    })();
    discoveredApprovalReserveCache.set(key, pending);
    pending.catch(() => discoveredApprovalReserveCache.delete(key));
  }
  return discoveredApprovalReserveCache.get(key);
}

function classifyQuoteError(error) {
  const message = [
    error?.shortMessage, error?.reason, error?.message,
    error?.info?.error?.message, error?.cause?.message, error
  ].filter(Boolean).join(" ").toLowerCase();

  // Decode Solidity Error(string) before inspecting nested JSON-RPC messages.
  // Some providers wrap an on-chain quoter revert in SERVER_ERROR text, which
  // previously caused deterministic EVM reverts to be mislabelled as RPC outages.
  const revertDataCandidates = [
    error?.data, error?.info?.error?.data, error?.error?.data,
    error?.info?.data, error?.cause?.data
  ];
  for (const candidate of revertDataCandidates) {
    if (typeof candidate !== "string" || !/^0x08c379a0[0-9a-fA-F]+$/.test(candidate)) continue;
    try {
      const reason = ethers.AbiCoder.defaultAbiCoder()
        .decode(["string"], "0x" + candidate.slice(10))[0].toLowerCase();
      if (/^spl$|sqrt.?price.?limit/.test(reason)) return "quote_revert_sqrt_price_limit";
      if (/unexpected error/.test(reason)) return "contract_revert";
      if (/pool|liquidity|tick|price limit|insufficient output/.test(reason)) return "no_pool_or_liquidity";
      return "contract_revert";
    } catch {}
  }

  // Explicit EVM revert signatures take precedence over generic SERVER_ERROR
  // wrappers. They are contract execution results, not transport failures.
  if (/call_exception|execution reverted|missing revert data/.test(message)) {
    if (/(?:reason|revert(?:ed)?[^a-z]{0,12})["']?spl["']?|\bspl\b|sqrt.?price.?limit/.test(message)) return "quote_revert_sqrt_price_limit";
    if (/unexpected error/.test(message)) return "contract_revert";
    if (/poolnotinitialized|pool not initialized|pool does not exist|pool not found|insufficient liquidity|insufficient_output|no liquidity|zero_active_liquidity/.test(message)) return "no_pool_or_liquidity";
    return "contract_revert";
  }
  if (/429|rate.?limit|too many requests|25\/second|request limit|batch of more than 3 requests|code.?31/.test(message)) return "rpc_rate_limited";
  if (/timeout|timed out|etimedout|econnreset|econnrefused|eai_again|socket hang up|failed to fetch|network_error|server_error|502|503|504|520|522|524/.test(message)) return "rpc_transient";
  if (/slipstream_pool_not_found|slipstream_invalid_tick_spacing|v4_pool_not_initialized|poolnotinitialized|pool not initialized|pool does not exist|pool not found|insufficient liquidity|insufficient_output|no liquidity|zero_active_liquidity/.test(message)) return "no_pool_or_liquidity";
  return "other_quote_error";
}

const quoteCache = new Map();
function cachedQuote(venue, tokenIn, tokenOut, amountIn, fee, blockTag) {
  const key = [venue.name, tokenIn.address.toLowerCase(), tokenOut.address.toLowerCase(),
    amountIn.toString(), fee && typeof fee === "object" ? JSON.stringify(fee) : fee, blockTag].join(":");
  if (!quoteCache.has(key)) quoteCache.set(key, quote(venue, tokenIn, tokenOut, amountIn, fee, blockTag));
  return quoteCache.get(key);
}
// dRPC free tier rejects JSON-RPC batches above three requests. Disable
// batching entirely: ethers may coalesce concurrent calls into larger batches.
// Keep quote workers bounded to avoid exceeding the endpoint's request-rate limit.
const configuredConcurrency = Number(process.env.SCAN_CONCURRENCY ?? 16);
const SCAN_CONCURRENCY = Number.isInteger(configuredConcurrency)
  ? Math.max(1, Math.min(100, configuredConcurrency)) : 16;
// Pool discovery has a separate, lower fan-out because each token/venue probe
// expands into multiple fee-tier factory/state reads.
const configuredPoolProbeConcurrency = Number(process.env.POOL_PROBE_CONCURRENCY ?? 4);
const POOL_PROBE_CONCURRENCY = Number.isInteger(configuredPoolProbeConcurrency)
  ? Math.max(1, Math.min(16, configuredPoolProbeConcurrency)) : 4;
async function runBounded(items, concurrency, worker) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  }));
}

function feeOptions(v) { return v.type === "v3" || v.type === "v4" || v.type === "slipstream" ? v.fees : v.type === "aerodrome" ? [false, true] : [0]; }
function feeKey(fee) { return fee && typeof fee === "object" ? `${fee.fee}:${fee.tickSpacing}` : String(fee); }

async function notifyTelegram(message) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({chat_id: chatId, text: message, disable_web_page_preview: true})
    });
    if (!res.ok) console.error("Telegram alert failed:", await res.text());
  } catch (err) { console.error("Telegram alert error:", err.message); }
}

async function main() {
  const [network, block, feeData] = await Promise.all([
    provider.getNetwork(), provider.getBlockNumber(), provider.getFeeData()
  ]);
  await loadScannerMinimumProfit();
  let executorVersion = 0;
  if (scannerExecutor) {
    try { executorVersion = Number(await scannerExecutor.contractVersion()); }
    catch { executorVersion = 1; } // Existing deployment predates the version getter.
  }
  const executorV2Ready = executorVersion === 2;
  const v4ExecutionEnabled = process.env.EXECUTOR_V4_ENABLED === "true" && executorV2Ready;
  if (!executorV2Ready) console.warn("Executor version is outdated; continuing scan-only. Live execution is disabled until V2 is deployed.");
  if (v4ExecutionEnabled) {
    if (!cfg.poolManager) throw new Error("V4 execution enabled without configured PoolManager");
    const [deployedManager, managerType, managerAllowed] = await Promise.all([
      scannerExecutor.poolManager(), scannerExecutor.routerType(cfg.poolManager), scannerExecutor.approvedRouter(cfg.poolManager)
    ]);
    if (deployedManager.toLowerCase() !== cfg.poolManager.toLowerCase() || Number(managerType) !== 3 || !managerAllowed)
      throw new Error("Deployed executor is not configured for this exact V4 PoolManager");
  }
  if (Number(network.chainId) !== cfg.chainId) throw new Error(`RPC chain mismatch: expected ${cfg.chainId}, got ${network.chainId}`);
  for (const venue of cfg.venues) {
    const target = ["v3", "v4", "slipstream"].includes(venue.type) ? venue.quoter : venue.router;
    if (!target || (await provider.getCode(target, block)) === "0x") throw new Error(`Configured ${venue.name} contract has no code at ${target}`);
  }
  const poolProvider = new ethers.Contract(AAVE_PROVIDER, AAVE_PROVIDER_ABI, provider);
  const poolAddress = await poolProvider.getPool({ blockTag: block });
  const pool = new ethers.Contract(poolAddress, AAVE_POOL_ABI, provider);
  const premiumBps = BigInt(await pool.FLASHLOAN_PREMIUM_TOTAL({ blockTag: block }));
  // Aave V3 keeps the underlying liquidity in the reserve's aToken contract, not
  // in the Pool contract, so flash-loan capacity is the aToken's WETH balance.
  const aaveDataProvider = new ethers.Contract(
    await poolProvider.getPoolDataProvider({ blockTag: block }), AAVE_DATA_PROVIDER_ABI, provider);
  const [wethAToken] = await aaveDataProvider.getReserveTokensAddresses(cfg.tokens.WETH.address, { blockTag: block });
  if (!wethAToken || wethAToken === ethers.ZeroAddress) throw new Error("Could not resolve Aave WETH aToken for flash-loan liquidity");
  // Scan the actual configured V2 and V3 venues. V3 candidates carry their fee
  // tiers into opportunities.json; executor.js independently verifies on-chain
  // routerType/factory approvals before simulation or any explicitly enabled broadcast.
  const scanVenues = cfg.venues.filter(venue =>
    (venue.type === "v2" && venue.router) ||
    (venue.type === "v3" && venue.router && venue.factory && venue.quoter && Array.isArray(venue.fees)) ||
    (venue.type === "v4" && venue.quoter && Array.isArray(venue.fees)) ||
    (venue.type === "aerodrome" && venue.router && venue.factory) ||
    (venue.type === "slipstream" && venue.router && venue.factory && venue.quoter && Array.isArray(venue.fees))
  );
  if (scanVenues.length < 2) throw new Error("At least two configured venues are required for arbitrage scanning");
  const rows = [];
  const discoveryOnlyRows = [];
  const compatibilityRejectionReasons = Object.create(null);
  const compatibilityRejectionSamples = [];
  const executionVenueStatus = new Map();
  // Read the deployed executor's actual router allowlist/type/factory bindings.
  // This is diagnostic only: it never changes an allowlist or relaxes a guard.
  if (scannerExecutor) {
    for (const venue of scanVenues) {
      if (!executorV2Ready) {
        executionVenueStatus.set(venue.name, ["deployed_executor_version_outdated"]);
        continue;
      }
      // The V4 executor supports V2, Uniswap V3, Aerodrome V2,
      // Slipstream and the configured Uniswap V4 PoolManager.
      if (!["v2", "v3", "aerodrome", "slipstream", "v4"].includes(venue.type)) {
        executionVenueStatus.set(venue.name, ["venue_type_not_supported_by_executor"]);
        continue;
      }
      const reasons = [];
      if (venue.executionEnabled === false) reasons.push("venue_execution_disabled_in_config");
      let registration = null;
      let lastReadError = null;
      // Verify only stable public mapping reads here. The deployed executor's
      // routerType getter is reverting on RPC despite approvedRouter and
      // routerFactory returning valid values. setRouter/setV3Router write the
      // type and factory atomically; the exact executor estimateGas/call below
      // remains the authoritative check that the internal type is executable.
      for (const readProvider of quoteProviders) {
        try {
          const reader = new ethers.Contract(await scannerExecutor.getAddress(), scannerExecutor.interface, readProvider);
          const [allowed, boundFactory] = await Promise.all([
            reader.approvedRouter(venue.router),
            reader.routerFactory(venue.router)
          ]);
          registration = { allowed, boundFactory };
          break;
        } catch (error) {
          lastReadError = error;
        }
      }
      if (!registration) {
        const detail = String(lastReadError?.shortMessage ?? lastReadError?.reason ?? lastReadError?.message ?? lastReadError)
          .replace(/\s+/g, " ").slice(0, 220);
        const code = lastReadError?.code ? String(lastReadError.code).slice(0, 40) : "unknown";
        compatibilityRejectionSamples.push({
          venue: venue.name, router: venue.router, errorCode: code, error: detail,
          handling: "preflight_unavailable_all_rpc_endpoints"
        });
        executionVenueStatus.set(venue.name, ["executor_router_preflight_rpc_unavailable"]);
        continue;
      }
      if (!registration.allowed) reasons.push("router_not_on_executor_allowlist");
      if (venue.type === "v4") {
        if (!v4ExecutionEnabled) reasons.push("v4_execution_disabled");
        if (!cfg.poolManager || venue.router.toLowerCase() !== cfg.poolManager.toLowerCase())
          reasons.push("v4_pool_manager_config_mismatch");
        try {
          const manager = await scannerExecutor.poolManager();
          if (manager.toLowerCase() !== cfg.poolManager.toLowerCase())
            reasons.push("deployed_v4_pool_manager_mismatch");
        } catch { reasons.push("deployed_executor_has_no_v4_pool_manager"); }
        // V4 is a singleton PoolManager, not a router with a factory binding;
        // routerFactory[poolManager] is intentionally the zero address.
      } else if (!venue.factory || registration.boundFactory.toLowerCase() !== venue.factory.toLowerCase()) {
        reasons.push("executor_router_factory_binding_mismatch");
      }
      // The exact estimateGas + eth_call below validates internal router types.
      executionVenueStatus.set(venue.name, reasons);
    }
  } else {
    for (const venue of scanVenues) executionVenueStatus.set(venue.name, ["executor_unavailable_for_preflight"]);
  }
  const stats = {
    routeQuotesAttempted: 0, quoteFailures: 0, insufficientFlashLiquidity: 0,
    rejectedBeforeGas: 0, rejectedAfterGas: 0, profitableIndicative: 0,
    grossPositiveTwoHop: 0, grossPositiveUnsupportedTwoHop: 0, grossPositiveThreeHop: 0,
    compatibilityRejectionReasons, compatibilityRejectionSamples,
    scanConcurrency: SCAN_CONCURRENCY, poolProbeConcurrency: POOL_PROBE_CONCURRENCY,
    fullSizeQuoteTasks: 0, fullSizeAmountSamples: [], bestGrossSpreadSamples: []
  };
  function recordCompatibilityRejection(row, reasons) {
    stats.grossPositiveUnsupportedTwoHop++;
    for (const reason of reasons) compatibilityRejectionReasons[reason] = (compatibilityRejectionReasons[reason] ?? 0) + 1;
    if (compatibilityRejectionSamples.length < 30) compatibilityRejectionSamples.push({
      route: row.route, buyVenue: row.buyVenue, buyType: row.buyType,
      sellVenue: row.sellVenue, sellType: row.sellType, reasons
    });
  }
  const tasks = [];
  const feeEstimateFailureKinds = Object.create(null);
  const feeEstimateFailureSamples = [];
  const poolProbeStats = { pairsChecked: 0, poolsFound: 0, tasksSkippedNoPool: 0, probeErrors: 0, probeErrorsAllowedToQuote: 0 };
  const routeableVenueKeys = new Set();
  const poolProbeTasks = [];
  const wethForProbe = cfg.tokens.WETH;
  const factoryCache = new Map();
  const v4PoolProbeCache = new Map();
  const poolProbeResultCache = new Map();
  // Distribute independent factory/state reads across the configured RPC endpoints.
  // This keeps the dRPC endpoint from receiving every pool-preflight request.
  let poolProbeEndpointCursor = 0;
  async function hasConfiguredPoolUncached(venue, token) {
    // Probe all configured fee tiers concurrently. The previous serial loop
    // made every token wait through every fee tier before another token's work
    // could advance. Per-endpoint RPC pacing still protects each provider.
    const feeResults = await Promise.all(feeOptions(venue).map(async fee => {
      const key = [venue.name, token.address.toLowerCase(), feeKey(fee)].join(":");
      if (routeableVenueKeys.has(key)) return true;
      let exists = false;
      let authoritative = false;
      const probeNow = Date.now();
      const probeStart = quoteProviderSchedule[poolProbeEndpointCursor++ % quoteProviderSchedule.length];
      const endpointOrder = [
        probeStart,
        ...Array.from({ length: quoteProviders.length }, (_, index) => index)
          .filter(index => index !== probeStart)
          .sort((a, b) => quoteEndpointStats[a].totalLatencyMs / Math.max(1, quoteEndpointStats[a].calls) -
            quoteEndpointStats[b].totalLatencyMs / Math.max(1, quoteEndpointStats[b].calls))
      ];
      const healthyProbeEndpoints = endpointOrder.filter(index => quoteEndpointCooldownUntil[index] <= probeNow);
      const coolingProbeEndpoints = endpointOrder.filter(index => quoteEndpointCooldownUntil[index] > probeNow)
        .sort((a, b) => quoteEndpointCooldownUntil[a] - quoteEndpointCooldownUntil[b]);
      const probeEndpointOrder = healthyProbeEndpoints.length
        ? healthyProbeEndpoints : coolingProbeEndpoints.slice(0, 1);
      for (const endpoint of probeEndpointOrder) {
        try {
          if (venue.type === "v4") {
            const a = BigInt(wethForProbe.address), b = BigInt(token.address);
            const currency0 = a < b ? wethForProbe.address : token.address;
            const currency1 = a < b ? token.address : wethForProbe.address;
            const poolId = ethers.keccak256(V4_POOL_ID_ABI.encode(
              ["address", "address", "uint24", "int24", "address"],
              [currency0, currency1, fee.fee, fee.tickSpacing, ethers.ZeroAddress]
            ));
            const stateKey = `${endpoint}:${poolId}:${block}`;
            let statePromise = v4PoolProbeCache.get(stateKey);
            if (!statePromise) {
              const stateView = quoteContracts[endpoint].get(`${venue.name}:stateView`);
              statePromise = Promise.all([
                stateView.getSlot0(poolId, { blockTag: block }),
                stateView.getLiquidity(poolId, { blockTag: block })
              ]).then(([slot0, liquidity]) => ({ slot0, liquidity }));
              v4PoolProbeCache.set(stateKey, statePromise);
              statePromise.catch(() => v4PoolProbeCache.delete(stateKey));
            }
            const { slot0, liquidity } = await statePromise;
            exists = slot0.sqrtPriceX96 !== 0n && liquidity > 0n;
          } else {
            const cacheKey = `${endpoint}:${venue.factory.toLowerCase()}`;
            let factory = factoryCache.get(cacheKey);
            if (!factory) {
              const abi = venue.type === "v3"
                ? ["function getPool(address,address,uint24) view returns (address)"]
                : venue.type === "aerodrome"
                  ? ["function getPool(address,address,bool) view returns (address)"]
                  : venue.type === "slipstream"
                    ? ["function getPool(address,address,int24) view returns (address)"]
                    : ["function getPair(address,address) view returns (address)"];
              factory = new ethers.Contract(venue.factory, abi, quoteProviders[endpoint]);
              factoryCache.set(cacheKey, factory);
            }
            const poolAddress = venue.type === "v3"
              ? await factory.getPool(wethForProbe.address, token.address, fee, { blockTag: block })
              : venue.type === "aerodrome"
                ? await factory.getPool(wethForProbe.address, token.address, Boolean(fee), { blockTag: block })
                : venue.type === "slipstream"
                  ? await factory.getPool(wethForProbe.address, token.address, Number(fee), { blockTag: block })
                  : await factory.getPair(wethForProbe.address, token.address, { blockTag: block });
            exists = poolAddress !== ethers.ZeroAddress;
            if (exists && venue.type === "slipstream") {
              const [tokenA, tokenB] = wethForProbe.address.toLowerCase() < token.address.toLowerCase()
                ? [wethForProbe.address, token.address] : [token.address, wethForProbe.address];
              const cacheKey = `${endpoint}:${tokenA.toLowerCase()}:${tokenB.toLowerCase()}:${Number(fee)}:${block}`;
              // Reuse the authoritative factory result in the quote path instead
              // of repeating getPool for every candidate amount.
              slipstreamPoolCache.set(cacheKey, Promise.resolve(poolAddress));
            }
            // V3-family factories can retain pools with no initialized price or
            // active liquidity. Preflight those pools once before creating thousands
            // of amount/route quote tasks. If a fork's state ABI differs, keep the
            // pool eligible and let the exact quoter decide (coverage is preserved).
            if (exists && (venue.type === "v3" || venue.type === "slipstream")) {
              try {
                const clPool = new ethers.Contract(poolAddress, CL_POOL_STATE_ABI, quoteProviders[endpoint]);
                const [slot0, activeLiquidity] = await Promise.all([
                  clPool.slot0({ blockTag: block }),
                  clPool.liquidity({ blockTag: block })
                ]);
                exists = (slot0.sqrtPriceX96 ?? slot0[0]) !== 0n && activeLiquidity > 0n;
                if (!exists) poolProbeStats.inactiveConcentratedPools =
                  (poolProbeStats.inactiveConcentratedPools ?? 0) + 1;
              } catch (stateError) {
                poolProbeStats.concentratedPoolStateUnknown =
                  (poolProbeStats.concentratedPoolStateUnknown ?? 0) + 1;
              }
            }
          }
          authoritative = true;
          break;
        } catch (error) {
          const kind = classifyQuoteError(error);
          poolProbeStats.probeErrors++;
          if (!["rpc_transient", "rpc_rate_limited"].includes(kind) ||
              endpoint === probeEndpointOrder[probeEndpointOrder.length - 1]) break;
        }
      }
      if (authoritative && exists) {
        routeableVenueKeys.add(key);
        poolProbeStats.poolsFound++;
        return true;
      }
      if (authoritative) {
        poolProbeStats.tasksSkippedNoPool++;
        return false;
      }
      // A failed RPC probe is not proof that a pool is absent. Preserve venue
      // coverage and let the exact quoter make the authoritative decision.
      poolProbeStats.probeErrorsAllowedToQuote++;
      routeableVenueKeys.add(key);
      return true;
    }));
    return feeResults.some(Boolean);
  }
  async function hasConfiguredPool(venue, token) {
    const cacheKey = [venue.name, token.address.toLowerCase(), block].join(":");
    if (poolProbeResultCache.has(cacheKey)) return poolProbeResultCache.get(cacheKey);
    const pending = hasConfiguredPoolUncached(venue, token);
    poolProbeResultCache.set(cacheKey, pending);
    pending.catch(() => poolProbeResultCache.delete(cacheKey));
    return pending;
  }
  for (const [midName, midToken] of tokenEntries) {
    if (midName === "WETH" || midToken.address.toLowerCase() === wethForProbe.address.toLowerCase()) continue;
    for (const venue of scanVenues) poolProbeTasks.push({ midName, midToken, venue });
  }
  poolProbeStats.pairsChecked = poolProbeTasks.length;
  const poolProbeStartedAt = Date.now();
  await runBounded(poolProbeTasks, POOL_PROBE_CONCURRENCY, async task => {
    await hasConfiguredPool(task.venue, task.midToken);
  });
  poolProbeStats.durationMs = Date.now() - poolProbeStartedAt;
  stats.poolProbe = poolProbeStats;
  console.log("Pool-probe stage: " + JSON.stringify(poolProbeStats));
  for (const amounts of cfg.scanAmounts) {
    const baseToken = cfg.tokens[amounts.token];
    if (!baseToken || amounts.token !== "WETH") continue;
    const reserve = new ethers.Contract(baseToken.address, AAVE_RESERVE_ABI, provider);
    const reserveBalance = await reserve.balanceOf(wethAToken, { blockTag: block });
    // Include the full WETH liquidity currently available in Aave as a dynamic
    // maximum-size sample. Existing smaller sizes remain so thinner DEX routes
    // can still be discovered when they cannot absorb the full reserve.
    const dynamicMaximumSamples = reserveBalance > 0n
      ? [ethers.formatUnits(reserveBalance, baseToken.decimals)]
      : [];
    const amountSamples = adaptiveAmountSamples([...amounts.amounts, ...dynamicMaximumSamples]);
    for (const [midName, midToken] of tokenEntries) {
      if (midName === amounts.token || midToken.address.toLowerCase() === baseToken.address.toLowerCase()) continue;
      for (const amountText of amountSamples) {
        const amountIn = parse(amountText, baseToken.decimals);
        if (amountIn > reserveBalance) { stats.insufficientFlashLiquidity++; continue; }
        for (const buy of scanVenues) for (const sell of scanVenues) {
          if (buy.name === sell.name) continue;
          for (const buyFee of feeOptions(buy)) for (const sellFee of feeOptions(sell)) {
            const buyPoolKey = [buy.name, midToken.address.toLowerCase(), feeKey(buyFee)].join(":");
            const sellPoolKey = [sell.name, midToken.address.toLowerCase(), feeKey(sellFee)].join(":");
            if (!routeableVenueKeys.has(buyPoolKey) || !routeableVenueKeys.has(sellPoolKey)) {
              poolProbeStats.tasksSkippedNoPool++;
              continue;
            }
            tasks.push({
          amounts, baseToken, midName, midToken, amountText, amountIn, buy, sell, buyFee, sellFee,
          preflightAmountIn: parse(amountSamples[0], baseToken.decimals)
        });
          }
        }
      }
    }
  }

  // Interleave route tasks by their first-leg quote identity. The quote cache
  // already shares identical in-flight calls, but the original nested-loop order
  // placed many routes with the same buy leg next to each other. That caused most
  // workers to wait on one shared promise while other independent buy legs sat
  // queued. Round-robin scheduling starts distinct first legs earlier without
  // removing any token, venue, fee tier, amount size, or route combination.
  const buyLegTaskGroups = new Map();
  for (const task of tasks) {
    const buyLegKey = [
      task.buy.name,
      task.baseToken.address.toLowerCase(),
      task.midToken.address.toLowerCase(),
      task.amountIn.toString(),
      feeKey(task.buyFee),
      block
    ].join(":");
    if (!buyLegTaskGroups.has(buyLegKey)) buyLegTaskGroups.set(buyLegKey, []);
    buyLegTaskGroups.get(buyLegKey).push(task);
  }
  const groupedTaskLists = [...buyLegTaskGroups.values()];
  const interleavedTasks = [];
  const maxTasksPerBuyLeg = groupedTaskLists.reduce((max, group) => Math.max(max, group.length), 0);
  for (let round = 0; round < maxTasksPerBuyLeg; round++) {
    for (const group of groupedTaskLists) {
      if (round < group.length) interleavedTasks.push(group[round]);
    }
  }
  tasks.splice(0, tasks.length, ...interleavedTasks);
  console.log("Route task scheduling: " + JSON.stringify({
    totalTasks: tasks.length,
    uniqueBuyLegs: buyLegTaskGroups.size,
    maxRoutesSharingBuyLeg: maxTasksPerBuyLeg,
    scheduling: "round_robin_unique_first_legs"
  }));

  const routeQuoteStartedAt = Date.now();
  let lastQuoteProgressAt = routeQuoteStartedAt;
  let lastQuoteProgressCount = 0;
  // Every pool-qualified route is fully quoted at every configured trade size
  // plus the dynamic Aave maximum. Do not prefilter by amount: profitability is
  // size-dependent across AMM curves, fees, rounding and tick crossings.
  stats.fullSizeQuoteTasks = tasks.length;
  stats.fullSizeAmountSamples = [...new Set(tasks.map(task => task.amountText))];
  stats.bestGrossSpreadSamples = [];
  console.log("Route-quote stage started: " + JSON.stringify({
    tasks: tasks.length, amountSamples: stats.fullSizeAmountSamples.length,
    workers: SCAN_CONCURRENCY,
    providerRates: quoteProviders.map((p, i) => ({
      endpoint: quoteEndpointStats[i].endpoint, requestsPerSecond: p.requestsPerSecond
    }))
  }));
  await runBounded(tasks, SCAN_CONCURRENCY, async task => {
    const { amounts, baseToken, midName, midToken, amountText, amountIn, buy, sell, buyFee, sellFee } = task;
    stats.routeQuotesAttempted++;
    if (stats.routeQuotesAttempted - lastQuoteProgressCount >= 500 ||
        Date.now() - lastQuoteProgressAt >= 30000) {
      lastQuoteProgressCount = stats.routeQuotesAttempted;
      lastQuoteProgressAt = Date.now();
      console.log("Route-quote progress: " + JSON.stringify({
        elapsedMs: lastQuoteProgressAt - routeQuoteStartedAt,
        tasks: tasks.length, quoteLegsStarted: stats.routeQuotesAttempted,
        quoteFailures: stats.quoteFailures,
        endpoints: quoteProviders.map((p, i) => ({
          endpoint: quoteEndpointStats[i].endpoint, requests: p.rpcRequestCount,
          rateLimitWaitMs: p.rateLimitWaitMs,
          failures: quoteEndpointStats[i].failures
        }))
      }));
    }
    let midOut = await cachedQuote(buy, baseToken, midToken, amountIn, buyFee, block);
    if (midOut === null || midOut === 0n) { stats.quoteFailures++; return; }
    stats.routeQuotesAttempted++;
    let baseOut = await cachedQuote(sell, midToken, baseToken, midOut, sellFee, block);
    if (baseOut === null) { stats.quoteFailures++; return; }
    const premium = amountIn * premiumBps / 10000n;
    const amountOwed = amountIn + premium;
    const gross = baseOut - amountOwed;
    const spreadSample = {
      route: ["WETH", midName, "WETH"],
      amountIn: amountText,
      buyVenue: buy.name, buyFee: feeKey(buyFee),
      sellVenue: sell.name, sellFee: feeKey(sellFee),
      intermediateOut: midOut.toString(),
      finalWethOut: baseOut.toString(),
      flashPremium: premium.toString(),
      grossAfterFlashPremiumWei: gross.toString()
    };
    stats.bestGrossSpreadSamples.push(spreadSample);
    stats.bestGrossSpreadSamples.sort((a, b) => {
      const av = BigInt(a.grossAfterFlashPremiumWei);
      const bv = BigInt(b.grossAfterFlashPremiumWei);
      return av === bv ? 0 : av > bv ? -1 : 1;
    });
    if (stats.bestGrossSpreadSamples.length > 20) stats.bestGrossSpreadSamples.length = 20;
    if (baseOut <= amountOwed) { stats.rejectedBeforeGas++; return; }
    // Avoid sending obviously sub-minimum gross routes into executor fee estimation.
    // This is only an early rejection; the executor still independently re-quotes
    // and enforces the full on-chain gas-reserve + minimum-profit condition.
    if (gross <= scannerMinimumProfitWeth) {
      stats.rejectedBeforeGas++;
      stats.minimumProfitFloorRejections = (stats.minimumProfitFloorRejections ?? 0) + 1;
      return;
    }
    if (baseToken.address.toLowerCase() !== cfg.wrappedNative.toLowerCase()) return;
    stats.grossPositiveTwoHop++;
    const compatibilityReasons = [
      ...(executionVenueStatus.get(buy.name) ?? ["executor_venue_preflight_missing"]),
      ...(executionVenueStatus.get(sell.name) ?? ["executor_venue_preflight_missing"])
    ];
    const executorCompatible = compatibilityReasons.length === 0 &&
      ["v2", "v3", "v4", "aerodrome", "slipstream"].includes(buy.type) &&
      ["v2", "v3", "v4", "aerodrome", "slipstream"].includes(sell.type);
    if (!executorCompatible) {
      const uniqueReasons = [...new Set([
        ...compatibilityReasons,
        ...(!["v2", "v3", "v4", "aerodrome", "slipstream"].includes(buy.type) ? ["buy_venue_type_" + buy.type + "_unsupported"] : []),
        ...(!["v2", "v3", "v4", "aerodrome", "slipstream"].includes(sell.type) ? ["sell_venue_type_" + sell.type + "_unsupported"] : [])
      ])];
      const row = {
        block, base: amounts.token, routeHops: 2, route: ["WETH", midName, "WETH"],
        intermediate: midName, intermediateAddress: midToken.address, amountIn: amountText,
        buyVenue: buy.name, buyType: buy.type, buyFee,
        sellVenue: sell.name, sellType: sell.type, sellFee,
        grossSurplusAfterFlashPremium: ethers.formatUnits(gross, baseToken.decimals),
        estimatedNetProfit: null, feeEstimateStatus: "not_estimated_executor_unsupported",
        gasAdjusted: false, l1DataFeeIncluded: false, executorCompatible: false,
        executionStatus: "discovery_only",
        compatibilityReasons: uniqueReasons,
        note: "Positive gross surplus after flash-loan premium only. This route was not sent to fee estimation because the deployed executor preflight rejected one or both venues; see compatibilityReasons."
      };
      discoveryOnlyRows.push(row);
      recordCompatibilityRejection(row, uniqueReasons);
      return;
    }
    // Quote freshness (maxQuoteAgeBlocks). A full scan takes minutes, so a
    // candidate found at the scan block is usually older than the allowed age
    // by the time it is found. Re-quote both legs together at one current
    // block; keep the candidate only if it is still above the profit floor.
    let quoteBlock = block;
    const headAtCandidate = await provider.getBlockNumber();
    if (headAtCandidate - block > MAX_QUOTE_AGE_BLOCKS) {
      const freshMid = await quote(buy, baseToken, midToken, amountIn, buyFee, headAtCandidate);
      const freshBase = freshMid ? await quote(sell, midToken, baseToken, freshMid, sellFee, headAtCandidate) : null;
      if (!freshMid || !freshBase || freshBase <= amountOwed ||
          freshBase - amountOwed <= scannerMinimumProfitWeth) {
        stats.staleQuoteRejections = (stats.staleQuoteRejections ?? 0) + 1;
        return;
      }
      midOut = freshMid;
      baseOut = freshBase;
      gross = freshBase - amountOwed;
      quoteBlock = headAtCandidate;
      stats.staleQuoteRefreshed = (stats.staleQuoteRefreshed ?? 0) + 1;
    }
    let feeEstimate;
    try {
      feeEstimate = await estimateCandidateExecutionFees({midToken,buy,sell,buyFee,sellFee},amountIn,midOut,baseOut,quoteBlock,feeData);
    } catch (error) {
      const errorText = [
        error?.shortMessage, error?.reason, error?.message,
        error?.info?.error?.message, error?.data, error
      ].filter(Boolean).join(" ").toLowerCase();
      // E46 is the executor's deliberate final-balance guard: the quoted route
      // cannot cover Aave repayment + buffered L1/L2 gas reserve + minimum profit.
      // Count it as an economic rejection, never weaken or bypass the contract.
      if (/\be46\b|0x08c379a0.*453436/.test(errorText)) {
        stats.rejectedAfterGas++;
        stats.insufficientAfterExecutorReserve = (stats.insufficientAfterExecutorReserve ?? 0) + 1;
        return;
      }
      stats.executionFeeEstimateFailures = (stats.executionFeeEstimateFailures ?? 0) + 1;
      const code = String(error?.code ?? error?.name ?? "unknown").slice(0, 48);
      feeEstimateFailureKinds[code] = (feeEstimateFailureKinds[code] ?? 0) + 1;
      if (feeEstimateFailureSamples.length < 5) {
        const message = String(error?.shortMessage ?? error?.reason ?? error?.message ?? "unknown")
          .replace(/https?:\/\/\S+/g, "[rpc-url]").replace(/0x[a-fA-F0-9]{64}/g, "[hex-data]").slice(0, 180);
        feeEstimateFailureSamples.push({
          code, message, phase: "executor_calldata_estimate_or_l1_fee",
          route: `${buy.name} -> ${sell.name}`, intermediate: midName, amountIn: amountText,
          buyType: buy.type, sellType: sell.type,
          buyFee: buyFee?.fee ?? buyFee, sellFee: sellFee?.fee ?? sellFee
        });
      }
      return;
    }
    const l2GasCostBase = feeEstimate.l2Cost;
    const l1DataFeeBase = feeEstimate.l1Fee;
    const gasCostBase = l2GasCostBase + l1DataFeeBase;
    let discoveredApprovalReserve = 0n;
    if (midToken.newlyDiscovered) {
      try {
        discoveredApprovalReserve = await estimateDiscoveredApprovalReserve(midToken.address, quoteBlock, feeData);
      } catch (error) {
        stats.executionFeeEstimateFailures = (stats.executionFeeEstimateFailures ?? 0) + 1;
        const code = String(error?.code ?? error?.name ?? "approval_fee_estimate_error").slice(0, 48);
        feeEstimateFailureKinds[code] = (feeEstimateFailureKinds[code] ?? 0) + 1;
        if (feeEstimateFailureSamples.length < 5) feeEstimateFailureSamples.push({
          code, message: String(error?.shortMessage ?? error?.reason ?? error?.message ?? error).slice(0, 180),
          phase: "discovered_token_approval_fee_estimate", token: midToken.address
        });
        return;
      }
    }
    const requiredProfitWeth = scannerMinimumProfitWeth + discoveredApprovalReserve;
    if (gross <= feeEstimate.reserve + requiredProfitWeth ||
        gross <= gasCostBase + requiredProfitWeth) {
      stats.rejectedAfterGas++;
      return;
    }
    const net = gross - gasCostBase - discoveredApprovalReserve;
    if (net > 0n) {
      // Final freshness gate: fee estimation takes time, so confirm the quotes
      // used for this candidate are still within maxQuoteAgeBlocks.
      const headAtAccept = await provider.getBlockNumber();
      if (headAtAccept - quoteBlock > MAX_QUOTE_AGE_BLOCKS) {
        stats.staleQuoteRejections = (stats.staleQuoteRejections ?? 0) + 1;
        return;
      }
      stats.profitableIndicative++;
      rows.push({
        block: quoteBlock, base: amounts.token, intermediate: midName, newlyDiscovered: Boolean(midToken.discoveryOnly), amountIn: amountText,
        buyVenue: buy.name, buyType: buy.type, buyFee,
        sellVenue: sell.name, sellType: sell.type, sellFee,
        buyRouter: buy.router,
        sellRouter: sell.router,
        intermediateAddress: midToken.address,
        intermediateDecimals: midToken.decimals,
        executorCompatible: true,
        intermediateOut: ethers.formatUnits(midOut, midToken.decimals),
        intermediateOutRaw: midOut.toString(),
        finalOut: ethers.formatUnits(baseOut, baseToken.decimals),
        finalOutRaw: baseOut.toString(),
        flashPremium: ethers.formatUnits(premium, baseToken.decimals),
        flashLoanPremiumBps: premiumBps.toString(),
        grossProfit: ethers.formatUnits(gross, baseToken.decimals),
        estimatedGasCost: ethers.formatUnits(gasCostBase, baseToken.decimals),
        estimatedL2GasCost: ethers.formatUnits(l2GasCostBase, baseToken.decimals),
        estimatedL1DataFee: ethers.formatUnits(l1DataFeeBase, baseToken.decimals),
        estimatedDiscoveredTokenApprovalReserve: ethers.formatUnits(discoveredApprovalReserve, baseToken.decimals),
        measuredExecutorGas: feeEstimate.gas.toString(),
        transactionGasLimitWith20PercentHeadroom: feeEstimate.gasLimit.toString(),
        bufferedGasReserve: ethers.formatUnits(feeEstimate.reserve, baseToken.decimals),
        exactExecutorCalldataL1Fee: true,
        l1DataFeeIncluded: true,
        estimatedNetProfit: ethers.formatUnits(net, baseToken.decimals),
        estimatedNetProfitRaw: net.toString(),
        gasPriceWei: feeEstimate.gasPriceCap.toString(),
        gasAdjusted: true,
        routeSpecificGasEstimate: true,
        quoteBlock,
        executionStatus: "requires_executor_validation",
        note: "Executor-compatible route only; not execution-ready until on-chain token/router approvals, fresh quotes, full gas accounting, and exact transaction simulation all pass."
      });
    }
  });

  stats.routeQuoteStageDurationMs = Date.now() - routeQuoteStartedAt;
  console.log("Route-quote stage: " + JSON.stringify({
    durationMs: stats.routeQuoteStageDurationMs,
    tasks: tasks.length,
    routeQuotesAttempted: stats.routeQuotesAttempted,
    quoteFailures: stats.quoteFailures
  }));

  // REPORT-ONLY three-hop discovery. These rows are deliberately kept out of
  // "candidates" and "discoveryOnlyCandidates", which are the only executor inputs.
  // No multi-hop route is represented as net-profitable: gas/L1/executor costs are
  // not estimated for this unsupported path shape.
  const threeHopDiscoveryCandidates = [];
  const threeHopStats = { routesTested: 0, quoteFailures: 0, grossPositiveAfterFlashPremium: 0 };
  // Three-hop triangles are report-only and never executor candidates.
  // Keep the full discovery implementation available on demand, but exclude
  // this expensive diagnostic pass from the time-critical two-hop scan.
  const enableThreeHopDiscovery = process.env.ENABLE_THREE_HOP_DISCOVERY === "true";
  const triangleTokens = enableThreeHopDiscovery
    ? ["USDC", "USDbC", "cbETH", "AERO"]
        .filter(name => allTokens[name] && name !== "WETH")
        .map(name => [name, allTokens[name]])
    : [];
  // Include Slipstream in the report-only triangle pass. It remains
  // discovery-only here: the executor still accepts only its audited two-swap path.
  const triangleVenues = scanVenues.filter(v => ["v2", "v3", "aerodrome", "slipstream"].includes(v.type));
  const triangleAmounts = ["0.001", "0.01", "0.1"]
    .filter(x => x === "0.001" || x === "0.01" || x === "0.1");
  const triangleTasks = [];
  for (const [nameA, tokenA] of triangleTokens) {
    for (const [nameB, tokenB] of triangleTokens) {
      if (nameA === nameB || tokenA.address.toLowerCase() === tokenB.address.toLowerCase()) continue;
      for (const amountText of triangleAmounts) {
        const amountIn = parse(amountText, cfg.tokens.WETH.decimals);
        for (const venueA of triangleVenues) for (const venueB of triangleVenues) for (const venueC of triangleVenues) {
          triangleTasks.push({ nameA, tokenA, nameB, tokenB, amountText, amountIn, venueA, venueB, venueC });
        }
      }
    }
  }
  // Reuse the Aave reserve snapshot captured for the primary scan; this is a
  // read-only quote pass and never creates executor candidates.
  const reserveBalanceForDiscovery = await new ethers.Contract(
    cfg.tokens.WETH.address, AAVE_RESERVE_ABI, provider
  ).balanceOf(wethAToken, { blockTag: block });
  // Spread report-only triangle discovery across the same rotating scan batches
  // as discovered-token coverage. Every triangle combination is still checked
  // over three scan runs, while each individual run does only one-third of the work.
  const triangleBatchTasks = triangleTasks.filter((_, index) =>
    index % DISCOVERED_TOKEN_BATCHES === discoveredBatchIndex);
  console.log(`Three-hop discovery batch ${discoveredBatchIndex + 1}/${DISCOVERED_TOKEN_BATCHES}: ${triangleBatchTasks.length}/${triangleTasks.length} routes this run.`);
  await runBounded(triangleBatchTasks, Math.min(3, SCAN_CONCURRENCY), async task => {
    threeHopStats.routesTested++;
    if (task.amountIn > reserveBalanceForDiscovery) return;
    const feeA = feeOptions(task.venueA)[0];
    const feeB = feeOptions(task.venueB)[0];
    const feeC = feeOptions(task.venueC)[0];
    const outA = await cachedQuote(task.venueA, cfg.tokens.WETH, task.tokenA, task.amountIn, feeA, block);
    if (!outA || outA === 0n) { threeHopStats.quoteFailures++; return; }
    const outB = await cachedQuote(task.venueB, task.tokenA, task.tokenB, outA, feeB, block);
    if (!outB || outB === 0n) { threeHopStats.quoteFailures++; return; }
    const outC = await cachedQuote(task.venueC, task.tokenB, cfg.tokens.WETH, outB, feeC, block);
    if (!outC || outC === 0n) { threeHopStats.quoteFailures++; return; }
    const premium = task.amountIn * premiumBps / 10000n;
    const gross = outC - task.amountIn - premium;
    if (gross <= scannerMinimumProfitWeth) return;
    threeHopStats.grossPositiveAfterFlashPremium++;
    stats.grossPositiveThreeHop++;
    if (threeHopDiscoveryCandidates.length < 100) threeHopDiscoveryCandidates.push({
      block, routeHops: 3, route: ["WETH", task.nameA, task.nameB, "WETH"],
      amountIn: task.amountText,
      venues: [task.venueA.name, task.venueB.name, task.venueC.name],
      venueTypes: [task.venueA.type, task.venueB.type, task.venueC.type],
      fees: [feeA, feeB, feeC],
      grossSurplusAfterFlashPremium: ethers.formatUnits(gross, cfg.tokens.WETH.decimals),
      estimatedNetProfit: null, gasAdjusted: false, l1DataFeeIncluded: false,
      executorCompatible: false, executionStatus: "discovery_only",
      note: "Positive quoted surplus after flash-loan premium only. Three-hop route is not supported by the executor; gas, L1 data fee, price impact under execution, and transaction simulation are not included. Not a profitable/executable signal."
    });
  });

  // Only two-swap buy/sell routes are eligible for executor consideration. Three-hop routes above remain report-only discovery.

  rows.sort((a,b) => {
    const av = ethers.parseUnits(a.estimatedNetProfit, cfg.tokens[a.base].decimals);
    const bv = ethers.parseUnits(b.estimatedNetProfit, cfg.tokens[b.base].decimals);
    return av === bv ? 0 : (av > bv ? -1 : 1);
  });
  // Remove equivalent duplicate routes (same intermediate token, venues and
  // fee tiers at different trade sizes). Rows are already sorted by net profit,
  // so the first row per route identity is the best valid one.
  const bestByRoute = new Map();
  for (const r of rows) {
    const key = [r.intermediateAddress.toLowerCase(), r.buyVenue, feeKey(r.buyFee), r.sellVenue, feeKey(r.sellFee)].join(":");
    if (!bestByRoute.has(key)) bestByRoute.set(key, r);
  }
  rows.splice(0, rows.length, ...bestByRoute.values());
  const output = {
    chainId: cfg.chainId, block, checkedAt: new Date().toISOString(),
    flashLoanPremiumBps: premiumBps.toString(),
    gasPriceWei: (feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n).toString(),
    gasLimitEstimate: cfg.gasLimitEstimate,
    stats: { ...stats, executionVenueStatus: Object.fromEntries(executionVenueStatus), feeEstimateFailureKinds, feeEstimateFailureSamples,
      quoteFailureKinds, quoteVenueStats, quoteRetryStats, quoteEndpointStats,
      v4PreflightStats, slipstreamPoolPreflightStats, slipstreamDirectionCooldownSkips, quoteFailureSamples, quoteRpcEndpoints: quoteProviders.length, rpcRatesPerSecondByEndpoint: quoteProviders.map((p, i) => ({ endpoint: quoteEndpointStats[i].endpoint, requestsPerSecond: p.requestsPerSecond })), rpcTransportStats: quoteProviders.map((p, i) => ({ endpoint: quoteEndpointStats[i].endpoint, requests: p.rpcRequestCount, rateLimitWaitMs: p.rateLimitWaitMs })) },
    candidates: rows,
    discoveryOnlyCandidates: discoveryOnlyRows,
    threeHopDiscoveryCandidates,
    threeHopDiscoveryStats: threeHopStats
  };
  fs.writeFileSync("opportunities.json", JSON.stringify(output, null, 2));
  if (rows.length) {
    const top = rows.slice(0, 5).map(r =>
      r.base + " " + r.amountIn + " | " + r.buyVenue + " -> " + r.sellVenue + " | estimated net: " + r.estimatedNetProfit
    ).join("\n");
    await notifyTelegram(`FlashArb scanner: ${rows.length} candidate(s) at block ${block}\n\n${top}\n\nQuotes are indicative only. NOT EXECUTABLE / NOT GUARANTEED.`);
  }
  console.log(`Scanned block ${block}. ${rows.length} preliminary candidate(s) written to opportunities.json`);
  const executorCompatibleCount = rows.filter(r => r.executorCompatible).length;
  const discoveryOnlyCount = discoveryOnlyRows.length;
  console.log(`Candidate status: ${executorCompatibleCount} two-swap executor-compatible pending validation; ${discoveryOnlyCount} two-swap discovery-only (unsupported venue combinations).`);
  for (const r of rows.slice(0, 20)) console.log(r.base + " " + r.amountIn + " | " + r.buyVenue + " -> " + r.sellVenue + " | net=" + r.estimatedNetProfit);
  console.log("Scan diagnostics:", JSON.stringify({ ...stats, feeEstimateFailureKinds, feeEstimateFailureSamples,
    quoteFailureKinds, quoteVenueStats, quoteRetryStats, quoteEndpointStats,
    v4PreflightStats, slipstreamPoolPreflightStats, quoteFailureSamples, quoteRpcEndpoints: quoteProviders.length, rpcRatesPerSecondByEndpoint: quoteProviders.map((p, i) => ({ endpoint: quoteEndpointStats[i].endpoint, requestsPerSecond: p.requestsPerSecond })), rpcTransportStats: quoteProviders.map((p, i) => ({ endpoint: quoteEndpointStats[i].endpoint, requests: p.rpcRequestCount, rateLimitWaitMs: p.rateLimitWaitMs })) }));
  if (!rows.length) console.log("No executor-compatible candidates passed Aave premium, estimated L2 + L1 fees, and minimum-profit filters.");
}
main().catch(e => { console.error(e); process.exitCode = 1; });
