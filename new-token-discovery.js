import "dotenv/config";
import fs from "node:fs";
import { ethers } from "ethers";

const OUT = new URL("./new-token-watchlist.json", import.meta.url);
const configuredRpc = process.env.RPC_URL || "https://mainnet.base.org";
const fallbackRpcUrls = (process.env.RPC_FALLBACK_URLS ?? "https://base-rpc.publicnode.com")
  .split(",").map(url => url.trim()).filter(Boolean);
const rpcUrls = [...new Set([configuredRpc, ...fallbackRpcUrls])];
const CHAIN_ID = 8453;
const MAX_CANDIDATES = 450;
// HTTP indexer fan-out and on-chain metadata RPCs have independent limits.
const configuredHttpConcurrency = Number(process.env.HTTP_DISCOVERY_CONCURRENCY ?? process.env.DISCOVERY_CONCURRENCY ?? 12);
const HTTP_DISCOVERY_CONCURRENCY = Number.isInteger(configuredHttpConcurrency)
  ? Math.max(1, Math.min(24, configuredHttpConcurrency)) : 12;
const configuredRpcConcurrency = Number(process.env.RPC_DISCOVERY_CONCURRENCY ?? 3);
const RPC_DISCOVERY_CONCURRENCY = Number.isInteger(configuredRpcConcurrency)
  ? Math.max(1, Math.min(8, configuredRpcConcurrency)) : 3;
let activeMetadataCalls = 0;
const metadataWaiters = [];
const metadataCache = new Map();
async function withMetadataRpcSlot(fn) {
  if (activeMetadataCalls >= RPC_DISCOVERY_CONCURRENCY) {
    await new Promise(resolve => metadataWaiters.push(resolve));
  }
  activeMetadataCalls++;
  try { return await fn(); }
  finally {
    activeMetadataCalls--;
    metadataWaiters.shift()?.();
  }
}
// The public Base new-pools endpoint exposes ten usable pages; page 11 returns
// HTTP 401. Stop at the known public boundary instead of making a doomed request.
const GECKO_NEW_POOL_PAGES = 10;
const known = new Set([
  "0x4200000000000000000000000000000000000006",
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22",
  "0x04c0599ae5a44757c0af6f9ec3b93da8976c150a",
  "0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452",
  "0x6bb7a212910682dcfdbd5bcbb3e28fb4e8da10ee",
  "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",
  "0x940181a94a35a4569e4529a3cdfb74e38fd98631",
  "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf"
]);
const providers = rpcUrls.map(url => new ethers.JsonRpcProvider(url, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 }));
let providerCursor = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isRetryableRpcError(error) {
  const message = String(error?.shortMessage ?? error?.reason ?? error?.message ?? error).toLowerCase();
  return /429|rate.?limit|too many requests|timeout|timed out|econnreset|econnrefused|network error|socket|502|503|504|server error/.test(message);
}

// DexScreener's shared public API quota applies across feeds and token-pair
// lookups. Pace every request globally and retry 429/5xx responses instead of
// silently dropping candidates when parallel workers hit the same rate window.
const DEX_REQUESTS_PER_SECOND = Number(process.env.DEXSCREENER_REQUESTS_PER_SECOND ?? 4);
const DEX_REQUEST_INTERVAL_MS = 1000 / (Number.isFinite(DEX_REQUESTS_PER_SECOND)
  ? Math.max(1, Math.min(8, DEX_REQUESTS_PER_SECOND)) : 4);
