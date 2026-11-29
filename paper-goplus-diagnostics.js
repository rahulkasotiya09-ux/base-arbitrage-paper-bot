import "dotenv/config";
import fs from "node:fs";
import { ethers } from "ethers";

// Report-only GoPlus diagnostics. This script never writes the live watchlist,
// changes token eligibility, or calls any transaction/execution code.
const INPUT = new URL("./paper-pool-universe.json", import.meta.url);
const OUTPUT = new URL("./paper-goplus-diagnostics.json", import.meta.url);
const CHAIN_ID = 8453;
const MAX_TOKENS = Math.max(1, Math.min(100, Number(process.env.PAPER_GOPLUS_MAX_TOKENS ?? 100)));
const MIN_INTERVAL_MS = Math.max(1200, Math.min(10000, Number(process.env.PAPER_GOPLUS_INTERVAL_MS ?? 1600)));
const API = "https://api.gopluslabs.io/api/v1/token_security/" + CHAIN_ID;
const ZERO_FLAGS = [
  "is_honeypot", "cannot_buy", "cannot_sell_all", "is_blacklisted",
  "slippage_modifiable", "transfer_pausable", "hidden_owner",
  "can_take_back_ownership", "owner_change_balance", "is_mintable"
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function classifyRecord(data) {
  if (!data || typeof data !== "object") return { status: "record_missing", missing: ["token_record"] };
  if (String(data.is_in_dex ?? "") === "0")
    return { status: "not_recognized_as_marketing_pair", missing: [] };
  const required = ["is_open_source", "is_in_dex", ...ZERO_FLAGS, "buy_tax", "sell_tax", "transfer_tax"];
  const missing = required.filter(key => data[key] === undefined || data[key] === null || String(data[key]).trim() === "");
  if (missing.length) return { status: "incomplete_security_record", missing };
  const unsafe = required.filter(key => {
    const value = String(data[key]);
    return key === "is_open_source" || key === "is_in_dex" ? value !== "1" :
      ZERO_FLAGS.includes(key) ? value !== "0" : !Number.isFinite(Number(value)) || Number(value) !== 0;
  });
  return unsafe.length
    ? { status: "security_flags_not_clear", missing: [], unsafe }
    : { status: "all_required_fields_report_clean_not_approval", missing: [], unsafe: [] };
}

async function request(address) {
  const url = new URL(API);
  url.searchParams.set("contract_addresses", address.toLowerCase());
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error("HTTP " + response.status);
        if (attempt < 3) await sleep(Math.min(12000, 1500 * (2 ** attempt)));
        continue;
      }
      if (!response.ok) throw new Error("HTTP " + response.status);
      const payload = await response.json();
      if (String(payload.code) !== "1") throw new Error("GoPlus code=" + String(payload.code) + " message=" + String(payload.message));
      const data = payload.result?.[address.toLowerCase()] ?? payload.result?.[address] ?? null;
      return { data, apiMessage: String(payload.message ?? "") };
    } catch (error) {
      lastError = error;
      if (/GoPlus code=/.test(error.message)) throw error;
      if (attempt < 3) await sleep(Math.min(8000, 1000 * (2 ** attempt)));
    }
  }
  throw lastError ?? new Error("GoPlus request failed");
}

async function main() {
  if (!fs.existsSync(INPUT)) throw new Error("Missing paper-pool-universe.json; run npm run paper:discover first");
  const universe = JSON.parse(fs.readFileSync(INPUT, "utf8"));
  const addresses = [...new Set((universe.pools ?? []).flatMap(pool =>
    [pool.baseToken, pool.quoteToken]).filter(ethers.isAddress).map(a => ethers.getAddress(a)))]
    .slice(0, MAX_TOKENS);
  const counts = Object.create(null);
  const rows = [];
  let lastRequestAt = 0;
  for (const address of addresses) {
    const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastRequestAt));
    if (wait) await sleep(wait);
    lastRequestAt = Date.now();
    try {
      const response = await request(address);
      const result = classifyRecord(response.data);
      counts[result.status] = (counts[result.status] ?? 0) + 1;
      rows.push({ address, apiMessage: response.apiMessage, ...result });
    } catch (error) {
      counts.api_error = (counts.api_error ?? 0) + 1;
      rows.push({ address, status: "api_error", error: String(error.message).slice(0, 300) });
    }
  }
  const report = {
    chainId: CHAIN_ID,
    generatedAt: new Date().toISOString(),
    mode: "PAPER_GOPLUS_DIAGNOSTICS_ONLY_NO_ELIGIBILITY_CHANGE",
    tokensInspected: rows.length,
    counts,
    results: rows,
    safety: [
      "This report does not approve tokens or change the live token-security verifier.",
      "Missing, unknown, unsafe, or unavailable GoPlus data must continue to fail closed.",
      "GoPlus documents is_in_dex=1 only for a recognized marketing pair with mainstream coins/tokens; a GeckoTerminal/DexScreener pool alone does not guarantee that recognition.",
      "Batch API access may depend on the GoPlus subscription tier; this diagnostic uses paced individual requests."
    ]
  };
  fs.writeFileSync(OUTPUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ tokensInspected: rows.length, counts }, null, 2));
  console.log("Wrote paper-goplus-diagnostics.json; no token was approved and no live file was changed.");
}

main().catch(error => {
  console.error("Paper GoPlus diagnostics failed:", error.message);
  process.exitCode = 1;
});
