import fs from "node:fs";
import { ethers } from "ethers";

const config = JSON.parse(fs.readFileSync(new URL("./config.json", import.meta.url), "utf8"));
const inputPath = new URL("./paper-pool-universe.json", import.meta.url);
const outputPath = new URL("./paper-route-analysis.json", import.meta.url);
const WETH = config.wrappedNative.toLowerCase();
const MIN_PROFIT_USD = 0.010001;

function classifyPool(pool) {
  const id = String(pool.dexId ?? "").toLowerCase();
  if (id.includes("slipstream")) return "slipstream";
  if (id.includes("uniswap_v4") || id.includes("uniswap-v4") || id.includes("v4")) return "v4";
  if (id.includes("uniswap_v3") || id.includes("uniswap-v3")) return "v3";
  if (id.includes("aerodrome")) return "aerodrome";
  if (id.includes("baseswap")) return "baseswap";
  return "other";
}

function main() {
  if (!fs.existsSync(inputPath)) throw new Error("paper-pool-universe.json missing; run npm run paper:discover first");
  const universe = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  const pools = universe.pools ?? [];
  const venues = config.venues ?? [];
  const slipstream = venues.find(v => v.type === "slipstream");
  const report = {
    mode: "PAPER_ONLY_TOPOLOGY_AND_CONFIG_DIAGNOSTICS",
    generatedAt: new Date().toISOString(),
    sourceGeneratedAt: universe.generatedAt,
    sourceMode: universe.mode,
    summary: {},
    configurationDiagnostics: [],
    dexPoolCounts: {},
    v4PoolDiagnostics: { discovered: 0, initialized: null, activeLiquidity: null, note: "Public pool directory does not prove V4 initialization or active liquidity; on-chain StateView verification is required." },
    topology: { twoHopCycles: [], threeHopCycles: [], excludedUnverified: 0 },
    warnings: []
  };

  if (slipstream) {
    report.configurationDiagnostics.push({
      venue: slipstream.name,
      executionEnabled: slipstream.executionEnabled === true,
      scannerMayQuoteWhenConfigured: true,
      mismatch: slipstream.executionEnabled === false,
      explanation: "The scanner's current venue filter may quote Slipstream even though config marks executionEnabled=false. This paper report flags the mismatch; it does not alter live scanner behavior."
    });
  }

  const graph = new Map();
  for (const pool of pools) {
    const venue = classifyPool(pool);
    report.dexPoolCounts[pool.dexId] = (report.dexPoolCounts[pool.dexId] ?? 0) + 1;
    if (venue === "v4") report.v4PoolDiagnostics.discovered++;
    const a = String(pool.baseToken ?? "").toLowerCase();
    const b = String(pool.quoteToken ?? "").toLowerCase();
    if (!ethers.isAddress(a) || !ethers.isAddress(b) || a === b) { report.topology.excludedUnverified++; continue; }
    if (pool.baseMetadata?.ok !== true || pool.quoteMetadata?.ok !== true) { report.topology.excludedUnverified++; continue; }
    for (const [from, to] of [[a,b],[b,a]]) {
      if (!graph.has(from)) graph.set(from, []);
      graph.get(from).push({ from, to, poolAddress: pool.poolAddress, dexId: pool.dexId, venue });
    }
  }

  const seen2 = new Set();
  const seen3 = new Set();
  const edgesFromWeth = graph.get(WETH) ?? [];
  for (const first of edgesFromWeth) {
    for (const second of graph.get(first.to) ?? []) {
      if (second.to === WETH && first.poolAddress !== second.poolAddress) {
        const key = [first.poolAddress, second.poolAddress].sort().join(":");
        if (!seen2.has(key)) {
          seen2.add(key);
          report.topology.twoHopCycles.push({ tokens: [WETH, first.to, WETH], pools: [first.poolAddress, second.poolAddress], dexIds: [first.dexId, second.dexId], quoteStatus: "NOT_QUOTED" });
        }
        continue;
      }
      if (second.to === WETH || second.to === first.to) continue;
      for (const third of graph.get(second.to) ?? []) {
        if (third.to !== WETH) continue;
        const poolIds = [first.poolAddress, second.poolAddress, third.poolAddress];
        if (new Set(poolIds).size !== 3) continue;
        const key = poolIds.slice().sort().join(":");
        if (seen3.has(key)) continue;
        seen3.add(key);
        report.topology.threeHopCycles.push({
          tokens: [WETH, first.to, second.to, WETH],
          pools: poolIds, dexIds: [first.dexId, second.dexId, third.dexId],
          quoteStatus: "NOT_QUOTED",
          executionStatus: "UNSUPPORTED_REPORT_ONLY"
        });
      }
    }
  }

  report.summary = {
    poolsDiscovered: pools.length,
    dexIds: Object.keys(report.dexPoolCounts).length,
    tokensWithVerifiedMetadata: new Set(pools.flatMap(p => [
      p.baseMetadata?.ok ? p.baseToken.toLowerCase() : null,
      p.quoteMetadata?.ok ? p.quoteToken.toLowerCase() : null
    ]).filter(Boolean)).size,
    graphTokens: graph.size,
    twoHopTopologies: report.topology.twoHopCycles.length,
    threeHopTopologies: report.topology.threeHopCycles.length,
    requiredMinimumNetProfitUsd: MIN_PROFIT_USD,
    netProfitCandidates: 0
  };
  report.warnings.push("Pool topology is not a quote. No route is labelled profitable or executable.");
  report.warnings.push("No security approval is inferred from metadata success.");
  report.warnings.push("V4 pool initialization, hooks, liquidity and swap quote must be checked on-chain before considering a pool.");
  report.warnings.push("Three-hop routes remain paper-only until contract and executor compatibility are independently implemented and audited.");
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.summary, null, 2));
  console.log("Wrote paper-route-analysis.json (topology only; no execution).");
}

try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
