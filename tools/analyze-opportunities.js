#!/usr/bin/env node
import fs from "node:fs";

const input = process.argv[2] ?? "opportunities.json";
if (!fs.existsSync(input)) {
  console.error(`Scan report not found: ${input}`);
  console.error("Run this from the repository root after downloading opportunities.json.");
  process.exit(2);
}

let report;
try {
  report = JSON.parse(fs.readFileSync(input, "utf8"));
} catch (error) {
  console.error(`Could not parse ${input}: ${error.message}`);
  process.exit(2);
}

const stats = report.stats ?? {};
const pct = (n, d) => d > 0 ? `${(100 * n / d).toFixed(1)}%` : "n/a";
const safeNumber = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const venueStats = Object.entries(stats.quoteVenueStats ?? {});
const endpointStats = stats.quoteEndpointStats ?? [];
const candidates = Array.isArray(report.candidates) ? report.candidates : [];
const discoveryOnly = Array.isArray(report.discoveryOnlyCandidates) ? report.discoveryOnlyCandidates : [];
const threeHop = Array.isArray(report.threeHopDiscoveryCandidates) ? report.threeHopDiscoveryCandidates : [];

const unique = new Map();
let duplicates = 0;
for (const candidate of candidates) {
  const key = [
    candidate.base, candidate.amountIn, candidate.buyVenue, candidate.buyType,
    JSON.stringify(candidate.buyFee ?? null), candidate.sellVenue, candidate.sellType,
    JSON.stringify(candidate.sellFee ?? null), candidate.intermediateAddress
  ].join("|");
  if (unique.has(key)) {
    duplicates++;
    const previous = unique.get(key);
    if (safeNumber(candidate.estimatedNetProfitRaw) > safeNumber(previous.estimatedNetProfitRaw)) {
      unique.set(key, candidate);
    }
  } else {
    unique.set(key, candidate);
  }
}

const ranked = [...unique.values()].sort((a, b) =>
  safeNumber(b.estimatedNetProfitRaw) - safeNumber(a.estimatedNetProfitRaw)
);
const checkedAt = report.checkedAt ? new Date(report.checkedAt) : null;
const ageSeconds = checkedAt && Number.isFinite(checkedAt.getTime())
  ? Math.max(0, Math.round((Date.now() - checkedAt.getTime()) / 1000))
  : null;

console.log("BASE ARBITRAGE SCAN REPORT");
console.log(`Scan block: ${report.block ?? "unknown"} | Checked: ${report.checkedAt ?? "unknown"}`);
console.log(`Report age: ${ageSeconds === null ? "unknown" : ageSeconds + "s"}`);
console.log(`Candidates: ${candidates.length} | Unique route keys: ${unique.size} | Duplicate rows: ${duplicates}`);
console.log(`Discovery-only 2-leg rows: ${discoveryOnly.length} | 3-hop gross-positive rows: ${threeHop.length}`);

console.log("\nQUOTE SUCCESS BY DEX");
for (const [name, value] of venueStats.sort((a, b) => safeNumber(b[1].calls) - safeNumber(a[1].calls))) {
  const calls = safeNumber(value.calls);
  const successes = safeNumber(value.successes);
  console.log(`- ${name}: ${successes}/${calls} (${pct(successes, calls)}), failures=${safeNumber(value.failures)}`);
  for (const [kind, count] of Object.entries(value.failureKinds ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 4)) {
    console.log(`    ${kind}: ${count}`);
  }
}

console.log("\nQUOTE RPC ENDPOINTS");
for (const endpoint of endpointStats) {
  console.log(`- ${endpoint.endpoint ?? "unknown"}: ${safeNumber(endpoint.successes)}/${safeNumber(endpoint.calls)} success, ${safeNumber(endpoint.failures)} failures, max latency ${safeNumber(endpoint.maxLatencyMs)}ms`);
}
const retry = stats.quoteRetryStats;
if (retry) {
  console.log(`Retries: ${safeNumber(retry.retries)} | recovered: ${safeNumber(retry.recovered)} | exhausted: ${safeNumber(retry.exhausted)} | skipped cooling endpoints: ${safeNumber(retry.skippedCoolingEndpoints)}`);
}

console.log("\nTOP UNIQUE CANDIDATES (scanner estimates only)");
if (!ranked.length) console.log("No executor-compatible candidates in this report.");
for (const row of ranked.slice(0, 10)) {
  console.log(`- ${row.base} ${row.amountIn}: ${row.buyVenue} -> ${row.sellVenue}; estimated net ${row.estimatedNetProfit ?? "unknown"}; block ${row.quoteBlock ?? row.block ?? "unknown"}`);
}
if (threeHop.length) {
  console.log("\nWARNING: 3-hop rows are gross-positive discovery only. They do not include full execution gas/L1 costs and are not executable profit signals.");
}
console.log("\nThis utility only reads a saved JSON report. It does not connect to an RPC, modify bot state, approve tokens, or submit transactions.");
