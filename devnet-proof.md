# PerpGuard devnet keeper proof — BLOCKED on faucet (3 Dec 2026)

- Devnet keeper pubkey: `73vHvGGPj4Q3dtuUWt2URVMETbBRMsLtJ7wkeDnvAMEf` (keypair generated locally, stored mode 600)
- Status: proof transaction NOT sent — the keeper wallet could not be funded.
- Evidence:
  - `requestAirdrop` via the Helius devnet RPC helper: HTTP 500 on 8 attempts
    (1 SOL ×4, then 0.2 SOL ×4, 15s apart).
  - `requestAirdrop` via public devnet RPC (api.devnet.solana.com):
    JSON-RPC error 410 — "The RPC faucet is closed on this cluster.
    Request test SOL at https://faucet.solana.com".
  - faucet.solana.com requires its web flow (browser + captcha/auth),
    which this build environment cannot complete.
- Unblock (about a minute, human step): open https://faucet.solana.com,
  request devnet SOL for `73vHvGGPj4Q3dtuUWt2URVMETbBRMsLtJ7wkeDnvAMEf`, then run `node devnet-keeper.mjs`
  again — it reuses this keypair, sees the balance, and sends + confirms
  the Memo proof transaction, rewriting this file with the signature.

No mainnet transaction was sent and no real funds were touched.
