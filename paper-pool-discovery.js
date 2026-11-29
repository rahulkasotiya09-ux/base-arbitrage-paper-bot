import "dotenv/config";
import fs from "node:fs";
import { ethers } from "ethers";

// Research-only Base pool universe. This file never writes the live watchlist,
// opportunities.json, submits transactions, or feeds executor.js.
const CHAIN_ID = 8453;
const OUTPUT = new URL("./paper-pool-universe.json", import.meta.url);
const PAGE_LIMIT = Math.max(1, Math.min(20, Number(process.env.PAPER_DISCOVERY_PAGES ?? 10)));
const POOL_LIMIT = Math.max(100, Math.min(5000, Number(process.env.PAPER_POOL_LIMIT ?? 2000)));
const LIQUIDITY_FLOOR = Math.max(0, Number(process.env.PAPER_MIN_LIQUIDITY_USD ?? 100));
const VOLUME_FLOOR = Math.max(0, Number(process.env.PAPER_MIN_VOLUME_24H_USD ?? 50));
const RPC_URLS = [...new Set([
  process.env.RPC_URL,
  ...(process.env.RPC_FALLBACK_URLS ?? "").split(","),
  "https://base-rpc.publicnode.com",
  "https://mainnet.base.org",
  "https://base.llamarpc.com"
].filter(Boolean))];
const providers = RPC_URLS.map(url => new ethers.JsonRpcProvider(url, CHAIN_ID, { staticNetwork: true }));
const providerStats = RPC_URLS.map(url => ({ endpoint: new URL(url).hostname, attempts: 0, successes: 0, failures: 0 }));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchJson(url, headers = {}) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
      if (!response.ok) {
        const error = new Error("HTTP " + response.status);
        if (response.status !== 429 && response.status < 500) throw error;
        lastError = error;
        const retryAfter = Number(response.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(20000, retryAfter * 1000) : Math.min(15000, 1000 * (2 ** attempt)));
        continue;
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 5) await sleep(Math.min(10000, 750 * (2 ** attempt)));
    }
  }
  throw lastError ?? new Error("HTTP request failed");
}

async function readMetadata(address) {
  const iface = new ethers.Interface([
    "function symbol() view returns (string)",
    "function decimals() view returns (uint8)"
  ]);
  const selector = [iface.encodeFunctionData("symbol"), iface.encodeFunctionData("decimals")];
  let lastError;
  for (let i = 0; i < providers.length; i++) {
    const p = (i + providerStats.length) % providers.length;
    const stat = providerStats[p];
    stat.attempts++;
    try {
      const code = await providers[p].getCode(address);
      if (code === "0x") return { ok: false, reason: "no_contract_code" };
      const [symbolRaw, decimalsRaw] = await Promise.all([
        providers[p].call({ to: address, data: selector[0] }),
        providers[p].call({ to: address, data: selector[1] })
      ]);
      const symbol = iface.decodeFunctionResult("symbol", symbolRaw)[0];
      const decimals = Number(iface.decodeFunctionResult("decimals", decimalsRaw)[0]);
      if (!/^[A-Za-z0-9._-]{1,32}$/.test(symbol)) return { ok: false, reason: "invalid_symbol" };
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return { ok: false, reason: "invalid_decimals" };
      stat.successes++;
      return { ok: true, symbol, decimals, metadataRpc: stat.endpoint };
    } catch (error) {
      stat.failures++;
      lastError = error;
    }
  }
  return { ok: false, reason: "rpc_unavailable_or_metadata_call_failed",
    detail: String(lastError?.shortMessage ?? lastError?.message ?? lastError).slice(0, 180) };
}

