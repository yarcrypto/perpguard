// PerpGuard on-chain reads — live Solana mainnet state via the Helius RPC
// helper (the API key stays inside the helper's secure credential flow;
// this module only spawns it as a subprocess and parses stdout).
//
// What it reads, end to end:
//   Jupiter Perps SOL custody account (PERPHjGB…)
//     -> oracle_account field
//       -> Pyth Receiver PriceUpdateV2 account (rec5EKM…)
//         -> decoded SOL/USD price, confidence, EMA, publish time, slot
// Jupiter Perps is the largest perps venue on Solana; its custody oracle
// is the same price its liquidation engine marks against, which is exactly
// the price a liquidation guard should watch.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
// The Helius helper carries the API key through the secure credential flow.
// Point HELIUS_HELPER at any equivalent JSON-RPC helper to run elsewhere.
const HELPER = process.env.HELIUS_HELPER ?? join(homedir(), "workspace/custom-connectors/custom.helius/bin/helius_rpc.py");

export const JUPITER_PERPS_PROGRAM = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu";
export const JUPITER_SOL_CUSTODY = "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz";
export const PYTH_RECEIVER_PROGRAM = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
export const PYTH_SOL_USD_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Encode(buf) {
  let n = 0n;
  for (const b of buf) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  let pad = 0;
  while (pad < buf.length && buf[pad] === 0) pad++;
  return "1".repeat(pad) + s;
}
export function base58Decode(str) {
  let n = 0n;
  for (const c of str) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error(`invalid base58 char ${c}`);
    n = n * 58n + BigInt(i);
  }
  let pad = 0;
  while (pad < str.length && str[pad] === "1") pad++;
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n % 256n)); n /= 256n; }
  return Buffer.from([...Array(pad).fill(0), ...bytes]);
}

export async function heliusCall(method, params = [], network = "mainnet") {
  const args = [HELPER, "call", method, JSON.stringify(params)];
  if (network !== "mainnet") args.push(`--network=${network}`);
  const { stdout } = await run("python3", args, { timeout: 30_000 });
  const j = JSON.parse(stdout);
  if (j.error) throw new Error(`RPC ${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
  return j.result;
}

export async function getAccountData(pubkey, network = "mainnet") {
  const r = await heliusCall("getAccountInfo", [pubkey, { encoding: "base64" }], network);
  if (!r.value) throw new Error(`account ${pubkey} not found on ${network}`);
  return { owner: r.value.owner, lamports: r.value.lamports, slot: r.context.slot, data: Buffer.from(r.value.data[0], "base64") };
}

// Jupiter Perps Custody (Anchor): discriminator(8) pool(32) mint(32)
// token_account(32) decimals u8 is_stable bool oracle_account(32) …
export function decodeJupiterCustody(data) {
  if (data.length < 138) throw new Error(`custody account too short: ${data.length}`);
  return {
    pool: base58Encode(data.subarray(8, 40)),
    mint: base58Encode(data.subarray(40, 72)),
    tokenAccount: base58Encode(data.subarray(72, 104)),
    decimals: data[104],
    isStable: data[105] !== 0,
    oracleAccount: base58Encode(data.subarray(106, 138)),
    oracleType: data[138],
  };
}

// Pyth Receiver PriceUpdateV2: discriminator(8) write_authority(32)
// verification_level (u8 tag; Partial=0 carries an extra num_signatures
// byte, Full=1 does not) then PriceFeedMessage: feed_id(32) price i64
// conf u64 exponent i32 publish_time i64 prev_publish_time i64
// ema_price i64 ema_conf u64, then posted_slot u64.
export function decodePythPriceUpdate(data) {
  if (data.length < 133) throw new Error(`PriceUpdateV2 too short: ${data.length}`);
  const tag = data[40];
  const off = tag === 0 ? 42 : 41; // Partial has one extra byte
  const feedId = data.subarray(off, off + 32).toString("hex");
  const priceRaw = Number(data.readBigInt64LE(off + 32));
  const confRaw = Number(data.readBigUInt64LE(off + 40));
  const exponent = data.readInt32LE(off + 48);
  const publishTime = Number(data.readBigInt64LE(off + 52));
  const prevPublishTime = Number(data.readBigInt64LE(off + 60));
  const emaRaw = Number(data.readBigInt64LE(off + 68));
  const emaConfRaw = Number(data.readBigUInt64LE(off + 76));
  const postedSlot = Number(data.readBigUInt64LE(off + 84));
  const scale = 10 ** exponent;
  return {
    feedId,
    price: priceRaw * scale,
    conf: confRaw * scale,
    exponent,
    publishTime,
    publishTimeIso: new Date(publishTime * 1000).toISOString(),
    prevPublishTime,
    emaPrice: emaRaw * scale,
    emaConf: emaConfRaw * scale,
    postedSlot,
    verification: tag === 1 ? "full" : `partial(${data[41]} sigs)`,
  };
}

let cachedOracle = null;
export async function fetchOnChainSolPrice() {
  if (!cachedOracle) {
    const custody = await getAccountData(JUPITER_SOL_CUSTODY);
    if (custody.owner !== JUPITER_PERPS_PROGRAM) throw new Error(`custody owner mismatch: ${custody.owner}`);
    const decoded = decodeJupiterCustody(custody.data);
    cachedOracle = decoded.oracleAccount;
  }
  const acct = await getAccountData(cachedOracle);
  if (acct.owner !== PYTH_RECEIVER_PROGRAM) throw new Error(`oracle owner mismatch: ${acct.owner}`);
  const p = decodePythPriceUpdate(acct.data);
  if (p.feedId !== PYTH_SOL_USD_FEED_ID) throw new Error(`unexpected feed id ${p.feedId}`);
  return {
    symbol: "SOL",
    price: p.price,
    conf: p.conf,
    emaPrice: p.emaPrice,
    source: "onchain:pyth-via-jupiter-perps-custody",
    oracleAccount: cachedOracle,
    custodyAccount: JUPITER_SOL_CUSTODY,
    publishTimeIso: p.publishTimeIso,
    postedSlot: p.postedSlot,
    readSlot: acct.slot,
    at: new Date().toISOString(),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const p = await fetchOnChainSolPrice();
  console.log(`SOL $${p.price.toFixed(4)} ±$${p.conf.toFixed(4)} (EMA $${p.emaPrice.toFixed(4)})`);
  console.log(`oracle ${p.oracleAccount} · published ${p.publishTimeIso} · posted slot ${p.postedSlot} · read at slot ${p.readSlot}`);
}
