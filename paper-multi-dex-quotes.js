import "dotenv/config";
import fs from "node:fs";
import { ethers } from "ethers";

const cfg = JSON.parse(fs.readFileSync(new URL("./config.json", import.meta.url), "utf8"));
const universePath = new URL("./paper-pool-universe.json", import.meta.url);
const outputPath = new URL("./paper-quote-results.json", import.meta.url);
const CHAIN_ID = 8453;
const WETH = cfg.tokens.WETH;
const AMOUNTS = (process.env.PAPER_QUOTE_WETH_AMOUNTS ?? "0.001,0.01,0.1").split(",")
  .map(x => x.trim()).filter(x => Number(x) > 0).slice(0, 8);
const MAX_PATHS = Math.max(1, Math.min(5000, Number(process.env.PAPER_MAX_PATHS ?? 100)));
const MAX_RESULTS = Math.max(1, Math.min(500, Number(process.env.PAPER_MAX_RESULTS ?? 100)));
const MIN_PROFIT_USD = 0.010001;
const RPCS = [...new Set([process.env.RPC_URL, ...(process.env.RPC_FALLBACK_URLS ?? "").split(","),
  "https://base-rpc.publicnode.com", "https://mainnet.base.org"].filter(Boolean))];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ABIS = {
  v2: ["function getAmountsOut(uint amountIn,address[] calldata path) view returns (uint[] memory amounts)"],
  v3: ["function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160,uint32,uint256)"],
  aero: ["function getAmountsOut(uint256 amountIn,tuple(address from,address to,bool stable,address factory)[] routes) view returns (uint256[] amounts)"],
  slip: ["function quoteExactInputSingleV3((address tokenIn,address tokenOut,uint256 amountIn,int24 tickSpacing,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160,uint32,uint256)"]
};
const providers = RPCS.map(url => new ethers.JsonRpcProvider(url, CHAIN_ID, { staticNetwork: true }));
const providerStats = RPCS.map(url => ({ host: new URL(url).hostname, ok: 0, failed: 0 }));
const slipstreamDiagnostics = { attempts: 0, successes: 0, failures: 0, samples: [] };
let cursor = 0;

function describeError(error) {
  const candidates = [
    error?.shortMessage, error?.reason, error?.message,
    error?.data, error?.info?.error?.data, error?.error?.data
  ].filter(value => value !== undefined && value !== null);
  return candidates.map(value => typeof value === "string" ? value : JSON.stringify(value))
    .join(" | ").slice(0, 700) || "unknown RPC/contract error";
}

async function callWithFailover(fn) {
  let last;
  for (let n = 0; n < providers.length; n++) {
    const i = (cursor++) % providers.length;
    try {
      const value = await fn(providers[i]);
      providerStats[i].ok++;
      return value;
    } catch (error) {
      providerStats[i].failed++;
      last = error;
      await sleep(100 * (n + 1));
    }
  }
  throw last ?? new Error("All paper quote RPCs failed");
}

function makeGraph(pools) {
  const graph = new Map();
  for (const p of pools) {
    const a = String(p.baseToken ?? "").toLowerCase(), b = String(p.quoteToken ?? "").toLowerCase();
    if (!ethers.isAddress(a) || !ethers.isAddress(b) || a === b ||
        p.baseMetadata?.ok !== true || p.quoteMetadata?.ok !== true) continue;
    for (const [from,to] of [[a,b],[b,a]]) {
      if (!graph.has(from)) graph.set(from, new Set());
      graph.get(from).add(to);
    }
  }
  return graph;
}

function enumeratePaths(graph) {
  const paths = [];
  for (const mid of graph.get(WETH.address.toLowerCase()) ?? []) {
    if (mid === WETH.address.toLowerCase()) continue;
    if ((graph.get(mid) ?? new Set()).has(WETH.address.toLowerCase()))
      paths.push([WETH.address, mid, WETH.address]);
    for (const next of graph.get(mid) ?? []) {
      if (next === WETH.address.toLowerCase() || next === mid) continue;
      if ((graph.get(next) ?? new Set()).has(WETH.address.toLowerCase()))
        paths.push([WETH.address, mid, next, WETH.address]);
      if (paths.length >= MAX_PATHS) return paths;
    }
  }
  return paths.slice(0, MAX_PATHS);
}