async function main() {
  const network = await providers[0].getNetwork();
  if (Number(network.chainId) !== CHAIN_ID) throw new Error("Primary research RPC is not Base Mainnet");
  const pools = new Map();
  const dexCounts = Object.create(null);
  const sourceStats = { geckoPagesSucceeded: 0, geckoPagesFailed: 0, poolsSeen: 0,
    dexscreenerProfiles: 0, dexscreenerBoosts: 0, metadataSuccess: 0, metadataFailure: 0 };
  const headers = { Accept: "application/json;version=20230302" };

  // GeckoTerminal's paginated Base new-pools feed provides pool addresses,
  // DEX identifiers, token relationships, liquidity and 24h volume.
  for (let page = 1; page <= PAGE_LIMIT && pools.size < POOL_LIMIT; page++) {
    try {
      const url = "https://api.geckoterminal.com/api/v2/networks/base/new_pools?include=base_token%2Cquote_token%2Cdex&page=" + page;
      const payload = await fetchJson(url, headers);
      sourceStats.geckoPagesSucceeded++;
      const included = new Map((payload.included ?? []).map(x => [x.id, x]));
      for (const item of payload.data ?? []) {
        sourceStats.poolsSeen++;
        const a = item.attributes ?? {};
        const baseId = item.relationships?.base_token?.data?.id;
        const quoteId = item.relationships?.quote_token?.data?.id;
        const base = included.get(baseId)?.attributes ?? {};
        const quote = included.get(quoteId)?.attributes ?? {};
        const address = String(a.address ?? "");
        if (!ethers.isAddress(address) || !ethers.isAddress(base.address ?? "") || !ethers.isAddress(quote.address ?? "")) continue;
        const liquidityUsd = Number(a.reserve_in_usd ?? 0);
        const volume24hUsd = Number(a.volume_usd?.h24 ?? 0);
        if (liquidityUsd < LIQUIDITY_FLOOR || volume24hUsd < VOLUME_FLOOR) continue;
        const dex = String(item.relationships?.dex?.data?.id ?? "unknown");
        dexCounts[dex] = (dexCounts[dex] ?? 0) + 1;
        const key = address.toLowerCase();
        if (!pools.has(key)) pools.set(key, {
          poolAddress: ethers.getAddress(address), dexId: dex,
          baseToken: ethers.getAddress(base.address), baseSymbol: base.name ?? null,
          quoteToken: ethers.getAddress(quote.address), quoteSymbol: quote.name ?? null,
          liquidityUsd, volume24hUsd, poolCreatedAt: a.pool_created_at ?? null,
          source: "geckoterminal_base_new_pools"
        });
        if (pools.size >= POOL_LIMIT) break;
      }
    } catch (error) {
      sourceStats.geckoPagesFailed++;
      console.warn("GeckoTerminal page " + page + " failed: " + error.message);
    }
  }

  // If GeckoTerminal throttles pagination, query DexScreener's Base
  // token-pairs endpoint for configured assets as an independent pool source.
  // These are real pair records; token profiles/boosts remain leads only.
  sourceStats.dexscreenerPairFallbackPools = 0;
  if (sourceStats.geckoPagesFailed > 0) {
    const cfg = JSON.parse(fs.readFileSync(new URL("./config.json", import.meta.url), "utf8"));
    const configuredTokens = [...new Set(Object.values(cfg.tokens ?? {}).map(t => t.address).filter(Boolean))];
    for (const tokenAddress of configuredTokens) {
      try {
        const pairs = await fetchJson("https://api.dexscreener.com/token-pairs/v1/base/" + tokenAddress);
        for (const pair of Array.isArray(pairs) ? pairs : []) {
          const base = pair.baseToken ?? {}, quote = pair.quoteToken ?? {};
          const poolAddress = pair.pairAddress;
          if (!ethers.isAddress(poolAddress) || !ethers.isAddress(base.address ?? "") ||
              !ethers.isAddress(quote.address ?? "")) continue;
          const liquidityUsd = Number(pair.liquidity?.usd ?? 0);
          const volume24hUsd = Number(pair.volume?.h24 ?? 0);
          if (liquidityUsd < LIQUIDITY_FLOOR || volume24hUsd < VOLUME_FLOOR) continue;
          const dex = String(pair.dexId ?? "unknown").toLowerCase();
          const key = poolAddress.toLowerCase();
          if (!pools.has(key)) {
            pools.set(key, {
              poolAddress: ethers.getAddress(poolAddress), dexId: dex,
              baseToken: ethers.getAddress(base.address), baseSymbol: base.symbol ?? null,
              quoteToken: ethers.getAddress(quote.address), quoteSymbol: quote.symbol ?? null,
              liquidityUsd, volume24hUsd, poolCreatedAt: pair.pairCreatedAt ?? null,
              source: "dexscreener_token_pairs_fallback"
            });
            dexCounts[dex] = (dexCounts[dex] ?? 0) + 1;
            sourceStats.dexscreenerPairFallbackPools++;
          }
          if (pools.size >= POOL_LIMIT) break;
        }
      } catch (error) {
        console.warn("DexScreener pair fallback failed for " + tokenAddress + ": " + error.message);
      }
      if (pools.size >= POOL_LIMIT) break;
      await sleep(250);
    }
  }

  // DexScreener's public Base profile/boost feeds add tokens that may not be
  // present in the first pages of the new-pools feed. They are recorded as
  // token leads only; no pool is fabricated from a token profile.
  const tokenLeads = new Map();
  const feeds = [
    ["profiles", "https://api.dexscreener.com/token-profiles/latest/v1"],
    ["latestBoosts", "https://api.dexscreener.com/token-boosts/latest/v1"],
    ["topBoosts", "https://api.dexscreener.com/token-boosts/top/v1"]
  ];
  for (const [source, url] of feeds) {
    try {
      const payload = await fetchJson(url);
      for (const item of Array.isArray(payload) ? payload : []) {
        if (String(item.chainId ?? "").toLowerCase() !== "base" || !ethers.isAddress(item.tokenAddress ?? "")) continue;
        tokenLeads.set(item.tokenAddress.toLowerCase(), { address: ethers.getAddress(item.tokenAddress), source });
        if (source === "profiles") sourceStats.dexscreenerProfiles++;
        else sourceStats.dexscreenerBoosts++;
      }
    } catch (error) {
      console.warn("DexScreener " + source + " feed failed: " + error.message);
    }
  }

  // Validate metadata independently for both pool assets and feed-only leads.
  // A successful metadata read is NOT a security approval or route admission.
  const addresses = [...new Set([
    ...[...pools.values()].flatMap(p => [p.baseToken, p.quoteToken]),
    ...[...tokenLeads.values()].map(t => t.address)
  ].map(a => a.toLowerCase()))];
  const metadata = Object.create(null);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, addresses.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= addresses.length) return;
      const address = ethers.getAddress(addresses[index]);
      metadata[address.toLowerCase()] = await readMetadata(address);
      if (metadata[address.toLowerCase()].ok) sourceStats.metadataSuccess++;
      else sourceStats.metadataFailure++;
    }
  });
  await Promise.all(workers);

  const poolRows = [...pools.values()].map(pool => ({
    ...pool,
    baseMetadata: metadata[pool.baseToken.toLowerCase()] ?? { ok: false, reason: "not_checked" },
    quoteMetadata: metadata[pool.quoteToken.toLowerCase()] ?? { ok: false, reason: "not_checked" },
    securityStatus: "NOT_CHECKED_REPORT_ONLY",
    executionEligible: false
  })).sort((a, b) => b.liquidityUsd - a.liquidityUsd);

  const report = {
    chainId: CHAIN_ID, generatedAt: new Date().toISOString(),
    mode: "PAPER_DISCOVERY_ONLY_NO_EXECUTION",
    limits: { pageLimit: PAGE_LIMIT, poolLimit: POOL_LIMIT, minLiquidityUsd: LIQUIDITY_FLOOR, minVolume24hUsd: VOLUME_FLOOR },
    sourceStats, rpcProviderStats: providerStats, dexPoolCounts: dexCounts,
    pools: poolRows,
    tokenLeads: [...tokenLeads.values()].map(token => ({
      ...token, metadata: metadata[token.address.toLowerCase()] ?? { ok: false, reason: "not_checked" },
      securityStatus: "NOT_CHECKED_REPORT_ONLY", executionEligible: false
    }))
  };
  fs.writeFileSync(OUTPUT, JSON.stringify(report, null, 2));
  console.log("Paper pool universe: " + poolRows.length + " pools across " + Object.keys(dexCounts).length + " DEX IDs.");
  console.log("Token leads: " + tokenLeads.size + "; metadata ok/fail: " +
    sourceStats.metadataSuccess + "/" + sourceStats.metadataFailure);
  console.log("DEX counts: " + JSON.stringify(dexCounts));
  console.log("Wrote paper-pool-universe.json; every row is explicitly non-executable.");
}

main().catch(error => {
  console.error("Paper discovery failed:", error.message);
  fs.writeFileSync(OUTPUT, JSON.stringify({
    chainId: CHAIN_ID, generatedAt: new Date().toISOString(),
    mode: "PAPER_DISCOVERY_ONLY_NO_EXECUTION", pools: [], tokenLeads: [],
    fatalError: error.message
  }, null, 2));
  process.exitCode = 1;
});
