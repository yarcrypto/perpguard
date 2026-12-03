// PerpGuard keeper CLI — watches a perps position against live mainnet
// prices and logs tiered alerts + simulated auto-delever actions.
// Run: node keeper.mjs [--symbol SOL] [--side long] [--lev 5] [--size 1000]
//      [--entry <price>] [--interval 10] [--ticks 24] [--auto-delever]
//      [--source onchain|jupiter]
// Without --entry, entry = current price (position opened "now").
// --source onchain (default for SOL) marks against the Pyth SOL/USD price
// that Jupiter Perps' custody oracle publishes on-chain — the same price
// its liquidation engine uses — read via the Helius RPC helper. Every 6th
// tick cross-checks against the public Jupiter/CoinGecko feed.
// Delever actions are SIMULATED (sizing + preview only) in this build;
// the devnet proof (devnet-keeper.mjs) signs the on-chain record instead.
import { appendFileSync } from "node:fs";
import { Keeper, positionHealth } from "./perpguard.mjs";
import { fetchPrice } from "./live-feed.mjs";
import { fetchOnChainSolPrice } from "./onchain.mjs";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
};
const symbol = arg("symbol", "SOL");
const side = arg("side", "long");
const leverage = Number(arg("lev", "5"));
const sizeUsd = Number(arg("size", "1000"));
const intervalS = Math.max(5, Number(arg("interval", "10")));
const maxTicks = Number(arg("ticks", "24"));
const autoDelever = process.argv.includes("--auto-delever");
const source = arg("source", symbol === "SOL" ? "onchain" : "jupiter");
if (source === "onchain" && symbol !== "SOL") throw new Error("--source onchain currently supports SOL only");

async function mark() {
  if (source === "onchain") {
    const p = await fetchOnChainSolPrice();
    return { price: p.price, source: p.source, conf: p.conf, slot: p.readSlot, publishTimeIso: p.publishTimeIso };
  }
  const p = await fetchPrice(symbol);
  return { price: p.price, source: p.source };
}

const first = await mark();
const entryPrice = Number(arg("entry", String(first.price)));
const position = { side, entryPrice, leverage, sizeUsd };
const keeper = new Keeper({ autoDelever });

console.log(`PerpGuard keeper — ${side} ${symbol} ${leverage}x $${sizeUsd} @ entry $${entryPrice.toFixed(2)} (auto-delever ${autoDelever ? "ON" : "OFF"})`);
console.log(`mark source: ${source}${source === "onchain" ? " (Pyth SOL/USD via Jupiter Perps custody oracle, Helius RPC)" : ""} · first mark $${first.price.toFixed(4)}`);
console.log("time(UTC)  mark      liq      dist    band      PnL       action");

let tick = 0;
let current = { ...position };
let prevBand = null;
while (tick < maxTicks) {
  const p = tick === 0 ? first : await mark();
  const ev = keeper.tick(current, p.price);
  const health = positionHealth({ ...current, markPrice: p.price });
  const time = ev.at.slice(11, 19);
  const transition = prevBand && prevBand !== ev.band ? `  BAND ${prevBand} -> ${ev.band}` : "";
  console.log(`${time}  ${p.price.toFixed(2).padStart(8)}  ${ev.liquidationPrice.toFixed(2).padStart(8)}  ${ev.distancePct.toFixed(2).padStart(6)}%  ${ev.band.padEnd(9)} ${health.pnlUsd.toFixed(2).padStart(8)}  ${ev.action}${transition}`);
  appendFileSync(new URL("./keeper-log.jsonl", import.meta.url), JSON.stringify({ ...ev, health, feed: p.source, slot: p.slot ?? null }) + "\n");
  if (ev.action === "delever-now" && ev.plan) {
    console.log(`  ↳ SIMULATED DELEVER: close ${(ev.plan.closeFraction * 100).toFixed(1)}% ($${ev.plan.closeUsd.toFixed(2)}) → effective leverage ${ev.plan.newLeverage.toFixed(2)}x, target distance ${keeper.targetDistancePct}%`);
    current = { ...current, leverage: ev.plan.newLeverage, sizeUsd: current.sizeUsd * (1 - ev.plan.closeFraction) };
    keeper.criticalTicks = 0;
  }
  if (source === "onchain" && tick % 6 === 5) {
    try {
      const x = await fetchPrice(symbol);
      const delta = ((p.price - x.price) / x.price) * 100;
      console.log(`  ↳ cross-check: ${x.source} $${x.price.toFixed(4)} vs on-chain $${p.price.toFixed(4)} (Δ ${delta.toFixed(3)}%) · oracle slot ${p.slot}, published ${p.publishTimeIso}`);
    } catch (e) {
      console.log(`  ↳ cross-check unavailable: ${e.message}`);
    }
  }
  prevBand = ev.band;
  tick++;
  if (tick < maxTicks) await new Promise(r => setTimeout(r, intervalS * 1000));
}
console.log(`done: ${tick} ticks, structured log in keeper-log.jsonl`);
