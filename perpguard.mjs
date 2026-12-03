// PerpGuard — liquidation-risk engine for Solana perps (v2).
// Solana Perps & Prediction Markets Hackathon entry.
// Pure math, offline-testable. Live price reads live in live-feed.mjs;
// the keeper state machine lives here so demo, CLI and tests share it.

export function liquidationPrice({ side, entryPrice, leverage, maintenanceMarginPct = 0.5 }) {
  if (!(entryPrice > 0) || !(leverage > 0)) throw new Error("entryPrice and leverage must be positive");
  const mm = maintenanceMarginPct / 100;
  // Isolated-margin model: liquidation when remaining margin hits maintenance.
  if (side === "long") return entryPrice * (1 - 1 / leverage + mm);
  if (side === "short") return entryPrice * (1 + 1 / leverage - mm);
  throw new Error(`unknown side ${side}`);
}

export function distancePct({ side, markPrice, liqPrice }) {
  if (!(markPrice > 0)) throw new Error("markPrice must be positive");
  return side === "long"
    ? ((markPrice - liqPrice) / markPrice) * 100
    : ((liqPrice - markPrice) / markPrice) * 100;
}

export const BANDS = [
  { name: "critical", maxDistancePct: 2 },
  { name: "high", maxDistancePct: 5 },
  { name: "watch", maxDistancePct: 10 },
  { name: "safe", maxDistancePct: Infinity },
];

export function bandForDistance(d) {
  for (const b of BANDS) if (d <= b.maxDistancePct) return b.name;
  return "safe";
}

export function riskBand({ side, entryPrice, markPrice, leverage, maintenanceMarginPct = 0.5 }) {
  const liq = liquidationPrice({ side, entryPrice, leverage, maintenanceMarginPct });
  const d = distancePct({ side, markPrice, liqPrice: liq });
  return { liquidationPrice: liq, distancePct: d, band: bandForDistance(d) };
}

// Unrealized PnL and margin health for an isolated-margin position.
// sizeUsd = notional at entry; margin = sizeUsd / leverage.
export function positionHealth({ side, entryPrice, markPrice, leverage, sizeUsd }) {
  if (!(sizeUsd > 0)) throw new Error("sizeUsd must be positive");
  const move = side === "long" ? markPrice / entryPrice - 1 : 1 - markPrice / entryPrice;
  const pnlUsd = sizeUsd * move;
  const marginUsd = sizeUsd / leverage;
  const equityUsd = marginUsd + pnlUsd;
  return { pnlUsd, marginUsd, equityUsd, marginRatioPct: (equityUsd / sizeUsd) * 100 };
}

// How much of the position to close so the remainder returns to a target
// distance-to-liquidation. Closing a fraction realises PnL into margin and
// cuts notional, so the remainder's effective leverage drops; we solve for
// the close fraction that makes effective leverage produce the target
// distance at the current mark.
export function deleverPlan({ side, entryPrice, markPrice, leverage, sizeUsd, targetDistancePct = 8, maintenanceMarginPct = 0.5 }) {
  const risk = riskBand({ side, entryPrice, markPrice, leverage, maintenanceMarginPct });
  if (risk.distancePct >= targetDistancePct) return { closeFraction: 0, closeUsd: 0, newLeverage: leverage, ...risk };
  const mm = maintenanceMarginPct / 100;
  const t = targetDistancePct / 100;
  const liqTarget = side === "long" ? markPrice * (1 - t) : markPrice * (1 + t);
  const invL = side === "long" ? 1 + mm - liqTarget / entryPrice : liqTarget / entryPrice - 1 + mm;
  if (!(invL > 0)) return { closeFraction: 1, closeUsd: sizeUsd, newLeverage: 0, ...risk, note: "target unreachable — close fully" };
  const newLeverage = 1 / invL;
  // Equity is conserved by closing. New notional = equity * newLeverage.
  const { equityUsd } = positionHealth({ side, entryPrice, markPrice, leverage, sizeUsd });
  const currentNotional = sizeUsd * (markPrice / entryPrice);
  const newNotional = Math.max(0, equityUsd * newLeverage);
  const closeFraction = Math.min(1, Math.max(0, 1 - newNotional / currentNotional));
  return { closeFraction, closeUsd: currentNotional * closeFraction, newLeverage, ...risk };
}

// Funding drag: perps funding bleeds margin over time, dragging the
// liquidation price closer even if price stands still. Estimate hours until
// funding alone pushes equity to the critical zone (~2% margin ratio).
export function fundingHorizon({ side, entryPrice, markPrice, leverage, sizeUsd, fundingRatePctPerHour }) {
  const { equityUsd } = positionHealth({ side, entryPrice, markPrice, leverage, sizeUsd });
  const risk = riskBand({ side, entryPrice, markPrice, leverage });
  const hourlyCost = (Math.abs(fundingRatePctPerHour) / 100) * sizeUsd;
  if (!(hourlyCost > 0)) return { hoursToCritical: Infinity, ...risk };
  const criticalEquity = 0.02 * sizeUsd;
  const hours = Math.max(0, (equityUsd - criticalEquity) / hourlyCost);
  return { hoursToCritical: hours, ...risk };
}

// Keeper state machine: tiered alerts with cooldown + wick guard.
// - Alerts fire on band escalation, repeat at most every cooldownMs.
// - Auto-delever requires `confirmTicks` consecutive critical ticks,
//   unless distance < instantPct (a true wick through the book).
export class Keeper {
  constructor({ autoDelever = false, confirmTicks = 3, instantPct = 0.5, cooldownMs = 60_000, targetDistancePct = 8 } = {}) {
    this.autoDelever = autoDelever;
    this.confirmTicks = confirmTicks;
    this.instantPct = instantPct;
    this.cooldownMs = cooldownMs;
    this.targetDistancePct = targetDistancePct;
    this.band = "safe";
    this.criticalTicks = 0;
    this.lastAlertAt = -Infinity;
    this.log = [];
  }

  tick(position, markPrice, now = Date.now()) {
    const risk = riskBand({ ...position, markPrice });
    const rank = name => BANDS.findIndex(b => b.name === name);
    const escalated = rank(risk.band) < rank(this.band);
    this.criticalTicks = risk.band === "critical" ? this.criticalTicks + 1 : 0;
    let action = "none";
    let plan = null;
    if (risk.band === "critical") {
      const confirmed = this.criticalTicks >= this.confirmTicks || risk.distancePct < this.instantPct;
      if (this.autoDelever && confirmed) {
        plan = deleverPlan({ ...position, markPrice, targetDistancePct: this.targetDistancePct });
        action = "delever-now";
      } else if (escalated || now - this.lastAlertAt >= this.cooldownMs) {
        action = "alert-critical";
      }
    } else if (risk.band === "high" && (escalated || now - this.lastAlertAt >= this.cooldownMs)) {
      action = "alert-high";
    } else if (risk.band === "watch" && escalated) {
      action = "alert-watch";
    }
    if (action.startsWith("alert") || action === "delever-now") this.lastAlertAt = now;
    this.band = risk.band;
    const event = { at: new Date(now).toISOString(), markPrice, ...risk, action, plan };
    this.log.push(event);
    return event;
  }
}

export function keeperAction(risk, { autoDelever = false } = {}) {
  if (risk.band === "critical") return autoDelever ? "delever-now" : "alert-critical";
  if (risk.band === "high") return "alert-high";
  if (risk.band === "watch") return "alert-watch";
  return "none";
}