function tokenInfo(address, metadata) {
  const m = metadata[address.toLowerCase()];
  if (!m?.ok) return null;
  return { address: ethers.getAddress(address), decimals: m.decimals, symbol: m.symbol };
}

async function quoteOnVenue(venue, tokenIn, tokenOut, amount, blockTag) {
  const call = async provider => {
    if (venue.type === "v2") {
      const c = new ethers.Contract(venue.router, ABIS.v2, provider);
      const a = await c.getAmountsOut(amount, [tokenIn.address, tokenOut.address], { blockTag });
      return { amountOut: a[1], gasEstimate: null };
    }
    if (venue.type === "v3") {
      const c = new ethers.Contract(venue.quoter, ABIS.v3, provider);
      let best = null;
      for (const fee of venue.fees ?? []) {
        try {
          const r = await c.quoteExactInputSingle.staticCall({
            tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn: amount,
            fee, sqrtPriceLimitX96: 0
          }, { blockTag });
          if (!best || r[0] > best.amountOut) best = { amountOut: r[0], gasEstimate: r[3], fee };
        } catch {}
      }
      if (!best) throw new Error("No V3 fee tier returned a quote");
      return best;
    }
    if (venue.type === "aerodrome") {
      const c = new ethers.Contract(venue.router, ABIS.aero, provider);
      let best = null;
      for (const stable of [false, true]) {
        try {
          const r = await c.getAmountsOut(amount, [{
            from: tokenIn.address, to: tokenOut.address, stable, factory: venue.factory
          }], { blockTag });
          if (!best || r[1] > best.amountOut) best = { amountOut: r[1], gasEstimate: null, stable };
        } catch {}
      }
      if (!best) throw new Error("No Aerodrome stable/volatile quote");
      return best;
    }
    if (venue.type === "slipstream") {
      const c = new ethers.Contract(venue.quoter, ABIS.slip, provider);
      let best = null;
      const attempts = [];
      for (const tickSpacing of venue.fees ?? []) {
        slipstreamDiagnostics.attempts++;
        try {
          const r = await c.quoteExactInputSingleV3.staticCall({
            tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn: amount,
            tickSpacing, sqrtPriceLimitX96: 0
          }, { blockTag });
          slipstreamDiagnostics.successes++;
          if (!best || r[0] > best.amountOut) best = { amountOut: r[0], gasEstimate: r[3], tickSpacing };
        } catch (error) {
          slipstreamDiagnostics.failures++;
          const detail = { tickSpacing, tokenIn: tokenIn.address, tokenOut: tokenOut.address,
            amountIn: amount.toString(), error: describeError(error) };
          attempts.push(detail);
          if (slipstreamDiagnostics.samples.length < 100) slipstreamDiagnostics.samples.push(detail);
        }
      }
      if (!best) throw new Error("Slipstream quote failed for all configured tick spacings: " + JSON.stringify(attempts));
      return best;
    }
    throw new Error("Venue type not supported by paper quoter: " + venue.type);
  };
  return callWithFailover(call);
}