let nextDexRequestAt = 0;
let dexRequestQueue = Promise.resolve();
async function waitForDexRequestSlot() {
  let release;
  const turn = new Promise(resolve => { release = resolve; });
  const previous = dexRequestQueue;
  dexRequestQueue = turn;
  await previous;
  const now = Date.now();
  const delay = Math.max(0, nextDexRequestAt - now);
  nextDexRequestAt = Math.max(now, nextDexRequestAt) + DEX_REQUEST_INTERVAL_MS;
  release();
  if (delay > 0) await sleep(delay);
}
async function getJson(url, headers = {}, maxAttempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      if (/api\.dexscreener\.com/i.test(url)) await waitForDexRequestSlot();
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
      if (response.ok) return await response.json();
      lastError = new Error("HTTP " + response.status + " from " + url);
      if (response.status !== 429 && response.status < 500) throw lastError;
      const retryAfter = response.headers.get("retry-after");
      const retryMs = retryAfter && Number.isFinite(Number(retryAfter))
        ? Number(retryAfter) * 1000
        : retryAfter ? Math.max(0, Date.parse(retryAfter) - Date.now()) : 0;
      const backoff = Math.min(12000, 1000 * (2 ** attempt));
      const delay = Math.max(backoff, retryMs);
      nextDexRequestAt = Math.max(nextDexRequestAt, Date.now() + delay);
      if (attempt + 1 < maxAttempts) await sleep(delay + 150);
    } catch (error) {
      lastError = error;
      if (/HTTP \d+ from/.test(String(error.message)) ||
          attempt + 1 >= maxAttempts) break;
      await sleep(Math.min(12000, 750 * (2 ** attempt)) + 150);
    }
  }
  throw lastError ?? new Error("DexScreener request failed");
}

// GeckoTerminal's public API responds with 429 when pages are fetched in a
// burst. Honour Retry-After (seconds or HTTP date), then use bounded exponential
// backoff for rate limits and transient 5xx/network errors.
const geckoRetryStats = { retries: 0, rateLimitRetries: 0, pagesFailed: 0 };
async function getGeckoJson(url, headers = {}, maxAttempts = 5) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
      if (response.ok) return await response.json();
      const error = new Error("HTTP " + response.status + " from " + url);
      if (response.status !== 429 && response.status < 500) throw error;
      lastError = error;
      if (response.status === 429) geckoRetryStats.rateLimitRetries++;
      if (attempt + 1 >= maxAttempts) break;
      const retryAfter = response.headers.get("retry-after");
      const retrySeconds = retryAfter && Number.isFinite(Number(retryAfter))
        ? Number(retryAfter) * 1000
        : retryAfter ? Math.max(0, Date.parse(retryAfter) - Date.now()) : 0;
      const backoff = Math.min(15000, 1000 * (2 ** attempt));
      await sleep(Math.max(backoff, retrySeconds) + 200);
      geckoRetryStats.retries++;
    } catch (error) {
      lastError = error;
      if (/HTTP \d+ from/.test(String(error.message)) ||
          attempt + 1 >= maxAttempts) break;
      await sleep(Math.min(15000, 1000 * (2 ** attempt)) + 200);
      geckoRetryStats.retries++;
    }
  }
  throw lastError ?? new Error("GeckoTerminal request failed");
}

async function metadata(address) {
  const key = address.toLowerCase();
  if (metadataCache.has(key)) return metadataCache.get(key);
  const pending = withMetadataRpcSlot(async () => {
  const first = providerCursor++ % providers.length;
  const order = Array.from({length: providers.length}, (_, i) => (first + i) % providers.length);
  let lastError;
  for (let attempt = 0; attempt < order.length; attempt++) {
    const activeProvider = providers[order[attempt]];
    try {
      if (await activeProvider.getCode(address) === "0x") return { failureReason: "no_contract_code" };
      const token = new ethers.Contract(address, [
        "function symbol() view returns (string)",
        "function decimals() view returns (uint8)"
      ], activeProvider);
      const [symbol, decimals] = await Promise.all([token.symbol(), token.decimals()]);
      if (!/^[A-Za-z0-9._-]{1,20}$/.test(symbol)) return { failureReason: "invalid_or_unreadable_symbol" };
      if (!Number.isInteger(Number(decimals)) || Number(decimals) > 36) return { failureReason: "invalid_decimals" };
      return { symbol, decimals: Number(decimals) };
    } catch (error) {
      lastError = error;
      if (!isRetryableRpcError(error) || attempt + 1 >= order.length) break;
      await sleep(200 * (attempt + 1));
    }
  }
  return { failureReason: isRetryableRpcError(lastError)
    ? "rpc_or_provider_error" : "metadata_call_reverted_or_malformed" };
  });
  metadataCache.set(key, pending);
  pending.catch(() => metadataCache.delete(key));
  return pending;
}

