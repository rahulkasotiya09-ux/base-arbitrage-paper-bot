# Day Trader Skill Pack — Adaptation Review for the Base Arbitrage Bot

Date: 2026-12-01

Source reviewed: https://github.com/Jakeschincariol/day-trader-skill (MIT)
Target reviewed: https://github.com/rahulkasotiya09-ux/base-arbitrage-paper-bot

## Executive decision

Do **not** copy the 11 stock-trading skills or their Python programs into this repository. They were built around US equities, Yahoo/Nasdaq data, NYSE session times, SEC filings and Alpaca/IBKR order tickets. The source risk checker explicitly treats crypto as an unsupported asset class. Reusing those scripts unchanged would be incorrect for Base-chain arbitrage.

Instead, adapt the *process and controls* to our existing scanner/executor. Keep the current DEX coverage, token coverage, RPC fallback strategy, concurrency controls, quote diagnostics, and executor safeguards. Do not add an independent stock scanner or a second competing scan loop.

## Review of all 11 skills

| Source skill | Decision for our bot | Useful adaptation |
|---|---|---|
| trader-scanner | Adapt concept; keep our scanner | Separate discovery, pool probing, quote validation, and executor compatibility. Label results as discovered / quoted / executor-compatible / simulated / executable. Never call a scanner candidate a trade. |
| trader-news | Adapt selectively | Add an optional protocol/token risk feed: official Base, Aave, DEX, token issuer and security disclosures. Require primary-source links and timestamps; headlines alone never authorize a route. |
| trader-entry | Replace stock candle trigger | An arbitrage entry is a fresh, same-block route quote plus a successful exact-call simulation, not a 5-minute candle close. Re-quote immediately before simulation and reject stale block data. |
| trader-exit | Not directly applicable | The flash loan is atomic: both swaps and Aave repayment either complete in one transaction or revert. Use on-chain min-out, deadline, repayment, gas reserve and minimum-profit checks rather than stock stop/target orders. |
| trader-timemachine | Adapt the historical-testing idea, not its Monte Carlo method | Replay archived Base blocks or fork snapshots using the same route rules, and measure quote-to-simulation and simulation-to-inclusion decay where data exists. Report sample size and coverage. Synthetic 10,000-session stock-bar simulations are not evidence of arbitrage profitability. |
| trader-risk | Highest-priority adaptation | Add a central route risk gate before any broadcast: allowlisted token/router, supported venue combination, fresh quotes, sufficient liquidity, conservative slippage, valid Aave premium, full L2 + L1 fee estimate, positive net profit above the configured floor, exact simulation success, and daily gas-loss / attempt limits. BLOCK must be final. |
| trader-budget | Adapt the sizing logic | Choose flash-loan amount only within the minimum of Aave available liquidity, pool depth, slippage tolerance, route capacity, gas reserve, and configured exposure limits. Recompute at the exact simulation amount; do not scale a quote linearly without re-quoting. |
| trader-broker | Adapt approval discipline | Keep the executor as the only transaction sender. Require a distinct approval for each exact transaction payload and maximum cost; approval must bind to chain, contract, route, amount, min-outs, deadline and calldata hash. No unattended live approval. |
| trader-alerts | Adapt | Alert on stale data, RPC throttling, quote failure spikes, pool liquidity changes, executor preflight failures, simulation reverts, gas-price jumps, wallet balance thresholds and transaction outcomes. Deduplicate alerts and preserve event timestamps. |
| trader-analyst | Replace with protocol/asset due diligence | Track token contract verification, proxy/owner privileges, mint/pause/blacklist/tax controls, liquidity concentration/locks where verifiable, pool depth, router support, and Aave reserve status. SEC company-facts analysis is irrelevant. |
| trader-pelosi | Exclude | US Congressional stock-trade disclosures do not help validate Base DEX arbitrage routes. |

## Proposed adapted pipeline

```text
Token discovery
  -> pool / venue probing
  -> same-block quote collection
  -> route quality + liquidity filters
  -> executor compatibility checks
  -> fresh re-quote
  -> exact calldata + gas / L1 fee estimate
  -> Aave premium + net-profit calculation
  -> exact eth_call simulation
  -> final route risk gate
  -> per-transaction human approval
  -> broadcast (only when separately authorized)
  -> receipt / realized-cost monitoring
```

The current scanner already performs substantial pieces of discovery, quote collection, fee estimation and diagnostics. The executor already revalidates candidates, estimates costs, checks deployment configuration and simulates the exact call. The adaptation should fill missing auditability and risk controls around these stages, not duplicate them.

