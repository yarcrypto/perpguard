// PerpGuard keeper simulation — replays a price path toward liquidation
// and shows band transitions + keeper actions. Offline demo for judges.
// Run: node keeper-sim.mjs
import { riskBand, keeperAction } from "./perpguard.mjs";

const position = { side: "long", entryPrice: 100, leverage: 10 };
// Price path: calm, then a slide toward the liquidation price (~90.5).
const path = [100, 99.2, 97.8, 96.1, 94.6, 93.2, 92.1, 91.3, 90.9, 92.4, 94.0];

console.log("PerpGuard keeper simulation — long 10x @ 100, auto-delever ON");
console.log("step  mark    liq     distance  band      keeper action");
path.forEach((markPrice, i) => {
  const risk = riskBand({ ...position, markPrice });
  const action = keeperAction(risk, { autoDelever: true });
  console.log(
    `${String(i + 1).padStart(4)}  ${markPrice.toFixed(2).padStart(6)}  ${risk.liquidationPrice.toFixed(2).padStart(6)}  ${risk.distancePct.toFixed(2).padStart(6)}%   ${risk.band.padEnd(9)} ${action}`
  );
});
console.log("\nWithout PerpGuard this position liquidates at ~90.50 with no warning.");
console.log("With PerpGuard: watch alert at 10% distance, high at 5%, auto-delever at 2%.");