function addCandidate(map, address, source) {
  if (!ethers.isAddress(address) || address.toLowerCase() === ethers.ZeroAddress.toLowerCase()) return;
  const normalized = ethers.getAddress(address);
  const key = normalized.toLowerCase();
  if (known.has(key)) return;
  if (!map.has(key)) map.set(key, { address: normalized, sources: new Set() });
  map.get(key).sources.add(source);
}

async function main() {
  const discoveryStartedAt = Date.now();
  let network;
  let networkError;
  for (const activeProvider of providers) {
    try {
      network = await activeProvider.getNetwork();
      if (Number(network.chainId) === CHAIN_ID) break;
      throw new Error("Discovery RPC is not Base Mainnet");
    } catch (error) { networkError = error; }
  }
  if (!network || Number(network.chainId) !== CHAIN_ID) {
    throw new Error("No configured discovery RPC is healthy on Base Mainnet: " +
      String(networkError?.shortMessage ?? networkError?.message ?? networkError));
  }

  const candidateMap = new Map();
  // Keep GeckoTerminal's own token metadata as a fallback. A token can have a
  // real, liquid Base pool even when DexScreener's token-pairs endpoint has not
  // indexed that pool yet; the scanner will independently verify WETH routes.
  const geckoTokenMetadata = new Map();
  const diagnostics = {
    profilesReturned: 0,
    profileBaseCandidates: 0,
    latestBoostsReturned: 0,
    topBoostsReturned: 0,
    takeoverProfilesReturned: 0,
    geckoPagesSucceeded: 0,
    geckoPoolsReturned: 0,
    geckoBasePools: 0,
    geckoPoolsPassingMarketFilters: 0,
    geckoTokenCandidates: 0,
    securityChecksPassed: 0,
    securityChecksRejected: 0,
    securityRejectionReasons: Object.create(null)
  };

  // DexScreener profile/boost lists are global promotional feeds, not complete chain-wide token feeds.
  const feeds = [
    ["profiles", "https://api.dexscreener.com/token-profiles/latest/v1"],
    ["latestBoosts", "https://api.dexscreener.com/token-boosts/latest/v1"],
    ["topBoosts", "https://api.dexscreener.com/token-boosts/top/v1"],
    ["takeovers", "https://api.dexscreener.com/community-takeovers/latest/v1"]
  ];

  await Promise.all(feeds.map(async ([source, url]) => {
    try {
      const response = await getJson(url);
      const list = Array.isArray(response) ? response : [];
      if (source === "profiles") diagnostics.profilesReturned = list.length;
      if (source === "latestBoosts") diagnostics.latestBoostsReturned = list.length;
      if (source === "topBoosts") diagnostics.topBoostsReturned = list.length;
      if (source === "takeovers") diagnostics.takeoverProfilesReturned = list.length;

      for (const item of list) {
        if (String(item.chainId ?? "").toLowerCase() !== "base") continue;
        addCandidate(candidateMap, item.tokenAddress, source);
      }
    } catch (error) {
      console.warn("Discovery feed " + source + " unavailable: " + error.message);
    }
  }));
  diagnostics.profileBaseCandidates = [...candidateMap.values()]
    .filter(item => item.sources.has("profiles")).length;

  // GeckoTerminal's Base new-pools feed discovers actual newly created pools,
  // rather than relying only on DexScreener's small global promotional lists.
  const geckoHeaders = { Accept: "application/json;version=20230203" };
  for (let page = 1; page <= GECKO_NEW_POOL_PAGES; page++) {
    try {
      const url = "https://api.geckoterminal.com/api/v2/networks/base/new_pools?include=base_token%2Cquote_token%2Cdex&page=" + page;
      const response = await getGeckoJson(url, geckoHeaders);
      // Keep page requests below the public API's burst threshold.
      if (page < GECKO_NEW_POOL_PAGES) await sleep(2200);
      diagnostics.geckoPagesSucceeded++;
      const pools = Array.isArray(response.data) ? response.data : [];
      diagnostics.geckoPoolsReturned += pools.length;
      const included = new Map((Array.isArray(response.included) ? response.included : [])
        .filter(item => item.type === "token")
        .map(item => [item.id, item.attributes ?? {}]));

      for (const pool of pools) {
        const attrs = pool.attributes ?? {};
        const baseId = pool.relationships?.base_token?.data?.id;
        const quoteId = pool.relationships?.quote_token?.data?.id;
        const baseToken = included.get(baseId);
        const quoteToken = included.get(quoteId);
        const createdAt = Date.parse(attrs.pool_created_at ?? "");
        const ageMs = Date.now() - createdAt;
        const liquidity = Number(attrs.reserve_in_usd ?? 0);
        const volume24h = Number(attrs.volume_usd?.h24 ?? 0);
        const rememberGeckoToken = token => {
          if (!token?.address || !ethers.isAddress(token.address) ||
              token.address.toLowerCase() === ethers.ZeroAddress.toLowerCase() ||
              !/^[A-Za-z0-9._-]{1,20}$/.test(String(token.symbol ?? "")) ||
              !Number.isInteger(Number(token.decimals)) || Number(token.decimals) > 36) return;
          const tokenKey = token.address.toLowerCase();
          const prior = geckoTokenMetadata.get(tokenKey);
          if (!prior || liquidity > prior.liquidityUsd) geckoTokenMetadata.set(tokenKey, {
            symbol: String(token.symbol), decimals: Number(token.decimals),
            liquidityUsd: liquidity, volume24hUsd: volume24h,
            poolCreatedAt: attrs.pool_created_at ?? null,
            poolAddress: attrs.address ?? null,
            dexId: pool.relationships?.dex?.data?.id ?? "geckoterminal"
          });
        };
        rememberGeckoToken(baseToken);
        rememberGeckoToken(quoteToken);

        if (String(pool.id ?? "").toLowerCase().startsWith("base_")) diagnostics.geckoBasePools++;
        if (!(liquidity > 0)) continue;

        diagnostics.geckoPoolsPassingMarketFilters++;
        const before = candidateMap.size;
        if (baseToken?.address) addCandidate(candidateMap, baseToken.address, "geckoNewPools");
        if (quoteToken?.address) addCandidate(candidateMap, quoteToken.address, "geckoNewPools");
        diagnostics.geckoTokenCandidates += candidateMap.size - before;
      }
    } catch (error) {
      geckoRetryStats.pagesFailed++;
      console.warn("GeckoTerminal Base new-pools page " + page + " unavailable after retries: " + error.message);
      // GeckoTerminal may deny pages beyond the public pagination window (401).
      // Stop this feed on authorization failure; later pages will fail identically.
      // Other discovery feeds and all already collected Gecko pages remain intact.
      if (/HTTP 401 from https:\/\/api\.geckoterminal\.com/i.test(String(error.message))) {
        diagnostics.geckoPaginationStoppedAt = page;
        break;
      }
    }
  }
  diagnostics.geckoPageRetries = geckoRetryStats.retries;
  diagnostics.geckoRateLimitRetries = geckoRetryStats.rateLimitRetries;
  diagnostics.geckoPagesFailed = geckoRetryStats.pagesFailed;

  const candidates = [...candidateMap.values()].slice(0, MAX_CANDIDATES);
  let pairRequests = 0;
  let pairRequestErrors = 0;
  let pairLookupsSkippedGeckoFallback = 0;
  let pairsReturned = 0;
  let noEligiblePair = 0;
  let metadataFailures = 0;
  const metadataFailureReasons = Object.create(null);
  const found = [];

  async function inspectCandidate(candidate) {
    const address = candidate.address;
    const key = address.toLowerCase();

    try {
      // GeckoTerminal already supplied the token's address, symbol, decimals,
      // pool liquidity and pool identity. A second DexScreener lookup for the
      // same token adds no scanner eligibility: exact Base WETH pools and
      // buy/sell quotes are checked independently by scanner.js. Keep the
      // DexScreener pair lookup for feed-only candidates without Gecko metadata.
      const geckoFallback = geckoTokenMetadata.get(key);
      let pairList = [];
      if (geckoFallback) {
        pairLookupsSkippedGeckoFallback++;
      } else {
        pairRequests++;
        const pairs = await getJson("https://api.dexscreener.com/token-pairs/v1/base/" + address);
        pairList = Array.isArray(pairs) ? pairs : [];
        pairsReturned += pairList.length;
      }
      const eligible = pairList
        .filter(pair => {
          const baseAddress = String(pair.baseToken?.address ?? "").toLowerCase();
          const quoteAddress = String(pair.quoteToken?.address ?? "").toLowerCase();
          const tokenIsInPair = baseAddress === key || quoteAddress === key;
          const otherAddress = baseAddress === key ? quoteAddress : baseAddress;
          const createdAt = Number(pair.pairCreatedAt ?? 0);
          return String(pair.chainId ?? "").toLowerCase() === "base" &&
            tokenIsInPair &&
            ethers.isAddress(otherAddress) &&
            otherAddress !== key &&
            Number(pair.liquidity?.usd ?? 0) > 0;
        })
        .sort((a, b) => Number(b.liquidity?.usd ?? 0) - Number(a.liquidity?.usd ?? 0));

      if (!eligible.length && !geckoFallback) {
        noEligiblePair++;
        return null;
      }

      let meta = eligible.length ? await metadata(address) : null;
      if (meta?.failureReason && !geckoFallback) {
        metadataFailures++;
        metadataFailureReasons[meta.failureReason] = (metadataFailureReasons[meta.failureReason] ?? 0) + 1;
        return null;
      }
      if (!meta || meta.failureReason) {
        if (meta?.failureReason) {
          metadataFailures++;
          metadataFailureReasons[meta.failureReason] = (metadataFailureReasons[meta.failureReason] ?? 0) + 1;
        }
        meta = { symbol: geckoFallback.symbol, decimals: geckoFallback.decimals };
      }
      const pair = eligible[0] ?? null;
      const geckoCreatedAt = geckoFallback?.poolCreatedAt ? Date.parse(geckoFallback.poolCreatedAt) : NaN;
      return {
        symbol: meta.symbol,
        address,
        decimals: meta.decimals,
        pairAddress: pair?.pairAddress ?? geckoFallback?.poolAddress ?? null,
        dexId: pair?.dexId ?? geckoFallback?.dexId ?? "geckoterminal",
        eligiblePoolCount: eligible.length || (geckoFallback ? 1 : 0),
        eligiblePools: eligible.length ? eligible.slice(0, 10).map(p => ({
          pairAddress: p.pairAddress, dexId: p.dexId,
          liquidityUsd: Number(p.liquidity?.usd ?? 0),
          volume24hUsd: Number(p.volume?.h24 ?? 0),
          pairCreatedAt: Number(p.pairCreatedAt ?? 0)
        })) : (geckoFallback ? [{
          pairAddress: geckoFallback.poolAddress, dexId: geckoFallback.dexId,
          liquidityUsd: geckoFallback.liquidityUsd,
          volume24hUsd: geckoFallback.volume24hUsd,
          pairCreatedAt: geckoCreatedAt
        }] : []),
        liquidityUsd: pair ? Number(pair.liquidity.usd) : geckoFallback.liquidityUsd,
        volume24hUsd: pair ? Number(pair.volume.h24 ?? 0) : geckoFallback.volume24hUsd,
        poolAgeMinutes: pair && Number(pair.pairCreatedAt) > 0
          ? Math.floor((Date.now() - Number(pair.pairCreatedAt)) / 60000)
          : Number.isFinite(geckoCreatedAt) ? Math.floor((Date.now() - geckoCreatedAt) / 60000) : null,
        priceUsd: pair?.priceUsd ?? null,
        discoverySources: [...candidate.sources],
        discoveryOnly: false,
        marketFiltersPassed: true
      };
    } catch (error) {
      pairRequestErrors++;
      console.warn("Skipping " + address + ": " + error.message);
      return null;
    }
  }

  let nextIndex = 0;
  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= candidates.length) return;
      const token = await inspectCandidate(candidates[index]);
      if (token) found.push(token);
    }
  }

  await Promise.all(Array.from({ length: HTTP_DISCOVERY_CONCURRENCY }, () => worker()));
  const unique = new Map(found.map(token => [token.address.toLowerCase(), token]));
  const tokens = [...unique.values()].sort((a, b) => b.liquidityUsd - a.liquidityUsd);

  fs.writeFileSync(OUT, JSON.stringify({
    chainId: CHAIN_ID,
    checkedAt: new Date().toISOString(),
    filters: {
      minLiquidityUsd: 0,
      requirement: "positive reported liquidity; executable buy/sell quotes and net-profit calculation are decisive"
    },
    discoverySources: [
      "DexScreener latest profiles",
      "DexScreener latest and top boosts",
      "DexScreener community takeovers",
      "GeckoTerminal Base new pools (first " + GECKO_NEW_POOL_PAGES + " pages)",
      "DexScreener token-pairs: retain up to 10 eligible pools per token"
    ],
    tokenEligibility: "Eligible with positive reported pool liquidity; scanner must obtain executable buy and sell quotes and calculate at least $0.01 net profit after flash premium and estimated fees.",
    executionEnabled: true,
    tokens
  }, null, 2));

  console.log("Token discovery source diagnostics: " + JSON.stringify({
    ...diagnostics,
    uniqueCandidates: candidates.length,
    maxCandidates: MAX_CANDIDATES,
    httpDiscoveryConcurrency: HTTP_DISCOVERY_CONCURRENCY,
    rpcDiscoveryConcurrency: RPC_DISCOVERY_CONCURRENCY,
    dexScreenerRequestsPerSecond: Math.min(8, Math.max(1, DEX_REQUESTS_PER_SECOND)),
    discoveryDurationMs: Date.now() - discoveryStartedAt,
    pairRequests,
    pairRequestErrors,
    pairLookupsSkippedGeckoFallback,
    pairsReturned,
    noEligiblePair,
    metadataFailures,
    metadataFailureReasons
  }));
  console.log("New Base token discovery: " + tokens.length + " market-filtered token(s).");
  for (const token of tokens.slice(0, 20)) {
    console.log(token.symbol + " " + token.address + " | liq=$" + token.liquidityUsd +
      " | vol24h=$" + token.volume24hUsd + " | age=" + token.poolAgeMinutes +
      "m | sources=" + token.discoverySources.join(","));
  }
}

main().catch(error => {
  console.error("New-token discovery failed; continuing safely with no new tokens:", error.message);
  fs.writeFileSync(OUT, JSON.stringify({
    chainId: CHAIN_ID,
    checkedAt: new Date().toISOString(),
    executionEnabled: false,
    tokens: [],
    discoveryError: error.message
  }, null, 2));
});