async function main() {
  if (!fs.existsSync(universePath)) throw new Error("Missing paper-pool-universe.json; run npm run paper:discover");
  const universe = JSON.parse(fs.readFileSync(universePath, "utf8"));
  const network = await providers[0].getNetwork();
  if (Number(network.chainId) !== CHAIN_ID) throw new Error("RPC is not Base Mainnet");
  const blockTag = await providers[0].getBlockNumber();
  const pools = universe.pools ?? [];
  const metadata = Object.create(null);
  for (const p of pools) {
    if (p.baseMetadata?.ok) metadata[p.baseToken.toLowerCase()] = p.baseMetadata;
    if (p.quoteMetadata?.ok) metadata[p.quoteToken.toLowerCase()] = p.quoteMetadata;
  }
  metadata[WETH.address.toLowerCase()] = { ok: true, symbol: "WETH", decimals: 18 };
  const graph = makeGraph(pools);
  const paths = enumeratePaths(graph);
  const venues = (cfg.venues ?? []).filter(v => ["v2","v3","aerodrome","slipstream"].includes(v.type));
  const rows = [];
  const failures = Object.create(null);
  let quotesAttempted = 0, quotesSucceeded = 0;

  for (const path of paths) {
    const tokens = path.map(a => tokenInfo(a, metadata));
    if (tokens.some(t => !t)) continue;
    for (const amountText of AMOUNTS) {
      const amountIn = ethers.parseUnits(amountText, 18);
      let amount = amountIn;
      const legs = [];
      let failed = false;
      for (let hop = 0; hop < tokens.length - 1; hop++) {
        let best = null;
        for (const venue of venues) {
          quotesAttempted++;
          try {
            const q = await quoteOnVenue(venue, tokens[hop], tokens[hop + 1], amount, blockTag);
            quotesSucceeded++;
            if (!best || q.amountOut > best.amountOut)
              best = { venue: venue.name, type: venue.type, ...q };
          } catch (error) {
            const key = venue.type + ":" + String(error.shortMessage ?? error.message).slice(0, 90);
            failures[key] = (failures[key] ?? 0) + 1;
          }
        }
        if (!best) { failed = true; break; }
        legs.push({
          from: tokens[hop].symbol, to: tokens[hop + 1].symbol,
          venue: best.venue, venueType: best.type,
          amountIn: amount.toString(), amountOut: best.amountOut.toString(),
          feeOrTickSpacing: best.fee ?? best.tickSpacing ?? null,
          stablePool: best.stable ?? null,
          quoteGasEstimate: best.gasEstimate?.toString() ?? null
        });
        amount = best.amountOut;
      }
      if (failed) continue;
      const grossWeth = amount - amountIn;
      const grossUsd = Number(ethers.formatUnits(grossWeth, 18));
      rows.push({
        hopCount: legs.length, amountInWeth: amountText,
        amountOutWeth: ethers.formatUnits(amount, 18),
        grossSpreadWeth: ethers.formatUnits(grossWeth, 18),
        grossSpreadUsdAtOneUsdPerWeth: grossUsd,
        legs, blockNumber: blockTag,
        profitabilityStatus: "NOT_PROVEN_FEES_AND_L1_DATA_COSTS_EXCLUDED",
        executionStatus: "PAPER_ONLY_NO_TRANSACTION"
      });
    }
  }

  rows.sort((a,b) => Number(b.grossSpreadWeth) - Number(a.grossSpreadWeth));
  const report = {
    chainId: CHAIN_ID, mode: "PAPER_ONLY_MULTI_DEX_QUOTES_NO_EXECUTION",
    generatedAt: new Date().toISOString(), blockNumber: blockTag,
    sourceUniverseGeneratedAt: universe.generatedAt,
    limits: { maxPaths: MAX_PATHS, maxResults: MAX_RESULTS, wethAmounts: AMOUNTS, minimumNetProfitUsdStrictlyGreaterThan: MIN_PROFIT_USD },
    summary: {
      discoveredPools: pools.length, graphPaths: paths.length,
      quotesAttempted, quotesSucceeded, quoteSuccessRate: quotesAttempted ? quotesSucceeded / quotesAttempted : 0,
      quoteResults: rows.length, bestGrossSpreadWeth: rows[0]?.grossSpreadWeth ?? null,
      netProfitableRoutesVerified: 0
    },
    rpcProviderStats: providerStats,
    slipstreamDiagnostics,
    quoteFailures: failures,
    bestPaperQuotes: rows.slice(0, MAX_RESULTS),
    exclusions: [
      "Uniswap V4 is excluded: this discovery feed does not provide the complete pool key/hooks needed for a trustworthy V4 quote.",
      "Gross quote spread is not net profit. Gas, L1 calldata fee, flash-loan premium, price impact across execution and contract simulation are not fully included.",
      "A WETH/USD conversion is not applied; grossSpreadUsdAtOneUsdPerWeth is only a clearly labelled unit placeholder, not a USD valuation.",
      "Slipstream is quoted only in this isolated paper tool; config executionEnabled=false remains unchanged.",
      "Metadata success is not token-security approval. No quote can enter the live scanner or executor."
    ]
  };
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.summary, null, 2));
  console.log("Wrote paper-quote-results.json; no transaction submitted and no net-profit claim made.");
}

main().catch(error => { console.error("Paper quote scan failed:", error.message); process.exitCode = 1; });
