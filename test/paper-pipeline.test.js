import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = path => fs.readFileSync(new URL("../" + path, import.meta.url), "utf8");
const config = JSON.parse(read("config.json"));

test("paper discovery remains explicitly non-executable", () => {
  const source = read("paper-pool-discovery.js");
  assert.match(source, /executionEligible:\s*false/);
  assert.match(source, /PAPER_DISCOVERY_ONLY_NO_EXECUTION/);
  assert.doesNotMatch(source, /executor\.js|WALLET_PRIVATE_KEY|sendTransaction/);
});

test("paper route and quote reports never claim unverified net profit", () => {
  const analysis = read("paper-route-analysis.js");
  const quotes = read("paper-multi-dex-quotes.js");
  assert.match(analysis, /netProfitCandidates:\s*0/);
  assert.match(quotes, /netProfitableRoutesVerified:\s*0/);
  assert.match(quotes, /NOT_PROVEN_FEES_AND_L1_DATA_COSTS_EXCLUDED/);
  assert.match(quotes, /PAPER_ONLY_NO_TRANSACTION/);
});

test("Slipstream remains disabled in configuration", () => {
  const slipstream = config.venues.find(v => v.type === "slipstream");
  assert.ok(slipstream);
  assert.equal(slipstream.executionEnabled, false);
});

test("paper discovery includes an independent pair-source fallback", () => {
  const source = read("paper-pool-discovery.js");
  assert.match(source, /dexscreener_token_pairs_fallback/);
  assert.match(source, /geckoPagesFailed > 0/);
});