## Risk gate requirements

A future `route-risk-check` should produce a machine-readable PASS/BLOCK record with a reason for every candidate and a stable fingerprint of the exact transaction. At minimum:

1. Chain ID and configured executor address match expected values.
2. Runtime bytecode hash, owner, Aave Pool pointer and on-chain token/router allowlists match the reviewed deployment.
3. Token and venue combination is explicitly supported by the executor; discovery-only routes cannot proceed.
4. Quote block age and wall-clock age are within configured limits; both legs are quoted from a consistent block where supported.
5. Pool liquidity and expected price impact fit configured caps.
6. Slippage floors, Aave premium, L2 execution gas and Base L1 data fee are included conservatively.
7. Net profit after all costs meets the configured USD floor; missing or stale oracle data means BLOCK.
8. Exact transaction simulation succeeds immediately before approval; a failed or unavailable simulation means BLOCK.
9. Daily reverted-transaction gas spend, attempt count and consecutive failure limits are not exceeded.
10. Duplicate fingerprints are suppressed; changed calldata requires a new approval.
11. A risk BLOCK cannot be overridden by an auto-approve token-discovery setting.
12. Emergency pause / kill switch prevents all broadcasts while preserving read-only scanning and diagnostics.

Do not count estimated gross spread as profit. Distinguish estimated net profit, simulated outcome, submitted transaction, confirmed receipt and realized net profit. A successful `eth_call` is not a guarantee of inclusion or realized profit.

## Important current safety finding

The current `.github/workflows/base-market-scan-5min.yml` sets `LIVE_TRADING` to `true` for scheduled and manual runs, supplies the executor confirmation string, and sets `AUTO_APPROVE_DISCOVERED_TOKENS=true`. The current `bot.js` invokes `executor.js --broadcast` when the executor configuration is present and live mode is enabled. Therefore, if the required wallet secret and executor variables are configured, this workflow is capable of broadcasting automatically; the workflow's environment variables satisfy the executor's live-mode checks.

The repository's `SECURITY_REVIEW.md` (2026-11-27) itself says the project is at research/fork-test stage and is **not approved for mainnet deployment or live trading**, and lists independent audit, deployment verification, mempool/MEV and reverted-gas risks.

This is a release blocker, not a scanner optimization. Before any unattended live run, the owner should explicitly decide whether to disable live broadcast and automatic token approvals until the deployment is independently reviewed. This review branch does not change those workflow settings or any transaction behavior.

## Implementation sequence

### Phase 1 — observability only
- Standardize per-candidate status and rejection reasons.
- Persist run ID, block number, quote timestamps, token/venue route, amount, quote outputs, estimated L2/L1 costs, Aave premium, net-profit estimate, simulation result and duration.
- Add summary counters for each pipeline stage and failure class.
- Keep scan cadence, coverage and concurrency unchanged.

### Phase 2 — deterministic risk gate
- Implement the risk checks above as a pure, testable module.
- Add offline fixtures for stale quotes, unsupported venues, low liquidity, oracle staleness, gas-cost underestimation, duplicate payloads, failed simulations and daily gas-loss limits.
- Make BLOCK fail closed and prevent executor invocation for blocked candidates.

### Phase 3 — replay and monitoring
- Build historical block/fork replay using recorded candidate inputs.
- Report pass rate, simulation revert rate, quote decay, realized receipt outcome, gas spent on failed transactions and net profit after costs.
- Add deduplicated alerts; never turn alerts into orders.

### Phase 4 — approval and live readiness
- Bind approval to a transaction fingerprint and expiry.
- Require explicit approval for each transaction, not a blanket workflow environment variable.
- Keep live broadcast disabled until independent contract review, deployment/code-hash verification, fork tests, and a sustained paper/simulation evaluation are complete.

## Acceptance criteria

- No regression in token/DEX coverage or current RPC fallback behavior.
- No new unbounded concurrency or extra scan loop.
- No candidate reaches broadcast without a fresh exact-call simulation and a PASS risk record.
- Missing, stale or inconsistent data fails closed.
- The user can see why each candidate was rejected.
- Estimated, simulated, submitted and realized outcomes are reported separately.
- All new risk logic has offline tests; existing validation and fork tests continue to pass.

## Scope of this review change

This document records the adaptation plan only. It does not import the stock scripts, change scanner/executor code, change GitHub Actions settings, deploy contracts, or broadcast transactions.
