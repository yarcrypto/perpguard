# PerpGuard — liquidation guard & keeper for Solana perps

PerpGuard watches Solana perpetual positions and acts **before** liquidation
does. It marks positions against the same on-chain price the venue's
liquidation engine uses, computes liquidation price and
distance-to-liquidation in real time, grades risk into safe / watch / high /
critical bands, sends tiered alerts, estimates how long funding alone would
take to bleed a position into the critical zone, and its keeper can
auto-delever a position at a user-set threshold — so a fast wick becomes a
smaller position, not a wiped account.

Built for the Solana Perps & Prediction Markets Hackathon (Dec 2026) by a
solo trader who got liquidated without enough warning. That liquidation is
the product spec.

**Live demo:** https://muse.ai/s/perpguard-uj6xfxxxbxkxyxx0xi/GpynWuJkTtaZle81O8HFK20-j4X9siKWGqbTFnadpp8

## Why Solana

Per-block risk checks and keeper actions are only practical when finality is
sub-second and transactions cost fractions of a cent. On Solana a keeper can
re-evaluate every slot and land a reduce-only delever before a liquidation
engine does — even for retail-sized positions where keeper fees elsewhere
would eat the margin being protected.

## How it marks positions (real mainnet reads)

The keeper does not trust a REST ticker. It reads the chain:

1. `getAccountInfo` on the **Jupiter Perps SOL custody** account
   (`7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz`, program `PERPHjGB…`)
   via Helius RPC and decodes its `oracle_account` field.
2. Reads that oracle account — a **Pyth Receiver `PriceUpdateV2`** account
   (`7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`, SOL/USD feed
   `ef0d8b6f…`) — and decodes price, confidence, EMA, publish time and
   posted slot from the raw bytes.
3. Cross-checks every few ticks against the public Jupiter price API.

Jupiter Perps is the largest perps venue on Solana; its custody oracle is
the price its liquidation engine marks against, which is exactly the price
a liquidation guard should watch. (We checked Drift v2's SOL-PERP oracle
first and rejected it: its last update was months stale at $83.945 while
spot traded at $64.74. A guard that marks against a dead oracle is worse
than no guard.)

## What's here

| File | What it does |
|---|---|
| `perpguard.mjs` | Risk engine: liquidation price (long/short, isolated margin), distance-to-liquidation, risk bands, position health (PnL/equity/margin ratio), delever sizing that restores a target distance, funding-drag horizon, and the `Keeper` state machine (tiered alerts with cooldown + wick guard). |
| `onchain.mjs` | Mainnet reads via the Helius RPC helper: Jupiter Perps custody decode → Pyth `PriceUpdateV2` decode → live SOL/USD with confidence, EMA and slot. Base58 helpers included. |
| `live-feed.mjs` | Public mainnet prices (SOL/BTC/ETH) via Jupiter Price API v3, CoinGecko fallback. No API key needed. Used as the keeper's cross-check. |
| `keeper.mjs` | Keeper CLI: polls the on-chain mark (or public feed), logs band transitions and simulated delever actions to `keeper-log.jsonl`. |
| `keeper-sim.mjs` | Offline replay of a slide toward liquidation (deterministic demo). |
| `devnet-keeper.mjs` | Devnet proof: signs a Memo transaction recording a real keeper band observation on-chain. |
| `demo.html` | Standalone browser demo (the hosted demo link above is the same UI). |
| `run-log-live.txt`, `run-log-live-critical.txt` | Real keeper runs against live mainnet prices, 3 Dec 2026 (see below). |
| `test.mjs` | 34 unit tests covering the math, delever sizing, funding horizon, wick guard, base58, and both on-chain decoders. |

## Run it

```bash
npm install
node test.mjs        # 34 passed, 0 failed
node onchain.mjs     # live SOL/USD decoded from chain (needs the Helius helper, see below)
node live-feed.mjs   # live SOL/BTC/ETH via public APIs
node keeper.mjs --lev 10 --entry 70 --auto-delever   # watch a 10x SOL long live
node keeper-sim.mjs  # offline replay
node devnet-keeper.mjs  # devnet on-chain record of a keeper observation
# open demo.html in a browser
```

`onchain.mjs` shells out to a Helius JSON-RPC helper that carries the API
key through a secure credential flow (the key never appears in this repo).
Point `HELIUS_HELPER` at any equivalent helper, or use
`--source jupiter` on the keeper to run on public APIs only.

## Keeper behaviour

- **Bands:** safe (>10% distance) → watch (≤10%) → high (≤5%) → critical (≤2%).
- **Alerts** fire on escalation and repeat at most once per cooldown window.
- **Wick guard:** auto-delever needs 3 consecutive critical ticks, unless
  distance drops below 0.5% (a true wick through the book) — one bad print
  doesn't shrink your position, a real slide does.
- **Delever sizing** solves for the close fraction that restores a target
  distance (default 8%) by cutting effective leverage, instead of closing a
  fixed percentage.
- **Funding horizon** warns when funding payments alone would bleed equity
  into the critical zone, even if price stands still.

## Evidence: live runs, 3 Dec 2026

SOL was down ~10% on the day. Two keeper runs against live mainnet marks
(full logs in `run-log-live.txt` and `run-log-live-critical.txt`):

- **Stressed position held in high band:** 10x long, entry $70, $1,000.
  30 ticks over ~5 minutes: mark $65.12 → $65.66, distance 2.72% → 3.51%,
  band `high` throughout, `alert-high` re-firing on cooldown. On-chain vs
  Jupiter cross-checks agreed within 0.018–0.248%.
- **Critical → delever:** 10x long, entry $71.50. At mark $65.70 the
  position sat 1.51% from liquidation: `alert-critical`, one wick-guard
  wait tick, then `delever-now` — close 87.1% ($800.78) → effective
  leverage 6.26x, liquidation price moved $64.71 → $60.44, band recovered
  `critical → watch` at 8.02% distance.

## Honest scope

- **Live:** mainnet price reads (custody → Pyth oracle decode), cross-checks,
  band classification, alert timing, delever sizing, and the demo's live
  price strip.
- **Simulated:** the position parameters in the runs/demo are hypothetical
  (marked against real prices), and delever execution is simulated —
  PerpGuard computes and applies the sizing to its tracked position but
  does not place a venue order in this build. No real funds are touched.
- **Devnet proof:** `devnet-keeper.mjs` signs a Memo transaction recording
  a keeper observation. On 3 Dec the devnet faucet was unreachable from
  this environment (Helius devnet `requestAirdrop` → HTTP 500; public RPC
  → error 410 "faucet closed"), so the transaction is pending a one-minute
  manual faucet top-up — see `devnet-proof.md` for the exact evidence and
  unblock steps. The script is rerun-ready.
- **Next:** venue order placement for the delever (Jupiter Perps
  decrease-position), per-block marks via WebSocket, Telegram alert
  delivery, multi-position watchlists.

## Status

Risk engine, on-chain reads, live keeper, and public demo verified
3 Dec 2026. 34/34 tests pass. Built during the hackathon window
(2–8 Dec 2026).
