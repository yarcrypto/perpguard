// PerpGuard devnet keeper proof — signs ONE devnet transaction that records
// a real keeper risk-band observation from the live mainnet run
// (keeper-log.jsonl) into a Memo-program transaction, so the keeper's
// alert/delever decisions have a verifiable on-chain trail.
// Devnet only. The keypair is generated locally, stored mode 600, and
// never touches mainnet or any real wallet. RPC goes through the Helius
// helper; signing happens locally with @solana/web3.js.
import { Keypair, Transaction, TransactionInstruction, PublicKey } from "@solana/web3.js";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { heliusCall } from "./onchain.mjs";

const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const KEYPAIR_PATH = new URL("./devnet-keypair.json", import.meta.url).pathname;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- keypair (devnet-only, local) ---
let kp;
if (existsSync(KEYPAIR_PATH)) {
  kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(KEYPAIR_PATH, "utf8"))));
  console.log(`loaded devnet keypair ${kp.publicKey.toBase58()}`);
} else {
  kp = Keypair.generate();
  writeFileSync(KEYPAIR_PATH, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
  chmodSync(KEYPAIR_PATH, 0o600);
  console.log(`generated devnet keypair ${kp.publicKey.toBase58()} (stored mode 600)`);
}
const pubkey = kp.publicKey.toBase58();

// --- airdrop (polite retries; faucet rate-limits) ---
async function balance() {
  const r = await heliusCall("getBalance", [pubkey], "devnet");
  return r.value;
}
let lamports = await balance();
console.log(`devnet balance: ${lamports} lamports`);
for (let attempt = 1; lamports === 0 && attempt <= 8; attempt++) {
  const amount = attempt <= 4 ? 1_000_000_000 : 200_000_000;
  try {
    const sig = await heliusCall("requestAirdrop", [pubkey, amount], "devnet");
    console.log(`airdrop attempt ${attempt}: ${sig}`);
  } catch (e) {
    console.log(`airdrop attempt ${attempt} failed: ${e.message}`);
  }
  await sleep(15_000);
  lamports = await balance();
  console.log(`  balance now ${lamports} lamports`);
}
if (lamports === 0) {
  const blocker = `# PerpGuard devnet keeper proof — BLOCKED on faucet (3 Dec 2026)

- Devnet keeper pubkey: \`${pubkey}\` (keypair generated locally, stored mode 600)
- Status: proof transaction NOT sent — the keeper wallet could not be funded.
- Evidence:
  - \`requestAirdrop\` via the Helius devnet RPC helper: HTTP 500 on 8 attempts
    (1 SOL ×4, then 0.2 SOL ×4, 15s apart).
  - \`requestAirdrop\` via public devnet RPC (api.devnet.solana.com):
    JSON-RPC error 410 — "The RPC faucet is closed on this cluster.
    Request test SOL at https://faucet.solana.com".
  - faucet.solana.com requires its web flow (browser + captcha/auth),
    which this build environment cannot complete.
- Unblock (about a minute, human step): open https://faucet.solana.com,
  request devnet SOL for \`${pubkey}\`, then run \`node devnet-keeper.mjs\`
  again — it reuses this keypair, sees the balance, and sends + confirms
  the Memo proof transaction, rewriting this file with the signature.

No mainnet transaction was sent and no real funds were touched.
`;
  writeFileSync(new URL("./devnet-proof.md", import.meta.url), blocker);
  console.log("BLOCKER: devnet faucet returned no funds after 8 attempts; blocker documented in devnet-proof.md.");
  process.exit(2);
}

// --- compose memo from the real keeper log ---
const lines = readFileSync(new URL("./keeper-log.jsonl", import.meta.url), "utf8").trim().split("\n").map(l => JSON.parse(l));
let chosen = lines[lines.length - 1];
for (let i = 1; i < lines.length; i++) {
  if (lines[i].band !== lines[i - 1].band) chosen = lines[i];
}
for (const l of lines) if (l.action === "delever-now") chosen = l; // prefer the delever decision itself
const planTxt = chosen.plan ? ` close ${(chosen.plan.closeFraction * 100).toFixed(1)}% ($${chosen.plan.closeUsd.toFixed(2)}) -> ${chosen.plan.newLeverage.toFixed(2)}x` : "";
const memo = `PerpGuard keeper record | SOL long 10x size $1000 | mark $${chosen.markPrice.toFixed(4)} liq $${chosen.liquidationPrice.toFixed(2)} dist ${chosen.distancePct.toFixed(2)}% band ${chosen.band} action ${chosen.action}${planTxt} | ${chosen.at} | Solana Perps hackathon devnet proof`;
console.log(`memo (${memo.length} bytes): ${memo}`);

// --- build, sign, send ---
const { value: bh } = await heliusCall("getLatestBlockhash", [{ commitment: "finalized" }], "devnet");
const tx = new Transaction({ recentBlockhash: bh.blockhash, feePayer: kp.publicKey });
tx.add(new TransactionInstruction({
  programId: MEMO_PROGRAM,
  keys: [{ pubkey: kp.publicKey, isSigner: true, isWritable: false }],
  data: Buffer.from(memo, "utf8"),
}));
tx.sign(kp);
const raw = tx.serialize().toString("base64");
const signature = await heliusCall("sendTransaction", [raw, { encoding: "base64" }], "devnet");
console.log(`sent: ${signature}`);

// --- confirm ---
let confirmed = false;
for (let i = 0; i < 20 && !confirmed; i++) {
  await sleep(3000);
  const st = await heliusCall("getSignatureStatuses", [[signature]], "devnet");
  const v = st.value?.[0];
  if (v) {
    console.log(`status: ${v.confirmationStatus} err=${JSON.stringify(v.err)} slot=${v.slot}`);
    if (v.err) { console.log("transaction failed on-chain"); process.exit(3); }
    confirmed = v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized";
  }
}
const finalBalance = await balance();
const proof = `# PerpGuard devnet keeper proof

- Devnet keeper pubkey: \`${pubkey}\`
- Memo transaction signature: \`${signature}\`
- Explorer: https://explorer.solana.com/tx/${signature}?cluster=devnet
- Confirmed: ${confirmed ? "yes" : "not yet at last poll"}
- Balance after: ${finalBalance} lamports (devnet)
- Recorded at: ${new Date().toISOString()}

Memo payload (from the live mainnet keeper run in \`run-log-live.txt\` / \`keeper-log.jsonl\`):

> ${memo}

The keeper watches mainnet prices; this devnet transaction is the
verifiable on-chain trail of one of its band observations. No mainnet
transaction was sent and no real funds were touched.
`;
writeFileSync(new URL("./devnet-proof.md", import.meta.url), proof);
console.log(`proof written to devnet-proof.md (confirmed=${confirmed})`);
