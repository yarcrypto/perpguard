import { liquidationPrice, riskBand, keeperAction, positionHealth, deleverPlan, fundingHorizon, Keeper } from "./perpguard.mjs";
import { base58Encode, base58Decode, decodePythPriceUpdate, decodeJupiterCustody } from "./onchain.mjs";

let passed = 0, failed = 0;
const check = (name, cond) => { if (cond) passed++; else { failed++; console.log("FAIL:", name); } };
const near = (a, b, eps = 0.05) => Math.abs(a - b) < eps;

// --- liquidation price ---
check("long liq price", near(liquidationPrice({ side: "long", entryPrice: 100, leverage: 10 }), 90.5));
check("short liq price", near(liquidationPrice({ side: "short", entryPrice: 100, leverage: 10 }), 109.5));
check("1x long liq near zero", liquidationPrice({ side: "long", entryPrice: 100, leverage: 1 }) < 1);

// --- bands ---
let r = riskBand({ side: "long", entryPrice: 100, markPrice: 100, leverage: 10 });
check("watch band at entry 10x", r.band === "watch" && near(r.distancePct, 9.5));
r = riskBand({ side: "long", entryPrice: 100, markPrice: 92, leverage: 10 });
check("critical band", r.band === "critical");
r = riskBand({ side: "long", entryPrice: 100, markPrice: 130, leverage: 2 });
check("safe band", r.band === "safe");
r = riskBand({ side: "short", entryPrice: 100, markPrice: 106, leverage: 10 });
check("short high band", r.band === "high" && near(r.distancePct, 3.3, 0.1));

// --- position health ---
const h = positionHealth({ side: "long", entryPrice: 100, markPrice: 92, leverage: 10, sizeUsd: 1000 });
check("pnl -80", near(h.pnlUsd, -80));
check("equity 20", near(h.equityUsd, 20));
const hs = positionHealth({ side: "short", entryPrice: 100, markPrice: 92, leverage: 10, sizeUsd: 1000 });
check("short pnl +80", near(hs.pnlUsd, 80));

// --- delever plan restores target distance ---
const pos = { side: "long", entryPrice: 100, leverage: 10, sizeUsd: 1000 };
const plan = deleverPlan({ ...pos, markPrice: 92, targetDistancePct: 8 });
check("delever closes most of a near-wiped position", plan.closeFraction > 0.8 && plan.closeFraction < 0.9);
const after = riskBand({ side: "long", entryPrice: 100, markPrice: 92, leverage: plan.newLeverage });
check("delever restores 8% distance", near(after.distancePct, 8, 0.1));
const noPlan = deleverPlan({ side: "long", entryPrice: 100, markPrice: 130, leverage: 2, sizeUsd: 1000 });
check("no delever when safe", noPlan.closeFraction === 0);

// --- funding horizon ---
const fh = fundingHorizon({ side: "long", entryPrice: 100, markPrice: 100, leverage: 5, sizeUsd: 1000, fundingRatePctPerHour: 0.01 });
check("funding horizon 1800h", near(fh.hoursToCritical, 1800, 1));
const fh0 = fundingHorizon({ side: "long", entryPrice: 100, markPrice: 100, leverage: 5, sizeUsd: 1000, fundingRatePctPerHour: 0 });
check("zero funding = infinite horizon", fh0.hoursToCritical === Infinity);

// --- keeper state machine: wick guard ---
const k = new Keeper({ autoDelever: true, confirmTicks: 3 });
let ev = k.tick(pos, 92, 1000);
check("first critical tick alerts, no delever yet", ev.action === "alert-critical");
ev = k.tick(pos, 92, 2000);
check("second critical tick waits (wick guard)", ev.action === "none");
ev = k.tick(pos, 92, 3000);
check("third critical tick delevers", ev.action === "delever-now" && ev.plan.closeFraction > 0.8);
const k2 = new Keeper({ autoDelever: true, confirmTicks: 3 });
ev = k2.tick(pos, 90.8, 1000);
check("true wick (<0.5% distance) delevers instantly", ev.action === "delever-now");
const k3 = new Keeper({ autoDelever: false });
ev = k3.tick(pos, 96, 1000);
check("watch escalation alerts", ev.action === "alert-watch");
ev = k3.tick(pos, 96.5, 2000);
check("no repeat watch alert", ev.action === "none");

// --- legacy keeperAction ---
check("keeper critical alert", keeperAction({ band: "critical" }) === "alert-critical");
check("keeper delever", keeperAction({ band: "critical" }, { autoDelever: true }) === "delever-now");
check("keeper none", keeperAction({ band: "safe" }) === "none");

// --- bad input ---
let threw = false; try { liquidationPrice({ side: "long", entryPrice: 0, leverage: 5 }); } catch { threw = true; }
check("throws on bad input", threw);

// --- base58 ---
check("base58 zero key", base58Encode(Buffer.alloc(32)) === "11111111111111111111111111111111");
const wsol = base58Decode("So11111111111111111111111111111111111111112");
check("base58 roundtrip wSOL", base58Encode(wsol) === "So11111111111111111111111111111111111111112" && wsol.length === 32);

// --- Pyth PriceUpdateV2 decoder (synthetic buffers) ---
function pythBuffer(tag) {
  const buf = Buffer.alloc(134);
  buf[40] = tag;
  const off = tag === 0 ? 42 : 41;
  if (tag === 0) buf[41] = 5;
  Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex").copy(buf, off);
  buf.writeBigInt64LE(6484780000n, off + 32);
  buf.writeBigUInt64LE(4610000n, off + 40);
  buf.writeInt32LE(-8, off + 48);
  buf.writeBigInt64LE(1796291847n, off + 52);
  buf.writeBigInt64LE(1796291846n, off + 60);
  buf.writeBigInt64LE(6645840000n, off + 68);
  buf.writeBigUInt64LE(3580000n, off + 76);
  buf.writeBigUInt64LE(476928812n, off + 84);
  return buf;
}
const pf = decodePythPriceUpdate(pythBuffer(1));
check("pyth full price", near(pf.price, 64.8478, 0.0001) && near(pf.conf, 0.0461, 0.0001));
check("pyth full meta", pf.exponent === -8 && pf.postedSlot === 476928812 && pf.verification === "full" && near(pf.emaPrice, 66.4584, 0.0001));
check("pyth feed id", pf.feedId === "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d");
const pp = decodePythPriceUpdate(pythBuffer(0));
check("pyth partial price", near(pp.price, 64.8478, 0.0001) && pp.verification === "partial(5 sigs)");
threw = false; try { decodePythPriceUpdate(Buffer.alloc(50)); } catch { threw = true; }
check("pyth decoder rejects short buffer", threw);

// --- Jupiter custody decoder (synthetic buffer) ---
const cust = Buffer.alloc(2000);
wsol.copy(cust, 40);
cust[104] = 9;
base58Decode("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE").copy(cust, 106);
const cd = decodeJupiterCustody(cust);
check("custody mint/decimals", cd.mint === "So11111111111111111111111111111111111111112" && cd.decimals === 9 && cd.isStable === false);
check("custody oracle", cd.oracleAccount === "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
